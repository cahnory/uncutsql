import type { Codec } from "@uncutsql/codec";

import { grammar } from "../grammar.ts";
import { columnWithLabelRule } from "./column-definition/column-definition-rule.ts";
import type {
  ColumnDefinition,
  ColumnWithLabel,
} from "./column-definition/column-definition-rule.ts";

/*
 * The published column definition codecs are built from the default grammar.
 * The rules are `columnDefinitionRule` and `columnWithLabelRule`. Rules that the
 * grammar assembles must not import this module.
 */
export const columnDefinition: Codec<ColumnDefinition> = grammar.columnDefinition;
export const columnWithLabel: Codec<ColumnWithLabel> = columnWithLabelRule({
  constraint: grammar.columnConstraint,
  lexical: grammar.lexical,
});
export {
  columnDefinitionRule,
  columnWithLabelRule,
} from "./column-definition/column-definition-rule.ts";
export type {
  ColumnDefinition,
  ColumnDefinitionRules,
  ColumnWithLabel,
} from "./column-definition/column-definition-rule.ts";
