import { Effect } from "effect";

import { make, parseError, refusalOf, repeat, taggedUnion, transform } from "@uncutsql/codec";
import type { Codec, Refusal } from "@uncutsql/codec";

import { parenthesized } from "../../operators/parenthesized.ts";
import { punctuation } from "../../operators/punctuation.ts";
import { trivia } from "../../operators/trivia.ts";
import type { Query } from "../query/types.ts";
import type { ExpressionGrammar } from "./expression-rule.ts";
import type { ExpressionDecoder } from "./members.ts";
import type { ExpressionNode, RowValueExpression, SubqueryExpression } from "./types.ts";

/**
 * Reads what an opening parenthesis can start, and writes a grouped expression.
 * Decoding names the nodes it builds, so a caller that knows its expression
 * type can check that they belong to it.
 */
export interface ParenthesizedExpression<Self> {
  readonly decode: ExpressionDecoder<RowValueExpression<Self> | Self | SubqueryExpression<Self>>;
  readonly encode: Codec<Self>["encode"];
  readonly refuse?: Refusal;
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
    // The items skip trivia themselves, so they refuse at the cursor before it.
    ...refusalOf(items),
  };
};

/**
 * A parenthesized expression of `Self`, for rules whose syntax requires the
 * parentheses, such as CHECK and DEFAULT. It reads what the parenthesized form
 * reads, and admits a row value or a subquery only when the grammar has a
 * member for it.
 */
export const groupedExpression = <Self extends ExpressionNode>({
  expression,
  isExpression,
  query,
}: Pick<ExpressionGrammar<Self>, "expression" | "isExpression" | "query">): Codec<Self> => {
  const group = parenthesizedExpression(expression, query);
  return make<Self>({
    decode: (cursor) =>
      Effect.flatMap(group.decode(cursor), (result) => {
        const { value } = result;
        return isExpression(value)
          ? Effect.succeed({ ...result, value })
          : Effect.fail(parseError(cursor, `an expression other than ${value._tag}`, true));
      }),
    encode: group.encode,
  });
};
