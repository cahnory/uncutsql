import { document, followedBy } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { grammar } from "../grammar.ts";
import { terminator } from "../operators/terminator.ts";
import { trivia } from "../operators/trivia.ts";
import { createTriggerBodyRule } from "./create-trigger/create-trigger-rule.ts";
import type { CreateTrigger } from "./create-trigger/create-trigger-rule.ts";
import { triggerAction } from "./trigger-action.ts";

/*
 * Built from the default grammar's expression and lexical record. The rule is
 * `createTriggerBodyRule`. Rules that the grammar assembles must not import
 * this module.
 */
export const createTriggerBodyGrammar: Codec<CreateTrigger> = createTriggerBodyRule(
  grammar.expression,
  triggerAction,
  grammar.lexical,
);
export const createTrigger = document(followedBy(createTriggerBodyGrammar, terminator), trivia);
export { createTriggerBodyRule } from "./create-trigger/create-trigger-rule.ts";
export type { CreateTrigger, TriggerAction } from "./create-trigger/create-trigger-rule.ts";
