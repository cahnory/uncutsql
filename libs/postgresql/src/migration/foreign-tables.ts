import type { DatabaseColumn, DatabaseTable, MigrationProcedure } from "@uncutsql/core";

import type { AlterTableColumnFdwOptions, AlterTableSetOptions } from "../codecs/alter-table.ts";
import type { AlterOption, CreateOption } from "../codecs/options.ts";
import { columnOptionList, serverOf, tableOptionList } from "../model/foreign-tables.ts";

/*
 * Foreign tables in `generate` (ADR 0073 Decisions 2.5 and 9). A foreign table is written with the
 * tables, after its server, by `CREATE FOREIGN TABLE`; its changes are `ALTER FOREIGN TABLE`; its
 * server, or a change between a table and a foreign table, is a drop and a create.
 */

/**
 * The `OPTIONS` actions that turn `before` into `after`: `DROP` of the names that go, `SET` of the
 * values that change, then `ADD` of the new names. The order of the options is not state.
 */
const alterOptionList = (
  before: readonly CreateOption[],
  after: readonly CreateOption[],
): readonly AlterOption[] => {
  const was = new Map(before.map(({ name, value }) => [name, value]));
  const will = new Map(after.map(({ name, value }) => [name, value]));
  return [
    ...[...was.keys()]
      .filter((name) => !will.has(name))
      .map((name): AlterOption => ({ action: "DROP", name })),
    ...[...will]
      .filter(([name, value]) => was.has(name) && was.get(name) !== value)
      .map(([name, value]): AlterOption => ({ action: "SET", name, value })),
    ...[...will]
      .filter(([name]) => !was.has(name))
      .map(([name, value]): AlterOption => ({ action: "ADD", name, value })),
  ];
};

/**
 * Whether PostgreSQL cannot turn `before` into `after` in place (ADR 0073 Decision 2.5): the server
 * differs, which includes a table that becomes foreign and a foreign table that becomes a table.
 */
const recreatesForeignTable = (before: DatabaseTable, after: DatabaseTable): boolean =>
  serverOf(before) !== serverOf(after);

/**
 * The procedures with each altered or renamed table that `recreatesForeignTable` is a drop of the
 * before table and a create of the after table. Triggers, rules, policies, statistics and views
 * that read the table are rebuilt as for any dropped table that the after model still holds.
 */
export const withRecreatedForeignTables = (
  procedures: readonly MigrationProcedure[],
): readonly MigrationProcedure[] =>
  procedures.flatMap((procedure): readonly MigrationProcedure[] =>
    (procedure._tag === "AlterTable" || procedure._tag === "RenameTable") &&
    recreatesForeignTable(procedure.before, procedure.after)
      ? [
          { _tag: "DropTable", table: procedure.before },
          { _tag: "CreateTable", table: procedure.after },
        ]
      : [procedure],
  );

/** `OPTIONS (…)` of a foreign table that has `before` and will have `after`, none when they match. */
export const tableOptionChanges = (
  before: DatabaseTable["options"] | undefined,
  after: DatabaseTable["options"] | undefined,
): readonly AlterTableSetOptions[] => {
  const options = alterOptionList(
    tableOptionList({ options: before ?? {} }),
    tableOptionList({ options: after ?? {} }),
  );
  return options.length === 0 ? [] : [{ _tag: "SetOptions", options }];
};

/** `ALTER COLUMN … OPTIONS (…)` of a kept column of a foreign table, none when they match. */
export const columnOptionChanges = (
  before: DatabaseColumn,
  after: DatabaseColumn,
): readonly AlterTableColumnFdwOptions[] => {
  const options = alterOptionList(
    columnOptionList(before.constraints ?? []) ?? [],
    columnOptionList(after.constraints ?? []) ?? [],
  );
  return options.length === 0
    ? []
    : [{ _tag: "AlterColumnOptions", column: after.name, columnKeyword: true, options }];
};
