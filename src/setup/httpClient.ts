import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import { SetupError } from './errors';

/**
 * The ONLY module of the extension that talks to the network (enforced by a test). It is used only after the
 * user agrees to set up the SecretShield CLI, only over HTTPS, and only to the hosts below, which are what GitHub
 * uses to serve release metadata and release assets.
 */
export const ALLOWED_HOSTS = ['github.com', 'api.github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'] as const;

export interface HttpPolicy {
  allowedHosts: readonly string[];
  /** For tests only: permit plain http to loopback addresses. Production never sets this. */
  allowInsecureLoopback?: boolean;
}

export const STRICT_POLICY: HttpPolicy = { allowedHosts: ALLOWED_HOSTS };

export interface RequestOptions {
  signal?: AbortSignal;
  maxBytes: number;
  /** Abort if the connection is idle this long. */
  idleTimeoutMs?: number;
  /** Abort if the whole transfer takes longer than this. */
  totalTimeoutMs?: number;
  headers?: Record<string, string>;
}

export interface DownloadOptions extends RequestOptions {
  onProgress?(received: number, total: number | undefined): void;
}

export interface HttpClient {
  getText(url: string, opts: RequestOptions): Promise<{ status: number; text: string; url: string }>;
  /** Stream a file to `dest` (created exclusively, mode 0600), hashing as it goes. Throws unless the status is 200. */
  download(url: string, dest: string, opts: DownloadOptions): Promise<{ sha256: string; bytes: number; url: string }>;
  /** Return the Location a URL redirects to, without following it. */
  redirectTarget(url: string, opts: Pick<RequestOptions, 'signal' | 'idleTimeoutMs'>): Promise<string | undefined>;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const MAX_REDIRECTS = 5;

/** Throws SetupError('blocked-url') unless the URL is allowed by the policy. Exported for tests. */
export function assertUrlAllowed(raw: string, policy: HttpPolicy): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new SetupError('blocked-url', 'Refusing to use a malformed URL.');
  }
  const host = u.hostname.toLowerCase();
  const loopbackHttp = policy.allowInsecureLoopback === true && u.protocol === 'http:' && LOOPBACK.has(host);
  if (u.protocol !== 'https:' && !loopbackHttp) {
    throw new SetupError('blocked-url', `Refusing a non-HTTPS URL (${u.protocol.replace(':', '')}).`);
  }
  if (u.username || u.password) {
    throw new SetupError('blocked-url', 'Refusing a URL that contains credentials.');
  }
  if (!loopbackHttp && u.port && u.port !== '443') {
    throw new SetupError('blocked-url', 'Refusing a URL with a non-standard port.');
  }
  if (!policy.allowedHosts.includes(host)) {
    throw new SetupError('blocked-url', `Refusing to contact ${host}: it is not one of the hosts SecretShield setup is allowed to use.`);
  }
  return u;
}

interface Opened {
  res: http.IncomingMessage;
  url: string;
  req: http.ClientRequest;
}

export class HttpsClient implements HttpClient {
  constructor(private readonly policy: HttpPolicy = STRICT_POLICY) {}

  private open(raw: string, o: Pick<RequestOptions, 'signal' | 'idleTimeoutMs' | 'headers'>, follow: boolean, redirects = 0): Promise<Opened> {
    return new Promise<Opened>((resolve, reject) => {
      let u: URL;
      try {
        u = assertUrlAllowed(raw, this.policy);
      } catch (e) {
        reject(e);
        return;
      }
      if (o.signal?.aborted) {
        reject(new SetupError('cancelled', 'Setup was cancelled.'));
        return;
      }
      const lib = u.protocol === 'https:' ? https : http;
      const req = lib.request(
        u,
        { method: 'GET', headers: { 'User-Agent': 'secretshield-vsc-setup', Accept: '*/*', ...o.headers }, timeout: o.idleTimeoutMs ?? 30_000 },
        (res) => {
          const status = res.statusCode ?? 0;
          const loc = res.headers.location;
          if (follow && status >= 300 && status < 400 && loc) {
            res.resume();
            if (redirects >= MAX_REDIRECTS) {
              reject(new SetupError('blocked-url', 'Too many redirects.'));
              return;
            }
            let next: string;
            try {
              next = new URL(loc, u).toString();
            } catch {
              reject(new SetupError('blocked-url', 'A redirect pointed at a malformed URL.'));
              return;
            }
            // The next hop is re-validated against the same policy: an allowed host cannot bounce us elsewhere.
            this.open(next, o, follow, redirects + 1).then(resolve, reject);
            return;
          }
          resolve({ res, url: u.toString(), req });
        }
      );
      const onAbort = () => req.destroy(new SetupError('cancelled', 'Setup was cancelled.'));
      o.signal?.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => o.signal?.removeEventListener('abort', onAbort));
      req.on('timeout', () => req.destroy(new SetupError('network', 'The connection timed out.')));
      req.on('error', (e) => reject(e instanceof SetupError ? e : new SetupError('network', `Network error: ${(e as NodeJS.ErrnoException).code ?? e.message}`, e.message)));
      req.end();
    });
  }

  async getText(url: string, opts: RequestOptions) {
    const { res, url: finalUrl, req } = await this.open(url, opts, true);
    const status = res.statusCode ?? 0;
    const chunks: Buffer[] = [];
    let size = 0;
    const deadline = this.deadline(req, opts);
    try {
      await new Promise<void>((resolve, reject) => {
        res.on('data', (b: Buffer) => {
          size += b.length;
          if (size > opts.maxBytes) {
            reject(new SetupError('too-large', 'The response was larger than expected.'));
            req.destroy();
            return;
          }
          chunks.push(b);
        });
        res.on('end', resolve);
        const fail = (e: unknown) => reject(opts.signal?.aborted ? new SetupError('cancelled', 'Setup was cancelled.') : e instanceof SetupError ? e : new SetupError('network', `Network error: ${(e as Error).message}`));
        res.on('error', fail);
        res.on('aborted', () => fail(new SetupError('network', 'The connection was closed early.')));
      });
    } finally {
      deadline();
    }
    return { status, text: Buffer.concat(chunks).toString('utf8'), url: finalUrl };
  }

  async download(url: string, dest: string, opts: DownloadOptions) {
    const { res, url: finalUrl, req } = await this.open(url, opts, true);
    const status = res.statusCode ?? 0;
    if (status !== 200) {
      res.resume();
      throw new SetupError('http-status', `The download server answered HTTP ${status}.`);
    }
    const lenHeader = Number(res.headers['content-length']);
    const total = Number.isFinite(lenHeader) && lenHeader > 0 ? lenHeader : undefined;
    if (total !== undefined && total > opts.maxBytes) {
      res.resume();
      req.destroy();
      throw new SetupError('too-large', 'The file is larger than the extension is willing to download.');
    }
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(dest, { flags: 'wx', mode: 0o600 });
    let bytes = 0;
    let lastReport = 0;
    const deadline = this.deadline(req, opts);
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = (e: unknown) => {
          out.destroy();
          req.destroy();
          // A user cancellation must be reported as such, whatever the aborted connection reports on its way out.
          reject(opts.signal?.aborted ? new SetupError('cancelled', 'Setup was cancelled.') : e instanceof SetupError ? e : new SetupError('network', `Network error: ${(e as Error).message}`));
        };
        res.on('data', (b: Buffer) => {
          bytes += b.length;
          if (bytes > opts.maxBytes) {
            fail(new SetupError('too-large', 'The download exceeded the size limit and was stopped.'));
            return;
          }
          hash.update(b);
          if (!out.write(b)) {
            res.pause();
            out.once('drain', () => res.resume());
          }
          const now = Date.now();
          if (opts.onProgress && now - lastReport > 150) {
            lastReport = now;
            opts.onProgress(bytes, total);
          }
        });
        res.on('error', fail);
        res.on('aborted', () => fail(new SetupError('truncated', 'The connection was closed before the download finished.')));
        out.on('error', fail);
        res.on('end', () => out.end(() => resolve()));
      });
    } catch (e) {
      await fs.promises.rm(dest, { force: true }).catch(() => undefined);
      throw e;
    } finally {
      deadline();
    }
    if (total !== undefined && bytes !== total) {
      await fs.promises.rm(dest, { force: true }).catch(() => undefined);
      throw new SetupError('truncated', 'The download was incomplete.');
    }
    opts.onProgress?.(bytes, total);
    return { sha256: hash.digest('hex'), bytes, url: finalUrl };
  }

  async redirectTarget(url: string, opts: Pick<RequestOptions, 'signal' | 'idleTimeoutMs'>): Promise<string | undefined> {
    const { res, req, url: u } = await this.open(url, opts, false);
    res.resume();
    req.destroy();
    const status = res.statusCode ?? 0;
    const loc = res.headers.location;
    if (status >= 300 && status < 400 && loc) {
      return new URL(loc, u).toString();
    }
    return undefined;
  }

  private deadline(req: http.ClientRequest, o: RequestOptions): () => void {
    const t = setTimeout(() => req.destroy(new SetupError('network', 'The transfer took too long and was stopped.')), o.totalTimeoutMs ?? 10 * 60_000);
    return () => clearTimeout(t);
  }
}
