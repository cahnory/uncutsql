// REFRESH MATERIALIZED VIEW (ADR 0061 Decisions 5.3 to 5.5): a data statement that rewrites the
// stored rows of a materialized view.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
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

/** PostgreSQL's 42601 text for `CONCURRENTLY` with `WITH NO DATA`. */
const concurrentlyNoData = "CONCURRENTLY and WITH NO DATA options cannot be used together";

/**
 * `REFRESH MATERIALIZED VIEW [CONCURRENTLY] [schema.]name [WITH [NO] DATA]`. `withData` is `true` for
 * `WITH DATA`, `false` for `WITH NO DATA` and absent when neither is written.
 */
export interface RefreshMaterializedView {
  readonly _tag: "RefreshMaterializedView";
  readonly concurrently?: true;
  readonly name: string;
  readonly schema?: string;
  readonly withData?: boolean;
}

const words = {
  concurrently: keyword("CONCURRENTLY"),
  noData: phrase("WITH NO DATA"),
  refresh: phrase("REFRESH MATERIALIZED VIEW"),
  withData: phrase("WITH DATA"),
};

export const refreshMaterializedViewRule = (names: PostgresNames): Codec<RefreshMaterializedView> =>
  located(
    "RefreshMaterializedView",
    make<RefreshMaterializedView>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.refresh)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "REFRESH MATERIALIZED VIEW"));
          }
          const concurrently = (yield* take(state, words.concurrently)) !== undefined;
          const target = yield* decodeQualifiedName(names, state);
          const noData = yield* peek(state, words.noData);
          if (noData && concurrently) {
            return yield* rejectAt(state.cursor, concurrentlyNoData);
          }
          const data = noData
            ? (yield* take(state, words.noData), false)
            : (yield* take(state, words.withData)) === undefined
              ? undefined
              : true;
          return finish(state, {
            _tag: "RefreshMaterializedView" as const,
            ...target,
            ...(concurrently ? { concurrently: true as const } : {}),
            ...(data === undefined ? {} : { withData: data }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.concurrently !== undefined && value.concurrently !== true) {
            return yield* encodeError("A refresh's concurrently flag is true when present");
          }
          if (value.concurrently === true && value.withData === false) {
            return yield* encodeError(concurrentlyNoData);
          }
          const target = yield* encodeQualifiedName(names, value);
          const concurrently = value.concurrently === true ? "CONCURRENTLY " : "";
          const data =
            value.withData === undefined ? "" : value.withData ? " WITH DATA" : " WITH NO DATA";
          return `REFRESH MATERIALIZED VIEW ${concurrently}${target}${data}`;
        }),
    }),
  );
