import * as nodePath from 'path';
import * as fs from 'fs';

export interface ResolverFs {
  isFile(p: string): Promise<boolean>;
  isExecutable(p: string): Promise<boolean>;
  listDir(p: string): Promise<string[]>;
}

export const realFs: ResolverFs = {
  async isFile(p) {
    try {
      return (await fs.promises.stat(p)).isFile();
    } catch {
      return false;
    }
  },
  async isExecutable(p) {
    try {
      await fs.promises.access(p, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
  async listDir(p) {
    try {
      return await fs.promises.readdir(p);
    } catch {
      return [];
    }
  }
};

export interface ResolveInput {
  configured: string;
  /** Path of the copy installed by the extension's own setup, if any. Ranks after the setting, before PATH. */
  managed?: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homedir: string;
  fs?: ResolverFs;
}

export type ResolveSource = 'setting' | 'managed' | 'path' | 'known-location';

export type ResolveResult =
  | { ok: true; path: string; source: ResolveSource }
  | { ok: false; reason: 'invalid-setting' | 'not-found'; message: string; searched: string[] };

const BARE_NAME = /^[A-Za-z0-9._-]+$/;

export function executableNames(platform: NodeJS.Platform): string[] {
  return platform === 'win32' ? ['secretshield.exe'] : ['secretshield'];
}

function pathMod(platform: NodeJS.Platform) {
  return platform === 'win32' ? nodePath.win32 : nodePath.posix;
}

/** Order directory names such as "3.9", "3.12" or "Python312" by their numbers, highest first (a plain sort puts 3.12 before 3.9). */
function newestFirst(names: string[]): string[] {
  const key = (n: string) => n.match(/\d+/g)!.map(Number);
  return [...names].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
      const d = (kb[i] ?? 0) - (ka[i] ?? 0);
      if (d) {
        return d;
      }
    }
    return 0;
  });
}

/** Where installers put the program when it is not on the PATH seen by the extension host. */
export async function knownDirectories(input: ResolveInput): Promise<string[]> {
  const p = pathMod(input.platform);
  const f = input.fs ?? realFs;
  const dirs: string[] = [];
  const { env, homedir } = input;
  if (input.platform === 'win32') {
    const local = env.LOCALAPPDATA ?? p.join(homedir, 'AppData', 'Local');
    const roaming = env.APPDATA ?? p.join(homedir, 'AppData', 'Roaming');
    dirs.push(p.join(local, 'Programs', 'SecretShield'));
    for (const pf of [env.ProgramFiles, env['ProgramFiles(x86)']]) {
      if (pf) {
        dirs.push(p.join(pf, 'SecretShield'));
      }
    }
    for (const base of [p.join(roaming, 'Python'), p.join(local, 'Programs', 'Python')]) {
      for (const name of newestFirst((await f.listDir(base)).filter((n) => /^Python\d+$/i.test(n)))) {
        dirs.push(p.join(base, name, 'Scripts'));
      }
    }
  } else {
    dirs.push(p.join(homedir, '.local', 'bin'), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin');
    const libPy = p.join(homedir, 'Library', 'Python');
    for (const name of newestFirst((await f.listDir(libPy)).filter((n) => /^\d+\.\d+$/.test(n)))) {
      dirs.push(p.join(libPy, name, 'bin'));
    }
  }
  return dirs;
}

async function findIn(dirs: string[], names: string[], input: ResolveInput, searched: string[]): Promise<string | undefined> {
  const p = pathMod(input.platform);
  const f = input.fs ?? realFs;
  for (const dir of dirs) {
    // Relative or empty PATH entries mean "the current directory": never look there.
    if (!dir || !p.isAbsolute(dir)) {
      continue;
    }
    for (const name of names) {
      const candidate = p.join(dir, name);
      searched.push(candidate);
      if ((await f.isFile(candidate)) && (input.platform === 'win32' || (await f.isExecutable(candidate)))) {
        return candidate;
      }
    }
  }
  return undefined;
}

/** Validate a user-configured path. Returns an error message, or undefined if it is acceptable. */
async function validateConfiguredPath(abs: string, input: ResolveInput): Promise<string | undefined> {
  const f = input.fs ?? realFs;
  if (!(await f.isFile(abs))) {
    return `"${abs}" does not exist or is not a file.`;
  }
  if (input.platform === 'win32') {
    if (!/\.exe$/i.test(abs)) {
      return 'On Windows the SecretShield executable must be a .exe file (for example secretshield.exe).';
    }
  } else if (!(await f.isExecutable(abs))) {
    return `"${abs}" is not executable. Run: chmod +x "${abs}"`;
  }
  return undefined;
}

/**
 * Locate the SecretShield executable.
 * Order: the `secretshield.executablePath` setting (never silently overridden), then PATH, then known install locations.
 * The workspace directory is never searched, and nothing is run through a shell.
 */
export async function resolveExecutable(input: ResolveInput): Promise<ResolveResult> {
  const p = pathMod(input.platform);
  const searched: string[] = [];
  let configured = input.configured.trim();

  if (configured) {
    if (/[\u0000-\u001f]/.test(configured)) {
      return { ok: false, reason: 'invalid-setting', searched, message: 'secretshield.executablePath contains control characters.' };
    }
    if (configured === '~' || configured.startsWith('~/') || configured.startsWith('~\\')) {
      configured = p.join(input.homedir, configured.slice(1));
    }
    if (p.isAbsolute(configured)) {
      searched.push(configured);
      const err = await validateConfiguredPath(configured, input);
      return err
        ? { ok: false, reason: 'invalid-setting', searched, message: `secretshield.executablePath: ${err}` }
        : { ok: true, path: configured, source: 'setting' };
    }
    if (!BARE_NAME.test(configured)) {
      return {
        ok: false,
        reason: 'invalid-setting',
        searched,
        message: 'secretshield.executablePath must be an absolute path or a plain command name such as "ss".'
      };
    }
    const names = input.platform === 'win32' && !/\.exe$/i.test(configured) ? [configured + '.exe'] : [configured];
    const found = await findIn(splitPath(input), names, input, searched);
    return found
      ? { ok: true, path: found, source: 'setting' }
      : { ok: false, reason: 'invalid-setting', searched, message: `secretshield.executablePath: "${configured}" was not found on PATH.` };
  }

  if (input.managed) {
    searched.push(input.managed);
    const f = input.fs ?? realFs;
    if (p.isAbsolute(input.managed) && (await f.isFile(input.managed)) && (input.platform === 'win32' || (await f.isExecutable(input.managed)))) {
      return { ok: true, path: input.managed, source: 'managed' };
    }
    // A recorded install that has been deleted or damaged is ignored; detection continues below.
  }

  const names = executableNames(input.platform);
  const onPath = await findIn(splitPath(input), names, input, searched);
  if (onPath) {
    return { ok: true, path: onPath, source: 'path' };
  }
  const known = await findIn(await knownDirectories(input), names, input, searched);
  if (known) {
    return { ok: true, path: known, source: 'known-location' };
  }
  return { ok: false, reason: 'not-found', searched, message: 'The SecretShield executable was not found.' };
}

/** Every executable called one of `names` in the given directories, in order (relative directories are skipped). */
export async function findAll(dirs: string[], names: string[], input: Pick<ResolveInput, 'platform' | 'fs'>): Promise<string[]> {
  const p = pathMod(input.platform);
  const f = input.fs ?? realFs;
  const out: string[] = [];
  for (const dir of dirs) {
    if (!dir || !p.isAbsolute(dir)) {
      continue;
    }
    for (const name of names) {
      const candidate = p.join(dir, name);
      if ((await f.isFile(candidate)) && (input.platform === 'win32' || (await f.isExecutable(candidate))) && !out.includes(candidate)) {
        out.push(candidate);
      }
    }
  }
  return out;
}

/** The directories of the PATH variable (case-insensitive name on Windows). */
export function pathDirectories(input: Pick<ResolveInput, 'platform' | 'env'>): string[] {
  return splitPath(input as ResolveInput);
}

function splitPath(input: ResolveInput): string[] {
  const key = Object.keys(input.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const sep = input.platform === 'win32' ? ';' : ':';
  return (input.env[key] ?? '').split(sep).map((s) => s.trim().replace(/^"(.*)"$/, '$1'));
}
