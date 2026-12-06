/*
 * The table definition codec is a field of the default grammar, built from
 * `tableDefinitionRule`. Rules that the grammar assembles must not import this module.
 */
export { tableDefinitionRule } from "./table-definition/table-definition-rule.ts";
export type {
  TableDefinition,
  TableDefinitionRules,
} from "./table-definition/table-definition-rule.ts";
