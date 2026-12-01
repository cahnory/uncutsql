// Native checks against the pinned MariaDB server (ADR 0012 slice 9), through the dialect's
// harness. Every native check of the driver lives in this one file so that a test run starts one
// server. `UNCUTSQL_MARIADB=off` skips them with their reason; `UNCUTSQL_MARIADB_URL` selects an
// external server.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";
import { canonicalDatabaseSchema, dialect, toDatabaseSchema } from "@uncutsql/mariadb";
import { executor, redactTarget } from "@uncutsql/mariadb-driver";
import { schemas } from "@uncutsql/mariadb/conformance";
import { nativeServer, serverVersion } from "@uncutsql/mariadb/native-testing";
import {
  catalogFingerprint,
  checkNameCase,
  inspectDatabase,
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
