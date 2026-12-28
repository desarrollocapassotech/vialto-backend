import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PrismaService } from "../../shared/prisma/prisma.service";
import { Prisma } from "@prisma/client";
import { CloudinaryService } from "../../shared/storage/cloudinary.service";
import { CreateFacturaDto } from "./dto/create-factura.dto";
import { UpdateFacturaDto } from "./dto/update-factura.dto";
import { FacturaTramoDto } from "./dto/factura-tramo.dto";
import { CreatePagoDto } from "./dto/create-pago.dto";
import { normalizarObservacionesFactura } from "../../shared/util/factura-observaciones.util";
import {
  type FacturaConcepto,
  ivaConceptosFactura,
  netoConceptosFactura,
  normalizarConceptosFactura,
} from "../../shared/util/factura-conceptos-extra.util";
import {
  FacturasPaginatedQueryDto,
  type FacturasSortField,
} from "./dto/facturas-paginated-query.dto";
import {
  ordenarPorClaves,
  type OrdenDir,
  type ValorOrden,
} from "../../shared/util/orden-listado.util";
import {
  cobroOptsDeFactura,
  computeEstadoFacturaLectura,
  FacturaTramoCobro,
  importeNetoFactura,
  importeOperativoFactura,
  ivaMontoDeTramos,
  roundMoney2,
  viajeReemplazaMontoPorTramos,
} from "./factura-estado-lectura";
import { syncFacturacionEstadoViajes } from "../viajes/viaje-estado-financiero";
import { validarViajeParaFacturar } from "../viajes/viaje-valorizacion.util";
import {
  conceptoAnulacion,
  conceptoCargoFactura,
  estadoCargoFactura,
  importeCargoFactura,
} from "./cargo-factura.util";
import {
  anularCargoFacturaCc,
  quitarCobroCcDeFactura,
  registrarCobroCcDesdeFactura,
} from "./factura-cuenta-corriente";
import { formatNumeroComprobante } from "../liquidaciones-arca/arca.util";
import { attachAnuladoPorNombres } from "../../shared/util/anulado-por-nombre.util";
import { resolverComprobanteManual } from "../../shared/util/comprobante-manual.util";
import {
  esNumeroInterno,
  formatNumeroNcInterna,
  siguienteNumeroInterno,
} from "../../shared/util/numero-interno.util";
import { AnularFacturaDto } from "../liquidaciones-arca/dto/anular-factura.dto";
import {
  generarTxtLibroIva,
  validarRangoLibroIva,
} from "../../shared/util/libro-iva.util";
import { libroIvaVentas } from "./libro-iva-ventas";
import { ClerkVialtoRoleService } from "../../core/auth/clerk-vialto-role.service";
import { resolverModulosFacturacion } from "../../shared/util/tenant-modules.util";

/** Transacciones con varios writes + Neon pueden superar el default de 5s de Prisma. */
const FACTURA_INTERACTIVE_TX = { timeout: 20_000, maxWait: 10_000 } as const;

type ViajeSnap = {
  id: string;
  numero: string;
  numeroIdentificacionPersonalizado: string | null;
  idPropio2: string | null;
  fechaCarga: Date | null;
  origen: string | null;
  destino: string | null;
  observaciones?: string | null;
  etapa?: string;
  facturacionEstado: string;
  monto: number | null;
  monedaMonto: string;
  cantidadFactura: number | null;
  precioUnitarioFactura: number | null;
};

function importeNetoViaje(v: {
  monto: number | null;
  cantidadFactura?: number | null;
  precioUnitarioFactura?: number | null;
}): number {
  if (v.cantidadFactura != null && v.precioUnitarioFactura != null) {
    return Math.round(v.cantidadFactura * v.precioUnitarioFactura * 100) / 100;
  }
  return v.monto ?? 0;
}

type TramoSnap = {
  id: string;
  viajeId: string;
  detalle: string;
  monto: number;
  ivaPct: number;
  orden: number;
};

@Injectable()
export class FacturacionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudinary: CloudinaryService,
    private readonly clerkUsers: ClerkVialtoRoleService,
  ) {}

  private computeImporte(
    viajes: Array<{
      monto: number | null;
      cantidadFactura?: number | null;
      precioUnitarioFactura?: number | null;
    }>,
  ): number {
    return viajes.reduce((sum, v) => sum + importeNetoViaje(v), 0);
  }

  /**
   * Neto = suma de tramos (para viajes con tramo) + viajes sin tramo.
   * IVA persistido solo en por-tramo sin ARCA.
   */
  private montosParaGuardar(
    viajes: Array<{
      id?: string;
      monto: number | null;
      cantidadFactura?: number | null;
      precioUnitarioFactura?: number | null;
    }>,
    tramos: FacturaTramoCobro[],
    facturarPorTramo: boolean,
    ivaPctCabecera: number | null | undefined,
    _tieneArca?: boolean,
    /** Conceptos además de los viajes: su neto va al importe y su IVA (por concepto) al IVA. */
    conceptos: FacturaConcepto[] = [],
  ): { importe: number; ivaMonto: number } {
    const importeViajes = roundMoney2(
      facturarPorTramo && tramos.length > 0
        ? importeNetoFactura(0, viajes, { facturarPorTramo, tramos })
        : this.computeImporte(viajes),
    );
    const importe = roundMoney2(importeViajes + netoConceptosFactura(conceptos));
    const ivaConceptos = ivaConceptosFactura(conceptos);
    if (facturarPorTramo && tramos.length > 0) {
      return {
        importe,
        ivaMonto: roundMoney2(
          ivaMontoDeTramos(importeViajes, tramos, ivaPctCabecera, viajes) + ivaConceptos,
        ),
      };
    }
    const pct = Number(ivaPctCabecera);
    const ivaPct = Number.isFinite(pct) ? pct : 0;
    const ivaViajes = ivaPct > 0 ? roundMoney2((importeViajes * ivaPct) / 100) : 0;
    return {
      importe,
      ivaMonto: roundMoney2(ivaViajes + ivaConceptos),
    };
  }

  private assertTramosValidos(
    viajeIds: string[],
    tramos: FacturaTramoDto[] | undefined,
    facturarPorTramo: boolean,
  ): FacturaTramoDto[] {
    if (!facturarPorTramo) return [];
    if (!tramos || tramos.length < 1) {
      throw new BadRequestException(
        "Para facturar por tramo tenés que cargar al menos un tramo.",
      );
    }
    const allowed = new Set(viajeIds);
    for (const t of tramos) {
      if (!allowed.has(t.viajeId)) {
        throw new BadRequestException(
          "Cada tramo debe pertenecer a un viaje de la factura.",
        );
      }
      if (!t.detalle?.trim()) {
        throw new BadRequestException("El detalle de cada tramo es obligatorio.");
      }
      if (!(t.monto > 0)) {
        throw new BadRequestException("El monto de cada tramo debe ser mayor a 0.");
      }
      if (t.ivaPct == null || t.ivaPct < 0) {
        throw new BadRequestException("El IVA de cada tramo debe ser 0 o mayor.");
      }
    }
    return tramos.map((t) => ({
      viajeId: t.viajeId,
      detalle: t.detalle.trim(),
      monto: t.monto,
      ivaPct: t.ivaPct,
    }));
  }

  private async replaceTramos(
    tx: Prisma.TransactionClient,
    tenantId: string,
    facturaId: string,
    tramos: FacturaTramoDto[],
  ): Promise<void> {
    await tx.facturaTramo.deleteMany({ where: { facturaId, tenantId } });
    if (tramos.length === 0) return;
    await tx.facturaTramo.createMany({
      data: tramos.map((t, i) => ({
        tenantId,
        facturaId,
        viajeId: t.viajeId,
        detalle: t.detalle,
        monto: t.monto,
        ivaPct: t.ivaPct,
        orden: i,
      })),
    });
  }

  /**
   * Al facturar por tramo, cuando un viaje tiene 2 o más tramos cargados (o 1 tramo que supera su monto),
   * la suma de los tramos pisa el monto del viaje. Con 1 solo tramo menor al monto del viaje,
   * la diferencia se toma como "resto" y el monto del viaje no se modifica.
   * Si la factura es para un cliente secundario (`ViajeCliente`), se actualiza su monto;
   * de lo contrario se actualiza `Viaje.monto` (y `ViajeCliente.monto` si existe).
   */
  private async actualizarMontosViajesPorTramos(
    tx: Prisma.TransactionClient,
    tenantId: string,
    tramos: FacturaTramoCobro[],
    clienteId?: string | null,
  ): Promise<void> {
    if (tramos.length === 0) return;
    const tramosPorViaje = new Map<string, FacturaTramoCobro[]>();
    for (const t of tramos) {
      if (t.viajeId) {
        const list = tramosPorViaje.get(t.viajeId);
        if (list) list.push(t);
        else tramosPorViaje.set(t.viajeId, [t]);
      }
    }
    for (const [viajeId, tramosDelViaje] of tramosPorViaje) {
      const suma = roundMoney2(
        tramosDelViaje.reduce((s, t) => s + (t.monto ?? 0), 0),
      );
      const viaje = await tx.viaje.findFirst({
        where: { id: viajeId, tenantId },
        select: { monto: true, clienteId: true },
      });
      if (!viaje) continue;

      if (clienteId && viaje.clienteId !== clienteId) {
        const vc = await tx.viajeCliente.findFirst({
          where: { tenantId, viajeId, clienteId },
          select: { monto: true },
        });
        if (
          vc &&
          viajeReemplazaMontoPorTramos(vc.monto ?? 0, tramosDelViaje) &&
          Math.abs((vc.monto ?? 0) - suma) > 0.005
        ) {
          await tx.viajeCliente.updateMany({
            where: { tenantId, viajeId, clienteId },
            data: { monto: suma },
          });
        }
        continue;
      }

      if (!viajeReemplazaMontoPorTramos(viaje.monto ?? 0, tramosDelViaje)) {
        continue;
      }

      if (Math.abs((viaje.monto ?? 0) - suma) > 0.005) {
        await tx.viaje.update({
          where: { id: viajeId },
          data: { monto: suma },
        });
      }

      if (clienteId) {
        const vc = await tx.viajeCliente.findFirst({
          where: { tenantId, viajeId, clienteId },
          select: { monto: true },
        });
        if (vc && Math.abs((vc.monto ?? 0) - suma) > 0.005) {
          await tx.viajeCliente.updateMany({
            where: { tenantId, viajeId, clienteId },
            data: { monto: suma },
          });
        }
      }
    }
  }

  private async obtenerModulosFacturacion(
    tenantId: string,
  ): Promise<{ tieneFacturacion: boolean; tieneArca: boolean }> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { clerkOrgId: tenantId },
      select: { modules: true },
    });
    return resolverModulosFacturacion(tenant?.modules);
  }

  private async tieneArca(tenantId: string): Promise<boolean> {
    return (await this.obtenerModulosFacturacion(tenantId)).tieneArca;
  }

  private toShape(
    row: {
      id: string;
      tenantId: string;
      numero: string;
      tipo: string;
      clienteId: string | null;
      transportistaId: string | null;
      importe: number;
      moneda: string;
      fechaEmision: Date;
      fechaVencimiento: Date | null;
      estado: string;
      arcaEstado: string | null;
      manual?: boolean;
      ambiente: string | null;
      anuladoPor: string | null;
      diferencia: number | null;
      ivaPct?: number | null;
      ivaMonto?: number | null;
      facturarPorTramo?: boolean;
      conceptos?: unknown;
      createdAt: Date;
      viajes: ViajeSnap[];
      clientesViaje?: Array<{
        viajeId: string;
        origen?: string | null;
        destino?: string | null;
        cantidad?: number | null;
        precioUnitario?: number | null;
        monto?: number | null;
        monedaMonto?: string;
        facturacionEstado?: string;
        viaje?: ViajeSnap | null;
      }>;
      pagos?: { importe: number }[];
      tramos?: TramoSnap[];
    },
    tieneArca: boolean,
    includeViajes = false,
  ) {
    const { viajes, clientesViaje = [], pagos = [], tramos = [], conceptos: conceptosRaw, ...f } = row;
    const viajesCombinados: ViajeSnap[] = [...viajes];
    const vistos = new Set(viajes.map((v) => v.id));
    for (const cv of clientesViaje) {
      if (cv.viaje && !vistos.has(cv.viaje.id)) {
        vistos.add(cv.viaje.id);
        viajesCombinados.push({
          id: cv.viaje.id,
          numero: cv.viaje.numero,
          numeroIdentificacionPersonalizado: cv.viaje.numeroIdentificacionPersonalizado,
          idPropio2: cv.viaje.idPropio2,
          fechaCarga: cv.viaje.fechaCarga,
          origen: cv.origen ?? cv.viaje.origen,
          destino: cv.destino ?? cv.viaje.destino,
          observaciones: cv.viaje.observaciones ?? null,
          facturacionEstado: cv.facturacionEstado ?? cv.viaje.facturacionEstado,
          monto: cv.monto ?? cv.viaje.monto,
          monedaMonto: cv.monedaMonto ?? cv.viaje.monedaMonto,
          cantidadFactura: cv.cantidad ?? cv.viaje.cantidadFactura,
          precioUnitarioFactura: cv.precioUnitario ?? cv.viaje.precioUnitarioFactura,
        });
      }
    }
    const conceptos = normalizarConceptosFactura(conceptosRaw);
    const cobroOpts = cobroOptsDeFactura(
      {
        facturarPorTramo: f.facturarPorTramo,
        ivaPct: f.ivaPct,
        tramos,
        ivaMonto: f.ivaMonto,
        conceptos,
      },
      tieneArca && !f.manual,
    );
    const importe = importeNetoFactura(f.importe, viajesCombinados, cobroOpts);
    const importeACobrar = importeOperativoFactura(f.importe, viajesCombinados, cobroOpts);
    const totalPagado = pagos.reduce((s, p) => s + p.importe, 0);
    const { estado, cobrado, vencida } = computeEstadoFacturaLectura({
      viajes: viajesCombinados,
      fechaVencimiento: f.fechaVencimiento,
      importeGuardado: f.importe,
      pagos,
      arcaEstado: f.arcaEstado,
      tieneArca,
      manual: f.manual,
      facturarPorTramo: cobroOpts.facturarPorTramo,
      tramos,
      ivaPctCabecera: f.ivaPct,
      ivaMontoGuardado: f.ivaMonto,
      conceptos,
    });
    const tramosOrdenados = [...tramos].sort((a, b) => a.orden - b.orden);
    return {
      ...f,
      conceptos,
      manual: f.manual ?? false,
      facturarPorTramo: f.facturarPorTramo ?? false,
      ivaMonto: f.ivaMonto ?? null,
      viajeIds: viajesCombinados.map((v) => v.id),
      viajes: includeViajes
        ? viajesCombinados.map((v) => ({
            id: v.id,
            numero: v.numero,
            numeroIdentificacionPersonalizado: v.numeroIdentificacionPersonalizado,
            idPropio2: v.idPropio2,
            fechaCarga: v.fechaCarga ? v.fechaCarga.toISOString() : null,
            origen: v.origen,
            destino: v.destino,
            observaciones: v.observaciones ?? null,
            monto: v.monto,
            monedaMonto: v.monedaMonto,
            cantidadFactura: v.cantidadFactura,
            precioUnitarioFactura: v.precioUnitarioFactura,
          }))
        : undefined,
      tramos: tramosOrdenados.map((t) => ({
        id: t.id,
        viajeId: t.viajeId,
        detalle: t.detalle,
        monto: t.monto,
        ivaPct: t.ivaPct,
        orden: t.orden,
      })),
      importe,
      importeACobrar,
      saldoPendiente: Math.max(0, roundMoney2(importeACobrar - totalPagado)),
      estado,
      cobrado,
      vencida,
    };
  }

  /** `toShape` + resolución de `anuladoPorNombre` (Clerk userId → nombre legible). */
  private async shapeConNombre(
    row: Parameters<FacturacionService["toShape"]>[0],
    tieneArca: boolean,
    includeViajes = false,
  ) {
    const shaped = this.toShape(row, tieneArca, includeViajes);
    await this.alignViajesCobroPorTramo(row, tieneArca, shaped.cobrado);
    const [withNombre] = await attachAnuladoPorNombres(this.clerkUsers, [
      shaped,
    ]);
    return withNombre;
  }

  private async shapeManyConNombre(
    rows: Parameters<FacturacionService["toShape"]>[0][],
    tieneArca: boolean,
  ) {
    const shaped = rows.map((r) => this.toShape(r, tieneArca));
    await Promise.all(
      rows.map((row, i) =>
        this.alignViajesCobroPorTramo(row, tieneArca, shaped[i].cobrado),
      ),
    );
    return attachAnuladoPorNombres(this.clerkUsers, shaped);
  }

  /** Recalcula viajes de facturas por tramo (sin ARCA o manuales) según pagos vs. total con IVA. */
  private async alignViajesCobroPorTramo(
    row: Parameters<FacturacionService["toShape"]>[0],
    tieneArca: boolean,
    cobrado: boolean,
  ): Promise<void> {
    if ((tieneArca && !row.manual) || !row.facturarPorTramo || (row.tramos?.length ?? 0) === 0) {
      return;
    }
    const allCobrado =
      row.viajes.length > 0 &&
      row.viajes.every((v) => v.facturacionEstado === "cobrado");
    const noneCobrado = row.viajes.every(
      (v) => v.facturacionEstado !== "cobrado",
    );
    if ((cobrado && allCobrado) || (!cobrado && noneCobrado)) return;
    await syncFacturacionEstadoViajes(
      this.prisma,
      row.tenantId,
      row.viajes.map((v) => v.id),
      { cobrado },
    );
  }

  private async assertClienteCtx(tenantId: string, clienteId?: string | null) {
    if (clienteId) {
      const c = await this.prisma.cliente.findFirst({
        where: { id: clienteId, tenantId },
      });
      if (!c) throw new BadRequestException("Cliente inválido");
    }
  }

  private async assertTransportistaCtx(
    tenantId: string,
    transportistaId?: string | null,
  ) {
    if (transportistaId) {
      const t = await this.prisma.transportista.findFirst({
        where: { id: transportistaId, tenantId, tipo: "transportista" },
      });
      if (!t) throw new BadRequestException("Transportista inválido");
    }
  }

  private async assertNumeroFacturaUnico(
    tenantId: string,
    numero: string,
    excludeId?: string,
  ) {
    const existe = await this.prisma.factura.findFirst({
      where: {
        tenantId,
        numero,
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: { id: true },
    });

    if (existe) {
      throw new BadRequestException(
        "No se pudo guardar la factura. El número de comprobante ingresado ya se encuentra registrado.",
      );
    }
  }

  /**
   * Condición Prisma de "tramo disponible para vincular una factura nueva", evaluada contra el
   * FK crudo (`facturaId`) en vez de `facturacionEstado`. `facturacionEstado` (`mapFacturacionEstado`
   * en `viaje-estado-financiero.ts`) queda en "borrador" mientras una factura ARCA no se intentó
   * emitir (`arcaEstado == null`), y "borrador" está en `FACTURACION_ESTADOS_DISPONIBLES` para no
   * bloquear la edición de campos fiscales del viaje (ver `CAMPOS_FISCALES_VIAJE`) — pero usar ese
   * estado acá para decidir si se puede vincular OTRA factura
   * dejaría un agujero real: dos facturas borrador (o una sin ARCA y otra con) podrían apuntar al
   * mismo viaje mientras ninguna llegó a emitirse. Un viaje/tramo está genuinamente disponible
   * solo si no tiene ninguna factura vigente enlazada (`facturaId` null) o si la que tiene fue
   * anulada en ARCA (`factura.arcaEstado === "anulado"` — no hay equivalente para tenants sin ARCA,
   * ahí "liberar" un viaje es `removeFactura`, que ya deja `facturaId` en null).
   */
  private facturaDisponibleWhere() {
    return {
      OR: [{ facturaId: null }, { factura: { arcaEstado: "anulado" } }],
    };
  }

  /**
   * Vincula atómicamente los viajes (y, si aplica, su `ViajeCliente` del cliente indicado) a
   * `facturaId`, usando `updateMany` condicionado por disponibilidad real (`facturaDisponibleWhere()`)
   * en vez de `update` por id: la condición se evalúa y aplica en un solo UPDATE de Postgres, así
   * que dos facturaciones del mismo viaje —secuenciales sin recargar, o disparadas casi al mismo
   * tiempo— no pueden pisarse: la segunda transacción queda bloqueada por el lock de fila hasta
   * que la primera commitea, y al reevaluar el WHERE ya no matchea (el viaje dejó de estar
   * disponible). Si algún viaje no está disponible, tira `ConflictException` y se aborta toda la
   * transacción (no queda la factura a medio vincular).
   */
  private async vincularViajesAFactura(
    tx: Prisma.TransactionClient,
    tenantId: string,
    facturaId: string,
    viajeIds: string[],
    clienteId: string | null | undefined,
  ): Promise<void> {
    if (viajeIds.length === 0) return;

    if (clienteId) {
      const clientesDelViaje = await tx.viajeCliente.findMany({
        where: { tenantId, viajeId: { in: viajeIds }, clienteId },
        select: { id: true, facturaId: true },
      });
      // Los que ya pertenecen a esta misma factura (resave de una factura existente) no
      // necesitan re-validarse ni re-escribirse.
      const pendientes = clientesDelViaje
        .filter((c) => c.facturaId !== facturaId)
        .map((c) => c.id);
      if (pendientes.length > 0) {
        const { count } = await tx.viajeCliente.updateMany({
          where: {
            id: { in: pendientes },
            ...this.facturaDisponibleWhere(),
          },
          data: { facturaId, facturacionEstado: "facturado" },
        });
        if (count !== pendientes.length) {
          throw new ConflictException(
            "Uno o más viajes ya fueron facturados para este cliente. Recargá la página e intentá nuevamente.",
          );
        }
      }
    }

    const viajesInvolucrados = await tx.viaje.findMany({
      where: { id: { in: viajeIds }, tenantId },
      select: { id: true, clienteId: true, facturaId: true },
    });

    // Viaje.facturaId (→ Viaje.facturacionEstado) representa específicamente al cliente
    // principal (Viaje.clienteId), independiente de cada ViajeCliente.facturaId. Solo se
    // actualiza si esta factura es del cliente principal, si no se especificó cliente
    // (retrocompatibilidad sin desglose), o si el viaje ya pertenecía a esta misma factura
    // (resave). Ojo: NO cae acá solo por `v.facturaId` vacío — ver bug real de un viaje
    // multi-cliente facturado al 2do cliente que pisaba al principal como "facturado".
    const idsAFacturar = viajesInvolucrados
      .filter(
        (v) =>
          v.facturaId !== facturaId &&
          (v.clienteId === clienteId || !clienteId),
      )
      .map((v) => v.id);

    if (idsAFacturar.length > 0) {
      const { count } = await tx.viaje.updateMany({
        where: {
          id: { in: idsAFacturar },
          tenantId,
          ...this.facturaDisponibleWhere(),
        },
        data: { facturaId },
      });
      if (count !== idsAFacturar.length) {
        throw new ConflictException(
          "Uno o más viajes ya fueron facturados. Recargá la página e intentá nuevamente.",
        );
      }
    }
  }

  private async resolveViajes(
    tenantId: string,
    viajeIds: string[],
    clienteId?: string,
  ): Promise<ViajeSnap[]> {
    if (viajeIds.length === 0) return [];
    const rows = await this.prisma.viaje.findMany({
      where: { id: { in: viajeIds }, tenantId },
      select: {
        id: true,
        numero: true,
        numeroIdentificacionPersonalizado: true,
        idPropio2: true,
        fechaCarga: true,
        origen: true,
        destino: true,
        etapa: true,
        facturacionEstado: true,
        monto: true,
        monedaMonto: true,
        cantidadFactura: true,
        precioUnitarioFactura: true,
        clienteId: true,
        clientesViaje: {
          select: {
            clienteId: true,
            monto: true,
            monedaMonto: true,
            cantidad: true,
            precioUnitario: true,
          }
        }
      },
    });
    if (rows.length !== viajeIds.length) {
      throw new BadRequestException(
        "Uno o más viajes inválidos para este tenant",
      );
    }
    
    return rows.map(r => {
      // Si el clienteId solicitado pertenece a un cliente secundario del viaje, usamos sus montos.
      if (clienteId && r.clienteId !== clienteId && r.clientesViaje) {
        const vc = r.clientesViaje.find(c => c.clienteId === clienteId);
        if (vc) {
          return {
            id: r.id,
            numero: r.numero,
            numeroIdentificacionPersonalizado: r.numeroIdentificacionPersonalizado,
            idPropio2: r.idPropio2,
            fechaCarga: r.fechaCarga,
            origen: r.origen,
            destino: r.destino,
            etapa: r.etapa,
            facturacionEstado: r.facturacionEstado,
            monto: vc.monto,
            monedaMonto: vc.monedaMonto,
            cantidadFactura: vc.cantidad,
            precioUnitarioFactura: vc.precioUnitario,
          };
        }
      }
      return {
        id: r.id,
        numero: r.numero,
        numeroIdentificacionPersonalizado: r.numeroIdentificacionPersonalizado,
        idPropio2: r.idPropio2,
        fechaCarga: r.fechaCarga,
        origen: r.origen,
        destino: r.destino,
        etapa: r.etapa,
        facturacionEstado: r.facturacionEstado,
        monto: r.monto,
        monedaMonto: r.monedaMonto,
        cantidadFactura: r.cantidadFactura,
        precioUnitarioFactura: r.precioUnitarioFactura,
      };
    });
  }

  private assertMonedaUnica(viajes: { monedaMonto: string }[]): string {
    if (viajes.length === 0) return "ARS";
    const monedas = new Set(viajes.map((v) => v.monedaMonto ?? "ARS"));
    if (monedas.size > 1) {
      throw new BadRequestException(
        "Una factura no puede contener viajes en distintas monedas. Generá una factura por moneda.",
      );
    }
    return [...monedas][0];
  }

  private assertViajesTienenMontoCliente(viajes: ViajeSnap[]): void {
    for (const v of viajes) {
      const error = validarViajeParaFacturar(v);
      if (error) {
        throw new BadRequestException(error);
      }
    }
  }

  private readonly VIAJE_SELECT = {
    id: true,
    numero: true,
    numeroIdentificacionPersonalizado: true,
    idPropio2: true,
    fechaCarga: true,
    origen: true,
    destino: true,
    observaciones: true,
    facturacionEstado: true,
    monto: true,
    monedaMonto: true,
    cantidadFactura: true,
    precioUnitarioFactura: true,
  } as const;
  private readonly PAGO_SELECT = { importe: true } as const;
  private readonly TRAMO_SELECT = {
    id: true,
    viajeId: true,
    detalle: true,
    monto: true,
    ivaPct: true,
    orden: true,
  } as const;
  private readonly FACTURA_INCLUDE = {
    viajes: { select: this.VIAJE_SELECT },
    clientesViaje: {
      select: {
        viajeId: true,
        origen: true,
        destino: true,
        cantidad: true,
        precioUnitario: true,
        monto: true,
        monedaMonto: true,
        facturacionEstado: true,
        viaje: { select: this.VIAJE_SELECT },
      },
    },
    pagos: { select: this.PAGO_SELECT },
    tramos: { select: this.TRAMO_SELECT, orderBy: { orden: "asc" as const } },
  };

  /** Más nueva primero; `createdAt` desempata facturas con la misma fecha de emisión. */
  private readonly FACTURAS_ORDER_BY = [
    { fechaEmision: "desc" as const },
    { createdAt: "desc" as const },
  ];

  async uploadComprobante(
    tenantId: string,
    file: Express.Multer.File,
  ): Promise<{ url: string }> {
    const name = file.originalname.toLowerCase();
    const isPdf = file.mimetype === "application/pdf" || name.endsWith(".pdf");
    const isImage =
      file.mimetype.startsWith("image/") ||
      /\.(jpe?g|png|webp|heic|heif)$/.test(name);
    if (!isPdf && !isImage) {
      throw new BadRequestException(
        "El comprobante debe ser un PDF o una imagen.",
      );
    }
    const url = await this.cloudinary.uploadComprobanteArchivo(
      tenantId,
      file.buffer,
      file.originalname,
      file.mimetype,
    );
    return { url };
  }

  private buildFacturasWhere(
    tenantId: string,
    query: Pick<
      FacturasPaginatedQueryDto,
      | "numero"
      | "q"
      | "tipo"
      | "clienteId"
      | "viajeId"
      | "emisionDesde"
      | "emisionHasta"
      | "vencimientoDesde"
      | "vencimientoHasta"
    >,
  ): Prisma.FacturaWhereInput {
    const where: Prisma.FacturaWhereInput = { tenantId };

    if (query.numero?.trim()) {
      where.numero = { contains: query.numero.trim(), mode: "insensitive" };
    }
    if (query.tipo) where.tipo = query.tipo;
    if (query.clienteId) where.clienteId = query.clienteId;

    // Buscador general (dic 2026): cada palabra tiene que aparecer en el número, el cliente
    // (principal o de un viaje facturado) o un viaje de la factura (número / IDs propios).
    const palabras = (query.q?.trim() ?? "").split(/\s+/).filter(Boolean).slice(0, 5);
    if (palabras.length > 0) {
      where.AND = palabras.map((palabra) => {
        const c = { contains: palabra, mode: "insensitive" as const };
        return {
          OR: [
            { numero: c },
            { cliente: { nombre: c } },
            { clientesViaje: { some: { cliente: { nombre: c } } } },
            {
              viajes: {
                some: {
                  OR: [
                    { numero: c },
                    { numeroIdentificacionPersonalizado: c },
                    { idPropio2: c },
                  ],
                },
              },
            },
          ],
        };
      });
    }

    if (query.emisionDesde || query.emisionHasta) {
      where.fechaEmision = {};
      if (query.emisionDesde) {
        where.fechaEmision.gte = new Date(
          `${query.emisionDesde}T00:00:00.000Z`,
        );
      }
      if (query.emisionHasta) {
        where.fechaEmision.lte = new Date(
          `${query.emisionHasta}T23:59:59.999Z`,
        );
      }
    }

    if (query.vencimientoDesde || query.vencimientoHasta) {
      where.fechaVencimiento = { not: null };
      if (query.vencimientoDesde) {
        where.fechaVencimiento.gte = new Date(
          `${query.vencimientoDesde}T00:00:00.000Z`,
        );
      }
      if (query.vencimientoHasta) {
        where.fechaVencimiento.lte = new Date(
          `${query.vencimientoHasta}T23:59:59.999Z`,
        );
      }
    }

    if (query.viajeId) {
      const vid = query.viajeId;
      where.OR = [
        { viajes: { some: { id: vid } } },
        { clientesViaje: { some: { viajeId: vid } } },
        { tramos: { some: { viajeId: vid } } },
      ];
    }

    return where;
  }

  private paginatedMeta(page: number, pageSize: number, total: number) {
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    return {
      page,
      pageSize,
      total,
      totalPages,
      hasPrev: page > 1,
      hasNext: page < totalPages,
    };
  }

  async listFacturas(tenantId: string, clienteId?: string) {
    const tieneArca = await this.tieneArca(tenantId);
    const rows = await this.prisma.factura.findMany({
      where: { tenantId, ...(clienteId ? { clienteId } : {}) },
      orderBy: this.FACTURAS_ORDER_BY,
      include: this.FACTURA_INCLUDE,
      take: 200,
    });
    return this.shapeManyConNombre(rows, tieneArca);
  }

  async findAllPaginated(tenantId: string, query: FacturasPaginatedQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 10;
    const where = this.buildFacturasWhere(tenantId, query);
    const tieneArca = await this.tieneArca(tenantId);
    const include = this.FACTURA_INCLUDE;

    // Estado/cobro se calculan al leer y el orden por columna compara sin acentos:
    // en esos casos se trae todo lo filtrado y se resuelve en memoria.
    if (query.estado || query.cobro || query.sortBy) {
      const rows = await this.prisma.factura.findMany({
        where,
        orderBy: this.FACTURAS_ORDER_BY,
        include,
      });
      const shaped = await this.shapeManyConNombre(rows, tieneArca);
      const filtrados = shaped.filter((f) => {
        // Sin cobrar: con saldo pendiente y vigente (una anulada ya no se cobra).
        if (query.cobro === "sin_cobrar" && (f.cobrado || f.estado === "anulado")) return false;
        if (query.cobro === "vencida" && !f.vencida) return false;
        if (!query.estado) return true;
        if (query.estado === "cobrado") return f.cobrado;
        if (query.estado === "vencida") return f.vencida;
        return f.estado === query.estado;
      });
      const filtered = query.sortBy
        ? await this.ordenarFacturas(
            tenantId,
            filtrados,
            query.sortBy,
            query.sortDir ?? "asc",
          )
        : filtrados;
      const total = filtered.length;
      return {
        items: filtered.slice((page - 1) * pageSize, page * pageSize),
        meta: this.paginatedMeta(page, pageSize, total),
      };
    }

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.factura.count({ where }),
      this.prisma.factura.findMany({
        where,
        orderBy: this.FACTURAS_ORDER_BY,
        skip: (page - 1) * pageSize,
        take: pageSize,
        include,
      }),
    ]);

    return {
      items: await this.shapeManyConNombre(rows, tieneArca),
      meta: this.paginatedMeta(page, pageSize, total),
    };
  }

  /**
   * Orden por columna de la grilla. Misma lectura que la celda: número, nombre del
   * cliente, fechas, estado en orden del circuito (dentro de cada uno, sin cobrar
   * primero) e importe a cobrar.
   */
  private async ordenarFacturas<
    T extends {
      id: string;
      numero: string | null;
      clienteId: string | null;
      fechaEmision: Date | null;
      fechaVencimiento: Date | null;
      estado: string;
      cobrado: boolean;
      importe: number;
      importeACobrar?: number | null;
    },
  >(tenantId: string, facturas: T[], sortBy: FacturasSortField, sortDir: OrdenDir) {
    const nombres =
      sortBy === "cliente"
        ? new Map(
            (
              await this.prisma.cliente.findMany({
                where: { tenantId },
                select: { id: true, nombre: true },
              })
            ).map((c) => [c.id, c.nombre]),
          )
        : null;
    const ESTADO_ORDEN: Record<string, number> = {
      borrador: 1,
      esperando_afip: 2,
      facturado: 3,
      error_afip: 4,
      anulado: 5,
    };
    return ordenarPorClaves(
      facturas,
      (f): ValorOrden[] => {
        switch (sortBy) {
          case "numero":
            return [f.numero];
          case "cliente":
            return [f.clienteId ? nombres?.get(f.clienteId) : null];
          case "emision":
            return [f.fechaEmision?.getTime()];
          case "vencimiento":
            return [f.fechaVencimiento?.getTime()];
          case "estado":
            return [ESTADO_ORDEN[f.estado] ?? 9, f.cobrado ? 1 : 0];
          case "importe":
            return [f.importeACobrar ?? f.importe];
        }
      },
      sortDir,
    );
  }

  /** Conteos de los filtros rápidos de cobro (mismo criterio que `cobro` del paginado). */
  /** Libro IVA Ventas del rango (Excel para conciliar). Ver `libro-iva-ventas.ts`. */
  libroIvaVentas(tenantId: string, desde?: string, hasta?: string) {
    const rango = validarRangoLibroIva(desde, hasta);
    return libroIvaVentas(this.prisma, tenantId, rango.desde, rango.hasta);
  }

  /** Libro IVA Ventas en los TXT del Libro IVA Digital (cabecera + alícuotas). */
  async libroIvaVentasTxt(tenantId: string, desde?: string, hasta?: string) {
    return generarTxtLibroIva(await this.libroIvaVentas(tenantId, desde, hasta));
  }

  async resumenCobro(tenantId: string) {
    const tieneArca = await this.tieneArca(tenantId);
    const rows = await this.prisma.factura.findMany({
      where: this.buildFacturasWhere(tenantId, {}),
      include: this.FACTURA_INCLUDE,
    });
    const shaped = await this.shapeManyConNombre(rows, tieneArca);
    let sinCobrar = 0;
    let vencidas = 0;
    for (const f of shaped) {
      if (!f.cobrado && f.estado !== "anulado") sinCobrar += 1;
      if (f.vencida) vencidas += 1;
    }
    return { sinCobrar, vencidas };
  }

  async findFactura(id: string, tenantId: string) {
    const row = await this.prisma.factura.findFirst({
      where: { id, tenantId },
      include: this.FACTURA_INCLUDE,
    });
    if (!row) throw new NotFoundException("Factura no encontrada");
    const tieneArca = await this.tieneArca(tenantId);
    return this.shapeConNombre(row, tieneArca, true);
  }

  /**
   * Cuenta corriente (cuentas por cobrar): la cuenta corriente depende solo de facturas
   * y liquidaciones. El movimiento de la venta nace al crear la factura —también un
   * borrador con ARCA— y se actualiza al editarla (importe, número, fechas). Una factura
   * = una fila, por el mismo importe contra el que Facturas mide el cobro. Solo facturas
   * de cliente. Idempotente por `(tenantId, facturaId)`.
   */
  private async upsertCargoFactura(
    tx: Prisma.TransactionClient,
    factura: {
      id: string;
      tenantId: string;
      clienteId: string | null;
      numero: string | null;
      importe: number;
      ivaMonto?: number | null;
      ivaPct?: number | null;
      facturarPorTramo?: boolean;
      tramos?: FacturaTramoCobro[];
      moneda: string;
      fechaEmision: Date;
      fechaVencimiento: Date | null;
      /** Tipo AFIP (1/6/11…) para la letra del concepto; null sin ARCA o antes de emitir. */
      cbteTipo?: number | null;
    },
  ) {
    if (!factura.clienteId) return;
    const tenantId = factura.tenantId;
    const datos = {
      clienteId: factura.clienteId,
      contraparteId: factura.clienteId,
      tipo: "cargo",
      origen: "factura",
      facturaId: factura.id,
      concepto: conceptoCargoFactura(factura.cbteTipo),
      importe: importeCargoFactura(factura),
      moneda: factura.moneda,
      fecha: factura.fechaEmision,
      fechaVencimiento: factura.fechaVencimiento,
      numeroComprobante: factura.numero,
    };

    const cargo = await tx.movimientoCuentaCorriente.findFirst({
      where: { tenantId, facturaId: factura.id, tipo: "cargo" },
    });
    // Ya compensado (factura anulada/eliminada): queda como está, para auditoría.
    if (cargo?.estadoDisponibilidad === "anulado") return;
    if (cargo) {
      await tx.movimientoCuentaCorriente.update({ where: { id: cargo.id }, data: datos });
    } else {
      await tx.movimientoCuentaCorriente.create({ data: { tenantId, ...datos } });
    }
  }

  /** Vista previa del número que asigna "Comprobante interno" (se recalcula al guardar). */
  async siguienteNumeroInterno(tenantId: string): Promise<{ numero: string }> {
    return { numero: await siguienteNumeroInterno(this.prisma, tenantId) };
  }

  async createFactura(tenantId: string, dto: CreateFacturaDto) {
    const { tieneFacturacion, tieneArca } =
      await this.obtenerModulosFacturacion(tenantId);
    if (!tieneFacturacion) {
      throw new ForbiddenException(
        "La empresa no tiene habilitado el módulo de Facturación.",
      );
    }

    // Cliente obligatorio (nov 2026, como en Nueva liquidación el transportista): los viajes se
    // eligen a partir de él y la venta va a su cuenta corriente.
    if (!dto.clienteId?.trim()) {
      throw new BadRequestException("Elegí el cliente de la factura.");
    }
    await this.assertClienteCtx(tenantId, dto.clienteId);
    await this.assertTransportistaCtx(tenantId, dto.transportistaId);
    // Factura hecha por fuera del sistema (empresa con ARCA): no se emite y lleva su
    // número y comprobante, igual que en una empresa sin ARCA.
    // Número interno ("Comprobante interno"): no es un comprobante AFIP, así que con ARCA
    // la factura es manual (no se emite) y no lleva tipo/punto de venta/número por separado.
    const numeroAutomatico = dto.numeroAutomatico === true;
    const numeroInterno = numeroAutomatico || esNumeroInterno(dto.numero);
    const manual = tieneArca && (dto.manual === true || numeroInterno);
    const conArca = tieneArca && !manual;

    // Tenants con ARCA: el número NO se carga a mano — lo asigna AFIP al emitir
    // (cbteTipo/ptoVenta/cbteNro → `numero`), así que se ignora lo que venga.
    // Además, un número cargado en una factura sin emitir la haría contar como
    // comprobante manual ("facturado") en `mapFacturacionEstado`.
    // Tenants sin ARCA: comprobante externo, obligatorio (oct 2026; antes se podía
    // cargar después). Es lo que identifica la venta en Cuenta corriente.
    // Normalizamos acá (no solo confiar en el frontend) para que un string
    // vacío/solo-espacios nunca llegue a guardarse como numero="" — eso
    // rompería la unicidad real (NULL sí admite múltiples filas, "" no).
    // Factura manual: tipo + punto de venta + número por separado (Libro IVA), y `numero` se
    // arma con ellos.
    const cbteManual =
      manual && !numeroInterno
        ? resolverComprobanteManual({
            cbteTipo: dto.manualCbteTipo,
            ptoVenta: dto.manualPtoVenta,
            cbteNro: dto.manualCbteNro,
            numero: dto.numero,
          })
        : null;
    const numero = conArca
      ? null
      : numeroAutomatico
        ? await siguienteNumeroInterno(this.prisma, tenantId)
        : cbteManual?.numero ?? (dto.numero?.trim() || null);
    if (!conArca && !numero) {
      throw new BadRequestException('Ingresá el número de comprobante de la factura.');
    }
    if (numero) {
      // Validación previa para atrapar el 99% de los casos antes de abrir transacción
      await this.assertNumeroFacturaUnico(tenantId, numero);
    }

    const viajeIds = dto.viajeIds ?? [];
    const viajes = await this.resolveViajes(tenantId, viajeIds, dto.clienteId);
    this.assertViajesTienenMontoCliente(viajes);
    const moneda = this.assertMonedaUnica(viajes);
    const facturarPorTramo = dto.facturarPorTramo === true;
    const tramosValidos = this.assertTramosValidos(
      viajeIds,
      dto.tramos,
      facturarPorTramo,
    );
    const ivaPct = dto.ivaPct ?? 21;
    const conceptos = normalizarConceptosFactura(dto.conceptos);
    const { importe, ivaMonto } = this.montosParaGuardar(
      viajes,
      tramosValidos,
      facturarPorTramo,
      ivaPct,
      tieneArca,
      conceptos,
    );

    try {
      // Retornamos el resultado de la transacción esperando su resolución con 'await'
      return await this.prisma.$transaction(async (tx) => {
        const factura = await tx.factura.create({
          data: {
            tenantId,
            numero,
            tipo: dto.tipo,
            clienteId: dto.clienteId ?? null,
            transportistaId: dto.transportistaId ?? null,
            importe,
            ivaMonto,
            moneda,
            fechaEmision: new Date(dto.fechaEmision),
            fechaVencimiento: dto.fechaVencimiento
              ? new Date(dto.fechaVencimiento)
              : null,
            estado: "pendiente",
            diferencia: dto.diferencia ?? null,
            ivaPct,
            facturarPorTramo,
            comprobanteUrl: dto.comprobanteUrl ?? null,
            observaciones: normalizarObservacionesFactura(dto.observaciones),
            conceptos,
            manual,
            manualCbteTipo: cbteManual?.cbteTipo ?? null,
            manualPtoVenta: cbteManual?.ptoVenta ?? null,
            manualCbteNro: cbteManual?.cbteNro ?? null,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any,
        });

        if (viajeIds.length > 0) {
          await this.vincularViajesAFactura(
            tx,
            tenantId,
            factura.id,
            viajeIds,
            dto.clienteId,
          );
          await syncFacturacionEstadoViajes(tx, tenantId, viajeIds);
        }

        if (facturarPorTramo) {
          await this.replaceTramos(tx, tenantId, factura.id, tramosValidos);
          await this.actualizarMontosViajesPorTramos(
            tx,
            tenantId,
            tramosValidos,
            dto.clienteId,
          );
        }

        // Después de vincular los viajes: el movimiento del viaje se transforma en el de la factura.
        await this.upsertCargoFactura(tx, {
          ...factura,
          tramos: tramosValidos,
        });

        const updated = await tx.factura.findFirst({
          where: { id: factura.id },
          include: this.FACTURA_INCLUDE,
        });

        return this.toShape(updated!, tieneArca);
      }, FACTURA_INTERACTIVE_TX);
    } catch (error) {
      // Capturamos el error P2002 de Prisma (Unique constraint failed)
      // para evitar el Error 500 en caso de una condición de carrera
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new BadRequestException(
          "No se pudo guardar la factura. El número de comprobante ingresado ya se encuentra registrado.",
        );
      }

      // Si es otro tipo de error (ej. base de datos caída), dejamos que suba el 500
      throw error;
    }
  }

  /**
   * Edición desde Facturas (PATCH /facturas/:id, tenant y plataforma): con ARCA solo se edita
   * un borrador (`arcaEstado == null`). Una factura que ya entró al circuito de emisión
   * (autorizada, esperando CAE, con error o anulada) se corrige anulándola y volviéndola a
   * emitir. Sin ARCA no hay estados de emisión y se sigue pudiendo editar.
   *
   * No va dentro de `updateFactura` a propósito: Cuenta corriente usa ese método para editar
   * el número/vencimiento de una factura, también con ARCA.
   */
  async assertFacturaEditable(id: string, tenantId: string): Promise<void> {
    const factura = await this.prisma.factura.findFirst({
      where: { id, tenantId },
      select: { arcaEstado: true },
    });
    if (!factura) throw new NotFoundException("Factura no encontrada");
    if (factura.arcaEstado === "anulado") {
      throw new BadRequestException("No se puede editar una factura anulada.");
    }
    if (factura.arcaEstado != null && (await this.tieneArca(tenantId))) {
      throw new BadRequestException(
        "Solo se puede editar una factura en borrador. Una factura emitida en ARCA se corrige anulándola y volviéndola a emitir.",
      );
    }
  }

  async updateFactura(id: string, tenantId: string, dto: UpdateFacturaDto) {
    const existing = await this.prisma.factura.findFirst({
      where: { id, tenantId },
      select: {
        facturarPorTramo: true,
        clienteId: true,
        ivaPct: true,
        manual: true,
        arcaEstado: true,
        numero: true,
        conceptos: true,
      },
    });
    if (!existing) throw new NotFoundException("Factura no encontrada");

    // "Adjuntar comprobante" (grilla / detalle): solo cambia el archivo. No pasa por el
    // recálculo de importe, tramos ni cuenta corriente de la edición completa.
    const soloComprobante =
      dto.comprobanteUrl !== undefined &&
      Object.entries(dto).every(
        ([k, v]) => k === "comprobanteUrl" || v === undefined,
      );
    if (soloComprobante) {
      await this.prisma.factura.updateMany({
        where: { id, tenantId },
        data: { comprobanteUrl: dto.comprobanteUrl || null },
      });
      const actualizada = await this.prisma.factura.findFirst({
        where: { id, tenantId },
        include: this.FACTURA_INCLUDE,
      });
      return this.toShape(actualizada!, await this.tieneArca(tenantId));
    }

    await this.assertClienteCtx(tenantId, dto.clienteId);
    await this.assertTransportistaCtx(tenantId, dto.transportistaId);

    const tieneArca = await this.tieneArca(tenantId);
    // Un borrador con ARCA se puede pasar a factura hecha por fuera del sistema (manual).
    const pasaAManual =
      tieneArca && dto.manual === true && !existing.manual && existing.arcaEstado == null;
    const conArca = tieneArca && !existing.manual && !pasaAManual;
    // Tenants con ARCA: el número lo asigna AFIP al emitir, nunca se edita a mano
    // (mismo criterio que `createFactura`). Una factura manual sí lleva número.
    // Factura manual con ARCA: tipo + punto de venta + número obligatorios (Libro IVA) y
    // `numero` se arma con ellos. Si solo llega el texto (Cuenta corriente), se interpreta.
    const tocaComprobante =
      dto.numero !== undefined ||
      dto.manualCbteTipo !== undefined ||
      dto.manualPtoVenta !== undefined ||
      dto.manualCbteNro !== undefined;
    // Número interno (`INT-…`): no es un comprobante AFIP, se conserva como texto.
    const numeroInterno =
      esNumeroInterno(dto.numero ?? existing.numero) &&
      dto.manualCbteTipo == null &&
      dto.manualPtoVenta == null &&
      dto.manualCbteNro == null;
    const cbteManual =
      tieneArca &&
      !numeroInterno &&
      (existing.manual || pasaAManual) &&
      (tocaComprobante || pasaAManual)
        ? resolverComprobanteManual({
            cbteTipo: dto.manualCbteTipo,
            ptoVenta: dto.manualPtoVenta,
            cbteNro: dto.manualCbteNro,
            numero: dto.numero ?? existing.numero,
          })
        : null;
    const numeroDto = conArca ? undefined : cbteManual?.numero ?? dto.numero;
    if (numeroDto) {
      await this.assertNumeroFacturaUnico(tenantId, numeroDto, id);
    }

    let monedaNueva: string | undefined;
    if (dto.viajeIds !== undefined && dto.viajeIds.length > 0) {
      const viajesNuevosSnap = await this.resolveViajes(
        tenantId,
        dto.viajeIds,
        dto.clienteId ?? existing.clienteId ?? undefined,
      );
      this.assertViajesTienenMontoCliente(viajesNuevosSnap);
      monedaNueva = this.assertMonedaUnica(viajesNuevosSnap);
    }

    return this.prisma.$transaction(async (tx) => {
      const facturarPorTramo =
        dto.facturarPorTramo !== undefined
          ? dto.facturarPorTramo === true
          : existing.facturarPorTramo;

      // Actualizar campos de la factura
      await tx.factura.update({
        where: { id },
        data: {
          ...(numeroDto !== undefined
            ? { numero: numeroDto.trim() || null }
            : {}),
          ...(dto.tipo !== undefined ? { tipo: dto.tipo } : {}),
          ...(dto.clienteId !== undefined
            ? { clienteId: dto.clienteId || null }
            : {}),
          ...(dto.transportistaId !== undefined
            ? { transportistaId: dto.transportistaId || null }
            : {}),
          ...(dto.diferencia !== undefined
            ? { diferencia: dto.diferencia }
            : {}),
          ...(dto.fechaEmision !== undefined
            ? { fechaEmision: new Date(dto.fechaEmision) }
            : {}),
          ...(dto.fechaVencimiento !== undefined
            ? {
                fechaVencimiento: dto.fechaVencimiento
                  ? new Date(dto.fechaVencimiento)
                  : null,
              }
            : {}),
          ...(dto.ivaPct !== undefined ? { ivaPct: dto.ivaPct } : {}),
          ...(dto.comprobanteUrl !== undefined
            ? { comprobanteUrl: dto.comprobanteUrl || null }
            : {}),
          ...(dto.facturarPorTramo !== undefined
            ? { facturarPorTramo }
            : {}),
          ...(dto.observaciones !== undefined
            ? { observaciones: normalizarObservacionesFactura(dto.observaciones) }
            : {}),
          ...(dto.conceptos !== undefined
            ? { conceptos: normalizarConceptosFactura(dto.conceptos) }
            : {}),
          ...(pasaAManual ? { manual: true } : {}),
          ...(cbteManual
            ? {
                manualCbteTipo: cbteManual.cbteTipo,
                manualPtoVenta: cbteManual.ptoVenta,
                manualCbteNro: cbteManual.cbteNro,
              }
            : {}),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
      });

      // Revinculación de viajes si se indica
      if (dto.viajeIds !== undefined) {
        const newIds = dto.viajeIds;

        // Obtener IDs de viajes que se van a desvincular
        const desvinculados = await tx.viaje.findMany({
          where: { facturaId: id, tenantId, id: { notIn: newIds } },
          select: { id: true },
        });
        const idsDesvinculados = desvinculados.map((v) => v.id);

        if (idsDesvinculados.length > 0) {
          await tx.viaje.updateMany({
            where: { id: { in: idsDesvinculados }, tenantId },
            data: { facturaId: null },
          });
          await tx.viajeCliente.updateMany({
            where: { viajeId: { in: idsDesvinculados }, tenantId, facturaId: id },
            data: { facturaId: null, facturacionEstado: "sin_facturar" },
          });
          await syncFacturacionEstadoViajes(tx, tenantId, idsDesvinculados);
        }

        if (newIds.length > 0) {
          const targetClienteId = dto.clienteId ?? existing.clienteId ?? undefined;
          await this.vincularViajesAFactura(
            tx,
            tenantId,
            id,
            newIds,
            targetClienteId,
          );
          await syncFacturacionEstadoViajes(tx, tenantId, newIds);
        }
      }

      const viajeIdsActualesRows = await tx.viaje.findMany({
        where: { facturaId: id, tenantId },
        select: { id: true },
      });
      const viajeIdsActuales = viajeIdsActualesRows.map((v) => v.id);
      // Al pasar a manual, sus viajes dejan de estar en "borrador" y pasan a facturados.
      if (pasaAManual && dto.viajeIds === undefined) {
        await syncFacturacionEstadoViajes(tx, tenantId, viajeIdsActuales);
      }

      const viajes = await this.resolveViajes(tenantId, viajeIdsActuales, dto.clienteId ?? existing.clienteId ?? undefined);

      let tramosForImporte: FacturaTramoCobro[] = [];
      if (facturarPorTramo) {
        const turningOn =
          dto.facturarPorTramo === true && !existing.facturarPorTramo;
        if (dto.tramos !== undefined || turningOn) {
          const validados = this.assertTramosValidos(
            viajeIdsActuales,
            dto.tramos,
            true,
          );
          await this.replaceTramos(tx, tenantId, id, validados);
          tramosForImporte = validados;
        } else {
          // Mode already on; prune orphans if viajeIds changed
          const existentes = await tx.facturaTramo.findMany({
            where: { facturaId: id, tenantId },
            select: {
              viajeId: true,
              detalle: true,
              monto: true,
              ivaPct: true,
            },
            orderBy: { orden: "asc" },
          });
          const allowed = new Set(viajeIdsActuales);
          const filtrados = existentes.filter((t) => allowed.has(t.viajeId));
          if (filtrados.length !== existentes.length) {
            if (filtrados.length < 1) {
              throw new BadRequestException(
                "Para facturar por tramo tenés que cargar al menos un tramo.",
              );
            }
            await this.replaceTramos(tx, tenantId, id, filtrados);
          }
          tramosForImporte = filtrados;
        }
        await this.actualizarMontosViajesPorTramos(
          tx,
          tenantId,
          tramosForImporte,
          dto.clienteId ?? existing.clienteId,
        );
      } else {
        await this.replaceTramos(tx, tenantId, id, []);
      }

      const { importe, ivaMonto } = this.montosParaGuardar(
        viajes,
        tramosForImporte,
        facturarPorTramo,
        dto.ivaPct !== undefined ? dto.ivaPct : existing.ivaPct,
        tieneArca,
        normalizarConceptosFactura(
          dto.conceptos !== undefined ? dto.conceptos : existing.conceptos,
        ),
      );

      const updated = await tx.factura.update({
        where: { id },
        data: {
          importe,
          ivaMonto,
          ...(monedaNueva !== undefined ? { moneda: monedaNueva } : {}),
        },
        include: this.FACTURA_INCLUDE,
      });
      if (updated.clienteId) {
        await this.upsertCargoFactura(tx, updated);
        // El upsert deja el cargo en "pendiente": sin esto, editar una factura ya
        // cobrada la volvía a mostrar como deuda en Cuenta Corriente.
        const { cobrado } = computeEstadoFacturaLectura({
          viajes: updated.viajes,
          fechaVencimiento: updated.fechaVencimiento,
          importeGuardado: updated.importe,
          pagos: updated.pagos,
          arcaEstado: updated.arcaEstado,
          tieneArca,
          manual: updated.manual,
          facturarPorTramo: updated.facturarPorTramo,
          tramos: updated.tramos,
          ivaPctCabecera: updated.ivaPct,
          ivaMontoGuardado: updated.ivaMonto,
          conceptos: updated.conceptos,
        });
        await this.actualizarEstadoCargoFactura(tx, tenantId, updated, cobrado);
      } else {
        // Sin cliente la factura deja de ser una venta: se compensa su movimiento.
        await anularCargoFacturaCc(tx, tenantId, id, {
          concepto: conceptoAnulacion(),
        });
      }
      return this.toShape(updated, tieneArca);
    }, FACTURA_INTERACTIVE_TX);
  }

  async removeFactura(id: string, tenantId: string) {
    const factura = await this.prisma.factura.findFirst({
      where: { id, tenantId },
      select: { id: true, tipo: true, arcaEstado: true },
    });
    if (!factura) throw new NotFoundException("Factura no encontrada");
    if (factura.arcaEstado === "anulado") {
      throw new BadRequestException("No se puede eliminar una factura anulada.");
    }
    if (factura.tipo === "cliente" && !(await this.tieneArca(tenantId))) {
      throw new BadRequestException(
        "Los comprobantes emitidos se anulan con nota de crédito en lugar de eliminarse.",
      );
    }

    const viajesAfectados = await this.prisma.viaje.findMany({
      where: { facturaId: id, tenantId },
      select: { id: true },
    });
    const viajesClientesAfectados = await this.prisma.viajeCliente.findMany({
      where: { facturaId: id, tenantId },
      select: { viajeId: true },
    });
    
    const viajeIds = Array.from(new Set([
      ...viajesAfectados.map((v) => v.id),
      ...viajesClientesAfectados.map((vc) => vc.viajeId),
    ]));

    return this.prisma.$transaction(async (tx) => {
      await tx.viaje.updateMany({
        where: { facturaId: id, tenantId },
        data: { facturaId: null },
      });
      await tx.viajeCliente.updateMany({
        where: { facturaId: id, tenantId },
        data: { facturaId: null },
      });
      await syncFacturacionEstadoViajes(tx, tenantId, viajeIds);
      // VTO-431: eliminar la factura (borrador con ARCA, o anulación interna sin ARCA)
      // compensa su movimiento con un crédito en el Haber, que sobrevive al borrado
      // (`facturaId` pasa a null).
      await anularCargoFacturaCc(tx, tenantId, id, {
        concepto: conceptoAnulacion(),
      });
      return tx.factura.delete({ where: { id } });
    }, FACTURA_INTERACTIVE_TX);
  }

  /**
   * Anula una factura emitida en una empresa sin integración ARCA generando una Nota de
   * Crédito interna correlativa (`NC-000001`), liberando los viajes vinculados y
   * compensando el movimiento en Cuenta corriente.
   */
  async anularFacturaSinArca(
    tenantId: string,
    id: string,
    userId: string,
    dto: AnularFacturaDto,
  ) {
    if (await this.tieneArca(tenantId)) {
      throw new BadRequestException(
        "Las empresas con ARCA deben anular comprobantes desde la integración con ARCA.",
      );
    }
    const motivo = dto.motivo?.trim();
    if (!motivo) {
      throw new BadRequestException("El motivo de anulación es obligatorio.");
    }

    await this.prisma.$transaction(async (tx) => {
      const factura = await tx.factura.findFirst({
        where: { id, tenantId },
        select: {
          id: true,
          tipo: true,
          arcaEstado: true,
          viajes: { select: { id: true } },
          clientesViaje: { select: { viajeId: true } },
        },
      });
      if (!factura) throw new NotFoundException("Factura no encontrada");
      if (factura.tipo !== "cliente") {
        throw new BadRequestException("Solo se pueden anular facturas de tipo cliente.");
      }
      if (factura.arcaEstado === "anulado") {
        throw new BadRequestException("Esta factura ya está anulada.");
      }

      const agg = await tx.factura.aggregate({
        where: {
          tenantId,
          anulacionCae: null,
          anulacionCbteNro: { not: null },
        },
        _max: { anulacionCbteNro: true },
      });
      const ncNro = (agg._max.anulacionCbteNro ?? 0) + 1;
      const anuladoAt = new Date();

      await tx.factura.update({
        where: { id },
        data: {
          arcaEstado: "anulado",
          arcaError: null,
          anulacionCbteTipo: null,
          anulacionCbteNro: ncNro,
          anulacionPtoVenta: null,
          anulacionCae: null,
          anulacionCaeFechaVto: null,
          anulacionFecha: anuladoAt,
          motivoAnulacion: motivo,
          anuladoPor: userId,
          anuladoAt,
        },
      });

      const viajeIdsToSync = Array.from(
        new Set([
          ...factura.viajes.map((v) => v.id),
          ...(factura.clientesViaje?.map((vc) => vc.viajeId) ?? []),
        ]),
      );
      await syncFacturacionEstadoViajes(tx, tenantId, viajeIdsToSync, {
        facturaId: id,
      });

      await anularCargoFacturaCc(tx, tenantId, id, {
        concepto: "Anulación (Nota de Crédito)",
        numeroComprobante: formatNumeroNcInterna(ncNro),
      });
    }, FACTURA_INTERACTIVE_TX);

    return this.findFactura(id, tenantId);
  }

  listPagos(tenantId: string, facturaId?: string) {
    return this.prisma.pago.findMany({
      where: { tenantId, ...(facturaId ? { facturaId } : {}) },
      orderBy: { fecha: "desc" },
      take: 200,
    });
  }

  async createPago(tenantId: string, dto: CreatePagoDto) {
    await this.findFactura(dto.facturaId, tenantId);
    return this.prisma.$transaction(async (tx) => {
      const pago = await tx.pago.create({
        data: {
          tenantId,
          facturaId: dto.facturaId,
          importe: dto.importe,
          fecha: new Date(dto.fecha),
          formaPago: dto.formaPago ?? null,
        },
      });
      await registrarCobroCcDesdeFactura(tx, tenantId, pago);
      await this.syncViajesEstadoTrasPago(dto.facturaId, tenantId, tx);
      return pago;
    }, FACTURA_INTERACTIVE_TX);
  }

  /**
   * Registra un pago por el saldo pendiente de la factura (importe operativo menos
   * lo ya cobrado) con fecha de hoy, y deja que `syncViajesEstadoTrasPago` pase
   * automáticamente todos los viajes vinculados a `facturacionEstado: "cobrado"`.
   * Si ya no queda saldo, no crea un pago duplicado — devuelve `yaCobrada: true`.
   */
  async marcarComoCobrada(tenantId: string, id: string) {
    const factura = await this.prisma.factura.findFirst({
      where: { id, tenantId },
      include: this.FACTURA_INCLUDE,
    });
    if (!factura) throw new NotFoundException("Factura no encontrada");

    // Switch por empresa (superadmin): Tenant.marcarCobradaHabilitada.
    const tenant = await this.prisma.tenant.findUnique({
      where: { clerkOrgId: tenantId },
      select: { marcarCobradaHabilitada: true },
    });
    if (!tenant?.marcarCobradaHabilitada) {
      throw new BadRequestException(
        "La acción \"Marcar como cobrada\" no está habilitada para esta empresa.",
      );
    }

    const tieneArca = await this.tieneArca(tenantId);

    // Una factura con error de AFIP no es un comprobante válido: hay que reintentar
    // la emisión antes de poder cobrarla.
    if (tieneArca && factura.arcaEstado === "error") {
      throw new BadRequestException(
        "No se puede marcar como cobrada una factura con error de AFIP. Reintentá la emisión primero.",
      );
    }

    const importeOperativo = importeOperativoFactura(
      factura.importe,
      factura.viajes,
      cobroOptsDeFactura(factura, tieneArca),
    );
    const totalPagado = factura.pagos.reduce((s, p) => s + p.importe, 0);
    const saldo = roundMoney2(importeOperativo - totalPagado);

    if (saldo <= 0.005) {
      return { yaCobrada: true, factura: await this.shapeConNombre(factura, tieneArca) };
    }

    await this.prisma.$transaction(async (tx) => {
      const pago = await tx.pago.create({
        data: {
          tenantId,
          facturaId: id,
          importe: saldo,
          fecha: new Date(),
          formaPago: null,
        },
      });
      await registrarCobroCcDesdeFactura(tx, tenantId, pago);
      await this.syncViajesEstadoTrasPago(id, tenantId, tx);
    }, FACTURA_INTERACTIVE_TX);

    const updated = await this.prisma.factura.findFirst({
      where: { id, tenantId },
      include: this.FACTURA_INCLUDE,
    });
    return { yaCobrada: false, factura: await this.shapeConNombre(updated!, tieneArca) };
  }

  async removePago(id: string, tenantId: string) {
    const row = await this.prisma.pago.findFirst({ where: { id, tenantId } });
    if (!row) throw new NotFoundException("Pago no encontrado");
    await this.prisma.$transaction(async (tx) => {
      await quitarCobroCcDeFactura(tx, tenantId, row);
      await tx.pago.delete({ where: { id } });
      await this.syncViajesEstadoTrasPago(row.facturaId, tenantId, tx, { soloPagos: true });
    }, FACTURA_INTERACTIVE_TX);
    return row;
  }

  /**
   * Espejo del cobro en Facturación cuando se imputa un pago a un cargo de Cuenta
   * Corriente vinculado a una factura real (`facturaId`). Mantiene unificados ambos
   * módulos: reutiliza exactamente la misma lógica de `marcarComoCobrada` (crea un
   * `Pago` y resincroniza `Factura`/`Viaje.facturacionEstado`), así que la factura
   * queda igual de "cobrada" que si el pago se hubiera cargado desde Facturas.
   * Acepta un `tx` opcional para participar de la transacción de Cuenta Corriente
   * que la llama (ver `CuentaCorrienteService.crearImputacion`).
   */
  async registrarPagoDesdeCuentaCorriente(
    tenantId: string,
    facturaId: string,
    importe: number,
    fecha: Date,
    formaPago?: string | null,
    client: PrismaService | Prisma.TransactionClient = this.prisma,
  ) {
    const factura = await client.factura.findFirst({ where: { id: facturaId, tenantId } });
    if (!factura) return null;
    const pago = await client.pago.create({
      data: { tenantId, facturaId, importe, fecha, formaPago: formaPago ?? null },
    });
    await this.syncViajesEstadoTrasPago(facturaId, tenantId, client);
    return pago;
  }

  /** Contraparte de `registrarPagoDesdeCuentaCorriente`, para cuando se deshace una imputación en Cuenta Corriente. */
  async eliminarPagoDesdeCuentaCorriente(
    tenantId: string,
    pagoId: string,
    client: PrismaService | Prisma.TransactionClient = this.prisma,
  ) {
    const row = await client.pago.findFirst({ where: { id: pagoId, tenantId } });
    if (!row) return;
    await client.pago.delete({ where: { id: pagoId } });
    await this.syncViajesEstadoTrasPago(row.facturaId, tenantId, client, { soloPagos: true });
  }

  /**
   * Backfill histórico: recorre las facturas de cliente ya emitidas (antes de que
   * existiera esta integración) y les genera/actualiza el cargo de cuenta corriente
   * correspondiente, con su `estadoDisponibilidad` ya calculado desde los `Pago`
   * reales que tenga cada una. Idempotente (mismo `upsert` de siempre). Usado por
   * `scripts/backfill-cuenta-corriente.ts`, no se expone por HTTP.
   */
  async backfillCuentaCorriente(opts: { tenantId?: string; dryRun: boolean }) {
    const resultados: string[] = [];
    const facturas = await this.prisma.factura.findMany({
      where: {
        clienteId: { not: null },
        ...(opts.tenantId ? { tenantId: opts.tenantId } : {}),
      },
      include: this.FACTURA_INCLUDE,
    });

    for (const factura of facturas) {
      try {
        const existe = await this.prisma.movimientoCuentaCorriente.findFirst({
          where: { tenantId: factura.tenantId, facturaId: factura.id },
        });
        const totalPagado = factura.pagos.reduce((s, p) => s + p.importe, 0);
        const anulada = factura.arcaEstado === "anulado";
        resultados.push(
          `[factura] ${factura.tenantId} ${factura.numero ?? factura.id} → ${existe ? "update" : "CREATE"} ` +
            `$${factura.importe} (pagado: $${totalPagado})${anulada ? " + crédito por anulación" : ""}`,
        );
        if (!opts.dryRun) {
          await this.prisma.$transaction(async (tx) => {
            await this.upsertCargoFactura(tx, factura);
            // Anulada con ARCA antes de este circuito: el par completo, la venta y su
            // crédito con el número de la nota de crédito (idempotente).
            if (anulada) {
              await anularCargoFacturaCc(tx, factura.tenantId, factura.id, {
                concepto: conceptoAnulacion(factura.anulacionCbteTipo),
                numeroComprobante:
                  factura.anulacionCbteNro != null
                    ? formatNumeroComprobante(factura.anulacionPtoVenta ?? 0, factura.anulacionCbteNro)
                    : null,
              });
            }
          });
          if (!anulada) await this.syncViajesEstadoTrasPago(factura.id, factura.tenantId);
        }
      } catch (e) {
        resultados.push(
          `[factura] ${factura.tenantId} ${factura.numero ?? factura.id} → ⚠️ SKIP (${e instanceof Error ? e.message : String(e)})`,
        );
      }
    }

    return resultados;
  }

  /**
   * Alinea estado de viajes vinculados con cobro total o parcial de la factura.
   * `soloPagos` (al borrar un pago): el cobro sale solo de los `Pago` que quedan. Sin
   * eso, `computeEstadoFacturaLectura` también da por cobrada la factura si todos sus
   * viajes ya están en `cobrado` (datos históricos sin `Pago`) — pero ese estado lo
   * escribió este mismo sync al cobrarla, así que la factura nunca volvía a pendiente.
   */
  private async syncViajesEstadoTrasPago(
    facturaId: string,
    tenantId: string,
    client: PrismaService | Prisma.TransactionClient = this.prisma,
    opts: { soloPagos?: boolean } = {},
  ): Promise<void> {
    const factura = await client.factura.findFirst({
      where: { id: facturaId, tenantId },
      include: this.FACTURA_INCLUDE,
    });
    if (!factura) return;

    const tieneArca = await this.tieneArca(tenantId);
    const { cobrado } = computeEstadoFacturaLectura({
      viajes: opts.soloPagos
        ? factura.viajes.map((v) => ({ ...v, facturacionEstado: "facturado" }))
        : factura.viajes,
      fechaVencimiento: factura.fechaVencimiento,
      importeGuardado: factura.importe,
      pagos: factura.pagos,
      arcaEstado: factura.arcaEstado,
      tieneArca,
      manual: factura.manual,
      facturarPorTramo: factura.facturarPorTramo,
      tramos: factura.tramos,
      ivaPctCabecera: factura.ivaPct,
      ivaMontoGuardado: factura.ivaMonto,
      conceptos: factura.conceptos,
    });

    const viajeIds = Array.from(new Set([
      ...factura.viajes.map((v) => v.id),
      ...factura.clientesViaje.map((vc) => vc.viajeId),
    ]));

    await syncFacturacionEstadoViajes(
      client,
      tenantId,
      viajeIds,
      { cobrado, facturaId },
    );

    // Mantiene el cargo de Cuenta Corriente (si existe) alineado con TODOS los pagos
    // de la factura, no solo los que llegaron vía CC — cubre tanto el pago hecho
    // directamente en Facturas (createPago/marcarComoCobrada, sin pasar por CC) como
    // el caso de un tenant que todavía no tiene el módulo Cuenta Corriente
    // contratado: el cargo se sigue generando y actualizando en segundo plano
    // (RequireModule lo oculta de la API), así que el día que contrate el módulo ve
    // el estado real sin ninguna migración — el saldo pagado siempre se recalculó
    // en vivo desde acá, nunca dependió de que existiera Cuenta Corriente.
    await this.actualizarEstadoCargoFactura(client, tenantId, factura, cobrado);
  }

  /**
   * Alinea el cargo de CC con el cobro que muestra Facturas (`computeEstadoFacturaLectura`):
   * cuenta también la factura cobrada por sus viajes sin `Pago` registrado (datos
   * históricos) y el IVA de las facturas por tramo. No toca un cargo ya anulado.
   */
  private async actualizarEstadoCargoFactura(
    client: PrismaService | Prisma.TransactionClient,
    tenantId: string,
    factura: { id: string; pagos: { importe: number }[] },
    cobrado: boolean,
  ): Promise<void> {
    const totalPagado = factura.pagos.reduce((s, p) => s + p.importe, 0);
    await client.movimientoCuentaCorriente.updateMany({
      where: { tenantId, facturaId: factura.id, tipo: 'cargo', estadoDisponibilidad: { not: 'anulado' } },
      data: {
        estadoDisponibilidad: estadoCargoFactura(cobrado, totalPagado),
      },
    });
  }
}
