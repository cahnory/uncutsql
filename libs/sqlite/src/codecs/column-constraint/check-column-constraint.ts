import { prefixed, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keyword } from "../../operators/keyword.ts";
import { expression } from "../expression.ts";
import type { Expression } from "../expression.ts";
import { parenthesizedExpression } from "../expression/parenthesized-expression.ts";
import { query } from "../query/query.ts";

export interface CheckColumnConstraint {
  readonly _tag: "Check";
  readonly expression: Expression;
}

const grouped: Codec<Expression> = parenthesizedExpression(expression, query(expression));
export const checkColumnConstraint: Codec<CheckColumnConstraint> = transform(
  prefixed(keyword("CHECK"), grouped, " "),
  {
    decode: (expression): CheckColumnConstraint => ({ _tag: "Check", expression }),
    encode: (value: CheckColumnConstraint) => value.expression,
  },
);
