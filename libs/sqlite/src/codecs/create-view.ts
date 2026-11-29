import { document, followedBy } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { grammar } from "../grammar.ts";
import { terminator } from "../operators/terminator.ts";
import { trivia } from "../operators/trivia.ts";
import { createViewBodyRule } from "./create-view/create-view-rule.ts";
import type { CreateView } from "./create-view/create-view-rule.ts";

/*
 * Built from the default grammar's query and lexical record. The rule is
 * `createViewBodyRule`. Rules that the grammar assembles must not import this
 * module.
 */
export const createViewBodyGrammar: Codec<CreateView> = createViewBodyRule(
  grammar.queries.schema,
  grammar.lexical,
);
export const createView = document(followedBy(createViewBodyGrammar, terminator), trivia);
export { createViewBodyRule } from "./create-view/create-view-rule.ts";
export type { CreateView } from "./create-view/create-view-rule.ts";
