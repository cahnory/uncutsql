import { located, optional, prefixed, repeat, struct, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { flag, ifNotExists } from "../../operators/flag.ts";
import { keywordChoice } from "../../operators/keyword-choice.ts";
import { keyword } from "../../operators/keyword.ts";
import { parenthesized } from "../../operators/parenthesized.ts";
import { punctuation } from "../../operators/punctuation.ts";
import type { Expression, ExpressionNode } from "../expression/types.ts";
import type { SqliteLexical } from "../lexical.ts";

/** An index term over the expression type `Self`, SQLite's `Expression` by default. */
export interface IndexTerm<Self extends ExpressionNode = Expression> {
  readonly direction?: "ASC" | "DESC";
  readonly expression: Self;
}
/** CREATE INDEX over the expression type `Self` of its terms and WHERE clause. */
export interface CreateIndex<Self extends ExpressionNode = Expression> {
  readonly _tag: "CreateIndex";
  readonly ifNotExists: boolean;
  readonly name: string;
  readonly schema?: string;
  readonly table: string;
  readonly terms: readonly IndexTerm<Self>[];
  readonly unique: boolean;
  readonly where?: Self;
}

/** Builds an index term. COLLATE is part of the expression; NULLS FIRST/LAST is not accepted. */
export const indexTermRule = <Self extends ExpressionNode>(
  expression: Codec<Self>,
): Codec<IndexTerm<Self>> =>
  located(
    "IndexTerm",
    transform(struct({ expression, direction: optional(keywordChoice(["ASC", "DESC"])) }, " "), {
      decode: ({ direction, expression }): IndexTerm<Self> => ({
        expression,
        ...(direction === undefined ? {} : { direction }),
      }),
      encode: (value: IndexTerm<Self>) => ({
        direction: value.direction,
        expression: value.expression,
      }),
    }),
  );

/**
 * Builds CREATE INDEX without its terminator, over its term and WHERE
 * expression. The index and table names are read from `lexical`.
 */
export const createIndexBodyRule = <Self extends ExpressionNode>(
  expression: Codec<Self>,
  { names: { nameIdentifier }, tableReference }: SqliteLexical,
  indexTerm: Codec<IndexTerm<Self>> = indexTermRule(expression),
): Codec<CreateIndex<Self>> =>
  prefixed(
    keyword("CREATE"),
    transform(
      struct(
        {
          unique: flag(keyword("UNIQUE")),
          indexKeyword: keyword("INDEX"),
          ifNotExists,
          reference: tableReference,
          table: prefixed(keyword("ON"), nameIdentifier, " "),
          terms: parenthesized(repeat(indexTerm, { min: 1, separator: punctuation(",", ", ") })),
          where: optional(prefixed(keyword("WHERE"), expression, " ")),
        },
        " ",
      ),
      {
        decode: ({ ifNotExists, reference, table, terms, unique, where }): CreateIndex<Self> => ({
          _tag: "CreateIndex",
          ifNotExists,
          unique,
          ...reference,
          table,
          terms,
          ...(where === undefined ? {} : { where }),
        }),
        encode: (value: CreateIndex<Self>) => ({
          ifNotExists: value.ifNotExists,
          indexKeyword: undefined,
          reference: {
            name: value.name,
            ...(value.schema === undefined ? {} : { schema: value.schema }),
          },
          table: value.table,
          terms: value.terms,
          unique: value.unique,
          where: value.where,
        }),
      },
    ),
    " ",
  );
