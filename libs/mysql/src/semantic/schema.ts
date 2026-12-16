import { Effect } from "effect";

import type {
  DatabaseSchema,
  SemanticDiagnostic,
  SemanticRelation,
  SemanticSchemaResolution,
} from "@uncutsql/core";

import { resolveTableColumns } from "./columns.ts";
import { quotedRelation, resolveTableKeys } from "./keys.ts";

/**
 * The semantic schema of a MySQL model (ADR 0011): tables with their column facts, keys and
 * foreign keys, views as `unsupported`, and the default-database warning for qualified relations.
 */
export const resolveSemanticSchema = (
  schema: DatabaseSchema,
): Effect.Effect<SemanticSchemaResolution> =>
  Effect.sync(() => {
    const { diagnostics: keyDiagnostics, tables } = resolveTableKeys(schema);
    const diagnostics: SemanticDiagnostic[] = [...keyDiagnostics];
    const relations = (Array.isArray(schema.tables) ? schema.tables : []).map(
      (table, index): SemanticRelation => {
        // Key resolution returns one entry per structural table in the same order.
        const { foreignKeys, keys } = tables[index]!;
        const resolution = resolveTableColumns(table, keys);
        diagnostics.push(...resolution.diagnostics);
        const database = table.identity.schema;
        if (database !== undefined) {
          const quotedDatabase = quotedRelation({ name: database });
          diagnostics.push({
            code: "mysql.relation.default-database",
            message: `Generated code addresses ${quotedRelation(table.identity)} by its unqualified name ${quotedRelation({ name: table.name })}, which MySQL resolves in the connection's default database. Connect with ${quotedDatabase} as the default database, or keep relations used by generated code unqualified.`,
            severity: "warning",
            subjects: [{ identity: table.identity, kind: "relation" }],
          });
        }
        return {
          columns: resolution.columns,
          foreignKeys,
          identity: table.identity,
          keys,
          kind: "table",
          name: table.name,
          status: "resolved",
        };
      },
    );

    for (const view of Array.isArray(schema.views) ? schema.views : []) {
      diagnostics.push({
        code: "mysql.view.unsupported",
        message: `View ${quotedRelation(view.identity)} will be omitted by consumers that require resolved relations. Use a table declaration for resolved column facts.`,
        severity: "warning",
        subjects: [{ identity: view.identity, kind: "relation" }],
      });
      relations.push({
        ...(view.columns === undefined ? {} : { columnNames: view.columns }),
        identity: view.identity,
        kind: "view",
        name: view.name,
        status: "unsupported",
      });
    }
    return { diagnostics, schema: { dialect: "mysql", relations } };
  });
