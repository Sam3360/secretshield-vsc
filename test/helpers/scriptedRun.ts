import { RunFn, RunOptions, RunResult } from '../../src/cli/runner';

export const result = (over: Partial<RunResult> = {}): RunResult => ({ exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: false, truncated: false, ...over });
export const ok = (stdout = '') => result({ stdout });
export const fail = (exitCode: number, stderr = '', stdout = '') => result({ exitCode, stderr, stdout });

export type Handler = (o: RunOptions) => RunResult | undefined | Promise<RunResult | undefined>;

/** A RunFn that answers from a list of handlers (first non-undefined wins) and records every call. Unknown commands fail like a missing program. */
export class ScriptedRun {
  readonly calls: RunOptions[] = [];
  private readonly handlers: Handler[] = [];

  on(h: Handler): this {
    this.handlers.push(h);
    return this;
  }

  /** Like on(), but takes priority over everything registered so far. */
  prepend(h: Handler): this {
    this.handlers.unshift(h);
    return this;
  }

  /** Match a command (string or predicate) and respond. */
  when(match: string | RegExp | ((o: RunOptions) => boolean), respond: RunResult | ((o: RunOptions) => RunResult | Promise<RunResult>)): this {
    return this.on((o) => {
      const hit = typeof match === 'string' ? o.command === match : match instanceof RegExp ? match.test([o.command, ...o.args].join(' ')) : match(o);
      return hit ? (typeof respond === 'function' ? respond(o) : respond) : undefined;
    });
  }

  readonly run: RunFn = async (o) => {
    this.calls.push(o);
    if (o.signal?.aborted) {
      return result({ exitCode: null, cancelled: true });
    }
    for (const h of this.handlers) {
      const r = await h(o);
      if (r) {
        return r;
      }
    }
    const err = new Error(`ENOENT: no handler for ${o.command}`) as Error & { kind?: string };
    err.kind = 'spawn-failed';
    throw err;
  };

  commands(): string[] {
    return this.calls.map((c) => [c.command, ...c.args].join(' '));
  }
}

/** The probe a Python interpreter answers: version and executable. */
export const pythonProbe = (version: [number, number, number], executable = '/usr/bin/python3') => ok(JSON.stringify([version, executable]) + '\n');
