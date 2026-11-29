import { Effect } from "effect";

import { commit, read, transform } from "@uncutsql/codec";

import { keyword } from "../../operators/keyword.ts";
import type { SqliteLexical } from "../lexical.ts";
import type { InfixForm } from "./members.ts";
import type { CollateExpression, ExpressionAt } from "./types.ts";

// SQLite binds COLLATE below symbolic unary operators and above concatenation.
export const collatePrecedence = 95;
export const collateOperator = keyword("COLLATE");
// The keyword carries no value: decode a marker so that its presence is visible.
const collateMarker = transform(collateOperator, {
  decode: (): true => true,
  encode: (_value: true) => undefined,
});

/** `operand COLLATE name`, where the collation name follows the lexical record. */
export const collateExpression = <Self>(
  at: ExpressionAt<Self>,
  { names: { collationName } }: SqliteLexical,
): InfixForm<Self, CollateExpression<Self>, true> => {
  const operandCodec = at(collatePrecedence);
  const committedCollationName = commit(collationName);
  return {
    binding: () => collatePrecedence,
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const operand = yield* operandCodec.encode(value.operand);
        const collation = yield* collationName.encode(value.collation);
        return `${operand} COLLATE ${collation}`;
      }),
    operator: collateMarker,
    precedence: collatePrecedence,
    read: (start, operand, operator) =>
      Effect.gen(function* () {
        const collation = yield* committedCollationName.decode(operator.next);
        const value: CollateExpression<Self> = {
          _tag: "CollateExpression",
          collation: collation.value,
          operand: operand.value,
        };
        return read(value, collation.next, [
          {
            children: [...operand.nodes, ...operator.nodes, ...collation.nodes],
            end: collation.next.offset,
            kind: "CollateExpression",
            start: start.offset,
          },
        ]);
      }),
  };
};
