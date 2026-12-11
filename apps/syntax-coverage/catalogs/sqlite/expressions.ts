// Expressions (https://sqlite.org/lang_expr.html), carried by `CREATE VIEW v AS SELECT <expr>`.
import type { Item, Section } from "../../src/catalog.ts";
import { tables } from "./setup.ts";

const expr = "https://sqlite.org/lang_expr.html";

/** An operator item: one probe per spelling, each over the columns of `t`. */
const operator = (form: string, anchor: string, ...probes: string[]): Item => ({
  form,
  probes,
  reference: `${expr}#${anchor}`,
  setup: tables,
});

export const operators: Section = {
  items: [
    operator("Unary minus (-expr)", "binaryops", "CREATE VIEW v AS SELECT -a FROM t;"),
    operator("Unary plus (+expr)", "binaryops", "CREATE VIEW v AS SELECT +a FROM t;"),
    operator("Bitwise NOT (~expr)", "binaryops", "CREATE VIEW v AS SELECT ~a FROM t;"),
    operator("Logical NOT (NOT expr)", "binaryops", "CREATE VIEW v AS SELECT NOT a FROM t;"),
    operator("Concatenation (||)", "binaryops", "CREATE VIEW v AS SELECT b || 'x' FROM t;"),
    operator("JSON extraction (->)", "extract", "CREATE VIEW v AS SELECT b -> '$.k' FROM t;"),
    operator(
      "JSON extraction as SQL value (->>)",
      "extract",
      "CREATE VIEW v AS SELECT b ->> '$.k' FROM t;",
    ),
    operator("Multiplication (*)", "binaryops", "CREATE VIEW v AS SELECT a * 2 FROM t;"),
    operator("Division (/)", "binaryops", "CREATE VIEW v AS SELECT a / 2 FROM t;"),
    operator("Modulo (%)", "binaryops", "CREATE VIEW v AS SELECT a % 2 FROM t;"),
    operator("Addition (+)", "binaryops", "CREATE VIEW v AS SELECT a + 2 FROM t;"),
    operator("Subtraction (-)", "binaryops", "CREATE VIEW v AS SELECT a - 2 FROM t;"),
    operator("Bitwise AND (&)", "binaryops", "CREATE VIEW v AS SELECT a & 2 FROM t;"),
    operator("Bitwise OR (|)", "binaryops", "CREATE VIEW v AS SELECT a | 2 FROM t;"),
    operator("Left shift (<<)", "binaryops", "CREATE VIEW v AS SELECT a << 2 FROM t;"),
    operator("Right shift (>>)", "binaryops", "CREATE VIEW v AS SELECT a >> 2 FROM t;"),
    operator("Less than (<)", "binaryops", "CREATE VIEW v AS SELECT a < 2 FROM t;"),
    operator("Less than or equal (<=)", "binaryops", "CREATE VIEW v AS SELECT a <= 2 FROM t;"),
    operator("Greater than (>)", "binaryops", "CREATE VIEW v AS SELECT a > 2 FROM t;"),
    operator("Greater than or equal (>=)", "binaryops", "CREATE VIEW v AS SELECT a >= 2 FROM t;"),
    operator(
      "Equal (= and ==)",
      "binaryops",
      "CREATE VIEW v AS SELECT a = 2 FROM t;",
      "CREATE VIEW v AS SELECT a == 2 FROM t;",
    ),
    operator(
      "Not equal (<> and !=)",
      "binaryops",
      "CREATE VIEW v AS SELECT a <> 2 FROM t;",
      "CREATE VIEW v AS SELECT a != 2 FROM t;",
    ),
    operator(
      "IS",
      "isisnot",
      "CREATE VIEW v AS SELECT a IS 2 FROM t;",
      "CREATE VIEW v AS SELECT a IS NULL FROM t;",
    ),
    operator(
      "IS NOT",
      "isisnot",
      "CREATE VIEW v AS SELECT a IS NOT 2 FROM t;",
      "CREATE VIEW v AS SELECT a IS NOT NULL FROM t;",
    ),
    operator("IS DISTINCT FROM", "isdf", "CREATE VIEW v AS SELECT a IS DISTINCT FROM 2 FROM t;"),
    operator(
      "IS NOT DISTINCT FROM",
      "isdf",
      "CREATE VIEW v AS SELECT a IS NOT DISTINCT FROM 2 FROM t;",
    ),
    operator("AND", "binaryops", "CREATE VIEW v AS SELECT a AND b FROM t;"),
    operator("OR", "binaryops", "CREATE VIEW v AS SELECT a OR b FROM t;"),
    operator(
      "COLLATE",
      "collateop",
      "CREATE VIEW v AS SELECT b COLLATE NOCASE FROM t;",
      "CREATE VIEW v AS SELECT b = 'x' COLLATE RTRIM FROM t;",
    ),
    operator(
      "LIKE / NOT LIKE",
      "like",
      "CREATE VIEW v AS SELECT b LIKE 'x%' FROM t;",
      "CREATE VIEW v AS SELECT b NOT LIKE 'x%' FROM t;",
    ),
    operator(
      "LIKE … ESCAPE",
      "like",
      "CREATE VIEW v AS SELECT b LIKE 'x!%' ESCAPE '!' FROM t;",
      "CREATE VIEW v AS SELECT b NOT LIKE 'x!%' ESCAPE '!' FROM t;",
    ),
    {
      ...operator(
        "GLOB … ESCAPE",
        "glob",
        "CREATE VIEW v AS SELECT b GLOB 'x!*' ESCAPE '!' FROM t;",
        "CREATE VIEW v AS SELECT b NOT GLOB 'x!*' ESCAPE '!' FROM t;",
      ),
      note: "The expr diagram allows ESCAPE here and the engine parses it, but the built-in glob() takes two arguments, so the view fails when queried.",
    },
    {
      ...operator(
        "REGEXP … ESCAPE",
        "regexp",
        "CREATE VIEW v AS SELECT b REGEXP 'x' ESCAPE '!' FROM t;",
        "CREATE VIEW v AS SELECT b NOT REGEXP 'x' ESCAPE '!' FROM t;",
      ),
      note: "The expr diagram allows ESCAPE after REGEXP; this build defines no regexp() function.",
    },
    {
      ...operator(
        "MATCH … ESCAPE",
        "match",
        "CREATE VIEW v AS SELECT b MATCH 'x' ESCAPE '!' FROM t;",
        "CREATE VIEW v AS SELECT b NOT MATCH 'x' ESCAPE '!' FROM t;",
      ),
      note: "The expr diagram allows ESCAPE here and the engine parses it, but the built-in match() takes two arguments, so the view fails when queried.",
    },
    operator(
      "GLOB / NOT GLOB",
      "glob",
      "CREATE VIEW v AS SELECT b GLOB 'x*' FROM t;",
      "CREATE VIEW v AS SELECT b NOT GLOB 'x*' FROM t;",
    ),
    {
      ...operator(
        "REGEXP / NOT REGEXP",
        "regexp",
        "CREATE VIEW v AS SELECT b REGEXP 'x' FROM t;",
        "CREATE VIEW v AS SELECT b NOT REGEXP 'x' FROM t;",
      ),
      note: "The operator parses, but this build defines no regexp() function: querying the view needs one.",
    },
    operator(
      "MATCH / NOT MATCH",
      "match",
      "CREATE VIEW v AS SELECT b MATCH 'x' FROM t;",
      "CREATE VIEW v AS SELECT b NOT MATCH 'x' FROM t;",
    ),
    operator("ISNULL", "binaryops", "CREATE VIEW v AS SELECT a ISNULL FROM t;"),
    operator("NOTNULL", "binaryops", "CREATE VIEW v AS SELECT a NOTNULL FROM t;"),
    operator("NOT NULL (postfix)", "binaryops", "CREATE VIEW v AS SELECT a NOT NULL FROM t;"),
    operator("BETWEEN … AND …", "between", "CREATE VIEW v AS SELECT a BETWEEN 1 AND 2 FROM t;"),
    operator(
      "NOT BETWEEN … AND …",
      "between",
      "CREATE VIEW v AS SELECT a NOT BETWEEN 1 AND 2 FROM t;",
    ),
  ],
  title: "Operators",
};

export const expressions: Section = {
  items: [
    {
      form: "Column reference",
      probes: ["CREATE VIEW v AS SELECT a FROM t;"],
      reference: expr,
      setup: tables,
    },
    {
      form: "Table-qualified column reference (table.column)",
      probes: ["CREATE VIEW v AS SELECT t.a FROM t;"],
      reference: expr,
      setup: tables,
    },
    {
      form: "Schema-qualified column reference (schema.table.column)",
      probes: ["CREATE VIEW v AS SELECT main.t.a FROM t;"],
      reference: expr,
      setup: tables,
    },
    {
      form: "Parenthesized expression",
      probes: ["CREATE VIEW v AS SELECT (1 + 2) * 3;"],
      reference: expr,
    },
    {
      form: "CAST(expr AS type-name)",
      probes: [
        "CREATE VIEW v AS SELECT CAST('1' AS INTEGER);",
        "CREATE VIEW v AS SELECT CAST('1' AS VARCHAR(10));",
        "CREATE VIEW v AS SELECT CAST('1' AS DECIMAL(10, 2));",
        "CREATE VIEW v AS SELECT CAST('1' AS UNSIGNED BIG INT);",
      ],
      reference: `${expr}#castexpr`,
    },
    {
      form: "CASE expr WHEN … THEN … [ELSE …] END",
      probes: [
        "CREATE VIEW v AS SELECT CASE a WHEN 1 THEN 'one' END FROM t;",
        "CREATE VIEW v AS SELECT CASE a WHEN 1 THEN 'one' WHEN 2 THEN 'two' ELSE 'many' END FROM t;",
      ],
      reference: `${expr}#case`,
      setup: tables,
    },
    {
      form: "CASE WHEN … THEN … [ELSE …] END",
      probes: [
        "CREATE VIEW v AS SELECT CASE WHEN a > 1 THEN 'big' END FROM t;",
        "CREATE VIEW v AS SELECT CASE WHEN a > 1 THEN 'big' WHEN a < 0 THEN 'neg' ELSE 'small' END FROM t;",
      ],
      reference: `${expr}#case`,
      setup: tables,
    },
    {
      form: "IN (expression list)",
      probes: [
        "CREATE VIEW v AS SELECT a IN (1) FROM t;",
        "CREATE VIEW v AS SELECT a IN (1, 2, 3) FROM t;",
        "CREATE VIEW v AS SELECT a NOT IN (1, 2) FROM t;",
      ],
      reference: `${expr}#in_op`,
      setup: tables,
    },
    {
      form: "IN () with an empty list",
      probes: [
        "CREATE VIEW v AS SELECT a IN () FROM t;",
        "CREATE VIEW v AS SELECT a NOT IN () FROM t;",
      ],
      reference: `${expr}#in_op`,
      setup: tables,
    },
    {
      form: "IN (subquery)",
      probes: [
        "CREATE VIEW v AS SELECT a IN (SELECT a FROM u) FROM t;",
        "CREATE VIEW v AS SELECT a NOT IN (SELECT a FROM u) FROM t;",
        "CREATE VIEW v AS SELECT a IN (VALUES (1), (2)) FROM t;",
      ],
      reference: `${expr}#in_op`,
      setup: tables,
    },
    {
      form: "IN table-name",
      probes: [
        "CREATE VIEW v AS SELECT a IN one FROM t;",
        "CREATE VIEW v AS SELECT a NOT IN main.one FROM t;",
      ],
      reference: `${expr}#in_op`,
      setup: `${tables}\nCREATE TABLE one(x);`,
    },
    {
      form: "IN table-function(…)",
      note: "The function must return a single column, like the pragma functions used here.",
      probes: [
        "CREATE VIEW v AS SELECT b IN pragma_quick_check('t') FROM t;",
        "CREATE VIEW v AS SELECT b NOT IN main.pragma_quick_check('t') FROM t;",
        "CREATE VIEW v AS SELECT b IN pragma_compile_options() FROM t;",
      ],
      reference: `${expr}#in_op`,
      setup: tables,
    },
    {
      form: "EXISTS (subquery)",
      probes: ["CREATE VIEW v AS SELECT EXISTS (SELECT 1 FROM u);"],
      reference: `${expr}#exists_op`,
      setup: tables,
    },
    {
      form: "NOT EXISTS (subquery)",
      probes: ["CREATE VIEW v AS SELECT NOT EXISTS (SELECT 1 FROM u);"],
      reference: `${expr}#exists_op`,
      setup: tables,
    },
    {
      form: "Scalar subquery",
      probes: ["CREATE VIEW v AS SELECT (SELECT max(a) FROM u);"],
      reference: `${expr}#subq`,
      setup: tables,
    },
    {
      form: "Correlated subquery",
      probes: ["CREATE VIEW v AS SELECT (SELECT d FROM u WHERE u.a = t.a) FROM t;"],
      reference: `${expr}#cosub`,
      setup: tables,
    },
    {
      form: "Row value comparison",
      probes: [
        "CREATE VIEW v AS SELECT (a, b) = (1, 'x') FROM t;",
        "CREATE VIEW v AS SELECT (a, b) < (1, 'x') FROM t;",
        "CREATE VIEW v AS SELECT (a, b) IS NOT (1, 'x') FROM t;",
      ],
      reference: "https://sqlite.org/rowvalue.html",
      setup: tables,
    },
    {
      form: "Row value with a subquery",
      probes: [
        "CREATE VIEW v AS SELECT (a, b) = (SELECT a, d FROM u) FROM t;",
        "CREATE VIEW v AS SELECT (a, b) IN (SELECT a, d FROM u) FROM t;",
      ],
      reference: "https://sqlite.org/rowvalue.html",
      setup: tables,
    },
    {
      form: "Row value BETWEEN",
      probes: ["CREATE VIEW v AS SELECT (a, b) BETWEEN (1, 'a') AND (2, 'b') FROM t;"],
      reference: "https://sqlite.org/rowvalue.html",
      setup: tables,
    },
    {
      form: "RAISE(IGNORE)",
      probes: ["CREATE TRIGGER r BEFORE INSERT ON t BEGIN SELECT RAISE(IGNORE); END;"],
      reference: "https://sqlite.org/lang_createtrigger.html#raise",
      setup: tables,
    },
    {
      form: "RAISE(ROLLBACK, message)",
      probes: ["CREATE TRIGGER r BEFORE INSERT ON t BEGIN SELECT RAISE(ROLLBACK, 'no'); END;"],
      reference: "https://sqlite.org/lang_createtrigger.html#raise",
      setup: tables,
    },
    {
      form: "RAISE(ABORT, message)",
      probes: [
        "CREATE TRIGGER r BEFORE INSERT ON t BEGIN SELECT RAISE(ABORT, 'no'); END;",
        "CREATE TRIGGER r BEFORE INSERT ON t WHEN new.a < 0 BEGIN SELECT RAISE(ABORT, 'bad ' || new.a); END;",
      ],
      reference: "https://sqlite.org/lang_createtrigger.html#raise",
      setup: tables,
    },
    {
      form: "RAISE(FAIL, message)",
      probes: ["CREATE TRIGGER r BEFORE INSERT ON t BEGIN SELECT RAISE(FAIL, 'no'); END;"],
      reference: "https://sqlite.org/lang_createtrigger.html#raise",
      setup: tables,
    },
  ],
  title: "Expressions",
};

const aggregates = "https://sqlite.org/lang_aggfunc.html";

export const functions: Section = {
  items: [
    {
      form: "Function call with arguments",
      probes: [
        "CREATE VIEW v AS SELECT abs(a) FROM t;",
        "CREATE VIEW v AS SELECT substr(b, 1, 2) FROM t;",
      ],
      reference: "https://sqlite.org/syntax/simple-function-invocation.html",
      setup: tables,
    },
    {
      form: "Function call without arguments",
      probes: ["CREATE VIEW v AS SELECT random();"],
      reference: "https://sqlite.org/syntax/simple-function-invocation.html",
    },
    {
      form: "Function call with * (count(*))",
      probes: ["CREATE VIEW v AS SELECT count(*) FROM t;"],
      reference: "https://sqlite.org/syntax/function-arguments.html",
      setup: tables,
    },
    {
      form: "Aggregate call with DISTINCT",
      probes: ["CREATE VIEW v AS SELECT count(DISTINCT a) FROM t;"],
      reference: "https://sqlite.org/syntax/aggregate-function-invocation.html",
      setup: tables,
    },
    {
      form: "Aggregate call with ORDER BY",
      probes: [
        "CREATE VIEW v AS SELECT group_concat(b ORDER BY a) FROM t;",
        "CREATE VIEW v AS SELECT string_agg(b, ',' ORDER BY a DESC, b) FROM t;",
        "CREATE VIEW v AS SELECT group_concat(DISTINCT b ORDER BY b) FROM t;",
      ],
      reference: `${aggregates}#aggorderby`,
      setup: tables,
    },
    {
      form: "Aggregate call with FILTER (WHERE …)",
      probes: [
        "CREATE VIEW v AS SELECT count(*) FILTER (WHERE a > 0) FROM t;",
        "CREATE VIEW v AS SELECT sum(DISTINCT a) FILTER (WHERE a > 0) FROM t;",
      ],
      reference: `${aggregates}#aggfilter`,
      setup: tables,
    },
    {
      form: "Window function call OVER (window-defn)",
      probes: [
        "CREATE VIEW v AS SELECT row_number() OVER () FROM t;",
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a) FROM t;",
      ],
      reference: "https://sqlite.org/windowfunctions.html",
      setup: tables,
    },
    {
      form: "Window function call OVER window-name",
      probes: ["CREATE VIEW v AS SELECT rank() OVER win FROM t WINDOW win AS (ORDER BY a);"],
      reference: "https://sqlite.org/windowfunctions.html",
      setup: tables,
    },
    {
      form: "Window function call with FILTER",
      probes: ["CREATE VIEW v AS SELECT count(*) FILTER (WHERE a > 0) OVER (ORDER BY a) FROM t;"],
      reference: "https://sqlite.org/syntax/window-function-invocation.html",
      setup: tables,
    },
    {
      form: "Window function call with *",
      probes: ["CREATE VIEW v AS SELECT count(*) OVER (PARTITION BY b) FROM t;"],
      reference: "https://sqlite.org/syntax/window-function-invocation.html",
      setup: tables,
    },
  ],
  title: "Function calls",
};

const windows = "https://sqlite.org/windowfunctions.html";

export const windowDefinitions: Section = {
  items: [
    {
      form: "PARTITION BY",
      probes: [
        "CREATE VIEW v AS SELECT sum(a) OVER (PARTITION BY b) FROM t;",
        "CREATE VIEW v AS SELECT sum(a) OVER (PARTITION BY b, c) FROM t;",
      ],
      reference: windows,
      setup: tables,
    },
    {
      form: "ORDER BY in a window",
      probes: [
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY b DESC, c NULLS LAST) FROM t;",
        "CREATE VIEW v AS SELECT sum(a) OVER (PARTITION BY b ORDER BY c) FROM t;",
      ],
      reference: windows,
      setup: tables,
    },
    {
      form: "Base window name in a window definition",
      probes: [
        "CREATE VIEW v AS SELECT sum(a) OVER (base ORDER BY c) FROM t WINDOW base AS (PARTITION BY b);",
        "CREATE VIEW v AS SELECT sum(a) OVER (base) FROM t WINDOW base AS (PARTITION BY b);",
        "CREATE VIEW v AS SELECT sum(a) OVER (base ROWS CURRENT ROW) FROM t WINDOW base AS (ORDER BY a);",
      ],
      reference: `${windows}#wchaining`,
      setup: tables,
    },
    {
      form: "WINDOW clause",
      probes: [
        "CREATE VIEW v AS SELECT sum(a) OVER w1 FROM t WINDOW w1 AS (PARTITION BY b);",
        "CREATE VIEW v AS SELECT sum(a) OVER w1, max(a) OVER w2 FROM t WINDOW w1 AS (PARTITION BY b), w2 AS (w1 ORDER BY c);",
      ],
      reference: windows,
      setup: tables,
    },
    {
      form: "Frame type ROWS",
      probes: ["CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS UNBOUNDED PRECEDING) FROM t;"],
      reference: `${windows}#frametype`,
      setup: tables,
    },
    {
      form: "Frame type RANGE",
      probes: [
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a RANGE UNBOUNDED PRECEDING) FROM t;",
      ],
      reference: `${windows}#rangetype`,
      setup: tables,
    },
    {
      form: "Frame type GROUPS",
      probes: [
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a GROUPS UNBOUNDED PRECEDING) FROM t;",
      ],
      reference: `${windows}#grouptype`,
      setup: tables,
    },
    {
      form: "Frame start only: expr PRECEDING",
      probes: ["CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS 2 PRECEDING) FROM t;"],
      reference: `${windows}#frameboundary`,
      rejects: [
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS 1 FOLLOWING) FROM t;",
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS UNBOUNDED FOLLOWING) FROM t;",
      ],
      setup: tables,
    },
    {
      form: "Frame start only: CURRENT ROW",
      probes: ["CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS CURRENT ROW) FROM t;"],
      reference: `${windows}#frameboundary`,
      setup: tables,
    },
    {
      form: "Frame BETWEEN UNBOUNDED PRECEDING AND …",
      probes: [
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) FROM t;",
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) FROM t;",
      ],
      reference: `${windows}#frameboundary`,
      setup: tables,
    },
    {
      form: "Frame BETWEEN expr PRECEDING AND …",
      probes: [
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS BETWEEN 2 PRECEDING AND 1 PRECEDING) FROM t;",
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS BETWEEN 2 PRECEDING AND 1 FOLLOWING) FROM t;",
      ],
      reference: `${windows}#frameboundary`,
      setup: tables,
    },
    {
      form: "Frame BETWEEN CURRENT ROW AND …",
      probes: [
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS BETWEEN CURRENT ROW AND CURRENT ROW) FROM t;",
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING) FROM t;",
      ],
      reference: `${windows}#frameboundary`,
      rejects: [
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS BETWEEN CURRENT ROW AND 1 PRECEDING) FROM t;",
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS BETWEEN CURRENT ROW AND UNBOUNDED PRECEDING) FROM t;",
      ],
      setup: tables,
    },
    {
      form: "Frame BETWEEN expr FOLLOWING AND …",
      probes: [
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS BETWEEN 1 FOLLOWING AND 2 FOLLOWING) FROM t;",
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING) FROM t;",
      ],
      reference: `${windows}#frameboundary`,
      rejects: [
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a RANGE BETWEEN 1 FOLLOWING AND CURRENT ROW) FROM t;",
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a GROUPS BETWEEN 1 FOLLOWING AND 1 PRECEDING) FROM t;",
      ],
      setup: tables,
    },
    {
      form: "RANGE frame with expr PRECEDING / FOLLOWING",
      probes: [
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a RANGE BETWEEN 5 PRECEDING AND 5 FOLLOWING) FROM t;",
      ],
      reference: `${windows}#exprrange`,
      setup: tables,
    },
    {
      form: "EXCLUDE NO OTHERS",
      probes: [
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS CURRENT ROW EXCLUDE NO OTHERS) FROM t;",
      ],
      reference: `${windows}#wexcls`,
      setup: tables,
    },
    {
      form: "EXCLUDE CURRENT ROW",
      probes: [
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a ROWS CURRENT ROW EXCLUDE CURRENT ROW) FROM t;",
      ],
      reference: `${windows}#wexcls`,
      setup: tables,
    },
    {
      form: "EXCLUDE GROUP",
      probes: [
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a GROUPS CURRENT ROW EXCLUDE GROUP) FROM t;",
      ],
      reference: `${windows}#wexcls`,
      setup: tables,
    },
    {
      form: "EXCLUDE TIES",
      probes: [
        "CREATE VIEW v AS SELECT sum(a) OVER (ORDER BY a RANGE CURRENT ROW EXCLUDE TIES) FROM t;",
      ],
      reference: `${windows}#wexcls`,
      setup: tables,
    },
  ],
  title: "Window definitions",
};
