import * as assert from 'assert';
import { validateExcludePatterns, validateTimeoutSeconds } from '../../src/utils/configValidation';
import { fileKey, ResultsStore, toFinding } from '../../src/scanning/resultsStore';
import { RawFinding } from '../../src/utils/types';
import { sanitizedSummary } from '../../src/utils/summary';

const raw = (over: Partial<RawFinding> = {}): RawFinding => ({ file: 'a.py', ruleId: 'secretshield.github_token', kind: 'github_token', level: 'error', message: 'Potential secret detected: GitHub token.', startLine: 3, startColumn: 5, endLine: 3, endColumn: 45, ...over });

suite('Configuration validation', () => {
  test('valid patterns pass through, trimmed and de-duplicated', () => {
    assert.deepStrictEqual(validateExcludePatterns([' **/*.min.js ', '**/*.min.js', 'dist/*']).patterns, ['**/*.min.js', 'dist/*']);
  });
  test('non-array, non-string, empty, control-character and oversized entries are rejected with explanations', () => {
    assert.strictEqual(validateExcludePatterns('x').patterns.length, 0);
    assert.strictEqual(validateExcludePatterns('x').issues.length, 1);
    const v = validateExcludePatterns([5, '', '   ', 'bad\npattern', 'x'.repeat(300), 'ok']);
    assert.deepStrictEqual(v.patterns, ['ok']);
    assert.strictEqual(v.issues.length, 3);
  });
  test('a leading dash is allowed because it is passed as --exclude=value', () => {
    assert.deepStrictEqual(validateExcludePatterns(['-weird']).patterns, ['-weird']);
  });
  test('the number of patterns is capped', () => {
    const v = validateExcludePatterns(Array.from({ length: 150 }, (_, i) => `p${i}`));
    assert.strictEqual(v.patterns.length, 100);
    assert.strictEqual(v.issues.length, 1);
  });
  test('timeout defaults, clamps and rejects non-numbers', () => {
    assert.strictEqual(validateTimeoutSeconds(undefined).seconds, 600);
    assert.strictEqual(validateTimeoutSeconds(120).seconds, 120);
    assert.strictEqual(validateTimeoutSeconds(1).seconds, 10);
    assert.strictEqual(validateTimeoutSeconds(99999).seconds, 3600);
    assert.ok(validateTimeoutSeconds('abc').issue);
    assert.ok(validateTimeoutSeconds(NaN).issue);
  });
});

suite('Results store', () => {
  test('replaceFile replaces only that file and notifies', () => {
    const s = new ResultsStore();
    const events: unknown[] = [];
    s.onDidChange((e) => events.push(e));
    s.replaceFile('/w/a.py', [toFinding(raw(), '/w/a.py')]);
    s.replaceFile('/w/b.py', [toFinding(raw(), '/w/b.py')]);
    s.replaceFile('/w/a.py', []);
    assert.strictEqual(s.totalFindings, 1);
    assert.deepStrictEqual(s.fileKeys, [fileKey('/w/b.py')]);
    assert.strictEqual(events.length, 3);
  });
  test('replaceUnder swaps a folder but leaves other folders (and "kept" files) alone', () => {
    const s = new ResultsStore();
    s.replaceFile('/w/one/a.py', [toFinding(raw(), '/w/one/a.py')]);
    s.replaceFile('/w/one/b.py', [toFinding(raw(), '/w/one/b.py')]);
    s.replaceFile('/w/two/c.py', [toFinding(raw(), '/w/two/c.py')]);
    s.replaceFile('/w/onefile.py', [toFinding(raw(), '/w/onefile.py')]);
    s.replaceUnder('/w/one', [toFinding(raw(), '/w/one/new.py')], (p) => p === '/w/one/b.py');
    assert.deepStrictEqual(s.all().map((f) => f.fsPath).sort(), ['/w/one/b.py', '/w/one/new.py', '/w/onefile.py', '/w/two/c.py']);
  });
  test('edits shift findings, invalidated findings are dropped and the file is marked stale', () => {
    const s = new ResultsStore();
    s.replaceFile('/w/a.py', [toFinding(raw({ startLine: 5, endLine: 5 }), '/w/a.py'), toFinding(raw({ startLine: 9, endLine: 9 }), '/w/a.py')]);
    s.applyDocumentEdits('/w/a.py', [{ start: { line: 0, character: 0 }, end: { line: 0, character: 0 }, text: 'x\n' }]);
    assert.deepStrictEqual(s.findingsFor('/w/a.py').map((f) => f.range.start.line), [5, 9]);
    assert.strictEqual(s.findingsFor('/w/a.py')[0].startLine, 6);
    assert.ok(s.isStale('/w/a.py'));
    s.applyDocumentEdits('/w/a.py', [{ start: { line: 5, character: 6 }, end: { line: 5, character: 8 }, text: '' }]);
    assert.strictEqual(s.findingsFor('/w/a.py').length, 1);
    s.replaceFile('/w/a.py', []);
    assert.ok(!s.isStale('/w/a.py'));
  });
  test('scanner issues are kept apart from findings', () => {
    const s = new ResultsStore();
    s.addIssue('Scan', 'boom', 'detail');
    assert.strictEqual(s.totalFindings, 0);
    assert.strictEqual(s.issues.length, 1);
    s.clearIssues();
    assert.strictEqual(s.issues.length, 0);
  });
  test('clear empties everything', () => {
    const s = new ResultsStore();
    s.replaceFile('/w/a.py', [toFinding(raw(), '/w/a.py')]);
    s.addIssue('x', 'y');
    s.clear();
    assert.strictEqual(s.totalFindings + s.issues.length, 0);
  });
  test('file keys are case-insensitive on Windows and macOS only', () => {
    assert.strictEqual(fileKey('/A/b.py', 'win32'), fileKey('/a/B.py', 'win32'));
    assert.notStrictEqual(fileKey('/A/b.py', 'linux'), fileKey('/a/B.py', 'linux'));
  });
  test('sanitized summary has location, rule and message but nothing else', () => {
    const f = toFinding(raw(), '/w/a.py');
    assert.strictEqual(sanitizedSummary(f, 'a.py'), 'a.py:3:5 [secretshield.github_token] (error) Potential secret detected: GitHub token.');
  });
});
