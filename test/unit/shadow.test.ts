import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { cleanupAllShadowsSync, createShadow, liveShadowCount } from '../../src/scanning/shadow';
import { rmrf, shadowDirs, tmpDir } from '../helpers/fakeCli';

suite('Shadow workspace for editor buffers', () => {
  let ws: string;
  setup(() => {
    ws = tmpDir();
  });
  teardown(() => rmrf(ws));

  test('writes the buffer (not the disk version) at the same relative path', async () => {
    fs.mkdirSync(path.join(ws, 'src'));
    fs.writeFileSync(path.join(ws, 'src', 'a.py'), 'OLD ON DISK');
    const sh = await createShadow({ workspaceRoot: ws, relPath: path.join('src', 'a.py'), content: 'NEW IN EDITOR' });
    assert.strictEqual(fs.readFileSync(path.join(sh.root, 'src', 'a.py'), 'utf8'), 'NEW IN EDITOR');
    await sh.cleanup();
  });
  test('copies SecretShield configuration files but no other workspace content', async () => {
    for (const n of ['secretshield.toml', '.secretshieldignore', '.secretshield-rules.toml', '.secretshield-baseline.json', 'other.py']) {
      fs.writeFileSync(path.join(ws, n), 'data:' + n);
    }
    const sh = await createShadow({ workspaceRoot: ws, relPath: 'a.py', content: 'x' });
    const names = fs.readdirSync(sh.root).sort();
    assert.deepStrictEqual(names, ['.secretshield-baseline.json', '.secretshield-rules.toml', '.secretshieldignore', 'a.py', 'secretshield.toml']);
    assert.ok(sh.withConfig);
    await sh.cleanup();
  });
  test('no configuration is copied for files outside a workspace', async () => {
    fs.writeFileSync(path.join(ws, 'secretshield.toml'), 'x');
    const sh = await createShadow({ relPath: 'lonely.py', content: 'x' });
    assert.deepStrictEqual(fs.readdirSync(sh.root), ['lonely.py']);
    assert.strictEqual(sh.withConfig, false);
    await sh.cleanup();
  });
  test('directory and file are private to the user (POSIX)', async function () {
    if (process.platform === 'win32') {
      this.skip();
    }
    const sh = await createShadow({ workspaceRoot: ws, relPath: 'a.py', content: 'x' });
    assert.strictEqual(fs.statSync(sh.root).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(path.join(sh.root, 'a.py')).mode & 0o777, 0o600);
    await sh.cleanup();
  });
  test('cleanup removes everything and is idempotent', async () => {
    const before = shadowDirs().length;
    const sh = await createShadow({ workspaceRoot: ws, relPath: 'd/e/a.py', content: 'x' });
    assert.strictEqual(shadowDirs().length, before + 1);
    assert.strictEqual(await sh.cleanup(), undefined);
    assert.strictEqual(await sh.cleanup(), undefined);
    assert.strictEqual(shadowDirs().length, before);
    assert.strictEqual(liveShadowCount(), 0);
  });
  for (const bad of ['../escape.py', '/etc/passwd', '..', 'a/../../b.py', 'x\0y']) {
    test(`refuses unsafe relative path ${JSON.stringify(bad)} and leaves nothing behind`, async () => {
      const before = shadowDirs().length;
      await assert.rejects(createShadow({ workspaceRoot: ws, relPath: bad, content: 'x' }));
      assert.strictEqual(shadowDirs().length, before);
    });
  }
  test('cleanupAllShadowsSync removes leftovers (used on deactivation)', async () => {
    const a = await createShadow({ relPath: 'a.py', content: 'x' });
    const b = await createShadow({ relPath: 'b.py', content: 'x' });
    assert.strictEqual(cleanupAllShadowsSync(), 2);
    assert.ok(!fs.existsSync(a.root) && !fs.existsSync(b.root));
  });
});
