import { precedenceClimbing } from "@uncutsql/codec";

import { precedence } from "./precedence.ts";

/**
 * Builds an expression by precedence climbing over a member record, with DuckDB's levels (1
 * tightest, 12 loosest). The algorithm is `precedenceClimbing` of `@uncutsql/codec`.
 */
export const expressionFamily = precedenceClimbing({
  loosest: precedence.or,
  misgrouped: "parentheses (DuckDB does not apply this operator to the expression before it)",
});
