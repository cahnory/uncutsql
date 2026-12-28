import { Effect } from "effect";

import type {
  DatabaseSchema,
  SemanticRelation,
  SemanticSchemaResolution,
  TableIdentity,
} from "@uncutsql/core";

import { resolveTableColumns } from "./semantic-columns.ts";
import { resolveTableKeys } from "./semantic-keys.ts";
import { resolveVirtualTable } from "./semantic-virtual-tables.ts";

const qualifiedName = (identity: TableIdentity, name: string) =>
  `${JSON.stringify(identity.catalog ?? "main")}.${JSON.stringify(name)}`;

export const resolveSemanticSchema = (
  schema: DatabaseSchema,
): Effect.Effect<SemanticSchemaResolution> =>
  Effect.sync(() => {
    const { diagnostics: keyDiagnostics, tables } = resolveTableKeys(schema);
    const diagnostics = [...keyDiagnostics];
    const relations = schema.tables.map((table, index): SemanticRelation => {
      // Key resolution returns one entry per structural table in the same order.
      const { foreignKeys, keys } = tables[index]!;
      const columns = resolveTableColumns(table, keys);
      if (table.options["sqlite:STRICT"] === true) {
        for (const column of columns) {
          if (column.type.enforcement.status === "unknown") {
            const name = `${qualifiedName(table.identity, table.name)}.${JSON.stringify(column.name)}`;
            diagnostics.push({
              code: "sqlite.strict.invalid-type",
              message: `Column ${name} has a missing or invalid STRICT type declaration. Declare INT, INTEGER, REAL, TEXT, BLOB or ANY without type parameters.`,
              severity: "error",
              subjects: [{ identity: column.identity, kind: "column" }],
            });
          }
        }
      }
      return {
        columns,
        foreignKeys,
        identity: table.identity,
        keys,
        kind: "table",
        name: table.name,
        status: "resolved",
      };
    });

    for (const table of schema.virtualTables ?? []) {
      const facts = resolveVirtualTable(table);
      const relation = {
        identity: table.identity,
        kind: "virtualTable",
        name: table.name,
      } as const;
      if (facts === undefined) {
        diagnostics.push({
          code: "sqlite.virtual-table.unsupported",
          message: `Virtual table ${qualifiedName(table.identity, table.name)} will be omitted by consumers that require resolved relations: the columns of module ${JSON.stringify(table.module)} are not known.`,
          severity: "warning",
          subjects: [{ identity: table.identity, kind: "relation" }],
        });
        relations.push({ ...relation, status: "unsupported" });
        continue;
      }
      const { columns, hiddenColumns, keys } = facts;
      relations.push({
        ...relation,
        columns,
        foreignKeys: [],
        ...(hiddenColumns.length ? { hiddenColumns } : {}),
        keys,
        status: "resolved",
      });
    }

    for (const view of schema.views ?? []) {
      diagnostics.push({
        code: "sqlite.view.unsupported",
        message: `View ${qualifiedName(view.identity, view.name)} will be omitted by consumers that require resolved relations. Use a table declaration for resolved column facts.`,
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
    return { diagnostics, schema: { dialect: "sqlite", relations } };
  });
