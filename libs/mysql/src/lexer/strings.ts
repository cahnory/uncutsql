import { Effect } from "effect";

import { EncodeError, make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { identifierCharacter } from "./characters.ts";
import { bitMessage, hexadecimalMessage } from "./numbers.ts";
import { rejectedOperatorAt } from "./operators.ts";
import { skipMysqlTrivia } from "./trivia.ts";

export const ansiQuotesMessage =
  "double-quoted text is a string or an identifier depending on the server's sql_mode (ANSI_QUOTES); write '…' or `…`";
export const variableMessage = "user (@) and system (@@) variables are not supported";
export const nationalStringMessage = "national string literals (N'…') are not supported";
export const introducerMessage = "charset introducers (_charset'…') are not supported";
export const adjacentStringMessage = "adjacent string literals are not supported";
export const dollarNameMessage =
  "names that start with $ are not supported unquoted in the subset: quote them";
export const supplementaryCharacterMessage =
  "characters outside the Basic Multilingual Plane are not allowed in names";

/** Whether `char` is half of a UTF-16 surrogate pair: a character outside the BMP. */
export const isSurrogate = (char: string | undefined): boolean => {
  const code = char?.charCodeAt(0);
  return code !== undefined && code >= 0xd800 && code <= 0xdfff;
};

/** `_word'`: a charset introducer directly before a string. */
const opensIntroducer = (source: string, offset: number): boolean => {
  if (source[offset] !== "_") {
    return false;
  }
  let end = offset + 1;
  while (identifierCharacter.test(source[end] ?? "")) {
    end++;
  }
  return source[end] === "'";
};

/**
 * The reason a token starting at `offset` is out of scope, or `undefined`. Every lexeme checks
 * this after its trivia, so these forms fail with a committed, precise error in any position.
 */
export const unsupportedTokenStart = (source: string, offset: number): string | undefined => {
  const char = source[offset];
  if (char === undefined) {
    return undefined;
  }
  if (char === '"') {
    return ansiQuotesMessage;
  }
  if (char === "@") {
    return variableMessage;
  }
  if (char === "$") {
    return dollarNameMessage;
  }
  if (isSurrogate(char)) {
    return supplementaryCharacterMessage;
  }
  if (source[offset + 1] === "'") {
    if (char === "N" || char === "n") {
      return nationalStringMessage;
    }
    if (char === "X" || char === "x") {
      return hexadecimalMessage;
    }
    if (char === "B" || char === "b") {
      return bitMessage;
    }
  }
  if (opensIntroducer(source, offset)) {
    return introducerMessage;
  }
  return rejectedOperatorAt(source, offset);
};

/** The backslash escapes of the default sql_mode, in the manual's order. */
const escapes: ReadonlyMap<string, string> = new Map([
  ["0", "\0"],
  ["'", "'"],
  ['"', '"'],
  ["b", "\b"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["Z", "\x1a"],
  ["\\", "\\"],
  ["%", "\\%"],
  ["_", "\\_"],
]);

/**
 * `'…'` with `''` and the backslash escapes of the default sql_mode. `\%` and `\_` keep their
 * backslash and any other `\x` reads as `x`. A string directly followed, after trivia, by
 * another is a committed error: MySQL would concatenate them.
 */
export const stringLiteral: Codec<string> = make({
  decode: (cursor) => {
    const { source } = cursor;
    if (source[cursor.offset] !== "'") {
      return Effect.fail(parseError(cursor, "string"));
    }
    let offset = cursor.offset + 1;
    let value = "";
    while (offset < source.length) {
      const char = source[offset]!;
      if (char === "\\" && offset + 1 < source.length) {
        const escaped = source[offset + 1]!;
        value += escapes.get(escaped) ?? escaped;
        offset += 2;
        continue;
      }
      if (char === "'") {
        if (source[offset + 1] === "'") {
          value += "'";
          offset += 2;
          continue;
        }
        const end = offset + 1;
        const next = skipMysqlTrivia(source, end);
        return source[next] === "'"
          ? Effect.fail(parseError({ ...cursor, offset: next }, adjacentStringMessage, true))
          : Effect.succeed(read(value, { ...cursor, offset: end }));
      }
      value += char;
      offset++;
    }
    return Effect.fail(parseError({ ...cursor, offset }, "closing '", true));
  },
  encode: (value) =>
    typeof value === "string"
      ? Effect.succeed(
          `'${value.replaceAll("\\", "\\\\").replaceAll("'", "''").replaceAll("\0", "\\0")}'`,
        )
      : Effect.fail(new EncodeError({ message: "A string value must be a string" })),
});
