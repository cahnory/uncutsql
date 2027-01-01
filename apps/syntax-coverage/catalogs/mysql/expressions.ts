// MySQL 8.4 lexical structure, literals, variables, value expressions, operators, casts,
// special-syntax functions, aggregate and window functions, subqueries, JSON and full-text
// search. Expressions are measured inside `CREATE VIEW cov_v AS SELECT <expr> AS x;` (with
// `FROM cov_s` when they read columns), so a missing top-level SELECT does not hide them.
// MySQL refuses user and system variables in views (ER_VIEW_SELECT_VARIABLE), so the Variables
// section uses top-level SELECT, as the roadmap specifies. Forms come from the MySQL 8.4
// Reference Manual, never from what the dialect parses.
import type { Item, Section } from "../../src/catalog.ts";
import { doc, expressionSetup, item, view } from "./setup.ts";

/** What a form carries besides its form name, reference and probes. */
interface FormOptions {
  readonly note?: string;
  readonly rejects?: readonly string[];
  readonly setup?: string;
  readonly skipNative?: string;
}

/** A form whose probes are literal-only expressions measured in a view. */
const expr = (
  form: string,
  reference: string,
  exprs: readonly string[],
  options: FormOptions = {},
): Item =>
  item(
    form,
    reference,
    exprs.map((e) => view(e)),
    options,
  );

/** A form whose probes read the columns of cov_s, created by expressionSetup. */
const col = (
  form: string,
  reference: string,
  exprs: readonly string[],
  options: FormOptions = {},
): Item =>
  item(
    form,
    reference,
    exprs.map((e) => view(e, true)),
    { setup: expressionSetup, ...options },
  );

/** Full-text probes need a table with FULLTEXT indexes matching the MATCH() column lists. */
const fullTextSetup = `CREATE TABLE cov_ft (
  id INT PRIMARY KEY,
  title VARCHAR(200),
  body TEXT,
  FULLTEXT (title, body),
  FULLTEXT (body)
);`;

/** The declared GET_FORMAT alternatives, probed as their full product: 4 types × 5 formats. */
const getFormatTypes = ["DATE", "TIME", "DATETIME", "TIMESTAMP"] as const;
const getFormatFormats = ["EUR", "USA", "JIS", "ISO", "INTERNAL"] as const;
const getFormatExprs: readonly string[] = getFormatTypes.flatMap((type) =>
  getFormatFormats.map((format) => `GET_FORMAT(${type}, '${format}')`),
);

export const expressionSections: Section[] = [
  {
    items: [
      item(
        "Unquoted identifier",
        doc("identifiers"),
        [
          "CREATE TABLE cov_t (col_1$ INT);",
          "CREATE TABLE cov_t (MixedCase INT);",
          "CREATE TABLE cov_t (1a INT);",
        ],
        {
          rejects: [
            "CREATE TABLE cov_t (select INT);",
            "CREATE TABLE cov_t (interval INT);",
            "CREATE TABLE cov_t (match INT);",
            "CREATE TABLE cov_t (123 INT);",
          ],
        },
      ),
      item("Non-ASCII identifier", doc("identifiers"), ["CREATE TABLE cov_t (café INT);"]),
      item(
        "Quoted identifier `…`",
        doc("identifiers"),
        [
          "CREATE TABLE cov_t (`my col` INT);",
          "CREATE TABLE cov_t (`select` INT);",
          "CREATE TABLE cov_t (`123` INT);",
        ],
        {
          rejects: ['CREATE TABLE cov_t ("x" INT);', "CREATE TABLE cov_t (`a ` INT);"],
        },
      ),
      item("Quoted identifier with a doubled backtick", doc("identifiers"), [
        "CREATE TABLE cov_t (`a``b` INT);",
      ]),
      item("Reserved word after a qualifier period", doc("identifier-qualifiers"), [
        "CREATE TABLE cov_db.interval (a INT);",
      ]),
      col("Qualifier period need not be contiguous", doc("identifier-qualifiers"), ["cov_s . i"]),
      item("Case-insensitive keywords", doc("keywords"), [
        "create view cov_v as select 1 as x;",
        "Create View cov_v As Select 1 As x;",
      ]),
      item("Comment # to end of line", doc("comments"), [
        "CREATE VIEW cov_v AS SELECT 1 AS x # comment\n;",
      ]),
      item(
        "Comment -- to end of line",
        doc("comments"),
        ["CREATE VIEW cov_v AS SELECT 1 AS x -- comment\n;"],
        {
          rejects: ["CREATE VIEW cov_v AS SELECT 1 AS x--comment\n;"],
        },
      ),
      item("Comment /* … */", doc("comments"), [
        "CREATE VIEW cov_v AS SELECT 1 /* inline */ AS x;",
        "CREATE VIEW cov_v AS SELECT 1 /* multi\nline */ AS x;",
      ]),
      item("Executable comment /*! … */", doc("comments"), [
        "CREATE VIEW cov_v AS SELECT 1 /*! + 1 */ AS x;",
      ]),
      item(
        "Versioned executable comment /*!Mmmrr … */ and /*!MMmmrr … */",
        doc("comments"),
        [
          "CREATE VIEW cov_v AS SELECT 1 /*!80413 + 1 */ AS x;",
          "CREATE VIEW cov_v AS SELECT 1 /*!080413 + 1 */ AS x;",
          "CREATE VIEW cov_v AS SELECT 1 /*!99999 + 1 */ AS x;",
        ],
        {
          note: "Native check on 8.4.13.1 refuses a version comment with fewer than five digits (/*!1234 … */) with a syntax error, so that statement is a rejection probe.",
          rejects: ["CREATE VIEW cov_v AS SELECT 1 /*!1234 + 1 */ AS x;"],
        },
      ),
      expr("Operator tokens without whitespace", doc("expressions"), ["1+-2", "2*-3", "'a'||'b'"]),
    ],
    title: "Lexical structure",
  },
  {
    items: [
      expr("String literal '…'", doc("string-literals"), ["'abc'", "'a''b'"]),
      expr("String literal with backslash escapes", doc("string-literals"), [
        String.raw`'\n'`,
        String.raw`'\\'`,
        String.raw`'\''`,
      ]),
      expr('String literal "…"', doc("string-literals"), ['"abc"', '"a""b"']),
      expr("Adjacent string literals concatenated", doc("string-literals"), [
        "'a' 'b'",
        "'a' ' ' 'b'",
      ]),
      expr("String literal with a character set introducer", doc("charset-introducer"), [
        "_utf8mb4'abc'",
        "_latin1'abc'",
        "_binary'abc'",
        "_utf8mb4'abc' COLLATE utf8mb4_danish_ci",
      ]),
      expr("National character string literal N'…'", doc("string-literals"), ["N'abc'", "n'abc'"]),
      expr("Integer literal", doc("number-literals"), ["123", "0"]),
      expr("Exact-value decimal literal", doc("number-literals"), ["3.4", ".2"]),
      expr("Approximate-value literal (scientific notation)", doc("number-literals"), [
        "1.2E3",
        "1.2E-3",
        "-1.2E3",
      ]),
      expr("Hexadecimal literal X'…'", doc("hexadecimal-literals"), ["X'01AF'", "x'01af'"], {
        rejects: [view("X'FFF'"), view("X'0G'")],
      }),
      expr("Hexadecimal literal 0x…", doc("hexadecimal-literals"), ["0x01AF", "0xaaa"], {
        rejects: [view("0X01AF")],
      }),
      expr("Hexadecimal literal with an introducer", doc("hexadecimal-literals"), [
        "_latin1 X'4D7953514C'",
        "_utf8mb4 0x4D7953514C COLLATE utf8mb4_danish_ci",
      ]),
      expr("Bit-value literal b'…'", doc("bit-value-literals"), ["b'01'", "B'01'"], {
        rejects: [view("b'2'")],
      }),
      expr("Bit-value literal 0b…", doc("bit-value-literals"), ["0b01"], {
        rejects: [view("0B01")],
      }),
      expr("Bit-value literal with an introducer", doc("bit-value-literals"), [
        "_latin1 b'1000001'",
        "_utf8mb4 0b1000001 COLLATE utf8mb4_danish_ci",
      ]),
      expr("Boolean literal", doc("boolean-literals"), ["TRUE", "false"]),
      expr("NULL literal", doc("null-values"), ["NULL", "null"], {
        note: "The \\N synonym of NULL was removed in MySQL 8.0 (WL#7247), so 8.4 refuses it and it is a rejection probe.",
        rejects: [view(String.raw`\N`)],
      }),
      expr("Temporal literal DATE '…'", doc("date-and-time-literals"), [
        "DATE '2015-07-21'",
        "DATE'2015-07-21'",
      ]),
      expr("Temporal literal TIME '…'", doc("date-and-time-literals"), ["TIME '11:35:00'"]),
      expr("Temporal literal TIMESTAMP '…'", doc("date-and-time-literals"), [
        "TIMESTAMP '2015-07-21 11:35:00'",
      ]),
      expr("ODBC temporal literal {d|t|ts '…'}", doc("date-and-time-literals"), [
        "{d '2015-07-21'}",
        "{t '11:35:00'}",
        "{ts '2015-07-21 11:35:00'}",
      ]),
    ],
    title: "Literals",
  },
  {
    items: [
      item(
        "User variable @var_name",
        doc("user-variables"),
        ["SELECT @cov_a;", "SELECT @cov_a + 1;", "SELECT @;"],
        {
          note: "Native check on 8.4.13.1 accepts a bare @ (SELECT @;), so it is a positive probe, not a rejection probe.",
        },
      ),
      item("User variable with a quoted name", doc("user-variables"), [
        "SELECT @'cov-a';",
        'SELECT @"cov-a";',
        "SELECT @`cov-a`;",
      ]),
      item("User variable assignment := in a SELECT", doc("assignment-operators"), [
        "SELECT @cov_a := 1;",
        "SELECT @cov_a := 1, @cov_b := 2;",
      ]),
      item(
        "System variable @@var_name",
        doc("set-variable"),
        ["SELECT @@sql_mode;", "SELECT @@max_connections;"],
        {
          note: "@@PERSIST. and @@PERSIST_ONLY. are not permitted in expressions.",
          rejects: ["SELECT @@;", "SELECT @@PERSIST.max_connections;"],
        },
      ),
      item("System variable @@GLOBAL.var_name", doc("set-variable"), [
        "SELECT @@GLOBAL.max_connections;",
      ]),
      item("System variable @@SESSION.var_name", doc("set-variable"), [
        "SELECT @@SESSION.sql_mode;",
      ]),
    ],
    title: "Variables in expressions",
  },
  {
    items: [
      col("Column reference", doc("expressions"), ["i", "n"]),
      col("Table-qualified column reference", doc("identifier-qualifiers"), ["cov_s.i"]),
      col("Database-qualified column reference", doc("identifier-qualifiers"), ["cov_db.cov_s.i"]),
      expr("Parenthesized expression", doc("expressions"), ["(1 + 2) * 3", "((4))"]),
      col(
        "Function call",
        doc("expressions"),
        [
          "ABS(i)",
          "LOWER(s)",
          "CONCAT(s, t)",
          "COALESCE(i, 0)",
          "REGEXP_LIKE(s, '^a')",
          "JSON_EXTRACT(j, '$.a')",
          "CURRENT_ROLE()",
          "BIT_COUNT(i)",
        ],
        {
          note: "Ordinary built-in function calls are one form; functions whose syntax is special have forms of their own in other sections.",
        },
      ),
      col("COLLATE clause", doc("expressions"), [
        "s COLLATE utf8mb4_bin",
        "s COLLATE utf8mb4_danish_ci",
      ]),
      expr("Operator precedence", doc("operator-precedence"), [
        "1 + 2 * 3",
        "- 2 * 3",
        "NOT 1 = 2 AND 3 < 4",
      ]),
    ],
    title: "Value expressions",
  },
  {
    items: [
      col("= equal", doc("comparison-operators"), ["i = 1", "s = 'a'"]),
      col("<=> NULL-safe equal", doc("comparison-operators"), ["i <=> 1", "i <=> NULL"]),
      col("<> and != not equal", doc("comparison-operators"), ["i <> 1", "i != 1"]),
      col("< less than", doc("comparison-operators"), ["i < 1"]),
      col("<= less than or equal", doc("comparison-operators"), ["i <= 1"]),
      col("> greater than", doc("comparison-operators"), ["i > 1"]),
      col(">= greater than or equal", doc("comparison-operators"), ["i >= 1"]),
      col("IS NULL", doc("comparison-operators"), ["i IS NULL"]),
      col("IS NOT NULL", doc("comparison-operators"), ["i IS NOT NULL"]),
      col("IS boolean_value", doc("comparison-operators"), [
        "i IS TRUE",
        "i IS FALSE",
        "i IS UNKNOWN",
      ]),
      col("IS NOT boolean_value", doc("comparison-operators"), [
        "i IS NOT TRUE",
        "i IS NOT FALSE",
        "i IS NOT UNKNOWN",
      ]),
      col("BETWEEN … AND …", doc("comparison-operators"), ["i BETWEEN 1 AND 2"]),
      col("NOT BETWEEN … AND …", doc("comparison-operators"), ["i NOT BETWEEN 1 AND 2"]),
      col("IN (expression list)", doc("comparison-operators"), ["i IN (1, 2, 3)"]),
      col("NOT IN (expression list)", doc("comparison-operators"), ["i NOT IN (1, 2)"]),
      col("AND and &&", doc("logical-operators"), ["i = 1 AND s = 'a'", "i = 1 && s = 'a'"]),
      col("OR and ||", doc("logical-operators"), ["i = 1 OR s = 'a'", "i = 1 || s = 'a'"], {
        note: "|| is logical OR in the pinned sql_mode; with PIPES_AS_CONCAT it would be string concatenation with precedence between ^ and the unary operators. No parse-level refusal distinguishes the two readings (both are binary infix operators), so the default reading is pinned by this note.",
        rejects: [view("1 ||", true), view("1 OR", true)],
      }),
      col("XOR", doc("logical-operators"), ["i = 1 XOR s = 'a'"]),
      col("NOT and !", doc("logical-operators"), ["NOT i = 1", "! i = 1"]),
    ],
    title: "Comparison and logical operators",
  },
  {
    items: [
      col("+ addition", doc("arithmetic-functions"), ["i + 1"]),
      col("- subtraction", doc("arithmetic-functions"), ["i - 1"]),
      col("* multiplication", doc("arithmetic-functions"), ["i * 2"]),
      col("/ division", doc("arithmetic-functions"), ["i / 2"]),
      col("DIV integer division", doc("arithmetic-functions"), ["i DIV 2"]),
      col("% and MOD modulo", doc("arithmetic-functions"), ["i % 2", "i MOD 2"]),
      col("Unary + and -", doc("arithmetic-functions"), ["+ i", "- i"]),
      col("& bitwise AND", doc("bit-functions"), ["i & 1"]),
      col("| bitwise OR", doc("bit-functions"), ["i | 1"]),
      col("^ bitwise XOR", doc("bit-functions"), ["i ^ 1"]),
      col("~ bitwise inversion", doc("bit-functions"), ["~ i"]),
      col("<< left shift", doc("bit-functions"), ["i << 1"]),
      col(">> right shift", doc("bit-functions"), ["i >> 1"]),
    ],
    title: "Arithmetic and bit operators",
  },
  {
    items: [
      col("LIKE", doc("string-comparison-functions"), ["s LIKE 'a%'", "s LIKE 'a_'"]),
      col("LIKE … ESCAPE", doc("string-comparison-functions"), ["s LIKE 'a|%' ESCAPE '|'"]),
      col("NOT LIKE", doc("string-comparison-functions"), ["s NOT LIKE 'a%'"]),
      col("REGEXP", doc("regexp"), ["s REGEXP '^a'"]),
      col("RLIKE", doc("regexp"), ["s RLIKE '^a'"]),
      col("NOT REGEXP", doc("regexp"), ["s NOT REGEXP '^a'"]),
      col("NOT RLIKE", doc("regexp"), ["s NOT RLIKE '^a'"]),
      col("SOUNDS LIKE", doc("string-functions"), ["s SOUNDS LIKE 'abc'"]),
    ],
    title: "String and pattern-matching operators",
  },
  {
    items: [
      col("CAST(expr AS BINARY[(N)])", doc("cast-functions"), [
        "CAST(s AS BINARY)",
        "CAST(s AS BINARY(10))",
      ]),
      col(
        "CAST(expr AS CHAR[(N)] [charset_info])",
        doc("cast-functions"),
        [
          "CAST(s AS CHAR)",
          "CAST(s AS CHAR(10))",
          "CAST(s AS CHAR CHARACTER SET utf8mb4)",
          "CAST(s AS CHAR ASCII)",
          "CAST(s AS CHAR UNICODE)",
        ],
        {
          rejects: [view("CAST(s AS)", true), view("CAST(s)", true)],
        },
      ),
      col("CAST(expr AS DATE)", doc("cast-functions"), ["CAST(dt AS DATE)"]),
      col("CAST(expr AS DATETIME[(M)])", doc("cast-functions"), [
        "CAST(d AS DATETIME)",
        "CAST(dt AS DATETIME(2))",
      ]),
      col("CAST(expr AS DECIMAL[(M[,D])])", doc("cast-functions"), [
        "CAST(n AS DECIMAL(10, 2))",
        "CAST(s AS DECIMAL)",
      ]),
      col("CAST(expr AS DOUBLE)", doc("cast-functions"), ["CAST(s AS DOUBLE)"]),
      col("CAST(expr AS FLOAT[(p)])", doc("cast-functions"), [
        "CAST(s AS FLOAT)",
        "CAST(s AS FLOAT(53))",
      ]),
      col("CAST(expr AS JSON)", doc("cast-functions"), ["CAST(j AS JSON)", "CAST(s AS JSON)"]),
      col("CAST(expr AS NCHAR[(N)])", doc("cast-functions"), [
        "CAST(s AS NCHAR)",
        "CAST(s AS NCHAR(10))",
      ]),
      col("CAST(expr AS REAL)", doc("cast-functions"), ["CAST(s AS REAL)"]),
      col("CAST(expr AS SIGNED [INTEGER])", doc("cast-functions"), [
        "CAST(s AS SIGNED)",
        "CAST(s AS SIGNED INTEGER)",
      ]),
      col("CAST(expr AS TIME[(M)])", doc("cast-functions"), [
        "CAST(dt AS TIME)",
        "CAST(dt AS TIME(2))",
      ]),
      col(
        "CAST(expr AS UNSIGNED [INTEGER])",
        doc("cast-functions"),
        ["CAST(s AS UNSIGNED)", "CAST(s AS UNSIGNED INTEGER)"],
        {
          rejects: [view("CAST(j AS UNSIGNED ARRAY)", true)],
        },
      ),
      col("CAST(expr AS YEAR)", doc("cast-functions"), ["CAST(d AS YEAR)"]),
      expr("CAST(expr AS spatial_type)", doc("cast-functions"), [
        "CAST(ST_GeomFromText('POINT(1 1)') AS MULTIPOINT)",
        "CAST(ST_GeomFromText('POINT(1 1)') AS GEOMCOLLECTION)",
      ]),
      item(
        "CAST(… AT TIME ZONE … AS DATETIME[(M)])",
        doc("cast-functions"),
        [
          "CREATE VIEW cov_v AS SELECT CAST(ts AT TIME ZONE '+00:00' AS DATETIME) AS x FROM cov_tz;",
          "CREATE VIEW cov_v AS SELECT CAST(ts AT TIME ZONE '+00:00' AS DATETIME(2)) AS x FROM cov_tz;",
          "CREATE VIEW cov_v AS SELECT CAST(ts AT TIME ZONE INTERVAL '+00:00' AS DATETIME) AS x FROM cov_tz;",
        ],
        {
          note: "The argument must be a TIMESTAMP value, so this form carries its own setup. AT TIME ZONE does not support ARRAY and is not supported by CONVERT().",
          setup: "CREATE TABLE cov_tz (ts TIMESTAMP NULL);",
        },
      ),
      item(
        "CAST(… AT TIME ZONE 'UTC' … AS DATETIME)",
        doc("cast-functions"),
        ["CREATE VIEW cov_v AS SELECT CAST(ts AT TIME ZONE 'UTC' AS DATETIME) AS x FROM cov_tz;"],
        {
          note: "The named-zone specifier is valid syntax, so the form stays positive; only the pinned server's empty time-zone tables make the probe fail.",
          setup: "CREATE TABLE cov_tz (ts TIMESTAMP NULL);",
          skipNative:
            "Native check on 8.4.13.1 fails with ERROR 1298 (Unknown or incorrect time zone: 'UTC') because the embedded server's time-zone tables are empty.",
        },
      ),
      col("CONVERT(expr, type)", doc("cast-functions"), [
        "CONVERT(s, SIGNED)",
        "CONVERT(dt, DATE)",
      ]),
      col("CONVERT(expr USING transcoding_name)", doc("cast-functions"), [
        "CONVERT(s USING utf8mb4)",
        "CONVERT(s USING latin1)",
      ]),
      col("BINARY expr", doc("cast-functions"), ["BINARY s"], {
        note: "The BINARY operator is deprecated but still runs, so it is in the catalog.",
      }),
    ],
    title: "Casts and type conversion",
  },
  {
    items: [
      col(
        "Simple CASE",
        doc("flow-control-functions"),
        [
          "CASE i WHEN 1 THEN 'one' WHEN 2 THEN 'two' ELSE 'other' END",
          "CASE i WHEN 1 THEN 'one' END",
        ],
        {
          rejects: [view("CASE i WHEN 1 THEN 'one'", true), view("CASE i WHEN 1 END", true)],
        },
      ),
      col("Searched CASE", doc("flow-control-functions"), [
        "CASE WHEN i = 1 THEN 'one' WHEN i = 2 THEN 'two' ELSE 'other' END",
        "CASE WHEN i > 0 THEN 1 END",
      ]),
      col("TRIM([{BOTH | LEADING | TRAILING} [remstr] FROM] str)", doc("string-functions"), [
        "TRIM(s)",
        "TRIM(BOTH 'a' FROM s)",
        "TRIM(LEADING 'a' FROM s)",
        "TRIM(TRAILING 'a' FROM s)",
        "TRIM('a' FROM s)",
      ]),
      col("POSITION(substr IN str)", doc("string-functions"), ["POSITION('a' IN s)"]),
      col("SUBSTRING(str FROM pos [FOR len])", doc("string-functions"), [
        "SUBSTRING(s FROM 2)",
        "SUBSTRING(s FROM 2 FOR 3)",
        "SUBSTR(s FROM 2 FOR 1)",
      ]),
      col(
        "EXTRACT(unit FROM date)",
        doc("date-and-time-functions"),
        ["EXTRACT(YEAR FROM d)", "EXTRACT(YEAR_MONTH FROM dt)"],
        {
          rejects: [view("EXTRACT(YEAR d)", true), view("EXTRACT(FROM d)", true)],
        },
      ),
      col("DATE_ADD(date, INTERVAL expr unit)", doc("date-and-time-functions"), [
        "DATE_ADD(d, INTERVAL 1 DAY)",
        "DATE_SUB(d, INTERVAL 1 MONTH)",
      ]),
      col("ADDDATE(date, INTERVAL expr unit)", doc("date-and-time-functions"), [
        "ADDDATE(d, INTERVAL 1 DAY)",
        "SUBDATE(d, INTERVAL 1 DAY)",
      ]),
      col("TIMESTAMPADD(unit, interval, datetime_expr)", doc("date-and-time-functions"), [
        "TIMESTAMPADD(DAY, 1, dt)",
        "TIMESTAMPADD(SQL_TSI_DAY, 1, dt)",
      ]),
      col("TIMESTAMPDIFF(unit, datetime_expr1, datetime_expr2)", doc("date-and-time-functions"), [
        "TIMESTAMPDIFF(DAY, d, dt)",
        "TIMESTAMPDIFF(SQL_TSI_MONTH, d, dt)",
      ]),
      expr(
        "GET_FORMAT({DATE|TIME|DATETIME|TIMESTAMP}, {'EUR'|'USA'|'JIS'|'ISO'|'INTERNAL'})",
        doc("date-and-time-functions"),
        getFormatExprs,
        {
          note: "TIMESTAMP is documented in the prose as an additional first argument returning the same values as DATETIME; all five TIMESTAMP formats are native-confirmed on the pinned 8.4.13.1 server.",
        },
      ),
      expr("CHAR(N, … [USING charset_name])", doc("string-functions"), [
        "CHAR(77, 121, 83, 81)",
        "CHAR(77 USING utf8mb4)",
      ]),
      col("WEIGHT_STRING(str [AS {CHAR|BINARY}(N)])", doc("string-functions"), [
        "WEIGHT_STRING(s)",
        "WEIGHT_STRING(s AS CHAR(10))",
        "WEIGHT_STRING(s AS BINARY(10))",
      ]),
      col(
        "JSON_VALUE(json_doc, path [RETURNING type] [on_empty] [on_error])",
        doc("json-search-functions"),
        [
          "JSON_VALUE(j, '$.a')",
          "JSON_VALUE(j, '$.a' RETURNING SIGNED)",
          "JSON_VALUE(j, '$.a' RETURNING DECIMAL(10, 2))",
          "JSON_VALUE(j, '$.a' DEFAULT '0' ON EMPTY)",
          "JSON_VALUE(j, '$.a' ERROR ON ERROR)",
        ],
      ),
      col(
        "INTERVAL expr unit and date ± INTERVAL expr unit",
        doc("expressions"),
        ["d + INTERVAL 1 DAY", "INTERVAL 1 DAY + d", "d - INTERVAL '1-2' YEAR_MONTH"],
        {
          note: "Native check on 8.4.13.1 refuses a bare INTERVAL expr unit in a view select list with a syntax error, so that wrapped statement is a rejection probe; date ± INTERVAL and INTERVAL + date stay positive.",
          rejects: [view("INTERVAL 1 DAY", true)],
        },
      ),
      expr("CURRENT_USER and CURRENT_USER()", doc("information-functions"), [
        "CURRENT_USER",
        "CURRENT_USER()",
      ]),
      expr("CURRENT_DATE and CURRENT_DATE()", doc("date-and-time-functions"), [
        "CURRENT_DATE",
        "CURRENT_DATE()",
      ]),
      expr("CURRENT_TIME and CURRENT_TIME([fsp])", doc("date-and-time-functions"), [
        "CURRENT_TIME",
        "CURRENT_TIME()",
        "CURRENT_TIME(3)",
      ]),
      expr("CURRENT_TIMESTAMP and CURRENT_TIMESTAMP([fsp])", doc("date-and-time-functions"), [
        "CURRENT_TIMESTAMP",
        "CURRENT_TIMESTAMP()",
        "CURRENT_TIMESTAMP(6)",
      ]),
      expr("LOCALTIME and LOCALTIME([fsp])", doc("date-and-time-functions"), [
        "LOCALTIME",
        "LOCALTIME()",
        "LOCALTIME(3)",
      ]),
      expr("LOCALTIMESTAMP and LOCALTIMESTAMP([fsp])", doc("date-and-time-functions"), [
        "LOCALTIMESTAMP",
        "LOCALTIMESTAMP()",
        "LOCALTIMESTAMP(6)",
      ]),
      expr("UTC_DATE and UTC_DATE()", doc("date-and-time-functions"), ["UTC_DATE", "UTC_DATE()"]),
      expr("UTC_TIME and UTC_TIME([fsp])", doc("date-and-time-functions"), [
        "UTC_TIME",
        "UTC_TIME()",
        "UTC_TIME(3)",
      ]),
      expr("UTC_TIMESTAMP and UTC_TIMESTAMP([fsp])", doc("date-and-time-functions"), [
        "UTC_TIMESTAMP",
        "UTC_TIMESTAMP()",
        "UTC_TIMESTAMP(6)",
      ]),
      expr(
        "Function call with a reserved-word name",
        doc("keywords"),
        [
          "IF(1, 2, 3)",
          "INSERT('abc', 1, 1, 'x')",
          "LEFT('abc', 2)",
          "RIGHT('abc', 2)",
          "REPLACE('abc', 'a', 'b')",
          "DATABASE()",
        ],
        {
          note: "Reserved words used as built-in function names. DEFAULT(col_name) needs a column with a literal default and VALUES(col_name) appears only in INSERT … ON DUPLICATE KEY UPDATE, so neither is probed here.",
        },
      ),
    ],
    title: "Special-syntax functions",
  },
  {
    items: [
      col("Aggregate call", doc("aggregate-functions"), [
        "COUNT(i)",
        "SUM(i)",
        "AVG(n)",
        "MIN(i)",
        "MAX(s)",
      ]),
      col("Bitwise aggregate call", doc("aggregate-functions"), [
        "BIT_AND(i)",
        "BIT_OR(i)",
        "BIT_XOR(i)",
      ]),
      col("Statistical aggregate call", doc("aggregate-functions"), [
        "STDDEV_POP(n)",
        "STDDEV_SAMP(n)",
        "VAR_POP(n)",
        "VAR_SAMP(n)",
        "STD(n)",
        "VARIANCE(n)",
      ]),
      col("JSON aggregate call", doc("aggregate-functions"), [
        "JSON_ARRAYAGG(j)",
        "JSON_OBJECTAGG(s, i)",
      ]),
      col("Aggregate call with DISTINCT", doc("aggregate-functions"), [
        "COUNT(DISTINCT i)",
        "COUNT(DISTINCT i, s)",
        "SUM(DISTINCT i)",
        "AVG(DISTINCT n)",
      ]),
      col("Aggregate call with *", doc("aggregate-functions"), ["COUNT(*)"], {
        rejects: [view("COUNT (*)", true)],
      }),
      col(
        "GROUP_CONCAT([DISTINCT] expr … [ORDER BY …] [SEPARATOR str_val])",
        doc("aggregate-functions"),
        [
          "GROUP_CONCAT(s)",
          "GROUP_CONCAT(DISTINCT s)",
          "GROUP_CONCAT(s SEPARATOR '|')",
          "GROUP_CONCAT(DISTINCT s ORDER BY i DESC SEPARATOR ';')",
        ],
      ),
      col(
        "Window call OVER ()",
        doc("window-functions-usage"),
        [
          "ROW_NUMBER() OVER ()",
          "SUM(i) OVER ()",
          "RANK() OVER ()",
          "DENSE_RANK() OVER ()",
          "PERCENT_RANK() OVER ()",
          "CUME_DIST() OVER ()",
        ],
        {
          note: "OVER window_name and a window name inside OVER (…) need the WINDOW clause, which belongs to the MYQ Query sections, so named windows are not probed here.",
          rejects: [view("SUM(i) OVER", true)],
        },
      ),
      col("Window call OVER (PARTITION BY …)", doc("window-functions-usage"), [
        "SUM(i) OVER (PARTITION BY s)",
        "ROW_NUMBER() OVER (PARTITION BY s)",
      ]),
      col("Window call OVER (ORDER BY …)", doc("window-functions-usage"), [
        "ROW_NUMBER() OVER (ORDER BY i)",
        "RANK() OVER (ORDER BY i DESC)",
      ]),
      col("Window call OVER (PARTITION BY … ORDER BY …)", doc("window-functions-usage"), [
        "SUM(i) OVER (PARTITION BY s ORDER BY i)",
      ]),
      col("Window frame ROWS …", doc("window-functions-frames"), [
        "SUM(i) OVER (ORDER BY i ROWS UNBOUNDED PRECEDING)",
        "SUM(i) OVER (ORDER BY i ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING)",
        "SUM(i) OVER (ORDER BY i ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)",
      ]),
      col("Window frame RANGE …", doc("window-functions-frames"), [
        "SUM(i) OVER (ORDER BY i RANGE UNBOUNDED PRECEDING)",
        "SUM(i) OVER (ORDER BY i RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING)",
      ]),
      col(
        "LAG(expr [, N [, default]]) [null_treatment] OVER …",
        doc("window-function-descriptions"),
        [
          "LAG(i) OVER (ORDER BY i)",
          "LAG(i, 1) OVER (ORDER BY i)",
          "LAG(i, 1, 0) OVER (ORDER BY i)",
          "LAG(i) RESPECT NULLS OVER (ORDER BY i)",
        ],
      ),
      col("LEAD(expr [, N [, default]]) OVER …", doc("window-function-descriptions"), [
        "LEAD(i) OVER (ORDER BY i)",
        "LEAD(i, 2, -1) OVER (ORDER BY i)",
      ]),
      col("FIRST_VALUE(expr) OVER …", doc("window-function-descriptions"), [
        "FIRST_VALUE(i) OVER (ORDER BY i)",
      ]),
      col("LAST_VALUE(expr) OVER …", doc("window-function-descriptions"), [
        "LAST_VALUE(i) OVER (ORDER BY i)",
      ]),
      col("NTH_VALUE(expr, N) [from_first_last] OVER …", doc("window-function-descriptions"), [
        "NTH_VALUE(i, 2) OVER (ORDER BY i)",
        "NTH_VALUE(i, 2) FROM FIRST OVER (ORDER BY i)",
      ]),
      col("NTILE(N) OVER …", doc("window-function-descriptions"), ["NTILE(4) OVER (ORDER BY i)"]),
    ],
    title: "Aggregate and window functions",
  },
  {
    items: [
      col("Scalar subquery", doc("subqueries"), [
        "(SELECT MAX(i) FROM cov_s)",
        "(SELECT COUNT(*) FROM cov_p)",
      ]),
      col("[NOT] IN (subquery)", doc("any-in-some-subqueries"), [
        "i IN (SELECT i FROM cov_s)",
        "i NOT IN (SELECT i FROM cov_s)",
      ]),
      col("comparison operator ANY (subquery)", doc("any-in-some-subqueries"), [
        "i = ANY (SELECT i FROM cov_s)",
        "i > ANY (SELECT i FROM cov_s)",
      ]),
      col("comparison operator SOME (subquery)", doc("any-in-some-subqueries"), [
        "i = SOME (SELECT i FROM cov_s)",
      ]),
      col("comparison operator ALL (subquery)", doc("all-subqueries"), [
        "i > ALL (SELECT i FROM cov_s)",
        "i = ALL (SELECT i FROM cov_s)",
      ]),
      col("EXISTS (subquery)", doc("exists-and-not-exists-subqueries"), [
        "EXISTS (SELECT i FROM cov_s)",
      ]),
      col("NOT EXISTS (subquery)", doc("exists-and-not-exists-subqueries"), [
        "NOT EXISTS (SELECT i FROM cov_s)",
      ]),
      col("Correlated subquery", doc("correlated-subqueries"), [
        "EXISTS (SELECT 1 FROM cov_p WHERE cov_p.id = cov_s.id)",
      ]),
      col("Row subquery with a ( … ) constructor", doc("row-subqueries"), [
        "(i, s) = (SELECT i, s FROM cov_s)",
        "(i, s) <> (SELECT i, s FROM cov_s)",
      ]),
      col("Row subquery with a ROW( … ) constructor", doc("row-subqueries"), [
        "ROW(i, s) = (SELECT i, s FROM cov_s)",
      ]),
      expr(
        "Row constructor comparison",
        doc("row-subqueries"),
        ["(1, 2) = (1, 2)", "ROW(1, 2) = (1, 2)", "(1, 2) < (2, 3)"],
        {
          rejects: [view("ROW(1)")],
        },
      ),
      col("Row constructor IN (subquery)", doc("row-subqueries"), [
        "(i, s) IN (SELECT i, s FROM cov_s)",
      ]),
    ],
    title: "Subquery and row comparisons",
  },
  {
    items: [
      col("-> (JSON_EXTRACT shorthand)", doc("json-search-functions"), ["j->'$.a'", 'j->"$.a"'], {
        note: "The left operand must be a JSON column identifier (not an expression) and the right operand a string literal path.",
      }),
      col("->> (JSON_UNQUOTE(JSON_EXTRACT(…)) shorthand)", doc("json-search-functions"), [
        "j->>'$.a'",
        'j->>"$.a"',
      ]),
      expr("MEMBER OF()", doc("json-search-functions"), [
        "17 MEMBER OF('[23, \"abc\", 17]')",
        "'ab' MEMBER OF('[23, \"abc\", 17]')",
      ]),
      item("JSON_TABLE(expr, path COLUMNS (…)) [AS] alias", doc("json-table-functions"), [
        "CREATE VIEW cov_v AS SELECT x FROM JSON_TABLE('[1, 2]', '$[*]' COLUMNS (x INT PATH '$')) AS jt;",
        "CREATE VIEW cov_v AS SELECT x FROM JSON_TABLE('[1, 2]', '$[*]' COLUMNS (x INT PATH '$')) jt;",
      ]),
      item(
        "JSON_TABLE with a column expression",
        doc("json-table-functions"),
        [
          "CREATE VIEW cov_v AS SELECT x FROM cov_s, JSON_TABLE(cov_s.j, '$[*]' COLUMNS (x INT PATH '$')) AS jt;",
        ],
        { setup: expressionSetup },
      ),
      item("JSON_TABLE column FOR ORDINALITY", doc("json-table-functions"), [
        "CREATE VIEW cov_v AS SELECT ord, x FROM JSON_TABLE('[10, 20]', '$[*]' COLUMNS (ord FOR ORDINALITY, x INT PATH '$')) AS jt;",
      ]),
      item("JSON_TABLE column EXISTS PATH", doc("json-table-functions"), [
        "CREATE VIEW cov_v AS SELECT flag FROM JSON_TABLE('[{\"a\": 1}]', '$[*]' COLUMNS (flag INT EXISTS PATH '$.a')) AS jt;",
      ]),
      item("JSON_TABLE column PATH … ON EMPTY", doc("json-table-functions"), [
        "CREATE VIEW cov_v AS SELECT x FROM JSON_TABLE('[{}, {\"a\": 1}]', '$[*]' COLUMNS (x INT PATH '$.a' NULL ON EMPTY)) AS jt;",
        "CREATE VIEW cov_v AS SELECT x FROM JSON_TABLE('[{}, {\"a\": 1}]', '$[*]' COLUMNS (x INT PATH '$.a' DEFAULT '0' ON EMPTY)) AS jt;",
        "CREATE VIEW cov_v AS SELECT x FROM JSON_TABLE('[{}, {\"a\": 1}]', '$[*]' COLUMNS (x INT PATH '$.a' ERROR ON EMPTY)) AS jt;",
      ]),
      item("JSON_TABLE column PATH … ON ERROR", doc("json-table-functions"), [
        "CREATE VIEW cov_v AS SELECT x FROM JSON_TABLE('[{}, {\"a\": 1}]', '$[*]' COLUMNS (x INT PATH '$.a' NULL ON ERROR)) AS jt;",
        "CREATE VIEW cov_v AS SELECT x FROM JSON_TABLE('[{}, {\"a\": 1}]', '$[*]' COLUMNS (x INT PATH '$.a' DEFAULT '0' ON ERROR)) AS jt;",
        "CREATE VIEW cov_v AS SELECT x FROM JSON_TABLE('[{}, {\"a\": 1}]', '$[*]' COLUMNS (x INT PATH '$.a' ERROR ON ERROR)) AS jt;",
        "CREATE VIEW cov_v AS SELECT x FROM JSON_TABLE('[{}, {\"a\": 1}]', '$[*]' COLUMNS (x INT PATH '$.a' DEFAULT '0' ON EMPTY ERROR ON ERROR)) AS jt;",
      ]),
      item(
        "JSON_TABLE NESTED PATH … COLUMNS (…)",
        doc("json-table-functions"),
        [
          "CREATE VIEW cov_v AS SELECT a, b FROM JSON_TABLE('[{\"a\": 1, \"c\": [10, 20]}]', '$[*]' COLUMNS (a INT PATH '$.a', NESTED PATH '$.c' COLUMNS (b INT PATH '$'))) AS jt;",
        ],
        {
          note: "Native check on 8.4.13.1 requires the PATH keyword after NESTED: the manual synopsis shows NESTED [PATH], but NESTED '$.c' without PATH is a syntax error on the pinned server, so the no-PATH statement is a rejection probe.",
          rejects: [
            "CREATE VIEW cov_v AS SELECT a, b FROM JSON_TABLE('[{\"a\": 1, \"c\": [10, 20]}]', '$[*]' COLUMNS (a INT PATH '$.a', NESTED '$.c' COLUMNS (b INT PATH '$'))) AS jt;",
          ],
        },
      ),
    ],
    title: "JSON operators and JSON_TABLE",
  },
  {
    items: [
      item(
        "MATCH … AGAINST (expr), natural language mode (default)",
        doc("fulltext-search"),
        [
          "CREATE VIEW cov_v AS SELECT MATCH (title, body) AGAINST ('database') AS x FROM cov_ft;",
          "CREATE VIEW cov_v AS SELECT MATCH (body) AGAINST ('database') AS x FROM cov_ft;",
          "CREATE VIEW cov_v AS SELECT id AS x FROM cov_ft WHERE MATCH (title, body) AGAINST ('database');",
        ],
        { setup: fullTextSetup },
      ),
      item(
        "MATCH … AGAINST (expr IN NATURAL LANGUAGE MODE)",
        doc("fulltext-natural-language"),
        [
          "CREATE VIEW cov_v AS SELECT MATCH (title, body) AGAINST ('database' IN NATURAL LANGUAGE MODE) AS x FROM cov_ft;",
        ],
        { setup: fullTextSetup },
      ),
      item(
        "MATCH … AGAINST (expr IN BOOLEAN MODE)",
        doc("fulltext-boolean"),
        [
          "CREATE VIEW cov_v AS SELECT MATCH (title, body) AGAINST ('+database -mysql' IN BOOLEAN MODE) AS x FROM cov_ft;",
          "CREATE VIEW cov_v AS SELECT MATCH (title, body) AGAINST ('\"data base\"' IN BOOLEAN MODE) AS x FROM cov_ft;",
          "CREATE VIEW cov_v AS SELECT MATCH (title, body) AGAINST ('data*' IN BOOLEAN MODE) AS x FROM cov_ft;",
          "CREATE VIEW cov_v AS SELECT MATCH (title, body) AGAINST ('\"data base\" @2' IN BOOLEAN MODE) AS x FROM cov_ft;",
        ],
        { setup: fullTextSetup },
      ),
      item(
        "MATCH … AGAINST (expr WITH QUERY EXPANSION)",
        doc("fulltext-query-expansion"),
        [
          "CREATE VIEW cov_v AS SELECT MATCH (title, body) AGAINST ('database' WITH QUERY EXPANSION) AS x FROM cov_ft;",
        ],
        { setup: fullTextSetup },
      ),
      item(
        "MATCH … AGAINST (expr IN NATURAL LANGUAGE MODE WITH QUERY EXPANSION)",
        doc("fulltext-query-expansion"),
        [
          "CREATE VIEW cov_v AS SELECT MATCH (title, body) AGAINST ('database' IN NATURAL LANGUAGE MODE WITH QUERY EXPANSION) AS x FROM cov_ft;",
        ],
        { setup: fullTextSetup },
      ),
    ],
    title: "Full-text search",
  },
];
