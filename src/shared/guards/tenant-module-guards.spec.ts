/**
 * TenantGuard + ModuleGuard: la empresa se lee una sola vez por pedido.
 * Correr: npx ts-node src/shared/guards/tenant-module-guards.spec.ts
 */
import * as assert from 'node:assert/strict';
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TenantGuard } from './tenant.guard';
import { ModuleGuard } from './module.guard';

function ctx(req: Record<string, unknown>) {
  return {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => () => undefined,
    getClass: () => class {},
  } as never;
}

function prismaFalso(tenants: Record<string, string[]>) {
  let consultas = 0;
  return {
    get consultas() {
      return consultas;
    },
    tenant: {
      findUnique: async ({ where }: { where: { clerkOrgId: string } }) => {
        consultas++;
        const modules = tenants[where.clerkOrgId];
        return modules ? { clerkOrgId: where.clerkOrgId, modules } : null;
      },
    },
  };
}

const reflector = { getAllAndOverride: () => ['cuenta-corriente'] } as unknown as Reflector;

async function main() {
  {
    const prisma = prismaFalso({ org_a: ['cuenta-corriente'] });
    const req = { auth: { tenantId: 'org_a', role: 'admin' } };
    assert.equal(await new TenantGuard(prisma as never).canActivate(ctx(req)), true);
    assert.equal(await new ModuleGuard(prisma as never, reflector).canActivate(ctx(req)), true);
    assert.equal(prisma.consultas, 1);
    console.log('✓ con TenantGuard antes, una sola consulta a la empresa');
  }
  {
    const prisma = prismaFalso({ org_a: ['viajes'] });
    const req = { auth: { tenantId: 'org_a', role: 'admin' } };
    await new TenantGuard(prisma as never).canActivate(ctx(req));
    await assert.rejects(new ModuleGuard(prisma as never, reflector).canActivate(ctx(req)), ForbiddenException);
    console.log('✓ sin el módulo sigue dando 403');
  }
  {
    const prisma = prismaFalso({ org_a: ['cuenta-corriente'] });
    const req = { auth: { tenantId: 'org_a', role: 'admin' } };
    assert.equal(await new ModuleGuard(prisma as never, reflector).canActivate(ctx(req)), true);
    assert.equal(prisma.consultas, 1);
    console.log('✓ ModuleGuard solo (sin TenantGuard) consulta como antes');
  }
  {
    const prisma = prismaFalso({ org_a: ['cuenta-corriente'], org_b: [] });
    const req: Record<string, unknown> = { auth: { tenantId: 'org_a', role: 'admin' } };
    await new TenantGuard(prisma as never).canActivate(ctx(req));
    req.auth = { tenantId: 'org_b', role: 'admin' };
    await assert.rejects(new ModuleGuard(prisma as never, reflector).canActivate(ctx(req)), ForbiddenException);
    console.log('✓ lo guardado de una empresa nunca se usa para otra');
  }
  {
    const prisma = prismaFalso({});
    const req = { auth: { tenantId: 'org_x', role: 'admin' } };
    await assert.rejects(new TenantGuard(prisma as never).canActivate(ctx(req)), ForbiddenException);
    console.log('✓ empresa inexistente sigue dando 403');
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
