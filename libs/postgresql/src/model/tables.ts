import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type { DatabaseColumn, DatabaseTable } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type {
  ColumnConstraint,
  ColumnDefinition,
  CreateTable,
  TableConstraint,
} from "../codecs/create-table/types.ts";
import type { Statement } from "../codecs/schema.ts";
import type { SerialSpelling, SerialTypeName, TypeName } from "../codecs/type-name.ts";
import { collateKind, columnConstraintSyntax, tableConstraintSyntax } from "./constraints.ts";
import { fromDataType } from "./data-type.ts";
import type { DataTypeError } from "./data-type.ts";
import { indexSyntax } from "./indexes.ts";
import { serialColumnKey } from "./serial.ts";
import type { SerialColumns } from "./serial.ts";
import {
  isTableOption,
  propertyActionsOf,
  storageParameterOf,
  tableClauses,
} from "./table-options.ts";

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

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
    let constraints = Array.isArray(column.constraints) ? column.constraints : [];
    if (serial !== undefined) {
      // The serial spelling expands to a leading NOT NULL and the trailing nextval default.
      constraints = constraints.slice(0, -1);
      const first = constraints[0];
      if (first?.kind === "NotNull" && Object.keys(first.properties).length === 0) {
        constraints = constraints.slice(1);
      }
    }
    const collations = constraints.filter((item) => item?.kind === collateKind);
    const collation = collations[0]?.properties["collation"];
    if (
      collations.length > 1 ||
      (collations.length === 1 &&
        (typeof collation !== "string" || Object.keys(collations[0]!.properties).length !== 1))
    ) {
      return yield* refuse(`Column ${column.name} has an unsupported Collate constraint`);
    }
    const others: ColumnConstraint[] = yield* Effect.forEach(
      constraints.filter((item) => item?.kind !== collateKind),
      columnConstraintSyntax,
    );
    return {
      _tag: "ColumnDefinition" as const,
      ...(typeof collation === "string" ? { collation } : {}),
      constraints: others,
      name: column.name,
      type: type.success,
    };
  });

/**
 * The `CREATE TABLE` statement of a table model, with a qualified name. A catalog, an undeclared
 * namespace, options or values the subset cannot write fail with `EncodeError`.
 */
export const tableSyntax = (
  table: DatabaseTable,
  declared: ReadonlySet<string>,
  serials: SerialColumns | undefined = undefined,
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
    const columns = yield* Effect.forEach(table.columns ?? [], (column) =>
      columnSyntax(column, serials?.columns.get(serialColumnKey(tableKey(identity), column.name))),
    );
    const constraints: TableConstraint[] = yield* Effect.forEach(
      table.constraints ?? [],
      tableConstraintSyntax,
    );
    const { parameters, tablespace, unlogged, using } = tableClauses(table.options);
    return {
      _tag: "CreateTable" as const,
      elements: [...columns, ...constraints],
      ifNotExists: false,
      name: table.name,
      ...(parameters === undefined ? {} : { parameters: parameters.map(storageParameterOf) }),
      schema: identity.schema,
      ...(tablespace === undefined ? {} : { tablespace }),
      ...(unlogged === undefined ? {} : { unlogged }),
      ...(using === undefined ? {} : { using }),
    };
  });

/**
 * The `ALTER TABLE` of a table's owner, clustering index and replica identity: none when it has no
 * such property. It follows the table's indexes and constraints, which it may name.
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
    return found.actions.length === 0
      ? []
      : [
          {
            _tag: "AlterTable" as const,
            actions: found.actions,
            schema: table.identity.schema!,
            table: table.name,
          },
        ];
  });

/** The statements of a table: `CREATE TABLE`, then each of its indexes in order. */
export const tableStatements = (
  table: DatabaseTable,
  declared: ReadonlySet<string>,
  serials: SerialColumns | undefined = undefined,
): Effect.Effect<readonly Statement[], EncodeError> =>
  Effect.gen(function* () {
    const created = yield* tableSyntax(table, declared, serials);
    if (table.indexes !== undefined && !Array.isArray(table.indexes)) {
      return yield* refuse(`Table ${created.schema}.${created.name} has malformed indexes`);
    }
    const items = yield* Effect.forEach(table.indexes ?? [], (index) =>
      indexSyntax(index, created.schema!, created.name),
    );
    return [created, ...items];
  });
