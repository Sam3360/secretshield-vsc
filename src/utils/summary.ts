import { Finding } from './types';

/** A one-line description of a finding that is safe to paste anywhere: it never contains the secret. */
export function sanitizedSummary(f: Pick<Finding, 'file' | 'fsPath' | 'startLine' | 'startColumn' | 'ruleId' | 'level' | 'message'>, relPath?: string): string {
  const loc = `${relPath ?? f.file}:${f.startLine}:${f.startColumn}`;
  return `${loc} [${f.ruleId}] (${f.level}) ${f.message}`;
}
