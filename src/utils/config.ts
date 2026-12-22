import * as vscode from 'vscode';
import { validateExcludePatterns, validateTimeoutSeconds } from './configValidation';

export interface ExtensionConfig {
  executablePath: string;
  scanOnSave: boolean;
  scanOnOpen: boolean;
  enableDiagnostics: boolean;
  showNotifications: boolean;
  offerSetupOnStartup: boolean;
  excludePatterns: string[];
  scanTimeoutMs: number;
  issues: string[];
}

export function readConfig(): ExtensionConfig {
  const c = vscode.workspace.getConfiguration('secretshield');
  const ex = validateExcludePatterns(c.get<unknown>('excludePatterns'));
  const t = validateTimeoutSeconds(c.get<unknown>('scanTimeoutSeconds'));
  const issues = [...ex.issues];
  if (t.issue) {
    issues.push(t.issue);
  }
  // Only the user-level value is honoured for the executable (the setting is machine-scoped).
  const exe = c.get<unknown>('executablePath');
  return {
    executablePath: typeof exe === 'string' ? exe : '',
    scanOnSave: c.get<boolean>('scanOnSave') === true,
    scanOnOpen: c.get<boolean>('scanOnOpen') === true,
    enableDiagnostics: c.get<boolean>('enableDiagnostics') !== false,
    showNotifications: c.get<boolean>('showNotifications') !== false,
    offerSetupOnStartup: c.get<boolean>('offerSetupOnStartup') !== false,
    excludePatterns: ex.patterns,
    scanTimeoutMs: t.seconds * 1000,
    issues
  };
}
