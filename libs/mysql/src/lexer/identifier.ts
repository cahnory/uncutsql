import { Effect } from "effect";

import { EncodeError, make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { identifierCharacter } from "./characters.ts";
import { scanNumber } from "./numbers.ts";
import { isSurrogate, supplementaryCharacterMessage } from "./strings.ts";

const bareStart = /^[A-Za-z_\u0080-￿]$/;
const bareOnEncode = /^[A-Za-z_][A-Za-z0-9_$]*$/;

/** `` `…` `` with ` `` ` as the escape, kept verbatim. Empty names, NUL and non-BMP characters are committed errors. */
export const quotedIdentifier: Codec<string> = make({
  decode: (cursor) => {
    const { source } = cursor;
    if (source[cursor.offset] !== "`") {
      return Effect.fail(parseError(cursor, "quoted identifier"));
    }
    let offset = cursor.offset + 1;
    let value = "";
    while (offset < source.length) {
      const char = source[offset]!;
      if (char === "\0") {
        return Effect.fail(parseError({ ...cursor, offset }, "name without NUL", true));
      }
      if (isSurrogate(char)) {
        return Effect.fail(parseError({ ...cursor, offset }, supplementaryCharacterMessage, true));
      }
      if (char === "`") {
        if (source[offset + 1] === "`") {
          value += "`";
          offset += 2;
          continue;
        }
        return value === ""
          ? Effect.fail(parseError(cursor, "non-empty quoted identifier", true))
          : Effect.succeed(read(value, { ...cursor, offset: offset + 1 }));
      }
      value += char;
      offset++;
    }
    return Effect.fail(parseError({ ...cursor, offset }, "closing `", true));
  },
  encode: (value) => Effect.succeed(`\`${value.replaceAll("`", "``")}\``),
});

/**
 * An unquoted name, kept as spelled. It fails, uncommitted, when the upper-case word is in
 * `excluded`. A digit-leading word that is not a number and a non-BMP character are committed errors.
 */
const bareIdentifier = (excluded: ReadonlySet<string>): Codec<string> =>
  make({
    decode: (cursor) => {
      const { source } = cursor;
      const start = cursor.offset;
      const first = source[start];
      if (first !== undefined && first >= "0" && first <= "9") {
        const number = scanNumber(cursor);
        return Effect.fail(typeof number === "object" ? number : parseError(cursor, "identifier"));
      }
      if (first === undefined || !bareStart.test(first) || isSurrogate(first)) {
        return Effect.fail(parseError(cursor, "identifier"));
      }
      let end = start + 1;
      while (identifierCharacter.test(source[end] ?? "")) {
        if (isSurrogate(source[end])) {
          return Effect.fail(
            parseError({ ...cursor, offset: end }, supplementaryCharacterMessage, true),
          );
        }
        end++;
      }
      const name = source.slice(start, end);
      return excluded.has(name.toUpperCase())
        ? Effect.fail(parseError(cursor, `identifier (quote the keyword ${name})`))
        : Effect.succeed(read(name, { ...cursor, offset: end }));
    },
    encode: (value) => Effect.succeed(value),
  });

/** Whether `name` reads back as itself when written bare: plain ASCII and not a keyword of any category. */
export const writesBare = (name: string, keywords: ReadonlySet<string>): boolean =>
  bareOnEncode.test(name) && !keywords.has(name.toUpperCase());

/**
 * A name: bare (unless in `excluded`) or backticked, both kept as spelled. Encoding writes it bare
 * iff `writesBare(name, keywords)`, so `decode(encode(name)) === name` when `excluded` ⊆ `keywords`.
 */
export const nameToken = (
  excluded: ReadonlySet<string>,
  keywords: ReadonlySet<string>,
): Codec<string> => {
  const bare = bareIdentifier(excluded);
  return make<string>({
    decode: (cursor) =>
      cursor.source[cursor.offset] === "`" ? quotedIdentifier.decode(cursor) : bare.decode(cursor),
    encode: (value) => {
      if (typeof value !== "string" || value === "" || value.includes("\0")) {
        return Effect.fail(
          new EncodeError({ message: "A name must be a non-empty string without NUL" }),
        );
      }
      if (/[\ud800-\udfff]/.test(value)) {
        return Effect.fail(new EncodeError({ message: supplementaryCharacterMessage }));
      }
      return writesBare(value, keywords) ? Effect.succeed(value) : quotedIdentifier.encode(value);
    },
  });
};
