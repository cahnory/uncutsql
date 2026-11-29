import { optional, prefixed, repeat, struct, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keyword } from "../../operators/keyword.ts";
import { punctuation } from "../../operators/punctuation.ts";
import type { SqliteLexical } from "../lexical.ts";
import { commonTableExpression } from "./common-table-expression.ts";
import type { Query, WithClause } from "./types.ts";

export const withClause = <Self>(
  query: Codec<Query<Self>>,
  lexical: SqliteLexical,
): Codec<WithClause<Self>> =>
  transform(
    prefixed(
      keyword("WITH"),
      struct(
        {
          recursive: optional(
            transform(keyword("RECURSIVE"), {
              decode: () => true as const,
              encode: (_value: true) => undefined,
            }),
          ),
          expressions: repeat(commonTableExpression(query, lexical), {
            min: 1,
            separator: punctuation(",", ", "),
          }),
        },
        " ",
      ),
      " ",
    ),
    {
      decode: ({ expressions, recursive }): WithClause<Self> => ({
        expressions,
        recursive: recursive ?? false,
      }),
      encode: (value: WithClause<Self>) => ({
        expressions: value.expressions,
        recursive: value.recursive ? (true as const) : undefined,
      }),
    },
  );
