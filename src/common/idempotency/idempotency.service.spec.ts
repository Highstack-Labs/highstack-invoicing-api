import {
  ConflictException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  canonicalJson,
  hashPayload,
  IdempotencyService,
} from './idempotency.service';

describe('hashPayload', () => {
  it('no depende del orden de las propiedades', () => {
    expect(hashPayload({ a: 1, b: { c: 2, d: [3] } })).toBe(
      hashPayload({ b: { d: [3], c: 2 }, a: 1 }),
    );
  });

  it('ignora propiedades undefined', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  it('el orden de un arreglo sí importa', () => {
    expect(hashPayload([1, 2])).not.toBe(hashPayload([2, 1]));
  });

  it.each([
    [{ total: 10 }, { total: 11 }],
    [{ total: 10 }, { total: '10' }],
    [{ a: null }, {}],
    [{ detalles: [] }, { detalles: [{}] }],
  ])('distingue %p de %p', (x, y) => {
    expect(hashPayload(x)).not.toBe(hashPayload(y));
  });

  it('serializa instancias de clase como objetos', () => {
    class Dto {
      a = 1;
    }
    expect(hashPayload(new Dto())).toBe(hashPayload({ a: 1 }));
  });
});

describe('IdempotencyService', () => {
  let db: { query: jest.Mock; queryOne: jest.Mock };
  let service: IdempotencyService;

  const solicitud = {
    tenantId: 'tenant-1',
    clave: 'clave-0001',
    operacion: '01',
    payload: { total: 10 },
    referencia: '01:PAGO:p-1',
  };
  const fila = (extra: Record<string, unknown> = {}) => ({
    operacion: '01',
    request_hash: hashPayload(solicitud.payload),
    estado: 'EN_PROCESO',
    clave_acceso: null,
    respuesta: null,
    caducada: false,
    ...extra,
  });

  /** Respuestas según el tipo de sentencia SQL. */
  function database(opts: { insert?: boolean; retoma?: boolean } = {}) {
    db.query.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO idempotencia')) {
        return { rows: opts.insert ? [{ clave: 'x' }] : [] };
      }
      if (sql.includes('SET updated_at = now()')) {
        return { rows: opts.retoma ? [{ clave: 'x' }] : [] };
      }
      return { rows: [] };
    });
  }

  beforeEach(() => {
    db = { query: jest.fn(), queryOne: jest.fn() };
    service = new IdempotencyService(db as any);
  });

  describe('reservar', () => {
    it('una clave nueva se reserva', async () => {
      database({ insert: true });
      await expect(service.reservar(solicitud)).resolves.toEqual({
        tipo: 'nueva',
      });
    });

    it('todas las sentencias van acotadas al tenant', async () => {
      database({ insert: false });
      db.queryOne.mockResolvedValue(fila({ estado: 'COMPLETADO' }));

      await service.reservar(solicitud);

      for (const [sql, values] of [
        ...db.query.mock.calls,
        ...db.queryOne.mock.calls,
      ]) {
        expect(sql).toContain('tenant_id');
        expect(values[0]).toBe('tenant-1');
      }
    });

    it('antes libera la referencia de un documento rechazado', async () => {
      database({ insert: true });
      await service.reservar(solicitud);

      expect(db.query.mock.calls[0][0]).toContain('SET referencia = NULL');
      expect(db.query.mock.calls[0][0]).toContain("'DEVUELTA'");
    });

    it('sin referencia no libera nada', async () => {
      database({ insert: true });
      await service.reservar({ ...solicitud, referencia: undefined });
      expect(db.query).toHaveBeenCalledTimes(1);
    });

    it.each(['COMPLETADO', 'INCIERTO'])(
      'repite el resultado de una clave %s',
      async (estado) => {
        database();
        db.queryOne.mockResolvedValue(
          fila({ estado, clave_acceso: 'abc', respuesta: { ok: true } }),
        );
        await expect(service.reservar(solicitud)).resolves.toEqual({
          tipo: 'repetida',
          estado,
          claveAcceso: 'abc',
          respuesta: { ok: true },
        });
      },
    );

    it('rechaza reutilizar la clave con otro cuerpo', async () => {
      database();
      db.queryOne.mockResolvedValue(fila({ estado: 'COMPLETADO' }));
      await expect(
        service.reservar({ ...solicitud, payload: { total: 99 } }),
      ).rejects.toThrow(UnprocessableEntityException);
    });

    it('rechaza reutilizar la clave en otra operación', async () => {
      database();
      db.queryOne.mockResolvedValue(fila());
      await expect(
        service.reservar({ ...solicitud, operacion: '04' }),
      ).rejects.toThrow(UnprocessableEntityException);
    });

    it('responde conflicto si la petición sigue en proceso', async () => {
      database();
      db.queryOne.mockResolvedValue(fila());
      await expect(service.reservar(solicitud)).rejects.toThrow(
        ConflictException,
      );
    });

    it('retoma una reserva abandonada antes de enviar', async () => {
      database({ retoma: true });
      db.queryOne.mockResolvedValue(fila({ caducada: true }));
      await expect(service.reservar(solicitud)).resolves.toEqual({
        tipo: 'nueva',
      });
    });

    it('si otro la retomó primero, responde conflicto', async () => {
      database({ retoma: false });
      db.queryOne.mockResolvedValue(fila({ caducada: true }));
      await expect(service.reservar(solicitud)).rejects.toThrow(
        ConflictException,
      );
    });

    it('una reserva abandonada DESPUÉS de enviar nunca se reemite', async () => {
      database({ retoma: true });
      db.queryOne.mockResolvedValue(
        fila({ caducada: true, clave_acceso: 'abc' }),
      );
      await expect(service.reservar(solicitud)).resolves.toMatchObject({
        tipo: 'repetida',
        estado: 'INCIERTO',
        claveAcceso: 'abc',
      });
    });

    it('informa el comprobante que ocupa la referencia', async () => {
      database();
      db.queryOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ clave_acceso: 'abc', estado: 'COMPLETADO' });

      const error = await service.reservar(solicitud).catch((e) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.getResponse()).toMatchObject({ claveAcceso: 'abc' });
    });

    it('pide reintentar si la reserva en conflicto ya desapareció', async () => {
      database();
      db.queryOne.mockResolvedValue(null);
      await expect(service.reservar(solicitud)).rejects.toThrow('reintente');
    });
  });

  describe('marcarEnvio', () => {
    it('anota la clave de acceso', async () => {
      db.query.mockResolvedValue({ rows: [{ clave: 'x' }] });
      await service.marcarEnvio('tenant-1', 'clave-0001', 'abc');
      expect(db.query.mock.calls[0][1]).toEqual([
        'tenant-1',
        'clave-0001',
        'abc',
      ]);
    });

    it('si la reserva no existe, impide el envío', async () => {
      db.query.mockResolvedValue({ rows: [] });
      await expect(
        service.marcarEnvio('tenant-1', 'clave-0001', 'abc'),
      ).rejects.toThrow('no se envió');
    });
  });

  describe('completar y fallar', () => {
    beforeEach(() => db.query.mockResolvedValue({ rows: [] }));

    it('guarda la respuesta como JSON', async () => {
      await service.completar('tenant-1', 'c', { ok: 1 });
      expect(db.query.mock.calls[0][1][2]).toBe('{"ok":1}');
      expect(db.query.mock.calls[0][0]).not.toContain("estado = 'EN_PROCESO'");
    });

    it('al encolar no pisa el resultado que ya escribió el worker', async () => {
      await service.completar('tenant-1', 'c', {}, { soloSiEnProceso: true });
      expect(db.query.mock.calls[0][0]).toContain("AND estado = 'EN_PROCESO'");
    });

    it('fallar libera solo si no se envió y marca INCIERTO si se envió', async () => {
      await service.fallar('tenant-1', 'c');

      const [borrar, marcar] = db.query.mock.calls.map((c) => c[0]);
      expect(borrar).toContain('DELETE');
      expect(borrar).toContain('clave_acceso IS NULL');
      expect(marcar).toContain("'INCIERTO'");
      expect(marcar).toContain('clave_acceso IS NOT NULL');
    });
  });
});
