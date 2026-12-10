import { Effect } from "effect";

import { commit, located, make, read, refusalOf } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { lexeme } from "../../operators/lexeme.ts";
import { unaryOperator, unaryPrecedence } from "./operators.ts";
import type { UnaryOperator } from "./operators.ts";
import type { ExpressionAt, ExpressionNode, UnaryExpression } from "./types.ts";

export const unaryExpression = <Self extends ExpressionNode>(
  at: ExpressionAt<Self>,
): Codec<UnaryExpression<Self>> => {
  const operandOf = (operator: UnaryOperator) => at(unaryPrecedence[operator]);
  const operands: Readonly<Record<UnaryOperator, Codec<Self>>> = {
    "-": operandOf("-"),
    "+": operandOf("+"),
    "~": operandOf("~"),
    NOT: operandOf("NOT"),
  };
  const committedOperands: Readonly<Record<UnaryOperator, Codec<Self>>> = {
    "-": commit(operands["-"]),
    "+": commit(operands["+"]),
    "~": commit(operands["~"]),
    NOT: commit(operands.NOT),
  };
  return lexeme(
    located(
      "UnaryExpression",
      make<UnaryExpression<Self>>({
        ...refusalOf(unaryOperator),
        decode: (cursor) =>
          Effect.gen(function* () {
            const operator = yield* unaryOperator.decode(cursor);
            const operand = yield* committedOperands[operator.value].decode(operator.next);
            return read(
              { _tag: "UnaryExpression", operand: operand.value, operator: operator.value },
              operand.next,
              [...operator.nodes, ...operand.nodes],
            );
          }),
        encode: (value) =>
          Effect.gen(function* () {
            const operator = yield* unaryOperator.encode(value.operator);
            const operand = yield* operands[value.operator].encode(value.operand);
            // In particular, nested negation must not accidentally become a '--' comment.
            const space = operator === "NOT" || value.operand._tag === "UnaryExpression" ? " " : "";
            return `${operator}${space}${operand}`;
          }),
      }),
    ),
  );
};
