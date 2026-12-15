// A PowerShell command split into what runs, what is only text, and what is a comment.
// Three places used to find the quotes each in its own rough way, and each could be talked past: one
// quote inside the other kind hid the rest of the line from the check that was looking for it.
//
// PowerShell reads `<#`, `#` and `@'` by where they stand, and not every place can be told without its
// whole parser. Where two readings are possible, the rest of the command counts as code: whoever asks
// then sees too much, never too little. Checked against PowerShell's own parser on random commands.

export interface ShellPart {
  /** 'literal' is '…', taken as it is. 'string' is "…", where `$(…)` still runs. */
  kind: 'code' | 'literal' | 'string' | 'comment';
  /** As written, quotes included. */
  text: string;
}

// PowerShell takes the typographic ones for the plain ones.
const SINGLE = new Set(["'", '‘', '’', '‚', '‛']);
const DOUBLE = new Set(['"', '“', '”', '„']);
/** After one of these a new word starts. A closing bracket is left out: it may be the end of `${name}`. */
const BREAKS = new Set([' ', '\t', '\r', '\n', '\f', '\v', ';', '|', '&', '(', '{']);
/** A plain word of a command, a path or an address: whatever follows in it is part of it. */
const WORD = /^[a-z][\w:/.?=%~+\\-]*$/i;
const KEYWORD = /^(?:begin|break|catch|continue|default|do|dynamicparam|else|elseif|end|exit|filter|finally|for|foreach|function|if|in|param|process|return|switch|throw|trap|try|until|using|while)$/i;
const ASSIGNS = /^\$[\w:]+[+*/%-]?=$/;
const DEEPEST = 40;
/** Nobody can say for sure from here on. */
const UNSURE = -1;

/** Where the quoted text starting at `from` ends. `here` when it is a here-string, its `@` just before. */
function endOfQuote(command: string, from: number, here: boolean, depth: number): number {
  const marks = SINGLE.has(command[from]!) ? SINGLE : DOUBLE;
  for (let i = from + 1; i < command.length; i++) {
    const ch = command[i]!;
    if (marks === DOUBLE && ch === '`') i++;
    else if (marks === DOUBLE && ch === '$' && (command[i + 1] === '(' || command[i + 1] === '{')) {
      const end = command[i + 1] === '(' ? walk(command, i + 2, depth + 1) : endOfName(command, i + 2);
      if (end < 0) return UNSURE;
      i = end - 1;
    } else if (marks.has(ch)) {
      if (here) {
        // Only a quote that opens a line closes it.
        if (command[i - 1] === '\n' && command[i + 1] === '@') return i + 2;
      } else if (marks.has(command[i + 1] ?? '')) i++; // Two in a row are one of them, written inside the text.
      else return i + 1;
    }
  }
  return UNSURE;
}

/** The end of `${some name}`, from just after its bracket. With a quote in the name it depends on what comes next. */
function endOfName(command: string, from: number): number {
  const name = /^[^}"'‘’‚‛“”„`(){#]*\}/.exec(command.slice(from, from + 300))?.[0];
  return name ? from + name.length : UNSURE;
}

/**
 * Walks code from `from` and tells `found` about every quote and comment on the way. At the top it ends
 * where the command does; inside `$(…)` just after its closing bracket. UNSURE when it cannot go on.
 */
function walk(command: string, from: number, depth: number, found: (kind: ShellPart['kind'], start: number, end: number) => void = () => {}): number {
  if (depth > DEEPEST) return UNSURE;
  let word = from;
  let open = 0;
  for (let i = from; i < command.length; ) {
    const ch = command[i]!;
    const before = command.slice(word, i);
    const sameWord = WORD.test(before) && !KEYWORD.test(before);
    if (ch === '`') i += 2;
    else if (SINGLE.has(ch) || DOUBLE.has(ch)) {
      let here = before.endsWith('@') && /^[ \t]*\r?\n/.test(command.slice(i + 1, i + 200));
      if (here) {
        const lead = before.slice(0, -1);
        if (WORD.test(lead)) here = false;
        else if (lead && !ASSIGNS.test(lead)) return UNSURE;
      }
      const end = endOfQuote(command, i, here, depth);
      if (end < 0) return UNSURE;
      found(SINGLE.has(ch) ? 'literal' : 'string', i, end);
      i = end;
    } else if (ch === '$' && command[i + 1] === '{') {
      const end = endOfName(command, i + 2);
      if (end < 0) return UNSURE;
      i = end;
    } else if (command.startsWith('<#', i) && !sameWord) {
      const close = command.indexOf('#>', i + 2);
      if (before || close < 0) return UNSURE;
      found('comment', i, close + 2);
      i = word = close + 2;
    } else if (ch === '#' && !sameWord) {
      const end = i + /^[^\r\n]*/.exec(command.slice(i))![0].length;
      if (!before) found('comment', i, end);
      // Comment or not, with nothing in it that opens or closes anything the rest reads the same.
      else if (/["'‘’‚‛“”„`(){}]|<#/.test(command.slice(i, end))) return UNSURE;
      i = end;
    } else if (ch === '%' && before === '--') return UNSURE;
    else {
      if (ch === '(') open++;
      if (ch === ')' && depth > 0 && --open < 0) return i + 1;
      i++;
      if (BREAKS.has(ch)) word = i;
    }
  }
  return depth > 0 ? UNSURE : command.length;
}

/** The parts of a command in order; joined back together they are the command. */
export function shellParts(command: string): ShellPart[] {
  const parts: ShellPart[] = [];
  let at = 0;
  walk(command, 0, 0, (kind, start, end) => {
    if (start > at) parts.push({ kind: 'code', text: command.slice(at, start) });
    parts.push({ kind, text: command.slice(start, end) });
    at = end;
  });
  if (at < command.length) parts.push({ kind: 'code', text: command.slice(at) });
  return parts;
}

/** Whether anything in a "…" still runs or is filled in. */
export const isLive = (text: string) => /[$`]/.test(text);
