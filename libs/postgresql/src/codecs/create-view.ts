import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  columnList,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  phrase,
  reader,
  take,
} from "./create-table/clauses.ts";
import { storageClauseCodecs } from "./create-table/storage-clauses.ts";
import type { StorageParameter } from "./create-table/types.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { resultCount } from "./query/result-count.ts";
import type { Query } from "./query/types.ts";

/**
 * `CREATE [OR REPLACE] [TEMP | TEMPORARY] [RECURSIVE] VIEW [schema.]name [(column [, …])] [WITH
 * (option [, …])] AS query [WITH [CASCADED | LOCAL] CHECK OPTION]`, or `CREATE MATERIALIZED VIEW [IF NOT
 * EXISTS] [schema.]name [(column [, …])] AS query [WITH [NO] DATA]` (ADR 0020 Decision 6).
 * Optional fields are omitted when absent, never `undefined`, so the AST survives a JSON round
 * trip unchanged.
 */
export interface CreateView {
  readonly _tag: "CreateView";
  /** `WITH [CASCADED | LOCAL] CHECK OPTION`, written; the bare form is `CASCADED`. */
  readonly checkOption?: "CASCADED" | "LOCAL";
  /** At least one name when present; always with `recursive`. */
  readonly columns?: readonly string[];
  /** `IF NOT EXISTS`, written; materialized views only. No model meaning. */
  readonly ifNotExists?: true;
  /** `MATERIALIZED`, written. */
  readonly materialized?: true;
  readonly name: string;
  /** `WITH (name [= value], …)`, as written. */
  readonly options?: readonly StorageParameter[];
  /** `OR REPLACE`, written; plain views only. */
  readonly orReplace?: true;
  readonly query: Query;
  /** `RECURSIVE`, written; plain views only, and then `columns` is present. */
  readonly recursive?: true;
  readonly schema?: string;
  /** `TABLESPACE name`, written; materialized views only. */
  readonly tablespace?: string;
  /** `TEMP` or `TEMPORARY`, with or without `GLOBAL` or `LOCAL`; plain views only. */
  readonly temporary?: true;
  /** `USING method`, written; materialized views only. */
  readonly using?: string;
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
  bareCheck: phrase("WITH CHECK OPTION"),
  cascadedCheck: phrase("WITH CASCADED CHECK OPTION"),
  create: keyword("CREATE"),
  global: keyword("GLOBAL"),
  ifNotExists: phrase("IF NOT EXISTS"),
  local: keyword("LOCAL"),
  localCheck: phrase("WITH LOCAL CHECK OPTION"),
  materialized: keyword("MATERIALIZED"),
  orReplace: phrase("OR REPLACE"),
  recursive: keyword("RECURSIVE"),
  temp: keyword("TEMP"),
  temporary: keyword("TEMPORARY"),
  using: keyword("USING"),
  view: keyword("VIEW"),
  withData: phrase("WITH DATA"),
  withNoData: phrase("WITH NO DATA"),
  withOptions: keyword("WITH"),
};

/** The modifiers the statement dispatch skips before `VIEW`; this codec reads each of them. */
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

/** The error text of a column list longer than the query's result columns, if it is. */
const columnCountError = (columns: readonly string[], query: Query): string | undefined => {
  const count = resultCount(query);
  return count === undefined || columns.length <= count
    ? undefined
    : `at most ${count} view column name${count === 1 ? "" : "s"} (the query has ${count} column${count === 1 ? "" : "s"})`;
};

/**
 * Builds `CREATE [MATERIALIZED] VIEW [schema.]name [(column [, …])] AS query` over the grammar's
 * names and query; a plain view also reads `OR REPLACE`, `TEMP`, `RECURSIVE`, `WITH (…)` and the
 * check option, a materialized view `IF NOT EXISTS`, `USING`, `WITH (…)`, `TABLESPACE` (in
 * PostgreSQL's order) and `WITH [NO] DATA`. `RECURSIVE` needs a column list, as in PostgreSQL. A
 * column list longer than the query's result columns is a committed error too, as in PostgreSQL.
 */
export const createViewRule = ({ names, query }: CreateViewRules): Codec<CreateView> => {
  const columns = columnList(names);
  const storage = storageClauseCodecs(names);
  return located(
    "CreateView",
    make<CreateView>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE VIEW"));
          }
          const orReplace = (yield* take(state, words.orReplace)) !== undefined;
          const scoped =
            (yield* take(state, words.global)) !== undefined ||
            (yield* take(state, words.local)) !== undefined;
          const temporary =
            (yield* take(state, words.temporary)) !== undefined ||
            (yield* take(state, words.temp)) !== undefined;
          if (scoped && !temporary) {
            return yield* Effect.fail(parseError(cursor, "CREATE VIEW"));
          }
          const recursive = (yield* take(state, words.recursive)) !== undefined;
          const modified = orReplace || scoped || temporary || recursive;
          const materialized = !modified && (yield* take(state, words.materialized)) !== undefined;
          if ((yield* take(state, words.view)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE VIEW"));
          }
          const ifNotExists = materialized && (yield* take(state, words.ifNotExists)) !== undefined;
          const target = yield* decodeQualifiedName(names, state);
          const listStart = state.cursor;
          const list = recursive
            ? yield* need(state, columns)
            : (yield* take(state, columns))?.value;
          let options: readonly StorageParameter[] | undefined;
          let using: string | undefined;
          let tablespace: string | undefined;
          if (materialized && (yield* take(state, words.using)) !== undefined) {
            using = yield* need(state, names.columnId);
          }
          if ((yield* take(state, words.withOptions)) !== undefined) {
            options = yield* storage.readParameters(state);
          }
          if (materialized) {
            tablespace = yield* storage.readTablespace(state);
          }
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
          const checkOption = materialized
            ? undefined
            : (yield* take(state, words.cascadedCheck)) !== undefined ||
                (yield* take(state, words.bareCheck)) !== undefined
              ? ("CASCADED" as const)
              : (yield* take(state, words.localCheck)) !== undefined
                ? ("LOCAL" as const)
                : undefined;
          const tooLong =
            list === undefined || recursive ? undefined : columnCountError(list, body);
          if (tooLong !== undefined) {
            return yield* rejectAt(listStart, tooLong);
          }
          return finish(state, {
            _tag: "CreateView" as const,
            ...(checkOption === undefined ? {} : { checkOption }),
            ...(list === undefined ? {} : { columns: list }),
            ...(ifNotExists ? { ifNotExists: true as const } : {}),
            ...(materialized ? { materialized: true as const } : {}),
            name: target.name,
            ...(options === undefined ? {} : { options }),
            ...(orReplace ? { orReplace: true as const } : {}),
            query: body,
            ...(recursive ? { recursive: true as const } : {}),
            ...(target.schema === undefined ? {} : { schema: target.schema }),
            ...(tablespace === undefined ? {} : { tablespace }),
            ...(temporary ? { temporary: true as const } : {}),
            ...(using === undefined ? {} : { using }),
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
            value.recursive === true ||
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
          const flags = [value.orReplace, value.temporary, value.recursive];
          if (
            flags.some((flag) => flag !== undefined && (flag !== true || materialized)) ||
            (value.checkOption !== undefined && materialized)
          ) {
            return yield* encodeError(
              "OR REPLACE, TEMPORARY, RECURSIVE and a check option belong to plain views only",
            );
          }
          if ((value.using !== undefined || value.tablespace !== undefined) && !materialized) {
            return yield* encodeError("USING and TABLESPACE belong to materialized views only");
          }
          if (value.recursive === true && value.columns === undefined) {
            return yield* encodeError("A recursive view needs a column list");
          }
          if (
            value.checkOption !== undefined &&
            value.checkOption !== "CASCADED" &&
            value.checkOption !== "LOCAL"
          ) {
            return yield* encodeError("A view's check option is CASCADED or LOCAL");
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
          const kind = `${value.orReplace === true ? "OR REPLACE " : ""}${value.temporary === true ? "TEMPORARY " : ""}${value.recursive === true ? "RECURSIVE " : ""}${materialized ? "MATERIALIZED VIEW" : "VIEW"}`;
          const method =
            value.using === undefined ? "" : ` USING ${yield* names.columnId.encode(value.using)}`;
          const options =
            value.options === undefined
              ? ""
              : ` WITH ${yield* storage.encodeParameters(value.options)}`;
          const space =
            value.tablespace === undefined
              ? ""
              : ` ${yield* storage.encodeTablespace(value.tablespace)}`;
          const check =
            value.checkOption === undefined ? "" : ` WITH ${value.checkOption} CHECK OPTION`;
          const guard = value.ifNotExists === true ? "IF NOT EXISTS " : "";
          const data =
            value.withData === undefined ? "" : value.withData ? " WITH DATA" : " WITH NO DATA";
          return `CREATE ${kind} ${guard}${target}${list}${method}${options}${space} AS ${yield* query.encode(value.query)}${data}${check}`;
        }),
    }),
  );
};
