import * as fs from 'fs';
import * as nodePath from 'path';

/** The subset of vscode.Memento that setup needs, so the core stays free of the vscode module. */
export interface Memento {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void>;
}

export type InstallMethod = 'pypi-venv' | 'pypi-user' | 'standalone';

/** The copy of SecretShield that the extension installed itself. */
export interface ManagedInstall {
  method: InstallMethod;
  /** Absolute path of the executable. */
  path: string;
  version: string;
  installedAt: string;
  /** Directory owned by the extension that holds the install (removed on cleanup). Absent for `pip --user`. */
  dir?: string;
}

export const RECORD_FILE = 'managed-install.json';
const KEY_DISABLED = 'secretshield.setup.promptDisabled';
const KEY_SNOOZE = 'secretshield.setup.snoozeUntil';

function isManaged(v: unknown): v is ManagedInstall {
  const o = v as ManagedInstall;
  return (
    !!o &&
    typeof o === 'object' &&
    (o.method === 'pypi-venv' || o.method === 'pypi-user' || o.method === 'standalone') &&
    typeof o.path === 'string' &&
    o.path.length > 0 &&
    typeof o.version === 'string' &&
    typeof o.installedAt === 'string' &&
    (o.dir === undefined || typeof o.dir === 'string')
  );
}

/**
 * Persistent, per-machine bookkeeping for setup. Nothing here is sent anywhere.
 *  - The managed-install record is a JSON file in the extension's storage directory rather than VS Code state,
 *    because several windows can run at once and `globalState` is not re-read across windows.
 *  - Prompt preferences use VS Code's global state.
 */
export class SetupStore {
  private readonly recordPath: string;
  constructor(
    private readonly memento: Memento,
    private readonly storageDir: string
  ) {
    this.recordPath = nodePath.join(storageDir, RECORD_FILE);
  }

  readInstall(): ManagedInstall | undefined {
    try {
      const v: unknown = JSON.parse(fs.readFileSync(this.recordPath, 'utf8'));
      return isManaged(v) ? v : undefined;
    } catch {
      return undefined;
    }
  }

  /** Atomic: write a temporary file, then rename it over the record. */
  async writeInstall(i: ManagedInstall): Promise<void> {
    await fs.promises.mkdir(this.storageDir, { recursive: true });
    const tmp = `${this.recordPath}.${process.pid}.${Date.now()}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(i, null, 2), { mode: 0o600 });
    await fs.promises.rename(tmp, this.recordPath);
  }

  async clearInstall(): Promise<void> {
    await fs.promises.rm(this.recordPath, { force: true });
  }

  /** "Don't ask again" for the proactive startup prompt. Manual setup always stays available. */
  get promptDisabled(): boolean {
    return this.memento.get<boolean>(KEY_DISABLED) === true;
  }
  setPromptDisabled(v: boolean): Thenable<void> {
    return this.memento.update(KEY_DISABLED, v ? true : undefined);
  }

  snoozedUntil(): number {
    const v = this.memento.get<number>(KEY_SNOOZE);
    return typeof v === 'number' ? v : 0;
  }
  snooze(untilMs: number): Thenable<void> {
    return this.memento.update(KEY_SNOOZE, untilMs);
  }
}
