import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildQueryParams, filtersFromSearchParams, filtersToSearchString, normalizeFilters,
  activeFilterCount, hasActiveFilters, clearFilters, DEFAULT_FILTERS,
} from '../src/filters.js';

test('normalizeFilters drops unknown types/perspectives and bad sizes', () => {
  assert.deepEqual(normalizeFilters({ type: 'bogus', perspective: 'diagonal', min_size: '-5', q: '  knight ' }), {
    ...DEFAULT_FILTERS, q: 'knight',
  });
  assert.equal(normalizeFilters({ min_size: '12.9' }).min_size, '12');
});

test('buildQueryParams includes only set fields plus pagination', () => {
  const params = buildQueryParams(
    { q: 'knight', type: 'model_3d', style: '', min_size: '1000' },
    { limit: 24, offset: 48 },
  );
  assert.deepEqual([...params.entries()], [
    ['q', 'knight'], ['type', 'model_3d'], ['min_size', '1000'], ['limit', '24'], ['offset', '48'],
  ]);
  assert.equal(buildQueryParams({}).toString(), '');
});

test('URL round-trip preserves filters and extra params', () => {
  const text = filtersToSearchString({ q: 'slime', pack: 'Critters' }, { demo: '1' });
  assert.equal(text, '?q=slime&pack=Critters&demo=1');
  assert.deepEqual(filtersFromSearchParams(text), { ...DEFAULT_FILTERS, q: 'slime', pack: 'Critters' });
  assert.deepEqual(filtersFromSearchParams(''), { ...DEFAULT_FILTERS });
});

test('activeFilterCount excludes the free-text query', () => {
  assert.equal(activeFilterCount({ q: 'x', type: 'sprite', pack: 'Critters' }), 2);
  assert.equal(hasActiveFilters({ q: 'x' }), true);
  assert.equal(hasActiveFilters({}), false);
  assert.deepEqual(clearFilters({ q: 'x', type: 'sprite' }, { keepQuery: true }), { ...DEFAULT_FILTERS, q: 'x' });
  assert.deepEqual(clearFilters({ q: 'knight' }), DEFAULT_FILTERS);
});
