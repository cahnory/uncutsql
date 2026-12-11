// Data-modifying CTEs (ADR 0054 Decision 4.2): what parses, and PostgreSQL's placement refusals.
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

test("data-modifying CTEs parse under a query and under data statements", () => {
  roundTrip("WITH a AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM a");
  roundTrip("WITH a AS (UPDATE t SET x = 1 RETURNING x) SELECT * FROM a");
  roundTrip("WITH a AS (DELETE FROM t RETURNING *) SELECT 1");
  roundTrip(
    "WITH a AS (MERGE INTO t USING u ON TRUE WHEN MATCHED THEN DELETE RETURNING *) SELECT 1",
  );
  roundTrip("WITH a AS (DELETE FROM t RETURNING *) INSERT INTO u SELECT * FROM a");
  roundTrip("WITH a AS (DELETE FROM t RETURNING *) UPDATE u SET x = 1 FROM a WHERE u.y = a.y");
  roundTrip("WITH a AS (DELETE FROM t RETURNING *) DELETE FROM u USING a WHERE u.y = a.y");
  roundTrip(
    "WITH a AS (DELETE FROM t RETURNING *) MERGE INTO u USING a ON u.y = a.y WHEN MATCHED THEN DELETE",
  );
  roundTrip("WITH RECURSIVE a AS (DELETE FROM t RETURNING *), b AS (SELECT 1) SELECT 1");
  roundTrip("WITH a AS (WITH b AS (SELECT 1) INSERT INTO t SELECT * FROM b) SELECT 1");
});

test("PostgreSQL's placement refusals are parse errors with its messages", () => {
  const top = "WITH clause containing a data-modifying statement must be at the top level";
  refused(
    "CREATE VIEW v AS WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a",
    "views must not contain data-modifying statements in WITH",
  );
  refused(
    "CREATE MATERIALIZED VIEW v AS WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a",
    "materialized views must not use data-modifying statements in WITH",
  );
  refused("SELECT (WITH a AS (DELETE FROM t RETURNING *) SELECT 1)", top);
  refused("SELECT * FROM (WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a) s", top);
  refused("INSERT INTO u WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a", top);
  refused("WITH b AS (WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a) SELECT * FROM b", top);
  refused(
    "WITH a AS (DELETE FROM t) SELECT * FROM a",
    'WITH query "a" does not have a RETURNING clause',
  );
  refused(
    "WITH a AS (DELETE FROM t), b AS (SELECT 1) SELECT * FROM b, (SELECT * FROM a) s",
    'WITH query "a" does not have a RETURNING clause',
  );
  refused(
    "WITH RECURSIVE a AS (DELETE FROM t WHERE x IN (SELECT x FROM a) RETURNING *) SELECT 1",
    'recursive query "a" must not contain data-modifying statements',
  );
  // A write CTE nobody reads needs no RETURNING; a shadowing name is another query.
  roundTrip("WITH a AS (DELETE FROM t) SELECT 1");
  roundTrip("WITH a AS (DELETE FROM t) SELECT * FROM (WITH a AS (SELECT 1) SELECT * FROM a) AS s");
});
