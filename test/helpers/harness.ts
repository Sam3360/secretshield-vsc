/* eslint-disable @typescript-eslint/no-explicit-any */
import './installMock';
import * as fs from 'fs';
import * as path from 'path';
import { FakeCli, rmrf, tmpDir } from './fakeCli';
import { makeDoc, resetMock, state, Uri, MockDoc } from './vscodeMock';

export interface Harness {
  fake: FakeCli;
  ws: string;
  ctx: { subscriptions: Array<{ dispose(): void }> };
  api: { services: any; ready: Promise<void> };
  write(rel: string, text: string): string;
  open(rel: string, text?: string, o?: { dirty?: boolean; languageId?: string }): MockDoc;
  run(cmd: string, ...args: any[]): Promise<any>;
  /** "Click" the first of these buttons whenever a message offers one of them. */
  click(...labels: string[]): void;
  dispose(): Promise<void>;
}

export interface HarnessOptions {
  files?: Record<string, string>;
  settings?: Record<string, any>;
  extraFolders?: string[];
  noActivate?: boolean;
  version?: string;
}

export async function makeHarness(o: HarnessOptions = {}): Promise<Harness> {
  resetMock();
  const fake = new FakeCli();
  if (o.version) {
    fake.scenario({ version: o.version });
  }
  const ws = fs.realpathSync(tmpDir('ss-ws-'));
  for (const [rel, text] of Object.entries(o.files ?? {})) {
    fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
    fs.writeFileSync(path.join(ws, rel), text);
  }
  state.folders = [ws, ...(o.extraFolders ?? [])].map((p, index) => ({ uri: Uri.file(p), name: path.basename(p), index }));
  state.settings = { 'secretshield.executablePath': fake.exe, ...(o.settings ?? {}) };
  const ctx = { subscriptions: [] as Array<{ dispose(): void }> };
  // Load after the mock is installed. Fresh module instances per test keep module-level state from leaking.
  for (const k of Object.keys(require.cache)) {
    if (k.includes(`${path.sep}out${path.sep}src${path.sep}`)) {
      delete require.cache[k];
    }
  }
  // The extension builds its own CliManager with the production runner. On Windows (or with the launcher
  // forced) the fake has to be started through Node, so wrap the freshly loaded runner before the extension
  // captures it. The wrapper delegates to that real runProcess: only the command/args pair changes.
  fake.installOn(require('../../src/cli/runner'));
  const ext = require('../../src/extension');
  const api = await ext.activate(ctx);
  await api.ready;
  const h: Harness = {
    fake,
    ws,
    ctx,
    api,
    write(rel, text) {
      const p = path.join(ws, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text);
      return p;
    },
    open(rel, text, od = {}) {
      const p = path.join(ws, rel);
      const d = makeDoc(p, text ?? fs.readFileSync(p, 'utf8'), od);
      state.docs.push(d);
      state.activeDoc = d;
      return d;
    },
    run: (cmd, ...args) => state.commands.get(`secretshield.${cmd}`)!(...args),
    click(...labels) {
      state.responder = (m) => m.buttons.find((b) => labels.includes(b));
    },
    async dispose() {
      ext.deactivate();
      for (const d of ctx.subscriptions.splice(0).reverse()) {
        try {
          d.dispose();
        } catch {
          /* ignore */
        }
      }
      fake.dispose();
      rmrf(ws);
    }
  };
  if (o.noActivate) {
    return h;
  }
  return h;
}

export const FAKE = 'FAKE_SECRET_ABCDEF123456';
