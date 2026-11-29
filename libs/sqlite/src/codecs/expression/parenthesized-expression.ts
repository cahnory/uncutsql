import { Effect } from "effect";

import { repeat, taggedUnion, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { parenthesized } from "../../operators/parenthesized.ts";
import { punctuation } from "../../operators/punctuation.ts";
import { trivia } from "../../operators/trivia.ts";
import type { Query } from "../query/types.ts";
import type { ExpressionDecoder } from "./members.ts";
import type { RowValueExpression, SubqueryExpression } from "./types.ts";

/**
 * Reads what an opening parenthesis can start, and writes a grouped expression.
 * Decoding names the nodes it builds, so a caller that knows its expression
 * type can check that they belong to it.
 */
export interface ParenthesizedExpression<Self> {
  readonly decode: ExpressionDecoder<RowValueExpression<Self> | Self | SubqueryExpression<Self>>;
  readonly encode: Codec<Self>["encode"];
}

/**
 * A query is a subquery, a single item groups an expression, and two or more
 * items form a row value.
 */
export const parenthesizedExpression = <Self>(
  expression: Codec<Self>,
  query: Codec<Query<Self>>,
): ParenthesizedExpression<Self> => {
  const items = parenthesized(
    taggedUnion({
      Query: transform(query, {
        decode: (query) => ({ _tag: "Query" as const, query }),
        encode: (value) => value.query,
      }),
      Items: transform(repeat(expression, { min: 1, separator: punctuation(",", ", ") }), {
        decode: (values) => ({ _tag: "Items" as const, values }),
        encode: (value) => value.values,
      }),
    }),
  );
  const group = (values: readonly Self[]): RowValueExpression<Self> | Self => {
    const [single] = values;
    return values.length === 1 && single !== undefined
      ? single
      : { _tag: "RowValueExpression", values };
  };
  return {
    decode: (source) =>
      Effect.suspend(() =>
        // Skip leading trivia first, so that the node starts on the parenthesis.
        Effect.flatMap(trivia.decode(source), ({ next: cursor }) =>
          Effect.map(items.decode(cursor), (result) => {
            const value: RowValueExpression<Self> | Self | SubqueryExpression<Self> =
              result.value._tag === "Query"
                ? { _tag: "SubqueryExpression", query: result.value.query }
                : group(result.value.values);
            const kind =
              result.value._tag === "Query"
                ? "SubqueryExpression"
                : result.value.values.length === 1
                  ? "ParenthesizedExpression"
                  : "RowValueExpression";
            return {
              ...result,
              nodes: [
                {
                  children: result.nodes,
                  end: result.next.offset,
                  kind,
                  start: cursor.offset,
                },
              ],
              value,
            };
          }),
        ),
      ),
    encode: parenthesized(expression).encode,
  };
};
