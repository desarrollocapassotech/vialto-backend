import { Injectable, NotFoundException } from '@nestjs/common';
import * as PDFDocument from 'pdfkit';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { ArcaConfigService } from './arca-config.service';
import { formatCuit } from '../../shared/util/cuit';
import { numeroVisibleViaje } from '../viajes/viaje-numero-visible.util';
import {
  adelantoDesdePagos,
  buildLiquidacionContratoTotales,
  encabezadoContratoProveedor,
  fmtContratoDate,
  mercaderiaDesdeProductos,
  nombreArchivoLiquidacionContrato,
  resolverIdsPersonalizadosViaje,
  resolverTenantIdConfig,
  type LiquidacionContratoTotales,
  type LiquidacionContratoViajeInput,
  type TenantIdConfig,
} from './liquidacion-contrato.util';
import { normalizeUnidadCantidad, unidadCantidadPlural, type UnidadCantidad } from './cantidad-unidad.util';

const M = 40;
const PAGE_W = 595.28;
const CW = PAGE_W - M * 2;
const CHARCOAL = '#2c2c2c';
const STEEL = '#6b7280';
const LINE = '#d4d4d4';

function fmtMoney(n: number, moneda: string): string {
  const formatted = n.toLocaleString('es-AR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${moneda} ${formatted}`;
}

function fmtNum(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  return n.toLocaleString('es-AR', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 3,
  });
}

function dash(v: string | null | undefined): string {
  const s = v?.trim();
  return s ? s : '—';
}

function capitalizar(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

@Injectable()
export class LiquidacionContratoPdfService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly arcaConfig: ArcaConfigService,
  ) {}

  async generate(
    tenantId: string,
    liquidacionId: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const liq = await this.prisma.liquidacion.findFirst({
      where: { id: liquidacionId, tenantId },
      include: {
        transportista: {
          select: {
            nombre: true,
            idFiscal: true,
            domicilio: true,
            pais: true,
          },
        },
        tenant: { select: { name: true } },
        conceptosLineas: {
          orderBy: { orden: 'asc' },
        },
        viajes: {
          include: {
            viaje: {
              select: {
                numero: true,
                numeroIdentificacionPersonalizado: true,
                idPropio2: true,
                origen: true,
                destino: true,
                fechaCarga: true,
                fechaDescarga: true,
                detalleCarga: true,
                documentoAduanero: true,
                pagosTransportista: true,
                cantidadTransportista: true,
                precioUnitarioTransportista: true,
                precioTransportistaExterno: true,
                monedaPrecioTransportistaExterno: true,
                chofer: { select: { nombre: true } },
                productosViaje: {
                  orderBy: { orden: 'asc' },
                  select: {
                    pesoKg: true,
                    producto: { select: { nombre: true } },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!liq) throw new NotFoundException('Liquidación no encontrada');

    const tenantConfig = await this.prisma.tenant.findUnique({
      where: { clerkOrgId: tenantId },
      select: {
        idSistemaHabilitado: true,
        idPropio1Habilitado: true,
        labelIdentificacionPersonalizadaViajes: true,
        idPropio2Habilitado: true,
        idPropio2Label: true,
        unidadCantidadViajes: true,
      },
    });
    const unidad = normalizeUnidadCantidad(tenantConfig?.unidadCantidadViajes);
    const idConfig = resolverTenantIdConfig(tenantConfig);

    const viajes: LiquidacionContratoViajeInput[] = liq.viajes.map((lv) => {
      const v = lv.viaje;
      const moneda = (liq.moneda || v.monedaPrecioTransportistaExterno || 'ARS').toUpperCase();
      const toneladas = lv.tnDestino ?? v.cantidadTransportista ?? null;
      const precioPorTn =
        lv.tarifaTransportista ?? v.precioUnitarioTransportista ?? null;
      const subtotal =
        lv.subtotal ??
        v.precioTransportistaExterno ??
        (toneladas != null && precioPorTn != null
          ? toneladas * precioPorTn
          : 0);
      return {
        numero: numeroVisibleViaje(v),
        numeroIdentificacionPersonalizado: v.numeroIdentificacionPersonalizado,
        idPropio2: v.idPropio2,
        origen: v.origen,
        destino: v.destino,
        fechaCarga: v.fechaCarga,
        fechaDescarga: v.fechaDescarga,
        choferNombre: v.chofer?.nombre ?? null,
        mercaderia: mercaderiaDesdeProductos(v.productosViaje, v.detalleCarga),
        toneladas,
        precioPorTn,
        subtotal: Number(subtotal) || 0,
        adelanto: adelantoDesdePagos(v.pagosTransportista, moneda),
        moneda,
      };
    });

    const totales = buildLiquidacionContratoTotales({
      viajes,
      ivaPct: liq.ivaPct ?? 21,
      comision: liq.comision,
      comisionPct: liq.comisionPct,
      conceptosLineas: liq.conceptosLineas,
      ivaPersistido: liq.gastosAdminIva,
      liquidoPersistido: liq.liquido,
      moneda: liq.moneda,
      liq,
    });

    let emisorNombre = liq.tenant?.name?.trim() || 'Liquidación';
    let logoUrl: string | null = null;
    try {
      const config = await this.arcaConfig.findParaComprobante(tenantId);
      if (config?.razonSocial?.trim()) emisorNombre = config.razonSocial.trim();
      logoUrl = config?.logoUrl ?? null;
    } catch {
      /* tenant sin ARCA: usa el nombre de la empresa */
    }

    let logoBuffer: Buffer | null = null;
    if (logoUrl) {
      try {
        const fetched = await fetch(logoUrl);
        if (fetched.ok) logoBuffer = Buffer.from(await fetched.arrayBuffer());
      } catch {
        logoBuffer = null;
      }
    }

    const buffer = await this.buildPdf(liq, emisorNombre, logoBuffer, totales, unidad, idConfig);
    let secuencial: number | null = null;
    if (!liq.proveedorContrato?.trim()) {
      secuencial = await this.prisma.liquidacion.count({
        where: {
          tenantId,
          OR: [
            { createdAt: { lt: liq.createdAt } },
            { createdAt: liq.createdAt, id: { lte: liq.id } },
          ],
        },
      });
    }
    return {
      buffer,
      filename: nombreArchivoLiquidacionContrato({
        transportistaNombre: liq.transportista?.nombre,
        proveedorContrato: liq.proveedorContrato,
        secuencial,
      }),
    };
  }

  private buildPdf(
    liq: {
      periodoDesde: Date;
      periodoHasta: Date;
      cantViajes: number;
      proveedorContrato?: string | null;
      observaciones?: string[];
      transportista: {
        nombre: string;
        idFiscal: string | null;
        domicilio: string | null;
        pais: string | null;
      } | null;
    },
    emisorNombre: string,
    logoBuffer: Buffer | null,
    totales: LiquidacionContratoTotales,
    unidad: UnidadCantidad,
    idConfig: TenantIdConfig,
  ): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      try {
        const doc = new PDFDocument({
          size: 'A4',
          margin: M,
          autoFirstPage: true,
        });
        const chunks: Buffer[] = [];
        doc.on('data', (c: Buffer) => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);
        this.draw(doc, liq, emisorNombre, logoBuffer, totales, unidad, idConfig);
        doc.end();
      } catch (e) {
        reject(e);
      }
    });
  }

  private draw(
    doc: PDFKit.PDFDocument,
    liq: {
      periodoDesde: Date;
      periodoHasta: Date;
      cantViajes: number;
      proveedorContrato?: string | null;
      observaciones?: string[];
      transportista: {
        nombre: string;
        idFiscal: string | null;
        domicilio: string | null;
        pais: string | null;
      } | null;
    },
    emisorNombre: string,
    logoBuffer: Buffer | null,
    totales: LiquidacionContratoTotales,
    unidad: UnidadCantidad,
    idConfig: TenantIdConfig,
  ) {
    let y = M;
    if (logoBuffer) {
      try {
        doc.image(logoBuffer, M, y, { height: 36 });
      } catch {
        /* logo inválido */
      }
    }
    doc
      .font('Helvetica-Bold')
      .fontSize(11)
      .fillColor(CHARCOAL)
      .text(emisorNombre.toUpperCase(), M, y, { width: CW, align: 'right' });
    y += 42;

    const { titulo, subtitulo } = encabezadoContratoProveedor(liq.proveedorContrato);
    doc
      .font('Helvetica-Bold')
      .fontSize(subtitulo ? 14 : 13)
      .fillColor(CHARCOAL)
      .text(titulo, M, y, { width: CW, align: 'center' });
    y += subtitulo ? 18 : 24;

    if (subtitulo) {
      doc
        .font('Helvetica')
        .fontSize(8)
        .fillColor(STEEL)
        .text(subtitulo, M, y, {
          width: CW,
          align: 'center',
        });
      y += 16;
    }
    doc
      .moveTo(M, y)
      .lineTo(M + CW, y)
      .strokeColor(LINE)
      .stroke();
    y += 14;

    y = this.section(doc, y, 'Datos del transportista');
    const t = liq.transportista;
    y = this.grid(doc, y, [
      ['Nombre', dash(t?.nombre)],
      ['CUIT / RUT', dash(t?.idFiscal ? formatCuit(t.idFiscal) : null)],
      ['Domicilio', dash(t?.domicilio)],
      ['Lugar', dash(t?.pais)],
    ]);

    y = this.section(doc, y, 'Período');
    y = this.grid(doc, y, [
      [
        'Desde',
        fmtContratoDate(liq.periodoDesde),
      ],
      ['Hasta', fmtContratoDate(liq.periodoHasta)],
      ['Cantidad de viajes', String(totales.cantViajes || liq.cantViajes)],
      ['Moneda', totales.moneda],
    ]);

    if (totales.cantViajes === 1 && totales.grupos[0]?.viajes[0]) {
      y = this.drawViajeUnico(doc, y, totales.grupos[0].viajes[0], totales, unidad, idConfig);
    } else if (totales.grupos.length === 1 && totales.grupos[0]?.viajes?.length) {
      y = this.drawViajesMismoPrecio(doc, y, totales, unidad, idConfig);
    } else {
      if (totales.grupos.length > 1) {
        y = this.drawViajesPorPrecio(doc, y, totales, unidad, idConfig);
      }
      y = this.ensure(doc, y, 90);
      y = this.section(doc, y, 'Total consolidado');
      const consolidadoRows: [string, string, boolean?][] = [
        ['Subtotal', fmtMoney(totales.subtotal, totales.moneda)],
      ];
      if (totales.comision > 0) {
        consolidadoRows.push([
          totales.comisionPct > 0 ? `Comisión (${this.pctLabel(totales.comisionPct)})` : 'Comisión',
          `- ${fmtMoney(totales.comision, totales.moneda)}`,
        ]);
      }
      for (const c of totales.conceptos) {
        const valorStr = c.signo === 'contra' ? `- ${fmtMoney(c.monto, totales.moneda)}` : `+ ${fmtMoney(c.monto, totales.moneda)}`;
        consolidadoRows.push([c.label, valorStr]);
      }
      if (totales.comision > 0 || totales.conceptos.length > 0) {
        consolidadoRows.push(['Neto gravado', fmtMoney(totales.netoGravado, totales.moneda)]);
      }
      consolidadoRows.push([`IVA ${this.pctLabel(totales.ivaPct)}`, fmtMoney(totales.iva, totales.moneda)]);
      consolidadoRows.push(['Adelanto', fmtMoney(totales.adelanto ?? 0, totales.moneda)]);
      consolidadoRows.push(['Total a pagar', fmtMoney(totales.totalAPagar, totales.moneda), true]);
      y = this.moneyRows(doc, y, consolidadoRows);
    }
    this.drawObservaciones(doc, y, liq.observaciones);
  }

  private drawObservaciones(
    doc: PDFKit.PDFDocument,
    y: number,
    raw?: string[],
  ): number {
    const observaciones = (raw ?? [])
      .map((o) => (typeof o === 'string' ? o.trim() : ''))
      .filter(Boolean);
    if (observaciones.length === 0) return y;
    y = this.section(doc, y, 'Observaciones');
    for (const obs of observaciones) {
      doc.font('Helvetica').fontSize(8.5);
      const h = doc.heightOfString(obs, { width: CW });
      y = this.ensure(doc, y, h + 6);
      doc.fillColor(CHARCOAL).text(obs, M, y, { width: CW });
      y += h + 4;
    }
    return y + 4;
  }

  private drawViajeUnico(
    doc: PDFKit.PDFDocument,
    y: number,
    v: LiquidacionContratoViajeInput,
    totales: LiquidacionContratoTotales,
    unidad: UnidadCantidad,
    idConfig: TenantIdConfig,
  ): number {
    y = this.section(doc, y, 'Datos del viaje');
    const idItems = resolverIdsPersonalizadosViaje(v, idConfig);
    const camposIds: [string, string][] = idItems.map((it) => [it.label, dash(it.valor)]);
    y = this.grid(doc, y, [
      ['Lugar de carga', dash(v.origen)],
      ['Fecha de carga', fmtContratoDate(v.fechaCarga)],
      ['Lugar de descarga', dash(v.destino)],
      ['Fecha de descarga', fmtContratoDate(v.fechaDescarga)],
      ['Chofer', dash(v.choferNombre)],
      ['Mercadería', dash(v.mercaderia)],
      ...camposIds,
      [`Cantidad de ${unidadCantidadPlural(unidad)}`, fmtNum(v.toneladas)],
    ]);
    y = this.section(doc, y, 'Flete contratado');
    y = this.grid(doc, y, [
      ['Origen', dash(v.origen)],
      ['Destino', dash(v.destino)],
    ]);
    y = this.section(doc, y, 'Detalle de flete');
    const viajeUnicoRows: [string, string, boolean?][] = [
      [`Valor acordado x ${unidad}`, v.precioPorTn != null ? fmtMoney(v.precioPorTn, v.moneda) : '—'],
      ['Subtotal', fmtMoney(v.subtotal, v.moneda)],
    ];
    if (totales.comision > 0) {
      viajeUnicoRows.push([
        totales.comisionPct > 0 ? `Comisión (${this.pctLabel(totales.comisionPct)})` : 'Comisión',
        `- ${fmtMoney(totales.comision, v.moneda)}`,
      ]);
    }
    for (const c of totales.conceptos) {
      const valorStr = c.signo === 'contra' ? `- ${fmtMoney(c.monto, v.moneda)}` : `+ ${fmtMoney(c.monto, v.moneda)}`;
      viajeUnicoRows.push([c.label, valorStr]);
    }
    if (totales.comision > 0 || totales.conceptos.length > 0) {
      viajeUnicoRows.push(['Neto gravado', fmtMoney(totales.netoGravado, v.moneda)]);
    }
    viajeUnicoRows.push([`IVA ${this.pctLabel(totales.ivaPct)}`, fmtMoney(totales.iva, v.moneda)]);
    viajeUnicoRows.push(['Adelanto', fmtMoney(v.adelanto, v.moneda)]);
    viajeUnicoRows.push(['Total a pagar', fmtMoney(totales.totalAPagar, v.moneda), true]);
    viajeUnicoRows.push(['Moneda', v.moneda, false]);
    y = this.moneyRows(doc, y, viajeUnicoRows);
    return y;
  }

  private drawViajesMismoPrecio(
    doc: PDFKit.PDFDocument,
    y: number,
    totales: LiquidacionContratoTotales,
    unidad: UnidadCantidad,
    idConfig: TenantIdConfig,
  ): number {
    const g = totales.grupos[0];
    y = this.section(doc, y, 'Viajes incluidos');
    y = this.drawViajesTabla(doc, y, g.viajes, unidad, idConfig);
    y = this.section(doc, y, 'Flete contratado');
    const origenes = [...new Set(g.viajes.map((v) => dash(v.origen)))].join(' / ');
    const destinos = [...new Set(g.viajes.map((v) => dash(v.destino)))].join(' / ');
    y = this.grid(doc, y, [
      ['Origen', origenes],
      ['Destino', destinos],
    ]);
    y = this.section(doc, y, 'Detalle de flete');
    const mismoPrecioRows: [string, string, boolean?][] = [
      [
        `Valor acordado x ${unidad}`,
        g.precioPorTn != null ? fmtMoney(g.precioPorTn, totales.moneda) : '—',
      ],
      [capitalizar(unidadCantidadPlural(unidad)), fmtNum(g.toneladas)],
      ['Subtotal', fmtMoney(g.subtotal, totales.moneda)],
    ];
    if (totales.comision > 0) {
      mismoPrecioRows.push([
        totales.comisionPct > 0 ? `Comisión (${this.pctLabel(totales.comisionPct)})` : 'Comisión',
        `- ${fmtMoney(totales.comision, totales.moneda)}`,
      ]);
    }
    for (const c of totales.conceptos) {
      const valorStr = c.signo === 'contra' ? `- ${fmtMoney(c.monto, totales.moneda)}` : `+ ${fmtMoney(c.monto, totales.moneda)}`;
      mismoPrecioRows.push([c.label, valorStr]);
    }
    if (totales.comision > 0 || totales.conceptos.length > 0) {
      mismoPrecioRows.push(['Neto gravado', fmtMoney(totales.netoGravado, totales.moneda)]);
    }
    mismoPrecioRows.push([`IVA ${this.pctLabel(totales.ivaPct)}`, fmtMoney(totales.iva, totales.moneda)]);
    mismoPrecioRows.push(['Adelanto', fmtMoney(g.adelanto ?? 0, totales.moneda)]);
    mismoPrecioRows.push(['Total a pagar', fmtMoney(totales.totalAPagar, totales.moneda), true]);
    mismoPrecioRows.push(['Moneda', totales.moneda, false]);
    y = this.moneyRows(doc, y, mismoPrecioRows);
    return y;
  }

  private drawViajesPorPrecio(
    doc: PDFKit.PDFDocument,
    y: number,
    totales: LiquidacionContratoTotales,
    unidad: UnidadCantidad,
    idConfig: TenantIdConfig,
  ): number {
    for (const g of totales.grupos) {
      const titulo =
        g.precioPorTn != null
          ? `Viajes a ${fmtMoney(g.precioPorTn, totales.moneda)} x ${unidad}`
          : `Viajes sin precio x ${unidad}`;
      y = this.section(doc, y, titulo);
      y = this.drawViajesTabla(doc, y, g.viajes, unidad, idConfig);
      y = this.moneyRows(doc, y, [
        [capitalizar(unidadCantidadPlural(unidad)), fmtNum(g.toneladas)],
        ['Subtotal del grupo', fmtMoney(g.subtotal, totales.moneda)],
      ]);
    }
    return y;
  }

  private drawViajesTabla(
    doc: PDFKit.PDFDocument,
    y: number,
    viajes: LiquidacionContratoViajeInput[],
    unidad: UnidadCantidad,
    idConfig: TenantIdConfig,
  ): number {
    for (const v of viajes) {
      const idItems = resolverIdsPersonalizadosViaje(v, idConfig);
      const hasIds = idItems.length > 0;
      const cardHeight = hasIds ? 72 : 56;
      y = this.ensure(doc, y, cardHeight);
      const line = [
        `#${v.numero}`,
        `${fmtContratoDate(v.fechaCarga)} ${dash(v.origen)} → ${fmtContratoDate(v.fechaDescarga)} ${dash(v.destino)}`,
      ].join('  ·  ');
      doc.font('Helvetica-Bold').fontSize(8).fillColor(CHARCOAL).text(line, M, y, { width: CW });
      y += 12;
      doc
        .font('Helvetica')
        .fontSize(7.5)
        .fillColor(STEEL)
        .text(
          `Chofer: ${dash(v.choferNombre)}  ·  Mercadería: ${dash(v.mercaderia)}  ·  ${unidad}: ${fmtNum(v.toneladas)}`,
          M,
          y,
          { width: CW },
        );
      if (hasIds) {
        y += 11;
        const lineIds = idItems.map((it) => `${it.label}: ${dash(it.valor)}`).join('  ·  ');
        doc.text(lineIds, M, y, { width: CW });
      }
      y += 16;
    }
    return y;
  }

  private section(doc: PDFKit.PDFDocument, y: number, title: string): number {
    y = this.ensure(doc, y, 28);
    doc.font('Helvetica-Bold').fontSize(9).fillColor(CHARCOAL).text(title.toUpperCase(), M, y);
    y += 12;
    doc.moveTo(M, y).lineTo(M + CW, y).strokeColor(LINE).stroke();
    return y + 8;
  }

  private grid(
    doc: PDFKit.PDFDocument,
    y: number,
    pairs: [string, string][],
  ): number {
    const colW = CW / 2;
    for (let i = 0; i < pairs.length; i += 2) {
      y = this.ensure(doc, y, 28);
      this.kv(doc, M, y, pairs[i][0], pairs[i][1], colW - 8);
      if (pairs[i + 1]) {
        this.kv(doc, M + colW, y, pairs[i + 1][0], pairs[i + 1][1], colW - 8);
      }
      y += 26;
    }
    return y + 4;
  }

  private kv(
    doc: PDFKit.PDFDocument,
    x: number,
    y: number,
    label: string,
    value: string,
    w: number,
  ) {
    doc.font('Helvetica').fontSize(7).fillColor(STEEL).text(label.toUpperCase(), x, y, { width: w });
    doc.font('Helvetica').fontSize(9).fillColor(CHARCOAL).text(value, x, y + 10, { width: w });
  }

  private moneyRows(
    doc: PDFKit.PDFDocument,
    y: number,
    rows: [string, string, boolean?][],
    lastBold = false,
  ): number {
    for (let i = 0; i < rows.length; i++) {
      y = this.ensure(doc, y, 16);
      const isExplicitBold = rows[i][2];
      const isTotal = rows[i][0].toLowerCase().startsWith('total');
      const bold =
        isExplicitBold !== undefined
          ? isExplicitBold
          : (lastBold && i === rows.length - 1) || isTotal;
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).fillColor(CHARCOAL);
      doc.text(rows[i][0], M, y, { width: CW - 140 });
      doc.text(rows[i][1], M + CW - 140, y, { width: 140, align: 'right' });
      y += 14;
    }
    return y + 8;
  }

  private pctLabel(pct: number): string {
    if (pct == null || !Number.isFinite(pct)) return '0%';
    if (Number.isInteger(pct) || Math.abs(pct - Math.round(pct)) < 1e-9) {
      return `${Math.round(pct)}%`;
    }
    return `${pct.toLocaleString('es-AR', { maximumFractionDigits: 2 })}%`;
  }

  private ensure(doc: PDFKit.PDFDocument, y: number, need: number): number {
    if (y + need < 780) return y;
    doc.addPage();
    return M;
  }
}
