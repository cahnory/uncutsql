import { Effect } from "effect";

import { parseError } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError } from "@uncutsql/codec";

import { numberValue, stringValue } from "../lexical.ts";
import { absurd, attempt, rejectedInfix } from "./members.ts";
import type {
  ExpressionContext,
  ExpressionForm,
  ExpressionMembers,
  SubqueryMembers,
  TokenPositions,
} from "./members.ts";
import { duckdbOperatorMembers } from "./operators.ts";
import type { DuckdbOperatorMembers } from "./operators.ts";
import { precedence } from "./precedence.ts";
import { duckdbPrimaryMembers } from "./primaries.ts";
import type { DuckdbPrimaryMembers } from "./primaries.ts";
import { expressionTokens, firstOf, negatable, unsupportedMessages } from "./syntax.ts";
import type { ExpressionLexical, ExpressionTokens } from "./syntax.ts";
import type { Expression } from "./types.ts";

/** The members of DuckDB's expression, under the tag of the node each one writes. */
export type DuckdbExpressionMembers = DuckdbOperatorMembers &
  DuckdbPrimaryMembers & {
    readonly RejectedInfix: ExpressionForm<Expression>;
    readonly RejectedIs: ExpressionForm<Expression>;
    readonly RejectedSyntax: ExpressionForm<Expression>;
  };

/** A primary form that only rejects: a committed error when `found` gives a message. */
const primaryRejection = (
  tokens: TokenPositions,
  found: (cursor: Cursor) => Effect.Effect<string | undefined, ParseError>,
): ExpressionForm<Expression> => ({
  decode: (cursor) =>
    Effect.gen(function* () {
      const message = yield* found(cursor);
      return yield* Effect.fail(
        message === undefined
          ? parseError(cursor, "expression")
          : parseError(yield* tokens.tokenStart(cursor), message, true),
      );
    }),
  encode: absurd,
  precedence: precedence.primary,
});

/** Whether `word` then `follower` start at `cursor`, without reading them. */
const followedBy = <B>(
  word: Codec<void>,
  follower: Codec<B>,
  cursor: Cursor,
): Effect.Effect<boolean, ParseError> =>
  Effect.gen(function* () {
    const found = yield* attempt(word, cursor);
    return found !== undefined && (yield* attempt(follower, found.next)) !== undefined;
  });

/**
 * The default subquery record: `EXISTS (…)` and every query start (`SELECT`, `WITH`, `FROM`,
 * `TABLE`, `VALUES (`, `PIVOT`, `UNPIVOT`) are rejected. Built once per assembly.
 */
export const rejectedSubqueries = (tokens: TokenPositions): SubqueryMembers<Expression> => {
  const { openParen, words } = expressionTokens();
  return {
    Exists: primaryRejection(tokens, (cursor) =>
      Effect.map(followedBy(words.exists, openParen, cursor), (found) =>
        found ? unsupportedMessages.exists : undefined,
      ),
    ),
    // `(SELECT …)` and `IN (SELECT …)` reach this form after their `(`.
    Subquery: primaryRejection(tokens, (cursor) =>
      Effect.gen(function* () {
        const start = yield* firstOf(
          [
            [words.select, "SELECT"],
            [words.with, "WITH"],
            [words.from, "FROM"],
            [words.table, "TABLE"],
            [words.pivot, "PIVOT"],
            [words.unpivot, "UNPIVOT"],
          ],
          cursor,
        );
        return start !== undefined || (yield* followedBy(words.values, openParen, cursor))
          ? unsupportedMessages.subquery
          : undefined;
      }),
    ),
  };
};

/** The primary forms that start an out-of-scope expression. */
const rejectedSyntax = (
  positions: TokenPositions,
  { openBracket, openParen, words }: ExpressionTokens,
): ExpressionForm<Expression> =>
  primaryRejection(positions, (cursor) =>
    Effect.gen(function* () {
      if ((yield* attempt(words.lambda, cursor)) !== undefined) {
        return unsupportedMessages.lambda;
      }
      if (yield* followedBy(words.tryCast, openParen, cursor)) {
        return unsupportedMessages.tryCast;
      }
      if (yield* followedBy(words.columns, openParen, cursor)) {
        return unsupportedMessages.columns;
      }
      if (yield* followedBy(words.row, openParen, cursor)) {
        return unsupportedMessages.row;
      }
      if (yield* followedBy(words.array, openBracket, cursor)) {
        return unsupportedMessages.array;
      }
      if (yield* followedBy(words.array, openParen, cursor)) {
        return unsupportedMessages.subquery;
      }
      const interval = yield* attempt(words.interval, cursor);
      if (interval !== undefined) {
        const operand =
          (yield* attempt(stringValue, interval.next)) ??
          (yield* attempt(numberValue, interval.next)) ??
          (yield* attempt(openParen, interval.next));
        if (operand !== undefined) {
          return unsupportedMessages.interval;
        }
      }
      return undefined;
    }),
  );

/**
 * `IS` followed by neither `[NOT] NULL` nor `[NOT] DISTINCT FROM`, which the members before it
 * read: `IS TRUE` and the other tests are not in the subset.
 */
const rejectedIs = (
  positions: TokenPositions,
  { words }: ExpressionTokens,
): ExpressionForm<Expression> => ({
  continuation: rejectedInfix(positions, (cursor) =>
    Effect.map(attempt(words.is, cursor), (found) =>
      found === undefined ? undefined : "NULL or DISTINCT FROM after IS",
    ),
  ),
  decode: undefined,
  encode: absurd,
  precedence: precedence.primary,
});

/** The infix forms that continue an expression out of scope. */
const rejectedInfixForms = (
  positions: TokenPositions,
  { dot, openParen, words }: ExpressionTokens,
  label: Codec<string>,
): ExpressionForm<Expression> => {
  const similar = negatable(words.not, [[words.similar, "SIMILAR"]]);
  const glob = negatable(words.not, [[words.glob, "GLOB"]]);
  return {
    continuation: rejectedInfix(positions, (cursor) =>
      Effect.gen(function* () {
        // A reference path reads its own dots: one here follows a subscript, call or parentheses.
        const separator = yield* attempt(dot, cursor);
        if (separator !== undefined) {
          const name = yield* attempt(label, separator.next);
          const call = name && (yield* attempt(openParen, name.next));
          return call === undefined
            ? unsupportedMessages.fieldAccess
            : unsupportedMessages.methodCall;
        }
        if ((yield* attempt(words.collate, cursor)) !== undefined) {
          return unsupportedMessages.collate;
        }
        if ((yield* attempt(similar, cursor)) !== undefined) {
          return unsupportedMessages.similar;
        }
        if ((yield* attempt(glob, cursor)) !== undefined) {
          return unsupportedMessages.glob;
        }
        const isWord =
          (yield* attempt(words.isnull, cursor)) ?? (yield* attempt(words.notnull, cursor));
        if (isWord !== undefined) {
          return unsupportedMessages.isNull;
        }
        return undefined;
      }),
    ),
    decode: undefined,
    encode: absurd,
    precedence: precedence.primary,
  };
};

/**
 * Builds DuckDB's expression members over a context (the expression at each level and the whole
 * expression) and the grammar's lexical codecs. `subqueries` are tried first.
 *
 * Every operand codec is requested from `context.at` here, while the record is built.
 */
export const duckdbExpressionMembers = (
  context: ExpressionContext<Expression>,
  lexical: ExpressionLexical,
  subqueries: SubqueryMembers<Expression>,
): ExpressionMembers<Expression> & DuckdbExpressionMembers => {
  const tokens = expressionTokens();
  const primaries = duckdbPrimaryMembers(context, lexical, tokens);
  const operators = duckdbOperatorMembers(context, lexical, tokens);
  // Key order is decoding order. Groups separated by a blank line are ordered; forms within a
  // group exclude one another, so their order does not matter.
  return {
    ...subqueries,

    // Continuations are matched in key order too: these rejections come before every member.
    RejectedInfix: rejectedInfixForms(lexical.tokens, tokens, lexical.names.columnLabel),

    // Before the call and the reference that `try_cast(` or `interval` would start.
    RejectedSyntax: rejectedSyntax(lexical.tokens, tokens),

    BooleanLiteral: primaries.BooleanLiteral,
    NullLiteral: primaries.NullLiteral,
    NumericLiteral: primaries.NumericLiteral,
    StringLiteral: primaries.StringLiteral,

    // Before the call and the reference: `DATE '…'`, `MAP {…}`, `CURRENT_DATE`.
    KeywordFunction: primaries.KeywordFunction,
    MapConstructor: primaries.MapConstructor,
    TypedLiteral: primaries.TypedLiteral,

    CaseExpression: primaries.CaseExpression,
    CastExpression: operators.CastExpression,
    FunctionCall: primaries.FunctionCall,
    ListConstructor: primaries.ListConstructor,
    NotExpression: operators.NotExpression,
    StructConstructor: primaries.StructConstructor,
    UnaryExpression: operators.UnaryExpression,

    ColumnReference: primaries.ColumnReference,
    ParenthesizedExpression: primaries.ParenthesizedExpression,

    // Infix continuations; their operators exclude one another.
    BetweenExpression: operators.BetweenExpression,
    BinaryExpression: operators.BinaryExpression,
    InExpression: operators.InExpression,
    IsDistinctExpression: operators.IsDistinctExpression,
    IsNullExpression: operators.IsNullExpression,
    LikeExpression: operators.LikeExpression,
    LogicalExpression: operators.LogicalExpression,
    SubscriptExpression: operators.SubscriptExpression,

    // After the IS members.
    RejectedIs: rejectedIs(lexical.tokens, tokens),
  };
};
