import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(readFileSync(path.join(frontendRoot, 'package.json'), 'utf8'));
const dmg = path.join(
  frontendRoot,
  'release',
  `AssetIndexer-Pilot-${packageJson.version}-${process.arch}.dmg`,
);
if (!existsSync(dmg)) throw new Error(`Missing built artifact: ${dmg}`);

execFileSync('/usr/bin/hdiutil', ['verify', dmg], { stdio: ['ignore', 'ignore', 'inherit'] });
const mount = mkdtempSync(path.join(tmpdir(), 'assetindexer-dmg-verify-'));
try {
  execFileSync('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, dmg], {
    stdio: 'ignore',
  });
  const app = path.join(mount, 'AssetIndexer Pilot.app');
  if (!existsSync(app)) throw new Error('DMG does not contain AssetIndexer Pilot.app');
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  const resources = path.join(app, 'Contents', 'Resources');
  if (!existsSync(path.join(resources, 'app', 'desktop.py')) ||
      !existsSync(path.join(resources, 'runtime', 'bin', 'python3'))) {
    throw new Error('Packaged app is missing its backend source or Python runtime');
  }
} finally {
  try {
    execFileSync('/usr/bin/hdiutil', ['detach', mount], { stdio: 'ignore' });
  } catch {
    /* The image may already be detached after an attach failure. */
  }
  rmSync(mount, { recursive: true, force: true });
}

const digest = await new Promise((resolve, reject) => {
  const hash = createHash('sha256');
  createReadStream(dmg)
    .on('data', (chunk) => hash.update(chunk))
    .on('error', reject)
    .on('end', () => resolve(hash.digest('hex')));
});
console.log(`Verified ${dmg}\nSHA-256 ${digest}`);
