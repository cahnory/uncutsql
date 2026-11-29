import { prefixed, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keyword } from "../../operators/keyword.ts";
import type { SqliteLexical } from "../lexical.ts";

export interface CollateColumnConstraint {
  readonly _tag: "Collate";
  readonly collation: string;
}

/** `COLLATE name`, with the collation names of `lexical`. */
export const collateColumnConstraint = (lexical: SqliteLexical): Codec<CollateColumnConstraint> =>
  transform(prefixed(keyword("COLLATE"), lexical.names.collationName, " "), {
    decode: (collation): CollateColumnConstraint => ({ _tag: "Collate", collation }),
    encode: (value: CollateColumnConstraint) => value.collation,
  });
