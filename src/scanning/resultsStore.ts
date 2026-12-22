import * as path from 'path';
import { Emitter } from '../utils/emitter';
import { applyEditsToRange, Edit } from '../utils/ranges';
import { Finding, RawFinding, RuleInfo } from '../utils/types';

export interface ScanSummary {
  scope: 'workspace' | 'file' | 'folder';
  label: string;
  finishedAt: number;
  durationMs: number;
  findingCount: number;
  fileCount: number;
  filesScanned?: number;
  ignoredByBaseline?: number;
  warnings: string[];
  toolVersion?: string;
}

export interface ScannerIssue {
  at: number;
  scope: string;
  message: string;
  detail?: string;
}

export type ScanStatus = { kind: 'idle' } | { kind: 'scanning'; label: string };

export interface StoreChange {
  /** Normalized file keys whose findings changed, or 'all'. */
  files: string[] | 'all';
}

export const fileKey = (fsPath: string, platform: NodeJS.Platform = process.platform): string => {
  const n = path.normalize(fsPath);
  return platform === 'win32' || platform === 'darwin' ? n.toLowerCase() : n;
};

let nextId = 1;

export function toFinding(raw: RawFinding, fsPath: string): Finding {
  return {
    ...raw,
    id: nextId++,
    fsPath,
    range: {
      start: { line: raw.startLine - 1, character: raw.startColumn - 1 },
      end: { line: raw.endLine - 1, character: raw.endColumn - 1 }
    }
  };
}

/** Holds the latest findings (never secret values), summaries and scanner errors. */
export class ResultsStore {
  private byFile = new Map<string, Finding[]>();
  private stale = new Set<string>();
  readonly rules = new Map<string, RuleInfo>();
  summary: ScanSummary | undefined;
  fileSummary: ScanSummary | undefined;
  issues: ScannerIssue[] = [];
  status: ScanStatus = { kind: 'idle' };
  lastScan: { scope: 'workspace' } | { scope: 'file'; fsPath: string } | { scope: 'folder'; fsPath: string } | undefined;

  private readonly changed = new Emitter<StoreChange>();
  readonly onDidChange = this.changed.event;

  get fileKeys(): string[] {
    return [...this.byFile.keys()].sort();
  }
  get totalFindings(): number {
    let n = 0;
    for (const v of this.byFile.values()) {
      n += v.length;
    }
    return n;
  }
  findingsForKey(key: string): Finding[] {
    return this.byFile.get(key) ?? [];
  }
  findingsFor(fsPath: string): Finding[] {
    return this.byFile.get(fileKey(fsPath)) ?? [];
  }
  all(): Finding[] {
    return this.fileKeys.flatMap((k) => this.byFile.get(k)!);
  }
  isStale(fsPath: string): boolean {
    return this.stale.has(fileKey(fsPath));
  }
  findById(id: number): Finding | undefined {
    for (const list of this.byFile.values()) {
      const f = list.find((x) => x.id === id);
      if (f) {
        return f;
      }
    }
    return undefined;
  }

  mergeRules(rules: Map<string, RuleInfo>): void {
    for (const [k, v] of rules) {
      this.rules.set(k, v);
    }
  }

  /** Replace the findings of exactly one file. */
  replaceFile(fsPath: string, findings: Finding[]): void {
    const key = fileKey(fsPath);
    this.stale.delete(key);
    if (findings.length) {
      this.byFile.set(key, findings);
    } else {
      this.byFile.delete(key);
    }
    this.changed.fire({ files: [key] });
  }

  /** Replace every finding at or under `dir`, then add the new ones. Used by folder/workspace scans. */
  replaceUnder(dir: string, findings: Finding[], keep: (fsPath: string) => boolean = () => false): void {
    const prefix = fileKey(dir.endsWith(path.sep) ? dir : dir + path.sep);
    const base = fileKey(dir);
    const touched = new Set<string>();
    for (const key of [...this.byFile.keys()]) {
      if ((key === base || key.startsWith(prefix)) && !keep(this.byFile.get(key)![0].fsPath)) {
        this.byFile.delete(key);
        this.stale.delete(key);
        touched.add(key);
      }
    }
    const grouped = new Map<string, Finding[]>();
    for (const f of findings) {
      const k = fileKey(f.fsPath);
      (grouped.get(k) ?? grouped.set(k, []).get(k)!).push(f);
    }
    for (const [k, list] of grouped) {
      this.byFile.set(k, list);
      this.stale.delete(k);
      touched.add(k);
    }
    this.changed.fire({ files: [...touched] });
  }

  removeFile(fsPath: string): void {
    const key = fileKey(fsPath);
    if (this.byFile.delete(key)) {
      this.stale.delete(key);
      this.changed.fire({ files: [key] });
    }
  }

  clear(): void {
    this.byFile.clear();
    this.stale.clear();
    this.summary = undefined;
    this.fileSummary = undefined;
    this.issues = [];
    this.changed.fire({ files: 'all' });
  }

  /** Keep ranges correct while the user edits; findings whose text was touched are dropped (rescan to confirm). */
  applyDocumentEdits(fsPath: string, edits: Edit[]): void {
    const key = fileKey(fsPath);
    const list = this.byFile.get(key);
    if (!list || !edits.length) {
      return;
    }
    const next: Finding[] = [];
    for (const f of list) {
      const range = applyEditsToRange(f.range, edits);
      if (range) {
        next.push({ ...f, range, startLine: range.start.line + 1, startColumn: range.start.character + 1, endLine: range.end.line + 1, endColumn: range.end.character + 1 });
      }
    }
    this.stale.add(key);
    if (next.length) {
      this.byFile.set(key, next);
    } else {
      this.byFile.delete(key);
    }
    this.changed.fire({ files: [key] });
  }

  setSummary(s: ScanSummary): void {
    if (s.scope === 'file') {
      this.fileSummary = s;
    } else {
      this.summary = s;
    }
    this.changed.fire({ files: [] });
  }

  addIssue(scope: string, message: string, detail?: string): void {
    this.issues = [{ at: Date.now(), scope, message, detail }, ...this.issues].slice(0, 20);
    this.changed.fire({ files: [] });
  }

  clearIssues(): void {
    if (this.issues.length) {
      this.issues = [];
      this.changed.fire({ files: [] });
    }
  }

  setStatus(s: ScanStatus): void {
    this.status = s;
    this.changed.fire({ files: [] });
  }

  dispose(): void {
    this.changed.dispose();
  }
}
