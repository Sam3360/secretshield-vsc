export interface Version {
  major: number;
  minor: number;
  patch: number;
  raw: string;
}

/** Oldest SecretShield with `--format sarif` that reports exact columns (verified from the git tags). */
export const MIN_VERSION: Version = { major: 0, minor: 10, patch: 0, raw: '0.10.0' };
/** First release that honours `secretshield:ignore` comments. */
export const INLINE_IGNORE_VERSION: Version = { major: 0, minor: 13, patch: 1, raw: '0.13.1' };

/** Parse the output of `secretshield --version`, which is "secretshield X.Y.Z". */
export function parseVersionOutput(output: string): Version | undefined {
  const m = /^\s*secretshield\s+v?(\d+)\.(\d+)\.(\d+)([0-9A-Za-z.+-]*)\s*$/m.exec(output);
  if (!m) {
    return undefined;
  }
  return { major: +m[1], minor: +m[2], patch: +m[3], raw: `${m[1]}.${m[2]}.${m[3]}${m[4]}` };
}

export function compareVersions(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

export function isCompatible(v: Version): boolean {
  return compareVersions(v, MIN_VERSION) >= 0;
}

export interface Capabilities {
  inlineIgnore: boolean;
}

export function capabilitiesOf(v: Version): Capabilities {
  return { inlineIgnore: compareVersions(v, INLINE_IGNORE_VERSION) >= 0 };
}
