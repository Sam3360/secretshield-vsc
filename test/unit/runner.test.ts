import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { runProcess } from '../../src/cli/runner';
import { ScannerError } from '../../src/utils/types';
import { rmrf, tmpDir } from '../helpers/fakeCli';

const node = process.execPath;
const js = (code: string) => ['-e', code];

suite('Process runner', () => {
  test('captures stdout, stderr and exit code', async () => {
    const r = await runProcess({ command: node, args: js("console.log('out'); console.error('err'); process.exitCode = 3") });
    assert.deepStrictEqual([r.exitCode, r.stdout.trim(), r.stderr.trim(), r.timedOut, r.cancelled], [3, 'out', 'err', false, false]);
  });
  test('arguments are never interpreted by a shell', async () => {
    const dir = tmpDir();
    const marker = path.join(dir, 'pwned');
    const evil = `; touch ${marker}; echo $(touch ${marker}) \`touch ${marker}\` | & > ${marker}`;
    const r = await runProcess({ command: node, args: [...js('console.log(JSON.stringify(process.argv.slice(1)))'), evil] });
    assert.deepStrictEqual(JSON.parse(r.stdout), [evil]);
    assert.ok(!fs.existsSync(marker));
    rmrf(dir);
  });
  test('uses the requested working directory', async () => {
    const dir = tmpDir();
    const r = await runProcess({ command: node, args: js('console.log(process.cwd())'), cwd: dir });
    assert.strictEqual(fs.realpathSync(r.stdout.trim()), fs.realpathSync(dir));
    rmrf(dir);
  });
  test('missing executable rejects with spawn-failed', async () => {
    await assert.rejects(runProcess({ command: '/definitely/not/here', args: [] }), (e: ScannerError) => e.kind === 'spawn-failed');
  });
  test('timeout kills the process', async () => {
    const t = Date.now();
    const r = await runProcess({ command: node, args: js('setTimeout(()=>{}, 60000)'), timeoutMs: 300 });
    assert.ok(r.timedOut);
    assert.ok(Date.now() - t < 10_000);
  });
  test('abort signal kills the process and reports cancellation', async () => {
    const c = new AbortController();
    const p = runProcess({ command: node, args: js('setTimeout(()=>{}, 60000)'), signal: c.signal });
    setTimeout(() => c.abort(), 200);
    const r = await p;
    assert.ok(r.cancelled);
  });
  test('an already-aborted signal never starts the process', async () => {
    const c = new AbortController();
    c.abort();
    const r = await runProcess({ command: '/definitely/not/here', args: [], signal: c.signal });
    assert.ok(r.cancelled);
  });
  test('cancellation also kills child processes of the program', async function () {
    if (process.platform === 'win32') {
      this.skip();
    }
    const dir = tmpDir();
    const pidFile = path.join(dir, 'child.pid');
    const code = `const {spawn}=require('child_process');const c=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore'});require('fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setTimeout(()=>{},60000)`;
    const ctl = new AbortController();
    const p = runProcess({ command: node, args: js(code), signal: ctl.signal });
    for (let i = 0; i < 50 && !fs.existsSync(pidFile); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    ctl.abort();
    await p;
    await new Promise((r) => setTimeout(r, 300));
    let alive = true;
    try {
      process.kill(childPid, 0);
      // A killed process that nobody has reaped yet (common when PID 1 is not an init) is a zombie, not alive.
      alive = !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${childPid}/stat`, 'utf8'));
    } catch {
      alive = false;
    }
    assert.strictEqual(alive, false, 'grandchild process survived cancellation');
    rmrf(dir);
  });
  test('output above the limit is truncated and the process stopped', async () => {
    const r = await runProcess({ command: node, args: js("const c='x'.repeat(65536);const w=()=>{while(process.stdout.write(c));process.stdout.once('drain',w)};w()"), maxStdoutBytes: 1_000_000 });
    assert.ok(r.truncated);
    assert.ok(r.stdout.length <= 1_000_000);
  });
  test('a process killed by a signal is reported', async function () {
    if (process.platform === 'win32') {
      this.skip();
    }
    const r = await runProcess({ command: node, args: js("process.kill(process.pid, 'SIGSEGV')") });
    assert.strictEqual(r.signal, 'SIGSEGV');
  });
  test('sets UTF-8 IO encoding for Python-based builds', async () => {
    const r = await runProcess({ command: node, args: js('console.log(process.env.PYTHONIOENCODING)') });
    assert.strictEqual(r.stdout.trim(), 'utf-8');
  });
});
