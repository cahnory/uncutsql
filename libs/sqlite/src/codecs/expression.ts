import { document } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { grammar } from "../grammar.ts";
import { trivia } from "../operators/trivia.ts";
import type { Expression } from "./expression/types.ts";

/*
 * The published expression codecs are fields of the default grammar. The rule
 * itself is `expressionRule`; `sqliteGrammar` assembles it with the query.
 * Rules that the grammar assembles must not import this module: it imports the
 * grammar, and the cycle would read `grammar` before it is initialized.
 */
export const expression: Codec<Expression> = grammar.expression;
export const sqlExpression = document(expression, trivia);
