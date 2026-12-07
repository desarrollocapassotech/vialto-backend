import { Injectable, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client"; // Importante: necesario para capturar errores específicos
import { PrismaService } from "../../../shared/prisma/prisma.service";
import { TenantFieldConfigService } from "../../../core/tenant-field-config/tenant-field-config.service";
import { generateNumeroViaje } from "../../viajes/generate-viaje-numero";
import { syncLiquidacionEstadoViaje } from "../../viajes/viaje-estado-financiero";
import {
  evaluarValorizacionViaje,
  resolverEtapaAutomaticaViaje,
} from "../../viajes/viaje-valorizacion.util";
import { assertFechaDescargaValida } from "../../viajes/viajes.service";
import { assertTransportistaEfectivoSubcontratacion } from "../../viajes/viaje-operacion-exclusiva";
import {
  FACTURACION_ESTADOS_DISPONIBLES,
  LIQUIDACION_ESTADOS_DISPONIBLES,
} from "../../viajes/viaje-estados";
import type { IImportProcessor, InsertResult } from "./import-processor.interface";
import type { ValidatedRow } from "../types/import.types";
import { scalarDataFromRow } from "../prisma-import-fields";
import { resolverModulosFacturacion } from "../../../shared/util/tenant-modules.util";

/**
 * Un viaje con factura o liquidación vigente no se puede reimportar (sus datos fiscales
 * quedan protegidos, mismo criterio que la edición manual). Devuelve el motivo para
 * mostrar ("facturado", "liquidado", "facturado y liquidado") o null si se puede.
 * Lo usan el preview (para marcar la fila como bloqueada) y `update` (que corta igual).
 */
export function motivoBloqueoReimportViaje(
  facturacionEstado: string,
  liquidacionEstado: string | null,
): string | null {
  const porFactura = !(FACTURACION_ESTADOS_DISPONIBLES as readonly string[]).includes(
    facturacionEstado,
  );
  const porLiquidacion =
    liquidacionEstado != null &&
    !(LIQUIDACION_ESTADOS_DISPONIBLES as readonly string[]).includes(liquidacionEstado);
  if (porFactura && porLiquidacion) return "facturado y liquidado";
  if (porFactura) return "facturado";
  if (porLiquidacion) return "liquidado";
  return null;
}

@Injectable()
export class ViajesProcessor implements IImportProcessor {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly tenantFieldConfig?: TenantFieldConfigService,
  ) {}

  private async valorizacionHabilitada(tenantId: string): Promise<boolean> {
    if (!this.tenantFieldConfig) return false;
    return this.tenantFieldConfig.isCampoVisible(
      tenantId,
      "viajes",
      "detalle_viaje",
      "valorizacion",
    );
  }

  /**
   * `ValidatedRow` declara `fechaCarga`/`fechaDescarga` como `Date`, pero en
   * `confirm()` la fila viene de `ImportSession.filasValidas` (columna Json)
   * — Prisma serializa los Date a string al guardar y NO los rehidrata al
   * leer, así que en la práctica llegan como string. Normaliza siempre a un
   * Date real antes de usarlas (ej. `assertFechaDescargaValida` llama
   * `.toISOString()` y explota si le llega un string).
   */
  private toDate(value: unknown): Date | null {
    if (value == null) return null;
    if (value instanceof Date) return value;
    const d = new Date(value as string);
    return isNaN(d.getTime()) ? null : d;
  }

  /**
   * cantidadFactura × precioUnitarioFactura tiene prioridad sobre `monto`
   * directo (retrocompatible con templates viejos que solo mandan MONTO).
   * Público: `ImportacionesService.buildViajesPreview` lo reusa para que el
   * preview muestre el mismo valor que se va a guardar — antes mostraba la
   * celda cruda de "Monto" (vacía en templates de desglose) como si el
   * import fuera a borrar el monto de un viaje existente. Bug real
   * reportado ago 2026.
   */
  resolveMonto(row: ValidatedRow): number | null {
    const cantidad =
      row.cantidadFactura != null ? Number(row.cantidadFactura) : null;
    const precioUnit =
      row.precioUnitarioFactura != null
        ? Number(row.precioUnitarioFactura)
        : null;
    if (cantidad != null && precioUnit != null) {
      return Math.round(cantidad * precioUnit * 100) / 100;
    }
    return row.monto != null ? Number(row.monto) : null;
  }

  /** Mismo criterio que `resolveMonto`, del lado del transportista: cantidadTransportista × precioUnitarioTransportista tiene prioridad sobre `precioTransportistaExterno` directo. Público por el mismo motivo. */
  resolvePrecioTransportistaExterno(row: ValidatedRow): number | null {
    const cantidad =
      row.cantidadTransportista != null
        ? Number(row.cantidadTransportista)
        : null;
    const precioUnit =
      row.precioUnitarioTransportista != null
        ? Number(row.precioUnitarioTransportista)
        : null;
    if (cantidad != null && precioUnit != null) {
      return Math.round(cantidad * precioUnit * 100) / 100;
    }
    return row.precioTransportistaExterno != null
      ? Number(row.precioTransportistaExterno)
      : null;
  }

  /**
   * Normaliza el porcentaje de IVA del transportista (`precioTransportistaIvaIncluidoPct`).
   * Soporta valores numéricos (21), strings ("21%", "10.5%", "10,5%") y ratios decimales (0.21 -> 21%).
   */
  parseIvaPct(raw: unknown): number | null {
    if (raw == null || raw === "") return null;
    if (typeof raw === "number") {
      if (!Number.isFinite(raw) || raw < 0) return null;
      if (raw > 0 && raw < 1) return Math.round(raw * 100 * 100) / 100;
      return raw;
    }
    const cleanStr = String(raw).replace("%", "").trim().replace(",", ".");
    if (!cleanStr) return null;
    const n = Number(cleanStr);
    if (!Number.isFinite(n) || n < 0) return null;
    if (n > 0 && n < 1) return Math.round(n * 100 * 100) / 100;
    return n;
  }

  /**
   * Vincula (o actualiza la cantidad de) un único producto por viaje —
   * alcance reducido a propósito: el modelo soporta varios productos por
   * viaje, pero el import solo cubre uno. Si la fila no trae Producto, no
   * toca nada (ni en alta ni en reimport).
   */
  private async upsertProductoViaje(
    tx: Prisma.TransactionClient,
    tenantId: string,
    viajeId: string,
    row: ValidatedRow,
  ): Promise<void> {
    if (!row.productoId) return;
    const productoId = row.productoId as string;
    const cantidad =
      row.cantidadProducto != null ? Number(row.cantidadProducto) : undefined;
    const existing = await tx.viajeProducto.findFirst({
      where: { tenantId, viajeId, productoId, presentacionId: null },
      select: { id: true },
    });
    if (existing) {
      if (cantidad !== undefined) {
        await tx.viajeProducto.update({
          where: { id: existing.id },
          data: { cantidad },
        });
      }
    } else {
      await tx.viajeProducto.create({
        data: { tenantId, viajeId, productoId, cantidad: cantidad ?? null },
      });
    }
  }

  /**
   * Busca un viaje ya importado que corresponda a esta fila. Prioridad:
   * 1) ID Personalizado, si la fila lo trae (match exacto e inequívoco).
   * 2) Si no, la combinación cliente + transporte + origen + destino +
   *    fecha de carga + fecha de descarga (fecha de carga obligatoria en
   *    el import; descarga opcional — si la fila no la trae, matchea
   *    contra otros viajes que tampoco la tengan, vía IS NULL). No es
   *    infalible: dos viajes reales distintos con esos mismos datos (mismo
   *    cliente y transporte, misma ruta, mismo día) se tratarían como el
   *    mismo.
   */
  private async findExisting(
    row: ValidatedRow,
    tenantId: string,
  ): Promise<string | null> {
    const numeroIdentificacionPersonalizado =
      (row.numeroIdentificacionPersonalizado as string | null)
        ?.toString()
        .trim() || null;

    if (numeroIdentificacionPersonalizado) {
      const existing = await this.prisma.viaje.findFirst({
        where: {
          tenantId,
          numeroIdentificacionPersonalizado: {
            equals: numeroIdentificacionPersonalizado,
            mode: "insensitive",
          },
        },
        select: { id: true },
      });
      return existing?.id ?? null;
    }

    const choferId = (row.choferId as string | null) ?? null;
    const vehiculoIds = Array.isArray(row.vehiculoId)
      ? (row.vehiculoId as string[])
      : row.vehiculoId
        ? [row.vehiculoId as string]
        : [];
    const vehiculosStr = vehiculoIds.join(",");

    const origenTrim = (row.origen as string).trim();
    const destinoTrim = (row.destino as string).trim();
    const ciudadBase = (s: string) => s.split(",")[0].trim();

    // La comparación usa startsWith para cubrir el caso donde el viaje fue
    // guardado con el formato "Ciudad, Provincia" pero la fila trae solo "Ciudad".
    // El filtro es permisivo a propósito — la verificación de ciudad base y
    // vehículos al final actúa como desempate exacto entre candidatos.
    const candidates = await this.prisma.viaje.findMany({
      where: {
        tenantId,
        clienteId: row.clienteId as string,
        transportistaId: (row.transportistaId as string | null) ?? null,
        OR: [
          { origen: { equals: origenTrim, mode: "insensitive" } },
          { origen: { startsWith: origenTrim + ",", mode: "insensitive" } },
          { origen: { startsWith: ciudadBase(origenTrim), mode: "insensitive" } },
        ],
        AND: [
          {
            OR: [
              { destino: { equals: destinoTrim, mode: "insensitive" } },
              { destino: { startsWith: destinoTrim + ",", mode: "insensitive" } },
              { destino: { startsWith: ciudadBase(destinoTrim), mode: "insensitive" } },
            ],
          },
        ],
        fechaCarga: this.toDate(row.fechaCarga)!,
        fechaDescarga: this.toDate(row.fechaDescarga),
        choferId,
      },
      select: {
        id: true,
        origen: true,
        destino: true,
        vehiculosViaje: {
          select: { vehiculoId: true },
          orderBy: { orden: "asc" },
        },
      },
    });

    // Desempate: de los candidatos que pasaron el OR de ciudades, nos quedamos
    // solo con los que coinciden en la ciudad base (normalizada) y en vehículos.
    const exactMatch = candidates.find((c) => {
      const mismoOrigen =
        ciudadBase(c.origen ?? "").toLowerCase() === ciudadBase(origenTrim).toLowerCase();
      const mismoDestino =
        ciudadBase(c.destino ?? "").toLowerCase() === ciudadBase(destinoTrim).toLowerCase();
      const mismosVehiculos =
        c.vehiculosViaje.map((v) => v.vehiculoId).join(",") === vehiculosStr;
      return mismoOrigen && mismoDestino && mismosVehiculos;
    });

    return exactMatch?.id ?? null;
  }

  async insert(
    row: ValidatedRow,
    tenantId: string,
    createdBy: string,
  ): Promise<InsertResult> {
    try {
      const existingId = await this.findExisting(row, tenantId);
      if (existingId) {
        const id = await this.update(existingId, row, tenantId);
        // update() nunca adjunta una factura nueva — y si el viaje ya
        // estaba facturado, ni siquiera llega hasta acá (corta antes con
        // error). Si llegamos, no está facturado.
        return { id, creado: false, facturado: false };
      }

      const { id, facturado } = await this.create(row, tenantId, createdBy);
      return { id, creado: true, facturado };
    } catch (error) {
      // Limpiamos los errores y los lanzamos nuevamente como Error estándar
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        // Fallo de unicidad (P2002) - Ej: Factura duplicada, ID Personalizado duplicado
        if (error.code === "P2002") {
          const campos =
            (error.meta?.target as string[])?.join(", ") || "desconocidos";
          throw new Error(
            `Error de duplicidad: Ya existe un registro con el mismo valor en los campos: (${campos}).`,
          );
        }
        // Otros fallos conocidos de Prisma
        throw new Error(`Error en la base de datos (Código: ${error.code}).`);
      }

      if (error instanceof Error) {
        // Relanzamos los errores controlados (como los de "fecha de carga requerida")
        throw error;
      }

      // Fallback para cualquier otra cosa
      throw new Error("Ocurrió un error inesperado al procesar la fila.");
    }
  }

  /**
   * Actualiza los campos operativos/financieros de un viaje ya existente
   * (matcheado por ID Personalizado). A propósito NO re-vincula vehículo ni
   * re-crea facturas — esos efectos quedan limitados a la creación inicial,
   * para no duplicarlos en reimportaciones sucesivas del mismo archivo.
   */
  private async update(
    viajeId: string,
    row: ValidatedRow,
    tenantId: string,
  ): Promise<string> {
    // Mismo criterio que el alta manual (ViajesService.update): una vez que
    // el viaje tiene una factura o liquidación vigente, sus datos fiscales
    // quedan protegidos. El import siempre reescribe esos campos de punta a
    // punta (no es un patch parcial), así que si está bloqueado se corta la
    // fila entera en vez de arriesgarse a pisar un comprobante ya emitido.
    const current = await this.prisma.viaje.findFirstOrThrow({
      where: { id: viajeId, tenantId },
      select: {
        etapa: true,
        etapaManual: true,
        fechaCarga: true,
        fechaDescarga: true,
        monto: true,
        cantidadFactura: true,
        precioUnitarioFactura: true,
        facturaId: true,
        facturacionEstado: true,
        transportistaId: true,
        transportistaEfectivoId: true,
        precioTransportistaExterno: true,
        cantidadTransportista: true,
        precioUnitarioTransportista: true,
        liquidacionEstado: true,
      },
    });
    const motivo = motivoBloqueoReimportViaje(
      current.facturacionEstado,
      current.liquidacionEstado,
    );
    if (motivo) {
      throw new Error(
        `No se puede reimportar este viaje: ya está ${motivo}. Los datos fiscales quedan protegidos una vez facturado o liquidado — editalo manualmente desde la ficha del viaje si hace falta.`,
      );
    }

    const clienteId = row.clienteId as string;
    const fechaCarga = this.toDate(row.fechaCarga) ?? undefined;
    const fechaDescarga = this.toDate(row.fechaDescarga) ?? undefined;
    if (fechaCarga && fechaDescarga) {
      assertFechaDescargaValida(fechaCarga, fechaDescarga);
    }
    const transportistaEfectivoId =
      (row.transportistaEfectivoId as string | null) ?? undefined;
    if (transportistaEfectivoId) {
      assertTransportistaEfectivoSubcontratacion({
        transportistaId: row.transportistaId as string,
        transportistaEfectivoId,
        contratanteRealizaFlete: false,
      });
    }

    // Las columnas sin mapeo (`_unmappedText`) ya no se concatenan a la fuerza
    // en Observaciones para evitar ensuciar la información del viaje.
    const observaciones = (row.observaciones as string | undefined) ?? undefined;

    const tieneFacturacion = row.nroFactura
      ? await this.tieneFacturacion(tenantId)
      : true;

    // Campos opcionales: `undefined` (no `null`) cuando la celda viene vacía,
    // para que reimportar el mismo ID Personalizado con un Excel más acotado
    // no borre datos ya cargados que esa fila no trae. Scalars nuevos del
    // modelo Prisma se copian solos (litrosConsumidos, etc.).
    const especiales = {
      clienteId,
      transportistaId: (row.transportistaId as string | null) ?? undefined,
      transportistaEfectivoId,
      choferId: (row.choferId as string | null) ?? undefined,
      origen: (row.origen as string | null) ?? undefined,
      destino: (row.destino as string | null) ?? undefined,
      fechaCarga,
      fechaDescarga,
      monto: this.resolveMonto(row) ?? undefined,
      precioTransportistaExterno:
        this.resolvePrecioTransportistaExterno(row) ?? undefined,
      precioTransportistaIvaIncluidoPct:
        this.parseIvaPct(row.precioTransportistaIvaIncluidoPct) ?? undefined,
      observaciones,
      ...(!tieneFacturacion ? { nroFactura: undefined } : {}),
    };
    const extras = scalarDataFromRow(row, "Viaje", {
      skip: Object.keys(especiales),
    });

    const ahora = new Date();
    let etapaUpdate: { etapa?: string; fechaFinalizado?: Date } = {};
    if (
      !current.etapaManual &&
      current.etapa !== "finalizado" &&
      current.etapa !== "cancelado"
    ) {
      const mostrarValorizado = await this.valorizacionHabilitada(tenantId);
      const valorizacion = evaluarValorizacionViaje({
        monto: especiales.monto !== undefined ? especiales.monto : current.monto,
        cantidadFactura:
          row.cantidadFactura != null
            ? Number(row.cantidadFactura)
            : current.cantidadFactura,
        precioUnitarioFactura:
          row.precioUnitarioFactura != null
            ? Number(row.precioUnitarioFactura)
            : current.precioUnitarioFactura,
        facturaId: current.facturaId,
        facturacionEstado: current.facturacionEstado,
        transportistaId:
          especiales.transportistaId !== undefined
            ? especiales.transportistaId
            : current.transportistaId,
        transportistaEfectivoId:
          especiales.transportistaEfectivoId !== undefined
            ? especiales.transportistaEfectivoId
            : current.transportistaEfectivoId,
        precioTransportistaExterno:
          especiales.precioTransportistaExterno !== undefined
            ? especiales.precioTransportistaExterno
            : current.precioTransportistaExterno,
        cantidadTransportista:
          row.cantidadTransportista != null
            ? Number(row.cantidadTransportista)
            : current.cantidadTransportista,
        precioUnitarioTransportista:
          row.precioUnitarioTransportista != null
            ? Number(row.precioUnitarioTransportista)
            : current.precioUnitarioTransportista,
        liquidacionEstado: current.liquidacionEstado,
      });
      const etapaSiguiente = resolverEtapaAutomaticaViaje({
        etapaActual: current.etapa === "en_curso" ? "en_curso" : "pendiente",
        mostrarValorizado,
        valorizado: valorizacion.valorizado,
        fechaCarga: fechaCarga ?? current.fechaCarga,
        fechaDescarga: fechaDescarga ?? current.fechaDescarga,
        etapaManual: current.etapaManual,
        ahora,
      });
      if (etapaSiguiente !== current.etapa) {
        etapaUpdate = {
          etapa: etapaSiguiente,
          ...(etapaSiguiente === "finalizado" ? { fechaFinalizado: ahora } : {}),
        };
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.viaje.update({
        where: { id: viajeId },
        data: { ...extras, ...especiales, ...etapaUpdate },
      });
      // El transportista puede haber cambiado — resincronizar.
      await syncLiquidacionEstadoViaje(tx, tenantId, viajeId);
      await this.upsertProductoViaje(tx, tenantId, viajeId, row);
    });

    return viajeId;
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

  async tieneFacturacion(tenantId: string): Promise<boolean> {
    return (await this.obtenerModulosFacturacion(tenantId)).tieneFacturacion;
  }

  private async create(
    row: ValidatedRow,
    tenantId: string,
    createdBy: string,
  ): Promise<{ id: string; facturado: boolean }> {
    return await this.prisma.$transaction(async (tx) => {
      // generateNumeroViaje espera PrismaService pero es compatible con TransactionClient — el cast es seguro.
      const numero = await generateNumeroViaje(tx as any, tenantId);

      const observaciones = (row.observaciones as string | undefined) ?? null;

      const clienteId = row.clienteId as string;
      const fechaCarga = this.toDate(row.fechaCarga);
      const fechaDescarga = this.toDate(row.fechaDescarga);

      if (!fechaCarga) throw new Error("La fecha de carga es requerida.");
      if (fechaDescarga) assertFechaDescargaValida(fechaCarga, fechaDescarga);

      // ── Clasificación explícita de flota ──────────────────────────────
      // No se infiere nada destructivo. Si la columna TIPO DE FLOTA no viene
      // en el Excel (imports viejos), `tipoFlota` queda null y el viaje se
      // persiste tal cual — comportamiento retrocompatible. Cuando SÍ viene,
      // se valida la coherencia y se corta con error de fila antes de crear
      // un viaje con datos financieros perdidos.
      const tipoFlota =
        typeof row.tipoFlota === "string"
          ? row.tipoFlota.toUpperCase()
          : null;
      const transportistaId = (row.transportistaId as string | null) ?? null;
      const transportistaEfectivoId =
        (row.transportistaEfectivoId as string | null) ?? null;
      if (transportistaEfectivoId) {
        assertTransportistaEfectivoSubcontratacion({
          transportistaId,
          transportistaEfectivoId,
          contratanteRealizaFlete: false,
        });
      }
      const precioFlete = this.resolvePrecioTransportistaExterno(row);

      if (tipoFlota === "TERCERO") {
        if (!transportistaId)
          throw new Error(
            "Flota TERCERO sin transportista: completá la columna TRANSPORTE.",
          );
        if (precioFlete == null)
          throw new Error(
            "Flota TERCERO sin VALOR FLETERO: se perdería el costo del flete.",
          );
      }
      if (tipoFlota === "PROPIA" && transportistaId)
        throw new Error(
          "Flota PROPIA con transporte / porteador asignado: datos incoherentes.",
        );

      let facturaClienteId: string | null = null;
      let tieneFacturacion = true;
      if (row.nroFactura) {
        const monedaMonto = (row.monedaMonto as string | null) ?? "ARS";
        const modulosFacturacion = await this.obtenerModulosFacturacion(tenantId);
        tieneFacturacion = modulosFacturacion.tieneFacturacion;

        if (tieneFacturacion && (!modulosFacturacion.tieneArca || monedaMonto !== "USD")) {
          const numeroFactura = row.nroFactura as string;
          const montoFila = this.resolveMonto(row) ?? 0;

          // Si ya existe una factura con el mismo número para este cliente
          // (de una fila anterior de este mismo import, o de un import
          // previo), no se crea una duplicada: se reutiliza y se le suma el
          // importe de este viaje — el usuario ya confirmó este
          // comportamiento antes de llegar acá (ver ImportacionesService
          // .confirm / detectarFacturasDuplicadas).
          const existente = await tx.factura.findFirst({
            where: { tenantId, tipo: "cliente", numero: numeroFactura, clienteId },
            select: { id: true, importe: true },
          });

          if (existente) {
            await tx.factura.update({
              where: { id: existente.id },
              data: { importe: existente.importe + montoFila },
            });
            facturaClienteId = existente.id;
          } else {
            const fechaEmision =
              (row.fechaEmisionFactura as Date | null) ?? fechaCarga ?? new Date();
            const factura = await tx.factura.create({
              data: {
                tenantId,
                numero: numeroFactura,
                tipo: "cliente",
                clienteId,
                importe: montoFila,
                fechaEmision,
                fechaVencimiento:
                  (row.fechaVencimientoFactura as Date | null) ?? null,
                estado: "pendiente",
              },
              select: { id: true },
            });
            facturaClienteId = factura.id;
          }
        }
      }

      const ahora = new Date();
      const facturacionEstado = facturaClienteId ? "facturado" : "sin_facturar";
      const montoResuelto = this.resolveMonto(row);
      const mostrarValorizado = await this.valorizacionHabilitada(tenantId);
      const valorizacion = evaluarValorizacionViaje({
        monto: montoResuelto,
        cantidadFactura:
          row.cantidadFactura != null ? Number(row.cantidadFactura) : null,
        precioUnitarioFactura:
          row.precioUnitarioFactura != null
            ? Number(row.precioUnitarioFactura)
            : null,
        facturaId: facturaClienteId,
        facturacionEstado,
        transportistaId,
        transportistaEfectivoId,
        precioTransportistaExterno: precioFlete,
        cantidadTransportista:
          row.cantidadTransportista != null
            ? Number(row.cantidadTransportista)
            : null,
        precioUnitarioTransportista:
          row.precioUnitarioTransportista != null
            ? Number(row.precioUnitarioTransportista)
            : null,
      });
      const etapa = resolverEtapaAutomaticaViaje({
        etapaActual: "pendiente",
        mostrarValorizado,
        valorizado: valorizacion.valorizado,
        fechaCarga,
        fechaDescarga,
        etapaManual: false,
        ahora,
      });

      const numeroIdentificacionPersonalizado =
        (row.numeroIdentificacionPersonalizado as string | null)
          ?.toString()
          .trim() || null;
      const idPropio2 =
        (row.idPropio2 as string | null)?.toString().trim() || null;

      const especialesCreate = {
        tenantId,
        numero,
        numeroIdentificacionPersonalizado,
        idPropio2,
        etapa,
        etapaManual: false,
        fechaFinalizado: etapa === "finalizado" ? ahora : null,
        facturacionEstado,
        clienteId,
        transportistaId,
        transportistaEfectivoId,
        choferId: (row.choferId as string | null) ?? null,
        origen: (row.origen as string | null) ?? null,
        destino: (row.destino as string | null) ?? null,
        fechaCarga,
        fechaDescarga,
        monto: montoResuelto,
        monedaMonto: (row.monedaMonto as string | null) ?? "ARS",
        precioTransportistaExterno: precioFlete,
        monedaPrecioTransportistaExterno:
          (row.monedaPrecioTransportistaExterno as string | null) ?? "ARS",
        precioTransportistaIvaIncluidoPct:
          this.parseIvaPct(row.precioTransportistaIvaIncluidoPct) ?? 0,
        facturaId: facturaClienteId,
        ...(!tieneFacturacion ? { nroFactura: null } : {}),
        observaciones,
        otrosGastos: this.extractOtrosGastos(row),
        createdBy,
      };
      const extrasCreate = scalarDataFromRow(row, "Viaje", {
        skip: Object.keys(especialesCreate),
      });

      // Usamos tx para el viaje. Scalars nuevos del modelo se copian solos.
      const viaje = await tx.viaje.create({
        data: { ...extrasCreate, ...especialesCreate },
        select: { id: true },
      });
      // Igual que en la creación manual: sin esto, un viaje con transportista en un
      // tenant con ARCA queda en liquidacionEstado null en vez de "sin_liquidar".
      await syncLiquidacionEstadoViaje(tx, tenantId, viaje.id);

      // `vehiculoId` puede ser un solo id o, con columnas "multiple" (ej.
      // patente de tractor + semirremolque separadas por "/"), un array —
      // se vincula uno por uno, respetando el orden en que vinieron.
      const vehiculoIds = Array.isArray(row.vehiculoId)
        ? row.vehiculoId
        : row.vehiculoId
          ? [row.vehiculoId as string]
          : [];
      for (let i = 0; i < vehiculoIds.length; i++) {
        await tx.viajeVehiculo.create({
          data: {
            tenantId,
            viajeId: viaje.id,
            vehiculoId: vehiculoIds[i],
            orden: i,
          },
        });
      }

      await this.upsertProductoViaje(tx, tenantId, viaje.id, row);

      // El pago al transportista ya no se representa como una Factura
      // tipo "transportista_externo" — ese camino se reemplazó por
      // Liquidaciones (ver ImportacionesPostViajesService). Los campos
      // financieros del flete (precioTransportistaExterno, moneda) quedan
      // en el viaje igual, para que la liquidación borrador los tome.

      return { id: viaje.id, facturado: facturaClienteId != null };
    });
  }

  /** Extrae hasta 5 "otros gastos" desde campos con nombre otroGasto1Desc / otroGasto1Monto, etc. */
  private extractOtrosGastos(row: ValidatedRow): object[] {
    const gastos: object[] = [];
    for (let i = 1; i <= 5; i++) {
      const desc = row[`otroGasto${i}Desc`];
      const monto = row[`otroGasto${i}Monto`];
      if (!desc && monto == null) continue;
      const monedaRaw = String(row[`otroGasto${i}Moneda`] ?? "ARS")
        .trim()
        .toUpperCase();
      const moneda = monedaRaw === "USD" ? "USD" : "ARS";
      const fechaVal = row[`otroGasto${i}Fecha`];
      const gasto: Record<string, unknown> = {
        descripcion: String(desc ?? "").trim(),
        monto: monto != null ? Number(monto) : 0,
        moneda,
      };
      if (fechaVal instanceof Date) {
        gasto.fecha = fechaVal.toISOString().slice(0, 10);
      } else if (fechaVal) {
        gasto.fecha = String(fechaVal).trim();
      }
      gastos.push(gasto);
    }
    return gastos;
  }

  /** Clave normalizada para el fallback compuesto de `findExisting` — misma combinación de campos, para poder comparar en memoria sin una query por fila. `fechaDescarga` es opcional: las filas/viajes sin ella comparten la misma clave vacía, igual que el `IS NULL` que arma la query. */
  private claveCompuesta(
    clienteId: string,
    transportistaId: string | null,
    origen: string,
    destino: string,
    fechaCarga: Date,
    fechaDescarga: Date | null,
    choferId: string | null,
    vehiculos: string[],
  ): string {
    // Normalizamos las fechas a solo la parte de fecha (YYYY-MM-DD) para evitar
    // diferencias de timezone entre lo que parsea el Excel (T00:00:00Z) y lo
    // que devuelve Prisma desde Postgres (puede venir con T03:00:00Z si el
    // servidor está en Argentina UTC-3). Las fechas de viaje son fechas de
    // calendario — la hora no tiene semántica relevante para el matching.
    const toDateStr = (d: Date) => d.toISOString().slice(0, 10);
    // Normalizamos origen/destino a la ciudad base (antes de la coma) para que
    // "Córdoba" matchee con "Córdoba, Córdoba" — el campo origen/destino puede
    // estar guardado en la BD con el formato "Ciudad, Provincia" (cuando se
    // importó con el nombre completo) o solo con "Ciudad" (cuando el Excel
    // solo traía la ciudad). Tomamos la parte antes de la primera coma, en
    // minúsculas, para que ambos formatos generen la misma clave.
    const normCiudad = (s: string) => s.split(",")[0].trim().toLowerCase();
    return [
      clienteId,
      transportistaId || "",
      normCiudad(origen),
      normCiudad(destino),
      toDateStr(fechaCarga),
      fechaDescarga ? toDateStr(fechaDescarga) : "",
      choferId || "",
      vehiculos.join(","),
    ].join("|");
  }

  /**
   * Versión batcheada de `findExisting`: en vez de una query por fila,
   * resuelve todas las filas con ID Personalizado en una sola consulta, y
   * el resto (fallback compuesto) en otra — mismo criterio de matcheo que
   * `findExisting`, sin N+1. Devuelve, por número de fila (`_rowNum`), el id
   * del viaje YA EXISTENTE que le corresponde (se actualizaría) — las filas
   * que no aparecen acá son altas nuevas.
   */
  private async resolverFilasExistentes(
    rows: ValidatedRow[],
    tenantId: string,
  ): Promise<Map<number, string>> {
    const numerosId = rows
      .map((r) =>
        (r.numeroIdentificacionPersonalizado as string | null)
          ?.toString()
          .trim(),
      )
      .filter((n): n is string => !!n);

    const existentesPorNumero = numerosId.length
      ? await this.prisma.viaje.findMany({
          where: { tenantId, numeroIdentificacionPersonalizado: { in: numerosId } },
          select: { id: true, numeroIdentificacionPersonalizado: true },
        })
      : [];
    const idPorNumero = new Map(
      existentesPorNumero
        .filter((v) => v.numeroIdentificacionPersonalizado)
        .map((v) => [v.numeroIdentificacionPersonalizado as string, v.id]),
    );

    const filasExistentes = new Map<number, string>();
    const pendientes: ValidatedRow[] = [];
    for (const r of rows) {
      const numero = (r.numeroIdentificacionPersonalizado as string | null)
        ?.toString()
        .trim();
      const id = numero ? idPorNumero.get(numero) : undefined;
      if (id) {
        filasExistentes.set(r._rowNum, id);
      } else {
        pendientes.push(r);
      }
    }
    if (pendientes.length === 0) return filasExistentes;

    // Fallback compuesto (cliente + transporte + origen + destino + fechas)
    // para las filas que no matchearon por ID Personalizado — mismos campos
    // que `findExisting`. Fecha de carga es obligatoria en el template de
    // Viajes; fecha de descarga es opcional — una fila sin ella solo
    // matchea contra viajes que tampoco la tengan (ver `claveCompuesta`).
    type FilaCompuesta = {
      row: ValidatedRow;
      clienteId: string;
      transportistaId: string;
      origen: string;
      destino: string;
      fechaCarga: Date;
      fechaDescarga: Date | null;
      choferId: string | null;
      vehiculoIds: string[];
    };
    const conDatosCompuestos: FilaCompuesta[] = [];
    for (const r of pendientes) {
      const clienteId = r.clienteId as string | undefined;
      const transportistaId = r.transportistaId as string | undefined;
      const origen = r.origen as string | undefined;
      const destino = r.destino as string | undefined;
      const fechaCarga = this.toDate(r.fechaCarga);
      const fechaDescarga = this.toDate(r.fechaDescarga);
      const choferId = (r.choferId as string | null) ?? null;
      const vehiculoIds = Array.isArray(r.vehiculoId) 
        ? (r.vehiculoId as string[]) 
        : r.vehiculoId 
          ? [r.vehiculoId as string] 
          : [];

      if (clienteId && transportistaId && origen && destino && fechaCarga) {
        conDatosCompuestos.push({
          row: r,
          clienteId,
          transportistaId,
          origen,
          destino,
          fechaCarga,
          fechaDescarga,
          choferId,
          vehiculoIds,
        });
      }
    }
    if (conDatosCompuestos.length === 0) return filasExistentes;

    // La query usa startsWith para origen/destino porque el campo puede estar
    // guardado en BD como "Ciudad, Provincia" (formato enriquecido) mientras
    // que el Excel importa solo "Ciudad". El match en memoria se hace después
    // con claveCompuesta que normaliza ambos a la ciudad base.
    const existentesCompuesto = await this.prisma.viaje.findMany({
      where: {
        OR: conDatosCompuestos.map((f) => ({
          tenantId,
          clienteId: f.clienteId,
          transportistaId: f.transportistaId,
          OR: [
            { origen: { equals: f.origen.trim(), mode: "insensitive" as const } },
            { origen: { startsWith: f.origen.trim() + ",", mode: "insensitive" as const } },
            { origen: { startsWith: f.origen.trim().split(",")[0].trim(), mode: "insensitive" as const } },
          ],
          AND: [
            {
              OR: [
                { destino: { equals: f.destino.trim(), mode: "insensitive" as const } },
                { destino: { startsWith: f.destino.trim() + ",", mode: "insensitive" as const } },
                { destino: { startsWith: f.destino.trim().split(",")[0].trim(), mode: "insensitive" as const } },
              ],
            },
          ],
          fechaCarga: f.fechaCarga,
          fechaDescarga: f.fechaDescarga,
          choferId: f.choferId,
        })),
      },
      select: {
        id: true,
        clienteId: true,
        transportistaId: true,
        choferId: true,
        vehiculosViaje: {
          select: { vehiculoId: true },
          orderBy: { orden: "asc" },
        },
        origen: true,
        destino: true,
        fechaCarga: true,
        fechaDescarga: true,
      },
    });

    const idPorClave = new Map(
      existentesCompuesto.map((v) => [
        this.claveCompuesta(
          v.clienteId,
          v.transportistaId,
          v.origen ?? "",
          v.destino ?? "",
          v.fechaCarga,
          v.fechaDescarga,
          v.choferId,
          v.vehiculosViaje.map((vv) => vv.vehiculoId)
        ),
        v.id,
      ]),
    );

    for (const f of conDatosCompuestos) {
      const clave = this.claveCompuesta(
        f.clienteId,
        f.transportistaId,
        f.origen,
        f.destino,
        f.fechaCarga,
        f.fechaDescarga,
        f.choferId,
        f.vehiculoIds
      );
      const id = idPorClave.get(clave);
      if (id) filasExistentes.set(f.row._rowNum, id);
    }

    return filasExistentes;
  }

  async contarExistentes(rows: ValidatedRow[], tenantId: string): Promise<number> {
    const filasExistentes = await this.resolverFilasExistentes(rows, tenantId);
    return filasExistentes.size;
  }

  /**
   * Detecta filas que comparten el mismo ID Personalizado o las mismas claves
   * heurísticas dentro del mismo archivo. Estas filas se fusionarán en un único
   * viaje usando los datos de la primera fila del grupo.
   * Usa Union-Find para agrupar por doble criterio: ID o datos crudos — si una
   * fila coincide con otra en al menos uno, se unen en el mismo grupo.
   */
  async detectarViajesFusionados(
    rows: ValidatedRow[],
  ): Promise<{ identificador: string; filas: number[]; motivo: "id" | "datos" }[]> {
    class UnionFind {
      parent = new Map<number, number>();
      find(i: number): number {
        if (!this.parent.has(i)) this.parent.set(i, i);
        let root = i;
        while (root !== this.parent.get(root)) {
          root = this.parent.get(root)!;
        }
        let curr = i;
        while (curr !== root) {
          const nxt = this.parent.get(curr)!;
          this.parent.set(curr, root);
          curr = nxt;
        }
        return root;
      }
      union(i: number, j: number) {
        const rootI = this.find(i);
        const rootJ = this.find(j);
        if (rootI !== rootJ) {
          if (rootI < rootJ) {
            this.parent.set(rootJ, rootI);
          } else {
            this.parent.set(rootI, rootJ);
          }
        }
      }
    }

    const uf = new UnionFind();
    const rowsByKey = new Map<string, number[]>();

    for (const r of rows) {
      const rowNum = r._rowNum;
      const clienteId = r.clienteId as string | undefined;
      const transportistaId = r.transportistaId as string | undefined;
      const origen = r.origen as string | undefined;
      const destino = r.destino as string | undefined;
      const fechaCarga = this.toDate(r.fechaCarga);

      if (clienteId && transportistaId && origen && destino && fechaCarga) {
        const numero = (r.numeroIdentificacionPersonalizado as string | null)
          ?.toString()
          .trim();
        const idKey = numero ? `id:${numero.toLowerCase()}` : null;
        
        const choferId = (r.choferId as string | null) ?? null;
        const vehiculoIds = Array.isArray(r.vehiculoId)
          ? (r.vehiculoId as string[])
          : r.vehiculoId
            ? [r.vehiculoId as string]
            : [];

        const clave = this.claveCompuesta(
          clienteId,
          transportistaId,
          origen.trim(),
          destino.trim(),
          fechaCarga,
          this.toDate(r.fechaDescarga),
          choferId,
          vehiculoIds,
        );

        // Clave por ID Personalizado (si está presente)
        if (idKey) {
          if (!rowsByKey.has(idKey)) rowsByKey.set(idKey, []);
          rowsByKey.get(idKey)!.push(rowNum);
        } else {
          // Fallback a Clave por Datos Crudos (Ruta, Fechas, Cliente, Transporte, Chofer, Vehículo) sólo cuando NO hay CTG
          if (!rowsByKey.has(clave)) rowsByKey.set(clave, []);
          rowsByKey.get(clave)!.push(rowNum);
        }
      }
    }

    // Paso 2: Unir filas que comparten alguna clave (ID o Datos)
    for (const group of rowsByKey.values()) {
      for (let i = 1; i < group.length; i++) {
        uf.union(group[0], group[i]);
      }
    }

    // Paso 3: Agrupar por la raíz del conjunto
    const fusionGroups = new Map<number, number[]>();
    for (const r of rows) {
      const rowNum = r._rowNum;
      const root = uf.find(rowNum);
      if (!fusionGroups.has(root)) fusionGroups.set(root, []);
      fusionGroups.get(root)!.push(rowNum);
    }

    const fusionados: { identificador: string; filas: number[]; motivo: "id" | "datos" }[] = [];
    const rowByNum = new Map(rows.map(r => [r._rowNum, r]));

    for (const [root, filas] of fusionGroups.entries()) {
      filas.sort((a, b) => a - b);
      if (filas.length > 1) {
        const idsInGroup = new Set<string>();
        for (const num of filas) {
          const row = rowByNum.get(num);
          if (row?.numeroIdentificacionPersonalizado) {
            idsInGroup.add(row.numeroIdentificacionPersonalizado.toString().trim().toLowerCase());
          }
        }
        
        const motivo = idsInGroup.size === 1 ? "id" : "datos";
        
        const perdedoras = filas.slice(1).join(", ");
        const prefix = filas.length > 2 ? 'Filas' : 'Fila';
        const suffix = filas.length > 2 ? 's' : '';
        
        fusionados.push({
          identificador: `${prefix} ${perdedoras} unificada${suffix} con la fila ${filas[0]}`,
          filas,
          motivo,
        });
      }
    }
    return fusionados;
  }


  async validarConsistenciaFacturas(
    rows: ValidatedRow[],
    tenantId: string,
  ): Promise<{ numero: string; clienteIds: string[]; filas: number[] }[]> {
    const algTieneFactura = rows.some(
      (r) => !!(r.nroFactura as string | null)?.toString().trim(),
    );
    if (!algTieneFactura || !(await this.tieneFacturacion(tenantId))) {
      return [];
    }
    const filasExistentes = await this.resolverFilasExistentes(rows, tenantId);
    const nuevas = rows.filter((r) => !filasExistentes.has(r._rowNum));

    const porNumero = new Map<
      string,
      { clienteIds: Set<string>; filas: number[] }
    >();
    
    for (const r of nuevas) {
      const numero = (r.nroFactura as string | null)?.toString().trim();
      const clienteId = r.clienteId as string | undefined;
      if (!numero || !clienteId) continue;
      
      const numeroLower = numero.toLowerCase();
      const grupo = porNumero.get(numeroLower);
      if (grupo) {
        grupo.clienteIds.add(clienteId);
        grupo.filas.push(r._rowNum);
      } else {
        porNumero.set(numeroLower, { clienteIds: new Set([clienteId]), filas: [r._rowNum] });
      }
    }

    if (porNumero.size === 0) return [];

    const numerosAControlar = [...nuevas]
      .map(r => (r.nroFactura as string | null)?.toString().trim())
      .filter(Boolean) as string[];

    const existentesEnBd = await this.prisma.factura.findMany({
      where: { tenantId, tipo: "cliente", numero: { in: numerosAControlar } },
      select: { numero: true, clienteId: true },
    });

    for (const f of existentesEnBd) {
      if (f.clienteId && f.numero) {
        const numeroLower = (f.numero as string).toLowerCase();
        porNumero.get(numeroLower)?.clienteIds.add(f.clienteId);
      }
    }

    const inconsistencias = [];
    for (const [numeroLower, grupo] of porNumero) {
      if (grupo.clienteIds.size > 1) {
        const numeroOriginal = nuevas.find(r => (r.nroFactura as string | null)?.toString().trim().toLowerCase() === numeroLower)?.nroFactura as string;
        inconsistencias.push({ numero: numeroOriginal, clienteIds: [...grupo.clienteIds], filas: grupo.filas });
      }
    }
    
    return inconsistencias;
  }

  /**
   * Estado actual (antes de este import) de los viajes que ya existen entre
   * `rows` — para que el preview pueda mostrar un antes/después por campo
   * en vez de solo los valores nuevos. Los nombres/patentes ya vienen
   * resueltos a texto (no ids), igual que se muestran en el preview.
   */
  async obtenerEstadoActual(
    rows: ValidatedRow[],
    tenantId: string,
  ): Promise<Map<number, ViajeActual>> {
    const filasExistentes = await this.resolverFilasExistentes(rows, tenantId);
    if (filasExistentes.size === 0) return new Map();

    const ids = [...new Set(filasExistentes.values())];
    const viajes = await this.prisma.viaje.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        numeroIdentificacionPersonalizado: true,
        cliente: { select: { nombre: true } },
        transportista: { select: { nombre: true } },
        chofer: { select: { nombre: true } },
        vehiculosViaje: {
          select: { vehiculo: { select: { patente: true } } },
          orderBy: { orden: "asc" },
        },
        origen: true,
        destino: true,
        fechaCarga: true,
        fechaDescarga: true,
        detalleCarga: true,
        monto: true,
        monedaMonto: true,
        nroFactura: true,
        precioTransportistaExterno: true,
        monedaPrecioTransportistaExterno: true,
        precioTransportistaIvaIncluidoPct: true,
        facturacionEstado: true,
        liquidacionEstado: true,
      },
    });

    const porId = new Map<string, ViajeActual>(
      viajes.map((v) => {
        const patentes = v.vehiculosViaje
          .map((vv) => vv.vehiculo.patente)
          .filter((p): p is string => !!p);
        return [
          v.id,
          {
            numeroIdentificacionPersonalizado: v.numeroIdentificacionPersonalizado,
            cliente: v.cliente?.nombre ?? null,
            transporte: v.transportista?.nombre ?? null,
            chofer: v.chofer?.nombre ?? null,
            vehiculo: patentes.length > 0 ? patentes.join("/") : null,
            origen: v.origen,
            destino: v.destino,
            fechaCarga: v.fechaCarga,
            fechaDescarga: v.fechaDescarga,
            detalleCarga: v.detalleCarga,
            monto: v.monto,
            monedaMonto: v.monedaMonto,
            nroFactura: v.nroFactura,
            precioTransportistaExterno: v.precioTransportistaExterno,
            monedaPrecioTransportistaExterno: v.monedaPrecioTransportistaExterno,
            precioTransportistaIvaIncluidoPct: v.precioTransportistaIvaIncluidoPct,
            bloqueo: motivoBloqueoReimportViaje(v.facturacionEstado, v.liquidacionEstado),
          },
        ];
      }),
    );

    const resultado = new Map<number, ViajeActual>();
    for (const [fila, viajeId] of filasExistentes) {
      const actual = porId.get(viajeId);
      if (actual) resultado.set(fila, actual);
    }
    return resultado;
  }
}

export interface ViajeActual {
  numeroIdentificacionPersonalizado: string | null;
  cliente: string | null;
  transporte: string | null;
  chofer: string | null;
  /** Patentes ya unidas con "/" si el viaje tiene más de un vehículo vinculado. */
  vehiculo: string | null;
  origen: string | null;
  destino: string | null;
  fechaCarga: Date | null;
  fechaDescarga: Date | null;
  detalleCarga: string | null;
  monto: number | null;
  monedaMonto: string | null;
  nroFactura: string | null;
  precioTransportistaExterno: number | null;
  monedaPrecioTransportistaExterno: string | null;
  precioTransportistaIvaIncluidoPct: number | null;
  /** Motivo por el que no se puede reimportar ("facturado", "liquidado"…), o null. */
  bloqueo: string | null;
}
