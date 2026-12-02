// Statement splitter for corpus files. It is harness code, not the dialect: it only finds
// top-level `;` so each statement can be parsed alone and its rejection counted.

export interface SplitStatement {
  /** 1-based column of the statement's first significant character. */
  readonly column: number;
  readonly file: string;
  /** `meta` for a psql meta-command line such as `\connect` or `\restrict`. */
  readonly kind: "meta" | "sql";
  /** 1-based line of the statement's first significant character. */
  readonly line: number;
  /** The statement text, from its first significant character to its `;` included. */
  readonly text: string;
}

const isIdentifierChar = (char: string | undefined) =>
  char !== undefined && /[A-Za-z0-9_$\u0080-￿]/.test(char);

/** The dollar-quote opening tag at `index` (`$$` or `$tag$`), or undefined. */
const dollarTag = (source: string, index: number): string | undefined => {
  if (isIdentifierChar(source[index - 1])) {
    return undefined;
  }
  const match = /^\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/.exec(
    source.slice(index, index + 128),
  );
  return match?.[0];
};

/** End index (exclusive) of the comment, string or quoted token starting at `index`, if any. */
const skipToken = (source: string, index: number): number | undefined => {
  const char = source[index];
  const next = source[index + 1];
  if (char === "-" && next === "-") {
    const end = source.indexOf("\n", index);
    return end === -1 ? source.length : end;
  }
  if (char === "/" && next === "*") {
    let depth = 1;
    let i = index + 2;
    while (i < source.length && depth > 0) {
      if (source[i] === "/" && source[i + 1] === "*") {
        depth++;
        i += 2;
      } else if (source[i] === "*" && source[i + 1] === "/") {
        depth--;
        i += 2;
      } else {
        i++;
      }
    }
    return i;
  }
  if (char === "'" || ((char === "E" || char === "e") && next === "'")) {
    const escapes = char !== "'" && !isIdentifierChar(source[index - 1]);
    if (char !== "'" && !escapes) {
      return undefined;
    }
    let i = index + (char === "'" ? 1 : 2);
    while (i < source.length) {
      if (escapes && source[i] === "\\") {
        i += 2;
      } else if (source[i] === "'") {
        if (source[i + 1] === "'") {
          i += 2;
        } else {
          return i + 1;
        }
      } else {
        i++;
      }
    }
    return i;
  }
  if (char === '"') {
    let i = index + 1;
    while (i < source.length) {
      if (source[i] === '"') {
        if (source[i + 1] === '"') {
          i += 2;
        } else {
          return i + 1;
        }
      } else {
        i++;
      }
    }
    return i;
  }
  if (char === "$") {
    const tag = dollarTag(source, index);
    if (tag !== undefined) {
      const end = source.indexOf(tag, index + tag.length);
      return end === -1 ? source.length : end + tag.length;
    }
  }
  return undefined;
};

const isComment = (source: string, index: number) =>
  (source[index] === "-" && source[index + 1] === "-") ||
  (source[index] === "/" && source[index + 1] === "*");

/**
 * Splits `source` on top-level `;`, skipping `--` and nested `/* *\/` comments, single-quoted
 * strings (with `E''` escapes and doubled quotes), double-quoted identifiers and dollar-quoted
 * bodies. A psql meta-command line (`\` first on its line, between statements) is its own
 * pseudo-statement. Text made only of whitespace and comments is not a statement.
 */
export const splitStatements = (file: string, source: string): SplitStatement[] => {
  const statements: SplitStatement[] = [];
  // Line start offsets, to turn an offset into a 1-based line and column.
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n") {
      lineStarts.push(i + 1);
    }
  }
  const locate = (offset: number) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lineStarts[middle]! <= offset) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    return { column: offset - lineStarts[low]! + 1, line: low + 1 };
  };
  const push = (kind: SplitStatement["kind"], start: number, end: number) => {
    statements.push({ file, kind, text: source.slice(start, end), ...locate(start) });
  };

  let start: number | undefined;
  let i = 0;
  while (i < source.length) {
    const char = source[i]!;
    if (start === undefined) {
      if (/\s/.test(char)) {
        i++;
        continue;
      }
      if (isComment(source, i)) {
        i = skipToken(source, i)!;
        continue;
      }
      if (char === "\\" && /^[ \t]*$/.test(source.slice(source.lastIndexOf("\n", i) + 1, i))) {
        const newline = source.indexOf("\n", i);
        const end = newline === -1 ? source.length : newline;
        push("meta", i, source.slice(i, end).trimEnd().length + i);
        i = end;
        continue;
      }
      start = i;
    }
    if (char === ";") {
      push("sql", start, i + 1);
      start = undefined;
      i++;
      continue;
    }
    i = skipToken(source, i) ?? i + 1;
  }
  if (start !== undefined) {
    push("sql", start, source.trimEnd().length);
  }
  return statements;
};
