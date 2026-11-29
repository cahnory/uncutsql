import { prefixed, repeat, taggedUnion, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keyword } from "../../operators/keyword.ts";
import { parenthesized } from "../../operators/parenthesized.ts";
import { punctuation } from "../../operators/punctuation.ts";
import type { SqliteLexical } from "../lexical.ts";
import type { JoinConstraint } from "./types.ts";

/** Builds ON or USING. USING reads its column names from `lexical`. */
export const joinConstraint = <Self>(
  expression: Codec<Self>,
  { names: { nameIdentifier } }: SqliteLexical,
): Codec<JoinConstraint<Self>> =>
  taggedUnion({
    On: transform(prefixed(keyword("ON"), expression, " "), {
      decode: (expression) => ({ _tag: "On" as const, expression }),
      encode: (value) => value.expression,
    }),
    Using: transform(
      prefixed(
        keyword("USING"),
        parenthesized(repeat(nameIdentifier, { min: 1, separator: punctuation(",", ", ") })),
        " ",
      ),
      {
        decode: (columns) => ({ _tag: "Using" as const, columns }),
        encode: (value) => value.columns,
      },
    ),
  });
