import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, rmSync } from 'node:fs';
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
const filesystemRoot = path.parse(basePython).root;
if (basePython === filesystemRoot ||
    !existsSync(path.join(basePython, 'bin', `python${details.version}`)) ||
    !existsSync(path.join(basePython, 'lib', `python${details.version}`, 'os.py'))) {
  throw new Error(`Base interpreter does not look like a standalone Python prefix: ${basePython}`);
}
const sitePackages = realpathSync(details.site_packages);
const runtimeSitePackages = path.join(runtimeRoot, 'lib', `python${details.version}`, 'site-packages');

function prunePythonBytecode(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__pycache__') rmSync(candidate, { recursive: true, force: true });
      else prunePythonBytecode(candidate);
    } else if (entry.isFile() && ['.pyc', '.pyo'].includes(path.extname(entry.name))) {
      rmSync(candidate, { force: true });
    }
  }
}

rmSync(runtimeRoot, { recursive: true, force: true });
execFileSync('/usr/bin/ditto', [basePython, runtimeRoot], { stdio: 'inherit' });
execFileSync('/usr/bin/ditto', [sitePackages, runtimeSitePackages], { stdio: 'inherit' });
prunePythonBytecode(runtimeRoot);

const runtimePython = path.join(runtimeRoot, 'bin', 'python3');
const verificationEnv = {
  ...process.env,
  PYTHONDONTWRITEBYTECODE: '1',
  PYTHONNOUSERSITE: '1',
};
delete verificationEnv.PYTHONHOME;
delete verificationEnv.PYTHONPATH;
const probe = JSON.parse(execFileSync(runtimePython, ['-c', `
import json, os, sys
import fastapi, numpy, PIL, sentence_transformers, torch, uvicorn
print(json.dumps({
    "prefix": os.path.realpath(sys.prefix),
    "torch": torch.__version__,
    "sentence_transformers": sentence_transformers.__version__,
    "modules": [os.path.realpath(module.__file__) for module in (fastapi, numpy, PIL, sentence_transformers, torch, uvicorn)],
}))
`], { encoding: 'utf8', env: verificationEnv }));
const resolvedRuntime = realpathSync(runtimeRoot);
if (probe.prefix !== resolvedRuntime) {
  throw new Error(`Bundled Python resolved the wrong prefix: ${probe.prefix}`);
}
const escapedRoot = resolvedRuntime.endsWith(path.sep) ? resolvedRuntime : resolvedRuntime + path.sep;
for (const moduleFile of probe.modules) {
  if (!moduleFile.startsWith(escapedRoot)) {
    throw new Error(`Bundled dependency loaded outside the copied runtime: ${moduleFile}`);
  }
}
console.log(`Prepared relocatable Python ${details.version} runtime with torch ${probe.torch} and sentence-transformers ${probe.sentence_transformers}.`);
