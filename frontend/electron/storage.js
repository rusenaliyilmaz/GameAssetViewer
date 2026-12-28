import fs from 'node:fs';
import path from 'node:path';

export const STORAGE_SETTINGS_FILE = 'library-settings.json';

export function ensureStorageDirectory(directory, { create = true, fsImpl = fs } = {}) {
  if (create) fsImpl.mkdirSync(directory, { recursive: true });
  if (!fsImpl.statSync(directory).isDirectory()) {
    throw new Error('The selected index path is not a directory.');
  }
  fsImpl.accessSync(directory, fs.constants.R_OK | fs.constants.W_OK);
}

export function defaultCatalogDirectory(userData, backend) {
  return path.join(userData, 'catalog-' + backend);
}

export function readStorageSetting(userData, fsImpl = fs) {
  try {
    const file = path.join(userData, STORAGE_SETTINGS_FILE);
    const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    if (typeof parsed.indexDirectory !== 'string' || !path.isAbsolute(parsed.indexDirectory)) return null;
    return path.resolve(parsed.indexDirectory);
  } catch {
    return null;
  }
}

export function writeStorageSetting(userData, indexDirectory, fsImpl = fs) {
  const file = path.join(userData, STORAGE_SETTINGS_FILE);
  if (indexDirectory === null || indexDirectory === '') {
    fsImpl.rmSync(file, { force: true });
    return;
  }
  if (!path.isAbsolute(indexDirectory)) {
    throw new Error('The index folder must be an absolute path.');
  }
  fsImpl.mkdirSync(userData, { recursive: true });
  const temporary = file + '.' + process.pid + '.' + Date.now() + '.tmp';
  fsImpl.writeFileSync(
    temporary,
    JSON.stringify({ indexDirectory: path.resolve(indexDirectory) }, null, 2) + '\n',
    { mode: 0o600 },
  );
  fsImpl.renameSync(temporary, file);
}

export function resolveCatalogStorage({
  env = process.env,
  userData,
  settingsDirectory = userData,
  backend,
}, fsImpl = fs) {
  const defaultPath = defaultCatalogDirectory(userData, backend);
  const environmentPath = typeof env.ASSETINDEXER_STORAGE_ROOT === 'string'
    ? env.ASSETINDEXER_STORAGE_ROOT.trim()
    : '';
  if (environmentPath) {
    return { path: path.resolve(environmentPath), custom: false, locked: true, defaultPath };
  }
  const saved = readStorageSetting(settingsDirectory, fsImpl);
  return { path: saved || defaultPath, custom: Boolean(saved), locked: false, defaultPath };
}

export function ensureCatalogStorageDirectory(plan, fsImpl = fs) {
  return ensureStorageDirectory(plan.path, {
    create: !plan.custom && !plan.locked,
    fsImpl,
  });
}

export async function catalogHasActiveScans({ endpoint, token }, fetchImpl = fetch) {
  let response;
  try {
    response = await fetchImpl(endpoint + '/api/library/folders', {
      headers: { 'X-Library-Token': token },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new Error('Could not verify active scans. Try changing the index folder again.');
  }
  if (!response.ok) throw new Error('Could not verify active scans. Try changing the index folder again.');
  let folders;
  try {
    folders = await response.json();
  } catch {
    throw new Error('The catalog returned an invalid folder status.');
  }
  if (!Array.isArray(folders)) throw new Error('The catalog returned an invalid folder status.');
  return folders.some((folder) => ['queued', 'scanning'].includes(folder?.status));
}
