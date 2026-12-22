import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { SetupError } from '../../src/setup/errors';
import { standaloneAssetFor } from '../../src/setup/platform';
import { parseApiRelease } from '../../src/setup/release';
import { installStandalone } from '../../src/setup/standalone';
import { FakeHttp, sha256 } from '../helpers/fakeHttp';
import { rmrf, tmpDir } from '../helpers/fakeCli';
import { makeZip } from '../helpers/zipBuilder';

const BASE = 'https://github.com/Sam3360/secretshield/releases/download/v0.13.2';
const linux = standaloneAssetFor('linux', 'x64')!;
const win = standaloneAssetFor('win32', 'x64')!;

suite('Setup: standalone download, verification and unpacking', () => {
  let storage: string;
  setup(() => (storage = tmpDir('ss-sa-')));
  teardown(() => rmrf(storage));

  const release = (apiDigests: Record<string, string> = {}) =>
    parseApiRelease(JSON.stringify({ tag_name: 'v0.13.2', assets: [linux.name, win.name, 'SHA256SUMS.txt'].map((name) => ({ name, digest: apiDigests[name] ? `sha256:${apiDigests[name]}` : undefined })) }));
  const deps = (http: FakeHttp, over: object = {}) => ({ http, storageDir: storage, log: () => undefined, progress: () => undefined, ...over });
  const serve = (http: FakeHttp, name: string, body: Buffer, sumsBody?: string) => {
    http.route(`${BASE}/${name}`, { body });
    http.route(`${BASE}/SHA256SUMS.txt`, { text: sumsBody ?? `${sha256(body)}  ${name}\n` });
  };
  const leftovers = () => fs.readdirSync(storage);

  test('Linux: downloads, verifies, installs an executable file, and leaves nothing else', async () => {
    const bin = Buffer.from('#!/bin/sh\necho secretshield 0.13.2\n');
    const http = new FakeHttp();
    serve(http, linux.name, bin);
    const msgs: string[] = [];
    const r = await installStandalone(release(), linux, deps(http, { progress: (m: string) => msgs.push(m) }));
    assert.deepStrictEqual(fs.readFileSync(r.exe), bin);
    assert.strictEqual(path.basename(r.exe), 'secretshield');
    assert.ok(r.dir.startsWith(path.join(storage, 'standalone-0.13.2-')));
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(r.exe).mode & 0o777, 0o755);
    }
    assert.deepStrictEqual(leftovers(), [path.basename(r.dir)], 'the temporary download directory is gone');
    assert.ok(msgs.some((m) => /checksum/i.test(m)) && msgs.some((m) => /Downloading/.test(m)));
  });
  test('Windows: extracts the portable zip and finds secretshield/secretshield.exe', async () => {
    const zip = makeZip([{ name: 'secretshield/secretshield.exe', data: 'MZ-exe' }, { name: 'secretshield/ss.exe', data: 'MZ-ss' }, { name: 'secretshield/_internal/python312.dll', data: 'dll' }]);
    const http = new FakeHttp();
    serve(http, win.name, zip);
    const r = await installStandalone(release(), win, deps(http));
    assert.strictEqual(fs.readFileSync(r.exe, 'utf8'), 'MZ-exe');
    assert.ok(r.exe.endsWith(path.join('secretshield', 'secretshield.exe')));
    assert.ok(fs.existsSync(path.join(r.dir, 'secretshield', '_internal', 'python312.dll')));
  });
  test('only the expected release URLs are requested, in order: checksums first, then the asset', async () => {
    const http = new FakeHttp();
    serve(http, linux.name, Buffer.from('x'));
    await installStandalone(release(), linux, deps(http));
    assert.deepStrictEqual(http.requests, [`${BASE}/SHA256SUMS.txt`, `${BASE}/${linux.name}`]);
  });

  suite('nothing is installed unless the checksum matches', () => {
    test('a corrupted or tampered download is discarded', async () => {
      const http = new FakeHttp();
      serve(http, linux.name, Buffer.from('TAMPERED'), `${sha256('the real file')}  ${linux.name}\n`);
      await assert.rejects(installStandalone(release(), linux, deps(http)), (e: SetupError) => e.kind === 'checksum-mismatch' && /discarded/.test(e.message));
      assert.deepStrictEqual(leftovers(), []);
    });
    test('the checksum file has no entry for the asset: refused before downloading it', async () => {
      const http = new FakeHttp();
      serve(http, linux.name, Buffer.from('x'), `${sha256('y')}  something-else\n`);
      await assert.rejects(installStandalone(release(), linux, deps(http)), (e: SetupError) => e.kind === 'checksum-missing');
      assert.ok(!http.requests.includes(`${BASE}/${linux.name}`), 'the binary was never downloaded');
      assert.deepStrictEqual(leftovers(), []);
    });
    test('the checksum file cannot be fetched: refused', async () => {
      const http = new FakeHttp().route(`${BASE}/SHA256SUMS.txt`, { status: 404, text: 'Not Found' });
      await assert.rejects(installStandalone(release(), linux, deps(http)), (e: SetupError) => e.kind === 'checksum-missing');
      assert.deepStrictEqual(leftovers(), []);
    });
    test('the release has no checksum asset at all: refused without any request', async () => {
      const http = new FakeHttp();
      const rel = parseApiRelease(JSON.stringify({ tag_name: 'v0.13.2', assets: [{ name: linux.name }] }));
      await assert.rejects(installStandalone(rel, linux, deps(http)), (e: SetupError) => e.kind === 'checksum-missing');
      assert.deepStrictEqual(http.requests, []);
    });
    test('GitHub and the checksum file disagree: refused before downloading', async () => {
      const http = new FakeHttp();
      const body = Buffer.from('payload');
      serve(http, linux.name, body);
      await assert.rejects(installStandalone(release({ [linux.name]: sha256('something else') }), linux, deps(http)), (e: SetupError) => e.kind === 'checksum-mismatch' && /disagree/.test(e.message));
      assert.ok(!http.requests.includes(`${BASE}/${linux.name}`));
    });
    test('GitHub and the checksum file agree: accepted', async () => {
      const body = Buffer.from('payload');
      const http = new FakeHttp();
      serve(http, linux.name, body);
      assert.ok((await installStandalone(release({ [linux.name]: sha256(body) }), linux, deps(http))).exe);
    });
    test('a malformed checksum file is refused', async () => {
      const http = new FakeHttp();
      serve(http, linux.name, Buffer.from('x'), 'this is not a checksum file');
      await assert.rejects(installStandalone(release(), linux, deps(http)), (e: SetupError) => e.kind === 'checksum-missing');
    });
  });

  suite('a verified file is still unpacked defensively', () => {
    test('a zip with a path-traversal entry (valid checksum) is refused and cleaned up', async () => {
      const zip = makeZip([{ name: 'secretshield/secretshield.exe', data: 'x' }, { name: 'secretshield/../../evil.dll', data: 'x' }]);
      const http = new FakeHttp();
      serve(http, win.name, zip);
      await assert.rejects(installStandalone(release(), win, deps(http)), (e: SetupError) => e.kind === 'extract-failed');
      assert.deepStrictEqual(leftovers(), []);
      assert.ok(!fs.existsSync(path.join(storage, '..', 'evil.dll')));
    });
    test('a zip that does not contain the program is refused and cleaned up', async () => {
      const http = new FakeHttp();
      serve(http, win.name, makeZip([{ name: 'secretshield/readme.txt', data: 'x' }]));
      await assert.rejects(installStandalone(release(), win, deps(http)), (e: SetupError) => e.kind === 'extract-failed' && /does not contain/.test(e.message));
      assert.deepStrictEqual(leftovers(), []);
    });
    test('a release without a build for this platform is reported clearly', async () => {
      const rel = parseApiRelease(JSON.stringify({ tag_name: 'v0.13.2', assets: [{ name: 'SHA256SUMS.txt' }] }));
      await assert.rejects(installStandalone(rel, linux, deps(new FakeHttp())), (e: SetupError) => e.kind === 'release-unavailable');
    });
  });

  suite('interruptions', () => {
    test('a truncated download leaves nothing behind', async () => {
      const http = new FakeHttp();
      serve(http, linux.name, Buffer.from('x'));
      http.route(`${BASE}/${linux.name}`, { body: Buffer.from('x'), truncate: true });
      await assert.rejects(installStandalone(release(), linux, deps(http)), (e: SetupError) => e.kind === 'truncated');
      assert.deepStrictEqual(leftovers(), []);
    });
    test('cancelling during the download leaves nothing behind', async () => {
      const http = new FakeHttp();
      serve(http, linux.name, Buffer.from('x'));
      http.route(`${BASE}/${linux.name}`, { body: Buffer.from('x'), delayMs: 5000 });
      const c = new AbortController();
      const p = installStandalone(release(), linux, deps(http, { signal: c.signal }));
      setTimeout(() => c.abort(), 100);
      await assert.rejects(p, (e: SetupError) => e.kind === 'cancelled');
      assert.deepStrictEqual(leftovers(), []);
    });
    test('an oversized asset is refused', async () => {
      const http = new FakeHttp();
      serve(http, linux.name, Buffer.alloc(10));
      const orig = http.download.bind(http);
      http.download = (url, dest, o) => orig(url, dest, { ...o, maxBytes: 5 });
      await assert.rejects(installStandalone(release(), linux, deps(http)), (e: SetupError) => e.kind === 'too-large');
      assert.deepStrictEqual(leftovers(), []);
    });
    test('network failure while downloading the asset', async () => {
      const http = new FakeHttp().route(`${BASE}/SHA256SUMS.txt`, { text: `${sha256('x')}  ${linux.name}\n` }).route(`${BASE}/${linux.name}`, { error: new SetupError('network', 'Network error: ECONNRESET') });
      await assert.rejects(installStandalone(release(), linux, deps(http)), (e: SetupError) => e.kind === 'network');
      assert.deepStrictEqual(leftovers(), []);
    });
  });
});
