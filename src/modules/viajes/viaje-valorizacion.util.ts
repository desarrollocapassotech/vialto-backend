import { numeroVisibleViaje } from "./viaje-numero-visible.util";

export interface ViajeValorizacionInput {
  monto?: number | null;
  cantidadFactura?: number | null;
  precioUnitarioFactura?: number | null;
  transportistaId?: string | null;
  transportistaEfectivoId?: string | null;
  precioTransportistaExterno?: number | null;
  cantidadTransportista?: number | null;
  precioUnitarioTransportista?: number | null;
  clientesViaje?: Array<{
    monto?: number | null;
    cantidad?: number | null;
    precioUnitario?: number | null;
  }>;
}

export interface EstadoValorizacionViaje {
  valorizado: boolean;
  faltaCliente: boolean;
  faltaTransportista: boolean;
  mensajePendiente: string | null;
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

export function evaluarValorizacionViaje(
  viaje: ViajeValorizacionInput,
): EstadoValorizacionViaje {
  let faltaCliente = !viajeTieneMontoCliente(viaje);

  if (
    !faltaCliente &&
    Array.isArray(viaje.clientesViaje) &&
    viaje.clientesViaje.length > 0
  ) {
    const algunClienteSinMonto = viaje.clientesViaje.some(
      (c) =>
        !viajeTieneMontoCliente({
          monto: c.monto,
          cantidadFactura: c.cantidad,
          precioUnitarioFactura: c.precioUnitario,
        }),
    );
    if (algunClienteSinMonto) {
      faltaCliente = true;
    }
  }

  const tieneTransportistaExterno = Boolean(
    viaje.transportistaId?.trim() || viaje.transportistaEfectivoId?.trim(),
  );

  const faltaTransportista =
    tieneTransportistaExterno && !viajeTieneMontoTransportista(viaje);

  const valorizado = !faltaCliente && !faltaTransportista;

  let mensajePendiente: string | null = null;
  if (faltaCliente && faltaTransportista) {
    mensajePendiente = "Faltan cargar los montos del cliente y del transportista";
  } else if (faltaCliente) {
    mensajePendiente = "Falta cargar el monto del cliente";
  } else if (faltaTransportista) {
    mensajePendiente = "Falta cargar el monto del transportista";
  }

  return {
    valorizado,
    faltaCliente,
    faltaTransportista,
    mensajePendiente,
  };
}

