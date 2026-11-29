import type { Codec } from "@uncutsql/codec";

import { grammar } from "../grammar.ts";
import type { TableDefinition } from "./table-definition/table-definition-rule.ts";

/*
 * The published table definition codec is a field of the default grammar. The
 * rule itself is `tableDefinitionRule`. Rules that the grammar assembles must
 * not import this module.
 */
export const tableDefinition: Codec<TableDefinition> = grammar.tableDefinition;
export { tableDefinitionRule } from "./table-definition/table-definition-rule.ts";
export type {
  TableDefinition,
  TableDefinitionRules,
} from "./table-definition/table-definition-rule.ts";
