import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import {
  RequireScopes,
  ServiceApi,
  ServiceContext,
} from '../service-auth/service-auth.decorators';
import type { ServiceAuthContext } from '../service-auth/service-auth.types';
import { QueryComprobantesDto } from '../sri/dto/query-comprobantes.dto';
import {
  InternalBillingService,
  ResultadoEmision,
} from './internal-billing.service';
import { ClaveAccesoPipe } from './internal-api.pipes';
import {
  InternalFacturaDto,
  InternalNotaCreditoDto,
  InternalSincronizarDto,
} from './dto/internal.dto';

const ESTADO_HTTP: Record<ResultadoEmision['situacion'], number> = {
  creado: HttpStatus.CREATED,
  pendiente: HttpStatus.ACCEPTED,
  repetido: HttpStatus.OK,
};

/** Emisión y consulta de comprobantes de la clínica del token. */
@ApiTags('Interno - Comprobantes')
@ServiceApi()
@Controller('internal/v1')
export class InternalBillingController {
  constructor(private readonly billing: InternalBillingService) {}

  @Post('facturas')
  @RequireScopes('billing:emit')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ summary: 'Emitir una factura (una sola vez por origen)' })
  async emitirFactura(
    @ServiceContext() auth: ServiceAuthContext,
    @Headers('idempotency-key') clave: string | undefined,
    @Body() dto: InternalFacturaDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.responder(
      res,
      await this.billing.emitirFactura(auth.tenantId, clave, dto),
    );
  }

  @Post('notas-credito')
  @RequireScopes('billing:emit')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ summary: 'Emitir una nota de crédito' })
  async emitirNotaCredito(
    @ServiceContext() auth: ServiceAuthContext,
    @Headers('idempotency-key') clave: string | undefined,
    @Body() dto: InternalNotaCreditoDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.responder(
      res,
      await this.billing.emitirNotaCredito(auth.tenantId, clave, dto),
    );
  }

  @Get('comprobantes')
  @RequireScopes('billing:read')
  listar(@Query() query: QueryComprobantesDto) {
    return this.billing.listar(query);
  }

  @Get('referencias/:tipo/:id')
  @RequireScopes('billing:read')
  @ApiOperation({ summary: 'Comprobantes emitidos para un origen' })
  porReferencia(@Param('tipo') tipo: string, @Param('id') id: string) {
    return this.billing.porReferencia(tipo, id);
  }

  @Get('comprobantes/:claveAcceso')
  @RequireScopes('billing:read')
  obtener(@Param('claveAcceso', ClaveAccesoPipe) claveAcceso: string) {
    return this.billing.obtener(claveAcceso);
  }

  @Get('comprobantes/:claveAcceso/xml')
  @RequireScopes('billing:read')
  async xml(
    @Param('claveAcceso', ClaveAccesoPipe) claveAcceso: string,
    @Res() res: Response,
  ) {
    const xml = await this.billing.obtenerXml(claveAcceso);
    res.setHeader('Content-Type', 'application/xml');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${claveAcceso}.xml"`,
    );
    res.send(xml);
  }

  @Get('comprobantes/:claveAcceso/ride')
  @RequireScopes('billing:read')
  async ride(
    @Param('claveAcceso', ClaveAccesoPipe) claveAcceso: string,
    @Res() res: Response,
  ) {
    const pdf = await this.billing.obtenerRide(claveAcceso);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="RIDE_${claveAcceso}.pdf"`,
    );
    res.send(pdf);
  }

  @Post('comprobantes/:claveAcceso/reintentar')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('billing:emit')
  reintentar(@Param('claveAcceso', ClaveAccesoPipe) claveAcceso: string) {
    return this.billing.reintentar(claveAcceso);
  }

  @Post('comprobantes/:claveAcceso/anular')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('billing:void')
  @ApiOperation({ summary: 'Anular un comprobante NO autorizado' })
  anular(@Param('claveAcceso', ClaveAccesoPipe) claveAcceso: string) {
    return this.billing.anular(claveAcceso);
  }

  @Post('sincronizar')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('billing:emit')
  @ApiOperation({ summary: 'Consultar al SRI los comprobantes pendientes' })
  sincronizar(
    @ServiceContext() auth: ServiceAuthContext,
    @Body() dto: InternalSincronizarDto,
  ) {
    return this.billing.sincronizar(auth.tenantId, dto);
  }

  private responder(res: Response, emision: ResultadoEmision) {
    res.status(ESTADO_HTTP[emision.situacion]);
    if (emision.situacion === 'repetido') {
      res.setHeader('Idempotent-Replay', 'true');
    }
    return emision.resultado;
  }
}
