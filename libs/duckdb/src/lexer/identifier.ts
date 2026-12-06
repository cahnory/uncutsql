import { Effect } from "effect";

import { EncodeError, make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import { lowercaseAscii } from "@uncutsql/core/utils";

import { isBareIdentifierPart, isBareIdentifierStart, isNonAscii } from "./characters.ts";

const nonAsciiNameMessage = "quote names with non-ASCII characters";
const dollarNameMessage = "quote names containing $";

const barePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The message for a character that cannot appear in a bare name, or `undefined`. */
export const unquotedNameProblem = (char: string | undefined): string | undefined =>
  char === "$" ? dollarNameMessage : isNonAscii(char) ? nonAsciiNameMessage : undefined;

/** The offset after the bare word at `offset`, or `undefined` if no word starts there. */
export const scanWord = (source: string, offset: number): number | undefined => {
  if (!isBareIdentifierStart(source[offset])) {
    return undefined;
  }
  let end = offset + 1;
  while (isBareIdentifierPart(source[end])) {
    end++;
  }
  return end;
};

/**
 * A quoted name, `"…"` with `""` or `` `…` `` with ` `` `, decoded verbatim: both forms give the
 * same name. An empty name, a NUL and a missing closing delimiter are committed errors. It always
 * encodes as `"…"`.
 */
export const quotedIdentifier: Codec<string> = make({
  decode: (cursor) => {
    const { source } = cursor;
    const quote = source[cursor.offset];
    if (quote !== '"' && quote !== "`") {
      return Effect.fail(parseError(cursor, "quoted name"));
    }
    let offset = cursor.offset + 1;
    let value = "";
    while (offset < source.length) {
      const char = source[offset]!;
      if (char === "\0") {
        return Effect.fail(parseError({ ...cursor, offset }, "text without NUL", true));
      }
      if (char === quote) {
        if (source[offset + 1] === quote) {
          value += quote;
          offset += 2;
          continue;
        }
        return value === ""
          ? Effect.fail(parseError(cursor, "non-empty quoted name", true))
          : Effect.succeed(read(value, { ...cursor, offset: offset + 1 }));
      }
      value += char;
      offset++;
    }
    return Effect.fail(parseError({ ...cursor, offset }, `closing ${quote}`, true));
  },
  encode: (value) => Effect.succeed(`"${value.replaceAll('"', '""')}"`),
});

/**
 * A bare name, kept in its source spelling. It fails, uncommitted, when its lower-case form is
 * in `excluded`: a keyword that this position cannot take bare. A `$` or a non-ASCII character
 * right after the word is a committed error.
 */
const bareIdentifier = (excluded: ReadonlySet<string>): Codec<string> =>
  make({
    decode: (cursor) => {
      const end = scanWord(cursor.source, cursor.offset);
      if (end === undefined) {
        return Effect.fail(parseError(cursor, "name"));
      }
      const problem = unquotedNameProblem(cursor.source[end]);
      if (problem !== undefined) {
        return Effect.fail(parseError({ ...cursor, offset: end }, problem, true));
      }
      const name = cursor.source.slice(cursor.offset, end);
      const word = lowercaseAscii(name);
      return excluded.has(word)
        ? Effect.fail(parseError(cursor, `name (quote the keyword "${word}")`))
        : Effect.succeed(read(name, { ...cursor, offset: end }));
    },
    encode: (value) =>
      barePattern.test(value) && !excluded.has(lowercaseAscii(value))
        ? Effect.succeed(value)
        : Effect.fail(new EncodeError({ message: `"${value}" cannot be written bare` })),
  });

/** Whether `name` reads back as itself when written bare. `quoted` holds the keywords written quoted. */
const writesBare = (name: string, quoted: ReadonlySet<string>): boolean =>
  barePattern.test(name) && !quoted.has(lowercaseAscii(name));

/**
 * A name: bare or quoted, never case-folded. Decoding accepts a bare word unless it is in
 * `excluded`. Encoding writes the name bare iff `writesBare(name, quoted)` and as `"…"` otherwise,
 * so `decode(encode(name)) === name` whenever `excluded` is within `quoted`.
 */
export const nameToken = (
  excluded: ReadonlySet<string>,
  quoted: ReadonlySet<string>,
): Codec<string> => {
  const bare = bareIdentifier(excluded);
  return make<string>({
    decode: (cursor) => {
      const char = cursor.source[cursor.offset];
      return char === '"' || char === "`" ? quotedIdentifier.decode(cursor) : bare.decode(cursor);
    },
    encode: (value) => {
      if (typeof value !== "string" || value === "" || value.includes("\0")) {
        return Effect.fail(
          new EncodeError({ message: "A name must be a non-empty string without NUL" }),
        );
      }
      return writesBare(value, quoted) ? Effect.succeed(value) : quotedIdentifier.encode(value);
    },
  });
};
