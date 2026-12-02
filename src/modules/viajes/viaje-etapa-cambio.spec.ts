import * as assert from "node:assert/strict";
import { ForbiddenException } from "@nestjs/common";
import type { ViajeEtapa } from "./viaje-estados";
import {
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

interface SimulacionViaje {
  etapa: ViajeEtapa;
  etapaManual?: boolean;
  fechaCarga: Date;
  fechaDescarga?: Date | null;
  monto?: number | null;
  facturaId?: string | null;
  facturacionEstado?: string | null;
  transportistaId?: string | null;
  transportistaEfectivoId?: string | null;
  precioTransportistaExterno?: number | null;
  liquidacionEstado?: string | null;
}

function simularUpdateEtapa(
  viaje: SimulacionViaje,
  opts: {
    dtoEtapa?: ViajeEtapa;
    userRole?: string | null;
    mostrarValorizado: boolean;
    ahora: Date;
  },
): { etapa: ViajeEtapa; etapaManual: boolean } {
  if (opts.userRole === "member" && viaje.etapa === "finalizado") {
    throw new ForbiddenException(
      "Los viajes finalizados solo pueden ser editados por administradores",
    );
  }

  const etapaActual = viaje.etapa;
  const etapaSolicitada = opts.dtoEtapa;
  const cambioManualDeEtapa =
    etapaSolicitada !== undefined && etapaSolicitada !== etapaActual;

  let etapaManualSiguiente = Boolean(viaje.etapaManual);
  let etapaSiguiente: ViajeEtapa = etapaSolicitada ?? etapaActual;

  if (
    etapaSiguiente === "pendiente" &&
    (viaje.fechaCarga <= opts.ahora ||
      (viaje.fechaDescarga != null && viaje.fechaDescarga <= opts.ahora))
  ) {
    etapaSiguiente = "en_curso";
  }

  if (
    etapaActual === "finalizado" &&
    cambioManualDeEtapa &&
    etapaSolicitada !== "finalizado" &&
    etapaSolicitada !== "cancelado"
  ) {
    etapaManualSiguiente = true;
  }

  const valorizacion = evaluarValorizacionViaje(viaje);

  if (!cambioManualDeEtapa && !etapaManualSiguiente) {
    etapaSiguiente = resolverEtapaAutomaticaViaje({
      etapaActual: etapaSiguiente,
      mostrarValorizado: opts.mostrarValorizado,
      valorizado: valorizacion.valorizado,
      fechaCarga: viaje.fechaCarga,
      fechaDescarga: viaje.fechaDescarga,
      etapaManual: etapaManualSiguiente,
      ahora: opts.ahora,
    });
  }

  return { etapa: etapaSiguiente, etapaManual: etapaManualSiguiente };
}

const HOY = new Date("2026-12-01T12:00:00.000Z");
const AYER = new Date("2026-11-30T12:00:00.000Z");
const MANANA = new Date("2026-12-02T12:00:00.000Z");

test("rol member no puede cambiar la etapa de un viaje finalizado", () => {
  assert.throws(
    () =>
      simularUpdateEtapa(
        { etapa: "finalizado", fechaCarga: AYER, monto: 100000 },
        { dtoEtapa: "en_curso", userRole: "member", mostrarValorizado: true, ahora: HOY },
      ),
    (err: unknown) => err instanceof ForbiddenException,
  );
});

test("finalizar a mano sin montos funciona con mostrar valorizado activado o desactivado", () => {
  for (const mostrarValorizado of [true, false]) {
    const res = simularUpdateEtapa(
      {
        etapa: "en_curso",
        fechaCarga: AYER,
        fechaDescarga: MANANA,
        monto: null,
        transportistaId: "transp-1",
        precioTransportistaExterno: null,
      },
      { dtoEtapa: "finalizado", userRole: "member", mostrarValorizado, ahora: HOY },
    );
    assert.equal(res.etapa, "finalizado");
  }
});

test("finalizar a mano antes de la fecha de descarga queda finalizado", () => {
  const res = simularUpdateEtapa(
    {
      etapa: "pendiente",
      fechaCarga: MANANA,
      fechaDescarga: MANANA,
      monto: 100000,
    },
    { dtoEtapa: "finalizado", userRole: "admin", mostrarValorizado: true, ahora: HOY },
  );
  assert.equal(res.etapa, "finalizado");
});

test("reabrir a mano un viaje finalizado marca etapaManual y no vuelve a finalizar solo", () => {
  const reabierto = simularUpdateEtapa(
    {
      etapa: "finalizado",
      fechaCarga: AYER,
      fechaDescarga: HOY,
      monto: 100000,
      transportistaId: "transp-1",
      precioTransportistaExterno: 80000,
    },
    { dtoEtapa: "en_curso", userRole: "admin", mostrarValorizado: true, ahora: HOY },
  );
  assert.equal(reabierto.etapa, "en_curso");
  assert.equal(reabierto.etapaManual, true);

  // Al editar después sin cambiar etapa, sigue sin auto-finalizarse
  const trasEdicion = simularUpdateEtapa(
    {
      etapa: reabierto.etapa,
      etapaManual: reabierto.etapaManual,
      fechaCarga: AYER,
      fechaDescarga: HOY,
      monto: 120000,
      transportistaId: "transp-1",
      precioTransportistaExterno: 80000,
    },
    { userRole: "admin", mostrarValorizado: true, ahora: HOY },
  );
  assert.equal(trasEdicion.etapa, "en_curso");
  assert.equal(trasEdicion.etapaManual, true);
});

test("excepción pendiente con fecha de carga alcanzada pasa a en_curso aunque se reabra a pendiente", () => {
  const reabierto = simularUpdateEtapa(
    {
      etapa: "finalizado",
      fechaCarga: AYER,
      fechaDescarga: HOY,
      monto: 100000,
    },
    { dtoEtapa: "pendiente", userRole: "admin", mostrarValorizado: true, ahora: HOY },
  );
  assert.equal(reabierto.etapa, "en_curso");
  assert.equal(reabierto.etapaManual, true);
});

test("completar montos después de la fecha de descarga finaliza en ese momento (mostrar valorizado activado)", () => {
  const res = simularUpdateEtapa(
    {
      etapa: "en_curso",
      fechaCarga: AYER,
      fechaDescarga: HOY,
      monto: 150000,
      transportistaId: "transp-1",
      precioTransportistaExterno: 120000,
    },
    { userRole: "admin", mostrarValorizado: true, ahora: HOY },
  );
  assert.equal(res.etapa, "finalizado");
});

test("completar montos con descarga futura NO finaliza todavía (mostrar valorizado activado)", () => {
  const res = simularUpdateEtapa(
    {
      etapa: "en_curso",
      fechaCarga: AYER,
      fechaDescarga: MANANA,
      monto: 150000,
      transportistaId: "transp-1",
      precioTransportistaExterno: 120000,
    },
    { userRole: "admin", mostrarValorizado: true, ahora: HOY },
  );
  assert.equal(res.etapa, "en_curso");
});

test("viaje que ya estaba finalizado mantiene su estado al editarlo", () => {
  const res = simularUpdateEtapa(
    {
      etapa: "finalizado",
      fechaCarga: AYER,
      fechaDescarga: HOY,
      monto: null,
      transportistaId: "transp-1",
      precioTransportistaExterno: 80000,
    },
    { userRole: "admin", mostrarValorizado: true, ahora: HOY },
  );
  assert.equal(res.etapa, "finalizado");
});

console.log("viaje-etapa-cambio.spec.ts: OK");
