// Native checks against the dialect's test server (ADR 0010 Decision 7). Every native check of the
// driver lives in this one file so that a test run starts one server (`node --test` runs each file
// in its own process). `UNCUTSQL_MYSQL=off` skips them with their reason; `UNCUTSQL_MYSQL_URL`
// selects an external server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { Console, Effect, Fiber } from "effect";
import type { Connection } from "mysql2/promise";

import { migrationConformance, migrationSource } from "@uncutsql/conformance";
import type { NativeTargets } from "@uncutsql/conformance";
import {
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type {
  DatabaseMigration,
  DatabaseSchema,
  MigrationCheckpoint,
  MigrationSource,
} from "@uncutsql/core";
import {
  canonicalDatabaseSchema,
  dialect,
  fromDatabaseSchema,
  toDatabaseSchema,
} from "@uncutsql/mysql";
import { schemas } from "@uncutsql/mysql/conformance";
import { nativeServer, serverVersion } from "@uncutsql/mysql/native-testing";

import { catalogFingerprint, defaultDatabase } from "../src/catalog.ts";
import {
  checkNameCase,
  openConnection,
  parseTarget,
  readConnectionIdentity,
  sessionSqlMode,
  setUpSession,
  verifyServerVersion,
} from "../src/connection.ts";
import type { MysqlConnection, MysqlSession } from "../src/connection.ts";
import { MysqlExecutionError } from "../src/error.ts";
import { externalMismatches } from "../src/externals.ts";
import { lockName } from "../src/history.ts";
import { StatementHook } from "../src/hook.ts";
import type { StatementEvent } from "../src/hook.ts";
import {
  applyMigrations,
  executor,
  mysqlExecutor,
  mysqlProfile,
  rollbackMigration,
} from "../src/index.ts";
import type { MysqlDriverProfile } from "../src/index.ts";
import { inspectDatabase } from "../src/inspect.ts";
import { externalCheckOptions } from "../src/profile.ts";

const server = nativeServer();

/** A check against the native server, skipped with its reason under `UNCUTSQL_MYSQL=off`. */
const native = (name: string, body: (t: TestContext) => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

/** Runs `body` on a driver connection to a fresh database, closed afterwards. */
const withConnection = <A>(body: (connection: MysqlConnection) => Promise<A>): Promise<A> =>
  server.withTarget(async (target) => {
    const connection = await Effect.runPromise(
      Effect.flatMap(parseTarget(target, {}), openConnection),
    );
    try {
      return await body(connection);
    } finally {
      await connection.close();
    }
  });

/** Runs `body` with global settings changed by `set`, restored afterwards. */
const withGlobals = async <A>(
  names: readonly string[],
  set: string,
  body: () => Promise<A>,
): Promise<A> => {
  const saved = await server.withDatabase(async (client) => {
    const [rows] = await client.query(
      `SELECT ${names.map((name) => `@@GLOBAL.${name} AS ${name}`).join(", ")}`,
    );
    const row = (rows as Record<string, unknown>[])[0]!;
    await client.query(set);
    return row;
  });
  try {
    return await body();
  } finally {
    await server.withDatabase(async (client) => {
      for (const name of names) {
        await client.query(`SET GLOBAL ${name} = ?`, [saved[name]]);
      }
    });
  }
};

native(`the driver accepts the pinned MySQL ${serverVersion}`, async () => {
  const version = await withConnection((connection) =>
    Effect.runPromise(verifyServerVersion(connection)),
  );
  assert.equal(version, serverVersion);
});

native(
  "the session settings hold under a global sql_mode with ANSI_QUOTES and NO_BACKSLASH_ESCAPES",
  async () => {
    await withGlobals(
      ["sql_mode"],
      "SET GLOBAL sql_mode = CONCAT(@@GLOBAL.sql_mode, ',ANSI_QUOTES,NO_BACKSLASH_ESCAPES')",
      () =>
        withConnection(async (connection) => {
          const [before] = await connection.query(
            "SELECT @@SESSION.sql_mode AS mode, CAST(@@SESSION.restrict_fk_on_non_standard_key AS CHAR) AS restrictFk",
          );
          assert.match(String(before?.["mode"]), /ANSI_QUOTES/);
          assert.equal(before?.["restrictFk"], "1");
          await Effect.runPromise(setUpSession(connection));
          const [row] = await connection.query(
            String.raw`SELECT @@SESSION.sql_mode AS mode, @@SESSION.lock_wait_timeout AS lockWait, @@SESSION.foreign_key_checks AS fk, @@SESSION.collation_connection AS coll, CAST(@@SESSION.restrict_fk_on_non_standard_key AS CHAR) AS restrictFk, 'a\'b' AS esc, CHARSET('x') AS cs`,
          );
          assert.deepEqual(
            { ...row },
            {
              coll: "utf8mb4_0900_ai_ci",
              cs: "utf8mb4",
              esc: "a'b",
              fk: 1,
              lockWait: 5,
              mode: sessionSqlMode,
              restrictFk: "1",
            },
          );
        }),
    );
  },
);

native("a lock_wait_timeout configured on the server is kept", async () => {
  await withGlobals(["lock_wait_timeout"], "SET GLOBAL lock_wait_timeout = 50", () =>
    withConnection(async (connection) => {
      await Effect.runPromise(setUpSession(connection));
      const [row] = await connection.query("SELECT @@SESSION.lock_wait_timeout AS lockWait");
      assert.equal(Number(row?.["lockWait"]), 50);
    }),
  );
});

native("lower_case_table_names is read and applied to declared names", async () => {
  await withConnection(async (connection) => {
    const { lowerCaseTableNames: setting } = await Effect.runPromise(
      readConnectionIdentity(connection),
    );
    const [row] = await connection.query("SELECT @@lower_case_table_names AS value");
    assert.equal(setting, Number(row?.["value"]));
    assert.ok([0, 1, 2].includes(setting));
    const exit = await Effect.runPromiseExit(checkNameCase(setting, ["Account"]));
    assert.equal(exit._tag === "Success", setting !== 1);
  });
});

// ---------------------------------------------------------------------------
// Live introspection and the catalog fingerprint (DIA-10-25).

/** A driver session over a harness client, set up as the driver sets up its own. */
const sessionOf = async (client: Connection): Promise<MysqlSession> => {
  const session: MysqlSession = {
    query: async (sql) => {
      const [rows] = await client.query(sql);
      return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
    },
  };
  await Effect.runPromise(setUpSession(session));
  return session;
};

const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (statements) => toDatabaseSchema(statements)));

const databasesOf = (model: DatabaseSchema): string[] =>
  (model.namespaces ?? []).map((namespace) => namespace.name);

/** Runs `sql` on a fresh database, then `body` with a set-up session on it. */
const withSchema = <A>(
  sql: string,
  body: (session: MysqlSession, database: string) => Promise<A>,
): Promise<A> =>
  server.withDatabase(async (client) => {
    if (sql.trim() !== "") {
      await client.query(sql);
    }
    const [rows] = await client.query("SELECT DATABASE() AS db");
    const database = String((rows as Record<string, unknown>[])[0]!["db"]);
    return body(await sessionOf(client), database);
  });

const failureMessage = async (effect: Effect.Effect<unknown, { message: string }>) => {
  const exit = await Effect.runPromiseExit(Effect.flip(effect));
  assert.equal(exit._tag, "Success", "the effect fails");
  return exit._tag === "Success" ? exit.value.message : "";
};

// ---------------------------------------------------------------------------
// ADR 0036 S6-2: DROP TABLE, RENAME TABLE and DROP VIEW as static replay applies them.

native("H2: a view body is checked at CREATE VIEW only (S6-2)", async () => {
  await server.withDatabase(async (client) => {
    await assert.rejects(client.query("CREATE VIEW w AS SELECT x FROM missing"), { errno: 1146 });
    await client.query("CREATE TABLE a (x INT); CREATE VIEW v AS SELECT x FROM a");
    await client.query("RENAME TABLE a TO b");
    await assert.rejects(client.query("SELECT * FROM v"), { errno: 1356 });
    await client.query("RENAME TABLE b TO a");
    await client.query("SELECT * FROM v");
    await client.query("DROP TABLE a");
    await assert.rejects(client.query("SELECT * FROM v"), { errno: 1356 });
    await client.query("DROP VIEW v");
  });
});

native("H6: DROP TABLE of a foreign-key parent is refused (S6-2)", async () => {
  await server.withDatabase(async (client) => {
    const family = (p: string, c: string) =>
      `CREATE TABLE ${p} (id INT PRIMARY KEY); CREATE TABLE ${c} (id INT, FOREIGN KEY (id) REFERENCES ${p} (id))`;
    await client.query(family("p", "c"));
    await assert.rejects(client.query("DROP TABLE p"), { errno: 3730 });
    // All or none, and tables referenced only from within the list go in either order.
    await assert.rejects(client.query("DROP TABLE c, missing"), { errno: 1051 });
    await client.query("DROP TABLE p, c");
    await client.query(family("p", "c"));
    await client.query("DROP TABLE c, p");
    await client.query("CREATE DATABASE s6_other");
    await client.query("CREATE TABLE s6_other.p (id INT PRIMARY KEY)");
    await client.query("CREATE TABLE c (id INT, FOREIGN KEY (id) REFERENCES s6_other.p (id))");
    await assert.rejects(client.query("DROP DATABASE s6_other"), { errno: 3730 });
  });
});

native("a replayed DROP and RENAME script is the live structure (S6-2)", async () => {
  const script = `
    CREATE TABLE a (id INT NOT NULL PRIMARY KEY, x INT, KEY x (x),
      CONSTRAINT a_chk_7 CHECK (x > 0), CONSTRAINT other CHECK (x < 9), CHECK (x <> 5),
      CONSTRAINT own FOREIGN KEY (x) REFERENCES a (id));
    CREATE TABLE b (y INT);
    CREATE TABLE c (a INT, KEY a (a), CONSTRAINT c_a FOREIGN KEY (a) REFERENCES a (id));
    CREATE TABLE gone (z INT);
    CREATE VIEW v AS SELECT y FROM b;
    RENAME TABLE a TO t, b TO a, t TO b;
    RENAME TABLE a TO t, b TO a, t TO b;
    RENAME TABLE a TO r;
    DROP VIEW v;
    DROP TABLE gone`;
  const model = modelOf(script);
  await withSchema(script, async (session) => {
    const live = await Effect.runPromise(inspectDatabase(session, []));
    const diff = await Effect.runPromise(
      diffDatabases(Effect.runSync(canonicalDatabaseSchema(model, live.defaults)), live.schema),
    );
    assert.deepEqual(diff.changes, []);
  });
});

for (const fixture of schemas) {
  test(
    `${fixture.file}: the canonical live model is the canonical desired model`,
    { skip: server.skip },
    async () => {
      const model = modelOf(fixture.text);
      await withSchema(fixture.text, async (session) => {
        const live = await Effect.runPromise(inspectDatabase(session, databasesOf(model)));
        assert.deepEqual(
          live.schema,
          Effect.runSync(canonicalDatabaseSchema(model, live.defaults)),
        );
      });
    },
  );
}

native(
  "USING HASH written to MySQL reads back as the BTREE of the model (ADR 0021, I1)",
  async () => {
    // InnoDB builds a BTREE and keeps no type, which is why the grammar refuses USING HASH.
    const sql =
      "CREATE TABLE t (a INT, b INT, KEY ka (a) USING HASH, UNIQUE KEY ub USING HASH (b))";
    const model = modelOf(
      "CREATE TABLE t (a INT, b INT, KEY ka (a), UNIQUE KEY ub USING BTREE (b))",
    );
    await withSchema(sql, async (session) => {
      const live = await Effect.runPromise(inspectDatabase(session));
      assert.deepEqual(live.schema, Effect.runSync(canonicalDatabaseSchema(model, live.defaults)));
      assert.ok(live.schema.tables[0]!.indexes!.every((index) => index.options === undefined));
    });
  },
);

native("live column types cover the closed list, enum quoting included", async () => {
  const sql = String.raw`CREATE TABLE ty (a TINYINT, b TINYINT UNSIGNED, c MEDIUMINT, d BOOL,
    e DECIMAL(12, 4), f FLOAT, g DOUBLE, h DATE, i YEAR, j TIME(2), k TIMESTAMP(6) NULL,
    l CHAR(3) CHARACTER SET ascii, m VARBINARY(9), n BINARY, o TINYTEXT COLLATE utf8mb4_bin,
    p MEDIUMTEXT, q LONGTEXT CHARACTER SET latin1, r TINYBLOB, s BLOB, t MEDIUMBLOB, u LONGBLOB,
    v ENUM('it''s', 'b\\c', 'x,y', ')'), w SET('a', 'b'), x JSON) COLLATE utf8mb3_bin`;
  const model = modelOf(sql);
  await withSchema(sql, async (session) => {
    const live = await Effect.runPromise(inspectDatabase(session));
    assert.deepEqual(live.schema, Effect.runSync(canonicalDatabaseSchema(model, live.defaults)));
  });
});

native("the defaults are the server's and the connection database's", async () => {
  await withSchema("", async (session, database) => {
    await session.query(`ALTER DATABASE \`${database}\` CHARACTER SET latin1`);
    const live = await Effect.runPromise(inspectDatabase(session));
    const [row] = await session.query(
      "SELECT @@character_set_server AS charset, @@collation_server AS collation",
    );
    assert.deepEqual(live.defaults, {
      connection: { charset: "latin1", collation: "latin1_swedish_ci" },
      server: { charset: row!["charset"], collation: row!["collation"] },
    });
    assert.equal(live.database, database);
  });
});

const unsupportedCases: readonly (readonly [string, string, string])[] = [
  ["CREATE TABLE t (a INT) ENGINE = MyISAM", "MyISAM table", "t"],
  ["CREATE TABLE t (a INT) PARTITION BY HASH (a) PARTITIONS 2", "partitioned table", "t"],
  [
    "CREATE TABLE t (a INT); CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW SET NEW.a = 1",
    "trigger",
    "tr",
  ],
  ["CREATE PROCEDURE pr() SELECT 1", "procedure", "pr"],
  ["CREATE FUNCTION fn() RETURNS INT DETERMINISTIC RETURN 1", "function", "fn"],
  ["CREATE EVENT ev ON SCHEDULE EVERY 1 DAY DISABLE DO SELECT 1", "event", "ev"],
  ["CREATE TABLE t (a TEXT, FULLTEXT INDEX ft (a))", "FULLTEXT index", "t.ft"],
  ["CREATE TABLE t (g POINT NOT NULL SRID 0, SPATIAL INDEX sp (g))", "SPATIAL index", "t.sp"],
  ["CREATE TABLE t (a INT, b INT INVISIBLE)", "invisible column", "t.b"],
  ["CREATE TABLE t (a INT, INDEX ia (a) INVISIBLE)", "invisible index", "t.ia"],
  ["CREATE TABLE t (a INT, CONSTRAINT c CHECK (a > 0) NOT ENFORCED)", "NOT ENFORCED check", "t.c"],
  ["CREATE TABLE t (a BIT(1))", "column type bit(1)", "t.a"],
  ["CREATE TABLE t (a INT(11) ZEROFILL)", "column type int(11) unsigned zerofill", "t.a"],
];

for (const [sql, kind, name] of unsupportedCases) {
  native(`introspection refuses a live ${kind}`, async () => {
    await withSchema(sql, async (session, database) => {
      assert.equal(
        await failureMessage(inspectDatabase(session)),
        `Unsupported live schema object ${kind} ${database}.${name}`,
      );
    });
  });
}

native("introspection ignores unrelated databases and the history tables", async () => {
  const unrelated = `uncutsql_unrelated_${process.pid}`;
  await withSchema(
    `CREATE DATABASE ${unrelated};
     CREATE TABLE ${unrelated}.m (a INT, d INT DEFAULT (a + 1)) ENGINE = MyISAM;
     CREATE VIEW ${unrelated}.v AS SELECT 1 AS one;
     CREATE TABLE __uncutsql_migrations (id INT PRIMARY KEY, at INT DEFAULT (1 + 1));
     CREATE TABLE __uncutsql_progress (id INT PRIMARY KEY CHECK (id > 0));
     CREATE TABLE t (a INT)`,
    async (session) => {
      const live = await Effect.runPromise(inspectDatabase(session));
      assert.deepEqual(
        live.schema,
        Effect.runSync(canonicalDatabaseSchema(modelOf("CREATE TABLE t (a INT)"), live.defaults)),
      );
      assert.deepEqual(await Effect.runPromise(catalogFingerprint(session)), {});
      // Named, the database is introspected.
      assert.match(
        await failureMessage(inspectDatabase(session, [unrelated])),
        /^Unsupported live schema object MyISAM table uncutsql_unrelated_\d+\.m$/,
      );
      assert.ok(
        "view uncutsql_unrelated_" + process.pid + ".v" in
          (await Effect.runPromise(catalogFingerprint(session, [unrelated]))),
      );
    },
  );
});

/** The largest valid fixture, which every inspection statement is timed on. */
const largest = schemas.toSorted((left, right) => right.text.length - left.text.length)[0]!;

native("the fingerprint is stable and relativized to the connection database", async () => {
  const model = modelOf(largest.text);
  const read = (sql: string) =>
    withSchema(sql, async (session, database) => {
      const first = await Effect.runPromise(catalogFingerprint(session, databasesOf(model)));
      const second = await Effect.runPromise(catalogFingerprint(session, databasesOf(model)));
      assert.deepEqual(second, first);
      assert.ok(!JSON.stringify(first).includes(database), "no connection database name");
      return first;
    });
  const sql = `${largest.text}
    CREATE TABLE fp (a INT CHECK (a > 0), b INT AS (a * 2), c VARCHAR(4) DEFAULT ('x'),
      d DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, INDEX ie ((a + 1)))`;
  const first = await read(sql);
  assert.deepEqual(await read(sql), first);
  for (const entry of [
    `check ${defaultDatabase}.fp.fp_chk_1`,
    `generated ${defaultDatabase}.fp.b`,
    `default ${defaultDatabase}.fp.c`,
    `default ${defaultDatabase}.fp.d`,
    `expression ${defaultDatabase}.fp.ie#1`,
    `view ${defaultDatabase}.customer_totals`,
  ]) {
    assert.ok(entry in first, entry);
  }
  // A qualified view naming the connection's tables refers to `<default>`.
  assert.ok(Object.values(first).some((value) => value.includes(`\`${defaultDatabase}\``)));
  // An expression-only change shows in the fingerprint.
  assert.notDeepEqual(await read(sql.replace("(a * 2)", "(a * 3)")), first);
});

native(`per-statement inspection time on ${largest.file}`, async (t) => {
  const model = modelOf(largest.text);
  await withSchema(largest.text, async (session) => {
    const timings = new Map<string, number[]>();
    let phase = "inspect";
    const timed: MysqlSession = {
      query: async (sql) => {
        const start = performance.now();
        const rows = await session.query(sql);
        const label = `${phase}: ${/FROM INFORMATION_SCHEMA\.(\w+)/.exec(sql)?.[1] ?? "defaults"}`;
        timings.set(label, [...(timings.get(label) ?? []), performance.now() - start]);
        return rows;
      },
    };
    const runs = 20;
    for (let run = 0; run < runs; run++) {
      phase = "inspect";
      await Effect.runPromise(inspectDatabase(timed, databasesOf(model)));
      phase = "fingerprint";
      await Effect.runPromise(catalogFingerprint(timed, databasesOf(model)));
    }
    for (const [label, values] of timings) {
      const sorted = values.toSorted((a, b) => a - b);
      t.diagnostic(
        `${label}: median ${sorted[Math.floor(sorted.length / 2)]!.toFixed(2)} ms over ${sorted.length}`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Execution: history and progress tables, the lock, apply, checkpoint and rollback (DIA-10-26).

const targets: NativeTargets = { skip: server.skip, withTarget: server.withTarget };

migrationConformance("MySQL", { dialect, executor, fromDatabaseSchema, schemas, targets });

const encode = (migration: DatabaseMigration, before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(
    Effect.flatMap(dialect.lowerMigration(migration, before, after), dialect.encodeMigration),
  );

/** The up migration between two models, every removal answered `drop`. */
const upMigration = (before: DatabaseSchema, after: DatabaseSchema): DatabaseMigration =>
  Effect.runSync(
    Effect.gen(function* () {
      const pending = yield* prepareMigrationDecisions(before, after);
      const supplied = {
        ...pending,
        decisions: pending.decisions.map((decision) => ({
          ...decision,
          resolution: { action: "drop" as const },
        })),
      };
      const { diff } = yield* resolveMigrationDecisions(before, after, supplied);
      return planDatabaseMigration(diff);
    }),
  );

/** Migration files 1…n from the empty database through each schema, with down SQL. */
const migrationFiles = (steps: readonly string[]) => {
  const models = [{ tables: [] } as DatabaseSchema, ...steps.map(modelOf)];
  const files = steps.map((_, index): MigrationSource => {
    const before = models[index]!;
    const after = models[index + 1]!;
    const up = upMigration(before, after);
    const sql = encode(up, before, after);
    const downPlan = planDownMigration(up);
    return migrationSource({
      down: typeof downPlan === "string" ? { reason: downPlan } : encode(downPlan, after, before),
      id: index + 1,
      up: sql,
    });
  });
  return { files, models };
};

class VerifyError extends Error {}

/** A verifier with the CLI's shape: any structural difference fails with the stage. */
const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(new VerifyError(`Database schema differs (${stage}): ${diff.changes.length}`))
      : Effect.void,
  );

const apply = (
  target: string,
  files: readonly MigrationSource[],
  desired: DatabaseSchema,
  start?: MigrationCheckpoint,
) => Effect.runPromise(applyMigrations(target, files, desired, verify, start));

const applyFailure = async (
  target: string,
  files: readonly MigrationSource[],
  desired: DatabaseSchema,
  start?: MigrationCheckpoint,
) => {
  const error = await Effect.runPromise(
    Effect.flip(applyMigrations(target, files, desired, verify, start)),
  );
  // The driver reports every failure, the verifier's included, as its own error.
  assert.ok(error instanceof MysqlExecutionError, String(error));
  return error;
};

const checkpointOf = (target: string) => Effect.runPromise(executor.checkpoint(target));

type Rows = Record<string, unknown>[];

const rowsOf = async (client: Connection, sql: string): Promise<Rows> =>
  (await client.query(sql))[0] as Rows;

const historyRows = (client: Connection) =>
  rowsOf(
    client,
    "SELECT id, sha256, dialect, format_version, database_json, catalog_json, server_version, applied_at FROM __uncutsql_migrations ORDER BY id",
  );

const tableExists = async (client: Connection, name: string) =>
  (
    await rowsOf(
      client,
      `SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${name}'`,
    )
  )[0]!["n"] === 1;

/** Runs `body` with a harness client on a fresh database and that database's driver target. */
const withTarget = <A>(body: (client: Connection, target: string) => Promise<A>): Promise<A> =>
  server.withDatabase(async (client) => {
    const [row] = await rowsOf(client, "SELECT DATABASE() AS db");
    return body(client, await server.target(String(row!["db"])));
  });

/** The canonical live model and fingerprint of the harness client's database. */
const read = async (client: Connection, databases: readonly string[] = []) => {
  const session = await sessionOf(client);
  const live = await Effect.runPromise(inspectDatabase(session, databases));
  const fingerprint = await Effect.runPromise(catalogFingerprint(session, databases));
  return { fingerprint, live };
};

const steps = [
  "CREATE TABLE t (a INT NOT NULL PRIMARY KEY DEFAULT 1)",
  "CREATE TABLE t (a INT NOT NULL PRIMARY KEY DEFAULT 1); CREATE DATABASE app; CREATE TABLE app.u (b VARCHAR(20))",
  `CREATE TABLE t (a INT NOT NULL PRIMARY KEY DEFAULT 1, c TEXT); CREATE DATABASE app;
   CREATE TABLE app.u (b VARCHAR(20)); CREATE INDEX u_b ON app.u (b); CREATE VIEW app.v AS SELECT b FROM app.u`,
];

test("apply refuses reserved desired names and invalid files before connecting", async () => {
  const reserved = modelOf("CREATE TABLE __uncutsql_other (a INT)");
  const target = "mysql://nobody@localhost:1/none";
  const error = await applyFailure(target, [], reserved);
  assert.match(error.message, /reserves names starting with __uncutsql_/);
  // A temporary name is for migration files only.
  const temporary = modelOf("CREATE TABLE __uncutsql_old_t (a INT)");
  assert.match((await applyFailure(target, [], temporary)).message, /reserves names starting with/);
  const { files, models } = migrationFiles(steps.slice(0, 1));
  const tampered = [{ ...files[0]!, sql: `${files[0]!.sql}\n` }];
  const invalid = await applyFailure(target, tampered, models[1]!);
  assert.equal(invalid.message, "Invalid migration IDs, SQL or checksums");
});

test("the executor has adopt, apply, checkpoint, compact, extract, rollback and the dialect only", () => {
  assert.deepEqual(Object.keys(executor).toSorted(), [
    "adopt",
    "apply",
    "checkpoint",
    "compact",
    "dialect",
    "experimental",
    "extract",
    "name",
    "rollback",
  ]);
  assert.equal(executor.dialect, "mysql");
  // ADR 0040: experimental, accepted as experimentalDriver: "mysql".
  assert.equal(executor.experimental, true);
  assert.equal(executor.name, "mysql");
});

native(
  "apply creates both tables, records history, resumes from a checkpoint and no-ops",
  async () => {
    const { files, models } = migrationFiles(steps);
    await withTarget(async (client, target) => {
      // A read-only checkpoint never creates the tables.
      assert.deepEqual(await checkpointOf(target), { id: 0, sha256: null });
      assert.equal(await tableExists(client, "__uncutsql_migrations"), false);
      assert.equal(await tableExists(client, "__uncutsql_progress"), false);

      assert.deepEqual(await apply(target, files.slice(0, 1), models[1]!), {
        appliedIds: [1],
        lastAppliedId: 1,
      });
      assert.equal(await tableExists(client, "__uncutsql_progress"), true);
      const first = await checkpointOf(target);
      assert.deepEqual(first, { id: 1, sha256: files[0]!.sha256 });
      assert.deepEqual(await apply(target, files.slice(1), models[3]!, first), {
        appliedIds: [2, 3],
        lastAppliedId: 3,
      });
      assert.deepEqual(await apply(target, files, models[3]!), {
        appliedIds: [],
        lastAppliedId: 3,
      });

      const rows = await historyRows(client);
      assert.deepEqual(
        rows.map((row) => [row["id"], row["sha256"], row["dialect"], row["format_version"]]),
        files.map((file) => [file.id, file.sha256, "mysql", 1]),
      );
      const live = await read(client, ["app"]);
      const tip = rows.at(-1)!;
      assert.deepEqual(JSON.parse(String(tip["database_json"])), live.live.schema);
      assert.deepEqual(JSON.parse(String(tip["catalog_json"])), live.fingerprint);
      assert.equal(tip["server_version"], serverVersion);
      assert.ok(tip["applied_at"] instanceof Date);
      assert.deepEqual(
        live.live.schema,
        Effect.runSync(canonicalDatabaseSchema(models[3]!, live.live.defaults)),
      );
      assert.deepEqual(await rowsOf(client, "SELECT * FROM __uncutsql_progress"), []);
    });
  },
);

const historyDdl = `CREATE TABLE __uncutsql_migrations (
  id INT NOT NULL PRIMARY KEY CHECK (id > 0),
  sha256 CHAR(64) NOT NULL,
  dialect VARCHAR(64) NOT NULL,
  format_version INT NOT NULL,
  database_json LONGTEXT NOT NULL,
  catalog_json LONGTEXT NOT NULL,
  server_version VARCHAR(64) NOT NULL,
  applied_at DATETIME(6) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`;

const progressDdl = `CREATE TABLE __uncutsql_progress (
  id INT NOT NULL PRIMARY KEY,
  sha256 CHAR(64) NOT NULL,
  direction VARCHAR(4) NOT NULL,
  statements_total INT NOT NULL,
  statements_done INT NOT NULL,
  database_json LONGTEXT NOT NULL,
  catalog_json LONGTEXT NOT NULL,
  last_error TEXT NULL,
  updated_at DATETIME(6) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`;

native("the history and progress tables are validated; malformed ones are rejected", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  const cases: readonly (readonly [string, RegExp])[] = [
    [
      "CREATE VIEW __uncutsql_migrations AS SELECT 1 AS id",
      /^The reserved applied-history name __uncutsql_migrations is not a table$/,
    ],
    [
      historyDdl.replace(",\n  applied_at DATETIME(6) NOT NULL", ""),
      /^Unrecognized applied-history table format$/,
    ],
    [historyDdl.replace("DATETIME(6)", "DATETIME"), /^Unrecognized applied-history table format$/],
    [
      historyDdl.replace("COLLATE=utf8mb4_bin", "COLLATE=utf8mb4_0900_ai_ci"),
      /^Unrecognized applied-history table format$/,
    ],
    [
      progressDdl.replace("last_error TEXT NULL", "last_error TEXT NOT NULL"),
      /^Unrecognized migration-progress table format$/,
    ],
    [
      "CREATE VIEW __uncutsql_progress AS SELECT 1 AS id",
      /^The reserved migration-progress name __uncutsql_progress is not a table$/,
    ],
  ];
  for (const [setup, message] of cases) {
    await withTarget(async (client, target) => {
      await client.query(setup);
      assert.match((await applyFailure(target, files, models[1]!)).message, message, setup);
      assert.match(
        (await Effect.runPromise(Effect.flip(executor.checkpoint(target)))).message,
        message,
      );
    });
  }
  // Tables created as the driver creates them are accepted.
  await withTarget(async (client, target) => {
    await client.query(historyDdl);
    await client.query(progressDdl);
    assert.deepEqual(await checkpointOf(target), { id: 0, sha256: null });
    assert.deepEqual((await apply(target, files, models[1]!)).appliedIds, [1]);
  });
  for (const update of ["dialect = 'postgresql'", "format_version = 2", "sha256 = 'x'"]) {
    await withTarget(async (client, target) => {
      await apply(target, files, models[1]!);
      await client.query(`UPDATE __uncutsql_migrations SET ${update}`);
      assert.match(
        (await applyFailure(target, files, models[1]!)).message,
        /^Applied migration history is not a matching prefix/,
        update,
      );
    });
  }
});

native("a failing statement names it, and earlier files stay committed", async () => {
  const { files, models } = migrationFiles([
    "CREATE TABLE t (a INT)",
    "CREATE TABLE t (a INT); CREATE TABLE u (b INT)",
    "CREATE TABLE t (a INT, CONSTRAINT positive CHECK (a > 0)); CREATE TABLE u (b INT); CREATE TABLE w (c INT)",
  ]);
  await withTarget(async (client, target) => {
    await apply(target, files.slice(0, 1), models[1]!);
    await client.query("INSERT INTO t VALUES (-1)");
    const error = await applyFailure(target, files, models[3]!);
    assert.match(
      error.message,
      /^Migration 3 stopped at statement \d of 2 \(ALTER TABLE `?t`? ADD/,
    );
    assert.match(error.message, /Check constraint 'positive' is violated/);
    assert.match(error.message, / Migration 2 was committed before this failure\.$/);
    assert.equal(error.migrationId, 3);
    assert.deepEqual(error.appliedIds, [2]);
    assert.equal(error.statementCount, 2);
    assert.ok(error.statementNumber !== undefined);
    assert.equal(await tableExists(client, "u"), true);
    assert.deepEqual(await checkpointOf(target), { id: 2, sha256: files[1]!.sha256 });
    // Nothing of file 3 is recorded; its progress row holds the error.
    const [progress] = await rowsOf(
      client,
      "SELECT id, direction, statements_done, statements_total, last_error FROM __uncutsql_progress",
    );
    assert.equal(progress!["id"], 3);
    assert.equal(progress!["direction"], "up");
    assert.equal(progress!["statements_done"], error.statementNumber! - 1);
    assert.match(String(progress!["last_error"]), /Check constraint 'positive' is violated/);
    // Once the data is fixed, the next run resumes the file.
    await client.query("DELETE FROM t");
    assert.deepEqual(await apply(target, files, models[3]!), { appliedIds: [3], lastAppliedId: 3 });
    assert.deepEqual(await rowsOf(client, "SELECT * FROM __uncutsql_progress"), []);
  });
});

// ---------------------------------------------------------------------------
// Partial failure and resumption (DIA-10-27, ADR 0010 Decision 8, partial-failure tests 1–5).

const source = (id: number, sql: string): MigrationSource =>
  migrationSource({ down: { reason: "Fixture has no rollback SQL." }, id, up: sql });

/** Applies with the test hook ending the connection at `point` of statement `statement`. */
const applyStopped = (
  target: string,
  files: readonly MigrationSource[],
  desired: DatabaseSchema,
  stop: StatementEvent,
) =>
  Effect.runPromise(
    Effect.flip(
      applyMigrations(target, files, desired, verify).pipe(
        Effect.provideService(
          StatementHook,
          (event) =>
            event.migrationId === stop.migrationId &&
            event.statement === stop.statement &&
            event.point === stop.point,
        ),
      ),
    ),
  );

const progressRow = async (client: Connection) =>
  (
    await rowsOf(
      client,
      "SELECT id, sha256, direction, statements_done, statements_total, database_json, catalog_json, last_error FROM __uncutsql_progress",
    )
  )[0];

test("the test hook is not exported from the package entry", async () => {
  const entry = await import("@uncutsql/mysql-driver");
  assert.ok(!("StatementHook" in entry));
});

const partial = {
  desired: modelOf(
    "CREATE TABLE t (a INT, c INT); CREATE TABLE z (a INT); CREATE TABLE u (b INT); CREATE TABLE w (d INT)",
  ),
  first: source(1, "CREATE TABLE t (a INT);\nCREATE TABLE z (a INT)"),
  firstModel: modelOf("CREATE TABLE t (a INT); CREATE TABLE z (a INT)"),
  // Each statement fails if it runs twice.
  second: source(
    2,
    "CREATE TABLE u (b INT);\nALTER TABLE t ADD COLUMN c INT;\nCREATE TABLE w (d INT)",
  ),
};

native("partial failure 1: a data-dependent stop resumes at the failed statement", async () => {
  const first = source(1, "CREATE TABLE t (a INT)");
  const second = source(
    2,
    "CREATE TABLE u (b INT);\nALTER TABLE t ADD UNIQUE KEY a (a);\nALTER TABLE t ADD COLUMN c INT",
  );
  const desired = modelOf(
    "CREATE TABLE t (a INT, c INT, UNIQUE KEY a (a)); CREATE TABLE u (b INT)",
  );
  await withTarget(async (client, target) => {
    await apply(target, [first], modelOf("CREATE TABLE t (a INT)"));
    await client.query("INSERT INTO t VALUES (1), (1)");
    const error = await applyFailure(target, [first, second], desired);
    const message =
      "Migration 2 stopped at statement 2 of 3 (ALTER TABLE t ADD UNIQUE KEY a (a)): Duplicate entry '1' for key 't.a'. Statement 1 is committed, because MySQL commits each DDL statement. Fix the cause, then run apply again to resume at statement 2.";
    assert.equal(error.message, message);
    assert.deepEqual(
      [error.migrationId, error.statementNumber, error.statementCount, error.appliedIds],
      [2, 2, 3, []],
    );
    assert.deepEqual(await checkpointOf(target), { id: 1, sha256: first.sha256 });
    const row = await progressRow(client);
    assert.deepEqual(
      [row!["id"], row!["sha256"], row!["direction"], row!["statements_done"], row!["last_error"]],
      [2, second.sha256, "up", 1, message],
    );
    const live = await read(client);
    assert.deepEqual(JSON.parse(String(row!["database_json"])), live.live.schema);
    assert.deepEqual(JSON.parse(String(row!["catalog_json"])), live.fingerprint);
    // A partial up is completed forward only.
    const rollback = await Effect.runPromise(
      Effect.flip(
        rollbackMigration(target, [first], { tables: [] }, verify, { id: 1, sha256: first.sha256 }),
      ),
    );
    assert.equal(
      rollback.message,
      "Migration 2 is partly applied (statement 1 of 3); run apply to complete it before rolling back",
    );
    // Statement 1 would fail if it ran again.
    await client.query("DELETE FROM t LIMIT 1");
    assert.deepEqual(await apply(target, [first, second], desired), {
      appliedIds: [2],
      lastAppliedId: 2,
    });
    assert.equal(await progressRow(client), undefined);
    assert.deepEqual(
      (await historyRows(client)).map((history) => history["id"]),
      [1, 2],
    );
  });
});

native("partial failure 2: earlier files of the run stay committed and are listed", async () => {
  const files = [
    source(1, "CREATE TABLE t (a INT)"),
    source(2, "CREATE TABLE u (b INT)"),
    source(3, "CREATE TABLE w (c INT);\nCREATE VIEW v AS SELECT missing FROM w"),
  ];
  await withTarget(async (client, target) => {
    const error = await applyFailure(target, files, modelOf("CREATE TABLE t (a INT)"));
    assert.match(
      error.message,
      /^Migration 3 stopped at statement 2 of 2 \(CREATE VIEW v AS SELECT missing FROM w\): Unknown column 'missing' in 'field list'\. Statement 1 is committed, because MySQL commits each DDL statement\. Fix the cause, then run apply again to resume at statement 2\. Migrations 1, 2 were committed before this failure\.$/,
    );
    assert.deepEqual(error.appliedIds, [1, 2]);
    assert.deepEqual(await checkpointOf(target), { id: 2, sha256: files[1]!.sha256 });
    assert.equal((await progressRow(client))!["statements_done"], 1);
  });
});

for (const statement of [1, 2]) {
  for (const point of ["after", "before"] as const) {
    native(
      `partial failure 3: a lost progress update ${point} statement ${statement} resumes`,
      async () => {
        const { desired, first, firstModel, second } = partial;
        await withTarget(async (client, target) => {
          await apply(target, [first], firstModel);
          await applyStopped(target, [first, second], desired, {
            migrationId: 2,
            point,
            statement,
          });
          assert.deepEqual(await checkpointOf(target), { id: 1, sha256: first.sha256 });
          assert.equal((await progressRow(client))!["statements_done"], statement - 1);
          // After: case 2 records the statement; before: case 1 runs it.
          assert.deepEqual(await apply(target, [first, second], desired), {
            appliedIds: [2],
            lastAppliedId: 2,
          });
          assert.equal(await progressRow(client), undefined);
          const live = await read(client);
          assert.deepEqual(
            live.live.schema,
            Effect.runSync(canonicalDatabaseSchema(desired, live.live.defaults)),
          );
        });
      },
    );
  }
}

native("partial failure 4: drift on an unrelated table during a stop is refused", async () => {
  const { desired, first, firstModel, second } = partial;
  await withTarget(async (client, target) => {
    await apply(target, [first], firstModel);
    await applyStopped(target, [first, second], desired, {
      migrationId: 2,
      point: "after",
      statement: 2,
    });
    await client.query("ALTER TABLE z ADD COLUMN extra INT");
    assert.equal(
      (await applyFailure(target, [first, second], desired)).message,
      `Migration 2 stopped after statement 1 of 3, and the database differs from the recorded state beyond statement 2: table ${defaultDatabase}.z. Restore those objects, then run apply again.`,
    );
    assert.equal((await progressRow(client))!["statements_done"], 1);
    await client.query("ALTER TABLE z DROP COLUMN extra");
    assert.deepEqual((await apply(target, [first, second], desired)).appliedIds, [2]);
  });
});

native("partial failure 5: a partly applied file whose checksum changed is refused", async () => {
  const { desired, first, firstModel, second } = partial;
  const changed = source(2, second.sql.replace("w (d INT)", "w (d BIGINT)"));
  await withTarget(async (client, target) => {
    await apply(target, [first], firstModel);
    await applyStopped(target, [first, second], desired, {
      migrationId: 2,
      point: "before",
      statement: 2,
    });
    assert.equal(
      (await applyFailure(target, [first, changed], desired)).message,
      `Migration 2 was partly applied from a different file; restore the file with checksum ${second.sha256}`,
    );
    assert.deepEqual(await checkpointOf(target), { id: 1, sha256: first.sha256 });
    assert.equal((await progressRow(client))!["statements_done"], 1);
  });
});

// Partial-failure tests 6–9 (DIA-10-28).

const rollback = (target: string, file: MigrationSource, desired: DatabaseSchema) =>
  rollbackMigration(target, [file], desired, verify, { id: file.id, sha256: file.sha256 });

native(
  "partial failure 6: a partial migration is completed in its own direction only",
  async () => {
    const { desired, first, firstModel, second } = partial;
    await withTarget(async (_client, target) => {
      await apply(target, [first], firstModel);
      await applyStopped(target, [first, second], desired, {
        migrationId: 2,
        point: "before",
        statement: 3,
      });
      const refused = await Effect.runPromise(
        Effect.flip(
          rollbackMigration(target, [first], { tables: [] }, verify, {
            id: 1,
            sha256: first.sha256,
          }),
        ),
      );
      assert.equal(
        refused.message,
        "Migration 2 is partly applied (statements 1–2 of 3); run apply to complete it before rolling back",
      );
    });

    // A down that re-adds a UNIQUE key over duplicates stops at its second statement.
    const one = source(1, "CREATE TABLE t (a INT, UNIQUE KEY a (a))");
    const two = migrationSource({
      down: "DROP TABLE u;\nALTER TABLE t ADD UNIQUE KEY a (a)",
      id: 2,
      up: "ALTER TABLE t DROP INDEX a;\nCREATE TABLE u (b INT)",
    });
    const oneModel = modelOf("CREATE TABLE t (a INT, UNIQUE KEY a (a))");
    const twoModel = modelOf("CREATE TABLE t (a INT); CREATE TABLE u (b INT)");
    await withTarget(async (client, target) => {
      await apply(target, [one, two], twoModel);
      await client.query("INSERT INTO t VALUES (1), (1)");
      const stopped = await Effect.runPromise(Effect.flip(rollback(target, two, oneModel)));
      const message =
        "The rollback of migration 2 stopped at statement 2 of 2 (ALTER TABLE t ADD UNIQUE KEY a (a)): Duplicate entry '1' for key 't.a'. Statement 1 is committed, because MySQL commits each DDL statement. Fix the cause, then run down again to resume at statement 2.";
      assert.equal(stopped.message, message);
      assert.deepEqual(await checkpointOf(target), { id: 2, sha256: two.sha256 });
      const row = await progressRow(client);
      assert.deepEqual(
        [row!["id"], row!["direction"], row!["statements_done"], row!["last_error"]],
        [2, "down", 1, message],
      );
      assert.equal(
        (await applyFailure(target, [one, two], twoModel)).message,
        "The rollback of migration 2 stopped at statement 2 of 2; run down again to complete it",
      );
      await client.query("DELETE FROM t LIMIT 1");
      // Statement 1 (DROP TABLE u) would fail if it ran again.
      assert.deepEqual(await Effect.runPromise(rollback(target, two, oneModel)), {
        appliedIds: [],
        lastAppliedId: 1,
        rolledBackId: 2,
      });
      assert.equal(await progressRow(client), undefined);
      assert.deepEqual(await checkpointOf(target), { id: 1, sha256: one.sha256 });
      const live = await read(client);
      assert.deepEqual(
        live.live.schema,
        Effect.runSync(canonicalDatabaseSchema(oneModel, live.live.defaults)),
      );
    });
  },
);

/** The executor's effect with `hook` as the test hook. */
const applyHooked = (
  target: string,
  files: readonly MigrationSource[],
  desired: DatabaseSchema,
  hook: (event: StatementEvent) => Promise<boolean>,
) =>
  applyMigrations(target, files, desired, verify).pipe(Effect.provideService(StatementHook, hook));

native("partial failure 7: a failed final verification leaves the file unrecorded", async () => {
  const file = source(1, "CREATE TABLE t (a INT)");
  const desired = modelOf("CREATE TABLE t (a INT)");
  await withTarget(async (client, target) => {
    // Drift after the last statement, before its verification.
    const error = await Effect.runPromise(
      Effect.flip(
        applyHooked(target, [file], desired, async (event) => {
          if (event.point === "after") {
            await client.query("CREATE TABLE extra (x INT)");
          }
          return false;
        }),
      ),
    );
    assert.equal(error.message, "Database schema differs (desired): 1");
    assert.deepEqual(await checkpointOf(target), { id: 0, sha256: null });
    const row = await progressRow(client);
    assert.deepEqual(
      [row!["statements_done"], row!["statements_total"], row!["last_error"]],
      [1, 1, error.message],
    );
    // A later apply verifies again.
    assert.equal((await applyFailure(target, [file], desired)).message, error.message);
    assert.equal((await progressRow(client))!["statements_done"], 1);
    await client.query("DROP TABLE extra");
    assert.deepEqual(await apply(target, [file], desired), { appliedIds: [1], lastAppliedId: 1 });
    assert.equal(await progressRow(client), undefined);
  });
});

native(
  "partial failure 8: a failed guard removes the earlier guards and records nothing",
  async () => {
    const first = source(1, "CREATE TABLE a (x INT);\nCREATE TABLE b (k INT, note INT)");
    const firstModel = modelOf("CREATE TABLE a (x INT); CREATE TABLE b (k INT, note INT)");
    const second = source(
      2,
      [
        "ALTER TABLE `a` ADD CONSTRAINT `__uncutsql_guard_1` CHECK (FALSE)",
        "ALTER TABLE `b` ADD CONSTRAINT `__uncutsql_guard_2` CHECK (`note` IS NULL)",
        "DROP TABLE `a`",
        "ALTER TABLE `b` DROP COLUMN `note`",
      ].join(";\n"),
    );
    const desired = modelOf("CREATE TABLE b (k INT)");
    const guardChecks = (client: Connection) =>
      rowsOf(
        client,
        "SELECT CONSTRAINT_NAME AS name FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('a', 'b')",
      );
    await withTarget(async (client, target) => {
      await apply(target, [first], firstModel);
      await client.query("INSERT INTO b VALUES (1, 5)");
      const error = await applyFailure(target, [first, second], desired);
      assert.equal(error.message, "drop_if_empty: `b` contains data. Nothing was applied");
      assert.deepEqual(await guardChecks(client), []);
      assert.equal(await progressRow(client), undefined);
      assert.deepEqual(await checkpointOf(target), { id: 1, sha256: first.sha256 });
      const live = await read(client);
      assert.deepEqual(
        live.live.schema,
        Effect.runSync(canonicalDatabaseSchema(firstModel, live.live.defaults)),
      );

      // Once the column is empty, the guarded drops succeed; a write between guard and drop that
      // would put data back is refused.
      await client.query("UPDATE b SET note = NULL");
      const refused: string[] = [];
      const result = await Effect.runPromise(
        applyHooked(target, [first, second], desired, async (event) => {
          if (event.migrationId === 2 && event.point === "after" && event.statement === 2) {
            for (const insert of ["INSERT INTO a VALUES (1)", "INSERT INTO b VALUES (2, 1)"]) {
              await client.query(insert).catch((cause: unknown) => {
                refused.push(String((cause as Error).message));
              });
            }
          }
          return false;
        }),
      );
      assert.deepEqual(result.appliedIds, [2]);
      assert.deepEqual(refused, [
        "Check constraint '__uncutsql_guard_1' is violated.",
        "Check constraint '__uncutsql_guard_2' is violated.",
      ]);
      assert.equal(await tableExists(client, "a"), false);
      assert.deepEqual(await guardChecks(client), []);
    });
  },
);

native(
  "type-change guard: a failed guard removes the earlier guards and records nothing",
  async () => {
    const first = source(1, "CREATE TABLE a (x INT);\nCREATE TABLE b (k INT, note VARCHAR(10))");
    const firstModel = modelOf("CREATE TABLE a (x INT); CREATE TABLE b (k INT, note VARCHAR(10))");
    const second = source(
      2,
      [
        "ALTER TABLE `a` ADD CONSTRAINT `__uncutsql_guard_1` CHECK (`x` IS NULL OR `x` >= 0)",
        "ALTER TABLE `b` ADD CONSTRAINT `__uncutsql_guard_2` CHECK (`note` <> 'bad')",
        "ALTER TABLE `b` DROP CHECK `__uncutsql_guard_2`, MODIFY `note` INT",
        "ALTER TABLE `a` DROP CHECK `__uncutsql_guard_1`, MODIFY `x` BIGINT",
      ].join(";\n"),
    );
    const desired = modelOf("CREATE TABLE a (x BIGINT); CREATE TABLE b (k INT, note INT)");
    const checks = (client: Connection) =>
      rowsOf(
        client,
        "SELECT CONSTRAINT_NAME AS name FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('a', 'b') AND CONSTRAINT_TYPE = 'CHECK'",
      );
    await withTarget(async (client, target) => {
      await apply(target, [first], firstModel);
      await client.query("INSERT INTO a VALUES (1)");
      await client.query("INSERT INTO b VALUES (1, 'bad')");
      const error = await applyFailure(target, [first, second], desired);
      assert.equal(
        error.message,
        "type change: `b` has values that the conversion refuses or would alter (ALTER TABLE `b` ADD CONSTRAINT `__uncutsql_guard_2` CHECK (`note` <> 'bad')). Nothing was applied",
      );
      assert.deepEqual(await checks(client), []);
      assert.equal(await progressRow(client), undefined);
      assert.deepEqual(await checkpointOf(target), { id: 1, sha256: first.sha256 });
      assert.deepEqual(
        (await rowsOf(client, "SELECT note FROM b")).map((row) => row["note"]),
        ["bad"],
      );

      // Once the row is fixed, the same file applies.
      await client.query("UPDATE b SET note = '5'");
      assert.deepEqual(await apply(target, [first, second], desired), {
        appliedIds: [2],
        lastAppliedId: 2,
      });
      assert.deepEqual(await checks(client), []);
    });
  },
);

native("guard: the profile's error number and drop form handle a failed guard", async () => {
  const first = source(1, "CREATE TABLE a (x INT);\nCREATE TABLE b (k INT, note INT)");
  const firstModel = modelOf("CREATE TABLE a (x INT); CREATE TABLE b (k INT, note INT)");
  const second = source(
    2,
    [
      "ALTER TABLE `a` ADD CONSTRAINT `__uncutsql_guard_1` CHECK (FALSE)",
      "ALTER TABLE `b` ADD CONSTRAINT `__uncutsql_guard_2` CHECK (`note` IS NULL)",
      "DROP TABLE `a`",
      "ALTER TABLE `b` DROP COLUMN `note`",
    ].join(";\n"),
  );
  const desired = modelOf("CREATE TABLE b (k INT)");
  const run = (guard: MysqlDriverProfile["guard"], target: string) =>
    Effect.runPromise(
      Effect.flip(
        mysqlExecutor({ ...mysqlProfile, guard }).apply(target, [first, second], desired, verify),
      ),
    );
  await withTarget(async (client, target) => {
    await apply(target, [first], firstModel);
    await client.query("INSERT INTO b VALUES (1, 5)");
    // `DROP CONSTRAINT` removes the first guard.
    assert.equal(
      (await run({ drop: "dropConstraint", violationErrno: 3819 }, target)).message,
      "drop_if_empty: `b` contains data. Nothing was applied",
    );
    assert.equal(await progressRow(client), undefined);
    // Another error number is a stopped statement, and the first guard stays.
    assert.match(
      (await run({ drop: "dropCheck", violationErrno: 1 }, target)).message,
      /^Migration 2 stopped at statement 2 of 4 /,
    );
    assert.equal((await progressRow(client))!["statements_done"], 1);
    const checks = await rowsOf(
      client,
      "SELECT CONSTRAINT_NAME AS name FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'a'",
    );
    assert.deepEqual(
      checks.map((row) => row["name"]),
      ["__uncutsql_guard_1"],
    );
  });
});

native("partial failure 9: a run waits on the lock of a session running a statement", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  await withTarget(async (client, target) => {
    const [row] = await rowsOf(
      client,
      "SELECT DATABASE() AS db, @@GLOBAL.lower_case_table_names AS lctn",
    );
    const name = lockName(String(row!["db"]), Number(row!["lctn"]));
    await client.query(`SELECT GET_LOCK('${name}', 0)`);
    const started = performance.now();
    let released = 0;
    const sleeping = client
      .query("DO SLEEP(2)")
      .then(() => client.query(`SELECT RELEASE_LOCK('${name}')`))
      .then(() => {
        released = performance.now();
      });
    let applied = 0;
    const run = apply(target, files, models[1]!).then((result) => {
      applied = performance.now();
      return result;
    });
    const [, result] = await Promise.all([sleeping, run]);
    assert.deepEqual(result.appliedIds, [1]);
    assert.ok(released - started >= 1900, "the holding session slept about 2 s");
    assert.ok(applied >= released, "the run proceeded once the lock was released");
  });
});

native("rollback undoes the latest migration, down to the empty database", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 2));
  await withTarget(async (client, target) => {
    const empty = await read(client, ["app"]);
    await apply(target, files, models[2]!);
    const rollback = async (start: MigrationCheckpoint, file: MigrationSource) =>
      Effect.runPromise(rollbackMigration(target, [file], models[0]!, verify, start));
    assert.deepEqual(await rollback(await checkpointOf(target), files[1]!), {
      appliedIds: [],
      lastAppliedId: 1,
      rolledBackId: 2,
    });
    const middle = await read(client, ["app"]);
    assert.deepEqual(
      middle.live.schema,
      Effect.runSync(canonicalDatabaseSchema(models[1]!, middle.live.defaults)),
    );
    assert.deepEqual(await rollback(await checkpointOf(target), files[0]!), {
      appliedIds: [],
      lastAppliedId: 0,
      rolledBackId: 1,
    });
    assert.deepEqual(await read(client, ["app"]), empty);
    assert.deepEqual(await checkpointOf(target), { id: 0, sha256: null });
    assert.deepEqual(await historyRows(client), []);
    assert.deepEqual(await rowsOf(client, "SELECT * FROM __uncutsql_progress"), []);
  });
});

native(
  "drift: structural through verifySchema, expression-only through the fingerprint",
  async () => {
    const { files, models } = migrationFiles(steps.slice(0, 2));
    await withTarget(async (client, target) => {
      await apply(target, files.slice(0, 1), models[1]!);
      await client.query("ALTER TABLE t ADD COLUMN extra INT");
      const structural = await applyFailure(target, files, models[2]!);
      assert.equal(structural.message, "Database schema differs (applied): 1");
      await client.query("ALTER TABLE t DROP COLUMN extra");
      await client.query("ALTER TABLE t ALTER COLUMN a SET DEFAULT 2");
      const expression = await applyFailure(target, files, models[2]!);
      assert.equal(
        expression.message,
        `Database catalog differs from the last applied migration: default ${defaultDatabase}.t.a`,
      );
      await client.query("UPDATE __uncutsql_migrations SET server_version = '8.4.0'");
      assert.equal(
        (await applyFailure(target, files, models[2]!)).message,
        `Database catalog differs from the last applied migration: default ${defaultDatabase}.t.a. The server changed from MySQL 8.4.0 to ${serverVersion}: a server upgrade can change catalog text without a schema change`,
      );
      assert.deepEqual(await checkpointOf(target), { id: 1, sha256: files[0]!.sha256 });
    });
  },
);

native(
  "view characteristics: replaced on change, introspected without drift, drift detected",
  async () => {
    // ADR 0021 Decisions 4 and 5 (probes V2, V4).
    const table = "CREATE TABLE items (id INT PRIMARY KEY, qty INT NOT NULL)";
    const view = (head: string, tail: string) =>
      `${table}; ${head} VIEW positive AS SELECT id, qty FROM items WHERE qty > 0${tail}`;
    const { files, models } = migrationFiles([
      view("CREATE", ""),
      view("CREATE SQL SECURITY INVOKER", " WITH LOCAL CHECK OPTION"),
      view("CREATE SQL SECURITY DEFINER", " WITH CHECK OPTION"),
    ]);
    assert.match(
      files[1]!.sql,
      /DROP VIEW positive;\nCREATE SQL SECURITY INVOKER VIEW positive AS .* WITH LOCAL CHECK OPTION;/,
    );
    assert.match(files[2]!.sql, /\nCREATE VIEW positive AS .* WITH CASCADED CHECK OPTION;/);
    await withTarget(async (client, target) => {
      for (let step = 1; step <= files.length; step++) {
        await apply(target, files.slice(0, step), models[step]!);
        const { live } = await read(client);
        assert.deepEqual(
          live.schema,
          Effect.runSync(canonicalDatabaseSchema(models[step]!, live.defaults)),
          `${step}`,
        );
      }
      // ALTER VIEW resets the characteristics it does not write (V4).
      await client.query("ALTER VIEW positive AS SELECT id, qty FROM items WHERE qty > 0");
      assert.match(
        (await applyFailure(target, files, models[3]!)).message,
        /^Database schema differs/,
      );
    });
  },
);

native("an untracked nonempty database is refused", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 2));
  const refusal =
    "Refusing to apply to a nonempty database without migration history. Use adopt <database> <migration-number> to verify it and initialize its history, or apply to an empty database.";
  for (const setup of ["CREATE TABLE x (a INT)", "CREATE VIEW x AS SELECT 1 AS one"]) {
    await withTarget(async (client, target) => {
      await client.query(setup);
      assert.equal((await applyFailure(target, files, models[2]!)).message, refusal);
      assert.equal(await tableExists(client, "__uncutsql_migrations"), false);
      assert.equal(await tableExists(client, "__uncutsql_progress"), false);
    });
  }
  // A declared database that already exists.
  await withTarget(async (client, target) => {
    await client.query("CREATE DATABASE app");
    assert.equal(
      (await applyFailure(target, files, models[2]!)).message,
      "uncutsql creates the databases it declares; app already exists",
    );
    assert.equal(await tableExists(client, "__uncutsql_migrations"), false);
  });
  // A declared database equal to the connection's database.
  await withTarget(async (client, target) => {
    const [row] = await rowsOf(client, "SELECT DATABASE() AS db");
    const own = String(row!["db"]);
    const model = modelOf(`CREATE DATABASE ${own}`);
    const file = migrationFiles([`CREATE DATABASE ${own}`]).files;
    assert.equal(
      (await applyFailure(target, file, model)).message,
      `uncutsql creates the databases it declares; ${own} already exists`,
    );
  });
});

native(
  "a migration with a backslash in a default applies under a global sql_mode with ANSI_QUOTES and NO_BACKSLASH_ESCAPES",
  async () => {
    const schema = String.raw`CREATE TABLE t (a VARCHAR(10) NOT NULL DEFAULT 'a\\b''c')`;
    const { files, models } = migrationFiles([schema]);
    await withGlobals(
      ["sql_mode"],
      "SET GLOBAL sql_mode = CONCAT(@@GLOBAL.sql_mode, ',ANSI_QUOTES,NO_BACKSLASH_ESCAPES')",
      () =>
        withTarget(async (client, target) => {
          assert.deepEqual((await apply(target, files, models[1]!)).appliedIds, [1]);
          const [row] = await rowsOf(
            client,
            "SELECT COLUMN_DEFAULT AS dflt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 't'",
          );
          assert.equal(row!["dflt"], String.raw`a\b'c`);
          // The no-op run verifies the recorded fingerprint and the desired model again.
          assert.deepEqual((await apply(target, files, models[1]!)).appliedIds, []);
        }),
    );
  },
);

// ---------------------------------------------------------------------------
// Waiting for the migration lock (ADR 0039).

type Client = Connection;
const profile = mysqlProfile;
const timeLimit = { hold: 3500, name: "max_execution_time", value: 2000 };
const driverEntry = new URL("../src/index.ts", import.meta.url).href;

const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));

const until = async (what: string, condition: () => Promise<boolean>) => {
  const deadline = performance.now() + 15_000;
  while (!(await condition())) {
    assert.ok(performance.now() < deadline, `timed out waiting until ${what}`);
    await sleep(50);
  }
};

const waitingMessage = (database: string) =>
  `Waiting for the migration lock of database ${database}: another uncutsql run, or a statement of an interrupted run, holds it.`;

/** An `onLockWait` that keeps its messages; `reported` resolves at the first one. */
const lockWaits = () => {
  const messages: string[] = [];
  let report = () => {};
  const reported = new Promise<void>((resolve) => {
    report = resolve;
  });
  const onLockWait = (message: string) =>
    Effect.sync(() => {
      messages.push(message);
      report();
    });
  return { messages, onLockWait, reported };
};

const lockOf = async (client: Client) => {
  const [row] = await rowsOf(
    client,
    "SELECT DATABASE() AS db, @@GLOBAL.lower_case_table_names AS lctn",
  );
  const database = String(row!["db"]);
  return { database, name: lockName(database, Number(row!["lctn"])) };
};

/** Takes the migration lock of the client's database in the client's session. */
const holdLock = async (client: Client) => {
  const lock = await lockOf(client);
  const [held] = await rowsOf(client, `SELECT GET_LOCK('${lock.name}', 0) AS held`);
  assert.equal(Number(held!["held"]), 1);
  return {
    ...lock,
    release: () => client.query(`SELECT RELEASE_LOCK('${lock.name}')`),
  };
};

const lockIsFree = async (client: Client, name: string) =>
  (await rowsOf(client, `SELECT IS_USED_LOCK('${name}') AS owner`))[0]!["owner"] === null;

/** Other sessions of the client's database whose current statement matches `condition`. */
const sessions = async (client: Client, condition: string) =>
  Number(
    (
      await rowsOf(
        client,
        `SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.PROCESSLIST
         WHERE DB = DATABASE() AND ID <> CONNECTION_ID() AND ${condition}`,
      )
    )[0]!["n"],
  );

const waitingOnMetadata = "STATE = 'Waiting for table metadata lock'";

native(
  "two concurrent applies both succeed, the second finding every migration applied",
  async () => {
    const { files, models } = migrationFiles(steps);
    await withTarget(async (client, target) => {
      const run = () => apply(target, files, models[3]!);
      const results = await Promise.all([run(), run()]);
      assert.deepEqual(results.map((result) => result.appliedIds.length).toSorted(), [0, 3]);
      assert.deepEqual(
        results.map((result) => result.lastAppliedId),
        [3, 3],
      );
      assert.deepEqual(
        (await historyRows(client)).map((row) => row["id"]),
        [1, 2, 3],
      );
    });
  },
);

native("a second apply waits for a first one that holds the lock longer than 5 s", async () => {
  const { files, models } = migrationFiles(steps);
  await withTarget(async (client, target) => {
    const { database } = await lockOf(client);
    let held = () => {};
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const first = Effect.runPromise(
      applyHooked(target, files, models[3]!, async (event) => {
        if (event.migrationId === 1 && event.point === "before") {
          held();
          await sleep(6000);
        }
        return false;
      }),
    );
    await holding;
    const waits = lockWaits();
    const started = performance.now();
    const second = Effect.runPromise(
      applyMigrations(target, files, models[3]!, verify, undefined, waits),
    );
    const results = await Promise.all([first, second]);
    assert.ok(performance.now() - started >= 5500, "the second run waited more than 5 s");
    assert.deepEqual(results, [
      { appliedIds: [1, 2, 3], lastAppliedId: 3 },
      { appliedIds: [], lastAppliedId: 3 },
    ]);
    assert.deepEqual(waits.messages, [waitingMessage(database)]);
  });
});

native("a run waits for a held migration lock, reports once and proceeds", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  await withTarget(async (client, target) => {
    const lock = await holdLock(client);
    assert.match(lock.name, /^uncutsql:[0-9a-f]{32}$/);
    const waits = lockWaits();
    let settled = false;
    const run = Effect.runPromise(
      applyMigrations(target, files, models[1]!, verify, undefined, waits),
    ).finally(() => {
      settled = true;
    });
    await waits.reported;
    await sleep(5500);
    assert.equal(settled, false);
    assert.equal(await tableExists(client, "__uncutsql_migrations"), false);
    await lock.release();
    assert.deepEqual((await run).appliedIds, [1]);
    assert.deepEqual(waits.messages, [waitingMessage(lock.database)]);
  });
});

native("without a callback a wait is written to stderr; a free lock says nothing", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  await withTarget(async (client, target) => {
    const written: unknown[] = [];
    const run = () =>
      Effect.runPromise(
        Effect.provideService(applyMigrations(target, files, models[1]!, verify), Console.Console, {
          ...globalThis.console,
          error: (message: unknown) => void written.push(message),
        }),
      );
    await run();
    assert.deepEqual(written, []);
    const lock = await holdLock(client);
    const waiting = run();
    await until("the wait is written", async () => written.length > 0);
    await lock.release();
    await waiting;
    assert.deepEqual(written, [waitingMessage(lock.database)]);
  });
});

native("a wait whose GET_LOCK timeout passes is issued again; a NULL result fails", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  const run = (lock: Partial<typeof profile.lock>, target: string, waits = lockWaits()) =>
    mysqlExecutor({ ...profile, lock: { ...profile.lock, ...lock } }).apply(
      target,
      files,
      models[1]!,
      verify,
      undefined,
      waits,
    );
  await withTarget(async (client, target) => {
    const lock = await holdLock(client);
    const error = await Effect.runPromise(
      Effect.flip(run({ withoutTimeLimit: () => "SELECT NULL AS acquired" }, target)),
    );
    assert.equal(
      error.message,
      `Acquire the migration lock of database ${lock.database}: GET_LOCK is NULL`,
    );
    const waits = lockWaits();
    const applied = Effect.runPromise(run({ timeout: 1 }, target, waits));
    await waits.reported;
    await sleep(2500);
    await lock.release();
    assert.deepEqual((await applied).appliedIds, [1]);
    assert.equal(waits.messages.length, 1);
  });
});

native("a server statement time limit does not end the wait", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  await withGlobals([timeLimit.name], `SET GLOBAL ${timeLimit.name} = ${timeLimit.value}`, () =>
    withTarget(async (client, target) => {
      const lock = await holdLock(client);
      const waits = lockWaits();
      const run = Effect.runPromise(
        applyMigrations(target, files, models[1]!, verify, undefined, waits),
      );
      await Promise.race([waits.reported, run]);
      await sleep(timeLimit.hold);
      await lock.release();
      assert.deepEqual((await run).appliedIds, [1]);
    }),
  );
});

native("an interrupted waiting run applies nothing and does not keep the lock", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  await withTarget(async (client, target) => {
    const lock = await holdLock(client);
    const waits = lockWaits();
    const fiber = Effect.runFork(
      applyMigrations(target, files, models[1]!, verify, undefined, waits),
    );
    await waits.reported;
    await until("the run is in GET_LOCK", async () => {
      return (await sessions(client, "INFO LIKE '%GET_LOCK%'")) === 1;
    });
    const started = performance.now();
    await Effect.runPromise(Fiber.interrupt(fiber));
    assert.ok(performance.now() - started < 3000, "the interruption did not wait for the lock");
    await lock.release();
    await until("the waiter's session ends", async () => {
      return (await sessions(client, "TRUE")) === 0;
    });
    assert.equal(await lockIsFree(client, lock.name), true);
    assert.equal(await tableExists(client, "__uncutsql_migrations"), false);
    assert.equal(await tableExists(client, "__uncutsql_progress"), false);
    assert.equal(await tableExists(client, "t"), false);
  });
});

native("a run after an interrupted statement waits for it", async () => {
  const first = source(1, "CREATE TABLE t (a INT)");
  const second = source(2, "ALTER TABLE t ADD COLUMN b INT");
  const desired = modelOf("CREATE TABLE t (a INT, b INT)");
  // A configured wait, so that the orphaned statement outlives the checks below.
  await withGlobals(["lock_wait_timeout"], "SET GLOBAL lock_wait_timeout = 60", () =>
    withTarget(async (client, target) => {
      await apply(target, [first], modelOf("CREATE TABLE t (a INT)"));
      const { database, name } = await lockOf(client);
      await client.query("START TRANSACTION");
      await client.query("SELECT * FROM t");
      // A run in its own process, killed while its statement runs.
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `import { Effect } from "effect";
           import { applyMigrations } from ${JSON.stringify(driverEntry)};
           const [target, files] = process.argv.slice(1);
           await Effect.runPromise(
             applyMigrations(target, JSON.parse(files), { tables: [] }, () => Effect.void),
           );`,
          target,
          JSON.stringify([first, second]),
        ],
        {
          cwd: fileURLToPath(new URL("..", import.meta.url)),
          stdio: ["ignore", "ignore", "inherit"],
        },
      );
      const exited = once(child, "exit");
      try {
        await until("the statement waits", async () => {
          return (await sessions(client, waitingOnMetadata)) === 1;
        });
      } finally {
        child.kill("SIGKILL");
        await exited;
      }
      const waits = lockWaits();
      let settled = false;
      const run = Effect.runPromise(
        applyMigrations(target, [first, second], desired, verify, undefined, waits),
      ).finally(() => {
        settled = true;
      });
      await waits.reported;
      await sleep(1000);
      assert.equal(settled, false);
      assert.equal(await sessions(client, waitingOnMetadata), 1);
      assert.equal(await lockIsFree(client, name), false);
      await client.query("COMMIT");
      // The statement took effect: the run only completes the migration.
      assert.deepEqual(await run, { appliedIds: [2], lastAppliedId: 2 });
      assert.deepEqual(waits.messages, [waitingMessage(database)]);
      assert.equal(await progressRow(client), undefined);
    }),
  );
});

native(
  "a table-lock wait still fails after 5 s, or after a configured lock_wait_timeout",
  async () => {
    const first = source(1, "CREATE TABLE t (a INT)");
    const second = source(2, "ALTER TABLE t ADD COLUMN b INT");
    const desired = modelOf("CREATE TABLE t (a INT, b INT)");
    const blocked = async (client: Client, target: string, seconds: number) => {
      await client.query("START TRANSACTION");
      await client.query("SELECT * FROM t");
      const started = performance.now();
      const error = await applyFailure(target, [first, second], desired);
      const elapsed = performance.now() - started;
      assert.match(error.message, /^Migration 2 stopped at statement 1 of 1 .*Lock wait timeout/);
      assert.ok(elapsed >= seconds * 1000 - 500 && elapsed < seconds * 1000 + 15_000, `${elapsed}`);
      await client.query("COMMIT");
    };
    await withTarget(async (client, target) => {
      await apply(target, [first], modelOf("CREATE TABLE t (a INT)"));
      await blocked(client, target, 5);
      await withGlobals(["lock_wait_timeout"], "SET GLOBAL lock_wait_timeout = 8", () =>
        blocked(client, target, 8),
      );
      assert.deepEqual((await apply(target, [first, second], desired)).appliedIds, [2]);
    });
  },
);

// MYF-03 (ADR 0065 Decision 10.4, Option A): the live external-table checker against the proven
// catalog facts of libs/mysql/tests/native/externals.ts, including the "Comparer si déclarée"
// charset-pair rule. This definition ships with the pure checker slice and has not been executed
// yet; the parent runs it in the serial native validation. The setup is raw SQL on purpose, as
// the proofs are: the document declares no database, so ext_words stays outside the managed
// scope.
native(
  "MYF-03 externals: the live checker compares declarations with INFORMATION_SCHEMA",
  async () => {
    await withSchema(
      `CREATE DATABASE ext_words;
      CREATE TABLE ext_words.p (a INT NOT NULL, b INT NOT NULL, c INT NOT NULL,
        PRIMARY KEY (a, b), UNIQUE KEY u_ba (b, a), UNIQUE KEY u_desc (c DESC));
      CREATE TABLE ext_words.p_invisible (id INT PRIMARY KEY, a INT NOT NULL,
        UNIQUE KEY u_a (a) INVISIBLE);
      CREATE TABLE ext_words.p_pair (v VARCHAR(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin);
      CREATE TABLE ext_words.p_pair_latin1 (v VARCHAR(10) CHARACTER SET latin1
        COLLATE latin1_swedish_ci);
      CREATE TABLE ext_words.p_functional (a INT NOT NULL, UNIQUE KEY u_func ((a + 1)));
      CREATE TABLE ext_words.p_mixed (a INT NOT NULL, b INT NOT NULL,
        UNIQUE KEY u_mixed (a, (b + 1)));
      CREATE TABLE ext_words.p_nonunique (a INT NOT NULL, KEY k_a (a));
      CREATE TABLE ext_words.p_prefix (a VARCHAR(20) NOT NULL, UNIQUE KEY u_a (a(5)));
      CREATE TABLE ext_words.p_myisam (a INT NOT NULL, UNIQUE KEY u_a (a)) ENGINE=MyISAM;
      CREATE TABLE ext_words.p_part (a INT NOT NULL, UNIQUE KEY u_a (a))
        PARTITION BY HASH (a) PARTITIONS 2;
      CREATE TABLE ext_words.p_base (a INT NOT NULL PRIMARY KEY);
      CREATE VIEW ext_words.p_view AS SELECT a FROM ext_words.p_base`,
      async (session) => {
        // The checker requires the actual connection identity; the definition reads it from the
        // session, exactly as the executor's apply wiring does.
        const identity = await Effect.runPromise(readConnectionIdentity(session));
        const checkOptions = externalCheckOptions(mysqlProfile, identity)!;
        const model = modelOf(`
          DECLARE EXTERNAL TABLE ext_words.p (a INT NOT NULL, b INT NOT NULL, c INT NOT NULL,
            PRIMARY KEY (a, b), UNIQUE (b, a), UNIQUE (c));
          DECLARE EXTERNAL TABLE ext_words.p_invisible (id INT NOT NULL, a INT NOT NULL,
            PRIMARY KEY (id), UNIQUE (a));
          DECLARE EXTERNAL TABLE ext_words.p_pair (v VARCHAR(10)
            CHARACTER SET utf8mb4 COLLATE utf8mb4_bin);
          DECLARE EXTERNAL TABLE ext_words.p_pair_latin1 (v VARCHAR(10)
            CHARACTER SET utf8mb4 COLLATE utf8mb4_bin);
          DECLARE EXTERNAL TABLE ext_words.p_functional (a INT NOT NULL, UNIQUE (a));
          DECLARE EXTERNAL TABLE ext_words.p_mixed (a INT NOT NULL, b INT NOT NULL,
            UNIQUE (a, b));
          DECLARE EXTERNAL TABLE ext_words.p_nonunique (a INT NOT NULL, UNIQUE (a));
          DECLARE EXTERNAL TABLE ext_words.p_missing (a INT NOT NULL);
          DECLARE EXTERNAL TABLE ext_words.p_myisam (a INT NOT NULL, UNIQUE (a));
          DECLARE EXTERNAL TABLE ext_words.p_part (a INT NOT NULL, UNIQUE (a));
          DECLARE EXTERNAL TABLE ext_words.p_prefix (a VARCHAR(20) NOT NULL, UNIQUE (a));
          DECLARE EXTERNAL TABLE ext_words.p_view (a INT NOT NULL, UNIQUE (a));
        `);
        // Key order. Compatible: p (exact ordered keys, non-lexical live order, DESC part),
        // p_invisible (secondary invisible unique key) and p_pair (declared pair equals live).
        const found = await Effect.runPromise(
          externalMismatches(session, model.externals, checkOptions),
        );
        assert.deepEqual(
          found.map(({ message }) => message),
          [
            "table ext_words.p_functional has no unique key on (a)",
            "table ext_words.p_missing is missing",
            "table ext_words.p_mixed has no unique key on (a, b)",
            "table ext_words.p_myisam is a MyISAM table, not InnoDB",
            "table ext_words.p_nonunique has no unique key on (a)",
            "table ext_words.p_pair_latin1 column v is latin1/latin1_swedish_ci, declared utf8mb4/utf8mb4_bin",
            "table ext_words.p_part is a partitioned table",
            "table ext_words.p_prefix has no unique key on (a)",
            "table ext_words.p_view is a view, not a base table",
          ],
        );
        // The compatible declarations — exact ordered keys, a non-lexical live order, a DESC
        // part, a secondary invisible unique key and an exactly matching declared charset pair —
        // pass the whole check.
        const compatible = modelOf(`
          DECLARE EXTERNAL TABLE ext_words.p (a INT NOT NULL, b INT NOT NULL, c INT NOT NULL,
            PRIMARY KEY (a, b), UNIQUE (b, a), UNIQUE (c));
          DECLARE EXTERNAL TABLE ext_words.p_invisible (id INT NOT NULL, a INT NOT NULL,
            PRIMARY KEY (id), UNIQUE (a));
          DECLARE EXTERNAL TABLE ext_words.p_pair (v VARCHAR(10)
            CHARACTER SET utf8mb4 COLLATE utf8mb4_bin);
        `);
        assert.deepEqual(
          await Effect.runPromise(externalMismatches(session, compatible.externals, checkOptions)),
          [],
        );
      },
    );
  },
);

native("a data statement outside the subset is refused before any write", async () => {
  await withTarget(async (client, target) => {
    const files = [
      migrationSource({
        down: { reason: "Fixture has no rollback SQL." },
        id: 1,
        up: "CREATE TABLE t (a INT);\nINSERT IGNORE INTO t VALUES (1)",
      }),
    ];
    assert.equal(
      (await applyFailure(target, files, modelOf("CREATE TABLE t (a INT)"))).message,
      "Invalid migration script: statement 2 is not allowed in a migration: INSERT IGNORE INTO t VALUES (1)",
    );
    for (const table of ["t", "__uncutsql_migrations", "__uncutsql_progress"]) {
      assert.equal(await tableExists(client, table), false, table);
    }
  });
});

// ---------------------------------------------------------------------------
// Statement groups (ADR 0065 Decision 4).

const valuesOf = async (client: Connection) =>
  (await rowsOf(client, "SELECT x FROM t ORDER BY x")).map((row) => row["x"]);

/** Kills the driver's session, the only other one on the harness client's database. */
const killDriver = async (client: Connection) => {
  const [session] = await rowsOf(
    client,
    "SELECT ID AS id FROM information_schema.processlist WHERE DB = DATABASE() AND ID <> CONNECTION_ID()",
  );
  await client.query(`KILL ${Number(session!["id"])}`);
};

native("groups: a file mixing DDL and data statements applies and rolls back", async () => {
  const up = [
    "CREATE TABLE t (x INT, y INT)",
    "INSERT INTO t (x) VALUES (0), (1), (2)",
    "UPDATE t SET x = x + 1",
    "DELETE FROM t WHERE x = 1",
    "ALTER TABLE t ADD COLUMN z INT",
    "UPDATE t AS a SET a.z = a.x",
  ];
  const file = migrationSource({
    down: "UPDATE t SET x = x - 1;\nTRUNCATE TABLE t;\nDROP TABLE t",
    id: 1,
    up: up.join(";\n"),
  });
  const desired = modelOf("CREATE TABLE t (x INT, y INT, z INT)");
  await withTarget(async (client, target) => {
    assert.deepEqual(await apply(target, [file], desired), { appliedIds: [1], lastAppliedId: 1 });
    assert.deepEqual(await valuesOf(client), [2, 3]);
    assert.deepEqual(await rowsOf(client, "SELECT z FROM t ORDER BY z"), [{ z: 2 }, { z: 3 }]);
    assert.equal(await progressRow(client), undefined);
    assert.deepEqual(await Effect.runPromise(rollback(target, file, { tables: [] })), {
      appliedIds: [],
      lastAppliedId: 0,
      rolledBackId: 1,
    });
    assert.equal(await tableExists(client, "t"), false);
  });
});

const groupFirst = source(
  1,
  "CREATE TABLE t (x INT);\nCREATE TABLE p (k INT PRIMARY KEY);\nINSERT INTO t VALUES (0)",
);
const groupModel = modelOf("CREATE TABLE t (x INT); CREATE TABLE p (k INT PRIMARY KEY)");

native("groups: a failing statement rolls its group back and applies once on rerun", async () => {
  const second = source(2, "UPDATE t SET x = x + 1;\nINSERT INTO p VALUES (1)");
  await withTarget(async (client, target) => {
    await apply(target, [groupFirst], groupModel);
    await client.query("INSERT INTO p VALUES (1)");
    const error = await applyFailure(target, [groupFirst, second], groupModel);
    assert.equal(
      error.message,
      "Migration 2 stopped at statement 2 of 2 (INSERT INTO p VALUES (1)): Duplicate entry '1' for key 'p.PRIMARY'. Statements 1–2 were rolled back with their group; no statement is committed. Fix the cause, then run apply again to resume at statement 1.",
    );
    assert.deepEqual(await valuesOf(client), [0]);
    const row = await progressRow(client);
    assert.deepEqual([row!["statements_done"], row!["last_error"]], [0, error.message]);
    await client.query("DELETE FROM p");
    await apply(target, [groupFirst, second], groupModel);
    assert.deepEqual(await valuesOf(client), [1]);
  });
});

for (const [name, statement, point, done] of [
  ["inside a group", 1, "after", 0],
  ["between a group's COMMIT and the next step", 3, "before", 2],
] as const) {
  native(`groups: a connection killed ${name} resumes and applies once`, async () => {
    const second = source(
      2,
      "UPDATE t SET x = x + 1;\nINSERT INTO p VALUES (1);\nCREATE TABLE u (a INT)",
    );
    const desired = modelOf(
      "CREATE TABLE t (x INT); CREATE TABLE p (k INT PRIMARY KEY); CREATE TABLE u (a INT)",
    );
    await withTarget(async (client, target) => {
      await apply(target, [groupFirst], groupModel);
      await Effect.runPromise(
        Effect.flip(
          applyHooked(target, [groupFirst, second], desired, async (event) => {
            if (event.statement === statement && event.point === point) {
              await killDriver(client);
            }
            return false;
          }),
        ),
      );
      assert.equal((await progressRow(client))!["statements_done"], done);
      assert.deepEqual(await valuesOf(client), [done === 0 ? 0 : 1]);
      assert.equal((await rowsOf(client, "SELECT * FROM p")).length, done === 0 ? 0 : 1);
      await apply(target, [groupFirst, second], desired);
      assert.deepEqual(await valuesOf(client), [1]);
      assert.equal((await rowsOf(client, "SELECT * FROM p")).length, 1);
    });
  });
}

native(
  "a fallback migration killed after its UPDATE commits resumes to the same rows",
  async () => {
    const beforeSql = "CREATE TABLE t (i INT NOT NULL, x BIGINT, PRIMARY KEY (i))";
    const before = modelOf(beforeSql);
    const after = modelOf("CREATE TABLE t (i INT NOT NULL, x INT, PRIMARY KEY (i))");
    const migration = Effect.runSync(
      Effect.gen(function* () {
        const pending = yield* prepareMigrationDecisions(before, after, dialect.typeChange);
        const supplied = {
          ...pending,
          decisions: pending.decisions.map((decision) => ({
            ...decision,
            resolution: { fallback: { literal: 7 } },
          })),
        };
        const { diff } = yield* resolveMigrationDecisions(
          before,
          after,
          supplied,
          dialect.typeChange,
        );
        return planDatabaseMigration(diff);
      }),
    );
    const first = source(
      1,
      `${beforeSql};\nINSERT INTO t VALUES (1, 5), (2, 3000000000), (3, NULL)`,
    );
    const second = source(2, encode(migration, before, after));
    const rows = async (client: Connection) =>
      (await rowsOf(client, "SELECT x FROM t ORDER BY i")).map((row) => row["x"]);
    await withTarget(async (client, target) => {
      await apply(target, [first], before);
      await Effect.runPromise(
        Effect.flip(
          applyHooked(target, [first, second], after, async (event) => {
            if (event.statement === 2 && event.point === "before") {
              await killDriver(client);
            }
            return false;
          }),
        ),
      );
      assert.equal((await progressRow(client))!["statements_done"], 1);
      assert.deepEqual(await rows(client), [5, 7, null]);
      await apply(target, [first, second], after);
      assert.deepEqual(await rows(client), [5, 7, null]);
      assert.equal(await progressRow(client), undefined);
    });
  },
);

native("groups: a write to a view is refused before the transaction", async () => {
  const file = source(
    1,
    "CREATE TABLE t (x INT);\nCREATE VIEW v AS SELECT x FROM t;\nINSERT INTO v VALUES (1)",
  );
  await withTarget(async (client, target) => {
    const error = await applyFailure(target, [file], modelOf("CREATE TABLE t (x INT)"));
    assert.match(
      error.message,
      /^Migration 1 stopped before statement 3 of 3: v is not an InnoDB table\. No statement of its group ran; statements 1–2 are committed\./,
    );
    assert.deepEqual(await valuesOf(client), []);
  });
});

// Temporary names of expand, fill and contract (ADR 0065 Decision 4.7).
native(
  "expand, fill and contract: temporary names apply and a failed contract resumes",
  async () => {
    const beforeSql =
      "CREATE TABLE t (id INT PRIMARY KEY, c INT, KEY k (c)); CREATE TABLE u (a INT)";
    const first = source(1, `${beforeSql};\nINSERT INTO t VALUES (1, 5), (2, NULL)`);
    const statements = [
      "ALTER TABLE t RENAME COLUMN c TO __uncutsql_old_c",
      "ALTER TABLE t ADD COLUMN c BIGINT AFTER id",
      "RENAME TABLE u TO __uncutsql_old_u",
      "ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_1 CHECK (__uncutsql_old_c < 100)",
      "UPDATE t SET c = __uncutsql_old_c",
      "DELETE FROM __uncutsql_old_u",
      "DROP TABLE __uncutsql_old_u",
      "ALTER TABLE t DROP COLUMN __uncutsql_old_c, MODIFY c BIGINT NOT NULL, ADD KEY k (c)",
    ];
    const second = source(2, statements.join(";\n"));
    const desired = modelOf("CREATE TABLE t (id INT PRIMARY KEY, c BIGINT NOT NULL, KEY k (c))");
    await withTarget(async (client, target) => {
      await apply(target, [first], modelOf(beforeSql));
      const error = await applyFailure(target, [first, second], desired);
      assert.match(
        error.message,
        /^Migration 2 stopped at statement 8 of 8 \(ALTER TABLE t DROP COLUMN __uncutsql_old_c, /,
      );
      assert.equal((await progressRow(client))!["statements_done"], 7);
      // The old column and its key are still there, and the fill is committed.
      assert.deepEqual(
        await rowsOf(client, "SELECT c, __uncutsql_old_c AS old FROM t ORDER BY id"),
        [
          { c: 5, old: 5 },
          { c: null, old: null },
        ],
      );
      await client.query("UPDATE t SET c = 0 WHERE id = 2");
      assert.deepEqual(await apply(target, [first, second], desired), {
        appliedIds: [2],
        lastAppliedId: 2,
      });
      assert.deepEqual(await rowsOf(client, "SELECT c FROM t ORDER BY id"), [{ c: 5 }, { c: 0 }]);
      assert.equal(await progressRow(client), undefined);
    });
  },
);
