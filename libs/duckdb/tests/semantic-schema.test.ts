// Keys, foreign keys, relations and views of ADR 0015 Decision 4, from SQL through
// toDatabaseSchema, and on hand-written models for declarations the model refuses.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type {
  Constraint,
  DatabaseSchema,
  DatabaseTable,
  SemanticDiagnostic,
  SemanticRelation,
  SemanticSchemaResolution,
} from "@uncutsql/core";

import { resolveSemanticSchema, schema, toDatabaseSchema } from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const text = document(schema, trivia);

const model = (sql: string): DatabaseSchema =>
  Effect.runSync(toDatabaseSchema(Effect.runSync(text.decode(sql)) as readonly Statement[]));

const resolveModel = (value: DatabaseSchema): SemanticSchemaResolution =>
  Effect.runSync(resolveSemanticSchema(value));

const resolve = (sql: string): SemanticSchemaResolution => resolveModel(model(sql));

const relation = (resolution: SemanticSchemaResolution, name: string) => {
  const found = resolution.schema.relations.find((item) => item.name === name);
  assert.ok(found, name);
  return found as Extract<SemanticRelation, { readonly status: "resolved" }>;
};

const codes = (resolution: SemanticSchemaResolution) =>
  resolution.diagnostics.map(({ code }) => code);

/** A model with the constraints of one table replaced. */
const withConstraints = (
  value: DatabaseSchema,
  name: string,
  constraints: (current: readonly Constraint[]) => readonly Constraint[],
): DatabaseSchema => ({
  ...value,
  tables: value.tables.map((table): DatabaseTable =>
    table.name === name ? { ...table, constraints: constraints(table.constraints ?? []) } : table,
  ),
});

const foreignKey = (
  columns: readonly string[],
  table: string,
  referencedColumns: readonly string[],
  schemaName = "main",
): Constraint => ({
  kind: "ForeignKey",
  properties: {
    columns: [...columns],
    referencedColumns: [...referencedColumns],
    schema: schemaName,
    table,
  },
});

const main = (name: string) => ({ name, schema: "main" });

test("keys come from the primary key, unique constraints and unique column-only indexes, in model order", () => {
  const resolution = resolve(`
    CREATE TABLE t (a INTEGER, b INTEGER, c INTEGER, d INTEGER, UNIQUE (c, b), PRIMARY KEY (a));
    CREATE UNIQUE INDEX td ON t (d);
    CREATE UNIQUE INDEX te ON t ((d + 1));
    CREATE INDEX tf ON t (b);
  `);
  assert.deepEqual(relation(resolution, "t").keys, [
    { columns: ["c", "b"], kind: "unique" },
    { columns: ["a"], kind: "primary" },
    { columns: ["d"], kind: "unique" },
  ]);
  assert.deepEqual(resolution.diagnostics, []);
});

test("a column-level PRIMARY KEY or UNIQUE is a key, and folded names are the columns", () => {
  const resolution = resolve('CREATE TABLE t ("Id" INTEGER PRIMARY KEY, Code VARCHAR UNIQUE)');
  assert.deepEqual(relation(resolution, "t").keys, [
    { columns: ["id"], kind: "primary" },
    { columns: ["code"], kind: "unique" },
  ]);
});

test("a unique index over a generated column is a key", () => {
  const resolution = resolve(
    "CREATE TABLE g (v INTEGER, g INTEGER GENERATED ALWAYS AS (v + 1)); CREATE UNIQUE INDEX gi ON g (g);",
  );
  assert.deepEqual(relation(resolution, "g").keys, [{ columns: ["g"], kind: "unique" }]);
  assert.deepEqual(resolution.diagnostics, []);
});

test("a key that names an undeclared column is dropped without a diagnostic", () => {
  const value = withConstraints(model("CREATE TABLE t (a INTEGER)"), "t", () => [
    { kind: "Unique", properties: { columns: ["missing"] } },
  ]);
  const resolution = resolveModel(value);
  assert.deepEqual(relation(resolution, "t").keys, []);
  assert.deepEqual(resolution.diagnostics, []);
});

test("duckdb.key.unsupported-column: a key over a nested-type column is dropped", () => {
  const resolution = resolve(`
    CREATE TABLE t (id INTEGER, tags VARCHAR[], s STRUCT(a INTEGER), PRIMARY KEY (tags));
    CREATE UNIQUE INDEX ts ON t (id, s);
  `);
  assert.deepEqual(relation(resolution, "t").keys, []);
  const subject = (key: string) => [{ identity: { key, table: main("t") }, kind: "column" }];
  assert.deepEqual(resolution.diagnostics, [
    {
      code: "duckdb.key.unsupported-column",
      message:
        'Column "main"."t"."tags" of type VARCHAR[] cannot be part of a DuckDB key or index. Remove it from the key.',
      severity: "error",
      subjects: subject("tags"),
    },
    {
      code: "duckdb.key.unsupported-column",
      message:
        'Column "main"."t"."s" of type STRUCT(a INTEGER) cannot be part of a DuckDB key or index. Remove it from the key.',
      severity: "error",
      subjects: subject("s"),
    },
  ]);
});

test("duckdb.key.unsupported-column: a primary key or unique constraint over a generated column is dropped", () => {
  const resolution = resolve(
    "CREATE TABLE g (v INTEGER, g INTEGER GENERATED ALWAYS AS (v), PRIMARY KEY (g), UNIQUE (v, g))",
  );
  assert.deepEqual(relation(resolution, "g").keys, []);
  const message =
    'Generated column "main"."g"."g" cannot be part of a DuckDB primary key, unique constraint or foreign key. Remove it from the key.';
  assert.deepEqual(
    resolution.diagnostics.map(({ code, message, severity }) => ({ code, message, severity })),
    [
      { code: "duckdb.key.unsupported-column", message, severity: "error" },
      { code: "duckdb.key.unsupported-column", message, severity: "error" },
      // The model marks primary-key columns NotNull, which a generated column cannot be.
      {
        code: "duckdb.column.conflicting-generation",
        message:
          'Column "main"."g"."g" combines Generated and NotNull, which DuckDB rejects. Keep the generation expression without a NOT NULL constraint or a default.',
        severity: "error",
      },
    ],
  );
});

test("foreign keys resolve against the primary key or a unique constraint, self-reference included", () => {
  const resolution = resolve(`
    CREATE TABLE p (id INTEGER PRIMARY KEY, a INTEGER, b VARCHAR, UNIQUE (a, b));
    CREATE TABLE c (id INTEGER, pa INTEGER, pb VARCHAR, parent INTEGER,
      FOREIGN KEY (id) REFERENCES p,
      FOREIGN KEY (pa, pb) REFERENCES p (a, b),
      FOREIGN KEY (parent) REFERENCES c (id),
      PRIMARY KEY (id));
  `);
  assert.deepEqual(resolution.diagnostics, []);
  assert.deepEqual(relation(resolution, "c").foreignKeys, [
    { columns: ["id"], target: { columns: ["id"], status: "resolved", table: main("p") } },
    {
      columns: ["pa", "pb"],
      target: { columns: ["a", "b"], status: "resolved", table: main("p") },
    },
    { columns: ["parent"], target: { columns: ["id"], status: "resolved", table: main("c") } },
  ]);
});

/** The single diagnostic and the unresolved foreign key of table `c`. */
const unresolvedOf = (resolution: SemanticSchemaResolution) => {
  assert.equal(resolution.diagnostics.length, 1, JSON.stringify(resolution.diagnostics));
  const [diagnostic] = resolution.diagnostics as readonly SemanticDiagnostic[];
  const [foreign] = relation(resolution, "c").foreignKeys;
  assert.ok(foreign);
  assert.equal(foreign.target.status, "unresolved");
  return { diagnostic: diagnostic!, foreign };
};

test("duckdb.foreign-key.ineligible-target: a permuted reference to a composite primary key", () => {
  const { diagnostic, foreign } = unresolvedOf(
    resolve(`
      CREATE TABLE p (a INTEGER, b INTEGER, PRIMARY KEY (a, b));
      CREATE TABLE c (x INTEGER, y INTEGER, FOREIGN KEY (x, y) REFERENCES p (b, a));
    `),
  );
  assert.deepEqual(diagnostic, {
    code: "duckdb.foreign-key.ineligible-target",
    message:
      'Foreign key on ["x","y"] referencing "main"."p" ["b","a"]. Reference, in order, all columns of the parent primary key or of a parent unique constraint. A unique index alone is not eligible.',
    severity: "error",
    subjects: [
      { identity: main("c"), kind: "relation" },
      { identity: main("p"), kind: "relation" },
    ],
  });
  assert.deepEqual(foreign, {
    columns: ["x", "y"],
    target: { columnNames: ["b", "a"], name: "p", status: "unresolved", table: main("p") },
  });
});

test("duckdb.foreign-key.ineligible-target: a unique index alone, a dropped key and a view", () => {
  const base = model(`
    CREATE TABLE p (a INTEGER, g INTEGER GENERATED ALWAYS AS (a), PRIMARY KEY (g));
    CREATE UNIQUE INDEX pa ON p (a);
    CREATE VIEW v AS SELECT a FROM p;
    CREATE TABLE c (x INTEGER);
  `);
  for (const [table, column] of [
    ["p", "a"],
    ["v", "a"],
  ] as const) {
    const resolution = resolveModel(
      withConstraints(base, "c", () => [foreignKey(["x"], table, [column])]),
    );
    const diagnostics = resolution.diagnostics.filter(
      ({ code }) => code === "duckdb.foreign-key.ineligible-target",
    );
    assert.equal(diagnostics.length, 1, table);
  }
  const generated = resolveModel(withConstraints(base, "c", () => [foreignKey(["x"], "p", ["g"])]));
  assert.ok(codes(generated).includes("duckdb.foreign-key.ineligible-target"));
});

test("duckdb.foreign-key.type-mismatch: INTEGER referencing BIGINT", () => {
  const { diagnostic } = unresolvedOf(
    resolve(`
      CREATE TABLE p (id BIGINT PRIMARY KEY);
      CREATE TABLE c (p INTEGER REFERENCES p (id));
    `),
  );
  assert.equal(diagnostic.code, "duckdb.foreign-key.type-mismatch");
  assert.equal(
    diagnostic.message,
    'Foreign key on ["p"] referencing "main"."p" ["id"]. Child column "p" has type INTEGER and parent column "id" has type BIGINT. Declare both columns with the same type.',
  );
});

test("equal types compare structurally: DECIMAL and VARCHAR[] spellings", () => {
  const resolution = resolve(`
    CREATE TABLE p (d NUMERIC(10, 2) PRIMARY KEY);
    CREATE TABLE c (d DECIMAL(10,2) REFERENCES p (d));
  `);
  assert.deepEqual(resolution.diagnostics, []);
});

test("duckdb.foreign-key.arity-mismatch", () => {
  const value = withConstraints(
    model("CREATE TABLE p (a INTEGER, b INTEGER, PRIMARY KEY (a, b)); CREATE TABLE c (x INTEGER);"),
    "c",
    () => [foreignKey(["x"], "p", ["a", "b"])],
  );
  const { diagnostic } = unresolvedOf(resolveModel(value));
  assert.equal(diagnostic.code, "duckdb.foreign-key.arity-mismatch");
  assert.match(diagnostic.message, /The target has 2 key columns for 1 child columns\./);
});

test("duckdb.foreign-key.missing-target: a missing table and a missing parent column", () => {
  const base = model("CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (x INTEGER);");
  const table = unresolvedOf(
    resolveModel(withConstraints(base, "c", () => [foreignKey(["x"], "q", ["id"])])),
  );
  assert.equal(table.diagnostic.code, "duckdb.foreign-key.missing-target");
  assert.equal(
    table.diagnostic.message,
    'Foreign key on ["x"] referencing "main"."q" ["id"]. Declare the parent table in that schema or correct its name.',
  );
  const column = unresolvedOf(
    resolveModel(withConstraints(base, "c", () => [foreignKey(["x"], "p", ["nope"])])),
  );
  assert.equal(column.diagnostic.code, "duckdb.foreign-key.missing-target");
});

test("duckdb.foreign-key.ambiguous-target: a table and a view of one name, or a duplicate table", () => {
  const base = model("CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (x INTEGER);");
  const withView: DatabaseSchema = {
    ...withConstraints(base, "c", () => [foreignKey(["x"], "p", ["id"])]),
    views: [{ identity: main("p"), name: "p", query: null }],
  };
  const view = resolveModel(withView);
  assert.ok(codes(view).includes("duckdb.foreign-key.ambiguous-target"));
  const duplicate = withConstraints(base, "c", () => [foreignKey(["x"], "p", ["id"])]);
  const doubled = resolveModel({
    ...duplicate,
    tables: [duplicate.tables[0]!, ...duplicate.tables],
  });
  assert.ok(codes(doubled).includes("duckdb.foreign-key.ambiguous-target"));
});

test("duckdb.foreign-key.invalid-declaration: repeated or undeclared child columns, no parent columns, another schema", () => {
  const base = model("CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (x INTEGER);");
  for (const constraint of [
    foreignKey(["x", "x"], "p", ["id", "id"]),
    foreignKey(["y"], "p", ["id"]),
    { kind: "ForeignKey", properties: { columns: ["x"], schema: "main", table: "p" } },
  ]) {
    const { diagnostic } = unresolvedOf(
      resolveModel(withConstraints(base, "c", () => [constraint])),
    );
    assert.equal(diagnostic.code, "duckdb.foreign-key.invalid-declaration");
  }
  for (const constraint of [
    foreignKey(["x"], "p", ["id"], "other"),
    { kind: "ForeignKey", properties: { columns: ["x"], schema: "main" } },
  ]) {
    const resolution = resolveModel(withConstraints(base, "c", () => [constraint]));
    assert.deepEqual(codes(resolution), ["duckdb.foreign-key.invalid-declaration"]);
    assert.deepEqual(relation(resolution, "c").foreignKeys, []);
  }
});

test("duckdb.key.unsupported-column: a foreign key from a generated column is dropped", () => {
  const resolution = resolve(`
    CREATE TABLE p (id INTEGER PRIMARY KEY);
    CREATE TABLE c (v INTEGER, g INTEGER GENERATED ALWAYS AS (v), FOREIGN KEY (g) REFERENCES p (id));
  `);
  assert.deepEqual(relation(resolution, "c").foreignKeys, []);
  assert.deepEqual(codes(resolution), ["duckdb.key.unsupported-column"]);
  assert.deepEqual(resolution.diagnostics[0]?.subjects, [
    { identity: { key: "g", table: main("c") }, kind: "column" },
  ]);
});

test("duckdb.relation.search-path: a relation outside main", () => {
  const resolution = resolve(`
    CREATE SCHEMA analytics;
    CREATE TABLE analytics.events (id INTEGER);
    CREATE TABLE t (id INTEGER);
  `);
  assert.deepEqual(resolution.diagnostics, [
    {
      code: "duckdb.relation.search-path",
      message:
        'Generated code addresses "analytics"."events" by its unqualified name "events", which DuckDB resolves only in schema main. Keep relations used by generated code in main.',
      severity: "warning",
      subjects: [{ identity: { name: "events", schema: "analytics" }, kind: "relation" }],
    },
  ]);
});

test("duckdb.view.unsupported: a view is unsupported with its column names", () => {
  const resolution = resolve(
    "CREATE TABLE t (a INTEGER); CREATE VIEW v (x, y) AS SELECT a, a FROM t; CREATE VIEW w AS SELECT a FROM t;",
  );
  assert.deepEqual(relation(resolution, "t").status, "resolved");
  assert.deepEqual(resolution.schema.relations.slice(1), [
    {
      columnNames: ["x", "y"],
      identity: main("v"),
      kind: "view",
      name: "v",
      status: "unsupported",
    },
    { identity: main("w"), kind: "view", name: "w", status: "unsupported" },
  ]);
  assert.deepEqual(resolution.diagnostics[0], {
    code: "duckdb.view.unsupported",
    message:
      'View "main"."v" will be omitted by consumers that require resolved relations. Use a table declaration for resolved column facts.',
    severity: "warning",
    subjects: [{ identity: main("v"), kind: "relation" }],
  });
  assert.deepEqual(codes(resolution), ["duckdb.view.unsupported", "duckdb.view.unsupported"]);
});

test("a resolved table carries column facts with primary-key columns NOT NULL", () => {
  const table = relation(resolve("CREATE TABLE t (id INTEGER PRIMARY KEY, n VARCHAR)"), "t");
  assert.deepEqual(
    table.columns.map(({ name, readNullable }) => [name, readNullable]),
    [
      ["id", { status: "known", value: false }],
      ["n", { status: "known", value: true }],
    ],
  );
  assert.equal(table.kind, "table");
});

test("resolution is stable under JSON restoration of the model", () => {
  const value = model(`
    CREATE SCHEMA analytics;
    CREATE TABLE analytics.events (id BIGINT PRIMARY KEY, tags VARCHAR[], UNIQUE (tags));
    CREATE TABLE p (a INTEGER, b DECIMAL(10, 2), m MAP(VARCHAR, INTEGER), PRIMARY KEY (a, b), UNIQUE (a));
    CREATE UNIQUE INDEX pm ON p (a);
    CREATE TABLE c (x INTEGER, y DECIMAL(10, 2), z BIGINT,
      FOREIGN KEY (x, y) REFERENCES p (a, b), FOREIGN KEY (y, x) REFERENCES p (b, a),
      FOREIGN KEY (z) REFERENCES p (a));
    CREATE VIEW v AS SELECT x FROM c;
  `);
  const restored = JSON.parse(JSON.stringify(value)) as DatabaseSchema;
  const original = resolveModel(value);
  assert.deepEqual(codes(original), [
    "duckdb.key.unsupported-column",
    "duckdb.foreign-key.ineligible-target",
    "duckdb.foreign-key.type-mismatch",
    "duckdb.relation.search-path",
    "duckdb.view.unsupported",
  ]);
  assert.deepEqual(resolveModel(restored), original);
  assert.deepEqual(JSON.parse(JSON.stringify(original)), original);
});
