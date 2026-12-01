import { located, optional, prefixed, repeat, struct, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keywordSequence } from "../../operators/keyword-sequence.ts";
import { parenthesized } from "../../operators/parenthesized.ts";
import { punctuation } from "../../operators/punctuation.ts";
import { conflictClause } from "../conflict-clause.ts";
import type { ConflictAction } from "../conflict-clause.ts";
import type { IndexedColumn } from "../indexed-column.ts";
import type { SqliteLexical } from "../lexical.ts";

export interface KeyTableConstraint<Tag extends "PrimaryKey" | "Unique"> {
  readonly _tag: Tag;
  readonly columns: readonly IndexedColumn[];
  readonly onConflict?: ConflictAction;
}

/** `words (indexed columns) [ON CONFLICT …]`, with the indexed column of `lexical`. */
export const keyTableConstraint = <const Tag extends "PrimaryKey" | "Unique">(
  tag: Tag,
  words: readonly string[],
  lexical: SqliteLexical,
): Codec<KeyTableConstraint<Tag>> =>
  prefixed(
    keywordSequence(words),
    transform(
      struct(
        {
          columns: located(
            "ConstraintColumns",
            parenthesized(
              repeat(lexical.indexedColumn, { min: 1, separator: punctuation(",", ", ") }),
            ),
          ),
          onConflict: optional(conflictClause),
        },
        " ",
      ),
      {
        decode: ({ columns, onConflict }): KeyTableConstraint<Tag> => ({
          _tag: tag,
          columns,
          ...(onConflict === undefined ? {} : { onConflict }),
        }),
        encode: (value: KeyTableConstraint<Tag>) => ({
          columns: value.columns,
          onConflict: value.onConflict,
        }),
      },
    ),
    " ",
  );
