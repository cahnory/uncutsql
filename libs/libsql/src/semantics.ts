// libSQL's semantic resolver (ADR 0017 Decision 4): SQLite's, with vector columns as binary.
import { Effect } from "effect";

import { tableKey } from "@uncutsql/core";
import type {
  DatabaseSchema,
  SemanticColumn,
  SemanticRelation,
  SemanticSchemaResolution,
} from "@uncutsql/core";
import { dialect as sqlite } from "@uncutsql/sqlite";

import { isVectorType } from "./vector.ts";

const binary: SemanticColumn["type"]["declared"] = { status: "known", value: { kind: "binary" } };

/**
 * SQLite's resolution, then the declared domain of each column with a vector type (L6) set to
 * `binary`: its values are BLOBs whatever the affinity. The possible values stay SQLite's.
 */
export const resolveSemanticSchema = (
  schema: DatabaseSchema,
): Effect.Effect<SemanticSchemaResolution> =>
  Effect.map(sqlite.resolveSemanticSchema(schema), (resolution) => {
    const types = new Map(
      schema.tables.map((table) => [
        tableKey(table.identity),
        new Map(table.columns.map((column) => [column.key, column.dataType])),
      ]),
    );
    const relations = resolution.schema.relations.map((relation): SemanticRelation => {
      if (relation.kind !== "table" || relation.status !== "resolved") {
        return relation;
      }
      const columns = types.get(tableKey(relation.identity));
      return {
        ...relation,
        columns: relation.columns.map((column) => {
          const type = columns?.get(column.identity.key);
          return typeof type === "string" && isVectorType(type)
            ? { ...column, type: { ...column.type, declared: binary } }
            : column;
        }),
      };
    });
    return { ...resolution, schema: { ...resolution.schema, dialect: "libsql", relations } };
  });
