import { located, prefixed, repeat, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keyword } from "../../operators/keyword.ts";
import { parenthesized } from "../../operators/parenthesized.ts";
import { punctuation } from "../../operators/punctuation.ts";
import type { ValuesQuery } from "./types.ts";

export const valuesQuery = <Self>(expression: Codec<Self>): Codec<ValuesQuery<Self>> =>
  located(
    "ValuesQuery",
    transform(
      prefixed(
        keyword("VALUES"),
        repeat(parenthesized(repeat(expression, { min: 1, separator: punctuation(",", ", ") })), {
          min: 1,
          separator: punctuation(",", ", "),
        }),
        " ",
      ),
      {
        decode: (rows): ValuesQuery<Self> => ({ _tag: "ValuesQuery", rows }),
        encode: (value: ValuesQuery<Self>) => value.rows,
      },
    ),
  );
