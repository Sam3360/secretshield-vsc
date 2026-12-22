import * as assert from 'assert';
import { SetupError } from '../../src/setup/errors';
import { expectedDigest, parseApiRelease, parseSha256Sums, resolveLatestRelease } from '../../src/setup/release';
import { FakeHttp } from '../helpers/fakeHttp';

const H = (c: string) => c.repeat(64);
const API = 'https://api.github.com/repos/Sam3360/secretshield/releases/latest';
const LATEST = 'https://github.com/Sam3360/secretshield/releases/latest';
const apiBody = (over: object = {}) =>
  JSON.stringify({
    tag_name: 'v0.13.2',
    draft: false,
    prerelease: false,
    assets: [
      { name: 'secretshield-linux-x64', size: 20342664, digest: `sha256:${H('a')}`, browser_download_url: 'https://evil.example/x' },
      { name: 'SHA256SUMS.txt', size: 500, digest: `sha256:${H('b')}` },
      { name: 'weird name!.bin', size: 1 }
    ],
    ...over
  });

suite('Setup: release metadata and checksums', () => {
  test('parseApiRelease: tag, version, assets and per-asset digests', () => {
    const r = parseApiRelease(apiBody());
    assert.deepStrictEqual([r.tag, r.version, r.source], ['v0.13.2', '0.13.2', 'api']);
    assert.strictEqual(r.assets.get('secretshield-linux-x64')!.apiSha256, H('a'));
    assert.ok(!r.assets.has('weird name!.bin'), 'assets with unusual names are ignored');
  });
  test('download URLs are rebuilt from the tag, never taken from the API response', () => {
    const r = parseApiRelease(apiBody());
    assert.strictEqual(r.assets.get('secretshield-linux-x64')!.url, 'https://github.com/Sam3360/secretshield/releases/download/v0.13.2/secretshield-linux-x64');
  });
  test('drafts, prereleases and odd tags are refused', () => {
    assert.throws(() => parseApiRelease(apiBody({ draft: true })), SetupError);
    assert.throws(() => parseApiRelease(apiBody({ prerelease: true })), SetupError);
    assert.throws(() => parseApiRelease(apiBody({ tag_name: '../../etc' })), SetupError);
    assert.throws(() => parseApiRelease(apiBody({ tag_name: 'v1.2' })), SetupError);
    assert.throws(() => parseApiRelease('not json'), SetupError);
    assert.throws(() => parseApiRelease('{}'), SetupError);
  });
  test('malformed digests are ignored rather than trusted', () => {
    const r = parseApiRelease(JSON.stringify({ tag_name: 'v1.0.0', assets: [{ name: 'a', digest: 'sha256:zz' }, { name: 'b', digest: 'md5:abc' }] }));
    assert.strictEqual(r.assets.get('a')!.apiSha256, undefined);
    assert.strictEqual(r.assets.get('b')!.apiSha256, undefined);
  });

  test('resolveLatestRelease uses the API when it works', async () => {
    const http = new FakeHttp().route(API, { text: apiBody() });
    const r = await resolveLatestRelease(http);
    assert.strictEqual(r.source, 'api');
    assert.deepStrictEqual(http.requests, [API]);
  });
  test('API rate limit / outage falls back to the public redirect, with well-known asset names and no digests', async () => {
    const http = new FakeHttp().route(API, { status: 403, text: '{"message":"API rate limit exceeded"}' }).route(LATEST, { redirect: 'https://github.com/Sam3360/secretshield/releases/tag/v0.13.2' });
    const r = await resolveLatestRelease(http);
    assert.deepStrictEqual([r.source, r.tag], ['redirect', 'v0.13.2']);
    assert.ok(r.assets.has('SHA256SUMS.txt') && r.assets.has('secretshield-windows-x64-portable.zip'));
    assert.ok([...r.assets.values()].every((a) => a.apiSha256 === undefined));
  });
  test('network error from the API also falls back', async () => {
    const http = new FakeHttp().route(API, { error: new SetupError('network', 'offline') }).route(LATEST, { redirect: 'https://github.com/Sam3360/secretshield/releases/tag/v0.14.0' });
    assert.strictEqual((await resolveLatestRelease(http)).version, '0.14.0');
  });
  test('a redirect to anywhere else is not believed', async () => {
    const http = new FakeHttp().route(API, { status: 500 }).route(LATEST, { redirect: 'https://github.com/evil/repo/releases/tag/v9.9.9' });
    await assert.rejects(resolveLatestRelease(http), (e: SetupError) => e.kind === 'release-unavailable');
  });
  test('offline for both: a clear release-unavailable error', async () => {
    const http = new FakeHttp().route(API, { error: new SetupError('network', 'x') }).route(LATEST, { error: new SetupError('network', 'x') });
    await assert.rejects(resolveLatestRelease(http), (e: SetupError) => e.kind === 'release-unavailable' && /internet/.test(e.message));
  });
  test('cancellation is never swallowed by the fallback', async () => {
    const http = new FakeHttp().route(API, { error: new SetupError('cancelled', 'x') });
    await assert.rejects(resolveLatestRelease(http), (e: SetupError) => e.kind === 'cancelled');
  });

  suite('SHA256SUMS.txt', () => {
    test('parses the real sha256sum format (two spaces) and binary-mode lines', () => {
      const m = parseSha256Sums(`${H('a')}  secretshield-linux-x64\n${H('B')} *file.zip\n\n`);
      assert.strictEqual(m.get('secretshield-linux-x64'), H('a'));
      assert.strictEqual(m.get('file.zip'), H('b'), 'digests are normalised to lower case');
    });
    for (const bad of ['garbage', `${H('a')}  ../../etc/passwd`, `${H('a')}  dir/file`, `${H('a')}  ..`, `${'a'.repeat(63)}  short`, `${H('a')}secretshield`]) {
      test(`rejects malformed line ${JSON.stringify(bad.slice(0, 40))}`, () => assert.throws(() => parseSha256Sums(bad), (e: SetupError) => e.kind === 'checksum-missing'));
    }
    test('conflicting duplicates are refused; identical duplicates are fine', () => {
      assert.throws(() => parseSha256Sums(`${H('a')}  x\n${H('b')}  x\n`), (e: SetupError) => e.kind === 'checksum-mismatch');
      assert.strictEqual(parseSha256Sums(`${H('a')}  x\n${H('a')}  x\n`).size, 1);
    });
    test('expectedDigest: file digest used; must agree with GitHub when it reports one; missing entry is an error', () => {
      const rel = parseApiRelease(apiBody());
      assert.strictEqual(expectedDigest(rel, new Map([['secretshield-linux-x64', H('a')]]), 'secretshield-linux-x64'), H('a'));
      assert.throws(() => expectedDigest(rel, new Map([['secretshield-linux-x64', H('c')]]), 'secretshield-linux-x64'), (e: SetupError) => e.kind === 'checksum-mismatch');
      assert.throws(() => expectedDigest(rel, new Map(), 'secretshield-linux-x64'), (e: SetupError) => e.kind === 'checksum-missing');
    });
    test('without an API digest (redirect fallback) the checksum file alone is used', () => {
      const rel = parseApiRelease(JSON.stringify({ tag_name: 'v0.13.2', assets: [{ name: 'secretshield-linux-x64' }] }));
      assert.strictEqual(expectedDigest(rel, new Map([['secretshield-linux-x64', H('d')]]), 'secretshield-linux-x64'), H('d'));
    });
  });
});
