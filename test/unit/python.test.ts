import * as assert from 'assert';
import { ResolverFs } from '../../src/cli/resolver';
import { detectPython, pythonCandidates } from '../../src/setup/python';
import { fail, ok, pythonProbe, ScriptedRun } from '../helpers/scriptedRun';

/** In-memory file system for simulated machines. */
function memFs(files: string[], sep = '/'): ResolverFs {
  return {
    isFile: async (p) => files.includes(p),
    isExecutable: async (p) => files.includes(p),
    listDir: async (p) => {
      const prefix = p.endsWith(sep) ? p : p + sep;
      return [...new Set(files.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length).split(sep)[0]))];
    }
  };
}

const posixDeps = (run: ScriptedRun, files: string[], over: object = {}) => ({ platform: 'linux' as NodeJS.Platform, env: { PATH: '/usr/bin:/usr/local/bin' }, homedir: '/home/u', run: run.run, fs: memFs(files), ...over });
const winDeps = (run: ScriptedRun, files: string[], over: object = {}) => ({
  platform: 'win32' as NodeJS.Platform,
  env: { Path: 'C:\\Tools', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' } as NodeJS.ProcessEnv,
  homedir: 'C:\\Users\\u',
  run: run.run,
  fs: memFs(files, '\\'),
  ...over
});

suite('Setup: Python detection', () => {
  test('uses the first interpreter that is 3.10 or newer', async () => {
    const run = new ScriptedRun().when('/usr/bin/python3', pythonProbe([3, 12, 3], '/usr/bin/python3'));
    const d = await detectPython(posixDeps(run, ['/usr/bin/python3']));
    assert.deepStrictEqual([d.python?.command, d.python?.version], ['/usr/bin/python3', [3, 12, 3]]);
    assert.deepStrictEqual(d.problems, []);
  });
  test('no Python anywhere: a clear problem, no process started', async () => {
    const run = new ScriptedRun();
    const d = await detectPython(posixDeps(run, []));
    assert.strictEqual(d.python, undefined);
    assert.match(d.problems[0], /No Python interpreter was found/);
    assert.strictEqual(run.calls.length, 0);
  });
  test('too-old Python is reported with its version; a newer one later in the list is still found', async () => {
    const run = new ScriptedRun().when('/usr/bin/python3', pythonProbe([3, 8, 10])).when('/usr/local/bin/python3', pythonProbe([3, 11, 4], '/usr/local/bin/python3'));
    const d = await detectPython(posixDeps(run, ['/usr/bin/python3', '/usr/local/bin/python3']));
    assert.strictEqual(d.python?.command, '/usr/local/bin/python3');
    assert.ok(d.problems.some((p) => /Python 3\.8\.10 .* too old/.test(p)));
  });
  test('only too-old Pythons: nothing usable, reasons given', async () => {
    const run = new ScriptedRun().when('/usr/bin/python3', pythonProbe([3, 9, 18])).when('/usr/bin/python', pythonProbe([2, 7, 18]));
    const d = await detectPython(posixDeps(run, ['/usr/bin/python3', '/usr/bin/python']));
    assert.strictEqual(d.python, undefined);
    assert.deepStrictEqual(d.seen.map((s) => [s.version, s.usable]), [['3.9.18', false], ['2.7.18', false]]);
  });
  test('boundary: 3.10.0 is accepted, 3.9.99 is not', async () => {
    assert.ok((await detectPython(posixDeps(new ScriptedRun().when('/usr/bin/python3', pythonProbe([3, 10, 0])), ['/usr/bin/python3']))).python);
    assert.ok(!(await detectPython(posixDeps(new ScriptedRun().when('/usr/bin/python3', pythonProbe([3, 9, 99])), ['/usr/bin/python3']))).python);
  });
  test('Python 4 would be accepted (>= 3.10 by major version)', async () => {
    assert.ok((await detectPython(posixDeps(new ScriptedRun().when('/usr/bin/python3', pythonProbe([4, 0, 0])), ['/usr/bin/python3']))).python);
  });
  test('a broken interpreter (non-zero exit, garbage output, cannot start) is skipped, not fatal', async () => {
    // Probe order is directory by directory: /usr/bin/python3, /usr/bin/python, /usr/local/bin/python3.
    const run = new ScriptedRun().when('/usr/bin/python3', fail(127, 'pyenv: no such command')).when('/usr/bin/python', ok('hello not json')).when('/usr/local/bin/python3', pythonProbe([3, 11, 0], '/usr/local/bin/python3'));
    const d = await detectPython(posixDeps(run, ['/usr/bin/python3', '/usr/bin/python', '/usr/local/bin/python3']));
    assert.strictEqual(d.python?.command, '/usr/local/bin/python3');
    assert.strictEqual(d.problems.length, 2);
  });
  test('probes run in the home directory with a fixed one-line program, never in a workspace', async () => {
    const run = new ScriptedRun().when('/usr/bin/python3', pythonProbe([3, 12, 0]));
    await detectPython(posixDeps(run, ['/usr/bin/python3']));
    assert.strictEqual(run.calls[0].cwd, '/home/u');
    assert.deepStrictEqual(run.calls[0].args.slice(0, 1), ['-c']);
    assert.match(run.calls[0].args[1], /^import json,sys;print\(/);
  });
  test('relative PATH entries are never searched (no ./python3 planted in a repository)', async () => {
    const c = await pythonCandidates({ platform: 'linux', env: { PATH: '.:bin::/nope' }, homedir: '/home/u', fs: memFs(['./python3', 'bin/python3', 'python3']) });
    assert.deepStrictEqual(c, []);
  });
  test('cancellation stops probing', async () => {
    const ctl = new AbortController();
    const run = new ScriptedRun().on(() => {
      ctl.abort();
      return fail(1);
    });
    const d = await detectPython(posixDeps(run, ['/usr/bin/python3', '/usr/bin/python'], { signal: ctl.signal }));
    assert.strictEqual(run.calls.length, 1);
    assert.strictEqual(d.python, undefined);
  });

  suite('macOS', () => {
    test('/usr/bin/python3 is not run while the Xcode command line tools are missing (it would open an installer dialog)', async () => {
      const run = new ScriptedRun().when('/usr/bin/xcode-select', fail(2, 'xcode-select: error: unable to get active developer directory'));
      const d = await detectPython(posixDeps(run, ['/usr/bin/python3'], { platform: 'darwin' }));
      assert.strictEqual(d.python, undefined);
      assert.ok(!run.calls.some((c) => c.command === '/usr/bin/python3'), 'the shim must not be started');
      assert.ok(d.problems.some((p) => /Xcode command line tools/.test(p)));
    });
    test('with the command line tools installed it is used', async () => {
      const run = new ScriptedRun().when('/usr/bin/xcode-select', ok('/Library/Developer/CommandLineTools\n')).when('/usr/bin/python3', pythonProbe([3, 9, 6])).when('/opt/homebrew/bin/python3', pythonProbe([3, 13, 1], '/opt/homebrew/bin/python3'));
      const d = await detectPython(posixDeps(run, ['/usr/bin/python3', '/opt/homebrew/bin/python3'], { platform: 'darwin', env: { PATH: '/usr/bin' } }));
      assert.strictEqual(d.python?.command, '/opt/homebrew/bin/python3');
    });
    test('Homebrew locations are found even when VS Code was started with a short PATH', async () => {
      const c = await pythonCandidates({ platform: 'darwin', env: { PATH: '/usr/bin' }, homedir: '/Users/u', fs: memFs(['/opt/homebrew/bin/python3']) });
      assert.ok(c.some((x) => x.command === '/opt/homebrew/bin/python3'));
    });
  });

  suite('Windows', () => {
    test('prefers the py launcher with -3', async () => {
      const py = 'C:\\Tools\\py.exe';
      const run = new ScriptedRun().when(py, pythonProbe([3, 12, 1], 'C:\\Python312\\python.exe'));
      const d = await detectPython(winDeps(run, [py]));
      assert.deepStrictEqual([d.python?.command, d.python?.prefixArgs], [py, ['-3']]);
      assert.deepStrictEqual(run.calls[0].args.slice(0, 2), ['-3', '-c']);
    });
    test('falls back to python.exe on PATH, then to per-user installs, newest first', async () => {
      const files = ['C:\\Users\\u\\AppData\\Local\\Programs\\Python\\Python39\\python.exe', 'C:\\Users\\u\\AppData\\Local\\Programs\\Python\\Python312\\python.exe'];
      const run = new ScriptedRun().when(files[1], pythonProbe([3, 12, 0], files[1])).when(files[0], pythonProbe([3, 9, 0], files[0]));
      const d = await detectPython(winDeps(run, files));
      assert.strictEqual(d.python?.command, files[1]);
      assert.strictEqual(run.calls[0].command, files[1], 'Python312 is probed before Python39');
    });
    test('numeric ordering: Python310 is newer than Python39', async () => {
      const files = ['C:\\Program Files\\Python39\\python.exe', 'C:\\Program Files\\Python310\\python.exe'];
      const c = await pythonCandidates(winDeps(new ScriptedRun(), files));
      assert.deepStrictEqual(c.map((x) => x.command), [files[1], files[0]]);
    });
    test('the Microsoft Store placeholder (exits 9009 with a message) is skipped, not fatal', async () => {
      const stub = 'C:\\Tools\\python.exe';
      const run = new ScriptedRun().when(stub, fail(9009, 'Python was not found; run without arguments to install from the Microsoft Store'));
      const d = await detectPython(winDeps(run, [stub]));
      assert.strictEqual(d.python, undefined);
      assert.match(d.problems[0], /did not run as a working Python/);
    });
    test('the current directory is never searched', async () => {
      const c = await pythonCandidates(winDeps(new ScriptedRun(), ['.\\python.exe', 'python.exe'], { env: { Path: '.;;relative\\dir' } }));
      assert.deepStrictEqual(c, []);
    });
  });
});
