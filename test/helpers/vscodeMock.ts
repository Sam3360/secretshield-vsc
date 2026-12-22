/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A hand-written stand-in for the subset of the `vscode` API the extension uses, so the extension layer
 * can be exercised under plain mocha. It is NOT a real extension host: see test/e2e for that.
 */
import * as fs from 'fs';
import * as path from 'path';
import Module = require('module');

type Disposable = { dispose(): void };

export class Position {
  constructor(public line: number, public character: number) {}
}
export class Range {
  start: Position;
  end: Position;
  constructor(a: number | Position, b: number | Position, c?: number, d?: number) {
    if (typeof a === 'number') {
      this.start = new Position(a, b as number);
      this.end = new Position(c as number, d as number);
    } else {
      this.start = a;
      this.end = b as Position;
    }
  }
}
export class Selection extends Range {}

export class Uri {
  raw?: string;
  private nativePath?: string;
  constructor(public scheme: string, public path: string, public query = '') {}
  static file(p: string): Uri {
    const u = new Uri('file', p.replace(/\\/g, '/'));
    u.nativePath = p; // VS Code's fsPath uses the platform's separators (backslashes on Windows)
    return u;
  }
  static parse(s: string): Uri {
    const m = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(s)!;
    const u = new Uri(m[1], m[2]);
    u.raw = s;
    return u;
  }
  static from(c: { scheme: string; path: string }): Uri {
    return new Uri(c.scheme, c.path);
  }
  static joinPath(base: Uri, ...parts: string[]): Uri {
    return Uri.file(path.join(base.fsPath, ...parts));
  }
  get fsPath(): string {
    return this.nativePath ?? this.path;
  }
  toString(): string {
    return this.raw ?? `${this.scheme}://${this.path}`;
  }
}

export enum DiagnosticSeverity { Error = 0, Warning = 1, Information = 2, Hint = 3 }
export class Diagnostic {
  source?: string;
  code?: any;
  constructor(public range: Range, public message: string, public severity: DiagnosticSeverity = DiagnosticSeverity.Error) {}
}
export class ThemeIcon {
  static File = new ThemeIcon('file');
  constructor(public id: string, public color?: any) {}
}
export class ThemeColor {
  constructor(public id: string) {}
}
export class MarkdownString {
  value = '';
  appendMarkdown(s: string) {
    this.value += s;
    return this;
  }
  constructor(v = '') {
    this.value = v;
  }
}
export enum TreeItemCollapsibleState { None = 0, Collapsed = 1, Expanded = 2 }
export class TreeItem {
  description?: string;
  tooltip?: any;
  iconPath?: any;
  command?: any;
  contextValue?: string;
  resourceUri?: Uri;
  id?: string;
  constructor(public label: string, public collapsibleState: TreeItemCollapsibleState = 0) {}
}
export class EventEmitter<T> {
  private ls = new Set<(e: T) => void>();
  event = (l: (e: T) => void): Disposable => {
    this.ls.add(l);
    return { dispose: () => this.ls.delete(l) };
  };
  fire(e?: T) {
    [...this.ls].forEach((l) => l(e as T));
  }
  dispose() {
    this.ls.clear();
  }
}
export enum ProgressLocation { Notification = 15, Window = 10 }
export enum ConfigurationTarget { Global = 1 }
export enum EndOfLine { LF = 1, CRLF = 2 }
export enum FileType { File = 1, Directory = 2 }
export enum StatusBarAlignment { Left = 1 }
export enum TextEditorRevealType { InCenterIfOutsideViewport = 2 }
export class WorkspaceEdit {
  ops: any[] = [];
  insert(uri: Uri, pos: Position, text: string) {
    this.ops.push({ type: 'insert', uri, pos, text });
  }
  createFile(uri: Uri, _o?: any) {
    this.ops.push({ type: 'create', uri });
  }
}

class Collection {
  map = new Map<string, Diagnostic[]>();
  set(uri: Uri, d: Diagnostic[]) {
    this.map.set(uri.fsPath, d);
  }
  delete(uri: Uri) {
    this.map.delete(uri.fsPath);
  }
  clear() {
    this.map.clear();
  }
  dispose() {
    this.map.clear();
  }
  get(fsPath: string) {
    return this.map.get(fsPath);
  }
}

export interface MockDoc {
  uri: Uri;
  languageId: string;
  version: number;
  isDirty: boolean;
  isClosed: boolean;
  eol: EndOfLine;
  lineCount: number;
  getText(): string;
  lineAt(n: number): { text: string; range: Range };
  save(): Promise<boolean>;
}

export function makeDoc(fsPath: string, text: string, o: { dirty?: boolean; languageId?: string; eol?: EndOfLine } = {}): MockDoc {
  const doc: any = {
    uri: Uri.file(fsPath),
    languageId: o.languageId ?? 'python',
    version: 1,
    isDirty: !!o.dirty,
    isClosed: false,
    eol: o.eol ?? EndOfLine.LF,
    _text: text,
    getText() {
      return this._text;
    },
    get lineCount() {
      return this._text.split('\n').length;
    },
    lineAt(n: number) {
      const t = this._text.split('\n')[n] ?? '';
      return { text: t, range: new Range(n, 0, n, t.length) };
    },
    async save() {
      this.isDirty = false;
      fs.writeFileSync(fsPath, this._text);
      return true;
    }
  };
  return doc;
}

/** Everything a test may want to program or inspect. */
export interface MockState {
  settings: Record<string, any>;
  folders: Array<{ uri: Uri; name: string; index: number }>;
  docs: MockDoc[];
  activeDoc?: MockDoc;
  trusted: boolean;
  commands: Map<string, (...a: any[]) => any>;
  executed: Array<{ id: string; args: any[] }>;
  messages: Array<{ level: string; text: string; options?: any; buttons: string[] }>;
  /** Button label to "click" for the next message(s), in order; undefined means dismiss. */
  answers: Array<string | undefined>;
  clipboard: string;
  collections: Collection[];
  terminals: Array<{ opts: any; shown: boolean }>;
  contexts: Record<string, any>;
  external: string[];
  closeTerminalListeners: Array<(t: any) => void>;
  openDialogResult?: Uri[];
  saveDialogResult?: Uri;
  changeDocListeners: Array<(e: any) => void>;
  saveDocListeners: Array<(d: any) => void>;
  configListeners: Array<(e: any) => void>;
  appliedEdits: WorkspaceEdit[];
  progressTokens: Array<{ cancel(): void }>;
  responder?: (m: { level: string; text: string; options?: any; buttons: string[] }) => string | undefined;
  quickPick?: (items: any[]) => any;
  quickPicks: Array<{ items: any[]; options?: any }>;
}

export const state: MockState = {} as MockState;

export function resetMock(): void {
  Object.assign(state, {
    settings: {},
    folders: [],
    docs: [],
    activeDoc: undefined,
    trusted: true,
    commands: new Map(),
    executed: [],
    messages: [],
    answers: [],
    clipboard: '',
    collections: [],
    terminals: [],
    contexts: {},
    external: [],
    closeTerminalListeners: [],
    openDialogResult: undefined,
    saveDialogResult: undefined,
    changeDocListeners: [],
    saveDocListeners: [],
    configListeners: [],
    appliedEdits: [],
    progressTokens: [],
    responder: undefined,
    quickPick: undefined,
    quickPicks: []
  } as MockState);
}
resetMock();

function message(level: string) {
  return async (text: string, ...rest: any[]) => {
    const options = rest[0] && typeof rest[0] === 'object' ? rest.shift() : undefined;
    const m = { level, text, options, buttons: rest as string[] };
    state.messages.push(m);
    if (state.responder) {
      return state.responder(m);
    }
    return state.answers.length ? state.answers.shift() : undefined;
  };
}

function insideOrEqual(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const noopDisposable = { dispose() {} };
const listener = (arr: any[]) => (l: any) => {
  arr.push(l);
  return { dispose: () => arr.splice(arr.indexOf(l), 1) };
};

export const workspace = {
  get workspaceFolders() {
    return state.folders.length ? state.folders : undefined;
  },
  get isTrusted() {
    return state.trusted;
  },
  get textDocuments() {
    return state.docs;
  },
  getConfiguration(section: string) {
    return {
      get: (k: string) => state.settings[`${section}.${k}`],
      update: async (k: string, v: any) => {
        state.settings[`${section}.${k}`] = v;
      }
    };
  },
  getWorkspaceFolder(uri: Uri) {
    return state.folders.find((f) => insideOrEqual(f.uri.fsPath, uri.fsPath));
  },
  /** Like VS Code: relative to the containing folder and always with forward slashes. */
  asRelativePath(p: any) {
    const fsPath = typeof p === 'string' ? p : p.fsPath;
    const f = state.folders.find((x) => insideOrEqual(x.uri.fsPath, fsPath) && x.uri.fsPath !== fsPath);
    return f ? path.relative(f.uri.fsPath, fsPath).split(path.sep).join('/') : fsPath;
  },
  fs: {
    async stat(uri: Uri) {
      const st = fs.statSync(uri.fsPath);
      return { type: st.isDirectory() ? FileType.Directory : FileType.File };
    }
  },
  async openTextDocument(arg: any) {
    if (arg instanceof Uri) {
      const found = state.docs.find((d) => d.uri.fsPath === arg.fsPath);
      if (found) {
        return found;
      }
      if (arg.scheme === 'file') {
        const d = makeDoc(arg.fsPath, fs.existsSync(arg.fsPath) ? fs.readFileSync(arg.fsPath, 'utf8') : '', { languageId: arg.fsPath.endsWith('.secretshieldignore') ? 'ignore' : 'python' });
        state.docs.push(d);
        return d;
      }
      return makeDoc(arg.fsPath, '', { languageId: 'markdown' });
    }
    return arg;
  },
  async applyEdit(edit: WorkspaceEdit) {
    state.appliedEdits.push(edit);
    for (const op of edit.ops) {
      if (op.type === 'create') {
        if (!fs.existsSync(op.uri.fsPath)) {
          fs.writeFileSync(op.uri.fsPath, '');
        }
        if (!state.docs.find((d) => d.uri.fsPath === op.uri.fsPath)) {
          state.docs.push(makeDoc(op.uri.fsPath, '', { languageId: 'ignore' }));
        }
      }
      if (op.type === 'insert') {
        let d: any = state.docs.find((x) => x.uri.fsPath === op.uri.fsPath);
        if (!d) {
          d = makeDoc(op.uri.fsPath, fs.readFileSync(op.uri.fsPath, 'utf8'));
          state.docs.push(d);
        }
        const lines = d._text.split('\n');
        const before = lines.slice(0, op.pos.line).join('\n') + (op.pos.line > 0 ? '\n' : '');
        const lineStr = lines[op.pos.line] ?? '';
        const rest = lines.slice(op.pos.line + 1);
        d._text = before + lineStr.slice(0, op.pos.character) + op.text + lineStr.slice(op.pos.character) + (rest.length ? '\n' + rest.join('\n') : '');
        d.isDirty = true;
        d.version++;
      }
    }
    return true;
  },
  registerTextDocumentContentProvider: () => noopDisposable,
  onDidChangeConfiguration: listener([]) as any,
  onDidGrantWorkspaceTrust: () => noopDisposable,
  onDidChangeWorkspaceFolders: () => noopDisposable,
  onDidSaveTextDocument: (l: any) => listener(state.saveDocListeners as any)(l),
  onDidOpenTextDocument: () => noopDisposable,
  onDidChangeTextDocument: (l: any) => listener(state.changeDocListeners as any)(l),
  onDidDeleteFiles: () => noopDisposable,
  onDidRenameFiles: () => noopDisposable
};

export const window = {
  get activeTextEditor() {
    return state.activeDoc ? { document: state.activeDoc, selection: undefined as any, revealRange() {} } : undefined;
  },
  showInformationMessage: message('info'),
  showWarningMessage: message('warn'),
  showErrorMessage: message('error'),
  createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
  createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
  createTreeView: () => noopDisposable,
  async showQuickPick(items: any[], options?: any) {
    state.quickPicks.push({ items, options });
    return state.quickPick ? state.quickPick(items) : items[0];
  },
  async showOpenDialog() {
    return state.openDialogResult;
  },
  async showSaveDialog() {
    return state.saveDialogResult;
  },
  async showTextDocument(arg: any) {
    return { selection: undefined, revealRange() {}, document: arg };
  },
  async withProgress(_o: any, task: (p: any, t: any) => Promise<any>) {
    const handlers: Array<() => void> = [];
    const token = { onCancellationRequested: (h: () => void) => handlers.push(h) };
    state.progressTokens.push({ cancel: () => handlers.forEach((h) => h()) });
    return task({ report() {} }, token);
  },
  createTerminal(opts: any) {
    const t = { opts, shown: false, show() { this.shown = true; } };
    state.terminals.push(t as any);
    return t;
  },
  onDidCloseTerminal: (l: any) => listener(state.closeTerminalListeners)(l)
};

export const commands = {
  registerCommand(id: string, fn: (...a: any[]) => any) {
    state.commands.set(id, fn);
    return { dispose: () => state.commands.delete(id) };
  },
  async executeCommand(id: string, ...args: any[]) {
    state.executed.push({ id, args });
    if (id === 'setContext') {
      state.contexts[args[0]] = args[1];
      return;
    }
    const fn = state.commands.get(id);
    return fn ? fn(...args) : undefined;
  }
};

export const languages = {
  createDiagnosticCollection() {
    const c = new Collection();
    state.collections.push(c);
    return c;
  },
  async setTextDocumentLanguage(d: any) {
    return d;
  }
};

export const env = {
  clipboard: {
    async writeText(t: string) {
      state.clipboard = t;
    }
  },
  async openExternal(u: Uri) {
    state.external.push(u.toString());
    return true;
  }
};

const mock: Record<string, unknown> = {
  Position, Range, Selection, Uri, Diagnostic, DiagnosticSeverity, ThemeIcon, ThemeColor, MarkdownString,
  TreeItem, TreeItemCollapsibleState, EventEmitter, ProgressLocation, ConfigurationTarget, EndOfLine, FileType,
  StatusBarAlignment, TextEditorRevealType, WorkspaceEdit, workspace, window, commands, languages, env
};

let installed = false;
export function installVscodeMock(): void {
  if (installed) {
    return;
  }
  installed = true;
  const M = Module as any;
  const orig = M._load;
  M._load = function (request: string, ...rest: any[]) {
    if (request === 'vscode') {
      return mock;
    }
    return orig.call(this, request, ...rest);
  };
}

export function collection(): Collection {
  return state.collections[state.collections.length - 1];
}
