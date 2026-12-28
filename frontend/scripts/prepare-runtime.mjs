import { execFileSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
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
    "base_executable": base_executable,
    "base_prefix": os.path.dirname(os.path.dirname(base_executable)),
    "executable_name": os.path.basename(base_executable),
    "version": f"{sys.version_info.major}.{sys.version_info.minor}",
    "site_packages": site_packages,
}))
`], { encoding: 'utf8' }));
const basePython = realpathSync(details.base_prefix);
const baseExecutable = realpathSync(details.base_executable);
const versionedPython = path.join('bin', `python${details.version}`);
const filesystemRoot = path.parse(basePython).root;
const forbiddenPrefixes = ['/usr', '/bin', '/sbin', '/System', '/opt/homebrew', '/usr/local'];
if (basePython === filesystemRoot ||
    forbiddenPrefixes.some((prefix) => basePython === prefix || basePython.startsWith(prefix + path.sep)) ||
    !existsSync(path.join(basePython, versionedPython)) ||
    !existsSync(path.join(basePython, 'lib', `python${details.version}`, 'os.py'))) {
  throw new Error(`Base interpreter is not a standalone Python prefix: ${basePython}`);
}

const linkedLibraries = execFileSync('/usr/bin/otool', ['-L', baseExecutable], { encoding: 'utf8' })
  .split('\n')
  .slice(1)
  .map((line) => line.trim().split(' ')[0])
  .filter(Boolean);
for (const library of linkedLibraries) {
  if (library.startsWith('@executable_path/') || library.startsWith('@loader_path/') ||
      library.startsWith('@rpath/') || library.startsWith('/System/') || library.startsWith('/usr/lib/')) {
    continue;
  }
  throw new Error(`Base interpreter is not relocatable because it links to ${library}`);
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

function validateRelativeSymlinks(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const candidate = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      if (path.isAbsolute(readlinkSync(candidate))) {
        throw new Error(`Bundled runtime contains an absolute symlink: ${candidate}`);
      }
    } else if (entry.isDirectory()) {
      validateRelativeSymlinks(candidate);
    }
  }
}

rmSync(runtimeRoot, { recursive: true, force: true });
execFileSync('/usr/bin/ditto', [basePython, runtimeRoot], { stdio: 'inherit' });
execFileSync('/usr/bin/ditto', [sitePackages, runtimeSitePackages], { stdio: 'inherit' });
prunePythonBytecode(runtimeRoot);
const pythonAlias = path.join(runtimeRoot, 'bin', 'python3');
if (!existsSync(pythonAlias)) symlinkSync(`python${details.version}`, pythonAlias);
validateRelativeSymlinks(runtimeRoot);

const movedRuntime = runtimeRoot + '-relocated-probe';
const movedPython = path.join(movedRuntime, versionedPython);
const verificationEnv = {
  ...process.env,
  PYTHONDONTWRITEBYTECODE: '1',
  PYTHONNOUSERSITE: '1',
};
delete verificationEnv.PYTHONHOME;
delete verificationEnv.PYTHONPATH;
rmSync(movedRuntime, { recursive: true, force: true });
renameSync(runtimeRoot, movedRuntime);
const resolvedMovedRuntime = realpathSync(movedRuntime);
let probe;
try {
  probe = JSON.parse(execFileSync(movedPython, ['-c', `
import json, os, sys
import fastapi, numpy, PIL, sentence_transformers, torch, uvicorn
print(json.dumps({
    "prefix": os.path.realpath(sys.prefix),
    "executable": os.path.realpath(sys.executable),
    "torch": torch.__version__,
    "sentence_transformers": sentence_transformers.__version__,
    "modules": [os.path.realpath(module.__file__) for module in (fastapi, numpy, PIL, sentence_transformers, torch, uvicorn)],
}))
`], { encoding: 'utf8', env: verificationEnv }));
} finally {
  if (existsSync(movedRuntime)) renameSync(movedRuntime, runtimeRoot);
}
const escapedRoot = resolvedMovedRuntime.endsWith(path.sep) ? resolvedMovedRuntime : resolvedMovedRuntime + path.sep;
if (probe.prefix !== resolvedMovedRuntime) {
  throw new Error(`Bundled Python resolved the wrong prefix: ${probe.prefix}`);
}
if (!probe.executable.startsWith(escapedRoot)) {
  throw new Error(`Bundled Python executable escaped the runtime: ${probe.executable}`);
}
for (const moduleFile of probe.modules) {
  if (!moduleFile.startsWith(escapedRoot)) {
    throw new Error(`Bundled dependency loaded outside the copied runtime: ${moduleFile}`);
  }
}
console.log(`Prepared relocatable Python ${details.version} runtime with torch ${probe.torch} and sentence-transformers ${probe.sentence_transformers}.`);
