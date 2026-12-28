import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseTable,
  SchemaValue,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { IndexTerm } from "../codecs/create-index.ts";
import type { PartitionBy, PartitionKeyElement } from "../codecs/create-table/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { collatableProblem } from "./collations.ts";
import { collateKind } from "./constraints.ts";
import { dataTypeLabel } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { extensionOperatorClass } from "./extensions/catalog.ts";
import { indexTermModel, indexTermSyntax } from "./indexes.ts";
import {
  declaredClassAccepts,
  defaultOperatorClass,
  extensionColumnDefault,
  findDeclaredClass,
  isOperatorClassOf,
  operatorClassAccepts,
} from "./operator-classes.ts";
import type { ClassScope } from "./operator-classes.ts";
import { systemColumns } from "./scopes.ts";
import { tableStorageParameters } from "./storage-parameters.ts";
import { hasPartitionByShape, partitionByOption } from "./table-options.ts";
import type { TableProperties } from "./table-options.ts";

/*
 * Partitioned tables (ADR 0056 Decisions 5.1, 5.7 and 5.9): the key of `PARTITION BY`, the checks of
 * PostgreSQL 18 on it and on the keys and properties of a partitioned table, as `ComputePartitionAttrs`,
 * `DefineIndex`, `DefineRelation` and `ATExec…` do (checked natively, `tests/native/partitioned-tables.ts`).
 */

/** Why a statement is refused, in the words of PostgreSQL, with the code of Decision 5.9. */
export interface PartitionProblem {
  readonly code: string;
  readonly column?: string;
  readonly reason: string;
}

export const partitionProblem = (
  reason: string,
  code = "IncompatibleChange",
  column?: string,
): PartitionProblem => ({
  code,
  ...(column === undefined ? {} : { column }),
  reason,
});

/** Whether a table holds the option of a partitioned table. */
export const isPartitioned = (table: Pick<DatabaseTable, "options"> | undefined): boolean =>
  table?.options?.[partitionByOption] !== undefined;

/** The index method whose operator classes a key of `strategy` takes. */
const methodOf = (strategy: PartitionBy["strategy"]): "btree" | "hash" =>
  strategy === "hash" ? "hash" : "btree";

/** The key of a partitioned table as its option holds it, `undefined` when malformed. */
const partitionKeyOf = (
  table: Pick<DatabaseTable, "options">,
):
  | { readonly key: readonly SchemaValue[]; readonly strategy: PartitionBy["strategy"] }
  | undefined => {
  const value = table.options?.[partitionByOption];
  return isRecord(value) &&
    (value["strategy"] === "hash" ||
      value["strategy"] === "list" ||
      value["strategy"] === "range") &&
    Array.isArray(value["key"])
    ? { key: value["key"] as readonly SchemaValue[], strategy: value["strategy"] }
    : undefined;
};

/** The `PARTITION BY` clause of the option of table `label`; a value PostgreSQL cannot write fails with `EncodeError`. */
export const partitionBySyntax = (
  label: string,
  value: SchemaValue,
): Effect.Effect<PartitionBy, EncodeError> =>
  Effect.gen(function* () {
    if (!hasPartitionByShape(value)) {
      return yield* Effect.fail(
        new EncodeError({ message: `${label} has a malformed ${partitionByOption} option` }),
      );
    }
    const { key, strategy } = value as {
      key: readonly SchemaValue[];
      strategy: PartitionBy["strategy"];
    };
    const elements = yield* Effect.forEach(key, (term) =>
      indexTermSyntax(label, methodOf(strategy), term),
    );
    return {
      key: elements.map(
        ({ collation, collationSchema, expression, opclass }): PartitionKeyElement => ({
          ...(collation === undefined ? {} : { collation }),
          ...(collationSchema === undefined ? {} : { collationSchema }),
          expression,
          ...(opclass === undefined ? {} : { opclass }),
        }),
      ),
      strategy,
    };
  });

const columnOf = (
  table: Pick<DatabaseTable, "columns">,
  name: string,
): DatabaseColumn | undefined => table.columns.find((item) => item.name === name);

const typeOf = (column: DatabaseColumn | undefined): DataType | undefined =>
  column === undefined ? undefined : (column.dataType as unknown as DataType);

/** The collation of a column: the one it declares, `default` otherwise. */
const collationOf = (column: DatabaseColumn): string => {
  const entry = column.constraints.find((item) => item.kind === collateKind);
  const name = entry?.properties["collation"];
  return typeof name === "string" ? name : "default";
};

/** The column a key element names, when it is a plain column. */
const plainColumn = (expression: Expression): string | undefined =>
  expression._tag === "ColumnReference" &&
  expression.table === undefined &&
  expression.schema === undefined
    ? expression.column
    : undefined;

/** The names of the columns an expression reads, in order of appearance. */
const readColumns = (node: unknown, found: string[] = []): readonly string[] => {
  if (Array.isArray(node)) {
    node.forEach((item) => readColumns(item, found));
  } else if (isRecord(node)) {
    if (node["_tag"] === "ColumnReference" && typeof node["column"] === "string") {
      found.push(node["column"]);
    }
    Object.values(node).forEach((item) => readColumns(item, found));
  }
  return found;
};

/** Built-in functions PostgreSQL does not mark `IMMUTABLE`, so that a key refuses them. */
const notImmutableBuiltins: ReadonlySet<string> = new Set([
  "clock_timestamp",
  "currval",
  "gen_random_uuid",
  "lastval",
  "nextval",
  "now",
  "random",
  "random_normal",
  "setseed",
  "statement_timestamp",
  "timeofday",
  "transaction_timestamp",
  "uuidv4",
  "uuidv7",
]);

const callsOf = (node: unknown, found: Record<string, unknown>[] = []) => {
  if (Array.isArray(node)) {
    node.forEach((item) => callsOf(item, found));
  } else if (isRecord(node)) {
    if (node["_tag"] === "FunctionCall") {
      found.push(node);
    }
    Object.values(node).forEach((item) => callsOf(item, found));
  }
  return found;
};

/** The operator class check of one element: PostgreSQL's refusal, or `undefined`. */
const classProblem = (
  strategy: PartitionBy["strategy"],
  element: PartitionKeyElement,
  type: DataType | undefined,
  declared: ClassScope | undefined,
): PartitionProblem | undefined => {
  const method = methodOf(strategy);
  if (element.opclass !== undefined) {
    const { name, schema } = element.opclass;
    const builtin =
      (schema === undefined || schema === "pg_catalog") &&
      (isOperatorClassOf(method, name) || extensionOperatorClass(method, name) !== undefined);
    const own = builtin ? undefined : findDeclaredClass(declared, method, element.opclass);
    if (!builtin && own === undefined) {
      return declared?.unlisted === true
        ? undefined
        : partitionProblem(
            `operator class "${schema === undefined ? name : `${schema}.${name}`}" does not exist for access method "${method}"`,
            "UndeclaredOperatorClass",
          );
    }
    const accepts =
      own === undefined
        ? type === undefined || operatorClassAccepts(method, name, type)
        : type === undefined || declaredClassAccepts(declared, own, type);
    return accepts
      ? undefined
      : partitionProblem(
          `operator class "${name}" does not accept data type ${dataTypeLabel(type!)}`,
        );
  }
  if (type === undefined || type.schema !== undefined) {
    return undefined;
  }
  return defaultOperatorClass(method, type, declared) === undefined &&
    extensionColumnDefault(method, type, declared) === undefined
    ? partitionProblem(
        `data type ${dataTypeLabel(type)} has no default operator class for access method "${method}"`,
      )
    : undefined;
};

/**
 * The model of a `PARTITION BY` clause on `table`, or the refusal of PostgreSQL (`ComputePartitionAttrs`).
 * `resolve` gives an expression its resolved calls and reports the problems of its functions.
 */
export const partitionKeyModel = (
  partitionBy: PartitionBy,
  table: Pick<DatabaseTable, "columns">,
  resolve: (expression: Expression) => Expression,
  declared?: ClassScope,
): { readonly value: SchemaValue } | { readonly problem: PartitionProblem } => {
  const { key, strategy } = partitionBy;
  if (strategy === "list" && key.length > 1) {
    return {
      problem: partitionProblem('cannot use "list" partition strategy with more than one column'),
    };
  }
  const method = methodOf(strategy);
  const types = (name: string) => typeOf(columnOf(table, name));
  const terms: SchemaValue[] = [];
  for (const element of key) {
    const name = plainColumn(element.expression);
    const read = name === undefined ? readColumns(element.expression) : [name];
    for (const column of read) {
      const found = columnOf(table, column);
      if (found === undefined) {
        return {
          problem: systemColumns.has(column)
            ? partitionProblem(
                `cannot use system column "${column}" in partition key`,
                "IncompatibleChange",
                column,
              )
            : partitionProblem(
                name === undefined
                  ? `column "${column}" does not exist`
                  : `column "${column}" named in partition key does not exist`,
                "UndeclaredColumn",
                column,
              ),
        };
      }
      if (found.constraints.some((item) => item.kind === "Generated")) {
        return {
          problem: partitionProblem(
            "cannot use generated column in partition key",
            undefined,
            column,
          ),
        };
      }
    }
    const resolved = resolve(element.expression);
    if (name === undefined) {
      const mutable = callsOf(resolved).some(
        (call) =>
          (call["schema"] === undefined || call["schema"] === "pg_catalog") &&
          notImmutableBuiltins.has(call["name"] as string),
      );
      if (mutable) {
        return {
          problem: partitionProblem(
            "functions in partition key expression must be marked IMMUTABLE",
          ),
        };
      }
      if (read.length === 0) {
        return { problem: partitionProblem("cannot use constant expression as partition key") };
      }
    }
    const type = name === undefined ? undefined : types(name);
    const collateProblem = element.collation === undefined ? undefined : collatableProblem(type);
    if (collateProblem !== undefined) {
      return { problem: partitionProblem(collateProblem.message) };
    }
    const refused = classProblem(strategy, element, type, declared);
    if (refused !== undefined) {
      return { problem: refused };
    }
    const term = indexTermModel(
      method,
      { ...element, expression: resolved } as IndexTerm,
      types,
      declared,
    ) as {
      [key: string]: SchemaValue;
    };
    const own = name === undefined ? undefined : collationOf(columnOf(table, name)!);
    if (own !== undefined && term["collation"] === own && term["collationSchema"] === undefined) {
      delete term["collation"];
    }
    terms.push(term);
  }
  return { value: { key: terms, strategy } };
};

/**
 * PostgreSQL's refusal of the properties of a new partitioned table, or its properties without the
 * `toast.` parameters, which PostgreSQL checks and does not store on a table without a toast table.
 */
export const partitionedProperties = (
  properties: TableProperties,
): { readonly properties: TableProperties } | { readonly refusal: PartitionProblem } => {
  if (properties.unlogged === true) {
    return { refusal: partitionProblem("partitioned tables cannot be unlogged") };
  }
  if (properties.tablespace === "pg_default") {
    return {
      refusal: partitionProblem("cannot specify default tablespace for partitioned relations"),
    };
  }
  if (properties.parameters !== undefined) {
    const checked = tableStorageParameters(properties.parameters);
    if ("refusal" in checked) {
      return { refusal: partitionProblem(checked.refusal) };
    }
    if (
      properties.parameters.some((item) => item.namespace === undefined && item.name !== "oids")
    ) {
      return {
        refusal: partitionProblem("cannot specify storage parameters for a partitioned table"),
      };
    }
  }
  const { parameters: _toast, ...rest } = properties;
  return { properties: rest };
};

/** What a key element of a constraint is: the column and the collation of its index column. */
interface KeyColumn {
  readonly collation: string;
  readonly column: string;
  readonly operator?: string;
}

/** A `PRIMARY KEY`, `UNIQUE` or `EXCLUDE` constraint as the partition key check reads it. */
interface KeyedConstraint {
  readonly columns: readonly KeyColumn[];
  readonly label: "EXCLUDE" | "PRIMARY KEY" | "UNIQUE";
}

const named = (columns: readonly string[], table: Pick<DatabaseTable, "columns">): KeyColumn[] =>
  columns.map((column) => {
    const found = columnOf(table, column);
    return { collation: found === undefined ? "default" : collationOf(found), column };
  });

/** The constraints of a table that need the partition key, with their index columns. */
const keyedConstraints = (
  table: Pick<DatabaseTable, "columns" | "constraints">,
): KeyedConstraint[] => {
  const keyed: KeyedConstraint[] = [];
  const label = (kind: string) =>
    kind === "PrimaryKey"
      ? ("PRIMARY KEY" as const)
      : kind === "Unique"
        ? ("UNIQUE" as const)
        : undefined;
  for (const column of table.columns) {
    for (const item of column.constraints) {
      const text = label(item.kind);
      if (text !== undefined) {
        keyed.push({ columns: named([column.name], table), label: text });
      }
    }
  }
  for (const item of table.constraints ?? []) {
    const text = label(item.kind);
    if (text !== undefined) {
      const columns = item.properties["columns"];
      keyed.push({
        columns: named(Array.isArray(columns) ? (columns as readonly string[]) : [], table),
        label: text,
      });
    } else if (item.kind === "Exclude") {
      keyed.push({ columns: excludeColumns(item, table), label: "EXCLUDE" });
    }
  }
  return keyed;
};

/** The unique indexes of a new table, as keys: `LIKE … INCLUDING INDEXES` copies them. */
const uniqueIndexes = (
  indexes: readonly DatabaseIndex[],
  table: Pick<DatabaseTable, "columns">,
): KeyedConstraint[] =>
  indexes
    .filter((index) => index.unique)
    .map((index) => ({
      columns: excludeColumns({ kind: "Exclude", properties: { elements: index.terms } }, table),
      label: "UNIQUE" as const,
    }));

const excludeColumns = (item: Constraint, table: Pick<DatabaseTable, "columns">): KeyColumn[] => {
  const elements = item.properties["elements"];
  return (Array.isArray(elements) ? elements : []).flatMap((element) => {
    if (!isRecord(element) || !isRecord(element["expression"])) {
      return [];
    }
    const column = plainColumn(element["expression"] as unknown as Expression);
    if (column === undefined) {
      return [];
    }
    const own = columnOf(table, column);
    return [
      {
        collation:
          typeof element["collation"] === "string"
            ? element["collation"]
            : own === undefined
              ? "default"
              : collationOf(own),
        column,
        ...(typeof element["operator"] === "string" ? { operator: element["operator"] } : {}),
      },
    ];
  });
};

/** The key columns a table's partition key names, in order; an expression is `undefined`. */
const keyColumns = (
  table: Pick<DatabaseTable, "columns" | "options">,
): readonly (KeyColumn | undefined)[] => {
  const found = partitionKeyOf(table);
  return (found?.key ?? []).map((term) => {
    const expression = isRecord(term) ? term["expression"] : undefined;
    const column = isRecord(expression)
      ? plainColumn(expression as unknown as Expression)
      : undefined;
    if (column === undefined) {
      return undefined;
    }
    const own = columnOf(table, column);
    return {
      collation:
        isRecord(term) && typeof term["collation"] === "string"
          ? term["collation"]
          : own === undefined
            ? "default"
            : collationOf(own),
      column,
    };
  });
};

/**
 * PostgreSQL's refusal of a `PRIMARY KEY`, `UNIQUE` or `EXCLUDE` constraint of a partitioned table
 * (`DefineIndex`): it must name every key column, with the key's collation and, for `EXCLUDE`, the
 * equality operator, and the key must have no expression. Constraints are checked in the order a
 * table declares them. `undefined` when the table is not partitioned or every one holds.
 */
export const keyedConstraintProblem = (
  table: Pick<DatabaseTable, "columns" | "constraints" | "options">,
  indexes: readonly DatabaseIndex[] = [],
): PartitionProblem | undefined => {
  if (!isPartitioned(table)) {
    return undefined;
  }
  const key = keyColumns(table);
  for (const constraint of [...keyedConstraints(table), ...uniqueIndexes(indexes, table)]) {
    for (const wanted of key) {
      if (wanted === undefined) {
        return partitionProblem(
          `unsupported ${constraint.label} constraint with partition key definition`,
          undefined,
        );
      }
      const matching = constraint.columns.find(
        (item) => item.column === wanted.column && item.collation === wanted.collation,
      );
      if (matching === undefined) {
        return partitionProblem(
          "unique constraint on partitioned table must include all partitioning columns",
        );
      }
      if (matching.operator !== undefined && matching.operator !== "=") {
        return partitionProblem(
          `cannot match partition key to index on column "${wanted.column}" using non-equal operator "${matching.operator}"`,
        );
      }
    }
  }
  return undefined;
};

/** The `NO INHERIT` constraints that a partitioned table cannot have (`DefineRelation`, `AddRelationNotNullConstraints`). */
export const noInheritProblem = (
  table: Pick<DatabaseTable, "columns" | "constraints" | "name" | "options">,
): PartitionProblem | undefined => {
  if (!isPartitioned(table)) {
    return undefined;
  }
  const all = [
    ...table.columns.flatMap((column) => column.constraints),
    ...(table.constraints ?? []),
  ];
  for (const item of all) {
    if (item.kind === "Check" && item.properties["noInherit"] === true) {
      return partitionProblem(
        `cannot add NO INHERIT constraint to partitioned table "${table.name}"`,
      );
    }
  }
  return all.some((item) => item.kind === "NotNull" && item.properties["noInherit"] === true)
    ? partitionProblem("not-null constraints on partitioned tables cannot be NO INHERIT")
    : undefined;
};

/** The columns of a table's partition key, whatever the element: the plain ones and those an expression reads. */
export const keyColumnNames = (table: Pick<DatabaseTable, "options">): ReadonlySet<string> => {
  const names = new Set<string>();
  for (const term of partitionKeyOf(table)?.key ?? []) {
    const expression = isRecord(term) ? term["expression"] : undefined;
    readColumns(expression).forEach((column) => names.add(column));
  }
  return names;
};

/** The refusal of dropping or retyping a column of the partition key. */
export const keyColumnProblem = (
  table: Pick<DatabaseTable, "name" | "options">,
  column: string,
  action: "alter" | "drop",
): PartitionProblem | undefined =>
  keyColumnNames(table).has(column)
    ? partitionProblem(
        `cannot ${action} column "${column}" because it is part of the partition key of relation "${table.name}"`,
        "IncompatibleChange",
        column,
      )
    : undefined;

/** The parameters `SET (…)` of a partitioned table: refused unless every one is a `toast.` parameter, which has no effect. */
export const partitionedSetProblem = (
  parameters: readonly { readonly namespace?: string }[],
): PartitionProblem | undefined =>
  parameters.some((item) => item.namespace === undefined)
    ? partitionProblem("cannot specify storage parameters for a partitioned table")
    : undefined;
