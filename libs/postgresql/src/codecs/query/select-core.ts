import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  closeParen,
  comma,
  finish,
  need,
  nonEmpty,
  openParen,
  peek,
  phrase,
  reader,
  rejectForms,
  sequence,
  take,
  unsupported,
} from "../create-table/clauses.ts";
import { rejectAt } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import { keyword } from "../lexical.ts";
import type { FromItem, ResultColumn, SelectCore } from "./types.ts";

/** The codecs a SELECT core is built from. */
export interface SelectCoreRules {
  readonly expression: Codec<Expression>;
  readonly from: Codec<FromItem>;
  readonly resultColumn: Codec<ResultColumn>;
}

const words = {
  all: keyword("ALL"),
  distinct: keyword("DISTINCT"),
  from: keyword("FROM"),
  groupBy: phrase("GROUP BY"),
  having: keyword("HAVING"),
  on: keyword("ON"),
  select: keyword("SELECT"),
  where: keyword("WHERE"),
};

/** Grouping forms other than plain expressions, rejected before each GROUP BY item. */
const rejectedGroupings: readonly (readonly [Codec<void>, string])[] = [
  [phrase("GROUPING SETS"), "GROUPING SETS"],
  [sequence("ROLLUP (", [keyword("ROLLUP"), openParen]), "GROUPING SETS (ROLLUP)"],
  [sequence("CUBE (", [keyword("CUBE"), openParen]), "GROUPING SETS (CUBE)"],
  [sequence("()", [openParen, closeParen]), "GROUPING SETS (an empty grouping set)"],
];

/** Clauses after a core, outside the subset. */
const rejectedClauses: readonly (readonly [Codec<void>, string])[] = [
  [keyword("INTO"), "SELECT INTO"],
  [keyword("WINDOW"), "WINDOW"],
];

/**
 * Builds `SELECT [ALL | DISTINCT] [column [, …]] [FROM item] [WHERE expr] [GROUP BY expr [, …]]
 * [HAVING expr]`. A text that does not start with SELECT fails uncommitted; `DISTINCT ON`,
 * grouping sets, `INTO` and `WINDOW` are committed errors.
 */
export const selectCoreRule = ({
  expression,
  from,
  resultColumn,
}: SelectCoreRules): Codec<SelectCore> =>
  located(
    "SelectCore",
    make<SelectCore>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.select)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "SELECT"));
          }
          const distinct = (yield* take(state, words.distinct)) !== undefined;
          if (distinct && (yield* peek(state, words.on))) {
            return yield* rejectAt(state.cursor, unsupported("DISTINCT ON"));
          }
          if (!distinct) {
            yield* take(state, words.all);
          }
          const columns: ResultColumn[] = [];
          // The list may be empty, except after DISTINCT.
          const first = distinct
            ? yield* need(state, resultColumn)
            : (yield* take(state, resultColumn))?.value;
          if (first !== undefined) {
            columns.push(first);
            while ((yield* take(state, comma)) !== undefined) {
              columns.push(yield* need(state, resultColumn));
            }
          }
          yield* rejectForms(state, rejectedClauses);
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
              yield* rejectForms(state, rejectedGroupings);
              groupBy.push(yield* need(state, expression));
            } while ((yield* take(state, comma)) !== undefined);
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
          if (core.distinct === true) {
            yield* nonEmpty(core.columns, "result column");
          }
          for (const column of core.columns) {
            columns.push(yield* resultColumn.encode(column));
          }
          const list = columns.length === 0 ? "" : ` ${columns.join(", ")}`;
          const parts = [`SELECT${core.distinct === true ? " DISTINCT" : ""}${list}`];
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
