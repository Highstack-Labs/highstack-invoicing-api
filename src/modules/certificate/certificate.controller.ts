import {
  Controller,
  Get,
  Post,
  Delete,
  Param,
  Query,
  Body,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { existsSync, statSync } from 'fs';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiParam,
  ApiQuery,
  ApiConsumes,
  ApiBody,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { CertificateService } from './certificate.service';
import {
  CertificateBindingService,
  CertificadoRegistrado,
} from './certificate-binding.service';
import {
  UploadCertificateDto,
  ValidateCertificateDto,
} from './dto/certificate.dto';
import { certificateUploadOptions } from './certificate-upload.options';
import { EmisoresService } from '../emisores/emisores.service';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtPayload } from '../auth/dto/auth.dto';

@ApiTags('Certificates')
@ApiBearerAuth('JWT')
@Controller('certificates')
export class CertificateController {
  private readonly logger = new Logger(CertificateController.name);

  constructor(
    private readonly certificateService: CertificateService,
    private readonly binding: CertificateBindingService,
    private readonly emisoresService: EmisoresService,
  ) {}

  /**
   * GET /certificates/list-certs
   * Certificados del tenant del usuario (todos para SUPERADMIN)
   */
  @Get('list-certs')
  @ApiOperation({ summary: 'Listar certificados disponibles' })
  @ApiQuery({ name: 'page', required: false, description: 'Número de página' })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: 'Elementos por página',
  })
  @ApiResponse({ status: 200, description: 'Lista de certificados' })
  async listCertificates(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const all = (await this.binding.listar()).map((row) => this.describe(row));
    const total = all.length;

    let certificates = all;
    let pagination: Record<string, unknown> | null = null;
    if (page || limit) {
      const current = Math.max(1, parseInt(page ?? '', 10) || 1);
      const size = Math.max(
        1,
        Math.min(100, parseInt(limit ?? '', 10) || 10),
      );
      const totalPages = Math.ceil(total / size);
      certificates = all.slice((current - 1) * size, current * size);
      pagination = {
        page: current,
        limit: size,
        totalPages,
        hasNextPage: current < totalPages,
        hasPrevPage: current > 1,
      };
    }

    return { success: true, data: { certificates, total, pagination } };
  }

  /**
   * DELETE /certificates/delete-cert/:fileName
   * Delete a certificate
   */
  @Delete('delete-cert/:fileName')
  @ApiOperation({ summary: 'Eliminar un certificado' })
  @ApiParam({ name: 'fileName', description: 'Nombre del archivo .p12' })
  @ApiResponse({ status: 200, description: 'Certificado eliminado' })
  @ApiResponse({ status: 404, description: 'Certificado no encontrado' })
  async deleteCertificate(@Param('fileName') fileName: string) {
    const emisores = await this.binding.eliminar(fileName);

    return {
      success: true,
      data: {
        message: `Certificado ${fileName} eliminado correctamente`,
        emisoresActualizados: emisores.length,
        emisores,
      },
    };
  }

  /**
   * POST /certificates/upload-cert
   * Upload a P12 certificate with validation
   */
  @Post('upload-cert')
  @ApiOperation({ summary: 'Subir certificado P12 con validación' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['cert', 'password', 'ruc'],
      properties: {
        cert: { type: 'string', format: 'binary' },
        password: { type: 'string' },
        ruc: { type: 'string', example: '0924383631001' },
      },
    },
  })
  @ApiResponse({ status: 201, description: 'Certificado subido y validado' })
  @ApiResponse({ status: 400, description: 'Certificado inválido' })
  // El archivo se recibe en memoria: no se escribe nada antes de autorizar
  @UseInterceptors(FileInterceptor('cert', certificateUploadOptions))
  async uploadCertificate(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: UploadCertificateDto,
    @CurrentUser() user: JwtPayload,
  ) {
    if (!file) {
      throw new BadRequestException('No se proporcionó ningún archivo');
    }

    const { password, ruc } = body;
    if (!password) {
      throw new BadRequestException(
        'Se requiere la contraseña del certificado para validar su vigencia',
      );
    }
    if (!ruc) {
      throw new BadRequestException(
        'El RUC del emisor es obligatorio para vincular el certificado',
      );
    }

    // Validar acceso tenant antes de procesar
    const emisor = await this.emisoresService.validateRucAccess(ruc, user);

    const { fileName, validation } = await this.binding.vincular(
      emisor,
      file.buffer,
      password,
    );

    return {
      success: true,
      data: {
        message: 'Certificado subido y validado correctamente',
        fileName,
        size: file.size,
        uploadedAt: new Date().toISOString(),
        validation: {
          isValid: validation.isValid,
          expiryDate: validation.expiryDate,
          daysUntilExpiry: validation.daysUntilExpiry,
          subject: validation.subject,
        },
        warning: validation.warning,
        emisorBinding: {
          ruc,
          message: 'Certificado vinculado al emisor correctamente',
        },
      },
    };
  }

  /**
   * GET /certificates/cert-info/:fileName
   * Get certificate info
   */
  @Get('cert-info/:fileName')
  @ApiOperation({ summary: 'Obtener información de un certificado' })
  @ApiParam({ name: 'fileName', description: 'Nombre del archivo .p12' })
  @ApiResponse({ status: 200, description: 'Información del certificado' })
  async getCertificateInfo(@Param('fileName') fileName: string) {
    const row = await this.binding.buscar(fileName);
    return { success: true, data: this.describe(row) };
  }

  /**
   * POST /certificates/validate-cert/:fileName
   * Validate an existing certificate with password
   */
  @Post('validate-cert/:fileName')
  @ApiOperation({ summary: 'Validar certificado existente' })
  @ApiParam({ name: 'fileName', description: 'Nombre del archivo .p12' })
  @ApiResponse({ status: 200, description: 'Resultado de validación' })
  async validateCertificate(
    @Param('fileName') fileName: string,
    @Body() body: ValidateCertificateDto,
  ) {
    const row = await this.binding.buscar(fileName);

    const { password } = body;
    if (!password) {
      throw new BadRequestException(
        'Se requiere la contraseña del certificado',
      );
    }

    let validation;
    try {
      validation = this.certificateService.validateCertificateExpiry(
        row.certificado_nombre,
        password,
      );
    } catch (error) {
      throw new BadRequestException(
        `No se pudo validar el certificado. Verifique la contraseña. ${(error as Error).message || ''}`,
      );
    }

    const data = { fileName, validation };
    if (!validation.isValid) {
      throw new BadRequestException({
        success: false,
        error: validation.reason,
        data,
      });
    }

    return { success: true, data };
  }

  /** Datos públicos de un certificado: nunca rutas del servidor. */
  private describe(row: CertificadoRegistrado) {
    const name = row.certificado_nombre.split('/').pop()!;
    const path = this.certificateService.getCertificatePath(
      row.certificado_nombre,
    );
    const stats = existsSync(path) ? statSync(path) : null;
    return {
      name,
      size: stats?.size ?? null,
      createdAt: stats?.birthtime ?? null,
      modifiedAt: stats?.mtime ?? null,
      emisorRuc: row.ruc,
      emisorRazonSocial: row.razon_social,
      validoHasta: row.certificado_valido_hasta,
      sujeto: row.certificado_sujeto,
    };
  }
}
