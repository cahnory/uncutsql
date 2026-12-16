// What the call-shaped members of PostgreSQL's expression share: the parentheses and commas of an
// argument list, a list of expressions, and the `word (` … `)` frame of a special-syntax call.
import { Effect } from "effect";

import { attempt, built, encodeError, expect, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError, ParseError, Read, SourceNode } from "@uncutsql/codec";

import { keyword, punctuation } from "../lexical.ts";
import type { Expression } from "./types.ts";

export const openParen = punctuation("(");
export const closeParen = punctuation(")");
export const comma = punctuation(",");

const queryStarts = [
  [keyword("SELECT"), "SELECT"],
  [keyword("VALUES"), "VALUES"],
  [keyword("WITH"), "WITH"],
  [keyword("TABLE"), "TABLE"],
] as const;

/** One of `codecs`, tried in order; `undefined` when none matches. */
export const firstOf = (
  codecs: readonly (readonly [Codec<void>, string])[],
  cursor: Cursor,
): Effect.Effect<Read<string> | undefined, ParseError> =>
  Effect.gen(function* () {
    for (const [codec, value] of codecs) {
      const found = yield* attempt(codec, cursor);
      if (found !== undefined) {
        return read(value, found.next, found.nodes);
      }
    }
    return undefined;
  });

/**
 * Whether a query starts at `cursor`: `SELECT`, or `VALUES`, `WITH` and `TABLE`, which the query
 * rejects by name. `((SELECT …))` is a parenthesized scalar subquery, not a query operand.
 */
export const startsQuery = (cursor: Cursor): Effect.Effect<boolean, ParseError> =>
  Effect.map(firstOf(queryStarts, cursor), (found) => found !== undefined);

/** Expressions separated by commas, at least one; every item after a comma is required. */
export const decodeList = (
  item: Codec<Expression>,
  cursor: Cursor,
): Effect.Effect<Read<readonly Expression[]>, ParseError> =>
  Effect.gen(function* () {
    const values: Expression[] = [];
    const nodes: SourceNode[] = [];
    let next = cursor;
    while (true) {
      const value = yield* expect(item, next);
      values.push(value.value);
      nodes.push(...value.nodes);
      next = value.next;
      const separator = yield* attempt(comma, next);
      if (separator === undefined) {
        return read(values, next, nodes);
      }
      next = separator.next;
    }
  });

export const encodeList = (
  item: Codec<Expression>,
  values: unknown,
  minimum: number,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (!Array.isArray(values) || values.length < minimum) {
      return yield* encodeError(`Expected at least ${minimum} expressions`);
    }
    const parts: string[] = [];
    for (const value of values as readonly Expression[]) {
      parts.push(yield* item.encode(value));
    }
    return parts.join(", ");
  });

// The special-syntax functions of `func_expr_common_subexpr`: each reads its key word and `(`,
// and gives way, uncommitted, to the column reference when no `(` follows.
/** The cursor after `word (`, or a failure that lets another form read the word. */
export const opened = (
  codec: Codec<void>,
  cursor: Cursor,
): Effect.Effect<Read<undefined>, ParseError> =>
  Effect.gen(function* () {
    const found = yield* codec.decode(cursor);
    const open = yield* attempt(openParen, found.next);
    return open === undefined
      ? yield* Effect.fail(parseError(cursor, "expression"))
      : read(undefined, open.next);
  });

/** The `)` that ends a special call, with the nodes of its operands. */
export const closed = <A>(
  value: A,
  tag: string,
  cursor: Cursor,
  last: Read<unknown>,
  operands: readonly Read<unknown>[],
): Effect.Effect<Read<A>, ParseError> =>
  Effect.map(expect(closeParen, last.next), (close) =>
    built(
      tag,
      value,
      cursor,
      close.next,
      operands.flatMap((item) => item.nodes),
    ),
  );
