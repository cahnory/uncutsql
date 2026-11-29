import { Effect } from "effect";

import { EncodeError, make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { identifierPart, isDigit } from "./characters.ts";

const numberPattern = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

const digitsEnd = (source: string, offset: number): number => {
  let end = offset;
  while (isDigit(source[end])) {
    end++;
  }
  return end;
};

/** Why a word character right after a number is rejected, as a committed `expected` text. */
const trailingReason = (source: string, start: number, end: number): string => {
  const prefix = source.slice(start, end + 1).toLowerCase();
  if (prefix === "0x" || prefix === "0o" || prefix === "0b") {
    return "decimal number (0x, 0o and 0b integers are not supported)";
  }
  if (source[end] === "_") {
    return "number without digit separators (_ separators are not supported)";
  }
  return "end of numeric constant";
};

/**
 * An unsigned numeric constant: a decimal integer, a decimal or an exponent form, kept as its
 * source text. A sign is a separate operator token, as in PostgreSQL.
 */
export const numericConstant: Codec<string> = make({
  decode: (cursor) => {
    const { source } = cursor;
    const start = cursor.offset;
    let end = digitsEnd(source, start);
    const integer = end > start;
    // `1..2` is the integer 1 before `..`, as in PostgreSQL's scanner.
    if (source[end] === "." && source[end + 1] !== ".") {
      const fraction = digitsEnd(source, end + 1);
      if (!integer && fraction === end + 1) {
        return Effect.fail(parseError(cursor, "number"));
      }
      end = fraction;
    } else if (!integer) {
      return Effect.fail(parseError(cursor, "number"));
    }
    if (source[end] === "e" || source[end] === "E") {
      const sign = source[end + 1] === "+" || source[end + 1] === "-" ? 1 : 0;
      const exponent = digitsEnd(source, end + 1 + sign);
      if (exponent === end + 1 + sign) {
        return Effect.fail(parseError({ ...cursor, offset: end }, "exponent digits", true));
      }
      end = exponent;
    }
    if (identifierPart.test(source[end] ?? "")) {
      return Effect.fail(
        parseError({ ...cursor, offset: end }, trailingReason(source, start, end), true),
      );
    }
    return Effect.succeed(read(source.slice(start, end), { ...cursor, offset: end }));
  },
  encode: (value) =>
    typeof value === "string" && numberPattern.test(value)
      ? Effect.succeed(value)
      : Effect.fail(new EncodeError({ message: `Invalid numeric constant: ${String(value)}` })),
});
