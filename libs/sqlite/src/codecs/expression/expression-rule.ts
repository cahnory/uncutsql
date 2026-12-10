import { Effect, Result } from "effect";

import {
  continuationScans,
  EncodeError,
  firstContinuation,
  make,
  memoizeByPrecedence,
  mergeErrors,
  optional,
  parseError,
} from "@uncutsql/codec";
import type { Codec, Continuation, Cursor, ParseError, Read } from "@uncutsql/codec";

import { trivia } from "../../operators/trivia.ts";
import type { SqliteLexical } from "../lexical.ts";
import type { Query } from "../query/types.ts";
import type {
  Constancy,
  ExpressionContext,
  ExpressionDecoder,
  ExpressionMember,
  ExpressionMembers,
  InfixContinuation,
  InfixExpressionMembers,
  TaggedExpressionMembers,
} from "./members.ts";
import type { ExpressionAt, ExpressionNode } from "./types.ts";

export interface ExpressionRules<Self extends ExpressionNode> {
  /**
   * The lexical record that the members read their names from. A grammar
   * passes the record of its lexicon; SQLite's is `grammar.lexical`.
   */
  readonly lexical: SqliteLexical;
  /**
   * Builds the member record: the primary forms and the infix forms. It runs once
   * per factory call and receives the expression at each precedence.
   */
  readonly members: (context: ExpressionContext<Self>) => ExpressionMembers<Self>;
  /** The query used by subqueries, EXISTS and IN. */
  readonly query: Codec<Query<Self>>;
}

/**
 * True when `members` holds a member for the node. The narrowed type relates
 * the node to its own tag, which is what indexing the record by that tag needs.
 */
const hasMember = <Self extends ExpressionNode>(
  members: TaggedExpressionMembers<Self>,
  value: Self,
): value is Self & { readonly _tag: Self["_tag"] } => Object.hasOwn(members, value._tag);

/** An expression codec, with what rules above it read from its member record. */
export interface ExpressionFamily<Self extends ExpressionNode> {
  /** Classifies a node by the member of its kind. A node without a member is not a constant. */
  readonly constancy: (value: Self) => Constancy;
  readonly expression: Codec<Self>;
  /**
   * True when the record has a member for the node's kind. A rule that reads
   * SQLite nodes itself, such as the parenthesized form or a literal in
   * DEFAULT, uses it to admit them into `Self`, and rejects the nodes of a kind
   * that the grammar removed.
   */
  readonly isExpression: (node: ExpressionNode) => node is Self;
}

/**
 * An assembled expression and what rules above it are built from: its family,
 * and the query that its subqueries read.
 */
export interface ExpressionGrammar<Self extends ExpressionNode> extends ExpressionFamily<Self> {
  readonly query: Codec<Query<Self>>;
}

/** One application of an infix continuation, found after a left operand. */
interface InfixStep<Self> {
  /** The precedence that decides whether the step applies at a position. */
  readonly binding: number;
  /** Reads the rest of the node; `start` is where the left operand began. */
  readonly read: (start: Cursor) => Effect.Effect<Read<Self>, ParseError>;
}

/** The continuation of an infix member: its operator, when present, gives the step. */
const continuationOf = <Self, Operator>(
  member: InfixContinuation<Self, Operator>,
): Continuation<Read<Self>, InfixStep<Self>> => {
  const operator = optional(member.operator);
  return {
    match: (left) =>
      Effect.map(operator.decode(left.next), (found) => {
        const { value } = found;
        return value === undefined
          ? undefined
          : {
              binding: member.binding(value),
              read: (start: Cursor) => member.read(start, left, { ...found, value }),
            };
      }),
  };
};

/**
 * Builds an expression codec by precedence climbing over a member record, with
 * the classifiers that the record's data defines.
 *
 * A primary form is read by the first member decoder that succeeds, in record
 * order, then extended by the infix continuations. A node is written by the
 * member stored under its `_tag`, and parenthesized when that member's
 * precedence is lower than the position requires.
 *
 * Every codec is built during this call: the members once, and one codec per
 * precedence on first use. Decoding and encoding only look them up. Each call
 * owns its codecs, so two expressions never share state.
 */
export const expressionFamily = <Self extends ExpressionNode>(
  rules: ExpressionRules<Self>,
): ExpressionFamily<Self> => {
  const readPrimary = (cursor: Cursor): Effect.Effect<Read<Self>, ParseError> =>
    Effect.gen(function* () {
      let best = parseError(cursor, "expression");
      for (const decode of primaries) {
        const result = yield* Effect.result(decode(cursor));
        if (Result.isSuccess(result)) {
          return result.success;
        }
        if (result.failure.committed) {
          return yield* Effect.fail(result.failure);
        }
        best = mergeErrors(best, result.failure);
      }
      return yield* Effect.fail(best);
    });

  const at: ExpressionAt<Self> = memoizeByPrecedence((minimumPrecedence) =>
    make<Self>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const start = (yield* trivia.decode(cursor)).next;
          let left = yield* readPrimary(start);
          while (true) {
            const step = yield* firstContinuation(continuations, left, scans);
            if (step === undefined || step.binding < minimumPrecedence) {
              return left;
            }
            left = yield* step.read(start);
          }
        }),
      encode: (value) => {
        if (!hasMember(members, value)) {
          return Effect.fail(
            new EncodeError({ message: `Unknown expression tag: ${String(value._tag)}` }),
          );
        }
        const member = members[value._tag];
        return Effect.map(member.encode(value), (sql) => {
          const precedence =
            typeof member.precedence === "number" ? member.precedence : member.precedence(value);
          return precedence < minimumPrecedence ? `(${sql})` : sql;
        });
      },
    }),
  );

  const constancy = (value: Self): Constancy => {
    if (!hasMember(members, value)) {
      return false;
    }
    const { constant } = members[value._tag];
    return typeof constant === "function" ? constant(value) : constant;
  };
  const isExpression = (node: ExpressionNode): node is Self => Object.hasOwn(members, node._tag);

  const all = rules.members({
    at,
    constancy,
    lexical: rules.lexical,
    query: rules.query,
  });
  // The same record seen two ways: by node tag, and by infix continuation.
  const members: TaggedExpressionMembers<Self> = all;
  const infix: InfixExpressionMembers<Self> = all;
  const forms: Readonly<Record<string, Pick<ExpressionMember<never, Self>, "decode">>> = members;
  const primaries: ExpressionDecoder<Self>[] = [];
  for (const { decode } of Object.values(forms)) {
    if (decode !== undefined) {
      primaries.push(decode);
    }
  }
  // Tried in this order after every operand.
  const continuations: readonly Continuation<Read<Self>, InfixStep<Self>>[] = [
    continuationOf(infix.CollateExpression),
    continuationOf(infix.NullTestExpression),
    continuationOf(infix.BetweenExpression),
    continuationOf(infix.InExpression),
    continuationOf(infix.PatternExpression),
    continuationOf(infix.BinaryExpression),
  ];
  const scans = continuationScans();
  return { constancy, expression: at(0), isExpression };
};

/** The expression codec of {@link expressionFamily}. */
export const expressionRule = <Self extends ExpressionNode>(
  rules: ExpressionRules<Self>,
): Codec<Self> => expressionFamily(rules).expression;
