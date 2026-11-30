import { Effect } from "effect";

import { EncodeError, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError } from "@uncutsql/codec";

import { identifierCharacter } from "./characters.ts";

export const digitLeadingNameMessage = "quote identifiers that start with a digit";
export const hexadecimalMessage = "hexadecimal literals (X'…' and 0x…) are not supported";
export const bitMessage = "bit literals (B'…' and 0b…) are not supported";

const numberPattern = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

const isDigit = (char: string | undefined): boolean =>
  char !== undefined && char >= "0" && char <= "9";

const digitsEnd = (source: string, offset: number): number => {
  let end = offset;
  while (isDigit(source[end])) {
    end++;
  }
  return end;
};

/** The offset after the number at `offset`, `undefined` if none starts there, or a committed error. */
export const scanNumber = (cursor: Cursor): number | undefined | ParseError => {
  const { source } = cursor;
  const start = cursor.offset;
  let end = digitsEnd(source, start);
  const integer = end > start;
  if (source[end] === ".") {
    const fraction = digitsEnd(source, end + 1);
    if (!integer && fraction === end + 1) {
      return undefined;
    }
    end = fraction;
  } else if (!integer) {
    return undefined;
  }
  if (source[end] === "e" || source[end] === "E") {
    const sign = source[end + 1] === "+" || source[end + 1] === "-" ? 1 : 0;
    const exponent = digitsEnd(source, end + 1 + sign);
    // Without exponent digits, `1e` is a digit-leading name, rejected below.
    if (exponent > end + 1 + sign) {
      end = exponent;
    }
  }
  if (identifierCharacter.test(source[end] ?? "")) {
    // MySQL reads 0x and 0b in lower case only; `0X1` is a digit-leading name.
    const prefix = source.slice(start, end + 1);
    const message =
      prefix === "0x" ? hexadecimalMessage : prefix === "0b" ? bitMessage : digitLeadingNameMessage;
    return parseError({ ...cursor, offset: start }, message, true);
  }
  return end;
};

/**
 * An unsigned number: a decimal integer, a decimal (`1.`, `.5`) or an exponent form, kept as its
 * source text. A sign is a separate operator token.
 */
export const numericLiteral: Codec<string> = make({
  decode: (cursor) => {
    const end = scanNumber(cursor);
    if (end === undefined) {
      return Effect.fail(parseError(cursor, "number"));
    }
    if (typeof end !== "number") {
      return Effect.fail(end);
    }
    return Effect.succeed(
      read(cursor.source.slice(cursor.offset, end), { ...cursor, offset: end }),
    );
  },
  encode: (value) =>
    typeof value === "string" && numberPattern.test(value)
      ? Effect.succeed(value)
      : Effect.fail(new EncodeError({ message: `Invalid number: ${String(value)}` })),
});
