import { createHash, timingSafeEqual } from 'crypto';
import { ymdAr } from '../../shared/util/fecha-ar.util';

/**
 * Contrato 1 del panel general de CapassoTech (`GET /api/admin/resumen`): el tracker interno muestra
 * el estado y los números de cada proyecto con esta misma forma. Solo conteos: nunca datos de
 * empresas, choferes ni usuarios.
 */
export type NivelEstado = 'ok' | 'aviso' | 'caido';

export interface Chequeo {
  id: string;
  nombre: string;
  nivel: NivelEstado;
  detalle?: string;
  latenciaMs?: number;
}

export interface Metrica {
  id: string;
  nombre: string;
  valor: number;
  unidad: string;
  grupo: 'uso' | 'negocio' | 'tecnico';
}

export interface ResumenPanel {
  contrato: '1';
  proyecto: { id: string; nombre: string };
  generadoEn: string;
  estado: { nivel: NivelEstado; detalle: string | null; chequeos: Chequeo[] };
  version: { commit: string | null; rama: string | null; desplegadoEn: string };
  metricas?: Metrica[];
  enlaces: { admin: string | null };
}

const PESO: Record<NivelEstado, number> = { ok: 0, aviso: 1, caido: 2 };

/** El nivel general es el peor de los chequeos. */
export function peorNivel(chequeos: Chequeo[]): NivelEstado {
  return chequeos.reduce<NivelEstado>((peor, c) => (PESO[c.nivel] > PESO[peor] ? c.nivel : peor), 'ok');
}

/**
 * Compara el `Authorization: Bearer <clave>` con la clave del panel sin filtrar por tiempo cuánto
 * coincide. Sin clave configurada (o con una de menos de 32 caracteres) no entra nadie.
 */
export function claveValida(header: string | undefined, esperada: string | undefined): boolean {
  if (!esperada || esperada.length < 32 || !header?.startsWith('Bearer ')) return false;
  const dada = header.slice('Bearer '.length).trim();
  const a = createHash('sha256').update(dada).digest();
  const b = createHash('sha256').update(esperada).digest();
  return timingSafeEqual(a, b);
}

/** Comienzo del mes en curso en Argentina (00:00 ART = 03:00 UTC), para comparar con `createdAt`. */
export function inicioDelMesAr(ahora = new Date()): Date {
  return new Date(`${ymdAr(ahora).slice(0, 7)}-01T03:00:00Z`);
}

/** Commit corto y rama del deploy: Render los pone solo en RENDER_GIT_COMMIT y RENDER_GIT_BRANCH. */
export function versionDelDeploy(env: NodeJS.ProcessEnv, arranque: Date): ResumenPanel['version'] {
  const commit = env.RENDER_GIT_COMMIT?.trim();
  return {
    commit: commit ? commit.slice(0, 7) : null,
    rama: env.RENDER_GIT_BRANCH?.trim() || null,
    desplegadoEn: arranque.toISOString(),
  };
}
