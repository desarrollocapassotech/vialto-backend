import * as assert from "node:assert/strict";
import { VIAJES_COLUMNAS_ORDENABLES } from "../../core/tenants/dto/update-tenant.dto";
import {
  buildViajesPaginatedWhere,
  claveOrdenEscaneado,
  claveOrdenRemitoFisico,
  esViajesSortTexto,
  extractViajesRemitoYCargaFiltros,
  parseViajesSortParams,
} from "./viajes-paginated-query.util";

function testColumnasOrdenablesRemito() {
  for (const col of [
    "numeroContenedor",
    "despacho",
    "numeroRemito",
    "remitoFisico",
    "escaneado",
  ] as const) {
    assert.ok(
      (VIAJES_COLUMNAS_ORDENABLES as readonly string[]).includes(col),
      `Falta ${col} en VIAJES_COLUMNAS_ORDENABLES`,
    );
  }
  console.log("✓ VIAJES_COLUMNAS_ORDENABLES incluye las 5 columnas del remito");
}

function testOrdenamientoRemito() {
  for (const sort of [
    "numero_contenedor",
    "despacho",
    "numero_remito",
    "remito_fisico",
    "escaneado",
  ] as const) {
    assert.equal(esViajesSortTexto(sort), true);
    assert.deepEqual(parseViajesSortParams(sort, "asc"), {
      sortBy: sort,
      sortDir: "asc",
    });
  }

  assert.equal(claveOrdenRemitoFisico("si"), "Sí");
  assert.equal(claveOrdenRemitoFisico("NO"), "No");
  assert.equal(claveOrdenRemitoFisico("foto"), "Foto");
  assert.equal(claveOrdenRemitoFisico(""), null);
  assert.equal(claveOrdenRemitoFisico(null), null);

  assert.equal(claveOrdenEscaneado(true), "Sí");
  assert.equal(claveOrdenEscaneado(false), "No");
  assert.equal(claveOrdenEscaneado(null), null);
  console.log("✓ ordenamiento por columnas del remito y claves de estado resuelven bien");
}

function testFiltrosWhereRemitoYCarga() {
  const where = buildViajesPaginatedWhere("tenant-1", {
    numeroContenedor: " OOCU ",
    despacho: "IC05",
    numeroRemito: "0001",
    remitoFisico: "foto",
    escaneado: "si",
    producto: "40 HC",
  });
  assert.equal(where.tenantId, "tenant-1");
  const andList = Array.isArray(where.AND) ? where.AND : [];
  assert.equal(andList.length, 6);
  assert.deepEqual(andList[0], {
    numeroContenedor: { contains: "OOCU", mode: "insensitive" },
  });
  assert.deepEqual(andList[1], {
    despacho: { contains: "IC05", mode: "insensitive" },
  });
  assert.deepEqual(andList[2], {
    numeroRemito: { contains: "0001", mode: "insensitive" },
  });
  assert.deepEqual(andList[3], { remitoFisico: "foto" });
  assert.deepEqual(andList[4], { escaneado: true });

  // Sin especificar (nulos / vacíos)
  const whereVacios = buildViajesPaginatedWhere("tenant-1", {
    remitoFisico: "sin_especificar",
    escaneado: "sin_especificar",
  });
  const andVacios = Array.isArray(whereVacios.AND) ? whereVacios.AND : [];
  assert.deepEqual(andVacios[0], {
    OR: [{ remitoFisico: null }, { remitoFisico: "" }],
  });
  assert.deepEqual(andVacios[1], { escaneado: null });

  // Escaneado = no
  const whereNo = buildViajesPaginatedWhere("tenant-1", { escaneado: "no" });
  assert.deepEqual(whereNo.AND, [{ escaneado: false }]);

  // Extractor de query params
  const extracted = extractViajesRemitoYCargaFiltros(
    (k) => (k === "remitoFisico" ? "SIN_ESPECIFICAR" : k === "producto" ? "  Soja  " : undefined),
    { escaneado: "no", despacho: "  " },
  );
  assert.deepEqual(extracted, {
    numeroContenedor: undefined,
    despacho: undefined,
    numeroRemito: undefined,
    remitoFisico: "sin_especificar",
    escaneado: "no",
    producto: "Soja",
  });
  console.log("✓ filtros where de remito (incluido sin especificar) y carga arman Prisma AND correcto");
}

testColumnasOrdenablesRemito();
testOrdenamientoRemito();
testFiltrosWhereRemitoYCarga();
