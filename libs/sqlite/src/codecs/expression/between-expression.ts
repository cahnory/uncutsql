import { Effect } from "effect";

import { commit, read } from "@uncutsql/codec";

import { keywordChoice } from "../../operators/keyword-choice.ts";
import { keyword } from "../../operators/keyword.ts";
import type { InfixMember } from "./members.ts";
import { binaryPrecedence } from "./operators.ts";
import type { BetweenExpression, ExpressionAt } from "./types.ts";

export const betweenPrecedence = 40;
export const betweenOperator = keywordChoice(["NOT BETWEEN", "BETWEEN"]);
const committedAnd = commit(keyword("AND"));

export const betweenExpression = <Self>(
  at: ExpressionAt<Self>,
): InfixMember<Self, BetweenExpression<Self>, BetweenExpression["operator"]> => {
  const operandCodec = at(betweenPrecedence);
  // The lower bound ends at AND, but can itself contain a BETWEEN expression.
  const lowerCodec = at(binaryPrecedence.AND + 1);
  const upperCodec = at(betweenPrecedence + 1);
  const committedLower = commit(lowerCodec);
  const committedUpper = commit(upperCodec);
  return {
    binding: () => betweenPrecedence,
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const operator = yield* betweenOperator.encode(value.operator);
        const operand = yield* operandCodec.encode(value.operand);
        const lower = yield* lowerCodec.encode(value.lower);
        const upper = yield* upperCodec.encode(value.upper);
        return `${operand} ${operator} ${lower} AND ${upper}`;
      }),
    operator: betweenOperator,
    precedence: betweenPrecedence,
    read: (start, operand, operator) =>
      Effect.gen(function* () {
        const lower = yield* committedLower.decode(operator.next);
        const delimiter = yield* committedAnd.decode(lower.next);
        const upper = yield* committedUpper.decode(delimiter.next);
        const value: BetweenExpression<Self> = {
          _tag: "BetweenExpression",
          lower: lower.value,
          operand: operand.value,
          operator: operator.value,
          upper: upper.value,
        };
        return read(value, upper.next, [
          {
            children: [
              ...operand.nodes,
              ...operator.nodes,
              ...lower.nodes,
              ...delimiter.nodes,
              ...upper.nodes,
            ],
            end: upper.next.offset,
            kind: "BetweenExpression",
            start: start.offset,
          },
        ]);
      }),
  };
};
