import * as fs from 'fs';
import * as os from 'os';
import * as nodePath from 'path';
import { CliManager, InstallState } from '../cli/manager';
import { ResolverFs } from '../cli/resolver';
import { RunFn } from '../cli/runner';
import { SecretShieldCli } from '../cli/secretshield';
import { isCompatible, MIN_VERSION } from '../cli/version';
import { CancelledError } from '../utils/types';
import { SetupError } from './errors';
import { HttpClient } from './httpClient';
import { MIN_PYTHON, standaloneAssetFor, StandaloneAsset } from './platform';
import { detectPython, PythonInfo } from './python';
import { installViaUser, installViaVenv, PipDeps } from './pypi';
import { resolveLatestRelease } from './release';
import { installStandalone } from './standalone';
import { InstallMethod, SetupStore } from './store';

export interface SetupDeps {
  storageDir: string;
  store: SetupStore;
  manager: CliManager;
  http: HttpClient;
  run: RunFn;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  fs?: ResolverFs;
  /** How long to wait for another window's setup to finish before giving up (default 2 minutes). */
  lockWaitMs?: number;
  log(line: string): void;
}

export interface PlannedMethod {
  id: InstallMethod;
  title: string;
  /** One or two sentences saying exactly what will happen; shown to the user before anything is installed. */
  description: string;
}

export interface SetupAssessment {
  state: InstallState;
  /** True when SecretShield cannot be used and the extension may offer to set it up. */
  needed: boolean;
  /** Ways to install here, best first. Empty if none is possible. */
  methods: PlannedMethod[];
  /** Why methods are missing (e.g. "No Python interpreter was found."). */
  problems: string[];
  python?: PythonInfo;
  standalone?: StandaloneAsset;
}

export type SetupResult =
  | { ok: true; status: 'installed' | 'already-installed'; path: string; version: string; method?: InstallMethod }
  | { ok: false; error: SetupError; /** Other methods that could be tried. */ remaining: InstallMethod[] };

export interface RunOptions {
  method?: InstallMethod;
  signal?: AbortSignal;
  progress?(message: string, fraction?: number): void;
}

/**
 * Setup is offered when the CLI is missing, or when a copy found on PATH / in a standard location is unusable.
 * An explicit `secretshield.executablePath` is the user's decision and is never overridden or "fixed".
 */
export function needsSetup(s: InstallState): boolean {
  return s.kind === 'missing' || ((s.kind === 'incompatible' || s.kind === 'error') && s.source !== 'setting');
}

const LOCK_FILE = 'setup.lock';
const LOCK_STALE_MS = 30 * 60_000;
const DAY = 24 * 60 * 60_000;

export class SetupService {
  private inflight: Promise<SetupResult> | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly homedir: string;

  constructor(private readonly d: SetupDeps) {
    this.platform = d.platform ?? process.platform;
    this.arch = d.arch ?? process.arch;
    this.env = d.env ?? process.env;
    this.homedir = d.homedir ?? os.homedir();
  }

  get store(): SetupStore {
    return this.d.store;
  }

  get running(): boolean {
    return this.inflight !== undefined;
  }

  /** Look at this machine and say what could be installed. Changes nothing. */
  async assess(signal?: AbortSignal): Promise<SetupAssessment> {
    const state = this.d.manager.state.kind === 'unknown' || this.d.manager.state.kind === 'checking' ? await this.d.manager.refresh(signal) : this.d.manager.state;
    const needed = needsSetup(state);
    const methods: PlannedMethod[] = [];
    const problems: string[] = [];
    let python: PythonInfo | undefined;
    if (needed) {
      const det = await detectPython({ platform: this.platform, env: this.env, homedir: this.homedir, run: this.d.run, fs: this.d.fs, signal });
      python = det.python;
      problems.push(...det.problems);
      const standalone = standaloneAssetFor(this.platform, this.arch);
      if (python) {
        methods.push({
          id: 'pypi-venv',
          title: 'Install with Python (recommended)',
          description: `Creates a private virtual environment (Python ${python.version.join('.')}) in this extension's storage and installs the "secretshield" package from PyPI. No administrator rights; your own Python is not modified.`
        });
      } else if (!det.seen.length) {
        problems.push(`Python ${MIN_PYTHON.join('.')} or newer is needed for the PyPI method.`);
      }
      if (standalone) {
        methods.push({
          id: 'standalone',
          title: python ? 'Download the standalone build (no Python needed)' : 'Download the standalone build',
          description: `Downloads SecretShield's prebuilt ${standalone.label} program from its GitHub release, checks its SHA-256 checksum, and keeps it in this extension's storage. No Python or administrator rights needed.`
        });
      } else {
        problems.push(`There is no prebuilt SecretShield for ${this.platform} ${this.arch}.`);
      }
      if (python) {
        methods.push({
          id: 'pypi-user',
          title: 'Install with pip for the current user',
          description: `Runs "pip install --user secretshield" with Python ${python.version.join('.')}. Use this if virtual environments are not available on your system.`
        });
      }
      return { state, needed, methods, problems, python, standalone };
    }
    return { state, needed, methods, problems, python, standalone: standaloneAssetFor(this.platform, this.arch) };
  }

  /**
   * Make SecretShield available. Safe to call repeatedly and from several windows:
   *  - a working installation (any source) is reused and nothing is installed;
   *  - calls made while a setup is running share that one run;
   *  - a lock file stops two VS Code windows from installing at once, and the check is repeated once the lock is held.
   */
  run(opts: RunOptions = {}): Promise<SetupResult> {
    if (this.inflight) {
      return this.inflight;
    }
    const p = this.runLocked(opts).finally(() => {
      this.inflight = undefined;
    });
    this.inflight = p;
    return p;
  }

  private async runLocked(opts: RunOptions): Promise<SetupResult> {
    const progress = opts.progress ?? (() => undefined);
    try {
      await fs.promises.mkdir(this.d.storageDir, { recursive: true });
      const release = await this.acquireLock(opts.signal);
      try {
        return await this.runInner(opts, progress);
      } finally {
        await release();
      }
    } catch (e) {
      return { ok: false, error: this.toSetupError(e), remaining: [] };
    }
  }

  private toSetupError(e: unknown): SetupError {
    if (e instanceof SetupError) {
      return e;
    }
    if (e instanceof CancelledError) {
      return new SetupError('cancelled', 'Setup was cancelled.');
    }
    return new SetupError('internal', `Setup failed unexpectedly: ${(e as Error)?.message ?? e}`);
  }

  private async runInner(opts: RunOptions, progress: NonNullable<RunOptions['progress']>): Promise<SetupResult> {
    const signal = opts.signal;
    const check = () => {
      if (signal?.aborted) {
        throw new SetupError('cancelled', 'Setup was cancelled.');
      }
    };
    check();
    progress('Checking for an existing SecretShield…');
    let state = await this.d.manager.refresh(signal);
    if (state.kind === 'ready') {
      this.d.log(`SecretShield ${state.version.raw} already available at ${state.path}; nothing to install.`);
      return { ok: true, status: 'already-installed', path: state.path, version: state.version.raw };
    }
    if (!needsSetup(state)) {
      return { ok: false, error: new SetupError('internal', state.kind === 'invalid-setting' ? state.message : 'The configured SecretShield executable is not usable. Fix or clear secretshield.executablePath; the extension will not override it.'), remaining: [] };
    }

    const assessment = await this.assess(signal);
    check();
    const order = assessment.methods.map((m) => m.id);
    const method = opts.method ?? order[0];
    if (!method || !order.includes(method)) {
      return { ok: false, error: this.noMethodError(assessment, opts.method), remaining: order };
    }
    const remaining = order.filter((m) => m !== method);
    this.d.log(`Setting up SecretShield using method "${method}".`);

    let installed: { exe: string; dir?: string };
    try {
      installed = await this.install(method, assessment, signal, progress);
    } catch (e) {
      const err = this.toSetupError(e);
      this.d.log(`Setup failed (${err.kind}): ${err.message}${err.detail ? `\n${err.detail}` : ''}`);
      return { ok: false, error: err, remaining };
    }

    // Prove the installed program works before anything points at it.
    progress('Verifying the installation…');
    try {
      const version = await new SecretShieldCli(installed.exe, this.d.run).version(signal);
      if (!isCompatible(version)) {
        throw new SetupError('verify-failed', `The installed SecretShield is version ${version.raw}, older than the ${MIN_VERSION.raw} this extension needs.`);
      }
      const previous = this.d.store.readInstall();
      await this.d.store.writeInstall({ method, path: installed.exe, version: version.raw, installedAt: new Date().toISOString(), dir: installed.dir });
      state = await this.d.manager.refresh(signal);
      if (state.kind !== 'ready') {
        await this.d.store.clearInstall();
        if (previous) {
          await this.d.store.writeInstall(previous);
        }
        throw new SetupError('verify-failed', 'SecretShield was installed but the extension could not start it.', state.kind === 'incompatible' || state.kind === 'error' ? state.message : undefined);
      }
      if (previous?.dir && previous.dir !== installed.dir) {
        await removeDir(previous.dir);
      }
      await this.cleanupOrphans(installed.dir);
      this.d.log(`SecretShield ${version.raw} installed at ${installed.exe}`);
      return { ok: true, status: 'installed', path: installed.exe, version: version.raw, method };
    } catch (e) {
      if (installed.dir) {
        await removeDir(installed.dir);
      }
      const err = e instanceof SetupError ? e : e instanceof CancelledError ? new SetupError('cancelled', 'Setup was cancelled.') : new SetupError('verify-failed', `The installed SecretShield did not run: ${(e as Error).message}`, (e as { detail?: string }).detail);
      this.d.log(`Verification failed (${err.kind}): ${err.message}${err.detail ? `\n${err.detail}` : ''}`);
      return { ok: false, error: err, remaining };
    }
  }

  private noMethodError(a: SetupAssessment, requested: InstallMethod | undefined): SetupError {
    if (requested) {
      return new SetupError('unsupported-platform', 'That installation method is not available on this machine.');
    }
    const kind = a.python ? 'unsupported-platform' : a.problems.some((p) => /too old/.test(p)) ? 'python-too-old' : 'python-missing';
    return new SetupError(kind, `SecretShield cannot be installed automatically here. ${a.problems.join(' ')}`.trim());
  }

  private async install(method: InstallMethod, a: SetupAssessment, signal: AbortSignal | undefined, progress: NonNullable<RunOptions['progress']>): Promise<{ exe: string; dir?: string }> {
    if (method === 'standalone') {
      const asset = a.standalone;
      if (!asset) {
        throw new SetupError('unsupported-platform', `There is no prebuilt SecretShield for ${this.platform} ${this.arch}.`);
      }
      progress('Looking up the latest SecretShield release…');
      const release = await resolveLatestRelease(this.d.http, { signal });
      return installStandalone(release, asset, { http: this.d.http, storageDir: this.d.storageDir, signal, log: this.d.log, progress });
    }
    if (!a.python) {
      throw new SetupError('python-missing', `Python ${MIN_PYTHON.join('.')} or newer was not found.`);
    }
    const pip: PipDeps = { run: this.d.run, platform: this.platform, env: this.env, storageDir: this.d.storageDir, signal, log: this.d.log, progress };
    return method === 'pypi-venv' ? installViaVenv(a.python, pip) : installViaUser(a.python, pip);
  }

  /** Delete the copy the extension installed. Does not touch anything the user installed. */
  async remove(): Promise<{ removed: boolean }> {
    const rec = this.d.store.readInstall();
    if (!rec) {
      return { removed: false };
    }
    if (rec.dir) {
      await removeDir(rec.dir);
    }
    await this.d.store.clearInstall();
    await this.d.manager.refresh().catch(() => undefined);
    return { removed: true };
  }

  /** Cross-window lock: two windows starting together must not both install. */
  private async acquireLock(signal?: AbortSignal): Promise<() => Promise<void>> {
    const lock = nodePath.join(this.d.storageDir, LOCK_FILE);
    const deadline = Date.now() + (this.d.lockWaitMs ?? 120_000);
    for (;;) {
      try {
        const fh = await fs.promises.open(lock, 'wx', 0o600);
        await fh.writeFile(`${process.pid} ${new Date().toISOString()}\n`);
        await fh.close();
        return async () => {
          await fs.promises.rm(lock, { force: true });
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw e;
        }
        const age = await fs.promises.stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
        if (age > LOCK_STALE_MS) {
          await fs.promises.rm(lock, { force: true });
          continue;
        }
        if (signal?.aborted) {
          throw new SetupError('cancelled', 'Setup was cancelled.');
        }
        if (Date.now() >= deadline) {
          throw new SetupError('internal', 'Another VS Code window is still setting up SecretShield. Wait for it to finish, then try again.');
        }
        await new Promise((r) => setTimeout(r, Math.min(500, Math.max(10, (this.d.lockWaitMs ?? 120_000) / 10))));
      }
    }
  }

  /** Remove leftovers of interrupted setups (old partial downloads and environments), never the active install. */
  private async cleanupOrphans(keep: string | undefined): Promise<void> {
    let names: string[];
    try {
      names = await fs.promises.readdir(this.d.storageDir);
    } catch {
      return;
    }
    const current = this.d.store.readInstall()?.dir;
    for (const n of names) {
      const full = nodePath.join(this.d.storageDir, n);
      if (!/^(tmp|python|standalone)-/.test(n) || full === keep || full === current) {
        continue;
      }
      const age = await fs.promises.stat(full).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > DAY) {
        await removeDir(full);
      }
    }
  }
}

async function removeDir(dir: string): Promise<void> {
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
}
