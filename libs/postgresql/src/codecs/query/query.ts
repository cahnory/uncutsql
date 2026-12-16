import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import type { PostgresLexicon } from "../../lexer/lexicon.ts";
import { finish, reader } from "../create-table/clauses.ts";
import type { Expression } from "../expression/types.ts";
import type { PostgresNames } from "../lexical.ts";
import type { TypeName } from "../type-name.ts";
import { tableBodyRule, valuesBodyRule } from "./bodies.ts";
import { querySyntax } from "./compound.ts";
import { fromItemRule, tableReferenceRule } from "./from.ts";
import { groupingElementRule } from "./grouping.ts";
import { orderTermRule } from "./order-limit.ts";
import { bareLabelRule, selectColumnRule } from "./result-columns.ts";
import { selectCoreRule } from "./select-core.ts";
import type { CteWrite, Query } from "./types.ts";
import { windowListRule } from "./window.ts";

/** What the query is built from: the grammar's expression, names and key words. */
export interface QueryRules {
  /** The restricted expression (`b_expr`) of `XMLTABLE` options. */
  readonly bExpression: Codec<Expression>;
  /** The full expression. Its subqueries read this query through the assembly's `lazy` knot. */
  readonly expression: Codec<Expression>;
  /** The assembly's key words, for the bare labels of result columns. */
  readonly lexicon: PostgresLexicon;
  readonly names: PostgresNames;
  /** The primary expression (`c_expr`) of the path and document of `XMLTABLE`. */
  readonly primary: Codec<Expression>;
  /** The types of the column definition lists of table functions. */
  readonly typeName: Codec<TypeName>;
  /** The data-modifying statements a CTE may hold, through the assembly's `lazy` knot. */
  readonly write: Codec<CteWrite>;
}

/**
 * Builds the query of ADR 0003 Decision 4: a body of SELECT cores, `VALUES`, `TABLE`
 * and set operators, then the clauses of `querySyntax`. Every sub-rule is built once here, over the expression passed in; reading and
 * writing build nothing.
 */
export const queryRule = ({
  bExpression,
  expression,
  lexicon,
  names,
  primary,
  typeName,
  write,
}: QueryRules): Codec<Query> => {
  const resultColumn = selectColumnRule({
    bareLabel: bareLabelRule(lexicon),
    expression,
    names,
  });
  // Derived tables hold the query built below.
  const from = fromItemRule(
    { bExpression, expression, names, primary, query: () => query, typeName },
    tableReferenceRule({ expression, names }),
  );
  const orderTerm = orderTermRule(expression, names);
  const syntax = querySyntax(
    {
      SelectCore: selectCoreRule({
        expression,
        from,
        grouping: groupingElementRule(expression),
        names,
        resultColumn,
        windows: windowListRule({ expression, names, orderTerm }),
      }),
      TableBody: tableBodyRule(names),
      ValuesBody: valuesBodyRule(expression),
    },
    { expression, orderTerm, write },
    names,
  );
  const query = located(
    "Query",
    make<Query>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const found = yield* syntax.decode(state, false);
          return found === undefined
            ? yield* Effect.fail(parseError(cursor, "SELECT"))
            : finish(state, found);
        }),
      encode: syntax.encode,
    }),
  );
  return query;
};
