import { Effect } from "effect";

import { located, make, ParseError, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import { lowercaseAscii, uppercaseAscii } from "@uncutsql/core/utils";

import { identifierPart } from "../lexer/characters.ts";
import { nameToken } from "../lexer/identifier.ts";
import { copyLexicon, postgresLexicon, quotedOnEncode } from "../lexer/lexicon.ts";
import type { PostgresLexicon } from "../lexer/lexicon.ts";
import { numericConstant } from "../lexer/numbers.ts";
import { exactOperator, isOperatorCharacter, operatorToken } from "../lexer/operators.ts";
import { functionBodyConstant, stringConstant, unsupportedTokenStart } from "../lexer/strings.ts";
import type { FunctionBody } from "../lexer/strings.ts";
import { trivia, triviaStep } from "../lexer/trivia.ts";

/**
 * Skips leading trivia, then rejects out-of-scope token starts (`$`, `U&`, `B'`, `X'`) with a
 * committed error before running `codec`. Spans stay on the token itself.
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

/** One key word, matched case-insensitively and written in upper case. */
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
        return matches && !identifierPart.test(cursor.source[end] ?? "")
          ? Effect.succeed(read(undefined, { ...cursor, offset: end }))
          : Effect.fail(parseError(cursor, printed));
      },
      encode: () => Effect.succeed(printed),
    }),
  );
};

/**
 * A punctuation token such as `(`, `,` or the cast `::`. Operator characters are read by
 * `operator`, which follows PostgreSQL's longest-run rule instead of matching a prefix.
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

/** Exactly the operator token `text`; another token fails uncommitted. */
export const operator = (text: string): Codec<void> => lexeme(exactOperator(text));

/** One operator token from `table`; a token outside it is a committed error. */
export const operatorOf = (table: readonly string[]): Codec<string> =>
  lexeme(located("Operator", operatorToken(table)));

/** A string constant, `'…'` or `E'…'`, written as a standard string. */
export const stringValue: Codec<string> = lexeme(located("String", stringConstant));

/**
 * A function body: `$tag$…$tag$`, `'…'` or `E'…'`, kept raw with its quoting. It is the only
 * place a dollar-quoted string is accepted, so it skips trivia itself instead of using `lexeme`.
 */
export const functionBodyValue: Codec<FunctionBody> = make<FunctionBody>({
  decode: (cursor) =>
    Effect.flatMap(trivia.decode(cursor), ({ next }) =>
      located("String", functionBodyConstant).decode(next),
    ),
  encode: functionBodyConstant.encode,
});

/**
 * The string of `COMMENT ON … IS`: `'…'`, `E'…'`, `$$…$$` or `$tag$…$tag$`, decoded to its text
 * and written as a standard string.
 */
export const commentString: Codec<string> = make<string>({
  decode: (cursor) =>
    Effect.flatMap(trivia.decode(cursor), ({ next }) => {
      if (next.source[next.offset] !== "$") {
        return stringValue.decode(next);
      }
      return Effect.flatMap(functionBodyValue.decode(next), (found) =>
        found.value.text.includes("\0")
          ? Effect.fail(parseError(next, "text without NUL", true))
          : Effect.succeed(read(found.value.text, found.next, found.nodes)),
      );
    }),
  encode: (value) => stringValue.encode(value),
});

/** An unsigned numeric constant kept as its source text. */
export const numberValue: Codec<string> = lexeme(located("Number", numericConstant));

/** The name codecs of one lexicon, one per PostgreSQL grammar class. */
export interface PostgresNames {
  /** `ColId`: object and column names. Bare unreserved or column-name keywords. */
  readonly columnId: Codec<string>;
  /** `ColLabel`: labels after AS. Any keyword bare. */
  readonly columnLabel: Codec<string>;
  /** `type_function_name`: function names. Bare unreserved or type/function-name keywords. */
  readonly typeFunctionName: Codec<string>;
}

const union = (...sets: readonly ReadonlySet<string>[]): ReadonlySet<string> => {
  const result = new Set<string>();
  for (const set of sets) {
    for (const word of set) {
      result.add(word);
    }
  }
  return result;
};

const name = (excluded: ReadonlySet<string>, quoted: ReadonlySet<string>): Codec<string> =>
  Object.freeze(lexeme(located("Identifier", nameToken(excluded, quoted))));

/**
 * Builds the name codecs of a lexicon once. The lexicon is copied first, so later changes to
 * its Sets have no effect. Every class writes the same text: bare iff the name is lower-case
 * safe and not a reserved, column-name or type/function-name keyword.
 */
export const postgresNames = (lexicon: PostgresLexicon): PostgresNames => {
  const { columnName, reserved, typeFunctionName } = copyLexicon(lexicon);
  const quoted = quotedOnEncode({ columnName, reserved, typeFunctionName, unreserved: new Set() });
  return Object.freeze({
    columnId: name(union(reserved, typeFunctionName), quoted),
    columnLabel: name(new Set(), quoted),
    typeFunctionName: name(union(reserved, columnName), quoted),
  });
};

const defaultNames = postgresNames(postgresLexicon);

/** An object or column name (`ColId`) under PostgreSQL 18's key words. */
export const identifier: Codec<string> = defaultNames.columnId;
