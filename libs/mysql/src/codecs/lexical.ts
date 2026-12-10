import { Effect } from "effect";

import {
  EncodeError,
  fromTriviaStep,
  located,
  make,
  ParseError,
  parseError,
  prefixed,
  read,
  repeat,
  transform,
  tuple,
} from "@uncutsql/codec";
import type { Codec, Cursor } from "@uncutsql/codec";

import { identifierCharacter } from "../lexer/characters.ts";
import { nameToken, quotedIdentifier } from "../lexer/identifier.ts";
import { copyLexicon, mysqlLexicon } from "../lexer/lexicon.ts";
import type { MysqlLexicon } from "../lexer/lexicon.ts";
import { numericLiteral } from "../lexer/numbers.ts";
import { exactOperator } from "../lexer/operators.ts";
import { stringLiteral, unsupportedTokenStart } from "../lexer/strings.ts";
import { mysqlTrivia, triviaStepOf } from "../lexer/trivia.ts";
import type { MysqlTrivia } from "../lexer/trivia.ts";

/**
 * The token codecs of one trivia record. Every token skips that trivia first, so a grammar built
 * from one record reads its comment rules everywhere. `mysqlTokens` builds one per assembly.
 */
export interface MysqlTokens {
  /**
   * A function name directly followed by `(`. Without IGNORE_SPACE, MySQL reads a built-in name
   * followed by a space as an identifier, so trivia before `(` is a committed error and the
   * encoder writes `name(` with no space.
   */
  readonly callee: <E>(functionName: Codec<string, E>) => Codec<string, E>;
  /** One keyword, matched case-insensitively and written in upper case. */
  readonly keyword: (text: string) => Codec<void>;
  /**
   * Skips leading trivia, then rejects out-of-scope token starts (`"…"`, `@`, `$`, `N'`, `X'`,
   * `B'`, `_charset'`, non-BMP characters and the rejected operators) with a committed error
   * before running `codec`. Spans stay on the token itself.
   */
  readonly lexeme: <A, E>(codec: Codec<A, E>) => Codec<A, E>;
  /** An unsigned number kept as its source text. */
  readonly numberValue: Codec<string>;
  /** Exactly the operator token `text`, by longest match; another in-scope token fails uncommitted. */
  readonly operator: (text: string) => Codec<void>;
  /** A punctuation token: `(`, `)`, `,`, `.` or `;`. Operators are read by `operator`. */
  readonly punctuation: (text: string) => Codec<void>;
  /** A backticked name only, always written in backticks. */
  readonly quotedName: Codec<string>;
  /** A committed error at the next token, after trivia. */
  readonly rejectAt: (cursor: Cursor, expected: string) => Effect.Effect<never, ParseError>;
  /** A `'…'` string literal. */
  readonly stringValue: Codec<string>;
  /** The cursor of the next token, after trivia. */
  readonly tokenStart: (cursor: Cursor) => Effect.Effect<Cursor, ParseError>;
  /** The trivia codec of the record. */
  readonly trivia: Codec<void>;
}

const keywordShape = /^[A-Za-z_][A-Za-z0-9_]*$/;
const punctuationTokens: readonly string[] = ["(", ")", ",", ".", ";"];

/** Builds the token codecs of a trivia record, once. The record is copied first. */
export const mysqlTokens = (triviaRules: MysqlTrivia): MysqlTokens => {
  const triviaStep = triviaStepOf(triviaRules);
  const trivia = fromTriviaStep(triviaStep);

  const lexeme = <A, E>(codec: Codec<A, E>): Codec<A, E> =>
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

  const keyword = (text: string): Codec<void> => {
    if (!keywordShape.test(text)) {
      // oxlint-disable-next-line workspace/no-throw -- grammar construction from code-authored words; a bad word is a bug in our grammar
      throw new TypeError("keyword requires one word");
    }
    const printed = text.toUpperCase();
    return lexeme(
      make<void>({
        decode: (cursor) => {
          const end = cursor.offset + printed.length;
          const matches = cursor.source.slice(cursor.offset, end).toUpperCase() === printed;
          return matches && !identifierCharacter.test(cursor.source[end] ?? "")
            ? Effect.succeed(read(undefined, { ...cursor, offset: end }))
            : Effect.fail(parseError(cursor, printed));
        },
        encode: () => Effect.succeed(printed),
      }),
    );
  };

  const punctuation = (text: string): Codec<void> => {
    if (!punctuationTokens.includes(text)) {
      // oxlint-disable-next-line workspace/no-throw -- grammar construction from code-authored tokens; a bad token is a bug in our grammar
      throw new TypeError(`${JSON.stringify(text)} is not punctuation`);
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

  const operator = (text: string): Codec<void> => lexeme(exactOperator(text));

  const tokenStart = (cursor: Cursor): Effect.Effect<Cursor, ParseError> =>
    Effect.map(trivia.decode(cursor), (result) => result.next);

  const rejectAt = (cursor: Cursor, expected: string): Effect.Effect<never, ParseError> =>
    Effect.flatMap(tokenStart(cursor), (at) => Effect.fail(parseError(at, expected, true)));

  const callee = <E>(functionName: Codec<string, E>): Codec<string, E> =>
    make({
      decode: (cursor) =>
        Effect.flatMap(functionName.decode(cursor), (result) => {
          const { offset, source } = result.next;
          if (source[offset] === "(") {
            return Effect.succeed({ ...result, next: { ...result.next, offset: offset + 1 } });
          }
          const next = trivia.decode(result.next);
          return Effect.flatMap(next, ({ next: after }) =>
            after.offset > offset && source[after.offset] === "("
              ? Effect.fail(
                  parseError({ offset, source }, "( directly after the function name", true),
                )
              : Effect.fail(parseError({ offset, source }, '"("')),
          );
        }),
      encode: (value) => Effect.map(functionName.encode(value), (text) => `${text}(`),
    });

  return Object.freeze({
    callee,
    keyword,
    lexeme,
    numberValue: lexeme(located("Number", numericLiteral)),
    operator,
    punctuation,
    quotedName: lexeme(located("Identifier", quotedIdentifier)),
    rejectAt,
    stringValue: lexeme(located("String", stringLiteral)),
    tokenStart,
    trivia,
  });
};

/** The token codecs of MySQL's comment rules: the default instances below. */
const defaultTokens: MysqlTokens = mysqlTokens(mysqlTrivia);

/** `lexeme` of MySQL's comment rules. */
export const lexeme: <A, E>(codec: Codec<A, E>) => Codec<A, E> = defaultTokens.lexeme;

/** One keyword, matched case-insensitively and written in upper case. */
export const keyword: (text: string) => Codec<void> = defaultTokens.keyword;

/** A punctuation token: `(`, `)`, `,`, `.` or `;`. Operators are read by `operator`. */
export const punctuation: (text: string) => Codec<void> = defaultTokens.punctuation;

/** Exactly the operator token `text`, by longest match; another in-scope token fails uncommitted. */
export const operator: (text: string) => Codec<void> = defaultTokens.operator;

/** A `'…'` string literal. */
export const stringValue: Codec<string> = defaultTokens.stringValue;

/** An unsigned number kept as its source text. */
export const numberValue: Codec<string> = defaultTokens.numberValue;

/** A backticked name only, always written in backticks. */
export const quotedName: Codec<string> = defaultTokens.quotedName;

/** `callee` of MySQL's comment rules. */
export const callee: <E>(functionName: Codec<string, E>) => Codec<string, E> = defaultTokens.callee;

/** The name codecs of one lexicon. */
export interface MysqlNames {
  /** A name outside a qualifier: bare unless reserved, or backticked. */
  readonly identifier: Codec<string>;
  /** A name after `.`: any word, reserved or not, or backticked. */
  readonly memberIdentifier: Codec<string>;
  /** `name(.name)*`, one element per part. Spaces around `.` are read and never written. */
  readonly qualifiedName: Codec<readonly string[]>;
}

/**
 * Builds the name codecs of a lexicon once, over `tokens` (MySQL's by default). The lexicon is
 * copied first, so later changes to its Sets have no effect. Every codec writes a name bare iff
 * it is plain ASCII and no keyword.
 */
export const mysqlNames = (
  lexicon: MysqlLexicon,
  tokens: MysqlTokens = defaultTokens,
): MysqlNames => {
  const { keywords, reserved } = copyLexicon(lexicon);
  const quoted = new Set([...keywords, ...reserved]);
  const name = (excluded: ReadonlySet<string>): Codec<string> =>
    Object.freeze(tokens.lexeme(located("Identifier", nameToken(excluded, quoted))));
  const identifier = name(reserved);
  const memberIdentifier = name(new Set());
  const parts = transform(
    tuple([identifier, repeat(prefixed(tokens.punctuation("."), memberIdentifier))]),
    {
      decode: ([first, rest]): readonly string[] => [first, ...rest],
      encode: (value: readonly string[]) => [value[0]!, value.slice(1)] as const,
    },
  );
  const qualifiedName = Object.freeze(
    make<readonly string[]>({
      decode: parts.decode,
      encode: (value) =>
        Array.isArray(value) && value.length > 0
          ? parts.encode(value)
          : Effect.fail(new EncodeError({ message: "A qualified name has at least one part" })),
    }),
  );
  return Object.freeze({ identifier, memberIdentifier, qualifiedName });
};

const defaultNames = mysqlNames(mysqlLexicon);

/** A name under MySQL 8.4's keywords: bare unless reserved, or backticked. */
export const identifier: Codec<string> = defaultNames.identifier;

/** A `.`-separated name such as `db.t` or `t.c`; reserved words are names after a `.`. */
export const qualifiedName: Codec<readonly string[]> = defaultNames.qualifiedName;
