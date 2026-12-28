// PostgreSQL 18 queries, data-modifying statements and utility statements, form by form from each
// command's Synopsis. Query clauses are measured inside `CREATE VIEW … AS <query>` wherever a view
// accepts them, so a missing top-level SELECT does not hide the coverage of its clauses.
import type { Section } from "../../src/catalog.ts";

const docs = "https://www.postgresql.org/docs/18/";
const select = `${docs}sql-select.html`;
const queries = `${docs}queries-table-expressions.html`;
const withQueries = `${docs}queries-with.html`;
const insert = `${docs}sql-insert.html`;
const update = `${docs}sql-update.html`;
const del = `${docs}sql-delete.html`;
const merge = `${docs}sql-merge.html`;
const copy = `${docs}sql-copy.html`;
const set = `${docs}sql-set.html`;
const fetch = `${docs}sql-fetch.html`;
const move = `${docs}sql-move.html`;
const vacuum = `${docs}sql-vacuum.html`;
const analyze = `${docs}sql-analyze.html`;
const cluster = `${docs}sql-cluster.html`;
const reindex = `${docs}sql-reindex.html`;
const explain = `${docs}sql-explain.html`;
const lock = `${docs}sql-lock.html`;

/** The query measured as the body of a view, so only the query's own syntax can fail. */
const view = (query: string) => `CREATE VIEW st_v AS ${query};`;

const tables = "CREATE TABLE st_t (a integer, b text); CREATE TABLE st_u (a integer, c text);";
const rows = `${tables} INSERT INTO st_t VALUES (1, 'x'), (2, 'y'); INSERT INTO st_u VALUES (1, 'z');`;
const tree = "CREATE TABLE st_tree (id integer, parent integer);";
const inherited = `${tables} CREATE TABLE st_child () INHERITS (st_t);`;

const insertSetup = `${tables}
CREATE TABLE st_i (
  a integer,
  b text DEFAULT 'x',
  i integer GENERATED ALWAYS AS IDENTITY,
  CONSTRAINT st_i_a UNIQUE (a)
);
CREATE UNIQUE INDEX st_i_b ON st_i (b COLLATE "C" text_pattern_ops);
CREATE UNIQUE INDEX st_i_lower ON st_i ((lower(b)));`;
const composite = `CREATE TYPE st_pair AS (x integer, y integer);
CREATE TABLE st_c (arr integer[], p st_pair);
INSERT INTO st_c VALUES (ARRAY[1], ROW(1, 2));`;
const mergeSetup = `${rows} CREATE TABLE st_m (a integer, b text, i integer GENERATED ALWAYS AS IDENTITY);`;

const cursorSetup = `${rows} BEGIN; DECLARE st_cur SCROLL CURSOR FOR SELECT a FROM st_t;`;
const currentOf = `${rows} BEGIN; DECLARE st_cur CURSOR FOR SELECT a FROM st_t FOR UPDATE; FETCH st_cur;`;
const deferrable = `CREATE TABLE st_t (
  a integer CONSTRAINT st_k1 UNIQUE DEFERRABLE,
  b integer CONSTRAINT st_k2 UNIQUE DEFERRABLE
);`;
const indexed = `${rows} CREATE INDEX st_t_a ON st_t (a);`;

export const statementSections: Section[] = [
  {
    items: [
      {
        form: "SELECT",
        probes: ["SELECT a FROM st_t;", "SELECT a, b FROM st_t WHERE a = 1;"],
        reference: `${select}`,
        setup: tables,
      },
      {
        form: "SELECT without FROM",
        probes: ["SELECT 1 AS st_one;"],
        reference: `${select}#SQL-FROM`,
      },
      {
        form: "SELECT with an empty select list",
        probes: ["SELECT FROM st_t;", view("SELECT FROM st_t")],
        reference: `${select}#SQL-SELECT-LIST`,
        setup: tables,
      },
      {
        form: "( select ) at top level",
        probes: ["(SELECT a FROM st_t);", "((SELECT a FROM st_t));"],
        reference: `${select}#SQL-UNION`,
        setup: tables,
      },
      {
        form: "VALUES",
        probes: ["VALUES (1, 'st');", "VALUES (1, 'st'), (2, 'su');"],
        reference: `${docs}sql-values.html`,
      },
      {
        form: "TABLE name",
        probes: ["TABLE st_t;", "TABLE ONLY st_t;", "TABLE st_t *;"],
        reference: `${select}#SQL-TABLE`,
        setup: tables,
      },
    ],
    title: "Query statements",
  },
  {
    items: [
      {
        form: "SELECT *",
        probes: [view("SELECT * FROM st_t")],
        reference: `${select}#SQL-SELECT-LIST`,
        setup: tables,
      },
      {
        form: "SELECT table_name.*",
        probes: [view("SELECT st_t.* FROM st_t"), view("SELECT public.st_t.* FROM st_t")],
        reference: `${select}#SQL-SELECT-LIST`,
        setup: tables,
      },
      {
        form: "SELECT expression",
        probes: [view("SELECT a FROM st_t"), view("SELECT a, b, a + 1 AS c FROM st_t")],
        reference: `${select}#SQL-SELECT-LIST`,
        setup: tables,
      },
      {
        form: "SELECT expression AS output_name",
        note: "The second probe uses a reserved keyword as the output name, which AS allows.",
        probes: [view("SELECT a AS x FROM st_t"), view("SELECT a AS order FROM st_t")],
        reference: `${select}#SQL-SELECT-LIST`,
        setup: tables,
      },
      {
        form: "SELECT expression output_name (without AS)",
        probes: [view("SELECT a x FROM st_t"), view("SELECT a, b y FROM st_t")],
        reference: `${select}#SQL-SELECT-LIST`,
        setup: tables,
      },
      {
        form: "SELECT ALL",
        probes: [view("SELECT ALL a FROM st_t")],
        reference: `${select}#SQL-DISTINCT`,
        setup: tables,
      },
      {
        form: "SELECT DISTINCT",
        probes: [view("SELECT DISTINCT a FROM st_t"), view("SELECT DISTINCT a, b FROM st_t")],
        reference: `${select}#SQL-DISTINCT`,
        setup: tables,
      },
      {
        form: "SELECT DISTINCT ON ( expression [, ...] )",
        probes: [
          view("SELECT DISTINCT ON (a) a, b FROM st_t"),
          view("SELECT DISTINCT ON (a, b) a, b FROM st_t ORDER BY a, b"),
        ],
        reference: `${select}#SQL-DISTINCT`,
        setup: tables,
      },
    ],
    title: "Query: select list and DISTINCT",
  },
  {
    items: [
      {
        form: "FROM table_name",
        probes: [view("SELECT b FROM st_t"), view("SELECT a FROM public.st_t")],
        reference: `${select}#SQL-FROM`,
        rejects: [
          view("SELECT a WHERE a > 1 FROM st_t"),
          view("SELECT a FROM st_t GROUP BY a WHERE a > 1"),
          view("SELECT a FROM st_t ORDER BY a GROUP BY a"),
          view("SELECT a FROM st_t user"),
          view("SELECT a order FROM st_t"),
          view("SELECT a limit FROM st_t"),
        ],
        setup: tables,
      },
      {
        form: "FROM ONLY table_name",
        probes: [view("SELECT a FROM ONLY st_t")],
        reference: `${select}#SQL-FROM`,
        rejects: [view("SELECT a FROM ONLY st_t *"), view("SELECT a FROM ONLY (st_t) *")],
        setup: inherited,
      },
      {
        form: "FROM table_name *",
        probes: [view("SELECT a FROM st_t *")],
        reference: `${select}#SQL-FROM`,
        setup: inherited,
      },
      {
        form: "FROM ONLY ( table_name )",
        note: "Not in the Synopsis; the engine accepts it.",
        probes: [view("SELECT a FROM ONLY (st_t)")],
        reference: `${select}#SQL-FROM`,
        setup: inherited,
      },
      {
        form: "FROM table_name [ AS ] alias",
        probes: [view("SELECT x.a FROM st_t AS x"), view("SELECT x.a FROM st_t x")],
        reference: `${queries}#QUERIES-TABLE-ALIASES`,
        setup: tables,
      },
      {
        form: "FROM table_name [ AS ] alias ( column_alias [, ...] )",
        probes: [view("SELECT x.p FROM st_t AS x (p)"), view("SELECT x.q FROM st_t x (p, q)")],
        reference: `${queries}#QUERIES-TABLE-ALIASES`,
        setup: tables,
      },
      {
        form: "FROM … TABLESAMPLE SYSTEM ( argument )",
        probes: [
          view("SELECT a FROM st_t TABLESAMPLE SYSTEM (50)"),
          view("SELECT x.a FROM st_t AS x TABLESAMPLE SYSTEM (50)"),
        ],
        reference: `${select}#SQL-FROM`,
        setup: tables,
      },
      {
        form: "FROM … TABLESAMPLE BERNOULLI ( argument )",
        probes: [view("SELECT a FROM st_t TABLESAMPLE BERNOULLI (50)")],
        reference: `${select}#SQL-FROM`,
        setup: tables,
      },
      {
        form: "FROM … TABLESAMPLE … REPEATABLE ( seed )",
        probes: [view("SELECT a FROM st_t TABLESAMPLE BERNOULLI (50) REPEATABLE (7)")],
        reference: `${select}#SQL-FROM`,
        setup: tables,
      },
      {
        form: "FROM ( select ) [ AS ] alias",
        probes: [
          view("SELECT s.a FROM (SELECT a FROM st_t) AS s"),
          view("SELECT s.a FROM (SELECT a FROM st_t) s"),
        ],
        reference: `${queries}#QUERIES-SUBQUERIES`,
        setup: tables,
      },
      {
        form: "FROM ( select ) without alias",
        probes: [view("SELECT a FROM (SELECT a FROM st_t)")],
        reference: `${queries}#QUERIES-SUBQUERIES`,
        setup: tables,
      },
      {
        form: "FROM ( select ) alias ( column_alias [, ...] )",
        probes: [view("SELECT s.p FROM (SELECT a, b FROM st_t) AS s (p, q)")],
        reference: `${queries}#QUERIES-SUBQUERIES`,
        setup: tables,
      },
      {
        form: "FROM ( VALUES … ) alias ( column_alias [, ...] )",
        probes: [view("SELECT s.p FROM (VALUES (1, 'x'), (2, 'y')) AS s (p, q)")],
        reference: `${docs}queries-values.html`,
      },
      {
        form: "FROM LATERAL ( select )",
        probes: [
          view("SELECT s.c FROM st_t, LATERAL (SELECT c FROM st_u WHERE st_u.a = st_t.a) AS s"),
        ],
        reference: `${queries}#QUERIES-LATERAL`,
        setup: tables,
      },
      {
        form: "FROM with_query_name [ [ AS ] alias ]",
        probes: [
          view("WITH w AS (SELECT a FROM st_t) SELECT a FROM w"),
          view("WITH w AS (SELECT a FROM st_t) SELECT x.a FROM w AS x"),
          view("WITH w AS (SELECT a FROM st_t) SELECT x.p FROM w x (p)"),
        ],
        reference: `${select}#SQL-FROM`,
        setup: tables,
      },
      {
        form: "FROM function_name ( argument [, ...] )",
        probes: [
          view("SELECT * FROM generate_series(1, 3)"),
          view("SELECT * FROM pg_catalog.generate_series(1, 3)"),
        ],
        reference: `${queries}#QUERIES-TABLEFUNCTIONS`,
      },
      {
        form: "FROM function_name ( … ) [ AS ] alias [ ( column_alias [, ...] ) ]",
        probes: [
          view("SELECT g FROM generate_series(1, 3) AS g"),
          view("SELECT g FROM generate_series(1, 3) g"),
          view("SELECT g.n FROM generate_series(1, 3) AS g (n)"),
        ],
        reference: `${queries}#QUERIES-TABLEFUNCTIONS`,
      },
      {
        form: "FROM function_name ( … ) WITH ORDINALITY",
        probes: [
          view("SELECT * FROM generate_series(1, 3) WITH ORDINALITY"),
          view("SELECT g.n, g.o FROM generate_series(1, 3) WITH ORDINALITY AS g (n, o)"),
        ],
        reference: `${queries}#QUERIES-TABLEFUNCTIONS`,
      },
      {
        form: "FROM function_name ( … ) [ AS ] alias ( column_definition [, ...] )",
        probes: [
          view(`SELECT r.x FROM json_to_record('{"x": 1}') AS r (x integer, y text)`),
          view(`SELECT r.x FROM json_to_record('{"x": 1}') r (x integer)`),
        ],
        reference: `${queries}#QUERIES-TABLEFUNCTIONS`,
      },
      {
        form: "FROM function_name ( … ) AS ( column_definition [, ...] )",
        probes: [view(`SELECT x FROM json_to_record('{"x": 1}') AS (x integer)`)],
        reference: `${queries}#QUERIES-TABLEFUNCTIONS`,
      },
      {
        form: "FROM LATERAL function_name ( … )",
        probes: [view("SELECT g FROM st_t, LATERAL generate_series(1, st_t.a) AS g")],
        reference: `${queries}#QUERIES-LATERAL`,
        setup: tables,
      },
      {
        form: "FROM ROWS FROM ( function_name ( … ) [, ...] )",
        probes: [
          view("SELECT * FROM ROWS FROM (generate_series(1, 3))"),
          view(
            "SELECT * FROM ROWS FROM (generate_series(1, 3), generate_series(1, 2)) AS r (p, q)",
          ),
        ],
        reference: `${queries}#QUERIES-TABLEFUNCTIONS`,
      },
      {
        form: "FROM ROWS FROM ( function_name ( … ) AS ( column_definition [, ...] ) )",
        probes: [
          view(
            `SELECT * FROM ROWS FROM (json_to_record('{"x": 1}') AS (x integer), generate_series(1, 2))`,
          ),
        ],
        reference: `${queries}#QUERIES-TABLEFUNCTIONS`,
      },
      {
        form: "FROM ROWS FROM ( … ) WITH ORDINALITY",
        probes: [
          view("SELECT * FROM ROWS FROM (generate_series(1, 3)) WITH ORDINALITY"),
          view("SELECT r.o FROM ROWS FROM (generate_series(1, 3)) WITH ORDINALITY AS r (n, o)"),
        ],
        reference: `${queries}#QUERIES-TABLEFUNCTIONS`,
      },
      {
        form: "FROM LATERAL ROWS FROM ( … )",
        probes: [view("SELECT r FROM st_t, LATERAL ROWS FROM (generate_series(1, st_t.a)) AS r")],
        reference: `${queries}#QUERIES-LATERAL`,
        setup: tables,
      },
      {
        form: "FROM from_item, from_item (comma list)",
        probes: [
          view("SELECT st_t.a FROM st_t, st_u"),
          view("SELECT st_t.a FROM st_t, st_u, generate_series(1, 2) AS g"),
        ],
        reference: `${queries}#QUERIES-FROM`,
        setup: tables,
      },
    ],
    title: "Query: FROM items",
  },
  {
    items: [
      {
        form: "from_item [ INNER ] JOIN from_item ON join_condition",
        probes: [
          view("SELECT st_t.a FROM st_t JOIN st_u ON st_t.a = st_u.a"),
          view("SELECT st_t.a FROM st_t INNER JOIN st_u ON st_t.a = st_u.a"),
        ],
        reference: `${queries}#QUERIES-JOIN`,
        setup: tables,
      },
      {
        form: "from_item LEFT [ OUTER ] JOIN from_item",
        probes: [
          view("SELECT st_t.a FROM st_t LEFT JOIN st_u ON st_t.a = st_u.a"),
          view("SELECT st_t.a FROM st_t LEFT OUTER JOIN st_u ON st_t.a = st_u.a"),
        ],
        reference: `${queries}#QUERIES-JOIN`,
        setup: tables,
      },
      {
        form: "from_item RIGHT [ OUTER ] JOIN from_item",
        probes: [
          view("SELECT st_t.a FROM st_t RIGHT JOIN st_u ON st_t.a = st_u.a"),
          view("SELECT st_t.a FROM st_t RIGHT OUTER JOIN st_u ON st_t.a = st_u.a"),
        ],
        reference: `${queries}#QUERIES-JOIN`,
        setup: tables,
      },
      {
        form: "from_item FULL [ OUTER ] JOIN from_item",
        probes: [
          view("SELECT st_t.a FROM st_t FULL JOIN st_u ON st_t.a = st_u.a"),
          view("SELECT st_t.a FROM st_t FULL OUTER JOIN st_u ON st_t.a = st_u.a"),
        ],
        reference: `${queries}#QUERIES-JOIN`,
        setup: tables,
      },
      {
        form: "from_item CROSS JOIN from_item",
        probes: [view("SELECT st_t.a FROM st_t CROSS JOIN st_u")],
        reference: `${queries}#QUERIES-JOIN`,
        setup: tables,
      },
      {
        form: "from_item join_type from_item USING ( join_column [, ...] )",
        probes: [
          view("SELECT a FROM st_t JOIN st_u USING (a)"),
          view("SELECT a FROM st_t LEFT JOIN st_u USING (a)"),
          view("SELECT a FROM st_t JOIN (SELECT a, c AS b FROM st_u) AS s USING (a, b)"),
        ],
        reference: `${queries}#QUERIES-JOIN`,
        setup: tables,
      },
      {
        form: "from_item join_type from_item USING ( … ) AS join_using_alias",
        probes: [view("SELECT j.a FROM st_t JOIN st_u USING (a) AS j")],
        reference: `${queries}#QUERIES-JOIN`,
        setup: tables,
      },
      {
        form: "from_item NATURAL join_type from_item",
        probes: [
          view("SELECT a FROM st_t NATURAL JOIN st_u"),
          view("SELECT a FROM st_t NATURAL INNER JOIN st_u"),
          view("SELECT a FROM st_t NATURAL LEFT JOIN st_u"),
          view("SELECT a FROM st_t NATURAL LEFT OUTER JOIN st_u"),
          view("SELECT a FROM st_t NATURAL RIGHT JOIN st_u"),
          view("SELECT a FROM st_t NATURAL RIGHT OUTER JOIN st_u"),
          view("SELECT a FROM st_t NATURAL FULL JOIN st_u"),
          view("SELECT a FROM st_t NATURAL FULL OUTER JOIN st_u"),
        ],
        reference: `${queries}#QUERIES-JOIN`,
        setup: tables,
      },
      {
        form: "Chained joins",
        probes: [
          view(
            "SELECT st_t.a FROM st_t JOIN st_u ON st_t.a = st_u.a LEFT JOIN st_t AS z ON z.a = st_u.a",
          ),
          view("SELECT st_t.a FROM st_t CROSS JOIN st_u JOIN st_t AS z ON z.a = st_u.a"),
        ],
        reference: `${queries}#QUERIES-JOIN`,
        setup: tables,
      },
      {
        form: "( joined_table )",
        probes: [
          view("SELECT st_t.a FROM (st_t JOIN st_u ON st_t.a = st_u.a)"),
          view("SELECT z.a FROM st_t AS z JOIN (st_t JOIN st_u USING (a)) ON z.a = st_u.a"),
        ],
        reference: `${queries}#QUERIES-JOIN`,
        setup: tables,
      },
      {
        form: "( joined_table ) [ AS ] alias [ ( column_alias [, ...] ) ]",
        probes: [
          view("SELECT j.a FROM (st_t JOIN st_u USING (a)) AS j"),
          view("SELECT j.p FROM (st_t JOIN st_u USING (a)) j (p, q, r)"),
        ],
        reference: `${queries}#QUERIES-TABLE-ALIASES`,
        setup: tables,
      },
    ],
    title: "Query: joins",
  },
  {
    items: [
      {
        form: "WHERE condition",
        probes: [view("SELECT a FROM st_t WHERE a = 1")],
        reference: `${select}#SQL-WHERE`,
        setup: tables,
      },
      {
        form: "GROUP BY expression [, ...]",
        probes: [
          view("SELECT a FROM st_t GROUP BY a"),
          view("SELECT a, b FROM st_t GROUP BY a, b"),
          view("SELECT a + 1 FROM st_t GROUP BY a + 1"),
        ],
        reference: `${select}#SQL-GROUPBY`,
        setup: tables,
      },
      {
        form: "GROUP BY output column position or name",
        probes: [view("SELECT a FROM st_t GROUP BY 1"), view("SELECT a AS x FROM st_t GROUP BY x")],
        reference: `${select}#SQL-GROUPBY`,
        setup: tables,
      },
      {
        form: "GROUP BY ALL",
        probes: [view("SELECT a FROM st_t GROUP BY ALL a")],
        reference: `${select}#SQL-GROUPBY`,
        setup: tables,
      },
      {
        form: "GROUP BY DISTINCT",
        probes: [view("SELECT a, b FROM st_t GROUP BY DISTINCT ROLLUP (a, b), ROLLUP (a)")],
        reference: `${select}#SQL-GROUPBY`,
        setup: tables,
      },
      {
        form: "GROUP BY ( )",
        probes: [view("SELECT count(*) FROM st_t GROUP BY ()")],
        reference: `${queries}#QUERIES-GROUPING-SETS`,
        setup: tables,
      },
      {
        form: "GROUP BY ( expression [, ...] )",
        probes: [view("SELECT a, b FROM st_t GROUP BY (a, b)")],
        reference: `${queries}#QUERIES-GROUPING-SETS`,
        setup: tables,
      },
      {
        form: "GROUP BY GROUPING SETS ( grouping_element [, ...] )",
        probes: [
          view("SELECT a, b FROM st_t GROUP BY GROUPING SETS (a, b)"),
          view("SELECT a, b FROM st_t GROUP BY GROUPING SETS ((a), (a, b), ())"),
        ],
        reference: `${queries}#QUERIES-GROUPING-SETS`,
        setup: tables,
      },
      {
        form: "GROUP BY ROLLUP ( … )",
        probes: [
          view("SELECT a, b FROM st_t GROUP BY ROLLUP (a, b)"),
          view("SELECT a, b FROM st_t GROUP BY ROLLUP (a, (a, b))"),
        ],
        reference: `${queries}#QUERIES-GROUPING-SETS`,
        setup: tables,
      },
      {
        form: "GROUP BY CUBE ( … )",
        probes: [
          view("SELECT a, b FROM st_t GROUP BY CUBE (a, b)"),
          view("SELECT a, b FROM st_t GROUP BY CUBE ((a, b))"),
        ],
        reference: `${queries}#QUERIES-GROUPING-SETS`,
        setup: tables,
      },
      {
        form: "GROUP BY nested grouping elements",
        probes: [
          view("SELECT a, b FROM st_t GROUP BY a, CUBE (b), GROUPING SETS ((a), ())"),
          view(
            "SELECT a, b FROM st_t GROUP BY GROUPING SETS (a, ROLLUP (b), CUBE (a, b), GROUPING SETS (b))",
          ),
        ],
        reference: `${queries}#QUERIES-GROUPING-SETS`,
        setup: tables,
      },
      {
        form: "HAVING condition",
        probes: [
          view("SELECT a FROM st_t GROUP BY a HAVING count(*) > 1"),
          view("SELECT count(*) FROM st_t HAVING count(*) > 0"),
        ],
        reference: `${select}#SQL-HAVING`,
        setup: tables,
      },
      {
        form: "WINDOW window_name AS ( window_definition ) [, ...]",
        probes: [
          view("SELECT a FROM st_t WINDOW w AS (PARTITION BY b ORDER BY a)"),
          view("SELECT a FROM st_t WINDOW w1 AS (PARTITION BY b), w2 AS (w1 ORDER BY a)"),
        ],
        reference: `${select}#SQL-WINDOW`,
        rejects: [
          view("SELECT a FROM st_t WINDOW w AS (v)"),
          view("SELECT a FROM st_t WINDOW w AS (), w AS ()"),
          view("SELECT a FROM st_t WINDOW w AS (), v AS (w PARTITION BY a)"),
          view("SELECT a FROM st_t WINDOW w AS (ORDER BY a), v AS (w ORDER BY a)"),
          view("SELECT a FROM st_t WINDOW w AS (ROWS CURRENT ROW), v AS (w)"),
          view("SELECT a FROM st_t WINDOW w AS (ROWS 1 FOLLOWING)"),
          view("SELECT a FROM st_t WINDOW w AS (RANGE 1 PRECEDING)"),
          view("SELECT a FROM st_t WINDOW w AS (GROUPS CURRENT ROW)"),
        ],
        setup: tables,
      },
    ],
    title: "Query: WHERE, GROUP BY, HAVING, WINDOW",
  },
  {
    items: [
      {
        form: "select UNION [ ALL | DISTINCT ] select",
        probes: [
          view("SELECT a FROM st_t UNION SELECT a FROM st_u"),
          view("SELECT a FROM st_t UNION ALL SELECT a FROM st_u"),
          view("SELECT a FROM st_t UNION DISTINCT SELECT a FROM st_u"),
        ],
        reference: `${select}#SQL-UNION`,
        setup: tables,
      },
      {
        form: "select INTERSECT [ ALL | DISTINCT ] select",
        probes: [
          view("SELECT a FROM st_t INTERSECT SELECT a FROM st_u"),
          view("SELECT a FROM st_t INTERSECT ALL SELECT a FROM st_u"),
          view("SELECT a FROM st_t INTERSECT DISTINCT SELECT a FROM st_u"),
        ],
        reference: `${select}#SQL-INTERSECT`,
        setup: tables,
      },
      {
        form: "select EXCEPT [ ALL | DISTINCT ] select",
        probes: [
          view("SELECT a FROM st_t EXCEPT SELECT a FROM st_u"),
          view("SELECT a FROM st_t EXCEPT ALL SELECT a FROM st_u"),
          view("SELECT a FROM st_t EXCEPT DISTINCT SELECT a FROM st_u"),
        ],
        reference: `${select}#SQL-EXCEPT`,
        setup: tables,
      },
      {
        form: "Chained set operations",
        probes: [
          view(
            "SELECT a FROM st_t UNION SELECT a FROM st_u INTERSECT SELECT a FROM st_t EXCEPT SELECT 1",
          ),
        ],
        reference: `${docs}queries-union.html`,
        setup: tables,
      },
      {
        form: "Set operation with parenthesized operands",
        probes: [
          view("(SELECT a FROM st_t) UNION (SELECT a FROM st_u)"),
          view("SELECT a FROM st_t UNION (SELECT a FROM st_u ORDER BY a LIMIT 1)"),
          view("(SELECT a FROM st_t UNION SELECT a FROM st_u) EXCEPT SELECT 1"),
        ],
        reference: `${docs}queries-union.html`,
        setup: tables,
      },
      {
        form: "Set operation with VALUES and TABLE operands",
        probes: [view("SELECT a FROM st_t UNION VALUES (1)"), view("TABLE st_t UNION TABLE st_t")],
        reference: `${docs}queries-union.html`,
        setup: tables,
      },
      {
        form: "Set operation followed by ORDER BY / LIMIT",
        probes: [view("SELECT a FROM st_t UNION SELECT a FROM st_u ORDER BY a LIMIT 1")],
        reference: `${select}#SQL-UNION`,
        setup: tables,
      },
    ],
    title: "Query: set operations",
  },
  {
    items: [
      {
        form: "ORDER BY expression",
        probes: [
          view("SELECT a FROM st_t ORDER BY a"),
          view("SELECT a, b FROM st_t ORDER BY a, b"),
          view("SELECT a FROM st_t ORDER BY a + 1"),
        ],
        reference: `${select}#SQL-ORDERBY`,
        setup: tables,
      },
      {
        form: "ORDER BY output column position or name",
        probes: [view("SELECT a FROM st_t ORDER BY 1"), view("SELECT a AS x FROM st_t ORDER BY x")],
        reference: `${select}#SQL-ORDERBY`,
        setup: tables,
      },
      {
        form: "ORDER BY … ASC | DESC",
        probes: [
          view("SELECT a FROM st_t ORDER BY a ASC"),
          view("SELECT a FROM st_t ORDER BY a DESC"),
        ],
        reference: `${select}#SQL-ORDERBY`,
        setup: tables,
      },
      {
        form: "ORDER BY … USING operator",
        probes: [
          view("SELECT a FROM st_t ORDER BY a USING <"),
          view("SELECT a FROM st_t ORDER BY a USING >"),
          view("SELECT a FROM st_t ORDER BY a USING OPERATOR(pg_catalog.<)"),
        ],
        reference: `${select}#SQL-ORDERBY`,
        setup: tables,
      },
      {
        form: "ORDER BY … NULLS { FIRST | LAST }",
        probes: [
          view("SELECT a FROM st_t ORDER BY a NULLS FIRST"),
          view("SELECT a FROM st_t ORDER BY a NULLS LAST"),
          view("SELECT a FROM st_t ORDER BY a DESC NULLS LAST"),
          view("SELECT a FROM st_t ORDER BY a USING < NULLS FIRST"),
        ],
        reference: `${select}#SQL-ORDERBY`,
        setup: tables,
      },
      {
        form: "LIMIT count",
        probes: [view("SELECT a FROM st_t LIMIT 2"), view("SELECT a FROM st_t LIMIT (1 + 1)")],
        reference: `${select}#SQL-LIMIT`,
        rejects: [
          view("SELECT a FROM st_t LIMIT 1 ORDER BY a"),
          view("SELECT a FROM st_t LIMIT 1 LIMIT 2"),
          view("SELECT a FROM st_t LIMIT 1 FETCH FIRST 1 ROW ONLY"),
          view("SELECT a FROM st_t OFFSET 1 OFFSET 2"),
        ],
        setup: tables,
      },
      {
        form: "LIMIT ALL",
        probes: [view("SELECT a FROM st_t LIMIT ALL")],
        reference: `${select}#SQL-LIMIT`,
        setup: tables,
      },
      {
        form: "OFFSET start [ ROW | ROWS ]",
        probes: [
          view("SELECT a FROM st_t OFFSET 1"),
          view("SELECT a FROM st_t OFFSET 1 ROW"),
          view("SELECT a FROM st_t OFFSET 1 ROWS"),
        ],
        reference: `${select}#SQL-LIMIT`,
        setup: tables,
      },
      {
        form: "LIMIT … OFFSET … (either order)",
        probes: [
          view("SELECT a FROM st_t LIMIT 2 OFFSET 1"),
          view("SELECT a FROM st_t OFFSET 1 LIMIT 2"),
        ],
        reference: `${select}#SQL-LIMIT`,
        setup: tables,
      },
      {
        form: "FETCH { FIRST | NEXT } [ count ] { ROW | ROWS } ONLY",
        probes: [
          view("SELECT a FROM st_t FETCH FIRST 2 ROWS ONLY"),
          view("SELECT a FROM st_t FETCH NEXT 2 ROWS ONLY"),
          view("SELECT a FROM st_t FETCH FIRST 1 ROW ONLY"),
          view("SELECT a FROM st_t FETCH FIRST ROW ONLY"),
          view("SELECT a FROM st_t FETCH NEXT ROWS ONLY"),
          view("SELECT a FROM st_t OFFSET 1 ROWS FETCH FIRST 1 ROW ONLY"),
          view("SELECT a FROM st_t FETCH FIRST (1 + 1) ROWS ONLY"),
        ],
        reference: `${select}#SQL-LIMIT`,
        rejects: [
          view("SELECT a FROM st_t FETCH FIRST 1 ROW ONLY FETCH FIRST 1 ROW ONLY"),
          view("SELECT a FROM st_t FETCH FIRST 1 ROW ONLY ORDER BY a"),
        ],
        setup: tables,
      },
      {
        form: "FETCH … WITH TIES",
        probes: [
          view("SELECT a FROM st_t ORDER BY a FETCH FIRST 1 ROWS WITH TIES"),
          view("SELECT a FROM st_t ORDER BY a FETCH NEXT ROW WITH TIES"),
        ],
        reference: `${select}#SQL-LIMIT`,
        rejects: [
          view("SELECT a FROM st_t FETCH FIRST 1 ROWS WITH TIES"),
          view("SELECT a FROM st_t ORDER BY a FETCH FIRST 1 ROWS ONLY WITH TIES"),
        ],
        setup: tables,
      },
    ],
    title: "Query: ORDER BY, LIMIT, OFFSET, FETCH",
  },
  {
    items: [
      {
        form: "FOR UPDATE",
        probes: ["SELECT a FROM st_t FOR UPDATE;"],
        reference: `${select}#SQL-FOR-UPDATE-SHARE`,
        setup: tables,
      },
      {
        form: "FOR NO KEY UPDATE",
        probes: ["SELECT a FROM st_t FOR NO KEY UPDATE;"],
        reference: `${select}#SQL-FOR-UPDATE-SHARE`,
        setup: tables,
      },
      {
        form: "FOR SHARE",
        probes: ["SELECT a FROM st_t FOR SHARE;"],
        reference: `${select}#SQL-FOR-UPDATE-SHARE`,
        setup: tables,
      },
      {
        form: "FOR KEY SHARE",
        probes: ["SELECT a FROM st_t FOR KEY SHARE;"],
        reference: `${select}#SQL-FOR-UPDATE-SHARE`,
        setup: tables,
      },
      {
        form: "FOR lock_strength OF from_reference [, ...]",
        probes: [
          "SELECT st_t.a FROM st_t, st_u FOR UPDATE OF st_t;",
          "SELECT x.a FROM st_t AS x, st_u FOR SHARE OF x, st_u;",
        ],
        reference: `${select}#SQL-FOR-UPDATE-SHARE`,
        setup: tables,
      },
      {
        form: "FOR lock_strength … NOWAIT",
        probes: [
          "SELECT a FROM st_t FOR UPDATE NOWAIT;",
          "SELECT st_t.a FROM st_t, st_u FOR SHARE OF st_t NOWAIT;",
        ],
        reference: `${select}#SQL-FOR-UPDATE-SHARE`,
        setup: tables,
      },
      {
        form: "FOR lock_strength … SKIP LOCKED",
        probes: [
          "SELECT a FROM st_t FOR UPDATE SKIP LOCKED;",
          "SELECT a FROM st_t FOR KEY SHARE SKIP LOCKED;",
        ],
        reference: `${select}#SQL-FOR-UPDATE-SHARE`,
        rejects: [
          "SELECT a FROM st_t FOR UPDATE NOWAIT SKIP LOCKED;",
          "SELECT a FROM st_t FOR UPDATE SKIP LOCKED NOWAIT;",
        ],
        setup: tables,
      },
      {
        form: "Several locking clauses",
        probes: ["SELECT st_t.a FROM st_t, st_u FOR UPDATE OF st_t FOR SHARE OF st_u NOWAIT;"],
        reference: `${select}#SQL-FOR-UPDATE-SHARE`,
        setup: tables,
      },
      {
        form: "Locking clause after LIMIT / OFFSET",
        probes: [
          "SELECT a FROM st_t ORDER BY a LIMIT 1 FOR UPDATE;",
          "SELECT a FROM st_t FOR UPDATE LIMIT 1;",
        ],
        reference: `${select}#SQL-FOR-UPDATE-SHARE`,
        setup: tables,
      },
    ],
    title: "Query: locking clause",
  },
  {
    items: [
      {
        form: "WITH with_query [, ...]",
        probes: [
          view("WITH w AS (SELECT a FROM st_t) SELECT a FROM w WHERE a > 0"),
          view("WITH w AS (SELECT a FROM st_t), x AS (SELECT a FROM w) SELECT a FROM x"),
        ],
        reference: `${withQueries}#QUERIES-WITH-SELECT`,
        setup: tables,
      },
      {
        form: "with_query_name ( column_name [, ...] )",
        probes: [view("WITH w (p, q) AS (SELECT a, b FROM st_t) SELECT p FROM w")],
        reference: `${select}#SQL-WITH`,
        setup: tables,
      },
      {
        form: "with_query AS ( values )",
        probes: [view("WITH w (p) AS (VALUES (1), (2)) SELECT p FROM w")],
        reference: `${select}#SQL-WITH`,
      },
      {
        form: "with_query AS MATERIALIZED",
        probes: [view("WITH w AS MATERIALIZED (SELECT a FROM st_t) SELECT a FROM w")],
        reference: `${withQueries}#QUERIES-WITH-CTE-MATERIALIZATION`,
        setup: tables,
      },
      {
        form: "with_query AS NOT MATERIALIZED",
        probes: [view("WITH w AS NOT MATERIALIZED (SELECT a FROM st_t) SELECT a FROM w")],
        reference: `${withQueries}#QUERIES-WITH-CTE-MATERIALIZATION`,
        setup: tables,
      },
      {
        form: "WITH RECURSIVE",
        probes: [
          view(
            "WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 3) SELECT n FROM r",
          ),
          view(
            "WITH RECURSIVE r (n) AS (VALUES (1) UNION SELECT n + 1 FROM r WHERE n < 3) SELECT n FROM r",
          ),
        ],
        reference: `${withQueries}#QUERIES-WITH-RECURSIVE`,
      },
      {
        form: "WITH RECURSIVE … SEARCH DEPTH FIRST BY … SET …",
        probes: [
          view(
            "WITH RECURSIVE r (id) AS (SELECT id FROM st_tree WHERE parent IS NULL UNION ALL SELECT t.id FROM st_tree AS t JOIN r ON t.parent = r.id) SEARCH DEPTH FIRST BY id SET ord SELECT id FROM r ORDER BY ord",
          ),
        ],
        reference: `${withQueries}#QUERIES-WITH-SEARCH`,
        setup: tree,
      },
      {
        form: "WITH RECURSIVE … SEARCH BREADTH FIRST BY … SET …",
        probes: [
          view(
            "WITH RECURSIVE r (id, parent) AS (SELECT id, parent FROM st_tree WHERE parent IS NULL UNION ALL SELECT t.id, t.parent FROM st_tree AS t JOIN r ON t.parent = r.id) SEARCH BREADTH FIRST BY id, parent SET ord SELECT id FROM r ORDER BY ord",
          ),
        ],
        reference: `${withQueries}#QUERIES-WITH-SEARCH`,
        setup: tree,
      },
      {
        form: "WITH RECURSIVE … CYCLE … SET … USING …",
        probes: [
          view(
            "WITH RECURSIVE r (id) AS (SELECT id FROM st_tree UNION ALL SELECT t.id FROM st_tree AS t JOIN r ON t.parent = r.id) CYCLE id SET seen USING path SELECT id FROM r",
          ),
          view(
            "WITH RECURSIVE r (id, parent) AS (SELECT id, parent FROM st_tree UNION ALL SELECT t.id, t.parent FROM st_tree AS t JOIN r ON t.parent = r.id) CYCLE id, parent SET seen USING path SELECT id FROM r",
          ),
        ],
        reference: `${withQueries}#QUERIES-WITH-CYCLE`,
        setup: tree,
      },
      {
        form: "WITH RECURSIVE … CYCLE … SET … TO … DEFAULT … USING …",
        probes: [
          view(
            "WITH RECURSIVE r (id) AS (SELECT id FROM st_tree UNION ALL SELECT t.id FROM st_tree AS t JOIN r ON t.parent = r.id) CYCLE id SET seen TO 'Y' DEFAULT 'N' USING path SELECT id FROM r",
          ),
        ],
        reference: `${withQueries}#QUERIES-WITH-CYCLE`,
        setup: tree,
      },
      {
        form: "WITH RECURSIVE … SEARCH … CYCLE …",
        probes: [
          view(
            "WITH RECURSIVE r (id) AS (SELECT id FROM st_tree UNION ALL SELECT t.id FROM st_tree AS t JOIN r ON t.parent = r.id) SEARCH DEPTH FIRST BY id SET ord CYCLE id SET seen USING path SELECT id FROM r",
          ),
        ],
        reference: `${withQueries}#QUERIES-WITH-CYCLE`,
        setup: tree,
      },
      {
        form: "WITH in a subquery",
        probes: [view("SELECT s.a FROM (WITH w AS (SELECT a FROM st_t) SELECT a FROM w) AS s")],
        reference: `${withQueries}#QUERIES-WITH-SELECT`,
        setup: tables,
      },
      {
        form: "WITH … AS ( INSERT … )",
        probes: [
          "WITH w AS (INSERT INTO st_t VALUES (1, 'x') RETURNING a) SELECT a FROM w;",
          "WITH w AS (INSERT INTO st_t VALUES (1, 'x')) SELECT 1 AS st_done;",
        ],
        reference: `${withQueries}#QUERIES-WITH-MODIFYING`,
        setup: tables,
      },
      {
        form: "WITH … AS ( UPDATE … )",
        probes: ["WITH w AS (UPDATE st_t SET b = 'z' RETURNING a) SELECT a FROM w;"],
        reference: `${withQueries}#QUERIES-WITH-MODIFYING`,
        setup: tables,
      },
      {
        form: "WITH … AS ( DELETE … )",
        probes: ["WITH w AS (DELETE FROM st_t RETURNING a) SELECT a FROM w;"],
        reference: `${withQueries}#QUERIES-WITH-MODIFYING`,
        rejects: [
          "WITH w AS (DELETE FROM st_t) SELECT a FROM w;",
          "SELECT (WITH w AS (DELETE FROM st_t RETURNING a) SELECT a FROM w);",
          "WITH RECURSIVE w AS (DELETE FROM st_t WHERE a IN (SELECT a FROM w) RETURNING a) SELECT a FROM w;",
          "CREATE VIEW st_v AS WITH w AS (DELETE FROM st_t RETURNING a) SELECT a FROM w;",
          "CREATE MATERIALIZED VIEW st_v AS WITH w AS (DELETE FROM st_t RETURNING a) SELECT a FROM w;",
        ],
        setup: tables,
      },
      {
        form: "WITH … AS ( MERGE … )",
        probes: [
          "WITH w AS (MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN DELETE RETURNING st_t.a) SELECT a FROM w;",
        ],
        reference: `${withQueries}#QUERIES-WITH-MODIFYING`,
        setup: tables,
      },
      {
        form: "WITH RECURSIVE with a data-modifying statement",
        probes: [
          "WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 3) INSERT INTO st_t (a) SELECT n FROM r;",
        ],
        reference: `${withQueries}#QUERIES-WITH-MODIFYING`,
        setup: tables,
      },
    ],
    title: "Query: WITH",
  },
  {
    items: [
      {
        form: "VALUES ( expression [, ...] ) [, ...] as a query",
        probes: [view("VALUES (1, 'x')"), view("VALUES (1, 'x'), (2, 'y')")],
        reference: `${docs}sql-values.html`,
        rejects: [view("VALUES ()"), view("VALUES (1), ()")],
      },
      {
        form: "VALUES … ORDER BY",
        probes: [
          view("VALUES (1), (2) ORDER BY 1"),
          view("VALUES (1), (2) ORDER BY column1 DESC"),
          view("VALUES (1), (2) ORDER BY 1 USING >"),
        ],
        reference: `${docs}sql-values.html`,
      },
      {
        form: "VALUES … LIMIT / OFFSET",
        probes: [
          view("VALUES (1), (2) LIMIT 1"),
          view("VALUES (1), (2) LIMIT ALL"),
          view("VALUES (1), (2) OFFSET 1"),
          view("VALUES (1), (2) OFFSET 1 ROWS"),
        ],
        reference: `${docs}sql-values.html`,
      },
      {
        form: "VALUES … FETCH { FIRST | NEXT } … ONLY",
        probes: [
          view("VALUES (1), (2) FETCH FIRST 1 ROW ONLY"),
          view("VALUES (1), (2) FETCH NEXT 1 ROWS ONLY"),
        ],
        reference: `${docs}sql-values.html`,
      },
      {
        form: "TABLE [ ONLY ] table_name [ * ] as a query",
        probes: [view("TABLE st_t"), view("TABLE ONLY st_t"), view("TABLE st_t *")],
        reference: `${select}#SQL-TABLE`,
        rejects: [view("TABLE st_t WHERE a > 1")],
        setup: tables,
      },
      {
        form: "SELECT … INTO [ TABLE ] new_table",
        probes: ["SELECT a INTO st_new FROM st_t;", "SELECT a INTO TABLE st_new FROM st_t;"],
        reference: `${docs}sql-selectinto.html`,
        setup: tables,
      },
      {
        form: "SELECT … INTO { TEMPORARY | TEMP } [ TABLE ] new_table",
        probes: [
          "SELECT a INTO TEMPORARY st_new FROM st_t;",
          "SELECT a INTO TEMP st_new FROM st_t;",
          "SELECT a INTO TEMPORARY TABLE st_new FROM st_t;",
        ],
        reference: `${docs}sql-selectinto.html`,
        setup: tables,
      },
      {
        form: "SELECT … INTO UNLOGGED [ TABLE ] new_table",
        probes: [
          "SELECT a INTO UNLOGGED st_new FROM st_t;",
          "SELECT a INTO UNLOGGED TABLE st_new FROM st_t;",
        ],
        reference: `${docs}sql-selectinto.html`,
        setup: tables,
      },
      {
        form: "SELECT … INTO with other clauses",
        probes: [
          "SELECT DISTINCT a INTO st_new FROM st_t WHERE a > 0 ORDER BY a LIMIT 1;",
          "WITH w AS (SELECT a FROM st_t) SELECT a INTO st_new FROM w;",
          "SELECT * INTO st_new FROM st_t;",
        ],
        reference: `${docs}sql-selectinto.html`,
        rejects: [
          "SELECT * FROM (SELECT a INTO st_new FROM st_t) s;",
          "WITH w AS (SELECT a INTO st_new FROM st_t) SELECT a FROM w;",
        ],
        setup: tables,
      },
    ],
    title: "Query: VALUES, TABLE and SELECT INTO",
  },
  {
    items: [
      {
        form: "INSERT INTO table_name VALUES ( … )",
        probes: ["INSERT INTO st_i VALUES (1, 'x');", "INSERT INTO public.st_i VALUES (1);"],
        reference: insert,
        setup: insertSetup,
      },
      {
        form: "INSERT … VALUES ( … ), ( … )",
        probes: ["INSERT INTO st_i VALUES (1, 'x'), (2, 'y');"],
        reference: insert,
        setup: insertSetup,
      },
      {
        form: "INSERT INTO table_name ( column_name [, ...] )",
        probes: ["INSERT INTO st_i (a) VALUES (1);", "INSERT INTO st_i (b, a) VALUES ('x', 1);"],
        reference: insert,
        setup: insertSetup,
      },
      {
        form: "INSERT INTO table_name AS alias",
        probes: ["INSERT INTO st_i AS x (a) VALUES (1);", "INSERT INTO st_i AS x VALUES (1);"],
        reference: insert,
        setup: insertSetup,
      },
      {
        form: "INSERT column with subfield or subscript",
        probes: [
          "INSERT INTO st_c (arr[1]) VALUES (5);",
          "INSERT INTO st_c (p.x, p.y) VALUES (1, 2);",
        ],
        reference: insert,
        setup: composite,
      },
      {
        form: "INSERT … VALUES ( DEFAULT )",
        probes: [
          "INSERT INTO st_i VALUES (1, DEFAULT);",
          "INSERT INTO st_i (a, b) VALUES (DEFAULT, DEFAULT);",
        ],
        reference: insert,
        setup: insertSetup,
      },
      {
        form: "INSERT … DEFAULT VALUES",
        probes: ["INSERT INTO st_i DEFAULT VALUES;"],
        reference: insert,
        rejects: [
          "INSERT INTO st_i OVERRIDING SYSTEM VALUE DEFAULT VALUES;",
          "INSERT INTO st_i DEFAULT VALUES OVERRIDING USER VALUE;",
        ],
        setup: insertSetup,
      },
      {
        form: "INSERT … query",
        probes: [
          "INSERT INTO st_i (a, b) SELECT a, b FROM st_t;",
          "INSERT INTO st_i (a, b) TABLE st_u;",
          "INSERT INTO st_i (a) (SELECT a FROM st_t);",
          "INSERT INTO st_i (a) SELECT a FROM st_t UNION SELECT a FROM st_u;",
          "INSERT INTO st_i (a) WITH w AS (SELECT a FROM st_t) SELECT a FROM w;",
        ],
        reference: insert,
        setup: insertSetup,
      },
      {
        form: "INSERT … OVERRIDING SYSTEM VALUE",
        probes: ["INSERT INTO st_i (a, i) OVERRIDING SYSTEM VALUE VALUES (1, 10);"],
        reference: insert,
        setup: insertSetup,
      },
      {
        form: "INSERT … OVERRIDING USER VALUE",
        probes: [
          "INSERT INTO st_i (a, i) OVERRIDING USER VALUE VALUES (1, 10);",
          "INSERT INTO st_i (a, i) OVERRIDING USER VALUE SELECT a, a FROM st_t;",
        ],
        reference: insert,
        setup: insertSetup,
      },
      {
        form: "WITH … INSERT",
        probes: [
          "WITH w AS (SELECT a FROM st_t) INSERT INTO st_i (a) SELECT a FROM w;",
          "WITH RECURSIVE w (n) AS (SELECT 1) INSERT INTO st_i (a) SELECT n FROM w;",
        ],
        reference: insert,
        setup: insertSetup,
      },
      {
        form: "ON CONFLICT DO NOTHING (no conflict target)",
        probes: ["INSERT INTO st_i (a) VALUES (1) ON CONFLICT DO NOTHING;"],
        reference: `${insert}#SQL-ON-CONFLICT`,
        setup: insertSetup,
      },
      {
        form: "ON CONFLICT ( index_column_name [, ...] )",
        probes: ["INSERT INTO st_i (a) VALUES (1) ON CONFLICT (a) DO NOTHING;"],
        reference: `${insert}#SQL-ON-CONFLICT`,
        setup: insertSetup,
      },
      {
        form: "ON CONFLICT ( ( index_expression ) )",
        probes: ["INSERT INTO st_i (a, b) VALUES (1, 'x') ON CONFLICT ((lower(b))) DO NOTHING;"],
        reference: `${insert}#SQL-ON-CONFLICT`,
        setup: insertSetup,
      },
      {
        form: "ON CONFLICT ( … COLLATE collation )",
        probes: [
          "INSERT INTO st_i (a, b) VALUES (1, 'x') ON CONFLICT (b COLLATE \"C\") DO NOTHING;",
        ],
        reference: `${insert}#SQL-ON-CONFLICT`,
        setup: insertSetup,
      },
      {
        form: "ON CONFLICT ( … opclass )",
        probes: [
          "INSERT INTO st_i (a, b) VALUES (1, 'x') ON CONFLICT (b text_pattern_ops) DO NOTHING;",
          "INSERT INTO st_i (a, b) VALUES (1, 'x') ON CONFLICT (b COLLATE \"C\" text_pattern_ops) DO NOTHING;",
        ],
        reference: `${insert}#SQL-ON-CONFLICT`,
        setup: insertSetup,
      },
      {
        form: "ON CONFLICT ( … ) WHERE index_predicate",
        probes: ["INSERT INTO st_i (a) VALUES (1) ON CONFLICT (a) WHERE a > 0 DO NOTHING;"],
        reference: `${insert}#SQL-ON-CONFLICT`,
        setup: insertSetup,
      },
      {
        form: "ON CONFLICT ON CONSTRAINT constraint_name",
        probes: ["INSERT INTO st_i (a) VALUES (1) ON CONFLICT ON CONSTRAINT st_i_a DO NOTHING;"],
        reference: `${insert}#SQL-ON-CONFLICT`,
        setup: insertSetup,
      },
      {
        form: "ON CONFLICT … DO UPDATE SET column_name = expression",
        probes: [
          "INSERT INTO st_i (a, b) VALUES (1, 'x') ON CONFLICT (a) DO UPDATE SET b = EXCLUDED.b;",
          "INSERT INTO st_i (a, b) VALUES (1, 'x') ON CONFLICT (a) DO UPDATE SET b = st_i.b || EXCLUDED.b, a = 2;",
        ],
        reference: `${insert}#SQL-ON-CONFLICT`,
        setup: insertSetup,
      },
      {
        form: "ON CONFLICT … DO UPDATE SET column_name = DEFAULT",
        probes: ["INSERT INTO st_i (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET b = DEFAULT;"],
        reference: `${insert}#SQL-ON-CONFLICT`,
        setup: insertSetup,
      },
      {
        form: "ON CONFLICT … DO UPDATE SET ( column_name [, ...] ) = [ ROW ] ( … )",
        probes: [
          "INSERT INTO st_i (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET (a, b) = (2, 'y');",
          "INSERT INTO st_i (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET (a, b) = ROW (2, DEFAULT);",
          "INSERT INTO st_i (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET (b) = ROW ('y');",
        ],
        reference: `${insert}#SQL-ON-CONFLICT`,
        setup: insertSetup,
      },
      {
        form: "ON CONFLICT … DO UPDATE SET ( column_name [, ...] ) = ( sub-SELECT )",
        probes: [
          "INSERT INTO st_i (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET (a, b) = (SELECT a, b FROM st_t LIMIT 1);",
        ],
        reference: `${insert}#SQL-ON-CONFLICT`,
        setup: insertSetup,
      },
      {
        form: "ON CONFLICT … DO UPDATE … WHERE condition",
        probes: [
          "INSERT INTO st_i (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET b = 'z' WHERE st_i.b <> 'z';",
        ],
        reference: `${insert}#SQL-ON-CONFLICT`,
        setup: insertSetup,
      },
      {
        form: "INSERT … RETURNING *",
        probes: ["INSERT INTO st_i (a) VALUES (1) RETURNING *;"],
        reference: insert,
        setup: insertSetup,
      },
      {
        form: "INSERT … RETURNING output_expression [ [ AS ] output_name ]",
        probes: [
          "INSERT INTO st_i (a) VALUES (1) RETURNING a;",
          "INSERT INTO st_i (a) VALUES (1) RETURNING a AS x, i + 1 y;",
          "INSERT INTO st_i (a) VALUES (1) RETURNING st_i.a, st_i.*;",
        ],
        reference: insert,
        setup: insertSetup,
      },
      {
        form: "INSERT … RETURNING old / new references",
        probes: [
          "INSERT INTO st_i (a) VALUES (1) RETURNING old.b, new.b;",
          "INSERT INTO st_i (a) VALUES (1) RETURNING new.*;",
        ],
        reference: insert,
        setup: insertSetup,
      },
      {
        form: "INSERT … RETURNING WITH ( { OLD | NEW } AS output_alias [, ...] )",
        probes: [
          "INSERT INTO st_i (a) VALUES (1) RETURNING WITH (OLD AS o, NEW AS n) o.b, n.b;",
          "INSERT INTO st_i (a) VALUES (1) RETURNING WITH (NEW AS n) n.a;",
          "INSERT INTO st_i (a) VALUES (1) RETURNING WITH (OLD AS o) o.a, a;",
        ],
        reference: insert,
        setup: insertSetup,
      },
    ],
    title: "INSERT",
  },
  {
    items: [
      {
        form: "UPDATE table_name SET column_name = expression",
        probes: [
          "UPDATE st_t SET b = 'z';",
          "UPDATE st_t SET a = a + 1, b = 'z';",
          "UPDATE public.st_t SET a = 1;",
        ],
        reference: update,
        setup: rows,
      },
      {
        form: "UPDATE … SET column_name = DEFAULT",
        probes: ["UPDATE st_t SET b = DEFAULT;"],
        reference: update,
        setup: rows,
      },
      {
        form: "UPDATE … SET ( column_name [, ...] ) = [ ROW ] ( … )",
        probes: [
          "UPDATE st_t SET (a, b) = (1, 'z');",
          "UPDATE st_t SET (a, b) = ROW (1, DEFAULT);",
          "UPDATE st_t SET (b) = ROW ('z');",
        ],
        reference: update,
        setup: rows,
      },
      {
        form: "UPDATE … SET ( column_name [, ...] ) = ( sub-SELECT )",
        probes: ["UPDATE st_t SET (a, b) = (SELECT a, c FROM st_u WHERE st_u.a = st_t.a);"],
        reference: update,
        setup: rows,
      },
      {
        form: "UPDATE … SET column with subfield or subscript",
        probes: ["UPDATE st_c SET arr[1] = 5;", "UPDATE st_c SET p.x = 3;"],
        reference: update,
        setup: composite,
      },
      {
        form: "UPDATE ONLY table_name",
        probes: ["UPDATE ONLY st_t SET b = 'z';"],
        reference: update,
        setup: inherited,
      },
      {
        form: "UPDATE table_name *",
        probes: ["UPDATE st_t * SET b = 'z';"],
        reference: update,
        setup: inherited,
      },
      {
        form: "UPDATE table_name [ AS ] alias",
        probes: [
          "UPDATE st_t AS x SET b = 'z' WHERE x.a = 1;",
          "UPDATE st_t x SET b = 'z' WHERE x.a = 1;",
        ],
        reference: update,
        setup: rows,
      },
      {
        form: "UPDATE … FROM from_item [, ...]",
        probes: [
          "UPDATE st_t SET b = st_u.c FROM st_u WHERE st_t.a = st_u.a;",
          "UPDATE st_t SET b = s.c FROM st_u AS s, st_u AS z WHERE st_t.a = s.a AND s.a = z.a;",
          "UPDATE st_t SET b = s.c FROM st_u AS s JOIN st_u AS z USING (a) WHERE st_t.a = s.a;",
        ],
        reference: update,
        setup: rows,
      },
      {
        form: "UPDATE … WHERE condition",
        probes: ["UPDATE st_t SET b = 'z' WHERE a = 1;"],
        reference: update,
        setup: rows,
      },
      {
        form: "UPDATE … WHERE CURRENT OF cursor_name",
        oneDocument: true,
        probes: ["UPDATE st_t SET b = 'z' WHERE CURRENT OF st_cur;"],
        reference: update,
        setup: currentOf,
      },
      {
        form: "UPDATE … RETURNING",
        probes: [
          "UPDATE st_t SET b = 'z' RETURNING *;",
          "UPDATE st_t SET b = 'z' RETURNING a AS x, b y;",
          "UPDATE st_t SET b = st_u.c FROM st_u WHERE st_t.a = st_u.a RETURNING st_t.a, st_u.*;",
        ],
        reference: update,
        setup: rows,
      },
      {
        form: "UPDATE … RETURNING old / new references",
        probes: [
          "UPDATE st_t SET b = 'z' RETURNING old.b, new.b;",
          "UPDATE st_t SET b = 'z' RETURNING old.*, new.*;",
        ],
        reference: update,
        setup: rows,
      },
      {
        form: "UPDATE … RETURNING WITH ( { OLD | NEW } AS output_alias [, ...] )",
        probes: [
          "UPDATE st_t SET b = 'z' RETURNING WITH (OLD AS o, NEW AS n) o.b, n.b;",
          "UPDATE st_t SET b = 'z' RETURNING WITH (NEW AS n) n.b;",
          "UPDATE st_t SET b = 'z' RETURNING WITH (OLD AS o) o.*;",
        ],
        reference: update,
        setup: rows,
      },
      {
        form: "WITH … UPDATE",
        probes: [
          "WITH w AS (SELECT a FROM st_u) UPDATE st_t SET b = 'z' FROM w WHERE st_t.a = w.a;",
          "WITH RECURSIVE w (n) AS (SELECT 1) UPDATE st_t SET b = 'z' WHERE a IN (SELECT n FROM w);",
        ],
        reference: update,
        setup: rows,
      },
    ],
    title: "UPDATE",
  },
  {
    items: [
      {
        form: "DELETE FROM table_name",
        probes: ["DELETE FROM st_t;", "DELETE FROM public.st_t;"],
        reference: del,
        setup: rows,
      },
      {
        form: "DELETE FROM ONLY table_name",
        probes: ["DELETE FROM ONLY st_t;"],
        reference: del,
        setup: inherited,
      },
      {
        form: "DELETE FROM table_name *",
        probes: ["DELETE FROM st_t *;"],
        reference: del,
        setup: inherited,
      },
      {
        form: "DELETE FROM table_name [ AS ] alias",
        probes: ["DELETE FROM st_t AS x WHERE x.a = 1;", "DELETE FROM st_t x WHERE x.a = 1;"],
        reference: del,
        setup: rows,
      },
      {
        form: "DELETE … USING from_item [, ...]",
        probes: [
          "DELETE FROM st_t USING st_u WHERE st_t.a = st_u.a;",
          "DELETE FROM st_t USING st_u AS s, st_u AS z WHERE st_t.a = s.a AND s.a = z.a;",
          "DELETE FROM st_t USING st_u AS s JOIN st_u AS z USING (a) WHERE st_t.a = s.a;",
        ],
        reference: del,
        setup: rows,
      },
      {
        form: "DELETE … WHERE condition",
        probes: ["DELETE FROM st_t WHERE a = 1;"],
        reference: del,
        setup: rows,
      },
      {
        form: "DELETE … WHERE CURRENT OF cursor_name",
        oneDocument: true,
        probes: ["DELETE FROM st_t WHERE CURRENT OF st_cur;"],
        reference: del,
        setup: currentOf,
      },
      {
        form: "DELETE … RETURNING",
        probes: [
          "DELETE FROM st_t RETURNING *;",
          "DELETE FROM st_t RETURNING a AS x, b y;",
          "DELETE FROM st_t USING st_u WHERE st_t.a = st_u.a RETURNING st_t.a, st_u.*;",
        ],
        reference: del,
        setup: rows,
      },
      {
        form: "DELETE … RETURNING old / new references",
        probes: ["DELETE FROM st_t RETURNING old.a, new.a;"],
        reference: del,
        setup: rows,
      },
      {
        form: "DELETE … RETURNING WITH ( { OLD | NEW } AS output_alias [, ...] )",
        probes: [
          "DELETE FROM st_t RETURNING WITH (OLD AS o, NEW AS n) o.a, n.a;",
          "DELETE FROM st_t RETURNING WITH (OLD AS o) o.*;",
        ],
        reference: del,
        setup: rows,
      },
      {
        form: "WITH … DELETE",
        probes: [
          "WITH w AS (SELECT a FROM st_u) DELETE FROM st_t USING w WHERE st_t.a = w.a;",
          "WITH RECURSIVE w (n) AS (SELECT 1) DELETE FROM st_t WHERE a IN (SELECT n FROM w);",
        ],
        reference: del,
        setup: rows,
      },
    ],
    title: "DELETE",
  },
  {
    items: [
      {
        form: "MERGE INTO target USING source ON join_condition",
        probes: [
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN DELETE;",
          "MERGE INTO public.st_t USING public.st_u ON st_t.a = st_u.a WHEN MATCHED THEN DELETE;",
        ],
        reference: merge,
        setup: rows,
      },
      {
        form: "MERGE INTO [ ONLY ] target_table_name [ * ]",
        probes: [
          "MERGE INTO ONLY st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN DELETE;",
          "MERGE INTO st_t * USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN DELETE;",
        ],
        reference: merge,
        setup: inherited,
      },
      {
        form: "MERGE INTO target [ AS ] target_alias",
        probes: [
          "MERGE INTO st_t AS x USING st_u ON x.a = st_u.a WHEN MATCHED THEN DELETE;",
          "MERGE INTO st_t x USING st_u ON x.a = st_u.a WHEN MATCHED THEN DELETE;",
        ],
        reference: merge,
        setup: rows,
      },
      {
        form: "MERGE … USING [ ONLY ] source_table_name [ * ] [ [ AS ] source_alias ]",
        probes: [
          "MERGE INTO st_u USING ONLY st_t ON st_u.a = st_t.a WHEN MATCHED THEN DELETE;",
          "MERGE INTO st_u USING st_t * ON st_u.a = st_t.a WHEN MATCHED THEN DELETE;",
          "MERGE INTO st_u USING st_t AS s ON st_u.a = s.a WHEN MATCHED THEN DELETE;",
          "MERGE INTO st_u USING st_t s ON st_u.a = s.a WHEN MATCHED THEN DELETE;",
        ],
        reference: merge,
        setup: inherited,
      },
      {
        form: "MERGE … USING ( source_query ) [ [ AS ] source_alias ]",
        probes: [
          "MERGE INTO st_t USING (SELECT a FROM st_u) AS s ON st_t.a = s.a WHEN MATCHED THEN DELETE;",
          "MERGE INTO st_t USING (SELECT a FROM st_u) s ON st_t.a = s.a WHEN MATCHED THEN DELETE;",
          "MERGE INTO st_t USING (SELECT a AS z FROM st_u) ON st_t.a = z WHEN MATCHED THEN DELETE;",
          "MERGE INTO st_t USING (VALUES (1)) AS s (a) ON st_t.a = s.a WHEN MATCHED THEN DELETE;",
        ],
        reference: merge,
        setup: rows,
      },
      {
        form: "WHEN MATCHED [ AND condition ] THEN …",
        probes: [
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED AND st_u.c = 'z' THEN DELETE;",
        ],
        reference: merge,
        rejects: [
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN INSERT VALUES (st_u.a, st_u.c);",
        ],
        setup: rows,
      },
      {
        form: "WHEN MATCHED THEN UPDATE SET column_name = { expression | DEFAULT }",
        probes: [
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN UPDATE SET b = st_u.c;",
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN UPDATE SET b = DEFAULT, a = 3;",
        ],
        reference: merge,
        setup: rows,
      },
      {
        form: "merge_update SET ( column_name [, ...] ) = [ ROW ] ( … )",
        probes: [
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN UPDATE SET (a, b) = (st_u.a, st_u.c);",
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN UPDATE SET (a, b) = ROW (1, DEFAULT);",
        ],
        reference: merge,
        setup: rows,
      },
      {
        form: "merge_update SET ( column_name [, ...] ) = ( sub-SELECT )",
        probes: [
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN UPDATE SET (a, b) = (SELECT 1, 'w');",
        ],
        reference: merge,
        setup: rows,
      },
      {
        form: "WHEN MATCHED THEN DO NOTHING",
        probes: ["MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN DO NOTHING;"],
        reference: merge,
        setup: rows,
      },
      {
        form: "WHEN NOT MATCHED BY SOURCE [ AND condition ] THEN …",
        probes: [
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN NOT MATCHED BY SOURCE THEN DELETE;",
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN NOT MATCHED BY SOURCE AND st_t.a > 1 THEN UPDATE SET b = 'gone';",
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN NOT MATCHED BY SOURCE THEN DO NOTHING;",
        ],
        reference: merge,
        setup: rows,
      },
      {
        form: "WHEN NOT MATCHED [ BY TARGET ] [ AND condition ] THEN INSERT …",
        probes: [
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN NOT MATCHED THEN INSERT VALUES (st_u.a, st_u.c);",
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN NOT MATCHED BY TARGET THEN INSERT VALUES (st_u.a, st_u.c);",
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN NOT MATCHED AND st_u.a > 0 THEN INSERT VALUES (st_u.a, st_u.c);",
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN NOT MATCHED BY TARGET AND st_u.a > 0 THEN INSERT VALUES (st_u.a, st_u.c);",
        ],
        reference: merge,
        rejects: [
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN NOT MATCHED THEN UPDATE SET b = 'x';",
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN NOT MATCHED THEN DELETE;",
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN NOT MATCHED BY SOURCE THEN INSERT VALUES (1, 'x');",
        ],
        setup: rows,
      },
      {
        form: "merge_insert ( column_name [, ...] ) VALUES ( { expression | DEFAULT } … )",
        probes: [
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN NOT MATCHED THEN INSERT (a) VALUES (st_u.a);",
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN NOT MATCHED THEN INSERT (a, b) VALUES (st_u.a, DEFAULT);",
        ],
        reference: merge,
        setup: rows,
      },
      {
        form: "merge_insert DEFAULT VALUES",
        probes: [
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN NOT MATCHED THEN INSERT DEFAULT VALUES;",
        ],
        reference: merge,
        rejects: [
          "MERGE INTO st_m USING st_u ON st_m.a = st_u.a WHEN NOT MATCHED THEN INSERT OVERRIDING SYSTEM VALUE DEFAULT VALUES;",
          "MERGE INTO st_m USING st_u ON st_m.a = st_u.a WHEN NOT MATCHED THEN INSERT DEFAULT VALUES OVERRIDING USER VALUE;",
        ],
        setup: rows,
      },
      {
        form: "merge_insert OVERRIDING { SYSTEM | USER } VALUE",
        probes: [
          "MERGE INTO st_m USING st_u ON st_m.a = st_u.a WHEN NOT MATCHED THEN INSERT (a, i) OVERRIDING SYSTEM VALUE VALUES (st_u.a, 5);",
          "MERGE INTO st_m USING st_u ON st_m.a = st_u.a WHEN NOT MATCHED THEN INSERT (a, i) OVERRIDING USER VALUE VALUES (st_u.a, 5);",
        ],
        reference: merge,
        setup: mergeSetup,
      },
      {
        form: "WHEN NOT MATCHED THEN DO NOTHING",
        probes: [
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN NOT MATCHED THEN DO NOTHING;",
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN NOT MATCHED BY TARGET THEN DO NOTHING;",
        ],
        reference: merge,
        setup: rows,
      },
      {
        form: "Several WHEN clauses",
        probes: [
          `MERGE INTO st_t USING st_u ON st_t.a = st_u.a
WHEN MATCHED AND st_u.c IS NULL THEN DELETE
WHEN MATCHED THEN UPDATE SET b = st_u.c
WHEN NOT MATCHED BY SOURCE THEN DELETE
WHEN NOT MATCHED THEN INSERT VALUES (st_u.a, st_u.c);`,
        ],
        reference: merge,
        setup: rows,
      },
      {
        form: "MERGE … RETURNING",
        probes: [
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN DELETE RETURNING *;",
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN UPDATE SET b = 'w' RETURNING st_t.a AS x, st_u.c y;",
        ],
        reference: merge,
        setup: rows,
      },
      {
        form: "MERGE … RETURNING merge_action()",
        probes: [
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN DELETE RETURNING merge_action(), st_t.a;",
        ],
        reference: merge,
        setup: rows,
      },
      {
        form: "MERGE … RETURNING old / new references",
        probes: [
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN UPDATE SET b = 'w' RETURNING old.b, new.b;",
        ],
        reference: merge,
        setup: rows,
      },
      {
        form: "MERGE … RETURNING WITH ( { OLD | NEW } AS output_alias [, ...] )",
        probes: [
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN UPDATE SET b = 'w' RETURNING WITH (OLD AS o, NEW AS n) o.b, n.b;",
          "MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN DELETE RETURNING WITH (OLD AS o) o.*;",
        ],
        reference: merge,
        setup: rows,
      },
      {
        form: "WITH … MERGE",
        probes: [
          "WITH w AS (SELECT a FROM st_u) MERGE INTO st_t USING w ON st_t.a = w.a WHEN MATCHED THEN DELETE;",
        ],
        reference: merge,
        setup: rows,
      },
    ],
    title: "MERGE",
  },
  {
    items: [
      {
        form: "TRUNCATE [ TABLE ] name",
        probes: ["TRUNCATE st_t;", "TRUNCATE TABLE st_t;"],
        reference: `${docs}sql-truncate.html`,
        setup: tables,
      },
      {
        form: "TRUNCATE ONLY name / name *",
        probes: ["TRUNCATE ONLY st_t;", "TRUNCATE st_t *;", "TRUNCATE TABLE ONLY st_t;"],
        reference: `${docs}sql-truncate.html`,
        setup: inherited,
      },
      {
        form: "TRUNCATE name [, ...]",
        probes: ["TRUNCATE st_t, st_u;", "TRUNCATE TABLE ONLY st_t, st_u *;"],
        reference: `${docs}sql-truncate.html`,
        setup: inherited,
      },
      {
        form: "TRUNCATE … RESTART IDENTITY | CONTINUE IDENTITY",
        probes: ["TRUNCATE st_t RESTART IDENTITY;", "TRUNCATE st_t CONTINUE IDENTITY;"],
        reference: `${docs}sql-truncate.html`,
        setup: tables,
      },
      {
        form: "TRUNCATE … CASCADE | RESTRICT",
        probes: [
          "TRUNCATE st_t CASCADE;",
          "TRUNCATE st_t RESTRICT;",
          "TRUNCATE st_t RESTART IDENTITY CASCADE;",
        ],
        reference: `${docs}sql-truncate.html`,
        rejects: ["TRUNCATE st_t CASCADE RESTRICT;"],
        setup: tables,
      },
    ],
    title: "TRUNCATE",
  },
  {
    items: [
      {
        form: "COPY table_name TO STDOUT",
        probes: ["COPY st_t TO STDOUT;", "COPY public.st_t TO STDOUT;"],
        reference: copy,
        rejects: [
          "COPY st_t;",
          "COPY st_t TO;",
          "COPY st_t TO STDOUT WHERE a > 0;",
          "COPY st_t TO PROGRAM STDOUT;",
        ],
        setup: rows,
      },
      {
        form: "COPY table_name ( column_name [, ...] ) TO …",
        probes: ["COPY st_t (a) TO STDOUT;", "COPY st_t (b, a) TO STDOUT;"],
        reference: copy,
        setup: rows,
      },
      {
        form: "COPY ( query ) TO …",
        probes: [
          "COPY (SELECT a FROM st_t) TO STDOUT;",
          "COPY (VALUES (1)) TO STDOUT;",
          "COPY (WITH w AS (SELECT a FROM st_t) SELECT a FROM w) TO STDOUT;",
          "COPY (INSERT INTO st_t VALUES (3) RETURNING a) TO STDOUT;",
          "COPY (UPDATE st_t SET b = 'z' RETURNING a) TO STDOUT;",
          "COPY (DELETE FROM st_t RETURNING a) TO STDOUT;",
          "COPY (MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN DELETE RETURNING st_t.a) TO STDOUT;",
        ],
        reference: copy,
        rejects: ["COPY (SELECT a FROM st_t) FROM STDIN;", "COPY () TO STDOUT;"],
        setup: rows,
      },
      {
        form: "COPY … TO 'filename'",
        probes: ["COPY st_t TO '/dev/null';", "COPY (SELECT a FROM st_t) TO '/dev/null';"],
        reference: copy,
        setup: rows,
      },
      {
        form: "COPY … TO PROGRAM 'command'",
        probes: ["COPY st_t TO PROGRAM 'cat > /dev/null';"],
        reference: copy,
        setup: rows,
      },
      {
        form: "COPY table_name FROM STDIN",
        probes: ["COPY st_t FROM STDIN;", "COPY st_t (a, b) FROM STDIN;"],
        reference: copy,
        setup: tables,
        skipNative:
          "COPY FROM STDIN waits for client data that node-postgres' simple query cannot send",
      },
      {
        form: "COPY table_name FROM 'filename'",
        probes: ["COPY st_t FROM '/dev/null';", "COPY st_t (a) FROM '/dev/null';"],
        reference: copy,
        setup: tables,
      },
      {
        form: "COPY table_name FROM PROGRAM 'command'",
        probes: ["COPY st_t FROM PROGRAM 'cat /dev/null';"],
        reference: copy,
        setup: tables,
      },
      {
        form: "COPY … FROM … WHERE condition",
        probes: [
          "COPY st_t FROM '/dev/null' WHERE a > 0;",
          "COPY st_t FROM '/dev/null' (FORMAT csv) WHERE a > 0;",
        ],
        reference: copy,
        setup: tables,
      },
      {
        form: "COPY … [ WITH ] ( option [, ...] )",
        probes: [
          "COPY st_t TO STDOUT WITH (FORMAT csv);",
          "COPY st_t TO STDOUT (FORMAT csv);",
          "COPY st_t TO STDOUT (FORMAT csv, HEADER, DELIMITER ';');",
        ],
        reference: copy,
        rejects: [
          "COPY st_t TO STDOUT ();",
          "COPY st_t TO STDOUT (FORMAT csv) CSV;",
          "COPY st_t TO STDOUT (bogus);",
          "COPY st_t TO STDOUT (FORMAT csv, FORMAT text);",
        ],
        setup: rows,
      },
      {
        form: "COPY option FORMAT format_name",
        probes: [
          "COPY st_t TO STDOUT (FORMAT text);",
          "COPY st_t TO STDOUT (FORMAT binary);",
          "COPY st_t TO STDOUT (FORMAT 'csv');",
        ],
        reference: copy,
        rejects: ["COPY st_t TO STDOUT (FORMAT json);"],
        setup: rows,
      },
      {
        form: "COPY option FREEZE [ boolean ]",
        oneDocument: true,
        probes: [
          "COPY st_t FROM '/dev/null' (FREEZE);",
          "COPY st_t FROM '/dev/null' (FREEZE true);",
        ],
        reference: copy,
        setup: "BEGIN; CREATE TABLE st_t (a integer, b text);",
      },
      {
        form: "COPY option DELIMITER 'delimiter_character'",
        probes: ["COPY st_t TO STDOUT (DELIMITER '|');"],
        reference: copy,
        setup: rows,
      },
      {
        form: "COPY option NULL 'null_string'",
        probes: ["COPY st_t TO STDOUT (NULL 'NIL');"],
        reference: copy,
        setup: rows,
      },
      {
        form: "COPY option DEFAULT 'default_string'",
        probes: ["COPY st_t FROM '/dev/null' (DEFAULT '\\D');"],
        reference: copy,
        setup: tables,
      },
      {
        form: "COPY option HEADER [ boolean | MATCH ]",
        probes: [
          "COPY st_t TO STDOUT (FORMAT csv, HEADER);",
          "COPY st_t TO STDOUT (FORMAT csv, HEADER false);",
          "COPY st_t FROM '/tmp/uncutsql_st_header.csv' (FORMAT csv, HEADER MATCH);",
        ],
        reference: copy,
        setup: `${rows} COPY st_t TO '/tmp/uncutsql_st_header.csv' (FORMAT csv, HEADER);`,
      },
      {
        form: "COPY option QUOTE 'quote_character'",
        probes: ["COPY st_t TO STDOUT (FORMAT csv, QUOTE '''');"],
        reference: copy,
        setup: rows,
      },
      {
        form: "COPY option ESCAPE 'escape_character'",
        probes: ["COPY st_t TO STDOUT (FORMAT csv, ESCAPE '\\');"],
        reference: copy,
        setup: rows,
      },
      {
        form: "COPY option FORCE_QUOTE { ( column_name [, ...] ) | * }",
        probes: [
          "COPY st_t TO STDOUT (FORMAT csv, FORCE_QUOTE (b));",
          "COPY st_t TO STDOUT (FORMAT csv, FORCE_QUOTE (a, b));",
          "COPY st_t TO STDOUT (FORMAT csv, FORCE_QUOTE *);",
        ],
        reference: copy,
        setup: rows,
      },
      {
        form: "COPY option FORCE_NOT_NULL { ( column_name [, ...] ) | * }",
        probes: [
          "COPY st_t FROM '/dev/null' (FORMAT csv, FORCE_NOT_NULL (b));",
          "COPY st_t FROM '/dev/null' (FORMAT csv, FORCE_NOT_NULL *);",
        ],
        reference: copy,
        setup: tables,
      },
      {
        form: "COPY option FORCE_NULL { ( column_name [, ...] ) | * }",
        probes: [
          "COPY st_t FROM '/dev/null' (FORMAT csv, FORCE_NULL (a, b));",
          "COPY st_t FROM '/dev/null' (FORMAT csv, FORCE_NULL *);",
        ],
        reference: copy,
        setup: tables,
      },
      {
        form: "COPY option ON_ERROR error_action",
        probes: [
          "COPY st_t FROM '/dev/null' (ON_ERROR stop);",
          "COPY st_t FROM '/dev/null' (ON_ERROR ignore);",
        ],
        reference: copy,
        setup: tables,
      },
      {
        form: "COPY option REJECT_LIMIT maxerror",
        probes: ["COPY st_t FROM '/dev/null' (ON_ERROR ignore, REJECT_LIMIT 10);"],
        reference: copy,
        setup: tables,
      },
      {
        form: "COPY option ENCODING 'encoding_name'",
        probes: ["COPY st_t TO STDOUT (ENCODING 'UTF8');"],
        reference: copy,
        setup: rows,
      },
      {
        form: "COPY option LOG_VERBOSITY verbosity",
        probes: [
          "COPY st_t FROM '/dev/null' (ON_ERROR ignore, LOG_VERBOSITY verbose);",
          "COPY st_t FROM '/dev/null' (LOG_VERBOSITY default);",
          "COPY st_t FROM '/dev/null' (ON_ERROR ignore, LOG_VERBOSITY silent);",
        ],
        reference: copy,
        setup: tables,
      },
      {
        form: "COPY legacy options: [ WITH ] BINARY",
        probes: ["COPY st_t TO STDOUT WITH BINARY;", "COPY st_t TO STDOUT BINARY;"],
        reference: copy,
        setup: rows,
      },
      {
        form: "COPY legacy options: DELIMITER [ AS ] / NULL [ AS ]",
        probes: [
          "COPY st_t TO STDOUT WITH DELIMITER AS '|';",
          "COPY st_t TO STDOUT DELIMITER '|';",
          "COPY st_t TO STDOUT WITH NULL AS 'NIL';",
          "COPY st_t TO STDOUT NULL 'NIL' DELIMITER '|';",
        ],
        reference: copy,
        setup: rows,
      },
      {
        form: "COPY legacy options: CSV [ HEADER ] [ QUOTE [ AS ] ] [ ESCAPE [ AS ] ]",
        probes: [
          "COPY st_t TO STDOUT WITH CSV;",
          "COPY st_t TO STDOUT CSV HEADER;",
          "COPY st_t TO STDOUT WITH CSV QUOTE AS '''' ESCAPE AS '\\';",
          "COPY st_t TO STDOUT CSV QUOTE '\"' ESCAPE '\"';",
        ],
        reference: copy,
        setup: rows,
      },
      {
        form: "COPY legacy options: FORCE QUOTE { column_name [, ...] | * }",
        probes: [
          "COPY st_t TO STDOUT CSV FORCE QUOTE b;",
          "COPY st_t TO STDOUT CSV FORCE QUOTE a, b;",
          "COPY st_t TO STDOUT WITH CSV FORCE QUOTE *;",
        ],
        reference: copy,
        setup: rows,
      },
      {
        form: "COPY legacy options: FORCE NOT NULL column_name [, ...]",
        probes: [
          "COPY st_t FROM '/dev/null' CSV FORCE NOT NULL b;",
          "COPY st_t FROM '/dev/null' WITH CSV FORCE NOT NULL a, b;",
        ],
        reference: copy,
        setup: tables,
      },
      {
        form: "COPY BINARY table_name (pre-7.3 syntax)",
        probes: ["COPY BINARY st_t TO STDOUT;", "COPY BINARY st_t TO '/dev/null';"],
        reference: copy,
        setup: rows,
      },
      {
        form: "COPY … [ USING ] DELIMITERS 'delimiter_character' (pre-7.3 syntax)",
        probes: [
          "COPY st_t TO STDOUT USING DELIMITERS '|';",
          "COPY st_t TO STDOUT DELIMITERS '|';",
          "COPY st_t FROM '/dev/null' USING DELIMITERS '|';",
        ],
        reference: copy,
        setup: rows,
      },
      {
        form: "COPY … WITH NULL AS 'null_string' (pre-7.3 syntax)",
        probes: [
          "COPY st_t TO STDOUT DELIMITERS '|' WITH NULL AS 'NIL';",
          "COPY st_t FROM '/dev/null' WITH NULL AS 'NIL';",
        ],
        reference: copy,
        setup: rows,
      },
    ],
    title: "COPY",
  },
  {
    items: [
      {
        form: "BEGIN [ WORK | TRANSACTION ]",
        probes: ["BEGIN;", "BEGIN WORK;", "BEGIN TRANSACTION;"],
        reference: `${docs}sql-begin.html`,
        rejects: ["BEGIN AND CHAIN;"],
      },
      {
        form: "BEGIN … ISOLATION LEVEL { SERIALIZABLE | REPEATABLE READ | READ COMMITTED | READ UNCOMMITTED }",
        probes: [
          "BEGIN ISOLATION LEVEL SERIALIZABLE;",
          "BEGIN ISOLATION LEVEL REPEATABLE READ;",
          "BEGIN ISOLATION LEVEL READ COMMITTED;",
          "BEGIN ISOLATION LEVEL READ UNCOMMITTED;",
          "BEGIN TRANSACTION ISOLATION LEVEL SERIALIZABLE;",
        ],
        reference: `${docs}sql-begin.html`,
        rejects: ["BEGIN ISOLATION LEVEL SNAPSHOT;", "BEGIN ISOLATION LEVEL;"],
      },
      {
        form: "BEGIN … READ WRITE | READ ONLY",
        probes: ["BEGIN READ WRITE;", "BEGIN WORK READ ONLY;"],
        reference: `${docs}sql-begin.html`,
      },
      {
        form: "BEGIN … [ NOT ] DEFERRABLE",
        probes: ["BEGIN DEFERRABLE;", "BEGIN NOT DEFERRABLE;"],
        reference: `${docs}sql-begin.html`,
      },
      {
        form: "BEGIN transaction_mode, transaction_mode",
        probes: [
          "BEGIN ISOLATION LEVEL SERIALIZABLE, READ ONLY, DEFERRABLE;",
          "BEGIN TRANSACTION READ WRITE, ISOLATION LEVEL READ COMMITTED;",
        ],
        reference: `${docs}sql-begin.html`,
      },
      {
        form: "transaction_mode transaction_mode (space-separated)",
        note: "Not in the Synopsis (which shows comma lists); the engine accepts modes without commas.",
        probes: [
          "BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY DEFERRABLE;",
          "START TRANSACTION READ ONLY ISOLATION LEVEL REPEATABLE READ;",
          "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY NOT DEFERRABLE;",
        ],
        reference: `${docs}sql-begin.html`,
      },
      {
        form: "SET TRANSACTION transaction_mode transaction_mode (space-separated)",
        note: "Not in the Synopsis; the engine accepts modes without commas.",
        oneDocument: true,
        probes: ["SET TRANSACTION ISOLATION LEVEL SERIALIZABLE READ ONLY;"],
        reference: `${docs}sql-set-transaction.html`,
        setup: "BEGIN;",
      },
      {
        form: "START TRANSACTION",
        probes: [
          "START TRANSACTION;",
          "START TRANSACTION ISOLATION LEVEL REPEATABLE READ;",
          "START TRANSACTION READ ONLY;",
          "START TRANSACTION NOT DEFERRABLE;",
          "START TRANSACTION ISOLATION LEVEL SERIALIZABLE, READ ONLY, DEFERRABLE;",
        ],
        reference: `${docs}sql-start-transaction.html`,
        rejects: ["START WORK;"],
      },
      {
        form: "COMMIT [ WORK | TRANSACTION ]",
        oneDocument: true,
        probes: ["COMMIT;", "COMMIT WORK;", "COMMIT TRANSACTION;"],
        reference: `${docs}sql-commit.html`,
        rejects: ["COMMIT PREPARED st_gid;", "COMMIT TO st_sp;"],
        setup: "BEGIN;",
      },
      {
        form: "COMMIT … AND [ NO ] CHAIN",
        oneDocument: true,
        probes: ["COMMIT AND CHAIN;", "COMMIT AND NO CHAIN;", "COMMIT WORK AND CHAIN;"],
        reference: `${docs}sql-commit.html`,
        rejects: ["COMMIT AND CHAIN NO;"],
        setup: "BEGIN;",
      },
      {
        form: "END [ WORK | TRANSACTION ] [ AND [ NO ] CHAIN ]",
        oneDocument: true,
        probes: ["END;", "END WORK;", "END TRANSACTION;", "END AND CHAIN;", "END AND NO CHAIN;"],
        reference: `${docs}sql-end.html`,
        setup: "BEGIN;",
      },
      {
        form: "ROLLBACK [ WORK | TRANSACTION ] [ AND [ NO ] CHAIN ]",
        oneDocument: true,
        probes: [
          "ROLLBACK;",
          "ROLLBACK WORK;",
          "ROLLBACK TRANSACTION;",
          "ROLLBACK AND CHAIN;",
          "ROLLBACK AND NO CHAIN;",
        ],
        reference: `${docs}sql-rollback.html`,
        rejects: ["ROLLBACK PREPARED st_gid;"],
        setup: "BEGIN;",
      },
      {
        form: "ABORT [ WORK | TRANSACTION ] [ AND [ NO ] CHAIN ]",
        oneDocument: true,
        probes: [
          "ABORT;",
          "ABORT WORK;",
          "ABORT TRANSACTION;",
          "ABORT AND CHAIN;",
          "ABORT AND NO CHAIN;",
        ],
        reference: `${docs}sql-abort.html`,
        rejects: ["ABORT TO st_sp;"],
        setup: "BEGIN;",
      },
      {
        form: "SAVEPOINT savepoint_name",
        oneDocument: true,
        probes: ["SAVEPOINT st_sp;"],
        reference: `${docs}sql-savepoint.html`,
        rejects: ["SAVEPOINT;"],
        setup: "BEGIN;",
      },
      {
        form: "RELEASE [ SAVEPOINT ] savepoint_name",
        oneDocument: true,
        probes: ["RELEASE SAVEPOINT st_sp;", "RELEASE st_sp;"],
        reference: `${docs}sql-release-savepoint.html`,
        rejects: ["RELEASE;"],
        setup: "BEGIN; SAVEPOINT st_sp;",
      },
      {
        form: "ROLLBACK [ WORK | TRANSACTION ] TO [ SAVEPOINT ] savepoint_name",
        oneDocument: true,
        probes: [
          "ROLLBACK TO SAVEPOINT st_sp;",
          "ROLLBACK TO st_sp;",
          "ROLLBACK WORK TO SAVEPOINT st_sp;",
          "ROLLBACK TRANSACTION TO st_sp;",
        ],
        reference: `${docs}sql-rollback-to.html`,
        rejects: ["ROLLBACK TO;"],
        setup: "BEGIN; SAVEPOINT st_sp;",
      },
      {
        form: "SET TRANSACTION transaction_mode [, ...]",
        oneDocument: true,
        probes: [
          "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;",
          "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ;",
          "SET TRANSACTION ISOLATION LEVEL READ COMMITTED;",
          "SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;",
          "SET TRANSACTION READ WRITE;",
          "SET TRANSACTION READ ONLY;",
          "SET TRANSACTION DEFERRABLE;",
          "SET TRANSACTION NOT DEFERRABLE;",
          "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE, READ ONLY, DEFERRABLE;",
        ],
        reference: `${docs}sql-set-transaction.html`,
        rejects: ["SET TRANSACTION;"],
        setup: "BEGIN;",
      },
      {
        form: "SET TRANSACTION SNAPSHOT snapshot_id",
        probes: ["SET TRANSACTION SNAPSHOT '00000003-0000001B-1';"],
        reference: `${docs}sql-set-transaction.html`,
        skipNative: "needs a snapshot exported by another session that is still open",
      },
      {
        form: "SET SESSION CHARACTERISTICS AS TRANSACTION transaction_mode [, ...]",
        probes: [
          "SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL SERIALIZABLE;",
          "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;",
          "SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL READ COMMITTED, READ WRITE, NOT DEFERRABLE;",
        ],
        reference: `${docs}sql-set-transaction.html`,
      },
      {
        form: "SET CONSTRAINTS ALL { DEFERRED | IMMEDIATE }",
        oneDocument: true,
        probes: ["SET CONSTRAINTS ALL DEFERRED;", "SET CONSTRAINTS ALL IMMEDIATE;"],
        reference: `${docs}sql-set-constraints.html`,
        rejects: ["SET CONSTRAINTS ALL;"],
        setup: "BEGIN;",
      },
      {
        form: "SET CONSTRAINTS name [, ...] { DEFERRED | IMMEDIATE }",
        oneDocument: true,
        probes: [
          "SET CONSTRAINTS st_k1 DEFERRED;",
          "SET CONSTRAINTS st_k1, public.st_k2 IMMEDIATE;",
        ],
        reference: `${docs}sql-set-constraints.html`,
        rejects: ["SET CONSTRAINTS st_k1 NOT DEFERRED;"],
        setup: `${deferrable} BEGIN;`,
      },
      {
        form: "PREPARE TRANSACTION transaction_id",
        oneDocument: true,
        probes: ["PREPARE TRANSACTION 'st_gid';"],
        reference: `${docs}sql-prepare-transaction.html`,
        setup: "BEGIN;",
        skipNative: "leaves a prepared transaction that blocks dropping the probe database",
      },
      {
        form: "COMMIT PREPARED transaction_id",
        probes: ["COMMIT PREPARED 'st_gid';"],
        reference: `${docs}sql-commit-prepared.html`,
        skipNative: "needs a transaction prepared by an earlier session",
      },
      {
        form: "ROLLBACK PREPARED transaction_id",
        probes: ["ROLLBACK PREPARED 'st_gid';"],
        reference: `${docs}sql-rollback-prepared.html`,
        skipNative: "needs a transaction prepared by an earlier session",
      },
    ],
    title: "Transactions",
  },
  {
    items: [
      {
        form: "SET configuration_parameter { TO | = } value",
        probes: [
          "SET work_mem TO '8MB';",
          "SET work_mem = '8MB';",
          "SET statement_timeout TO 1000;",
          "SET enable_seqscan TO off;",
          "SET enable_seqscan = on;",
          "SET search_path TO public, pg_catalog;",
          "SET datestyle TO postgres, dmy;",
          'SET search_path = "$user", public;',
          "SET st.custom TO 'x';",
          "SET extra_float_digits = -1;",
          "SET seq_page_cost = 1.5;",
        ],
        reference: set,
        rejects: ["SET work_mem;", "SET work_mem '8MB';"],
      },
      {
        form: "SET configuration_parameter { TO | = } DEFAULT",
        probes: ["SET work_mem TO DEFAULT;", "SET work_mem = DEFAULT;"],
        reference: set,
      },
      {
        form: "SET SESSION configuration_parameter …",
        probes: ["SET SESSION work_mem TO '8MB';", "SET SESSION search_path = DEFAULT;"],
        reference: set,
      },
      {
        form: "SET LOCAL configuration_parameter …",
        oneDocument: true,
        probes: ["SET LOCAL work_mem TO '8MB';", "SET LOCAL search_path = public;"],
        reference: set,
        setup: "BEGIN;",
      },
      {
        form: "SET [ SESSION | LOCAL ] TIME ZONE { value | 'value' | LOCAL | DEFAULT }",
        probes: [
          "SET TIME ZONE 'Europe/Rome';",
          "SET TIME ZONE -7;",
          "SET TIME ZONE 5.5;",
          "SET TIME ZONE INTERVAL '-08:00' HOUR TO MINUTE;",
          "SET TIME ZONE INTERVAL '+02:00';",
          "SET TIME ZONE LOCAL;",
          "SET TIME ZONE DEFAULT;",
          "SET SESSION TIME ZONE 'UTC';",
          "SET LOCAL TIME ZONE 'UTC';",
          "SET TIME ZONE UTC;",
        ],
        reference: set,
        rejects: [
          "SET TIME ZONE;",
          "SET TIME ZONE INTERVAL '1' DAY;",
          "SET TIME ZONE INTERVAL '-08:00' HOUR TO SECOND;",
        ],
      },
      {
        form: "SET SCHEMA 'value'",
        probes: ["SET SCHEMA 'public';", "SET LOCAL SCHEMA 'public';"],
        reference: set,
        rejects: ["SET SCHEMA public;", "SET SCHEMA DEFAULT;"],
      },
      {
        form: "SET NAMES 'value'",
        probes: ["SET NAMES 'UTF8';", "SET SESSION NAMES 'UTF8';"],
        reference: set,
        rejects: ["SET NAMES UTF8;"],
      },
      {
        form: "SET NAMES DEFAULT",
        note: "Not in the Synopsis; the engine accepts it.",
        probes: ["SET NAMES DEFAULT;"],
        reference: set,
      },
      { form: "SET SEED", probes: ["SET seed TO 0.5;", "SET seed = -0.25;"], reference: set },
      {
        form: "SET [ SESSION | LOCAL ] ROLE role_name",
        probes: [
          "SET ROLE pg_monitor;",
          "SET SESSION ROLE pg_monitor;",
          "SET LOCAL ROLE pg_monitor;",
        ],
        reference: `${docs}sql-set-role.html`,
      },
      {
        form: "SET [ SESSION | LOCAL ] ROLE NONE",
        probes: ["SET ROLE NONE;", "SET SESSION ROLE NONE;", "SET LOCAL ROLE NONE;"],
        reference: `${docs}sql-set-role.html`,
      },
      { form: "RESET ROLE", probes: ["RESET ROLE;"], reference: `${docs}sql-set-role.html` },
      {
        cleanup: "DROP ROLE IF EXISTS st_user;",
        form: "SET [ SESSION | LOCAL ] SESSION AUTHORIZATION user_name",
        probes: [
          "SET SESSION AUTHORIZATION st_user;",
          "SET SESSION AUTHORIZATION 'st_user';",
          "SET SESSION SESSION AUTHORIZATION st_user;",
          "SET LOCAL SESSION AUTHORIZATION st_user;",
        ],
        reference: `${docs}sql-set-session-authorization.html`,
        setup: "CREATE ROLE st_user;",
      },
      {
        form: "SET [ SESSION | LOCAL ] SESSION AUTHORIZATION DEFAULT",
        probes: [
          "SET SESSION AUTHORIZATION DEFAULT;",
          "SET SESSION SESSION AUTHORIZATION DEFAULT;",
          "SET LOCAL SESSION AUTHORIZATION DEFAULT;",
        ],
        reference: `${docs}sql-set-session-authorization.html`,
      },
      {
        form: "RESET SESSION AUTHORIZATION",
        probes: ["RESET SESSION AUTHORIZATION;"],
        reference: `${docs}sql-set-session-authorization.html`,
      },
      {
        form: "RESET configuration_parameter",
        probes: ["RESET work_mem;", "RESET st.custom;"],
        reference: `${docs}sql-reset.html`,
        rejects: ["RESET;", "RESET work_mem, search_path;"],
      },
      { form: "RESET ALL", probes: ["RESET ALL;"], reference: `${docs}sql-reset.html` },
      {
        form: "RESET TIME ZONE",
        note: "Not in the Synopsis; the engine accepts it.",
        probes: ["RESET TIME ZONE;"],
        reference: `${docs}sql-reset.html`,
      },
      {
        form: "SHOW name",
        probes: ["SHOW work_mem;", "SHOW server_version;", "SHOW search_path;", "SHOW st.custom;"],
        reference: `${docs}sql-show.html`,
        rejects: ["SHOW;", "SHOW work_mem, search_path;"],
        setup: "SET st.custom TO 'x';",
      },
      { form: "SHOW TIME ZONE", probes: ["SHOW TIME ZONE;"], reference: set },
      {
        form: "SHOW TRANSACTION ISOLATION LEVEL",
        note: "Not in the Synopsis; the engine accepts it.",
        probes: ["SHOW TRANSACTION ISOLATION LEVEL;"],
        reference: `${docs}sql-show.html`,
      },
      {
        form: "SHOW SESSION AUTHORIZATION",
        note: "Not in the Synopsis; the engine accepts it.",
        probes: ["SHOW SESSION AUTHORIZATION;"],
        reference: `${docs}sql-show.html`,
      },
      { form: "SHOW ALL", probes: ["SHOW ALL;"], reference: `${docs}sql-show.html` },
    ],
    title: "Session: SET, RESET, SHOW",
  },
  {
    items: [
      {
        form: "DISCARD { ALL | PLANS | SEQUENCES | TEMPORARY | TEMP }",
        probes: [
          "DISCARD ALL;",
          "DISCARD PLANS;",
          "DISCARD SEQUENCES;",
          "DISCARD TEMPORARY;",
          "DISCARD TEMP;",
        ],
        reference: `${docs}sql-discard.html`,
        rejects: ["DISCARD;", "DISCARD CURSORS;"],
      },
      {
        form: "LOAD 'filename'",
        probes: ["LOAD 'plpgsql';", "LOAD '$libdir/plpgsql';"],
        reference: `${docs}sql-load.html`,
        rejects: ["LOAD plpgsql;"],
      },
      {
        form: "LISTEN channel",
        probes: ["LISTEN st_channel;", 'LISTEN "St Channel";'],
        reference: `${docs}sql-listen.html`,
        rejects: ["LISTEN 'st_channel';", "LISTEN *;"],
      },
      {
        form: "NOTIFY channel [ , payload ]",
        probes: ["NOTIFY st_channel;", "NOTIFY st_channel, 'payload';"],
        reference: `${docs}sql-notify.html`,
        rejects: ["NOTIFY st_channel, payload;", "NOTIFY st_channel 'payload';"],
      },
      {
        form: "UNLISTEN { channel | * }",
        probes: ["UNLISTEN st_channel;", "UNLISTEN *;"],
        reference: `${docs}sql-unlisten.html`,
        rejects: ["UNLISTEN;"],
        setup: "LISTEN st_channel;",
      },
    ],
    title: "Session: DISCARD, LOAD, notifications",
  },
  {
    items: [
      {
        form: "PREPARE name AS statement",
        probes: [
          "PREPARE st_q AS SELECT a FROM st_t;",
          "PREPARE st_q AS VALUES (1);",
          "PREPARE st_q AS INSERT INTO st_t VALUES ($1, $2);",
          "PREPARE st_q AS UPDATE st_t SET b = $1;",
          "PREPARE st_q AS DELETE FROM st_t WHERE a = $1;",
          "PREPARE st_q AS MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN DELETE;",
          "PREPARE st_q AS WITH w AS (SELECT a FROM st_t) SELECT a FROM w;",
          "PREPARE st_q AS TABLE st_t;",
        ],
        reference: `${docs}sql-prepare.html`,
        rejects: ["PREPARE TRANSACTION st_gid;", "PREPARE st_q AS CREATE TABLE st_x (a integer);"],
        setup: tables,
      },
      {
        form: "PREPARE name ( data_type [, ...] ) AS statement",
        probes: [
          "PREPARE st_q (integer) AS SELECT a FROM st_t WHERE a = $1;",
          "PREPARE st_q (integer, text) AS INSERT INTO st_t VALUES ($1, $2);",
        ],
        reference: `${docs}sql-prepare.html`,
        rejects: ["PREPARE st_q () AS SELECT a FROM st_t;"],
        setup: tables,
      },
      {
        form: "EXECUTE name [ ( parameter [, ...] ) ]",
        oneDocument: true,
        probes: ["EXECUTE st_q0;", "EXECUTE st_q2 (1, 'x');"],
        reference: `${docs}sql-execute.html`,
        rejects: ["EXECUTE st_q0 ();", "EXECUTE;"],
        setup: `${tables} PREPARE st_q0 AS SELECT a FROM st_t; PREPARE st_q2 (integer, text) AS INSERT INTO st_t VALUES ($1, $2);`,
      },
      {
        form: "DEALLOCATE [ PREPARE ] { name | ALL }",
        oneDocument: true,
        probes: [
          "DEALLOCATE st_q0;",
          "DEALLOCATE PREPARE st_q0;",
          "DEALLOCATE ALL;",
          "DEALLOCATE PREPARE ALL;",
        ],
        reference: `${docs}sql-deallocate.html`,
        rejects: ["DEALLOCATE;", "DEALLOCATE st_q0, st_q0;"],
        setup: `${tables} PREPARE st_q0 AS SELECT a FROM st_t;`,
      },
    ],
    title: "Prepared statements",
  },
  {
    items: [
      {
        form: "DECLARE name CURSOR FOR query",
        oneDocument: true,
        probes: [
          "DECLARE st_c CURSOR FOR SELECT a FROM st_t;",
          "DECLARE st_c CURSOR FOR VALUES (1), (2);",
          "DECLARE st_c CURSOR FOR TABLE st_t;",
          "DECLARE st_c CURSOR FOR SELECT a FROM st_t FOR UPDATE;",
        ],
        reference: `${docs}sql-declare.html`,
        rejects: ["DECLARE st_c CURSOR FOR DELETE FROM st_t;"],
        setup: `${tables} BEGIN;`,
      },
      {
        form: "DECLARE name BINARY CURSOR",
        oneDocument: true,
        probes: ["DECLARE st_c BINARY CURSOR FOR SELECT a FROM st_t;"],
        reference: `${docs}sql-declare.html`,
        setup: `${tables} BEGIN;`,
      },
      {
        form: "DECLARE name { ASENSITIVE | INSENSITIVE } CURSOR",
        oneDocument: true,
        probes: [
          "DECLARE st_c ASENSITIVE CURSOR FOR SELECT a FROM st_t;",
          "DECLARE st_c INSENSITIVE CURSOR FOR SELECT a FROM st_t;",
        ],
        reference: `${docs}sql-declare.html`,
        rejects: ["DECLARE st_c ASENSITIVE INSENSITIVE CURSOR FOR SELECT a FROM st_t;"],
        setup: `${tables} BEGIN;`,
      },
      {
        form: "DECLARE name [ NO ] SCROLL CURSOR",
        oneDocument: true,
        probes: [
          "DECLARE st_c SCROLL CURSOR FOR SELECT a FROM st_t;",
          "DECLARE st_c NO SCROLL CURSOR FOR SELECT a FROM st_t;",
        ],
        reference: `${docs}sql-declare.html`,
        rejects: [
          "DECLARE st_c SCROLL NO SCROLL CURSOR FOR SELECT a FROM st_t;",
          "DECLARE st_c CURSOR SCROLL FOR SELECT a FROM st_t;",
        ],
        setup: `${tables} BEGIN;`,
      },
      {
        form: "DECLARE name CURSOR { WITH | WITHOUT } HOLD",
        oneDocument: true,
        probes: [
          "DECLARE st_c CURSOR WITH HOLD FOR SELECT a FROM st_t;",
          "DECLARE st_c CURSOR WITHOUT HOLD FOR SELECT a FROM st_t;",
        ],
        reference: `${docs}sql-declare.html`,
        rejects: ["DECLARE st_c CURSOR HOLD FOR SELECT a FROM st_t;"],
        setup: `${tables} BEGIN;`,
      },
      {
        form: "DECLARE with every option",
        oneDocument: true,
        probes: [
          "DECLARE st_c BINARY INSENSITIVE SCROLL CURSOR WITH HOLD FOR SELECT a FROM st_t;",
          "DECLARE st_c BINARY ASENSITIVE NO SCROLL CURSOR WITHOUT HOLD FOR SELECT a FROM st_t;",
        ],
        reference: `${docs}sql-declare.html`,
        setup: `${tables} BEGIN;`,
      },
      {
        form: "DECLARE … WITH HOLD outside a transaction block",
        probes: ["DECLARE st_h CURSOR WITH HOLD FOR SELECT a FROM st_t;"],
        reference: `${docs}sql-declare.html`,
        setup: tables,
      },
      {
        form: "FETCH cursor_name",
        oneDocument: true,
        probes: ["FETCH st_cur;", "FETCH FROM st_cur;", "FETCH IN st_cur;"],
        reference: fetch,
        rejects: ["FETCH;"],
        setup: cursorSetup,
      },
      {
        form: "FETCH { NEXT | PRIOR | FIRST | LAST } [ FROM | IN ] cursor_name",
        oneDocument: true,
        probes: [
          "FETCH NEXT FROM st_cur;",
          "FETCH NEXT st_cur;",
          "FETCH PRIOR FROM st_cur;",
          "FETCH FIRST FROM st_cur;",
          "FETCH LAST IN st_cur;",
        ],
        reference: fetch,
        rejects: ["FETCH NEXT PRIOR FROM st_cur;"],
        setup: cursorSetup,
      },
      {
        form: "FETCH { ABSOLUTE | RELATIVE } count",
        oneDocument: true,
        probes: [
          "FETCH ABSOLUTE 2 FROM st_cur;",
          "FETCH ABSOLUTE -1 FROM st_cur;",
          "FETCH RELATIVE 1 FROM st_cur;",
          "FETCH RELATIVE -1 IN st_cur;",
          "FETCH RELATIVE 0 st_cur;",
        ],
        reference: fetch,
        rejects: ["FETCH ABSOLUTE FROM st_cur;"],
        setup: cursorSetup,
      },
      {
        form: "FETCH count",
        oneDocument: true,
        probes: ["FETCH 2 FROM st_cur;", "FETCH -1 FROM st_cur;", "FETCH 2 st_cur;"],
        reference: fetch,
        setup: cursorSetup,
      },
      {
        form: "FETCH ALL",
        oneDocument: true,
        probes: ["FETCH ALL FROM st_cur;", "FETCH ALL st_cur;"],
        reference: fetch,
        setup: cursorSetup,
      },
      {
        form: "FETCH FORWARD [ count | ALL ]",
        oneDocument: true,
        probes: [
          "FETCH FORWARD FROM st_cur;",
          "FETCH FORWARD 2 FROM st_cur;",
          "FETCH FORWARD ALL IN st_cur;",
        ],
        reference: fetch,
        rejects: ["FETCH FORWARD BACKWARD FROM st_cur;"],
        setup: cursorSetup,
      },
      {
        form: "FETCH BACKWARD [ count | ALL ]",
        oneDocument: true,
        probes: [
          "FETCH BACKWARD FROM st_cur;",
          "FETCH BACKWARD 2 FROM st_cur;",
          "FETCH BACKWARD ALL IN st_cur;",
        ],
        reference: fetch,
        setup: cursorSetup,
      },
      {
        form: "MOVE cursor_name",
        oneDocument: true,
        probes: ["MOVE st_cur;", "MOVE FROM st_cur;", "MOVE IN st_cur;"],
        reference: move,
        setup: cursorSetup,
      },
      {
        form: "MOVE { NEXT | PRIOR | FIRST | LAST } [ FROM | IN ] cursor_name",
        oneDocument: true,
        probes: [
          "MOVE NEXT FROM st_cur;",
          "MOVE PRIOR FROM st_cur;",
          "MOVE FIRST IN st_cur;",
          "MOVE LAST st_cur;",
        ],
        reference: move,
        rejects: ["MOVE NEXT PRIOR FROM st_cur;"],
        setup: cursorSetup,
      },
      {
        form: "MOVE { ABSOLUTE | RELATIVE } count",
        oneDocument: true,
        probes: ["MOVE ABSOLUTE 2 FROM st_cur;", "MOVE RELATIVE -1 FROM st_cur;"],
        reference: move,
        setup: cursorSetup,
      },
      {
        form: "MOVE count",
        oneDocument: true,
        probes: ["MOVE 2 FROM st_cur;", "MOVE -1 IN st_cur;"],
        reference: move,
        setup: cursorSetup,
      },
      {
        form: "MOVE ALL",
        oneDocument: true,
        probes: ["MOVE ALL FROM st_cur;"],
        reference: move,
        setup: cursorSetup,
      },
      {
        form: "MOVE FORWARD [ count | ALL ]",
        oneDocument: true,
        probes: [
          "MOVE FORWARD FROM st_cur;",
          "MOVE FORWARD 2 FROM st_cur;",
          "MOVE FORWARD ALL FROM st_cur;",
        ],
        reference: move,
        setup: cursorSetup,
      },
      {
        form: "MOVE BACKWARD [ count | ALL ]",
        oneDocument: true,
        probes: [
          "MOVE BACKWARD FROM st_cur;",
          "MOVE BACKWARD 2 FROM st_cur;",
          "MOVE BACKWARD ALL FROM st_cur;",
        ],
        reference: move,
        setup: cursorSetup,
      },
      {
        form: "CLOSE { name | ALL }",
        oneDocument: true,
        probes: ["CLOSE st_cur;", "CLOSE ALL;"],
        reference: `${docs}sql-close.html`,
        rejects: ["CLOSE;", "CLOSE st_cur, st_cur;"],
        setup: cursorSetup,
      },
    ],
    title: "Cursors",
  },
  {
    items: [
      {
        form: "DO code",
        probes: ["DO $$BEGIN PERFORM 1; END$$;", "DO 'BEGIN NULL; END';"],
        reference: `${docs}sql-do.html`,
        rejects: ["DO;", "DO 'BEGIN NULL; END' 'BEGIN NULL; END';"],
      },
      {
        form: "DO LANGUAGE lang_name code",
        probes: ["DO LANGUAGE plpgsql $$BEGIN NULL; END$$;"],
        reference: `${docs}sql-do.html`,
        rejects: [
          "DO LANGUAGE plpgsql;",
          "DO LANGUAGE plpgsql 'BEGIN NULL; END' LANGUAGE plpgsql;",
        ],
      },
      {
        form: "DO code LANGUAGE lang_name",
        note: "Not in the Synopsis; the engine accepts LANGUAGE after the code.",
        probes: ["DO $$BEGIN NULL; END$$ LANGUAGE plpgsql;"],
        reference: `${docs}sql-do.html`,
      },
      {
        form: "CALL name ( [ argument ] [, ...] )",
        probes: [
          "CALL st_p();",
          "CALL st_p2(1);",
          "CALL public.st_p2(1);",
          "CALL st_p2(x => 1);",
          "CALL st_p3(1, NULL);",
        ],
        reference: `${docs}sql-call.html`,
        rejects: ["CALL st_p;", "CALL st_p2(1,);"],
        setup: `CREATE PROCEDURE st_p() LANGUAGE sql AS 'SELECT 1';
CREATE PROCEDURE st_p2(x integer) LANGUAGE sql AS 'SELECT x';
CREATE PROCEDURE st_p3(x integer, OUT y integer) LANGUAGE plpgsql AS $$BEGIN y := x; END$$;`,
      },
    ],
    title: "DO and CALL",
  },
  {
    items: [
      { form: "VACUUM", probes: ["VACUUM;"], reference: vacuum },
      {
        form: "VACUUM table_and_columns [, ...]",
        probes: ["VACUUM st_t;", "VACUUM st_t, st_u;", "VACUUM public.st_t;"],
        reference: vacuum,
        rejects: ["VACUUM st_t ();"],
        setup: tables,
      },
      {
        form: "VACUUM [ ONLY ] table_name [ * ]",
        probes: ["VACUUM ONLY st_t;", "VACUUM st_t *;"],
        reference: vacuum,
        setup: inherited,
      },
      {
        form: "VACUUM … table_name ( column_name [, ...] )",
        probes: ["VACUUM ANALYZE st_t (a);", "VACUUM (ANALYZE) st_t (a, b), st_u (c);"],
        reference: vacuum,
        setup: tables,
      },
      {
        form: "VACUUM [ FULL ] [ FREEZE ] [ VERBOSE ] [ ANALYZE ] (legacy syntax)",
        probes: [
          "VACUUM FULL;",
          "VACUUM FREEZE st_t;",
          "VACUUM VERBOSE st_t;",
          "VACUUM ANALYZE;",
          "VACUUM FULL FREEZE VERBOSE ANALYZE st_t;",
          "VACUUM FULL ANALYZE st_t (a);",
        ],
        reference: vacuum,
        rejects: [
          "VACUUM FULL (VERBOSE) st_t;",
          "VACUUM ANALYZE FULL st_t;",
          "VACUUM VERBOSE FULL st_t;",
        ],
        setup: tables,
      },
      {
        form: "VACUUM ( option [, ...] )",
        probes: [
          "VACUUM (VERBOSE) st_t;",
          "VACUUM (FULL, VERBOSE, ANALYZE) st_t;",
          "VACUUM (VERBOSE);",
        ],
        reference: vacuum,
        rejects: ["VACUUM (FULL) VERBOSE st_t;", "VACUUM () st_t;", "VACUUM (bogus) st_t;"],
        setup: tables,
      },
      {
        form: "VACUUM option VERBOSE [ boolean ]",
        probes: [
          "VACUUM (VERBOSE true) st_t;",
          "VACUUM (VERBOSE false) st_t;",
          "VACUUM (VERBOSE on) st_t;",
          "VACUUM (VERBOSE off) st_t;",
          "VACUUM (VERBOSE 1) st_t;",
          "VACUUM (VERBOSE 0) st_t;",
          "VACUUM (VERBOSE 'true') st_t;",
        ],
        reference: vacuum,
        setup: tables,
      },
      {
        form: "VACUUM option FULL [ boolean ]",
        probes: ["VACUUM (FULL) st_t;", "VACUUM (FULL false) st_t;"],
        reference: vacuum,
        setup: tables,
      },
      {
        form: "VACUUM option FREEZE [ boolean ]",
        probes: ["VACUUM (FREEZE) st_t;", "VACUUM (FREEZE true) st_t;"],
        reference: vacuum,
        setup: tables,
      },
      {
        form: "VACUUM option ANALYZE [ boolean ]",
        probes: ["VACUUM (ANALYZE) st_t;", "VACUUM (ANALYZE false) st_t;"],
        reference: vacuum,
        setup: tables,
      },
      {
        form: "VACUUM option DISABLE_PAGE_SKIPPING [ boolean ]",
        probes: [
          "VACUUM (DISABLE_PAGE_SKIPPING) st_t;",
          "VACUUM (DISABLE_PAGE_SKIPPING false) st_t;",
        ],
        reference: vacuum,
        setup: tables,
      },
      {
        form: "VACUUM option SKIP_LOCKED [ boolean ]",
        probes: ["VACUUM (SKIP_LOCKED) st_t;", "VACUUM (SKIP_LOCKED true) st_t;"],
        reference: vacuum,
        setup: tables,
      },
      {
        form: "VACUUM option INDEX_CLEANUP { AUTO | ON | OFF }",
        probes: [
          "VACUUM (INDEX_CLEANUP AUTO) st_t;",
          "VACUUM (INDEX_CLEANUP ON) st_t;",
          "VACUUM (INDEX_CLEANUP OFF) st_t;",
          "VACUUM (INDEX_CLEANUP) st_t;",
        ],
        reference: vacuum,
        setup: tables,
      },
      {
        form: "VACUUM option PROCESS_MAIN [ boolean ]",
        probes: ["VACUUM (PROCESS_MAIN) st_t;", "VACUUM (PROCESS_MAIN false) st_t;"],
        reference: vacuum,
        setup: tables,
      },
      {
        form: "VACUUM option PROCESS_TOAST [ boolean ]",
        probes: ["VACUUM (PROCESS_TOAST) st_t;", "VACUUM (PROCESS_TOAST false) st_t;"],
        reference: vacuum,
        setup: tables,
      },
      {
        form: "VACUUM option TRUNCATE [ boolean ]",
        probes: ["VACUUM (TRUNCATE) st_t;", "VACUUM (TRUNCATE false) st_t;"],
        reference: vacuum,
        setup: tables,
      },
      {
        form: "VACUUM option PARALLEL integer",
        probes: ["VACUUM (PARALLEL 2) st_t;", "VACUUM (PARALLEL 0) st_t;"],
        reference: vacuum,
        setup: tables,
      },
      {
        form: "VACUUM option SKIP_DATABASE_STATS [ boolean ]",
        probes: ["VACUUM (SKIP_DATABASE_STATS) st_t;", "VACUUM (SKIP_DATABASE_STATS false) st_t;"],
        reference: vacuum,
        setup: tables,
      },
      {
        form: "VACUUM option ONLY_DATABASE_STATS [ boolean ]",
        probes: ["VACUUM (ONLY_DATABASE_STATS);", "VACUUM (ONLY_DATABASE_STATS true, VERBOSE);"],
        reference: vacuum,
      },
      {
        form: "VACUUM option BUFFER_USAGE_LIMIT size",
        probes: [
          "VACUUM (BUFFER_USAGE_LIMIT '256kB') st_t;",
          "VACUUM (BUFFER_USAGE_LIMIT 512) st_t;",
          "VACUUM (BUFFER_USAGE_LIMIT 0) st_t;",
        ],
        reference: vacuum,
        setup: tables,
      },
      { form: "ANALYZE", probes: ["ANALYZE;"], reference: analyze },
      {
        form: "ANALYZE table_and_columns [, ...]",
        probes: [
          "ANALYZE st_t;",
          "ANALYZE st_t (a);",
          "ANALYZE st_t (a, b), st_u;",
          "ANALYZE public.st_t;",
        ],
        reference: analyze,
        setup: tables,
      },
      {
        form: "ANALYZE [ ONLY ] table_name [ * ]",
        probes: ["ANALYZE ONLY st_t;", "ANALYZE st_t *;"],
        reference: analyze,
        setup: inherited,
      },
      {
        form: "ANALYZE VERBOSE (legacy syntax)",
        probes: ["ANALYZE VERBOSE;", "ANALYZE VERBOSE st_t (a);"],
        reference: analyze,
        setup: tables,
      },
      {
        form: "ANALYSE (alternative spelling)",
        note: "Not in the Synopsis; ANALYSE is a reserved keyword the engine accepts for ANALYZE.",
        probes: [
          "ANALYSE;",
          "ANALYSE st_t;",
          "ANALYSE VERBOSE st_t;",
          "ANALYSE (VERBOSE) st_t;",
          "VACUUM ANALYSE st_t;",
          "VACUUM (ANALYSE) st_t;",
        ],
        reference: analyze,
        setup: tables,
      },
      {
        form: "ANALYZE ( option [, ...] )",
        probes: [
          "ANALYZE (VERBOSE) st_t;",
          "ANALYZE (VERBOSE false) st_t;",
          "ANALYZE (SKIP_LOCKED) st_t;",
          "ANALYZE (SKIP_LOCKED true, VERBOSE) st_t;",
          "ANALYZE (BUFFER_USAGE_LIMIT '1MB') st_t;",
          "ANALYZE (VERBOSE);",
        ],
        reference: analyze,
        rejects: ["ANALYZE VERBOSE (SKIP_LOCKED) st_t;", "ANALYZE (FULL) st_t;"],
        setup: tables,
      },
    ],
    title: "Maintenance: VACUUM and ANALYZE",
  },
  {
    items: [
      {
        form: "CLUSTER table_name USING index_name",
        probes: ["CLUSTER st_t USING st_t_a;", "CLUSTER public.st_t USING st_t_a;"],
        reference: cluster,
        rejects: ["CLUSTER st_t USING;"],
        setup: indexed,
      },
      {
        form: "CLUSTER table_name",
        probes: ["CLUSTER st_t;"],
        reference: cluster,
        setup: `${indexed} ALTER TABLE st_t CLUSTER ON st_t_a;`,
      },
      {
        form: "CLUSTER (all previously clustered tables)",
        probes: ["CLUSTER;"],
        reference: cluster,
        setup: `${indexed} ALTER TABLE st_t CLUSTER ON st_t_a;`,
      },
      {
        form: "CLUSTER VERBOSE (legacy syntax)",
        probes: ["CLUSTER VERBOSE st_t USING st_t_a;", "CLUSTER VERBOSE;", "CLUSTER VERBOSE st_t;"],
        reference: cluster,
        setup: `${indexed} ALTER TABLE st_t CLUSTER ON st_t_a;`,
      },
      {
        form: "CLUSTER ( option [, ...] )",
        probes: [
          "CLUSTER (VERBOSE) st_t USING st_t_a;",
          "CLUSTER (VERBOSE false) st_t;",
          "CLUSTER (VERBOSE);",
        ],
        reference: cluster,
        setup: `${indexed} ALTER TABLE st_t CLUSTER ON st_t_a;`,
      },
      {
        form: "CLUSTER index_name ON table_name (pre-8.3 syntax)",
        probes: ["CLUSTER st_t_a ON st_t;"],
        reference: cluster,
        rejects: ["CLUSTER (VERBOSE) st_t_a ON st_t;"],
        setup: indexed,
      },
      {
        form: "REINDEX INDEX name",
        probes: ["REINDEX INDEX st_t_a;", "REINDEX INDEX public.st_t_a;"],
        reference: reindex,
        setup: indexed,
      },
      {
        form: "REINDEX TABLE name",
        probes: ["REINDEX TABLE st_t;"],
        reference: reindex,
        rejects: ["REINDEX st_t;", "REINDEX TABLE;", "REINDEX TABLE st_t, st_t;"],
        setup: indexed,
      },
      {
        form: "REINDEX SCHEMA name",
        probes: ["REINDEX SCHEMA public;"],
        reference: reindex,
        setup: indexed,
      },
      {
        form: "REINDEX DATABASE [ name ]",
        probes: ["REINDEX DATABASE;", "REINDEX DATABASE uncutsql_syntax_probe;"],
        reference: reindex,
        setup: indexed,
      },
      {
        form: "REINDEX SYSTEM [ name ]",
        probes: ["REINDEX SYSTEM;", "REINDEX SYSTEM uncutsql_syntax_probe;"],
        reference: reindex,
      },
      {
        form: "REINDEX … CONCURRENTLY name",
        probes: [
          "REINDEX INDEX CONCURRENTLY st_t_a;",
          "REINDEX TABLE CONCURRENTLY st_t;",
          "REINDEX SCHEMA CONCURRENTLY public;",
          "REINDEX DATABASE CONCURRENTLY;",
          "REINDEX DATABASE CONCURRENTLY uncutsql_syntax_probe;",
        ],
        reference: reindex,
        rejects: ["REINDEX CONCURRENTLY TABLE st_t;"],
        setup: indexed,
      },
      {
        form: "REINDEX option CONCURRENTLY [ boolean ]",
        probes: [
          "REINDEX (CONCURRENTLY) TABLE st_t;",
          "REINDEX (CONCURRENTLY false) INDEX st_t_a;",
        ],
        reference: reindex,
        setup: indexed,
      },
      {
        form: "REINDEX option TABLESPACE new_tablespace",
        probes: [
          "REINDEX (TABLESPACE pg_default) TABLE st_t;",
          "REINDEX (TABLESPACE pg_default) INDEX st_t_a;",
        ],
        reference: reindex,
        setup: indexed,
      },
      {
        form: "REINDEX option VERBOSE [ boolean ]",
        probes: [
          "REINDEX (VERBOSE) TABLE st_t;",
          "REINDEX (VERBOSE false) INDEX st_t_a;",
          "REINDEX (VERBOSE, TABLESPACE pg_default, CONCURRENTLY) TABLE st_t;",
          "REINDEX (VERBOSE) SYSTEM;",
        ],
        reference: reindex,
        rejects: ["REINDEX (bogus) TABLE st_t;"],
        setup: indexed,
      },
      {
        form: "CHECKPOINT",
        probes: ["CHECKPOINT;"],
        reference: `${docs}sql-checkpoint.html`,
        rejects: ["CHECKPOINT st_t;"],
      },
    ],
    title: "Maintenance: CLUSTER, REINDEX, CHECKPOINT",
  },
  {
    items: [
      {
        form: "EXPLAIN statement",
        oneDocument: true,
        probes: [
          "EXPLAIN SELECT a FROM st_t;",
          "EXPLAIN VALUES (1);",
          "EXPLAIN TABLE st_t;",
          "EXPLAIN INSERT INTO st_t VALUES (1, 'x');",
          "EXPLAIN UPDATE st_t SET b = 'z';",
          "EXPLAIN DELETE FROM st_t;",
          "EXPLAIN MERGE INTO st_t USING st_u ON st_t.a = st_u.a WHEN MATCHED THEN DELETE;",
          "EXPLAIN WITH w AS (SELECT a FROM st_t) SELECT a FROM w;",
          "EXPLAIN CREATE TABLE st_new AS SELECT a FROM st_t;",
          "EXPLAIN CREATE MATERIALIZED VIEW st_mv AS SELECT a FROM st_t;",
          "EXPLAIN DECLARE st_c CURSOR FOR SELECT a FROM st_t;",
          "EXPLAIN EXECUTE st_q;",
        ],
        reference: explain,
        rejects: ["EXPLAIN VACUUM;", "EXPLAIN CREATE TABLE st_new (a integer);", "EXPLAIN;"],
        setup: `${tables} PREPARE st_q AS SELECT a FROM st_t;`,
      },
      {
        form: "EXPLAIN [ ANALYZE ] [ VERBOSE ] statement (legacy syntax)",
        probes: [
          "EXPLAIN ANALYZE SELECT a FROM st_t;",
          "EXPLAIN VERBOSE SELECT a FROM st_t;",
          "EXPLAIN ANALYZE VERBOSE SELECT a FROM st_t;",
        ],
        reference: explain,
        rejects: [
          "EXPLAIN ANALYZE (VERBOSE) SELECT a FROM st_t;",
          "EXPLAIN VERBOSE ANALYZE SELECT a FROM st_t;",
          "EXPLAIN (VERBOSE) ANALYZE SELECT a FROM st_t;",
        ],
        setup: tables,
      },
      {
        form: "EXPLAIN ANALYSE (alternative spelling)",
        note: "Not in the Synopsis; ANALYSE is a reserved keyword the engine accepts for ANALYZE.",
        probes: [
          "EXPLAIN ANALYSE SELECT a FROM st_t;",
          "EXPLAIN ANALYSE VERBOSE SELECT a FROM st_t;",
          "EXPLAIN (ANALYSE) SELECT a FROM st_t;",
        ],
        reference: explain,
        setup: tables,
      },
      {
        form: "EXPLAIN ( option [, ...] ) statement",
        probes: [
          "EXPLAIN (ANALYZE, VERBOSE, BUFFERS, FORMAT JSON) SELECT a FROM st_t;",
          "EXPLAIN (COSTS false) SELECT a FROM st_t;",
        ],
        reference: explain,
        rejects: ["EXPLAIN () SELECT a FROM st_t;", "EXPLAIN (bogus) SELECT a FROM st_t;"],
        setup: tables,
      },
      {
        form: "EXPLAIN option ANALYZE [ boolean ]",
        probes: [
          "EXPLAIN (ANALYZE) SELECT a FROM st_t;",
          "EXPLAIN (ANALYZE true) SELECT a FROM st_t;",
          "EXPLAIN (ANALYZE off) SELECT a FROM st_t;",
        ],
        reference: explain,
        setup: tables,
      },
      {
        form: "EXPLAIN option VERBOSE [ boolean ]",
        probes: [
          "EXPLAIN (VERBOSE) SELECT a FROM st_t;",
          "EXPLAIN (VERBOSE false) SELECT a FROM st_t;",
        ],
        reference: explain,
        setup: tables,
      },
      {
        form: "EXPLAIN option COSTS [ boolean ]",
        probes: ["EXPLAIN (COSTS) SELECT a FROM st_t;", "EXPLAIN (COSTS off) SELECT a FROM st_t;"],
        reference: explain,
        setup: tables,
      },
      {
        form: "EXPLAIN option SETTINGS [ boolean ]",
        probes: [
          "EXPLAIN (SETTINGS) SELECT a FROM st_t;",
          "EXPLAIN (SETTINGS false) SELECT a FROM st_t;",
        ],
        reference: explain,
        setup: tables,
      },
      {
        form: "EXPLAIN option GENERIC_PLAN [ boolean ]",
        probes: [
          "EXPLAIN (GENERIC_PLAN) SELECT a FROM st_t WHERE a = $1;",
          "EXPLAIN (GENERIC_PLAN true) SELECT a FROM st_t WHERE a = $1;",
        ],
        reference: explain,
        setup: tables,
      },
      {
        form: "EXPLAIN option BUFFERS [ boolean ]",
        probes: [
          "EXPLAIN (BUFFERS) SELECT a FROM st_t;",
          "EXPLAIN (BUFFERS false) SELECT a FROM st_t;",
        ],
        reference: explain,
        setup: tables,
      },
      {
        form: "EXPLAIN option SERIALIZE [ { NONE | TEXT | BINARY } ]",
        probes: [
          "EXPLAIN (ANALYZE, SERIALIZE) SELECT a FROM st_t;",
          "EXPLAIN (ANALYZE, SERIALIZE NONE) SELECT a FROM st_t;",
          "EXPLAIN (ANALYZE, SERIALIZE TEXT) SELECT a FROM st_t;",
          "EXPLAIN (ANALYZE, SERIALIZE BINARY) SELECT a FROM st_t;",
        ],
        reference: explain,
        setup: tables,
      },
      {
        form: "EXPLAIN option WAL [ boolean ]",
        probes: [
          "EXPLAIN (ANALYZE, WAL) SELECT a FROM st_t;",
          "EXPLAIN (ANALYZE, WAL false) SELECT a FROM st_t;",
        ],
        reference: explain,
        setup: tables,
      },
      {
        form: "EXPLAIN option TIMING [ boolean ]",
        probes: [
          "EXPLAIN (ANALYZE, TIMING) SELECT a FROM st_t;",
          "EXPLAIN (ANALYZE, TIMING off) SELECT a FROM st_t;",
        ],
        reference: explain,
        setup: tables,
      },
      {
        form: "EXPLAIN option SUMMARY [ boolean ]",
        probes: [
          "EXPLAIN (SUMMARY) SELECT a FROM st_t;",
          "EXPLAIN (SUMMARY false) SELECT a FROM st_t;",
        ],
        reference: explain,
        setup: tables,
      },
      {
        form: "EXPLAIN option MEMORY [ boolean ]",
        probes: [
          "EXPLAIN (MEMORY) SELECT a FROM st_t;",
          "EXPLAIN (MEMORY false) SELECT a FROM st_t;",
        ],
        reference: explain,
        setup: tables,
      },
      {
        form: "EXPLAIN option FORMAT { TEXT | XML | JSON | YAML }",
        probes: [
          "EXPLAIN (FORMAT TEXT) SELECT a FROM st_t;",
          "EXPLAIN (FORMAT XML) SELECT a FROM st_t;",
          "EXPLAIN (FORMAT JSON) SELECT a FROM st_t;",
          "EXPLAIN (FORMAT YAML) SELECT a FROM st_t;",
        ],
        reference: explain,
        rejects: ["EXPLAIN (FORMAT csv) SELECT a FROM st_t;"],
        setup: tables,
      },
    ],
    title: "EXPLAIN",
  },
  {
    items: [
      {
        form: "LOCK [ TABLE ] name",
        oneDocument: true,
        probes: ["LOCK st_t;", "LOCK TABLE st_t;", "LOCK TABLE public.st_t;"],
        reference: lock,
        rejects: ["LOCK TABLE;"],
        setup: `${tables} BEGIN;`,
      },
      {
        form: "LOCK [ TABLE ] [ ONLY ] name [ * ]",
        oneDocument: true,
        probes: ["LOCK TABLE ONLY st_t;", "LOCK st_t *;", "LOCK ONLY st_t;"],
        reference: lock,
        setup: `${inherited} BEGIN;`,
      },
      {
        form: "LOCK name [, ...]",
        oneDocument: true,
        probes: ["LOCK TABLE st_t, st_u;", "LOCK st_t, ONLY st_u;"],
        reference: lock,
        setup: `${tables} BEGIN;`,
      },
      {
        form: "LOCK … IN lockmode MODE",
        oneDocument: true,
        probes: [
          "LOCK TABLE st_t IN ACCESS SHARE MODE;",
          "LOCK TABLE st_t IN ROW SHARE MODE;",
          "LOCK TABLE st_t IN ROW EXCLUSIVE MODE;",
          "LOCK TABLE st_t IN SHARE UPDATE EXCLUSIVE MODE;",
          "LOCK TABLE st_t IN SHARE MODE;",
          "LOCK TABLE st_t IN SHARE ROW EXCLUSIVE MODE;",
          "LOCK TABLE st_t IN EXCLUSIVE MODE;",
          "LOCK TABLE st_t IN ACCESS EXCLUSIVE MODE;",
        ],
        reference: lock,
        rejects: ["LOCK st_t IN ROW MODE;", "LOCK st_t IN SHARE;", "LOCK st_t IN UPDATE MODE;"],
        setup: `${tables} BEGIN;`,
      },
      {
        form: "LOCK … NOWAIT",
        oneDocument: true,
        probes: ["LOCK TABLE st_t NOWAIT;", "LOCK TABLE st_t IN SHARE MODE NOWAIT;"],
        reference: lock,
        rejects: ["LOCK st_t NOWAIT IN SHARE MODE;"],
        setup: `${tables} BEGIN;`,
      },
      {
        form: "REFRESH MATERIALIZED VIEW name",
        probes: ["REFRESH MATERIALIZED VIEW st_mv;", "REFRESH MATERIALIZED VIEW public.st_mv;"],
        reference: `${docs}sql-refreshmaterializedview.html`,
        setup: `${rows} CREATE MATERIALIZED VIEW st_mv AS SELECT a FROM st_t;`,
      },
      {
        form: "REFRESH MATERIALIZED VIEW CONCURRENTLY name",
        probes: [
          "REFRESH MATERIALIZED VIEW CONCURRENTLY st_mv;",
          "REFRESH MATERIALIZED VIEW CONCURRENTLY st_mv WITH DATA;",
        ],
        reference: `${docs}sql-refreshmaterializedview.html`,
        rejects: [
          "REFRESH MATERIALIZED VIEW CONCURRENTLY st_mv WITH NO DATA;",
          "REFRESH MATERIALIZED VIEW WITH NO DATA CONCURRENTLY st_mv;",
        ],
        setup: `${rows} CREATE MATERIALIZED VIEW st_mv AS SELECT a FROM st_t; CREATE UNIQUE INDEX st_mv_a ON st_mv (a);`,
      },
      {
        form: "REFRESH MATERIALIZED VIEW … WITH [ NO ] DATA",
        probes: [
          "REFRESH MATERIALIZED VIEW st_mv WITH DATA;",
          "REFRESH MATERIALIZED VIEW st_mv WITH NO DATA;",
        ],
        reference: `${docs}sql-refreshmaterializedview.html`,
        rejects: [
          "REFRESH MATERIALIZED VIEW st_mv WITH;",
          "REFRESH MATERIALIZED VIEW st_mv NO DATA;",
          "REFRESH MATERIALIZED VIEW st_mv, st_mv;",
        ],
        setup: `${rows} CREATE MATERIALIZED VIEW st_mv AS SELECT a FROM st_t;`,
      },
    ],
    title: "LOCK and REFRESH MATERIALIZED VIEW",
  },
];
