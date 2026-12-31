import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { inicioDelMesAr, peorNivel, versionDelDeploy, type Chequeo, type ResumenPanel } from './panel-resumen.util';

const ARRANQUE = new Date();
const DIAS_30_MS = 30 * 86_400_000;
const APP_URL = 'https://admin.vialto.uno';

/**
 * Estado y números de Vialto para el panel general de CapassoTech.
 *
 * Es el único lugar, junto al superadmin, que cuenta entre todas las empresas: no hay tenant en el
 * pedido (lo hace el tracker con la clave del panel) y solo devuelve totales, nunca filas. Por eso
 * las consultas no llevan `tenantId` (ver docs/reglas-multitenant.md); no agregar acá nada que
 * devuelva datos de una empresa.
 *
 * `estado` y `version` no tocan la base: con `soloEstado` no se consulta nada (chequeo liviano que
 * no despierta Neon).
 */
@Injectable()
export class PanelResumenService {
  private readonly log = new Logger(PanelResumenService.name);

  constructor(private readonly prisma: PrismaService) {}

  async resumen(soloEstado: boolean): Promise<ResumenPanel> {
    const chequeos: Chequeo[] = [{ id: 'servicio', nombre: 'Servicio', nivel: 'ok' }];
    const base: ResumenPanel = {
      contrato: '1',
      proyecto: { id: 'vialto', nombre: 'Vialto' },
      generadoEn: new Date().toISOString(),
      estado: { nivel: 'ok', detalle: null, chequeos },
      version: versionDelDeploy(process.env, ARRANQUE),
      enlaces: { admin: APP_URL },
    };
    if (soloEstado) return base;

    const inicio = Date.now();
    try {
      const ahora = new Date();
      const hace30 = new Date(ahora.getTime() - DIAS_30_MS);
      const mes = inicioDelMesAr(ahora);
      const [activas, pruebas, viajesMes, cargasMes, usuarios] = await Promise.all([
        this.prisma.tenant.count({ where: { estadoSuscripcion: 'ACTIVE' } }),
        this.prisma.tenant.count({ where: { estadoSuscripcion: 'TRIAL', trialEndsAt: { gt: ahora } } }),
        this.prisma.viaje.count({ where: { createdAt: { gte: mes } } }),
        this.prisma.cargaCombustible.count({ where: { createdAt: { gte: mes }, esEjemplo: false } }),
        this.usuariosQueCargaron(hace30),
      ]);
      chequeos.push({ id: 'base', nombre: 'Base de datos', nivel: 'ok', latenciaMs: Date.now() - inicio });
      base.metricas = [
        { id: 'tenants_activos', nombre: 'Empresas activas', valor: activas, unidad: 'empresas', grupo: 'uso' },
        { id: 'usuarios_activos_30d', nombre: 'Personas que cargaron datos (30 días)', valor: usuarios, unidad: 'personas', grupo: 'uso' },
        { id: 'viajes_mes', nombre: 'Viajes del mes', valor: viajesMes, unidad: 'viajes', grupo: 'negocio' },
        { id: 'cargas_combustible_mes', nombre: 'Cargas de combustible del mes', valor: cargasMes, unidad: 'cargas', grupo: 'negocio' },
        { id: 'pruebas_en_curso', nombre: 'Pruebas gratis en curso', valor: pruebas, unidad: 'empresas', grupo: 'negocio' },
      ];
    } catch (e) {
      this.log.warn(`Resumen del panel sin base: ${(e as Error).message}`);
      chequeos.push({ id: 'base', nombre: 'Base de datos', nivel: 'caido', detalle: 'No respondió' });
    }
    base.estado.nivel = peorNivel(chequeos);
    base.estado.detalle = base.estado.nivel === 'ok' ? null : 'La base de datos no respondió';
    return base;
  }

  /**
   * Vialto no guarda el último ingreso (los usuarios viven en Clerk): cuenta quiénes cargaron viajes,
   * combustible o stock en los últimos 30 días. Incluye a los choferes que cargan desde la app.
   */
  private async usuariosQueCargaron(desde: Date): Promise<number> {
    const [viajes, cargas, stock] = await Promise.all([
      this.prisma.viaje.groupBy({ by: ['createdBy'], where: { createdAt: { gte: desde } } }),
      this.prisma.cargaCombustible.groupBy({ by: ['createdBy'], where: { createdAt: { gte: desde }, esEjemplo: false } }),
      this.prisma.movimientoStock.groupBy({ by: ['createdBy'], where: { createdAt: { gte: desde }, NOT: { createdBy: '' } } }),
    ]);
    return new Set([...viajes, ...cargas, ...stock].map((g) => g.createdBy)).size;
  }
}
