import * as path from 'path';
import * as vscode from 'vscode';
import { describeInstallProblem } from '../cli/manager';
import { needsSetup } from '../setup/service';
import { scanDocument, relativeTo } from '../scanning/fileScanner';
import { scanFolder } from '../scanning/workspaceScanner';
import { fileKey, ScanSummary, toFinding } from '../scanning/resultsStore';
import { Services } from '../services';
import { CancelledError, Finding, ScannerError } from '../utils/types';

export function plural(n: number, w: string): string {
  return `${n} ${w}${n === 1 ? '' : 's'}`;
}

export function localFolders(): vscode.WorkspaceFolder[] {
  return (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');
}

/** Info notifications respect secretshield.showNotifications; errors are always shown. */
export function notifyInfo(s: Services, msg: string, ...buttons: string[]): Thenable<string | undefined> {
  if (!s.getConfig().showNotifications) {
    s.logger.info(msg);
    return Promise.resolve(undefined);
  }
  return vscode.window.showInformationMessage(msg, ...buttons);
}

export async function promptInstall(s: Services, message?: string): Promise<void> {
  const st = s.manager.state;
  const text = message ?? describeInstallProblem(st);
  const canSetUp = needsSetup(st);
  const buttons = st.kind === 'missing' ? ['Set Up Automatically', 'Installation Guide', 'Select Executable…'] : canSetUp ? ['Set Up Automatically', 'Select Executable…', 'Open Settings'] : ['Select Executable…', 'Open Settings'];
  const pick = await vscode.window.showErrorMessage(`SecretShield: ${text}`, ...buttons);
  const map: Record<string, string> = {
    'Set Up Automatically': 'secretshield.setup',
    'Installation Guide': 'secretshield.installGuide',
    'Copy pip Command': 'secretshield.copyInstallCommand',
    'Select Executable…': 'secretshield.selectExecutable',
    'Open Settings': 'secretshield.openSettings'
  };
  if (pick) {
    await vscode.commands.executeCommand(map[pick]);
  }
}

/** Trust, installation and version gate shared by every scan. Returns false (after telling the user) if scanning is not possible. */
export async function ensureReady(s: Services, interactive = true): Promise<boolean> {
  if (!vscode.workspace.isTrusted) {
    if (interactive) {
      const pick = await vscode.window.showWarningMessage(
        'SecretShield is disabled in untrusted workspaces: it reads regular-expression rules and configuration from the workspace.',
        'Manage Workspace Trust'
      );
      if (pick) {
        await vscode.commands.executeCommand('workbench.trust.manage');
      }
    }
    return false;
  }
  if (s.manager.state.kind === 'unknown' || s.manager.state.kind === 'checking') {
    await s.manager.refresh();
  }
  if (!s.manager.ready) {
    if (interactive) {
      await promptInstall(s);
    }
    return false;
  }
  return true;
}

/** Turn any error from a scan into a recorded scanner issue (separate from findings) and a visible message. */
export async function reportFailure(s: Services, scope: string, e: unknown, interactive: boolean): Promise<void> {
  if (e instanceof CancelledError) {
    s.logger.info(`${scope}: cancelled`);
    return;
  }
  const err = e instanceof ScannerError ? e : new ScannerError('internal', (e as Error)?.message ?? String(e));
  s.logger.error(`${scope}: ${err.kind}: ${err.message}${err.detail ? `\n${err.detail}` : ''}`);
  s.store.addIssue(scope, err.message, err.detail);
  if (err.kind === 'spawn-failed') {
    await s.manager.refresh().catch(() => undefined);
  }
  if (interactive || err.kind !== 'invalid-output') {
    const pick = await vscode.window.showErrorMessage(`SecretShield: ${err.message}`, 'Show Output');
    if (pick) {
      s.logger.show();
    }
  }
}

function dirtyDocsUnder(dir: string): number {
  const prefix = fileKey(dir.endsWith(path.sep) ? dir : dir + path.sep);
  return vscode.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === 'file' && fileKey(d.uri.fsPath).startsWith(prefix)).length;
}

export interface FolderTarget {
  folder: string;
  /** Relative to folder. */
  target: string;
}

/** Scan one or more workspace folders (or a sub-path) from disk and publish the results. */
export async function runFolderScan(s: Services, targets: FolderTarget[], scope: 'workspace' | 'folder', interactive = true): Promise<void> {
  if (!(await ensureReady(s, interactive))) {
    return;
  }
  const cli = s.manager.require();
  const cfg = s.getConfig();
  const key = scope === 'workspace' ? 'workspace' : `folder:${targets[0].folder}:${targets[0].target}`;
  const run = s.coordinator.begin(key);
  const label = scope === 'workspace' ? 'Scanning workspace' : `Scanning ${targets[0].target === '.' ? path.basename(targets[0].folder) : targets[0].target}`;
  s.store.lastScan = scope === 'workspace' ? { scope: 'workspace' } : { scope: 'folder', fsPath: path.join(targets[0].folder, targets[0].target) };
  s.store.setStatus({ kind: 'scanning', label });
  await vscode.commands.executeCommand('setContext', 'secretshield.scanning', true);
  s.store.clearIssues();
  const started = Date.now();

  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `SecretShield: ${label}…`, cancellable: true },
      async (progress, token) => {
        token.onCancellationRequested(() => run.controller.abort());
        let findings: Finding[] = [];
        const warnings: string[] = [];
        let filesScanned: number | undefined;
        let ignored: number | undefined;
        let version: string | undefined;
        const failures: string[] = [];
        const covered: Array<{ dir: string; applied: Finding[] }> = [];

        for (const t of targets) {
          if (run.signal.aborted) {
            throw new CancelledError();
          }
          progress.report({ message: targets.length > 1 ? path.basename(t.folder) : undefined });
          s.logger.info(`Scanning ${t.folder} (target ${t.target})`);
          try {
            const out = await scanFolder(cli, { folder: t.folder, target: t.target, excludePatterns: cfg.excludePatterns, timeoutMs: cfg.scanTimeoutMs, signal: run.signal });
            s.store.mergeRules(out.rules);
            const mapped = out.findings.map((r) => toFinding(r, path.isAbsolute(r.file) ? r.file : path.join(t.folder, r.file)));
            covered.push({ dir: path.join(t.folder, t.target === '.' ? '' : t.target), applied: mapped });
            findings = findings.concat(mapped);
            warnings.push(...out.warnings);
            filesScanned = (filesScanned ?? 0) + (out.filesScanned ?? 0);
            ignored = (ignored ?? 0) + (out.ignoredByBaseline ?? 0);
            version = out.toolVersion ?? version;
          } catch (e) {
            if (e instanceof CancelledError) {
              throw e;
            }
            failures.push(path.basename(t.folder));
            await reportFailure(s, `Scan of ${path.basename(t.folder)}`, e, interactive);
          }
        }
        if (run.signal.aborted) {
          throw new CancelledError();
        }
        if (failures.length === targets.length) {
          return;
        }
        // Apply: a newer scan of a single file (e.g. an unsaved buffer) wins over this older disk scan.
        for (const c of covered) {
          const dir = c.dir.replace(/[\\/]$/, '');
          const mine = c.applied.filter((f) => s.coordinator.claim(fileKey(f.fsPath), run.seq));
          s.store.replaceUnder(dir, mine, (p) => !s.coordinator.claim(fileKey(p), run.seq));
        }
        const dirty = targets.reduce((n, t) => n + dirtyDocsUnder(t.folder), 0);
        if (dirty) {
          warnings.push(`${plural(dirty, 'open file')} with unsaved changes: a workspace scan reads the saved versions.`);
        }
        if (cfg.issues.length) {
          warnings.push(...cfg.issues);
        }
        const fileCount = new Set(findings.map((f) => fileKey(f.fsPath))).size;
        const summary: ScanSummary = {
          scope,
          label,
          finishedAt: Date.now(),
          durationMs: Date.now() - started,
          findingCount: findings.length,
          fileCount,
          filesScanned,
          ignoredByBaseline: ignored,
          warnings: [...new Set(warnings)],
          toolVersion: version
        };
        s.store.setSummary(summary);
        s.logger.info(`${label}: ${plural(findings.length, 'finding')} in ${plural(fileCount, 'file')}; ${filesScanned ?? '?'} files scanned; ${ignored ?? 0} hidden by baseline`);
        const base = `${filesScanned ?? 0} files scanned${ignored ? `, ${ignored} hidden by baseline` : ''}`;
        if (findings.length) {
          const pick = await notifyInfo(s, `SecretShield: ${plural(findings.length, 'potential secret')} in ${plural(fileCount, 'file')} (${base}).`, 'Show Results');
          if (pick) {
            await vscode.commands.executeCommand('secretshield.showResults');
          }
        } else {
          await notifyInfo(s, `SecretShield: no potential secrets found (${base}).`);
        }
      }
    );
  } catch (e) {
    await reportFailure(s, label, e, interactive);
  } finally {
    run.finish();
    if (s.coordinator.activeCount === 0) {
      s.store.setStatus({ kind: 'idle' });
      await vscode.commands.executeCommand('setContext', 'secretshield.scanning', false);
    }
  }
}

/** Scan the exact contents of an open document (saved or not). */
export async function runFileScan(s: Services, doc: vscode.TextDocument, interactive = true): Promise<void> {
  if (doc.uri.scheme !== 'file') {
    if (interactive) {
      vscode.window.showInformationMessage('SecretShield can only scan files that are saved on disk (this editor is not a local file).');
    }
    return;
  }
  if (!(await ensureReady(s, interactive))) {
    return;
  }
  const cli = s.manager.require();
  const cfg = s.getConfig();
  const fsPath = doc.uri.fsPath;
  const key = `file:${fileKey(fsPath)}`;
  const run = s.coordinator.begin(key);
  s.store.lastScan = { scope: 'file', fsPath };
  const wsFolder = vscode.workspace.getWorkspaceFolder(doc.uri);
  const label = `Scanning ${path.basename(fsPath)}`;
  s.store.setStatus({ kind: 'scanning', label });
  await vscode.commands.executeCommand('setContext', 'secretshield.scanning', true);
  const started = Date.now();
  let release: (() => void) | undefined;

  const body = async () => {
    release = await s.semaphore.acquire(run.signal).catch(() => {
      throw new CancelledError();
    });
    // The buffer can change while the scan runs; positions would then be wrong, so scan again (bounded).
    for (let attempt = 0; attempt < 3; attempt++) {
      const version = doc.version;
      const text = doc.getText();
      const res = await scanDocument(cli, { fsPath, text, workspaceRoot: wsFolder?.uri.fsPath }, {
        excludePatterns: cfg.excludePatterns,
        timeoutMs: cfg.scanTimeoutMs,
        signal: run.signal,
        onCleanupError: (m) => s.logger.warn(m)
      });
      if (run.signal.aborted) {
        throw new CancelledError();
      }
      if (doc.version !== version) {
        if (attempt < 2) {
          continue;
        }
        throw new ScannerError('internal', 'The file kept changing while it was being scanned. Try again when you pause typing.');
      }
      if (doc.isClosed) {
        return;
      }
      if (!s.coordinator.claim(fileKey(fsPath), run.seq)) {
        s.logger.info(`${path.basename(fsPath)}: result discarded (a newer scan already updated this file)`);
        return;
      }
      if (!res.scanned || !res.outcome) {
        s.store.replaceFile(fsPath, []);
        s.logger.info(`${fsPath}: not scanned - ${res.skippedReason}`);
        if (interactive) {
          vscode.window.showInformationMessage(`SecretShield: ${res.skippedReason}`);
        }
        return;
      }
      const out = res.outcome;
      s.store.mergeRules(out.rules);
      const findings = out.findings.map((r) => toFinding(r, fsPath));
      s.store.replaceFile(fsPath, findings);
      const warnings = [...out.warnings, ...cfg.issues];
      if (!wsFolder) {
        warnings.push('File is outside the workspace: SecretShield project configuration was not applied.');
      }
      s.store.setSummary({
        scope: 'file',
        label: path.basename(fsPath),
        finishedAt: Date.now(),
        durationMs: Date.now() - started,
        findingCount: findings.length,
        fileCount: findings.length ? 1 : 0,
        filesScanned: out.filesScanned,
        ignoredByBaseline: out.ignoredByBaseline,
        warnings: [...new Set(warnings)],
        toolVersion: out.toolVersion
      });
      s.logger.info(`${relativeTo(wsFolder?.uri.fsPath, fsPath) ?? fsPath}: ${plural(findings.length, 'finding')}${doc.isDirty ? ' (unsaved buffer)' : ''}`);
      if (interactive) {
        if (findings.length) {
          const pick = await notifyInfo(s, `SecretShield: ${plural(findings.length, 'potential secret')} in ${path.basename(fsPath)}.`, 'Show Results');
          if (pick) {
            await vscode.commands.executeCommand('secretshield.showResults');
          }
        } else {
          await notifyInfo(s, `SecretShield: no potential secrets in ${path.basename(fsPath)}${doc.isDirty ? ' (including unsaved changes)' : ''}.`);
        }
      }
      return;
    }
  };

  try {
    if (interactive) {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `SecretShield: ${label}…` }, body);
    } else {
      await body();
    }
  } catch (e) {
    await reportFailure(s, label, e, interactive);
  } finally {
    release?.();
    run.finish();
    if (s.coordinator.activeCount === 0) {
      s.store.setStatus({ kind: 'idle' });
      await vscode.commands.executeCommand('setContext', 'secretshield.scanning', false);
    }
  }
}
