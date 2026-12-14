import { Module } from '@nestjs/common';
import { IntegracionArcaModule } from '../liquidaciones-arca/liquidaciones-arca.module';
import { FacturacionController } from './facturacion.controller';
import { FacturacionService } from './facturacion.service';

@Module({
  imports: [IntegracionArcaModule],
  controllers: [FacturacionController],
  providers: [FacturacionService],
  exports: [FacturacionService],
})
export class FacturacionModule {}
