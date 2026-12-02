import type { Prisma } from '@prisma/client';
import type { ViajeFacturacionEstado, ViajeLiquidacionEstado } from './viaje-estados';
import {
  correspondeAutoFinalizarViaje,
  evaluarValorizacionViaje,
} from './viaje-valorizacion.util';

type Tx = Prisma.TransactionClient;

type CamposJson = Record<string, { visible?: boolean }>;

/**
 * Lee si el tenant tiene activado el seguimiento de valorización (`valorizacion`)
 * dentro de una transacción Prisma, siguiendo la misma prioridad que TenantFieldConfigService.
 */
async function isValorizacionActivaEnTx(tx: Tx, tenantId: string): Promise<boolean> {
  if (!tx.tenantFieldConfig?.findMany) return false;
  const rows = await tx.tenantFieldConfig.findMany({
    where: { tenantId, modulo: 'viajes' },
    select: { formulario: true, campos: true },
  });
  const compartida = rows.find((r) => r.formulario === 'viajes_compartidos');
  const valorCompartido = (compartida?.campos as CamposJson | undefined)?.valorizacion?.visible;
  if (typeof valorCompartido === 'boolean') return valorCompartido;
  for (const form of ['alta_viaje', 'edicion_viaje', 'detalle_viaje']) {
    const row = rows.find((r) => r.formulario === form);
    const val = (row?.campos as CamposJson | undefined)?.valorizacion?.visible;
    if (typeof val === 'boolean') return val;
  }
  return false;
}

/**
 * Si el tenant tiene "mostrar valorizado" activo y al asociarse una factura o
 * liquidación el viaje quedó valorizado y ya cumple la fecha correspondiente,
 * pasa automáticamente a `finalizado` (siempre que no tenga `etapaManual = true`).
 */
async function evaluarAutoFinalizacionTrasComprobante(
  tx: Tx,
  tenantId: string,
  viajeId: string,
): Promise<void> {
  const mostrarValorizado = await isValorizacionActivaEnTx(tx, tenantId);
  if (!mostrarValorizado) return;

  const viaje = await tx.viaje.findFirst({
    where: { id: viajeId, tenantId },
    select: {
      id: true,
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
      clientesViaje: {
        where: { tenantId },
        select: {
          monto: true,
          cantidad: true,
          precioUnitario: true,
          facturaId: true,
          facturacionEstado: true,
        },
      },
    },
  });
  if (!viaje || viaje.etapa === 'finalizado' || viaje.etapa === 'cancelado' || viaje.etapaManual) {
    return;
  }

  const valorizacion = evaluarValorizacionViaje(viaje);
  const ahora = new Date();
  if (
    correspondeAutoFinalizarViaje({
      mostrarValorizado: true,
      valorizado: valorizacion.valorizado,
      fechaCarga: viaje.fechaCarga,
      fechaDescarga: viaje.fechaDescarga,
      etapaManual: viaje.etapaManual,
      ahora,
    })
  ) {
    await tx.viaje.updateMany({
      where: { id: viajeId, tenantId, etapaManual: false },
      data: { etapa: 'finalizado', fechaFinalizado: ahora },
    });
  }
}

/**
 * Mapea el `arcaEstado` de la factura vinculada al indicador de facturación del viaje.
 * Tenant sin integración ARCA: se ignora `arcaEstado` por completo (no debería tener
 * ninguno seteado en operación normal, pero si quedó algo de datos de prueba o el
 * módulo se desactivó después, no debe filtrarse ningún estado de AFIP) — el indicador
 * queda simple (sin_facturar/facturado/cobrado). Tenant con ARCA: `arcaEstado === null`
 * significa que la factura todavía no se emitió → `borrador` hasta el primer intento
 * de emisión. Excepción: si tiene `numero` cargado es un comprobante MANUAL (ej. cargado
 * antes de que el tenant activara ARCA) → cuenta como facturado. Con ARCA el número no
 * se carga a mano: lo asigna AFIP al autorizar (y para entonces `arcaEstado` ya no es null).
 * Una factura `manual` (hecha por fuera del sistema) se trata como en una empresa sin ARCA.
 */
export function mapFacturacionEstado(
  factura: { arcaEstado: string | null; numero?: string | null; manual?: boolean | null } | null,
  cobrado: boolean,
  tieneArca: boolean,
): ViajeFacturacionEstado {
  if (!factura) return 'sin_facturar';
  if (tieneArca && !factura.manual) {
    if (factura.arcaEstado === 'pendiente_cae') return 'esperando_afip';
    if (factura.arcaEstado === 'error') return 'error_afip';
    if (factura.arcaEstado === 'anulado') return 'anulado';
    if (factura.arcaEstado == null && !factura.numero?.trim()) return 'borrador';
  }
  return cobrado ? 'cobrado' : 'facturado';
}

/**
 * Mapea el `estado` de una liquidación al indicador de liquidación del viaje.
 * Tenant sin integración ARCA: la liquidación es un registro manual (nunca pasa por
 * `pendiente_cae`/`autorizado`/`error` — queda en `borrador` para siempre, ver
 * `CrearLiquidacionManualModal` con `hasArca=false`), así que un `borrador` ahí
 * significa "ya se cargó", no "esperando AFIP". Tenant con ARCA: se usa el ciclo de
 * vida completo del comprobante. Excepción: una liquidación `manual` (monotributista en
 * empresa con ARCA) no se emite, así que se trata igual que en una empresa sin ARCA.
 */
export function mapLiquidacionEstado(
  estado: string | null,
  tieneArca: boolean,
  manual = false,
): ViajeLiquidacionEstado {
  if (estado == null) return 'sin_liquidar';
  if (estado === 'anulado') return 'anulado';
  if (!tieneArca || manual) return 'liquidado';
  if (estado === 'borrador') return 'borrador';
  if (estado === 'pendiente_cae') return 'esperando_afip';
  // pendiente_anulacion (método manual, ver Tenant.liquidacionAnulacionMetodo): la
  // liquidación sigue vigente hasta que se confirma la anulación — mismo indicador que
  // 'autorizado', el viaje NO queda disponible para re-liquidar todavía.
  if (estado === 'autorizado' || estado === 'pendiente_anulacion') return 'liquidado';
  if (estado === 'error') return 'error_afip';
  return 'sin_liquidar';
}

/**
 * Recalcula `facturacionEstado` de un viaje a partir de la factura vinculada
 * (via `facturaId`) y si ya se registró cobro completo. Una factura anulada
 * dejar de "contar" automáticamente: el indicador pasa a `anulado`, que —
 * junto con `sin_facturar` — deja al viaje disponible para re-facturar.
 */
export async function syncFacturacionEstadoViaje(
  tx: Tx,
  tenantId: string,
  viajeId: string,
  opts: { cobrado?: boolean; facturaId?: string } = {},
): Promise<void> {
  const viaje = await tx.viaje.findFirst({
    where: { id: viajeId, tenantId },
    select: {
      id: true,
      etapa: true,
      facturacionEstado: true,
      facturaId: true,
      factura: { select: { arcaEstado: true, numero: true, manual: true } },
      tenant: { select: { modules: true } },
      clientesViaje: {
        select: {
          id: true,
          facturaId: true,
          facturacionEstado: true,
          factura: { select: { arcaEstado: true, numero: true, manual: true } },
        },
      },
    },
  });
  if (!viaje) return;

  const tieneArca = viaje.tenant.modules.includes('emision-facturas-arca');
  const cobrado =
    opts.facturaId && opts.facturaId === viaje.facturaId && opts.cobrado !== undefined
      ? opts.cobrado
      : opts.cobrado ?? viaje.facturacionEstado === 'cobrado'; // fallback si no mandaron facturaId pero sí cobrado
  
  const next = mapFacturacionEstado(viaje.factura, cobrado, tieneArca);
  if (next !== viaje.facturacionEstado) {
    await tx.viaje.update({
      where: { id: viajeId },
      data: { facturacionEstado: next },
    });
  }

  let algunClienteConFactura = false;
  for (const vc of viaje.clientesViaje) {
    const vcCobrado =
      opts.facturaId && opts.facturaId === vc.facturaId && opts.cobrado !== undefined
        ? opts.cobrado
        : vc.facturacionEstado === 'cobrado';
        
    const nextVc = mapFacturacionEstado(vc.factura, vcCobrado, tieneArca);
    if (nextVc !== vc.facturacionEstado) {
      await tx.viajeCliente.update({
        where: { id: vc.id },
        data: { facturacionEstado: nextVc },
      });
    }
    if (nextVc !== 'sin_facturar' && nextVc !== 'anulado' && nextVc !== 'error_afip') {
      algunClienteConFactura = true;
    }
  }

  if (
    (next !== 'sin_facturar' && next !== 'anulado' && next !== 'error_afip') ||
    algunClienteConFactura
  ) {
    await evaluarAutoFinalizacionTrasComprobante(tx, tenantId, viajeId);
  }
}

export async function syncFacturacionEstadoViajes(
  tx: Tx,
  tenantId: string,
  viajeIds: string[],
  opts: { cobrado?: boolean; facturaId?: string } = {},
): Promise<void> {
  for (const id of viajeIds) {
    await syncFacturacionEstadoViaje(tx, tenantId, id, opts);
  }
}

/**
 * Recalcula `liquidacionEstado` de un viaje a partir de la liquidación activa
 * más reciente vinculada (`LiquidacionViaje`). Ignora liquidaciones anuladas
 * salvo que sea la única existente (para poder mostrar "Anulado" en vez de
 * "Sin liquidar" cuando corresponde). `null` solo si el viaje no tiene
 * transportista externo — eso sí es "no aplica" independientemente de ARCA.
 * Tenants sin `emision-liquido-producto-arca` SÍ pueden tener liquidaciones reales (registro
 * manual vía `CrearLiquidacionManualModal` con `hasArca=false`), así que no hay
 * que nulear el indicador para ellos - `mapLiquidacionEstado` ya se encarga de
 * no exponer sub-estados de AFIP cuando `tieneArca` es falso.
 */
export async function syncLiquidacionEstadoViaje(
  tx: Tx,
  tenantId: string,
  viajeId: string,
): Promise<void> {
  const viaje = await tx.viaje.findFirst({
    where: { id: viajeId, tenantId },
    select: {
      id: true,
      transportistaId: true,
      liquidacionEstado: true,
      liquidacionesViaje: {
        select: { liquidacion: { select: { estado: true, manual: true, updatedAt: true } } },
      },
      tenant: { select: { modules: true } },
    },
  });
  if (!viaje) return;

  if (!viaje.transportistaId?.trim()) {
    if (viaje.liquidacionEstado !== null) {
      await tx.viaje.update({ where: { id: viajeId }, data: { liquidacionEstado: null } });
    }
    return;
  }

  const tieneArca = viaje.tenant.modules.includes('emision-liquido-producto-arca');
  const activa = viaje.liquidacionesViaje
    .map((lv) => lv.liquidacion)
    .filter((l) => l.estado !== 'anulado')
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0];

  const masReciente = viaje.liquidacionesViaje
    .map((lv) => lv.liquidacion)
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0];

  const elegida = activa ?? masReciente;
  const next = mapLiquidacionEstado(elegida?.estado ?? null, tieneArca, elegida?.manual);
  if (next !== viaje.liquidacionEstado) {
    await tx.viaje.update({ where: { id: viajeId }, data: { liquidacionEstado: next } });
  }

  if (next !== 'sin_liquidar' && next !== 'anulado' && next !== 'error_afip') {
    await evaluarAutoFinalizacionTrasComprobante(tx, tenantId, viajeId);
  }
}

export async function syncLiquidacionEstadoViajes(
  tx: Tx,
  tenantId: string,
  viajeIds: string[],
): Promise<void> {
  for (const id of viajeIds) {
    await syncLiquidacionEstadoViaje(tx, tenantId, id);
  }
}
