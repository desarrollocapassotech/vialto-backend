import { CanActivate, ExecutionContext, Injectable, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../prisma/prisma.service';
import { MODULE_KEY } from '../decorators/require-module.decorator';
import { tieneAlgunModulo } from '../util/tenant-modules.util';
import { modulosDelRequest } from './tenant-request-cache';

@Injectable()
export class ModuleGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredModules = this.reflector.getAllAndOverride<string[]>(MODULE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!requiredModules || requiredModules.length === 0) return true;

    const auth = context.switchToHttp().getRequest().auth as {
      role?: string | null;
      tenantId?: string | null;
    };

    /** Superadmin puede auditar cualquier org sin depender de módulos habilitados. */
    if (auth.role === 'superadmin') return true;

    const { tenantId } = auth;
    if (!tenantId) throw new ForbiddenException('Tenant no identificado');

    // Si el TenantGuard ya leyó la empresa en este mismo pedido, se reusan sus módulos.
    const modules =
      modulosDelRequest(context.switchToHttp().getRequest(), tenantId) ??
      (
        await this.prisma.tenant.findUnique({
          where: { clerkOrgId: tenantId },
          select: { modules: true },
        })
      )?.modules;

    const tieneAlguno = tieneAlgunModulo(modules, requiredModules);
    if (!tieneAlguno) {
      throw new ForbiddenException(`Se requiere alguno de los módulos: ${requiredModules.join(', ')}`);
    }

    return true;
  }
}
