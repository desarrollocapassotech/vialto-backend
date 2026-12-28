import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { guardarModulosEnRequest } from './tenant-request-cache';

/**
 * Si hay tenantId en el token, verifica que exista fila en `tenants`.
 * Sin tenantId (p. ej. operaciones solo superadmin) deja pasar.
 */
@Injectable()
export class TenantGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const auth = context.switchToHttp().getRequest().auth;
    if (!auth?.tenantId) return true;
    if (auth.role === 'superadmin') return true;

    // Trae también los módulos: el ModuleGuard que corre después los toma del request y
    // no vuelve a consultar la empresa (una consulta menos por pedido, dic 2026).
    const tenant = await this.prisma.tenant.findUnique({
      where: { clerkOrgId: auth.tenantId },
      select: { clerkOrgId: true, modules: true },
    });

    if (!tenant) {
      throw new ForbiddenException(
        'La organización no está registrada en Vialto. Contactá a soporte.',
      );
    }

    guardarModulosEnRequest(context.switchToHttp().getRequest(), tenant.clerkOrgId, tenant.modules);
    return true;
  }
}
