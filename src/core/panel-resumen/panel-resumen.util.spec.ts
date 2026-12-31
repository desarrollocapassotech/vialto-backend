/**
 * Pruebas del resumen para el panel general de CapassoTech.
 * Ejecutar: npm run test:panel-resumen
 */
import * as assert from 'node:assert/strict';
import { claveValida, inicioDelMesAr, peorNivel, versionDelDeploy } from './panel-resumen.util';

const clave = 'x'.repeat(40);

// Solo la clave configurada
assert.equal(claveValida(`Bearer ${clave}`, clave), true);
assert.equal(claveValida(`Bearer ${clave}y`, clave), false);
assert.equal(claveValida(clave, clave), false);
assert.equal(claveValida(undefined, clave), false);
// Sin clave configurada, o corta, no entra nadie
assert.equal(claveValida('Bearer ', undefined), false);
assert.equal(claveValida('Bearer corta', 'corta'), false);

// El nivel general es el peor
assert.equal(peorNivel([]), 'ok');
assert.equal(peorNivel([{ id: 'a', nombre: 'A', nivel: 'ok' }, { id: 'b', nombre: 'B', nivel: 'aviso' }]), 'aviso');
assert.equal(peorNivel([{ id: 'a', nombre: 'A', nivel: 'caido' }, { id: 'b', nombre: 'B', nivel: 'aviso' }]), 'caido');

// El mes en hora de Argentina: el 1/1 a la 01:00 UTC todavía es 31/12
assert.equal(inicioDelMesAr(new Date('2027-01-01T01:00:00Z')).toISOString(), '2026-12-01T03:00:00.000Z');
assert.equal(inicioDelMesAr(new Date('2027-01-01T04:00:00Z')).toISOString(), '2027-01-01T03:00:00.000Z');

// Versión desde las variables de Render
const arranque = new Date('2026-12-31T10:00:00Z');
assert.deepEqual(versionDelDeploy({ RENDER_GIT_COMMIT: 'abcdef1234567', RENDER_GIT_BRANCH: 'main' }, arranque), {
  commit: 'abcdef1',
  rama: 'main',
  desplegadoEn: '2026-12-31T10:00:00.000Z',
});
assert.equal(versionDelDeploy({}, arranque).commit, null);

console.log('panel-resumen: ok');
