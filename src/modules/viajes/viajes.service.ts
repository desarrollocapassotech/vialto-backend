import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "crypto";
import { PrismaService } from "../../shared/prisma/prisma.service";
import { CloudinaryService } from "../../shared/storage/cloudinary.service";
import { ViajesAutoEstadoService } from "./viajes-auto-estado.service";
import { TenantFieldConfigService } from "../../core/tenant-field-config/tenant-field-config.service";
import { CreateViajeDto } from "./dto/create-viaje.dto";
import { AddGastoDto } from "./dto/add-gasto.dto";
import { AddPagoTransportistaDto } from "./dto/add-pago-transportista.dto";
import { generateNumeroViaje } from "./generate-viaje-numero";
import {
  assertTransportistaEfectivoSubcontratacion,
  mergeViajeOperacionIds,
  resolveContratanteRealizaFlete,
  resolveTransportistaEfectivoIdPersist,
} from "./viaje-operacion-exclusiva";
import {
  assertPresentacionesDelViaje,
  assertVehiculosDelViaje,
  idsProductosDelViaje,
  normalizarDestinosDelViaje,
  normalizarYValidarProductoItems,
  presentacionIdsSinProductoDelViaje,
  reemplazarDestinosDelViaje,
  reemplazarProductosDelViaje,
  reemplazarVehiculosDelViaje,
  ultimoDestinoEtiqueta,
  viajeDestinosViajeInclude,
  VIAJE_INCLUDE_VEHICULOS_INCLUDE,
  type ViajeConVehiculosViaje,
  type ViajeProductoItemNormalizado,
} from "./viaje-vehiculos.helper";
import {
  evaluarValorizacionViaje,
  resolverEtapaAutomaticaViaje,
} from "./viaje-valorizacion.util";
import { resolverMontoInput } from "./viaje-montos.util";
import {
  datosRemitoParaCreate,
  datosRemitoParaUpdate,
} from "./viaje-datos-remito.util";
import {
  assertClientesDelViaje,
  assertProductosClientesDelViaje,
  normalizarClientesDelViaje,
  reemplazarClientesDelViaje,
  viajeClientesViajeInclude,
  type ViajeClienteItem,
} from "./viaje-clientes.helper";
import { labelEnFrase, productoLabelsDeTenant } from "../../shared/util/producto-label.util";
import { UpdateViajeDto } from "./dto/update-viaje.dto";
import { ViajesPaginatedQueryDto } from "./dto/viajes-paginated-query.dto";
import {
  VIAJE_ETAPAS_SET,
  esEtapaFinal,
  normalizarEtapaViaje,
  FACTURACION_ESTADOS_DISPONIBLES,
  FACTURACION_ESTADOS_PENDIENTES,
  LIQUIDACION_ESTADOS_DISPONIBLES,
  LIQUIDACION_ESTADOS_PENDIENTES,
  viajeBloqueaOtrosGastos,
  type ViajeEtapa,
} from "./viaje-estados";
import { syncLiquidacionEstadoViaje } from "./viaje-estado-financiero";
import {
  actualizarEstadoCargoLiquidacionCc,
  calcularAcordadoTransportista,
  estadoDisponibilidadCcDesde,
} from "./viaje-cuenta-corriente";
import { sincronizarPagosCcDelViaje } from "./viaje-pago-cuenta-corriente";
import { mergeGastosConCompras } from "../../shared/cuenta-corriente/compra-viajes";
import {
  buildViajeExportacionesResponse,
  enrichViajeConExportaciones,
} from "./viaje-exportaciones.util";
import {
  GananciaBrutaValidationError,
  buildGananciaBrutaResumen,
  enrichViajeConGananciaBruta,
  gananciaBrutaValorOrdenable,
  resolveGananciaBrutaPersist,
} from "./viaje-ganancia-bruta.util";
import {
  buildViajesPaginatedWhere,
  buildViajesPrismaOrderBy,
  claveOrdenEscaneado,
  claveOrdenEtapa,
  claveOrdenFacturacion,
  claveOrdenLiquidacion,
  claveOrdenRemitoFisico,
  compareViajesFechaAr,
  compareViajesOrdenNullable,
  esViajesSortTexto,
  resolveViajesSort,
  type ViajesSortDir,
  type ViajesSortFieldTexto,
} from "./viajes-paginated-query.util";
import { ordenarPorClaves } from "../../shared/util/orden-listado.util";
import {
  normalizarTramosTransportista,
  validarTramosTransportista,
} from "../../shared/util/viaje-tramos-transportista.util";
import {
  PROVEEDOR_TIPOS_FLETE,
  assertIntermediarioHabilitadoParaTenant,
} from "../../shared/util/proveedor-tipo";

/** Documentos por viaje: máximo 3 y 10 MB entre todos. */
const MAX_ADJUNTOS_VIAJE = 3;
const MAX_BYTES_ADJUNTOS_VIAJE = 10 * 1024 * 1024;

type ViajeAdjunto = {
  id: string;
  url: string;
  /** Título que carga el usuario (obligatorio). */
  titulo: string;
  /** Nombre original del archivo. */
  nombre: string;
  bytes: number;
  mimeType: string;
  createdAt: string;
  createdBy: string;
  /**
   * Borrado lógico: el documento sale del viaje pero queda registrado para analizar el
   * espacio ocupado y limpiar Cloudinary. `archivoEliminado` = si el archivo ya se borró
   * de Cloudinary (false = quedó ahí, reintentar en una limpieza).
   */
  borradoAt?: string;
  borradoPor?: string;
  archivoEliminado?: boolean;
};

/** Documentos vigentes (sin los borrados): lo que cuenta para el tope de 3 / 10 MB. */
function adjuntosActivos(adjuntos: ViajeAdjunto[]): ViajeAdjunto[] {
  return adjuntos.filter((a) => !a.borradoAt);
}

/** Lee `Viaje.adjuntos` (Json) tolerando filas viejas o mal formadas. */
function adjuntosDeViaje(raw: unknown): ViajeAdjunto[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Array<Partial<ViajeAdjunto>>)
    .filter((a) => a && typeof a.id === "string" && typeof a.url === "string")
    .map(
      (a) =>
        ({
          ...a,
          titulo: a.titulo || a.nombre || "Documento",
          bytes: Number(a.bytes) || 0,
        }) as ViajeAdjunto,
    );
}

/** Transacciones con varios writes + Neon pueden superar el default de 5s de Prisma. */
const VIAJE_INTERACTIVE_TX = { timeout: 20_000, maxWait: 10_000 } as const;

/**
 * Añadimos las liquidaciones y facturas al include base para que el frontend
 * y las validaciones cuenten siempre con el monto real de los comprobantes.
 */
const VIAJE_INCLUDE_FULL = {
  ...VIAJE_INCLUDE_VEHICULOS_INCLUDE,
  clientesViaje: viajeClientesViajeInclude,
  factura: {
    select: {
      id: true,
      numero: true,
      importe: true,
      moneda: true,
      estado: true,
      arcaEstado: true,
      arcaError: true,
      cae: true,
      caeFechaVto: true,
      cbteNro: true,
      ptoVenta: true,
      fechaEmision: true,
      ivaPct: true,
      // Comprobante adjunto (facturas manuales): el detalle del viaje lo ofrece con un clip.
      comprobanteUrl: true,
      viajes: { select: { id: true, monto: true } },
    },
  },
  liquidacionesViaje: {
    include: {
      liquidacion: {
        include: {
          conceptosLineas: true,
          viajes: true,
        },
      },
    },
  },
};

/**
 * Calcula el monto prorrateado que le corresponde a un viaje a partir
 * de las facturas/liquidaciones emitidas.
 */
function calcularMontosReales<
  T extends {
    monto?: number | null;
    precioTransportistaExterno?: number | null;
    factura?: any;
    liquidacionesViaje?: any;
  },
>(viaje: T) {
  let montoFacturadoReal = null;
  let monedaMontoFacturadoReal = null;
  let costoLiquidadoReal = null;
  let monedaCostoLiquidadoReal = null;

  // Prorrateo de Factura al cliente (aplica si no está anulada ni con error ARCA)
  if (
    viaje.factura &&
    typeof viaje.factura.importe === "number" &&
    viaje.factura.estado !== "anulada" &&
    viaje.factura.arcaEstado !== "error"
  ) {
    const totalEstimado =
      viaje.factura.viajes?.reduce(
        (acc: number, v: any) =>
          acc + (typeof v.monto === "number" ? v.monto : 0),
        0,
      ) || 0;

    if (totalEstimado > 0 && typeof viaje.monto === "number") {
      montoFacturadoReal =
        viaje.factura.importe * (viaje.monto / totalEstimado);
    } else {
      const cant = viaje.factura.viajes?.length || 1;
      montoFacturadoReal = viaje.factura.importe / cant;
    }
    monedaMontoFacturadoReal = viaje.factura.moneda;
  }

  // Prorrateo de Liquidación CVLP
  const liqViaje = viaje.liquidacionesViaje?.find(
    (lv: any) =>
      lv.liquidacion?.estado !== "anulado" &&
      lv.liquidacion?.estado !== "error",
  );
  if (liqViaje?.liquidacion) {
    const liq = liqViaje.liquidacion;
    if (liq.bruto > 0 && typeof liqViaje.subtotal === "number") {
      costoLiquidadoReal = liq.liquido * (liqViaje.subtotal / liq.bruto);
    } else {
      costoLiquidadoReal = liq.liquido / (liq.cantViajes || 1);
    }
    monedaCostoLiquidadoReal = "ARS";
  }

  return {
    ...viaje,
    montoFacturadoReal,
    monedaMontoFacturadoReal,
    costoLiquidadoReal,
    monedaCostoLiquidadoReal,
  };
}

type PagoTransportistaInput = { monto?: unknown; moneda?: unknown };
type DestinoItem = { etiqueta: string };

function resolveDestinosParaCreate(dto: CreateViajeDto): DestinoItem[] {
  const fromArray = normalizarDestinosDelViaje(dto.destinos);
  if (fromArray.length > 0) return fromArray;
  const legacy = dto.destino?.trim();
  if (legacy) return [{ etiqueta: legacy }];
  throw new BadRequestException("Ingresá al menos un destino.");
}

function resolveDestinosParaUpdate(
  dto: UpdateViajeDto,
): DestinoItem[] | undefined {
  if (dto.destinos !== undefined) {
    const norm = normalizarDestinosDelViaje(dto.destinos);
    if (norm.length === 0) {
      throw new BadRequestException("Ingresá al menos un destino.");
    }
    return norm;
  }
  if (dto.destino !== undefined) {
    const legacy = dto.destino?.trim();
    if (!legacy) {
      throw new BadRequestException("El destino no puede estar vacío.");
    }
    return [{ etiqueta: legacy }];
  }
  return undefined;
}

/** Clientes adicionales del viaje (multi-cliente, opcional) — sin fallback legacy porque `clienteId` ya cubre el caso de un solo cliente. */
function resolveClientesParaCreate(
  dto: CreateViajeDto,
  unidadHabilitada: boolean,
): ViajeClienteItem[] {
  return normalizarClientesDelViaje(dto.clientes, { unidadHabilitada });
}

function resolveClientesParaUpdate(
  dto: UpdateViajeDto,
  unidadHabilitada: boolean,
  legacyPorCliente?: ReadonlyMap<string, ReadonlySet<string>>,
): ViajeClienteItem[] | undefined {
  if (dto.clientes === undefined) return undefined;
  return normalizarClientesDelViaje(dto.clientes, {
    unidadHabilitada,
    legacyPresentacionIdsSinProductoPorCliente: legacyPorCliente,
  });
}

async function assertProductosAsignables(
  prisma: PrismaService,
  tenantId: string,
  items: ViajeProductoItemNormalizado[],
  opts: { modo: "create" | "update"; currentProductoIds?: ReadonlySet<string> },
): Promise<void> {
  if (items.length === 0) return;
  const ids = [
    ...new Set(
      items
        .map((i) => i.productoId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  if (ids.length > 0) {
    const rows = await prisma.producto.findMany({
      where: { tenantId, id: { in: ids } },
      select: { id: true, activo: true },
    });
    if (rows.length !== ids.length) {
      // Frases neutras: el label puede ser femenino ("Mercadería").
      const { plural } = await productoLabelsDeTenant(prisma, tenantId);
      throw new BadRequestException(
        `Hay ${labelEnFrase(plural)} que no existen o no pertenecen a esta empresa.`,
      );
    }
    const current = opts.currentProductoIds ?? new Set<string>();
    for (const row of rows) {
      if (!row.activo) {
        const conserva = opts.modo === "update" && current.has(row.id);
        if (opts.modo === "create" || !conserva) {
          const { plural } = await productoLabelsDeTenant(prisma, tenantId);
          throw new BadRequestException(
            `Hay ${labelEnFrase(plural)} con estado inactivo. Elegí otra opción o cambiá su estado desde ${plural}.`,
          );
        }
      }
    }
  }
  await assertPresentacionesDelViaje(
    prisma,
    tenantId,
    items.map((i) => i.presentacionId),
  );
}

export function assertFechaDescargaValida(
  fechaCarga: Date,
  fechaDescarga: Date,
): void {
  const fc = new Date(fechaCarga.toISOString().slice(0, 10));
  const fd = new Date(fechaDescarga.toISOString().slice(0, 10));
  if (fd < fc) {
    throw new BadRequestException(
      "La fecha de descarga no puede ser anterior a la fecha de carga.",
    );
  }
}

@Injectable()
export class ViajesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly autoEstado: ViajesAutoEstadoService,
    private readonly tenantFieldConfig: TenantFieldConfigService,
    private readonly cloudinary: CloudinaryService,
  ) {}

  /**
   * `precioTransportistaIvaIncluidoPct` es opt-in (default oculto, ver field-catalog.ts).
  * La configuración compartida de Viajes es la señal canónica: si un tenant lo tuvo habilitado, cargó
   * valores, y después lo deshabilita, esos valores NO se borran de la base — solo se
   * dejan de tener en cuenta en cualquier cálculo (acordado, ganancia bruta, saldo,
   * dashboard) hasta que se vuelva a habilitar.
   */
  private ivaTransportistaHabilitado(tenantId: string): Promise<boolean> {
    return this.tenantFieldConfig.isCampoVisible(
      tenantId,
      "viajes",
      "edicion_viaje",
      "precioTransportistaIvaIncluidoPct",
    );
  }

  /** Indica si la empresa tiene habilitado el campo unidad de carga (módulo stock + campo visible). */
  private async unidadCargaHabilitada(tenantId: string): Promise<boolean> {
    const [visible, tenant] = await Promise.all([
      this.tenantFieldConfig.isCampoVisible(
        tenantId,
        "viajes",
        "edicion_viaje",
        "unidadCarga",
      ),
      this.prisma.tenant.findUnique({
        where: { clerkOrgId: tenantId },
        select: { modules: true },
      }),
    ]);
    const tieneStock = (tenant?.modules ?? []).some(
      (m) => m.toLowerCase() === "stock",
    );
    return visible && tieneStock;
  }

  /**
   * Indica si la empresa tiene activado el seguimiento de valorización (`valorizacion`).
   * Gobierna cuándo los viajes se finalizan automáticamente por fechas/montos.
   */
  private valorizacionHabilitada(tenantId: string): Promise<boolean> {
    return this.tenantFieldConfig.isCampoVisible(
      tenantId,
      "viajes",
      "detalle_viaje",
      "valorizacion",
    );
  }

  /**
   * Aplica el mismo criterio de arriba a un viaje (o lista) ya resuelto desde la base,
   * antes de responder al frontend: si el tenant tiene el campo deshabilitado, se
   * devuelve 0 en vez del valor real guardado (que sigue intacto en la base) — así
   * cualquier consumidor (grillas, badges de saldo, resumen de ganancia bruta, o el
   * propio frontend recalculando en cliente) ve exactamente el mismo "no aplica" sin
   * tener que conocer la configuración del tenant.
   */
  private zerarIvaTransportistaSiDeshabilitado<
    T extends { precioTransportistaIvaIncluidoPct?: unknown; tramosTransportista?: unknown },
  >(item: T, habilitado: boolean): T {
    if (habilitado || item.precioTransportistaIvaIncluidoPct == null) {
      return item;
    }
    // Los tramos de IVA van con el mismo campo: deshabilitado = no aplican.
    return { ...item, precioTransportistaIvaIncluidoPct: 0, tramosTransportista: [] };
  }

  /** Valida los tramos de IVA del transportista contra el neto del viaje. */
  private assertTramosTransportista(tramos: unknown, neto: number | null | undefined): void {
    const error = validarTramosTransportista(tramos, neto);
    if (error) throw new BadRequestException(error);
  }

  /**
   * Si el tenant tiene `Tenant.idSistemaHabilitado = false`, el "ID Sistema"
   * autogenerado (`numero`) deja de mostrarse en toda la interfaz — así que
   * "ID Propio 1" (`numeroIdentificacionPersonalizado`) pasa a ser el único
   * identificador visible del viaje y ya no puede quedar vacío. Se valida acá
   * (no con una constraint de Prisma, no puede ser condicional por tenant) y
   * se replica en `viajes.processor.ts` (import) y en el frontend
   * (`ViajeCreatePage.tsx`/`ViajeEditModal.tsx`) para dar feedback inline.
   */
  private async assertIdPropio1SiSistemaDeshabilitado(
    tenantId: string,
    valor: string | null | undefined,
  ): Promise<void> {
    if (valor?.trim()) return;
    const tenant = await this.prisma.tenant.findUnique({
      where: { clerkOrgId: tenantId },
      select: {
        idSistemaHabilitado: true,
        labelIdentificacionPersonalizadaViajes: true,
      },
    });
    if (tenant?.idSistemaHabilitado === false) {
      const label =
        tenant.labelIdentificacionPersonalizadaViajes?.trim() || "ID propio";
      throw new BadRequestException(
        `${label} es obligatorio: tu empresa tiene deshabilitado el ID Sistema, así que todo viaje necesita este identificador cargado.`,
      );
    }
  }

  /** Acepta legado del `estado` combinado y valida contra {@link VIAJE_ETAPAS}. */
  private parseEtapaViaje(etapa: string): ViajeEtapa {
    const n = normalizarEtapaViaje(etapa);
    if (!VIAJE_ETAPAS_SET.has(n)) {
      throw new BadRequestException("Etapa de viaje inválida");
    }
    return n as ViajeEtapa;
  }

  /**
   * Obtiene el monto real acordado sumando las liquidaciones emitidas,
   * prorrateando los conceptos según si son del viaje puntual o generales.
   * La lógica vive en `viaje-cuenta-corriente.ts` (la comparte el import de Excel).
   */
  private calcularAcordado(
    v: {
      id?: string;
      precioTransportistaExterno?: number | null;
      precioTransportistaIvaIncluidoPct?: number | null;
      tramosTransportista?: unknown;
      liquidacionesViaje?: any[];
    },
    ivaTransportistaHabilitado: boolean,
  ): number {
    return calcularAcordadoTransportista(v, ivaTransportistaHabilitado);
  }

  private applyGananciaBrutaFields(
    viaje: {
      monto?: number | null;
      monedaMonto?: string | null;
      monedaPrecioTransportistaExterno?: string | null;
      otrosGastos?: unknown;
    },
    dto: {
      gananciaBrutaManual?: number | null;
      monedaGananciaBrutaManual?: string | null;
      monedaMonto?: string;
      monedaPrecioTransportistaExterno?: string;
      otrosGastos?: unknown;
    },
    existing?: {
      gananciaBrutaManual?: number | null;
      monedaGananciaBrutaManual?: string | null;
    },
  ): {
    gananciaBrutaManual: number | null;
    monedaGananciaBrutaManual: string | null;
  } {
    try {
      return resolveGananciaBrutaPersist(
        {
          monto: viaje.monto,
          monedaMonto: dto.monedaMonto ?? viaje.monedaMonto,
          monedaPrecioTransportistaExterno:
            dto.monedaPrecioTransportistaExterno ??
            viaje.monedaPrecioTransportistaExterno,
          otrosGastos:
            dto.otrosGastos !== undefined ? dto.otrosGastos : viaje.otrosGastos,
        },
        {
          gananciaBrutaManual: dto.gananciaBrutaManual,
          monedaGananciaBrutaManual: dto.monedaGananciaBrutaManual,
        },
        existing,
      );
    } catch (e) {
      if (e instanceof GananciaBrutaValidationError) {
        throw new BadRequestException(e.message);
      }
      throw e;
    }
  }

  private assertPagosTransportistaNoSuperanSaldo(
    params: {
      id?: string;
      transportistaId?: string | null;
      precioTransportistaExterno?: number | null;
      monedaPrecioTransportistaExterno?: string | null;
      precioTransportistaIvaIncluidoPct?: number | null;
      tramosTransportista?: unknown;
      pagosTransportista?: unknown;
      liquidacionesViaje?: any[];
    },
    ivaTransportistaHabilitado: boolean,
  ): void {
    const pagos = Array.isArray(params.pagosTransportista)
      ? (params.pagosTransportista as PagoTransportistaInput[])
      : [];
    if (pagos.length === 0) return;

    if (!params.transportistaId) {
      throw new BadRequestException(
        "Este viaje no tiene transporte / porteador asignado.",
      );
    }

    const monedaAcordada =
      params.monedaPrecioTransportistaExterno === "USD" ? "USD" : "ARS";

    // Calculamos el saldo incluyendo el monto de liquidaciones, si existen
    const totalAcordado = this.calcularAcordado(
      params,
      ivaTransportistaHabilitado,
    );

    const totalPagado = pagos
      .filter((p) => (p.moneda === "USD" ? "USD" : "ARS") === monedaAcordada)
      .reduce((acc, p) => {
        const monto =
          typeof p.monto === "number" && Number.isFinite(p.monto) ? p.monto : 0;
        return acc + monto;
      }, 0);

    if (totalPagado > totalAcordado + 1e-6) {
      throw new BadRequestException(
        "El monto del pago no puede superar el saldo pendiente del viaje (calculado contra la liquidación o la tarifa estimada).",
      );
    }
  }

  /** Traduce un P2002 de `Viaje` (numero / numeroIdentificacionPersonalizado únicos por tenant) a un 409 legible; relanza cualquier otro error tal cual. */
  private assertNoUniqueConstraintViolation(e: unknown): never {
    if (
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === "P2002"
    ) {
      const target = e.meta?.target;
      const targetStr = Array.isArray(target)
        ? target.join(",")
        : String(target ?? "");
      if (targetStr.includes("numeroIdentificacionPersonalizado")) {
        throw new ConflictException(
          "Ya existe otro viaje con ese ID personalizado en esta empresa. Usá un valor distinto.",
        );
      }
      if (targetStr.includes("numero")) {
        throw new ConflictException(
          "Ya existe un viaje con ese número en esta empresa.",
        );
      }
    }
    throw e;
  }

  private async tieneArca(tenantId: string): Promise<boolean> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { clerkOrgId: tenantId },
      select: { modules: true },
    });
    const modules = (tenant?.modules ?? []).map((m) => m.toLowerCase());
    return (
      modules.includes("emision-facturas-arca") ||
      modules.includes("emision-liquido-producto-arca")
    );
  }

  /**
   * Recalcula (sin recrear) el cargo de cuenta corriente del proveedor a partir de la
   * suma actual de `pagosTransportista` — usado por `addPagoTransportista` y
   * `deletePagoTransportista`. Si el cargo todavía no existe (viaje sin precio del
   * transportista, o anterior a que se generara) no hace nada: no hay nada que sincronizar.
   * Si el viaje ya está liquidado, su movimiento es el de la liquidación (puede abarcar
   * varios viajes): se recalcula sumando los pagos de todos ellos.
   */
  private async sincronizarCargoCcTransportista(
    tx: Prisma.TransactionClient,
    tenantId: string,
    viajeId: string,
    transportistaId: string,
    moneda: string,
    pagado: number,
  ) {
    // Sin filtrar por transportista: la liquidación puede estar a nombre del efectivo (el
    // que hace el flete) y no del contratante del viaje (LSF).
    const liquidacionVigente = await tx.liquidacionViaje.findFirst({
      where: {
        tenantId,
        viajeId,
        liquidacion: { estado: { not: "anulado" } },
      },
      select: { liquidacionId: true },
    });
    if (liquidacionVigente) {
      await actualizarEstadoCargoLiquidacionCc(tx, tenantId, liquidacionVigente.liquidacionId);
      return;
    }
    const cargo = await tx.movimientoCuentaCorriente.findFirst({
      where: {
        tenantId,
        viajeId,
        proveedorId: transportistaId,
        tipo: "cargo",
        origen: "viaje",
        moneda,
        estadoDisponibilidad: { not: "anulado" },
      },
    });
    if (!cargo) return;
    await tx.movimientoCuentaCorriente.update({
      where: { id: cargo.id },
      data: { estadoDisponibilidad: estadoDisponibilidadCcDesde(pagado, cargo.importe) },
    });
  }

  /**
   * Espejo de `FacturacionService.registrarPagoDesdeCuentaCorriente` pero del lado
   * proveedor: cuando se imputa un pago de Cuenta Corriente a un cargo de
   * transportista vinculado a un viaje (`viajeId`), agrega la entrada equivalente a
   * `Viaje.pagosTransportista` para que quede unificado con la carga operativa de
   * siempre (misma lista que ve/usa la pantalla de Viajes). Acepta `tx` opcional
   * para participar de la transacción de `CuentaCorrienteService.crearImputacion`.
   */
  async registrarPagoTransportistaDesdeCuentaCorriente(
    tenantId: string,
    viajeId: string,
    ccImputacionId: string,
    importe: number,
    moneda: string,
    fecha: Date,
    formaPago?: string | null,
    client: PrismaService | Prisma.TransactionClient = this.prisma,
  ) {
    const viaje = await client.viaje.findFirst({ where: { id: viajeId, tenantId } });
    if (!viaje) return null;
    const pagosActuales = Array.isArray(viaje.pagosTransportista)
      ? (viaje.pagosTransportista as Array<Record<string, unknown>>)
      : [];
    const nuevoPago: Record<string, unknown> = {
      monto: importe,
      moneda,
      fecha:
        fecha instanceof Date
          ? fecha.toISOString().slice(0, 10)
          : String(fecha).slice(0, 10),
      createdBy: "cuenta-corriente",
      createdAt: new Date().toISOString(),
      ccImputacionId,
    };
    if (formaPago?.trim()) nuevoPago.observaciones = `Medio de pago: ${formaPago.trim()}`;
    const pagosActualizados = [...pagosActuales, nuevoPago];
    await client.viaje.update({
      where: { id: viajeId },
      data: { pagosTransportista: pagosActualizados as unknown as Prisma.InputJsonValue },
    });
    if (viaje.transportistaId) {
      await this.resincronizarCargoCcTransportistaDesdeJson(
        client,
        tenantId,
        viajeId,
        viaje.transportistaId,
        pagosActualizados,
      );
    }
    return nuevoPago;
  }

  /** Contraparte de `registrarPagoTransportistaDesdeCuentaCorriente`, al deshacer una imputación en Cuenta Corriente. */
  async eliminarPagoTransportistaDesdeCuentaCorriente(
    tenantId: string,
    viajeId: string,
    ccImputacionId: string,
    client: PrismaService | Prisma.TransactionClient = this.prisma,
  ) {
    const viaje = await client.viaje.findFirst({ where: { id: viajeId, tenantId } });
    if (!viaje) return;
    const pagosActuales = Array.isArray(viaje.pagosTransportista)
      ? (viaje.pagosTransportista as Array<Record<string, unknown>>)
      : [];
    const pagosActualizados = pagosActuales.filter(
      (p) => p.ccImputacionId !== ccImputacionId,
    );
    if (pagosActualizados.length === pagosActuales.length) return;
    await client.viaje.update({
      where: { id: viajeId },
      data: { pagosTransportista: pagosActualizados as unknown as Prisma.InputJsonValue },
    });
    if (viaje.transportistaId) {
      await this.resincronizarCargoCcTransportistaDesdeJson(
        client,
        tenantId,
        viajeId,
        viaje.transportistaId,
        pagosActualizados,
      );
    }
  }

  /** Recalcula la moneda/suma desde `pagosTransportista` y delega en `sincronizarCargoCcTransportista`. */
  private async resincronizarCargoCcTransportistaDesdeJson(
    client: PrismaService | Prisma.TransactionClient,
    tenantId: string,
    viajeId: string,
    transportistaId: string,
    pagos: Array<Record<string, unknown>>,
    monedaAcordada?: string,
  ) {
    const viaje = monedaAcordada
      ? null
      : await client.viaje.findFirst({
          where: { id: viajeId, tenantId },
          select: { monedaPrecioTransportistaExterno: true },
        });
    const moneda =
      monedaAcordada ??
      (viaje?.monedaPrecioTransportistaExterno === "USD" ? "USD" : "ARS");
    const pagado = pagos
      .filter((p) => ((p as { moneda?: string }).moneda === "USD" ? "USD" : "ARS") === moneda)
      .reduce((acc, p) => acc + (Number((p as { monto?: number }).monto) || 0), 0);
    await this.sincronizarCargoCcTransportista(
      client as Prisma.TransactionClient,
      tenantId,
      viajeId,
      transportistaId,
      moneda,
      pagado,
    );
  }

  private async assertRefs(
    tenantId: string,
    dto: {
      clienteId: string;
      transportistaId?: string | null;
      choferId?: string | null;
      transportistaEfectivoId?: string | null;
    },
  ) {
    const [c, t, ch, te] = await Promise.all([
      this.prisma.cliente.findFirst({ where: { id: dto.clienteId, tenantId } }),
      dto.transportistaId
        ? this.prisma.transportista.findFirst({
            where: {
              id: dto.transportistaId,
              tenantId,
              tipo: { in: [...PROVEEDOR_TIPOS_FLETE] },
            },
          })
        : null,
      dto.choferId
        ? this.prisma.chofer.findFirst({
            where: { id: dto.choferId, tenantId },
          })
        : null,
      dto.transportistaEfectivoId
        ? this.prisma.transportista.findFirst({
            where: { id: dto.transportistaEfectivoId, tenantId, tipo: 'transportista' },
          })
        : null,
    ]);

    if (!c) throw new BadRequestException("Cliente inválido para este tenant");
    if (dto.transportistaId && !t)
      throw new BadRequestException("Transportista o intermediario inválido");
    if (t?.tipo === "intermediario") {
      await assertIntermediarioHabilitadoParaTenant(this.prisma, tenantId);
    }
    if (dto.choferId && !ch) throw new BadRequestException("Chofer inválido");
    if (dto.transportistaEfectivoId && !te)
      throw new BadRequestException("Transportista efectivo inválido");
    if (
      dto.transportistaEfectivoId &&
      dto.transportistaEfectivoId === dto.transportistaId
    )
      throw new BadRequestException(
        "El transportista efectivo no puede ser el mismo que el contratante",
      );
  }

  /**
   * Los 200 viajes más recientes + todos los que siguen pendientes de facturar o de
   * liquidar, sin importar su antigüedad. Lo usan los modales de factura/liquidación
   * (Viajes, Facturación, Liquidaciones, Inicio) para ofrecer viajes y clientes: con el
   * tope solo, un viaje viejo sin facturar quedaba afuera y su cliente no aparecía en
   * "Nueva factura" (bug real LSF, oct 2026: 232 viajes, el pendiente era el n° 225).
   * `incluirIds`: viajes que se traen siempre (los de la factura que se está editando,
   * que ya están facturados y pueden ser viejos).
   */
  async findAll(tenantId: string, etapa?: string, incluirIds: string[] = []) {
    const ivaTransportistaHabilitado =
      await this.ivaTransportistaHabilitado(tenantId);
    const include = {
      cliente: { select: { id: true, nombre: true } },
      transportista: { select: { id: true, nombre: true, tipo: true } },
      transportistaEfectivo: { select: { id: true, nombre: true, tipo: true } },
      destinosViaje: viajeDestinosViajeInclude,
      ...VIAJE_INCLUDE_FULL,
    } as any;
    const where = { tenantId, ...(etapa ? { etapa } : {}) };
    const recientes = await this.prisma.viaje.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: 200,
      include,
    });
    const pendientes = await this.prisma.viaje.findMany({
      where: {
        ...where,
        id: { notIn: recientes.map((r) => r.id) },
        OR: [
          { facturacionEstado: { in: [...FACTURACION_ESTADOS_PENDIENTES] } },
          {
            clientesViaje: {
              some: {
                tenantId,
                facturacionEstado: { in: [...FACTURACION_ESTADOS_PENDIENTES] },
              },
            },
          },
          { liquidacionEstado: { in: [...LIQUIDACION_ESTADOS_PENDIENTES] } },
          ...(incluirIds.length > 0 ? [{ id: { in: incluirIds } }] : []),
        ],
      },
      orderBy: { createdAt: "desc" },
      include,
    });
    const rows = [...recientes, ...pendientes];
    return rows.map((r) =>
      calcularMontosReales(
        this.zerarIvaTransportistaSiDeshabilitado(r, ivaTransportistaHabilitado),
      ),
    );
  }

  async getStats(tenantId: string) {
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const ivaTransportistaHabilitado =
      await this.ivaTransportistaHabilitado(tenantId);

    // null monedaMonto/monedaPrecioTransportistaExterno is treated as ARS (same convention
    // used throughout the codebase, e.g. getViajesSaldoPendienteTransportista).
    const baseWhere = { tenantId, createdAt: { gte: monthStart } };

    const [
      etapaRows,
      finalizadoSinFacturar,
      facturadoSinCobrar,
      cobrado,
      ingresosARS,
      ingresosUSD,
      gastosARS,
      gastosUSD,
      saldoViajes,
    ] = await Promise.all([
      this.prisma.viaje.groupBy({
        by: ["etapa"],
        where: { tenantId },
        _count: { _all: true },
      }),
      this.prisma.viaje.count({
        where: {
          tenantId,
          etapa: "finalizado",
          facturacionEstado: { in: [...FACTURACION_ESTADOS_PENDIENTES] },
        },
      }),
      this.prisma.viaje.count({
        where: { tenantId, facturacionEstado: "facturado" },
      }),
      this.prisma.viaje.count({
        where: { tenantId, facturacionEstado: "cobrado" },
      }),
      this.prisma.viaje.aggregate({
        where: {
          ...baseWhere,
          monto: { not: null },
          monedaMonto: { not: "USD" },
        },
        _sum: { monto: true },
      }),
      this.prisma.viaje.aggregate({
        where: { ...baseWhere, monto: { not: null }, monedaMonto: "USD" },
        _sum: { monto: true },
      }),
      this.prisma.viaje.aggregate({
        where: {
          ...baseWhere,
          precioTransportistaExterno: { not: null },
          monedaPrecioTransportistaExterno: { not: "USD" },
        },
        _sum: { precioTransportistaExterno: true },
      }),
      this.prisma.viaje.aggregate({
        where: {
          ...baseWhere,
          precioTransportistaExterno: { not: null },
          monedaPrecioTransportistaExterno: "USD",
        },
        _sum: { precioTransportistaExterno: true },
      }),
      this.prisma.viaje.findMany({
        where: {
          tenantId,
          transportistaId: { not: null },
          precioTransportistaExterno: { gt: 0 },
        },
        select: {
          id: true,
          precioTransportistaExterno: true,
          monedaPrecioTransportistaExterno: true,
          precioTransportistaIvaIncluidoPct: true,
          tramosTransportista: true,
          pagosTransportista: true,
          liquidacionesViaje: {
            include: {
              liquidacion: {
                include: {
                  conceptosLineas: true,
                  viajes: true,
                },
              },
            },
          },
        },
      }),
    ]);

    let pendienteARS = 0;
    let pendienteUSD = 0;
    for (const v of saldoViajes) {
      const moneda =
        v.monedaPrecioTransportistaExterno === "USD" ? "USD" : "ARS";
      const acordado = this.calcularAcordado(v, ivaTransportistaHabilitado);
      const pagos = Array.isArray(v.pagosTransportista)
        ? (v.pagosTransportista as Array<{ monto?: number; moneda?: string }>)
        : [];
      const pagado = pagos
        .filter(
          (p) => ((p.moneda ?? "ARS") === "USD" ? "USD" : "ARS") === moneda,
        )
        .reduce(
          (sum, p) => sum + (typeof p.monto === "number" ? p.monto : 0),
          0,
        );
      const saldo = acordado - pagado;
      if (saldo > 0) {
        if (moneda === "ARS") pendienteARS += saldo;
        else pendienteUSD += saldo;
      }
    }

    return {
      ...Object.fromEntries(etapaRows.map((r) => [r.etapa, r._count._all])),
      finalizado_sin_facturar: finalizadoSinFacturar,
      facturado_sin_cobrar: facturadoSinCobrar,
      cobrado,
      montos: {
        ingresos: {
          ARS: ingresosARS._sum.monto ?? 0,
          USD: ingresosUSD._sum.monto ?? 0,
        },
        gastos: {
          ARS: gastosARS._sum.precioTransportistaExterno ?? 0,
          USD: gastosUSD._sum.precioTransportistaExterno ?? 0,
        },
        pendiente: { ARS: pendienteARS, USD: pendienteUSD },
      },
    };
  }

  /**
   * Transportistas (contratante o efectivo) con viajes en el filtro "Sin liquidar" de la
   * grilla. Mismo `where` que el listado, así que elegir cualquiera de estos en el filtro
   * "Transporte" siempre trae viajes. Lo usa el select de Transporte cuando el chip está activo.
   */
  async transportistaIdsSinLiquidar(tenantId: string): Promise<string[]> {
    const where = buildViajesPaginatedWhere(tenantId, {
      liquidacionEstado: "sin_liquidar",
    } as ViajesPaginatedQueryDto);
    const rows = await this.prisma.viaje.findMany({
      where,
      select: { transportistaId: true, transportistaEfectivoId: true },
      distinct: ["transportistaId", "transportistaEfectivoId"],
    });
    const ids = new Set<string>();
    for (const r of rows) {
      if (r.transportistaId) ids.add(r.transportistaId);
      if (r.transportistaEfectivoId) ids.add(r.transportistaEfectivoId);
    }
    return [...ids];
  }

  async filtrosOpciones(
    tenantId: string,
    query: ViajesPaginatedQueryDto,
  ): Promise<{
    clienteIds: string[];
    transportistaIds: string[];
    choferIds: string[];
  }> {
    const whereClientes = buildViajesPaginatedWhere(tenantId, {
      ...query,
      clienteId: undefined,
    });
    const whereTransportistas = buildViajesPaginatedWhere(tenantId, {
      ...query,
      transportistaId: undefined,
    });
    const whereChoferes = buildViajesPaginatedWhere(tenantId, {
      ...query,
      choferId: undefined,
    });

    const [viajesCli, viajesTransp, viajesChof] = await Promise.all([
      this.prisma.viaje.findMany({
        where: whereClientes,
        select: {
          clienteId: true,
          clientesViaje: { select: { clienteId: true } },
        },
      }),
      this.prisma.viaje.findMany({
        where: whereTransportistas,
        select: {
          transportistaId: true,
          transportistaEfectivoId: true,
        },
        distinct: ["transportistaId", "transportistaEfectivoId"],
      }),
      this.prisma.viaje.findMany({
        where: whereChoferes,
        select: { choferId: true },
        distinct: ["choferId"],
      }),
    ]);

    const clienteIds = new Set<string>();
    for (const v of viajesCli) {
      if (v.clienteId) clienteIds.add(v.clienteId);
      for (const cv of v.clientesViaje) {
        if (cv.clienteId) clienteIds.add(cv.clienteId);
      }
    }

    const transportistaIds = new Set<string>();
    for (const v of viajesTransp) {
      if (v.transportistaId) transportistaIds.add(v.transportistaId);
      if (v.transportistaEfectivoId) transportistaIds.add(v.transportistaEfectivoId);
    }

    const choferIds = new Set<string>();
    for (const v of viajesChof) {
      if (v.choferId) choferIds.add(v.choferId);
    }

    return {
      clienteIds: [...clienteIds],
      transportistaIds: [...transportistaIds],
      choferIds: [...choferIds],
    };
  }

  async findAllPaginated(tenantId: string, query: ViajesPaginatedQueryDto) {
    // Lazy update: sincroniza estados por fecha antes de devolver resultados
    await this.autoEstado.actualizarEstadosPorFecha(tenantId);

    const page = Math.max(1, Math.floor(Number(query.page) || 1));
    const pageSize = Math.min(
      100,
      Math.max(1, Math.floor(Number(query.pageSize) || 10)),
    );
    const where = buildViajesPaginatedWhere(tenantId, query);
    const { sortBy, sortDir } = resolveViajesSort(query);
    const ivaTransportistaHabilitado =
      await this.ivaTransportistaHabilitado(tenantId);

    if (sortBy === "ganancia_bruta") {
      return this.findAllPaginatedOrdenGananciaBruta(
        where,
        page,
        pageSize,
        sortDir,
        ivaTransportistaHabilitado,
      );
    }

    if (sortBy === "fecha_carga" || sortBy === "fecha_descarga") {
      return this.findAllPaginatedOrdenFecha(
        where,
        page,
        pageSize,
        sortBy,
        sortDir,
        ivaTransportistaHabilitado,
      );
    }

    if (esViajesSortTexto(sortBy)) {
      return this.findAllPaginatedOrdenTexto(
        where,
        page,
        pageSize,
        sortBy,
        sortDir,
        ivaTransportistaHabilitado,
      );
    }

    if (sortBy === "monto") {
      return this.findAllPaginatedOrdenMonto(
        where,
        page,
        pageSize,
        sortDir,
        ivaTransportistaHabilitado,
      );
    }

    const orderBy = buildViajesPrismaOrderBy(sortBy, sortDir);
    const [total, items] = await this.prisma.$transaction([
      this.prisma.viaje.count({ where }),
      this.prisma.viaje.findMany({
        where,
        orderBy,
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: VIAJE_INCLUDE_FULL,
      }),
    ]);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    return {
      items: items.map((item) =>
        this.zerarIvaTransportistaSiDeshabilitado(
          enrichViajeConExportaciones(calcularMontosReales(item)),
          ivaTransportistaHabilitado,
        ),
      ),
      meta: {
        page,
        pageSize,
        total,
        totalPages,
        hasPrev: page > 1,
        hasNext: page < totalPages,
      },
    };
  }

  private async findAllPaginatedOrdenFecha(
    where: Prisma.ViajeWhereInput,
    page: number,
    pageSize: number,
    sortBy: "fecha_carga" | "fecha_descarga",
    sortDir: ViajesSortDir,
    ivaTransportistaHabilitado: boolean,
  ) {
    const prismaField =
      sortBy === "fecha_carga" ? "fechaCarga" : "fechaDescarga";
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.viaje.count({ where }),
      this.prisma.viaje.findMany({
        where,
        select: { id: true, fechaCarga: true, fechaDescarga: true },
      }),
    ]);

    const sortedIds = rows
      .map((row) => ({
        id: row.id,
        fecha: row[prismaField],
      }))
      .sort((a, b) =>
        compareViajesFechaAr(a.fecha, b.fecha, sortDir, () =>
          a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
        ),
      )
      .map((row) => row.id);

    return this.findAllPaginatedPageFromSortedIds(
      where,
      sortedIds,
      total,
      page,
      pageSize,
      ivaTransportistaHabilitado,
    );
  }

  /**
   * Orden por una columna de texto de la grilla (click en el encabezado). Se ordena en
   * memoria, como las fechas, para comparar sin mayúsculas ni acentos y con números
   * como números; la base no lo hace con su collation.
   */
  private async findAllPaginatedOrdenTexto(
    where: Prisma.ViajeWhereInput,
    page: number,
    pageSize: number,
    sortBy: ViajesSortFieldTexto,
    sortDir: ViajesSortDir,
    ivaTransportistaHabilitado: boolean,
  ) {
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.viaje.count({ where }),
      this.prisma.viaje.findMany({
        where,
        select: {
          id: true,
          numero: true,
          numeroIdentificacionPersonalizado: true,
          idPropio2: true,
          etapa: true,
          facturacionEstado: true,
          liquidacionEstado: true,
          origen: true,
          destino: true,
          observaciones: true,
          numeroContenedor: true,
          despacho: true,
          numeroRemito: true,
          remitoFisico: true,
          escaneado: true,
          transportistaId: true,
          cliente: { select: { nombre: true } },
          transportista: { select: { nombre: true, tipo: true } },
          chofer: { select: { nombre: true } },
          destinosViaje: {
            orderBy: { orden: "asc" },
            take: 1,
            select: { etiqueta: true },
          },
          productosViaje: {
            orderBy: { orden: "asc" },
            take: 1,
            select: {
              cantidad: true,
              pesoTn: true,
              producto: { select: { nombre: true } },
              presentacion: { select: { nombre: true } },
            },
          },
        },
      }),
    ]);

    // Misma lectura que la grilla: lo que se ve en la celda es lo que ordena.
    const claves = (row: (typeof rows)[number]): (string | null)[] => {
      switch (sortBy) {
        case "id_sistema":
          return [row.numero];
        case "id_propio_1":
          return [row.numeroIdentificacionPersonalizado];
        case "id_propio_2":
          return [row.idPropio2];
        case "cliente":
          return [row.cliente?.nombre ?? null];
        case "transporte":
          return [
            row.transportistaId
              ? (row.transportista?.nombre ?? null)
              : "Flota propia",
          ];
        case "chofer":
          return [row.chofer?.nombre ?? null];
        case "origen_destino":
          return [
            row.origen,
            row.destino ?? row.destinosViaje[0]?.etiqueta ?? null,
          ];
        case "productos": {
          const primera = row.productosViaje[0];
          const prod = primera?.producto?.nombre?.trim();
          if (prod) return [prod];
          const pres = primera?.presentacion?.nombre?.trim();
          if (!pres) return [null];
          const base =
            primera.cantidad != null ? `${primera.cantidad} × ${pres}` : pres;
          const peso =
            primera.pesoTn != null && primera.pesoTn > 0
              ? ` · ${primera.pesoTn} tn`
              : "";
          return [`${base}${peso}`];
        }
        case "numero_contenedor":
          return [row.numeroContenedor];
        case "despacho":
          return [row.despacho];
        case "numero_remito":
          return [row.numeroRemito];
        case "remito_fisico":
          return [claveOrdenRemitoFisico(row.remitoFisico)];
        case "escaneado":
          return [claveOrdenEscaneado(row.escaneado)];
        case "etapa":
          return [claveOrdenEtapa(row.etapa)];
        case "facturacion":
          return [claveOrdenFacturacion(row.facturacionEstado)];
        case "liquidacion":
          return [claveOrdenLiquidacion(row.liquidacionEstado)];
        case "observaciones":
          return [row.observaciones];
      }
    };

    const sortedIds = ordenarPorClaves(rows, claves, sortDir).map(
      (row) => row.id,
    );

    return this.findAllPaginatedPageFromSortedIds(
      where,
      sortedIds,
      total,
      page,
      pageSize,
      ivaTransportistaHabilitado,
    );
  }

  private async findAllPaginatedOrdenMonto(
    where: Prisma.ViajeWhereInput,
    page: number,
    pageSize: number,
    sortDir: ViajesSortDir,
    ivaTransportistaHabilitado: boolean,
  ) {
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.viaje.count({ where }),
      this.prisma.viaje.findMany({
        where,
        select: {
          id: true,
          monto: true,
          monedaMonto: true,
          factura: VIAJE_INCLUDE_FULL.factura,
        },
      }),
    ]);

    const sortedIds = rows
      .map((row) => {
        const conReales = calcularMontosReales(row);
        const valorMonto = conReales.montoFacturadoReal ?? row.monto;
        return { id: row.id, valor: valorMonto };
      })
      .sort((a, b) =>
        compareViajesOrdenNullable(a.valor, b.valor, sortDir, () =>
          a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
        ),
      )
      .map((row) => row.id);

    return this.findAllPaginatedPageFromSortedIds(
      where,
      sortedIds,
      total,
      page,
      pageSize,
      ivaTransportistaHabilitado,
    );
  }

  private async findAllPaginatedOrdenGananciaBruta(
    where: Prisma.ViajeWhereInput,
    page: number,
    pageSize: number,
    sortDir: ViajesSortDir,
    ivaTransportistaHabilitado: boolean,
  ) {
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.viaje.count({ where }),
      this.prisma.viaje.findMany({
        where,
        select: {
          id: true,
          monto: true,
          monedaMonto: true,
          precioTransportistaExterno: true,
          precioTransportistaIvaIncluidoPct: true,
          tramosTransportista: true,
          monedaPrecioTransportistaExterno: true,
          otrosGastos: true,
          gananciaBrutaManual: true,
          monedaGananciaBrutaManual: true,
          factura: VIAJE_INCLUDE_FULL.factura,
          liquidacionesViaje: VIAJE_INCLUDE_FULL.liquidacionesViaje,
        },
      }),
    ]);

    const sortedIds = rows
      .map((row) => {
        const conReales = calcularMontosReales(row);
        const viaParaOrden = {
          ...row,
          monto: conReales.montoFacturadoReal ?? row.monto,
          monedaMonto: conReales.monedaMontoFacturadoReal ?? row.monedaMonto,
          precioTransportistaExterno:
            conReales.costoLiquidadoReal ?? row.precioTransportistaExterno,
          // Con costo real de una Liquidación ya reconciliado, el % de IVA del viaje
          // no aplica (ese monto ya es el líquido real, no el precio cargado). Tampoco
          // aplica si el tenant tiene el campo deshabilitado (ver ivaTransportistaHabilitado()).
          precioTransportistaIvaIncluidoPct:
            conReales.costoLiquidadoReal != null || !ivaTransportistaHabilitado
              ? 0
              : row.precioTransportistaIvaIncluidoPct,
          tramosTransportista:
            conReales.costoLiquidadoReal != null || !ivaTransportistaHabilitado
              ? []
              : row.tramosTransportista,
          monedaPrecioTransportistaExterno:
            conReales.monedaCostoLiquidadoReal ??
            row.monedaPrecioTransportistaExterno,
        };
        return {
          id: row.id,
          valor: gananciaBrutaValorOrdenable(viaParaOrden as any),
        };
      })
      .sort((a, b) =>
        compareViajesOrdenNullable(a.valor, b.valor, sortDir, () =>
          a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
        ),
      )
      .map((row) => row.id);

    return this.findAllPaginatedPageFromSortedIds(
      where,
      sortedIds,
      total,
      page,
      pageSize,
      ivaTransportistaHabilitado,
    );
  }

  private async findAllPaginatedPageFromSortedIds(
    _where: Prisma.ViajeWhereInput,
    sortedIds: string[],
    total: number,
    page: number,
    pageSize: number,
    ivaTransportistaHabilitado: boolean,
  ) {
    const pageIds = sortedIds.slice((page - 1) * pageSize, page * pageSize);
    const itemsUnsorted =
      pageIds.length === 0
        ? []
        : await this.prisma.viaje.findMany({
            where: { id: { in: pageIds } },
            include: VIAJE_INCLUDE_FULL,
          });
    const byId = new Map(itemsUnsorted.map((item) => [item.id, item]));
    const items = pageIds
      .map((id) => byId.get(id))
      .filter((item): item is NonNullable<typeof item> => item != null);

    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    return {
      items: items.map((item) =>
        this.zerarIvaTransportistaSiDeshabilitado(
          enrichViajeConExportaciones(calcularMontosReales(item)),
          ivaTransportistaHabilitado,
        ),
      ),
      meta: {
        page,
        pageSize,
        total,
        totalPages,
        hasPrev: page > 1,
        hasNext: page < totalPages,
      },
    };
  }

  async findOne(id: string, tenantId: string): Promise<ViajeConVehiculosViaje> {
    const ivaTransportistaHabilitado =
      await this.ivaTransportistaHabilitado(tenantId);
    const row = await this.prisma.viaje.findFirst({
      where: { id, tenantId },
      include: VIAJE_INCLUDE_FULL,
    });
    if (!row) throw new NotFoundException("Viaje no encontrado");
    const rowSinIva = this.zerarIvaTransportistaSiDeshabilitado(
      row,
      ivaTransportistaHabilitado,
    );
    return enrichViajeConGananciaBruta(
      enrichViajeConExportaciones(
        calcularMontosReales(rowSinIva) as unknown as ViajeConVehiculosViaje,
      ),
    ) as ViajeConVehiculosViaje;
  }

  async getGananciaBruta(id: string, tenantId: string) {
    const ivaTransportistaHabilitado =
      await this.ivaTransportistaHabilitado(tenantId);
    const row = await this.prisma.viaje.findFirst({
      where: { id, tenantId },
      select: {
        monto: true,
        monedaMonto: true,
        precioTransportistaExterno: true,
        precioTransportistaIvaIncluidoPct: true,
        tramosTransportista: true,
        monedaPrecioTransportistaExterno: true,
        otrosGastos: true,
        gananciaBrutaManual: true,
        monedaGananciaBrutaManual: true,
        factura: VIAJE_INCLUDE_FULL.factura,
        liquidacionesViaje: VIAJE_INCLUDE_FULL.liquidacionesViaje,
      },
    });
    if (!row) throw new NotFoundException("Viaje no encontrado");

    const conReales = calcularMontosReales(row);
    const viaParaResumen = {
      ...row,
      monto: conReales.montoFacturadoReal ?? row.monto,
      monedaMonto: conReales.monedaMontoFacturadoReal ?? row.monedaMonto,
      precioTransportistaExterno:
        conReales.costoLiquidadoReal ?? row.precioTransportistaExterno,
      // Con costo real de una Liquidación ya reconciliado, el % de IVA del viaje no
      // aplica (ese monto ya es el líquido real, no el precio cargado). Tampoco aplica
      // si el tenant tiene el campo deshabilitado (opt-in, ver ivaTransportistaHabilitado()).
      precioTransportistaIvaIncluidoPct:
        conReales.costoLiquidadoReal != null || !ivaTransportistaHabilitado
          ? 0
          : row.precioTransportistaIvaIncluidoPct,
      tramosTransportista:
        conReales.costoLiquidadoReal != null || !ivaTransportistaHabilitado
          ? []
          : row.tramosTransportista,
      monedaPrecioTransportistaExterno:
        conReales.monedaCostoLiquidadoReal ??
        row.monedaPrecioTransportistaExterno,
    };
    return buildGananciaBrutaResumen(viaParaResumen as any);
  }

  async getExportaciones(id: string, tenantId: string) {
    const row = await this.prisma.viaje.findFirst({
      where: { id, tenantId },
      select: { id: true, numero: true, transportistaId: true },
    });
    if (!row) throw new NotFoundException("Viaje no encontrado");
    return buildViajeExportacionesResponse(row);
  }

  async create(tenantId: string, userId: string, dto: CreateViajeDto) {
    await this.assertIdPropio1SiSistemaDeshabilitado(
      tenantId,
      dto.numeroIdentificacionPersonalizado,
    );
    const ivaTransportistaHabilitado =
      await this.ivaTransportistaHabilitado(tenantId);
    const op = mergeViajeOperacionIds(
      { transportistaId: null, choferId: null, vehiculoIds: [] },
      {
        transportistaId: dto.transportistaId,
        choferId: dto.choferId,
        vehiculoIds: dto.vehiculoIds,
      },
    );
    const transportistaExterno = op.transportistaId?.trim();
    const vehiculoIds = op.vehiculoIds;
    const contratanteRealizaFlete =
      dto.contratanteRealizaFlete === true ||
      dto.contratanteRealizaFlete === false
        ? dto.contratanteRealizaFlete
        : resolveContratanteRealizaFlete({
            flag: dto.contratanteRealizaFlete,
            transportistaEfectivoIdInDto: dto.transportistaEfectivoId,
            hasTransportistaExterno: !!transportistaExterno,
          });
    const transportistaEfectivoId =
      dto.contratanteRealizaFlete === false
        ? (dto.transportistaEfectivoId ?? "").trim() || null
        : dto.contratanteRealizaFlete === true
          ? null
          : resolveTransportistaEfectivoIdPersist({
              hasTransportistaExterno: !!transportistaExterno,
              contratanteRealizaFlete,
              transportistaEfectivoIdInDto: dto.transportistaEfectivoId,
            });
    assertTransportistaEfectivoSubcontratacion({
      transportistaId: transportistaExterno,
      transportistaEfectivoId,
      contratanteRealizaFlete,
    });
    const refs = {
      clienteId: dto.clienteId,
      transportistaId: op.transportistaId,
      choferId: op.choferId,
      transportistaEfectivoId,
    };
    await this.assertRefs(tenantId, refs);
    if (!transportistaExterno) {
      await assertVehiculosDelViaje(this.prisma, tenantId, vehiculoIds, {
        requiereFlotaPropia: true,
      });
    } else if (vehiculoIds.length > 0) {
      await assertVehiculosDelViaje(this.prisma, tenantId, vehiculoIds, {
        requiereFlotaPropia: false,
      });
    }
    const unidadHabilitada =
      dto.productoItems?.length || dto.clientes?.some((c) => c.productos?.length)
        ? await this.unidadCargaHabilitada(tenantId)
        : false;
    const productoItemsNorm = normalizarYValidarProductoItems(dto.productoItems, {
      unidadHabilitada,
    });
    await assertProductosAsignables(this.prisma, tenantId, productoItemsNorm, {
      modo: "create",
    });
    const clientesNorm = resolveClientesParaCreate(dto, unidadHabilitada);
    if (clientesNorm.length > 0) {
      await assertClientesDelViaje(
        this.prisma,
        tenantId,
        clientesNorm.map((c) => c.clienteId),
      );
      await assertProductosClientesDelViaje(this.prisma, tenantId, clientesNorm);
    }
    if (dto.fechaDescarga) {
      assertFechaDescargaValida(
        new Date(dto.fechaCarga),
        new Date(dto.fechaDescarga),
      );
    }
    const etapa = this.parseEtapaViaje(dto.etapa);
    if (esEtapaFinal(etapa)) {
      throw new BadRequestException(
        "Un viaje no puede crearse en etapa finalizado",
      );
    }
    let monto = dto.monto;
    if (dto.cantidadFactura != null && dto.precioUnitarioFactura != null) {
      monto = Math.round(dto.cantidadFactura * dto.precioUnitarioFactura * 100) / 100;
    }
    // `monto` sigue siendo el propio del cliente principal, tal cual lo carga el
    // usuario — nunca se reemplaza por la suma de los clientes adicionales (eso
    // perdería el monto principal). El total informativo del viaje se calcula
    // en lectura (monto del principal + suma de `clientesViaje`), nunca se persiste acá.

    let precioTransportistaExterno = dto.precioTransportistaExterno;
    if (
      dto.cantidadTransportista != null &&
      dto.precioUnitarioTransportista != null
    ) {
      precioTransportistaExterno =
        dto.cantidadTransportista * dto.precioUnitarioTransportista;
    }

    // Tramos de IVA del transportista: solo si la empresa tiene el IVA del transportista
    // habilitado y el viaje tiene transportista; si no, se ignoran.
    const tramosTransportista =
      ivaTransportistaHabilitado && refs.transportistaId
        ? (dto.tramosTransportista ?? [])
        : [];
    this.assertTramosTransportista(tramosTransportista, precioTransportistaExterno);

    const numero =
      dto.numero?.trim() || (await generateNumeroViaje(this.prisma, tenantId));
    const gananciaPersist = this.applyGananciaBrutaFields(
      {
        monto,
        monedaMonto: dto.monedaMonto,
        monedaPrecioTransportistaExterno: dto.monedaPrecioTransportistaExterno,
        otrosGastos: dto.otrosGastos,
      },
      dto,
    );
    this.assertPagosTransportistaNoSuperanSaldo(
      {
        id: undefined,
        transportistaId: refs.transportistaId,
        precioTransportistaExterno,
        monedaPrecioTransportistaExterno: dto.monedaPrecioTransportistaExterno,
        precioTransportistaIvaIncluidoPct: dto.precioTransportistaIvaIncluidoPct,
        tramosTransportista,
        pagosTransportista: dto.pagosTransportista,
        liquidacionesViaje: [], // Al crearse, obviamente no tiene liquidaciones.
      },
      ivaTransportistaHabilitado,
    );
    const destinosNorm = resolveDestinosParaCreate(dto);
    const destinoFinal = ultimoDestinoEtiqueta(destinosNorm);

    const fechaCargaDate = new Date(dto.fechaCarga);
    const fechaDescargaDate = dto.fechaDescarga ? new Date(dto.fechaDescarga) : null;
    const mostrarValorizado = await this.valorizacionHabilitada(tenantId);
    const valorizacionCreate = evaluarValorizacionViaje({
      monto,
      cantidadFactura: dto.cantidadFactura,
      precioUnitarioFactura: dto.precioUnitarioFactura,
      transportistaId: refs.transportistaId,
      transportistaEfectivoId: refs.transportistaEfectivoId,
      precioTransportistaExterno,
      cantidadTransportista: dto.cantidadTransportista,
      precioUnitarioTransportista: dto.precioUnitarioTransportista,
      clientesViaje: clientesNorm,
    });
    const ahoraCreate = new Date();
    const etapaInicial = resolverEtapaAutomaticaViaje({
      etapaActual: etapa,
      mostrarValorizado,
      valorizado: valorizacionCreate.valorizado,
      fechaCarga: fechaCargaDate,
      fechaDescarga: fechaDescargaDate,
      etapaManual: false,
      ahora: ahoraCreate,
    });

    try {
      const creado = await this.prisma.$transaction(async (tx) => {
        const data: Prisma.ViajeUncheckedCreateInput = {
          tenantId,
          numero,
          numeroIdentificacionPersonalizado:
            dto.numeroIdentificacionPersonalizado?.trim() || null,
          idPropio2: dto.idPropio2?.trim() || null,
          etapa: etapaInicial,
          etapaManual: false,
          fechaFinalizado: esEtapaFinal(etapaInicial) ? ahoraCreate : null,
          clienteId: dto.clienteId,
          transportistaId: refs.transportistaId,
          transportistaEfectivoId: refs.transportistaEfectivoId,
          choferId: refs.choferId,
          origen: dto.origen ?? null,
          destino: destinoFinal,
          fechaCarga: fechaCargaDate,
          fechaDescarga: fechaDescargaDate,
          detalleCarga: dto.detalleCarga ?? null,
          kmRecorridos: dto.kmRecorridos ?? null,
          litrosConsumidos: dto.litrosConsumidos ?? null,
          monto: monto ?? null,
          monedaMonto: dto.monedaMonto === "USD" ? "USD" : "ARS",
          precioTransportistaExterno: precioTransportistaExterno ?? null,
          monedaPrecioTransportistaExterno:
            dto.monedaPrecioTransportistaExterno === "USD" ? "USD" : "ARS",
          precioTransportistaIvaIncluidoPct:
            dto.precioTransportistaIvaIncluidoPct ?? 0,
          tramosTransportista: normalizarTramosTransportista(
            tramosTransportista,
          ) as unknown as Prisma.InputJsonValue,
          cantidadFactura: dto.cantidadFactura ?? null,
          precioUnitarioFactura: dto.precioUnitarioFactura ?? null,
          cantidadTransportista: dto.cantidadTransportista ?? null,
          precioUnitarioTransportista: dto.precioUnitarioTransportista ?? null,
          gananciaBrutaManual: gananciaPersist.gananciaBrutaManual,
          monedaGananciaBrutaManual: gananciaPersist.monedaGananciaBrutaManual,
          observaciones: dto.observaciones ?? null,
          ...datosRemitoParaCreate(dto),
          otrosGastos: dto.otrosGastos
            ? (dto.otrosGastos as unknown as Prisma.InputJsonValue)
            : [],
          pagosTransportista: dto.pagosTransportista
            ? (dto.pagosTransportista as unknown as Prisma.InputJsonValue)
            : [],
          createdBy: userId,
        };
        const viaje = await tx.viaje.create({ data });
        // Pagos al transportista cargados en el alta → PAGO en Cuenta corriente.
        await sincronizarPagosCcDelViaje(tx, tenantId, viaje.id, userId);
        // Inicializa liquidacionEstado (sin_liquidar | null) según transportista + ARCA del
        // tenant — la columna no tiene default propio porque su valor depende de eso, y sin
        // esta llamada un viaje recién creado queda en null hasta el primer evento de
        // liquidación, lo que bloquea a los selectores que exigen "sin_liquidar" explícito.
        await syncLiquidacionEstadoViaje(tx, tenantId, viaje.id);
        await reemplazarVehiculosDelViaje(tx, viaje.id, vehiculoIds, tenantId);
        await reemplazarProductosDelViaje(
          tx,
          viaje.id,
          productoItemsNorm,
          tenantId,
        );
        await reemplazarDestinosDelViaje(tx, viaje.id, destinosNorm, tenantId);
        await reemplazarClientesDelViaje(tx, viaje.id, clientesNorm, tenantId);
        const out = await tx.viaje.findFirstOrThrow({
          where: { id: viaje.id, tenantId },
          include: VIAJE_INCLUDE_FULL,
        });
        const outSinIva = this.zerarIvaTransportistaSiDeshabilitado(
          out,
          ivaTransportistaHabilitado,
        );
        return enrichViajeConGananciaBruta(
          calcularMontosReales(outSinIva) as unknown as ViajeConVehiculosViaje,
        ) as ViajeConVehiculosViaje;
      }, VIAJE_INTERACTIVE_TX);
      await this.registrarDireccionesManuales(tenantId, dto);
      return creado;
    } catch (e) {
      this.assertNoUniqueConstraintViolation(e);
    }
  }

  /**
   * Campos que afectan comprobantes ya emitidos, separados por lado. Los del
   * cliente se bloquean con una factura vigente; los del transportista, con una
   * liquidación vigente. Los campos operativos (fechas, km, litros,
   * observaciones, etc.) siempre se pueden editar.
   */
  private static readonly CAMPOS_FISCALES_CLIENTE = [
    "clienteId",
    "monto",
    "monedaMonto",
    "cantidadFactura",
    "precioUnitarioFactura",
  ] as const;

  private static readonly CAMPOS_FISCALES_TRANSPORTE = [
    "transportistaId",
    "transportistaEfectivoId",
    "contratanteRealizaFlete",
    "precioTransportistaExterno",
    "monedaPrecioTransportistaExterno",
    "cantidadTransportista",
    "precioUnitarioTransportista",
    "gananciaBrutaManual",
    "monedaGananciaBrutaManual",
    "pagosTransportista",
  ] as const;

  async update(
    id: string,
    tenantId: string,
    dto: UpdateViajeDto,
    userRole?: string | null,
  ) {
    const current = await this.findOne(id, tenantId);

    if (userRole === "member") {
      if (current.etapa === "finalizado") {
        throw new ForbiddenException(
          "Los viajes finalizados solo pueden ser editados por administradores",
        );
      }
      const valorizacionActual = evaluarValorizacionViaje(current);
      if (valorizacionActual.valorizado) {
        throw new ForbiddenException(
          "Los viajes valorizados solo pueden ser editados por administradores",
        );
      }
    }
    // Solo se valida si el campo viene explícito en el request (no bloquea
    // ediciones de otros campos en viajes viejos que quedaron sin ID Propio 1
    // antes de que el tenant deshabilitara el ID Sistema).
    if (dto.numeroIdentificacionPersonalizado !== undefined) {
      await this.assertIdPropio1SiSistemaDeshabilitado(
        tenantId,
        dto.numeroIdentificacionPersonalizado,
      );
    }
    const ivaTransportistaHabilitado =
      await this.ivaTransportistaHabilitado(tenantId);

    const facturacionEstado = (current as any).facturacionEstado as string;
    const liquidacionEstado = (current as any).liquidacionEstado as
      | string
      | null;
    const bloqueadoPorFactura = !(
      FACTURACION_ESTADOS_DISPONIBLES as readonly string[]
    ).includes(facturacionEstado);
    const bloqueadoPorLiquidacion =
      liquidacionEstado != null &&
      !(LIQUIDACION_ESTADOS_DISPONIBLES as readonly string[]).includes(
        liquidacionEstado,
      );

    // Lock por lado, con o sin ARCA (pedido NyM, nov 2026): la factura bloquea solo
    // el lado cliente y la liquidación solo el lado transportista. Un viaje facturado
    // pero sin liquidar puede corregir cantidad/precio del transportista antes de
    // liquidarlo (ej. factura por 36,6 tn y liquidación por 31,16 tn).
    if (bloqueadoPorFactura || bloqueadoPorLiquidacion) {
      const bloqueados: string[] = [];
      if (bloqueadoPorFactura) bloqueados.push(...ViajesService.CAMPOS_FISCALES_CLIENTE);
      if (bloqueadoPorLiquidacion) bloqueados.push(...ViajesService.CAMPOS_FISCALES_TRANSPORTE);

      const camposTocados = bloqueados.filter(
        (campo) => (dto as Record<string, unknown>)[campo] !== undefined,
      );
      if (camposTocados.length > 0) {
        const motivo =
          bloqueadoPorFactura && bloqueadoPorLiquidacion
            ? "facturado y liquidado"
            : bloqueadoPorFactura
              ? "facturado"
              : "liquidado";

        const detalle =
          bloqueadoPorFactura && bloqueadoPorLiquidacion
            ? "los datos comerciales"
            : bloqueadoPorFactura
              ? "los datos del cliente"
              : "los montos de transporte";

        throw new ConflictException(
          `No se puede editar ${detalle} porque el viaje ya fue ${motivo}. ` +
            "Los datos operativos (fechas, km, litros, observaciones) sí se pueden seguir editando.",
        );
      }
    }

    if (dto.otrosGastos !== undefined) {
      const bloqueoGastos = viajeBloqueaOtrosGastos({
        etapa: dto.etapa !== undefined ? dto.etapa : current.etapa,
        facturacionEstado,
        liquidacionEstado,
        clientesViaje: (current as { clientesViaje?: Array<{ facturacionEstado?: string | null }> }).clientesViaje,
      });
      if (bloqueoGastos.bloqueado) {
        const razon =
          bloqueoGastos.motivo === "cancelado"
            ? "está cancelado"
            : `ya fue ${bloqueoGastos.motivo}`;
        throw new ConflictException(
          `No se pueden editar los gastos adicionales porque el viaje ${razon}. ` +
            "Los datos operativos (fechas, km, litros, observaciones) sí se pueden seguir editando.",
        );
      }
    }

    // Los gastos que vienen de compras de Cuenta corriente (`ccCompraId`) no se editan
    // desde el viaje: se conservan los que ya tenía, lleguen o no en el formulario.
    if (dto.otrosGastos !== undefined) {
      dto.otrosGastos = mergeGastosConCompras(
        dto.otrosGastos,
        current.otrosGastos,
      ) as unknown as typeof dto.otrosGastos;
    }

    // `precioTransportistaIvaIncluidoPct` se bloquea solo por liquidación vigente (no
    // por facturación al cliente, que es un eje independiente): un viaje ya facturado al
    // cliente pero todavía sin liquidar al transportista tiene que poder ajustar este
    // campo antes de su primera liquidación — de lo contrario, un viaje viejo (de un
    // tenant que recién adopta integracion-arca) quedaría con el % atascado para
    // siempre en cuanto se facture, sin ninguna forma de corregirlo. Una vez liquidado,
    // el % queda fijo porque `Liquidacion.bruto` ya se calculó neteando con ese valor.
    // Si el tenant tiene el campo deshabilitado (opt-in, ver ivaTransportistaHabilitado()),
    // ni siquiera se llega a mirar esto — el valor entrante se ignora en silencio más
    // abajo (precioTransportistaIvaIncluidoPctResolved), nunca con un error.
    if (
      ivaTransportistaHabilitado &&
      bloqueadoPorLiquidacion &&
      dto.precioTransportistaIvaIncluidoPct !== undefined
    ) {
      throw new ConflictException(
        'No se puede cambiar el % de IVA incluido porque el viaje ya está liquidado o tiene una liquidación en curso.',
      );
    }
    // Mismo lock angosto para los tramos de IVA, pero solo si cambian: el formulario
    // los reenvía tal cual aunque no se toquen.
    if (
      ivaTransportistaHabilitado &&
      bloqueadoPorLiquidacion &&
      dto.tramosTransportista !== undefined &&
      JSON.stringify(normalizarTramosTransportista(dto.tramosTransportista)) !==
        JSON.stringify(normalizarTramosTransportista((current as any).tramosTransportista))
    ) {
      throw new ConflictException(
        'No se pueden cambiar los tramos de IVA porque el viaje ya está liquidado o tiene una liquidación en curso.',
      );
    }

    const currentIds = current.vehiculosViaje.map((x) => x.vehiculoId);
    const op = mergeViajeOperacionIds(
      {
        transportistaId: current.transportistaId,
        choferId: current.choferId,
        vehiculoIds: currentIds,
      },
      dto,
    );
    const currentTeId = (current as { transportistaEfectivoId?: string | null })
      .transportistaEfectivoId;
    const contratanteRealizaFlete =
      dto.contratanteRealizaFlete === true ||
      dto.contratanteRealizaFlete === false
        ? dto.contratanteRealizaFlete
        : resolveContratanteRealizaFlete({
            flag: dto.contratanteRealizaFlete,
            transportistaEfectivoIdInDto: dto.transportistaEfectivoId,
            currentTransportistaEfectivoId: currentTeId,
            hasTransportistaExterno: !!op.transportistaId,
          });
    const transportistaEfectivoIdUpdate = !op.transportistaId
      ? null
      : dto.contratanteRealizaFlete === false
        ? (dto.transportistaEfectivoId ?? "").trim() || null
        : dto.contratanteRealizaFlete === true
          ? null
          : resolveTransportistaEfectivoIdPersist({
              hasTransportistaExterno: true,
              contratanteRealizaFlete,
              transportistaEfectivoIdInDto: dto.transportistaEfectivoId,
              currentTransportistaEfectivoId: currentTeId,
            });
    assertTransportistaEfectivoSubcontratacion({
      transportistaId: op.transportistaId,
      transportistaEfectivoId: transportistaEfectivoIdUpdate,
      contratanteRealizaFlete,
    });
    const merged = {
      clienteId: dto.clienteId ?? current.clienteId,
      transportistaId: op.transportistaId,
      choferId: op.choferId,
      transportistaEfectivoId: transportistaEfectivoIdUpdate,
    };
    await this.assertRefs(tenantId, merged);
    if (dto.fechaCarga !== undefined && !dto.fechaCarga)
      throw new BadRequestException("La fecha de carga es requerida");
    const fcResolved = dto.fechaCarga
      ? new Date(dto.fechaCarga)
      : current.fechaCarga;
    const fdResolved =
      dto.fechaDescarga === undefined
        ? current.fechaDescarga
        : dto.fechaDescarga
          ? new Date(dto.fechaDescarga)
          : null;
    if (fcResolved && fdResolved)
      assertFechaDescargaValida(fcResolved, fdResolved);
    if (!op.transportistaId) {
      await assertVehiculosDelViaje(this.prisma, tenantId, op.vehiculoIds, {
        requiereFlotaPropia: true,
      });
    }

    const unidadHabilitada =
      dto.productoItems !== undefined || dto.clientes !== undefined
        ? await this.unidadCargaHabilitada(tenantId)
        : false;

    const productoItemsUpdate =
      dto.productoItems !== undefined
        ? normalizarYValidarProductoItems(dto.productoItems, {
            unidadHabilitada,
            legacyPresentacionIdsSinProducto:
              presentacionIdsSinProductoDelViaje(current),
          })
        : undefined;
    if (productoItemsUpdate !== undefined) {
      await assertProductosAsignables(this.prisma, tenantId, productoItemsUpdate, {
        modo: "update",
        currentProductoIds: new Set(idsProductosDelViaje(current)),
      });
    }

    const precioTransportistaExternoInput = resolverMontoInput(
      dto.precioTransportistaExterno,
      dto.cantidadTransportista,
      dto.precioUnitarioTransportista,
    );

    const montoInput = resolverMontoInput(
      dto.monto,
      dto.cantidadFactura,
      dto.precioUnitarioFactura,
    );

    const precioTransportistaExternoResolved =
      precioTransportistaExternoInput !== undefined
        ? precioTransportistaExternoInput
        : current.precioTransportistaExterno;
    const monedaPrecioTransportistaExternoResolved =
      dto.monedaPrecioTransportistaExterno ??
      current.monedaPrecioTransportistaExterno;
    // Si el campo está deshabilitado para el tenant, se ignora cualquier valor que
    // venga en el dto (el formulario lo tiene oculto igual) y se preserva el valor
    // guardado tal cual, sin borrarlo — solo deja de tenerse en cuenta en los cálculos.
    const precioTransportistaIvaIncluidoPctResolved = !ivaTransportistaHabilitado
      ? (current as any).precioTransportistaIvaIncluidoPct
      : dto.precioTransportistaIvaIncluidoPct !== undefined
        ? dto.precioTransportistaIvaIncluidoPct
        : (current as any).precioTransportistaIvaIncluidoPct;
    // Tramos: mismo criterio (deshabilitado = se conserva lo guardado). Sin transportista
    // no hay pago al transportista, así que no quedan tramos.
    const tramosTransportistaResolved: unknown = !ivaTransportistaHabilitado
      ? (current as any).tramosTransportista
      : !op.transportistaId
        ? []
        : dto.tramosTransportista !== undefined
          ? dto.tramosTransportista
          : (current as any).tramosTransportista;
    if (
      ivaTransportistaHabilitado &&
      !bloqueadoPorLiquidacion &&
      (dto.tramosTransportista !== undefined || precioTransportistaExternoInput !== undefined)
    ) {
      this.assertTramosTransportista(
        tramosTransportistaResolved,
        precioTransportistaExternoResolved,
      );
    }
    const pagosTransportistaResolved =
      dto.pagosTransportista !== undefined
        ? dto.pagosTransportista
        : current.pagosTransportista;
    const etapaActual = this.parseEtapaViaje(
      current.etapa != null && String(current.etapa).trim() !== ""
        ? String(current.etapa)
        : "pendiente",
    );
    const etapaSolicitada =
      dto.etapa != null && String(dto.etapa).trim() !== ""
        ? this.parseEtapaViaje(String(dto.etapa))
        : undefined;
    const cambioManualDeEtapa =
      etapaSolicitada !== undefined && etapaSolicitada !== etapaActual;

    const etapaManualActual = Boolean((current as any).etapaManual);
    let etapaManualSiguiente = etapaManualActual;
    let etapaSiguiente = etapaSolicitada ?? etapaActual;

    const ahora = new Date();
    if (etapaSiguiente === "pendiente" && (fcResolved <= ahora || (fdResolved && fdResolved <= ahora))) {
      etapaSiguiente = "en_curso";
    }

    // Un viaje facturado o liquidado no se cancela directo — primero se anula
    // (o elimina) la factura/liquidación, y cada paso deja su propia compensación en
    // Cuenta Corriente, sin duplicar.
    if (etapaSiguiente === "cancelado" && etapaActual !== "cancelado") {
      const facturacionEstado = String((current as any).facturacionEstado ?? "sin_facturar");
      const liquidacionEstado = (current as any).liquidacionEstado as string | null;
      if (!["sin_facturar", "anulado"].includes(facturacionEstado)) {
        throw new BadRequestException(
          "El viaje tiene una factura vigente: anulala (o eliminala) antes de cancelar el viaje.",
        );
      }
      if (liquidacionEstado && !["sin_liquidar", "anulado"].includes(liquidacionEstado)) {
        throw new BadRequestException(
          "El viaje tiene una liquidación vigente: anulala (o eliminala) antes de cancelar el viaje.",
        );
      }
    }

    // Si alguien reabre a mano un viaje finalizado, queda marcado como manual
    // para que las reglas automáticas no lo vuelvan a finalizar solo.
    if (
      etapaActual === "finalizado" &&
      cambioManualDeEtapa &&
      etapaSolicitada !== "finalizado" &&
      etapaSolicitada !== "cancelado"
    ) {
      etapaManualSiguiente = true;
    }

    const clientesParaValorizacion =
      dto.clientes !== undefined
        ? dto.clientes.map((c) => {
            const existente = ((current as any).clientesViaje ?? []).find(
              (cur: any) => cur.clienteId === c.clienteId,
            );
            return {
              ...c,
              facturaId: existente?.facturaId ?? null,
              facturacionEstado: existente?.facturacionEstado ?? null,
            };
          })
        : (current as any).clientesViaje;

    const valorizacion = evaluarValorizacionViaje({
      monto: montoInput !== undefined ? montoInput : current.monto,
      cantidadFactura:
        dto.cantidadFactura !== undefined
          ? dto.cantidadFactura
          : current.cantidadFactura,
      precioUnitarioFactura:
        dto.precioUnitarioFactura !== undefined
          ? dto.precioUnitarioFactura
          : current.precioUnitarioFactura,
      facturaId: (current as any).facturaId,
      facturacionEstado: (current as any).facturacionEstado,
      transportistaId: op.transportistaId,
      transportistaEfectivoId: merged.transportistaEfectivoId,
      precioTransportistaExterno:
        precioTransportistaExternoInput !== undefined
          ? precioTransportistaExternoInput
          : current.precioTransportistaExterno,
      cantidadTransportista:
        dto.cantidadTransportista !== undefined
          ? dto.cantidadTransportista
          : current.cantidadTransportista,
      precioUnitarioTransportista:
        dto.precioUnitarioTransportista !== undefined
          ? dto.precioUnitarioTransportista
          : current.precioUnitarioTransportista,
      liquidacionEstado: (current as any).liquidacionEstado,
      liquidacionesViaje: (current as any).liquidacionesViaje,
      clientesViaje: clientesParaValorizacion,
    });

    // Solo aplica auto-finalización cuando el usuario no cambió manualmente la etapa
    // y el viaje no fue reabierto a mano (`etapaManual`).
    // La finalización manual se permite siempre, sin importar fechas, montos ni valorización.
    if (!cambioManualDeEtapa && !etapaManualSiguiente) {
      const mostrarValorizado = await this.valorizacionHabilitada(tenantId);
      etapaSiguiente = resolverEtapaAutomaticaViaje({
        etapaActual: etapaSiguiente,
        mostrarValorizado,
        valorizado: valorizacion.valorizado,
        fechaCarga: fcResolved,
        fechaDescarga: fdResolved,
        etapaManual: etapaManualSiguiente,
        ahora,
      });
    }

    const data: Prisma.ViajeUpdateInput = {
      ...dto,
      monto:
        montoInput !== undefined ? (montoInput ?? null) : (current.monto ?? undefined),
      fechaCarga:
        dto.fechaCarga === undefined
          ? undefined
          : dto.fechaCarga
            ? new Date(dto.fechaCarga)
            : null,
      fechaDescarga:
        dto.fechaDescarga === undefined
          ? undefined
          : dto.fechaDescarga
            ? new Date(dto.fechaDescarga)
            : null,
    } as any;
    delete (data as { vehiculoIds?: unknown }).vehiculoIds;
    delete (data as { productoItems?: unknown }).productoItems;
    delete (data as { destinos?: unknown }).destinos;
    delete (data as { clientes?: unknown }).clientes;
    delete (data as { contratanteRealizaFlete?: unknown })
      .contratanteRealizaFlete;
    delete (data as { transportistaEfectivoId?: unknown })
      .transportistaEfectivoId;
    if (dto.numeroIdentificacionPersonalizado !== undefined) {
      (data as any).numeroIdentificacionPersonalizado =
        dto.numeroIdentificacionPersonalizado?.trim() || null;
    }
    if (dto.idPropio2 !== undefined) {
      (data as any).idPropio2 = dto.idPropio2?.trim() || null;
    }
    Object.assign(data, datosRemitoParaUpdate(dto));
    if (dto.otrosGastos !== undefined) {
      (data as any).otrosGastos =
        dto.otrosGastos as unknown as Prisma.InputJsonValue;
    }
    if (dto.pagosTransportista !== undefined) {
      (data as any).pagosTransportista =
        dto.pagosTransportista as unknown as Prisma.InputJsonValue;
    }

    if (precioTransportistaExternoInput !== undefined) {
      (data as any).precioTransportistaExterno =
        precioTransportistaExternoInput;
    }
    delete (data as { tramosTransportista?: unknown }).tramosTransportista;
    if (ivaTransportistaHabilitado && !bloqueadoPorLiquidacion) {
      (data as any).tramosTransportista = normalizarTramosTransportista(
        tramosTransportistaResolved,
      ) as unknown as Prisma.InputJsonValue;
    }
    if (dto.monedaMonto !== undefined) {
      (data as any).monedaMonto = dto.monedaMonto === "USD" ? "USD" : "ARS";
    }
    if (dto.monedaPrecioTransportistaExterno !== undefined) {
      (data as any).monedaPrecioTransportistaExterno =
        dto.monedaPrecioTransportistaExterno === "USD" ? "USD" : "ARS";
    }
    if (!esEtapaFinal(etapaActual) && esEtapaFinal(etapaSiguiente)) {
      data.fechaFinalizado = new Date();
    }

    (data as any).etapa = etapaSiguiente;
    (data as any).etapaManual = etapaManualSiguiente;
    (data as any).transportistaId = op.transportistaId;
    (data as any).transportistaEfectivoId = merged.transportistaEfectivoId;
    (data as any).choferId = op.choferId;

    const gananciaPersist = this.applyGananciaBrutaFields(
      {
        monto: (data as { monto?: number }).monto ?? current.monto,
        monedaMonto:
          (data as { monedaMonto?: string }).monedaMonto ?? current.monedaMonto,
        monedaPrecioTransportistaExterno:
          (data as { monedaPrecioTransportistaExterno?: string })
            .monedaPrecioTransportistaExterno ??
          current.monedaPrecioTransportistaExterno,
        otrosGastos:
          dto.otrosGastos !== undefined ? dto.otrosGastos : current.otrosGastos,
      },
      {
        gananciaBrutaManual: dto.gananciaBrutaManual,
        monedaGananciaBrutaManual: dto.monedaGananciaBrutaManual,
        monedaMonto: dto.monedaMonto,
        monedaPrecioTransportistaExterno: dto.monedaPrecioTransportistaExterno,
        otrosGastos: dto.otrosGastos,
      },
      {
        gananciaBrutaManual: current.gananciaBrutaManual,
        monedaGananciaBrutaManual: current.monedaGananciaBrutaManual,
      },
    );
    delete (data as { gananciaBrutaManual?: unknown }).gananciaBrutaManual;
    delete (data as { monedaGananciaBrutaManual?: unknown })
      .monedaGananciaBrutaManual;
    (data as any).gananciaBrutaManual = gananciaPersist.gananciaBrutaManual;

    (data as any).monedaGananciaBrutaManual =
      gananciaPersist.monedaGananciaBrutaManual;
    if (!op.transportistaId) {
      (data as any).pagosTransportista = [];
    } else if (
      dto.pagosTransportista !== undefined ||
      precioTransportistaExternoInput !== undefined ||
      dto.monedaPrecioTransportistaExterno !== undefined
    ) {
      this.assertPagosTransportistaNoSuperanSaldo(
        {
          id,
          transportistaId: op.transportistaId,
          precioTransportistaExterno: precioTransportistaExternoResolved,
          monedaPrecioTransportistaExterno:
            monedaPrecioTransportistaExternoResolved,
          precioTransportistaIvaIncluidoPct:
            precioTransportistaIvaIncluidoPctResolved,
          tramosTransportista: tramosTransportistaResolved,
          pagosTransportista: pagosTransportistaResolved,
          liquidacionesViaje: (current as any).liquidacionesViaje,
        },
        ivaTransportistaHabilitado,
      );
    }

    const destinosUpdate = resolveDestinosParaUpdate(dto);
    if (destinosUpdate !== undefined) {
      (data as any).destino = ultimoDestinoEtiqueta(destinosUpdate);
    }

    let legacyPorCliente: Map<string, Set<string>> | undefined;
    if (dto.clientes !== undefined && !unidadHabilitada) {
      legacyPorCliente = new Map<string, Set<string>>();
      for (const c of ((current as any).clientesViaje ?? []) as Array<{
        clienteId: string;
        productosCliente?: Array<{ productoId: string | null; presentacionId?: string | null }>;
      }>) {
        const set = new Set(
          (c.productosCliente ?? [])
            .filter((p) => !p.productoId && p.presentacionId)
            .map((p) => p.presentacionId as string),
        );
        if (set.size > 0) legacyPorCliente.set(c.clienteId, set);
      }
    }

    const clientesUpdate = resolveClientesParaUpdate(
      dto,
      unidadHabilitada,
      legacyPorCliente,
    );
    if (clientesUpdate !== undefined && clientesUpdate.length > 0) {
      await assertClientesDelViaje(
        this.prisma,
        tenantId,
        clientesUpdate.map((c) => c.clienteId),
      );
      await assertProductosClientesDelViaje(this.prisma, tenantId, clientesUpdate);
      // `monto` (arriba, ya resuelto en `data`) sigue siendo el propio del cliente
      // principal — no se reemplaza por la suma de los adicionales, ver mismo
      // criterio en `create()`.
    }

    try {
      const actualizado = await this.prisma.$transaction(async (tx) => {
        const updated = await tx.viaje.update({
          where: { id },
          data: data as Prisma.ViajeUncheckedUpdateInput,
        });
        // Pagos al transportista (o el transportista) cambiados → PAGOS en Cuenta corriente.
        if ((data as any).pagosTransportista !== undefined || (data as any).transportistaId !== undefined) {
          await sincronizarPagosCcDelViaje(tx, tenantId, id);
        }
        await reemplazarVehiculosDelViaje(tx, id, op.vehiculoIds, tenantId);
        if (productoItemsUpdate !== undefined) {
          await reemplazarProductosDelViaje(
            tx,
            id,
            productoItemsUpdate,
            tenantId,
          );
        }
        if (destinosUpdate !== undefined) {
          await reemplazarDestinosDelViaje(tx, id, destinosUpdate, tenantId);
        }
        if (clientesUpdate !== undefined) {
          await reemplazarClientesDelViaje(tx, id, clientesUpdate, tenantId);
        }
        const full = (await tx.viaje.findFirstOrThrow({
          where: { id, tenantId },
          include: VIAJE_INCLUDE_FULL,
        })) as unknown as ViajeConVehiculosViaje;
        const fullSinIva = this.zerarIvaTransportistaSiDeshabilitado(
          full,
          ivaTransportistaHabilitado,
        );
        return enrichViajeConGananciaBruta(
          calcularMontosReales(fullSinIva) as any,
        ) as ViajeConVehiculosViaje;
      }, VIAJE_INTERACTIVE_TX);
      await this.registrarDireccionesManuales(tenantId, dto);
      return actualizado;
    } catch (e) {
      this.assertNoUniqueConstraintViolation(e);
    }
  }

  /**
   * Empresas con origen/destino en texto libre (`Tenant.recomendacionCiudadesHabilitada
   * = false`): lo que se escribió a mano y todavía no está en Direcciones de entrega se
   * agrega al catálogo, para que el próximo viaje lo ofrezca como sugerencia. Con el
   * buscador de ciudades no se guarda nada (ahí se elige una ciudad, no se escribe).
   * Compara sin mayúsculas, acentos ni espacios de más. Best-effort: si falla, el viaje
   * ya quedó guardado y solo se loguea.
   */
  private async registrarDireccionesManuales(
    tenantId: string,
    dto: Pick<CreateViajeDto, "origen" | "destino" | "destinos" | "clientes"> |
      Pick<UpdateViajeDto, "origen" | "destino" | "destinos" | "clientes">,
  ): Promise<void> {
    try {
      const textos = [
        dto.origen,
        dto.destino,
        ...(dto.destinos ?? []).map((d) => d.etiqueta),
        ...(dto.clientes ?? []).flatMap((c) => [
          c.origen,
          ...(c.destinos ?? []).map((d) => d.etiqueta),
        ]),
      ]
        .map((t) => t?.trim().replace(/\s+/g, " "))
        .filter((t): t is string => !!t);
      if (textos.length === 0) return;

      const tenant = await this.prisma.tenant.findUnique({
        where: { clerkOrgId: tenantId },
        select: { recomendacionCiudadesHabilitada: true },
      });
      if (!tenant || tenant.recomendacionCiudadesHabilitada) return;

      const clave = (s: string) =>
        s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim().replace(/\s+/g, " ");
      const existentes = await this.prisma.direccionEntrega.findMany({
        where: { tenantId },
        select: { direccion: true },
      });
      const vistas = new Set(existentes.map((e) => clave(e.direccion)));
      const nuevas: string[] = [];
      for (const t of textos) {
        const k = clave(t);
        if (vistas.has(k)) continue;
        vistas.add(k);
        nuevas.push(t);
      }
      if (nuevas.length === 0) return;
      await this.prisma.direccionEntrega.createMany({
        data: nuevas.map((direccion) => ({ tenantId, direccion })),
      });
    } catch (e) {
      console.warn(
        `[viajes] No se pudieron registrar direcciones de entrega (tenant ${tenantId}):`,
        e instanceof Error ? e.message : e,
      );
    }
  }

  /**
   * Documentos del viaje (remito, carta de porte, fotos…): hasta 3 y 10 MB entre todos.
   * El tope se controla acá con el tamaño real del archivo subido (no con lo que diga el
   * cliente). Son datos operativos: se pueden agregar/quitar en cualquier etapa.
   */
  async addAdjunto(
    id: string,
    tenantId: string,
    userId: string,
    file: Express.Multer.File | undefined,
    tituloRaw: string | undefined,
  ) {
    if (!file) throw new BadRequestException("Se requiere un archivo.");
    const titulo = String(tituloRaw ?? "").trim();
    if (!titulo) throw new BadRequestException("Ingresá un título para el documento.");
    if (titulo.length > 120) {
      throw new BadRequestException("El título no puede superar 120 caracteres.");
    }
    const esPdf =
      file.mimetype === "application/pdf" ||
      file.originalname?.toLowerCase().endsWith(".pdf");
    if (!esPdf && !file.mimetype?.startsWith("image/")) {
      throw new BadRequestException("El documento tiene que ser un PDF o una imagen.");
    }

    const viaje = await this.prisma.viaje.findFirst({
      where: { id, tenantId },
      select: { adjuntos: true },
    });
    if (!viaje) throw new NotFoundException("Viaje no encontrado");
    const actuales = adjuntosDeViaje(viaje.adjuntos);
    const activos = adjuntosActivos(actuales);
    if (activos.length >= MAX_ADJUNTOS_VIAJE) {
      throw new BadRequestException(
        `El viaje ya tiene ${MAX_ADJUNTOS_VIAJE} documentos. Quitá uno para agregar otro.`,
      );
    }
    const usados = activos.reduce((acc, a) => acc + a.bytes, 0);
    if (usados + file.size > MAX_BYTES_ADJUNTOS_VIAJE) {
      throw new BadRequestException(
        "Los documentos del viaje no pueden superar 10 MB en total.",
      );
    }

    const url = await this.cloudinary.uploadViajeAdjunto(
      tenantId,
      file.buffer,
      file.originalname,
      file.mimetype,
    );
    const nuevo: ViajeAdjunto = {
      id: randomUUID(),
      url,
      titulo,
      nombre: file.originalname || "documento",
      bytes: file.size,
      mimeType: file.mimetype,
      createdAt: new Date().toISOString(),
      createdBy: userId,
    };
    await this.prisma.viaje.updateMany({
      where: { id, tenantId },
      data: { adjuntos: [...actuales, nuevo] as unknown as Prisma.InputJsonValue },
    });
    return this.findOne(id, tenantId);
  }

  /**
   * Quita un documento del viaje: lo borra de Cloudinary y lo deja marcado como borrado
   * (no se elimina de la lista), con `archivoEliminado` indicando si el borrado del
   * archivo salió bien. Si Cloudinary falla, quitar el documento igual funciona.
   */
  async deleteAdjunto(
    id: string,
    tenantId: string,
    userId: string,
    adjuntoId: string,
  ) {
    const viaje = await this.prisma.viaje.findFirst({
      where: { id, tenantId },
      select: { adjuntos: true },
    });
    if (!viaje) throw new NotFoundException("Viaje no encontrado");
    const actuales = adjuntosDeViaje(viaje.adjuntos);
    const doc = adjuntosActivos(actuales).find((a) => a.id === adjuntoId);
    if (!doc) throw new NotFoundException("Documento no encontrado");

    const archivoEliminado = await this.cloudinary.eliminarArchivo(
      doc.url,
      this.cloudinary.viajesFolder(tenantId),
    );
    const borradoAt = new Date().toISOString();
    await this.prisma.viaje.updateMany({
      where: { id, tenantId },
      data: {
        adjuntos: actuales.map((a) =>
          a.id === adjuntoId
            ? { ...a, borradoAt, borradoPor: userId, archivoEliminado }
            : a,
        ) as unknown as Prisma.InputJsonValue,
      },
    });
    return this.findOne(id, tenantId);
  }

  async addGasto(
    id: string,
    tenantId: string,
    userId: string,
    dto: AddGastoDto,
  ) {
    const viaje = await this.findOne(id, tenantId);

    const { bloqueado } = viajeBloqueaOtrosGastos({
      etapa: viaje.etapa,
      facturacionEstado: (viaje as any).facturacionEstado,
      liquidacionEstado: (viaje as any).liquidacionEstado ?? null,
      clientesViaje: (viaje as any).clientesViaje,
    });
    if (bloqueado) {
      throw new BadRequestException(
        "No se pueden agregar gastos a un viaje facturado, liquidado o cancelado.",
      );
    }

    const gastosActuales = Array.isArray(viaje.otrosGastos)
      ? (viaje.otrosGastos as Array<Record<string, unknown>>)
      : [];

    const nuevoGasto: Record<string, unknown> = {
      descripcion: dto.descripcion.trim(),
      monto: dto.monto,
      moneda: dto.moneda,
      createdBy: userId,
    };
    if (dto.fecha) nuevoGasto.fecha = dto.fecha;

    const gastosActualizados = [...gastosActuales, nuevoGasto];

    return this.prisma.$transaction(async (tx) => {
      await tx.viaje.update({
        where: { id },
        data: {
          otrosGastos: gastosActualizados as unknown as Prisma.InputJsonValue,
        },
      });

      const full = (await tx.viaje.findFirstOrThrow({
        where: { id, tenantId },
        include: VIAJE_INCLUDE_FULL,
      })) as unknown as ViajeConVehiculosViaje;

      return calcularMontosReales(full);
    }, VIAJE_INTERACTIVE_TX);
  }

  async addPagoTransportista(
    id: string,
    tenantId: string,
    userId: string,
    dto: AddPagoTransportistaDto,
  ) {
    const ivaTransportistaHabilitado =
      await this.ivaTransportistaHabilitado(tenantId);
    const viaje = await this.findOne(id, tenantId);

    if (viaje.etapa === "cancelado") {
      throw new BadRequestException(
        "No se pueden registrar pagos en un viaje cancelado.",
      );
    }
    if (!viaje.transportistaId) {
      throw new BadRequestException(
        "Este viaje no tiene transporte / porteador asignado.",
      );
    }

    const pagosActuales = Array.isArray(viaje.pagosTransportista)
      ? (viaje.pagosTransportista as Array<Record<string, unknown>>)
      : [];

    const nuevoPago: Record<string, unknown> = {
      monto: dto.monto,
      moneda: dto.moneda,
      fecha: dto.fecha,
      createdBy: userId,
      createdAt: new Date().toISOString(),
    };
    if (dto.observaciones?.trim())
      nuevoPago.observaciones = dto.observaciones.trim();
    if (dto.comprobante?.trim()) nuevoPago.comprobante = dto.comprobante.trim();

    const pagosActualizados = [...pagosActuales, nuevoPago];

    this.assertPagosTransportistaNoSuperanSaldo(
      {
        id: viaje.id,
        transportistaId: viaje.transportistaId,
        precioTransportistaExterno: viaje.precioTransportistaExterno,
        monedaPrecioTransportistaExterno: viaje.monedaPrecioTransportistaExterno,
        precioTransportistaIvaIncluidoPct: (viaje as any)
          .precioTransportistaIvaIncluidoPct,
        tramosTransportista: (viaje as any).tramosTransportista,
        pagosTransportista: pagosActualizados,
        liquidacionesViaje: (viaje as any).liquidacionesViaje,
      },
      ivaTransportistaHabilitado,
    );

    const monedaAcordada =
      viaje.monedaPrecioTransportistaExterno === "USD" ? "USD" : "ARS";
    const totalPagado = pagosActualizados
      .filter((p) => ((p as { moneda?: string }).moneda === "USD" ? "USD" : "ARS") === monedaAcordada)
      .reduce((acc, p) => acc + (Number((p as { monto?: number }).monto) || 0), 0);

    return this.prisma.$transaction(async (tx) => {
      await tx.viaje.update({
        where: { id },
        data: {
          pagosTransportista:
            pagosActualizados as unknown as Prisma.InputJsonValue,
        },
      });
      // El pago también va a Cuenta corriente (PAGO imputado a la liquidación, si hay).
      await sincronizarPagosCcDelViaje(tx, tenantId, id, userId);
      await this.sincronizarCargoCcTransportista(
        tx,
        tenantId,
        id,
        viaje.transportistaId!,
        monedaAcordada,
        totalPagado,
      );
      const out = await tx.viaje.findFirstOrThrow({
        where: { id, tenantId },
        include: VIAJE_INCLUDE_FULL,
      });
      return calcularMontosReales(
        this.zerarIvaTransportistaSiDeshabilitado(out, ivaTransportistaHabilitado),
      ) as unknown as ViajeConVehiculosViaje;
    }, VIAJE_INTERACTIVE_TX);
  }

  async deletePagoTransportista(
    id: string,
    tenantId: string,
    userId: string,
    index: number,
  ) {
    const ivaTransportistaHabilitado =
      await this.ivaTransportistaHabilitado(tenantId);
    const viaje = await this.findOne(id, tenantId);

    if (viaje.etapa === "cancelado") {
      throw new BadRequestException(
        "No se pueden eliminar pagos en un viaje cancelado.",
      );
    }
    if (!viaje.transportistaId) {
      throw new BadRequestException(
        "Este viaje no tiene transporte / porteador asignado.",
      );
    }

    const pagosActuales = Array.isArray(viaje.pagosTransportista)
      ? (viaje.pagosTransportista as Array<Record<string, unknown>>)
      : [];

    if (index < 0 || index >= pagosActuales.length) {
      throw new BadRequestException("Pago inválido.");
    }

    const pagosActualizados = pagosActuales.filter((_, idx) => idx !== index);

    const monedaAcordada =
      viaje.monedaPrecioTransportistaExterno === "USD" ? "USD" : "ARS";
    const totalPagado = pagosActualizados
      .filter((p) => ((p as { moneda?: string }).moneda === "USD" ? "USD" : "ARS") === monedaAcordada)
      .reduce((acc, p) => acc + (Number((p as { monto?: number }).monto) || 0), 0);

    return this.prisma.$transaction(async (tx) => {
      await tx.viaje.update({
        where: { id },
        data: {
          pagosTransportista:
            pagosActualizados as unknown as Prisma.InputJsonValue,
        },
      });
      // Si el pago se había cargado desde Viajes, su PAGO en Cuenta corriente se borra.
      await sincronizarPagosCcDelViaje(tx, tenantId, id, userId);
      await this.sincronizarCargoCcTransportista(
        tx,
        tenantId,
        id,
        viaje.transportistaId!,
        monedaAcordada,
        totalPagado,
      );
      const out = await tx.viaje.findFirstOrThrow({
        where: { id, tenantId },
        include: VIAJE_INCLUDE_FULL,
      });
      return calcularMontosReales(
        this.zerarIvaTransportistaSiDeshabilitado(out, ivaTransportistaHabilitado),
      ) as unknown as ViajeConVehiculosViaje;
    }, VIAJE_INTERACTIVE_TX);
  }

  async getViajesSaldoPendienteTransportista(tenantId: string) {
    const ivaTransportistaHabilitado =
      await this.ivaTransportistaHabilitado(tenantId);
    const viajes = await this.prisma.viaje.findMany({
      where: {
        tenantId,
        transportistaId: { not: null },
        precioTransportistaExterno: { gt: 0 },
      },
      orderBy: { createdAt: "desc" },
      include: {
        cliente: { select: { id: true, nombre: true } },
        transportista: { select: { id: true, nombre: true } },
        factura: { select: { id: true, numero: true } },
        liquidacionesViaje: {
          include: {
            liquidacion: {
              include: {
                conceptosLineas: true,
                viajes: true,
              },
            },
          },
        },
      },
    });

    return viajes
      .filter((v) => {
        const moneda =
          v.monedaPrecioTransportistaExterno === "USD" ? "USD" : "ARS";

        const acordado = this.calcularAcordado(v, ivaTransportistaHabilitado);

        const pagos = Array.isArray(v.pagosTransportista)
          ? (v.pagosTransportista as Array<{ monto?: number; moneda?: string }>)
          : [];
        const pagado = pagos
          .filter(
            (p) => ((p.moneda ?? "ARS") === "USD" ? "USD" : "ARS") === moneda,
          )
          .reduce(
            (acc, p) => acc + (typeof p.monto === "number" ? p.monto : 0),
            0,
          );
        return pagado < acordado;
      })
      .map((v) =>
        this.zerarIvaTransportistaSiDeshabilitado(v, ivaTransportistaHabilitado),
      );
  }

  async remove(id: string, tenantId: string, force = false) {
    const viaje = await this.prisma.viaje.findFirst({
      where: { id, tenantId },
      select: {
        id: true,
        liquidacionesViaje: {
          select: {
            liquidacion: {
              select: {
                id: true,
                estado: true,
                cae: true,
                cbteNro: true,
                ptoVenta: true,
                periodoDesde: true,
                periodoHasta: true,
                transportista: { select: { nombre: true } },
              },
            },
          },
        },
      },
    });
    if (!viaje) throw new NotFoundException("Viaje no encontrado");

    const liquidaciones = [
      ...new Map(
        viaje.liquidacionesViaje.map((lv) => [
          lv.liquidacion.id,
          lv.liquidacion,
        ]),
      ).values(),
    ];

    const toImpactoDto = (l: (typeof liquidaciones)[number]) => ({
      id: l.id,
      transportistaNombre: l.transportista.nombre,
      estado: l.estado,
      tieneCae: Boolean(l.cae),
      cbteNro: l.cbteNro,
      ptoVenta: l.ptoVenta,
      periodoDesde: l.periodoDesde,
      periodoHasta: l.periodoHasta,
    });

    const autorizadas = liquidaciones.filter(
      (l) => l.estado === "autorizado" || l.estado === "anulado",
    );
    if (autorizadas.length > 0) {
      throw new ConflictException({
        message:
          "No se puede eliminar el viaje: está incluido en una liquidación ya autorizada o anulada en AFIP.",
        code: "VIAJE_LIQUIDACION_AUTORIZADA",
        liquidaciones: autorizadas.map(toImpactoDto),
      });
    }

    if (liquidaciones.length > 0 && !force) {
      throw new ConflictException({
        message:
          "Este viaje está incluido en liquidaciones que todavía no fueron autorizadas por AFIP. Si continuás, también se van a eliminar.",
        code: "VIAJE_TIENE_LIQUIDACIONES",
        liquidaciones: liquidaciones.map(toImpactoDto),
      });
    }

    return this.prisma.$transaction(async (tx) => {
      for (const liq of liquidaciones) {
        await tx.liquidacionViaje.deleteMany({
          where: { liquidacionId: liq.id, viajeId: id },
        });
        const restantes = await tx.liquidacionViaje.count({
          where: { liquidacionId: liq.id },
        });
        if (restantes === 0) {
          await tx.liquidacion.delete({ where: { id: liq.id } });
        }
      }
      const { count } = await tx.viaje.deleteMany({ where: { id, tenantId } });
      if (count === 0) throw new NotFoundException("Viaje no encontrado");
      return { id };
    });
  }
}
