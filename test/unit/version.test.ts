import * as assert from 'assert';
import { capabilitiesOf, compareVersions, isCompatible, parseVersionOutput } from '../../src/cli/version';

suite('CLI version detection', () => {
  test('parses "secretshield X.Y.Z"', () => {
    const v = parseVersionOutput('secretshield 0.13.2\n')!;
    assert.deepStrictEqual([v.major, v.minor, v.patch, v.raw], [0, 13, 2, '0.13.2']);
  });
  test('parses with CRLF and pre-release suffix', () => {
    assert.strictEqual(parseVersionOutput('secretshield 1.0.0rc1\r\n')!.raw, '1.0.0rc1');
  });
  test('rejects other programs (e.g. iproute2 "ss")', () => {
    assert.strictEqual(parseVersionOutput('ss utility, iproute2-6.1.0'), undefined);
    assert.strictEqual(parseVersionOutput(''), undefined);
    assert.strictEqual(parseVersionOutput('secretshield'), undefined);
  });
  test('compatibility threshold is 0.10.0', () => {
    assert.ok(isCompatible(parseVersionOutput('secretshield 0.10.0')!));
    assert.ok(isCompatible(parseVersionOutput('secretshield 0.13.2')!));
    assert.ok(isCompatible(parseVersionOutput('secretshield 1.0.0')!));
    assert.ok(!isCompatible(parseVersionOutput('secretshield 0.9.0')!));
    assert.ok(!isCompatible(parseVersionOutput('secretshield 0.2.15')!));
  });
  test('compare orders numerically, not lexically', () => {
    assert.ok(compareVersions(parseVersionOutput('secretshield 0.10.0')!, parseVersionOutput('secretshield 0.9.9')!) > 0);
  });
  test('inline ignore needs 0.13.1', () => {
    assert.strictEqual(capabilitiesOf(parseVersionOutput('secretshield 0.13.0')!).inlineIgnore, false);
    assert.strictEqual(capabilitiesOf(parseVersionOutput('secretshield 0.13.1')!).inlineIgnore, true);
  });
});
