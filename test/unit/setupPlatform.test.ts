import * as assert from 'assert';
import { MIN_PYTHON, PIP_REQUIREMENT, standaloneAssetFor } from '../../src/setup/platform';
import { MIN_VERSION } from '../../src/cli/version';

suite('Setup: supported platforms', () => {
  const cases: Array<[NodeJS.Platform, string, string | undefined, 'zip' | 'binary' | undefined]> = [
    ['win32', 'x64', 'secretshield-windows-x64-portable.zip', 'zip'],
    ['win32', 'arm64', 'secretshield-windows-x64-portable.zip', 'zip'],
    ['linux', 'x64', 'secretshield-linux-x64', 'binary'],
    ['darwin', 'arm64', 'secretshield-macos-arm64', 'binary'],
    ['darwin', 'x64', 'secretshield-macos-x64', 'binary'],
    ['linux', 'arm64', undefined, undefined],
    ['linux', 'ia32', undefined, undefined],
    ['win32', 'ia32', undefined, undefined],
    ['freebsd', 'x64', undefined, undefined]
  ];
  for (const [platform, arch, name, kind] of cases) {
    test(`${platform}/${arch} -> ${name ?? 'no standalone build (PyPI only)'}`, () => {
      const a = standaloneAssetFor(platform, arch);
      assert.strictEqual(a?.name, name);
      assert.strictEqual(a?.kind, kind);
    });
  }
  test('the Windows installer is never used (running a downloaded installer is not "no side effects")', () => {
    for (const arch of ['x64', 'arm64']) {
      assert.ok(!/setup\.exe$/.test(standaloneAssetFor('win32', arch)!.name));
    }
  });
  test('Windows executable lives inside the portable zip layout published by SecretShield', () => {
    assert.strictEqual(standaloneAssetFor('win32', 'x64')!.executable, 'secretshield/secretshield.exe');
  });
  test('pip requirement matches the extension minimum supported CLI version; Python minimum matches PyPI metadata', () => {
    assert.strictEqual(PIP_REQUIREMENT, `secretshield>=${MIN_VERSION.raw}`);
    assert.deepStrictEqual([...MIN_PYTHON], [3, 10]);
  });
});
