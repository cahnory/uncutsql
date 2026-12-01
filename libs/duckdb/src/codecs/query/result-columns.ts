import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { anyOf, finish, need, reader, take } from "../create-table/clauses.ts";
import type { DdlSyntax, RejectedForm } from "../create-table/clauses.ts";
import { encodeError } from "../expression/members.ts";
import { unsupportedMessages } from "../expression/syntax.ts";
import type { Expression } from "../expression/types.ts";
import { keyword, operator } from "../lexical.ts";
import type { DuckdbNames } from "../lexical.ts";
import type { ResultColumn } from "./types.ts";

/** The codecs a result column is built from. */
export interface ResultColumnRules {
  readonly expression: Codec<Expression>;
  readonly names: DuckdbNames;
  readonly syntax: DdlSyntax;
}

/**
 * Builds one result column: `*`, `table.*` or `expr [[AS] alias]`. A bare alias is a column name;
 * after `AS`, any keyword is a label. `EXCLUDE`, `REPLACE` and `RENAME` after a star are committed
 * errors, as `COLUMNS(…)` is in the expression.
 */
export const resultColumnRule = ({
  expression,
  names,
  syntax: { dot, rejectForms },
}: ResultColumnRules): Codec<ResultColumn> => {
  const star = operator("*");
  const as = keyword("AS");
  const rejectedModifiers: readonly RejectedForm[] = [
    [
      anyOf(keyword("EXCLUDE"), keyword("REPLACE"), keyword("RENAME")),
      unsupportedMessages.starModifier,
    ],
  ];
  return located(
    "ResultColumn",
    make<ResultColumn>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, star)) !== undefined) {
            yield* rejectForms(state, rejectedModifiers);
            return finish(state, { _tag: "AllColumns" as const });
          }
          // `table.*`, tried before the expression, which would read `table.` as a path.
          const probe = reader(cursor);
          const table = yield* take(probe, names.columnId);
          if (
            table !== undefined &&
            (yield* take(probe, dot)) !== undefined &&
            (yield* take(probe, star)) !== undefined
          ) {
            yield* rejectForms(probe, rejectedModifiers);
            return finish(probe, { _tag: "AllColumns" as const, table: table.value });
          }
          const value = yield* take(state, expression);
          if (value === undefined) {
            return yield* Effect.fail(parseError(cursor, "a result column"));
          }
          const alias =
            (yield* take(state, as)) !== undefined
              ? yield* need(state, names.columnLabel)
              : (yield* take(state, names.columnId))?.value;
          return finish(state, {
            _tag: "ExpressionColumn" as const,
            ...(alias === undefined ? {} : { alias }),
            expression: value.value,
          });
        }),
      encode: (column) =>
        Effect.gen(function* () {
          if (typeof column !== "object" || column === null) {
            return yield* encodeError("A result column must be an object");
          }
          switch (column._tag) {
            case "AllColumns":
              return column.table === undefined
                ? "*"
                : `${yield* names.columnId.encode(column.table)}.*`;
            case "ExpressionColumn": {
              const value = yield* expression.encode(column.expression);
              return column.alias === undefined
                ? value
                : `${value} AS ${yield* names.columnId.encode(column.alias)}`;
            }
            default:
              return yield* encodeError(
                `Unknown result column ${String((column as { _tag?: unknown })._tag)}`,
              );
          }
        }),
    }),
  );
};
