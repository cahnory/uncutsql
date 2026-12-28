// Transactions and savepoints (ADR 0075 Decision 3.2, PGS-02-4): after a rollback, the replay,
// written back by `fromDatabaseSchema`, gives PostgreSQL's catalog. Block rules (Decision 4, PGS-02-5):
// the refusals are the engine's. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { catalogSnapshot } from "./catalog.ts";
import { values } from "./expand-contract.ts";
import type { Client, Native } from "./expand-contract.ts";
import { outcome } from "./function-languages.ts";
import type { NativeServer } from "./server.ts";
import { throughModel } from "./table-properties.ts";

const setup = `CREATE TABLE t (a integer NOT NULL, b text);
CREATE INDEX t_a ON t (a);
CREATE TYPE e AS ENUM ('a');
CREATE SEQUENCE q;
COMMENT ON TABLE t IS 'kept';\n`;

const changes = `CREATE TABLE u (id serial PRIMARY KEY, x e);
ALTER TABLE t ADD c integer;
ALTER TABLE t RENAME TO renamed;
DROP INDEX t_a;
CREATE INDEX renamed_b ON renamed (b);
ALTER TYPE e ADD VALUE 'b';
ALTER SEQUENCE q INCREMENT BY 5;
COMMENT ON TABLE renamed IS 'gone';`;

const scripts: readonly (readonly [name: string, script: string])[] = [
  ["ROLLBACK", `${setup}BEGIN;\n${changes}\nROLLBACK;`],
  [
    "ROLLBACK TO",
    `${setup}BEGIN;
CREATE TABLE kept (a integer);
SAVEPOINT s;
${changes}
ROLLBACK TO s;
CREATE INDEX t_b ON t (b);
COMMIT;`,
  ],
];

/** Changes that lock no existing table against the catalog queries. */
const preparedChanges = `CREATE TABLE u (id serial PRIMARY KEY, x e);
CREATE TYPE f AS ENUM ('b');
CREATE INDEX t_b ON t (b);
ALTER SEQUENCE q INCREMENT BY 5;
COMMENT ON TABLE t IS 'gone';`;

const table = "CREATE TABLE t (a integer)";
const partitioned = [
  "CREATE TABLE p (a integer) PARTITION BY LIST (a)",
  "CREATE TABLE p1 PARTITION OF p FOR VALUES IN (1)",
];
const create = (name = "s", parameters = "connect = false", publications = "p") =>
  `CREATE SUBSCRIPTION ${name} CONNECTION 'dbname=x' PUBLICATION ${publications} WITH (${parameters})`;
const disabled = [create()];
const enabled = [create(), "ALTER SUBSCRIPTION s ENABLE"];

/**
 * A statement, after the statements it needs. `block` sends them all inside a transaction block,
 * which is rolled back; without it, the statement runs on its own. A form that needs another
 * server or a path is refused before it uses it.
 */
interface Refusal {
  readonly before?: readonly string[];
  readonly block: boolean;
  readonly sql: string;
}
const inside = (sql: string, before?: readonly string[]): Refusal => ({
  ...(before === undefined ? {} : { before }),
  block: true,
  sql,
});

const refusals: readonly Refusal[] = [
  inside("CREATE INDEX CONCURRENTLY i ON t (a)", [table]),
  inside("CREATE INDEX CONCURRENTLY i ON nothing (a)"),
  inside("DROP INDEX CONCURRENTLY i", [table, "CREATE INDEX i ON t (a)"]),
  inside("DROP INDEX CONCURRENTLY nothing"),
  inside("ALTER TABLE p DETACH PARTITION p1 CONCURRENTLY", partitioned),
  inside("ALTER TABLE nothing DETACH PARTITION p1 CONCURRENTLY"),
  inside("CREATE DATABASE pgt_block"),
  inside("DROP DATABASE nothing"),
  inside("DROP DATABASE IF EXISTS nothing"),
  inside("ALTER DATABASE nothing SET TABLESPACE nowhere"),
  inside("CREATE TABLESPACE pgt_block LOCATION '/nowhere'"),
  inside("DROP TABLESPACE nothing"),
  inside("ALTER SYSTEM SET work_mem = '1MB'"),
  inside(create("s", "enabled = false")),
  inside(create("s", "enabled = false"), disabled),
  inside("ALTER SUBSCRIPTION nothing REFRESH PUBLICATION"),
  inside("ALTER SUBSCRIPTION s REFRESH PUBLICATION", disabled),
  inside("ALTER SUBSCRIPTION s REFRESH PUBLICATION", enabled),
  inside("ALTER SUBSCRIPTION s SET PUBLICATION q", disabled),
  inside("ALTER SUBSCRIPTION s SET PUBLICATION q", enabled),
  inside("ALTER SUBSCRIPTION s ADD PUBLICATION q", enabled),
  inside("ALTER SUBSCRIPTION s DROP PUBLICATION p", [
    create("s", "connect = false", "p, q"),
    "ALTER SUBSCRIPTION s ENABLE",
  ]),
  inside("ALTER SUBSCRIPTION s SET (failover = false)", disabled),
  inside("ALTER SUBSCRIPTION s SET (failover = true)", enabled),
  inside("ALTER SUBSCRIPTION s SET (two_phase = false)", disabled),
  inside("ALTER SUBSCRIPTION s SET (two_phase = false, failover = true)", disabled),
  inside("DROP SUBSCRIPTION s", disabled),
  inside("DROP SUBSCRIPTION nothing"),
  ...[
    "LOCK TABLE t IN ACCESS EXCLUSIVE MODE",
    "LOCK TABLE nothing IN ACCESS EXCLUSIVE MODE",
    "SAVEPOINT s",
    "RELEASE SAVEPOINT s",
    "ROLLBACK TO SAVEPOINT s",
    "COMMIT AND CHAIN",
    "ROLLBACK AND CHAIN",
  ].map((sql): Refusal => ({ before: [table], block: false, sql })),
];

const sqlStates: ReadonlyMap<string, string> = new Map([
  ["InTransactionBlock", "25001"],
  ["UnmatchedTransaction", "25P01"],
]);

/** Refused in a read-only transaction before PostgreSQL looks any name up. */
const utility = [
  "CREATE TABLE u (a integer)",
  "CREATE TEMP TABLE u (a integer)",
  "CREATE TABLE u AS SELECT 1 AS a",
  "SELECT 1 AS a INTO u",
  "CREATE VIEW w AS SELECT 1 AS a",
  "CREATE MATERIALIZED VIEW w AS SELECT 1 AS a",
  "CREATE INDEX i ON nothing (a)",
  "CREATE INDEX CONCURRENTLY i ON nothing (a)",
  "CREATE SCHEMA s",
  "CREATE SEQUENCE s",
  "CREATE TYPE x AS ENUM ('a')",
  "CREATE TYPE x AS (a integer)",
  "CREATE TYPE x AS RANGE (subtype = integer)",
  "CREATE TYPE x",
  "CREATE DOMAIN x AS integer",
  "CREATE FUNCTION g() RETURNS integer LANGUAGE sql AS 'SELECT 1'",
  "CREATE PROCEDURE g() LANGUAGE sql AS 'SELECT 1'",
  "CREATE EXTENSION nothing",
  "CREATE ROLE pgt_read_only",
  "CREATE DATABASE pgt_read_only",
  "CREATE TABLESPACE pgt_read_only LOCATION '/nowhere'",
  "CREATE OPERATOR CLASS x FOR TYPE integer USING btree AS STORAGE integer",
  "CREATE OPERATOR FAMILY x USING btree",
  "CREATE TEXT SEARCH DICTIONARY x (TEMPLATE = simple)",
  "CREATE TEXT SEARCH CONFIGURATION x (COPY = simple)",
  "CREATE FOREIGN DATA WRAPPER x",
  "CREATE SERVER x FOREIGN DATA WRAPPER nothing",
  "CREATE USER MAPPING FOR PUBLIC SERVER nothing",
  "CREATE ACCESS METHOD x TYPE INDEX HANDLER nothing",
  "ALTER TABLE nothing ADD a integer",
  "ALTER TABLE ALL IN TABLESPACE pg_default SET TABLESPACE pg_default",
  "ALTER INDEX nothing RENAME TO other",
  "ALTER VIEW nothing RENAME TO other",
  "ALTER MATERIALIZED VIEW nothing RENAME TO other",
  "ALTER SEQUENCE nothing INCREMENT BY 2",
  "ALTER SCHEMA nothing RENAME TO other",
  "ALTER TYPE nothing ADD VALUE 'b'",
  "ALTER DOMAIN nothing SET NOT NULL",
  "ALTER FUNCTION nothing() RENAME TO other",
  "ALTER EXTENSION nothing UPDATE",
  "ALTER EVENT TRIGGER nothing DISABLE",
  "ALTER FOREIGN DATA WRAPPER nothing RENAME TO other",
  "ALTER USER MAPPING FOR PUBLIC SERVER nothing OPTIONS (ADD a 'b')",
  "ALTER OPERATOR CLASS nothing USING btree RENAME TO other",
  "ALTER OPERATOR FAMILY nothing USING btree RENAME TO other",
  "ALTER TEXT SEARCH DICTIONARY nothing (a = b)",
  "ALTER TEXT SEARCH CONFIGURATION nothing RENAME TO other",
  "ALTER LARGE OBJECT 1 OWNER TO CURRENT_USER",
  "ALTER ROLE nothing RENAME TO other",
  "ALTER GROUP nothing ADD USER other",
  "ALTER DATABASE nothing RENAME TO other",
  "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO PUBLIC",
  "DROP TABLE IF EXISTS nothing",
  "DROP INDEX nothing",
  "DROP FOREIGN TABLE nothing",
  "DROP MATERIALIZED VIEW nothing",
  "DROP OPERATOR CLASS nothing USING btree",
  "DROP TEXT SEARCH TEMPLATE nothing",
  "DROP USER MAPPING FOR PUBLIC SERVER nothing",
  "DROP ACCESS METHOD nothing",
  "DROP EVENT TRIGGER nothing",
  "DROP OWNED BY CURRENT_USER",
  "REASSIGN OWNED BY CURRENT_USER TO CURRENT_USER",
  "TRUNCATE nothing",
  "COMMENT ON TABLE nothing IS 'x'",
  "SECURITY LABEL ON TABLE nothing IS 'x'",
  "GRANT SELECT ON nothing TO PUBLIC",
  "REVOKE SELECT ON nothing FROM PUBLIC",
  "GRANT nothing TO CURRENT_USER",
  "REVOKE nothing FROM CURRENT_USER",
  "REFRESH MATERIALIZED VIEW nothing",
  "IMPORT FOREIGN SCHEMA s FROM SERVER nothing INTO public",
];

const relations = [
  "CREATE TABLE t (a integer)",
  "CREATE TEMP TABLE tt (a integer)",
  "CREATE SEQUENCE q",
  "CREATE VIEW v AS SELECT a FROM t",
];
const rows = [
  "INSERT INTO t VALUES (1)",
  "INSERT INTO tt VALUES (1)",
  "INSERT INTO nothing VALUES (1)",
  "INSERT INTO tt SELECT a FROM t",
  "INSERT INTO tt SELECT a FROM t FOR UPDATE",
  "UPDATE v SET a = 1",
  "UPDATE tt SET a = t.a FROM t",
  "DELETE FROM t WHERE false",
  "DELETE FROM tt",
  "MERGE INTO t USING tt ON t.a = tt.a WHEN MATCHED THEN DELETE",
  "MERGE INTO tt USING t ON t.a = tt.a WHEN MATCHED THEN DELETE",
  "WITH w AS (DELETE FROM t RETURNING a) INSERT INTO tt SELECT a FROM w",
  "WITH w AS (DELETE FROM tt RETURNING a) SELECT a FROM w",
  "WITH w AS (DELETE FROM t RETURNING a) SELECT a FROM w",
  "SELECT a FROM t",
  "SELECT a FROM t FOR UPDATE",
  "SELECT a FROM t FOR NO KEY UPDATE",
  "SELECT a FROM v FOR KEY SHARE",
  "SELECT a FROM (SELECT a FROM t) AS s FOR SHARE OF s",
  "SELECT (SELECT a FROM t FOR UPDATE) AS a",
  "SELECT a FROM tt FOR UPDATE",
  "SELECT tt.a FROM t, tt FOR UPDATE OF tt",
  "PREPARE p AS INSERT INTO t VALUES (1)",
  "LOCK TABLE t IN ACCESS EXCLUSIVE MODE",
  "SAVEPOINT s",
  "SET CONSTRAINTS ALL DEFERRED",
  "SET ROLE NONE",
  "ALTER SYSTEM SET work_mem = '1MB'",
];

const characteristics = "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY";
const defaults = [
  [characteristics, "CREATE TABLE u (a integer)"],
  [characteristics, "BEGIN READ WRITE", "CREATE TABLE u (a integer)"],
  ["BEGIN", characteristics, "CREATE TABLE u (a integer)"],
  ["BEGIN", characteristics, "ROLLBACK", "CREATE TABLE u (a integer)"],
  ["BEGIN", characteristics, "COMMIT AND CHAIN", "CREATE TABLE u (a integer)"],
  [
    "BEGIN",
    "SAVEPOINT s",
    characteristics,
    "ROLLBACK TO s",
    "ROLLBACK",
    "CREATE TABLE u (a integer)",
  ],
  ["BEGIN", "SAVEPOINT s", "SET TRANSACTION READ ONLY", "RELEASE s", "CREATE TABLE u (a integer)"],
  [
    "BEGIN",
    "SAVEPOINT s",
    "SET TRANSACTION READ ONLY",
    "ROLLBACK TO s",
    "CREATE TABLE u (a integer)",
  ],
  [
    "BEGIN",
    "SAVEPOINT s",
    "SET TRANSACTION READ ONLY",
    "COMMIT AND CHAIN",
    "CREATE TABLE u (a integer)",
  ],
  ["BEGIN READ ONLY", "ROLLBACK AND CHAIN", "CREATE TABLE u (a integer)"],
];

const serializable = "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE";
const afterQuery = [
  "ISOLATION LEVEL SERIALIZABLE",
  "ISOLATION LEVEL READ UNCOMMITTED",
  "ISOLATION LEVEL READ COMMITTED",
  "READ ONLY",
  "READ WRITE",
  "DEFERRABLE",
  "NOT DEFERRABLE",
  "READ ONLY, READ WRITE",
];
const setTransaction = [
  ...[
    ["BEGIN", "SELECT 1"],
    ["BEGIN READ ONLY", "SELECT 1"],
    ["BEGIN", "SAVEPOINT s"],
    ["BEGIN READ ONLY", "SAVEPOINT s"],
  ].flatMap((before) => afterQuery.map((modes) => [...before, `SET TRANSACTION ${modes}`])),
  ...[
    "PREPARE p AS SELECT 1",
    "DEALLOCATE ALL",
    "LOCK TABLE t IN ACCESS EXCLUSIVE MODE",
    "SET CONSTRAINTS ALL DEFERRED",
    "SET ROLE NONE",
    "RESET ROLE",
    "CREATE TABLE u (a integer)",
  ]
    .filter((sql) => sql !== "DEALLOCATE ALL")
    .map((sql) => ["CREATE TABLE t (a integer)", "BEGIN", sql, serializable]),
  ["SELECT 1", serializable],
  ["BEGIN", "SELECT 1", "COMMIT AND CHAIN", serializable],
  ["BEGIN", "SAVEPOINT s", "SELECT 1", "ROLLBACK TO s", "RELEASE s", serializable],
];

const constraints = [
  "CREATE SCHEMA other",
  "CREATE TABLE p (id integer PRIMARY KEY)",
  "CREATE TABLE c (a integer CONSTRAINT fk REFERENCES p DEFERRABLE, b integer NOT NULL, CONSTRAINT positive CHECK (b > 0), CONSTRAINT u UNIQUE (b) INITIALLY DEFERRED)",
  "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'",
  "CREATE CONSTRAINT TRIGGER ct AFTER INSERT ON c DEFERRABLE FOR EACH ROW EXECUTE FUNCTION f()",
  "CREATE CONSTRAINT TRIGGER it AFTER INSERT ON c FOR EACH ROW EXECUTE FUNCTION f()",
  "CREATE TEMP TABLE tt (a integer CONSTRAINT positive UNIQUE DEFERRABLE)",
  "CREATE DOMAIN d AS integer CONSTRAINT dc CHECK (VALUE > 0)",
  "CREATE TABLE r (a integer PRIMARY KEY DEFERRABLE) PARTITION BY LIST (a)",
  "CREATE TABLE r1 PARTITION OF r FOR VALUES IN (1)",
];
const setConstraints = [
  "ALL DEFERRED",
  "fk, public.u, ct DEFERRED",
  "positive DEFERRED",
  "public.positive DEFERRED",
  "pg_temp.positive DEFERRED",
  "p_pkey IMMEDIATE",
  "p_pkey DEFERRED",
  "p_id_not_null IMMEDIATE",
  "c_b_not_null IMMEDIATE",
  "it DEFERRED",
  "it IMMEDIATE",
  "dc DEFERRED",
  "dc IMMEDIATE",
  "r_pkey DEFERRED",
  "r1_pkey DEFERRED",
  "other.fk DEFERRED",
  "nowhere.fk DEFERRED",
  "nothing IMMEDIATE",
  "fk, nothing DEFERRED",
].map((rest) => [...constraints, `SET CONSTRAINTS ${rest}`]);

const modeStates: ReadonlyMap<string, string> = new Map([
  ["InTransactionBlock", "25001"],
  ["ReadOnlyTransaction", "25006"],
  ["UndeclaredConstraint", "42704"],
  ["UndeclaredNamespace", "3F000"],
  ["UndeclaredTable", "42P01"],
  ["WrongObjectKind", "42809"],
]);

/** The diagnostics of the replay at the last statement of `script`. */
const lastDiagnostics = (script: readonly string[]) => {
  const result = Effect.runSync(
    Effect.result(
      Effect.flatMap(dialect.parse(`${script.join(";\n")};`), dialect.toDatabaseSchema),
    ),
  );
  if (result._tag === "Success") {
    return [];
  }
  assert.ok(result.failure instanceof SchemaDiffError, String(result.failure));
  return result.failure.diagnostics.filter((item) => item.statement === script.length - 1);
};

export const transactionTests = (native: Native, server: NativeServer): void => {
  /**
   * A test of prepared transactions, on its own database with a gid of its own. What it leaves
   * prepared is ended, also on failure: it would block dropping the database.
   */
  const twoPhase = (name: string, body: (client: Client, gid: string) => Promise<void>) =>
    native(name, (t) =>
      server.withDatabase(async (client) => {
        const [[max]] = (await values(client, "SHOW max_prepared_transactions")) as [[string]];
        if (max === "0") {
          t.skip("max_prepared_transactions is 0 on this server");
          return;
        }
        try {
          await body(client, `uncutsql_${process.pid}`);
        } finally {
          await client.query("ROLLBACK");
          const left = await values(
            client,
            "SELECT gid FROM pg_prepared_xacts WHERE database = current_database()",
          );
          for (const [gid] of left) {
            await client.query(`ROLLBACK PREPARED ${client.escapeLiteral(gid as string)}`);
          }
        }
      }),
    );
  /** The engine's catalog is the one of the model of `script`, written back. */
  const sameCatalog = async (client: Client, script: string) => {
    const direct = await catalogSnapshot(client);
    const written = await throughModel(script);
    await server.withDatabase(async (other) => {
      await other.query(written);
      assert.deepEqual(await catalogSnapshot(other), direct, written);
    });
  };
  for (const end of ["COMMIT", "ROLLBACK"]) {
    twoPhase(`after ${end} PREPARED, the catalog is the model's`, async (client, gid) => {
      const script = `${setup}BEGIN;\n${preparedChanges}\nPREPARE TRANSACTION '${gid}';`;
      for (const statement of script.split(";\n")) {
        await client.query(statement);
      }
      // A catalog query that needs a lock the prepared transaction holds fails instead of waiting.
      await client.query("SET lock_timeout = '10s'");
      await sameCatalog(client, script);
      const last = `${end} PREPARED '${gid}';`;
      await client.query(last);
      await sameCatalog(client, `${script}\n${last}`);
    });
  }

  twoPhase("PREPARE TRANSACTION keeps what COMMIT keeps of the session", async (client, gid) => {
    await client.query("BEGIN");
    await client.query("SET ROLE pg_monitor");
    await client.query("SET LOCAL work_mem = '7MB'");
    await client.query("SET statement_timeout = '13s'");
    await client.query(`PREPARE TRANSACTION '${gid}'`);
    assert.deepEqual(
      await values(
        client,
        "SELECT current_role, current_setting('work_mem') = '7MB', current_setting('statement_timeout')",
      ),
      [["pg_monitor", false, "13s"]],
    );
    await client.query("RESET ROLE");
  });

  twoPhase("two-phase commit: the refusals are the engine's", async (client, gid) => {
    const prepare = `PREPARE TRANSACTION '${gid}'`;
    await client.query("BEGIN");
    await client.query(prepare);
    const states = new Map([
      ["IncompatibleChange", ["42710", "0A000"]],
      ["InTransactionBlock", ["25001"]],
    ]);
    for (const script of [
      ["BEGIN", prepare],
      ["BEGIN", "CREATE TEMP TABLE d (a integer)", prepare],
      ["BEGIN", `COMMIT PREPARED '${gid}'`],
      ["BEGIN", `ROLLBACK PREPARED '${gid}'`],
    ]) {
      for (const statement of script.slice(0, -1)) {
        await client.query(statement);
      }
      const engine = await outcome(client, script.at(-1)!);
      await client.query("ROLLBACK");
      // The first statements prepare the gid the script meets.
      const [found] = lastDiagnostics(["BEGIN", prepare, ...script]);
      assert.ok(states.get(found!.code)?.includes(engine!.code), script.join("; "));
      assert.equal(found!.message, engine!.text, script.join("; "));
    }
  });

  /** Each script on its own database: the engine and replay refuse its last statement alike. */
  const agree = async (scripts: readonly (readonly string[])[]) => {
    const failures: string[] = [];
    for (const script of scripts) {
      await server.withDatabase(async (client) => {
        for (const statement of script.slice(0, -1)) {
          await client.query(statement);
        }
        const engine = await outcome(client, script.at(-1)!);
        const ours = lastDiagnostics(script);
        const [found] = ours;
        const agrees =
          found === undefined
            ? engine === undefined
            : ours.length === 1 &&
              engine?.code === modeStates.get(found.code) &&
              (found.code === "UndeclaredTable" || found.message === engine?.text);
        if (!agrees) {
          failures.push(
            `${script.join("; ")}\n  engine ${JSON.stringify(engine)}\n  replay ${JSON.stringify(ours)}`,
          );
        }
      });
    }
    assert.deepEqual(failures, []);
  };

  native("read-only transactions: the refusals are the engine's", () =>
    agree([
      ...utility.map((sql) => ["BEGIN READ ONLY", sql]),
      ...rows.map((sql) => [...relations, "BEGIN READ ONLY", sql]),
      ...defaults,
    ]),
  );
  native("SET TRANSACTION: the refusals are the engine's", () => agree(setTransaction));
  native("SET CONSTRAINTS: the refusals are the engine's", () => agree(setConstraints));

  native("transaction blocks: the refusals are the engine's", async () => {
    const failures: string[] = [];
    for (const { before = [], block, sql } of refusals) {
      await server.withDatabase(async (client) => {
        const script = [...(block ? ["BEGIN"] : []), ...before, sql];
        for (const statement of script.slice(0, -1)) {
          await client.query(statement);
        }
        const engine = await outcome(client, sql);
        const ours = lastDiagnostics(script);
        const [found] = ours;
        const state = found === undefined ? undefined : sqlStates.get(found.code);
        // A block refusal has PostgreSQL's code and message; another refusal is the model's own.
        const agrees =
          ours.length === 1 &&
          (state === undefined
            ? engine !== undefined && !["25001", "25P01"].includes(engine.code)
            : engine?.code === state && found!.message.split(": ")[0] === engine.text);
        if (!agrees) {
          failures.push(
            `${script.join("; ")}\n  engine ${JSON.stringify(engine)}\n  replay ${JSON.stringify(ours)}`,
          );
        }
      });
    }
    assert.deepEqual(failures, []);
  });

  for (const [name, script] of scripts) {
    native(`after ${name}, the catalog is the model's`, () =>
      server.withDatabase(async (client) => {
        // One query per statement: a multi-statement query is a transaction of its own.
        for (const statement of script.split(";\n")) {
          await client.query(statement);
        }
        await sameCatalog(client, script);
      }),
    );
  }
};
