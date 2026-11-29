import { Effect, Result } from "effect";

import { EncodeError, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError, Read, SourceNode } from "@uncutsql/codec";

import { trivia } from "../../lexer/trivia.ts";
import type { ExpressionNode } from "./types.ts";

/** The decoding half of a codec. */
export type ExpressionDecoder<A> = Codec<A>["decode"];

/**
 * How one node kind is read, written and parenthesized.
 *
 * - `decode` reads a primary form, or is `undefined` when the node comes from an infix
 *   continuation.
 * - `precedence` is the node's level in the table of `precedence.ts`: the encoder
 *   parenthesizes the node when it is lower than its position requires.
 * - `bExpr` says whether the node is a PostgreSQL `b_expr`, which column `DEFAULT` reads. A
 *   restricted read skips the members without it, and its encoder parenthesizes their nodes.
 *
 * Every field is required, so that a member cannot be dispatched without its data.
 */
export interface ExpressionMember<Node, Decoded = Node> {
  readonly bExpr: boolean;
  readonly decode: ExpressionDecoder<Decoded> | undefined;
  readonly encode: (value: Node) => Effect.Effect<string, EncodeError>;
  readonly precedence: ((value: Node) => number) | number;
}

/** One application of an infix continuation, found after a left operand. */
export interface InfixStep<Self> {
  /** The operator's precedence: the step applies only when it is at least the position's. */
  readonly binding: number;
  /** Where the operator starts, after trivia. */
  readonly operatorStart: Cursor;
  /**
   * True when the node ends with a token of its own (`IS NULL`, `IN (…)`, `::type`), so that an
   * operator of the same non-associative level may follow it.
   */
  readonly postfix: boolean;
  /** Reads the rest of the node; `start` is where the left operand began. */
  readonly read: (start: Cursor) => Effect.Effect<Read<Self>, ParseError>;
}

/** Continues an expression after its left operand. `undefined` when its operator is absent. */
export interface InfixContinuation<Self> {
  readonly match: (left: Read<Self>) => Effect.Effect<InfixStep<Self> | undefined, ParseError>;
}

/** An infix member: a member with the continuation that reads its node. */
export interface InfixMember<Node, Self> extends ExpressionMember<Node, Self> {
  readonly continuation: InfixContinuation<Self>;
}

/** A form keyed by something other than a node tag: a rejection, or the parenthesized form. */
export interface ExpressionForm<Self> extends ExpressionMember<never, Self> {
  readonly continuation?: InfixContinuation<Self>;
}

/** One member per node kind of `Self`. Each member decodes into `Self` and encodes its own kind. */
export type TaggedExpressionMembers<Self extends ExpressionNode> = {
  readonly [Tag in Self["_tag"]]: ExpressionMember<Self & { readonly _tag: Tag }, Self>;
};

/**
 * The member record an expression is built from. Every node kind of `Self` needs a member that
 * encodes exactly that kind, and every other key holds a form that decodes into `Self`. Primary
 * forms are tried, and infix continuations matched, in the record's key order.
 */
export type ExpressionMembers<Self extends ExpressionNode> = TaggedExpressionMembers<Self> & {
  readonly [form: string]: ExpressionForm<Self>;
};

/**
 * The forms that read a query: scalar subqueries, `EXISTS` and `ARRAY(…)`. They are tried before
 * every other primary form. The subset has no subquery, so the default record holds rejections;
 * the task that adds subqueries passes members that read a `lazy` query instead.
 */
export type SubqueryMembers<Self extends ExpressionNode> = Readonly<
  Record<string, ExpressionForm<Self>>
>;

/** What a member record is built from. */
export interface ExpressionContext<Self> {
  /**
   * The expression read at a minimum precedence, in the record's mode: a restricted (`b_expr`)
   * record reads its operands restricted too. Call it while building the record, never inside a
   * decoder or an encoder.
   */
  readonly at: (minimum: number) => Codec<Self>;
  /** The whole expression, for nested positions: parentheses, arguments, CASE, CAST, ARRAY. */
  readonly expression: Codec<Self>;
}

/** Writes nothing: the encoder of a form that has no node of its own. */
export const absurd = (value: never): never => value;

export const encodeError = (message: string): Effect.Effect<never, EncodeError> =>
  Effect.fail(new EncodeError({ message }));

/** Runs `codec`; an uncommitted failure gives `undefined`, a committed one propagates. */
export const attempt = <A>(
  codec: Codec<A>,
  cursor: Cursor,
): Effect.Effect<Read<A> | undefined, ParseError> =>
  Effect.flatMap(Effect.result(codec.decode(cursor)), (result) =>
    Result.isSuccess(result)
      ? Effect.succeed(result.success)
      : result.failure.committed
        ? Effect.fail(result.failure)
        : Effect.succeed(undefined),
  );

/** `codec`, which must match: a failure is committed. */
export const expect = <A>(codec: Codec<A>, cursor: Cursor): Effect.Effect<Read<A>, ParseError> =>
  Effect.mapError(codec.decode(cursor), (error) => error.with({ committed: true }));

/** The cursor of the next token, after trivia. */
export const tokenStart = (cursor: Cursor): Effect.Effect<Cursor, ParseError> =>
  Effect.map(trivia.decode(cursor), (result) => result.next);

/** A committed error at the next token. */
export const rejectAt = (cursor: Cursor, expected: string): Effect.Effect<never, ParseError> =>
  Effect.flatMap(tokenStart(cursor), (at) => Effect.fail(parseError(at, expected, true)));

/** A read of `value` with one source node spanning `start` to `next`. */
export const built = <A>(
  kind: string,
  value: A,
  start: Cursor,
  next: Cursor,
  children: readonly SourceNode[],
): Read<A> => read(value, next, [{ children, end: next.offset, kind, start: start.offset }]);

/**
 * Builds an infix continuation from its operator codec. `binding` gives the operator's
 * precedence, and `read` reads the rest of the node after the operator.
 */
export const infix = <Self, Operator>(spec: {
  readonly binding: (operator: Operator) => number;
  readonly operator: Codec<Operator>;
  readonly postfix: boolean;
  readonly read: (
    start: Cursor,
    left: Read<Self>,
    operator: Read<Operator>,
  ) => Effect.Effect<Read<Self>, ParseError>;
}): InfixContinuation<Self> => ({
  match: (left) =>
    Effect.gen(function* () {
      const operator = yield* attempt(spec.operator, left.next);
      if (operator === undefined) {
        return undefined;
      }
      return {
        binding: spec.binding(operator.value),
        operatorStart: yield* tokenStart(left.next),
        postfix: spec.postfix,
        read: (start: Cursor) => spec.read(start, left, operator),
      };
    }),
});

/** A continuation that never applies: it rejects its operator with a committed error. */
export const rejectedInfix = <Self>(
  operator: Codec<void>,
  expected: string,
): InfixContinuation<Self> => ({
  match: (left) =>
    Effect.flatMap(attempt(operator, left.next), (found) =>
      found === undefined ? Effect.succeed(undefined) : rejectAt(left.next, expected),
    ),
});
