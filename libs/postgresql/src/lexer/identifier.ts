import { Effect } from "effect";

import { EncodeError, make, ParseError, parseError, read, scanned } from "@uncutsql/codec";
import type { Codec, Cursor } from "@uncutsql/codec";
import { lowercaseAscii } from "@uncutsql/core/utils";

import { identifierPart, identifierStart } from "./characters.ts";
import { opensPrefixedLiteral, opensUnicodeIdentifier, scanUnicodeIdentifier } from "./strings.ts";

/** The offset after the unquoted word at `offset`, or `undefined` if no word starts there. */
export const scanWord = (source: string, offset: number): number | undefined => {
  if (!identifierStart.test(source[offset] ?? "")) {
    return undefined;
  }
  let end = offset + 1;
  while (end < source.length && identifierPart.test(source[end]!)) {
    end++;
  }
  return end;
};

/** `"…"` with `""` as the escape, kept verbatim. An empty quoted identifier is a committed error. */
/** The next bare word at `cursor`, folded, and the cursor after it. */
export const word = (
  cursor: Cursor,
): { readonly next: Cursor; readonly word: string } | undefined => {
  const end = scanWord(cursor.source, cursor.offset);
  return end === undefined
    ? undefined
    : {
        next: { ...cursor, offset: end },
        word: lowercaseAscii(cursor.source.slice(cursor.offset, end)),
      };
};

export const quotedIdentifier: Codec<string> = scanned(
  (cursor) => {
    const { source } = cursor;
    if (source[cursor.offset] !== '"') {
      return parseError(cursor, "quoted identifier");
    }
    let offset = cursor.offset + 1;
    let value = "";
    while (offset < source.length) {
      const char = source[offset]!;
      if (char === "\0") {
        return parseError({ ...cursor, offset }, "text without NUL", true);
      }
      if (char === '"') {
        if (source[offset + 1] === '"') {
          value += '"';
          offset += 2;
          continue;
        }
        return value === ""
          ? parseError(cursor, "non-empty quoted identifier", true)
          : read(value, { ...cursor, offset: offset + 1 });
      }
      value += char;
      offset++;
    }
    return parseError({ ...cursor, offset }, 'closing "', true);
  },
  (value) => Effect.succeed(`"${value.replaceAll('"', '""')}"`),
);

/** `U&"…"` with an optional `UESCAPE`, decoded to the name it spells. It is written as `"…"`. */
const unicodeIdentifier: Codec<string> = scanned(
  (cursor) => {
    const found = scanUnicodeIdentifier(cursor);
    return found instanceof ParseError
      ? found
      : read(found.value, { ...cursor, offset: found.end });
  },
  (value) => quotedIdentifier.encode(value),
);

/**
 * An unquoted identifier folded to lower case. It fails, uncommitted, when the folded word is in
 * `excluded`: a keyword that this grammar position cannot take bare.
 */
const bareIdentifier = (excluded: ReadonlySet<string>): Codec<string> =>
  scanned(
    (cursor) => {
      const end = scanWord(cursor.source, cursor.offset);
      // E'…', B'…', X'…' and U&'…' are string constants, not an identifier before a string.
      if (end === undefined || opensPrefixedLiteral(cursor.source, cursor.offset)) {
        return parseError(cursor, "identifier");
      }
      const name = lowercaseAscii(cursor.source.slice(cursor.offset, end));
      return excluded.has(name)
        ? parseError(cursor, `identifier (quote the keyword "${name}")`)
        : read(name, { ...cursor, offset: end });
    },
    (value) =>
      /^[a-z_][a-z0-9_$]*$/.test(value) && !excluded.has(value)
        ? Effect.succeed(value)
        : Effect.fail(new EncodeError({ message: `"${value}" cannot be written bare` })),
  );

/** Whether `name` reads back as itself when written bare. `quoted` holds every non-unreserved keyword. */
const writesBare = (name: string, quoted: ReadonlySet<string>): boolean =>
  /^[a-z_][a-z0-9_$]*$/.test(name) && !quoted.has(name);

/**
 * A semantic name: bare (folded) or quoted (verbatim). Decoding accepts a bare word unless it is
 * in `excluded`. Encoding writes the name bare iff `writesBare(name, quoted)`, so
 * `decode(encode(name)) === name` for every name that `quoted` covers in `excluded`.
 */
export const nameToken = (
  excluded: ReadonlySet<string>,
  quoted: ReadonlySet<string>,
): Codec<string> => {
  const bare = bareIdentifier(excluded);
  // The first character picks the form, so it also picks the refusal.
  const form = (cursor: Cursor): Codec<string> =>
    cursor.source[cursor.offset] === '"'
      ? quotedIdentifier
      : opensUnicodeIdentifier(cursor.source, cursor.offset)
        ? unicodeIdentifier
        : bare;
  return make<string>({
    decode: (cursor) => form(cursor).decode(cursor),
    encode: (value) => {
      if (typeof value !== "string" || value === "" || value.includes("\0")) {
        return Effect.fail(
          new EncodeError({ message: "A name must be a non-empty string without NUL" }),
        );
      }
      return writesBare(value, quoted) ? Effect.succeed(value) : quotedIdentifier.encode(value);
    },
    refuse: (cursor) => form(cursor).refuse?.(cursor),
  });
};
