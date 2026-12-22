import * as vscode from 'vscode';
import { SetupError } from '../setup/errors';
import { needsSetup, PlannedMethod, SetupAssessment, SetupResult } from '../setup/service';
import { InstallMethod } from '../setup/store';
import { Services } from '../services';

const SNOOZE_MS = 7 * 24 * 60 * 60_000;
const GUIDE_BUTTON = 'Installation Guide';

/** What the user is told will happen, in one place so the prompt, the quick pick and the tests agree. */
export function describePlan(a: SetupAssessment, m: PlannedMethod): string {
  const why =
    a.state.kind === 'incompatible'
      ? `The SecretShield found on this machine (${a.state.version.raw}) is too old for this extension.`
      : a.state.kind === 'error'
        ? 'The SecretShield found on this machine does not run correctly.'
        : 'SecretShield, the engine that finds secrets, is not installed yet.';
  return `${why} ${m.description} Set it up now?`;
}

async function pickMethod(methods: PlannedMethod[], includeOthers: boolean): Promise<InstallMethod | 'select' | 'guide' | undefined> {
  type Item = vscode.QuickPickItem & { id: InstallMethod | 'select' | 'guide' };
  const items: Item[] = methods.map((m) => ({ label: m.title, detail: m.description, id: m.id }));
  if (includeOthers) {
    items.push({ label: 'Use an executable I already have…', detail: 'Choose the SecretShield program yourself.', id: 'select' }, { label: 'Open the installation guide', detail: 'Install SecretShield manually in your own way.', id: 'guide' });
  }
  const pick = await vscode.window.showQuickPick(items, { title: 'Set up SecretShield', placeHolder: 'How should SecretShield be installed?', ignoreFocusOut: true });
  return pick?.id;
}

/** Everything the user may need to know when a setup fails, mapped from the failure kind. */
export function failureAdvice(e: SetupError): string {
  switch (e.kind) {
    case 'python-missing':
    case 'python-too-old':
      return `${e.message} You can install Python 3.10+ from python.org and retry, or use the standalone download if offered.`;
    case 'network':
    case 'release-unavailable':
      return `${e.message} Setup only needs access to pypi.org (Python method) or github.com (standalone method).`;
    case 'checksum-mismatch':
    case 'checksum-missing':
      return `${e.message} The file was not used.`;
    case 'unsupported-platform':
      return `${e.message} See the installation guide for other ways to install SecretShield.`;
    default:
      return e.message;
  }
}

/** Run setup with a cancellable progress notification, then report the outcome and offer recovery. */
export async function runSetupFlow(s: Services, method?: InstallMethod): Promise<SetupResult> {
  const res = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'SecretShield setup', cancellable: true },
    async (progress, token) => {
      const ctl = new AbortController();
      token.onCancellationRequested(() => ctl.abort());
      let last = 0;
      return s.setup.run({
        method,
        signal: ctl.signal,
        progress: (message, fraction) => {
          s.logger.info(`setup: ${message}`);
          let increment: number | undefined;
          if (fraction !== undefined) {
            const pct = Math.max(0, Math.min(100, fraction * 100));
            increment = Math.max(0, pct - last);
            last = Math.max(last, pct);
          }
          progress.report({ message, increment });
        }
      });
    }
  );

  if (res.ok) {
    if (res.status === 'already-installed') {
      s.logger.info(`setup: SecretShield ${res.version} already available at ${res.path}`);
      void vscode.window.showInformationMessage(`SecretShield ${res.version} is already installed, so nothing was changed.`);
    } else {
      s.logger.info(`setup: installed ${res.version} at ${res.path} (${res.method})`);
      const pick = await vscode.window.showInformationMessage(`SecretShield ${res.version} is installed and ready to use.`, 'Scan Workspace');
      if (pick) {
        await vscode.commands.executeCommand('secretshield.scanWorkspace');
      }
    }
    return res;
  }

  if (res.error.kind === 'cancelled') {
    s.logger.info('setup: cancelled');
    void vscode.window.showInformationMessage('SecretShield setup was cancelled. Nothing was left installed.');
    return res;
  }
  s.logger.error(`setup failed (${res.error.kind}): ${res.error.message}`);
  const buttons = ['Retry', ...(res.remaining.length ? ['Try Another Method…'] : []), 'Show Output', GUIDE_BUTTON];
  const pick = await vscode.window.showErrorMessage(`SecretShield setup failed: ${failureAdvice(res.error)}`, ...buttons);
  if (pick === 'Retry') {
    return runSetupFlow(s, method);
  }
  if (pick === 'Try Another Method…') {
    const a = await s.setup.assess();
    const choice = await pickMethod(a.methods.filter((m) => res.remaining.includes(m.id)), false);
    if (choice && choice !== 'select' && choice !== 'guide') {
      return runSetupFlow(s, choice);
    }
  } else if (pick === 'Show Output') {
    s.logger.show();
  } else if (pick === GUIDE_BUTTON) {
    await vscode.commands.executeCommand('secretshield.installGuide');
  }
  return res;
}

/**
 * Ask before installing anything. `startup` is the automatic first-run offer (it can be snoozed or switched off);
 * otherwise this is the user explicitly running "Set Up SecretShield CLI".
 */
export async function offerSetup(s: Services, startup: boolean): Promise<void> {
  const a = await s.setup.assess();
  if (!a.needed) {
    if (!startup) {
      const st = a.state;
      void vscode.window.showInformationMessage(st.kind === 'ready' ? `SecretShield ${st.version.raw} is already installed and working (${st.path}). Nothing to do.` : 'SecretShield setup is not needed: the executable comes from your settings, which the extension never changes.');
    }
    return;
  }
  if (!a.methods.length) {
    s.logger.warn(`setup: no method available. ${a.problems.join(' ')}`);
    const pick = await vscode.window.showErrorMessage(`SecretShield cannot be set up automatically on this machine. ${a.problems.join(' ')}`, GUIDE_BUTTON, 'Select Executable…');
    if (pick === GUIDE_BUTTON) {
      await vscode.commands.executeCommand('secretshield.installGuide');
    } else if (pick) {
      await vscode.commands.executeCommand('secretshield.selectExecutable');
    }
    return;
  }

  const recommended = a.methods[0];
  const buttons = ['Install', 'Other Options…', ...(startup ? ['Not Now', "Don't Ask Again"] : [])];
  const pick = await vscode.window.showInformationMessage(describePlan(a, recommended), ...buttons);
  if (pick === 'Install') {
    await runSetupFlow(s, recommended.id);
  } else if (pick === 'Other Options…') {
    const choice = await pickMethod(a.methods, true);
    if (choice === 'select') {
      await vscode.commands.executeCommand('secretshield.selectExecutable');
    } else if (choice === 'guide') {
      await vscode.commands.executeCommand('secretshield.installGuide');
    } else if (choice) {
      await runSetupFlow(s, choice);
    }
  } else if (pick === "Don't Ask Again") {
    await s.setup.store.setPromptDisabled(true);
    void vscode.window.showInformationMessage('OK. You can set up SecretShield any time with "SecretShield: Set Up SecretShield CLI…".');
  } else if (pick === 'Not Now' || (startup && pick === undefined)) {
    // Dismissing the prompt counts as "not now": do not ask again at every startup.
    await s.setup.store.snooze(Date.now() + SNOOZE_MS);
  }
}

/** The automatic first-run offer. Quiet unless setup is needed, allowed by settings and not snoozed. */
export async function maybeOfferOnStartup(s: Services): Promise<void> {
  const st = s.manager.state;
  if (!needsSetup(st) || !s.getConfig().offerSetupOnStartup || s.setup.store.promptDisabled || Date.now() < s.setup.store.snoozedUntil() || s.setup.running) {
    return;
  }
  await offerSetup(s, true);
}

export async function removeManagedInstall(s: Services): Promise<void> {
  const rec = s.setup.store.readInstall();
  if (!rec) {
    void vscode.window.showInformationMessage('This extension has not installed its own copy of SecretShield, so there is nothing to remove.');
    return;
  }
  const ok = await vscode.window.showWarningMessage(
    'Remove the SecretShield installed by this extension?',
    { modal: true, detail: `${rec.dir ?? rec.path}\n\nOnly the copy the extension installed is deleted. SecretShield installed any other way is not touched. Scanning stops working until SecretShield is available again.` },
    'Remove'
  );
  if (!ok) {
    return;
  }
  await s.setup.remove();
  void vscode.window.showInformationMessage(rec.method === 'pypi-user' ? 'The extension no longer uses its recorded copy. It was installed with "pip --user", so run "pip uninstall secretshield" if you also want it gone from Python.' : 'The extension-installed SecretShield was removed.');
}
