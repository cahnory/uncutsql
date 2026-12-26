// The physical constraint set and the canonical model of ADR 0010 (Decision 1, "Physical
// constraint set", and Decision 7, "Live introspection", item 1): charset completion, column
// reduction, resolved names, ordering and stability under JSON restoration.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  physicalTable,
  schema,
  toDatabaseSchema,
  trivia,
} from "../src/index.ts";

const schemaDocument = document(schema, trivia);

const modelOf = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items)));

const defaults = {
  connection: { charset: "latin1", collation: "latin1_swedish_ci" },
  server: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
};

const canonicalOf = (sql: string): DatabaseSchema =>
  Effect.runSync(canonicalDatabaseSchema(modelOf(sql), defaults));

const pair = (charset: string, collation: string) => ({
  "mysql:charset": charset,
  "mysql:collation": collation,
});

test("charsets are completed from the server and connection defaults", () => {
  const model = canonicalOf(`CREATE DATABASE d; CREATE DATABASE e CHARACTER SET ascii;
    CREATE TABLE d.t (a VARCHAR(3), b INT);
    CREATE TABLE e.t (a TEXT);
    CREATE TABLE u (a CHAR(2), b VARCHAR(3) COLLATE utf8mb4_bin);
    CREATE TABLE v (a ENUM('x')) COLLATE latin1_bin`);
  assert.deepEqual(
    model.namespaces!.map((namespace) => [namespace.name, namespace.options]),
    [
      ["d", pair("utf8mb4", "utf8mb4_0900_ai_ci")],
      ["e", pair("ascii", "ascii_general_ci")],
    ],
  );
  const tables = Object.fromEntries(
    model.tables.map((table) => [`${table.identity.schema ?? ""}.${table.name}`, table]),
  );
  assert.deepEqual(tables[".u"]!.options, pair("latin1", "latin1_swedish_ci"));
  assert.deepEqual(
    tables[".u"]!.columns.map((column) => column.dataType),
    [
      {
        charset: "latin1",
        collation: "latin1_swedish_ci",
        length: 2,
        name: "char",
      },
      {
        charset: "utf8mb4",
        collation: "utf8mb4_bin",
        length: 3,
        name: "varchar",
      },
    ],
  );
  assert.deepEqual(tables[".v"]!.options, pair("latin1", "latin1_bin"));
  assert.deepEqual(tables["d.t"]!.options, pair("utf8mb4", "utf8mb4_0900_ai_ci"));
  assert.deepEqual(
    tables["d.t"]!.columns.map((column) => column.dataType),
    [
      {
        charset: "utf8mb4",
        collation: "utf8mb4_0900_ai_ci",
        length: 3,
        name: "varchar",
      },
      { name: "int" },
    ],
  );
  assert.deepEqual(tables["e.t"]!.columns[0]!.dataType, {
    charset: "ascii",
    collation: "ascii_general_ci",
    name: "text",
  });
  // A declared default and an omitted one are the same server state.
  assert.deepEqual(
    canonicalOf("CREATE TABLE u (a CHAR(2))"),
    canonicalOf("CREATE TABLE u (a CHAR(2) CHARACTER SET latin1) CHARSET latin1"),
  );
  assert.deepEqual(
    canonicalOf("CREATE DATABASE d; CREATE TABLE d.t (a TEXT)"),
    canonicalOf("CREATE DATABASE d CHARACTER SET utf8mb4; CREATE TABLE d.t (a TEXT)"),
  );
});

test("namespaces, tables and views are sorted; columns keep their order", () => {
  const model = canonicalOf(`CREATE DATABASE z; CREATE DATABASE a;
    CREATE TABLE z.b (y INT, x INT); CREATE TABLE a.b (x INT); CREATE TABLE c (x INT);
    CREATE VIEW z.v AS SELECT x FROM z.b; CREATE VIEW c2 AS SELECT x FROM c`);
  assert.deepEqual(
    model.namespaces!.map((item) => item.name),
    ["a", "z"],
  );
  assert.deepEqual(
    model.tables.map((table) => [table.identity.schema ?? null, table.name]),
    [
      [null, "c"],
      ["a", "b"],
      ["z", "b"],
    ],
  );
  assert.deepEqual(
    model.tables[2]!.columns.map((column) => column.name),
    ["y", "x"],
  );
  assert.deepEqual(model.views, [
    { identity: { name: "c2" }, name: "c2", query: null },
    { identity: { name: "v", schema: "z" }, name: "v", query: null },
  ]);
});

test("columns keep their type, NotNull, default form, OnUpdate, AutoIncrement and storage", () => {
  const [table] = canonicalOf(`CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY,
    a INT DEFAULT 1 CHECK (a > 0), b DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    ON UPDATE CURRENT_TIMESTAMP(3), c INT DEFAULT (a + 1), d INT AS (a * 2) STORED NOT NULL,
    e INT NULL)`).tables;
  assert.deepEqual(
    table!.columns.map((column) => [column.name, column.constraints]),
    [
      [
        "id",
        [
          { kind: "NotNull", properties: {} },
          { kind: "AutoIncrement", properties: {} },
        ],
      ],
      ["a", [{ kind: "Default", properties: { literal: null } }]],
      [
        "b",
        [
          { kind: "NotNull", properties: {} },
          { kind: "Default", properties: { now: 3 } },
          { kind: "OnUpdate", properties: { now: 3 } },
        ],
      ],
      ["c", [{ kind: "Default", properties: { expression: null } }]],
      [
        "d",
        [
          { kind: "Generated", properties: { storage: "STORED" } },
          { kind: "NotNull", properties: {} },
        ],
      ],
      ["e", []],
    ],
  );
  // NOT NULL implied by the primary key is added even when the model omits it.
  const model = modelOf("CREATE TABLE t (id INT PRIMARY KEY)");
  const bare = {
    ...model,
    tables: model.tables.map((item) => ({
      ...item,
      columns: item.columns.map((column) => ({ ...column, constraints: [] })),
    })),
  };
  assert.deepEqual(
    Effect.runSync(canonicalDatabaseSchema(bare, defaults)),
    Effect.runSync(canonicalDatabaseSchema(model, defaults)),
  );
});

test("an explicit DEFAULT NULL has no Default; other default forms are kept", () => {
  const [nullable] = canonicalOf("CREATE TABLE t (c DATETIME DEFAULT NULL)").tables;
  const [omitted] = canonicalOf("CREATE TABLE t (c DATETIME)").tables;
  assert.deepEqual(nullable!.columns, omitted!.columns);
  assert.deepEqual(nullable!.columns[0]!.constraints, []);
  const [table] = canonicalOf(`CREATE TABLE t (a INT DEFAULT 0, b VARCHAR(3) DEFAULT 'x',
    c DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3), d INT DEFAULT (a + 1), e INT DEFAULT NULL)`).tables;
  assert.deepEqual(
    table!.columns.map((column) => column.constraints),
    [
      [{ kind: "Default", properties: { literal: null } }],
      [{ kind: "Default", properties: { literal: null } }],
      [{ kind: "Default", properties: { now: 3 } }],
      [{ kind: "Default", properties: { expression: null } }],
      [],
    ],
  );
});

test("constraints are the physical set with resolved names, NO ACTION and reduced checks", () => {
  const sql = `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
    CREATE TABLE t (a INT CHECK (a > 0), b INT, CONSTRAINT z CHECK (b > 0),
      FOREIGN KEY ix (b) REFERENCES p (id) ON DELETE CASCADE,
      CONSTRAINT fk FOREIGN KEY (a, b) REFERENCES p (id, k), INDEX ib ((b + 1) DESC, a))`;
  const t = canonicalOf(sql).tables.find((table) => table.name === "t")!;
  assert.deepEqual(t.constraints, [
    {
      kind: "ForeignKey",
      properties: {
        columns: ["a", "b"],
        name: "fk",
        onDelete: "NO ACTION",
        onUpdate: "NO ACTION",
        referencedColumns: ["id", "k"],
        table: "p",
      },
    },
    { kind: "Check", properties: { name: "t_chk_1" } },
    {
      kind: "ForeignKey",
      properties: {
        columns: ["b"],
        name: "t_ibfk_1",
        onDelete: "CASCADE",
        onUpdate: "NO ACTION",
        referencedColumns: ["id"],
        table: "p",
      },
    },
    { kind: "Check", properties: { name: "z" } },
  ]);
  assert.deepEqual(
    t.indexes!.map((index) => [index.name, index.terms]),
    [
      ["fk", [{ column: "a" }, { column: "b" }]],
      ["ib", [{ expression: null, order: "DESC" }, { column: "a" }]],
      // The supporting index of `FOREIGN KEY ix (b)`: the expression term does not cover it.
      ["ix", [{ column: "b" }]],
    ],
  );
  const p = canonicalOf(sql).tables.find((table) => table.name === "p")!;
  assert.deepEqual(p.constraints, [
    {
      kind: "PrimaryKey",
      properties: { name: "PRIMARY", parts: [{ column: "id" }] },
    },
  ]);
  // The physical set keeps check expressions and the declared order of nothing else.
  const physical = physicalTable(modelOf(sql).tables[1]!);
  assert.deepEqual(
    physical.constraints.map((item) => item.properties["name"]),
    ["fk", "t_chk_1", "t_ibfk_1", "z"],
  );
  assert.ok(
    physical.constraints.every((item) => item.kind !== "Check" || item.properties["expression"]),
  );
});

test("equal schemas written differently have equal canonical forms", () => {
  assert.deepEqual(
    canonicalOf(`CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE t (a INT NOT NULL, b INT CHECK (b > 0), UNIQUE (a),
        FOREIGN KEY (b) REFERENCES p (id) ON DELETE NO ACTION)`),
    canonicalOf(`CREATE TABLE p (id INT, PRIMARY KEY (id));
      CREATE TABLE t (a INT NOT NULL, b INT, CHECK (b < 0), FOREIGN KEY (b) REFERENCES p (id),
        INDEX b (b));
      CREATE UNIQUE INDEX a ON t (a)`),
  );
});

const fixtures = new URL("./fixtures/schema/valid/", import.meta.url);

test("the canonical form of every valid fixture is stable under JSON restoration", () => {
  const files = globSync("*.sql", { cwd: fixtures }).toSorted();
  assert.ok(files.length >= 5);
  for (const file of files) {
    const model = modelOf(readFileSync(new URL(file, fixtures), "utf8"));
    const canonical = Effect.runSync(canonicalDatabaseSchema(model, defaults));
    const restored = JSON.parse(JSON.stringify(model)) as DatabaseSchema;
    assert.deepEqual(Effect.runSync(canonicalDatabaseSchema(restored, defaults)), canonical, file);
    assert.deepEqual(JSON.parse(JSON.stringify(canonical)), canonical, file);
    assert.deepEqual(Effect.runSync(canonicalDatabaseSchema(canonical, defaults)), canonical, file);
  }
});

test("lossy canonical models are refused by fromDatabaseSchema", () => {
  for (const sql of [
    "CREATE TABLE t (a INT CHECK (a > 0))",
    "CREATE TABLE t (a INT DEFAULT 1)",
    "CREATE TABLE t (a INT PRIMARY KEY)",
    "CREATE TABLE t (a INT); CREATE INDEX i ON t ((a + 1))",
    "CREATE TABLE t (a INT); CREATE VIEW v AS SELECT a FROM t",
  ]) {
    const result = Effect.runSync(Effect.result(fromDatabaseSchema(canonicalOf(sql))));
    assert.ok(Result.isFailure(result), sql);
  }
});

test("the canonical form omits external tables but retains a managed foreign key to one (MYF-03 G1)", () => {
  const model = modelOf(`DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
    CREATE DATABASE app;
    CREATE TABLE app.c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));`);
  const canonical = Effect.runSync(canonicalDatabaseSchema(model, defaults));
  // The externals are omitted only after the shared gateway validates them; the managed table
  // and its qualified foreign key are retained, referencing the external table by name.
  assert.equal(canonical.externals, undefined);
  const table = canonical.tables.find((item) => item.name === "c");
  assert.ok(table !== undefined, "the managed table is retained");
  const foreignKey = table.constraints.find((item) => item.kind === "ForeignKey");
  assert.ok(foreignKey !== undefined, "the managed foreign key is retained");
  assert.equal(foreignKey.properties["database"], "auth");
  assert.equal(foreignKey.properties["table"], "users");
  assert.deepEqual(foreignKey.properties["referencedColumns"], ["id"]);
});

// Review turn 20: canonical omits a model's externals only after the same fail-closed relation
// the walk uses has cleared every external interaction — the namespace scope check (blocker 1)
// and the whole-model external-reference gate (blocker 6). A pair no Unicode fold can compare is
// refused with the dedicated UnprovenCaseAlias diagnostic instead of being silently omitted or
// asserted as a proven case mismatch; proven ASCII pairs keep their established CaseMismatch;
// purely managed references are not read, so canonical's managed leniency is unchanged.

const OS_CAPS = "ΟΣ";
const osRegular = "οσ";
const UMLAUT_CAPS = "Ä";
const umlaut = "ä";

const canonicalResult = (model: DatabaseSchema) =>
  Effect.runSync(Effect.result(canonicalDatabaseSchema(model, defaults)));

test("canonical refuses an external database that may alias a managed one, in either direction (review turn 20, blocker 1)", () => {
  for (const [declared, written] of [
    [UMLAUT_CAPS, umlaut],
    [umlaut, UMLAUT_CAPS],
  ] as const) {
    // Hand-restored: the walk refuses the pair, so the model is built from an accepted all-ASCII
    // document — the managed database and the external in unrelated ASCII databases — with both
    // the namespace spelling and the external's database spelling swapped to the may-alias pair.
    const model = modelOf(`CREATE DATABASE placeholder;
      DECLARE EXTERNAL TABLE other.t (id INT PRIMARY KEY);`);
    const restored: DatabaseSchema = {
      ...model,
      externals: {
        ...model.externals!,
        tables: (model.externals!.tables ?? []).map((table) => ({
          ...table,
          identity: { name: "t", schema: written },
        })),
      },
      namespaces: (model.namespaces ?? []).map((namespace) => ({
        ...namespace,
        identity: { name: declared },
        name: declared,
      })),
    };
    const result = canonicalResult(restored);
    assert.ok(Result.isFailure(result), `${declared}/${written} accepted`);
    assert.match(result.failure.message, /no Unicode fold is proven/);
    assert.match(
      result.failure.message,
      new RegExp(`refers to database ${written}, declared as ${declared}`),
    );
  }
  // The proven ASCII variant keeps its established CaseMismatch through the same check.
  const ascii = modelOf(`CREATE DATABASE EXT;
    DECLARE EXTERNAL TABLE other.t (id INT PRIMARY KEY);`);
  const asciiRestored: DatabaseSchema = {
    ...ascii,
    externals: {
      ...ascii.externals!,
      tables: (ascii.externals!.tables ?? []).map((table) => ({
        ...table,
        identity: { name: "t", schema: "ext" },
      })),
    },
  };
  const asciiResult = canonicalResult(asciiRestored);
  assert.ok(Result.isFailure(asciiResult));
  assert.match(asciiResult.failure.message, /declared as EXT: the spellings differ only by case/);
  // An external database no namespace declares at all remains allowed.
  const free = modelOf(`DECLARE EXTERNAL TABLE ext.t (id INT PRIMARY KEY);`);
  assert.ok(Result.isSuccess(canonicalResult(free)));
});

test("canonical refuses a managed reference that may alias an omitted external (review turn 20, blocker 6)", () => {
  // The exact model is accepted by both the writer and canonical; the hand-restored alias — which
  // the walk refuses — must be refused by canonical too, instead of omitting the externals and
  // keeping the aliased reference silently.
  const exact = modelOf(`DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${OS_CAPS} (id));`);
  assert.ok(Result.isSuccess(canonicalResult(exact)), "the exact model canonicalizes");
  assert.ok(Result.isSuccess(Effect.runSync(Effect.result(fromDatabaseSchema(exact)))));
  const withForeignKeyTable = (model: DatabaseSchema, table: string): DatabaseSchema => ({
    ...model,
    tables: model.tables.map((item) => ({
      ...item,
      constraints: item.constraints.map((constraint) =>
        constraint.kind === "ForeignKey"
          ? { ...constraint, properties: { ...constraint.properties, table } }
          : constraint,
      ),
    })),
  });
  const aliased = withForeignKeyTable(exact, osRegular);
  const aliasedResult = canonicalResult(aliased);
  assert.ok(Result.isFailure(aliasedResult), "the aliased foreign key canonicalizes");
  assert.match(aliasedResult.failure.message, /no Unicode fold is proven/);
  assert.match(aliasedResult.failure.message, new RegExp(`ext\\.${osRegular}`));
  // The writer refuses the same restored model, in its own channel.
  const written = Effect.runSync(Effect.result(fromDatabaseSchema(aliased)));
  assert.ok(Result.isFailure(written));
  // A proven ASCII case variant of an external reference is refused as a CaseMismatch, in parity
  // with the walk.
  const asciiExact = modelOf(`DECLARE EXTERNAL TABLE ext.P (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.P (id));`);
  const asciiResult = canonicalResult(withForeignKeyTable(asciiExact, "p"));
  assert.ok(Result.isFailure(asciiResult));
  assert.match(asciiResult.failure.message, /declared as P: the spellings differ only by case/);
  // A view read that may alias an omitted external is refused the same way.
  const viewExact = modelOf(`DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);
    CREATE VIEW v AS SELECT id FROM ext.${OS_CAPS};`);
  assert.ok(Result.isSuccess(canonicalResult(viewExact)));
  const viewQuery = viewExact.views![0]!.query as unknown as {
    body: { from: { table: string } };
  };
  const viewAliased: DatabaseSchema = {
    ...viewExact,
    views: viewExact.views!.map((view) => ({
      ...view,
      query: {
        ...viewQuery,
        body: { ...viewQuery.body, from: { ...viewQuery.body.from, table: osRegular } },
      },
    })),
  };
  const viewResult = canonicalResult(viewAliased);
  assert.ok(Result.isFailure(viewResult), "the aliased view read canonicalizes");
  assert.match(viewResult.failure.message, /no Unicode fold is proven/);
  // Purely managed references are not read: canonical's managed leniency is unchanged.
  const managed = modelOf(`CREATE DATABASE app;
    CREATE TABLE app.t (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES app.t (id));
    CREATE VIEW v AS SELECT id FROM app.t;`);
  assert.ok(Result.isSuccess(canonicalResult(managed)), "the purely managed model canonicalizes");
  // A managed reference that touches no external keeps canonicalizing even when externals exist
  // in another database.
  const unrelated = modelOf(`DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);
    CREATE DATABASE app;
    CREATE TABLE app.t (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES app.t (id));`);
  assert.ok(Result.isSuccess(canonicalResult(unrelated)));
});

test("canonical refuses a combining-mark alias of a non-ASCII external reference (review turn 21, blocker 3)", () => {
  // İ is one code point and i+U+0307 is two: no length premise is claimed, so the hand-restored
  // alias is unproven and canonical refuses it before omitting the externals — where the length
  // shortcut once accepted the model and omitted the externals silently.
  const I_DOT = "İ";
  const combining = "i\u0307";
  const exact = modelOf(`DECLARE EXTERNAL TABLE ext.${I_DOT} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${I_DOT} (id));`);
  assert.ok(Result.isSuccess(canonicalResult(exact)), "the exact model canonicalizes");
  const aliased: DatabaseSchema = {
    ...exact,
    tables: exact.tables.map((item) => ({
      ...item,
      constraints: item.constraints.map((constraint) =>
        constraint.kind === "ForeignKey"
          ? { ...constraint, properties: { ...constraint.properties, table: combining } }
          : constraint,
      ),
    })),
  };
  const result = canonicalResult(aliased);
  assert.ok(Result.isFailure(result), "the combining-mark alias canonicalized");
  assert.match(result.failure.message, /no Unicode fold is proven/);
  // The writer refuses the same restored model, in its own channel.
  const written = Effect.runSync(Effect.result(fromDatabaseSchema(aliased)));
  assert.ok(Result.isFailure(written));
});

// Review turn 22, item 2: the shared gateway proves declarations in an external-only model that
// cannot see the managed relations, and the whole-model reference gate checks references, not
// declaration identities — so a hand-restored managed/external declaration alias once dropped
// the external silently. Canonical now runs a pre-omission scan comparing EVERY external identity
// against the managed tables and views by the shared full-identity rule. Exact duplicates and
// proven ASCII pairs are not flagged, so canonical's managed leniency and pure-ASCII behavior are
// unchanged.

test("canonical refuses hand-restored managed/external declaration aliases before omitting (review turn 22, item 2)", () => {
  const I_DOT = "İ";
  const base = modelOf(`CREATE TABLE placeholder (id INT);
    DECLARE EXTERNAL TABLE other.t (id INT PRIMARY KEY);`);
  const swap = (
    model: DatabaseSchema,
    managed: { name: string; schema: string },
    external: { name: string; schema: string },
  ): DatabaseSchema => ({
    ...model,
    externals: {
      tables: (model.externals?.tables ?? []).map((table) => ({
        ...table,
        identity: external,
        name: external.name,
      })),
    },
    tables: model.tables.map((table) => ({ ...table, identity: managed, name: managed.name })),
  });
  // Same-schema: managed table ext.Ä + external table ext.ä.
  const sameSchema = canonicalResult(
    swap(base, { name: UMLAUT_CAPS, schema: "ext" }, { name: umlaut, schema: "ext" }),
  );
  assert.ok(Result.isFailure(sameSchema), "the same-schema alias canonicalized");
  assert.match(sameSchema.failure.message, /may alias the managed relation/);
  assert.match(sameSchema.failure.message, /no Unicode fold is proven/);
  // The writer refuses the same restored model through its existing channel.
  const written = Effect.runSync(
    Effect.result(
      fromDatabaseSchema(
        swap(base, { name: UMLAUT_CAPS, schema: "ext" }, { name: umlaut, schema: "ext" }),
      ),
    ),
  );
  assert.ok(Result.isFailure(written), "the writer accepted the alias pair");
  // Cross-schema: managed table İ.t + external table i.t — the names are exact, the databases
  // may alias.
  const crossSchema = canonicalResult(
    swap(base, { name: "t", schema: I_DOT }, { name: "t", schema: "i" }),
  );
  assert.ok(Result.isFailure(crossSchema), "the cross-schema alias canonicalized");
  assert.match(crossSchema.failure.message, /may alias the managed relation/);
  // Managed VIEW ext.ä + external table ext.Ä, the view reading an unrelated managed base.
  const viewBase = modelOf(`CREATE TABLE base (id INT);
    CREATE VIEW placeholder AS SELECT id FROM base;
    DECLARE EXTERNAL TABLE other.t (id INT PRIMARY KEY);`);
  const viewAlias: DatabaseSchema = {
    ...viewBase,
    externals: {
      tables: (viewBase.externals?.tables ?? []).map((table) => ({
        ...table,
        identity: { name: UMLAUT_CAPS, schema: "ext" },
        name: UMLAUT_CAPS,
      })),
    },
    views: (viewBase.views ?? []).map((view) => ({
      ...view,
      identity: { name: umlaut, schema: "ext" },
      name: umlaut,
    })),
  };
  const viewResult = canonicalResult(viewAlias);
  assert.ok(Result.isFailure(viewResult), "the view alias canonicalized");
  assert.match(viewResult.failure.message, /may alias the managed relation/);
  // Controls: an exact duplicate and a proven ASCII variant keep canonical's existing behavior,
  // and an unrelated pair is accepted.
  const exactDuplicate = canonicalResult(
    swap(base, { name: "t", schema: "ext" }, { name: "t", schema: "ext" }),
  );
  assert.ok(Result.isSuccess(exactDuplicate), "the exact duplicate is no longer accepted");
  const asciiVariant = canonicalResult(
    swap(base, { name: "P", schema: "ext" }, { name: "p", schema: "ext" }),
  );
  assert.ok(Result.isSuccess(asciiVariant), "the ASCII variant is no longer accepted");
  const unrelated = canonicalResult(
    swap(base, { name: "t", schema: "app" }, { name: UMLAUT_CAPS, schema: "ext" }),
  );
  assert.ok(Result.isSuccess(unrelated), "the unrelated pair is refused");
});
