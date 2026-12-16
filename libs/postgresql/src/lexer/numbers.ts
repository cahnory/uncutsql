import { Effect } from "effect";

import { EncodeError, parseError, read, scanned } from "@uncutsql/codec";
import type { Codec, Cursor } from "@uncutsql/codec";

import { identifierPart, isDigit } from "./characters.ts";

/** The canonical spelling: decimal digits without separators or a radix prefix. */
const numberPattern = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

const radixDigits: Readonly<Record<string, RegExp>> = {
  b: /[01]/,
  o: /[0-7]/,
  x: /[0-9A-Fa-f]/,
};

const radixNames: Readonly<Record<string, string>> = {
  b: "binary",
  o: "octal",
  x: "hexadecimal",
};

/** The lower-case radix letter of a `0x`, `0o` or `0b` prefix at `start`. */
const radixPrefix = (source: string, start: number): string | undefined => {
  const letter = source[start + 1]?.toLowerCase();
  return source[start] === "0" && letter !== undefined && letter in radixDigits
    ? letter
    : undefined;
};

/** The end of `digit (_? digit)*` at `offset`, or `offset` when no digit starts there. */
const digitsEnd = (
  source: string,
  offset: number,
  isDigitChar: (char: string | undefined) => boolean = isDigit,
): number => {
  if (!isDigitChar(source[offset])) {
    return offset;
  }
  let end = offset + 1;
  for (;;) {
    if (isDigitChar(source[end])) {
      end++;
    } else if (source[end] === "_" && isDigitChar(source[end + 1])) {
      end += 2;
    } else {
      return end;
    }
  }
};

/** What PostgreSQL's scanner reads from `source` at `start`: an integer with a radix prefix. */
const radixInteger = (
  source: string,
  start: number,
  radix: string,
): { end: number; value: string } | undefined => {
  const pattern = radixDigits[radix]!;
  const from = source[start + 2] === "_" ? start + 3 : start + 2;
  const end = digitsEnd(source, from, (char) => char !== undefined && pattern.test(char));
  return end === from
    ? undefined
    : {
        end,
        value: BigInt(`0${radix}${source.slice(from, end).replaceAll("_", "")}`).toString(),
      };
};

const junk = (cursor: Cursor, end: number) =>
  parseError({ ...cursor, offset: end }, "trailing junk after numeric literal", true);

/**
 * An unsigned numeric constant: a decimal, hexadecimal (`0x`), octal (`0o`) or binary (`0b`)
 * integer, a decimal or an exponent form, with `_` between digits, read to its canonical decimal
 * spelling (`0x1F` is `31`, `1_000` is `1000`). A sign is a separate operator token, as in
 * PostgreSQL.
 */
export const numericConstant: Codec<string> = scanned(
  (cursor) => {
    const { source } = cursor;
    const start = cursor.offset;
    const prefix = radixPrefix(source, start);
    if (prefix !== undefined) {
      const integer = radixInteger(source, start, prefix);
      if (integer !== undefined) {
        return identifierPart.test(source[integer.end] ?? "")
          ? junk(cursor, integer.end)
          : read(integer.value, { ...cursor, offset: integer.end });
      }
      // PostgreSQL reads a prefix without digits as an error of its own, unless a longer word follows.
      const bare = start + (source[start + 2] === "_" ? 3 : 2);
      let word = start + 2;
      while (identifierPart.test(source[word] ?? "")) {
        word++;
      }
      return word > bare
        ? junk(cursor, start + 2)
        : parseError(cursor, `invalid ${radixNames[prefix]} integer`, true);
    }
    let end = digitsEnd(source, start);
    const integer = end > start;
    // `1..2` is the integer 1 before `..`, as in PostgreSQL's scanner.
    if (source[end] === "." && source[end + 1] !== ".") {
      const fraction = digitsEnd(source, end + 1);
      if (!integer && fraction === end + 1) {
        return parseError(cursor, "number");
      }
      end = fraction;
    } else if (!integer) {
      return parseError(cursor, "number");
    }
    if (source[end] === "e" || source[end] === "E") {
      const sign = source[end + 1] === "+" || source[end + 1] === "-" ? 1 : 0;
      const exponent = digitsEnd(source, end + 1 + sign);
      if (exponent === end + 1 + sign) {
        return parseError({ ...cursor, offset: end }, "exponent digits", true);
      }
      end = exponent;
    }
    if (identifierPart.test(source[end] ?? "")) {
      return junk(cursor, end);
    }
    return read(source.slice(start, end).replaceAll("_", ""), { ...cursor, offset: end });
  },
  (value) =>
    typeof value === "string" && numberPattern.test(value)
      ? Effect.succeed(value)
      : Effect.fail(new EncodeError({ message: `Invalid numeric constant: ${String(value)}` })),
);
