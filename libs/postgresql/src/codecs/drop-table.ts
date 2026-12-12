import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  peek,
  phrase,
  reader,
  take,
} from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** `[schema.]name` of a dropped table. */
export interface DroppedTable {
  readonly name: string;
  readonly schema?: string;
}

/** `DROP TABLE [IF EXISTS] [schema.]table [, …] [RESTRICT]` (ADR 0036, ADR 0056 Decision 9). */
export interface DropTable {
  readonly _tag: "DropTable";
  /** `IF EXISTS`, written: a missing table is skipped. */
  readonly ifExists?: true;
  /** At least one table, in written order. */
  readonly tables: readonly DroppedTable[];
}

const words = {
  cascade: keyword("CASCADE"),
  drop: keyword("DROP"),
  ifExists: phrase("IF EXISTS"),
  restrict: keyword("RESTRICT"),
  table: keyword("TABLE"),
};

const notYet = (what: string): string => `supported syntax (${what} is not supported yet)`;

/** Builds `DROP TABLE`. `IF EXISTS`, `CASCADE` and `RESTRICT` are committed errors. */
export const dropTableRule = (names: PostgresNames): Codec<DropTable> =>
  located(
    "DropTable",
    make<DropTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.table)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP TABLE"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const tables: DroppedTable[] = [yield* decodeQualifiedName(names, state)];
          while ((yield* take(state, comma)) !== undefined) {
            tables.push(yield* decodeQualifiedName(names, state));
          }
          if (yield* peek(state, words.cascade)) {
            return yield* rejectAt(state.cursor, notYet("DROP TABLE … CASCADE"));
          }
          // RESTRICT is the default behavior: it is read and not kept.
          yield* take(state, words.restrict);
          return finish(state, {
            _tag: "DropTable" as const,
            ...(ifExists ? { ifExists: true as const } : {}),
            tables,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.tables) || value.tables.length === 0) {
            return yield* encodeError("A DROP TABLE names at least one table");
          }
          if (value.ifExists !== undefined && value.ifExists !== true) {
            return yield* encodeError("A table drop's ifExists flag is true when present");
          }
          const written = yield* Effect.forEach(value.tables as readonly DroppedTable[], (item) =>
            encodeQualifiedName(names, item),
          );
          return `DROP TABLE ${value.ifExists === true ? "IF EXISTS " : ""}${written.join(", ")}`;
        }),
    }),
  );
