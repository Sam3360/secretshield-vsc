import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { SecretShieldCli } from '../../src/cli/secretshield';
import { MAX_FILE_BYTES, relativeTo, scanDocument } from '../../src/scanning/fileScanner';
import { CancelledError, ScannerError } from '../../src/utils/types';
import { FakeCli, rmrf, shadowDirs, tmpDir } from '../helpers/fakeCli';

suite('Current-file scanning (unsaved buffers)', () => {
  let fake: FakeCli;
  let ws: string;
  let cli: SecretShieldCli;
  const opts = { excludePatterns: [] as string[], timeoutMs: 20_000 };
  setup(() => {
    fake = new FakeCli();
    ws = tmpDir();
    cli = new SecretShieldCli(fake.exe, fake.run);
  });
  teardown(() => {
    fake.dispose();
    rmrf(ws);
  });

  test('scans the editor text, not the stale disk version', async () => {
    fs.writeFileSync(path.join(ws, 'a.py'), 'clean = 1\n');
    const res = await scanDocument(cli, { fsPath: path.join(ws, 'a.py'), text: 'x = "FAKE_SECRET_UNSAVED"\n', workspaceRoot: ws }, opts);
    assert.strictEqual(res.outcome!.findings.length, 1);
    assert.strictEqual(res.outcome!.findings[0].startLine, 1);
    assert.strictEqual(fake.scanCalls()[0].files['a.py'], 'x = "FAKE_SECRET_UNSAVED"\n');
  });
  test('the disk file is not scanned when the buffer is clean', async () => {
    fs.writeFileSync(path.join(ws, 'a.py'), 'x = "FAKE_SECRET_ONDISK"\n');
    const res = await scanDocument(cli, { fsPath: path.join(ws, 'a.py'), text: 'x = 1\n', workspaceRoot: ws }, opts);
    assert.strictEqual(res.outcome!.findings.length, 0);
  });
  test('unicode text round-trips and CRLF line endings are preserved', async () => {
    const text = 'é = "ключ"; k = "FAKE_SECRET_Z"\r\nnext = 2\r\n';
    const res = await scanDocument(cli, { fsPath: path.join(ws, 'u.py'), text, workspaceRoot: ws }, opts);
    assert.strictEqual(fake.scanCalls()[0].files['u.py'], text);
    assert.strictEqual(res.outcome!.findings[0].startColumn, 'é = "ключ"; k = "'.length + 1);
  });
  test('uses the same relative path and runs from the shadow root with target "."', async () => {
    fs.mkdirSync(path.join(ws, 'pkg', 'sub'), { recursive: true });
    await scanDocument(cli, { fsPath: path.join(ws, 'pkg', 'sub', 'm.py'), text: 'x\n', workspaceRoot: ws }, opts);
    const call = fake.scanCalls()[0];
    assert.ok(call.files['pkg/sub/m.py'] !== undefined);
    assert.ok(call.args.slice(-2).join(' ') === '-- .');
    assert.ok(!call.cwd.startsWith(fs.realpathSync(ws)));
  });
  test('workspace ignore rules and configuration apply to the buffer', async () => {
    fs.writeFileSync(path.join(ws, '.secretshieldignore'), 'ignored.py\n');
    const res = await scanDocument(cli, { fsPath: path.join(ws, 'ignored.py'), text: 'x = "FAKE_SECRET_Q"\n', workspaceRoot: ws }, opts);
    assert.strictEqual(res.scanned, false);
    assert.match(res.skippedReason!, /skipped/);
    assert.ok(res.usedConfig);
  });
  test('unsupported file types are reported as not scanned rather than clean', async () => {
    const res = await scanDocument(cli, { fsPath: path.join(ws, 'image.png'), text: 'x', workspaceRoot: ws }, opts);
    assert.strictEqual(res.scanned, false);
  });
  test('files outside the workspace are scanned without project configuration', async () => {
    const other = tmpDir();
    const res = await scanDocument(cli, { fsPath: path.join(other, 'o.py'), text: 'k = "FAKE_SECRET_OUT"\n' }, opts);
    assert.strictEqual(res.outcome!.findings.length, 1);
    assert.strictEqual(res.usedConfig, false);
    rmrf(other);
  });
  test('oversized buffers are skipped before anything is written', async () => {
    const before = shadowDirs().length;
    const res = await scanDocument(cli, { fsPath: path.join(ws, 'big.py'), text: 'x'.repeat(MAX_FILE_BYTES + 1), workspaceRoot: ws }, opts);
    assert.strictEqual(res.scanned, false);
    assert.strictEqual(fake.calls().length, 0);
    assert.strictEqual(shadowDirs().length, before);
  });

  suite('temporary-file cleanup', () => {
    test('after success', async () => {
      const before = shadowDirs().length;
      await scanDocument(cli, { fsPath: path.join(ws, 'a.py'), text: 'x = "FAKE_SECRET_1"\n', workspaceRoot: ws }, opts);
      assert.strictEqual(shadowDirs().length, before);
    });
    test('after a scanner error', async () => {
      fake.scenario({ stdout: 'garbage', exitCode: 0 });
      const before = shadowDirs().length;
      await assert.rejects(scanDocument(cli, { fsPath: path.join(ws, 'a.py'), text: 'x', workspaceRoot: ws }, opts), ScannerError);
      assert.strictEqual(shadowDirs().length, before);
    });
    test('after a crash', async function () {
      if (process.platform === 'win32') {
        this.skip();
      }
      fake.scenario({ crashSignal: 'SIGKILL' });
      const before = shadowDirs().length;
      await assert.rejects(scanDocument(cli, { fsPath: path.join(ws, 'a.py'), text: 'x', workspaceRoot: ws }, opts));
      assert.strictEqual(shadowDirs().length, before);
    });
    test('after cancellation', async () => {
      fake.scenario({ sleepMs: 30_000 });
      const before = shadowDirs().length;
      const c = new AbortController();
      const p = scanDocument(cli, { fsPath: path.join(ws, 'a.py'), text: 'x', workspaceRoot: ws }, { ...opts, signal: c.signal });
      setTimeout(() => c.abort(), 300);
      await assert.rejects(p, CancelledError);
      assert.strictEqual(shadowDirs().length, before);
    });
    test('after a timeout', async () => {
      fake.scenario({ sleepMs: 30_000 });
      const before = shadowDirs().length;
      await assert.rejects(scanDocument(cli, { fsPath: path.join(ws, 'a.py'), text: 'x', workspaceRoot: ws }, { ...opts, timeoutMs: 300 }));
      assert.strictEqual(shadowDirs().length, before);
    });
    test('the temporary directory is private while the scan runs', async function () {
      if (process.platform === 'win32') {
        this.skip();
      }
      await scanDocument(cli, { fsPath: path.join(ws, 'a.py'), text: 'x\n', workspaceRoot: ws }, opts);
      assert.strictEqual(fake.scanCalls()[0].mode, 0o700);
    });
  });

  test('relativeTo rejects paths outside the root', () => {
    assert.strictEqual(relativeTo('/a/b', '/a/b/c/d.py'), path.join('c', 'd.py'));
    assert.strictEqual(relativeTo('/a/b', '/a/x/d.py'), undefined);
    assert.strictEqual(relativeTo(undefined, '/a/x/d.py'), undefined);
  });
});
