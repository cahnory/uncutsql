import { Effect } from "effect";

import { commit, read, repeat, taggedUnion, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keywordChoice } from "../../operators/keyword-choice.ts";
import { parenthesized } from "../../operators/parenthesized.ts";
import { punctuation } from "../../operators/punctuation.ts";
import type { SqliteLexical } from "../lexical.ts";
import type { Query } from "../query/types.ts";
import { inTableTarget } from "./in-table-target.ts";
import type { InfixForm } from "./members.ts";
import type { ExpressionAt, InExpression, InQueryExpression, InTableExpression } from "./types.ts";

export const inPrecedence = 40;
export const inOperator = keywordChoice(["NOT IN", "IN"]);

/**
 * IN over a value list, a subquery, or a table or table-valued function. The
 * table reference comes from the lexical record.
 */
export const inExpression = <Self>(
  at: ExpressionAt<Self>,
  query: Codec<Query<Self>>,
  lexical: SqliteLexical,
): InfixForm<
  Self,
  InExpression<Self> | InQueryExpression<Self> | InTableExpression<Self>,
  InExpression["operator"]
> => {
  const expression = at(0);
  const operandCodec = at(inPrecedence);
  const list = repeat(expression, { separator: punctuation(",", ", ") });
  const valuesCodec = parenthesized(list);
  const queryCodec = parenthesized(query);
  const tableCodec = inTableTarget(expression, lexical);
  const target = commit(
    taggedUnion({
      Parenthesized: transform(
        parenthesized(
          taggedUnion({
            Query: transform(query, {
              decode: (query) => ({ _tag: "Query" as const, query }),
              encode: (value) => value.query,
            }),
            List: transform(list, {
              decode: (values) => ({ _tag: "List" as const, values }),
              encode: (value) => value.values,
            }),
          }),
        ),
        {
          decode: (target) => ({ _tag: "Parenthesized" as const, target }),
          encode: (value) => value.target,
        },
      ),
      Table: transform(tableCodec, {
        decode: (target) => ({ _tag: "Table" as const, target }),
        encode: (value) => value.target,
      }),
    }),
  );
  return {
    binding: () => inPrecedence,
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const operator = yield* inOperator.encode(value.operator);
        const operand = yield* operandCodec.encode(value.operand);
        const members = yield* value._tag === "InExpression"
          ? valuesCodec.encode(value.values)
          : value._tag === "InQueryExpression"
            ? queryCodec.encode(value.query)
            : tableCodec.encode(value.target);
        return `${operand} ${operator} ${members}`;
      }),
    operator: inOperator,
    precedence: inPrecedence,
    read: (start, operand, operator) =>
      Effect.gen(function* () {
        const members = yield* target.decode(operator.next);
        const common = { operand: operand.value, operator: operator.value };
        const value: InExpression<Self> | InQueryExpression<Self> | InTableExpression<Self> =
          members.value._tag === "Table"
            ? { _tag: "InTableExpression", ...common, target: members.value.target }
            : members.value.target._tag === "Query"
              ? { _tag: "InQueryExpression", ...common, query: members.value.target.query }
              : { _tag: "InExpression", ...common, values: members.value.target.values };
        return read(value, members.next, [
          {
            children: [...operand.nodes, ...operator.nodes, ...members.nodes],
            end: members.next.offset,
            kind: value._tag,
            start: start.offset,
          },
        ]);
      }),
  };
};
