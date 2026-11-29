import { Effect } from "effect";

import {
  EncodeError,
  lazy,
  make,
  optional,
  parseError,
  prefixed,
  read,
  repeat,
  struct,
  taggedUnion,
  transform,
} from "@uncutsql/codec";
import type { Codec, Value } from "@uncutsql/codec";

import { frozen } from "../../lexer/frozen.ts";
import { keywordChoice } from "../../operators/keyword-choice.ts";
import { keywordSequence } from "../../operators/keyword-sequence.ts";
import { punctuation } from "../../operators/punctuation.ts";
import type { SqliteLexical } from "../lexical.ts";
import { orderingTerm } from "../ordering-term.ts";
import { fromClause } from "./from-clause.ts";
import { limitClause } from "./limit-clause.ts";
import type { ResultColumnContext } from "./result-column.ts";
import { selectCore } from "./select-query.ts";
import { tableSource } from "./table-source.ts";
import type { FromClause, Query, SelectCore } from "./types.ts";
import { valuesQuery } from "./values-query.ts";
import { withClause } from "./with-clause.ts";

/** What a query contains besides expressions. */
export interface QueryParts<Self> {
  /** The query of each common table expression, in the `"cte"` context. */
  readonly cte: Codec<Query<Self>>;
  /** The SELECT core, built for the context of this query. */
  readonly select: Codec<SelectCore<Self>>;
}

/**
 * Builds a query: an optional WITH clause, then SELECT or VALUES cores joined by
 * compound operators, then ORDER BY and LIMIT. Its parts are parameters, so
 * reading or writing a nested query builds nothing. Common table expression
 * names are read from `lexical`.
 */
export const queryRule = <Self>(
  expression: Codec<Self>,
  { cte, select }: QueryParts<Self>,
  lexical: SqliteLexical,
): Codec<Query<Self>> => {
  const core = taggedUnion({
    SelectQuery: select,
    ValuesQuery: valuesQuery(expression),
  });
  const syntax = struct(
    {
      with: optional(withClause(cte, lexical)),
      head: core,
      rest: repeat(
        struct(
          { operator: keywordChoice(["UNION ALL", "UNION", "INTERSECT", "EXCEPT"]), query: core },
          " ",
        ),
        { join: " " },
      ),
      orderBy: optional(
        prefixed(
          keywordSequence(["ORDER", "BY"]),
          repeat(orderingTerm(expression), { min: 1, separator: punctuation(",", ", ") }),
          " ",
        ),
      ),
      limit: optional(limitClause(expression)),
    },
    " ",
  );
  const toQuery = ({
    head,
    limit,
    orderBy,
    rest,
    with: withDefinition,
  }: Value<typeof syntax>): Query<Self> =>
    rest.length === 0
      ? {
          ...head,
          ...(withDefinition === undefined ? {} : { with: withDefinition }),
          ...(orderBy === undefined ? {} : { orderBy }),
          ...(limit === undefined ? {} : { limit }),
        }
      : {
          _tag: "CompoundQuery",
          ...(withDefinition === undefined ? {} : { with: withDefinition }),
          head,
          rest,
          ...(orderBy === undefined ? {} : { orderBy }),
          ...(limit === undefined ? {} : { limit }),
        };
  const mapped = transform(syntax, {
    decode: toQuery,
    encode: (value: Query<Self>) => ({
      head: value._tag === "CompoundQuery" ? value.head : value,
      limit: value._tag === "ValuesQuery" ? undefined : value.limit,
      orderBy: value._tag === "ValuesQuery" ? undefined : value.orderBy,
      rest: value._tag === "CompoundQuery" ? value.rest : [],
      with: value.with,
    }),
  });
  return make<Query<Self>>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const result = yield* syntax.decode(cursor);
        const last = result.value.rest.at(-1)?.query ?? result.value.head;
        if (
          last._tag === "ValuesQuery" &&
          (result.value.orderBy !== undefined || result.value.limit !== undefined)
        ) {
          return yield* Effect.fail(
            parseError(cursor, "a SELECT as the final core before ORDER BY or LIMIT", true),
          );
        }
        return read(toQuery(result.value), result.next, result.nodes);
      }),
    encode: (value) => {
      if (value._tag === "CompoundQuery") {
        if (
          [value.head, ...value.rest.map((part) => part.query)].some(
            (core) =>
              ("orderBy" in core && core.orderBy !== undefined) ||
              ("limit" in core && core.limit !== undefined) ||
              ("with" in core && core.with !== undefined),
          )
        ) {
          return Effect.fail(
            new EncodeError({
              message: "Compound WITH, ORDER BY and LIMIT belong to the complete query",
            }),
          );
        }
        if (value.rest.length === 0) {
          return Effect.fail(
            new EncodeError({ message: "A compound query needs at least two cores" }),
          );
        }
        if (
          value.rest.at(-1)!.query._tag === "ValuesQuery" &&
          (value.orderBy !== undefined || value.limit !== undefined)
        ) {
          return Effect.fail(
            new EncodeError({ message: "ORDER BY and LIMIT cannot follow a final VALUES core" }),
          );
        }
      }
      return mapped.encode(value);
    },
  });
};

/**
 * The query-family rule factories that an assembly calls. Each receives the
 * assembly's lexical record as its last argument.
 */
export interface QueryRules {
  readonly fromClause: typeof fromClause;
  readonly query: typeof queryRule;
  readonly selectCore: typeof selectCore;
  readonly tableSource: typeof tableSource;
}

export const queryRules: QueryRules = frozen({
  fromClause,
  query: queryRule,
  selectCore,
  tableSource,
});

/** The queries of one assembly, sharing one FROM clause. */
export interface QueryFamily<Self> {
  readonly from: Codec<FromClause<Self>>;
  /** The query for each context in which result columns are named. */
  readonly queries: Readonly<Record<ResultColumnContext, Codec<Query<Self>>>>;
}

/**
 * Builds the queries over `expression`: one per result-column context and one
 * FROM clause. Every factory runs here, once. `lazy` is used only where a rule
 * contains itself: a grouped source contains a FROM clause, and a derived table
 * or a common table expression contains a query. Its memo belongs to this call.
 * Every name is read from `lexical`.
 */
export const queryFamily = <Self>(
  expression: Codec<Self>,
  lexical: SqliteLexical,
  rules: QueryRules = queryRules,
): QueryFamily<Self> => {
  const from: Codec<FromClause<Self>> = rules.fromClause(
    expression,
    rules.tableSource(
      expression,
      {
        from: lazy(() => from),
        query: lazy(() => queries["from-subquery"]),
      },
      lexical,
    ),
    lexical,
  );
  const cte: Codec<Query<Self>> = rules.query(
    expression,
    {
      cte: lazy(() => cte),
      select: rules.selectCore(expression, "cte", from, lexical),
    },
    lexical,
  );
  const queryIn = (context: ResultColumnContext): Codec<Query<Self>> =>
    rules.query(
      expression,
      { cte, select: rules.selectCore(expression, context, from, lexical) },
      lexical,
    );
  const queries = frozen({
    cte,
    "from-subquery": queryIn("from-subquery"),
    result: queryIn("result"),
    schema: queryIn("schema"),
  });
  return frozen({ from, queries });
};

/**
 * The query over `expression` in `context`, with names from `lexical`. Each
 * call builds a query family for its expression. Grammars call `queryFamily`
 * once instead, and the SQLite statement codecs use the default grammar's
 * queries.
 */
export const query = <Self>(
  expression: Codec<Self>,
  lexical: SqliteLexical,
  context: ResultColumnContext = "result",
): Codec<Query<Self>> => queryFamily(expression, lexical).queries[context];
