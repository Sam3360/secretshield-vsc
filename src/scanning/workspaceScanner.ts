import { SecretShieldCli, ScanOutcome } from '../cli/secretshield';

export interface FolderScanOptions {
  /** Workspace folder: the CLI runs here so it finds secretshield.toml, ignore files, rules and the baseline. */
  folder: string;
  /** Path relative to `folder` ("." for the whole folder). */
  target: string;
  excludePatterns: string[];
  timeoutMs: number;
  signal?: AbortSignal;
}

/** Scan a workspace folder (or a sub-path) on disk using the CLI's own file walk and ignore rules. */
export function scanFolder(cli: SecretShieldCli, o: FolderScanOptions): Promise<ScanOutcome> {
  return cli.scan({ cwd: o.folder, target: o.target, excludePatterns: o.excludePatterns, timeoutMs: o.timeoutMs, signal: o.signal });
}
