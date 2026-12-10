import { Effect, Result } from "effect";

import { memoizeByPrecedence } from "./memo.ts";
import { decodeOrRefuse, EncodeError, make, mergeErrors, parseError } from "./model.ts";
import type { Codec, Cursor, ParseError, Read, Refusal } from "./model.ts";
import { attempt } from "./steps.ts";

/**
 * An expression built by precedence climbing over a member record.
 *
 * Levels are numbers where 0 is a primary form and a higher level binds looser: a dialect's
 * table runs from 1 (tightest operator) to its loosest level (`OR`). A position admits the nodes
 * whose level is at most its maximum.
 */

/** A node of an expression family: every node kind carries its tag. */
export interface ExpressionNode {
  readonly _tag: string;
}

/** The level of a primary form: literals, references, calls, parenthesized expressions. */
const primaryLevel = 0;

/** The decoding half of a codec. */
export type ExpressionDecoder<A> = Codec<A>["decode"];

/**
 * How one node kind is read, written and parenthesized.
 *
 * - `decode` reads a primary form, or is `undefined` when the node comes from an infix
 *   continuation.
 * - `precedence` is the node's level in the dialect's table: the encoder parenthesizes the node
 *   when its level is looser than its position admits.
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
  /** The refusal of `decode` (see `Codec.refuse`), so a position can skip the form unread. */
  readonly refuse?: Refusal;
}

/** The levels of one infix application. */
export interface InfixShape {
  /**
   * The loosest level the left operand may have been built at. A grammar can be stricter than
   * its precedence table (DuckDB refuses chained comparisons, MySQL's `IN` takes a `bit_expr` on
   * its left): a looser left operand is a committed error asking for parentheses, never a
   * different grouping.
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
 * covers scalar subqueries and `IN (SELECT …)`. A dialect without subqueries holds rejections.
 */
export type SubqueryMembers<Self extends ExpressionNode> = Readonly<
  Record<string, ExpressionForm<Self>>
>;

/** What a member record is built from. */
export interface ExpressionContext<Self> {
  /**
   * The expression whose nodes are at most `maximum`, a level of the dialect's table. Call it
   * while building the record, never inside a decoder or an encoder.
   */
  readonly at: (maximum: number) => Codec<Self>;
  /** The whole expression, for nested positions: parentheses, arguments, CASE, CAST. */
  readonly expression: Codec<Self>;
}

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
  /** The expression whose nodes are at most `maximum`, a level of the dialect's table. */
  readonly at: (maximum: number) => Codec<Self>;
  /** The full expression, at the loosest level. */
  readonly expression: Codec<Self>;
}

/** What a dialect's precedence table fixes for every expression it builds. */
export interface ExpressionLevels {
  /** The loosest level (`OR`): the full expression admits it. */
  readonly loosest: number;
  /**
   * What the committed error expects when an operator follows a left operand looser than its
   * `left` allows, e.g. "parentheses (DuckDB does not apply this operator to …)".
   */
  readonly misgrouped: string;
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

/** Something that may continue after a left operand: its step, or `undefined` when absent. */
export interface Continuation<Left, Step> {
  readonly match: (left: Left) => Effect.Effect<Step | undefined, ParseError>;
}

/**
 * What one expression family remembers between scans: which continuation the last scan found
 * first, or `none`, at which position.
 */
export interface ContinuationScans {
  last: { readonly found: number; readonly offset: number; readonly source: string };
}

const none = -1;

/** Fresh scan memory, owned by the family that creates it. */
export const continuationScans = (): ContinuationScans => ({
  last: { found: none, offset: -1, source: "" },
});

/**
 * The first of `continuations` that applies after `left`, in order. A level that returns because
 * the operator is too loose for it hands the same position to the enclosing level, which would
 * try every continuation again. Whether a continuation applies must depend only on the source and
 * the position after `left` (the left node may only go into the node the step builds): the scan
 * result is then a fact about the position, and `scans` reuses it.
 */
export const firstContinuation = <Left extends { readonly next: Cursor }, Step>(
  continuations: readonly Continuation<Left, Step>[],
  left: Left,
  scans: ContinuationScans,
): Effect.Effect<Step | undefined, ParseError> =>
  Effect.gen(function* () {
    const { offset, source } = left.next;
    const { last } = scans;
    const known = last.offset === offset && last.source === source ? last.found : undefined;
    if (known === none) {
      return undefined;
    }
    for (let index = known ?? 0; index < continuations.length; index++) {
      const step = yield* continuations[index]!.match(left);
      if (step !== undefined) {
        scans.last = { found: index, offset, source };
        return step;
      }
    }
    scans.last = { found: none, offset, source };
    return undefined;
  });

/** A primary form: its decoder and, when it has one, its refusal (see `Codec.refuse`). */
export interface PrimaryForm<Self> {
  readonly decode: ExpressionDecoder<Self>;
  readonly refuse?: Refusal;
}

/**
 * The node of the first of `forms` that reads at `cursor`, in order, among those `admits`. A
 * committed failure stops the search. Otherwise the error merges every tried form's error with
 * "expression"; a form that refuses is not decoded, but its error is merged all the same.
 */
export const firstPrimary = <Self, Form extends PrimaryForm<Self>>(
  forms: readonly Form[],
  cursor: Cursor,
  admits: (form: Form) => boolean = () => true,
): Effect.Effect<Read<Self>, ParseError> =>
  Effect.gen(function* () {
    let best = parseError(cursor, "expression");
    for (const form of forms) {
      if (!admits(form)) {
        continue;
      }
      const result = yield* decodeOrRefuse(form, cursor);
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

/** A primary form and the tightest position it may start in. */
interface Primary<Self> extends PrimaryForm<Self> {
  readonly admitted: number;
}

/**
 * The expression factory of a dialect whose table is `levels`.
 *
 * A primary form is read by the first member decoder that succeeds, in record order, among those
 * the position admits; it is then extended by the first infix continuation whose operator
 * follows, while the operator's level is at most the position's maximum. An operator whose `left`
 * is tighter than the node built so far is a committed error. A node is written by the member
 * stored under its `_tag`, and parenthesized when its level is looser than the position admits.
 *
 * The member record is built once per factory call; members request their operand codecs then.
 * Each call owns its memo, so two expressions never share state.
 */
export const precedenceClimbing =
  (levels: ExpressionLevels) =>
  <Self extends ExpressionNode>(rules: ExpressionRules<Self>): ExpressionFamily<Self> => {
    const readPrimary = (cursor: Cursor, maximum: number): Effect.Effect<Read<Self>, ParseError> =>
      firstPrimary(primaries, cursor, (primary) => primary.admitted <= maximum);

    const scans = continuationScans();

    const at = memoizeByPrecedence((maximum) =>
      make<Self>({
        decode: (cursor) =>
          Effect.gen(function* () {
            const start = (yield* rules.trivia.decode(cursor)).next;
            let left = yield* readPrimary(start, maximum);
            // The level the node read so far counts as. A prefix form absorbs every operator its
            // operand admits, so what follows a primary never needs a tighter left operand.
            let built: number = primaryLevel;
            while (true) {
              const step = yield* firstContinuation(continuations, left, scans);
              if (step === undefined || step.level > maximum) {
                return left;
              }
              if (step.left < built) {
                return yield* Effect.fail(parseError(step.operatorStart, levels.misgrouped, true));
              }
              left = yield* step.read(start);
              built = step.result;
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
        primaries.push({
          admitted: form.admitted ?? primaryLevel,
          decode: form.decode,
          ...(form.refuse === undefined ? {} : { refuse: form.refuse }),
        });
      }
      if (form.continuation !== undefined) {
        continuations.push(form.continuation);
      }
    }
    return { at, expression: at(levels.loosest) };
  };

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

/** A continuation that never applies: `operator` after the left operand is a committed error. */
export const rejectedOperator = <Self>(
  tokens: TokenPositions,
  operator: Codec<void>,
  expected: string,
): InfixContinuation<Self> =>
  rejectedInfix(tokens, (cursor) =>
    Effect.map(attempt(operator, cursor), (found) => (found === undefined ? undefined : expected)),
  );
