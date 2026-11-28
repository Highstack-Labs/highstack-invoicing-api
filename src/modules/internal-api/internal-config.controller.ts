import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Put,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  AllowUnprovisionedTenant,
  RequireScopes,
  ServiceApi,
  ServiceContext,
} from '../service-auth/service-auth.decorators';
import type { ServiceAuthContext } from '../service-auth/service-auth.types';
import { certificateUploadOptions } from '../certificate/certificate-upload.options';
import { InternalProvisioningService } from './internal-provisioning.service';
import { RucPipe } from './internal-api.pipes';
import {
  CertificadoPasswordDto,
  ProvisionTenantDto,
  UpsertEmisorDto,
  UpsertPuntoEmisionDto,
  UpsertWebhookDto,
} from './dto/internal.dto';

/** Configuración de facturación de una clínica (tenant del token). */
@ApiTags('Interno - Configuración')
@ServiceApi()
@Controller('internal/v1')
export class InternalConfigController {
  constructor(private readonly provisioning: InternalProvisioningService) {}

  @Put('tenant')
  @RequireScopes('billing:admin')
  @AllowUnprovisionedTenant()
  @ApiOperation({ summary: 'Crear o renombrar el tenant de la clínica' })
  upsertTenant(
    @ServiceContext() auth: ServiceAuthContext,
    @Body() dto: ProvisionTenantDto,
  ) {
    return this.provisioning.upsertTenant(auth.tenantId, dto.nombre);
  }

  @Get('tenant')
  @RequireScopes('billing:read')
  @AllowUnprovisionedTenant()
  @ApiOperation({ summary: 'Estado del tenant' })
  getTenant(@ServiceContext() auth: ServiceAuthContext) {
    return this.provisioning.getTenant(auth.tenantId);
  }

  @Get('emisores')
  @RequireScopes('billing:read')
  listarEmisores(@ServiceContext() auth: ServiceAuthContext) {
    return this.provisioning.listarEmisores(auth.tenantId);
  }

  @Put('emisores/:ruc')
  @RequireScopes('billing:admin')
  @ApiOperation({ summary: 'Crear o actualizar un emisor (RUC)' })
  upsertEmisor(
    @ServiceContext() auth: ServiceAuthContext,
    @Param('ruc', RucPipe) ruc: string,
    @Body() dto: UpsertEmisorDto,
  ) {
    return this.provisioning.upsertEmisor(auth.tenantId, ruc, dto);
  }

  @Post('emisores/:ruc/certificado')
  @RequireScopes('billing:admin')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['cert', 'password'],
      properties: {
        cert: { type: 'string', format: 'binary' },
        password: { type: 'string' },
      },
    },
  })
  @UseInterceptors(FileInterceptor('cert', certificateUploadOptions))
  subirCertificado(
    @ServiceContext() auth: ServiceAuthContext,
    @Param('ruc', RucPipe) ruc: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: CertificadoPasswordDto,
  ) {
    if (!file) {
      throw new BadRequestException('No se proporcionó ningún archivo');
    }
    return this.provisioning.subirCertificado(
      auth.tenantId,
      ruc,
      file.buffer,
      dto.password,
    );
  }

  @Get('emisores/:ruc/puntos-emision')
  @RequireScopes('billing:read')
  listarPuntos(
    @ServiceContext() auth: ServiceAuthContext,
    @Param('ruc', RucPipe) ruc: string,
  ) {
    return this.provisioning.listarPuntos(auth.tenantId, ruc);
  }

  @Put('emisores/:ruc/puntos-emision')
  @RequireScopes('billing:admin')
  upsertPunto(
    @ServiceContext() auth: ServiceAuthContext,
    @Param('ruc', RucPipe) ruc: string,
    @Body() dto: UpsertPuntoEmisionDto,
  ) {
    return this.provisioning.upsertPunto(auth.tenantId, ruc, dto);
  }

  @Put('webhook')
  @RequireScopes('billing:admin')
  @ApiOperation({ summary: 'URL a la que se notifican los cambios de estado' })
  upsertWebhook(
    @ServiceContext() auth: ServiceAuthContext,
    @Body() dto: UpsertWebhookDto,
  ) {
    return this.provisioning.upsertWebhook(auth.tenantId, dto);
  }
}
