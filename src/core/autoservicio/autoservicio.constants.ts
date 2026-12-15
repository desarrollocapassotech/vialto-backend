/**
 * Prueba gratis por autoservicio (funnel vialto.uno/combustible, dic 2026).
 * Ver `AutoservicioService` y la sección "Prueba gratis por autoservicio" de CLAUDE.md.
 */

/** Estados comerciales de `Tenant.estadoSuscripcion`. */
export const ESTADOS_SUSCRIPCION = ['TRIAL', 'ACTIVE', 'PAST_DUE', 'CANCELED'] as const;
export type EstadoSuscripcion = (typeof ESTADOS_SUSCRIPCION)[number];

/** Módulo que se habilita en la prueba gratis de autoservicio. */
export const MODULO_PRUEBA = 'combustible';

export const TRIAL_DIAS = 14;
/** Extensión automática, una sola vez, si al vencer no llegó a Activated. */
export const EXTENSION_DIAS = 7;
/** Cargas de combustible reales (no de ejemplo) para contar como Activated. */
export const CARGAS_PARA_ACTIVAR = 5;
/** Días antes del vencimiento en que llega el aviso interno de "no activados". */
export const AVISO_INTERNO_DIAS_ANTES = 2;

export const DESTINO_INTERNO_POR_DEFECTO = 'contacto@capasso.tech';
export const APP_URL = 'https://admin.vialto.uno';

const DIA_MS = 24 * 60 * 60 * 1000;

export function sumarDias(fecha: Date, dias: number): Date {
  return new Date(fecha.getTime() + dias * DIA_MS);
}

/** Días enteros (redondeando hacia arriba) que faltan para `hasta`. 0 si ya pasó. */
export function diasRestantes(hasta: Date | null | undefined, ahora = new Date()): number {
  if (!hasta) return 0;
  const ms = hasta.getTime() - ahora.getTime();
  return ms <= 0 ? 0 : Math.ceil(ms / DIA_MS);
}

/** Días enteros transcurridos desde `desde`. */
export function diasDesde(desde: Date, ahora = new Date()): number {
  return Math.floor((ahora.getTime() - desde.getTime()) / DIA_MS);
}

type TenantEstado = {
  estadoSuscripcion?: string | null;
  trialEndsAt?: Date | null;
};

/**
 * true = la empresa solo puede ver y exportar (no crear, editar ni borrar).
 * Prueba vencida o suscripción cancelada. PAST_DUE todavía no bloquea (lo define la fase 2 de cobro).
 */
export function estaEnSoloLectura(t: TenantEstado | null | undefined, ahora = new Date()): boolean {
  if (!t) return false;
  if (t.estadoSuscripcion === 'CANCELED') return true;
  if (t.estadoSuscripcion === 'TRIAL') {
    return !t.trialEndsAt || t.trialEndsAt.getTime() <= ahora.getTime();
  }
  return false;
}

/** Mails al usuario durante la prueba: clave → día (desde el alta) en que se manda. */
export const MAILS_PRUEBA = [
  { clave: 'dia1', dia: 1 },
  { clave: 'dia3', dia: 3 },
  { clave: 'dia10', dia: 10 },
] as const;
export type ClaveMailPrueba = (typeof MAILS_PRUEBA)[number]['clave'];

/**
 * Qué mail de la prueba corresponde mandar ahora (el más reciente que ya tocó y no se mandó).
 * Si el cron estuvo caído y se juntaron dos, manda solo el último: no tiene sentido
 * mandarle al usuario el del día 1 y el del día 3 juntos.
 */
export function mailPruebaPendiente(
  creadoAt: Date,
  enviados: readonly string[],
  ahora = new Date(),
): ClaveMailPrueba | null {
  const dias = diasDesde(creadoAt, ahora);
  const tocan = MAILS_PRUEBA.filter((m) => dias >= m.dia);
  const ultimo = tocan[tocan.length - 1];
  if (!ultimo || enviados.includes(ultimo.clave)) return null;
  return ultimo.clave;
}

/** UTMs y click ids que se guardan del primer contacto. */
export const CLAVES_UTM = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
  'fbclid',
  'gclid',
  'li_fat_id',
] as const;
export type OrigenUtm = Partial<Record<(typeof CLAVES_UTM)[number], string>>;

export function limpiarUtm(raw: unknown): OrigenUtm | null {
  if (!raw || typeof raw !== 'object') return null;
  const out: OrigenUtm = {};
  for (const k of CLAVES_UTM) {
    const v = (raw as Record<string, unknown>)[k];
    if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, 300);
  }
  return Object.keys(out).length ? out : null;
}
