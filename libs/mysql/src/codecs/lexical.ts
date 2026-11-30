import { Effect } from "effect";

import {
  EncodeError,
  located,
  make,
  parseError,
  prefixed,
  read,
  repeat,
  transform,
  tuple,
} from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { identifierCharacter } from "../lexer/characters.ts";
import { nameToken, quotedIdentifier } from "../lexer/identifier.ts";
import { copyLexicon, mysqlLexicon } from "../lexer/lexicon.ts";
import type { MysqlLexicon } from "../lexer/lexicon.ts";
import { numericLiteral } from "../lexer/numbers.ts";
import { exactOperator } from "../lexer/operators.ts";
import { stringLiteral, unsupportedTokenStart } from "../lexer/strings.ts";
import { trivia } from "../lexer/trivia.ts";

/**
 * Skips leading trivia, then rejects out-of-scope token starts (`"…"`, `@`, `$`, `N'`, `X'`,
 * `B'`, `_charset'`, non-BMP characters and the rejected operators) with a committed error
 * before running `codec`. Spans stay on the token itself.
 */
export const lexeme = <A, E>(codec: Codec<A, E>): Codec<A, E> =>
  make({
    decode: (cursor) =>
      Effect.flatMap(trivia.decode(cursor), ({ next }) => {
        const unsupported = unsupportedTokenStart(next.source, next.offset);
        return unsupported === undefined
          ? codec.decode(next)
          : Effect.fail(parseError(next, unsupported, true));
      }),
    encode: codec.encode,
  });

/** One keyword, matched case-insensitively and written in upper case. */
export const keyword = (text: string): Codec<void> => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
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

/** A punctuation token: `(`, `)`, `,`, `.` or `;`. Operators are read by `operator`. */
export const punctuation = (text: string): Codec<void> => {
  if (!["(", ")", ",", ".", ";"].includes(text)) {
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

/** Exactly the operator token `text`, by longest match; another in-scope token fails uncommitted. */
export const operator = (text: string): Codec<void> => lexeme(exactOperator(text));

/** A `'…'` string literal. */
export const stringValue: Codec<string> = lexeme(located("String", stringLiteral));

/** An unsigned number kept as its source text. */
export const numberValue: Codec<string> = lexeme(located("Number", numericLiteral));

/** The name codecs of one lexicon. */
export interface MysqlNames {
  /** A name outside a qualifier: bare unless reserved, or backticked. */
  readonly identifier: Codec<string>;
  /** A name after `.`: any word, reserved or not, or backticked. */
  readonly memberIdentifier: Codec<string>;
  /** `name(.name)*`, one element per part. Spaces around `.` are read and never written. */
  readonly qualifiedName: Codec<readonly string[]>;
}

const name = (excluded: ReadonlySet<string>, keywords: ReadonlySet<string>): Codec<string> =>
  Object.freeze(lexeme(located("Identifier", nameToken(excluded, keywords))));

/**
 * Builds the name codecs of a lexicon once. The lexicon is copied first, so later changes to its
 * Sets have no effect. Every codec writes a name bare iff it is plain ASCII and no keyword.
 */
export const mysqlNames = (lexicon: MysqlLexicon): MysqlNames => {
  const { keywords, reserved } = copyLexicon(lexicon);
  const quoted = new Set([...keywords, ...reserved]);
  const identifier = name(reserved, quoted);
  const memberIdentifier = name(new Set(), quoted);
  const parts = transform(
    tuple([identifier, repeat(prefixed(punctuation("."), memberIdentifier))]),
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

/** A backticked name only, always written in backticks. */
export const quotedName: Codec<string> = lexeme(located("Identifier", quotedIdentifier));

/** A `.`-separated name such as `db.t` or `t.c`; reserved words are names after a `.`. */
export const qualifiedName: Codec<readonly string[]> = defaultNames.qualifiedName;

/**
 * A function name directly followed by `(`. Without IGNORE_SPACE, MySQL reads a built-in name
 * followed by a space as an identifier, so trivia before `(` is a committed error and the encoder
 * writes `name(` with no space.
 */
export const callee = <E>(functionName: Codec<string, E>): Codec<string, E> =>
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
