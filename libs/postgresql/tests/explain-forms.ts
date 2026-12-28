// The `EXPLAIN` statements that `explain.test.ts` and `native/explain.ts` share: what PostgreSQL 18.7
// accepts and refuses, and what replay answers.
export const setup = `CREATE TABLE t (a integer PRIMARY KEY, b text);
CREATE TABLE u (a integer);
CREATE TABLE nr (a integer);
CREATE PUBLICATION p FOR TABLE nr;
CREATE SEQUENCE sq;
CREATE VIEW agg AS SELECT count(*) AS n FROM t;
CREATE MATERIALIZED VIEW m AS SELECT a FROM t WITH NO DATA;
PREPARE q(integer) AS SELECT a FROM t WHERE a = $1;
PREPARE w AS INSERT INTO t VALUES (1);\n`;

/** A prepared query whose table is dropped: PostgreSQL refuses `EXPLAIN EXECUTE g` with 42P01. */
export const missingTable = `CREATE TABLE gone (a integer);
PREPARE g AS SELECT a FROM gone;
DROP TABLE gone;\n`;

/** Each runs on PostgreSQL after `setup` and changes nothing. */
export const accepted: readonly string[] = [
  "EXPLAIN SELECT a FROM t",
  "EXPLAIN VALUES (1)",
  "EXPLAIN TABLE t",
  "EXPLAIN INSERT INTO t VALUES (1, 'x')",
  "EXPLAIN INSERT INTO nr VALUES (1)",
  "EXPLAIN UPDATE t SET b = 'z'",
  "EXPLAIN DELETE FROM t",
  "EXPLAIN MERGE INTO t USING u ON t.a = u.a WHEN MATCHED THEN DELETE",
  "EXPLAIN WITH x AS (SELECT a FROM t) SELECT a FROM x",
  "EXPLAIN (SELECT 1)",
  "EXPLAIN ((VALUES (1)))",
  "EXPLAIN (TABLE t)",
  "EXPLAIN (WITH x AS (SELECT 1) SELECT * FROM x)",
  "EXPLAIN (SELECT 1) UNION SELECT 2 ORDER BY 1",
  "EXPLAIN ANALYZE REFRESH MATERIALIZED VIEW nothing.x",
  "EXPLAIN REFRESH MATERIALIZED VIEW t",
  "EXPLAIN (GENERIC_PLAN) REFRESH MATERIALIZED VIEW CONCURRENTLY m",
  "EXPLAIN CREATE TABLE x AS SELECT a FROM t",
  "EXPLAIN CREATE TABLE IF NOT EXISTS t AS SELECT 1",
  "EXPLAIN CREATE TABLE x (p, q) AS SELECT 1",
  "EXPLAIN CREATE TABLE x AS SELECT 1 AS p, 2 AS p",
  "EXPLAIN CREATE TEMP TABLE public.x AS SELECT 1",
  "EXPLAIN CREATE TABLE x AS SELECT * FROM m",
  "EXPLAIN SELECT 1 INTO x",
  "EXPLAIN CREATE MATERIALIZED VIEW x AS SELECT a FROM t",
  "EXPLAIN CREATE MATERIALIZED VIEW IF NOT EXISTS t AS SELECT 1",
  "EXPLAIN CREATE MATERIALIZED VIEW x AS SELECT * FROM m",
  "EXPLAIN SELECT * FROM m",
  "EXPLAIN UPDATE t SET a = 1 WHERE CURRENT OF nothing",
  "EXPLAIN DECLARE c CURSOR FOR SELECT a FROM t",
  "EXPLAIN DECLARE c CURSOR FOR SELECT a FROM t FOR UPDATE",
  "EXPLAIN EXECUTE q(1)",
  "EXPLAIN EXECUTE w",
  "EXPLAIN CREATE TABLE x AS EXECUTE q(1)",
  "EXPLAIN CREATE TABLE x AS EXECUTE w",
  "EXPLAIN (GENERIC_PLAN) SELECT $1",
  "EXPLAIN (GENERIC_PLAN) SELECT $2",
  "EXPLAIN (GENERIC_PLAN, ANALYZE false) SELECT a FROM t WHERE a = $1",
  "EXPLAIN (GENERIC_PLAN) INSERT INTO t VALUES ($1, $2)",
  "EXPLAIN (GENERIC_PLAN) CREATE TABLE x AS SELECT a FROM t WHERE a = $1",
  "EXPLAIN (GENERIC_PLAN) DECLARE c CURSOR FOR SELECT a FROM t WHERE a = $1",
  "EXPLAIN (TIMING false, SERIALIZE off, WAL 0) SELECT 1",
  "EXPLAIN (COSTS, SUMMARY, MEMORY, SETTINGS, BUFFERS, FORMAT yaml) SELECT 1",
  "EXPLAIN SELECT set_config('nothing', '1', false)",
];

export interface Refused {
  readonly code: string;
  /** PostgreSQL's message when replay words it otherwise. */
  readonly engine?: string;
  /** Part of replay's message, and of PostgreSQL's without `engine`. */
  readonly message: string;
  readonly sql: string;
  readonly sqlState: string;
}

const refused = (
  sql: string,
  code: string,
  sqlState: string,
  message: string,
  engine?: string,
): Refused => ({
  code,
  message,
  sql,
  sqlState,
  ...(engine === undefined ? {} : { engine }),
});

/** Each is refused by PostgreSQL after `setup`, and by replay with its message. */
export const refusals: readonly Refused[] = [
  refused(
    "EXPLAIN (ANALYZE, GENERIC_PLAN) SELECT 1",
    "IncompatibleChange",
    "22023",
    "EXPLAIN options ANALYZE and GENERIC_PLAN cannot be used together",
  ),
  refused(
    "EXPLAIN (WAL, TIMING, SERIALIZE) SELECT 1",
    "IncompatibleChange",
    "22023",
    "EXPLAIN option WAL requires ANALYZE",
  ),
  refused(
    "EXPLAIN (TIMING, SERIALIZE) SELECT 1",
    "IncompatibleChange",
    "22023",
    "EXPLAIN option TIMING requires ANALYZE",
  ),
  refused(
    "EXPLAIN (SERIALIZE) SELECT 1",
    "IncompatibleChange",
    "22023",
    "EXPLAIN option SERIALIZE requires ANALYZE",
  ),
  refused(
    "EXPLAIN (GENERIC_PLAN, WAL) SELECT 1",
    "IncompatibleChange",
    "22023",
    "EXPLAIN option WAL requires ANALYZE",
  ),
  // The options come after the analysis of the statement, before its plan and utility checks.
  refused(
    "EXPLAIN (WAL) SELECT * FROM nothing",
    "UndeclaredTable",
    "42P01",
    "relation public.nothing is not declared",
    'relation "nothing" does not exist',
  ),
  refused(
    "EXPLAIN (WAL) DELETE FROM nr",
    "IncompatibleChange",
    "22023",
    "EXPLAIN option WAL requires ANALYZE",
  ),
  refused(
    "EXPLAIN (WAL) CREATE TABLE t AS SELECT 1",
    "IncompatibleChange",
    "22023",
    "EXPLAIN option WAL requires ANALYZE",
  ),
  refused(
    "EXPLAIN (WAL) EXECUTE nothing",
    "IncompatibleChange",
    "22023",
    "EXPLAIN option WAL requires ANALYZE",
  ),
  refused(
    "EXPLAIN (WAL) EXECUTE q",
    "IncompatibleChange",
    "22023",
    "EXPLAIN option WAL requires ANALYZE",
  ),
  refused(
    "EXPLAIN (WAL) DECLARE c CURSOR WITH HOLD FOR SELECT a FROM t FOR UPDATE",
    "IncompatibleChange",
    "0A000",
    "DECLARE CURSOR WITH HOLD ... FOR UPDATE is not supported",
  ),
  refused("EXPLAIN EXECUTE nothing", "UndeclaredPreparedStatement", "26000", "does not exist"),
  refused("EXPLAIN EXECUTE q", "IncompatibleChange", "42601", "wrong number of parameters"),
  refused(
    "EXPLAIN (GENERIC_PLAN) EXECUTE q($1)",
    "IncompatibleChange",
    "42P02",
    "there is no parameter $1",
  ),
  refused("EXPLAIN SELECT $1", "IncompatibleChange", "42P02", "there is no parameter $1"),
  refused(
    "EXPLAIN (GENERIC_PLAN false) SELECT a FROM t WHERE a = $1",
    "IncompatibleChange",
    "42P02",
    "there is no parameter $1",
  ),
  refused(
    "EXPLAIN (GENERIC_PLAN) CREATE MATERIALIZED VIEW x AS SELECT a FROM t WHERE a = $1",
    "IncompatibleChange",
    "0A000",
    "materialized views may not be defined using bound parameters",
  ),
  refused(
    "EXPLAIN CREATE TABLE t AS SELECT 1",
    "RelationNameCollision",
    "42P07",
    'relation "t" already exists',
  ),
  refused(
    "EXPLAIN CREATE TABLE sq AS SELECT 1",
    "RelationNameCollision",
    "42P07",
    'relation "sq" already exists',
  ),
  refused(
    "EXPLAIN SELECT 1 INTO t",
    "RelationNameCollision",
    "42P07",
    'relation "t" already exists',
  ),
  refused(
    "EXPLAIN CREATE TABLE t AS EXECUTE q(1)",
    "RelationNameCollision",
    "42P07",
    'relation "t" already exists',
  ),
  refused(
    "EXPLAIN CREATE MATERIALIZED VIEW t AS SELECT 1",
    "RelationNameCollision",
    "42P07",
    'relation "t" already exists',
  ),
  refused(
    "EXPLAIN CREATE TABLE IF NOT EXISTS nothing.x AS SELECT 1",
    "UndeclaredNamespace",
    "3F000",
    "is in schema nothing",
    'schema "nothing" does not exist',
  ),
  refused(
    "EXPLAIN UPDATE nr SET a = 1",
    "IncompatibleChange",
    "55000",
    "because it does not have a replica identity",
  ),
  refused(
    "EXPLAIN SELECT * FROM nothing",
    "UndeclaredTable",
    "42P01",
    "relation public.nothing is not declared",
    'relation "nothing" does not exist',
  ),
  refused(
    "EXPLAIN SELECT sum(a) FROM t WHERE sum(a) > 0",
    "IncompatibleChange",
    "42803",
    "aggregate functions are not allowed in WHERE",
  ),
];
