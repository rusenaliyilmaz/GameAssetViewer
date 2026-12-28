import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_EMBEDDING_BACKEND = 'gemma';

export function configuredEmbeddingBackend(env = process.env) {
  const value = env.ASSETINDEXER_EMBEDDING_BACKEND;
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : DEFAULT_EMBEDDING_BACKEND;
}

export function configuredEmbeddingCatalog(env = process.env) {
  return 'catalog-' + configuredEmbeddingBackend(env);
}

export function packagedRuntimePython(resourcesPath) {
  return path.join(resourcesPath, 'runtime', 'bin', 'python3');
}

export function catalogEnvironment({ token, storage, origin, env = process.env }) {
  const childEnvironment = {
    ...env,
    ASSETINDEXER_LIBRARY_TOKEN: token,
    ASSETINDEXER_STORAGE_ROOT: storage,
    ASSETINDEXER_BACKEND: 'sqlite',
    ASSETINDEXER_EMBEDDING_BACKEND: configuredEmbeddingBackend(env),
    ASSETINDEXER_CORS_ORIGINS: origin,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONNOUSERSITE: '1',
  };
  delete childEnvironment.PYTHONHOME;
  delete childEnvironment.PYTHONPATH;
  return childEnvironment;
}

// The server binds its own ephemeral port. No token in command lines or URLs.
export async function startCatalog({
  root,
  storage,
  origin,
  spawnProcess = spawn,
  fetchImpl = fetch,
  env = process.env,
  python = env.ASSETINDEXER_PYTHON || 'python3',
}) {
  const token = randomBytes(32).toString('hex');
  const child = spawnProcess(python, ['-m', 'app.desktop'], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'inherit'],
    env: catalogEnvironment({ token, storage, origin, env }),
  });
  let closing = null;
  const close = () => {
    if (closing) return closing;
    closing = new Promise((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const terminate = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          /* The process may have exited between checks. */
        }
      }, 3000);
      const force = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* The process may have exited between checks. */
        }
        resolve();
      }, 5000);
      terminate.unref?.();
      force.unref?.();
      child.once('exit', () => {
        clearTimeout(terminate);
        clearTimeout(force);
        resolve();
      });
      child.stdin.end();
    });
    return closing;
  };
  child.stdin.on('error', () => {}); // Backend may have exited before Electron.
  const lines = createInterface({ input: child.stdout });
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Catalog startup timed out')), 30000);
      timer.unref();
      child.once('error', reject);
      child.once('exit', () =>
        reject(new Error('Catalog exited during startup. Install the Python API extras.')),
      );
      lines.on('line', (line) => {
        const match = /^LIBRARY_PORT=(\d+)$/.exec(line);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
    });
    const endpoint = 'http://127.0.0.1:' + port;
    for (let i = 0; i < 120; i++) {
      if (child.exitCode !== null) break;
      try {
        const response = await fetchImpl(endpoint + '/api/health', {
          headers: { 'X-Library-Token': token },
          redirect: 'error',
          signal: AbortSignal.timeout(1000),
        });
        if (response.ok) return { endpoint, token, close, child };
      } catch {
        /* Uvicorn may still be starting up. */
      }
      await delay(100);
    }
    throw new Error('Local catalog failed its startup check.');
  } catch (error) {
    close();
    throw error;
  }
}
