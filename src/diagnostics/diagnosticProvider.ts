import * as vscode from 'vscode';
import { ResultsStore } from '../scanning/resultsStore';
import { Finding, SarifLevel } from '../utils/types';

export const DIAGNOSTIC_SOURCE = 'SecretShield';

export function severityFor(level: SarifLevel): vscode.DiagnosticSeverity {
  switch (level) {
    case 'error':
      return vscode.DiagnosticSeverity.Error;
    case 'warning':
      return vscode.DiagnosticSeverity.Warning;
    default:
      return vscode.DiagnosticSeverity.Information;
  }
}

/** Mirrors the results store into VS Code diagnostics (editor underlines and the Problems panel). */
export class DiagnosticProvider implements vscode.Disposable {
  readonly collection: vscode.DiagnosticCollection;
  private readonly sub: { dispose(): void };

  constructor(
    private readonly store: ResultsStore,
    private readonly isEnabled: () => boolean
  ) {
    this.collection = vscode.languages.createDiagnosticCollection('secretshield');
    this.sub = store.onDidChange((c) => this.sync(c.files));
  }

  toDiagnostic(f: Finding): vscode.Diagnostic {
    const rule = this.store.rules.get(f.ruleId);
    const range = new vscode.Range(f.range.start.line, f.range.start.character, f.range.end.line, f.range.end.character);
    // The SARIF message never contains the secret. The rule's own description says why it was flagged.
    const why = rule?.fullDescription ? `\n${rule.fullDescription}` : '';
    const d = new vscode.Diagnostic(range, f.message + why, severityFor(f.level));
    d.source = DIAGNOSTIC_SOURCE;
    d.code = rule?.helpUri ? { value: f.ruleId, target: vscode.Uri.parse(rule.helpUri) } : f.ruleId;
    return d;
  }

  /** Re-publish diagnostics for the given files (or everything). Clears them all when diagnostics are disabled. */
  sync(files: string[] | 'all' = 'all'): void {
    if (!this.isEnabled()) {
      this.collection.clear();
      this.keyToUri.clear();
      return;
    }
    if (files === 'all') {
      this.collection.clear();
      this.keyToUri.clear();
      files = this.store.fileKeys;
    }
    for (const key of files) {
      const list = this.store.findingsForKey(key);
      if (list.length) {
        const uri = vscode.Uri.file(list[0].fsPath);
        this.keyToUri.set(key, uri);
        this.collection.set(uri, list.map((f) => this.toDiagnostic(f)));
      } else {
        const uri = this.keyToUri.get(key);
        if (uri) {
          this.collection.delete(uri);
          this.keyToUri.delete(key);
        }
      }
    }
  }

  private readonly keyToUri = new Map<string, vscode.Uri>();

  dispose(): void {
    this.sub.dispose();
    this.collection.dispose();
  }
}
