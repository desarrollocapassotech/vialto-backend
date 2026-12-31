import { Module } from '@nestjs/common';
import { PanelResumenController } from './panel-resumen.controller';
import { PanelResumenService } from './panel-resumen.service';

/** Resumen para el panel general de CapassoTech (tracker interno). Solo lectura y solo conteos. */
@Module({
  controllers: [PanelResumenController],
  providers: [PanelResumenService],
})
export class PanelResumenModule {}
