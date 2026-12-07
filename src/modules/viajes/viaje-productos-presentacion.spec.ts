import * as assert from "node:assert";
import { BadRequestException } from "@nestjs/common";
import {
  normalizarYValidarProductoItems,
  reemplazarProductosDelViaje,
} from "./viaje-vehiculos.helper";
import {
  assertProductosClientesDelViaje,
  normalizarClientesDelViaje,
} from "./viaje-clientes.helper";
import { FIELD_CATALOG } from "../../core/tenant-field-config/field-catalog";

async function testReemplazarProductos() {
  const calls: any[] = [];
  const fakeDb: any = {
    viajeProducto: {
      deleteMany: async (args: any) => {
        calls.push({ action: "deleteMany", args });
      },
      createMany: async (args: any) => {
        calls.push({ action: "createMany", args });
      },
    },
  };

  await reemplazarProductosDelViaje(
    fakeDb,
    "viaje-1",
    [
      { productoId: "prod-1", cantidad: 10, pesoTn: 0.7, presentacionId: "pres-1" },
      { productoId: "prod-2", cantidad: 5, pesoTn: 1.25, presentacionId: "  " },
      { productoId: "prod-3", cantidad: 1 },
    ],
    "tenant-1",
  );

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { action: "deleteMany", args: { where: { viajeId: "viaje-1" } } });
  assert.deepEqual(calls[1].args.data, [
    {
      tenantId: "tenant-1",
      viajeId: "viaje-1",
      productoId: "prod-1",
      presentacionId: "pres-1",
      orden: 0,
      cantidad: 10,
      pesoKg: null,
      pesoTn: 0.7,
    },
    {
      tenantId: "tenant-1",
      viajeId: "viaje-1",
      productoId: "prod-2",
      presentacionId: null,
      orden: 1,
      cantidad: 5,
      pesoKg: null,
      pesoTn: 1.25,
    },
    {
      tenantId: "tenant-1",
      viajeId: "viaje-1",
      productoId: "prod-3",
      presentacionId: null,
      orden: 2,
      cantidad: 1,
      pesoKg: null,
      pesoTn: null,
    },
  ]);
  console.log("✓ reemplazarProductosDelViaje persiste presentacionId y pesoTn correctamente");
}

function testNormalizarClientesProductos() {
  const normalizados = normalizarClientesDelViaje([
    {
      clienteId: "cli-1",
      productos: [
        { productoId: "prod-1", cantidad: 20, pesoTn: 0.7, presentacionId: "pres-pallets" },
        { productoId: "prod-2", cantidad: 4, presentacionId: undefined },
      ],
    },
  ]);

  assert.equal(normalizados.length, 1);
  assert.equal(normalizados[0].productos.length, 2);
  assert.equal(normalizados[0].productos[0].presentacionId, "pres-pallets");
  assert.equal(normalizados[0].productos[0].pesoTn, 0.7);
  assert.equal(normalizados[0].productos[1].presentacionId, null);
  assert.equal(normalizados[0].productos[1].pesoTn, null);
  console.log("✓ normalizarClientesDelViaje preserva presentacionId y pesoTn en productos de clientes");
}

function testCatalogoPesoCargaOptIn() {
  for (const form of ["alta_viaje", "edicion_viaje", "detalle_viaje"] as const) {
    const def = FIELD_CATALOG.viajes.formularios[form].campos.find(
      (c) => c.campo === "pesoCarga",
    );
    assert.ok(def, `Falta pesoCarga en ${form}`);
    assert.equal(def.obligatorioSistema, false);
    assert.equal(def.defaultVisible, false);
  }
  console.log("✓ field-catalog registra pesoCarga como campo opt-in apagado por defecto");
}

async function testReemplazarProductosSinProducto() {
  const calls: any[] = [];
  const fakeDb: any = {
    viajeProducto: {
      deleteMany: async (args: any) => calls.push({ action: "deleteMany", args }),
      createMany: async (args: any) => calls.push({ action: "createMany", args }),
    },
  };

  await reemplazarProductosDelViaje(
    fakeDb,
    "viaje-2",
    [
      { productoId: null, cantidad: 1, pesoTn: 26, presentacionId: "pres-40hc" },
      { productoId: "  ", cantidad: 6, presentacionId: "pres-tambores" },
    ],
    "tenant-1",
  );

  assert.deepEqual(calls[1].args.data, [
    {
      tenantId: "tenant-1",
      viajeId: "viaje-2",
      productoId: null,
      presentacionId: "pres-40hc",
      orden: 0,
      cantidad: 1,
      pesoKg: null,
      pesoTn: 26,
    },
    {
      tenantId: "tenant-1",
      viajeId: "viaje-2",
      productoId: null,
      presentacionId: "pres-tambores",
      orden: 1,
      cantidad: 6,
      pesoKg: null,
      pesoTn: null,
    },
  ]);
  console.log("✓ reemplazarProductosDelViaje persiste cargas sin producto con unidad");
}

function testValidacionCargaSinProductoYDuplicados() {
  // Con unidad habilitada: acepta solo unidad y mismo producto en unidades distintas
  const ok = normalizarYValidarProductoItems(
    [
      { productoId: null, cantidad: 1, pesoTn: 26, presentacionId: "pres-40hc" },
      { productoId: "prod-1", cantidad: 10, presentacionId: "pres-pallet" },
      { productoId: "prod-1", cantidad: 1, presentacionId: "pres-cont" },
      { productoId: "prod-1", cantidad: 2, presentacionId: null },
    ],
    { unidadHabilitada: true },
  );
  assert.equal(ok.length, 4);
  assert.equal(ok[0].productoId, null);
  assert.equal(ok[0].presentacionId, "pres-40hc");

  // Con unidad habilitada: rechaza fila sin producto y sin unidad
  assert.throws(
    () =>
      normalizarYValidarProductoItems(
        [{ productoId: "   ", presentacionId: " " }],
        { unidadHabilitada: true },
      ),
    BadRequestException,
  );

  // Sin unidad habilitada: rechaza fila con unidad y sin producto
  assert.throws(
    () =>
      normalizarYValidarProductoItems(
        [{ productoId: null, presentacionId: "pres-40hc" }],
        { unidadHabilitada: false },
      ),
    BadRequestException,
  );

  // Sin unidad habilitada: preserva fila histórica sin producto al editar otros campos
  const legacyOk = normalizarYValidarProductoItems(
    [{ productoId: null, presentacionId: "pres-40hc" }],
    {
      unidadHabilitada: false,
      legacyPresentacionIdsSinProducto: new Set(["pres-40hc"]),
    },
  );
  assert.equal(legacyOk.length, 1);

  // Rechaza mismo producto con misma unidad
  assert.throws(
    () =>
      normalizarYValidarProductoItems(
        [
          { productoId: "prod-1", presentacionId: "pres-pallet" },
          { productoId: "prod-1", presentacionId: "pres-pallet" },
        ],
        { unidadHabilitada: true },
      ),
    BadRequestException,
  );

  // Rechaza mismo producto dos veces sin unidad
  assert.throws(
    () =>
      normalizarYValidarProductoItems(
        [
          { productoId: "prod-1", presentacionId: null },
          { productoId: "prod-1", presentacionId: null },
        ],
        { unidadHabilitada: false },
      ),
    BadRequestException,
  );

  // Rechaza dos cargas sin producto con la misma unidad
  assert.throws(
    () =>
      normalizarYValidarProductoItems(
        [
          { productoId: null, presentacionId: "pres-40hc" },
          { productoId: null, presentacionId: "pres-40hc" },
        ],
        { unidadHabilitada: true },
      ),
    BadRequestException,
  );

  // Multi-cliente con unidad habilitada permite carga sin producto y producto repetido en unidades distintas
  const cliNorm = normalizarClientesDelViaje(
    [
      {
        clienteId: "cli-1",
        productos: [
          { productoId: null, cantidad: 6, presentacionId: "pres-tambores" },
          { productoId: "prod-1", cantidad: 4, presentacionId: "pres-pallets" },
          { productoId: "prod-1", cantidad: 1, presentacionId: "pres-cont" },
        ],
      },
    ],
    { unidadHabilitada: true },
  );
  assert.equal(cliNorm[0].productos.length, 3);
  assert.equal(cliNorm[0].productos[0].productoId, null);
  console.log("✓ normalizarYValidarProductoItems valida carga opcional y duplicados correctamente");
}

async function testAssertProductosClientesValidaPresentacionesYDuplicados() {
  const fakeDb: any = {
    producto: {
      findMany: async ({ where }: any) =>
        where.id.in.map((id: string) => ({ id, activo: true })),
    },
    presentacion: {
      findMany: async ({ where }: any) =>
        where.id.in
          .filter((id: string) => id !== "pres-ajena")
          .map((id: string) => ({ id })),
    },
  };

  await assertProductosClientesDelViaje(fakeDb, "tenant-1", [
    {
      clienteId: "cli-1",
      destinos: [],
      productos: [
        { productoId: null, presentacionId: "pres-40hc" },
        { productoId: "prod-1", presentacionId: "pres-pallet" },
        { productoId: "prod-1", presentacionId: "pres-cont" },
      ],
    },
  ]);

  await assert.rejects(
    () =>
      assertProductosClientesDelViaje(fakeDb, "tenant-1", [
        {
          clienteId: "cli-1",
          destinos: [],
          productos: [{ productoId: null, presentacionId: "pres-ajena" }],
        },
      ]),
    BadRequestException,
  );
  console.log("✓ assertProductosClientesDelViaje valida productos deduplicados y pertenencia de unidades");
}

async function run() {
  await testReemplazarProductos();
  await testReemplazarProductosSinProducto();
  testNormalizarClientesProductos();
  testValidacionCargaSinProductoYDuplicados();
  await testAssertProductosClientesValidaPresentacionesYDuplicados();
  testCatalogoPesoCargaOptIn();
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
