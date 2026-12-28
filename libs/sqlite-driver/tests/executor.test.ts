import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect, Result } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import {
  dialect,
  encodeMigration,
  lowerMigration,
  schema,
  toDatabaseSchema,
} from "@uncutsql/sqlite";

import { compactSqlite } from "../src/compact.ts";
import {
  applyMigrations,
  executor,
  rollbackMigration,
  SqliteExecutionError,
} from "../src/index.ts";

const hash = (sql: string) => createHash("sha256").update(sql).digest("hex");
const source = (id: number, sql: string): MigrationSource =>
  migrationSource({ down: { reason: "Fixture has no rollback SQL." }, id, up: sql });
const model = (sql: string) => Effect.runSync(Effect.flatMap(schema.decode(sql), toDatabaseSchema));
const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: "applied" | "desired") =>
  Effect.gen(function* () {
    const diff = yield* diffDatabases(expected, actual);
    if (diff.changes.length) {
      return yield* Effect.fail(new Error(`Schema mismatch: ${stage}`));
    }
  });
const generate = (schemas: readonly string[]) => {
  let previous: DatabaseSchema = { tables: [] };
  const migrations = schemas.map((sql, index) => {
    const next = model(sql);
    const diff = Effect.runSync(diffDatabases(previous, next));
    const plan = Effect.runSync(lowerMigration(planDatabaseMigration(diff), previous, next));
    const rendered = Effect.runSync(encodeMigration(plan));
    previous = next;
    return source(index + 1, rendered);
  });
  return { desired: previous, migrations };
};
const fixture = () => {
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-executor-"));
  return {
    close: () => rmSync(directory, { recursive: true }),
    path: join(directory, "app.sqlite"),
  };
};
const read = (path: string, sql: string) => {
  const database = new DatabaseSync(path);
  try {
    return database
      .prepare(sql)
      .all()
      .map((row) => ({ ...row }));
  } finally {
    database.close();
  }
};
const exec = (path: string, sql: string) => {
  const database = new DatabaseSync(path);
  try {
    database.exec(sql);
  } finally {
    database.close();
  }
};

test("executor applies and rolls back a migration file carrying the CLI header lines", async () => {
  const up = "BEGIN;\nCREATE TABLE t (id INTEGER PRIMARY KEY);\nCOMMIT;";
  const down = "BEGIN;\nDROP TABLE t;\nCOMMIT;";
  const file = [
    `-- uncutsql-chain v1 root ${hash("root")}`,
    '-- uncutsql-decisions: {"decisions":[]}',
    up,
  ].join("\n");
  const migration = migrationSource({ down, id: 1, up: file });
  const empty = { tables: [] };
  const target = fixture();
  try {
    await Effect.runPromise(
      applyMigrations(
        target.path,
        [migration],
        model("CREATE TABLE t (id INTEGER PRIMARY KEY)"),
        verify,
      ),
    );
    assert.deepEqual(
      read(target.path, "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 't'"),
      [{ name: "t" }],
    );
    await Effect.runPromise(rollbackMigration(target.path, [migration], empty, verify));
    assert.deepEqual(
      read(target.path, "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 't'"),
      [],
    );
  } finally {
    target.close();
  }
});

test("executor adds a column to a STRICT table but refuses an authored quick_check", async () => {
  const target = fixture();
  const schemas = [
    "CREATE TABLE t (a INTEGER) STRICT",
    "CREATE TABLE t (a INTEGER, b INTEGER) STRICT",
  ];
  const { desired, migrations } = generate(schemas);
  try {
    await Effect.runPromise(
      applyMigrations(target.path, migrations.slice(0, 1), model(schemas[0]!), verify),
    );
    exec(target.path, "INSERT INTO t VALUES (1)");
    assert.match(migrations[1]!.sql, /ADD COLUMN/);
    const authored = source(2, "BEGIN;\nPRAGMA quick_check;\nCOMMIT;");
    await assert.rejects(
      Effect.runPromise(
        applyMigrations(target.path, [migrations[0]!, authored], model(schemas[0]!), verify),
      ),
      /Unsupported PRAGMA/,
    );
    await Effect.runPromise(applyMigrations(target.path, migrations, desired, verify));
    assert.deepEqual(read(target.path, "SELECT * FROM t"), [{ a: 1, b: null }]);
  } finally {
    target.close();
  }
});

test("executor applies, records and resumes generated rebuilds without rerunning history", async () => {
  const target = fixture();
  const schemas = [
    "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)",
    "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT UNIQUE, email TEXT)",
  ];
  const generated = generate(schemas);
  try {
    assert.deepEqual(
      await Effect.runPromise(
        applyMigrations(target.path, generated.migrations.slice(0, 1), model(schemas[0]!), verify),
      ),
      { appliedIds: [1], lastAppliedId: 1 },
    );
    exec(target.path, "INSERT INTO t VALUES (7, 'Ada')");
    assert.deepEqual(
      await Effect.runPromise(
        applyMigrations(target.path, generated.migrations, generated.desired, verify),
      ),
      { appliedIds: [2], lastAppliedId: 2 },
    );
    assert.deepEqual(read(target.path, "SELECT * FROM t"), [{ email: null, id: 7, name: "Ada" }]);
    const history = read(
      target.path,
      "SELECT id, sha256, database_json, applied_at FROM __uncutsql_migrations ORDER BY id",
    );
    assert.equal(history[1]!.sha256, generated.migrations[1]!.sha256);
    assert.deepEqual(JSON.parse(String(history[1]!.database_json)), generated.desired);
    assert.deepEqual(
      await Effect.runPromise(
        applyMigrations(target.path, generated.migrations, generated.desired, verify),
      ),
      { appliedIds: [], lastAppliedId: 2 },
    );
    assert.deepEqual(
      read(
        target.path,
        "SELECT id, sha256, database_json, applied_at FROM __uncutsql_migrations ORDER BY id",
      ),
      history,
    );
  } finally {
    target.close();
  }
});

test("executor inspects standalone indexes and rolls back failed index recreation", async () => {
  const target = fixture();
  const before = "CREATE TABLE t (name TEXT); CREATE INDEX i ON t(lower(name))";
  const after = "CREATE TABLE t (name TEXT NOT NULL); CREATE UNIQUE INDEX i ON t(lower(name))";
  const generated = generate([before, after]);
  try {
    await Effect.runPromise(
      applyMigrations(target.path, generated.migrations.slice(0, 1), model(before), verify),
    );
    exec(target.path, "INSERT INTO t VALUES ('Ada'), ('ADA')");
    const result = await Effect.runPromise(
      Effect.result(applyMigrations(target.path, generated.migrations, generated.desired, verify)),
    );
    assert.ok(Result.isFailure(result));
    assert.match(result.failure.message, /UNIQUE/);
    assert.equal(read(target.path, "SELECT count(*) AS n FROM t")[0]!.n, 2);
    assert.equal(
      read(target.path, "SELECT [unique] FROM pragma_index_list('t') WHERE name='i'")[0]!.unique,
      0,
    );
    assert.equal(read(target.path, "SELECT count(*) AS n FROM __uncutsql_migrations")[0]!.n, 1);
    exec(target.path, "DELETE FROM t WHERE name='ADA'");
    await Effect.runPromise(
      applyMigrations(target.path, generated.migrations, generated.desired, verify),
    );
    assert.equal(
      read(target.path, "SELECT [unique] FROM pragma_index_list('t') WHERE name='i'")[0]!.unique,
      1,
    );
    assert.deepEqual(
      await Effect.runPromise(
        applyMigrations(target.path, generated.migrations, generated.desired, verify),
      ),
      { appliedIds: [], lastAppliedId: 2 },
    );
    exec(target.path, "DROP INDEX i; CREATE INDEX i ON t(name)");
    const drift = await Effect.runPromise(
      Effect.result(applyMigrations(target.path, generated.migrations, generated.desired, verify)),
    );
    assert.ok(Result.isFailure(drift));
    assert.match(drift.failure.message, /Schema mismatch: applied/);
  } finally {
    target.close();
  }
});

test("native statement parsing handles Unicode, comments, strings and trigger-body semicolons", async () => {
  const target = fixture();
  const ddl = "CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT DEFAULT 'é;COMMIT; -- text')";
  const sql = `-- COMMIT is a comment\nBEGIN; ${ddl};
    CREATE TEMP TRIGGER tr AFTER INSERT ON main.t BEGIN UPDATE t SET value=value WHERE id=NEW.id; SELECT 1; END;
    INSERT INTO t (id) VALUES (1); DROP TRIGGER temp.tr; COMMIT; -- trailing text\n`;
  try {
    await Effect.runPromise(applyMigrations(target.path, [source(1, sql)], model(ddl), verify));
    assert.equal(read(target.path, "SELECT value FROM t")[0]!.value, "é;COMMIT; -- text");
  } finally {
    target.close();
  }
});

test("failed copies roll back schema and history and permit a retry after data repair", async () => {
  const target = fixture();
  const before = "CREATE TABLE t (a INTEGER)";
  const generated = generate([before, "CREATE TABLE t (a INTEGER UNIQUE ON CONFLICT IGNORE)"]);
  try {
    await Effect.runPromise(
      applyMigrations(target.path, generated.migrations.slice(0, 1), model(before), verify),
    );
    exec(target.path, "INSERT INTO t VALUES (1), (1)");
    const result = await Effect.runPromise(
      Effect.result(applyMigrations(target.path, generated.migrations, generated.desired, verify)),
    );
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof SqliteExecutionError);
    assert.match(result.failure.message, /UNIQUE/);
    assert.equal(read(target.path, "SELECT count(*) AS n FROM __uncutsql_migrations")[0]!.n, 1);
    assert.equal(read(target.path, "SELECT count(*) AS n FROM t")[0]!.n, 2);
    exec(target.path, "DELETE FROM t WHERE rowid=(SELECT max(rowid) FROM t)");
    await Effect.runPromise(
      applyMigrations(target.path, generated.migrations, generated.desired, verify),
    );
    assert.equal(read(target.path, "SELECT count(*) AS n FROM __uncutsql_migrations")[0]!.n, 2);
  } finally {
    target.close();
  }
});

test("applied checksum changes and live drift are rejected before pending SQL", async () => {
  const target = fixture();
  const before = "CREATE TABLE t (id)";
  const generated = generate([before, "CREATE TABLE t (id, email)"]);
  try {
    await Effect.runPromise(
      applyMigrations(target.path, generated.migrations.slice(0, 1), model(before), verify),
    );
    const changed = [
      source(1, `${generated.migrations[0]!.sql}\n-- edited`),
      generated.migrations[1]!,
    ];
    const checksum = await Effect.runPromise(
      Effect.result(applyMigrations(target.path, changed, generated.desired, verify)),
    );
    assert.ok(Result.isFailure(checksum));
    assert.match(checksum.failure.message, /matching prefix/);
    exec(target.path, "ALTER TABLE t ADD COLUMN rogue TEXT");
    const drift = await Effect.runPromise(
      Effect.result(applyMigrations(target.path, generated.migrations, generated.desired, verify)),
    );
    assert.ok(Result.isFailure(drift));
    assert.match(drift.failure.message, /Schema mismatch: applied/);
    assert.equal(read(target.path, "SELECT count(*) AS n FROM __uncutsql_migrations")[0]!.n, 1);
    assert.deepEqual(
      read(target.path, "PRAGMA table_info(t)").map((row) => row.name),
      ["id", "rogue"],
    );
  } finally {
    target.close();
  }
});

test("desired-model verification fails before commit and preserves earlier committed files", async () => {
  const target = fixture();
  const files = [
    source(1, "BEGIN; CREATE TABLE t (id); COMMIT;"),
    source(2, "BEGIN; ALTER TABLE t ADD COLUMN wrong TEXT; COMMIT;"),
  ];
  try {
    const result = await Effect.runPromise(
      Effect.result(
        applyMigrations(target.path, files, model("CREATE TABLE t (id, email)"), verify),
      ),
    );
    assert.ok(Result.isFailure(result));
    assert.match(result.failure.message, /Schema mismatch: desired/);
    assert.match(result.failure.message, /migrations 1 were committed/);
    assert.deepEqual(
      read(target.path, "PRAGMA table_info(t)").map((row) => row.name),
      ["id"],
    );
    assert.equal(read(target.path, "SELECT count(*) AS n FROM __uncutsql_migrations")[0]!.n, 1);
  } finally {
    target.close();
  }
});

for (const sql of [
  "CREATE TABLE t (id);",
  "BEGIN; CREATE TABLE t (id); COMMIT; CREATE TABLE outside (id);",
  "BEGIN; CREATE TABLE t (id); BEGIN; COMMIT;",
  "BEGIN;\vCREATE TABLE t (id); COMMIT;",
  "BEGIN; DROP TABLE __uncutsql_migrations; COMMIT;",
  "BEGIN; PRAGMA writable_schema=ON; CREATE TABLE t (id); COMMIT;",
  "BEGIN; CREATE TABLE t (id); ROLLBACK; COMMIT;",
  "SAVEPOINT sp; BEGIN; CREATE TABLE t (id); COMMIT;",
]) {
  test(`unsupported script envelope cannot commit: ${sql}`, async () => {
    const target = fixture();
    try {
      const result = await Effect.runPromise(
        Effect.result(
          applyMigrations(target.path, [source(1, sql)], model("CREATE TABLE t (id)"), verify),
        ),
      );
      assert.ok(Result.isFailure(result));
      assert.deepEqual(
        read(target.path, "SELECT name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'"),
        [],
      );
    } finally {
      target.close();
    }
  });
}

test("a parsed pragma that the authorizer does not allow is still refused", async () => {
  const target = fixture();
  try {
    await assert.rejects(
      Effect.runPromise(
        applyMigrations(
          target.path,
          [source(1, "BEGIN;\nPRAGMA user_version = 7;\nCOMMIT;")],
          model("CREATE TABLE t (id)"),
          verify,
        ),
      ),
      /Unsupported PRAGMA/,
    );
    assert.deepEqual(read(target.path, "PRAGMA user_version"), [{ user_version: 0 }]);
  } finally {
    target.close();
  }
});

test("ATTACH in a migration body is refused by name", async () => {
  const target = fixture();
  try {
    const result = await Effect.runPromise(
      Effect.result(
        applyMigrations(
          target.path,
          [source(1, "BEGIN; ATTACH ':memory:' AS aux; COMMIT;")],
          model("CREATE TABLE t (id)"),
          verify,
        ),
      ),
    );
    assert.ok(Result.isFailure(result));
    assert.match(
      result.failure.message,
      /statement 2: UncutSQL checks the migration but does not run attached databases: ATTACH ':memory:' AS aux$/,
    );
  } finally {
    target.close();
  }
});

test("untracked nonempty databases and non-main targets are not adopted", async () => {
  const target = fixture();
  try {
    exec(target.path, "CREATE TABLE owned (id); INSERT INTO owned VALUES (42)");
    const generated = generate(["CREATE TABLE t (id)"]);
    const result = await Effect.runPromise(
      Effect.result(applyMigrations(target.path, generated.migrations, generated.desired, verify)),
    );
    assert.ok(Result.isFailure(result));
    assert.match(result.failure.message, /nonempty database/);
    assert.deepEqual(read(target.path, "SELECT * FROM owned"), [{ id: 42 }]);
    const other = `${target.path}.other`;
    const unsupported = await Effect.runPromise(
      Effect.result(
        applyMigrations(other, generated.migrations, model("CREATE TEMP TABLE t (id)"), verify),
      ),
    );
    assert.ok(Result.isFailure(unsupported));
    assert.equal(existsSync(other), false);
  } finally {
    target.close();
  }
});

test("foreign-key failures cannot commit schema or an applied-history row", async () => {
  const target = fixture();
  const ddl = "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (p_id REFERENCES p(id))";
  try {
    const result = await Effect.runPromise(
      Effect.result(
        applyMigrations(
          target.path,
          [source(1, `BEGIN; ${ddl}; INSERT INTO c VALUES (99); COMMIT;`)],
          model(ddl),
          verify,
        ),
      ),
    );
    assert.ok(Result.isFailure(result));
    assert.match(result.failure.message, /foreign-key violations/);
    assert.deepEqual(
      read(target.path, "SELECT name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'"),
      [],
    );
  } finally {
    target.close();
  }
});

test("independent executor processes serialize history and do not apply files twice", async () => {
  const target = fixture();
  const generated = generate([
    "CREATE TABLE t (id INTEGER PRIMARY KEY)",
    "CREATE TABLE t (id INTEGER PRIMARY KEY, email TEXT)",
  ]);
  const program = `
    import {Effect} from "effect";
    import {diffDatabases} from "@uncutsql/core";
    import {applyMigrations} from ${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)};
    const input = JSON.parse(process.argv[1]);
    await Effect.runPromise(applyMigrations(input.path, input.migrations, input.desired,
      (actual, expected) => Effect.gen(function* () {
        const diff = yield* diffDatabases(expected, actual);
        if (diff.changes.length) return yield* Effect.fail(new Error("schema mismatch"));
      })));
  `;
  const execute = () =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", program, JSON.stringify({ path: target.path, ...generated })],
        { cwd: fileURLToPath(new URL("../", import.meta.url)) },
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr))));
    });
  try {
    await Promise.all([execute(), execute()]);
    assert.deepEqual(read(target.path, "SELECT id FROM __uncutsql_migrations ORDER BY id"), [
      { id: 1 },
      { id: 2 },
    ]);
    assert.deepEqual(
      read(target.path, "PRAGMA table_info(t)").map((row) => row.name),
      ["id", "email"],
    );
  } finally {
    target.close();
  }
});

test("executor leaves incompatible history tables untouched", async () => {
  const columns =
    "id INTEGER PRIMARY KEY, sha256 TEXT NOT NULL, dialect TEXT NOT NULL, format_version INTEGER NOT NULL, database_json TEXT NOT NULL, applied_at TEXT NOT NULL";
  for (const definition of [
    columns.replace(" PRIMARY KEY", ""),
    columns.replace(" NOT NULL", ""),
    columns + ", extra AS (id)",
    columns.replace("sha256 TEXT", "sha256 TEXT DEFAULT 'unknown'"),
  ]) {
    const target = fixture();
    try {
      exec(target.path, `CREATE TABLE __uncutsql_migrations (${definition})`);
      const { desired, migrations } = generate(["CREATE TABLE t (id)"]);
      await assert.rejects(
        Effect.runPromise(applyMigrations(target.path, migrations, desired, verify)),
        /Unrecognized applied-history table format/,
      );
      assert.deepEqual(read(target.path, "SELECT name FROM sqlite_schema"), [
        { name: "__uncutsql_migrations" },
      ]);
      assert.deepEqual(read(target.path, "SELECT * FROM __uncutsql_migrations"), []);
    } finally {
      target.close();
    }
  }
});

test("live view snapshots survive rebuilds and detect drift before the next migration", async () => {
  const target = fixture();
  const view = "; CREATE VIEW v AS SELECT n FROM t";
  const baseline = "CREATE TABLE t(n INT)" + view;
  const rebuilt = "CREATE TABLE t(n INT UNIQUE)" + view;
  const generated = generate([baseline, rebuilt]);
  try {
    await Effect.runPromise(
      applyMigrations(target.path, generated.migrations.slice(0, 1), model(baseline), verify),
    );
    exec(target.path, "INSERT INTO t VALUES (7)");
    await Effect.runPromise(
      applyMigrations(target.path, generated.migrations, generated.desired, verify),
    );
    assert.deepEqual(read(target.path, "SELECT * FROM v"), [{ n: 7 }]);
    exec(target.path, "DROP VIEW v; CREATE VIEW v AS SELECT 99 AS n");
    await assert.rejects(
      Effect.runPromise(
        applyMigrations(target.path, generated.migrations, generated.desired, verify),
      ),
      /Schema mismatch: applied/,
    );
  } finally {
    target.close();
  }
});

test("live schema inspection matches legacy quoted declarations to canonical names", async () => {
  const target = fixture();
  const legacy = `
    CREATE TABLE 'parent' ('it''s id' INTEGER PRIMARY KEY);
    CREATE TABLE 'child' ('key' REFERENCES 'parent' ('it''s id'));
    CREATE INDEX 'child keys' ON 'child' ("key");
    CREATE VIEW 'report' ('display name') AS SELECT 'key' FROM 'child';
  `;
  const desired = model(`
    CREATE TABLE "parent" ("it's id" INTEGER PRIMARY KEY);
    CREATE TABLE "child" ("key" REFERENCES "parent" ("it's id"));
    CREATE INDEX "child keys" ON "child" ("key");
    CREATE VIEW "report" ("display name") AS SELECT 'key' FROM "child";
  `);
  const migration = source(1, `BEGIN; ${legacy} COMMIT;`);
  try {
    await Effect.runPromise(applyMigrations(target.path, [migration], desired, verify));
    exec(target.path, "INSERT INTO parent VALUES (7); INSERT INTO child VALUES (7)");
    assert.deepEqual(read(target.path, "SELECT * FROM report"), [{ "display name": "key" }]);
    const resumed = await Effect.runPromise(
      applyMigrations(target.path, [migration], desired, verify),
    );
    assert.deepEqual(resumed.appliedIds, []);
  } finally {
    target.close();
  }
});

test("SQLite compaction validates the full prefix before replaying SQL", () => {
  const prefix = [
    source(1, "BEGIN; INSERT INTO missing_table VALUES (1); COMMIT;"),
    { ...source(2, "BEGIN; CREATE TABLE t(id INTEGER); COMMIT;"), sha256: "0".repeat(64) },
  ];

  assert.throws(() => Effect.runSync(compactSqlite(prefix, "__uncutsql_migrations")), {
    message: "Invalid migration IDs, SQL or checksums",
  });
});

/**
 * A SQLite history whose third migration seeds rows: the fixture of the compaction tests. Returns
 * the desired schema and the three migrations, the last one holding data statements.
 */
const seededHistory = () => {
  const { desired, migrations } = generate([
    "CREATE TABLE a (id integer PRIMARY KEY AUTOINCREMENT, label text);",
    "CREATE TABLE a (id integer PRIMARY KEY AUTOINCREMENT, label text); CREATE INDEX a_label ON a (label);",
  ]);
  const seeded = [
    ...migrations,
    source(
      3,
      "BEGIN; INSERT INTO a VALUES (7, 'kept'), (9, 'gone'); DELETE FROM a WHERE id=9; COMMIT;",
    ),
  ];
  return { desired, seeded };
};

test("a fresh database from the SQLite baseline equals one from the full history", async () => {
  const { desired, seeded } = seededHistory();
  const up = Effect.runSync(compactSqlite(seeded, "__uncutsql_migrations"));
  assert.doesNotMatch(up, /uncutsql-down unavailable/);
  const baseline = migrationSource({
    baselineCheckpoint: seeded[2]!.sha256,
    down: { reason: "Compacted baseline." },
    id: 3,
    up,
  });
  const full = fixture();
  const fresh = fixture();
  try {
    await Effect.runPromise(applyMigrations(full.path, seeded, desired, verify));
    await Effect.runPromise(applyMigrations(fresh.path, [baseline], desired, verify));
    for (const query of [
      "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE tbl_name <> '__uncutsql_migrations' ORDER BY type, name",
      "SELECT * FROM a ORDER BY id",
      "SELECT * FROM sqlite_sequence ORDER BY name",
    ]) {
      assert.deepEqual(read(fresh.path, query), read(full.path, query), query);
    }
    const tip = "SELECT id, sha256 FROM __uncutsql_migrations ORDER BY id DESC LIMIT 1";
    assert.deepEqual(read(fresh.path, tip), read(full.path, tip));
  } finally {
    full.close();
    fresh.close();
  }
});

test("SQLite baseline preserves seeded values, row IDs, triggers and the autoincrement sequence", () => {
  const prefix = [
    source(
      1,
      `BEGIN;
      CREATE TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT, bytes BLOB, n REAL);
      CREATE TABLE audit(msg);
      CREATE TRIGGER log_insert AFTER INSERT ON t BEGIN INSERT INTO audit VALUES(new.label); END;
      CREATE TABLE a(id INTEGER PRIMARY KEY,
        b INTEGER NOT NULL REFERENCES b DEFERRABLE INITIALLY DEFERRED);
      CREATE TABLE b(id INTEGER PRIMARY KEY,
        a INTEGER NOT NULL REFERENCES a DEFERRABLE INITIALLY DEFERRED);
      CREATE TABLE tree(id INTEGER PRIMARY KEY, parent INTEGER REFERENCES tree,
        doubled GENERATED ALWAYS AS (id * 2) STORED);
      COMMIT;`,
    ),
    source(
      2,
      `BEGIN;
      INSERT INTO a VALUES(1, 1);
      INSERT INTO b VALUES(1, 1);
      INSERT INTO tree(id, parent) VALUES(2, 1), (1, NULL);
      INSERT INTO t VALUES(42, CAST(X'610062' AS TEXT), X'00FF', 0.12345678901234567);
      INSERT INTO t(id) VALUES(71);
      DELETE FROM t WHERE id=71;
      INSERT INTO audit(rowid,msg) VALUES(9007199254740993, 9223372036854775807);
      COMMIT;`,
    ),
  ];
  const sql = Effect.runSync(compactSqlite(prefix, "__uncutsql_migrations"));
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(sql);
    assert.deepEqual(
      { ...db.prepare("SELECT id, hex(label) AS text, hex(bytes) AS bytes, n FROM t").get() },
      {
        bytes: "00FF",
        id: 42,
        n: Number("0.12345678901234567"),
        text: "610062",
      },
    );
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit").get()?.n, 3);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.deepEqual(
      db
        .prepare("SELECT a.b, b.a, sum(tree.doubled) AS doubled FROM a, b, tree")
        .all()
        .map((row) => ({ ...row })),
      [{ a: 1, b: 1, doubled: 6 }],
    );
    assert.equal(
      db.prepare("SELECT CAST(msg AS TEXT) AS msg FROM audit WHERE rowid=9007199254740993").get()
        ?.msg,
      "9223372036854775807",
    );
    db.exec("INSERT INTO t(label) VALUES('next')");
    assert.equal(db.prepare("SELECT max(id) AS id FROM t").get()?.id, 72);
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit WHERE msg='next'").get()?.n, 1);
  } finally {
    db.close();
  }
});

test("the authorizer lets the authored DML forms through the script path", async () => {
  const target = fixture();
  const ddl = "CREATE TABLE t (id INTEGER PRIMARY KEY, a, b); CREATE TABLE u (x PRIMARY KEY, y)";
  const sql = `BEGIN; ${ddl};
    INSERT INTO t VALUES (1, 'a', 'x'), (2, 'b', 'y'), (3, 'c', 'z');
    INSERT INTO t (id, a) VALUES (4, 'd');
    INSERT OR IGNORE INTO t (id, a) VALUES (1, 'dup');
    INSERT OR REPLACE INTO t (id, a, b) VALUES (2, 'B', 'Y');
    INSERT INTO t (id, a) VALUES (3, 'cc') ON CONFLICT (id) DO UPDATE SET a = excluded.a;
    INSERT INTO t (id, a) VALUES (4, 'dd') ON CONFLICT DO NOTHING;
    INSERT INTO u VALUES (1, 10), (2, 20);
    INSERT INTO u DEFAULT VALUES;
    UPDATE t SET b = u.y FROM u WHERE u.x = t.id;
    DELETE FROM t WHERE id = 4;
    COMMIT;`;
  try {
    await Effect.runPromise(applyMigrations(target.path, [source(1, sql)], model(ddl), verify));
    assert.deepEqual(read(target.path, "SELECT id, a, b FROM t ORDER BY id"), [
      { a: "a", b: 10, id: 1 },
      { a: "B", b: 20, id: 2 },
      { a: "cc", b: "z", id: 3 },
    ]);
    assert.equal(read(target.path, "SELECT count(*) AS n FROM u")[0]!.n, 3);
  } finally {
    target.close();
  }
});

/** The model of a whole script, virtual tables included, which `schema` does not read. */
const replayed = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

const applyScripts = (path: string, scripts: readonly string[]) =>
  applyMigrations(
    path,
    scripts.map((sql, index) => source(index + 1, `BEGIN;\n${sql}\nCOMMIT;`)),
    replayed(scripts.map((sql) => `BEGIN;\n${sql}\nCOMMIT;`).join("\n")),
    verify,
  );

/** One table of each known module; `v5` and `v4` read `src5` and `src4`. */
const modules = {
  dbstat: "dbstat",
  fts3: "fts3(a)",
  fts3tokenize: "fts3tokenize(porter)",
  fts4: "fts4(a, b)",
  fts4aux: "fts4aux(src4)",
  fts5: "fts5(a, b)",
  fts5vocab: "fts5vocab(src5, row)",
  geopoly: "geopoly(label)",
  rtree: "rtree(id, x0, x1)",
  rtree_i32: "rtree_i32(id, x0, x1)",
};

const fills = `
  INSERT INTO m_fts3 (a) VALUES ('one two');
  INSERT INTO m_fts3 (m_fts3) VALUES ('optimize');
  INSERT INTO m_fts4 (a, b) VALUES ('one two', 'three');
  INSERT INTO m_fts4 (m_fts4) VALUES ('rebuild');
  INSERT INTO m_fts5 (a, b) VALUES ('one two', 'three');
  INSERT INTO m_fts5 (m_fts5) VALUES ('optimize');
  UPDATE m_fts5 SET b = 'four';
  INSERT INTO m_geopoly (_shape, label) VALUES ('[[0,0],[1,0],[1,1],[0,0]]', 'x');
  INSERT INTO m_rtree VALUES (1, 0, 1);
  INSERT INTO m_rtree_i32 VALUES (1, 0, 1);
  CREATE TABLE copy AS SELECT * FROM m_fts5vocab;
  INSERT INTO copy SELECT * FROM m_fts5vocab;`;

test("each known module is created, filled, renamed and dropped in the migration transaction", async () => {
  const target = fixture();
  const create = [
    "CREATE VIRTUAL TABLE src4 USING fts4(a); CREATE VIRTUAL TABLE src5 USING fts5(a);",
    ...Object.entries(modules).map(
      ([name, definition]) => `CREATE VIRTUAL TABLE m_${name} USING ${definition};`,
    ),
  ].join("\n");
  const names = Object.keys(modules);
  const rename = names.map((name) => `ALTER TABLE m_${name} RENAME TO r_${name};`).join("\n");
  const drop = names.map((name) => `DROP TABLE r_${name};`).join("\n");
  const script = `${create}\n${fills}\n${rename}\n${drop}`;
  try {
    // The failing statement comes last, so every statement before it has run.
    const failure = await Effect.runPromise(
      Effect.flip(
        applyMigrations(
          target.path,
          [source(1, `BEGIN;\n${script}\nINSERT INTO gone VALUES (1);\nCOMMIT;`)],
          replayed(create),
          verify,
        ),
      ),
    );
    assert.match(failure.message, /no such table: gone/);
    assert.deepEqual(
      read(target.path, "SELECT name FROM sqlite_schema WHERE name <> '__uncutsql_migrations'"),
      [],
    );
    await Effect.runPromise(applyScripts(target.path, [`${create}\n${fills}`, rename, drop]));
    assert.deepEqual(
      read(target.path, "SELECT name FROM sqlite_schema WHERE name LIKE 'r@_%' ESCAPE '@'"),
      [],
    );
  } finally {
    target.close();
  }
});

test("a migration cannot set a pragma that a virtual table module reads", async () => {
  const target = fixture();
  try {
    for (const pragma of ["page_size = 1024", "data_version = 1"]) {
      const failure = await Effect.runPromise(
        Effect.flip(applyScripts(target.path, [`PRAGMA ${pragma};`])),
      );
      assert.match(failure.message, /Unsupported PRAGMA/);
    }
  } finally {
    target.close();
  }
});

test("a database with virtual tables is adopted, extracted and applied without shadow tables", async () => {
  const target = fixture();
  const ddl = `CREATE TABLE docs (id INTEGER PRIMARY KEY, text TEXT);
    CREATE VIRTUAL TABLE search USING fts5(text, content='docs', content_rowid='id');
    CREATE VIRTUAL TABLE words USING fts4(a);
    CREATE VIRTUAL TABLE boxes USING rtree(id, x0, x1);
    CREATE VIRTUAL TABLE shapes USING geopoly(label);
    CREATE VIRTUAL TABLE pages USING dbstat;
    CREATE TABLE bare_content (a);
    CREATE VIRTUAL TABLE bare USING fts5(a, content='');
    CREATE VIEW v AS SELECT text FROM search;`;
  const migration = source(1, `BEGIN;\n${ddl}\nCOMMIT;`);
  const desired = replayed(migration.sql);
  try {
    // SQLite takes the reserved name after the virtual table too; inspection reads the table first.
    exec(target.path, ddl.replace("CREATE TABLE bare_content (a);", ""));
    exec(target.path, "CREATE TABLE bare_content (a)");
    await Effect.runPromise(
      executor.adopt!(
        target.path,
        [migration],
        (actual, expected) => verify(actual, expected, "applied"),
        desired,
      ),
    );
    const result = await Effect.runPromise(
      applyMigrations(target.path, [migration], desired, verify),
    );
    assert.deepEqual(result.appliedIds, []);
    const { parts } = await Effect.runPromise(executor.extract!(target.path));
    assert.deepEqual(parts.map((part) => part.name).toSorted(), [
      "bare",
      "bare_content",
      "boxes",
      "docs",
      "pages",
      "search",
      "shapes",
      "v",
      "words",
    ]);
    assert.equal(
      parts.find((part) => part.name === "words")!.sql,
      "CREATE VIRTUAL TABLE words USING fts4(a);\n",
    );
  } finally {
    target.close();
  }
});

test("a database that holds only a virtual table is not adopted without history", async () => {
  const target = fixture();
  try {
    exec(target.path, "CREATE VIRTUAL TABLE owned USING fts5(a)");
    const failure = await Effect.runPromise(
      Effect.flip(applyScripts(target.path, ["CREATE TABLE t (id);"])),
    );
    assert.match(failure.message, /nonempty database/);
  } finally {
    target.close();
  }
});

test("an index on a shadow table is reported by inspection", async () => {
  const target = fixture();
  try {
    exec(
      target.path,
      "CREATE VIRTUAL TABLE docs USING fts5(a); CREATE INDEX i ON docs_content (c0)",
    );
    const failure = await Effect.runPromise(Effect.flip(executor.extract!(target.path)));
    assert.match(failure.message, /an index on a shadow table is not supported yet/);
  } finally {
    target.close();
  }
});
