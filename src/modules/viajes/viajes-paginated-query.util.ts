import { Prisma } from "@prisma/client";
import type { ViajesPaginatedQueryDto } from "./dto/viajes-paginated-query.dto";
import { REMITO_FISICO_VALORES } from "./viaje-datos-remito.util";
import {
  FACTURACION_ESTADOS_PENDIENTES,
  LIQUIDACION_ESTADOS_PENDIENTES,
} from "./viaje-estados";

/** Zona operativa de listados de viajes (misma que el front: America/Argentina/Buenos_Aires). */
export const VIAJES_FECHA_TZ = "America/Argentina/Buenos_Aires";

function parseYyyyMmDdDia(s: string): string | null {
  const t = s.trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : null;
}

/** Inicio del día de hoy en Argentina (UTC-3, sin horario de verano). */
function inicioHoyArgentina(): Date {
  const argentinaMs = Date.now() - 3 * 60 * 60 * 1000;
  const hoy = new Date(argentinaMs).toISOString().slice(0, 10);
  return new Date(`${hoy}T00:00:00.000-03:00`);
}

/** Inicio del día calendario en Argentina (UTC−3, sin horario de verano). */
function parseYyyyMmDdInicioAr(s: string): Date | null {
  const t = parseYyyyMmDdDia(s);
  if (!t) return null;
  const d = new Date(`${t}T00:00:00.000-03:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Fin del día calendario en Argentina (UTC−3). */
function parseYyyyMmDdFinAr(s: string): Date | null {
  const t = parseYyyyMmDdDia(s);
  if (!t) return null;
  const d = new Date(`${t}T23:59:59.999-03:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** `?incluir=id1,id2` → ids sin vacíos ni repetidos (máx. 500). */
export function parseIdsCsv(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  const ids = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set(ids)].slice(0, 500);
}

export function parseTipoFechaQuery(
  raw?: string,
): "carga" | "descarga" | undefined {
  const t = raw?.trim();
  return t === "carga" || t === "descarga" ? t : undefined;
}

export function parseFechaFiltroQuery(raw?: string): string | undefined {
  return parseYyyyMmDdDia(raw ?? "") ?? undefined;
}

/** Clave lexicográfica en hora Argentina (alineada con el listado del front). */
export function fechaSortKeyArgentina(d: Date): string {
  return d
    .toLocaleString("sv-SE", {
      timeZone: VIAJES_FECHA_TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    })
    .replace(" ", "T");
}

export function compareViajesFechaAr(
  a: Date | null,
  b: Date | null,
  dir: ViajesSortDir,
  tieBreak: () => number = () => 0,
): number {
  if (a == null && b == null) return tieBreak();
  if (a == null) return 1;
  if (b == null) return -1;
  const keyA = fechaSortKeyArgentina(a);
  const keyB = fechaSortKeyArgentina(b);
  if (keyA === keyB) return tieBreak();
  const mult = dir === "asc" ? 1 : -1;
  return keyA < keyB ? -mult : mult;
}

export const VIAJES_SORT_FIELDS = [
  "fecha_creacion",
  "fecha_carga",
  "fecha_descarga",
  "monto",
  "ganancia_bruta",
  // Orden por columna de la grilla (click en el encabezado).
  "id_sistema",
  "id_propio_1",
  "id_propio_2",
  "cliente",
  "transporte",
  "chofer",
  "origen_destino",
  "productos",
  "numero_contenedor",
  "despacho",
  "numero_remito",
  "remito_fisico",
  "escaneado",
  "etapa",
  "facturacion",
  "liquidacion",
  "observaciones",
] as const;

export type ViajesSortField = (typeof VIAJES_SORT_FIELDS)[number];
export type ViajesSortDir = "asc" | "desc";

/** Campos que se ordenan por texto (alfabético, números como números). */
export const VIAJES_SORT_FIELDS_TEXTO = [
  "id_sistema",
  "id_propio_1",
  "id_propio_2",
  "cliente",
  "transporte",
  "chofer",
  "origen_destino",
  "productos",
  "numero_contenedor",
  "despacho",
  "numero_remito",
  "remito_fisico",
  "escaneado",
  "etapa",
  "facturacion",
  "liquidacion",
  "observaciones",
] as const satisfies readonly ViajesSortField[];

export type ViajesSortFieldTexto = (typeof VIAJES_SORT_FIELDS_TEXTO)[number];

export const REMITO_FISICO_FILTRO_VALORES = [
  ...REMITO_FISICO_VALORES,
  "sin_especificar",
] as const;
export type RemitoFisicoFiltro = (typeof REMITO_FISICO_FILTRO_VALORES)[number];

export const ESCANEADO_FILTRO_VALORES = [
  "si",
  "no",
  "sin_especificar",
] as const;
export type EscaneadoFiltro = (typeof ESCANEADO_FILTRO_VALORES)[number];

export function parseRemitoFisicoFiltro(
  raw?: string,
): RemitoFisicoFiltro | undefined {
  const t = raw?.trim().toLowerCase();
  return (REMITO_FISICO_FILTRO_VALORES as readonly string[]).includes(t ?? "")
    ? (t as RemitoFisicoFiltro)
    : undefined;
}

export function parseEscaneadoFiltro(
  raw?: string,
): EscaneadoFiltro | undefined {
  const t = raw?.trim().toLowerCase();
  return (ESCANEADO_FILTRO_VALORES as readonly string[]).includes(t ?? "")
    ? (t as EscaneadoFiltro)
    : undefined;
}

/** Extrae filtros de remito y carga desde query/req para compartir entre controllers. */
export function extractViajesRemitoYCargaFiltros(
  readParam: (key: string) => string | undefined,
  query: Partial<
    Pick<
      ViajesPaginatedQueryDto,
      | "numeroContenedor"
      | "despacho"
      | "numeroRemito"
      | "remitoFisico"
      | "escaneado"
      | "producto"
      | "q"
    >
  >,
) {
  const text = (key: "numeroContenedor" | "despacho" | "numeroRemito" | "producto" | "q") => {
    const v = (readParam(key) ?? query[key])?.trim();
    return v ? v : undefined;
  };
  return {
    numeroContenedor: text("numeroContenedor"),
    despacho: text("despacho"),
    numeroRemito: text("numeroRemito"),
    remitoFisico: parseRemitoFisicoFiltro(
      readParam("remitoFisico") ?? query.remitoFisico,
    ),
    escaneado: parseEscaneadoFiltro(readParam("escaneado") ?? query.escaneado),
    producto: text("producto"),
    q: text("q"),
  };
}

const REMITO_FISICO_TEXTO: Record<string, string> = {
  si: "Sí",
  no: "No",
  foto: "Foto",
};

export function claveOrdenRemitoFisico(
  val: string | null | undefined,
): string | null {
  const v = val?.trim().toLowerCase();
  if (!v) return null;
  return REMITO_FISICO_TEXTO[v] ?? v;
}

export function claveOrdenEscaneado(
  val: boolean | null | undefined,
): string | null {
  if (val === true) return "Sí";
  if (val === false) return "No";
  return null;
}

export function esViajesSortTexto(
  sortBy: ViajesSortField,
): sortBy is ViajesSortFieldTexto {
  return (VIAJES_SORT_FIELDS_TEXTO as readonly string[]).includes(sortBy);
}

/** Etapa en orden del circuito, no alfabético. */
const ETAPA_ORDEN: Record<string, string> = {
  pendiente: "1",
  en_curso: "2",
  finalizado: "3",
  cancelado: "4",
};

/** Facturación y liquidación del viaje en orden del circuito (íconos de la columna Etapa). */
const FACTURACION_ORDEN: Record<string, string> = {
  sin_facturar: "1",
  borrador: "2",
  esperando_afip: "3",
  facturado: "4",
  cobrado: "5",
  error_afip: "6",
  anulado: "7",
};

const LIQUIDACION_ORDEN: Record<string, string> = {
  sin_liquidar: "1",
  borrador: "2",
  esperando_afip: "3",
  liquidado: "4",
  error_afip: "5",
  anulado: "6",
};

export function claveOrdenFacturacion(estado: string | null | undefined): string | null {
  const e = estado?.trim().toLowerCase();
  if (!e) return null;
  return FACTURACION_ORDEN[e] ?? `9${e}`;
}

/** Sin estado (viaje sin transportista externo) va al final, como todo vacío. */
export function claveOrdenLiquidacion(estado: string | null | undefined): string | null {
  const e = estado?.trim().toLowerCase();
  if (!e) return null;
  return LIQUIDACION_ORDEN[e] ?? `9${e}`;
}

export function claveOrdenEtapa(etapa: string | null | undefined): string | null {
  const e = etapa?.trim().toLowerCase();
  if (!e) return null;
  return ETAPA_ORDEN[e] ?? `9${e}`;
}


export function compareViajesOrdenNullable(
  a: number | null,
  b: number | null,
  dir: ViajesSortDir,
  tieBreak: () => number = () => 0,
): number {
  if (a == null && b == null) return tieBreak();
  if (a == null) return 1;
  if (b == null) return -1;
  if (a === b) return tieBreak();
  const mult = dir === "asc" ? 1 : -1;
  return (a - b) * mult;
}

export function parseViajesSortParams(
  sortBy?: string,
  sortDir?: string,
): { sortBy: ViajesSortField; sortDir: ViajesSortDir } {
  const rawBy = sortBy?.trim();
  const by = VIAJES_SORT_FIELDS.includes(rawBy as ViajesSortField)
    ? (rawBy as ViajesSortField)
    : undefined;
  const dirRaw = sortDir?.trim();
  const dir: ViajesSortDir | undefined =
    dirRaw === "asc" || dirRaw === "desc" ? dirRaw : undefined;
  return resolveViajesSort({ sortBy: by, sortDir: dir });
}

export function resolveViajesSort(query: ViajesPaginatedQueryDto): {
  sortBy: ViajesSortField;
  sortDir: ViajesSortDir;
} {
  const rawBy = query.sortBy?.trim();
  const sortBy = VIAJES_SORT_FIELDS.includes(rawBy as ViajesSortField)
    ? (rawBy as ViajesSortField)
    : "fecha_creacion";
  const rawDir = query.sortDir?.trim();
  const sortDir = rawDir === "asc" || rawDir === "desc" ? rawDir : "desc";
  return { sortBy, sortDir };
}

export function buildViajesPaginatedWhere(
  tenantId: string,
  query: ViajesPaginatedQueryDto,
): Prisma.ViajeWhereInput {
  const where: Prisma.ViajeWhereInput = { tenantId };

  const etapa = query.etapa?.trim();
  if (etapa) where.etapa = etapa;

  const facturacionEstado = query.facturacionEstado?.trim();
  if (facturacionEstado === "sin_facturar") {
    // "Sin facturar" = pendiente de facturar: incluye borradores, errores de AFIP y anuladas.
    where.facturacionEstado = { in: [...FACTURACION_ESTADOS_PENDIENTES] };
  } else if (facturacionEstado) {
    where.facturacionEstado = facturacionEstado;
  }

  const liquidacionEstado = query.liquidacionEstado?.trim();
  if (liquidacionEstado === "sin_liquidar") {
    // "Sin liquidar" = pendiente de liquidar: incluye borradores, errores de AFIP y anuladas.
    where.liquidacionEstado = { in: [...LIQUIDACION_ESTADOS_PENDIENTES] };
  } else if (liquidacionEstado) {
    where.liquidacionEstado = liquidacionEstado;
  }

  const cid = query.clienteId?.trim();
  if (cid) where.clienteId = cid;

  // El filtro de "Transporte" matchea tanto al contratante (transportistaId) como a
  // quien ejecuta el flete si difiere del contratante (transportistaEfectivoId) — la
  // columna de la grilla ya muestra ambos, así que filtrar por uno solo dejaba afuera
  // viajes donde el transportista buscado aparece como ejecutor de otro contratante.
  const tid = query.transportistaId?.trim();
  if (tid) {
    const prevAnd = where.AND;
    const andArr: Prisma.ViajeWhereInput[] = Array.isArray(prevAnd)
      ? [...prevAnd]
      : prevAnd != null
        ? [prevAnd]
        : [];
    where.AND = [
      ...andArr,
      { OR: [{ transportistaId: tid }, { transportistaEfectivoId: tid }] },
    ];
  }

  const chid = query.choferId?.trim();
  if (chid) where.choferId = chid;

  if (query.sinLiquidacionActiva) {
    const sinActiva: Prisma.ViajeWhereInput = {
      liquidacionesViaje: {
        none: {
          liquidacion: {
            ...(tid ? { transportistaId: tid } : {}),
            estado: { not: 'anulado' },
          },
        },
      },
    };
    const lid = query.incluirLiquidacionId?.trim();
    if (lid) {
      // "Sin liquidación activa" O "de esta liquidación". `where.tenantId` ya acota la
      // empresa, así que una liquidación de otra empresa no suma ningún viaje.
      const prevAnd = where.AND;
      const andArr: Prisma.ViajeWhereInput[] = Array.isArray(prevAnd)
        ? [...prevAnd]
        : prevAnd != null
          ? [prevAnd]
          : [];
      where.AND = [
        ...andArr,
        {
          OR: [
            sinActiva,
            { liquidacionesViaje: { some: { liquidacionId: lid } } },
          ],
        },
      ];
    } else {
      Object.assign(where, sinActiva);
    }
  }

  const tipoFecha = query.tipoFecha?.trim();
  const fDesde = query.fechaDesde?.trim();
  const fHasta = query.fechaHasta?.trim();
  if (tipoFecha === "carga" || tipoFecha === "descarga") {
    const range: Prisma.DateTimeNullableFilter = {};
    if (fDesde) {
      const a = parseYyyyMmDdInicioAr(fDesde);
      if (a) range.gte = a;
    }
    if (fHasta) {
      const b = parseYyyyMmDdFinAr(fHasta);
      if (b) range.lte = b;
    }
    if (Object.keys(range).length > 0) {
      if (tipoFecha === "carga") {
        where.fechaCarga = range;
      } else {
        where.fechaDescarga = range;
      }
    }
  }

  const periodo = query.periodo;
  if (periodo === "desde_hoy" || periodo === "anteriores") {
    const hoy = inicioHoyArgentina();
    const periodoRange: Prisma.DateTimeNullableFilter =
      periodo === "desde_hoy" ? { gte: hoy } : { lt: hoy };
    const periodoField =
      tipoFecha === "descarga" ? "fechaDescarga" : "fechaCarga";
    const existing = where[periodoField];
    if (existing && typeof existing === "object" && !Array.isArray(existing)) {
      where[periodoField] = {
        ...(existing as Prisma.DateTimeNullableFilter),
        ...periodoRange,
      };
    } else {
      where[periodoField] = periodoRange;
    }
  }

  const tipoUbicacion = query.tipoUbicacion?.trim();
  const uq = query.ubicacion?.trim();
  if ((tipoUbicacion === "origen" || tipoUbicacion === "destino") && uq) {
    const campo = tipoUbicacion === "origen" ? "origen" : "destino";
    const primeraComa = uq.indexOf(",");
    const soloCiudad =
      primeraComa === -1 ? uq : uq.slice(0, primeraComa).trim();
    const mode = Prisma.QueryMode.insensitive;

    const or: Prisma.ViajeWhereInput[] = [
      { [campo]: { startsWith: uq, mode } },
    ];
    if (soloCiudad.length >= 2 && soloCiudad !== uq) {
      or.push({ [campo]: { equals: soloCiudad, mode } });
      or.push({ [campo]: { startsWith: `${soloCiudad},`, mode } });
    }

    const prevAnd = where.AND;
    const andArr: Prisma.ViajeWhereInput[] = Array.isArray(prevAnd)
      ? [...prevAnd]
      : prevAnd != null
        ? [prevAnd]
        : [];
    where.AND = [...andArr, { OR: or }];
  }

  const pushAnd = (cond: Prisma.ViajeWhereInput) => {
    const prevAnd = where.AND;
    const andArr: Prisma.ViajeWhereInput[] = Array.isArray(prevAnd)
      ? [...prevAnd]
      : prevAnd != null
        ? [prevAnd]
        : [];
    where.AND = [...andArr, cond];
  };

  const mode = Prisma.QueryMode.insensitive;
  const qContenedor = query.numeroContenedor?.trim();
  if (qContenedor) {
    pushAnd({ numeroContenedor: { contains: qContenedor, mode } });
  }

  const qDespacho = query.despacho?.trim();
  if (qDespacho) {
    pushAnd({ despacho: { contains: qDespacho, mode } });
  }

  const qRemito = query.numeroRemito?.trim();
  if (qRemito) {
    pushAnd({ numeroRemito: { contains: qRemito, mode } });
  }

  const remitoFisico = parseRemitoFisicoFiltro(query.remitoFisico);
  if (remitoFisico === "sin_especificar") {
    pushAnd({ OR: [{ remitoFisico: null }, { remitoFisico: "" }] });
  } else if (remitoFisico) {
    pushAnd({ remitoFisico });
  }

  const escaneado = parseEscaneadoFiltro(query.escaneado);
  if (escaneado === "sin_especificar") {
    pushAnd({ escaneado: null });
  } else if (escaneado === "si") {
    pushAnd({ escaneado: true });
  } else if (escaneado === "no") {
    pushAnd({ escaneado: false });
  }

  const qProducto = query.producto?.trim();
  if (qProducto) {
    const matchLinea = {
      OR: [
        { producto: { nombre: { contains: qProducto, mode } } },
        { presentacion: { nombre: { contains: qProducto, mode } } },
      ],
    };
    pushAnd({
      OR: [
        { productosViaje: { some: matchLinea } },
        { clientesViaje: { some: { productosCliente: { some: matchLinea } } } },
      ],
    });
  }

  // Buscador general (dic 2026): un solo texto que matchea lo que se ve en la fila (número,
  // IDs propios, clientes, transportistas, chofer, origen/destino, remito, contenedor,
  // observaciones). Cada palabra tiene que aparecer en algún campo ("agnone rosario").
  const qBuscar = query.q?.trim();
  if (qBuscar) {
    const palabras = qBuscar.split(/\s+/).filter(Boolean).slice(0, 5);
    for (const palabra of palabras) {
      const c = { contains: palabra, mode };
      pushAnd({
        OR: [
          { numero: c },
          { numeroIdentificacionPersonalizado: c },
          { idPropio2: c },
          { origen: c },
          { destino: c },
          { numeroRemito: c },
          { numeroContenedor: c },
          { despacho: c },
          { observaciones: c },
          { cliente: { nombre: c } },
          { clientesViaje: { some: { cliente: { nombre: c } } } },
          { transportista: { nombre: c } },
          { transportistaEfectivo: { nombre: c } },
          { chofer: { nombre: c } },
          { destinosViaje: { some: { etiqueta: c } } },
        ],
      });
    }
  }

  return where;
}

export function buildViajesPrismaOrderBy(
  sortBy: ViajesSortField,
  sortDir: ViajesSortDir,
):
  | Prisma.ViajeOrderByWithRelationInput
  | Prisma.ViajeOrderByWithRelationInput[] {
  const nulls = "last" as const;
  switch (sortBy) {
    case "fecha_creacion":
      return { createdAt: sortDir };
    case "fecha_carga":
      return [{ fechaCarga: { sort: sortDir, nulls } }, { id: sortDir }];
    case "fecha_descarga":
      return [{ fechaDescarga: { sort: sortDir, nulls } }, { id: sortDir }];
    case "monto":
      return [{ monto: { sort: sortDir, nulls } }, { id: sortDir }];
    default:
      return { createdAt: "desc" };
  }
}
