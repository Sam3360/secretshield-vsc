import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Files SecretShield reads from its working directory. Copying them makes a one-file scan behave like a workspace scan. */
export const CONFIG_FILES = ['secretshield.toml', '.secretshieldignore', '.secretshield-rules.toml', '.secretshield-baseline.json'];
const MAX_CONFIG_BYTES = 5 * 1024 * 1024;

/** Every live shadow directory, so deactivation can remove any that a crashed scan left behind. */
const live = new Set<string>();

export interface Shadow {
  root: string;
  /** Path of the scanned file relative to root, using the platform separator. */
  relPath: string;
  /** Whether SecretShield's configuration was copied (false for files outside every workspace folder). */
  withConfig: boolean;
  cleanup(): Promise<string | undefined>;
}

export interface ShadowInput {
  /** The workspace folder that contains the file, if any. */
  workspaceRoot?: string;
  /** Path of the file relative to workspaceRoot, or just a file name when outside a workspace. */
  relPath: string;
  /** Exact current editor contents. */
  content: string;
}

function assertSafeRelative(rel: string): string {
  const norm = path.normalize(rel);
  if (!norm || path.isAbsolute(norm) || norm === '..' || norm.startsWith('..' + path.sep) || norm.includes('\0')) {
    throw new Error('Refusing to create a temporary copy at an unsafe relative path.');
  }
  return norm;
}

/**
 * Create a private temporary directory holding the editor buffer (at the same relative path as the real
 * file) plus SecretShield's configuration files. Scanning "." there applies the same ignore rules,
 * custom rules and baseline as a workspace scan, and works for unsaved edits.
 * The directory is mode 0700 and files 0600; cleanup() removes it.
 */
export async function createShadow(input: ShadowInput): Promise<Shadow> {
  const rel = assertSafeRelative(input.relPath);
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'secretshield-'));
  live.add(root);
  const cleanup = async (): Promise<string | undefined> => {
    try {
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      live.delete(root);
      return undefined;
    } catch (e) {
      return `Could not remove temporary directory ${root}: ${(e as Error).message}`;
    }
  };
  try {
    await fs.promises.chmod(root, 0o700);
    const target = path.join(root, rel);
    if (path.relative(root, target).startsWith('..')) {
      throw new Error('Refusing to write outside the temporary directory.');
    }
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, input.content, { encoding: 'utf8', mode: 0o600 });
    let withConfig = false;
    if (input.workspaceRoot) {
      for (const name of CONFIG_FILES) {
        const src = path.join(input.workspaceRoot, name);
        try {
          const st = await fs.promises.stat(src);
          if (!st.isFile() || st.size > MAX_CONFIG_BYTES) {
            continue;
          }
          await fs.promises.writeFile(path.join(root, name), await fs.promises.readFile(src), { mode: 0o600 });
          withConfig = true;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw e;
          }
        }
      }
    }
    return { root, relPath: rel, withConfig, cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

/** Synchronous best-effort removal of leftovers; used from deactivate(). */
export function cleanupAllShadowsSync(): number {
  let n = 0;
  for (const root of [...live]) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      live.delete(root);
      n++;
    } catch {
      /* best effort */
    }
  }
  return n;
}

export function liveShadowCount(): number {
  return live.size;
}
