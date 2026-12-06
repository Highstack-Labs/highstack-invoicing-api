import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve, sep } from 'node:path';
import { DatabaseService } from '../../database/database.service';
import { EncryptionService } from '../../common/services/encryption.service';
import { STORAGE_PATHS } from '../../common/utils/storage-paths';
import { TenantContext } from '../../common/tenant/tenant-context';
import { XmlSignerService } from '../sri/services/xml-signer.service';
import {
  CertificateService,
  CertificateValidation,
} from './certificate.service';

export interface EmisorPropietario {
  id: string;
  ruc: string;
  tenantId?: string;
}

export interface CertificadoVinculado {
  /** Identificador público del archivo (único en la plataforma). */
  fileName: string;
  validation: CertificateValidation;
}

export interface CertificadoRegistrado {
  /** Ruta relativa guardada en `emisores.certificado_nombre`. */
  certificado_nombre: string;
  ruc: string;
  razon_social: string;
  certificado_valido_hasta: Date | null;
  certificado_sujeto: string | null;
}

/**
 * Alta, consulta y baja de certificados P12. Cada archivo se guarda en
 * `certs/{tenantId}/{emisorId}/{uuid}.p12`, de modo que dos clínicas nunca
 * pueden pisarse ni referirse al archivo de la otra.
 */
@Injectable()
export class CertificateBindingService {
  private readonly logger = new Logger(CertificateBindingService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly encryption: EncryptionService,
    private readonly certificates: CertificateService,
    private readonly signer: XmlSignerService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /** El llamador debe haber verificado el acceso al emisor. */
  async vincular(
    emisor: EmisorPropietario,
    p12: Buffer,
    password: string,
  ): Promise<CertificadoVinculado> {
    if (!emisor.tenantId) {
      throw new BadRequestException('El emisor no pertenece a ningún tenant');
    }
    const validation = this.validar(p12, password);

    const baseName = `${randomUUID()}.p12`;
    const relative = posix.join(emisor.tenantId, emisor.id, baseName);
    const absolute = this.rutaAbsoluta(relative);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, p12, { mode: 0o600 });

    let anterior: string | null | undefined;
    try {
      const actual = await this.db.queryOne<{
        certificado_nombre: string | null;
      }>(
        'SELECT certificado_nombre FROM emisores WHERE id = $1 AND tenant_id = $2',
        [emisor.id, emisor.tenantId],
      );
      anterior = actual?.certificado_nombre;

      const updated = await this.db.query(
        `UPDATE emisores SET
           certificado_nombre = $1,
           certificado_password_encrypted = $2,
           certificado_password = NULL,
           certificado_valido_hasta = $3,
           certificado_sujeto = $4,
           certificado_p12 = $5,
           certificado_updated_at = NOW(),
           updated_at = NOW()
         WHERE id = $6 AND tenant_id = $7
         RETURNING id`,
        [
          relative,
          await this.encryption.encrypt(password),
          validation.expiryDate,
          validation.subject?.commonName || '',
          p12,
          emisor.id,
          emisor.tenantId,
        ],
      );
      if (updated.rows.length === 0) {
        throw new NotFoundException('Emisor no encontrado');
      }
    } catch (error) {
      this.borrarArchivo(relative);
      throw error;
    }

    if (anterior) await this.borrarSiNadieLoUsa(anterior);
    this.signer.clearEmisorCache(emisor.ruc);

    this.eventEmitter.emit('certificado.subido', {
      fileName: baseName,
      size: p12.length,
      subject: validation.subject?.commonName || '',
      tenantId: emisor.tenantId,
    });
    this.logger.log(`Certificado vinculado al emisor RUC: ${emisor.ruc}`);

    return { fileName: baseName, validation };
  }

  /** Certificados registrados que el tenant actual puede ver. */
  async listar(): Promise<CertificadoRegistrado[]> {
    return this.db.queryAll<CertificadoRegistrado>(
      `SELECT certificado_nombre, ruc, razon_social, certificado_valido_hasta,
              certificado_sujeto
       FROM emisores
       WHERE certificado_nombre IS NOT NULL
         AND ($1::uuid IS NULL OR tenant_id = $1)
       ORDER BY certificado_updated_at DESC NULLS LAST`,
      [TenantContext.tenantFilter()],
    );
  }

  /** Busca por nombre de archivo dentro del tenant actual; 404 si es de otro. */
  async buscar(fileName: string): Promise<CertificadoRegistrado> {
    this.validarNombre(fileName);
    const row = await this.db.queryOne<CertificadoRegistrado>(
      `SELECT certificado_nombre, ruc, razon_social, certificado_valido_hasta,
              certificado_sujeto
       FROM emisores
       WHERE (certificado_nombre = $1
              OR right(certificado_nombre, length($1) + 1) = '/' || $1)
         AND ($2::uuid IS NULL OR tenant_id = $2)
       LIMIT 1`,
      [fileName, TenantContext.tenantFilter()],
    );
    if (!row) {
      throw new NotFoundException(`El certificado ${fileName} no existe`);
    }
    return row;
  }

  async eliminar(
    fileName: string,
  ): Promise<Array<{ id: string; ruc: string }>> {
    const certificado = await this.buscar(fileName);

    const cleaned = await this.db.query<{
      id: string;
      ruc: string;
      tenant_id: string;
    }>(
      `UPDATE emisores SET
         certificado_p12 = NULL,
         certificado_password = NULL,
         certificado_password_encrypted = NULL,
         certificado_valido_hasta = NULL,
         certificado_sujeto = NULL,
         certificado_nombre = NULL,
         certificado_updated_at = NULL,
         updated_at = NOW()
       WHERE certificado_nombre = $1 AND ($2::uuid IS NULL OR tenant_id = $2)
       RETURNING id, ruc, tenant_id`,
      [certificado.certificado_nombre, TenantContext.tenantFilter()],
    );

    await this.borrarSiNadieLoUsa(certificado.certificado_nombre);

    for (const emisor of cleaned.rows) {
      this.signer.clearEmisorCache(emisor.ruc);
      this.eventEmitter.emit('certificado.eliminado', {
        fileName,
        emisoresActualizados: 1,
        tenantId: emisor.tenant_id,
      });
    }

    return cleaned.rows.map(({ id, ruc }) => ({ id, ruc }));
  }

  private validar(p12: Buffer, password: string): CertificateValidation {
    let validation: CertificateValidation;
    try {
      validation = this.certificates.validateBuffer(p12, password);
    } catch (error) {
      throw new BadRequestException(
        `Error al validar el certificado: ${(error as Error).message}. Verifique la contraseña.`,
      );
    }
    if (!validation.isValid) {
      throw new BadRequestException({
        message: `Certificado no válido: ${validation.reason}`,
        validationDetails: {
          isExpired: validation.isExpired,
          isNotYetValid: validation.isNotYetValid,
          expiryDate: validation.expiryDate,
          startDate: validation.startDate,
        },
      });
    }
    return validation;
  }

  private validarNombre(fileName: string): void {
    if (
      !fileName ||
      !fileName.toLowerCase().endsWith('.p12') ||
      /[\\/]/.test(fileName) ||
      fileName.includes('..')
    ) {
      throw new BadRequestException(
        'Nombre de archivo inválido. Debe ser un nombre .p12 sin rutas',
      );
    }
  }

  private rutaAbsoluta(relative: string): string {
    const base = resolve(STORAGE_PATHS.certs);
    const absolute = resolve(join(base, relative));
    if (!absolute.startsWith(base + sep)) {
      throw new BadRequestException('Ruta de certificado no permitida');
    }
    return absolute;
  }

  /**
   * Archivos antiguos podían compartirse entre emisores: solo se borran cuando
   * ningún emisor de la plataforma los referencia.
   */
  private async borrarSiNadieLoUsa(relative: string): Promise<void> {
    const enUso = await TenantContext.runAsSystem(() =>
      this.db.queryOne<{ uno: number }>(
        'SELECT 1 FROM emisores WHERE certificado_nombre = $1 LIMIT 1',
        [relative],
      ),
    );
    if (!enUso) this.borrarArchivo(relative);
  }

  private borrarArchivo(relative: string): void {
    try {
      const absolute = this.rutaAbsoluta(relative);
      if (existsSync(absolute)) unlinkSync(absolute);
    } catch (error) {
      this.logger.warn(
        `No se pudo eliminar un certificado antiguo: ${(error as Error).message}`,
      );
    }
  }
}
