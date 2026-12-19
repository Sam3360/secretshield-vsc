import { RunFn, runProcess } from './runner';
import { Version, parseVersionOutput } from './version';
import { parseSarif } from '../scanning/resultParser';
import { CancelledError, ParsedScan, ScannerError } from '../utils/types';

export interface ScanRequest {
  /** Directory the CLI runs in. SecretShield reads secretshield.toml, .secretshieldignore, rules and the baseline from here. */
  cwd: string;
  /** Path relative to cwd ("." for everything). */
  target: string;
  excludePatterns: string[];
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface ScanOutcome extends ParsedScan {
  exitCode: number;
  /** Non-fatal messages SecretShield wrote to stderr (e.g. an invalid custom rule). */
  warnings: string[];
  durationMs: number;
}

const MAX_WARNING_LINES = 20;

function cleanLines(s: string): string[] {
  return s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => (l.length > 400 ? l.slice(0, 400) + '…' : l))
    .slice(0, MAX_WARNING_LINES);
}

/** Thin, argument-safe wrapper around the SecretShield command line. No detection logic lives here. */
export class SecretShieldCli {
  constructor(
    public readonly executable: string,
    private readonly run: RunFn = runProcess
  ) {}

  async version(signal?: AbortSignal): Promise<Version> {
    const r = await this.run({ command: this.executable, args: ['--version'], timeoutMs: 30_000, signal });
    if (r.cancelled) {
      throw new CancelledError();
    }
    if (r.timedOut) {
      throw new ScannerError('timeout', 'Timed out waiting for "secretshield --version".');
    }
    const v = parseVersionOutput(r.stdout);
    if (r.exitCode !== 0 || !v) {
      throw new ScannerError(
        'scanner-error',
        'This program did not identify itself as SecretShield. Check secretshield.executablePath.',
        cleanLines(r.stdout + '\n' + r.stderr).join('\n')
      );
    }
    return v;
  }

  static buildScanArgs(req: Pick<ScanRequest, 'target' | 'excludePatterns'>, extra: string[] = []): string[] {
    // `--exclude=<value>` keeps a value that starts with "-" from being read as an option; `--` ends option parsing.
    return ['scan', '--format', 'sarif', ...req.excludePatterns.map((p) => `--exclude=${p}`), ...extra, '--', req.target];
  }

  /** Run a scan and return parsed SARIF findings. Exit code 1 means "findings present", not failure. */
  async scan(req: ScanRequest): Promise<ScanOutcome> {
    const started = Date.now();
    const r = await this.run({
      command: this.executable,
      args: SecretShieldCli.buildScanArgs(req),
      cwd: req.cwd,
      timeoutMs: req.timeoutMs,
      signal: req.signal
    });
    if (r.cancelled) {
      throw new CancelledError();
    }
    if (r.timedOut) {
      throw new ScannerError('timeout', `The scan did not finish within ${Math.round(req.timeoutMs / 1000)} seconds and was stopped.`);
    }
    if (r.truncated) {
      throw new ScannerError('output-too-large', 'SecretShield produced more output than the extension will accept; the scan was stopped.');
    }
    if (r.signal || r.exitCode === null) {
      throw new ScannerError('crashed', `SecretShield was terminated unexpectedly${r.signal ? ` (${r.signal})` : ''}.`, cleanLines(r.stderr).join('\n'));
    }
    if (r.exitCode !== 0 && r.exitCode !== 1) {
      throw new ScannerError('scanner-error', `SecretShield reported an error (exit code ${r.exitCode}).`, cleanLines(r.stderr).join('\n'));
    }
    let parsed: ParsedScan;
    try {
      parsed = parseSarif(r.stdout);
    } catch (e) {
      // Exit code 1 is shared by "findings" and "no such path"; an empty/invalid body means the latter or a crash.
      if (e instanceof ScannerError) {
        throw new ScannerError(e.kind, e.message, cleanLines(r.stderr).join('\n') || e.detail);
      }
      throw e;
    }
    if (r.exitCode === 1 && parsed.findings.length === 0) {
      throw new ScannerError('invalid-output', 'SecretShield reported findings (exit code 1) but none could be read from its output.');
    }
    return { ...parsed, exitCode: r.exitCode, warnings: cleanLines(r.stderr), durationMs: Date.now() - started };
  }

  /** `scan --baseline`: overwrites .secretshield-baseline.json in cwd. Callers must confirm with the user first. */
  async writeBaseline(cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<{ findingCount?: number; message: string }> {
    const r = await this.run({ command: this.executable, args: ['scan', '--baseline', '--', '.'], cwd, timeoutMs, signal });
    if (r.cancelled) {
      throw new CancelledError();
    }
    if (r.timedOut) {
      throw new ScannerError('timeout', 'Creating the baseline timed out.');
    }
    if (r.exitCode !== 0) {
      throw new ScannerError('scanner-error', `SecretShield could not write the baseline (exit code ${r.exitCode}).`, cleanLines(r.stdout + '\n' + r.stderr).join('\n'));
    }
    const m = /\((\d+) finding\(s\)\)/.exec(r.stdout);
    return { findingCount: m ? Number(m[1]) : undefined, message: cleanLines(r.stdout).join('\n') };
  }

  /** Have SecretShield write a SARIF report itself (`--output`). The caller has already confirmed any overwrite. */
  async exportSarif(req: ScanRequest, destination: string): Promise<{ findingCount?: number }> {
    const r = await this.run({
      command: this.executable,
      args: ['scan', '--format', 'sarif', `--output=${destination}`, ...req.excludePatterns.map((p) => `--exclude=${p}`), '--', req.target],
      cwd: req.cwd,
      timeoutMs: req.timeoutMs,
      signal: req.signal
    });
    if (r.cancelled) {
      throw new CancelledError();
    }
    if (r.timedOut) {
      throw new ScannerError('timeout', 'The export timed out.');
    }
    if (r.exitCode !== 0 && r.exitCode !== 1) {
      throw new ScannerError('scanner-error', `SecretShield could not write the SARIF report (exit code ${r.exitCode}).`, cleanLines(r.stderr).join('\n'));
    }
    const m = /written to .*\((\d+) finding\(s\)\)/.exec(r.stdout);
    if (!m) {
      throw new ScannerError('scanner-error', 'SecretShield did not confirm that the SARIF report was written.', cleanLines(r.stderr + '\n' + r.stdout).join('\n'));
    }
    return { findingCount: Number(m[1]) };
  }
}
