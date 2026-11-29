import type { Codec } from "@uncutsql/codec";

import type { SqliteLexical } from "../lexical.ts";
import { keyTableConstraint } from "./key-table-constraint.ts";
import type { KeyTableConstraint } from "./key-table-constraint.ts";

export const primaryKeyTableConstraint = (
  lexical: SqliteLexical,
): Codec<KeyTableConstraint<"PrimaryKey">> =>
  keyTableConstraint("PrimaryKey", ["PRIMARY", "KEY"], lexical);
