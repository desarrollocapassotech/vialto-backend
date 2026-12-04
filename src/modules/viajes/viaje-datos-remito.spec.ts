import * as assert from "node:assert/strict";
import { FIELD_CATALOG } from "../../core/tenant-field-config/field-catalog";
import {
  datosRemitoParaCreate,
  datosRemitoParaUpdate,
  normalizeOptionalBoolean,
  normalizeOptionalText,
  normalizeRemitoFisico,
} from "./viaje-datos-remito.util";

const CAMPOS_REMITO = [
  "numeroContenedor",
  "despacho",
  "numeroRemito",
  "remitoFisico",
  "escaneado",
] as const;

function testCatalogoDatosRemitoOptIn() {
  for (const form of ["alta_viaje", "edicion_viaje", "detalle_viaje"] as const) {
    const campos = FIELD_CATALOG.viajes.formularios[form].campos;
    for (const campo of CAMPOS_REMITO) {
      const def = campos.find((c) => c.campo === campo);
      if (!def) throw new Error(`Falta ${campo} en ${form}`);
      assert.equal(def.obligatorioSistema, false);
      assert.equal(def.defaultVisible, false);
    }
  }
  console.log("✓ field-catalog registra los 5 datos del remito como opt-in ocultos por defecto");
}

function testNormalizadores() {
  assert.equal(normalizeOptionalText({ value: undefined }), undefined);
  assert.equal(normalizeOptionalText({ value: null }), null);
  assert.equal(normalizeOptionalText({ value: "   " }), null);
  assert.equal(normalizeOptionalText({ value: " OOCU 478298 0 " }), "OOCU 478298 0");
  // No convierte objetos ni números en texto para que @IsString los rechace.
  assert.equal(normalizeOptionalText({ value: 123 as unknown }), 123 as unknown);

  assert.equal(normalizeRemitoFisico({ value: undefined }), undefined);
  assert.equal(normalizeRemitoFisico({ value: "" }), null);
  assert.equal(normalizeRemitoFisico({ value: " FOTO " }), "foto");
  assert.equal(normalizeRemitoFisico({ value: 99 as unknown }), 99 as unknown);

  assert.equal(normalizeOptionalBoolean({ value: undefined }), undefined);
  assert.equal(normalizeOptionalBoolean({ value: null }), null);
  assert.equal(normalizeOptionalBoolean({ value: "" }), null);
  assert.equal(normalizeOptionalBoolean({ value: "   " }), null);
  assert.equal(normalizeOptionalBoolean({ value: true }), true);
  assert.equal(normalizeOptionalBoolean({ value: " FALSE " }), false);
  assert.equal(normalizeOptionalBoolean({ value: "invalido" }), "invalido" as unknown);
  console.log("✓ normalizadores de texto, remito físico y escaneado manejan nulos, espacios y tipos inválidos");
}

function testDatosRemitoCreateYUpdate() {
  assert.deepEqual(datosRemitoParaCreate({}), {
    numeroContenedor: null,
    despacho: null,
    numeroRemito: null,
    remitoFisico: null,
    escaneado: null,
  });

  assert.deepEqual(
    datosRemitoParaCreate({
      numeroContenedor: " OOCU 478298 0 ",
      despacho: "IC05 030782P",
      numeroRemito: "000017346 / 00028075",
      remitoFisico: "SI",
      escaneado: true,
    }),
    {
      numeroContenedor: "OOCU 478298 0",
      despacho: "IC05 030782P",
      numeroRemito: "000017346 / 00028075",
      remitoFisico: "si",
      escaneado: true,
    },
  );

  // Update parcial: solo incluye campos presentes y permite limpiar a null
  assert.deepEqual(
    datosRemitoParaUpdate({
      numeroContenedor: "   ",
      remitoFisico: "foto",
      escaneado: false,
    }),
    {
      numeroContenedor: null,
      remitoFisico: "foto",
      escaneado: false,
    },
  );
  assert.deepEqual(datosRemitoParaUpdate({}), {});
  console.log("✓ datosRemitoParaCreate y datosRemitoParaUpdate persisten y limpian correctamente");
}

testCatalogoDatosRemitoOptIn();
testNormalizadores();
testDatosRemitoCreateYUpdate();
