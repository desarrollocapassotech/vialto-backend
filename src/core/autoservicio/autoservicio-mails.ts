import { APP_URL, type OrigenUtm } from './autoservicio.constants';

/**
 * Mails de la prueba gratis. Los del usuario son a propósito muy cortos y con UN solo
 * link que lleva a la acción pendiente: el lead es gente ocupada que no prioriza esto.
 */

export const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export type MailArmado = { subject: string; html: string; text: string };

/** Paso pendiente del onboarding → link directo a esa pantalla. */
export type PasoPendiente = 'camion' | 'carga' | 'reporte';

export function linkPaso(paso: PasoPendiente): string {
  if (paso === 'camion') return `${APP_URL}/#/vehiculos/nuevo?volver=combustible`;
  if (paso === 'carga') return `${APP_URL}/#/combustible?nuevaCarga=1`;
  return `${APP_URL}/#/combustible`;
}

const textoBoton: Record<PasoPendiente, string> = {
  camion: 'Cargar mi primer camión',
  carga: 'Cargar una carga de combustible',
  reporte: 'Ver el consumo de mis camiones',
};

function mailUsuario(nombre: string | null, parrafo: string, paso: PasoPendiente, subject: string): MailArmado {
  const hola = nombre ? `Hola ${esc(nombre)},` : 'Hola,';
  const link = linkPaso(paso);
  const boton = textoBoton[paso];
  return {
    subject,
    html: `
      <div style="font-family:Arial,sans-serif;color:#1A1A1A;max-width:480px;font-size:15px;line-height:1.5">
        <p style="margin:0 0 12px">${hola}</p>
        <p style="margin:0 0 20px">${parrafo}</p>
        <a href="${link}" style="display:inline-block;background:#E8470A;color:#fff;text-decoration:none;padding:12px 20px;font-weight:bold">${boton}</a>
        <p style="margin:24px 0 0;color:#4A4A4A;font-size:13px">Vialto</p>
      </div>`,
    text: `${nombre ? `Hola ${nombre},` : 'Hola,'}\n\n${parrafo.replace(/<[^>]+>/g, '')}\n\n${boton}: ${link}\n\nVialto`,
  };
}

const pasoTexto: Record<PasoPendiente, string> = {
  camion: 'Te falta cargar tu primer camión. Es un minuto.',
  carga: 'Ya tenés camión. Cargá una carga de combustible y mirá cuánto consume.',
  reporte: 'Ya tenés cargas. Mirá el consumo por camión en el reporte.',
};

export function mailDia1(nombre: string | null, paso: PasoPendiente): MailArmado {
  return mailUsuario(nombre, pasoTexto[paso], paso, 'Tu prueba de Vialto: un paso y listo');
}

export function mailDia3(nombre: string | null, paso: PasoPendiente): MailArmado {
  const parrafo =
    paso === 'reporte'
      ? 'Con cada carga que sumás, el reporte de consumo por camión se vuelve más preciso.'
      : `${pasoTexto[paso]} Así ves el consumo de cada camión.`;
  return mailUsuario(nombre, parrafo, paso, 'Mirá el consumo de tus camiones');
}

export function mailDia10(nombre: string | null, paso: PasoPendiente, dias: number): MailArmado {
  const quedan = dias === 1 ? 'Te queda 1 día' : `Te quedan ${dias} días`;
  return mailUsuario(nombre, `${quedan} de prueba gratis. ${pasoTexto[paso]}`, paso, `${quedan} de prueba gratis`);
}

export function mailExtension(nombre: string | null, paso: PasoPendiente): MailArmado {
  return mailUsuario(
    nombre,
    `Te sumamos 7 días más de prueba gratis. ${pasoTexto[paso]}`,
    paso,
    'Te sumamos 7 días más de prueba',
  );
}

// ── Avisos internos (a contacto@capasso.tech) ───────────────────────────────

type DatosContacto = {
  empresa: string;
  nombre: string | null;
  email: string | null;
  celular: string | null;
  utm: OrigenUtm | null;
};

function filaCelular(cel: string | null): string {
  if (!cel) return '—';
  const digitos = cel.replace(/[^\d+]/g, '');
  const wa = digitos.replace(/^\+/, '');
  return `<a href="tel:${esc(digitos)}">${esc(cel)}</a> · <a href="https://wa.me/${esc(wa)}">Abrir WhatsApp</a>`;
}

export function textoCampania(utm: OrigenUtm | null): string {
  if (!utm) return 'Sin UTM (directo u orgánico)';
  const partes = [utm.utm_source, utm.utm_medium, utm.utm_campaign, utm.utm_content].filter(Boolean);
  return partes.length ? partes.join(' / ') : 'Sin UTM (directo u orgánico)';
}

function tablaInterna(titulo: string, filas: [string, string][], pie?: string): string {
  return `
    <div style="font-family:Arial,sans-serif;color:#1A1A1A;max-width:560px">
      <h2 style="margin:0 0 12px;color:#E8470A">${titulo}</h2>
      <table style="border-collapse:collapse;width:100%;font-size:14px">
        ${filas
          .map(
            ([k, v]) => `
          <tr>
            <td style="padding:8px 12px 8px 0;border-bottom:1px solid #eee;color:#4A4A4A;vertical-align:top;white-space:nowrap">${k}</td>
            <td style="padding:8px 0;border-bottom:1px solid #eee;vertical-align:top">${v}</td>
          </tr>`,
          )
          .join('')}
      </table>
      ${pie ? `<p style="font-size:13px;color:#4A4A4A">${pie}</p>` : ''}
    </div>`;
}

export function mailInternoRegistro(d: DatosContacto & { trialEndsAt: Date }): MailArmado {
  const filas: [string, string][] = [
    ['Empresa', esc(d.empresa)],
    ['Nombre', d.nombre ? esc(d.nombre) : '—'],
    ['Celular', filaCelular(d.celular)],
    ['Email', d.email ? esc(d.email) : '—'],
    ['Campaña', esc(textoCampania(d.utm))],
    ['Prueba hasta', esc(fechaAr(d.trialEndsAt))],
  ];
  return {
    subject: `Nueva prueba de Combustible: ${d.empresa}${d.nombre ? ` (${d.nombre})` : ''}`,
    html: tablaInterna('Nueva prueba gratis de Combustible', filas),
    text: filas.map(([k, v]) => `${k}: ${v.replace(/<[^>]+>/g, '')}`).join('\n'),
  };
}

export function mailInternoActivado(d: DatosContacto & { cargas: number }): MailArmado {
  const filas: [string, string][] = [
    ['Empresa', esc(d.empresa)],
    ['Nombre', d.nombre ? esc(d.nombre) : '—'],
    ['Celular', filaCelular(d.celular)],
    ['Email', d.email ? esc(d.email) : '—'],
    ['Cargas reales', String(d.cargas)],
    ['Campaña', esc(textoCampania(d.utm))],
  ];
  return {
    subject: `Se activó en la prueba: ${d.empresa}`,
    html: tablaInterna(
      'Una prueba se activó (5 cargas reales)',
      filas,
      'Es el momento de escribirle: ya usó el producto.',
    ),
    text: filas.map(([k, v]) => `${k}: ${v.replace(/<[^>]+>/g, '')}`).join('\n'),
  };
}

export function mailInternoPorVencer(
  tenants: (DatosContacto & { trialEndsAt: Date; cargas: number; extendido: boolean })[],
): MailArmado {
  const bloques = tenants
    .map((t) =>
      tablaInterna(esc(t.empresa), [
        ['Nombre', t.nombre ? esc(t.nombre) : '—'],
        ['Celular', filaCelular(t.celular)],
        ['Email', t.email ? esc(t.email) : '—'],
        ['Cargas reales', String(t.cargas)],
        ['Vence', esc(fechaAr(t.trialEndsAt)) + (t.extendido ? ' (ya extendida)' : '')],
        ['Campaña', esc(textoCampania(t.utm))],
      ]),
    )
    .join('<br>');
  return {
    subject:
      tenants.length === 1
        ? `Prueba por vencer sin activar: ${tenants[0].empresa}`
        : `${tenants.length} pruebas por vencer sin activar`,
    html: `<p style="font-family:Arial,sans-serif">Estas pruebas vencen en los próximos días y todavía no llegaron a 5 cargas reales. Si no se activan, al vencer se les suman 7 días una sola vez.</p>${bloques}`,
    text: tenants
      .map((t) => `${t.empresa} · ${t.nombre ?? '—'} · ${t.celular ?? '—'} · ${t.cargas} cargas · vence ${fechaAr(t.trialEndsAt)}`)
      .join('\n'),
  };
}

export function mailInternoQuiereSuscribirse(d: DatosContacto & { estado: string }): MailArmado {
  const filas: [string, string][] = [
    ['Empresa', esc(d.empresa)],
    ['Nombre', d.nombre ? esc(d.nombre) : '—'],
    ['Celular', filaCelular(d.celular)],
    ['Email', d.email ? esc(d.email) : '—'],
    ['Estado', esc(d.estado)],
  ];
  return {
    subject: `Quiere suscribirse a Combustible: ${d.empresa}`,
    html: tablaInterna('Quiere suscribirse', filas, 'Tocó "Quiero suscribirme" en la app. El cobro automático llega en la fase 2.'),
    text: filas.map(([k, v]) => `${k}: ${v.replace(/<[^>]+>/g, '')}`).join('\n'),
  };
}

export function fechaAr(d: Date): string {
  return d.toLocaleString('es-AR', {
    timeZone: 'America/Argentina/Buenos_Aires',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
