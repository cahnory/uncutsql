import { Effect, Result } from "effect";

import { EncodeError, make, memoizeByPrecedence, mergeErrors, parseError } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError, Read } from "@uncutsql/codec";

import type {
  ExpressionContext,
  ExpressionForm,
  ExpressionMember,
  ExpressionMembers,
  InfixContinuation,
  TaggedExpressionMembers,
} from "./members.ts";
import { precedence } from "./precedence.ts";
import type { ExpressionNode } from "./types.ts";

export interface ExpressionRules<Self extends ExpressionNode> {
  /**
   * The whole expression that members read in nested positions. The assembly passes a `lazy`
   * reference to this family's own `expression`, tied once.
   */
  readonly expression: Codec<Self>;
  /** Builds the member record. It runs once per factory call. */
  readonly members: (context: ExpressionContext<Self>) => ExpressionMembers<Self>;
  /** The assembly's trivia, skipped before an expression so that its start is the first token. */
  readonly trivia: Codec<void>;
}

export interface ExpressionFamily<Self extends ExpressionNode> {
  /** The expression whose nodes are at most `maximum`, a level of `precedence.ts`. */
  readonly at: (maximum: number) => Codec<Self>;
  /** The full expression (level 12, `OR`). */
  readonly expression: Codec<Self>;
}

/** A primary decoder and the tightest position it may start in. */
interface Primary<Self> {
  readonly admitted: number;
  readonly decode: Codec<Self>["decode"];
}

/**
 * True when `members` holds a member for the node. The narrowed type relates the node to its
 * own tag, which is what indexing the record by that tag needs.
 */
const hasMember = <Self extends ExpressionNode>(
  members: TaggedExpressionMembers<Self>,
  value: Self,
): value is Self & { readonly _tag: Self["_tag"] } =>
  typeof value === "object" &&
  value !== null &&
  typeof value._tag === "string" &&
  Object.hasOwn(members, value._tag);

const levelOf = <Node>(member: ExpressionMember<Node, unknown>, value: Node): number =>
  typeof member.precedence === "number" ? member.precedence : member.precedence(value);

/**
 * Builds an expression by precedence climbing over a member record, with DuckDB's levels (1
 * tightest, 12 loosest).
 *
 * A primary form is read by the first member decoder that succeeds, in record order, among those
 * the position admits; it is then extended by the first infix continuation whose operator
 * follows, while the operator's level is at most the position's maximum. An operator whose `left`
 * is tighter than the node built so far is a committed error. A node is written by the member
 * stored under its `_tag`, and parenthesized when its level is looser than the position admits.
 *
 * The member record is built once during this call; members request their operand codecs then.
 * Each call owns its memo, so two expressions never share state.
 */
export const expressionFamily = <Self extends ExpressionNode>(
  rules: ExpressionRules<Self>,
): ExpressionFamily<Self> => {
  const readPrimary = (cursor: Cursor, maximum: number): Effect.Effect<Read<Self>, ParseError> =>
    Effect.gen(function* () {
      let best = parseError(cursor, "expression");
      for (const primary of primaries) {
        if (primary.admitted > maximum) {
          continue;
        }
        const result = yield* Effect.result(primary.decode(cursor));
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

  const at = memoizeByPrecedence((maximum) =>
    make<Self>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const start = (yield* rules.trivia.decode(cursor)).next;
          let left = yield* readPrimary(start, maximum);
          // The level the node read so far counts as. A prefix form absorbs every operator its
          // operand admits, so what follows a primary never needs a tighter left operand.
          let built: number = precedence.primary;
          continuing: while (true) {
            for (const continuation of continuations) {
              const step = yield* continuation.match(left);
              if (step === undefined) {
                continue;
              }
              if (step.level > maximum) {
                return left;
              }
              if (step.left < built) {
                return yield* Effect.fail(
                  parseError(
                    step.operatorStart,
                    "parentheses (DuckDB does not apply this operator to the expression before it)",
                    true,
                  ),
                );
              }
              left = yield* step.read(start);
              built = step.result;
              continue continuing;
            }
            return left;
          }
        }),
      encode: (value) => {
        if (!hasMember(members, value)) {
          return Effect.fail(
            new EncodeError({
              message: `Unknown expression tag: ${String((value as { _tag?: unknown } | null)?._tag)}`,
            }),
          );
        }
        const member = members[value._tag];
        return Effect.map(member.encode(value), (sql) =>
          levelOf(member, value) > maximum ? `(${sql})` : sql,
        );
      },
    }),
  );

  const all = rules.members({ at, expression: rules.expression });
  // The same record seen two ways: by node tag, and as forms in key order.
  const members: TaggedExpressionMembers<Self> = all;
  const forms: Readonly<Record<string, ExpressionForm<Self>>> = all;
  const primaries: Primary<Self>[] = [];
  const continuations: InfixContinuation<Self>[] = [];
  for (const form of Object.values(forms)) {
    if (form.decode !== undefined) {
      primaries.push({ admitted: form.admitted ?? precedence.primary, decode: form.decode });
    }
    if (form.continuation !== undefined) {
      continuations.push(form.continuation);
    }
  }
  return { at, expression: at(precedence.or) };
};
