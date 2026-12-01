import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  columnList,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  phrase,
  reader,
  rejectForms,
  take,
} from "./create-table/clauses.ts";
import { encodeError, rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { Query, QueryOperand } from "./query/types.ts";

/**
 * `CREATE VIEW [schema.]name [(column [, …])] AS query`, or `CREATE MATERIALIZED VIEW [IF NOT
 * EXISTS] [schema.]name [(column [, …])] AS query [WITH [NO] DATA]` (ADR 0019 Decision 6).
 * Optional fields are omitted when absent, never `undefined`, so the AST survives a JSON round
 * trip unchanged.
 */
export interface CreateView {
  readonly _tag: "CreateView";
  /** At least one name when present. */
  readonly columns?: readonly string[];
  /** `IF NOT EXISTS`, written; materialized views only. No model meaning. */
  readonly ifNotExists?: true;
  /** `MATERIALIZED`, written. */
  readonly materialized?: true;
  readonly name: string;
  readonly query: Query;
  readonly schema?: string;
  /**
   * `WITH DATA` (true) or `WITH NO DATA` (false), as written; materialized views only. No model
   * meaning: population is data state that `REFRESH` changes.
   */
  readonly withData?: boolean;
}

/** The codecs CREATE VIEW is built from. */
export interface CreateViewRules {
  readonly names: PostgresNames;
  readonly query: Codec<Query>;
}

const words = {
  as: keyword("AS"),
  create: keyword("CREATE"),
  ifNotExists: phrase("IF NOT EXISTS"),
  materialized: keyword("MATERIALIZED"),
  view: keyword("VIEW"),
  withData: phrase("WITH DATA"),
  withNoData: phrase("WITH NO DATA"),
};

/** Forms between CREATE and VIEW, outside the subset. */
const rejectedModifiers: readonly (readonly [Codec<void>, string])[] = [
  [phrase("OR REPLACE"), "OR REPLACE"],
  [keyword("TEMPORARY"), "TEMPORARY"],
  [keyword("TEMP"), "TEMPORARY"],
  [keyword("LOCAL"), "TEMPORARY"],
  [keyword("GLOBAL"), "TEMPORARY"],
  [keyword("RECURSIVE"), "RECURSIVE"],
];

/** View options between the column list and AS, outside the subset. */
const rejectedOptions: readonly (readonly [Codec<void>, string])[] = [
  [keyword("WITH"), "WITH (…) view options"],
];

/** Materialized view clauses between the column list and AS, outside the subset. */
const rejectedMaterializedOptions: readonly (readonly [Codec<void>, string])[] = [
  [keyword("USING"), "USING access method of a materialized view"],
  [keyword("WITH"), "WITH (…) storage parameters of a materialized view"],
  [keyword("TABLESPACE"), "TABLESPACE"],
];

/** Clauses after the query, outside the subset. */
const rejectedTails: readonly (readonly [Codec<void>, string])[] = [
  [keyword("WITH"), "WITH [CASCADED | LOCAL] CHECK OPTION"],
];

/** The modifiers the statement dispatch skips before `VIEW`; this codec rejects each of them. */
export const createViewModifiers: readonly string[] = Object.freeze([
  "global",
  "local",
  "materialized",
  "or",
  "recursive",
  "replace",
  "temp",
  "temporary",
]);

/**
 * The number of result columns of `query` when it is known without the catalog: the columns of
 * its leftmost SELECT core, unless one of them is `*` or `table.*`.
 */
const resultCount = (query: Query): number | undefined => {
  // Encoding meets asserted values: a malformed body is left to the query encoder.
  let body: QueryOperand | undefined = query.body;
  while (body?._tag === "CompoundSelect" || body?._tag === "Query") {
    body = body._tag === "Query" ? body.body : body.left;
  }
  return body === undefined ||
    !Array.isArray(body.columns) ||
    body.columns.some((column) => column?._tag === "AllColumns")
    ? undefined
    : body.columns.length;
};

/** The error text of a column list longer than the query's result columns, if it is. */
const columnCountError = (columns: readonly string[], query: Query): string | undefined => {
  const count = resultCount(query);
  return count === undefined || columns.length <= count
    ? undefined
    : `at most ${count} view column name${count === 1 ? "" : "s"} (the query has ${count} column${count === 1 ? "" : "s"})`;
};

/**
 * Builds `CREATE [MATERIALIZED] VIEW [schema.]name [(column [, …])] AS query` over the grammar's
 * names and query; a materialized view also reads `IF NOT EXISTS` and `WITH [NO] DATA`. The forms
 * of ADR 0003 Decision 3's Out list for views, and a materialized view's `USING`, storage
 * parameters and `TABLESPACE`, are rejected with committed errors. A
 * column list longer than the query's result columns is a committed error too, as in PostgreSQL.
 */
export const createViewRule = ({ names, query }: CreateViewRules): Codec<CreateView> => {
  const columns = columnList(names);
  return located(
    "CreateView",
    make<CreateView>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE VIEW"));
          }
          yield* rejectForms(state, rejectedModifiers);
          const materialized = (yield* take(state, words.materialized)) !== undefined;
          if ((yield* take(state, words.view)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE VIEW"));
          }
          const ifNotExists = materialized && (yield* take(state, words.ifNotExists)) !== undefined;
          const target = yield* decodeQualifiedName(names, state);
          const listStart = state.cursor;
          const list = (yield* take(state, columns))?.value;
          yield* rejectForms(state, materialized ? rejectedMaterializedOptions : rejectedOptions);
          yield* need(state, words.as);
          const body = yield* need(state, query);
          let withData: boolean | undefined;
          if (materialized) {
            if ((yield* take(state, words.withNoData)) !== undefined) {
              withData = false;
            } else if ((yield* take(state, words.withData)) !== undefined) {
              withData = true;
            }
          }
          yield* rejectForms(state, rejectedTails);
          const tooLong = list === undefined ? undefined : columnCountError(list, body);
          if (tooLong !== undefined) {
            return yield* rejectAt(listStart, tooLong);
          }
          return finish(state, {
            _tag: "CreateView" as const,
            ...(list === undefined ? {} : { columns: list }),
            ...(ifNotExists ? { ifNotExists: true as const } : {}),
            ...(materialized ? { materialized: true as const } : {}),
            name: target.name,
            query: body,
            ...(target.schema === undefined ? {} : { schema: target.schema }),
            ...(withData === undefined ? {} : { withData }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (typeof value !== "object" || value === null || value._tag !== "CreateView") {
            return yield* encodeError("Expected a CREATE VIEW statement");
          }
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.name }
              : { name: value.name, schema: value.schema },
          );
          const tooLong =
            value.columns === undefined ||
            !Array.isArray(value.columns) ||
            typeof value.query !== "object" ||
            value.query === null
              ? undefined
              : columnCountError(value.columns, value.query);
          if (tooLong !== undefined) {
            return yield* encodeError(`A view column list needs ${tooLong}`);
          }
          const materialized = value.materialized === true;
          if (value.materialized !== undefined && !materialized) {
            return yield* encodeError("A view's materialized flag is true when present");
          }
          if (
            (value.ifNotExists !== undefined && (value.ifNotExists !== true || !materialized)) ||
            (value.withData !== undefined && (typeof value.withData !== "boolean" || !materialized))
          ) {
            return yield* encodeError(
              "IF NOT EXISTS and WITH [NO] DATA belong to materialized views only",
            );
          }
          const list =
            value.columns === undefined ? "" : ` ${yield* columns.encode(value.columns)}`;
          const kind = materialized ? "MATERIALIZED VIEW" : "VIEW";
          const guard = value.ifNotExists === true ? "IF NOT EXISTS " : "";
          const data =
            value.withData === undefined ? "" : value.withData ? " WITH DATA" : " WITH NO DATA";
          return `CREATE ${kind} ${guard}${target}${list} AS ${yield* query.encode(value.query)}${data}`;
        }),
    }),
  );
};
