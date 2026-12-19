import { spawn, execFile, ChildProcess } from 'child_process';
import { ScannerError } from '../utils/types';

export interface RunOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  signal?: AbortSignal;
}

export interface RunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
}

export type RunFn = (opts: RunOptions) => Promise<RunResult>;

export const DEFAULT_MAX_STDOUT = 64 * 1024 * 1024;
const DEFAULT_MAX_STDERR = 256 * 1024;

/** Kill a process and its children (PyInstaller one-file builds run the program in a child process). */
export function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) {
    return;
  }
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => undefined);
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/**
 * Run a program asynchronously. Never uses a shell, so arguments cannot be interpreted as shell syntax.
 * Resolves (never rejects) for process outcomes, including cancellation, timeout and non-zero exit;
 * rejects with ScannerError('spawn-failed') only when the program cannot be started at all.
 */
export const runProcess: RunFn = (opts) =>
  new Promise<RunResult>((resolve, reject) => {
    const maxOut = opts.maxStdoutBytes ?? DEFAULT_MAX_STDOUT;
    const maxErr = opts.maxStderrBytes ?? DEFAULT_MAX_STDERR;
    if (opts.signal?.aborted) {
      resolve({ exitCode: null, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: true, truncated: false });
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(opts.command, opts.args, {
        cwd: opts.cwd,
        env: { ...(opts.env ?? process.env), PYTHONIOENCODING: 'utf-8' },
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (e) {
      reject(new ScannerError('spawn-failed', `Could not start SecretShield: ${(e as Error).message}`));
      return;
    }

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let cancelled = false;
    let truncated = false;
    let settled = false;

    const finish = (r: RunResult) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };

    const onAbort = () => {
      cancelled = true;
      killTree(child);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(child);
        }, opts.timeoutMs)
      : undefined;

    child.stdout!.on('data', (b: Buffer) => {
      outBytes += b.length;
      if (outBytes > maxOut) {
        if (!truncated) {
          truncated = true;
          killTree(child);
        }
        return;
      }
      out.push(b);
    });
    child.stderr!.on('data', (b: Buffer) => {
      if (errBytes < maxErr) {
        errBytes += b.length;
        err.push(b);
      }
    });
    child.on('error', (e: NodeJS.ErrnoException) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      opts.signal?.removeEventListener('abort', onAbort);
      reject(new ScannerError('spawn-failed', `Could not start SecretShield (${e.code ?? e.message}).`, e.message));
    });
    child.on('close', (code, sig) => {
      finish({
        exitCode: code,
        signal: sig,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
        cancelled,
        truncated
      });
    });
  });
