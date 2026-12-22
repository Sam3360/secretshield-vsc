import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RunFn, RunOptions, runProcess } from '../../src/cli/runner';

/**
 * Windows cannot start an extensionless file with a Node shebang through CreateProcess, so there the fake is
 * launched as `node <script> <args>` instead. That is done by a RunFn wrapper around the *real* runProcess, so
 * every production behaviour (shell:false, argument arrays, timeout, cancellation, output limits, tree kill)
 * is still what runs. Setting SS_FAKE_FORCE_LAUNCHER=1 uses the same strategy on Linux/macOS, which lets the
 * Windows code path be exercised (and verified) on any machine.
 */
export const needsLauncher = process.platform === 'win32' || process.env.SS_FAKE_FORCE_LAUNCHER === '1';

const samePath = (a: string, b: string): boolean => {
  const n = (p: string) => (process.platform === 'win32' ? path.normalize(p).toLowerCase() : path.normalize(p));
  return n(a) === n(b);
};

/**
 * A stand-in "secretshield" executable (a Node script) used to test the extension without Python.
 * It finds FAKE_SECRET_<letters/digits> markers, emits SARIF in SecretShield's real shape, and can be told
 * (via a scenario file) to misbehave: crash, print garbage, hang, exit with an error, etc.
 * The values it "detects" are obviously fake and are not real credentials.
 */
const SCRIPT = String.raw`#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const sc = process.env.FAKE_SS_SCENARIO ? JSON.parse(fs.readFileSync(process.env.FAKE_SS_SCENARIO, 'utf8')) : {};
const args = process.argv.slice(2);
const log = (o) => { if (process.env.FAKE_SS_LOG) fs.appendFileSync(process.env.FAKE_SS_LOG, JSON.stringify(o) + '\n'); };
// Write and wait for the data to be flushed: process.exit() straight after a pipe write can drop output on Windows.
const emit = (stream, s) => new Promise((resolve) => { if (!s) return resolve(); stream.write(s, () => resolve()); });
const done = async (code, out, err) => { await emit(process.stderr, err); await emit(process.stdout, out); process.exit(code); };
// A real scan of a project touches a handful of files. The fake reads *everything* under its cwd, so it refuses
// to run anywhere large (for example the shared OS temp directory, which can hold hundreds of thousands of files
// on a developer machine) and fails in milliseconds with a clear message instead of appearing to hang.
const LIMIT_FILES = 2000;
const LIMIT_BYTES = 20 * 1024 * 1024;
let seenFiles = 0; let seenBytes = 0;
class TooBig extends Error {}
function walk(dir, base, out) {
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { return out; } // unreadable directory: skip it, like a real scanner
  for (const n of names) {
    const p = path.join(dir, n);
    let st;
    try { st = fs.lstatSync(p); } catch (e) { continue; } // vanished or locked while we were walking
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) { if (n === 'node_modules' || n === '.git') continue; walk(p, base, out); continue; }
    if (!st.isFile()) continue;
    seenFiles++; seenBytes += st.size;
    if (seenFiles > LIMIT_FILES || seenBytes > LIMIT_BYTES) throw new TooBig('more than ' + LIMIT_FILES + ' files or ' + (LIMIT_BYTES >> 20) + ' MB');
    out.push(path.relative(base, p));
  }
  return out;
}
const META = new Set(['.secretshield-rules.toml','secretshield.toml','.secretshieldignore','.secretshield-baseline.json']);
async function main() {
  if (args[0] === '--version') {
    return done(sc.versionExit || 0, (sc.versionOutput !== undefined ? sc.versionOutput : 'secretshield ' + (sc.version || '0.13.2')) + '\n');
  }
  const sep = args.indexOf('--'); const target = sep >= 0 ? args[sep + 1] : '.';
  const cwd = process.cwd();
  if (path.resolve(cwd) === path.resolve(require('os').tmpdir())) {
    return done(71, '', 'fake secretshield: refusing to scan the shared OS temp directory (' + cwd + '). Run it in a private directory.\n');
  }
  let listed;
  try { listed = walk(cwd, cwd, []); } catch (e) {
    if (e instanceof TooBig) return done(71, '', 'fake secretshield: refusing to scan ' + cwd + ': ' + e.message + '.\n');
    throw e;
  }
  const files = {}; for (const f of listed) { try { files[f.split(path.sep).join('/')] = fs.readFileSync(path.join(process.cwd(), f), 'utf8'); } catch (e) {} }
  log({ args, cwd: process.cwd(), target, files, mode: (fs.statSync(process.cwd()).mode & 0o777), env: process.env.PYTHONIOENCODING });
  if (sc.sleepMs) await new Promise((r) => setTimeout(r, sc.sleepMs));
  if (sc.crashSignal) process.kill(process.pid, sc.crashSignal);
  if (sc.bigOutputBytes) { await emit(process.stdout, 'x'.repeat(sc.bigOutputBytes)); }
  if (sc.stdout !== undefined) { return done(sc.exitCode === undefined ? 0 : sc.exitCode, sc.stdout, sc.stderr); }
  if (args.includes('--baseline')) {
    fs.writeFileSync('.secretshield-baseline.json', JSON.stringify({ generated_at: '2026-01-01T00:00:00Z', findings: [{ id: 'abc', file: 'a', kind: 'k', line: 1 }] }));
    return done(sc.exitCode || 0, '\u2713 Baseline written to ' + path.resolve('.secretshield-baseline.json') + ' (1 finding(s))\n', sc.stderr);
  }
  const ignore = fs.existsSync('.secretshieldignore') ? fs.readFileSync('.secretshieldignore', 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#')) : [];
  const excludes = args.filter((a) => a.startsWith('--exclude=')).map((a) => a.slice(10));
  const results = []; let scanned = 0;
  for (const rel of Object.keys(files).sort()) {
    if (META.has(path.basename(rel))) continue;
    if (!/\.(py|js|ts|txt|json|env)$/.test(rel)) continue;
    if (ignore.some((g) => rel === g || (g.endsWith('/*') && rel.startsWith(g.slice(0, -1))))) continue;
    if (excludes.some((g) => rel.endsWith(g.replace(/^\*+/, '')))) continue;
    scanned++;
    const lines = files[rel].split('\n');
    lines.forEach((text, i) => { const re = /FAKE_SECRET_[A-Z0-9]+/g; let m; while ((m = re.exec(text))) {
      if (/secretshield:ignore/.test(text) || (i > 0 && /secretshield:ignore-next-line/.test(lines[i - 1]))) continue;
      results.push({ ruleId: 'secretshield.fake_token', ruleIndex: 0, level: sc.level || 'error', message: { text: 'Potential secret detected: Fake token. Rotate the credential and remove it from source code.' },
        locations: [{ physicalLocation: { artifactLocation: { uri: encodeURI(rel) }, region: { startLine: i + 1, startColumn: m.index + 1, endLine: i + 1, endColumn: m.index + 1 + m[0].length } } }] }); } });
  }
  const out = { $schema: 'x', version: '2.1.0', runs: [{ tool: { driver: { name: 'SecretShield', version: sc.version || '0.13.2', rules: [{ id: 'secretshield.fake_token', name: 'FakeToken', shortDescription: { text: 'Hardcoded fake token' }, fullDescription: { text: 'A fake token is present in source.' }, helpUri: 'https://example.invalid/help', help: { text: 'Rotate it.' }, defaultConfiguration: { level: 'error' }, properties: { 'security-severity': '7.5', precision: 'high' } }] } }, columnKind: 'utf16CodeUnits', invocations: [{ executionSuccessful: true, properties: { filesScanned: scanned } }], results }] };
  const code = sc.exitCode !== undefined ? sc.exitCode : (results.length ? 1 : 0);
  const oarg = args.find((a) => a.startsWith('--output='));
  if (oarg) {
    fs.mkdirSync(path.dirname(oarg.slice(9)), { recursive: true }); fs.writeFileSync(oarg.slice(9), JSON.stringify(out));
    return done(code, '\u2713 SARIF report written to ' + oarg.slice(9) + ' (' + results.length + ' finding(s))\n', sc.stderr);
  }
  return done(code, JSON.stringify(out, null, 2), sc.stderr);
}
main().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n', () => process.exit(70)); });
`;

export interface Scenario {
  version?: string;
  versionOutput?: string;
  versionExit?: number;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  sleepMs?: number;
  crashSignal?: string;
  bigOutputBytes?: number;
  level?: string;
}

export class FakeCli {
  readonly dir: string;
  /** What the extension is configured with. On Windows (or with the launcher forced) this is a placeholder .exe. */
  readonly exe: string;
  /** The Node script that implements the fake. */
  readonly script: string;
  readonly scenarioFile: string;
  readonly logFile: string;
  /** Launches the fake correctly on every platform, delegating to the real runProcess. Use for dependency injection. */
  readonly run: RunFn;

  constructor() {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-fakecli-'));
    this.scenarioFile = path.join(this.dir, 'scenario.json');
    this.logFile = path.join(this.dir, 'log.jsonl');
    this.script = path.join(this.dir, 'fake-secretshield.js');
    fs.writeFileSync(this.script, SCRIPT, { mode: 0o755 });
    if (needsLauncher) {
      // The resolver requires a file named *.exe on Windows. Its contents are never executed; the launcher
      // below runs the script with Node. (Garbage on purpose, so a direct exec attempt fails loudly.)
      this.exe = path.join(this.dir, 'secretshield.exe');
      fs.writeFileSync(this.exe, 'MZ placeholder: this file is never executed directly', { mode: 0o755 });
    } else {
      this.exe = path.join(this.dir, 'secretshield');
      fs.writeFileSync(this.exe, SCRIPT.replace('#!/usr/bin/env node', `#!${process.execPath}`), { mode: 0o755 });
    }
    this.run = this.makeRun(runProcess);
    this.scenario({});
    process.env.FAKE_SS_SCENARIO = this.scenarioFile;
    process.env.FAKE_SS_LOG = this.logFile;
  }

  /**
   * Wrap a RunFn so that starting the fake executable runs `node <script> <args>` when a launcher is needed.
   * Everything else (other programs, a deleted placeholder, all options) passes through unchanged, so a missing
   * executable still produces the real runner's spawn error.
   */
  makeRun(base: RunFn): RunFn {
    return (opts: RunOptions) => {
      if (needsLauncher && samePath(opts.command, this.exe) && fs.existsSync(this.exe)) {
        return base({ ...opts, command: process.execPath, args: [this.script, ...opts.args] });
      }
      return base(opts);
    };
  }

  /** Make a (freshly loaded) runner module use the launcher by default, as the extension's own CliManager does. */
  installOn(runnerModule: { runProcess: RunFn }): void {
    if (needsLauncher) {
      runnerModule.runProcess = this.makeRun(runnerModule.runProcess);
    }
  }

  scenario(s: Scenario): void {
    fs.writeFileSync(this.scenarioFile, JSON.stringify(s));
  }

  calls(): Array<{ args: string[]; cwd: string; files: Record<string, string>; mode: number; env?: string }> {
    if (!fs.existsSync(this.logFile)) {
      return [];
    }
    return fs.readFileSync(this.logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }

  scanCalls() {
    return this.calls().filter((c) => c.args[0] === 'scan');
  }

  resetLog(): void {
    fs.rmSync(this.logFile, { force: true });
  }

  dispose(): void {
    delete process.env.FAKE_SS_SCENARIO;
    delete process.env.FAKE_SS_LOG;
    rmrf(this.dir);
  }
}

export function tmpDir(prefix = 'ss-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rmrf(p: string): void {
  // Windows keeps directories locked briefly after the process that used them as its cwd has been killed.
  fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** Count leftover shadow directories created by the extension in the OS temp dir. */
export function shadowDirs(): string[] {
  return fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('secretshield-'));
}
