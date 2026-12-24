import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type { Constraint, DatabaseColumn, DatabaseTable } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { AlterIndex, AlterIndexDependsOn } from "../codecs/alter-index.ts";
import type { AlterTable, AlterTableStatementAction } from "../codecs/alter-table.ts";
import type { CreateForeignTable } from "../codecs/create-foreign-table.ts";
import type {
  ColumnConstraint,
  ColumnDefinition,
  ColumnOptions,
  CreateTable,
  TableConstraint,
  TableElement,
} from "../codecs/create-table/types.ts";
import type { Statement } from "../codecs/schema.ts";
import type { SerialSpelling, SerialTypeName, TypeName } from "../codecs/type-name.ts";
import { namedConstraints, primaryKeyColumns } from "../migration/names.ts";
import {
  collateKind,
  columnConstraintSyntax,
  compressionKind,
  isLeadingKind,
  optionsKind,
  statisticsKind,
  storageKind,
  tableConstraintSyntax,
} from "./constraints.ts";
import { fromDataType } from "./data-type.ts";
import type { DataTypeError } from "./data-type.ts";
import { columnOptionList, isForeignTable, serverOf, tableOptionList } from "./foreign-tables.ts";
import { dependsOnOption, indexSyntax, statisticsOption, withoutAlterOptions } from "./indexes.ts";
import { declaredPart, parentsOf } from "./inheritance.ts";
import { withoutForeignKeyClones } from "./partition-foreign-keys.ts";
import { partitionBySyntax } from "./partitioning.ts";
import { partitionDeclaredPart, partitionLinkOf, partitionOfSyntax } from "./partitions.ts";
import { serialColumnKey } from "./serial.ts";
import type { SerialColumns } from "./serial.ts";
import {
  defaultTablespace,
  isTableOption,
  partitionByOption,
  partitionOfOption,
  propertyActionsOf,
  storageParameterOf,
  tableClauses,
  tablespaceOption,
} from "./table-options.ts";
import { ofTypeOf } from "./typed-tables.ts";

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/**
 * Whether `CREATE TABLE` cannot say a constraint: PostgreSQL marks the constraints of a new table
 * valid, so `NOT VALID` is written by an `ALTER TABLE` after the table. A `NOT ENFORCED` one is
 * stored as not valid and is written inline.
 */
const needsAlter = (item: Constraint): boolean =>
  item?.properties?.["notValid"] === true && item.properties["notEnforced"] !== true;

/**
 * A table split into what `CREATE TABLE` writes and what follows it: from the first table
 * constraint that is not valid, every table constraint (so that they read back in order), and the
 * NOT NULL constraints that are not valid.
 */
const splitTable = (given: DatabaseTable, parent?: DatabaseTable) => {
  // A foreign key clone is given by the key it comes from (ADR 0056 Decision 5.8).
  const whole = withoutForeignKeyClones(given);
  const table =
    partitionLinkOf(whole) === undefined
      ? declaredPart(whole)
      : partitionDeclaredPart(whole, parent);
  const constraints = Array.isArray(table.constraints) ? table.constraints : [];
  const first = constraints.findIndex(needsAlter);
  const columns = Array.isArray(table.columns) ? table.columns : [];
  return {
    later: first < 0 ? [] : constraints.slice(first),
    notNulls: columns.flatMap((column) =>
      (Array.isArray(column?.constraints) ? column.constraints : [])
        .filter((item: Constraint) => item?.kind === "NotNull" && needsAlter(item))
        .map((entry: Constraint) => ({ column: column.name, entry })),
    ),
    now: {
      ...table,
      columns: columns.map((column) =>
        Array.isArray(column?.constraints)
          ? {
              ...column,
              constraints: column.constraints.filter(
                (item: Constraint) => !(item?.kind === "NotNull" && needsAlter(item)),
              ),
            }
          : column,
      ),
      constraints: first < 0 ? constraints : constraints.slice(0, first),
    },
  };
};

/** The column definition of a column model, with its `COLLATE` clause and constraints. */
export const columnSyntax = (
  column: DatabaseColumn,
  serial?: SerialSpelling,
): Effect.Effect<ColumnDefinition, EncodeError> =>
  Effect.gen(function* () {
    if (!isRecord(column) || column.key !== column.name || typeof column.name !== "string") {
      return yield* refuse("Database model contains a column key that differs from its name");
    }
    const type: Result.Result<SerialTypeName | TypeName, DataTypeError> =
      serial === undefined
        ? fromDataType(column.dataType)
        : Result.succeed<SerialTypeName>({ name: serial });
    if (Result.isFailure(type)) {
      return yield* refuse(`Column ${column.name}: ${type.failure.message}`);
    }
    const written = Array.isArray(column.constraints) ? column.constraints : [];
    // The collation and the column properties lead the column; the rest are constraints.
    const leading = written.filter(
      (item) => typeof item?.kind === "string" && isLeadingKind(item.kind),
    );
    let constraints = written.filter((item) => !leading.includes(item));
    if (serial !== undefined) {
      // The serial spelling expands to a leading NOT NULL and the trailing nextval default.
      constraints = constraints.slice(0, -1);
      const first = constraints[0];
      if (first?.kind === "NotNull" && Object.keys(first.properties).length === 0) {
        constraints = constraints.slice(1);
      }
    }
    const collations = leading.filter((item) => item.kind === collateKind);
    const collation = collations[0]?.properties["collation"];
    const collationSchema = collations[0]?.properties["collationSchema"];
    if (
      collations.length > 1 ||
      (collations.length === 1 &&
        (typeof collation !== "string" ||
          (collationSchema !== undefined && typeof collationSchema !== "string") ||
          Object.keys(collations[0]!.properties).length !==
            (collationSchema === undefined ? 1 : 2)))
    ) {
      return yield* refuse(`Column ${column.name} has an unsupported Collate constraint`);
    }
    /** The text of the one entry of `kind` the column holds, which has the one property `key`. */
    const entryText = (kind: string, key: string) => {
      const found = leading.filter((item) => item.kind === kind);
      const text = found[0]?.properties[key];
      return found.length > 1 ||
        (found.length === 1 &&
          (typeof text !== "string" || Object.keys(found[0]!.properties).length !== 1))
        ? refuse(`Column ${column.name} has an unsupported ${kind} constraint`)
        : Effect.succeed(text as string | undefined);
    };
    const storage = yield* entryText(storageKind, "storage");
    const compression = yield* entryText(compressionKind, "method");
    const others: ColumnConstraint[] = yield* Effect.forEach(constraints, columnConstraintSyntax);
    const options = columnOptionList(leading);
    return {
      _tag: "ColumnDefinition" as const,
      ...(typeof collation === "string" ? { collation } : {}),
      ...(typeof collationSchema === "string" ? { collationSchema } : {}),
      ...(compression === undefined ? {} : { compression }),
      constraints: others,
      name: column.name,
      ...(options === undefined ? {} : { options }),
      ...(storage === undefined ? {} : { storage: storage.toLowerCase() }),
      type: type.success,
    };
  });

/**
 * The `CREATE TABLE` statement of a table model, with a qualified name. A catalog, an undeclared
 * namespace, options or values the subset cannot write fail with `EncodeError`. A foreign table is
 * written by `foreignTableSyntax`.
 */
export const tableSyntax = (
  table: DatabaseTable,
  declared: ReadonlySet<string>,
  serials: SerialColumns | undefined = undefined,
  byKey: ReadonlyMap<string, DatabaseTable> | undefined = undefined,
): Effect.Effect<CreateTable, EncodeError> =>
  isForeignTable(table)
    ? refuse(
        `Table ${table.identity?.schema}.${table.name} is a foreign table, which this migration step does not write yet`,
      )
    : tableDefinition(table, declared, serials, byKey);

/**
 * `table` as `CREATE TABLE` writes it: a partition in the default tablespace of a parent that has
 * one says `pg_default`, or it would take the parent's. PostgreSQL refuses that on a partitioned
 * table, which is left as it is. `byKey` holds the parent.
 */
export const withWrittenTablespace = (
  table: DatabaseTable,
  byKey: ReadonlyMap<string, DatabaseTable> | undefined,
): DatabaseTable => {
  const link = partitionLinkOf(table);
  const parent = link === undefined ? undefined : byKey?.get(tableKey(link.parent));
  return parent?.options?.[tablespaceOption] === undefined ||
    table.options[tablespaceOption] !== undefined ||
    table.options[partitionByOption] !== undefined ||
    isForeignTable(table)
    ? table
    : { ...table, options: { ...table.options, [tablespaceOption]: defaultTablespace } };
};

/** The `CREATE FOREIGN TABLE` statement of a foreign table model (ADR 0073 Decision 9.1). */
export const foreignTableSyntax = (
  table: DatabaseTable,
  declared: ReadonlySet<string>,
  serials: SerialColumns | undefined = undefined,
  byKey: ReadonlyMap<string, DatabaseTable> | undefined = undefined,
): Effect.Effect<CreateForeignTable, EncodeError> =>
  Effect.gen(function* () {
    const server = serverOf(table);
    const created = yield* tableDefinition(table, declared, serials, byKey);
    const label = `Table ${created.schema}.${created.name}`;
    if (server === undefined) {
      return yield* refuse(`${label} is not a foreign table`);
    }
    if (
      created.ofType !== undefined ||
      created.partitionBy !== undefined ||
      created.parameters !== undefined ||
      created.tablespace !== undefined ||
      created.unlogged !== undefined ||
      created.using !== undefined
    ) {
      return yield* refuse(`${label} is a foreign table with properties it cannot have`);
    }
    if (
      created.partitionOf !== undefined &&
      (table.columns ?? []).some((column) => columnOptionList(column.constraints) !== undefined)
    ) {
      return yield* refuse(
        `${label} is a foreign partition with column options, which are written by ALTER FOREIGN TABLE`,
      );
    }
    const options = tableOptionList(table);
    return {
      _tag: "CreateForeignTable" as const,
      elements: created.elements,
      ifNotExists: false,
      ...(created.inherits === undefined ? {} : { inherits: created.inherits }),
      name: created.name,
      ...(options.length === 0 ? {} : { options }),
      ...(created.partitionOf === undefined ? {} : { partitionOf: created.partitionOf }),
      schema: created.schema!,
      server,
    };
  });

const tableDefinition = (
  table: DatabaseTable,
  declared: ReadonlySet<string>,
  serials: SerialColumns | undefined = undefined,
  byKey: ReadonlyMap<string, DatabaseTable> | undefined = undefined,
): Effect.Effect<CreateTable, EncodeError> =>
  Effect.gen(function* () {
    const identity = isRecord(table.identity) ? table.identity : undefined;
    if (
      identity === undefined ||
      identity.catalog !== undefined ||
      typeof identity.schema !== "string" ||
      identity.name !== table.name ||
      typeof table.name !== "string"
    ) {
      return yield* refuse(
        "Database model contains a table identity unsupported by PostgreSQL: no catalog, a schema and a name equal to the table name",
      );
    }
    if (!declared.has(identity.schema)) {
      return yield* refuse(
        `Table ${identity.schema}.${identity.name} is in an undeclared namespace ${identity.schema}`,
      );
    }
    if (!isRecord(table.options) || !Object.keys(table.options).every(isTableOption)) {
      return yield* refuse(
        `Table ${identity.schema}.${identity.name} has options unsupported by PostgreSQL`,
      );
    }
    const link = partitionLinkOf(table);
    const { now } = splitTable(
      table,
      link === undefined ? undefined : byKey?.get(tableKey(link.parent)),
    );
    const keyed = primaryKeyColumns(table) ?? [];
    for (const column of now.columns ?? []) {
      // `CREATE TABLE` refuses it, and `ALTER CONSTRAINT … NO INHERIT` is not written yet.
      if (
        keyed.includes(column.name) &&
        (column.constraints ?? []).some(
          (item: Constraint) => item.kind === "NotNull" && item.properties["noInherit"] === true,
        )
      ) {
        return yield* refuse(
          `Column ${column.name} is in the primary key and has a NO INHERIT NOT NULL constraint, which PostgreSQL refuses in CREATE TABLE`,
        );
      }
    }
    const defined = yield* Effect.forEach(now.columns ?? [], (column) =>
      columnSyntax(column, serials?.columns.get(serialColumnKey(tableKey(identity), column.name))),
    );
    // A partition has the columns of its parent: what it declares is written as column options.
    const typed = ofTypeOf(table);
    // A typed table has the columns of its type: its own constraints are written as options.
    const columns: readonly TableElement[] =
      link === undefined && typed === undefined
        ? defined
        : defined
            .filter(({ constraints }) => typed === undefined || constraints.length > 0)
            .map(({ constraints, name }): ColumnOptions => ({
              _tag: "ColumnOptions",
              constraints,
              name,
              withOptions: true,
            }));
    const partitionOf =
      table.options[partitionOfOption] === undefined
        ? undefined
        : yield* partitionOfSyntax(`Table ${identity.schema}.${identity.name}`, link);
    const constraints: TableConstraint[] = yield* Effect.forEach(
      now.constraints ?? [],
      tableConstraintSyntax,
    );
    const { parameters, tablespace, unlogged, using } = tableClauses(
      withWrittenTablespace(table, byKey).options,
    );
    const parents = parentsOf(table);
    const partitioned = table.options[partitionByOption];
    const partitionBy =
      partitioned === undefined
        ? undefined
        : yield* partitionBySyntax(`Table ${identity.schema}.${identity.name}`, partitioned);
    return {
      _tag: "CreateTable" as const,
      elements: [...columns, ...constraints],
      ifNotExists: false,
      ...(parents.length === 0
        ? {}
        : { inherits: parents.map(({ name, schema }) => ({ name, schema })) }),
      name: table.name,
      ...(typed === undefined ? {} : { ofType: { name: typed.name, schema: typed.schema } }),
      ...(parameters === undefined ? {} : { parameters: parameters.map(storageParameterOf) }),
      ...(partitionBy === undefined ? {} : { partitionBy }),
      ...(partitionOf === undefined ? {} : { partitionOf }),
      schema: identity.schema,
      ...(tablespace === undefined ? {} : { tablespace }),
      ...(unlogged === undefined ? {} : { unlogged }),
      ...(using === undefined ? {} : { using }),
    };
  });

/** The `SET STATISTICS` and `SET (…)` actions of the columns of a table, which no definition holds. */
const columnPropertyActions = (
  table: DatabaseTable,
): Effect.Effect<readonly AlterTableStatementAction[], EncodeError> =>
  Effect.gen(function* () {
    const actions: AlterTableStatementAction[] = [];
    for (const column of table.columns ?? []) {
      for (const item of column.constraints ?? []) {
        const target = item.properties["target"];
        const options = item.properties["options"];
        if (item.kind === statisticsKind) {
          if (typeof target !== "number" || !Number.isInteger(target)) {
            return yield* refuse(`Column ${column.name} has a malformed Statistics constraint`);
          }
          actions.push({
            _tag: "SetStatistics",
            column: column.name,
            columnKeyword: true,
            target: String(target),
          });
        } else if (item.kind === optionsKind) {
          if (
            !Array.isArray(options) ||
            options.length === 0 ||
            !options.every((text) => typeof text === "string" && text.includes("="))
          ) {
            return yield* refuse(`Column ${column.name} has a malformed Options constraint`);
          }
          actions.push({
            _tag: "SetColumnOptions",
            column: column.name,
            columnKeyword: true,
            parameters: (options as readonly string[]).map(storageParameterOf),
          });
        }
      }
    }
    return actions;
  });

/**
 * The `ALTER TABLE` of a table's owner, clustering index and replica identity, and of the
 * statistics targets and attribute options of its columns: none when it has no such property. It
 * follows the table's indexes and constraints, which it may name.
 */
export const tablePropertyStatements = (
  table: DatabaseTable,
): Effect.Effect<readonly Statement[], EncodeError> =>
  Effect.gen(function* () {
    const found = propertyActionsOf(table.options);
    if ("malformed" in found) {
      return yield* refuse(
        `Table ${table.identity.schema}.${table.name} has a malformed ${found.malformed} option`,
      );
    }
    const actions = [...found.actions, ...(yield* columnPropertyActions(table))];
    return actions.length === 0
      ? []
      : [
          {
            _tag: "AlterTable" as const,
            actions,
            schema: table.identity.schema!,
            table: table.name,
          },
        ];
  });

/**
 * The `ALTER TABLE … ADD` statements that follow the `CREATE TABLE` of a table: its constraints
 * that are not valid, which `CREATE TABLE` would make valid, one statement each so that they apply
 * in order. None when every constraint is valid.
 */
export const tableAdditions = (
  table: DatabaseTable,
): Effect.Effect<readonly AlterTable[], EncodeError> =>
  Effect.map(tableAdditionConstraints(table), (constraints): readonly AlterTable[] =>
    constraints.map((constraint) => ({
      _tag: "AlterTable",
      actions: [{ _tag: "AddConstraint", constraint }],
      schema: table.identity.schema!,
      table: table.name,
    })),
  );

/** The constraints of `tableAdditions`, in order. */
export const tableAdditionConstraints = (
  table: DatabaseTable,
): Effect.Effect<readonly TableConstraint[], EncodeError> =>
  Effect.gen(function* () {
    const { later, notNulls } = splitTable(table);
    const tail = yield* Effect.forEach(later, tableConstraintSyntax);
    const entries = yield* Effect.forEach(notNulls, ({ column, entry }) =>
      Effect.map(
        columnConstraintSyntax({
          kind: "NotNull",
          properties: Object.fromEntries(
            Object.entries(entry.properties).filter(([key]) => key !== "notValid"),
          ) as Constraint["properties"],
        }),
        (written): TableConstraint => ({
          _tag: "NotNull",
          column,
          ...(written.name === undefined ? {} : { name: written.name }),
          ...(written._tag === "NotNull" && written.noInherit === true
            ? { noInherit: true as const }
            : {}),
          notValid: true,
        }),
      ),
    );
    return [...tail, ...entries];
  });

/** The statements of a table: `CREATE TABLE`, then each of its indexes in order. */
export const tableStatements = (
  table: DatabaseTable,
  declared: ReadonlySet<string>,
  serials: SerialColumns | undefined = undefined,
  byKey: ReadonlyMap<string, DatabaseTable> | undefined = undefined,
): Effect.Effect<readonly Statement[], EncodeError> =>
  Effect.gen(function* () {
    const created = isForeignTable(table)
      ? yield* foreignTableSyntax(table, declared, serials, byKey)
      : yield* tableSyntax(table, declared, serials, byKey);
    if (table.indexes !== undefined && !Array.isArray(table.indexes)) {
      return yield* refuse(`Table ${created.schema}.${created.name} has malformed indexes`);
    }
    const items = yield* Effect.forEach(table.indexes ?? [], (index) =>
      indexSyntax(withoutAlterOptions(index), created.schema!, created.name),
    );
    return [created, ...items];
  });

/** The extensions of a `dependsOn` value, or why it is malformed. */
const extensionList = (value: unknown, label: string) =>
  value === undefined
    ? Effect.succeed([] as readonly string[])
    : Array.isArray(value) &&
        value.length > 0 &&
        value.every((item) => typeof item === "string" && item !== "")
      ? Effect.succeed(value as readonly string[])
      : refuse(`${label} has a malformed dependsOn`);

/**
 * The `ALTER INDEX` statements of a table's indexes: the statistics targets of expression columns
 * and the extension dependencies, which no `CREATE INDEX` or key constraint holds. They follow the
 * indexes and constraints they name.
 */
export const indexPropertyStatements = (
  table: DatabaseTable,
): Effect.Effect<readonly (AlterIndex | AlterIndexDependsOn)[], EncodeError> =>
  Effect.gen(function* () {
    const schema = table.identity.schema!;
    const statements: (AlterIndex | AlterIndexDependsOn)[] = [];
    const depends = (name: string, extensions: readonly string[]) => {
      for (const extension of extensions) {
        statements.push({ _tag: "AlterIndexDependsOn", depends: true, extension, name, schema });
      }
    };
    for (const index of table.indexes ?? []) {
      const label = `Index ${schema}.${index.name}`;
      const targets = index.options?.[statisticsOption];
      if (targets !== undefined) {
        if (
          !Array.isArray(targets) ||
          targets.length === 0 ||
          !targets.every(
            (item) =>
              isRecord(item) &&
              Number.isInteger(item["column"]) &&
              Number.isInteger(item["target"]),
          )
        ) {
          return yield* refuse(`${label} has a malformed statistics option`);
        }
        statements.push({
          _tag: "AlterIndex",
          actions: (targets as readonly { column: number; target: number }[]).map((item) => ({
            _tag: "SetStatistics" as const,
            column: item.column,
            columnKeyword: true as const,
            target: String(item.target),
          })),
          name: index.name,
          schema,
        });
      }
      depends(index.name, yield* extensionList(index.options?.[dependsOnOption], label));
    }
    for (const item of namedConstraints(table)) {
      if (item.kind === "PrimaryKey" || item.kind === "Unique") {
        depends(
          item.name,
          yield* extensionList(
            item.constraint?.properties["dependsOn"],
            `Constraint ${schema}.${item.name}`,
          ),
        );
      }
    }
    return statements;
  });
