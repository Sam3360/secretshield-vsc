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
  lockWaitMs?: number;
  /** Use a stub manager (state fixed as "missing") so non-host platforms can be simulated. */
  stubManager?: boolean;
}

/** A hermetic machine: temp dirs for PATH, home and storage; scripted processes; fake HTTP. Nothing real is installed or contacted. */
export function makeSetupEnv(o: SetupEnvOptions = {}): SetupEnv {
  const root = fs.realpathSync(tmpDir('ss-env-'));
  const storage = path.join(root, 'storage');
  const home = path.join(root, 'home');
  const pathDir = path.join(root, 'bin');
  fs.mkdirSync(home);
  fs.mkdirSync(pathDir);
  const run = new ScriptedRun();
  const http = new FakeHttp();
  const memento = new Map<string, unknown>();
  const store = new SetupStore({ get: (k) => memento.get(k) as never, update: async (k, v) => void (v === undefined ? memento.delete(k) : memento.set(k, v)) }, storage);
  const configured = { value: '' };
  const log: string[] = [];
  const fsx = rootedFs(root);
  const env = { PATH: pathDir } as NodeJS.ProcessEnv;
  const platform = o.platform ?? process.platform;
  const win = platform === 'win32';

  const manager = o.stubManager
    ? (({ state: { kind: 'missing', message: 'not found', searched: [] }, refresh: async () => manager.state, ready: false } as unknown) as CliManager)
    : new CliManager({ getConfigured: () => configured.value, getManaged: () => store.readInstall()?.path, run: run.run, platform, env, homedir: home, fs: fsx });

  const mkService = (m: CliManager) => new SetupService({ storageDir: storage, store, manager: m, http, run: run.run, platform, arch: o.arch ?? process.arch, env, homedir: home, fs: fsx, lockWaitMs: o.lockWaitMs ?? 300, log: (l) => log.push(l) });
  const svc = mkService(manager);

  const e: SetupEnv = {
    root, storage, home, pathDir, run, http, store, memento, manager, svc, configured, log,
    exeName: win ? 'secretshield.exe' : 'secretshield',
    anotherWindow() {
      return mkService(new CliManager({ getConfigured: () => configured.value, getManaged: () => store.readInstall()?.path, run: run.run, platform, env, homedir: home, fs: fsx }));
    },
    touchExe(p) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, '#!/bin/sh\n', { mode: 0o755 });
      return p;
    },
    answerVersion(exe, version) {
      run.when((c) => c.command === exe && c.args[0] === '--version', ok(`secretshield ${version}\n`));
    },
    addPython(version = [3, 12, 3], opts = {}) {
      const py = e.touchExe(path.join(pathDir, win ? 'python.exe' : 'python3'));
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
