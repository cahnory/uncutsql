import { Effect } from "effect";

import {
  alternatives,
  EncodeError,
  guarded,
  located,
  make,
  parseError,
  read,
} from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import { uppercaseAscii } from "@uncutsql/core/utils";

import { identifierPart, identifierStart } from "../lexer/characters.ts";
import { frozen } from "../lexer/frozen.ts";
import { copyLexicon } from "../lexer/lexicon.ts";
import type { SqliteLexicon } from "../lexer/lexicon.ts";
import { quoted } from "../lexer/quoted.ts";
import { lexeme } from "../operators/lexeme.ts";

const bareSpelling = /^[A-Za-z_\u0080-\uffff][A-Za-z_0-9$\u0080-\uffff]*$/;

const bareIdentifier = (
  reserved: ReadonlySet<string>,
  allowedKeywords?: ReadonlySet<string>,
): Codec<string> =>
  guarded(
    (cursor) =>
      identifierStart.test(cursor.source[cursor.offset] ?? "")
        ? undefined
        : parseError(cursor, "identifier"),
    make({
      decode: (cursor) => {
        let end = cursor.offset + 1;
        while (identifierPart.test(cursor.source[end] ?? "")) {
          end++;
        }
        const value = cursor.source.slice(cursor.offset, end);
        const word = uppercaseAscii(value);
        return reserved.has(word) && !allowedKeywords?.has(word)
          ? Effect.fail(parseError(cursor, "quoted identifier (reserved keyword)"))
          : Effect.succeed(read(value, { ...cursor, offset: end }));
      },
      encode: (value) =>
        bareSpelling.test(value) && !reserved.has(uppercaseAscii(value))
          ? Effect.succeed(value)
          : Effect.fail(new EncodeError({ message: "Invalid bare identifier" })),
    }),
  );

/**
 * An identifier whose bare form cannot spell a reserved word unless it is allowed.
 * Always emit double quotes, including for bare identifiers accepted during parsing.
 * Both Sets must hold uppercase words and must not change afterward.
 */
const identifierAllowing = (
  reserved: ReadonlySet<string>,
  allowed?: ReadonlySet<string>,
): Codec<string> =>
  lexeme(
    located(
      "Identifier",
      alternatives(
        quoted('"'),
        quoted("`"),
        quoted("[", "]", false),
        bareIdentifier(reserved, allowed),
      ),
    ),
  );

/** SQLite also accepts string tokens in grammar positions that require a name. */
const stringName = lexeme(located("Identifier", quoted("'")));

/** A name: an identifier allowing the given reserved words bare, or a string token. */
export const nameAllowing = (
  reserved: ReadonlySet<string>,
  allowed: ReadonlySet<string>,
): Codec<string> => alternatives(identifierAllowing(reserved, allowed), stringName);

/** A name that is written bare when SQLite reads it so, and quoted otherwise. */
const writtenBare = (
  reserved: ReadonlySet<string>,
  allowed: ReadonlySet<string>,
): Codec<string> => {
  const quotedName = identifierAllowing(reserved, allowed);
  return make<string>({
    decode: nameAllowing(reserved, allowed).decode,
    encode: (value) => {
      const word = uppercaseAscii(value);
      return bareSpelling.test(value) && (!reserved.has(word) || allowed.has(word))
        ? Effect.succeed(value)
        : quotedName.encode(value);
    },
  });
};

/** `words` without `removed`. */
export const without = (words: ReadonlySet<string>, removed: readonly string[]) => {
  const result = new Set(words);
  for (const word of removed) {
    result.delete(word);
  }
  return result;
};

export interface SqliteNames {
  /** A name printed bare when possible, as pragma and schema names of PRAGMA are. */
  readonly bareName: Codec<string>;
  readonly collationName: Codec<string>;
  /** The name of `ATTACH` and `DETACH`, which SQLite reads as an expression. */
  readonly databaseName: Codec<string>;
  readonly functionName: Codec<string>;
  readonly identifier: Codec<string>;
  readonly nameIdentifier: Codec<string>;
  /** As `bareName`, with the reserved words SQLite also takes as a pragma value. */
  readonly pragmaValueName: Codec<string>;
  readonly qualifierName: Codec<string>;
  readonly tableKeyColumnName: Codec<string>;
  readonly typeWordName: Codec<string>;
}

/** The name codecs of one lexicon. Later changes to the lexicon's Sets have no effect. */
export const sqliteNames = (lexicon: SqliteLexicon): SqliteNames => {
  const { contextualNames, reservedWords } = copyLexicon(lexicon);
  // COLLATE and type words accept strings and identifier fallbacks, excluding join modifiers and INDEXED.
  const typeWordName = nameAllowing(
    reservedWords,
    without(contextualNames, [
      "CROSS",
      "FULL",
      "INDEXED",
      "INNER",
      "LEFT",
      "NATURAL",
      "OUTER",
      "RIGHT",
    ]),
  );
  // These tokens start special expressions, including in the expression list SQLite
  // uses to read table keys before checking that each term names a column.
  const expressionNames = without(contextualNames, [
    "CAST",
    "CURRENT_DATE",
    "CURRENT_TIME",
    "CURRENT_TIMESTAMP",
    "RAISE",
  ]);
  const expressionName = nameAllowing(reservedWords, expressionNames);
  return frozen({
    bareName: writtenBare(reservedWords, contextualNames),
    collationName: typeWordName,
    databaseName: nameAllowing(reservedWords, without(contextualNames, ["CAST", "RAISE"])),
    functionName: identifierAllowing(reservedWords, expressionNames),
    identifier: identifierAllowing(reservedWords),
    nameIdentifier: nameAllowing(reservedWords, contextualNames),
    pragmaValueName: writtenBare(
      reservedWords,
      new Set([...contextualNames, "DEFAULT", "DELETE", "ON"]),
    ),
    qualifierName: expressionName,
    tableKeyColumnName: expressionName,
    typeWordName,
  });
};
