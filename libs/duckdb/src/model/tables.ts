import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type { Constraint, DatabaseColumn, DatabaseTable, TableIdentity } from "@uncutsql/core";

import type {
  ColumnDefinition,
  CreateTable,
  ForeignKeyConstraint,
  TableConstraint,
} from "../codecs/create-table/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import {
  checkModel,
  columnAttributes,
  defaultModel,
  expressionModel,
  foreignKeyModel,
  generatedModel,
  keyModel,
  notNullModel,
  sequenceCalls,
  sequenceMessage,
  tableConstraintSyntax,
} from "./constraints.ts";
import { fromDataType, toDataType } from "./data-type.ts";
import { foldKey } from "./names.ts";

/** Reports a diagnostic on the table being mapped, optionally on one of its columns. */
export type Report = (code: string, message: string, column?: string) => void;

/** A foreign key before its target is resolved, as written. */
interface PendingForeignKey {
  readonly columns: readonly string[];
  readonly referencedColumns?: readonly string[];
  readonly schema?: string;
  readonly table: string;
}

/** The primary-key or unique column keys of a table's constraints. */
const keysOf = (constraints: readonly Constraint[]): readonly (readonly string[])[] =>
  constraints
    .filter((item) => item.kind === "PrimaryKey" || item.kind === "Unique")
    .map((item) => item.properties["columns"] as readonly string[]);

const primaryKeyOf = (constraints: readonly Constraint[]): readonly string[] | undefined =>
  constraints.find((item) => item.kind === "PrimaryKey")?.properties["columns"] as
    | readonly string[]
    | undefined;

const sameSet = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length &&
  new Set(left).size === left.length &&
  left.every((item) => right.includes(item));

/**
 * The model of a table (ADR 0013 Decisions 5 and 6). Column-level `CHECK`, `UNIQUE`,
 * `PRIMARY KEY` and `REFERENCES` map to the table constraint of the same meaning, in declaration
 * order. Primary-key columns are `NOT NULL`. Foreign keys resolve in the table's own schema
 * (P9): `earlier` finds a table declared by an earlier statement, the table itself included by
 * its own key. A foreign key to a missing table that `silent` accepts is left out unreported.
 */
export const tableModel = (
  statement: CreateTable,
  identity: TableIdentity,
  label: string,
  earlier: (key: string) => DatabaseTable | undefined,
  report: Report,
  silent: (key: string) => boolean = () => false,
): DatabaseTable => {
  const entries: (Constraint | PendingForeignKey)[] = [];
  const definitions: ColumnDefinition[] = [];
  const seen = new Map<string, string>();
  const expressions = (where: string, expression: Expression, column?: string) => {
    for (const name of sequenceCalls(expressionModel(expression))) {
      report("SequenceNotSupported", sequenceMessage(where, name), column);
    }
  };
  for (const element of statement.elements) {
    if (element._tag !== "ColumnDefinition") {
      entries.push(tableEntry(element));
      if (element._tag === "Check") {
        expressions(`A CHECK of ${label}`, element.expression);
      }
      continue;
    }
    const key = foldKey(element.name);
    const other = seen.get(key);
    if (other !== undefined) {
      report(
        "DuplicateColumn",
        `Column ${element.name} of ${label} repeats column ${other}: DuckDB compares names case-insensitively`,
        element.name,
      );
      continue;
    }
    seen.set(key, element.name);
    definitions.push(element);
    for (const attribute of element.attributes) {
      switch (attribute._tag) {
        case "Check":
          entries.push(checkModel(attribute.expression));
          expressions(`A CHECK of ${label}.${element.name}`, attribute.expression, element.name);
          break;
        case "PrimaryKey":
        case "Unique":
          entries.push(keyModel(attribute._tag, [element.name]));
          break;
        case "References":
          entries.push({
            columns: [element.name],
            ...(attribute.column === undefined ? {} : { referencedColumns: [attribute.column] }),
            ...(attribute.schema === undefined ? {} : { schema: attribute.schema }),
            table: attribute.table,
          });
          break;
        case "Default":
          expressions(
            `The DEFAULT of ${label}.${element.name}`,
            attribute.expression,
            element.name,
          );
          break;
        case "Generated":
          expressions(
            `Generated column ${label}.${element.name}`,
            attribute.expression,
            element.name,
          );
          break;
      }
    }
  }
  const keyed = entries.filter((item): item is Constraint => "kind" in item);
  if (keyed.filter((item) => item.kind === "PrimaryKey").length > 1) {
    report("MultiplePrimaryKeys", `Table ${label} declares more than one primary key`);
  }
  const primaryKey = new Set(primaryKeyOf(keyed) ?? []);
  // Constraint columns name columns of the table.
  for (const item of entries) {
    const columns =
      "kind" in item
        ? (item.properties["columns"] as readonly string[] | undefined)
        : item.columns.map(foldKey);
    for (const column of columns ?? []) {
      if (!seen.has(column)) {
        report(
          "UnknownColumn",
          `A constraint of ${label} names column ${column}, which it does not declare`,
        );
      }
    }
  }
  const columns: DatabaseColumn[] = definitions.map((definition) => {
    const key = foldKey(definition.name);
    const constraints: Constraint[] = [];
    const explicit = new Set(definition.attributes.map((attribute) => attribute._tag));
    if (primaryKey.has(key) && explicit.has("Null")) {
      report(
        "NullablePrimaryKey",
        `Column ${label}.${definition.name} is declared NULL, but primary-key columns are NOT NULL`,
        definition.name,
      );
    }
    if (explicit.has("NotNull") || primaryKey.has(key)) {
      constraints.push(notNullModel());
    }
    for (const attribute of definition.attributes) {
      if (attribute._tag === "Default") {
        constraints.push(defaultModel(attribute.expression));
      } else if (attribute._tag === "Generated") {
        constraints.push(generatedModel(attribute.expression));
      }
    }
    return { constraints, dataType: toDataType(definition.type), key, name: definition.name };
  });
  const table: DatabaseTable = {
    columns,
    constraints: keyed,
    identity,
    name: statement.name,
    options: {},
  };
  const constraints = entries.flatMap((item) =>
    "kind" in item ? [item] : resolveForeignKey(item, table, label, earlier, report, silent),
  );
  return { ...table, constraints };
};

const tableEntry = (element: TableConstraint): Constraint | PendingForeignKey => {
  switch (element._tag) {
    case "Check":
      return checkModel(element.expression);
    case "PrimaryKey":
    case "Unique":
      return keyModel(element._tag, element.columns);
    case "ForeignKey":
      return pending(element);
  }
};

const pending = (element: ForeignKeyConstraint): PendingForeignKey => ({
  columns: element.columns,
  ...(element.referencedColumns === undefined
    ? {}
    : { referencedColumns: element.referencedColumns }),
  ...(element.schema === undefined ? {} : { schema: element.schema }),
  table: element.table,
});

/**
 * The model of a foreign key, or none with a diagnostic. The target is in the table's schema,
 * declared earlier or the table itself; absent referenced columns are its primary key, and given
 * ones are exactly one of its primary or unique keys.
 */
const resolveForeignKey = (
  item: PendingForeignKey,
  table: DatabaseTable,
  label: string,
  earlier: (key: string) => DatabaseTable | undefined,
  report: Report,
  silent: (key: string) => boolean,
): readonly Constraint[] => {
  const schema = table.identity.schema!;
  const what = `A foreign key of ${label}`;
  if (item.schema !== undefined && foldKey(item.schema) !== schema) {
    report(
      "CrossSchemaForeignKey",
      `${what} refers to ${item.schema}.${item.table}: DuckDB foreign keys stay in their table's schema`,
    );
    return [];
  }
  const key = foldKey(item.table);
  const target = key === table.identity.name ? table : earlier(tableKey({ name: key, schema }));
  if (target === undefined) {
    if (silent(tableKey({ name: key, schema }))) {
      return [];
    }
    report(
      "UnknownTable",
      `${what} refers to table ${item.table}, which no earlier CREATE TABLE declares in its schema`,
    );
    return [];
  }
  const columns = item.columns.map(foldKey);
  let referenced: readonly string[];
  if (item.referencedColumns === undefined) {
    const primaryKey = primaryKeyOf(target.constraints);
    if (primaryKey === undefined) {
      report(
        "MissingReferencedKey",
        `${what} names no referenced columns, and table ${target.name} has no primary key`,
      );
      return [];
    }
    referenced = primaryKey;
  } else {
    referenced = item.referencedColumns.map(foldKey);
    if (!keysOf(target.constraints).some((columnsOfKey) => sameSet(referenced, columnsOfKey))) {
      report(
        "ReferencedColumnsNotKey",
        `${what} references ${target.name} (${item.referencedColumns.join(", ")}), which is not a primary or unique key of that table`,
      );
      return [];
    }
  }
  if (referenced.length !== columns.length) {
    report(
      "ForeignKeyArity",
      `${what} has ${columns.length} columns but references ${referenced.length}`,
    );
    return [];
  }
  return [foreignKeyModel(columns, schema, key, referenced)];
};

// From the model back to the AST.

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The declared names a written table resolves against. */
export interface WriteContext {
  /** The declared name of a namespace, by key. */
  readonly namespace: (key: string) => string | undefined;
  /** A table of the model, by `tableKey`. */
  readonly table: (key: string) => DatabaseTable | undefined;
}

/** The declared name of a column of `table`, by key. */
export const columnNames = (table: DatabaseTable): ((key: string) => string | undefined) => {
  const names = new Map<unknown, unknown>(
    (Array.isArray(table.columns) ? (table.columns as readonly unknown[]) : [])
      .filter(isRecord)
      .map((column) => [column["key"], column["name"]] as const),
  );
  return (key) => {
    const name = names.get(key);
    return typeof name === "string" ? name : undefined;
  };
};

/**
 * The `CREATE TABLE` statement of a table model, with a qualified name and declared spellings.
 * Columns are written first, then every table constraint in order; indexes are separate
 * statements (`indexSyntax`). A catalog, an undeclared
 * namespace, an identity or key that is not the folded name, options or values the subset cannot
 * write fail with `EncodeError`.
 */
export const tableSyntax = (
  table: DatabaseTable,
  context: WriteContext,
): Effect.Effect<CreateTable, EncodeError> =>
  Effect.gen(function* () {
    const identity = isRecord(table?.identity) ? table.identity : undefined;
    if (
      identity === undefined ||
      identity.catalog !== undefined ||
      typeof identity.schema !== "string" ||
      typeof table.name !== "string" ||
      identity.name !== foldKey(table.name)
    ) {
      return yield* refuse(
        "Database model contains a table identity unsupported by DuckDB: no catalog, a schema, and the folded table name",
      );
    }
    const schema = context.namespace(identity.schema);
    if (schema === undefined) {
      return yield* refuse(`Table ${table.name} is in an undeclared namespace ${identity.schema}`);
    }
    const label = `${schema}.${table.name}`;
    if (!isRecord(table.options) || Object.keys(table.options).length) {
      return yield* refuse(`Table ${label} has options unsupported by DuckDB`);
    }
    if (!Array.isArray(table.columns) || !Array.isArray(table.constraints)) {
      return yield* refuse(`Table ${label} has malformed columns or constraints`);
    }
    const primaryKey = new Set(
      table.constraints
        .filter((item) => isRecord(item) && item.kind === "PrimaryKey")
        .flatMap((item) => {
          const columns = item.properties?.["columns"];
          return Array.isArray(columns) ? columns : [];
        }),
    );
    const columns: ColumnDefinition[] = [];
    for (const column of table.columns) {
      if (
        !isRecord(column) ||
        typeof column.name !== "string" ||
        column.key !== foldKey(column.name)
      ) {
        return yield* refuse(`Table ${label} has a column whose key is not its folded name`);
      }
      const type = fromDataType(column.dataType);
      if (Result.isFailure(type)) {
        return yield* refuse(`Column ${label}.${column.name}: ${type.failure.message}`);
      }
      columns.push({
        _tag: "ColumnDefinition",
        attributes: yield* columnAttributes(column.constraints, primaryKey.has(column.key)),
        name: column.name,
        type: type.success,
      });
    }
    const targets = {
      column: columnNames(table),
      schema: { key: identity.schema, name: schema },
      table: (key: string) => {
        const target =
          key === identity.name
            ? table
            : context.table(tableKey({ name: key, schema: identity.schema as string }));
        return target === undefined || typeof target.name !== "string"
          ? undefined
          : { column: columnNames(target), name: target.name };
      },
    };
    const constraints = yield* Effect.forEach(table.constraints, (item) =>
      tableConstraintSyntax(item, targets),
    );
    return {
      _tag: "CreateTable" as const,
      elements: [...columns, ...constraints],
      ifNotExists: false,
      name: table.name,
      schema,
    };
  });
