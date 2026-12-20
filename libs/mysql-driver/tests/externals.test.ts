// The live external-table checker (ADR 0024 Decision 5, ADR 0065 Decision 10.4, Option A): pure
// catalog-row fixtures for the comparison contract, and a stand-in session for the catalog reads
// and the error shape. The native facts these fixtures encode are proven in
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

import type { DatabaseSchema, DatabaseTable, SchemaValue } from "@uncutsql/core";
import { dialect } from "@uncutsql/mysql";

import type { MysqlSession } from "../src/connection.ts";
import { checkExternals, compareExternalTable, externalMismatches } from "../src/externals.ts";
import type { ExternalCatalog, ExternalMismatch } from "../src/externals.ts";

type Row = Readonly<Record<string, unknown>>;

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const modelOf = (text: string): DatabaseSchema =>
  run(Effect.flatMap(dialect.parse(text), (ast) => dialect.toDatabaseSchema(ast)));

const declared = (text: string): DatabaseTable => {
  const [table] = modelOf(text).externals?.tables ?? [];
  assert.ok(table !== undefined, text);
  return table;
};

// Catalog-row fixtures in the proven INFORMATION_SCHEMA shapes.

const tableRow = (over: Readonly<Record<string, unknown>> = {}): Row => ({
  engine: "InnoDB",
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

const compare = (declaration: string, rows: ExternalCatalog): readonly ExternalMismatch[] =>
  compareExternalTable(declared(declaration), rows);

const messages = (declaration: string, rows: ExternalCatalog): readonly string[] =>
  compare(declaration, rows).map(({ message }) => message);

/** A session that answers each statement with `answer` and records it. */
const fakeSession = (answer: (sql: string) => readonly Row[]) => {
  const statements: string[] = [];
  const session: MysqlSession = {
    query: async (sql) => {
      statements.push(sql);
      return answer(sql);
    },
  };
  return { session, statements };
};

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
  assert.deepEqual(
    compare(
      "DECLARE EXTERNAL TABLE other.p_cross (a INT NOT NULL, b INT NOT NULL, UNIQUE (a, b))",
      rows,
    ).map(({ external }) => external.label),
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
    compareExternalTable(handBuilt({ charset: "utf8mb4", length: 10, name: "varchar" }), rows).map(
      ({ message, part }) => [message, part],
    ),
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

test("externalMismatches reads each declared table in key order and short-circuits a missing table", async () => {
  const model = modelOf(`
    DECLARE EXTERNAL TABLE app.b (x INT);
    DECLARE EXTERNAL TABLE other.c (z INT);
    DECLARE EXTERNAL TABLE app.a (y INT);
  `);
  const { session, statements } = fakeSession((sql) => {
    if (sql.includes("INFORMATION_SCHEMA.TABLES")) {
      return sql.includes("TABLE_NAME = 'b'") ? [] : [tableRow()];
    }
    if (sql.includes("INFORMATION_SCHEMA.COLUMNS")) {
      return sql.includes("TABLE_NAME = 'a'")
        ? [columnRow("y", "bigint")]
        : [columnRow("z", "int")];
    }
    return [];
  });
  const found = await Effect.runPromise(externalMismatches(session, model.externals));
  assert.deepEqual(
    found.map(({ message }) => message),
    ["table app.a column y is bigint, declared int", "table app.b is missing"],
  );
  // Three statements per resolved table, one for the missing one, in key order: app.a, app.b,
  // other.c. The cross-database statements name the declared database.
  assert.equal(statements.length, 7);
  assert.ok(statements[0]!.includes("TABLE_SCHEMA = 'app' AND TABLE_NAME = 'a'"));
  assert.ok(statements[3]!.includes("TABLE_SCHEMA = 'app' AND TABLE_NAME = 'b'"));
  assert.ok(statements[4]!.includes("TABLE_SCHEMA = 'other' AND TABLE_NAME = 'c'"));
  // The statistics read detects prefix and functional parts and never reads the index-part
  // COLLATION or IS_VISIBLE, which Option A ignores; the columns read supplies the charset pair
  // for the declared-pair comparison.
  const statistics = statements.find((sql) => sql.includes("INFORMATION_SCHEMA.STATISTICS"))!;
  assert.ok(statistics.includes("SUB_PART") && statistics.includes("EXPRESSION"));
  assert.ok(!statistics.includes("COLLATION") && !statistics.includes("IS_VISIBLE"));
  const columns = statements.find((sql) => sql.includes("INFORMATION_SCHEMA.COLUMNS"))!;
  assert.ok(columns.includes("CHARACTER_SET_NAME") && columns.includes("COLLATION_NAME"));
});

test("checkExternals fails with the established error shape, and passes when compatible", async () => {
  const model = modelOf(`
    DECLARE EXTERNAL TABLE app.b (y INT);
    DECLARE EXTERNAL TABLE app.a (x INT);
  `);
  const { session } = fakeSession((sql) => {
    if (sql.includes("INFORMATION_SCHEMA.TABLES")) {
      return sql.includes("TABLE_NAME = 'a'") ? [] : [tableRow()];
    }
    if (sql.includes("INFORMATION_SCHEMA.COLUMNS")) {
      return [columnRow("y", "bigint")];
    }
    return [];
  });
  const error = await Effect.runPromise(Effect.flip(checkExternals(session, model)));
  assert.equal(
    error.message,
    "External objects do not match their declarations: " +
      "table app.a is missing; table app.b column y is bigint, declared int",
  );
  const compatible = modelOf("DECLARE EXTERNAL TABLE app.a (x INT)");
  const ok = fakeSession((sql) =>
    sql.includes("INFORMATION_SCHEMA.TABLES")
      ? [tableRow()]
      : sql.includes("INFORMATION_SCHEMA.COLUMNS")
        ? [columnRow("x", "int")]
        : [],
  );
  assert.equal(await Effect.runPromise(checkExternals(ok.session, compatible)), undefined);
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
    compareExternalTable(handBuilt({ name: "t" }), catalog()).map(({ message }) => message),
    ["table t is not qualified by a database"],
  );
  const { session, statements } = fakeSession(() => []);
  const found = await Effect.runPromise(
    externalMismatches(session, { tables: [handBuilt({ name: "ta`ble", schema: "we'rd" })] }),
  );
  assert.deepEqual(
    found.map(({ message }) => message),
    ["table we'rd.ta`ble is missing"],
  );
  assert.equal(statements.length, 1);
  assert.ok(statements[0]!.includes("TABLE_SCHEMA = 'we''rd' AND TABLE_NAME = 'ta`ble'"));
});
