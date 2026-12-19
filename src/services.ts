import * as vscode from 'vscode';
import { CliManager } from './cli/manager';
import { ScanCoordinator, Semaphore } from './scanning/coordinator';
import { ResultsStore } from './scanning/resultsStore';
import { ExtensionConfig } from './utils/config';
import { Logger } from './utils/logger';

export interface Services {
  context: vscode.ExtensionContext;
  store: ResultsStore;
  manager: CliManager;
  coordinator: ScanCoordinator;
  semaphore: Semaphore;
  logger: Logger;
  getConfig(): ExtensionConfig;
}
