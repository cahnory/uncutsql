import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { anyOf, ddlMessages, finish, need, phrase, reader, take } from "./create-table/clauses.ts";
import type { DdlSyntax, RejectedForm } from "./create-table/clauses.ts";
import { encodeError } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { DuckdbNames } from "./lexical.ts";
import type { Query, QueryBody } from "./query/types.ts";

/**
 * `CREATE VIEW [schema.]name [(column [, …])] AS query`. Optional fields are omitted when absent,
 * never `undefined`, so the AST survives a JSON round trip unchanged.
 */
export interface CreateView {
  readonly _tag: "CreateView";
  /** At least one name when present; the first result columns take them. */
  readonly columns?: readonly string[];
  readonly name: string;
  readonly query: Query;
  /** The view's schema qualifier. */
  readonly schema?: string;
}

/** The codecs CREATE VIEW is built from. */
export interface CreateViewRules {
  readonly names: DuckdbNames;
  readonly query: Codec<Query>;
  readonly syntax: DdlSyntax;
}

/** The committed errors of the CREATE VIEW forms outside the subset (ADR 0013 Decision 4). */
export const viewMessages = Object.freeze({
  ifNotExists: "IF NOT EXISTS is not supported on CREATE VIEW",
  secure: "SECURE views are not supported",
  temporary: "TEMPORARY views are not supported",
} as const);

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

/** The error text of a column list longer than the query's result columns. */
const columnCountError = (columns: readonly string[], query: Query): string | undefined => {
  const count = resultCount(query);
  return count === undefined || columns.length <= count
    ? undefined
    : `at most ${count} view column name${count === 1 ? "" : "s"} (the query has ${count} column${count === 1 ? "" : "s"})`;
};

/**
 * Builds `CREATE VIEW [schema.]name [(column [, …])] AS query` over the grammar's names and query.
 * `OR REPLACE`, `TEMP`/`TEMPORARY`, `SECURE` and `IF NOT EXISTS` are committed errors. A column
 * list longer than the query's known result columns is a committed error, as DuckDB refuses it;
 * a shorter one names the first columns.
 */
export const createViewRule = ({ names, query, syntax }: CreateViewRules): Codec<CreateView> => {
  const { decodeQualifiedName, encodeQualifiedName, nameList, rejectAt, rejectForms } = syntax;
  const words = {
    as: keyword("AS"),
    create: keyword("CREATE"),
    view: keyword("VIEW"),
  };
  /** Forms between CREATE and VIEW, outside the subset. */
  const rejectedModifiers: readonly RejectedForm[] = [
    [phrase("OR REPLACE"), ddlMessages.orReplace],
    [anyOf(keyword("TEMP"), keyword("TEMPORARY")), viewMessages.temporary],
    [keyword("SECURE"), viewMessages.secure],
  ];
  /** Between VIEW and the name. */
  const rejectedNames: readonly RejectedForm[] = [
    [phrase("IF NOT EXISTS"), viewMessages.ifNotExists],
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
          yield* rejectForms(state, rejectedNames);
          const { name, schema } = yield* decodeQualifiedName(names, state);
          const listStart = state.cursor;
          const list = (yield* take(state, columns))?.value;
          yield* need(state, words.as);
          const body = yield* need(state, query);
          const mismatch = list === undefined ? undefined : columnCountError(list, body);
          if (mismatch !== undefined) {
            return yield* rejectAt(listStart, mismatch);
          }
          return finish(state, {
            _tag: "CreateView" as const,
            ...(list === undefined ? {} : { columns: list }),
            name,
            query: body,
            ...(schema === undefined ? {} : { schema }),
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
