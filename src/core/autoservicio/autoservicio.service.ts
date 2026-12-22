import {
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createClerkClient } from '@clerk/backend';
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantBootstrapService } from '../../shared/tenant-bootstrap.service';
import { ResendEmailService } from '../../shared/email/resend-email.service';
import { fechaCalendarioAr } from '../../shared/util/fecha-ar.util';
import type { AuthPayload } from '../auth/clerk-auth.guard';
import { MetaCapiService } from './meta-capi.service';
import { PosthogService, type EventoPosthog } from './posthog.service';
import { CrearPruebaDto } from './dto/crear-prueba.dto';
import {
  CARGAS_PARA_ACTIVAR,
  DESTINO_INTERNO_POR_DEFECTO,
  MODULO_PRUEBA,
  TRIAL_DIAS,
  diasRestantes,
  estaEnSoloLectura,
  limpiarUtm,
  sumarDias,
  type OrigenUtm,
} from './autoservicio.constants';
import {
  mailInternoQuiereSuscribirse,
  mailInternoRegistro,
  type MailArmado,
  type PasoPendiente,
} from './autoservicio-mails';

const clerk = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });

export type MetaRequest = { ip?: string | null; userAgent?: string | null };

/**
 * Prueba gratis por autoservicio (funnel vialto.uno/combustible).
 *
 * El alta la hace el backend (no el navegador) para no depender de que Clerk deje a
 * cualquier usuario crear organizaciones: el usuario ya tiene cuenta de Clerk, y acá se
 * crea su organización (= tenant) con solo el módulo de Combustible, en estado TRIAL.
 */
@Injectable()
export class AutoservicioService {
  private readonly logger = new Logger(AutoservicioService.name);
  /** Evita dos altas en paralelo del mismo usuario (doble click, dos pestañas). */
  private readonly enCurso = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly bootstrap: TenantBootstrapService,
    private readonly email: ResendEmailService,
    private readonly meta: MetaCapiService,
    private readonly posthog: PosthogService,
  ) {}

  destinoInterno(): string[] {
    return (process.env.TRIAL_AVISOS_EMAIL_TO ?? process.env.LEADS_EMAIL_TO ?? DESTINO_INTERNO_POR_DEFECTO)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  /**
   * Evento del embudo a PostHog para una empresa de la prueba. Sin `userId` (cron) usa el
   * usuario que creó la organización en Clerk, que es el que se registró desde la landing.
   */
  async medir(orgId: string, evento: EventoPosthog, propiedades?: Record<string, unknown>, userId?: string) {
    let distinctId = userId;
    if (!distinctId) {
      distinctId = await clerk.organizations
        .getOrganization({ organizationId: orgId })
        .then((o) => o.createdBy ?? undefined)
        .catch(() => undefined);
    }
    await this.posthog.capturar({ evento, distinctId: distinctId || `empresa:${orgId}`, orgId, propiedades });
  }

  async enviarInterno(mail: MailArmado): Promise<boolean> {
    const ok = await this.email.send({ to: this.destinoInterno(), ...mail });
    if (!ok) this.logger.error(`Aviso interno NO enviado: "${mail.subject}" — ${mail.text}`);
    return ok;
  }

  // ── Alta ─────────────────────────────────────────────────────────────────

  async crearPrueba(auth: AuthPayload, dto: CrearPruebaDto, req: MetaRequest) {
    const userId = auth.userId;
    if (auth.tenantId) {
      throw new ConflictException('Ya tenés una empresa en Vialto. Entrá desde "Iniciar sesión".');
    }
    if (this.enCurso.has(userId)) {
      throw new ConflictException('Ya estamos creando tu empresa. Esperá unos segundos.');
    }
    this.enCurso.add(userId);
    try {
      return await this.crearPruebaSinLock(userId, dto, req);
    } finally {
      this.enCurso.delete(userId);
    }
  }

  private async crearPruebaSinLock(userId: string, dto: CrearPruebaDto, req: MetaRequest) {
    const memberships = await clerk.users.getOrganizationMembershipList({ userId, limit: 1 });
    if (memberships.data.length > 0) {
      throw new ConflictException('Ya tenés una empresa en Vialto. Entrá desde "Iniciar sesión".');
    }

    const user = await clerk.users.getUser(userId);
    const email =
      user.emailAddresses.find((e) => e.id === user.primaryEmailAddressId)?.emailAddress ??
      user.emailAddresses[0]?.emailAddress ??
      null;
    const nombre = [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || null;
    const utm = limpiarUtm(dto.utm);
    const ahora = new Date();
    const trialEndsAt = sumarDias(ahora, TRIAL_DIAS);

    let orgId: string;
    try {
      const org = await clerk.organizations.createOrganization({ name: dto.empresa, createdBy: userId });
      orgId = org.id;
    } catch (err) {
      this.logger.error(`No se pudo crear la organización de Clerk para ${userId}: ${(err as Error).message}`);
      throw new InternalServerErrorException('No pudimos crear tu empresa. Probá de nuevo en un rato.');
    }

    try {
      await this.prisma.tenant.create({
        data: {
          clerkOrgId: orgId,
          name: dto.empresa,
          modules: [MODULO_PRUEBA],
          estadoSuscripcion: 'TRIAL',
          trialEndsAt,
          origenAlta: 'autoservicio',
          contactoNombre: nombre,
          contactoEmail: email,
          contactoCelular: dto.celular,
          origenUtm: utm ?? Prisma.JsonNull,
          // El inicio es el reporte de consumo: ranking por camión arriba de todo.
          dashboardHabilitado: true,
          dashboardBloques: [
            'analisis-combustible-vehiculos',
            'combustible-gasto',
            'pendientes-combustible',
            'analisis-combustible',
          ],
          tipoFlota: 'propia',
        },
      });
      await this.bootstrap.seedDefaultPresentaciones(orgId);
      await this.bootstrap.seedDefaultPaises(orgId);
      await this.bootstrap.seedDefaultFieldConfigs(orgId);
      await clerk.users.updateUserMetadata(userId, {
        publicMetadata: { vialtoRole: 'admin', tenantId: orgId },
      });
    } catch (err) {
      this.logger.error(`Alta de prueba falló para ${userId} (${orgId}): ${(err as Error).message}`);
      await this.prisma.tenant.deleteMany({ where: { clerkOrgId: orgId } }).catch(() => null);
      await clerk.organizations.deleteOrganization(orgId).catch(() => null);
      throw new InternalServerErrorException('No pudimos crear tu empresa. Probá de nuevo en un rato.');
    }

    // Los datos de ejemplo son un extra: si fallan, la prueba igual queda creada.
    await this.crearDatosEjemplo(orgId).catch((err) =>
      this.logger.error(`Datos de ejemplo no creados para ${orgId}: ${(err as Error).message}`),
    );

    await this.enviarInterno(
      mailInternoRegistro({ empresa: dto.empresa, nombre, email, celular: dto.celular, utm, trialEndsAt }),
    );

    const eventId = dto.eventId || `starttrial-${orgId}`;
    void this.meta.enviar({
      nombre: 'StartTrial',
      eventId,
      email,
      celular: dto.celular,
      externalId: userId,
      fbp: dto.fbp,
      fbc: dto.fbc,
      ip: req.ip,
      userAgent: req.userAgent,
      url: dto.url,
      customData: { currency: 'ARS', value: 0, predicted_ltv: 0, content_name: 'Control de Combustible' },
    });

    void this.posthog.datosEmpresa(orgId, {
      name: dto.empresa,
      fecha_alta: ahora.toISOString(),
      prueba_hasta: trialEndsAt.toISOString(),
      ...(utm ?? {}),
    });
    void this.medir(orgId, 'prueba_creada', { ...(utm ?? {}), prueba_hasta: trialEndsAt.toISOString() }, userId);

    return { orgId, trialEndsAt, eventId };
  }

  // ── Datos de ejemplo ─────────────────────────────────────────────────────

  /**
   * 2 camiones, 1 chofer y ~6 cargas por camión en las últimas 4 semanas, todo con
   * `esEjemplo = true`: el usuario ve el reporte de consumo al instante, sin cargar nada.
   * No cuentan para Activated y se borran de un clic (`borrarDatosEjemplo`).
   */
  async crearDatosEjemplo(tenantId: string) {
    const chofer = await this.prisma.chofer.create({
      data: { tenantId, nombre: 'Chofer de ejemplo', esEjemplo: true },
    });
    const camiones = [
      { patente: 'EJEMPLO 1', marca: 'Scania', modelo: 'R450', kmInicial: 412_000, consumo: 0.36 },
      { patente: 'EJEMPLO 2', marca: 'Mercedes-Benz', modelo: 'Actros 2046', kmInicial: 298_500, consumo: 0.41 },
    ];
    const precioPorLitro = 1650;
    const hoy = fechaCalendarioAr();

    for (const [i, c] of camiones.entries()) {
      const vehiculo = await this.prisma.vehiculo.create({
        data: {
          tenantId,
          patente: c.patente,
          tipo: 'camion',
          marca: c.marca,
          modelo: c.modelo,
          kmActual: c.kmInicial,
          esEjemplo: true,
        },
      });
      let km = c.kmInicial;
      const cargas: Prisma.CargaCombustibleCreateManyInput[] = [];
      for (let n = 6; n >= 1; n--) {
        const recorrido = 850 + ((n * 137 + i * 61) % 300);
        km += recorrido;
        // La segunda carga del segundo camión consume de más: muestra para qué sirve el control.
        const extra = i === 1 && n === 3 ? 1.35 : 1;
        const litros = Math.round(recorrido * c.consumo * extra);
        cargas.push({
          tenantId,
          vehiculoId: vehiculo.id,
          choferId: chofer.id,
          estacion: 'Estación de ejemplo',
          litros,
          precioPorLitro,
          importe: litros * precioPorLitro,
          km,
          formaPago: 'efectivo',
          fecha: sumarDias(hoy, -(n * 4 + i)),
          createdBy: 'system',
          esEjemplo: true,
        });
      }
      await this.prisma.cargaCombustible.createMany({ data: cargas });
      await this.prisma.vehiculo.updateMany({ where: { id: vehiculo.id, tenantId }, data: { kmActual: km } });
    }
  }

  async borrarDatosEjemplo(tenantId: string) {
    const cargas = await this.prisma.cargaCombustible.deleteMany({ where: { tenantId, esEjemplo: true } });
    // Un camión o chofer de ejemplo al que el usuario ya le cargó algo real se deja (no se pierde su carga).
    const vehiculos = await this.prisma.vehiculo.deleteMany({
      where: { tenantId, esEjemplo: true, cargasCombustible: { none: {} } },
    });
    const choferes = await this.prisma.chofer.deleteMany({
      where: { tenantId, esEjemplo: true, cargasCombustible: { none: {} } },
    });
    return { cargas: cargas.count, vehiculos: vehiculos.count, choferes: choferes.count };
  }

  // ── Estado y onboarding ──────────────────────────────────────────────────

  async contarCargasReales(tenantId: string): Promise<number> {
    return this.prisma.cargaCombustible.count({ where: { tenantId, esEjemplo: false } });
  }

  async pasoPendiente(tenantId: string): Promise<PasoPendiente> {
    const [camiones, cargas] = await Promise.all([
      this.prisma.vehiculo.count({ where: { tenantId, esEjemplo: false } }),
      this.contarCargasReales(tenantId),
    ]);
    if (camiones === 0) return 'camion';
    if (cargas === 0) return 'carga';
    return 'reporte';
  }

  async estado(tenantId: string) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { clerkOrgId: tenantId },
      select: { estadoSuscripcion: true, trialEndsAt: true, trialExtendido: true, activadoAt: true, origenAlta: true },
    });
    if (!tenant) throw new NotFoundException('Empresa no encontrada');
    const [camionesReales, cargasReales, ejemplos] = await Promise.all([
      this.prisma.vehiculo.count({ where: { tenantId, esEjemplo: false } }),
      this.contarCargasReales(tenantId),
      this.prisma.cargaCombustible.count({ where: { tenantId, esEjemplo: true } }),
    ]);
    return {
      estadoSuscripcion: tenant.estadoSuscripcion,
      trialEndsAt: tenant.trialEndsAt,
      diasRestantes: tenant.estadoSuscripcion === 'TRIAL' ? diasRestantes(tenant.trialEndsAt) : null,
      trialExtendido: tenant.trialExtendido,
      soloLectura: estaEnSoloLectura(tenant),
      activado: tenant.activadoAt != null,
      onboarding: {
        camionesReales,
        cargasReales,
        cargasParaActivar: CARGAS_PARA_ACTIVAR,
        tieneDatosEjemplo: ejemplos > 0,
      },
    };
  }

  async quiereSuscribirse(tenantId: string, userId?: string) {
    const t = await this.prisma.tenant.findUnique({ where: { clerkOrgId: tenantId } });
    if (!t) throw new NotFoundException('Empresa no encontrada');
    if (t.origenAlta !== 'autoservicio') {
      throw new ForbiddenException('Esta empresa ya tiene su suscripción.');
    }
    const ok = await this.enviarInterno(
      mailInternoQuiereSuscribirse({
        empresa: t.name,
        nombre: t.contactoNombre,
        email: t.contactoEmail,
        celular: t.contactoCelular,
        utm: t.origenUtm as OrigenUtm | null,
        estado: estaEnSoloLectura(t) ? 'Prueba vencida' : 'En prueba',
      }),
    );
    void this.medir(tenantId, 'quiere_suscribirse', { prueba_vencida: estaEnSoloLectura(t) }, userId);
    return { enviado: ok };
  }

  nuevoEventId(prefijo: string) {
    return `${prefijo}-${randomUUID()}`;
  }
}
