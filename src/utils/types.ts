/** Severity as reported by SecretShield's own SARIF rule metadata. */
export type SarifLevel = 'error' | 'warning' | 'note' | 'none';

export interface RuleInfo {
  id: string;
  /** Detector kind as SecretShield names it (e.g. "github_token") or a custom rule's name. */
  kind: string;
  name: string;
  shortDescription?: string;
  fullDescription?: string;
  help?: string;
  helpUri?: string;
  level: SarifLevel;
  securitySeverity?: string;
  precision?: string;
  custom: boolean;
}

/** A finding as parsed from SARIF. Never contains the secret value (SecretShield does not emit it). */
export interface RawFinding {
  /** Path relative to the scan root (forward slashes), or absolute if SecretShield reported a file: URI. */
  file: string;
  ruleId: string;
  kind: string;
  level: SarifLevel;
  message: string;
  /** 1-based, as in SARIF. Columns are UTF-16 code units, the same unit VS Code uses. */
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface ParsedScan {
  findings: RawFinding[];
  rules: Map<string, RuleInfo>;
  filesScanned?: number;
  ignoredByBaseline?: number;
  toolVersion?: string;
}

export interface Finding extends RawFinding {
  /** Unique within this session. */
  id: number;
  /** Absolute file-system path. */
  fsPath: string;
  /** 0-based start/end, kept current as the user edits the file. */
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
}

export type ScanErrorKind =
  | 'not-installed'
  | 'spawn-failed'
  | 'timeout'
  | 'crashed'
  | 'scanner-error'
  | 'invalid-output'
  | 'output-too-large'
  | 'internal';

export class ScannerError extends Error {
  constructor(
    public readonly kind: ScanErrorKind,
    message: string,
    public readonly detail?: string
  ) {
    super(message);
    this.name = 'ScannerError';
  }
}

export class CancelledError extends Error {
  constructor() {
    super('Scan cancelled');
    this.name = 'CancelledError';
  }
}
