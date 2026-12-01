// Native probes P1–P16 of ADR 0013, Decision 7, and P17–P32 of ADR 0014, Decision 10. Each probe
// returns an observation as plain data, which `tests/native.test.ts` compares with the expected
// value recorded here, so an engine change fails the test. The results are recorded in
// docs/dialects-poc.md (DIA-14-3, DIA-14-5 to DIA-14-10, and DIA-14-14 for P17–P32).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";

import { bindings, instanceOptions } from "./engine.ts";

// ---------------------------------------------------------------------------
// Helpers.

/** The rows of a query as JSON-compatible objects. */
export const rows = async (
  connection: DuckDBConnection,
  sql: string,
): Promise<Record<string, unknown>[]> => (await connection.runAndReadAll(sql)).getRowObjectsJson();

/**
 * The outcome of one statement: the first column of its first row as text, `ok` for a statement
 * without rows, or `error <first line of the message>`.
 */
export const outcome = async (connection: DuckDBConnection, sql: string): Promise<string> => {
  try {
    const row = (await rows(connection, sql))[0];
    return row === undefined ? "ok" : String(Object.values(row)[0]);
  } catch (cause) {
    return `error ${(cause instanceof Error ? cause.message : String(cause)).split("\n")[0]}`;
  }
};

/** A statement and its expected `outcome`. Cases run in order on one instance. */
export type Case = readonly [sql: string, outcome: string];

/** Runs each case's statement in order and pairs it with its observed outcome. */
export const outcomes = async (
  connection: DuckDBConnection,
  cases: readonly Case[],
): Promise<Case[]> => {
  const result: Case[] = [];
  for (const [sql] of cases) {
    result.push([sql, await outcome(connection, sql)]);
  }
  return result;
};

/** The values of the named settings that exist, from `duckdb_settings()`. */
const settings = async (
  connection: DuckDBConnection,
  names: readonly string[],
): Promise<Record<string, string>> =>
  Object.fromEntries(
    (
      await rows(
        connection,
        `SELECT name, value FROM duckdb_settings() WHERE name IN (${names.map((name) => `'${name}'`).join(", ")}) ORDER BY name`,
      )
    ).map((row) => [String(row["name"]), String(row["value"])]),
  );

// ---------------------------------------------------------------------------
// P1: the exact `version()` string.

export const versionProbe = (connection: DuckDBConnection): Promise<string> =>
  outcome(connection, "SELECT version()");

// ---------------------------------------------------------------------------
// P2: identifier case and parser settings. `enable_legacy_parser` belongs to the `legacy_parser`
// extension, so with autoloading disabled the setting does not exist.

export const settingsProbe = (connection: DuckDBConnection): Promise<Record<string, string>> =>
  settings(connection, [
    "autoinstall_known_extensions",
    "autoload_known_extensions",
    "enable_legacy_parser",
    "preserve_identifier_case",
  ]);

export const expectedSettings = {
  autoinstall_known_extensions: "false",
  autoload_known_extensions: "false",
  preserve_identifier_case: "preserve_case",
};

// ---------------------------------------------------------------------------
// P3: comments. Block comments nest; an unterminated one fails, nested or not; `--` may end the
// input.

export const commentCases: readonly Case[] = [
  ["SELECT 1 /* /* */ */", "1"],
  ["SELECT 1 /* a /* b /* c */ d */ e */", "1"],
  ["SELECT 1 /* /* */", 'error Parser Error: unterminated /* comment at or near "/* /* */"'],
  [
    "SELECT 1 /* unterminated",
    'error Parser Error: unterminated /* comment at or near "/* unterminated"',
  ],
  ["SELECT 1 --", "1"],
  ["SELECT 1 -- comment", "1"],
];

// ---------------------------------------------------------------------------
// P4: `duckdb_keywords()` categories and their counts. The word lists are compared in DIA-14-4.

export const keywordProbe = async (connection: DuckDBConnection): Promise<Record<string, number>> =>
  Object.fromEntries(
    (
      await rows(
        connection,
        "SELECT keyword_category, count(*) AS n FROM duckdb_keywords() GROUP BY keyword_category ORDER BY keyword_category",
      )
    ).map((row) => [String(row["keyword_category"]), Number(row["n"])]),
  );

/** Native item 2: the sorted keyword names of each `duckdb_keywords()` category. */
export const keywordLists = async (
  connection: DuckDBConnection,
): Promise<Record<string, string[]>> => {
  const result: Record<string, string[]> = {};
  for (const row of await rows(
    connection,
    "SELECT keyword_category, keyword_name FROM duckdb_keywords() ORDER BY keyword_category, keyword_name",
  )) {
    (result[String(row["keyword_category"])] ??= []).push(String(row["keyword_name"]));
  }
  return result;
};

export const expectedKeywordCounts = {
  column_name: 55,
  reserved: 75,
  type_function: 36,
  unreserved: 342,
};

// ---------------------------------------------------------------------------
// P5: string literals. A backslash in '…' is literal; adjacent literals concatenate only across a
// line break (a comment ending the line counts).

export const stringCases: readonly Case[] = [
  ["SELECT 'a\\b'", "a\\b"],
  ["SELECT length('a\\b')", "3"],
  ["SELECT 'a' 'b'", `error Parser Error: syntax error at or near "'b'"`],
  ["SELECT 'a'\n'b'", "ab"],
  ["SELECT 'a' -- c\n'b'", "ab"],
];

// ---------------------------------------------------------------------------
// P6: quoted names. Backticks and "…" give the same catalog name, and both compare
// case-insensitively with each other and with bare names.

export const quotingCases: readonly Case[] = [
  ["CREATE TABLE `MyTab` (x INTEGER)", "ok"],
  [
    'CREATE TABLE "MyTab" (x INTEGER)',
    'error Catalog Error: Table with name "MyTab" already exists!',
  ],
  ["SELECT string_agg(table_name, ',' ORDER BY table_name) FROM duckdb_tables()", "MyTab"],
  ["SELECT count(*) FROM mytab", "0"],
  ["SELECT count(*) FROM `MYTAB`", "0"],
  ['SELECT count(*) FROM "MYTAB"', "0"],
  ['CREATE TABLE "B" (x INTEGER)', "ok"],
  ["CREATE TABLE `b` (x INTEGER)", 'error Catalog Error: Table with name "b" already exists!'],
];

// ---------------------------------------------------------------------------
// P13: identity columns are rejected by the parser.

export const identityCases: readonly Case[] = [
  [
    "CREATE TABLE g1 (id INTEGER GENERATED ALWAYS AS IDENTITY)",
    'error Parser Error: syntax error at or near "IDENTITY"',
  ],
  [
    "CREATE TABLE g2 (id INTEGER GENERATED BY DEFAULT AS IDENTITY)",
    'error Parser Error: syntax error at or near "IDENTITY"',
  ],
];

// ---------------------------------------------------------------------------
// P15: extension autoloading. A default instance enables it; the harness instance disables it,
// after which a type of a non-bundled extension (INET) fails. `json` is statically linked into
// the bindings and `GEOMETRY` is a core type in 2.0, so both work without autoloading.

/** The autoload settings of a default instance, which loads and downloads nothing here. */
export const defaultAutoloadProbe = async (): Promise<Record<string, string>> => {
  const { DuckDBInstance } = await bindings();
  const instance = await DuckDBInstance.create(":memory:");
  try {
    const connection = await instance.connect();
    try {
      return await settings(connection, [
        "autoinstall_known_extensions",
        "autoload_known_extensions",
      ]);
    } finally {
      connection.closeSync();
    }
  } finally {
    instance.closeSync();
  }
};

export const expectedDefaultAutoload = {
  autoinstall_known_extensions: "true",
  autoload_known_extensions: "true",
};

export const extensionCases: readonly Case[] = [
  [
    "SELECT string_agg(extension_name || ':' || install_mode, ',' ORDER BY extension_name) FROM duckdb_extensions() WHERE loaded",
    "autocomplete:STATICALLY_LINKED,core_functions:STATICALLY_LINKED,icu:STATICALLY_LINKED,json:STATICALLY_LINKED,parquet:STATICALLY_LINKED",
  ],
  [
    "CREATE TABLE i (x INET)",
    'error Catalog Error: Type with name "INET" is not in the catalog, but it exists in the inet extension.',
  ],
  ["CREATE TABLE j (x JSON)", "ok"],
  ["CREATE TABLE g (x GEOMETRY)", "ok"],
];

// ---------------------------------------------------------------------------
// P8: nested types. An inline ENUM is accepted; LIST(T) and ARRAY(T) are rejected by the server;
// T[3][] is a LIST of T[3]. The canonical `data_type` texts are compared with the type-name
// codec's formatting in `tests/native.test.ts`.

export const nestedTypeCases: readonly Case[] = [
  ["CREATE TABLE e (x ENUM('a', 'b'))", "ok"],
  ["SELECT data_type FROM duckdb_columns() WHERE table_name = 'e'", "ENUM('a', 'b')"],
  ["CREATE TABLE l (x LIST(INTEGER))", "error Parser Error: Expected a constant as type modifier"],
  ["CREATE TABLE a (x ARRAY(INTEGER))", 'error Parser Error: syntax error at or near "ARRAY"'],
  ["CREATE TABLE s (x INTEGER[3][])", "ok"],
  ["INSERT INTO s VALUES ([[1, 2, 3]])", "1"],
  ["SELECT typeof(x) FROM s", "INTEGER[3][]"],
  ["SELECT typeof(x[1]) FROM s", "INTEGER[3]"],
  ["CREATE TABLE z (x INTEGER[0])", "error Binder Error: ARRAY type size must be at least 1"],
  ["CREATE TABLE es (x STRUCT())", 'error Parser Error: syntax error at or near ")"'],
  [
    "CREATE TABLE ee (x ENUM('a', 'a'))",
    "error Invalid Input Error: Attempted to create ENUM type with duplicate value a",
  ],
  ["CREATE TABLE ev (x VARCHAR(10))", "ok"],
  ["SELECT data_type FROM duckdb_columns() WHERE table_name = 'ev'", "VARCHAR"],
];

/**
 * Column types, aliases included, whose `duckdb_columns().data_type` must equal the type-name
 * codec's canonical spelling.
 */
export const dataTypeSources: readonly string[] = [
  "bool",
  "int1",
  "short",
  "signed",
  "long",
  "hugeint",
  "utinyint",
  "usmallint",
  "uinteger",
  "ubigint",
  "uhugeint",
  "real",
  "float8",
  "text",
  "varbinary",
  "date",
  "time",
  "datetime",
  "timestamptz",
  "timestamp with time zone",
  "interval",
  "uuid",
  "numeric",
  "decimal(10)",
  "decimal(38, 38)",
  "enum('it''s', 'A', 'a')",
  "int[3][]",
  "int[][3]",
  "enum('x')[]",
  'struct(MyField int, "b q" text, "select" int, key int, "1a" int, _x int)',
  "map(text, int[])",
  "union(n int, s text)",
  "struct(a struct(b map(int, union(c int[2], d text[]))))",
  "map(int[], struct(x union(l struct(y decimal(5)[])[], e enum('a'))))[][4]",
];

/** The `data_type` of a column of each type, in order. */
export const dataTypeProbe = async (
  connection: DuckDBConnection,
  sources: readonly string[],
): Promise<string[]> => {
  const result: string[] = [];
  for (const [index, source] of sources.entries()) {
    await connection.run(`CREATE TABLE t${index} (x ${source})`);
    result.push(
      await outcome(
        connection,
        `SELECT data_type FROM duckdb_columns() WHERE table_name = 't${index}'`,
      ),
    );
  }
  return result;
};

// ---------------------------------------------------------------------------
// P16: struct field and union tag names that differ only by case are rejected.

export const foldedNameCases: readonly Case[] = [
  [
    "CREATE TABLE f (x STRUCT(a INTEGER, A VARCHAR))",
    'error Binder Error: Duplicate type parameter A for type "STRUCT"',
  ],
  [
    'CREATE TABLE g (x STRUCT("Ab" INTEGER, aB VARCHAR))',
    'error Binder Error: Duplicate type parameter aB for type "STRUCT"',
  ],
  [
    "CREATE TABLE u (x UNION(a INTEGER, A VARCHAR))",
    'error Binder Error: Duplicate type parameter A for type "UNION"',
  ],
  ["CREATE TABLE n (x STRUCT(a STRUCT(a INTEGER)))", "ok"],
];

// ---------------------------------------------------------------------------
// P11: each adjacent pair of the precedence table. `source` is evaluated with the grouping the
// table gives (`table`) and the other one (`other`); the two values differ, and the source's value
// must be the table's. Subscripts and casts are both postfix, so their "other" grouping applies
// the cast first.

/** One adjacent pair of levels, tighter first. */
export interface PrecedencePair {
  readonly other: string;
  readonly otherValue: string;
  readonly pair: string;
  readonly source: string;
  readonly table: string;
  readonly value: string;
}

export const precedencePairs: readonly PrecedencePair[] = [
  {
    other: "([1, 2]::VARCHAR)[1]",
    otherValue: "[",
    pair: "[ ] / ::",
    source: "[1, 2][1]::VARCHAR",
    table: "([1, 2][1])::VARCHAR",
    value: "1",
  },
  {
    other: "(-128)::TINYINT",
    otherValue: "-128",
    pair: ":: / unary -",
    source: "-128::TINYINT",
    table: "-(128::TINYINT)",
    value:
      "error Conversion Error: Type INT32 with value 128 can't be cast because the value is out of range for the destination type INT8",
  },
  {
    other: "-(64::TINYINT * 2::TINYINT)",
    otherValue: "error Out of Range Error: Overflow in multiplication of INT8 (64 * 2)!",
    pair: "unary - / *",
    source: "- 64::TINYINT * 2::TINYINT",
    table: "(-64::TINYINT) * 2::TINYINT",
    value: "-128",
  },
  {
    other: "(1 + 2) * 3",
    otherValue: "9",
    pair: "* / +",
    source: "1 + 2 * 3",
    table: "1 + (2 * 3)",
    value: "7",
  },
  {
    other: "1 + (2 || 3)",
    otherValue:
      "error Binder Error: No function matches the given name and argument types '+(INTEGER_LITERAL, VARCHAR)'. You might need to add explicit type casts.",
    pair: "+ / ||",
    source: "1 + 2 || 3",
    table: "(1 + 2) || 3",
    value: "33",
  },
  {
    other: "'a' || ('b' LIKE 'ab')",
    otherValue: "afalse",
    pair: "|| / LIKE",
    source: "'a' || 'b' LIKE 'ab'",
    table: "('a' || 'b') LIKE 'ab'",
    value: "true",
  },
  {
    other: "0 BETWEEN 0 AND (1 = 0)",
    otherValue: "true",
    pair: "BETWEEN / =",
    source: "0 BETWEEN 0 AND 1 = 0",
    table: "(0 BETWEEN 0 AND 1) = 0",
    value: "false",
  },
  {
    other: "0 = (NULL IS NULL)",
    otherValue: "false",
    pair: "= / IS",
    source: "0 = NULL IS NULL",
    table: "(0 = NULL) IS NULL",
    value: "true",
  },
  {
    other: "(NOT NULL) IS NULL",
    otherValue: "true",
    pair: "IS / NOT",
    source: "NOT NULL IS NULL",
    table: "NOT (NULL IS NULL)",
    value: "false",
  },
  {
    other: "NOT (false AND false)",
    otherValue: "true",
    pair: "NOT / AND",
    source: "NOT false AND false",
    table: "(NOT false) AND false",
    value: "false",
  },
  {
    other: "(true OR true) AND false",
    otherValue: "false",
    pair: "AND / OR",
    source: "true OR true AND false",
    table: "true OR (true AND false)",
    value: "true",
  },
];

/**
 * What DuckDB chains beyond the order: comparisons never chain, `IN` chains and nothing else at
 * its level does, nothing tighter follows an `IN`, and `NOT` starts a comparison operand only.
 * `ours` says whether the expression codec reads the expression: it refuses every form DuckDB
 * refuses, and `IS NULL` followed by `=`, which DuckDB reads, so that no grouping is guessed.
 */
export const chainingCases: readonly (readonly [
  expression: string,
  outcome: string,
  ours: boolean,
])[] = [
  [
    "1 = 1 = true",
    "error Parser Error: Chained comparisons are not supported, use AND to combine comparisons",
    false,
  ],
  [
    "1 IS DISTINCT FROM 2 IS DISTINCT FROM true",
    "error Parser Error: Chained comparisons are not supported, use AND to combine comparisons",
    false,
  ],
  ["1 IN (1) IN (true)", "true", true],
  ["'a' LIKE 'a' LIKE 'true'", 'error Parser Error: syntax error at or near "LIKE"', false],
  [
    "2 BETWEEN 1 AND 3 BETWEEN false AND true",
    'error Parser Error: syntax error at or near "BETWEEN"',
    false,
  ],
  ["'a' LIKE 'a' IN (true)", 'error Parser Error: syntax error at or near "IN"', false],
  ["1 IN (1) BETWEEN false AND true", "true", true],
  ["1 IN (1) || 'a'", 'error Parser Error: syntax error at or near "||"', false],
  ["1 = NOT 1 = 1", "false", true],
  ["'a' || NOT true", 'error Parser Error: syntax error at or near "true"', false],
  ["'true' LIKE NOT false", 'error Parser Error: syntax error at or near "false"', false],
  ["1 IS NULL IS DISTINCT FROM 2", "true", true],
  ["1 IS NULL = false", "true", false],
];

/** The value of `expression` as text, or its error. */
export const evaluate = (connection: DuckDBConnection, expression: string): Promise<string> =>
  outcome(connection, `SELECT (${expression})::VARCHAR`);

// ---------------------------------------------------------------------------
// P7: declared constraint names. DuckDB accepts `CONSTRAINT name` on every form and drops the
// name: `duckdb_constraints()` holds derived names. Column and table forms give the same rows
// apart from `constraint_index`.

export const namedConstraintCases: readonly Case[] = [
  ["CREATE TABLE p (id INTEGER PRIMARY KEY, u INTEGER UNIQUE)", "ok"],
  ["CREATE TABLE c1 (a INTEGER CONSTRAINT positive CHECK (a > 0))", "ok"],
  ["CREATE TABLE c2 (a INTEGER, CONSTRAINT positive2 CHECK (a > 0))", "ok"],
  ["CREATE TABLE c3 (a INTEGER, CONSTRAINT pk3 PRIMARY KEY (a))", "ok"],
  ["CREATE TABLE c4 (a INTEGER CONSTRAINT nn NOT NULL)", "ok"],
  ["CREATE TABLE c5 (a INTEGER, CONSTRAINT fk5 FOREIGN KEY (a) REFERENCES p (id))", "ok"],
  ["CREATE TABLE c6 (a INTEGER, CONSTRAINT u6 UNIQUE (a))", "ok"],
  [
    "SELECT string_agg(constraint_name, ',' ORDER BY constraint_name) FROM duckdb_constraints()",
    "c1_a_check,c2_a_check,c3_a_not_null,c3_a_pkey,c4_a_not_null,c5_a_id_fkey,c6_a_key,p_id_not_null,p_id_pkey,p_u_key",
  ],
];

/** Each constraint row of `table` without its index, with the table name replaced by `T`. */
const placementRows = async (connection: DuckDBConnection, table: string): Promise<string> =>
  (
    await rows(
      connection,
      `SELECT concat_ws('|', constraint_type, constraint_text, expression,
         constraint_column_names::VARCHAR, referenced_table, referenced_column_names::VARCHAR,
         replace(constraint_name, table_name, 'T')) AS row
       FROM duckdb_constraints() WHERE table_name = '${table}'`,
    )
  )
    .map((row) => String(row["row"]))
    .toSorted()
    .join(" ; ");

/** The constraint rows of the same table declared with column and with table constraints. */
export const placementProbe = async (
  connection: DuckDBConnection,
): Promise<{ readonly column: string; readonly sql: string[]; readonly table: string }> => {
  await connection.run("CREATE TABLE p (id INTEGER PRIMARY KEY)");
  await connection.run(
    "CREATE TABLE col (a INTEGER PRIMARY KEY CHECK (a > 0) UNIQUE REFERENCES p (id), b INTEGER NOT NULL)",
  );
  await connection.run(
    "CREATE TABLE tab (a INTEGER, b INTEGER NOT NULL, PRIMARY KEY (a), CHECK (a > 0), UNIQUE (a), FOREIGN KEY (a) REFERENCES p (id))",
  );
  return {
    column: await placementRows(connection, "col"),
    sql: (
      await rows(
        connection,
        "SELECT sql FROM duckdb_tables() WHERE table_name IN ('col', 'tab') ORDER BY table_name",
      )
    ).map((row) => String(row["sql"])),
    table: await placementRows(connection, "tab"),
  };
};

/** `duckdb_tables().sql` keeps the placement, so the catalog snapshot compares it. */
export const expectedPlacementSql = [
  "CREATE TABLE col(a INTEGER PRIMARY KEY UNIQUE, b INTEGER NOT NULL, CHECK((a > 0)), FOREIGN KEY (a) REFERENCES p(id));",
  "CREATE TABLE tab(a INTEGER, b INTEGER NOT NULL, PRIMARY KEY(a), CHECK((a > 0)), UNIQUE(a), FOREIGN KEY (a) REFERENCES p(id));",
];

// ---------------------------------------------------------------------------
// P9: foreign keys. `RESTRICT` and `NO ACTION` are accepted and the other actions refused;
// foreign keys never cross schemas, and an unqualified target is looked up in the referencing
// table's schema; referenced columns must be a primary or unique key.

const cascadeError =
  "error Parser Error: FOREIGN KEY constraints cannot use CASCADE, SET NULL or SET DEFAULT";
const crossSchemaError =
  "error Binder Error: Creating foreign keys across different schemas or catalogs is not supported";

export const foreignKeyCases: readonly Case[] = [
  ["CREATE TABLE p (id INTEGER PRIMARY KEY, u INTEGER UNIQUE, n INTEGER)", "ok"],
  ["CREATE TABLE a1 (x INTEGER REFERENCES p (id) ON DELETE CASCADE)", cascadeError],
  [
    "CREATE TABLE a2 (x INTEGER, FOREIGN KEY (x) REFERENCES p (id) ON DELETE SET NULL)",
    cascadeError,
  ],
  [
    "CREATE TABLE a3 (x INTEGER, FOREIGN KEY (x) REFERENCES p (id) ON UPDATE SET DEFAULT)",
    cascadeError,
  ],
  ["CREATE TABLE a4 (x INTEGER, FOREIGN KEY (x) REFERENCES p (id) ON DELETE RESTRICT)", "ok"],
  ["CREATE TABLE a5 (x INTEGER REFERENCES p (id) ON UPDATE NO ACTION)", "ok"],
  ["CREATE TABLE a6 (x INTEGER, FOREIGN KEY (x) REFERENCES p (u))", "ok"],
  [
    "CREATE TABLE a7 (x INTEGER, FOREIGN KEY (x) REFERENCES p (n))",
    'error Binder Error: Failed to create foreign key: referenced table "p" does not have a primary key or unique constraint on the columns n',
  ],
  ["CREATE TABLE a8 (x INTEGER REFERENCES p)", "ok"],
  ["CREATE TABLE nk (x INTEGER)", "ok"],
  [
    "CREATE TABLE a9 (x INTEGER REFERENCES nk)",
    'error Binder Error: Failed to create foreign key: there is no primary key for referenced table "nk"',
  ],
  ["CREATE SCHEMA s", "ok"],
  ["CREATE TABLE s.q (id INTEGER PRIMARY KEY)", "ok"],
  ["CREATE TABLE s.a10 (x INTEGER REFERENCES q (id))", "ok"],
  ["CREATE TABLE s.a11 (x INTEGER, FOREIGN KEY (x) REFERENCES s.q (id))", "ok"],
  ["CREATE TABLE a12 (x INTEGER REFERENCES s.q (id))", crossSchemaError],
  ["CREATE TABLE s.a13 (x INTEGER REFERENCES main.p (id))", crossSchemaError],
  [
    "CREATE TABLE s.a14 (x INTEGER REFERENCES p (id))",
    "error Catalog Error: Table with name p does not exist!",
  ],
  [
    "SELECT string_agg(schema_name || '.' || table_name || '->' || referenced_table, ',' ORDER BY ALL) FROM duckdb_constraints() WHERE constraint_type = 'FOREIGN KEY'",
    "main.a4->p,main.a5->p,main.a6->p,main.a8->p,s.a10->q,s.a11->q",
  ],
];

// ---------------------------------------------------------------------------
// P14: name spaces per schema. Tables and views share one; indexes have their own, so an index
// may take a table's or a view's name. Each is per schema, and every comparison folds case, as
// for schemas and columns.

const exists = (kind: string, name: string) =>
  `error Catalog Error: ${kind} with name "${name}" already exists!`;

export const nameSpaceCases: readonly Case[] = [
  ["CREATE TABLE t (x INTEGER)", "ok"],
  ["CREATE VIEW t AS SELECT 1 AS x", exists("Table", "t")],
  ["CREATE VIEW v AS SELECT 1 AS x", "ok"],
  ["CREATE TABLE v (x INTEGER)", exists("View", "v")],
  ["CREATE INDEX t ON t (x)", "ok"],
  ["CREATE INDEX v ON t (x)", "ok"],
  ["CREATE INDEX i ON t (x)", "ok"],
  ["CREATE TABLE i (x INTEGER)", "ok"],
  ["CREATE VIEW i AS SELECT 1 AS x", exists("Table", "i")],
  ["CREATE TABLE t2 (x INTEGER)", "ok"],
  ["CREATE INDEX i ON t2 (x)", exists("Index", "i")],
  ["CREATE INDEX I ON t2 (x)", exists("Index", "I")],
  ["CREATE TABLE T (x INTEGER)", exists("Table", "T")],
  ["CREATE VIEW V AS SELECT 1 AS x", exists("View", "V")],
  ["CREATE SCHEMA s", "ok"],
  ["CREATE SCHEMA S", exists("Schema", "S")],
  ["CREATE TABLE s.t (x INTEGER)", "ok"],
  ["CREATE VIEW s.v AS SELECT 1 AS x", "ok"],
  ["CREATE INDEX i ON s.t (x)", "ok"],
  ["CREATE TABLE s.T (x INTEGER)", exists("Table", "T")],
  ["CREATE TABLE t3 (A INTEGER, a INTEGER)", exists("Column", "a")],
  [
    "SELECT string_agg(schema_name || '.' || index_name || '@' || table_name, ',' ORDER BY ALL) FROM duckdb_indexes()",
    "main.i@t,main.t@t,main.v@t,s.i@t",
  ],
];

// ---------------------------------------------------------------------------
// P10: keys and indexes on nested-type columns and on expressions. A STRUCT, LIST, ARRAY, MAP or
// UNION value cannot be a primary-key, unique or index key; an ENUM can. Expressions over nested
// columns can, unparenthesized ones too. An index must refer to a column, have no side effects, no
// WHERE and no COLLATE. `duckdb_indexes().expressions` keeps column spellings as written.

const invalidKey = (type: string) =>
  `error Invalid type Error: Invalid Type [${type}]: Invalid type for index key.`;

/** The table the index cases of P10 run on. */
export const nestedKeyTable =
  "CREATE TABLE n (id INTEGER, s STRUCT(x INTEGER, y VARCHAR), l INTEGER[], m MAP(VARCHAR, INTEGER), u UNION(n INTEGER, s VARCHAR), e ENUM('x', 'y'), v VARCHAR)";

export const keyCases: readonly Case[] = [
  ["CREATE TABLE s1 (a STRUCT(x INTEGER) PRIMARY KEY)", invalidKey("STRUCT(x INTEGER)")],
  ["CREATE TABLE s2 (a STRUCT(x INTEGER) UNIQUE)", invalidKey("STRUCT(x INTEGER)")],
  ["CREATE TABLE l1 (a INTEGER[] PRIMARY KEY)", invalidKey("INTEGER[]")],
  ["CREATE TABLE l2 (a INTEGER[], UNIQUE (a))", invalidKey("INTEGER[]")],
  ["CREATE TABLE a1 (a INTEGER[2] PRIMARY KEY)", invalidKey("INTEGER[2]")],
  ["CREATE TABLE m1 (a MAP(VARCHAR, INTEGER) UNIQUE)", invalidKey("MAP(VARCHAR, INTEGER)")],
  [
    "CREATE TABLE u1 (a UNION(n INTEGER, s VARCHAR) PRIMARY KEY)",
    invalidKey("UNION(n INTEGER, s VARCHAR)"),
  ],
  ["CREATE TABLE e1 (a ENUM('x', 'y') PRIMARY KEY)", "ok"],
  [
    "CREATE TABLE k (a INTEGER, UNIQUE ((a + 1)))",
    'error Parser Error: syntax error at or near "("',
  ],
  [nestedKeyTable, "ok"],
  ["CREATE INDEX n_s ON n (s)", invalidKey("STRUCT(x INTEGER, y VARCHAR)")],
  ["CREATE INDEX n_s2 ON n ((s))", invalidKey("STRUCT(x INTEGER, y VARCHAR)")],
  ["CREATE INDEX n_l ON n (l)", invalidKey("INTEGER[]")],
  ["CREATE INDEX n_m ON n (m)", invalidKey("MAP(VARCHAR, INTEGER)")],
  ["CREATE INDEX n_u ON n (u)", invalidKey("UNION(n INTEGER, s VARCHAR)")],
  ["CREATE INDEX n_e ON n (e)", "ok"],
  ["CREATE INDEX n_sx ON n ((s.x))", "ok"],
  ["CREATE INDEX n_len ON n ((len(l)))", "ok"],
  ["CREATE INDEX n_l1 ON n ((l[1]))", "ok"],
  ["CREATE INDEX n_mk ON n ((m['k']))", "ok"],
  ["CREATE UNIQUE INDEX n_expr ON n ((id + 1), v)", "ok"],
  ["CREATE INDEX n_bare ON n (lower(v), id + 1, s.y)", "ok"],
  ["CREATE INDEX n_v ON n ((v), (V))", "ok"],
  [
    "CREATE INDEX n_one ON n ((1))",
    "error Binder Error: CREATE INDEX does not refer to any columns in the base table!",
  ],
  [
    "CREATE INDEX n_random ON n ((random()))",
    "error Binder Error: Index keys cannot contain expressions with side effects.",
  ],
  [
    "CREATE INDEX n_where ON n (v) WHERE id > 0",
    "error Not implemented Error: Creating partial indexes is not supported currently",
  ],
  [
    "CREATE INDEX n_collate ON n (v COLLATE nocase)",
    "error Not implemented Error: Index with collation not supported yet!",
  ],
  [
    "CREATE INDEX ON n (v)",
    "error Not implemented Error: Please provide an index name, e.g., CREATE INDEX my_name ...",
  ],
  ["CREATE INDEX main.n_q ON n (v)", 'error Parser Error: syntax error at or near "."'],
  [
    "SELECT string_agg(index_name || ':' || is_unique || ':' || expressions, ' | ' ORDER BY ALL) FROM duckdb_indexes()",
    "n_bare:false:['(lower(v))', '((id + 1))', '(s.y)'] | n_e:false:[e] | n_expr:true:['((id + 1))', v] | n_l1:false:['(l[1])'] | n_len:false:['(len(l))'] | n_mk:false:['(m[\\'k\\'])'] | n_sx:false:['(s.x)'] | n_v:false:[v, V]",
  ],
];

// ---------------------------------------------------------------------------
// P12: `duckdb_views().sql` is DuckDB's rendering of the parsed query, not the source text: two
// spellings of one query give the same text. The rendering parenthesizes operators, set operands
// and joins, writes `count(*)` as `count_star()`, lists as `list_value(…)`, `JOIN` as
// `INNER JOIN`, function names in lower case, and keeps the spelling of names and the
// qualification of the view (`main` omitted). A view's unaliased expression column is named after
// that rendering, and an unqualified FROM table is looked up in the view's schema, then in `main`.

export const viewSqlCases: readonly Case[] = [
  ['CREATE TABLE t (a INTEGER, "B" VARCHAR)', "ok"],
  ["CREATE SCHEMA s", "ok"],
  ["CREATE TABLE s.only_s (z INTEGER)", "ok"],
  [
    'create view v1 as select a+1, B as "B x", Upper(b) from T where A>1 order by 1 desc limit 2',
    "ok",
  ],
  [
    'CREATE VIEW v1f AS SELECT a + 1, B AS "B x", Upper(b) FROM T WHERE A > 1 ORDER BY 1 DESC LIMIT 2',
    "ok",
  ],
  [
    "SELECT string_agg(sql, ' | ' ORDER BY view_name) FROM duckdb_views() WHERE view_name LIKE 'v1%'",
    'CREATE VIEW v1 AS SELECT (a + 1), B AS "B x", upper(b) FROM T WHERE (A > 1) ORDER BY 1 DESC LIMIT 2; | CREATE VIEW v1f AS SELECT (a + 1), B AS "B x", upper(b) FROM T WHERE (A > 1) ORDER BY 1 DESC LIMIT 2;',
  ],
  [
    "SELECT string_agg(column_name, ',' ORDER BY column_index) FROM duckdb_columns() WHERE table_name = 'v1'",
    "(a + 1),B x,upper(b)",
  ],
  [
    "CREATE VIEW v2 AS SELECT count(*) AS n, [1] AS l FROM t JOIN t AS u USING (a) UNION SELECT 1, [t.a] FROM t LEFT OUTER JOIN t AS w ON w.a = t.a INTERSECT SELECT 3, [4] FROM t",
    "ok",
  ],
  [
    "SELECT sql FROM duckdb_views() WHERE view_name = 'v2'",
    "CREATE VIEW v2 AS (SELECT count_star() AS n, list_value(1) AS l FROM (t INNER JOIN t AS u USING (a))) UNION ((SELECT 1, list_value(t.a) FROM (t LEFT JOIN t AS w ON ((w.a = t.a)))) INTERSECT (SELECT 3, list_value(4) FROM t));",
  ],
  ["CREATE VIEW s.v3 AS SELECT z FROM only_s", "ok"],
  ["CREATE VIEW s.v4 AS SELECT a FROM t", "ok"],
  [
    "CREATE VIEW v5 AS SELECT z FROM only_s",
    "error Catalog Error: Table with name only_s does not exist!",
  ],
  ["CREATE VIEW main.v6 AS SELECT a FROM main.t", "ok"],
  [
    "SELECT string_agg(schema_name || '.' || view_name || ': ' || sql, ' | ' ORDER BY view_name) FROM duckdb_views() WHERE view_name IN ('v3', 'v4', 'v6')",
    "s.v3: CREATE VIEW s.v3 AS SELECT z FROM only_s; | s.v4: CREATE VIEW s.v4 AS SELECT a FROM t; | main.v6: CREATE VIEW v6 AS SELECT a FROM main.t;",
  ],
];

// ===========================================================================
// ADR 0014 probes P17–P32: migrations and the driver. Each probe asserts the observations of one
// group of "Facts this ADR relies on" (the fact number is given with each probe).

const columnsOf = (table: string): string =>
  `SELECT string_agg(column_name, ',' ORDER BY column_index) FROM duckdb_columns() WHERE table_name = '${table}'`;

const dataTypeOf = (table: string, column: string): string =>
  `SELECT data_type FROM duckdb_columns() WHERE table_name = '${table}' AND column_name = '${column}'`;

const tableSqlOf = (table: string): string =>
  `SELECT sql FROM duckdb_tables() WHERE table_name = '${table}'`;

const dependencyError = (table: string): string =>
  `error Dependency Error: Cannot alter entry "${table}" because there are entries that depend on it.`;

const abortedError =
  "error TransactionContext Error: Current transaction is aborted (please ROLLBACK)";

const duplicatesError = "error Constraint Error: Data contains duplicates on indexed column(s)";

const mainKeyError = (child: string): string =>
  `error Catalog Error: Could not drop the table because this table is main key table of the table "${child}"`;

const stillReferenced = (key: string): string =>
  `error Constraint Error: Violates foreign key constraint because key "${key}" is still referenced by a foreign key in a different table. If this is an unexpected constraint violation, please refer to our foreign key limitations in the documentation`;

// ---------------------------------------------------------------------------
// P17 (fact 1): `ALTER TABLE` forms. One action per statement; `ADD COLUMN` appends; defaults and
// `NOT NULL` change in place; `SET DATA TYPE` takes `USING`; `RENAME COLUMN` rewrites the `CHECK`
// and generation expressions that read the column; `RENAME TO` takes an unqualified name; there is
// no `SET SCHEMA` or `ALTER INDEX`, and `DROP TABLE` takes one name.

export const alterFormCases: readonly Case[] = [
  ["CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER)", "ok"],
  ["INSERT INTO t VALUES (1, NULL, 2)", "1"],
  [
    "ALTER TABLE t ADD COLUMN x INTEGER, ADD COLUMN y INTEGER",
    "error Parser Error: Only one ALTER command per statement is supported",
  ],
  ["ALTER TABLE t ADD COLUMN c INTEGER DEFAULT 7", "ok"],
  [columnsOf("t"), "id,a,b,c"],
  ["SELECT c FROM t", "7"],
  ["ALTER TABLE t ALTER COLUMN b SET DEFAULT 5", "ok"],
  ["SELECT column_default FROM duckdb_columns() WHERE table_name = 't' AND column_name = 'b'", "5"],
  ["ALTER TABLE t ALTER COLUMN b DROP DEFAULT", "ok"],
  [
    "SELECT column_default IS NULL FROM duckdb_columns() WHERE table_name = 't' AND column_name = 'b'",
    "true",
  ],
  [
    "ALTER TABLE t ALTER COLUMN a SET NOT NULL",
    "error Constraint Error: NOT NULL constraint failed: t.a",
  ],
  ["ALTER TABLE t ALTER COLUMN b SET NOT NULL", "ok"],
  ["ALTER TABLE t ALTER COLUMN b DROP NOT NULL", "ok"],
  [
    "ALTER TABLE t ALTER COLUMN id DROP NOT NULL",
    'error Catalog Error: column "id" is in a primary key',
  ],
  ["ALTER TABLE t ALTER COLUMN b SET DATA TYPE VARCHAR", "ok"],
  ["ALTER TABLE t ALTER COLUMN b TYPE BIGINT USING b::BIGINT * 10", "ok"],
  ["SELECT b FROM t", "20"],
  [dataTypeOf("t", "b"), "BIGINT"],
  [
    "CREATE TABLE r (a INTEGER CHECK (a > 0), b INTEGER, g INTEGER GENERATED ALWAYS AS (b + 1))",
    "ok",
  ],
  ["ALTER TABLE r RENAME COLUMN a TO a2", "ok"],
  ["ALTER TABLE r RENAME COLUMN b TO b2", "ok"],
  [
    tableSqlOf("r"),
    "CREATE TABLE r(a2 INTEGER, b2 INTEGER, g INTEGER GENERATED ALWAYS AS((b2 + 1)), CHECK((a2 > 0)));",
  ],
  ["ALTER TABLE r RENAME TO r2", "ok"],
  ["ALTER TABLE r2 RENAME TO main.r3", 'error Parser Error: syntax error at or near "."'],
  ["CREATE SCHEMA s", "ok"],
  ["ALTER TABLE r2 SET SCHEMA s", 'error Parser Error: syntax error at or near "SCHEMA"'],
  ["CREATE INDEX i ON r2 (b2)", "ok"],
  ["ALTER INDEX i RENAME TO j", 'error Parser Error: syntax error at or near "INDEX"'],
  ["DROP TABLE t, r2", "error Not implemented Error: Can only drop one object at a time"],
];

// ---------------------------------------------------------------------------
// P18 (fact 1): `ADD COLUMN` accepts `DEFAULT`, `NOT NULL` and `UNIQUE`. `NOT NULL` without a
// default fails on a nonempty table only. `CHECK`, `PRIMARY KEY`, `REFERENCES` and generated
// columns are refused.

export const addColumnCases: readonly Case[] = [
  ["CREATE TABLE e (id INTEGER)", "ok"],
  ["CREATE TABLE n (id INTEGER)", "ok"],
  ["INSERT INTO n VALUES (1)", "1"],
  ["CREATE TABLE pk (id INTEGER PRIMARY KEY)", "ok"],
  ["ALTER TABLE n ADD COLUMN d INTEGER DEFAULT 1 NOT NULL", "ok"],
  ["ALTER TABLE n ADD COLUMN u INTEGER UNIQUE", "ok"],
  [
    "ALTER TABLE n ADD COLUMN c INTEGER NOT NULL",
    "error Constraint Error: NOT NULL constraint failed: n.c",
  ],
  ["ALTER TABLE e ADD COLUMN c INTEGER NOT NULL", "ok"],
  [
    "ALTER TABLE e ADD COLUMN k INTEGER CHECK (k > 0)",
    "error Parser Error: Adding columns with CHECK constraints is not supported yet",
  ],
  [
    "ALTER TABLE e ADD COLUMN p INTEGER PRIMARY KEY",
    "error Parser Error: Adding columns with PRIMARY KEY constraints is not supported yet",
  ],
  [
    "ALTER TABLE e ADD COLUMN f INTEGER REFERENCES pk (id)",
    "error Parser Error: Adding columns with FOREIGN KEY constraints is not supported yet",
  ],
  [
    "ALTER TABLE e ADD COLUMN g INTEGER GENERATED ALWAYS AS (id + 1)",
    "error Parser Error: Adding generated columns after table creation is not supported yet",
  ],
  [columnsOf("n"), "id,d,u"],
  [columnsOf("e"), "id,c"],
  ["SELECT d FROM n", "1"],
];

// ---------------------------------------------------------------------------
// P19 (fact 1): `ADD PRIMARY KEY` and `ADD UNIQUE` succeed and check the data; `ADD CHECK`,
// `ADD FOREIGN KEY` and `DROP CONSTRAINT` are refused, and `DROP PRIMARY KEY` does not parse.

export const keyAlterCases: readonly Case[] = [
  ["CREATE TABLE k (a INTEGER, b INTEGER)", "ok"],
  ["INSERT INTO k VALUES (1, 1), (2, 1)", "2"],
  ["ALTER TABLE k ADD PRIMARY KEY (a)", "ok"],
  ["ALTER TABLE k ADD UNIQUE (b)", duplicatesError],
  ["UPDATE k SET b = a", "2"],
  ["ALTER TABLE k ADD UNIQUE (b)", "ok"],
  ["CREATE TABLE d (a INTEGER)", "ok"],
  ["INSERT INTO d VALUES (1), (1)", "2"],
  ["ALTER TABLE d ADD PRIMARY KEY (a)", duplicatesError],
  [
    "ALTER TABLE k ADD CHECK (a > 0)",
    "error Not implemented Error: No support for adding CHECK constraints with ALTER TABLE",
  ],
  [
    "ALTER TABLE d ADD FOREIGN KEY (a) REFERENCES k (a)",
    "error Not implemented Error: No support for adding FOREIGN_KEY constraints with ALTER TABLE",
  ],
  [
    "ALTER TABLE k DROP CONSTRAINT k_b_key",
    "error Not implemented Error: No support for that ALTER TABLE option yet!",
  ],
  ["ALTER TABLE k DROP PRIMARY KEY", 'error Parser Error: syntax error at or near "PRIMARY"'],
  [
    "SELECT string_agg(constraint_name, ',' ORDER BY constraint_name) FROM duckdb_constraints() WHERE table_name = 'k'",
    "k_a_not_null,k_a_pkey,k_b_key",
  ],
];

// ---------------------------------------------------------------------------
// P20 and P21 (fact 2): dependents block alterations. An explicit index on the table, or a foreign
// key that references it, blocks the same actions; `ADD COLUMN` without `UNIQUE`, `SET DEFAULT`
// and `DROP DEFAULT` still succeed.

/** The columns of the table the blocking cases alter. */
const blockedColumns = "a INTEGER, n INTEGER NOT NULL, s STRUCT(x INTEGER, z INTEGER), c INTEGER";

const blockingCases = (table: string): Case[] => [
  ...[
    "RENAME COLUMN a TO a2",
    "DROP COLUMN c",
    "ALTER COLUMN a SET NOT NULL",
    "ALTER COLUMN n DROP NOT NULL",
    "ALTER COLUMN a SET DATA TYPE BIGINT",
    "ADD PRIMARY KEY (a)",
    "ADD UNIQUE (a)",
    "ADD COLUMN u INTEGER UNIQUE",
    "ADD COLUMN s.y INTEGER",
    "DROP COLUMN s.z",
    "RENAME COLUMN s.x TO w",
    `RENAME TO ${table}2`,
  ].map((action): Case => [`ALTER TABLE ${table} ${action}`, dependencyError(table)]),
  ...["ADD COLUMN d INTEGER", "ALTER COLUMN a SET DEFAULT 1", "ALTER COLUMN a DROP DEFAULT"].map(
    (action): Case => [`ALTER TABLE ${table} ${action}`, "ok"],
  ),
];

export const indexBlockingCases: readonly Case[] = [
  [`CREATE TABLE t (id INTEGER, ${blockedColumns})`, "ok"],
  ["CREATE INDEX t_id ON t (id)", "ok"],
  ...blockingCases("t"),
  // An index created earlier in the same transaction blocks too.
  ["CREATE TABLE u (a INTEGER)", "ok"],
  ["BEGIN", "ok"],
  ["CREATE INDEX u_a ON u (a)", "ok"],
  ["ALTER TABLE u RENAME COLUMN a TO a2", dependencyError("u")],
  ["ROLLBACK", "ok"],
];

export const foreignKeyBlockingCases: readonly Case[] = [
  [`CREATE TABLE p (id INTEGER UNIQUE, ${blockedColumns})`, "ok"],
  ["CREATE TABLE ch (x INTEGER REFERENCES p (id))", "ok"],
  ...blockingCases("p"),
  ["DROP TABLE p", mainKeyError("ch")],
  ["DROP TABLE ch", "ok"],
  ["DROP TABLE p", "ok"],
];

// ---------------------------------------------------------------------------
// P22 (facts 1 and 2): column-level refusals. `SET DATA TYPE`, `RENAME COLUMN` and `DROP COLUMN`
// refuse the columns that keys, checks and generated columns involve, except that `DROP COLUMN`
// drops a `CHECK` that reads only that column. `DROP COLUMN` also fails when a key or index covers
// a later column. A table's own keys block nothing else.

export const columnRefusalCases: readonly Case[] = [
  ["CREATE TABLE p (id INTEGER PRIMARY KEY)", "ok"],
  [
    "CREATE TABLE t (k INTEGER PRIMARY KEY, u INTEGER UNIQUE, f INTEGER REFERENCES p (id), c INTEGER CHECK (c > 0), g INTEGER, gen INTEGER GENERATED ALWAYS AS (g + 1), z INTEGER)",
    "ok",
  ],
  [
    "ALTER TABLE t ALTER COLUMN c SET DATA TYPE BIGINT",
    "error Binder Error: Cannot change the type of a column that has a CHECK constraint specified",
  ],
  [
    "ALTER TABLE t ALTER COLUMN u SET DATA TYPE BIGINT",
    "error Binder Error: Cannot change the type of a column that has a UNIQUE or PRIMARY KEY constraint specified",
  ],
  [
    "ALTER TABLE t ALTER COLUMN k SET DATA TYPE BIGINT",
    "error Binder Error: Cannot change the type of a column that has a UNIQUE or PRIMARY KEY constraint specified",
  ],
  [
    "ALTER TABLE t ALTER COLUMN f SET DATA TYPE BIGINT",
    "error Binder Error: Cannot change the type of a column that has a FOREIGN KEY constraint specified",
  ],
  [
    "ALTER TABLE t ALTER COLUMN g SET DATA TYPE BIGINT",
    'error Binder Error: This column is referenced by the generated column "gen", so its type can not be changed',
  ],
  [
    "ALTER TABLE t ALTER COLUMN gen SET DATA TYPE BIGINT",
    "error Binder Error: Using generated columns in alter statement not supported",
  ],
  [
    "ALTER TABLE t RENAME COLUMN f TO f2",
    'error Catalog Error: Cannot rename column "f" because this is involved in the foreign key constraint',
  ],
  [
    "ALTER TABLE t DROP COLUMN k",
    'error Catalog Error: Cannot drop column "k" because there is a PRIMARY KEY constraint that depends on it',
  ],
  [
    "ALTER TABLE t DROP COLUMN u",
    'error Catalog Error: Cannot drop column "u" because there is a UNIQUE constraint that depends on it',
  ],
  [
    "ALTER TABLE t DROP COLUMN f",
    'error Catalog Error: Cannot drop column "f" because there is a FOREIGN KEY constraint that depends on it',
  ],
  [
    "ALTER TABLE t DROP COLUMN g",
    "error Catalog Error: Cannot drop column: column is a dependency of 1 or more generated column(s)",
  ],
  ["ALTER TABLE t DROP COLUMN z", "ok"],
  // Contrary to ADR 0014 fact 1, a CHECK that reads only the dropped column does not block the
  // drop: it is dropped with the column. A CHECK that also reads another column blocks it.
  ["ALTER TABLE t DROP COLUMN c", "ok"],
  [
    tableSqlOf("t"),
    "CREATE TABLE t(k INTEGER PRIMARY KEY, u INTEGER UNIQUE, f INTEGER, g INTEGER, gen INTEGER GENERATED ALWAYS AS((g + 1)), FOREIGN KEY (f) REFERENCES p(id));",
  ],
  ["CREATE TABLE tc (c INTEGER, z INTEGER, CHECK (c > z))", "ok"],
  [
    "ALTER TABLE tc DROP COLUMN c",
    'error Catalog Error: Cannot drop column "c" because there is a CHECK constraint that depends on it',
  ],
  // The referenced side of a foreign key.
  ["CREATE TABLE sr (id INTEGER PRIMARY KEY, d INTEGER REFERENCES sr (id))", "ok"],
  [
    "ALTER TABLE sr RENAME COLUMN d TO d2",
    'error Catalog Error: Cannot rename column "d" because this is involved in the foreign key constraint',
  ],
  // The position rule.
  ["CREATE TABLE q (a INTEGER, b INTEGER, c INTEGER UNIQUE)", "ok"],
  [
    "ALTER TABLE q DROP COLUMN a",
    "error Catalog Error: Cannot drop this column: an index depends on a column after it!",
  ],
  ["CREATE TABLE q2 (a INTEGER, b INTEGER PRIMARY KEY)", "ok"],
  [
    "ALTER TABLE q2 DROP COLUMN a",
    "error Catalog Error: Cannot drop this column: an index depends on a column after it!",
  ],
  ["CREATE TABLE q3 (a INTEGER, b INTEGER)", "ok"],
  ["CREATE INDEX q3_b ON q3 (b)", "ok"],
  ["DROP INDEX q3_b", "ok"],
  ["ALTER TABLE q3 DROP COLUMN a", "ok"],
  // A table's own primary key blocks nothing beyond the rules above.
  ["CREATE TABLE o (a INTEGER PRIMARY KEY, b INTEGER, c INTEGER)", "ok"],
  ["ALTER TABLE o RENAME COLUMN a TO a2", "ok"],
  ["ALTER TABLE o ALTER COLUMN b SET NOT NULL", "ok"],
  ["ALTER TABLE o ALTER COLUMN b DROP NOT NULL", "ok"],
  ["ALTER TABLE o DROP COLUMN c", "ok"],
  ["ALTER TABLE o DROP COLUMN b", "ok"],
];

// ---------------------------------------------------------------------------
// P23 (fact 3): views block nothing. `ALTER TABLE` and `DROP TABLE` under a view succeed and leave
// it stale; `DROP VIEW` leaves a view that reads it; `DROP SCHEMA` refuses a nonempty schema.

export const staleViewCases: readonly Case[] = [
  ["CREATE TABLE r (a INTEGER, b INTEGER)", "ok"],
  ["INSERT INTO r VALUES (1, 2)", "1"],
  ["CREATE VIEW v AS SELECT a, b FROM r", "ok"],
  ["ALTER TABLE r ALTER COLUMN b SET DATA TYPE VARCHAR", "ok"],
  [dataTypeOf("v", "b"), "INTEGER"],
  ["ALTER TABLE r RENAME COLUMN a TO a2", "ok"],
  ["SELECT * FROM v", 'error Binder Error: Referenced column "a" not found in FROM clause!'],
  ["CREATE TABLE dc (a INTEGER, b INTEGER)", "ok"],
  ["CREATE VIEW vdc AS SELECT a, b FROM dc", "ok"],
  ["ALTER TABLE dc DROP COLUMN b", "ok"],
  ["SELECT * FROM vdc", 'error Binder Error: Referenced column "b" not found in FROM clause!'],
  ["CREATE TABLE rn (a INTEGER)", "ok"],
  ["CREATE VIEW vrn AS SELECT a FROM rn", "ok"],
  ["ALTER TABLE rn RENAME TO rn2", "ok"],
  ["SELECT * FROM vrn", "error Catalog Error: Table with name rn does not exist!"],
  ["CREATE TABLE d (a INTEGER)", "ok"],
  ["CREATE VIEW vd AS SELECT a FROM d", "ok"],
  ["DROP TABLE d", "ok"],
  ["SELECT * FROM vd", "error Catalog Error: Table with name d does not exist!"],
  ["CREATE VIEW base AS SELECT 1 AS x", "ok"],
  ["CREATE VIEW reader AS SELECT x FROM base", "ok"],
  ["DROP VIEW base", "ok"],
  ["SELECT count(*) FROM duckdb_views() WHERE view_name = 'reader'", "1"],
  ["CREATE SCHEMA s", "ok"],
  ["CREATE TABLE s.t (a INTEGER)", "ok"],
  [
    "DROP SCHEMA s",
    'error Dependency Error: Cannot drop entry "s" because there are entries that depend on it.',
  ],
];

// ---------------------------------------------------------------------------
// P24 (fact 4): foreign-key bookkeeping. Renaming a child leaves the parent's record on the old
// name; a child recreated under its final name and refilled is tracked; a self-reference is
// accepted and a forward reference is not.

export const foreignKeyBookkeepingCases: readonly Case[] = [
  ["CREATE TABLE p (id INTEGER PRIMARY KEY)", "ok"],
  ["INSERT INTO p VALUES (1), (2)", "2"],
  ["CREATE TABLE c3 (x INTEGER REFERENCES p (id))", "ok"],
  ["INSERT INTO c3 VALUES (1)", "1"],
  ["ALTER TABLE c3 RENAME TO c4", "ok"],
  ["DELETE FROM p WHERE id = 2", "error Catalog Error: Table with name c3 does not exist!"],
  ["UPDATE p SET id = 3 WHERE id = 2", "error Catalog Error: Table with name c3 does not exist!"],
  ["DROP TABLE c4", "ok"],
  ["DROP TABLE p", mainKeyError("c3")],
  // A child created under a temporary name and renamed.
  ["CREATE TABLE p2 (id INTEGER PRIMARY KEY)", "ok"],
  ["INSERT INTO p2 VALUES (1), (2)", "2"],
  ["CREATE TABLE c_tmp (x INTEGER REFERENCES p2 (id))", "ok"],
  ["ALTER TABLE c_tmp RENAME TO c2", "ok"],
  ["DELETE FROM p2 WHERE id = 2", "error Catalog Error: Table with name c_tmp does not exist!"],
  // A child created under its final name and refilled from a temporary copy.
  ["CREATE TABLE p5 (id INTEGER PRIMARY KEY)", "ok"],
  ["INSERT INTO p5 VALUES (1)", "1"],
  ["CREATE TABLE c5 (x INTEGER REFERENCES p5 (id))", "ok"],
  ["INSERT INTO c5 VALUES (1)", "1"],
  ["CREATE TEMPORARY TABLE c5_copy AS SELECT * FROM c5", "1"],
  ["DROP TABLE c5", "ok"],
  ["CREATE TABLE c5 (x INTEGER REFERENCES p5 (id))", "ok"],
  ["INSERT INTO c5 SELECT * FROM temp.c5_copy", "1"],
  ["DELETE FROM p5", stillReferenced("x: 1")],
  ["DROP TABLE c5", "ok"],
  ["DROP TABLE p5", "ok"],
  // Self and forward references.
  ["CREATE TABLE sr (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES sr (id))", "ok"],
  [
    "CREATE TABLE fwd (x INTEGER REFERENCES later (id))",
    "error Catalog Error: Table with name later does not exist!",
  ],
  // Dropping a parent before its children aborts the transaction.
  ["CREATE TABLE pa (id INTEGER PRIMARY KEY)", "ok"],
  ["CREATE TABLE ca (x INTEGER REFERENCES pa (id))", "ok"],
  ["BEGIN", "ok"],
  ["DROP TABLE pa", mainKeyError("ca")],
  ["DROP TABLE ca", abortedError],
  ["ROLLBACK", "ok"],
];

/** The rebuild's file database: a parent, its child and grandchild, an index and a view. */
export const rebuildSetup: readonly Case[] = [
  ["CREATE TABLE p (id INTEGER PRIMARY KEY, v INTEGER)", "ok"],
  ["CREATE TABLE c (id INTEGER PRIMARY KEY, p_id INTEGER REFERENCES p (id))", "ok"],
  ["CREATE TABLE g (c_id INTEGER REFERENCES c (id))", "ok"],
  ["CREATE INDEX c_p ON c (p_id)", "ok"],
  [
    "CREATE VIEW v AS SELECT p.id, g.c_id FROM p JOIN c ON c.p_id = p.id JOIN g ON g.c_id = c.id",
    "ok",
  ],
  ["INSERT INTO p VALUES (1, 10), (2, 20)", "2"],
  ["INSERT INTO c VALUES (1, 1), (2, 2)", "2"],
  ["INSERT INTO g VALUES (1), (2)", "2"],
];

/** One transaction that rebuilds the three tables with `p.v` retyped. */
export const rebuildStatements: readonly Case[] = [
  ["BEGIN", "ok"],
  ['CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT * FROM main.p', "2"],
  ['CREATE TEMPORARY TABLE "__uncutsql_copy_2" AS SELECT * FROM main.c', "2"],
  ['CREATE TEMPORARY TABLE "__uncutsql_copy_3" AS SELECT * FROM main.g', "2"],
  ["DROP VIEW main.v", "ok"],
  ["DROP INDEX main.c_p", "ok"],
  ["DROP TABLE main.g", "ok"],
  ["DROP TABLE main.c", "ok"],
  ["DROP TABLE main.p", "ok"],
  ["CREATE TABLE main.p (id INTEGER PRIMARY KEY, v BIGINT)", "ok"],
  ["CREATE TABLE main.c (id INTEGER PRIMARY KEY, p_id INTEGER REFERENCES p (id))", "ok"],
  ["CREATE TABLE main.g (c_id INTEGER REFERENCES c (id))", "ok"],
  ['INSERT INTO main.p SELECT * FROM temp."__uncutsql_copy_1"', "2"],
  ['INSERT INTO main.c SELECT * FROM temp."__uncutsql_copy_2"', "2"],
  ['INSERT INTO main.g SELECT * FROM temp."__uncutsql_copy_3"', "2"],
  ["CREATE INDEX c_p ON main.c (p_id)", "ok"],
  [
    "CREATE VIEW main.v AS SELECT p.id, g.c_id FROM p JOIN c ON c.p_id = p.id JOIN g ON g.c_id = c.id",
    "ok",
  ],
  ['DROP TABLE temp."__uncutsql_copy_1"', "ok"],
  ['DROP TABLE temp."__uncutsql_copy_2"', "ok"],
  ['DROP TABLE temp."__uncutsql_copy_3"', "ok"],
  ["COMMIT", "ok"],
];

/** The checks after reopening the rebuilt file: data, index, view and foreign keys are intact. */
export const rebuiltCases: readonly Case[] = [
  [dataTypeOf("p", "v"), "BIGINT"],
  ["SELECT string_agg(id || ':' || c_id, ',' ORDER BY id) FROM v", "1:1,2:2"],
  ["SELECT string_agg(index_name, ',') FROM duckdb_indexes()", "c_p"],
  ["DELETE FROM p WHERE id = 1", stillReferenced("p_id: 1")],
  ["DELETE FROM c WHERE id = 1", stillReferenced("c_id: 1")],
  [
    "INSERT INTO g VALUES (9)",
    'error Constraint Error: Violates foreign key constraint because key "id: 9" does not exist in the referenced table',
  ],
  ["DELETE FROM g", "2"],
  ["DELETE FROM c", "2"],
  ["DELETE FROM p", "2"],
  ["DROP TABLE g", "ok"],
  ["DROP TABLE c", "ok"],
  ["DROP TABLE p", "ok"],
];

// ---------------------------------------------------------------------------
// P25 (fact 5): nested types. Struct fields have their own actions; struct casts match fields by
// name, case-insensitively; list, map, array, enum and union changes succeed with data, apart from
// the data-dependent ones, which all succeed on an empty table.

export const nestedAlterCases: readonly Case[] = [
  ["CREATE TABLE n (s STRUCT(a INTEGER, b VARCHAR), l STRUCT(f INTEGER)[])", "ok"],
  ["INSERT INTO n VALUES ({'a': 1, 'b': 'x'}, [{'f': 1}])", "1"],
  ["ALTER TABLE n ADD COLUMN s.c INTEGER", "ok"],
  ["ALTER TABLE n DROP COLUMN s.b", "ok"],
  ["ALTER TABLE n RENAME COLUMN s.a TO a2", "ok"],
  ["ALTER TABLE n ADD COLUMN l.element.g VARCHAR", "ok"],
  ["ALTER TABLE n RENAME COLUMN l.element.f TO f2", "ok"],
  [dataTypeOf("n", "s"), "STRUCT(a2 INTEGER, c INTEGER)"],
  [dataTypeOf("n", "l"), "STRUCT(f2 INTEGER, g VARCHAR)[]"],
  ["SELECT s::VARCHAR || ' ' || l::VARCHAR FROM n", "{'a2': 1, 'c': NULL} [{'f2': 1, 'g': NULL}]"],
  // Struct casts match fields by name.
  ["CREATE TABLE m (s STRUCT(a INTEGER, b VARCHAR))", "ok"],
  ["INSERT INTO m VALUES ({'a': 1, 'b': 'x'})", "1"],
  ["ALTER TABLE m ALTER COLUMN s SET DATA TYPE STRUCT(c INTEGER, A BIGINT)", "ok"],
  ["SELECT s::VARCHAR FROM m", "{'c': NULL, 'A': 1}"],
  ["SELECT ({'a': 1, 'b': 'x'}::STRUCT(B VARCHAR, z INTEGER))::VARCHAR", "{'B': x, 'z': NULL}"],
  [
    "SELECT ({'x': 1}::STRUCT(y INTEGER))::VARCHAR",
    "error Binder Error: STRUCT to STRUCT cast must have at least one matching member, inputs are (STRUCT(x INTEGER)) and (STRUCT(y INTEGER))",
  ],
  ["CREATE TABLE mn (s STRUCT(a INTEGER))", "ok"],
  ["INSERT INTO mn VALUES (NULL)", "1"],
  [
    "ALTER TABLE mn ALTER COLUMN s SET DATA TYPE STRUCT(z INTEGER)",
    "error Binder Error: STRUCT to STRUCT cast must have at least one matching member, inputs are (STRUCT(a INTEGER)) and (STRUCT(z INTEGER))",
  ],
  ["CREATE TABLE m2 (s STRUCT(b VARCHAR, a BIGINT))", "ok"],
  ["INSERT INTO m2 SELECT {'a': 1, 'z': 2}", "1"],
  ["SELECT s::VARCHAR FROM m2", "{'b': NULL, 'a': 1}"],
  // Only the case of a field name changes.
  ["CREATE TABLE cs (s STRUCT(ab INTEGER))", "ok"],
  ["INSERT INTO cs VALUES ({'ab': 1})", "1"],
  ["ALTER TABLE cs ALTER COLUMN s SET DATA TYPE STRUCT(AB INTEGER)", "ok"],
  ["SELECT s::VARCHAR FROM cs", "{'AB': 1}"],
  // Lists, maps, arrays, enums and unions.
  [
    "CREATE TABLE c (l INTEGER[], m MAP(VARCHAR, INTEGER), a INTEGER[2], e ENUM('x', 'y'), u UNION(n INTEGER, s VARCHAR))",
    "ok",
  ],
  ["INSERT INTO c VALUES ([1], MAP {'k': 1}, [1, 2], 'x', union_value(n := 1))", "1"],
  ["ALTER TABLE c ALTER COLUMN l SET DATA TYPE BIGINT[]", "ok"],
  ["ALTER TABLE c ALTER COLUMN m SET DATA TYPE MAP(VARCHAR, BIGINT)", "ok"],
  ["ALTER TABLE c ALTER COLUMN a SET DATA TYPE INTEGER[]", "ok"],
  ["ALTER TABLE c ALTER COLUMN e SET DATA TYPE ENUM('x', 'y', 'z')", "ok"],
  ["ALTER TABLE c ALTER COLUMN u SET DATA TYPE UNION(n INTEGER, s VARCHAR, b BOOLEAN)", "ok"],
  [
    "SELECT concat_ws(' | ', typeof(l), typeof(m), typeof(a), typeof(e), typeof(u), l::VARCHAR, m::VARCHAR, a::VARCHAR, e, u) FROM c",
    "BIGINT[] | MAP(VARCHAR, BIGINT) | INTEGER[] | ENUM('x', 'y', 'z') | UNION(n INTEGER, s VARCHAR, b BOOLEAN) | [1] | {k=1} | [1, 2] | x | 1",
  ],
  [
    "ALTER TABLE c ALTER COLUMN l SET DATA TYPE BIGINT[3]",
    "error Conversion Error: Cannot cast list with length 1 to array with length 3",
  ],
  [
    "ALTER TABLE c ALTER COLUMN e SET DATA TYPE ENUM('y', 'z')",
    "error Conversion Error: Type ENUM('x', 'y', 'z') with value x can't be cast to the destination type ENUM('y', 'z')",
  ],
  ["ALTER TABLE c ALTER COLUMN e SET DATA TYPE ENUM('x', 'y')", "ok"],
  [
    "ALTER TABLE c ALTER COLUMN u SET DATA TYPE UNION(n INTEGER, s VARCHAR)",
    'error Conversion Error: Type UNION(n INTEGER, s VARCHAR, b BOOLEAN) can\'t be cast as UNION(n INTEGER, s VARCHAR). The member "b" is not present in target union',
  ],
  [
    "ALTER TABLE c ALTER COLUMN u SET DATA TYPE UNION(n INTEGER, s VARCHAR, c BOOLEAN)",
    'error Conversion Error: Type UNION(n INTEGER, s VARCHAR, b BOOLEAN) can\'t be cast as UNION(n INTEGER, s VARCHAR, c BOOLEAN). The member "b" is not present in target union',
  ],
  // The same changes on an empty table.
  [
    "CREATE TABLE ce (l INTEGER[], e ENUM('x', 'y'), u UNION(n INTEGER, s VARCHAR, b BOOLEAN))",
    "ok",
  ],
  ["ALTER TABLE ce ALTER COLUMN l SET DATA TYPE INTEGER[3]", "ok"],
  ["ALTER TABLE ce ALTER COLUMN e SET DATA TYPE ENUM('y')", "ok"],
  ["ALTER TABLE ce ALTER COLUMN u SET DATA TYPE UNION(n INTEGER, s VARCHAR)", "ok"],
  ["ALTER TABLE ce ALTER COLUMN u SET DATA TYPE UNION(n INTEGER, t VARCHAR)", "ok"],
];

// ---------------------------------------------------------------------------
// P26 (fact 6): casts are checked against the data. Every probed change succeeds on an empty
// table and on `NULL` rows; a value fails an unimplemented or narrowing cast.

export const dataCastCases: readonly Case[] = [
  ["CREATE TABLE e (i INTEGER, s STRUCT(a INTEGER), b INTEGER)", "ok"],
  ["ALTER TABLE e ALTER COLUMN i SET DATA TYPE DATE", "ok"],
  ["ALTER TABLE e ALTER COLUMN s SET DATA TYPE INTEGER[]", "ok"],
  ["ALTER TABLE e ALTER COLUMN b SET DATA TYPE TINYINT", "ok"],
  ["CREATE TABLE z (i INTEGER, s STRUCT(a INTEGER), b INTEGER)", "ok"],
  ["INSERT INTO z VALUES (NULL, NULL, NULL)", "1"],
  ["ALTER TABLE z ALTER COLUMN i SET DATA TYPE DATE", "ok"],
  ["ALTER TABLE z ALTER COLUMN s SET DATA TYPE INTEGER[]", "ok"],
  ["ALTER TABLE z ALTER COLUMN b SET DATA TYPE TINYINT", "ok"],
  ["CREATE TABLE v (i INTEGER, s STRUCT(a INTEGER), b INTEGER)", "ok"],
  ["INSERT INTO v VALUES (1, {'a': 1}, 300)", "1"],
  [
    "ALTER TABLE v ALTER COLUMN i SET DATA TYPE DATE",
    "error Conversion Error: Unimplemented type for cast (INTEGER -> DATE)",
  ],
  [
    "ALTER TABLE v ALTER COLUMN s SET DATA TYPE INTEGER[]",
    "error Conversion Error: Unimplemented type for cast (STRUCT(a INTEGER) -> INTEGER[])",
  ],
  [
    "ALTER TABLE v ALTER COLUMN b SET DATA TYPE TINYINT",
    "error Conversion Error: Type INT32 with value 300 can't be cast because the value is out of range for the destination type INT8",
  ],
  ["ALTER TABLE v ALTER COLUMN b SET DATA TYPE SMALLINT", "ok"],
];

// ---------------------------------------------------------------------------
// P27 (fact 7): transactions. Every statement of the subset runs inside `BEGIN … COMMIT` and
// `ROLLBACK` undoes it; a failure aborts the transaction and `COMMIT` then commits nothing.

/** Schemas, tables, views and indexes as one text, to compare the catalog across a rollback. */
const catalogText = (connection: DuckDBConnection): Promise<string> =>
  outcome(
    connection,
    `SELECT concat_ws(' | ',
       (SELECT string_agg(schema_name, ',' ORDER BY schema_name) FROM duckdb_schemas() WHERE NOT internal),
       (SELECT string_agg(sql, ' ' ORDER BY sql) FROM duckdb_tables()),
       (SELECT string_agg(sql, ' ' ORDER BY sql) FROM duckdb_views() WHERE NOT internal),
       (SELECT string_agg(sql, ' ' ORDER BY sql) FROM duckdb_indexes()))`,
  );

export const rollbackSetup: readonly string[] = [
  "CREATE SCHEMA old",
  "CREATE TABLE old.t (x INTEGER)",
  "CREATE TABLE pre (a INTEGER, b INTEGER NOT NULL, c INTEGER DEFAULT 1, d INTEGER, s STRUCT(x INTEGER))",
  "INSERT INTO pre VALUES (1, 1, 1, 1, {'x': 1})",
  "CREATE TABLE gone (x INTEGER)",
  "CREATE TABLE idx (x INTEGER)",
  "CREATE INDEX idx_x ON idx (x)",
  "CREATE VIEW pre_v AS SELECT a FROM pre",
];

export const transactionalStatements: readonly string[] = [
  "CREATE SCHEMA s",
  "CREATE TABLE s.t (x INTEGER PRIMARY KEY)",
  "CREATE INDEX s_t_x ON s.t (x)",
  "CREATE VIEW s.v AS SELECT x FROM s.t",
  "DROP VIEW pre_v",
  "DROP INDEX idx_x",
  "DROP TABLE gone",
  "DROP TABLE old.t",
  "DROP SCHEMA old",
  "ALTER TABLE pre ADD COLUMN e INTEGER DEFAULT 2",
  "ALTER TABLE pre DROP COLUMN e",
  "ALTER TABLE pre RENAME COLUMN d TO d2",
  "ALTER TABLE pre ALTER COLUMN d2 SET DATA TYPE BIGINT",
  "ALTER TABLE pre ALTER COLUMN c SET DEFAULT 3",
  "ALTER TABLE pre ALTER COLUMN c DROP DEFAULT",
  "ALTER TABLE pre ALTER COLUMN a SET NOT NULL",
  "ALTER TABLE pre ALTER COLUMN b DROP NOT NULL",
  "ALTER TABLE pre ADD COLUMN s.y INTEGER",
  "ALTER TABLE pre RENAME COLUMN s.x TO z",
  "ALTER TABLE pre DROP COLUMN s.y",
  "ALTER TABLE pre ADD PRIMARY KEY (a)",
  "ALTER TABLE pre ADD UNIQUE (b)",
  "ALTER TABLE pre RENAME TO post",
  "DROP TABLE post",
];

/** Runs the transactional statements and rolls them back. */
export const rollbackProbe = async (
  connection: DuckDBConnection,
): Promise<{
  readonly changed: boolean;
  readonly restored: boolean;
  readonly rows: string;
  readonly statements: Case[];
}> => {
  for (const sql of rollbackSetup) {
    await connection.run(sql);
  }
  const before = await catalogText(connection);
  await connection.run("BEGIN");
  const statements = await outcomes(
    connection,
    transactionalStatements.map((sql): Case => [sql, "ok"]),
  );
  const inside = await catalogText(connection);
  await connection.run("ROLLBACK");
  return {
    changed: inside !== before,
    restored: (await catalogText(connection)) === before,
    rows: await outcome(connection, "SELECT pre::VARCHAR FROM pre"),
    statements,
  };
};

export const abortedTransactionCases: readonly Case[] = [
  ["CREATE TABLE t (a INTEGER)", "ok"],
  ["BEGIN", "ok"],
  ["INSERT INTO t VALUES (1)", "1"],
  ["CREATE TABLE t (a INTEGER)", 'error Catalog Error: Table with name "t" already exists!'],
  ["INSERT INTO t VALUES (2)", abortedError],
  ["COMMIT", "ok"],
  ["SELECT count(*) FROM t", "0"],
];

// ---------------------------------------------------------------------------
// Files and child processes (P24, P27, P29, P30).

/** Runs `body` with a fresh temporary directory, removed afterward. */
export const withDirectory = async <A>(body: (directory: string) => Promise<A>): Promise<A> => {
  // The real path: DuckDB reports some paths resolved (`/private/var/…` on macOS).
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "uncutsql-duckdb-")));
  try {
    return await body(directory);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

const errorLine = (cause: unknown): string =>
  `error ${(cause instanceof Error ? cause.message : String(cause)).split("\n")[0]}`;

/** Opens `path` with `instanceOptions` and `options`. */
const openInstance = async (
  path: string,
  options: Readonly<Record<string, string>> = {},
): Promise<DuckDBInstance> => {
  const { DuckDBInstance } = await bindings();
  return DuckDBInstance.create(path, { ...instanceOptions, ...options });
};

/** Runs `body` on a new connection of `instance`, closed afterward. */
const connected = async <A>(
  instance: DuckDBInstance,
  body: (connection: DuckDBConnection) => Promise<A>,
): Promise<A> => {
  const connection = await instance.connect();
  try {
    return await body(connection);
  } finally {
    connection.closeSync();
  }
};

/** Opens `path`, runs `body` on one connection, and closes both. */
const withFile = async <A>(
  path: string,
  body: (connection: DuckDBConnection) => Promise<A>,
  options: Readonly<Record<string, string>> = {},
): Promise<A> => {
  const instance = await openInstance(path, options);
  try {
    return await connected(instance, body);
  } finally {
    instance.closeSync();
  }
};

/** `ok`, or the error of opening `path`. */
const openOutcome = async (
  path: string,
  options: Readonly<Record<string, string>> = {},
): Promise<string> => {
  try {
    (await openInstance(path, options)).closeSync();
    return "ok";
  } catch (cause) {
    return errorLine(cause);
  }
};

/** Replaces the directory, executable, PID and user of a message with placeholders. */
const normalize = (text: string, directory: string): string =>
  text
    .replaceAll(directory, "<dir>")
    // macOS names the holder's user ("… (PID n) by user u."); Linux does not ("… (PID n).").
    .replace(/held in .* \(PID \d+\)(?: by user [^.]+)?\./, "held in <executable> (PID n).")
    .replace(/"[^"]*\.duckdb\/extensions\/[^"]*"/, '"<extensions>"');

const readWrite = { access_mode: "READ_WRITE" };
const readOnly = { access_mode: "READ_ONLY" };

/** The bindings module, imported by the child processes. */
const bindingsUrl = import.meta.resolve("@duckdb/node-api");

const childPrelude = `const { DuckDBInstance } = await import(process.argv[1]);
const path = process.argv[2];
const options = JSON.parse(process.argv[3]);`;

const nodeArguments = (
  script: string,
  path: string,
  options: Readonly<Record<string, string>>,
): string[] => [
  "--input-type=module",
  "-e",
  `${childPrelude}\n${script}`,
  bindingsUrl,
  path,
  JSON.stringify({ ...instanceOptions, ...options }),
];

/** Runs `script` in a child Node process and returns its trimmed output. */
const runChild = (
  script: string,
  path: string,
  options: Readonly<Record<string, string>> = {},
): { readonly output: string; readonly status: number | null } => {
  const result = spawnSync(process.execPath, nodeArguments(script, path, options), {
    encoding: "utf8",
  });
  if (result.error !== undefined || result.stderr.trim() !== "") {
    throw new Error(`child process failed: ${result.error?.message ?? result.stderr}`);
  }
  return { output: result.stdout.trim(), status: result.status };
};

const childOpenScript = `try {
  (await DuckDBInstance.create(path, options)).closeSync();
  console.log("ok");
} catch (cause) {
  console.log("error " + cause.message.split("\\n")[0]);
}`;

/** `ok`, or the error of opening `path` from another process. */
const childOpen = (path: string, options: Readonly<Record<string, string>> = {}): string =>
  runChild(childOpenScript, path, options).output;

const childHoldScript = `const instance = await DuckDBInstance.create(path, options);
console.log("ready");
process.stdin.resume();
process.stdin.on("end", () => {
  instance.closeSync();
  process.exit(0);
});`;

/** Runs `body` while another process holds `path` open with `options`. */
const whileChildHolds = async <A>(
  path: string,
  options: Readonly<Record<string, string>>,
  body: () => Promise<A>,
): Promise<A> => {
  const child = spawn(process.execPath, nodeArguments(childHoldScript, path, options), {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      if (stdout.includes("ready")) {
        resolve();
      }
    });
    child.on("exit", () => reject(new Error(`the child process did not open ${path}: ${stderr}`)));
  });
  try {
    return await body();
  } finally {
    child.stdin.end();
    await exited;
  }
};

/** P24: the rebuild transaction on a file, then the checks after reopening it. */
export const rebuildProbe = (): Promise<{
  readonly after: Case[];
  readonly rebuild: Case[];
  readonly setup: Case[];
}> =>
  withDirectory(async (directory) => {
    const path = join(directory, "app.duckdb");
    const setup = await withFile(path, (connection) => outcomes(connection, rebuildSetup));
    const rebuild = await withFile(path, (connection) => outcomes(connection, rebuildStatements));
    const after = await withFile(path, (connection) => outcomes(connection, rebuiltCases));
    return { after, rebuild, setup };
  });

const childExitScript = `const instance = await DuckDBInstance.create(path, options);
const connection = await instance.connect();
await connection.run("CREATE TABLE committed (x INTEGER)");
await connection.run("INSERT INTO committed VALUES (1)");
await connection.run("BEGIN");
await connection.run("CREATE TABLE uncommitted (x INTEGER)");
await connection.run("INSERT INTO committed VALUES (2)");
process.exit(0);`;

/** P27: a child process exits inside a transaction; the file is then reopened. */
export const interruptedProbe = (): Promise<{
  readonly status: number | null;
  readonly tables: string;
  readonly values: string;
  readonly wal: boolean;
}> =>
  withDirectory(async (directory) => {
    const path = join(directory, "app.duckdb");
    const { status } = runChild(childExitScript, path);
    const wal = existsSync(`${path}.wal`);
    return withFile(path, async (connection) => ({
      status,
      tables: await outcome(
        connection,
        "SELECT string_agg(table_name, ',' ORDER BY table_name) FROM duckdb_tables()",
      ),
      values: await outcome(connection, "SELECT string_agg(x::VARCHAR, ',') FROM committed"),
      wal,
    }));
  });

// ---------------------------------------------------------------------------
// P28 (fact 8): the `error()` guard, and a second connection of the same instance.

export const guardCases: readonly Case[] = [
  ["CREATE TABLE audit (id INTEGER, note VARCHAR)", "ok"],
  ["SELECT error('drop_if_empty: main.audit') FROM main.audit LIMIT 1", "ok"],
  ["INSERT INTO audit VALUES (1, NULL)", "1"],
  [
    "SELECT error('drop_if_empty: main.audit') FROM main.audit LIMIT 1",
    "error Invalid Input Error: drop_if_empty: main.audit",
  ],
  [
    "SELECT error('drop_column_if_nonnull: main.audit.note') FROM main.audit WHERE note IS NOT NULL LIMIT 1",
    "ok",
  ],
  ["UPDATE audit SET note = 'x'", "1"],
  [
    "SELECT error('drop_column_if_nonnull: main.audit.note') FROM main.audit WHERE note IS NOT NULL LIMIT 1",
    "error Invalid Input Error: drop_column_if_nonnull: main.audit.note",
  ],
  ["BEGIN", "ok"],
  [
    "SELECT error('drop_if_empty: main.audit') FROM main.audit LIMIT 1",
    "error Invalid Input Error: drop_if_empty: main.audit",
  ],
  ["DROP TABLE audit", abortedError],
  ["ROLLBACK", "ok"],
  ["SELECT count(*) FROM audit", "1"],
];

/** A statement on connection `a` or `b` of one instance, and its expected outcome. */
export type ConnectionCase = readonly [connection: "a" | "b", sql: string, outcome: string];

export const sameInstanceCases: readonly ConnectionCase[] = [
  ["a", "CREATE TABLE audit (id INTEGER)", "ok"],
  ["a", "BEGIN", "ok"],
  ["a", "SELECT error('drop_if_empty: main.audit') FROM main.audit LIMIT 1", "ok"],
  ["b", "INSERT INTO audit VALUES (1)", "1"],
  ["a", "DROP TABLE audit", "ok"],
  ["a", "COMMIT", "ok"],
  ["b", "SELECT count(*) FROM duckdb_tables() WHERE table_name = 'audit'", "0"],
  ["a", "CREATE TABLE t (id INTEGER)", "ok"],
  ["a", "BEGIN", "ok"],
  ["a", "ALTER TABLE t ADD COLUMN x INTEGER", "ok"],
  [
    "b",
    "INSERT INTO t VALUES (1)",
    'error TransactionContext Error: Transaction conflict: attempting to insert into table "t" but it has been altered by a different transaction',
  ],
  ["a", "COMMIT", "ok"],
];

/** Runs the cases in order on two connections of one in-memory instance. */
export const twoConnectionOutcomes = async (
  cases: readonly ConnectionCase[],
): Promise<ConnectionCase[]> => {
  const instance = await openInstance(":memory:");
  try {
    return await connected(instance, (a) =>
      connected(instance, async (b) => {
        const result: ConnectionCase[] = [];
        for (const [name, sql] of cases) {
          result.push([name, sql, await outcome(name === "a" ? a : b, sql)]);
        }
        return result;
      }),
    );
  } finally {
    instance.closeSync();
  }
};

// ---------------------------------------------------------------------------
// P29 (fact 9): file creation, open errors and locks.

export const fileProbe = (): Promise<Record<string, unknown>> =>
  withDirectory(async (directory) => {
    const path = join(directory, "app.duckdb");
    const instance = await openInstance(path);
    let open: Record<string, unknown>;
    try {
      open = await connected(instance, async (connection) => ({
        database: existsSync(path),
        name: await outcome(connection, "SELECT current_database()"),
        wal: existsSync(`${path}.wal`),
        walAfterWrite:
          (await outcome(connection, "CREATE TABLE t (x INTEGER)")) === "ok" &&
          existsSync(`${path}.wal`),
      }));
    } finally {
      instance.closeSync();
    }
    writeFileSync(join(directory, "text.duckdb"), "not a database\n");
    return {
      closed: { database: existsSync(path), wal: existsSync(`${path}.wal`) },
      errors: [
        await openOutcome(join(directory, "missing", "app.duckdb")),
        await openOutcome(join(directory, "text.duckdb")),
        await openOutcome(join(directory, "absent.duckdb"), readOnly),
      ].map((text) => normalize(text, directory)),
      open,
    };
  });

/** A `.wal` file appears with the first write, not at open, and is gone after a clean close. */
export const expectedFiles = {
  closed: { database: true, wal: false },
  errors: [
    'error IO Error: Cannot open file "<dir>/missing/app.duckdb": No such file or directory',
    'error IO Error: The file "<dir>/text.duckdb" exists, but it is not a valid DuckDB database file!',
    'error IO Error: Cannot open database "<dir>/absent.duckdb" in read-only mode: database does not exist',
  ],
  open: { database: true, name: "app", wal: false, walAfterWrite: true },
};

/** The lock error, held by another process, as `normalize` writes it. */
const lockError = (file: string, readOnlyHint = false): string =>
  `error IO Error: Could not set lock on file "<dir>/${file}": Conflicting lock is held in <executable> (PID n).${
    readOnlyHint
      ? " However, you would be able to open this database in read-only mode, e.g. by using the -readonly parameter in the CLI."
      : ""
  } See also https://duckdb.org/docs/current/connect/concurrency`;

export const expectedCrossProcessLocks = {
  heldReadOnly: { readOnly: "ok", readWrite: lockError("app.duckdb", true) },
  heldReadWrite: { readOnly: lockError("app.duckdb"), readWrite: lockError("app.duckdb") },
  parentHeldReadWrite: { readOnly: lockError("app.duckdb"), readWrite: lockError("app.duckdb") },
};

export const expectedInProcessLocks = {
  cached: {
    childAfterOneClosed: lockError("cache.duckdb"),
    otherOptions:
      "error Connection Error: Can't open a connection to same database file with a different configuration than existing connections",
    twoSeesShared: "1",
  },
  created: {
    childAfterSecondClosed: "ok",
    childWhileBothOpen: lockError("app.duckdb"),
    firstWrites: "1",
    secondSeesA: "0",
    secondWrites: "ok",
  },
};

/** Across processes: what each open gives while another process holds the file. */
export const crossProcessLockProbe = (): Promise<Record<string, unknown>> =>
  withDirectory(async (directory) => {
    const path = join(directory, "app.duckdb");
    (await openInstance(path)).closeSync();
    const attempts = async () => ({
      readOnly: normalize(await openOutcome(path, readOnly), directory),
      readWrite: normalize(await openOutcome(path, readWrite), directory),
    });
    const childAttempts = () => ({
      readOnly: normalize(childOpen(path, readOnly), directory),
      readWrite: normalize(childOpen(path, readWrite), directory),
    });
    const heldReadWrite = await whileChildHolds(path, readWrite, attempts);
    const heldReadOnly = await whileChildHolds(path, readOnly, attempts);
    const parentReadWrite = await openInstance(path, readWrite);
    let parentHeldReadWrite: Record<string, string>;
    try {
      parentHeldReadWrite = childAttempts();
    } finally {
      parentReadWrite.closeSync();
    }
    return { heldReadOnly, heldReadWrite, parentHeldReadWrite };
  });

/** Within one process: two `create` instances on one file, and `fromCache`. */
export const inProcessLockProbe = (): Promise<Record<string, unknown>> =>
  withDirectory(async (directory) => {
    const { DuckDBInstance } = await bindings();
    const path = join(directory, "app.duckdb");
    const first = await openInstance(path);
    let created: Record<string, unknown>;
    try {
      const second = await openInstance(path);
      let secondClosed = false;
      try {
        await connected(first, (connection) => connection.run("CREATE TABLE a (x INTEGER)"));
        const firstWrites = await connected(first, (c) => outcome(c, "INSERT INTO a VALUES (1)"));
        const secondSeesA = await connected(second, (c) =>
          outcome(c, "SELECT count(*) FROM duckdb_tables() WHERE table_name = 'a'"),
        );
        const secondWrites = await connected(second, (c) =>
          outcome(c, "CREATE TABLE b (x INTEGER)"),
        );
        created = {
          childWhileBothOpen: normalize(childOpen(path, readWrite), directory),
          firstWrites,
          secondSeesA,
          secondWrites,
        };
        second.closeSync();
        secondClosed = true;
        created = {
          ...created,
          childAfterSecondClosed: normalize(childOpen(path, readWrite), directory),
        };
      } finally {
        if (!secondClosed) {
          second.closeSync();
        }
      }
    } finally {
      first.closeSync();
    }
    const cachePath = join(directory, "cache.duckdb");
    const one = await DuckDBInstance.fromCache(cachePath, { ...instanceOptions });
    let cached: Record<string, unknown>;
    try {
      const two = await DuckDBInstance.fromCache(cachePath, { ...instanceOptions });
      await connected(one, (connection) => connection.run("CREATE TABLE shared (x INTEGER)"));
      cached = {
        otherOptions: await DuckDBInstance.fromCache(cachePath, {
          ...instanceOptions,
          threads: "1",
        }).then(
          () => "ok",
          (cause: unknown) => errorLine(cause),
        ),
        twoSeesShared: await connected(two, (c) =>
          outcome(c, "SELECT count(*) FROM duckdb_tables() WHERE table_name = 'shared'"),
        ),
      };
      two.closeSync();
      cached = {
        ...cached,
        childAfterOneClosed: normalize(childOpen(cachePath, readWrite), directory),
      };
    } finally {
      one.closeSync();
    }
    return { cached, created };
  });

// ---------------------------------------------------------------------------
// P30 (facts 10 and 12): instance options and the settings of a default instance.

const disabled = (target: string): string =>
  `error Permission Error: Cannot access ${target} - file system operations are disabled by configuration`;

/** Statements on a file database opened with `enable_external_access = false`. */
export const restrictedCases: readonly Case[] = [
  ["CREATE TABLE t (x INTEGER)", "ok"],
  ["INSERT INTO t VALUES (1)", "1"],
  ["CREATE TEMPORARY TABLE tt AS SELECT * FROM t", "1"],
  ["ATTACH '<dir>/other.duckdb' AS o", disabled('file "<dir>/other.duckdb"')],
  ["COPY t TO '<dir>/out.csv'", disabled('file "<dir>/out.csv"')],
  ["SELECT * FROM read_csv('<dir>/in.csv')", disabled('file "<dir>/in.csv"')],
  ["INSTALL inet", disabled('directory "<extensions>"')],
  [
    "SET enable_external_access = true",
    "error Invalid Input Error: Cannot enable external access while database is running",
  ],
  ["SET autoload_known_extensions = false", "ok"],
  ["SET preserve_identifier_case = false", "ok"],
];

/** The history table of ADR 0014, which needs no extension load. */
export const historyTable = `CREATE TABLE main."__uncutsql_migrations" (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  sha256 VARCHAR NOT NULL,
  dialect VARCHAR NOT NULL,
  format_version INTEGER NOT NULL,
  database_json VARCHAR NOT NULL,
  catalog_json VARCHAR NOT NULL,
  engine_version VARCHAR NOT NULL,
  applied_at TIMESTAMP WITH TIME ZONE NOT NULL
)`;

/** `preserve_identifier_case = false` reads back as `lowercase`. */
export const expectedOptions = {
  defaults: {
    history: "ok",
    insert: "1",
    settings: { access_mode: "automatic", enable_external_access: "true" },
  },
  legacyParser:
    "error Invalid Input Error: The following options were not recognized: enable_legacy_parser",
  preserve: { preserve_identifier_case: "lowercase" },
  restricted: restrictedCases,
};

export const optionProbe = (): Promise<Record<string, unknown>> =>
  withDirectory(async (directory) => {
    writeFileSync(join(directory, "in.csv"), "x\n1\n");
    const preserve = await withFile(
      ":memory:",
      (connection) => settings(connection, ["preserve_identifier_case"]),
      { preserve_identifier_case: "false" },
    );
    const restricted = await withFile(
      join(directory, "app.duckdb"),
      async (connection) =>
        (
          await outcomes(
            connection,
            restrictedCases.map(([sql, result]): Case => [
              sql.replaceAll("<dir>", directory),
              result,
            ]),
          )
        ).map(([sql, result]): Case => [normalize(sql, directory), normalize(result, directory)]),
      { enable_external_access: "false" },
    );
    const defaults = await withFile(":memory:", async (connection) => ({
      history: await outcome(connection, historyTable),
      insert: await outcome(
        connection,
        `INSERT INTO main."__uncutsql_migrations" VALUES (1, 's', 'duckdb', 1, '{}', '{}', version(), now())`,
      ),
      settings: await settings(connection, ["access_mode", "enable_external_access"]),
    }));
    return {
      defaults,
      legacyParser: await openOutcome(":memory:", { enable_legacy_parser: "false" }),
      preserve,
      restricted,
    };
  });

// ---------------------------------------------------------------------------
// P31 (fact 11): `duckdb_*` columns, derived names and `constraint_index`.

export const introspectionCases: readonly Case[] = [
  [
    "SELECT (SELECT count(*) FROM duckdb_sequences()) || ',' || (SELECT count(*) FROM duckdb_types() WHERE NOT internal) || ',' || (SELECT count(*) FROM duckdb_functions() WHERE NOT internal)",
    "0,0,0",
  ],
  [
    "CREATE TABLE p (a INTEGER, b INTEGER DEFAULT NULL, g INTEGER GENERATED ALWAYS AS (a + 1), CHECK (a > b), CHECK (true))",
    "ok",
  ],
  [
    "SELECT string_agg({'column_index': column_index, 'data_type': data_type, 'is_nullable': is_nullable, 'column_default': column_default, 'is_generated': is_generated, 'generation_expression': generation_expression}::VARCHAR, ' ; ' ORDER BY column_index) FROM duckdb_columns() WHERE table_name = 'p'",
    "{'column_index': 1, 'data_type': INTEGER, 'is_nullable': true, 'column_default': NULL, 'is_generated': false, 'generation_expression': NULL} ; {'column_index': 2, 'data_type': INTEGER, 'is_nullable': true, 'column_default': 'NULL', 'is_generated': false, 'generation_expression': NULL} ; {'column_index': 3, 'data_type': INTEGER, 'is_nullable': true, 'column_default': 'CAST((a + 1) AS INTEGER)', 'is_generated': true, 'generation_expression': 'CAST((a + 1) AS INTEGER)'}",
  ],
  [
    "SELECT string_agg(constraint_name || ':' || constraint_column_names::VARCHAR, ',' ORDER BY constraint_name) FROM duckdb_constraints() WHERE table_name = 'p'",
    "p_a_b_check:[a, b],p_check:[]",
  ],
  ["CREATE TABLE x (id INTEGER PRIMARY KEY)", "ok"],
  ["CREATE TABLE c (x INTEGER REFERENCES x (id))", "ok"],
  ["ALTER TABLE c RENAME TO c2", "ok"],
  [
    "SELECT constraint_name FROM duckdb_constraints() WHERE table_name = 'c2' AND constraint_type = 'FOREIGN KEY'",
    "c2_x_id_fkey",
  ],
  ["CREATE INDEX i ON p (b, (a + 1))", "ok"],
  [
    "SELECT expressions || ' ' || sql FROM duckdb_indexes() WHERE index_name = 'i'",
    "[b, '((a + 1))'] CREATE INDEX i ON p(b, ((a + 1)));",
  ],
];

/** A table whose keys, `NOT NULL`, default and last column are added by `ALTER TABLE`. */
export const alteredTable: readonly string[] = [
  "CREATE TABLE k (a INTEGER, b INTEGER, c INTEGER CHECK (c > 0))",
  "ALTER TABLE k ADD PRIMARY KEY (a)",
  "ALTER TABLE k ADD UNIQUE (b)",
  "ALTER TABLE k ALTER COLUMN b SET NOT NULL",
  "ALTER TABLE k ALTER COLUMN c SET DEFAULT 1",
  "ALTER TABLE k ADD COLUMN d INTEGER",
];

/** The same table declared at once, with table-level keys. */
export const declaredTable: readonly string[] = [
  "CREATE TABLE k (a INTEGER, b INTEGER NOT NULL, c INTEGER DEFAULT 1 CHECK (c > 0), d INTEGER, PRIMARY KEY (a), UNIQUE (b))",
];

/** `duckdb_tables().sql` and the `constraint_index` order of table `k` after `statements`. */
export const constraintHistoryProbe = async (
  connection: DuckDBConnection,
  statements: readonly string[],
): Promise<{ readonly indexes: string; readonly sql: string }> => {
  for (const sql of statements) {
    await connection.run(sql);
  }
  return {
    indexes: await outcome(
      connection,
      "SELECT string_agg(constraint_index || ':' || constraint_type, ',' ORDER BY constraint_index) FROM duckdb_constraints() WHERE table_name = 'k'",
    ),
    sql: await outcome(connection, tableSqlOf("k")),
  };
};

/** Both histories give the same `sql`, with table-level keys. */
const historySql =
  "CREATE TABLE k(a INTEGER, b INTEGER NOT NULL, c INTEGER DEFAULT(1), d INTEGER, CHECK((c > 0)), PRIMARY KEY(a), UNIQUE(b));";

export const expectedAlteredHistory = {
  indexes: "0:CHECK,1:PRIMARY KEY,2:NOT NULL,3:UNIQUE,4:NOT NULL",
  sql: historySql,
};

export const expectedDeclaredHistory = {
  indexes: "0:NOT NULL,1:CHECK,2:PRIMARY KEY,3:UNIQUE,4:NOT NULL",
  sql: historySql,
};

// ---------------------------------------------------------------------------
// P32 (fact 11): the catalog snapshot over 30 tables, 30 indexes and 30 views.

export const catalogLoad: readonly string[] = Array.from({ length: 30 }, (_, index) => [
  `CREATE TABLE t${index} (id INTEGER PRIMARY KEY, a INTEGER, b VARCHAR, CHECK (a > 0))`,
  `CREATE INDEX t${index}_a ON t${index} (a)`,
  `CREATE VIEW v${index} AS SELECT id, a FROM t${index}`,
]).flat();
