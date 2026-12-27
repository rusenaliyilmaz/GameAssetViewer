// Focused model-thumbnail cache.
//
// Pure key derivation plus a small async cache backed by an in-memory
// Map for immediate reads and, when IndexedDB is available, the
// `assetindexer-model-thumbnails` database / `thumbnails` object store
// for persistence. IndexedDB failures never break thumbnail rendering:
// every persistent operation falls back to memory.
//
// No DOM / network access beyond the IndexedDB API itself, so this is
// unit-testable with node:test using injected `indexedDB` / `memory`.

import { detectModelFormat } from './model3d.js';

export const MODEL_THUMBNAIL_CACHE_VERSION = 'v2';

const DATABASE_NAME = 'assetindexer-model-thumbnails';
const STORE_NAME = 'thumbnails';
const DATABASE_VERSION = 1;

function identityText(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function versionText(version) {
  if (typeof version === 'string' && version.trim()) return version.trim();
  return MODEL_THUMBNAIL_CACHE_VERSION;
}

/**
 * Stable cache key for an asset's generated thumbnail, or null when no
 * stable identity or no recognisable 3D format can be determined.
 *
 * Identity precedence: `asset.content_hash`, then `asset.id`, then
 * `originalUrl`, then `asset.original_url` -- the URL is used only as a
 * fallback, so a stable hash/id asset keeps the same key when its URL
 * changes. The normalised format comes from `detectModelFormat`
 * (metadata first, then the URL). Mutable metadata such as `name` or
 * `description` is deliberately excluded.
 */
export function modelThumbnailCacheKey(asset, originalUrl = '', version = MODEL_THUMBNAIL_CACHE_VERSION) {
  if (!asset || typeof asset !== 'object') return null;

  const identity =
    identityText(asset.content_hash) ??
    identityText(asset.id) ??
    identityText(typeof originalUrl === 'string' ? originalUrl : '') ??
    identityText(asset.original_url);
  if (!identity) return null;

  const format = detectModelFormat(asset, typeof originalUrl === 'string' ? originalUrl : '');
  if (!format) return null;

  return `model-thumbnail:${versionText(version)}:${format}:${identity}`;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

const PNG_PREFIX = 'data:image/png;base64,';
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const PNG_IEND = [0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130];

function isValidThumbnailDataUrl(value) {
  if (typeof value !== 'string' || value !== value.trim() || !value.startsWith(PNG_PREFIX)) {
    return false;
  }
  const payload = value.slice(PNG_PREFIX.length);
  if (!payload || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
    return false;
  }
  try {
    let bytes;
    if (typeof globalThis.atob === 'function') {
      bytes = Uint8Array.from(globalThis.atob(payload), (char) => char.charCodeAt(0));
    } else if (typeof globalThis.Buffer === 'function') {
      bytes = new Uint8Array(globalThis.Buffer.from(payload, 'base64'));
    } else {
      return false;
    }
    if (bytes.length < PNG_SIGNATURE.length + PNG_IEND.length) return false;
    if (!PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) return false;
    const tail = bytes.length - PNG_IEND.length;
    return PNG_IEND.every((byte, index) => bytes[tail + index] === byte);
  } catch {
    return false;
  }
}

/**
 * Settle an IndexedDB request-like object, a promise, or a plain value
 * into a promise for the resulting value. Request-like objects get
 * onsuccess/onerror (and optionally onupgradeneeded) handlers attached
 * synchronously, before any queued event can fire.
 */
function awaitIdbRequest(request, onUpgrade) {
  if (!request) return Promise.reject(new Error('IndexedDB request missing'));
  if (typeof request.then === 'function') return request;
  // A synchronous fake may return the database object itself.
  if (typeof request.transaction === 'function') return Promise.resolve(request);
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
    request.onabort = () => reject(new Error('IndexedDB request aborted'));
    if (typeof onUpgrade === 'function') {
      request.onupgradeneeded = (event) => {
        try {
          onUpgrade(event?.target?.result ?? request.result);
        } catch (error) {
          reject(error);
        }
      };
    }
  });
}

/**
 * Create a thumbnail cache.
 *
 * Options:
 * - `indexedDB`: IndexedDB implementation to use. When the property is
 *   absent, `globalThis.indexedDB` is consulted lazily. Pass `undefined`
 *   / `null` (or a failing implementation) for memory-only behaviour.
 * - `memory`: Map-like store (`get`/`set`/`has`/`delete`/`clear`) for
 *   immediate reads. Defaults to a new `Map`.
 * - `databaseName` / `dbName` / `database`: override the database name.
 * - `storeName` / `objectStoreName`: override the object store name.
 *
 * All methods are async. `get` returns `undefined` on a miss. `set`,
 * `delete` and `clear` never throw for IndexedDB problems.
 * `getOrCreate` deduplicates concurrent factory calls per key, caches
 * only valid PNG data URLs, and drops rejected
 * in-flight entries so a later call retries the factory.
 */
export function createModelThumbnailCache(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const hasIndexedDBOption = Object.prototype.hasOwnProperty.call(opts, 'indexedDB');
  const injectedIndexedDB = opts.indexedDB;

  const memory =
    opts.memory &&
    typeof opts.memory.get === 'function' &&
    typeof opts.memory.set === 'function' &&
    typeof opts.memory.has === 'function' &&
    typeof opts.memory.delete === 'function' &&
    typeof opts.memory.clear === 'function'
      ? opts.memory
      : new Map();

  const databaseName =
    opts.databaseName || opts.dbName || opts.database || DATABASE_NAME;
  const storeName =
    opts.storeName || opts.objectStoreName || opts.store || STORE_NAME;

  const inFlight = new Map();

  let dbPromise = null;
  let persistenceUnavailable = false;

  function resolveIndexedDB() {
    return hasIndexedDBOption ? injectedIndexedDB : globalThis.indexedDB;
  }

  function ensureObjectStore(db) {
    try {
      if (
        db &&
        typeof db.createObjectStore === 'function' &&
        db.objectStoreNames &&
        typeof db.objectStoreNames.contains === 'function' &&
        !db.objectStoreNames.contains(storeName)
      ) {
        db.createObjectStore(storeName, { keyPath: null });
      }
    } catch {
      // Store creation problems surface as a failed upgrade / operation
      // and are handled by the memory fallback.
    }
  }

  function openPersistentDb() {
    if (persistenceUnavailable) return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = (async () => {
      const idb = resolveIndexedDB();
      if (!idb || typeof idb.open !== 'function') {
        persistenceUnavailable = true;
        return null;
      }
      try {
        const db = await awaitIdbRequest(idb.open(databaseName, DATABASE_VERSION), ensureObjectStore);
        if (!db || typeof db.transaction !== 'function') {
          persistenceUnavailable = true;
          return null;
        }
        return db;
      } catch {
        persistenceUnavailable = true;
        return null;
      }
    })();
    return dbPromise;
  }

  async function getPersistent(key) {
    const db = await openPersistentDb();
    if (!db) return undefined;
    try {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx && typeof tx.objectStore === 'function' ? tx.objectStore(storeName) : tx;
      if (!store || typeof store.get !== 'function') return undefined;
      const value = await awaitIdbRequest(store.get(key));
      return value;
    } catch {
      return undefined;
    }
  }

  async function putPersistent(key, value) {
    const db = await openPersistentDb();
    if (!db) return;
    try {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx && typeof tx.objectStore === 'function' ? tx.objectStore(storeName) : tx;
      if (!store || typeof store.put !== 'function') return;
      await awaitIdbRequest(store.put(value, key));
    } catch {
      // Fall back to memory only.
    }
  }

  async function deletePersistent(key) {
    const db = await openPersistentDb();
    if (!db) return;
    try {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx && typeof tx.objectStore === 'function' ? tx.objectStore(storeName) : tx;
      if (!store || typeof store.delete !== 'function') return;
      await awaitIdbRequest(store.delete(key));
    } catch {
      // Fall back to memory only.
    }
  }

  async function clearPersistent() {
    const db = await openPersistentDb();
    if (!db) return;
    try {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx && typeof tx.objectStore === 'function' ? tx.objectStore(storeName) : tx;
      if (!store || typeof store.clear !== 'function') return;
      await awaitIdbRequest(store.clear());
    } catch {
      // Fall back to memory only.
    }
  }

  async function get(key) {
    if (!isNonEmptyString(key)) return undefined;
    try {
      if (memory.has(key)) {
        const value = memory.get(key);
        if (isValidThumbnailDataUrl(value)) return value;
        memory.delete(key);
      }
    } catch {
      // A misbehaving injected memory store must not break reads.
    }
    const persisted = await getPersistent(key);
    if (isValidThumbnailDataUrl(persisted)) {
      try {
        memory.set(key, persisted);
      } catch {
        // Memory promotion is best-effort.
      }
      return persisted;
    }
    if (persisted !== undefined) await deletePersistent(key);
    return undefined;
  }

  async function set(key, value) {
    if (!isNonEmptyString(key) || !isValidThumbnailDataUrl(value)) return;
    try {
      memory.set(key, value);
    } catch {
      // Memory write is best-effort; still try persistence below.
    }
    await putPersistent(key, value);
  }

  async function deleteEntry(key) {
    if (!isNonEmptyString(key)) return;
    try {
      memory.delete(key);
    } catch {
      // Best-effort.
    }
    await deletePersistent(key);
  }

  async function clear() {
    try {
      memory.clear();
    } catch {
      // Best-effort.
    }
    await clearPersistent();
  }

  async function getOrCreate(key, factory) {
    if (!isNonEmptyString(key)) {
      throw new TypeError('model-thumbnail-cache: key must be a non-empty string');
    }
    if (typeof factory !== 'function') {
      throw new TypeError('model-thumbnail-cache: factory must be a function');
    }

    const pending = inFlight.get(key);
    if (pending) return pending;

    const promise = (async () => {
      const cached = await get(key);
      if (cached !== undefined) return cached;
      const value = await factory();
      await set(key, value);
      return value;
    })();

    inFlight.set(key, promise);
    const cleanup = () => {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    };
    // Attach cleanup without creating an unhandled rejection branch.
    promise.then(cleanup, cleanup);
    return promise;
  }

  return {
    get,
    set,
    getOrCreate,
    delete: deleteEntry,
    clear,
  };
}
