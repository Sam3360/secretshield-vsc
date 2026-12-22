import { HttpClient } from './httpClient';
import { CHECKSUM_ASSET, RELEASE_OWNER, RELEASE_REPO } from './platform';
import { SetupError } from './errors';

export interface ReleaseAsset {
  name: string;
  url: string;
  size?: number;
  /** SHA-256 reported by GitHub's release API for this asset (independent of the SHA256SUMS.txt file). */
  apiSha256?: string;
}

export interface ReleaseInfo {
  tag: string;
  /** The tag without its leading "v". */
  version: string;
  assets: Map<string, ReleaseAsset>;
  source: 'api' | 'redirect';
}

const TAG = /^v(\d+\.\d+\.\d+)$/;
const SHA256 = /^[0-9a-f]{64}$/;
const API_LATEST = `https://api.github.com/repos/${RELEASE_OWNER}/${RELEASE_REPO}/releases/latest`;
const PAGE_LATEST = `https://github.com/${RELEASE_OWNER}/${RELEASE_REPO}/releases/latest`;

export const downloadUrl = (tag: string, name: string): string => `https://github.com/${RELEASE_OWNER}/${RELEASE_REPO}/releases/download/${tag}/${encodeURIComponent(name)}`;

/** Names SecretShield publishes (from its standalone/build.py). Used for the redirect fallback, which has no asset list. */
const KNOWN_ASSETS = ['secretshield-windows-x64-portable.zip', 'secretshield-linux-x64', 'secretshield-macos-arm64', 'secretshield-macos-x64', CHECKSUM_ASSET];

interface Ctl {
  signal?: AbortSignal;
}

/**
 * Find the newest published SecretShield release.
 *  1. GitHub's release API (gives the asset list and a SHA-256 digest per asset).
 *  2. If the API is unavailable (offline, rate-limited, blocked), the public `/releases/latest` redirect
 *     reveals the tag, and the well-known asset names are used; the checksum file is then the only digest source.
 * Download URLs are always rebuilt from the tag and the project coordinates rather than trusted from the API.
 */
export async function resolveLatestRelease(http: HttpClient, ctl: Ctl = {}): Promise<ReleaseInfo> {
  let apiError: unknown;
  try {
    const r = await http.getText(API_LATEST, { signal: ctl.signal, maxBytes: 2 * 1024 * 1024, headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } });
    if (r.status === 200) {
      return parseApiRelease(r.text);
    }
    apiError = new SetupError('http-status', `GitHub's release API answered HTTP ${r.status}.`);
  } catch (e) {
    if (e instanceof SetupError && (e.kind === 'cancelled' || e.kind === 'blocked-url')) {
      throw e;
    }
    apiError = e;
  }
  try {
    const target = await http.redirectTarget(PAGE_LATEST, { signal: ctl.signal });
    const m = target && new RegExp(`^https://github\\.com/${RELEASE_OWNER}/${RELEASE_REPO}/releases/tag/(v\\d+\\.\\d+\\.\\d+)$`).exec(target);
    if (m) {
      return fromTag(m[1], undefined, 'redirect');
    }
  } catch (e) {
    if (e instanceof SetupError && e.kind === 'cancelled') {
      throw e;
    }
  }
  throw new SetupError('release-unavailable', 'Could not find the latest SecretShield release on GitHub. Check your internet connection.', apiError instanceof Error ? apiError.message : undefined);
}

function fromTag(tag: string, apiAssets: Array<{ name: string; size?: number; sha?: string }> | undefined, source: 'api' | 'redirect'): ReleaseInfo {
  const m = TAG.exec(tag);
  if (!m) {
    throw new SetupError('release-unavailable', 'The latest release has an unexpected tag name.');
  }
  const assets = new Map<string, ReleaseAsset>();
  const names = apiAssets ? apiAssets.map((a) => a.name) : KNOWN_ASSETS;
  for (const name of names) {
    const meta = apiAssets?.find((a) => a.name === name);
    assets.set(name, { name, url: downloadUrl(tag, name), size: meta?.size, apiSha256: meta?.sha });
  }
  return { tag, version: m[1], assets, source };
}

export function parseApiRelease(text: string): ReleaseInfo {
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    throw new SetupError('release-unavailable', 'GitHub returned an unreadable release description.');
  }
  if (!j || typeof j.tag_name !== 'string' || !Array.isArray(j.assets) || j.draft === true || j.prerelease === true) {
    throw new SetupError('release-unavailable', 'GitHub returned an unexpected release description.');
  }
  const assets: Array<{ name: string; size?: number; sha?: string }> = [];
  for (const a of j.assets) {
    if (!a || typeof a.name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(a.name)) {
      continue;
    }
    const digest = typeof a.digest === 'string' && a.digest.startsWith('sha256:') ? a.digest.slice(7).toLowerCase() : undefined;
    assets.push({ name: a.name, size: typeof a.size === 'number' ? a.size : undefined, sha: digest && SHA256.test(digest) ? digest : undefined });
  }
  return fromTag(j.tag_name, assets, 'api');
}

/** Parse `sha256sum` output ("<64 hex>  <name>"). Rejects names containing path separators and conflicting duplicates. */
export function parseSha256Sums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    const m = /^([0-9a-fA-F]{64}) [ *]([^/\\\0]+)$/.exec(line);
    if (!m || m[2] === '.' || m[2] === '..') {
      throw new SetupError('checksum-missing', 'The release checksum file is malformed.');
    }
    const digest = m[1].toLowerCase();
    const prev = out.get(m[2]);
    if (prev !== undefined && prev !== digest) {
      throw new SetupError('checksum-mismatch', 'The release checksum file lists conflicting digests for one file.');
    }
    out.set(m[2], digest);
  }
  return out;
}

/**
 * The digest a downloaded asset must have. It comes from SHA256SUMS.txt, and if GitHub's API also reports a digest
 * for the asset the two must agree.
 */
export function expectedDigest(release: ReleaseInfo, sums: Map<string, string>, assetName: string): string {
  const fromFile = sums.get(assetName);
  if (!fromFile) {
    throw new SetupError('checksum-missing', `The release checksum file has no entry for ${assetName}, so it cannot be verified.`);
  }
  const fromApi = release.assets.get(assetName)?.apiSha256;
  if (fromApi && fromApi !== fromFile) {
    throw new SetupError('checksum-mismatch', `The checksum file and GitHub disagree about ${assetName}. Nothing was installed.`);
  }
  return fromFile;
}
