import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import type { Observable } from 'rxjs';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { estaEnSoloLectura } from './autoservicio.constants';

const METODOS_LECTURA = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Rutas que se pueden usar igual con la prueba vencida (ej. "Quiero suscribirme"). */
const RUTAS_PERMITIDAS = ['/api/autoservicio/'];
const CACHE_MS = 60 * 1000;

export const MENSAJE_SOLO_LECTURA =
  'Tu prueba gratis terminó. Podés ver y exportar tus datos; para seguir cargando, suscribite.';

type Cacheado = { soloLectura: boolean; hasta: number };

/**
 * Global: con la prueba gratis vencida (o la suscripción cancelada) la empresa queda en
 * solo lectura. Deja pasar todo GET (ver, listar, exportar) y bloquea crear/editar/borrar,
 * tanto desde la app (token de Clerk) como desde la app de choferes (token de chofer).
 * Corre después de los guards, cuando `req.auth` / `req.choferAuth` ya están cargados.
 * Superadmin nunca se bloquea. Empresas cargadas a mano (estado ACTIVE) no se tocan.
 */
@Injectable()
export class SoloLecturaInterceptor implements NestInterceptor {
  private readonly cache = new Map<string, Cacheado>();

  constructor(private readonly prisma: PrismaService) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest();
    if (METODOS_LECTURA.has(String(req.method).toUpperCase())) return next.handle();
    const url = String(req.originalUrl ?? req.url ?? '');
    if (RUTAS_PERMITIDAS.some((r) => url.startsWith(r))) return next.handle();

    const auth = req.auth as { role?: string | null; tenantId?: string | null } | undefined;
    if (auth?.role === 'superadmin') return next.handle();
    const tenantId: string | undefined = auth?.tenantId ?? req.choferAuth?.tenantId ?? undefined;
    if (!tenantId) return next.handle();

    if (await this.soloLectura(tenantId)) {
      throw new ForbiddenException({ statusCode: 403, code: 'PRUEBA_VENCIDA', message: MENSAJE_SOLO_LECTURA });
    }
    return next.handle();
  }

  private async soloLectura(tenantId: string): Promise<boolean> {
    const ahora = Date.now();
    const c = this.cache.get(tenantId);
    if (c && c.hasta > ahora) return c.soloLectura;
    const t = await this.prisma.tenant.findUnique({
      where: { clerkOrgId: tenantId },
      select: { estadoSuscripcion: true, trialEndsAt: true },
    });
    const soloLectura = estaEnSoloLectura(t);
    this.cache.set(tenantId, { soloLectura, hasta: ahora + CACHE_MS });
    if (this.cache.size > 5000) this.cache.clear();
    return soloLectura;
  }
}
