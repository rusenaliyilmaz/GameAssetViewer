import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MODEL_THUMBNAIL_CACHE_VERSION,
  createModelThumbnailCache,
  modelThumbnailCacheKey,
} from '../src/model-thumbnail-cache.js';

const PNG_A = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
const PNG_B = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/5ncLrgAAAABJRU5ErkJggg==';

// ---------------------------------------------------------------------------
// Fake IndexedDB (request-based, like the real API)
// ---------------------------------------------------------------------------

class FakeRequest {
  constructor() {
    this.result = undefined;
    this.error = null;
    this.onsuccess = null;
    this.onerror = null;
    this.onupgradeneeded = null;
    this.onabort = null;
  }

  succeed(result) {
    this.result = result;
    queueMicrotask(() => this.onsuccess?.({ target: this }));
  }

  fail(error) {
    this.error = error;
    queueMicrotask(() => this.onerror?.({ target: this }));
  }
}

class FakeObjectStore {
  constructor(backing) {
    this._backing = backing;
  }

  get(key) {
    const request = new FakeRequest();
    const value = this._backing.get(key);
    queueMicrotask(() => request.succeed(value));
    return request;
  }

  put(value, key) {
    const request = new FakeRequest();
    this._backing.set(key, value);
    queueMicrotask(() => request.succeed(key));
    return request;
  }

  delete(key) {
    const request = new FakeRequest();
    this._backing.delete(key);
    queueMicrotask(() => request.succeed(undefined));
    return request;
  }

  clear() {
    const request = new FakeRequest();
    this._backing.clear();
    queueMicrotask(() => request.succeed(undefined));
    return request;
  }
}

class FakeDB {
  constructor(backing) {
    this._backing = backing;
    this.createdStores = [];
    this.objectStoreNames = {
      contains: (name) => this.createdStores.includes(name),
    };
  }

  createObjectStore(name) {
    if (!this.createdStores.includes(name)) this.createdStores.push(name);
    return new FakeObjectStore(this._backing);
  }

  transaction(name) {
    assert.equal(name, 'thumbnails');
    return {
      objectStore: (storeName) => {
        assert.equal(storeName, 'thumbnails');
        return new FakeObjectStore(this._backing);
      },
    };
  }
}

class FakeIndexedDB {
  constructor(backing = new Map()) {
    this.backing = backing;
    this.openCalls = [];
    this.db = new FakeDB(backing);
    this._upgraded = false;
  }

  open(name, version) {
    this.openCalls.push({ name, version });
    const request = new FakeRequest();
    const db = this.db;
    queueMicrotask(() => {
      if (!this._upgraded) {
        this._upgraded = true;
        request.onupgradeneeded?.({ target: { result: db } });
      }
      request.succeed(db);
    });
    return request;
  }
}

class ThrowingIndexedDB {
  open() {
    throw new Error('IndexedDB unavailable');
  }
}

class ErroringIndexedDB {
  open() {
    const request = new FakeRequest();
    queueMicrotask(() => request.fail(new Error('IndexedDB open failed')));
    return request;
  }
}

function delayed(value, ms = 10) {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

// ---------------------------------------------------------------------------
// Key derivation
// ---------------------------------------------------------------------------

test('MODEL_THUMBNAIL_CACHE_VERSION is a non-empty string', () => {
  assert.equal(typeof MODEL_THUMBNAIL_CACHE_VERSION, 'string');
  assert.ok(MODEL_THUMBNAIL_CACHE_VERSION.length > 0);
});

test('key is stable and ignores mutable metadata', () => {
  const base = {
    content_hash: 'abc123',
    id: '42',
    name: 'Hero',
    description: 'first',
    meta: { format: 'FBX' },
  };
  const renamed = { ...base, name: 'Renamed', description: 'changed', id: '42' };
  assert.equal(modelThumbnailCacheKey(base), modelThumbnailCacheKey(renamed));
  // content_hash wins over id: changing id alone does not change the key.
  assert.equal(
    modelThumbnailCacheKey(base),
    modelThumbnailCacheKey({ ...base, id: '999' }),
  );
});

test('key includes content hash, normalised format and version', () => {
  const key = modelThumbnailCacheKey({ content_hash: 'abc123', meta: { format: 'FBX' } });
  assert.ok(key.includes('abc123'));
  assert.ok(key.includes('fbx'));
  assert.ok(key.includes(MODEL_THUMBNAIL_CACHE_VERSION));
  assert.notEqual(
    key,
    modelThumbnailCacheKey({ content_hash: 'other', meta: { format: 'FBX' } }),
  );
  assert.notEqual(
    key,
    modelThumbnailCacheKey({ content_hash: 'abc123', meta: { format: 'obj' } }),
  );
  assert.notEqual(
    key,
    modelThumbnailCacheKey({ content_hash: 'abc123', meta: { format: 'FBX' } }, '', 'v999'),
  );
});

test('format is normalised from metadata spellings and URL extensions', () => {
  const byMeta = (format) =>
    modelThumbnailCacheKey({ content_hash: 'h', meta: { format } });
  assert.equal(byMeta('GLB'), byMeta('.glb'));
  assert.equal(byMeta('glb'), byMeta('model/gltf-binary'));
  assert.equal(byMeta('glTF'), byMeta('gltf'));

  const fromUrl = modelThumbnailCacheKey(
    { content_hash: 'h' },
    'https://example.test/assets/HERO.GLb?download=1',
  );
  assert.ok(fromUrl.includes('glb'));
  assert.equal(
    fromUrl,
    modelThumbnailCacheKey({ content_hash: 'h', meta: { format: 'glb' } }),
  );
});

test('key falls back to id, then to originalUrl only when no hash/id', () => {
  const byId = modelThumbnailCacheKey(
    { id: '7', meta: { format: 'obj' } },
    'https://example.test/a.obj',
  );
  assert.ok(byId.includes('7'));
  // URL is not part of the identity when an id exists: a different URL
  // with the same format yields the same key.
  assert.equal(
    byId,
    modelThumbnailCacheKey({ id: '7', meta: { format: 'obj' } }, 'https://other.test/b.obj'),
  );

  const byUrl = modelThumbnailCacheKey({}, 'https://example.test/hero.fbx');
  assert.ok(byUrl.includes('https://example.test/hero.fbx'));
  assert.ok(byUrl.includes('fbx'));
  assert.ok(byUrl.includes(MODEL_THUMBNAIL_CACHE_VERSION));

  // asset.original_url is the last-resort identity fallback.
  assert.equal(
    modelThumbnailCacheKey({ original_url: 'https://example.test/hero.fbx' }),
    byUrl,
  );
});

test('key returns null without identity or a detectable 3D format', () => {
  assert.equal(modelThumbnailCacheKey(null), null);
  assert.equal(modelThumbnailCacheKey(undefined), null);
  assert.equal(modelThumbnailCacheKey('asset'), null);
  assert.equal(modelThumbnailCacheKey({}), null);
  assert.equal(modelThumbnailCacheKey({ name: 'only a name', description: 'x' }), null);
  assert.equal(modelThumbnailCacheKey({ content_hash: '', id: '  ' }), null);
  // Identity present, but no 3D format anywhere.
  assert.equal(modelThumbnailCacheKey({ content_hash: 'abc' }), null);
  assert.equal(modelThumbnailCacheKey({ id: '1', meta: {} }), null);
});

// ---------------------------------------------------------------------------
// Memory-backed behaviour
// ---------------------------------------------------------------------------

test('memory hits: set/get/delete/clear use the injected Map', async () => {
  const memory = new Map();
  const cache = createModelThumbnailCache({ indexedDB: undefined, memory });

  assert.equal(await cache.get('missing'), undefined);
  await cache.set('k1', PNG_A);
  assert.equal(memory.get('k1'), PNG_A);
  assert.equal(await cache.get('k1'), PNG_A);

  await cache.set('k1', PNG_B);
  assert.equal(await cache.get('k1'), PNG_B);

  await cache.delete('k1');
  assert.equal(await cache.get('k1'), undefined);
  assert.equal(memory.has('k1'), false);

  await cache.set('a', PNG_A);
  await cache.set('b', PNG_B);
  await cache.clear();
  assert.equal(await cache.get('a'), undefined);
  assert.equal(await cache.get('b'), undefined);
  assert.equal(memory.size, 0);
});

test('defaults work without injected options (memory-only in Node)', async () => {
  const cache = createModelThumbnailCache();
  await cache.set('k', PNG_A);
  assert.equal(await cache.get('k'), PNG_A);
  await cache.clear();
  assert.equal(await cache.get('k'), undefined);
});

test('getOrCreate serves a memory hit without calling the factory', async () => {
  const cache = createModelThumbnailCache({ indexedDB: undefined });
  await cache.set('k', PNG_A);
  let calls = 0;
  const value = await cache.getOrCreate('k', async () => {
    calls += 1;
    return PNG_B;
  });
  assert.equal(value, PNG_A);
  assert.equal(calls, 0);
});

// ---------------------------------------------------------------------------
// Persistent store
// ---------------------------------------------------------------------------

test('persistent store: writes survive a new cache instance sharing the fake DB', async () => {
  const fake = new FakeIndexedDB();
  const first = createModelThumbnailCache({ indexedDB: fake, memory: new Map() });
  await first.set('k1', PNG_A);

  assert.deepEqual(fake.openCalls[0], {
    name: 'assetindexer-model-thumbnails',
    version: 1,
  });
  assert.ok(fake.db.createdStores.includes('thumbnails'));

  const secondMemory = new Map();
  const second = createModelThumbnailCache({ indexedDB: fake, memory: secondMemory });
  assert.equal(await second.get('k1'), PNG_A);
  // The persisted read promotes the value into memory.
  assert.equal(secondMemory.get('k1'), PNG_A);
});

test('persistent store: delete and clear remove persisted entries', async () => {
  const fake = new FakeIndexedDB();
  const cache = createModelThumbnailCache({ indexedDB: fake, memory: new Map() });
  await cache.set('a', PNG_A);
  await cache.set('b', PNG_B);
  assert.equal(fake.backing.get('a'), PNG_A);

  await cache.delete('a');
  assert.equal(fake.backing.has('a'), false);
  assert.equal(await cache.get('a'), undefined);
  assert.equal(await cache.get('b'), PNG_B);

  await cache.clear();
  assert.equal(fake.backing.size, 0);
  assert.equal(await cache.get('b'), undefined);
});

// ---------------------------------------------------------------------------
// getOrCreate: deduplication, caching rules, retry
// ---------------------------------------------------------------------------

test('getOrCreate deduplicates concurrent factory calls for the same key', async () => {
  const cache = createModelThumbnailCache({ indexedDB: undefined });
  let calls = 0;
  const factory = async () => {
    calls += 1;
    return delayed(PNG_A);
  };

  const results = await Promise.all([
    cache.getOrCreate('k', factory),
    cache.getOrCreate('k', factory),
    cache.getOrCreate('k', factory),
  ]);
  assert.deepEqual(results, [
    PNG_A,
    PNG_A,
    PNG_A,
  ]);
  assert.equal(calls, 1);

  // Now cached: no further factory calls.
  assert.equal(await cache.getOrCreate('k', factory), PNG_A);
  assert.equal(calls, 1);
});

test('getOrCreate uses separate factory calls for different keys', async () => {
  const cache = createModelThumbnailCache({ indexedDB: undefined });
  const seen = [];
  const [a, b] = await Promise.all([
    cache.getOrCreate('a', async () => { seen.push('a'); return PNG_A; }),
    cache.getOrCreate('b', async () => { seen.push('b'); return PNG_B; }),
  ]);
  assert.equal(a, PNG_A);
  assert.equal(b, PNG_B);
  assert.deepEqual(seen.sort(), ['a', 'b']);
});

test('getOrCreate retries after a rejected factory', async () => {
  const cache = createModelThumbnailCache({ indexedDB: undefined });
  let attempts = 0;
  const factory = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('render failed');
    return PNG_A;
  };

  await assert.rejects(() => cache.getOrCreate('k', factory), /render failed/);
  assert.equal(await cache.get('k'), undefined);
  assert.equal(await cache.getOrCreate('k', factory), PNG_A);
  assert.equal(attempts, 2);
});

test('getOrCreate propagates concurrent rejections and allows a later retry', async () => {
  const cache = createModelThumbnailCache({ indexedDB: undefined });
  let attempts = 0;
  const factory = async () => {
    attempts += 1;
    await delayed(null, 5);
    if (attempts === 1) throw new Error('boom');
    return PNG_A;
  };
  await Promise.allSettled([
    cache.getOrCreate('k', factory),
    cache.getOrCreate('k', factory),
  ]);
  assert.equal(attempts, 1);
  assert.equal(await cache.getOrCreate('k', factory), PNG_A);
  assert.equal(attempts, 2);
});

test('getOrCreate caches only valid PNG values', async () => {
  const cache = createModelThumbnailCache({ indexedDB: undefined });

  let emptyCalls = 0;
  const emptyFactory = async () => {
    emptyCalls += 1;
    return emptyCalls === 1 ? '' : PNG_A;
  };
  assert.equal(await cache.getOrCreate('empty', emptyFactory), '');
  assert.equal(await cache.get('empty'), undefined);
  assert.equal(await cache.getOrCreate('empty', emptyFactory), PNG_A);
  assert.equal(emptyCalls, 2);
  assert.equal(await cache.getOrCreate('empty', emptyFactory), PNG_A);
  assert.equal(emptyCalls, 2);

  let nonStringCalls = 0;
  assert.equal(
    await cache.getOrCreate('num', async () => { nonStringCalls += 1; return 123; }),
    123,
  );
  assert.equal(await cache.get('num'), undefined);
  assert.equal(
    await cache.getOrCreate('num', async () => { nonStringCalls += 1; return PNG_A; }),
    PNG_A,
  );
  assert.equal(nonStringCalls, 2);
});

test('getOrCreate regenerates malformed cached values instead of suppressing retries', async () => {
  const invalidValues = [
    '', '   ', 123, null, {}, undefined,
    'data:image/png;base64,abc',
    PNG_A.toUpperCase(),
    ` ${PNG_A}`,
    PNG_A.slice(0, -4),
  ];
  for (const [index, invalid] of invalidValues.entries()) {
    const memory = new Map([['k', invalid]]);
    const cache = createModelThumbnailCache({ indexedDB: undefined, memory });
    let calls = 0;
    const value = await cache.getOrCreate('k', async () => {
      calls += 1;
      return PNG_A;
    });
    assert.equal(value, PNG_A, `invalid value at index ${index}`);
    assert.equal(calls, 1, `invalid value at index ${index}`);
    assert.equal(await cache.get('k'), PNG_A);
  }
  const cache = createModelThumbnailCache({ indexedDB: undefined });
  await cache.set('bad', 'not-a-png');
  assert.equal(await cache.get('bad'), undefined);
});

test('concurrent reads replace a corrupt persisted image with one render', async () => {
  const indexedDB = new FakeIndexedDB(new Map([['k', 'data:image/png;base64,broken']]));
  const cache = createModelThumbnailCache({ indexedDB });
  let renders = 0;
  const generate = async () => {
    renders += 1;
    return PNG_A;
  };
  assert.deepEqual(await Promise.all([
    cache.getOrCreate('k', generate),
    cache.getOrCreate('k', generate),
  ]), [PNG_A, PNG_A]);
  assert.equal(renders, 1);
  const reopened = createModelThumbnailCache({ indexedDB });
  assert.equal(await reopened.getOrCreate('k', generate), PNG_A);
  assert.equal(renders, 1);
});

// ---------------------------------------------------------------------------
// Unavailable IndexedDB fallback
// ---------------------------------------------------------------------------

test('unavailable IndexedDB (undefined / null / throwing / erroring) falls back to memory', async () => {
  for (const indexedDB of [undefined, null, new ThrowingIndexedDB(), new ErroringIndexedDB()]) {
    const memory = new Map();
    const cache = createModelThumbnailCache({ indexedDB, memory });
    await cache.set('k', PNG_A);
    assert.equal(await cache.get('k'), PNG_A);
    assert.equal(memory.get('k'), PNG_A);

    let calls = 0;
    assert.equal(
      await cache.getOrCreate('generated', async () => {
        calls += 1;
        return PNG_A;
      }),
      PNG_A,
    );
    assert.equal(await cache.getOrCreate('generated', async () => { calls += 1; return 'other'; }), PNG_A);
    assert.equal(calls, 1);

    await cache.delete('k');
    assert.equal(await cache.get('k'), undefined);
    await cache.clear();
    assert.equal(await cache.get('generated'), undefined);
  }
});
