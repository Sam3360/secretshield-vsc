import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { crc32, extractZip, safeEntryName } from '../../src/setup/zip';
import { SetupError } from '../../src/setup/errors';
import { makeZip, ZipEntry } from '../helpers/zipBuilder';
import { rmrf, tmpDir } from '../helpers/fakeCli';

suite('Setup: safe ZIP extraction', () => {
  let work: string;
  setup(() => (work = tmpDir('ss-zip-')));
  teardown(() => rmrf(work));
  const write = (entries: ZipEntry[], opts?: { zip64?: boolean }) => {
    const f = path.join(work, 'a.zip');
    fs.writeFileSync(f, makeZip(entries, opts));
    return f;
  };
  const dest = () => path.join(work, 'out');
  const rejects = (entries: ZipEntry[], re: RegExp, opts?: { zip64?: boolean }) => {
    assert.throws(() => extractZip(write(entries, opts), dest()), (e: SetupError) => e instanceof SetupError && e.kind === 'extract-failed' && re.test(e.message));
  };

  test('extracts nested files, empty files and directories with exact contents (deflate and stored)', () => {
    const exe = Buffer.from('MZ-binary-ish\0\u0001'.repeat(500));
    extractZip(write([{ name: 'secretshield/' }, { name: 'secretshield/secretshield.exe', data: exe }, { name: 'secretshield/_internal/lib.pyd', data: 'x'.repeat(10_000) }, { name: 'secretshield/_internal/empty', data: '' }, { name: 'secretshield/stored.txt', data: 'hello', method: 0 }]), dest());
    assert.deepStrictEqual(fs.readFileSync(path.join(dest(), 'secretshield', 'secretshield.exe')), exe);
    assert.strictEqual(fs.readFileSync(path.join(dest(), 'secretshield', '_internal', 'lib.pyd'), 'utf8').length, 10_000);
    assert.strictEqual(fs.readFileSync(path.join(dest(), 'secretshield', 'stored.txt'), 'utf8'), 'hello');
    assert.strictEqual(fs.statSync(path.join(dest(), 'secretshield', '_internal', 'empty')).size, 0);
  });

  test('crc32 matches the standard check value', () => {
    assert.strictEqual(crc32(Buffer.from('123456789')), 0xcbf43926);
  });

  suite('hostile archives are refused before anything outside the destination is touched', () => {
    const cases: Array<[string, ZipEntry[], RegExp]> = [
      ['parent traversal', [{ name: '../evil.txt', data: 'x' }], /leave the destination/],
      ['nested traversal', [{ name: 'a/../../evil.txt', data: 'x' }], /leave the destination/],
      ['absolute POSIX path', [{ name: '/etc/passwd', data: 'x' }], /absolute/],
      ['Windows drive path', [{ name: 'C:/Windows/evil.dll', data: 'x' }], /absolute/],
      ['backslash traversal', [{ name: '..\\evil.txt', data: 'x' }], /non-portable/],
      ['backslash path', [{ name: 'a\\b.txt', data: 'x' }], /non-portable/],
      ['symlink entry', [{ name: 'link', data: '/etc/passwd', unixMode: 0o120777 }], /symbolic link/],
      ['encrypted entry', [{ name: 'a.txt', data: 'x', flags: 0x1 }], /encrypted/],
      ['duplicate entries', [{ name: 'a.txt', data: 'x' }, { name: 'a.txt', data: 'y' }], /duplicate/],
      ['case-colliding entries', [{ name: 'A.txt', data: 'x' }, { name: 'a.txt', data: 'y' }], /duplicate/],
      ['reserved characters', [{ name: 'a/b:c.txt', data: 'x' }], /not valid on all platforms/],
      ['trailing dot (Windows alias)', [{ name: 'a/b.', data: 'x' }], /not valid on all platforms/],
      ['wrong CRC', [{ name: 'a.txt', data: 'hello', crc: 1 }], /CRC-32/],
      ['wrong declared size', [{ name: 'a.txt', data: 'hello', usize: 2 }], /size|decompressed/],
      ['unsupported compression method (bzip2)', [{ name: 'a.txt', data: 'x', method: 12 }], /unsupported compression/]
    ];
    for (const [name, entries, re] of cases) {
      test(name, () => {
        rejects(entries, re);
        assert.ok(!fs.existsSync(path.join(work, 'evil.txt')));
        assert.ok(!fs.existsSync(path.join(path.dirname(work), 'evil.txt')));
      });
    }
    test('ZIP64 archives are refused', () => rejects([{ name: 'a.txt', data: 'x' }], /ZIP64/, { zip64: true }));
    test('too many entries', () => {
      const entries = Array.from({ length: 11 }, (_, i) => ({ name: `f${i}.txt`, data: 'x' }));
      assert.throws(() => extractZip(write(entries), dest(), { maxEntries: 10, maxTotalBytes: 1e9, maxEntryBytes: 1e9 }), /too many entries/);
    });
    test('zip bomb: total expanded size over the limit', () => {
      const entries = [{ name: 'a.bin', data: Buffer.alloc(2_000_000) }, { name: 'b.bin', data: Buffer.alloc(2_000_000) }];
      assert.throws(() => extractZip(write(entries), dest(), { maxEntries: 10, maxTotalBytes: 3_000_000, maxEntryBytes: 5_000_000 }), /more than the allowed size/);
      assert.ok(!fs.existsSync(dest()), 'nothing is created when the limits fail up front');
    });
    test('single entry over the limit', () => {
      assert.throws(() => extractZip(write([{ name: 'a.bin', data: Buffer.alloc(2_000_000) }]), dest(), { maxEntries: 10, maxTotalBytes: 1e9, maxEntryBytes: 1_000_000 }), /larger than allowed/);
    });
    test('declared size smaller than real content cannot be used to overflow memory', () => {
      rejects([{ name: 'a.bin', data: Buffer.alloc(5000), usize: 10 }], /./);
    });
    test('not a zip / truncated / empty', () => {
      for (const bytes of [Buffer.from('not a zip file at all, just text'), Buffer.alloc(10), makeZip([{ name: 'a', data: 'x' }]).subarray(0, 30)]) {
        const f = path.join(work, 'bad.zip');
        fs.writeFileSync(f, bytes);
        assert.throws(() => extractZip(f, path.join(work, 'o2')), (e: SetupError) => e.kind === 'extract-failed');
      }
    });
    test('the destination must not already exist (never merges into existing files)', () => {
      fs.mkdirSync(dest());
      assert.throws(() => extractZip(write([{ name: 'a.txt', data: 'x' }]), dest()), /EEXIST/);
    });
  });

  test('safeEntryName normalises harmless names and rejects empty ones', () => {
    assert.deepStrictEqual(safeEntryName('a/b/c.txt'), ['a', 'b', 'c.txt']);
    assert.deepStrictEqual(safeEntryName('dir/'), ['dir']);
    assert.throws(() => safeEntryName(''), SetupError);
    assert.throws(() => safeEntryName('/'), SetupError);
    assert.throws(() => safeEntryName('a\0b'), SetupError);
  });
});
