export interface Pos {
  line: number;
  character: number;
}
export interface Rng {
  start: Pos;
  end: Pos;
}
export interface Edit {
  start: Pos;
  end: Pos;
  text: string;
}

const cmp = (a: Pos, b: Pos) => a.line - b.line || a.character - b.character;

function shiftPos(p: Pos, e: Edit): Pos {
  const lines = e.text.split(/\r\n|\r|\n/);
  const lineDelta = lines.length - 1 - (e.end.line - e.start.line);
  if (p.line !== e.end.line) {
    return { line: p.line + lineDelta, character: p.character };
  }
  const tail = lines.length === 1 ? e.start.character + lines[0].length : lines[lines.length - 1].length;
  return { line: p.line + lineDelta, character: p.character - e.end.character + tail };
}

/**
 * Move a finding's range to account for one document edit.
 * Returns undefined when the edit touches the range: the secret was modified, so the finding is no longer
 * trustworthy and a rescan is needed. Diagnostics are not moved by VS Code, so this keeps them accurate
 * between scans.
 */
export function applyEditToRange(r: Rng, e: Edit): Rng | undefined {
  if (cmp(e.end, r.start) <= 0) {
    return { start: shiftPos(r.start, e), end: shiftPos(r.end, e) };
  }
  if (cmp(e.start, r.end) >= 0) {
    return r;
  }
  return undefined;
}

/** Apply all changes of one change event. They refer to the pre-edit document, so go from last to first. */
export function applyEditsToRange(r: Rng, edits: Edit[]): Rng | undefined {
  const ordered = [...edits].sort((a, b) => cmp(b.start, a.start));
  let cur: Rng | undefined = r;
  for (const e of ordered) {
    cur = cur && applyEditToRange(cur, e);
    if (!cur) {
      return undefined;
    }
  }
  return cur;
}
