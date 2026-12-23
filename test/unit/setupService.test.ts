import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { needsSetup } from '../../src/setup/service';
import { standaloneAssetFor } from '../../src/setup/platform';
import { fail, ok } from '../helpers/scriptedRun';
import { sha256 } from '../helpers/fakeHttp';
import { makeSetupEnv, SetupEnv } from '../helpers/setupEnv';
import { InstallState } from '../../src/cli/manager';

const API = 'https://api.github.com/repos/Sam3360/secretshield/releases/latest';
const BASE = 'https://github.com/Sam3360/secretshield/releases/download/v0.13.2';
const linuxAsset = standaloneAssetFor('linux', 'x64')!.name;

/** Serve a Linux standalone build whose "binary" answers --version like SecretShield. */
function serveStandalone(e: SetupEnv, version = '0.13.2'): void {
  const body = Buffer.from(`#!/bin/sh\n# fake standalone ${version}\n`);
  e.http.route(API, { text: JSON.stringify({ tag_name: 'v0.13.2', assets: [{ name: linuxAsset, digest: `sha256:${sha256(body)}` }, { name: 'SHA256SUMS.txt' }] }) });
  e.http.route(`${BASE}/SHA256SUMS.txt`, { text: `${sha256(body)}  ${linuxAsset}\n` });
  e.http.route(`${BASE}/${linuxAsset}`, { body });
  e.run.when((c) => /standalone-[^/\\]+[/\\]secretshield(\.exe)?$/.test(c.command) && c.args[0] === '--version', ok(`secretshield ${version}\n`));
}

suite('Setup service', () => {
  let e: SetupEnv;
  teardown(() => e?.dispose());
  const dirs = (prefix: string) => (fs.existsSync(e.storage) ? fs.readdirSync(e.storage).filter((n) => n.startsWith(prefix)) : []);

  suite('reusing what is already there (nothing is installed)', () => {
    test('a working copy on PATH is reused: no Python probing, no network, no record, no files', async () => {
      e = makeSetupEnv();
      const exe = e.touchExe(path.join(e.pathDir, e.exeName));
      e.answerVersion(exe, '0.13.2');
      const r = await e.svc.run();
      assert.deepStrictEqual([r.ok, r.ok && r.status, r.ok && r.path], [true, 'already-installed', exe]);
      assert.deepStrictEqual(e.http.requests, []);
      assert.ok(!e.run.calls.some((c) => c.args[0] === '-c' || c.args.includes('venv')));
      assert.strictEqual(e.store.readInstall(), undefined);
      assert.deepStrictEqual(dirs(''), ['setup.lock'].filter((n) => fs.existsSync(path.join(e.storage, n))));
    });
    test('the user-configured executable is reused and never overridden', async () => {
      e = makeSetupEnv();
      const exe = e.touchExe(path.join(e.root, 'mine', e.exeName));
      e.answerVersion(exe, '0.12.0');
      e.configured.value = exe;
      const r = await e.svc.run();
      assert.ok(r.ok && r.status === 'already-installed' && r.path === exe);
      assert.strictEqual(e.store.readInstall(), undefined);
    });
    test('a user setting that points at nothing is NOT "fixed" by installing something else', async () => {
      e = makeSetupEnv();
      e.addPython();
      e.configured.value = path.join(e.root, 'missing', 'secretshield');
      const r = await e.svc.run();
      assert.ok(!r.ok);
      assert.match(!r.ok ? r.error.message : '', /secretshield\.executablePath/);
      assert.ok(!e.run.calls.some((c) => c.args.includes('venv')), 'no environment was created');
      assert.strictEqual(e.store.readInstall(), undefined);
    });
    test('a too-old copy chosen via the setting is left alone (the user decides)', async () => {
      e = makeSetupEnv();
      const exe = e.touchExe(path.join(e.root, 'old', e.exeName));
      e.answerVersion(exe, '0.9.0');
      e.addPython();
      e.configured.value = exe;
      const r = await e.svc.run();
      assert.ok(!r.ok);
      assert.ok(!e.run.calls.some((c) => c.args.includes('venv')));
    });
    test('assess(): when SecretShield works, setup is not needed and nothing is probed', async () => {
      e = makeSetupEnv();
      const exe = e.touchExe(path.join(e.pathDir, e.exeName));
      e.answerVersion(exe, '0.13.2');
      const a = await e.svc.assess();
      assert.deepStrictEqual([a.needed, a.methods.length, a.state.kind], [false, 0, 'ready']);
      assert.ok(!e.run.calls.some((c) => c.args[0] === '-c'));
    });
  });

  suite('PyPI method (private virtual environment)', () => {
    test('installs, verifies, records the install and makes it the active executable', async () => {
      e = makeSetupEnv();
      e.addPython();
      const msgs: string[] = [];
      const r = await e.svc.run({ progress: (m) => msgs.push(m) });
      assert.ok(r.ok && r.status === 'installed' && r.method === 'pypi-venv');
      const rec = e.store.readInstall()!;
      assert.deepStrictEqual([rec.method, rec.version, rec.path], ['pypi-venv', '0.13.2', r.ok ? r.path : '']);
      assert.ok(rec.dir!.startsWith(e.storage));
      assert.deepStrictEqual([e.manager.state.kind, (e.manager.state as { source: string }).source], ['ready', 'managed']);
      assert.ok(msgs.includes('Verifying the installation…'));
    });
    test('idempotent: a second run reuses the install — no second environment, no pip, no network', async () => {
      e = makeSetupEnv();
      e.addPython();
      await e.svc.run();
      const venvs = e.run.calls.filter((c) => c.args.includes('venv')).length;
      const pips = e.run.calls.filter((c) => c.args.includes('pip')).length;
      const r2 = await e.svc.run();
      assert.ok(r2.ok && r2.status === 'already-installed');
      assert.strictEqual(e.run.calls.filter((c) => c.args.includes('venv')).length, venvs);
      assert.strictEqual(e.run.calls.filter((c) => c.args.includes('pip')).length, pips);
      assert.strictEqual(dirs('python-').length, 1);
    });
    test('"repeated activation": many simultaneous requests share ONE installation', async () => {
      e = makeSetupEnv();
      e.addPython();
      const results = await Promise.all(Array.from({ length: 6 }, () => e.svc.run()));
      assert.ok(results.every((r) => r.ok && r.status === 'installed'));
      assert.strictEqual(new Set(results.map((r) => (r.ok ? r.path : ''))).size, 1);
      assert.strictEqual(e.run.calls.filter((c) => c.args.includes('venv')).length, 1);
      assert.strictEqual(dirs('python-').length, 1);
    });
    test('a second window starting at the same time waits for the lock, then finds the finished install', async () => {
      e = makeSetupEnv({ lockWaitMs: 5000 });
      e.addPython();
      const [a, b] = await Promise.all([e.svc.run(), e.anotherWindow().run()]);
      assert.ok(a.ok && b.ok);
      assert.strictEqual(e.run.calls.filter((c) => c.args.includes('venv')).length, 1, 'only one of the two windows installed');
      assert.deepStrictEqual([a, b].map((r) => (r.ok ? r.status : '')).sort(), ['already-installed', 'installed']);
      assert.strictEqual(dirs('python-').length, 1);
    });
    test('pip --user method works when chosen explicitly', async () => {
      e = makeSetupEnv();
      const py = e.addPython();
      const scripts = path.join(e.root, 'userbin');
      const exe = e.touchExe(path.join(scripts, e.exeName));
      e.answerVersion(exe, '0.13.2');
      e.run.when((c) => c.command === py && c.args.includes('--user'), ok());
      e.run.when((c) => c.command === py && c.args[0] === '-c' && /sysconfig/.test(c.args[1]), ok(scripts + '\n'));
      const r = await e.svc.run({ method: 'pypi-user' });
      assert.ok(r.ok && r.method === 'pypi-user' && r.path === exe);
      assert.strictEqual(e.store.readInstall()!.dir, undefined);
    });
  });

  suite('standalone method', () => {
    test('no Python at all: the standalone build is used automatically (when this platform has one)', async function () {
      if (process.platform !== 'linux' || process.arch !== 'x64') {
        this.skip();
      }
      e = makeSetupEnv();
      serveStandalone(e);
      const r = await e.svc.run();
      assert.ok(r.ok && r.status === 'installed' && r.method === 'standalone');
      assert.ok(dirs('standalone-0.13.2-').length === 1);
      assert.strictEqual(e.manager.state.kind, 'ready');
      assert.deepStrictEqual(dirs('tmp-'), []);
    });
    test('a checksum failure installs nothing and records nothing', async function () {
      if (process.platform !== 'linux' || process.arch !== 'x64') {
        this.skip();
      }
      e = makeSetupEnv();
      serveStandalone(e);
      e.http.route(`${BASE}/${linuxAsset}`, { body: Buffer.from('tampered') });
      const r = await e.svc.run();
      assert.ok(!r.ok && r.error.kind === 'checksum-mismatch');
      assert.strictEqual(e.store.readInstall(), undefined);
      assert.deepStrictEqual(dirs('standalone-'), []);
    });
    test('offline: a release-unavailable error with a clear message', async function () {
      if (process.platform !== 'linux' || process.arch !== 'x64') {
        this.skip();
      }
      e = makeSetupEnv();
      const { SetupError } = require('../../src/setup/errors');
      e.http.route(API, { error: new SetupError('network', 'offline') }).route('https://github.com/Sam3360/secretshield/releases/latest', { error: new SetupError('network', 'offline') });
      const r = await e.svc.run();
      assert.ok(!r.ok && r.error.kind === 'release-unavailable' && /internet/.test(r.error.message));
    });
  });

  suite('when something cannot be done', () => {
    test('no Python and no standalone build for this platform: python-missing with reasons, nothing started', async () => {
      e = makeSetupEnv({ arch: 'arm64', platform: 'linux', virtual: true });
      const r = await e.svc.run();
      assert.ok(!r.ok && r.error.kind === 'python-missing');
      assert.match(r.ok ? '' : r.error.message, /No Python interpreter was found/);
      assert.match(r.ok ? '' : r.error.message, /no prebuilt SecretShield for linux arm64/);
      assert.ok(!e.run.calls.some((c) => c.args.includes('venv')));
    });
    test('Python too old and no standalone build: python-too-old', async () => {
      // Virtual: the outcome must not depend on which OS runs the test (see virtualFs).
      e = makeSetupEnv({ arch: 'arm64', platform: 'linux', virtual: true });
      e.addPython([3, 8, 10]);
      const r = await e.svc.run();
      assert.ok(!r.ok && r.error.kind === 'python-too-old');
    });
    test('pip cannot reach PyPI: a network error, the other methods are offered, nothing is left or recorded', async () => {
      e = makeSetupEnv();
      e.addPython([3, 12, 3], { pipFails: 'Failed to establish a new connection\nNo matching distribution found for secretshield>=0.10.0' });
      const r = await e.svc.run();
      assert.ok(!r.ok && r.error.kind === 'network');
      assert.ok(!r.ok && r.remaining.includes('pypi-user'));
      assert.strictEqual(e.store.readInstall(), undefined);
      assert.deepStrictEqual(dirs('python-'), []);
    });
    test('venv unavailable (Debian without python3-venv): specific error, other methods offered', async () => {
      e = makeSetupEnv();
      e.addPython([3, 12, 3], { venvFails: 'ensurepip is not available. install the python3-venv package' });
      const r = await e.svc.run();
      assert.ok(!r.ok && r.error.kind === 'venv-failed' && /python3-venv/.test(r.error.message));
      assert.ok(!r.ok && r.remaining.includes('pypi-user'));
    });
    test('RETRY after a failure succeeds and does not leave the first attempt behind', async () => {
      e = makeSetupEnv();
      const behaviour = { pipFails: 'Temporary failure in name resolution' as string | undefined };
      e.addPython([3, 12, 3], behaviour);
      const first = await e.svc.run();
      assert.ok(!first.ok && first.error.kind === 'network');
      assert.deepStrictEqual(dirs('python-'), []);
      behaviour.pipFails = undefined; // the network comes back
      const second = await e.svc.run();
      assert.ok(second.ok && second.status === 'installed');
      assert.strictEqual(dirs('python-').length, 1);
      assert.ok(!fs.existsSync(path.join(e.storage, 'setup.lock')));
    });
    test('the installed program is too old: verification fails, the environment is removed, nothing recorded', async () => {
      e = makeSetupEnv();
      e.addPython([3, 12, 3], { installedVersion: '0.9.0' });
      const r = await e.svc.run();
      assert.ok(!r.ok && r.error.kind === 'verify-failed' && /0\.10\.0/.test(r.error.message));
      assert.strictEqual(e.store.readInstall(), undefined);
      assert.deepStrictEqual(dirs('python-'), []);
    });
    test('the installed program does not run: verification fails and everything is removed', async () => {
      e = makeSetupEnv();
      e.addPython();
      e.run.prepend((c) => (/python-[^/\\]+[/\\](bin|Scripts)[/\\]secretshield(\.exe)?$/.test(c.command) ? fail(1, 'Segmentation fault') : undefined));
      const r = await e.svc.run();
      assert.ok(!r.ok && r.error.kind === 'verify-failed');
      assert.strictEqual(e.store.readInstall(), undefined);
      assert.deepStrictEqual(dirs('python-'), []);
    });
    test('cancelling during pip stops the work, reports "cancelled", and cleans up everything', async () => {
      e = makeSetupEnv();
      e.addPython();
      const ctl = new AbortController();
      e.run.prepend((c) => {
        if (c.args.includes('pip') && c.args.includes('install')) {
          ctl.abort(); // the user pressed Cancel while pip was running
          return { exitCode: null, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: true, truncated: false };
        }
        return undefined;
      });
      const r = await e.svc.run({ signal: ctl.signal });
      assert.ok(!r.ok && r.error.kind === 'cancelled');
      assert.strictEqual(e.store.readInstall(), undefined);
      assert.deepStrictEqual(dirs('python-'), []);
      assert.ok(!fs.existsSync(path.join(e.storage, 'setup.lock')));
    });
    test('an already-aborted signal does nothing at all', async () => {
      e = makeSetupEnv();
      e.addPython();
      const c = new AbortController();
      c.abort();
      const r = await e.svc.run({ signal: c.signal });
      assert.ok(!r.ok && r.error.kind === 'cancelled');
      assert.strictEqual(e.run.calls.length, 0);
    });
    test('requesting a method that is not available is refused', async () => {
      e = makeSetupEnv();
      const r = await e.svc.run({ method: 'pypi-venv' });
      assert.ok(!r.ok && r.error.kind === 'unsupported-platform');
    });
  });

  suite('existing but unusable copies, stale records, upgrades', () => {
    test('a too-old copy on PATH triggers setup, and the new managed copy takes precedence over it', async () => {
      e = makeSetupEnv();
      const old = e.touchExe(path.join(e.pathDir, e.exeName));
      e.answerVersion(old, '0.9.0');
      e.addPython();
      assert.strictEqual((await e.manager.refresh()).kind, 'incompatible');
      const r = await e.svc.run();
      assert.ok(r.ok && r.status === 'installed');
      assert.strictEqual((e.manager.state as { source: string }).source, 'managed');
      assert.strictEqual(fs.existsSync(old), true, 'the user\'s own copy is never touched');
    });
    test('a record pointing at a deleted program is ignored and setup runs again', async () => {
      e = makeSetupEnv();
      e.addPython();
      await e.svc.run();
      const rec = e.store.readInstall()!;
      fs.rmSync(rec.dir!, { recursive: true, force: true });
      assert.strictEqual((await e.manager.refresh()).kind, 'missing');
      const r = await e.svc.run();
      assert.ok(r.ok && r.status === 'installed');
      assert.notStrictEqual(e.store.readInstall()!.path, rec.path);
      assert.strictEqual(dirs('python-').length, 1);
    });
    test('a corrupt record file is treated as "nothing installed"', async () => {
      e = makeSetupEnv();
      fs.mkdirSync(e.storage, { recursive: true });
      fs.writeFileSync(path.join(e.storage, 'managed-install.json'), '{not json');
      assert.strictEqual(e.store.readInstall(), undefined);
      fs.writeFileSync(path.join(e.storage, 'managed-install.json'), JSON.stringify({ method: 'evil', path: 5 }));
      assert.strictEqual(e.store.readInstall(), undefined);
    });
    test('upgrade (re-run after a previous managed install became incompatible) replaces the old directory', async () => {
      e = makeSetupEnv();
      e.addPython([3, 12, 3], { installedVersion: '0.13.2' });
      await e.svc.run();
      const first = e.store.readInstall()!;
      // The managed copy is now reported as too old (e.g. replaced by something else).
      e.run.prepend((c) => (c.command === first.path && c.args[0] === '--version' ? ok('secretshield 0.9.0\n') : undefined));
      assert.strictEqual((await e.manager.refresh()).kind, 'incompatible');
      const r = await e.svc.run();
      assert.ok(r.ok && r.status === 'installed');
      assert.ok(!fs.existsSync(first.dir!), 'the superseded environment is deleted');
    });
    test('leftovers of interrupted setups are cleaned when old; fresh ones (maybe another window) are kept', async () => {
      e = makeSetupEnv();
      e.addPython();
      fs.mkdirSync(path.join(e.storage, 'python-stale'), { recursive: true });
      fs.mkdirSync(path.join(e.storage, 'tmp-stale'), { recursive: true });
      fs.mkdirSync(path.join(e.storage, 'python-fresh'), { recursive: true });
      fs.mkdirSync(path.join(e.storage, 'unrelated-dir'), { recursive: true });
      const old = new Date(Date.now() - 3 * 24 * 3600_000);
      fs.utimesSync(path.join(e.storage, 'python-stale'), old, old);
      fs.utimesSync(path.join(e.storage, 'tmp-stale'), old, old);
      await e.svc.run();
      assert.ok(!fs.existsSync(path.join(e.storage, 'python-stale')));
      assert.ok(!fs.existsSync(path.join(e.storage, 'tmp-stale')));
      assert.ok(fs.existsSync(path.join(e.storage, 'python-fresh')));
      assert.ok(fs.existsSync(path.join(e.storage, 'unrelated-dir')), 'only directories the extension names are ever deleted');
    });
  });

  suite('cross-window lock', () => {
    test('a fresh lock held by someone else makes setup wait, then report clearly', async () => {
      e = makeSetupEnv({ lockWaitMs: 300 });
      e.addPython();
      fs.mkdirSync(e.storage, { recursive: true });
      fs.writeFileSync(path.join(e.storage, 'setup.lock'), '123 now');
      const r = await e.svc.run();
      assert.ok(!r.ok && /Another VS Code window/.test(r.error.message));
      assert.ok(!e.run.calls.some((c) => c.args.includes('venv')));
    });
    test('a stale lock (crashed window) is taken over', async () => {
      e = makeSetupEnv();
      e.addPython();
      fs.mkdirSync(e.storage, { recursive: true });
      const lock = path.join(e.storage, 'setup.lock');
      fs.writeFileSync(lock, 'crashed');
      const old = new Date(Date.now() - 2 * 3600_000);
      fs.utimesSync(lock, old, old);
      assert.ok((await e.svc.run()).ok);
    });
    test('the lock is released after success and after failure', async () => {
      e = makeSetupEnv();
      e.addPython([3, 12, 3], { pipFails: 'boom' });
      await e.svc.run();
      assert.ok(!fs.existsSync(path.join(e.storage, 'setup.lock')));
    });
  });

  suite('removal', () => {
    test('remove() deletes only the extension-installed copy', async () => {
      e = makeSetupEnv();
      e.addPython();
      await e.svc.run();
      const rec = e.store.readInstall()!;
      assert.deepStrictEqual(await e.svc.remove(), { removed: true });
      assert.ok(!fs.existsSync(rec.dir!));
      assert.strictEqual(e.store.readInstall(), undefined);
      assert.strictEqual(e.manager.state.kind, 'missing');
      assert.deepStrictEqual(await e.svc.remove(), { removed: false });
    });
  });

  suite('assessment on each platform (simulated)', () => {
    const matrix: Array<[NodeJS.Platform, string, boolean, string[]]> = [
      ['linux', 'x64', true, ['pypi-venv', 'standalone', 'pypi-user']],
      ['linux', 'x64', false, ['standalone']],
      ['linux', 'arm64', true, ['pypi-venv', 'pypi-user']],
      ['linux', 'arm64', false, []],
      ['darwin', 'arm64', true, ['pypi-venv', 'standalone', 'pypi-user']],
      ['darwin', 'x64', false, ['standalone']],
      ['win32', 'x64', false, ['standalone']],
      ['win32', 'x64', true, ['pypi-venv', 'standalone', 'pypi-user']],
      ['win32', 'arm64', false, ['standalone']],
      ['win32', 'arm64', true, ['pypi-venv', 'standalone', 'pypi-user']],
      ['darwin', 'x64', true, ['pypi-venv', 'standalone', 'pypi-user']],
      ['win32', 'ia32', false, []]
    ];
    for (const [platform, arch, withPython, expected] of matrix) {
      test(`${platform}/${arch} ${withPython ? 'with' : 'without'} Python -> ${expected.join(', ') || 'no automatic method'}`, async () => {
        // Virtual machine in the simulated platform's own path style, so the result is identical on every host OS.
        e = makeSetupEnv({ platform, arch, stubManager: true, virtual: true });
        if (withPython) {
          e.addPython();
        }
        const a = await e.svc.assess();
        assert.strictEqual(a.needed, true);
        assert.deepStrictEqual(a.methods.map((m) => m.id), expected);
        if (!expected.length) {
          assert.ok(a.problems.length > 0);
        }
        for (const m of a.methods) {
          assert.ok(m.description.length > 40, 'every method explains exactly what it will do');
        }
      });
    }
  });

  suite('simulated machines are independent of the host OS (regression)', () => {
    // These tests failed on a Windows host: a simulated Linux/macOS machine was given real Windows temp paths,
    // which POSIX rules cannot parse, so an installed Python was "not found". Simulated machines are now virtual.
    for (const [platform, sample, sep] of [['linux', '/sim/bin', '/'], ['darwin', '/sim/bin', '/'], ['win32', 'C:\\sim\\bin', '\\']] as const) {
      test(`${platform}: paths use the simulated platform's own style and no real files are created`, () => {
        e = makeSetupEnv({ platform, arch: 'x64', stubManager: true, virtual: true });
        assert.strictEqual(e.pathDir, sample);
        const py = e.addPython();
        assert.ok(py.startsWith(sample + sep), py);
        assert.strictEqual(fs.existsSync(py), false, 'virtual machines never touch the real file system');
      });
    }
    test('a platform different from the host is virtual by default', () => {
      const other: NodeJS.Platform = process.platform === 'win32' ? 'linux' : 'win32';
      e = makeSetupEnv({ platform: other, stubManager: true });
      assert.ok(other === 'win32' ? e.pathDir.startsWith('C:\\') : e.pathDir.startsWith('/sim/'));
    });
    test('Python discovery in a simulated machine does not depend on how the host writes paths', async () => {
      for (const platform of ['linux', 'darwin', 'win32'] as const) {
        const m = makeSetupEnv({ platform, arch: 'x64', stubManager: true, virtual: true });
        m.addPython([3, 11, 4]);
        const a = await m.svc.assess();
        assert.strictEqual(a.python?.version.join('.'), '3.11.4', platform);
        assert.ok(a.methods.some((x) => x.id === 'pypi-venv'), platform);
        m.dispose();
      }
    });
    test('the old failure mode is still detected by the helper contract: a real-path machine with a foreign platform is NOT silently accepted', async () => {
      const foreign: NodeJS.Platform = process.platform === 'win32' ? 'linux' : 'win32';
      const m = makeSetupEnv({ platform: foreign, arch: 'x64', stubManager: true, virtual: false });
      m.addPython();
      // Documents the underlying behaviour that caused the bug: host paths read with foreign rules are invisible.
      assert.strictEqual((await m.svc.assess()).python, undefined);
      m.dispose();
    });
  });

  suite('needsSetup policy', () => {
    const v = { major: 0, minor: 9, patch: 0, raw: '0.9.0' };
    const cases: Array<[InstallState, boolean]> = [
      [{ kind: 'missing', message: '', searched: [] }, true],
      [{ kind: 'incompatible', path: '/x', source: 'path', version: v, message: '' }, true],
      [{ kind: 'incompatible', path: '/x', source: 'known-location', version: v, message: '' }, true],
      [{ kind: 'incompatible', path: '/x', source: 'managed', version: v, message: '' }, true],
      [{ kind: 'incompatible', path: '/x', source: 'setting', version: v, message: '' }, false],
      [{ kind: 'error', path: '/x', source: 'path', message: '' }, true],
      [{ kind: 'error', path: '/x', source: 'setting', message: '' }, false],
      [{ kind: 'invalid-setting', message: '' }, false],
      [{ kind: 'unknown' }, false],
      [{ kind: 'checking' }, false]
    ];
    for (const [s, want] of cases) {
      test(`${s.kind}${'source' in s ? ` via ${s.source}` : ''} -> ${want}`, () => assert.strictEqual(needsSetup(s), want));
    }
  });
});
