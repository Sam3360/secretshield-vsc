import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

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
if (args[0] === '--version') { process.stdout.write((sc.versionOutput !== undefined ? sc.versionOutput : 'secretshield ' + (sc.version || '0.13.2')) + '\n'); process.exit(sc.versionExit || 0); }
function walk(dir, base, out) {
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n); const st = fs.statSync(p);
    if (st.isDirectory()) { if (n === 'node_modules' || n === '.git') continue; walk(p, base, out); } else out.push(path.relative(base, p));
  }
  return out;
}
const META = new Set(['.secretshield-rules.toml','secretshield.toml','.secretshieldignore','.secretshield-baseline.json']);
const sep = args.indexOf('--'); const target = sep >= 0 ? args[sep + 1] : '.';
const files = {}; for (const f of walk(process.cwd(), process.cwd(), [])) { try { files[f.split(path.sep).join('/')] = fs.readFileSync(path.join(process.cwd(), f), 'utf8'); } catch (e) {} }
log({ args, cwd: process.cwd(), files, mode: (fs.statSync(process.cwd()).mode & 0o777), env: process.env.PYTHONIOENCODING });
if (sc.stderr) process.stderr.write(sc.stderr);
const finish = () => {
  if (sc.crashSignal) process.kill(process.pid, sc.crashSignal);
  if (sc.bigOutputBytes) { process.stdout.write('x'.repeat(sc.bigOutputBytes)); }
  if (sc.stdout !== undefined) { process.stdout.write(sc.stdout); process.exit(sc.exitCode === undefined ? 0 : sc.exitCode); }
  if (args.includes('--baseline')) {
    const n = Object.keys(files).length;
    fs.writeFileSync('.secretshield-baseline.json', JSON.stringify({ generated_at: '2026-01-01T00:00:00Z', findings: [{ id: 'abc', file: 'a', kind: 'k', line: 1 }] }));
    process.stdout.write('\u2713 Baseline written to ' + path.resolve('.secretshield-baseline.json') + ' (1 finding(s))\n'); process.exit(sc.exitCode || 0);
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
  const oarg = args.find((a) => a.startsWith('--output='));
  if (oarg) { fs.mkdirSync(path.dirname(oarg.slice(9)), { recursive: true }); fs.writeFileSync(oarg.slice(9), JSON.stringify(out)); process.stdout.write('\u2713 SARIF report written to ' + oarg.slice(9) + ' (' + results.length + ' finding(s))\n'); }
  else process.stdout.write(JSON.stringify(out, null, 2));
  process.exit(sc.exitCode !== undefined ? sc.exitCode : (results.length ? 1 : 0));
};
if (sc.sleepMs) setTimeout(finish, sc.sleepMs); else finish();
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
  readonly exe: string;
  readonly scenarioFile: string;
  readonly logFile: string;

  constructor() {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-fakecli-'));
    this.exe = path.join(this.dir, 'secretshield');
    this.scenarioFile = path.join(this.dir, 'scenario.json');
    this.logFile = path.join(this.dir, 'log.jsonl');
    fs.writeFileSync(this.exe, SCRIPT.replace('#!/usr/bin/env node', `#!${process.execPath}`), { mode: 0o755 });
    this.scenario({});
    process.env.FAKE_SS_SCENARIO = this.scenarioFile;
    process.env.FAKE_SS_LOG = this.logFile;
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
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

export function tmpDir(prefix = 'ss-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rmrf(p: string): void {
  fs.rmSync(p, { recursive: true, force: true });
}

/** Count leftover shadow directories created by the extension in the OS temp dir. */
export function shadowDirs(): string[] {
  return fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('secretshield-'));
}
