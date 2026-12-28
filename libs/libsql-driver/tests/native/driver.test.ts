// The libSQL driver on the pinned engine (ADR 0017 Decisions 5 and 7): the script runner, remote
// target refusal, the engine check, hidden vector shadow objects, the rebuild acceptance, the
// executor scenarios of libs/sqlite-driver through the libSQL profile, compaction and the history
// dialect check. Skipped under UNCUTSQL_LIBSQL=off.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { dialect } from "@uncutsql/libsql";
import {
  nativeEngine,
  pinnedSourceId as testedSourceId,
  withTarget,
} from "@uncutsql/libsql/native-testing";
import { executor as sqliteExecutor } from "@uncutsql/sqlite-driver";
import type { SqliteConnection } from "@uncutsql/sqlite-driver";

import {
  applyMigrations,
  executor,
  LibsqlExecutionError,
  rollbackMigration,
} from "../../src/index.ts";
import {
  checkEngine as checkEngineEffect,
  connector as connectorEffect,
  libsqlInternalObjects,
  pinnedSourceId,
  remoteTargetMessage,
} from "../../src/profile.ts";
import { runScriptBody as runScriptBodyEffect } from "../../src/script.ts";

const checkEngine = (connection: SqliteConnection) => Effect.runSync(checkEngineEffect(connection));
const connector = (target: string, access: "read" | "write") =>
  Effect.runSync(connectorEffect(target, access));
const runScriptBody = (connection: SqliteConnection, sql: string, historyName: string) =>
  Effect.runSync(runScriptBodyEffect(connection, sql, historyName));

const engine = nativeEngine();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: engine.skip }, body);
};

const hash = (sql: string) => createHash("sha256").update(sql).digest("hex");
const source = (id: number, sql: string, down?: string): MigrationSource =>
  migrationSource({ down: down ?? { reason: "Fixture has no rollback SQL." }, id, up: sql });
const model = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));
const script = (previous: DatabaseSchema, next: DatabaseSchema) =>
  Effect.runSync(
    Effect.gen(function* () {
      const migration = planDatabaseMigration(yield* diffDatabases(previous, next));
      return yield* dialect.encodeMigration(
        yield* dialect.lowerMigration(migration, previous, next),
      );
    }),
  );
/** Migrations from an empty database through each schema, with their down scripts. */
const generate = (schemas: readonly string[]) => {
  let previous: DatabaseSchema = { tables: [] };
  const migrations = schemas.map((sql, index) => {
    const next = model(sql);
    const migration = source(index + 1, script(previous, next), script(next, previous));
    previous = next;
    return migration;
  });
  return { desired: previous, migrations };
};
const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage?: string) =>
  Effect.gen(function* () {
    if ((yield* diffDatabases(expected, actual)).changes.length) {
      return yield* Effect.fail(new Error(`Schema mismatch${stage ? `: ${stage}` : ""}`));
    }
  });
const envelope = (body: string) =>
  `PRAGMA foreign_keys=OFF;\nBEGIN;\n${body}\nCOMMIT;\nPRAGMA foreign_keys=ON;\n`;

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const fail = async <A, E>(effect: Effect.Effect<A, E>): Promise<E> => {
  const result = await Effect.runPromise(Effect.result(effect));
  assert.ok(Result.isFailure(result), "expected a failure");
  return result.failure;
};

/** Runs `body` on a libSQL connection to `path`, then closes it. */
const connect = <A>(path: string, body: (connection: SqliteConnection) => A): A => {
  const connection = connector(path, "write");
  try {
    return body(connection);
  } finally {
    connection.close();
  }
};
const query = (path: string, sql: string) => connect(path, (connection) => connection.all(sql));

// ---------------------------------------------------------------------------
// The script runner.

native("the script runner keeps trigger bodies whole and runs each statement alone", () =>
  engine.withMemory(() => {
    const connection = connector(":memory:", "write");
    try {
      connection.exec("BEGIN");
      runScriptBody(
        connection,
        `-- header\n${envelope(`CREATE TABLE t (a TEXT); CREATE TABLE log (m TEXT);
CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO log VALUES ('a;' || NEW.a); INSERT INTO log VALUES ('END;'); END;
INSERT INTO t VALUES ('x'); PRAGMA foreign_key_check;`)}`,
        "__uncutsql_migrations",
      );
      connection.exec("COMMIT");
      assert.deepEqual(connection.all("SELECT m FROM log ORDER BY rowid"), [
        { m: "a;x" },
        { m: "END;" },
      ]);
    } finally {
      connection.close();
    }
  }),
);

native("the script runner lets the authored DML forms through its authorizer", () =>
  engine.withMemory(() => {
    const connection = connector(":memory:", "write");
    try {
      connection.exec("BEGIN");
      runScriptBody(
        connection,
        envelope(`CREATE TABLE t (id INTEGER PRIMARY KEY, a, b); CREATE TABLE u (x PRIMARY KEY, y);
INSERT INTO t VALUES (1, 'a', 'x'), (2, 'b', 'y'), (3, 'c', 'z');
INSERT INTO t (id, a) VALUES (4, 'd');
INSERT OR IGNORE INTO t (id, a) VALUES (1, 'dup');
INSERT OR REPLACE INTO t (id, a, b) VALUES (2, 'B', 'Y');
INSERT INTO t (id, a) VALUES (3, 'cc') ON CONFLICT (id) DO UPDATE SET a = excluded.a;
INSERT INTO t (id, a) VALUES (4, 'dd') ON CONFLICT DO NOTHING;
INSERT INTO u VALUES (1, 10), (2, 20);
INSERT INTO u DEFAULT VALUES;
UPDATE t SET b = u.y FROM u WHERE u.x = t.id;
DELETE FROM t WHERE id = 4;`),
        "__uncutsql_migrations",
      );
      connection.exec("COMMIT");
      assert.deepEqual(connection.all("SELECT id, a, b FROM t ORDER BY id"), [
        { a: "a", b: 10, id: 1 },
        { a: "B", b: 20, id: 2 },
        { a: "cc", b: "z", id: 3 },
      ]);
      assert.deepEqual(connection.all("SELECT count(*) AS n FROM u"), [{ n: 3 }]);
    } finally {
      connection.close();
    }
  }),
);

native("the script runner refuses envelopes, pragmas and statements as script.ts does", () =>
  engine.withMemory(() => {
    const cases: ReadonlyArray<readonly [string, RegExp]> = [
      [`${envelope("CREATE TABLE a (x);")}BEGIN;\nCOMMIT;`, /exactly one BEGIN\/COMMIT/],
      [envelope("CREATE TABLE a (x); PRAGMA journal_mode=DELETE;"), /Unsupported PRAGMA/],
      [`PRAGMA foreign_keys=ON;\n${envelope("")}`, /Unsupported PRAGMA/],
      [`PRAGMA user_version=3;\n${envelope("")}`, /Unsupported PRAGMA/],
      [`CREATE TABLE a (x);\n${envelope("")}`, /Only foreign-key settings may appear outside/],
      [`${envelope("")}DROP TABLE b;`, /Only foreign-key settings may appear outside/],
      ["CREATE TABLE a (x);", /Only foreign-key settings may appear outside/],
      ["PRAGMA foreign_keys=OFF;\nBEGIN;\nCREATE TABLE a (x);", /missing its BEGIN\/COMMIT/],
      ["EXPLAIN BEGIN;\nCOMMIT;", /EXPLAIN transaction statements are not supported/],
      [envelope("SAVEPOINT s;"), /Attached databases and savepoints/],
      [envelope("ATTACH ':memory:' AS x;"), /Attached databases and savepoints/],
      [envelope("DETACH x;"), /Attached databases and savepoints/],
      [envelope('DROP TABLE "__UNCUTSQL_MIGRATIONS";'), /cannot access the applied-history table/],
      [envelope("CREATE TABLE a (x INTEGER NOT NUL);"), /syntax error/],
    ];
    for (const [sql, message] of cases) {
      const connection = connector(":memory:", "write");
      try {
        connection.exec("BEGIN");
        assert.throws(() => runScriptBody(connection, sql, "__uncutsql_migrations"), message, sql);
        connection.exec("ROLLBACK");
      } finally {
        connection.close();
      }
    }
  }),
);

native("a history change hidden from the keyword check fails the migration before COMMIT", () =>
  engine.withMemory(() => {
    const connection = connector(":memory:", "write");
    try {
      connection.exec(
        "CREATE TABLE h (id INTEGER PRIMARY KEY, sha256 TEXT); CREATE TABLE t (a); CREATE TRIGGER g AFTER INSERT ON t BEGIN DELETE FROM h; END; INSERT INTO h VALUES (1, 'x'); BEGIN",
      );
      assert.throws(
        () => runScriptBody(connection, envelope("INSERT INTO t VALUES (1);"), "h"),
        /cannot access the applied-history table/,
      );
      connection.exec("ROLLBACK");
    } finally {
      connection.close();
    }
  }),
);

// ---------------------------------------------------------------------------
// Targets and the engine.

test("remote libSQL targets are refused by every operation", async () => {
  const targets = [
    "libsql://db.example.org",
    "http://127.0.0.1:8080",
    "HTTPS://db.example.org",
    "ws://127.0.0.1:8080",
    "wss://db.example.org?authToken=secret",
  ];
  const { desired, migrations } = generate(["CREATE TABLE a (id INTEGER PRIMARY KEY);"]);
  for (const target of targets) {
    const failures = [
      await fail(executor.checkpoint(target)),
      await fail(executor.apply(target, migrations, desired, verify)),
      await fail(executor.rollback!(target, migrations, desired, verify)),
      await fail(executor.extract!(target)),
      await fail(executor.adopt!(target, migrations, verify)),
    ];
    for (const failure of failures) {
      assert.ok(failure instanceof LibsqlExecutionError);
      assert.equal(failure.message, `Unsupported target: ${remoteTargetMessage}`);
      assert.doesNotMatch(failure.message, /secret/);
    }
    assert.throws(() => connector(target, "write"), { message: remoteTargetMessage });
  }
  assert.equal(
    remoteTargetMessage,
    "remote libSQL servers belong to a provider target, which uncutsql does not support yet",
  );
});

native("the engine check accepts the pinned source id and reports both ids otherwise", async () => {
  assert.equal(pinnedSourceId, testedSourceId);
  const connection = connector(":memory:", "write");
  try {
    checkEngine(connection);
  } finally {
    connection.close();
  }
  const other =
    "2024-01-30 16:01:20 e876e51a0ed5c5b3126f52e532044363a014bc594cfefa87ffb5b82257cc0000";
  const fake: SqliteConnection = {
    all: () => [],
    close: () => undefined,
    exec: () => undefined,
    get: () => ({ id: other }),
    inTransaction: () => false,
    run: () => undefined,
  };
  assert.throws(
    () => checkEngine(fake),
    (error: Error) => {
      assert.ok(error.message.includes(JSON.stringify(other)));
      assert.ok(error.message.includes(JSON.stringify(pinnedSourceId)));
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// Inspection.

test("vector shadow objects are internal only beside their vector index", () => {
  const vector = {
    name: "VI",
    sql: `CREATE INDEX "VI" ON "v" ("libsql_vector_idx"("e"))`,
    type: "index",
  };
  const plain = { name: "pi", sql: "CREATE INDEX pi ON v (e)", type: "index" };
  const objects = [vector, plain];
  const internal = (name: string, type: string) =>
    libsqlInternalObjects({ name, type }, { historyName: "__uncutsql_migrations", objects });
  assert.equal(internal("vi_shadow", "table"), true);
  assert.equal(internal("Vi_Shadow_Idx", "index"), true);
  assert.equal(internal("libsql_vector_meta_shadow", "table"), true);
  assert.equal(internal("sqlite_sequence", "table"), true);
  assert.equal(internal("__uncutsql_migrations", "table"), true);
  assert.equal(internal("pi_shadow", "table"), false);
  assert.equal(internal("vi_shadow", "view"), false);
  assert.equal(internal("VI", "index"), false);
});

native("extract and drift checks ignore vector shadow objects", () =>
  withTarget(async (path) => {
    const schema = `CREATE TABLE v (id INTEGER PRIMARY KEY, e F32_BLOB(3));
CREATE INDEX vi ON v (libsql_vector_idx(e, 'metric=cosine'));`;
    const { desired, migrations } = generate([schema]);
    await run(executor.apply(path, migrations, desired, verify));
    assert.deepEqual(
      query(path, "SELECT name FROM sqlite_schema WHERE name LIKE '%shadow%' ORDER BY name").map(
        (row) => row.name,
      ),
      ["libsql_vector_meta_shadow", "vi_shadow", "vi_shadow_idx"],
    );
    const { omitted, parts } = await run(executor.extract!(path));
    assert.deepEqual(omitted, []);
    assert.deepEqual(
      parts.map((part) => part.name),
      ["v"],
    );
    assert.match(parts[0]!.sql, /libsql_vector_idx/);
    // A second apply verifies the live schema against the history without reporting drift.
    assert.deepEqual(await run(executor.apply(path, migrations, desired, verify)), {
      appliedIds: [],
      lastAppliedId: 1,
    });
  }),
);

native("an FTS5 and an R*Tree table are created, inspected without drift and dropped", () =>
  withTarget(async (path) => {
    const virtual = `CREATE TABLE keep (x);
CREATE VIRTUAL TABLE docs USING fts5(title, body);
CREATE VIRTUAL TABLE boxes USING rtree(id, x0, x1);`;
    const { migrations } = generate([virtual, "CREATE TABLE keep (x);"]);
    const [create, drop] = migrations as [MigrationSource, MigrationSource];
    const names = () =>
      query(path, "SELECT name FROM pragma_table_list WHERE type IN ('virtual', 'shadow')").map(
        (row) => String(row.name),
      );

    await run(executor.apply(path, [create], model(virtual), verify));
    assert.ok(["docs", "docs_data", "boxes", "boxes_node"].every((name) => names().includes(name)));
    const { omitted, parts } = await run(executor.extract!(path));
    assert.deepEqual(omitted, []);
    assert.deepEqual(parts.map((part) => part.name).sort(), ["boxes", "docs", "keep"]);
    assert.deepEqual(await run(executor.apply(path, [create], model(virtual), verify)), {
      appliedIds: [],
      lastAppliedId: 1,
    });

    await run(executor.apply(path, [create, drop], model("CREATE TABLE keep (x);"), verify));
    assert.deepEqual(names(), []);
  }),
);

// ---------------------------------------------------------------------------
// The rebuild acceptance (ADR 0017 Decision 7).

native("rebuilds keep child rows, RANDOM ROWID rowids and a usable vector index", () =>
  withTarget(async (path) => {
    const before = `CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent (id) ON DELETE CASCADE);
CREATE TABLE r (a TEXT NOT NULL) RANDOM ROWID;
CREATE TABLE v (id INTEGER PRIMARY KEY, e F32_BLOB(3));
CREATE INDEX vi ON v (libsql_vector_idx(e, 'metric=cosine'));`;
    const after = `CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT '');
CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent (id) ON DELETE CASCADE);
CREATE TABLE r (a TEXT NOT NULL CHECK (a <> '')) RANDOM ROWID;
CREATE TABLE v (id INTEGER PRIMARY KEY, e F32_BLOB(3), note TEXT CHECK (note <> ''));
CREATE INDEX vi ON v (libsql_vector_idx(e, 'metric=cosine'));`;
    const { desired, migrations } = generate([before, after]);
    assert.match(migrations[1]!.sql, /DROP TABLE "main"\."parent";/);
    assert.match(migrations[1]!.sql, /DROP TABLE "main"\."r";/);
    assert.match(migrations[1]!.sql, /DROP TABLE "main"\."v";/);
    const first = migrations.slice(0, 1);
    await run(applyMigrations(path, first, model(before), verify));
    connect(path, (connection) =>
      connection.exec(`INSERT INTO parent VALUES (1, 'p'), (2, 'q');
INSERT INTO child VALUES (1, 1), (2, 1), (3, 2);
INSERT INTO r (rowid, a) VALUES (10, 'x'), (7000000000, 'y');
INSERT INTO v (e) VALUES (vector32('[1,0,0]')), (vector32('[0,1,0]'));`),
    );
    assert.deepEqual(await run(applyMigrations(path, migrations, desired, verify)), {
      appliedIds: [2],
      lastAppliedId: 2,
    });
    const check = () => {
      assert.deepEqual(query(path, "SELECT id, parent_id FROM child ORDER BY id"), [
        { id: 1, parent_id: 1 },
        { id: 2, parent_id: 1 },
        { id: 3, parent_id: 2 },
      ]);
      assert.deepEqual(query(path, "SELECT rowid AS id, a FROM r ORDER BY a"), [
        { a: "x", id: 10 },
        { a: "y", id: 7000000000 },
      ]);
      assert.deepEqual(query(path, "SELECT id FROM vector_top_k('vi', vector32('[0,1,0]'), 1)"), [
        { id: 2 },
      ]);
    };
    check();
    assert.match(
      String(query(path, "SELECT sql FROM sqlite_schema WHERE name = 'r'")[0]!.sql),
      /RANDOM ROWID$/,
    );
    connect(path, (connection) => {
      connection.exec("PRAGMA foreign_keys=ON; DELETE FROM parent WHERE id = 2");
      assert.deepEqual(connection.all("SELECT id FROM child ORDER BY id"), [{ id: 1 }, { id: 2 }]);
      connection.exec("INSERT INTO parent VALUES (2, 'q'); INSERT INTO child VALUES (3, 2)");
    });
    assert.deepEqual(await run(rollbackMigration(path, migrations, desired, verify)), {
      appliedIds: [],
      lastAppliedId: 1,
      rolledBackId: 2,
    });
    check();
  }),
);

// ---------------------------------------------------------------------------
// The executor scenarios of libs/sqlite-driver/tests/executor.test.ts through the libSQL profile.

native("a migration file with the CLI header lines applies, checkpoints and rolls back", () =>
  withTarget(async (path) => {
    const up = "BEGIN;\nCREATE TABLE t (id INTEGER PRIMARY KEY);\nCOMMIT;";
    const down = "BEGIN;\nDROP TABLE t;\nCOMMIT;";
    const file = [
      `-- uncutsql-chain v1 root ${hash("root")}`,
      '-- uncutsql-decisions: {"decisions":[]}',
      up,
    ].join("\n");
    const migrations = [source(1, file, down)];
    const desired = model("CREATE TABLE t (id INTEGER PRIMARY KEY);");
    assert.deepEqual(await run(executor.checkpoint(path)), { id: 0, sha256: null });
    assert.deepEqual(await run(applyMigrations(path, migrations, desired, verify)), {
      appliedIds: [1],
      lastAppliedId: 1,
    });
    assert.deepEqual(await run(executor.checkpoint(path)), {
      id: 1,
      sha256: migrations[0]!.sha256,
    });
    assert.deepEqual(
      query(path, "SELECT dialect FROM __uncutsql_migrations").map((row) => row.dialect),
      ["libsql"],
    );
    assert.deepEqual(await run(rollbackMigration(path, migrations, { tables: [] }, verify)), {
      appliedIds: [],
      lastAppliedId: 0,
      rolledBackId: 1,
    });
    assert.deepEqual(await run(executor.checkpoint(path)), { id: 0, sha256: null });
  }),
);

native("a failed copy rolls back schema and history, and a retry succeeds after repair", () =>
  withTarget(async (path) => {
    const before = "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT);";
    const after = "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT NOT NULL);";
    const { desired, migrations } = generate([before, after]);
    await run(applyMigrations(path, migrations.slice(0, 1), model(before), verify));
    connect(path, (connection) => connection.exec("INSERT INTO t VALUES (1, NULL)"));
    const failure = await fail(applyMigrations(path, migrations, desired, verify));
    assert.ok(failure instanceof LibsqlExecutionError);
    assert.equal(failure.migrationId, 2);
    assert.match(failure.message, /NOT NULL constraint failed/);
    assert.deepEqual(await run(executor.checkpoint(path)), {
      id: 1,
      sha256: migrations[0]!.sha256,
    });
    assert.doesNotMatch(
      String(query(path, "SELECT sql FROM sqlite_schema WHERE name = 't'")[0]!.sql),
      /NOT NULL/,
    );
    connect(path, (connection) => connection.exec("UPDATE t SET a = 'x'"));
    assert.deepEqual(await run(applyMigrations(path, migrations, desired, verify)), {
      appliedIds: [2],
      lastAppliedId: 2,
    });
  }),
);

native("changed checksums, live drift and untracked databases are refused before running", () =>
  withTarget(async (path) => {
    const { desired, migrations } = generate([
      "CREATE TABLE a (id INTEGER PRIMARY KEY);",
      "CREATE TABLE a (id INTEGER PRIMARY KEY); CREATE TABLE b (id INTEGER PRIMARY KEY);",
    ]);
    connect(path, (connection) => connection.exec("CREATE TABLE x (id)"));
    assert.match(
      (await fail(applyMigrations(path, migrations, desired, verify))).message,
      /Refusing to adopt a nonempty database/,
    );
    connect(path, (connection) => connection.exec("DROP TABLE x"));
    await run(
      applyMigrations(
        path,
        migrations.slice(0, 1),
        model("CREATE TABLE a (id INTEGER PRIMARY KEY);"),
        verify,
      ),
    );
    const changed = [{ ...migrations[0]!, sha256: hash("other") }, migrations[1]!];
    assert.match(
      (await fail(applyMigrations(path, changed, desired, verify))).message,
      /Invalid migration IDs, SQL or checksums|not a matching prefix/,
    );
    connect(path, (connection) => connection.exec("CREATE INDEX drift ON a (id)"));
    assert.match(
      (await fail(applyMigrations(path, migrations, desired, verify))).message,
      /Schema mismatch: applied/,
    );
    assert.equal(query(path, "SELECT name FROM sqlite_schema WHERE name = 'b'").length, 0);
  }),
);

native("foreign-key violations cannot commit a migration or its history row", () =>
  withTarget(async (path) => {
    const parent = "CREATE TABLE p (id INTEGER PRIMARY KEY);";
    const child = `${parent} CREATE TABLE c (id INTEGER PRIMARY KEY, p INTEGER REFERENCES p (id));`;
    const { desired } = generate([parent, child]);
    const migrations = [
      source(1, envelope("CREATE TABLE p (id INTEGER PRIMARY KEY);")),
      source(
        2,
        envelope(
          "CREATE TABLE c (id INTEGER PRIMARY KEY, p INTEGER REFERENCES p (id)); INSERT INTO c VALUES (1, 9);",
        ),
      ),
    ];
    const failure = await fail(applyMigrations(path, migrations, desired, verify));
    assert.ok(failure instanceof LibsqlExecutionError);
    assert.match(failure.message, /foreign-key violations/);
    assert.deepEqual(failure.appliedIds, [1]);
    assert.deepEqual(await run(executor.checkpoint(path)), {
      id: 1,
      sha256: migrations[0]!.sha256,
    });
    assert.equal(query(path, "SELECT name FROM sqlite_schema WHERE name = 'c'").length, 0);
  }),
);

native("adopt verifies a replayed prefix and initializes the history", () =>
  withTarget(async (path) => {
    const schema = `CREATE TABLE v (id INTEGER PRIMARY KEY, e F32_BLOB(3)) RANDOM ROWID;
CREATE INDEX vi ON v (libsql_vector_idx(e));`;
    const { desired, migrations } = generate([schema]);
    connect(path, (connection) => connection.exec(schema));
    await run(executor.adopt!(path, migrations, verify, desired));
    assert.deepEqual(await run(executor.checkpoint(path)), {
      id: 1,
      sha256: migrations[0]!.sha256,
    });
    assert.match(
      (await fail(executor.adopt!(path, migrations, verify))).message,
      /already contains migration history/,
    );
  }),
);

native("compact replays on libSQL and keeps rows, rowids and vector indexes", async () => {
  const schema = `CREATE TABLE r (a TEXT) RANDOM ROWID;
CREATE TABLE v (id INTEGER PRIMARY KEY AUTOINCREMENT, e F32_BLOB(3));
CREATE INDEX vi ON v (libsql_vector_idx(e));
CREATE TRIGGER g AFTER INSERT ON r BEGIN INSERT INTO v (e) VALUES (vector32('[0,0,1]')); END;`;
  const { migrations } = generate([schema]);
  const seed = source(
    2,
    envelope(
      "INSERT INTO r (rowid, a) VALUES (7000000000, 'x'); INSERT INTO v (e) VALUES (vector32('[1,0,0]'));",
    ),
  );
  const baseline = await run(executor.compact!([...migrations, seed]));
  assert.match(baseline, /RANDOM ROWID;/);
  assert.match(baseline, /INSERT INTO "r" \("rowid", "a"\) VALUES \(7000000000,/);
  assert.doesNotMatch(baseline, /_shadow/);
  await withTarget(async (path) => {
    writeFileSync(path, "");
    connect(path, (connection) => {
      connection.exec("BEGIN");
      runScriptBody(connection, baseline, "__uncutsql_migrations");
      connection.exec("COMMIT");
    });
    assert.deepEqual(query(path, "SELECT id FROM vector_top_k('vi', vector32('[1,0,0]'), 1)"), [
      { id: 2 },
    ]);
    assert.deepEqual(query(path, "SELECT name, seq FROM sqlite_sequence"), [{ name: "v", seq: 2 }]);
  });
});

// ---------------------------------------------------------------------------
// The history dialect.

native("the SQLite and libSQL executors refuse each other's history", async () => {
  const { desired, migrations } = generate(["CREATE TABLE a (id INTEGER PRIMARY KEY);"]);
  await withTarget(async (path) => {
    await run(applyMigrations(path, migrations, desired, verify));
    assert.match(
      (await fail(sqliteExecutor.checkpoint(path))).message,
      /dialect or version mismatch/,
    );
  });
  await withTarget(async (path) => {
    await run(sqliteExecutor.apply(path, migrations, desired, verify));
    const failure = await fail(executor.checkpoint(path));
    assert.ok(failure instanceof LibsqlExecutionError);
    assert.match(failure.message, /dialect or version mismatch/);
  });
});
