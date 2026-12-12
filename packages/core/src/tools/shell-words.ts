const UNSUPPORTED = /[\x00-\x08\x0a-\x1f\x7f]/u;
// Allow literal regex backslashes (e.g. \|, \b, \d) inside double quotes while still rejecting
// POSIX double-quote escape/expansion characters (", \, $, `) and newlines.
const TOKEN = /&&|\|(?!\|)|'[^']*'|"([^"$`\\]|\\[^"$`\\\n])*"|[^ \t'";&|<>`$()\\]+/gy;

export interface ShellStage {
  /** Operator linking the previous stage to this one (`null` for the first stage). */
  op: '&&' | '|' | null;
  words: string[];
}

/** Parse literal words with optional `&&` and `|` stages without invoking a shell. */
export function splitShellStages(command: string, allowConjunctions = true): ShellStage[] | undefined {
  if (UNSUPPORTED.test(command)) return;
  const source = command.replace(/^[ \t]+|[ \t]+$/gu, '');
  const stages: ShellStage[] = [];
  let words: string[] = [];
  let pendingOp: '&&' | '|' | null = null;
  let offset = 0;
  while (offset < source.length) {
    TOKEN.lastIndex = offset;
    const token = TOKEN.exec(source)?.[0];
    if (!token || (process.platform === 'win32' && /[%!^]/u.test(token))) return;
    offset = TOKEN.lastIndex;
    if (token === '&&' || token === '|') {
      if (!words.length || !allowConjunctions) return;
      stages.push({ op: pendingOp, words });
      words = [];
      pendingOp = token;
    } else {
      const quoted = token.startsWith('"') || token.startsWith("'");
      if (!quoted && (/[?*\[\]{}]/u.test(token) || /^[#~]/u.test(token))) return;
      if (
        offset < source.length
        && !/[ \t]/u.test(source[offset]!)
        && !source.startsWith('&&', offset)
        && !(source[offset] === '|' && source[offset + 1] !== '|')
      ) return;
      words.push(quoted ? token.slice(1, -1) : token);
    }
    while (/[ \t]/u.test(source[offset] ?? '')) offset++;
  }
  if (!words.length) return;
  return [...stages, { op: pendingOp, words }];
}

/** Parse literal words and optional `&&` conjunctions (rejects pipes) without invoking a shell. */
export function splitShellWords(command: string, allowConjunctions = true): string[][] | undefined {
  const stages = splitShellStages(command, allowConjunctions);
  if (!stages || stages.some(stage => stage.op === '|')) return;
  return stages.map(stage => stage.words);
}
