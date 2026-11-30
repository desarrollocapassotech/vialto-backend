import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type MovimientoCuentaCorriente } from '@prisma/client';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { FacturacionService } from '../facturacion/facturacion.service';
import { ViajesService } from '../viajes/viajes.service';

import { CreateMovimientoCcDto } from './dto/create-movimiento-cc.dto';
import { ImportarAfipDto } from './dto/importar-afip.dto';
import { UpdateMovimientoCcDto } from './dto/update-movimiento-cc.dto';
import { RegistrarPagoDto } from './dto/registrar-pago.dto';
import { ExportarMovimientosQueryDto } from './dto/exportar-movimientos-query.dto';
import { CreateImputacionCcDto } from './dto/create-imputacion-cc.dto';
import { CreateImputacionMultipleCcDto } from './dto/create-imputacion-multiple-cc.dto';
import { repartirImputacion } from './imputacion-reparto.util';
import { saldosPorContraparte } from './saldos-por-contraparte.util';
import { sincronizarCargoLiquidacionCc } from '../liquidaciones-arca/liquidacion-cuenta-corriente';
import {
  actualizarEntradaPagoDeViaje,
  quitarEntradaPagoDeViaje,
} from '../viajes/viaje-pago-cuenta-corriente';
import {
  cuentaEnHistorialCc,
  signoHistorialCc,
} from '../../shared/cuenta-corriente/movimiento-cc.util';
import {
  type CompraViajeInput,
  guardarViajesDeCompra,
  netoCompra,
  normalizarRepartoCompra,
  reescalarReparto,
  reflejarCompraEnViajes,
  viajesDeCompra,
} from '../../shared/cuenta-corriente/compra-viajes';
import { fechaCalendarioAr } from '../../shared/util/fecha-ar.util';
import { resolverComprobanteManual } from '../../shared/util/comprobante-manual.util';
import {
  siguienteNumeroInterno,
  siguienteNumeroOrdenPago,
} from '../../shared/util/numero-interno.util';
import {
  importeTotalConIvaPorTramo,
  ivaMontoDeTramos,
  roundMoney2,
} from '../../shared/util/factura-estado-lectura';

const EPS = 1e-6;

/**
 * Imputar/deshacer una imputación puede encadenar la sincronización completa con
 * Facturación (`registrarPagoDesdeCuentaCorriente` → `syncViajesEstadoTrasPago` →
 * `syncFacturacionEstadoViajes`, que recorre todos los viajes de la factura) y con
 * `Viaje.pagosTransportista` — el default de Prisma (5s) no alcanza. Mismo valor que
 * `FACTURA_INTERACTIVE_TX`/`VIAJE_INTERACTIVE_TX` en sus respectivos services.
 */
const CC_INTERACTIVE_TX = { timeout: 20_000, maxWait: 10_000 } as const;

type ContraparteInput = { clienteId?: string | null; proveedorId?: string | null };

@Injectable()
export class CuentaCorrienteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly facturacion: FacturacionService,
    private readonly viajes: ViajesService,
  ) {}

  /**
   * Valida que se indique exactamente un cliente O un proveedor (nunca ambos, nunca ninguno),
   * que pertenezca al tenant, y devuelve su condición de pago para calcular vencimientos.
   */
  private async assertContraparte(tenantId: string, params: ContraparteInput) {
    const clienteId = params.clienteId ?? null;
    const proveedorId = params.proveedorId ?? null;
    if (!!clienteId === !!proveedorId) {
      throw new BadRequestException(
        'Debe indicar exactamente un cliente o un proveedor',
      );
    }
    if (clienteId) {
      const c = await this.prisma.cliente.findFirst({
        where: { id: clienteId, tenantId },
      });
      if (!c) throw new BadRequestException('Cliente inválido');
      return { contraparteId: clienteId, condicionPagoDias: c.condicionPagoDias };
    }
    const p = await this.prisma.transportista.findFirst({
      where: { id: proveedorId!, tenantId },
    });
    if (!p) throw new BadRequestException('Proveedor inválido');
    return { contraparteId: proveedorId!, condicionPagoDias: p.condicionPagoDias };
  }

  private normalizeImporte(importe: number) {
    if (importe <= 0) {
      throw new BadRequestException('El importe debe ser mayor a 0');
    }
    return importe;
  }

  /**
   * IVA de una venta/compra manual: el movimiento se registra por el total (neto + IVA)
   * y se guarda el detalle para consulta. Cobros/pagos no llevan IVA. null = sin IVA.
   */
  private calcularIva(tipo: string, neto: number, ivaPct?: number | null) {
    if (ivaPct == null || ivaPct <= 0) return null;
    if (tipo !== 'cargo') {
      throw new BadRequestException('Los cobros y pagos no llevan IVA');
    }
    // Misma cuenta que el IVA de cabecera de una factura (redondeo a 2 decimales).
    const base = roundMoney2(neto);
    return {
      pct: ivaPct,
      monto: ivaMontoDeTramos(base, [], ivaPct),
      total: importeTotalConIvaPorTramo(base, [], ivaPct),
    };
  }

  /**
   * Venta/compra manual cargada por líneas, como una factura: cada línea con su importe
   * neto y su IVA. Misma cuenta que el pie de Facturas (`computeFacturaTotalesFromBases`
   * del front): base agrupada por alícuota y el IVA redondeado por alícuota.
   */
  private calcularLineas(tipo: string, lineas: { descripcion: string; importe: number; ivaPct: number }[]) {
    if (tipo !== 'cargo') {
      throw new BadRequestException('Los cobros y pagos no llevan líneas');
    }
    if (lineas.length === 0) {
      throw new BadRequestException('Agregá al menos una línea con importe');
    }
    const normalizadas = lineas.map((l) => {
      const descripcion = l.descripcion?.trim() ?? '';
      if (!descripcion) {
        throw new BadRequestException('Todas las líneas necesitan una descripción');
      }
      return {
        descripcion,
        importe: roundMoney2(this.normalizeImporte(l.importe)),
        ivaPct: l.ivaPct,
      };
    });
    const basePorPct = new Map<number, number>();
    for (const l of normalizadas) {
      basePorPct.set(l.ivaPct, roundMoney2((basePorPct.get(l.ivaPct) ?? 0) + l.importe));
    }
    let neto = 0;
    let ivaMonto = 0;
    for (const [pct, base] of basePorPct) {
      neto = roundMoney2(neto + base);
      ivaMonto = roundMoney2(ivaMonto + roundMoney2((base * pct) / 100));
    }
    const pcts = [...basePorPct.keys()];
    return {
      lineas: normalizadas,
      neto,
      // Con alícuotas distintas no hay un único %: el detalle queda en `lineas`.
      ivaPct: pcts.length === 1 ? pcts[0] : null,
      ivaMonto,
      total: roundMoney2(neto + ivaMonto),
    };
  }

  /**
   * Concepto de los movimientos manuales (el front lo muestra como "Tipo"): siempre
   * automático, en lenguaje comercial (venta/cobro del lado cliente, compra/pago del
   * lado proveedor) en vez de la jerga contable "cargo"/"cobranza".
   */
  private defaultConcepto(tipo: string, esCliente: boolean): string {
    if (esCliente) return tipo === 'pago' ? 'COBRO' : 'VENTA';
    return tipo === 'pago' ? 'PAGO' : 'COMPRA';
  }

  /**
   * El vencimiento de una venta/compra no puede ser anterior a su fecha. Se comparan días
   * calendario de Argentina (`fechaCalendarioAr`), así una fecha con hora no corre el día.
   */
  private assertVencimientoNoAnterior(fecha: Date | string, vencimiento: Date | string | null | undefined) {
    if (!vencimiento) return;
    const dia = (d: Date | string) => fechaCalendarioAr(d instanceof Date ? d.toISOString() : d).getTime();
    if (dia(vencimiento) < dia(fecha)) {
      throw new BadRequestException('El vencimiento no puede ser anterior a la fecha del comprobante');
    }
  }

  private resolveFechaVencimiento(
    fecha: Date,
    condicionPagoDias: number | null,
    override?: string,
  ): Date | null {
    if (override) return new Date(override);
    if (condicionPagoDias == null) return null;
    const v = new Date(fecha);
    v.setDate(v.getDate() + condicionPagoDias);
    return v;
  }

  private async assertSinImputaciones(
    mov: { id: string; tipo: string },
    accion: string,
  ) {
    const count = await this.prisma.imputacionCuentaCorriente.count({
      where: mov.tipo === 'pago' ? { pagoId: mov.id } : { cargoId: mov.id },
    });
    if (count > 0) {
      throw new BadRequestException(
        `No se puede ${accion} un movimiento con imputaciones registradas. Elimine primero las imputaciones.`,
      );
    }
  }

  async findAll(
    tenantId: string,
    filtros: {
      clienteId?: string;
      proveedorId?: string;
      estado?: string;
      desde?: string;
      hasta?: string;
    },
  ) {
    const facturasConArca = await this.tieneEmisionFacturasArca(tenantId);
    const rows = await this.prisma.movimientoCuentaCorriente.findMany({
      where: {
        tenantId,
        ...(filtros.clienteId ? { clienteId: filtros.clienteId } : {}),
        ...(filtros.proveedorId ? { proveedorId: filtros.proveedorId } : {}),
        // "estado" es ambiguo a propósito: un cargo lo tiene en estadoDisponibilidad,
        // un pago en estadoImputacion — filtrar por cualquiera de los dos cubre "mostrame
        // todo lo pendiente" sin que el usuario tenga que saber cuál campo mirar.
        ...(filtros.estado
          ? { OR: [{ estadoDisponibilidad: filtros.estado }, { estadoImputacion: filtros.estado }] }
          : {}),
        ...(filtros.desde || filtros.hasta
          ? {
              fecha: {
                ...(filtros.desde ? { gte: new Date(filtros.desde) } : {}),
                ...(filtros.hasta ? { lte: new Date(filtros.hasta) } : {}),
              },
            }
          : {}),
      },
      include: {
        imputacionesComoCargo: { select: { importe: true } },
        imputacionesComoPago: { select: { id: true, importe: true, cargoId: true } },
        // VTO-431: vínculo entre el movimiento anulado y su crédito de anulación, para mostrarlos juntos.
        anuladoPor: { select: { id: true, fecha: true } },
        anulaMovimiento: { select: { id: true, fecha: true, concepto: true } },
        // Clips de la columna Comprobante (mismo criterio que las grillas de Facturas y
        // Liquidaciones): adjunto o PDF de ARCA, y el de su anulación.
        factura: {
          select: {
            cae: true,
            comprobanteUrl: true,
            arcaEstado: true,
            manual: true,
            anulacionCae: true,
            notaCreditoUrl: true,
            // Columna Viaje (pedido de LSF, nov 2026).
            viajes: {
              where: { tenantId },
              orderBy: { createdAt: 'asc' },
              select: { numero: true, numeroIdentificacionPersonalizado: true },
            },
          },
        },
        liquidacion: {
          select: {
            cbteNro: true,
            comprobanteUrl: true,
            estado: true,
            anulacionMetodo: true,
            anulacionCae: true,
            anulacionManualComprobanteUrl: true,
            viajes: {
              where: { tenantId },
              orderBy: { id: 'asc' },
              select: {
                viaje: { select: { numero: true, numeroIdentificacionPersonalizado: true } },
              },
            },
          },
        },
        // Pago al transportista cargado desde un viaje.
        viaje: { select: { numero: true, numeroIdentificacionPersonalizado: true } },
        // Compra vinculada a viajes (opcional): reparto del neto por viaje.
        viajesCompra: {
          orderBy: { createdAt: 'asc' },
          select: {
            viajeId: true,
            importe: true,
            viaje: {
              select: {
                numero: true,
                numeroIdentificacionPersonalizado: true,
                fechaCarga: true,
                origen: true,
                destino: true,
                cliente: { select: { nombre: true } },
              },
            },
          },
        },
      },
      // Por fecha del movimiento, más reciente primero (fecha del comprobante en
      // facturas/liquidaciones, del pago en cobros/pagos; pedido de LSF, nov 2026). A igual
      // fecha, orden de carga. Antes era solo orden de carga.
      orderBy: [{ fecha: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      take: 500,
    });

    // "Saldo" de la línea: lo que todavía no se resolvió de ESE movimiento puntual
    // (un cargo, cuánto le falta cobrar/pagar; un pago, cuánto le falta imputar) —
    // no confundir con el saldo acumulado de la cuenta completa.
    // Viajes por movimiento (columna Viaje): los de su factura, liquidación o compra, o el
    // viaje del que salió un pago al transportista. Una anulación toma los del original.
    const idViaje = (v: { numero: string; numeroIdentificacionPersonalizado: string | null }) =>
      v.numeroIdentificacionPersonalizado?.trim() || v.numero;
    const viajesDeFila = (r: (typeof rows)[number]): string[] => {
      const ids = [
        ...(r.factura?.viajes ?? []).map(idViaje),
        ...(r.liquidacion?.viajes ?? []).map((lv) => idViaje(lv.viaje)),
        ...r.viajesCompra.map((vc) => idViaje(vc.viaje)),
      ];
      if (ids.length === 0 && r.viaje) ids.push(idViaje(r.viaje));
      return [...new Set(ids)];
    };
    const viajesPorId = new Map(rows.map((r) => [r.id, viajesDeFila(r)]));

    return rows.map(({ imputacionesComoCargo, imputacionesComoPago, factura, liquidacion, viajesCompra, viaje: _viaje, ...m }) => {
      const imputado =
        m.tipo === 'cargo'
          ? imputacionesComoCargo.reduce((s, i) => s + i.importe, 0)
          : imputacionesComoPago.reduce((s, i) => s + i.importe, 0);
      // Un cargo anulado ya no tiene nada pendiente, y un crédito de anulación ya está
      // aplicado a su original.
      const anulado =
        m.tipo === 'credito' || (m.tipo === 'cargo' && m.estadoDisponibilidad === 'anulado');
      return {
        ...m,
        pendiente: anulado ? 0 : Math.max(m.importe - imputado, 0),
        // Cargos a los que está imputado un cobro/pago (para mostrar su comprobante y
        // abrir la factura/liquidación cobrada cuando es uno solo).
        cargosImputadosIds: [...new Set(imputacionesComoPago.map((i) => i.cargoId))],
        // Cuánto de este cobro/pago se aplicó a cada cargo (detalle "Ver imputaciones"), con
        // el id de la imputación para poder deshacerla (hay una sola por par pago/cargo).
        imputacionesPorCargo: imputacionesComoPago.map((i) => ({
          imputacionId: i.id,
          cargoId: i.cargoId,
          importe: roundMoney2(i.importe),
        })),
        comprobanteEditable: this.comprobanteEditable(
          m,
          liquidacion?.cbteNro ?? null,
          facturasConArca && !factura?.manual,
        ),
        vencimientoEditable: this.vencimientoEditable(m),
        viajesReferencia:
          (viajesPorId.get(m.id) ?? []).length > 0 || !m.anulaMovimientoId
            ? (viajesPorId.get(m.id) ?? [])
            : (viajesPorId.get(m.anulaMovimientoId) ?? []),
        facturaComprobantes: factura
          ? (({ viajes: _v, ...resto }) => resto)(factura)
          : null,
        liquidacionComprobantes: liquidacion
          ? (({ viajes: _v, ...resto }) => resto)(liquidacion)
          : null,
        viajesCompra: viajesCompra.map(({ viajeId, importe, viaje }) => ({
          viajeId,
          importe: roundMoney2(importe),
          numero: viaje.numeroIdentificacionPersonalizado || viaje.numero,
          fechaCarga: viaje.fechaCarga,
          origen: viaje.origen,
          destino: viaje.destino,
          cliente: viaje.cliente?.nombre ?? null,
        })),
      };
    });
  }

  /**
   * Viajes para vincular a una compra: los más recientes (o los que coinciden con `q` en
   * número, ID propio, cliente, origen o destino). Para el selector de "Nueva compra".
   */
  async viajesParaCompra(tenantId: string, q?: string) {
    const texto = q?.trim();
    const rows = await this.prisma.viaje.findMany({
      where: {
        tenantId,
        etapa: { not: 'cancelado' },
        ...(texto
          ? {
              OR: [
                { numero: { contains: texto, mode: 'insensitive' } },
                { numeroIdentificacionPersonalizado: { contains: texto, mode: 'insensitive' } },
                { origen: { contains: texto, mode: 'insensitive' } },
                { destino: { contains: texto, mode: 'insensitive' } },
                { cliente: { nombre: { contains: texto, mode: 'insensitive' } } },
              ],
            }
          : {}),
      },
      orderBy: [{ fechaCarga: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
      take: 50,
      select: {
        id: true,
        numero: true,
        numeroIdentificacionPersonalizado: true,
        fechaCarga: true,
        origen: true,
        destino: true,
        cliente: { select: { nombre: true } },
      },
    });
    return rows.map((v) => ({
      viajeId: v.id,
      numero: v.numeroIdentificacionPersonalizado || v.numero,
      fechaCarga: v.fechaCarga,
      origen: v.origen,
      destino: v.destino,
      cliente: v.cliente?.nombre ?? null,
    }));
  }

  /** Con ARCA el número de una factura lo asigna AFIP al emitir (mismo criterio que Facturas). */
  private async tieneEmisionFacturasArca(tenantId: string): Promise<boolean> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { clerkOrgId: tenantId },
      select: { modules: true },
    });
    return (tenant?.modules ?? []).some((m) => m.toLowerCase() === 'emision-facturas-arca');
  }

  /**
   * ¿Se puede cargar/corregir el vencimiento desde Cuenta corriente? En una venta de
   * factura (se guarda en la factura, igual que editándola desde Facturas), en una compra
   * de liquidación (con o sin ARCA: el número del CVLP no se toca, pero cuándo se le paga
   * al proveedor sí) o en una venta/compra manual.
   */
  private vencimientoEditable(m: { tipo: string; origen: string; estadoDisponibilidad: string }) {
    if (m.tipo !== 'cargo' || m.estadoDisponibilidad === 'anulado') return false;
    return ['manual', 'factura', 'liquidacion'].includes(m.origen);
  }

  /**
   * ¿Se puede cargar/corregir el N° de comprobante desde Cuenta corriente? En una venta de
   * factura sin ARCA (con ARCA lo asigna AFIP), en una compra de liquidación sin CVLP (el
   * número es el de la factura del proveedor), en una venta/compra manual o en un
   * cobro/pago manual (su recibo / orden de pago, para completar los cargados sin número).
   */
  private comprobanteEditable(
    m: {
      tipo: string;
      origen: string;
      estadoDisponibilidad: string;
      liquidacionId: string | null;
      facturaId: string | null;
    },
    cbteNroLiquidacion: number | null,
    facturasConArca: boolean,
  ): boolean {
    if (m.estadoDisponibilidad === 'anulado') return false;
    if (m.tipo === 'pago') return m.origen === 'manual';
    if (m.tipo !== 'cargo') return false;
    if (m.origen === 'manual') return true;
    if (m.origen === 'factura') return !!m.facturaId && !facturasConArca;
    return m.origen === 'liquidacion' && !!m.liquidacionId && cbteNroLiquidacion == null;
  }

  /**
   * Carga o corrige el N° de comprobante y/o el vencimiento desde Cuenta corriente (cada
   * uno solo si viene en el dto). El dato vive en el comprobante de origen y el movimiento
   * se refresca desde ahí, así nunca quedan dos valores distintos:
   * - factura: número y vencimiento se guardan en la factura (`updateFactura`, el mismo
   *   camino que editarla desde Facturas, que valida el número único y resincroniza el cargo);
   * - liquidación: el número va a `numeroComprobanteProveedor` (el mismo campo que se edita
   *   desde Liquidaciones); el vencimiento se guarda en el movimiento (la liquidación no
   *   tiene uno propio y el sync no lo pisa);
   * - venta/compra manual: todo en el movimiento.
   */
  async actualizarComprobante(
    tenantId: string,
    id: string,
    dto: {
      numeroComprobante?: string | null;
      fechaVencimiento?: string | null;
      comprobanteUrl?: string | null;
    },
  ) {
    const mov = await this.findOne(id, tenantId);
    const liquidacion = mov.liquidacionId
      ? await this.prisma.liquidacion.findFirst({
          where: { id: mov.liquidacionId, tenantId },
          select: { id: true, cbteNro: true, manual: true },
        })
      : null;
    // Una factura manual (hecha por fuera del sistema) se trata como sin ARCA.
    const facturaManual =
      mov.origen === 'factura' && mov.facturaId
        ? (
            await this.prisma.factura.findFirst({
              where: { id: mov.facturaId, tenantId },
              select: { manual: true },
            })
          )?.manual === true
        : false;
    const facturasConArca =
      mov.origen === 'factura' && !facturaManual
        ? await this.tieneEmisionFacturasArca(tenantId)
        : false;

    if (
      dto.numeroComprobante !== undefined &&
      !this.comprobanteEditable(mov, liquidacion?.cbteNro ?? null, facturasConArca)
    ) {
      throw new BadRequestException(
        mov.origen === 'liquidacion'
          ? 'La liquidación se emitió con ARCA: su número es el del comprobante de AFIP.'
          : mov.origen === 'factura'
            ? 'El número de la factura lo asigna ARCA al emitirla.'
            : 'El comprobante de este movimiento no se puede editar.',
      );
    }
    if (dto.fechaVencimiento !== undefined && !this.vencimientoEditable(mov)) {
      throw new BadRequestException('El vencimiento de este movimiento no se puede editar.');
    }
    if (dto.fechaVencimiento) this.assertVencimientoNoAnterior(mov.fecha, dto.fechaVencimiento);
    // El archivo vive en la factura/liquidación; en un movimiento manual, en el movimiento.
    if (
      dto.comprobanteUrl !== undefined &&
      !this.comprobanteEditable(mov, liquidacion?.cbteNro ?? null, facturasConArca)
    ) {
      throw new BadRequestException('A este movimiento no se le puede adjuntar el comprobante.');
    }
    const comprobanteUrl =
      dto.comprobanteUrl !== undefined ? dto.comprobanteUrl?.trim() || null : undefined;

    if (mov.origen === 'factura' && mov.facturaId) {
      const numero = dto.numeroComprobante?.trim();
      if (dto.numeroComprobante !== undefined && !numero) {
        // Sin ARCA el número de la factura es obligatorio (mismo criterio que Facturas).
        throw new BadRequestException('Ingresá el número de la factura.');
      }
      await this.facturacion.updateFactura(mov.facturaId, tenantId, {
        ...(numero ? { numero } : {}),
        ...(dto.fechaVencimiento !== undefined
          ? { fechaVencimiento: dto.fechaVencimiento ?? '' }
          : {}),
        // updateFactura toma '' como "quitar el adjunto".
        ...(comprobanteUrl !== undefined ? { comprobanteUrl: comprobanteUrl ?? '' } : {}),
      });
      return this.findOne(id, tenantId);
    }

    if (dto.fechaVencimiento !== undefined) {
      await this.prisma.movimientoCuentaCorriente.update({
        where: { id: mov.id },
        data: {
          fechaVencimiento: dto.fechaVencimiento ? fechaCalendarioAr(dto.fechaVencimiento) : null,
        },
      });
    }
    if (dto.numeroComprobante !== undefined) {
      const valor = dto.numeroComprobante?.trim() || null;
      if (!valor && mov.origen === 'manual') {
        throw new BadRequestException('Ingresá el número de comprobante');
      }
      if (liquidacion) {
        // Liquidación manual (ARCA): el número es obligatorio y se guarda también por separado
        // (tipo / punto de venta / número) para el Libro IVA.
        const cbte = liquidacion.manual ? resolverComprobanteManual({ numero: valor }) : null;
        await this.prisma.liquidacion.update({
          where: { id: liquidacion.id },
          data: {
            numeroComprobanteProveedor: cbte?.numero ?? valor,
            ...(cbte
              ? {
                  proveedorCbteTipo: cbte.cbteTipo,
                  proveedorPtoVenta: cbte.ptoVenta,
                  proveedorCbteNro: cbte.cbteNro,
                }
              : {}),
            updatedAt: new Date(),
          },
        });
        await sincronizarCargoLiquidacionCc(this.prisma, tenantId, liquidacion.id);
      } else {
        await this.prisma.movimientoCuentaCorriente.update({
          where: { id: mov.id },
          data: { numeroComprobante: valor },
        });
      }
    }
    if (comprobanteUrl !== undefined && liquidacion) {
      await this.prisma.liquidacion.update({
        where: { id: liquidacion.id },
        data: { comprobanteUrl, updatedAt: new Date() },
      });
    } else if (comprobanteUrl !== undefined && mov.origen === 'manual') {
      await this.prisma.movimientoCuentaCorriente.update({
        where: { id: mov.id },
        data: { comprobanteUrl },
      });
    }
    return this.findOne(id, tenantId);
  }

  /**
   * Tablero de cobranzas/pagos: cargos abiertos (pendiente/parcial) separados en
   * vencidos, próximos a vencer (dentro de `diasProximos`) y sin vencimiento
   * configurado, cada uno partido en "a cobrar" (cliente) / "a pagar" (proveedor).
   * El "pendiente" de cada cargo descuenta lo ya imputado — no es el importe bruto.
   */
  async tablero(tenantId: string, diasProximos = 15, desde?: string, hasta?: string) {
    // Hoy en Argentina a medianoche UTC, igual que `fechaVencimiento` (no la medianoche del server).
    const hoy = fechaCalendarioAr();
    const limite = new Date(hoy);
    limite.setUTCDate(limite.getUTCDate() + diasProximos);

    const cargosAbiertos = await this.prisma.movimientoCuentaCorriente.findMany({
      where: {
        tenantId,
        tipo: 'cargo',
        estadoDisponibilidad: { in: ['pendiente', 'parcial'] },
        // Filtro de período del dashboard: cargos GENERADOS dentro del rango elegido
        // (mismo criterio que "facturado en el período" de Financiero) — no cambia
        // qué es "vencido" (eso siempre es respecto a hoy), solo qué cargos entran.
        ...(desde || hasta
          ? {
              fecha: {
                ...(desde ? { gte: new Date(desde) } : {}),
                ...(hasta ? { lte: new Date(hasta) } : {}),
              },
            }
          : {}),
      },
      include: {
        cliente: { select: { id: true, nombre: true } },
        proveedor: { select: { id: true, nombre: true } },
        imputacionesComoCargo: { select: { importe: true } },
      },
      orderBy: { fechaVencimiento: 'asc' },
      take: 500,
    });

    const items = cargosAbiertos.map((c) => {
      const imputado = c.imputacionesComoCargo.reduce((s, i) => s + i.importe, 0);
      const vencido = c.fechaVencimiento != null && c.fechaVencimiento < hoy;
      return {
        id: c.id,
        contraparteId: c.contraparteId,
        contraparteNombre: c.cliente?.nombre ?? c.proveedor?.nombre ?? null,
        tipoContraparte: (c.clienteId ? 'cliente' : 'proveedor') as 'cliente' | 'proveedor',
        concepto: c.concepto,
        importe: c.importe,
        pendiente: Math.max(c.importe - imputado, 0),
        moneda: c.moneda,
        fecha: c.fecha,
        fechaVencimiento: c.fechaVencimiento,
        estadoDisponibilidad: c.estadoDisponibilidad,
        numeroComprobante: c.numeroComprobante,
        referencia: c.referencia,
        vencido,
      };
    });

    const porGrupo = (rows: typeof items) => ({
      cobrar: rows.filter((i) => i.tipoContraparte === 'cliente'),
      pagar: rows.filter((i) => i.tipoContraparte === 'proveedor'),
    });

    const vencidos = items.filter((i) => i.vencido);
    const proximosVencimientos = items.filter(
      (i) => !i.vencido && i.fechaVencimiento != null && i.fechaVencimiento <= limite,
    );
    const sinVencimiento = items.filter((i) => i.fechaVencimiento == null);

    // Totales = suma de los saldos de las cuentas (mismo cálculo que `saldoContraparte`),
    // así "Por cobrar" coincide con la suma de saldos de clientes y "Por pagar" con la de
    // proveedores. A la fecha y sin el período ni el `take` de las listas: los cobros a
    // cuenta (sin imputar) restan, igual que en el saldo de cada cliente.
    const [porCobrarPendiente, porPagarPendiente] = await Promise.all([
      this.saldosTotalesLado(tenantId, 'cliente'),
      this.saldosTotalesLado(tenantId, 'proveedor'),
    ]);

    return {
      vencidos: porGrupo(vencidos),
      proximosVencimientos: porGrupo(proximosVencimientos),
      sinVencimiento: porGrupo(sinVencimiento),
      totales: { porCobrarPendiente, porPagarPendiente },
    };
  }

  /**
   * Suma de saldos de todas las cuentas de un lado (clientes o proveedores), por moneda:
   * cargos − pagos sin lo anulado. Es exactamente la suma de `saldoContraparte` de cada
   * cuenta de ese lado (mantener ambos con el mismo criterio).
   */
  private async saldosTotalesLado(tenantId: string, lado: 'cliente' | 'proveedor') {
    const grouped = await this.prisma.movimientoCuentaCorriente.groupBy({
      by: ['moneda', 'tipo'],
      where: {
        tenantId,
        estadoDisponibilidad: { not: 'anulado' },
        ...(lado === 'cliente' ? { clienteId: { not: null } } : { proveedorId: { not: null } }),
      },
      _sum: { importe: true },
    });
    const porMoneda = new Map<string, number>();
    for (const row of grouped) {
      const importe = row._sum.importe ?? 0;
      if (row.tipo === 'cargo') porMoneda.set(row.moneda, (porMoneda.get(row.moneda) ?? 0) + importe);
      else if (row.tipo === 'pago') porMoneda.set(row.moneda, (porMoneda.get(row.moneda) ?? 0) - importe);
    }
    return Array.from(porMoneda.entries()).map(([moneda, total]) => ({
      moneda,
      total: roundMoney2(total),
    }));
  }

  async findOne(id: string, tenantId: string) {
    const row = await this.prisma.movimientoCuentaCorriente.findFirst({
      where: { id, tenantId },
    });
    if (!row) throw new NotFoundException('Movimiento no encontrado');
    return row;
  }

  /**
   * Ventas y compras manuales solo en empresas que no tienen el módulo que las genera:
   * con Facturación (manual o ARCA) las ventas salen únicamente de las facturas, y con
   * Liquidaciones (manual o ARCA) las compras salen únicamente de las liquidaciones — así
   * el mismo flete nunca se carga dos veces. Cobros y pagos manuales siempre se permiten.
   * Espejo del front: `ventasNacenDeFacturas`/`comprasNacenDeLiquidaciones` (lib/tenantModules.ts).
   */
  private async assertCargoManualPermitido(tenantId: string, dto: CreateMovimientoCcDto) {
    if (dto.tipo !== 'cargo') return;
    const tenant = await this.prisma.tenant.findUnique({
      where: { clerkOrgId: tenantId },
      select: { modules: true },
    });
    const modules = new Set((tenant?.modules ?? []).map((m) => m.toLowerCase()));
    if (dto.clienteId && (modules.has('facturacion') || modules.has('emision-facturas-arca'))) {
      throw new BadRequestException(
        'Tu empresa tiene Facturación: las ventas se registran al crear la factura.',
      );
    }
    // Con Liquidaciones, los fletes a transportistas salen de la liquidación: una compra
    // manual a un transportista duplicaría el flete. A un taller u otro proveedor, sí se carga.
    if (
      dto.proveedorId &&
      (modules.has('liquidaciones') || modules.has('emision-liquido-producto-arca')) &&
      (await this.esProveedorTransportista(tenantId, dto.proveedorId))
    ) {
      throw new BadRequestException(
        'Tu empresa tiene Liquidaciones: las compras a transportistas se registran al crear la liquidación.',
      );
    }
  }

  /** `'-'` = "algún proveedor" (importación AFIP): se decide fila por fila. */
  private async esProveedorTransportista(tenantId: string, proveedorId: string) {
    if (proveedorId === '-') return false;
    const p = await this.prisma.transportista.findFirst({
      where: { id: proveedorId, tenantId },
      select: { tipo: true },
    });
    return p?.tipo === 'transportista';
  }

  /** Viajes de una compra: solo compras manuales a un proveedor, en ARS o USD. */
  private repartoDeCompra(
    mov: { tipo: string; proveedorId: string | null; importe: number; importeNeto: number | null },
    viajes: CompraViajeInput[],
  ): CompraViajeInput[] {
    if (viajes.length > 0 && (mov.tipo !== 'cargo' || !mov.proveedorId)) {
      throw new BadRequestException('Solo una compra a un proveedor se puede vincular a viajes');
    }
    return normalizarRepartoCompra(viajes, netoCompra(mov));
  }

  /**
   * Importa ventas (Excel "Mis Comprobantes Emitidos" de AFIP) o compras ("Recibidos"). El
   * front interpreta el Excel; acá se resuelve la contraparte por CUIT (clientes o
   * proveedores de la empresa), se descartan los ya cargados (mismo número, misma cuenta,
   * no anulado) y cada fila se crea con `create` (mismas validaciones que la carga a mano).
   * Con `simular` solo devuelve qué pasaría con cada fila, sin crear nada. Una fila que
   * falla no corta las demás.
   */
  async importarAfip(tenantId: string, dto: ImportarAfipDto, userId?: string) {
    const esCliente = dto.lado === 'cliente';
    // Mismo bloqueo que "Nueva venta/compra": con Facturación/Liquidaciones no se cargan a mano.
    await this.assertCargoManualPermitido(tenantId, {
      tipo: 'cargo',
      ...(esCliente ? { clienteId: '-' } : { proveedorId: '-' }),
    } as CreateMovimientoCcDto);

    const soloDigitos = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '');
    const where = { tenantId, idFiscal: { not: null } };
    const select = { id: true, nombre: true, idFiscal: true };
    const contrapartes = esCliente
      ? await this.prisma.cliente.findMany({ where, select })
      : await this.prisma.transportista.findMany({ where, select });
    const porCuit = new Map<string, { id: string; nombre: string }>();
    for (const c of contrapartes) {
      const cuit = soloDigitos(c.idFiscal);
      if (cuit && !porCuit.has(cuit)) porCuit.set(cuit, { id: c.id, nombre: c.nombre });
    }

    // Comprobantes ya cargados en esas cuentas (para no duplicar si se importa dos veces).
    const numeros = [...new Set(dto.filas.map((f) => f.numeroComprobante.trim()))];
    const existentes = await this.prisma.movimientoCuentaCorriente.findMany({
      where: {
        tenantId,
        tipo: 'cargo',
        estadoDisponibilidad: { not: 'anulado' },
        numeroComprobante: { in: numeros },
        ...(esCliente ? { clienteId: { not: null } } : { proveedorId: { not: null } }),
      },
      select: { contraparteId: true, numeroComprobante: true },
    });
    const cargados = new Set(existentes.map((e) => `${e.contraparteId}|${e.numeroComprobante}`));

    const lado = esCliente ? 'cliente' : 'proveedor';
    const filas: {
      fila: number;
      numeroComprobante: string;
      fecha: string;
      cuit: string;
      denominacion: string | null;
      contraparteNombre: string | null;
      moneda: string;
      total: number | null;
      estado: 'importar' | 'importado' | 'omitido';
      motivo?: string;
    }[] = [];
    let creados = 0;

    for (const f of dto.filas) {
      const numero = f.numeroComprobante.trim();
      const base = {
        fila: f.fila,
        numeroComprobante: numero,
        fecha: f.fecha,
        cuit: f.cuit,
        denominacion: f.denominacion?.trim() || null,
        moneda: f.moneda,
      };
      let total: number;
      try {
        total = this.calcularLineas('cargo', f.lineas).total;
      } catch (e) {
        filas.push({ ...base, contraparteNombre: null, total: null, estado: 'omitido', motivo: (e as Error).message });
        continue;
      }
      const cp = porCuit.get(soloDigitos(f.cuit));
      if (!cp) {
        filas.push({
          ...base,
          contraparteNombre: null,
          total,
          estado: 'omitido',
          motivo: `No hay ningún ${lado} con CUIT ${f.cuit}`,
        });
        continue;
      }
      const clave = `${cp.id}|${numero}`;
      if (cargados.has(clave)) {
        filas.push({ ...base, contraparteNombre: cp.nombre, total, estado: 'omitido', motivo: 'Ya está cargado' });
        continue;
      }
      cargados.add(clave); // un mismo comprobante repetido en el archivo se importa una vez
      if (dto.simular) {
        filas.push({ ...base, contraparteNombre: cp.nombre, total, estado: 'importar' });
        continue;
      }
      try {
        await this.create(
          tenantId,
          {
            tipo: 'cargo',
            ...(esCliente ? { clienteId: cp.id } : { proveedorId: cp.id }),
            numeroComprobante: numero,
            fecha: f.fecha,
            moneda: f.moneda,
            lineas: f.lineas,
          } as CreateMovimientoCcDto,
          userId,
        );
        creados += 1;
        filas.push({ ...base, contraparteNombre: cp.nombre, total, estado: 'importado' });
      } catch (e) {
        filas.push({ ...base, contraparteNombre: cp.nombre, total, estado: 'omitido', motivo: (e as Error).message });
      }
    }
    return { creados, filas };
  }

  /**
   * Sube el archivo de un comprobante (factura, recibo, orden de pago) a Cloudinary. Mismas
   * reglas que el de Facturas (PDF o imagen, 10 MB); propio de Cuenta corriente para que
   * funcione en empresas sin el módulo de Facturación.
   */
  uploadComprobante(tenantId: string, file: Express.Multer.File) {
    return this.facturacion.uploadComprobante(tenantId, file);
  }

  /** Vista previa del número que asigna "Comprobante interno" (se recalcula al guardar). */
  async siguienteNumeroInterno(tenantId: string): Promise<{ numero: string }> {
    return { numero: await siguienteNumeroInterno(this.prisma, tenantId) };
  }

  async create(tenantId: string, dto: CreateMovimientoCcDto, userId?: string) {
    const { contraparteId, condicionPagoDias } = await this.assertContraparte(
      tenantId,
      dto,
    );
    await this.assertCargoManualPermitido(tenantId, dto);
    // Todo movimiento manual se identifica por su comprobante (factura de la venta/compra,
    // recibo u orden de pago del cobro/pago): es lo que muestra la grilla y lo que se elige
    // al imputar. Un pago a proveedor lleva siempre el número de su orden de pago, que genera
    // el sistema (no se carga a mano ni es interno). En el resto, `numeroAutomatico` asigna el
    // siguiente número interno.
    const numeroComprobante =
      dto.tipo === 'pago' && dto.proveedorId
        ? await siguienteNumeroOrdenPago(this.prisma, tenantId)
        : dto.numeroAutomatico
          ? await siguienteNumeroInterno(this.prisma, tenantId)
          : dto.numeroComprobante?.trim();
    if (!numeroComprobante) {
      throw new BadRequestException('Ingresá el número de comprobante');
    }
    const porLineas = dto.lineas ? this.calcularLineas(dto.tipo, dto.lineas) : null;
    if (!porLineas && dto.importe == null) {
      throw new BadRequestException('Ingresá un importe');
    }
    const neto = porLineas ? porLineas.neto : this.normalizeImporte(dto.importe!);
    const iva = porLineas
      ? porLineas.ivaMonto > 0
        ? { pct: porLineas.ivaPct, monto: porLineas.ivaMonto, total: porLineas.total }
        : null
      : this.calcularIva(dto.tipo, neto, dto.ivaPct);
    // Siempre automático (VENTA/COMPRA/COBRO/PAGO): no se tipea a mano.
    const concepto = this.defaultConcepto(dto.tipo, !!dto.clienteId);
    const fecha = new Date(dto.fecha);
    if (dto.tipo === 'cargo') this.assertVencimientoNoAnterior(dto.fecha, dto.fechaVencimiento);
    const moneda = dto.moneda?.trim() || 'ARS';
    const cargosAImputar =
      dto.tipo === 'pago' && dto.imputarACargoIds?.length
        ? await this.cargosParaImputarAlRegistrar(tenantId, contraparteId, moneda, dto.imputarACargoIds)
        : [];

    // Cobro/pago y sus imputaciones juntos: o queda todo registrado o nada.
    return this.prisma.$transaction(async (tx) => {
      const creado = await tx.movimientoCuentaCorriente.create({
        data: {
        tenantId,
        clienteId: dto.clienteId ?? null,
        proveedorId: dto.proveedorId ?? null,
        contraparteId,
        tipo: dto.tipo,
        origen: 'manual',
        concepto,
        importe: iva ? iva.total : neto,
        importeNeto: iva ? roundMoney2(neto) : null,
        ivaPct: iva ? iva.pct : null,
        ivaMonto: iva ? iva.monto : null,
        lineas: porLineas ? porLineas.lineas : Prisma.DbNull,
        moneda,
        fecha,
        fechaVencimiento:
          dto.tipo === 'cargo'
            ? this.resolveFechaVencimiento(fecha, condicionPagoDias, dto.fechaVencimiento)
            : null,
        numeroComprobante,
        comprobanteUrl: dto.comprobanteUrl?.trim() || null,
        referencia:
          dto.formaPago?.trim() ||
          dto.referencia?.trim() ||
          null,
        createdBy: userId ?? null,
      },
      });

      // Del cargo más viejo al más nuevo, cada uno hasta su saldo pendiente.
      let restante = creado.importe;
      for (const { cargo, pendiente } of cargosAImputar) {
        if (restante <= EPS) break;
        const importe = roundMoney2(Math.min(pendiente, restante));
        await this.aplicarImputacion(tx, tenantId, creado, cargo, importe, userId);
        restante = roundMoney2(restante - importe);
      }
      // Compra vinculada (opcional) a viajes: queda como gasto de cada uno.
      if (dto.viajes?.length) {
        const reparto = this.repartoDeCompra(creado, dto.viajes);
        await guardarViajesDeCompra(tx, tenantId, creado.id, reparto);
      }
      return tx.movimientoCuentaCorriente.findUniqueOrThrow({ where: { id: creado.id } });
    }, CC_INTERACTIVE_TX);
  }

  /**
   * Valida los cargos elegidos al registrar un cobro/pago y los devuelve ordenados del
   * más viejo al más nuevo, con su saldo pendiente.
   */
  private async cargosParaImputarAlRegistrar(
    tenantId: string,
    contraparteId: string,
    moneda: string,
    ids: string[],
  ) {
    const unicos = [...new Set(ids)];
    const cargos = await this.prisma.movimientoCuentaCorriente.findMany({
      where: { id: { in: unicos }, tenantId, contraparteId, tipo: 'cargo' },
      orderBy: [{ fecha: 'asc' }, { createdAt: 'asc' }],
    });
    if (cargos.length !== unicos.length) {
      throw new NotFoundException('Una de las facturas elegidas no existe o no es de esta cuenta');
    }
    const conPendiente = [];
    for (const cargo of cargos) {
      if (cargo.estadoDisponibilidad === 'anulado') {
        throw new BadRequestException('Una de las facturas elegidas está anulada');
      }
      if (cargo.moneda !== moneda) {
        throw new BadRequestException('Las facturas elegidas tienen que estar en la moneda del cobro');
      }
      const pendiente = cargo.importe - (await this.sumaImputaciones('cargoId', cargo.id));
      if (pendiente <= EPS) {
        throw new BadRequestException('Una de las facturas elegidas ya no tiene saldo pendiente');
      }
      conPendiente.push({ cargo, pendiente });
    }
    return conPendiente;
  }

  /**
   * Edita un movimiento manual. Comprobante, fechas y medio de cobro se editan siempre;
   * lo que mueve plata (importe, líneas, moneda, tipo, contraparte) solo sin imputaciones,
   * porque dejaría inconsistentes los saldos de lo ya imputado.
   */
  async update(id: string, tenantId: string, dto: UpdateMovimientoCcDto) {
    const current = await this.findOne(id, tenantId);
    this.assertEditableAMano(current, 'editar');

    const cambiaContraparte = dto.clienteId !== undefined || dto.proveedorId !== undefined;
    // El importe (o las líneas) se puede cambiar aunque haya imputaciones: después se ajustan
    // (`ajustarImputacionesAlImporte`). Moneda, tipo y cuenta no: dejarían imputado un cobro
    // en otra moneda o de otra cuenta.
    const cambiaImporte = dto.importe !== undefined || dto.lineas !== undefined;
    const cambiaEstructura =
      (dto.moneda !== undefined && dto.moneda !== current.moneda) ||
      (dto.tipo !== undefined && dto.tipo !== current.tipo) ||
      cambiaContraparte;
    if (cambiaEstructura) {
      await this.assertSinImputaciones(current, 'cambiar la moneda o la cuenta de');
    }
    // PAGO cargado desde Viajes: pertenece al transportista del viaje.
    if (current.viajeId && current.tipo === 'pago' && (cambiaContraparte || (dto.tipo !== undefined && dto.tipo !== current.tipo))) {
      throw new BadRequestException(
        'Este pago se cargó desde un viaje: no se le puede cambiar el proveedor ni el tipo. Si está mal, eliminalo y cargalo de nuevo.',
      );
    }
    if (dto.numeroComprobante !== undefined && !dto.numeroComprobante.trim()) {
      throw new BadRequestException('Ingresá el número de comprobante');
    }
    let clienteId = current.clienteId;
    let proveedorId = current.proveedorId;
    let contraparteId = current.contraparteId;
    let condicionPagoDias: number | null = null;

    if (cambiaContraparte) {
      const resolved = await this.assertContraparte(tenantId, {
        clienteId: dto.clienteId ?? null,
        proveedorId: dto.proveedorId ?? null,
      });
      clienteId = dto.clienteId ?? null;
      proveedorId = dto.proveedorId ?? null;
      contraparteId = resolved.contraparteId;
      condicionPagoDias = resolved.condicionPagoDias;
    }

    const tipo = dto.tipo ?? current.tipo;
    const fecha = dto.fecha !== undefined ? new Date(dto.fecha) : current.fecha;
    // Si cambia la fecha o el vencimiento, el vencimiento resultante no puede quedar antes.
    if (tipo === 'cargo' && (dto.fecha !== undefined || dto.fechaVencimiento !== undefined)) {
      this.assertVencimientoNoAnterior(
        dto.fecha ?? current.fecha,
        dto.fechaVencimiento !== undefined ? dto.fechaVencimiento : current.fechaVencimiento,
      );
    }
    // Venta/compra por líneas: mismo cálculo que al crearla (total = neto + IVA por alícuota).
    const porLineas = dto.lineas ? this.calcularLineas(tipo, dto.lineas) : null;
    const referencia =
      dto.formaPago !== undefined || dto.referencia !== undefined
        ? (dto.formaPago ?? dto.referencia)?.trim() || null
        : undefined;

    return this.prisma.$transaction(async (tx) => {
      const actualizado = await tx.movimientoCuentaCorriente.update({
      where: { id },
      data: {
        clienteId,
        proveedorId,
        contraparteId,
        tipo,
        concepto: dto.concepto?.trim(),
        ...(porLineas
          ? {
              importe: porLineas.total,
              importeNeto: porLineas.ivaMonto > 0 ? porLineas.neto : null,
              ivaPct: porLineas.ivaMonto > 0 ? porLineas.ivaPct : null,
              ivaMonto: porLineas.ivaMonto > 0 ? porLineas.ivaMonto : null,
              lineas: porLineas.lineas,
            }
          : {
              importe:
                dto.importe === undefined ? undefined : this.normalizeImporte(dto.importe),
              // Si cambia el importe o el tipo, el detalle de IVA de la carga original ya no aplica.
              ...(dto.importe !== undefined || tipo !== current.tipo
                ? { importeNeto: null, ivaPct: null, ivaMonto: null, lineas: Prisma.DbNull }
                : {}),
            }),
        moneda: dto.moneda?.trim() || undefined,
        fecha: dto.fecha === undefined ? undefined : fecha,
        fechaVencimiento:
          dto.fechaVencimiento !== undefined
            ? dto.fechaVencimiento
              ? new Date(dto.fechaVencimiento)
              : null
            : cambiaContraparte && tipo === 'cargo'
              ? this.resolveFechaVencimiento(fecha, condicionPagoDias)
              : undefined,
        numeroComprobante: dto.numeroComprobante?.trim() || undefined,
        comprobanteUrl:
          dto.comprobanteUrl !== undefined ? dto.comprobanteUrl?.trim() || null : undefined,
        referencia,
      },
      });
      if (cambiaImporte) await this.ajustarImputacionesAlImporte(tx, tenantId, actualizado);
      // PAGO cargado desde Viajes: el pago del viaje toma importe, moneda, fecha y número.
      if (actualizado.viajeId && actualizado.tipo === 'pago') {
        await actualizarEntradaPagoDeViaje(tx, tenantId, actualizado);
      }
      // Viajes de la compra: los que mande el formulario, o los mismos reescalados al
      // importe nuevo. Siempre se reflejan otra vez (cambian monto, fecha o número).
      const actuales = await viajesDeCompra(tx, tenantId, id);
      if (dto.viajes !== undefined) {
        await guardarViajesDeCompra(tx, tenantId, id, this.repartoDeCompra(actualizado, dto.viajes));
      } else if (actuales.length > 0) {
        if (actualizado.tipo !== 'cargo' || !actualizado.proveedorId) {
          await guardarViajesDeCompra(tx, tenantId, id, []);
        } else if (cambiaImporte) {
          await guardarViajesDeCompra(tx, tenantId, id, reescalarReparto(actuales, netoCompra(actualizado)));
        } else {
          await reflejarCompraEnViajes(tx, tenantId, id, actuales.map((v) => v.viajeId));
        }
      }
      return tx.movimientoCuentaCorriente.findUniqueOrThrow({ where: { id } });
    }, CC_INTERACTIVE_TX);
  }

  /**
   * Después de cambiar el importe de una venta/compra (o cobro/pago) con imputaciones:
   * - si lo imputado sigue entrando en el importe nuevo, solo se recalculan los estados
   *   (ej. una venta "cancelada" pasa a "parcial" si se le sube el importe);
   * - si lo imputado supera el importe nuevo, se recortan las imputaciones de la más nueva a
   *   la más vieja hasta que entren. Recortar = deshacer y volver a imputar por menos
   *   (`deshacerImputacionTx` + `aplicarImputacion`), así también se ajustan el `Pago` de
   *   Facturación y el pago al transportista del viaje. Lo recortado vuelve a quedar
   *   disponible en el cobro/pago (a cuenta) o pendiente en la venta/compra.
   */
  private async ajustarImputacionesAlImporte(
    tx: Prisma.TransactionClient,
    tenantId: string,
    mov: MovimientoCuentaCorriente,
  ) {
    const campo = mov.tipo === 'pago' ? 'pagoId' : 'cargoId';
    const imputaciones = await tx.imputacionCuentaCorriente.findMany({
      where: { tenantId, [campo]: mov.id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    let exceso = roundMoney2(imputaciones.reduce((s, i) => s + i.importe, 0) - mov.importe);
    for (const imp of imputaciones) {
      if (exceso <= EPS) {
        await this.recalcularEstados(tx, imp.pagoId, imp.cargoId);
        continue;
      }
      const recorte = Math.min(exceso, imp.importe);
      const queda = roundMoney2(imp.importe - recorte);
      exceso = roundMoney2(exceso - recorte);
      await this.deshacerImputacionTx(tx, tenantId, imp);
      if (queda > EPS) {
        const [pago, cargo] = await Promise.all([
          tx.movimientoCuentaCorriente.findFirstOrThrow({ where: { id: imp.pagoId, tenantId } }),
          tx.movimientoCuentaCorriente.findFirstOrThrow({ where: { id: imp.cargoId, tenantId } }),
        ]);
        await this.aplicarImputacion(tx, tenantId, pago, cargo, queda, imp.createdBy ?? undefined);
      }
    }
  }

  /**
   * Solo los movimientos cargados a mano se editan/eliminan desde acá. Los de viaje,
   * factura y liquidación los mantiene su módulo de origen, y una anulación (o un
   * movimiento ya anulado) queda como está para auditoría (VTO-431).
   */
  private assertEditableAMano(
    mov: { origen: string; estadoDisponibilidad: string },
    accion: 'editar' | 'eliminar',
  ) {
    if (mov.origen !== 'manual') {
      throw new BadRequestException(
        `Los movimientos automáticos (viaje, factura, liquidación o anulación) no se pueden ${accion} a mano`,
      );
    }
    if (mov.estadoDisponibilidad === 'anulado') {
      throw new BadRequestException(`Un movimiento anulado no se puede ${accion}`);
    }
  }

  /**
   * Elimina una venta/compra/cobro/pago manual, aunque esté imputado: primero deshace cada
   * imputación (mismo camino que "deshacer imputación", así revierte los pagos espejados y
   * recalcula los estados de la contraparte — un cobro vuelve a quedar sin imputar, una
   * venta vuelve a quedar pendiente) y después lo borra. Todo en una transacción. Facturas,
   * liquidaciones y anulaciones siguen sin poder borrarse desde acá (`assertEditableAMano`).
   */
  async remove(id: string, tenantId: string) {
    const current = await this.findOne(id, tenantId);
    this.assertEditableAMano(current, 'eliminar');
    await this.prisma.$transaction(async (tx) => {
      const imputaciones = await tx.imputacionCuentaCorriente.findMany({
        where: { tenantId, OR: [{ pagoId: id }, { cargoId: id }] },
      });
      for (const imputacion of imputaciones) {
        await this.deshacerImputacionTx(tx, tenantId, imputacion);
      }
      // Compra vinculada a viajes: sus líneas salen de los gastos de cada viaje.
      const viajesCompra = await viajesDeCompra(tx, tenantId, id);
      await reflejarCompraEnViajes(tx, tenantId, id, viajesCompra.map((v) => v.viajeId), { quitar: true });
      const { count } = await tx.movimientoCuentaCorriente.deleteMany({ where: { id, tenantId } });
      if (count === 0) throw new NotFoundException('Movimiento no encontrado');
      // PAGO cargado desde Viajes: también sale del viaje.
      if (current.viajeId && current.tipo === 'pago') {
        await quitarEntradaPagoDeViaje(tx, tenantId, current.viajeId, id);
      }
    }, CC_INTERACTIVE_TX);
    return { id };
  }

  async registrarPago(tenantId: string, dto: RegistrarPagoDto, userId?: string) {
    const { contraparteId } = await this.assertContraparte(tenantId, dto);
    const importe = this.normalizeImporte(dto.importe);
    return this.prisma.movimientoCuentaCorriente.create({
      data: {
        tenantId,
        clienteId: dto.clienteId ?? null,
        proveedorId: dto.proveedorId ?? null,
        contraparteId,
        tipo: 'pago',
        origen: 'manual',
        concepto: dto.concepto?.trim() || this.defaultConcepto('pago', !!dto.clienteId),
        importe,
        moneda: dto.moneda?.trim() || 'ARS',
        fecha: new Date(dto.fecha),
        referencia: dto.formaPago?.trim() || dto.referencia?.trim() || null,
        createdBy: userId ?? null,
      },
    });
  }

  /** Saldo de una contraparte, agrupado por moneda (hoy siempre ARS, preparado para multi-moneda). */
  private async saldoContraparte(tenantId: string, contraparteId: string) {
    const grouped = await this.prisma.movimientoCuentaCorriente.groupBy({
      by: ['moneda', 'tipo'],
      // Un cargo anulado (viaje reabierto/cancelado, factura anulada — ver Fase 3)
      // no debe seguir afectando el saldo, aunque la fila se conserve para auditoría.
      where: { tenantId, contraparteId, estadoDisponibilidad: { not: 'anulado' } },
      _sum: { importe: true },
    });
    const porMoneda = new Map<string, { cargos: number; pagos: number }>();
    for (const row of grouped) {
      const entry = porMoneda.get(row.moneda) ?? { cargos: 0, pagos: 0 };
      // Los créditos de anulación quedan `anulado` (fuera de este where) junto con su
      // original; igual se discrimina el tipo explícitamente para no confundirlos con pagos.
      if (row.tipo === 'cargo') entry.cargos = row._sum.importe ?? 0;
      else if (row.tipo === 'pago') entry.pagos = row._sum.importe ?? 0;
      porMoneda.set(row.moneda, entry);
    }
    return Array.from(porMoneda.entries()).map(([moneda, v]) => ({
      moneda,
      saldo: v.cargos - v.pagos,
    }));
  }

  /**
   * Para el listado de la pantalla, por cuenta de un lado: saldo por moneda y próximo
   * vencimiento sin imputar (el más viejo de sus ventas/compras abiertas, aunque ya haya
   * pasado; de cualquier moneda, porque es una fecha y no un monto).
   */
  async saldosDeCuentas(tenantId: string, lado: 'cliente' | 'proveedor') {
    const filtroLado =
      lado === 'cliente' ? { clienteId: { not: null } } : { proveedorId: { not: null } };
    const [grouped, vencimientos] = await Promise.all([
      this.prisma.movimientoCuentaCorriente.groupBy({
        by: ['contraparteId', 'moneda', 'tipo'],
        where: { tenantId, estadoDisponibilidad: { not: 'anulado' }, ...filtroLado },
        _sum: { importe: true },
      }),
      this.prisma.movimientoCuentaCorriente.groupBy({
        by: ['contraparteId'],
        where: {
          tenantId,
          tipo: 'cargo',
          estadoDisponibilidad: { in: ['pendiente', 'parcial'] },
          fechaVencimiento: { not: null },
          ...filtroLado,
        },
        _min: { fechaVencimiento: true },
      }),
    ]);
    const proximoPorCuenta = new Map(
      vencimientos.map((v) => [v.contraparteId, v._min.fechaVencimiento]),
    );
    return saldosPorContraparte(
      grouped.map((g) => ({
        contraparteId: g.contraparteId,
        moneda: g.moneda,
        tipo: g.tipo,
        importe: g._sum.importe ?? 0,
      })),
    ).map((cuenta) => ({
      ...cuenta,
      proximoVencimiento: proximoPorCuenta.get(cuenta.contraparteId) ?? null,
    }));
  }

  async saldoCliente(tenantId: string, clienteId: string) {
    await this.assertContraparte(tenantId, { clienteId });
    return { clienteId, saldos: await this.saldoContraparte(tenantId, clienteId) };
  }

  async saldoProveedor(tenantId: string, proveedorId: string) {
    await this.assertContraparte(tenantId, { proveedorId });
    return {
      proveedorId,
      saldos: await this.saldoContraparte(tenantId, proveedorId),
    };
  }

  /**
   * Saldo por moneda (cargos − pagos − créditos), usado solo por exportarMovimientos para el
   * saldo inicial y el acumulado. Nunca suma pesos con dólares: un Map por moneda.
   */
  private async calcSaldoAcumulado(
    tenantId: string,
    contraparteId: string,
    opts?: { hasta?: Date; before?: Date },
  ) {
    // Misma regla que el historial (`cuentaEnHistorialCc`): un cargo anulado cuenta si
    // tiene su crédito de anulación (y el crédito cuenta); solo se excluye el anulado sin
    // compensación (anulaciones previas a VTO-431, movimientos unificados).
    const baseWhere: Prisma.MovimientoCuentaCorrienteWhereInput = {
      tenantId,
      contraparteId,
      OR: [
        { estadoDisponibilidad: { not: 'anulado' } },
        { anulaMovimientoId: { not: null } },
        { anuladoPor: { isNot: null } },
      ],
      ...(opts?.hasta ? { fecha: { lte: opts.hasta } } : {}),
      ...(opts?.before ? { fecha: { lt: opts.before } } : {}),
    };
    const grouped = await this.prisma.movimientoCuentaCorriente.groupBy({
      by: ['moneda', 'tipo'],
      where: { ...baseWhere, tipo: { in: ['cargo', 'pago', 'credito'] } },
      _sum: { importe: true },
    });
    const porMoneda = new Map<string, number>();
    for (const row of grouped) {
      porMoneda.set(
        row.moneda,
        (porMoneda.get(row.moneda) ?? 0) + signoHistorialCc(row.tipo) * (row._sum.importe ?? 0),
      );
    }
    return porMoneda;
  }

  async exportarMovimientos(tenantId: string, query: ExportarMovimientosQueryDto) {
    const { contraparteId } = await this.assertContraparte(tenantId, query);
    const desde = new Date(query.desde);
    const hasta = new Date(query.hasta);
    if (Number.isNaN(desde.getTime()) || Number.isNaN(hasta.getTime())) {
      throw new BadRequestException('Rango de fechas inválido');
    }
    if (desde > hasta) {
      throw new BadRequestException('La fecha de inicio no puede ser mayor a la de fin');
    }

    const saldoInicial = await this.calcSaldoAcumulado(tenantId, contraparteId, {
      before: desde,
    });
    const movimientos = await this.prisma.movimientoCuentaCorriente.findMany({
      where: {
        tenantId,
        contraparteId,
        fecha: { gte: desde, lte: hasta },
      },
      include: { anuladoPor: { select: { id: true } } },
      orderBy: [{ fecha: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });

    // Mismo orden que el detalle en pantalla: el saldo acumulado se recorre por fecha del
    // movimiento (comprobante / pago; a igual fecha, orden de carga) y la lista sale con el
    // más reciente primero (PDF y Excel la usan tal cual).
    // Se acumula POR MONEDA (igual que la grilla): cada fila muestra el saldo de su moneda.
    const acumuladoPorMoneda = new Map(saldoInicial);
    const items = movimientos.map((mov) => {
      // Un cargo anulado se sigue listando (auditoría); suma solo si tiene su crédito de
      // anulación, que resta como un cobro.
      let acumulado = acumuladoPorMoneda.get(mov.moneda) ?? 0;
      if (cuentaEnHistorialCc({ ...mov, compensado: !!mov.anuladoPor })) {
        acumulado += signoHistorialCc(mov.tipo) * mov.importe;
        acumuladoPorMoneda.set(mov.moneda, acumulado);
      }
      return {
        id: mov.id,
        fecha: mov.fecha,
        tipo: mov.tipo,
        origen: mov.origen,
        concepto: mov.concepto,
        referencia: mov.referencia,
        numeroComprobante: mov.numeroComprobante,
        moneda: mov.moneda,
        importe: mov.importe,
        estadoDisponibilidad: mov.estadoDisponibilidad,
        estadoImputacion: mov.estadoImputacion,
        saldoAcumulado: roundMoney2(acumulado),
      };
    });

    // Saldos inicial y final: uno por moneda que aparezca (en el inicial o en el período).
    const monedas = [...new Set([...saldoInicial.keys(), ...acumuladoPorMoneda.keys()])].sort();
    return {
      clienteId: query.clienteId ?? null,
      proveedorId: query.proveedorId ?? null,
      periodo: { desde, hasta },
      saldoInicial: monedas.map((moneda) => ({ moneda, saldo: roundMoney2(saldoInicial.get(moneda) ?? 0) })),
      saldoFinal: monedas.map((moneda) => ({
        moneda,
        saldo: roundMoney2(acumuladoPorMoneda.get(moneda) ?? 0),
      })),
      movimientos: items.reverse(),
    };
  }

  // ── Imputación de pagos a cargos puntuales ──────────────────────────────

  private async sumaImputaciones(campo: 'pagoId' | 'cargoId', id: string) {
    const agg = await this.prisma.imputacionCuentaCorriente.aggregate({
      where: { [campo]: id },
      _sum: { importe: true },
    });
    return agg._sum.importe ?? 0;
  }

  private estadoImputacionDesde(imputado: number, importe: number): string {
    if (imputado <= EPS) return 'no_imputado';
    if (imputado + EPS >= importe) return 'imputado';
    return 'imputado_parcial';
  }

  private estadoDisponibilidadDesde(imputado: number, importe: number): string {
    if (imputado <= EPS) return 'pendiente';
    if (imputado + EPS >= importe) return 'cancelado';
    return 'parcial';
  }

  private async recalcularEstados(
    tx: Prisma.TransactionClient,
    pagoId: string,
    cargoId: string,
  ) {
    const [pago, cargo] = await Promise.all([
      tx.movimientoCuentaCorriente.findUniqueOrThrow({ where: { id: pagoId } }),
      tx.movimientoCuentaCorriente.findUniqueOrThrow({ where: { id: cargoId } }),
    ]);
    const [sumaPago, sumaCargo] = await Promise.all([
      tx.imputacionCuentaCorriente.aggregate({
        where: { pagoId },
        _sum: { importe: true },
      }),
      tx.imputacionCuentaCorriente.aggregate({
        where: { cargoId },
        _sum: { importe: true },
      }),
    ]);
    const imputadoPago = sumaPago._sum.importe ?? 0;
    const imputadoCargo = sumaCargo._sum.importe ?? 0;

    await tx.movimientoCuentaCorriente.update({
      where: { id: pagoId },
      data: { estadoImputacion: this.estadoImputacionDesde(imputadoPago, pago.importe) },
    });
    await tx.movimientoCuentaCorriente.update({
      where: { id: cargoId },
      data: {
        estadoDisponibilidad: this.estadoDisponibilidadDesde(imputadoCargo, cargo.importe),
      },
    });
  }

  private validarParImputacion(pago: MovimientoCuentaCorriente, cargo: MovimientoCuentaCorriente) {
    if (pago.tipo !== 'pago') {
      throw new BadRequestException('El movimiento elegido como pago no es un pago');
    }
    if (cargo.tipo !== 'cargo') {
      throw new BadRequestException('El movimiento elegido no es un comprobante de compra/venta');
    }
    if (cargo.estadoDisponibilidad === 'anulado') {
      throw new BadRequestException('El comprobante está anulado: no se le pueden imputar cobros ni pagos');
    }
    if (pago.contraparteId !== cargo.contraparteId) {
      throw new BadRequestException('El pago y el comprobante deben ser de la misma contraparte');
    }
    if (pago.moneda !== cargo.moneda) {
      throw new BadRequestException('El pago y el comprobante deben estar en la misma moneda');
    }
  }

  /** Crea la imputación, recalcula estados y la refleja en Facturación / pagos del viaje. */
  private async aplicarImputacion(
    tx: Prisma.TransactionClient,
    tenantId: string,
    pago: MovimientoCuentaCorriente,
    cargo: MovimientoCuentaCorriente,
    importe: number,
    userId?: string,
  ) {
    const creada = await tx.imputacionCuentaCorriente.create({
      data: { tenantId, pagoId: pago.id, cargoId: cargo.id, importe, createdBy: userId ?? null },
    });
    await this.recalcularEstados(tx, pago.id, cargo.id);

    // Unificación con Facturación: si el cargo imputado viene de una factura real
    // (tenant con Facturación), este pago también queda reflejado allá — misma
    // lógica que "marcar como cobrada", ver FacturacionService. Los tenants sin
    // Facturación nunca tienen cargos con facturaId, así que esto nunca corre
    // para ellos (Riedel incluido).
    if (cargo.facturaId) {
      const pagoFacturacion = await this.facturacion.registrarPagoDesdeCuentaCorriente(
        tenantId,
        cargo.facturaId,
        importe,
        pago.fecha,
        pago.referencia,
        tx,
      );
      if (pagoFacturacion) {
        await tx.imputacionCuentaCorriente.update({
          where: { id: creada.id },
          data: { pagoFacturacionId: pagoFacturacion.id },
        });
      }
    }

    // Espejo simétrico del lado proveedor: si el cargo es de un fletero y viene de
    // un viaje (Flujo C), el pago también se refleja en `Viaje.pagosTransportista`
    // — misma unificación que arriba, ver ViajesService.
    // Un PAGO cargado desde Viajes (`pago.viajeId`) ya está en `pagosTransportista`: no se
    // espeja de nuevo (sería contarlo dos veces).
    if (cargo.proveedorId && cargo.viajeId && !pago.viajeId) {
      await this.viajes.registrarPagoTransportistaDesdeCuentaCorriente(
        tenantId,
        cargo.viajeId,
        creada.id,
        importe,
        cargo.moneda,
        pago.fecha,
        pago.referencia,
        tx,
      );
    }

    return creada;
  }

  async crearImputacion(tenantId: string, dto: CreateImputacionCcDto, userId?: string) {
    const pedido = this.normalizeImporte(dto.importe);
    const [pago, cargo] = await Promise.all([
      this.prisma.movimientoCuentaCorriente.findFirst({
        where: { id: dto.pagoId, tenantId },
      }),
      this.prisma.movimientoCuentaCorriente.findFirst({
        where: { id: dto.cargoId, tenantId },
      }),
    ]);
    if (!pago) throw new NotFoundException('Pago no encontrado');
    if (!cargo) throw new NotFoundException('Comprobante no encontrado');
    this.validarParImputacion(pago, cargo);

    const [imputadoDelPago, imputadoDelCargo] = await Promise.all([
      this.sumaImputaciones('pagoId', pago.id),
      this.sumaImputaciones('cargoId', cargo.id),
    ]);

    // Un importe mayor no se rechaza: se aplica hasta el saldo del comprobante y hasta lo
    // disponible del cobro/pago. Lo que sobra del cobro queda sin imputar (a cuenta) y lo
    // que falta del comprobante queda pendiente.
    const pendienteCargo = roundMoney2(cargo.importe - imputadoDelCargo);
    if (pendienteCargo <= EPS) {
      throw new BadRequestException('El comprobante ya no tiene saldo pendiente');
    }
    const disponiblePago = roundMoney2(pago.importe - imputadoDelPago);
    if (disponiblePago <= EPS) {
      throw new BadRequestException('El cobro/pago ya no tiene saldo disponible');
    }
    const importe = roundMoney2(Math.min(pedido, pendienteCargo, disponiblePago));

    return this.prisma.$transaction(
      (tx) => this.aplicarImputacion(tx, tenantId, pago, cargo, importe, userId),
      CC_INTERACTIVE_TX,
    );
  }

  /**
   * Imputa un comprobante con dos cobros/pagos en una sola operación: se consume primero
   * el de menor disponible y el otro cubre solo lo que falta (`repartirImputacion`). Todo
   * en una transacción: o se aplican ambas imputaciones o ninguna.
   */
  async crearImputacionMultiple(
    tenantId: string,
    dto: CreateImputacionMultipleCcDto,
    userId?: string,
  ) {
    if (new Set(dto.pagoIds).size !== dto.pagoIds.length) {
      throw new BadRequestException('No se puede elegir el mismo cobro dos veces');
    }
    const cargo = await this.prisma.movimientoCuentaCorriente.findFirst({
      where: { id: dto.cargoId, tenantId },
    });
    if (!cargo) throw new NotFoundException('Comprobante no encontrado');
    const pagos = await this.prisma.movimientoCuentaCorriente.findMany({
      where: { id: { in: dto.pagoIds }, tenantId },
    });
    if (pagos.length !== dto.pagoIds.length) throw new NotFoundException('Pago no encontrado');
    for (const pago of pagos) this.validarParImputacion(pago, cargo);

    const imputadoDelCargo = await this.sumaImputaciones('cargoId', cargo.id);
    const pendienteCargo = cargo.importe - imputadoDelCargo;
    if (pendienteCargo <= EPS) {
      throw new BadRequestException('El comprobante ya no tiene saldo pendiente');
    }
    const conDisponible = await Promise.all(
      pagos.map(async (p) => ({
        pago: p,
        disponible: p.importe - (await this.sumaImputaciones('pagoId', p.id)),
      })),
    );
    if (conDisponible.some((p) => p.disponible <= EPS)) {
      throw new BadRequestException('Uno de los cobros elegidos ya no tiene saldo disponible');
    }

    const reparto = repartirImputacion(
      pendienteCargo,
      conDisponible.map(({ pago, disponible }) => ({
        id: pago.id,
        disponible,
        fecha: pago.fecha,
        createdAt: pago.createdAt,
      })),
    ).filter((r) => r.importe > EPS);

    const imputaciones = await this.prisma.$transaction(async (tx) => {
      const creadas = [];
      for (const r of reparto) {
        const pago = pagos.find((p) => p.id === r.pagoId)!;
        creadas.push(await this.aplicarImputacion(tx, tenantId, pago, cargo, r.importe, userId));
      }
      return creadas;
    }, CC_INTERACTIVE_TX);
    return { imputaciones };
  }

  async eliminarImputacion(id: string, tenantId: string) {
    const imputacion = await this.prisma.imputacionCuentaCorriente.findFirst({
      where: { id, tenantId },
    });
    if (!imputacion) throw new NotFoundException('Imputación no encontrada');
    await this.prisma.$transaction(
      (tx) => this.deshacerImputacionTx(tx, tenantId, imputacion),
      CC_INTERACTIVE_TX,
    );
    return { id };
  }

  /**
   * Deshace una imputación dentro de una transacción: la borra, recalcula los estados del
   * cobro/pago y del cargo, y revierte el pago espejado en Facturación o en Viajes. Lo
   * usan "deshacer imputación" y eliminar un movimiento imputado (`remove`).
   */
  private async deshacerImputacionTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    imputacion: { id: string; pagoId: string; cargoId: string; pagoFacturacionId: string | null },
  ) {
    await tx.imputacionCuentaCorriente.delete({ where: { id: imputacion.id } });
    await this.recalcularEstados(tx, imputacion.pagoId, imputacion.cargoId);
    // Va al final a propósito: si el cargo tiene facturaId, esta sync recalcula
    // estadoDisponibilidad desde TODOS los pagos de la factura (no solo los de
    // CC) y debe tener la última palabra sobre `recalcularEstados`, que solo ve
    // imputaciones de Cuenta Corriente — ver nota en
    // FacturacionService.syncViajesEstadoTrasPago.
    if (imputacion.pagoFacturacionId) {
      await this.facturacion.eliminarPagoDesdeCuentaCorriente(
        tenantId,
        imputacion.pagoFacturacionId,
        tx,
      );
    }
    const cargo = await tx.movimientoCuentaCorriente.findFirst({
      where: { id: imputacion.cargoId, tenantId },
    });
    if (cargo?.proveedorId && cargo.viajeId) {
      await this.viajes.eliminarPagoTransportistaDesdeCuentaCorriente(
        tenantId,
        cargo.viajeId,
        imputacion.id,
        tx,
      );
    }
  }
}
