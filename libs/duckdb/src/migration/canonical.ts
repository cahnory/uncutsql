import { Effect } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import type { ParseError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseSchema,
  DatabaseTable,
  DatabaseView,
  SchemaValue,
} from "@uncutsql/core";

import { fromDatabaseSchema } from "../database.ts";
import { typeName } from "../grammar.ts";
import { trivia } from "../lexer/trivia.ts";
import { toDataType } from "../model/data-type.ts";
import type { DuckdbDataType } from "../model/data-type.ts";
import { foldKey } from "../model/names.ts";
import { reservedPrefix } from "./lower.ts";
import { MigrationPlanError } from "./plan.ts";
import type { MigrationDiagnostic } from "./plan.ts";

/*
 * The canonical model of ADR 0014 Decision 7, item 1: what DuckDB's catalog states unambiguously,
 * for comparing a declared model with a live database. DuckDB renders expressions in its own form
 * (fact 11), so expressions are reduced to presence or to the columns they read.
 */

const typeDocument = document(typeName, trivia);

/**
 * The model value of a `duckdb_columns().data_type` text, read by the type-name codec. P8 and
 * native item 6 make that text equal to the formatted model type.
 */
export const liveDataType = (text: string): Effect.Effect<DuckdbDataType, ParseError> =>
  Effect.map(typeDocument.decode(text), toDataType);

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const strings = (value: SchemaValue | undefined): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/**
 * The columns of `table` an expression model reads: the first part of a column reference, or the
 * second when the first names the table, as `constraint_column_names` reports them, sorted.
 */
const readColumns = (expression: SchemaValue, table: DatabaseTable): readonly string[] => {
  const columns = new Set(table.columns.map((column) => column.key));
  const found = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (isRecord(node)) {
      if (node["_tag"] === "ColumnReference" && Array.isArray(node["path"])) {
        const path = (node["path"] as readonly unknown[]).map(String);
        const column = columns.has(path[0]!)
          ? path[0]
          : path.length > 1 && path[0] === table.identity.name
            ? path[1]
            : undefined;
        if (column !== undefined && columns.has(column)) {
          found.add(column);
        }
      }
      Object.values(node).forEach(visit);
    }
  };
  visit(expression);
  return [...found].toSorted(byText);
};

/** `NotNull`, then `Default` and `Generated` reduced to their presence. */
const canonicalColumn = (column: DatabaseColumn): DatabaseColumn => {
  const has = (kind: string) => column.constraints.some((item) => item.kind === kind);
  return {
    constraints: ["NotNull", "Default", "Generated"]
      .filter(has)
      .map((kind) => ({ kind, properties: {} })),
    dataType: column.dataType,
    key: column.key,
    name: column.name,
  };
};

/** The physical constraint set, `Check` reduced to the columns it reads, sorted. */
const canonicalConstraints = (table: DatabaseTable): readonly Constraint[] =>
  table.constraints
    .map((item): Constraint => {
      const { properties } = item;
      switch (item.kind) {
        case "Check":
          return {
            kind: "Check",
            properties: { columns: readColumns(properties["expression"] ?? null, table) },
          };
        case "ForeignKey":
          return {
            kind: "ForeignKey",
            properties: {
              columns: strings(properties["columns"]),
              referencedColumns: strings(properties["referencedColumns"]),
              schema: properties["schema"] ?? null,
              table: properties["table"] ?? null,
            },
          };
        default:
          return { kind: item.kind, properties: { columns: strings(properties["columns"]) } };
      }
    })
    .map((item) => [JSON.stringify([item.kind, item.properties]), item] as const)
    .toSorted(([left], [right]) => byText(left, right))
    .map(([, item]) => item);

/** An index with each term reduced to its column or `{ expression: null }`. */
const canonicalIndex = (index: DatabaseIndex): DatabaseIndex => ({
  key: index.key,
  name: index.name,
  terms: index.terms.map((term) =>
    isRecord(term) && typeof term["column"] === "string"
      ? { column: term["column"] }
      : { expression: null },
  ),
  unique: index.unique,
  where: null,
});

const canonicalTable = (table: DatabaseTable): DatabaseTable => {
  const indexes = (table.indexes ?? [])
    .map(canonicalIndex)
    .toSorted((left, right) => byText(left.key, right.key));
  return {
    columns: table.columns.map(canonicalColumn),
    constraints: canonicalConstraints(table),
    identity: { name: table.identity.name, schema: table.identity.schema! },
    ...(indexes.length ? { indexes } : {}),
    name: table.name,
    options: {},
  };
};

const canonicalView = (view: DatabaseView): DatabaseView => ({
  identity: { name: view.identity.name, schema: view.identity.schema! },
  name: view.name,
  query: null,
});

/**
 * The canonical form of a DuckDB model, which keeps only what the catalog states unambiguously
 * (ADR 0014 Decision 7):
 *
 * - namespaces as declared, sorted by key, `main` included with `duckdb:predefined`;
 * - tables sorted by identity, with columns in order and their `DuckdbDataType`;
 * - per column, in this order: `NotNull` (explicit or implied by the primary key), `Default`
 *   (presence only; `DEFAULT NULL` is present) and `Generated` (presence only);
 * - the physical constraint set, sorted: keys and foreign keys keep their columns, target and
 *   referenced columns, and each `Check` is reduced to the sorted columns it reads;
 * - indexes sorted by key, with `unique`, each term reduced to its column or
 *   `{ expression: null }`;
 * - views reduced to their identity and name, with `query: null`.
 *
 * The model is checked with `fromDatabaseSchema` first, so values the subset cannot write fail
 * with `EncodeError`; a name with the reserved `__uncutsql_` prefix fails with
 * `MigrationPlanError`. `fromDatabaseSchema` refuses canonical models: they are for comparison
 * only.
 */
export const canonicalDatabaseSchema = (
  model: DatabaseSchema,
): Effect.Effect<DatabaseSchema, EncodeError | MigrationPlanError> =>
  Effect.gen(function* () {
    yield* fromDatabaseSchema(model).pipe(
      Effect.mapError((error) =>
        error instanceof EncodeError ? error : new EncodeError({ message: error.message }),
      ),
    );
    const diagnostics: MigrationDiagnostic[] = [];
    const reserved = (name: string) => foldKey(name).startsWith(reservedPrefix);
    const report = (kind: string, name: string, table: MigrationDiagnostic["table"]) =>
      diagnostics.push({
        code: "ReservedName",
        message: `${kind} ${JSON.stringify(name)} starts with ${reservedPrefix}, which uncutsql reserves for its history table and rebuild copies; rename the object`,
        ...(table === undefined ? {} : { table }),
      });
    for (const namespace of model.namespaces ?? []) {
      if (reserved(namespace.name)) {
        report("Schema", namespace.name, { name: namespace.identity.name });
      }
    }
    for (const relation of [...model.tables, ...(model.views ?? [])]) {
      if (reserved(relation.name)) {
        report("Relation", relation.name, relation.identity);
      }
    }
    for (const table of model.tables) {
      for (const item of [...table.columns, ...(table.indexes ?? [])]) {
        if (reserved(item.name)) {
          report("Column or index", item.name, table.identity);
        }
      }
    }
    if (diagnostics.length) {
      return yield* Effect.fail(new MigrationPlanError({ diagnostics }));
    }
    const namespaces = (model.namespaces ?? []).toSorted((left, right) =>
      byText(left.identity.name, right.identity.name),
    );
    const tables = model.tables
      .map(canonicalTable)
      .toSorted((left, right) => byText(tableKey(left.identity), tableKey(right.identity)));
    const views = (model.views ?? [])
      .map(canonicalView)
      .toSorted((left, right) => byText(tableKey(left.identity), tableKey(right.identity)));
    return { namespaces, tables, ...(views.length ? { views } : {}) };
  });
