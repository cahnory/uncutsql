import { Effect, Result } from "effect";

import { EncodeError, make, mergeErrors, optional, parseError } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError, Read } from "@uncutsql/codec";

import { trivia } from "../../operators/trivia.ts";
import { defaultSqliteLexical } from "../lexical.ts";
import type { SqliteLexical } from "../lexical.ts";
import type { Query } from "../query/types.ts";
import type {
  Constancy,
  ExpressionContext,
  ExpressionDecoder,
  ExpressionMember,
  ExpressionMembers,
  InfixExpressionMembers,
  TaggedExpressionMembers,
} from "./members.ts";
import { memoizeByPrecedence } from "./operators.ts";
import type { ExpressionAt, ExpressionNode } from "./types.ts";

export interface ExpressionRules<Self extends ExpressionNode> {
  /**
   * The lexical record that the members read their names from. Transitional:
   * defaults to SQLite's record. A grammar passes the record of its lexicon.
   */
  readonly lexical?: SqliteLexical;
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
            const collate = yield* maybeCollate.decode(left.next);
            if (collate.value !== undefined) {
              if (infix.CollateExpression.binding(collate.value) < minimumPrecedence) {
                return left;
              }
              left = yield* infix.CollateExpression.read(start, left, {
                ...collate,
                value: collate.value,
              });
              continue;
            }
            const nullTest = yield* maybeNullTest.decode(left.next);
            if (nullTest.value !== undefined) {
              if (infix.NullTestExpression.binding(nullTest.value) < minimumPrecedence) {
                return left;
              }
              left = yield* infix.NullTestExpression.read(start, left, {
                ...nullTest,
                value: nullTest.value,
              });
              continue;
            }
            const between = yield* maybeBetween.decode(left.next);
            if (between.value !== undefined) {
              if (infix.BetweenExpression.binding(between.value) < minimumPrecedence) {
                return left;
              }
              left = yield* infix.BetweenExpression.read(start, left, {
                ...between,
                value: between.value,
              });
              continue;
            }
            const membership = yield* maybeIn.decode(left.next);
            if (membership.value !== undefined) {
              if (infix.InExpression.binding(membership.value) < minimumPrecedence) {
                return left;
              }
              left = yield* infix.InExpression.read(start, left, {
                ...membership,
                value: membership.value,
              });
              continue;
            }
            const pattern = yield* maybePattern.decode(left.next);
            if (pattern.value !== undefined) {
              if (infix.PatternExpression.binding(pattern.value) < minimumPrecedence) {
                return left;
              }
              left = yield* infix.PatternExpression.read(start, left, {
                ...pattern,
                value: pattern.value,
              });
              continue;
            }
            const operator = yield* maybeBinary.decode(left.next);
            if (
              operator.value === undefined ||
              infix.BinaryExpression.binding(operator.value) < minimumPrecedence
            ) {
              return left;
            }
            left = yield* infix.BinaryExpression.read(start, left, {
              ...operator,
              value: operator.value,
            });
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
    lexical: rules.lexical ?? defaultSqliteLexical,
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
  const maybeCollate = optional(infix.CollateExpression.operator);
  const maybeNullTest = optional(infix.NullTestExpression.operator);
  const maybeBetween = optional(infix.BetweenExpression.operator);
  const maybeIn = optional(infix.InExpression.operator);
  const maybePattern = optional(infix.PatternExpression.operator);
  const maybeBinary = optional(infix.BinaryExpression.operator);
  return { constancy, expression: at(0), isExpression };
};

/** The expression codec of {@link expressionFamily}. */
export const expressionRule = <Self extends ExpressionNode>(
  rules: ExpressionRules<Self>,
): Codec<Self> => expressionFamily(rules).expression;
