import {
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsDefined,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  CampoAdicionalDto,
  CompradorDto,
  DetalleFacturaDto,
  PagoDto,
} from '../../sri/dto/common.dto';
import { DetalleNotaCreditoDto } from '../../sri/dto/nota-credito.dto';
import { EmisorAmbiente } from '../../emisores/dto';
import { WEBHOOK_EVENTS, WebhookEvent } from '../../webhooks/dto';

const FECHA = /^\d{2}\/\d{2}\/\d{4}$/;
const TRES_DIGITOS = /^\d{3}$/;

export class ProvisionTenantDto {
  @ApiProperty({ description: 'Nombre de la clínica' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  nombre: string;
}

export class UpsertEmisorDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  razonSocial: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  direccionMatriz: string;

  @ApiProperty({ enum: EmisorAmbiente })
  @IsEnum(EmisorAmbiente)
  ambiente: EmisorAmbiente;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  nombreComercial?: string;

  @IsOptional()
  @IsBoolean()
  obligadoContabilidad?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  contribuyenteEspecial?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5)
  agenteRetencion?: string;

  @IsOptional()
  @IsBoolean()
  contribuyenteRimpe?: boolean;
}

export class CertificadoPasswordDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  password: string;
}

/** Último número ya usado en otro sistema; la emisión continúa desde ahí. */
export class SecuencialInicialDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(999999999)
  factura?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(999999999)
  notaCredito?: number;
}

export class UpsertPuntoEmisionDto {
  @ApiProperty({ example: '001' })
  @Matches(TRES_DIGITOS, { message: 'establecimiento debe tener 3 dígitos' })
  establecimiento: string;

  @ApiProperty({ example: '001' })
  @Matches(TRES_DIGITOS, { message: 'puntoEmision debe tener 3 dígitos' })
  puntoEmision: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  direccionEstablecimiento?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  descripcion?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => SecuencialInicialDto)
  secuencialInicial?: SecuencialInicialDto;
}

export class UpsertWebhookDto {
  @ApiProperty({ example: 'https://api.clinica.ec/webhooks/facturacion' })
  @IsUrl({
    require_tld: false,
    require_protocol: true,
    protocols: ['http', 'https'],
  })
  url: string;

  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsIn(WEBHOOK_EVENTS as unknown as string[], { each: true })
  eventos?: WebhookEvent[];

  @IsOptional()
  @IsBoolean()
  regenerarSecreto?: boolean;
}

export class ReferenciaDto {
  @ApiProperty({ example: 'PATIENT_PAYMENT' })
  @Matches(/^[A-Za-z0-9_.-]{1,50}$/, {
    message: 'referencia.tipo admite letras, números, _ . - (máx. 50)',
  })
  tipo: string;

  @ApiProperty({ example: '7c1d0c1e-2f5a-4a1b-9a57-3c0b6f0d9a11' })
  @Matches(/^[A-Za-z0-9_.:-]{1,100}$/, {
    message: 'referencia.id admite letras, números, _ . : - (máx. 100)',
  })
  id: string;
}

/** Datos comunes de una emisión. El bloque `emisor` lo arma el servidor. */
export class InternalEmisionDto {
  @ApiProperty({ type: ReferenciaDto })
  @IsDefined()
  @ValidateNested()
  @Type(() => ReferenciaDto)
  referencia: ReferenciaDto;

  @ApiPropertyOptional({
    description: 'Obligatorio solo si el tenant tiene más de un emisor',
  })
  @IsOptional()
  @Matches(/^\d{13}$/, { message: 'rucEmisor debe tener 13 dígitos' })
  rucEmisor?: string;

  @ApiPropertyOptional({
    description: 'Obligatorio si el emisor tiene más de un punto de emisión',
  })
  @IsOptional()
  @Matches(TRES_DIGITOS, { message: 'establecimiento debe tener 3 dígitos' })
  establecimiento?: string;

  @IsOptional()
  @Matches(TRES_DIGITOS, { message: 'puntoEmision debe tener 3 dígitos' })
  puntoEmision?: string;

  @ApiProperty({ example: '26/11/2026' })
  @Matches(FECHA, { message: 'La fecha debe tener el formato dd/mm/yyyy' })
  fechaEmision: string;

  @ApiProperty({ type: CompradorDto })
  @IsDefined()
  @ValidateNested()
  @Type(() => CompradorDto)
  comprador: CompradorDto;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CampoAdicionalDto)
  infoAdicional?: CampoAdicionalDto[];
}

export class InternalFacturaDto extends InternalEmisionDto {
  @ApiProperty({ type: [DetalleFacturaDto] })
  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => DetalleFacturaDto)
  detalles: DetalleFacturaDto[];

  @ApiProperty({ type: [PagoDto] })
  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => PagoDto)
  pagos: PagoDto[];

  @IsOptional()
  @IsString()
  guiaRemision?: string;
}

export class InternalNotaCreditoDto extends InternalEmisionDto {
  @ApiProperty({ example: '01' })
  @Matches(/^\d{2}$/, { message: 'El código debe tener 2 dígitos' })
  codDocModificado: string;

  @ApiProperty({ example: '001-001-000000001' })
  @Matches(/^\d{3}-\d{3}-\d{9}$/, {
    message: 'El formato debe ser 001-001-000000001',
  })
  numDocModificado: string;

  @ApiProperty({ example: '20/11/2026' })
  @Matches(FECHA, { message: 'La fecha debe tener el formato dd/mm/yyyy' })
  fechaEmisionDocSustento: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  motivo: string;

  @ApiProperty({ type: [DetalleNotaCreditoDto] })
  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => DetalleNotaCreditoDto)
  detalles: DetalleNotaCreditoDto[];
}

export class InternalSincronizarDto {
  @IsOptional()
  @Matches(/^\d{13}$/, { message: 'rucEmisor debe tener 13 dígitos' })
  rucEmisor?: string;

  @IsOptional()
  @IsBoolean()
  reintentar?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  limite?: number;
}
