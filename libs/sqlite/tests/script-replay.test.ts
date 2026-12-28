import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { ParseError } from "@uncutsql/codec";
import {
  diffStructures,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { DiffDiagnostic, SchemaDiffError } from "@uncutsql/core";

import { dialect, languageService, schema, toDatabaseSchema } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const model = (sql: string) => Effect.runSync(toDatabaseSchema(parse(sql)));

test("static replay cancels the failure and loss guards and ignores the fallback copy", () => {
  const source = "CREATE TABLE t (guarded TEXT, replaced TEXT) STRICT;";
  const before = model(source);
  const after = model("CREATE TABLE t (guarded INTEGER, replaced ANY) STRICT;");
  Effect.runSync(
    Effect.gen(function* () {
      const pending = yield* prepareMigrationDecisions(before, after, dialect.typeChange);
      const decisions = pending.decisions.map((decision) => ({
        ...decision,
        resolution:
          "kind" in decision && decision.kind === "type_change_loss"
            ? { action: "guard" }
            : "column" in decision && decision.column === "replaced"
              ? { fallback: { literal: "it's missing" } }
              : { action: "accept_failure" },
      }));
      const { diff } = yield* resolveMigrationDecisions(
        before,
        after,
        { ...pending, decisions },
        dialect.typeChange,
      );
      const script = yield* dialect.encodeMigration(
        yield* dialect.lowerMigration(planDatabaseMigration(diff), before, after),
      );
      assert.match(script, /THEN CAST\("replaced" AS ANY\) ELSE 'it''s missing' END/);
      assert.match(script, /type_change_loss: main\.t\.replaced/);
      const replayed = yield* toDatabaseSchema(
        dialect.combineSchemas!([parse(source), parse(script)]),
      );
      assert.deepEqual((yield* diffStructures(dialect, after, replayed)).changes, []);
    }),
  );
});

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
      diagnosticsOf(`CREATE TABLE s (a); CREATE TABLE t AS SELECT rowid FROM s;
        CREATE INDEX i ON t (a);
        CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; END;
        CREATE INDEX j ON missing (a);
        CREATE INDEX k ON missing (a);`),
    ),
    [
      { code: "NotModelledYet", document: undefined, statement: 1 },
      { code: "UndeclaredTable", document: undefined, statement: 4 },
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

const base = "CREATE TABLE t (a, b);";

for (const { different, equal, first, kind, objects } of [
  {
    different: "CREATE TABLE IF NOT EXISTS u (b);",
    equal: "CREATE TABLE IF NOT EXISTS main.u (a);",
    first: "CREATE TABLE u (a);",
    kind: "table",
    objects: (sql: string) => model(sql).tables.filter((item) => item.name === "u"),
  },
  {
    different: "CREATE VIEW IF NOT EXISTS v AS SELECT b FROM t;",
    equal: "CREATE VIEW IF NOT EXISTS v AS SELECT a FROM t;",
    first: "CREATE VIEW v AS SELECT a FROM t;",
    kind: "view",
    objects: (sql: string) => model(sql).views!,
  },
  {
    different: "CREATE INDEX IF NOT EXISTS i ON t (b);",
    equal: "CREATE INDEX IF NOT EXISTS i ON t (a);",
    first: "CREATE INDEX i ON t (a);",
    kind: "index",
    objects: (sql: string) => model(sql).tables.flatMap((item) => item.indexes ?? []),
  },
  {
    different: "CREATE TRIGGER IF NOT EXISTS g AFTER DELETE ON t BEGIN SELECT 1; END;",
    equal: "CREATE TRIGGER IF NOT EXISTS g AFTER INSERT ON t BEGIN SELECT 1; END;",
    first: "CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; END;",
    kind: "trigger",
    objects: (sql: string) => model(sql).triggers!,
  },
]) {
  test(`IF NOT EXISTS over an equal ${kind} has no effect`, () => {
    assert.equal(objects(`${base} ${first} ${equal}`).length, 1);
    assert.deepEqual(model(`${base} ${first} ${equal}`), model(`${base} ${first}`));
  });

  test(`IF NOT EXISTS over a different ${kind} is refused`, () => {
    const diagnostics = diagnosticsOf(`${base} ${first} ${different}`);
    assert.deepEqual(located(diagnostics), [
      { code: "IgnoredIfNotExists", document: undefined, statement: 2 },
    ]);
    assert.match(diagnostics[0]!.message, new RegExp(`differs from the existing ${kind} `));
    // The first object is kept: a later equal declaration still has no effect.
    assert.equal(diagnosticsOf(`${base} ${first} ${different} ${equal}`).length, 1);
  });
}

test("IF NOT EXISTS compares the table without the indexes added to it", () => {
  const table = "CREATE TABLE IF NOT EXISTS t (a);";
  assert.equal(model(`${table} CREATE INDEX i ON t (a); ${table}`).tables[0]!.indexes!.length, 1);
});

test("IF NOT EXISTS over another kind of object or another target is refused", () => {
  const diagnostics = diagnosticsOf("CREATE VIEW x AS SELECT 1; CREATE TABLE IF NOT EXISTS x (a);");
  assert.deepEqual(located(diagnostics), [
    { code: "IgnoredIfNotExists", document: undefined, statement: 1 },
  ]);
  assert.equal(
    diagnostics[0]!.message,
    "CREATE TABLE IF NOT EXISTS x: differs from the existing view and would be skipped",
  );
  assert.deepEqual(
    located(
      diagnosticsOf(
        `${base} CREATE TABLE u (a); CREATE INDEX i ON t (a); CREATE INDEX IF NOT EXISTS i ON u (a);`,
      ),
    ),
    [{ code: "IgnoredIfNotExists", document: undefined, statement: 3 }],
  );
});

const session = [
  "BEGIN",
  "COMMIT",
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
    {
      _tag: "Pragma",
      name: "Foreign_Keys",
      value: { form: "=", value: { _tag: "PragmaName", value: "off" } },
    },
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
    ["VACUUM main.t", "VACUUM"],
    ["ROLLBACK TO", "ROLLBACK"],
    ["RELEASE savepoint", "RELEASE"],
    ["PRAGMA journal_mode=NULL", "PRAGMA"],
    ["DROP TABLE t, u", "DROP"],
    ["DROP SCHEMA s", "DROP"],
    ["alter TABLE t ADD UNIQUE (a)", "ALTER"],
    ["UPDATE t SET a = 1 RETURNING t.*", "UPDATE"],
  ] as const) {
    const error = Effect.runSync(Effect.flip(dialect.parse(`${prefix}${statement};`)));
    assert.ok(error instanceof ParseError, statement);
    assert.equal(error.offset, prefix.length, statement);
    assert.equal(error.message, `The ${word} statement at 2:3 is not supported yet`);
    assert.equal(error.with({ committed: false }).message, error.message);
  }
});

test("an index fails on a column that its table does not have", () => {
  for (const [index, column] of [
    ["CREATE INDEX i ON a (x)", "x"],
    ["CREATE INDEX i ON a (y, X DESC)", "x"],
    ["CREATE INDEX i ON a (lower(x))", "x"],
    ["CREATE INDEX i ON a (y) WHERE x > 0", "x"],
    ["CREATE INDEX i ON a (y) WHERE a.x > 0", "x"],
    // The repository's drivers do not read an unknown double-quoted name as a string.
    ['CREATE INDEX i ON a ("x")', "x"],
    ['CREATE INDEX i ON a (y) WHERE "x" > 0', "x"],
    ["CREATE INDEX i ON a (rowid)", "rowid"],
    ["CREATE INDEX i ON a (oid + 1)", "oid"],
  ] as const) {
    const [diagnostic, ...others] = diagnosticsOf(`CREATE TABLE a (y); ${index};`);
    assert.deepEqual(others, [], index);
    const { code, statement, table } = diagnostic!;
    assert.deepEqual(
      { code, column: diagnostic!.column, statement, table },
      { code: "UndeclaredColumn", column, statement: 1, table: { catalog: "main", name: "a" } },
      index,
    );
    assert.match(diagnostic!.message, /^CREATE INDEX i ON a: column .* is not declared$/, index);
  }
  assert.deepEqual(
    located(
      diagnosticsOf("CREATE TABLE a (y) WITHOUT ROWID; CREATE INDEX i ON a (y) WHERE rowid > 0;"),
    ).map(({ code }) => code),
    ["UndeclaredColumn"],
  );
  // The refused index takes no name.
  assert.deepEqual(
    located(
      diagnosticsOf(
        "CREATE TABLE a (y); CREATE INDEX i ON a (x); CREATE TABLE i (z); DROP TABLE n;",
      ),
    ).map(({ statement }) => statement),
    [1, 3],
  );
});

test("an index on the old name of a renamed column fails", () => {
  // SQLite renames a column by rebuilding its table.
  const renamed =
    "CREATE TABLE a (x); CREATE TABLE n (y); DROP TABLE a; ALTER TABLE n RENAME TO a;";
  assert.deepEqual(located(diagnosticsOf(`${renamed} CREATE INDEX i ON a (x);`)), [
    { code: "UndeclaredColumn", document: undefined, statement: 4 },
  ]);
  model(`${renamed} CREATE INDEX i ON a (y);`);
});

test("an index names the columns and rowid that SQLite accepts", () => {
  for (const index of [
    "CREATE INDEX i ON a (Y)",
    "CREATE INDEX i ON a (y) WHERE rowid > 0 AND oid > 0 AND _rowid_ > 0",
    "CREATE INDEX i ON a (y) WHERE a.y > 0 AND main.a.y > 0",
    "CREATE INDEX i ON a (y) WHERE y IS TRUE",
  ]) {
    model(`CREATE TABLE a (y); ${index};`);
  }
});
