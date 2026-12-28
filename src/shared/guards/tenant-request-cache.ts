/**
 * Módulos de la empresa leídos una sola vez por pedido HTTP (no entre pedidos: un cambio de
 * módulos se ve en el pedido siguiente). Lo guarda el TenantGuard y lo usa el ModuleGuard.
 * Se guarda junto con el tenantId para no usarlo nunca con otra empresa.
 */
const CLAVE = '__vialtoTenantModulos';

type ConModulos = { [CLAVE]?: { tenantId: string; modules: string[] } };

export function guardarModulosEnRequest(req: unknown, tenantId: string, modules: string[]) {
  if (req && typeof req === 'object') (req as ConModulos)[CLAVE] = { tenantId, modules };
}

export function modulosDelRequest(req: unknown, tenantId: string): string[] | undefined {
  const guardado = req && typeof req === 'object' ? (req as ConModulos)[CLAVE] : undefined;
  return guardado && guardado.tenantId === tenantId ? guardado.modules : undefined;
}
