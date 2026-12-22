import * as fs from 'fs';
import * as nodePath from 'path';
import { SetupError } from './errors';
import { HttpClient } from './httpClient';
import { CHECKSUM_ASSET, StandaloneAsset } from './platform';
import { expectedDigest, parseSha256Sums, ReleaseInfo } from './release';
import { extractZip } from './zip';

export interface StandaloneDeps {
  http: HttpClient;
  storageDir: string;
  signal?: AbortSignal;
  log(line: string): void;
  progress(message: string, fraction?: number): void;
}

export interface StandaloneInstall {
  exe: string;
  dir: string;
}

const MAX_ASSET_BYTES = 150 * 1024 * 1024;

/**
 * Download one release asset, prove it is the file the project published, and unpack it into a private directory.
 * Order matters: nothing is unpacked, moved into place or made executable until the SHA-256 of the exact bytes
 * received matches SHA256SUMS.txt (and GitHub's own digest for the asset, when GitHub reports one).
 */
export async function installStandalone(release: ReleaseInfo, asset: StandaloneAsset, d: StandaloneDeps): Promise<StandaloneInstall> {
  const sumsAsset = release.assets.get(CHECKSUM_ASSET);
  const file = release.assets.get(asset.name);
  if (!file) {
    throw new SetupError('release-unavailable', `Release ${release.tag} has no build for this platform (${asset.name}).`);
  }
  if (!sumsAsset) {
    throw new SetupError('checksum-missing', `Release ${release.tag} has no ${CHECKSUM_ASSET}, so the download cannot be verified. Nothing was installed.`);
  }
  await fs.promises.mkdir(d.storageDir, { recursive: true });
  const tmp = await fs.promises.mkdtemp(nodePath.join(d.storageDir, 'tmp-'));
  const dir = nodePath.join(d.storageDir, `standalone-${release.version}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    d.progress('Reading the release checksums…');
    const sums = await d.http.getText(sumsAsset.url, { signal: d.signal, maxBytes: 64 * 1024 });
    if (sums.status !== 200) {
      throw new SetupError('checksum-missing', `Could not read ${CHECKSUM_ASSET} (HTTP ${sums.status}). Nothing was installed.`);
    }
    const expected = expectedDigest(release, parseSha256Sums(sums.text), asset.name);

    d.progress(`Downloading SecretShield ${release.version} for ${asset.label}…`, 0);
    const downloaded = nodePath.join(tmp, asset.name);
    const got = await d.http.download(file.url, downloaded, {
      signal: d.signal,
      maxBytes: MAX_ASSET_BYTES,
      onProgress: (received, total) => d.progress(`Downloading SecretShield ${release.version}…`, total ? received / total : undefined)
    });
    if (got.sha256 !== expected) {
      await fs.promises.rm(downloaded, { force: true });
      throw new SetupError('checksum-mismatch', `The downloaded file does not match the published SHA-256 checksum, so it was discarded and nothing was installed.`, `expected ${expected}, got ${got.sha256}`);
    }
    d.log(`SHA-256 verified for ${asset.name}: ${got.sha256}`);
    d.progress('Checksum verified. Unpacking…');

    if (asset.kind === 'zip') {
      extractZip(downloaded, dir);
    } else {
      await fs.promises.mkdir(dir, { recursive: false, mode: 0o700 });
      await fs.promises.copyFile(downloaded, nodePath.join(dir, asset.executable));
      await fs.promises.chmod(nodePath.join(dir, asset.executable), 0o755);
    }
    const exe = nodePath.join(dir, ...asset.executable.split('/'));
    if (!fs.existsSync(exe)) {
      throw new SetupError('extract-failed', 'The downloaded package does not contain the SecretShield program.');
    }
    return { exe, dir };
  } catch (e) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    throw e;
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
}
