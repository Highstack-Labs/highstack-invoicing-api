import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DatabaseService } from '../../database/database.service';
import { TenantContext } from '../../common/tenant/tenant-context';
import { EmisoresService } from '../emisores/emisores.service';
import { EmisorEstado, EmisorResponseDto } from '../emisores/dto';
import { PuntosEmisionService } from '../puntos-emision/puntos-emision.service';
import { PuntoEmisionResponseDto } from '../puntos-emision/dto';
import { CertificateBindingService } from '../certificate/certificate-binding.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import { WebhookEvent, WebhookResponseDto } from '../webhooks/dto';
import { TipoComprobante } from '../sri/constants';
import {
  UpsertEmisorDto,
  UpsertPuntoEmisionDto,
  UpsertWebhookDto,
} from './dto/internal.dto';

export const CLINIC_WEBHOOK_NAME = 'sistema-clinico';
export const CLINIC_WEBHOOK_EVENTS: WebhookEvent[] = [
  'comprobante.autorizado',
  'comprobante.rechazado',
  'comprobante.anulado',
  'comprobante.persistencia_fallida',
];

export interface TenantInfo {
  id: string;
  nombre: string;
  plan: string;
  estado: string;
}

/**
 * Configuración que el sistema clínico hace para cada clínica. Todas las
 * operaciones reciben el tenant del token y responden 404 ante recursos ajenos.
 */
@Injectable()
export class InternalProvisioningService {
  constructor(
    private readonly db: DatabaseService,
    private readonly config: ConfigService,
    private readonly emisores: EmisoresService,
    private readonly puntos: PuntosEmisionService,
    private readonly certificados: CertificateBindingService,
    private readonly webhooks: WebhooksService,
  ) {}

  /** Alta idempotente del tenant con el mismo id que la clínica. */
  async upsertTenant(tenantId: string, nombre: string): Promise<TenantInfo> {
    // El estado no se toca: reactivar un tenant suspendido es de la plataforma.
    const tenant = await this.db.queryOne<TenantInfo>(
      `INSERT INTO tenants (id, nombre, plan, estado)
       VALUES ($1, $2, $3, 'ACTIVO')
       ON CONFLICT (id) DO UPDATE SET nombre = EXCLUDED.nombre, updated_at = NOW()
       RETURNING id, nombre, plan, estado`,
      [
        tenantId,
        nombre,
        this.config.get<string>('tenants.defaultPlan', 'BASICO'),
      ],
    );
    return tenant!;
  }

  async getTenant(tenantId: string): Promise<TenantInfo> {
    const tenant = await this.db.queryOne<TenantInfo>(
      'SELECT id, nombre, plan, estado FROM tenants WHERE id = $1',
      [tenantId],
    );
    if (!tenant) throw new NotFoundException('Tenant no aprovisionado');
    return tenant;
  }

  listarEmisores(tenantId: string): Promise<EmisorResponseDto[]> {
    return this.emisores.findByTenantId(tenantId);
  }

  /** Emisor del tenant; 404 si no existe o pertenece a otro. */
  async requerirEmisor(
    tenantId: string,
    ruc: string,
  ): Promise<EmisorResponseDto> {
    const emisor = await this.emisores.findByRuc(ruc);
    if (!emisor || emisor.tenantId !== tenantId) {
      throw new NotFoundException(`No existe un emisor con RUC ${ruc}`);
    }
    return emisor;
  }

  async upsertEmisor(
    tenantId: string,
    ruc: string,
    dto: UpsertEmisorDto,
  ): Promise<EmisorResponseDto> {
    const existente = await TenantContext.runAsSystem(() =>
      this.emisores.findByRuc(ruc),
    );
    if (existente && existente.tenantId !== tenantId) {
      throw new ConflictException(
        `El RUC ${ruc} ya está registrado en otra cuenta`,
      );
    }
    if (existente) {
      return this.emisores.update(existente.id, {
        ...dto,
        estado: EmisorEstado.ACTIVO,
      });
    }
    return this.emisores.create({ ...dto, ruc, tenantId });
  }

  async subirCertificado(
    tenantId: string,
    ruc: string,
    p12: Buffer,
    password: string,
  ) {
    const emisor = await this.requerirEmisor(tenantId, ruc);
    const { fileName, validation } = await this.certificados.vincular(
      emisor,
      p12,
      password,
    );
    return {
      fileName,
      ruc,
      validoHasta: validation.expiryDate,
      diasRestantes: validation.daysUntilExpiry,
      titular: validation.subject?.commonName,
      advertencia: validation.warning,
    };
  }

  async listarPuntos(
    tenantId: string,
    ruc: string,
  ): Promise<PuntoEmisionResponseDto[]> {
    const emisor = await this.requerirEmisor(tenantId, ruc);
    return this.puntos.findAll(emisor.id);
  }

  async upsertPunto(
    tenantId: string,
    ruc: string,
    dto: UpsertPuntoEmisionDto,
  ): Promise<PuntoEmisionResponseDto> {
    const emisor = await this.requerirEmisor(tenantId, ruc);
    const existente = (await this.puntos.findAll(emisor.id)).find(
      (p) =>
        p.establecimiento === dto.establecimiento &&
        p.puntoEmision === dto.puntoEmision,
    );

    const punto = existente
      ? await this.puntos.update(emisor.id, existente.id, {
          direccionEstablecimiento: dto.direccionEstablecimiento,
          descripcion: dto.descripcion,
          estado: 'ACTIVO',
        })
      : await this.puntos.create(emisor.id, {
          establecimiento: dto.establecimiento,
          puntoEmision: dto.puntoEmision,
          direccionEstablecimiento:
            dto.direccionEstablecimiento ?? emisor.direccionMatriz,
          descripcion: dto.descripcion,
        });

    const iniciales: Array<[string, number | undefined]> = [
      [TipoComprobante.FACTURA, dto.secuencialInicial?.factura],
      [TipoComprobante.NOTA_CREDITO, dto.secuencialInicial?.notaCredito],
    ];
    let ajustado = false;
    for (const [tipo, valor] of iniciales) {
      // Nunca se retrocede un contador: se reutilizarían números emitidos.
      if (valor === undefined || valor <= (punto.secuenciales?.[tipo] ?? 0)) {
        continue;
      }
      await this.puntos.updateSecuencial(emisor.id, punto.id, tipo, {
        ultimoSecuencial: valor,
      });
      ajustado = true;
    }

    return ajustado ? this.puntos.findOne(emisor.id, punto.id) : punto;
  }

  /**
   * Un único webhook por clínica hacia el sistema clínico. El secreto solo se
   * devuelve al crearlo o al regenerarlo.
   */
  async upsertWebhook(
    tenantId: string,
    dto: UpsertWebhookDto,
  ): Promise<WebhookResponseDto> {
    const eventos = dto.eventos ?? CLINIC_WEBHOOK_EVENTS;
    const existente = (await this.webhooks.findAllByTenant(tenantId)).find(
      (w) => w.nombre === CLINIC_WEBHOOK_NAME,
    );

    if (!existente) {
      return this.webhooks.create(
        { nombre: CLINIC_WEBHOOK_NAME, url: dto.url, eventos },
        tenantId,
      );
    }
    const actualizado = await this.webhooks.update(existente.id, {
      url: dto.url,
      eventos,
      activo: true,
    });
    return dto.regenerarSecreto
      ? this.webhooks.regenerateSecret(existente.id)
      : actualizado;
  }
}
