/**
 * Pruebas de la prueba gratis (autoservicio): solo lectura, mails de la prueba y UTMs.
 * Ejecutar: npm run test:autoservicio
 */
import * as assert from 'node:assert/strict';
import {
  diasRestantes,
  estaEnSoloLectura,
  limpiarUtm,
  mailPruebaPendiente,
  sumarDias,
} from './autoservicio.constants';

const ahora = new Date('2026-12-15T15:00:00Z');

// Solo lectura
assert.equal(estaEnSoloLectura(null, ahora), false);
assert.equal(estaEnSoloLectura({ estadoSuscripcion: 'ACTIVE' }, ahora), false);
assert.equal(estaEnSoloLectura({ estadoSuscripcion: 'PAST_DUE' }, ahora), false);
assert.equal(estaEnSoloLectura({ estadoSuscripcion: 'CANCELED' }, ahora), true);
assert.equal(estaEnSoloLectura({ estadoSuscripcion: 'TRIAL', trialEndsAt: sumarDias(ahora, 1) }, ahora), false);
assert.equal(estaEnSoloLectura({ estadoSuscripcion: 'TRIAL', trialEndsAt: sumarDias(ahora, -1) }, ahora), true);
assert.equal(estaEnSoloLectura({ estadoSuscripcion: 'TRIAL', trialEndsAt: null }, ahora), true);

// Días restantes
assert.equal(diasRestantes(sumarDias(ahora, 14), ahora), 14);
assert.equal(diasRestantes(sumarDias(ahora, -3), ahora), 0);

// Mails de la prueba
const alta = sumarDias(ahora, -0.5);
assert.equal(mailPruebaPendiente(alta, [], ahora), null, 'antes del día 1 no se manda nada');
assert.equal(mailPruebaPendiente(sumarDias(ahora, -1), [], ahora), 'dia1');
assert.equal(mailPruebaPendiente(sumarDias(ahora, -1), ['dia1'], ahora), null);
assert.equal(mailPruebaPendiente(sumarDias(ahora, -4), [], ahora), 'dia3', 'si se juntaron, solo el último');
assert.equal(mailPruebaPendiente(sumarDias(ahora, -10), ['dia1', 'dia3'], ahora), 'dia10');
assert.equal(mailPruebaPendiente(sumarDias(ahora, -12), ['dia1', 'dia3', 'dia10'], ahora), null);

// UTMs
assert.equal(limpiarUtm(null), null);
assert.equal(limpiarUtm({ otra: 'x' }), null);
assert.deepEqual(limpiarUtm({ utm_source: ' ig ', utm_campaign: 'comb', foo: 'bar', utm_term: 3 }), {
  utm_source: 'ig',
  utm_campaign: 'comb',
});

console.log('autoservicio: OK');
