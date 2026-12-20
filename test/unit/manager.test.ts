import * as assert from 'assert';
import { CliManager, describeInstallProblem } from '../../src/cli/manager';
import { ResolverFs } from '../../src/cli/resolver';
import { ScannerError } from '../../src/utils/types';
import { FakeCli } from '../helpers/fakeCli';

const noFiles: ResolverFs = { isFile: async () => false, isExecutable: async () => false, listDir: async () => [] };

suite('Installation detection', () => {
  let fake: FakeCli;
  setup(() => (fake = new FakeCli()));
  teardown(() => fake.dispose());
  const mgr = (configured = fake.exe, extra: object = {}) => new CliManager({ getConfigured: () => configured, run: fake.run, ...extra });

  test('ready: reports path, source, version and capabilities', async () => {
    const m = mgr();
    const s = await m.refresh();
    assert.ok(s.kind === 'ready');
    if (s.kind === 'ready') {
      assert.strictEqual(s.version.raw, '0.13.2');
      assert.strictEqual(s.source, 'setting');
      assert.ok(s.capabilities.inlineIgnore);
    }
    assert.ok(m.require());
  });
  test('missing: nothing found anywhere gives a helpful message', async () => {
    const m = new CliManager({ getConfigured: () => '', fs: noFiles, env: { PATH: '/nowhere' }, homedir: '/nohome', platform: 'linux' });
    const s = await m.refresh();
    assert.strictEqual(s.kind, 'missing');
    assert.throws(() => m.require(), (e: ScannerError) => e.kind === 'not-installed' && /pip install secretshield/.test(e.message));
  });
  test('missing on Windows', async () => {
    const m = new CliManager({ getConfigured: () => '', fs: noFiles, env: { Path: 'C:\\x' }, homedir: 'C:\\u', platform: 'win32' });
    assert.strictEqual((await m.refresh()).kind, 'missing');
  });
  test('invalid setting is reported and not silently replaced by a PATH search', async () => {
    const m = mgr('/no/such/secretshield');
    assert.strictEqual((await m.refresh()).kind, 'invalid-setting');
  });
  test('too-old versions are incompatible and cannot be used', async () => {
    fake.scenario({ version: '0.9.0' });
    const m = mgr();
    const s = await m.refresh();
    assert.strictEqual(s.kind, 'incompatible');
    assert.match(describeInstallProblem(s), /0\.10\.0/);
    assert.throws(() => m.require());
  });
  test('a program that is not SecretShield is an error', async () => {
    fake.scenario({ versionOutput: 'ss utility, iproute2-6.1.0' });
    assert.strictEqual((await mgr().refresh()).kind, 'error');
  });
  test('a program that crashes on --version is an error', async () => {
    fake.scenario({ versionExit: 3 });
    assert.strictEqual((await mgr().refresh()).kind, 'error');
  });
  test('refresh notifies listeners and a newer refresh supersedes an older one', async () => {
    const m = mgr();
    const kinds: string[] = [];
    m.onDidChange((s) => kinds.push(s.kind));
    await Promise.all([m.refresh(), m.refresh()]);
    assert.strictEqual(m.state.kind, 'ready');
    assert.ok(kinds.includes('checking') && kinds.includes('ready'));
  });
  test('after the executable disappears a refresh reports it', async () => {
    const m = mgr();
    await m.refresh();
    fake.dispose();
    assert.notStrictEqual((await m.refresh()).kind, 'ready');
    fake = new FakeCli();
  });
});
