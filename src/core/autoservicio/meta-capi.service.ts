import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';

export type MetaEvento = {
  nombre: 'StartTrial' | 'Lead' | 'Activated' | 'Purchase';
  eventId: string;
  email?: string | null;
  celular?: string | null;
  externalId?: string | null;
  fbp?: string | null;
  fbc?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  url?: string | null;
  customData?: Record<string, unknown>;
};

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

/** Celular a formato E.164 sin '+' (lo que pide Meta). Asume Argentina si viene sin código de país. */
export function normalizarCelularMeta(cel: string): string {
  let d = cel.replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = d.slice(1);
  if (!d.startsWith('54')) d = `54${d}`;
  return d;
}

/**
 * Conversions API de Meta (eventos desde el backend). Sin `META_PIXEL_ID` y
 * `META_CAPI_TOKEN` no manda nada (solo loguea). Nunca rompe el flujo que lo llama.
 * `META_TEST_EVENT_CODE` (opcional) manda los eventos a "Probar eventos" del Events Manager.
 */
@Injectable()
export class MetaCapiService {
  private readonly logger = new Logger(MetaCapiService.name);

  async enviar(e: MetaEvento): Promise<void> {
    const pixelId = process.env.META_PIXEL_ID;
    const token = process.env.META_CAPI_TOKEN;
    if (!pixelId || !token) {
      this.logger.log(`Conversions API sin configurar: no se manda ${e.nombre} (${e.eventId})`);
      return;
    }

    const userData: Record<string, unknown> = {};
    if (e.email) userData.em = [sha256(e.email.trim().toLowerCase())];
    if (e.celular) userData.ph = [sha256(normalizarCelularMeta(e.celular))];
    if (e.externalId) userData.external_id = [sha256(e.externalId)];
    if (e.fbp) userData.fbp = e.fbp;
    if (e.fbc) userData.fbc = e.fbc;
    if (e.ip) userData.client_ip_address = e.ip;
    if (e.userAgent) userData.client_user_agent = e.userAgent;

    const body: Record<string, unknown> = {
      data: [
        {
          event_name: e.nombre,
          event_time: Math.floor(Date.now() / 1000),
          event_id: e.eventId,
          action_source: 'website',
          ...(e.url ? { event_source_url: e.url } : {}),
          user_data: userData,
          ...(e.customData ? { custom_data: e.customData } : {}),
        },
      ],
      ...(process.env.META_TEST_EVENT_CODE ? { test_event_code: process.env.META_TEST_EVENT_CODE } : {}),
    };

    try {
      const res = await fetch(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(token)}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      );
      if (!res.ok) {
        this.logger.error(`Conversions API respondió ${res.status} para ${e.nombre}: ${await res.text()}`);
      }
    } catch (err) {
      this.logger.error(`Conversions API falló para ${e.nombre}: ${(err as Error).message}`);
    }
  }
}
