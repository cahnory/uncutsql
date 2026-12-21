import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import type { DatabaseIndex, DatabaseTable, DatabaseView } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { Statement } from "../codecs/schema.ts";
import { commentStatements } from "./comment-statements.ts";
import { indexSyntax, withoutAlterOptions } from "./indexes.ts";
import { indexPropertyStatements } from "./tables.ts";
import { viewIndexesOption } from "./views.ts";

/** The indexes of a materialized view, in the order its model keeps them. */
export const viewIndexes = (view: DatabaseView): readonly DatabaseIndex[] => {
  const found = isRecord(view.options) ? view.options[viewIndexesOption] : undefined;
  return Array.isArray(found) ? (found as unknown as readonly DatabaseIndex[]) : [];
};

/**
 * The statements that follow the `CREATE MATERIALIZED VIEW` of a view with indexes (ADR 0061
 * Decision 5.2): each index as the table writer writes it, then its comment, then the `ALTER INDEX`
 * statements that hold the properties no `CREATE INDEX` holds.
 */
export const viewIndexStatements = (
  view: DatabaseView,
): Effect.Effect<readonly Statement[], EncodeError> =>
  Effect.gen(function* () {
    const indexes = viewIndexes(view);
    if (indexes.length === 0) {
      return [];
    }
    const schema = view.identity.schema!;
    const created = yield* Effect.forEach(indexes, (index) =>
      Effect.map(indexSyntax(withoutAlterOptions(index), schema, view.name), (statement) => [
        statement,
        ...commentStatements(index.comment, () => ({
          kind: "INDEX" as const,
          name: index.name,
          schema,
        })),
      ]),
    );
    // `indexPropertyStatements` reads the indexes of a table; a view's are written the same way.
    const holder: DatabaseTable = {
      columns: [],
      constraints: [],
      identity: view.identity,
      indexes,
      name: view.name,
      options: {},
    };
    return [...created.flat(), ...(yield* indexPropertyStatements(holder))];
  });
