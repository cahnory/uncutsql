// Population of materialized views in replay (ADR 0061 Decisions 5.3 to 5.5): the reads PostgreSQL
// refuses on a view that has no data, and what `REFRESH … CONCURRENTLY` needs.
import { tableKey } from "@uncutsql/core";
import type { DatabaseView, TableIdentity } from "@uncutsql/core";

import type { Expression } from "../codecs/expression/types.ts";
import type { Refusal, Structure } from "./alterations.ts";
import { termColumn } from "./indexes.ts";
import { isMaterialized, queryRelations } from "./views.ts";

/** PostgreSQL's 55000 message and hint for a read of a materialized view without data. */
export const notPopulated = (name: string): string =>
  `materialized view "${name}" has not been populated. Use the REFRESH MATERIALIZED VIEW command.`;

/**
 * The first materialized view `node`, a resolved statement or query, reads that replay knows
 * unpopulated, directly or through plain views (a materialized view is read as stored). `node` is
 * the query a statement runs: nothing else of it reads.
 */
export const unpopulatedRead = (
  state: Pick<Structure, "unpopulated" | "views">,
  node: unknown,
): TableIdentity | undefined => {
  const { unpopulated, views } = state;
  if (unpopulated === undefined || unpopulated.size === 0) {
    return undefined;
  }
  const seen = new Set<string>();
  const find = (read: unknown): TableIdentity | undefined => {
    for (const relation of queryRelations(read)) {
      const key = tableKey(relation);
      const view: DatabaseView | undefined = views.get(key);
      if (view === undefined) {
        continue;
      }
      if (isMaterialized(view)) {
        if (unpopulated.has(key)) {
          return relation;
        }
      } else if (!seen.has(key)) {
        seen.add(key);
        const found = find(view.query);
        if (found !== undefined) {
          return found;
        }
      }
    }
    return undefined;
  };
  return find(node);
};

/**
 * Why `REFRESH MATERIALIZED VIEW CONCURRENTLY` of the view `key` is refused: it needs data and a
 * unique index on plain columns without `WHERE` (PostgreSQL `matview.c`; 0A000 and 55000).
 */
export const concurrentlyRefusal = (
  state: Pick<Structure, "tableIndexes" | "unpopulated">,
  key: string,
  identity: TableIdentity,
): Refusal | undefined => {
  if (state.unpopulated?.has(key) === true) {
    return {
      code: "IncompatibleChange",
      reason: "CONCURRENTLY cannot be used when the materialized view is not populated",
    };
  }
  const usable = (state.tableIndexes.get(key) ?? []).some(
    (index) =>
      index.unique &&
      index.where === null &&
      index.terms.length > 0 &&
      index.terms.every(
        (term) =>
          termColumn((term as unknown as { readonly expression: Expression }).expression) !==
          undefined,
      ),
  );
  return usable
    ? undefined
    : {
        code: "IncompatibleChange",
        reason: `cannot refresh materialized view "${identity.schema}.${identity.name}" concurrently. Create a unique index with no WHERE clause on one or more columns of the materialized view.`,
      };
};
