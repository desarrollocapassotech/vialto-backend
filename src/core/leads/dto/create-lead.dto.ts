import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Transform } from 'class-transformer';

/** Lo que el interesado puede querer resolver (checkboxes de la landing). */
export const LEAD_NECESIDADES = {
  viajes: 'Gestión de viajes',
  facturacion: 'Facturación',
  liquidaciones: 'Liquidaciones',
  'cuenta-corriente': 'Cuenta corriente',
  combustible: 'Control de combustible',
  mantenimiento: 'Mantenimiento de flota',
  stock: 'Gestión de stock',
  'a-medida': 'Sistema a medida',
  otro: 'Otro',
} as const;

export type LeadNecesidad = keyof typeof LEAD_NECESIDADES;

export const LEAD_CONTACTO = { whatsapp: 'Mensaje de WhatsApp', llamada: 'Llamada' } as const;

/**
 * Suscripción paga de /combustible (dic 2026): el contacto se manda antes de ir a Mercado Pago
 * (`pendiente`) y otra vez al volver del pago (`pagado`). Sin el campo es un lead común de la home.
 */
export const LEAD_ESTADO_PAGO = ['pendiente', 'pagado'] as const;
export type LeadEstadoPago = (typeof LEAD_ESTADO_PAGO)[number];

const recortar = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/**
 * Dic 2026: el formulario de la home se simplificó a nombre + celular (mucha gente llegaba y no
 * lo mandaba). Empresa, forma de contacto, días y horarios y necesidades pasaron a opcionales;
 * el mail muestra solo lo que llega.
 */
export class CreateLeadDto {
  @IsOptional()
  @Transform(recortar)
  @IsString()
  @MinLength(2, { message: 'Completá el nombre de la empresa.' })
  @MaxLength(150)
  empresa?: string;

  @Transform(recortar)
  @IsString()
  @MinLength(2, { message: 'Completá tu nombre.' })
  @MaxLength(150)
  nombre!: string;

  @Transform(recortar)
  @IsString()
  @Matches(/^[+\d][\d\s()-]{5,30}$/, { message: 'Revisá el número de teléfono.' })
  telefono!: string;

  @IsOptional()
  @IsIn(Object.keys(LEAD_CONTACTO), { message: 'Elegí cómo preferís que te contactemos.' })
  contactoPreferido?: keyof typeof LEAD_CONTACTO;

  @IsOptional()
  @Transform(recortar)
  @IsString()
  @MaxLength(500)
  disponibilidad?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(Object.keys(LEAD_NECESIDADES).length)
  @IsIn(Object.keys(LEAD_NECESIDADES), { each: true, message: 'Opción no válida.' })
  necesidades?: LeadNecesidad[];

  @IsOptional()
  @Transform(recortar)
  @IsString()
  @MaxLength(300)
  otroDetalle?: string;

  @IsOptional()
  @Transform(recortar)
  @IsString()
  @MaxLength(2000)
  comentarios?: string;

  /** De dónde llegó (utm_source/utm_campaign, ej. reel de Instagram). */
  @IsOptional()
  @IsString()
  @MaxLength(300)
  origen?: string;

  @IsOptional()
  @IsIn(LEAD_ESTADO_PAGO)
  estadoPago?: LeadEstadoPago;

  /** `preapproval_id` que devuelve Mercado Pago al volver del pago. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  suscripcionId?: string;

  /** Trampa para bots: campo oculto en la landing. Si viene con algo, se descarta en silencio. */
  @IsOptional()
  @IsString()
  @MaxLength(300)
  sitio?: string;
}
