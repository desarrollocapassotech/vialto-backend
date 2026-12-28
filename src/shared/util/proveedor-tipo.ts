import { BadRequestException } from '@nestjs/common';

/**
 * Tipos de proveedor (tabla `transportistas`). Espejo en el front:
 * `vialto-frontend/src/lib/proveedorTipo.ts`.
 *
 * - `transportista`: flota de terceros (Viajes, Liquidaciones, Choferes, Vehículos, PAUT).
 * - `intermediario`: contrata viajes y se liquida en empresas sin ARCA (Viajes y Liquidaciones).
 * - `taller`: único tipo que se ofrece en las órdenes de trabajo de Mantenimiento.
 * - `otro`: cualquier otro proveedor (solo Cuenta corriente).
 */
export const PROVEEDOR_TIPOS = ['transportista', 'intermediario', 'taller', 'otro'] as const;
export type ProveedorTipo = (typeof PROVEEDOR_TIPOS)[number];

export const PROVEEDOR_TIPO_LABEL: Record<ProveedorTipo, string> = {
  transportista: 'Transportista',
  intermediario: 'Intermediario',
  taller: 'Taller',
  otro: 'Otro',
};

/** Tipos de proveedor habilitados para asignarse a un viaje y liquidar fletes. */
export const PROVEEDOR_TIPOS_FLETE: readonly ProveedorTipo[] = [
  'transportista',
  'intermediario',
];

export function esProveedorTipo(v: unknown): v is ProveedorTipo {
  return typeof v === 'string' && (PROVEEDOR_TIPOS as readonly string[]).includes(v);
}

export function esProveedorTipoFlete(v: unknown): boolean {
  return typeof v === 'string' && (PROVEEDOR_TIPOS_FLETE as readonly string[]).includes(v);
}

type TenantModulesReader = {
  tenant?: {
    findUnique?: (args: {
      where: { clerkOrgId: string };
      select: { modules: true };
    }) => Promise<{ modules?: string[] | null } | null>;
  };
};

/** Indica si el tenant tiene habilitado el módulo de emisión Líquido Producto ARCA. */
export async function tenantTieneLiquidoProductoArca(
  prisma: TenantModulesReader,
  tenantId: string,
): Promise<boolean> {
  const findUnique = prisma.tenant?.findUnique;
  if (!findUnique) return false;
  const tenant = await findUnique({
    where: { clerkOrgId: tenantId },
    select: { modules: true },
  });
  return (tenant?.modules ?? []).some(
    (m) => m.toLowerCase() === 'emision-liquido-producto-arca',
  );
}

/** Los intermediarios solo están habilitados en empresas sin emisión ARCA. */
export async function assertIntermediarioHabilitadoParaTenant(
  prisma: TenantModulesReader,
  tenantId: string,
): Promise<void> {
  if (await tenantTieneLiquidoProductoArca(prisma, tenantId)) {
    throw new BadRequestException(
      'El tipo de proveedor Intermediario no está habilitado para empresas con emisión ARCA.',
    );
  }
}

/** Filtro Prisma para los proveedores que pueden hacer un flete propio (con flota/choferes). */
export const WHERE_SOLO_TRANSPORTISTAS = { tipo: 'transportista' } as const;
