// MySQL 8.4 queries and data statements, form by form from each command's Synopsis in the MySQL
// 8.4 Reference Manual: SELECT (select list and modifiers, FROM items, joins, WHERE/GROUP BY/
// HAVING/WINDOW, set operations, ORDER BY and LIMIT, locking clauses), WITH, SELECT ... INTO
// variables, optimizer hints, INSERT, REPLACE, UPDATE, DELETE, TRUNCATE and CREATE TABLE ...
// SELECT. Probes are top-level statements, not view bodies: MYQ measures the parsing of the
// statements themselves. Object names are lower case and start with `cov_`; every setup runs on
// the engine only and is replayed by the analyzer when it parses. Setups stick to CREATE TABLE
// and CREATE VIEW, which the dialect parses today, so a probe is never hidden behind an
// unparsable setup — except the PARTITION (...) probes, whose partitioned-table setup the tables
// roadmap (ADR 0067) owns and which therefore read blocked by setup until it lands. Not probed
// here, per the roadmap's scope lines: INTO OUTFILE/DUMPFILE and LOAD DATA (operational, ADR
// 0072), INTO local variables in routines (schema objects, ADR 0069), OVER and JSON_TABLE (types
// and expressions, ADR 0068) and executable comments /*! ... */ (lexical structure, ADR 0068).
// The ? placeholders of LIMIT are probed through PREPARE, whose own statement form belongs to
// the prepared-statements section (ADR 0072). Rejection probes are demanded by MSC-04 or
// documented as refusals in the manual pages cited. The native run on the pinned 8.4.13.1 server
// accepted every positive probe and refused every rejection probe, with zero engine failures; the
// double-quoted QB_NAME form stays an explicit reserve (see its note).
import type { Section } from "../../src/catalog.ts";
import { doc, item } from "./setup.ts";

/** Two tables that share column a, for the probes that join or set-operate them. */
const twoTables = `CREATE TABLE cov_t (a INT, b VARCHAR(20));
CREATE TABLE cov_u (a INT, c INT);`;

/** A third table for the probes that parenthesize a list of table references. */
const threeTables = `${twoTables}
CREATE TABLE cov_s (a INT, d INT);`;

/** Tables with primary keys and named secondary indexes, for index hints and index-level hints. */
const indexedTables = `CREATE TABLE cov_t (a INT PRIMARY KEY, b INT, INDEX cov_idx (b), INDEX cov_idx2 (a, b), INDEX cov_other (a));
CREATE TABLE cov_u (a INT PRIMARY KEY, c INT, INDEX cov_u_idx (c));`;

/** Write targets with defaults, a generated column and unique keys, plus a source table. */
const dmlTables = `CREATE TABLE cov_t (a INT PRIMARY KEY, b INT DEFAULT 5, c INT DEFAULT 0, d INT AS (a + 1) STORED, UNIQUE KEY cov_uq (c));
CREATE TABLE cov_u (a INT, b INT, c INT);`;

/** A table whose every column has a default, for the empty-row INSERT under strict sql_mode. */
const defaultedTable = "CREATE TABLE cov_e (a INT DEFAULT 1, b INT DEFAULT 2);";

/**
 * A RANGE-partitioned table plus a plain one, for the PARTITION (...) selection probes and their
 * rejections. The dialect does not parse PARTITION BY yet, so these items read blocked by setup
 * until the tables roadmap (ADR 0067) lands.
 */
const partitionedTables = `CREATE TABLE cov_t (a INT) PARTITION BY RANGE (a) (
  PARTITION cov_p0 VALUES LESS THAN (10),
  PARTITION cov_p1 VALUES LESS THAN MAXVALUE
);
CREATE TABLE cov_u (a INT);`;

/** Two tables that share columns a and b, for the multi-column USING probes. */
const usingTables = `CREATE TABLE cov_t (a INT, b INT);
CREATE TABLE cov_u (a INT, b INT);`;

export const querySections: Section[] = [
  {
    items: [
      item(
        "SELECT select_expr [, select_expr] ... [FROM table_references]",
        doc("select"),
        ["SELECT a FROM cov_t;", "SELECT a, b FROM cov_t;"],
        { setup: twoTables },
      ),
      item("SELECT without FROM", doc("select"), ["SELECT 1 + 1;", "SELECT 1 + 1, 2 * 3;"], {
        note: "SELECT can retrieve rows computed without reference to any table (select.html).",
      }),
      item("SELECT ... FROM DUAL", doc("select"), ["SELECT 1 + 1 FROM DUAL;"], {
        note: "DUAL is a dummy table name for situations where no tables are referenced; MySQL does not require FROM DUAL (select.html).",
      }),
      item(
        "( query_expression ) at top level",
        doc("set-operations"),
        ["(SELECT a FROM cov_t);", "((SELECT a FROM cov_t));"],
        {
          note: "query_primary can be a parenthesized query_expression_body (set-operations.html).",
          setup: twoTables,
        },
      ),
      item(
        "TABLE tbl_name [ORDER BY column_name] [LIMIT number [OFFSET number]]",
        doc("table"),
        [
          "TABLE cov_t;",
          "TABLE cov_t ORDER BY a;",
          "TABLE cov_t LIMIT 1;",
          "TABLE cov_t LIMIT 1 OFFSET 1;",
        ],
        {
          note: "TABLE returns the rows and columns of the named table like SELECT * FROM t; its ORDER BY and LIMIT work as they do with SELECT (table.html).",
          setup: twoTables,
        },
      ),
      item(
        "VALUES row_constructor_list [ORDER BY column_designator] [LIMIT number]",
        doc("values"),
        [
          "VALUES ROW(1, -2, 3);",
          "VALUES ROW(1, -2, 3), ROW(5, 7, 9);",
          "VALUES ROW(1, -2, 3), ROW(5, 7, 9) ORDER BY column_1;",
          "VALUES ROW(1, 2) ORDER BY 1;",
          "VALUES ROW(1, 2) LIMIT 1;",
        ],
        {
          note: "VALUES is a standalone table value constructor whose columns are named column_0, column_1, ... (values.html). ORDER BY takes both the implicit column name (the manual's example) and a positional designator — both the named and positional forms are native-confirmed on the pinned 8.4.13.1 server. ROW() cannot be empty and DEFAULT is not supported in VALUES.",
        },
      ),
    ],
    title: "Query statements",
  },
  {
    items: [
      item("SELECT *", doc("select"), ["SELECT * FROM cov_t;"], { setup: twoTables }),
      item(
        "SELECT tbl_name.*",
        doc("select"),
        ["SELECT cov_t.* FROM cov_t;", "SELECT cov_t.*, cov_u.* FROM cov_t, cov_u;"],
        { setup: twoTables },
      ),
      item(
        "select_expr [AS] alias",
        doc("select"),
        ["SELECT a AS cov_x FROM cov_t;", "SELECT a cov_x FROM cov_t;"],
        {
          note: "AS is optional when aliasing a select_expr with an identifier (select.html).",
          setup: twoTables,
        },
      ),
      item("ALL", doc("select"), ["SELECT ALL a FROM cov_t;"], {
        note: "ALL is the default; specifying both ALL and DISTINCT is an error (select.html) — native-confirmed refusal on the pinned 8.4.13.1 server.",
        rejects: ["SELECT ALL DISTINCT a FROM cov_t;"],
        setup: twoTables,
      }),
      item(
        "DISTINCT",
        doc("select"),
        ["SELECT DISTINCT a FROM cov_t;", "SELECT DISTINCT a, b FROM cov_t;"],
        { setup: twoTables },
      ),
      item("DISTINCTROW", doc("select"), ["SELECT DISTINCTROW a FROM cov_t;"], {
        note: "DISTINCTROW is a synonym for DISTINCT (select.html).",
        setup: twoTables,
      }),
      item(
        "HIGH_PRIORITY",
        doc("select"),
        [
          "SELECT HIGH_PRIORITY a FROM cov_t;",
          "SELECT HIGH_PRIORITY a FROM cov_t UNION SELECT a FROM cov_u;",
        ],
        {
          note: "HIGH_PRIORITY in the first SELECT of a set operation has no effect but is accepted; in any subsequent SELECT it produces a syntax error (set-operations.html) — native-confirmed refusal on the pinned 8.4.13.1 server. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          rejects: ["SELECT a FROM cov_t UNION SELECT HIGH_PRIORITY a FROM cov_u;"],
          setup: twoTables,
        },
      ),
      item(
        "STRAIGHT_JOIN (select modifier)",
        doc("select"),
        ["SELECT STRAIGHT_JOIN cov_t.a FROM cov_t, cov_u WHERE cov_t.a = cov_u.a;"],
        {
          note: "As a select modifier STRAIGHT_JOIN forces the optimizer to join the tables in the order they are listed in the FROM clause (select.html); as a join operator it is measured in Query: joins.",
          setup: twoTables,
        },
      ),
      item(
        "SQL_SMALL_RESULT",
        doc("select"),
        ["SELECT SQL_SMALL_RESULT a FROM cov_t GROUP BY a;"],
        {
          note: "SQL_SMALL_RESULT and SQL_BIG_RESULT are used with GROUP BY or DISTINCT (select.html).",
          setup: twoTables,
        },
      ),
      item("SQL_BIG_RESULT", doc("select"), ["SELECT SQL_BIG_RESULT a FROM cov_t GROUP BY a;"], {
        setup: twoTables,
      }),
      item("SQL_BUFFER_RESULT", doc("select"), ["SELECT SQL_BUFFER_RESULT a FROM cov_t;"], {
        note: "Only for top-level SELECT statements, not for subqueries or following UNION (select.html).",
        setup: twoTables,
      }),
      item("SQL_NO_CACHE", doc("select"), ["SELECT SQL_NO_CACHE a FROM cov_t;"], {
        note: "Deprecated and without effect since the query cache was removed in MySQL 8.4, but still accepted (select.html). SQL_CACHE was removed with the cache and the engine refuses it — the rejection probe demanded by MSC-04 is a native-confirmed refusal on the pinned 8.4.13.1 server.",
        rejects: ["SELECT SQL_CACHE a FROM cov_t;"],
        setup: twoTables,
      }),
      item(
        "SQL_CALC_FOUND_ROWS",
        doc("select"),
        ["SELECT SQL_CALC_FOUND_ROWS a FROM cov_t LIMIT 1;"],
        {
          note: "Deprecated (select.html) but still accepted in 8.4, as the syntax-coverage roadmap lists it among the deprecated forms the engine still runs.",
          setup: twoTables,
        },
      ),
    ],
    title: "Query: select list and modifiers",
  },
  {
    items: [
      item(
        "tbl_name [[AS] alias]",
        doc("join"),
        ["SELECT cov_x.a FROM cov_t AS cov_x;", "SELECT cov_x.a FROM cov_t cov_x;"],
        {
          note: "A table reference can be aliased with or without AS (join.html). An alias masks the table name, so the probes qualify the column with the alias — the first native run refused the base-name form with Unknown column 'cov_t.a'. The corrected texts are native-confirmed on the pinned 8.4.13.1 server.",
          setup: twoTables,
        },
      ),
      item(
        "db_name.tbl_name[.col_name]",
        doc("identifier-qualifiers"),
        ["SELECT a FROM cov_db.cov_t;", "SELECT cov_db.cov_t.a FROM cov_t;"],
        {
          note: "The native check's probe database cov_db is the session's default database, so cov_db.cov_t is the same table as cov_t; a column can also be qualified as db_name.tbl_name.col_name (select.html, Identifier Qualifiers). The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: twoTables,
        },
      ),
      item(
        "table_subquery [AS] alias [(col_list)] (derived table)",
        doc("join"),
        [
          "SELECT cov_d.a FROM (SELECT a FROM cov_t) AS cov_d;",
          "SELECT cov_d.a FROM (SELECT a FROM cov_t) cov_d;",
          "SELECT cov_d.x FROM (SELECT a FROM cov_t) AS cov_d (x);",
          "SELECT * FROM (SELECT 1, 2, 3) AS cov_d;",
        ],
        {
          note: "A derived table must include an alias — AS before it is optional (join.html) — and may optionally rename its columns; the missing alias is refused (error 1248 per ADR 0066) — native-confirmed refusal on the pinned 8.4.13.1 server. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          rejects: ["SELECT * FROM (SELECT 1, 2, 3);"],
          setup: twoTables,
        },
      ),
      item(
        "LATERAL table_subquery [AS] alias",
        doc("lateral-derived-tables"),
        [
          "SELECT cov_t.a, cov_d.x FROM cov_t, LATERAL (SELECT cov_t.a + 1 AS x) AS cov_d;",
          "SELECT cov_t.a, cov_d.x FROM cov_t, LATERAL (SELECT cov_t.a + 1 AS x) cov_d;",
          "SELECT cov_t.a, cov_d.x FROM cov_t INNER JOIN LATERAL (SELECT cov_t.a + 1 AS x) AS cov_d ON TRUE;",
        ],
        {
          note: "A lateral derived table may refer to columns of the tables before it in the same FROM clause, in a comma list or in an INNER/CROSS/LEFT join (lateral-derived-tables.html); AS before its alias is optional (join.html). The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: twoTables,
        },
      ),
      item(
        "( VALUES row_constructor_list ) [AS] alias [(col_list)]",
        doc("create-table-select"),
        [
          "SELECT cov_v.column_0 FROM (VALUES ROW(1, 2), ROW(3, 4)) AS cov_v;",
          "SELECT cov_v.x FROM (VALUES ROW(1, 2)) AS cov_v (x, y);",
        ],
        {
          note: "MYQ-03 lists (VALUES ROW ...) AS v (...); create-table-select.html shows the same shape inside CREATE TABLE ... SELECT. The column alias list must match the row width — the first native run refused the one-alias form with different column counts. Both probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: twoTables,
        },
      ),
      item(
        "table_reference [, table_reference] ... (comma list)",
        doc("join"),
        ["SELECT cov_t.a, cov_u.c FROM cov_t, cov_u;", "SELECT cov_t.a FROM cov_t, cov_u, cov_s;"],
        {
          note: "The comma binds more loosely than JOIN; INNER JOIN and comma are semantically equivalent in the absence of a join condition (join.html).",
          setup: threeTables,
        },
      ),
      item(
        "( table_references ) (parenthesized list)",
        doc("join"),
        [
          "SELECT cov_t.a FROM (cov_t, cov_u);",
          "SELECT cov_t.a FROM cov_s JOIN (cov_t, cov_u) ON cov_s.a = cov_t.a;",
        ],
        {
          note: "MySQL extends table_factor to a parenthesized list of table references, which standard SQL does not accept (join.html) — native-confirmed on the pinned 8.4.13.1 server.",
          setup: threeTables,
        },
      ),
      item(
        "USE {INDEX | KEY} [FOR {JOIN | ORDER BY | GROUP BY}] ([index_list])",
        doc("index-hints"),
        [
          "SELECT a FROM cov_t USE INDEX (cov_idx);",
          "SELECT a FROM cov_t USE KEY (cov_idx);",
          "SELECT a FROM cov_t USE INDEX FOR JOIN (cov_idx);",
          "SELECT a FROM cov_t USE INDEX FOR ORDER BY (cov_idx);",
          "SELECT a FROM cov_t USE INDEX FOR GROUP BY (cov_idx);",
          "SELECT a FROM cov_t USE INDEX (cov_idx, cov_idx2);",
          "SELECT a FROM cov_t USE INDEX (cov_o);",
          "SELECT a FROM cov_t USE INDEX ();",
        ],
        {
          note: "Omitting index_list for USE INDEX is syntactically valid and means use no indexes (index-hints.html). An index name that does not exist is refused (ADR 0066 Decision 3.4, error 1176) — native-confirmed refusal on the pinned 8.4.13.1 server. Native prefix experiments accept cov_o and cov_oth as unambiguous prefixes of cov_other, while cov_id is ambiguous between cov_idx and cov_idx2 and is refused; the exact name cov_idx also remains covered. All probes are native-confirmed on the pinned server.",
          rejects: [
            "SELECT a FROM cov_t USE INDEX (cov_nope);",
            "SELECT a FROM cov_t USE INDEX (cov_id);",
          ],
          setup: indexedTables,
        },
      ),
      item(
        "FORCE {INDEX | KEY} [FOR {JOIN | ORDER BY | GROUP BY}] (index_list)",
        doc("index-hints"),
        [
          "SELECT a FROM cov_t FORCE INDEX (cov_idx);",
          "SELECT a FROM cov_t FORCE KEY (cov_idx);",
          "SELECT a FROM cov_t FORCE INDEX FOR JOIN (cov_idx);",
          "SELECT a FROM cov_t FORCE INDEX FOR ORDER BY (cov_idx);",
          "SELECT a FROM cov_t FORCE INDEX FOR GROUP BY (cov_idx);",
          "SELECT a FROM cov_t FORCE INDEX (cov_idx, cov_idx2);",
        ],
        {
          note: "FORCE INDEX acts like USE INDEX with the addition that a table scan is assumed very expensive (index-hints.html). Omitting index_list for FORCE INDEX is a syntax error (index-hints.html) — native-confirmed refusal on the pinned 8.4.13.1 server. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          rejects: ["SELECT a FROM cov_t FORCE INDEX ();"],
          setup: indexedTables,
        },
      ),
      item(
        "IGNORE {INDEX | KEY} [FOR {JOIN | ORDER BY | GROUP BY}] (index_list)",
        doc("index-hints"),
        [
          "SELECT a FROM cov_t IGNORE INDEX (cov_idx);",
          "SELECT a FROM cov_t IGNORE KEY (cov_idx);",
          "SELECT a FROM cov_t IGNORE INDEX FOR JOIN (cov_idx);",
          "SELECT a FROM cov_t IGNORE INDEX FOR ORDER BY (cov_idx);",
          "SELECT a FROM cov_t IGNORE INDEX FOR GROUP BY (cov_idx);",
          "SELECT a FROM cov_t IGNORE INDEX (cov_idx, cov_idx2);",
        ],
        {
          note: "Omitting index_list for IGNORE INDEX is a syntax error (index-hints.html) — native-confirmed refusal on the pinned 8.4.13.1 server. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          rejects: ["SELECT a FROM cov_t IGNORE INDEX ();"],
          setup: indexedTables,
        },
      ),
      item(
        "index_hint_list: several index hints on one table reference",
        doc("index-hints"),
        ["SELECT a FROM cov_t USE INDEX (cov_idx) IGNORE INDEX (cov_idx2);"],
        {
          note: "index_hint_list is one or more index hints following the table name or alias (join.html); the manual's own example combines USE INDEX () with IGNORE INDEX and further USE INDEX hints (index-hints.html).",
          setup: indexedTables,
        },
      ),
      item(
        "tbl_name PARTITION (partition_name [, partition_name] ...) in a SELECT",
        doc("partitioning-selection"),
        [
          "SELECT a FROM cov_t PARTITION (cov_p0);",
          "SELECT a FROM cov_t PARTITION (cov_p0, cov_p1);",
        ],
        {
          note: "Explicit partition selection lists the partitions or subpartitions to check (partitioning-selection.html); the probes are native-confirmed on the pinned 8.4.13.1 server. The partitioned-table setup is owned by the tables roadmap (ADR 0067), so the analyzer reads these probes blocked by setup until it lands. Each name must exist: an unknown partition name fails (partitioning-selection.html), and PARTITION on a table that is not partitioned is refused (ADR 0066 Decision 3.5, error 1747) — both rejection probes are native-confirmed refusals.",
          rejects: [
            "SELECT a FROM cov_t PARTITION (cov_nope);",
            "SELECT a FROM cov_u PARTITION (cov_p0);",
          ],
          setup: partitionedTables,
        },
      ),
    ],
    title: "Query: FROM items",
  },
  {
    items: [
      item(
        "table_reference {INNER | CROSS} JOIN table_factor [join_specification]",
        doc("join"),
        [
          "SELECT cov_t.a FROM cov_t JOIN cov_u ON cov_t.a = cov_u.a;",
          "SELECT cov_t.a FROM cov_t INNER JOIN cov_u ON cov_t.a = cov_u.a;",
          "SELECT cov_t.a FROM cov_t CROSS JOIN cov_u;",
          "SELECT cov_t.a FROM cov_t CROSS JOIN cov_u ON cov_t.a = cov_u.a;",
        ],
        {
          note: "JOIN, CROSS JOIN and INNER JOIN are syntactic equivalents in MySQL and the join_specification is optional for them, so CROSS JOIN accepts ON (join.html).",
          setup: twoTables,
        },
      ),
      item(
        "table_reference STRAIGHT_JOIN table_factor [join_specification]",
        doc("join"),
        [
          "SELECT cov_t.a FROM cov_t STRAIGHT_JOIN cov_u ON cov_t.a = cov_u.a;",
          "SELECT cov_t.a FROM cov_t STRAIGHT_JOIN cov_u;",
        ],
        {
          note: "STRAIGHT_JOIN is a join operator equivalent to JOIN but forcing the left table to be read before the right one (join.html).",
          setup: twoTables,
        },
      ),
      item(
        "table_reference LEFT [OUTER] JOIN table_reference join_specification",
        doc("join"),
        [
          "SELECT cov_t.a FROM cov_t LEFT JOIN cov_u ON cov_t.a = cov_u.a;",
          "SELECT cov_t.a FROM cov_t LEFT OUTER JOIN cov_u ON cov_t.a = cov_u.a;",
        ],
        {
          note: "OUTER is optional; unlike INNER and CROSS JOIN, a LEFT or RIGHT JOIN requires its join_specification in the join.html grammar — native-confirmed refusal on the pinned 8.4.13.1 server.",
          rejects: ["SELECT cov_t.a FROM cov_t LEFT JOIN cov_u;"],
          setup: twoTables,
        },
      ),
      item(
        "table_reference RIGHT [OUTER] JOIN table_reference join_specification",
        doc("join"),
        [
          "SELECT cov_t.a FROM cov_t RIGHT JOIN cov_u ON cov_t.a = cov_u.a;",
          "SELECT cov_t.a FROM cov_t RIGHT OUTER JOIN cov_u ON cov_t.a = cov_u.a;",
        ],
        { setup: twoTables },
      ),
      item(
        "table_reference NATURAL [INNER | {LEFT | RIGHT} [OUTER]] JOIN table_factor",
        doc("join"),
        [
          "SELECT a FROM cov_t NATURAL JOIN cov_u;",
          "SELECT a FROM cov_t NATURAL INNER JOIN cov_u;",
          "SELECT a FROM cov_t NATURAL LEFT JOIN cov_u;",
          "SELECT a FROM cov_t NATURAL LEFT OUTER JOIN cov_u;",
          "SELECT a FROM cov_t NATURAL RIGHT JOIN cov_u;",
          "SELECT a FROM cov_t NATURAL RIGHT OUTER JOIN cov_u;",
        ],
        {
          note: "NATURAL JOIN merges the columns the two tables share (cov_t and cov_u share a) and takes no join_specification (join.html).",
          setup: twoTables,
        },
      ),
      item(
        "join_specification: USING (join_column_list)",
        doc("join"),
        [
          "SELECT a FROM cov_t JOIN cov_u USING (a);",
          "SELECT a FROM cov_t LEFT JOIN cov_u USING (a);",
          "SELECT a FROM cov_t JOIN cov_u USING (a, b);",
          "SELECT a FROM cov_t LEFT JOIN cov_u USING (a, b);",
        ],
        {
          note: "USING names the columns the two operands share (join.html); the setup gives both tables the columns a and b so the multi-column list resolves. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: usingTables,
        },
      ),
      item(
        "escaped_table_reference: { OJ table_reference }",
        doc("join"),
        ["SELECT cov_t.a FROM { OJ cov_t LEFT OUTER JOIN cov_u ON cov_t.a = cov_u.a };"],
        {
          note: "The ODBC escape { OJ ... } wraps a joined table (join.html, escaped_table_reference) — native-confirmed on the pinned 8.4.13.1 server.",
          setup: twoTables,
        },
      ),
      item(
        "parenthesized joined table as a join operand",
        doc("join"),
        [
          "SELECT cov_s.a FROM cov_s JOIN (cov_t JOIN cov_u ON cov_t.a = cov_u.a) ON cov_s.a = cov_t.a;",
        ],
        {
          note: "MySQL supports nested joins: a parenthesized table_references can be an operand of another join (join.html) — native-confirmed on the pinned 8.4.13.1 server.",
          setup: threeTables,
        },
      ),
    ],
    title: "Query: joins",
  },
  {
    items: [
      item(
        "WHERE where_condition",
        doc("select"),
        ["SELECT a FROM cov_t WHERE a = 1;", "SELECT a FROM cov_t WHERE a = 1 AND b = 'x';"],
        {
          note: "Aggregate functions are not permitted in the WHERE expression (select.html).",
          setup: twoTables,
        },
      ),
      item(
        "GROUP BY {col_name | expr | position} [, ...]",
        doc("select"),
        [
          "SELECT a FROM cov_t GROUP BY a;",
          "SELECT a, b FROM cov_t GROUP BY a, b;",
          "SELECT a + 1 FROM cov_t GROUP BY a + 1;",
          "SELECT a FROM cov_t GROUP BY 1;",
        ],
        {
          note: "GROUP BY accepts column names, expressions and positions (select.html). The ASC | DESC modifiers older versions allowed after GROUP BY were removed in MySQL 8.0 and the engine refuses them — the rejection probe demanded by MSC-04 is a native-confirmed refusal on the pinned 8.4.13.1 server.",
          rejects: ["SELECT a FROM cov_t GROUP BY a ASC;"],
          setup: twoTables,
        },
      ),
      item(
        "GROUP BY ... WITH ROLLUP",
        doc("select"),
        [
          "SELECT a FROM cov_t GROUP BY a WITH ROLLUP;",
          "SELECT a, b FROM cov_t GROUP BY a, b WITH ROLLUP;",
        ],
        {
          note: "WITH ROLLUP follows the GROUP BY list in the select.html synopsis; per the syntax-coverage roadmap's section table it is measured in this section.",
          setup: twoTables,
        },
      ),
      item(
        "GROUP BY ROLLUP ({col_name | expr | position}, ...)",
        doc("select"),
        ["SELECT a, b FROM cov_t GROUP BY ROLLUP (a, b);"],
        { setup: twoTables },
      ),
      item(
        "HAVING where_condition",
        doc("select"),
        [
          "SELECT a FROM cov_t GROUP BY a HAVING COUNT(*) > 1;",
          "SELECT COUNT(*) FROM cov_t HAVING COUNT(*) > 0;",
        ],
        {
          note: "HAVING can refer to aggregate functions, which WHERE cannot (select.html).",
          setup: twoTables,
        },
      ),
      item(
        "WINDOW window_name AS (window_spec) [, ...]",
        doc("select"),
        [
          "SELECT a FROM cov_t WINDOW cov_w AS (ORDER BY a);",
          "SELECT a FROM cov_t WINDOW cov_w1 AS (PARTITION BY b), cov_w2 AS (cov_w1 ORDER BY a);",
        ],
        {
          note: "The WINDOW clause defines named windows (select.html); window function calls over them (OVER) are measured in the expressions module (MYE). The second probe references a named window inside another window definition (MYQ-02). A WINDOW clause that no window function uses is accepted — native-confirmed on the pinned 8.4.13.1 server.",
          setup: twoTables,
        },
      ),
      item(
        "GROUP BY ... WITH ROLLUP ORDER BY ... (ORDER BY ... WITH ROLLUP refused)",
        doc("select"),
        ["SELECT a FROM cov_t GROUP BY a WITH ROLLUP ORDER BY a;"],
        {
          note: "The select.html synopsis displays WITH ROLLUP after ORDER BY, but the pinned 8.4.13.1 server refuses every position after ORDER BY — both rejection probes are native-confirmed refusals (syntax error near WITH ROLLUP, in the first run and the parent's classification experiment). WITH ROLLUP is valid after the GROUP BY list and ORDER BY may follow it; the positive probe is native-confirmed on the pinned 8.4.13.1 server. Per the syntax-coverage roadmap's section table, WITH ROLLUP is measured in this section, not in Query: ORDER BY and LIMIT.",
          rejects: [
            "SELECT a FROM cov_t ORDER BY a WITH ROLLUP;",
            "SELECT a FROM cov_t GROUP BY a ORDER BY a WITH ROLLUP;",
          ],
          setup: twoTables,
        },
      ),
    ],
    title: "Query: WHERE, GROUP BY, HAVING, WINDOW",
  },
  {
    items: [
      item(
        "query_expression_body UNION [ALL | DISTINCT] query_term",
        doc("union"),
        [
          "SELECT a FROM cov_t UNION SELECT a FROM cov_u;",
          "SELECT a FROM cov_t UNION ALL SELECT a FROM cov_u;",
          "SELECT a FROM cov_t UNION DISTINCT SELECT a FROM cov_u;",
        ],
        {
          note: "DISTINCT is the default when neither ALL nor DISTINCT is given (union.html). Operands of different widths are refused (ADR 0066, error 1222) — native-confirmed refusal on the pinned 8.4.13.1 server.",
          rejects: ["SELECT a FROM cov_t UNION SELECT a, c FROM cov_u;"],
          setup: twoTables,
        },
      ),
      item(
        "query_expression_body INTERSECT [ALL | DISTINCT] query_term",
        doc("intersect"),
        [
          "SELECT a FROM cov_t INTERSECT SELECT a FROM cov_u;",
          "SELECT a FROM cov_t INTERSECT ALL SELECT a FROM cov_u;",
          "SELECT a FROM cov_t INTERSECT DISTINCT SELECT a FROM cov_u;",
        ],
        {
          note: "INTERSECT is evaluated before UNION and EXCEPT (set-operations.html).",
          setup: twoTables,
        },
      ),
      item(
        "query_expression_body EXCEPT [ALL | DISTINCT] query_term",
        doc("except"),
        [
          "SELECT a FROM cov_t EXCEPT SELECT a FROM cov_u;",
          "SELECT a FROM cov_t EXCEPT ALL SELECT a FROM cov_u;",
          "SELECT a FROM cov_t EXCEPT DISTINCT SELECT a FROM cov_u;",
        ],
        { setup: twoTables },
      ),
      item(
        "chained set operations",
        doc("set-operations"),
        [
          "SELECT a FROM cov_t UNION SELECT a FROM cov_u INTERSECT SELECT a FROM cov_t;",
          "TABLE cov_t UNION TABLE cov_u EXCEPT TABLE cov_t;",
        ],
        {
          note: "Query blocks and set operations combine in any number and order, with INTERSECT binding tightest (set-operations.html).",
          setup: twoTables,
        },
      ),
      item(
        "parenthesized query_expression operands",
        doc("set-operations"),
        [
          "(SELECT a FROM cov_t) UNION (SELECT a FROM cov_u);",
          "SELECT a FROM cov_t UNION (SELECT a FROM cov_u ORDER BY a LIMIT 1);",
        ],
        { setup: twoTables },
      ),
      item(
        "TABLE and VALUES operands",
        doc("set-operations"),
        ["TABLE cov_t UNION TABLE cov_u;", "SELECT a FROM cov_t UNION VALUES ROW(1), ROW(2);"],
        {
          note: "Either query block can make use of any of SELECT, TABLE or VALUES (set-operations.html, except.html).",
          setup: twoTables,
        },
      ),
      item(
        "outer ORDER BY and LIMIT on a set operation",
        doc("set-operations"),
        [
          "SELECT a FROM cov_t UNION SELECT a FROM cov_u ORDER BY a LIMIT 1;",
          "TABLE cov_t UNION TABLE cov_u ORDER BY a LIMIT 1;",
          "(TABLE cov_t ORDER BY a LIMIT 1) UNION TABLE cov_u;",
          "VALUES ROW(1, 2) UNION VALUES ROW(3, 4) ORDER BY column_0 LIMIT 1;",
        ],
        {
          note: "An aggregate function in the ORDER BY of a set operation is rejected with ER_AGGREGATE_ORDER_FOR_UNION (set-operations.html) — native-confirmed refusal on the pinned 8.4.13.1 server. A parenthesized query block carries its own ORDER BY and LIMIT (set-operations.html query_primary), and an outer ORDER BY and LIMIT apply to a VALUES set operation. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          rejects: ["SELECT a FROM cov_t UNION SELECT a FROM cov_u ORDER BY MAX(a);"],
          setup: twoTables,
        },
      ),
    ],
    title: "Query: set operations",
  },
  {
    items: [
      item(
        "ORDER BY {col_name | expr | position} [, ...]",
        doc("select"),
        [
          "SELECT a FROM cov_t ORDER BY a;",
          "SELECT a, b FROM cov_t ORDER BY a, b;",
          "SELECT a FROM cov_t ORDER BY a + 1;",
        ],
        {
          note: "Clauses must be given in exactly the order of the select.html synopsis, so LIMIT before ORDER BY is refused — the rejection probe demanded by MSC-04 is a native-confirmed refusal on the pinned 8.4.13.1 server.",
          rejects: ["SELECT a FROM cov_t LIMIT 1 ORDER BY a;"],
          setup: twoTables,
        },
      ),
      item(
        "ORDER BY ... [ASC | DESC]",
        doc("select"),
        [
          "SELECT a FROM cov_t ORDER BY a ASC;",
          "SELECT a FROM cov_t ORDER BY a DESC;",
          "SELECT a, b FROM cov_t ORDER BY a ASC, b DESC;",
        ],
        {
          note: "ASC is the default (select.html).",
          setup: twoTables,
        },
      ),
      item(
        "ORDER BY column position or select-list alias",
        doc("select"),
        ["SELECT a FROM cov_t ORDER BY 1;", "SELECT a AS cov_x FROM cov_t ORDER BY cov_x;"],
        {
          note: "Column positions are deprecated but still accepted, and a select-list alias resolves in ORDER BY (select.html).",
          setup: twoTables,
        },
      ),
      item(
        "LIMIT row_count",
        doc("select"),
        ["SELECT a FROM cov_t LIMIT 5;", "PREPARE cov_stmt FROM 'SELECT a FROM cov_t LIMIT ?';"],
        {
          note: "LIMIT takes one or two nonnegative integer arguments (select.html). The ? placeholder form is valid only within prepared statements (select.html): the PREPARE statement itself belongs to the operational roadmap's prepared-statements section (ADR 0072), but this section covers the LIMIT ? variant, so the probe prepares it — the session close drops the prepared statement. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: twoTables,
        },
      ),
      item(
        "LIMIT offset, row_count",
        doc("select"),
        [
          "SELECT a FROM cov_t LIMIT 5, 10;",
          "PREPARE cov_stmt FROM 'SELECT a FROM cov_t LIMIT ?, ?';",
        ],
        {
          note: "With two arguments the first is the offset of the first row to return (select.html); the second probe prepares the ? , ? placeholder form (see the LIMIT row_count note). The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: twoTables,
        },
      ),
      item(
        "LIMIT row_count OFFSET offset",
        doc("select"),
        ["SELECT a FROM cov_t LIMIT 10 OFFSET 5;"],
        {
          note: "Supported for compatibility with PostgreSQL (select.html). OFFSET appears only within LIMIT in the synopsis, so OFFSET without LIMIT is refused — the MYQ-08 rejection probe is a native-confirmed refusal on the pinned 8.4.13.1 server.",
          rejects: ["SELECT a FROM cov_t OFFSET 1;"],
          setup: twoTables,
        },
      ),
    ],
    title: "Query: ORDER BY and LIMIT",
  },
  {
    items: [
      item("FOR UPDATE", doc("select"), ["SELECT a FROM cov_t FOR UPDATE;"], { setup: twoTables }),
      item("FOR SHARE", doc("select"), ["SELECT a FROM cov_t FOR SHARE;"], {
        note: "FOR SHARE is the replacement for LOCK IN SHARE MODE and supports OF, NOWAIT and SKIP LOCKED (select.html).",
        setup: twoTables,
      }),
      item("LOCK IN SHARE MODE", doc("select"), ["SELECT a FROM cov_t LOCK IN SHARE MODE;"], {
        note: "Equivalent to FOR SHARE but without the OF, NOWAIT and SKIP LOCKED options; kept for backward compatibility (select.html).",
        setup: twoTables,
      }),
      item(
        "FOR {UPDATE | SHARE} OF tbl_name [, tbl_name] ...",
        doc("select"),
        [
          "SELECT cov_t.a FROM cov_t, cov_u FOR UPDATE OF cov_t;",
          "SELECT cov_t.a FROM cov_t, cov_u FOR SHARE OF cov_u;",
          "SELECT cov_x.a FROM cov_t AS cov_x, cov_u FOR UPDATE OF cov_x;",
          "SELECT cov_t.a FROM cov_t, cov_u FOR UPDATE OF cov_t, cov_u;",
        ],
        {
          note: "OF applies the lock to the named tables only, and takes a list of them (select.html); when a table is aliased the locking clause may only use the alias, so naming the base table instead is refused (select.html) — native-confirmed refusal on the pinned 8.4.13.1 server. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          rejects: ["SELECT cov_t.a FROM cov_t AS cov_x, cov_u FOR UPDATE OF cov_t;"],
          setup: twoTables,
        },
      ),
      item(
        "FOR {UPDATE | SHARE} ... NOWAIT",
        doc("select"),
        ["SELECT a FROM cov_t FOR UPDATE NOWAIT;", "SELECT a FROM cov_t FOR SHARE NOWAIT;"],
        {
          note: "The synopsis gives NOWAIT | SKIP LOCKED as alternatives, so the combination is refused — the MYQ-08 rejection probe is a native-confirmed refusal on the pinned 8.4.13.1 server.",
          rejects: ["SELECT a FROM cov_t FOR UPDATE NOWAIT SKIP LOCKED;"],
          setup: twoTables,
        },
      ),
      item(
        "FOR {UPDATE | SHARE} ... SKIP LOCKED",
        doc("select"),
        [
          "SELECT a FROM cov_t FOR UPDATE SKIP LOCKED;",
          "SELECT a FROM cov_t FOR SHARE SKIP LOCKED;",
        ],
        { setup: twoTables },
      ),
      item(
        "several locking clauses in one query block",
        doc("select"),
        ["SELECT cov_t.a FROM cov_t, cov_u FOR SHARE OF cov_t FOR UPDATE OF cov_u;"],
        {
          note: "The manual's example form (select.html). A locking clause without OF combined with another locking clause returns an error, and so does specifying the same table in multiple locking clauses (select.html) — both rejection probes are native-confirmed refusals on the pinned 8.4.13.1 server.",
          rejects: [
            "SELECT cov_t.a FROM cov_t, cov_u FOR UPDATE FOR SHARE OF cov_u;",
            "SELECT cov_t.a FROM cov_t, cov_u FOR UPDATE OF cov_t FOR SHARE OF cov_t;",
          ],
          setup: twoTables,
        },
      ),
      item(
        "locking clause on a set operation member",
        doc("set-operations"),
        [
          "(SELECT a FROM cov_t FOR UPDATE) UNION SELECT a FROM cov_u;",
          "SELECT a FROM cov_t UNION SELECT a FROM cov_u FOR UPDATE;",
          "SELECT a FROM cov_t UNION (SELECT a FROM cov_u FOR UPDATE);",
        ],
        {
          note: "A locking clause applies to the query block it follows (set-operations.html). The engine accepted all three positive probes on the pinned 8.4.13.1 server, including the trailing bare clause — set-operations.html states that in a set operation a locking clause is accepted only when the query block and the clause are enclosed in parentheses, so the trailing bare acceptance diverges from that sentence; the catalog records the engine's acceptance without claiming what the clause locks. A locking clause on a bare non-final member is refused with a syntax error near UNION — native-confirmed refusal on the pinned 8.4.13.1 server.",
          rejects: ["SELECT a FROM cov_t FOR UPDATE UNION SELECT a FROM cov_u;"],
          setup: twoTables,
        },
      ),
    ],
    title: "Query: locking clauses",
  },
  {
    items: [
      item(
        "WITH cte_name AS (subquery) [, ...] query",
        doc("with"),
        ["WITH cov_cte AS (SELECT a FROM cov_t) SELECT a FROM cov_cte;"],
        {
          note: "A writing CTE body is not a subquery and is refused (with.html grammar, ADR 0066 Decision 4.2) — native-confirmed refusal on the pinned 8.4.13.1 server.",
          rejects: ["WITH cov_cte AS (UPDATE cov_t SET b = 'x') SELECT a FROM cov_cte;"],
          setup: twoTables,
        },
      ),
      item(
        "WITH cte_name (col_name [, col_name] ...) AS (subquery)",
        doc("with"),
        [
          "WITH cov_cte (x) AS (SELECT a FROM cov_t) SELECT x FROM cov_cte;",
          "WITH cov_cte (x, y) AS (SELECT a, b FROM cov_t) SELECT x, y FROM cov_cte;",
        ],
        {
          note: "The column list must have as many names as the subquery result has columns (with.html). The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: twoTables,
        },
      ),
      item(
        "WITH ... , ... (several CTEs, earlier ones visible)",
        doc("with"),
        [
          "WITH cov_c1 AS (SELECT a FROM cov_t), cov_c2 AS (SELECT a FROM cov_c1) SELECT a FROM cov_c2;",
        ],
        {
          note: "A CTE can refer to CTEs defined earlier in the same WITH clause but not later ones, and each CTE name must be unique to the clause; WITH followed by WITH at the same level is illegal (with.html) — all three rejection probes are native-confirmed refusals on the pinned 8.4.13.1 server.",
          rejects: [
            "WITH cov_c1 AS (SELECT 1) WITH cov_c2 AS (SELECT 2) SELECT 1;",
            "WITH cov_c1 AS (SELECT 1), cov_c1 AS (SELECT 2) SELECT 1;",
            "WITH cov_c1 AS (SELECT a FROM cov_c2), cov_c2 AS (SELECT a FROM cov_t) SELECT a FROM cov_c1;",
          ],
          setup: twoTables,
        },
      ),
      item(
        "WITH RECURSIVE cte_name (col_name) AS (subquery)",
        doc("with"),
        [
          "WITH RECURSIVE cov_cte (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM cov_cte WHERE n < 5) SELECT n FROM cov_cte;",
          "WITH RECURSIVE cov_cte (n) AS (SELECT 1 UNION DISTINCT SELECT n + 1 FROM cov_cte WHERE n < 5) SELECT n FROM cov_cte;",
        ],
        {
          note: "The manual's recursive CTE shape (with.html); RECURSIVE must be included if any CTE in the WITH clause is recursive, and the two parts of the subquery are separated by UNION ALL or UNION [DISTINCT] (with.html). The new probes are native-confirmed on the pinned 8.4.13.1 server.",
        },
      ),
      item(
        "WITH before UPDATE",
        doc("with"),
        [
          "WITH cov_cte AS (SELECT a FROM cov_t) UPDATE cov_u SET c = 1 WHERE cov_u.a IN (SELECT a FROM cov_cte);",
        ],
        { setup: twoTables },
      ),
      item(
        "WITH before DELETE",
        doc("with"),
        [
          "WITH cov_cte AS (SELECT a FROM cov_t) DELETE FROM cov_u WHERE cov_u.a IN (SELECT a FROM cov_cte);",
        ],
        { setup: twoTables },
      ),
      item(
        "WITH inside INSERT ... SELECT",
        doc("with"),
        [
          "INSERT INTO cov_u (a, c) WITH cov_cte AS (SELECT a FROM cov_t) SELECT a, a FROM cov_cte;",
        ],
        {
          note: "with.html lists INSERT ... WITH ... SELECT ..., the WITH clause immediately preceding the SELECT.",
          setup: twoTables,
        },
      ),
      item(
        "WITH inside REPLACE ... SELECT",
        doc("with"),
        [
          "REPLACE INTO cov_u (a, c) WITH cov_cte AS (SELECT a FROM cov_t) SELECT a, a FROM cov_cte;",
        ],
        { setup: twoTables },
      ),
      item(
        "WITH at the beginning of a subquery or derived table",
        doc("with"),
        [
          "SELECT cov_d.a FROM (WITH cov_cte AS (SELECT a FROM cov_t) SELECT a FROM cov_cte) AS cov_d;",
          "SELECT a FROM cov_t WHERE a IN (WITH cov_cte AS (SELECT a FROM cov_u) SELECT a FROM cov_cte);",
        ],
        {
          note: "with.html permits a WITH clause at the beginning of subqueries, including derived table subqueries.",
          setup: twoTables,
        },
      ),
    ],
    title: "Query: WITH",
  },
  {
    items: [
      item(
        "INTO var_name [, var_name] ... before FROM",
        doc("select-into"),
        ["SELECT a INTO @cov_v FROM cov_t;", "SELECT a, b INTO @cov_v1, @cov_v2 FROM cov_t;"],
        {
          note: "One of the three INTO positions of the select.html synopsis (select-into.html). The synopsis allows INTO only before FROM, before the locking clause and at the end: between FROM and WHERE is not a valid position, a second INTO is refused (at most one INTO clause per SELECT, select-into.html), and only the last SELECT of a set operation can use INTO (set-operations.html) — all three rejection probes are native-confirmed refusals on the pinned 8.4.13.1 server.",
          rejects: [
            "SELECT a FROM cov_t INTO @cov_v WHERE a = 1;",
            "SELECT a INTO @cov_v FROM cov_t INTO @cov_w;",
            "SELECT a INTO @cov_v FROM cov_t UNION SELECT a FROM cov_u;",
          ],
          setup: twoTables,
        },
      ),
      item(
        "INTO var_name [, var_name] ... at the end of the SELECT",
        doc("select-into"),
        ["SELECT a FROM cov_t INTO @cov_v;", "SELECT a, b FROM cov_t INTO @cov_v1, @cov_v2;"],
        {
          note: "The end position is the preferred one (select-into.html); the number of variables must match the number of columns. Outside a routine, a name that is not a @ variable is refused (ADR 0066 Decision 8.3, error 1327) — native-confirmed refusal on the pinned 8.4.13.1 server.",
          rejects: ["SELECT a FROM cov_t INTO cov_x;"],
          setup: twoTables,
        },
      ),
      item(
        "INTO at the end of the last member of a set operation",
        doc("set-operations"),
        ["SELECT a FROM cov_t UNION SELECT a FROM cov_u INTO @cov_v;"],
        {
          note: "set-operations.html allows INTO only on the last SELECT of a set operation and states that the entire UNION result is written to the INTO destination; the first-member INTO remains a rejection probe in the before-FROM item. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: twoTables,
        },
      ),
      item(
        "INTO from a VALUES derived table, with and without column aliases",
        doc("select-into"),
        [
          "SELECT * INTO @cov_v, @cov_w FROM (VALUES ROW(1, 2)) AS cov_v;",
          "SELECT * INTO @cov_v, @cov_w FROM (VALUES ROW(1, 2)) AS cov_v (x, y);",
        ],
        {
          note: "Without column aliases the derived columns are named column_0, column_1, ... (values.html); with them the aliases name the columns. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
        },
      ),
      item(
        "INTO in the deprecated set operation positions",
        doc("set-operations"),
        [
          "SELECT a FROM cov_t UNION SELECT a INTO @cov_v FROM cov_u;",
          "SELECT a FROM cov_t UNION (SELECT a INTO @cov_v FROM cov_u);",
        ],
        {
          note: "set-operations.html documents both as deprecated variants that produce a warning and are expected to be removed: INTO before FROM in the trailing query block, and INTO inside a parenthesized trailing block. They are accepted with that warning on the engine. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: twoTables,
        },
      ),
      item(
        "INTO before a trailing locking clause (deprecated position)",
        doc("select-into"),
        [
          "SELECT a FROM cov_t INTO @cov_v FOR UPDATE;",
          "SELECT a FROM cov_t FOR UPDATE INTO @cov_v;",
        ],
        {
          note: "Both positions appear in select-into.html's examples; the position before the locking clause is deprecated, the end position (after the locking clause) is preferred.",
          setup: twoTables,
        },
      ),
      item(
        "TABLE tbl_name INTO var_name [, var_name] ...",
        doc("table"),
        ["TABLE cov_t INTO @cov_v, @cov_w;", "TABLE cov_t ORDER BY a LIMIT 1 INTO @cov_v, @cov_w;"],
        {
          note: "The table.html synopsis includes INTO var_name for TABLE after ORDER BY and LIMIT, and the variable count must match the table's column count — the first native run refused the one-variable form with different number of columns, so the probes name two variables for cov_t's two columns. The two-variable text is native-confirmed on the pinned 8.4.13.1 server; MYQ-01 can record this engine fact in ADR 0066 Decision 8.1. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: twoTables,
        },
      ),
    ],
    title: "Query: SELECT … INTO variables",
  },
  {
    items: [
      item(
        "/*+ ... */ hint comment with several hints",
        doc("optimizer-hints"),
        [
          "SELECT /*+  BKA(cov_t) NO_BKA(cov_u) */ cov_t.a FROM cov_t INNER JOIN cov_u ON cov_t.a = cov_u.a;",
          "SELECT cov_t.a FROM cov_t WHERE cov_t.a IN (SELECT /*+ NO_ICP(cov_u) */ a FROM cov_u);",
        ],
        {
          note: "Optimizer hints are specified within /*+ ... */ comments, with whitespace permitted after the + (optimizer-hints.html); the first probe combines the manual's BKA(t1) NO_BKA(t2) example shape with that whitespace, and the second places the hint comment at the beginning of a subquery block, a position optimizer-hints.html lists separately. The parser recognizes hint comments after the initial keyword of SELECT, INSERT, REPLACE, UPDATE and DELETE; per MSC-04 each hint is measured in a SELECT, so the other statement positions are not probed. MySQL ignores an unknown or malformed hint with a warning, so this section has no rejection probes — the dialect's stricter refusal is ADR 0066 Decision 9.3, not an engine fact. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: indexedTables,
        },
      ),
      item(
        "JOIN_FIXED_ORDER",
        doc("optimizer-hints"),
        ["SELECT /*+ JOIN_FIXED_ORDER() */ cov_t.a FROM cov_t, cov_u;"],
        {
          note: "Join-order hint; names no tables and applies to all tables of the query block (optimizer-hints.html). Same as SELECT STRAIGHT_JOIN.",
          setup: indexedTables,
        },
      ),
      item(
        "JOIN_ORDER",
        doc("optimizer-hints"),
        [
          "SELECT /*+ JOIN_ORDER(cov_u, cov_t) */ cov_t.a FROM cov_t, cov_u;",
          "SELECT /*+ QB_NAME(cov_qb) JOIN_ORDER(cov_u@cov_qb, cov_t@cov_qb) */ cov_t.a FROM cov_t, cov_u;",
        ],
        {
          note: "The second probe uses the tbl_name@query_block_name argument syntax with the block named in the same comment (optimizer-hints.html). The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: indexedTables,
        },
      ),
      item(
        "JOIN_PREFIX",
        doc("optimizer-hints"),
        ["SELECT /*+ JOIN_PREFIX(cov_t) */ cov_t.a FROM cov_t, cov_u;"],
        { setup: indexedTables },
      ),
      item(
        "JOIN_SUFFIX",
        doc("optimizer-hints"),
        ["SELECT /*+ JOIN_SUFFIX(cov_u) */ cov_t.a FROM cov_t, cov_u;"],
        { setup: indexedTables },
      ),
      item(
        "BKA",
        doc("optimizer-hints"),
        [
          "SELECT /*+ BKA(cov_u) */ cov_t.a FROM cov_t JOIN cov_u ON cov_t.a = cov_u.a;",
          "SELECT /*+ QB_NAME(cov_qb) BKA(cov_u@cov_qb) */ cov_t.a FROM cov_t JOIN cov_u ON cov_t.a = cov_u.a;",
        ],
        {
          note: "Table-level hint enabling batched key access for the named tables (optimizer-hints.html); the second probe uses the tbl_name@query_block_name syntax. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: indexedTables,
        },
      ),
      item(
        "NO_BKA",
        doc("optimizer-hints"),
        [
          "SELECT /*+ NO_BKA(cov_t, cov_u) */ cov_t.a FROM cov_t INNER JOIN cov_u ON cov_t.a = cov_u.a;",
        ],
        { setup: indexedTables },
      ),
      item("BNL", doc("optimizer-hints"), ["SELECT /*+ BNL(cov_u) */ cov_t.a FROM cov_t, cov_u;"], {
        note: "Table-level hint enabling the hash join optimization (BNL) for the named tables (optimizer-hints.html).",
        setup: indexedTables,
      }),
      item(
        "NO_BNL",
        doc("optimizer-hints"),
        ["SELECT /*+ NO_BNL() */ cov_t.a FROM cov_t INNER JOIN cov_u ON cov_t.a = cov_u.a;"],
        {
          note: "Names no tables, so it applies to all tables of the query block (optimizer-hints.html).",
          setup: indexedTables,
        },
      ),
      item(
        "HASH_JOIN",
        doc("optimizer-hints"),
        ["SELECT /*+ HASH_JOIN(cov_u) */ cov_t.a FROM cov_t JOIN cov_u ON cov_t.a = cov_u.a;"],
        {
          note: "No effect in MySQL 8.4; use BNL or NO_BNL instead (optimizer-hints.html). Still parsed.",
          setup: indexedTables,
        },
      ),
      item(
        "NO_HASH_JOIN",
        doc("optimizer-hints"),
        ["SELECT /*+ NO_HASH_JOIN(cov_u) */ cov_t.a FROM cov_t JOIN cov_u ON cov_t.a = cov_u.a;"],
        { setup: indexedTables },
      ),
      item(
        "MERGE",
        doc("optimizer-hints"),
        ["SELECT /*+ MERGE(cov_d) */ cov_d.a FROM (SELECT a FROM cov_t) AS cov_d;"],
        {
          note: "Table-level hint enabling merging of the named derived table, view reference or CTE into the outer query block (optimizer-hints.html).",
          setup: indexedTables,
        },
      ),
      item(
        "NO_MERGE",
        doc("optimizer-hints"),
        ["SELECT /*+ NO_MERGE(cov_d) */ cov_d.a FROM (SELECT a FROM cov_t) AS cov_d;"],
        { setup: indexedTables },
      ),
      item(
        "DERIVED_CONDITION_PUSHDOWN",
        doc("optimizer-hints"),
        [
          "SELECT /*+ DERIVED_CONDITION_PUSHDOWN(cov_d) */ cov_d.a FROM (SELECT a FROM cov_t) AS cov_d WHERE cov_d.a > 1;",
        ],
        { setup: indexedTables },
      ),
      item(
        "NO_DERIVED_CONDITION_PUSHDOWN",
        doc("optimizer-hints"),
        [
          "SELECT /*+ NO_DERIVED_CONDITION_PUSHDOWN(cov_d) */ cov_d.a FROM (SELECT a FROM cov_t) AS cov_d WHERE cov_d.a > 1;",
        ],
        { setup: indexedTables },
      ),
      item(
        "GROUP_INDEX",
        doc("optimizer-hints"),
        ["SELECT /*+ GROUP_INDEX(cov_t cov_idx) */ b FROM cov_t GROUP BY b;"],
        {
          note: "Index-level hint; equivalent to FORCE INDEX FOR GROUP BY (optimizer-hints.html).",
          setup: indexedTables,
        },
      ),
      item(
        "NO_GROUP_INDEX",
        doc("optimizer-hints"),
        ["SELECT /*+ NO_GROUP_INDEX(cov_t cov_idx) */ b FROM cov_t GROUP BY b;"],
        { setup: indexedTables },
      ),
      item("INDEX", doc("optimizer-hints"), ["SELECT /*+ INDEX(cov_t cov_idx) */ b FROM cov_t;"], {
        note: "Acts as the combination of JOIN_INDEX, GROUP_INDEX and ORDER_INDEX (optimizer-hints.html).",
        setup: indexedTables,
      }),
      item(
        "NO_INDEX",
        doc("optimizer-hints"),
        ["SELECT /*+ NO_INDEX(cov_t cov_idx) */ b FROM cov_t;"],
        { setup: indexedTables },
      ),
      item(
        "INDEX_MERGE",
        doc("optimizer-hints"),
        ["SELECT /*+ INDEX_MERGE(cov_t cov_idx, cov_idx2) */ b FROM cov_t WHERE b = 1 AND a = 1;"],
        {
          note: "Index-level hint forcing Index Merge for the named table and indexes (optimizer-hints.html).",
          setup: indexedTables,
        },
      ),
      item(
        "NO_INDEX_MERGE",
        doc("optimizer-hints"),
        ["SELECT /*+ NO_INDEX_MERGE(cov_t cov_idx) */ b FROM cov_t WHERE b = 1;"],
        { setup: indexedTables },
      ),
      item(
        "JOIN_INDEX",
        doc("optimizer-hints"),
        ["SELECT /*+ JOIN_INDEX(cov_t cov_idx) */ b FROM cov_t;"],
        {
          note: "Index-level hint; equivalent to FORCE INDEX FOR JOIN (optimizer-hints.html).",
          setup: indexedTables,
        },
      ),
      item(
        "NO_JOIN_INDEX",
        doc("optimizer-hints"),
        ["SELECT /*+ NO_JOIN_INDEX(cov_t cov_idx) */ b FROM cov_t;"],
        { setup: indexedTables },
      ),
      item(
        "MRR",
        doc("optimizer-hints"),
        [
          "SELECT /*+ MRR(cov_t) */ b FROM cov_t WHERE b > 1;",
          "SELECT /*+ MRR(cov_t cov_idx) */ b FROM cov_t WHERE b > 1;",
          "SELECT /*+ QB_NAME(cov_qb) MRR(cov_t@cov_qb cov_idx) */ b FROM cov_t WHERE b > 1;",
        ],
        {
          note: "Index-level hint enabling Multi-Range Read for the named table or indexes; applies only to InnoDB and MyISAM (optimizer-hints.html). The third probe uses the tbl_name@query_block_name syntax with an index. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: indexedTables,
        },
      ),
      item(
        "NO_MRR",
        doc("optimizer-hints"),
        ["SELECT /*+ NO_MRR(cov_t) */ b FROM cov_t WHERE b > 1;"],
        { setup: indexedTables },
      ),
      item(
        "NO_ICP",
        doc("optimizer-hints"),
        [
          "SELECT /*+ NO_ICP(cov_t) */ b FROM cov_t WHERE b > 1;",
          "SELECT /*+ NO_ICP(cov_t cov_idx) */ b FROM cov_t WHERE b > 1;",
        ],
        {
          note: "Disables Index Condition Pushdown for the named table or indexes; there is no hint for enabling it (optimizer-hints.html).",
          setup: indexedTables,
        },
      ),
      item(
        "NO_RANGE_OPTIMIZATION",
        doc("optimizer-hints"),
        [
          "SELECT /*+ NO_RANGE_OPTIMIZATION(cov_t PRIMARY) */ a FROM cov_t WHERE a > 1;",
          "SELECT /*+ NO_RANGE_OPTIMIZATION(cov_t PRIMARY, cov_idx) */ a FROM cov_t WHERE a > 1 AND a < 3;",
        ],
        {
          note: "Disables range access for the named table or indexes; PRIMARY names the primary key (optimizer-hints.html). The second probe is the manual's own two-index example shape.",
          setup: indexedTables,
        },
      ),
      item(
        "ORDER_INDEX",
        doc("optimizer-hints"),
        ["SELECT /*+ ORDER_INDEX(cov_t cov_idx) */ b FROM cov_t ORDER BY b;"],
        {
          note: "Index-level hint; equivalent to FORCE INDEX FOR ORDER BY (optimizer-hints.html).",
          setup: indexedTables,
        },
      ),
      item(
        "NO_ORDER_INDEX",
        doc("optimizer-hints"),
        ["SELECT /*+ NO_ORDER_INDEX(cov_t cov_idx) */ b FROM cov_t ORDER BY b;"],
        { setup: indexedTables },
      ),
      item(
        "SKIP_SCAN",
        doc("optimizer-hints"),
        ["SELECT /*+ SKIP_SCAN(cov_t cov_idx) */ b FROM cov_t WHERE b > 1;"],
        {
          note: "Index-level hint forcing the Skip Scan access method for the named table and indexes (optimizer-hints.html).",
          setup: indexedTables,
        },
      ),
      item(
        "NO_SKIP_SCAN",
        doc("optimizer-hints"),
        ["SELECT /*+ NO_SKIP_SCAN(cov_t cov_idx) */ b FROM cov_t WHERE b > 1;"],
        { setup: indexedTables },
      ),
      item(
        "SEMIJOIN",
        doc("optimizer-hints"),
        [
          "SELECT /*+ SEMIJOIN(FIRSTMATCH, LOOSESCAN) */ cov_t.a FROM cov_t WHERE cov_t.a IN (SELECT a FROM cov_u);",
          "SELECT /*+ SEMIJOIN(@cov_qb MATERIALIZATION, DUPSWEEDOUT) */ cov_t.a FROM cov_t WHERE cov_t.a IN (SELECT /*+ QB_NAME(cov_qb) */ a FROM cov_u);",
        ],
        {
          note: "Subquery hint enabling the named semijoin strategies — DUPSWEEDOUT, FIRSTMATCH, LOOSESCAN, MATERIALIZATION (optimizer-hints.html). The second probe is the manual's @query_block_name example shape.",
          setup: indexedTables,
        },
      ),
      item(
        "NO_SEMIJOIN",
        doc("optimizer-hints"),
        [
          "SELECT /*+ NO_SEMIJOIN() */ cov_t.a FROM cov_t WHERE cov_t.a IN (SELECT a FROM cov_u);",
          "SELECT /*+ NO_SEMIJOIN(@cov_qb FIRSTMATCH, LOOSESCAN) */ cov_t.a FROM cov_t WHERE cov_t.a IN (SELECT /*+ QB_NAME(cov_qb) */ a FROM cov_u);",
        ],
        {
          note: "With no strategies named, semijoin is not used (optimizer-hints.html).",
          setup: indexedTables,
        },
      ),
      item(
        "SUBQUERY",
        doc("optimizer-hints"),
        [
          "SELECT cov_t.a FROM cov_t WHERE cov_t.a IN (SELECT /*+ SUBQUERY(MATERIALIZATION) */ a FROM cov_u);",
          "SELECT cov_t.a FROM cov_t WHERE cov_t.a IN (SELECT /*+ SUBQUERY(INTOEXISTS) */ a FROM cov_u);",
        ],
        {
          note: "Affects materialization versus IN-to-EXISTS transformations; the strategy values are INTOEXISTS and MATERIALIZATION, and the hint sits in the query block it applies to (optimizer-hints.html).",
          setup: indexedTables,
        },
      ),
      item(
        "MAX_EXECUTION_TIME",
        doc("optimizer-hints"),
        ["SELECT /*+ MAX_EXECUTION_TIME(1000) */ a FROM cov_t;"],
        {
          note: "Permitted only for SELECT; limits the statement to N milliseconds and must appear after the first SELECT of a multi-block statement (optimizer-hints.html).",
          setup: indexedTables,
        },
      ),
      item(
        "SET_VAR",
        doc("optimizer-hints"),
        [
          "SELECT /*+ SET_VAR(sort_buffer_size = 16M) */ b FROM cov_t ORDER BY b;",
          "SELECT /*+ SET_VAR(optimizer_switch = 'mrr_cost_based=off') */ 1;",
          "SELECT /*+ SET_VAR(unique_checks = OFF) */ @@unique_checks;",
        ],
        {
          note: "Sets a session system variable for the duration of the statement; the probes are the manual's own examples (optimizer-hints.html). ADR 0066 Decision 9.2 makes a statement NotModelledYet when the variable changes what it stores.",
          setup: indexedTables,
        },
      ),
      item(
        "RESOURCE_GROUP",
        doc("optimizer-hints"),
        ["SELECT /*+ RESOURCE_GROUP(USR_default) */ a FROM cov_t;"],
        {
          note: "Assigns the thread to the named resource group for the statement; USR_default is one of the two system groups every server has (optimizer-hints.html). The hint requires the RESOURCE_GROUP_ADMIN or RESOURCE_GROUP_USER privilege, which the native check's admin connection has — native-confirmed on the pinned 8.4.13.1 server.",
          setup: indexedTables,
        },
      ),
      item(
        "QB_NAME",
        doc("optimizer-hints"),
        [
          "SELECT /*+ QB_NAME(cov_qb) */ a FROM cov_t;",
          "SELECT /*+ QB_NAME(cov_qb) MRR(@cov_qb cov_t) */ a FROM cov_t;",
          "SELECT /*+ QB_NAME(`cov_qb`) MRR(@`cov_qb` cov_t) */ a FROM cov_t;",
        ],
        {
          note: 'Assigns a name to the query block in which it occurs; the second probe is the manual\'s shape for the @query_block_name argument syntax of the other hints (optimizer-hints.html). Query block names are identifiers: the third probe quotes the name and its reference with backticks, which optimizer-hints.html documents unconditionally — all three probes are native-confirmed on the pinned 8.4.13.1 server. Explicit reserve, not a probe: the double-quoted form QB_NAME("cov_qb") was run natively and the statement is accepted, but optimizer-hints.html documents double-quoted hint arguments only under ANSI_QUOTES, which the pinned sql_mode excludes, so the argument is a string literal rather than an identifier and the hint is ignored with a warning that the native check does not capture; the form is therefore recorded as a reserve rather than as a positive probe or a rejection probe.',
          setup: indexedTables,
        },
      ),
    ],
    title: "Optimizer hints",
  },
  {
    items: [
      item(
        "INSERT [INTO] tbl_name [(col_name, ...)] {VALUES | VALUE} (value_list) [, (value_list)] ...",
        doc("insert"),
        [
          "INSERT INTO cov_t (a, b) VALUES (1, 2);",
          "INSERT cov_t (a, b) VALUES (1, 2);",
          "INSERT INTO cov_t (a, b) VALUE (1, 2);",
          "INSERT INTO cov_t (a, b, c) VALUES (1, 2, 10), (3, 4, 20);",
          "INSERT INTO cov_t (a, b, c) VALUE (1, 2, 10), (3, 4, 20);",
        ],
        {
          note: "INTO is optional and VALUE is a synonym for VALUES (insert.html). The multi-row probes name c explicitly because c defaults to 0 and cov_uq(c) is unique — the first native run refused the implicit-default form with Duplicate entry '0'. The first four probes are native-confirmed on the pinned 8.4.13.1 server. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: dmlTables,
        },
      ),
      item(
        "INSERT ... VALUES ROW(value_list) [, ROW(value_list)] ...",
        doc("insert"),
        ["INSERT INTO cov_t (a, b, c) VALUES ROW(1, 2, 10), ROW(3, 4, 20);"],
        {
          note: "The third insert.html synopsis form takes the query expression VALUES row_constructor_list. The probe names c explicitly because c defaults to 0 and cov_uq(c) is unique — the first native run refused the implicit-default form with Duplicate entry '0'. The corrected text is native-confirmed on the pinned 8.4.13.1 server.",
          setup: dmlTables,
        },
      ),
      item(
        "INSERT ... SET assignment_list",
        doc("insert"),
        ["INSERT INTO cov_t SET a = 1, b = 2;", "INSERT cov_t SET a = 1;"],
        { setup: dmlTables },
      ),
      item(
        "INSERT ... SELECT ...",
        doc("insert"),
        [
          "INSERT INTO cov_t (a, b, c) SELECT a, b, c FROM cov_u;",
          "INSERT INTO cov_t (a, b) SELECT a, b FROM cov_u WHERE a > 1;",
        ],
        { setup: dmlTables },
      ),
      item(
        "INSERT ... TABLE table_name",
        doc("insert"),
        ["INSERT INTO cov_t (a, b, c) TABLE cov_u;"],
        { setup: dmlTables },
      ),
      item(
        "INSERT ... value: DEFAULT",
        doc("insert"),
        [
          "INSERT INTO cov_t (a, b) VALUES (1, DEFAULT);",
          "INSERT INTO cov_t SET a = 1, b = DEFAULT;",
        ],
        {
          note: "DEFAULT sets a column explicitly to its default value (insert.html). A generated column accepts only DEFAULT: any other value is refused (insert.html, error 3105 per ADR 0066) — native-confirmed refusal on the pinned 8.4.13.1 server.",
          rejects: ["INSERT INTO cov_t (a, d) VALUES (1, 5);"],
          setup: dmlTables,
        },
      ),
      item(
        "INSERT ... DEFAULT(col_name) in a value expression",
        doc("insert"),
        ["INSERT INTO cov_t (a, c) VALUES (1, DEFAULT(b));"],
        {
          note: "In expressions, DEFAULT(col_name) produces the default value of the named column (insert.html).",
          setup: dmlTables,
        },
      ),
      item(
        "INSERT INTO tbl_name () {VALUES | VALUE} () (empty row)",
        doc("insert"),
        ["INSERT INTO cov_e () VALUES ();", "INSERT INTO cov_e () VALUE ();"],
        {
          note: "If both the column list and the VALUES list are empty, INSERT creates a row with each column set to its default (insert.html); under the pinned strict sql_mode every column needs a default, hence the cov_e setup. VALUE is a synonym for VALUES (insert.html). The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: defaultedTable,
        },
      ),
      item(
        "INSERT LOW_PRIORITY ...",
        doc("insert"),
        ["INSERT LOW_PRIORITY INTO cov_t (a) VALUES (1);"],
        { setup: dmlTables },
      ),
      item("INSERT DELAYED ...", doc("insert"), ["INSERT DELAYED INTO cov_t (a) VALUES (1);"], {
        note: "Accepted but ignored by the server in MySQL 8.4 (insert.html, INSERT DELAYED Statement).",
        setup: dmlTables,
      }),
      item(
        "INSERT HIGH_PRIORITY ...",
        doc("insert"),
        ["INSERT HIGH_PRIORITY INTO cov_t (a) VALUES (1);"],
        { setup: dmlTables },
      ),
      item(
        "INSERT IGNORE ...",
        doc("insert"),
        [
          "INSERT IGNORE INTO cov_t (a) VALUES (1);",
          "INSERT IGNORE INTO cov_t (a, b) VALUES (1, 2), (1, 3);",
        ],
        {
          note: "IGNORE turns the strict-mode errors into warnings: a row that fails is skipped or keeps its old value (ADR 0066 Decision 5.4).",
          setup: dmlTables,
        },
      ),
      item(
        "INSERT ... PARTITION (partition_name [, partition_name] ...)",
        doc("insert"),
        [
          "INSERT INTO cov_t PARTITION (cov_p0) (a) VALUES (1);",
          "INSERT INTO cov_t PARTITION (cov_p0, cov_p1) (a) VALUES (5);",
        ],
        {
          note: "The inserted rows must fall in the listed partitions, else the statement fails with error 1729 (partitioning-selection.html); the probe values fit, and the engine accepted them on the pinned 8.4.13.1 server (native-confirmed). The partitioned-table setup is owned by the tables roadmap (ADR 0067), so the analyzer reads these probes blocked by setup until it lands.",
          setup: partitionedTables,
        },
      ),
      item(
        "INSERT ... AS row_alias [(col_alias, ...)]",
        doc("insert-on-duplicate"),
        [
          "INSERT INTO cov_t (a, b) VALUES (1, 2) AS new ON DUPLICATE KEY UPDATE b = new.b;",
          "INSERT INTO cov_t (a, b) VALUES (1, 2) AS new (x, y) ON DUPLICATE KEY UPDATE b = x + y;",
          "INSERT INTO cov_t SET a = 1, b = 2 AS new ON DUPLICATE KEY UPDATE b = new.a + new.b;",
          "INSERT INTO cov_t (a) SELECT a FROM cov_u LIMIT 1;",
        ],
        {
          note: "A row alias with optional column aliases follows the VALUES or SET clause and refers to the row to be inserted (insert-on-duplicate.html); the third probe is the manual's own SET example shape. The insert.html synopsis grants AS row_alias only to the VALUES and SET forms: the fourth probe is the control INSERT ... SELECT without a row alias, and the rejection probe is the identical statement with AS new at the end — the LIMIT keeps AS new from binding as a table alias, so the engine refuses it at AS — native-confirmed on the pinned 8.4.13.1 server: the control probe is accepted and the rejection probe is refused (the validator reports the refusal without its message text).",
          rejects: ["INSERT INTO cov_t (a) SELECT a FROM cov_u LIMIT 1 AS new;"],
          setup: dmlTables,
        },
      ),
      item(
        "INSERT ... ON DUPLICATE KEY UPDATE assignment_list",
        doc("insert-on-duplicate"),
        [
          "INSERT INTO cov_t (a, b) VALUES (1, 2) ON DUPLICATE KEY UPDATE b = 3;",
          "INSERT INTO cov_t (a, b) VALUES (1, 2), (3, 4) ON DUPLICATE KEY UPDATE b = b + 1;",
          "INSERT INTO cov_t (a, b, c) VALUES (1, 2, 10) ON DUPLICATE KEY UPDATE b = 3, c = 20;",
        ],
        {
          note: "Every unique index and the primary key arbitrate the duplicate (insert-on-duplicate.html, ADR 0066 Decision 5.2), and the clause can contain multiple column assignments separated by commas (insert-on-duplicate.html). The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: dmlTables,
        },
      ),
      item(
        "INSERT ... ON DUPLICATE KEY UPDATE with VALUES(col_name)",
        doc("insert-on-duplicate"),
        [
          "INSERT INTO cov_t (a, b) VALUES (1, 2) ON DUPLICATE KEY UPDATE b = VALUES(b);",
          "INSERT INTO cov_t (a, b, c) VALUES (1, 2, 3) ON DUPLICATE KEY UPDATE c = VALUES(a) + VALUES(b);",
          "INSERT INTO cov_t (a, b) SELECT a, b FROM cov_u ON DUPLICATE KEY UPDATE b = VALUES(b);",
        ],
        {
          note: "VALUES(col_name) refers to the value that would have been inserted; deprecated and subject to removal, but still run by 8.4 (insert-on-duplicate.html, ADR 0066 Open question 6). The second probe is the manual's own example shape, and the third is the manual's INSERT ... SELECT shape, which insert-on-duplicate.html documents as throwing a warning. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: dmlTables,
        },
      ),
    ],
    title: "INSERT",
  },
  {
    items: [
      item(
        "REPLACE [INTO] tbl_name [(col_name, ...)] {VALUES | VALUE} (value_list) [, (value_list)] ...",
        doc("replace"),
        [
          "REPLACE INTO cov_t (a, b) VALUES (1, 2);",
          "REPLACE cov_t (a, b) VALUES (1, 2);",
          "REPLACE INTO cov_t (a, b) VALUE (1, 2);",
          "REPLACE INTO cov_t (a, b, c) VALUES (1, 2, 10), (3, 4, 20);",
          "REPLACE INTO cov_t (a, b, c) VALUE (1, 2, 10), (3, 4, 20);",
        ],
        {
          note: "REPLACE works exactly like INSERT, except that a row conflicting on a PRIMARY KEY or UNIQUE index is deleted before the new row is inserted (replace.html); VALUE is a synonym for VALUES. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: dmlTables,
        },
      ),
      item(
        "REPLACE ... VALUES row_constructor_list",
        doc("replace"),
        ["REPLACE INTO cov_t (a, b) VALUES ROW(1, 2), ROW(3, 4);"],
        { setup: dmlTables },
      ),
      item(
        "REPLACE ... SET assignment_list",
        doc("replace"),
        ["REPLACE INTO cov_t SET a = 1, b = 2;"],
        { setup: dmlTables },
      ),
      item(
        "REPLACE ... value: DEFAULT",
        doc("replace"),
        [
          "REPLACE INTO cov_t (a, b) VALUES (1, DEFAULT);",
          "REPLACE INTO cov_t SET a = 1, b = DEFAULT;",
        ],
        {
          note: "value: {expr | DEFAULT} in the replace.html synopsis; DEFAULT sets the column to its default value, in the VALUES list and in SET. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: dmlTables,
        },
      ),
      item(
        "REPLACE ... DEFAULT(col_name) in a value expression",
        doc("replace"),
        ["REPLACE INTO cov_t (a, c) VALUES (1, DEFAULT(b));"],
        {
          note: "In expressions, DEFAULT(col_name) produces the default value of the named column (insert.html), and REPLACE shares that value grammar (replace.html value: {expr | DEFAULT}). The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: dmlTables,
        },
      ),
      item(
        "REPLACE ... SELECT ...",
        doc("replace"),
        ["REPLACE INTO cov_t (a, b, c) SELECT a, b, c FROM cov_u;"],
        { setup: dmlTables },
      ),
      item(
        "REPLACE ... TABLE table_name",
        doc("replace"),
        ["REPLACE INTO cov_t (a, b, c) TABLE cov_u;"],
        { setup: dmlTables },
      ),
      item(
        "REPLACE LOW_PRIORITY ...",
        doc("replace"),
        ["REPLACE LOW_PRIORITY INTO cov_t (a) VALUES (1);"],
        { setup: dmlTables },
      ),
      item("REPLACE DELAYED ...", doc("replace"), ["REPLACE DELAYED INTO cov_t (a) VALUES (1);"], {
        note: "The server recognizes but ignores DELAYED in 8.4 and generates an ER_WARN_LEGACY_SYNTAX_CONVERTED warning (replace.html).",
        setup: dmlTables,
      }),
      item(
        "REPLACE ... PARTITION (partition_name [, partition_name] ...)",
        doc("replace"),
        [
          "REPLACE INTO cov_t PARTITION (cov_p0) (a) VALUES (1);",
          "REPLACE INTO cov_t PARTITION (cov_p0, cov_p1) (a) VALUES (5);",
        ],
        {
          note: "As with INSERT, a row outside the listed partitions fails with error 1729 (partitioning-selection.html); the engine accepted the probe on the pinned 8.4.13.1 server (native-confirmed). The partitioned-table setup is owned by the tables roadmap (ADR 0067), so the analyzer reads it blocked by setup until it lands. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: partitionedTables,
        },
      ),
    ],
    title: "REPLACE",
  },
  {
    items: [
      item(
        "UPDATE table_reference SET assignment_list [WHERE where_condition] (single-table)",
        doc("update"),
        [
          "UPDATE cov_t SET b = 1;",
          "UPDATE cov_t SET b = 1 WHERE a = 1;",
          "UPDATE cov_t SET b = 1, c = 2 WHERE a = 1;",
        ],
        {
          note: "You cannot update a table and select directly from the same table in a subquery (update.html, error 1093) — native-confirmed refusal on the pinned 8.4.13.1 server; the derived-table workaround is not probed (ADR 0066 Decision 5.6).",
          rejects: ["UPDATE cov_t SET b = 1 WHERE a IN (SELECT a FROM cov_t);"],
          setup: dmlTables,
        },
      ),
      item(
        "UPDATE ... [[AS] alias] (single-table)",
        doc("update"),
        [
          "UPDATE cov_t AS cov_x SET cov_x.b = 1 WHERE cov_x.a = 1;",
          "UPDATE cov_t cov_x SET cov_x.b = 1;",
        ],
        {
          note: "The single-table syntax takes a table_reference, which the join.html grammar allows to carry an alias.",
          setup: dmlTables,
        },
      ),
      item(
        "UPDATE ... [ORDER BY ...] [LIMIT row_count] (single-table)",
        doc("update"),
        [
          "UPDATE cov_t SET b = 1 ORDER BY a;",
          "UPDATE cov_t SET b = 1 ORDER BY a LIMIT 1;",
          "UPDATE cov_t SET b = 1 LIMIT 1;",
        ],
        {
          note: "ORDER BY and LIMIT are single-table only (update.html).",
          setup: dmlTables,
        },
      ),
      item(
        "UPDATE LOW_PRIORITY ...",
        doc("update"),
        [
          "UPDATE LOW_PRIORITY cov_t SET b = 1;",
          "UPDATE LOW_PRIORITY cov_t, cov_u SET cov_t.b = 1 WHERE cov_t.a = cov_u.a;",
          "UPDATE LOW_PRIORITY cov_t JOIN cov_u ON cov_t.a = cov_u.a SET cov_t.b = 1;",
        ],
        {
          note: "LOW_PRIORITY applies to the single-table syntax and to both multiple-table forms, comma and JOIN (update.html). The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: dmlTables,
        },
      ),
      item(
        "UPDATE IGNORE ...",
        doc("update"),
        [
          "UPDATE IGNORE cov_t SET b = 1;",
          "UPDATE IGNORE cov_t SET b = 1 WHERE a = 1;",
          "UPDATE IGNORE cov_t, cov_u SET cov_t.b = 1 WHERE cov_t.a = cov_u.a;",
          "UPDATE IGNORE cov_t JOIN cov_u ON cov_t.a = cov_u.a SET cov_t.b = 1;",
        ],
        {
          note: "IGNORE turns the strict-mode errors into warnings (ADR 0066 Decision 5.4) and applies to both update.html syntaxes, single-table and multiple-table (comma and JOIN). The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: dmlTables,
        },
      ),
      item("UPDATE ... SET col_name = DEFAULT", doc("update"), ["UPDATE cov_t SET b = DEFAULT;"], {
        note: "value: {expr | DEFAULT} in the update.html synopsis.",
        setup: dmlTables,
      }),
      item(
        "UPDATE ... index hint: USE INDEX (index_list)",
        doc("index-hints"),
        ["UPDATE cov_t USE INDEX (cov_idx) SET b = 1 WHERE a = 1;"],
        {
          note: "Index hints apply to SELECT and UPDATE statements (index-hints.html), following the table name in the update.html table_reference. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: indexedTables,
        },
      ),
      item(
        "UPDATE ... PARTITION (partition_name [, ...]) (single-table)",
        doc("update"),
        [
          "UPDATE cov_t PARTITION (cov_p0) SET a = 1;",
          "UPDATE cov_t PARTITION (cov_p0, cov_p1) SET a = 1;",
        ],
        {
          note: "Both the single-table and multiple-table forms support PARTITION as part of a table reference (update.html); the engine accepted the probe on the pinned 8.4.13.1 server (native-confirmed). The partitioned-table setup is owned by the tables roadmap (ADR 0067), so the analyzer reads it blocked by setup until it lands. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: partitionedTables,
        },
      ),
      item(
        "UPDATE table_references SET assignment_list [WHERE where_condition] (multiple-table)",
        doc("update"),
        [
          "UPDATE cov_t, cov_u SET cov_t.b = 1, cov_u.c = 2 WHERE cov_t.a = cov_u.a;",
          "UPDATE cov_t JOIN cov_u ON cov_t.a = cov_u.a SET cov_t.b = 1, cov_u.b = 2;",
        ],
        {
          note: "For the multiple-table syntax, ORDER BY and LIMIT cannot be used (update.html) — both MYQ-08 rejection probes are native-confirmed refusals on the pinned 8.4.13.1 server.",
          rejects: [
            "UPDATE cov_t, cov_u SET cov_t.b = 1 ORDER BY cov_t.a;",
            "UPDATE cov_t, cov_u SET cov_t.b = 1 LIMIT 1;",
          ],
          setup: dmlTables,
        },
      ),
      item(
        "UPDATE ... PARTITION (...) (multiple-table)",
        doc("update"),
        ["UPDATE cov_t PARTITION (cov_p0) JOIN cov_u ON cov_t.a = cov_u.a SET cov_t.a = 1;"],
        {
          note: "PARTITION as part of a table reference of a multiple-table UPDATE (update.html) — native-confirmed on the pinned 8.4.13.1 server. The partitioned-table setup is owned by the tables roadmap (ADR 0067), so the analyzer reads it blocked by setup until it lands.",
          setup: partitionedTables,
        },
      ),
    ],
    title: "UPDATE",
  },
  {
    items: [
      item(
        "DELETE FROM tbl_name [WHERE where_condition] (single-table)",
        doc("delete"),
        ["DELETE FROM cov_t;", "DELETE FROM cov_t WHERE a = 1;"],
        {
          note: "You cannot delete from a table and select from the same table in a subquery (delete.html, error 1093) — native-confirmed refusal on the pinned 8.4.13.1 server.",
          rejects: ["DELETE FROM cov_t WHERE a IN (SELECT a FROM cov_t);"],
          setup: dmlTables,
        },
      ),
      item(
        "DELETE ... [[AS] tbl_alias] (single-table)",
        doc("delete"),
        [
          "DELETE FROM cov_t AS cov_x WHERE cov_x.a = 1;",
          "DELETE FROM cov_t cov_x WHERE cov_x.a = 1;",
        ],
        { setup: dmlTables },
      ),
      item(
        "DELETE ... [ORDER BY ...] [LIMIT row_count] (single-table)",
        doc("delete"),
        ["DELETE FROM cov_t ORDER BY a LIMIT 1;", "DELETE FROM cov_t LIMIT 1;"],
        {
          note: "ORDER BY and LIMIT apply to single-table deletes only (delete.html).",
          setup: dmlTables,
        },
      ),
      item(
        "DELETE LOW_PRIORITY ...",
        doc("delete"),
        [
          "DELETE LOW_PRIORITY FROM cov_t WHERE a = 1;",
          "DELETE LOW_PRIORITY cov_t FROM cov_t, cov_u WHERE cov_t.a = cov_u.a;",
          "DELETE LOW_PRIORITY FROM cov_t USING cov_t, cov_u WHERE cov_t.a = cov_u.a;",
        ],
        {
          note: "LOW_PRIORITY applies to the single-table syntax and to both multiple-table productions, FROM and USING (delete.html). The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: dmlTables,
        },
      ),
      item(
        "DELETE QUICK ...",
        doc("delete"),
        [
          "DELETE QUICK FROM cov_t WHERE a = 1;",
          "DELETE QUICK cov_t FROM cov_t, cov_u WHERE cov_t.a = cov_u.a;",
          "DELETE QUICK FROM cov_t USING cov_t, cov_u WHERE cov_t.a = cov_u.a;",
        ],
        {
          note: "QUICK is documented for MyISAM, where the engine does not merge index leaves during delete (delete.html); on the default InnoDB engine it is accepted — native-confirmed on the pinned 8.4.13.1 server. QUICK also applies to both multiple-table productions (delete.html). The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: dmlTables,
        },
      ),
      item(
        "DELETE IGNORE ...",
        doc("delete"),
        [
          "DELETE IGNORE FROM cov_t WHERE a = 1;",
          "DELETE IGNORE cov_t FROM cov_t, cov_u WHERE cov_t.a = cov_u.a;",
          "DELETE IGNORE FROM cov_t USING cov_t, cov_u WHERE cov_t.a = cov_u.a;",
        ],
        {
          note: "IGNORE also applies to the multiple-table syntax, on both the FROM and USING productions (delete.html). The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: dmlTables,
        },
      ),
      item(
        "DELETE ... PARTITION (partition_name [, ...]) (single-table)",
        doc("delete"),
        [
          "DELETE FROM cov_t PARTITION (cov_p0) WHERE a = 1;",
          "DELETE FROM cov_t PARTITION (cov_p0, cov_p1) WHERE a = 1;",
        ],
        {
          note: "DELETE supports explicit partition selection (delete.html, partitioning-selection.html); the engine accepted the probe on the pinned 8.4.13.1 server (native-confirmed). The partitioned-table setup is owned by the tables roadmap (ADR 0067), so the analyzer reads it blocked by setup until it lands. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: partitionedTables,
        },
      ),
      item(
        "DELETE tbl_name[.*] [, tbl_name[.*]] ... FROM table_references [WHERE ...] (multiple-table)",
        doc("delete"),
        [
          "DELETE cov_t FROM cov_t JOIN cov_u ON cov_t.a = cov_u.a;",
          "DELETE cov_t, cov_u FROM cov_t, cov_u WHERE cov_t.a = cov_u.a;",
          "DELETE cov_t.* FROM cov_t, cov_u WHERE cov_t.a = cov_u.a;",
        ],
        {
          note: "ORDER BY and LIMIT apply to single-table deletes but not multi-table deletes (delete.html) — both MYQ-08 rejection probes are native-confirmed refusals on the pinned 8.4.13.1 server.",
          rejects: [
            "DELETE cov_t FROM cov_t, cov_u WHERE cov_t.a = cov_u.a ORDER BY cov_t.a;",
            "DELETE cov_t FROM cov_t, cov_u WHERE cov_t.a = cov_u.a LIMIT 1;",
          ],
          setup: dmlTables,
        },
      ),
      item(
        "DELETE FROM tbl_name[.*] [, tbl_name[.*]] ... USING table_references [WHERE ...] (multiple-table)",
        doc("delete"),
        [
          "DELETE FROM cov_t USING cov_t JOIN cov_u ON cov_t.a = cov_u.a;",
          "DELETE FROM cov_t, cov_u USING cov_t, cov_u WHERE cov_t.a = cov_u.a;",
          "DELETE FROM cov_t.* USING cov_t, cov_u WHERE cov_t.a = cov_u.a;",
        ],
        {
          note: "The USING production takes tbl_name[.*] targets (delete.html). The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: dmlTables,
        },
      ),
      item(
        "DELETE ... PARTITION (...) (multiple-table)",
        doc("delete"),
        [
          "DELETE cov_t FROM cov_t PARTITION (cov_p0) JOIN cov_u ON cov_t.a = cov_u.a;",
          "DELETE FROM cov_t USING cov_t PARTITION (cov_p0) JOIN cov_u ON cov_t.a = cov_u.a;",
        ],
        {
          note: "PARTITION is part of a table reference of the multiple-table DELETE, on both productions (delete.html, join.html). The partitioned-table setup is owned by the tables roadmap (ADR 0067), so the analyzer reads these probes blocked by setup until it lands. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: partitionedTables,
        },
      ),
      item(
        "DELETE ... index hint (multiple-table)",
        doc("index-hints"),
        ["DELETE cov_t FROM cov_t USE INDEX (cov_idx) JOIN cov_u ON cov_t.a = cov_u.a;"],
        {
          note: "Index hints work with multi-table DELETE statements but not with single-table DELETE (index-hints.html) — native-confirmed on the pinned 8.4.13.1 server: the multi-table probe is accepted and the single-table rejection probe is refused (the validator reports the refusal without its message text).",
          rejects: ["DELETE FROM cov_t USE INDEX (cov_idx) WHERE a = 1;"],
          setup: indexedTables,
        },
      ),
    ],
    title: "DELETE",
  },
  {
    items: [
      item(
        "TRUNCATE [TABLE] tbl_name",
        doc("truncate-table"),
        ["TRUNCATE cov_t;", "TRUNCATE TABLE cov_t;"],
        {
          note: "TRUNCATE TABLE empties a table completely and causes an implicit commit (truncate-table.html); the probes are native-confirmed on the pinned 8.4.13.1 server. The synopsis takes one tbl_name, so TRUNCATE of two tables is refused — the MYQ-08 rejection probe is a native-confirmed refusal. TRUNCATE of a view is refused too (ADR 0066 Decision 6.1, error 1146) — native-confirmed refusal.",
          rejects: ["TRUNCATE TABLE cov_t, cov_u;", "TRUNCATE TABLE cov_v;"],
          setup: `CREATE TABLE cov_t (a INT);
CREATE TABLE cov_u (a INT);
CREATE VIEW cov_v AS SELECT a FROM cov_t;`,
        },
      ),
      item(
        "TRUNCATE TABLE tbl_name with foreign keys",
        doc("truncate-table"),
        ["TRUNCATE TABLE cov_s;"],
        {
          note: "TRUNCATE TABLE fails for an InnoDB table when other tables reference it by a foreign key, but foreign key constraints between columns of the same table are permitted (truncate-table.html): cov_s self-references and can be truncated (native-confirmed on the pinned 8.4.13.1 server), cov_p is referenced by cov_c and cannot — native-confirmed refusal (error 1701 per ADR 0066).",
          rejects: ["TRUNCATE TABLE cov_p;"],
          setup: `CREATE TABLE cov_s (a INT PRIMARY KEY, b INT, FOREIGN KEY (b) REFERENCES cov_s (a));
CREATE TABLE cov_p (id INT PRIMARY KEY);
CREATE TABLE cov_c (a INT, FOREIGN KEY (a) REFERENCES cov_p (id));`,
        },
      ),
    ],
    title: "TRUNCATE",
  },
  {
    items: [
      item(
        "CREATE TABLE tbl_name [AS] query_expression",
        doc("create-table-select"),
        ["CREATE TABLE cov_ct AS SELECT a FROM cov_t;", "CREATE TABLE cov_ct SELECT a FROM cov_t;"],
        {
          note: "AS is optional (create-table-select.html). You cannot use FOR UPDATE as part of the SELECT of a CREATE TABLE ... SELECT (select.html), and two result columns of one name are refused (ADR 0066 Decision 7.3, error 1060) — both rejection probes are native-confirmed refusals on the pinned 8.4.13.1 server.",
          rejects: [
            "CREATE TABLE cov_ct AS SELECT a FROM cov_t FOR UPDATE;",
            "CREATE TABLE cov_ct AS SELECT a, a FROM cov_t;",
          ],
          setup: twoTables,
        },
      ),
      item(
        "CREATE TEMPORARY TABLE ... query_expression",
        doc("create-table-select"),
        ["CREATE TEMPORARY TABLE cov_ct AS SELECT a FROM cov_t;"],
        {
          note: "TEMPORARY tables are session-scoped; the native check opens a fresh session per probe, so the table dies with the session, as in tables.ts.",
          setup: twoTables,
        },
      ),
      item(
        "CREATE TABLE IF NOT EXISTS ... query_expression",
        doc("create-table-select"),
        ["CREATE TABLE IF NOT EXISTS cov_ct AS SELECT a FROM cov_t;"],
        {
          note: "With the table already present the engine skips the statement with a warning, as the tables.ts IF NOT EXISTS item; ADR 0036 refuses the silent skip in replay.",
          setup: `${twoTables}
CREATE TABLE cov_ct (a INT);`,
        },
      ),
      item(
        "CREATE TABLE ... (create_definition, ...) ... query_expression",
        doc("create-table-select"),
        [
          "CREATE TABLE cov_ct (m INT) SELECT a FROM cov_t;",
          "CREATE TABLE cov_ct (a BIGINT) SELECT a FROM cov_t;",
          "CREATE TABLE cov_ct (m INT PRIMARY KEY) SELECT a AS m FROM cov_t;",
          "CREATE TABLE cov_ct (m INT, n VARCHAR(20)) SELECT a AS m, b AS n FROM cov_t;",
        ],
        {
          note: "Columns named only in the CREATE TABLE part come first, and a column named in both parts takes the declared type (create-table-select.html); no index is copied from the query, so the definitions may declare them. A declared column the query does not fill needs a default — the first native run refused the PRIMARY KEY form with Field 'm' doesn't have a default value, so the corrected probe aliases the result column to m. The first three probes are native-confirmed on the pinned 8.4.13.1 server. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: twoTables,
        },
      ),
      item(
        "CREATE TABLE ... table_options ... query_expression",
        doc("create-table-select"),
        ["CREATE TABLE cov_ct ENGINE=InnoDB AS SELECT a FROM cov_t;"],
        {
          note: "Table options precede the query; using them after the SELECT results in a syntax error (create-table-select.html) — native-confirmed refusal on the pinned 8.4.13.1 server.",
          rejects: ["CREATE TABLE cov_ct AS SELECT a FROM cov_t ENGINE=InnoDB;"],
          setup: twoTables,
        },
      ),
      item(
        "CREATE TABLE ... [IGNORE | REPLACE] [AS] query_expression",
        doc("create-table-select"),
        [
          "CREATE TABLE cov_ct IGNORE AS SELECT a FROM cov_t;",
          "CREATE TABLE cov_ct REPLACE AS SELECT a FROM cov_t;",
          "CREATE TABLE cov_ct IGNORE SELECT a FROM cov_t;",
        ],
        {
          note: "IGNORE discards rows that duplicate an existing row on a unique key value, REPLACE replaces them (create-table-select.html).",
          setup: twoTables,
        },
      ),
      item(
        "CREATE TABLE ... partition_options ... query_expression",
        doc("create-table-select"),
        ["CREATE TABLE cov_ct (a INT) PARTITION BY HASH (a) PARTITIONS 2 AS SELECT a FROM cov_t;"],
        {
          note: "The create-table.html synopsis places partition_options before [IGNORE | REPLACE] [AS] query_expression — native-confirmed on the pinned 8.4.13.1 server.",
          setup: twoTables,
        },
      ),
      item(
        "CREATE TABLE ... WITH ... SELECT",
        doc("with"),
        ["CREATE TABLE cov_ct AS WITH cov_cte AS (SELECT a FROM cov_t) SELECT a FROM cov_cte;"],
        {
          note: "with.html lists CREATE TABLE ... WITH ... SELECT ..., the WITH clause immediately preceding the SELECT — native-confirmed on the pinned 8.4.13.1 server.",
          setup: twoTables,
        },
      ),
      item(
        "CREATE TABLE ... VALUES query_expression",
        doc("create-table-select"),
        [
          "CREATE TABLE cov_ct VALUES ROW(1, 3), ROW(2, 4);",
          "CREATE TABLE cov_ct SELECT * FROM (VALUES ROW(1, 3), ROW(2, 4)) AS cov_v;",
          "CREATE TABLE cov_ct SELECT * FROM (VALUES ROW(1, 3), ROW(2, 4)) AS cov_v (x, y);",
        ],
        {
          note: "create-table-select.html shows a bare VALUES query expression (its tv1 example) and a VALUES derived table with a table alias and optional column aliases (its tv2 example).",
          setup: twoTables,
        },
      ),
      item(
        "CREATE TABLE ... TABLE query_expression",
        doc("create-table-select"),
        ["CREATE TABLE cov_ct AS TABLE cov_t;", "CREATE TABLE cov_ct TABLE cov_t;"],
        {
          note: "The query_expression grammar includes an explicit table (set-operations.html) and MYQ-07 asks for a TABLE query where MySQL accepts it — native-confirmed on the pinned 8.4.13.1 server: the engine accepts CREATE TABLE ... AS TABLE ..., with or without AS. The new probes are native-confirmed on the pinned 8.4.13.1 server.",
          setup: twoTables,
        },
      ),
    ],
    title: "CREATE TABLE … SELECT",
  },
];
