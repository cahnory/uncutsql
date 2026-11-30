// Native checks against the dialect's test server (ADR 0010 Decision 7). Every native check of the
// driver lives in this one file so that a test run starts one server (`node --test` runs each file
// in its own process). `UNCUTSQL_MYSQL=off` skips them with their reason; `UNCUTSQL_MYSQL_URL`
// selects an external server.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect } from "effect";
import type { Connection } from "mysql2/promise";

import type { DatabaseSchema } from "@uncutsql/core";
import { canonicalDatabaseSchema, dialect, toDatabaseSchema } from "@uncutsql/mysql";
import { schemas } from "@uncutsql/mysql/conformance";
import { nativeServer, serverVersion } from "@uncutsql/mysql/native-testing";

import { catalogFingerprint, defaultDatabase } from "../src/catalog.ts";
import {
  checkNameCase,
  openConnection,
  parseTarget,
  readLowerCaseTableNames,
  sessionSqlMode,
  setUpSession,
  verifyServerVersion,
} from "../src/connection.ts";
import type { MysqlConnection, MysqlSession } from "../src/connection.ts";
import { inspectDatabase } from "../src/inspect.ts";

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
          const [before] = await connection.query("SELECT @@SESSION.sql_mode AS mode");
          assert.match(String(before?.["mode"]), /ANSI_QUOTES/);
          await Effect.runPromise(setUpSession(connection));
          const [row] = await connection.query(
            String.raw`SELECT @@SESSION.sql_mode AS mode, @@SESSION.lock_wait_timeout AS lockWait, @@SESSION.foreign_key_checks AS fk, @@SESSION.collation_connection AS coll, 'a\'b' AS esc, CHARSET('x') AS cs`,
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
    const setting = await Effect.runPromise(readLowerCaseTableNames(connection));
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

for (const fixture of schemas) {
  test(
    `${fixture.file}: the canonical live model is the canonical desired model`,
    { skip: server.skip },
    async () => {
      const model = modelOf(fixture.text);
      await withSchema(fixture.text, async (session) => {
        const live = await Effect.runPromise(inspectDatabase(session, databasesOf(model)));
        assert.deepEqual(live.schema, canonicalDatabaseSchema(model, live.defaults));
      });
    },
  );
}

native("live column types cover the closed list, enum quoting included", async () => {
  const sql = String.raw`CREATE TABLE ty (a TINYINT, b TINYINT UNSIGNED, c MEDIUMINT, d BOOL,
    e DECIMAL(12, 4), f FLOAT, g DOUBLE, h DATE, i YEAR, j TIME(2), k TIMESTAMP(6) NULL,
    l CHAR(3) CHARACTER SET ascii, m VARBINARY(9), n BINARY, o TINYTEXT COLLATE utf8mb4_bin,
    p MEDIUMTEXT, q LONGTEXT CHARACTER SET latin1, r TINYBLOB, s BLOB, t MEDIUMBLOB, u LONGBLOB,
    v ENUM('it''s', 'b\\c', 'x,y', ')'), w SET('a', 'b'), x JSON) COLLATE utf8mb3_bin`;
  const model = modelOf(sql);
  await withSchema(sql, async (session) => {
    const live = await Effect.runPromise(inspectDatabase(session));
    assert.deepEqual(live.schema, canonicalDatabaseSchema(model, live.defaults));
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
        canonicalDatabaseSchema(modelOf("CREATE TABLE t (a INT)"), live.defaults),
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
