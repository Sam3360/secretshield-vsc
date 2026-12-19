import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { SecretShieldCli } from '../../src/cli/secretshield';
import { CancelledError, ScannerError } from '../../src/utils/types';
import { FakeCli, rmrf, tmpDir } from '../helpers/fakeCli';

suite('SecretShield CLI client', () => {
  let fake: FakeCli;
  let ws: string;
  let cli: SecretShieldCli;
  setup(() => {
    fake = new FakeCli();
    ws = tmpDir();
    cli = new SecretShieldCli(fake.exe);
  });
  teardown(() => {
    fake.dispose();
    rmrf(ws);
  });
  const req = (over: object = {}) => ({ cwd: ws, target: '.', excludePatterns: [] as string[], timeoutMs: 20_000, ...over });

  test('version() parses the CLI banner', async () => {
    fake.scenario({ version: '0.13.2' });
    assert.strictEqual((await cli.version()).raw, '0.13.2');
  });
  test('version() rejects a program that is not SecretShield', async () => {
    fake.scenario({ versionOutput: 'ss utility, iproute2-6.1.0' });
    await assert.rejects(cli.version(), (e: ScannerError) => e.kind === 'scanner-error');
  });
  test('version() fails on a non-zero exit', async () => {
    fake.scenario({ versionExit: 1 });
    await assert.rejects(cli.version(), ScannerError);
  });

  test('scan returns findings with exact positions and exit code 1', async () => {
    fs.writeFileSync(path.join(ws, 'a.py'), 'x = 1\ny = "FAKE_SECRET_ABC123"\n');
    const out = await cli.scan(req());
    assert.strictEqual(out.exitCode, 1);
    assert.strictEqual(out.findings.length, 1);
    assert.deepStrictEqual([out.findings[0].file, out.findings[0].startLine, out.findings[0].startColumn, out.findings[0].endColumn], ['a.py', 2, 6, 24]);
    assert.strictEqual(out.filesScanned, 1);
  });
  test('a clean scan returns no findings and exit code 0', async () => {
    fs.writeFileSync(path.join(ws, 'a.py'), 'x = 1\n');
    const out = await cli.scan(req());
    assert.deepStrictEqual([out.exitCode, out.findings.length], [0, 0]);
  });
  test('arguments: sarif format, --exclude=value form, and -- before the target', async () => {
    fs.writeFileSync(path.join(ws, 'a.py'), 'x\n');
    await cli.scan(req({ target: '-weird.py', excludePatterns: ['-evil', '*.min.js'] }));
    const args = fake.scanCalls()[0].args;
    assert.deepStrictEqual(args, ['scan', '--format', 'sarif', '--exclude=-evil', '--exclude=*.min.js', '--', '-weird.py']);
    assert.strictEqual(fake.scanCalls()[0].cwd, fs.realpathSync(ws));
  });
  test('stderr warnings are surfaced without failing the scan', async () => {
    fs.writeFileSync(path.join(ws, 'a.py'), 'x\n');
    fake.scenario({ stderr: 'secretshield: warning: 1 invalid custom rule in .secretshield-rules.toml\n' });
    const out = await cli.scan(req());
    assert.deepStrictEqual(out.warnings, ['secretshield: warning: 1 invalid custom rule in .secretshield-rules.toml']);
  });
  test('exit 2 is a scanner error carrying stderr', async () => {
    fake.scenario({ stdout: '', stderr: 'secretshield: error: not inside a Git repository\n', exitCode: 2 });
    await assert.rejects(cli.scan(req()), (e: ScannerError) => e.kind === 'scanner-error' && /Git repository/.test(e.detail ?? ''));
  });
  test('exit 1 with empty stdout ("no such path") is an error, not "findings"', async () => {
    fake.scenario({ stdout: '', stderr: 'secretshield: error: no such path: x\n', exitCode: 1 });
    await assert.rejects(cli.scan(req()), (e: ScannerError) => e.kind === 'invalid-output' && /no such path/.test(e.detail ?? ''));
  });
  test('garbage on stdout is an error', async () => {
    fake.scenario({ stdout: 'Traceback (most recent call last):\n', exitCode: 0 });
    await assert.rejects(cli.scan(req()), (e: ScannerError) => e.kind === 'invalid-output');
  });
  test('exit 1 with a valid but empty SARIF is inconsistent and reported', async () => {
    fake.scenario({ stdout: JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { rules: [] } }, results: [] }] }), exitCode: 1 });
    await assert.rejects(cli.scan(req()), (e: ScannerError) => e.kind === 'invalid-output');
  });
  test('a crash (killed by signal) is reported as crashed', async function () {
    if (process.platform === 'win32') {
      this.skip();
    }
    fake.scenario({ crashSignal: 'SIGSEGV' });
    await assert.rejects(cli.scan(req()), (e: ScannerError) => e.kind === 'crashed');
  });
  test('timeout is reported', async () => {
    fake.scenario({ sleepMs: 30_000 });
    await assert.rejects(cli.scan(req({ timeoutMs: 300 })), (e: ScannerError) => e.kind === 'timeout');
  });
  test('excessive output is reported', async () => {
    fake.scenario({ bigOutputBytes: 200_000, stdout: '{}' });
    const small = new SecretShieldCli(fake.exe, (o) => require('../../src/cli/runner').runProcess({ ...o, maxStdoutBytes: 50_000 }));
    await assert.rejects(small.scan(req()), (e: ScannerError) => e.kind === 'output-too-large');
  });
  test('cancellation rejects with CancelledError and stops the process', async () => {
    fake.scenario({ sleepMs: 30_000 });
    const c = new AbortController();
    const p = cli.scan(req({ signal: c.signal }));
    setTimeout(() => c.abort(), 200);
    await assert.rejects(p, CancelledError);
  });
  test('missing executable rejects with spawn-failed', async () => {
    await assert.rejects(new SecretShieldCli('/no/such/secretshield').scan(req()), (e: ScannerError) => e.kind === 'spawn-failed');
  });

  test('writeBaseline runs `scan --baseline` and reports the count', async () => {
    const res = await cli.writeBaseline(ws, 20_000);
    assert.strictEqual(res.findingCount, 1);
    assert.deepStrictEqual(fake.scanCalls()[0].args, ['scan', '--baseline', '--', '.']);
    assert.ok(fs.existsSync(path.join(ws, '.secretshield-baseline.json')));
  });
  test('writeBaseline failure is reported', async () => {
    fake.scenario({ stdout: '', stderr: 'boom', exitCode: 2 });
    await assert.rejects(cli.writeBaseline(ws, 20_000), (e: ScannerError) => e.kind === 'scanner-error');
  });
  test('exportSarif uses --output=<file> and confirms the write', async () => {
    fs.writeFileSync(path.join(ws, 'a.py'), 'FAKE_SECRET_ONE\n');
    const dest = path.join(ws, '-report.sarif');
    const res = await cli.exportSarif(req({ excludePatterns: ['x'] }), dest);
    assert.strictEqual(res.findingCount, 1);
    assert.deepStrictEqual(fake.scanCalls()[0].args, ['scan', '--format', 'sarif', `--output=${dest}`, '--exclude=x', '--', '.']);
    assert.strictEqual(JSON.parse(fs.readFileSync(dest, 'utf8')).version, '2.1.0');
  });
  test('exportSarif without the confirmation line is an error', async () => {
    fake.scenario({ stdout: 'nothing', exitCode: 0 });
    await assert.rejects(cli.exportSarif(req(), path.join(ws, 'r.sarif')), ScannerError);
  });
});
