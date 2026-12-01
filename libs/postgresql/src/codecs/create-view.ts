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
 * `CREATE VIEW [schema.]name [(column [, …])] AS query`. Optional fields are omitted when absent,
 * never `undefined`, so the AST survives a JSON round trip unchanged.
 */
export interface CreateView {
  readonly _tag: "CreateView";
  /** At least one name when present. */
  readonly columns?: readonly string[];
  readonly name: string;
  readonly query: Query;
  readonly schema?: string;
}

/** The codecs CREATE VIEW is built from. */
export interface CreateViewRules {
  readonly names: PostgresNames;
  readonly query: Codec<Query>;
}

const words = {
  as: keyword("AS"),
  create: keyword("CREATE"),
  view: keyword("VIEW"),
};

/** Forms between CREATE and VIEW, outside the subset. */
const rejectedModifiers: readonly (readonly [Codec<void>, string])[] = [
  [phrase("OR REPLACE"), "OR REPLACE"],
  [keyword("TEMPORARY"), "TEMPORARY"],
  [keyword("TEMP"), "TEMPORARY"],
  [keyword("LOCAL"), "TEMPORARY"],
  [keyword("GLOBAL"), "TEMPORARY"],
  [keyword("RECURSIVE"), "RECURSIVE"],
  [keyword("MATERIALIZED"), "MATERIALIZED VIEW"],
];

/** View options between the column list and AS, outside the subset. */
const rejectedOptions: readonly (readonly [Codec<void>, string])[] = [
  [keyword("WITH"), "WITH (…) view options"],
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
 * Builds `CREATE VIEW [schema.]name [(column [, …])] AS query` over the grammar's names and query.
 * The forms of ADR 0003 Decision 3's Out list for views are rejected with committed errors. A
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
          if ((yield* take(state, words.view)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE VIEW"));
          }
          const target = yield* decodeQualifiedName(names, state);
          const listStart = state.cursor;
          const list = (yield* take(state, columns))?.value;
          yield* rejectForms(state, rejectedOptions);
          yield* need(state, words.as);
          const body = yield* need(state, query);
          yield* rejectForms(state, rejectedTails);
          const tooLong = list === undefined ? undefined : columnCountError(list, body);
          if (tooLong !== undefined) {
            return yield* rejectAt(listStart, tooLong);
          }
          return finish(state, {
            _tag: "CreateView" as const,
            ...(list === undefined ? {} : { columns: list }),
            name: target.name,
            query: body,
            ...(target.schema === undefined ? {} : { schema: target.schema }),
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
          const list =
            value.columns === undefined ? "" : ` ${yield* columns.encode(value.columns)}`;
          return `CREATE VIEW ${target}${list} AS ${yield* query.encode(value.query)}`;
        }),
    }),
  );
};
