import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  catalogHasActiveScans,
  defaultCatalogDirectory,
  ensureCatalogStorageDirectory,
  ensureStorageDirectory,
  readStorageSetting,
  resolveCatalogStorage,
  STORAGE_SETTINGS_FILE,
  writeStorageSetting,
} from '../electron/storage.js';

function temporaryDirectory(testContext) {
  const directory = mkdtempSync(path.join(tmpdir(), 'assetindexer-storage-'));
  testContext.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('catalog storage defaults to the backend directory and honors the environment override', (t) => {
  const userData = temporaryDirectory(t);
  const defaults = resolveCatalogStorage({ env: {}, userData, backend: 'omlx' });
  assert.deepEqual(defaults, {
    path: defaultCatalogDirectory(userData, 'omlx'),
    custom: false,
    locked: false,
    defaultPath: defaultCatalogDirectory(userData, 'omlx'),
  });
  const override = resolveCatalogStorage({
    env: { ASSETINDEXER_STORAGE_ROOT: '/Volumes/Fast/Asset Index' },
    userData,
    backend: 'omlx',
  });
  assert.equal(override.path, '/Volumes/Fast/Asset Index');
  assert.equal(override.locked, true);
});

test('a chosen index folder is written atomically, read on restart, and can reset to default', (t) => {
  const userData = temporaryDirectory(t);
  const chosen = path.join(temporaryDirectory(t), 'AssetIndexer Index');
  mkdirSync(chosen);
  writeStorageSetting(userData, chosen);
  const settingsFile = path.join(userData, STORAGE_SETTINGS_FILE);
  assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')), { indexDirectory: chosen });
  assert.equal(readStorageSetting(userData), chosen);
  assert.equal(resolveCatalogStorage({ env: {}, userData, backend: 'gemma' }).path, chosen);
  assert.equal(resolveCatalogStorage({ env: {}, userData, backend: 'gemma' }).custom, true);
  for (const backend of ['gemma', 'hash', 'omlx']) {
    assert.equal(resolveCatalogStorage({ env: {}, userData, backend }).path, chosen);
  }

  writeStorageSetting(userData, null);
  assert.equal(readStorageSetting(userData), null);
  assert.equal(resolveCatalogStorage({ env: {}, userData, backend: 'gemma' }).path,
    defaultCatalogDirectory(userData, 'gemma'));
});

test('the chosen index folder survives an app product-name change', (t) => {
  const settingsDirectory = temporaryDirectory(t);
  const firstUserData = temporaryDirectory(t);
  const renamedUserData = temporaryDirectory(t);
  const chosen = path.join(temporaryDirectory(t), 'Shared Asset Index');
  mkdirSync(chosen);
  writeStorageSetting(settingsDirectory, chosen);
  const first = resolveCatalogStorage({
    env: {},
    userData: firstUserData,
    settingsDirectory,
    backend: 'gemma',
  });
  const renamed = resolveCatalogStorage({
    env: {},
    userData: renamedUserData,
    settingsDirectory,
    backend: 'gemma',
  });
  assert.equal(first.path, chosen);
  assert.equal(renamed.path, chosen);
  assert.equal(renamed.custom, true);
  assert.notEqual(renamed.defaultPath, first.defaultPath);
});

test('corrupt or relative saved storage settings fall back safely', (t) => {
  const userData = temporaryDirectory(t);
  writeFileSync(path.join(userData, STORAGE_SETTINGS_FILE), '{broken');
  assert.equal(readStorageSetting(userData), null);
  writeFileSync(path.join(userData, STORAGE_SETTINGS_FILE), JSON.stringify({ indexDirectory: 'relative/path' }));
  assert.equal(readStorageSetting(userData), null);
});

test('main-process storage guard detects active scans and rejects failed checks', async () => {
  const seen = [];
  const fetchImpl = async (url, options) => {
    seen.push({ url, options });
    return { ok: true, json: async () => [{ status: 'online' }, { status: 'scanning' }] };
  };
  assert.equal(await catalogHasActiveScans({ endpoint: 'http://127.0.0.1:41129', token: 'secret' }, fetchImpl), true);
  assert.equal(seen[0].url, 'http://127.0.0.1:41129/api/library/folders');
  assert.equal(seen[0].options.headers['X-Library-Token'], 'secret');
  await assert.rejects(
    catalogHasActiveScans({ endpoint: 'http://127.0.0.1:41129', token: 'secret' }, async () => {
      throw new Error('connection refused');
    }),
    /Could not verify active scans/,
  );
});

test('an unavailable saved index folder is not silently recreated', (t) => {
  const root = temporaryDirectory(t);
  const missing = path.join(root, 'unplugged-index-drive');
  assert.throws(() => ensureStorageDirectory(missing, { create: false }), /ENOENT/);
  assert.equal(existsSync(missing), false);
  ensureStorageDirectory(missing);
  assert.equal(existsSync(missing), true);
});

test('only default storage is created automatically, never missing saved or locked paths', (t) => {
  const userData = temporaryDirectory(t);
  const root = temporaryDirectory(t);
  const defaultPlan = resolveCatalogStorage({ env: {}, userData, backend: 'gemma' });
  ensureCatalogStorageDirectory(defaultPlan);
  assert.equal(existsSync(defaultPlan.path), true);

  const missingSaved = path.join(root, 'missing-saved-index');
  writeStorageSetting(userData, missingSaved);
  const savedPlan = resolveCatalogStorage({ env: {}, userData, backend: 'gemma' });
  assert.throws(() => ensureCatalogStorageDirectory(savedPlan), /ENOENT/);
  assert.equal(existsSync(missingSaved), false);

  const missingEnv = path.join(root, 'missing-env-index');
  const envPlan = resolveCatalogStorage({
    env: { ASSETINDEXER_STORAGE_ROOT: missingEnv },
    userData,
    backend: 'gemma',
  });
  assert.throws(() => ensureCatalogStorageDirectory(envPlan), /ENOENT/);
  assert.equal(existsSync(missingEnv), false);
});
