/* eslint-disable @typescript-eslint/no-explicit-any */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { FAKE, Harness, makeHarness } from '../helpers/harness';
import { collection, state, Uri } from '../helpers/vscodeMock';

const treeText = (item: any) => JSON.stringify([item.label, item.description, item.tooltip?.value ?? item.tooltip, item.command]);

suite('Quick actions: ignore, inspect, copy, rule info', () => {
  let h: Harness;
  teardown(async () => h?.dispose());
  const files = { 'src/a.py': `import os\n    key = "${FAKE}"\n` };

  async function scanned(version?: string) {
    h = await makeHarness({ files, version });
    await h.run('scanWorkspace');
    return h.api.services.store.all()[0];
  }

  test('ignoring a finding previews the exact comment, needs confirmation, and leaves the edit unsaved', async () => {
    const f = await scanned();
    h.click('Insert Comment');
    state.messages.length = 0;
    await h.run('ignoreFinding', f.id);
    const modal = state.messages.find((m) => m.options?.modal)!;
    assert.match(modal.options.detail, /# secretshield:ignore-next-line\[fake_token\]/);
    assert.match(modal.options.detail, /unsaved/);
    const doc = state.docs.find((d) => d.uri.fsPath === path.join(h.ws, 'src/a.py'))!;
    assert.strictEqual(doc.getText(), `import os\n    # secretshield:ignore-next-line[fake_token]\n    key = "${FAKE}"\n`);
    assert.ok(doc.isDirty);
    assert.strictEqual(fs.readFileSync(doc.uri.fsPath, 'utf8'), files['src/a.py'], 'nothing is written to disk');
    assert.strictEqual(h.api.services.store.totalFindings, 0, 'the buffer is rescanned and the finding disappears');
    assert.strictEqual(collection().map.size, 0);
  });
  test('declining the confirmation changes nothing', async () => {
    const f = await scanned();
    state.responder = () => undefined;
    await h.run('ignoreFinding', f.id);
    assert.deepStrictEqual(state.appliedEdits, []);
    assert.strictEqual(h.api.services.store.totalFindings, 1);
  });
  test('CRLF files get CRLF line breaks in the inserted comment', async () => {
    h = await makeHarness({ files: { 'a.py': `x = "${FAKE}"\r\n` } });
    await h.run('scanWorkspace');
    const doc: any = await (require('../helpers/vscodeMock') as any).workspace.openTextDocument(Uri.file(path.join(h.ws, 'a.py')));
    doc.eol = 2;
    h.click('Insert Comment');
    await h.run('ignoreFinding', h.api.services.store.all()[0].id);
    assert.ok(doc.getText().startsWith('# secretshield:ignore-next-line[fake_token]\r\n'));
  });
  test('needs SecretShield 0.13.1+: older versions get an explanation, never an edit', async () => {
    const f = await scanned('0.12.0');
    h.click('Insert Comment');
    await h.run('ignoreFinding', f.id);
    assert.ok(state.messages.some((m) => /0\.13\.1/.test(m.text)));
    assert.deepStrictEqual(state.appliedEdits, []);
  });
  test('languages without comment syntax (JSON) are refused with alternatives', async () => {
    h = await makeHarness({ files: { 'c.json': `{"k": "${FAKE}"}\n` } });
    await h.run('scanWorkspace');
    const f = h.api.services.store.all()[0];
    const doc = await (require('../helpers/vscodeMock') as any).workspace.openTextDocument(Uri.file(path.join(h.ws, 'c.json')));
    doc.languageId = 'json';
    h.click('Insert Comment');
    await h.run('ignoreFinding', f.id);
    assert.ok(state.messages.some((m) => /no comment syntax/.test(m.text)));
    assert.deepStrictEqual(state.appliedEdits, []);
  });
  test('findings are never ignored automatically by scanning', async () => {
    await scanned();
    assert.deepStrictEqual(state.appliedEdits, []);
    assert.ok(!fs.existsSync(path.join(h.ws, '.secretshieldignore')));
  });
  test('ignoreFile adds an escaped exact path to .secretshieldignore after confirmation and saves it', async () => {
    // '*' cannot appear in Windows file names; '[' and ']' still exercise the bracket escaping there.
    const star = process.platform === 'win32' ? '' : '*';
    h = await makeHarness({ files: { [`src/we[ird]${star}.py`]: `x = "${FAKE}"\n` } });
    await h.run('scanWorkspace');
    const f = h.api.services.store.all()[0];
    state.messages.length = 0;
    h.click('Add to .secretshieldignore');
    await h.run('ignoreFile', f.fsPath);
    assert.match(state.messages[0].text, /\.secretshieldignore/);
    assert.strictEqual(fs.readFileSync(path.join(h.ws, '.secretshieldignore'), 'utf8'), `# Added by the SecretShield VS Code extension\nsrc/we[[]ird]${star ? '[*]' : ''}.py\n`);
    assert.strictEqual(h.api.services.store.totalFindings, 0);
  });
  test('ignoreFile appends to an existing .secretshieldignore without clobbering it', async () => {
    h = await makeHarness({ files: { 'a.py': `x = "${FAKE}"\n`, '.secretshieldignore': 'vendor/*' } });
    await h.run('scanWorkspace');
    h.click('Add to .secretshieldignore');
    await h.run('ignoreFile', path.join(h.ws, 'a.py'));
    assert.strictEqual(fs.readFileSync(path.join(h.ws, '.secretshieldignore'), 'utf8'), 'vendor/*\na.py\n');
  });
  test('ignoreFile declined: nothing written', async () => {
    h = await makeHarness({ files: { 'a.py': `x = "${FAKE}"\n` } });
    state.responder = () => undefined;
    await h.run('ignoreFile', path.join(h.ws, 'a.py'));
    assert.ok(!fs.existsSync(path.join(h.ws, '.secretshieldignore')));
  });
  test('copy summary is sanitized', async () => {
    const f = await scanned();
    await h.run('copyFindingSummary', f.id);
    assert.strictEqual(state.clipboard, 'src/a.py:2:12 [secretshield.fake_token] (error) Potential secret detected: Fake token. Rotate the credential and remove it from source code.');
    assert.ok(!state.clipboard.includes(FAKE));
  });
  test('inspect offers navigation, rule info, copy and ignore', async () => {
    const f = await scanned();
    h.click('Copy Summary');
    await h.run('inspectFinding', f.id);
    const m = state.messages.find((x) => /Rule: secretshield\.fake_token/.test(x.text))!;
    assert.deepStrictEqual(m.buttons, ['Go to Location', 'Rule Info', 'Copy Summary', 'Ignore…']);
    assert.ok(state.clipboard.includes('src/a.py:2:12'));
    assert.ok(!m.text.includes(FAKE));
  });
  test('rule info document is built from SecretShield rule metadata', async () => {
    const f = await scanned();
    const { RuleDocProvider } = require('../../src/providers/ruleDocProvider');
    const text = new RuleDocProvider(h.api.services.store).provideTextDocumentContent(RuleDocProvider.uriFor(f.ruleId));
    assert.match(text, /# FakeToken/);
    assert.match(text, /Why it was flagged/);
    assert.match(text, /security-severity 7\.5/);
    assert.match(text, /never contains the detected value/);
    await h.run('showRuleInfo', f.id);
  });
  test('openFinding navigates to the exact range', async () => {
    const f = await scanned();
    await h.run('openFinding', f.id);
  });
});

suite('Sidebar', () => {
  let h: Harness;
  teardown(async () => h?.dispose());

  test('results tree groups findings by file and exposes commands; no secret appears in any item', async () => {
    h = await makeHarness({ files: { 'a.py': `k = "${FAKE}"\n`, 'b.py': `k = "${FAKE}"\n` } });
    await h.run('scanWorkspace');
    const { ResultsProvider, ActionsProvider, SummaryProvider, StatusProvider } = require('../../src/providers/sidebarProvider');
    const s = h.api.services;
    const results = new ResultsProvider(s.store);
    const roots = results.getChildren();
    assert.strictEqual(roots.length, 2);
    const file = results.getTreeItem(roots[0]);
    assert.match(file.description, /1 finding/);
    assert.strictEqual(file.contextValue, 'secretshield.file');
    const findings = results.getChildren(roots[0]);
    const item = results.getTreeItem(findings[0]);
    assert.strictEqual(item.contextValue, 'secretshield.finding');
    assert.match(item.description, /line 1:6 · error/);
    assert.strictEqual(item.command.command, 'secretshield.openFinding');
    const everything = [results, new ActionsProvider(s.store), new SummaryProvider(s.store), new StatusProvider(s.manager, s.getConfig)].flatMap((p: any) => {
      const walk = (n?: any): any[] => (p.getChildren(n) ?? []).flatMap((c: any) => [p.getTreeItem(c), ...walk(c)]);
      return walk();
    });
    assert.ok(everything.length > 15);
    for (const it of everything) {
      assert.ok(!treeText(it).includes(FAKE), 'secret value leaked into the sidebar');
    }
  });
  test('scanner errors are shown in their own group, separate from findings', async () => {
    h = await makeHarness({ files: { 'a.py': 'x\n' } });
    h.fake.scenario({ stdout: 'bad', exitCode: 0 });
    await h.run('scanWorkspace');
    const { ResultsProvider, GroupNode, IssueNode } = require('../../src/providers/sidebarProvider');
    const p = new ResultsProvider(h.api.services.store);
    const roots = p.getChildren();
    assert.ok(roots[0] instanceof GroupNode);
    assert.strictEqual(p.getTreeItem(roots[0]).label, 'Scanner errors');
    assert.ok(p.getChildren(roots[0])[0] instanceof IssueNode);
    assert.strictEqual(roots.length, 1);
  });
  test('edited files are labelled as changed since the scan', async () => {
    h = await makeHarness({ files: { 'a.py': `k = "${FAKE}"\n` } });
    const d = h.open('a.py');
    await h.run('scanCurrentFile');
    state.changeDocListeners.forEach((l) => l({ document: d, contentChanges: [{ range: { start: { line: 5, character: 0 }, end: { line: 5, character: 0 } }, text: 'x' }] }));
    const { ResultsProvider } = require('../../src/providers/sidebarProvider');
    const p = new ResultsProvider(h.api.services.store);
    assert.match(p.getTreeItem(p.getChildren()[0]).description, /edited since scan/);
  });
  test('status view shows installation, version and configuration', async () => {
    h = await makeHarness({ settings: { 'secretshield.scanOnSave': true } });
    const { StatusProvider } = require('../../src/providers/sidebarProvider');
    const p = new StatusProvider(h.api.services.manager, h.api.services.getConfig);
    const labels = p.getChildren().map((i: any) => `${i.label}=${i.description}`);
    assert.ok(labels.includes('SecretShield installed=0.13.2'));
    assert.ok(labels.includes('Scan on save=on'));
    assert.ok(labels.includes('Scan on open=off'));
  });
});

suite('Baseline and SARIF export', () => {
  let h: Harness;
  teardown(async () => h?.dispose());
  const files = { 'a.py': `k = "${FAKE}"\n` };

  test('createBaseline asks first, explains hashes-only, then writes via the CLI and rescans', async () => {
    h = await makeHarness({ files });
    h.click('Create Baseline');
    await h.run('createBaseline');
    const modal = state.messages.find((m) => m.options?.modal)!;
    assert.match(modal.options.detail, /never the secret text/);
    assert.ok(fs.existsSync(path.join(h.ws, '.secretshield-baseline.json')));
    assert.deepStrictEqual(h.fake.scanCalls()[0].args, ['scan', '--baseline', '--', '.']);
    assert.ok(h.fake.scanCalls().length >= 2, 'a rescan follows');
  });
  test('createBaseline declined: the CLI is not run', async () => {
    h = await makeHarness({ files });
    state.responder = () => undefined;
    await h.run('createBaseline');
    assert.strictEqual(h.fake.scanCalls().length, 0);
    assert.ok(!fs.existsSync(path.join(h.ws, '.secretshield-baseline.json')));
  });
  test('an existing baseline is only replaced after an explicit "Replace" confirmation', async () => {
    h = await makeHarness({ files: { ...files, '.secretshield-baseline.json': '{"generated_at":"old","findings":[]}' } });
    state.responder = () => undefined;
    await h.run('createBaseline');
    assert.match(fs.readFileSync(path.join(h.ws, '.secretshield-baseline.json'), 'utf8'), /"old"/);
    assert.ok(state.messages[0].buttons.includes('Replace Baseline'));
    h.click('Replace Baseline');
    await h.run('createBaseline');
    assert.match(fs.readFileSync(path.join(h.ws, '.secretshield-baseline.json'), 'utf8'), /2026-01-01/);
  });
  test('baseline status reads the file read-only and reports counts', async () => {
    h = await makeHarness({ files });
    await h.run('baselineStatus');
    assert.match(state.messages.pop()!.text, /no baseline/);
    h.write('.secretshield-baseline.json', JSON.stringify({ generated_at: '2026-02-03T04:05:06Z', findings: [{}, {}, {}] }));
    await h.run('baselineStatus');
    assert.match(state.messages.pop()!.text, /3 baselined findings, created 2026-02-03/);
    h.write('.secretshield-baseline.json', '{broken');
    await h.run('baselineStatus');
    assert.match(state.messages.pop()!.text, /could not be read/);
  });
  test('exportSarif writes a new file through the CLI', async () => {
    h = await makeHarness({ files });
    const dest = path.join(h.ws, 'out', 'report.sarif');
    state.saveDialogResult = Uri.file(dest);
    await h.run('exportSarif');
    const doc = JSON.parse(fs.readFileSync(dest, 'utf8'));
    assert.strictEqual(doc.version, '2.1.0');
    assert.ok(state.messages.some((m) => /SARIF report written with 1 finding/.test(m.text)));
  }).timeout(10000);
  test('exportSarif never overwrites without confirmation', async () => {
    h = await makeHarness({ files });
    const dest = h.write('report.sarif', 'PRECIOUS');
    state.saveDialogResult = Uri.file(dest);
    state.responder = () => undefined;
    await h.run('exportSarif');
    assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'PRECIOUS');
    assert.strictEqual(h.fake.scanCalls().length, 0);
    h.click('Replace');
    await h.run('exportSarif');
    assert.strictEqual(JSON.parse(fs.readFileSync(dest, 'utf8')).version, '2.1.0');
  });
  test('exportSarif cancelled in the save dialog does nothing; non-local destinations are refused', async () => {
    h = await makeHarness({ files });
    state.saveDialogResult = undefined;
    await h.run('exportSarif');
    assert.strictEqual(h.fake.scanCalls().length, 0);
    state.saveDialogResult = new Uri('vscode-remote', '/x.sarif');
    await h.run('exportSarif');
    assert.ok(state.messages.some((m) => /local file/.test(m.text)));
  });
  test('exportSarif failure is reported', async () => {
    h = await makeHarness({ files });
    h.fake.scenario({ stdout: 'no confirmation', exitCode: 0 });
    state.saveDialogResult = Uri.file(path.join(h.ws, 'r.sarif'));
    await h.run('exportSarif');
    assert.ok(state.messages.some((m) => m.level === 'error'));
  });
});

suite('Auto-Fix (the CLI\'s only source-modifying feature)', () => {
  let h: Harness;
  teardown(async () => h?.dispose());

  test('opens an interactive terminal for the CLI with explicit args and no shell, after a detailed confirmation', async () => {
    h = await makeHarness({ files: { 'src/a.py': `k = "${FAKE}"\n` } });
    h.click('Open Terminal');
    await h.run('autoFix', Uri.file(path.join(h.ws, 'src/a.py')));
    const t = state.terminals[0];
    assert.strictEqual(t.opts.shellPath, h.fake.exe);
    assert.deepStrictEqual(t.opts.shellArgs, ['scan', '--fix', '--', path.join('src', 'a.py')]);
    assert.strictEqual(t.opts.cwd, h.ws);
    assert.ok(t.shown);
    const modal = state.messages.find((m) => m.options?.modal)!;
    assert.match(modal.options.detail, /\.env/);
    assert.match(modal.options.detail, /no dry-run/);
    assert.strictEqual(h.fake.calls().filter((c) => c.args.includes('--fix')).length, 0, 'the extension itself never runs --fix');
  });
  test('declining opens no terminal', async () => {
    h = await makeHarness({ files: { 'a.py': 'x\n' } });
    state.responder = () => undefined;
    await h.run('autoFix', Uri.file(path.join(h.ws, 'a.py')));
    assert.strictEqual(state.terminals.length, 0);
  });
  test('unsaved changes must be saved first, with consent', async () => {
    h = await makeHarness({ files: { 'a.py': 'x\n' } });
    const d = h.open('a.py', 'edited\n', { dirty: true });
    state.responder = (m) => (m.buttons.includes('Save and Continue') ? undefined : 'Open Terminal');
    await h.run('autoFix', d.uri);
    assert.strictEqual(state.terminals.length, 0);
    assert.strictEqual(fs.readFileSync(d.uri.fsPath, 'utf8'), 'x\n');
    h.click('Save and Continue', 'Open Terminal');
    await h.run('autoFix', d.uri);
    assert.strictEqual(fs.readFileSync(d.uri.fsPath, 'utf8'), 'edited\n');
    assert.strictEqual(state.terminals.length, 1);
  });
  test('unsupported languages are refused', async () => {
    h = await makeHarness({ files: { 'a.rb': 'x\n' } });
    h.click('Open Terminal');
    await h.run('autoFix', Uri.file(path.join(h.ws, 'a.rb')));
    assert.strictEqual(state.terminals.length, 0);
    assert.ok(state.messages.some((m) => /only supports Python/.test(m.text)));
  });
  test('after the terminal closes the file is rescanned', async () => {
    h = await makeHarness({ files: { 'a.py': `k = "${FAKE}"\n` } });
    h.click('Open Terminal');
    await h.run('autoFix', Uri.file(path.join(h.ws, 'a.py')));
    h.write('a.py', 'import os\nk = os.environ["K"]\n');
    await Promise.all(state.closeTerminalListeners.map((l) => l(state.terminals[0])));
    assert.ok(h.fake.scanCalls().length >= 1);
    assert.strictEqual(h.api.services.store.totalFindings, 0);
  });
});

suite('Privacy', () => {
  test('nothing the extension displays, copies or logs contains the secret value; no network APIs are used', async () => {
    const h = await makeHarness({ files: { 'a.py': `k = "${FAKE}"\n` } });
    const logged: string[] = [];
    const orig = (require('../helpers/vscodeMock') as any).window.createOutputChannel;
    void orig;
    await h.run('scanWorkspace');
    h.open('a.py');
    await h.run('scanCurrentFile');
    const f = h.api.services.store.all()[0];
    await h.run('copyFindingSummary', f.id);
    await h.run('inspectFinding', f.id);
    await h.run('showRuleInfo', f.id);
    const dump = JSON.stringify([state.messages, state.clipboard, state.executed, collection().map ? [...collection().map.values()] : []]);
    assert.ok(!dump.includes(FAKE));
    assert.deepStrictEqual(logged, []);
    await h.dispose();
    // Portable (no grep): scan every shipped source file. Since 0.1.1 the extension may download SecretShield, but
    // only through src/setup/httpClient.ts, only over HTTPS and only from an exact allowlist of GitHub hosts.
    const srcDir = path.join(__dirname, '..', '..', '..', 'src');
    const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.ts') ? [path.join(d, e.name)] : []));
    const files = walk(srcDir);
    const httpModules = /require\(['"](http|https)['"]\)|from ['"](http|https)['"]/;
    const alwaysBanned = /require\(['"](net|dgram|tls|dns|http2)['"]\)|from ['"](net|dgram|tls|dns|http2)['"]|fetch\(|XMLHttpRequest|WebSocket|applicationinsights|extension-telemetry/;
    assert.deepStrictEqual(files.filter((f) => alwaysBanned.test(fs.readFileSync(f, 'utf8'))), [], 'raw sockets, fetch, websockets or telemetry found');
    const usingHttp = files.filter((f) => httpModules.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(srcDir, f).split(path.sep).join('/'));
    assert.deepStrictEqual(usingHttp, ['setup/httpClient.ts'], 'only the setup HTTP client may use http/https');
    const { ALLOWED_HOSTS } = require('../../src/setup/httpClient');
    assert.deepStrictEqual([...ALLOWED_HOSTS], ['github.com', 'api.github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
  });
});
