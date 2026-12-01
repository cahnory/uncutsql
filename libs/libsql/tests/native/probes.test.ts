// The probes of ADR 0017 (Decision 6): facts L2 and L4–L11 about the pinned libsql 0.5.29, as
// assertions, so that a moved pin shows which fact changed. Each check opens its own database.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import { encodeMigration, lowerMigration, schema, toDatabaseSchema } from "@uncutsql/sqlite";
import { schemas } from "@uncutsql/sqlite/conformance";

import {
  bindingsUnavailable,
  nativeEngine,
  offReason,
  pinnedSourceId,
  pinnedSqliteVersion,
  resolveEngineConfig,
} from "./engine.ts";
import type { LibsqlDatabase } from "./engine.ts";

const engine = nativeEngine();

/** A check against the native engine, skipped with its reason under `UNCUTSQL_LIBSQL=off`. */
const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: engine.skip }, body);
};

/** `"ok"`, or the engine's error message. */
const run = (database: LibsqlDatabase, sql: string): string => {
  try {
    database.exec(sql);
    return "ok";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

const rows = (database: LibsqlDatabase, sql: string): unknown[] =>
  database
    .prepare(sql)
    .all()
    .map((row) => ({ ...(row as object) }));

/** The first column of the first row, or `undefined` without rows. */
const value = (database: LibsqlDatabase, sql: string): unknown =>
  (database.prepare(sql).raw(true).get() as unknown[] | undefined)?.[0];

const schemaRows = (database: LibsqlDatabase): unknown[] =>
  rows(database, "SELECT type, name, tbl_name FROM sqlite_schema ORDER BY type, name");

// ---------------------------------------------------------------------------
// The harness.

test("UNCUTSQL_LIBSQL=off skips with its reason, and other values are refused", () => {
  assert.deepEqual(resolveEngineConfig({}), { kind: "in-process" });
  assert.deepEqual(resolveEngineConfig({ UNCUTSQL_LIBSQL: " off " }), {
    kind: "off",
    reason: offReason,
  });
  assert.throws(() => resolveEngineConfig({ UNCUTSQL_LIBSQL: "server" }), /must be "off" or unset/);
  const off = nativeEngine({ UNCUTSQL_LIBSQL: "off" });
  assert.equal(off.skip, offReason);
  return assert.rejects(
    off.withMemory(() => 1),
    { message: offReason },
  );
});

test("bindings that cannot load fail with a remedy", async () => {
  const failing = nativeEngine({}, () => Promise.reject(new Error("no native module")));
  await assert.rejects(
    failing.withMemory(() => 1),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /libsql 0\.5\.29 bindings could not load: no native module/);
      assert.match(error.message, /pnpm install/);
      assert.match(error.message, /UNCUTSQL_LIBSQL=off/);
      return true;
    },
  );
  assert.match(bindingsUnavailable(undefined).message, /no error reported/);
});

native("withFile opens a file in its own directory and removes it afterward", async () => {
  const path = await engine.withFile((database, file) => {
    database.exec("CREATE TABLE t (a)");
    assert.equal(database.memory, false);
    return file;
  });
  assert.match(path, /uncutsql-libsql-target-[^/]+\/target\.db$/);
  await assert.rejects(
    engine.bindings().then((Database) => new Database(path, { fileMustExist: true })),
  );
});

// ---------------------------------------------------------------------------
// L2: the bundled SQLite.

native(`L2: the engine is SQLite ${pinnedSqliteVersion} with libSQL's source id`, () =>
  engine.withMemory((database) => {
    assert.deepEqual(rows(database, "SELECT sqlite_version() AS v, sqlite_source_id() AS s"), [
      { s: pinnedSourceId, v: pinnedSqliteVersion },
    ]);
    assert.match(run(database, "SELECT libsql_version()"), /no such function: libsql_version/);
  }),
);

// ---------------------------------------------------------------------------
// L4: RANDOM ROWID.

native("L4: RANDOM ROWID is stored verbatim, combines with STRICT and refuses AUTOINCREMENT", () =>
  engine.withMemory((database) => {
    const accepted = [
      "CREATE TABLE a (id INTEGER PRIMARY KEY, x) random rowid",
      "CREATE TABLE b (id INTEGER PRIMARY KEY, x TEXT) STRICT, RANDOM ROWID",
      "CREATE TABLE c (id INTEGER PRIMARY KEY, x TEXT) RANDOM ROWID, STRICT",
      // Contrary to libsql_extensions.md, the pair with WITHOUT ROWID is accepted.
      "CREATE TABLE d (id PRIMARY KEY, x) WITHOUT ROWID, RANDOM ROWID",
      // RANDOM is a fallback keyword: still a name.
      "CREATE TABLE random (random)",
    ];
    for (const sql of accepted) {
      assert.equal(run(database, sql), "ok", sql);
    }
    assert.deepEqual(
      rows(database, "SELECT sql FROM sqlite_schema ORDER BY name").map(
        (row) => Object.values(row as object)[0],
      ),
      accepted,
    );
    assert.match(
      run(database, "CREATE TABLE e (id INTEGER PRIMARY KEY AUTOINCREMENT) RANDOM ROWID"),
      /AUTOINCREMENT not allowed on RANDOM ROWID tables/,
    );
    database.exec("INSERT INTO a (x) VALUES (1), (2)");
    assert.equal(value(database, "SELECT count(DISTINCT rowid) FROM a"), 2);
    // ADD COLUMN keeps the option, RENAME TO and views work, pragma_table_list does not report it.
    database.exec(
      "ALTER TABLE a ADD COLUMN y; ALTER TABLE a RENAME TO a2; CREATE VIEW v AS SELECT x FROM a2",
    );
    assert.match(
      String(value(database, "SELECT sql FROM sqlite_schema WHERE name = 'a2'")),
      /, y\) random rowid$/,
    );
    assert.equal(value(database, "SELECT count(*) FROM v"), 2);
    assert.deepEqual(
      rows(
        database,
        "SELECT wr, strict FROM pragma_table_list WHERE name IN ('a2', 'b') ORDER BY name",
      ),
      [
        { strict: 0, wr: 0 },
        { strict: 1, wr: 0 },
      ],
    );
  }),
);

native("L4: node:sqlite refuses RANDOM ROWID and cannot open a file that contains it", () =>
  engine.withFile((database, path) => {
    database.exec("CREATE TABLE t (id INTEGER PRIMARY KEY) RANDOM ROWID");
    database.close();
    const node = new DatabaseSync(":memory:");
    try {
      assert.throws(() => node.exec("CREATE TABLE t (a) RANDOM ROWID"), /syntax error/);
    } finally {
      node.close();
    }
    const opened = new DatabaseSync(path);
    try {
      assert.throws(() => opened.prepare("SELECT * FROM t").all(), /malformed database schema/);
    } finally {
      opened.close();
    }
  }),
);

// ---------------------------------------------------------------------------
// L5: ALTER COLUMN.

native("L5: ALTER COLUMN rewrites the declaration only, and refuses renaming and keys", () =>
  engine.withMemory((database) => {
    database.exec(
      "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE t (id INTEGER PRIMARY KEY, a, b UNIQUE); INSERT INTO t (a) VALUES (NULL), (-1), (99)",
    );
    for (const definition of ["a NOT NULL", "a CHECK (a > 0)", "a REFERENCES p (id)"]) {
      assert.equal(
        run(database, `ALTER TABLE t ALTER COLUMN a TO ${definition}`),
        "ok",
        definition,
      );
    }
    assert.match(
      String(value(database, "SELECT sql FROM sqlite_schema WHERE name = 't'")),
      /a REFERENCES p \(id\)/,
    );
    assert.equal(value(database, "SELECT count(*) FROM t"), 3);
    assert.match(run(database, "ALTER TABLE t ALTER COLUMN a TO c"), /cannot also rename column/);
    for (const definition of ["a PRIMARY KEY", "a UNIQUE", "a AS (1)"]) {
      assert.notEqual(
        run(database, `ALTER TABLE t ALTER COLUMN a TO ${definition}`),
        "ok",
        definition,
      );
    }
    // COLUMN and TO are required.
    assert.match(run(database, "ALTER TABLE t ALTER a TO a INTEGER"), /near "a": syntax error/);
    assert.match(run(database, "ALTER TABLE t ALTER COLUMN a a INTEGER"), /incomplete input/);
  }),
);

// ---------------------------------------------------------------------------
// L6: vector column types.

const vectorTypes = [
  ["FLOAT32", "F32_BLOB"],
  ["FLOAT64", "F64_BLOB"],
  ["FLOAT1BIT", "F1BIT_BLOB"],
  ["FLOAT8", "F8_BLOB"],
  ["FLOAT16", "F16_BLOB"],
  ["FLOATB16", "FB16_BLOB"],
].flat();

native("L6: vector types are ordinary type names, refused in STRICT tables", () =>
  engine.withMemory((database) => {
    for (const type of vectorTypes) {
      assert.equal(run(database, `CREATE TABLE "${type}" (e ${type}(3))`), "ok", type);
      assert.match(
        run(database, `CREATE TABLE "s_${type}" (e ${type}(3)) STRICT`),
        /unknown datatype/,
        type,
      );
    }
    database.exec(
      "CREATE TABLE r (e FLOAT32(3), b F32_BLOB(3)); INSERT INTO r VALUES (vector32('[1,2,3]'), vector32('[1,2]'))",
    );
    // FLOAT32 has REAL affinity and F32_BLOB BLOB affinity; the values are BLOBs either way, and
    // a wrong dimension is stored silently without an index.
    assert.deepEqual(
      rows(database, "SELECT typeof(e) AS e, typeof(b) AS b, length(b) AS n FROM r"),
      [{ b: "blob", e: "blob", n: 8 }],
    );
    assert.deepEqual(
      rows(database, "SELECT typeof(e) AS e FROM (SELECT CAST(1 AS FLOAT32(3)) AS e)"),
      [{ e: "real" }],
    );
  }),
);

// ---------------------------------------------------------------------------
// L7: vector indexes and their shadow objects.

native("L7: a vector index adds shadow objects, and DROP leaves libsql_vector_meta_shadow", () =>
  engine.withMemory((database) => {
    database.exec("CREATE TABLE v (id INTEGER PRIMARY KEY, e F32_BLOB(3))");
    database.exec(
      "CREATE INDEX vi ON v (libsql_vector_idx(e, 'metric=cosine', 'compress_neighbors=float8'))",
    );
    assert.deepEqual(schemaRows(database), [
      { name: "vi", tbl_name: "v", type: "index" },
      { name: "vi_shadow_idx", tbl_name: "vi_shadow", type: "index" },
      { name: "libsql_vector_meta_shadow", tbl_name: "libsql_vector_meta_shadow", type: "table" },
      { name: "v", tbl_name: "v", type: "table" },
      { name: "vi_shadow", tbl_name: "vi_shadow", type: "table" },
    ]);
    assert.deepEqual(rows(database, "SELECT name, origin FROM pragma_index_list('v')"), [
      { name: "vi", origin: "c" },
    ]);
    assert.match(
      run(database, "INSERT INTO v (e) VALUES (vector32('[1,2]'))"),
      /dimensions are different: 2 != 3/,
    );
    database.exec("INSERT INTO v (e) VALUES (vector32('[1,2,3]'))");
    database.exec("ALTER TABLE v RENAME TO w");
    assert.match(
      String(value(database, "SELECT sql FROM sqlite_schema WHERE name = 'vi'")),
      /ON "w"/,
    );
    database.exec("DROP INDEX vi");
    assert.deepEqual(schemaRows(database), [
      { name: "libsql_vector_meta_shadow", tbl_name: "libsql_vector_meta_shadow", type: "table" },
      { name: "w", tbl_name: "w", type: "table" },
    ]);
    database.exec("CREATE INDEX wi ON w (libsql_vector_idx(e)); DROP TABLE w");
    assert.deepEqual(schemaRows(database), [
      { name: "libsql_vector_meta_shadow", tbl_name: "libsql_vector_meta_shadow", type: "table" },
    ]);
  }),
);

native("L7: vector index forms accepted and refused", () =>
  engine.withMemory((database) => {
    database.exec("CREATE TABLE v (id INTEGER PRIMARY KEY, e F32_BLOB(3), x INTEGER)");
    const accepted = [
      "CREATE UNIQUE INDEX i1 ON v (libsql_vector_idx(e))",
      "CREATE INDEX i2 ON v (libsql_vector_idx(e)) WHERE x > 0",
      "CREATE INDEX i3 ON v (libsql_vector_idx(e) DESC)",
      "CREATE INDEX IF NOT EXISTS i4 ON v (libsql_vector_idx(e, 'type=diskann', 'metric=l2', 'alpha=1.2', 'search_l=200', 'insert_l=70', 'max_neighbors=20'))",
      "CREATE TABLE k (id TEXT PRIMARY KEY, e F32_BLOB(3)) WITHOUT ROWID; CREATE INDEX i5 ON k (libsql_vector_idx(e))",
    ];
    for (const sql of accepted) {
      assert.equal(run(database, sql), "ok", sql);
    }
    assert.match(
      run(database, "CREATE INDEX r1 ON v (libsql_vector_idx(e, 'foo=bar'))"),
      /invalid vector index parameter 'foo=bar'/,
    );
    assert.match(
      run(database, "CREATE INDEX r2 ON v (libsql_vector_idx(x))"),
      /unexpected vector column type/,
    );
    assert.match(
      run(database, "CREATE INDEX r3 ON v (libsql_vector_idx(e || 1))"),
      /first argument must be a column token/,
    );
    database.exec("CREATE TABLE r4_shadow (a)");
    assert.notEqual(run(database, "CREATE INDEX r4 ON v (libsql_vector_idx(e))"), "ok");
  }),
);

native("L7: SQLite's rebuild sequence keeps a vector index usable; node:sqlite refuses it", () =>
  engine.withFile((database, path) => {
    database.exec(`
      CREATE TABLE v (id INTEGER PRIMARY KEY, e F32_BLOB(3));
      CREATE INDEX vi ON v (libsql_vector_idx(e));
      INSERT INTO v (e) VALUES (vector32('[1,0,0]')), (vector32('[0,1,0]'));
      PRAGMA foreign_keys=OFF;
      BEGIN;
      CREATE TABLE __rebuild (id INTEGER PRIMARY KEY, e F32_BLOB(3), note TEXT);
      INSERT OR ROLLBACK INTO __rebuild (id, e) SELECT id, e FROM v;
      DROP TABLE v;
      ALTER TABLE __rebuild RENAME TO v;
      CREATE INDEX vi ON v (libsql_vector_idx(e));
      COMMIT;
      PRAGMA foreign_keys=ON;
    `);
    assert.deepEqual(rows(database, "SELECT id FROM vector_top_k('vi', vector32('[0,1,0]'), 1)"), [
      { id: 2 },
    ]);
    database.close();
    const opened = new DatabaseSync(path);
    try {
      assert.throws(
        () => opened.exec("INSERT INTO v (e) VALUES (x'00')"),
        /unknown function: libsql_vector_idx\(\)/,
      );
    } finally {
      opened.close();
    }
  }),
);

// ---------------------------------------------------------------------------
// L8: other libSQL syntax.

native(
  "L8: wasm functions are not compiled in, BEGIN CONCURRENT is refused, READONLY is read",
  () =>
    engine.withMemory((database) => {
      const notCompiled = /Support for user-defined functions is not compiled-in/;
      assert.match(run(database, "CREATE FUNCTION f LANGUAGE wasm AS x'00'"), notCompiled);
      assert.match(run(database, "DROP FUNCTION f"), notCompiled);
      assert.match(run(database, "BEGIN CONCURRENT"), /near "CONCURRENT": syntax error/i);
      assert.equal(run(database, "BEGIN READONLY; COMMIT"), "ok");
    }),
);

// ---------------------------------------------------------------------------
// L9: SQLite forms added after 3.45.1.

native("L9: libSQL refuses SQLite's later forms and runs SQLite's schema corpus", () =>
  engine
    .withMemory((database) => {
      database.exec("CREATE TABLE t (a, b)");
      const refused: ReadonlyArray<readonly [string, RegExp]> = [
        ["SELECT 1_000", /unrecognized token: "1_000"/],
        [
          "CREATE TRIGGER g BEFORE INSERT ON t BEGIN SELECT RAISE(ABORT, 'n' || new.a); END",
          /syntax error/,
        ],
        ["SELECT if(1, 2, 3)", /no such function: if/],
        ["ALTER TABLE t ALTER COLUMN a SET NOT NULL", /syntax error/],
        ["ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0)", /syntax error/],
      ];
      for (const [sql, message] of refused) {
        assert.match(run(database, sql), message, sql);
      }
      assert.equal(run(database, "CREATE TABLE h (a DEFAULT 0xFFFFFFFFFFFFFFFF)"), "ok");
    })
    .then(async () => {
      assert.equal(schemas.length, 9);
      for (const fixture of schemas) {
        await engine.withMemory((database) => {
          assert.equal(run(database, fixture.text), "ok", fixture.file);
        });
      }
    }),
);

// ---------------------------------------------------------------------------
// L10: SQLite's migration script runs unchanged.

const parse = (sql: string) => Effect.runSync(schema.decode(sql));

/** SQLite's migration script from `before` to `after`, as the SQLite dialect writes it. */
const migration = (before: string, after: string): string =>
  Effect.runSync(
    Effect.gen(function* () {
      const from = yield* toDatabaseSchema(parse(before), "before");
      const to = yield* toDatabaseSchema(parse(after), "after");
      const plan = yield* lowerMigration(
        planDatabaseMigration(yield* diffDatabases(from, to)),
        from,
        to,
      );
      return yield* encodeMigration(plan);
    }),
  );

const parent = `CREATE TABLE "parent" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" TEXT);
CREATE TABLE "child" ("id" INTEGER PRIMARY KEY, "parent_id" INTEGER REFERENCES "parent" ("id") ON DELETE CASCADE);`;
const parentNext = parent.replace(`"name" TEXT`, `"name" TEXT NOT NULL`);

native(
  "L10: SQLite's rebuild script runs on libSQL and keeps children under ON DELETE CASCADE",
  () =>
    engine.withMemory((database) => {
      assert.equal(value(database, "PRAGMA foreign_keys"), 1);
      database.exec(parent);
      database.exec(
        "INSERT INTO parent (name) VALUES ('a'), ('b'); DELETE FROM parent WHERE id = 2; INSERT INTO child VALUES (1, 1), (2, 1)",
      );
      const script = migration(parent, parentNext);
      assert.match(script, /PRAGMA foreign_keys=OFF;\nBEGIN;/);
      assert.match(script, /"temp"\."__uncutsql_migration_guard"/);
      assert.match(script, /INSERT OR ROLLBACK/);
      assert.match(script, /pragma_foreign_key_check\(NULL, 'main'\)/);
      assert.match(script, /sqlite_sequence/);
      assert.match(script, /COMMIT;\nPRAGMA foreign_keys=ON;$/);
      database.exec(script);
      assert.equal(value(database, "PRAGMA foreign_keys"), 1);
      assert.deepEqual(rows(database, "SELECT id, parent_id FROM child ORDER BY id"), [
        { id: 1, parent_id: 1 },
        { id: 2, parent_id: 1 },
      ]);
      assert.equal(value(database, "SELECT seq FROM sqlite_sequence WHERE name = 'parent'"), 2);
      assert.match(
        String(value(database, "SELECT sql FROM sqlite_schema WHERE name = 'parent'")),
        /NOT NULL/,
      );
      database.exec("DELETE FROM parent WHERE id = 1");
      assert.equal(value(database, "SELECT count(*) FROM child"), 0);
    }),
);

native("L10: a firing guard rolls SQLite's script back; BEGIN IMMEDIATE works", () =>
  engine.withMemory((database) => {
    database.exec(parent);
    database.exec("INSERT INTO parent (name) VALUES (NULL)");
    const message = run(database, migration(parent, parentNext));
    assert.match(message, /NOT NULL constraint failed/);
    assert.equal(database.inTransaction, false);
    database.exec("PRAGMA foreign_keys=ON");
    assert.doesNotMatch(
      String(value(database, "SELECT sql FROM sqlite_schema WHERE name = 'parent'")),
      /NOT NULL/,
    );
    assert.equal(value(database, "SELECT count(*) FROM parent"), 1);
    assert.equal(run(database, "BEGIN IMMEDIATE; CREATE TABLE x (a); COMMIT"), "ok");
  }),
);

// ---------------------------------------------------------------------------
// L11: the libsql JavaScript API.

native("L11: prepare ignores the rest of the text and Statement.source is undefined", () =>
  engine.withMemory((database) => {
    const statement = database.prepare("SELECT 1 AS a; garbage garbage; CREATE TABLE t (a)");
    assert.deepEqual(rows(database, "SELECT 1 AS a; garbage"), [{ a: 1 }]);
    assert.equal((statement as { source?: unknown }).source, undefined);
    statement.all();
    assert.deepEqual(schemaRows(database), []);
  }),
);

native("L11: authorizer denies every table it does not list", () =>
  engine.withMemory((database) => {
    database.exec("CREATE TABLE a (x); CREATE TABLE b (x)");
    (database as unknown as { authorizer: (rules: Record<string, number>) => void }).authorizer({
      a: 0,
    });
    assert.deepEqual(rows(database, "SELECT x FROM a"), []);
    assert.throws(() => database.prepare("SELECT x FROM b"), /access to b\.x is prohibited/);
  }),
);

native(
  "L11: the readonly option does not prevent a CREATE TABLE; timeout is accepted",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "uncutsql-libsql-readonly-"));
    try {
      const path = join(directory, "ro.db");
      const Database = await engine.bindings();
      new Database(path).close();
      const database = new Database(path, { readonly: true, timeout: 100 });
      try {
        assert.equal(run(database, "CREATE TABLE z (a)"), "ok");
      } finally {
        database.close();
      }
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  },
);
