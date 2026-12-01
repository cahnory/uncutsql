// Native checks against the pinned MariaDB server (ADR 0012 slices 9 and 10), through the
// dialect's harness. Every native check of the driver lives in this one file so that a test run
// starts one server. `UNCUTSQL_MARIADB=off` skips them with their reason; `UNCUTSQL_MARIADB_URL`
// selects an external server.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect } from "effect";

import { migrationConformance } from "@uncutsql/conformance";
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
} from "@uncutsql/mariadb";
import {
  applyMigrations,
  executor,
  redactTarget,
  rollbackMigration,
} from "@uncutsql/mariadb-driver";
import { schemas } from "@uncutsql/mariadb/conformance";
import { nativeServer, serverVersion } from "@uncutsql/mariadb/native-testing";
import {
  catalogFingerprint,
  checkNameCase,
  inspectDatabase,
  MysqlExecutionError,
  sessionStatements,
} from "@uncutsql/mysql-driver";
import type { MysqlSession } from "@uncutsql/mysql-driver";

import {
  checkServerVersion,
  mariadbFingerprintQueries,
  mariadbIntrospection,
  mariadbSessionSettings,
} from "../src/profile.ts";

const server = nativeServer();

type Client = Parameters<Parameters<typeof server.withDatabase>[0]>[0];
type Row = Readonly<Record<string, unknown>>;

const native = (name: string, body: (t: TestContext) => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const sessionOver = (client: Client): MysqlSession => ({
  query: async (sql) => {
    const [rows] = await client.query(sql);
    return Array.isArray(rows) ? (rows as Row[]) : [];
  },
});

/** A driver session over a harness client, set up with MariaDB's session statements. */
const sessionOf = async (client: Client): Promise<MysqlSession> => {
  const session = sessionOver(client);
  const [row] = await session.query("SELECT @@SESSION.lock_wait_timeout AS lockWait");
  for (const statement of sessionStatements(String(row?.["lockWait"]), mariadbSessionSettings)) {
    await session.query(statement);
  }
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
    const session = await sessionOf(client);
    const [row] = await session.query("SELECT DATABASE() AS db");
    return body(session, String(row?.["db"]));
  });

const inspect = (session: MysqlSession, databases: readonly string[] = []) =>
  inspectDatabase(session, databases, mariadbIntrospection);

const fingerprint = (session: MysqlSession, databases: readonly string[] = []) =>
  Effect.runPromise(catalogFingerprint(session, databases, mariadbFingerprintQueries));

const failureMessage = async (effect: Effect.Effect<unknown, { message: string }>) => {
  const exit = await Effect.runPromiseExit(Effect.flip(effect));
  assert.equal(exit._tag, "Success", "the effect fails");
  return exit._tag === "Success" ? exit.value.message : "";
};

// ---------------------------------------------------------------------------
// Connection: version, session (P2) and lower_case_table_names.

native(`the driver accepts the pinned MariaDB ${serverVersion}`, async () => {
  const version = await server.withDatabase(async (client) => {
    const [row] = await sessionOver(client).query("SELECT VERSION() AS version");
    return String(row?.["version"]);
  });
  assert.equal(version, serverVersion);
  await Effect.runPromise(checkServerVersion(version));
});

native(
  "the executor connects, sets up and verifies the session, and checks the version",
  async () => {
    // `checkpoint` parses the target, connects, reads the session back, checks VERSION() and reads
    // the (missing) history table.
    const checkpoint = await server.withTarget((target) =>
      Effect.runPromise(executor.checkpoint(target)),
    );
    assert.deepEqual(checkpoint, { id: 0, sha256: null });
  },
);

native("the executor reads UNCUTSQL_MARIADB_PASSWORD, not UNCUTSQL_MYSQL_PASSWORD", async (t) => {
  await server.withTarget(async (target) => {
    if (redactTarget(target) !== target) {
      t.skip("the external server's target has a password");
      return;
    }
    const saved = { ...process.env };
    try {
      // The embedded root has no password, so a supplied one is refused.
      process.env["UNCUTSQL_MYSQL_PASSWORD"] = "not-this-one";
      await Effect.runPromise(executor.checkpoint(target));
      process.env["UNCUTSQL_MARIADB_PASSWORD"] = "wrong-password";
      const message = await failureMessage(executor.checkpoint(target));
      assert.match(message, /^Cannot connect to /);
      assert.ok(!message.includes("wrong-password"), message);
    } finally {
      for (const name of ["UNCUTSQL_MYSQL_PASSWORD", "UNCUTSQL_MARIADB_PASSWORD"]) {
        if (saved[name] === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = saved[name];
        }
      }
    }
  });
});

native("the session settings read back over an ANSI_QUOTES mode (P2)", async () => {
  await server.withDatabase(async (client) => {
    await client.query("SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',ANSI_QUOTES')");
    const session = await sessionOf(client);
    const [row] = await session.query(
      String.raw`SELECT @@SESSION.sql_mode AS mode, @@SESSION.lock_wait_timeout AS lockWait,
        @@SESSION.foreign_key_checks AS fk, @@SESSION.collation_connection AS coll,
        @@SESSION.character_set_client AS client, 'a\'b' AS esc, CHARSET('x') AS cs`,
    );
    assert.deepEqual(
      { ...row },
      {
        client: "utf8mb4",
        coll: "utf8mb4_uca1400_ai_ci",
        cs: "utf8mb4",
        esc: "a'b",
        fk: 1,
        lockWait: 5,
        mode: mariadbSessionSettings.sqlMode,
      },
    );
  });
});

native("lower_case_table_names is read and applied to declared names", async () => {
  await server.withDatabase(async (client) => {
    const [row] = await sessionOver(client).query(
      "SELECT @@GLOBAL.lower_case_table_names AS value",
    );
    const setting = Number(row?.["value"]);
    assert.ok([0, 1, 2].includes(setting));
    const exit = await Effect.runPromiseExit(checkNameCase(setting, ["Account"]));
    assert.equal(exit._tag === "Success", setting !== 1);
  });
});

// ---------------------------------------------------------------------------
// Live introspection: canonical equality for every valid fixture, and refusals.

for (const fixture of schemas) {
  test(
    `${fixture.file}: the canonical live model is the canonical desired model`,
    { skip: server.skip },
    async () => {
      const model = modelOf(fixture.text);
      await withSchema(fixture.text, async (session) => {
        const live = await Effect.runPromise(inspect(session, databasesOf(model)));
        assert.deepEqual(live.schema, canonicalDatabaseSchema(model, live.defaults));
      });
    },
  );
}

native("live column types and default forms match the canonical model (P6, P15)", async () => {
  const sql = String.raw`CREATE TABLE ty (a TINYINT, b TINYINT UNSIGNED, c MEDIUMINT, d BOOL,
    e DECIMAL(12, 4), f FLOAT, g DOUBLE, h DATE, i YEAR, j TIME(2), k TIMESTAMP(6) NULL,
    l CHAR(3) CHARACTER SET ascii, m VARBINARY(9), n BINARY, o TINYTEXT COLLATE utf8mb4_bin,
    p MEDIUMTEXT, q LONGTEXT CHARACTER SET latin1, r TINYBLOB, s BLOB, t MEDIUMBLOB, u LONGBLOB,
    v ENUM('it''s', 'b\\c', 'x,y', ')'), w SET('a', 'b'), x SMALLINT, y INT UNSIGNED,
    z BIGINT NOT NULL DEFAULT -1, d1 VARCHAR(5) DEFAULT 'x', d2 VARCHAR(5) DEFAULT NULL,
    d3 DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    d4 INT DEFAULT (1 + 1), d5 VARCHAR(36) DEFAULT (UUID()), d6 DOUBLE DEFAULT -2.5,
    d7 VARCHAR(5) DEFAULT 'NULL', d8 BOOLEAN DEFAULT TRUE) COLLATE utf8mb3_bin`;
  const model = modelOf(sql);
  await withSchema(sql, async (session) => {
    const live = await Effect.runPromise(inspect(session));
    assert.deepEqual(live.schema, canonicalDatabaseSchema(model, live.defaults));
  });
});

native("REFERENTIAL_CONSTRAINTS reports an omitted action as RESTRICT", async () => {
  await withSchema(
    `CREATE TABLE p (id INT PRIMARY KEY);
     CREATE TABLE c (a INT, b INT, d INT, e INT,
       CONSTRAINT fa FOREIGN KEY (a) REFERENCES p (id),
       CONSTRAINT fb FOREIGN KEY (b) REFERENCES p (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
       CONSTRAINT fd FOREIGN KEY (d) REFERENCES p (id) ON DELETE NO ACTION ON UPDATE NO ACTION,
       CONSTRAINT fe FOREIGN KEY (e) REFERENCES p (id) ON DELETE CASCADE ON UPDATE SET NULL)`,
    async (session) => {
      const rows = await session.query(
        `SELECT CONSTRAINT_NAME AS name, DELETE_RULE AS onDelete, UPDATE_RULE AS onUpdate
        FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()
        ORDER BY CONSTRAINT_NAME`,
      );
      assert.deepEqual(
        rows.map(
          (row) => `${String(row["name"])} ${String(row["onDelete"])} ${String(row["onUpdate"])}`,
        ),
        [
          "fa RESTRICT RESTRICT",
          "fb RESTRICT RESTRICT",
          "fd NO ACTION NO ACTION",
          "fe CASCADE SET NULL",
        ],
      );
    },
  );
});

native("a parenthesized constant default reads back as a literal", async () => {
  // MariaDB stores `DEFAULT (1)` as `1`: the live model has a literal where the desired model has
  // an expression, a divergence the canonical form does not cover yet.
  await withSchema("CREATE TABLE t (a INT DEFAULT (1), b VARCHAR(5) DEFAULT ('t'))", async (s) => {
    const live = await Effect.runPromise(inspect(s));
    assert.deepEqual(
      live.schema.tables[0]!.columns.map(
        (column) => column.constraints.find(({ kind }) => kind === "Default")?.properties,
      ),
      [{ literal: null }, { literal: null }],
    );
  });
});

const unsupportedCases: readonly (readonly [string, string, string])[] = [
  ["CREATE TABLE t (a INT) ENGINE = MyISAM", "MyISAM table", "t"],
  ["CREATE TABLE t (a INT) PARTITION BY HASH (a) PARTITIONS 2", "partitioned table", "t"],
  ["CREATE TABLE t (a INT) WITH SYSTEM VERSIONING", "system versioned", "t"],
  ["CREATE SEQUENCE s", "sequence", "s"],
  [
    "CREATE TABLE t (a INT); CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW SET NEW.a = 1",
    "trigger",
    "tr",
  ],
  ["CREATE PROCEDURE pr() SELECT 1", "procedure", "pr"],
  ["CREATE FUNCTION fn() RETURNS INT DETERMINISTIC RETURN 1", "function", "fn"],
  ["CREATE EVENT ev ON SCHEDULE EVERY 1 DAY DISABLE DO SELECT 1", "event", "ev"],
  ["CREATE TABLE t (a TEXT, FULLTEXT INDEX ft (a))", "FULLTEXT index", "t.ft"],
  ["CREATE TABLE t (g POINT NOT NULL, SPATIAL INDEX sp (g))", "SPATIAL index", "t.sp"],
  ["CREATE TABLE t (a INT, b INT INVISIBLE)", "invisible column", "t.b"],
  ["CREATE TABLE t (a INT, INDEX ia (a) IGNORED)", "invisible index", "t.ia"],
  ["CREATE TABLE t (a BIT(1))", "column type bit(1)", "t.a"],
  ["CREATE TABLE t (a INT(11) ZEROFILL)", "column type int(11) unsigned zerofill", "t.a"],
  ["CREATE TABLE t (a UUID)", "column type uuid", "t.a"],
  ["CREATE TABLE t (a INET6)", "column type inet6", "t.a"],
];

for (const [sql, kind, name] of unsupportedCases) {
  native(`introspection refuses a live ${kind}`, async () => {
    await withSchema(sql, async (session, database) => {
      assert.equal(
        await failureMessage(inspect(session)),
        `Unsupported live schema object ${kind} ${database}.${name}`,
      );
    });
  });
}

native(
  "introspection ignores unrelated databases, temporary tables and the history tables",
  async () => {
    const unrelated = `uncutsql_unrelated_${process.pid}`;
    await withSchema(
      `CREATE DATABASE ${unrelated};
     CREATE TABLE ${unrelated}.m (a INT) ENGINE = MyISAM;
     CREATE TABLE __uncutsql_migrations (id INT PRIMARY KEY, at INT DEFAULT (1 + 1));
     CREATE TABLE __uncutsql_progress (id INT PRIMARY KEY CHECK (id > 0));
     CREATE TEMPORARY TABLE tmp (a INT CHECK (a > 0)) ENGINE = MyISAM;
     CREATE TABLE t (a INT)`,
      async (session) => {
        const live = await Effect.runPromise(inspect(session));
        assert.deepEqual(
          live.schema,
          canonicalDatabaseSchema(modelOf("CREATE TABLE t (a INT)"), live.defaults),
        );
        assert.deepEqual(Object.keys(await fingerprint(session)), ["default <default>.t.a"]);
        assert.match(
          await failureMessage(inspect(session, [unrelated])),
          /^Unsupported live schema object MyISAM table uncutsql_unrelated_\d+\.m$/,
        );
      },
    );
  },
);

// ---------------------------------------------------------------------------
// The catalog fingerprint.

const largest = schemas.toSorted((left, right) => right.text.length - left.text.length)[0]!;

native("the fingerprint is stable and relativized to the connection database", async () => {
  const model = modelOf(largest.text);
  const read = (sql: string) =>
    withSchema(sql, async (session, database) => {
      const first = await fingerprint(session, databasesOf(model));
      assert.deepEqual(await fingerprint(session, databasesOf(model)), first);
      assert.ok(!JSON.stringify(first).includes(database), "no connection database name");
      return first;
    });
  const sql = `${largest.text}
    CREATE TABLE fp (a INT CHECK (a > 0), b INT AS (a * 2), c VARCHAR(4) DEFAULT 'x',
      d DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, CHECK (b < 10));
    CREATE VIEW fpv AS SELECT a, b FROM fp WHERE a > 0`;
  const first = await read(sql);
  assert.deepEqual(await read(sql), first);
  for (const entry of [
    "check <default>.fp.a",
    "check <default>.fp.CONSTRAINT_1",
    "generated <default>.fp.b",
    "default <default>.fp.c",
    "default <default>.fp.d",
    "view <default>.fpv",
  ]) {
    assert.ok(entry in first, entry);
  }
  // MariaDB qualifies view columns with the database, which reads `<default>`.
  assert.match(first["view <default>.fpv"]!, /`<default>`\.`fp`\.`a`/);
  // An expression-only change shows in the fingerprint.
  assert.notDeepEqual(await read(sql.replace("(a * 2)", "(a * 3)")), first);
});

// ---------------------------------------------------------------------------
// Execution (slice 10, part 1): apply, no-op, history, rollback, drift and the lock.

const targets: NativeTargets = { skip: server.skip, withTarget: server.withTarget };

migrationConformance("MariaDB", { dialect, executor, fromDatabaseSchema, schemas, targets });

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
    return {
      down:
        typeof downPlan === "string"
          ? { reason: downPlan }
          : { sql: encode(downPlan, after, before) },
      id: index + 1,
      sha256: createHash("sha256").update(sql, "utf8").digest("hex"),
      sql,
    };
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
) => {
  const error = await Effect.runPromise(
    Effect.flip(applyMigrations(target, files, desired, verify)),
  );
  assert.ok(error instanceof MysqlExecutionError, String(error));
  return error;
};

const checkpointOf = (target: string) => Effect.runPromise(executor.checkpoint(target));

const rowsOf = async (client: Client, sql: string): Promise<Row[]> =>
  (await client.query(sql))[0] as Row[];

const historyRows = (client: Client) =>
  rowsOf(
    client,
    "SELECT id, sha256, dialect, format_version, database_json, catalog_json, server_version, applied_at FROM __uncutsql_migrations ORDER BY id",
  );

const tableExists = async (client: Client, name: string) =>
  Number(
    (
      await rowsOf(
        client,
        `SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${name}'`,
      )
    )[0]!["n"],
  ) === 1;

/** Runs `body` with a harness client on a fresh database and that database's driver target. */
const withTarget = <A>(body: (client: Client, target: string) => Promise<A>): Promise<A> =>
  server.withDatabase(async (client) => {
    const [row] = await rowsOf(client, "SELECT DATABASE() AS db");
    return body(client, await server.target(String(row!["db"])));
  });

/** The canonical live model and fingerprint of the harness client's database. */
const readLive = async (client: Client, databases: readonly string[] = []) => {
  const session = await sessionOf(client);
  const live = await Effect.runPromise(inspect(session, databases));
  return { fingerprint: await fingerprint(session, databases), live };
};

const steps = [
  "CREATE TABLE t (a INT NOT NULL PRIMARY KEY DEFAULT 1)",
  "CREATE TABLE t (a INT NOT NULL PRIMARY KEY DEFAULT 1); CREATE DATABASE app; CREATE TABLE app.u (b VARCHAR(20))",
  `CREATE TABLE t (a INT NOT NULL PRIMARY KEY DEFAULT 1, c TEXT); CREATE DATABASE app;
   CREATE TABLE app.u (b VARCHAR(20)); CREATE INDEX u_b ON app.u (b); CREATE VIEW app.v AS SELECT b FROM app.u`,
];

/** The driver's lock name: `uncutsql:` and 32 hex digits of the database name's SHA-256. */
const lockNameOf = (database: string, lowerCaseTableNames: number) =>
  `uncutsql:${createHash("sha256")
    .update(lowerCaseTableNames === 0 ? database : database.toLowerCase(), "utf8")
    .digest("hex")
    .slice(0, 32)}`;

test("the executor's dialect is mariadb", () => {
  assert.deepEqual(Object.keys(executor).toSorted(), [
    "apply",
    "checkpoint",
    "dialect",
    "rollback",
  ]);
  assert.equal(executor.dialect, "mariadb");
});

native(
  "apply creates both tables, records mariadb history, resumes from a checkpoint and no-ops",
  async () => {
    const { files, models } = migrationFiles(steps);
    await withTarget(async (client, target) => {
      assert.deepEqual(await checkpointOf(target), { id: 0, sha256: null });
      assert.equal(await tableExists(client, "__uncutsql_migrations"), false);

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
      // The no-op run verifies the recorded model and fingerprint again.
      assert.deepEqual(await apply(target, files, models[3]!), {
        appliedIds: [],
        lastAppliedId: 3,
      });

      const rows = await historyRows(client);
      assert.deepEqual(
        rows.map((row) => [row["id"], row["sha256"], row["dialect"], row["format_version"]]),
        files.map((file) => [file.id, file.sha256, "mariadb", 1]),
      );
      const live = await readLive(client, ["app"]);
      const tip = rows.at(-1)!;
      assert.deepEqual(JSON.parse(String(tip["database_json"])), live.live.schema);
      assert.deepEqual(JSON.parse(String(tip["catalog_json"])), live.fingerprint);
      assert.equal(tip["server_version"], serverVersion);
      assert.ok(tip["applied_at"] instanceof Date);
      assert.deepEqual(live.live.schema, canonicalDatabaseSchema(models[3]!, live.live.defaults));
      assert.deepEqual(await rowsOf(client, "SELECT * FROM __uncutsql_progress"), []);
    });
  },
);

native("history rows whose dialect is not mariadb are refused", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  for (const other of ["mysql", "postgresql"]) {
    await withTarget(async (client, target) => {
      await apply(target, files, models[1]!);
      await client.query(`UPDATE __uncutsql_migrations SET dialect = '${other}'`);
      assert.match(
        (await applyFailure(target, files, models[1]!)).message,
        /^Applied migration history is not a matching prefix of the supplied files/,
        other,
      );
    });
  }
});

native("rollback undoes the latest migration, down to the empty database", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 2));
  await withTarget(async (client, target) => {
    const empty = await readLive(client, ["app"]);
    await apply(target, files, models[2]!);
    const rollback = async (start: MigrationCheckpoint, file: MigrationSource) =>
      Effect.runPromise(rollbackMigration(target, [file], models[0]!, verify, start));
    assert.deepEqual(await rollback(await checkpointOf(target), files[1]!), {
      appliedIds: [],
      lastAppliedId: 1,
      rolledBackId: 2,
    });
    const middle = await readLive(client, ["app"]);
    assert.deepEqual(middle.live.schema, canonicalDatabaseSchema(models[1]!, middle.live.defaults));
    assert.deepEqual(await rollback(await checkpointOf(target), files[0]!), {
      appliedIds: [],
      lastAppliedId: 0,
      rolledBackId: 1,
    });
    assert.deepEqual(await readLive(client, ["app"]), empty);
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
      assert.equal(
        (await applyFailure(target, files, models[2]!)).message,
        "Database schema differs (applied): 1",
      );
      await client.query("ALTER TABLE t DROP COLUMN extra");
      await client.query("ALTER TABLE t ALTER COLUMN a SET DEFAULT 2");
      assert.equal(
        (await applyFailure(target, files, models[2]!)).message,
        "Database catalog differs from the last applied migration: default <default>.t.a",
      );
      assert.deepEqual(await checkpointOf(target), { id: 1, sha256: files[0]!.sha256 });
    });
  },
);

native("GET_LOCK survives DDL and COMMIT in the holding session (P17)", async () => {
  await withTarget(async (client) => {
    const [row] = await rowsOf(
      client,
      "SELECT DATABASE() AS db, @@GLOBAL.lower_case_table_names AS lctn",
    );
    const name = lockNameOf(String(row!["db"]), Number(row!["lctn"]));
    assert.equal(name.length, 41);
    assert.equal((await rowsOf(client, `SELECT GET_LOCK('${name}', 0) AS held`))[0]!["held"], 1);
    await client.query("CREATE TABLE t (a INT)");
    await client.query("ALTER TABLE t ADD COLUMN b INT");
    await client.query("START TRANSACTION");
    await client.query("INSERT INTO t VALUES (1, 2)");
    await client.query("COMMIT");
    const [owner] = await rowsOf(
      client,
      `SELECT IS_USED_LOCK('${name}') = CONNECTION_ID() AS mine`,
    );
    assert.equal(owner!["mine"], 1);
    // Another session sees the lock taken.
    await server.withDatabase(async (other) => {
      assert.equal((await rowsOf(other, `SELECT IS_FREE_LOCK('${name}') AS free`))[0]!["free"], 0);
    });
    await client.query(`SELECT RELEASE_LOCK('${name}')`);
  });
});

native("two concurrent applies record each migration once", async () => {
  const { files, models } = migrationFiles(steps);
  await withTarget(async (client, target) => {
    const results = await Promise.all([
      apply(target, files, models[3]!),
      apply(target, files, models[3]!),
    ]);
    assert.deepEqual(
      results.flatMap((result) => result.appliedIds).toSorted(),
      files.map((file) => file.id),
    );
    assert.deepEqual(
      results.map((result) => result.lastAppliedId),
      [3, 3],
    );
    assert.deepEqual(
      (await historyRows(client)).map((row) => row["id"]),
      [1, 2, 3],
    );
  });
});

native("GET_LOCK times out against a held migration lock", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  await withTarget(async (client, target) => {
    const [row] = await rowsOf(
      client,
      "SELECT DATABASE() AS db, @@GLOBAL.lower_case_table_names AS lctn",
    );
    const database = String(row!["db"]);
    const name = lockNameOf(database, Number(row!["lctn"]));
    assert.equal((await rowsOf(client, `SELECT GET_LOCK('${name}', 0) AS held`))[0]!["held"], 1);
    const started = performance.now();
    assert.equal(
      (await applyFailure(target, files, models[1]!)).message,
      `Another uncutsql run, or a statement of an interrupted run, holds the migration lock for database ${database}; retry when it has finished`,
    );
    assert.ok(performance.now() - started >= 4500, "GET_LOCK waited about 5 s");
    assert.equal(await tableExists(client, "__uncutsql_migrations"), false);
    await client.query(`SELECT RELEASE_LOCK('${name}')`);
    assert.deepEqual((await apply(target, files, models[1]!)).appliedIds, [1]);
  });
});
