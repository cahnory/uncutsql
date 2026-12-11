import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  closeParen,
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  nonEmpty,
  openParen,
  phrase,
  reader,
  rejectForms,
  take,
} from "../create-table/clauses.ts";
import { rejectAt } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import type {
  FromItem,
  GroupingElement,
  IntoClause,
  NamedWindow,
  ResultColumn,
  SelectCore,
} from "./types.ts";

/** The codecs a SELECT core is built from. */
export interface SelectCoreRules {
  readonly expression: Codec<Expression>;
  readonly from: Codec<FromItem>;
  readonly grouping: Codec<GroupingElement>;
  readonly names: PostgresNames;
  readonly resultColumn: Codec<ResultColumn>;
  readonly windows: Codec<readonly NamedWindow[]>;
}

const words = {
  all: keyword("ALL"),
  distinct: keyword("DISTINCT"),
  from: keyword("FROM"),
  global: keyword("GLOBAL"),
  groupBy: phrase("GROUP BY"),
  having: keyword("HAVING"),
  into: keyword("INTO"),
  local: keyword("LOCAL"),
  on: keyword("ON"),
  select: keyword("SELECT"),
  table: keyword("TABLE"),
  temp: keyword("TEMP"),
  temporary: keyword("TEMPORARY"),
  unlogged: keyword("UNLOGGED"),
  where: keyword("WHERE"),
  window: keyword("WINDOW"),
};

/** Clauses after a core, outside the subset. */
const rejectedClauses: readonly (readonly [Codec<void>, string])[] = [
  [keyword("INTO"), "SELECT INTO"],
];

/**
 * Builds the SELECT core of `SelectCore`. A text that does not start with SELECT fails
 * uncommitted; `INTO` is a committed error.
 */
export const selectCoreRule = ({
  expression,
  from,
  grouping,
  names,
  resultColumn,
  windows,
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
          let distinctOn: Expression[] | undefined;
          if (distinct && (yield* take(state, words.on)) !== undefined) {
            yield* need(state, openParen);
            distinctOn = [];
            do {
              distinctOn.push(yield* need(state, expression));
            } while ((yield* take(state, comma)) !== undefined);
            yield* need(state, closeParen);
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
          let into: IntoClause | undefined;
          if ((yield* take(state, words.into)) !== undefined) {
            const scoped =
              (yield* take(state, words.global)) !== undefined ||
              (yield* take(state, words.local)) !== undefined;
            const persistence =
              (yield* take(state, words.temp)) !== undefined
                ? ("TEMP" as const)
                : (yield* take(state, words.temporary)) !== undefined
                  ? ("TEMPORARY" as const)
                  : !scoped && (yield* take(state, words.unlogged)) !== undefined
                    ? ("UNLOGGED" as const)
                    : undefined;
            if (scoped && persistence === undefined) {
              return yield* rejectAt(state.cursor, "TEMPORARY or TEMP");
            }
            yield* take(state, words.table);
            const target = yield* decodeQualifiedName(names, state);
            into = {
              name: target.name,
              ...(persistence === undefined ? {} : { persistence }),
              ...(target.schema === undefined ? {} : { schema: target.schema }),
            };
          }
          const source =
            (yield* take(state, words.from)) === undefined ? undefined : yield* need(state, from);
          const where =
            (yield* take(state, words.where)) === undefined
              ? undefined
              : yield* need(state, expression);
          let groupBy: GroupingElement[] | undefined;
          let groupByDistinct = false;
          if ((yield* take(state, words.groupBy)) !== undefined) {
            groupByDistinct = (yield* take(state, words.distinct)) !== undefined;
            if (!groupByDistinct) {
              yield* take(state, words.all);
            }
            groupBy = [];
            do {
              groupBy.push(yield* need(state, grouping));
            } while ((yield* take(state, comma)) !== undefined);
          }
          const having =
            (yield* take(state, words.having)) === undefined
              ? undefined
              : yield* need(state, expression);
          const named =
            (yield* take(state, words.window)) === undefined
              ? undefined
              : yield* need(state, windows);
          yield* rejectForms(state, rejectedClauses);
          return finish(state, {
            _tag: "SelectCore" as const,
            columns,
            distinct,
            ...(distinctOn === undefined ? {} : { distinctOn }),
            ...(source === undefined ? {} : { from: source }),
            ...(groupBy === undefined ? {} : { groupBy }),
            ...(groupByDistinct ? { groupByDistinct: true as const } : {}),
            ...(having === undefined ? {} : { having }),
            ...(into === undefined ? {} : { into }),
            ...(where === undefined ? {} : { where }),
            ...(named === undefined ? {} : { windows: named }),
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
          let quantifier = core.distinct === true ? " DISTINCT" : "";
          if (core.distinctOn !== undefined) {
            if (core.distinct !== true) {
              return yield* encodeError("DISTINCT ON needs a DISTINCT select");
            }
            const on: string[] = [];
            for (const item of yield* nonEmpty(core.distinctOn, "DISTINCT ON expression")) {
              on.push(yield* expression.encode(item));
            }
            quantifier += ` ON (${on.join(", ")})`;
          }
          const parts = [`SELECT${quantifier}${list}`];
          if (core.into !== undefined) {
            const { name, persistence, schema } = core.into;
            const target = yield* encodeQualifiedName(
              names,
              schema === undefined ? { name } : { name, schema },
            );
            parts.push(`INTO ${persistence === undefined ? "" : `${persistence} `}${target}`);
          }
          if (core.from !== undefined) {
            parts.push(`FROM ${yield* from.encode(core.from)}`);
          }
          if (core.where !== undefined) {
            parts.push(`WHERE ${yield* expression.encode(core.where)}`);
          }
          if (core.groupBy !== undefined) {
            const items: string[] = [];
            for (const item of yield* nonEmpty(core.groupBy, "GROUP BY element")) {
              items.push(yield* grouping.encode(item));
            }
            const distinctly = core.groupByDistinct === true ? "DISTINCT " : "";
            parts.push(`GROUP BY ${distinctly}${items.join(", ")}`);
          } else if (core.groupByDistinct !== undefined) {
            return yield* encodeError("GROUP BY DISTINCT needs a GROUP BY element");
          }
          if (core.having !== undefined) {
            parts.push(`HAVING ${yield* expression.encode(core.having)}`);
          }
          if (core.windows !== undefined) {
            parts.push(`WINDOW ${yield* windows.encode(core.windows)}`);
          }
          return parts.join(" ");
        }),
    }),
  );
