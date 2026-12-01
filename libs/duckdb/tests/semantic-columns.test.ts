// Column facts of ADR 0015 Decision 3, from SQL through toDatabaseSchema. The default tables are
// those of the native probes P38 and P39 (tests/native/semantic.ts), which check them natively.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseTable, SemanticColumn, SemanticKey } from "@uncutsql/core";

import { schema, toDatabaseSchema } from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import { resolveTableColumns } from "../src/semantic/columns.ts";
import type { TableColumnsResolution } from "../src/semantic/columns.ts";
import { trivia } from "../src/tokens.ts";
import { conservativeDefaults, functionPairs, literalRows } from "./native/semantic.ts";

const text = document(schema, trivia);

/** The first table of a document, as `toDatabaseSchema` models it. */
const table = (sql: string): DatabaseTable => {
  const statements = Effect.runSync(text.decode(sql)) as readonly Statement[];
  const [first] = Effect.runSync(toDatabaseSchema(statements)).tables;
  assert.ok(first, sql);
  return first;
};

const resolve = (sql: string, keys: readonly SemanticKey[] = []): TableColumnsResolution =>
  resolveTableColumns(table(sql), keys);

const columns = (sql: string): readonly SemanticColumn[] => {
  const resolution = resolve(sql);
  assert.deepEqual(
    resolution.diagnostics.filter(({ severity }) => severity === "error"),
    [],
    sql,
  );
  return resolution.columns;
};

const column = (sql: string, index = 0): SemanticColumn => {
  const found = columns(sql)[index];
  assert.ok(found, sql);
  return found;
};

const known = <T>(value: T) => ({ status: "known", value }) as const;
const unknown = { status: "unknown" } as const;
const conditional = {
  reason: "Omission depends on the default expression evaluating to a permitted non-NULL value.",
  status: "conditional",
} as const;

/** The omission fact of a NOT NULL column with a default: what usability decides. */
const omission = (type: string, sql: string) =>
  column(`CREATE TABLE t (v ${type} NOT NULL DEFAULT ${sql})`).insert.omission;

const policies = ({ insert, update }: SemanticColumn) => ({ insert, update });

const ordinary = (omitted: SemanticColumn["insert"]["omission"], notNull: boolean) => {
  const explicitNull = known(notNull ? "rejected" : "accepted");
  return {
    insert: { allowed: known(true), explicitNull, omission: omitted },
    update: { allowed: known(true), explicitNull },
  };
};

const generatedPolicies = {
  insert: { allowed: known(false), explicitNull: known("rejected"), omission: known("allowed") },
  update: { allowed: known(false), explicitNull: known("rejected") },
};

// ---------------------------------------------------------------------------
// Nullability, defaults and computed.

test("readNullable: NOT NULL and primary keys are false, UNIQUE and generated columns true", () => {
  const facts = columns(
    "CREATE TABLE t (id INTEGER, a INTEGER NOT NULL, b INTEGER, u INTEGER UNIQUE, g INTEGER GENERATED ALWAYS AS (b + 1), k INTEGER, PRIMARY KEY (k))",
  );
  assert.deepEqual(
    facts.map(({ name, readNullable }) => [name, readNullable]),
    [
      ["id", known(true)],
      ["a", known(false)],
      ["b", known(true)],
      ["u", known(true)],
      ["g", known(true)],
      ["k", known(false)],
    ],
  );
  assert.deepEqual(column("CREATE TABLE t (id INTEGER PRIMARY KEY)").readNullable, known(false));
});

test("a primary key of the resolved keys makes a hand-written column NOT NULL", () => {
  const model = table("CREATE TABLE t (id INTEGER)");
  const [id] = resolveTableColumns(model, [{ columns: ["id"], kind: "primary" }]).columns;
  assert.deepEqual(id?.readNullable, known(false));
  assert.deepEqual(id?.insert.omission, known("required"));
});

test("default kinds: none, null, expression, none on a generated column, unknown if malformed", () => {
  const facts = columns(
    "CREATE TABLE t (a INTEGER, b INTEGER DEFAULT NULL, c INTEGER DEFAULT 1, d INTEGER DEFAULT CAST(NULL AS INTEGER), g INTEGER GENERATED ALWAYS AS (NULL))",
  );
  assert.deepEqual(
    facts.map((item) => item.default),
    [known("none"), known("null"), known("expression"), known("expression"), known("none")],
  );
  const model = table("CREATE TABLE t (a INTEGER NOT NULL DEFAULT 1)");
  const [a] = model.columns;
  assert.ok(a);
  const malformed: DatabaseTable = {
    ...model,
    columns: [
      {
        ...a,
        constraints: [
          { kind: "NotNull", properties: {} },
          { kind: "Default", properties: {} },
        ],
      },
    ],
  };
  const [resolved] = resolveTableColumns(malformed, []).columns;
  assert.deepEqual(resolved?.default, unknown);
  assert.deepEqual(resolved?.insert.omission, unknown);
});

test("computed is known(null) without Generated and virtual with it; no identity columns", () => {
  const facts = columns("CREATE TABLE t (a INTEGER, g INTEGER GENERATED ALWAYS AS (a) VIRTUAL)");
  assert.deepEqual(
    facts.map((item) => item.computed),
    [known(null), known({ storage: known("virtual") })],
  );
  assert.deepEqual(
    facts.map((item) => item.identityGeneration),
    [known("none"), known("none")],
  );
});

// ---------------------------------------------------------------------------
// Usable defaults.

test("every literal-table row: usable defaults allow omission, counterparts do not", () => {
  for (const { failing, type, usable } of literalRows) {
    for (const [sql] of usable) {
      assert.deepEqual(omission(type, sql), known("allowed"), `${type} DEFAULT ${sql}`);
    }
    assert.ok(failing.length > 0, type);
    for (const [sql] of failing) {
      assert.deepEqual(omission(type, sql), conditional, `${type} DEFAULT ${sql}`);
    }
  }
  const types = new Set(literalRows.map(({ type }) => type));
  for (const type of ["LIST", "ARRAY", "STRUCT", "MAP"]) {
    const nested = [...types].filter((item) =>
      type === "LIST"
        ? item.endsWith("[]")
        : type === "ARRAY"
          ? /\[\d+\]$/.test(item)
          : item.startsWith(type),
    );
    assert.ok(nested.length > 0, type);
  }
});

test("defaults that store a value the model does not prove are not usable", () => {
  for (const [type, sql] of conservativeDefaults) {
    assert.deepEqual(omission(type, sql), conditional, `${type} DEFAULT ${sql}`);
  }
});

test("literal edge cases follow the literal table", () => {
  const cases: readonly (readonly [string, string, boolean])[] = [
    // Integral numerals, exact decimals, exponents read as DOUBLE.
    ["INTEGER", "1.0", true],
    ["INTEGER", "+7", true],
    ["UTINYINT", "-0", true],
    ["UHUGEINT", "340282366920938463463374607431768211455", true],
    ["DECIMAL(5,2)", "1e2", false],
    ["DECIMAL(5,2)", "999.99", true],
    ["DECIMAL(1,1)", "0.94", true],
    ["DECIMAL(1,1)", "0.95", false],
    [`DECIMAL(38,0)`, `${"9".repeat(38)}.4`, false],
    ["DOUBLE", "1e308", true],
    ["DOUBLE", "2e308", false],
    ["DOUBLE", "1e-310", false],
    ["FLOAT", "1.2e-38", true],
    // Strings.
    ["BLOB", "'é'", false],
    ["BLOB", "'\\'", false],
    ["UUID", "'0123abcd0000000000000000000000001'", false],
    ["ENUM('a', 'b')", "'A'", false],
    ["DATE", "'0000-01-01'", false],
    ["DATE", "'2000-02-29'", true],
    ["DATE", "'1900-02-29'", false],
    ["DATE", "'2020-1-01'", false],
    ["TIME", "'23:59:60'", false],
    ["TIME", "'12:00:00.1234567'", false],
    ["TIME", "'12:00'", false],
    ["TIMESTAMP", "'2020-01-01  00:00:00'", false],
    ["TIMESTAMPTZ", "TIMESTAMP '2020-01-01 00:00:00'", false],
    ["TIMESTAMP", "TIMESTAMP '2020-01-01 00:00:00'", true],
    ["VARCHAR", "TIMESTAMP '2020-01-01 00:00:00'", false],
    ["BOOLEAN", "TRUE", true],
    ["VARCHAR", "-'a'", false],
    ["INTEGER", "-(1)", true],
    ["INTEGER", "1 + 1", false],
    // Nested constructors.
    ["INTEGER[]", "[NULL]", true],
    ["INTEGER[]", "[[1]]", false],
    ["INTEGER[][]", "[[1], [], NULL]", true],
    ["INTEGER[2]", "[]", false],
    ["INTEGER[2]", "[1, 2]", true],
    ['STRUCT("A b" INTEGER)', "{'a B': 1}", true],
    ["STRUCT(x INTEGER)", "{'x': [1]}", false],
    ["STRUCT(x INTEGER)", "[1]", false],
    ["MAP(VARCHAR, INTEGER)", "{'k': 1}", false],
    ["MAP(INTEGER, INTEGER)", "MAP {0: 1, -0: 2}", false],
    ["MAP(INTEGER, INTEGER)", "MAP {1: 1, 1.0: 2}", false],
    ["MAP(DOUBLE, INTEGER)", "MAP {0.1: 1, 0.10000000000000001: 2}", false],
    ["MAP(DOUBLE, INTEGER)", "MAP {0.1: 1, 0.2: 2}", true],
    [
      "MAP(TIMESTAMP, INTEGER)",
      "MAP {'2020-01-01 00:00:00': 1, '2020-01-01 00:00:00.0': 2}",
      false,
    ],
    ["MAP(DATE, INTEGER)", "MAP {DATE '2020-01-01': 1, '2020-01-02': 2}", true],
    ["MAP(INTEGER[], INTEGER)", "MAP {[1]: 1}", false],
    ["MAP(VARCHAR, INTEGER[])", "MAP {'a': [1, NULL], 'b': NULL}", true],
  ];
  for (const [type, sql, usable] of cases) {
    assert.deepEqual(
      omission(type, sql),
      usable ? known("allowed") : conditional,
      `${type} DEFAULT ${sql}`,
    );
  }
});

test("every function-table pair is usable; other functions and forms are not", () => {
  assert.ok(functionPairs.length > 0);
  for (const [type, sql] of functionPairs) {
    assert.deepEqual(omission(type, sql), known("allowed"), `${type} DEFAULT ${sql}`);
  }
  const counterparts: readonly (readonly [string, string])[] = [
    ["DATE", "now()"],
    ["DATE", "LOCALTIMESTAMP"],
    ["TIME", "CURRENT_TIMESTAMP"],
    ["TIMESTAMP", "CURRENT_DATE"],
    ["TIMESTAMP", "now(1)"],
    ["TIMESTAMPTZ", "LOCALTIMESTAMP"],
    ["TIMESTAMPTZ", "CURRENT_TIME"],
    ["UUID", "uuid(1)"],
    ["UUID", "now()"],
    ["VARCHAR", "CURRENT_DATE"],
    ["VARCHAR", "random()"],
    ["INTEGER", "now()"],
    ["TIMESTAMP[]", "[now()]"],
  ];
  for (const [type, sql] of counterparts) {
    assert.deepEqual(omission(type, sql), conditional, `${type} DEFAULT ${sql}`);
  }
  // Function names are folded in the model.
  assert.deepEqual(omission("TIMESTAMP", "NOW()"), known("allowed"));
  assert.deepEqual(omission("TIMESTAMP", "current_timestamp"), known("allowed"));
});

// ---------------------------------------------------------------------------
// Write policies.

test("the write-policy table of Decision 3", () => {
  const facts = columns(
    `CREATE TABLE t (
      g INTEGER GENERATED ALWAYS AS (1),
      a INTEGER,
      b INTEGER DEFAULT 5,
      c INTEGER DEFAULT NULL,
      d INTEGER DEFAULT 'x',
      e INTEGER NOT NULL,
      f INTEGER NOT NULL DEFAULT NULL,
      h INTEGER NOT NULL DEFAULT 5,
      i INTEGER NOT NULL DEFAULT 'x'
    )`,
  );
  assert.deepEqual(facts.map(policies), [
    generatedPolicies,
    ordinary(known("allowed"), false),
    ordinary(known("allowed"), false),
    ordinary(known("allowed"), false),
    ordinary(known("allowed"), false),
    ordinary(known("required"), true),
    ordinary(known("required"), true),
    ordinary(known("allowed"), true),
    ordinary(conditional, true),
  ]);
});

// ---------------------------------------------------------------------------
// Diagnostics.

test("type diagnostics carry the column subject", () => {
  const { diagnostics } = resolve("CREATE TABLE t (a INTEGER, i INTERVAL)");
  assert.deepEqual(
    diagnostics.map(({ code, subjects }) => [code, subjects]),
    [
      [
        "duckdb.type.opaque",
        [{ identity: { key: "i", table: { name: "t", schema: "main" } }, kind: "column" }],
      ],
    ],
  );
});

test("duckdb.column.conflicting-generation on a hand-written model", () => {
  const model = table("CREATE TABLE T (v INTEGER, G INTEGER GENERATED ALWAYS AS (v))");
  const generated = model.columns[1];
  assert.ok(generated);
  const withConstraints = (constraints: DatabaseTable["columns"][number]["constraints"]) =>
    resolveTableColumns(
      { ...model, columns: [model.columns[0]!, { ...generated, constraints }] },
      [],
    );
  const [generation] = generated.constraints ?? [];
  assert.ok(generation);
  const notNull = { kind: "NotNull", properties: {} };
  const defaultOne = {
    kind: "Default",
    properties: { expression: { _tag: "NumericLiteral", value: "1" } },
  };
  const cases = [
    [[notNull, generation], "NotNull"],
    [[generation, defaultOne], "Default"],
    [[notNull, defaultOne, generation], "NotNull and Default"],
  ] as const;
  for (const [constraints, conflicts] of cases) {
    const { columns: facts, diagnostics } = withConstraints(constraints);
    assert.deepEqual(diagnostics, [
      {
        code: "duckdb.column.conflicting-generation",
        message: `Column "main"."T"."G" combines Generated and ${conflicts}, which DuckDB rejects. Keep the generation expression without a NOT NULL constraint or a default.`,
        severity: "error",
        subjects: [
          { identity: { key: "g", table: { name: "t", schema: "main" } }, kind: "column" },
        ],
      },
    ]);
    const [, resolved] = facts;
    assert.ok(resolved);
    assert.deepEqual(resolved.computed, unknown);
    assert.deepEqual(resolved.default, unknown);
    assert.deepEqual(policies(resolved), {
      insert: { allowed: unknown, explicitNull: unknown, omission: unknown },
      update: { allowed: unknown, explicitNull: unknown },
    });
    assert.deepEqual(resolved.identityGeneration, known("none"));
  }
});

test("resolution is stable under JSON restoration of the model", () => {
  const model = table(
    "CREATE TABLE t (a STRUCT(x INTEGER)[] NOT NULL DEFAULT [{'X': 1}], b TIMESTAMP NOT NULL DEFAULT now(), c INTEGER GENERATED ALWAYS AS (1), d MAP(UUID, DATE) DEFAULT MAP {})",
  );
  const restored = JSON.parse(JSON.stringify(model)) as DatabaseTable;
  assert.deepEqual(resolveTableColumns(restored, []), resolveTableColumns(model, []));
  assert.deepEqual(
    resolveTableColumns(restored, []).columns.map((item) => item.insert.omission),
    [known("allowed"), known("allowed"), known("allowed"), known("allowed")],
  );
});
