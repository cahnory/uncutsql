import { Effect } from "effect";

import { attempt, EncodeError, encodeError, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError, Read } from "@uncutsql/codec";

import { identifierCharacter } from "../lexer/characters.ts";
import { mysqlTrivia } from "../lexer/trivia.ts";
import {
  finish,
  need,
  nonEmpty,
  peek,
  reader,
  sequence,
  take,
  wrapNodes,
} from "./create-table/clauses.ts";
import type { Reader, RejectedForm, TableName } from "./create-table/clauses.ts";
import { mysqlTokens } from "./lexical.ts";
import type { MysqlNames, MysqlTokens } from "./lexical.ts";

/**
 * The tokens of one assembly with the token-built clauses that every statement shares. The
 * assembly builds it once from its trivia and passes it to every codec factory, so a derived
 * trivia reaches every token the grammar reads.
 */
export interface MysqlSyntax extends MysqlTokens {
  /** A charset or collation name: a word, a backticked name or a string, lower-cased. */
  readonly charsetName: (cursor: Cursor) => Effect.Effect<Read<string>, ParseError>;
  readonly closeParen: Codec<void>;
  readonly comma: Codec<void>;
  /** Reads `[database.]name`; a third part is a committed error. */
  readonly decodeTableName: (
    names: MysqlNames,
    state: Reader,
  ) => Effect.Effect<TableName, ParseError>;
  readonly dot: Codec<void>;
  readonly equals: Codec<void>;
  /** An unsigned integer. Other numbers are committed errors. */
  readonly integer: Codec<number>;
  /** `( name [, …] )`, at least one; `kind` wraps the list's nodes in one node of that kind. */
  readonly nameList: (names: MysqlNames, kind?: string) => Codec<readonly string[]>;
  /**
   * `now`: `CURRENT_TIMESTAMP`, `LOCALTIME` or `LOCALTIMESTAMP`, optionally with `([fsp])`, or
   * `NOW([fsp])`, as the precision 0 to 6. The four spellings and an empty or absent precision
   * are the same server state, so the value is the precision alone; it is written as
   * `CURRENT_TIMESTAMP[(fsp)]`.
   */
  readonly now: Codec<number>;
  readonly openParen: Codec<void>;
  /** A charset, collation or engine name: a word, a backticked name or a string, lower-cased. */
  readonly optionName: Codec<string>;
  /** Keywords read in sequence; a partial match fails uncommitted and reads nothing. */
  readonly phrase: (text: string) => Codec<void>;
  /** A committed rejection when one of `forms` starts at the reader. */
  readonly rejectForms: (
    state: Reader,
    forms: readonly RejectedForm[],
  ) => Effect.Effect<void, ParseError>;
  /** Any unquoted word, folded to lower case. */
  readonly word: Codec<string>;
}

/** Builds the syntax record of one token record. Reading and writing build nothing. */
export const mysqlSyntax = (tokens: MysqlTokens): MysqlSyntax => {
  const {
    keyword,
    lexeme,
    numberValue,
    operator,
    punctuation,
    quotedName,
    rejectAt,
    stringValue,
    tokenStart,
  } = tokens;
  const openParen = punctuation("(");
  const closeParen = punctuation(")");
  const comma = punctuation(",");
  const dot = punctuation(".");

  const word: Codec<string> = lexeme(
    make<string>({
      decode: (cursor) => {
        const { source } = cursor;
        if (!/^[A-Za-z_]$/.test(source[cursor.offset] ?? "")) {
          return Effect.fail(parseError(cursor, "type name"));
        }
        let end = cursor.offset + 1;
        while (identifierCharacter.test(source[end] ?? "")) {
          end++;
        }
        return Effect.succeed(
          read(source.slice(cursor.offset, end).toLowerCase(), { ...cursor, offset: end }),
        );
      },
      encode: (value) => Effect.succeed(value),
    }),
  );

  const integer: Codec<number> = make<number>({
    decode: (cursor) =>
      Effect.flatMap(numberValue.decode(cursor), (result) => {
        const value = Number(result.value);
        return /^\d+$/.test(result.value) && Number.isSafeInteger(value)
          ? Effect.succeed(read(value, result.next, result.nodes))
          : Effect.fail(
              parseError(
                { ...cursor, offset: result.nodes[0]?.start ?? cursor.offset },
                "integer",
                true,
              ),
            );
      }),
    encode: (value) =>
      Number.isSafeInteger(value) && value >= 0
        ? Effect.succeed(String(value))
        : Effect.fail(new EncodeError({ message: `Invalid type parameter: ${String(value)}` })),
  });

  const charsetName = (cursor: Cursor): Effect.Effect<Read<string>, ParseError> =>
    Effect.gen(function* () {
      const bare =
        (yield* attempt(word, cursor)) ??
        (yield* attempt(quotedName, cursor)) ??
        (yield* attempt(stringValue, cursor));
      if (bare === undefined) {
        return yield* rejectAt(cursor, "charset or collation name");
      }
      return bare.value === ""
        ? yield* rejectAt(cursor, "non-empty charset or collation name")
        : read(bare.value.toLowerCase(), bare.next, bare.nodes);
    });

  const optionName: Codec<string> = make<string>({
    decode: charsetName,
    encode: (value) =>
      typeof value === "string" && /^[A-Za-z0-9_]+$/.test(value)
        ? Effect.succeed(value)
        : encodeError(`${String(value)} is not a plain charset or collation name`),
  });

  const phrase = (text: string): Codec<void> => sequence(text, text.split(" ").map(keyword));

  const rejectForms = (
    state: Reader,
    forms: readonly RejectedForm[],
  ): Effect.Effect<void, ParseError> =>
    Effect.gen(function* () {
      for (const [codec, expected] of forms) {
        if (yield* peek(state, codec)) {
          return yield* rejectAt(state.cursor, expected);
        }
      }
    });

  /**
   * Reads `[database.]name`: the identifier, then `memberIdentifier` after the dot, as MySQL's
   * qualified names. Emits one `QualifiedName` node whose children are the one or two `Identifier`
   * nodes, spanning the name tokens exactly (source maps only; the value is unchanged).
   */
  const decodeTableName = (
    names: MysqlNames,
    state: Reader,
  ): Effect.Effect<TableName, ParseError> =>
    Effect.gen(function* () {
      const from = state.nodes.length;
      const start = (yield* tokenStart(state.cursor)).offset;
      const first = yield* need(state, names.identifier);
      if ((yield* take(state, dot)) === undefined) {
        wrapNodes(state, from, "QualifiedName", start);
        return { name: first };
      }
      const second = yield* need(state, names.memberIdentifier);
      if (yield* peek(state, dot)) {
        return yield* rejectAt(state.cursor, "a one- or two-part table name");
      }
      wrapNodes(state, from, "QualifiedName", start);
      return { database: first, name: second };
    });

  const nameList = (names: MysqlNames, kind?: string): Codec<readonly string[]> =>
    make<readonly string[]>({
      decode: (cursor) =>
        Effect.gen(function* () {
          // The wrap starts at the `(` token; without a `kind` the read is exactly as before.
          const start = kind === undefined ? cursor.offset : (yield* tokenStart(cursor)).offset;
          const state = reader((yield* openParen.decode(cursor)).next);
          const from = state.nodes.length;
          const values: string[] = [];
          do {
            values.push(yield* need(state, names.identifier));
          } while ((yield* take(state, comma)) !== undefined);
          yield* need(state, closeParen);
          if (kind !== undefined) {
            wrapNodes(state, from, kind, start);
          }
          return finish(state, values);
        }),
      encode: (values) =>
        Effect.gen(function* () {
          const parts: string[] = [];
          for (const value of yield* nonEmpty(values, "column")) {
            parts.push(yield* names.identifier.encode(value));
          }
          return `(${parts.join(", ")})`;
        }),
    });

  /** `[(fsp)]` after a `now` function, 0 to 6. */
  const nowFunctions: readonly (readonly [Codec<void>, boolean])[] = [
    [keyword("CURRENT_TIMESTAMP"), false],
    [keyword("LOCALTIMESTAMP"), false],
    [keyword("LOCALTIME"), false],
    [keyword("NOW"), true],
  ];

  const now: Codec<number> = make<number>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        let parenthesized = false;
        let found = false;
        for (const [codec, requiresParentheses] of nowFunctions) {
          if ((yield* take(state, codec)) !== undefined) {
            found = true;
            parenthesized = requiresParentheses;
            break;
          }
        }
        if (!found) {
          return yield* Effect.fail(parseError(cursor, "CURRENT_TIMESTAMP"));
        }
        if (parenthesized) {
          yield* need(state, openParen);
        } else if ((yield* take(state, openParen)) === undefined) {
          return finish(state, 0);
        }
        const at = state.cursor;
        const fsp = (yield* take(state, integer))?.value ?? 0;
        if (fsp > 6) {
          return yield* rejectAt(at, "a fractional seconds precision from 0 to 6");
        }
        yield* need(state, closeParen);
        return finish(state, fsp);
      }),
    encode: (fsp) =>
      Number.isInteger(fsp) && fsp >= 0 && fsp <= 6
        ? Effect.succeed(fsp === 0 ? "CURRENT_TIMESTAMP" : `CURRENT_TIMESTAMP(${fsp})`)
        : encodeError(`Invalid fractional seconds precision: ${String(fsp)}`),
  });

  return Object.freeze({
    ...tokens,
    charsetName,
    closeParen,
    comma,
    decodeTableName,
    dot,
    equals: operator("="),
    integer,
    nameList,
    now,
    openParen,
    optionName,
    phrase,
    rejectForms,
    word,
  });
};

/**
 * The syntax of MySQL's comment rules. Only the factories' default arguments use it, for
 * callers outside an assembly; the assembly passes its own.
 */
export const defaultSyntax: MysqlSyntax = mysqlSyntax(mysqlTokens(mysqlTrivia));
