import { Effect } from "effect";

import { encodeError, located, make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { encodeTableName, finish, reader, take } from "./create-table/clauses.ts";
import type { TableName } from "./create-table/clauses.ts";
import type { MysqlNames } from "./lexical.ts";
import type { MysqlSyntax } from "./syntax.ts";
import { notSupportedYet, refuseUnread } from "./unsupported.ts";

/**
 * `TRUNCATE [TABLE] name` — a data statement of the restricted internal MYF-05 slice. It is not
 * part of the public `Statement` union: the public grammar keeps rejecting TRUNCATE, and only the
 * internal replay of `data-replay.ts` reads this codec.
 */
export interface Truncate {
  readonly _tag: "Truncate";
  readonly table: TableName;
}

/**
 * `DELETE FROM name` — the unfiltered single-table delete of the same restricted internal slice,
 * with the same relation to the public grammar: the public grammar keeps rejecting DELETE, and
 * only the internal replay reads this codec.
 */
export interface Delete {
  readonly _tag: "Delete";
  readonly table: TableName;
}

/** The internal data statements, disjoint from the public `Statement` union. */
export type DataStatement = Truncate | Delete;

/** The codecs the data statement rules are built from. */
export interface DataStatementRules {
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
}

/**
 * Any unquoted word after a target, detected only for a refusal: a refused trailing form is never
 * written, so its encoder fails rather than inventing a spelling.
 */
const trailingWord = (syntax: MysqlSyntax, what: string): Codec<void> =>
  make<void>({
    decode: (cursor) =>
      Effect.map(syntax.word.decode(cursor), (found) => read(undefined, found.next, found.nodes)),
    encode: () => encodeError(`${what} is not supported yet`),
  });

/**
 * Builds `TRUNCATE [TABLE] [db.]name`, written canonically as `TRUNCATE TABLE [db.]name`. The verb
 * not matching fails uncommitted and reads nothing, so the internal wrapper of `data-replay.ts`
 * delegates to the public grammar from the original cursor; once the verb matches, a missing name,
 * a list of targets and any trailing form are committed refusals.
 */
export const truncateRule = ({ names, syntax }: DataStatementRules): Codec<Truncate> => {
  const verb = syntax.keyword("TRUNCATE");
  const object = syntax.keyword("TABLE");
  return located(
    "Truncate",
    make<Truncate>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const start = state.cursor;
          if ((yield* take(state, verb)) === undefined) {
            return yield* Effect.fail(parseError(start, "TRUNCATE"));
          }
          yield* take(state, object);
          const table = yield* syntax.decodeTableName(names, state);
          yield* refuseUnread(syntax, state, [
            [syntax.comma, "TRUNCATE with several tables"],
            [
              trailingWord(syntax, "TRUNCATE with a trailing form"),
              "TRUNCATE with a trailing form",
            ],
          ]);
          return finish(state, { _tag: "Truncate", table });
        }),
      encode: (value) =>
        Effect.map(encodeTableName(names, value.table), (name) => `TRUNCATE TABLE ${name}`),
    }),
  );
};

/**
 * Builds `DELETE FROM [db.]name`, written canonically as `DELETE FROM [db.]name` — the only delete
 * form of the slice: unfiltered, single-table, without alias. The verb not matching fails
 * uncommitted and reads nothing; once DELETE matches, a missing FROM or name, a modifier, an
 * alias or several tables, and every trailing form — WHERE, ORDER BY, LIMIT, USING, PARTITION
 * included — are committed refusals that never fall back to the public grammar, so a filtered
 * delete never parses as a prefix emitting a Total flow.
 */
export const deleteRule = ({ names, syntax }: DataStatementRules): Codec<Delete> => {
  const verb = syntax.keyword("DELETE");
  const from = syntax.keyword("FROM");
  return located(
    "Delete",
    make<Delete>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const start = state.cursor;
          if ((yield* take(state, verb)) === undefined) {
            return yield* Effect.fail(parseError(start, "DELETE"));
          }
          yield* refuseUnread(syntax, state, [
            [syntax.keyword("IGNORE"), "DELETE IGNORE"],
            [syntax.keyword("LOW_PRIORITY"), "DELETE LOW_PRIORITY"],
            [syntax.keyword("QUICK"), "DELETE QUICK"],
          ]);
          if ((yield* take(state, from)) === undefined) {
            // No FROM where the single-table target must follow: an alias or multi-table list,
            // or nothing at all.
            const at = (yield* syntax.trivia.decode(state.cursor)).next;
            return yield* Effect.fail(
              notSupportedYet(at, "DELETE with an alias, several tables or no FROM"),
            );
          }
          const table = yield* syntax.decodeTableName(names, state);
          yield* refuseUnread(syntax, state, [
            [syntax.comma, "DELETE with several tables"],
            [trailingWord(syntax, "DELETE with a trailing form"), "DELETE with a trailing form"],
          ]);
          return finish(state, { _tag: "Delete", table });
        }),
      encode: (value) =>
        Effect.map(encodeTableName(names, value.table), (name) => `DELETE FROM ${name}`),
    }),
  );
};
