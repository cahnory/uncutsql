import type { Codec } from "@uncutsql/codec";

import { grammar } from "../grammar.ts";
import type { ColumnDefinition } from "./column-definition/column-definition-rule.ts";

/*
 * The published column definition codec is a field of the default grammar.
 * The rules are `columnDefinitionRule` and `columnWithLabelRule`. Rules that the
 * grammar assembles must not import this module.
 */
export const columnDefinition: Codec<ColumnDefinition> = grammar.columnDefinition;
export {
  columnDefinitionRule,
  columnWithLabelRule,
} from "./column-definition/column-definition-rule.ts";
export type {
  ColumnDefinition,
  ColumnDefinitionRules,
} from "./column-definition/column-definition-rule.ts";
