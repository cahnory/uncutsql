import { Effect } from "effect";

import { EncodeError, make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { isDigit, isWordCharacter } from "./characters.ts";

export const digitSeparatorMessage = "digit separators (1_000) are not supported";
export const radixIntegerMessage = "hexadecimal and binary integers (0x…, 0b…) are not supported";
export const trailingWordMessage = "a separator after the number";

const numberPattern = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

const digitsEnd = (source: string, offset: number): number => {
  let end = offset;
  while (isDigit(source[end])) {
    end++;
  }
  return end;
};

/** Why a word character right after a number is rejected. */
const trailingReason = (source: string, start: number, end: number): string => {
  const prefix = source.slice(start, end + 1).toLowerCase();
  if (prefix === "0x" || prefix === "0b") {
    return radixIntegerMessage;
  }
  return source[end] === "_" ? digitSeparatorMessage : trailingWordMessage;
};

/**
 * An unsigned number: a decimal integer, a decimal (`1.`, `.5`) or an exponent form, kept as its
 * source text. A sign is a separate operator token. A word character (including `$` and non-ASCII)
 * right after the number is a committed error.
 */
export const numericConstant: Codec<string> = make({
  decode: (cursor) => {
    const { source } = cursor;
    const start = cursor.offset;
    let end = digitsEnd(source, start);
    const integer = end > start;
    if (source[end] === ".") {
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
    if (isWordCharacter(source[end])) {
      return Effect.fail(
        parseError({ ...cursor, offset: end }, trailingReason(source, start, end), true),
      );
    }
    return Effect.succeed(read(source.slice(start, end), { ...cursor, offset: end }));
  },
  encode: (value) =>
    typeof value === "string" && numberPattern.test(value)
      ? Effect.succeed(value)
      : Effect.fail(new EncodeError({ message: `Invalid number: ${String(value)}` })),
});
