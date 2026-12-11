// CREATE TABLE … AS and SELECT … INTO (ADR 0054 Decision 6): what parses and how it prints.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { dialect } from "../src/index.ts";

const parse = (source: string) => Effect.runSync(Effect.result(dialect.parse(source)));

const roundTrip = (source: string, expected = source) => {
  const result = parse(source);
  assert.ok(
    Result.isSuccess(result),
    `${source}: ${String(Result.isFailure(result) && result.failure)}`,
  );
  const printed = Effect.runSync(dialect.format(result.success));
  assert.equal(printed.trim().replace(/;$/, ""), expected);
  assert.deepEqual(Effect.runSync(Effect.result(dialect.parse(expected))), result);
};

const refused = (source: string, message: string) => {
  const result = parse(source);
  assert.ok(Result.isFailure(result), `${source} is accepted`);
  assert.ok(String(result.failure).includes(message), `${source}: ${String(result.failure)}`);
};

test("CREATE TABLE AS parses every form and prints it canonically", () => {
  roundTrip("CREATE TABLE t AS SELECT 1 AS a");
  roundTrip("CREATE TABLE public.t AS SELECT 1 AS a");
  roundTrip("CREATE TABLE t AS TABLE s");
  roundTrip("CREATE TABLE t AS VALUES (1)");
  roundTrip("CREATE TABLE t AS WITH w AS (SELECT 1 AS a) SELECT a FROM w");
  roundTrip("CREATE TABLE t (x) AS SELECT 1 AS a");
  roundTrip("CREATE TABLE t (x, y) AS SELECT 1 AS a, 2 AS b");
  roundTrip("CREATE TEMPORARY TABLE t AS SELECT 1 AS a");
  roundTrip("CREATE TEMP TABLE t AS SELECT 1 AS a");
  roundTrip("CREATE UNLOGGED TABLE t AS SELECT 1 AS a");
  roundTrip("CREATE TABLE IF NOT EXISTS t AS SELECT 1 AS a");
  roundTrip("CREATE TABLE t USING heap AS SELECT 1 AS a");
  roundTrip("CREATE TABLE t WITH (fillfactor = 70) AS SELECT 1 AS a");
  roundTrip(
    "CREATE TABLE t WITH (fillfactor = 70, toast.autovacuum_enabled = false, user_catalog_table) AS SELECT 1 AS a",
  );
  roundTrip("CREATE TABLE t WITH (x = 'y') AS SELECT 1 AS a");
  roundTrip("CREATE TABLE t WITHOUT OIDS AS SELECT 1 AS a");
  roundTrip("CREATE TEMP TABLE t ON COMMIT DROP AS SELECT 1 AS a");
  roundTrip("CREATE TEMP TABLE t ON COMMIT DELETE ROWS AS SELECT 1 AS a");
  roundTrip("CREATE TEMP TABLE t ON COMMIT PRESERVE ROWS AS SELECT 1 AS a");
  roundTrip("CREATE TABLE t TABLESPACE pg_default AS SELECT 1 AS a");
  roundTrip("CREATE TABLE t AS SELECT 1 AS a WITH NO DATA");
  roundTrip("CREATE TABLE t AS SELECT 1 AS a", "CREATE TABLE t AS SELECT 1 AS a");
  roundTrip(
    "CREATE UNLOGGED TABLE IF NOT EXISTS s.t (x) USING heap WITH (fillfactor = 70) TABLESPACE pg_default AS SELECT 1 AS a WITH NO DATA",
  );
});

test("GLOBAL, LOCAL and WITH DATA are accepted and not kept", () => {
  roundTrip(
    "CREATE GLOBAL TEMPORARY TABLE t AS SELECT 1 AS a",
    "CREATE TEMPORARY TABLE t AS SELECT 1 AS a",
  );
  roundTrip("CREATE LOCAL TEMP TABLE t AS SELECT 1 AS a", "CREATE TEMP TABLE t AS SELECT 1 AS a");
  roundTrip("CREATE TABLE t AS SELECT 1 AS a WITH DATA", "CREATE TABLE t AS SELECT 1 AS a");
});

test("CREATE TABLE AS EXECUTE parses", () => {
  roundTrip("CREATE TABLE t AS EXECUTE q");
  roundTrip("CREATE TABLE t AS EXECUTE q(1, 'a')");
  roundTrip("CREATE TEMP TABLE t AS EXECUTE q(1) WITH NO DATA");
});

test("CREATE TABLE with elements still reads as CREATE TABLE", () => {
  roundTrip("CREATE TABLE t (\n  a INTEGER\n)");
  roundTrip("CREATE TABLE t ()");
  assert.ok(Result.isFailure(parse("CREATE TABLE t (a, b)")));
  assert.ok(Result.isFailure(parse("CREATE TABLE t (a integer) AS SELECT 1")));
});

test("SELECT … INTO parses with the other clauses", () => {
  roundTrip("SELECT a INTO n FROM t");
  roundTrip("SELECT a INTO n FROM t", "SELECT a INTO n FROM t");
  roundTrip("SELECT a INTO TABLE n FROM t", "SELECT a INTO n FROM t");
  roundTrip("SELECT a INTO TEMPORARY n FROM t");
  roundTrip("SELECT a INTO TEMP n FROM t");
  roundTrip("SELECT a INTO TEMPORARY TABLE n FROM t", "SELECT a INTO TEMPORARY n FROM t");
  roundTrip("SELECT a INTO UNLOGGED n FROM t");
  roundTrip("SELECT a INTO UNLOGGED TABLE n FROM t", "SELECT a INTO UNLOGGED n FROM t");
  roundTrip("SELECT a INTO LOCAL TEMP n FROM t", "SELECT a INTO TEMP n FROM t");
  roundTrip("SELECT a INTO s.n FROM t");
  roundTrip("SELECT 1 AS a INTO n");
  roundTrip("SELECT DISTINCT a INTO n FROM t WHERE a > 0 ORDER BY a LIMIT 1");
  roundTrip("WITH w AS (SELECT a FROM t) SELECT a INTO n FROM w");
  roundTrip("SELECT * INTO n FROM t");
  roundTrip("SELECT a INTO n FROM t UNION SELECT a FROM u");
});

test("INTO outside the first core of a top-level query is refused with PostgreSQL's messages", () => {
  const here = "SELECT ... INTO is not allowed here";
  refused("SELECT * FROM (SELECT 1 AS a INTO n) AS s", here);
  refused("WITH w AS (SELECT 1 AS a INTO n) SELECT * FROM w", here);
  refused("INSERT INTO t SELECT 1 INTO n", here);
  refused("CREATE VIEW v AS SELECT 1 AS a INTO n", here);
  refused("SELECT (SELECT 1 INTO n)", here);
  refused(
    "SELECT 1 UNION SELECT 2 INTO n",
    "INTO is only allowed on first SELECT of UNION/INTERSECT/EXCEPT",
  );
  refused("CREATE TABLE t AS SELECT 1 AS a INTO n", "CREATE TABLE AS cannot specify INTO");
  assert.ok(Result.isFailure(parse("SELECT a FROM t INTO n")));
});
