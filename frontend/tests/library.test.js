import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { requestModelThumbnail } from '../src/model-thumbnails.js';
import {
  catalogEnvironment,
  configuredEmbeddingBackend,
  configuredEmbeddingCatalog,
  DEFAULT_EMBEDDING_BACKEND,
  packagedRuntimePython,
  startCatalog,
} from '../electron/backend.js';
import { installLibrary } from '../electron/library.js';
import { initLibraryFolders } from '../src/library-folders.js';
import { cardHtml, previewHtml } from '../src/preview.js';

function setup({ storageInfo = null, changeStorage = null } = {}) {
  const handlers = new Map();
  let cleanup, hook, revealed, selection, result, messageResponse = 1;
  const messages = [];
  const changedStorage = [];
  const requests = [];
  const origin = 'http://127.0.0.1:8765';
  const endpoint = 'http://127.0.0.1:41129';
  const frame = { url: origin + '/?api=' + endpoint };
  const contents = {
    id: 42,
    mainFrame: frame,
    session: {
      webRequest: {
        onBeforeSendHeaders(_, handler) {
          hook = handler;
        },
      },
    },
  };
  const event = { sender: contents, senderFrame: frame };
  installLibrary({
    ipcMain: {
      handle: (key, fn) => handlers.set(key, fn),
      removeHandler: (key) => handlers.delete(key),
    },
    dialog: {
      showOpenDialog: async () => selection,
      showMessageBox: async (_window, options) => {
        messages.push(options);
        return { response: messageResponse };
      },
    },
    shell: {
      showItemInFolder: (path) => {
        revealed = path;
      },
    },
    window: {
      webContents: contents,
      once: (_, fn) => {
        cleanup = fn;
      },
    },
    origin,
    endpoint,
    token: 'test-only',
    storageInfo,
    changeStorage: async (path) => {
      changedStorage.push(path);
      return changeStorage ? changeStorage(path) : { restarting: true, path };
    },
    request: async (url, options) => {
      requests.push({ url, options });
      return Response.json(result ?? {});
    },
  });
  return {
    handlers,
    event,
    requests,
    endpoint,
    messages,
    changedStorage,
    select(value) {
      selection = value;
    },
    setMessageResponse(value) {
      messageResponse = value;
    },
    respond(value) {
      result = value;
    },
    revealed: () => revealed,
    invoke: (key, ...args) => handlers.get('library:' + key)(event, ...args),
    headers: (details) => {
      let headers;
      hook({ requestHeaders: {}, ...details }, (result) => {
        headers = result.requestHeaders;
      });
      return headers;
    },
    cleanup,
  };
}

test('web and demo rendering can start without the desktop bridge', () => {
  assert.equal(initLibraryFolders(), undefined);
});

test('desktop catalog defaults to local Gemma and accepts an explicit backend override', () => {
  assert.equal(DEFAULT_EMBEDDING_BACKEND, 'gemma');
  assert.equal(configuredEmbeddingBackend({}), 'gemma');
  assert.equal(configuredEmbeddingBackend({ ASSETINDEXER_EMBEDDING_BACKEND: 'hash' }), 'hash');
  assert.equal(configuredEmbeddingBackend({ ASSETINDEXER_EMBEDDING_BACKEND: ' GEMMA ' }), 'gemma');
  assert.equal(configuredEmbeddingBackend({ ASSETINDEXER_EMBEDDING_BACKEND: ' OMLX ' }), 'omlx');
  assert.equal(configuredEmbeddingCatalog({}), 'catalog-gemma');
  assert.equal(configuredEmbeddingCatalog({ ASSETINDEXER_EMBEDDING_BACKEND: 'omlx' }), 'catalog-omlx');
  assert.equal(
    packagedRuntimePython('/Applications/AssetIndexer Pilot.app/Contents/Resources'),
    '/Applications/AssetIndexer Pilot.app/Contents/Resources/runtime/bin/python3',
  );
});

test('desktop catalog forwards oMLX settings only through the child environment', () => {
  const apiKey = 'test-omlx-secret';
  const inherited = {
    PATH: '/usr/bin',
    ASSETINDEXER_EMBEDDING_BACKEND: ' OMLX ',
    ASSETINDEXER_EMBEDDING_MODEL: 'embeddinggemma-2-mxfp8',
    ASSETINDEXER_EMBEDDING_DIM: '256',
    ASSETINDEXER_EMBEDDING_BATCH_SIZE: '32',
    ASSETINDEXER_EMBEDDING_BASE_URL: 'http://127.0.0.1:7650/v1',
    ASSETINDEXER_EMBEDDING_API_KEY: apiKey,
    PYTHONHOME: '/wrong/python',
    PYTHONPATH: '/wrong/modules',
    PYTHONDONTWRITEBYTECODE: '0',
  };
  const childEnv = catalogEnvironment({
    token: 'catalog-session-token',
    storage: '/tmp/catalog-omlx',
    origin: 'http://127.0.0.1:8765',
    env: inherited,
  });
  assert.equal(childEnv.ASSETINDEXER_EMBEDDING_BACKEND, 'omlx');
  assert.equal(childEnv.ASSETINDEXER_EMBEDDING_MODEL, 'embeddinggemma-2-mxfp8');
  assert.equal(childEnv.ASSETINDEXER_EMBEDDING_DIM, '256');
  assert.equal(childEnv.ASSETINDEXER_EMBEDDING_BATCH_SIZE, '32');
  assert.equal(childEnv.ASSETINDEXER_EMBEDDING_BASE_URL, inherited.ASSETINDEXER_EMBEDDING_BASE_URL);
  assert.equal(childEnv.ASSETINDEXER_EMBEDDING_API_KEY, apiKey);
  assert.equal(childEnv.ASSETINDEXER_STORAGE_ROOT.includes(apiKey), false);
  assert.equal(childEnv.ASSETINDEXER_EMBEDDING_BASE_URL.includes(apiKey), false);
  assert.equal(childEnv.PYTHONHOME, undefined);
  assert.equal(childEnv.PYTHONPATH, undefined);
  assert.equal(childEnv.PYTHONDONTWRITEBYTECODE, '1');
  assert.equal(childEnv.PYTHONNOUSERSITE, '1');
  assert.equal(inherited.ASSETINDEXER_EMBEDDING_BACKEND, ' OMLX ');
});

test('startCatalog keeps the oMLX key out of argv, URLs and logs', async () => {
  const apiKey = 'start-catalog-secret';
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const child = {
    stdin,
    stdout,
    exitCode: null,
    once() {},
    on() {},
  };
  let captured;
  const seenUrls = [];
  const logged = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const method of Object.keys(original)) {
    console[method] = (...args) => logged.push(args);
  }
  try {
    const catalog = await startCatalog({
      root: '/tmp/asset-workspace',
      storage: '/tmp/catalog-omlx',
      origin: 'http://127.0.0.1:8765',
      env: {
        PATH: '/usr/bin',
        ASSETINDEXER_PYTHON: '/tmp/test-python',
        ASSETINDEXER_EMBEDDING_BACKEND: 'omlx',
        ASSETINDEXER_EMBEDDING_BASE_URL: 'http://127.0.0.1:7650/v1',
        ASSETINDEXER_EMBEDDING_API_KEY: apiKey,
      },
      spawnProcess(command, args, options) {
        captured = { command, args, options };
        queueMicrotask(() => stdout.write('LIBRARY_PORT=45678\n'));
        return child;
      },
      fetchImpl: async (url) => {
        seenUrls.push(String(url));
        return { ok: true };
      },
    });
    assert.equal(catalog.endpoint, 'http://127.0.0.1:45678');
  } finally {
    Object.assign(console, original);
    stdout.end();
    stdin.end();
  }
  assert.equal(captured.command, '/tmp/test-python');
  assert.deepEqual(captured.args, ['-m', 'app.desktop']);
  assert.equal(captured.options.env.ASSETINDEXER_EMBEDDING_BACKEND, 'omlx');
  assert.equal(captured.options.env.ASSETINDEXER_EMBEDDING_API_KEY, apiKey);
  assert.equal(JSON.stringify(captured.args).includes(apiKey), false);
  assert.equal(captured.options.cwd.includes(apiKey), false);
  assert.equal(seenUrls.length, 1);
  assert.equal(seenUrls.some((url) => url.includes(apiKey)), false);
  assert.equal(JSON.stringify(logged).includes(apiKey), false);
});

test('a recovered poll clears a transient poll error without hiding action errors', async () => {
  const elements = [];
  class FakeElement {
    constructor(tag) {
      this.tag = tag;
      this.className = '';
      this.textContent = '';
      this.hidden = false;
      this.dataset = {};
      this.listeners = new Map();
      this.children = [];
      this.open = false;
      elements.push(this);
    }
    append(...children) {
      this.children.push(...children);
    }
    setAttribute(name, value) {
      this[name] = String(value);
    }
    addEventListener(name, listener) {
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
    }
    dispatch(name, event = {}) {
      for (const listener of this.listeners.get(name) ?? []) listener(event);
    }
    focus() {
      document.activeElement = this;
    }
    showModal() {
      this.open = true;
    }
    close() {
      this.open = false;
      this.dispatch('close');
    }
    querySelector() {
      return null;
    }
    contains() {
      return false;
    }
    remove() {
      this.removed = true;
    }
  }
  const controls = new FakeElement('controls');
  const document = {
    activeElement: null,
    body: new FakeElement('body'),
    createElement: (tag) => new FakeElement(tag),
    querySelector: (selector) => (selector === '.header-controls' ? controls : null),
  };
  const timers = new Map();
  let timerId = 0;
  let listCalls = 0;
  let storageChoices = 0;
  const api = {
    list: async () => {
      listCalls += 1;
      if (listCalls === 1) throw new Error('Temporary poll outage');
      return [
        {
          id: 'folder-1',
          name: 'Assets',
          path: '/Volumes/Assets',
          status: 'online',
          count: 1,
          processed: 1,
          errors: 0,
          last_scan: null,
        },
      ];
    },
    add: async () => {
      throw new Error('Folder picker failed');
    },
    reconnect: async () => true,
    rescan: async () => true,
    remove: async () => true,
    storage: async () => ({
      path: '/Volumes/Fast/AssetIndexer Index',
      custom: true,
      locked: false,
      defaultPath: '/tmp/default-index',
    }),
    chooseStorage: async () => {
      storageChoices += 1;
      return { restarting: true, path: '/Volumes/New/AssetIndexer Index' };
    },
  };
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  globalThis.window = { libraryFolders: api, confirm: () => true };
  globalThis.document = document;
  globalThis.setTimeout = (callback) => {
    timerId += 1;
    timers.set(timerId, callback);
    return timerId;
  };
  globalThis.clearTimeout = (id) => timers.delete(id);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  let cleanup;
  try {
    cleanup = initLibraryFolders();
    await flush();

    const error = elements.find((element) => element.className === 'library-error');
    const trigger = elements.find((element) => element.id === 'library-folders-trigger');
    const add = elements.find((element) => element.className === 'button library-add');
    assert.equal(error.hidden, false);
    assert.equal(error.textContent, 'Temporary poll outage');

    trigger.dispatch('click');
    await flush();
    assert.equal(listCalls, 2);
    assert.equal(error.hidden, true);
    assert.equal(error.textContent, '');
    const storagePath = elements.find((element) => element.className === 'library-storage__path');
    const chooseStorage = elements.find((element) => element.className.includes('library-storage__button'));
    assert.equal(storagePath.textContent, '/Volumes/Fast/AssetIndexer Index');
    assert.equal(chooseStorage.disabled, false);
    chooseStorage.dispatch('click');
    await flush();
    assert.equal(storageChoices, 1);
    assert.equal(chooseStorage.disabled, true);
    assert.equal(chooseStorage.textContent, 'Restarting…');
    const rescan = elements.find(
      (element) => element.className === 'button button-secondary library-action',
    );
    assert.match(rescan.title, /appear after you rescan/i);

    add.dispatch('click');
    await flush();
    assert.equal(error.hidden, false);
    assert.equal(error.textContent, 'Folder picker failed');

    const callback = [...timers.values()].at(-1);
    timers.clear();
    callback();
    await flush();
    assert.equal(listCalls, 3);
    assert.equal(error.hidden, false);
    assert.equal(error.textContent, 'Folder picker failed');
  } finally {
    cleanup?.();
    globalThis.window = previous.window;
    globalThis.document = previous.document;
    globalThis.setTimeout = previous.setTimeout;
    globalThis.clearTimeout = previous.clearTimeout;
  }
});

test('only the trusted main frame may initiate folder operations', () => {
  const ctx = setup();
  const list = ctx.handlers.get('library:list');
  assert.throws(() => list({ ...ctx.event, senderFrame: { ...ctx.event.senderFrame } }), /Untrusted/);
  assert.throws(() => list({ ...ctx.event, sender: {} }), /Untrusted/);
  ctx.event.senderFrame.url = 'https://example.org/';
  assert.throws(() => list(ctx.event), /Untrusted/);
  assert.equal(ctx.requests.length, 0);
  ctx.cleanup();
  assert.equal(ctx.handlers.size, 0);
});

test('main process chooses the path and uses IDs for subsequent actions', async () => {
  const ctx = setup();
  ctx.select({ canceled: true });
  assert.equal(await ctx.invoke('add'), null);
  assert.equal(ctx.requests.length, 0);
  ctx.select({ canceled: false, filePaths: ['/picked & selected'] });
  await ctx.invoke('add', '/untrusted');
  assert.deepEqual(JSON.parse(ctx.requests[0].options.body), { path: '/picked & selected' });
  for (const action of ['rescan', 'remove', 'reveal', 'reconnect']) {
    await assert.rejects(ctx.invoke(action, '../file'), /Invalid/);
  }
  assert.equal(ctx.requests.length, 1);
  const id = 'ab'.repeat(32);
  ctx.respond({ path: '/picked & selected/test.obj' });
  await ctx.invoke('reveal', id);
  assert.equal(ctx.revealed(), '/picked & selected/test.obj');
  assert.equal(ctx.requests[1].url, ctx.endpoint + '/api/library/locations/' + id);
  assert.equal(ctx.requests[1].options.redirect, 'error');
  await ctx.invoke('rescan', id.slice(0, 32));
  await ctx.invoke('remove', id.slice(0, 32));
  assert.deepEqual(
    ctx.requests.map((r) => r.options.method),
    ['POST', 'GET', 'POST', 'DELETE'],
  );
});

test('main process selects and persists a custom index folder through a restart', async () => {
  const storageInfo = {
    path: '/tmp/AssetIndexer/Default Index',
    custom: false,
    locked: false,
    defaultPath: '/tmp/AssetIndexer/Default Index',
  };
  const ctx = setup({ storageInfo });
  assert.deepEqual(await ctx.invoke('storage'), storageInfo);
  ctx.respond([{ id: 'folder-1', status: 'online' }]);
  ctx.select({ canceled: false, filePaths: ['/Volumes/Fast/AssetIndexer Index'] });
  assert.deepEqual(await ctx.invoke('chooseStorage'), {
    restarting: true,
    path: '/Volumes/Fast/AssetIndexer Index',
  });
  assert.deepEqual(ctx.changedStorage, ['/Volumes/Fast/AssetIndexer Index']);
  assert.equal(storageInfo.path, '/Volumes/Fast/AssetIndexer Index');
  assert.equal(storageInfo.custom, true);
  assert.match(ctx.messages[0].detail, /existing catalog stays/i);
  assert.deepEqual(await ctx.invoke('storage'), storageInfo);
});

test('index folder cannot change while scans run or when the environment locks it', async () => {
  const storageInfo = {
    path: '/tmp/default-index',
    custom: false,
    locked: false,
    defaultPath: '/tmp/default-index',
  };
  const ctx = setup({ storageInfo });
  ctx.select({ canceled: false, filePaths: ['/tmp/other-index'] });
  ctx.respond([{ id: 'folder-1', status: 'scanning' }]);
  await assert.rejects(ctx.invoke('chooseStorage'), /Wait for active scans/);
  assert.deepEqual(ctx.changedStorage, []);
  storageInfo.locked = true;
  await assert.rejects(ctx.invoke('chooseStorage'), /ASSETINDEXER_STORAGE_ROOT/);
});

test('backend token is attached only to requests by the catalog window to its endpoint', () => {
  const ctx = setup();
  const url = ctx.endpoint + '/api/assets';
  assert.equal(ctx.headers({ webContentsId: 42, url })['X-Library-Token'], 'test-only');
  for (const details of [
    { webContentsId: 41, url },
    { webContentsId: 42, url, frame: {} },
    { webContentsId: 42, url: 'https://example.org/api/assets' },
  ]) {
    assert.deepEqual(ctx.headers(details), {});
  }
});

test('offline linked assets use cached thumbnails without reading originals', async () => {
  const asset = {
    id: 'abc',
    type: 'model_3d',
    name: 'Beech.obj',
    meta: { format: 'obj' },
    linked: true,
    available: false,
    original_url: '/api/assets/abc/original',
    preview_url: '/api/assets/abc/preview',
    preview_content_type: 'image/svg+xml',
  };
  const html = cardHtml(asset);
  assert.match(html, /Offline/);
  assert.doesNotMatch(html, /\/original/);
  const cached = await requestModelThumbnail(asset, asset.original_url, {
    cache: { get: async () => 'cached', getOrCreate: () => assert.fail('offline original read') },
    renderer: { render: () => assert.fail('offline renderer') },
  });
  assert.equal(cached, 'cached');
  assert.doesNotMatch(previewHtml(asset, '', asset.preview_url), /data-model-viewer/);
});
