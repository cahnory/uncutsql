import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { functionKey, schemaValueEqual, triggerKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseFunction,
  DatabaseIndex,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseSequence,
  DatabaseTable,
  DatabaseTrigger,
  DatabaseView,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";

import { collateKind } from "../model/constraints.ts";
import { renameEnums } from "../model/enum-renames.ts";
import type { EnumRenameMaps } from "../model/enum-renames.ts";
import { createEnumStatements, orderEnums } from "../model/enums.ts";
import { extensionStatements, orderExtensions } from "../model/extensions/declarations.ts";
import { externalStatements } from "../model/externals.ts";
import { functionSyntax } from "../model/functions.ts";
import { defaultNamespace } from "../model/identity.ts";
import { concurrentlyOption, includeOption } from "../model/indexes.ts";
import { namespaceStatement } from "../model/namespaces.ts";
import {
  alterSequenceSyntax,
  integerOf as bigint,
  canonicalSequenceValues,
  integerLimits,
  sequenceSyntax,
} from "../model/sequences.ts";
import { tableStatements } from "../model/tables.ts";
import { triggerStatements } from "../model/triggers.ts";
import { isMaterialized, materializedOption, viewSyntax } from "../model/views.ts";
import {
  checkName,
  foreignKeyName,
  primaryKeyColumns,
  primaryKeyName,
  resolvedTableKey,
  uniqueName,
} from "./names.ts";
import { MigrationPlanError } from "./plan.ts";
import type { MigrationDiagnostic } from "./plan.ts";

export { MigrationPlanError } from "./plan.ts";
export type { MigrationDiagnostic } from "./plan.ts";

type Properties = { [key: string]: SchemaValue };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringList = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const pick = (properties: Readonly<Properties>, keys: readonly string[]): Properties =>
  Object.fromEntries(
    keys.flatMap((key) => (properties[key] === undefined ? [] : [[key, properties[key]]])),
  );

const deferrabilityKeys = ["deferrable", "initially"];
const actionKeys = ["match", "onDelete", "onUpdate"];

const byCodePoint = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const byIdentity = (left: TableIdentity, right: TableIdentity): number =>
  byCodePoint(left.schema ?? defaultNamespace, right.schema ?? defaultNamespace) ||
  byCodePoint(left.name, right.name);

const constraintName = (item: Constraint): string => String(item.properties["name"]);

// ---------------------------------------------------------------------------
// Physical constraint set (ADR 0004 Decision 1, "Definitions are compared modulo renames").

/**
 * The physical constraints of a table: the `Check`, `Unique`, `PrimaryKey` and `ForeignKey`
 * entries of its column and table constraints, as table constraints with resolved names, sorted
 * by name. A column `REFERENCES` becomes a one-column `ForeignKey`, and omitted referenced columns
 * resolve to the primary key of the target, a table or external table of `model`. Placement, declaration order, `Null` markers
 * and default spellings are dropped. NOT NULL stays a column property.
 */
export const physicalConstraints = (
  table: DatabaseTable,
  model: DatabaseSchema,
): Effect.Effect<readonly Constraint[], MigrationPlanError> => {
  const diagnostics: MigrationDiagnostic[] = [];
  const constraints = physicalSet(table, tablesByKey(model), diagnostics);
  return diagnostics.length
    ? Effect.fail(new MigrationPlanError({ diagnostics }))
    : Effect.succeed(constraints);
};

/** The tables a foreign key can reference: external tables (ADR 0024) and the model's own. */
const tablesByKey = (model: DatabaseSchema): ReadonlyMap<string, DatabaseTable> =>
  new Map(
    [...(model.externals?.tables ?? []), ...model.tables].map((table) => [
      resolvedTableKey(table.identity),
      table,
    ]),
  );

const physicalSet = (
  table: DatabaseTable,
  tables: ReadonlyMap<string, DatabaseTable>,
  diagnostics: MigrationDiagnostic[],
): readonly Constraint[] => {
  const name = table.name;
  const identity = { name, schema: table.identity.schema ?? defaultNamespace };
  const own = (item: Constraint, derive: () => string): Properties => ({
    name: typeof item.properties["name"] === "string" ? item.properties["name"] : derive(),
  });
  const foreignKey = (
    item: Constraint,
    columns: readonly string[],
    referenced: readonly string[] | undefined,
    column?: string,
  ): Constraint => {
    const properties = item.properties;
    const target = { name: String(properties["table"]), schema: String(properties["schema"]) };
    let referencedColumns = referenced;
    if (referencedColumns === undefined) {
      const owner = tables.get(resolvedTableKey(target));
      referencedColumns = owner === undefined ? undefined : primaryKeyColumns(owner);
      if (referencedColumns === undefined) {
        diagnostics.push({
          code: "UnresolvedReference",
          ...(column === undefined ? {} : { column }),
          message: `A foreign key of ${identity.schema}.${name} references ${target.schema}.${target.name}, which ${owner === undefined ? "the model does not declare" : "has no primary key"}; list the referenced columns or declare the primary key`,
          table: identity,
        });
        referencedColumns = [];
      }
    }
    return {
      kind: "ForeignKey",
      properties: {
        ...own(item, () => foreignKeyName(name, columns)),
        columns: [...columns],
        referencedColumns: [...referencedColumns],
        schema: target.schema,
        table: target.name,
        ...pick(properties, [...actionKeys, ...deferrabilityKeys]),
      },
    };
  };
  const set: Constraint[] = [];
  const withComment = (item: Constraint, at: number) => {
    if (set.length > at) {
      set[at] = { ...set[at]!, ...commentOf(item) };
    }
  };
  for (const column of table.columns ?? []) {
    for (const item of column.constraints ?? []) {
      const properties = item.properties;
      const at = set.length;
      switch (item.kind) {
        case "Check":
          set.push({
            kind: "Check",
            properties: {
              ...own(item, () => checkName(name, properties["expression"])),
              expression: properties["expression"]!,
            },
          });
          break;
        case "PrimaryKey":
          set.push({
            kind: "PrimaryKey",
            properties: {
              ...own(item, () => primaryKeyName(name)),
              columns: [column.name],
              ...pick(properties, deferrabilityKeys),
            },
          });
          break;
        case "Unique":
          set.push({
            kind: "Unique",
            properties: {
              ...own(item, () => uniqueName(name, [column.name])),
              columns: [column.name],
              ...pick(properties, ["nulls", ...deferrabilityKeys]),
            },
          });
          break;
        case "References":
          set.push(
            foreignKey(
              item,
              [column.name],
              typeof properties["column"] === "string" ? [properties["column"]] : undefined,
              column.name,
            ),
          );
          break;
      }
      withComment(item, at);
    }
  }
  for (const item of table.constraints ?? []) {
    const properties = item.properties;
    const columns = stringList(properties["columns"]);
    const at = set.length;
    switch (item.kind) {
      case "Check":
        set.push({
          kind: "Check",
          properties: {
            ...own(item, () => checkName(name, properties["expression"])),
            expression: properties["expression"]!,
          },
        });
        break;
      case "PrimaryKey":
        set.push({
          kind: "PrimaryKey",
          properties: {
            ...own(item, () => primaryKeyName(name)),
            columns: [...columns],
            ...pick(properties, deferrabilityKeys),
          },
        });
        break;
      case "Unique":
        set.push({
          kind: "Unique",
          properties: {
            ...own(item, () => uniqueName(name, columns)),
            columns: [...columns],
            ...pick(properties, ["nulls", ...deferrabilityKeys]),
          },
        });
        break;
      case "ForeignKey":
        set.push(
          foreignKey(
            item,
            columns,
            properties["referencedColumns"] === undefined
              ? undefined
              : stringList(properties["referencedColumns"]),
          ),
        );
        break;
    }
    withComment(item, at);
  }
  return set.toSorted((left, right) => byCodePoint(constraintName(left), constraintName(right)));
};

// ---------------------------------------------------------------------------
// Comparison modulo renames.

/** The renames of a migration, keyed by the before objects. */
export interface Renames extends EnumRenameMaps {
  /** `tableKey` of the before identity (with its schema) → before column name → after name. */
  readonly columns?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** `tableKey` of the before sequence identity (with its schema) → after name, in the same schema. */
  readonly sequences?: ReadonlyMap<string, string>;
  /** `tableKey` of the before identity (with its schema) → after name, in the same schema. */
  readonly tables?: ReadonlyMap<string, string>;
}

/** A `nextval` default's sequence reference, renamed with the migration's sequence renames. */
const renameNextValue = (
  record: { readonly [key: string]: SchemaValue },
  renames: Renames,
): SchemaValue => {
  const sequence = record["sequence"];
  if (
    !isRecord(sequence) ||
    typeof sequence["name"] !== "string" ||
    typeof sequence["schema"] !== "string"
  ) {
    return record;
  }
  const target = renames.sequences?.get(
    resolvedTableKey({ name: sequence["name"], schema: sequence["schema"] }),
  );
  return target === undefined
    ? record
    : { ...record, sequence: { ...(sequence as Properties), name: target } };
};

const noColumns: ReadonlyMap<string, string> = new Map();

/**
 * An expression of table `table` with its column references renamed: unqualified references and
 * references qualified by the table's name (and schema, if any) take the new column name, and
 * the qualifier takes the new table name.
 */
export const renameExpression = (
  expression: SchemaValue,
  table: TableIdentity,
  renames: Renames,
): SchemaValue => {
  const key = resolvedTableKey(table);
  const columns = renames.columns?.get(key) ?? noColumns;
  const target = renames.tables?.get(key);
  const schema = table.schema ?? defaultNamespace;
  const visit = (node: SchemaValue): SchemaValue => {
    if (Array.isArray(node)) {
      return node.map(visit);
    }
    if (!isRecord(node)) {
      return node;
    }
    const record = node as { readonly [key: string]: SchemaValue };
    if (record["_tag"] === "NextValue") {
      return renameNextValue(record, renames);
    }
    if (record["_tag"] === "ColumnReference" && typeof record["column"] === "string") {
      const qualifier = record["table"];
      const own =
        qualifier === undefined ||
        (qualifier === table.name &&
          (record["schema"] === undefined || record["schema"] === schema));
      if (!own) {
        return record;
      }
      return {
        ...record,
        column: columns.get(record["column"]) ?? record["column"],
        ...(qualifier === undefined || target === undefined ? {} : { table: target }),
      };
    }
    return Object.fromEntries(Object.entries(record).map(([name, item]) => [name, visit(item)]));
  };
  return visit(expression);
};

const renameColumns = (
  columns: SchemaValue | undefined,
  renamed: ReadonlyMap<string, string>,
): SchemaValue[] => stringList(columns).map((column) => renamed.get(column) ?? column);

/** A constraint of table `table` with its columns, expressions and referenced table renamed. */
const renameConstraint = (item: Constraint, table: TableIdentity, renames: Renames): Constraint => {
  const columns = renames.columns?.get(resolvedTableKey(table)) ?? noColumns;
  const properties: Properties = { ...item.properties };
  for (const key of ["expression"]) {
    if (properties[key] !== undefined) {
      properties[key] = renameExpression(properties[key], table, renames);
    }
  }
  if (properties["columns"] !== undefined) {
    properties["columns"] = renameColumns(properties["columns"], columns);
  }
  if (typeof properties["table"] === "string" && typeof properties["schema"] === "string") {
    const target = resolvedTableKey({ name: properties["table"], schema: properties["schema"] });
    const targetColumns = renames.columns?.get(target) ?? noColumns;
    properties["table"] = renames.tables?.get(target) ?? properties["table"];
    if (typeof properties["column"] === "string") {
      properties["column"] = targetColumns.get(properties["column"]) ?? properties["column"];
    }
    if (properties["referencedColumns"] !== undefined) {
      properties["referencedColumns"] = renameColumns(
        properties["referencedColumns"],
        targetColumns,
      );
    }
  }
  return { ...item, properties };
};

const renameIndex = (index: DatabaseIndex, table: TableIdentity, renames: Renames) => ({
  ...index,
  // ADR 0020 Decision 4: the INCLUDE columns are renamed with the table's columns.
  ...(index.options?.[includeOption] === undefined
    ? {}
    : {
        options: {
          ...index.options,
          [includeOption]: renameColumns(
            index.options[includeOption],
            renames.columns?.get(resolvedTableKey(table)) ?? noColumns,
          ),
        },
      }),
  terms: index.terms.map((term) =>
    isRecord(term) && term["expression"] !== undefined
      ? {
          ...(term as { readonly [key: string]: SchemaValue }),
          expression: renameExpression(
            (term as { readonly [key: string]: SchemaValue })["expression"]!,
            table,
            renames,
          ),
        }
      : term,
  ),
  where: index.where === null ? null : renameExpression(index.where, table, renames),
});

/**
 * A trigger with its target, its `UPDATE OF` columns and the `OLD.` and `NEW.` columns of its
 * condition renamed with its target table. The trigger keeps its name.
 */
const renameTrigger = (trigger: DatabaseTrigger, renames: Renames): DatabaseTrigger => {
  const key = resolvedTableKey(trigger.target);
  const columns = renames.columns?.get(key) ?? noColumns;
  const name = renames.tables?.get(key) ?? trigger.target.name;
  const visit = (node: SchemaValue): SchemaValue => {
    if (Array.isArray(node)) {
      return node.map(visit);
    }
    if (!isRecord(node)) {
      return node;
    }
    const record = node as { readonly [key: string]: SchemaValue };
    if (
      record["_tag"] === "ColumnReference" &&
      (record["table"] === "old" || record["table"] === "new") &&
      typeof record["column"] === "string"
    ) {
      return { ...record, column: columns.get(record["column"]) ?? record["column"] };
    }
    return Object.fromEntries(Object.entries(record).map(([field, item]) => [field, visit(item)]));
  };
  const definition = trigger.definition as Properties;
  return {
    ...trigger,
    definition: {
      ...definition,
      ...(definition["columns"] === undefined
        ? {}
        : { columns: renameColumns(definition["columns"], columns) }),
      ...(definition["when"] === undefined ? {} : { when: visit(definition["when"]) }),
    },
    target: { ...trigger.target, name },
  };
};

/**
 * A model with the renames of a migration applied to its tables: table names, column names,
 * constraint and index columns, referenced tables and columns, and the column references of
 * CHECK, default, generation and index expressions and of index predicates. Explicit constraint
 * names are kept, so the physical set of the result holds the derived names after the renames.
 * Sequences take their new names, `nextval` defaults follow them, and sequence owners follow the
 * table and column renames, as are trigger targets, `UPDATE OF` columns and `OLD.`/`NEW.` column
 * references. Table and column renames leave view queries unchanged. Enum type and value renames
 * apply everywhere, view queries and function signatures included.
 */
export const applyRenames = (database: DatabaseSchema, renames: Renames): DatabaseSchema => {
  const model = renameEnums(database, renames);
  return renameRelations(model, renames);
};

const renameRelations = (model: DatabaseSchema, renames: Renames): DatabaseSchema => ({
  ...model,
  ...(model.triggers === undefined
    ? {}
    : { triggers: model.triggers.map((trigger) => renameTrigger(trigger, renames)) }),
  ...(model.sequences === undefined
    ? {}
    : {
        sequences: model.sequences.map((sequence): DatabaseSequence => {
          const name = renames.sequences?.get(resolvedTableKey(sequence.identity));
          const owner = sequence.owner;
          const ownerKey = owner === undefined ? undefined : resolvedTableKey(owner.table);
          return {
            ...sequence,
            ...(name === undefined ? {} : { identity: { ...sequence.identity, name }, name }),
            ...(owner === undefined || ownerKey === undefined
              ? {}
              : {
                  owner: {
                    column: renames.columns?.get(ownerKey)?.get(owner.column) ?? owner.column,
                    table: {
                      ...owner.table,
                      name: renames.tables?.get(ownerKey) ?? owner.table.name,
                    },
                  },
                }),
          };
        }),
      }),
  tables: model.tables.map((table): DatabaseTable => {
    const key = resolvedTableKey(table.identity);
    const columns = renames.columns?.get(key) ?? noColumns;
    const name = renames.tables?.get(key) ?? table.name;
    return {
      ...table,
      columns: table.columns.map((column): DatabaseColumn => ({
        ...column,
        constraints: column.constraints.map((item) =>
          renameConstraint(item, table.identity, renames),
        ),
        key: columns.get(column.key) ?? column.key,
        name: columns.get(column.name) ?? column.name,
      })),
      constraints: table.constraints.map((item) => renameConstraint(item, table.identity, renames)),
      identity: { ...table.identity, name },
      ...(table.indexes === undefined
        ? {}
        : { indexes: table.indexes.map((index) => renameIndex(index, table.identity, renames)) }),
      name,
    };
  }),
});

const withoutName = (item: Constraint): SchemaValue => {
  const { name: _name, ...properties } = item.properties;
  return { kind: item.kind, properties };
};

/** Whether two physical constraints have the same definition, whatever their names. */
export const sameDefinition = (left: Constraint, right: Constraint): boolean =>
  schemaValueEqual(withoutName(left), withoutName(right));

/** The options of an index that are live state: all but the `CONCURRENTLY` opt-in (ADR 0030). */
const liveOptions = (index: DatabaseIndex): NonNullable<DatabaseIndex["options"]> => {
  const { [concurrentlyOption]: _optIn, ...options } = index.options ?? {};
  return options;
};

/**
 * Whether two indexes have the same definition, whatever their names. Options take part, an
 * absent map being `{}` (ADR 0020 Decision 5), so a change of access method is not a rename. The
 * `CONCURRENTLY` opt-in does not take part.
 */
export const sameIndexDefinition = (left: DatabaseIndex, right: DatabaseIndex): boolean =>
  schemaValueEqual(
    { options: liveOptions(left), terms: left.terms, unique: left.unique, where: left.where },
    { options: liveOptions(right), terms: right.terms, unique: right.unique, where: right.where },
  );

// ---------------------------------------------------------------------------
// Canonical model (ADR 0004 Decision 5, "Live introspection", item 1).

/**
 * The identity properties without its name and without the sequence values that equal the
 * defaults for the column type: increment 1, cache 1, minimum 1 and maximum the type's largest
 * value when ascending, minimum the type's smallest value and maximum -1 when descending, and
 * start at the minimum (ascending) or maximum (descending).
 */
const canonicalIdentity = (properties: Readonly<Properties>, dataType: SchemaValue): Properties =>
  canonicalSequenceValues(
    pick(properties, [
      "generation",
      "start",
      "increment",
      "minValue",
      "maxValue",
      "cache",
      "cycle",
    ]),
    isRecord(dataType) ? String(dataType["name"]) : "",
  );

/** The resolved sequence of an identity column: every option, with the type's defaults applied. */
export interface IdentitySequence {
  readonly cache: bigint;
  readonly cycle: boolean;
  readonly increment: bigint;
  readonly maxValue: bigint;
  readonly minValue: bigint;
  readonly start: bigint;
}

/**
 * The sequence an identity's properties give for the column type, as PostgreSQL resolves omitted
 * options, or `undefined` when the type is not an integer type or a value is not an integer.
 */
export const identitySequence = (
  properties: Readonly<Properties>,
  dataType: SchemaValue,
): IdentitySequence | undefined => {
  const limits = isRecord(dataType) ? integerLimits[String(dataType["name"])] : undefined;
  const increment = properties["increment"] === undefined ? 1n : bigint(properties["increment"]);
  const cache = properties["cache"] === undefined ? 1n : bigint(properties["cache"]);
  if (limits === undefined || increment === undefined || increment === 0n || cache === undefined) {
    return undefined;
  }
  const ascending = increment > 0n;
  const read = (key: string, fallback: bigint) =>
    properties[key] === undefined ? fallback : bigint(properties[key]);
  const minValue = read("minValue", ascending ? 1n : limits[0]);
  const maxValue = read("maxValue", ascending ? limits[1] : -1n);
  if (minValue === undefined || maxValue === undefined) {
    return undefined;
  }
  const start = read("start", ascending ? minValue : maxValue);
  return start === undefined
    ? undefined
    : { cache, cycle: properties["cycle"] === true, increment, maxValue, minValue, start };
};

const commentOf = ({ comment }: { readonly comment?: string }) =>
  comment === undefined ? {} : { comment };

const canonicalColumn = (column: DatabaseColumn, keyColumns: ReadonlySet<string>) => {
  const constraints = column.constraints ?? [];
  const find = (kind: string) => constraints.find((item) => item.kind === kind);
  const collation = find(collateKind)?.properties["collation"];
  const identity = find("Identity");
  const generated = find("Generated");
  const notNull =
    find("NotNull") !== undefined || identity !== undefined || keyColumns.has(column.name);
  const canonical: Constraint[] = [
    ...(collation === undefined || collation === "default"
      ? []
      : [{ kind: collateKind, properties: { collation } }]),
    ...(notNull ? [{ kind: "NotNull", properties: {} }] : []),
    ...(find("Default") === undefined ? [] : [{ kind: "Default", properties: {} }]),
    ...(identity === undefined
      ? []
      : [
          {
            kind: "Identity",
            properties: canonicalIdentity(identity.properties, column.dataType),
          },
        ]),
    ...(generated === undefined
      ? []
      : [{ kind: "Generated", properties: pick(generated.properties, ["storage"]) }]),
  ];
  return {
    ...commentOf(column),
    constraints: canonical,
    dataType: column.dataType,
    key: column.name,
    name: column.name,
  };
};

/**
 * PostgreSQL strips a top-level unqualified `COLLATE` from an index expression and keeps it as
 * the term's collation, unless the term has its own: `(a COLLATE "C")` indexes column `a`.
 */
const canonicalTerm = (term: SchemaValue): SchemaValue => {
  let record = isRecord(term) ? (term as { readonly [key: string]: SchemaValue }) : {};
  let expression = record["expression"];
  while (
    isRecord(expression) &&
    expression["_tag"] === "CollateExpression" &&
    expression["schema"] === undefined &&
    typeof expression["collation"] === "string"
  ) {
    record = { collation: expression["collation"], ...record };
    expression = (expression as { readonly [key: string]: SchemaValue })["expression"];
  }
  const column =
    isRecord(expression) &&
    expression["_tag"] === "ColumnReference" &&
    typeof expression["column"] === "string"
      ? expression["column"]
      : undefined;
  return {
    ...(column === undefined ? { expression: null } : { column }),
    ...pick(record, ["order", "nulls", "collation", "opclass", "opclassSchema"]),
  };
};

const canonicalIndex = (index: DatabaseIndex): DatabaseIndex => ({
  ...commentOf(index),
  key: index.name,
  name: index.name,
  // The access method and INCLUDE columns; an empty map stays absent, as introspection omits
  // btree and an index without INCLUDE.
  ...(Object.keys(liveOptions(index)).length === 0 ? {} : { options: liveOptions(index) }),
  terms: index.terms.map(canonicalTerm),
  unique: index.unique,
  where: index.where === null ? null : true,
});

const canonicalTable = (
  table: DatabaseTable,
  tables: ReadonlyMap<string, DatabaseTable>,
  diagnostics: MigrationDiagnostic[],
): DatabaseTable => {
  const identity = { name: table.name, schema: table.identity.schema ?? defaultNamespace };
  const keyColumns = new Set(primaryKeyColumns(table) ?? []);
  const indexes = (table.indexes ?? [])
    .map(canonicalIndex)
    .toSorted((left, right) => byCodePoint(left.name, right.name));
  return {
    ...commentOf(table),
    columns: (table.columns ?? []).map((column) => canonicalColumn(column, keyColumns)),
    constraints: physicalSet(table, tables, diagnostics).map((item) =>
      item.kind === "Check"
        ? { ...commentOf(item), kind: "Check", properties: { name: item.properties["name"]! } }
        : item,
    ),
    identity,
    ...(indexes.length ? { indexes } : {}),
    name: table.name,
    options: {},
  };
};

// The kind stays, so drift sees a change between plain and materialized (ADR 0020 Decision 6).
const canonicalView = (view: DatabaseView): DatabaseView => ({
  ...commentOf(view),
  ...(view.columnComments === undefined || Object.keys(view.columnComments).length === 0
    ? {}
    : { columnComments: view.columnComments }),
  identity: { name: view.name, schema: view.identity.schema ?? defaultNamespace },
  name: view.name,
  ...(isMaterialized(view) ? { options: { [materializedOption]: true } } : {}),
  query: null,
});

/**
 * A function with each argument default reduced to its presence (`default: true`): the catalog
 * deparses defaults in its own spelling (ADR 0023 Decision 6). The body is kept exactly.
 */
const canonicalFunction = (fn: DatabaseFunction): DatabaseFunction => {
  const args = fn.definition["arguments"];
  return Array.isArray(args)
    ? {
        ...fn,
        definition: {
          ...fn.definition,
          arguments: args.map((argument) =>
            isRecord(argument) && argument["default"] !== undefined
              ? { ...argument, default: true }
              : argument,
          ),
        },
      }
    : fn;
};

/**
 * A trigger with its `WHEN` condition reduced to its presence (`when: true`): the catalog deparses
 * it in its own spelling (ADR 0027 Decision 5).
 */
const canonicalTrigger = (trigger: DatabaseTrigger): DatabaseTrigger => {
  const definition = trigger.definition as Properties;
  const target = { name: trigger.target.name, schema: trigger.target.schema! };
  return {
    ...commentOf(trigger),
    definition: {
      ...definition,
      ...(definition["when"] === undefined ? {} : { when: true }),
    },
    identity: { name: trigger.name, schema: target.schema },
    name: trigger.name,
    scope: "target",
    target,
  };
};

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/**
 * The canonical form of a PostgreSQL model, which keeps only the facts the catalog states
 * unambiguously, for comparison with a live database (ADR 0004 Decision 5):
 *
 * - namespaces as declared, sorted by name;
 * - enums sorted by key, with their labels exactly, in order (ADR 0028);
 * - sequences sorted by identity, with their definition and owner (ADR 0022 Decision 5);
 * - tables sorted by identity, with columns in order and their data types;
 * - per column, in this order: `Collate` (unless `default`), `NotNull` (explicit or implied by a
 *   primary key or identity), `Default` (presence only), `Identity` (generation and options,
 *   without the type's defaults) and `Generated` (storage only);
 * - the physical constraint set as table constraints sorted by resolved name, with `Check`
 *   reduced to its name;
 * - indexes sorted by name, each term reduced to its column or `{ expression: null }` with its
 *   order, nulls, collation and non-default operator class, `where` reduced to `true` or `null`,
 *   and non-empty options (the
 *   `postgresql:method` of a non-btree index and the `postgresql:include` columns) kept, without
 *   the `postgresql:concurrently` opt-in (ADR 0030 Decision 1);
 * - views reduced to their identity and name, with `query: null`, and the
 *   `postgresql:materialized` option of a materialized view kept;
 * - functions sorted by key, with each argument default reduced to `default: true` and the body
 *   kept exactly (ADR 0023 Decision 6);
 * - triggers sorted by key, with `when` reduced to `true` (ADR 0027 Decision 5);
 * - managed extensions in the order of `fromDatabaseSchema`, as given;
 * - comments as they are, on whatever of the above carries them (ADR 0029);
 * - no externals, extensions included: external tables resolve implicit referenced columns, then
 *   all are dropped (ADR 0024 Decision 3, ADR 0026 Decision 2).
 *
 * The model is checked with the conversions of `fromDatabaseSchema` first, so values the subset
 * cannot write fail with `EncodeError`; an unresolvable foreign key fails with
 * `MigrationPlanError`. Canonical models are for comparison only.
 */
export const canonicalDatabaseSchema = (
  model: DatabaseSchema,
): Effect.Effect<DatabaseSchema, EncodeError | MigrationPlanError> =>
  Effect.gen(function* () {
    if (!Array.isArray(model.namespaces)) {
      return yield* refuse("A PostgreSQL database model declares its namespaces");
    }
    if (!Array.isArray(model.tables)) {
      return yield* refuse("Database model contains malformed tables");
    }
    if (model.views !== undefined && !Array.isArray(model.views)) {
      return yield* refuse("Database model contains malformed views");
    }
    if (model.sequences !== undefined && !Array.isArray(model.sequences)) {
      return yield* refuse("Database model contains malformed sequences");
    }
    const declared = new Set(model.namespaces.map((namespace) => namespace.name));
    if (!declared.has(defaultNamespace)) {
      return yield* refuse(
        `A PostgreSQL database model declares the predefined ${defaultNamespace} namespace`,
      );
    }
    yield* Effect.forEach(model.namespaces, namespaceStatement);
    // Checks the shape of every enum before it is read.
    yield* createEnumStatements(model, declared);
    const enums = orderEnums(model.enums ?? []).map((item) => ({
      identity: { name: item.name, schema: item.identity.schema! },
      name: item.name,
      values: [...item.values],
      ...commentOf(item),
    }));
    yield* extensionStatements(model);
    yield* externalStatements(model);
    yield* Effect.forEach(model.tables, (table) => tableStatements(table, declared));
    yield* Effect.forEach(model.views ?? [], (view) => viewSyntax(view, declared));
    const tables = tablesByKey(model);
    const diagnostics: MigrationDiagnostic[] = [];
    const canonicalTables = model.tables
      .map((table) => canonicalTable(table, tables, diagnostics))
      .toSorted((left, right) => byIdentity(left.identity, right.identity));
    if (diagnostics.length) {
      return yield* Effect.fail(new MigrationPlanError({ diagnostics }));
    }
    const views = (model.views ?? [])
      .map(canonicalView)
      .toSorted((left, right) => byIdentity(left.identity, right.identity));
    const namespaces: DatabaseNamespace[] = model.namespaces.toSorted((left, right) =>
      byCodePoint(left.name, right.name),
    );
    const sequences = (yield* Effect.forEach(model.sequences ?? [], (sequence) =>
      Effect.gen(function* () {
        yield* sequenceSyntax(sequence, declared);
        const owner = yield* alterSequenceSyntax(sequence);
        return {
          ...commentOf(sequence),
          definition: sequence.definition,
          identity: { name: sequence.name, schema: sequence.identity.schema! },
          name: sequence.name,
          ...(owner === undefined
            ? {}
            : {
                owner: {
                  column: owner.owner.column,
                  table: { name: owner.owner.table, schema: owner.owner.schema! },
                },
              }),
        } satisfies DatabaseSequence;
      }),
    )).toSorted((left, right) => byIdentity(left.identity, right.identity));
    if (model.functions !== undefined && !Array.isArray(model.functions)) {
      return yield* refuse("Database model contains malformed functions");
    }
    yield* Effect.forEach(model.functions ?? [], (fn) => functionSyntax(fn, declared));
    const functions = (model.functions ?? [])
      .map(canonicalFunction)
      .toSorted((left, right) => byCodePoint(functionKey(left), functionKey(right)));
    // Checks the shape of every trigger before it is read.
    yield* triggerStatements(model);
    const triggers = (model.triggers ?? [])
      .map(canonicalTrigger)
      .toSorted((left, right) => byCodePoint(triggerKey(left), triggerKey(right)));
    const extensions = orderExtensions(model.extensions ?? []);
    return {
      namespaces,
      ...(extensions.length ? { extensions } : {}),
      ...(enums.length ? { enums } : {}),
      ...(functions.length ? { functions } : {}),
      ...(sequences.length ? { sequences } : {}),
      tables: canonicalTables,
      ...(views.length ? { views } : {}),
      ...(triggers.length ? { triggers } : {}),
    };
  });
