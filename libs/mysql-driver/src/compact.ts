// `compact` (ADR 0065 Decision 12): the baseline of a migration prefix, from the model that the
// static replay gives and the rows that a replay on the supplied database leaves, returned only
// when replaying it gives the same model, fingerprint and rows.
import { Effect } from "effect";

import {
  describeChange,
  diffDatabases,
  formatExtractOmissions,
  SchemaDiffError,
} from "@uncutsql/core";
import type {
  DatabaseColumn,
  DatabaseExternals,
  DatabaseSchema,
  DatabaseTable,
  ExtractOmission,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";
import { baselineMigration, dialect, expression } from "@uncutsql/mysql";
import type { Expression, TableRows } from "@uncutsql/mysql";

import { differenceLines } from "./catalog.ts";
import type { MysqlReplayQueries } from "./catalog.ts";
import type { MysqlConnection } from "./connection.ts";
import { describeCause, MysqlExecutionError } from "./error.ts";
import { carriesExternals, externalsNotSupported, fail, redactedError } from "./execution.ts";
import type { Driver } from "./execution.ts";
import { query, quoteName, text } from "./inspect.ts";
import { checkPrefix, readScript, replaySupplied, withSuppliedDatabase } from "./replay.ts";
import type { ReplayScript, ReplaySnapshot } from "./replay.ts";

const nothingWritten = "Nothing was written.";

type Documents = readonly Effect.Success<ReturnType<typeof dialect.parse>>[];

/** A data statement of the prefix that writes a declared external table. */
interface ExternalWrite {
  readonly database: string | undefined;
  readonly omission: ExtractOmission;
}

const externalWrites = (
  migrations: readonly MigrationSource[],
  documents: Documents,
  externals: DatabaseExternals | undefined,
): readonly ExternalWrite[] => {
  const writes = new Map<string, ExternalWrite>();
  for (const [index, statements] of documents.entries()) {
    for (const statement of statements) {
      if (
        statement._tag !== "Delete" &&
        statement._tag !== "Insert" &&
        statement._tag !== "Truncate" &&
        statement._tag !== "Update"
      ) {
        continue;
      }
      const { database, name } = statement.table;
      if (
        !externals?.tables?.some(
          (table) => table.identity.schema === database && table.name === name,
        )
      ) {
        continue;
      }
      const omission: ExtractOmission = {
        category: "unsupported",
        detail: `migration ${migrations[index]!.id}`,
        kind: "write to external table",
        name: database === undefined ? name : `${database}.${name}`,
      };
      writes.set(JSON.stringify(omission), { database, omission });
    }
  }
  return [...writes.values()];
};

const refusal = (id: number, omitted: readonly ExtractOmission[]) =>
  fail(
    [
      `Cannot compact migrations 1 to ${id}: a baseline cannot write:`,
      ...formatExtractOmissions(omitted),
    ].join("\n"),
  );

/** The model that the static replay of the prefix gives, without a database. */
const staticModel = (
  migrations: readonly MigrationSource[],
  documents: Documents,
  externals: DatabaseExternals | undefined,
): Effect.Effect<DatabaseSchema, MysqlExecutionError> =>
  dialect
    .toDatabaseSchema(
      dialect.combineSchemas!(documents),
      "after",
      externals === undefined ? {} : { externals },
    )
    .pipe(
      Effect.mapError((error) => {
        const head = `Cannot compact migrations 1 to ${migrations.at(-1)!.id}`;
        const lines =
          error instanceof SchemaDiffError
            ? error.diagnostics.map(
                ({ document, message }) =>
                  `${head}: migration ${migrations[document ?? 0]!.id}: ${message}`,
              )
            : [`${head}: ${error.message}`];
        return new MysqlExecutionError({ message: [...lines, nothingWritten].join("\n") });
      }),
    );

/**
 * How one column's values are read, as text that the server converts, and written. mysql2's
 * numbers, dates and JSON objects lose information, so none is read as such.
 */
interface ColumnCodec {
  readonly read: (column: string) => string;
  readonly write: (value: string) => Expression;
}

const string = (value: string): Expression => ({ _tag: "StringLiteral", value });

const number = (value: string): Expression => {
  const negative = value.startsWith("-");
  const literal: Expression = { _tag: "NumericLiteral", value: negative ? value.slice(1) : value };
  return negative ? { _tag: "UnaryExpression", operand: literal, operator: "-" } : literal;
};

/** With an exponent, so that the server reads an approximate number. */
const approximate = (value: string): Expression => number(/e/i.test(value) ? value : `${value}e0`);

const asChar = (column: string) => `CAST(${column} AS CHAR)`;

const exact: ColumnCodec = { read: asChar, write: number };

const characters: ColumnCodec = {
  read: (column) => `CONVERT(${column} USING utf8mb4)`,
  write: string,
};

const temporal: ColumnCodec = { read: asChar, write: string };

const binary: ColumnCodec = {
  read: (column) => `HEX(${column})`,
  write: (value) => ({ _tag: "FunctionCall", arguments: [string(value)], name: "UNHEX" }),
};

const codecs: Readonly<Record<string, ColumnCodec>> = {
  bigint: exact,
  binary,
  blob: binary,
  boolean: exact,
  char: characters,
  date: temporal,
  datetime: temporal,
  decimal: exact,
  double: { read: asChar, write: approximate },
  enum: characters,
  // A FLOAT's own text keeps six digits; the DOUBLE it equals keeps them all.
  float: { read: (column) => asChar(`CAST(${column} AS DOUBLE)`), write: approximate },
  int: exact,
  json: temporal,
  longblob: binary,
  longtext: characters,
  mediumblob: binary,
  mediumint: exact,
  mediumtext: characters,
  set: characters,
  smallint: exact,
  text: characters,
  time: temporal,
  // Read under `time_zone = '+00:00'`, so that the offset names the same instant in any session.
  timestamp: { read: asChar, write: (value) => string(`${value}+00:00`) },
  tinyblob: binary,
  tinyint: exact,
  tinytext: characters,
  varbinary: binary,
  varchar: characters,
  year: exact,
};

const hasConstraint = (column: DatabaseColumn, kind: string): boolean =>
  column.constraints.some((constraint) => constraint.kind === kind);

/** The rows of one table as its baseline writes them, sorted by that text. */
interface HeldRows {
  readonly label: string;
  readonly rows: TableRows;
  readonly written: readonly string[];
}

interface Data {
  readonly omitted: readonly ExtractOmission[];
  readonly tables: readonly HeldRows[];
}

const tableData = (session: MysqlConnection, table: DatabaseTable) =>
  Effect.gen(function* () {
    const { identity } = table;
    const label =
      identity.schema === undefined ? identity.name : `${identity.schema}.${identity.name}`;
    const columns: { readonly codec: ColumnCodec; readonly column: DatabaseColumn }[] = [];
    for (const column of table.columns) {
      if (hasConstraint(column, "Generated")) {
        continue;
      }
      const type = String((column.dataType as { readonly name?: unknown } | null)?.name);
      const codec = codecs[type];
      if (codec === undefined) {
        return yield* fail(
          `Cannot read the rows of table ${label}: column ${column.name} has the unsupported type ${type}`,
        );
      }
      columns.push({ codec, column });
    }
    const selected = columns.map(
      ({ codec, column }, index) => `${codec.read(quoteName(column.name))} AS c${index}`,
    );
    const source =
      identity.schema === undefined
        ? quoteName(identity.name)
        : `${quoteName(identity.schema)}.${quoteName(identity.name)}`;
    const found = yield* query(
      session,
      `SELECT ${selected.join(", ") || "1 AS n"} FROM ${source}`,
      `Read the rows of table ${label}`,
    );
    const omitted = new Map<string, ExtractOmission>();
    const rows = yield* Effect.forEach(found, (row) =>
      Effect.gen(function* () {
        const values = columns.map(({ codec, column }, index): Expression => {
          const value = row[`c${index}`];
          if (value === null) {
            return { _tag: "NullLiteral" };
          }
          const read = text(value);
          if (read === "0" && hasConstraint(column, "AutoIncrement")) {
            omitted.set(column.name, {
              category: "unsupported",
              detail: `AUTO_INCREMENT column ${column.name} holds 0, which MySQL replaces by a new number`,
              kind: "rows",
              name: label,
            });
          }
          return codec.write(read);
        });
        const written = yield* Effect.forEach(values, (value) => expression.encode(value)).pipe(
          Effect.mapError(
            (error) =>
              new MysqlExecutionError({
                message: `Cannot write the rows of table ${label}: ${error.message}`,
              }),
          ),
        );
        return { values, written: written.join(", ") };
      }),
    );
    const sorted = rows.toSorted((left, right) => compareCodePoints(left.written, right.written));
    return {
      omitted: [...omitted.values()],
      table: {
        label,
        rows: {
          columns: columns.map(({ column }) => column.name),
          table: identity,
          values: sorted.map(({ values }) => values),
        },
        written: sorted.map(({ written }) => written),
      } satisfies HeldRows,
    };
  });

/** The rows of every managed table of `schema`; `TIMESTAMP` values are read in UTC. */
const readData = (
  session: MysqlConnection,
  schema: DatabaseSchema,
  externals: DatabaseExternals | undefined,
): Effect.Effect<Data, MysqlExecutionError> =>
  Effect.gen(function* () {
    const external = new Set(
      (externals?.tables ?? []).map(({ identity, name }) =>
        JSON.stringify([identity.schema, name]),
      ),
    );
    const managed = schema.tables.filter(
      ({ identity }) => !external.has(JSON.stringify([identity.schema, identity.name])),
    );
    const [current] = yield* query(
      session,
      "SELECT @@SESSION.time_zone AS zone",
      "Read the session time zone",
    );
    const zone = (value: string) =>
      query(session, `SET SESSION time_zone = ${value}`, "Set the session time zone");
    yield* zone("'+00:00'");
    const read = yield* Effect.ensuring(
      Effect.forEach(managed, (table) => tableData(session, table)),
      Effect.ignore(zone(`'${text(current?.["zone"])}'`)),
    );
    return {
      omitted: read.flatMap(({ omitted }) => omitted),
      tables: read.map(({ table }) => table),
    };
  });

/** What the restore check compares of one replayed tip. */
export interface ReplayedState {
  readonly data: readonly Pick<HeldRows, "label" | "written">[];
  readonly fingerprint: ReplaySnapshot["inspection"]["fingerprint"];
  readonly model: DatabaseSchema;
}

const rowCount = (count: number) => `${count} ${count === 1 ? "row" : "rows"}`;

/** A table on one side only differs in the model, which names it. */
const rowDifferences = (
  expected: ReplayedState["data"],
  actual: ReplayedState["data"],
): readonly string[] => {
  const restored = new Map(actual.map((table) => [table.label, table.written]));
  return expected.flatMap(({ label, written }) => {
    const after = restored.get(label);
    if (after === undefined) {
      return [];
    }
    if (after.length !== written.length) {
      return [
        `changed rows of table ${label}: ${rowCount(after.length)} instead of ${written.length}`,
      ];
    }
    return after.every((row, index) => row === written[index])
      ? []
      : [`changed rows of table ${label}: contents`];
  });
};

/**
 * One line per difference of the restored baseline (`actual`) from the replayed prefix
 * (`expected`); none when model, fingerprint and rows are identical.
 */
export const restoreDifferences = (
  expected: ReplayedState,
  actual: ReplayedState,
): Effect.Effect<readonly string[], MysqlExecutionError> =>
  diffDatabases(expected.model, actual.model).pipe(
    Effect.mapError(
      (error) =>
        new MysqlExecutionError({
          message: `Cannot compare the restored baseline: ${describeCause(error)}`,
        }),
    ),
    Effect.map(({ changes }) => [
      ...changes.map(describeChange),
      ...differenceLines(actual.fingerprint, expected.fingerprint).map((line) => line.trimStart()),
      ...rowDifferences(expected.data, actual.data),
    ]),
  );

export const compactOf =
  (
    driver: Driver,
    queries: MysqlReplayQueries,
  ): NonNullable<MigrationExecutor<MysqlExecutionError>["compact"]> =>
  (migrations, options = {}) =>
    Effect.gen(function* () {
      const { externals, replayDatabase } = options;
      const scripts = yield* checkPrefix(
        driver,
        migrations,
        (externals?.tables ?? []).flatMap(({ identity }) => identity.schema ?? []),
      );
      if (driver.profile.externalTables === undefined && carriesExternals(externals, migrations)) {
        return yield* externalsNotSupported(driver);
      }
      if (replayDatabase === undefined) {
        return yield* fail(
          "MySQL compaction replays migrations in a database: pass --replay-database with an empty database on a MySQL 8.4 server",
        );
      }
      // `checkPrefix` refused an empty prefix.
      const tipMigration = migrations.at(-1)!;
      const { id } = tipMigration;
      const documents = yield* Effect.forEach(migrations, (migration) =>
        dialect.parse(migration.sql).pipe(
          Effect.mapError(
            (error) =>
              new MysqlExecutionError({
                message: `Cannot compact migrations 1 to ${id}: migration ${migration.id}: ${error.message}\n${nothingWritten}`,
                migrationId: migration.id,
              }),
          ),
        ),
      );
      const model = yield* staticModel(migrations, documents, externals);
      const writes = externalWrites(migrations, documents, externals);

      return yield* withSuppliedDatabase(driver, queries, replayDatabase, (connection) =>
        Effect.gen(function* () {
          /** Replays `replayed` and reads its tip before the cleanup. */
          const replayTip = (replayed: readonly ReplayScript[]) =>
            Effect.gen(function* () {
              let result: { readonly data: Data; readonly state: ReplayedState } | undefined;
              yield* replaySupplied(
                driver,
                queries,
                connection,
                replayed,
                externals,
                nothingWritten,
                (snapshots) => {
                  const { fingerprint, live } = snapshots.at(-1)!.inspection;
                  return Effect.map(readData(connection, live.schema, externals), (data) => {
                    result = {
                      data,
                      state: { data: data.tables, fingerprint, model: live.schema },
                    };
                  });
                },
              );
              return result!;
            });

          // A write to a table that the replay server holds would change it, so nothing runs.
          for (const { database } of writes) {
            if (
              database === undefined ||
              (yield* query(
                connection,
                queries.database(database),
                "Read the replay server's databases",
              )).length
            ) {
              return yield* refusal(
                id,
                writes.map(({ omission }) => omission),
              );
            }
          }
          const original = yield* replayTip(scripts);
          const omitted = [...writes.map(({ omission }) => omission), ...original.data.omitted];
          if (omitted.length) {
            return yield* refusal(id, omitted);
          }
          const baseline = yield* baselineMigration(
            model,
            original.data.tables.map(({ rows }) => rows),
          ).pipe(
            Effect.mapError(
              (error) =>
                new MysqlExecutionError({
                  message: `Cannot write the baseline: ${describeCause(error)}`,
                }),
            ),
          );
          const sql = `${baseline}\n`;
          const script = yield* readScript(
            driver,
            { ...tipMigration, sql },
            new Set(scripts.at(-1)!.databases),
          );
          const restored = yield* replayTip([script]);
          const lines = yield* restoreDifferences(original.state, restored.state);
          if (lines.length) {
            return yield* fail(
              [
                "Restored baseline differs from the replayed prefix:",
                ...lines.map((line) => `  ${line}`),
              ].join("\n"),
            );
          }
          return sql;
        }),
      );
    }).pipe(Effect.mapError((error) => redactedError(driver, error, [options.replayDatabase])));
