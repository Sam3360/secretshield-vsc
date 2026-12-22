import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { classifyPipFailure, installViaUser, installViaVenv, pythonEnv, venvPython, venvScript } from '../../src/setup/pypi';
import { SetupError } from '../../src/setup/errors';
import { PythonInfo } from '../../src/setup/python';
import { fail, ok, ScriptedRun } from '../helpers/scriptedRun';
import { rmrf, tmpDir } from '../helpers/fakeCli';

const py: PythonInfo = { command: '/usr/bin/python3', prefixArgs: [], version: [3, 12, 0], executable: '/usr/bin/python3', label: 'python3' };

suite('Setup: PyPI installation (private virtual environment)', () => {
  let storage: string;
  setup(() => (storage = tmpDir('ss-pip-')));
  teardown(() => rmrf(storage));
  const deps = (run: ScriptedRun, over: object = {}) => ({ run: run.run, platform: process.platform, env: { PATH: '/usr/bin', PIP_USER: '1', PYTHONHOME: '/x', PIP_REQUIRE_VIRTUALENV: '1', HOME: '/h' } as NodeJS.ProcessEnv, storageDir: storage, log: () => undefined, progress: () => undefined, ...over });

  /** A fake Python that "creates" a venv and "installs" the program, like the real tools do. */
  function goodPython(): ScriptedRun {
    return new ScriptedRun()
      .when((o) => o.command === py.command && o.args[0] === '-m' && o.args[1] === 'venv', (o) => {
        const dir = o.args[2];
        fs.mkdirSync(path.dirname(venvPython(dir, process.platform)), { recursive: true });
        fs.writeFileSync(venvPython(dir, process.platform), '');
        return ok();
      })
      .when((o) => o.args.includes('pip') && o.args.includes('install'), (o) => {
        const dir = path.dirname(path.dirname(o.command));
        fs.writeFileSync(venvScript(dir, process.platform), '#!/bin/sh\n', { mode: 0o755 });
        return ok('Successfully installed secretshield-0.13.2');
      });
  }

  test('creates the venv in the extension storage, installs with an exact argument list, returns the script path', async () => {
    const run = goodPython();
    const r = await installViaVenv(py, deps(run));
    assert.ok(r.dir!.startsWith(storage));
    assert.strictEqual(r.exe, venvScript(r.dir!, process.platform));
    assert.ok(fs.existsSync(r.exe));
    assert.deepStrictEqual(run.calls[0].args, ['-m', 'venv', r.dir]);
    assert.deepStrictEqual(run.calls[1].args, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--upgrade', 'secretshield>=0.10.0']);
    assert.strictEqual(run.calls[1].command, venvPython(r.dir!, process.platform), 'pip runs with the venv interpreter, not the system one');
  });
  test('the py launcher prefix (-3) is kept for venv creation', async () => {
    const run = new ScriptedRun().when(() => true, fail(1, 'stop'));
    await assert.rejects(installViaVenv({ ...py, command: 'C:\\py.exe', prefixArgs: ['-3'] }, deps(run)));
    assert.deepStrictEqual(run.calls[0].args.slice(0, 3), ['-3', '-m', 'venv']);
  });
  test('Python tool environment drops variables that break venvs and keeps pip config/proxy variables', async () => {
    const run = goodPython();
    await installViaVenv(py, deps(run, { env: { PATH: '/usr/bin', HTTPS_PROXY: 'http://proxy', PIP_INDEX_URL: 'https://mirror/simple', PIP_USER: '1', PYTHONPATH: '/evil', PYTHONHOME: '/x', PIP_TARGET: '/t', PIP_REQUIRE_VIRTUALENV: '1' } }));
    const env = run.calls[1].env!;
    for (const k of ['PIP_USER', 'PYTHONPATH', 'PYTHONHOME', 'PIP_TARGET', 'PIP_REQUIRE_VIRTUALENV']) {
      assert.strictEqual(env[k], undefined, k);
    }
    assert.strictEqual(env.HTTPS_PROXY, 'http://proxy');
    assert.strictEqual(env.PIP_INDEX_URL, 'https://mirror/simple');
    assert.strictEqual(env.PIP_NO_INPUT, '1', 'pip must never wait for input');
    assert.strictEqual(pythonEnv({ PIP_USER: '1' }).PIP_USER, undefined);
  });
  test('runs from the storage directory, never a workspace', async () => {
    const run = goodPython();
    await installViaVenv(py, deps(run));
    assert.ok(run.calls.every((c) => c.cwd === storage));
  });
  test('progress messages tell the user what is happening', async () => {
    const msgs: string[] = [];
    await installViaVenv(py, deps(goodPython(), { progress: (m: string) => msgs.push(m) }));
    assert.deepStrictEqual(msgs, ['Creating a private Python environment…', 'Downloading and installing SecretShield from PyPI…']);
  });

  suite('failures leave nothing behind', () => {
    const leftovers = () => fs.readdirSync(storage).filter((n) => n.startsWith('python-'));
    test('venv creation fails (no python3-venv): friendly error, directory removed', async () => {
      const run = new ScriptedRun().when(() => true, (o) => {
        fs.mkdirSync(o.args[2], { recursive: true }); // a half-created directory
        return fail(1, 'The virtual environment was not created successfully because ensurepip is not available. On Debian/Ubuntu systems, you need to install the python3-venv package');
      });
      await assert.rejects(installViaVenv(py, deps(run)), (e: SetupError) => e.kind === 'venv-failed' && /python3-venv/.test(e.message));
      assert.deepStrictEqual(leftovers(), []);
    });
    test('pip cannot reach PyPI: network error, directory removed', async () => {
      const run = goodPython().on(() => undefined);
      const bad = new ScriptedRun()
        .when((o) => o.args[1] === 'venv', (o) => {
          fs.mkdirSync(path.dirname(venvPython(o.args[2], process.platform)), { recursive: true });
          return ok();
        })
        .when(() => true, fail(1, "WARNING: Retrying (Retry(total=4)) after connection broken by 'NewConnectionError(Failed to establish a new connection)'\nERROR: No matching distribution found for secretshield>=0.10.0"));
      void run;
      await assert.rejects(installViaVenv(py, deps(bad)), (e: SetupError) => e.kind === 'network');
      assert.deepStrictEqual(leftovers(), []);
    });
    test('pip succeeds but the program is missing: error, directory removed', async () => {
      const run = new ScriptedRun().when((o) => o.args[1] === 'venv', ok()).when(() => true, ok());
      await assert.rejects(installViaVenv(py, deps(run)), (e: SetupError) => e.kind === 'pip-failed' && /was not created/.test(e.message));
      assert.deepStrictEqual(leftovers(), []);
    });
    test('timeout and cancellation are reported and clean up', async () => {
      await assert.rejects(installViaVenv(py, deps(new ScriptedRun().when(() => true, { exitCode: null, signal: null, stdout: '', stderr: '', timedOut: true, cancelled: false, truncated: false }))), (e: SetupError) => e.kind === 'network');
      await assert.rejects(installViaVenv(py, deps(new ScriptedRun().when(() => true, { exitCode: null, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: true, truncated: false }))), (e: SetupError) => e.kind === 'cancelled');
      assert.deepStrictEqual(leftovers(), []);
    });
  });

  suite('per-user fallback', () => {
    test('installs with --user, asks Python for the user scripts directory and returns the program', async () => {
      const scripts = path.join(storage, 'userbin');
      fs.mkdirSync(scripts);
      const exe = path.join(scripts, process.platform === 'win32' ? 'secretshield.exe' : 'secretshield');
      fs.writeFileSync(exe, '');
      const run = new ScriptedRun().when((o) => o.args.includes('--user'), ok()).when((o) => o.args[0] === '-c', ok(scripts + '\n'));
      const r = await installViaUser(py, deps(run));
      assert.strictEqual(r.exe, exe);
      assert.strictEqual(r.dir, undefined, 'pip --user has no directory the extension may delete');
      assert.deepStrictEqual(run.calls[0].args, ['-m', 'pip', 'install', '--user', '--disable-pip-version-check', '--no-input', '--upgrade', 'secretshield>=0.10.0']);
    });
    test('program not where Python says: error', async () => {
      const run = new ScriptedRun().when((o) => o.args.includes('--user'), ok()).when((o) => o.args[0] === '-c', ok('/nonexistent/bin\n'));
      await assert.rejects(installViaUser(py, deps(run)), (e: SetupError) => e.kind === 'pip-failed');
    });
    test('PEP 668 externally-managed Python gets a specific, actionable error', async () => {
      const run = new ScriptedRun().when(() => true, fail(1, 'error: externally-managed-environment\n\n× This environment is externally managed'));
      await assert.rejects(installViaUser(py, deps(run)), (e: SetupError) => e.kind === 'externally-managed' && /virtual environment/.test(e.message));
    });
  });

  suite('failure classification', () => {
    const cases: Array<[string, 'venv' | 'pip', string]> = [
      ['error: externally-managed-environment', 'pip', 'externally-managed'],
      ['ensurepip is not available', 'venv', 'venv-failed'],
      ['No module named venv', 'venv', 'venv-failed'],
      ['/usr/bin/python3: No module named pip', 'pip', 'pip-missing'],
      ['ERROR: Could not find a version that satisfies the requirement secretshield', 'pip', 'network'],
      ['ProxyError: Cannot connect to proxy', 'pip', 'network'],
      ['SSLError: certificate verify failed', 'pip', 'network'],
      ['Temporary failure in name resolution', 'pip', 'network'],
      ['PermissionError: [Errno 13] Permission denied', 'pip', 'pip-failed'],
      ['something unexpected', 'pip', 'pip-failed'],
      ['something unexpected', 'venv', 'venv-failed']
    ];
    for (const [text, step, kind] of cases) {
      test(`${step}: ${text.slice(0, 50)} -> ${kind}`, () => assert.strictEqual(classifyPipFailure(text, step).kind, kind));
    }
  });
});
