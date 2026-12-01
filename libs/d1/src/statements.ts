// Splits a script written by the SQLite lowering into its statements, without a SQL engine: the
// dialect imports no driver (invariant 8).

/** Skips a quoted string or identifier that opens at `start`; returns the index after it. */
const skipQuoted = (script: string, start: number, close: string): number => {
  let index = start + 1;
  while (index < script.length) {
    if (script[index] === close) {
      // A doubled closing quote is an escaped one, except inside `[…]`.
      if (close !== "]" && script[index + 1] === close) {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }
  return index;
};

const quotes: Readonly<Record<string, string>> = { "'": "'", '"': '"', "[": "]", "`": "`" };

/**
 * The statements of `script`, each from its first non-comment character through its `;`.
 * Comments and blank text between statements are not part of any statement. A `CREATE TRIGGER`
 * ends at the `;` that follows its body's `END`: `BEGIN` and `CASE` open a block, `END` closes it.
 */
export const splitStatements = (script: string): readonly string[] => {
  const statements: string[] = [];
  let start: number | undefined;
  let words: string[] = [];
  let depth = 0;
  let index = 0;
  while (index < script.length) {
    const character = script[index]!;
    if (character === "-" && script[index + 1] === "-") {
      const end = script.indexOf("\n", index);
      index = end === -1 ? script.length : end + 1;
      continue;
    }
    if (character === "/" && script[index + 1] === "*") {
      const end = script.indexOf("*/", index + 2);
      index = end === -1 ? script.length : end + 2;
      continue;
    }
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    start ??= index;
    const close = quotes[character];
    if (close !== undefined) {
      index = skipQuoted(script, index, close);
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(script.slice(index, index + 64))?.[0];
    if (word !== undefined) {
      const upper = word.toUpperCase();
      if (words.length < 3) {
        words.push(upper);
      }
      if (upper === "BEGIN" || upper === "CASE") {
        depth += 1;
      } else if (upper === "END") {
        depth -= 1;
      }
      index += word.length;
      continue;
    }
    if (character === ";") {
      const trigger =
        words[0] === "CREATE" &&
        (words[1] === "TRIGGER" ||
          ((words[1] === "TEMP" || words[1] === "TEMPORARY") && words[2] === "TRIGGER"));
      if (!trigger || depth <= 0) {
        statements.push(script.slice(start, index + 1));
        start = undefined;
        words = [];
        depth = 0;
      }
    }
    index += 1;
  }
  if (start !== undefined) {
    statements.push(script.slice(start).trimEnd());
  }
  return statements;
};

const encoder = new TextEncoder();

/** The length of `text` in UTF-8 bytes. */
export const utf8Length = (text: string): number => encoder.encode(text).length;
