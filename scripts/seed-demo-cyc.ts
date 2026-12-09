/**
 * Crea la empresa de DEMO "CyC Fletes y Mudanzas" en QA (prospecto, dic 2026):
 * organización en Clerk + tenant + usuario admin + configuración + datos de ejemplo
 * (clientes, fleteros, choferes, vehículos y remitos de la primera quincena de diciembre).
 *
 * Solo QA: se niega a correr si DATABASE_URL no apunta a la base develop de vialto-desarrollo.
 * No es idempotente: si ya existe una empresa con ese nombre, aborta.
 *
 * Uso:
 *   npx ts-node --transpile-only scripts/seed-demo-cyc.ts <email> <password> [--reanudar]
 */
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { createClerkClient } from '@clerk/backend';
import { PrismaModule } from '../src/shared/prisma/prisma.module';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { VialtoSharedModule } from '../src/shared/vialto-shared.module';
import { TenantBootstrapService } from '../src/shared/tenant-bootstrap.service';
import { AuthModule } from '../src/core/auth/auth.module';
import { ViajesModule } from '../src/modules/viajes/viajes.module';
import { ViajesService } from '../src/modules/viajes/viajes.service';
import {
  toClerkOrganizationRole,
  toVialtoRole,
} from '../src/core/auth/clerk-organization-roles';

const NOMBRE_EMPRESA = 'CyC Fletes y Mudanzas';
const QA_DB_MARKER = 'ep-odd-king';

// forRoot carga el .env al evaluarse el decorador, antes de leer process.env en main().
@Module({ imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, VialtoSharedModule, AuthModule, ViajesModule] })
class SeedDemoCycModule {}

/** CUIT con dígito verificador válido (los datos son ficticios). */
function cuit(prefijo: string, cuerpo: string): string {
  const base = `${prefijo}${cuerpo}`;
  const pesos = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  const suma = base.split('').reduce((acc, d, i) => acc + Number(d) * pesos[i], 0);
  let dv = 11 - (suma % 11);
  if (dv === 11) dv = 0;
  if (dv === 10) dv = 9;
  return `${base}${dv}`;
}

// Tarifas de demo (supuestos hasta tener los números reales de CyC).
const TARIFAS = {
  utilitario: { valorHora: 25000, minimoHoras: 3, valorKm: 900 },
  camionChico: { valorHora: 35000, minimoHoras: 4, valorKm: 1200 },
  camionGrande: { valorHora: 48000, minimoHoras: 4, valorKm: 1600 },
} as const;
const PCT_FLETERO = 0.7;

async function main() {
  const [email, password] = process.argv.slice(2);
  if (!email || !password) {
    console.error('Uso: npx ts-node --transpile-only scripts/seed-demo-cyc.ts <email> <password>');
    process.exit(1);
  }
  const dbUrl = process.env.DATABASE_URL ?? '';
  if (!dbUrl.includes(QA_DB_MARKER)) {
    console.error('DATABASE_URL no es la base de QA (vialto-desarrollo/develop). Abortado.');
    process.exit(1);
  }
  const secretKey = process.env.CLERK_SECRET_KEY ?? '';
  if (!secretKey.startsWith('sk_test_')) {
    console.error('CLERK_SECRET_KEY no es de la instancia de pruebas. Abortado.');
    process.exit(1);
  }
  const clerk = createClerkClient({ secretKey });

  const app = await NestFactory.createApplicationContext(SeedDemoCycModule, {
    logger: ['error', 'warn'],
  });
  const prisma = app.get(PrismaService);
  const bootstrap = app.get(TenantBootstrapService);
  const viajes = app.get(ViajesService);

  try {
    const existente = await prisma.tenant.findFirst({ where: { name: NOMBRE_EMPRESA } });
    const reanudar = process.argv.includes('--reanudar');
    if (existente && !reanudar) {
      console.error(`Ya existe "${NOMBRE_EMPRESA}" (${existente.clerkOrgId}). Abortado (usar --reanudar si solo faltan los remitos).`);
      process.exit(1);
    }
    const normalizedEmail = email.trim().toLowerCase();
    let tenantId: string;
    let userId: string | undefined;
    let cliDistribuidora: any, cliMuebles: any, cliFarma: any, fleRamirez: any, fleLopez: any, vUtil: any, vChico: any, vGrande: any, vRamirez: any, vLopez: any, chPerez: any, chGomez: any, chSosa: any, chRamirez: any, chLopez: any;

    if (!existente) {
    // ── Clerk: organización + usuario admin ─────────────────────────────
    const org = await clerk.organizations.createOrganization({ name: NOMBRE_EMPRESA });
    tenantId = org.id;
    console.log('Organización Clerk:', tenantId);

        const existentes = await clerk.users.getUserList({ emailAddress: [normalizedEmail], limit: 1 });
    userId = existentes.data[0]?.id;
    if (!userId) {
      const u = await clerk.users.createUser({
        emailAddress: [normalizedEmail],
        firstName: 'Jorge',
        lastName: 'CyC',
        password,
        skipPasswordChecks: true,
      });
      userId = u.id;
    } else {
      await clerk.users.updateUser(userId, { password, skipPasswordChecks: true });
    }
    await clerk.users.updateUserMetadata(userId, {
      publicMetadata: { vialtoRole: toVialtoRole('admin'), tenantId },
    });
    await clerk.organizations.createOrganizationMembership({
      organizationId: tenantId,
      userId,
      role: toClerkOrganizationRole('admin'),
    });
    console.log('Usuario admin:', normalizedEmail, userId);

    // ── Tenant + seeds de siempre ────────────────────────────────────────
    await prisma.tenant.create({
      data: {
        clerkOrgId: tenantId,
        name: NOMBRE_EMPRESA,
        modules: ['viajes', 'facturacion', 'liquidaciones', 'cuenta-corriente', 'emision-facturas-arca'],
      },
    });
    await bootstrap.seedDefaultPresentaciones(tenantId);
    await bootstrap.seedDefaultPaises(tenantId);
    await bootstrap.seedDefaultFieldConfigs(tenantId);

    const ar = await prisma.pais.findFirst({ where: { tenantId, codigo: 'AR' } });
    await prisma.tenant.update({
      where: { clerkOrgId: tenantId },
      data: {
        tipoFlota: 'mixta',
        tipoFlotaDefault: 'propia',
        transportistaLabel: 'Fletero',
        transportistaLabelPlural: 'Fleteros',
        unidadCantidadViajes: 'UD',
        labelIdentificacionPersonalizadaViajes: 'N° de remito',
        paisOrigenDestinoOculto: !!ar,
        paisOrigenDestinoFijoId: ar?.id ?? null,
        marcarCobradaHabilitada: true,
      },
    });

    // Viajes: mostrar N° de remito; ocultar lo que no usa una empresa de fletes urbanos.
    const camposViaje = {
      numeroRemito: { visible: true },
      productoItems: { visible: false },
      litrosConsumidos: { visible: false },
      precioTransportistaIvaIncluidoPct: { visible: false },
    };
    for (const formulario of ['alta_viaje', 'edicion_viaje', 'detalle_viaje']) {
      await prisma.tenantFieldConfig.upsert({
        where: { tenantId_modulo_formulario: { tenantId, modulo: 'viajes', formulario } },
        create: { tenantId, modulo: 'viajes', formulario, campos: camposViaje, updatedAt: new Date(), updatedBy: 'seed-demo-cyc' },
        update: { campos: camposViaje, updatedAt: new Date(), updatedBy: 'seed-demo-cyc' },
      });
    }

    // ARCA en homologación (usa el CUIT de prueba de AFIP SDK, sin certificado).
    await prisma.arcaConfig.create({
      data: {
        tenantId,
        cuitEmisor: cuit('30', '71555888'),
        razonSocial: 'CyC Fletes y Mudanzas (DEMO)',
        domicilioEmisor: 'Av. Gral. Paz 1234, CABA',
        condicionIvaEmisor: 'RESP. INSCRIPTO',
        ptoVentaCvlp: 1,
        ptoVentaFactura: 1,
        ambiente: 'homologacion',
        comisionPctDefault: 0,
        ivaGastosAdmin: 21,
      },
    });

    // ── Datos maestros ──────────────────────────────────────────────────
    const cli = async (nombre: string, cuerpo: string, direccion: string, dias: number) =>
      prisma.cliente.create({
        data: { tenantId, nombre, idFiscal: cuit('30', cuerpo), direccion, pais: 'AR', condicionIva: 1, condicionPagoDias: dias },
      });
    cliDistribuidora = await cli('Distribuidora del Sur SA', '70111222', 'Av. Mitre 2500, Avellaneda', 15);
    cliMuebles = await cli('Muebles Norte SRL', '70333444', 'Ruta 9 km 40, Escobar', 15);
    cliFarma = await cli('Farmalog SA', '70555666', 'Panamericana km 50, Pilar', 30);

    const fle = async (nombre: string, cuerpo: string, telefono: string) =>
      prisma.transportista.create({
        data: { tenantId, nombre, idFiscal: cuit('20', cuerpo), telefono, tipo: 'transportista', pais: 'AR', condicionIva: 6, comisionPct: 0, condicionPagoDias: 15 },
      });
    fleRamirez = await fle('Ramírez Hugo (fletero)', '28111222', '11 5555-1111');
    fleLopez = await fle('López Fletes', '30333444', '11 5555-2222');

    const veh = (patente: string, tipo: string, marca: string, modelo: string, anio: number, transportistaId?: string) =>
      prisma.vehiculo.create({ data: { tenantId, patente, tipo, marca, modelo, anio, transportistaId: transportistaId ?? null } });
    vUtil = await veh('AE123CD', 'utilitario', 'Renault', 'Master', 2022);
    vChico = await veh('AD456EF', 'camion', 'Iveco', 'Daily 70C (camión chico)', 2021);
    vGrande = await veh('AC789GH', 'camion', 'Mercedes-Benz', 'Atego 1726 (camión grande)', 2020);
    vRamirez = await veh('AB321JK', 'camion', 'Ford', 'Cargo 916 (camión chico)', 2019, fleRamirez.id);
    vLopez = await veh('AF654LM', 'utilitario', 'Fiat', 'Ducato', 2023, fleLopez.id);

    const cho = (nombre: string, dni: string, transportistaId?: string) =>
      prisma.chofer.create({ data: { tenantId, nombre, dni, transportistaId: transportistaId ?? null } });
    chPerez = await cho('Pérez Martín', '30111222');
    chGomez = await cho('Gómez Daniel', '31222333');
    chSosa = await cho('Sosa Lucas', '33444555');
    chRamirez = await cho('Ramírez Hugo', '28111222', fleRamirez.id);
    chLopez = await cho('López Sergio', '30333444', fleLopez.id);

    } else {
      // --reanudar: la empresa ya existe (corrida anterior cortada); solo faltan los remitos.
      tenantId = existente.clerkOrgId;
      userId = (await clerk.users.getUserList({ emailAddress: [normalizedEmail], limit: 1 })).data[0]?.id;
      if (!userId) throw new Error('No se encontró el usuario en Clerk');
      const yaHay = await prisma.viaje.count({ where: { tenantId } });
      if (yaHay > 0) throw new Error(`La empresa ya tiene ${yaHay} viajes. Abortado.`);
      const byNombre = (m: any, nombre: string) => m.findFirstOrThrow({ where: { tenantId, nombre } });
      cliDistribuidora = await byNombre(prisma.cliente, 'Distribuidora del Sur SA');
      cliMuebles = await byNombre(prisma.cliente, 'Muebles Norte SRL');
      cliFarma = await byNombre(prisma.cliente, 'Farmalog SA');
      fleRamirez = await byNombre(prisma.transportista, 'Ramírez Hugo (fletero)');
      fleLopez = await byNombre(prisma.transportista, 'López Fletes');
      const byPatente = (patente: string) => prisma.vehiculo.findFirstOrThrow({ where: { tenantId, patente } });
      vUtil = await byPatente('AE123CD');
      vChico = await byPatente('AD456EF');
      vGrande = await byPatente('AC789GH');
      vRamirez = await byPatente('AB321JK');
      vLopez = await byPatente('AF654LM');
      chPerez = await byNombre(prisma.chofer, 'Pérez Martín');
      chGomez = await byNombre(prisma.chofer, 'Gómez Daniel');
      chSosa = await byNombre(prisma.chofer, 'Sosa Lucas');
      chRamirez = await byNombre(prisma.chofer, 'Ramírez Hugo');
      chLopez = await byNombre(prisma.chofer, 'López Sergio');
    }

    // ── Remitos de la 1ª quincena de diciembre ──────────────────────────
    type Remito = {
      remito: string; dia: number; salida: string; vuelta: string;
      clienteId: string; vehiculoId: string; tarifa: (typeof TARIFAS)[keyof typeof TARIFAS];
      destinos: string[]; choferId: string; fleteroId?: string; nota?: string; valorHoraCliente?: number;
    };
    const remitos: Remito[] = [
      { remito: '0001-00000101', dia: 1, salida: '08:00', vuelta: '16:30', clienteId: cliDistribuidora.id, vehiculoId: vChico.id, tarifa: TARIFAS.camionChico, destinos: ['Avellaneda', 'Lanús', 'Quilmes'], choferId: chPerez.id, nota: 'Jornal 8 h + 0,5 h adicional' },
      { remito: '0001-00000102', dia: 2, salida: '07:30', vuelta: '10:00', clienteId: cliMuebles.id, vehiculoId: vUtil.id, tarifa: TARIFAS.utilitario, destinos: ['Palermo'], choferId: chGomez.id, nota: '2,5 h trabajadas: se cobra el mínimo de 3 h' },
      { remito: '0001-00000103', dia: 3, salida: '08:00', vuelta: '15:00', clienteId: cliFarma.id, vehiculoId: vGrande.id, tarifa: TARIFAS.camionGrande, destinos: ['Pilar'], choferId: chSosa.id, nota: 'Km Filcar: Pilar 50 km × $1.600 = $80.000 (adicional, se suma en la factura)' },
      { remito: '0001-00000104', dia: 4, salida: '09:00', vuelta: '14:00', clienteId: cliDistribuidora.id, vehiculoId: vRamirez.id, tarifa: TARIFAS.camionChico, destinos: ['Lomas de Zamora', 'Banfield'], choferId: chRamirez.id, fleteroId: fleRamirez.id, nota: 'Fletero: 70% del valor hora' },
      { remito: '0001-00000105', dia: 9, salida: '08:00', vuelta: '13:00', clienteId: cliMuebles.id, vehiculoId: vLopez.id, tarifa: TARIFAS.utilitario, destinos: ['Escobar'], choferId: chLopez.id, fleteroId: fleLopez.id, nota: 'Km Filcar: Escobar 25 km × $900 = $22.500 (adicional). Fletero: 70% del valor hora' },
      { remito: '0001-00000106', dia: 10, salida: '08:00', vuelta: '17:00', clienteId: cliDistribuidora.id, vehiculoId: vChico.id, tarifa: TARIFAS.camionChico, destinos: ['Avellaneda', 'Berazategui'], choferId: chPerez.id, nota: 'Jornal 8 h + 1 h adicional' },
      { remito: '0001-00000107', dia: 11, salida: '10:00', vuelta: '15:30', clienteId: cliFarma.id, vehiculoId: vUtil.id, tarifa: TARIFAS.utilitario, destinos: ['Belgrano', 'Núñez'], choferId: chGomez.id, valorHoraCliente: 23000, nota: 'Valor hora especial del cliente: $23.000' },
    ];

    const horasEntre = (a: string, b: string) => {
      const [ha, ma] = a.split(':').map(Number);
      const [hb, mb] = b.split(':').map(Number);
      return (hb * 60 + mb - (ha * 60 + ma)) / 60;
    };

    for (const r of remitos) {
      const dd = String(r.dia).padStart(2, '0');
      const trabajadas = horasEntre(r.salida, r.vuelta);
      const horas = Math.max(trabajadas, r.tarifa.minimoHoras);
      const valorHora = r.valorHoraCliente ?? r.tarifa.valorHora;
      const dto: any = {
        etapa: 'finalizado',
        numeroIdentificacionPersonalizado: r.remito,
        numeroRemito: r.remito,
        clienteId: r.clienteId,
        origen: 'Base CyC, CABA',
        destinos: r.destinos.map((etiqueta) => ({ etiqueta })),
        fechaCarga: `2026-12-${dd}T${r.salida}:00-03:00`,
        fechaDescarga: `2026-12-${dd}T${r.vuelta}:00-03:00`,
        vehiculoIds: [r.vehiculoId],
        choferId: r.choferId,
        cantidadFactura: horas,
        precioUnitarioFactura: valorHora,
        observaciones: `Salida ${r.salida} · vuelta ${r.vuelta} · ${trabajadas} h trabajadas. ${r.nota ?? ''}`.trim(),
      };
      if (r.fleteroId) {
        dto.transportistaId = r.fleteroId;
        dto.cantidadTransportista = horas;
        dto.precioUnitarioTransportista = Math.round(valorHora * PCT_FLETERO);
        dto.precioTransportistaExterno = Math.round(horas * valorHora * PCT_FLETERO);
      }
      // No se puede crear un viaje finalizado: se crea en curso y se finaliza después.
      const v = await viajes.create(tenantId, userId!, { ...dto, etapa: 'en_curso' });
      await viajes.update(v.id, tenantId, { etapa: 'finalizado' } as any, 'admin');
      console.log(`Remito ${r.remito}: ${horas} h × $${valorHora} (viaje ${v.numero})`);
    }

    console.log('\nListo. Empresa:', NOMBRE_EMPRESA, tenantId);
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
