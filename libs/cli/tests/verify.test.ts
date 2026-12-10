import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import type { DatabaseSchema, MigrationExecutor } from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";

import { applyGenerated } from "../src/apply.ts";
import { compactGenerated } from "../src/compact.ts";
import { schemaDigest } from "../src/lock.ts";

// The CLI does not depend on the dialects, so they are loaded from their source.
const dialects = {
  postgresql: new URL("../../postgresql/src/index.ts", import.meta.url).href,
  sqlite: new URL("../../sqlite/src/index.ts", import.meta.url).href,
};

interface Lock {
  database: DatabaseSchema;
  lastMigrationSha256: string;
}

/** A project whose chain is generated from `schemas`, one migration each. */
const project = (dialect: keyof typeof dialects, ...schemas: string[]) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-verify-"));
  const path = (name: string) => join(cwd, name);
  const configure = (config: object) =>
    writeFileSync(path("uncutsql.config.json"), JSON.stringify(config));
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../src/index.ts", import.meta.url)), ...args],
      { cwd, encoding: "utf8" },
    );
  configure({ dialect: dialects[dialect], schema: "schema.sql" });
  const writeSchema = (sql: string) => writeFileSync(path("schema.sql"), sql);
  for (const sql of schemas) {
    writeSchema(sql);
    const result = run("generate", "--confirm-externals");
    assert.equal(result.status, 0, result.stderr);
  }
  const migration = (id: number, half = "up") => path(`migrations/00000${id}.${half}.sql`);
  const lockPath = path("migrations/uncutsql.lock.json");
  /** Edits migrations or the lock's schema, then recomputes every hash so the chain holds. */
  const rewrite = (edits: Record<number, (sql: string) => string>, database?: DatabaseSchema) => {
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as Lock;
    lock.database = database ?? lock.database;
    let parent = "root";
    for (let id = 1; id <= schemas.length; id++) {
      let sql = readFileSync(migration(id), "utf8");
      sql = (edits[id]?.(sql) ?? sql).replace(
        /^(-- uncutsql-chain v1 )\S+ (\S+)/,
        (_line, start: string, digest: string) =>
          `${start}${parent} ${id === schemas.length ? schemaDigest(lock.database) : digest}`,
      );
      writeFileSync(migration(id), sql);
      parent = hashMigrationPair(sql, readFileSync(migration(id, "down")));
    }
    writeFileSync(lockPath, JSON.stringify({ ...lock, lastMigrationSha256: parent }));
  };
  return {
    close: () => rmSync(cwd, { force: true, recursive: true }),
    configure,
    lock: () => JSON.parse(readFileSync(lockPath, "utf8")) as Lock,
    migration,
    path,
    rewrite,
    run,
    writeSchema,
  };
};

const append = (statement: string) => (sql: string) => `${sql.trimEnd()}\n${statement}\n`;
/** Keeps the chain header only. */
const replaceBody = (body: string) => (sql: string) =>
  `${sql.slice(0, sql.indexOf("\n"))}\n${body}\n`;
const lineOf = (sql: string, statement: string) => sql.split("\n").indexOf(statement) + 1;

for (const dialect of ["sqlite", "postgresql"] as const) {
  const chain = () =>
    project(
      dialect,
      "CREATE TABLE a (id integer);",
      "CREATE TABLE a (id integer); CREATE TABLE b (id integer);",
      "CREATE TABLE a (id integer, name text); CREATE TABLE b (id integer);",
    );

  test(`${dialect}: commands validate both files and detect interrupted generation`, async (t) => {
    const f = project(dialect, "CREATE TABLE a (id integer);");
    t.after(f.close);
    const directory = f.path("migrations");
    const executor: MigrationExecutor = {
      apply: () => Effect.die("Invalid migration reached the executor"),
      checkpoint: () => Effect.succeed({ id: 0, sha256: null }),
      dialect,
      rollback: () => Effect.die("Invalid migration reached the executor"),
    };
    const apply = (direction: "up" | "down") =>
      Effect.runPromise(applyGenerated(executor, "target", directory, direction));

    for (const name of ["000002-draft.up.sql", "000002-draft.down.sql", "notes.sql"]) {
      writeFileSync(join(directory, name), "draft");
    }
    assert.equal(f.run("verify").status, 0);
    const down = f.migration(1, "down");
    const original = readFileSync(down);
    writeFileSync(down, "-- edited\n" + original);
    assert.match(f.run("verify").stderr, /migration hash/);
    await assert.rejects(apply("up"), /migration hash/);

    rmSync(down);
    await assert.rejects(apply("down"), /Missing migration half: .*000001\.down\.sql/);
    writeFileSync(down, original);
    writeFileSync(f.migration(2), "uncommitted");
    await assert.rejects(apply("down"), /Orphan migration half: .*000002\.up\.sql/);

    mkdirSync(join(directory, ".uncutsql-publication"));
    for (const half of ["up", "down"]) {
      writeFileSync(f.migration(2, half), "uncommitted");
      assert.match(
        f.run("generate").stderr,
        /Interrupted migration publication.*\.uncutsql-publication/,
      );
    }
  });

  test(`${dialect}: verify replays a valid chain`, () => {
    const f = chain();
    try {
      const result = f.run("verify");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.equal(result.stdout, "Verified 3 migration(s).\n");
    } finally {
      f.close();
    }
  });

  test(`${dialect}: verify refuses an edited non-tip migration`, () => {
    const f = chain();
    try {
      const original = readFileSync(f.migration(2), "utf8");
      writeFileSync(f.migration(2), append("CREATE TABLE c (id integer);")(original));
      const edited = f.run("verify");
      assert.equal(edited.status, 1);
      assert.match(edited.stderr, /000003\.up\.sql: parent hash/);

      // With the hashes recomputed, only the replay can see the edit.
      f.rewrite({});
      const structural = f.run("verify");
      assert.equal(structural.status, 1);
      assert.match(structural.stderr, /Replayed migrations differ from the lock's schema: /);
      assert.match(structural.stderr, /TableAdded .*"c"|TableRemoved .*"c"/);

      f.rewrite({ 2: replaceBody("CREATE TABLE b (id integer);\nDROP TABLE missing;") });
      const precondition = f.run("verify");
      assert.equal(precondition.status, 1);
      assert.match(precondition.stderr, /000002\.up\.sql: statement 2: .*missing/);
      assert.equal(precondition.stdout, "");
    } finally {
      f.close();
    }
  });

  test(`${dialect}: verify refuses a lock snapshot that differs from the chain`, () => {
    const f = chain();
    try {
      const { database } = f.lock();
      f.rewrite({}, { ...database, tables: database.tables.filter((table) => table.name !== "b") });
      const result = f.run("verify");
      assert.equal(result.status, 1);
      assert.match(
        result.stderr,
        /Replayed migrations differ from the lock's schema: TableAdded .*"b"/,
      );
    } finally {
      f.close();
    }
  });

  test(`${dialect}: verify warns on a statement not supported yet`, () => {
    const f = chain();
    try {
      const statement = "FROBNICATE;";
      f.rewrite({ 2: append(statement), 3: append("DROP TABLE missing;") });
      const result = f.run("verify");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "Verified 3 migration(s).\n");
      const line = lineOf(readFileSync(f.migration(2), "utf8"), statement);
      assert.match(
        result.stderr,
        new RegExp(`Warning: migrations/000002\\.up\\.sql:${line}: .*not supported yet`),
      );
      assert.match(result.stderr, /checked up to migrations\/000001\.up\.sql only/);

      // Preconditions are still checked before the file that does not parse.
      f.rewrite({ 1: replaceBody("CREATE TABLE a (id integer);\nDROP TABLE missing;") });
      const earlier = f.run("verify");
      assert.equal(earlier.status, 1);
      assert.match(earlier.stderr, /000001\.up\.sql: statement 2: /);

      f.rewrite({ 1: append(statement) });
      assert.match(f.run("verify").stderr, /No migration structure is checked/);
    } finally {
      f.close();
    }
  });
}

test("sqlite: verify warns on a statement that is not modelled yet", () => {
  const a = "CREATE TABLE a (id integer);";
  const f = project(
    "sqlite",
    a,
    `${a} CREATE TABLE b (id integer);`,
    `${a} CREATE TABLE b (id integer); CREATE TABLE c (id integer);`,
  );
  try {
    const ctas = "CREATE TABLE x AS SELECT 1 AS a;";
    f.rewrite({ 2: append(ctas), 3: append("DROP TABLE missing;") });
    const result = f.run("verify");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "Verified 3 migration(s).\n");
    assert.match(
      result.stderr,
      /Warning: migrations\/000002\.up\.sql: statement \d+: .*not supported yet\nThe structure is checked up to that statement only; the later migrations and the lock's schema are not compared\./,
    );
    assert.doesNotMatch(result.stderr, /missing/);

    // A failure in an earlier file, then earlier in the same file.
    f.rewrite({ 1: append("DROP TABLE missing;") });
    const earlier = f.run("verify");
    assert.equal(earlier.status, 1);
    assert.match(earlier.stderr, /000001\.up\.sql: statement \d+: .*missing/);
    f.rewrite({ 1: replaceBody(`${a}\nDROP TABLE missing;\n${ctas}`) });
    const same = f.run("verify");
    assert.equal(same.status, 1);
    assert.match(same.stderr, /000001\.up\.sql: statement 2: .*missing/);
  } finally {
    f.close();
  }
});

test("sqlite: check and verify report UnmatchedTransaction at its statement", () => {
  const a = "CREATE TABLE a (id integer);";
  const f = project("sqlite", a, `${a} CREATE TABLE b (id integer);`);
  try {
    const statement = "ROLLBACK TO sp;";
    const message = "ROLLBACK TO sp: no savepoint sp is open";
    mkdirSync(f.path("schema"));
    writeFileSync(f.path("schema/a.uncut.sql"), a);
    writeFileSync(f.path("schema/b.uncut.sql"), statement);
    const checked = f.run("check", "schema");
    assert.equal(checked.status, 1);
    assert.match(checked.stderr, new RegExp(`schema/b\\.uncut\\.sql: statement 1: ${message}`));

    f.rewrite({ 2: replaceBody(statement) });
    const verified = f.run("verify");
    assert.equal(verified.status, 1, verified.stderr);
    assert.match(
      verified.stderr,
      new RegExp(`migrations/000002\\.up\\.sql: statement 1: ${message}`),
    );
  } finally {
    f.close();
  }
});

// SQLite has no statement of these outcomes yet, so a dialect reports them in its place.
for (const code of ["NotModelledYet", "OpaqueStatement"] as const) {
  test(`check and verify report ${code} at its statement`, () => {
    const a = "CREATE TABLE a (id integer);";
    const f = project("sqlite", a, `${a} CREATE TABLE b (id integer);`);
    try {
      const module = (specifier: string) => JSON.stringify(import.meta.resolve(specifier));
      writeFileSync(
        f.path("stub.mjs"),
        `import { Effect } from ${module("effect")};
        import { SchemaDiffError } from ${module("@uncutsql/core")};
        import { dialect } from ${JSON.stringify(dialects.sqlite)};
        const diagnostic = { code: "${code}", document: 1, message: "stub", side: "after", statement: 0 };
        export default {
          ...dialect,
          toDatabaseSchema: () => Effect.fail(new SchemaDiffError({ diagnostics: [diagnostic] })),
        };`,
      );
      f.configure({ dialect: "./stub.mjs" });
      mkdirSync(f.path("schema"));
      writeFileSync(f.path("schema/a.uncut.sql"), a);
      writeFileSync(f.path("schema/b.uncut.sql"), "CREATE TABLE b (id integer);");

      const checked = f.run("check", "schema");
      assert.equal(checked.status, 1);
      assert.match(checked.stderr, /schema\/b\.uncut\.sql: statement 1: stub/);

      const verified = f.run("verify");
      assert.equal(verified.status, code === "NotModelledYet" ? 0 : 1, verified.stderr);
      assert.match(verified.stderr, /migrations\/000002\.up\.sql: statement 1: stub/);
    } finally {
      f.close();
    }
  });
}

test("postgresql: verify seeds replay with the externals of the schema files", () => {
  const users = "DECLARE EXTERNAL TABLE auth.users (id uuid NOT NULL PRIMARY KEY);";
  const posts = "CREATE TABLE posts (author uuid REFERENCES auth.users (id));";
  const a = "CREATE TABLE a (id integer);";
  const f = project("postgresql", a, `${users}\n${a}\n${posts}`);
  try {
    const valid = f.run("verify");
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(valid.stderr, "");

    for (const schema of [
      posts.replace(" REFERENCES auth.users (id)", ""),
      `DECLARE EXTERNAL TABLE auth.users (key uuid NOT NULL PRIMARY KEY);\n`,
    ]) {
      f.writeSchema(schema);
      const result = f.run("verify");
      assert.equal(result.status, 1, schema);
      assert.match(result.stderr, /000002\.up\.sql: statement \d+: .*auth\.users/);
    }

    // Without the `schema` setting the seed is empty.
    f.writeSchema(users);
    f.configure({ dialect: dialects.postgresql });
    const unseeded = f.run("verify");
    assert.equal(unseeded.status, 1);
    assert.match(unseeded.stderr, /000002\.up\.sql: statement \d+: .*auth\.users/);
  } finally {
    f.close();
  }
});

/**
 * The SQLite driver checks scripts through `DatabaseSync.setAuthorizer`, which Node.js has since 24.10:
 * on the older versions the CLI supports, the tests that need the driver are skipped.
 */
const withSqliteDriver =
  typeof DatabaseSync.prototype.setAuthorizer === "function"
    ? {}
    : { skip: "the SQLite driver needs Node.js 24.10 or later" };

/** A SQLite chain of three migrations, ready for `compact` with the real driver. */
const compactable = (first: string) => {
  const b = "CREATE TABLE b (id integer);";
  const c = "CREATE TABLE c (id integer);";
  const f = project("sqlite", first, `${first}\n${b}`, `${first}\n${b}\n${c}`);
  f.configure({
    dialect: dialects.sqlite,
    driver: new URL("../../sqlite-driver/src/index.ts", import.meta.url).href,
    schema: "schema.sql",
  });
  return f;
};

test("sqlite: verify replays a chain from a compacted baseline", withSqliteDriver, () => {
  const f = compactable("CREATE TABLE a (id integer);");
  try {
    // Up to the middle of the chain, then up to its tip.
    for (const [id, count] of [
      [2, 2],
      [3, 1],
    ] as const) {
      const compacted = f.run("compact", String(id), "--yes");
      assert.equal(compacted.status, 0, compacted.stderr);
      const result = f.run("verify");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.equal(result.stdout, `Verified ${count} migration(s).\n`);
    }
  } finally {
    f.close();
  }
});

test("sqlite: verify warns on a baseline statement not supported yet", async () => {
  const a = "CREATE TABLE a (id integer);";
  const b = "CREATE TABLE b (id integer);";
  const c = "CREATE TABLE c (id integer);";
  const f = project("sqlite", a, `${a}\n${b}`, `${a}\n${b}\n${c}`);
  try {
    // A baseline from a driver that writes a statement the dialect does not parse (`RETURNING`).
    await Effect.runPromise(
      compactGenerated(
        {
          compact: () =>
            Effect.succeed(`${a}\n${b}\nINSERT INTO a (id) VALUES (1) RETURNING id;\n`),
          dialect: "sqlite",
        } as unknown as MigrationExecutor,
        f.path("migrations"),
        2,
        () => Effect.succeed(true),
      ),
    );
    const result = f.run("verify");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /migrations\/baseline-000002\.up\.sql:\d+: .*not supported yet/);
  } finally {
    f.close();
  }
});

test("postgresql: verify replays a compacted baseline and needs only the externals it uses", async () => {
  const session = "DECLARE EXTERNAL FUNCTION auth.session() RETURNS uuid;";
  const users = "DECLARE EXTERNAL TABLE auth.users (id uuid NOT NULL PRIMARY KEY);";
  const a = "CREATE TABLE a (id integer);";
  const logs = "CREATE TABLE logs (session uuid DEFAULT auth.session());";
  const posts = "CREATE TABLE posts (author uuid REFERENCES auth.users (id));";
  const b = "CREATE TABLE b (id integer);";
  const baselineSchema = `${users}\n${a}\n${posts}`;
  const schema = `${baselineSchema}\n${b}`;
  const f = project("postgresql", `${session}\n${a}`, baselineSchema, schema);
  // No server here: the driver's rendering is the first migration of the schema at the baseline.
  const fresh = project("postgresql", baselineSchema);
  try {
    // Written by hand, since `generate` asks for decisions before it drops a table.
    f.rewrite({ 1: append(logs), 2: append("DROP TABLE logs;") });
    // Before compaction, `auth.session` is still needed.
    f.writeSchema(schema);
    const needed = f.run("verify");
    assert.equal(needed.status, 1);
    assert.match(needed.stderr, /000001\.up\.sql: statement \d+: .*auth\.session/);

    const rendered = readFileSync(fresh.migration(1), "utf8");
    await Effect.runPromise(
      compactGenerated(
        {
          compact: () => Effect.succeed(rendered.slice(rendered.indexOf("\n") + 1)),
          dialect: "postgresql",
        } as unknown as MigrationExecutor,
        f.path("migrations"),
        2,
        () => Effect.succeed(true),
      ),
    );

    const valid = f.run("verify");
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(valid.stderr, "");
    assert.equal(valid.stdout, "Verified 2 migration(s).\n");

    f.writeSchema(`${a}\n${b}`);
    const removed = f.run("verify");
    assert.equal(removed.status, 1);
    assert.match(removed.stderr, /baseline-000002\.up\.sql: statement \d+: .*auth\.users/);
  } finally {
    f.close();
    fresh.close();
  }
});

for (const dialect of ["sqlite", "postgresql"] as const) {
  test(`${dialect}: verify refuses a draft unless --ignore-draft`, () => {
    const f = project(dialect, "CREATE TABLE a (id integer);");
    try {
      f.writeSchema("CREATE TABLE a (id integer);\nCREATE TABLE b (id integer);");
      const drafted = f.run("generate", "--draft");
      assert.equal(drafted.status, 0, drafted.stderr);
      const refused = f.run("verify");
      assert.equal(refused.status, 1);
      assert.match(
        refused.stderr,
        /A draft exists: .*draft\.up\.sql\. Finalize or discard it, or pass --ignore-draft to skip it\./,
      );
      const skipped = f.run("verify", "--ignore-draft");
      assert.equal(skipped.status, 0, skipped.stderr);
      assert.equal(skipped.stdout, "Verified 1 migration(s).\n");
      // A decisions file gates nothing.
      assert.equal(f.run("discard").status, 0);
      writeFileSync(f.path("migrations/draft.decisions.json"), "{}");
      const decisions = f.run("verify");
      assert.equal(decisions.status, 0, decisions.stderr);
    } finally {
      f.close();
    }
  });
}

test("verify needs a dialect", () => {
  const f = project("sqlite", "CREATE TABLE a (id integer);");
  try {
    f.configure({});
    const result = f.run("verify");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Select a dialect with --dialect or configuration/);
  } finally {
    f.close();
  }
});
