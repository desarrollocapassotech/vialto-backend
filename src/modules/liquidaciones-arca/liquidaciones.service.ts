import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ConflictException,
  UnprocessableEntityException,
  Logger,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { CloudinaryService } from '../../shared/storage/cloudinary.service';
import { attachAnuladoPorNombres } from '../../shared/util/anulado-por-nombre.util';
import { resolverComprobanteManual } from '../../shared/util/comprobante-manual.util';
import { esNumeroInterno, siguienteNumeroInterno } from '../../shared/util/numero-interno.util';
import { fechaCalendarioAr } from '../../shared/util/fecha-ar.util';
import { normalizarObservacionesFactura } from '../../shared/util/factura-observaciones.util';
import { tramosIvaParaLiquidacion } from '../../shared/util/viaje-tramos-transportista.util';
import {
  comprobanteDeLog,
  generarTxtLibroIva,
  logAutorizadoPorCae,
  validarRangoLibroIva,
} from '../../shared/util/libro-iva.util';
import {
  conceptosNotaCreditoDesdeAutorizado,
  diferenciaNotaCreditoFactura,
} from './nota-credito-factura.util';
import { libroIvaCompras } from './libro-iva-compras';
import { ArcaClientService } from './arca-client.service';
import { ArcaConfigService } from './arca-config.service';
import { ArcaException, ARCA_ERROR_CODES } from './types/arca.types';
import {
  computeAfipGravadoIva,
  isAfipIvaPct,
  AFIP_IVA_PCTS,
  round2,
} from './arca-iva.util';
import { CreateLiquidacionDto } from './dto/create-liquidacion.dto';
import { UpdateLiquidacionDto } from './dto/update-liquidacion.dto';
import {
  syncFacturacionEstadoViajes,
  syncLiquidacionEstadoViajes,
} from '../viajes/viaje-estado-financiero';
import { AnularLiquidacionDto } from './dto/anular-liquidacion.dto';
import { ConfirmarAnulacionManualDto } from './dto/confirmar-anulacion-manual.dto';
import { EmitirFacturaArcaDto } from './dto/emitir-factura-arca.dto';
import {
  assertFechaCbteHomologacionEnVentana,
  assertCondicionFiscalTransportista,
  esCondicionIvaMonotributo,
  getCbteTipoCvlp,
  getCbteTipoAnulacionCvlp,
  getCbteTipoAnulacionFactura,
  getCbteTipoFactura,
  fechaCbteDentroDeVentanaAfip,
  formatFechaCbteArgentina,
  formatNumeroComprobante,
  parseNumeroFactura,
  resolveFechaCbteEmision,
  resolveFechaCbteFactura,
  resolveReceptorAfip,
} from './arca.util';
import { buildComprobanteCvlp, mapCvlpToArcaRequest } from './arca-cvlp.util';
import {
  buildFacturaConceptosList,
  defaultFacturaLineas,
  type FacturaLineaInput,
} from './factura-conceptos.util';
import { numeroVisibleViaje } from '../viajes/viaje-numero-visible.util';
import { validarViajeParaLiquidar } from '../viajes/viaje-valorizacion.util';
import { assertFacturaEmitDatosCompletos } from './factura-emit-validation.util';
import { resolveIvaPct } from './arca-iva.util';
import { FacturaPdfService } from './factura-pdf.service';
import {
  buildCvlpConceptosList,
  compararTotalesCvlp,
  computeLiquidacionTotales,
  redondeosLiquidacion,
  type ConceptoLineaInput,
  type ViajeLiquidacionPayload,
} from './cvlp-conceptos.util';
import { ConceptosLiquidacionService } from './conceptos-liquidacion.service';
import type { LiquidacionConceptoLineaDto } from './dto/create-liquidacion.dto';
import { assertCvlpEmitDatosCompletos } from './cvlp-emit-validation.util';
import { ClerkVialtoRoleService } from '../../core/auth/clerk-vialto-role.service';
import { AnularFacturaDto } from './dto/anular-factura.dto';
import { conceptoAnulacion, conceptoCargoFactura } from '../facturacion/cargo-factura.util';
import { anularCargoFacturaCc } from '../facturacion/factura-cuenta-corriente';
import {
  anularCargoLiquidacionAntesDeEliminar,
  conEstadoPago,
  MOVIMIENTO_CC_PAGO_SELECT,
  sincronizarCargoLiquidacionCc,
} from './liquidacion-cuenta-corriente';
import { ReceptorPadronService } from './receptor-padron.service';
import { PROVEEDOR_TIPOS_FLETE } from '../../shared/util/proveedor-tipo';

// DocTipo AFIP: 80=CUIT, 99=Consumidor Final
// Tipos para los nuevos modelos Prisma hasta que se ejecute `prisma generate`
// (los campos existen en schema.prisma; el cliente generado los tendrá sin cast)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PrismaAny = any;

/** Puntos de venta del CUIT de prueba de AFIP SDK que se prueban en homologación (ver `elegirPtoVentaHomologacion`). */
const PTOS_VENTA_HOMOLOGACION = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

@Injectable()
export class LiquidacionesService {
  private readonly logger = new Logger(LiquidacionesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudinary: CloudinaryService,
    private readonly arcaClient: ArcaClientService,
    private readonly arcaConfig: ArcaConfigService,
    private readonly conceptosLiquidacion: ConceptosLiquidacionService,
    private readonly facturaPdf: FacturaPdfService,
    private readonly clerkUsers: ClerkVialtoRoleService,
    private readonly receptorPadron: ReceptorPadronService,
  ) {}

  /** Acceso a nuevos modelos Prisma pendientes de regenerar el cliente. */
  private get db(): PrismaAny {
    return this.prisma as PrismaAny;
  }

  /**
   * Cuenta corriente (lado proveedor) tras cualquier cambio de la liquidación: crea o
   * actualiza su movimiento, o lo compensa si se anuló (`liquidacion-cuenta-corriente.ts`).
   * Best-effort: la operación principal (ej. el CAE de ARCA) ya ocurrió, así que un error
   * acá se loguea en vez de cortar la respuesta.
   */
  private async sincronizarCuentaCorrienteLiquidacion(tenantId: string, liquidacionId: string) {
    try {
      await sincronizarCargoLiquidacionCc(this.prisma, tenantId, liquidacionId);
    } catch (e) {
      this.logger.error(
        `[cuenta-corriente] No se pudo sincronizar la liquidación ${liquidacionId}: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
  }

  private async tieneModulo(tenantId: string, modulo: string): Promise<boolean> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { clerkOrgId: tenantId },
      select: { modules: true },
    });
    return tenant?.modules.includes(modulo) ?? false;
  }

  private assertMonedaUnica(viajes: { monedaPrecioTransportistaExterno?: string | null }[]): string {
    if (viajes.length === 0) return 'ARS';
    const monedas = new Set(viajes.map((v) => v.monedaPrecioTransportistaExterno ?? 'ARS'));
    if (monedas.size > 1) {
      throw new BadRequestException(
        'Una liquidación no puede contener viajes en distintas monedas. Generá una liquidación por moneda.',
      );
    }
    return [...monedas][0];
  }

  /** Resuelve DTOs de líneas → snapshots listos para persistir / totales. */
  private async resolveConceptoLineas(
    tenantId: string,
    dtos: LiquidacionConceptoLineaDto[] | undefined,
  ): Promise<Array<ConceptoLineaInput & { conceptoLiquidacionId: string }>> {
    if (!dtos?.length) return [];
    const out: Array<ConceptoLineaInput & { conceptoLiquidacionId: string }> = [];
    let orden = 0;
    for (const dto of dtos) {
      const c = await this.conceptosLiquidacion.findActivoOrThrow(
        tenantId,
        dto.conceptoLiquidacionId,
      );
      out.push({
        conceptoLiquidacionId: c.id,
        nombreSnapshot: c.nombre,
        signo: dto.signo ?? c.signo,
        ivaPct: dto.ivaPct ?? c.ivaPct,
        monto: round2(dto.monto),
        cantidad: dto.cantidad != null && dto.cantidad > 0 ? dto.cantidad : 1,
        montoUnitario: dto.montoUnitario != null ? round2(dto.montoUnitario) : null,
        orden: orden++,
        modoAplicacion: dto.modoAplicacion ?? 'GENERAL',
        viajeId: dto.viajeId ?? null,
        detalle: dto.detalle?.trim() || null,
      });
    }
    return out;
  }

  private lineasFromStored(
    rows: Array<{
      nombreSnapshot: string;
      signo: string;
      ivaPct: number;
      monto: number;
      cantidad?: number | null;
      montoUnitario?: number | null;
      orden?: number;
      modoAplicacion?: string;
      viajeId?: string | null;
      detalle?: string | null;
    }> | null | undefined,
  ): ConceptoLineaInput[] {
    return (rows ?? []).map((r) => ({
      nombreSnapshot: r.nombreSnapshot,
      signo: r.signo as 'favor' | 'contra',
      ivaPct: r.ivaPct,
      monto: r.monto,
      cantidad: r.cantidad ?? 1,
      montoUnitario: r.montoUnitario ?? null,
      orden: r.orden,
      modoAplicacion: r.modoAplicacion,
      viajeId: r.viajeId,
      detalle: r.detalle ?? null,
    }));
  }

  /**
   * AFIP solo acepta alícuotas oficiales. Tasas libres (ej. 10%) se persisten
   * bien en borrador, pero al emitir hay que usar 0 / 2.5 / 5 / 10.5 / 21 / 27.
   */
  private assertAfipIvaRates(
    ivaPctDefault: number,
    lineas: ConceptoLineaInput[],
    viajes: ViajeLiquidacionPayload[] = [],
  ): void {
    const tasas = [
      ivaPctDefault,
      ...lineas.map((l) => l.ivaPct),
    ].filter((p) => Number.isFinite(p));
    const invalidas = [
      ...new Set(
        tasas
          .filter((p) => !isAfipIvaPct(p))
          .map((p) => Math.round(p * 10) / 10),
      ),
    ];
    if (invalidas.length > 0) {
      throw new BadRequestException(
        `La alícuota IVA ${invalidas.join(', ')}% no es válida para AFIP. ` +
          `Usá una de: ${AFIP_IVA_PCTS.join(', ')}.`,
      );
    }
    // Auditoría IVA (nov 2026, H2): el % del viaje y de sus tramos también va al
    // comprobante. Un % sin código de AFIP (ej. 22% de Uruguay) se informaba como 21%.
    const viajesInvalidos = viajes
      .map((v) => {
        const pcts = [
          ...(v.tramosIva?.length ? v.tramosIva.map((t) => t.ivaPct) : []),
          ...(v.tramosIva?.length ? [] : v.ivaPct != null ? [v.ivaPct] : []),
        ].filter((p) => Number.isFinite(p) && !isAfipIvaPct(p));
        return pcts.length
          ? `viaje #${v.numero} (${[...new Set(pcts.map((p) => Math.round(p * 10) / 10))].join(', ')}%)`
          : null;
      })
      .filter((s): s is string => s != null);
    if (viajesInvalidos.length > 0) {
      throw new BadRequestException(
        `No se puede emitir por ARCA: el IVA del transportista de ${viajesInvalidos.join(', ')} ` +
          `no es una alícuota de AFIP. Usá una de: ${AFIP_IVA_PCTS.join(', ')}. ` +
          'Se corrige en el viaje (% de IVA o tramos).',
      );
    }
  }

  /**
   * Método configurado por superadmin (panel Empresas, `Tenant.liquidacionAnulacionMetodo`)
   * para anular un CVLP (060): 'nota_credito_debito' (default) emite NC/ND vía AFIP SDK;
   * 'manual' registra la anulación en 2 pasos sin tocar ARCA (ver métodos más abajo).
   */
  private async getLiquidacionAnulacionMetodo(tenantId: string): Promise<'nota_credito_debito' | 'manual'> {
    const tenant = await this.db.tenant.findUnique({
      where: { clerkOrgId: tenantId },
      select: { liquidacionAnulacionMetodo: true },
    });
    return tenant?.liquidacionAnulacionMetodo === 'manual' ? 'manual' : 'nota_credito_debito';
  }

  async uploadComprobante(tenantId: string, file: Express.Multer.File): Promise<{ url: string }> {
    const name = file.originalname.toLowerCase();
    const isPdf = file.mimetype === 'application/pdf' || name.endsWith('.pdf');
    const isImage = file.mimetype.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif)$/.test(name);
    if (!isPdf && !isImage) {
      throw new BadRequestException('El comprobante debe ser un PDF o una imagen.');
    }
    const url = await this.cloudinary.uploadComprobanteArchivo(
      tenantId,
      file.buffer,
      file.originalname,
      file.mimetype,
    );
    return { url };
  }

  // ── Liquidaciones (CVLP Tipo 60) ──────────────────────────────────────────

  /** Vista previa del número que asigna "Comprobante interno" (se recalcula al guardar). */
  async siguienteNumeroInterno(tenantId: string): Promise<{ numero: string }> {
    return { numero: await siguienteNumeroInterno(this.prisma, tenantId) };
  }

  async createLiquidacion(tenantId: string, userId: string, dto: CreateLiquidacionDto) {
    const config = await this.arcaConfig.findPublic(tenantId);

    // Obtener el transportista o intermediario y su comisionPct
    const transportista = await (this.prisma as PrismaAny).transportista.findFirst({
      where: {
        id: dto.transportistaId,
        tenantId,
        tipo: { in: [...PROVEEDOR_TIPOS_FLETE] },
      },
      select: {
        id: true,
        tipo: true,
        condicionIva: true,
        pais: true,
        condicionTributaria: true,
        comisionPct: true,
      },
    });
    if (!transportista) {
      throw new NotFoundException('Transportista o intermediario no encontrado');
    }
    assertCondicionFiscalTransportista(transportista);

    // Determinar el % de comisión: dto (si se envió, incluyendo 0) > transportista > config default > 0
    const comisionPct =
      typeof dto.comisionPct === 'number' && Number.isFinite(dto.comisionPct)
        ? dto.comisionPct
        : (transportista.comisionPct ?? config?.comisionPctDefault ?? 0);

    // Obtener los viajes y validar que pertenezcan al tenant y al transportista
    const viajes = await this.prisma.viaje.findMany({
      where: {
        id: { in: dto.viajeIds },
        tenantId,
        OR: [
          { transportistaId: dto.transportistaId },
          { transportistaEfectivoId: dto.transportistaId },
        ],
      },
    });

    if (viajes.length !== dto.viajeIds.length) {
      throw new BadRequestException(
        'Algunos viajes no existen, no pertenecen al tenant o no corresponden al transportista indicado',
      );
    }

    const moneda = this.assertMonedaUnica(viajes);
    if (dto.moneda && dto.moneda !== moneda) {
      throw new BadRequestException(
        'La moneda especificada no coincide con la moneda de los viajes seleccionados.',
      );
    }

    const tieneLiquidoProductoArca = await this.tieneModulo(
      tenantId,
      'emision-liquido-producto-arca',
    );
    if (tieneLiquidoProductoArca && transportista.tipo === 'intermediario') {
      throw new BadRequestException(
        'Las liquidaciones a intermediarios no están habilitadas para empresas con emisión ARCA.',
      );
    }
    // Monotributista en empresa con ARCA o comprobante interno: liquidación manual, no se emite Líquido Producto.
    const numeroAutomatico = dto.numeroAutomatico === true;
    const manual =
      (tieneLiquidoProductoArca && esCondicionIvaMonotributo(transportista.condicionIva)) ||
      numeroAutomatico;
    // Factura del transportista por separado (Libro IVA): obligatoria en la liquidación manual (salvo comprobante interno).
    const cbteProveedor =
      manual && !numeroAutomatico
        ? resolverComprobanteManual({
            cbteTipo: dto.proveedorCbteTipo,
            ptoVenta: dto.proveedorPtoVenta,
            cbteNro: dto.proveedorCbteNro,
            numero: dto.numeroComprobanteProveedor,
          })
        : null;
    // Sin Líquido Producto (empresa sin ARCA o liquidación manual) la fecha de la liquidación
    // es la del comprobante del proveedor, y es obligatoria: es la fecha con la que entra a
    // Cuenta corriente (pedido de LSF, nov 2026: cargaban facturas viejas y quedaban con la
    // fecha de carga). Con ARCA manda la fecha de emisión del CVLP.
    const sinLiquidoProducto = !tieneLiquidoProductoArca || manual;
    const fechaCbte = dto.proveedorCbteFecha;
    if (sinLiquidoProducto && !fechaCbte) {
      throw new BadRequestException(
        manual && !numeroAutomatico
          ? 'Ingresá la fecha de la factura del transportista.'
          : 'Ingresá la fecha del comprobante.',
      );
    }
    // "Comprobante interno": número interno como comprobante del proveedor.
    const numeroInterno =
      numeroAutomatico
        ? await siguienteNumeroInterno(this.prisma, tenantId)
        : null;
    if (tieneLiquidoProductoArca && !manual && moneda === 'USD') {
      throw new BadRequestException(
        'Las liquidaciones emitidas con ARCA (Líquido Producto) deben ser en ARS.',
      );
    }

    // Verificar que ningún viaje ya tenga liquidación activa para este transportista
    await this.assertViajesSinLiquidacionActiva(tenantId, dto.transportistaId, viajes);

    // Obtener metadata de cada viaje para calcular montos
    const viajesConMeta = await this.prisma.viaje.findMany({
      where: { id: { in: dto.viajeIds }, tenantId },
      // Solo campos que necesitamos; metadata se lee del model
    });

    // Calcular montos
    let bruto = 0;
    const viajesDetalle: Array<{
      viajeId: string;
      tnOrigen: number | null;
      tnDestino: number | null;
      tarifaTransportista: number | null;
      subtotal: number;
      gastosAdmin: number;
    }> = [];

    for (const v of viajesConMeta) {
      const errorViaje = validarViajeParaLiquidar(v);
      if (errorViaje) {
        throw new BadRequestException(errorViaje);
      }

      const tnDestino = v.cantidadTransportista ?? null;
      const tnOrigen = null;
      const tarifaTransportista = v.precioUnitarioTransportista ?? null;

      // Desglose: cantidadTransportista × precioUnitarioTransportista. Viaje estándar: precioTransportistaExterno.
      const subtotal = tnDestino != null && tarifaTransportista != null
        ? round2(tnDestino * tarifaTransportista)
        : round2(v.precioTransportistaExterno ?? 0);

      // precioTransportistaExterno es siempre neto (sin IVA). El % de IVA del viaje
      // (precioTransportistaIvaIncluidoPct) y sus tramos SÍ se usan, en `viajesPayload`
      // más abajo: el flete de cada viaje tributa a su % (o por tramo) y, si el % es 0
      // y no hay tramos, al IVA de la liquidación. La comisión siempre usa el IVA de la
      // liquidación ("IVA sobre comisión").
      bruto += subtotal;
      viajesDetalle.push({
        viajeId: v.id,
        tnOrigen,
        tnDestino,
        tarifaTransportista,
        subtotal,
        gastosAdmin: 0,
      });
    }

    bruto = round2(bruto);
    const comision = round2(bruto * comisionPct / 100);
    // Los gastos del viaje viven en `otrosGastos` y no forman parte de la liquidación/CVLP.
    const gastosAdmin = 0;
    // Usar != null para respetar ivaPct === 0 (liquidar sin IVA).
    const ivaPct =
      dto.ivaPct != null && Number.isFinite(dto.ivaPct)
        ? dto.ivaPct
        : (config?.ivaGastosAdmin ?? 21);
    const lineasResueltas = await this.resolveConceptoLineas(tenantId, dto.conceptosLineas);
    const viajesPayload = viajesConMeta.map(v => {
      const tnDestino = v.cantidadTransportista ?? null;
      const tarifaTransportista = v.precioUnitarioTransportista ?? null;
      const subtotal = tnDestino != null && tarifaTransportista != null
        ? round2(tnDestino * tarifaTransportista)
        : round2(v.precioTransportistaExterno ?? 0);
      const vComision = round2(subtotal * comisionPct / 100);
      return {
        id: v.id,
        numero: v.numero ?? '',
        bruto: subtotal,
        comision: vComision,
        ivaPct: v.precioTransportistaIvaIncluidoPct || undefined,
        tramosIva: tramosIvaParaLiquidacion(
          subtotal,
          v.precioTransportistaIvaIncluidoPct,
          v.tramosTransportista,
        ),
      };
    });

    const montos = computeLiquidacionTotales({
      bruto,
      comision,
      ivaPctDefault: ivaPct,
      lineas: lineasResueltas,
      viajes: viajesPayload,
    });
    const gastosAdminIva = montos.impIva;
    const liquido = montos.liquido;

    let liquidacion;
    try {
      liquidacion = await this.prisma.liquidacion.create({
        data: {
          tenantId,
          transportistaId: dto.transportistaId,
          moneda,
          periodoDesde: new Date(dto.periodoDesde),
          periodoHasta: new Date(dto.periodoHasta),
          cantViajes: dto.viajeIds.length,
          bruto,
          comisionPct,
          comision,
          ivaPct,
          gastosAdmin,
          gastosAdminIva,
          liquido,
          estado: 'borrador',
          manual,
          cbteTipo: getCbteTipoCvlp(transportista.condicionIva, transportista.pais),
          ptoVenta: config?.ptoVentaCvlp ?? 0,
          comprobanteUrl: dto.comprobanteUrl ?? null,
          proveedorContrato: dto.proveedorContrato?.trim() || null,
          numeroComprobanteProveedor:
            cbteProveedor?.numero ??
            (numeroInterno || dto.numeroComprobanteProveedor?.trim() || null),
          proveedorCbteTipo: cbteProveedor?.cbteTipo ?? null,
          proveedorPtoVenta: cbteProveedor?.ptoVenta ?? null,
          proveedorCbteNro: cbteProveedor?.cbteNro ?? null,
          proveedorCbteFecha:
            sinLiquidoProducto && fechaCbte
              ? fechaCalendarioAr(fechaCbte)
              : null,
          observaciones: normalizarObservacionesFactura(dto.observaciones),
          createdBy: userId,
          updatedAt: new Date(),
          viajes: {
            create: viajesDetalle.map((d) => ({
              tenantId,
              viajeId: d.viajeId,
              tnOrigen: d.tnOrigen,
              tnDestino: d.tnDestino,
              tarifaTransportista: d.tarifaTransportista,
              subtotal: d.subtotal,
              gastosAdmin: d.gastosAdmin,
            })),
          },
        },
        include: { viajes: true },
      });

      if (lineasResueltas.length > 0) {
        await this.db.liquidacionConceptoLinea.createMany({
          data: lineasResueltas.map((l) => ({
            tenantId,
            liquidacionId: liquidacion.id,
            conceptoLiquidacionId: l.conceptoLiquidacionId,
            nombreSnapshot: l.nombreSnapshot,
            signo: l.signo,
            ivaPct: l.ivaPct,
            monto: l.monto,
            cantidad: l.cantidad ?? 1,
            montoUnitario: l.montoUnitario ?? null,
            orden: l.orden ?? 0,
            modoAplicacion: l.modoAplicacion ?? 'GENERAL',
            viajeId: l.viajeId ?? null,
            detalle: l.detalle ?? null,
          })),
        });
      }
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException(
          'La acción no es válida. Ya existe una liquidación previa para este transportista en uno de los viajes seleccionados.',
        );
      }
      throw e;
    }

    await syncLiquidacionEstadoViajes(this.db, tenantId, dto.viajeIds);
    await this.sincronizarCuentaCorrienteLiquidacion(tenantId, liquidacion.id);

    return this.findById(tenantId, liquidacion.id);
  }

  async updateLiquidacion(
    tenantId: string,
    id: string,
    dto: UpdateLiquidacionDto,
  ) {
    const liq = await this.prisma.liquidacion.findUnique({
      where: { id },
      include: {
        viajes: { select: { viajeId: true, viaje: { select: { numero: true, cantidadTransportista: true, precioUnitarioTransportista: true, precioTransportistaExterno: true, precioTransportistaIvaIncluidoPct: true, tramosTransportista: true } } } },
      },
    });
    if (!liq || liq.tenantId !== tenantId) {
      throw new NotFoundException('Liquidación no encontrada');
    }

    const wantsDatos =
      dto.periodoDesde !== undefined ||
      dto.periodoHasta !== undefined ||
      dto.comisionPct !== undefined ||
      dto.ivaPct !== undefined ||
      dto.conceptosLineas !== undefined ||
      dto.viajeIds !== undefined ||
      dto.observaciones !== undefined;

    const estadosEditables = new Set(['borrador', 'error', 'pendiente_cae']);
    if (wantsDatos && !estadosEditables.has(liq.estado)) {
      throw new BadRequestException(
        'Solo se pueden modificar período/comisión/IVA/conceptos/observaciones en liquidaciones en borrador, error o pendiente de CAE.',
      );
    }

    // Agregar/quitar viajes solo se permite con la liquidación en borrador —
    // una vez que entró al circuito de emisión (pendiente_cae/error) el conjunto
    // de viajes liquidados ya se comunicó/intentó comunicar a ARCA.
    if (dto.viajeIds !== undefined && liq.estado !== 'borrador') {
      throw new BadRequestException(
        'Solo se pueden agregar o quitar viajes de una liquidación en borrador.',
      );
    }

    if (
      dto.periodoDesde !== undefined &&
      dto.periodoHasta !== undefined &&
      new Date(dto.periodoHasta) < new Date(dto.periodoDesde)
    ) {
      throw new BadRequestException(
        'La fecha hasta debe ser posterior o igual a la fecha desde.',
      );
    }

    const data: Record<string, unknown> = { updatedAt: new Date() };

    if (dto.periodoDesde !== undefined) {
      data.periodoDesde = new Date(dto.periodoDesde);
    }
    if (dto.periodoHasta !== undefined) {
      data.periodoHasta = new Date(dto.periodoHasta);
    }
    if (dto.comprobanteUrl !== undefined) {
      data.comprobanteUrl = dto.comprobanteUrl || null;
    }
    if (dto.proveedorContrato !== undefined) {
      data.proveedorContrato = dto.proveedorContrato?.trim() || null;
    }
    if (dto.numeroComprobanteProveedor !== undefined) {
      data.numeroComprobanteProveedor = dto.numeroComprobanteProveedor?.trim() || null;
    }
    if (dto.observaciones !== undefined) {
      data.observaciones = normalizarObservacionesFactura(dto.observaciones);
    }

    // ── Reemplazo del conjunto de viajes (solo borrador) ────────────────────
    let viajesPayload = liq.viajes.map((v) => {
      const tnDestino = v.viaje.cantidadTransportista ?? null;
      const tarifaTransportista = v.viaje.precioUnitarioTransportista ?? null;
      const subtotal = tnDestino != null && tarifaTransportista != null
        ? round2(tnDestino * tarifaTransportista)
        : round2(v.viaje.precioTransportistaExterno ?? 0);
      return {
        id: v.viajeId,
        numero: v.viaje.numero ?? '',
        bruto: subtotal,
        comision: 0,
        ivaPct: v.viaje.precioTransportistaIvaIncluidoPct || undefined,
        tramosIva: tramosIvaParaLiquidacion(
          subtotal,
          v.viaje.precioTransportistaIvaIncluidoPct,
          v.viaje.tramosTransportista,
        ),
      };
    });
    let brutoActual = liq.bruto as number;
    let viajeIdsParaSync = viajesPayload.map((v) => v.id);

    if (dto.viajeIds !== undefined) {
      const nuevosIds = [...new Set(dto.viajeIds)];
      const viajesConMeta = await this.prisma.viaje.findMany({
        where: {
          id: { in: nuevosIds },
          tenantId,
          OR: [
            { transportistaId: liq.transportistaId },
            { transportistaEfectivoId: liq.transportistaId },
          ],
        },
      });
      if (viajesConMeta.length !== nuevosIds.length) {
        throw new BadRequestException(
          'Algunos viajes no existen, no pertenecen al tenant o no corresponden al transportista de la liquidación.',
        );
      }

      for (const v of viajesConMeta) {
        const errorViaje = validarViajeParaLiquidar(v);
        if (errorViaje) {
          throw new BadRequestException(errorViaje);
        }
      }

      const existentesSet = new Set(viajesPayload.map((v) => v.id));
      const agregados = viajesConMeta.filter((v) => !existentesSet.has(v.id));
      if (agregados.length > 0) {
        await this.assertViajesSinLiquidacionActiva(
          tenantId,
          liq.transportistaId,
          agregados,
        );
      }

      let brutoNuevo = 0;
      const viajesDetalle = viajesConMeta.map((v) => {
        const tnDestino = v.cantidadTransportista ?? null;
        const tarifaTransportista = v.precioUnitarioTransportista ?? null;
        const subtotal =
          tnDestino != null && tarifaTransportista != null
            ? round2(tnDestino * tarifaTransportista)
            : round2(v.precioTransportistaExterno ?? 0);
        brutoNuevo += subtotal;
        return {
          viajeId: v.id,
          tnOrigen: null as number | null,
          tnDestino,
          tarifaTransportista,
          subtotal,
          gastosAdmin: 0,
        };
      });
      brutoNuevo = round2(brutoNuevo);

      // Snapshot: se borra y recrea el detalle completo por viaje.
      await this.prisma.liquidacionViaje.deleteMany({
        where: { liquidacionId: id },
      });
      await this.prisma.liquidacionViaje.createMany({
        data: viajesDetalle.map((d) => ({
          tenantId,
          liquidacionId: id,
          viajeId: d.viajeId,
          tnOrigen: d.tnOrigen,
          tnDestino: d.tnDestino,
          tarifaTransportista: d.tarifaTransportista,
          subtotal: d.subtotal,
          gastosAdmin: d.gastosAdmin,
        })),
      });

      // Conceptos "por viaje puntual" cuyo viaje se quitó quedan huérfanos —
      // se degradan a GENERAL para no perder el monto cargado por el usuario.
      if (dto.conceptosLineas === undefined) {
        await this.db.liquidacionConceptoLinea.updateMany({
          where: {
            liquidacionId: id,
            modoAplicacion: 'VIAJE_PUNTUAL',
            viajeId: { notIn: nuevosIds },
          },
          data: { modoAplicacion: 'GENERAL', viajeId: null },
        });
      }

      viajeIdsParaSync = [...new Set([...viajeIdsParaSync, ...nuevosIds])];
      viajesPayload = viajesConMeta.map((v) => {
        const tnDestino = v.cantidadTransportista ?? null;
        const tarifaTransportista = v.precioUnitarioTransportista ?? null;
        const subtotal =
          tnDestino != null && tarifaTransportista != null
            ? round2(tnDestino * tarifaTransportista)
            : round2(v.precioTransportistaExterno ?? 0);
        return {
          id: v.id,
          numero: v.numero ?? '',
          bruto: subtotal,
          comision: 0,
          ivaPct: v.precioTransportistaIvaIncluidoPct || undefined,
          tramosIva: tramosIvaParaLiquidacion(
            subtotal,
            v.precioTransportistaIvaIncluidoPct,
            v.tramosTransportista,
          ),
        };
      });
      brutoActual = brutoNuevo;
      data.cantViajes = nuevosIds.length;
      data.bruto = brutoNuevo;
    }

    const needsRecalc =
      dto.comisionPct !== undefined ||
      dto.ivaPct !== undefined ||
      dto.conceptosLineas !== undefined ||
      dto.viajeIds !== undefined;

    if (needsRecalc) {
      const comisionPct =
        dto.comisionPct !== undefined ? dto.comisionPct : liq.comisionPct;
      const bruto = brutoActual;
      
      for (const v of viajesPayload) {
        v.comision = round2((v.bruto ?? 0) * comisionPct / 100);
      }
      const comision = round2(bruto * comisionPct / 100);

      let ivaPct = dto.ivaPct;
      if (ivaPct === undefined) {
        // Conservar el snapshot de la liquidación; solo cae a config si es legado sin ivaPct.
        const stored = (liq as { ivaPct?: number | null }).ivaPct;
        if (stored != null) {
          ivaPct = stored;
        } else {
          const config = await this.arcaConfig.findPublic(tenantId);
          ivaPct = config?.ivaGastosAdmin ?? 21;
        }
      }

      const lineasResueltas =
        dto.conceptosLineas !== undefined
          ? await this.resolveConceptoLineas(tenantId, dto.conceptosLineas)
          : this.lineasFromStored(
              await this.db.liquidacionConceptoLinea.findMany({
                where: { liquidacionId: id },
                orderBy: { orden: 'asc' },
              }),
            );

      // No incluir gastos administrativos en el cálculo (siempre 0).
      const montos = computeLiquidacionTotales({
        bruto,
        comision,
        ivaPctDefault: ivaPct,
        lineas: lineasResueltas,
        viajes: viajesPayload,
      });
      data.comisionPct = comisionPct;
      data.comision = comision;
      data.ivaPct = ivaPct;
      data.gastosAdmin = 0;
      data.gastosAdminIva = montos.impIva;
      data.liquido = montos.liquido;

      if (dto.conceptosLineas !== undefined) {
        await this.db.liquidacionConceptoLinea.deleteMany({
          where: { liquidacionId: id },
        });
        if (lineasResueltas.length > 0) {
          await this.db.liquidacionConceptoLinea.createMany({
            data: lineasResueltas.map((l) => ({
              tenantId,
              liquidacionId: id,
              conceptoLiquidacionId:
                'conceptoLiquidacionId' in l
                  ? (l as { conceptoLiquidacionId: string }).conceptoLiquidacionId
                  : null,
              nombreSnapshot: l.nombreSnapshot,
              signo: l.signo,
              ivaPct: l.ivaPct,
              monto: l.monto,
              cantidad: l.cantidad ?? 1,
              montoUnitario: l.montoUnitario ?? null,
              orden: l.orden ?? 0,
              modoAplicacion: l.modoAplicacion ?? 'GENERAL',
              viajeId: l.viajeId ?? null,
              detalle: l.detalle ?? null,
            })),
          });
        }
      }
    }

    // Borrador viejo de un monotributista (anterior a `manual`): al guardarlo pasa a manual,
    // así no queda trabado sin poder emitirse.
    let pasaAManual = false;
    if (liq.estado === 'borrador' && !liq.manual) {
      const t = await this.prisma.transportista.findFirst({
        where: { id: liq.transportistaId, tenantId },
        select: { condicionIva: true },
      });
      pasaAManual =
        esCondicionIvaMonotributo(t?.condicionIva) &&
        (await this.tieneModulo(tenantId, 'emision-liquido-producto-arca'));
      if (pasaAManual) data.manual = true;
    }

    // Liquidación manual: la factura del transportista va por separado (Libro IVA) y es
    // obligatoria; no se puede borrar. Si solo llega el texto ("Adjuntar comprobante"), se
    // interpreta. La fecha se conserva si no viene. Un borrador viejo que recién pasa a manual
    // no la exige en este guardado (la edición todavía no muestra esos campos).
    const tocaCbteProveedor =
      dto.numeroComprobanteProveedor !== undefined ||
      dto.proveedorCbteTipo !== undefined ||
      dto.proveedorPtoVenta !== undefined ||
      dto.proveedorCbteNro !== undefined ||
      dto.proveedorCbteFecha !== undefined;
    if ((liq.manual || pasaAManual) && tocaCbteProveedor) {
      if (esNumeroInterno(liq.numeroComprobanteProveedor)) {
        if (dto.numeroComprobanteProveedor !== undefined) {
          data.numeroComprobanteProveedor = dto.numeroComprobanteProveedor?.trim() || null;
        }
        if (dto.proveedorCbteFecha !== undefined) {
          data.proveedorCbteFecha = dto.proveedorCbteFecha ? fechaCalendarioAr(dto.proveedorCbteFecha) : null;
        }
      } else {
        const cbte = resolverComprobanteManual({
          cbteTipo: dto.proveedorCbteTipo,
          ptoVenta: dto.proveedorPtoVenta,
          cbteNro: dto.proveedorCbteNro,
          numero:
            dto.numeroComprobanteProveedor === undefined
              ? liq.numeroComprobanteProveedor
              : dto.numeroComprobanteProveedor,
        });
        const fecha = dto.proveedorCbteFecha ?? liq.proveedorCbteFecha?.toISOString();
        if (!fecha) {
          throw new BadRequestException('Ingresá la fecha de la factura del transportista.');
        }
        Object.assign(data, {
          numeroComprobanteProveedor: cbte.numero,
          proveedorCbteTipo: cbte.cbteTipo,
          proveedorPtoVenta: cbte.ptoVenta,
          proveedorCbteNro: cbte.cbteNro,
          proveedorCbteFecha: fechaCalendarioAr(fecha),
        });
      }
    } else if (
      dto.proveedorCbteFecha !== undefined &&
      !(await this.tieneModulo(tenantId, 'emision-liquido-producto-arca'))
    ) {
      // Empresa sin ARCA: la fecha del comprobante del proveedor se edita y no se puede borrar
      // (es la fecha de la liquidación en Cuenta corriente).
      if (!dto.proveedorCbteFecha) {
        throw new BadRequestException('Ingresá la fecha del comprobante.');
      }
      data.proveedorCbteFecha = fechaCalendarioAr(dto.proveedorCbteFecha);
    }

    await this.prisma.liquidacion.update({ where: { id }, data });

    if (dto.viajeIds !== undefined || pasaAManual) {
      await syncLiquidacionEstadoViajes(this.db, tenantId, viajeIdsParaSync);
    }
    // Montos o viajes pudieron cambiar: el movimiento de la liquidación se actualiza.
    await this.sincronizarCuentaCorrienteLiquidacion(tenantId, id);

    return this.findById(tenantId, id);
  }

  /**
   * Emite la liquidación CVLP Tipo 60 a ARCA (AFIP) y obtiene el CAE.
   *
   * Solo se puede emitir desde `borrador` o `error`. El estado pasa a `pendiente_cae`
   * antes del request HTTP para evitar race conditions. Si AFIP no responde por
   * problemas de red, queda en `pendiente_cae` (HTTP 200). Si rechaza la solicitud,
   * pasa a `error` con el motivo guardado en `arcaError` (HTTP 422).
   */
  async emitirLiquidacion(
    tenantId: string,
    liquidacionId: string,
    ptoVenta?: number,
    /** `YYYY-MM-DD` elegido por el usuario; sin valor, la fecha es hoy. */
    fechaEmision?: string,
  ) {
    const liquidacion = await this.prisma.liquidacion.findUnique({
      where: { id: liquidacionId },
      include: {
        viajes: {
          include: {
            viaje: {
              select: {
                id: true,
                numero: true,
                cantidadTransportista: true,
                precioUnitarioTransportista: true,
                precioTransportistaExterno: true,
                precioTransportistaIvaIncluidoPct: true,
                tramosTransportista: true,
                cliente: {
                  select: {
                    nombre: true,
                    idFiscal: true,
                    direccion: true,
                    pais: true,
                    condicionTributaria: true,
                  },
                },
              },
            },
          },
        },
        transportista: {
          select: {
            tipo: true,
            nombre: true,
            idFiscal: true,
            condicionIva: true,
            domicilio: true,
            pais: true,
            condicionTributaria: true,
          },
        },
      },
    });

    if (!liquidacion || liquidacion.tenantId !== tenantId) {
      throw new NotFoundException('Liquidación no encontrada');
    }

    if (liquidacion.estado === 'autorizado') {
      throw new ConflictException('La liquidación ya tiene CAE autorizado');
    }
    if (liquidacion.estado === 'anulado') {
      throw new BadRequestException('La liquidación está anulada');
    }
    if (liquidacion.estado === 'pendiente_anulacion') {
      throw new BadRequestException('La liquidación está pendiente de anulación');
    }
    if (liquidacion.transportista?.tipo === 'intermediario') {
      throw new BadRequestException(
        'Las liquidaciones a intermediarios no se emiten por ARCA.',
      );
    }
    if (liquidacion.manual || esCondicionIvaMonotributo(liquidacion.transportista?.condicionIva)) {
      throw new BadRequestException(
        liquidacion.manual
          ? 'Una liquidación manual o con comprobante interno no se emite por ARCA.'
          : 'A un transportista monotributista no se le emite Líquido Producto: la liquidación queda manual, con la factura del transportista adjunta.',
      );
    }
    if (liquidacion.moneda === 'USD') {
      throw new BadRequestException(
        'No se pueden emitir liquidaciones en USD por ARCA.',
      );
    }
    // Fail-fast: ARCA no admite un comprobante por $0 (el borrador sí se puede guardar).
    if (!(liquidacion.bruto > 0)) {
      throw new BadRequestException(
        'No se puede emitir una liquidación con monto $0. Revisá los viajes y sus importes.',
      );
    }

    // Fecha de emisión elegida (ej. liquidaciones del mes anterior hechas los primeros
    // días del mes). Fail-fast: fuera de la ventana de AFIP se rechaza antes de marcar
    // la liquidación como pendiente; el chequeo contra el último comprobante va más abajo.
    const fechaEmisionElegida = fechaEmision ? fechaCalendarioAr(fechaEmision) : null;
    if (fechaEmisionElegida) resolveFechaCbteFactura(fechaEmisionElegida);

    const config = await this.arcaConfig.findWithApiKey(tenantId);
    // Punto de venta editable por operación; si no se envía, se usa el de ArcaConfig.
    const ptoVentaFinal = ptoVenta ?? config.ptoVentaCvlp;

    // Fail-fast: PDF CVLP no debe emitirse con secciones vacías (emisor / transportista / cliente).
    assertCvlpEmitDatosCompletos({
      emisor: config,
      transportista: liquidacion.transportista,
      cliente: liquidacion.viajes?.[0]?.viaje?.cliente,
    });

    // Re-evaluamos el cbteTipo dinámicamente para dar retrocompatibilidad a borradores
    // históricos que hayan quedado con el default(60) siendo monotributistas.
    // Lanza BadRequestException si falta el dato, logrando el fail-fast antes de tocar la BD.
    const cbteTipoFinal = getCbteTipoCvlp(
      liquidacion.transportista?.condicionIva,
      liquidacion.transportista?.pais,
    );

    // Idempotencia: si el payload no cambió y hay un hash previo, no re-emitir
    const payloadHash = this.buildPayloadHash(liquidacion.id, liquidacion.liquido, config.ambiente);
    if (liquidacion.estado === 'pendiente_cae' && liquidacion.payloadHash === payloadHash) {
      throw new ConflictException(
        'La liquidación ya tiene una solicitud de CAE en curso. Esperar la respuesta o usar reintento.',
      );
    }

    // Fail-fast: CUIT del transportista inactivo/apócrifo en el padrón (solo producción).
    if (liquidacion.transportista) {
      await this.receptorPadron.assertReceptorActivo(
        tenantId,
        config.ambiente,
        liquidacion.transportista,
        'transportista',
      );
    }

    // impNeto/IVA/total: flete + comisión + conceptos configurables.
    // Preferir el snapshot de la liquidación para no pisar un override puntual.
    const ivaPct =
      (liquidacion as { ivaPct?: number | null }).ivaPct ??
      config?.ivaGastosAdmin ??
      21;
    const lineasDb = await this.db.liquidacionConceptoLinea.findMany({
      where: { liquidacionId },
      orderBy: { orden: 'asc' },
    });
    const lineas = this.lineasFromStored(lineasDb);
    const viajesPayload: ViajeLiquidacionPayload[] = liquidacion.viajes.map((v) => {
      const tnDestino = v.viaje.cantidadTransportista ?? null;
      const tarifaTransportista = v.viaje.precioUnitarioTransportista ?? null;
      const subtotal = tnDestino != null && tarifaTransportista != null
        ? round2(tnDestino * tarifaTransportista)
        : round2(v.viaje.precioTransportistaExterno ?? 0);
      return {
        id: v.viajeId,
        numero: v.viaje.numero ?? '',
        bruto: subtotal,
        comision: round2(subtotal * liquidacion.comisionPct / 100),
        ivaPct: v.viaje.precioTransportistaIvaIncluidoPct || undefined,
        tramosIva: tramosIvaParaLiquidacion(
          subtotal,
          v.viaje.precioTransportistaIvaIncluidoPct,
          v.viaje.tramosTransportista,
        ),
      };
    });
    this.assertAfipIvaRates(ivaPct, lineas, viajesPayload);

    const conceptos = buildCvlpConceptosList({
      bruto: liquidacion.bruto,
      comision: liquidacion.comision,
      ivaPctDefault: ivaPct,
      lineas,
      viajes: viajesPayload,
    });
    const montos = computeLiquidacionTotales({
      bruto: liquidacion.bruto,
      comision: liquidacion.comision,
      ivaPctDefault: ivaPct,
      lineas,
      viajes: viajesPayload,
    });

    // Auditoría IVA (nov 2026, H1): no emitir si el comprobante que va a ARCA no
    // coincide con lo que muestra la liquidación (salvo centavos de redondeo).
    // Los totales del comprobante no dependen de la cabecera (número, fecha, receptor).
    const previaArca = buildComprobanteCvlp(
      {} as Parameters<typeof buildComprobanteCvlp>[0],
      conceptos,
      ivaPct,
    );
    const comparacion = compararTotalesCvlp(
      montos,
      previaArca,
      redondeosLiquidacion({ ivaPctDefault: ivaPct, lineas, viajes: viajesPayload }),
    );
    if (!comparacion.coincide) {
      const $ = (n: number) =>
        `$${n.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      this.logger.warn(
        `[emitirLiquidacion] ${liquidacionId} bloqueada: sistema ${JSON.stringify(montos)} vs ARCA ` +
          `${JSON.stringify({ impNeto: previaArca.impNeto, impIva: previaArca.impIva, impTotal: previaArca.impTotal })}`,
      );
      throw new BadRequestException(
        `No se emitió: el comprobante que se enviaría a ARCA no coincide con la liquidación. ` +
          `Liquidación: neto ${$(montos.impNeto)}, IVA ${$(montos.impIva)}, total ${$(montos.liquido)}. ` +
          `ARCA: neto ${$(previaArca.impNeto)}, IVA ${$(previaArca.impIva)}, total ${$(previaArca.impTotal)}. ` +
          'Suele pasar cuando la comisión tiene un IVA distinto al del flete (por ejemplo, IVA sobre comisión en 0) ' +
          'o hay un concepto en contra sin IVA. Revisá esos datos o consultá con soporte.',
      );
    }

    // Autocuración: si se editaron conceptos y el líquido quedó desfasado, alinear antes de AFIP.
    if (
      montos.liquido !== liquidacion.liquido ||
      montos.impIva !== liquidacion.gastosAdminIva
    ) {
      await this.prisma.liquidacion.updateMany({
        where: { id: liquidacionId, tenantId },
        data: {
          gastosAdminIva: montos.impIva,
          liquido: montos.liquido,
          updatedAt: new Date(),
        },
      });
    }

    // Marcar como pendiente antes de llamar a AFIP SDK
    const { count: lockCount } = await this.prisma.liquidacion.updateMany({
      where: {
        id: liquidacionId,
        tenantId,
        estado: { in: ['borrador', 'error'] },
      },
      data: {
        estado: 'pendiente_cae',
        payloadHash,
        reintentos: (liquidacion.reintentos ?? 0) + 1, // updateMany no soporta increment
        updatedAt: new Date(),
      },
    });

    if (lockCount === 0) {
      // El estado cambió concurrentemente; refrescamos desde BD para dar el mensaje preciso.
      const current = await this.findById(tenantId, liquidacionId);
      throw new ConflictException(
        `La liquidación no puede emitirse porque su estado actual es "${current.estado}". ` +
        'Solo se permite emitir desde "borrador" o "error".',
      );
    }

    const viajeIdsLiquidacion = liquidacion.viajes.map((v) => v.viajeId);
    await syncLiquidacionEstadoViajes(this.db, tenantId, viajeIdsLiquidacion);

    try {

      // Obtener el próximo número de comprobante
      const { CbteNro: ultimoCbte } = await this.arcaClient.getUltimoComprobante(
        config.apiKey,
        config.cuitEmisor,
        config.ambiente as 'homologacion' | 'produccion',
        ptoVentaFinal,
        cbteTipoFinal,
        tenantId,
        liquidacionId,
        undefined,
        config.certPem,
        config.keyPem,
      );
      const cbteNro = ultimoCbte + 1;

      // Valida que el número local coincida con el esperado por AFIP (protege contra desfasajes).
      this.validarCorrelatividad(liquidacion.cbteNro, cbteNro, 'Liquidación');

      let fechaCbte: string;
      if (fechaEmisionElegida) {
        // Se informa la fecha elegida tal cual (mismo criterio que la factura): AFIP exige
        // fechas no decrecientes por punto de venta, así que se valida contra el último.
        const ultimoFecha =
          ultimoCbte > 0
            ? await this.arcaClient.getFechaComprobanteAutorizado(
                config.apiKey,
                config.cuitEmisor,
                config.ambiente as 'homologacion' | 'produccion',
                ptoVentaFinal,
                cbteTipoFinal,
                ultimoCbte,
                config.certPem,
                config.keyPem,
              )
            : null;
        fechaCbte = resolveFechaCbteFactura(fechaEmisionElegida, ultimoFecha);
      } else {
        fechaCbte = formatFechaCbte(new Date());
      }
      const docNroReal = liquidacion.transportista?.idFiscal
        ? Number(liquidacion.transportista.idFiscal.replace(/-/g, ''))
        : 0;
      const condicionIvaReceptorId = liquidacion.transportista?.condicionIva ?? 1;
      const receptor = resolveReceptorAfip({
        ambiente: config.ambiente as 'homologacion' | 'produccion',
        cbteTipo: cbteTipoFinal,
        docNroReal,
        condicionIvaReceptorId,
      });

      const cabeceraBase = {
        cuit: config.cuitEmisor,
        ptoVenta: ptoVentaFinal,
        cbteTipo: cbteTipoFinal,
        cbteNro,
        fechaCbte,
        concepto: 1,
        docTipo: receptor.docTipo,
        docNro: receptor.docNro,
        condicionIvaReceptorId: receptor.condicionIvaReceptorId,
      };

      const cvlp = buildComprobanteCvlp(cabeceraBase, conceptos, ivaPct);
      const arcaRequest = mapCvlpToArcaRequest(cvlp, config.ambiente as 'homologacion' | 'produccion');

      const response = await this.arcaClient.autorizarComprobante(
        config.apiKey,
        arcaRequest,
        tenantId,
        liquidacionId,
        undefined,
        config.certPem,
        config.keyPem,
        cvlp as unknown as Record<string, unknown>, // auditMetadata
      );

      // AFIP autorizó: guardar CAE, fecha de vencimiento y pasar a autorizado.
      await this.prisma.liquidacion.updateMany({
        where: { id: liquidacionId, tenantId },
        data: {
          estado: 'autorizado',
          cbteTipo: cbteTipoFinal, // Actualizamos por si era un borrador viejo
          cbteNro,
          ptoVenta: ptoVentaFinal,
          cae: response.CAE,
          caeFechaVto: parseAfipDate(response.CAEFchVto),
          fechaEmision: parseAfipDate(fechaCbte), // CbteFch autorizado (medianoche UTC)
          ambiente: config.ambiente, // 'produccion' | 'homologacion' con el que se emitió
          arcaError: null,
          gastosAdmin: 0,
          // Se guarda lo que ARCA autorizó (auditoría IVA, nov 2026): el freno de arriba
          // ya garantizó que difiere de la liquidación a lo sumo en centavos de redondeo,
          // y así el PDF, el QR y la cuenta corriente coinciden con el comprobante.
          gastosAdminIva: cvlp.impIva,
          liquido: cvlp.impTotal,
          updatedAt: new Date(),
        },
      });
      await syncLiquidacionEstadoViajes(this.db, tenantId, viajeIdsLiquidacion);
      // Ya tiene número de AFIP y su líquido final.
      await this.sincronizarCuentaCorrienteLiquidacion(tenantId, liquidacionId);

      return this.findById(tenantId, liquidacionId);
    } catch (err) {
      const isConectividad =
        err instanceof ArcaException && err.code === ARCA_ERROR_CODES.CONECTIVIDAD;
      const errMsg =
        err instanceof ArcaException
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);

      // Persistir el nuevo estado antes de responder al caller.
      // Conectividad (timeout/red) → pendiente_cae. Rechazo de AFIP → error.
      await this.prisma.liquidacion.updateMany({
        where: { id: liquidacionId, tenantId },
        data: {
          estado: isConectividad ? 'pendiente_cae' : 'error',
          arcaError: errMsg,
          arcaErrorDetalle:
            err instanceof ArcaException ? (err.detalle ?? null) : null,
          updatedAt: new Date(),
        } as PrismaAny,
      });
      await syncLiquidacionEstadoViajes(this.db, tenantId, viajeIdsLiquidacion);

      if (isConectividad) {
        // No lanzar excepción HTTP: el frontend recibe la entidad en pendiente_cae
        // y puede mostrar un banner informativo en lugar de un error bloqueante.
        this.logger.warn(`[emitirLiquidacion] ${liquidacionId} pendiente_cae por fallo de conectividad`);
        return this.findById(tenantId, liquidacionId);
      }

      this.logger.error(`Error al emitir liquidación ${liquidacionId}: ${errMsg}`);
      throw new UnprocessableEntityException({
        message: errMsg,
        detalle: err instanceof ArcaException ? err.detalle : undefined,
      });
    }
  }

  /**
   * Anula una liquidación autorizada emitiendo vía AFIP un comprobante estándar
   * (Nota de Crédito 3/8 o Nota de Débito 2/7, elegible por `tipoAnulacion`)
   * asociado al CVLP original (CbtesAsoc). Importes en positivo: AFIP rechaza el
   * 065 (no existe en WS) y los negativos. Tras éxito, estado → `anulado`;
   * el CVLP original (CAE/PDF) se conserva. Requiere `motivo` y libera viajes.
   */
  async anularLiquidacion(
    tenantId: string,
    liquidacionId: string,
    userId: string,
    dto: AnularLiquidacionDto,
  ) {
    const motivo = String(dto?.motivo ?? '').trim();
    if (!motivo) {
      throw new BadRequestException('El motivo de anulación es obligatorio.');
    }
    const tipoAnulacion = dto?.tipoAnulacion;

    const liquidacion = await this.prisma.liquidacion.findUnique({
      where: { id: liquidacionId },
      include: { viajes: { select: { viajeId: true, viaje: { select: { numero: true, cantidadTransportista: true, precioUnitarioTransportista: true, precioTransportistaExterno: true, precioTransportistaIvaIncluidoPct: true, tramosTransportista: true } } } } },
    });
    if (!liquidacion || liquidacion.tenantId !== tenantId) {
      throw new NotFoundException('Liquidación no encontrada');
    }
    if (liquidacion.estado !== 'autorizado') {
      throw new BadRequestException('Solo se pueden anular liquidaciones con CAE autorizado');
    }
    if (!liquidacion.cbteNro || !liquidacion.ptoVenta) {
      throw new BadRequestException('La liquidación no tiene número de comprobante');
    }
    if ((liquidacion as { anulacionCae?: string | null }).anulacionCae) {
      throw new BadRequestException('Esta liquidación ya tiene un comprobante de anulación.');
    }

    const metodoAnulacion = await this.getLiquidacionAnulacionMetodo(tenantId);
    if (metodoAnulacion === 'manual') {
      throw new BadRequestException(
        'Este tenant tiene configurada la anulación manual del CVLP (060). ' +
          'Usá "Marcar pendiente de anulación" y después "Confirmar anulación" en vez de este endpoint.',
      );
    }

    const config = await this.arcaConfig.findWithApiKey(tenantId);
    const transportista = await (this.prisma as PrismaAny).transportista.findUnique({
      where: { id: liquidacion.transportistaId },
      select: { idFiscal: true, condicionIva: true },
    });

    // AFIP no habilita la NC 065 ni importes negativos por web service. El CVLP se
    // anula con una Nota de Crédito estándar (tipo 3 clase A / 8 clase B) asociada
    // al 060/061 original mediante CbtesAsoc. Verificado contra AFIP (devuelve CAE).
    const cbteTipoAnulacion = getCbteTipoAnulacionCvlp(
      transportista?.condicionIva,
      tipoAnulacion ??
        (config as { anulacionTipoComprobante?: 'nota_credito' | 'nota_debito' })
          .anulacionTipoComprobante,
      liquidacion.cbteTipo,
    );
    const viajeIds = liquidacion.viajes.map((v) => v.viajeId);

    try {
      const { CbteNro: ultimoCbte } = await this.arcaClient.getUltimoComprobante(
        config.apiKey,
        config.cuitEmisor,
        config.ambiente as 'homologacion' | 'produccion',
        config.ptoVentaCvlp,
        cbteTipoAnulacion,
        tenantId,
        liquidacionId,
        undefined,
        config.certPem,
        config.keyPem,
      );
      const cbteNro = ultimoCbte + 1;

      const docNroReal = transportista?.idFiscal
        ? Number(transportista.idFiscal.replace(/-/g, ''))
        : 0;
      const condicionIvaReceptorId = transportista?.condicionIva ?? 1;
      const receptor = resolveReceptorAfip({
        ambiente: config.ambiente as 'homologacion' | 'produccion',
        cbteTipo: cbteTipoAnulacion,
        docNroReal,
        condicionIvaReceptorId,
      });
      const ivaPct =
        (liquidacion as { ivaPct?: number | null }).ivaPct ??
        config?.ivaGastosAdmin ??
        21;

      // Importes en positivo: la Nota de Crédito acredita por su tipo, no por signo.
      const lineasDb = await this.db.liquidacionConceptoLinea.findMany({
        where: { liquidacionId },
        orderBy: { orden: 'asc' },
      });
      const viajesPayload = liquidacion.viajes.map((v) => {
        const tnDestino = v.viaje.cantidadTransportista ?? null;
        const tarifaTransportista = v.viaje.precioUnitarioTransportista ?? null;
        const subtotal = tnDestino != null && tarifaTransportista != null
          ? round2(tnDestino * tarifaTransportista)
          : round2(v.viaje.precioTransportistaExterno ?? 0);
        return {
          id: v.viajeId,
          numero: v.viaje.numero ?? '',
          bruto: subtotal,
          comision: round2(subtotal * liquidacion.comisionPct / 100),
          ivaPct: v.viaje.precioTransportistaIvaIncluidoPct || undefined,
          tramosIva: tramosIvaParaLiquidacion(
            subtotal,
            v.viaje.precioTransportistaIvaIncluidoPct,
            v.viaje.tramosTransportista,
          ),
        };
      });

      const conceptos = buildCvlpConceptosList({
        bruto: Number(liquidacion.bruto || 0),
        comision: Number(liquidacion.comision || 0),
        ivaPctDefault: ivaPct,
        lineas: this.lineasFromStored(lineasDb),
        viajes: viajesPayload,
      });

      const ultimoFecha =
        config.ambiente !== 'produccion' && ultimoCbte > 0
          ? await this.arcaClient.getFechaComprobanteAutorizado(
              config.apiKey,
              config.cuitEmisor,
              config.ambiente as 'homologacion' | 'produccion',
              config.ptoVentaCvlp,
              cbteTipoAnulacion,
              ultimoCbte,
              config.certPem,
              config.keyPem,
            )
          : null;
      const fechaNc = resolveFechaCbteEmision(
        config.ambiente as 'homologacion' | 'produccion',
        new Date(),
        ultimoFecha,
      );
      if (config.ambiente !== 'produccion') {
        assertFechaCbteHomologacionEnVentana(fechaNc);
      }
      const fechaCvlpAsoc = await this.resolveFechaCbteOriginal(liquidacionId, liquidacion);

      const cabeceraBase = {
        cuit: config.cuitEmisor,
        ptoVenta: config.ptoVentaCvlp,
        cbteTipo: cbteTipoAnulacion,
        cbteNro,
        fechaCbte: fechaNc,
        concepto: 1,
        docTipo: receptor.docTipo,
        docNro: receptor.docNro,
        condicionIvaReceptorId: receptor.condicionIvaReceptorId,
      };

      const cvlp = buildComprobanteCvlp(cabeceraBase, conceptos, ivaPct);
      const cbtesAsoc = [
        {
          Tipo: liquidacion.cbteTipo,
          PtoVta: liquidacion.ptoVenta,
          Nro: liquidacion.cbteNro,
          Cuit: String(config.cuitEmisor).replace(/[-\s]/g, ''),
          CbteFch: fechaCvlpAsoc,
        },
      ];
      const arcaRequest = mapCvlpToArcaRequest(
        cvlp,
        config.ambiente as 'homologacion' | 'produccion',
        cbtesAsoc,
      );

      const authResult = await this.arcaClient.autorizarComprobante(
        config.apiKey,
        arcaRequest,
        tenantId,
        liquidacionId,
        undefined,
        config.certPem,
        config.keyPem,
        {
          ...(cvlp as unknown as Record<string, unknown>),
          cbtesAsoc,
          anulacionDe: {
            cbteTipo: liquidacion.cbteTipo,
            cbteNro: liquidacion.cbteNro,
            ptoVenta: liquidacion.ptoVenta,
            cae: liquidacion.cae,
          },
        },
      );

      const caeFechaVto = parseAfipDate(authResult.CAEFchVto);
      const anuladoAt = new Date();
      const anuladoPorLabel =
        (await this.clerkUsers.getUserDisplayLabel(userId))?.trim() || null;

      // El CVLP original se conserva (CAE / número / PDF siguen disponibles).
      await this.prisma.liquidacion.update({
        where: { id: liquidacionId },
        data: {
          estado: 'anulado',
          anulacionCbteTipo: cbteTipoAnulacion,
          anulacionCbteNro: cbteNro,
          anulacionPtoVenta: config.ptoVentaCvlp,
          anulacionCae: authResult.CAE,
          anulacionCaeFechaVto: caeFechaVto,
          anulacionFecha: anuladoAt,
          motivoAnulacion: motivo,
          anuladoPor: userId,
          anuladoAt,
          updatedAt: anuladoAt,
        } as PrismaAny,
      });

      // Los vínculos LiquidacionViaje se conservan (auditoría); al estar anulada,
      // el sync recalcula liquidacionEstado = 'anulado' y libera el viaje para re-liquidar.
      await syncLiquidacionEstadoViajes(this.db, tenantId, viajeIds);
      // VTO-431: crédito (Haber) que compensa la liquidación (comprobante: la NC/ND).
      await this.sincronizarCuentaCorrienteLiquidacion(tenantId, liquidacionId);

      const updated = await this.findById(tenantId, liquidacionId);
      // Asegura nombre en la respuesta inmediata (findById también lo resuelve).
      return { ...updated, anuladoPorNombre: anuladoPorLabel };
    } catch (err) {
      const errMsg =
        err instanceof ArcaException
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      this.logger.error(`Error al anular liquidación ${liquidacionId}: ${errMsg}`);
      throw new UnprocessableEntityException({
        message: errMsg,
        detalle: err instanceof ArcaException ? err.detalle : undefined,
      });
    }
  }

  /**
   * Paso 1 de la anulación manual (Tenant.liquidacionAnulacionMetodo = 'manual'): marca la
   * liquidación como `pendiente_anulacion`, sin emitir nada a ARCA. El CVLP original (CAE/PDF)
   * se conserva íntegro. Los viajes siguen considerados liquidados (no disponibles para
   * re-liquidar) hasta que se confirme la anulación con `confirmarAnulacionManual`.
   */
  async marcarPendienteAnulacionManual(tenantId: string, liquidacionId: string, userId: string) {
    const metodo = await this.getLiquidacionAnulacionMetodo(tenantId);
    if (metodo !== 'manual') {
      throw new BadRequestException(
        'Este tenant no tiene configurada la anulación manual del CVLP (060).',
      );
    }

    const liquidacion = await this.prisma.liquidacion.findUnique({
      where: { id: liquidacionId },
      include: { viajes: { select: { viajeId: true } } },
    });
    if (!liquidacion || liquidacion.tenantId !== tenantId) {
      throw new NotFoundException('Liquidación no encontrada');
    }
    if (liquidacion.estado !== 'autorizado') {
      throw new BadRequestException(
        'Solo se pueden marcar como pendientes de anulación liquidaciones con CAE autorizado.',
      );
    }

    const now = new Date();
    await this.db.liquidacion.update({
      where: { id: liquidacionId },
      data: {
        estado: 'pendiente_anulacion',
        anulacionMetodo: 'manual',
        anulacionPendienteDesde: now,
        anulacionPendientePor: userId,
        updatedAt: now,
      },
    });

    const viajeIds = liquidacion.viajes.map((v) => v.viajeId);
    await syncLiquidacionEstadoViajes(this.db, tenantId, viajeIds);

    return this.findById(tenantId, liquidacionId);
  }

  /**
   * Paso 2 de la anulación manual: confirma la anulación de una liquidación en
   * `pendiente_anulacion`, con el comprobante pre-impreso (PDF o foto, subido antes vía
   * `uploadComprobante`) como respaldo. No emite nada a ARCA — el CVLP original (CAE/PDF)
   * se conserva. Tras la confirmación, los viajes quedan disponibles para re-liquidar.
   */
  async confirmarAnulacionManual(
    tenantId: string,
    liquidacionId: string,
    userId: string,
    dto: ConfirmarAnulacionManualDto,
  ) {
    const metodo = await this.getLiquidacionAnulacionMetodo(tenantId);
    if (metodo !== 'manual') {
      throw new BadRequestException(
        'Este tenant no tiene configurada la anulación manual del CVLP (060).',
      );
    }

    const motivo = String(dto?.motivo ?? '').trim();
    if (!motivo) {
      throw new BadRequestException('El motivo de anulación es obligatorio.');
    }
    const comprobanteUrl = String(dto?.comprobanteUrl ?? '').trim();
    if (!comprobanteUrl) {
      throw new BadRequestException('El comprobante de anulación es obligatorio.');
    }

    const liquidacion = await this.prisma.liquidacion.findUnique({
      where: { id: liquidacionId },
      include: { viajes: { select: { viajeId: true } } },
    });
    if (!liquidacion || liquidacion.tenantId !== tenantId) {
      throw new NotFoundException('Liquidación no encontrada');
    }
    if (liquidacion.estado !== 'pendiente_anulacion') {
      throw new BadRequestException(
        'Solo se puede confirmar la anulación de una liquidación pendiente de anulación.',
      );
    }

    const anuladoAt = new Date();
    const anuladoPorLabel =
      (await this.clerkUsers.getUserDisplayLabel(userId))?.trim() || null;

    await this.db.liquidacion.update({
      where: { id: liquidacionId },
      data: {
        estado: 'anulado',
        anulacionMetodo: 'manual',
        anulacionManualComprobanteUrl: comprobanteUrl,
        // El pre-impreso es el mismo tipo que el original (060 en negativo): va al Libro IVA.
        anulacionCbteTipo: liquidacion.cbteTipo,
        anulacionPtoVenta: dto.ptoVenta,
        anulacionCbteNro: dto.cbteNro,
        anulacionFecha: fechaCalendarioAr(dto.fecha),
        motivoAnulacion: motivo,
        anuladoPor: userId,
        anuladoAt,
        updatedAt: anuladoAt,
      },
    });

    // Los vínculos LiquidacionViaje se conservan (auditoría); al estar anulada, el sync
    // recalcula liquidacionEstado = 'anulado' y libera el viaje para re-liquidar.
    const viajeIds = liquidacion.viajes.map((v) => v.viajeId);
    await syncLiquidacionEstadoViajes(this.db, tenantId, viajeIds);
    // VTO-431: crédito (Haber) que compensa la liquidación.
    await this.sincronizarCuentaCorrienteLiquidacion(tenantId, liquidacionId);

    const updated = await this.findById(tenantId, liquidacionId);
    return { ...updated, anuladoPorNombre: anuladoPorLabel };
  }

  /**
   * Anula una Factura A/B autorizada emitiendo Nota de Crédito A (03) o B (08)
   * asociada al comprobante original (CbtesAsoc), reutilizando el cliente AFIP
   * del tenant. Persiste CAE de la NC, marca arcaEstado=anulado y sube el PDF.
   */
  async anularFacturaArca(
    tenantId: string,
    facturaId: string,
    userId: string,
    dto: AnularFacturaDto,
  ) {
    const motivo = String(dto?.motivo ?? '').trim();
    if (!motivo) {
      throw new BadRequestException('El motivo de anulación es obligatorio.');
    }

    const facturaRaw = await this.prisma.factura.findUnique({
      where: { id: facturaId },
      include: {
        viajes: {
          select: {
            id: true,
            numero: true,
            numeroIdentificacionPersonalizado: true,
            monto: true,
            cantidadFactura: true,
            precioUnitarioFactura: true,
            origen: true,
            destino: true,
            fechaCarga: true,
          },
        },
        cliente: {
          select: {
            id: true,
            nombre: true,
            idFiscal: true,
            direccion: true,
            condicionIva: true,
            pais: true,
          },
        },
        clientesViaje: {
          select: { viajeId: true },
        },
      },
    });

    if (!facturaRaw || facturaRaw.tenantId !== tenantId) {
      throw new NotFoundException('Factura no encontrada');
    }

    const factura = facturaRaw as typeof facturaRaw & {
      arcaEstado?: string | null;
      cbteTipo?: number | null;
      cbteNro?: number | null;
      ptoVenta?: number | null;
      cae?: string | null;
      caeFechaVto?: Date | null;
      anulacionCae?: string | null;
      arcaError?: string | null;
      ivaPct?: number | null;
    };

    if (factura.arcaEstado === 'anulado' || factura.anulacionCae) {
      throw new BadRequestException(
        'Esta factura ya tiene un comprobante de anulación.',
      );
    }
    // Factura original con CAE: permite reintento si un intento previo quedó
    // en pendiente_cae / error (conectividad o rechazo AFIP de la NC).
    if (!factura.cae) {
      throw new BadRequestException(
        'Solo se pueden anular facturas con CAE autorizado.',
      );
    }
    if (
      factura.arcaEstado !== 'autorizado' &&
      factura.arcaEstado !== 'pendiente_cae' &&
      factura.arcaEstado !== 'error'
    ) {
      throw new BadRequestException(
        'Solo se pueden anular facturas con CAE autorizado.',
      );
    }
    if (!factura.cbteNro || !factura.ptoVenta || !factura.cbteTipo) {
      throw new BadRequestException(
        'La factura no tiene número de comprobante AFIP completo.',
      );
    }
    if (factura.cbteTipo !== 1 && factura.cbteTipo !== 6) {
      throw new BadRequestException(
        'Solo se pueden anular Facturas A (01) o B (06).',
      );
    }
    if (facturaRaw.tipo !== 'cliente') {
      throw new BadRequestException(
        'Solo se pueden anular facturas de tipo cliente por ARCA.',
      );
    }
    if (!facturaRaw.cliente) {
      throw new BadRequestException('La factura no tiene un cliente asociado.');
    }

    const config = await this.arcaConfig.findWithApiKey(tenantId);
    const ambiente = config.ambiente as 'homologacion' | 'produccion';
    const cbteTipoNc = getCbteTipoAnulacionFactura(
      factura.cbteTipo,
      facturaRaw.cliente.condicionIva,
      facturaRaw.cliente.pais,
    );
    const ivaPctDefault = resolveIvaPct(
      factura.ivaPct ?? config.ivaGastosAdmin,
    );
    // Auditoría IVA (nov 2026, H3): la NC copia los renglones autorizados de la
    // factura (log cuyo CAE es el de la factura). Rearmarla desde los viajes perdía
    // tramos, alícuotas por línea, ediciones y viajes de clientes secundarios.
    const logsFactura = await this.db.arcaLog.findMany({
      where: { tenantId, facturaId, method: 'FECAESolicitar' },
      select: { requestBody: true, responseBody: true },
      orderBy: { createdAt: 'desc' },
    });
    const logFactura = logAutorizadoPorCae<(typeof logsFactura)[number]>(
      logsFactura,
      factura.cae,
    );
    const autorizadoFactura = comprobanteDeLog(logFactura);
    let conceptos = conceptosNotaCreditoDesdeAutorizado(
      (logFactura?.requestBody as { auditMetadata?: { items?: unknown } } | null)
        ?.auditMetadata,
    );
    if (!conceptos) {
      // Facturas sin renglones en el log: se rearma como antes y se verifica abajo.
      const lineasInput: FacturaLineaInput[] = defaultFacturaLineas(
        facturaRaw,
        facturaRaw.viajes,
      );
      if (lineasInput.length === 0 || lineasInput.every((l) => l.importe === 0)) {
        throw new BadRequestException(
          'La factura no tiene líneas con importe para anular.',
        );
      }
      conceptos = buildFacturaConceptosList(lineasInput, ivaPctDefault);
    }
    // Lo que la NC tiene que igualar: lo autorizado por ARCA (o, sin log, lo guardado
    // al autorizar, que son los importes del comprobante).
    const totalesFactura = autorizadoFactura && autorizadoFactura.alicuotas.length > 0
      ? {
          impNeto: round2(autorizadoFactura.alicuotas.reduce((s, a) => s + a.neto, 0)),
          impIva: round2(autorizadoFactura.alicuotas.reduce((s, a) => s + a.iva, 0)),
        }
      : factura.ivaMonto != null
        ? { impNeto: round2(factura.importe), impIva: round2(factura.ivaMonto) }
        : null;
    if (totalesFactura) {
      const previaNc = buildComprobanteCvlp(
        {} as Parameters<typeof buildComprobanteCvlp>[0],
        conceptos,
        ivaPctDefault,
      );
      const diferencia = diferenciaNotaCreditoFactura(previaNc, totalesFactura);
      if (diferencia) {
        this.logger.warn(`[anularFacturaArca] ${facturaId} bloqueada: ${diferencia}`);
        throw new BadRequestException(diferencia);
      }
    }

    await (this.prisma as PrismaAny).factura.update({
      where: { id: facturaId },
      data: { arcaEstado: 'pendiente_cae', arcaError: null },
    });

    try {
      // Homologación: mismo ajuste de PV + fecha que la emisión (ver
      // `elegirPtoVentaHomologacion`) — sin esto la NC salía con fecha de hoy en
      // el PV configurado y AFIP la rechazaba si el último comprobante de ese PV
      // tenía fecha posterior (bug real QA, oct 2026: PV 1 / NC A con fecha +5 días).
      let ptoVentaNc: number = config.ptoVentaFactura;
      let cbteNro: number;
      let fechaNc: string;
      if (ambiente !== 'produccion') {
        const elegido = await this.elegirPtoVentaHomologacion(
          config,
          cbteTipoNc,
          null,
          tenantId,
          facturaId,
        );
        ptoVentaNc = elegido.ptoVenta;
        cbteNro = elegido.ultimoCbte + 1;
        fechaNc = elegido.fechaCbte;
      } else {
        const { CbteNro: ultimoCbte } = await this.arcaClient.getUltimoComprobante(
          config.apiKey,
          config.cuitEmisor,
          ambiente,
          ptoVentaNc,
          cbteTipoNc,
          tenantId,
          undefined,
          facturaId,
          config.certPem,
          config.keyPem,
        );
        cbteNro = ultimoCbte + 1;
        // Día de la anulación en hora de Argentina: el server corre en UTC y
        // desde las 21 h ya sería mañana (el último día del mes, otro mes → 10152).
        fechaNc = formatFechaCbteArgentina(new Date());
      }

      const docNroReal = facturaRaw.cliente.idFiscal
        ? Number(facturaRaw.cliente.idFiscal.replace(/-/g, ''))
        : 0;
      const condicionIvaReceptorId = facturaRaw.cliente.condicionIva ?? 5;
      const receptor = resolveReceptorAfip({
        ambiente,
        cbteTipo: cbteTipoNc,
        docNroReal,
        condicionIvaReceptorId,
      });

      const fechaFacturaAsoc = await this.resolveFechaCbteFacturaOriginal(
        facturaId,
        facturaRaw.fechaEmision,
      );

      const cabeceraBase = {
        cuit: config.cuitEmisor,
        ptoVenta: ptoVentaNc,
        cbteTipo: cbteTipoNc,
        cbteNro,
        fechaCbte: fechaNc,
        concepto: 1,
        docTipo: receptor.docTipo,
        docNro: receptor.docNro,
        condicionIvaReceptorId: receptor.condicionIvaReceptorId,
      };
      const comprobante = buildComprobanteCvlp(
        cabeceraBase,
        conceptos,
        ivaPctDefault,
      );
      const cbtesAsoc = [
        {
          Tipo: factura.cbteTipo,
          PtoVta: factura.ptoVenta,
          Nro: factura.cbteNro,
          Cuit: String(config.cuitEmisor).replace(/[-\s]/g, ''),
          CbteFch: fechaFacturaAsoc,
        },
      ];
      const arcaRequest = mapCvlpToArcaRequest(comprobante, ambiente, cbtesAsoc);

      const authResult = await this.arcaClient.autorizarComprobante(
        config.apiKey,
        arcaRequest,
        tenantId,
        undefined,
        facturaId,
        config.certPem,
        config.keyPem,
        {
          ...(comprobante as unknown as Record<string, unknown>),
          cbtesAsoc,
          anulacionDe: {
            cbteTipo: factura.cbteTipo,
            cbteNro: factura.cbteNro,
            ptoVenta: factura.ptoVenta,
            cae: factura.cae,
          },
        },
      );

      const caeFechaVto = parseAfipDate(authResult.CAEFchVto);
      const anuladoAt = new Date();

      await (this.prisma as PrismaAny).factura.update({
        where: { id: facturaId },
        data: {
          arcaEstado: 'anulado',
          arcaError: null,
          anulacionCbteTipo: cbteTipoNc,
          anulacionCbteNro: cbteNro,
          anulacionPtoVenta: ptoVentaNc,
          anulacionCae: authResult.CAE,
          anulacionCaeFechaVto: caeFechaVto,
          // Fecha con la que AFIP autorizó la NC (en homologación puede no ser
          // hoy, ver `elegirPtoVentaHomologacion`); `anuladoAt` queda como el
          // momento real de la anulación.
          anulacionFecha: parseAfipDate(fechaNc) ?? anuladoAt,
          motivoAnulacion: motivo,
          anuladoPor: userId,
          anuladoAt,
        },
      });
      // Fix del bug histórico: sin este sync, `facturacionEstado` quedaba pisado
      // como "facturado" para siempre y el viaje nunca volvía a ser re-facturable.
      const viajeIdsToSync = Array.from(new Set([
        ...facturaRaw.viajes.map((v) => v.id),
        ...(facturaRaw.clientesViaje?.map((vc) => vc.viajeId) || []),
      ]));
      await syncFacturacionEstadoViajes(
        this.db,
        tenantId,
        viajeIdsToSync,
        { facturaId },
      );

      // VTO-431: crédito (Haber) que compensa la factura, con el número de la nota de crédito;
      // los cobros imputados quedan a cuenta. Best-effort: la NC ya se emitió en AFIP.
      try {
        await anularCargoFacturaCc(this.prisma, tenantId, facturaId, {
          concepto: conceptoAnulacion(cbteTipoNc),
          numeroComprobante: formatNumeroComprobante(ptoVentaNc, cbteNro),
        });
      } catch (ccErr) {
        this.logger.error(
          `[anularFacturaArca] No se pudo registrar la anulación en cuenta corriente para ${facturaId}: ${
            ccErr instanceof Error ? ccErr.message : String(ccErr)
          }`,
        );
      }

      let notaCreditoUrl: string | null = null;
      try {
        const { buffer, filename } = await this.facturaPdf.generateNotaCredito(
          tenantId,
          facturaId,
        );
        if (this.cloudinary.isConfigured()) {
          notaCreditoUrl = await this.cloudinary.uploadComprobanteArchivo(
            tenantId,
            buffer,
            filename,
            'application/pdf',
          );
          await (this.prisma as PrismaAny).factura.update({
            where: { id: facturaId },
            data: { notaCreditoUrl },
          });
        } else {
          this.logger.warn(
            `[anularFacturaArca] Cloudinary no configurado; PDF NC no subido para ${facturaId}`,
          );
        }
      } catch (pdfErr) {
        this.logger.error(
          `[anularFacturaArca] Error generando/subiendo PDF NC para ${facturaId}: ${
            pdfErr instanceof Error ? pdfErr.message : String(pdfErr)
          }`,
        );
      }

      const resultado = await this.prisma.factura.findUnique({
        where: { id: facturaId },
        include: {
          viajes: { select: { id: true } },
          cliente: {
            select: {
              id: true,
              nombre: true,
              idFiscal: true,
              condicionIva: true,
            },
          },
        },
      });
      // `viajeIds` no es una columna real — el frontend (`Factura.viajeIds: string[]`,
      // requerido, ver `FacturaLineasEditor.tsx`) lo espera siempre presente, igual que
      // `toShape()` en `facturacion.service.ts` lo arma para el resto de los endpoints
      // de Factura. Sin esto, `AnularFacturaModal` crasheaba (pantalla en blanco) al
      // recibir la factura recién anulada — bug real reportado por QA.
      return resultado
        ? { ...resultado, viajeIds: resultado.viajes.map((v) => v.id) }
        : resultado;
    } catch (err) {
      const isConectividad =
        err instanceof ArcaException &&
        err.code === ARCA_ERROR_CODES.CONECTIVIDAD;
      const errMsg =
        err instanceof ArcaException
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);

      await (this.prisma as PrismaAny).factura.update({
        where: { id: facturaId },
        data: {
          arcaEstado: isConectividad ? 'pendiente_cae' : 'error',
          arcaError: errMsg,
        },
      });
      const viajeIdsToSyncError = Array.from(new Set([
        ...facturaRaw.viajes.map((v) => v.id),
        ...(facturaRaw.clientesViaje?.map((vc) => vc.viajeId) || []),
      ]));
      await syncFacturacionEstadoViajes(
        this.db,
        tenantId,
        viajeIdsToSyncError,
        { facturaId },
      );

      if (isConectividad) {
        this.logger.warn(
          `[anularFacturaArca] ${facturaId} pendiente_cae por fallo de conectividad`,
        );
        const resultado = await this.prisma.factura.findUnique({
          where: { id: facturaId },
          include: { viajes: { select: { id: true } } },
        });
        // Mismo motivo que el return de éxito más arriba: `viajeIds` es requerido en
        // el frontend (`Factura.viajeIds: string[]`).
        return resultado
          ? { ...resultado, viajeIds: resultado.viajes.map((v) => v.id) }
          : resultado;
      }

      this.logger.error(`Error al anular factura ${facturaId}: ${errMsg}`);
      throw new UnprocessableEntityException({
        message: errMsg,
        detalle: err instanceof ArcaException ? err.detalle : undefined,
      });
    }
  }

  /** Fecha yyyymmdd del CVLP original (para CbteAsoc de la NC). */
  /**
   * Homologación: punto de venta del CUIT de prueba en el que se puede emitir
   * ahora. Ese CUIT lo comparten todos los usuarios de AFIP SDK — si el último
   * comprobante de un PV quedó con fecha futura (fuera de la ventana de AFIP,
   * ver `fechaCbteDentroDeVentanaAfip`), el CbteFch no puede ser ni anterior a
   * ese ni tan adelante, y AFIP rechaza con 10016 hasta que pase esa fecha.
   * Se prueba primero el PV configurado y, si está bloqueado, los siguientes.
   * Bug real (QA, oct 2026): PV 1 / Factura A tenía el último comprobante con
   * fecha +9 días y toda emisión de prueba fallaba con 10016.
   *
   * Con `fechaEmision` (emisión de factura) se respeta la fecha que eligió el usuario:
   * se busca un PV cuyo último comprobante no sea posterior a esa fecha, en vez de
   * correr la fecha (bug real oct 2026: la factura salía con otra fecha, hasta +2 días,
   * y el PDF/detalle mostraban esa y no la elegida). Sin `fechaEmision` (NC de
   * anulación) la fecha se resuelve sola, como antes.
   */
  private async elegirPtoVentaHomologacion(
    config: { apiKey: string; cuitEmisor: string; ptoVentaFactura: number },
    cbteTipo: number,
    fechaEmision: Date | null,
    tenantId: string,
    facturaId: string,
  ): Promise<{ ptoVenta: number; ultimoCbte: number; fechaCbte: string }> {
    const candidatos = [
      config.ptoVentaFactura,
      ...PTOS_VENTA_HOMOLOGACION.filter((pv) => pv !== config.ptoVentaFactura),
    ];
    if (fechaEmision) {
      // Valida la ventana de AFIP antes de consultar puntos de venta.
      resolveFechaCbteFactura(fechaEmision);
    }
    let errorFecha: unknown = null;
    for (const ptoVenta of candidatos) {
      const { CbteNro: ultimoCbte } = await this.arcaClient.getUltimoComprobante(
        config.apiKey,
        config.cuitEmisor,
        'homologacion',
        ptoVenta,
        cbteTipo,
        tenantId,
        undefined,
        facturaId,
        null,
        null,
      );
      const ultimoFecha =
        ultimoCbte > 0
          ? await this.arcaClient.getFechaComprobanteAutorizado(
              config.apiKey,
              config.cuitEmisor,
              'homologacion',
              ptoVenta,
              cbteTipo,
              ultimoCbte,
              null,
              null,
            )
          : null;
      if (fechaEmision) {
        try {
          const fechaCbte = resolveFechaCbteFactura(fechaEmision, ultimoFecha);
          if (ptoVenta !== config.ptoVentaFactura) {
            this.logger.warn(
              `[homologación] PV ${config.ptoVentaFactura} tipo ${cbteTipo} no admite la fecha ${fechaCbte}; se emite en PV ${ptoVenta}.`,
            );
          }
          return { ptoVenta, ultimoCbte, fechaCbte };
        } catch (e) {
          // Este PV tiene un comprobante posterior a la fecha elegida: probar el siguiente.
          errorFecha = errorFecha ?? e;
          continue;
        }
      }
      const fechaCbte = resolveFechaCbteEmision('homologacion', new Date(), ultimoFecha);
      if (fechaCbteDentroDeVentanaAfip(fechaCbte)) {
        if (ptoVenta !== config.ptoVentaFactura) {
          this.logger.warn(
            `[homologación] PV ${config.ptoVentaFactura} tipo ${cbteTipo} bloqueado (último comprobante del ${ultimoFecha}); se emite en PV ${ptoVenta}.`,
          );
        }
        return { ptoVenta, ultimoCbte, fechaCbte };
      }
    }
    // Ningún PV de prueba admite la fecha elegida: se informa con el mensaje del PV
    // configurado (dice desde qué fecha se puede emitir).
    if (errorFecha) throw errorFecha;
    throw new ArcaException(
      ARCA_ERROR_CODES.GENERICO,
      'No hay un punto de venta de prueba disponible en este momento: el CUIT de homologación compartido de AFIP tiene comprobantes con fecha futura. Intentá de nuevo más tarde.',
    );
  }

  private async resolveFechaCbteOriginal(
    liquidacionId: string,
    liquidacion: { updatedAt: Date; createdAt: Date },
  ): Promise<string> {
    const emitLog = await this.db.arcaLog.findFirst({
      where: { liquidacionId, exitoso: true, method: 'FECAESolicitar' },
      orderBy: { createdAt: 'asc' },
    });
    const metaFecha = (emitLog?.requestBody as PrismaAny)?.auditMetadata?.fechaCbte;
    if (typeof metaFecha === 'string' && /^\d{8}$/.test(metaFecha)) {
      return metaFecha;
    }
    const fromReq = (emitLog?.requestBody as PrismaAny)?.params?.FeCAEReq?.FeDetReq
      ?.FECAEDetRequest?.CbteFch;
    if (fromReq != null && String(fromReq).length >= 8) {
      return String(fromReq).slice(0, 8);
    }
    return formatFechaCbte(liquidacion.updatedAt ?? liquidacion.createdAt);
  }

  /** Fecha yyyymmdd de la factura original (para CbteAsoc de la NC). */
  private async resolveFechaCbteFacturaOriginal(
    facturaId: string,
    fechaEmision: Date,
  ): Promise<string> {
    const emitLog = await this.db.arcaLog.findFirst({
      where: { facturaId, exitoso: true, method: 'FECAESolicitar' },
      orderBy: { createdAt: 'asc' },
    });
    const metaFecha = (emitLog?.requestBody as PrismaAny)?.auditMetadata
      ?.fechaCbte;
    if (typeof metaFecha === 'string' && /^\d{8}$/.test(metaFecha)) {
      return metaFecha;
    }
    const fromReq = (emitLog?.requestBody as PrismaAny)?.params?.FeCAEReq
      ?.FeDetReq?.FECAEDetRequest?.CbteFch;
    if (fromReq != null && String(fromReq).length >= 8) {
      return String(fromReq).slice(0, 8);
    }
    return formatFechaCbte(fechaEmision);
  }

  /** Libro IVA Compras del rango (Excel para conciliar). Ver `libro-iva-compras.ts`. */
  libroIvaCompras(tenantId: string, desde?: string, hasta?: string) {
    const rango = validarRangoLibroIva(desde, hasta);
    return libroIvaCompras(this.prisma, tenantId, rango.desde, rango.hasta);
  }

  /** Libro IVA Compras en los TXT del Libro IVA Digital (cabecera + alícuotas). */
  async libroIvaComprasTxt(tenantId: string, desde?: string, hasta?: string) {
    return generarTxtLibroIva(await this.libroIvaCompras(tenantId, desde, hasta));
  }

  async getConfig(tenantId: string) {
    return this.arcaConfig.findPublic(tenantId);
  }

  async upsertConfig(
    tenantId: string,
    dto: import('./dto/upsert-arca-config.dto').UpsertArcaConfigDto,
    opts?: { allowAmbienteChange?: boolean },
  ) {
    return this.arcaConfig.upsert(tenantId, dto, opts);
  }

  async uploadLogo(tenantId: string, file: Express.Multer.File) {
    const isImage = file.mimetype.startsWith('image/') || /\.(jpe?g|png|webp)$/i.test(file.originalname);
    if (!isImage) {
      throw new BadRequestException('El logo debe ser una imagen JPG, PNG o WEBP.');
    }
    return this.arcaConfig.uploadLogo(tenantId, file.buffer, file.originalname, file.mimetype);
  }

  async removeLogo(tenantId: string) {
    return this.arcaConfig.removeLogo(tenantId);
  }

  async deleteLiquidacion(tenantId: string, id: string) {
    const liq = await this.prisma.liquidacion.findUnique({
      where: { id },
      select: {
        tenantId: true,
        estado: true,
        viajes: { select: { viajeId: true } },
      },
    });
    if (!liq || liq.tenantId !== tenantId) {
      throw new NotFoundException('Liquidación no encontrada');
    }
    if (
      liq.estado === 'autorizado' ||
      liq.estado === 'anulado' ||
      liq.estado === 'pendiente_anulacion'
    ) {
      throw new BadRequestException(
        'No se puede eliminar una liquidación autorizada, pendiente de anulación o anulada',
      );
    }
    const viajeIds = liq.viajes.map((v) => v.viajeId);
    // VTO-431: el movimiento de la liquidación se compensa con un crédito antes de
    // borrarla (sobrevive con `liquidacionId` en null).
    await anularCargoLiquidacionAntesDeEliminar(this.prisma, tenantId, id);
    await this.prisma.liquidacionViaje.deleteMany({ where: { liquidacionId: id } });
    await this.prisma.liquidacion.delete({ where: { id } });
    await syncLiquidacionEstadoViajes(this.db, tenantId, viajeIds);
  }

  async findAll(tenantId: string, estado?: string) {
    const rows = await this.prisma.liquidacion.findMany({
      where: { tenantId, ...(estado ? { estado } : {}) },
      include: {
        transportista: { select: { id: true, nombre: true, idFiscal: true, tipo: true } },
        viajes: { select: { viajeId: true, subtotal: true, tnDestino: true } },
        conceptosLineas: { orderBy: { orden: 'asc' } },
        movimientosCc: MOVIMIENTO_CC_PAGO_SELECT,
      },
      orderBy: { createdAt: 'desc' },
    });
    return attachAnuladoPorNombres(this.clerkUsers, rows.map(conEstadoPago));
  }

  async findById(tenantId: string, id: string) {
    const liq = await this.prisma.liquidacion.findUnique({
      where: { id },
      include: {
        transportista: {
          select: {
            id: true,
            tipo: true,
            nombre: true,
            idFiscal: true,
            condicionIva: true,
            condicionTributaria: true,
            domicilio: true,
            pais: true,
          },
        },
        viajes: {
          include: {
            viaje: {
              select: {
                id: true,
                numero: true,
                numeroIdentificacionPersonalizado: true,
                idPropio2: true,
                fechaCarga: true,
                fechaDescarga: true,
                origen: true,
                destino: true,
                cantidadTransportista: true,
                precioUnitarioTransportista: true,
                precioTransportistaExterno: true,
                precioTransportistaIvaIncluidoPct: true,
                tramosTransportista: true,
                cliente: {
                  select: {
                    id: true,
                    nombre: true,
                    idFiscal: true,
                    direccion: true,
                    pais: true,
                    condicionIva: true,
                    condicionTributaria: true,
                  },
                },
              },
            },
          },
        },
        conceptosLineas: { orderBy: { orden: 'asc' } },
        movimientosCc: MOVIMIENTO_CC_PAGO_SELECT,
      },
    });
    if (!liq || liq.tenantId !== tenantId) {
      throw new NotFoundException('Liquidación no encontrada');
    }
    const [withNombre] = await attachAnuladoPorNombres(this.clerkUsers, [conEstadoPago(liq)]);
    return withNombre;
  }

  // ── Facturas A/B via ARCA ──────────────────────────────────────────────────

  async emitirFacturaArca(tenantId: string, facturaId: string, dto: EmitirFacturaArcaDto) {
    const facturaRaw = await this.prisma.factura.findUnique({
      where: { id: facturaId },
      include: {
        viajes: {
          select: {
            id: true,
            numero: true,
            numeroIdentificacionPersonalizado: true,
            monto: true,
            cantidadFactura: true,
            precioUnitarioFactura: true,
            origen: true,
            destino: true,
            fechaCarga: true,
          },
        },
        clientesViaje: {
          select: {
            viajeId: true,
          },
        },
        cliente: {
          select: {
            id: true,
            nombre: true,
            idFiscal: true,
            direccion: true,
            condicionIva: true,
            condicionTributaria: true,
            pais: true,
          },
        },
      },
    });

    if (!facturaRaw || facturaRaw.tenantId !== tenantId) {
      throw new NotFoundException('Factura no encontrada');
    }
    if (facturaRaw.manual) {
      throw new BadRequestException(
        'Esta factura se hizo por fuera del sistema: no se emite en ARCA.',
      );
    }

    const facturaExt = facturaRaw as typeof facturaRaw & {
      arcaEstado?: string | null;
      cbteTipo?: number | null;
      cbteNro?: number | null;
      ptoVenta?: number | null;
      cae?: string | null;
      caeFechaVto?: Date | null;
      arcaError?: string | null;
    };

    if (facturaExt.arcaEstado === 'autorizado' || facturaExt.cae) {
      throw new ConflictException('La factura ya tiene CAE autorizado');
    }
    if (facturaRaw.tipo !== 'cliente') {
      throw new BadRequestException(
        'Solo se pueden emitir facturas de tipo cliente por ARCA.',
      );
    }
    if (facturaRaw.moneda === 'USD') {
      throw new BadRequestException(
        'No se pueden emitir facturas en USD por ARCA.',
      );
    }
    if (!facturaRaw.cliente) {
      throw new BadRequestException('La factura no tiene un cliente asociado.');
    }

    const config = await this.arcaConfig.findWithApiKey(tenantId);
    const ambiente = config.ambiente as 'homologacion' | 'produccion';
    const esHomologacion = ambiente !== 'produccion';

    assertFacturaEmitDatosCompletos({
      emisor: config,
      cliente: facturaRaw.cliente,
    });

    const cbteTipoFinal = getCbteTipoFactura(
      facturaRaw.cliente.condicionIva,
      facturaRaw.cliente.pais,
    );
    const ivaPctDefault = resolveIvaPct(facturaRaw.ivaPct ?? config.ivaGastosAdmin);

    const lineasInput: FacturaLineaInput[] =
      dto.lineas && dto.lineas.length > 0
        ? dto.lineas.map((l) => ({
            descripcion: l.descripcion,
            importe: l.importe,
            ivaPct: l.ivaPct,
            producto: l.producto,
            cantidad: l.cantidad,
            precioUnitario: l.precioUnitario,
          }))
        : defaultFacturaLineas(facturaRaw, facturaRaw.viajes);

    if (lineasInput.length === 0 || lineasInput.every((l) => l.importe === 0)) {
      throw new BadRequestException(
        'La factura no tiene líneas con importe para emitir.',
      );
    }

    const conceptos = buildFacturaConceptosList(lineasInput, ivaPctDefault);
    // Auditoría IVA (nov 2026, H2): un % sin código de AFIP (ej. 22%) se informaba como 21%.
    const alicuotasInvalidas = [
      ...new Set(
        conceptos
          .map((c) => c.ivaPct ?? ivaPctDefault)
          .filter((p) => Number.isFinite(p) && !isAfipIvaPct(p))
          .map((p) => Math.round(p * 10) / 10),
      ),
    ];
    if (alicuotasInvalidas.length > 0) {
      throw new BadRequestException(
        `No se puede emitir por ARCA: la alícuota IVA ${alicuotasInvalidas.join(', ')}% no es válida para AFIP. ` +
          `Usá una de: ${AFIP_IVA_PCTS.join(', ')}. Se corrige en el IVA de la factura, sus tramos o sus conceptos.`,
      );
    }
    const importeNeto = round2(
      conceptos.reduce((s, c) => s + c.importe, 0),
    );
    // ARCA no admite un comprobante por $0 (ni negativo).
    if (!(importeNeto > 0)) {
      throw new BadRequestException(
        'No se puede emitir una factura con monto $0. Revisá los viajes y sus importes.',
      );
    }
    // Fail-fast: fecha de emisión fuera de la ventana de AFIP, antes de marcar la factura
    // como pendiente (el chequeo contra el último comprobante del PV va más abajo).
    resolveFechaCbteFactura(facturaRaw.fechaEmision);

    // Fail-fast: CUIT del cliente inactivo/apócrifo en el padrón (solo producción).
    await this.receptorPadron.assertReceptorActivo(
      tenantId,
      ambiente,
      facturaRaw.cliente,
      'cliente',
    );

    // Marcar como pendiente antes de llamar a AFIP SDK
    await (this.prisma as PrismaAny).factura.update({
      where: { id: facturaId },
      data: {
        cbteTipo: cbteTipoFinal,
        ptoVenta: config.ptoVentaFactura,
        arcaEstado: 'pendiente_cae',
        arcaError: null,
        importe: importeNeto,
      },
    });
    const viajeIdsFactura = Array.from(new Set([
      ...facturaRaw.viajes.map((v) => v.id),
      ...facturaRaw.clientesViaje.map((vc) => vc.viajeId),
    ]));
    await syncFacturacionEstadoViajes(this.db, tenantId, viajeIdsFactura);

    try {
      let cbteNro: number;
      let fechaCbte: string;
      let response: import('./types/arca.types').ArcaAutorizarResponse;

      const docNroReal = facturaRaw.cliente.idFiscal
        ? Number(facturaRaw.cliente.idFiscal.replace(/-/g, ''))
        : 0;
      const condicionIvaReceptorId = facturaRaw.cliente.condicionIva ?? 5;
      const receptor = resolveReceptorAfip({
        ambiente,
        cbteTipo: cbteTipoFinal,
        docNroReal,
        condicionIvaReceptorId,
      });

      // Mismo camino que CVLP / anulación NC: FECAESolicitar vía autorizarComprobante.
      // Homologación no usa createNextVoucher: el SDK proxy a veces responde
      // "Invalid XML Error: Unexpected close tag" en ese helper.
      let ptoVenta: number = config.ptoVentaFactura;
      if (esHomologacion) {
        const elegido = await this.elegirPtoVentaHomologacion(
          config,
          cbteTipoFinal,
          facturaRaw.fechaEmision,
          tenantId,
          facturaId,
        );
        ptoVenta = elegido.ptoVenta;
        cbteNro = elegido.ultimoCbte + 1;
        fechaCbte = elegido.fechaCbte;
      } else {
        const { CbteNro: ultimoCbte } = await this.arcaClient.getUltimoComprobante(
          config.apiKey,
          config.cuitEmisor,
          ambiente,
          ptoVenta,
          cbteTipoFinal,
          tenantId,
          undefined,
          facturaId,
          config.certPem,
          config.keyPem,
        );
        cbteNro = ultimoCbte + 1;
        // Se informa la fecha elegida tal cual (antes, una fecha futura se cambiaba en
        // silencio por "hoy" y el PDF/detalle quedaban con otra fecha que la de ARCA).
        const ultimoFecha =
          ultimoCbte > 0
            ? await this.arcaClient.getFechaComprobanteAutorizado(
                config.apiKey,
                config.cuitEmisor,
                ambiente,
                ptoVenta,
                cbteTipoFinal,
                ultimoCbte,
                config.certPem,
                config.keyPem,
              )
            : null;
        fechaCbte = resolveFechaCbteFactura(facturaRaw.fechaEmision, ultimoFecha);
      }

      // El número de una factura ARCA no se carga a mano: es el próximo correlativo que
      // informa AFIP (`cbteNro`), y se guarda en `numero` al autorizar. Solo se valida
      // correlatividad contra un `cbteNro` ya reservado por un intento anterior.
      if (!esHomologacion && facturaExt.cbteNro != null) {
        this.validarCorrelatividad(facturaExt.cbteNro, cbteNro, 'Factura');
      }

      const cabeceraBase = {
        cuit: config.cuitEmisor,
        ptoVenta,
        cbteTipo: cbteTipoFinal,
        cbteNro,
        fechaCbte,
        concepto: 1,
        docTipo: receptor.docTipo,
        docNro: receptor.docNro,
        condicionIvaReceptorId: receptor.condicionIvaReceptorId,
      };
      const comprobante = buildComprobanteCvlp(cabeceraBase, conceptos, ivaPctDefault);
      const arcaRequest = mapCvlpToArcaRequest(comprobante, ambiente);

      if (esHomologacion) {
        await (this.prisma as PrismaAny).factura.update({
          where: { id: facturaId },
          data: { cbteNro, ptoVenta, fechaEmision: parseAfipDate(fechaCbte) },
        });
      }

      response = await this.arcaClient.autorizarComprobante(
        config.apiKey,
        arcaRequest,
        tenantId,
        undefined,
        facturaId,
        config.certPem,
        config.keyPem,
        comprobante as unknown as Record<string, unknown>,
      );

      const comprobanteFinal = buildComprobanteCvlp(
        {
          cuit: config.cuitEmisor,
          ptoVenta,
          cbteTipo: cbteTipoFinal,
          cbteNro,
          fechaCbte,
          concepto: 1,
          docTipo: receptor.docTipo,
          docNro: receptor.docNro,
          condicionIvaReceptorId: receptor.condicionIvaReceptorId,
        },
        conceptos,
        ivaPctDefault,
      );

      // `numero` es único por tenant: si (caso borde) ya hay otra factura con ese mismo
      // número cargado a mano, no se pisa — fallar acá dejaría un CAE ya otorgado sin
      // registrar. La factura igual queda identificada por ptoVenta/cbteNro.
      const numeroAfipCandidato = formatNumeroComprobante(ptoVenta, cbteNro);
      const numeroOcupado = await this.db.factura.findFirst({
        where: { tenantId, numero: numeroAfipCandidato, id: { not: facturaId } },
        select: { id: true },
      });
      const numeroAfip = numeroOcupado ? null : numeroAfipCandidato;

      await (this.prisma as PrismaAny).factura.update({
        where: { id: facturaId },
        data: {
          cbteNro,
          // El número visible de la factura es siempre el que asignó AFIP.
          ...(numeroAfip ? { numero: numeroAfip } : {}),
          cae: response.CAE,
          caeFechaVto: parseAfipDate(response.CAEFchVto),
          arcaEstado: 'autorizado',
          ambiente: config.ambiente, // 'produccion' | 'homologacion' con el que se emitió
          arcaError: null,
          importe: comprobanteFinal.impNeto,
          ivaMonto: comprobanteFinal.impIva,
        },
      });
      await syncFacturacionEstadoViajes(this.db, tenantId, viajeIdsFactura);

      // El cargo de cuenta corriente se creó con la factura, antes de emitirla: se le
      // completa ahora la letra del comprobante, el número que asignó AFIP y el total con IVA autorizado.
      await this.db.movimientoCuentaCorriente.updateMany({
        where: { tenantId, facturaId, tipo: 'cargo', estadoDisponibilidad: { not: 'anulado' } },
        data: {
          concepto: conceptoCargoFactura(cbteTipoFinal),
          ...(numeroAfip ? { numeroComprobante: numeroAfip } : {}),
          importe: comprobanteFinal.impTotal,
        },
      });

      // Generar PDF y subir a Cloudinary
      let comprobanteUrl: string | null = null;
      try {
        const { buffer, filename } = await this.facturaPdf.generate(tenantId, facturaId);
        if (this.cloudinary.isConfigured()) {
          comprobanteUrl = await this.cloudinary.uploadComprobanteArchivo(
            tenantId,
            buffer,
            filename,
            'application/pdf',
          );
          await (this.prisma as PrismaAny).factura.update({
            where: { id: facturaId },
            data: { comprobanteUrl },
          });
        } else {
          this.logger.warn(
            `[emitirFacturaArca] Cloudinary no configurado; PDF no subido para ${facturaId}`,
          );
        }
      } catch (pdfErr) {
        this.logger.error(
          `[emitirFacturaArca] Error generando/subiendo PDF para ${facturaId}: ${
            pdfErr instanceof Error ? pdfErr.message : String(pdfErr)
          }`,
        );
      }

      const resultadoEmision = await this.prisma.factura.findUnique({
        where: { id: facturaId },
        include: {
          viajes: { select: { id: true } },
          cliente: {
            select: { id: true, nombre: true, idFiscal: true, condicionIva: true },
          },
        },
      });
      // `viajeIds` no es una columna real — el frontend (`Factura.viajeIds: string[]`,
      // requerido) lo espera siempre presente, igual que `toShape()` en
      // `facturacion.service.ts` lo arma para el resto de los endpoints de Factura.
      return resultadoEmision
        ? { ...resultadoEmision, viajeIds: resultadoEmision.viajes.map((v) => v.id) }
        : resultadoEmision;
    } catch (err) {
      const isConectividad =
        err instanceof ArcaException && err.code === ARCA_ERROR_CODES.CONECTIVIDAD;
      const errMsg =
        err instanceof ArcaException
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);

      await (this.prisma as PrismaAny).factura.update({
        where: { id: facturaId },
        data: {
          arcaEstado: isConectividad ? 'pendiente_cae' : 'error',
          arcaError: errMsg,
        },
      });
      await syncFacturacionEstadoViajes(this.db, tenantId, viajeIdsFactura);

      if (isConectividad) {
        this.logger.warn(
          `[emitirFacturaArca] ${facturaId} pendiente_cae por fallo de conectividad`,
        );
        const resultadoPendiente = await this.prisma.factura.findUnique({
          where: { id: facturaId },
          include: { viajes: { select: { id: true } } },
        });
        return resultadoPendiente
          ? { ...resultadoPendiente, viajeIds: resultadoPendiente.viajes.map((v) => v.id) }
          : resultadoPendiente;
      }

      this.logger.error(`Error al emitir factura ${facturaId}: ${errMsg}`);
      throw new UnprocessableEntityException({
        message: errMsg,
        detalle: err instanceof ArcaException ? err.detalle : undefined,
      });
    }
  }

  // ── Logs de auditoría ─────────────────────────────────────────────────────

  async findLogs(tenantId: string, liquidacionId?: string, facturaId?: string) {
    return this.db.arcaLog.findMany({
      where: {
        tenantId,
        ...(liquidacionId ? { liquidacionId } : {}),
        ...(facturaId ? { facturaId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  // ── Helpers privados ──────────────────────────────────────────────────────

  private async assertViajesSinLiquidacionActiva(
    tenantId: string,
    transportistaId: string,
    viajes: Array<{ id: string; numero: string | null }>,
  ): Promise<void> {
    const viajeIds = viajes.map((v) => v.id);
    const existentes = await this.prisma.liquidacionViaje.findMany({
      where: {
        tenantId,
        viajeId: { in: viajeIds },
        liquidacion: {
          tenantId,
          transportistaId,
          estado: { not: 'anulado' },
        },
      },
      select: {
        viajeId: true,
        viaje: { select: { numero: true, numeroIdentificacionPersonalizado: true } },
      },
    });
    if (!existentes.length) return;

    const numeros = existentes
      .map((lv) => (lv.viaje ? numeroVisibleViaje(lv.viaje) : undefined))
      .filter((n): n is string => Boolean(n?.trim()));
    if (numeros.length === 1) {
      throw new ConflictException(
        `La acción no es válida. Ya existe una liquidación previa para este transportista en el viaje #${numeros[0]}.`,
      );
    }
    if (numeros.length > 1) {
      throw new ConflictException(
        `La acción no es válida. Ya existen liquidaciones previas para este transportista en los viajes: ${numeros.map((n) => `#${n}`).join(', ')}.`,
      );
    }
    throw new ConflictException(
      'La acción no es válida. Ya existe una liquidación previa para este transportista en uno de los viajes seleccionados.',
    );
  }

  private validarCorrelatividad(
    localCbteNro: number | null | undefined,
    esperadoAfip: number,
    tipoComprobante: 'Liquidación' | 'Factura',
  ): void {
    if (localCbteNro != null && localCbteNro !== esperadoAfip) {
      throw new ArcaException(
        ARCA_ERROR_CODES.FUERA_DE_RANGO,
        `Desfasaje de numeración detectado. La ${tipoComprobante.toLowerCase()} local tiene asignado el número ${localCbteNro}, pero el próximo número correlativo esperado por AFIP es ${esperadoAfip}. Por favor, verifique y actualice la numeración antes de reintentar la emisión.`,
      );
    }
  }

  private buildPayloadHash(id: string, liquido: number, ambiente: string): string {
    return crypto
      .createHash('sha256')
      .update(`${id}|${liquido}|${ambiente}`)
      .digest('hex');
  }
}

function formatFechaCbte(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function parseAfipDate(yyyymmdd: string): Date {
  return new Date(
    `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`,
  );
}
