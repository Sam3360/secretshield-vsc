import * as assert from 'assert';
import { commentSyntaxFor, leadingWhitespace, planInlineIgnore } from '../../src/utils/ignoreEdit';

suite('Inline ignore comment planning', () => {
  const cases: Array<[string, string]> = [
    ['python', '# secretshield:ignore-next-line[github_token]'],
    ['yaml', '# secretshield:ignore-next-line[github_token]'],
    ['typescript', '// secretshield:ignore-next-line[github_token]'],
    ['sql', '-- secretshield:ignore-next-line[github_token]'],
    ['html', '<!-- secretshield:ignore-next-line[github_token] -->'],
    ['css', '/* secretshield:ignore-next-line[github_token] */']
  ];
  for (const [lang, expected] of cases) {
    test(`${lang}: ${expected}`, () => {
      assert.strictEqual(planInlineIgnore(lang, '', 'github_token')!.line, expected);
    });
  }
  test('keeps the indentation of the finding', () => {
    assert.strictEqual(planInlineIgnore('python', '    ', 'github_token')!.line, '    # secretshield:ignore-next-line[github_token]');
  });
  test('qualified markers are used for custom rule names with spaces', () => {
    const p = planInlineIgnore('python', '', 'My API Key')!;
    assert.ok(p.qualified);
    assert.ok(p.line.endsWith('[My API Key]'));
  });
  for (const kind of ['a,b', 'a]b', 'a\nb', ' lead', '']) {
    test(`kind ${JSON.stringify(kind)} cannot be expressed in [..], so the unqualified marker is planned`, () => {
      const p = planInlineIgnore('python', '', kind)!;
      assert.strictEqual(p.qualified, false);
      assert.strictEqual(p.line, '# secretshield:ignore-next-line');
    });
  }
  test('languages without comments (JSON) or unknown ones get no plan', () => {
    assert.strictEqual(planInlineIgnore('json', '', 'k'), undefined);
    assert.strictEqual(planInlineIgnore('plaintext', '', 'k'), undefined);
    assert.strictEqual(commentSyntaxFor('nonexistent'), undefined);
  });
  test('leadingWhitespace', () => {
    assert.strictEqual(leadingWhitespace('\t  x = 1'), '\t  ');
    assert.strictEqual(leadingWhitespace('x'), '');
  });
});
