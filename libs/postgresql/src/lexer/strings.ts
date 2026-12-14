import { Effect } from "effect";

import { EncodeError, guarded, make, ParseError, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor } from "@uncutsql/codec";

import { identifierPart, identifierStart, isDigit } from "./characters.ts";
import { skipPostgresTrivia } from "./trivia.ts";

/** The largest parameter number PostgreSQL's scanner reads (`PG_INT32_MAX`). */
const maxParameter = 2147483647;

/**
 * A positional parameter, `$n`: its number. PostgreSQL's scanner reads `$` and digits, refuses a
 * number past int4 ("parameter number too large") and a word right after it ("trailing junk after
 * parameter"). `$0` is a token; the parse analysis refuses it.
 */
export const parameterConstant: Codec<number> = guarded(
  (cursor) =>
    cursor.source[cursor.offset] === "$" && isDigit(cursor.source[cursor.offset + 1])
      ? undefined
      : parseError(cursor, "positional parameter"),
  make<number>({
    decode: (cursor) => {
      const { source } = cursor;
      let end = cursor.offset + 1;
      while (isDigit(source[end])) {
        end++;
      }
      const value = Number(source.slice(cursor.offset + 1, end));
      if (value > maxParameter) {
        return Effect.fail(fail(cursor, cursor.offset, "parameter number too large"));
      }
      if (identifierStart.test(source[end] ?? " ")) {
        return Effect.fail(fail(cursor, end, "trailing junk after parameter"));
      }
      return Effect.succeed(read(value, { ...cursor, offset: end }));
    },
    encode: (value) =>
      Number.isInteger(value) && value >= 0 && value <= maxParameter
        ? Effect.succeed(`$${value}`)
        : Effect.fail(new EncodeError({ message: "A parameter number is an int4" })),
  }),
);

/** Whether `E'` or `e'` opens an escape string at `offset`. */
const opensEscapeString = (source: string, offset: number): boolean =>
  (source[offset] === "E" || source[offset] === "e") && source[offset + 1] === "'";

/** Whether `U&'` or `U&"` opens a Unicode string or identifier at `offset`. */
const opensUnicode = (source: string, offset: number, quote: string): boolean =>
  (source[offset] === "U" || source[offset] === "u") &&
  source[offset + 1] === "&" &&
  source[offset + 2] === quote;

/** Whether `B'` or `X'` opens a bit string at `offset`. */
const opensBitString = (source: string, offset: number): boolean =>
  /[BbXx]/.test(source[offset] ?? " ") && source[offset + 1] === "'";

/**
 * Whether a letter prefix and a quote start a literal here (`E'`, `B'`, `X'`, `U&'`, `U&"`): a
 * word that PostgreSQL's scanner never reads as a name.
 */
export const opensPrefixedLiteral = (source: string, offset: number): boolean =>
  opensEscapeString(source, offset) ||
  opensBitString(source, offset) ||
  opensUnicode(source, offset, "'") ||
  opensUnicode(source, offset, '"');

/** Whether `U&"` opens a Unicode identifier at `offset`. */
export const opensUnicodeIdentifier = (source: string, offset: number): boolean =>
  opensUnicode(source, offset, '"');

const fail = (cursor: Cursor, offset: number, expected: string): ParseError =>
  parseError({ ...cursor, offset }, expected, true);

/**
 * The offset of the quote that continues a string constant ended at `end`: PostgreSQL joins two
 * constants separated by whitespace that holds a newline, and `--` comments. A block comment does
 * not continue a string.
 */
const continuationQuote = (source: string, end: number): number | undefined => {
  const lineComment = (from: number): number => {
    let offset = from;
    while (offset < source.length && source[offset] !== "\n" && source[offset] !== "\r") {
      offset++;
    }
    return offset;
  };
  let offset = end;
  for (;;) {
    const char = source[offset];
    if (char === " " || char === "\t" || char === "\f") {
      offset++;
    } else if (source.startsWith("--", offset)) {
      offset = lineComment(offset);
    } else {
      break;
    }
  }
  if (source[offset] !== "\n" && source[offset] !== "\r") {
    return undefined;
  }
  offset++;
  for (;;) {
    const char = source[offset];
    if (char !== undefined && " \t\n\r\f\v".includes(char)) {
      offset++;
    } else if (source.startsWith("--", offset)) {
      offset = lineComment(offset);
      if (source[offset] === undefined) {
        return undefined;
      }
      offset++;
    } else {
      return char === "'" ? offset : undefined;
    }
  }
};

interface Scanned {
  readonly end: number;
  readonly value: string;
}

/** `'…'` with `''` as the escape, and its continuations. `quote` is the opening quote. */
const scanStandard = (cursor: Cursor, quote: number): Scanned | ParseError => {
  const { source } = cursor;
  let offset = quote + 1;
  let value = "";
  while (offset < source.length) {
    const char = source[offset]!;
    if (char === "\0") {
      return fail(cursor, offset, "text without NUL");
    }
    if (char === "'") {
      if (source[offset + 1] === "'") {
        value += "'";
        offset += 2;
        continue;
      }
      const next = continuationQuote(source, offset + 1);
      if (next === undefined) {
        return { end: offset + 1, value };
      }
      offset = next + 1;
      continue;
    }
    value += char;
    offset++;
  }
  return fail(cursor, offset, "closing '");
};

const utf8 = new TextEncoder();
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

const simpleEscapes: Readonly<Record<string, number>> = {
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
};

/** Reads up to `max` digits of `pattern` at `offset`. */
const digitsAt = (source: string, offset: number, pattern: RegExp, max: number): string => {
  let end = offset;
  while (end < source.length && end - offset < max && pattern.test(source[end]!)) {
    end++;
  }
  return source.slice(offset, end);
};

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * `E'…'` with backslash escapes, decoded to bytes like PostgreSQL then validated as UTF-8, and its
 * continuations. `cursor` is at the `E`.
 */
const scanEscape = (cursor: Cursor): Scanned | ParseError => {
  const { source } = cursor;
  const bytes: number[] = [];
  const pushText = (text: string) => {
    for (const byte of utf8.encode(text)) {
      bytes.push(byte);
    }
  };
  let offset = cursor.offset + 2;
  while (offset < source.length) {
    const char = source[offset]!;
    if (char === "'") {
      if (source[offset + 1] === "'") {
        bytes.push(0x27);
        offset += 2;
        continue;
      }
      const next = continuationQuote(source, offset + 1);
      if (next !== undefined) {
        offset = next + 1;
        continue;
      }
      if (bytes.includes(0)) {
        return fail(cursor, cursor.offset, "text without NUL");
      }
      try {
        return { end: offset + 1, value: strictUtf8.decode(new Uint8Array(bytes)) };
      } catch {
        return fail(cursor, cursor.offset, "escape string with valid UTF-8");
      }
    }
    if (char !== "\\") {
      // Keep surrogate pairs together so they encode as one code point.
      const code = char.charCodeAt(0);
      const width = isHighSurrogate(code) && isLowSurrogate(source.charCodeAt(offset + 1)) ? 2 : 1;
      pushText(source.slice(offset, offset + width));
      offset += width;
      continue;
    }
    const escape = source[offset + 1];
    if (escape === undefined) {
      break;
    }
    const simple = simpleEscapes[escape];
    if (simple !== undefined) {
      bytes.push(simple);
      offset += 2;
    } else if (escape >= "0" && escape <= "7") {
      const digits = digitsAt(source, offset + 1, /[0-7]/, 3);
      bytes.push(Number.parseInt(digits, 8) & 0xff);
      offset += 1 + digits.length;
    } else if (escape === "x" && /[0-9A-Fa-f]/.test(source[offset + 2] ?? "")) {
      const digits = digitsAt(source, offset + 2, /[0-9A-Fa-f]/, 2);
      bytes.push(Number.parseInt(digits, 16));
      offset += 2 + digits.length;
    } else if (escape === "u" || escape === "U") {
      const length = escape === "u" ? 4 : 8;
      const digits = digitsAt(source, offset + 2, /[0-9A-Fa-f]/, length);
      if (digits.length !== length) {
        return fail(cursor, offset, `\\${escape} followed by ${length} hexadecimal digits`);
      }
      let code = Number.parseInt(digits, 16);
      let next = offset + 2 + length;
      if (isHighSurrogate(code)) {
        const low = /^\\u([0-9A-Fa-f]{4})/.exec(source.slice(next, next + 6));
        const lowCode = low === null ? Number.NaN : Number.parseInt(low[1]!, 16);
        if (!isLowSurrogate(lowCode)) {
          return fail(cursor, next, "low surrogate escape after a high surrogate");
        }
        code = 0x10000 + ((code - 0xd800) << 10) + (lowCode - 0xdc00);
        next += 6;
      }
      if (code === 0 || code > 0x10ffff || isHighSurrogate(code) || isLowSurrogate(code)) {
        return fail(cursor, offset, "valid Unicode escape");
      }
      pushText(String.fromCodePoint(code));
      offset = next;
    } else {
      // Any other escaped character stands for itself, as in PostgreSQL.
      const code = escape.charCodeAt(0);
      const width = isHighSurrogate(code) && isLowSurrogate(source.charCodeAt(offset + 2)) ? 2 : 1;
      pushText(source.slice(offset + 1, offset + 1 + width));
      offset += 1 + width;
    }
  }
  return fail(cursor, source.length, "closing '");
};

/** `$tag$`: the tag is empty or an identifier without `$`, as PostgreSQL's scanner reads it. */
const dollarOpening = /\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/y;
const dollarTag = /^(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?$/;

/** The `$tag$` that opens a dollar-quoted string at `offset`, or `undefined`. */
const dollarOpeningAt = (source: string, offset: number): string | undefined => {
  dollarOpening.lastIndex = offset;
  return dollarOpening.exec(source)?.[0];
};

/** `$tag$…$tag$`: the first occurrence of the opening tag closes it. Tags are case-sensitive. */
const scanDollar = (cursor: Cursor): Scanned | ParseError => {
  const { offset, source } = cursor;
  const opening = dollarOpeningAt(source, offset) ?? "$$";
  const close = source.indexOf(opening, offset + opening.length);
  if (close < 0) {
    return fail(cursor, offset, `closing ${opening}`);
  }
  const value = source.slice(offset + opening.length, close);
  return value.includes("\0")
    ? fail(cursor, offset, "text without NUL")
    : { end: close + opening.length, value };
};

type StringForm = "dollar" | "escape" | "standard" | "unicode";

/** The form of the string constant that starts at `offset`, if one does. */
const stringForm = (source: string, offset: number): StringForm | undefined => {
  if (source[offset] === "'") {
    return "standard";
  }
  if (source[offset] === "$") {
    return dollarOpeningAt(source, offset) === undefined ? undefined : "dollar";
  }
  if (opensEscapeString(source, offset)) {
    return "escape";
  }
  return opensUnicode(source, offset, "'") ? "unicode" : undefined;
};

const scanPlain = (cursor: Cursor, form: StringForm): Scanned | ParseError => {
  switch (form) {
    case "dollar":
      return scanDollar(cursor);
    case "escape":
      return scanEscape(cursor);
    default:
      return scanStandard(cursor, cursor.offset);
  }
};

const unicodeProblem = "invalid Unicode escape: Unicode escapes must be \\XXXX or \\+XXXXXX";
const surrogateProblem = "invalid Unicode surrogate pair";
const valueProblem = "invalid Unicode escape value";

/** `escape` as a `UESCAPE` character: one byte, not a hexadecimal digit, `+`, a quote or a space. */
const validEscapeCharacter = (escape: string): boolean =>
  utf8.encode(escape).length === 1 && !/[0-9A-Fa-f+'"\s]/.test(escape);

interface EscapeClause {
  readonly end: number;
  readonly escape: string;
}

/**
 * The escape character of the Unicode literal that ends at `end`: a backslash, or `c` of a
 * `UESCAPE 'c'` that follows, with PostgreSQL's checks of that string.
 */
const escapeClause = (cursor: Cursor, end: number): EscapeClause | ParseError => {
  const { source } = cursor;
  const word = skipPostgresTrivia(source, end);
  if (
    source.slice(word, word + 7).toLowerCase() !== "uescape" ||
    identifierPart.test(source[word + 7] ?? "")
  ) {
    return { end, escape: "\\" };
  }
  const at = skipPostgresTrivia(source, word + 7);
  const form = stringForm(source, at);
  if (form === undefined || form === "unicode") {
    return fail(cursor, at, "UESCAPE must be followed by a simple string literal");
  }
  const literal = scanPlain({ ...cursor, offset: at }, form);
  if (literal instanceof ParseError) {
    return literal;
  }
  return validEscapeCharacter(literal.value)
    ? { end: literal.end, escape: literal.value }
    : fail(cursor, at, "invalid Unicode escape character");
};

/** The code point of the escape digits at `at` (`XXXX` or `+XXXXXX`) and where they end. */
const escapeDigits = (
  raw: string,
  at: number,
): { readonly code: number; readonly next: number } | undefined => {
  const plus = raw[at] === "+";
  const length = plus ? 6 : 4;
  const digits = raw.slice(at + (plus ? 1 : 0), at + (plus ? 1 : 0) + length);
  return digits.length === length && /^[0-9A-Fa-f]+$/.test(digits)
    ? { code: Number.parseInt(digits, 16), next: at + (plus ? 1 : 0) + length }
    : undefined;
};

/** Decodes the Unicode escapes of `raw` as PostgreSQL's `str_udeescape` does, or names the problem. */
const unescapeUnicode = (
  raw: string,
  escape: string,
): { readonly value: string } | { readonly problem: string } => {
  let value = "";
  let at = 0;
  while (at < raw.length) {
    if (raw[at] !== escape) {
      value += raw[at];
      at++;
      continue;
    }
    if (raw[at + 1] === escape) {
      value += escape;
      at += 2;
      continue;
    }
    const first = escapeDigits(raw, at + 1);
    if (first === undefined) {
      return { problem: unicodeProblem };
    }
    let { code } = first;
    at = first.next;
    if (isHighSurrogate(code)) {
      const second = raw[at] === escape ? escapeDigits(raw, at + 1) : undefined;
      if (second === undefined || !isLowSurrogate(second.code)) {
        return { problem: surrogateProblem };
      }
      code = 0x10000 + ((code - 0xd800) << 10) + (second.code - 0xdc00);
      at = second.next;
    } else if (isLowSurrogate(code)) {
      return { problem: surrogateProblem };
    }
    if (code <= 0 || code > 0x10ffff) {
      return { problem: valueProblem };
    }
    value += String.fromCodePoint(code);
  }
  return { value };
};

/**
 * `U&'…'` or `U&"…"` with its optional `UESCAPE`, decoded to its value; `quote` is the one that
 * follows `U&`.
 */
const scanUnicode = (cursor: Cursor, quote: "'" | '"'): Scanned | ParseError => {
  let raw: Scanned | ParseError;
  if (quote === "'") {
    raw = scanStandard(cursor, cursor.offset + 2);
  } else {
    raw = scanDoubleQuoted(cursor, cursor.offset + 3);
  }
  if (raw instanceof ParseError) {
    return raw;
  }
  const clause = escapeClause(cursor, raw.end);
  if (clause instanceof ParseError) {
    return clause;
  }
  const decoded = unescapeUnicode(raw.value, clause.escape);
  if ("problem" in decoded) {
    return fail(cursor, cursor.offset, decoded.problem);
  }
  return quote === '"' && decoded.value === ""
    ? fail(cursor, cursor.offset, "non-empty quoted identifier")
    : { end: clause.end, value: decoded.value };
};

/** `"…"` with `""` as the escape, from the first character after the opening quote. Strings join; identifiers do not. */
const scanDoubleQuoted = (cursor: Cursor, from: number): Scanned | ParseError => {
  const { source } = cursor;
  let offset = from;
  let value = "";
  while (offset < source.length) {
    const char = source[offset]!;
    if (char === "\0") {
      return fail(cursor, offset, "text without NUL");
    }
    if (char === '"') {
      if (source[offset + 1] !== '"') {
        return { end: offset + 1, value };
      }
      offset++;
    }
    value += char;
    offset++;
  }
  return fail(cursor, offset, 'closing "');
};

/** Scans the `U&"…"` identifier at `cursor`: its name and where it ends. */
export const scanUnicodeIdentifier = (cursor: Cursor): Scanned | ParseError =>
  scanUnicode(cursor, '"');

/** One string constant of any form at the cursor, decoded. */
const scanString = (cursor: Cursor): Scanned | ParseError => {
  const form = stringForm(cursor.source, cursor.offset);
  return form === "unicode" ? scanUnicode(cursor, "'") : scanPlain(cursor, form ?? "standard");
};

/** Writes a standard string, assuming `standard_conforming_strings = on`. */
export const encodeStandardString = (value: string): Effect.Effect<string, EncodeError> =>
  value.includes("\0")
    ? Effect.fail(new EncodeError({ message: "A string constant cannot contain NUL" }))
    : Effect.succeed(`'${value.replaceAll("'", "''")}'`);

/**
 * A string constant: `'…'`, `E'…'`, `U&'…'` with `UESCAPE`, or `$tag$…$tag$`, with adjacent
 * constants joined, decoded to its value. Encoding always writes a standard string. Trivia and
 * out-of-scope token forms are the lexeme operator's concern.
 */
export const stringConstant: Codec<string> = guarded(
  (cursor) =>
    stringForm(cursor.source, cursor.offset) === undefined
      ? parseError(cursor, "string constant")
      : undefined,
  make<string>({
    decode: (cursor) => {
      const scan = scanString(cursor);
      return scan instanceof ParseError
        ? Effect.fail(scan)
        : Effect.succeed(read(scan.value, { ...cursor, offset: scan.end }));
    },
    encode: (value) =>
      typeof value === "string"
        ? encodeStandardString(value)
        : Effect.fail(new EncodeError({ message: "A string constant must be a string" })),
  }),
);

/** Binary digits of a hexadecimal bit string, four per digit. */
const hexBits = (digit: string): string => Number.parseInt(digit, 16).toString(2).padStart(4, "0");

/**
 * A bit-string constant, `B'…'` or `X'…'`, with adjacent constants joined, decoded to its bits
 * (`X'1F'` is `00011111`). Encoding writes `B'…'`.
 */
export const bitStringConstant: Codec<string> = guarded(
  (cursor) =>
    opensBitString(cursor.source, cursor.offset) ? undefined : parseError(cursor, "bit string"),
  make<string>({
    decode: (cursor) => {
      const { source } = cursor;
      const hex = /[Xx]/.test(source[cursor.offset]!);
      let digits = "";
      let from = cursor.offset + 2;
      for (;;) {
        const close = source.indexOf("'", from);
        if (close < 0) {
          return Effect.fail(fail(cursor, source.length, "closing '"));
        }
        digits += source.slice(from, close);
        const next = continuationQuote(source, close + 1);
        if (next === undefined) {
          from = close + 1;
          break;
        }
        from = next + 1;
      }
      const wrong = [...digits].find((digit) => !(hex ? /[0-9A-Fa-f]/ : /[01]/).test(digit));
      return wrong === undefined
        ? Effect.succeed(
            read(hex ? [...digits].map(hexBits).join("") : digits, { ...cursor, offset: from }),
          )
        : Effect.fail(
            fail(
              cursor,
              cursor.offset,
              `"${wrong}" is not a valid ${hex ? "hexadecimal" : "binary"} digit`,
            ),
          );
    },
    encode: (value) =>
      typeof value === "string" && /^[01]*$/.test(value)
        ? Effect.succeed(`B'${value}'`)
        : Effect.fail(new EncodeError({ message: "A bit string constant needs binary digits" })),
  }),
);

/**
 * A function body as written (ADR 0023 Decision 2): the raw text between the delimiters, with
 * its quoting. `text` is never decoded, so formatting writes the body back unchanged. A body of
 * adjacent constants or a `U&'…'` string is its decoded value in a standard string.
 */
export type FunctionBody =
  | { readonly quoting: "dollar"; readonly tag: string; readonly text: string }
  | { readonly quoting: "escape"; readonly text: string }
  | { readonly quoting: "standard"; readonly text: string };

/** The offset of the closing quote of a body: `''` is an escaped quote, and so is `\x` in `E'…'`. */
const quotedBodyEnd = (source: string, from: number, backslash: boolean): number | undefined => {
  let offset = from;
  while (offset < source.length) {
    const char = source[offset];
    if (backslash && char === "\\") {
      offset += 2;
    } else if (char === "'") {
      if (source[offset + 1] !== "'") {
        return offset;
      }
      offset += 2;
    } else {
      offset++;
    }
  }
  return undefined;
};

const badBody = (message: string) => Effect.fail(new EncodeError({ message }));

/**
 * A function body token: `$tag$…$tag$` (tags are case-sensitive and the first occurrence of the
 * opening tag closes it), `'…'`, `E'…'` or `U&'…'`. Trivia and the out-of-scope token starts are
 * the caller's concern.
 */
export const functionBodyConstant: Codec<FunctionBody> = make<FunctionBody>({
  decode: (cursor) => {
    const { source } = cursor;
    const start = cursor.offset;
    if (source[start] === "$") {
      const opening = dollarOpeningAt(source, start);
      if (opening === undefined) {
        return Effect.fail(fail(cursor, start, "$tag$"));
      }
      const close = source.indexOf(opening, start + opening.length);
      if (close < 0) {
        return Effect.fail(fail(cursor, start, `closing ${opening}`));
      }
      return Effect.succeed(
        read(
          {
            quoting: "dollar" as const,
            tag: opening.slice(1, -1),
            text: source.slice(start + opening.length, close),
          },
          { ...cursor, offset: close + opening.length },
        ),
      );
    }
    const escape = opensEscapeString(source, start);
    if (!escape && source[start] !== "'" && !opensUnicode(source, start, "'")) {
      return Effect.fail(parseError(cursor, "function body"));
    }
    const close =
      source[start] === "'" || escape
        ? quotedBodyEnd(source, start + (escape ? 2 : 1), escape)
        : undefined;
    if (close !== undefined && continuationQuote(source, close + 1) === undefined) {
      const from = start + (escape ? 2 : 1);
      return Effect.succeed(
        read(
          {
            quoting: escape ? ("escape" as const) : ("standard" as const),
            text: source.slice(from, close),
          },
          { ...cursor, offset: close + 1 },
        ),
      );
    }
    // Joined constants and Unicode strings have no raw text: they are written as their value.
    const scan = scanString(cursor);
    return scan instanceof ParseError
      ? Effect.fail(scan)
      : Effect.succeed(
          read(
            { quoting: "standard" as const, text: scan.value.replaceAll("'", "''") },
            { ...cursor, offset: scan.end },
          ),
        );
  },
  encode: (body) => {
    switch (body?.quoting) {
      case "dollar": {
        const opening = `$${body.tag}$`;
        return typeof body.tag === "string" &&
          typeof body.text === "string" &&
          dollarTag.test(body.tag) &&
          `${body.text}${opening}`.indexOf(opening) === body.text.length
          ? Effect.succeed(`${opening}${body.text}${opening}`)
          : badBody("A dollar-quoted body needs a valid tag that its text does not contain");
      }
      case "standard":
      case "escape": {
        const escape = body.quoting === "escape";
        return typeof body.text === "string" &&
          quotedBodyEnd(`${body.text}'`, 0, escape) === body.text.length
          ? Effect.succeed(`${escape ? "E" : ""}'${body.text}'`)
          : badBody("A quoted function body has unbalanced quotes");
      }
      default:
        return badBody("A function body has a quoting");
    }
  },
});
