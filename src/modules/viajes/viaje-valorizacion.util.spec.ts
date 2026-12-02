import * as assert from "node:assert/strict";
import {
  correspondeAutoFinalizarViaje,
  evaluarValorizacionViaje,
  resolverEtapaAutomaticaViaje,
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
  assert.equal(res.estado, "valorizado");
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
  assert.equal(res.estado, "valorizado");
  assert.equal(res.valorizado, true);
  assert.equal(res.faltaCliente, false);
  assert.equal(res.faltaTransportista, false);
});

test("viaje con montos vacíos y sin documentos queda no valorizado", () => {
  const res = evaluarValorizacionViaje({
    monto: null,
    transportistaId: "transp-1",
    precioTransportistaExterno: null,
  });
  assert.equal(res.estado, "no_valorizado");
  assert.equal(res.valorizado, false);
  assert.equal(res.faltaCliente, true);
  assert.equal(res.faltaTransportista, true);
  assert.equal(
    res.mensajePendiente,
    "Faltan cargar los montos del cliente y del transportista",
  );
});

test("viaje con solo monto de cliente queda valorizado parcial e indica que falta transportista", () => {
  const res = evaluarValorizacionViaje({
    monto: 350000,
    transportistaId: "transp-1",
    precioTransportistaExterno: null,
  });
  assert.equal(res.estado, "parcial");
  assert.equal(res.valorizado, false);
  assert.equal(res.faltaCliente, false);
  assert.equal(res.faltaTransportista, true);
  assert.equal(res.mensajePendiente, "Falta cargar el monto del transportista");
});

test("viaje con solo precio transportista queda valorizado parcial e indica que falta cliente", () => {
  const res = evaluarValorizacionViaje({
    monto: null,
    transportistaId: "transp-1",
    precioTransportistaExterno: 280000,
  });
  assert.equal(res.estado, "parcial");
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
  assert.equal(res.estado, "valorizado");
  assert.equal(res.valorizado, true);
});

test("viaje multi-cliente con cliente adicional sin monto queda valorizado parcial", () => {
  const res = evaluarValorizacionViaje({
    monto: 100000,
    transportistaId: null,
    clientesViaje: [{ monto: null }],
  });
  assert.equal(res.estado, "parcial");
  assert.equal(res.valorizado, false);
  assert.equal(res.faltaCliente, true);
});

test("viaje de terceros sin montos con solo factura queda valorizado parcial", () => {
  const res = evaluarValorizacionViaje({
    monto: null,
    facturaId: "fac-1",
    facturacionEstado: "facturado",
    transportistaId: "transp-1",
    precioTransportistaExterno: null,
    liquidacionEstado: "sin_liquidar",
  });
  assert.equal(res.estado, "parcial");
  assert.equal(res.valorizado, false);
  assert.equal(res.faltaCliente, false);
  assert.equal(res.faltaTransportista, true);
});

test("viaje de terceros sin montos con solo liquidación queda valorizado parcial", () => {
  const res = evaluarValorizacionViaje({
    monto: null,
    facturaId: null,
    facturacionEstado: "sin_facturar",
    transportistaId: "transp-1",
    precioTransportistaExterno: null,
    liquidacionEstado: "liquidado",
  });
  assert.equal(res.estado, "parcial");
  assert.equal(res.valorizado, false);
  assert.equal(res.faltaCliente, true);
  assert.equal(res.faltaTransportista, false);
});

test("viaje de terceros sin montos con factura y liquidación queda valorizado", () => {
  const res = evaluarValorizacionViaje({
    monto: null,
    facturaId: "fac-1",
    facturacionEstado: "facturado",
    transportistaId: "transp-1",
    precioTransportistaExterno: null,
    liquidacionEstado: "liquidado",
  });
  assert.equal(res.estado, "valorizado");
  assert.equal(res.valorizado, true);
});

test("viaje de flota propia sin montos con factura queda valorizado", () => {
  const res = evaluarValorizacionViaje({
    monto: null,
    facturaId: "fac-1",
    facturacionEstado: "facturado",
    transportistaId: null,
  });
  assert.equal(res.estado, "valorizado");
  assert.equal(res.valorizado, true);
});

test("factura o liquidación anulada no cuenta para valorizar un viaje sin montos", () => {
  const res = evaluarValorizacionViaje({
    monto: null,
    facturaId: "fac-1",
    facturacionEstado: "anulado",
    transportistaId: "transp-1",
    precioTransportistaExterno: null,
    liquidacionEstado: "anulado",
  });
  assert.equal(res.estado, "no_valorizado");
  assert.equal(res.valorizado, false);
});

const HOY = new Date("2026-12-01T12:00:00.000Z");
const AYER = new Date("2026-11-30T12:00:00.000Z");
const MANANA = new Date("2026-12-02T12:00:00.000Z");

test("auto-finalización desactivado: finaliza al llegar descarga aunque no tenga montos", () => {
  const res = resolverEtapaAutomaticaViaje({
    etapaActual: "en_curso",
    mostrarValorizado: false,
    valorizado: false,
    fechaCarga: AYER,
    fechaDescarga: HOY,
    etapaManual: false,
    ahora: HOY,
  });
  assert.equal(res, "finalizado");
});

test("auto-finalización desactivado: sin descarga no finaliza solo aunque tenga montos", () => {
  const enCurso = resolverEtapaAutomaticaViaje({
    etapaActual: "pendiente",
    mostrarValorizado: false,
    valorizado: true,
    fechaCarga: AYER,
    fechaDescarga: null,
    etapaManual: false,
    ahora: HOY,
  });
  assert.equal(enCurso, "en_curso");

  const pendiente = resolverEtapaAutomaticaViaje({
    etapaActual: "pendiente",
    mostrarValorizado: false,
    valorizado: true,
    fechaCarga: MANANA,
    fechaDescarga: null,
    etapaManual: false,
    ahora: HOY,
  });
  assert.equal(pendiente, "pendiente");
});

test("auto-finalización activado: con montos y descarga futura no finaliza hasta el día de descarga", () => {
  const antes = resolverEtapaAutomaticaViaje({
    etapaActual: "pendiente",
    mostrarValorizado: true,
    valorizado: true,
    fechaCarga: AYER,
    fechaDescarga: MANANA,
    etapaManual: false,
    ahora: HOY,
  });
  assert.equal(antes, "en_curso");

  const elDia = resolverEtapaAutomaticaViaje({
    etapaActual: "en_curso",
    mostrarValorizado: true,
    valorizado: true,
    fechaCarga: AYER,
    fechaDescarga: MANANA,
    etapaManual: false,
    ahora: MANANA,
  });
  assert.equal(elDia, "finalizado");
});

test("auto-finalización activado: llega descarga pero falta algún monto queda en curso y finaliza al completar", () => {
  const sinMontos = resolverEtapaAutomaticaViaje({
    etapaActual: "pendiente",
    mostrarValorizado: true,
    valorizado: false,
    fechaCarga: AYER,
    fechaDescarga: HOY,
    etapaManual: false,
    ahora: HOY,
  });
  assert.equal(sinMontos, "en_curso");

  const completos = resolverEtapaAutomaticaViaje({
    etapaActual: "en_curso",
    mostrarValorizado: true,
    valorizado: true,
    fechaCarga: AYER,
    fechaDescarga: HOY,
    etapaManual: false,
    ahora: HOY,
  });
  assert.equal(completos, "finalizado");
});

test("auto-finalización activado: sin descarga y carga ya llegada finaliza al tener montos", () => {
  const res = resolverEtapaAutomaticaViaje({
    etapaActual: "pendiente",
    mostrarValorizado: true,
    valorizado: true,
    fechaCarga: HOY,
    fechaDescarga: null,
    etapaManual: false,
    ahora: HOY,
  });
  assert.equal(res, "finalizado");
});

test("auto-finalización activado: con montos, sin descarga y carga mañana queda pendiente hoy y finaliza mañana", () => {
  const hoyRes = resolverEtapaAutomaticaViaje({
    etapaActual: "pendiente",
    mostrarValorizado: true,
    valorizado: true,
    fechaCarga: MANANA,
    fechaDescarga: null,
    etapaManual: false,
    ahora: HOY,
  });
  assert.equal(hoyRes, "pendiente");

  const mananaRes = resolverEtapaAutomaticaViaje({
    etapaActual: "pendiente",
    mostrarValorizado: true,
    valorizado: true,
    fechaCarga: MANANA,
    fechaDescarga: null,
    etapaManual: false,
    ahora: MANANA,
  });
  assert.equal(mananaRes, "finalizado");
});

test("viaje reabierto a mano (etapaManual = true) nunca vuelve a finalizarse automáticamente", () => {
  assert.equal(
    correspondeAutoFinalizarViaje({
      mostrarValorizado: true,
      valorizado: true,
      fechaCarga: AYER,
      fechaDescarga: HOY,
      etapaManual: true,
      ahora: HOY,
    }),
    false,
  );
  assert.equal(
    correspondeAutoFinalizarViaje({
      mostrarValorizado: false,
      valorizado: true,
      fechaCarga: AYER,
      fechaDescarga: HOY,
      etapaManual: true,
      ahora: HOY,
    }),
    false,
  );
});

console.log("viaje-valorizacion.util.spec.ts: OK");
