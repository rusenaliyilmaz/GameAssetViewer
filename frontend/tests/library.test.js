import assert from 'node:assert/strict';
import test from 'node:test';
import { requestModelThumbnail } from '../src/model-thumbnails.js';
import { installLibrary } from '../electron/library.js';
import { initLibraryFolders } from '../src/library-folders.js';
import { cardHtml, previewHtml } from '../src/preview.js';

function setup() {
  const handlers = new Map();
  let cleanup, hook, revealed, selection, result;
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
    dialog: { showOpenDialog: async () => selection },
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
    select(value) {
      selection = value;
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
