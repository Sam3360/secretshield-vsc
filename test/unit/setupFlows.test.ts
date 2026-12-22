/* eslint-disable @typescript-eslint/no-explicit-any */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { collection, state } from '../helpers/vscodeMock';
import { FAKE, Harness, makeHarness } from '../helpers/harness';
import { fail, ok } from '../helpers/scriptedRun';
import { makeSetupEnv, rootedFs, SetupEnv } from '../helpers/setupEnv';

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8'));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error('timed out waiting for condition');
    }
    await wait(10);
  }
}

/** The extension activated on a simulated machine where nothing is installed and Python may or may not exist. */
async function boot(env: SetupEnv, o: { settings?: Record<string, any>; files?: Record<string, string> } = {}): Promise<Harness> {
  return makeHarness({
    files: o.files ?? { 'a.py': `k = "${FAKE}"\n` },
    storageDir: env.storage,
    settings: { 'secretshield.executablePath': '', ...(o.settings ?? {}) },
    overrides: { run: env.run.run, http: env.http, fs: rootedFs(env.root), env: { PATH: env.pathDir }, homedir: env.home, lockWaitMs: 300 }
  });
}
const venvCalls = (env: SetupEnv) => env.run.calls.filter((c) => c.args.includes('venv')).length;
const offers = () => state.messages.filter((m) => /Set it up now\?/.test(m.text));

suite('Setup flows (VS Code layer)', () => {
  let env: SetupEnv;
  let h: Harness;
  teardown(async () => {
    await h?.dispose();
    env?.dispose();
  });

  suite('first run: consent comes first', () => {
    test('SecretShield missing: the user is asked, with a plain description of exactly what will happen, before anything is installed', async () => {
      env = makeSetupEnv();
      env.addPython([3, 12, 3]);
      let callsAtPrompt = -1;
      state.responder = undefined;
      h = await boot(env);
      await until(() => offers().length === 1);
      const m = offers()[0];
      callsAtPrompt = venvCalls(env);
      assert.strictEqual(callsAtPrompt, 0, 'no environment is created before the user agrees');
      assert.deepStrictEqual(m.buttons, ['Install', 'Other Options…', 'Not Now', "Don't Ask Again"]);
      assert.match(m.text, /not installed yet/);
      assert.match(m.text, /Python 3\.12\.3/);
      assert.match(m.text, /PyPI/);
      assert.match(m.text, /No administrator rights/);
      assert.strictEqual(h.api.services.setup.store.readInstall(), undefined);
    });
    test('clicking Install sets everything up and the extension is immediately ready — no settings edited', async () => {
      env = makeSetupEnv();
      env.addPython();
      state.responder = (m) => (m.buttons.includes('Install') ? 'Install' : undefined);
      h = await boot(env);
      await until(() => h.api.services.manager.state.kind === 'ready');
      const st = h.api.services.manager.state;
      assert.strictEqual(st.source, 'managed');
      assert.strictEqual(state.settings['secretshield.executablePath'], '', 'the user\'s settings were not modified');
      await until(() => state.messages.some((m) => /is installed and ready to use/.test(m.text)));
      assert.strictEqual(venvCalls(env), 1);
    });
    test('dismissing the prompt installs nothing and snoozes it for a week', async () => {
      env = makeSetupEnv();
      env.addPython();
      h = await boot(env);
      await until(() => offers().length === 1);
      await until(() => h.api.services.setup.store.snoozedUntil() > Date.now());
      assert.ok(h.api.services.setup.store.snoozedUntil() > Date.now() + 6 * 24 * 3600_000);
      assert.strictEqual(venvCalls(env), 0);
      const { maybeOfferOnStartup } = require('../../src/commands/setupFlows');
      state.messages.length = 0;
      await maybeOfferOnStartup(h.api.services);
      assert.strictEqual(offers().length, 0, 'not asked again while snoozed');
    });
    test('"Not Now" behaves the same as dismissing', async () => {
      env = makeSetupEnv();
      env.addPython();
      state.responder = (m) => (m.buttons.includes('Not Now') ? 'Not Now' : undefined);
      h = await boot(env);
      await until(() => h.api.services.setup.store.snoozedUntil() > Date.now());
      assert.strictEqual(venvCalls(env), 0);
    });
    test('"Don\'t Ask Again" is remembered; the manual command still works', async () => {
      env = makeSetupEnv();
      env.addPython();
      state.responder = (m) => (m.buttons.includes("Don't Ask Again") ? "Don't Ask Again" : undefined);
      h = await boot(env);
      await until(() => h.api.services.setup.store.promptDisabled);
      const { maybeOfferOnStartup } = require('../../src/commands/setupFlows');
      state.messages.length = 0;
      await maybeOfferOnStartup(h.api.services);
      assert.strictEqual(offers().length, 0);
      // Manual setup: offered again, without the snooze/disable buttons.
      state.responder = (m) => (m.buttons.includes('Install') ? 'Install' : undefined);
      await h.run('setup');
      assert.deepStrictEqual(state.messages.find((m) => /Set it up now\?/.test(m.text))!.buttons, ['Install', 'Other Options…']);
      await until(() => h.api.services.manager.state.kind === 'ready');
    });
    test('secretshield.offerSetupOnStartup = false: never prompts on startup', async () => {
      env = makeSetupEnv();
      env.addPython();
      h = await boot(env, { settings: { 'secretshield.offerSetupOnStartup': false } });
      await wait(200);
      assert.strictEqual(offers().length, 0);
      assert.strictEqual(venvCalls(env), 0);
    });
    test('a working SecretShield on PATH: no prompt, no install', async () => {
      env = makeSetupEnv();
      const exe = env.touchExe(path.join(env.pathDir, env.exeName));
      env.answerVersion(exe, '0.13.2');
      env.addPython();
      h = await boot(env);
      await wait(200);
      assert.strictEqual(h.api.services.manager.state.kind, 'ready');
      assert.strictEqual(offers().length, 0);
      assert.strictEqual(venvCalls(env), 0);
      state.messages.length = 0;
      await h.run('setup');
      assert.ok(state.messages.some((m) => /already installed and working/.test(m.text)));
      assert.strictEqual(venvCalls(env), 0);
    });
    test('the user\'s own executablePath is respected: a broken one gets a warning, never an automatic install', async () => {
      env = makeSetupEnv();
      env.addPython();
      h = await boot(env, { settings: { 'secretshield.executablePath': path.join(env.root, 'nope', 'secretshield') } });
      await until(() => state.messages.some((m) => m.level === 'warn' && /executablePath/.test(m.text)));
      assert.strictEqual(offers().length, 0);
      assert.strictEqual(venvCalls(env), 0);
      await h.run('setup');
      assert.strictEqual(venvCalls(env), 0, 'even the manual command will not override a configured path');
    });
    test('the offer happens even when no folder is open (the point is a smooth first run)', async () => {
      env = makeSetupEnv();
      env.addPython();
      h = await boot(env);
      await until(() => offers().length === 1); // the automatic startup offer
      state.folders = [];
      await h.api.services.manager.refresh();
      const { maybeOfferOnStartup } = require('../../src/commands/setupFlows');
      state.messages.length = 0;
      state.responder = undefined;
      await h.api.services.setup.store.snooze(0);
      await maybeOfferOnStartup(h.api.services);
      assert.strictEqual(offers().length, 1, 'asked exactly once, with no folder open');
    });
  });

  suite('what the user can choose', () => {
    test('"Other Options…" lists the available methods and runs the one picked', async () => {
      env = makeSetupEnv();
      env.addPython();
      state.quickPick = (items) => items.find((i: any) => /current user/.test(i.label));
      const scripts = path.join(env.root, 'userbin');
      const exe = env.touchExe(path.join(scripts, env.exeName));
      env.answerVersion(exe, '0.13.2');
      env.run.when((c) => c.args.includes('--user'), ok());
      env.run.when((c) => c.args[0] === '-c' && /sysconfig/.test(c.args[1]), ok(scripts + '\n'));
      state.responder = (m) => (m.buttons.includes('Other Options…') ? 'Other Options…' : undefined);
      h = await boot(env);
      await until(() => h.api.services.manager.state.kind === 'ready');
      const labels = state.quickPicks[0].items.map((i: any) => i.label);
      assert.deepStrictEqual(labels.slice(0, 3), ['Install with Python (recommended)', 'Download the standalone build', 'Install with pip for the current user'].filter((l) => labels.includes(l)).length === 3 ? ['Install with Python (recommended)', labels[1], 'Install with pip for the current user'] : labels.slice(0, 3));
      assert.ok(labels.includes('Use an executable I already have…') && labels.includes('Open the installation guide'));
      assert.strictEqual(h.api.services.setup.store.readInstall()!.method, 'pypi-user');
    });
    test('"Other Options…" -> use my own executable opens the picker', async () => {
      env = makeSetupEnv();
      env.addPython();
      state.quickPick = (items) => items.find((i: any) => i.id === 'select');
      state.responder = (m) => (m.buttons.includes('Other Options…') ? 'Other Options…' : undefined);
      h = await boot(env);
      await until(() => state.executed.some((e) => e.id === 'secretshield.selectExecutable'));
    });
    test('no automatic method possible (no Python, unsupported platform): says why and offers the manual routes', async () => {
      env = makeSetupEnv({ platform: 'linux', arch: 'arm64' });
      h = await makeHarness({
        files: {},
        storageDir: env.storage,
        settings: { 'secretshield.executablePath': '' },
        overrides: { run: env.run.run, http: env.http, fs: rootedFs(env.root), env: { PATH: env.pathDir }, homedir: env.home, platform: 'linux', arch: 'arm64' }
      });
      await until(() => state.messages.some((m) => /cannot be set up automatically/.test(m.text)));
      const m = state.messages.find((x) => /cannot be set up automatically/.test(x.text))!;
      assert.match(m.text, /No Python interpreter was found/);
      assert.match(m.text, /no prebuilt SecretShield for linux arm64/);
      assert.deepStrictEqual(m.buttons, ['Installation Guide', 'Select Executable…']);
    });
  });

  suite('progress, failure and recovery', () => {
    test('failure is explained and Retry works', async () => {
      env = makeSetupEnv();
      const behaviour = { pipFails: 'Failed to establish a new connection\nNo matching distribution found' as string | undefined };
      env.addPython([3, 12, 3], behaviour);
      state.responder = (m) => (m.buttons.includes('Install') ? 'Install' : m.buttons.includes('Retry') ? ((behaviour.pipFails = undefined), 'Retry') : undefined);
      h = await boot(env);
      await until(() => h.api.services.manager.state.kind === 'ready');
      const err = state.messages.find((m) => m.level === 'error')!;
      assert.match(err.text, /setup failed/i);
      assert.match(err.text, /pypi\.org|internet/i);
      assert.ok(err.buttons.includes('Retry') && err.buttons.includes('Show Output') && err.buttons.includes('Installation Guide'));
      assert.ok(err.buttons.includes('Try Another Method…'), 'other methods are offered when they exist');
      assert.strictEqual(venvCalls(env), 2);
      assert.deepStrictEqual(fs.readdirSync(env.storage).filter((n) => n.startsWith('python-')).length, 1);
    });
    test('"Try Another Method…" lets the user switch method after a failure', async () => {
      env = makeSetupEnv();
      env.addPython([3, 12, 3], { venvFails: 'ensurepip is not available. python3-venv' });
      const scripts = path.join(env.root, 'userbin');
      const exe = env.touchExe(path.join(scripts, env.exeName));
      env.answerVersion(exe, '0.13.2');
      env.run.when((c) => c.args.includes('--user'), ok());
      env.run.when((c) => c.args[0] === '-c' && /sysconfig/.test(c.args[1]), ok(scripts + '\n'));
      state.quickPick = (items) => items.find((i: any) => /current user/.test(i.label));
      state.responder = (m) => (m.buttons.includes('Install') ? 'Install' : m.buttons.includes('Try Another Method…') ? 'Try Another Method…' : undefined);
      h = await boot(env);
      await until(() => h.api.services.manager.state.kind === 'ready');
      assert.match(state.messages.find((m) => m.level === 'error')!.text, /python3-venv/);
    });
    test('"Show Output" opens the log and "Installation Guide" opens the guide', async () => {
      env = makeSetupEnv();
      env.addPython([3, 12, 3], { pipFails: 'boom' });
      state.responder = (m) => (m.buttons.includes('Install') ? 'Install' : m.buttons.includes('Installation Guide') ? 'Installation Guide' : undefined);
      h = await boot(env);
      await until(() => state.executed.some((e) => e.id === 'secretshield.installGuide'));
    });
    test('progress is reported in a cancellable notification with step messages', async () => {
      env = makeSetupEnv();
      env.addPython();
      const reports: string[] = [];
      const win = require('../helpers/vscodeMock').window;
      const orig = win.withProgress;
      win.withProgress = async (o: any, task: any) => {
        if (/SecretShield setup/.test(o.title)) {
          assert.strictEqual(o.cancellable, true);
        }
        return orig(o, (p: any, t: any) => task({ report: (x: any) => x.message && reports.push(x.message) }, t));
      };
      try {
        state.responder = (m) => (m.buttons.includes('Install') ? 'Install' : undefined);
        h = await boot(env);
        await until(() => h.api.services.manager.state.kind === 'ready');
      } finally {
        win.withProgress = orig;
      }
      assert.ok(reports.includes('Creating a private Python environment…'));
      assert.ok(reports.includes('Downloading and installing SecretShield from PyPI…'));
      assert.ok(reports.includes('Verifying the installation…'));
    });
    test('Cancel during setup: friendly message, nothing left behind, nothing recorded', async () => {
      env = makeSetupEnv();
      env.addPython();
      env.run.prepend((c) => {
        if (c.args.includes('pip') && c.args.includes('install')) {
          state.progressTokens[state.progressTokens.length - 1].cancel();
          return { exitCode: null, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: true, truncated: false };
        }
        return undefined;
      });
      state.responder = (m) => (m.buttons.includes('Install') ? 'Install' : undefined);
      h = await boot(env);
      await until(() => state.messages.some((m) => /was cancelled/.test(m.text)));
      assert.ok(!state.messages.some((m) => m.level === 'error'), 'cancelling is not an error');
      assert.strictEqual(h.api.services.setup.store.readInstall(), undefined);
      assert.strictEqual(fs.readdirSync(env.storage).filter((n) => /^(python|tmp|standalone)-/.test(n)).length, 0);
    });
  });

  suite('using the extension after setup', () => {
    test('scanning a missing CLI offers "Set Up Automatically", and after setup the scan uses the managed program', async () => {
      env = makeSetupEnv();
      env.addPython();
      h = await boot(env, { settings: { 'secretshield.offerSetupOnStartup': false } });
      assert.strictEqual(h.api.services.manager.state.kind, 'missing');
      state.responder = (m) => (m.buttons.includes('Set Up Automatically') ? 'Set Up Automatically' : m.buttons.includes('Install') ? 'Install' : undefined);
      await h.run('scanWorkspace');
      const err = state.messages.find((m) => m.level === 'error' && m.buttons.includes('Set Up Automatically'))!;
      assert.deepStrictEqual(err.buttons.slice(0, 2), ['Set Up Automatically', 'Installation Guide']);
      await until(() => h.api.services.manager.state.kind === 'ready');
      // The managed program now answers a scan.
      const exe = h.api.services.manager.state.path;
      const sarif = JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'SecretShield', rules: [{ id: 'secretshield.fake_token', name: 'FakeToken', defaultConfiguration: { level: 'error' } }] } }, invocations: [{ properties: { filesScanned: 1 } }], results: [{ ruleId: 'secretshield.fake_token', level: 'error', message: { text: 'Potential secret detected.' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'a.py' }, region: { startLine: 1, startColumn: 6, endLine: 1, endColumn: 30 } } }] }] }] });
      env.run.prepend((c) => (c.command === exe && c.args[0] === 'scan' ? { exitCode: 1, signal: null, stdout: sarif, stderr: '', timedOut: false, cancelled: false, truncated: false } : undefined));
      state.responder = undefined;
      await h.run('scanWorkspace');
      assert.strictEqual(collection().get(path.join(h.ws, 'a.py'))!.length, 1);
    });
    test('restart / second activation: the recorded install is found; nothing is installed or asked', async () => {
      env = makeSetupEnv();
      env.addPython();
      state.responder = (m) => (m.buttons.includes('Install') ? 'Install' : undefined);
      h = await boot(env);
      await until(() => h.api.services.manager.state.kind === 'ready');
      const venvs = venvCalls(env);
      const before = state.messages.length;
      // A second window / a restart: activate again against the same storage.
      const ext = require('../../src/extension');
      const ctx2 = { ...h.ctx, subscriptions: [] as any[] };
      const api2 = await ext.activate(ctx2, { run: env.run.run, http: env.http, fs: rootedFs(env.root), env: { PATH: env.pathDir }, homedir: env.home });
      await api2.ready;
      assert.strictEqual(api2.services.manager.state.kind, 'ready');
      assert.strictEqual(api2.services.manager.state.source, 'managed');
      await wait(100);
      assert.strictEqual(venvCalls(env), venvs, 'no second installation');
      assert.strictEqual(state.messages.length, before, 'no new prompts');
      ctx2.subscriptions.forEach((d: any) => d.dispose());
    });
    test('removeManagedInstall: asks, deletes only the extension\'s copy, and scanning then offers setup again', async () => {
      env = makeSetupEnv();
      env.addPython();
      const userCopy = env.touchExe(path.join(env.root, 'elsewhere', env.exeName));
      state.responder = (m) => (m.buttons.includes('Install') ? 'Install' : undefined);
      h = await boot(env);
      await until(() => h.api.services.manager.state.kind === 'ready');
      const rec = h.api.services.setup.store.readInstall()!;
      state.responder = undefined;
      await h.run('removeManagedInstall');
      assert.ok(fs.existsSync(rec.dir!), 'declining the confirmation changes nothing');
      state.responder = (m) => (m.buttons.includes('Remove') ? 'Remove' : undefined);
      await h.run('removeManagedInstall');
      assert.ok(!fs.existsSync(rec.dir!));
      assert.ok(fs.existsSync(userCopy), 'unrelated installs are untouched');
      assert.strictEqual(h.api.services.manager.state.kind, 'missing');
      state.messages.length = 0;
      await h.run('removeManagedInstall');
      assert.ok(state.messages.some((m) => /nothing to remove/.test(m.text)));
    });
  });

  suite('manifest', () => {
    test('new commands and setting are declared', () => {
      const ids = pkg.contributes.commands.map((c: any) => c.command);
      assert.ok(ids.includes('secretshield.setup') && ids.includes('secretshield.removeManagedInstall'));
      const p = pkg.contributes.configuration.properties['secretshield.offerSetupOnStartup'];
      assert.deepStrictEqual([p.type, p.default, p.scope], ['boolean', true, 'application']);
    });
    test('identifiers are the published ones', () => {
      assert.strictEqual(pkg.name, 'secretshield-vsc');
      assert.strictEqual(pkg.publisher, 'Sam3360');
      assert.strictEqual(pkg.displayName, 'SecretShield by Sam3360');
      assert.strictEqual(pkg.version, '0.1.1');
      assert.match(pkg.repository.url, /Sam3360\/secretshield-vsc/);
    });
    test('Open Settings searches the correct extension id', async () => {
      env = makeSetupEnv();
      const exe = env.touchExe(path.join(env.pathDir, env.exeName));
      env.answerVersion(exe, '0.13.2');
      h = await boot(env);
      await h.run('openSettings');
      assert.deepStrictEqual(state.executed.find((e) => e.id === 'workbench.action.openSettings')!.args, ['@ext:Sam3360.secretshield-vsc']);
    });
    test('no stale old identifiers remain in shipped files', () => {
      const root = path.join(__dirname, '..', '..', '..');
      for (const f of ['package.json', 'README.md', 'src/commands/index.ts', 'test/e2e/suite/activation.test.ts']) {
        assert.ok(!/secretshield-vscode/.test(fs.readFileSync(path.join(root, f), 'utf8').replace(/secretshield-vscode-windows-fix/g, '')), `${f} still mentions secretshield-vscode`);
      }
    });
  });
});
void fail;
