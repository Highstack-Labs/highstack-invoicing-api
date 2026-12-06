import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { SriModule } from '../sri/sri.module';
import { EmisoresModule } from '../emisores/emisores.module';
import { PuntosEmisionModule } from '../puntos-emision/puntos-emision.module';
import { CertificateModule } from '../certificate/certificate.module';
import { WebhooksModule } from '../webhooks/webhooks.module';
import { InternalConfigController } from './internal-config.controller';
import { InternalBillingController } from './internal-billing.controller';
import { InternalProvisioningService } from './internal-provisioning.service';
import { InternalBillingService } from './internal-billing.service';

/** API servidor-a-servidor para el sistema clínico (`/internal/v1`). */
@Module({
  imports: [
    // JwtService propio: no comparte secreto con el login de usuarios
    JwtModule.register({}),
    SriModule,
    EmisoresModule,
    PuntosEmisionModule,
    CertificateModule,
    WebhooksModule,
  ],
  controllers: [InternalConfigController, InternalBillingController],
  providers: [InternalProvisioningService, InternalBillingService],
})
export class InternalApiModule {}
