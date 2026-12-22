/** Comment syntax per VS Code language id. SecretShield only looks for the marker text, so any valid comment works. */
const HASH = ['#', ''] as const;
const SLASH = ['//', ''] as const;
const DASH = ['--', ''] as const;
const HTML = ['<!--', '-->'] as const;
const CSS = ['/*', '*/'] as const;

const TABLE: Record<string, readonly [string, string]> = {
  python: HASH, shellscript: HASH, yaml: HASH, toml: HASH, dotenv: HASH, properties: HASH, ruby: HASH,
  powershell: HASH, dockerfile: HASH, makefile: HASH, perl: HASH, r: HASH, ini: ['#', ''],
  javascript: SLASH, javascriptreact: SLASH, typescript: SLASH, typescriptreact: SLASH, jsonc: SLASH, json5: SLASH,
  java: SLASH, c: SLASH, cpp: SLASH, csharp: SLASH, go: SLASH, rust: SLASH, swift: SLASH, kotlin: SLASH,
  php: SLASH, scss: SLASH, less: SLASH, dart: SLASH, scala: SLASH, groovy: SLASH, graphql: HASH,
  sql: DASH, lua: DASH, haskell: DASH,
  html: HTML, xml: HTML, markdown: HTML, vue: HTML, svelte: HTML, xsl: HTML,
  css: CSS
};

export function commentSyntaxFor(languageId: string): readonly [string, string] | undefined {
  return TABLE[languageId];
}

export interface InlineIgnorePlan {
  /** The full text of the line to insert (no EOL). */
  line: string;
  /** Qualified markers only suppress this finding's kind; unqualified markers hide every kind on the line. */
  qualified: boolean;
}

/**
 * Build the `secretshield:ignore-next-line` comment to insert above a finding. Returns undefined if the
 * file's language has no comment syntax we know (e.g. JSON), in which case no edit is offered.
 * Inserting a whole new line never alters the code on the finding's own line.
 */
export function planInlineIgnore(languageId: string, indent: string, kind: string): InlineIgnorePlan | undefined {
  const syn = commentSyntaxFor(languageId);
  if (!syn) {
    return undefined;
  }
  // `]`, `,` and line breaks cannot be expressed inside the [kind] list.
  const qualified = kind.length > 0 && !/[\],\r\n]/.test(kind) && kind.trim() === kind;
  const marker = qualified ? `secretshield:ignore-next-line[${kind}]` : 'secretshield:ignore-next-line';
  const [open, close] = syn;
  return { line: `${indent}${open} ${marker}${close ? ' ' + close : ''}`, qualified };
}

export function leadingWhitespace(line: string): string {
  return /^[ \t]*/.exec(line)![0];
}
