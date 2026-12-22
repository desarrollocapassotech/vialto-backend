import { Injectable, Logger } from '@nestjs/common';

/** Eventos del embudo que se mandan desde el backend (los confiables: no dependen del navegador). */
export type EventoPosthog =
  | 'prueba_creada'
  | 'prueba_activada'
  | 'prueba_extendida'
  | 'mail_prueba_enviado'
  | 'quiere_suscribirse';

export type CapturaPosthog = {
  evento: EventoPosthog;
  /** `userId` de Clerk: el mismo id con el que el front hace `identify`, así todo cae en la misma persona. */
  distinctId: string;
  /** Organización de Clerk (= tenant). Agrupa los eventos por empresa. */
  orgId: string;
  propiedades?: Record<string, unknown>;
};

/**
 * PostHog desde el backend (dic 2026), por la API HTTP de captura, sin librería (igual que
 * `MetaCapiService`). Sin `POSTHOG_KEY` no manda nada. Nunca rompe el flujo que lo llama.
 * `POSTHOG_HOST` por defecto https://us.i.posthog.com (usar el de la UE si el proyecto es de allá).
 *
 * Solo para empresas de la prueba de autoservicio: los clientes implementados no se miden.
 */
@Injectable()
export class PosthogService {
  private readonly logger = new Logger(PosthogService.name);

  private config(): { key: string; host: string } | null {
    const key = process.env.POSTHOG_KEY?.trim();
    if (!key) return null;
    const host = (process.env.POSTHOG_HOST?.trim() || 'https://us.i.posthog.com').replace(/\/+$/, '');
    return { key, host };
  }

  async capturar(c: CapturaPosthog): Promise<void> {
    await this.enviar(c.evento, c.distinctId, {
      producto: 'vialto',
      linea: 'combustible',
      origen_evento: 'backend',
      ...c.propiedades,
      $groups: { empresa: c.orgId },
    });
  }

  /** Datos de la empresa en PostHog (nombre, fecha de alta, campaña de origen). */
  async datosEmpresa(orgId: string, datos: Record<string, unknown>): Promise<void> {
    await this.enviar('$groupidentify', `empresa:${orgId}`, {
      $group_type: 'empresa',
      $group_key: orgId,
      $group_set: datos,
    });
  }

  private async enviar(evento: string, distinctId: string, properties: Record<string, unknown>): Promise<void> {
    const cfg = this.config();
    if (!cfg) {
      this.logger.debug(`PostHog sin configurar: no se manda ${evento}`);
      return;
    }
    try {
      const res = await fetch(`${cfg.host}/i/v0/e/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: cfg.key,
          event: evento,
          distinct_id: distinctId,
          properties,
          timestamp: new Date().toISOString(),
        }),
      });
      if (!res.ok) this.logger.error(`PostHog respondió ${res.status} para ${evento}: ${await res.text()}`);
    } catch (err) {
      this.logger.error(`PostHog falló para ${evento}: ${(err as Error).message}`);
    }
  }
}
