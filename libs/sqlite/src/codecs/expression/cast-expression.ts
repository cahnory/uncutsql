import { located, prefixed, transform, tuple } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keyword } from "../../operators/keyword.ts";
import { parenthesized } from "../../operators/parenthesized.ts";
import type { SqliteLexical } from "../lexical.ts";
import type { CastExpression } from "./types.ts";

/**
 * CAST is syntax, not an ordinary function call. Preserve the declared type
 * spelling. The type words follow the lexical record.
 */
export const castExpression = <Self>(
  expression: Codec<Self>,
  lexical: SqliteLexical,
): Codec<CastExpression<Self>> =>
  located(
    "CastExpression",
    transform(
      prefixed(
        keyword("CAST"),
        parenthesized(
          tuple([expression, prefixed(keyword("AS"), lexical.typeNames.cast, " ")], " "),
        ),
      ),
      {
        decode: ([operand, typeName]): CastExpression<Self> => ({
          _tag: "CastExpression",
          operand,
          typeName,
        }),
        encode: (value: CastExpression<Self>) => [value.operand, value.typeName] as const,
      },
    ),
  );
