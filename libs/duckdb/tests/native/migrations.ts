// Native lowering checks of ADR 0014 Decision 8, items 1 and 2, registered by `native.test.ts`.
// A missing golden `expected.sql` is written for review; set UNCUTSQL_UPDATE_GOLDEN=1 to rewrite
// existing ones after reviewing a change. Live introspection belongs to the driver (Decision 7);
// `liveCanonicalModel` below is the test's own reading of the catalog into the canonical shape.
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import type { TestContext } from "node:test";

import type { DuckDBConnection } from "@duckdb/node-api";
import { Effect, Option } from "effect";

import { document } from "@uncutsql/codec";
import { planDownMigration, tableKey } from "@uncutsql/core";
import type { Constraint, DatabaseSchema, DatabaseTable, SchemaValue } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  liveDataType,
  schema,
} from "../../src/index.ts";
import { foldKey } from "../../src/model/names.ts";
import { trivia } from "../../src/tokens.ts";
import { caseModel, caseResolutions, modelOf, script, upMigration } from "../workflow.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { CatalogSnapshot } from "./catalog.ts";
import type { NativeEngine } from "./engine.ts";
import { rows } from "./probes.ts";

type Native = (name: string, body: (t: TestContext) => Promise<void>) => void;

const cases = new URL("../fixtures/migrations/", import.meta.url);

/** Pair cases: every directory of `fixtures/migrations/` but `unsupported/`. */
const pairCases = (): readonly string[] =>
  globSync("*/after.sql", { cwd: cases })
    .map((file) => file.slice(0, -"/after.sql".length))
    .filter((name) => name !== "unsupported")
    .toSorted();

const optional = (url: URL): string | undefined =>
  existsSync(url) ? readFileSync(url, "utf8") : undefined;

/** The statements of a script, `BEGIN` and `COMMIT` included, without the warning lines. */
export const scriptStatements = (sql: string): readonly string[] =>
  sql
    .split(/;\n|;$/)
    .map((statement) => statement.replace(/^(?:--[^\n]*\n)*/, "").trim())
    .filter((statement) => statement !== "");

/** Runs a migration script statement by statement, inside its own transaction. */
export const runScript = async (connection: DuckDBConnection, sql: string): Promise<void> => {
  const statements = scriptStatements(sql);
  if (statements.length) {
    assert.equal(statements[0], "BEGIN", sql);
    assert.equal(statements.at(-1), "COMMIT", sql);
  }
  for (const statement of statements) {
    await connection.run(statement);
  }
};

const schemaDocument = document(schema, trivia);

/** The text of a fresh build: `fromDatabaseSchema` of the JSON-restored model. */
const freshText = (model: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), (statements) =>
      schemaDocument.encode(statements),
    ),
  );

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * The items of a `duckdb_indexes().expressions` text: bare, or `'…'` with `\` escapes, separated
 * by `, `.
 */
const expressionItems = (text: string): readonly string[] => {
  const items: string[] = [];
  const body = text.slice(1, -1);
  let index = 0;
  while (index < body.length) {
    let item = "";
    if (body[index] === "'") {
      index += 1;
      while (index < body.length && body[index] !== "'") {
        index += body[index] === "\\" ? 1 : 0;
        item += body[index];
        index += 1;
      }
      index += 1;
    } else {
      const end = body.indexOf(", ", index);
      item = body.slice(index, end < 0 ? body.length : end);
      index += item.length;
    }
    items.push(item);
    index += body.startsWith(", ", index) ? 2 : 0;
  }
  return items;
};

const indexTerm = (item: string): SchemaValue =>
  item.startsWith("(")
    ? { expression: null }
    : { column: foldKey(item.startsWith('"') ? item.slice(1, -1).replaceAll('""', '"') : item) };

const user = "database_name = current_database()";

/**
 * The canonical model of the connected database, read from `duckdb_*()` into the shape of
 * `canonicalDatabaseSchema` (ADR 0014 Decision 7). Types go through `liveDataType`.
 */
export const liveCanonicalModel = async (connection: DuckDBConnection): Promise<DatabaseSchema> => {
  const schemas = await rows(
    connection,
    `SELECT schema_name FROM duckdb_schemas() WHERE ${user} AND NOT internal`,
  );
  const namespaces = [
    { identity: { name: "main" }, name: "main", options: { "duckdb:predefined": true } },
    ...schemas.map((row) => {
      const name = String(row["schema_name"]);
      return { identity: { name: foldKey(name) }, name, options: {} };
    }),
  ].toSorted((left, right) => byText(left.identity.name, right.identity.name));
  const keyOf = (row: Record<string, unknown>, name: string) =>
    tableKey({ name: foldKey(String(row[name])), schema: foldKey(String(row["schema_name"])) });
  const tables = new Map<string, DatabaseTable>();
  for (const row of await rows(
    connection,
    `SELECT schema_name, table_name FROM duckdb_tables() WHERE ${user} AND NOT internal`,
  )) {
    const name = String(row["table_name"]);
    tables.set(keyOf(row, "table_name"), {
      columns: [],
      constraints: [],
      identity: { name: foldKey(name), schema: foldKey(String(row["schema_name"])) },
      name,
      options: {},
    });
  }
  const update = (key: string, change: (table: DatabaseTable) => DatabaseTable) => {
    const table = tables.get(key);
    if (table !== undefined) {
      tables.set(key, change(table));
    }
  };
  for (const row of await rows(
    connection,
    `SELECT schema_name, table_name, column_name, data_type, is_nullable, column_default,
       is_generated
     FROM duckdb_columns() WHERE ${user} AND NOT internal
     ORDER BY schema_name, table_name, column_index`,
  )) {
    const generated = row["is_generated"] === true;
    const constraints = [
      ...(row["is_nullable"] === false ? ["NotNull"] : []),
      ...(row["column_default"] !== null && !generated ? ["Default"] : []),
      ...(generated ? ["Generated"] : []),
    ].map((kind) => ({ kind, properties: {} }));
    const name = String(row["column_name"]);
    const dataType = Effect.runSync(liveDataType(String(row["data_type"])));
    update(keyOf(row, "table_name"), (table) => ({
      ...table,
      columns: [...table.columns, { constraints, dataType, key: foldKey(name), name }],
    }));
  }
  const kinds: Readonly<Record<string, string>> = {
    CHECK: "Check",
    "FOREIGN KEY": "ForeignKey",
    "PRIMARY KEY": "PrimaryKey",
    UNIQUE: "Unique",
  };
  for (const row of await rows(
    connection,
    `SELECT schema_name, table_name, constraint_type, constraint_column_names, referenced_table,
       referenced_column_names
     FROM duckdb_constraints() WHERE ${user}`,
  )) {
    const kind = kinds[String(row["constraint_type"])];
    if (kind === undefined) {
      continue;
    }
    const columns = (row["constraint_column_names"] as readonly string[]).map(foldKey);
    const properties: Constraint["properties"] =
      kind === "Check"
        ? // A CHECK lists a column once per read.
          { columns: [...new Set(columns)].toSorted(byText) }
        : kind === "ForeignKey"
          ? {
              columns,
              referencedColumns: (row["referenced_column_names"] as readonly string[]).map(foldKey),
              schema: foldKey(String(row["schema_name"])),
              table: foldKey(String(row["referenced_table"])),
            }
          : { columns };
    update(keyOf(row, "table_name"), (table) => ({
      ...table,
      constraints: [...table.constraints, { kind, properties }],
    }));
  }
  for (const row of await rows(
    connection,
    `SELECT schema_name, table_name, index_name, is_unique, expressions
     FROM duckdb_indexes() WHERE ${user}`,
  )) {
    const name = String(row["index_name"]);
    update(keyOf(row, "table_name"), (table) => ({
      ...table,
      indexes: [
        ...(table.indexes ?? []),
        {
          key: foldKey(name),
          name,
          terms: expressionItems(String(row["expressions"])).map(indexTerm),
          unique: row["is_unique"] === true,
          where: null,
        },
      ],
    }));
  }
  const views = (
    await rows(
      connection,
      `SELECT schema_name, view_name FROM duckdb_views() WHERE ${user} AND NOT internal`,
    )
  )
    .map((row) => {
      const name = String(row["view_name"]);
      return {
        identity: { name: foldKey(name), schema: foldKey(String(row["schema_name"])) },
        name,
        query: null,
      };
    })
    .toSorted((left, right) => byText(tableKey(left.identity), tableKey(right.identity)));
  return {
    namespaces,
    tables: [...tables.values()]
      .map((table) => ({
        ...table,
        constraints: table.constraints
          .map((item) => [JSON.stringify([item.kind, item.properties]), item] as const)
          .toSorted(([left], [right]) => byText(left, right))
          .map(([, item]) => item),
        ...(table.indexes === undefined
          ? {}
          : { indexes: table.indexes.toSorted((left, right) => byText(left.key, right.key)) }),
      }))
      .toSorted((left, right) => byText(tableKey(left.identity), tableKey(right.identity))),
    ...(views.length ? { views } : {}),
  };
};

/** The catalog snapshot and live canonical model of a database. */
interface State {
  readonly canonical: DatabaseSchema;
  readonly snapshot: CatalogSnapshot;
}

const stateOf = async (connection: DuckDBConnection): Promise<State> => ({
  canonical: await liveCanonicalModel(connection),
  snapshot: await catalogSnapshot(connection),
});

export const migrationTests = (
  native: Native,
  engine: NativeEngine,
  corpus: readonly { readonly file: string; readonly text: string }[],
): void => {
  const emptyModel = modelOf("");
  const canonical = (model: DatabaseSchema) => Effect.runSync(canonicalDatabaseSchema(model));
  /** The state of a database built by `sql`, run as one script. */
  const built = (sql: string): Promise<State> =>
    engine.withInstance(async (connection) => {
      if (sql.trim() !== "") {
        await connection.run(sql);
      }
      return stateOf(connection);
    });

  // 1. Corpus migrations: empty → fixture gives a fresh build, fixture → empty an empty database.
  for (const { file, text } of corpus) {
    native(`${file}: migrating empty → fixture → empty matches fresh builds`, async () => {
      const model = modelOf(text);
      const up = Effect.runSync(script(upMigration(emptyModel, model), emptyModel, model));
      const down = Effect.runSync(script(upMigration(model, emptyModel), model, emptyModel));
      const fresh = await built(freshText(model));
      const empty = await built("");
      assert.deepEqual(fresh.canonical, canonical(model), file);
      assert.deepEqual(empty.canonical, canonical(emptyModel));
      await engine.withInstance(async (connection) => {
        await runScript(connection, up);
        assert.deepEqual(await stateOf(connection), fresh, `${file} up`);
        await runScript(connection, down);
        assert.deepEqual(await stateOf(connection), empty, `${file} down`);
      });
    });
  }

  // 2. Pair cases.
  test("the migration pair cases are not empty", () => {
    assert.ok(pairCases().length >= 2);
  });
  for (const name of pairCases()) {
    const directory = new URL(`${name}/`, cases);
    const read = (file: string) => optional(new URL(file, directory));
    const before = caseModel(directory, "before");
    const after = caseModel(directory, "after");
    const up = upMigration(before, after, caseResolutions(directory));
    const upSql = () => Effect.runSync(script(up, before, after));

    test(`migrations/${name}: the up script equals expected.sql`, () => {
      const expected = new URL("expected.sql", directory);
      if (process.env["UNCUTSQL_UPDATE_GOLDEN"] === "1" || !existsSync(expected)) {
        // A new case gets its golden written once, for review.
        writeFileSync(expected, `${upSql()}\n`);
      }
      assert.equal(`${upSql()}\n`, readFileSync(expected, "utf8"));
    });

    native(`migrations/${name}: up gives the after state and keeps data`, async () => {
      // The fresh build writes keys as table constraints, as lowering does (P7).
      const fresh = await built(freshText(after));
      assert.deepEqual(fresh.canonical, canonical(after));
      await engine.withInstance(async (connection) => {
        await connection.run(read("before.sql")!);
        const seed = read("seed.sql");
        if (seed !== undefined) {
          await connection.run(seed);
        }
        await runScript(connection, upSql());
        assert.deepEqual(await stateOf(connection), fresh);
        const check = read("check.sql");
        if (check !== undefined) {
          await connection.run(check);
        }
      });
    });

    // Each `fails-*.sql` adds rows that a data-dependent change refuses (facts 5 to 7): the
    // script fails, and after `ROLLBACK` the catalog is unchanged.
    for (const file of globSync("fails-*.sql", { cwd: directory }).toSorted()) {
      native(`migrations/${name}: up fails atomically on ${file}`, async () => {
        await engine.withInstance(async (connection) => {
          await connection.run(read("before.sql")!);
          const seed = read("seed.sql");
          if (seed !== undefined) {
            await connection.run(seed);
          }
          await connection.run(read(file)!);
          const snapshot = await catalogSnapshot(connection);
          await assert.rejects(runScript(connection, upSql()));
          await connection.run("ROLLBACK");
          assert.deepEqual(await catalogSnapshot(connection), snapshot);
        });
      });
    }

    // A down exists when core can reverse the up and lowering accepts it. A down with drop guards
    // runs without the seed, whose rows the up may carry into guarded tables and columns.
    const down = planDownMigration(up);
    const downSql =
      typeof down === "string"
        ? undefined
        : Effect.runSync(Effect.option(script(down, after, before))).pipe(Option.getOrUndefined);
    if (downSql !== undefined) {
      const guarded = typeof down !== "string" && (down.dropGuards?.length ?? 0) > 0;
      native(`migrations/${name}: down restores the before state`, async () => {
        const fresh = await built(freshText(before));
        await engine.withInstance(async (connection) => {
          await connection.run(read("before.sql")!);
          const seed = guarded ? undefined : read("seed.sql");
          if (seed !== undefined) {
            await connection.run(seed);
          }
          await runScript(connection, upSql());
          await runScript(connection, downSql);
          assert.deepEqual(await stateOf(connection), fresh);
        });
      });
    }
  }

  // 3. Drop guards (Decision 4): a guard aborts the transaction with its message on a nonempty
  // table or column, and passes on an empty one.
  const guardBefore = `CREATE SCHEMA App; CREATE TABLE App."Audit" (id INTEGER); CREATE TABLE App.Account (id INTEGER, "Note" VARCHAR)`;
  const guardCases = [
    {
      afterSql: `CREATE SCHEMA App; CREATE TABLE App.Account (id INTEGER, "Note" VARCHAR)`,
      data: "INSERT INTO App.Audit VALUES (1)",
      empty: undefined,
      label: "table",
      message: "drop_if_empty: App.Audit contains data",
      resolutions: { "app.audit": { action: "drop_if_empty" } },
    },
    {
      afterSql: `CREATE SCHEMA App; CREATE TABLE App."Audit" (id INTEGER); CREATE TABLE App.Account (id INTEGER)`,
      data: "INSERT INTO App.Account VALUES (1, NULL), (2, 'x')",
      // Rows with only NULL in the column count as empty.
      empty: "INSERT INTO App.Account VALUES (1, NULL)",
      label: "column",
      message: "drop_if_empty: App.Account.Note contains data",
      resolutions: { "app.account.note": { action: "drop_if_empty" } },
    },
  ] as const;
  for (const { afterSql, data, empty, label, message, resolutions } of guardCases) {
    const before = modelOf(guardBefore);
    const after = modelOf(afterSql);
    const sql = () =>
      Effect.runSync(script(upMigration(before, after, resolutions), before, after));

    native(
      `a ${label} guard aborts the migration with its message when it holds data`,
      async () => {
        await engine.withInstance(async (connection) => {
          await connection.run(guardBefore);
          await connection.run(data);
          const snapshot = await catalogSnapshot(connection);
          await assert.rejects(runScript(connection, sql()), {
            message: `Invalid Input Error: ${message}`,
          });
          await connection.run("ROLLBACK");
          assert.deepEqual(await catalogSnapshot(connection), snapshot);
        });
      },
    );

    native(`a ${label} guard passes when it holds no data`, async () => {
      const fresh = await built(freshText(after));
      await engine.withInstance(async (connection) => {
        await connection.run(guardBefore);
        if (empty !== undefined) {
          await connection.run(empty);
        }
        await runScript(connection, sql());
        assert.deepEqual(await stateOf(connection), fresh);
      });
    });
  }
};
