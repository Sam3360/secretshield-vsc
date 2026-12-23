import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CliManager } from '../../src/cli/manager';
import { realFs, ResolverFs } from '../../src/cli/resolver';
import { SetupService } from '../../src/setup/service';
import { venvPython, venvScript } from '../../src/setup/pypi';
import { SetupStore } from '../../src/setup/store';
import { FakeHttp } from './fakeHttp';
import { rmrf, tmpDir } from './fakeCli';
import { ok, pythonProbe, ScriptedRun } from './scriptedRun';

/** A file system that only "sees" files below the given roots, so the real machine's installed tools cannot leak into a test. */
export function rootedFs(...roots: string[]): ResolverFs {
  const inside = (p: string) => roots.some((r) => path.resolve(p) === path.resolve(r) || path.resolve(p).startsWith(path.resolve(r) + path.sep));
  return {
    isFile: async (p) => inside(p) && realFs.isFile(p),
    isExecutable: async (p) => inside(p) && realFs.isExecutable(p),
    listDir: async (p) => (inside(p) ? realFs.listDir(p) : [])
  };
}

/**
 * An in-memory file system for *simulated* platforms. Paths are strings in the simulated platform's own style
 * (`/usr/bin/python3`, `C:\\Tools\\python.exe`), so discovery logic that applies that platform's rules sees a
 * consistent world no matter which OS the tests run on. (Mixing a simulated platform with real host paths, such as
 * `C:\\Users\\x\\bin` read with POSIX rules, makes every file invisible.)
 */
export function virtualFs(files: Set<string>, sep: string): ResolverFs {
  return {
    isFile: async (p) => files.has(p),
    isExecutable: async (p) => files.has(p),
    listDir: async (p) => {
      const prefix = p.endsWith(sep) ? p : p + sep;
      return [...new Set([...files].filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length).split(sep)[0]))];
    }
  };
}

export interface SetupEnv {
  root: string;
  storage: string;
  home: string;
  pathDir: string;
  run: ScriptedRun;
  http: FakeHttp;
  store: SetupStore;
  memento: Map<string, unknown>;
  manager: CliManager;
  svc: SetupService;
  /** The file system this machine presents (virtual for simulated platforms, rooted in a temp dir otherwise). */
  fs: ResolverFs;
  /** A second, independent service sharing the same storage, like another VS Code window. */
  anotherWindow(): SetupService;
  configured: { value: string };
  log: string[];
  /** File name the program has on this platform. */
  exeName: string;
  /** Put an executable file somewhere the simulated machine can see it. */
  touchExe(p: string): string;
  /** Make `exe` answer `--version` with this version (like a working SecretShield). */
  answerVersion(exe: string, version: string): void;
  /** Install a fake Python 3.x at pathDir/python3 that can create venvs and "pip install" the program. */
  /** `opts` is read live on every call, so a test can change it between attempts (e.g. network comes back). */
  addPython(version?: [number, number, number], opts?: { pipFails?: string; venvFails?: string; installedVersion?: string }): string;
  dispose(): void;
}

export interface SetupEnvOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  /**
   * Use paths in the simulated platform's style and an in-memory file system, instead of real temp directories.
   * Defaults to true whenever `platform` differs from the host. Virtual machines can assess and plan but cannot
   * install (nothing real is created); use them for platform-matrix and failure-before-install tests.
   */
  virtual?: boolean;
  lockWaitMs?: number;
  /** Use a stub manager (state fixed as "missing") so non-host platforms can be simulated. */
  stubManager?: boolean;
}

/** A hermetic machine: temp dirs for PATH, home and storage; scripted processes; fake HTTP. Nothing real is installed or contacted. */
export function makeSetupEnv(o: SetupEnvOptions = {}): SetupEnv {
  const platform = o.platform ?? process.platform;
  const win = platform === 'win32';
  const virtual = o.virtual ?? platform !== process.platform;
  const pp = win ? path.win32 : path.posix;
  const root = fs.realpathSync(tmpDir('ss-env-'));
  const storage = path.join(root, 'storage');
  // Virtual machines use simulated-platform paths; real ones use real directories.
  const home = virtual ? (win ? 'C:\\sim\\home' : '/sim/home') : path.join(root, 'home');
  const pathDir = virtual ? (win ? 'C:\\sim\\bin' : '/sim/bin') : path.join(root, 'bin');
  const virtualFiles = new Set<string>();
  if (!virtual) {
    fs.mkdirSync(home);
    fs.mkdirSync(pathDir);
  }
  const run = new ScriptedRun();
  const http = new FakeHttp();
  const memento = new Map<string, unknown>();
  const store = new SetupStore({ get: (k) => memento.get(k) as never, update: async (k, v) => void (v === undefined ? memento.delete(k) : memento.set(k, v)) }, storage);
  const configured = { value: '' };
  const log: string[] = [];
  const fsx = virtual ? virtualFs(virtualFiles, win ? '\\' : '/') : rootedFs(root);
  const env = { PATH: pathDir } as NodeJS.ProcessEnv;

  const manager = o.stubManager
    ? (({ state: { kind: 'missing', message: 'not found', searched: [] }, refresh: async () => manager.state, ready: false } as unknown) as CliManager)
    : new CliManager({ getConfigured: () => configured.value, getManaged: () => store.readInstall()?.path, run: run.run, platform, env, homedir: home, fs: fsx });

  const mkService = (m: CliManager) => new SetupService({ storageDir: storage, store, manager: m, http, run: run.run, platform, arch: o.arch ?? process.arch, env, homedir: home, fs: fsx, lockWaitMs: o.lockWaitMs ?? 300, log: (l) => log.push(l) });
  const svc = mkService(manager);

  const e: SetupEnv = {
    root, storage, home, pathDir, run, http, store, memento, manager, svc, configured, log,
    fs: fsx,
    exeName: win ? 'secretshield.exe' : 'secretshield',
    anotherWindow() {
      return mkService(new CliManager({ getConfigured: () => configured.value, getManaged: () => store.readInstall()?.path, run: run.run, platform, env, homedir: home, fs: fsx }));
    },
    touchExe(p) {
      if (virtual) {
        virtualFiles.add(p);
        return p;
      }
      if (!path.isAbsolute(p)) {
        throw new Error(`touchExe refuses to create a file at a non-absolute path: ${p}`);
      }
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, '#!/bin/sh\n', { mode: 0o755 });
      return p;
    },
    answerVersion(exe, version) {
      run.when((c) => c.command === exe && c.args[0] === '--version', ok(`secretshield ${version}\n`));
    },
    addPython(version = [3, 12, 3], opts = {}) {
      // Virtual machines use the simulated platform's path rules; real ones the host's (never mix them: a foreign
      // join of a host path yields a relative name that would be written into the current directory).
      const py = e.touchExe((virtual ? pp : path).join(pathDir, win ? 'python.exe' : 'python3'));
      run.on((c) => (c.command === py && c.args[0] === '-c' && /version_info/.test(c.args[1]) ? pythonProbe(version, py) : undefined));
      // venv creation and pip installs performed by the venv's own interpreter
      run.on((c) => {
        if (c.command === py && c.args[0] === '-m' && c.args[1] === 'venv') {
          if (opts.venvFails) {
            return { exitCode: 1, signal: null, stdout: '', stderr: opts.venvFails, timedOut: false, cancelled: false, truncated: false };
          }
          const dir = c.args[2];
          fs.mkdirSync(path.dirname(venvPython(dir, platform)), { recursive: true });
          fs.writeFileSync(venvPython(dir, platform), '', { mode: 0o755 });
          return ok();
        }
        if (/python-[^/\\]+[/\\](bin|Scripts)[/\\]python(\.exe)?$/.test(c.command) && c.args.includes('pip') && c.args.includes('install')) {
          if (opts.pipFails) {
            return { exitCode: 1, signal: null, stdout: '', stderr: opts.pipFails, timedOut: false, cancelled: false, truncated: false };
          }
          const dir = path.dirname(path.dirname(c.command));
          const exe = venvScript(dir, platform);
          fs.writeFileSync(exe, '#!/bin/sh\n', { mode: 0o755 });
          e.answerVersion(exe, opts.installedVersion ?? '0.13.2');
          return ok('Successfully installed secretshield');
        }
        return undefined;
      });
      return py;
    },
    dispose() {
      rmrf(root);
      void os;
    }
  };
  return e;
}
