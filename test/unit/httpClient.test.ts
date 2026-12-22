import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as path from 'path';
import { SetupError } from '../../src/setup/errors';
import { ALLOWED_HOSTS, assertUrlAllowed, HttpPolicy, HttpsClient, STRICT_POLICY } from '../../src/setup/httpClient';
import { rmrf, tmpDir } from '../helpers/fakeCli';

suite('Setup: URL policy', () => {
  const allowed = ['https://github.com/Sam3360/secretshield/releases/latest', 'https://api.github.com/repos/Sam3360/secretshield/releases/latest', 'https://release-assets.githubusercontent.com/x?sig=1', 'https://objects.githubusercontent.com/x', 'https://GitHub.com/x'];
  for (const u of allowed) {
    test(`allows ${u}`, () => assert.ok(assertUrlAllowed(u, STRICT_POLICY)));
  }
  const blocked: Array<[string, RegExp]> = [
    ['http://github.com/x', /non-HTTPS/],
    ['ftp://github.com/x', /non-HTTPS/],
    ['file:///etc/passwd', /non-HTTPS/],
    ['data:text/plain,hi', /non-HTTPS/],
    ['https://evil.example/x', /not one of the hosts/],
    ['https://github.com.evil.example/x', /not one of the hosts/],
    ['https://evilgithub.com/x', /not one of the hosts/],
    ['https://raw.githubusercontent.com/x', /not one of the hosts/],
    ['https://pypi.org/simple/secretshield/', /not one of the hosts/],
    ['https://user:pw@github.com/x', /credentials/],
    ['https://github.com:8443/x', /port/],
    ['https://127.0.0.1/x', /not one of the hosts/],
    ['http://127.0.0.1/x', /non-HTTPS/],
    ['http://localhost/x', /non-HTTPS/],
    ['not a url', /malformed/]
  ];
  for (const [u, re] of blocked) {
    test(`blocks ${u}`, () => assert.throws(() => assertUrlAllowed(u, STRICT_POLICY), (e: SetupError) => e.kind === 'blocked-url' && re.test(e.message)));
  }
  test('the allowlist is exactly the GitHub release hosts', () => {
    assert.deepStrictEqual([...ALLOWED_HOSTS], ['github.com', 'api.github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
  });
  test('the production client uses the strict policy by default (no insecure loopback)', async () => {
    await assert.rejects(new HttpsClient().getText('http://127.0.0.1:1/x', { maxBytes: 10 }), (e: SetupError) => e.kind === 'blocked-url');
  });
});

suite('Setup: HTTPS client behaviour (local test server, loopback policy)', function () {
  this.timeout(20_000);
  let server: http.Server;
  let base: string;
  let work: string;
  const policy: HttpPolicy = { allowedHosts: ['127.0.0.1'], allowInsecureLoopback: true };
  const client = () => new HttpsClient(policy);
  const payload = crypto.randomBytes(300_000);

  suiteSetup(async () => {
    server = http.createServer((req, res) => {
      const u = req.url ?? '/';
      if (u === '/text') return void res.end('hello world');
      if (u === '/404') return void res.writeHead(404).end('nope');
      if (u === '/file') return void res.writeHead(200, { 'content-length': payload.length }).end(payload);
      if (u === '/chunked-big') {
        res.writeHead(200);
        const t = setInterval(() => res.write(Buffer.alloc(50_000)), 1);
        res.on('close', () => clearInterval(t));
        return;
      }
      if (u === '/declared-big') return void res.writeHead(200, { 'content-length': 10_000_000 }).end('x');
      if (u === '/cut') {
        res.writeHead(200, { 'content-length': 1000 });
        res.write(Buffer.alloc(100));
        setTimeout(() => res.socket?.destroy(), 20);
        return;
      }
      if (u === '/redir') return void res.writeHead(302, { location: '/file' }).end();
      if (u === '/redir-evil') return void res.writeHead(302, { location: 'https://evil.example/file' }).end();
      if (u === '/redir-http-other') return void res.writeHead(302, { location: 'http://localhost:1/file' }).end();
      if (u === '/loop') return void res.writeHead(302, { location: '/loop' }).end();
      if (u === '/hang') return; // never answers
      if (u === '/slow') {
        res.writeHead(200);
        res.write('a');
        return; // stalls forever
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  suiteTeardown(() => new Promise<void>((r) => server.close(() => r())));
  setup(() => (work = tmpDir('ss-http-')));
  teardown(() => rmrf(work));

  test('getText returns status and body; non-200 is reported, not thrown', async () => {
    const ok = await client().getText(`${base}/text`, { maxBytes: 1000 });
    assert.deepStrictEqual([ok.status, ok.text], [200, 'hello world']);
    assert.strictEqual((await client().getText(`${base}/404`, { maxBytes: 1000 })).status, 404);
  });
  test('getText enforces maxBytes', async () => {
    await assert.rejects(client().getText(`${base}/file`, { maxBytes: 1000 }), (e: SetupError) => e.kind === 'too-large');
  });
  test('download writes the exact bytes, reports SHA-256 and progress, and keeps the file private', async () => {
    const dest = path.join(work, 'f');
    const seen: number[] = [];
    const r = await client().download(`${base}/file`, dest, { maxBytes: 1e7, onProgress: (n) => seen.push(n) });
    assert.deepStrictEqual(fs.readFileSync(dest), payload);
    assert.strictEqual(r.sha256, crypto.createHash('sha256').update(payload).digest('hex'));
    assert.strictEqual(r.bytes, payload.length);
    assert.strictEqual(seen[seen.length - 1], payload.length);
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(dest).mode & 0o777, 0o600);
    }
  });
  test('download follows an allowed redirect', async () => {
    const r = await client().download(`${base}/redir`, path.join(work, 'f'), { maxBytes: 1e7 });
    assert.strictEqual(r.bytes, payload.length);
  });
  test('a redirect to a host outside the policy is blocked and nothing is written', async () => {
    for (const p of ['/redir-evil', '/redir-http-other']) {
      const dest = path.join(work, 'f' + p.length);
      await assert.rejects(client().download(`${base}${p}`, dest, { maxBytes: 1e7 }), (e: SetupError) => e.kind === 'blocked-url');
      assert.ok(!fs.existsSync(dest));
    }
  });
  test('redirect loops stop', async () => {
    await assert.rejects(client().download(`${base}/loop`, path.join(work, 'f'), { maxBytes: 1e7 }), (e: SetupError) => e.kind === 'blocked-url' && /redirects/.test(e.message));
  });
  test('non-200 status is an error and creates no file', async () => {
    const dest = path.join(work, 'f');
    await assert.rejects(client().download(`${base}/404`, dest, { maxBytes: 1e7 }), (e: SetupError) => e.kind === 'http-status');
    assert.ok(!fs.existsSync(dest));
  });
  test('a declared size over the limit is refused before downloading', async () => {
    await assert.rejects(client().download(`${base}/declared-big`, path.join(work, 'f'), { maxBytes: 1_000_000 }), (e: SetupError) => e.kind === 'too-large');
  });
  test('a streaming download over the limit is stopped and its partial file removed', async () => {
    const dest = path.join(work, 'f');
    await assert.rejects(client().download(`${base}/chunked-big`, dest, { maxBytes: 500_000 }), (e: SetupError) => e.kind === 'too-large');
    assert.ok(!fs.existsSync(dest));
  });
  test('a connection cut mid-download is detected as truncated and the partial file removed', async () => {
    const dest = path.join(work, 'f');
    await assert.rejects(client().download(`${base}/cut`, dest, { maxBytes: 1e7 }), (e: SetupError) => e.kind === 'truncated' || e.kind === 'network');
    assert.ok(!fs.existsSync(dest));
  });
  test('cancellation mid-download aborts and removes the partial file', async () => {
    const dest = path.join(work, 'f');
    const c = new AbortController();
    const p = client().download(`${base}/slow`, dest, { maxBytes: 1e7, signal: c.signal });
    setTimeout(() => c.abort(), 150);
    await assert.rejects(p, (e: SetupError) => e.kind === 'cancelled');
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(!fs.existsSync(dest));
  });
  test('an already-aborted signal never contacts the server', async () => {
    const c = new AbortController();
    c.abort();
    await assert.rejects(client().getText(`${base}/text`, { maxBytes: 10, signal: c.signal }), (e: SetupError) => e.kind === 'cancelled');
  });
  test('an idle connection times out', async () => {
    await assert.rejects(client().getText(`${base}/hang`, { maxBytes: 10, idleTimeoutMs: 200 }), (e: SetupError) => e.kind === 'network' && /timed out/.test(e.message));
  });
  test('connection refused is a clean network error', async () => {
    await assert.rejects(client().getText('http://127.0.0.1:1/x', { maxBytes: 10 }), (e: SetupError) => e.kind === 'network');
  });
  test('redirectTarget returns the Location without following it', async () => {
    assert.strictEqual(await client().redirectTarget(`${base}/redir`, {}), `${base}/file`);
    assert.strictEqual(await client().redirectTarget(`${base}/text`, {}), undefined);
  });
});
