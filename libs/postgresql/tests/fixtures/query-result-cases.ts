// The cases of query result typing (ADR 0054 Decision 6.3), one or more per rule. The unit test
// checks the helper against `expected`; the native test checks the helper against `pg_attribute`
// after `CREATE TABLE … AS` on PostgreSQL 18, for every case that has no `untyped` column.
import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { query, schema, toDatabaseSchema } from "../../src/index.ts";
import { dataTypeLabel } from "../../src/model/data-type.ts";
import type { DataType } from "../../src/model/data-type.ts";
import { queryResultTypes } from "../../src/model/query-result-types.ts";
import { trivia } from "../../src/tokens.ts";

export const structure = `CREATE TYPE mood AS ENUM ('happy', 'sad');
CREATE TABLE s (
  a numeric(10, 2), b numeric(10, 2), v varchar(5), w varchar(5), c char(3), t text, i integer,
  r real, d date, ts timestamp(3), tz timestamptz, m mood, bi bigint, si smallint,
  dp double precision, ok boolean, j jsonb, ia integer[]
);
CREATE TABLE u (a integer, z varchar(9));
CREATE TABLE xm (x xml, t text, i integer);
CREATE TYPE pair AS (x integer, y text);
CREATE TABLE sp (p pair, pt point, n integer);
CREATE TABLE rg (r int4range, mr int4multirange);
CREATE TABLE vec (bx box, ls lseg, ln line, nm name, v2 int2vector, ov oidvector);
CREATE TABLE ops (
  pt point, bx box, ls lseg, ci circle, pa path, pg polygon, ip inet, nw cidr, tv tsvector,
  tq tsquery, bs bit(3), bv bit varying(8)
);
CREATE VIEW sv (x, y) AS SELECT a, v FROM s;
CREATE FUNCTION two() RETURNS integer LANGUAGE sql AS 'SELECT 2';
CREATE FUNCTION wide(integer) RETURNS numeric(10, 2) LANGUAGE sql AS 'SELECT 1.5';
CREATE FUNCTION rows() RETURNS SETOF integer LANGUAGE sql AS 'SELECT 1';
CREATE FUNCTION named(a integer, b integer DEFAULT 1) RETURNS bigint LANGUAGE sql AS 'SELECT 1';
CREATE FUNCTION vsum(VARIADIC v integer[]) RETURNS integer LANGUAGE sql AS 'SELECT 1';
CREATE FUNCTION dtext(integer) RETURNS text LANGUAGE sql AS 'SELECT $1::text';
CREATE FUNCTION dadd(integer, integer) RETURNS bigint LANGUAGE sql AS 'SELECT 1::bigint';
CREATE FUNCTION dcat(text, integer) RETURNS text LANGUAGE sql AS 'SELECT $1';
CREATE FUNCTION dneg(integer) RETURNS numeric LANGUAGE sql AS 'SELECT 1::numeric';
CREATE OPERATOR @+@ (FUNCTION = dadd, LEFTARG = integer, RIGHTARG = integer);
CREATE OPERATOR @+@ (FUNCTION = dcat, LEFTARG = text, RIGHTARG = integer);
CREATE OPERATOR @#@ (FUNCTION = dneg, RIGHTARG = integer);
CREATE EXTENSION citext;
CREATE TYPE shade AS ENUM ('light', 'dark');
CREATE TABLE dc (sh shade, ci citext, i integer);
CREATE FUNCTION shade_int(shade) RETURNS integer LANGUAGE sql AS 'SELECT 1';
CREATE FUNCTION shade_big(shade) RETURNS bigint LANGUAGE sql AS 'SELECT 1::bigint';
CREATE FUNCTION big_shade(bigint) RETURNS shade LANGUAGE sql AS 'SELECT ''light''::shade';
CREATE CAST (shade AS integer) WITH FUNCTION shade_int(shade) AS IMPLICIT;
CREATE CAST (shade AS bigint) WITH FUNCTION shade_big(shade);
CREATE CAST (bigint AS shade) WITH FUNCTION big_shade(bigint);
CREATE AGGREGATE dsum(integer) (SFUNC = int4pl, STYPE = integer);
CREATE AGGREGATE dstar(*) (SFUNC = int8inc, STYPE = bigint, INITCOND = '0');
CREATE AGGREGATE dfinal(integer) (SFUNC = int4pl, STYPE = integer, FINALFUNC = dtext);
CREATE FUNCTION dappend(anyarray, anyelement) RETURNS anyarray LANGUAGE sql AS 'SELECT $1 || $2';
CREATE AGGREGATE dlarger(anyelement) (SFUNC = dappend, STYPE = anyarray, INITCOND = '{}');
CREATE AGGREGATE dmode(ORDER BY anyelement) (SFUNC = ordered_set_transition, STYPE = internal, FINALFUNC = mode_final, FINALFUNC_EXTRA);
CREATE AGGREGATE drank(VARIADIC "any" ORDER BY VARIADIC "any") (SFUNC = ordered_set_transition_multi, STYPE = internal, FINALFUNC = rank_final, FINALFUNC_EXTRA, HYPOTHETICAL);`;

/** `name:type` of each result column, `type` as `format_type` writes it, or `untyped`. */
export interface QueryResultCase {
  readonly expected: readonly string[];
  readonly rule: string;
  readonly sql: string;
}

const group = (rule: string, entries: readonly (readonly [string, ...string[]])[]) =>
  entries.map(([sql, ...expected]): QueryResultCase => ({ expected, rule, sql }));

export const queryResultCases: readonly QueryResultCase[] = [
  // ADR 0073 Decision 3.3: the result of a declared operator is its function's, resolved as a
  // built-in operator is, through implicit casts and with `OPERATOR(schema.op)`.
  ...group("declared operators", [
    [
      "SELECT i @+@ i AS a, t @+@ i AS b, si @+@ i AS c, i @+@ 1 AS d FROM s",
      "a:bigint",
      "b:text",
      "c:bigint",
      "d:bigint",
    ],
    ["SELECT @#@ i AS a, @#@ si AS b FROM s", "a:numeric", "b:numeric"],
    [
      "SELECT i OPERATOR(public.@+@) i AS a, OPERATOR(public.@#@) i AS b, i OPERATOR(pg_catalog.+) i AS c FROM s",
      "a:bigint",
      "b:numeric",
      "c:integer",
    ],
  ]),
  // ADR 0073 Decisions 5.2 and 5.3: declared and extension casts join the cast table. An explicit
  // cast to and from an enum, an implicit one that changes operator and function resolution, and
  // citext's implicit cast to text (the extension cast).
  ...group("declared casts", [
    [
      "SELECT bi::shade AS a, sh::bigint AS b, CAST(bi AS shade) AS c FROM s, dc",
      "a:shade",
      "b:bigint",
      "c:shade",
    ],
    [
      "SELECT sh + 1 AS a, sh = 1 AS b, abs(sh) AS c, sh * i AS d FROM dc",
      "a:integer",
      "b:boolean",
      "c:integer",
      "d:integer",
    ],
    ["SELECT length(ci) AS a, upper(ci) AS b FROM dc", "a:integer", "b:text"],
  ]),
  ...group("calls of declared aggregates", [
    [
      "SELECT dsum(i) AS a, dstar(*) AS b, dfinal(i) AS c, dsum(DISTINCT i) AS d, dsum(i) FILTER (WHERE i > 0) AS e FROM s",
      "a:integer",
      "b:bigint",
      "c:text",
      "d:integer",
      "e:integer",
    ],
    [
      "SELECT dlarger(t) AS a, dlarger(i ORDER BY i) AS b, dmode() WITHIN GROUP (ORDER BY i) AS c, drank(1) WITHIN GROUP (ORDER BY i) AS d FROM s",
      "a:text[]",
      "b:integer[]",
      "c:integer",
      "d:bigint",
    ],
    ["SELECT dsum(i) OVER (ORDER BY i) AS e FROM s", "e:integer"],
  ]),
  ...group("aggregate and window calls", [
    [
      "SELECT sum(i), count(*) FILTER (WHERE i > 0) AS c, array_agg(DISTINCT i ORDER BY i) AS arr, string_agg(t, ',' ORDER BY t) AS sa FROM s",
      "sum:bigint",
      "c:bigint",
      "arr:integer[]",
      "sa:text",
    ],
    [
      "SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY dp) AS pc, mode() WITHIN GROUP (ORDER BY i) AS mo, rank(1) WITHIN GROUP (ORDER BY i) AS rk, percentile_disc(0.5) WITHIN GROUP (ORDER BY i) AS pd FROM s",
      "pc:double precision",
      "mo:integer",
      "rk:bigint",
      "pd:integer",
    ],
    [
      "SELECT row_number() OVER (ORDER BY i) AS rn, sum(i) OVER (PARTITION BY t ROWS BETWEEN 1 PRECEDING AND CURRENT ROW EXCLUDE TIES) AS sm, lag(t) OVER w AS lg, ntile(2) OVER () AS nt, rank() OVER w AS rk FROM s WINDOW w AS (ORDER BY i)",
      "rn:bigint",
      "sm:bigint",
      "lg:text",
      "nt:integer",
      "rk:bigint",
    ],
  ]),
  ...group("subscripts, slices and field selection", [
    [
      "SELECT ia[1], ia[1][2] AS deep, (ia)[1] AS paren FROM s",
      "ia:integer",
      "deep:integer",
      "paren:integer",
    ],
    [
      "SELECT ia[1:2], ia[:2] AS a, ia[2:] AS b, ia[:] AS c FROM s",
      "ia:integer[]",
      "a:integer[]",
      "b:integer[]",
      "c:integer[]",
    ],
    ["SELECT (ARRAY[1, 2])[1], (ARRAY['a'])[1:1] AS s FROM s", "array:integer", "s:text[]"],
    ["SELECT (p).x, (sp.p).y AS why FROM sp", "x:integer", "why:text"],
    ["SELECT pt[0], pt[1] AS second FROM sp", "pt:double precision", "second:double precision"],
  ]),
  ...group("column names", [
    [
      "SELECT a, b AS bee, a + 1 AS plus FROM s",
      "a:numeric(10,2)",
      "bee:numeric(10,2)",
      "plus:numeric",
    ],
    ["SELECT a + 1 FROM s", "?column?:numeric"],
    ["SELECT count(*), now()", "count:bigint", "now:timestamp with time zone"],
    [
      "SELECT i::bigint, 1::int8, CAST(1 AS numeric), 'x'::varchar(3), DATE '2026-01-01', a::numeric(8,1) FROM s",
      "i:bigint",
      "int8:bigint",
      "numeric:numeric",
      "varchar:character varying(3)",
      "date:date",
      "a:numeric(8,1)",
    ],
    [
      "SELECT CASE WHEN i > 0 THEN i END, coalesce(i, 1), nullif(i, 1), greatest(i, 2), least(i, 2) FROM s",
      "case:integer",
      "coalesce:integer",
      "nullif:integer",
      "greatest:integer",
      "least:integer",
    ],
    [
      "SELECT CASE WHEN i > 0 THEN 1 ELSE i END, CASE WHEN i > 0 THEN 1 ELSE 2 END FROM s",
      "i:integer",
      "case:integer",
    ],
    [
      "SELECT EXISTS (SELECT 1), ARRAY[1], (SELECT 1), (SELECT 1 AS z)",
      "exists:boolean",
      "array:integer[]",
      "?column?:integer",
      "z:integer",
    ],
    ["SELECT ARRAY(SELECT 1)", "array:integer[]"],
    [
      "SELECT current_date, localtime, localtimestamp, current_time, current_timestamp",
      "current_date:date",
      "localtime:time without time zone",
      "localtimestamp:timestamp without time zone",
      "current_time:time with time zone",
      "current_timestamp:timestamp with time zone",
    ],
  ]),
  ...group("special-syntax functions", [
    [
      "SELECT position('b' IN t), substring(t FROM 2 FOR 3), trim(LEADING 'x' FROM t), overlay(t PLACING 'a' FROM 2 FOR 1), COLLATION FOR (t), EXTRACT(YEAR FROM ts) FROM s",
      "position:integer",
      "substring:text",
      "ltrim:text",
      "overlay:text",
      "pg_collation_for:text",
      "extract:numeric",
    ],
    [
      "SELECT substring(t FROM 2) AS a1, substring(t FOR 3) AS a2, substring(t FOR 3 FROM 2) AS a3, substring(t SIMILAR '%#\"o_b#\"%' ESCAPE '#') AS a4, substring(t FROM 'o.b') AS a5, substring(t FROM '%#\"o_b#\"%' FOR '#') AS a6, substring(t, 2, 3) AS a7, substring(t, 2) AS a8, substring(c FROM 2) AS a9 FROM s",
      "a1:text",
      "a2:text",
      "a3:text",
      "a4:text",
      "a5:text",
      "a6:text",
      "a7:text",
      "a8:text",
      "a9:text",
    ],
    [
      "SELECT trim(t) AS a1, trim(BOTH 'x' FROM t) AS a2, trim('x' FROM t) AS a3, trim(FROM t) AS a4, trim(TRAILING FROM t) AS a5, trim(BOTH FROM t, 'xyz') AS a6, trim(t, 'xyz') AS a7, trim(TRAILING t, 'x') AS a8, trim(LEADING 'x' FROM c) AS a9 FROM s",
      "a1:text",
      "a2:text",
      "a3:text",
      "a4:text",
      "a5:text",
      "a6:text",
      "a7:text",
      "a8:text",
      "a9:text",
    ],
    [
      "SELECT overlay(t PLACING t FROM 2) AS a1, overlay(t, 'hom', 2, 4) AS a2, overlay(t, t, 2) AS a3, position(t IN t) AS a4, COLLATION FOR ('a') AS a5 FROM s",
      "a1:text",
      "a2:text",
      "a3:text",
      "a4:integer",
      "a5:text",
    ],
    [
      "SELECT EXTRACT(MONTH FROM d) AS a1, extract(dow FROM d) AS a2, EXTRACT(HOUR FROM tz) AS a3, EXTRACT(EPOCH FROM ts) AS a4, EXTRACT('quarter' FROM d) AS a5, EXTRACT(DAY FROM INTERVAL '3 days') AS a6, EXTRACT(SECOND FROM ts) AS a7, EXTRACT(timezone_hour FROM tz) AS a8 FROM s",
      "a1:numeric",
      "a2:numeric",
      "a3:numeric",
      "a4:numeric",
      "a5:numeric",
      "a6:numeric",
      "a7:numeric",
      "a8:numeric",
    ],
    [
      "SELECT ts AT TIME ZONE 'UTC' AS a1, tz AT TIME ZONE 'America/Denver' AS a2, ts AT TIME ZONE INTERVAL '-08:00' AS a3, tz AT LOCAL AS a4, ts AT LOCAL AS a5, (ts, ts) OVERLAPS (tz, tz) AS a6, (d, INTERVAL '1 day') OVERLAPS (ts, INTERVAL '1 day') AS a7, ROW(d, d) OVERLAPS ROW(d, d) AS a8 FROM s",
      "a1:timestamp with time zone",
      "a2:timestamp without time zone",
      "a3:timestamp with time zone",
      "a4:timestamp without time zone",
      "a5:timestamp with time zone",
      "a6:boolean",
      "a7:boolean",
      "a8:boolean",
    ],
    [
      "SELECT current_time(2) AS a1, current_timestamp(0) AS a2, localtime(3) AS a3, localtimestamp(6) AS a4, CURRENT_TIMESTAMP(9) AS a5, USER, CURRENT_ROLE, CURRENT_CATALOG, SYSTEM_USER",
      "a1:time(2) with time zone",
      "a2:timestamp(0) with time zone",
      "a3:time(3) without time zone",
      "a4:timestamp(6) without time zone",
      "a5:timestamp(6) with time zone",
      "user:name",
      "current_role:name",
      "current_catalog:name",
      "system_user:text",
    ],
    [
      "SELECT GROUPING(i) AS a1, GROUPING(i, bi) AS a2 FROM s GROUP BY i, bi",
      "a1:integer",
      "a2:integer",
    ],
  ]),
  ...group("column references keep their modifiers", [
    [
      "SELECT a, v, c, ts, m, ia, ok, j FROM s",
      "a:numeric(10,2)",
      "v:character varying(5)",
      "c:character(3)",
      "ts:timestamp(3) without time zone",
      "m:mood",
      "ia:integer[]",
      "ok:boolean",
      "j:jsonb",
    ],
    ["SELECT * FROM u", "a:integer", "z:character varying(9)"],
    ["SELECT x.a, x.v FROM s AS x", "a:numeric(10,2)", "v:character varying(5)"],
    ["SELECT p, q FROM s AS x (p, q)", "p:numeric(10,2)", "q:numeric(10,2)"],
    ["SELECT s.a, public.u.z FROM s JOIN u ON TRUE", "a:numeric(10,2)", "z:character varying(9)"],
    [
      "SELECT j.z, j.v FROM (s JOIN u ON TRUE) AS j",
      "z:character varying(9)",
      "v:character varying(5)",
    ],
    [
      "SELECT * FROM u, (SELECT i, w FROM s) AS q",
      "a:integer",
      "z:character varying(9)",
      "i:integer",
      "w:character varying(5)",
    ],
    ["SELECT e.k FROM (SELECT a FROM s) AS e (k)", "k:numeric(10,2)"],
    [
      "WITH k AS (SELECT a, v FROM s) SELECT a, v FROM k",
      "a:numeric(10,2)",
      "v:character varying(5)",
    ],
    [
      "WITH k (p) AS (SELECT a, v FROM s) SELECT * FROM k",
      "p:numeric(10,2)",
      "v:character varying(5)",
    ],
    [
      "WITH RECURSIVE k (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM k WHERE n < 3) SELECT n FROM k",
      "n:integer",
    ],
    ["SELECT x, y FROM sv", "x:numeric(10,2)", "y:character varying(5)"],
    ["SELECT * FROM sv", "x:numeric(10,2)", "y:character varying(5)"],
    ["SELECT a FROM s AS l JOIN s AS r USING (a)", "a:numeric(10,2)"],
    ["SELECT (SELECT a FROM s LIMIT 1) AS x", "x:numeric(10,2)"],
    ["SELECT a FROM s ORDER BY 1 LIMIT 1", "a:numeric(10,2)"],
    ["TABLE u", "a:integer", "z:character varying(9)"],
    ["SELECT n FROM (SELECT NULL AS n) AS q", "n:text"],
  ]),
  ...group("casts", [
    [
      "SELECT i::numeric(8,1) AS x1, CAST(i AS varchar(3)) AS x2, v::text AS x3, i::double precision AS x4, i::char AS x5, DATE '2026-01-01'::timestamptz AS x6, TIMESTAMP(2) '2026-01-01' AS x7, d::timestamp(1) AS x8, m::text AS x9, t::mood AS x10, ok::int AS x11 FROM s",
      "x1:numeric(8,1)",
      "x2:character varying(3)",
      "x3:text",
      "x4:double precision",
      "x5:character(1)",
      "x6:timestamp with time zone",
      "x7:timestamp(2) without time zone",
      "x8:timestamp(1) without time zone",
      "x9:text",
      "x10:mood",
      "x11:integer",
    ],
  ]),
  ...group("literals", [
    [
      "SELECT pg_catalog.int4 '1' AS x1, numeric(5,2) '1.5' AS x2, timestamp with time zone '2026-01-01' AS x3, time(2) without time zone '01:02:03' AS x4, bit varying '101' AS x5, interval '1' day AS x6, interval '1-2' year to month AS x7, interval(2) '1.234 s' AS x8, interval '1.234' second(2) AS x9",
      "x1:integer",
      "x2:numeric(5,2)",
      "x3:timestamp with time zone",
      "x4:time(2) without time zone",
      "x5:bit varying",
      "x6:interval day",
      "x7:interval year to month",
      "x8:interval(2)",
      "x9:interval second(2)",
    ],
    [
      "SELECT 1 AS x1, 2147483647 AS x2, 2147483648 AS x3, 9223372036854775807 AS x4, 9223372036854775808 AS x5, -2147483648 AS x6, -9223372036854775808 AS x7, +1 AS x8",
      "x1:integer",
      "x2:integer",
      "x3:bigint",
      "x4:bigint",
      "x5:numeric",
      "x6:integer",
      "x7:bigint",
      "x8:integer",
    ],
    [
      "SELECT 1.5 AS x1, 1e3 AS x2, .5 AS x3, 1.0 AS x4, 1E-2 AS x5",
      ...[1, 2, 3, 4, 5].map((at) => `x${at}:numeric`),
    ],
    [
      "SELECT 'x' AS x1, NULL AS x2, true AS x3, FALSE AS x4",
      "x1:text",
      "x2:text",
      "x3:boolean",
      "x4:boolean",
    ],
    [
      "SELECT 0x10 AS x1, 0x7FFFFFFF AS x2, 0x80000000 AS x3, 0x7FFFFFFFFFFFFFFF AS x4, 0xFFFFFFFFFFFFFFFF AS x5, 1_000 AS x6, 1_000.5 AS x7, 0b101 AS x8, 0o17 AS x9, 1_000e1_0 AS x10, -0x80000000 AS x11",
      "x1:integer",
      "x2:integer",
      "x3:bigint",
      "x4:bigint",
      "x5:numeric",
      "x6:integer",
      "x7:numeric",
      "x8:integer",
      "x9:integer",
      "x10:numeric",
      "x11:integer",
    ],
    [
      "SELECT $$t$$ AS x1, U&'x' AS x2, 'a'\n'b' AS x3, B'101' AS x4, X'1F' AS x5, B'' AS x6",
      "x1:text",
      "x2:text",
      "x3:text",
      'x4:"bit"',
      'x5:"bit"',
      'x6:"bit"',
    ],
  ]),
  ...group("operators", [
    [
      "SELECT t || t AS x1, t || 1 AS x2, 'a' || 'b' AS x3, 'x'::bytea || 'y'::bytea AS x4, j -> 'a' AS x5, j ->> 'a' AS x6, j #> '{a}' AS x7 FROM s",
      "x1:text",
      "x2:text",
      "x3:text",
      "x4:bytea",
      "x5:jsonb",
      "x6:text",
      "x7:jsonb",
    ],
    [
      "SELECT j || '{\"b\":1}' AS x8, '{\"b\":1}' || j AS x9, 'x'::bytea || 'y' AS x10 FROM s",
      "x8:jsonb",
      "x9:jsonb",
      "x10:bytea",
    ],
    [
      "SELECT i + si AS x1, si + si AS x2, i + bi AS x3, i + a AS x4, r + r AS x5, r + i AS x6, dp + i AS x7, i / 2 AS x8, i % 2 AS x9, i ^ 2 AS x10, a ^ 2 AS x11, -a AS x12, -i AS x13, NULL + 1 AS x14, '1' + 1 AS x15 FROM s",
      "x1:integer",
      "x2:smallint",
      "x3:bigint",
      "x4:numeric",
      "x5:real",
      "x6:double precision",
      "x7:double precision",
      "x8:integer",
      "x9:integer",
      "x10:double precision",
      "x11:numeric",
      "x12:numeric",
      "x13:integer",
      "x14:integer",
      "x15:integer",
    ],
    [
      "SELECT i = 1 AS x1, i IS NULL AS x2, i BETWEEN 1 AND 2 AS x3, i IN (1, 2) AS x4, NOT ok AS x5, ok AND ok AS x6, t LIKE 'a%' AS x7, EXISTS (SELECT 1) AS x8, i = ANY (ia) AS x9, i IN (SELECT i FROM s) AS x10, t ~ 'a' AS x11 FROM s",
      ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((at) => `x${at}:boolean`),
    ],
  ]),
  ...group("functions", [
    [
      "SELECT lower(v) AS x1, upper(t) AS x2, btrim(t) AS x3, ltrim(t, 'a') AS x4, rtrim(v) AS x5, substr(t, 1, 2) AS x6, \"substring\"(t, 2) AS x7, length(t) AS x8, char_length(v) AS x9, lower('A') AS x10 FROM s",
      "x1:text",
      "x2:text",
      "x3:text",
      "x4:text",
      "x5:text",
      "x6:text",
      "x7:text",
      "x8:integer",
      "x9:integer",
      "x10:text",
    ],
    [
      "SELECT now() AS x1, two() AS x2, wide(1) AS x3, public.two() AS x4",
      "x1:timestamp with time zone",
      "x2:integer",
      "x3:numeric",
      "x4:integer",
    ],
  ]),
  ...group("CASE", [
    [
      "SELECT CASE WHEN i > 0 THEN a ELSE b END AS x1, CASE WHEN i > 0 THEN a ELSE NULL END AS x2, CASE WHEN i > 0 THEN a ELSE i END AS x3, CASE WHEN i > 0 THEN v ELSE t END AS x4, CASE WHEN i > 0 THEN v ELSE 'x' END AS x5, CASE WHEN i > 0 THEN 1 ELSE 2.5 END AS x6, CASE WHEN i > 0 THEN d ELSE ts END AS x7, CASE WHEN i > 0 THEN m END AS x8, CASE i WHEN 1 THEN 'a' ELSE 'b' END AS x9 FROM s",
      "x1:numeric(10,2)",
      "x2:numeric",
      "x3:numeric",
      "x4:text",
      "x5:character varying",
      "x6:numeric",
      "x7:timestamp without time zone",
      "x8:mood",
      "x9:text",
    ],
  ]),
  ...group("COALESCE, NULLIF, GREATEST and LEAST", [
    [
      "SELECT coalesce(a, b) AS x1, coalesce(a, NULL) AS x2, coalesce(v, 'x') AS x3, coalesce(NULL, NULL) AS x4, coalesce(i, bi) AS x5 FROM s",
      "x1:numeric(10,2)",
      "x2:numeric(10,2)",
      "x3:character varying",
      "x4:text",
      "x5:bigint",
    ],
    [
      "SELECT nullif(a, b) AS x1, nullif(a, 1) AS x2, nullif(v, 'x') AS x3, nullif(i, 1.5) AS x4, nullif(a, NULL) AS x5 FROM s",
      "x1:numeric(10,2)",
      "x2:numeric(10,2)",
      "x3:text",
      "x4:numeric",
      "x5:numeric(10,2)",
    ],
    [
      "SELECT nullif(i, bi) AS n1, nullif(si, i) AS n2, nullif(r, dp) AS n3, nullif(d, ts) AS n4 FROM s",
      "n1:integer",
      "n2:smallint",
      "n3:real",
      "n4:date",
    ],
    [
      "SELECT greatest(a, b) AS x1, least(v, w) AS x2, greatest(a, 1) AS x3, greatest(i, bi, si) AS x4 FROM s",
      "x1:numeric(10,2)",
      "x2:character varying(5)",
      "x3:numeric",
      "x4:bigint",
    ],
  ]),
  ...group("set operations", [
    ["SELECT a FROM s UNION SELECT b FROM s", "a:numeric(10,2)"],
    ["SELECT a FROM s UNION SELECT NULL", "a:numeric"],
    ["SELECT v FROM s UNION ALL SELECT w FROM s", "v:character varying(5)"],
    ["SELECT v FROM s UNION SELECT t FROM s", "v:character varying"],
    ["SELECT t FROM s UNION SELECT v FROM s", "t:text"],
    ["SELECT i::smallint FROM s INTERSECT SELECT i FROM s", "i:integer"],
    ["SELECT i::bigint FROM s EXCEPT SELECT r FROM s", "i:real"],
    ["SELECT d FROM s UNION SELECT ts FROM s UNION SELECT tz FROM s", "d:timestamp with time zone"],
    ["SELECT 1 AS x UNION SELECT 1.5 AS y", "x:numeric"],
    ["SELECT 'a' AS x UNION SELECT 'b'", "x:text"],
    ["(SELECT a FROM s) UNION (SELECT b FROM s ORDER BY 1 LIMIT 1)", "a:numeric(10,2)"],
    ["SELECT a, v FROM s UNION SELECT b, w FROM s", "a:numeric(10,2)", "v:character varying(5)"],
  ]),
  ...group("VALUES", [
    ["VALUES (1, 'a'), (2, NULL)", "column1:integer", "column2:text"],
    ["VALUES (1.5), (2)", "column1:numeric"],
    ["VALUES (NULL), (NULL)", "column1:text"],
    ["VALUES (1), (2147483648)", "column1:bigint"],
    ["VALUES (CAST(1 AS numeric(5,1))), (CAST(2 AS numeric(5,1)))", "column1:numeric(5,1)"],
    ["SELECT * FROM (VALUES (1, 2.5)) AS q (x, y)", "x:integer", "y:numeric"],
  ]),
  ...group("aggregates", [
    [
      "SELECT count(a) AS x1, sum(si) AS x2, sum(i) AS x3, sum(bi) AS x4, sum(a) AS x5, sum(r) AS x6, sum(dp) AS x7, avg(i) AS x8, avg(a) AS x9, avg(r) AS x10, avg(dp) AS x11, min(a) AS x12, max(v) AS x13, min(ts) AS x14, max(d) AS x15, min(m) AS x16, bool_and(ok) AS x17, bool_or(ok) AS x18, every(ok) AS x19, string_agg(t, ',') AS x20, array_agg(a) AS x21, array_agg(m) AS x22, max(i) AS x23, count(DISTINCT i) AS x24 FROM s",
      "x1:bigint",
      "x2:bigint",
      "x3:bigint",
      "x4:numeric",
      "x5:numeric",
      "x6:real",
      "x7:double precision",
      "x8:numeric",
      "x9:numeric",
      "x10:double precision",
      "x11:double precision",
      "x12:numeric",
      "x13:text",
      "x14:timestamp without time zone",
      "x15:date",
      "x16:mood",
      "x17:boolean",
      "x18:boolean",
      "x19:boolean",
      "x20:text",
      "x21:numeric[]",
      "x22:mood[]",
      "x23:integer",
      "x24:bigint",
    ],
  ]),
  ...group("operator resolution: exact match, unknown literals, implicit casts, preferred types", [
    [
      "SELECT i + i AS x1, si + si AS x2, i + '1' AS x3, '1' || t AS x4, si + bi AS x5 FROM s",
      "x1:integer",
      "x2:smallint",
      "x3:integer",
      "x4:text",
      "x5:bigint",
    ],
    [
      "SELECT i + r AS x1, i * 1.5 AS x2, i ^ i AS x3, bi % si AS x4, r * r AS x5, r + dp AS x6 FROM s",
      "x1:double precision",
      "x2:numeric",
      "x3:double precision",
      "x4:bigint",
      "x5:real",
      "x6:double precision",
    ],
    [
      "SELECT d + i AS x1, d - d AS x2, ts - ts AS x3, tz + interval '1 day' AS x4, d + interval '1 day' AS x5 FROM s",
      "x1:date",
      "x2:integer",
      "x3:interval",
      "x4:timestamp with time zone",
      "x5:timestamp without time zone",
    ],
    [
      "SELECT t || i AS x1, i || t AS x2, ia || i AS x3, i || ia AS x4, ia || ia AS x5, v || w AS x6 FROM s",
      "x1:text",
      "x2:text",
      "x3:integer[]",
      "x4:integer[]",
      "x5:integer[]",
      "x6:text",
    ],
    [
      "SELECT j -> 'a' AS x1, j ->> 'a' AS x2, j #> '{a}' AS x3, j -> 1 AS x4 FROM s",
      "x1:jsonb",
      "x2:text",
      "x3:jsonb",
      "x4:jsonb",
    ],
  ]),
  ...group("mathematical operators", [
    [
      "SELECT |/ 25.0 AS x1, ||/ 64.0 AS x2, @ -5.0 AS x3, @ si AS x4, |/ i AS x5, ||/ dp AS x6 FROM s",
      "x1:double precision",
      "x2:double precision",
      "x3:numeric",
      "x4:smallint",
      "x5:double precision",
      "x6:double precision",
    ],
    [
      "SELECT 91 & 15 AS x1, 32 | 3 AS x2, 17 # 5 AS x3, ~ 1 AS x4, 1 << 4 AS x5, 8 >> 2 AS x6 FROM s",
      "x1:integer",
      "x2:integer",
      "x3:integer",
      "x4:integer",
      "x5:integer",
      "x6:integer",
    ],
    [
      "SELECT i & si AS x1, bi | 1 AS x2, si # si AS x3, ~ bi AS x4, bi << 2 AS x5, - si AS x6 FROM s",
      "x1:integer",
      "x2:bigint",
      "x3:smallint",
      "x4:bigint",
      "x5:bigint",
      "x6:smallint",
    ],
    [
      "SELECT |/ 4 + 5 AS x1, @ -i * 2 AS x2, - ~ i AS x3 FROM s",
      "x1:double precision",
      "x2:integer",
      "x3:integer",
    ],
  ]),
  ...group("function resolution: exact, unknown literals, implicit casts, preferred types", [
    [
      "SELECT abs(i) AS x1, abs(r) AS x2, abs(a) AS x3, abs(-1.5) AS x4, round(a) AS x5, round(dp) AS x6, round(a, 1) AS x7, round(i) AS x8, power(i, 2) AS x9 FROM s",
      "x1:integer",
      "x2:real",
      "x3:numeric",
      "x4:numeric",
      "x5:numeric",
      "x6:double precision",
      "x7:numeric",
      "x8:double precision",
      "x9:double precision",
    ],
    [
      "SELECT length('abc') AS x1, upper('x') AS x2, lower(v) AS x3, left(t, 1) AS x4, md5(t) AS x5, date_trunc('day', ts) AS x6, date_part('year', ts) AS x7 FROM s",
      "x1:integer",
      "x2:text",
      "x3:text",
      "x4:text",
      "x5:text",
      "x6:timestamp without time zone",
      "x7:double precision",
    ],
    [
      "SELECT now() AS x1, random() AS x2, pi() AS x3, make_interval() AS x4, make_interval(1, 2) AS x5 FROM s",
      "x1:timestamp with time zone",
      "x2:double precision",
      "x3:double precision",
      "x4:interval",
      "x5:interval",
    ],
  ]),
  ...group("function resolution: polymorphic, variadic and default arguments", [
    [
      "SELECT array_append(ia, i) AS x1, array_prepend(i, ia) AS x2, array_cat(ia, ia) AS x3, array_position(ia, i) AS x4, array_to_string(ia, ',') AS x5, cardinality(ia) AS x6, array_fill(i, ARRAY[2]) AS x7 FROM s",
      "x1:integer[]",
      "x2:integer[]",
      "x3:integer[]",
      "x4:integer",
      "x5:text",
      "x6:integer",
      "x7:integer[]",
    ],
    [
      "SELECT array_append(ia, bi) AS x1, array_append(ia, 1) AS x2 FROM s",
      "x1:bigint[]",
      "x2:integer[]",
    ],
    ["SELECT unnest(ia) AS x1, unnest(ARRAY['a', 'b']) AS x2 FROM s", "x1:integer", "x2:text"],
    [
      "SELECT concat(t, i, d) AS x1, concat_ws(',', t, i) AS x2, format('%s', t) AS x3, num_nulls(i, t) AS x4, json_build_object('a', i) AS x5, jsonb_build_array(i, t) AS x6, jsonb_extract_path(j, 'a', 'b') AS x7 FROM s",
      "x1:text",
      "x2:text",
      "x3:text",
      "x4:integer",
      "x5:json",
      "x6:jsonb",
      "x7:jsonb",
    ],
    [
      "SELECT max(m) AS x1, min(ia) AS x2, array_agg(ia) AS x3, array_agg(m) AS x4, json_agg(i) AS x5, jsonb_agg(t) AS x6, bit_and(i) AS x7, stddev(i) AS x8 FROM s",
      "x1:mood",
      "x2:integer[]",
      "x3:integer[]",
      "x4:mood[]",
      "x5:json",
      "x6:jsonb",
      "x7:integer",
      "x8:numeric",
    ],
  ]),
];

/** The forms the view columns need typed (ADR 0057 Decision 2.4). */
export const viewColumnCases: readonly QueryResultCase[] = [
  ...group("value functions, set-returning calls and system columns", [
    [
      "SELECT current_user AS x1, current_schema AS x2, session_user AS x3, rows() AS x4 FROM s",
      "x1:name",
      "x2:name",
      "x3:name",
      "x4:integer",
    ],
    ["SELECT ctid AS x1, tableoid AS x2, xmin AS x3 FROM s", "x1:tid", "x2:oid", "x3:xid"],
    ["SELECT (pg_control_system()).pg_control_version AS x FROM s", "x:integer"],
    ['SELECT "text"(i) AS x1, "int8"(i) AS x2 FROM s', "x1:text", "x2:bigint"],
  ]),
  ...group("functions in FROM", [
    ["SELECT g FROM generate_series(1, 2) AS g", "g:integer"],
    ["SELECT * FROM generate_series(1, 2)", "generate_series:integer"],
    [
      "SELECT g.n, g.o FROM generate_series(1, 3) WITH ORDINALITY AS g (n, o)",
      "n:integer",
      "o:bigint",
    ],
    ["SELECT key, value FROM s, jsonb_each(j)", "key:text", "value:jsonb"],
    ["SELECT r.x FROM json_to_record('{\"x\": 1}') AS r (x integer, y text)", "x:integer"],
    ["SELECT r.o FROM ROWS FROM (generate_series(1, 3)) WITH ORDINALITY AS r (n, o)", "o:bigint"],
    ["SELECT g FROM s, LATERAL generate_series(1, s.i) AS g", "g:integer"],
  ]),
  ...group("value expressions: whole rows, subscripts, fields, calls, TREAT, rows and arrays", [
    ["SELECT count(sp.*) AS c FROM sp", "c:bigint"],
    ["SELECT to_json(sp.*) AS j, to_json(ROW(sp.*, 1)) AS r FROM sp", "j:json", "r:json"],
    [
      "SELECT bx[0] AS a, ls[1] AS b, ln[2] AS c, nm[0] AS d, v2[0] AS e, ov[0] AS f FROM vec",
      "a:point",
      "b:point",
      "c:double precision",
      'd:"char"',
      "e:smallint",
      "f:oid",
    ],
    [
      "SELECT (SELECT ARRAY[1, 2])[1] AS x, (SELECT ia FROM s LIMIT 1)[1:2] AS y, (SELECT p FROM sp LIMIT 1).y AS z",
      "x:integer",
      "y:integer[]",
      "z:text",
    ],
    [
      "SELECT ARRAY[[1, 2], [3, 4]] AS m, ARRAY[[1.5]] AS n, (ARRAY[[1, 2], [3, 4]])[1][2] AS e",
      "m:integer[]",
      "n:numeric[]",
      "e:integer",
    ],
    ["SELECT (p).* FROM sp", "x:integer", "y:text"],
    ["SELECT (sp).n AS n, x(p) AS fx, y(p) FROM sp", "n:integer", "fx:integer", "y:text"],
    [
      "SELECT named(a => 1, b => 2) AS x1, named(b => 2, a => 1) AS x2, named(1, b => 2) AS x3, named(a := 3) AS x4",
      ...[1, 2, 3, 4].map((at) => `x${at}:bigint`),
    ],
    [
      "SELECT make_date(year => 2020, month => 1, day => 1) AS d, make_interval(days => 2) AS i, make_interval(1, secs => 1.5) AS j",
      "d:date",
      "i:interval",
      "j:interval",
    ],
    [
      "SELECT vsum(VARIADIC ARRAY[1, 2]) AS a, vsum(VARIADIC v => ARRAY[3]) AS b, vsum(1, 2) AS c, concat_ws(',', VARIADIC ARRAY['a', 'b']) AS d, jsonb_build_object(VARIADIC ARRAY['a', 'b']) AS e",
      "a:integer",
      "b:integer",
      "c:integer",
      "d:text",
      "e:jsonb",
    ],
    [
      "SELECT TREAT(i AS bigint), TREAT(t AS text) AS tt, TREAT(a AS numeric(10, 2)) AS n FROM s",
      "int8:bigint",
      "tt:text",
      "n:numeric(10,2)",
    ],
    ["SELECT (1, 'a')::pair AS c, ROW(i, t)::pair FROM s", "c:pair", "row:pair"],
    ["SELECT (i, t)::pair FROM s", "row:pair"],
  ]),
  ...group("USING joins and subscripts of jsonb and ranges", [
    ["SELECT j.a FROM (u AS u1 JOIN u AS u2 USING (a)) AS j", "a:integer"],
    ["SELECT j.a FROM u AS u1 JOIN u AS u2 USING (a) AS j", "a:integer"],
    ["SELECT j['a']['b'] AS x1, j[0] AS x2 FROM s", "x1:jsonb", "x2:jsonb"],
    [
      "SELECT r + r AS x1, r * r AS x2, r - r AS x3, r << r AS x4, r >> r AS x5, mr + mr AS x6 FROM rg",
      "x1:int4range",
      "x2:int4range",
      "x3:int4range",
      "x4:boolean",
      "x5:boolean",
      "x6:int4multirange",
    ],
  ]),
  ...group("logical, comparison and string operators", [
    [
      "SELECT i BETWEEN SYMMETRIC 10 AND 1 AS x1, i NOT BETWEEN ASYMMETRIC 1 AND 10 AS x2, i ISNULL AS x3, i NOTNULL AS x4, ok IS UNKNOWN AS x5, ok IS NOT UNKNOWN AS x6 FROM s",
      ...[1, 2, 3, 4, 5, 6].map((at) => `x${at}:boolean`),
    ],
    [
      "SELECT t ^@ 'a' AS x1, t SIMILAR TO 'a%' AS x2, t NOT SIMILAR TO 'a#%' ESCAPE '#' AS x3, t IS NOT NFC NORMALIZED AS x4, t ~ 'a' AS x5, t !~* 'a' AS x6, t LIKE 'a!%' ESCAPE '!' AS x7, t ILIKE 'a' AS x8, t || t AS x9 FROM s",
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((at) => `x${at}:boolean`),
      "x9:text",
    ],
    [
      "SELECT normalize(t) AS x1, NORMALIZE(t, NFKD) AS x2, normalize(t, nfc) FROM s",
      "x1:text",
      "x2:text",
      "normalize:text",
    ],
  ]),
  ...group("bit string operators", [
    [
      "SELECT bs & bs AS x1, bs | bs AS x2, bs # bs AS x3, ~bs AS x4, bs << 1 AS x5, bs >> 1 AS x6, bs || bs AS x7 FROM ops",
      'x1:"bit"',
      'x2:"bit"',
      'x3:"bit"',
      'x4:"bit"',
      'x5:"bit"',
      'x6:"bit"',
      "x7:bit varying",
    ],
  ]),
  ...group("geometric operators", [
    [
      "SELECT @-@ ls AS x1, @@ bx AS x2, # pa AS x3, pt ## ls AS x4, pt <-> ci AS x5, pt <@ ci AS x6, bx && bx AS x7, bx &< bx AS x8, bx <<| bx AS x9, bx <^ bx AS x10, ls ?# bx AS x11, ?- ls AS x12, pt ?| pt AS x13, ls ?-| ls AS x14, ls ?|| ls AS x15, pt ~= pt AS x16, bx + pt AS x17 FROM ops",
      "x1:double precision",
      "x2:point",
      "x3:integer",
      "x4:point",
      "x5:double precision",
      ...[6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].map((at) => `x${at}:boolean`),
      "x17:box",
    ],
  ]),
  ...group("network address operators", [
    [
      "SELECT ip <<= nw AS x1, nw >>= ip AS x2, ip && nw AS x3, ip << nw AS x4, ip + 1 AS x5, ip - ip AS x6, ~ip AS x7, ip & ip AS x8 FROM ops",
      "x1:boolean",
      "x2:boolean",
      "x3:boolean",
      "x4:boolean",
      "x5:inet",
      "x6:bigint",
      "x7:inet",
      "x8:inet",
    ],
  ]),
  ...group("text search operators", [
    [
      "SELECT tv @@ tq AS x1, tq @@ tv AS x2, t @@ tq AS x3, tv @@@ tq AS x4, tq && tq AS x5, !! tq AS x6, tq <-> tq AS x7, tq <@ tq AS x8, tv || tv AS x9 FROM ops, s",
      "x1:boolean",
      "x2:boolean",
      "x3:boolean",
      "x4:boolean",
      "x5:tsquery",
      "x6:tsquery",
      "x7:tsquery",
      "x8:boolean",
      "x9:tsvector",
    ],
  ]),
  ...group("JSON operators", [
    [
      "SELECT j -> 'a' AS x1, j ->> 'a' AS x2, j #> '{a}' AS x3, j #>> '{a,0}' AS x4, '{\"a\":1}' <@ j AS x5, j ?| ARRAY['a', 'b'] AS x6, j ?& ARRAY['a'] AS x7, j #- '{a,0}' AS x8, j @? '$.a[*] ? (@ > 2)' AS x9, j @@ '$.a[*] > 2' AS x10, j || j AS x11, j - 'a' AS x12 FROM s",
      "x1:jsonb",
      "x2:text",
      "x3:jsonb",
      "x4:text",
      ...[5, 6, 7].map((at) => `x${at}:boolean`),
      "x8:jsonb",
      "x9:boolean",
      "x10:boolean",
      "x11:jsonb",
      "x12:jsonb",
    ],
  ]),
  ...group("array and range operators", [
    [
      "SELECT ia @> ia AS x1, ia <@ ia AS x2, ia && ia AS x3, ia || ia AS x4, ia || 1 AS x5 FROM s",
      "x1:boolean",
      "x2:boolean",
      "x3:boolean",
      "x4:integer[]",
      "x5:integer[]",
    ],
    [
      "SELECT r @> 1 AS x1, 4 <@ r AS x2, r && r AS x3, r << r AS x4, r &< r AS x5, r -|- r AS x6, r + r AS x7, r * r AS x8, mr && r AS x9 FROM rg",
      ...[1, 2, 3, 4, 5, 6].map((at) => `x${at}:boolean`),
      "x7:int4range",
      "x8:int4range",
      "x9:boolean",
    ],
  ]),
  ...group("SQL/JSON constructors", [
    [
      "SELECT json_object('a' VALUE i, 'b': t), json_object() AS o2, json_object(RETURNING jsonb) AS o3, json_object('a' VALUE i RETURNING varchar(3)) AS o4, json_object('a' VALUE i RETURNING bytea FORMAT JSON ENCODING UTF8) AS o5, json_object('{a,b}') AS o6 FROM s",
      "json_object:json",
      "o2:json",
      "o3:jsonb",
      "o4:character varying(3)",
      "o5:bytea",
      "o6:json",
    ],
    [
      "SELECT json_array(i, t), json_array() AS a2, json_array(RETURNING jsonb) AS a3, json_array(SELECT i FROM s) AS a4, json_array(SELECT t FROM s FORMAT JSON RETURNING text) AS a5 FROM s",
      "json_array:json",
      "a2:json",
      "a3:jsonb",
      "a4:json",
      "a5:text",
    ],
    [
      "SELECT json_objectagg(t VALUE i), json_arrayagg(i) AS g2, json_arrayagg(i ORDER BY i ABSENT ON NULL RETURNING jsonb) AS g3, json_objectagg(t VALUE i RETURNING text) AS g4 FROM s",
      "json_objectagg:json",
      "g2:json",
      "g3:jsonb",
      "g4:text",
    ],
    [
      "SELECT json_arrayagg(i) OVER (ORDER BY k) AS w1, json_objectagg(t VALUE i) FILTER (WHERE i > 0) OVER () AS w2 FROM (SELECT i, 1 AS k, t FROM s) AS q",
      "w1:json",
      "w2:json",
    ],
    [
      "SELECT json(t), json_scalar(i) AS s2, json_serialize(j) AS s3, json_serialize(t FORMAT JSON RETURNING varchar(4)) AS s4, json_serialize(j RETURNING bytea) AS s5, json_serialize(j RETURNING char(3)) AS s6 FROM s",
      "json:json",
      "s2:json",
      "s3:text",
      "s4:character varying(4)",
      "s5:bytea",
      "s6:character(3)",
    ],
  ]),
  ...group("SQL/JSON predicate and query functions", [
    [
      "SELECT t IS JSON, t IS NOT JSON OBJECT WITH UNIQUE KEYS AS p2, j IS JSON ARRAY AS p3, 'x' IS JSON SCALAR AS p4 FROM s",
      "?column?:boolean",
      "p2:boolean",
      "p3:boolean",
      "p4:boolean",
    ],
    [
      "SELECT json_exists(j, '$.a'), json_exists(t, '$.a' PASSING i AS x ERROR ON ERROR) AS e2 FROM s",
      "json_exists:boolean",
      "e2:boolean",
    ],
    [
      "SELECT json_value(j, '$.a'), json_value(j, '$.a' RETURNING int) AS v2, json_value(j, '$.a' RETURNING varchar(3)) AS v3, json_value(j, '$.a' RETURNING numeric(5, 1) DEFAULT 1 ON ERROR) AS v4, json_value(j, '$.a' RETURNING char(3)) AS v5, json_value(j, '$.a' RETURNING int[]) AS v6 FROM s",
      "json_value:text",
      "v2:integer",
      "v3:character varying(3)",
      "v4:numeric(5,1)",
      "v5:character(3)",
      "v6:integer[]",
    ],
    [
      "SELECT json_query(j, '$.a'), json_query(j, '$.a' RETURNING text) AS q2, json_query(j, '$.a' RETURNING json FORMAT JSON) AS q3, json_query(j, '$.a' RETURNING int WITH WRAPPER) AS q4, json_query(j, '$.a' RETURNING varchar(3) OMIT QUOTES) AS q5, json_query(j, '$.a' EMPTY OBJECT ON ERROR) AS q6 FROM s",
      "json_query:jsonb",
      "q2:text",
      "q3:json",
      "q4:integer",
      "q5:character varying(3)",
      "q6:jsonb",
    ],
  ]),
  ...group("JSON_TABLE columns", [
    [
      "SELECT jt.* FROM s, JSON_TABLE(s.j, '$[*]' COLUMNS (o FOR ORDINALITY, a int PATH '$', b text FORMAT JSON PATH '$.b', e boolean EXISTS PATH '$.e', e2 int EXISTS, q jsonb PATH '$' WITH WRAPPER, v varchar(3) PATH '$' OMIT QUOTES NULL ON EMPTY ERROR ON ERROR, n numeric(5, 1) PATH '$', d date, z bytea FORMAT JSON ENCODING UTF8)) AS jt",
      "o:integer",
      "a:integer",
      "b:text",
      "e:boolean",
      "e2:integer",
      "q:jsonb",
      "v:character varying(3)",
      "n:numeric(5,1)",
      "d:date",
      "z:bytea",
    ],
    [
      "SELECT * FROM JSON_TABLE(jsonb '1', '$' COLUMNS (a int, NESTED PATH '$.x' COLUMNS (b text, c FOR ORDINALITY), d date, NESTED '$.y' AS p COLUMNS (e boolean EXISTS, NESTED '$.z' COLUMNS (f bigint))))",
      "a:integer",
      "d:date",
      "b:text",
      "c:integer",
      "e:boolean",
      "f:bigint",
    ],
    [
      "SELECT json_table.a, json_table.b AS b2 FROM JSON_TABLE(jsonb '1', '$' COLUMNS (a smallint, b char(3)) EMPTY ON ERROR)",
      "a:smallint",
      "b2:character(3)",
    ],
    [
      "SELECT * FROM JSON_TABLE(jsonb '1', '$' PASSING 1 AS x COLUMNS (a int, b text)) AS jt (x)",
      "x:integer",
      "b:text",
    ],
    [
      "SELECT jt.a + 1, upper(jt.t) AS u, jt.a IS NULL AS n FROM s, LATERAL JSON_TABLE(s.t FORMAT JSON, '$' COLUMNS (a int, t text)) AS jt",
      "?column?:integer",
      "u:text",
      "n:boolean",
    ],
  ]),
  ...group("XML constructors", [
    [
      "SELECT xmlelement(name e, xmlattributes(t, i AS n), 'a') AS e, xmlforest(t, i) AS f, xmlconcat(x, '<b/>') AS c, xmlpi(name p, t) AS p, xmlroot(x, version '1.0', standalone yes) AS r, xmlparse(document t) AS pa FROM xm",
      "e:xml",
      "f:xml",
      "c:xml",
      "p:xml",
      "r:xml",
      "pa:xml",
    ],
    [
      "SELECT xmlelement(name e), xmlforest(t), xmlconcat(x), xmlpi(name p), xmlroot(x, version no value), xmlparse(content t), xmlserialize(document x AS text), xmlexists('//a' PASSING x), x IS DOCUMENT, x IS NOT DOCUMENT AS nd FROM xm",
      "xmlelement:xml",
      "xmlforest:xml",
      "xmlconcat:xml",
      "xmlpi:xml",
      "xmlroot:xml",
      "xmlparse:xml",
      "xmlserialize:text",
      "xmlexists:boolean",
      "?column?:boolean",
      "nd:boolean",
    ],
    [
      "SELECT xmlserialize(content x AS varchar(10) INDENT) AS a, xmlserialize(document x AS character(3) NO INDENT) AS b, xmlserialize(document x AS name) AS c, xmlserialize(document x AS pg_catalog.text) AS d FROM xm",
      "a:character varying(10)",
      "b:character(3)",
      "c:name",
      "d:text",
    ],
    ["SELECT xmlcomment(t) AS a, xmltext(t) AS b FROM xm", "a:xml", "b:xml"],
    ["SELECT xmlagg(x) AS c FROM xm", "c:xml"],
  ]),
  ...group("XMLTABLE columns", [
    [
      "SELECT xt.* FROM xm, XMLTABLE(XMLNAMESPACES('http://e.x' AS e), '/e:r' PASSING xm.x COLUMNS o FOR ORDINALITY, a int PATH '@a' DEFAULT 0 NOT NULL, b text, c numeric(5, 1) PATH 'c', d date NULL, e xml PATH '.', f varchar(3), g int[]) AS xt",
      "o:integer",
      "a:integer",
      "b:text",
      "c:numeric(5,1)",
      "d:date",
      "e:xml",
      "f:character varying(3)",
      "g:integer[]",
    ],
    [
      "SELECT * FROM XMLTABLE('/r' PASSING '<r/>' COLUMNS a smallint, b char(3)) AS xt (p)",
      "p:smallint",
      "b:character(3)",
    ],
    [
      "SELECT xmltable.a + 1, upper(xmltable.b) AS u FROM xm, LATERAL XMLTABLE('/r' PASSING x COLUMNS a int, b text)",
      "?column?:integer",
      "u:text",
    ],
  ]),
  ...group("OPERATOR(schema.op)", [
    [
      "SELECT 3 OPERATOR(pg_catalog.+) 4 AS x1, OPERATOR(pg_catalog.-) i AS x2, i OPERATOR(pg_catalog.=) 4 AS x3 FROM s",
      "x1:integer",
      "x2:integer",
      "x3:boolean",
    ],
  ]),
];

/** Queries whose types the helper does not give: untyped, PostgreSQL's function or `char` result. */
export const untypedCases: readonly QueryResultCase[] = group("untyped", [
  ["SELECT max(c) AS x1, array_agg(c) AS x2 FROM s", ...[1, 2].map((at) => `x${at}:untyped`)],
  ["SELECT a FROM s JOIN u USING (a)", "a:untyped"],
  ["SELECT c FROM s UNION SELECT t FROM s", "c:untyped"],
]);

/** Queries PostgreSQL rejects, where the helper gives `untyped` as well. */
export const rejectedCases: readonly QueryResultCase[] = group("failures", [
  ["SELECT CASE WHEN i > 0 THEN i ELSE d END AS x FROM s", "x:untyped"],
  ["SELECT d FROM s UNION SELECT i FROM s", "d:untyped"],
]);

const formatType = (type: DataType): string => {
  const { dimensions = 0, modifiers, name } = type;
  // An interval with fields (`[range mask, precision]`) is spelled by the model's own label.
  if (name === "interval" && modifiers?.length === 2) {
    return dataTypeLabel(type);
  }
  const [word, ...rest] = name.split(" ");
  // `format_type` quotes a `bit` without a length, which a bit-string constant has.
  const written =
    modifiers === undefined
      ? name === "bit"
        ? '"bit"'
        : name
      : /^time|^interval/.test(name)
        ? [`${word}(${modifiers.join(",")})`, ...rest].join(" ")
        : `${name}(${modifiers.join(",")})`;
  return `${written}${"[]".repeat(dimensions)}`.replace(/^public\./, "");
};

const labelOf = (name: string, type: DataType | "untyped"): string =>
  `${name}:${type === "untyped" ? type : formatType(type)}`;

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

/** The model of `sql`, a script of statements. */
export const modelOf = (sql: string): DatabaseSchema =>
  run(toDatabaseSchema(run(document(schema, trivia).decode(sql))));

/** The helper's `name:type` for each result column of `sql` over `model`; `undefined`: not known. */
export const resultLabels = (sql: string, model: DatabaseSchema): readonly string[] | undefined =>
  queryResultTypes(run(document(query).decode(sql)), model)?.map(({ name, type }) =>
    labelOf(name, type),
  );
