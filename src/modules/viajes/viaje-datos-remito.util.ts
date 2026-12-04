export const REMITO_FISICO_VALORES = ["si", "no", "foto"] as const;
export type RemitoFisicoValor = (typeof REMITO_FISICO_VALORES)[number];

/** Normaliza texto opcional: trim y convierte vacío en null; valores no string se dejan para class-validator. */
export function normalizeOptionalText({
  value,
}: {
  value: unknown;
}): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return value as string;
  const s = value.trim();
  return s === "" ? null : s;
}

/** Normaliza estado de remito físico ("si" | "no" | "foto"); vacío se guarda como null. */
export function normalizeRemitoFisico({
  value,
}: {
  value: unknown;
}): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return value as string;
  const s = value.trim().toLowerCase();
  return s === "" ? null : s;
}

/** Normaliza booleano opcional; vacío o null limpian el campo; valores inválidos quedan tal cual para class-validator. */
export function normalizeOptionalBoolean({
  value,
}: {
  value: unknown;
}): boolean | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "boolean") return value;
  if (value === 1) return true;
  if (value === 0) return false;
  if (typeof value === "string") {
    const s = value.trim().toLowerCase();
    if (s === "") return null;
    if (s === "true" || s === "1") return true;
    if (s === "false" || s === "0") return false;
  }
  return value as boolean;
}

export type DatosRemitoInput = {
  numeroContenedor?: string | null;
  despacho?: string | null;
  numeroRemito?: string | null;
  remitoFisico?: string | null;
  escaneado?: boolean | null;
};

export function datosRemitoParaCreate(dto: DatosRemitoInput) {
  return {
    numeroContenedor: dto.numeroContenedor?.trim() || null,
    despacho: dto.despacho?.trim() || null,
    numeroRemito: dto.numeroRemito?.trim() || null,
    remitoFisico: dto.remitoFisico?.trim().toLowerCase() || null,
    escaneado: dto.escaneado ?? null,
  };
}

export function datosRemitoParaUpdate(dto: DatosRemitoInput) {
  return {
    ...(dto.numeroContenedor !== undefined
      ? { numeroContenedor: dto.numeroContenedor?.trim() || null }
      : {}),
    ...(dto.despacho !== undefined
      ? { despacho: dto.despacho?.trim() || null }
      : {}),
    ...(dto.numeroRemito !== undefined
      ? { numeroRemito: dto.numeroRemito?.trim() || null }
      : {}),
    ...(dto.remitoFisico !== undefined
      ? { remitoFisico: dto.remitoFisico?.trim().toLowerCase() || null }
      : {}),
    ...(dto.escaneado !== undefined ? { escaneado: dto.escaneado ?? null } : {}),
  };
}
