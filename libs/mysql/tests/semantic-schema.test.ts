// The semantic schema of ADR 0011 Decisions 3 and 4: keys, foreign keys across databases, views,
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

import { resolveSemanticSchema, schema, toDatabaseSchema, trivia } from "../src/index.ts";

const schemaDocument = document(schema, trivia);

const modelOf = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items)));

const resolveModel = (model: DatabaseSchema): SemanticSchemaResolution =>
  Effect.runSync(resolveSemanticSchema(model));

const resolve = (sql: string): SemanticSchemaResolution => resolveModel(modelOf(sql));

const relation = (resolution: SemanticSchemaResolution, name: string, database?: string) => {
  const found = resolution.schema.relations.find(
    ({ identity }) => identity.name === name && identity.schema === database,
  );
  assert.ok(found, `${database}.${name}`);
  return found;
};

const table = (resolution: SemanticSchemaResolution, name: string, database?: string) => {
  const found = relation(resolution, name, database);
  assert.equal(found.kind, "table");
  assert.ok("columns" in found);
  return found as Extract<SemanticRelation, { readonly columns: unknown }>;
};

const codes = (diagnostics: readonly SemanticDiagnostic[]) => diagnostics.map(({ code }) => code);

/** The diagnostics other than type warnings. */
const relevant = (resolution: SemanticSchemaResolution) =>
  resolution.diagnostics.filter(({ code }) => code !== "mysql.type.opaque");

/** Replace one table of a model, for hand-written models the decoder cannot produce. */
const withTable = (
  model: DatabaseSchema,
  name: string,
  change: (item: DatabaseTable) => DatabaseTable,
): DatabaseSchema => ({
  ...model,
  tables: model.tables.map((item) => (item.name === name ? change(item) : item)),
});

/** Replace the properties of the only foreign key of a table. */
const withForeignKey = (
  model: DatabaseSchema,
  name: string,
  change: (properties: Record<string, unknown>) => Record<string, unknown>,
): DatabaseSchema =>
  withTable(model, name, (item) => ({
    ...item,
    constraints: item.constraints.map((constraint) =>
      constraint.kind === "ForeignKey"
        ? ({ ...constraint, properties: change({ ...constraint.properties }) } as never)
        : constraint,
    ),
  }));

const parents = `
  CREATE TABLE p (
    a INT NOT NULL,
    b INT NOT NULL,
    c VARCHAR(20),
    d INT,
    e INT,
    PRIMARY KEY (a, b),
    UNIQUE KEY u_c (c(5)),
    UNIQUE KEY u_d (d DESC),
    KEY k_e (e)
  );
`;

test("keys come from the primary key and unique column indexes, prefix and DESC included", () => {
  const resolution = resolve(`
    CREATE TABLE t (
      a INT NOT NULL,
      b INT UNIQUE,
      c VARCHAR(20),
      d INT,
      e INT,
      PRIMARY KEY (a),
      UNIQUE KEY u_cd (c(5), d DESC),
      UNIQUE KEY u_f ((e + 1)),
      KEY k_d (d),
      INDEX i_e (e)
    );
  `);
  assert.deepEqual(table(resolution, "t").keys, [
    { columns: ["a"], kind: "primary" },
    { columns: ["b"], kind: "unique" },
    { columns: ["c", "d"], kind: "unique" },
  ]);
  assert.deepEqual(relevant(resolution), []);
});

test("a key that names an undeclared column is dropped", () => {
  const model = withTable(
    modelOf("CREATE TABLE t (a INT PRIMARY KEY, b INT UNIQUE)"),
    "t",
    (t) => ({
      ...t,
      columns: t.columns.filter(({ key }) => key === "b"),
    }),
  );
  assert.deepEqual(table(resolveModel(model), "t").keys, [{ columns: ["b"], kind: "unique" }]);
});

test("a foreign key resolves against the primary key or a unique key in the same order", () => {
  const resolution = resolve(`${parents}
    CREATE TABLE c (
      x INT,
      y INT,
      z INT,
      FOREIGN KEY (x, y) REFERENCES p (a, b),
      FOREIGN KEY (z) REFERENCES p (d)
    );
  `);
  assert.deepEqual(table(resolution, "c").foreignKeys, [
    {
      columns: ["x", "y"],
      target: { columns: ["a", "b"], status: "resolved", table: { name: "p" } },
    },
    { columns: ["z"], target: { columns: ["d"], status: "resolved", table: { name: "p" } } },
  ]);
  assert.deepEqual(relevant(resolution), []);
});

test("permuted, prefix, non-unique and functional targets are ineligible", () => {
  for (const [columns, referenced] of [
    ["x, y", "b, a"],
    ["x", "c"],
    ["x", "e"],
    ["x", "a"],
  ] as const) {
    const resolution = resolve(`${parents}
      CREATE TABLE f (g INT, UNIQUE KEY u_g ((g + 1)));
      CREATE TABLE c (x INT, y INT, FOREIGN KEY (${columns}) REFERENCES p (${referenced}));
    `);
    const [foreignKey] = table(resolution, "c").foreignKeys;
    assert.equal(foreignKey?.target.status, "unresolved", referenced);
    assert.deepEqual(codes(relevant(resolution)), ["mysql.foreign-key.ineligible-target"]);
  }
  const functional = resolve(`
    CREATE TABLE f (g INT, UNIQUE KEY u_g ((g + 1)));
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES f (g));
  `);
  assert.deepEqual(codes(relevant(functional)), ["mysql.foreign-key.ineligible-target"]);

  const [diagnostic] = relevant(
    resolve(`${parents}
    CREATE TABLE c (x INT, y INT, FOREIGN KEY (x, y) REFERENCES p (b, a));
  `),
  );
  assert.deepEqual(diagnostic, {
    code: "mysql.foreign-key.ineligible-target",
    message:
      'Foreign key on ["x","y"] referencing `p` ["b","a"]. Reference, in order, all columns of the parent primary key or of a unique index without prefix or functional parts.',
    severity: "error",
    subjects: [
      { identity: { name: "c" }, kind: "relation" },
      { identity: { name: "p" }, kind: "relation" },
    ],
  });
});

test("a view target is ineligible", () => {
  const model = withForeignKey(
    modelOf(`
      CREATE TABLE p (id INT PRIMARY KEY);
      CREATE VIEW v AS SELECT id FROM p;
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (id));
    `),
    "c",
    (properties) => ({ ...properties, table: "v" }),
  );
  const resolution = resolveModel(model);
  assert.deepEqual(table(resolution, "c").foreignKeys, [
    {
      columns: ["x"],
      target: { columnNames: ["id"], name: "v", status: "unresolved", table: { name: "v" } },
    },
  ]);
  assert.deepEqual(codes(relevant(resolution)), [
    "mysql.foreign-key.ineligible-target",
    "mysql.view.unsupported",
  ]);
});

test("cross-database targets resolve with their schema, and unqualified ones in the child's database", () => {
  const resolution = resolve(`
    CREATE DATABASE billing;
    CREATE TABLE billing.customers (id INT PRIMARY KEY);
    CREATE TABLE billing.invoices (customer INT, FOREIGN KEY (customer) REFERENCES customers (id));
    CREATE TABLE payments (customer INT, FOREIGN KEY (customer) REFERENCES billing.customers (id));
  `);
  const target = {
    columns: ["id"],
    status: "resolved",
    table: { name: "customers", schema: "billing" },
  };
  assert.deepEqual(table(resolution, "invoices", "billing").foreignKeys, [
    { columns: ["customer"], target },
  ]);
  assert.deepEqual(table(resolution, "payments").foreignKeys, [{ columns: ["customer"], target }]);
});

test("a target in the connection's database has no schema", () => {
  const resolution = resolve(`
    CREATE DATABASE billing;
    CREATE TABLE customers (id INT PRIMARY KEY);
    CREATE TABLE billing.customers (id INT PRIMARY KEY);
    CREATE TABLE payments (customer INT, FOREIGN KEY (customer) REFERENCES customers (id));
  `);
  assert.deepEqual(table(resolution, "payments").foreignKeys, [
    {
      columns: ["customer"],
      target: { columns: ["id"], status: "resolved", table: { name: "customers" } },
    },
  ]);
});

test("every mysql.foreign-key code gives an unresolved target with an error", () => {
  const base = modelOf(`
    CREATE DATABASE billing;
    CREATE TABLE billing.p (a INT PRIMARY KEY, b INT);
    CREATE TABLE billing.c (x INT, y INT, FOREIGN KEY (x) REFERENCES p (a));
  `);
  const cases: readonly (readonly [
    string,
    (properties: Record<string, unknown>) => Record<string, unknown>,
  ])[] = [
    ["invalid-declaration", (properties) => ({ ...properties, columns: ["missing"] })],
    ["invalid-declaration", (properties) => ({ ...properties, columns: ["x", "x"] })],
    ["invalid-declaration", (properties) => ({ ...properties, referencedColumns: [] })],
    ["missing-target", (properties) => ({ ...properties, table: "nope" })],
    ["missing-target", (properties) => ({ ...properties, referencedColumns: ["nope"] })],
    ["ineligible-target", (properties) => ({ ...properties, referencedColumns: ["b"] })],
    ["arity-mismatch", (properties) => ({ ...properties, columns: ["x", "y"] })],
  ];
  for (const [code, change] of cases) {
    const resolution = resolveModel(withForeignKey(base, "c", change));
    assert.deepEqual(codes(relevant(resolution)), [
      `mysql.foreign-key.${code}`,
      "mysql.relation.default-database",
      "mysql.relation.default-database",
    ]);
    const [diagnostic] = relevant(resolution);
    assert.equal(diagnostic?.severity, "error");
    const [foreignKey] = table(resolution, "c", "billing").foreignKeys;
    assert.equal(foreignKey?.target.status, "unresolved", code);
  }

  const missing = resolveModel(
    withForeignKey(base, "c", (properties) => ({ ...properties, table: "nope" })),
  );
  assert.deepEqual(relevant(missing)[0], {
    code: "mysql.foreign-key.missing-target",
    message:
      'Foreign key on ["x"] referencing `billing`.`nope` ["a"]. Declare the parent table in that database or correct its name.',
    severity: "error",
    subjects: [
      { identity: { name: "c", schema: "billing" }, kind: "relation" },
      { identity: { name: "nope", schema: "billing" }, kind: "relation" },
    ],
  });
  assert.deepEqual(table(missing, "c", "billing").foreignKeys, [
    {
      columns: ["x"],
      target: {
        columnNames: ["a"],
        name: "nope",
        status: "unresolved",
        table: { name: "nope", schema: "billing" },
      },
    },
  ]);

  // A foreign key without a parent table name has no target at all.
  const invalid = resolveModel(
    withForeignKey(base, "c", ({ table: _, ...properties }) => properties),
  );
  assert.equal(relevant(invalid)[0]?.code, "mysql.foreign-key.invalid-declaration");
  assert.deepEqual(table(invalid, "c", "billing").foreignKeys, []);

  // Two relations with one identity, possible only in a hand-written model.
  const duplicated = { ...base, tables: [base.tables[0]!, ...base.tables] };
  assert.equal(relevant(resolveModel(duplicated))[0]?.code, "mysql.foreign-key.ambiguous-target");
  const shadowed = withForeignKey(
    modelOf(`
      CREATE TABLE p (a INT PRIMARY KEY);
      CREATE VIEW v AS SELECT a FROM p;
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (a));
    `),
    "c",
    (properties) => properties,
  );
  const ambiguous = resolveModel({
    ...shadowed,
    views: (shadowed.views ?? []).map((view) => ({ ...view, identity: { name: "p" }, name: "p" })),
  });
  assert.equal(relevant(ambiguous)[0]?.code, "mysql.foreign-key.ambiguous-target");
});

test("nothing is derived from the implicit foreign-key index or its name", () => {
  const resolution = resolve(`
    CREATE TABLE p (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY fk_x (x) REFERENCES p (id));
    CREATE TABLE g (y INT, FOREIGN KEY (y) REFERENCES c (x));
  `);
  assert.deepEqual(table(resolution, "c").keys, []);
  assert.deepEqual(codes(relevant(resolution)), ["mysql.foreign-key.ineligible-target"]);
});

test("a qualified relation gets the default-database warning, an unqualified one none", () => {
  const resolution = resolve(`
    CREATE DATABASE billing;
    CREATE TABLE billing.invoices (id INT PRIMARY KEY);
    CREATE TABLE payments (id INT PRIMARY KEY);
  `);
  assert.deepEqual(relevant(resolution), [
    {
      code: "mysql.relation.default-database",
      message:
        "Generated code addresses `billing`.`invoices` by its unqualified name `invoices`, which MySQL resolves in the connection's default database. Connect with `billing` as the default database, or keep relations used by generated code unqualified.",
      severity: "warning",
      subjects: [{ identity: { name: "invoices", schema: "billing" }, kind: "relation" }],
    },
  ]);
});

test("views are unsupported relations with their column names and a warning", () => {
  const resolution = resolve(`
    CREATE TABLE orders (id INT PRIMARY KEY, amount INT);
    CREATE VIEW order_totals (total) AS SELECT SUM(amount) AS s FROM orders;
    CREATE VIEW plain AS SELECT id FROM orders;
  `);
  assert.deepEqual(relation(resolution, "order_totals"), {
    columnNames: ["total"],
    identity: { name: "order_totals" },
    kind: "view",
    name: "order_totals",
    status: "unsupported",
  });
  assert.deepEqual(relation(resolution, "plain"), {
    identity: { name: "plain" },
    kind: "view",
    name: "plain",
    status: "unsupported",
  });
  assert.deepEqual(relevant(resolution)[0], {
    code: "mysql.view.unsupported",
    message:
      "View `order_totals` will be omitted by consumers that require resolved relations. Use a table declaration for resolved column facts.",
    severity: "warning",
    subjects: [{ identity: { name: "order_totals" }, kind: "relation" }],
  });
  assert.deepEqual(codes(relevant(resolution)), [
    "mysql.view.unsupported",
    "mysql.view.unsupported",
  ]);
});

const fixtures = new URL("./fixtures/schema/valid/", import.meta.url);

for (const file of globSync("*.sql", { cwd: fixtures }).toSorted()) {
  test(`the resolution of valid/${file} is stable under JSON restoration`, () => {
    const model = modelOf(readFileSync(new URL(file, fixtures), "utf8"));
    const result = resolveModel(model);
    assert.deepEqual(
      result.diagnostics.filter(({ severity }) => severity === "error"),
      [],
    );
    assert.deepEqual(resolveModel(JSON.parse(JSON.stringify(model))), result);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  });
}
