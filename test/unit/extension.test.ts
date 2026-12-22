/* eslint-disable @typescript-eslint/no-explicit-any */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { FAKE, Harness, makeHarness } from '../helpers/harness';
import { collection, DiagnosticSeverity, EndOfLine, state, Uri } from '../helpers/vscodeMock';
import { shadowDirs } from '../helpers/fakeCli';

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8'));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error('timed out waiting for condition');
    }
    await wait(20);
  }
}
const allText = () => JSON.stringify([state.messages, state.clipboard, state.executed.map((e) => e.args)]);

suite('Extension: activation and commands', () => {
  let h: Harness;
  teardown(async () => h?.dispose());

  test('activates, locates the CLI and registers every contributed command', async () => {
    h = await makeHarness();
    assert.strictEqual(h.api.services.manager.state.kind, 'ready');
    const declared: string[] = pkg.contributes.commands.map((c: any) => c.command);
    for (const id of declared) {
      assert.ok(state.commands.has(id), `${id} is contributed but not registered`);
    }
    for (const id of state.commands.keys()) {
      assert.ok(declared.includes(id), `${id} is registered but not contributed`);
    }
  });
  test('all spec-required commands that the CLI supports exist; redact is deliberately absent', async () => {
    h = await makeHarness();
    for (const c of ['scanWorkspace', 'scanCurrentFile', 'rescan', 'showResults', 'showOutput', 'checkInstallation', 'openSettings', 'createBaseline', 'exportSarif']) {
      assert.ok(state.commands.has(`secretshield.${c}`), c);
    }
    assert.ok(!state.commands.has('secretshield.redact'), 'SecretShield has no source-redaction feature, so no redact command may exist');
  });
  test('every command and view referenced by menus is declared', async () => {
    const cmds = new Set(pkg.contributes.commands.map((c: any) => c.command));
    for (const list of Object.values<any[]>(pkg.contributes.menus)) {
      for (const m of list) {
        assert.ok(cmds.has(m.command), m.command);
      }
    }
    const viewIds = new Set(pkg.contributes.views.secretshield.map((v: any) => v.id));
    for (const v of ['actions', 'results', 'summary', 'status']) {
      assert.ok(viewIds.has(`secretshield.${v}`));
    }
  });
  test('activation does not block on the CLI and warns when the setting is invalid', async () => {
    h = await makeHarness({ settings: { 'secretshield.executablePath': '/no/such/secretshield' } });
    await until(() => state.messages.some((m) => m.level === 'warn' && /executablePath/.test(m.text)));
    assert.strictEqual(h.api.services.manager.state.kind, 'invalid-setting');
  });
  test('missing CLI: scanning shows installation help with install actions', async () => {
    h = await makeHarness({ settings: { 'secretshield.executablePath': '/no/such/secretshield' } });
    h.click('Copy pip Command');
    await h.run('scanWorkspace');
    const m = state.messages.filter((x) => x.level === 'error').pop()!;
    assert.ok(m.buttons.includes('Select Executable…') && m.buttons.includes('Open Settings'));
    assert.strictEqual(h.fake.scanCalls().length, 0);
  });
  test('checkInstallation reports version and location', async () => {
    h = await makeHarness();
    await h.run('checkInstallation');
    assert.ok(state.messages.some((m) => /SecretShield 0\.13\.2 is installed/.test(m.text)));
  });
  test('installation helpers: guide link and pip command', async () => {
    h = await makeHarness();
    await h.run('installGuide');
    assert.deepStrictEqual(state.external, ['https://github.com/Sam3360/secretshield#install']);
    await h.run('copyInstallCommand');
    assert.strictEqual(state.clipboard, 'pip install secretshield');
  });
  test('selectExecutable verifies the program before saving the setting', async () => {
    h = await makeHarness({ settings: { 'secretshield.executablePath': '' } });
    // Any existing program that is not SecretShield: Node itself (an .exe on Windows, executable on POSIX).
    state.openDialogResult = [Uri.file(process.execPath)];
    await h.run('selectExecutable');
    assert.strictEqual(state.settings['secretshield.executablePath'], '');
    assert.ok(state.messages.some((m) => m.level === 'error' && /cannot be used/.test(m.text)));
    state.openDialogResult = [Uri.file(h.fake.exe)];
    await h.run('selectExecutable');
    assert.strictEqual(state.settings['secretshield.executablePath'], h.fake.exe);
  });
  test('untrusted workspaces never run the scanner', async () => {
    h = await makeHarness({ files: { 'a.py': `x = "${FAKE}"\n` } });
    state.trusted = false;
    h.click('Manage Workspace Trust');
    await h.run('scanWorkspace');
    assert.strictEqual(h.fake.scanCalls().length, 0);
    assert.ok(state.executed.some((e) => e.id === 'workbench.trust.manage'));
  });
  test('the executable path setting is machine-scoped, so a repository cannot choose the program', () => {
    assert.strictEqual(pkg.contributes.configuration.properties['secretshield.executablePath'].scope, 'machine');
    assert.strictEqual(pkg.capabilities.untrustedWorkspaces.supported, 'limited');
  });
});

suite('Extension: workspace scanning and diagnostics', () => {
  let h: Harness;
  teardown(async () => h?.dispose());
  const files = { 'src/a.py': `import os\nkey = "${FAKE}"\n`, 'src/b.py': 'clean = 1\n', 'node_modules/x.js': `"${FAKE}"` };

  test('findings become diagnostics with exact ranges, rule code, severity and no secret value', async () => {
    h = await makeHarness({ files });
    await h.run('scanWorkspace');
    const d = collection().get(path.join(h.ws, 'src/a.py'))!;
    assert.strictEqual(d.length, 1);
    assert.deepStrictEqual([d[0].range.start.line, d[0].range.start.character, d[0].range.end.line, d[0].range.end.character], [1, 7, 1, 7 + FAKE.length]);
    assert.strictEqual(d[0].source, 'SecretShield');
    assert.strictEqual(d[0].code.value, 'secretshield.fake_token');
    assert.strictEqual(d[0].severity, DiagnosticSeverity.Error);
    assert.match(d[0].message, /Potential secret detected/);
    assert.match(d[0].message, /A fake token is present/, 'explains why it was flagged');
    assert.ok(!JSON.stringify(d).includes(FAKE));
    assert.ok(!allText().includes(FAKE));
  });
  test('severity comes from SecretShield output, never invented', async () => {
    h = await makeHarness({ files });
    h.fake.scenario({ level: 'warning' });
    await h.run('scanWorkspace');
    assert.strictEqual(collection().get(path.join(h.ws, 'src/a.py'))![0].severity, DiagnosticSeverity.Warning);
  });
  test('runs in the workspace folder so project config, ignore rules and baseline apply', async () => {
    h = await makeHarness({ files });
    await h.run('scanWorkspace');
    const call = h.fake.scanCalls()[0];
    assert.strictEqual(call.cwd, h.ws);
    assert.deepStrictEqual(call.args, ['scan', '--format', 'sarif', '--', '.']);
    assert.ok(!collection().get(path.join(h.ws, 'node_modules/x.js')), 'skipped by SecretShield, not by the extension');
  });
  test('secretshield.excludePatterns are passed as --exclude', async () => {
    h = await makeHarness({ files, settings: { 'secretshield.excludePatterns': ['**/*.min.js', '', 5, '-x'] } });
    await h.run('scanWorkspace');
    assert.deepStrictEqual(h.fake.scanCalls()[0].args.filter((a) => a.startsWith('--exclude')), ['--exclude=**/*.min.js', '--exclude=-x']);
  });
  test('summary notification, scanning context and idle status afterwards', async () => {
    h = await makeHarness({ files });
    h.click('Show Results');
    await h.run('scanWorkspace');
    assert.ok(state.messages.some((m) => /1 potential secret in 1 file \(2 files scanned\)/.test(m.text)));
    assert.strictEqual(state.contexts['secretshield.scanning'], false);
    assert.strictEqual(h.api.services.store.status.kind, 'idle');
    assert.ok(state.executed.some((e) => e.id === 'secretshield.results.focus'));
    assert.strictEqual(h.api.services.store.summary.filesScanned, 2);
  });
  test('showNotifications=false suppresses summaries but not errors', async () => {
    h = await makeHarness({ files, settings: { 'secretshield.showNotifications': false } });
    await h.run('scanWorkspace');
    assert.ok(!state.messages.some((m) => m.level === 'info'));
    h.fake.scenario({ stdout: 'oops', exitCode: 0 });
    await h.run('scanWorkspace');
    assert.ok(state.messages.some((m) => m.level === 'error'));
  });
  test('rescanning clears stale diagnostics once the secret is gone', async () => {
    h = await makeHarness({ files });
    await h.run('scanWorkspace');
    assert.ok(collection().get(path.join(h.ws, 'src/a.py')));
    h.write('src/a.py', 'key = os.environ["KEY"]\n');
    await h.run('rescan');
    assert.ok(!collection().get(path.join(h.ws, 'src/a.py')));
    assert.strictEqual(h.api.services.store.totalFindings, 0);
  });
  test('clearResults removes diagnostics and results', async () => {
    h = await makeHarness({ files });
    await h.run('scanWorkspace');
    await h.run('clearResults');
    assert.strictEqual(collection().map.size, 0);
  });
  test('enableDiagnostics=false hides underlines but keeps results in the sidebar store', async () => {
    h = await makeHarness({ files, settings: { 'secretshield.enableDiagnostics': false } });
    await h.run('scanWorkspace');
    assert.strictEqual(collection().map.size, 0);
    assert.strictEqual(h.api.services.store.totalFindings, 1);
  });
  test('workspace scan warns that unsaved editors are not included', async () => {
    h = await makeHarness({ files });
    h.open('src/b.py', 'x = 1\n', { dirty: true });
    await h.run('scanWorkspace');
    assert.ok(h.api.services.store.summary.warnings.some((w: string) => /unsaved changes/.test(w)));
  });
  test('multi-root: every folder is scanned from its own directory', async () => {
    const other = await makeHarness({ files: { 'z.py': `k = "${FAKE}"\n` } });
    h = await makeHarness({ files, extraFolders: [other.ws] });
    await h.run('scanWorkspace');
    const cwds = h.fake.scanCalls().map((c) => c.cwd).sort();
    assert.deepStrictEqual(cwds, [h.ws, other.ws].sort());
    assert.strictEqual(h.api.services.store.totalFindings, 2);
    await other.dispose();
  });
  test('scanning a sub-folder scans only that path and keeps other results', async () => {
    h = await makeHarness({ files: { ...files, 'lib/c.py': `k = "${FAKE}"\n` } });
    await h.run('scanWorkspace');
    h.write('lib/c.py', 'k = 1\n');
    await h.run('scanPath', Uri.file(path.join(h.ws, 'lib')));
    assert.strictEqual(h.fake.scanCalls().pop()!.args.pop(), 'lib');
    assert.deepStrictEqual(h.api.services.store.all().map((f: any) => path.basename(f.fsPath)), ['a.py']);
  });
});

suite('Extension: current-file scanning', () => {
  let h: Harness;
  teardown(async () => h?.dispose());

  test('an unsaved buffer is scanned as it is in the editor, not as it is on disk', async () => {
    h = await makeHarness({ files: { 'a.py': 'clean = 1\n' } });
    h.open('a.py', `key = "${FAKE}"\n`, { dirty: true });
    await h.run('scanCurrentFile');
    const d = collection().get(path.join(h.ws, 'a.py'))!;
    assert.strictEqual(d.length, 1);
    assert.ok(state.messages.some((m) => /potential secret in a\.py/.test(m.text)));
    assert.strictEqual(h.fake.scanCalls()[0].files['a.py'], `key = "${FAKE}"\n`);
    assert.strictEqual(fs.readFileSync(path.join(h.ws, 'a.py'), 'utf8'), 'clean = 1\n', 'the file on disk is untouched');
  });
  test('a saved secret that was removed in the buffer yields no finding', async () => {
    h = await makeHarness({ files: { 'a.py': `key = "${FAKE}"\n` } });
    h.open('a.py', 'key = 1\n', { dirty: true });
    await h.run('scanCurrentFile');
    assert.strictEqual(collection().map.size, 0);
    assert.ok(state.messages.some((m) => /no potential secrets in a\.py \(including unsaved changes\)/.test(m.text)));
  });
  test('only the scanned file is replaced; other files keep their findings', async () => {
    h = await makeHarness({ files: { 'a.py': `k = "${FAKE}"\n`, 'b.py': `k = "${FAKE}"\n` } });
    await h.run('scanWorkspace');
    h.open('a.py', 'k = 1\n', { dirty: true });
    await h.run('scanCurrentFile');
    assert.deepStrictEqual(h.api.services.store.all().map((f: any) => path.basename(f.fsPath)), ['b.py']);
  });
  test('files SecretShield does not scan are reported as not scanned, never as clean', async () => {
    h = await makeHarness({ files: { 'pic.png': 'x' } });
    h.open('pic.png', 'x', { languageId: 'plaintext' });
    await h.run('scanCurrentFile');
    assert.ok(state.messages.some((m) => /skipped this file/.test(m.text)));
    assert.ok(!state.messages.some((m) => /no potential secrets/.test(m.text)));
  });
  test('non-file editors (untitled, output, git) are refused politely', async () => {
    h = await makeHarness();
    const d = h.open('x.py', 'x', {});
    d.uri = new Uri('untitled', 'Untitled-1');
    await h.run('scanCurrentFile');
    assert.strictEqual(h.fake.scanCalls().length, 0);
    assert.ok(state.messages.some((m) => /saved on disk/.test(m.text)));
  });
  test('no active editor', async () => {
    h = await makeHarness();
    state.activeDoc = undefined;
    await h.run('scanCurrentFile');
    assert.ok(state.messages.some((m) => /open a file/.test(m.text)));
  });
  test('temporary directories never outlive the scan', async () => {
    h = await makeHarness({ files: { 'a.py': 'x\n' } });
    const before = shadowDirs().length;
    h.open('a.py', `k = "${FAKE}"\n`, { dirty: true });
    await h.run('scanCurrentFile');
    h.fake.scenario({ stdout: 'garbage', exitCode: 0 });
    await h.run('scanCurrentFile');
    assert.strictEqual(shadowDirs().length, before);
  });
  test('the buffer changing during a scan triggers a rescan instead of showing wrong positions', async () => {
    h = await makeHarness({ files: { 'a.py': 'x\n' } });
    const d = h.open('a.py', `k = "${FAKE}"\n`, { dirty: true });
    h.fake.scenario({ sleepMs: 300 });
    const p = h.run('scanCurrentFile');
    await wait(100);
    (d as any)._text = `# new line\nk = "${FAKE}"\n`;
    d.version++;
    h.fake.scenario({});
    await p;
    assert.strictEqual(collection().get(path.join(h.ws, 'a.py'))![0].range.start.line, 1);
    assert.strictEqual(h.fake.scanCalls().length, 2);
  });
  test('CRLF documents keep exact columns', async () => {
    h = await makeHarness({ files: { 'a.py': 'x\n' } });
    h.open('a.py', `a = 1\r\nk = "${FAKE}"\r\n`, { dirty: true, eol: EndOfLine.CRLF } as any);
    await h.run('scanCurrentFile');
    const r = collection().get(path.join(h.ws, 'a.py'))![0].range;
    assert.deepStrictEqual([r.start.line, r.start.character], [1, 5]);
  });
  test('edits after a scan move the diagnostics and drop touched ones', async () => {
    h = await makeHarness({ files: { 'a.py': `k = "${FAKE}"\n` } });
    const d = h.open('a.py');
    await h.run('scanCurrentFile');
    const fire = (change: any) => state.changeDocListeners.forEach((l) => l({ document: d, contentChanges: [change] }));
    fire({ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, text: '# header\n' });
    assert.strictEqual(collection().get(d.uri.fsPath)![0].range.start.line, 1);
    fire({ range: { start: { line: 1, character: 8 }, end: { line: 1, character: 9 } }, text: 'x' });
    assert.ok(!collection().get(d.uri.fsPath), 'edited secret: diagnostic removed until rescan');
  });
  test('scanOnSave scans the saved document (debounced) and is off by default', async () => {
    h = await makeHarness({ files: { 'a.py': `k = "${FAKE}"\n` } });
    const d = h.open('a.py');
    state.saveDocListeners.forEach((l) => l(d));
    await wait(600);
    assert.strictEqual(h.fake.scanCalls().length, 0);
    await h.dispose();
    h = await makeHarness({ files: { 'a.py': `k = "${FAKE}"\n` }, settings: { 'secretshield.scanOnSave': true } });
    const d2 = h.open('a.py');
    state.saveDocListeners.forEach((l) => l(d2));
    state.saveDocListeners.forEach((l) => l(d2));
    await until(() => collection().map.size === 1);
    assert.strictEqual(h.fake.scanCalls().length, 1, 'rapid saves are debounced into one scan');
    assert.ok(!state.messages.some((m) => m.level === 'info'), 'background scans are silent');
  });
});

suite('Extension: errors, cancellation and concurrency', () => {
  let h: Harness;
  teardown(async () => h?.dispose());
  const files = { 'a.py': `k = "${FAKE}"\n` };

  test('malformed CLI output: no diagnostics, a scanner error (not a finding) is recorded', async () => {
    h = await makeHarness({ files });
    h.fake.scenario({ stdout: 'Traceback (most recent call last):', exitCode: 0 });
    await h.run('scanWorkspace');
    assert.strictEqual(collection().map.size, 0);
    assert.strictEqual(h.api.services.store.issues.length, 1);
    assert.strictEqual(h.api.services.store.totalFindings, 0);
    assert.ok(state.messages.some((m) => m.level === 'error' && /could not understand/.test(m.text)));
  });
  test('a failed rescan keeps the previous findings visible instead of showing a false "clean"', async () => {
    h = await makeHarness({ files });
    await h.run('scanWorkspace');
    h.fake.scenario({ stdout: '', stderr: 'boom', exitCode: 2 });
    await h.run('scanWorkspace');
    assert.strictEqual(h.api.services.store.totalFindings, 1);
    assert.strictEqual(h.api.services.store.issues.length, 1);
  });
  test('scanner crash', async function () {
    if (process.platform === 'win32') {
      this.skip();
    }
    h = await makeHarness({ files });
    h.fake.scenario({ crashSignal: 'SIGSEGV' });
    await h.run('scanWorkspace');
    assert.ok(state.messages.some((m) => m.level === 'error' && /terminated unexpectedly/.test(m.text)));
    assert.strictEqual(state.contexts['secretshield.scanning'], false);
  });
  test('executable vanishing mid-session is handled and the installation state refreshed', async () => {
    h = await makeHarness({ files });
    fs.rmSync(h.fake.exe);
    await h.run('scanWorkspace');
    assert.ok(state.messages.some((m) => m.level === 'error'));
    assert.notStrictEqual(h.api.services.manager.state.kind, 'ready');
  });
  test('cancelling a workspace scan stops the process, applies nothing and shows no error', async () => {
    h = await makeHarness({ files });
    h.fake.scenario({ sleepMs: 30_000 });
    const p = h.run('scanWorkspace');
    await until(() => state.progressTokens.length === 1 && h.fake.calls().length === 1);
    state.progressTokens[0].cancel();
    await p;
    assert.strictEqual(h.api.services.store.totalFindings, 0);
    assert.strictEqual(h.api.services.store.issues.length, 0);
    assert.ok(!state.messages.some((m) => m.level === 'error'));
    assert.strictEqual(state.contexts['secretshield.scanning'], false);
  });
  test('the cancelScan command aborts running scans', async () => {
    h = await makeHarness({ files });
    h.fake.scenario({ sleepMs: 30_000 });
    const p = h.run('scanWorkspace');
    await until(() => h.fake.calls().length === 1);
    await h.run('cancelScan');
    await p;
    assert.strictEqual(h.api.services.coordinator.activeCount, 0);
  });
  test('a timeout is reported with the configured duration', async () => {
    h = await makeHarness({ files, settings: { 'secretshield.scanTimeoutSeconds': 10 } });
    h.api.services.getConfig().scanTimeoutMs = 300;
    h.fake.scenario({ sleepMs: 30_000 });
    await h.run('scanWorkspace');
    assert.ok(state.messages.some((m) => m.level === 'error' && /did not finish/.test(m.text)));
  });
  test('starting a second workspace scan cancels the first; only the newer result is applied', async () => {
    h = await makeHarness({ files });
    h.fake.scenario({ sleepMs: 30_000 });
    const first = h.run('scanWorkspace');
    await until(() => h.fake.calls().length === 1);
    h.fake.scenario({});
    await h.run('scanWorkspace');
    await first;
    assert.strictEqual(h.api.services.store.totalFindings, 1);
    assert.strictEqual(h.api.services.coordinator.activeCount, 0);
    assert.ok(!state.messages.some((m) => m.level === 'error'));
  });
  test('an older disk-based workspace result never overwrites a newer file-scan result', async () => {
    h = await makeHarness({ files });
    h.fake.scenario({ sleepMs: 600 });
    const ws = h.run('scanWorkspace');
    await until(() => h.fake.calls().length === 1);
    h.fake.scenario({});
    h.open('a.py', 'k = 1\n', { dirty: true });
    await h.run('scanCurrentFile');
    await ws;
    assert.strictEqual(h.api.services.store.totalFindings, 0, 'the buffer without the secret is newer than the disk scan');
  });
  test('concurrent file scans of different files run and both apply', async () => {
    h = await makeHarness({ files: { 'a.py': 'x\n', 'b.py': 'x\n' } });
    const a = h.open('a.py', `k = "${FAKE}"\n`, { dirty: true });
    const b = h.open('b.py', `k = "${FAKE}"\n`, { dirty: true });
    const { runFileScan } = require('../../src/commands/scanFlows');
    await Promise.all([runFileScan(h.api.services, a, false), runFileScan(h.api.services, b, false)]);
    assert.strictEqual(h.api.services.store.totalFindings, 2);
  });
  test('rescanning the same file twice quickly keeps one consistent result', async () => {
    h = await makeHarness({ files: { 'a.py': 'x\n' } });
    const a = h.open('a.py', `k = "${FAKE}"\n`, { dirty: true });
    const { runFileScan } = require('../../src/commands/scanFlows');
    h.fake.scenario({ sleepMs: 300 });
    const p1 = runFileScan(h.api.services, a, false);
    await wait(50);
    h.fake.scenario({});
    await runFileScan(h.api.services, a, false);
    await p1;
    assert.strictEqual(h.api.services.store.totalFindings, 1);
    assert.strictEqual(shadowDirs().filter((n) => fs.existsSync(path.join(require('os').tmpdir(), n, 'a.py'))).length, 0);
  });
});
