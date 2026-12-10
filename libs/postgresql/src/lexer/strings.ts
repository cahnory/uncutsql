import { Effect } from "effect";

import { EncodeError, guarded, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError } from "@uncutsql/codec";

import { isDigit } from "./characters.ts";
import { skipPostgresTrivia } from "./trivia.ts";

const dollarQuoteMessage = "dollar-quoted strings outside function bodies are not supported yet";
const parameterMessage = "positional parameters ($n) are not supported";
const unicodeEscapeMessage = "Unicode escape literals (U&) are not supported";
const bitStringMessage = "bit-string constants (B'' and X'') are not supported";
const adjacentStringMessage = "adjacent string literals are not supported";

/**
 * The reason a token starting at `offset` is out of scope, or `undefined`. Every lexeme checks
 * this after its trivia, so these forms fail with a committed, precise error in any position.
 */
export const unsupportedTokenStart = (source: string, offset: number): string | undefined => {
  const char = source[offset];
  if (char === "$") {
    return isDigit(source[offset + 1]) ? parameterMessage : dollarQuoteMessage;
  }
  if ((char === "U" || char === "u") && source[offset + 1] === "&") {
    const quote = source[offset + 2];
    return quote === "'" || quote === '"' ? unicodeEscapeMessage : undefined;
  }
  if (
    (char === "B" || char === "b" || char === "X" || char === "x") &&
    source[offset + 1] === "'"
  ) {
    return bitStringMessage;
  }
  return undefined;
};

/** Whether `E'` or `e'` opens an escape string at `offset`. */
export const opensEscapeString = (source: string, offset: number): boolean =>
  (source[offset] === "E" || source[offset] === "e") && source[offset + 1] === "'";

const fail = (cursor: Cursor, offset: number, expected: string): Effect.Effect<never, ParseError> =>
  Effect.fail(parseError({ ...cursor, offset }, expected, true));

/**
 * PostgreSQL joins two string constants separated by whitespace that contains a newline.
 * That form is out of scope, so the second literal is rejected instead of misread.
 */
const rejectContinuation = (cursor: Cursor, end: number): ParseError | undefined => {
  const next = skipPostgresTrivia(cursor.source, end);
  return cursor.source[next] === "'" && /[\n\r]/.test(cursor.source.slice(end, next))
    ? parseError({ ...cursor, offset: next }, adjacentStringMessage, true)
    : undefined;
};

/** `'…'` with `''` as the escape. `cursor` is at the opening quote. */
const scanStandard = (cursor: Cursor): Effect.Effect<Scanned, ParseError> => {
  const { source } = cursor;
  let offset = cursor.offset + 1;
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
      return Effect.succeed({ end: offset + 1, value });
    }
    value += char;
    offset++;
  }
  return fail(cursor, offset, "closing '");
};

interface Scanned {
  readonly end: number;
  readonly value: string;
}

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
 * `E'…'` with backslash escapes, decoded to bytes like PostgreSQL then validated as UTF-8.
 * `cursor` is at the `E`.
 */
const scanEscape = (cursor: Cursor): Effect.Effect<Scanned, ParseError> => {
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
      if (bytes.includes(0)) {
        return fail(cursor, cursor.offset, "text without NUL");
      }
      try {
        return Effect.succeed({ end: offset + 1, value: strictUtf8.decode(new Uint8Array(bytes)) });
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

/** Writes a standard string, assuming `standard_conforming_strings = on`. */
export const encodeStandardString = (value: string): Effect.Effect<string, EncodeError> =>
  value.includes("\0")
    ? Effect.fail(new EncodeError({ message: "A string constant cannot contain NUL" }))
    : Effect.succeed(`'${value.replaceAll("'", "''")}'`);

/**
 * A string constant: `'…'` or `E'…'`, decoded to its value. Encoding always writes a standard
 * string. Trivia and out-of-scope token forms are the lexeme operator's concern.
 */
export const stringConstant: Codec<string> = guarded(
  (cursor) =>
    opensEscapeString(cursor.source, cursor.offset) || cursor.source[cursor.offset] === "'"
      ? undefined
      : parseError(cursor, "string constant"),
  make<string>({
    decode: (cursor) => {
      const escape = opensEscapeString(cursor.source, cursor.offset);
      return Effect.flatMap(
        escape ? scanEscape(cursor) : scanStandard(cursor),
        ({ end, value }) => {
          const continuation = rejectContinuation(cursor, end);
          return continuation === undefined
            ? Effect.succeed(read(value, { ...cursor, offset: end }))
            : Effect.fail(continuation);
        },
      );
    },
    encode: (value) =>
      typeof value === "string"
        ? encodeStandardString(value)
        : Effect.fail(new EncodeError({ message: "A string constant must be a string" })),
  }),
);

/**
 * A function body as written (ADR 0023 Decision 2): the raw text between the delimiters, with
 * its quoting. `text` is never decoded, so formatting writes the body back unchanged.
 */
export type FunctionBody =
  | { readonly quoting: "dollar"; readonly tag: string; readonly text: string }
  | { readonly quoting: "escape"; readonly text: string }
  | { readonly quoting: "standard"; readonly text: string };

/** `$tag$`: the tag is empty or an identifier without `$`, as the driver's splitter reads it. */
const dollarOpening = /\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/y;
const dollarTag = /^(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?$/;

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
 * opening tag closes it), `'…'` or `E'…'`. Trivia and the out-of-scope token starts are the
 * caller's concern.
 */
export const functionBodyConstant: Codec<FunctionBody> = make<FunctionBody>({
  decode: (cursor) => {
    const { source } = cursor;
    const start = cursor.offset;
    if (source[start] === "$") {
      dollarOpening.lastIndex = start;
      const opening = dollarOpening.exec(source)?.[0];
      if (opening === undefined) {
        return fail(cursor, start, isDigit(source[start + 1]) ? parameterMessage : "$tag$");
      }
      const close = source.indexOf(opening, start + opening.length);
      if (close < 0) {
        return fail(cursor, start, `closing ${opening}`);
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
    if (!escape && source[start] !== "'") {
      return Effect.fail(parseError(cursor, "function body"));
    }
    const from = start + (escape ? 2 : 1);
    const close = quotedBodyEnd(source, from, escape);
    if (close === undefined) {
      return fail(cursor, source.length, "closing '");
    }
    const continuation = rejectContinuation(cursor, close + 1);
    if (continuation !== undefined) {
      return Effect.fail(continuation);
    }
    return Effect.succeed(
      read(
        {
          quoting: escape ? ("escape" as const) : ("standard" as const),
          text: source.slice(from, close),
        },
        { ...cursor, offset: close + 1 },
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
