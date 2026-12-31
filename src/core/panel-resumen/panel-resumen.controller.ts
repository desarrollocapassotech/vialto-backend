import { Controller, Get, Headers, Query, UnauthorizedException } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { claveValida } from './panel-resumen.util';
import { PanelResumenService } from './panel-resumen.service';

/**
 * Panel general de CapassoTech: el tracker interno pide acá el estado y los números de Vialto.
 * No usa Clerk: entra con `Authorization: Bearer <PANEL_RESUMEN_CLAVE>`, la clave del panel
 * (permiso resumen:leer). Sin la variable, responde 401 siempre.
 */
@ApiExcludeController()
@Controller('admin/resumen')
export class PanelResumenController {
  constructor(private readonly resumen: PanelResumenService) {}

  @Get()
  obtener(@Headers('authorization') auth: string | undefined, @Query('solo') solo?: string) {
    if (!claveValida(auth, process.env.PANEL_RESUMEN_CLAVE)) {
      throw new UnauthorizedException('Clave del panel inválida.');
    }
    return this.resumen.resumen(solo === 'estado');
  }
}
