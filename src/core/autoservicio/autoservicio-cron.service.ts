import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { ResendEmailService } from '../../shared/email/resend-email.service';
import { AutoservicioService } from './autoservicio.service';
import { MetaCapiService } from './meta-capi.service';
import {
  AVISO_INTERNO_DIAS_ANTES,
  CARGAS_PARA_ACTIVAR,
  EXTENSION_DIAS,
  diasRestantes,
  mailPruebaPendiente,
  sumarDias,
  type OrigenUtm,
} from './autoservicio.constants';
import {
  mailDia1,
  mailDia10,
  mailDia3,
  mailExtension,
  mailInternoActivado,
  mailInternoPorVencer,
  type MailArmado,
} from './autoservicio-mails';

/** Hora de Argentina (0-23). */
export function horaAr(d = new Date()): number {
  return Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Argentina/Buenos_Aires',
      hour: 'numeric',
      hourCycle: 'h23',
    }).format(d),
  );
}

/** Los mails al usuario y el aviso de "por vencer" solo salen en horario hábil. */
export function esHorarioDeMails(d = new Date()): boolean {
  const h = horaAr(d);
  return h >= 9 && h < 20;
}

/** Se extiende un poco antes del vencimiento para que nunca quede bloqueada entre corridas. */
const MARGEN_EXTENSION_MS = 2 * 60 * 60 * 1000;

/**
 * Seguimiento automático de las pruebas gratis de autoservicio (cada hora; más seguido no deja que Neon se suspenda):
 * 1. Activated: al llegar a 5 cargas reales, aviso interno + evento a Meta.
 * 2. Extensión: si vence sin activarse, +7 días una sola vez y mail corto al usuario.
 * 3. Mails al usuario de los días 1, 3 y 10 (en horario hábil).
 * 4. Aviso interno con las pruebas sin activar que vencen en los próximos días.
 * WhatsApp no se automatiza: lo hace Elías a mano con los datos de estos avisos.
 */
@Injectable()
export class AutoservicioCronService {
  private readonly logger = new Logger(AutoservicioCronService.name);
  private corriendo = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly email: ResendEmailService,
    private readonly autoservicio: AutoservicioService,
    private readonly meta: MetaCapiService,
  ) {}

  @Cron('0 * * * *', { timeZone: 'America/Argentina/Buenos_Aires' })
  async correr(ahora = new Date()) {
    if (this.corriendo) return;
    this.corriendo = true;
    try {
      await this.activaciones();
      await this.extensiones(ahora);
      if (esHorarioDeMails(ahora)) {
        await this.mailsPrueba(ahora);
        await this.avisoInternoPorVencer(ahora);
      }
    } catch (err) {
      this.logger.error(`Corrida de pruebas gratis falló: ${(err as Error).message}`);
    } finally {
      this.corriendo = false;
    }
  }

  private pruebas() {
    return this.prisma.tenant.findMany({
      where: { origenAlta: 'autoservicio', estadoSuscripcion: 'TRIAL' },
    });
  }

  private async marcarMail(tenantId: string, clave: string) {
    const t = await this.prisma.tenant.findUnique({
      where: { clerkOrgId: tenantId },
      select: { trialMailsEnviados: true },
    });
    if (!t || t.trialMailsEnviados.includes(clave)) return;
    await this.prisma.tenant.update({
      where: { clerkOrgId: tenantId },
      data: { trialMailsEnviados: { push: clave } },
    });
  }

  private async mandarAlUsuario(email: string | null, mail: MailArmado): Promise<boolean> {
    if (!email) return true; // sin mail no hay a quién mandarle: se da por hecho para no reintentar siempre
    return this.email.send({ to: [email], ...mail });
  }

  async activaciones() {
    const tenants = await this.prisma.tenant.findMany({
      where: { origenAlta: 'autoservicio', activadoAt: null },
    });
    for (const t of tenants) {
      const cargas = await this.autoservicio.contarCargasReales(t.clerkOrgId);
      if (cargas < CARGAS_PARA_ACTIVAR) continue;
      const { count } = await this.prisma.tenant.updateMany({
        where: { clerkOrgId: t.clerkOrgId, activadoAt: null },
        data: { activadoAt: new Date() },
      });
      if (count === 0) continue;
      await this.autoservicio.enviarInterno(
        mailInternoActivado({
          empresa: t.name,
          nombre: t.contactoNombre,
          email: t.contactoEmail,
          celular: t.contactoCelular,
          utm: t.origenUtm as OrigenUtm | null,
          cargas,
        }),
      );
      await this.meta.enviar({
        nombre: 'Activated',
        eventId: `activated-${t.clerkOrgId}`,
        email: t.contactoEmail,
        celular: t.contactoCelular,
        customData: { content_name: 'Control de Combustible', cargas },
      });
      await this.autoservicio.medir(t.clerkOrgId, 'prueba_activada', {
        cargas,
        dias_desde_alta: Math.floor((Date.now() - t.createdAt.getTime()) / 86_400_000),
      });
    }
  }

  async extensiones(ahora: Date) {
    const limite = new Date(ahora.getTime() + MARGEN_EXTENSION_MS);
    const tenants = await this.prisma.tenant.findMany({
      where: {
        origenAlta: 'autoservicio',
        estadoSuscripcion: 'TRIAL',
        trialExtendido: false,
        activadoAt: null,
        trialEndsAt: { lte: limite },
      },
    });
    for (const t of tenants) {
      const base = t.trialEndsAt && t.trialEndsAt > ahora ? t.trialEndsAt : ahora;
      const nuevoFin = sumarDias(base, EXTENSION_DIAS);
      const { count } = await this.prisma.tenant.updateMany({
        where: { clerkOrgId: t.clerkOrgId, trialExtendido: false },
        data: { trialEndsAt: nuevoFin, trialExtendido: true },
      });
      if (count === 0) continue;
      this.logger.log(`Prueba de ${t.clerkOrgId} extendida hasta ${nuevoFin.toISOString()}`);
      const paso = await this.autoservicio.pasoPendiente(t.clerkOrgId);
      await this.autoservicio.medir(t.clerkOrgId, 'prueba_extendida', { paso_pendiente: paso });
      if (await this.mandarAlUsuario(t.contactoEmail, mailExtension(t.contactoNombre, paso))) {
        await this.marcarMail(t.clerkOrgId, 'extension');
        await this.autoservicio.medir(t.clerkOrgId, 'mail_prueba_enviado', { clave: 'extension', paso_pendiente: paso });
      }
    }
  }

  async mailsPrueba(ahora: Date) {
    for (const t of await this.pruebas()) {
      if (!t.trialEndsAt || t.trialEndsAt <= ahora) continue; // vencida: ya no se le insiste
      const clave = mailPruebaPendiente(t.createdAt, t.trialMailsEnviados, ahora);
      if (!clave) continue;
      // Quien ya se activó no necesita que le recuerden los primeros pasos.
      if (t.activadoAt && clave !== 'dia10') {
        await this.marcarMail(t.clerkOrgId, clave);
        continue;
      }
      const paso = await this.autoservicio.pasoPendiente(t.clerkOrgId);
      const mail =
        clave === 'dia1'
          ? mailDia1(t.contactoNombre, paso)
          : clave === 'dia3'
            ? mailDia3(t.contactoNombre, paso)
            : mailDia10(t.contactoNombre, paso, Math.max(1, diasRestantes(t.trialEndsAt, ahora)));
      if (await this.mandarAlUsuario(t.contactoEmail, mail)) {
        await this.marcarMail(t.clerkOrgId, clave);
        if (t.contactoEmail) {
          await this.autoservicio.medir(t.clerkOrgId, 'mail_prueba_enviado', { clave, paso_pendiente: paso });
        }
      }
    }
  }

  async avisoInternoPorVencer(ahora: Date) {
    const hasta = sumarDias(ahora, AVISO_INTERNO_DIAS_ANTES);
    const candidatos = (await this.pruebas()).filter((t) => {
      if (t.activadoAt || !t.trialEndsAt) return false;
      if (t.trialEndsAt <= ahora || t.trialEndsAt > hasta) return false;
      const clave = t.trialExtendido ? 'interno-vence-2' : 'interno-vence';
      return !t.trialMailsEnviados.includes(clave);
    });
    if (candidatos.length === 0) return;

    const filas = [];
    for (const t of candidatos) {
      filas.push({
        empresa: t.name,
        nombre: t.contactoNombre,
        email: t.contactoEmail,
        celular: t.contactoCelular,
        utm: t.origenUtm as OrigenUtm | null,
        trialEndsAt: t.trialEndsAt as Date,
        cargas: await this.autoservicio.contarCargasReales(t.clerkOrgId),
        extendido: t.trialExtendido,
      });
    }
    if (await this.autoservicio.enviarInterno(mailInternoPorVencer(filas))) {
      for (const t of candidatos) {
        await this.marcarMail(t.clerkOrgId, t.trialExtendido ? 'interno-vence-2' : 'interno-vence');
      }
    }
  }
}
