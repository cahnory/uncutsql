import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { encodeTableName, finish, need, outOfScope, reader, take } from "./create-table/clauses.ts";
import type { RejectedForm } from "./create-table/clauses.ts";
import { encodeError } from "./expression/members.ts";
import type { MysqlNames } from "./lexical.ts";
import type { Query, QueryBody } from "./query/types.ts";
import type { MysqlSyntax } from "./syntax.ts";

/**
 * `CREATE VIEW [db.]name [(column [, …])] AS query`. Optional fields are omitted when absent,
 * never `undefined`, so the AST survives a JSON round trip unchanged.
 */
export interface CreateView {
  readonly _tag: "CreateView";
  /** At least one name when present. */
  readonly columns?: readonly string[];
  /** The view's database qualifier. */
  readonly database?: string;
  readonly name: string;
  readonly query: Query;
}

/** The codecs CREATE VIEW is built from. */
export interface CreateViewRules {
  readonly names: MysqlNames;
  readonly query: Codec<Query>;
  readonly syntax: MysqlSyntax;
}

/**
 * The words the statement dispatch reads after `CREATE` for this codec, which rejects each of
 * them but `VIEW`: `ALGORITHM = …`, `DEFINER = …` and `SQL SECURITY` are keywords so that a
 * following `=` still reaches the codec.
 */
export const createViewKeywords: readonly string[] = Object.freeze([
  "view",
  "algorithm",
  "definer",
  "sql",
]);

/** The modifiers the statement dispatch skips before a view keyword. */
export const createViewModifiers: readonly string[] = Object.freeze(["or", "replace"]);

/**
 * The number of result columns of `query` when it is known without the catalog: the columns of
 * its leftmost SELECT core, unless one of them is `*` or `table.*`.
 */
const resultCount = (query: Query): number | undefined => {
  // Encoding meets asserted values: a malformed body is left to the query encoder.
  let body: QueryBody | undefined = query.body;
  while (body?._tag === "CompoundSelect") {
    body = body.left;
  }
  return body === undefined ||
    !Array.isArray(body.columns) ||
    body.columns.some((column) => column?._tag === "AllColumns")
    ? undefined
    : body.columns.length;
};

/** The error text of a column list whose length differs from the query's result columns. */
const columnCountError = (columns: readonly string[], query: Query): string | undefined => {
  const count = resultCount(query);
  return count === undefined || columns.length === count
    ? undefined
    : `${count} view column name${count === 1 ? "" : "s"} (the query has ${count} column${count === 1 ? "" : "s"})`;
};

/**
 * Builds `CREATE VIEW [db.]name [(column [, …])] AS query` over the grammar's names and query.
 * `OR REPLACE`, `ALGORITHM`, `DEFINER`, `SQL SECURITY` and `WITH [CASCADED | LOCAL] CHECK
 * OPTION` are committed errors. A column list whose length differs from the query's result
 * columns is a committed error too, as in MySQL.
 */
export const createViewRule = ({ names, query, syntax }: CreateViewRules): Codec<CreateView> => {
  const { decodeTableName, keyword, nameList, phrase, rejectAt, rejectForms } = syntax;
  const words = {
    as: keyword("AS"),
    create: keyword("CREATE"),
    view: keyword("VIEW"),
  };
  /** Forms between CREATE and VIEW, outside the subset. */
  const rejectedModifiers: readonly RejectedForm[] = [
    outOfScope(phrase("OR REPLACE"), "OR REPLACE"),
    outOfScope(keyword("ALGORITHM"), "ALGORITHM"),
    outOfScope(keyword("DEFINER"), "DEFINER"),
    outOfScope(phrase("SQL SECURITY"), "SQL SECURITY"),
  ];
  /** Clauses after the query, outside the subset. */
  const rejectedTails: readonly RejectedForm[] = [
    outOfScope(keyword("WITH"), "WITH [CASCADED | LOCAL] CHECK OPTION"),
  ];
  const columns = nameList(names);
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
          const { database, name } = yield* decodeTableName(names, state);
          const listStart = state.cursor;
          const list = (yield* take(state, columns))?.value;
          yield* need(state, words.as);
          const body = yield* need(state, query);
          yield* rejectForms(state, rejectedTails);
          const mismatch = list === undefined ? undefined : columnCountError(list, body);
          if (mismatch !== undefined) {
            return yield* rejectAt(listStart, mismatch);
          }
          return finish(state, {
            _tag: "CreateView" as const,
            ...(list === undefined ? {} : { columns: list }),
            ...(database === undefined ? {} : { database }),
            name,
            query: body,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (typeof value !== "object" || value === null || value._tag !== "CreateView") {
            return yield* encodeError("Expected a CREATE VIEW statement");
          }
          const target = yield* encodeTableName(
            names,
            value.database === undefined
              ? { name: value.name }
              : { database: value.database, name: value.name },
          );
          const mismatch =
            value.columns === undefined ||
            !Array.isArray(value.columns) ||
            typeof value.query !== "object" ||
            value.query === null
              ? undefined
              : columnCountError(value.columns, value.query);
          if (mismatch !== undefined) {
            return yield* encodeError(`A view column list needs ${mismatch}`);
          }
          const list =
            value.columns === undefined ? "" : ` ${yield* columns.encode(value.columns)}`;
          return `CREATE VIEW ${target}${list} AS ${yield* query.encode(value.query)}`;
        }),
    }),
  );
};
