import type { Effect } from "effect";

import type { Codec, Cursor, EncodeError, ParseError, Read } from "@uncutsql/codec";

import type { Query } from "../query/types.ts";
import { primaryPrecedence } from "./operators.ts";
import type { BinaryOperator } from "./operators.ts";
import type {
  BetweenExpression,
  ExpressionAt,
  ExpressionNode,
  InExpression,
  NullTestExpression,
  PatternExpression,
} from "./types.ts";

/** The decoding half of a codec. */
export type ExpressionDecoder<A> = Codec<A>["decode"];

/**
 * One expression form: how a node kind is read, written and parenthesized.
 *
 * `decode` reads a primary form. It is `undefined` when the node comes from
 * another member's decoder or from an infix continuation. `precedence` decides
 * whether the encoded node needs parentheses in its parent.
 */
export interface ExpressionMember<Node, Decoded = Node> {
  readonly decode: ExpressionDecoder<Decoded> | undefined;
  readonly encode: (value: Node) => Effect.Effect<string, EncodeError>;
  readonly precedence: ((value: Node) => number) | number;
}

/**
 * Continues an expression after its left operand. `operator` reads the operator,
 * `binding` gives the precedence that decides whether the continuation applies,
 * and `read` reads the rest.
 */
export interface InfixContinuation<Self, Operator, Decoded = Self> {
  readonly binding: (operator: Operator) => number;
  readonly operator: Codec<Operator>;
  readonly read: (
    start: Cursor,
    left: Read<Self>,
    operator: Read<Operator>,
  ) => Effect.Effect<Read<Decoded>, ParseError>;
}

/** An infix form: the member that encodes its node, plus the continuation that reads it. */
export interface InfixMember<Self, Node, Operator, Decoded = Node>
  extends ExpressionMember<Node, never>, InfixContinuation<Self, Operator, Decoded> {}

/** One member per node kind of `Self`. Each member decodes into `Self` and encodes its own kind. */
export type TaggedExpressionMembers<Self extends ExpressionNode> = {
  readonly [Tag in Self["_tag"]]: ExpressionMember<Self & { readonly _tag: Tag }, Self>;
};

/** The continuations of the precedence-climbing loop, under the tag of the node they build. */
export interface InfixExpressionMembers<Self> {
  readonly BetweenExpression: InfixContinuation<Self, BetweenExpression["operator"]>;
  readonly BinaryExpression: InfixContinuation<Self, BinaryOperator>;
  readonly CollateExpression: InfixContinuation<Self, true>;
  readonly InExpression: InfixContinuation<Self, InExpression["operator"]>;
  readonly NullTestExpression: InfixContinuation<Self, NullTestExpression["operator"]>;
  readonly PatternExpression: InfixContinuation<Self, PatternExpression["operator"]>;
}

/**
 * The member record an expression is built from, checked against `Self`.
 *
 * A record is assignable only if every node kind of `Self` has a member that
 * encodes exactly that kind, and every decoder yields a node of `Self`. This
 * is where the compiler relates a dialect's nodes to its expression type, so
 * the factory needs no cast to widen a decoded node or to pick an encoder.
 * The index signature applies the decoder check to any other key as well.
 *
 * Primary forms are tried in the record's key order.
 */
export type ExpressionMembers<Self extends ExpressionNode> = InfixExpressionMembers<Self> &
  TaggedExpressionMembers<Self> & { readonly [form: string]: ExpressionMember<never, Self> };

/** What a member record is built from: the expression at each precedence, and the query. */
export interface ExpressionContext<Self> {
  readonly at: ExpressionAt<Self>;
  readonly query: Codec<Query<Self>>;
}

/** A primary form read and written by one codec. It never needs parentheses. */
export const primaryMember = <Node>(codec: Codec<Node>): ExpressionMember<Node> => ({
  decode: codec.decode,
  encode: codec.encode,
  precedence: primaryPrecedence,
});
