import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { ParseError } from "@uncutsql/codec";
import type { DiffDiagnostic, SchemaDiffError } from "@uncutsql/core";

import { dialect, languageService, schema, toDatabaseSchema } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const model = (sql: string) => Effect.runSync(toDatabaseSchema(parse(sql)));

const diagnosticsOf = (...documents: string[]): readonly DiffDiagnostic[] => {
  const ast = dialect.combineSchemas!(documents.map(parse));
  const error = Effect.runSync(Effect.flip(toDatabaseSchema(ast)));
  return (error as SchemaDiffError).diagnostics;
};

const located = (diagnostics: readonly DiffDiagnostic[]) =>
  diagnostics.map(({ code, document, statement }) => ({ code, document, statement }));

test("an index or trigger fails when its target is declared only later", () => {
  const index = diagnosticsOf("CREATE INDEX i ON t (a); CREATE TABLE t (a);");
  assert.deepEqual(located(index), [
    { code: "UndeclaredTable", document: undefined, statement: 0 },
  ]);
  assert.equal(
    index[0]!.message,
    "CREATE INDEX i: table t is not declared by an earlier statement",
  );
  assert.equal(Object.hasOwn(index[0]!, "document"), false);

  const trigger = diagnosticsOf(
    "CREATE TABLE u (a); CREATE TRIGGER g AFTER INSERT ON main.t BEGIN SELECT 1; END; CREATE TABLE t (a);",
  );
  assert.deepEqual(located(trigger), [
    { code: "UndeclaredTable", document: undefined, statement: 1 },
  ]);
  assert.equal(
    trigger[0]!.message,
    "CREATE TRIGGER g: table main.t is not declared by an earlier statement",
  );
});

test("foreign-key parents and view and trigger bodies resolve against the final structure", () => {
  const database = model(`CREATE TABLE child (p REFERENCES parent (id));
    CREATE VIEW v AS SELECT id FROM parent;
    CREATE TRIGGER g AFTER INSERT ON child BEGIN DELETE FROM parent; END;
    CREATE TABLE parent (id INTEGER PRIMARY KEY);`);
  assert.equal(database.tables.length, 2);
  assert.equal(database.views!.length, 1);
  assert.equal(database.triggers!.length, 1);
});

test("diagnostics of combined documents carry the document and the statement in it", () => {
  const diagnostics = diagnosticsOf(
    "CREATE TABLE a (x); CREATE TABLE b (x);",
    "",
    "CREATE TABLE c (x); CREATE TABLE a (y); CREATE INDEX i ON missing (x);",
  );
  assert.deepEqual(located(diagnostics), [
    { code: "DuplicateTable", document: 2, statement: 1 },
    { code: "UndeclaredTable", document: 2, statement: 2 },
  ]);
  const parts = ["CREATE TABLE a (x);", "CREATE INDEX i ON a (x);"].map(parse);
  const combined = dialect.combineSchemas!(parts);
  assert.deepEqual(combined, parts.flat());
  assert.equal(
    Effect.runSync(schema.encode(combined)),
    Effect.runSync(schema.encode(parts.flat())),
  );
});

test("a failed statement applies nothing and silences later errors on what it names", () => {
  assert.deepEqual(
    located(
      diagnosticsOf(`CREATE TABLE t AS SELECT 1;
        CREATE INDEX i ON t (a);
        CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; END;
        CREATE INDEX j ON missing (a);
        CREATE INDEX k ON missing (a);`),
    ),
    [
      { code: "UnsupportedSchemaStatement", document: undefined, statement: 0 },
      { code: "UndeclaredTable", document: undefined, statement: 3 },
    ],
  );
  // The duplicate does not replace the first table, so its index still applies.
  assert.deepEqual(
    located(diagnosticsOf("CREATE TABLE t (a); CREATE TABLE t (b); CREATE INDEX i ON t (a);")),
    [{ code: "DuplicateTable", document: undefined, statement: 1 }],
  );
});

test("a name that is taken or of the wrong kind fails at the later statement", () => {
  for (const [sql, code] of [
    ["CREATE TABLE t (a); CREATE VIEW t AS SELECT 1;", "RelationNameCollision"],
    ["CREATE VIEW t AS SELECT 1; CREATE TABLE t (a);", "RelationNameCollision"],
    ["CREATE TABLE t (a); CREATE INDEX t ON t (a);", "DuplicateIndex"],
    ["CREATE VIEW v AS SELECT 1; CREATE INDEX i ON v (a);", "WrongObjectKind"],
    [
      "CREATE VIEW v AS SELECT 1; CREATE TRIGGER g AFTER INSERT ON v BEGIN SELECT 1; END;",
      "InvalidTrigger",
    ],
  ] as const) {
    assert.deepEqual(
      located(diagnosticsOf(sql)),
      [{ code, document: undefined, statement: 1 }],
      sql,
    );
  }
});

const session = [
  "BEGIN",
  "BEGIN IMMEDIATE",
  "COMMIT",
  "PRAGMA foreign_keys=ON",
  "PRAGMA foreign_keys=OFF",
];

test("session statements round-trip and have no structural effect", () => {
  const source = `${session.join(";\n")};`;
  const ast = parse(source);
  const formatted = Effect.runSync(dialect.format(ast));
  assert.equal(formatted, source);
  assert.deepEqual(parse(formatted), ast);
  assert.deepEqual(parse("begin immediate; pragma Foreign_Keys = off"), [
    { _tag: "Begin", mode: "IMMEDIATE" },
    { _tag: "PragmaForeignKeys", value: "OFF" },
  ]);
  assert.deepEqual(model(source), { tables: [] });
  const table = "CREATE TABLE t (a);";
  assert.deepEqual(model(`PRAGMA foreign_keys=OFF; BEGIN; ${table} COMMIT;`), model(table));
  const analysis = languageService.analyze(`BEGIN; ${table} COMMIT;`);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    analysis.symbols.map((symbol) => symbol.name),
    ["t"],
  );
});

test("a statement that is not read is a parse error at that statement", () => {
  const prefix = "CREATE TABLE t (a);\n  ";
  for (const [statement, word] of [
    ["SAVEPOINT s", "SAVEPOINT"],
    ["ROLLBACK", "ROLLBACK"],
    ["BEGIN EXCLUSIVE", "BEGIN"],
    ["BEGIN TRANSACTION", "BEGIN"],
    ["COMMIT TRANSACTION", "COMMIT"],
    ["PRAGMA journal_mode=WAL", "PRAGMA"],
    ["PRAGMA foreign_keys", "PRAGMA"],
    ["DROP TABLE t, u", "DROP"],
    ["DROP SCHEMA s", "DROP"],
    ["alter TABLE t DROP COLUMN b", "ALTER"],
    ["INSERT INTO t VALUES (1)", "INSERT"],
  ] as const) {
    const error = Effect.runSync(Effect.flip(dialect.parse(`${prefix}${statement};`)));
    assert.ok(error instanceof ParseError, statement);
    assert.equal(error.offset, prefix.length, statement);
    assert.equal(error.message, `The ${word} statement at 2:3 is not supported yet`);
    assert.equal(error.with({ committed: false }).message, error.message);
  }
});
