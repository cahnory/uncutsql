import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect, Result } from "effect";

import type {
  DatabaseSchema,
  Dialect,
  MigrationCheckpoint,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";

import { applyGenerated, verifyGenerated } from "../src/apply.ts";
import { schemaDigest } from "../src/lock.ts";

// MYF-03 G2a: the real generate proof. Every positive fixture below is produced by the real CLI
// `generate` running the unwrapped production dialect; no lock or migration file is hand-built.
// The CLI does not depend on @uncutsql/mysql, so the dialect is loaded from its source.
const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const mysqlUrl = new URL("../../mysql/src/index.ts", import.meta.url).href;

interface CharsetDefaults {
  readonly connection: { readonly charset: string; readonly collation: string };
  readonly server: { readonly charset: string; readonly collation: string };
}

const mysql = (await import(mysqlUrl)) as {
  canonicalDatabaseSchema: (
    model: DatabaseSchema,
    defaults: CharsetDefaults,
  ) => Effect.Effect<DatabaseSchema, Error>;
  dialect: Dialect<unknown, unknown>;
};
const mysqlDialect = mysql.dialect;
// Test-only wrapper for the verify/apply-gated paths only, removed at final enablement. Production
// generation never sees it: the CLI runs above always load the unwrapped dialect from the config.
const dialect: Dialect<unknown, unknown> = { ...mysqlDialect, supportsExternals: true };

const run = <A, E>(effect: Effect.Effect<A, E>): A => {
  const result = Effect.runSync(Effect.result(effect));
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? String(result.failure) : "");
  return result.success;
};

const parse = (sql: string): unknown => run(mysqlDialect.parse(sql));

/** The real dialect's model of a schema text, JSON-round-tripped as the lock write reads it. */
const modelOf = (sql: string): DatabaseSchema =>
  JSON.parse(
    JSON.stringify(run(mysqlDialect.toDatabaseSchema(parse(sql), "after"))),
  ) as DatabaseSchema;

// The connection database that holds history and progress is separate from the managed databases:
// the schema never creates it, it is always managed, and managedSchemas lists only what the schema
// files create (config.ts: "MySQL's connection database is always managed and unlisted").
const declarations = `CREATE DATABASE app;
CREATE DATABASE audit;
DECLARE EXTERNAL TABLE auth.users (id INT NOT NULL, email VARCHAR(10) NOT NULL, PRIMARY KEY (id), UNIQUE (email));
`;
const v1 = `${declarations}CREATE TABLE app.child (id INT PRIMARY KEY, user_id INT NOT NULL, CONSTRAINT child_user_fk FOREIGN KEY (user_id) REFERENCES auth.users (id));
CREATE TABLE audit.event (id INT PRIMARY KEY);
`;
const v2 = `${declarations}CREATE TABLE app.child (id INT PRIMARY KEY, user_id INT NOT NULL);
CREATE TABLE audit.event (id INT PRIMARY KEY);
`;

const defaults: CharsetDefaults = {
  connection: { charset: "latin1", collation: "latin1_swedish_ci" },
  server: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
};

interface LockFile {
  readonly database: DatabaseSchema;
  readonly dialect: string;
  readonly formatVersion: number;
  readonly lastMigrationId: number;
  readonly lastMigrationSha256: string;
}

/** A project whose migrations and lock come only from real CLI `generate` runs. */
const project = (t: TestContext) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-generate-mysql-externals-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const put = (name: string, content: string) => writeFileSync(join(cwd, name), content);
  const runCli = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  put(
    "uncutsql.config.json",
    JSON.stringify({
      dialect: mysqlUrl,
      experimentalDialect: "mysql",
      managedSchemas: ["app", "audit"],
      schema: "schema.sql",
    }),
  );
  /** One real generation of `sql`, through the unwrapped production dialect. */
  const generate = (sql: string) => {
    put("schema.sql", sql);
    const result = runCli("generate", "--confirm-externals");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
  };
  const directory = join(cwd, "migrations");
  const up = (id: number) => readFileSync(join(directory, `00000${id}.up.sql`), "utf8");
  const down = (id: number) => readFileSync(join(directory, `00000${id}.down.sql`), "utf8");
  const lock = () =>
    JSON.parse(readFileSync(join(directory, "uncutsql.lock.json"), "utf8")) as LockFile;
  const at = (id: number): MigrationCheckpoint => ({
    id,
    sha256: id ? hashMigrationPair(up(id), down(id)) : null,
  });
  /** The lock's canonical subset of the external table a use reports. */
  const expectTable = (
    columnKeys: readonly string[],
    key: { readonly columns: readonly string[]; readonly kind: string },
  ) => {
    const table = lock().database.externals!.tables![0]!;
    const constraint = table.constraints.find(
      (item) =>
        item.kind === key.kind &&
        JSON.stringify(item.properties["columns"]) === JSON.stringify(key.columns),
    );
    assert.ok(constraint, `no ${key.kind} (${key.columns.join(", ")}) on the locked table`);
    return {
      ...table,
      columns: table.columns.filter((column) => columnKeys.includes(column.key)),
      constraints: [constraint],
    };
  };
  /** Runs `applyGenerated` with an executor that records the sources it receives. */
  const record = async (
    direction: "up" | "down",
    checkpoint: MigrationCheckpoint,
    selected: Dialect<unknown, unknown> = dialect,
  ) => {
    let sources: readonly MigrationSource[] = [];
    const warnings: string[] = [];
    const execute: MigrationExecutor["apply"] = (_target, received) =>
      Effect.sync(() => {
        sources = received;
        return { appliedIds: [], lastAppliedId: checkpoint.id };
      });
    await Effect.runPromise(
      applyGenerated(
        {
          apply: execute,
          checkpoint: () => Effect.succeed(checkpoint),
          dialect: "mysql",
          rollback: execute,
        },
        "target",
        directory,
        direction,
        {
          dialect: Effect.succeed(selected),
          onWarning: (warning) => Effect.sync(() => void warnings.push(warning)),
        },
      ),
    );
    return { sources, warnings };
  };
  return { at, directory, down, expectTable, generate, lock, record, up };
};

/** The generated SQL with the dialect's identifier quoting normalized away. */
const flat = (sql: string) => sql.replaceAll("`", "");

test("the production dialect stays unset and real unwrapped generate lowers both managed databases", (t) => {
  assert.equal(mysqlDialect.supportsExternals, undefined);
  const f = project(t);
  // Two successive real schemas, both generated by the unwrapped production dialect.
  f.generate(v1);
  f.generate(v2);

  const up1 = flat(f.up(1));
  const down1 = flat(f.down(1));
  const up2 = flat(f.up(2));
  const down2 = flat(f.down(2));
  // Both managed databases and both managed tables are generated.
  assert.ok(up1.includes("CREATE DATABASE app;"), up1);
  assert.ok(up1.includes("CREATE DATABASE audit;"), up1);
  assert.ok(up1.includes("CREATE TABLE app.child"), up1);
  assert.ok(up1.includes("CREATE TABLE audit.event"), up1);
  // The lowered SQL omits the external declarations and never targets auth or auth.users...
  for (const sql of [up1, down1, up2, down2]) {
    assert.ok(!sql.includes("DECLARE EXTERNAL"), sql);
    assert.doesNotMatch(sql, /(CREATE|ALTER|DROP|RENAME)\s+(DATABASE|TABLE|VIEW)\s+auth[.\s;,]/);
    assert.ok(!sql.includes("externals"), sql);
  }
  // ...but retains the managed foreign key, qualified to auth.users, and migration 2 drops and
  // re-adds exactly that key.
  assert.ok(
    up1.includes("CONSTRAINT child_user_fk FOREIGN KEY (user_id) REFERENCES auth.users (id)"),
    up1,
  );
  assert.ok(up2.includes("ALTER TABLE app.child DROP FOREIGN KEY child_user_fk;"), up2);
  assert.ok(
    down2.includes(
      "ALTER TABLE app.child ADD CONSTRAINT child_user_fk FOREIGN KEY (user_id) REFERENCES auth.users (id);",
    ),
    down2,
  );
});

test("the real lock holds the canonical declarations and every digest covers them", (t) => {
  const f = project(t);
  f.generate(v1);
  f.generate(v2);
  const lock = f.lock();

  // No reliance fields anywhere persistent: the lock carries only its own keys...
  assert.deepEqual(Object.keys(lock).sort(), [
    "database",
    "dialect",
    "formatVersion",
    "lastMigrationId",
    "lastMigrationSha256",
  ]);
  assert.equal(lock.dialect, "mysql");
  assert.equal(lock.formatVersion, 3);
  assert.equal(lock.lastMigrationId, 2);
  // ...and the migration files carry only the chain header line, no reliance field.
  for (const id of [1, 2]) {
    assert.match(
      f.up(id).split("\n")[0]!,
      /^-- uncutsql-chain v1 (root|[a-f0-9]{64}) [a-f0-9]{64}$/,
    );
    assert.ok(!f.up(id).includes("externals"), f.up(id));
    assert.ok(!f.down(id).includes("externals"), f.down(id));
  }

  // The lock's declarations are the real dialect's canonical model of the schema.
  assert.deepEqual(lock.database.externals, modelOf(v2).externals);
  const users = lock.database.externals!.tables!;
  assert.equal(users.length, 1);
  assert.deepEqual(users[0]!.identity, { name: "users", schema: "auth" });
  // Both managed databases and tables are locked; the separate connection database is neither
  // created nor listed.
  assert.deepEqual(
    (lock.database.namespaces ?? []).map((namespace) => namespace.identity.name),
    ["app", "audit"],
  );
  assert.deepEqual(
    lock.database.tables.map((table) => table.identity),
    [
      { name: "child", schema: "app" },
      { name: "event", schema: "audit" },
    ],
  );

  // Every digest covers the declarations. The tip header digest is the lock database's digest,
  // which changes when the declarations are removed...
  const tipHeader = f.up(2).split("\n")[0]!.split(" ");
  assert.equal(tipHeader[4], schemaDigest(lock.database));
  const { externals: _declarations, ...withoutDeclarations } = lock.database;
  assert.notEqual(schemaDigest(withoutDeclarations), schemaDigest(lock.database));
  assert.equal(schemaDigest(modelOf(v2)), schemaDigest(lock.database));
  // ...the first migration's header digest is its own schema model's digest...
  assert.equal(f.up(1).split("\n")[0]!.split(" ")[4], schemaDigest(modelOf(v1)));
  // ...and the chain links by pair hash up to the lock's tip hash.
  assert.equal(tipHeader[3], hashMigrationPair(f.up(1), f.down(1)));
  assert.equal(lock.lastMigrationSha256, hashMigrationPair(f.up(2), f.down(2)));
});

test("the canonical form omits the declarations but retains the managed foreign key", (t) => {
  const f = project(t);
  f.generate(v1);
  f.generate(v2);
  // The lock keeps the declarations (proof above); the canonical form of the same schema omits
  // them but retains the managed table and its qualified foreign key to auth.users.
  const canonical = run(mysql.canonicalDatabaseSchema(modelOf(v1), defaults));
  assert.equal(canonical.externals, undefined);
  assert.deepEqual(
    (canonical.namespaces ?? []).map((namespace) => namespace.identity.name),
    ["app", "audit"],
  );
  const child = canonical.tables.find((table) => table.name === "child");
  assert.ok(child, "the managed table is retained");
  const foreignKey = child.constraints.find((item) => item.kind === "ForeignKey");
  assert.ok(foreignKey, "the managed foreign key is retained");
  assert.equal(foreignKey.properties["database"], "auth");
  assert.equal(foreignKey.properties["table"], "users");
  assert.deepEqual(foreignKey.properties["referencedColumns"], ["id"]);
  assert.ok(f.lock().database.externals!.tables!.length === 1);
});

test("apply derives each real migration's reliance from the generated chain", async (t) => {
  const f = project(t);
  f.generate(v1);
  f.generate(v2);

  const up = await f.record("up", f.at(0));
  assert.deepEqual(up.warnings, []);
  assert.deepEqual(
    up.sources.map((source) => source.id),
    [1, 2],
  );
  // Migration 1 derives the declared id column and the exact primary key, in the lock's canonical
  // shape; migration 2 drops the key and derives nothing.
  assert.deepEqual(up.sources[0]!.externals, {
    tables: [f.expectTable(["id"], { columns: ["id"], kind: "PrimaryKey" })],
  });
  assert.deepEqual(up.sources[1]!.externals, {});
  // The reliance field exists only at runtime: the files and lock headers carry none (proof above).
  assert.ok("externals" in up.sources[0]!);

  // Migration 2's down script re-adds the key and derives the external primary key.
  const down = await f.record("down", f.at(2));
  assert.deepEqual(down.warnings, []);
  const script = down.sources[0]!.down!;
  assert.ok("sql" in script);
  assert.deepEqual(script.externals, {
    tables: [f.expectTable(["id"], { columns: ["id"], kind: "PrimaryKey" })],
  });

  // The production gate stays: the unwrapped dialect derives nothing and falls back to all.
  const all = f.lock().database.externals;
  const gated = await f.record("up", f.at(0), mysqlDialect);
  assert.deepEqual(
    gated.sources.map((source) => source.externals),
    [all, all],
  );
  assert.equal(gated.warnings.length, 1);
  assert.match(
    gated.warnings[0]!,
    /Dialect mysql does not report the externals that migrations use/,
  );
});

test("verify replays the real generated chain against the lock once externals are seeded", async (t) => {
  const f = project(t);
  f.generate(v1);
  f.generate(v2);
  const schema = parse(v2);

  // The verify-gated path with the test-only wrapper: the real chain replays clean against the
  // real lock, declarations seeded from the schema model.
  const verified = await Effect.runPromise(verifyGenerated(f.directory, dialect, schema));
  assert.deepEqual(verified, { count: 2 });

  // The unwrapped production dialect hits the designed supportsExternals gate on this path; it
  // flips at final enablement, when the wrapper above is removed.
  const gated = await Effect.runPromise(
    Effect.result(verifyGenerated(f.directory, mysqlDialect, schema)),
  );
  assert.ok(Result.isFailure(gated));
  assert.match(gated.failure.message, /database auth, which no earlier CREATE DATABASE declares/);
});
