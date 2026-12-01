import { Effect } from "effect";

import { EncodeError, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError } from "@uncutsql/codec";

import { isBareIdentifierPart, isBareIdentifierStart } from "./characters.ts";
import { skipDuckdbTrivia } from "./trivia.ts";

export const escapeStringMessage = "escape strings are not supported";
export const dollarQuoteMessage = "dollar-quoted strings are not supported";
export const bitStringMessage = "bit-string literals (B'…') are not supported";
export const hexStringMessage = "hexadecimal string literals (X'…') are not supported";
export const concatenationMessage = "implicit string concatenation is not supported";

/** Whether a dollar quote (`$$` or `$tag$`) opens at `offset`. */
export const opensDollarQuote = (source: string, offset: number): boolean => {
  if (source[offset] !== "$") {
    return false;
  }
  let end = offset + 1;
  if (isBareIdentifierStart(source[end])) {
    while (isBareIdentifierPart(source[end])) {
      end++;
    }
  }
  return source[end] === "$";
};

/**
 * The message of an out-of-scope string form starting at `offset`, or `undefined`: `E'…'`,
 * `B'…'`, `X'…'` (any letter case) and dollar quotes.
 */
export const unsupportedStringStart = (source: string, offset: number): string | undefined => {
  if (opensDollarQuote(source, offset)) {
    return dollarQuoteMessage;
  }
  if (source[offset + 1] !== "'") {
    return undefined;
  }
  switch (source[offset]) {
    case "E":
    case "e":
      return escapeStringMessage;
    case "B":
    case "b":
      return bitStringMessage;
    case "X":
    case "x":
      return hexStringMessage;
    default:
      return undefined;
  }
};

const fail = (cursor: Cursor, offset: number, expected: string): Effect.Effect<never, ParseError> =>
  Effect.fail(parseError({ ...cursor, offset }, expected, true));

/** Writes `'…'` with doubled quotes. A NUL cannot be written. */
export const encodeString = (value: string): Effect.Effect<string, EncodeError> =>
  value.includes("\0")
    ? Effect.fail(new EncodeError({ message: "A string literal cannot contain NUL" }))
    : Effect.succeed(`'${value.replaceAll("'", "''")}'`);

/**
 * A string literal: `'…'` with `''` as the only escape; a backslash is an ordinary character.
 * A literal followed by another one, with or without a line break between them, is a committed
 * error at the second one, since DuckDB concatenates them across a line break. Trivia and
 * out-of-scope token starts are the lexeme's concern.
 */
export const stringConstant: Codec<string> = make<string>({
  decode: (cursor) => {
    const { source } = cursor;
    if (source[cursor.offset] !== "'") {
      return Effect.fail(parseError(cursor, "string literal"));
    }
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
        const end = offset + 1;
        const next = skipDuckdbTrivia(source, end);
        return source[next] === "'"
          ? fail(cursor, next, concatenationMessage)
          : Effect.succeed(read(value, { ...cursor, offset: end }));
      }
      value += char;
      offset++;
    }
    return fail(cursor, offset, "closing '");
  },
  encode: (value) =>
    typeof value === "string"
      ? encodeString(value)
      : Effect.fail(new EncodeError({ message: "A string literal must be a string" })),
});
