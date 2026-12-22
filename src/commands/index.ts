import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CliManager } from '../cli/manager';
import { relativeTo } from '../scanning/fileScanner';
import { fileKey } from '../scanning/resultsStore';
import { FileNode, FindingNode } from '../providers/sidebarProvider';
import { RuleDocProvider } from '../providers/ruleDocProvider';
import { Services } from '../services';
import { leadingWhitespace, planInlineIgnore } from '../utils/ignoreEdit';
import { sanitizedSummary } from '../utils/summary';
import { Finding } from '../utils/types';
import { offerSetup, removeManagedInstall } from './setupFlows';
import { ensureReady, FolderTarget, localFolders, notifyInfo, plural, promptInstall, reportFailure, runFileScan, runFolderScan } from './scanFlows';

const INSTALL_URL = 'https://github.com/Sam3360/secretshield#install';
const PIP_COMMAND = 'pip install secretshield';
const AUTOFIX_EXTENSIONS = new Set(['.py', '.js', '.jsx', '.ts', '.tsx']);

function findingFrom(s: Services, arg: unknown): Finding | undefined {
  if (arg instanceof FindingNode) {
    return arg.finding;
  }
  if (typeof arg === 'number') {
    return s.store.findById(arg);
  }
  if (arg && typeof arg === 'object' && 'finding' in (arg as object)) {
    return (arg as FindingNode).finding;
  }
  return undefined;
}

function pathFrom(arg: unknown): string | undefined {
  if (typeof arg === 'string' && path.isAbsolute(arg)) {
    return arg;
  }
  if (arg instanceof FileNode) {
    return arg.fsPath;
  }
  if (arg instanceof FindingNode) {
    return arg.finding.fsPath;
  }
  if (arg instanceof vscode.Uri) {
    return arg.fsPath;
  }
  if (arg && typeof arg === 'object' && 'fsPath' in (arg as object) && typeof (arg as { fsPath: unknown }).fsPath === 'string') {
    return (arg as { fsPath: string }).fsPath;
  }
  return undefined;
}

async function pickFolder(placeHolder: string): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = localFolders();
  if (folders.length === 0) {
    vscode.window.showInformationMessage('SecretShield: open a folder or workspace first.');
    return undefined;
  }
  if (folders.length === 1) {
    return folders[0];
  }
  const pick = await vscode.window.showQuickPick(folders.map((f) => ({ label: f.name, description: f.uri.fsPath, folder: f })), { placeHolder });
  return pick?.folder;
}

function exists(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

async function scanUri(s: Services, uri: vscode.Uri): Promise<void> {
  let stat: vscode.FileStat;
  try {
    stat = await vscode.workspace.fs.stat(uri);
  } catch {
    vscode.window.showErrorMessage('SecretShield: that path no longer exists.');
    return;
  }
  if (stat.type & vscode.FileType.Directory) {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) {
      vscode.window.showInformationMessage('SecretShield can only scan folders inside the open workspace.');
      return;
    }
    const rel = relativeTo(folder.uri.fsPath, uri.fsPath) ?? '.';
    await runFolderScan(s, [{ folder: folder.uri.fsPath, target: rel === '' ? '.' : rel }], rel === '.' ? 'workspace' : 'folder');
    return;
  }
  try {
    await runFileScan(s, await vscode.workspace.openTextDocument(uri));
  } catch {
    vscode.window.showInformationMessage('SecretShield: this file cannot be opened as text (it may be binary).');
  }
}

export function registerCommands(s: Services): vscode.Disposable[] {
  const reg = (id: string, fn: (...a: any[]) => unknown) => vscode.commands.registerCommand(`secretshield.${id}`, async (...a: unknown[]) => {
    try {
      await fn(...a);
    } catch (e) {
      await reportFailure(s, id, e, true);
    }
  });
  const autoFixTerminals = new Map<vscode.Terminal, string>();

  return [
    reg('scanWorkspace', async () => {
      const folders = localFolders();
      if (!folders.length) {
        vscode.window.showInformationMessage('SecretShield: open a folder or workspace first.');
        return;
      }
      await runFolderScan(s, folders.map((f): FolderTarget => ({ folder: f.uri.fsPath, target: '.' })), 'workspace');
    }),

    reg('scanCurrentFile', async () => {
      const doc = vscode.window.activeTextEditor?.document;
      if (!doc) {
        vscode.window.showInformationMessage('SecretShield: open a file to scan.');
        return;
      }
      await runFileScan(s, doc);
    }),

    reg('scanPath', async (arg: unknown) => {
      const p = pathFrom(arg);
      if (!p) {
        return;
      }
      await scanUri(s, vscode.Uri.file(p));
    }),

    reg('rescan', async () => {
      const last = s.store.lastScan;
      if (!last || last.scope === 'workspace') {
        await vscode.commands.executeCommand('secretshield.scanWorkspace');
      } else {
        await scanUri(s, vscode.Uri.file(last.fsPath));
      }
    }),

    reg('cancelScan', () => {
      const n = s.coordinator.cancelAll();
      s.logger.info(`Cancelled ${plural(n, 'scan')}`);
    }),

    reg('showResults', async () => {
      await vscode.commands.executeCommand('secretshield.results.focus');
    }),

    reg('showOutput', () => s.logger.show()),

    reg('checkInstallation', async () => {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'SecretShield: checking installation…' }, () => s.manager.refresh());
      const st = s.manager.state;
      if (st.kind === 'ready') {
        const where = st.source === 'setting' ? 'from secretshield.executablePath' : st.source === 'managed' ? 'installed by this extension' : st.source === 'path' ? 'found on PATH' : 'found in a standard install location';
        vscode.window.showInformationMessage(`SecretShield ${st.version.raw} is installed (${where}): ${st.path}`);
      } else {
        await promptInstall(s);
      }
    }),

    reg('selectExecutable', async () => {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        canSelectFiles: true,
        canSelectFolders: false,
        title: 'Select the SecretShield executable',
        openLabel: 'Use this executable'
      });
      if (!picked?.length) {
        return;
      }
      const chosen = picked[0].fsPath;
      // Verify before saving: it must run and identify itself as a compatible SecretShield.
      const probe = new CliManager({ getConfigured: () => chosen });
      const st = await probe.refresh();
      probe.dispose();
      if (st.kind !== 'ready') {
        vscode.window.showErrorMessage(`SecretShield: that file cannot be used. ${st.kind === 'missing' || st.kind === 'unknown' || st.kind === 'checking' ? 'It was not found.' : (st as { message: string }).message}`);
        return;
      }
      await vscode.workspace.getConfiguration('secretshield').update('executablePath', chosen, vscode.ConfigurationTarget.Global);
      await s.manager.refresh();
      vscode.window.showInformationMessage(`SecretShield ${st.version.raw} selected: ${chosen}`);
    }),

    reg('setup', () => offerSetup(s, false)),
    reg('removeManagedInstall', () => removeManagedInstall(s)),

    reg('openSettings', () => vscode.commands.executeCommand('workbench.action.openSettings', '@ext:Sam3360.secretshield-vsc')),
    reg('installGuide', () => vscode.env.openExternal(vscode.Uri.parse(INSTALL_URL))),
    reg('copyInstallCommand', async () => {
      await vscode.env.clipboard.writeText(PIP_COMMAND);
      vscode.window.showInformationMessage(`Copied "${PIP_COMMAND}". Run it in a terminal, then use "SecretShield: Check Installation".`);
    }),

    reg('clearResults', () => s.store.clear()),

    reg('createBaseline', async () => {
      if (!(await ensureReady(s))) {
        return;
      }
      const folder = await pickFolder('Create a baseline for which folder?');
      if (!folder) {
        return;
      }
      const target = path.join(folder.uri.fsPath, '.secretshield-baseline.json');
      const had = exists(target);
      const answer = await vscode.window.showWarningMessage(
        `${had ? 'Replace' : 'Create'} .secretshield-baseline.json in "${folder.name}"?`,
        {
          modal: true,
          detail:
            'SecretShield will record every finding it currently reports (as hashes, never the secret text). Future scans will hide those findings and report only new ones. ' +
            (had ? 'The existing baseline file will be overwritten. ' : '') +
            'This does not remove any secret from your code.'
        },
        had ? 'Replace Baseline' : 'Create Baseline'
      );
      if (!answer) {
        return;
      }
      const cli = s.manager.require();
      const ctl = new AbortController();
      const res = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'SecretShield: writing baseline…', cancellable: true }, (_p, token) => {
        token.onCancellationRequested(() => ctl.abort());
        return cli.writeBaseline(folder.uri.fsPath, s.getConfig().scanTimeoutMs, ctl.signal);
      });
      s.logger.info(`Baseline written in ${folder.uri.fsPath}${res.findingCount !== undefined ? ` (${res.findingCount} findings)` : ''}`);
      vscode.window.showInformationMessage(`SecretShield: baseline written${res.findingCount !== undefined ? ` with ${plural(res.findingCount, 'finding')}` : ''}. Consider committing it.`);
      await runFolderScan(s, localFolders().map((f) => ({ folder: f.uri.fsPath, target: '.' })), 'workspace');
    }),

    reg('baselineStatus', async () => {
      const folders = localFolders();
      if (!folders.length) {
        vscode.window.showInformationMessage('SecretShield: open a folder first.');
        return;
      }
      const lines: string[] = [];
      for (const f of folders) {
        const p = path.join(f.uri.fsPath, '.secretshield-baseline.json');
        if (!exists(p)) {
          lines.push(`${f.name}: no baseline (create one with "SecretShield: Create Baseline…").`);
          continue;
        }
        try {
          const data = JSON.parse(fs.readFileSync(p, 'utf8')) as { generated_at?: string; findings?: unknown[] };
          const n = Array.isArray(data.findings) ? data.findings.length : 0;
          lines.push(`${f.name}: ${plural(n, 'baselined finding')}${data.generated_at ? `, created ${data.generated_at}` : ''}.`);
        } catch {
          lines.push(`${f.name}: .secretshield-baseline.json exists but could not be read; SecretShield will ignore it.`);
        }
      }
      const hidden = s.store.summary?.ignoredByBaseline;
      if (hidden !== undefined) {
        lines.push(`Last workspace scan hid ${hidden} finding(s) because of the baseline.`);
      }
      vscode.window.showInformationMessage(lines.join('\n'), { modal: true });
    }),

    reg('exportSarif', async () => {
      if (!(await ensureReady(s))) {
        return;
      }
      const folder = await pickFolder('Export SARIF for which folder?');
      if (!folder) {
        return;
      }
      const dest = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(path.join(folder.uri.fsPath, 'secretshield.sarif')),
        filters: { SARIF: ['sarif', 'json'] },
        title: 'Export SecretShield results as SARIF'
      });
      if (!dest) {
        return;
      }
      if (dest.scheme !== 'file') {
        vscode.window.showErrorMessage('SecretShield: SARIF can only be written to a local file.');
        return;
      }
      if (exists(dest.fsPath)) {
        const ok = await vscode.window.showWarningMessage(`Replace existing file ${path.basename(dest.fsPath)}?`, { modal: true, detail: dest.fsPath }, 'Replace');
        if (!ok) {
          return;
        }
      }
      const cli = s.manager.require();
      const cfg = s.getConfig();
      const ctl = new AbortController();
      const res = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'SecretShield: exporting SARIF…', cancellable: true }, (_p, token) => {
        token.onCancellationRequested(() => ctl.abort());
        return cli.exportSarif({ cwd: folder.uri.fsPath, target: '.', excludePatterns: cfg.excludePatterns, timeoutMs: cfg.scanTimeoutMs, signal: ctl.signal }, dest.fsPath);
      });
      s.logger.info(`SARIF written to ${dest.fsPath} (${res.findingCount ?? '?'} findings)`);
      const pick = await vscode.window.showInformationMessage(`SecretShield: SARIF report written with ${plural(res.findingCount ?? 0, 'finding')}.`, 'Open File');
      if (pick) {
        await vscode.window.showTextDocument(dest);
      }
    }),

    reg('inspectFinding', async (arg: unknown) => {
      const f = findingFrom(s, arg);
      if (!f) {
        return;
      }
      const rule = s.store.rules.get(f.ruleId);
      const rel = vscode.workspace.asRelativePath(f.fsPath);
      const text = `${rule?.shortDescription ?? f.message}\n${rel}:${f.range.start.line + 1}:${f.range.start.character + 1}   Rule: ${f.ruleId}   Level: ${f.level}\n${rule?.fullDescription ?? ''}`;
      const pick = await vscode.window.showInformationMessage(text, { modal: false }, 'Go to Location', 'Rule Info', 'Copy Summary', 'Ignore…');
      const cmd: Record<string, string> = { 'Go to Location': 'openFinding', 'Rule Info': 'showRuleInfo', 'Copy Summary': 'copyFindingSummary', 'Ignore…': 'ignoreFinding' };
      if (pick) {
        await vscode.commands.executeCommand(`secretshield.${cmd[pick]}`, f.id);
      }
    }),

    reg('openFinding', async (arg: unknown) => {
      const f = findingFrom(s, arg);
      if (!f) {
        return;
      }
      const editor = await vscode.window.showTextDocument(vscode.Uri.file(f.fsPath), { preview: true });
      const range = new vscode.Range(f.range.start.line, f.range.start.character, f.range.end.line, f.range.end.character);
      editor.selection = new vscode.Selection(range.start, range.end);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }),

    reg('showRuleInfo', async (arg: unknown) => {
      const f = findingFrom(s, arg);
      if (!f) {
        return;
      }
      const doc = await vscode.workspace.openTextDocument(RuleDocProvider.uriFor(f.ruleId));
      await vscode.languages.setTextDocumentLanguage(doc, 'markdown');
      await vscode.window.showTextDocument(doc, { preview: true });
      try {
        await vscode.commands.executeCommand('markdown.showPreview', doc.uri);
      } catch {
        /* the plain text view is still useful */
      }
    }),

    reg('copyFindingSummary', async (arg: unknown) => {
      const f = findingFrom(s, arg);
      if (!f) {
        return;
      }
      await vscode.env.clipboard.writeText(sanitizedSummary(f, vscode.workspace.asRelativePath(f.fsPath)));
      notifyInfo(s, 'SecretShield: finding summary copied (it contains no secret value).');
    }),

    reg('ignoreFinding', async (arg: unknown) => {
      const f = findingFrom(s, arg);
      if (!f) {
        return;
      }
      const st = s.manager.state;
      if (st.kind !== 'ready' || !st.capabilities.inlineIgnore) {
        vscode.window.showWarningMessage('SecretShield: inline ignore comments need SecretShield 0.13.1 or newer. Upgrade with "pip install --upgrade secretshield".');
        return;
      }
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(f.fsPath));
      const lineText = doc.lineAt(Math.min(f.range.start.line, doc.lineCount - 1)).text;
      const plan = planInlineIgnore(doc.languageId, leadingWhitespace(lineText), f.kind);
      if (!plan) {
        vscode.window.showWarningMessage(`SecretShield: "${doc.languageId}" files have no comment syntax this extension knows, so no inline ignore can be added. Use "Ignore File" or a baseline instead.`);
        return;
      }
      const ok = await vscode.window.showWarningMessage(
        `Add an ignore comment above line ${f.range.start.line + 1} of ${path.basename(f.fsPath)}?`,
        {
          modal: true,
          detail:
            `This line will be inserted:\n\n${plan.line}\n\n` +
            (plan.qualified ? `It hides only "${f.kind}" findings on the next line. ` : 'It hides every kind of finding on the next line. ') +
            'The edit is left unsaved so you can review or undo it. The secret itself is not removed.'
        },
        'Insert Comment'
      );
      if (!ok) {
        return;
      }
      const edit = new vscode.WorkspaceEdit();
      edit.insert(doc.uri, new vscode.Position(f.range.start.line, 0), plan.line + (doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'));
      if (!(await vscode.workspace.applyEdit(edit))) {
        vscode.window.showErrorMessage('SecretShield: the edit could not be applied.');
        return;
      }
      await runFileScan(s, doc, false);
    }),

    reg('ignoreFile', async (arg: unknown) => {
      const p = pathFrom(arg);
      if (!p) {
        return;
      }
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(p));
      const rel = folder && relativeTo(folder.uri.fsPath, p);
      if (!folder || !rel) {
        vscode.window.showInformationMessage('SecretShield: only files inside the workspace can be added to .secretshieldignore.');
        return;
      }
      // fnmatch treats * ? [ specially; bracket-escape them so the line matches this exact file.
      const pattern = rel.split(path.sep).join('/').replace(/[*?[]/g, '[$&]').replace(/^#/, '[#]');
      const target = vscode.Uri.joinPath(folder.uri, '.secretshieldignore');
      const ok = await vscode.window.showWarningMessage(
        `Add "${pattern}" to .secretshieldignore?`,
        { modal: true, detail: 'SecretShield will skip this whole file in every scan of this folder. The file is saved immediately. Individual findings are not reviewed.' },
        'Add to .secretshieldignore'
      );
      if (!ok) {
        return;
      }
      const edit = new vscode.WorkspaceEdit();
      let doc: vscode.TextDocument | undefined;
      if (exists(target.fsPath)) {
        doc = await vscode.workspace.openTextDocument(target);
        const last = doc.lineAt(doc.lineCount - 1);
        edit.insert(target, last.range.end, (last.text.length ? '\n' : '') + pattern + '\n');
      } else {
        edit.createFile(target, { ignoreIfExists: true });
        edit.insert(target, new vscode.Position(0, 0), '# Added by the SecretShield VS Code extension\n' + pattern + '\n');
      }
      if (!(await vscode.workspace.applyEdit(edit))) {
        vscode.window.showErrorMessage('SecretShield: .secretshieldignore could not be updated.');
        return;
      }
      doc = await vscode.workspace.openTextDocument(target);
      await doc.save();
      s.store.removeFile(p);
      s.logger.info(`Added ${pattern} to ${target.fsPath}`);
    }),

    reg('autoFix', async (arg: unknown) => {
      if (!(await ensureReady(s))) {
        return;
      }
      const p = pathFrom(arg) ?? vscode.window.activeTextEditor?.document.uri.fsPath;
      if (!p) {
        vscode.window.showInformationMessage('SecretShield: open or select a file first.');
        return;
      }
      if (!AUTOFIX_EXTENSIONS.has(path.extname(p).toLowerCase())) {
        vscode.window.showInformationMessage('SecretShield Auto-Fix only supports Python (.py) and JavaScript/TypeScript (.js, .jsx, .ts, .tsx) files.');
        return;
      }
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(p));
      const rel = folder && relativeTo(folder.uri.fsPath, p);
      if (!folder || !rel) {
        vscode.window.showInformationMessage('SecretShield Auto-Fix needs the file to be inside the workspace (it creates .env there).');
        return;
      }
      const open = vscode.workspace.textDocuments.find((d) => fileKey(d.uri.fsPath) === fileKey(p));
      if (open?.isDirty) {
        const save = await vscode.window.showWarningMessage('Auto-Fix edits the file on disk, but it has unsaved changes.', { modal: true, detail: 'Save the file first so no edits are lost or overwritten.' }, 'Save and Continue');
        if (!save || !(await open.save())) {
          return;
        }
      }
      const ok = await vscode.window.showWarningMessage(
        `Run SecretShield Auto-Fix on ${rel}?`,
        {
          modal: true,
          detail:
            'This opens a terminal and runs "secretshield scan <file> --fix". SecretShield asks you, in the terminal, about each secret it can move safely into a local .env file, then rewrites that line to read the environment variable.\n\n' +
            'It can create or change: the file itself, .env, .env.example and .gitignore (in the workspace folder).\n' +
            'SecretShield offers no dry-run or diff preview, so review the changes with source control afterwards. Nothing happens unless you answer "y" in the terminal.'
        },
        'Open Terminal'
      );
      if (!ok) {
        return;
      }
      const st = s.manager.state;
      if (st.kind !== 'ready') {
        return;
      }
      const term = vscode.window.createTerminal({ name: 'SecretShield Auto-Fix', shellPath: st.path, shellArgs: ['scan', '--fix', '--', rel], cwd: folder.uri.fsPath });
      autoFixTerminals.set(term, p);
      term.show();
    }),

    vscode.window.onDidCloseTerminal(async (t) => {
      const p = autoFixTerminals.get(t);
      if (p) {
        autoFixTerminals.delete(t);
        await scanUri(s, vscode.Uri.file(p));
      }
    })
  ];
}
