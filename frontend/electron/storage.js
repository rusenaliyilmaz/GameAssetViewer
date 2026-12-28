import fs from 'node:fs';
import path from 'node:path';

export const STORAGE_SETTINGS_FILE = 'library-settings.json';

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

export function resolveCatalogStorage({ env = process.env, userData, backend }, fsImpl = fs) {
  const defaultPath = defaultCatalogDirectory(userData, backend);
  const environmentPath = typeof env.ASSETINDEXER_STORAGE_ROOT === 'string'
    ? env.ASSETINDEXER_STORAGE_ROOT.trim()
    : '';
  if (environmentPath) {
    return { path: path.resolve(environmentPath), custom: false, locked: true, defaultPath };
  }
  const saved = readStorageSetting(userData, fsImpl);
  return { path: saved || defaultPath, custom: Boolean(saved), locked: false, defaultPath };
}
