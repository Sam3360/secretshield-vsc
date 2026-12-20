import * as assert from 'assert';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { kindOf, parseSarif, uriToPath } from '../../src/scanning/resultParser';
import { ScannerError } from '../../src/utils/types';

const rule = (id: string, extra: object = {}) => ({ id, name: 'N', shortDescription: { text: 's' }, fullDescription: { text: 'f' }, helpUri: 'https://h', help: { text: 'do it' }, defaultConfiguration: { level: 'error' }, properties: { 'security-severity': '7.5', precision: 'high', tags: [] }, ...extra });
const result = (uri = 'src/a.py', region: object = { startLine: 2, startColumn: 5, endLine: 2, endColumn: 25 }, extra: object = {}) => ({ ruleId: 'secretshield.github_token', level: 'error', message: { text: 'Potential secret detected: GitHub token.' }, locations: [{ physicalLocation: { artifactLocation: { uri }, region } }], ...extra });
const log = (results: object[], rules: object[] = [rule('secretshield.github_token')], inv: object = { properties: { filesScanned: 7, ignoredByBaseline: 2 } }) =>
  JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'SecretShield', version: '0.13.2', rules } }, invocations: [inv], results }] });

suite('SARIF parser', () => {
  test('parses findings, rules and invocation properties', () => {
    const p = parseSarif(log([result()]));
    assert.strictEqual(p.findings.length, 1);
    const f = p.findings[0];
    assert.deepStrictEqual([f.file, f.ruleId, f.kind, f.level, f.startLine, f.startColumn, f.endLine, f.endColumn], ['src/a.py', 'secretshield.github_token', 'github_token', 'error', 2, 5, 2, 25]);
    assert.strictEqual(p.filesScanned, 7);
    assert.strictEqual(p.ignoredByBaseline, 2);
    assert.strictEqual(p.toolVersion, '0.13.2');
    assert.strictEqual(p.rules.get('secretshield.github_token')!.securitySeverity, '7.5');
  });

  test('empty results are valid', () => {
    assert.strictEqual(parseSarif(log([])).findings.length, 0);
  });

  test('percent-encoded relative URIs are decoded; unicode survives', () => {
    const p = parseSarif(log([result('my%20dir/%D0%BA%D0%BB%D1%8E%D1%87.py')]));
    assert.strictEqual(p.findings[0].file, 'my dir/ключ.py');
  });

  test('file: URIs become absolute paths', () => {
    // A file: URI must name a drive on Windows, so derive the URI from a real absolute path for this platform.
    const abs = path.resolve(path.sep, 'tmp', 'x y.py');
    assert.strictEqual(uriToPath(pathToFileURL(abs).href), abs);
  });

  test('unexpected URI schemes are rejected', () => {
    assert.throws(() => uriToPath('https://evil.example/a.py'), (e: ScannerError) => e.kind === 'invalid-output');
  });

  test('undecodable percent sequences are rejected', () => {
    assert.throws(() => uriToPath('a/%E0%A4%A.py'), (e: ScannerError) => e.kind === 'invalid-output');
  });

  test('custom rules take their kind from the rule name', () => {
    const rules = [rule('secretshield.custom.my-api-key', { name: 'My API Key', properties: { tags: ['custom'] } })];
    const p = parseSarif(log([result('a.py', undefined, { ruleId: 'secretshield.custom.my-api-key' })], rules));
    assert.strictEqual(p.findings[0].kind, 'My API Key');
    assert.strictEqual(p.rules.get('secretshield.custom.my-api-key')!.custom, true);
    assert.strictEqual(kindOf('secretshield.aws_access_key_id', undefined), 'aws_access_key_id');
  });

  test('level falls back to the rule level, then to warning', () => {
    const r = result();
    delete (r as any).level;
    assert.strictEqual(parseSarif(log([r], [rule('secretshield.github_token', { defaultConfiguration: { level: 'note' } })])).findings[0].level, 'note');
    assert.strictEqual(parseSarif(log([r], [])).findings[0].level, 'warning');
  });

  const bad: Array<[string, string]> = [
    ['not JSON', 'Traceback (most recent call last)'],
    ['empty output', ''],
    ['JSON but not SARIF', '{"files_scanned": 1}'],
    ['wrong SARIF version', JSON.stringify({ version: '1.0', runs: [] })],
    ['no runs', JSON.stringify({ version: '2.1.0', runs: [] })],
    ['no driver', JSON.stringify({ version: '2.1.0', runs: [{ results: [] }] })],
    ['results not a list', JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: {} }, results: 5 }] })],
    ['result without ruleId', log([{ locations: [] }])],
    ['result without location', log([{ ruleId: 'secretshield.x' }])],
    ['region missing', log([result('a.py', null as any)])],
    ['zero column', log([result('a.py', { startLine: 1, startColumn: 0, endLine: 1, endColumn: 3 })])],
    ['fractional line', log([result('a.py', { startLine: 1.5, startColumn: 1, endLine: 2, endColumn: 3 })])],
    ['region ends before start', log([result('a.py', { startLine: 3, startColumn: 5, endLine: 2, endColumn: 9 })])],
    ['rule without id', log([], [{ name: 'x' }])]
  ];
  for (const [name, text] of bad) {
    test(`rejects malformed output: ${name}`, () => {
      assert.throws(() => parseSarif(text), (e: ScannerError) => e instanceof ScannerError && e.kind === 'invalid-output');
    });
  }

  test('one malformed result fails the whole parse instead of being silently dropped', () => {
    assert.throws(() => parseSarif(log([result(), { ruleId: 'x' }])), ScannerError);
  });
});
