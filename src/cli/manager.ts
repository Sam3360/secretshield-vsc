import * as os from 'os';
import { Emitter } from '../utils/emitter';
import { CancelledError, ScannerError } from '../utils/types';
import { realFs, resolveExecutable, ResolveSource, ResolverFs } from './resolver';
import { SecretShieldCli } from './secretshield';
import { Capabilities, capabilitiesOf, isCompatible, MIN_VERSION, Version } from './version';
import { RunFn, runProcess } from './runner';

export type InstallState =
  | { kind: 'unknown' }
  | { kind: 'checking' }
  | { kind: 'ready'; path: string; source: ResolveSource; version: Version; capabilities: Capabilities }
  | { kind: 'missing'; message: string; searched: string[] }
  | { kind: 'invalid-setting'; message: string }
  | { kind: 'incompatible'; path: string; source: ResolveSource; version: Version; message: string }
  | { kind: 'error'; path: string; source: ResolveSource; message: string };

export interface ManagerDeps {
  getConfigured(): string;
  /** Path recorded by the extension's own setup (see src/setup), if any. */
  getManaged?(): string | undefined;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  fs?: ResolverFs;
  run?: RunFn;
}

/** Finds the SecretShield executable, checks its version, and hands out a ready CLI client. */
export class CliManager {
  state: InstallState = { kind: 'unknown' };
  private cli: SecretShieldCli | undefined;
  private readonly emitter = new Emitter<InstallState>();
  readonly onDidChange = this.emitter.event;
  private generation = 0;

  constructor(private readonly deps: ManagerDeps) {}

  async refresh(signal?: AbortSignal): Promise<InstallState> {
    const gen = ++this.generation;
    this.set({ kind: 'checking' }, gen, undefined);
    const res = await resolveExecutable({
      configured: this.deps.getConfigured(),
      managed: this.deps.getManaged?.(),
      platform: this.deps.platform ?? process.platform,
      env: this.deps.env ?? process.env,
      homedir: this.deps.homedir ?? os.homedir(),
      fs: this.deps.fs ?? realFs
    });
    if (!res.ok) {
      return this.set(
        res.reason === 'invalid-setting' ? { kind: 'invalid-setting', message: res.message } : { kind: 'missing', message: res.message, searched: res.searched },
        gen,
        undefined
      );
    }
    const cli = new SecretShieldCli(res.path, this.deps.run ?? runProcess);
    try {
      const version = await cli.version(signal);
      if (!isCompatible(version)) {
        return this.set(
          {
            kind: 'incompatible',
            path: res.path,
            source: res.source,
            version,
            message: `SecretShield ${version.raw} is too old. This extension needs ${MIN_VERSION.raw} or newer (SARIF output with exact columns). Upgrade with: pip install --upgrade secretshield`
          },
          gen,
          undefined
        );
      }
      return this.set({ kind: 'ready', path: res.path, source: res.source, version, capabilities: capabilitiesOf(version) }, gen, cli);
    } catch (e) {
      if (e instanceof CancelledError) {
        throw e;
      }
      const msg = e instanceof ScannerError ? e.message : (e as Error).message;
      return this.set({ kind: 'error', path: res.path, source: res.source, message: msg }, gen, undefined);
    }
  }

  private set(s: InstallState, gen: number, cli: SecretShieldCli | undefined): InstallState {
    if (gen !== this.generation) {
      return this.state; // a newer refresh superseded this one
    }
    this.state = s;
    this.cli = cli;
    this.emitter.fire(s);
    return s;
  }

  get ready(): boolean {
    return this.state.kind === 'ready';
  }

  /** The CLI client, or a ScannerError('not-installed') explaining what is wrong. */
  require(): SecretShieldCli {
    if (this.state.kind === 'ready' && this.cli) {
      return this.cli;
    }
    throw new ScannerError('not-installed', describeInstallProblem(this.state));
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

export function describeInstallProblem(s: InstallState): string {
  switch (s.kind) {
    case 'missing':
      return s.message + ' Install it with "pip install secretshield" or download a release, or set secretshield.executablePath.';
    case 'invalid-setting':
    case 'incompatible':
    case 'error':
      return s.message;
    case 'checking':
      return 'SecretShield is still being located. Try again in a moment.';
    default:
      return 'SecretShield has not been checked yet.';
  }
}
