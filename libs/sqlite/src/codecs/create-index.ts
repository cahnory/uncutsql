import { document, followedBy } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { grammar } from "../grammar.ts";
import { terminator } from "../operators/terminator.ts";
import { trivia } from "../operators/trivia.ts";
import { createIndexBodyRule, indexTermRule } from "./create-index/create-index-rule.ts";
import type { CreateIndex, IndexTerm } from "./create-index/create-index-rule.ts";

/*
 * Built from the default grammar's expression and lexical record. The rules
 * are `indexTermRule` and `createIndexBodyRule`. Rules that the grammar
 * assembles must not import this module.
 */
export const indexTerm: Codec<IndexTerm> = indexTermRule(grammar.expression);
export const createIndexBodyGrammar: Codec<CreateIndex> = createIndexBodyRule(
  grammar.expression,
  grammar.lexical,
  indexTerm,
);
export const createIndex = document(followedBy(createIndexBodyGrammar, terminator), trivia);
export { createIndexBodyRule, indexTermRule } from "./create-index/create-index-rule.ts";
export type { CreateIndex, IndexTerm } from "./create-index/create-index-rule.ts";
