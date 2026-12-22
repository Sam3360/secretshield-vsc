import * as crypto from 'crypto';
import * as fs from 'fs';
import { SetupError } from '../../src/setup/errors';
import { assertUrlAllowed, DownloadOptions, HttpClient, RequestOptions, STRICT_POLICY } from '../../src/setup/httpClient';

export interface Route {
  status?: number;
  text?: string;
  body?: Buffer;
  /** For redirectTarget(): where the URL redirects. */
  redirect?: string;
  error?: Error;
  /** Pretend the transfer takes this long (honours cancellation). */
  delayMs?: number;
  /** Declare this many bytes but deliver the body (simulates a cut connection). */
  truncate?: boolean;
}

/** In-memory HttpClient. It applies the same URL policy as the real client, so code that builds a bad URL fails here too. */
export class FakeHttp implements HttpClient {
  readonly routes = new Map<string, Route>();
  readonly requests: string[] = [];

  route(url: string, r: Route): this {
    this.routes.set(url, r);
    return this;
  }

  private find(url: string): Route {
    assertUrlAllowed(url, STRICT_POLICY);
    this.requests.push(url);
    const r = this.routes.get(url);
    if (!r) {
      throw new SetupError('network', `No route for ${url}`);
    }
    if (r.error) {
      throw r.error;
    }
    return r;
  }

  private async wait(r: Route, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new SetupError('cancelled', 'Setup was cancelled.');
    }
    if (!r.delayMs) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, r.delayMs);
      signal?.addEventListener('abort', () => {
        clearTimeout(t);
        reject(new SetupError('cancelled', 'Setup was cancelled.'));
      });
    });
  }

  async getText(url: string, o: RequestOptions) {
    const r = this.find(url);
    await this.wait(r, o.signal);
    const text = r.text ?? r.body?.toString('utf8') ?? '';
    if (Buffer.byteLength(text) > o.maxBytes) {
      throw new SetupError('too-large', 'The response was larger than expected.');
    }
    return { status: r.status ?? 200, text, url };
  }

  async download(url: string, dest: string, o: DownloadOptions) {
    const r = this.find(url);
    await this.wait(r, o.signal);
    if ((r.status ?? 200) !== 200) {
      throw new SetupError('http-status', `The download server answered HTTP ${r.status}.`);
    }
    const body = r.body ?? Buffer.from(r.text ?? '');
    if (body.length > o.maxBytes) {
      throw new SetupError('too-large', 'The file is larger than the extension is willing to download.');
    }
    if (r.truncate) {
      throw new SetupError('truncated', 'The download was incomplete.');
    }
    fs.writeFileSync(dest, body, { flag: 'wx', mode: 0o600 });
    o.onProgress?.(body.length, body.length);
    return { sha256: crypto.createHash('sha256').update(body).digest('hex'), bytes: body.length, url };
  }

  async redirectTarget(url: string): Promise<string | undefined> {
    const r = this.find(url);
    return r.redirect;
  }
}

export const sha256 = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
