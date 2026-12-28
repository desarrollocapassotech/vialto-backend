import { Injectable, BadRequestException } from "@nestjs/common";
import { PrismaService } from "../../../shared/prisma/prisma.service";
import { StockService } from "../../stock/stock.service";
import { validarIdFiscal } from "../../../shared/util/validar-id-fiscal";
import { cuitDigitoVerificadorValido } from "../../../shared/util/cuit";
import {
  PROVEEDOR_TIPOS_FLETE,
  tenantTieneLiquidoProductoArca,
} from "../../../shared/util/proveedor-tipo";
import type {
  ColumnConfig,
  ParsedRow,
  RowError,
  ValidatedRow,
} from "../types/import.types";

export interface ValidationResult {
  valid: ValidatedRow[];
  errors: RowError[];
  /** Filas válidas con algún campo `warnIfEmpty` vacío (ver import.types.ts). */
  advertencias: { fila: number; campos: string[] }[];
  created: {
    clientes: string[];
    transportistas: string[];
    choferes: string[];
    productos: string[];
  };
}

@Injectable()
export class ValidatorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stockService: StockService,
  ) {}

  async validate(
    rows: ParsedRow[],
    columns: ColumnConfig[],
    tenantId: string,
    modulo: string,
    readOnly = false,
  ): Promise<ValidationResult> {
    if (rows.length > 0) {
      const excelFields = Object.keys(rows[0]);
      const missingCols = columns.filter(
        (col) => col.required && !excelFields.includes(col.field),
      );
      if (missingCols.length > 0) {
        throw new BadRequestException(
          `Faltan columnas obligatorias en el archivo: ${missingCols.map((c) => c.excelHeader).join(", ")}`,
        );
      }
    }

    // Pre-cargar lookups para evitar N queries por fila
    const { caches, ambiguous, created } = await this.buildLookupCaches(
      rows,
      columns,
      tenantId,
      readOnly,
      modulo,
    );

    const valid: ValidatedRow[] = [];
    const errors: RowError[] = [];
    const advertencias: { fila: number; campos: string[] }[] = [];

    for (const row of rows) {
      const rowErrors: RowError[] = [];
      const rowWarnings: string[] = [];
      const validated: ValidatedRow = {
        _rowNum: row._rowNum,
        _unmappedText: row._unmappedText ?? null,
      };

      for (const col of columns) {
        const raw = row[col.field];
        const result = this.coerce(raw, col, caches, row._rowNum, ambiguous, modulo);

        if (result.error) {
          rowErrors.push(result.error);
        } else {
          validated[col.field] = result.value;
          if (result.warning) rowWarnings.push(col.excelHeader);
        }
      }

      if (rowErrors.length > 0) {
        errors.push(...rowErrors);
      } else {
        valid.push(validated);
        if (rowWarnings.length > 0) {
          advertencias.push({ fila: row._rowNum, campos: rowWarnings });
        }
      }
    }

    // Validaciones de negocio cruzadas (post-parseo)
    const ctgRowsMap = new Map<string, { ctgRaw: string; rows: number[] }>();
    // Si el tenant tiene "ID Sistema" deshabilitado, "ID Propio 1" pasa a ser
    // el único identificador visible del viaje y se vuelve obligatorio en
    // todos lados donde se carga (alta, edición e import) — ver
    // `assertIdPropio1SiSistemaDeshabilitado` en `viajes.service.ts`.
    let idSistemaHabilitado = true;
    let labelIdPropio1 = "ID propio";

    if (modulo === "viajes") {
      const tenantIdentificadores = await this.prisma.tenant.findUnique({
        where: { clerkOrgId: tenantId },
        select: {
          idSistemaHabilitado: true,
          labelIdentificacionPersonalizadaViajes: true,
        },
      });
      idSistemaHabilitado = tenantIdentificadores?.idSistemaHabilitado ?? true;
      labelIdPropio1 =
        tenantIdentificadores?.labelIdentificacionPersonalizadaViajes?.trim() ||
        "ID propio";

      // 1. Agrupar CTGs para detección intra-archivo
      for (const row of valid) {
        const ctgRaw = (row.numeroIdentificacionPersonalizado as string | null)
          ?.toString()
          .trim();
        if (ctgRaw) {
          const key = ctgRaw.toLowerCase();
          if (!ctgRowsMap.has(key)) {
            ctgRowsMap.set(key, { ctgRaw, rows: [] });
          }
          ctgRowsMap.get(key)!.rows.push(row._rowNum);
        }
      }
    }

    const idFiscalHeader =
      columns.find((c) => c.field === "idFiscal")?.excelHeader ?? "CUIT";

    const validFinal: ValidatedRow[] = [];
    for (const row of valid) {
      const rowErrors: RowError[] = [];

      if (modulo === "clientes" || modulo === "transportistas") {
        // Mismo chequeo que el alta manual (validarIdFiscal del frontend): formato
        // + dígito verificador del CUIT, en el preview y no recién al confirmar.
        // Sin consultar ARCA a propósito (cuota del padrón, ver core/padron).
        const error = this.errorIdFiscal(row.pais, row.idFiscal);
        if (error) {
          rowErrors.push({
            fila: row._rowNum,
            campo: idFiscalHeader,
            error,
            valor: row.idFiscal,
          });
        }
      } else if (modulo === "vehiculos") {
        const partes = (row.patente as string | null)?.toString().trim().split("/").filter((p) => p !== "") || [];
        const tipoFila = String(row.tipo ?? "").trim();
        if (partes.length < 2 && !tipoFila) {
          rowErrors.push({
            fila: row._rowNum,
            campo: "Tipo",
            error: "El tipo de vehículo es obligatorio.",
            valor: row.tipo,
          });
        }
      } else if (modulo === "viajes") {
        // Validar unicidad de CTG (ID Personalizado)
        const ctgRaw = (row.numeroIdentificacionPersonalizado as string | null)
          ?.toString()
          .trim();
        if (ctgRaw) {
          const key = ctgRaw.toLowerCase();
          const intraInfo = ctgRowsMap.get(key);
          if (intraInfo && intraInfo.rows.length > 1) {
            const filasDuplicadas = intraInfo.rows.join(", ");
            rowErrors.push({
              fila: row._rowNum,
              campo: labelIdPropio1,
              error: `${labelIdPropio1} '${ctgRaw}' está duplicado en el archivo de importación (filas ${filasDuplicadas}).`,
              valor: ctgRaw,
            });
          }
          // Si el ID ya existe en el sistema NO es un error: la fila actualiza
          // ese viaje (ViajesProcessor.resolverFilasExistentes matchea primero
          // por este ID) y el preview la muestra como "Actualiza"/"Sin cambios".
        } else if (!idSistemaHabilitado) {
          rowErrors.push({
            fila: row._rowNum,
            campo: labelIdPropio1,
            error: `${labelIdPropio1} es obligatorio: tu empresa tiene deshabilitado el ID Sistema, así que todo viaje necesita este identificador cargado.`,
            valor: null,
          });
        }

        const fechaCarga = row.fechaCarga ? new Date(row.fechaCarga as any) : null;
        const fechaDescarga = row.fechaDescarga ? new Date(row.fechaDescarga as any) : null;
        
        if (!fechaCarga) {
          rowErrors.push({
            fila: row._rowNum,
            campo: "Fecha de carga",
            error: "La fecha de carga es requerida.",
            valor: null,
          });
        }

        if (fechaCarga && !isNaN(fechaCarga.getTime()) && fechaDescarga && !isNaN(fechaDescarga.getTime())) {
          if (fechaDescarga < fechaCarga) {
            rowErrors.push({
              fila: row._rowNum,
              campo: "Fecha de descarga",
              error: "La fecha de descarga no puede ser anterior a la de carga.",
              valor: row.fechaDescarga,
            });
          }
        }

        const transportistaId = row.transportistaId as string | null;
        const transportistaEfectivoId = row.transportistaEfectivoId as string | null;
        
        if (transportistaId && transportistaEfectivoId && transportistaId === transportistaEfectivoId) {
          rowErrors.push({
            fila: row._rowNum,
            campo: "Transportista efectivo (subcontratación)",
            error: "El transportista efectivo no puede ser el mismo que el transportista principal.",
            valor: transportistaEfectivoId,
          });
        }

        const tipoFlota = (row.tipoFlota as string | null)?.toString().toUpperCase().trim();
        let precioFlete: number | null = null;
        const cantTransp = row.cantidadTransportista != null ? Number(row.cantidadTransportista) : null;
        const precioUnitTransp = row.precioUnitarioTransportista != null ? Number(row.precioUnitarioTransportista) : null;
        if (cantTransp != null && precioUnitTransp != null) {
          precioFlete = Math.round(cantTransp * precioUnitTransp * 100) / 100;
        } else if (row.precioTransportistaExterno != null) {
          precioFlete = Number(row.precioTransportistaExterno);
        }

        if (tipoFlota === "TERCERO") {
          if (!transportistaId) {
            rowErrors.push({
              fila: row._rowNum,
              campo: "Transporte",
              error: "Flota TERCERO sin transportista: completá la columna TRANSPORTE.",
              valor: null,
            });
          }
          if (precioFlete == null) {
            rowErrors.push({
              fila: row._rowNum,
              campo: "Valor fletero",
              error: "Flota TERCERO sin VALOR FLETERO: se perdería el costo del flete.",
              valor: null,
            });
          }
        }
        if (tipoFlota === "PROPIA" && transportistaId) {
          rowErrors.push({
            fila: row._rowNum,
            campo: "Transporte",
            error: "Flota PROPIA con transporte / porteador asignado: datos incoherentes.",
            valor: transportistaId,
          });
        }
      }

      if (rowErrors.length > 0) {
        errors.push(...rowErrors);
      } else {
        validFinal.push(row);
      }
    }

    return {
      valid: validFinal,
      errors,
      advertencias,
      created: {
        clientes: created["clientes"] ?? [],
        transportistas: created["transportistas"] ?? [],
        choferes: created["choferes"] ?? [],
        productos: created["productos"] ?? [],
      },
    };
  }

  /** Error de formato / dígito verificador del ID fiscal según el país, o null si es válido o vacío. */
  private errorIdFiscal(pais: unknown, idFiscal: unknown): string | null {
    const paisStr = pais == null ? "" : String(pais).trim();
    const idStr = idFiscal == null ? "" : String(idFiscal).trim();
    if (!paisStr || !idStr) return null;
    try {
      validarIdFiscal(paisStr, idStr);
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    if (paisStr === "AR" && !cuitDigitoVerificadorValido(idStr)) {
      return "El CUIT/CUIL no es válido: revisá los números (el dígito verificador no coincide).";
    }
    return null;
  }

  /**
   * Campos candidatos para un lookup, en orden de prioridad. `lookupFields`
   * (plural) permite matchear contra más de un campo con el mismo valor
   * tipeado (ej. nombre o CUIT) — así un typo en uno no bloquea la fila si
   * el otro campo sí matchea, sin depender de un ID inventado que obligue a
   * saltar entre hojas. Retrocompatible: si solo viene `lookupField`
   * (singular), se usa como único campo.
   */
  private lookupFieldsOf(col: ColumnConfig): string[] {
    if (col.lookupFields?.length) return col.lookupFields;
    return [col.lookupField ?? "nombre"];
  }

  /**
   * Clave de comparación de un lookup: sin acentos, minúsculas y espacios
   * colapsados — "Maíz", "MAIZ" y " maiz " son el mismo producto/cliente.
   */
  private claveLookup(valor: unknown): string {
    return String(valor)
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ");
  }

  /** Prueba un valor contra cada campo candidato (nombre, después CUIT, etc.) en orden. */
  private lookupOne(
    valor: string,
    model: string,
    fields: string[],
    caches: LookupCaches,
  ): string | null {
    const lower = this.claveLookup(valor);
    const digitsOnly = valor.replace(/[^\d]/g, "");
    for (const field of fields) {
      const cache = caches[`${model}:${field}`] ?? {};
      const id = cache[lower] ?? (digitsOnly ? cache[digitsOnly] : undefined);
      if (id) return id;
    }
    return null;
  }

  private cacheModelForColumn(model: string, col: ColumnConfig, modulo: string): string {
    return modulo === "viajes" && model === "transportistas" && col.field === "transportistaEfectivoId"
      ? "transportistas_efectivos"
      : model;
  }

  private resolveLookupModel(col: ColumnConfig): string {
    if (col.lookupModel) return col.lookupModel;
    const fieldLower = col.field.toLowerCase();
    if (fieldLower.includes("chofer")) return "choferes";
    if (fieldLower.includes("transportista") || fieldLower.includes("transporte")) return "transportistas";
    if (fieldLower.includes("vehiculo")) return "vehiculos";
    if (fieldLower.includes("producto")) return "productos";
    return "clientes";
  }

  private coerce(
    raw: unknown,
    col: ColumnConfig,
    caches: LookupCaches,
    rowNum: number,
    ambiguous: Record<string, string[]> = {},
    modulo = "",
  ): { value?: ValidatedRow[string]; error?: RowError; warning?: boolean } {
    if (col.valorFijo != null) {
      return this.coerce(col.valorFijo, { ...col, valorFijo: undefined }, caches, rowNum, ambiguous, modulo);
    }
    const isEmpty = raw == null || String(raw).trim() === "";

    if (isEmpty) {
      if (col.required) {
        return {
          error: {
            fila: rowNum,
            campo: col.excelHeader,
            error: `Campo obligatorio vacío`,
          },
        };
      }
      if (col.defaultValue != null) {
        // Recursamos con el default como si fuera el valor crudo de la celda,
        // así pasa por la misma coerción/validación de tipo que un valor real.
        return this.coerce(col.defaultValue, { ...col, defaultValue: undefined }, caches, rowNum, ambiguous, modulo);
      }
      if (col.warnIfEmpty) {
        return { value: null, warning: true };
      }
      return { value: null };
    }

    const str = String(raw).trim();

    // Cliente.pais / Transportista.pais son campos "string" a nivel Prisma
    // (por eso el catálogo los infiere como type='string'), pero el resto
    // del sistema los trata como un código de 2 letras (AR/UY/PY/CL/BR): el
    // alta manual (PaisUbicacionSelect) solo permite elegir uno de esos
    // códigos, y validarIdFiscal/idFiscalPorPais/condicionTributariaPorPais
    // switchean sobre ese código exacto. Sin esto, un Excel con "Argentina"
    // en la columna País se guardaba tal cual — un cliente con pais
    // inconsistente entre alta manual e importado (bug real reportado: la
    // grilla mostraba "Argentina" para unos y "AR" para otros), y de paso
    // ninguna validación de formato de CUIT corría para esa fila (matchea
    // por switch exacto contra "AR", no contra "Argentina"). Se normaliza
    // acá, por nombre de campo, para que también corrija templates viejos
    // ya guardados con type='string' en vez de requerir una migración.
    if (col.field === "pais") {
      const codigo = this.normalizarPais(str);
      if (!codigo) {
        if (col.required) {
          return {
            error: {
              fila: rowNum,
              campo: col.excelHeader,
              error: `País no reconocido: "${str}". Usá Argentina, Uruguay, Paraguay, Chile o Brasil (o su código AR/UY/PY/CL/BR).`,
              valor: raw,
            },
          };
        }
        // Mismo criterio que un valor numérico inválido en un campo opcional:
        // no bloquea la fila, se deja vacío y se avisa (warnIfEmpty).
        return { value: null, warning: true };
      }
      return { value: codigo };
    }

    switch (col.type) {
      case "string":
        return { value: str };

      case "number": {
        const n = parseFloat(str.replace(",", "."));
        if (isNaN(n)) {
          if (col.required) {
            return {
              error: {
                fila: rowNum,
                campo: col.excelHeader,
                error: `Valor numérico inválido`,
                valor: raw,
              },
            };
          }
          // Campo opcional (ej. "Cond. IVA" con un texto en vez del código
          // AFIP): un valor no numérico no bloquea toda la fila — se deja
          // vacío y se avisa, mismo criterio que un warnIfEmpty vacío.
          return { value: null, warning: true };
        }
        return { value: n };
      }

      case "boolean": {
        const lower = str.toLowerCase();
        if (["si", "sí", "yes", "1", "true", "verdadero"].includes(lower))
          return { value: 1 };
        if (["no", "0", "false", "falso"].includes(lower)) return { value: 0 };
        return {
          error: {
            fila: rowNum,
            campo: col.excelHeader,
            error: `Valor booleano inválido`,
            valor: raw,
          },
        };
      }

      case "date": {
        const date = this.parseDate(raw, col.format);
        if (!date) {
          return {
            error: {
              fila: rowNum,
              campo: col.excelHeader,
              error: `Formato de fecha inválido (esperado: ${col.format ?? "DD/MM/YYYY"})`,
              valor: raw,
            },
          };
        }
        return { value: date };
      }

      case "lookup": {
        const model = this.resolveLookupModel(col);
        const cacheModel = this.cacheModelForColumn(model, col, modulo);

        // ──────────────────────────────────────────────────────────
        // EXCEPCIÓN PARA CIUDADES: Dejamos pasar el texto crudo
        // sin validar contra la base de datos ni bloquear la fila.
        // ──────────────────────────────────────────────────────────
        if ((model as string) === "ciudades") {
          return { value: str };
        }

        const fields = this.lookupFieldsOf(col);

        // multiple: la celda trae varios valores separados (ej. patente de
        // tractor + semirremolido "NPY239/KGA38") — se busca cada uno por
        // separado y el resultado es un array de ids, no uno solo.
        if (col.multiple) {
          const separador = col.separador ?? "/";
          const partes = str
            .split(separador)
            .map((p) => p.trim())
            .filter((p) => p !== "");
          const ids: string[] = [];
          const noEncontrados: { valor: string; posicion: number }[] = [];
          partes.forEach((parte, posicion) => {
            const id = this.lookupOne(parte, cacheModel, fields, caches);
            if (id) ids.push(id);
            else noEncontrados.push({ valor: parte, posicion });
          });
          if (noEncontrados.length > 0) {
            return {
              error: {
                fila: rowNum,
                campo: col.excelHeader,
                error: `No se encontró "${noEncontrados.map((n) => n.valor).join(`", "`)}" en ${model}`,
                valor: raw,
                lookupModel: model,
                valoresNoEncontrados: noEncontrados,
              },
            };
          }
          return { value: ids };
        }

        const id = this.lookupOne(str, cacheModel, fields, caches);
        if (id) {
          if (id.startsWith("__pending__") && model === "transportistas") {
            const justDigits = str.replace(/[^\d]/g, "");
            if (justDigits.length >= 7 && /^[\d\-\.\s]+$/.test(str)) {
              return {
                error: {
                  fila: rowNum,
                  campo: col.excelHeader,
                  error:
                    "El transportista no existe en la base de datos. No se puede crear automáticamente usando solo un DNI/CUIT. Proveé su Nombre completo (o importalo antes).",
                  valor: raw,
                },
              };
            }
          }
          return { value: id };
        }

        const coincidencias = ambiguous[`${cacheModel}:${this.claveLookup(str)}`];
        if (coincidencias && coincidencias.length > 1) {
          return {
            error: {
              fila: rowNum,
              campo: col.excelHeader,
              error: `Hay más de una coincidencia para "${str}" en ${model} (${coincidencias.join(", ")}). Indicá el nombre completo o el CUIT/DNI.`,
              valor: raw,
            },
          };
        }

        return {
          error: {
            fila: rowNum,
            campo: col.excelHeader,
            lookupModel: model,
            valoresNoEncontrados: [{ valor: str, posicion: 0 }],
            error:
              fields.length > 1
                ? `No se encontró "${str}" en ${model} (buscado por ${fields.map((f) => (f === "idFiscal" ? "CUIT" : f)).join(", ").replace(/, ([^,]*)$/, " o $1")})`
                : `No se encontró "${str}" en ${model}`,
            valor: raw,
          },
        };
      }

      case "enum": {
        const upper = str.toUpperCase();
        if (!col.allowedValues?.includes(upper)) {
          return {
            error: {
              fila: rowNum,
              campo: col.excelHeader,
              error: `Valor inválido. Los valores permitidos son: ${col.allowedValues?.join(", ")}`,
              valor: raw,
            },
          };
        }
        return { value: upper };
      }

      default:
        return { value: str };
    }
  }

  /** Códigos/alias reconocidos → código de 2 letras usado por el resto del sistema (ver `PAISES_SOPORTADOS` en el frontend, `lib/ciudades/paises.ts`). */
  private static readonly PAIS_ALIASES: Record<string, string> = {
    AR: "AR", ARG: "AR", ARGENTINA: "AR",
    UY: "UY", URY: "UY", URUGUAY: "UY",
    PY: "PY", PRY: "PY", PARAGUAY: "PY",
    CL: "CL", CHL: "CL", CHILE: "CL",
    BR: "BR", BRA: "BR", BRASIL: "BR", BRAZIL: "BR",
  };

  private normalizarPais(valor: string): string | null {
    const key = valor.trim().toUpperCase();
    return ValidatorService.PAIS_ALIASES[key] ?? null;
  }

  private parseDate(raw: unknown, format?: string): Date | null {
    // Ya es un Date (xlsx con cellDates:true)
    if (raw instanceof Date) {
      return isNaN(raw.getTime()) ? null : raw;
    }

    const str = String(raw).trim();
    const fmt = (format ?? "DD/MM/YYYY").toUpperCase();

    if (fmt === "DD/MM/YYYY") {
      const m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      if (m)
        return new Date(
          `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}T00:00:00.000Z`,
        );
    }

    if (fmt === "MM/DD/YYYY") {
      const m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      if (m)
        return new Date(
          `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}T00:00:00.000Z`,
        );
    }

    if (fmt === "YYYY-MM-DD") {
      const m = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (m) return new Date(`${str}T00:00:00.000Z`);
    }

    // Fallback: intentar parseo nativo
    const d = new Date(str);
    return isNaN(d.getTime()) ? null : d;
  }

  /** Pre-carga todos los lookups necesarios en un solo pase por las columnas */
  private async buildLookupCaches(
    rows: ParsedRow[],
    columns: ColumnConfig[],
    tenantId: string,
    readOnly = false,
    modulo = "",
  ): Promise<{
    caches: LookupCaches;
    ambiguous: Record<string, string[]>;
    created: Record<string, string[]>;
  }> {
    const caches: LookupCaches = {};
    const ambiguous: Record<string, string[]> = {};
    const created: Record<string, string[]> = {};

    const lookupCols = columns.filter(
      (c) => c.type === "lookup" && (c.lookupModel as string) !== "ciudades",
    );

    // Agrupamos por modelo para consultar una sola vez aunque se busque por
    // varios campos distintos (ej. nombre y CUIT) en la misma entidad.
    const colsByModel = new Map<string, ColumnConfig[]>();
    for (const col of lookupCols) {
      const model = this.resolveLookupModel(col);
      if (model === "ciudades") continue;
      const list = colsByModel.get(model) ?? [];
      list.push(col);
      colsByModel.set(model, list);
    }

    for (const [model, cols] of colsByModel) {
      const fieldsSet = new Set<string>();
      for (const col of cols) {
        for (const f of this.lookupFieldsOf(col)) fieldsSet.add(f);
      }
      const fields = [...fieldsSet];

      const records = await this.queryLookup(model, fields, tenantId, modulo);

      const recordsPorCacheModel = (cacheModel: string) =>
        cacheModel === "transportistas_efectivos"
          ? records.filter((r) => (r.tipo ?? "transportista") === "transportista")
          : records;

      const cacheModels = new Set(cols.map((c) => this.cacheModelForColumn(model, c, modulo)));
      for (const cacheModel of cacheModels) {
        const subset = recordsPorCacheModel(cacheModel);
        for (const field of fields) {
          const map: Record<string, string> = {};
          for (const r of subset) {
            const v = (r as Record<string, unknown>)[field];
            if (v == null) continue;
            const key = this.claveLookup(v);
            if (!key) continue;
            map[key] = (r as { id: string }).id;

            const digits = key.replace(/[^\d]/g, "");
            if (digits && digits !== key) {
              map[digits] = (r as { id: string }).id;
            }
          }
          caches[`${cacheModel}:${field}`] = map;
        }
      }

      // Resolver nombres abreviados (y crear entidades faltantes si alguna
      // columna de este modelo lo permite).
      for (const col of cols) {
        const cacheModel = this.cacheModelForColumn(model, col, modulo);
        const recordsForCol = recordsPorCacheModel(cacheModel);
        const colFields = this.lookupFieldsOf(col);
        const primaryField = colFields[0];

        // claveLookup → primer valor original visto: "Maíz" y "maiz" en el
        // mismo archivo generan una sola entidad nueva.
        const valuesMap = new Map<string, string>();
        for (const row of rows) {
          const v = row[col.field];
          if (v != null && String(v).trim()) {
            const original = String(v).trim().replace(/\s+/g, " ");
            const clave = this.claveLookup(original);
            if (!valuesMap.has(clave)) valuesMap.set(clave, original);
          }
        }

        for (const [lower, original] of valuesMap) {
          const yaExiste = colFields.some((f) => {
            const cache = caches[`${cacheModel}:${f}`];
            if (!cache) return false;
            const digits = original.replace(/[^\d]/g, "");
            return !!(cache[lower] || (digits && cache[digits]));
          });
          if (yaExiste) continue;

          // Un CUIT/DNI en la columna no alcanza para crear ni buscar por
          // similitud de nombre un cliente, transportista o chofer nuevo.
          if (
            (model === "clientes" || model === "transportistas" || model === "choferes") &&
            this.esSoloDniOCuit(original)
          ) {
            continue;
          }

          // "Lopez Marcelo" en el Excel y "LOPEZ MARCELO JAVIER" ya cargado son
          // la misma persona/empresa: si coincide con un único registro existente
          // se vincula (incluso cuando `createIfNotFound` es false); si coincide
          // con más de uno, se marca como ambiguo para informar al usuario.
          if (
            model === "clientes" ||
            model === "transportistas" ||
            model === "choferes"
          ) {
            const similares = this.buscarNombresSimilares(original, recordsForCol);
            if (similares.length === 1) {
              (caches[`${cacheModel}:${primaryField}`] ??= {})[lower] = similares[0].id;
              (caches[`${cacheModel}:nombre`] ??= {})[lower] = similares[0].id;
              continue;
            }
            if (similares.length > 1) {
              ambiguous[`${cacheModel}:${lower}`] = similares.map((s) => s.nombre);
              continue;
            }
          }

          if (!col.createIfNotFound) continue;

          if (readOnly) {
            (created[model] ??= []).push(original);
            (caches[`${cacheModel}:${primaryField}`] ??= {})[lower] =
              `__pending__${model}__${original}`;
          } else {
            const id = await this.createLookup(model, primaryField, original, tenantId);
            if (id) {
              (caches[`${cacheModel}:${primaryField}`] ??= {})[lower] = id;
              (created[model] ??= []).push(original);
            }
          }
        }
      }
    }

    return { caches, ambiguous, created };
  }

  /**
   * Registros existentes cuyo nombre contiene todas las palabras de `nombre` (o al
   * revés): "Lopez Marcelo" ↔ "LOPEZ MARCELO JAVIER", "Cereales Pampa" ↔
   * "Cereales Pampa SRL". Pide al menos dos palabras del lado corto.
   */
  private buscarNombresSimilares(
    nombre: string,
    records: Record<string, unknown>[],
  ): { id: string; nombre: string }[] {
    const SUFIJOS_SOCIETARIOS = new Set(["sa", "srl", "sas", "sau", "sh", "sc", "sca"]);
    const palabras = (v: unknown) => {
      const todas = this.claveLookup(
        String(v ?? "")
          .replace(/\./g, "")
          .replace(/[,()\-/]/g, " "),
      )
        .split(" ")
        .filter((p) => p.length > 1);
      const sinSufijos = todas.filter((p) => !SUFIJOS_SOCIETARIOS.has(p));
      return new Set(sinSufijos.length >= 2 ? sinSufijos : todas);
    };
    const contiene = (a: Set<string>, b: Set<string>) =>
      b.size >= 2 && [...b].every((p) => a.has(p));

    const buscadas = palabras(nombre);
    const porId = new Map<string, string>();
    for (const r of records) {
      if (typeof r.nombre !== "string") continue;
      const propias = palabras(r.nombre);
      if (contiene(propias, buscadas) || contiene(buscadas, propias)) {
        porId.set(r.id as string, r.nombre);
      }
    }
    return [...porId.entries()].map(([id, n]) => ({ id, nombre: n }));
  }

  /**
   * true si `nombre` es en realidad solo un número de documento (DNI/CUIT) —
   * pasa esto cuando la columna del Excel trae el CUIT en vez del nombre y
   * el lookup no matcheó por ese campo (ej. template configurado con
   * `lookupField: "nombre"` en vez de `lookupFields: ["nombre","idFiscal"]`).
   * Crear la entidad igual guardaría el CUIT como "nombre" — un dato basura
   * silencioso — así que se corta acá con un mensaje claro.
   */
  private esSoloDniOCuit(nombre: string): boolean {
    const justDigits = nombre.replace(/[^\d]/g, "");
    return justDigits.length >= 7 && /^[\d\-\.\s]+$/.test(nombre);
  }

  async createLookup(
    model: string,
    field: string,
    value: string,
    tenantId: string,
  ): Promise<string | null> {
    const nombre = value.trim();
    switch (model) {
      case "clientes": {
        if (this.esSoloDniOCuit(nombre)) {
          throw new BadRequestException(
            "No se puede crear automáticamente un cliente usando solo un CUIT. Por favor, importá los clientes primero o proveé el Nombre en esta columna.",
          );
        }
        const r = await this.prisma.cliente.create({
          data: { tenantId, nombre },
          select: { id: true },
        });
        return r.id;
      }
      case "transportistas": {
        if (this.esSoloDniOCuit(nombre)) {
          throw new BadRequestException(
            "No se puede crear automáticamente un transportista usando solo un DNI/CUIT. Por favor, importá los transportistas primero o proveé el Nombre en esta columna.",
          );
        }
        const r = await this.prisma.transportista.create({
          data: { tenantId, nombre },
          select: { id: true },
        });
        return r.id;
      }
      case "choferes": {
        if (this.esSoloDniOCuit(nombre)) {
          throw new BadRequestException(
            "No se puede crear automáticamente un chofer usando solo un DNI/CUIT. Por favor, importá los choferes primero o proveé el Nombre en esta columna.",
          );
        }
        const r = await this.prisma.chofer.create({
          data: { tenantId, nombre },
          select: { id: true },
        });
        return r.id;
      }
      case "productos": {
        const { id } = await this.stockService.crearProductoSimple(tenantId, nombre);
        return id;
      }
      // 'vehiculos' NO se autocrea: Vehiculo exige patente + tipo, e inventar un
      // tipo por defecto sería exactamente la suposición silenciosa que queremos
      // evitar. queryLookup sí soporta vehiculos, así que la asimetría era una
      // trampa: si alguien pone createIfNotFound=true en VEHICULO, antes esto
      // devolvía null y el vehículo se descartaba sin aviso. Ahora falla claro.
      case "vehiculos":
        throw new BadRequestException(
          "La creación automática de vehículos no está soportada: un vehículo requiere patente y tipo. " +
            'Cargá el vehículo primero, o dejá "createIfNotFound": false en la columna VEHICULO.',
        );
      default:
        throw new BadRequestException(
          `No se puede crear automáticamente un registro en "${model}": modelo no soportado.`,
        );
    }
  }

  /** Consulta un modelo trayendo `id` + todos los campos que hace falta poder matchear. */
  private async queryLookup(
    model: string,
    fields: string[],
    tenantId: string,
    modulo = "",
  ): Promise<Record<string, unknown>[]> {
    const select: Record<string, boolean> = { id: true };
    for (const f of fields) select[f] = true;
    // Para `nombreSimilarUnico`, aunque la columna busque solo por CUIT/DNI.
    if (model === "clientes" || model === "transportistas" || model === "choferes") {
      select.nombre = true;
    }
    if (model === "transportistas" && modulo === "viajes") {
      select.tipo = true;
    }

    switch (model) {
      case "clientes":
        return this.prisma.cliente.findMany({ where: { tenantId }, select });
      case "choferes":
        return this.prisma.chofer.findMany({ where: { tenantId }, select });
      case "vehiculos":
        return this.prisma.vehiculo.findMany({ where: { tenantId }, select });
      case "transportistas": {
        // Viajes sin ARCA acepta transportistas e intermediarios; empresas con ARCA o Choferes/Vehículos solo transportistas.
        const permiteIntermediario =
          modulo === "viajes" &&
          !(await tenantTieneLiquidoProductoArca(this.prisma, tenantId));
        return this.prisma.transportista.findMany({
          where: {
            tenantId,
            ...(permiteIntermediario
              ? { tipo: { in: [...PROVEEDOR_TIPOS_FLETE] } }
              : { tipo: "transportista" }),
          },
          select,
        });
      }
      case "productos":
        // Solo activos: un producto inactivo no debe poder vincularse desde el
        // import, mismo criterio que el alta manual (assertProductosAsignables).
        return this.prisma.producto.findMany({
          where: { tenantId, activo: true },
          select,
        });
      default:
        return [];
    }
  }
}

type LookupCaches = Record<string, Record<string, string>>;
