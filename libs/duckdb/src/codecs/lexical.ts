import { Effect } from "effect";

import { located, make, ParseError, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import { lowercaseAscii, uppercaseAscii } from "@uncutsql/core/utils";

import { isWordCharacter } from "../lexer/characters.ts";
import { nameToken, unquotedNameProblem } from "../lexer/identifier.ts";
import { copyLexicon, duckdbLexicon, quotedOnEncode } from "../lexer/lexicon.ts";
import type { DuckdbLexicon } from "../lexer/lexicon.ts";
import { numericConstant } from "../lexer/numbers.ts";
import {
  exactOperator,
  isOperatorCharacter,
  operatorToken,
  unsupportedOperatorStart,
} from "../lexer/operators.ts";
import { stringConstant, unsupportedStringStart } from "../lexer/strings.ts";
import { triviaStep } from "../lexer/trivia.ts";

/**
 * The message of an out-of-scope token starting at `offset`, or `undefined`: `$n` parameters,
 * dollar quotes, `$` and non-ASCII characters outside quotes, `E'…'`, `B'…'`, `X'…'` and the
 * rejected operators.
 */
const unsupportedTokenStart = (source: string, offset: number): string | undefined =>
  unsupportedOperatorStart(source, offset) ??
  unsupportedStringStart(source, offset) ??
  unquotedNameProblem(source[offset]);

/**
 * Skips leading DuckDB trivia, then rejects out-of-scope token starts with a committed error
 * before running `codec`. Spans stay on the token itself.
 */
export const lexeme = <A, E>(codec: Codec<A, E>): Codec<A, E> =>
  make({
    decode: (cursor) => {
      const next = triviaStep(cursor);
      if (next instanceof ParseError) {
        return Effect.fail(next);
      }
      const unsupported = unsupportedTokenStart(next.source, next.offset);
      return unsupported === undefined
        ? codec.decode(next)
        : Effect.fail(parseError(next, unsupported, true));
    },
    encode: codec.encode,
  });

/** One keyword, matched case-insensitively and written in upper case. */
export const keyword = (text: string): Codec<void> => {
  if (!/^[A-Za-z_]+$/.test(text)) {
    // oxlint-disable-next-line workspace/no-throw -- grammar construction from code-authored words; a bad word is a bug in our grammar
    throw new TypeError("keyword requires one word");
  }
  const word = lowercaseAscii(text);
  const printed = uppercaseAscii(text);
  return lexeme(
    make<void>({
      decode: (cursor) => {
        const end = cursor.offset + word.length;
        const matches = lowercaseAscii(cursor.source.slice(cursor.offset, end)) === word;
        return matches && !isWordCharacter(cursor.source[end])
          ? Effect.succeed(read(undefined, { ...cursor, offset: end }))
          : Effect.fail(parseError(cursor, printed));
      },
      encode: () => Effect.succeed(printed),
    }),
  );
};

/**
 * A punctuation token such as `(`, `,` or `.`. Operator characters, the cast `::` included, are
 * read by `operator`, which matches whole operator tokens.
 */
export const punctuation = (text: string): Codec<void> => {
  if (text === "" || [...text].some((char) => isOperatorCharacter(char))) {
    // oxlint-disable-next-line workspace/no-throw -- grammar construction from code-authored tokens; a bad token is a bug in our grammar
    throw new TypeError(`${JSON.stringify(text)} is an operator token, not punctuation`);
  }
  return lexeme(
    make<void>({
      decode: (cursor) =>
        cursor.source.startsWith(text, cursor.offset)
          ? Effect.succeed(read(undefined, { ...cursor, offset: cursor.offset + text.length }))
          : Effect.fail(parseError(cursor, JSON.stringify(text))),
      encode: () => Effect.succeed(text),
    }),
  );
};

/** Exactly the operator token `text` (longest match); another token fails uncommitted. */
export const operator = (text: string): Codec<void> => lexeme(exactOperator(text));

/** One operator token from `table`, returned as its text. */
export const operatorOf = (table: readonly string[]): Codec<string> =>
  lexeme(located("Operator", operatorToken(table)));

/** A string literal `'…'`, written with doubled quotes. */
export const stringValue: Codec<string> = lexeme(located("String", stringConstant));

/** An unsigned number kept as its source text. */
export const numberValue: Codec<string> = lexeme(located("Number", numericConstant));

/** The name codecs of one lexicon, one per grammar position. */
export interface DuckdbNames {
  /** Object and column names: bare unreserved or `column_name` keywords. */
  readonly columnId: Codec<string>;
  /** Labels, such as aliases and names after `.`: any keyword bare. */
  readonly columnLabel: Codec<string>;
  /** Function and type names: bare unreserved or `type_function` keywords. */
  readonly typeFunctionName: Codec<string>;
}

/** The keywords of `lexicon` that are in none of the `allowed` categories. */
const excludedBesides = (
  lexicon: DuckdbLexicon,
  ...allowed: readonly ReadonlySet<string>[]
): ReadonlySet<string> => {
  const result = new Set<string>();
  for (const set of [lexicon.reserved, lexicon.columnName, lexicon.typeFunction]) {
    for (const word of set) {
      if (!allowed.some((category) => category.has(word))) {
        result.add(word);
      }
    }
  }
  return result;
};

const name = (excluded: ReadonlySet<string>, quoted: ReadonlySet<string>): Codec<string> =>
  Object.freeze(lexeme(located("Identifier", nameToken(excluded, quoted))));

/**
 * Builds the name codecs of a lexicon once. The lexicon is copied first, so later changes to its
 * Sets have no effect. A keyword in several categories is bare wherever one of them allows it.
 * Every class writes the same text: bare iff the name matches `[A-Za-z_][A-Za-z0-9_]*` and is not
 * a `reserved`, `column_name` or `type_function` keyword, `"…"` otherwise.
 */
export const duckdbNames = (lexicon: DuckdbLexicon): DuckdbNames => {
  const copy = copyLexicon(lexicon);
  const quoted = quotedOnEncode(copy);
  return Object.freeze({
    columnId: name(excludedBesides(copy, copy.unreserved, copy.columnName), quoted),
    columnLabel: name(new Set(), quoted),
    typeFunctionName: name(excludedBesides(copy, copy.unreserved, copy.typeFunction), quoted),
  });
};

const defaultNames = duckdbNames(duckdbLexicon);

/** An object or column name under DuckDB 2.0.1's keywords. */
export const identifier: Codec<string> = defaultNames.columnId;

/** A label, such as a name after `.`, under DuckDB 2.0.1's keywords. */
export const label: Codec<string> = defaultNames.columnLabel;

/** A function or type name under DuckDB 2.0.1's keywords. */
export const functionName: Codec<string> = defaultNames.typeFunctionName;
