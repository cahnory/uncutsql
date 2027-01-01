// `extract` of ADR 0065 Decision 11 against the server's own catalog texts. Registered by
// `tests/native.test.ts` so that the package's native checks still share one server process.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type { Connection, RowDataPacket } from "mysql2/promise";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, TableIdentity } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  restoreDefinitions,
  schema,
  schemaParts,
  toDatabaseSchema,
  trivia,
} from "../../src/index.ts";
import type { ExtractDefinitions } from "../../src/index.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { NativeServer } from "./server.ts";

const schemaDocument = document(schema, trivia);

const other = "uncutsql_probe_extract_other";

const pair = { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" };

/** The canonical model of `sql`, as introspection of the database it builds returns it. */
const canonicalOf = (sql: string): DatabaseSchema =>
  Effect.runSync(
    schemaDocument.decode(sql).pipe(
      Effect.flatMap((statements) => toDatabaseSchema(statements)),
      Effect.flatMap((model) => canonicalDatabaseSchema(model, { connection: pair, server: pair })),
    ),
  );

const run = async (client: Connection, sql: string): Promise<void> => {
  for (const statement of Effect.runSync(schemaDocument.decode(sql))) {
    await client.query(Effect.runSync(schemaDocument.encode([statement])));
  }
};

/** The catalog texts of the connection database and `other`, addressed as the model is. */
const catalogTexts = async (
  client: Connection,
): Promise<{ connectionDatabase: string; definitions: ExtractDefinitions }> => {
  const [current] = await client.query<RowDataPacket[]>("SELECT DATABASE() AS db");
  const connectionDatabase = String(current[0]!["db"]);
  const databases = [connectionDatabase, other];
  const read = async (sql: string) => (await client.query<RowDataPacket[]>(sql, [databases]))[0];
  const identity = (row: RowDataPacket): TableIdentity => ({
    name: String(row["tbl"]),
    ...(row["db"] === connectionDatabase ? {} : { schema: String(row["db"]) }),
  });
  const checks = await read(
    `SELECT t.TABLE_SCHEMA AS db, t.TABLE_NAME AS tbl, t.CONSTRAINT_NAME AS name,
       c.CHECK_CLAUSE AS text
     FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS t JOIN INFORMATION_SCHEMA.CHECK_CONSTRAINTS c
       USING (CONSTRAINT_SCHEMA, CONSTRAINT_NAME)
     WHERE t.TABLE_SCHEMA IN (?) AND t.CONSTRAINT_TYPE = 'CHECK'`,
  );
  const columns = await read(
    `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS tbl, COLUMN_NAME AS name,
       IF(GENERATION_EXPRESSION = '', COLUMN_DEFAULT, GENERATION_EXPRESSION) AS text
     FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA IN (?)`,
  );
  const indexes = await read(
    `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS tbl, INDEX_NAME AS name, SEQ_IN_INDEX AS position,
       EXPRESSION AS text
     FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA IN (?) AND EXPRESSION IS NOT NULL`,
  );
  const views = await read(
    `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS tbl, VIEW_DEFINITION AS text
     FROM INFORMATION_SCHEMA.VIEWS WHERE TABLE_SCHEMA IN (?)`,
  );
  return {
    connectionDatabase,
    definitions: {
      checks: checks.map((row) => ({
        name: String(row["name"]),
        table: identity(row),
        text: String(row["text"]),
      })),
      columns: columns
        .filter((row) => row["text"] !== null)
        .map((row) => ({
          column: String(row["name"]),
          table: identity(row),
          text: String(row["text"]),
        })),
      indexes: indexes.map((row) => ({
        name: String(row["name"]),
        position: Number(row["position"]),
        table: identity(row),
        text: String(row["text"]),
      })),
      views: await Promise.all(
        views.map(async (row) => {
          const [created] = await client.query<RowDataPacket[]>("SHOW CREATE VIEW ??.??", [
            row["db"],
            row["tbl"],
          ]);
          return {
            statement: String(created[0]!["Create View"]),
            text: String(row["text"]),
            view: identity(row),
          };
        }),
      ),
    },
  };
};

/** `model` is the text of the live model, when the catalog states it differently from `sql`. */
const restored = async (client: Connection, sql: string, model = sql) => {
  await run(client, sql);
  const { connectionDatabase, definitions } = await catalogTexts(client);
  const result = Effect.runSync(
    restoreDefinitions(canonicalOf(model), definitions, { connectionDatabase }),
  );
  return { connectionDatabase, ...result };
};

const source = `
  CREATE DATABASE ${other};
  CREATE TABLE ${other}.p (id INT NOT NULL, PRIMARY KEY (id));
  CREATE TABLE d (
    i INT DEFAULT -5, u BIGINT UNSIGNED DEFAULT 18446744073709551615,
    m DECIMAL(10, 3) DEFAULT 2.5, f FLOAT DEFAULT 1e20, g DOUBLE DEFAULT 1.5e-30,
    b BOOLEAN DEFAULT TRUE, y YEAR DEFAULT 99, z YEAR DEFAULT 0,
    c CHAR(8) DEFAULT 'a ', v VARCHAR(40) DEFAULT 'it''s \\\\ x', w VARCHAR(40) DEFAULT '\\n\\t\\0z',
    ve VARCHAR(4) DEFAULT '', e ENUM('a', 'é') DEFAULT 'é', s SET('x', 'y') DEFAULT 'y,x',
    da DATE DEFAULT '2020-1-2', ti TIME(3) DEFAULT '1:2:3',
    dt DATETIME DEFAULT '2020-01-02 03:04:05',
    nw DATETIME(2) DEFAULT CURRENT_TIMESTAMP(2) ON UPDATE CURRENT_TIMESTAMP(2),
    ex INT DEFAULT (1 + 1)
  );
  CREATE TABLE t (
    id INT NOT NULL, a INT, p INT,
    st INT AS (a * 2) STORED, vi INT AS (a % 3) VIRTUAL,
    PRIMARY KEY (id),
    CONSTRAINT positive CHECK (a > 0 AND st < 100 OR a IS NULL),
    INDEX fx ((a + 1), a DESC),
    FOREIGN KEY (p) REFERENCES ${other}.p (id) ON DELETE CASCADE
  );
  CREATE VIEW v AS SELECT a, a + 1 AS n FROM t WHERE a > 0 ORDER BY a LIMIT 3;
  CREATE VIEW ${other}.w AS SELECT id FROM ${other}.p UNION SELECT id FROM t;
  CREATE VIEW plain AS SELECT \x27z\x27 AS z, a FROM t;
`;

const refusedSource = `
  CREATE TABLE introducer (a VARCHAR(4), CONSTRAINT quoted CHECK (a <> 'q'));
  CREATE TABLE binary_default (a BINARY(3) DEFAULT 'ab');
  CREATE TABLE stamp (a TIMESTAMP NULL DEFAULT '2020-01-02 03:04:05');
  CREATE TABLE members (a ENUM('a', '😀'));
  CREATE TABLE emoji (a VARCHAR(4) DEFAULT '😀');
  CREATE TABLE x (a INT);
  CREATE TABLE z (b INT);
  CREATE VIEW joined AS SELECT x.a FROM x JOIN z ON x.a = z.b;
  CREATE VIEW lost AS SELECT '😀' AS l FROM x;
`;

export const registerExtractProbes = (server: NativeServer): void => {
  test(
    "extract: the written parts rebuild a database with an equal catalog snapshot",
    { skip: server.skip },
    async () => {
      const original = await server.withDatabase(async (client) => {
        const result = await restored(client, source);
        assert.deepEqual(result.refusals, []);
        const parts = Effect.runSync(
          schemaParts(result.model, { connectionDatabase: result.connectionDatabase }),
        );
        return {
          snapshot: await catalogSnapshot(client, [other]),
          sql: parts.map((part) => part.sql).join("\n"),
        };
      });
      await server.withDatabase(async (client) => {
        await run(client, original.sql);
        assert.deepEqual(await catalogSnapshot(client, [other]), original.snapshot);
      });
    },
  );

  test("extract: catalog texts it cannot restore are refused", { skip: server.skip }, async () => {
    await server.withDatabase(async (client) => {
      // The grammar does not read introducers, so the server creates this view from its own text.
      await client.query("CREATE VIEW introduced AS SELECT _latin1\x27z\x27 AS a");
      // The catalog writes the enum member as "?", so the live model holds that.
      const { model, refusals } = await restored(
        client,
        refusedSource,
        `${refusedSource.replace("ENUM('a', '😀')", "ENUM('a', '?')")}
          CREATE VIEW introduced AS SELECT 'z' AS a;`,
      );
      const [type] = await client.query<RowDataPacket[]>(
        "SELECT COLUMN_TYPE AS type FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'members'",
      );
      assert.equal(type[0]!["type"], "enum('a','?')");
      const reasons = new Map(refusals.map((item) => [item.name, item.detail]));
      const binary =
        "the catalog writes a binary default in hexadecimal, which the grammar does not read yet";
      const lost = "which may stand for a character outside the Basic Multilingual Plane";
      assert.match(
        reasons.get("introducer.quoted")!,
        /^definition text is not one complete expression: /,
      );
      assert.equal(reasons.get("binary_default.a"), binary);
      assert.equal(
        reasons.get("stamp.a"),
        "a literal TIMESTAMP default is read in the session's time_zone",
      );
      assert.equal(reasons.get("members.a"), `a member of the enum holds "?", ${lost}`);
      assert.equal(reasons.get("emoji.a"), `the default holds "?", ${lost}`);
      assert.match(reasons.get("joined")!, /^definition text is not one complete query: /);
      assert.equal(reasons.get("lost"), `a string literal holds "?", ${lost}`);
      assert.equal(
        reasons.get("introduced"),
        "SHOW CREATE VIEW writes the charset introducer _latin1, which the grammar does not read yet",
      );
      assert.equal(refusals.length, 8);
      assert.deepEqual(
        model.tables.map((table) => table.name),
        ["x", "z"],
      );
      assert.equal(model.views, undefined);
    });
  });
};
