import test from 'node:test';
import assert from 'node:assert/strict';
import { populateSelect, selectValueFor } from '../src/selects.js';
import { clearFilters, normalizeFilters } from '../src/filters.js';

// Minimal DOM stand-ins sufficient for populateSelect: a select whose
// `value` behaves like a real one (a value not among its options reads
// back as ''), and a document.createElement('option') factory. This
// exercises the real populateSelect the app uses, including the
// stale-DOM-value regression, without needing a browser / jsdom.

class FakeOption {
  constructor() { this.value = ''; this.textContent = ''; }
}

class FakeSelect {
  constructor() { this.children = []; this._value = ''; }
  set innerHTML(html) {
    assert.equal(html, '');
    this.children = [];
    this._value = '';
  }
  append(el) { this.children.push(el); }
  set value(next) { this._value = String(next ?? ''); }
  get value() {
    if (this._value === '') return '';
    return this.children.some((child) => child.value === this._value) ? this._value : '';
  }
  get options() { return this.children; }
}

const fakeDocument = { createElement: (tag) => {
  assert.equal(tag, 'option');
  return new FakeOption();
} };

const TYPES = [
  { value: 'sprite', label: 'sprite' },
  { value: 'sfx', label: 'sfx' },
  { value: 'model_3d', label: 'model_3d' },
];

function populate(select, currentValue) {
  populateSelect(select, TYPES, 'All types', currentValue, fakeDocument);
  return select;
}

test('populateSelect sets the state value, ignoring a stale DOM value', () => {
  const select = new FakeSelect();
  populate(select, 'sprite');
  assert.equal(select.value, 'sprite');
  // Simulate the old DOM still holding the removed value when the
  // chip handler re-renders with state.type === ''.
  select.value = 'sprite';
  populate(select, '');
  assert.equal(select.value, '', 'chip removal must clear the control');
  assert.equal(select.children[0].value, '');
  assert.equal(select.children[0].textContent, 'All types');
});

test('chip removal: re-populating from cleared state clears the select', () => {
  const select = populate(new FakeSelect(), 'sprite');
  assert.equal(select.value, 'sprite');
  // Chip handler: state.filters = { ...state.filters, type: '' } then renderFacets().
  const cleared = { ...normalizeFilters({ type: 'sprite', style: 'Pixel Art' }), type: '' };
  populate(select, cleared.type);
  assert.equal(select.value, '');
});

test('clear-all: every select follows cleared state, not its old DOM value', () => {
  const typeSelect = populate(new FakeSelect(), 'sfx');
  const styles = [{ value: 'Pixel Art', label: 'Pixel Art' }, { value: 'PBR', label: 'PBR' }];
  const styleSelect = new FakeSelect();
  populateSelect(styleSelect, styles, 'All styles', 'Pixel Art', fakeDocument);
  assert.equal(typeSelect.value, 'sfx');
  assert.equal(styleSelect.value, 'Pixel Art');

  const cleared = clearFilters(normalizeFilters({ type: 'sfx', style: 'Pixel Art', q: 'knight' }));
  assert.equal(cleared.type, '');
  assert.equal(cleared.style, '');
  assert.equal(cleared.q, '', 'clear-filters also clears a query-only search');
  populateSelect(typeSelect, TYPES, 'All types', cleared.type, fakeDocument);
  populateSelect(styleSelect, styles, 'All styles', cleared.style, fakeDocument);
  assert.equal(typeSelect.value, '');
  assert.equal(styleSelect.value, '');
});

test('populateSelect retains a state value still present in refreshed options', () => {
  const select = new FakeSelect();
  select.value = '';
  populate(select, 'model_3d');
  assert.equal(select.value, 'model_3d');
  // Facet refresh that drops the value resets to the placeholder.
  populateSelect(select, [{ value: 'sprite', label: 'sprite' }], 'All types', 'model_3d', fakeDocument);
  assert.equal(select.value, '');
});

test('selectValueFor is state-driven', () => {
  assert.equal(selectValueFor(TYPES, 'sfx'), 'sfx');
  assert.equal(selectValueFor(TYPES, ''), '');
  assert.equal(selectValueFor(TYPES, 'bogus'), '');
  assert.equal(selectValueFor(TYPES, undefined), '');
});

test('populateSelect renders counts in option labels', () => {
  const select = new FakeSelect();
  populateSelect(select, [{ value: 'Unity', label: 'Unity', count: 3 }], 'All engines', 'Unity', fakeDocument);
  assert.equal(select.children[1].textContent, 'Unity (3)');
  assert.equal(select.value, 'Unity');
});
