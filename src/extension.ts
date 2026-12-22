import * as vscode from 'vscode';
import { registerCommands } from './commands';
import { maybeOfferOnStartup } from './commands/setupFlows';
import { runFileScan } from './commands/scanFlows';
import { CliManager } from './cli/manager';
import { DiagnosticProvider } from './diagnostics/diagnosticProvider';
import { ActionsProvider, ResultsProvider, StatusProvider, SummaryProvider } from './providers/sidebarProvider';
import { RULE_SCHEME, RuleDocProvider } from './providers/ruleDocProvider';
import { RunFn, runProcess } from './cli/runner';
import { ResolverFs } from './cli/resolver';
import { ScanCoordinator, Semaphore } from './scanning/coordinator';
import { HttpClient, HttpsClient } from './setup/httpClient';
import { needsSetup, SetupService } from './setup/service';
import { SetupStore } from './setup/store';
import { cleanupAllShadowsSync } from './scanning/shadow';
import { ResultsStore } from './scanning/resultsStore';
import { Services } from './services';
import { readConfig } from './utils/config';
import { Logger } from './utils/logger';

let services: Services | undefined;

export interface ExtensionApi {
  services: Services;
  /** Resolves when the startup installation check has finished. */
  ready: Promise<void>;
}

/** Test seams. VS Code calls activate(context) only, so production always uses the real implementations. */
export interface ActivationOverrides {
  http?: HttpClient;
  run?: RunFn;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  fs?: ResolverFs;
  lockWaitMs?: number;
}

export async function activate(context: vscode.ExtensionContext, overrides: ActivationOverrides = {}): Promise<ExtensionApi> {
  const logger = new Logger();
  const store = new ResultsStore();
  let config = readConfig();
  const storageDir = context.globalStorageUri.fsPath;
  const setupStore = new SetupStore(context.globalState, storageDir);
  const manager = new CliManager({
    getConfigured: () => config.executablePath,
    getManaged: () => setupStore.readInstall()?.path,
    run: overrides.run,
    platform: overrides.platform,
    env: overrides.env,
    homedir: overrides.homedir,
    fs: overrides.fs
  });
  const setup = new SetupService({
    storageDir,
    store: setupStore,
    manager,
    http: overrides.http ?? new HttpsClient(),
    run: overrides.run ?? runProcess,
    platform: overrides.platform,
    arch: overrides.arch,
    env: overrides.env,
    homedir: overrides.homedir,
    fs: overrides.fs,
    lockWaitMs: overrides.lockWaitMs,
    log: (line) => logger.info(`setup: ${line}`)
  });
  const s: Services = {
    context,
    store,
    manager,
    setup,
    coordinator: new ScanCoordinator(),
    semaphore: new Semaphore(2),
    logger,
    getConfig: () => config
  };
  services = s;

  const diagnostics = new DiagnosticProvider(store, () => config.enableDiagnostics);
  const ruleDocs = new RuleDocProvider(store);
  const actions = new ActionsProvider(store);
  const results = new ResultsProvider(store);
  const summary = new SummaryProvider(store);
  const status = new StatusProvider(manager, () => config);

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  statusBar.command = 'secretshield.showResults';
  const updateStatusBar = () => {
    if (store.status.kind === 'scanning') {
      statusBar.text = '$(sync~spin) SecretShield';
      statusBar.tooltip = store.status.label;
    } else if (manager.state.kind !== 'ready') {
      statusBar.text = '$(shield) SecretShield: not ready';
      statusBar.tooltip = 'SecretShield is not installed or cannot run. Click for details.';
      statusBar.command = 'secretshield.checkInstallation';
    } else {
      const n = store.totalFindings;
      statusBar.text = `$(shield) SecretShield: ${n}`;
      statusBar.tooltip = n ? `${n} potential secret(s) shown. Click to open the results.` : 'No potential secrets shown.';
      statusBar.command = 'secretshield.showResults';
    }
    void vscode.commands.executeCommand('setContext', 'secretshield.hasResults', store.totalFindings > 0 || store.issues.length > 0);
  };
  statusBar.show();

  const pending = new Map<string, NodeJS.Timeout>();
  const scheduleFileScan = (doc: vscode.TextDocument) => {
    if (doc.uri.scheme !== 'file' || !vscode.workspace.isTrusted) {
      return;
    }
    const key = doc.uri.toString();
    clearTimeout(pending.get(key));
    pending.set(
      key,
      setTimeout(() => {
        pending.delete(key);
        if (!doc.isClosed) {
          void runFileScan(s, doc, false);
        }
      }, 300)
    );
  };

  context.subscriptions.push(
    logger,
    store,
    manager,
    diagnostics,
    actions,
    results,
    summary,
    status,
    statusBar,
    store.onDidChange(updateStatusBar) as vscode.Disposable,
    manager.onDidChange(updateStatusBar) as vscode.Disposable,
    vscode.workspace.registerTextDocumentContentProvider(RULE_SCHEME, ruleDocs),
    vscode.window.createTreeView('secretshield.actions', { treeDataProvider: actions }),
    vscode.window.createTreeView('secretshield.results', { treeDataProvider: results, showCollapseAll: true }),
    vscode.window.createTreeView('secretshield.summary', { treeDataProvider: summary }),
    vscode.window.createTreeView('secretshield.status', { treeDataProvider: status }),
    ...registerCommands(s),
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (!e.affectsConfiguration('secretshield')) {
        return;
      }
      config = readConfig();
      diagnostics.sync('all');
      status.refresh();
      if (e.affectsConfiguration('secretshield.executablePath')) {
        await manager.refresh().catch(() => undefined);
      }
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      status.refresh();
      void manager.refresh().catch(() => undefined);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void status.refreshProjectFiles()),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (config.scanOnSave) {
        scheduleFileScan(doc);
      }
      if (/(^|[\\/])(secretshield\.toml|\.secretshieldignore|\.secretshield-rules\.toml|\.secretshield-baseline\.json)$/.test(doc.uri.fsPath)) {
        void status.refreshProjectFiles();
      }
    }),
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (config.scanOnOpen) {
        scheduleFileScan(doc);
      }
    }),
    // VS Code does not move diagnostics when text is edited, so keep stored ranges in step with the buffer.
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.scheme !== 'file' || !e.contentChanges.length) {
        return;
      }
      store.applyDocumentEdits(
        e.document.uri.fsPath,
        e.contentChanges.map((c) => ({
          start: { line: c.range.start.line, character: c.range.start.character },
          end: { line: c.range.end.line, character: c.range.end.character },
          text: c.text
        }))
      );
    }),
    vscode.workspace.onDidDeleteFiles((e) => e.files.forEach((u) => store.removeFile(u.fsPath))),
    vscode.workspace.onDidRenameFiles((e) => e.files.forEach((r) => store.removeFile(r.oldUri.fsPath))),
    { dispose: () => pending.forEach((t) => clearTimeout(t)) },
    { dispose: () => s.coordinator.cancelAll() }
  );

  logger.info('SecretShield extension activated. No telemetry, no network access.');
  for (const issue of config.issues) {
    logger.warn(issue);
  }
  updateStatusBar();
  void status.refreshProjectFiles();

  // Locate the CLI without blocking activation. `ready` resolves once the check has finished.
  const ready = manager
    .refresh()
    .then((st) => {
      logger.info(st.kind === 'ready' ? `Using ${st.path} (${st.version.raw}, found via ${st.source})` : `Installation check: ${st.kind}`);
      if (st.kind === 'ready' || st.kind === 'checking' || st.kind === 'unknown') {
        return;
      }
      if (needsSetup(st)) {
        // Not installed (or an unusable copy that is not the user's explicit choice): offer automatic setup.
        // Nothing is installed without the user's consent, and the offer can be snoozed or switched off.
        void maybeOfferOnStartup(s).catch((e) => logger.error(`Setup offer failed: ${(e as Error).message}`));
        return;
      }
      if (!vscode.workspace.workspaceFolders?.length) {
        return;
      }
      // The user's own secretshield.executablePath is never overridden: tell them what is wrong with it.
      const text = (st as { message: string }).message;
      void vscode.window.showWarningMessage(`SecretShield: ${text}`, 'Open Settings').then(async (pick) => {
        if (pick === 'Open Settings') {
          await vscode.commands.executeCommand('secretshield.openSettings');
        }
      });
    })
    .catch((e) => logger.error(`Installation check failed: ${(e as Error).message}`));

  return { services: s, ready };
}

export function deactivate(): void {
  services?.coordinator.cancelAll();
  cleanupAllShadowsSync();
  services = undefined;
}
