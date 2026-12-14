// A PowerShell command split into what runs, what is only text, and what is a comment.
// Three places used to find the quotes each in its own rough way, and each could be talked past: one
// quote inside the other kind hid the rest of the line from the check that was looking for it.

export interface ShellPart {
  /** 'literal' is '…', taken as it is. 'string' is "…", where `$(…)` still runs. */
  kind: 'code' | 'literal' | 'string' | 'comment';
  /** As written, quotes included. */
  text: string;
}

// PowerShell takes the typographic ones for the plain ones.
const SINGLE = new Set(["'", '‘', '’', '‚', '‛']);
const DOUBLE = new Set(['"', '“', '”', '„']);

/** Where the quoted text starting at `from` ends, or -1 when it never does. */
function endOfQuote(command: string, from: number): number {
  const marks = SINGLE.has(command[from]!) ? SINGLE : DOUBLE;
  // A here-string starts its own line of text and ends at a quote that opens a line.
  if (command[from - 1] === '@' && /^[ \t]*\r?\n/.test(command.slice(from + 1))) {
    const close = new RegExp(`\\n[${[...marks].join('')}]@`).exec(command.slice(from));
    return close ? from + close.index + 3 : -1;
  }
  for (let i = from + 1; i < command.length; i++) {
    if (marks === DOUBLE && command[i] === '`') i++;
    else if (marks.has(command[i]!)) {
      // Two in a row are one of them, written inside the text.
      if (marks.has(command[i + 1] ?? '')) i++;
      else return i + 1;
    }
  }
  return -1;
}

/** The parts of a command in order; joined back together they are the command. */
export function shellParts(command: string): ShellPart[] {
  const parts: ShellPart[] = [];
  let code = '';
  const push = (kind: ShellPart['kind'], text: string) => {
    if (code) parts.push({ kind: 'code', text: code });
    code = '';
    parts.push({ kind, text });
  };
  for (let i = 0; i < command.length; ) {
    const ch = command[i]!;
    if (ch === '`') {
      code += command.slice(i, i + 2);
      i += 2;
    } else if (SINGLE.has(ch) || DOUBLE.has(ch)) {
      const end = endOfQuote(command, i);
      // Never closed: whoever reads this must see the rest as something that may run.
      if (end < 0) {
        code += command.slice(i);
        break;
      }
      push(SINGLE.has(ch) ? 'literal' : 'string', command.slice(i, end));
      i = end;
    } else if (command.startsWith('<#', i)) {
      const close = command.indexOf('#>', i + 2);
      const end = close < 0 ? command.length : close + 2;
      push('comment', command.slice(i, end));
      i = end;
    } else if (ch === '#' && /^$|[\s;|&(){}]/.test(command[i - 1] ?? '')) {
      // Only where a word starts: `a#b` is a name.
      const line = /^[^\r\n]*/.exec(command.slice(i))![0];
      push('comment', line);
      i += line.length;
    } else {
      code += ch;
      i++;
    }
  }
  if (code) parts.push({ kind: 'code', text: code });
  return parts;
}

/** Whether anything in a "…" still runs or is filled in. */
export const isLive = (text: string) => /[$`]/.test(text);
