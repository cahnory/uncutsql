import { Effect } from "effect";

import type {
  DatabaseSchema,
  SemanticDiagnostic,
  SemanticRelation,
  SemanticSchemaResolution,
  TableIdentity,
} from "@uncutsql/core";

import { defaultNamespace } from "../model/identity.ts";
import { modelEnums, resolveTableColumns, usableExtensionCalls } from "./columns.ts";
import { resolveTableKeys } from "./keys.ts";

const quoted = (identity: TableIdentity) =>
  `${JSON.stringify(identity.schema)}.${JSON.stringify(identity.name)}`;

/**
 * The semantic schema of a PostgreSQL model (ADR 0005): tables with their column facts, keys and
 * foreign keys, views as `unsupported`, and the search-path warning for relations outside `public`.
 */
export const resolveSemanticSchema = (
  schema: DatabaseSchema,
): Effect.Effect<SemanticSchemaResolution> =>
  Effect.sync(() => {
    const { diagnostics: keyDiagnostics, tables } = resolveTableKeys(schema);
    const diagnostics: SemanticDiagnostic[] = [...keyDiagnostics];
    const extensionCalls = usableExtensionCalls(schema);
    const enums = modelEnums(schema);
    const relations = (Array.isArray(schema.tables) ? schema.tables : []).map(
      (table, index): SemanticRelation => {
        // Key resolution returns one entry per structural table in the same order.
        const { foreignKeys, keys } = tables[index]!;
        const resolution = resolveTableColumns(
          table,
          keys,
          extensionCalls,
          enums,
          schema.domains ?? [],
        );
        diagnostics.push(...resolution.diagnostics);
        if (table.identity.schema !== defaultNamespace) {
          const namespace = JSON.stringify(table.identity.schema);
          diagnostics.push({
            code: "postgresql.relation.search-path",
            message: `Generated code addresses ${quoted(table.identity)} by its unqualified name ${JSON.stringify(table.name)}. Put ${namespace} on the connection's search_path, or keep relations used by generated code in ${JSON.stringify(defaultNamespace)}.`,
            severity: "warning",
            subjects: [{ identity: table.identity, kind: "relation" }],
          });
        }
        return {
          ...(table.comment === undefined ? {} : { comment: table.comment }),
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
        code: "postgresql.view.unsupported",
        message: `View ${quoted(view.identity)} will be omitted by consumers that require resolved relations. Use a table declaration for resolved column facts.`,
        severity: "warning",
        subjects: [{ identity: view.identity, kind: "relation" }],
      });
      relations.push({
        ...(view.columns === undefined ? {} : { columnNames: view.columns }),
        ...(view.comment === undefined ? {} : { comment: view.comment }),
        identity: view.identity,
        kind: "view",
        name: view.name,
        status: "unsupported",
      });
    }
    return { diagnostics, schema: { dialect: "postgresql", relations } };
  });
