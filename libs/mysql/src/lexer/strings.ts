import { Effect } from "effect";

import { EncodeError, make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { identifierCharacter } from "./characters.ts";
import { bitMessage, hexadecimalMessage } from "./numbers.ts";
import { rejectedOperatorAt } from "./operators.ts";
import { skipMysqlTrivia } from "./trivia.ts";

const ansiQuotesMessage =
  "double-quoted text is a string or an identifier depending on the server's sql_mode (ANSI_QUOTES); write '…' or `…`";
const variableMessage = "user (@) and system (@@) variables are not supported";
const nationalStringMessage = "national string literals (N'…') are not supported";
const introducerMessage = "charset introducers (_charset'…') are not supported";
const adjacentStringMessage = "adjacent string literals are not supported";
const dollarNameMessage =
  "names that start with $ are not supported unquoted in the subset: quote them";
export const supplementaryCharacterMessage =
  "characters outside the Basic Multilingual Plane are not allowed in names";

/** Whether `char` is half of a UTF-16 surrogate pair: a character outside the BMP. */
export const isSurrogate = (char: string | undefined): boolean => {
  const code = char?.charCodeAt(0);
  return code !== undefined && code >= 0xd800 && code <= 0xdfff;
};

/** The offset after the unquoted word that starts at `offset`. */
const wordEnd = (source: string, offset: number): number => {
  let end = offset;
  while (identifierCharacter.test(source[end] ?? "")) {
    end++;
  }
  return end;
};

/** `_word'`: a charset introducer directly before a string. */
const opensIntroducer = (source: string, offset: number): boolean =>
  source[offset] === "_" && source[wordEnd(source, offset)] === "'";

/**
 * The offset after the `'…'` string or `` `…` `` name that opens at `offset`, or the end of
 * input. A doubled quote stays inside, and so does a backslash escape of a string.
 */
const quotedEnd = (source: string, offset: number): number => {
  const quote = source[offset];
  let end = offset + 1;
  while (end < source.length) {
    if (quote === "'" && source[end] === "\\") {
      end += 2;
    } else if (source[end] !== quote) {
      end++;
    } else if (source[end + 1] === quote) {
      end += 2;
    } else {
      return end + 1;
    }
  }
  return source.length;
};

/** The opening of a string, hexadecimal or bit literal. */
const literalOpening = /'|[XxBb]'|0x[0-9A-Fa-f]|0b[01]/y;

/**
 * The first charset introducer of a text the server wrote: an unquoted word that starts with `_`
 * before a string, hexadecimal or bit literal. Quoted strings and names are not searched.
 */
export const writtenIntroducer = (source: string): string | undefined => {
  let offset = 0;
  while (offset < source.length) {
    const char = source[offset]!;
    if (char === "'" || char === "`") {
      offset = quotedEnd(source, offset);
    } else if (identifierCharacter.test(char)) {
      const end = wordEnd(source, offset);
      literalOpening.lastIndex = skipMysqlTrivia(source, end);
      if (char === "_" && literalOpening.test(source)) {
        return source.slice(offset, end);
      }
      offset = end;
    } else {
      offset++;
    }
  }
  return undefined;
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
