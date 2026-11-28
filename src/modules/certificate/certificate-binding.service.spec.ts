import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CertificateBindingService } from './certificate-binding.service';
import { CertificateService } from './certificate.service';
import { CertificateController } from './certificate.controller';
import { certificateUploadOptions } from './certificate-upload.options';
import { EncryptionService } from '../../common/services/encryption.service';
import { TenantContext } from '../../common/tenant/tenant-context';
import { UserRole } from '../auth/dto/auth.dto';
import { crearP12 } from '../../../test/helpers/p12';

describe('Certificados multitenant', () => {
  const dia = 86_400_000;
  const p12 = crearP12('secreta');
  const emisorA = { id: 'emisor-a', ruc: '0924383631001', tenantId: 'ten-a' };
  const emisorB = { id: 'emisor-b', ruc: '1790016919001', tenantId: 'ten-b' };

  let dir: string;
  let previousDir: string | undefined;
  let db: { query: jest.Mock; queryOne: jest.Mock; queryAll: jest.Mock };
  let signer: { clearEmisorCache: jest.Mock };
  let events: { emit: jest.Mock };
  let encryption: EncryptionService;
  let certificates: CertificateService;
  let service: CertificateBindingService;

  const asTenant = <T>(id: string, fn: () => Promise<T>) =>
    TenantContext.run({ kind: 'tenant', tenantId: id }, fn);
  const files = (...parts: string[]) => {
    const path = join(dir, ...parts);
    return existsSync(path) ? readdirSync(path) : [];
  };
  const seed = (relative: string, content = 'viejo') => {
    mkdirSync(join(dir, relative, '..'), { recursive: true });
    writeFileSync(join(dir, relative), content);
  };

  beforeAll(() => {
    previousDir = process.env.CERTS_DIR;
  });
  afterAll(() => {
    if (previousDir === undefined) delete process.env.CERTS_DIR;
    else process.env.CERTS_DIR = previousDir;
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'certs-mt-'));
    process.env.CERTS_DIR = dir;
    db = {
      query: jest.fn().mockResolvedValue({ rows: [{ id: 'x' }] }),
      queryOne: jest.fn().mockResolvedValue(null),
      queryAll: jest.fn().mockResolvedValue([]),
    };
    signer = { clearEmisorCache: jest.fn() };
    events = { emit: jest.fn() };
    encryption = new EncryptionService({
      get: (k: string) => (k === 'encryptionKey' ? 'clave' : 'sal'),
    } as any);
    certificates = new CertificateService();
    service = new CertificateBindingService(
      db as any,
      encryption,
      certificates,
      signer as any,
      events as any,
    );
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  describe('vincular', () => {
    it('guarda el archivo en la carpeta del tenant y del emisor', async () => {
      const { fileName } = await service.vincular(emisorA, p12, 'secreta');

      expect(fileName).toMatch(/^[0-9a-f-]{36}\.p12$/);
      expect(files('ten-a', 'emisor-a')).toEqual([fileName]);
      expect(readFileSync(join(dir, 'ten-a', 'emisor-a', fileName))).toEqual(
        p12,
      );
    });

    it('actualiza solo el emisor de ese tenant, con la clave cifrada', async () => {
      const { fileName } = await service.vincular(emisorA, p12, 'secreta');

      const [sql, values] = db.query.mock.calls[0];
      expect(sql).toContain('WHERE id = $6 AND tenant_id = $7');
      expect(values[0]).toBe(`ten-a/emisor-a/${fileName}`);
      expect(values[1]).not.toContain('secreta');
      await expect(encryption.decrypt(values[1])).resolves.toBe('secreta');
      expect(values.slice(5)).toEqual(['emisor-a', 'ten-a']);
    });

    it('dos clínicas nunca comparten ni sobrescriben archivos', async () => {
      const otro = crearP12('otra', { cn: 'OTRA CLINICA' });

      await service.vincular(emisorA, p12, 'secreta');
      await service.vincular(emisorB, otro, 'otra');

      const [a] = files('ten-a', 'emisor-a');
      const [b] = files('ten-b', 'emisor-b');
      expect(a).not.toBe(b);
      expect(readFileSync(join(dir, 'ten-a', 'emisor-a', a))).toEqual(p12);
      expect(readFileSync(join(dir, 'ten-b', 'emisor-b', b))).toEqual(otro);
    });

    it('avisa solo al tenant dueño y limpia la caché de firma', async () => {
      await service.vincular(emisorA, p12, 'secreta');

      expect(events.emit).toHaveBeenCalledWith(
        'certificado.subido',
        expect.objectContaining({ tenantId: 'ten-a' }),
      );
      expect(signer.clearEmisorCache).toHaveBeenCalledWith(emisorA.ruc);
    });

    it('reemplazar borra el certificado anterior sin uso', async () => {
      seed('ten-a/emisor-a/anterior.p12');
      db.queryOne
        .mockResolvedValueOnce({
          certificado_nombre: 'ten-a/emisor-a/anterior.p12',
        })
        .mockResolvedValueOnce(null);

      await service.vincular(emisorA, p12, 'secreta');

      expect(files('ten-a', 'emisor-a')).not.toContain('anterior.p12');
    });

    it('conserva un archivo antiguo que otro emisor sigue usando', async () => {
      seed('compartido.p12');
      db.queryOne
        .mockResolvedValueOnce({ certificado_nombre: 'compartido.p12' })
        .mockResolvedValueOnce({ uno: 1 });

      await service.vincular(emisorA, p12, 'secreta');

      expect(existsSync(join(dir, 'compartido.p12'))).toBe(true);
    });

    describe('rechazos: no escriben nada ni tocan la base', () => {
      const casos: Array<[string, Buffer, string]> = [
        ['contraseña incorrecta', p12, 'mala'],
        ['archivo que no es P12', Buffer.from('hola'), 'secreta'],
        [
          'certificado expirado',
          crearP12('s', {
            notBefore: new Date(Date.now() - 10 * dia),
            notAfter: new Date(Date.now() - dia),
          }),
          's',
        ],
        [
          'certificado aún no válido',
          crearP12('s', {
            notBefore: new Date(Date.now() + dia),
            notAfter: new Date(Date.now() + 10 * dia),
          }),
          's',
        ],
      ];

      it.each(casos)('%s', async (_n, buffer, password) => {
        await expect(
          service.vincular(emisorA, buffer, password),
        ).rejects.toThrow(BadRequestException);

        expect(readdirSync(dir)).toEqual([]);
        expect(db.query).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
      });

      it('emisor sin tenant', async () => {
        await expect(
          service.vincular({ ...emisorA, tenantId: undefined }, p12, 'secreta'),
        ).rejects.toThrow('tenant');
        expect(readdirSync(dir)).toEqual([]);
      });
    });

    it('si la base falla, elimina el archivo nuevo y conserva el anterior', async () => {
      seed('ten-a/emisor-a/anterior.p12');
      db.queryOne.mockResolvedValueOnce({
        certificado_nombre: 'ten-a/emisor-a/anterior.p12',
      });
      db.query.mockRejectedValue(new Error('BD'));

      await expect(service.vincular(emisorA, p12, 'secreta')).rejects.toThrow(
        'BD',
      );

      expect(files('ten-a', 'emisor-a')).toEqual(['anterior.p12']);
    });

    it('si el emisor no es del tenant (0 filas), no deja archivo', async () => {
      db.query.mockResolvedValue({ rows: [] });

      await expect(service.vincular(emisorA, p12, 'secreta')).rejects.toThrow(
        NotFoundException,
      );

      expect(files('ten-a', 'emisor-a')).toEqual([]);
    });
  });

  describe('consultar', () => {
    it('listar filtra por tenant', async () => {
      await asTenant('ten-a', () => service.listar());
      expect(db.queryAll.mock.calls[0][1]).toEqual(['ten-a']);
    });

    it('sin contexto no lista ni busca', async () => {
      await expect(service.listar()).rejects.toThrow(ForbiddenException);
      await expect(service.buscar('a.p12')).rejects.toThrow(ForbiddenException);
    });

    it('buscar un certificado ajeno responde 404', async () => {
      await expect(
        asTenant('ten-a', () => service.buscar('de-b.p12')),
      ).rejects.toThrow(NotFoundException);
      expect(db.queryOne.mock.calls[0][1]).toEqual(['de-b.p12', 'ten-a']);
    });

    it.each([
      '../secreto.p12',
      '..\\secreto.p12',
      'ten-b/emisor-b/x.p12',
      '..p12',
      'certificado.pem',
      '',
    ])('rechaza el nombre %p sin consultar', async (name) => {
      await expect(
        asTenant('ten-a', () => service.buscar(name)),
      ).rejects.toThrow(BadRequestException);
      expect(db.queryOne).not.toHaveBeenCalled();
    });
  });

  describe('eliminar', () => {
    const fila = {
      certificado_nombre: 'ten-a/emisor-a/c.p12',
      ruc: emisorA.ruc,
    };

    it('limpia solo filas del tenant, borra el archivo y avisa a su dueño', async () => {
      seed(fila.certificado_nombre);
      db.queryOne.mockResolvedValueOnce(fila).mockResolvedValueOnce(null);
      db.query.mockResolvedValue({
        rows: [{ id: 'emisor-a', ruc: emisorA.ruc, tenant_id: 'ten-a' }],
      });

      const result = await asTenant('ten-a', () => service.eliminar('c.p12'));

      expect(result).toEqual([{ id: 'emisor-a', ruc: emisorA.ruc }]);
      expect(db.query.mock.calls[0][1]).toEqual([
        fila.certificado_nombre,
        'ten-a',
      ]);
      expect(existsSync(join(dir, fila.certificado_nombre))).toBe(false);
      expect(signer.clearEmisorCache).toHaveBeenCalledWith(emisorA.ruc);
      expect(events.emit).toHaveBeenCalledWith(
        'certificado.eliminado',
        expect.objectContaining({ tenantId: 'ten-a' }),
      );
    });

    it('no puede eliminar el de otra clínica', async () => {
      seed('ten-b/emisor-b/c.p12');

      await expect(
        asTenant('ten-a', () => service.eliminar('c.p12')),
      ).rejects.toThrow(NotFoundException);

      expect(db.query).not.toHaveBeenCalled();
      expect(existsSync(join(dir, 'ten-b/emisor-b/c.p12'))).toBe(true);
    });
  });

  describe('CertificateController', () => {
    let emisores: { validateRucAccess: jest.Mock };
    let controller: CertificateController;
    const user = {
      sub: 'u',
      email: 'a@b.ec',
      rol: UserRole.ADMIN,
      tenantId: 'ten-a',
    };
    const file = { buffer: p12, size: p12.length } as Express.Multer.File;

    beforeEach(() => {
      emisores = { validateRucAccess: jest.fn().mockResolvedValue(emisorA) };
      controller = new CertificateController(
        certificates,
        service,
        emisores as any,
      );
    });

    it('la subida se recibe en memoria y solo admite .p12', () => {
      expect(
        (certificateUploadOptions.storage as any).getDestination,
      ).toBeUndefined();
      const cb = jest.fn();
      certificateUploadOptions.fileFilter!(
        {} as any,
        { originalname: 'x.exe' } as any,
        cb,
      );
      expect(cb.mock.calls[0][0]).toBeInstanceOf(BadRequestException);
      certificateUploadOptions.fileFilter!(
        {} as any,
        { originalname: 'X.P12' } as any,
        cb,
      );
      expect(cb.mock.calls[1]).toEqual([null, true]);
    });

    it('subir con un RUC ajeno no escribe nada', async () => {
      emisores.validateRucAccess.mockRejectedValue(new ForbiddenException());

      await expect(
        controller.uploadCertificate(
          file,
          { password: 'secreta', ruc: emisorB.ruc },
          user,
        ),
      ).rejects.toThrow(ForbiddenException);

      expect(readdirSync(dir)).toEqual([]);
      expect(db.query).not.toHaveBeenCalled();
    });

    it('subir correctamente informa el archivo vinculado', async () => {
      const result = await controller.uploadCertificate(
        file,
        { password: 'secreta', ruc: emisorA.ruc },
        user,
      );
      expect(result.data.fileName).toMatch(/\.p12$/);
      expect(result.data.emisorBinding.ruc).toBe(emisorA.ruc);
    });

    it.each([
      [undefined, { password: 'x', ruc: emisorA.ruc }, 'archivo'],
      [file, { password: '', ruc: emisorA.ruc }, 'contraseña'],
      [file, { password: 'x', ruc: '' }, 'RUC'],
    ])('valida los datos de subida (%#)', async (f, body, mensaje) => {
      await expect(
        controller.uploadCertificate(f as any, body as any, user),
      ).rejects.toThrow(mensaje as string);
    });

    it('el listado no revela rutas del servidor y pagina', async () => {
      db.queryAll.mockResolvedValue(
        [1, 2, 3].map((n) => ({
          certificado_nombre: `ten-a/emisor-a/${n}.p12`,
          ruc: emisorA.ruc,
          razon_social: 'A',
          certificado_valido_hasta: null,
          certificado_sujeto: null,
        })),
      );

      const result = await asTenant('ten-a', () =>
        controller.listCertificates('2', '2'),
      );

      expect(result.data.total).toBe(3);
      expect(result.data.certificates.map((c) => c.name)).toEqual(['3.p12']);
      expect(JSON.stringify(result)).not.toContain('ten-a/');
      expect(JSON.stringify(result)).not.toContain(dir);
    });

    it('validar la contraseña de un certificado ajeno responde 404 sin probarla', async () => {
      const probar = jest.spyOn(certificates, 'validateCertificateExpiry');

      await expect(
        asTenant('ten-a', () =>
          controller.validateCertificate('de-b.p12', { password: 'adivino' }),
        ),
      ).rejects.toThrow(NotFoundException);

      expect(probar).not.toHaveBeenCalled();
    });

    it('valida un certificado propio guardado en subcarpeta', async () => {
      seed('ten-a/emisor-a/c.p12');
      writeFileSync(join(dir, 'ten-a/emisor-a/c.p12'), p12);
      db.queryOne.mockResolvedValue({
        certificado_nombre: 'ten-a/emisor-a/c.p12',
        ruc: emisorA.ruc,
      });

      const result = await asTenant('ten-a', () =>
        controller.validateCertificate('c.p12', { password: 'secreta' }),
      );

      expect(result.data.validation.isValid).toBe(true);
    });
  });
});
