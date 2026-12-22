import * as path from 'path';
import { SecretShieldCli, ScanOutcome } from '../cli/secretshield';
import { createShadow } from './shadow';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;

export interface FileScanInput {
  fsPath: string;
  /** Current editor contents (saved or not). */
  text: string;
  /** Workspace folder containing the file, if any. */
  workspaceRoot?: string;
}

export interface FileScanOptions {
  excludePatterns: string[];
  timeoutMs: number;
  signal?: AbortSignal;
  onCleanupError?: (msg: string) => void;
}

export interface FileScanResult {
  outcome?: ScanOutcome;
  /** False when SecretShield did not look at the file (unsupported type, binary, or excluded by its ignore rules). */
  scanned: boolean;
  skippedReason?: string;
  /** True when the workspace's SecretShield configuration was applied. */
  usedConfig: boolean;
}

export function relativeTo(root: string | undefined, fsPath: string): string | undefined {
  if (!root) {
    return undefined;
  }
  const rel = path.relative(root, fsPath);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : undefined;
}

/**
 * Scan exactly what is in the editor. The text is written to a private temporary directory at the same
 * relative path, together with SecretShield's configuration, and `scan .` is run there. This matters because
 * `secretshield scan <file>` bypasses ignore rules, and because baseline fingerprints include the file path.
 */
export async function scanDocument(cli: SecretShieldCli, input: FileScanInput, opts: FileScanOptions): Promise<FileScanResult> {
  if (Buffer.byteLength(input.text, 'utf8') > MAX_FILE_BYTES) {
    return { scanned: false, skippedReason: 'The file is larger than 5 MB.', usedConfig: false };
  }
  const rel = relativeTo(input.workspaceRoot, input.fsPath);
  const shadow = await createShadow({
    workspaceRoot: rel ? input.workspaceRoot : undefined,
    relPath: rel ?? path.basename(input.fsPath),
    content: input.text
  });
  try {
    const outcome = await cli.scan({
      cwd: shadow.root,
      target: '.',
      excludePatterns: opts.excludePatterns,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal
    });
    const scanned = (outcome.filesScanned ?? 1) > 0;
    return {
      outcome,
      scanned,
      skippedReason: scanned ? undefined : 'SecretShield skipped this file: its type is not scanned by default, it looks binary, or an ignore rule excludes it.',
      usedConfig: shadow.withConfig
    };
  } finally {
    const err = await shadow.cleanup();
    if (err) {
      opts.onCleanupError?.(err);
    }
  }
}
