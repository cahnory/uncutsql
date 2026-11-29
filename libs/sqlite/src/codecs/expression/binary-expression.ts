import { Effect } from "effect";

import { commit, read } from "@uncutsql/codec";

import type { InfixMember } from "./members.ts";
import { binaryOperator, binaryPrecedence, memoizeByPrecedence } from "./operators.ts";
import type { BinaryOperator } from "./operators.ts";
import type { BinaryExpression, ExpressionAt } from "./types.ts";

/** Left-associative continuation used by the precedence-climbing grammar. */
export const binaryExpression = <Self>(
  at: ExpressionAt<Self>,
): InfixMember<Self, BinaryExpression<Self>, BinaryOperator> => {
  const committedRight = memoizeByPrecedence((precedence) => commit(at(precedence + 1)));
  // Build every operand codec now, so decoding and encoding only look them up.
  for (const precedence of Object.values(binaryPrecedence)) {
    at(precedence);
    committedRight(precedence);
  }
  return {
    binding: (operator) => binaryPrecedence[operator],
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const operator = yield* binaryOperator.encode(value.operator);
        const precedence = binaryPrecedence[value.operator];
        const left = yield* at(precedence).encode(value.left);
        // Always preserve right-nested equal-precedence trees, even for '+' or '*':
        // reassociation may change SQLite types, overflow behavior or floating-point results.
        const right = yield* at(precedence + 1).encode(value.right);
        return `${left} ${operator} ${right}`;
      }),
    operator: binaryOperator,
    precedence: (value) => binaryPrecedence[value.operator],
    read: (start, left, operator) =>
      Effect.gen(function* () {
        const right = yield* committedRight(binaryPrecedence[operator.value]).decode(operator.next);
        const value: BinaryExpression<Self> = {
          _tag: "BinaryExpression",
          left: left.value,
          operator: operator.value,
          right: right.value,
        };
        return read(value, right.next, [
          {
            children: [...left.nodes, ...operator.nodes, ...right.nodes],
            end: right.next.offset,
            kind: "BinaryExpression",
            start: start.offset,
          },
        ]);
      }),
  };
};
