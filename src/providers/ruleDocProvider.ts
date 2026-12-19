import * as vscode from 'vscode';
import { ResultsStore } from '../scanning/resultsStore';

export const RULE_SCHEME = 'secretshield-rule';

/** Read-only virtual documents describing a detection rule, built from SecretShield's own SARIF rule metadata. */
export class RuleDocProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly store: ResultsStore) {}

  static uriFor(ruleId: string): vscode.Uri {
    return vscode.Uri.from({ scheme: RULE_SCHEME, path: `/${ruleId}.md` });
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const id = decodeURIComponent(uri.path.replace(/^\//, '').replace(/\.md$/, ''));
    const r = this.store.rules.get(id);
    if (!r) {
      return `# ${id}\n\nNo rule information is available. Run a scan to load it from SecretShield.\n`;
    }
    const lines = [`# ${r.name}`, '', `**Rule id:** \`${r.id}\``, `**Severity (SecretShield level):** ${r.level}${r.securitySeverity ? ` (security-severity ${r.securitySeverity})` : ''}`];
    if (r.precision) {
      lines.push(`**Precision:** ${r.precision}`);
    }
    if (r.custom) {
      lines.push('**Source:** custom rule from `.secretshield-rules.toml`');
    }
    if (r.shortDescription) {
      lines.push('', '## Summary', r.shortDescription);
    }
    if (r.fullDescription) {
      lines.push('', '## Why it was flagged', r.fullDescription);
    }
    if (r.help) {
      lines.push('', '## What to do', r.help);
    }
    if (r.helpUri) {
      lines.push('', `More: ${r.helpUri}`);
    }
    lines.push('', '_This text comes from SecretShield. It never contains the detected value._', '');
    return lines.join('\n');
  }
}
