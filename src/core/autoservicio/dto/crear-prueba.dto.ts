import { Transform } from 'class-transformer';
import { IsObject, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

const recortar = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Alta de la prueba gratis: solo lo imprescindible (el lead no tiene tiempo). */
export class CrearPruebaDto {
  @Transform(recortar)
  @IsString()
  @MinLength(2, { message: 'Completá el nombre de tu empresa.' })
  @MaxLength(150)
  empresa!: string;

  @Transform(recortar)
  @IsString()
  @Matches(/^[+\d][\d\s()-]{7,30}$/, { message: 'Revisá el número de celular.' })
  celular!: string;

  /** UTMs y click ids del primer contacto (ver `CLAVES_UTM`). Se limpian en el service. */
  @IsOptional()
  @IsObject()
  utm?: Record<string, unknown>;

  /** event_id del evento StartTrial del pixel del navegador, para deduplicar con la Conversions API. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  eventId?: string;

  /** Cookies _fbp / _fbc de Meta (mejoran el match de la Conversions API). */
  @IsOptional()
  @IsString()
  @MaxLength(300)
  fbp?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  fbc?: string;

  /** URL desde donde se hizo el alta (event_source_url de la Conversions API). */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  url?: string;
}
