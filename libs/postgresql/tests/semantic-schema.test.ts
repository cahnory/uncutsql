// The semantic schema of ADR 0005 Decisions 3 and 4: keys, foreign keys across namespaces, views,
// per-relation warnings, and stability under JSON restoration of the model.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type {
  DatabaseSchema,
  DatabaseTable,
  SemanticDiagnostic,
  SemanticRelation,
  SemanticSchemaResolution,
} from "@uncutsql/core";

import { resolveSemanticSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);

const modelOf = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items)));

const resolveModel = (model: DatabaseSchema): SemanticSchemaResolution =>
  Effect.runSync(resolveSemanticSchema(model));

const resolve = (sql: string): SemanticSchemaResolution => resolveModel(modelOf(sql));

const relation = (resolution: SemanticSchemaResolution, name: string, schemaName = "public") => {
  const found = resolution.schema.relations.find(
    ({ identity }) => identity.name === name && identity.schema === schemaName,
  );
  assert.ok(found, `${schemaName}.${name}`);
  return found;
};

const table = (resolution: SemanticSchemaResolution, name: string, schemaName = "public") => {
  const found = relation(resolution, name, schemaName);
  assert.equal(found.kind, "table");
  assert.ok("columns" in found);
  return found as Extract<SemanticRelation, { readonly columns: unknown }>;
};

const codes = (diagnostics: readonly SemanticDiagnostic[]) => diagnostics.map(({ code }) => code);

/** Replace one table of a model, for hand-written models the decoder cannot produce. */
const withTable = (
  model: DatabaseSchema,
  name: string,
  change: (item: DatabaseTable) => DatabaseTable,
): DatabaseSchema => ({
  ...model,
  tables: model.tables.map((item) => (item.name === name ? change(item) : item)),
});

test("keys come from column and table constraints in declaration order, deferrable included", () => {
  const resolution = resolve(`
    CREATE TABLE t (
      a integer PRIMARY KEY,
      b integer UNIQUE,
      c integer,
      d integer,
      e integer UNIQUE DEFERRABLE INITIALLY DEFERRED,
      UNIQUE (d, c),
      CONSTRAINT u UNIQUE NULLS NOT DISTINCT (e, a)
    );
  `);
  assert.deepEqual(table(resolution, "t").keys, [
    { columns: ["a"], kind: "primary" },
    { columns: ["b"], kind: "unique" },
    { columns: ["e"], kind: "unique" },
    { columns: ["d", "c"], kind: "unique" },
    { columns: ["e", "a"], kind: "unique" },
  ]);
  assert.deepEqual(resolution.diagnostics, []);

  const tableKey = resolve("CREATE TABLE t (a integer, b integer, PRIMARY KEY (b, a))");
  assert.deepEqual(table(tableKey, "t").keys, [{ columns: ["b", "a"], kind: "primary" }]);
});

test("only unique, non-partial indexes of plain column names give keys", () => {
  const resolution = resolve(`
    CREATE TABLE t (a integer, b text, c integer);
    CREATE UNIQUE INDEX plain ON t (c, a DESC NULLS LAST);
    CREATE UNIQUE INDEX expression ON t (lower(b));
    CREATE UNIQUE INDEX partial ON t (a) WHERE a > 0;
    CREATE UNIQUE INDEX collated ON t (b COLLATE "C");
    CREATE UNIQUE INDEX qualified ON t ((t.a));
    CREATE INDEX ordinary ON t (b);
  `);
  assert.deepEqual(table(resolution, "t").keys, [{ columns: ["c", "a"], kind: "unique" }]);
});

test("a key naming an undeclared column is dropped", () => {
  const model = withTable(modelOf("CREATE TABLE t (a integer UNIQUE)"), "t", (item) => ({
    ...item,
    constraints: [
      { kind: "PrimaryKey", properties: { columns: ["missing"] } },
      { kind: "Unique", properties: { columns: ["a", "missing"] } },
    ],
  }));
  assert.deepEqual(table(resolveModel(model), "t").keys, [{ columns: ["a"], kind: "unique" }]);
});

test("a foreign key without referenced columns targets the parent primary key", () => {
  const resolution = resolve(`
    CREATE TABLE parent (x integer, y integer, PRIMARY KEY (y, x));
    CREATE TABLE single (id integer PRIMARY KEY);
    CREATE TABLE child (
      p integer REFERENCES single,
      a integer,
      b integer,
      FOREIGN KEY (a, b) REFERENCES parent
    );
  `);
  assert.deepEqual(resolution.diagnostics, []);
  assert.deepEqual(table(resolution, "child").foreignKeys, [
    {
      columns: ["p"],
      target: { columns: ["id"], status: "resolved", table: { name: "single", schema: "public" } },
    },
    {
      columns: ["a", "b"],
      target: {
        columns: ["y", "x"],
        status: "resolved",
        table: { name: "parent", schema: "public" },
      },
    },
  ]);
});

test("referenced columns match a key in any order and keep their declared order", () => {
  const resolution = resolve(`
    CREATE TABLE parent (x integer, y integer, z integer, UNIQUE (x, y));
    CREATE UNIQUE INDEX parent_z ON parent (z);
    CREATE TABLE child (
      a integer,
      b integer,
      c integer REFERENCES parent (z),
      FOREIGN KEY (a, b) REFERENCES parent (y, x)
    );
  `);
  assert.deepEqual(resolution.diagnostics, []);
  assert.deepEqual(table(resolution, "child").foreignKeys, [
    {
      columns: ["c"],
      target: { columns: ["z"], status: "resolved", table: { name: "parent", schema: "public" } },
    },
    {
      columns: ["a", "b"],
      target: {
        columns: ["y", "x"],
        status: "resolved",
        table: { name: "parent", schema: "public" },
      },
    },
  ]);
});

test("cross-namespace targets resolve to their identity and relations outside public warn", () => {
  const resolution = resolve(`
    CREATE SCHEMA billing;
    CREATE TABLE billing.accounts (id integer PRIMARY KEY);
    CREATE TABLE billing.invoices (account integer REFERENCES billing.accounts);
    CREATE TABLE accounts (id integer PRIMARY KEY);
    CREATE TABLE orders (account integer REFERENCES billing.accounts (id), local integer REFERENCES accounts);
  `);
  const billing = { name: "accounts", schema: "billing" };
  assert.deepEqual(table(resolution, "orders").foreignKeys, [
    { columns: ["account"], target: { columns: ["id"], status: "resolved", table: billing } },
    {
      columns: ["local"],
      target: {
        columns: ["id"],
        status: "resolved",
        table: { name: "accounts", schema: "public" },
      },
    },
  ]);
  assert.deepEqual(table(resolution, "invoices", "billing").foreignKeys, [
    { columns: ["account"], target: { columns: ["id"], status: "resolved", table: billing } },
  ]);
  const invoices = table(resolution, "invoices", "billing");
  assert.equal(invoices.name, "invoices");
  assert.deepEqual(invoices.columns[0]?.identity, {
    key: "account",
    table: { name: "invoices", schema: "billing" },
  });
  assert.deepEqual(resolution.diagnostics, [
    {
      code: "postgresql.relation.search-path",
      message: `Generated code addresses "billing"."accounts" by its unqualified name "accounts". Put "billing" on the connection's search_path, or keep relations used by generated code in "public".`,
      severity: "warning",
      subjects: [{ identity: billing, kind: "relation" }],
    },
    {
      code: "postgresql.relation.search-path",
      message: `Generated code addresses "billing"."invoices" by its unqualified name "invoices". Put "billing" on the connection's search_path, or keep relations used by generated code in "public".`,
      severity: "warning",
      subjects: [{ identity: { name: "invoices", schema: "billing" }, kind: "relation" }],
    },
  ]);
});

const foreignKeyProblems = (resolution: SemanticSchemaResolution) =>
  resolution.diagnostics.filter(({ code }) => code.startsWith("postgresql.foreign-key."));

const fkProblems = (sql: string) => foreignKeyProblems(resolve(sql));

test("deferrable keys and partial or expression indexes are ineligible targets", () => {
  const problems = fkProblems(`
    CREATE TABLE deferred_pk (id integer PRIMARY KEY DEFERRABLE);
    CREATE TABLE parent (
      a integer UNIQUE DEFERRABLE,
      b integer,
      c text
    );
    CREATE UNIQUE INDEX partial ON parent (b) WHERE b > 0;
    CREATE UNIQUE INDEX expression ON parent (lower(c));
    CREATE TABLE child (
      d integer REFERENCES deferred_pk,
      e integer REFERENCES deferred_pk (id),
      f integer REFERENCES parent (a),
      g integer REFERENCES parent (b),
      h text REFERENCES parent (c),
      i integer REFERENCES parent
    );
  `);
  assert.deepEqual(codes(problems), Array(6).fill("postgresql.foreign-key.ineligible-target"));
  assert.equal(
    problems[3]?.message,
    `Foreign key on ["g"] referencing "public"."parent" ["b"]. Reference all columns of a parent primary key, a non-deferrable unique constraint or a unique index. The index must be non-partial and use only column names without collations.`,
  );
});

test("a view target is ineligible and the foreign key stays unresolved with its intended target", () => {
  // The dialect refuses a view target, so the model is written by hand.
  const model = modelOf(`
    CREATE TABLE t (id integer PRIMARY KEY);
    CREATE VIEW v AS SELECT id FROM t;
    CREATE TABLE child (a integer REFERENCES t (id));
  `);
  const resolution = resolveModel(
    withTable(model, "child", (child) => ({
      ...child,
      columns: child.columns.map((column) => ({
        ...column,
        constraints: column.constraints!.map((item) => ({
          ...item,
          properties: { ...item.properties, table: "v" },
        })),
      })),
    })),
  );
  const view = { name: "v", schema: "public" };
  assert.deepEqual(table(resolution, "child").foreignKeys, [
    {
      columns: ["a"],
      target: { columnNames: ["id"], name: "v", status: "unresolved", table: view },
    },
  ]);
  const problem = resolution.diagnostics.find(({ code }) => code.startsWith("postgresql.foreign"));
  assert.deepEqual(problem, {
    code: "postgresql.foreign-key.ineligible-target",
    message: `Foreign key on ["a"] referencing "public"."v" ["id"]. Reference a table with an eligible key.`,
    severity: "error",
    subjects: [
      { identity: { name: "child", schema: "public" }, kind: "relation" },
      { identity: view, kind: "relation" },
    ],
  });
});

test("missing targets and missing parent columns are missing-target", () => {
  // The dialect refuses these targets, so they are removed from a valid model.
  const model = modelOf(`
    CREATE SCHEMA app;
    CREATE TABLE parent (id integer PRIMARY KEY, nope integer);
    CREATE TABLE absent (id integer PRIMARY KEY);
    CREATE TABLE app.parent (id integer PRIMARY KEY);
    CREATE TABLE child (
      a integer REFERENCES absent,
      b integer REFERENCES app.parent,
      c integer REFERENCES parent (nope)
    );
  `);
  const kept = model.tables.filter(
    (item) => item.name !== "absent" && item.identity.schema !== "app",
  );
  const problems = foreignKeyProblems(
    resolveModel(
      withTable({ ...model, tables: kept }, "parent", (parent) => ({
        ...parent,
        columns: parent.columns.filter((column) => column.name !== "nope"),
      })),
    ),
  );
  assert.deepEqual(codes(problems), Array(3).fill("postgresql.foreign-key.missing-target"));
  assert.deepEqual(
    problems.map(({ message }) => message),
    [
      `Foreign key on ["a"] referencing "public"."absent". Declare the parent table in that schema or correct its name.`,
      `Foreign key on ["b"] referencing "app"."parent". Declare the parent table in that schema or correct its name.`,
      `Foreign key on ["c"] referencing "public"."parent" ["nope"]. Parent column "nope" is missing. Correct the referenced name or declare that column.`,
    ],
  );
  assert.deepEqual(problems[1]?.subjects[1], {
    identity: { name: "parent", schema: "app" },
    kind: "relation",
  });
});

test("arity mismatches are reported for implicit and explicit targets", () => {
  const problems = fkProblems(`
    CREATE TABLE parent (x integer, y integer, PRIMARY KEY (x, y));
    CREATE TABLE child (
      a integer REFERENCES parent,
      b integer,
      c integer,
      FOREIGN KEY (b, c) REFERENCES parent (x)
    );
  `);
  assert.deepEqual(codes(problems), Array(2).fill("postgresql.foreign-key.arity-mismatch"));
  assert.equal(
    problems[0]?.message,
    `Foreign key on ["a"] referencing "public"."parent". The target has 2 key columns for 1 child columns. Use the same number of columns on both sides.`,
  );
});

test("hand-written models report invalid declarations and ambiguous targets", () => {
  const base = modelOf(`
    CREATE TABLE parent (id integer PRIMARY KEY);
    CREATE TABLE child (a integer, b integer);
  `);
  const fk = (properties: Record<string, unknown>) => ({
    kind: "ForeignKey",
    properties: { schema: "public", table: "parent", ...properties },
  });
  const invalid = withTable(base, "child", (item) => ({
    ...item,
    constraints: [
      fk({ columns: ["undeclared"] }),
      fk({ columns: ["a"], referencedColumns: [] }),
      { kind: "ForeignKey", properties: { columns: ["a"] } },
    ] as DatabaseTable["constraints"],
  }));
  const invalidResolution = resolveModel(invalid);
  assert.deepEqual(
    codes(invalidResolution.diagnostics),
    Array(3).fill("postgresql.foreign-key.invalid-declaration"),
  );
  assert.equal(
    invalidResolution.diagnostics[0]?.message,
    `Foreign key on ["undeclared"] referencing "public"."parent". Use child columns with exactly one declaration each.`,
  );
  assert.deepEqual(invalidResolution.diagnostics[2]?.subjects, [
    { identity: { name: "child", schema: "public" }, kind: "relation" },
  ]);

  const withChildFk = withTable(base, "child", (item) => ({
    ...item,
    constraints: [fk({ columns: ["a"] })] as DatabaseTable["constraints"],
  }));
  const duplicated = { ...withChildFk, tables: [...withChildFk.tables, withChildFk.tables[0]!] };
  const sameAsView = {
    ...withChildFk,
    views: [{ identity: { name: "parent", schema: "public" }, name: "parent", query: null }],
  };
  const twoPrimaryKeys = withTable(withChildFk, "parent", (item) => ({
    ...item,
    constraints: [{ kind: "PrimaryKey", properties: { columns: ["id"] } }],
  }));
  for (const model of [duplicated, sameAsView, twoPrimaryKeys]) {
    const problems = resolveModel(model as DatabaseSchema).diagnostics.filter(({ code }) =>
      code.startsWith("postgresql.foreign-key."),
    );
    assert.deepEqual(codes(problems), ["postgresql.foreign-key.ambiguous-target"]);
  }
});

test("views are unsupported relations with their column names and a warning", () => {
  const resolution = resolve(`
    CREATE TABLE orders (customer_id integer, total numeric);
    CREATE VIEW order_totals (customer, amount) AS SELECT customer_id, total FROM orders;
    CREATE VIEW plain AS SELECT 1;
  `);
  assert.deepEqual(relation(resolution, "order_totals"), {
    columnNames: ["customer", "amount"],
    identity: { name: "order_totals", schema: "public" },
    kind: "view",
    name: "order_totals",
    status: "unsupported",
  });
  assert.equal("columnNames" in relation(resolution, "plain"), false);
  assert.deepEqual(resolution.diagnostics[0], {
    code: "postgresql.view.unsupported",
    message: `View "public"."order_totals" will be omitted by consumers that require resolved relations. Use a table declaration for resolved column facts.`,
    severity: "warning",
    subjects: [{ identity: { name: "order_totals", schema: "public" }, kind: "relation" }],
  });
  assert.deepEqual(codes(resolution.diagnostics), [
    "postgresql.view.unsupported",
    "postgresql.view.unsupported",
  ]);
});

test("column diagnostics carry their column subject", () => {
  const resolution = resolve("CREATE TABLE t (id integer PRIMARY KEY, span interval, tags text[])");
  assert.deepEqual(codes(resolution.diagnostics), [
    "postgresql.type.opaque",
    "postgresql.type.opaque",
  ]);
  assert.deepEqual(resolution.diagnostics[0]?.subjects, [
    { identity: { key: "span", table: { name: "t", schema: "public" } }, kind: "column" },
  ]);
  const t = table(resolution, "t");
  assert.deepEqual(t.columns[0]?.readNullable, { status: "known", value: false });

  const invalid = withTable(modelOf("CREATE TABLE t (c integer)"), "t", (item) => ({
    ...item,
    columns: [{ ...item.columns[0]!, dataType: null }],
  }));
  assert.deepEqual(codes(resolveModel(invalid).diagnostics), ["postgresql.type.invalid"]);
});

const fixtures = new URL("./fixtures/schema/valid/", import.meta.url);

for (const file of globSync("*.sql", { cwd: fixtures }).toSorted()) {
  test(`the resolution of valid/${file} is stable under JSON restoration`, () => {
    const model = modelOf(readFileSync(new URL(file, fixtures), "utf8"));
    const result = resolveModel(model);
    assert.deepEqual(resolveModel(JSON.parse(JSON.stringify(model))), result);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  });
}

test("a foreign key to an external table resolves; externals are not relations", () => {
  const resolution = resolve(`
    DECLARE EXTERNAL TABLE auth.users (id uuid NOT NULL PRIMARY KEY, email text, UNIQUE (email));
    DECLARE EXTERNAL FUNCTION auth.uid() RETURNS uuid STABLE;
    CREATE TABLE profiles (
      id uuid PRIMARY KEY REFERENCES auth.users,
      email text REFERENCES auth.users (email),
      owner uuid NOT NULL DEFAULT auth.uid()
    );
  `);
  assert.deepEqual(resolution.diagnostics, []);
  assert.deepEqual(
    resolution.schema.relations.map(({ name }) => name),
    ["profiles"],
  );
  const users = { name: "users", schema: "auth" };
  const profiles = table(resolution, "profiles");
  assert.deepEqual(profiles.foreignKeys, [
    { columns: ["id"], target: { columns: ["id"], status: "resolved", table: users } },
    { columns: ["email"], target: { columns: ["email"], status: "resolved", table: users } },
  ]);
  // An external function gives no proof of a non-NULL value: the column is only conditionally omittable.
  const owner = profiles.columns.find(({ name }) => name === "owner")!;
  assert.equal(owner.insert.omission.status, "conditional");
});

test("a foreign key to columns that are no key of an external table is ineligible", () => {
  const resolution = resolve(`
    DECLARE EXTERNAL TABLE auth.users (id uuid);
    CREATE TABLE t (a uuid REFERENCES auth.users (id));
  `);
  assert.deepEqual(codes(resolution.diagnostics), ["postgresql.foreign-key.ineligible-target"]);
});

test("comments of tables, views, materialized views and columns resolve into the contract", () => {
  const resolution = resolve(`
    CREATE TABLE accounts (id integer, name text);
    COMMENT ON TABLE accounts IS 'Customer accounts.';
    COMMENT ON COLUMN accounts.name IS 'Display name.';
    CREATE VIEW account_names AS SELECT name FROM accounts;
    COMMENT ON VIEW account_names IS 'Names only.';
    CREATE MATERIALIZED VIEW account_ids AS SELECT id FROM accounts;
    COMMENT ON MATERIALIZED VIEW account_ids IS 'Identifiers only.';
    CREATE TABLE plain (id integer);
  `);
  assert.equal(table(resolution, "accounts").comment, "Customer accounts.");
  assert.deepEqual(
    table(resolution, "accounts").columns.map(({ comment, name }) => [name, comment]),
    [
      ["id", undefined],
      ["name", "Display name."],
    ],
  );
  assert.equal(relation(resolution, "account_names").comment, "Names only.");
  assert.equal(relation(resolution, "account_ids").comment, "Identifiers only.");
  assert.equal("comment" in table(resolution, "plain"), false);
  assert.equal("comment" in relation(resolution, "plain"), false);
});

test("a foreign table resolves to the same semantic schema as a table with its columns (ADR 0073 Decision 9.1)", () => {
  const columns = `(id integer NOT NULL, name text, qty integer NOT NULL DEFAULT 0, note text COLLATE "C")`;
  const plain = resolve(`
    CREATE TABLE items ${columns};
    CREATE TABLE owners (id integer PRIMARY KEY, name text NOT NULL);
    COMMENT ON COLUMN items.name IS 'n';
  `);
  const foreignModel = modelOf(`
    CREATE FOREIGN DATA WRAPPER w;
    CREATE SERVER s FOREIGN DATA WRAPPER w;
    CREATE FOREIGN TABLE items (
      id integer OPTIONS (column_name 'remote_id') NOT NULL,
      name text,
      qty integer NOT NULL DEFAULT 0,
      note text COLLATE "C"
    ) SERVER s OPTIONS (schema_name 'remote', table_name 'things');
    CREATE TABLE owners (id integer PRIMARY KEY, name text NOT NULL);
    COMMENT ON COLUMN items.name IS 'n';
  `);
  const foreignItems = foreignModel.tables.find(({ name }) => name === "items")!;
  assert.deepEqual(foreignItems.options?.["postgresql:server"], { name: "s" });
  assert.ok(foreignItems.options?.["postgresql:options"]);
  const idColumn = foreignItems.columns.find(({ name }) => name === "id")!;
  assert.ok(idColumn.constraints?.some(({ kind }) => kind === "FdwOptions"));
  assert.deepEqual(resolveModel(foreignModel), plain);
});
