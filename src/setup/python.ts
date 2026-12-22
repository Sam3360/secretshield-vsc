import * as nodePath from 'path';
import { findAll, pathDirectories, ResolverFs, realFs } from '../cli/resolver';
import { RunFn } from '../cli/runner';
import { MIN_PYTHON } from './platform';

export interface PythonInfo {
  command: string;
  /** Arguments that must precede everything else (e.g. ["-3"] for the Windows `py` launcher). */
  prefixArgs: string[];
  version: [number, number, number];
  /** What the interpreter itself reports as its executable. */
  executable: string;
  label: string;
}

export interface PythonDetection {
  python?: PythonInfo;
  /** Every interpreter that ran, with its version, found or not usable. */
  seen: Array<{ label: string; version: string; usable: boolean }>;
  /** Human-readable reasons nothing usable was found. */
  problems: string[];
}

export interface PythonDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homedir: string;
  run: RunFn;
  fs?: ResolverFs;
  signal?: AbortSignal;
}

const PROBE = 'import json,sys;print(json.dumps([list(sys.version_info[:3]),sys.executable]))';
const fmt = (v: readonly number[]) => v.join('.');

function numericDesc(names: string[], key: RegExp): string[] {
  const n = (s: string) => Number((key.exec(s) ?? [])[1] ?? 0);
  return [...names].sort((a, b) => n(b) - n(a));
}

interface Candidate {
  command: string;
  prefixArgs: string[];
  label: string;
}

/** Where Python interpreters may live, as absolute paths. The workspace directory is never searched. */
export async function pythonCandidates(d: Pick<PythonDeps, 'platform' | 'env' | 'homedir' | 'fs'>): Promise<Candidate[]> {
  const f = d.fs ?? realFs;
  const out: Candidate[] = [];
  const add = (command: string, prefixArgs: string[] = []) => {
    if (!out.some((c) => c.command === command && c.prefixArgs.join(' ') === prefixArgs.join(' '))) {
      out.push({ command, prefixArgs, label: [command, ...prefixArgs].join(' ') });
    }
  };
  const dirs = pathDirectories(d);
  if (d.platform === 'win32') {
    const w = nodePath.win32;
    const local = d.env.LOCALAPPDATA ?? w.join(d.homedir, 'AppData', 'Local');
    const sysRoot = d.env.SystemRoot ?? d.env.windir ?? 'C:\\Windows';
    // The py launcher picks the newest installed Python 3 and is the most reliable entry point.
    for (const py of await findAll([...dirs, w.join(local, 'Programs', 'Python', 'Launcher'), sysRoot], ['py.exe'], d)) {
      add(py, ['-3']);
    }
    for (const exe of await findAll(dirs, ['python.exe', 'python3.exe'], d)) {
      add(exe);
    }
    const bases = [w.join(local, 'Programs', 'Python'), d.env.ProgramFiles ?? 'C:\\Program Files', 'C:\\'];
    for (const base of bases) {
      for (const name of numericDesc((await f.listDir(base)).filter((n) => /^Python3\d+$/i.test(n)), /(\d+)$/)) {
        for (const exe of await findAll([w.join(base, name)], ['python.exe'], d)) {
          add(exe);
        }
      }
    }
  } else {
    const p = nodePath.posix;
    const known = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', p.join(d.homedir, '.pyenv', 'shims'), p.join(d.homedir, '.local', 'bin')];
    for (const exe of await findAll([...dirs, ...known], ['python3', 'python'], d)) {
      add(exe);
    }
  }
  return out;
}

/**
 * Find a Python that can install SecretShield (3.10+). Each candidate is started once with a fixed one-line
 * program and judged by the version it reports.
 */
export async function detectPython(d: PythonDeps): Promise<PythonDetection> {
  const result: PythonDetection = { seen: [], problems: [] };
  const candidates = await pythonCandidates(d);
  if (!candidates.length) {
    result.problems.push('No Python interpreter was found.');
    return result;
  }
  for (const c of candidates) {
    if (d.signal?.aborted) {
      break;
    }
    if (d.platform === 'darwin' && c.command === '/usr/bin/python3') {
      // On a Mac without the Xcode command line tools this path is a stub that pops up an installer dialog.
      const probe = await d.run({ command: '/usr/bin/xcode-select', args: ['-p'], cwd: d.homedir, timeoutMs: 10_000, signal: d.signal }).catch(() => undefined);
      if (!probe || probe.exitCode !== 0) {
        result.problems.push('/usr/bin/python3 is only a placeholder until the Xcode command line tools are installed; it was not run.');
        continue;
      }
    }
    let r;
    try {
      r = await d.run({ command: c.command, args: [...c.prefixArgs, '-c', PROBE], cwd: d.homedir, timeoutMs: 20_000, signal: d.signal });
    } catch {
      result.problems.push(`${c.label} could not be started.`);
      continue;
    }
    if (r.cancelled) {
      break;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(r.stdout.trim().split(/\r?\n/).pop() ?? '');
    } catch {
      parsed = undefined;
    }
    const ok = r.exitCode === 0 && Array.isArray(parsed) && Array.isArray(parsed[0]) && parsed[0].length === 3 && parsed[0].every((n: unknown) => Number.isInteger(n)) && typeof parsed[1] === 'string';
    if (!ok) {
      // Windows Store "app execution aliases" and broken pyenv shims end up here.
      result.problems.push(`${c.label} did not run as a working Python.`);
      continue;
    }
    const version = (parsed as [number[], string])[0] as [number, number, number];
    const usable = version[0] > MIN_PYTHON[0] || (version[0] === MIN_PYTHON[0] && version[1] >= MIN_PYTHON[1]);
    result.seen.push({ label: c.label, version: fmt(version), usable });
    if (usable) {
      result.python = { command: c.command, prefixArgs: c.prefixArgs, version, executable: (parsed as [number[], string])[1], label: c.label };
      return result;
    }
    result.problems.push(`Python ${fmt(version)} (${c.label}) is too old: SecretShield needs ${MIN_PYTHON.join('.')} or newer.`);
  }
  if (!result.seen.length && !result.problems.length) {
    result.problems.push('No working Python interpreter was found.');
  }
  return result;
}
