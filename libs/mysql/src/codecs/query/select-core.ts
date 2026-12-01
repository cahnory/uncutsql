import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { finish, need, nonEmpty, outOfScope, reader, take } from "../create-table/clauses.ts";
import type { RejectedForm } from "../create-table/clauses.ts";
import { encodeError } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import type { MysqlSyntax } from "../syntax.ts";
import type { FromItem, ResultColumn, SelectCore } from "./types.ts";

/** The codecs a SELECT core is built from. */
export interface SelectCoreRules {
  readonly expression: Codec<Expression>;
  readonly from: Codec<FromItem>;
  readonly resultColumn: Codec<ResultColumn>;
  readonly syntax: MysqlSyntax;
}

/**
 * Builds `SELECT [ALL | DISTINCT] column [, …] [FROM item] [WHERE expr] [GROUP BY expr [, …]]
 * [HAVING expr]`. A text that does not start with SELECT fails uncommitted; `DISTINCTROW`,
 * `HIGH_PRIORITY`, `STRAIGHT_JOIN`, the `SQL_*` modifiers, `INTO`, `WITH ROLLUP` and `WINDOW`
 * are committed errors.
 */
export const selectCoreRule = ({
  expression,
  from,
  resultColumn,
  syntax: { comma, keyword, phrase, rejectForms },
}: SelectCoreRules): Codec<SelectCore> => {
  const words = {
    all: keyword("ALL"),
    distinct: keyword("DISTINCT"),
    from: keyword("FROM"),
    groupBy: phrase("GROUP BY"),
    having: keyword("HAVING"),
    select: keyword("SELECT"),
    where: keyword("WHERE"),
  };
  /** SELECT modifiers outside the subset, rejected before and after `ALL | DISTINCT`. */
  const rejectedModifiers: readonly RejectedForm[] = [
    outOfScope(keyword("DISTINCTROW"), "DISTINCTROW"),
    outOfScope(keyword("HIGH_PRIORITY"), "HIGH_PRIORITY"),
    outOfScope(keyword("STRAIGHT_JOIN"), "STRAIGHT_JOIN"),
    ...[
      "SQL_SMALL_RESULT",
      "SQL_BIG_RESULT",
      "SQL_BUFFER_RESULT",
      "SQL_NO_CACHE",
      "SQL_CALC_FOUND_ROWS",
    ].map((word) => outOfScope(keyword(word), word)),
  ];
  const into = outOfScope(keyword("INTO"), "SELECT … INTO");
  /** After GROUP BY. */
  const rejectedGroupings: readonly RejectedForm[] = [
    outOfScope(phrase("WITH ROLLUP"), "WITH ROLLUP"),
  ];
  /** Clauses after a core, outside the subset. */
  const rejectedClauses: readonly RejectedForm[] = [into, outOfScope(keyword("WINDOW"), "WINDOW")];
  return located(
    "SelectCore",
    make<SelectCore>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.select)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "SELECT"));
          }
          yield* rejectForms(state, rejectedModifiers);
          const distinct = (yield* take(state, words.distinct)) !== undefined;
          if (!distinct) {
            yield* take(state, words.all);
          }
          yield* rejectForms(state, rejectedModifiers);
          const columns: ResultColumn[] = [];
          do {
            columns.push(yield* need(state, resultColumn));
          } while ((yield* take(state, comma)) !== undefined);
          yield* rejectForms(state, [into]);
          const source =
            (yield* take(state, words.from)) === undefined ? undefined : yield* need(state, from);
          const where =
            (yield* take(state, words.where)) === undefined
              ? undefined
              : yield* need(state, expression);
          let groupBy: Expression[] | undefined;
          if ((yield* take(state, words.groupBy)) !== undefined) {
            groupBy = [];
            do {
              groupBy.push(yield* need(state, expression));
            } while ((yield* take(state, comma)) !== undefined);
            yield* rejectForms(state, rejectedGroupings);
          }
          const having =
            (yield* take(state, words.having)) === undefined
              ? undefined
              : yield* need(state, expression);
          yield* rejectForms(state, rejectedClauses);
          return finish(state, {
            _tag: "SelectCore" as const,
            columns,
            distinct,
            ...(source === undefined ? {} : { from: source }),
            ...(groupBy === undefined ? {} : { groupBy }),
            ...(having === undefined ? {} : { having }),
            ...(where === undefined ? {} : { where }),
          });
        }),
      encode: (core) =>
        Effect.gen(function* () {
          if (typeof core !== "object" || core === null || core._tag !== "SelectCore") {
            return yield* encodeError("Expected a SELECT core");
          }
          const columns: string[] = [];
          for (const column of yield* nonEmpty(core.columns, "result column")) {
            columns.push(yield* resultColumn.encode(column));
          }
          const parts = [
            `SELECT${core.distinct === true ? " DISTINCT" : ""} ${columns.join(", ")}`,
          ];
          if (core.from !== undefined) {
            parts.push(`FROM ${yield* from.encode(core.from)}`);
          }
          if (core.where !== undefined) {
            parts.push(`WHERE ${yield* expression.encode(core.where)}`);
          }
          if (core.groupBy !== undefined) {
            const items: string[] = [];
            for (const item of yield* nonEmpty(core.groupBy, "GROUP BY expression")) {
              items.push(yield* expression.encode(item));
            }
            parts.push(`GROUP BY ${items.join(", ")}`);
          }
          if (core.having !== undefined) {
            parts.push(`HAVING ${yield* expression.encode(core.having)}`);
          }
          return parts.join(" ");
        }),
    }),
  );
};
