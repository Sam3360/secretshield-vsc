/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * End-to-end tests of automatic setup against the REAL services: PyPI (through pip) and SecretShield's GitHub
 * releases. They download real files, so they are opt-in:   SS_TEST_NETWORK=1 npm run test:unit
 * Nothing is installed outside a temporary directory.
 */
import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { CliManager } from '../../src/cli/manager';
import { runProcess } from '../../src/cli/runner';
import { SecretShieldCli } from '../../src/cli/secretshield';
import { HttpsClient } from '../../src/setup/httpClient';
import { standaloneAssetFor } from '../../src/setup/platform';
import { expectedDigest, parseSha256Sums, resolveLatestRelease } from '../../src/setup/release';
import { SetupService } from '../../src/setup/service';
import { SetupStore } from '../../src/setup/store';
import { extractZip } from '../../src/setup/zip';
import { rootedFs } from '../helpers/setupEnv';
import { rmrf, tmpDir } from '../helpers/fakeCli';

const ENABLED = process.env.SS_TEST_NETWORK === '1';

function realPython(): string | undefined {
  for (const name of process.platform === 'win32' ? ['python.exe'] : ['python3', 'python']) {
    const r = cp.spawnSync(name, ['-c', 'import sys,venv;print(sys.executable, sys.version_info >= (3,10))'], { encoding: 'utf8' });
    if (r.status === 0 && /True$/.test(r.stdout.trim())) {
      return r.stdout.trim().split(' ')[0];
    }
  }
  return undefined;
}

/** A machine with no SecretShield anywhere: an empty PATH dir (optionally holding one Python) and a file system limited to a temp root. */
function bareMachine(withPython: boolean) {
  const root = fs.realpathSync(tmpDir('ss-net-'));
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  const storage = path.join(root, 'storage');
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  if (withPython) {
    const py = realPython()!;
    fs.symlinkSync(py, path.join(bin, process.platform === 'win32' ? 'python.exe' : 'python3'));
  }
  const store = new SetupStore({ get: () => undefined, update: async () => undefined }, storage);
  const env = { PATH: bin, HOME: home, USERPROFILE: home, SYSTEMROOT: process.env.SYSTEMROOT } as NodeJS.ProcessEnv;
  const fsx = rootedFs(root);
  const manager = new CliManager({ getConfigured: () => '', getManaged: () => store.readInstall()?.path, env, homedir: home, fs: fsx });
  const logs: string[] = [];
  const svc = new SetupService({ storageDir: storage, store, manager, http: new HttpsClient(), run: runProcess, env, homedir: home, fs: fsx, lockWaitMs: 1000, log: (l) => logs.push(l) });
  return { root, storage, home, store, manager, svc, logs };
}

suite('Setup against real services (SS_TEST_NETWORK=1)', function () {
  this.timeout(10 * 60_000);
  suiteSetup(function () {
    if (!ENABLED) {
      this.skip();
    }
  });

  test('PyPI method: real venv + real pip install, then the installed program really runs and scans', async function () {
    if (!realPython()) {
      this.skip();
    }
    const m = bareMachine(true);
    try {
      assert.strictEqual((await m.manager.refresh()).kind, 'missing', 'the simulated machine has no SecretShield');
      const progress: string[] = [];
      const r = await m.svc.run({ progress: (x) => progress.push(x) });
      assert.ok(r.ok, r.ok ? '' : `${r.error.kind}: ${r.error.message}\n${r.error.detail ?? ''}\n${m.logs.join('\n')}`);
      assert.strictEqual(r.status, 'installed');
      assert.strictEqual(r.method, 'pypi-venv');
      assert.ok(r.path.startsWith(m.storage), 'installed inside the extension storage, not the system Python');
      assert.ok(progress.includes('Creating a private Python environment…'));
      // The recorded program runs by itself.
      const v = cp.spawnSync(r.path, ['--version'], { encoding: 'utf8' });
      assert.match(v.stdout, /^secretshield \d+\.\d+\.\d+/);
      // And it scans, through the extension's own client.
      const proj = path.join(m.root, 'proj');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'a.py'), 'x = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"\n');
      const out = await new SecretShieldCli(r.path).scan({ cwd: proj, target: '.', excludePatterns: [], timeoutMs: 60_000 });
      assert.ok(out.findings.length >= 1);
      // Idempotent: a second run changes nothing.
      const before = fs.readdirSync(m.storage).sort();
      const r2 = await m.svc.run();
      assert.ok(r2.ok && r2.status === 'already-installed');
      assert.deepStrictEqual(fs.readdirSync(m.storage).sort(), before);
      // Removal deletes the private environment.
      assert.deepStrictEqual(await m.svc.remove(), { removed: true });
      assert.ok(!fs.existsSync(path.dirname(path.dirname(r.path))));
    } finally {
      rmrf(m.root);
    }
  });

  test('standalone method: real GitHub release, real SHA-256 verification, real execution', async function () {
    if (!standaloneAssetFor(process.platform, process.arch) || process.platform === 'win32') {
      this.skip();
    }
    const m = bareMachine(false);
    try {
      const a = await m.svc.assess();
      assert.deepStrictEqual(a.methods.map((x) => x.id), ['standalone']);
      const r = await m.svc.run();
      assert.ok(r.ok, r.ok ? '' : `${r.error.kind}: ${r.error.message}\n${r.error.detail ?? ''}\n${m.logs.join('\n')}`);
      assert.strictEqual(r.method, 'standalone');
      assert.ok(m.logs.some((l) => /SHA-256 verified/.test(l)), 'the checksum was actually verified');
      assert.match(cp.spawnSync(r.path, ['--version'], { encoding: 'utf8' }).stdout, /^secretshield \d+\.\d+\.\d+/);
      assert.strictEqual(m.manager.state.kind, 'ready');
      assert.deepStrictEqual(fs.readdirSync(m.storage).filter((n) => n.startsWith('tmp-')), []);
    } finally {
      rmrf(m.root);
    }
  });

  test('the real Windows portable zip is verified and extracted safely (on any OS)', async () => {
    const http = new HttpsClient();
    const release = await resolveLatestRelease(http);
    const asset = standaloneAssetFor('win32', 'x64')!;
    const root = tmpDir('ss-net-zip-');
    try {
      const sums = parseSha256Sums((await http.getText(release.assets.get('SHA256SUMS.txt')!.url, { maxBytes: 64 * 1024 })).text);
      const expected = expectedDigest(release, sums, asset.name);
      const dl = await http.download(release.assets.get(asset.name)!.url, path.join(root, asset.name), { maxBytes: 150 * 1024 * 1024 });
      assert.strictEqual(dl.sha256, expected);
      const files = extractZip(path.join(root, asset.name), path.join(root, 'out'));
      assert.ok(files.length > 20);
      const exe = path.join(root, 'out', ...asset.executable.split('/'));
      assert.ok(fs.statSync(exe).size > 100_000, 'secretshield.exe extracted');
      assert.strictEqual(fs.readFileSync(exe).subarray(0, 2).toString(), 'MZ', 'it is a Windows executable');
    } finally {
      rmrf(root);
    }
  });

  test('a tampered download is rejected by the real checksum check', async function () {
    if (!standaloneAssetFor(process.platform, process.arch) || process.platform === 'win32') {
      this.skip();
    }
    const m = bareMachine(false);
    try {
      const real = new HttpsClient();
      // Corrupt exactly one byte of whatever is downloaded; the published checksum must then fail.
      const tampering: any = Object.create(real);
      tampering.download = async (url: string, dest: string, o: any) => {
        const r = await real.download(url, dest, o);
        const b = fs.readFileSync(dest);
        b[b.length >> 1] ^= 0xff;
        fs.writeFileSync(dest, b);
        return { ...r, sha256: require('crypto').createHash('sha256').update(b).digest('hex') };
      };
      const svc = new SetupService({ storageDir: m.storage, store: m.store, manager: m.manager, http: tampering, run: runProcess, env: { PATH: path.join(m.root, 'bin') }, homedir: m.home, fs: rootedFs(m.root), log: () => undefined });
      const r = await svc.run();
      assert.ok(!r.ok && r.error.kind === 'checksum-mismatch');
      assert.strictEqual(m.store.readInstall(), undefined);
      assert.deepStrictEqual(fs.readdirSync(m.storage).filter((n) => /^(standalone|tmp)-/.test(n)), []);
    } finally {
      rmrf(m.root);
    }
  });
});
