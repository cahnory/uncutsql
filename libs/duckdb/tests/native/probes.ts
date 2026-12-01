// Native probes P1–P16 of ADR 0013, Decision 7. Each probe returns an observation
// as plain data, which `tests/native.test.ts` compares with the expected value recorded here, so
// an engine change fails the test. The results are recorded in docs/dialects-poc.md (DIA-14-3,
// DIA-14-5, DIA-14-6, DIA-14-7, DIA-14-8, DIA-14-9 and DIA-14-10).
import type { DuckDBConnection } from "@duckdb/node-api";

import { bindings } from "./engine.ts";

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
