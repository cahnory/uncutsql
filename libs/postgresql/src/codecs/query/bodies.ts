// The query bodies that are not a SELECT core: `VALUES` and `TABLE`.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  closeParen,
  comma,
  decodeQualifiedName,
  decodeRelationExpr,
  encodeQualifiedName,
  finish,
  need,
  nonEmpty,
  openParen,
  reader,
  take,
  wrapped,
} from "../create-table/clauses.ts";
import { rejectAt } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import type { TableBody, ValuesBody } from "./types.ts";

const words = {
  table: keyword("TABLE"),
  values: keyword("VALUES"),
};

const unequalRows = "VALUES lists must all be the same length";

/** Builds `VALUES (expr [, …]) [, …]`; rows of different lengths are a committed error. */
export const valuesBodyRule = (expression: Codec<Expression>): Codec<ValuesBody> =>
  located(
    "ValuesBody",
    make<ValuesBody>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.values)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "VALUES"));
          }
          const rows: Expression[][] = [];
          do {
            const start = state.cursor;
            yield* need(state, openParen);
            const row: Expression[] = [];
            do {
              row.push(yield* need(state, expression));
            } while ((yield* take(state, comma)) !== undefined);
            yield* need(state, closeParen);
            if (rows.length > 0 && row.length !== rows[0]!.length) {
              return yield* rejectAt(start, `rows of the same length (${unequalRows})`);
            }
            rows.push(row);
          } while ((yield* take(state, comma)) !== undefined);
          return finish(state, { _tag: "ValuesBody" as const, rows });
        }),
      encode: (body) =>
        Effect.gen(function* () {
          const printed: string[] = [];
          for (const row of yield* nonEmpty(body.rows, "VALUES row")) {
            const cells: string[] = [];
            for (const cell of yield* nonEmpty(row, "value in each row")) {
              cells.push(yield* expression.encode(cell));
            }
            if (cells.length !== body.rows[0]!.length) {
              return yield* encodeError(unequalRows);
            }
            printed.push(`(${cells.join(", ")})`);
          }
          return `VALUES ${printed.join(", ")}`;
        }),
    }),
  );

/** Builds `TABLE [ONLY] [schema.]name [*]`. The name is a `TableReference` node, as in FROM. */
export const tableBodyRule = (names: PostgresNames): Codec<TableBody> =>
  located(
    "TableBody",
    make<TableBody>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.table)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "TABLE"));
          }
          const { only, value } = yield* decodeRelationExpr(
            state,
            wrapped(state, "TableReference", decodeQualifiedName(names, state)),
          );
          return finish(state, {
            _tag: "TableBody" as const,
            ...(only ? { only: true as const } : {}),
            relation: {
              _tag: "TableReference" as const,
              ...(value.schema === undefined ? {} : { schema: value.schema }),
              table: value.name,
            },
          });
        }),
      encode: (body) =>
        Effect.gen(function* () {
          const { alias, columnAliases, only, sample, schema, table } = body.relation;
          if ([alias, columnAliases, only, sample].some((part) => part !== undefined)) {
            return yield* encodeError("The table of TABLE has only a name");
          }
          const target = yield* encodeQualifiedName(
            names,
            schema === undefined ? { name: table } : { name: table, schema },
          );
          return `TABLE ${body.only ? "ONLY " : ""}${target}`;
        }),
    }),
  );
