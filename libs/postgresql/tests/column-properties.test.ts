// Column STORAGE, COMPRESSION, SET STATISTICS and the attribute options (ADR 0056 Decision 2,
// PGT-04): parse, print, replay into column entries, refusals, pass order, costs and write-back.
// The native tests compare the same forms with PostgreSQL's catalog.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { CostItem } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema } from "../src/index.ts";
import type { AlterTable, CreateTable } from "../src/index.ts";
import { applicationOrder } from "../src/model/alter-order.ts";
import { typeStorage } from "../src/model/column-properties.ts";
import { trivia } from "../src/tokens.ts";

const documentCodec = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

/** The entries of a column that are not constraints, as `[kind, properties]`. */
const entriesOf = (sql: string, column = "a", table = "t") => {
  const result = replay(sql);
  assert.ok(
    Result.isSuccess(result),
    `${sql}: ${String(Result.isFailure(result) && result.failure)}`,
  );
  return (
    result.success.tables
      .find((item) => item.name === table)
      ?.columns.find((item) => item.name === column)
      ?.constraints.map((item) => [item.kind, item.properties]) ?? []
  );
};

const diagnostics = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  return (
    result.failure as { diagnostics: readonly { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

const roundTrip = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(printed.trim().replace(/;$/, ""), expected);
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
  return value[0];
};

test("a column definition parses STORAGE and COMPRESSION before COLLATE and the constraints", () => {
  const table = roundTrip(
    'CREATE TABLE t (a text storage main compression pglz collate "C" not null, b text STORAGE DEFAULT COMPRESSION default, c text)',
    `CREATE TABLE t (\n  a TEXT STORAGE MAIN COMPRESSION pglz COLLATE "C" NOT NULL,\n  b TEXT STORAGE DEFAULT COMPRESSION DEFAULT,\n  c TEXT\n)`,
  ) as CreateTable;
  const [a, b, c] = table.elements as readonly { compression?: string; storage?: string }[];
  assert.equal(a!.storage, "main");
  assert.equal(a!.compression, "pglz");
  assert.equal(b!.storage, "default");
  assert.equal(b!.compression, "default");
  // Present exactly when written.
  assert.ok(!("storage" in c!) && !("compression" in c!));
});

test("an unknown name parses and is quoted when it needs it", () => {
  const table = roundTrip(
    'CREATE TABLE t (a text STORAGE "Weird name" COMPRESSION "LZ4", b text STORAGE "default")',
    'CREATE TABLE t (\n  a TEXT STORAGE "Weird name" COMPRESSION "LZ4",\n  b TEXT STORAGE DEFAULT\n)',
  ) as CreateTable;
  assert.equal((table.elements[0] as { storage?: string }).storage, "Weird name");
});

test("ADD COLUMN takes STORAGE and COMPRESSION", () => {
  const statement = roundTrip(
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a TEXT STORAGE EXTERNAL COMPRESSION lz4 NOT NULL",
  ) as AlterTable;
  assert.deepEqual(statement.actions[0], {
    _tag: "AddColumn",
    column: {
      _tag: "ColumnDefinition",
      compression: "lz4",
      constraints: [{ _tag: "NotNull" }],
      name: "a",
      storage: "external",
      type: { name: "text" },
    },
    columnKeyword: true,
    ifNotExists: true,
  });
});

test("the ALTER COLUMN actions parse to typed nodes and print canonically", () => {
  const actions = (sql: string, expected = sql) => (roundTrip(sql, expected) as AlterTable).actions;
  assert.deepEqual(actions("ALTER TABLE t ALTER COLUMN a SET STORAGE MAIN"), [
    { _tag: "SetStorage", column: "a", columnKeyword: true, storage: "main" },
  ]);
  assert.deepEqual(
    actions(
      "alter table t alter a set storage default",
      "ALTER TABLE t ALTER a SET STORAGE DEFAULT",
    ),
    [{ _tag: "SetStorage", column: "a", storage: "default" }],
  );
  assert.deepEqual(actions("ALTER TABLE t ALTER a SET COMPRESSION pglz"), [
    { _tag: "SetCompression", column: "a", compression: "pglz" },
  ]);
  assert.deepEqual(
    actions(
      "ALTER TABLE t ALTER a SET COMPRESSION default",
      "ALTER TABLE t ALTER a SET COMPRESSION DEFAULT",
    ),
    [{ _tag: "SetCompression", column: "a", compression: "default" }],
  );
  assert.deepEqual(actions("ALTER TABLE t ALTER a SET STATISTICS 100"), [
    { _tag: "SetStatistics", column: "a", target: "100" },
  ]);
  assert.deepEqual(
    actions("ALTER TABLE t ALTER a SET STATISTICS +0005", "ALTER TABLE t ALTER a SET STATISTICS 5"),
    [{ _tag: "SetStatistics", column: "a", target: "5" }],
  );
  assert.deepEqual(actions("ALTER TABLE t ALTER a SET STATISTICS -1"), [
    { _tag: "SetStatistics", column: "a", target: "-1" },
  ]);
  assert.deepEqual(actions("ALTER TABLE t ALTER a SET STATISTICS DEFAULT"), [
    { _tag: "SetStatistics", column: "a" },
  ]);
  assert.deepEqual(
    actions("ALTER TABLE t ALTER a SET (n_distinct = -0.5, n_distinct_inherited = 100)"),
    [
      {
        _tag: "SetColumnOptions",
        column: "a",
        parameters: [
          { name: "n_distinct", value: { _tag: "Number", value: "-0.5" } },
          { name: "n_distinct_inherited", value: { _tag: "Number", value: "100" } },
        ],
      },
    ],
  );
  assert.deepEqual(
    actions("ALTER TABLE t ALTER COLUMN a RESET (n_distinct, n_distinct_inherited)"),
    [
      {
        _tag: "ResetColumnOptions",
        column: "a",
        columnKeyword: true,
        parameters: [{ name: "n_distinct" }, { name: "n_distinct_inherited" }],
      },
    ],
  );
  // A value parses in RESET; replay refuses it.
  assert.deepEqual(actions("ALTER TABLE t ALTER a RESET (n_distinct = 1)"), [
    {
      _tag: "ResetColumnOptions",
      column: "a",
      parameters: [{ name: "n_distinct", value: { _tag: "Number", value: "1" } }],
    },
  ]);
  // Several actions of one list.
  assert.equal(
    (
      roundTrip(
        "ALTER TABLE t ALTER a SET STORAGE MAIN, ALTER b SET STATISTICS 5, ALTER c SET (n_distinct = 1)",
      ) as AlterTable
    ).actions.length,
    3,
  );
});

test("a statistics target beyond 32 bits, a missing target and a reserved word are syntax errors", () => {
  for (const sql of [
    "ALTER TABLE t ALTER a SET STATISTICS 2147483648",
    "ALTER TABLE t ALTER a SET STATISTICS -2147483648",
    "ALTER TABLE t ALTER a SET STATISTICS 1.5",
    "ALTER TABLE t ALTER a SET STATISTICS",
    "ALTER TABLE t ALTER a SET STORAGE select",
    "ALTER TABLE t ALTER a SET STORAGE",
    "ALTER TABLE t ALTER a RESET n_distinct",
    "CREATE TABLE t (a text STORAGE select)",
    'CREATE TABLE t (a text COLLATE "C" STORAGE MAIN)',
    "CREATE TABLE t (a text COMPRESSION pglz STORAGE MAIN)",
    "CREATE TABLE t (a text NOT NULL COMPRESSION pglz)",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(dialect.parse(sql)))), sql);
  }
});

test("a column holds an entry for each property that differs from the default, after Collate", () => {
  assert.deepEqual(
    entriesOf(
      'CREATE TABLE t (a text STORAGE MAIN COMPRESSION lz4 COLLATE "C" NOT NULL);\nALTER TABLE t ALTER a SET STATISTICS 50, ALTER a SET (n_distinct_inherited = 2, n_distinct = -0.5)',
    ),
    [
      ["Collate", { collation: "C" }],
      ["Storage", { storage: "MAIN" }],
      ["Compression", { method: "lz4" }],
      ["Statistics", { target: 50 }],
      ["Options", { options: ["n_distinct=-0.5", "n_distinct_inherited=2"] }],
      ["NotNull", {}],
    ],
  );
  // However they are set, the order is the same.
  assert.deepEqual(
    entriesOf(
      "CREATE TABLE t (a text);\nALTER TABLE t ALTER a SET (n_distinct = 1), ALTER a SET STATISTICS 5, ALTER a SET COMPRESSION pglz, ALTER a SET STORAGE EXTERNAL;\nALTER TABLE t ALTER a SET NOT NULL",
    ).map(([kind]) => kind),
    ["Storage", "Compression", "Statistics", "Options", "NotNull"],
  );
});

test("a property equal to the default is absent", () => {
  assert.deepEqual(
    entriesOf(
      "CREATE TABLE t (a text STORAGE EXTENDED COMPRESSION default, b integer STORAGE DEFAULT, c numeric STORAGE MAIN, d integer STORAGE PLAIN)",
    ),
    [],
  );
  assert.deepEqual(entriesOf("CREATE TABLE t (a text STORAGE EXTENDED)", "a"), []);
  assert.deepEqual(entriesOf("CREATE TABLE t (a numeric STORAGE PLAIN)"), [
    ["Storage", { storage: "PLAIN" }],
  ]);
  assert.deepEqual(
    entriesOf(
      "CREATE TABLE t (a text STORAGE MAIN COMPRESSION pglz);\nALTER TABLE t ALTER a SET STORAGE DEFAULT, ALTER a SET COMPRESSION default, ALTER a SET STATISTICS 7, ALTER a SET (n_distinct = 1);\nALTER TABLE t ALTER a SET STATISTICS DEFAULT, ALTER a RESET (n_distinct)",
    ),
    [],
  );
  assert.deepEqual(
    entriesOf("CREATE TABLE t (a text);\nALTER TABLE t ALTER a SET STATISTICS -1"),
    [],
  );
  assert.deepEqual(
    entriesOf("CREATE TABLE t (a text);\nALTER TABLE t ALTER a SET STATISTICS 10001"),
    [["Statistics", { target: 10000 }]],
  );
});

test("an option replaces by name and RESET removes by name, whatever the name's namespace", () => {
  assert.deepEqual(
    entriesOf(
      "CREATE TABLE t (a text);\nALTER TABLE t ALTER a SET (n_distinct = 1, n_distinct_inherited = 2);\nALTER TABLE t ALTER a SET (n_distinct = 7)",
    ),
    [["Options", { options: ["n_distinct=7", "n_distinct_inherited=2"] }]],
  );
  assert.deepEqual(
    entriesOf(
      "CREATE TABLE t (a text);\nALTER TABLE t ALTER a SET (n_distinct = 1, n_distinct_inherited = 2);\nALTER TABLE t ALTER a RESET (n_distinct, nope, toast.n_distinct_inherited)",
    ),
    [["Options", { options: ["n_distinct_inherited=2"] }]],
  );
  // Values are stored as PostgreSQL stores them.
  assert.deepEqual(
    entriesOf(
      "CREATE TABLE t (a text);\nALTER TABLE t ALTER a SET (n_distinct = +0010, n_distinct_inherited = '.25')",
    ),
    [["Options", { options: ["n_distinct=10", "n_distinct_inherited=.25"] }]],
  );
});

test("ALTER COLUMN … TYPE gives the column its new type's storage and compression and keeps the rest", () => {
  const before =
    'CREATE TABLE t (a text STORAGE MAIN COMPRESSION pglz COLLATE "C");\nALTER TABLE t ALTER a SET STATISTICS 50, ALTER a SET (n_distinct = 3);\n';
  assert.deepEqual(entriesOf(`${before}ALTER TABLE t ALTER a TYPE varchar(10)`), [
    ["Statistics", { target: 50 }],
    ["Options", { options: ["n_distinct=3"] }],
  ]);
  assert.deepEqual(entriesOf(`${before}ALTER TABLE t ALTER a TYPE text COLLATE "C"`), [
    ["Collate", { collation: "C" }],
    ["Statistics", { target: 50 }],
    ["Options", { options: ["n_distinct=3"] }],
  ]);
  // The same statement sets the storage after the type changes (pass order).
  assert.deepEqual(
    entriesOf(
      "CREATE TABLE t (a integer);\nALTER TABLE t ALTER a SET STORAGE MAIN, ALTER a TYPE text USING a::text",
    ),
    [["Storage", { storage: "MAIN" }]],
  );
});

test("a column added with STORAGE and COMPRESSION holds their entries", () => {
  assert.deepEqual(
    entriesOf(
      "CREATE TABLE t (b integer);\nALTER TABLE t ADD COLUMN a text STORAGE EXTERNAL COMPRESSION pglz NOT NULL",
    ),
    [
      ["Storage", { storage: "EXTERNAL" }],
      ["Compression", { method: "pglz" }],
      ["NotNull", {}],
    ],
  );
  // The serial spelling expands after the entries.
  assert.deepEqual(
    entriesOf(
      "CREATE TABLE t (a serial STORAGE PLAIN);\nALTER TABLE t ALTER a SET STATISTICS 5",
    ).map(([kind]) => kind),
    ["Statistics", "NotNull", "Default"],
  );
});

test("the refusals carry PostgreSQL's messages", () => {
  const base = "CREATE TABLE t (a text, b integer, c numeric);\n";
  assert.deepEqual(diagnostics("CREATE TABLE t (a integer STORAGE MAIN)"), [
    "IncompatibleChange: Column a: column data type integer can only have storage PLAIN",
  ]);
  assert.deepEqual(diagnostics("CREATE TABLE t (a integer COMPRESSION pglz)"), [
    "IncompatibleChange: Column a: column data type integer does not support compression",
  ]);
  assert.deepEqual(diagnostics("CREATE TABLE t (a text STORAGE nope)"), [
    'IncompatibleChange: Column a: invalid storage type "nope"',
  ]);
  assert.deepEqual(diagnostics("CREATE TABLE t (a text COMPRESSION nope)"), [
    'IncompatibleChange: Column a: invalid compression method "nope"',
  ]);
  assert.deepEqual(diagnostics('CREATE TABLE t (a text COMPRESSION "DEFAULT")'), [
    'IncompatibleChange: Column a: invalid compression method "DEFAULT"',
  ]);
  assert.deepEqual(diagnostics("CREATE TABLE t (a integer STORAGE nope COMPRESSION nope)"), [
    'IncompatibleChange: Column a: invalid storage type "nope"',
  ]);
  assert.deepEqual(diagnostics(`${base}ALTER TABLE t ADD COLUMN d integer COMPRESSION lz4`), [
    "IncompatibleChange: Column d: column data type integer does not support compression",
  ]);
  const refusals: readonly (readonly [string, string])[] = [
    [
      "ALTER a SET STORAGE EXTERNAL, ALTER b SET STORAGE MAIN",
      "column data type integer can only have storage PLAIN",
    ],
    ["ALTER b SET STORAGE nope", 'invalid storage type "nope"'],
    ["ALTER b SET COMPRESSION pglz", "column data type integer does not support compression"],
    ["ALTER a SET COMPRESSION nope", 'invalid compression method "nope"'],
    ["ALTER a SET STATISTICS -2", "statistics target -2 is too low"],
    ["ALTER a SET (nope = 1)", 'unrecognized parameter "nope"'],
    ["ALTER a SET (toast.n_distinct = 1)", 'unrecognized parameter namespace "toast"'],
    ["ALTER a SET (n_distinct = -2)", 'value -2 out of bounds for option "n_distinct"'],
    ["ALTER a SET (n_distinct = 'inf')", 'value inf out of bounds for option "n_distinct"'],
    ["ALTER a SET (n_distinct = abc)", 'invalid value for floating point option "n_distinct": abc'],
    ["ALTER a SET (n_distinct)", 'invalid value for floating point option "n_distinct": true'],
    [
      "ALTER a SET (n_distinct = 1, n_distinct = 2)",
      'parameter "n_distinct" specified more than once',
    ],
    ["ALTER a RESET (n_distinct = 1)", "RESET must not include values for parameters"],
  ];
  for (const [action, message] of refusals) {
    const verb = action.replace(/^ALTER (\w+) .*$/, "ALTER COLUMN $1");
    const found = diagnostics(`${base}ALTER TABLE t ${action}`);
    assert.equal(found.length, 1, action);
    assert.match(found[0]!, /^IncompatibleChange: /, action);
    assert.ok(found[0]!.includes(message), `${action}: ${found[0]}`);
    assert.ok(found[0]!.includes(verb.split(" ")[0]!), verb);
  }
  assert.equal(
    diagnostics(`${base}ALTER TABLE t ALTER zz SET STATISTICS 1`)[0]!.split(":")[0],
    "UndeclaredColumn",
  );
});

test("the actions take the miscellaneous pass, after a type change and an added column", () => {
  const [statement] = Effect.runSync(
    dialect.parse(
      "ALTER TABLE t ALTER a SET STORAGE MAIN, ALTER b SET STATISTICS 5, ADD COLUMN c text, ALTER d TYPE text, ALTER e SET (n_distinct = 1), ALTER f SET COMPRESSION pglz, ALTER g RESET (n_distinct), DROP COLUMN h",
    ),
  );
  assert.deepEqual(
    applicationOrder(statement as AlterTable).map(({ action }) => action._tag),
    [
      "DropColumn",
      "AlterColumnType",
      "AddColumn",
      "SetStorage",
      "SetStatistics",
      "SetColumnOptions",
      "SetCompression",
      "ResetColumnOptions",
    ],
  );
});

const costsOf = (before: string, sql: string): readonly (readonly string[])[] => {
  const flows = Effect.runSync(
    Effect.flatMap(dialect.parse(`${before};\n${sql}`), (ast) => dialect.toDataFlow!(ast)),
  );
  const skip = Effect.runSync(dialect.parse(before)).length;
  const label = (item: CostItem) => {
    const on = "table" in item && item.table ? item.table.name : "";
    return item._tag === "Lock" ? `lock ${item.mode} ${on}` : `${item._tag.toLowerCase()} ${on}`;
  };
  return flows.slice(skip).map((flow) => (flow.costs ?? []).map(label));
};

test("SET STORAGE and SET COMPRESSION lock ACCESS EXCLUSIVE, the rest takes no reported lock, none rewrites", () => {
  assert.deepEqual(
    costsOf(
      "CREATE TABLE t (a text)",
      `ALTER TABLE t ALTER a SET STORAGE EXTERNAL;
       ALTER TABLE t ALTER a SET COMPRESSION pglz;
       ALTER TABLE t ALTER a SET STATISTICS 10;
       ALTER TABLE t ALTER a SET (n_distinct = 2);
       ALTER TABLE t ALTER a RESET (n_distinct)`,
    ),
    [["lock ACCESS EXCLUSIVE t"], ["lock ACCESS EXCLUSIVE t"], [], [], []],
  );
});

test("the data-flow model reads no row for a column property", () => {
  const flows = Effect.runSync(
    Effect.flatMap(
      dialect.parse(
        "CREATE TABLE t (a text);\nALTER TABLE t ALTER a SET STORAGE MAIN, ALTER a SET STATISTICS 5",
      ),
      (ast) => dialect.toDataFlow!(ast),
    ),
  );
  const flow = flows[1]!;
  assert.equal(flow._tag, "StructureFlow");
  assert.deepEqual(flow._tag === "StructureFlow" ? flow.steps : undefined, []);
});

const writtenBack = (sql: string): string => {
  const model = Effect.runSync(
    Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast, "after")),
  );
  return Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), documentCodec.encode),
  );
};

test("the model is written back with STORAGE and COMPRESSION inline and the rest as ALTER COLUMN", () => {
  const sql =
    'CREATE TABLE t (a text STORAGE MAIN COMPRESSION pglz COLLATE "C" NOT NULL, b serial, c text);\nALTER TABLE t ALTER a SET STATISTICS 50, ALTER a SET (n_distinct_inherited = 2, n_distinct = -0.5), ALTER b SET STATISTICS 5';
  const written = writtenBack(sql);
  assert.match(written, /a TEXT STORAGE MAIN COMPRESSION pglz COLLATE "C" NOT NULL/);
  assert.match(written, /b SERIAL,/);
  assert.match(
    written,
    /ALTER TABLE public\.t ALTER COLUMN a SET STATISTICS 50, ALTER COLUMN a SET \(n_distinct = -0\.5, n_distinct_inherited = 2\), ALTER COLUMN b SET STATISTICS 5;/,
  );
  // Written back again, the model is the same.
  const again = (text: string) =>
    Effect.runSync(
      Effect.flatMap(dialect.parse(text), (ast) => dialect.toDatabaseSchema(ast, "after")),
    );
  assert.deepEqual(again(written), again(sql));
});

test("a schema with no column property is written back as before", () => {
  assert.equal(
    writtenBack("CREATE TABLE t (a text NOT NULL, b integer)").includes("ALTER TABLE"),
    false,
  );
});

test("the default storage of a type", () => {
  assert.equal(typeStorage({ name: "integer" }), "PLAIN");
  assert.equal(typeStorage({ name: "text" }), "EXTENDED");
  assert.equal(typeStorage({ modifiers: [10, 2], name: "numeric" }), "MAIN");
  assert.equal(typeStorage({ dimensions: 1, name: "integer" }), "EXTENDED");
  assert.equal(typeStorage({ kind: "enum", name: "mood", schema: "public" }), "PLAIN");
  assert.equal(
    typeStorage({ dimensions: 2, kind: "enum", name: "mood", schema: "public" }),
    "EXTENDED",
  );
  assert.equal(typeStorage({ name: "citext", schema: "public" }), "EXTENDED");
  assert.equal(typeStorage({ name: "gtrgm", schema: "public" }), "PLAIN");
  assert.equal(typeStorage({ modifiers: [3], name: "vector", schema: "public" }), "EXTERNAL");
  assert.equal(typeStorage({ name: "unknown", schema: "public" }), undefined);
});
