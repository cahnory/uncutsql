import { Effect, Result } from "effect";

import { EncodeError, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError, Read, SourceNode } from "@uncutsql/codec";

import type { ExpressionNode } from "./types.ts";

/** The decoding half of a codec. */
export type ExpressionDecoder<A> = Codec<A>["decode"];

/**
 * How one node kind is read, written and parenthesized.
 *
 * - `decode` reads a primary form, or is `undefined` when the node comes from an infix
 *   continuation.
 * - `precedence` is the node's level in the table of `precedence.ts`: the encoder parenthesizes
 *   the node when its level is looser than its position admits.
 * - `admitted`, for a prefix form, is the tightest position the form may start in: DuckDB reads
 *   `a = NOT b` but not `a || NOT b`. A primary form without it starts anywhere.
 *
 * `decode`, `encode` and `precedence` are required, so that a member cannot be dispatched without
 * its data.
 */
export interface ExpressionMember<Node, Decoded = Node> {
  readonly admitted?: number;
  readonly decode: ExpressionDecoder<Decoded> | undefined;
  readonly encode: (value: Node) => Effect.Effect<string, EncodeError>;
  readonly precedence: ((value: Node) => number) | number;
}

/** The levels of one infix application. */
export interface InfixShape {
  /**
   * The loosest level the left operand may have been built at. DuckDB refuses chained
   * comparisons and chains no level-7 operator but `IN`: a looser left operand is a committed
   * error asking for parentheses, never a different grouping.
   */
  readonly left: number;
  /** The operator's level: the step applies only in a position that admits it. */
  readonly level: number;
  /** The level the built node counts as for the next operator's `left`. */
  readonly result: number;
}

/** One application of an infix continuation, found after a left operand. */
export interface InfixStep<Self> extends InfixShape {
  /** Where the operator starts, after trivia. */
  readonly operatorStart: Cursor;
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
 * The forms that read a query: `EXISTS (…)` and a query start in any primary position, which
 * covers scalar subqueries and `IN (SELECT …)`. They are tried before every other primary form.
 * The subset has no subquery, so the default record holds rejections; the task that adds
 * subqueries passes members that read a `lazy` query instead.
 */
export type SubqueryMembers<Self extends ExpressionNode> = Readonly<
  Record<string, ExpressionForm<Self>>
>;

/** What a member record is built from. */
export interface ExpressionContext<Self> {
  /**
   * The expression whose nodes are at most `maximum` (a level of `precedence.ts`). Call it while
   * building the record, never inside a decoder or an encoder.
   */
  readonly at: (maximum: number) => Codec<Self>;
  /** The whole expression, for nested positions: parentheses, arguments, CASE, CAST. */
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

/** Locates tokens after the assembly's trivia: where operators start and errors point. */
export interface TokenPositions {
  /** A committed error naming `expected` at the next token after `cursor`. */
  readonly rejectAt: (cursor: Cursor, expected: string) => Effect.Effect<never, ParseError>;
  /** The cursor at the next token, after trivia. */
  readonly tokenStart: (cursor: Cursor) => Effect.Effect<Cursor, ParseError>;
}

/** The token positions of an assembly's trivia. */
export const tokenPositions = (trivia: Codec<void>): TokenPositions => {
  const tokenStart = (cursor: Cursor): Effect.Effect<Cursor, ParseError> =>
    Effect.map(trivia.decode(cursor), (result) => result.next);
  return Object.freeze({
    rejectAt: (cursor: Cursor, expected: string) =>
      Effect.flatMap(tokenStart(cursor), (at) => Effect.fail(parseError(at, expected, true))),
    tokenStart,
  });
};

/** A read of `value` with one source node spanning `start` to `next`. */
export const built = <A>(
  kind: string,
  value: A,
  start: Cursor,
  next: Cursor,
  children: readonly SourceNode[],
): Read<A> => read(value, next, [{ children, end: next.offset, kind, start: start.offset }]);

/**
 * Builds an infix continuation from its operator codec. `shape` gives the levels of the step,
 * and `read` reads the rest of the node after the operator. `tokens` locate the operator.
 */
export const infix = <Self, Operator>(
  tokens: TokenPositions,
  spec: {
    readonly operator: Codec<Operator>;
    readonly read: (
      start: Cursor,
      left: Read<Self>,
      operator: Read<Operator>,
    ) => Effect.Effect<Read<Self>, ParseError>;
    readonly shape: (operator: Operator) => InfixShape;
  },
): InfixContinuation<Self> => ({
  match: (left) =>
    Effect.gen(function* () {
      const operator = yield* attempt(spec.operator, left.next);
      if (operator === undefined) {
        return undefined;
      }
      return {
        ...spec.shape(operator.value),
        operatorStart: yield* tokens.tokenStart(left.next),
        read: (start: Cursor) => spec.read(start, left, operator),
      };
    }),
});

/**
 * A continuation that never applies: when `found` gives a message at the token after the left
 * operand, it is a committed error there.
 */
export const rejectedInfix = <Self>(
  tokens: TokenPositions,
  found: (cursor: Cursor) => Effect.Effect<string | undefined, ParseError>,
): InfixContinuation<Self> => ({
  match: (left) =>
    Effect.flatMap(found(left.next), (message) =>
      message === undefined ? Effect.succeed(undefined) : tokens.rejectAt(left.next, message),
    ),
});
