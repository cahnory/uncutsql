/*
 * `CREATE TABLE … AS` rules. The default grammar builds its codec from
 * `createTableAsRule`; rules that the grammar assembles must not import this module.
 */
export { createTableAsRule } from "./create-table-as/create-table-as-rule.ts";
export type {
  CreateTableAs,
  CreateTableAsDefinition,
} from "./create-table-as/create-table-as-rule.ts";
