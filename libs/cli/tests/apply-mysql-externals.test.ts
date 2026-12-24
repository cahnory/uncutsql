import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect, Result } from "effect";

import type {
  DatabaseExternals,
  DatabaseSchema,
  DatabaseTable,
  Dialect,
  MigrationCheckpoint,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";

import { applyGenerated } from "../src/apply.ts";
import { compactGenerated } from "../src/compact.ts";
import { schemaDigest } from "../src/lock.ts";

// The CLI does not depend on @uncutsql/mysql, so the dialect is loaded from its source. The
// production dialect keeps `supportsExternals` unset until the enablement slice; only the
// test-local wrapper below opens the CLI derivation path, and it is removed at final enablement.
const mysqlUrl = new URL("../../mysql/src/index.ts", import.meta.url).href;
const { dialect: mysqlDialect } = (await import(mysqlUrl)) as {
  dialect: Dialect<unknown, unknown>;
};
const dialect: Dialect<unknown, unknown> = { ...mysqlDialect, supportsExternals: true };

const run = <A, E>(effect: Effect.Effect<A, E>): A => {
  const result = Effect.runSync(Effect.result(effect));
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? String(result.failure) : "");
  return result.success;
};

const parse = (sql: string): unknown => run(mysqlDialect.parse(sql));

/** The model of one document, seeded with `externals` when given. */
const modelOf = (sql: string, externals?: DatabaseExternals): DatabaseSchema =>
  run(mysqlDialect.toDatabaseSchema(parse(sql), "after", externals ? { externals } : undefined));

/** The model after replaying `ups` as one combined document, seeded with `externals`. */
const replayModel = (ups: readonly string[], externals: DatabaseExternals): DatabaseSchema => {
  const parts = ups.map(parse);
  const combined = parts.length > 1 ? mysqlDialect.combineSchemas!(parts) : parts[0]!;
  return run(mysqlDialect.toDatabaseSchema(combined, "after", { externals }));
};

const declaration =
  "DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY, email VARCHAR(10), UNIQUE (email));\n";

interface Migration {
  readonly down: string;
  readonly up: string;
}

/**
 * A migrations directory and lock built by hand: `generate` cannot write a MySQL schema with
 * external declarations yet (the lowering refuses them), so the fixture writes the chain itself.
 * The real dialect computes the canonical externals, every prefix model (the header digests) and
 * the tip model (the lock database), so the fixture SQL must replay cleanly against its own seed.
 * The lock keeps the declared seed shape as its externals: a migration may re-declare a table
 * with a case-variant spelling, which is how one document comes to report one column key under
 * two spellings.
 */
const project = (t: TestContext, externalsSql: string, migrations: readonly Migration[]) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-apply-mysql-externals-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const directory = join(cwd, "migrations");
  mkdirSync(directory);
  const upPath = (id: number) => join(directory, `00000${id}.up.sql`);
  const downPath = (id: number) => join(directory, `00000${id}.down.sql`);
  const lockPath = join(directory, "uncutsql.lock.json");

  const externals = modelOf(externalsSql).externals;
  assert.ok(externals);
  const ups = migrations.map((migration) => migration.up);
  const models = ups.map((_, index) => replayModel(ups.slice(0, index + 1), externals));
  const database: DatabaseSchema = { ...models[models.length - 1]!, externals };
  const digests = models.map((model, index) =>
    index === models.length - 1 ? schemaDigest(database) : schemaDigest(model),
  );

  const hashes: string[] = [];
  const writeLock = (lastMigrationSha256: string) =>
    writeFileSync(
      lockPath,
      JSON.stringify({
        database,
        dialect: "mysql",
        formatVersion: 3,
        lastMigrationId: migrations.length,
        lastMigrationSha256,
      }),
    );
  let parent = "root";
  migrations.forEach((migration, index) => {
    const up = `-- uncutsql-chain v1 ${parent} ${digests[index]!}\n${migration.up}`;
    writeFileSync(upPath(index + 1), up);
    writeFileSync(downPath(index + 1), migration.down);
    parent = hashMigrationPair(up, migration.down);
    hashes[index] = parent;
  });
  writeLock(parent);

  const lock = () =>
    JSON.parse(readFileSync(lockPath, "utf8")) as {
      baseline?: { checkpoint: string; id: number; sha256: string };
      database: DatabaseSchema;
    };
  /** The lock's canonical shape of one external table. */
  const lockTable = (name: string): DatabaseTable => {
    const table = lock().database.externals?.tables?.find((item) => item.name === name);
    assert.ok(table, `no external table ${name} in the lock`);
    return table;
  };
  /**
   * The canonical subset of a lock table a use reports: the used columns in lock order and the
   * exactly matching ordered key.
   */
  const expectTable = (
    name: string,
    columnKeys: readonly string[],
    key: { readonly columns: readonly string[]; readonly kind: string },
  ): DatabaseTable => {
    const table = lockTable(name);
    const constraint = table.constraints.find(
      (item) =>
        item.kind === key.kind &&
        JSON.stringify(item.properties["columns"]) === JSON.stringify(key.columns),
    );
    assert.ok(constraint, `no ${key.kind} (${key.columns.join(", ")}) on ${name}`);
    return {
      ...table,
      columns: table.columns.filter((column) => columnKeys.includes(column.key)),
      constraints: [constraint],
    };
  };

  /**
   * Appends a statement to a migration's up file and recomputes every hash so the chain holds.
   * The edited file keeps its header digest, so it must not be the tip: only the tip's digest is
   * checked against the lock.
   */
  const append = (id: number, statement: string) => {
    assert.ok(id < migrations.length, "appending to the tip would stale its header digest");
    parent = "root";
    migrations.forEach((_, index) => {
      const current = index + 1;
      let up = readFileSync(upPath(current), "utf8");
      if (current === id) {
        up = `${up.trimEnd()}\n${statement}\n`;
      }
      up = up.replace(/^(-- uncutsql-chain v1 )\S+/, `$1${parent}`);
      writeFileSync(upPath(current), up);
      parent = hashMigrationPair(up, readFileSync(downPath(current), "utf8"));
      hashes[index] = parent;
    });
    writeLock(parent);
  };

  const at = (id: number): MigrationCheckpoint => ({ id, sha256: id ? hashes[id - 1]! : null });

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

  return { append, at, directory, expectTable, lock, lockTable, record };
};

/** The main chain: a plain table, two foreign keys (one case-variant reference), a key drop. */
const chain: readonly Migration[] = [
  { down: "DROP TABLE a;\n", up: "CREATE TABLE a (id INT PRIMARY KEY);\n" },
  {
    down: "DROP TABLE c;\n",
    up: "CREATE TABLE c (x INT, CONSTRAINT c_x_fk FOREIGN KEY (x) REFERENCES auth.users (id));\n",
  },
  {
    down: "DROP TABLE d;\n",
    up: "CREATE TABLE d (y VARCHAR(10), CONSTRAINT d_y_fk FOREIGN KEY (y) REFERENCES auth.users (EMAIL));\n",
  },
  {
    down: "ALTER TABLE c ADD CONSTRAINT c_x_fk FOREIGN KEY (x) REFERENCES auth.users (id);\n",
    up: "ALTER TABLE c DROP FOREIGN KEY c_x_fk;\n",
  },
];

test("the production mysql dialect keeps supportsExternals unset", () => {
  assert.equal(mysqlDialect.supportsExternals, undefined);
  assert.equal(dialect.supportsExternals, true);
});

test("up and down derive what each migration relies on, per combined document", async (t) => {
  const f = project(t, declaration, chain);

  const up = await f.record("up", f.at(0));
  assert.deepEqual(up.warnings, []);
  assert.deepEqual(
    up.sources.map((source) => source.id),
    [1, 2, 3, 4],
  );
  // Migration 1 references nothing.
  assert.deepEqual(up.sources[0]!.externals, {});
  // Migration 2 uses the primary key column and key, in the lock's canonical shape.
  assert.deepEqual(up.sources[1]!.externals, {
    tables: [f.expectTable("users", ["id"], { columns: ["id"], kind: "PrimaryKey" })],
  });
  // Migration 3 references the unique key with a case-variant spelling (EMAIL): the reference
  // folds to the declared key and reports the declared column spelling, not the reference's.
  assert.deepEqual(up.sources[2]!.externals, {
    tables: [f.expectTable("users", ["email"], { columns: ["email"], kind: "Unique" })],
  });
  // Migration 4 drops the key and uses nothing: combined document indexes keep each migration's
  // own uses, so it does not inherit the earlier documents' uses.
  assert.deepEqual(up.sources[3]!.externals, {});

  // A middle checkpoint derives the pending migrations from the same combined replay.
  const rest = await f.record("up", f.at(2));
  assert.deepEqual(
    rest.sources.map((source) => source.id),
    [3, 4],
  );
  assert.deepEqual(rest.sources[0]!.externals, {
    tables: [f.expectTable("users", ["email"], { columns: ["email"], kind: "Unique" })],
  });
  assert.deepEqual(rest.sources[1]!.externals, {});

  // The down script of migration 4 re-adds the foreign key and uses the primary key.
  const down = await f.record("down", f.at(4));
  assert.deepEqual(down.warnings, []);
  const script = down.sources[0]!.down!;
  assert.ok("sql" in script);
  assert.deepEqual(script.externals, {
    tables: [f.expectTable("users", ["id"], { columns: ["id"], kind: "PrimaryKey" })],
  });

  // A down script that references nothing relies on nothing, not on every external.
  const plain = await f.record("down", f.at(2));
  assert.deepEqual(plain.warnings, []);
  const plainScript = plain.sources[0]!.down!;
  assert.ok("sql" in plainScript);
  assert.deepEqual(plainScript.externals, {});

  // Nothing pending: no derivation, no warning.
  const none = await f.record("up", f.at(4));
  assert.deepEqual(none, { sources: [], warnings: [] });
});

test("the production dialect stays gated: every migration relies on every external", async (t) => {
  const f = project(t, declaration, chain);
  const all = f.lock().database.externals;
  const gated = await f.record("up", f.at(0), mysqlDialect);
  assert.deepEqual(
    gated.sources.map((source) => source.externals),
    [all, all, all, all],
  );
  assert.equal(gated.warnings.length, 1);
  assert.match(
    gated.warnings[0]!,
    /Dialect mysql does not report the externals that migrations use/,
  );
  assert.match(gated.warnings[0]!, /Migration 1 and the later ones/);
});

test("a compacted baseline derives the union of its document's uses", async (t) => {
  const f = project(t, declaration, chain);
  // The rendered baseline replays the first three ups as one document, so its two foreign keys
  // union into one table entry: every used column and key, in first-seen order.
  const rendered = chain
    .slice(0, 3)
    .map((migration) => migration.up)
    .join("");
  await Effect.runPromise(
    compactGenerated(
      {
        compact: () => Effect.succeed(rendered),
        dialect: "mysql",
      } as unknown as MigrationExecutor,
      f.directory,
      3,
      () => Effect.succeed(true),
    ),
  );

  const up = await f.record("up", f.at(0));
  assert.deepEqual(up.warnings, []);
  assert.deepEqual(
    up.sources.map((source) => source.id),
    [3, 4],
  );
  // The union of the baseline document's two uses is exactly the lock's canonical table.
  assert.deepEqual(up.sources[0]!.externals, { tables: [f.lockTable("users")] });
  assert.deepEqual(up.sources[1]!.externals, {});

  // Applying from the baseline checkpoint derives only the later migration.
  const baseline = f.lock().baseline!;
  const later = await f.record("up", { id: baseline.id, sha256: baseline.checkpoint });
  assert.deepEqual(
    later.sources.map((source) => source.id),
    [4],
  );
  assert.deepEqual(later.sources[0]!.externals, {});
});

test("an unreplayable file falls back to every external, with a warning", async (t) => {
  const f = project(t, declaration, chain);
  f.append(3, "FROBNICATE;");
  const all = f.lock().database.externals;

  const up = await f.record("up", f.at(0));
  assert.deepEqual(up.sources[0]!.externals, {});
  assert.deepEqual(up.sources[1]!.externals, {
    tables: [f.expectTable("users", ["id"], { columns: ["id"], kind: "PrimaryKey" })],
  });
  assert.deepEqual(up.sources[2]!.externals, all);
  assert.deepEqual(up.sources[3]!.externals, all);
  assert.equal(up.warnings.length, 1);
  assert.match(up.warnings[0]!, /000003\.up\.sql:\d+: /);
  assert.match(up.warnings[0]!, /Migration 3 and the later ones/);

  const down = await f.record("down", f.at(4));
  const script = down.sources[0]!.down!;
  assert.ok("sql" in script);
  assert.deepEqual(script.externals, all);
  assert.equal(down.warnings.length, 1);
  assert.match(down.warnings[0]!, /000003\.up\.sql:\d+: /);
  assert.match(down.warnings[0]!, /down script of migration 4/);
});

test("the column union folds one key reported under two spellings, first seen wins", async (t) => {
  // The lock seeds auth.users with the lowercase spelling; the migration re-declares the table
  // with a case-variant column spelling mid-document. The use before the re-declaration reports
  // the seed's shape, the use after it the authored shape: one key, two spellings, one document.
  const f = project(t, declaration, [
    { down: "DROP TABLE a;\n", up: "CREATE TABLE a (id INT PRIMARY KEY);\n" },
    {
      down: "DROP TABLE d;\nDROP TABLE c;\n",
      up: [
        "CREATE TABLE c (x VARCHAR(10), CONSTRAINT c_x_fk FOREIGN KEY (x) REFERENCES auth.users (email));",
        "DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY, Email VARCHAR(20), UNIQUE (Email));",
        "CREATE TABLE d (y VARCHAR(20), CONSTRAINT d_y_fk FOREIGN KEY (y) REFERENCES auth.users (Email));",
        "",
      ].join("\n"),
    },
  ]);

  const up = await f.record("up", f.at(0));
  assert.deepEqual(up.warnings, []);
  // One column, the first seen (the seed's spelling and shape), and the one matching key: the
  // union identifies columns by their normalized key, not by their spelling.
  assert.deepEqual(up.sources[1]!.externals, {
    tables: [
      {
        columns: [
          {
            constraints: [],
            dataType: { length: 10, name: "varchar" },
            key: "email",
            name: "email",
          },
        ],
        constraints: [{ kind: "Unique", properties: { columns: ["email"] } }],
        identity: { name: "users", schema: "auth" },
        name: "users",
        options: {},
      },
    ],
  });
});

test("the constraint union keeps ordered keys exactly: (a, b) and (b, a) both survive", async (t) => {
  const pair = "DECLARE EXTERNAL TABLE app.pair (a INT, b INT, UNIQUE (a, b), UNIQUE (b, a));\n";
  const f = project(t, pair, [
    { down: "DROP TABLE a;\n", up: "CREATE TABLE a (id INT PRIMARY KEY);\n" },
    {
      down: "DROP TABLE q;\nDROP TABLE p;\n",
      up: [
        "CREATE TABLE p (x INT, y INT, CONSTRAINT p_fk FOREIGN KEY (x, y) REFERENCES app.pair (a, b));",
        "CREATE TABLE q (u INT, v INT, CONSTRAINT q_fk FOREIGN KEY (u, v) REFERENCES app.pair (b, a));",
        "",
      ].join("\n"),
    },
  ]);

  const up = await f.record("up", f.at(0));
  assert.deepEqual(up.warnings, []);
  // Both ordered keys survive in first-seen order, with their column order exactly as declared:
  // nothing sorts the key columns or deduplicates the constraints into a set.
  assert.deepEqual(up.sources[1]!.externals, {
    tables: [
      {
        columns: [
          { constraints: [], dataType: { name: "int" }, key: "a", name: "a" },
          { constraints: [], dataType: { name: "int" }, key: "b", name: "b" },
        ],
        constraints: [
          { kind: "Unique", properties: { columns: ["a", "b"] } },
          { kind: "Unique", properties: { columns: ["b", "a"] } },
        ],
        identity: { name: "pair", schema: "app" },
        name: "pair",
        options: {},
      },
    ],
  });
});
