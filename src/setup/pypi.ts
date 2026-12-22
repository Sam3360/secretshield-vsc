import * as fs from 'fs';
import * as nodePath from 'path';
import { RunFn, RunResult } from '../cli/runner';
import { SetupError } from './errors';
import { PIP_REQUIREMENT } from './platform';
import { PythonInfo } from './python';

export interface PipDeps {
  run: RunFn;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Directory the extension may create environments in (its global storage). */
  storageDir: string;
  signal?: AbortSignal;
  /** Receives tool output (never user data) for the output channel. */
  log(line: string): void;
  progress(message: string): void;
}

export interface PipInstall {
  exe: string;
  /** Directory to delete when removing this install (absent for `pip --user`). */
  dir?: string;
}

const VENV_TIMEOUT = 3 * 60_000;
const PIP_TIMEOUT = 15 * 60_000;

/** Environment for Python tools: keep the user's pip configuration (mirrors, proxies) but drop variables that confuse a venv. */
export function pythonEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...env, PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_NO_INPUT: '1', PYTHONUTF8: '1' };
  for (const k of ['PYTHONHOME', 'PYTHONPATH', 'PYTHONSTARTUP', 'PIP_USER', 'PIP_TARGET', 'PIP_PREFIX', 'PIP_REQUIRE_VIRTUALENV']) {
    delete e[k];
  }
  return e;
}

export const venvPython = (dir: string, platform: NodeJS.Platform): string => (platform === 'win32' ? nodePath.win32.join(dir, 'Scripts', 'python.exe') : nodePath.posix.join(dir, 'bin', 'python'));
export const venvScript = (dir: string, platform: NodeJS.Platform): string => (platform === 'win32' ? nodePath.win32.join(dir, 'Scripts', 'secretshield.exe') : nodePath.posix.join(dir, 'bin', 'secretshield'));

/** Turn pip/venv output into an error the user can act on. Exported for tests. */
export function classifyPipFailure(output: string, step: 'venv' | 'pip'): SetupError {
  const o = output;
  if (/externally-managed-environment/i.test(o)) {
    return new SetupError(
      'externally-managed',
      'This Python is "externally managed" (common on Debian, Ubuntu and Homebrew), so pip refuses to install into it. The extension normally avoids this by using its own virtual environment.',
      o
    );
  }
  if (step === 'venv' && /ensurepip is not available|No module named (ensurepip|venv)|python3-venv/i.test(o)) {
    return new SetupError('venv-failed', 'This Python cannot create virtual environments. On Debian/Ubuntu install it with "sudo apt install python3-venv".', o);
  }
  if (/No module named pip|pip: command not found/i.test(o)) {
    return new SetupError('pip-missing', 'pip is not available for this Python.', o);
  }
  if (/Could not find a version that satisfies|No matching distribution|Failed to establish a new connection|Connection (refused|reset|aborted)|Temporary failure in name resolution|Name or service not known|getaddrinfo|ProxyError|SSLError|Read timed out|ConnectTimeout|NewConnectionError|Max retries exceeded/i.test(o)) {
    return new SetupError('network', 'pip could not download SecretShield from PyPI. Check your internet connection, proxy or firewall.', o);
  }
  if (/Permission denied|Access is denied|EACCES/i.test(o)) {
    return new SetupError('pip-failed', 'Permission was denied while installing SecretShield.', o);
  }
  return new SetupError(step === 'venv' ? 'venv-failed' : 'pip-failed', step === 'venv' ? 'Python could not create a virtual environment.' : 'pip could not install SecretShield.', o);
}

async function runChecked(d: PipDeps, command: string, args: string[], timeoutMs: number, step: 'venv' | 'pip'): Promise<RunResult> {
  const r = await d.run({ command, args, cwd: d.storageDir, env: pythonEnv(d.env), timeoutMs, signal: d.signal, maxStdoutBytes: 8 * 1024 * 1024 });
  if (r.cancelled) {
    throw new SetupError('cancelled', 'Setup was cancelled.');
  }
  if (r.timedOut) {
    throw new SetupError('network', `The ${step === 'venv' ? 'environment creation' : 'download and installation'} did not finish in time and was stopped.`);
  }
  for (const line of (r.stdout + '\n' + r.stderr).split(/\r?\n/).filter(Boolean).slice(-40)) {
    d.log(line);
  }
  if (r.exitCode !== 0) {
    throw classifyPipFailure(r.stderr + '\n' + r.stdout, step);
  }
  return r;
}

/**
 * Install SecretShield into a fresh private virtual environment inside the extension's storage.
 * No administrator rights, no PEP 668 conflicts, nothing on the user's PATH or in their system Python.
 * Virtual environments embed their own path in their launchers, so the directory is created at its final
 * location and deleted if anything fails (never renamed).
 */
export async function installViaVenv(py: PythonInfo, d: PipDeps): Promise<PipInstall> {
  const dir = nodePath.join(d.storageDir, `python-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
  try {
    await fs.promises.mkdir(d.storageDir, { recursive: true });
    d.progress('Creating a private Python environment…');
    await runChecked(d, py.command, [...py.prefixArgs, '-m', 'venv', dir], VENV_TIMEOUT, 'venv');
    const vpy = venvPython(dir, d.platform);
    d.progress('Downloading and installing SecretShield from PyPI…');
    await runChecked(d, vpy, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--upgrade', PIP_REQUIREMENT], PIP_TIMEOUT, 'pip');
    const exe = venvScript(dir, d.platform);
    if (!fs.existsSync(exe)) {
      throw new SetupError('pip-failed', 'pip finished, but the SecretShield program was not created.', `expected ${exe}`);
    }
    return { exe, dir };
  } catch (e) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    throw e;
  }
}

/** Fallback for Pythons that cannot make virtual environments: a per-user pip install (still no admin rights). */
export async function installViaUser(py: PythonInfo, d: PipDeps): Promise<PipInstall> {
  d.progress('Installing SecretShield for the current user with pip…');
  await runChecked(d, py.command, [...py.prefixArgs, '-m', 'pip', 'install', '--user', '--disable-pip-version-check', '--no-input', '--upgrade', PIP_REQUIREMENT], PIP_TIMEOUT, 'pip');
  const r = await runChecked(
    d,
    py.command,
    [...py.prefixArgs, '-c', "import sysconfig;print(sysconfig.get_path('scripts', sysconfig.get_preferred_scheme('user')))"],
    30_000,
    'pip'
  );
  const scriptsDir = r.stdout.trim().split(/\r?\n/).pop() ?? '';
  const exe = (d.platform === 'win32' ? nodePath.win32 : nodePath.posix).join(scriptsDir, d.platform === 'win32' ? 'secretshield.exe' : 'secretshield');
  if (!scriptsDir || !fs.existsSync(exe)) {
    throw new SetupError('pip-failed', 'pip finished, but the SecretShield program could not be located.', `expected ${exe}`);
  }
  return { exe };
}
