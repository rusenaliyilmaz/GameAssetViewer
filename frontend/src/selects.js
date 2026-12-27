// Filter <select> population. Current application state is the single
// source of truth: the previous DOM value must never win, or removing a
// filter chip / clearing all filters leaves the control visually set to
// a value that is no longer in state (the round-1 regression).

/** Value a select should show for `currentValue`, or '' if unavailable. */
export function selectValueFor(options, currentValue) {
  const wanted = currentValue || '';
  return options.some((option) => option.value === wanted) ? wanted : '';
}

/**
 * Rebuild `select` from `options` and set it to `currentValue` (the
 * caller's state value), never to whatever the DOM happened to hold
 * before the rebuild. `doc` is injectable so DOM tests can exercise
 * this without a browser; in the app it defaults to the global document.
 */
export function populateSelect(select, options, placeholder, currentValue, doc = globalThis.document) {
  select.innerHTML = '';
  const all = doc.createElement('option');
  all.value = '';
  all.textContent = placeholder;
  select.append(all);
  for (const option of options) {
    const el = doc.createElement('option');
    el.value = option.value;
    el.textContent = option.count != null ? `${option.label} (${option.count})` : option.label;
    select.append(el);
  }
  // Deliberately ignore select.value here: it still holds the pre-rebuild
  // (possibly stale) value. State (`currentValue`) decides.
  select.value = selectValueFor(options, currentValue);
}
