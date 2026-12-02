import * as assert from "node:assert/strict";
import {
  evaluarValorizacionViaje,
  validarViajeParaFacturar,
  validarViajeParaLiquidar,
} from "./viaje-valorizacion.util";

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`✓ ${name}`);
  } catch (e) {
    console.error(`✗ ${name}`);
    throw e;
  }
}

test("viaje con ambos montos cargados está valorizado", () => {
  const res = evaluarValorizacionViaje({
    monto: 150000,
    transportistaId: "transp-1",
    precioTransportistaExterno: 120000,
  });
  assert.equal(res.valorizado, true);
  assert.equal(res.faltaCliente, false);
  assert.equal(res.faltaTransportista, false);
  assert.equal(res.mensajePendiente, null);
});

test("viaje de flota propia sin transportista está valorizado con solo monto cliente", () => {
  const res = evaluarValorizacionViaje({
    monto: 200000,
    transportistaId: null,
  });
  assert.equal(res.valorizado, true);
  assert.equal(res.faltaCliente, false);
  assert.equal(res.faltaTransportista, false);
});

test("viaje con montos vacíos indica que faltan ambos montos", () => {
  const res = evaluarValorizacionViaje({
    monto: null,
    transportistaId: "transp-1",
    precioTransportistaExterno: null,
  });
  assert.equal(res.valorizado, false);
  assert.equal(res.faltaCliente, true);
  assert.equal(res.faltaTransportista, true);
  assert.equal(
    res.mensajePendiente,
    "Faltan cargar los montos del cliente y del transportista",
  );
});

test("viaje con solo monto de cliente indica que falta monto transportista", () => {
  const res = evaluarValorizacionViaje({
    monto: 350000,
    transportistaId: "transp-1",
    precioTransportistaExterno: null,
  });
  assert.equal(res.valorizado, false);
  assert.equal(res.faltaCliente, false);
  assert.equal(res.faltaTransportista, true);
  assert.equal(res.mensajePendiente, "Falta cargar el monto del transportista");
});

test("viaje con solo precio transportista indica que falta monto cliente", () => {
  const res = evaluarValorizacionViaje({
    monto: null,
    transportistaId: "transp-1",
    precioTransportistaExterno: 280000,
  });
  assert.equal(res.valorizado, false);
  assert.equal(res.faltaCliente, true);
  assert.equal(res.faltaTransportista, false);
  assert.equal(res.mensajePendiente, "Falta cargar el monto del cliente");
});

test("viaje con desglose (cantidad × precio unitario) evalúa correctamente", () => {
  const res = evaluarValorizacionViaje({
    cantidadFactura: 30,
    precioUnitarioFactura: 5000,
    transportistaId: "transp-1",
    cantidadTransportista: 30,
    precioUnitarioTransportista: 4000,
  });
  assert.equal(res.valorizado, true);
});

test("viaje multi-cliente con cliente adicional sin monto no está valorizado", () => {
  const res = evaluarValorizacionViaje({
    monto: 100000,
    transportistaId: null,
    clientesViaje: [{ monto: null }],
  });
  assert.equal(res.valorizado, false);
  assert.equal(res.faltaCliente, true);
});

test("viaje no finalizado con monto cliente se puede facturar", () => {
  for (const etapa of ["pendiente", "en_curso"]) {
    assert.equal(
      validarViajeParaFacturar({
        numero: "V-001",
        etapa,
        monto: 150000,
      }),
      null,
    );
  }
});

test("viaje no finalizado con monto transportista se puede liquidar", () => {
  for (const etapa of ["pendiente", "en_curso"]) {
    assert.equal(
      validarViajeParaLiquidar({
        numero: "V-002",
        etapa,
        precioTransportistaExterno: 120000,
      }),
      null,
    );
  }
});

test("viaje finalizado con montos sigue pudiéndose facturar y liquidar", () => {
  const viaje = {
    numero: "V-003",
    etapa: "finalizado",
    monto: 200000,
    precioTransportistaExterno: 150000,
  };
  assert.equal(validarViajeParaFacturar(viaje), null);
  assert.equal(validarViajeParaLiquidar(viaje), null);
});

test("viaje sin montos no se puede facturar ni liquidar", () => {
  const sinMontos = {
    numero: "V-004",
    etapa: "en_curso",
    monto: null,
    precioTransportistaExterno: 0,
  };
  assert.match(validarViajeParaFacturar(sinMontos) ?? "", /falta cargar el monto del cliente/);
  assert.match(validarViajeParaLiquidar(sinMontos) ?? "", /falta cargar el monto del transportista/);
});

test("facturar y liquidar son independientes según los montos cargados", () => {
  const soloCliente = {
    numero: "V-005",
    etapa: "pendiente",
    cantidadFactura: 10,
    precioUnitarioFactura: 5000,
    precioTransportistaExterno: null,
  };
  assert.equal(validarViajeParaFacturar(soloCliente), null);
  assert.match(validarViajeParaLiquidar(soloCliente) ?? "", /falta cargar el monto del transportista/);

  const soloTransporte = {
    numero: "V-006",
    etapa: "en_curso",
    monto: null,
    cantidadTransportista: 10,
    precioUnitarioTransportista: 4000,
  };
  assert.match(validarViajeParaFacturar(soloTransporte) ?? "", /falta cargar el monto del cliente/);
  assert.equal(validarViajeParaLiquidar(soloTransporte), null);
});

test("viaje cancelado no se puede facturar ni liquidar aunque tenga montos", () => {
  const cancelado = {
    numero: "V-007",
    numeroIdentificacionPersonalizado: "CTG-777",
    etapa: "cancelado",
    monto: 100000,
    precioTransportistaExterno: 80000,
  };
  assert.match(validarViajeParaFacturar(cancelado) ?? "", /CTG-777.*cancelado/);
  assert.match(validarViajeParaLiquidar(cancelado) ?? "", /CTG-777.*cancelado/);
});

console.log("viaje-valorizacion.util.spec.ts: OK");

