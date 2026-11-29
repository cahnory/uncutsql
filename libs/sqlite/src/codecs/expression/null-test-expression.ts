import { Effect } from "effect";

import { read, transform } from "@uncutsql/codec";

import { keywordChoice } from "../../operators/keyword-choice.ts";
import type { InfixMember } from "./members.ts";
import type { ExpressionAt, NullTestExpression } from "./types.ts";

export const nullTestPrecedence = 40;
export const nullTestOperator = transform(keywordChoice(["ISNULL", "NOTNULL", "NOT NULL"]), {
  decode: (value): NullTestExpression["operator"] => (value === "NOT NULL" ? "NOTNULL" : value),
  encode: (value: NullTestExpression["operator"]) => value,
});

export const nullTestExpression = <Self>(
  at: ExpressionAt<Self>,
): InfixMember<Self, NullTestExpression<Self>, NullTestExpression["operator"]> => {
  const operandCodec = at(nullTestPrecedence);
  return {
    binding: () => nullTestPrecedence,
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const operator = yield* nullTestOperator.encode(value.operator);
        const operand = yield* operandCodec.encode(value.operand);
        return `${operand} ${operator}`;
      }),
    operator: nullTestOperator,
    precedence: nullTestPrecedence,
    read: (start, operand, operator) => {
      const value: NullTestExpression<Self> = {
        _tag: "NullTestExpression",
        operand: operand.value,
        operator: operator.value,
      };
      return Effect.succeed(
        read(value, operator.next, [
          {
            children: [...operand.nodes, ...operator.nodes],
            end: operator.next.offset,
            kind: "NullTestExpression",
            start: start.offset,
          },
        ]),
      );
    },
  };
};
