const UNSUPPORTED = /[\x00-\x08\x0a-\x1f\x7f]/u;
const TOKEN = /&&|'[^']*'|"[^"$`\\]*"|[^ \t'";&|<>`$()\\]+/gy;

/** Parse literal words and optional conjunctions without invoking a shell. */
export function splitShellWords(command: string, allowConjunctions = true): string[][] | undefined {
  if (UNSUPPORTED.test(command)) return;
  const source = command.replace(/^[ \t]+|[ \t]+$/gu, '');
  const commands: string[][] = [];
  let words: string[] = [];
  let offset = 0;
  while (offset < source.length) {
    TOKEN.lastIndex = offset;
    const token = TOKEN.exec(source)?.[0];
    if (!token || (process.platform === 'win32' && /[%!^]/u.test(token))) return;
    offset = TOKEN.lastIndex;
    if (token === '&&') {
      if (!words.length || !allowConjunctions) return;
      commands.push(words);
      words = [];
    } else {
      const quoted = token.startsWith('"') || token.startsWith("'");
      if (!quoted && (/[?*\[\]{}]/u.test(token) || /^[#~]/u.test(token))) return;
      if (offset < source.length && !/[ \t]/u.test(source[offset]!) && !source.startsWith('&&', offset)) return;
      words.push(quoted ? token.slice(1, -1) : token);
    }
    while (/[ \t]/u.test(source[offset] ?? '')) offset++;
  }
  if (!words.length) return;
  return [...commands, words];
}
