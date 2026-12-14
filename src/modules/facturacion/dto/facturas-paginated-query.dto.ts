import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

function firstQueryString(val: unknown): string | undefined {
  if (val == null) return undefined;
  const s = Array.isArray(val) ? val[0] : val;
  if (typeof s !== 'string') return undefined;
  const t = s.trim();
  return t.length > 0 ? t : undefined;
}

/** Columnas de la grilla de Facturas que se pueden ordenar (espejo del front). */
export const FACTURAS_SORT_FIELDS = [
  'numero',
  'cliente',
  'emision',
  'vencimiento',
  'estado',
  'importe',
] as const;
export type FacturasSortField = (typeof FACTURAS_SORT_FIELDS)[number];

/** Query GET /facturacion/facturas/paginated */
export class FacturasPaginatedQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  pageSize?: number = 10;

  @IsOptional()
  @Transform(({ value }) => firstQueryString(value))
  @IsString()
  @MaxLength(120)
  numero?: string;

  /** Buscador general de la grilla: número, cliente o viaje (número / ID propio). */
  @IsOptional()
  @Transform(({ value }) => firstQueryString(value))
  @IsString()
  @MaxLength(200)
  q?: string;

  /** Siempre "cliente" — el pago a transportistas externos se gestiona en Liquidaciones, no como Factura. */
  @IsOptional()
  @Transform(({ value }) => firstQueryString(value))
  @IsIn(['cliente'])
  tipo?: 'cliente';

  @IsOptional()
  @Transform(({ value }) => firstQueryString(value))
  @IsString()
  clienteId?: string;

  @IsOptional()
  @Transform(({ value }) => firstQueryString(value))
  @IsString()
  viajeId?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  emisionDesde?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  emisionHasta?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  vencimientoDesde?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  vencimientoHasta?: string;

  /** Estado de lectura: borrador | esperando_afip | facturado | cobrado | error_afip | anulado | vencida */
  @IsOptional()
  @Transform(({ value }) => firstQueryString(value))
  @IsIn([
    'borrador',
    'esperando_afip',
    'facturado',
    'cobrado',
    'error_afip',
    'anulado',
    'vencida',
  ])
  estado?:
    | 'borrador'
    | 'esperando_afip'
    | 'facturado'
    | 'cobrado'
    | 'error_afip'
    | 'anulado'
    | 'vencida';

  /** Filtro rápido por eje de cobro, combinable con `estado`. */
  @IsOptional()
  @Transform(({ value }) => firstQueryString(value))
  @IsIn(['sin_cobrar', 'vencida'])
  cobro?: 'sin_cobrar' | 'vencida';

  /** Orden por columna de la grilla (click en el título). Sin valor: emisión, más nueva primero. */
  @IsOptional()
  @Transform(({ value }) => firstQueryString(value))
  @IsIn([...FACTURAS_SORT_FIELDS])
  sortBy?: FacturasSortField;

  @IsOptional()
  @Transform(({ value }) => firstQueryString(value))
  @IsIn(['asc', 'desc'])
  sortDir?: 'asc' | 'desc';
}
