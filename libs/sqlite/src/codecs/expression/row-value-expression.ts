import { located, repeat, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { parenthesized } from "../../operators/parenthesized.ts";
import { punctuation } from "../../operators/punctuation.ts";
import type { RowValueExpression } from "./types.ts";

export const rowValueExpression = <Self>(
  expression: Codec<Self>,
): Codec<RowValueExpression<Self>> =>
  located(
    "RowValueExpression",
    transform(parenthesized(repeat(expression, { min: 2, separator: punctuation(",", ", ") })), {
      decode: (values): RowValueExpression<Self> => ({ _tag: "RowValueExpression", values }),
      encode: (value: RowValueExpression<Self>) => value.values,
    }),
  );
