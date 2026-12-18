// COMMENT ON every kind (ADR 0061 Decisions 14.1 and 15) against PostgreSQL 18.7: the replay of a
// script, written back as SQL, gives the `pg_description` rows the engine gives the script itself,
// and each refusal carries the SQLSTATE and message of the engine. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";
import pg from "pg";

import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const base = `CREATE TABLE t (a int, b int);
CREATE FUNCTION f(a int) RETURNS int LANGUAGE sql AS 'SELECT 1';
CREATE PROCEDURE p(a int) LANGUAGE sql AS 'SELECT 1';
CREATE AGGREGATE ag(int) (SFUNC = int4pl, STYPE = int);
CREATE AGGREGATE agstar(*) (SFUNC = int4inc, STYPE = int, INITCOND = '0');
CREATE AGGREGATE agos(float8 ORDER BY anyelement) (SFUNC = ordered_set_transition, STYPE = internal, FINALFUNC = percentile_disc_final, FINALFUNC_EXTRA);
CREATE FUNCTION evf() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN END $$;
CREATE EVENT TRIGGER ev ON ddl_command_end EXECUTE FUNCTION evf();
CREATE RULE r AS ON INSERT TO t DO ALSO NOTHING;
CREATE POLICY pol ON t USING (true);
CREATE STATISTICS st ON a, b FROM t;
CREATE DOMAIN d AS int CONSTRAINT d_c CHECK (VALUE > 0) NOT NULL;
CREATE COLLATION c FROM "C";
`;

/** Scripts whose `pg_description` rows the written-back replay must reproduce. */
const scripts: readonly (readonly [name: string, sql: string])[] = [
  [
    "every kind",
    `COMMENT ON FUNCTION f IS 'function';
     COMMENT ON FUNCTION f(int) IS 'function again';
     COMMENT ON PROCEDURE p IS 'procedure';
     COMMENT ON ROUTINE ag(int) IS 'aggregate';
     COMMENT ON AGGREGATE agstar(*) IS 'star';
     COMMENT ON EVENT TRIGGER ev IS 'event trigger';
     COMMENT ON RULE r ON t IS 'rule';
     COMMENT ON POLICY pol ON t IS 'policy';
     COMMENT ON STATISTICS st IS 'statistics';
     COMMENT ON DOMAIN d IS 'domain';
     COMMENT ON COLLATION c IS 'collation';
     COMMENT ON CONSTRAINT d_c ON DOMAIN d IS 'check';
     COMMENT ON CONSTRAINT d_not_null ON DOMAIN d IS 'not null';`,
  ],
  [
    "IS NULL removes",
    `COMMENT ON FUNCTION f IS 'x'; COMMENT ON FUNCTION f IS NULL;
     COMMENT ON EVENT TRIGGER ev IS 'x'; COMMENT ON EVENT TRIGGER ev IS NULL;
     COMMENT ON DOMAIN d IS 'x'; COMMENT ON CONSTRAINT d_c ON DOMAIN d IS 'x';
     COMMENT ON CONSTRAINT d_c ON DOMAIN d IS NULL;`,
  ],
  [
    "renames and moves",
    `CREATE SCHEMA s;
     COMMENT ON EVENT TRIGGER ev IS 'event trigger'; COMMENT ON RULE r ON t IS 'rule';
     COMMENT ON POLICY pol ON t IS 'policy'; COMMENT ON STATISTICS st IS 'statistics';
     COMMENT ON DOMAIN d IS 'domain'; COMMENT ON COLLATION c IS 'collation';
     COMMENT ON CONSTRAINT d_c ON DOMAIN d IS 'check'; COMMENT ON FUNCTION f IS 'function';
     COMMENT ON PROCEDURE p IS 'procedure';
     ALTER EVENT TRIGGER ev RENAME TO ev2; ALTER RULE r ON t RENAME TO r2;
     ALTER POLICY pol ON t RENAME TO pol2; ALTER STATISTICS st RENAME TO st2;
     ALTER STATISTICS st2 SET SCHEMA s; ALTER DOMAIN d RENAME CONSTRAINT d_c TO d_c2;
     ALTER DOMAIN d SET SCHEMA s; ALTER COLLATION c SET SCHEMA s; ALTER TABLE t RENAME TO t2;
     ALTER FUNCTION f RENAME TO f2; ALTER PROCEDURE p SET SCHEMA s;`,
  ],
  [
    "dropped and created again",
    `COMMENT ON EVENT TRIGGER ev IS 'x'; COMMENT ON RULE r ON t IS 'x'; COMMENT ON POLICY pol ON t IS 'x';
     COMMENT ON STATISTICS st IS 'x'; COMMENT ON DOMAIN d IS 'x'; COMMENT ON COLLATION c IS 'x';
     COMMENT ON PROCEDURE p IS 'x';
     DROP EVENT TRIGGER ev; DROP RULE r ON t; DROP POLICY pol ON t; DROP STATISTICS st;
     DROP DOMAIN d; DROP COLLATION c; DROP PROCEDURE p;
     CREATE EVENT TRIGGER ev ON ddl_command_end EXECUTE FUNCTION evf();
     CREATE RULE r AS ON INSERT TO t DO ALSO NOTHING; CREATE POLICY pol ON t USING (true);
     CREATE STATISTICS st ON a, b FROM t; CREATE COLLATION c FROM "C";
     CREATE DOMAIN d AS int CONSTRAINT d_c CHECK (VALUE > 0) NOT NULL;
     CREATE PROCEDURE p(a int) LANGUAGE sql AS 'SELECT 1';`,
  ],
  [
    "CREATE OR REPLACE keeps the comment of a rule and a function",
    `COMMENT ON RULE r ON t IS 'rule'; COMMENT ON FUNCTION f IS 'function';
     CREATE OR REPLACE RULE r AS ON INSERT TO t DO ALSO NOTHING;
     CREATE OR REPLACE FUNCTION f(a int) RETURNS int LANGUAGE sql AS 'SELECT 2';`,
  ],
  [
    "an ordered-set aggregate",
    `COMMENT ON AGGREGATE agos(float8 ORDER BY anyelement) IS 'ordered';`,
  ],
];

const rows = `SELECT pg_describe_object(classoid, objoid, objsubid) AS object, description
  FROM pg_description WHERE objoid >= 16384 ORDER BY 1`;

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
    "PROCEDURE of a function",
    "COMMENT ON PROCEDURE f(int) IS 'x';",
    "WrongObjectKind",
    "42809",
    "f(integer) is not a procedure",
  ],
  [
    "FUNCTION of a procedure",
    "COMMENT ON FUNCTION p(int) IS 'x';",
    "WrongObjectKind",
    "42809",
    "p(integer) is not a function",
  ],
  [
    "AGGREGATE of a function",
    "COMMENT ON AGGREGATE f(int) IS 'x';",
    "WrongObjectKind",
    "42809",
    "function f(integer) is not an aggregate",
    "function public.f(integer) is not an aggregate",
  ],
  [
    "a missing function",
    "COMMENT ON FUNCTION nope(int) IS 'x';",
    "UndeclaredFunction",
    "42883",
    "function nope(integer) does not exist",
    "function public.nope(integer) does not exist",
  ],
  [
    "a function name that is not unique",
    "CREATE FUNCTION f(a text) RETURNS int LANGUAGE sql AS 'SELECT 1'; COMMENT ON FUNCTION f IS 'x';",
    "AmbiguousFunctionCall",
    "42725",
    'function name "f" is not unique',
    'function name "public.f" is not unique',
  ],
  [
    "a missing procedure without arguments",
    "COMMENT ON PROCEDURE nope IS 'x';",
    "UndeclaredFunction",
    "42883",
    'could not find a procedure named "nope"',
    'could not find a procedure named "public.nope"',
  ],
  [
    "a missing event trigger",
    "COMMENT ON EVENT TRIGGER nope IS 'x';",
    "UndeclaredEventTrigger",
    "42704",
    'event trigger "nope" does not exist',
  ],
  [
    "a missing rule",
    "COMMENT ON RULE nope ON t IS 'x';",
    "UndeclaredRule",
    "42704",
    'rule "nope" for relation "t" does not exist',
  ],
  [
    "a missing policy",
    "COMMENT ON POLICY nope ON t IS 'x';",
    "UndeclaredPolicy",
    "42704",
    'policy "nope" for table "t" does not exist',
  ],
  [
    "a missing statistics object",
    "COMMENT ON STATISTICS nope IS 'x';",
    "UndeclaredStatistics",
    "42704",
    'statistics object "nope" does not exist',
  ],
  [
    "a missing collation",
    "COMMENT ON COLLATION nope IS 'x';",
    "UndeclaredCollation",
    "42704",
    'collation "nope" for encoding "UTF8" does not exist',
  ],
  [
    "a missing domain",
    "COMMENT ON DOMAIN nope IS 'x';",
    "UndeclaredType",
    "42704",
    'type "nope" does not exist',
  ],
  [
    "a table as a domain",
    "COMMENT ON DOMAIN t IS 'x';",
    "WrongObjectKind",
    "42809",
    '"t" is not a domain',
    "t is not a domain",
  ],
  [
    "a missing domain constraint",
    "COMMENT ON CONSTRAINT nope ON DOMAIN d IS 'x';",
    "UndeclaredConstraint",
    "42704",
    'constraint "nope" for domain d does not exist',
  ],
  [
    "a rule on a missing table",
    "COMMENT ON RULE r ON nope IS 'x';",
    "UndeclaredTable",
    "42P01",
    'relation "nope" does not exist',
    "no earlier CREATE TABLE declares public.nope",
  ],
];

export const commentKindTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql] of scripts) {
    native(`comment kinds: ${name}, replayed and written back, match pg_description`, () =>
      server.withDatabase(async (client) => {
        await client.query(`${base}${sql}`);
        await Effect.runPromise(replay(`${base}${sql}`));
        const written = await throughModel(`${base}${sql}`);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(
            (await other.query(rows)).rows,
            (await client.query(rows)).rows,
            written,
          );
        });
      }),
    );
  }

  for (const [name, sql, code, sqlstate, message, ours = message] of refusals) {
    native(`comment kinds: ${name} is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        const error = await client.query(`${base}${sql}`).then(
          () => undefined,
          (failure: unknown) => failure,
        );
        assert.ok(error instanceof pg.DatabaseError, sql);
        assert.equal(error.code, sqlstate);
        assert.ok(error.message.includes(message), error.message);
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

  native("comment kinds: FUNCTION finds an aggregate, as the engine does", () =>
    server.withDatabase(async (client) => {
      const outcome = await client.query(`${base}COMMENT ON FUNCTION ag(int) IS 'x';`).then(
        () => "ok",
        (failure: unknown) => (failure instanceof pg.DatabaseError ? failure.message : "failed"),
      );
      const ours = await Effect.runPromise(
        Effect.result(replay(`${base}COMMENT ON FUNCTION ag(int) IS 'x';`)),
      );
      assert.equal(outcome === "ok", ours._tag === "Success", outcome);
    }),
  );
};
