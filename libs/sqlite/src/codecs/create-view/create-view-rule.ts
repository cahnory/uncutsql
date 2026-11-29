import { optional, prefixed, repeat, struct, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keyword } from "../../operators/keyword.ts";
import { parenthesized } from "../../operators/parenthesized.ts";
import { punctuation } from "../../operators/punctuation.ts";
import type { CreateTableHeader } from "../create-table-header.ts";
import type { Expression, ExpressionNode } from "../expression/types.ts";
import type { SqliteLexical } from "../lexical.ts";
import type { Query } from "../query/types.ts";

/** CREATE VIEW over a query of the expression type `Self`. */
export interface CreateView<Self extends ExpressionNode = Expression> extends CreateTableHeader {
  readonly _tag: "CreateView";
  readonly columns?: readonly string[];
  readonly query: Query<Self>;
}

/**
 * Builds CREATE VIEW without its terminator, over the query of a schema
 * statement. The header and column names are read from `lexical`.
 */
export const createViewBodyRule = <Self extends ExpressionNode>(
  query: Codec<Query<Self>>,
  { createHeaders, names: { nameIdentifier } }: SqliteLexical,
): Codec<CreateView<Self>> =>
  transform(
    struct(
      {
        header: createHeaders.VIEW,
        columns: optional(
          parenthesized(repeat(nameIdentifier, { min: 1, separator: punctuation(",", ", ") })),
        ),
        query: prefixed(keyword("AS"), query, " "),
      },
      " ",
    ),
    {
      decode: ({ columns, header, query }): CreateView<Self> => ({
        _tag: "CreateView",
        ...header,
        ...(columns === undefined ? {} : { columns }),
        query,
      }),
      encode: (view: CreateView<Self>) => ({
        columns: view.columns,
        header: view,
        query: view.query,
      }),
    },
  );
