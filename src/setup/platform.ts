/** Release coordinates of the SecretShield project. These are the only places the extension ever downloads from. */
export const RELEASE_OWNER = 'Sam3360';
export const RELEASE_REPO = 'secretshield';
export const RELEASE_PAGE = `https://github.com/${RELEASE_OWNER}/${RELEASE_REPO}/releases`;
export const CHECKSUM_ASSET = 'SHA256SUMS.txt';

export interface StandaloneAsset {
  /** File name of the release asset (stable, version-less names defined by SecretShield's standalone/build.py). */
  name: string;
  kind: 'binary' | 'zip';
  /** Where the executable ends up, relative to the install directory. */
  executable: string;
  /** Human description, e.g. "Windows (x64)". */
  label: string;
}

/**
 * Which prebuilt SecretShield matches this machine, if any. Names come from SecretShield's ASSET_NAMES.
 * The Windows installer is deliberately not used: running an installer means executing a downloaded program
 * with its own side effects (PATH, registry); the portable zip is extracted and verified instead.
 */
export function standaloneAssetFor(platform: NodeJS.Platform, arch: string): StandaloneAsset | undefined {
  if (platform === 'win32' && (arch === 'x64' || arch === 'arm64')) {
    // arm64 Windows runs the x64 build through Windows' built-in emulation.
    return { name: 'secretshield-windows-x64-portable.zip', kind: 'zip', executable: 'secretshield/secretshield.exe', label: arch === 'arm64' ? 'Windows (x64 build, emulated on ARM)' : 'Windows (x64)' };
  }
  if (platform === 'linux' && arch === 'x64') {
    return { name: 'secretshield-linux-x64', kind: 'binary', executable: 'secretshield', label: 'Linux (x64)' };
  }
  if (platform === 'darwin' && arch === 'arm64') {
    return { name: 'secretshield-macos-arm64', kind: 'binary', executable: 'secretshield', label: 'macOS (Apple silicon)' };
  }
  if (platform === 'darwin' && arch === 'x64') {
    return { name: 'secretshield-macos-x64', kind: 'binary', executable: 'secretshield', label: 'macOS (Intel)' };
  }
  return undefined;
}

/** Oldest Python that can install the current SecretShield (its requires-python is >=3.10). */
export const MIN_PYTHON: readonly [number, number] = [3, 10];
/** Version requirement handed to pip. Equal to the extension's minimum supported CLI version. */
export const PIP_REQUIREMENT = 'secretshield>=0.10.0';
