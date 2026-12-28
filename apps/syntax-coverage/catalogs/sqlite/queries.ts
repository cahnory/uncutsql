// SELECT clauses (https://sqlite.org/lang_select.html and https://sqlite.org/lang_with.html),
// carried by `CREATE VIEW v AS <select>`.
import type { Section } from "../../src/catalog.ts";
import { attached, tables } from "./setup.ts";

const select = "https://sqlite.org/lang_select.html";
const withClause = "https://sqlite.org/lang_with.html";

export const selectCore: Section = {
  items: [
    {
      form: "SELECT without FROM",
      probes: ["CREATE VIEW v AS SELECT 1, 'a';"],
      reference: `${select}#simpleselect`,
    },
    {
      form: "SELECT DISTINCT",
      probes: ["CREATE VIEW v AS SELECT DISTINCT a FROM t;"],
      reference: `${select}#distinct`,
      rejects: ["CREATE VIEW v AS SELECT ALL DISTINCT a FROM t;"],
      setup: tables,
    },
    {
      form: "SELECT ALL",
      probes: ["CREATE VIEW v AS SELECT ALL a FROM t;"],
      reference: `${select}#distinct`,
      setup: tables,
    },
    {
      form: "Result column with AS alias",
      probes: [
        "CREATE VIEW v AS SELECT a AS x FROM t;",
        'CREATE VIEW v AS SELECT a AS "x y" FROM t;',
      ],
      reference: `${select}#resultset`,
      setup: tables,
    },
    {
      form: "Result column with alias without AS",
      probes: ["CREATE VIEW v AS SELECT a x FROM t;"],
      reference: `${select}#resultset`,
      setup: tables,
    },
    {
      form: "Result column with a string alias",
      probes: ["CREATE VIEW v AS SELECT a AS 'x' FROM t;"],
      reference: `${select}#resultset`,
      setup: tables,
    },
    {
      form: "Result column *",
      probes: ["CREATE VIEW v AS SELECT * FROM t;"],
      reference: `${select}#resultset`,
      setup: tables,
    },
    {
      form: "Result column table.*",
      probes: [
        "CREATE VIEW v AS SELECT t.* FROM t;",
        "CREATE VIEW v AS SELECT t.*, u.* FROM t, u;",
      ],
      reference: `${select}#resultset`,
      setup: tables,
    },
    {
      form: "WHERE",
      probes: ["CREATE VIEW v AS SELECT a FROM t WHERE a > 1;"],
      reference: `${select}#whereclause`,
      rejects: [
        "SELECT a FROM t LIMIT 1 WHERE a = 1;",
        "SELECT a FROM t GROUP BY a WHERE a = 1;",
        "SELECT a FROM t ORDER BY a WHERE a = 1;",
      ],
      setup: tables,
    },
    {
      form: "GROUP BY",
      probes: [
        "CREATE VIEW v AS SELECT b, count(*) FROM t GROUP BY b;",
        "CREATE VIEW v AS SELECT b, c, count(*) FROM t GROUP BY b, c;",
      ],
      reference: `${select}#resultset`,
      setup: tables,
    },
    {
      form: "GROUP BY … HAVING",
      probes: ["CREATE VIEW v AS SELECT b FROM t GROUP BY b HAVING count(*) > 1;"],
      reference: `${select}#resultset`,
      rejects: ["SELECT b FROM t HAVING count(*) > 1 GROUP BY b;"],
      setup: tables,
    },
    {
      form: "HAVING without GROUP BY",
      probes: ["CREATE VIEW v AS SELECT count(*) FROM t HAVING count(*) > 1;"],
      reference: `${select}#resultset`,
      setup: tables,
    },
    {
      form: "VALUES as a statement",
      probes: ["CREATE VIEW v AS VALUES (1);", "CREATE VIEW v AS VALUES (1, 'a'), (2, 'b');"],
      reference: `${select}#values`,
    },
  ],
  title: "SELECT core",
};

export const from: Section = {
  items: [
    {
      form: "FROM table",
      probes: ["CREATE VIEW v AS SELECT a FROM u;"],
      reference: `${select}#fromclause`,
      setup: tables,
    },
    {
      form: "FROM schema.table",
      oneDocument: true,
      probes: [
        "CREATE VIEW v AS SELECT a FROM main.u;",
        "CREATE VIEW temp.v AS SELECT a FROM aux.x;",
      ],
      reference: `${select}#fromclause`,
      setup: attached,
    },
    {
      form: "Table alias with AS",
      probes: ["CREATE VIEW v AS SELECT tt.a FROM t AS tt;"],
      reference: `${select}#fromclause`,
      setup: tables,
    },
    {
      form: "Table alias without AS",
      probes: ["CREATE VIEW v AS SELECT tt.a FROM t tt;"],
      reference: `${select}#fromclause`,
      setup: tables,
    },
    {
      form: "INDEXED BY",
      probes: [
        "CREATE VIEW v AS SELECT a FROM t INDEXED BY t_a WHERE a = 1;",
        "CREATE VIEW v AS SELECT tt.a FROM t AS tt INDEXED BY t_a;",
      ],
      reference: "https://sqlite.org/lang_indexedby.html",
      setup: tables,
    },
    {
      form: "NOT INDEXED",
      probes: ["CREATE VIEW v AS SELECT a FROM t NOT INDEXED WHERE a = 1;"],
      reference: "https://sqlite.org/lang_indexedby.html",
      setup: tables,
    },
    {
      form: "Subquery in FROM",
      probes: [
        "CREATE VIEW v AS SELECT x FROM (SELECT a AS x FROM t);",
        "CREATE VIEW v AS SELECT s.x FROM (SELECT a AS x FROM t) AS s;",
        "CREATE VIEW v AS SELECT s.x FROM (SELECT a AS x FROM t) s;",
      ],
      reference: `${select}#fromclause`,
      setup: tables,
    },
    {
      form: "VALUES in FROM",
      probes: ["CREATE VIEW v AS SELECT column1 FROM (VALUES (1), (2));"],
      reference: `${select}#values`,
    },
    {
      form: "Table-valued function in FROM",
      probes: [
        "CREATE VIEW v AS SELECT value FROM json_each('[1, 2]');",
        "CREATE VIEW v AS SELECT j.value FROM json_each('[1, 2]') AS j;",
        "CREATE VIEW v AS SELECT j.value FROM json_each('[1, 2]') j;",
        "CREATE VIEW v AS SELECT value FROM main.json_each('[1]');",
        "CREATE VIEW v AS SELECT a, value FROM t, json_each(t.b);",
      ],
      reference: `${select}#tabfunc1`,
      setup: tables,
    },
    {
      form: "Table-valued function with several arguments",
      probes: [`CREATE VIEW v AS SELECT value FROM json_each('{"k": [1, 2]}', '$.k');`],
      reference: `${select}#tabfunc1`,
    },
    {
      form: "Comma join (FROM a, b)",
      probes: ["CREATE VIEW v AS SELECT b, d FROM t, u;"],
      reference: `${select}#fromclause`,
      setup: tables,
    },
    {
      form: "Parenthesized table list",
      probes: ["CREATE VIEW v AS SELECT b, d FROM (t, u);"],
      reference: "https://sqlite.org/syntax/table-or-subquery.html",
      setup: tables,
    },
    {
      form: "Parenthesized join",
      probes: [
        "CREATE VIEW v AS SELECT b, d FROM (t JOIN u USING (a));",
        "CREATE VIEW v AS SELECT t.b, d, x.c FROM (t JOIN u USING (a)) JOIN t AS x ON x.a = u.a;",
      ],
      reference: "https://sqlite.org/syntax/table-or-subquery.html",
      setup: tables,
    },
  ],
  title: "FROM clause",
};

const join = (form: string, anchor: string, ...probes: string[]) => ({
  form,
  probes,
  reference: `${select}#${anchor}`,
  setup: tables,
});

export const joins: Section = {
  items: [
    join("JOIN", "fromclause", "CREATE VIEW v AS SELECT b, d FROM t JOIN u ON t.a = u.a;"),
    join(
      "INNER JOIN",
      "fromclause",
      "CREATE VIEW v AS SELECT b, d FROM t INNER JOIN u ON t.a = u.a;",
    ),
    join("CROSS JOIN", "crossjoin", "CREATE VIEW v AS SELECT b, d FROM t CROSS JOIN u;"),
    join(
      "LEFT [OUTER] JOIN",
      "fromclause",
      "CREATE VIEW v AS SELECT b, d FROM t LEFT JOIN u ON t.a = u.a;",
      "CREATE VIEW v AS SELECT b, d FROM t LEFT OUTER JOIN u ON t.a = u.a;",
    ),
    join(
      "RIGHT [OUTER] JOIN",
      "rjoin",
      "CREATE VIEW v AS SELECT b, d FROM t RIGHT JOIN u ON t.a = u.a;",
      "CREATE VIEW v AS SELECT b, d FROM t RIGHT OUTER JOIN u ON t.a = u.a;",
    ),
    join(
      "FULL [OUTER] JOIN",
      "fulljoin",
      "CREATE VIEW v AS SELECT b, d FROM t FULL JOIN u ON t.a = u.a;",
      "CREATE VIEW v AS SELECT b, d FROM t FULL OUTER JOIN u ON t.a = u.a;",
    ),
    {
      ...join(
        "NATURAL JOIN",
        "fromclause",
        "CREATE VIEW v AS SELECT b, d FROM t NATURAL JOIN u;",
        "CREATE VIEW v AS SELECT b, d FROM t NATURAL INNER JOIN u;",
        "CREATE VIEW v AS SELECT b, d FROM t NATURAL CROSS JOIN u;",
      ),
      rejects: [
        "SELECT b FROM t NATURAL JOIN u ON t.a = u.a;",
        "SELECT b FROM t NATURAL JOIN u USING (a);",
        "SELECT b FROM t OUTER JOIN u;",
        "SELECT b FROM t INNER OUTER JOIN u;",
      ],
    },
    join(
      "NATURAL LEFT / RIGHT / FULL [OUTER] JOIN",
      "fromclause",
      "CREATE VIEW v AS SELECT b, d FROM t NATURAL LEFT JOIN u;",
      "CREATE VIEW v AS SELECT b, d FROM t NATURAL LEFT OUTER JOIN u;",
      "CREATE VIEW v AS SELECT b, d FROM t NATURAL RIGHT JOIN u;",
      "CREATE VIEW v AS SELECT b, d FROM t NATURAL FULL OUTER JOIN u;",
    ),
    join(
      "Join without a constraint",
      "fromclause",
      "CREATE VIEW v AS SELECT b, d FROM t JOIN u;",
      "CREATE VIEW v AS SELECT b, d FROM t LEFT JOIN u;",
    ),
    join(
      "Join constraint ON",
      "fromclause",
      "CREATE VIEW v AS SELECT b, d FROM t JOIN u ON t.a = u.a AND d > 0;",
    ),
    join(
      "Join constraint USING",
      "fromclause",
      "CREATE VIEW v AS SELECT b, d FROM t JOIN u USING (a);",
      "CREATE VIEW v AS SELECT x.b FROM t AS x JOIN t AS y USING (a, b);",
    ),
    join(
      "Chain of joins",
      "fromclause",
      "CREATE VIEW v AS SELECT x.b FROM t AS x JOIN u ON x.a = u.a LEFT JOIN t AS y ON y.a = u.a, u AS z;",
    ),
  ],
  title: "Joins",
};

export const compound: Section = {
  items: [
    {
      form: "UNION",
      probes: ["CREATE VIEW v AS SELECT a FROM t UNION SELECT a FROM u;"],
      reference: `${select}#compound`,
      setup: tables,
    },
    {
      form: "UNION ALL",
      probes: ["CREATE VIEW v AS SELECT a FROM t UNION ALL SELECT a FROM u;"],
      reference: `${select}#compound`,
      setup: tables,
    },
    {
      form: "INTERSECT",
      probes: ["CREATE VIEW v AS SELECT a FROM t INTERSECT SELECT a FROM u;"],
      reference: `${select}#compound`,
      setup: tables,
    },
    {
      form: "EXCEPT",
      probes: ["CREATE VIEW v AS SELECT a FROM t EXCEPT SELECT a FROM u;"],
      reference: `${select}#compound`,
      setup: tables,
    },
    {
      form: "Compound of several SELECTs and VALUES",
      probes: [
        "CREATE VIEW v AS SELECT a FROM t UNION SELECT a FROM u EXCEPT VALUES (1) INTERSECT SELECT 2;",
      ],
      reference: `${select}#compound`,
      setup: tables,
    },
    {
      form: "ORDER BY",
      probes: [
        "CREATE VIEW v AS SELECT a FROM t ORDER BY a;",
        "CREATE VIEW v AS SELECT a, b FROM t ORDER BY a, b;",
        "CREATE VIEW v AS SELECT a, b FROM t ORDER BY 2;",
      ],
      reference: `${select}#orderby`,
      setup: tables,
    },
    {
      form: "ORDER BY … ASC / DESC",
      probes: [
        "CREATE VIEW v AS SELECT a FROM t ORDER BY a ASC;",
        "CREATE VIEW v AS SELECT a FROM t ORDER BY a DESC;",
      ],
      reference: `${select}#orderby`,
      setup: tables,
    },
    {
      form: "ORDER BY … COLLATE",
      probes: ["CREATE VIEW v AS SELECT b FROM t ORDER BY b COLLATE NOCASE DESC;"],
      reference: `${select}#orderby`,
      setup: tables,
    },
    {
      form: "ORDER BY … NULLS FIRST / NULLS LAST",
      probes: [
        "CREATE VIEW v AS SELECT a FROM t ORDER BY a NULLS FIRST;",
        "CREATE VIEW v AS SELECT a FROM t ORDER BY a DESC NULLS LAST;",
      ],
      reference: `${select}#nullslast`,
      setup: tables,
    },
    {
      form: "ORDER BY on a compound SELECT",
      probes: ["CREATE VIEW v AS SELECT a FROM t UNION SELECT a FROM u ORDER BY 1 DESC;"],
      reference: `${select}#orderby`,
      rejects: [
        "SELECT a FROM t ORDER BY a UNION SELECT a FROM u;",
        "SELECT a FROM t LIMIT 1 UNION SELECT a FROM u;",
      ],
      setup: tables,
    },
    {
      form: "LIMIT",
      probes: [
        "CREATE VIEW v AS SELECT a FROM t LIMIT 10;",
        "CREATE VIEW v AS SELECT a FROM t LIMIT 5 + 5;",
      ],
      reference: `${select}#limitoffset`,
      setup: tables,
    },
    {
      form: "LIMIT … OFFSET",
      probes: ["CREATE VIEW v AS SELECT a FROM t LIMIT 10 OFFSET 5;"],
      reference: `${select}#limitoffset`,
      rejects: [
        "SELECT a FROM t OFFSET 5;",
        "SELECT a FROM t OFFSET 5 LIMIT 10;",
        "SELECT a FROM t LIMIT 10 ORDER BY a;",
      ],
      setup: tables,
    },
    {
      form: "LIMIT offset, count",
      probes: ["CREATE VIEW v AS SELECT a FROM t LIMIT 5, 10;"],
      reference: `${select}#limitoffset`,
      setup: tables,
    },
    {
      form: "LIMIT on a compound SELECT",
      probes: [
        "CREATE VIEW v AS SELECT a FROM t UNION ALL SELECT a FROM u ORDER BY 1 LIMIT 3 OFFSET 1;",
      ],
      reference: `${select}#limitoffset`,
      setup: tables,
    },
  ],
  title: "Compound SELECT, ORDER BY and LIMIT",
};

export const ctes: Section = {
  items: [
    {
      form: "WITH common table expression",
      probes: ["CREATE VIEW v AS WITH c AS (SELECT a FROM t) SELECT a FROM c;"],
      reference: `${withClause}#ordinarycte`,
      setup: tables,
    },
    {
      form: "CTE with a column list",
      probes: ["CREATE VIEW v AS WITH c(x, y) AS (SELECT a, b FROM t) SELECT x, y FROM c;"],
      reference: `${withClause}#ordinarycte`,
      setup: tables,
    },
    {
      form: "Several CTEs",
      probes: [
        "CREATE VIEW v AS WITH c1 AS (SELECT a FROM t), c2 AS (SELECT a FROM c1) SELECT a FROM c2;",
      ],
      reference: `${withClause}#ordinarycte`,
      setup: tables,
    },
    {
      form: "AS MATERIALIZED",
      probes: ["CREATE VIEW v AS WITH c AS MATERIALIZED (SELECT a FROM t) SELECT a FROM c;"],
      reference: withClause,
      setup: tables,
    },
    {
      form: "AS NOT MATERIALIZED",
      probes: ["CREATE VIEW v AS WITH c AS NOT MATERIALIZED (SELECT a FROM t) SELECT a FROM c;"],
      reference: withClause,
      setup: tables,
    },
    {
      form: "WITH RECURSIVE",
      probes: [
        "CREATE VIEW v AS WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5) SELECT i FROM n;",
        "CREATE VIEW v AS WITH RECURSIVE n(i) AS (VALUES (1) UNION SELECT i + 1 FROM n WHERE i < 5) SELECT i FROM n;",
      ],
      reference: `${withClause}#recursivecte`,
    },
    {
      form: "Recursive CTE without RECURSIVE",
      probes: [
        "CREATE VIEW v AS WITH n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5) SELECT i FROM n;",
      ],
      reference: `${withClause}#recursivecte`,
    },
    {
      form: "Recursive CTE with ORDER BY and LIMIT",
      probes: [
        "CREATE VIEW v AS WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n ORDER BY 1 LIMIT 5) SELECT i FROM n;",
      ],
      reference: `${withClause}#withorderby`,
    },
    {
      form: "Recursive CTE with several recursive SELECTs",
      probes: [
        "CREATE VIEW v AS WITH RECURSIVE n(i) AS (SELECT 1 UNION SELECT i + 1 FROM n WHERE i < 5 UNION SELECT i + 2 FROM n WHERE i < 5) SELECT i FROM n;",
      ],
      reference: `${withClause}#recursivecte`,
    },
    {
      form: "WITH in a subquery",
      probes: [
        "CREATE VIEW v AS SELECT x FROM (WITH c AS (SELECT a AS x FROM t) SELECT x FROM c);",
        "CREATE VIEW v AS SELECT a IN (WITH c AS (SELECT 1) SELECT * FROM c) FROM t;",
      ],
      reference: withClause,
      setup: tables,
    },
    {
      form: "WITH before a compound SELECT",
      probes: [
        "CREATE VIEW v AS WITH c AS (SELECT a FROM t) SELECT a FROM c UNION SELECT a FROM u ORDER BY 1;",
      ],
      reference: withClause,
      setup: tables,
    },
  ],
  title: "WITH clause",
};
