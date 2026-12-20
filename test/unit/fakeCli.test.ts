import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RunFn, RunOptions } from '../../src/cli/runner';
import { FakeCli, needsLauncher, rmrf, tmpDir } from '../helpers/fakeCli';

suite('Fake CLI launch strategy', () => {
  let fake: FakeCli;
  /**
   * A private, empty directory to run the fake in. The fake reads everything under its working directory, so it
   * must never be pointed at the shared OS temp directory (os.tmpdir()): on a developer machine that holds an
   * unbounded number of files and the scan would take arbitrarily long (the cause of the Windows timeouts).
   */
  let work: string;
  setup(() => {
    fake = new FakeCli();
    work = tmpDir('ss-fakework-');
  });
  teardown(() => {
    fake.dispose();
    rmrf(work);
  });

  test('the configured executable has the name the platform resolver requires', () => {
    assert.strictEqual(path.basename(fake.exe), needsLauncher ? 'secretshield.exe' : 'secretshield');
    assert.ok(fs.statSync(fake.exe).isFile());
    assert.ok(fs.statSync(fake.script).isFile());
  });

  test('when a launcher is needed, the fake is started as `node <script> <args>`; otherwise it is run directly', async () => {
    const seen: RunOptions[] = [];
    const base: RunFn = async (o) => {
      seen.push(o);
      return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: false, truncated: false };
    };
    await fake.makeRun(base)({ command: fake.exe, args: ['--version'], timeoutMs: 5, cwd: work });
    assert.strictEqual(seen.length, 1);
    if (needsLauncher) {
      assert.deepStrictEqual([seen[0].command, seen[0].args], [process.execPath, [fake.script, '--version']]);
    } else {
      assert.deepStrictEqual([seen[0].command, seen[0].args], [fake.exe, ['--version']]);
    }
    // Every other option reaches the real runner untouched.
    assert.strictEqual(seen[0].timeoutMs, 5);
    assert.strictEqual(seen[0].cwd, work);
  });

  test('other programs are never rewritten', async () => {
    const seen: RunOptions[] = [];
    const base: RunFn = async (o) => {
      seen.push(o);
      return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: false, truncated: false };
    };
    await fake.makeRun(base)({ command: process.execPath, args: ['-v'] });
    assert.deepStrictEqual([seen[0].command, seen[0].args], [process.execPath, ['-v']]);
  });

  test('the launcher uses the real runProcess: shell metacharacters in arguments stay literal', async () => {
    const evil = '; echo PWNED & $(id) `id` | > out "quoted" \'single\'';
    const r = await fake.run({ command: fake.exe, args: ['scan', '--', evil], cwd: work });
    assert.ok(r.exitCode === 0 || r.exitCode === 1);
    assert.strictEqual(fake.scanCalls().pop()!.args.pop(), evil);
    assert.ok(!r.stdout.includes('PWNED'));
  });

  test('a deleted executable still yields the real runner spawn error, even through the launcher', async () => {
    fs.rmSync(fake.exe);
    await assert.rejects(fake.run({ command: fake.exe, args: ['--version'] }), (e: Error & { kind?: string }) => e.kind === 'spawn-failed');
  });

  test('scenario features work through the launcher: exit code, stdout, stderr', async () => {
    fake.scenario({ stdout: 'hello', stderr: 'warn', exitCode: 7 });
    const r = await fake.run({ command: fake.exe, args: ['scan', '--', '.'], cwd: work });
    assert.deepStrictEqual([r.exitCode, r.stdout, r.stderr], [7, 'hello', 'warn']);
  });

  test('delay + timeout and cancellation work through the launcher', async () => {
    fake.scenario({ sleepMs: 30_000 });
    const t = await fake.run({ command: fake.exe, args: ['scan', '--', '.'], cwd: work, timeoutMs: 400 });
    assert.ok(t.timedOut);
    const c = new AbortController();
    const p = fake.run({ command: fake.exe, args: ['scan', '--', '.'], cwd: work, signal: c.signal });
    setTimeout(() => c.abort(), 300);
    assert.ok((await p).cancelled);
  });

  test('output limit truncation works through the launcher', async () => {
    fake.scenario({ bigOutputBytes: 2_000_000 });
    const r = await fake.run({ command: fake.exe, args: ['scan', '--', '.'], cwd: work, maxStdoutBytes: 100_000 });
    assert.ok(r.truncated);
    assert.ok(r.stdout.length <= 100_000);
  });

  test('stdout is fully flushed before exit (large SARIF is not cut off)', async () => {
    const big = 'y'.repeat(3_000_000);
    fake.scenario({ stdout: big, exitCode: 0 });
    const r = await runProcessThrough(fake, ['scan', '--', '.'], work);
    assert.strictEqual(r.stdout.length, big.length);
  });

  test('--version reports the scenario version; --version itself is not logged as a scan', async () => {
    fake.scenario({ version: '9.8.7' });
    assert.strictEqual((await fake.run({ command: fake.exe, args: ['--version'] })).stdout.trim(), 'secretshield 9.8.7');
    assert.strictEqual(fake.scanCalls().length, 0);
    await fake.run({ command: fake.exe, args: ['scan', '--', '.'], cwd: work });
    assert.strictEqual(fake.scanCalls().length, 1);
  });

  suite('fails fast instead of hanging when pointed at a large directory', () => {
    test('refuses to scan the shared OS temp directory', async () => {
      const t = Date.now();
      const r = await fake.run({ command: fake.exe, args: ['scan', '--', '.'], cwd: os.tmpdir(), timeoutMs: 20_000 });
      assert.strictEqual(r.exitCode, 71);
      assert.match(r.stderr, /refusing to scan the shared OS temp directory/);
      assert.ok(Date.now() - t < 15_000);
    });
    test('refuses directories with an unreasonable number of files, quickly', async () => {
      for (let i = 0; i < 2100; i++) {
        fs.writeFileSync(path.join(work, `f${i}.txt`), 'x');
      }
      const t = Date.now();
      const r = await fake.run({ command: fake.exe, args: ['scan', '--', '.'], cwd: work, timeoutMs: 20_000 });
      assert.strictEqual(r.exitCode, 71);
      assert.match(r.stderr, /more than 2000 files/);
      assert.ok(Date.now() - t < 15_000);
    });
    test('an unreadable or vanishing entry is skipped, not a crash', async function () {
      fs.writeFileSync(path.join(work, 'a.py'), 'k = "FAKE_SECRET_ONE"\n');
      try {
        fs.symlinkSync(path.join(work, 'does-not-exist'), path.join(work, 'dangling'));
      } catch {
        this.skip(); // creating symlinks needs elevated rights on Windows
      }
      const r = await fake.run({ command: fake.exe, args: ['scan', '--', '.'], cwd: work, timeoutMs: 20_000 });
      assert.strictEqual(r.exitCode, 1);
      assert.strictEqual(JSON.parse(r.stdout).runs[0].results.length, 1);
    });
    test('normal scans in a small private directory are fast', async () => {
      fs.writeFileSync(path.join(work, 'a.py'), 'k = "FAKE_SECRET_TWO"\n');
      const t = Date.now();
      const r = await fake.run({ command: fake.exe, args: ['scan', '--', '.'], cwd: work, timeoutMs: 20_000 });
      assert.strictEqual(r.exitCode, 1);
      assert.ok(Date.now() - t < 10_000, `took ${Date.now() - t} ms`);
    });
  });
});

function runProcessThrough(fake: FakeCli, args: string[], cwd: string) {
  return fake.run({ command: fake.exe, args, cwd });
}
