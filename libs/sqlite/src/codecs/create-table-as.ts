import type { Codec } from "@uncutsql/codec";

import { grammar } from "../grammar.ts";
import { createTableAsRule } from "./create-table-as/create-table-as-rule.ts";
import type { CreateTableAsDefinition } from "./create-table-as/create-table-as-rule.ts";

/*
 * Built from the default grammar's query. The rule is `createTableAsRule`.
 * Rules that the grammar assembles must not import this module.
 */
export const createTableAsDefinition: Codec<CreateTableAsDefinition> = createTableAsRule(
  grammar.queries.schema,
);
export { createTableAsRule } from "./create-table-as/create-table-as-rule.ts";
export type {
  CreateTableAs,
  CreateTableAsDefinition,
} from "./create-table-as/create-table-as-rule.ts";
