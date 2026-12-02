import type { ViajeEtapa } from "./viaje-estados";
import { numeroVisibleViaje } from "./viaje-numero-visible.util";

export type NivelValorizacionViaje = "valorizado" | "parcial" | "no_valorizado";

export interface ViajeValorizacionInput {
  monto?: number | null;
  cantidadFactura?: number | null;
  precioUnitarioFactura?: number | null;
  facturaId?: string | null;
  facturacionEstado?: string | null;
  transportistaId?: string | null;
  transportistaEfectivoId?: string | null;
  precioTransportistaExterno?: number | null;
  cantidadTransportista?: number | null;
  precioUnitarioTransportista?: number | null;
  liquidacionEstado?: string | null;
  liquidacionesViaje?: Array<{
    liquidacionId?: string;
    liquidacion?: { estado?: string | null };
  }>;
  clientesViaje?: Array<{
    monto?: number | null;
    cantidad?: number | null;
    precioUnitario?: number | null;
    facturaId?: string | null;
    facturacionEstado?: string | null;
  }>;
}

export interface EstadoValorizacionViaje {
  estado: NivelValorizacionViaje;
  valorizado: boolean;
  faltaCliente: boolean;
  faltaTransportista: boolean;
  tieneTransportistaExterno: boolean;
  mensajePendiente: string | null;
}

export interface AutoFinalizacionViajeInput {
  mostrarValorizado: boolean;
  valorizado: boolean;
  fechaCarga?: Date | null;
  fechaDescarga?: Date | null;
  etapaManual?: boolean | null;
  ahora?: Date;
}

function esMontoPositivo(n: number | null | undefined): boolean {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

export function viajeTieneMontoCliente(viaje: {
  monto?: number | null;
  cantidadFactura?: number | null;
  precioUnitarioFactura?: number | null;
}): boolean {
  return (
    esMontoPositivo(viaje.monto) ||
    (esMontoPositivo(viaje.cantidadFactura) &&
      esMontoPositivo(viaje.precioUnitarioFactura))
  );
}

export function viajeTieneMontoTransportista(viaje: {
  precioTransportistaExterno?: number | null;
  cantidadTransportista?: number | null;
  precioUnitarioTransportista?: number | null;
}): boolean {
  return (
    esMontoPositivo(viaje.precioTransportistaExterno) ||
    (esMontoPositivo(viaje.cantidadTransportista) &&
      esMontoPositivo(viaje.precioUnitarioTransportista))
  );
}

/**
 * Valida que un viaje pueda incluirse en una factura al cliente.
 * No exige etapa finalizado: depende únicamente de que no esté cancelado y tenga monto del cliente.
 */
export function validarViajeParaFacturar(viaje: {
  numero: string;
  numeroIdentificacionPersonalizado?: string | null;
  etapa?: string | null;
  monto?: number | null;
  cantidadFactura?: number | null;
  precioUnitarioFactura?: number | null;
}): string | null {
  const idVis = numeroVisibleViaje(viaje);
  if (viaje.etapa?.toLowerCase() === "cancelado") {
    return `No se puede facturar el viaje ${idVis}: el viaje está cancelado.`;
  }
  if (!viajeTieneMontoCliente(viaje)) {
    return `No se puede facturar el viaje ${idVis}: falta cargar el monto del cliente.`;
  }
  return null;
}

/**
 * Valida que un viaje pueda incluirse en una liquidación al transportista.
 * No exige etapa finalizado: depende únicamente de que no esté cancelado y tenga monto del transportista.
 */
export function validarViajeParaLiquidar(viaje: {
  numero: string;
  numeroIdentificacionPersonalizado?: string | null;
  etapa?: string | null;
  precioTransportistaExterno?: number | null;
  cantidadTransportista?: number | null;
  precioUnitarioTransportista?: number | null;
}): string | null {
  const idVis = numeroVisibleViaje(viaje);
  if (viaje.etapa?.toLowerCase() === "cancelado") {
    return `No se puede liquidar el viaje ${idVis}: el viaje está cancelado.`;
  }
  if (!viajeTieneMontoTransportista(viaje)) {
    return `No se puede liquidar el viaje ${idVis}: falta cargar el monto del transportista.`;
  }
  return null;
}

function tieneFacturaVigente(
  facturaId?: string | null,
  facturacionEstado?: string | null,
): boolean {
  const est = facturacionEstado?.trim().toLowerCase();
  if (est) {
    return est !== "sin_facturar" && est !== "anulado" && est !== "error_afip";
  }
  return Boolean(facturaId?.trim());
}

function tieneLiquidacionVigente(
  liquidacionEstado?: string | null,
  liquidacionesViaje?: Array<{
    liquidacionId?: string;
    liquidacion?: { estado?: string | null };
  }>,
): boolean {
  const est = liquidacionEstado?.trim().toLowerCase();
  if (est) {
    return est !== "sin_liquidar" && est !== "anulado" && est !== "error_afip";
  }
  if (Array.isArray(liquidacionesViaje) && liquidacionesViaje.length > 0) {
    return liquidacionesViaje.some((lv) => {
      const estadoLiq = lv.liquidacion?.estado?.trim().toLowerCase();
      return !estadoLiq || (estadoLiq !== "anulado" && estadoLiq !== "error");
    });
  }
  return false;
}

export function evaluarValorizacionViaje(
  viaje: ViajeValorizacionInput,
): EstadoValorizacionViaje {
  const principalCubierto =
    viajeTieneMontoCliente(viaje) ||
    tieneFacturaVigente(viaje.facturaId, viaje.facturacionEstado);

  const clientesExtra = Array.isArray(viaje.clientesViaje)
    ? viaje.clientesViaje
    : [];

  let todosClientesCubiertos = principalCubierto;
  let algunClienteCubierto = principalCubierto;

  for (const c of clientesExtra) {
    const cubierto =
      viajeTieneMontoCliente({
        monto: c.monto,
        cantidadFactura: c.cantidad,
        precioUnitarioFactura: c.precioUnitario,
      }) || tieneFacturaVigente(c.facturaId, c.facturacionEstado);
    if (cubierto) {
      algunClienteCubierto = true;
    } else {
      todosClientesCubiertos = false;
    }
  }

  const faltaCliente = !todosClientesCubiertos;

  const tieneTransportistaExterno = Boolean(
    viaje.transportistaId?.trim() || viaje.transportistaEfectivoId?.trim(),
  );

  const transportistaCubierto =
    tieneTransportistaExterno &&
    (viajeTieneMontoTransportista(viaje) ||
      tieneLiquidacionVigente(viaje.liquidacionEstado, viaje.liquidacionesViaje));

  const faltaTransportista =
    tieneTransportistaExterno && !transportistaCubierto;

  const valorizado = !faltaCliente && !faltaTransportista;

  let estado: NivelValorizacionViaje;
  if (valorizado) {
    estado = "valorizado";
  } else if (algunClienteCubierto || transportistaCubierto) {
    estado = "parcial";
  } else {
    estado = "no_valorizado";
  }

  let mensajePendiente: string | null = null;
  if (faltaCliente && faltaTransportista) {
    mensajePendiente =
      "Faltan cargar los montos del cliente y del transportista";
  } else if (faltaCliente) {
    mensajePendiente = "Falta cargar el monto del cliente";
  } else if (faltaTransportista) {
    mensajePendiente = "Falta cargar el monto del transportista";
  }

  return {
    estado,
    valorizado,
    faltaCliente,
    faltaTransportista,
    tieneTransportistaExterno,
    mensajePendiente,
  };
}

/**
 * Determina si un viaje cumple las condiciones para pasar automáticamente a `finalizado`:
 * - Con `etapaManual = true`: nunca finaliza solo (lo manual pisa las reglas automáticas).
 * - Con `mostrarValorizado = false`: finaliza cuando tiene fecha de descarga y llegó (tenga o no montos).
 * - Con `mostrarValorizado = true`: finaliza cuando está valorizado y llegó la fecha de descarga
 *   (o la fecha de carga si no tiene fecha de descarga).
 */
export function correspondeAutoFinalizarViaje(
  input: AutoFinalizacionViajeInput,
): boolean {
  if (input.etapaManual) return false;
  const ahora = input.ahora ?? new Date();
  const cargaLlegada = input.fechaCarga != null && input.fechaCarga <= ahora;
  const descargaLlegada =
    input.fechaDescarga != null && input.fechaDescarga <= ahora;

  if (!input.mostrarValorizado) {
    return descargaLlegada;
  }

  if (!input.valorizado) return false;
  if (input.fechaDescarga != null) {
    return descargaLlegada;
  }
  return cargaLlegada;
}

/**
 * Resuelve la etapa resultante por reglas automáticas (fechas y valorización).
 * Respeta viajes ya finalizados o cancelados, y mantiene `pendiente -> en_curso`
 * cuando la fecha de carga o descarga ya llegó.
 */
export function resolverEtapaAutomaticaViaje(
  input: AutoFinalizacionViajeInput & { etapaActual: ViajeEtapa },
): ViajeEtapa {
  const { etapaActual, fechaCarga, fechaDescarga } = input;
  if (etapaActual === "finalizado" || etapaActual === "cancelado") {
    return etapaActual;
  }

  const ahora = input.ahora ?? new Date();
  const cargaLlegada = fechaCarga != null && fechaCarga <= ahora;
  const descargaLlegada = fechaDescarga != null && fechaDescarga <= ahora;

  if (correspondeAutoFinalizarViaje({ ...input, ahora })) {
    return "finalizado";
  }

  if (etapaActual === "pendiente" && (cargaLlegada || descargaLlegada)) {
    return "en_curso";
  }

  return etapaActual;
}
