import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { ResolverFs, resolveExecutable } from '../../src/cli/resolver';
import { rmrf, tmpDir } from '../helpers/fakeCli';

/** In-memory file system: a set of files, a set of executable files, and directory listings derived from the files. */
function memFs(files: string[], executable: string[] = files, sep = '/'): ResolverFs {
  return {
    async isFile(p) {
      return files.includes(p);
    },
    async isExecutable(p) {
      return executable.includes(p);
    },
    async listDir(p) {
      const prefix = p.endsWith(sep) ? p : p + sep;
      return [...new Set(files.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length).split(sep)[0]))];
    }
  };
}

const posix = (over: Partial<Parameters<typeof resolveExecutable>[0]> = {}) => ({ configured: '', platform: 'linux' as NodeJS.Platform, env: { PATH: '/usr/bin:/opt/tools' }, homedir: '/home/u', ...over });
const win = (over: Partial<Parameters<typeof resolveExecutable>[0]> = {}) => ({
  configured: '',
  platform: 'win32' as NodeJS.Platform,
  env: { Path: 'C:\\Windows\\System32;C:\\Tools', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', APPDATA: 'C:\\Users\\u\\AppData\\Roaming', ProgramFiles: 'C:\\Program Files' } as NodeJS.ProcessEnv,
  homedir: 'C:\\Users\\u',
  ...over
});

suite('Executable resolution: Linux/macOS', () => {
  test('finds secretshield on PATH', async () => {
    const r = await resolveExecutable({ ...posix(), fs: memFs(['/opt/tools/secretshield']) });
    assert.deepStrictEqual(r, { ok: true, path: '/opt/tools/secretshield', source: 'path' });
  });
  test('ignores a PATH match that is not executable', async () => {
    const r = await resolveExecutable({ ...posix(), fs: memFs(['/opt/tools/secretshield'], []) });
    assert.strictEqual(r.ok, false);
  });
  test('falls back to well-known directories (GUI-launched VS Code has a short PATH)', async () => {
    const r = await resolveExecutable({ ...posix({ env: { PATH: '/usr/bin' } }), fs: memFs(['/home/u/.local/bin/secretshield']) });
    assert.deepStrictEqual(r, { ok: true, path: '/home/u/.local/bin/secretshield', source: 'known-location' });
  });
  test('finds macOS user Python bin directories, newest first', async () => {
    const files = ['/home/u/Library/Python/3.9/bin/secretshield', '/home/u/Library/Python/3.12/bin/secretshield'];
    const r = await resolveExecutable({ ...posix({ env: { PATH: '' } }), fs: memFs(files) });
    assert.ok(r.ok && r.path.includes('3.12'));
  });
  test('relative and empty PATH entries are never searched (no current-directory execution)', async () => {
    const r = await resolveExecutable({ ...posix({ env: { PATH: ':.:bin:/nonexistent' } }), fs: memFs(['./secretshield', 'bin/secretshield', 'secretshield']) });
    assert.strictEqual(r.ok, false);
  });
  test('not found reports what was searched', async () => {
    const r = await resolveExecutable({ ...posix(), fs: memFs([]) });
    assert.ok(!r.ok && r.reason === 'not-found' && r.searched.length > 3);
  });
  test('configured absolute path wins over PATH and is not silently replaced when invalid', async () => {
    const fsx = memFs(['/opt/tools/secretshield', '/custom/ss']);
    const ok = await resolveExecutable({ ...posix({ configured: '/custom/ss' }), fs: fsx });
    assert.deepStrictEqual(ok, { ok: true, path: '/custom/ss', source: 'setting' });
    const bad = await resolveExecutable({ ...posix({ configured: '/missing/ss' }), fs: fsx });
    assert.ok(!bad.ok && bad.reason === 'invalid-setting');
  });
  test('configured path that is not executable explains how to fix it', async () => {
    const r = await resolveExecutable({ ...posix({ configured: '/custom/ss' }), fs: memFs(['/custom/ss'], []) });
    assert.ok(!r.ok && /chmod \+x/.test(r.message));
  });
  test('~ is expanded', async () => {
    const r = await resolveExecutable({ ...posix({ configured: '~/bin/secretshield' }), fs: memFs(['/home/u/bin/secretshield']) });
    assert.ok(r.ok && r.path === '/home/u/bin/secretshield');
  });
  test('bare command names are looked up on PATH only', async () => {
    const r = await resolveExecutable({ ...posix({ configured: 'ss' }), fs: memFs(['/opt/tools/ss']) });
    assert.ok(r.ok && r.path === '/opt/tools/ss' && r.source === 'setting');
  });
  for (const bad of ['rm -rf /', 'ss; reboot', '$(id)', './ss', '../ss', 'a/b', 'ss\nid', '`id`', 'ss && id']) {
    test(`rejects unsafe setting value ${JSON.stringify(bad)}`, async () => {
      const r = await resolveExecutable({ ...posix({ configured: bad }), fs: memFs([]) });
      assert.ok(!r.ok && r.reason === 'invalid-setting');
    });
  }
});

suite('Executable resolution: Windows', () => {
  test('finds secretshield.exe on PATH (case-insensitive Path variable)', async () => {
    const r = await resolveExecutable({ ...win(), fs: memFs(['C:\\Tools\\secretshield.exe'], [], '\\') });
    assert.deepStrictEqual(r, { ok: true, path: 'C:\\Tools\\secretshield.exe', source: 'path' });
  });
  test('finds the per-user installer location when the PATH was not refreshed', async () => {
    const f = 'C:\\Users\\u\\AppData\\Local\\Programs\\SecretShield\\secretshield.exe';
    const r = await resolveExecutable({ ...win(), fs: memFs([f], [], '\\') });
    assert.deepStrictEqual(r, { ok: true, path: f, source: 'known-location' });
  });
  test('finds the machine-wide installer location', async () => {
    const f = 'C:\\Program Files\\SecretShield\\secretshield.exe';
    const r = await resolveExecutable({ ...win(), fs: memFs([f], [], '\\') });
    assert.ok(r.ok && r.path === f);
  });
  test('finds a pip Scripts directory, newest Python first', async () => {
    const files = ['C:\\Users\\u\\AppData\\Roaming\\Python\\Python39\\Scripts\\secretshield.exe', 'C:\\Users\\u\\AppData\\Roaming\\Python\\Python312\\Scripts\\secretshield.exe'];
    const r = await resolveExecutable({ ...win(), fs: memFs(files, [], '\\') });
    assert.ok(r.ok && r.path.includes('Python312'));
  });
  test('only .exe is accepted for a configured path (no .bat/.cmd: they would need a shell)', async () => {
    for (const ext of ['bat', 'cmd', 'ps1']) {
      const f = `C:\\x\\secretshield.${ext}`;
      const r = await resolveExecutable({ ...win({ configured: f }), fs: memFs([f], [], '\\') });
      assert.ok(!r.ok && /\.exe/.test(r.message), ext);
    }
    const ok = await resolveExecutable({ ...win({ configured: 'C:\\x\\SECRETSHIELD.EXE' }), fs: memFs(['C:\\x\\SECRETSHIELD.EXE'], [], '\\') });
    assert.ok(ok.ok);
  });
  test('a bare name gets .exe appended and is searched on PATH', async () => {
    const r = await resolveExecutable({ ...win({ configured: 'ss' }), fs: memFs(['C:\\Tools\\ss.exe'], [], '\\') });
    assert.ok(r.ok && r.path === 'C:\\Tools\\ss.exe');
  });
  test('quoted PATH entries and relative entries are handled', async () => {
    const r = await resolveExecutable({ ...win({ env: { PATH: '"C:\\Quoted Dir";.;bin' } as any }), fs: memFs(['C:\\Quoted Dir\\secretshield.exe', '.\\secretshield.exe'], [], '\\') });
    assert.ok(r.ok && r.path === 'C:\\Quoted Dir\\secretshield.exe');
  });
  test('missing on Windows is reported as not-found', async () => {
    const r = await resolveExecutable({ ...win(), fs: memFs([], [], '\\') });
    assert.ok(!r.ok && r.reason === 'not-found');
  });
});

suite('Executable resolution: real file system', () => {
  let dir: string;
  setup(() => {
    dir = tmpDir();
  });
  teardown(() => rmrf(dir));
  test('detects a real executable and rejects a directory and a non-executable file', async function () {
    if (process.platform === 'win32') {
      this.skip();
    }
    const exe = path.join(dir, 'secretshield');
    fs.writeFileSync(exe, '#!/bin/sh\n', { mode: 0o755 });
    const noexec = path.join(dir, 'plain');
    fs.writeFileSync(noexec, 'x', { mode: 0o644 });
    assert.ok((await resolveExecutable({ configured: exe, platform: process.platform, env: {}, homedir: dir })).ok);
    assert.ok(!(await resolveExecutable({ configured: noexec, platform: process.platform, env: {}, homedir: dir })).ok);
    assert.ok(!(await resolveExecutable({ configured: dir, platform: process.platform, env: {}, homedir: dir })).ok);
    assert.ok((await resolveExecutable({ configured: '', platform: process.platform, env: { PATH: dir }, homedir: dir })).ok);
  });
});
