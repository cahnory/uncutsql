import { transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import type { ForeignKeyClause } from "../foreign-key-clause.ts";
import type { SqliteLexical } from "../lexical.ts";

export interface ReferencesColumnConstraint {
  readonly _tag: "References";
  readonly references: ForeignKeyClause;
}

/** `REFERENCES …`, with the foreign key clause of `lexical`. */
export const referencesColumnConstraint = (
  lexical: SqliteLexical,
): Codec<ReferencesColumnConstraint> =>
  transform(lexical.foreignKeyClause, {
    decode: (references): ReferencesColumnConstraint => ({ _tag: "References", references }),
    encode: (value: ReferencesColumnConstraint) => value.references,
  });
