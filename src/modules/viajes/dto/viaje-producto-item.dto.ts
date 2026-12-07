import { IsNumber, IsOptional, IsString, Min } from 'class-validator';
import { Transform, Type } from 'class-transformer';

export class ViajeProductoItemDto {
  @IsOptional()
  @IsString()
  productoId?: string | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  cantidad?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  pesoKg?: number;

  @IsOptional()
  @Transform(({ value }) =>
    value === null || value === '' || value === undefined ? undefined : Number(value),
  )
  @IsNumber()
  @Min(0)
  pesoTn?: number | null;

  @IsOptional()
  @IsString()
  presentacionId?: string | null;
}
