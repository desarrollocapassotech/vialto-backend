import {
  IsString,
  IsArray,
  IsBoolean,
  IsDateString,
  IsInt,
  IsNumber,
  IsOptional,
  ArrayMaxSize,
  ArrayMinSize,
  Min,
  Max,
  MaxLength,
  ValidateNested,
  IsIn,
} from 'class-validator';
import { Type } from 'class-transformer';

export class LiquidacionConceptoLineaDto {
  @IsString()
  conceptoLiquidacionId: string;

  @IsNumber()
  @Type(() => Number)
  @Min(0.01)
  monto: number;

  /** Informativo: `monto` ya viene calculado (unitario × cantidad). */
  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  @Min(0)
  cantidad?: number;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  @Min(0)
  montoUnitario?: number;

  /** favor = suma, contra = resta. Si falta, se usa el del concepto del catálogo. */
  @IsOptional()
  @IsIn(['favor', 'contra'])
  signo?: 'favor' | 'contra';

  /** IVA (%) de la línea. Si falta, se usa el del concepto del catálogo. */
  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  @Min(0)
  @Max(100)
  ivaPct?: number;

  @IsOptional()
  @IsString()
  @IsIn(['GENERAL', 'VIAJE_PUNTUAL', 'TODOS_LOS_VIAJES'])
  modoAplicacion?: string;

  @IsOptional()
  @IsString()
  viajeId?: string;

  /** Aclaración libre opcional (ej. "Faltante del viaje 10135713752"). */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  detalle?: string;
}

export class CreateLiquidacionDto {
  @IsString()
  transportistaId: string;

  @IsDateString()
  periodoDesde: string;

  @IsDateString()
  periodoHasta: string;

  /** IDs de los viajes a incluir en la liquidación */
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  viajeIds: string[];

  /**
   * Porcentaje de comisión a aplicar.
   * Si no se envía, se usa el comisionPct del Transportista;
   * si tampoco tiene, se usa comisionPctDefault de ArcaConfig o 0.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(100)
  comisionPct?: number;

  /**
   * Alícuota de IVA (%) a aplicar sobre flete/comisión/gastos admin.
   * Si no se envía, se usa ivaGastosAdmin de ArcaConfig o 21% por defecto.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(100)
  ivaPct?: number;

  /**
   * Líneas opcionales de conceptos configurables del tenant
   * (monto manual, una vez por liquidación).
   */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => LiquidacionConceptoLineaDto)
  conceptosLineas?: LiquidacionConceptoLineaDto[];

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  comprobanteUrl?: string;

  @IsOptional()
  @IsString()
  moneda?: string;

  /** Opción de proveedor seleccionada para el título del contrato comercial PDF */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  proveedorContrato?: string;

  /** N° de la factura que emitió el proveedor (liquidaciones sin ARCA). Se ve en Cuenta corriente. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  numeroComprobanteProveedor?: string;

  /**
   * true = el backend asigna el siguiente número interno (`INT-…`) como
   * `numeroComprobanteProveedor` e ignora el que venga. Con ARCA la liquidación queda manual
   * (no se emite Líquido Producto).
   */
  @IsOptional() @IsBoolean() numeroAutomatico?: boolean;

  /**
   * Liquidación manual (transportista monotributista en empresa con ARCA): factura del
   * transportista por separado para el Libro IVA — tipo AFIP (11=C…), punto de venta, número y
   * fecha, obligatorios. Con tipo + punto de venta + número se arma `numeroComprobanteProveedor`.
   */
  @IsOptional() @IsInt() @Type(() => Number) proveedorCbteTipo?: number;
  @IsOptional() @IsInt() @Type(() => Number) proveedorPtoVenta?: number;
  @IsOptional() @IsInt() @Type(() => Number) proveedorCbteNro?: number;
  /**
   * Fecha del comprobante del proveedor (`YYYY-MM-DD`). Obligatoria en toda liquidación sin
   * Líquido Producto (empresa sin ARCA o manual): es la fecha de la liquidación en Cuenta corriente.
   */
  @IsOptional() @IsDateString() proveedorCbteFecha?: string;

  /**
   * Observaciones de la liquidación: renglones sin importe que van en el PDF.
   * Se guardan sin espacios de más y sin renglones vacíos. No se envían a ARCA.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  observaciones?: string[];
}
