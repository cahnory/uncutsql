import { optional, prefixed, repeat, struct, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keywordChoice } from "../../operators/keyword-choice.ts";
import { keyword } from "../../operators/keyword.ts";
import { parenthesized } from "../../operators/parenthesized.ts";
import { punctuation } from "../../operators/punctuation.ts";
import type { SqliteLexical } from "../lexical.ts";
import type { CommonTableExpression, Query } from "./types.ts";

/** Builds a common table expression, whose names are read from `lexical`. */
export const commonTableExpression = <Self>(
  query: Codec<Query<Self>>,
  { names: { nameIdentifier } }: SqliteLexical,
): Codec<CommonTableExpression<Self>> =>
  transform(
    struct(
      {
        name: nameIdentifier,
        columns: optional(
          parenthesized(repeat(nameIdentifier, { min: 1, separator: punctuation(",", ", ") })),
        ),
        definition: prefixed(
          keyword("AS"),
          struct(
            {
              materialization: optional(keywordChoice(["NOT MATERIALIZED", "MATERIALIZED"])),
              query: parenthesized(query),
            },
            " ",
          ),
          " ",
        ),
      },
      " ",
    ),
    {
      decode: ({ columns, definition, name }): CommonTableExpression<Self> => ({
        name,
        query: definition.query,
        ...(columns === undefined ? {} : { columns }),
        ...(definition.materialization === undefined
          ? {}
          : { materialization: definition.materialization }),
      }),
      encode: (value: CommonTableExpression<Self>) => ({
        columns: value.columns,
        definition: { materialization: value.materialization, query: value.query },
        name: value.name,
      }),
    },
  );
