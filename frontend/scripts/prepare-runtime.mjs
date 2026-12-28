import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(frontendRoot, '..');
const venvPython = path.join(repoRoot, '.venv', 'bin', 'python');
const runtimeRoot = path.join(frontendRoot, 'runtime');

if (!existsSync(venvPython)) {
  throw new Error('Missing .venv/bin/python. Create the Python environment before packaging.');
}

const details = JSON.parse(execFileSync(venvPython, ['-I', '-c', `
import json, os, sys
base_executable = os.path.realpath(getattr(sys, "_base_executable", sys.executable))
site_packages = next(path for path in sys.path if path.endswith("site-packages"))
print(json.dumps({
    "base_prefix": os.path.dirname(os.path.dirname(base_executable)),
    "version": f"{sys.version_info.major}.{sys.version_info.minor}",
    "site_packages": site_packages,
}))
`], { encoding: 'utf8' }));
const basePython = realpathSync(details.base_prefix);
const sitePackages = realpathSync(details.site_packages);
const runtimeSitePackages = path.join(runtimeRoot, 'lib', `python${details.version}`, 'site-packages');

rmSync(runtimeRoot, { recursive: true, force: true });
execFileSync('/usr/bin/ditto', [basePython, runtimeRoot], { stdio: 'inherit' });
execFileSync('/usr/bin/ditto', [sitePackages, runtimeSitePackages], { stdio: 'inherit' });

const runtimePython = path.join(runtimeRoot, 'bin', 'python3');
const probe = JSON.parse(execFileSync(runtimePython, ['-I', '-c', `
import json, os, sys
import fastapi, numpy, PIL, sentence_transformers, torch, uvicorn
print(json.dumps({
    "prefix": os.path.realpath(sys.prefix),
    "torch": torch.__version__,
    "sentence_transformers": sentence_transformers.__version__,
}))
`], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }));
if (probe.prefix !== realpathSync(runtimeRoot)) {
  throw new Error(`Bundled Python resolved the wrong prefix: ${probe.prefix}`);
}
console.log(`Prepared Python ${details.version} runtime with torch ${probe.torch} and sentence-transformers ${probe.sentence_transformers}.`);
