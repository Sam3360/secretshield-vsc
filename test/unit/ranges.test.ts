import * as assert from 'assert';
import { applyEditsToRange, applyEditToRange, Rng } from '../../src/utils/ranges';

const r = (sl: number, sc: number, el: number, ec: number): Rng => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
const e = (sl: number, sc: number, el: number, ec: number, text: string) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec }, text });

suite('Finding ranges follow edits', () => {
  const secret = r(5, 10, 5, 30);
  test('edit on an earlier line that adds a line shifts the range down', () => {
    assert.deepStrictEqual(applyEditToRange(secret, e(2, 0, 2, 0, 'new\n')), r(6, 10, 6, 30));
  });
  test('edit that deletes lines shifts the range up', () => {
    assert.deepStrictEqual(applyEditToRange(secret, e(1, 0, 3, 0, '')), r(3, 10, 3, 30));
  });
  test('typing before the secret on the same line shifts columns', () => {
    assert.deepStrictEqual(applyEditToRange(secret, e(5, 2, 5, 2, 'abcd')), r(5, 14, 5, 34));
  });
  test('deleting text before the secret on the same line shifts columns left', () => {
    assert.deepStrictEqual(applyEditToRange(secret, e(5, 2, 5, 6, '')), r(5, 6, 5, 26));
  });
  test('splitting the line before the secret moves it to the new line', () => {
    assert.deepStrictEqual(applyEditToRange(secret, e(5, 4, 5, 4, '\n  ')), r(6, 8, 6, 28));
  });
  test('joining lines before the secret moves it up and right', () => {
    assert.deepStrictEqual(applyEditToRange(r(6, 3, 6, 9), e(5, 4, 6, 0, '')), r(5, 7, 5, 13));
  });
  test('edit after the secret leaves it alone', () => {
    assert.deepStrictEqual(applyEditToRange(secret, e(5, 30, 5, 30, 'tail')), secret);
    assert.deepStrictEqual(applyEditToRange(secret, e(9, 0, 9, 3, 'x')), secret);
  });
  test('inserting exactly at the start pushes the secret right', () => {
    assert.deepStrictEqual(applyEditToRange(secret, e(5, 10, 5, 10, 'zz')), r(5, 12, 5, 32));
  });
  test('editing inside the secret invalidates the finding', () => {
    assert.strictEqual(applyEditToRange(secret, e(5, 15, 5, 16, 'X')), undefined);
    assert.strictEqual(applyEditToRange(secret, e(5, 8, 5, 12, '')), undefined);
    assert.strictEqual(applyEditToRange(secret, e(4, 0, 6, 0, '')), undefined);
  });
  test('multi-line secret is shifted as a whole', () => {
    assert.deepStrictEqual(applyEditToRange(r(5, 0, 8, 20), e(0, 0, 0, 0, '\n\n')), r(7, 0, 10, 20));
  });
  test('CRLF text in an edit counts as one line break', () => {
    assert.deepStrictEqual(applyEditToRange(secret, e(0, 0, 0, 0, 'a\r\nb\r\n')), r(7, 10, 7, 30));
  });
  test('several changes in one event are applied against the original document', () => {
    const out = applyEditsToRange(secret, [e(1, 0, 1, 0, 'x\n'), e(2, 0, 2, 0, 'y\ny\n')]);
    assert.deepStrictEqual(out, r(8, 10, 8, 30));
  });
  test('any change touching the secret invalidates the whole event', () => {
    assert.strictEqual(applyEditsToRange(secret, [e(0, 0, 0, 0, 'x\n'), e(5, 12, 5, 13, 'Z')]), undefined);
  });
});
