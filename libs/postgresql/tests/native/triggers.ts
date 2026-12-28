// ADR 0061 Decision 10.1 against PostgreSQL 18.7: CONSTRAINT TRIGGER … FROM, every deferral
// spelling, whole-row OLD and NEW in WHEN, ALTER TRIGGER, DROP TRIGGER options and OR REPLACE. The
// replay of each script, written back as SQL, gives the catalog the engine gives the script
// itself, and each refusal carries PostgreSQL's message and SQLSTATE. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";
import pg from "pg";

import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const base = `CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TABLE t (a integer, b integer);
CREATE TABLE u (a integer);
`;

const constraint = (name: string, extra: string, on = "t") =>
  `CREATE CONSTRAINT TRIGGER ${name} AFTER INSERT ON ${on} ${extra} FOR EACH ROW EXECUTE FUNCTION f();`;

/** Scripts whose catalog the written-back replay must reproduce. */
const scripts: readonly (readonly [name: string, sql: string])[] = [
  ["FROM a table of the schema", constraint("k", "FROM u")],
  [
    "FROM another schema and every deferral spelling",
    `CREATE SCHEMA s; CREATE TABLE s.w (a integer);
     ${constraint("k1", "FROM s.w INITIALLY DEFERRED DEFERRABLE")}
     ${constraint("k2", "NOT DEFERRABLE INITIALLY IMMEDIATE")}
     ${constraint("k3", "INITIALLY DEFERRED")}
     ${constraint("k4", "INITIALLY IMMEDIATE DEFERRABLE")}
     ${constraint("k5", "DEFERRABLE DEFERRABLE")}
     ${constraint("k6", "NOT DEFERRABLE NOT DEFERRABLE")}`,
  ],
  ["dropping the FROM table drops the trigger", `${constraint("k", "FROM u")} DROP TABLE u;`],
  [
    "dropping the FROM table with CASCADE drops the trigger",
    `${constraint("k", "FROM u")} COMMENT ON TRIGGER k ON t IS 'c'; DROP TABLE u CASCADE;`,
  ],
  [
    "renaming and moving the FROM table",
    `CREATE SCHEMA s; ${constraint("k", "FROM u")} ALTER TABLE u RENAME TO v; ALTER TABLE v SET SCHEMA s;`,
  ],
  [
    "a view as FROM, renamed then dropped",
    `CREATE VIEW vw AS SELECT 1 AS a; ${constraint("k", "FROM vw")} ${constraint("k2", "FROM vw")}
     ALTER VIEW vw RENAME TO vw2; CREATE TABLE keep (a integer); ${constraint("k3", "FROM keep")}
     DROP VIEW vw2;`,
  ],
  [
    "whole-row OLD and NEW",
    `CREATE TRIGGER w1 BEFORE UPDATE ON t FOR EACH ROW WHEN (NEW.* IS DISTINCT FROM OLD.*) EXECUTE FUNCTION f();
     CREATE TRIGGER w2 AFTER UPDATE ON t FOR EACH ROW WHEN (OLD IS NOT NULL AND (NEW).a = 1) EXECUTE FUNCTION f();
     CREATE TRIGGER w3 AFTER DELETE ON t FOR EACH ROW WHEN (OLD.* IS NULL) EXECUTE FUNCTION f();`,
  ],
  [
    "a trigger argument with an exponent",
    "CREATE TRIGGER x AFTER INSERT ON t EXECUTE FUNCTION f(1e3, 1.5E2, 2e-1, 007, 'a');",
  ],
  [
    "ALTER TRIGGER … RENAME TO keeps the comment and the state",
    `CREATE TRIGGER a AFTER INSERT ON t EXECUTE FUNCTION f(); COMMENT ON TRIGGER a ON t IS 'kept';
     ALTER TABLE t DISABLE TRIGGER a; ALTER TRIGGER a ON t RENAME TO b; ALTER TRIGGER b ON t RENAME TO b;`,
  ],
  [
    "a partitioned parent renames its clones",
    `CREATE TABLE p (a integer) PARTITION BY RANGE (a);
     CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10);
     CREATE TRIGGER x AFTER INSERT ON p FOR EACH ROW EXECUTE FUNCTION f();
     ALTER TRIGGER x ON p RENAME TO y;`,
  ],
  [
    "[NO] DEPENDS ON EXTENSION",
    `CREATE TRIGGER a AFTER INSERT ON t EXECUTE FUNCTION f();
     CREATE TRIGGER b AFTER INSERT ON t EXECUTE FUNCTION f();
     CREATE TRIGGER c AFTER UPDATE ON t EXECUTE FUNCTION f();
     ALTER TRIGGER a ON t DEPENDS ON EXTENSION plpgsql;
     ALTER TRIGGER b ON t DEPENDS ON EXTENSION plpgsql; ALTER TRIGGER b ON t NO DEPENDS ON EXTENSION plpgsql;
     ALTER TRIGGER c ON t NO DEPENDS ON EXTENSION plpgsql;
     ${constraint("k", "")} ALTER TRIGGER k ON t DEPENDS ON EXTENSION plpgsql;`,
  ],
  [
    "a clone depends on an extension alone",
    `CREATE TABLE p (a integer) PARTITION BY RANGE (a);
     CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10);
     CREATE TRIGGER x AFTER INSERT ON p FOR EACH ROW EXECUTE FUNCTION f();
     ALTER TRIGGER x ON p1 DEPENDS ON EXTENSION plpgsql;`,
  ],
  [
    "OR REPLACE replaces another definition and drops the dependency",
    `CREATE TRIGGER a AFTER INSERT ON t EXECUTE FUNCTION f(); COMMENT ON TRIGGER a ON t IS 'kept';
     ALTER TRIGGER a ON t DEPENDS ON EXTENSION plpgsql; ALTER TABLE t DISABLE TRIGGER a;
     CREATE OR REPLACE TRIGGER a BEFORE UPDATE OF b ON t FOR EACH ROW EXECUTE FUNCTION f('x');`,
  ],
  [
    "OR REPLACE on a partitioned parent gives new clones",
    `CREATE TABLE p (a integer) PARTITION BY RANGE (a);
     CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10);
     CREATE TRIGGER x AFTER INSERT ON p FOR EACH ROW EXECUTE FUNCTION f();
     CREATE OR REPLACE TRIGGER x AFTER UPDATE ON p FOR EACH ROW EXECUTE FUNCTION f();`,
  ],
  [
    "DROP TRIGGER with IF EXISTS, CASCADE and RESTRICT",
    `CREATE TRIGGER a AFTER INSERT ON t EXECUTE FUNCTION f();
     CREATE TRIGGER b AFTER INSERT ON t EXECUTE FUNCTION f();
     CREATE TRIGGER c AFTER INSERT ON t EXECUTE FUNCTION f();
     DROP TRIGGER IF EXISTS nope ON t; DROP TRIGGER IF EXISTS a ON nowhere; DROP TRIGGER IF EXISTS a ON nowhere.t;
     DROP TRIGGER a ON t CASCADE; DROP TRIGGER IF EXISTS b ON t RESTRICT; DROP TRIGGER c ON t RESTRICT;`,
  ],
];

/** Scripts the engine refuses at their last statement, with the code and message of the refusal. */
const refusals: readonly (readonly [
  name: string,
  sql: string,
  code: string,
  sqlstate: string,
  message: string,
  /** What the diagnostic says when it words the refusal otherwise. */
  ours?: string,
])[] = [
  [
    "a plain duplicate",
    `${constraint("k", "")} CREATE TRIGGER k AFTER INSERT ON t EXECUTE FUNCTION f();`,
    "DuplicateTrigger",
    "42710",
    'trigger "k" for relation "t" already exists',
  ],
  [
    "OR REPLACE of a constraint trigger",
    `${constraint("k", "")} CREATE OR REPLACE TRIGGER k AFTER INSERT ON t EXECUTE FUNCTION f();`,
    "DuplicateTrigger",
    "42710",
    'trigger "k" for relation "t" is a constraint trigger',
  ],
  [
    "OR REPLACE of a clone",
    `CREATE TABLE p (a integer) PARTITION BY RANGE (a);
     CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10);
     CREATE TRIGGER x AFTER INSERT ON p FOR EACH ROW EXECUTE FUNCTION f();
     CREATE OR REPLACE TRIGGER x AFTER INSERT ON p1 FOR EACH ROW EXECUTE FUNCTION f();`,
    "DuplicateTrigger",
    "42710",
    'trigger "x" for relation "p1" is an internal or a child trigger',
  ],
  [
    "a missing FROM table",
    constraint("k", "FROM nope"),
    "UndeclaredTable",
    "42P01",
    'relation "nope" does not exist',
    "no earlier CREATE TABLE or CREATE VIEW declares public.nope",
  ],
  [
    "a rename to an existing name",
    `CREATE TRIGGER a AFTER INSERT ON t EXECUTE FUNCTION f(); CREATE TRIGGER b AFTER INSERT ON t EXECUTE FUNCTION f();
     ALTER TRIGGER a ON t RENAME TO b;`,
    "DuplicateTrigger",
    "42710",
    'trigger "b" for relation "t" already exists',
  ],
  [
    "a rename of a missing trigger",
    "ALTER TRIGGER a ON t RENAME TO b;",
    "UndeclaredTrigger",
    "42704",
    'trigger "a" for table "t" does not exist',
  ],
  [
    "a rename of a clone",
    `CREATE TABLE p (a integer) PARTITION BY RANGE (a);
     CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10);
     CREATE TRIGGER x AFTER INSERT ON p FOR EACH ROW EXECUTE FUNCTION f();
     ALTER TRIGGER x ON p1 RENAME TO y;`,
    "IncompatibleChange",
    "0A000",
    'cannot rename trigger "x" on table "p1"',
  ],
  [
    "DEPENDS ON an undeclared extension",
    "CREATE TRIGGER a AFTER INSERT ON t EXECUTE FUNCTION f(); ALTER TRIGGER a ON t DEPENDS ON EXTENSION nope;",
    "UndeclaredExtension",
    "42704",
    'extension "nope" does not exist',
  ],
  [
    "DEPENDS ON for a missing trigger",
    "ALTER TRIGGER a ON t DEPENDS ON EXTENSION plpgsql;",
    "UndeclaredTrigger",
    "42704",
    'trigger "a" for table "t" does not exist',
  ],
  [
    "a whole-row NEW of a BEFORE trigger on a generated column",
    `CREATE TABLE g (a integer, b integer GENERATED ALWAYS AS (a + 1) STORED);
     CREATE TRIGGER x BEFORE UPDATE ON g FOR EACH ROW WHEN (NEW IS NOT NULL) EXECUTE FUNCTION f();`,
    "InvalidTrigger",
    "42P17",
    "BEFORE trigger's WHEN condition cannot reference NEW generated columns",
    "the WHEN condition of a BEFORE trigger cannot reference NEW generated columns",
  ],
];

const sqlstates: Readonly<Record<string, string>> = {
  DuplicateTrigger: "42710",
  IncompatibleChange: "0A000",
  InvalidTrigger: "42P17",
  UndeclaredExtension: "42704",
  UndeclaredTable: "42P01",
  UndeclaredTrigger: "42704",
};

export const triggerTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql] of scripts) {
    native(`triggers: ${name}, replayed and written back, match the catalog`, () =>
      server.withDatabase(async (client) => {
        await client.query(`${base}${sql}`);
        await Effect.runPromise(replay(`${base}${sql}`));
        const written = await throughModel(`${base}${sql}`);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(await catalogSnapshot(other), await catalogSnapshot(client), written);
        });
      }),
    );
  }

  for (const [name, sql, code, sqlstate, message, ours = message] of refusals) {
    native(`triggers: ${name} is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        const error = await client.query(`${base}${sql}`).then(
          () => undefined,
          (failure: unknown) => failure,
        );
        assert.ok(error instanceof pg.DatabaseError, sql);
        assert.equal(error.code, sqlstate);
        assert.ok(error.message.includes(message), error.message);
        assert.equal(sqlstates[code], sqlstate);
        const diagnostics = (
          (await Effect.runPromise(Effect.flip(replay(`${base}${sql}`)))) as unknown as {
            diagnostics: readonly { code: string; message: string }[];
          }
        ).diagnostics;
        assert.ok(
          diagnostics.some((item) => item.code === code && item.message.includes(ours)),
          JSON.stringify(diagnostics),
        );
      }),
    );
  }
};
