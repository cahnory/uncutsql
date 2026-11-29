import type { Codec } from "@uncutsql/codec";

import { grammar } from "../grammar.ts";
import type { TriggerAction } from "./create-trigger/create-trigger-rule.ts";
import { triggerActionRule } from "./create-trigger/trigger-action-rule.ts";

/*
 * Built from the default grammar's expression, query and lexical record. The
 * rule is `triggerActionRule`. Rules that the grammar assembles must not import
 * this module.
 */
export const triggerAction: Codec<TriggerAction> = triggerActionRule({
  expression: grammar.expression,
  lexical: grammar.lexical,
  select: grammar.queries.result,
});
export { triggerActionRule } from "./create-trigger/trigger-action-rule.ts";
export type { TriggerRules } from "./create-trigger/trigger-action-rule.ts";
export type { TriggerAction } from "./create-trigger/create-trigger-rule.ts";
