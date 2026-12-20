// The external table model (MYF-03 S2a, ADR 0065 Decision 10.4 Option A): `DECLARE EXTERNAL TABLE`
// registers a core `DatabaseTable` under `externals.tables`, outside the managed scope, with only
// what the declaration states. Reference resolution, writers and seeds are later slices.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, mysqlModel, mysqlModelProfile } from "../src/index.ts";
import { externalTableModel } from "../src/model/externals.ts";
import { modelRules } from "../src/model/profile.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const parse = (text: string) => run(dialect.parse(text));

const modelOf = (text: string): DatabaseSchema => run(dialect.toDatabaseSchema(parse(text)));

/** The diagnostics of one document, or of combined documents, that the model rejects. */
const diagnosticsOf = (...documents: readonly string[]) => {
  const parts = documents.map(parse);
  const ast = parts.length === 1 ? parts[0]! : dialect.combineSchemas!(parts);
  const result = run(Effect.result(dialect.toDatabaseSchema(ast)));
  assert.ok(Result.isFailure(result), `${documents.join(" | ")} is accepted`);
  return (result.failure as SchemaDiffError).diagnostics;
};

const codes = (text: string) => diagnosticsOf(text).map((item) => item.code);

/** The external tables of a document's model. */
const externalsOf = (text: string) => modelOf(text).externals?.tables ?? [];

test("a declaration registers an external table with its exact model shape", () => {
  const model = modelOf(
    "DECLARE EXTERNAL TABLE app.users (id INT NOT NULL PRIMARY KEY, email VARCHAR(255) UNIQUE, pair INT, UNIQUE (email, pair))",
  );
  assert.deepEqual(model.namespaces, []);
  assert.deepEqual(model.tables, []);
  assert.deepEqual(model.externals?.tables, [
    {
      columns: [
        {
          constraints: [{ kind: "NotNull", properties: {} }],
          dataType: { name: "int" },
          key: "id",
          name: "id",
        },
        {
          constraints: [],
          dataType: { length: 255, name: "varchar" },
          key: "email",
          name: "email",
        },
        { constraints: [], dataType: { name: "int" }, key: "pair", name: "pair" },
      ],
      constraints: [
        { kind: "PrimaryKey", properties: { columns: ["id"] } },
        { kind: "Unique", properties: { columns: ["email"] } },
        { kind: "Unique", properties: { columns: ["email", "pair"] } },
      ],
      identity: { name: "users", schema: "app" },
      name: "users",
      options: {},
    },
  ]);
  // The model is plain JSON.
  assert.deepEqual(JSON.parse(JSON.stringify(model)), model);
});

test("an empty declaration models an empty external table", () => {
  assert.deepEqual(modelOf("DECLARE EXTERNAL TABLE app.t ()").externals?.tables, [
    {
      columns: [],
      constraints: [],
      identity: { name: "t", schema: "app" },
      name: "t",
      options: {},
    },
  ]);
});

test("only an explicit NOT NULL constrains a column", () => {
  const [table] = externalsOf(
    "DECLARE EXTERNAL TABLE app.t (a INT NOT NULL, b INT, c INT PRIMARY KEY, d INT UNIQUE)",
  );
  assert.deepEqual(
    table!.columns.map((column) => [column.name, column.constraints]),
    [
      ["a", [{ kind: "NotNull", properties: {} }]],
      ["b", []],
      // An inline key adds no implicit NOT NULL, unlike a managed primary key.
      ["c", []],
      ["d", []],
    ],
  );
});

test("column keys fold case and constraints keep their written order, primary key first", () => {
  const [table] = externalsOf(
    "DECLARE EXTERNAL TABLE app.t (ID INT, Name VARCHAR(10), UNIQUE (Name, ID), PRIMARY KEY (ID))",
  );
  assert.deepEqual(
    table!.columns.map((column) => [column.key, column.name]),
    [
      ["id", "ID"],
      ["name", "Name"],
    ],
  );
  assert.deepEqual(table!.constraints, [
    { kind: "PrimaryKey", properties: { columns: ["id"] } },
    { kind: "Unique", properties: { columns: ["name", "id"] } },
  ]);
});

test("an external table has no indexes, no options and no constraint names", () => {
  const [table] = externalsOf("DECLARE EXTERNAL TABLE app.t (id INT PRIMARY KEY, v VARCHAR(5))");
  assert.ok(!("indexes" in table!), "an external table has no indexes");
  assert.deepEqual(table!.options, {});
  for (const item of table!.constraints) {
    assert.deepEqual(Object.keys(item.properties), ["columns"]);
  }
  // No charset inheritance: a string column keeps only what its type declares.
  assert.deepEqual(table!.columns[1]!.dataType, { length: 5, name: "varchar" });
});

test("a key may name a column declared after it", () => {
  const [table] = externalsOf(
    "DECLARE EXTERNAL TABLE app.t (PRIMARY KEY (id), UNIQUE (v), id INT, v INT)",
  );
  assert.deepEqual(table!.constraints, [
    { kind: "PrimaryKey", properties: { columns: ["id"] } },
    { kind: "Unique", properties: { columns: ["v"] } },
  ]);
});

test("structural validation refuses multiple primary keys and unknown key columns", () => {
  assert.deepEqual(
    diagnosticsOf("DECLARE EXTERNAL TABLE app.t (a INT PRIMARY KEY, b INT, PRIMARY KEY (b))").map(
      ({ code, message, statement }) => ({ code, message, statement }),
    ),
    [
      {
        code: "MultiplePrimaryKeys",
        message: "External table app.t declares more than one PRIMARY KEY",
        statement: 0,
      },
    ],
  );
  assert.deepEqual(
    diagnosticsOf("DECLARE EXTERNAL TABLE app.t (id INT, PRIMARY KEY (Nope))").map(
      ({ code, message }) => ({ code, message }),
    ),
    [
      {
        code: "UnknownColumn",
        message: "The primary key of external table app.t refers to unknown column nope",
      },
    ],
  );
  assert.deepEqual(
    diagnosticsOf("DECLARE EXTERNAL TABLE app.t (id INT, UNIQUE (Nope))").map(
      ({ code, message }) => ({ code, message }),
    ),
    [
      {
        code: "UnknownColumn",
        message: "A unique key of external table app.t refers to unknown column nope",
      },
    ],
  );
  // A dropped later primary key is not checked, as in the managed table model.
  assert.deepEqual(codes("DECLARE EXTERNAL TABLE app.t (a INT PRIMARY KEY, PRIMARY KEY (nope))"), [
    "MultiplePrimaryKeys",
  ]);
});

test("the declaration model keeps the first primary key and drops later ones", () => {
  const reports: { readonly code: string; readonly message: string }[] = [];
  const table = externalTableModel(
    {
      _tag: "DeclareExternalTable",
      database: "app",
      elements: [
        { _tag: "Column", key: "PRIMARY KEY", name: "a", type: { name: "int" } },
        { _tag: "Column", name: "b", type: { name: "int" } },
        { _tag: "PrimaryKey", columns: ["b"] },
        { _tag: "Unique", columns: ["a"] },
      ],
      name: "t",
    },
    (code, message) => reports.push({ code, message }),
    modelRules(mysqlModelProfile),
  );
  assert.deepEqual(reports, [
    {
      code: "MultiplePrimaryKeys",
      message: "External table app.t declares more than one PRIMARY KEY",
    },
  ]);
  assert.deepEqual(table.constraints, [
    { kind: "PrimaryKey", properties: { columns: ["a"] } },
    { kind: "Unique", properties: { columns: ["a"] } },
  ]);
});

test("scope: unqualified and declared databases are managed, an undeclared one is exempt", () => {
  // Unqualified: the connection database is always managed, and the document does not name it.
  assert.deepEqual(
    diagnosticsOf("DECLARE EXTERNAL TABLE t (id INT)").map(
      ({ code, message, statement, table }) => ({ code, message, statement, table }),
    ),
    [
      {
        code: "ExternalInManagedNamespace",
        message:
          "External table t is in the connection database, which is always managed; declare it with CREATE TABLE, or qualify it with a database the document does not declare",
        statement: 0,
        table: { name: "t" },
      },
    ],
  );
  // Qualified in a database an earlier CREATE DATABASE declares: the same code, MySQL's wording,
  // reported once — the whole-document check does not repeat it.
  const declared = diagnosticsOf("CREATE DATABASE app; DECLARE EXTERNAL TABLE app.t (id INT)");
  assert.deepEqual(
    declared.map(({ code, statement, table }) => ({ code, statement, table })),
    [
      {
        code: "ExternalInManagedNamespace",
        statement: 1,
        table: { name: "t", schema: "app" },
      },
    ],
  );
  assert.match(declared[0]!.message, /^External table app\.t is in managed database app;/);
  // Qualified in an undeclared database needs no CREATE DATABASE and no UndeclaredNamespace.
  const model = modelOf("DECLARE EXTERNAL TABLE app.t (id INT)");
  assert.deepEqual(model.namespaces, []);
  assert.deepEqual(
    model.externals?.tables?.map((table) => table.identity),
    [{ name: "t", schema: "app" }],
  );
  // A database declared and dropped before the declaration no longer manages it.
  assert.equal(
    modelOf("CREATE DATABASE app; DROP DATABASE app; DECLARE EXTERNAL TABLE app.t (id INT)")
      .externals?.tables?.length,
    1,
  );
});

test("scope: a database declared after the declaration still refuses it", () => {
  // The whole-document check catches what the walk could not see yet, reworded with MySQL's
  // database wording and located at the declaration.
  assert.deepEqual(
    diagnosticsOf("DECLARE EXTERNAL TABLE app.t (id INT); CREATE DATABASE app").map(
      ({ code, message, statement }) => ({ code, message, statement }),
    ),
    [
      {
        code: "ExternalInManagedNamespace",
        message:
          "External table app.t is in managed database app; declare it with CREATE TABLE, or move it out of the managed scope",
        statement: 0,
      },
    ],
  );
  // Walk-time behavior is preserved: declared, then dropped after the declaration, still refuses.
  assert.deepEqual(
    codes("CREATE DATABASE app; DECLARE EXTERNAL TABLE app.t (id INT); DROP DATABASE app"),
    ["ExternalInManagedNamespace"],
  );
});

test("scope: a case variant of a declared database is a case mismatch", () => {
  // As managed relations report it, and once per written name; the scope diagnostic itself
  // applies to the exact spelling only.
  assert.deepEqual(
    diagnosticsOf("CREATE DATABASE App; DECLARE EXTERNAL TABLE app.t (id INT)").map(
      ({ code, message, statement }) => ({ code, message, statement }),
    ),
    [
      {
        code: "CaseMismatch",
        message:
          "External table app.t refers to database app, declared as App: the spellings differ only by case",
        statement: 1,
      },
    ],
  );
  assert.deepEqual(
    diagnosticsOf(
      "CREATE DATABASE App; DECLARE EXTERNAL TABLE app.t1 (); DECLARE EXTERNAL TABLE app.t2 ()",
    ).map(({ code }) => code),
    ["CaseMismatch"],
  );
  // The exact spelling gets the scope diagnostic.
  assert.deepEqual(codes("CREATE DATABASE App; DECLARE EXTERNAL TABLE App.t (id INT)"), [
    "ExternalInManagedNamespace",
  ]);
  // Dropped before the declaration, a case variant is unmanaged again.
  assert.equal(
    modelOf("CREATE DATABASE App; DROP DATABASE App; DECLARE EXTERNAL TABLE app.t (id INT)")
      .externals?.tables?.length,
    1,
  );
});

test("scope: a case variant declared after the declaration is caught case-aware", () => {
  // The final namespaces are checked case-aware, at the declaration, once per written name.
  assert.deepEqual(
    diagnosticsOf("DECLARE EXTERNAL TABLE app.t (id INT); CREATE DATABASE App").map(
      ({ code, message, statement }) => ({ code, message, statement }),
    ),
    [
      {
        code: "CaseMismatch",
        message:
          "External table app.t refers to database app, declared as App: the spellings differ only by case",
        statement: 0,
      },
    ],
  );
  // Across combined documents, located in the declaring document.
  assert.deepEqual(
    diagnosticsOf("DECLARE EXTERNAL TABLE app.t (id INT)", "CREATE DATABASE App").map(
      ({ code, document, statement }) => ({ code, document, statement }),
    ),
    [{ code: "CaseMismatch", document: 0, statement: 0 }],
  );
  // Once per written name, here across two declarations before the CREATE DATABASE.
  assert.deepEqual(
    diagnosticsOf(
      "DECLARE EXTERNAL TABLE app.t1 (); DECLARE EXTERNAL TABLE app.t2 (); CREATE DATABASE App",
    ).map(({ code, statement }) => [code, statement]),
    [["CaseMismatch", 0]],
  );
  // Dropped again by the end of the document, the database no longer manages anything.
  assert.equal(
    modelOf("DECLARE EXTERNAL TABLE app.t (id INT); CREATE DATABASE App; DROP DATABASE App")
      .externals?.tables?.length,
    1,
  );
});

test("case variants of relation names collide across both registries", () => {
  // Two external tables that differ only by case.
  assert.deepEqual(
    diagnosticsOf("DECLARE EXTERNAL TABLE app.t (); DECLARE EXTERNAL TABLE app.T ()").map(
      ({ code, message, statement }) => ({ code, message, statement }),
    ),
    [
      {
        code: "CaseCollision",
        message:
          "Relations t and T of one database differ only by case: their meaning depends on lower_case_table_names",
        statement: 1,
      },
    ],
  );
  // An equal spelling is a duplicate, not a case collision.
  assert.deepEqual(codes("DECLARE EXTERNAL TABLE app.t (); DECLARE EXTERNAL TABLE app.t ()"), [
    "DuplicateExternal",
  ]);
  // A managed relation and an external table collide in either declaration order.
  assert.deepEqual(codes("DECLARE EXTERNAL TABLE app.t (); CREATE TABLE app.T (id INT)"), [
    "UndeclaredNamespace",
    "CaseCollision",
  ]);
  assert.deepEqual(codes("CREATE TABLE app.T (id INT); DECLARE EXTERNAL TABLE app.t ()"), [
    "UndeclaredNamespace",
    "CaseCollision",
  ]);
  // In the connection database too, where the declaration itself is refused.
  assert.deepEqual(codes("DECLARE EXTERNAL TABLE t (); CREATE TABLE T (id INT)"), [
    "ExternalInManagedNamespace",
    "CaseCollision",
  ]);
  assert.deepEqual(codes("CREATE TABLE T (id INT); DECLARE EXTERNAL TABLE t ()"), [
    "ExternalInManagedNamespace",
    "CaseCollision",
  ]);
});

test("rename destinations read external case membership without mutating it", () => {
  // The external table is declared first: only the rename destination check can catch this.
  assert.deepEqual(
    diagnosticsOf(
      "DECLARE EXTERNAL TABLE T (id INT); CREATE TABLE a (id INT); RENAME TABLE a TO t",
    ).map(({ code, statement }) => [code, statement]),
    [
      ["ExternalInManagedNamespace", 0],
      ["CaseCollision", 2],
    ],
  );
  // Reverse order: the declaration side catches it, as before.
  assert.deepEqual(
    diagnosticsOf(
      "CREATE TABLE a (id INT); RENAME TABLE a TO t; DECLARE EXTERNAL TABLE T (id INT)",
    ).map(({ code, statement }) => [code, statement]),
    [
      ["ExternalInManagedNamespace", 2],
      ["CaseCollision", 2],
    ],
  );
  // The managed self-rename exception is preserved…
  assert.deepEqual(
    modelOf("CREATE TABLE t (id INT); RENAME TABLE t TO T").tables.map((table) => table.name),
    ["T"],
  );
  // …but it does not hide a distinct external spelling of the case-key.
  assert.deepEqual(
    diagnosticsOf(
      "CREATE TABLE ab (id INT); DECLARE EXTERNAL TABLE aB (id INT); RENAME TABLE ab TO Ab",
    ).map(({ code, statement }) => [code, statement]),
    [
      ["ExternalInManagedNamespace", 1],
      ["CaseCollision", 1],
      ["CaseCollision", 2],
    ],
  );
  // A rename destination that exactly spells the external identity is an exact name collision,
  // not a case one: the rename adds no diagnostic of its own.
  assert.deepEqual(
    diagnosticsOf(
      "DECLARE EXTERNAL TABLE T (id INT); CREATE TABLE t (id INT); RENAME TABLE t TO T",
    ).map(({ code, statement }) => [code, statement]),
    [
      ["ExternalInManagedNamespace", 0],
      ["CaseCollision", 1],
    ],
  );
});

test("an exact duplicate of a case-variant external adds only its DuplicateExternal", () => {
  assert.deepEqual(
    diagnosticsOf(
      "DECLARE EXTERNAL TABLE app.t (); DECLARE EXTERNAL TABLE app.T (); DECLARE EXTERNAL TABLE app.T ()",
    ).map(({ code, statement }) => [code, statement]),
    [
      ["CaseCollision", 1],
      ["DuplicateExternal", 2],
    ],
  );
  // The other order of the duplicate.
  assert.deepEqual(
    diagnosticsOf(
      "DECLARE EXTERNAL TABLE app.t (); DECLARE EXTERNAL TABLE app.T (); DECLARE EXTERNAL TABLE app.t ()",
    ).map(({ code, statement }) => [code, statement]),
    [
      ["CaseCollision", 1],
      ["DuplicateExternal", 2],
    ],
  );
  // Across combined documents.
  assert.deepEqual(
    diagnosticsOf(
      "DECLARE EXTERNAL TABLE app.t ()",
      "DECLARE EXTERNAL TABLE app.T (); DECLARE EXTERNAL TABLE app.T ()",
    ).map(({ code, document, statement }) => [code, document, statement]),
    [
      ["CaseCollision", 1, 0],
      ["DuplicateExternal", 1, 1],
    ],
  );
});

test("external case membership records every spelling and survives managed removal", () => {
  // The spelling that lost the first collision is still seen by a later managed declaration.
  assert.deepEqual(
    diagnosticsOf(
      "DECLARE EXTERNAL TABLE app.t (); DECLARE EXTERNAL TABLE app.T (); CREATE TABLE app.t (id INT)",
    ).map(({ code, statement }) => [code, statement]),
    [
      ["CaseCollision", 1],
      ["UndeclaredNamespace", 2],
      ["CaseCollision", 2],
    ],
  );
  // Dropping the managed relation does not erase the external case membership.
  assert.deepEqual(
    diagnosticsOf(
      "DECLARE EXTERNAL TABLE t (); CREATE TABLE T (id INT); DROP TABLE T; DECLARE EXTERNAL TABLE T ()",
    ).map(({ code, statement }) => [code, statement]),
    [
      ["ExternalInManagedNamespace", 0],
      ["CaseCollision", 1],
      ["ExternalInManagedNamespace", 3],
      ["CaseCollision", 3],
    ],
  );
});

test("duplicates are kept for core validation and located at their statements", () => {
  assert.deepEqual(
    diagnosticsOf(
      "DECLARE EXTERNAL TABLE app.t (id INT); DECLARE EXTERNAL TABLE app.t (id INT)",
    ).map(({ code, statement }) => [code, statement]),
    [["DuplicateExternal", 1]],
  );
  // Column keys fold, so `id` and `ID` collide.
  assert.deepEqual(
    diagnosticsOf("DECLARE EXTERNAL TABLE app.t (id INT, ID INT)").map(
      ({ code, column, statement }) => [code, column, statement],
    ),
    [["DuplicateColumn", "id", 0]],
  );
  // Both at once, each at the statement that declared the table.
  assert.deepEqual(
    diagnosticsOf(
      "DECLARE EXTERNAL TABLE app.t (id INT, id INT); DECLARE EXTERNAL TABLE app.t (id INT)",
    ).map(({ code, statement }) => [code, statement]),
    [
      ["DuplicateColumn", 0],
      ["DuplicateExternal", 1],
    ],
  );
  // Combined documents name their document.
  assert.deepEqual(
    diagnosticsOf(
      "DECLARE EXTERNAL TABLE app.t (id INT)",
      "DECLARE EXTERNAL TABLE app.t (id INT); DECLARE EXTERNAL TABLE app.u (x INT, x INT)",
    ).map(({ code, document, statement }) => [code, document, statement]),
    [
      ["DuplicateExternal", 1, 0],
      ["DuplicateColumn", 1, 1],
    ],
  );
});

test("a managed relation sharing an external key corrupts no location", () => {
  // Each external duplicate is located at its own declaration, none at the managed table's, and
  // none is lost.
  assert.deepEqual(
    diagnosticsOf(
      "CREATE TABLE t (id INT); DECLARE EXTERNAL TABLE t (x INT, x INT); DECLARE EXTERNAL TABLE u (y INT, y INT)",
    ).map(({ code, column, statement }) => [code, column, statement]),
    [
      ["ExternalInManagedNamespace", undefined, 1],
      ["ExternalInManagedNamespace", undefined, 2],
      ["DuplicateColumn", "x", 1],
      ["DuplicateColumn", "y", 2],
    ],
  );
  // The managed table's own duplicates keep their origin, and the external ones theirs.
  assert.deepEqual(
    diagnosticsOf("CREATE TABLE t (a INT, a INT); DECLARE EXTERNAL TABLE t (x INT, x INT)").map(
      ({ code, column, statement }) => [code, column, statement],
    ),
    [
      ["ExternalInManagedNamespace", undefined, 1],
      ["DuplicateColumn", "a", 0],
      ["DuplicateColumn", "x", 1],
    ],
  );
  // Combined documents locate each occurrence in its own document.
  assert.deepEqual(
    diagnosticsOf(
      "CREATE TABLE t (id INT)",
      "DECLARE EXTERNAL TABLE t (x INT, x INT); DECLARE EXTERNAL TABLE t (y INT)",
    ).map(({ code, column, document, statement }) => [code, column, document, statement]),
    [
      ["ExternalInManagedNamespace", undefined, 1, 0],
      ["ExternalInManagedNamespace", undefined, 1, 1],
      ["DuplicateColumn", "x", 1, 0],
      ["DuplicateExternal", undefined, 1, 1],
    ],
  );
});

test("a column type problem reuses the model's diagnostic channel", () => {
  assert.deepEqual(
    diagnosticsOf("DECLARE EXTERNAL TABLE app.t (v VARCHAR(70000))").map(
      ({ code, column, statement }) => [code, column, statement],
    ),
    [["InvalidDataType", "v", 0]],
  );
});

test("managed statements read external case membership but never mutate external declarations", () => {
  // A managed table and an external table coexist under separate registries.
  const model = modelOf("CREATE TABLE m (id INT); DECLARE EXTERNAL TABLE app.t (id INT)");
  assert.deepEqual(
    model.tables.map((table) => table.identity),
    [{ name: "m" }],
  );
  assert.deepEqual(
    model.externals?.tables?.map((table) => table.identity),
    [{ name: "t", schema: "app" }],
  );
  // ALTER, DROP, RENAME and CREATE INDEX target only managed relations.
  assert.deepEqual(
    codes("DECLARE EXTERNAL TABLE app.t (id INT); ALTER TABLE app.t ADD COLUMN x INT"),
    ["UndeclaredNamespace"],
  );
  assert.deepEqual(codes("DECLARE EXTERNAL TABLE app.t (id INT); DROP TABLE app.t"), [
    "UndeclaredNamespace",
  ]);
  assert.deepEqual(codes("DECLARE EXTERNAL TABLE app.t (id INT); RENAME TABLE app.t TO app.u"), [
    "UndeclaredNamespace",
  ]);
  assert.deepEqual(codes("DECLARE EXTERNAL TABLE app.t (id INT); CREATE INDEX i ON app.t (id)"), [
    "UndeclaredNamespace",
  ]);
  // Even in the connection database, where the declaration itself is refused, ALTER and DROP do
  // not see the external table.
  assert.deepEqual(codes("DECLARE EXTERNAL TABLE t (id INT); ALTER TABLE t ADD COLUMN x INT"), [
    "ExternalInManagedNamespace",
    "UndeclaredTable",
  ]);
  assert.deepEqual(codes("DECLARE EXTERNAL TABLE t (id INT); DROP TABLE t"), [
    "ExternalInManagedNamespace",
    "UndeclaredTable",
  ]);
});

test("the profile capability gates registration", () => {
  assert.equal(mysqlModelProfile.supportsExternalTables, true);
  const closed = mysqlModel({ supportsExternalTables: false });
  const result = run(
    Effect.result(closed.toDatabaseSchema(parse("DECLARE EXTERNAL TABLE app.t (id INT)"))),
  );
  assert.ok(Result.isFailure(result), "the declaration is accepted");
  assert.deepEqual(
    (result.failure as SchemaDiffError).diagnostics.map(({ code, statement, table }) => ({
      code,
      statement,
      table,
    })),
    [{ code: "UnsupportedExternal", statement: 0, table: { name: "t", schema: "app" } }],
  );
});

test("fromDatabaseSchema still refuses externals blanket", () => {
  const result = run(
    Effect.result(fromDatabaseSchema(modelOf("DECLARE EXTERNAL TABLE app.t (id INT)"))),
  );
  assert.ok(Result.isFailure(result), "the model is accepted");
  assert.match(
    result.failure.message,
    /External table app\.t cannot be written: the MySQL subset has no external objects yet/,
  );
});
