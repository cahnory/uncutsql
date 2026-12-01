import { located, prefixed, repeat, struct, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keywordSequence } from "../../operators/keyword-sequence.ts";
import { parenthesized } from "../../operators/parenthesized.ts";
import { punctuation } from "../../operators/punctuation.ts";
import type { ForeignKeyClause } from "../foreign-key-clause.ts";
import type { SqliteLexical } from "../lexical.ts";

export interface ForeignKeyTableConstraint {
  readonly _tag: "ForeignKey";
  readonly columns: readonly string[];
  readonly references: ForeignKeyClause;
}

/** `FOREIGN KEY (columns) REFERENCES …`, with the names and clause of `lexical`. */
export const foreignKeyTableConstraint = (
  lexical: SqliteLexical,
): Codec<ForeignKeyTableConstraint> =>
  prefixed(
    keywordSequence(["FOREIGN", "KEY"]),
    transform(
      struct(
        {
          columns: located(
            "ConstraintColumns",
            parenthesized(
              repeat(lexical.names.nameIdentifier, { min: 1, separator: punctuation(",", ", ") }),
            ),
          ),
          references: lexical.foreignKeyClause,
        },
        " ",
      ),
      {
        decode: (value): ForeignKeyTableConstraint => ({ _tag: "ForeignKey", ...value }),
        encode: (value: ForeignKeyTableConstraint) => ({
          columns: value.columns,
          references: value.references,
        }),
      },
    ),
    " ",
  );
