import { prefixed, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keyword } from "../../operators/keyword.ts";
import type { ExpressionGrammar } from "../expression/expression-rule.ts";
import { groupedExpression } from "../expression/parenthesized-expression.ts";
import type { Expression, ExpressionNode } from "../expression/types.ts";

export interface CheckColumnConstraint<Self = Expression> {
  readonly _tag: "Check";
  readonly expression: Self;
}

/** `CHECK (expr)`, over the expression of `grammar`. */
export const checkColumnConstraint = <Self extends ExpressionNode>(
  grammar: Pick<ExpressionGrammar<Self>, "expression" | "isExpression" | "query">,
): Codec<CheckColumnConstraint<Self>> =>
  transform(prefixed(keyword("CHECK"), groupedExpression(grammar), " "), {
    decode: (expression): CheckColumnConstraint<Self> => ({ _tag: "Check", expression }),
    encode: (value: CheckColumnConstraint<Self>) => value.expression,
  });
