import { BadRequestException, Body, Controller, Get, HttpCode, HttpStatus, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { ClerkAuthGuard, type AuthPayload } from '../auth/clerk-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentAuth } from '../auth/current-auth.decorator';
import { TenantGuard } from '../../shared/guards/tenant.guard';
import { AutoservicioService } from './autoservicio.service';
import { CrearPruebaDto } from './dto/crear-prueba.dto';

function tenantDe(auth: AuthPayload): string {
  if (!auth.tenantId) throw new BadRequestException('Elegí tu empresa para continuar.');
  return auth.tenantId;
}

/**
 * Prueba gratis por autoservicio. Las rutas usan siempre el tenant del token (nunca del request).
 * `POST prueba` es la única que no exige empresa: la crea.
 */
@ApiTags('Autoservicio')
@ApiBearerAuth('clerk-jwt')
@Controller('autoservicio')
@UseGuards(ClerkAuthGuard)
export class AutoservicioController {
  constructor(private readonly service: AutoservicioService) {}

  @ApiOperation({ summary: 'Crear empresa en prueba gratis de Combustible (usuario recién registrado, sin empresa)' })
  @Post('prueba')
  crearPrueba(@Body() dto: CrearPruebaDto, @CurrentAuth() auth: AuthPayload, @Req() req: Request) {
    const fwd = req.headers['x-forwarded-for'];
    const ip = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(',')[0]?.trim() || req.ip || null;
    return this.service.crearPrueba(auth, dto, { ip, userAgent: req.headers['user-agent'] ?? null });
  }

  @ApiOperation({ summary: 'Estado de la prueba y del onboarding de la empresa logueada' })
  @Get('estado')
  @UseGuards(TenantGuard)
  estado(@CurrentAuth() auth: AuthPayload) {
    return this.service.estado(tenantDe(auth));
  }

  @ApiOperation({ summary: 'Borrar los datos de ejemplo de la prueba (admin)' })
  @Post('datos-ejemplo/borrar')
  @UseGuards(TenantGuard, RolesGuard)
  @Roles('admin', 'org:admin')
  borrarDatosEjemplo(@CurrentAuth() auth: AuthPayload) {
    return this.service.borrarDatosEjemplo(tenantDe(auth));
  }

  @ApiOperation({ summary: 'Avisar internamente que la empresa quiere suscribirse' })
  @Post('quiero-suscribirme')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantGuard)
  quiereSuscribirse(@CurrentAuth() auth: AuthPayload) {
    return this.service.quiereSuscribirse(tenantDe(auth), auth.userId);
  }
}
