const POLL_MS = 2000;
const STATUS_LABELS = {
  online: 'Online',
  offline: 'Offline',
  scanning: 'Scanning',
  queued: 'Queued',
  error: 'Error',
};
function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}
function statRow(parent, label) {
  const wrap = make('div'),
    term = make('dt', '', label),
    value = make('dd', '', '—');
  wrap.append(term, value);
  parent.append(wrap);
  return value;
}
export function initLibraryFolders(onChange = () => {}) {
  if (typeof window === 'undefined' || !window.libraryFolders) return undefined;
  const api = window.libraryFolders;
  if (typeof api.list !== 'function') return undefined;
  const controls = document.querySelector('.header-controls');
  if (!controls || controls.querySelector('.library-folders-trigger')) return undefined;
  const state = {
    open: false,
    busy: false,
    timer: null,
    inFlight: null,
    disposed: false,
    rows: new Map(),
    pending: new Set(),
    previous: new Map(),
    errorSource: null,
    storage: null,
    indexing: 0,
    restarting: false,
  };
  const notify = () => {
    if (!state.disposed) onChange();
  };
  const trigger = make('button', 'button library-folders-trigger', 'Library folders');
  trigger.type = 'button';
  trigger.id = 'library-folders-trigger';
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-controls', 'library-folders-dialog');
  controls.append(trigger);
  const demo = document.querySelector('#demo-toggle');
  function syncMode() {
    trigger.hidden = Boolean(demo?.checked);
  }
  demo?.addEventListener('change', syncMode);
  syncMode();
  const dialog = make('dialog', 'library-dialog');
  dialog.id = 'library-folders-dialog';
  dialog.setAttribute('aria-labelledby', 'library-folders-title');
  function openDialog() {
    try {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    } catch {
      dialog.setAttribute('open', '');
    }
  }
  function closeDialog() {
    try {
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute?.('open');
    } catch {
      dialog.removeAttribute?.('open');
    }
  }
  dialog.setAttribute('aria-describedby', 'library-folders-description');
  const head = make('div', 'library-dialog__head'),
    titleBlock = make('div');
  const eyebrow = make('p', 'library-eyebrow', 'Asset index');
  const title = make('h2', '', 'Library folders');
  const description = make(
    'p',
    'library-dialog__description',
    'Index files where they are. Search and cached previews stay on this Mac when a drive is offline.',
  );
  title.id = 'library-folders-title';
  description.id = 'library-folders-description';
  titleBlock.append(eyebrow, title, description);
  const close = make('button', 'library-close', '×');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close library folders');
  close.addEventListener('click', () => closeDialog());
  head.append(titleBlock, close);
  const body = make('div', 'library-dialog__body'),
    error = make('p', 'library-error', ''),
    list = make('ul', 'library-list');
  const storageSection = make('section', 'library-storage');
  storageSection.setAttribute('aria-labelledby', 'library-storage-title');
  const storageInfo = make('div', 'library-storage__info');
  const storageTitle = make('h3', 'library-storage__title', 'Index folder');
  storageTitle.id = 'library-storage-title';
  const storagePath = make('p', 'library-storage__path', 'Loading…');
  const storageNote = make(
    'p',
    'library-storage__note',
    'Catalog database, vectors, and previews are stored here. Your original assets stay in place. Changing it restarts AssetIndexer.',
  );
  storageInfo.append(storageTitle, storagePath, storageNote);
  const chooseStorageButton = make(
    'button',
    'button button-secondary library-storage__button',
    'Choose folder…',
  );
  chooseStorageButton.type = 'button';
  storageSection.append(storageInfo, chooseStorageButton);
  storageSection.hidden = typeof api.storage !== 'function';
  const empty = make(
    'p',
    'library-empty',
    'Choose a folder on this Mac or a connected drive to get started.',
  );
  error.setAttribute('role', 'alert');
  error.hidden = true;
  empty.hidden = true;
  list.setAttribute('aria-label', 'Indexed folders');
  body.append(error, storageSection, list, empty);
  const foot = make('div', 'library-dialog__foot');
  const note = make(
    'p',
    'library-cache-note',
    'Removing a folder only unlinks it from this library; files are never deleted.',
  );
  const add = make('button', 'button library-add', 'Add folder…');
  add.type = 'button';
  foot.append(note, add);
  dialog.append(head, body, foot);
  function showError(problem, source = 'action') {
    state.errorSource = source;
    const message =
      problem instanceof Error
        ? problem.message
        : String(problem?.message || problem || 'Library folders are unavailable.');
    error.textContent = message;
    error.hidden = false;
  }
  function clearError() {
    state.errorSource = null;
    error.hidden = true;
    error.textContent = '';
  }
  function statusLabel(status) {
    return STATUS_LABELS[status] || 'Unknown';
  }

  function setBusy(value) {
    state.busy = value;
    dialog.setAttribute('aria-busy', String(value));
    add.setAttribute('aria-disabled', String(value));
    for (const refs of state.rows.values())
      refs.actions.forEach((button) => button.setAttribute('aria-disabled', String(value)));
    syncStorageControl();
    schedulePoll();
  }
  function syncStorageControl() {
    const unavailable = typeof api.storage !== 'function' || !state.storage;
    const locked = Boolean(state.storage?.locked);
    const blocked = unavailable || locked || state.busy || state.restarting || state.indexing > 0;
    chooseStorageButton.disabled = blocked;
    chooseStorageButton.setAttribute('aria-disabled', String(blocked));
    chooseStorageButton.title = state.restarting
      ? 'Restarting AssetIndexer…'
      : locked
        ? 'Controlled by ASSETINDEXER_STORAGE_ROOT.'
        : state.indexing > 0
          ? 'Wait for all scans to finish before changing the index folder.'
          : '';
  }
  function updateStorage(info) {
    state.storage = info || null;
    storageSection.hidden = typeof api.storage !== 'function' || !info;
    storagePath.textContent = info?.path || 'Unavailable';
    storagePath.title = info?.path || '';
    storageNote.textContent = info?.locked
      ? 'This location is set by ASSETINDEXER_STORAGE_ROOT. Catalog database, vectors, and previews are stored here.'
      : 'Catalog database, vectors, and previews are stored here. Your original assets stay in place. Changing it restarts AssetIndexer.';
    syncStorageControl();
  }
  function schedulePoll() {
    if (state.disposed) return;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    const idle =
      !state.open &&
      !state.busy &&
      !state.pending.size &&
      !Array.from(state.previous.values()).some(isScanning);
    if (idle && !state.rows.size) return;
    state.timer = setTimeout(
      () => {
        state.timer = null;
        load();
      },
      idle ? 15000 : POLL_MS,
    );
  }
  function createRow(folder) {
    const row = make('li', 'library-folder');
    row.dataset.folderId = String(folder.id);
    const top = make('div', 'library-folder__top'),
      info = make('div', 'library-folder__info');
    const name = make('h3', 'library-folder__name', folder.name || 'Untitled folder');
    const path = make('p', 'library-folder__path', folder.path || ''),
      status = make('span', 'library-status', '');
    info.append(name, path);
    top.append(info, status);
    const stats = make('dl', 'library-folder__stats');
    const count = statRow(stats, 'Assets'),
      processed = statRow(stats, 'Processed');
    const errors = statRow(stats, 'Errors'),
      last = statRow(stats, 'Last scan');
    const cache = make('p', 'library-cache', ''),
      actions = make('div', 'library-folder__actions');
    const rescan = make('button', 'button button-secondary library-action', 'Rescan');
    const remove = make('button', 'button library-action library-remove', 'Remove');
    rescan.type = 'button';
    remove.type = 'button';
    actions.append(rescan, remove);
    row.append(top, stats, cache, actions);
    const refs = {
      id: folder.id,
      row,
      name,
      path,
      status,
      count,
      processed,
      errors,
      last,
      cache,
      actions: [rescan, remove],
      folder,
    };
    rescan.addEventListener('click', () => rescanFolder(refs.id));
    remove.addEventListener('click', () => removeFolder(refs.id));
    return refs;
  }
  function updateRow(refs, folder) {
    refs.folder = folder;
    refs.row.dataset.status = folder.status || 'unknown';
    refs.name.textContent = folder.name || 'Untitled folder';
    refs.path.textContent = folder.path || '';
    refs.status.textContent = statusLabel(folder.status);
    refs.status.dataset.status = folder.status || '';
    refs.count.textContent = Number(folder.count || 0).toLocaleString();
    refs.processed.textContent = isScanning(folder.status)
      ? Number(folder.processed || 0).toLocaleString()
      : '—';
    refs.errors.textContent = String(folder.errors ?? '—');
    refs.last.textContent = folder.last_scan ? new Date(folder.last_scan).toLocaleString() : 'Never';
    const offline = folder.status === 'offline',
      failed = folder.status === 'error';
    refs.cache.hidden = !(offline || failed);
    refs.cache.textContent = offline
      ? `Offline — cached search results remain available${folder.count != null ? ` (${folder.count} assets)` : ''}.`
      : folder.message || 'Some files could not be indexed. Check permissions and rescan.';
    const action = offline ? 'Reconnect…' : 'Rescan';
    refs.actions[0].textContent = action;
    refs.actions[0].disabled = isScanning(folder.status);
    refs.actions[0].title = offline
      ? 'Choose the folder again if the drive is connected at a new path.'
      : 'Check for changes. Edits made while the folder stays connected appear after you rescan.';
    refs.actions[0].setAttribute('aria-label', action + ' ' + folder.name);
    refs.actions[1].setAttribute('aria-label', 'Remove ' + folder.name);
  }
  function isScanning(status) {
    return status === 'scanning' || status === 'queued';
  }
  function updateRows(folders) {
    const disconnected = folders.filter((folder) => folder.status === 'offline').length;
    const indexing = folders.filter((folder) => isScanning(folder.status)).length;
    state.indexing = indexing;
    syncStorageControl();
    trigger.textContent =
      'Library folders' +
      (indexing ? ' · Scanning' : disconnected ? ' · ' + disconnected + ' offline' : '');
    empty.hidden = folders.length > 0;
    const seen = new Set();
    let scansFinished = false;
    for (const folder of folders) {
      const id = String(folder.id);
      seen.add(id);
      let refs = state.rows.get(id);
      if (!refs) {
        refs = createRow(folder);
        state.rows.set(id, refs);
        list.append(refs.row);
      }
      updateRow(refs, folder);
      refs.actions[1].disabled = indexing > 0;
      refs.actions[1].title = indexing ? 'Wait for all scans to finish.' : '';
      const wasBusy = state.previous.get(id);
      const busyNow = isScanning(folder.status);
      if ((isScanning(wasBusy) && !busyNow) || (wasBusy && wasBusy !== folder.status && !busyNow))
        scansFinished = true;
      if (state.pending.has(id) && !busyNow) {
        state.pending.delete(id);
        scansFinished = true;
      }
      if (
        wasBusy === 'offline' &&
        ['online', 'error'].includes(folder.status) &&
        !state.pending.has(id)
      ) {
        state.pending.add(id);
        api.rescan(id).catch((error) => {
          state.pending.delete(id);
          showError(error, 'poll');
        });
      }
      state.previous.set(id, folder.status);
    }
    for (const [id, refs] of state.rows) {
      if (seen.has(id)) continue;
      if (refs.row.contains(document.activeElement)) add.focus();
      refs.row.remove();
      state.rows.delete(id);
      state.pending.delete(id);
      state.previous.delete(id);
    }
    for (const id of state.pending) if (!seen.has(id)) state.pending.delete(id);
    return scansFinished;
  }
  function load({ silent = false } = {}) {
    if (state.disposed) return null;
    if (state.inFlight) return state.inFlight;
    state.inFlight = (async () => {
      try {
        const [folders, storage] = await Promise.all([
          api.list(),
          typeof api.storage === 'function' ? api.storage() : Promise.resolve(null),
        ]);
        if (state.disposed) return null;
        if (!Array.isArray(folders)) throw new Error('Library folders returned an invalid list.');
        updateStorage(storage);
        if (state.errorSource === 'poll') clearError();
        const scansFinished = updateRows(folders);
        if (!silent && scansFinished) notify();
        return { folders, scansFinished };
      } catch (problem) {
        showError(problem, 'poll');
        return null;
      } finally {
        state.inFlight = null;
        schedulePoll();
      }
    })();
    return state.inFlight;
  }
  async function refresh(options = {}) {
    if (state.inFlight) await state.inFlight;
    return load(options);
  }
  async function addFolder() {
    if (state.busy) return;
    setBusy(true);
    clearError();
    try {
      const result = await api.add();
      if (result === null) return;
      if (result !== true) throw new Error('Could not add the folder.');
      await refresh({ silent: true });
      notify();
    } catch (problem) {
      showError(problem);
    } finally {
      setBusy(false);
    }
  }
  async function rescanFolder(id) {
    if (state.busy) return;
    setBusy(true);
    clearError();
    try {
      const offline = state.rows.get(String(id))?.folder.status === 'offline';
      const result = await (offline ? api.reconnect(id) : api.rescan(id));
      if (result === null) return;
      if (result !== true) throw new Error('Could not start a rescan.');
      state.pending.add(String(id));
      const resultList = await refresh({ silent: true });
      if (resultList?.scansFinished) notify();
    } catch (problem) {
      state.pending.delete(String(id));
      showError(problem);
    } finally {
      setBusy(false);
    }
  }
  async function removeFolder(id) {
    if (state.busy) return;
    const refs = state.rows.get(String(id));
    const name = refs?.folder?.name || 'this folder';
    try {
      if (
        !window.confirm(
          `Remove ${name}? This only unlinks the folder from AssetIndexer; files are never deleted.`,
        )
      )
        return;
    } catch {
      return;
    }
    setBusy(true);
    clearError();
    try {
      const result = await api.remove(id);
      if (result !== true) throw new Error('Could not remove the folder.');
      state.pending.delete(String(id));
      await refresh({ silent: true });
      notify();
    } catch (problem) {
      showError(problem);
    } finally {
      setBusy(false);
    }
  }
  async function chooseIndexFolder() {
    if (state.busy || state.restarting || state.storage?.locked) return;
    setBusy(true);
    clearError();
    try {
      const result = await api.chooseStorage();
      if (result === null) return;
      if (result?.restarting) {
        state.restarting = true;
        chooseStorageButton.textContent = 'Restarting…';
      }
    } catch (problem) {
      showError(problem);
    } finally {
      setBusy(false);
    }
  }
  load({ silent: true });
  trigger.addEventListener('click', () => {
    if (state.open) return;
    state.open = true;
    openDialog();
    clearError();
    add.focus();
    load({ silent: true });
    schedulePoll();
  });
  dialog.addEventListener('close', () => {
    state.open = false;
    schedulePoll();
    trigger.focus();
  });
  add.addEventListener('click', addFolder);
  chooseStorageButton.addEventListener('click', chooseIndexFolder);
  document.body.append(dialog);
  return () => {
    state.disposed = true;
    if (state.timer) clearTimeout(state.timer);
    if (dialog.open) closeDialog();
    demo?.removeEventListener('change', syncMode);
    trigger.remove();
    dialog.remove();
  };
}
