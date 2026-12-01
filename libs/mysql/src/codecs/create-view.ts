import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { encodeTableName, finish, need, outOfScope, reader, take } from "./create-table/clauses.ts";
import type { RejectedForm } from "./create-table/clauses.ts";
import { encodeError } from "./expression/members.ts";
import type { MysqlNames } from "./lexical.ts";
import type { Query, QueryBody } from "./query/types.ts";
import type { MysqlSyntax } from "./syntax.ts";

/** `WITH [CASCADED | LOCAL] CHECK OPTION` as written: `level` is absent for a bare one. */
export interface ViewCheckOption {
  readonly level?: "CASCADED" | "LOCAL";
}

/**
 * `CREATE [SQL SECURITY {DEFINER | INVOKER}] VIEW [db.]name [(column [, …])] AS query
 * [WITH [CASCADED | LOCAL] CHECK OPTION]` (ADR 0020 Decision 4). Optional fields are omitted when
 * absent, never `undefined`, so the AST survives a JSON round trip unchanged.
 */
export interface CreateView {
  readonly _tag: "CreateView";
  /** The check option, present exactly when written. */
  readonly checkOption?: ViewCheckOption;
  /** At least one name when present. */
  readonly columns?: readonly string[];
  /** The view's database qualifier. */
  readonly database?: string;
  readonly name: string;
  readonly query: Query;
  /** `SQL SECURITY`, present exactly when written. */
  readonly security?: "DEFINER" | "INVOKER";
}

/** The codecs CREATE VIEW is built from. */
export interface CreateViewRules {
  readonly names: MysqlNames;
  readonly query: Codec<Query>;
  readonly syntax: MysqlSyntax;
}

/**
 * The words the statement dispatch reads after `CREATE` for this codec, which rejects
 * `ALGORITHM = …` and `DEFINER = …` and reads `SQL SECURITY`: they are keywords so that a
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
 * Builds `CREATE [SQL SECURITY {DEFINER | INVOKER}] VIEW [db.]name [(column [, …])] AS query
 * [WITH [CASCADED | LOCAL] CHECK OPTION]` over the grammar's names and query, keeping the
 * characteristics as written. `OR REPLACE`, `ALGORITHM` and `DEFINER` are committed errors. A
 * column list whose length differs from the query's result columns is a committed error too, as
 * in MySQL.
 */
export const createViewRule = ({ names, query, syntax }: CreateViewRules): Codec<CreateView> => {
  const { decodeTableName, keyword, nameList, phrase, rejectAt, rejectForms } = syntax;
  const words = {
    as: keyword("AS"),
    cascaded: keyword("CASCADED"),
    checkOption: phrase("CHECK OPTION"),
    create: keyword("CREATE"),
    definer: keyword("DEFINER"),
    invoker: keyword("INVOKER"),
    local: keyword("LOCAL"),
    sqlSecurity: phrase("SQL SECURITY"),
    view: keyword("VIEW"),
    with: keyword("WITH"),
  };
  /** Forms between CREATE and VIEW, outside the subset. */
  const rejectedModifiers: readonly RejectedForm[] = [
    outOfScope(phrase("OR REPLACE"), "OR REPLACE"),
    outOfScope(keyword("ALGORITHM"), "ALGORITHM"),
    outOfScope(words.definer, "DEFINER"),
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
          let security: CreateView["security"];
          if ((yield* take(state, words.sqlSecurity)) !== undefined) {
            if ((yield* take(state, words.definer)) !== undefined) {
              security = "DEFINER";
            } else if ((yield* take(state, words.invoker)) !== undefined) {
              security = "INVOKER";
            } else {
              return yield* rejectAt(state.cursor, "DEFINER or INVOKER");
            }
          }
          if ((yield* take(state, words.view)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE VIEW"));
          }
          const { database, name } = yield* decodeTableName(names, state);
          const listStart = state.cursor;
          const list = (yield* take(state, columns))?.value;
          yield* need(state, words.as);
          const body = yield* need(state, query);
          let checkOption: ViewCheckOption | undefined;
          if ((yield* take(state, words.with)) !== undefined) {
            const level =
              (yield* take(state, words.cascaded)) !== undefined
                ? ("CASCADED" as const)
                : (yield* take(state, words.local)) !== undefined
                  ? ("LOCAL" as const)
                  : undefined;
            yield* need(state, words.checkOption);
            checkOption = level === undefined ? {} : { level };
          }
          const mismatch = list === undefined ? undefined : columnCountError(list, body);
          if (mismatch !== undefined) {
            return yield* rejectAt(listStart, mismatch);
          }
          return finish(state, {
            _tag: "CreateView" as const,
            ...(checkOption === undefined ? {} : { checkOption }),
            ...(list === undefined ? {} : { columns: list }),
            ...(database === undefined ? {} : { database }),
            name,
            query: body,
            ...(security === undefined ? {} : { security }),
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
          const security: unknown = value.security;
          if (security !== undefined && security !== "DEFINER" && security !== "INVOKER") {
            return yield* encodeError("SQL SECURITY must be DEFINER or INVOKER");
          }
          const checkOption: unknown = value.checkOption;
          const level =
            typeof checkOption === "object" && checkOption !== null && !Array.isArray(checkOption)
              ? (checkOption as { readonly level?: unknown }).level
              : null;
          if (
            checkOption !== undefined &&
            (level === null ||
              (level !== undefined && level !== "CASCADED" && level !== "LOCAL") ||
              Object.keys(checkOption as object).some((key) => key !== "level"))
          ) {
            return yield* encodeError("A check option level must be CASCADED or LOCAL");
          }
          const list =
            value.columns === undefined ? "" : ` ${yield* columns.encode(value.columns)}`;
          const head = security === undefined ? "CREATE" : `CREATE SQL SECURITY ${security}`;
          const tail =
            checkOption === undefined
              ? ""
              : level === undefined
                ? " WITH CHECK OPTION"
                : ` WITH ${level as string} CHECK OPTION`;
          return `${head} VIEW ${target}${list} AS ${yield* query.encode(value.query)}${tail}`;
        }),
    }),
  );
};
