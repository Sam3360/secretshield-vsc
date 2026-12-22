import * as path from 'path';
import * as vscode from 'vscode';
import { CliManager, InstallState } from '../cli/manager';
import { fileKey, ResultsStore } from '../scanning/resultsStore';
import { ExtensionConfig } from '../utils/config';
import { Finding, SarifLevel } from '../utils/types';

const LEVEL_ICON: Record<SarifLevel, { id: string; color: string }> = {
  error: { id: 'error', color: 'problemsErrorIcon.foreground' },
  warning: { id: 'warning', color: 'problemsWarningIcon.foreground' },
  note: { id: 'info', color: 'problemsInfoIcon.foreground' },
  none: { id: 'info', color: 'problemsInfoIcon.foreground' }
};

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

function simple(label: string, opts: { description?: string; icon?: string; tooltip?: string; command?: vscode.Command; color?: string } = {}): vscode.TreeItem {
  const t = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  t.description = opts.description;
  t.tooltip = opts.tooltip;
  if (opts.icon) {
    t.iconPath = new vscode.ThemeIcon(opts.icon, opts.color ? new vscode.ThemeColor(opts.color) : undefined);
  }
  t.command = opts.command;
  return t;
}

abstract class BaseProvider<T extends vscode.TreeItem | { toItem(): vscode.TreeItem }> implements vscode.TreeDataProvider<T>, vscode.Disposable {
  protected readonly emitter = new vscode.EventEmitter<T | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;
  refresh(): void {
    this.emitter.fire();
  }
  abstract getTreeItem(e: T): vscode.TreeItem;
  abstract getChildren(e?: T): vscode.ProviderResult<T[]>;
  dispose(): void {
    this.emitter.dispose();
  }
}

/** 1 + 2: Scan Workspace, Scan Current File and the other one-click operations. */
export class ActionsProvider extends BaseProvider<vscode.TreeItem> {
  constructor(private readonly store: ResultsStore) {
    super();
    store.onDidChange(() => this.refresh());
  }
  getTreeItem(e: vscode.TreeItem): vscode.TreeItem {
    return e;
  }
  getChildren(e?: vscode.TreeItem): vscode.TreeItem[] {
    if (e) {
      return [];
    }
    const busy = this.store.status.kind === 'scanning';
    const items = [
      simple('Scan Workspace', { icon: 'search', command: { command: 'secretshield.scanWorkspace', title: 'Scan Workspace' }, tooltip: 'Scan every folder of the workspace using SecretShield (saved file contents).' }),
      simple('Scan Current File', { icon: 'file-code', command: { command: 'secretshield.scanCurrentFile', title: 'Scan Current File' }, tooltip: 'Scan the active editor, including unsaved changes.' }),
      simple('Export Results as SARIF…', { icon: 'export', command: { command: 'secretshield.exportSarif', title: 'Export' } }),
      simple('Create Baseline…', { icon: 'bookmark', command: { command: 'secretshield.createBaseline', title: 'Baseline' }, tooltip: 'Accept all current findings so future scans only report new ones.' }),
      simple('View Baseline Status', { icon: 'history', command: { command: 'secretshield.baselineStatus', title: 'Baseline status' } })
    ];
    if (busy) {
      items.unshift(simple('Cancel Running Scan', { icon: 'stop-circle', command: { command: 'secretshield.cancelScan', title: 'Cancel' } }));
    }
    return items;
  }
}

export class FindingNode {
  constructor(readonly finding: Finding) {}
}
export class FileNode {
  constructor(readonly fsPath: string) {}
}
export class IssueNode {
  constructor(readonly index: number) {}
}
export class GroupNode {
  constructor(readonly kind: 'issues') {}
}
export type ResultNode = FindingNode | FileNode | IssueNode | GroupNode;

/** 3: findings grouped by file, plus scanner errors in a separate group so they are never mistaken for findings. */
export class ResultsProvider extends BaseProvider<any> {
  constructor(private readonly store: ResultsStore) {
    super();
    store.onDidChange(() => this.refresh());
  }

  getTreeItem(n: ResultNode): vscode.TreeItem {
    if (n instanceof GroupNode) {
      const t = new vscode.TreeItem('Scanner errors', vscode.TreeItemCollapsibleState.Expanded);
      t.iconPath = new vscode.ThemeIcon('bug', new vscode.ThemeColor('problemsErrorIcon.foreground'));
      t.description = 'not findings';
      return t;
    }
    if (n instanceof IssueNode) {
      const i = this.store.issues[n.index];
      const t = simple(i.message, { icon: 'error', color: 'problemsErrorIcon.foreground', description: i.scope });
      t.tooltip = new vscode.MarkdownString(`**${i.scope}**\n\n${escapeMd(i.message)}${i.detail ? `\n\n\`\`\`\n${i.detail.replace(/```/g, "'''")}\n\`\`\`` : ''}`);
      t.command = { command: 'secretshield.showOutput', title: 'Show Output' };
      t.contextValue = 'secretshield.issue';
      return t;
    }
    if (n instanceof FileNode) {
      const list = this.store.findingsFor(n.fsPath);
      const t = new vscode.TreeItem(vscode.workspace.asRelativePath(n.fsPath, vscode.workspace.workspaceFolders !== undefined && vscode.workspace.workspaceFolders.length > 1), vscode.TreeItemCollapsibleState.Expanded);
      t.resourceUri = vscode.Uri.file(n.fsPath);
      t.iconPath = vscode.ThemeIcon.File;
      t.description = plural(list.length, 'finding') + (this.store.isStale(n.fsPath) ? ' · edited since scan' : '');
      t.contextValue = 'secretshield.file';
      t.id = 'file:' + fileKey(n.fsPath);
      return t;
    }
    const f = n.finding;
    const rule = this.store.rules.get(f.ruleId);
    const label = rule?.shortDescription?.replace(/^Hardcoded\s+/i, '') ?? rule?.name ?? f.ruleId;
    const t = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
    t.description = `line ${f.range.start.line + 1}:${f.range.start.character + 1} · ${f.level}`;
    const ic = LEVEL_ICON[f.level];
    t.iconPath = new vscode.ThemeIcon(ic.id, new vscode.ThemeColor(ic.color));
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${escapeMd(label)}** — \`${f.ruleId}\`\n\n${escapeMd(f.message)}`);
    if (rule?.fullDescription) {
      md.appendMarkdown(`\n\n${escapeMd(rule.fullDescription)}`);
    }
    t.tooltip = md;
    t.contextValue = 'secretshield.finding';
    t.id = `finding:${f.id}`;
    t.command = { command: 'secretshield.openFinding', title: 'Open Finding Location', arguments: [f.id] };
    return t;
  }

  getChildren(n?: ResultNode): ResultNode[] {
    if (!n) {
      const roots: ResultNode[] = [];
      if (this.store.issues.length) {
        roots.push(new GroupNode('issues'));
      }
      for (const k of this.store.fileKeys) {
        const first = this.store.findingsForKey(k)[0];
        roots.push(new FileNode(first.fsPath));
      }
      return roots;
    }
    if (n instanceof GroupNode) {
      return this.store.issues.map((_, i) => new IssueNode(i));
    }
    if (n instanceof FileNode) {
      return this.store.findingsFor(n.fsPath).map((f) => new FindingNode(f));
    }
    return [];
  }
}

function escapeMd(s: string): string {
  return s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}

function ago(ts: number): string {
  return new Date(ts).toLocaleTimeString();
}

/** 4: facts about the most recent scans. Nothing here is estimated: every number comes from the scan itself. */
export class SummaryProvider extends BaseProvider<vscode.TreeItem> {
  constructor(private readonly store: ResultsStore) {
    super();
    store.onDidChange(() => this.refresh());
  }
  getTreeItem(e: vscode.TreeItem): vscode.TreeItem {
    return e;
  }
  getChildren(e?: vscode.TreeItem): vscode.TreeItem[] {
    if (e) {
      return [];
    }
    const s = this.store;
    const items: vscode.TreeItem[] = [];
    if (s.status.kind === 'scanning') {
      items.push(simple(s.status.label, { icon: 'sync~spin' }));
    }
    items.push(
      simple('Findings shown', { icon: s.totalFindings ? 'shield' : 'pass', description: `${s.totalFindings} in ${plural(s.fileKeys.length, 'file')}` })
    );
    for (const [title, sum] of [['Last workspace scan', s.summary], ['Last file scan', s.fileSummary]] as const) {
      if (!sum) {
        continue;
      }
      const t = simple(title, { icon: 'history', description: `${ago(sum.finishedAt)} · ${(sum.durationMs / 1000).toFixed(1)}s` });
      t.tooltip = sum.label;
      items.push(t);
      items.push(simple('   Findings', { description: String(sum.findingCount), icon: 'dash' }));
      if (sum.filesScanned !== undefined) {
        items.push(simple('   Files scanned', { description: String(sum.filesScanned), icon: 'dash' }));
      }
      if (sum.ignoredByBaseline) {
        items.push(simple('   Hidden by baseline', { description: String(sum.ignoredByBaseline), icon: 'dash' }));
      }
      for (const w of sum.warnings) {
        items.push(simple('   ' + w, { icon: 'warning', color: 'problemsWarningIcon.foreground', tooltip: w }));
      }
    }
    if (!s.summary && !s.fileSummary) {
      items.push(simple('No scan has run yet', { icon: 'info' }));
    }
    return items;
  }
}

/** 5 + 6: scanner installation status and the effective extension configuration. */
export class StatusProvider extends BaseProvider<vscode.TreeItem> {
  private projectFiles: string[] = [];
  constructor(
    private readonly manager: CliManager,
    private readonly getConfig: () => ExtensionConfig
  ) {
    super();
    manager.onDidChange(() => this.refresh());
  }

  async refreshProjectFiles(): Promise<void> {
    const found: string[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      for (const name of ['secretshield.toml', '.secretshieldignore', '.secretshield-rules.toml', '.secretshield-baseline.json']) {
        try {
          await vscode.workspace.fs.stat(vscode.Uri.joinPath(folder.uri, name));
          found.push(name);
        } catch {
          /* not present */
        }
      }
    }
    this.projectFiles = [...new Set(found)];
    this.refresh();
  }

  getTreeItem(e: vscode.TreeItem): vscode.TreeItem {
    return e;
  }

  getChildren(e?: vscode.TreeItem): vscode.TreeItem[] {
    if (e) {
      return [];
    }
    const c = this.getConfig();
    const items = installItems(this.manager.state);
    const onOff = (b: boolean) => (b ? 'on' : 'off');
    const cfg = (label: string, description: string) => simple(label, { description, icon: 'settings-gear', command: { command: 'secretshield.openSettings', title: 'Open Settings' } });
    items.push(
      cfg('Scan on save', onOff(c.scanOnSave)),
      cfg('Scan on open', onOff(c.scanOnOpen)),
      cfg('Diagnostics', onOff(c.enableDiagnostics)),
      cfg('Notifications', onOff(c.showNotifications)),
      cfg('Extra exclude patterns', String(c.excludePatterns.length)),
      cfg('Timeout', `${c.scanTimeoutMs / 1000}s`),
      simple('Workspace trust', { icon: vscode.workspace.isTrusted ? 'workspace-trusted' : 'workspace-untrusted', description: vscode.workspace.isTrusted ? 'trusted' : 'untrusted: scanning disabled' }),
      simple('Project files', { icon: 'files', description: this.projectFiles.length ? this.projectFiles.join(', ') : 'none found', tooltip: 'SecretShield reads these from the workspace folder: secretshield.toml, .secretshieldignore, .secretshield-rules.toml, .secretshield-baseline.json' })
    );
    for (const issue of c.issues) {
      items.push(simple(issue, { icon: 'warning', color: 'problemsWarningIcon.foreground' }));
    }
    return items;
  }
}

function installItems(s: InstallState): vscode.TreeItem[] {
  const check = { command: 'secretshield.checkInstallation', title: 'Check Installation' };
  switch (s.kind) {
    case 'ready':
      return [
        simple('SecretShield installed', { icon: 'pass', color: 'testing.iconPassed', description: s.version.raw, command: check }),
        simple('Executable', { icon: 'terminal', description: s.source === 'managed' ? 'installed by extension' : path.basename(s.path), tooltip: `${s.path}\n(${s.source === 'managed' ? 'installed by this extension' : `found via ${s.source}`})` }),
        simple('Inline ignore comments', { icon: 'dash', description: s.capabilities.inlineIgnore ? 'supported' : 'needs 0.13.1+' })
      ];
    case 'checking':
    case 'unknown':
      return [simple('Checking SecretShield…', { icon: 'sync~spin' })];
    case 'missing':
      return [simple('SecretShield not found', { icon: 'error', color: 'problemsErrorIcon.foreground', description: 'click for help', tooltip: s.message, command: check })];
    default:
      return [simple('SecretShield unusable', { icon: 'error', color: 'problemsErrorIcon.foreground', description: 'click for details', tooltip: s.message, command: check })];
  }
}
