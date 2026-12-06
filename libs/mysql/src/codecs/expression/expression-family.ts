import { precedenceClimbing } from "@uncutsql/codec";

import { precedence } from "./precedence.ts";

/**
 * Builds an expression by precedence climbing over a member record, with MySQL's levels (1
 * tightest, 16 loosest). The algorithm is `precedenceClimbing` of `@uncutsql/codec`.
 */
export const expressionFamily = precedenceClimbing({
  loosest: precedence.or,
  misgrouped: "parentheses (the server does not apply this operator to the expression before it)",
});
