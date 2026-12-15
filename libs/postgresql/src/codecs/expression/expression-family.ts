import { Effect } from "effect";

import {
  continuationScans,
  EncodeError,
  firstContinuation,
  firstPrimary,
  lazy,
  make,
  memoizeByPrecedence,
  parseError,
} from "@uncutsql/codec";
import type { Codec, Cursor, ParseError, PrimaryForm, Read } from "@uncutsql/codec";

import { trivia } from "../../lexer/trivia.ts";
import type {
  ExpressionContext,
  ExpressionForm,
  ExpressionMember,
  ExpressionMembers,
  InfixContinuation,
  TaggedExpressionMembers,
} from "./members.ts";
import { nonAssociative } from "./precedence.ts";
import type { ExpressionNode } from "./types.ts";

export interface ExpressionRules<Self extends ExpressionNode> {
  /**
   * The whole expression that members read in nested positions. The assembly passes a `lazy`
   * reference to this family's own `expression`, tied once.
   */
  readonly expression: Codec<Self>;
  /**
   * Builds the member record. It runs twice per factory call: once for the full expression and
   * once for the restricted `b_expr`, each time with the `at` of that mode.
   */
  readonly members: (context: ExpressionContext<Self>) => ExpressionMembers<Self>;
}

export interface ExpressionFamily<Self extends ExpressionNode> {
  /** The full expression (`a_expr`) at a minimum precedence. */
  readonly at: (minimum: number) => Codec<Self>;
  /**
   * The restricted expression (`b_expr`) that column `DEFAULT` reads. It reads only the members
   * marked `bExpr`, and its encoder parenthesizes any node whose member is not.
   */
  readonly defaultExpression: Codec<Self>;
  /** The full expression. */
  readonly expression: Codec<Self>;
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
 * Builds the expression of one mode by precedence climbing over a member record. `full` is the
 * full mode's `at`, which the restricted mode writes non-`b_expr` nodes with.
 */
const climb = <Self extends ExpressionNode>(
  rules: ExpressionRules<Self>,
  full: ((minimum: number) => Codec<Self>) | undefined,
  restrictedExpression: () => Codec<Self>,
): ((minimum: number) => Codec<Self>) => {
  const restricted = full !== undefined;

  const readPrimary = (cursor: Cursor): Effect.Effect<Read<Self>, ParseError> =>
    firstPrimary(primaries, cursor);

  const scans = continuationScans();

  const at = memoizeByPrecedence((minimum) =>
    make<Self>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const start = (yield* trivia.decode(cursor)).next;
          let left = yield* readPrimary(start);
          // The level of the last node built here, when it ends with an operand at a
          // non-associative level: an operator of that level cannot follow it.
          let open: number | undefined;
          while (true) {
            const step = yield* firstContinuation(continuations, left, scans);
            if (step === undefined || step.binding < minimum) {
              return left;
            }
            if (step.binding === open) {
              return yield* Effect.fail(
                parseError(
                  step.operatorStart,
                  "parentheses (the operator is non-associative with the one before it)",
                  true,
                ),
              );
            }
            left = yield* step.read(start);
            open = !step.postfix && nonAssociative.has(step.binding) ? step.binding : undefined;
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
        if (full !== undefined && !member.bExpr) {
          return Effect.map(full(0).encode(value), (sql) => `(${sql})`);
        }
        return Effect.map(member.encode(value), (sql) =>
          levelOf(member, value) < minimum ? `(${sql})` : sql,
        );
      },
    }),
  );

  const all = rules.members({
    at,
    expression: rules.expression,
    restricted: lazy(restrictedExpression),
  });
  // The same record seen two ways: by node tag, and as forms in key order.
  const members: TaggedExpressionMembers<Self> = all;
  const forms: Readonly<Record<string, ExpressionForm<Self>>> = all;
  const primaries: PrimaryForm<Self>[] = [];
  const continuations: InfixContinuation<Self>[] = [];
  for (const form of Object.values(forms)) {
    if (restricted && !form.bExpr) {
      continue;
    }
    if (form.decode !== undefined) {
      primaries.push({
        decode: form.decode,
        ...(form.refuse === undefined ? {} : { refuse: form.refuse }),
      });
    }
    if (form.continuation !== undefined) {
      continuations.push(form.continuation);
    }
  }
  return at;
};

/**
 * Builds an expression by precedence climbing over a member record.
 *
 * A primary form is read by the first member decoder that succeeds, in record order, then
 * extended by the first infix continuation whose operator follows, while its binding is at
 * least the position's precedence. A node is written by the member stored under its `_tag`, and
 * parenthesized when that member's precedence is lower than the position requires.
 *
 * The member record is built twice during this call, for the full and the restricted mode;
 * members request their operand codecs then. Each call owns its memo, so two expressions never
 * share state.
 */
export const expressionFamily = <Self extends ExpressionNode>(
  rules: ExpressionRules<Self>,
): ExpressionFamily<Self> => {
  // The members of both modes read the restricted expression, which exists once both are built.
  let restrictedCodec: Codec<Self> | undefined;
  const restrictedExpression = (): Codec<Self> => restrictedCodec!;
  const full = climb(rules, undefined, restrictedExpression);
  const restricted = climb(rules, full, restrictedExpression);
  restrictedCodec = restricted(0);
  return { at: full, defaultExpression: restricted(0), expression: full(0) };
};
