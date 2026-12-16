import { Effect } from "effect";

import type {
  DatabaseSchema,
  SemanticDiagnostic,
  SemanticRelation,
  SemanticSchemaResolution,
} from "@uncutsql/core";

import { defaultNamespace } from "../model/identity.ts";
import { resolveTableColumns } from "./columns.ts";
import { quotedRelation, resolveTableKeys } from "./keys.ts";

/**
 * The semantic schema of a DuckDB model (ADR 0015): tables with their column facts, keys and
 * foreign keys, views as `unsupported`, and the search-path warning for relations outside `main`.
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
        if (table.identity.schema !== defaultNamespace) {
          diagnostics.push({
            code: "duckdb.relation.search-path",
            message: `Generated code addresses ${quotedRelation(table.identity)} by its unqualified name ${JSON.stringify(table.name)}, which DuckDB resolves only in schema ${defaultNamespace}. Keep relations used by generated code in ${defaultNamespace}.`,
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
        code: "duckdb.view.unsupported",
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
    return { diagnostics, schema: { dialect: "duckdb", relations } };
  });
