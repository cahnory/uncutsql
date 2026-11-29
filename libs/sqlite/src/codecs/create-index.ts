import { document, followedBy } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { terminator } from "../operators/terminator.ts";
import { trivia } from "../operators/trivia.ts";
import { createIndexBodyRule, indexTermRule } from "./create-index/create-index-rule.ts";
import type { CreateIndex, IndexTerm } from "./create-index/create-index-rule.ts";
import { expression } from "./expression.ts";

/*
 * Built from the default grammar's expression. The rules are `indexTermRule`
 * and `createIndexBodyRule`. Rules that the grammar assembles must not import
 * this module.
 */
export const indexTerm: Codec<IndexTerm> = indexTermRule(expression);
export const createIndexBodyGrammar: Codec<CreateIndex> = createIndexBodyRule(
  expression,
  indexTerm,
);
export const createIndex = document(followedBy(createIndexBodyGrammar, terminator), trivia);
export { createIndexBodyRule, indexTermRule } from "./create-index/create-index-rule.ts";
export type { CreateIndex, IndexTerm } from "./create-index/create-index-rule.ts";
