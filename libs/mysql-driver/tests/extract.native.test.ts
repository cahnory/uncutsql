// `extract` (ADR 0065 Decision 11) against the pinned MySQL server. `UNCUTSQL_MYSQL=off` skips
// these checks with the server's reason.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import mysql from "mysql2/promise";
import type { Connection } from "mysql2/promise";

import { formatExtractOmissions } from "@uncutsql/core";
import type { ExtractResult } from "@uncutsql/core";
import { dialect, toDatabaseSchema } from "@uncutsql/mysql";
import { schemas } from "@uncutsql/mysql/conformance";
import { nativeServer, quoteName } from "@uncutsql/mysql/native-testing";

import { readConnectionIdentity } from "../src/connection.ts";
import type { MysqlSession } from "../src/connection.ts";
import { externalMismatches } from "../src/externals.ts";
import { executor } from "../src/index.ts";
import { externalCheckOptions, mysqlProfile } from "../src/profile.ts";
import { interceptStatements } from "./fake-server.ts";
import { assertRoundTrip } from "./round-trip.ts";
import { runDatabases } from "./run-databases.ts";

const server = nativeServer();
const run = runDatabases();
const app = run.named("app");
const other = run.named("other");
const outside = run.named("outside");

interface Run {
  /** A connection to the connection database. */
  readonly client: Connection;
  readonly extract: (managedSchemas?: readonly string[]) => Promise<ExtractResult>;
  readonly fails: (managedSchemas?: readonly string[]) => Promise<string>;
}

const statements = async (client: Connection, sql: readonly string[]): Promise<void> => {
  for (const statement of sql) {
    await client.query(statement);
  }
};

/** Runs `body` on fresh databases `app` (connected to), `other` and `outside`, then drops them. */
const withDatabases = async (body: (context: Run) => Promise<void>): Promise<void> => {
  const cluster = await server.cluster();
  try {
    const client = await mysql.createConnection(cluster.connection());
    try {
      await statements(client, [
        ...[app, other, outside].map((name) => `CREATE DATABASE ${quoteName(name)}`),
        `USE ${quoteName(app)}`,
      ]);
      const operation = (managedSchemas?: readonly string[]) =>
        executor.extract!(
          cluster.target(app),
          managedSchemas === undefined ? {} : { managedSchemas },
        );
      await body({
        client,
        extract: (managedSchemas) => Effect.runPromise(operation(managedSchemas)),
        fails: async (managedSchemas) =>
          (await Effect.runPromise(Effect.flip(operation(managedSchemas)))).message,
      });
    } finally {
      await client.end();
    }
  } finally {
    await run.drop(cluster);
  }
};

/** The omissions, with the run's database prefix removed. */
const omissions = (result: ExtractResult): readonly string[] =>
  formatExtractOmissions(result.omitted).map((line) => line.replaceAll(run.named(""), ""));

const names = (result: ExtractResult): readonly string[] =>
  result.parts.map((part) => part.name.replaceAll(run.named(""), ""));

test("extract: each object the model does not hold is an omission", { skip: server.skip }, () =>
  withDatabases(async ({ client, extract }) => {
    await statements(client, [
      "CREATE TABLE myisam (a INT) ENGINE = MyISAM",
      "CREATE TABLE parted (a INT) PARTITION BY HASH (a) PARTITIONS 2",
      "CREATE TABLE shaped (a INT, g GEOMETRY NOT NULL SRID 0, SPATIAL INDEX sp (g))",
      "CREATE TABLE searched (a TEXT, b INT, FULLTEXT INDEX ft (a), INDEX hidden (b) INVISIBLE)",
      "CREATE TABLE unchecked (a INT, CONSTRAINT loose CHECK (a > 0) NOT ENFORCED)",
      "CREATE TABLE quoted (a VARCHAR(4), CONSTRAINT introduced CHECK (a <> 'q'))",
      "CREATE TABLE supported (p INT NOT NULL, PRIMARY KEY (p))",
      "CREATE TABLE needy (p INT, INDEX only_one (p) INVISIBLE, CONSTRAINT needy_fk FOREIGN KEY (p) REFERENCES supported (p))",
      "CREATE TABLE left_one (id INT NOT NULL, r INT, PRIMARY KEY (id))",
      "CREATE TABLE right_one (id INT NOT NULL, l INT, PRIMARY KEY (id), CONSTRAINT r_fk FOREIGN KEY (l) REFERENCES left_one (id))",
      "ALTER TABLE left_one ADD CONSTRAINT l_fk FOREIGN KEY (r) REFERENCES right_one (id)",
      "CREATE TABLE child (p INT NOT NULL, FOREIGN KEY (p) REFERENCES left_one (id))",
      "CREATE VIEW over_engine AS SELECT a FROM myisam",
      "CREATE VIEW over_view AS SELECT a FROM over_engine",
      "CREATE TABLE gone (a INT)",
      "CREATE VIEW stale AS SELECT a FROM gone",
      "DROP TABLE gone",
      `CREATE TABLE ${quoteName(outside)}.users (id INT NOT NULL, PRIMARY KEY (id))`,
      `CREATE TABLE follows (u INT, FOREIGN KEY (u) REFERENCES ${quoteName(outside)}.users (id))`,
      "CREATE FUNCTION twice(a INT) RETURNS INT DETERMINISTIC RETURN a * 2",
      "CREATE VIEW doubled AS SELECT twice(p) AS d FROM supported",
      "CREATE PROCEDURE nothing() SELECT 1",
      "CREATE TRIGGER stamp BEFORE INSERT ON supported FOR EACH ROW SET NEW.p = NEW.p",
      "CREATE EVENT later ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO SELECT 1",
      "CREATE TABLE noted (a INT COMMENT 'of a', KEY a_key (a) COMMENT 'of the key') COMMENT 'of the table'",
      "CREATE TABLE packed (a INT) ROW_FORMAT = COMPACT",
    ]);
    const result = await extract();
    const introduced = String.raw`definition text is not one complete expression: Expected ")" at 1:17, found "\\'q\\')"`;
    assert.deepEqual(omissions(result), [
      "unsupported event app.later",
      "unsupported foreign key app.left_one.l_fk (loop of app.left_one, app.right_one)",
      "unsupported MyISAM table app.myisam",
      "unsupported invisible index app.needy.only_one (a foreign key needs the index, so its table is left out)",
      "unsupported table comment app.noted",
      "unsupported column comment app.noted.a",
      "unsupported index comment app.noted.a_key",
      "unsupported procedure app.nothing",
      "unsupported table options app.packed (row_format=COMPACT)",
      "unsupported partitioned table app.parted",
      `unsupported check constraint app.quoted.introduced (${introduced})`,
      "unsupported foreign key app.right_one.r_fk (loop of app.left_one, app.right_one)",
      "unsupported FULLTEXT index app.searched.ft",
      "unsupported invisible index app.searched.hidden",
      "unsupported column type geometry app.shaped.g",
      "unsupported SPATIAL index app.shaped.sp",
      "unsupported view app.stale (app.gone)",
      "unsupported trigger app.stamp",
      "unsupported function app.twice",
      "unsupported NOT ENFORCED check app.unchecked.loose",
      "dependent table app.child (depends on foreign key app.left_one.l_fk)",
      "dependent view app.doubled (depends on function app.twice)",
      "dependent view app.over_engine (depends on MyISAM table app.myisam)",
      "dependent view app.over_view (depends on view app.over_engine)",
    ]);
    // The table with a comment is kept, as the tables whose refused indexes no key needs are.
    assert.deepEqual(names(result).toSorted(), [
      "follows",
      "noted",
      "outside.users",
      "packed",
      "searched",
      "supported",
    ]);
  }),
);

test(
  "extract: a view whose literal has a charset introducer is omitted with its readers",
  { skip: server.skip },
  () =>
    withDatabases(async ({ client, extract }) => {
      await statements(client, [
        "CREATE VIEW latin AS SELECT _latin1'z' AS a",
        "CREATE VIEW `odd``name` AS SELECT _binary'z' AS a",
        "CREATE VIEW over_latin AS SELECT a FROM latin",
        "CREATE VIEW plain AS SELECT '_latin1' AS a",
        "CREATE VIEW numbers AS SELECT 1 AS one",
        "CREATE TABLE gone (a INT)",
        "CREATE VIEW stale AS SELECT a, 'z' AS z FROM gone",
        "DROP TABLE gone",
      ]);
      const shown: string[] = [];
      const result = await interceptStatements(
        (sql, send) => {
          if (sql.startsWith("SHOW CREATE VIEW")) {
            shown.push(sql.slice(sql.lastIndexOf(".") + 1));
          }
          return send();
        },
        () => extract(),
      );
      const introducer = (name: string) =>
        `SHOW CREATE VIEW writes the charset introducer ${name}, which the grammar does not read yet`;
      assert.deepEqual(omissions(result), [
        `unsupported view definition app.latin (${introducer("_latin1")})`,
        `unsupported view definition app.odd\`name (${introducer("_binary")})`,
        "unsupported view app.stale (app.gone)",
        "dependent view app.over_latin (depends on view definition app.latin)",
      ]);
      assert.deepEqual(names(result).toSorted(), ["numbers", "plain"]);
      // Views without a string literal cost no statement.
      assert.deepEqual(shown.toSorted(), ["`latin`", "`odd``name`", "`plain`", "`stale`"]);
    }),
);

/** The external mismatches of the declarations of `result` against the server of `client`. */
const mismatches = (client: Connection, result: ExtractResult) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const session: MysqlSession = {
        query: async (sql) => (await client.query(sql))[0] as Record<string, unknown>[],
      };
      const { externals } = yield* toDatabaseSchema(
        yield* dialect.parse(result.parts.map((part) => part.sql).join("\n")),
      );
      const options = externalCheckOptions(mysqlProfile, yield* readConnectionIdentity(session))!;
      return yield* externalMismatches(session, externals, options);
    }),
  );

/** The declaration of each external table, by its name without the run's prefix. */
const declarations = (result: ExtractResult): Readonly<Record<string, string>> =>
  Object.fromEntries(
    result.parts
      .filter((part) => part.sql.startsWith("DECLARE EXTERNAL TABLE"))
      .map((part) => [
        part.name.replaceAll(run.named(""), ""),
        part.sql
          .replaceAll(run.named(""), "")
          .replaceAll("`", "")
          .replace(/;?\s+/g, " ")
          .trim()
          .replace(/;$/, ""),
      ]),
  );

test(
  "extract: the tables that foreign keys and views read are declared external",
  { skip: server.skip },
  () =>
    withDatabases(async ({ client, extract }) => {
      const there = quoteName(outside);
      await statements(client, [
        `CREATE TABLE ${there}.users (id INT NOT NULL, email VARCHAR(20), secret INT, PRIMARY KEY (id), UNIQUE (email))`,
        `CREATE TABLE ${there}.pairs (a INT NOT NULL, b INT NOT NULL, note TEXT, PRIMARY KEY (b, a))`,
        `CREATE TABLE ${there}.wide (x INT, Label ENUM('a','b') NOT NULL, g GEOMETRY, z INT)`,
        `CREATE TABLE ${there}.counted (n INT)`,
        `CREATE TABLE by_id (u INT, FOREIGN KEY (u) REFERENCES ${there}.users (id))`,
        `CREATE TABLE by_email (e VARCHAR(20), FOREIGN KEY (e) REFERENCES ${there}.users (email))`,
        `CREATE TABLE by_pair (b INT, a INT, FOREIGN KEY (b, a) REFERENCES ${there}.pairs (b, a))`,
        `CREATE VIEW labels AS SELECT w.Label FROM ${there}.wide AS w WHERE w.x > 0`,
        `CREATE VIEW emails AS SELECT email FROM ${there}.users`,
        `CREATE VIEW ones AS SELECT 1 AS one FROM ${there}.counted`,
      ]);
      const result = await extract();
      assert.deepEqual(result.omitted, []);
      assert.deepEqual(declarations(result), {
        "outside.counted": "DECLARE EXTERNAL TABLE outside.counted ()",
        "outside.pairs":
          "DECLARE EXTERNAL TABLE outside.pairs ( a INT NOT NULL, b INT NOT NULL, PRIMARY KEY (b, a) )",
        "outside.users":
          "DECLARE EXTERNAL TABLE outside.users ( id INT NOT NULL, email VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci, PRIMARY KEY (id), UNIQUE (email) )",
        "outside.wide":
          "DECLARE EXTERNAL TABLE outside.wide ( x INT, Label ENUM('a', 'b') CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL )",
      });
      assert.deepEqual(await mismatches(client, result), []);
    }),
);

test(
  "extract: an external table or view that cannot be declared is omitted with its readers",
  { skip: server.skip },
  () =>
    withDatabases(async ({ client, extract }) => {
      const there = quoteName(outside);
      await statements(client, [
        "SET SESSION restrict_fk_on_non_standard_key = 0",
        `CREATE TABLE ${there}.base (a INT, KEY (a))`,
        `CREATE TABLE ${there}.myisam (a INT) ENGINE = MyISAM`,
        `CREATE TABLE ${there}.parted (a INT) PARTITION BY HASH (a) PARTITIONS 2`,
        `CREATE TABLE ${there}.shaped (g GEOMETRY)`,
        `CREATE VIEW ${there}.seen AS SELECT a FROM ${there}.base`,
        `CREATE TABLE loose (a INT, FOREIGN KEY (a) REFERENCES ${there}.base (a))`,
        "CREATE VIEW over_loose AS SELECT a FROM loose",
        `CREATE VIEW over_myisam AS SELECT a FROM ${there}.myisam`,
        `CREATE VIEW over_parted AS SELECT a FROM ${there}.parted`,
        `CREATE VIEW over_shaped AS SELECT g FROM ${there}.shaped`,
        `CREATE VIEW over_view AS SELECT a FROM ${there}.seen`,
        "CREATE VIEW over_system AS SELECT TABLE_NAME FROM information_schema.TABLES",
        "CREATE TABLE kept (a INT)",
      ]);
      const result = await extract();
      assert.deepEqual(omissions(result), [
        "unsupported external table information_schema.TABLES (a table of a system database)",
        "unsupported external table outside.base (has no unique key on (a))",
        "unsupported external table outside.myisam (is a MyISAM table, not InnoDB)",
        "unsupported external table outside.parted (is a partitioned table)",
        "unsupported external view outside.seen",
        "unsupported external table outside.shaped (column g has the unsupported type geometry)",
        "dependent table app.loose (depends on external table outside.base)",
        "dependent view app.over_loose (depends on table app.loose)",
        "dependent view app.over_myisam (depends on external table outside.myisam)",
        "dependent view app.over_parted (depends on external table outside.parted)",
        "dependent view app.over_shaped (depends on external table outside.shaped)",
        "dependent view app.over_system (depends on external table information_schema.TABLES)",
        "dependent view app.over_view (depends on external view outside.seen)",
      ]);
      assert.deepEqual(names(result), ["kept"]);
    }),
);

test(
  "extract: two managed databases are written whole and replay to the same schema",
  { skip: server.skip },
  () =>
    withDatabases(async ({ client, extract }) => {
      const there = quoteName(other);
      await statements(client, [
        `CREATE TABLE ${there}.p (id INT NOT NULL, label VARCHAR(20) DEFAULT 'x', PRIMARY KEY (id))`,
        `CREATE TABLE t (id INT NOT NULL AUTO_INCREMENT, p INT, a INT DEFAULT 3, twice INT AS (a * 2) STORED,
          PRIMARY KEY (id), KEY fx ((a + 1)), CONSTRAINT positive CHECK (a > 0),
          CONSTRAINT t_fk FOREIGN KEY (p) REFERENCES ${there}.p (id) ON DELETE CASCADE)`,
        "CREATE VIEW v AS SELECT a FROM t WHERE a > 0",
        `CREATE VIEW ${there}.w AS SELECT id FROM t`,
        "CREATE TABLE __uncutsql_migrations (id INT)",
        "CREATE TABLE __uncutsql_progress (id INT)",
      ]);
      const result = await extract([other]);
      assert.deepEqual(result.omitted, []);
      assert.deepEqual(names(result).toSorted(), ["other", "other.p", "other.w", "t", "v"]);
      assert.deepEqual(result.notes, [`Not extracted (not in managedSchemas): ${outside}`]);
      assert.ok(result.parts.every((part) => !part.sql.includes("__uncutsql")));

      await statements(client, [
        `DROP DATABASE ${quoteName(app)}`,
        `DROP DATABASE ${there}`,
        `CREATE DATABASE ${quoteName(app)}`,
        `USE ${quoteName(app)}`,
      ]);
      for (const part of result.parts) {
        for (const statement of part.sql.split(/;\s*\n/).filter((sql) => sql.trim() !== "")) {
          await client.query(statement);
        }
      }
      assert.deepEqual((await extract([other])).parts, result.parts);
    }),
);

test(
  "extract: a schema that does not read back fails with the objects' names",
  { skip: server.skip },
  () =>
    withDatabases(async ({ client, fails }) => {
      await statements(client, [
        "CREATE TABLE p (id INT NOT NULL, PRIMARY KEY (id))",
        "CREATE TABLE c (p INT, CONSTRAINT c_fk FOREIGN KEY (p) REFERENCES p (id))",
      ]);
      // The index that the foreign key needs is hidden from the inspection, as a concurrent DDL
      // could: the written table reads back with it.
      const message = await interceptStatements(
        async (sql, send) => {
          const rows = await send();
          return sql.includes("INDEX_TYPE AS indexType")
            ? rows.filter((row) => row["name"] !== "c_fk")
            : rows;
        },
        () => fails(),
      );
      assert.equal(
        message,
        "Extracted schema does not read back as the database: table " + app + ".c",
      );
    }),
);

test("extract: scope errors name the database", { skip: server.skip }, () =>
  withDatabases(async ({ fails }) => {
    assert.equal(
      await fails([run.named("absent")]),
      `Database ${run.named("absent")} is in managedSchemas but the server has no such database; create it or remove it from managedSchemas`,
    );
  }),
);

test("extract loses nothing of any valid schema fixture", { skip: server.skip }, async (t) => {
  const cluster = await server.cluster();
  for (const fixture of schemas) {
    await t.test(fixture.file, () =>
      assertRoundTrip({
        cluster,
        database: app,
        setup: async (client) => {
          await client.query(fixture.text);
        },
      }),
    );
  }
});
