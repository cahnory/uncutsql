import { Effect } from "effect";

import { attempt, exactToken, keywordToken, lexemeOf, located, read } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError, Read, SourceNode } from "@uncutsql/codec";
import { uppercaseAscii } from "@uncutsql/core/utils";

import { identifierPart } from "../lexer/characters.ts";
import { nameToken } from "../lexer/identifier.ts";
import { copyLexicon, postgresLexicon, quotedOnEncode } from "../lexer/lexicon.ts";
import type { PostgresLexicon } from "../lexer/lexicon.ts";
import { numericConstant } from "../lexer/numbers.ts";
import {
  anyOperatorToken,
  exactOperator,
  isOperatorCharacter,
  operatorToken,
} from "../lexer/operators.ts";
import {
  bitStringConstant,
  functionBodyConstant,
  parameterConstant,
  stringConstant,
} from "../lexer/strings.ts";
import type { FunctionBody } from "../lexer/strings.ts";
import { triviaStep } from "../lexer/trivia.ts";

/** Skips leading trivia, then runs `codec` at the token, so spans stay on the token itself. */
export const lexeme = lexemeOf(triviaStep);

/** One key word, matched case-insensitively and written in upper case. */
export const keyword = (text: string): Codec<void> => {
  if (!/^[A-Za-z_]+$/.test(text)) {
    // oxlint-disable-next-line workspace/no-throw -- grammar construction from code-authored words; a bad word is a bug in our grammar
    throw new TypeError("keyword requires one word");
  }
  return lexeme(keywordToken(uppercaseAscii(text), (char) => identifierPart.test(char ?? "")));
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
  return lexeme(exactToken(text));
};

/** Exactly the operator token `text`; another token fails uncommitted. */
export const operator = (text: string): Codec<void> => lexeme(exactOperator(text));

/** One operator token from `table`; a token outside it is a committed error. */
export const operatorOf = (table: readonly string[]): Codec<string> =>
  lexeme(located("Operator", operatorToken(table)));

/** Any one operator token. */
export const anyOperator: Codec<string> = lexeme(located("Operator", anyOperatorToken));

/**
 * A string constant, `'…'`, `E'…'`, `U&'…'` or `$tag$…$tag$`, with adjacent constants joined,
 * written as a standard string.
 */
export const stringValue: Codec<string> = lexeme(located("String", stringConstant));

/** A bit-string constant, `B'…'` or `X'…'`, as its binary digits, written as `B'…'`. */
export const bitStringValue: Codec<string> = lexeme(located("BitString", bitStringConstant));

/** A positional parameter, `$n`: its number. */
export const parameterValue: Codec<number> = lexeme(located("Parameter", parameterConstant));

/**
 * A function body: `$tag$…$tag$`, `'…'`, `E'…'` or `U&'…'`, kept raw with its quoting where it has
 * one.
 */
export const functionBodyValue: Codec<FunctionBody> = lexeme(
  located("String", functionBodyConstant),
);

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

/**
 * `a.b.*` with at most `limit` names before the star (`[[database.]schema.]table.*`), read
 * without committing: the names and their tokens, or `undefined` when the text is not that. The
 * first name is a `ColId`, the others labels.
 */
export const decodeQualifiedStar = (
  names: PostgresNames,
  cursor: Cursor,
  limit: number,
): Effect.Effect<Read<readonly string[]> | undefined, ParseError> =>
  Effect.gen(function* () {
    const parts: string[] = [];
    const tokens: SourceNode[] = [];
    let next = cursor;
    while (parts.length < limit) {
      const part = yield* attempt(parts.length === 0 ? names.columnId : names.columnLabel, next);
      const separator = part && (yield* attempt(punctuation("."), part.next));
      if (part === undefined || separator === undefined) {
        return undefined;
      }
      parts.push(part.value);
      tokens.push(...part.nodes);
      const found = yield* attempt(operator("*"), separator.next);
      if (found !== undefined) {
        return read(parts, found.next, tokens);
      }
      next = separator.next;
    }
    return undefined;
  });
