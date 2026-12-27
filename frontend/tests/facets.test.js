import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeFacets } from '../src/facets.js';

test('normalizeFacets accepts strings, value objects and pack objects', () => {
  const facets = normalizeFacets({
    types: ['sprite', 'sprite', 'model_3d'],
    styles: [{ value: 'Pixel Art', label: 'Pixel Art' }],
    creators: [{ id: 'u1', name: 'Ava Park' }],
    engines: { Unity: 3, Godot: 1 },
    perspectives: ['side', 'diagonal', 'none'],
    packs: [{ id: 'p1', name: 'Critters' }, 'Backdrops'],
  });
  assert.deepEqual(facets.types.map((t) => t.value), ['sprite', 'model_3d']);
  assert.equal(facets.styles[0].value, 'Pixel Art');
  assert.equal(facets.creators[0].label, 'Ava Park');
  assert.equal(facets.engines[0].count, 3);
  assert.deepEqual(facets.perspectives.map((p) => p.value), ['side', 'none']);
  assert.deepEqual(facets.packs[0], { value: 'Critters', label: 'Critters' });
});

test('normalizeFacets falls back to contract lists when empty or missing', () => {
  const facets = normalizeFacets(null);
  assert.equal(facets.types.length, 10);
  assert.equal(facets.perspectives.length, 5);
  assert.deepEqual(facets.styles, []);
});
