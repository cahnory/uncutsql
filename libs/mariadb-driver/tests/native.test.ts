// Native checks against the pinned MariaDB server (ADR 0012 slices 9 and 10), through the
// dialect's harness. Every native check of the driver lives in this one file so that a test run
// starts one server. `UNCUTSQL_MARIADB=off` skips them with their reason; `UNCUTSQL_MARIADB_URL`
// selects an external server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { Console, Effect, Fiber } from "effect";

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
  mysqlExecutor,
  sessionStatements,
} from "@uncutsql/mysql-driver";
import type { MysqlSession } from "@uncutsql/mysql-driver";
import { StatementHook } from "@uncutsql/mysql-driver/testing";
import type { StatementEvent } from "@uncutsql/mysql-driver/testing";

import {
  checkServerVersion,
  mariadbFingerprintQueries,
  mariadbIntrospection,
  mariadbProfile,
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
        assert.deepEqual(
          live.schema,
          Effect.runSync(canonicalDatabaseSchema(model, live.defaults)),
        );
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
    assert.deepEqual(live.schema, Effect.runSync(canonicalDatabaseSchema(model, live.defaults)));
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
  ["CREATE TABLE t (a INT NOT NULL, PRIMARY KEY (a) USING HASH)", "HASH primary key", "t.PRIMARY"],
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
          Effect.runSync(canonicalDatabaseSchema(modelOf("CREATE TABLE t (a INT)"), live.defaults)),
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
    "experimental",
    "name",
    "rollback",
  ]);
  assert.equal(executor.dialect, "mariadb");
  // ADR 0040: experimental, accepted as experimentalDriver: "mariadb".
  assert.equal(executor.experimental, true);
  assert.equal(executor.name, "mariadb");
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
      assert.deepEqual(
        live.live.schema,
        Effect.runSync(canonicalDatabaseSchema(models[3]!, live.live.defaults)),
      );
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
    assert.deepEqual(
      middle.live.schema,
      Effect.runSync(canonicalDatabaseSchema(models[1]!, middle.live.defaults)),
    );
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

native(
  "index types: a HASH change recreates, a rename keeps the type, nothing drifts",
  async () => {
    // ADR 0021 Decisions 2 and 3 (probes I6, I9, I11): ub is HASH by the server's choice; the
    // unrelated ADD COLUMN of step 4 keeps both HASH keys.
    const base = "id INT PRIMARY KEY, x INT, body TEXT, UNIQUE KEY ub (body) USING HASH";
    const { files, models } = migrationFiles([
      `CREATE TABLE t (${base}); CREATE INDEX t_x ON t (x)`,
      `CREATE TABLE t (${base}); CREATE INDEX t_x ON t (x) USING HASH`,
      `CREATE TABLE t (${base}); CREATE INDEX t_y USING HASH ON t (x)`,
      `CREATE TABLE t (${base}, extra INT); CREATE INDEX t_y USING HASH ON t (x)`,
      `CREATE TABLE t (${base}, extra INT); CREATE INDEX t_y ON t (x)`,
    ]);
    assert.match(files[1]!.sql, /DROP INDEX t_x, ADD INDEX t_x \(x\) USING HASH/);
    assert.match(files[2]!.sql, /RENAME INDEX t_x TO t_y/);
    assert.doesNotMatch(files[2]!.sql, /DROP INDEX/);
    assert.doesNotMatch(files[3]!.sql, /INDEX/);
    assert.match(files[4]!.sql, /DROP INDEX t_y, ADD INDEX t_y \(x\)/);
    const expected = ["t_x BTREE", "t_x HASH", "t_y HASH", "t_y HASH", "t_y BTREE"];
    await withTarget(async (client, target) => {
      for (let step = 1; step <= files.length; step++) {
        await apply(target, files.slice(0, step), models[step]!);
        const { live } = await readLive(client);
        assert.deepEqual(
          live.schema,
          Effect.runSync(canonicalDatabaseSchema(models[step]!, live.defaults)),
          `${step}`,
        );
        const types = await rowsOf(
          client,
          "SELECT DISTINCT INDEX_NAME AS name, INDEX_TYPE AS type FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 't' AND INDEX_NAME <> 'PRIMARY'",
        );
        assert.deepEqual(
          types.map((row) => `${String(row["name"])} ${String(row["type"])}`).toSorted(),
          [expected[step - 1]!, "ub HASH"],
          `${step}`,
        );
      }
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
        const { live } = await readLive(client);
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

// ---------------------------------------------------------------------------
// Waiting for the migration lock (ADR 0039).

const profile = mariadbProfile;
const timeLimit = { hold: 4500, name: "max_statement_time", value: 3 };
const driverEntry = "@uncutsql/mariadb-driver";

/** Runs `body` with global settings changed by `set`, restored afterwards. */
const withGlobals = async <A>(
  names: readonly string[],
  set: string,
  body: () => Promise<A>,
): Promise<A> => {
  const saved = await server.withDatabase(async (client) => {
    const [row] = await rowsOf(
      client,
      `SELECT ${names.map((name) => `@@GLOBAL.${name} AS ${name}`).join(", ")}`,
    );
    await client.query(set);
    return row!;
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
  return { database, name: lockNameOf(database, Number(row!["lctn"])) };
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
  const first = source(1, "CREATE TABLE t (p VARCHAR(100))");
  // A copying ALTER that hashes 100 kB per row, a few seconds in all. MariaDB ends a metadata lock
  // wait when its client goes, but not a statement at work.
  const check = "CHECK (LENGTH(SHA2(REPEAT(p, 1000), 512)) > 0)";
  const second = source(2, `ALTER TABLE t ADD CONSTRAINT c ${check}`);
  const altering = "INFO LIKE 'ALTER TABLE t ADD CONSTRAINT%'";
  // The structural comparison is not what this test checks.
  const accept = () => Effect.void;
  await withTarget(async (client, target) => {
    await apply(target, [first], modelOf("CREATE TABLE t (p VARCHAR(100))"));
    const { database, name } = await lockOf(client);
    await client.query("INSERT INTO t SELECT REPEAT('x', 100) FROM seq_1_to_30000");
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
      await until("the statement runs", async () => {
        return (await sessions(client, altering)) === 1;
      });
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
    const waits = lockWaits();
    let settled = false;
    const run = Effect.runPromise(
      applyMigrations(target, [first, second], { tables: [] }, accept, undefined, waits),
    ).finally(() => {
      settled = true;
    });
    await waits.reported;
    assert.equal(settled, false);
    assert.equal(await sessions(client, altering), 1);
    assert.equal(await lockIsFree(client, name), false);
    // The statement took effect: the run only completes the migration, without running it again.
    assert.deepEqual(await run, { appliedIds: [2], lastAppliedId: 2 });
    assert.deepEqual(waits.messages, [waitingMessage(database)]);
    assert.equal(await progressRow(client), undefined);
  });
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

// ---------------------------------------------------------------------------
// Partial failure and resumption (slice 10, part 2): ADR 0010's partial-failure tests 1–9 through
// MySQL's test hook.

const source = (id: number, sql: string): MigrationSource =>
  migrationSource({ down: { reason: "Fixture has no rollback SQL." }, id, up: sql });

/** The executor's effect with `hook` as the test hook. */
const applyHooked = (
  target: string,
  files: readonly MigrationSource[],
  desired: DatabaseSchema,
  hook: (event: StatementEvent) => boolean | Promise<boolean>,
) =>
  applyMigrations(target, files, desired, verify).pipe(Effect.provideService(StatementHook, hook));

/** Applies with the test hook ending the connection at `point` of statement `statement`. */
const applyStopped = (
  target: string,
  files: readonly MigrationSource[],
  desired: DatabaseSchema,
  stop: StatementEvent,
) =>
  Effect.runPromise(
    Effect.flip(
      applyHooked(
        target,
        files,
        desired,
        (event) =>
          event.migrationId === stop.migrationId &&
          event.statement === stop.statement &&
          event.point === stop.point,
      ),
    ),
  );

const progressRow = async (client: Client) =>
  (
    await rowsOf(
      client,
      "SELECT id, sha256, direction, statements_done, statements_total, database_json, catalog_json, last_error FROM __uncutsql_progress",
    )
  )[0];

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
      "Migration 2 stopped at statement 2 of 3 (ALTER TABLE t ADD UNIQUE KEY a (a)): Duplicate entry '1' for key 'a'. Statement 1 is committed, because MySQL commits each DDL statement. Fix the cause, then run apply again to resume at statement 2.";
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
    const live = await readLive(client);
    assert.deepEqual(JSON.parse(String(row!["database_json"])), live.live.schema);
    assert.deepEqual(JSON.parse(String(row!["catalog_json"])), live.fingerprint);
    // A partial up is completed forward only.
    const refused = await Effect.runPromise(
      Effect.flip(
        rollbackMigration(target, [first], { tables: [] }, verify, { id: 1, sha256: first.sha256 }),
      ),
    );
    assert.equal(
      refused.message,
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
      /^Migration 3 stopped at statement 2 of 2 \(CREATE VIEW v AS SELECT missing FROM w\): Unknown column 'missing' in 'SELECT'\. Statement 1 is committed, because MySQL commits each DDL statement\. Fix the cause, then run apply again to resume at statement 2\. Migrations 1, 2 were committed before this failure\.$/,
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
          const live = await readLive(client);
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
    // MariaDB's fingerprint has an entry for every column default, so the new column is listed.
    assert.equal(
      (await applyFailure(target, [first, second], desired)).message,
      "Migration 2 stopped after statement 1 of 3, and the database differs from the recorded state beyond statement 2: default <default>.z.extra, table <default>.z. Restore those objects, then run apply again.",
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

const rollbackOne = (target: string, file: MigrationSource, desired: DatabaseSchema) =>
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
      const stopped = await Effect.runPromise(Effect.flip(rollbackOne(target, two, oneModel)));
      const message =
        "The rollback of migration 2 stopped at statement 2 of 2 (ALTER TABLE t ADD UNIQUE KEY a (a)): Duplicate entry '1' for key 'a'. Statement 1 is committed, because MySQL commits each DDL statement. Fix the cause, then run down again to resume at statement 2.";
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
      assert.deepEqual(await Effect.runPromise(rollbackOne(target, two, oneModel)), {
        appliedIds: [],
        lastAppliedId: 1,
        rolledBackId: 2,
      });
      assert.equal(await progressRow(client), undefined);
      assert.deepEqual(await checkpointOf(target), { id: 1, sha256: one.sha256 });
      const live = await readLive(client);
      assert.deepEqual(
        live.live.schema,
        Effect.runSync(canonicalDatabaseSchema(oneModel, live.live.defaults)),
      );
    });
  },
);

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
    const guardChecks = (client: Client) =>
      rowsOf(
        client,
        "SELECT CONSTRAINT_NAME AS name FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('a', 'b')",
      );
    await withTarget(async (client, target) => {
      const [row] = await rowsOf(client, "SELECT DATABASE() AS db");
      const database = String(row!["db"]);
      await apply(target, [first], firstModel);
      await client.query("INSERT INTO b VALUES (1, 5)");
      const error = await applyFailure(target, [first, second], desired);
      assert.equal(error.message, "drop_if_empty: `b` contains data. Nothing was applied");
      assert.deepEqual(await guardChecks(client), []);
      assert.equal(await progressRow(client), undefined);
      assert.deepEqual(await checkpointOf(target), { id: 1, sha256: first.sha256 });
      const live = await readLive(client);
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
        `CONSTRAINT \`__uncutsql_guard_1\` failed for \`${database}\`.\`a\``,
        `CONSTRAINT \`__uncutsql_guard_2\` failed for \`${database}\`.\`b\``,
      ]);
      assert.equal(await tableExists(client, "a"), false);
      assert.deepEqual(await guardChecks(client), []);
    });
  },
);

native("partial failure 9: a run waits on the lock of a session running a statement", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  await withTarget(async (client, target) => {
    const [row] = await rowsOf(
      client,
      "SELECT DATABASE() AS db, @@GLOBAL.lower_case_table_names AS lctn",
    );
    const name = lockNameOf(String(row!["db"]), Number(row!["lctn"]));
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

native("a data statement is refused before any write", async () => {
  await withTarget(async (client, target) => {
    const files = [
      migrationSource({
        down: { reason: "Fixture has no rollback SQL." },
        id: 1,
        up: "CREATE TABLE t (a INT);\nINSERT INTO t VALUES (1)",
      }),
    ];
    assert.equal(
      (await applyFailure(target, files, modelOf("CREATE TABLE t (a INT)"))).message,
      "Invalid migration script: statement 2 is not allowed in a migration: INSERT INTO t VALUES (1)",
    );
    for (const table of ["t", "__uncutsql_migrations", "__uncutsql_progress"]) {
      assert.equal(await tableExists(client, table), false, table);
    }
  });
});
