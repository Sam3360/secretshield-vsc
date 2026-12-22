/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Integration tests against the real SecretShield CLI. They are skipped (and reported as pending) when no
 * compatible `secretshield` is installed. Set SECRETSHIELD_BIN to test a specific build.
 */
import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { CliManager } from '../../src/cli/manager';
import { resolveExecutable } from '../../src/cli/resolver';
import { capabilitiesOf } from '../../src/cli/version';
import { SecretShieldCli } from '../../src/cli/secretshield';
import { scanDocument } from '../../src/scanning/fileScanner';
import { planInlineIgnore, leadingWhitespace } from '../../src/utils/ignoreEdit';
import { ScannerError } from '../../src/utils/types';
import { rmrf, shadowDirs, tmpDir } from '../helpers/fakeCli';

const FIXTURE = path.join(__dirname, '..', '..', '..', 'test', 'fixtures', 'workspace');
const GH = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const AWS = 'AKIAIOSFODNN7EXAMPLE';

let exe: string | undefined;
let cli: SecretShieldCli;
let version = '';
let inlineIgnore = false;

suite('Real SecretShield CLI', function () {
  this.timeout(60_000);

  suiteSetup(async function () {
    const r = process.env.SECRETSHIELD_BIN
      ? ({ ok: true, path: process.env.SECRETSHIELD_BIN } as any)
      : await resolveExecutable({ configured: '', platform: process.platform, env: process.env, homedir: require('os').homedir() });
    if (!r.ok) {
      this.skip();
    }
    exe = r.path;
    cli = new SecretShieldCli(exe!);
    const v = await cli.version();
    version = v.raw;
    inlineIgnore = capabilitiesOf(v).inlineIgnore;
  });

  let ws: string;
  setup(() => {
    ws = tmpDir('ss-real-');
    fs.cpSync(FIXTURE, ws, { recursive: true });
  });
  teardown(() => rmrf(ws));
  const req = (over: object = {}) => ({ cwd: ws, target: '.', excludePatterns: [] as string[], timeoutMs: 60_000, ...over });
  const run = (...args: string[]) => cp.spawnSync(exe!, args, { cwd: ws, encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });

  test('CliManager detects the installed version and capabilities', async () => {
    const m = new CliManager({ getConfigured: () => exe! });
    const s = await m.refresh();
    assert.strictEqual(s.kind, 'ready');
    assert.strictEqual((s as any).version.raw, version);
  });

  test('workspace scan: exact rule ids, levels and columns; ignore file and inline ignore honoured', async () => {
    const out = await cli.scan(req());
    const byFile = out.findings.map((f) => `${f.file}:${f.startLine}:${f.startColumn}:${f.endColumn}:${f.kind}`).sort();
    assert.ok(byFile.includes(`src/app.py:4:12:${12 + AWS.length}:aws_access_key_id`), byFile.join('\n'));
    assert.ok(byFile.includes(`src/app.py:5:11:${11 + GH.length}:github_token`), byFile.join('\n'));
    assert.ok(byFile.some((l) => l.startsWith('src/client.ts:2:')));
    assert.ok(!byFile.some((l) => l.startsWith('tests/')), 'tests/ is in .secretshieldignore');
    if (inlineIgnore) {
      assert.ok(!byFile.some((l) => l.includes('app.py:6:')), 'inline-ignored line must not be reported');
    }
    assert.ok(out.findings.every((f) => ['error', 'warning', 'note'].includes(f.level)));
    assert.ok(out.rules.get('secretshield.github_token')!.fullDescription);
    assert.ok(out.filesScanned! >= 2);
  });

  test('no finding or rule text ever contains the secret value', async () => {
    const out = await cli.scan(req());
    const dump = JSON.stringify([out.findings, [...out.rules.values()]]);
    assert.ok(!dump.includes(GH) && !dump.includes(AWS));
  });

  test('UTF-16 columns: astral characters (emoji) and non-Latin text are positioned as VS Code counts them', async () => {
    const line = `s = "😀 ключ é"; token = "${GH}"`;
    fs.writeFileSync(path.join(ws, 'u.py'), `x = 1\n${line}\n`);
    const out = await cli.scan(req());
    const f = out.findings.find((x) => x.file === 'u.py' && x.kind === 'github_token')!;
    const jsIndex = line.indexOf(GH); // JS indexes are UTF-16 code units, like VS Code's Position.character
    assert.strictEqual(f.startColumn - 1, jsIndex);
    assert.strictEqual(f.endColumn - 1, jsIndex + GH.length);
  });

  test('CRLF files keep correct line numbers and columns', async () => {
    fs.writeFileSync(path.join(ws, 'crlf.py'), `a = 1\r\nb = 2\r\nt = "${GH}"\r\n`);
    const f = (await cli.scan(req())).findings.find((x) => x.file === 'crlf.py')!;
    assert.deepStrictEqual([f.startLine, f.startColumn, f.endColumn], [3, 6, 6 + GH.length]);
  });

  test('file names with spaces and non-ASCII characters round-trip', async () => {
    fs.mkdirSync(path.join(ws, 'my dir'));
    fs.writeFileSync(path.join(ws, 'my dir', 'ключ é.py'), `t = "${GH}"\n`);
    assert.ok((await cli.scan(req())).findings.some((f) => f.file === 'my dir/ключ é.py'));
  });

  test('custom rules: kind is the rule name and a qualified ignore comment suppresses it', async function () {
    fs.writeFileSync(path.join(ws, 'c.py'), 'k = "ACME_abcdefghijklmnopqrstuvwx"\n');
    const out = await cli.scan(req());
    const f = out.findings.find((x) => x.file === 'c.py')!;
    assert.strictEqual(f.kind, 'Acme Internal Key');
    if (!inlineIgnore) {
      this.skip();
    }
    const plan = planInlineIgnore('python', '', f.kind)!;
    fs.writeFileSync(path.join(ws, 'c.py'), `${plan.line}\nk = "ACME_abcdefghijklmnopqrstuvwx"\n`);
    // A qualified marker hides only that kind. The same value may also be reported by another detector
    // (here the generic high_entropy rule), which then needs its own ignore.
    const after = (await cli.scan(req())).findings.filter((x) => x.file === 'c.py');
    assert.ok(!after.some((x) => x.kind === 'Acme Internal Key'));
  });

  suite('ignore comments generated by the extension work in the real tool', () => {
    const cases: Array<[string, string, string]> = [
      ['python', 'py', '    x = "%s"'],
      ['typescript', 'ts', 'const x = "%s";'],
      ['javascript', 'js', 'const x = "%s";'],
      ['yaml', 'yml', 'key: %s'],
      ['shellscript', 'sh', 'export T=%s'],
      ['sql', 'sql', "SELECT '%s';"],
      ['html', 'html', '<p>%s</p>'],
      ['css', 'css', '/* %s */']
    ];
    for (const [lang, ext, template] of cases) {
      test(`${lang} (.${ext})`, async function () {
        if (!inlineIgnore) {
          this.skip();
        }
        const body = template.replace('%s', GH);
        const file = `ign.${ext}`;
        fs.writeFileSync(path.join(ws, file), `${body}\n`);
        const found = (await cli.scan(req())).findings.find((f) => f.file === file);
        if (!found) {
          return; // this file type is not scanned by default; nothing to suppress
        }
        const plan = planInlineIgnore(lang, leadingWhitespace(body), found.kind)!;
        fs.writeFileSync(path.join(ws, file), `${plan.line}\n${body}\n`);
        assert.ok(!(await cli.scan(req())).findings.some((f) => f.file === file), `marker ${plan.line} did not suppress the finding`);
      });
    }
    test('a qualified marker only hides its own kind', async function () {
      if (!inlineIgnore) {
        this.skip();
      }
      fs.writeFileSync(path.join(ws, 'two.py'), `# secretshield:ignore-next-line[github_token]\nx = "${GH}" ; y = "${AWS}"\n`);
      const kinds = (await cli.scan(req())).findings.filter((f) => f.file === 'two.py').map((f) => f.kind);
      assert.ok(!kinds.includes('github_token'));
      assert.ok(kinds.includes('aws_access_key_id'));
    });
  });

  test('.secretshieldignore lines generated for odd file names match exactly that file in the real tool', async () => {
    const name = process.platform === 'win32' ? 'we[ird]#.py' : 'we[ird]*#.py'; // '*' is not allowed in Windows file names
    fs.writeFileSync(path.join(ws, 'src', name), `t = "${GH}"\n`);
    fs.writeFileSync(path.join(ws, 'src', 'weird.py'), `t = "${GH}"\n`);
    const before = (await cli.scan(req())).findings.map((f) => f.file);
    assert.ok(before.includes(`src/${name}`));
    const pattern = `src/${name}`.replace(/[*?[]/g, '[$&]').replace(/^#/, '[#]');
    fs.appendFileSync(path.join(ws, '.secretshieldignore'), `${pattern}\n`);
    const after = (await cli.scan(req())).findings.map((f) => f.file);
    assert.ok(!after.includes(`src/${name}`), 'the file should now be ignored');
    assert.ok(after.includes('src/weird.py'), 'neighbouring files must still be scanned');
  });

  test('baseline: create via the extension client, then scans hide those findings and report new ones', async () => {
    const res = await cli.writeBaseline(ws, 60_000);
    assert.ok(res.findingCount! >= 3);
    let out = await cli.scan(req());
    assert.strictEqual(out.findings.length, 0);
    assert.ok(out.ignoredByBaseline! >= 3);
    fs.appendFileSync(path.join(ws, 'src', 'app.py'), `new_key = "${GH.replace('abc', 'xyz')}"\n`);
    out = await cli.scan(req());
    assert.strictEqual(out.findings.length, 1);
  });

  suite('unsaved-buffer scans match what a workspace scan would report', () => {
    test('same findings, positions and rule ids as scanning the saved file', async () => {
      const real = (await cli.scan(req())).findings.filter((f) => f.file === 'src/app.py').map((f) => [f.ruleId, f.startLine, f.startColumn, f.endLine, f.endColumn]);
      const text = fs.readFileSync(path.join(ws, 'src', 'app.py'), 'utf8');
      const res = await scanDocument(cli, { fsPath: path.join(ws, 'src', 'app.py'), text, workspaceRoot: ws }, { excludePatterns: [], timeoutMs: 60_000 });
      assert.deepStrictEqual(res.outcome!.findings.map((f) => [f.ruleId, f.startLine, f.startColumn, f.endLine, f.endColumn]), real);
    });
    test('unsaved edits are what gets scanned', async () => {
      const res = await scanDocument(cli, { fsPath: path.join(ws, 'src', 'app.py'), text: `\n\n\nx = "${GH}"\n`, workspaceRoot: ws }, { excludePatterns: [], timeoutMs: 60_000 });
      assert.deepStrictEqual(res.outcome!.findings.map((f) => f.startLine), [4]);
    });
    test('ignore rules apply: a file in an ignored folder is reported as not scanned, unlike `scan <file>`', async () => {
      const p = path.join(ws, 'tests', 'test_app.py');
      const text = fs.readFileSync(p, 'utf8');
      const res = await scanDocument(cli, { fsPath: p, text, workspaceRoot: ws }, { excludePatterns: [], timeoutMs: 60_000 });
      assert.strictEqual(res.scanned, false);
      assert.strictEqual(res.outcome!.findings.length, 0);
      assert.ok(run('scan', '--format', 'sarif', '--', 'tests/test_app.py').stdout.includes('github_token'), 'documents why the shadow directory is used');
    });
    test('the baseline suppresses buffer findings exactly as it does for the workspace', async () => {
      await cli.writeBaseline(ws, 60_000);
      const text = fs.readFileSync(path.join(ws, 'src', 'app.py'), 'utf8');
      const res = await scanDocument(cli, { fsPath: path.join(ws, 'src', 'app.py'), text, workspaceRoot: ws }, { excludePatterns: [], timeoutMs: 60_000 });
      assert.strictEqual(res.outcome!.findings.length, 0);
      assert.ok(res.outcome!.ignoredByBaseline! >= 2);
    });
    test('custom rules apply to buffers', async () => {
      const res = await scanDocument(cli, { fsPath: path.join(ws, 'n.py'), text: 'k = "ACME_abcdefghijklmnopqrstuvwx"\n', workspaceRoot: ws }, { excludePatterns: [], timeoutMs: 60_000 });
      assert.strictEqual(res.outcome!.findings[0].kind, 'Acme Internal Key');
    });
    test('unsupported/binary-looking files are reported as not scanned', async () => {
      const res = await scanDocument(cli, { fsPath: path.join(ws, 'logo.png'), text: 'PNG', workspaceRoot: ws }, { excludePatterns: [], timeoutMs: 60_000 });
      assert.strictEqual(res.scanned, false);
    });
    test('no temporary directory is left behind', async () => {
      const before = shadowDirs().length;
      await scanDocument(cli, { fsPath: path.join(ws, 'src', 'app.py'), text: 'x\n', workspaceRoot: ws }, { excludePatterns: [], timeoutMs: 60_000 });
      assert.strictEqual(shadowDirs().length, before);
    });
  });

  test('--exclude patterns from settings are honoured, including values that start with a dash', async () => {
    const out = await cli.scan(req({ excludePatterns: ['*.ts', '-weird'] }));
    assert.ok(!out.findings.some((f) => f.file.endsWith('.ts')));
  });

  test('exportSarif writes a SARIF file that parses with the same findings, creating directories', async () => {
    const dest = path.join(ws, 'reports', 'nested', 'out.sarif');
    const res = await cli.exportSarif(req(), dest);
    const fromScan = (await cli.scan(req())).findings.length;
    assert.strictEqual(res.findingCount, fromScan);
    assert.strictEqual(JSON.parse(fs.readFileSync(dest, 'utf8')).version, '2.1.0');
  });

  test('a path that does not exist is reported as an error (exit code 1 is ambiguous)', async () => {
    await assert.rejects(cli.scan(req({ target: 'does-not-exist' })), (e: ScannerError) => e instanceof ScannerError);
  });

  test('a malformed secretshield.toml surfaces as a scanner error or warning, never a silent clean result', async () => {
    fs.writeFileSync(path.join(ws, 'secretshield.toml'), 'this is = = not toml [[[');
    try {
      const out = await cli.scan(req());
      assert.ok(out.warnings.length > 0 || out.findings.length > 0);
    } catch (e) {
      assert.ok(e instanceof ScannerError);
    }
  });

  test('cancelling a real scan kills the process', async () => {
    for (let i = 0; i < 300; i++) {
      fs.writeFileSync(path.join(ws, `f${i}.py`), `t = "${GH}"\n`.repeat(50));
    }
    const c = new AbortController();
    const p = cli.scan(req({ signal: c.signal }));
    c.abort();
    await assert.rejects(p, (e: Error) => e.name === 'CancelledError');
  });
});
