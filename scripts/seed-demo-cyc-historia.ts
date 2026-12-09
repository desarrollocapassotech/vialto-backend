/**
 * Segunda parte de la demo CyC (ver seed-demo-cyc.ts): carga historia para que el panel
 * tenga números. Remitos de noviembre, facturas por quincena (cobradas, una parcial y una
 * vencida), liquidaciones a fleteros (una pagada), 2 viajes en curso hoy, 1 pendiente y
 * los bloques del dashboard.
 *
 * Solo QA. Aborta si la empresa ya tiene facturas.
 * Uso: npx ts-node --transpile-only scripts/seed-demo-cyc-historia.ts
 */
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { PrismaModule } from '../src/shared/prisma/prisma.module';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { VialtoSharedModule } from '../src/shared/vialto-shared.module';
import { AuthModule } from '../src/core/auth/auth.module';
import { ViajesModule } from '../src/modules/viajes/viajes.module';
import { ViajesService } from '../src/modules/viajes/viajes.service';
import { FacturacionModule } from '../src/modules/facturacion/facturacion.module';
import { FacturacionService } from '../src/modules/facturacion/facturacion.service';
import { IntegracionArcaModule } from '../src/modules/liquidaciones-arca/liquidaciones-arca.module';
import { LiquidacionesService } from '../src/modules/liquidaciones-arca/liquidaciones.service';
import { CuentaCorrienteModule } from '../src/modules/cuenta-corriente/cuenta-corriente.module';
import { CuentaCorrienteService } from '../src/modules/cuenta-corriente/cuenta-corriente.service';

const NOMBRE_EMPRESA = 'CyC Fletes y Mudanzas';
const PCT_FLETERO = 0.7;

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    VialtoSharedModule,
    AuthModule,
    ViajesModule,
    FacturacionModule,
    IntegracionArcaModule,
    CuentaCorrienteModule,
  ],
})
class M {}

const T = {
  util: { valorHora: 25000, minimo: 3, km: 900 },
  chico: { valorHora: 35000, minimo: 4, km: 1200 },
  grande: { valorHora: 48000, minimo: 4, km: 1600 },
};

function horasEntre(a: string, b: string) {
  const [ha, ma] = a.split(':').map(Number);
  const [hb, mb] = b.split(':').map(Number);
  return (hb * 60 + mb - (ha * 60 + ma)) / 60;
}

async function main() {
  if (!(process.env.DATABASE_URL ?? '').includes('ep-odd-king')) throw new Error('No es la base de QA');
  const app = await NestFactory.createApplicationContext(M, { logger: ['error', 'warn'] });
  try {
    const prisma = app.get(PrismaService);
    const viajes = app.get(ViajesService);
    const facturacion = app.get(FacturacionService);
    const liquidaciones = app.get(LiquidacionesService);
    const cc = app.get(CuentaCorrienteService, { strict: false });

    const tenant = await prisma.tenant.findFirstOrThrow({ where: { name: NOMBRE_EMPRESA } });
    const tenantId = tenant.clerkOrgId;
    if ((await prisma.factura.count({ where: { tenantId } })) > 0) throw new Error('Ya tiene facturas. Abortado.');
    const userId = (await prisma.viaje.findFirstOrThrow({ where: { tenantId } })).createdBy;

    const byNombre = (m: any, nombre: string) => m.findFirstOrThrow({ where: { tenantId, nombre } });
    const byPatente = (patente: string) => prisma.vehiculo.findFirstOrThrow({ where: { tenantId, patente } });
    const cDist = await byNombre(prisma.cliente, 'Distribuidora del Sur SA');
    const cMueb = await byNombre(prisma.cliente, 'Muebles Norte SRL');
    const cFarma = await byNombre(prisma.cliente, 'Farmalog SA');
    const fRam = await byNombre(prisma.transportista, 'Ramírez Hugo (fletero)');
    const fLop = await byNombre(prisma.transportista, 'López Fletes');
    const vUtil = await byPatente('AE123CD');
    const vChico = await byPatente('AD456EF');
    const vGrande = await byPatente('AC789GH');
    const vRam = await byPatente('AB321JK');
    const vLop = await byPatente('AF654LM');
    const chPerez = await byNombre(prisma.chofer, 'Pérez Martín');
    const chGomez = await byNombre(prisma.chofer, 'Gómez Daniel');
    const chSosa = await byNombre(prisma.chofer, 'Sosa Lucas');
    const chRam = await byNombre(prisma.chofer, 'Ramírez Hugo');
    const chLop = await byNombre(prisma.chofer, 'López Sergio');

    type R = {
      nro: number; fecha: string; salida: string; vuelta?: string; cliente: any; veh: any;
      t: { valorHora: number; minimo: number; km: number }; destinos: string[]; chofer: any;
      fletero?: any; nota?: string; etapa?: 'en_curso' | 'pendiente';
    };
    const crear = async (r: R) => {
      const remito = `0001-${String(r.nro).padStart(8, '0')}`;
      const trabajadas = r.vuelta ? horasEntre(r.salida, r.vuelta) : 0;
      const horas = r.vuelta ? Math.max(trabajadas, r.t.minimo) : r.t.minimo;
      const dto: any = {
        etapa: r.etapa ?? 'en_curso',
        numeroIdentificacionPersonalizado: remito,
        numeroRemito: remito,
        clienteId: r.cliente.id,
        origen: 'Base CyC, CABA',
        destinos: r.destinos.map((etiqueta) => ({ etiqueta })),
        fechaCarga: `${r.fecha}T${r.salida}:00-03:00`,
        fechaDescarga: r.vuelta ? `${r.fecha}T${r.vuelta}:00-03:00` : undefined,
        vehiculoIds: [r.veh.id],
        choferId: r.chofer.id,
        cantidadFactura: horas,
        precioUnitarioFactura: r.t.valorHora,
        observaciones: r.vuelta
          ? `Salida ${r.salida} · vuelta ${r.vuelta} · ${trabajadas} h trabajadas. ${r.nota ?? ''}`.trim()
          : `Salida ${r.salida}. ${r.nota ?? ''}`.trim(),
      };
      if (r.fletero) {
        dto.transportistaId = r.fletero.id;
        dto.cantidadTransportista = horas;
        dto.precioUnitarioTransportista = Math.round(r.t.valorHora * PCT_FLETERO);
        dto.precioTransportistaExterno = Math.round(horas * r.t.valorHora * PCT_FLETERO);
      }
      const v = await viajes.create(tenantId, userId, dto);
      if (r.vuelta && !r.etapa) await viajes.update(v.id, tenantId, { etapa: 'finalizado' } as any, 'admin');
      console.log(`Remito ${remito} ${r.fecha} ${horas} h`);
      return v;
    };

    // ── Noviembre ───────────────────────────────────────────────────────
    const nov = (d: number) => `2026-11-${String(d).padStart(2, '0')}`;
    const v: Record<string, any[]> = { dist1: [], dist2: [], mueb: [], farma1: [], farma2: [], ram: [], lop: [] };
    let n = 71;
    const add = async (grupo: string[], r: Omit<R, 'nro'>) => {
      const viaje = await crear({ ...r, nro: n++ });
      for (const g of grupo) v[g].push(viaje);
    };
    await add(['dist1'], { fecha: nov(3), salida: '08:00', vuelta: '16:00', cliente: cDist, veh: vChico, t: T.chico, destinos: ['Avellaneda', 'Lanús'], chofer: chPerez, nota: 'Jornal 8 h' });
    await add(['dist1', 'ram'], { fecha: nov(5), salida: '08:00', vuelta: '14:00', cliente: cDist, veh: vRam, t: T.chico, destinos: ['Quilmes'], chofer: chRam, fletero: fRam, nota: 'Fletero: 70% del valor hora' });
    await add(['dist1'], { fecha: nov(10), salida: '07:00', vuelta: '16:30', cliente: cDist, veh: vChico, t: T.chico, destinos: ['Avellaneda', 'Wilde', 'Bernal'], chofer: chPerez, nota: 'Jornal 8 h + 1,5 h adicional' });
    await add(['dist1', 'ram'], { fecha: nov(12), salida: '09:00', vuelta: '15:00', cliente: cDist, veh: vRam, t: T.chico, destinos: ['Lomas de Zamora'], chofer: chRam, fletero: fRam, nota: 'Fletero: 70% del valor hora' });
    await add(['mueb'], { fecha: nov(4), salida: '08:00', vuelta: '12:00', cliente: cMueb, veh: vUtil, t: T.util, destinos: ['Caballito'], chofer: chGomez });
    await add(['mueb', 'lop'], { fecha: nov(11), salida: '08:00', vuelta: '13:30', cliente: cMueb, veh: vLop, t: T.util, destinos: ['Tigre'], chofer: chLop, fletero: fLop, nota: 'Fletero: 70% del valor hora' });
    await add(['farma1'], { fecha: nov(6), salida: '08:00', vuelta: '15:00', cliente: cFarma, veh: vGrande, t: T.grande, destinos: ['Pilar'], chofer: chSosa, nota: 'Km Filcar: Pilar 50 km' });
    await add(['farma1'], { fecha: nov(13), salida: '08:00', vuelta: '14:00', cliente: cFarma, veh: vGrande, t: T.grande, destinos: ['Escobar'], chofer: chSosa, nota: 'Km Filcar: Escobar 25 km' });
    await add(['dist2'], { fecha: nov(17), salida: '08:00', vuelta: '16:00', cliente: cDist, veh: vChico, t: T.chico, destinos: ['Avellaneda', 'Sarandí'], chofer: chPerez, nota: 'Jornal 8 h' });
    await add(['dist2', 'ram'], { fecha: nov(19), salida: '08:00', vuelta: '15:00', cliente: cDist, veh: vRam, t: T.chico, destinos: ['Banfield', 'Temperley'], chofer: chRam, fletero: fRam, nota: 'Fletero: 70% del valor hora' });
    await add(['dist2'], { fecha: nov(24), salida: '08:00', vuelta: '17:00', cliente: cDist, veh: vChico, t: T.chico, destinos: ['Avellaneda', 'Quilmes'], chofer: chPerez, nota: 'Jornal 8 h + 1 h adicional' });
    await add(['mueb'], { fecha: nov(20), salida: '09:00', vuelta: '11:30', cliente: cMueb, veh: vUtil, t: T.util, destinos: ['Recoleta'], chofer: chGomez, nota: '2,5 h trabajadas: se cobra el mínimo de 3 h' });
    await add(['mueb', 'lop'], { fecha: nov(26), salida: '08:00', vuelta: '14:00', cliente: cMueb, veh: vLop, t: T.util, destinos: ['Escobar'], chofer: chLop, fletero: fLop, nota: 'Km Filcar: Escobar 25 km. Fletero: 70% del valor hora' });
    await add(['farma2'], { fecha: nov(20), salida: '08:00', vuelta: '15:30', cliente: cFarma, veh: vGrande, t: T.grande, destinos: ['Pilar'], chofer: chSosa, nota: 'Km Filcar: Pilar 50 km' });
    await add(['farma2'], { fecha: nov(27), salida: '08:00', vuelta: '13:00', cliente: cFarma, veh: vUtil, t: T.util, destinos: ['Vicente López', 'Olivos'], chofer: chGomez });

    // ── Facturas por quincena (manuales: hechas por fuera, Factura A PV 2) ──
    let cbte = 230;
    const facturar = async (cliente: any, vs: any[], emision: string, venc: string, km?: { desc: string; importe: number }[]) => {
      const f: any = await facturacion.createFactura(tenantId, {
        tipo: 'cliente',
        clienteId: cliente.id,
        viajeIds: vs.map((x) => x.id),
        fechaEmision: emision,
        fechaVencimiento: venc,
        ivaPct: 21,
        manual: true,
        manualCbteTipo: 1,
        manualPtoVenta: 2,
        manualCbteNro: cbte++,
        conceptos: km?.map((k) => ({ descripcion: k.desc, cantidad: 1, precioUnitario: k.importe, importe: k.importe, ivaPct: 21 })),
      } as any);
      console.log(`Factura ${f.numero} ${cliente.nombre}`);
      return f;
    };
    const total = async (facturaId: string) => {
      const f = await prisma.factura.findFirstOrThrow({ where: { id: facturaId, tenantId } });
      return Math.round(((f.importe ?? 0) + (f.ivaMonto ?? f.importe * 0.21)) * 100) / 100;
    };

    const fDist1 = await facturar(cDist, v.dist1, '2026-11-16', '2026-12-01');
    const fFarma1 = await facturar(cFarma, v.farma1, '2026-11-16', '2026-11-30', [
      { desc: 'Km adicional Pilar (Filcar 50 km × $1.600)', importe: 80000 },
      { desc: 'Km adicional Escobar (Filcar 25 km × $1.600)', importe: 40000 },
    ]);
    const fDist2 = await facturar(cDist, v.dist2, '2026-12-01', '2026-12-16');
    const fMueb = await facturar(cMueb, v.mueb, '2026-12-01', '2026-12-16', [
      { desc: 'Km adicional Escobar (Filcar 25 km × $900)', importe: 22500 },
    ]);
    const fFarma2 = await facturar(cFarma, v.farma2, '2026-12-01', '2026-12-31', [
      { desc: 'Km adicional Pilar (Filcar 50 km × $1.600)', importe: 80000 },
    ]);

    // Cobros: Dist 1ª quincena total (28/11), Farma 2ª total (07/12), Muebles parcial (05/12).
    // Farmalog 1ª quincena queda vencida sin cobrar; Distribuidora 2ª pendiente.
    await facturacion.createPago(tenantId, { facturaId: fDist1.id, importe: await total(fDist1.id), fecha: '2026-11-28', formaPago: 'transferencia' });
    await facturacion.createPago(tenantId, { facturaId: fFarma2.id, importe: await total(fFarma2.id), fecha: '2026-12-07', formaPago: 'transferencia' });
    await facturacion.createPago(tenantId, { facturaId: fMueb.id, importe: 150000, fecha: '2026-12-05', formaPago: 'cheque' });
    console.log('Cobros registrados');
    void fFarma1;
    void fDist2;

    // ── Liquidaciones de noviembre a los fleteros (monotributistas, Factura C) ──
    const liquidar = async (fletero: any, vs: any[], nro: number) => {
      const l: any = await liquidaciones.createLiquidacion(tenantId, userId, {
        transportistaId: fletero.id,
        periodoDesde: '2026-11-01',
        periodoHasta: '2026-11-30',
        viajeIds: vs.map((x) => x.id),
        comisionPct: 0,
        ivaPct: 0,
        numeroComprobanteProveedor: `C 0001-${String(nro).padStart(8, '0')}`,
        proveedorCbteTipo: 11,
        proveedorPtoVenta: 1,
        proveedorCbteNro: nro,
        proveedorCbteFecha: '2026-11-30',
      } as any);
      console.log(`Liquidación ${fletero.nombre}: $${l.liquido}`);
      return l;
    };
    const lRam = await liquidar(fRam, v.ram, 45);
    await liquidar(fLop, v.lop, 112);

    // Pago a Ramírez (05/12), imputado a su liquidación.
    const cargo = await prisma.movimientoCuentaCorriente.findFirstOrThrow({ where: { tenantId, liquidacionId: lRam.id } });
    await cc.create(tenantId, {
      tipo: 'pago',
      proveedorId: fRam.id,
      importe: cargo.importe,
      fecha: '2026-12-05',
      formaPago: 'transferencia',
      imputarACargoIds: [cargo.id],
    } as any, userId);
    console.log('Pago a Ramírez registrado');

    // ── Hoy: 2 en curso y 1 pendiente para mañana ───────────────────────
    let h = 108;
    await crear({ nro: h++, fecha: '2026-12-09', salida: '08:00', cliente: cDist, veh: vChico, t: T.chico, destinos: ['Avellaneda', 'Lanús'], chofer: chPerez, nota: 'Jornal 8 h' });
    await crear({ nro: h++, fecha: '2026-12-09', salida: '09:30', cliente: cFarma, veh: vRam, t: T.chico, destinos: ['Pilar'], chofer: chRam, fletero: fRam, nota: 'Fletero: 70% del valor hora' });
    await crear({ nro: h++, fecha: '2026-12-10', salida: '08:00', cliente: cMueb, veh: vUtil, t: T.util, destinos: ['Escobar'], chofer: chGomez, etapa: 'pendiente' });

    // ── Bloques del panel ───────────────────────────────────────────────
    await prisma.tenant.update({
      where: { clerkOrgId: tenantId },
      data: {
        dashboardBloques: [
          'facturado', 'cobrado', 'sin-facturar', 'a-pagar-transportistas',
          'margen', 'viajes-en-curso', 'viajes-finalizados', 'por-cobrar', 'por-pagar',
          'pendientes-facturas-vencidas', 'pendientes-viajes-sin-facturar', 'pendientes-viajes-sin-liquidar',
          'pendientes-cuenta-corriente',
          'analisis-margen', 'analisis-viajes', 'analisis-facturacion', 'analisis-liquidaciones', 'analisis-cuenta-corriente',
        ],
      },
    });
    console.log('\nListo.');
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
