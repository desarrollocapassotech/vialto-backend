/**
 * Pruebas unitarias de observaciones en liquidaciones: normalización y validación de DTOs.
 * Ejecutar: npx ts-node --transpile-only src/modules/liquidaciones-arca/liquidacion-observaciones.spec.ts
 */
import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { normalizarObservacionesFactura } from '../../shared/util/factura-observaciones.util';
import { CreateLiquidacionDto } from './dto/create-liquidacion.dto';
import { UpdateLiquidacionDto } from './dto/update-liquidacion.dto';

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`✓ ${name}`);
  } catch (e) {
    console.error(`✗ ${name}`);
    throw e;
  }
}

test('normalizarObservacionesFactura descarta vacíos y colapsa espacios', () => {
  assert.deepEqual(normalizarObservacionesFactura(undefined), []);
  assert.deepEqual(normalizarObservacionesFactura(null), []);
  assert.deepEqual(
    normalizarObservacionesFactura(['   ', '  Pago   a  30 días ', '', '\tOrden 42\n']),
    ['Pago a 30 días', 'Orden 42'],
  );
});

test('CreateLiquidacionDto acepta omitido o hasta 20 observaciones de hasta 300 caracteres', () => {
  const sinObs = plainToInstance(CreateLiquidacionDto, {
    transportistaId: 'tr-1',
    periodoDesde: '2026-12-01',
    periodoHasta: '2026-12-10',
    viajeIds: ['v-1'],
  });
  assert.equal(validateSync(sinObs).length, 0);

  const conObs = plainToInstance(CreateLiquidacionDto, {
    transportistaId: 'tr-1',
    periodoDesde: '2026-12-01',
    periodoHasta: '2026-12-10',
    viajeIds: ['v-1'],
    observaciones: Array.from({ length: 20 }, (_, i) => `Obs ${i + 1}`),
  });
  assert.equal(validateSync(conObs).length, 0);
});

test('CreateLiquidacionDto y UpdateLiquidacionDto rechazan más de 20 observaciones o > 300 chars', () => {
  const muchas = plainToInstance(CreateLiquidacionDto, {
    transportistaId: 'tr-1',
    periodoDesde: '2026-12-01',
    periodoHasta: '2026-12-10',
    viajeIds: ['v-1'],
    observaciones: Array.from({ length: 21 }, (_, i) => `Obs ${i + 1}`),
  });
  assert.ok(validateSync(muchas).some((e) => e.property === 'observaciones'));

  const larga = plainToInstance(UpdateLiquidacionDto, {
    observaciones: ['x'.repeat(301)],
  });
  assert.ok(validateSync(larga).some((e) => e.property === 'observaciones'));

  const noString = plainToInstance(UpdateLiquidacionDto, {
    observaciones: [123 as unknown as string],
  });
  assert.ok(validateSync(noString).some((e) => e.property === 'observaciones'));
});

console.log('liquidacion-observaciones.spec.ts: OK');
