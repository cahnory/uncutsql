// The live external-table checker (ADR 0024 Decision 5, ADR 0065 Decision 10.4, Option A, ADR 0038
// Decisions 2 and 3 adapted to MySQL): pure catalog-row fixtures for the comparison contract,
// candidate resolution, pre-query rejections, attribution and report forms, and a stand-in
// session for the catalog reads. The native facts these fixtures encode are proven in
// libs/mysql/tests/native/externals.ts and native.test.ts (MySQL 8.4): exact ordered full-column
// keys are FK-capable; permuted, leading-subset, nonunique, prefix and functional keys are not
// (errno 6125); views and non-InnoDB tables are not (errno 1824); a partitioned InnoDB table is
// not (errno 1506, CREATE_OPTIONS = "partitioned"); DESC parts and a secondary invisible unique
// key are. Column charsets follow the user decision "Comparer si déclarée": a declared canonical
// pair is compared exactly with the live COLUMNS pair, an absent declared pair is unspecified.
// No native test runs here.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import type { DatabaseExternals, DatabaseSchema, DatabaseTable, SchemaValue } from "@uncutsql/core";
import { dialect } from "@uncutsql/mysql";

import type { MysqlSession } from "../src/connection.ts";
import { connectionCatalogIdentityQuery, foldConnectionName } from "../src/connection.ts";
import {
  checkDownExternals,
  checkExternals,
  checkPendingExternals,
  checkRepeatExternals,
  compareExternalTable,
  downExternals,
  externalMismatches,
  formatExternalsReport,
  formatRepeatExternalsReport,
  mysqlExternalCatalogQueries,
} from "../src/externals.ts";
import type {
  ExternalCatalog,
  ExternalCheckOptions,
  ExternalMismatch,
  ExternalReliance,
} from "../src/externals.ts";
import { parseColumnType } from "../src/inspect.ts";

type Row = Readonly<Record<string, unknown>>;

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const modelOf = (text: string): DatabaseSchema =>
  run(Effect.flatMap(dialect.parse(text), (ast) => dialect.toDatabaseSchema(ast)));

const declared = (text: string): DatabaseTable => {
  const [table] = modelOf(text).externals?.tables ?? [];
  assert.ok(table !== undefined, text);
  return table;
};

/** The check options of a fixture: connection "shop", setting 0, MySQL's parser and statements. */
const options = (over: Partial<ExternalCheckOptions> = {}): ExternalCheckOptions => ({
  connectionDatabase: "shop",
  lowerCaseTableNames: 0,
  parseColumnType,
  queries: mysqlExternalCatalogQueries,
  ...over,
});

// Catalog-row fixtures in the proven INFORMATION_SCHEMA shapes.

const tableRow = (over: Readonly<Record<string, unknown>> = {}): Row => ({
  db: "app",
  engine: "InnoDB",
  name: "p",
  options: "",
  type: "BASE TABLE",
  ...over,
});

const columnRow = (
  name: string,
  type: string,
  nullable: "NO" | "YES" = "NO",
  over: Readonly<Record<string, unknown>> = {},
): Row => ({
  name,
  nullable,
  type,
  ...over,
});

const statRow = (
  name: string,
  position: number,
  col: string | null,
  over: Readonly<Record<string, unknown>> = {},
): Row => ({
  col,
  collation: "A",
  expression: null,
  name,
  nonUnique: 0,
  position,
  subPart: null,
  visible: "YES",
  ...over,
});

const catalog = (over: Partial<ExternalCatalog> = {}): ExternalCatalog => ({
  columns: [],
  statistics: [],
  table: tableRow(),
  ...over,
});

const compare = (
  declaration: string,
  rows: ExternalCatalog,
  checkOptions: ExternalCheckOptions = options(),
): readonly ExternalMismatch[] => compareExternalTable(declared(declaration), rows, checkOptions);

const messages = (
  declaration: string,
  rows: ExternalCatalog,
  checkOptions: ExternalCheckOptions = options(),
): readonly string[] => compare(declaration, rows, checkOptions).map(({ message }) => message);

/** A session that answers each statement with `answer` and records it. */
const fakeSession = (answer: (sql: string) => readonly Row[]) => {
  const statements: string[] = [];
  const session: MysqlSession = {
    query: async (sql) => {
      statements.push(sql);
      if (sql === connectionCatalogIdentityQuery) {
        // No SCHEMATA rows: the catalog spelling is unresolved, which the all-ASCII ownership
        // rule decides without them.
        return [];
      }
      return answer(sql);
    },
  };
  return { session, statements };
};

/**
 * A fake catalog server for the session path, keyed by the exact statements the checker issues:
 * the broad TABLES read answers `candidates`, and each follow-up answers the rows of its resolved
 * identity. Any other statement throws, so a test fails loudly on an unexpected read.
 */
const catalogServer = (input: {
  readonly candidates: readonly Row[];
  readonly columns?: readonly (readonly [string, string, readonly Row[]])[];
  readonly schemata?: readonly Row[];
  readonly statistics?: readonly (readonly [string, string, readonly Row[]])[];
}) => {
  const statements: string[] = [];
  const followUps = new Map<string, readonly Row[]>();
  for (const [db, name, rows] of input.columns ?? []) {
    followUps.set(mysqlExternalCatalogQueries.columns(db, name), rows);
  }
  for (const [db, name, rows] of input.statistics ?? []) {
    followUps.set(mysqlExternalCatalogQueries.statistics(db, name), rows);
  }
  const session: MysqlSession = {
    query: async (sql) => {
      statements.push(sql);
      if (sql === connectionCatalogIdentityQuery) {
        // The catalog identity read of the check: the SCHEMATA spellings with the server-flagged
        // current row. Defaults to no rows (unresolved catalog spelling), which the all-ASCII
        // ownership rule decides without them.
        return input.schemata ?? [];
      }
      if (sql === mysqlExternalCatalogQueries.tables()) {
        return input.candidates;
      }
      const rows = followUps.get(sql);
      if (rows === undefined) {
        throw new Error(`unexpected statement: ${sql}`);
      }
      return rows;
    },
  };
  return { session, statements };
};

/** A COLUMNS row of the resolved table `db.tbl`, as the follow-up read returns it. */
const liveColumn = (
  db: string,
  tbl: string,
  name: string,
  type: string,
  nullable: "NO" | "YES" = "NO",
  over: Readonly<Record<string, unknown>> = {},
): Row => columnRow(name, type, nullable, { db, tbl, ...over });

/** A STATISTICS row of the resolved table `db.tbl`, as the follow-up read returns it. */
const liveStat = (
  db: string,
  tbl: string,
  name: string,
  position: number,
  col: string | null,
  over: Readonly<Record<string, unknown>> = {},
): Row => statRow(name, position, col, { db, tbl, ...over });

/** A relied external table: the declaration's columns and constraint kinds, filtered. */
const reliedTable = (
  declaration: string,
  columns: readonly string[],
  kinds: readonly string[] = [],
): DatabaseTable => {
  const whole = declared(declaration);
  return {
    ...whole,
    columns: whole.columns.filter((column) => columns.includes(column.name)),
    constraints: whole.constraints.filter((item) => kinds.includes(item.kind)),
  };
};

const flip = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect));

/**
 * A hand-built declaration for identities the grammar may not parse (the non-ASCII case pairs):
 * the column shape matches a parsed `a INT NOT NULL` declaration, only the identity is swapped.
 */
const handTable = (schema: string, name: string): DatabaseTable => ({
  columns: [{ constraints: [], dataType: { name: "int" }, key: "a", name: "a" }],
  constraints: [],
  identity: { name, schema },
  name,
  options: {},
});

/** The dedicated fail-closed diagnostic substrings (decision item 11). */
const ALIAS = "unproven non-ASCII alias";
const OWNERSHIP = "unproven connection-database ownership";

test("an exact primary key and composite and secondary unique keys match", () => {
  const rows = catalog({
    columns: [columnRow("a", "int"), columnRow("b", "int"), columnRow("c", "int")],
    statistics: [
      statRow("PRIMARY", 1, "a"),
      statRow("PRIMARY", 2, "b"),
      statRow("u_bc", 1, "b"),
      statRow("u_bc", 2, "c"),
      statRow("u_a", 1, "a"),
    ],
  });
  assert.deepEqual(
    messages(
      "DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, b INT NOT NULL, c INT NOT NULL," +
        " PRIMARY KEY (a, b), UNIQUE (b, c), UNIQUE (a))",
      rows,
    ),
    [],
  );
});

test("a live key satisfies a declaration whatever its name, and the primary key satisfies UNIQUE", () => {
  const rows = catalog({
    columns: [columnRow("a", "int")],
    statistics: [statRow("u_whatever", 1, "a"), statRow("PRIMARY", 1, "a")],
  });
  assert.deepEqual(messages("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, UNIQUE (a))", rows), []);
  // A declared PRIMARY KEY is satisfied only by the live primary key.
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, PRIMARY KEY (a))", {
      ...rows,
      statistics: [statRow("u_whatever", 1, "a")],
    }),
    ["table app.p has no primary key on (a)"],
  );
});

test("cross-database identity resolves against the declared database", () => {
  const rows = catalog({
    columns: [columnRow("a", "int"), columnRow("b", "int")],
    statistics: [statRow("u_ab", 1, "a"), statRow("u_ab", 2, "b")],
  });
  assert.deepEqual(
    messages(
      "DECLARE EXTERNAL TABLE other.p_cross (a INT NOT NULL, b INT NOT NULL, UNIQUE (a, b))",
      rows,
    ),
    [],
  );
});

test("column type mismatches name the live and the declared type", () => {
  const cases: readonly [string, string, string][] = [
    ["v VARCHAR(255)", "text", "table app.t column v is text, declared varchar(255)"],
    ["i INT", "bigint", "table app.t column i is bigint, declared int"],
    ["i INT UNSIGNED", "int", "table app.t column i is int, declared int unsigned"],
    [
      "d DECIMAL(10,2)",
      "decimal(10,0)",
      "table app.t column d is decimal(10,0), declared decimal(10,2)",
    ],
    ["ts DATETIME(3)", "datetime", "table app.t column ts is datetime, declared datetime(3)"],
    [
      "e ENUM('a','b')",
      "enum('a','c')",
      "table app.t column e is enum('a','c'), declared enum('a','b')",
    ],
  ];
  for (const [declaration, live, message] of cases) {
    const column = declaration.split(" ")[0]!;
    assert.deepEqual(
      messages(`DECLARE EXTERNAL TABLE app.t (${declaration})`, {
        ...catalog(),
        columns: [columnRow(column, live)],
      }),
      [message],
      declaration,
    );
  }
  // Equivalent forms the closed type list identifies: BOOLEAN is tinyint(1), and the defaults
  // the model fills in match the live text.
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.t (b BOOLEAN, ts DATETIME, d DECIMAL(10,0))", {
      ...catalog(),
      columns: [
        columnRow("b", "tinyint(1)"),
        columnRow("ts", "datetime"),
        columnRow("d", "decimal(10,0)"),
      ],
    }),
    [],
  );
  // Negative control of the same inherited rule: a plain TINYINT declaration is not the
  // BOOLEAN form, and live tinyint(1) projects to boolean, so the two differ.
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.t (t TINYINT)", {
      ...catalog(),
      columns: [columnRow("t", "tinyint(1)")],
    }),
    ["table app.t column t is tinyint(1), declared tinyint"],
  );
});

test("a declared charset pair is compared exactly, and an absent pair is unspecified", () => {
  const pair = { charset: "utf8mb4", collation: "utf8mb4_bin" };
  const declaration =
    "DECLARE EXTERNAL TABLE app.t (v VARCHAR(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin)";
  // Pair match, including the pair the charset rules complete from CHARACTER SET alone.
  assert.deepEqual(
    messages(declaration, {
      ...catalog(),
      columns: [columnRow("v", "varchar(10)", "NO", pair)],
    }),
    [],
  );
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.t (v VARCHAR(10) CHARACTER SET utf8mb4)", {
      ...catalog(),
      columns: [
        columnRow("v", "varchar(10)", "NO", {
          charset: "utf8mb4",
          collation: "utf8mb4_0900_ai_ci",
        }),
      ],
    }),
    [],
  );
  // Pair mismatch: the false accept is closed — declared utf8mb4/utf8mb4_bin against a live
  // latin1/latin1_swedish_ci column is refused with pair-aware diagnostics.
  assert.deepEqual(
    messages(declaration, {
      ...catalog(),
      columns: [
        columnRow("v", "varchar(10)", "NO", { charset: "latin1", collation: "latin1_swedish_ci" }),
      ],
    }),
    ["table app.t column v is latin1/latin1_swedish_ci, declared utf8mb4/utf8mb4_bin"],
  );
  // A collation-only difference is caught too.
  assert.deepEqual(
    messages(declaration, {
      ...catalog(),
      columns: [
        columnRow("v", "varchar(10)", "NO", {
          charset: "utf8mb4",
          collation: "utf8mb4_0900_ai_ci",
        }),
      ],
    }),
    ["table app.t column v is utf8mb4/utf8mb4_0900_ai_ci, declared utf8mb4/utf8mb4_bin"],
  );
  // A declared pair with no live pair is refused, not silently accepted.
  assert.deepEqual(
    messages(declaration, {
      ...catalog(),
      columns: [columnRow("v", "varchar(10)", "NO", { charset: null, collation: null })],
    }),
    ["table app.t column v has no charset or collation, declared utf8mb4/utf8mb4_bin"],
  );
  // An absent declared pair is unspecified: the live effective pair is neither compared nor
  // inherited, and no live pair is required.
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.t (v VARCHAR(10))", {
      ...catalog(),
      columns: [
        columnRow("v", "varchar(10)", "NO", { charset: "latin1", collation: "latin1_swedish_ci" }),
      ],
    }),
    [],
  );
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.t (v VARCHAR(10))", {
      ...catalog(),
      columns: [columnRow("v", "varchar(10)")],
    }),
    [],
  );
  // A declared pair is never dropped from a diagnostic: the type message renders it.
  assert.deepEqual(
    messages(declaration, {
      ...catalog(),
      columns: [columnRow("v", "text")],
    }),
    [
      "table app.t column v is text, declared varchar(10) character set utf8mb4 collate utf8mb4_bin",
    ],
  );
});

test("a malformed half pair fails closed instead of being dropped", () => {
  const handBuilt = (dataType: SchemaValue): DatabaseTable => ({
    columns: [{ constraints: [], dataType, key: "v", name: "v" }],
    constraints: [],
    identity: { name: "t", schema: "app" },
    name: "t",
    options: {},
  });
  const rows = {
    ...catalog(),
    columns: [
      columnRow("v", "varchar(10)", "NO", { charset: "utf8mb4", collation: "utf8mb4_bin" }),
    ],
  };
  assert.deepEqual(
    compareExternalTable(
      handBuilt({ charset: "utf8mb4", length: 10, name: "varchar" }),
      rows,
      options(),
    ).map(({ message, part }) => [message, part]),
    [
      [
        "table app.t column v declares charset utf8mb4 without a collation",
        { column: "v", kind: "column" },
      ],
    ],
  );
  assert.deepEqual(
    compareExternalTable(
      handBuilt({ collation: "utf8mb4_bin", length: 10, name: "varchar" }),
      rows,
      options(),
    ).map(({ message }) => message),
    ["table app.t column v declares collation utf8mb4_bin without a charset"],
  );
});

test("a declared NOT NULL requires the live column, and a live NOT NULL is not required to be absent", () => {
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.t (a INT NOT NULL)", {
      ...catalog(),
      columns: [columnRow("a", "int", "YES")],
    }),
    ["table app.t column a is nullable, declared NOT NULL"],
  );
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.t (a INT)", {
      ...catalog(),
      columns: [columnRow("a", "int", "NO")],
    }),
    [],
  );
});

test("wrong order, arity and leading subsets never satisfy a key declaration", () => {
  const both = [columnRow("a", "int"), columnRow("b", "int")];
  // Permuted: the non-lexical live key (b, a) satisfies only the (b, a) declaration.
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, b INT NOT NULL, UNIQUE (a, b))", {
      ...catalog(),
      columns: both,
      statistics: [statRow("u_ba", 1, "b"), statRow("u_ba", 2, "a")],
    }),
    ["table app.p has no unique key on (a, b)"],
  );
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, b INT NOT NULL, UNIQUE (b, a))", {
      ...catalog(),
      columns: both,
      statistics: [statRow("u_ba", 1, "b"), statRow("u_ba", 2, "a")],
    }),
    [],
  );
  // Leading subset, in both directions.
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, b INT NOT NULL, UNIQUE (a))", {
      ...catalog(),
      columns: both,
      statistics: [statRow("u_ab", 1, "a"), statRow("u_ab", 2, "b")],
    }),
    ["table app.p has no unique key on (a)"],
  );
  assert.deepEqual(
    messages(
      "DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, b INT NOT NULL, c INT NOT NULL, UNIQUE (a, b, c))",
      {
        ...catalog(),
        columns: [...both, columnRow("c", "int")],
        statistics: [statRow("u_ab", 1, "a"), statRow("u_ab", 2, "b")],
      },
    ),
    ["table app.p has no unique key on (a, b, c)"],
  );
  // A permuted live primary key does not satisfy the declared primary key.
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, b INT NOT NULL, PRIMARY KEY (a, b))", {
      ...catalog(),
      columns: both,
      statistics: [statRow("PRIMARY", 1, "b"), statRow("PRIMARY", 2, "a")],
    }),
    ["table app.p has no primary key on (a, b)"],
  );
});

test("statistics rows compare in SEQ_IN_INDEX order whatever their arrival order", () => {
  const columns = [columnRow("a", "int"), columnRow("b", "int"), columnRow("c", "int")];
  const declaration =
    "DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, b INT NOT NULL, c INT NOT NULL," +
    " PRIMARY KEY (a, b), UNIQUE (b, a))";
  const primaryA = statRow("PRIMARY", 1, "a");
  const primaryB = statRow("PRIMARY", 2, "b");
  const uniqueB = statRow("u_ba", 1, "b");
  const uniqueA = statRow("u_ba", 2, "a");
  // Interleaved across indexes, and each index's parts arriving out of position order: the
  // comparison sorts parts by SEQ_IN_INDEX within each index, so any arrival order gives the
  // same result.
  for (const statistics of [
    [primaryA, primaryB, uniqueB, uniqueA],
    [uniqueA, primaryB, uniqueB, primaryA],
    [primaryB, uniqueA, primaryA, uniqueB],
  ]) {
    assert.deepEqual(
      messages(declaration, { ...catalog(), columns, statistics }),
      [],
      JSON.stringify(statistics),
    );
  }
  // Order-sensitivity survives the sort: shuffled arrival of the permuted key still refuses.
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, b INT NOT NULL, UNIQUE (a, b))", {
      ...catalog(),
      columns,
      statistics: [uniqueA, uniqueB],
    }),
    ["table app.p has no unique key on (a, b)"],
  );
});

test("nonunique, prefix, functional and mixed keys never satisfy a declaration", () => {
  const declaration =
    "DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, b INT NOT NULL, UNIQUE (a, b))";
  const columns = [columnRow("a", "int"), columnRow("b", "int")];
  const refusal = ["table app.p has no unique key on (a, b)"];
  assert.deepEqual(
    messages(declaration, {
      ...catalog(),
      columns,
      statistics: [
        statRow("k_ab", 1, "a", { nonUnique: 1 }),
        statRow("k_ab", 2, "b", { nonUnique: 1 }),
      ],
    }),
    refusal,
    "nonunique",
  );
  assert.deepEqual(
    messages(declaration, {
      ...catalog(),
      columns,
      statistics: [statRow("u_ab", 1, "a", { subPart: 5 }), statRow("u_ab", 2, "b")],
    }),
    refusal,
    "prefix",
  );
  assert.deepEqual(
    messages(declaration, {
      ...catalog(),
      columns,
      statistics: [
        statRow("u_func", 1, null, { expression: "(`a` + 1)" }),
        statRow("u_func", 2, null, { expression: "(`b` + 1)" }),
      ],
    }),
    refusal,
    "functional",
  );
  assert.deepEqual(
    messages(declaration, {
      ...catalog(),
      columns,
      statistics: [
        statRow("u_mixed", 1, "a"),
        statRow("u_mixed", 2, null, { expression: "(`b` + 1)" }),
      ],
    }),
    refusal,
    "mixed",
  );
});

test("DESC parts and a secondary invisible unique key still satisfy a declaration", () => {
  const columns = [columnRow("a", "int"), columnRow("b", "int"), columnRow("id", "int")];
  assert.deepEqual(
    messages(
      "DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, b INT NOT NULL, UNIQUE (a), UNIQUE (a, b))",
      {
        ...catalog(),
        columns,
        statistics: [
          statRow("u_a", 1, "a", { collation: "D" }),
          statRow("u_ab", 1, "a", { collation: "D" }),
          statRow("u_ab", 2, "b", { collation: "D" }),
        ],
      },
    ),
    [],
    "DESC",
  );
  assert.deepEqual(
    messages(
      "DECLARE EXTERNAL TABLE app.p (id INT NOT NULL, a INT NOT NULL, PRIMARY KEY (id), UNIQUE (a))",
      {
        ...catalog(),
        columns,
        statistics: [statRow("PRIMARY", 1, "id"), statRow("u_a", 1, "a", { visible: "NO" })],
      },
    ),
    [],
    "secondary invisible unique key with an explicit primary key",
  );
});

test("MyISAM, view and partitioned tables are refused as whole objects", () => {
  const declaration = "DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, UNIQUE (a))";
  const columns = [columnRow("a", "int")];
  const statistics = [statRow("u_a", 1, "a")];
  const cases: readonly [ExternalCatalog, string][] = [
    [
      catalog({ columns, statistics, table: tableRow({ engine: "MyISAM" }) }),
      "table app.p is a MyISAM table, not InnoDB",
    ],
    [
      catalog({
        columns,
        statistics,
        table: tableRow({ engine: null, options: null, type: "VIEW" }),
      }),
      "table app.p is a view, not a base table",
    ],
    [
      catalog({ columns, statistics, table: tableRow({ options: "partitioned" }) }),
      "table app.p is a partitioned table",
    ],
  ];
  for (const [rows, message] of cases) {
    const found = compare(declaration, rows);
    assert.deepEqual(
      found.map(({ message: text, part }) => [text, part]),
      [[message, { kind: "object" }]],
      message,
    );
  }
});

test("missing catalog rows report the missing object, column or key", () => {
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL)", catalog({ table: undefined })),
    ["table app.p is missing"],
  );
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, b INT NOT NULL)", {
      ...catalog(),
      columns: [columnRow("a", "int")],
    }),
    ["table app.p column b is missing"],
  );
  const found = compare("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, PRIMARY KEY (a))", {
    ...catalog(),
    columns: [columnRow("a", "int")],
  });
  assert.deepEqual(
    found.map(({ message, part }) => [message, part]),
    [["table app.p has no primary key on (a)", { columns: ["a"], kind: "key", primary: true }]],
  );
});

test("extra live columns and keys are ignored, and column names compare folded", () => {
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, UNIQUE (a))", {
      ...catalog(),
      columns: [columnRow("a", "int"), columnRow("extra", "text", "YES")],
      statistics: [statRow("u_a", 1, "a"), statRow("u_extra", 1, "extra")],
    }),
    [],
  );
  // The model key is the folded name; MySQL compares column names case-insensitively.
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.p (A INT NOT NULL, UNIQUE (A))", {
      ...catalog(),
      columns: [columnRow("a", "int")],
      statistics: [statRow("u_a", 1, "a")],
    }),
    [],
  );
  assert.deepEqual(
    messages("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, UNIQUE (a))", {
      ...catalog(),
      columns: [columnRow("A", "int")],
      statistics: [statRow("u_a", 1, "A")],
    }),
    [],
  );
});

test("key mismatches carry their part for the preflight attribution", () => {
  const found = compare(
    "DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, b INT NOT NULL, PRIMARY KEY (a), UNIQUE (b))",
    { ...catalog(), columns: [columnRow("a", "int"), columnRow("b", "int")] },
  );
  assert.deepEqual(
    found.map(({ external, message, part }) => [external.label, message, part]),
    [
      [
        "table app.p",
        "table app.p has no primary key on (a)",
        { columns: ["a"], kind: "key", primary: true },
      ],
      [
        "table app.p",
        "table app.p has no unique key on (b)",
        { columns: ["b"], kind: "key", primary: false },
      ],
    ],
  );
  assert.deepEqual(
    compare("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL)", {
      ...catalog(),
      columns: [columnRow("a", "bigint", "YES")],
    }).map(({ message, part }) => [message, part]),
    [
      ["table app.p column a is bigint, declared int", { column: "a", kind: "column" }],
      ["table app.p column a is nullable, declared NOT NULL", { column: "a", kind: "column" }],
    ],
  );
});

// ---------------------------------------------------------------------------
// Connection identity, candidate resolution and pre-query rejections.

test("an external owned by the connection database is rejected before any TABLES query, per setting", async () => {
  const cases: readonly [number, string, string, boolean][] = [
    [0, "app", "app", true], // exact at setting 0
    [0, "App", "app", false], // case differs at setting 0: a different database
    [1, "App", "app", true], // folded at setting 1
    [2, "App", "app", true], // folded at setting 2
    [2, "other", "app", false],
  ];
  for (const [setting, declaredDb, connectionDb, rejected] of cases) {
    const model = modelOf(`DECLARE EXTERNAL TABLE ${declaredDb}.p (a INT NOT NULL)`);
    const { session, statements } = catalogServer({
      candidates: [tableRow({ db: declaredDb, name: "p" })],
      columns: [[declaredDb, "p", [liveColumn(declaredDb, "p", "a", "int")]]],
      statistics: [[declaredDb, "p", []]],
    });
    const found = await Effect.runPromise(
      externalMismatches(
        session,
        model.externals,
        options({ connectionDatabase: connectionDb, lowerCaseTableNames: setting }),
      ),
    );
    if (rejected) {
      assert.deepEqual(
        found.map(({ message, part }) => [message, part]),
        [
          [
            `table ${declaredDb}.p is in the connection database ${connectionDb}, which is always managed`,
            { kind: "object" },
          ],
        ],
        `setting ${setting}, declared ${declaredDb}, connection ${connectionDb}`,
      );
      assert.deepEqual(
        statements,
        [],
        "ownership through the connection spelling alone is a static rejection: zero catalog statements",
      );
    } else {
      assert.deepEqual(found, [], `setting ${setting}, declared ${declaredDb}`);
      assert.equal(statements.length, 4);
    }
  }
});

test("the resolved candidate's actual spelling drives the column and key reads", async () => {
  // Setting 1: the declaration spells App.P, the catalog stores app.p.
  const model = modelOf("DECLARE EXTERNAL TABLE App.P (a INT NOT NULL, UNIQUE (a))");
  const { session, statements } = catalogServer({
    candidates: [tableRow({ db: "app", name: "p" })],
    columns: [["app", "p", [liveColumn("app", "p", "a", "int")]]],
    statistics: [["app", "p", [liveStat("app", "p", "u_a", 1, "a")]]],
  });
  const found = await Effect.runPromise(
    externalMismatches(session, model.externals, options({ lowerCaseTableNames: 1 })),
  );
  assert.deepEqual(found, []);
  assert.equal(statements.length, 4);
  // The catalog identity read comes first, then the broad candidate read with no case predicate
  // and no declared literal; the column and key reads use the resolved actual spelling.
  assert.equal(statements[0], connectionCatalogIdentityQuery);
  assert.equal(statements[1], mysqlExternalCatalogQueries.tables());
  assert.ok(!statements[1]!.includes("App") && !statements[1]!.includes("LOWER"));
  assert.equal(statements[2], mysqlExternalCatalogQueries.columns("app", "p"));
  assert.equal(statements[3], mysqlExternalCatalogQueries.statistics("app", "p"));
});

test("zero, one and ambiguous candidates resolve or fail closed", async () => {
  const model = modelOf("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL)");
  // Zero candidates: missing, and no column or key read follows.
  const zero = catalogServer({ candidates: [] });
  assert.deepEqual(
    (await Effect.runPromise(externalMismatches(zero.session, model.externals, options()))).map(
      ({ message }) => message,
    ),
    ["table app.p is missing"],
  );
  assert.deepEqual(zero.statements, [
    connectionCatalogIdentityQuery,
    mysqlExternalCatalogQueries.tables(),
  ]);
  // One candidate: resolved, four reads.
  const one = catalogServer({
    candidates: [tableRow()],
    columns: [["app", "p", [liveColumn("app", "p", "a", "int")]]],
    statistics: [["app", "p", []]],
  });
  assert.deepEqual(
    await Effect.runPromise(externalMismatches(one.session, model.externals, options())),
    [],
  );
  assert.equal(one.statements.length, 4);
  // Two folded-equal candidates at setting 1: ambiguous, fail closed without further reads.
  const ambiguous = catalogServer({
    candidates: [tableRow({ name: "p" }), tableRow({ name: "P" })],
  });
  assert.deepEqual(
    (
      await Effect.runPromise(
        externalMismatches(ambiguous.session, model.externals, options({ lowerCaseTableNames: 1 })),
      )
    ).map(({ message, part }) => [message, part]),
    [
      [
        "table app.p has ambiguous catalog candidates under the per-part external identity relation",
        { kind: "object" },
      ],
    ],
  );
  assert.deepEqual(ambiguous.statements, [
    connectionCatalogIdentityQuery,
    mysqlExternalCatalogQueries.tables(),
  ]);
  // At setting 0 the same candidates are not ambiguous: only the exact spelling matches.
  const exact = catalogServer({
    candidates: [tableRow({ name: "p" }), tableRow({ name: "P" })],
    columns: [["app", "p", [liveColumn("app", "p", "a", "int")]]],
    statistics: [["app", "p", []]],
  });
  assert.deepEqual(
    await Effect.runPromise(
      externalMismatches(exact.session, model.externals, options({ lowerCaseTableNames: 0 })),
    ),
    [],
  );
  assert.equal(exact.statements.length, 4);
  // At setting 0 a case-variant candidate alone does not satisfy an exactly-spelled declaration.
  const variant = catalogServer({ candidates: [tableRow({ name: "P" })] });
  assert.deepEqual(
    (
      await Effect.runPromise(
        externalMismatches(variant.session, model.externals, options({ lowerCaseTableNames: 0 })),
      )
    ).map(({ message }) => message),
    ["table app.p is missing"],
  );
  assert.deepEqual(variant.statements, [
    connectionCatalogIdentityQuery,
    mysqlExternalCatalogQueries.tables(),
  ]);
});

test("the active profile's parser reads COLUMN_TYPE", async () => {
  const model = modelOf("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL)");
  const server = () =>
    catalogServer({
      candidates: [tableRow()],
      columns: [["app", "p", [liveColumn("app", "p", "a", "int(11)")]]],
      statistics: [["app", "p", []]],
    });
  // A width-dropping custom parser (display widths removed) reads what the default MySQL parser
  // does not know, int(11) included.
  const widthDropping = (columnType: string) =>
    parseColumnType(columnType.replace(/^(tinyint|smallint|mediumint|int|bigint)\(\d+\)/, "$1"));
  const custom = server();
  assert.deepEqual(
    await Effect.runPromise(
      externalMismatches(
        custom.session,
        model.externals,
        options({ parseColumnType: widthDropping }),
      ),
    ),
    [],
  );
  const standard = server();
  assert.deepEqual(
    (await Effect.runPromise(externalMismatches(standard.session, model.externals, options()))).map(
      ({ message }) => message,
    ),
    ["table app.p column a is int(11), declared int"],
  );
});

test("unsupported external kinds are rejected before any TABLES query", async () => {
  const externals: DatabaseExternals = {
    enums: [{ identity: { name: "e", schema: "app" }, name: "e", values: ["a"] }],
    extensions: [{ name: "ext" }],
    functions: [
      { definition: {}, identity: { name: "f", schema: "app" }, name: "f", signature: [] },
    ],
    tables: [declared("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL)")],
  };
  const { session, statements } = fakeSession(() => [tableRow()]);
  const found = await Effect.runPromise(externalMismatches(session, externals, options()));
  assert.deepEqual(
    found.map(({ message, part }) => [message, part]),
    [
      [
        "function app.f has an unsupported external kind; only external tables are checked",
        { kind: "object" },
      ],
      [
        "type app.e has an unsupported external kind; only external tables are checked",
        { kind: "object" },
      ],
      [
        "extension ext has an unsupported external kind; only external tables are checked",
        { kind: "object" },
      ],
    ],
  );
  assert.deepEqual(
    statements,
    [],
    "unsupported kinds are static rejections: zero catalog statements, not even for the table",
  );
});

test("folded duplicate identities are rejected before any TABLES query, per setting", async () => {
  const externals: DatabaseExternals = {
    tables: [
      declared("DECLARE EXTERNAL TABLE App.P (a INT NOT NULL)"),
      declared("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL)"),
    ],
  };
  // At setting 1 the two spellings fold together: the later one in key order is rejected.
  const folded = fakeSession(() => [tableRow()]);
  assert.deepEqual(
    (
      await Effect.runPromise(
        externalMismatches(
          folded.session,
          externals,
          options({ connectionDatabase: "shop", lowerCaseTableNames: 1 }),
        ),
      )
    ).map(({ message }) => message),
    ["table app.p duplicates the folded identity of table App.P"],
  );
  assert.deepEqual(
    folded.statements,
    [],
    "folded duplicates are static rejections: zero catalog statements",
  );
  // At setting 0 the spellings are distinct identities: both resolve from the one broad read and
  // match, each with its own follow-ups.
  const exact = catalogServer({
    candidates: [tableRow({ db: "App", name: "P" }), tableRow({ db: "app", name: "p" })],
    columns: [
      ["App", "P", [liveColumn("App", "P", "a", "int")]],
      ["app", "p", [liveColumn("app", "p", "a", "int")]],
    ],
    statistics: [
      ["App", "P", []],
      ["app", "p", []],
    ],
  });
  assert.deepEqual(
    await Effect.runPromise(
      externalMismatches(exact.session, externals, options({ lowerCaseTableNames: 0 })),
    ),
    [],
  );
  // The catalog identity read, one broad read, then both tables' column and key reads in key
  // order.
  assert.equal(exact.statements.length, 6);
  assert.equal(exact.statements[0], connectionCatalogIdentityQuery);
  assert.equal(exact.statements[1], mysqlExternalCatalogQueries.tables());
});

// ---------------------------------------------------------------------------
// Session reads, ordering and the report forms.

test("externalMismatches reads the candidates once, then each declared table in key order", async () => {
  const model = modelOf(`
    DECLARE EXTERNAL TABLE app.b (x INT);
    DECLARE EXTERNAL TABLE other.c (z INT);
    DECLARE EXTERNAL TABLE app.a (y INT);
  `);
  const { session, statements } = catalogServer({
    candidates: [tableRow({ db: "app", name: "a" }), tableRow({ db: "other", name: "c" })],
    columns: [
      ["app", "a", [liveColumn("app", "a", "y", "bigint")]],
      ["other", "c", [liveColumn("other", "c", "z", "int")]],
    ],
    statistics: [
      ["app", "a", []],
      ["other", "c", []],
    ],
  });
  const found = await Effect.runPromise(externalMismatches(session, model.externals, options()));
  assert.deepEqual(
    found.map(({ message }) => message),
    ["table app.a column y is bigint, declared int", "table app.b is missing"],
  );
  // The catalog identity read, one broad candidate read, then the resolved tables' follow-ups in
  // key order: app.a, app.b (missing: no follow-up), other.c.
  assert.deepEqual(statements, [
    connectionCatalogIdentityQuery,
    mysqlExternalCatalogQueries.tables(),
    mysqlExternalCatalogQueries.columns("app", "a"),
    mysqlExternalCatalogQueries.statistics("app", "a"),
    mysqlExternalCatalogQueries.columns("other", "c"),
    mysqlExternalCatalogQueries.statistics("other", "c"),
  ]);
  // The statistics read detects prefix and functional parts and never reads the index-part
  // COLLATION or IS_VISIBLE, which Option A ignores; the columns read supplies the charset pair
  // for the declared-pair comparison.
  const statistics = statements.find((sql) => sql.includes("INFORMATION_SCHEMA.STATISTICS"))!;
  assert.ok(statistics.includes("SUB_PART") && statistics.includes("EXPRESSION"));
  assert.ok(!statistics.includes("COLLATION") && !statistics.includes("IS_VISIBLE"));
  const columns = statements.find((sql) => sql.includes("INFORMATION_SCHEMA.COLUMNS"))!;
  assert.ok(columns.includes("CHARACTER_SET_NAME") && columns.includes("COLLATION_NAME"));
  // Every read is a SELECT: an external failure writes no history or progress row.
  assert.ok(statements.every((sql) => sql.trimStart().startsWith("SELECT")));
});

test("checkExternals fails with the established error shape, and passes when compatible", async () => {
  const model = modelOf(`
    DECLARE EXTERNAL TABLE app.b (y INT);
    DECLARE EXTERNAL TABLE app.a (x INT);
  `);
  const { session } = catalogServer({
    candidates: [tableRow({ db: "app", name: "b" })],
    columns: [["app", "b", [liveColumn("app", "b", "y", "bigint")]]],
    statistics: [["app", "b", []]],
  });
  const error = await flip(checkExternals(session, model, options()));
  assert.equal(
    error.message,
    "External objects do not match their declarations: " +
      "table app.a is missing; table app.b column y is bigint, declared int",
  );
  const compatible = modelOf("DECLARE EXTERNAL TABLE app.a (x INT)");
  const ok = catalogServer({
    candidates: [tableRow({ db: "app", name: "a" })],
    columns: [["app", "a", [liveColumn("app", "a", "x", "int")]]],
    statistics: [["app", "a", []]],
  });
  assert.equal(
    await Effect.runPromise(checkExternals(ok.session, compatible, options())),
    undefined,
  );
});

test("an unqualified or oddly spelled identity stays total and escapes literals", async () => {
  const handBuilt = (identity: DatabaseTable["identity"]): DatabaseTable => ({
    columns: [{ constraints: [], dataType: { name: "int" }, key: "a", name: "a" }],
    constraints: [],
    identity,
    name: identity.name,
    options: {},
  });
  assert.deepEqual(
    compareExternalTable(handBuilt({ name: "t" }), catalog(), options()).map(
      ({ message }) => message,
    ),
    ["table t is not qualified by a database"],
  );
  // The session path rejects the unqualified identity statically, before any catalog read.
  const unqualified = fakeSession(() => [tableRow()]);
  assert.deepEqual(
    (
      await Effect.runPromise(
        externalMismatches(unqualified.session, { tables: [handBuilt({ name: "t" })] }, options()),
      )
    ).map(({ message }) => message),
    ["table t is not qualified by a database"],
  );
  assert.deepEqual(
    unqualified.statements,
    [],
    "an unqualified identity is a static rejection: zero statements",
  );
  // A qualified but oddly spelled identity stays total: the broad candidate read carries no
  // literal at all, and a resolved odd spelling escapes its literals in the follow-ups.
  const odd = catalogServer({
    candidates: [tableRow({ db: "we'rd", name: "ta`ble" })],
    columns: [["we'rd", "ta`ble", []]],
    statistics: [["we'rd", "ta`ble", []]],
  });
  const found = await Effect.runPromise(
    externalMismatches(
      odd.session,
      { tables: [handBuilt({ name: "ta`ble", schema: "we'rd" })] },
      options(),
    ),
  );
  // The hand-built column has no live row: the follow-ups answered none.
  assert.deepEqual(
    found.map(({ message }) => message),
    ["table we'rd.ta`ble column a is missing"],
  );
  assert.equal(odd.statements.length, 4);
  assert.equal(odd.statements[0], connectionCatalogIdentityQuery);
  assert.equal(odd.statements[1], mysqlExternalCatalogQueries.tables());
  assert.ok(!odd.statements[1]!.includes("we"));
  assert.ok(odd.statements[2]!.includes("TABLE_SCHEMA = 'we''rd' AND TABLE_NAME = 'ta`ble'"));
  assert.ok(odd.statements[3]!.includes("TABLE_SCHEMA = 'we''rd' AND TABLE_NAME = 'ta`ble'"));
});

// ---------------------------------------------------------------------------
// Attribution and the report forms.

/** The checked externals and mismatches shared by the report tests. */
const reportFixture = async () => {
  const checked = modelOf(`
    DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, b INT NOT NULL, PRIMARY KEY (a, b), UNIQUE (a, b));
    DECLARE EXTERNAL TABLE app.q (c INT NOT NULL);
  `).externals!;
  const { session } = catalogServer({
    candidates: [tableRow({ db: "app", name: "p" })],
    columns: [["app", "p", [liveColumn("app", "p", "a", "int")]]],
    // A permuted live primary key: it satisfies neither the declared PRIMARY KEY (a, b) nor the
    // declared UNIQUE (a, b), both ordered comparisons.
    statistics: [
      [
        "app",
        "p",
        [liveStat("app", "p", "PRIMARY", 1, "b"), liveStat("app", "p", "PRIMARY", 2, "a")],
      ],
    ],
  });
  const mismatches = await Effect.runPromise(externalMismatches(session, checked, options()));
  return { checked, mismatches };
};

const declarationP =
  "DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, b INT NOT NULL, PRIMARY KEY (a, b), UNIQUE (a, b))";

test("the fresh report attributes by folded identity, folded columns and ordered keys", async () => {
  const { checked, mismatches } = await reportFixture();
  assert.deepEqual(
    mismatches.map(({ message }) => message),
    [
      "table app.p column b is missing",
      "table app.p has no primary key on (a, b)",
      "table app.p has no unique key on (a, b)",
      "table app.q is missing",
    ],
  );
  // Migration 2 relies on column b and on a UNIQUE (b, a): the ordered key comparison never
  // matches the (a, b) mismatch, never a sorted set.
  const reliedUniqueBA: DatabaseTable = {
    ...declared(declarationP),
    columns: declared(declarationP).columns.filter((column) => column.name === "b"),
    constraints: [{ kind: "Unique", properties: { columns: ["b", "a"] } }],
  };
  const migrations: readonly ExternalReliance[] = [
    { externals: { tables: [reliedTable(declarationP, ["a"], ["PrimaryKey"])] }, id: 1 },
    { externals: { tables: [reliedUniqueBA] }, id: 2 },
    { id: 3 }, // no externals: relies on everything
    { externals: {}, id: 4 }, // empty: relies on nothing
  ];
  assert.deepEqual(
    formatExternalsReport("up", checked, mismatches, migrations, options()).split("\n"),
    [
      "External objects are not compatible with the migrations to apply; nothing was applied:",
      "  table app.p column b is missing: needed by migrations 2, 3",
      "  table app.p has no primary key on (a, b): needed by migrations 1, 3",
      "  table app.p has no unique key on (a, b): needed by migration 3",
      "  table app.q is missing: needed by migration 3",
      "Migrations relying on each external (change one before the first or after the last):",
      "  table app.p: 1–3",
      "  table app.q: 3",
    ],
  );
});

test("the fresh report lists no migration and no window with nothing pending", async () => {
  const { checked, mismatches } = await reportFixture();
  const report = formatExternalsReport("up", checked, mismatches, [], options());
  assert.ok(
    report.startsWith(
      "External objects are not compatible with the migrations to apply; nothing was applied:",
    ),
  );
  assert.ok(!report.includes("Migrations relying on each external"));
  for (const line of report.split("\n").slice(1)) {
    assert.match(line, /: declared in the lock; no migration to apply relies on it$/);
  }
});

test("the fresh down report names the rollback and the down script", async () => {
  const { checked, mismatches } = await reportFixture();
  const relied = { tables: [reliedTable(declarationP, ["a", "b"], ["PrimaryKey", "Unique"])] };
  const report = formatExternalsReport(
    "down",
    checked,
    mismatches,
    [{ externals: relied, id: 7 }],
    options(),
  );
  assert.deepEqual(report.split("\n"), [
    "External objects are not compatible with the rollback of migration 7; nothing was rolled back:",
    "  table app.p column b is missing: needed by the down script of migration 7",
    "  table app.p has no primary key on (a, b): needed by the down script of migration 7",
    "  table app.p has no unique key on (a, b): needed by the down script of migration 7",
    "  table app.q is missing: declared in the lock; no migration to apply relies on it",
    "Migrations relying on each external (change one before the first or after the last):",
    "  table app.p: 7",
  ]);
});

test("attribution folds the table identity and the column names", async () => {
  // Setting 1: the checked declaration spells App.P with column A; a migration relying on
  // app.p with column a still attributes, by folded identity and by column key.
  const checked = modelOf("DECLARE EXTERNAL TABLE App.P (A INT NOT NULL)").externals!;
  // The mismatches carry keys built under the same options as the report that reads them.
  const mismatchesAt = (checkOptions: ExternalCheckOptions) => {
    const { session } = catalogServer({
      candidates: [tableRow({ db: "App", name: "P" })],
      columns: [["App", "P", []]],
      statistics: [["App", "P", []]],
    });
    return Effect.runPromise(externalMismatches(session, checked, checkOptions));
  };
  const folded = options({ lowerCaseTableNames: 1 });
  const mismatches = await mismatchesAt(folded);
  assert.deepEqual(
    mismatches.map(({ message, part }) => [message, part]),
    [["table App.P column A is missing", { column: "A", kind: "column" }]],
  );
  const relied = modelOf("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL)").externals!;
  const foldedReport = formatExternalsReport(
    "up",
    checked,
    mismatches,
    [{ externals: relied, id: 5 }],
    folded,
  );
  assert.match(foldedReport, /table App\.P column A is missing: needed by migration 5/);
  // At setting 0 the identities are exact and differ: the same migration does not rely on it.
  const exact = options({ lowerCaseTableNames: 0 });
  const exactReport = formatExternalsReport(
    "up",
    checked,
    await mismatchesAt(exact),
    [{ externals: relied, id: 5 }],
    exact,
  );
  assert.match(
    exactReport,
    /table App\.P column A is missing: declared in the lock; no migration to apply relies on it/,
  );
  // The column fold is ASCII and independent of the setting: a migration relying on column b
  // does not attribute even at setting 1.
  const otherColumn = modelOf("DECLARE EXTERNAL TABLE app.p (b INT NOT NULL)").externals!;
  const other = formatExternalsReport(
    "up",
    checked,
    mismatches,
    [{ externals: otherColumn, id: 6 }],
    folded,
  );
  assert.match(
    other,
    /table App\.P column A is missing: declared in the lock; no migration to apply relies on it/,
  );
});

test("repeat reports use single-migration attribution and truthful non-fresh wording", async () => {
  const { checked, mismatches } = await reportFixture();
  // The migration relies on column a and the primary key only.
  const relied = { tables: [reliedTable(declarationP, ["a"], ["PrimaryKey"])] };
  const up = formatRepeatExternalsReport("up", mismatches, { externals: relied, id: 7 }, options());
  assert.ok(
    up.startsWith(
      "External objects are not compatible with migration 7; no further statement was run:",
    ),
  );
  assert.ok(!up.includes("nothing was applied"), "a repeat never claims nothing was applied");
  assert.deepEqual(up.split("\n").slice(1), [
    "  table app.p column b is missing: not relied on by migration 7",
    "  table app.p has no primary key on (a, b): needed by migration 7",
    "  table app.p has no unique key on (a, b): not relied on by migration 7",
    "  table app.q is missing: not relied on by migration 7",
  ]);
  const down = formatRepeatExternalsReport(
    "down",
    mismatches,
    { externals: relied, id: 7 },
    options(),
  );
  assert.ok(
    down.startsWith(
      "External objects are not compatible with the rollback of migration 7; no further statement was run:",
    ),
  );
  assert.match(down, /needed by the down script of migration 7/);
  assert.ok(!down.includes("nothing was rolled back"));
  // The no-op recheck has no migration: nothing pending relies on anything.
  const noop = formatRepeatExternalsReport("up", mismatches, undefined, options());
  assert.ok(
    noop.startsWith(
      "External objects are not compatible with the desired model; no further statement was run:",
    ),
  );
  for (const line of noop.split("\n").slice(1)) {
    assert.match(line, /: declared in the lock; no migration to apply relies on it$/);
  }
  // The fresh preflight keeps the ADR 0038 headers, unlike the repeat forms.
  const fresh = formatExternalsReport(
    "up",
    checked,
    mismatches,
    [{ externals: relied, id: 7 }],
    options(),
  );
  assert.ok(
    fresh.startsWith(
      "External objects are not compatible with the migrations to apply; nothing was applied:",
    ),
  );
  assert.ok(!fresh.includes("no further statement was run"));
});

test("the check helpers read only SELECTs and fail with their report form", async () => {
  const model = modelOf("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, UNIQUE (a))");
  const pending = [migrationSource({ down: "SELECT 1", id: 7, up: "CREATE TABLE c (x INT)" })];
  const mismatching = () =>
    catalogServer({
      candidates: [tableRow({ db: "app", name: "p" })],
      columns: [["app", "p", [liveColumn("app", "p", "a", "bigint")]]],
      statistics: [["app", "p", []]],
    });
  // The fresh pending preflight: attributed to the pending migration, SELECTs only.
  const preflight = mismatching();
  const preflightError = await flip(
    checkPendingExternals(preflight.session, model, pending, options()),
  );
  assert.ok(
    preflightError.message.startsWith(
      "External objects are not compatible with the migrations to apply; nothing was applied:",
    ),
  );
  assert.match(preflightError.message, /needed by migration 7/);
  assert.ok(preflight.statements.length > 0);
  assert.ok(
    preflight.statements.every((sql) => sql.trimStart().startsWith("SELECT")),
    "an external failure writes no history or progress row",
  );
  // A compatible catalog passes and still reads only SELECTs.
  const compatible = catalogServer({
    candidates: [tableRow({ db: "app", name: "p" })],
    columns: [["app", "p", [liveColumn("app", "p", "a", "int")]]],
    statistics: [["app", "p", [liveStat("app", "p", "u_a", 1, "a")]]],
  });
  assert.equal(
    await Effect.runPromise(checkPendingExternals(compatible.session, model, pending, options())),
    undefined,
  );
  // The repeat check: single-migration attribution, truthful wording, SELECTs only.
  const repeat = mismatching();
  const repeatError = await flip(
    checkRepeatExternals(
      repeat.session,
      "up",
      model.externals,
      { externals: pending[0]!.externals, id: 7 },
      options(),
    ),
  );
  assert.ok(
    repeatError.message.startsWith(
      "External objects are not compatible with migration 7; no further statement was run:",
    ),
  );
  assert.ok(repeat.statements.every((sql) => sql.trimStart().startsWith("SELECT")));
  // The no-op recheck: no migration, the desired-model wording.
  const noop = mismatching();
  const noopError = await flip(
    checkRepeatExternals(noop.session, "up", model.externals, undefined, options()),
  );
  assert.ok(
    noopError.message.startsWith(
      "External objects are not compatible with the desired model; no further statement was run:",
    ),
  );
  // An absent checked set reads nothing at all.
  const absent = fakeSession(() => [tableRow()]);
  assert.equal(
    await Effect.runPromise(
      checkRepeatExternals(absent.session, "up", undefined, undefined, options()),
    ),
    undefined,
  );
  assert.equal(absent.statements.length, 0);
});

test("the down helpers check only what the down source declares", async () => {
  const model = modelOf("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, UNIQUE (a))");
  const externals = model.externals!;
  // A down source without externals checks nothing and reads nothing.
  const without = migrationSource({ down: "SELECT 1", id: 7, up: "SELECT 1" });
  assert.equal(downExternals(without), undefined);
  const idle = fakeSession(() => [tableRow()]);
  assert.equal(
    await Effect.runPromise(checkDownExternals(idle.session, without, options())),
    undefined,
  );
  assert.equal(idle.statements.length, 0);
  const repeatIdle = fakeSession(() => [tableRow()]);
  assert.equal(
    await Effect.runPromise(
      checkRepeatExternals(
        repeatIdle.session,
        "down",
        downExternals(without),
        { id: 7 },
        options(),
      ),
    ),
    undefined,
  );
  assert.equal(repeatIdle.statements.length, 0);
  // A down source with externals is checked and attributed to the down script.
  const withExternals = migrationSource({
    down: "SELECT 1",
    downExternals: externals,
    id: 7,
    up: "SELECT 1",
  });
  assert.equal(downExternals(withExternals), externals);
  const mismatching = () =>
    catalogServer({
      candidates: [tableRow({ db: "app", name: "p" })],
      columns: [["app", "p", [liveColumn("app", "p", "a", "bigint")]]],
      statistics: [["app", "p", []]],
    });
  const fresh = mismatching();
  const freshError = await flip(checkDownExternals(fresh.session, withExternals, options()));
  assert.ok(
    freshError.message.startsWith(
      "External objects are not compatible with the rollback of migration 7; nothing was rolled back:",
    ),
  );
  assert.match(freshError.message, /needed by the down script of migration 7/);
  const repeat = mismatching();
  const repeatError = await flip(
    checkRepeatExternals(
      repeat.session,
      "down",
      downExternals(withExternals),
      { externals: downExternals(withExternals), id: 7 },
      options(),
    ),
  );
  assert.ok(
    repeatError.message.startsWith(
      "External objects are not compatible with the rollback of migration 7; no further statement was run:",
    ),
  );
  // A down source without a down file has no externals either.
  const reasoned = migrationSource({ down: { reason: "irreversible" }, id: 7, up: "SELECT 1" });
  assert.equal(downExternals(reasoned), undefined);
});

test("a migration source without externals relies on everything, an empty one on nothing", async () => {
  const { checked, mismatches } = await reportFixture();
  assert.deepEqual(
    formatExternalsReport("up", checked, mismatches, [{ id: 1 }], options()).split("\n"),
    [
      "External objects are not compatible with the migrations to apply; nothing was applied:",
      "  table app.p column b is missing: needed by migration 1",
      "  table app.p has no primary key on (a, b): needed by migration 1",
      "  table app.p has no unique key on (a, b): needed by migration 1",
      "  table app.q is missing: needed by migration 1",
      "Migrations relying on each external (change one before the first or after the last):",
      "  table app.p: 1",
      "  table app.q: 1",
    ],
  );
  assert.deepEqual(
    formatExternalsReport("up", checked, mismatches, [{ externals: {}, id: 2 }], options()).split(
      "\n",
    ),
    [
      "External objects are not compatible with the migrations to apply; nothing was applied:",
      "  table app.p column b is missing: declared in the lock; no migration to apply relies on it",
      "  table app.p has no primary key on (a, b): declared in the lock; no migration to apply relies on it",
      "  table app.p has no unique key on (a, b): declared in the lock; no migration to apply relies on it",
      "  table app.q is missing: declared in the lock; no migration to apply relies on it",
    ],
  );
});

// ---------------------------------------------------------------------------
// Catalog identity: case variants, Unicode folds and report ordering.

test("setting-0 case variants never mix their column and key rows", async () => {
  // At setting 0 app.P and app.p are different tables with different columns and keys. The
  // follow-up WHERE is a plain equality, which a case-insensitive catalog collation answers with
  // BOTH variants' rows; the checker must filter them by the resolved identity exactly.
  const candidates = [tableRow({ db: "app", name: "P" }), tableRow({ db: "app", name: "p" })];
  const bothColumns = [liveColumn("app", "P", "a", "bigint"), liveColumn("app", "p", "a", "int")];
  const bothStatistics = [
    liveStat("app", "P", "u_big", 1, "a"),
    liveStat("app", "p", "PRIMARY", 1, "a"),
  ];
  const server = () =>
    catalogServer({
      candidates,
      columns: [
        ["app", "P", bothColumns],
        ["app", "p", bothColumns],
      ],
      statistics: [
        ["app", "P", bothStatistics],
        ["app", "p", bothStatistics],
      ],
    });
  // The lower-case declaration resolves app.p exactly: its own int column and primary key match,
  // and app.P's bigint column and secondary unique key never mix in.
  const lower = modelOf("DECLARE EXTERNAL TABLE app.p (a INT NOT NULL, PRIMARY KEY (a))");
  const lowerRun = server();
  assert.deepEqual(
    await Effect.runPromise(
      externalMismatches(lowerRun.session, lower.externals, options({ lowerCaseTableNames: 0 })),
    ),
    [],
  );
  assert.deepEqual(lowerRun.statements, [
    connectionCatalogIdentityQuery,
    mysqlExternalCatalogQueries.tables(),
    mysqlExternalCatalogQueries.columns("app", "p"),
    mysqlExternalCatalogQueries.statistics("app", "p"),
  ]);
  // The upper-case declaration resolves app.P exactly, with its own bigint column and unique key.
  const upper = modelOf("DECLARE EXTERNAL TABLE app.P (a BIGINT NOT NULL, UNIQUE (a))");
  const upperRun = server();
  assert.deepEqual(
    await Effect.runPromise(
      externalMismatches(upperRun.session, upper.externals, options({ lowerCaseTableNames: 0 })),
    ),
    [],
  );
  assert.deepEqual(upperRun.statements, [
    connectionCatalogIdentityQuery,
    mysqlExternalCatalogQueries.tables(),
    mysqlExternalCatalogQueries.columns("app", "P"),
    mysqlExternalCatalogQueries.statistics("app", "P"),
  ]);
  // Negative control: the lower-case declaration with app.P's type fails on app.p's OWN rows,
  // proving the comparison used the resolved variant and not the other one.
  const wrong = modelOf("DECLARE EXTERNAL TABLE app.p (a BIGINT NOT NULL, PRIMARY KEY (a))");
  const wrongRun = server();
  assert.deepEqual(
    (
      await Effect.runPromise(
        externalMismatches(wrongRun.session, wrong.externals, options({ lowerCaseTableNames: 0 })),
      )
    ).map(({ message }) => message),
    ["table app.p column a is int, declared bigint"],
  );
});

test("non-ASCII identity is fail-closed: exact spellings match, unproven aliases are refused", async () => {
  // Decision item 11: the external relation is per-part — setting 0 exact; settings 1/2 proven
  // ASCII folding for ASCII parts and EXACT matching for non-ASCII parts. The historical
  // foldConnectionName is unchanged (lockName and managed bytes) and is NOT the external relation:
  assert.equal(foldConnectionName("ΟΣ", 2), "ος");
  assert.equal(foldConnectionName("İ", 2), "i\u0307");
  const messagesOf = async (
    server: ReturnType<typeof catalogServer>,
    table: DatabaseTable,
    setting: number,
    over: Partial<ExternalCheckOptions> = {},
  ) =>
    (
      await Effect.runPromise(
        externalMismatches(
          server.session,
          { tables: [table] },
          options({ lowerCaseTableNames: setting, ...over }),
        ),
      )
    ).map(({ message }) => message);

  for (const setting of [1, 2] as const) {
    // Declared ΟΣ against candidates οσ and ος: neither is the exact spelling, so the resolution
    // fails closed with the dedicated diagnostic — not a match under the historical JavaScript
    // fold (which would have matched ος at setting 2).
    const sigma = catalogServer({
      candidates: [tableRow({ db: "app", name: "οσ" }), tableRow({ db: "app", name: "ος" })],
    });
    const sigmaMessages = await messagesOf(sigma, handTable("app", "ΟΣ"), setting);
    assert.equal(sigmaMessages.length, 1);
    // The wording is a truthful disjunction: it never claims an alias exists, only that the
    // declaration and catalog evidence cannot rule one out.
    assert.ok(sigmaMessages[0]!.includes(ALIAS), sigmaMessages[0]);
    assert.ok(sigmaMessages[0]!.includes("is missing or has"), sigmaMessages[0]);
    assert.ok(sigmaMessages[0]!.includes("cannot rule out"), sigmaMessages[0]);
    // The catalog identity read ran first, then the broad read once, uncached, with no SQL LOWER
    // predicate, and the unresolved alias issued no follow-up reads.
    assert.equal(sigma.statements[0], connectionCatalogIdentityQuery);
    assert.equal(sigma.statements[1], mysqlExternalCatalogQueries.tables());
    assert.ok(!sigma.statements[1]!.includes("LOWER"));
    assert.equal(sigma.statements.length, 2);

    // Exact non-ASCII match is accepted at both settings, and the follow-ups use the actual
    // stored spelling.
    const sigmaExact = catalogServer({
      candidates: [tableRow({ db: "app", name: "ος" })],
      columns: [["app", "ος", [liveColumn("app", "ος", "a", "int")]]],
      statistics: [["app", "ος", []]],
    });
    assert.deepEqual(await messagesOf(sigmaExact, handTable("app", "ος"), setting), []);
    assert.deepEqual(sigmaExact.statements, [
      connectionCatalogIdentityQuery,
      mysqlExternalCatalogQueries.tables(),
      mysqlExternalCatalogQueries.columns("app", "ος"),
      mysqlExternalCatalogQueries.statistics("app", "ος"),
    ]);

    // Declared İ against candidate i+U+0307: the historical fold would match; the relation
    // requires exact and refuses the alias with the dedicated diagnostic.
    const dotted = catalogServer({
      candidates: [tableRow({ db: "app", name: "i\u0307" })],
    });
    const dottedMessages = await messagesOf(dotted, handTable("app", "İ"), setting);
    assert.equal(dottedMessages.length, 1);
    assert.ok(dottedMessages[0]!.includes(ALIAS), dottedMessages[0]);

    // Exact İ control: declaring the stored i+U+0307 spelling against the same candidate passes.
    const dottedExact = catalogServer({
      candidates: [tableRow({ db: "app", name: "i\u0307" })],
      columns: [["app", "i\u0307", [liveColumn("app", "i\u0307", "a", "int")]]],
      statistics: [["app", "i\u0307", []]],
    });
    assert.deepEqual(await messagesOf(dottedExact, handTable("app", "i\u0307"), setting), []);

    // ASCII regression control: proven ASCII folding still matches case variants.
    const ascii = catalogServer({
      candidates: [tableRow({ db: "app", name: "p" })],
      columns: [["app", "p", [liveColumn("app", "p", "a", "int")]]],
      statistics: [["app", "p", []]],
    });
    assert.deepEqual(await messagesOf(ascii, handTable("app", "P"), setting), []);
    assert.equal(ascii.statements[2], mysqlExternalCatalogQueries.columns("app", "p"));
  }

  // Setting 0 keeps exact identity: declared ΟΣ against candidate ος is an ordinary missing.
  const exact = catalogServer({ candidates: [tableRow({ db: "app", name: "ος" })] });
  const exactMessages = await messagesOf(exact, handTable("app", "ΟΣ"), 0);
  assert.deepEqual(exactMessages, ["table app.ΟΣ is missing"]);
});

test("unresolved declarations refuse on BOTH declaration and candidate evidence, at settings 1 and 2", async () => {
  // Decision item 11 evidence rule: an ordinary "is missing" is appropriate only when non-ASCII
  // aliasing is RULED OUT — no possibly-aliasing candidate row exists, or the declaration and
  // every possibly-aliasing candidate are all-ASCII. Otherwise the dedicated truthful disjunction
  // refuses. The matrix below pins both directions at both settings; no mapping is invented.
  const messagesOf = async (candidates: readonly Row[], table: DatabaseTable, setting: number) => {
    const server = catalogServer({ candidates });
    const messages = (
      await Effect.runPromise(
        externalMismatches(
          server.session,
          { tables: [table] },
          options({ lowerCaseTableNames: setting }),
        ),
      )
    ).map(({ message }) => message);
    return { messages, statements: server.statements };
  };
  const kelvin = "\u212A";
  for (const setting of [1, 2] as const) {
    // Bidirectional Kelvin/lookalike: ASCII declaration k against the non-ASCII Kelvin-sign
    // candidate cannot rule out cross-ASCII/non-ASCII aliasing — dedicated refusal, NOT an
    // ordinary missing (the old pin is removed).
    const asciiToKelvin = await messagesOf(
      [tableRow({ db: "app", name: kelvin })],
      handTable("app", "k"),
      setting,
    );
    assert.equal(asciiToKelvin.messages.length, 1);
    assert.ok(asciiToKelvin.messages[0]!.includes(ALIAS), asciiToKelvin.messages[0]);
    assert.ok(asciiToKelvin.messages[0]!.includes("cannot rule out"), asciiToKelvin.messages[0]);
    // And the other direction: non-ASCII declaration Kelvin against the ASCII k candidate.
    const kelvinToAscii = await messagesOf(
      [tableRow({ db: "app", name: "k" })],
      handTable("app", kelvin),
      setting,
    );
    assert.equal(kelvinToAscii.messages.length, 1);
    assert.ok(kelvinToAscii.messages[0]!.includes(ALIAS), kelvinToAscii.messages[0]);

    // Empty catalog: nothing visible exists to alias to, so aliasing is ruled out and the
    // refusal is an ordinary missing — even for a non-ASCII declaration.
    const emptyNonAscii = await messagesOf([], handTable("app", "ΟΣ"), setting);
    assert.deepEqual(emptyNonAscii.messages, ["table app.ΟΣ is missing"]);
    const emptyAscii = await messagesOf([], handTable("app", "k"), setting);
    assert.deepEqual(emptyAscii.messages, ["table app.k is missing"]);

    // Unrelated row in a proven-distinct all-ASCII schema: not possibly-aliasing evidence, so
    // even a non-ASCII declaration is an ordinary missing.
    const unrelatedSchema = await messagesOf(
      [tableRow({ db: "other", name: "p" })],
      handTable("app", "ΟΣ"),
      setting,
    );
    assert.deepEqual(unrelatedSchema.messages, ["table app.ΟΣ is missing"]);
    // An ASCII declaration against a non-ASCII candidate in an unrelated schema is likewise an
    // ordinary missing — the non-ASCII row cannot alias across the proven-distinct schema.
    const unrelatedNonAscii = await messagesOf(
      [tableRow({ db: "other", name: kelvin })],
      handTable("app", "k"),
      setting,
    );
    assert.deepEqual(unrelatedNonAscii.messages, ["table app.k is missing"]);

    // Genuine all-ASCII missing: declaration and candidate all-ASCII, proven fold complete on
    // both sides — ordinary missing, no dedicated diagnostic.
    const allAscii = await messagesOf(
      [tableRow({ db: "app", name: "p" })],
      handTable("app", "k"),
      setting,
    );
    assert.deepEqual(allAscii.messages, ["table app.k is missing"]);

    // Non-ASCII declaration against an all-ASCII candidate in the SAME schema: the declaration's
    // own server fold is unproven, so aliasing cannot be ruled out — dedicated refusal whose
    // wording claims no alias exists, only that the evidence cannot rule one out.
    const sameSchema = await messagesOf(
      [tableRow({ db: "app", name: "p" })],
      handTable("app", "ΟΣ"),
      setting,
    );
    assert.equal(sameSchema.messages.length, 1);
    assert.ok(sameSchema.messages[0]!.includes(ALIAS), sameSchema.messages[0]);
    assert.ok(sameSchema.messages[0]!.includes("is missing or has"), sameSchema.messages[0]);
    // The old assertive claim ("non-ASCII aliases are not proven") is gone: the wording claims
    // no alias exists, only that the evidence cannot rule one out.
    assert.ok(!sameSchema.messages[0]!.includes("aliases are not proven"), sameSchema.messages[0]);
    // No follow-up reads on any refusal: the catalog identity read and the broad read only.
    assert.deepEqual(sameSchema.statements, [
      connectionCatalogIdentityQuery,
      mysqlExternalCatalogQueries.tables(),
    ]);
  }

  // Setting 0 is exact by design: aliasing is ruled out, so every zero match is an ordinary
  // missing — including the Kelvin lookalike in both directions.
  for (const [candidates, table, expected] of [
    [[tableRow({ db: "app", name: "\u212A" })], handTable("app", "k"), "table app.k is missing"],
    [
      [tableRow({ db: "app", name: "k" })],
      handTable("app", "\u212A"),
      "table app.\u212A is missing",
    ],
    [[tableRow({ db: "app", name: "ος" })], handTable("app", "ΟΣ"), "table app.ΟΣ is missing"],
  ] as const) {
    const server = catalogServer({ candidates });
    const messages = (
      await Effect.runPromise(
        externalMismatches(
          server.session,
          { tables: [table] },
          options({ lowerCaseTableNames: 0 }),
        ),
      )
    ).map(({ message }) => message);
    assert.deepEqual(messages, [expected]);
  }
});

test("connection-database ownership recognizes both actual spellings and fails closed", async () => {
  // Regression (setting 2): DATABASE() returns i while the catalog retains İ for the same
  // connection database. A declaration İ.own must be refused as connection-owned before any
  // TABLES read — exact non-ASCII acceptance must not bypass ownership. The catalog spellings
  // arrive through the check's own SCHEMATA read (the session answer), not through options.
  const schemataRow = (name: string, current: boolean): Row => ({
    is_current: current ? 1 : 0,
    name,
  });
  const messagesOf = async (
    table: DatabaseTable,
    over: { connectionDatabase?: string; lowerCaseTableNames?: number; schemata?: Row[] },
    candidates: readonly Row[] = [],
  ) => {
    const server = catalogServer({
      candidates,
      ...(over.schemata === undefined ? {} : { schemata: over.schemata }),
    });
    const messages = (
      await Effect.runPromise(
        externalMismatches(
          server.session,
          { tables: [table] },
          options({
            connectionDatabase: over.connectionDatabase ?? "shop",
            lowerCaseTableNames: over.lowerCaseTableNames ?? 0,
          }),
        ),
      )
    ).map(({ message }) => message);
    return { messages, statements: server.statements };
  };
  const CATALOG_READ = connectionCatalogIdentityQuery;
  const TABLES_READ = mysqlExternalCatalogQueries.tables();
  // The reproduced setting-2 case: connection spelling i, catalog spelling İ (flagged current),
  // declaration İ.
  const reproduced = await messagesOf(handTable("İ", "own"), {
    connectionDatabase: "i",
    lowerCaseTableNames: 2,
    schemata: [schemataRow("other", false), schemataRow("İ", true)],
  });
  assert.equal(reproduced.messages.length, 1);
  assert.ok(
    reproduced.messages[0]!.includes("is in the connection database"),
    reproduced.messages[0],
  );
  assert.deepEqual(
    reproduced.statements,
    [CATALOG_READ],
    "the ownership refusal issues the catalog identity read and nothing else",
  );
  // The control: DATABASE() itself returns İ — refused by the connection spelling alone, as a
  // static rejection before any catalog read.
  const control = await messagesOf(handTable("İ", "own"), {
    connectionDatabase: "İ",
    lowerCaseTableNames: 2,
    schemata: [schemataRow("İ", true)],
  });
  assert.ok(control.messages[0]!.includes("is in the connection database"), control.messages[0]);
  assert.deepEqual(control.statements, []);
  // Distinct-database control: an all-ASCII declaration against an all-ASCII connection spelling
  // is proven distinct by the proven fold (the catalog spelling of the same database folds
  // identically, so no catalog row can re-match it), and proceeds to the catalog.
  const distinct = await messagesOf(
    handTable("other", "x"),
    {
      connectionDatabase: "i",
      lowerCaseTableNames: 2,
      schemata: [schemataRow("other", false), schemataRow("İ", true)],
    },
    [],
  );
  assert.deepEqual(distinct.messages, ["table other.x is missing"]);
  assert.deepEqual(distinct.statements, [CATALOG_READ, TABLES_READ]);
  // Exact non-ASCII distinct schema at settings 1/2: NO clearance rule infers distinctness from
  // its own catalog row — that would assume the server refuses every fold-duplicate schema name,
  // proven for ASCII pairs only — so ownership is unresolved and fails closed before the broad
  // TABLES read. This is the ownership-versus-exact-acceptance tension reported for a
  // user-contract decision; setting 0 below keeps exact non-ASCII acceptance.
  const nonAsciiDistinct = await messagesOf(
    handTable("öther", "x"),
    {
      connectionDatabase: "idm_app",
      lowerCaseTableNames: 2,
      schemata: [schemataRow("idm_app", true), schemataRow("öther", false)],
    },
    [],
  );
  assert.equal(nonAsciiDistinct.messages.length, 1);
  assert.ok(nonAsciiDistinct.messages[0]!.includes(OWNERSHIP), nonAsciiDistinct.messages[0]);
  assert.deepEqual(
    nonAsciiDistinct.statements,
    [CATALOG_READ],
    "the fail-closed refusal issues the catalog identity read and nothing else",
  );
  // The same declaration end to end against its stored row is refused the same way — the stored
  // row is never read, because ownership fails closed before the broad TABLES read.
  const stored = catalogServer({
    candidates: [tableRow({ db: "öther", name: "x" })],
    columns: [["öther", "x", [liveColumn("öther", "x", "a", "int")]]],
    schemata: [schemataRow("idm_app", true), schemataRow("öther", false)],
    statistics: [["öther", "x", []]],
  });
  const storedMessages = (
    await Effect.runPromise(
      externalMismatches(
        stored.session,
        { tables: [handTable("öther", "x")] },
        options({ connectionDatabase: "idm_app", lowerCaseTableNames: 2 }),
      ),
    )
  ).map(({ message }) => message);
  assert.equal(storedMessages.length, 1);
  assert.ok(storedMessages[0]!.includes(OWNERSHIP), storedMessages[0]);
  assert.deepEqual(stored.statements, [CATALOG_READ]);
  // Unresolved ownership fails closed before any TABLES read: no SCHEMATA row is flagged
  // current, so the catalog spelling is unresolved and the non-ASCII declaration cannot clear.
  const unresolved = await messagesOf(handTable("İ", "own"), {
    connectionDatabase: "i",
    lowerCaseTableNames: 2,
    schemata: [schemataRow("i", false)],
  });
  assert.equal(unresolved.messages.length, 1);
  assert.ok(unresolved.messages[0]!.includes(OWNERSHIP), unresolved.messages[0]);
  assert.deepEqual(
    unresolved.statements,
    [CATALOG_READ],
    "the fail-closed refusal issues the catalog identity read and nothing else",
  );
  // Unresolved with a known catalog spelling but no clearing row: still fail-closed.
  const unresolvedKnown = await messagesOf(handTable("ı", "own"), {
    connectionDatabase: "i",
    lowerCaseTableNames: 2,
    schemata: [schemataRow("İ", true)],
  });
  assert.ok(unresolvedKnown.messages[0]!.includes(OWNERSHIP), unresolvedKnown.messages[0]);
  assert.deepEqual(unresolvedKnown.statements, [CATALOG_READ]);
  // All-ASCII proven distinct: no ownership refusal even with an unresolved catalog spelling.
  const asciiDistinct = await messagesOf(handTable("app", "x"), {
    connectionDatabase: "shop",
    lowerCaseTableNames: 2,
    schemata: [],
  });
  assert.deepEqual(asciiDistinct.messages, ["table app.x is missing"]);
  assert.deepEqual(asciiDistinct.statements, [CATALOG_READ, TABLES_READ]);
  // Reachability matrix cells at settings 1 AND 2 (user decision 2026-12-26 "Refus temporaire",
  // accepted as the decided temporary refusal by parent decision PD-01 — fail-closed preserved,
  // not broadened, not narrowed). An ALL-ASCII declaration against a NON-ASCII DATABASE()
  // spelling is also unresolved: the proven ASCII fold cannot decide against the server's
  // unproven fold of the connection spelling (İ has been observed stored as i).
  for (const setting of [1, 2]) {
    const asciiAgainstNonAsciiConnection = await messagesOf(handTable("ext_words", "x"), {
      connectionDatabase: "ÖDB",
      lowerCaseTableNames: setting,
      schemata: [schemataRow("ÖDB", true), schemataRow("ext_words", false)],
    });
    assert.equal(asciiAgainstNonAsciiConnection.messages.length, 1, `setting ${setting}`);
    assert.ok(
      asciiAgainstNonAsciiConnection.messages[0]!.includes(OWNERSHIP),
      asciiAgainstNonAsciiConnection.messages[0],
    );
    assert.deepEqual(asciiAgainstNonAsciiConnection.statements, [CATALOG_READ]);
    // Both sides non-ASCII and unmatched: unresolved as well (the native proof (d2) covers the
    // same cell against a real server).
    const bothNonAscii = await messagesOf(handTable("ΩDB", "x"), {
      connectionDatabase: "ÖDB",
      lowerCaseTableNames: setting,
      schemata: [schemataRow("ÖDB", true), schemataRow("ΩDB", false)],
    });
    assert.equal(bothNonAscii.messages.length, 1, `setting ${setting}`);
    assert.ok(bothNonAscii.messages[0]!.includes(OWNERSHIP), bothNonAscii.messages[0]);
    assert.deepEqual(bothNonAscii.statements, [CATALOG_READ]);
  }
  // Setting 0 is exact: İ is owned only when a spelling matches exactly; the case variant i is a
  // distinct identity and proceeds (ordinary missing on the empty catalog).
  const setting0Owned = await messagesOf(handTable("İ", "own"), {
    connectionDatabase: "İ",
    lowerCaseTableNames: 0,
    schemata: [schemataRow("İ", true)],
  });
  assert.ok(setting0Owned.messages[0]!.includes("is in the connection database"));
  assert.deepEqual(
    setting0Owned.statements,
    [],
    "exact connection-spelling ownership is static at setting 0 too",
  );
  const setting0Distinct = await messagesOf(handTable("i", "own"), {
    connectionDatabase: "İ",
    lowerCaseTableNames: 0,
    schemata: [schemataRow("İ", true)],
  });
  assert.deepEqual(setting0Distinct.messages, ["table i.own is missing"]);
  assert.deepEqual(setting0Distinct.statements, [CATALOG_READ, TABLES_READ]);
  // Setting 0 keeps exact non-ASCII schema acceptance end to end: ownership is exact there, so
  // a distinct exact non-ASCII schema proceeds and the follow-ups use its stored spelling.
  const setting0Stored = catalogServer({
    candidates: [tableRow({ db: "öther", name: "x" })],
    columns: [["öther", "x", [liveColumn("öther", "x", "a", "int")]]],
    schemata: [schemataRow("shop", true), schemataRow("öther", false)],
    statistics: [["öther", "x", []]],
  });
  const setting0StoredMessages = (
    await Effect.runPromise(
      externalMismatches(
        setting0Stored.session,
        { tables: [handTable("öther", "x")] },
        options({ connectionDatabase: "shop", lowerCaseTableNames: 0 }),
      ),
    )
  ).map(({ message }) => message);
  assert.deepEqual(setting0StoredMessages, []);
  assert.deepEqual(setting0Stored.statements, [
    CATALOG_READ,
    TABLES_READ,
    mysqlExternalCatalogQueries.columns("öther", "x"),
    mysqlExternalCatalogQueries.statistics("öther", "x"),
  ]);
});

test("non-ASCII duplicates, mixed per-part identity and attribution use the same relation", async () => {
  // Duplicates are detected under the per-part relation: an exact non-ASCII repeat is a
  // duplicate, while two different non-ASCII spellings are distinct identities (each resolves
  // on its own, or refuses on its own).
  const duplicateServer = catalogServer({ candidates: [] });
  const duplicates = (
    await Effect.runPromise(
      externalMismatches(
        duplicateServer.session,
        { tables: [handTable("app", "ΟΣ"), handTable("app", "ΟΣ")] },
        options({ lowerCaseTableNames: 2 }),
      ),
    )
  ).map(({ message }) => message);
  assert.equal(duplicates.length, 1);
  assert.ok(duplicates[0]!.includes("duplicates the folded identity"), duplicates[0]);
  assert.deepEqual(
    duplicateServer.statements,
    [],
    "the duplicate refusal is static: zero catalog statements",
  );
  // Two different non-ASCII spellings are NOT duplicates: both reach the catalog and refuse
  // independently with the dedicated diagnostic.
  const distinctServer = catalogServer({
    candidates: [tableRow({ db: "app", name: "οσ" })],
  });
  const distinct = (
    await Effect.runPromise(
      externalMismatches(
        distinctServer.session,
        { tables: [handTable("app", "ΟΣ"), handTable("app", "ος")] },
        options({ lowerCaseTableNames: 2 }),
      ),
    )
  ).map(({ message }) => message);
  assert.equal(distinct.length, 2);
  assert.ok(
    distinct.every((message) => message.includes(ALIAS)),
    distinct.join("; "),
  );
  // Mixed per-part identity: an ASCII-foldable schema part plus an exact non-ASCII table part
  // resolves against the stored row, and the follow-ups use the ACTUAL stored spelling.
  const mixedServer = catalogServer({
    candidates: [tableRow({ db: "app", name: "ΟΣ" })],
    columns: [["app", "ΟΣ", [liveColumn("app", "ΟΣ", "a", "int")]]],
    statistics: [["app", "ΟΣ", []]],
  });
  const mixed = (
    await Effect.runPromise(
      externalMismatches(
        mixedServer.session,
        { tables: [handTable("APP", "ΟΣ")] },
        options({ lowerCaseTableNames: 2 }),
      ),
    )
  ).map(({ message }) => message);
  assert.deepEqual(mixed, []);
  assert.deepEqual(mixedServer.statements, [
    connectionCatalogIdentityQuery,
    mysqlExternalCatalogQueries.tables(),
    mysqlExternalCatalogQueries.columns("app", "ΟΣ"),
    mysqlExternalCatalogQueries.statistics("app", "ΟΣ"),
  ]);
  // The same declaration at setting 0 is exact and does not match the lowercase schema row.
  const mixedExactServer = catalogServer({ candidates: [tableRow({ db: "app", name: "ΟΣ" })] });
  const mixedExact = (
    await Effect.runPromise(
      externalMismatches(
        mixedExactServer.session,
        { tables: [handTable("APP", "ΟΣ")] },
        options({ lowerCaseTableNames: 0 }),
      ),
    )
  ).map(({ message }) => message);
  assert.deepEqual(mixedExact, ["table APP.ΟΣ is missing"]);
  // Attribution uses the same relation: a migration relying on the exact non-ASCII spelling
  // attributes; one relying on an unproven alias does not.
  const checked = { tables: [handTable("app", "ΟΣ")] };
  const mismatchServer = catalogServer({ candidates: [] });
  // Empty catalog at setting 2 with a non-ASCII declaration: aliasing is ruled out (nothing to
  // alias to), so the mismatch is an ordinary missing that attribution can read.
  const mismatches = await Effect.runPromise(
    externalMismatches(mismatchServer.session, checked, options({ lowerCaseTableNames: 2 })),
  );
  assert.deepEqual(
    mismatches.map(({ message }) => message),
    ["table app.ΟΣ is missing"],
  );
  const exactReliance = { tables: [handTable("app", "ΟΣ")] };
  const exactReport = formatExternalsReport(
    "up",
    checked,
    mismatches,
    [{ externals: exactReliance, id: 3 }],
    options({ lowerCaseTableNames: 2 }),
  );
  assert.match(exactReport, /table app\.ΟΣ is missing: needed by migration 3/);
  const aliasReliance = { tables: [handTable("app", "ος")] };
  const aliasReport = formatExternalsReport(
    "up",
    checked,
    mismatches,
    [{ externals: aliasReliance, id: 4 }],
    options({ lowerCaseTableNames: 2 }),
  );
  assert.match(
    aliasReport,
    /table app\.ΟΣ is missing: declared in the lock; no migration to apply relies on it/,
  );
});

test("the fresh report sorts its reliance windows by external key, whatever the input order", () => {
  // Declaration order q then p, and mismatches given q first: the windows sort by external key.
  const checked = modelOf(`
    DECLARE EXTERNAL TABLE app.q (c INT NOT NULL);
    DECLARE EXTERNAL TABLE app.p (a INT NOT NULL);
  `).externals!;
  const mismatches: readonly ExternalMismatch[] = [
    {
      external: { key: "table q", label: "table app.q" },
      message: "table app.q is missing",
      part: { kind: "object" },
    },
    {
      external: { key: "table p", label: "table app.p" },
      message: "table app.p is missing",
      part: { kind: "object" },
    },
  ];
  const lines = formatExternalsReport("up", checked, mismatches, [{ id: 1 }], options()).split(
    "\n",
  );
  const header =
    "Migrations relying on each external (change one before the first or after the last):";
  assert.deepEqual(lines.slice(lines.indexOf(header) + 1), [
    "  table app.p: 1",
    "  table app.q: 1",
  ]);
});
