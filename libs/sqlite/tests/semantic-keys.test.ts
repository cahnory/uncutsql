import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import { decodeDatabaseSchema } from "@uncutsql/core";
import type { DatabaseSchema, SemanticForeignKey } from "@uncutsql/core";

import { toDatabaseSchema } from "../src/database.ts";
import { schema } from "../src/schema.ts";
import { resolveTableKeys } from "../src/semantic-keys.ts";

const model = (sql: string) =>
  Effect.runSync(schema.decode(sql).pipe(Effect.flatMap(toDatabaseSchema)));
const resolve = (input: DatabaseSchema) => {
  const restored = Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(input))));
  const result = resolveTableKeys(input);
  assert.deepEqual(resolveTableKeys(restored), result);
  return result;
};
const identity = (name: string, catalog = "main") => ({ catalog, name });
const edge = (
  columns: readonly string[],
  target: ReturnType<typeof identity>,
  referenced: readonly string[],
): SemanticForeignKey => ({
  columns,
  target: { columns: referenced, status: "resolved", table: target },
});

test("ordered keys and direct foreign-key edges through chains, self-references and cycles", () => {
  const sql = `
    CREATE TABLE Root (ID INTEGER PRIMARY KEY, Email TEXT UNIQUE);
    CREATE TABLE Middle (ID INT PRIMARY KEY REFERENCES Root(iD), Email REFERENCES Root(EMAIL));
    CREATE TABLE Leaf (ID INT REFERENCES Middle);
    CREATE TABLE Self (ID INTEGER PRIMARY KEY REFERENCES Self);
    CREATE TABLE LeftSide (ID INT PRIMARY KEY REFERENCES RightSide);
    CREATE TABLE RightSide (ID INT PRIMARY KEY REFERENCES LeftSide);
    CREATE TABLE Pair (A TEXT, B TEXT, PRIMARY KEY (B DESC, A), UNIQUE (A, B DESC));
    CREATE TABLE PairChild (X, Y, FOREIGN KEY (Y, X) REFERENCES Pair);
    CREATE TABLE Reversed (X, Y, FOREIGN KEY (Y, X) REFERENCES Pair(A, B));
    CREATE TABLE UniquePair (A, B, UNIQUE (B DESC, A));
    CREATE TABLE UniqueChild (X, Y, FOREIGN KEY (X, Y) REFERENCES UniquePair(A, B));
  `;
  const result = resolve(model(sql));
  assert.deepEqual(result.diagnostics, []);
  const byName = new Map(result.tables.map((table) => [table.identity.name, table]));
  assert.deepEqual(byName.get("root")?.keys, [
    { columns: ["id"], kind: "primary" },
    { columns: ["email"], kind: "unique" },
  ]);
  assert.deepEqual(byName.get("pair")?.keys, [
    { columns: ["b", "a"], kind: "primary" },
    { columns: ["a", "b"], kind: "unique" },
  ]);
  assert.deepEqual(byName.get("middle")?.foreignKeys, [
    edge(["id"], identity("root"), ["id"]),
    edge(["email"], identity("root"), ["email"]),
  ]);
  for (const [child, parent] of [
    ["leaf", "middle"],
    ["self", "self"],
    ["leftside", "rightside"],
    ["rightside", "leftside"],
  ] as const) {
    assert.deepEqual(byName.get(child)?.foreignKeys, [edge(["id"], identity(parent), ["id"])]);
  }
  assert.deepEqual(byName.get("pairchild")?.foreignKeys, [
    edge(["y", "x"], identity("pair"), ["b", "a"]),
  ]);
  assert.deepEqual(byName.get("reversed")?.foreignKeys, [
    edge(["y", "x"], identity("pair"), ["a", "b"]),
  ]);
  assert.deepEqual(byName.get("uniquechild")?.foreignKeys, [
    edge(["x", "y"], identity("uniquepair"), ["a", "b"]),
  ]);

  using database = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
  database.exec(sql);
  database.exec(`
    INSERT INTO Pair VALUES ('a', 'b');
    INSERT INTO PairChild VALUES ('a', 'b');
    INSERT INTO Reversed VALUES ('b', 'a');
    INSERT INTO UniquePair VALUES ('a', 'b');
    INSERT INTO UniqueChild VALUES ('a', 'b');
  `);
  assert.throws(
    () => database.exec("INSERT INTO Reversed VALUES ('a', 'b')"),
    /FOREIGN KEY constraint failed/,
  );
});

test("catalog-local lookup folds only ASCII and keeps quoted dots within names", () => {
  const sql = `
    CREATE TABLE Main.Parent (MainID INTEGER PRIMARY KEY);
    CREATE TEMP TABLE Parent (TempID INTEGER PRIMARY KEY);
    CREATE TABLE "Aux.Db".Parent (AuxID TEXT);
    CREATE UNIQUE INDEX "Aux.Db".ParentKey ON Parent(AuxID);
    CREATE TABLE "Aux.Db"."Aux.Db.Parent" ("Key.Part" TEXT PRIMARY KEY);
    CREATE TABLE "Aux.Db"."Ä" (ID TEXT PRIMARY KEY);
    CREATE TABLE "Aux.Db"."ä" (OtherID TEXT PRIMARY KEY);
    CREATE TABLE Main.Child (X REFERENCES PARENT);
    CREATE TEMP TABLE Child (X REFERENCES Parent);
    CREATE TABLE "Aux.Db".Child (
      X REFERENCES Parent(aUXid),
      Y REFERENCES "aUX.dB.pARENT"("KEY.pART"),
      Z REFERENCES "Ä"
    );
    CREATE TEMP TABLE OnlyMain (X REFERENCES "Aux.Db.Parent"("Key.Part"));
  `;
  const result = resolve(model(sql));
  const [main, temp, aux, onlyMain] = result.tables.slice(-4);
  assert.deepEqual(main?.foreignKeys, [edge(["x"], identity("parent"), ["mainid"])]);
  assert.deepEqual(temp?.foreignKeys, [edge(["x"], identity("parent", "temp"), ["tempid"])]);
  assert.deepEqual(aux?.foreignKeys, [
    edge(["x"], identity("parent", "aux.db"), ["auxid"]),
    edge(["y"], identity("aux.db.parent", "aux.db"), ["key.part"]),
    edge(["z"], identity("Ä", "aux.db"), ["id"]),
  ]);
  assert.deepEqual(onlyMain?.foreignKeys, [
    {
      columns: ["x"],
      target: {
        columnNames: ["Key.Part"],
        name: "Aux.Db.Parent",
        status: "unresolved",
        table: identity("aux.db.parent", "temp"),
      },
    },
  ]);
  assert.equal(result.diagnostics[0]?.code, "sqlite.foreign-key.missing-target");
  assert.equal(result.diagnostics.length, 1);

  using database = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
  database.exec(`
    ATTACH DATABASE ':memory:' AS "Aux.Db";
    ${sql}
    INSERT INTO Main.Parent VALUES (1);
    INSERT INTO Temp.Parent VALUES (2);
    INSERT INTO "Aux.Db".Parent VALUES ('a');
    INSERT INTO "Aux.Db"."Aux.Db.Parent" VALUES ('b');
    INSERT INTO "Aux.Db"."Ä" VALUES ('c');
    INSERT INTO Main.Child VALUES (1);
    INSERT INTO Temp.Child VALUES (2);
    INSERT INTO "Aux.Db".Child VALUES ('a', 'b', 'c');
  `);
  assert.throws(
    () => database.exec("INSERT INTO Temp.Child VALUES (1)"),
    /FOREIGN KEY constraint failed/,
  );
  assert.throws(
    () => database.exec("INSERT INTO Temp.OnlyMain VALUES ('b')"),
    /no such table: temp\.Aux\.Db\.Parent/i,
  );
});

for (const [label, parent, reference, declaredKey, eligible] of [
  [
    "inherited index collation",
    "CREATE TABLE p (a TEXT COLLATE NOCASE); CREATE UNIQUE INDEX i ON p(a DESC)",
    "(A)",
    "unique",
    true,
  ],
  [
    "explicit index collation",
    "CREATE TABLE p (a TEXT COLLATE NOCASE); CREATE UNIQUE INDEX i ON p((a) COLLATE BINARY COLLATE nocase)",
    "(a)",
    "unique",
    true,
  ],
  [
    "different index collation",
    "CREATE TABLE p (a TEXT COLLATE NOCASE); CREATE UNIQUE INDEX i ON p(a COLLATE BINARY)",
    "(a)",
    "unique",
    false,
  ],
  [
    "later column collations",
    "CREATE TABLE p (a TEXT UNIQUE COLLATE NOCASE COLLATE RTRIM)",
    "(a)",
    "unique",
    true,
  ],
  [
    "different table unique collation",
    "CREATE TABLE p (a TEXT, UNIQUE (a COLLATE NOCASE))",
    "(a)",
    "unique",
    false,
  ],
  [
    "same table unique collation",
    "CREATE TABLE p (a TEXT COLLATE NOCASE, UNIQUE (a COLLATE nocase))",
    "(a)",
    "unique",
    true,
  ],
  [
    "different explicit primary collation",
    "CREATE TABLE p (a TEXT, PRIMARY KEY (a COLLATE NOCASE))",
    "(a)",
    "primary",
    false,
  ],
  [
    "implicit primary collation",
    "CREATE TABLE p (a TEXT, PRIMARY KEY (a COLLATE NOCASE))",
    "",
    "primary",
    true,
  ],
  [
    "named rowid parent",
    'CREATE TABLE p (a "INTEGER", PRIMARY KEY (a COLLATE NOCASE DESC))',
    "(a)",
    "primary",
    true,
  ],
  [
    "integer primary in WITHOUT ROWID",
    "CREATE TABLE p (a INTEGER, PRIMARY KEY (a COLLATE NOCASE DESC)) WITHOUT ROWID",
    "(a)",
    "primary",
    true,
  ],
  ["rowid storage alias", "CREATE TABLE p (a INTEGER PRIMARY KEY)", "(rowid)", "primary", false],
  [
    "inexact integer declaration",
    "CREATE TABLE p (a INT, PRIMARY KEY (a COLLATE NOCASE))",
    "(a)",
    "primary",
    false,
  ],
  [
    "partial unique index",
    "CREATE TABLE p (a TEXT); CREATE UNIQUE INDEX i ON p(a) WHERE a IS NOT NULL",
    "(a)",
    null,
    false,
  ],
  [
    "expression index",
    "CREATE TABLE p (a TEXT); CREATE UNIQUE INDEX i ON p(lower(a))",
    "(a)",
    null,
    false,
  ],
  ["non-unique index", "CREATE TABLE p (a TEXT); CREATE INDEX i ON p(a)", "(a)", null, false],
  [
    "legacy quoted index column",
    "CREATE TABLE p (a TEXT); CREATE UNIQUE INDEX i ON p('a')",
    "(a)",
    "unique",
    true,
  ],
  [
    "only unique key with implicit reference",
    "CREATE TABLE p (a TEXT UNIQUE)",
    "",
    "unique",
    false,
  ],
] as const) {
  test(`SQLite parent-key eligibility for ${label}`, () => {
    const sql = `${parent}; CREATE TABLE c (x REFERENCES p${reference});`;
    const result = resolve(model(sql));
    assert.deepEqual(
      result.tables[0]?.keys,
      declaredKey ? [{ columns: ["a"], kind: declaredKey }] : [],
    );
    assert.equal(
      result.tables[1]?.foreignKeys[0]?.target.status,
      eligible ? "resolved" : "unresolved",
    );
    assert.equal(result.diagnostics.length, eligible ? 0 : 1);

    using database = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
    database.exec(sql);
    if (eligible) {
      database.exec("INSERT INTO p VALUES (1); INSERT INTO c VALUES (1);");
    } else {
      assert.throws(() => database.prepare("INSERT INTO c VALUES (?)"), /foreign key mismatch/);
    }
  });
}

test("equivalent eligible indexes do not make explicit composite targets ambiguous", () => {
  const sql = `
    CREATE TABLE p (a TEXT COLLATE NOCASE, b TEXT, extra);
    CREATE UNIQUE INDEX ix_first ON p (a, b DESC);
    CREATE UNIQUE INDEX ix_second ON p (b, a COLLATE nocase);
    CREATE TABLE c (x, y, FOREIGN KEY (x, y) REFERENCES p(b, a));
  `;
  const result = resolve(model(sql));
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.tables[0]?.keys, [
    { columns: ["a", "b"], kind: "unique" },
    { columns: ["b", "a"], kind: "unique" },
  ]);
  assert.deepEqual(result.tables[1]?.foreignKeys, [edge(["x", "y"], identity("p"), ["b", "a"])]);
  using database = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
  database.exec(sql);
  database.exec("INSERT INTO p VALUES ('NAME', 'b', NULL); INSERT INTO c VALUES ('b', 'name');");
  assert.throws(
    () => database.exec("INSERT INTO c VALUES ('name', 'b')"),
    /FOREIGN KEY constraint failed/,
  );
});

test("WITHOUT ROWID removes redundant primary terms before implicit FK pairing", () => {
  const sql = `
    CREATE TABLE p (a TEXT, b TEXT, PRIMARY KEY (b, a, B DESC)) WITHOUT ROWID;
    CREATE TABLE c (x, y, FOREIGN KEY (x, y) REFERENCES p);
  `;
  const result = resolve(model(sql));
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.tables[0]?.keys, [{ columns: ["b", "a"], kind: "primary" }]);
  assert.deepEqual(result.tables[1]?.foreignKeys, [edge(["x", "y"], identity("p"), ["b", "a"])]);
  using database = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
  database.exec(sql);
  database.exec("INSERT INTO p VALUES ('a', 'b'); INSERT INTO c VALUES ('b', 'a');");
});

test("repeated index columns cannot yield a positional explicit FK edge", () => {
  const sql = `
    CREATE TABLE p (a TEXT, b TEXT);
    CREATE UNIQUE INDEX i ON p (a, a);
    CREATE TABLE c (x, y, FOREIGN KEY (x, y) REFERENCES p(a, b));
  `;
  const result = resolve(model(sql));
  assert.equal(result.tables[1]?.foreignKeys[0]?.target.status, "unresolved");
  assert.equal(result.diagnostics[0]?.code, "sqlite.foreign-key.ambiguous-target");
  using database = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
  database.exec(sql);
  database.exec("INSERT INTO p VALUES ('a', 'b'); INSERT INTO c VALUES ('a', 'unchecked');");
});

test("unresolved keys retain declared target identity and explain what to fix", () => {
  const input = model(`
    CREATE TABLE Pair (a, b, PRIMARY KEY (b, a)) WITHOUT ROWID;
    CREATE VIEW ParentView AS SELECT a FROM Pair;
    CREATE TABLE Child (
      ImplicitArity REFERENCES Pair,
      AbsentTable REFERENCES "Missing.Table"("The.Key"),
      AbsentColumn REFERENCES Pair("Missing.Column"),
      Ineligible REFERENCES Pair(a),
      ViewTarget REFERENCES ParentView(a),
      ExplicitArity, OtherValue,
      FOREIGN KEY (ExplicitArity, OtherValue) REFERENCES Pair(a)
    );
  `);
  const result = resolve(input);
  const child = identity("child");
  assert.deepEqual(
    result.diagnostics.map(({ code, severity, subjects }) => [
      code,
      severity,
      subjects.map(({ identity }) => identity),
    ]),
    [
      ["sqlite.foreign-key.arity-mismatch", "error", [child, identity("pair")]],
      ["sqlite.foreign-key.missing-target", "error", [child, identity("missing.table")]],
      ["sqlite.foreign-key.missing-target", "error", [child, identity("pair")]],
      ["sqlite.foreign-key.ineligible-target", "error", [child, identity("pair")]],
      ["sqlite.foreign-key.ineligible-target", "error", [child, identity("parentview")]],
      ["sqlite.foreign-key.arity-mismatch", "error", [child, identity("pair")]],
    ],
  );
  assert.deepEqual(
    result.tables[1]?.foreignKeys.map(({ target }) => target),
    [
      { name: "Pair", status: "unresolved", table: identity("pair") },
      {
        columnNames: ["The.Key"],
        name: "Missing.Table",
        status: "unresolved",
        table: identity("missing.table"),
      },
      {
        columnNames: ["Missing.Column"],
        name: "Pair",
        status: "unresolved",
        table: identity("pair"),
      },
      { columnNames: ["a"], name: "Pair", status: "unresolved", table: identity("pair") },
      {
        columnNames: ["a"],
        name: "ParentView",
        status: "unresolved",
        table: identity("parentview"),
      },
      { columnNames: ["a"], name: "Pair", status: "unresolved", table: identity("pair") },
    ],
  );
  assert.match(result.diagnostics[0]!.message, /2 key columns for 1 child columns/);
  assert.match(
    result.diagnostics[1]!.message,
    /Declare the parent table in the child table's catalog/,
  );
  assert.match(result.diagnostics[2]!.message, /Parent column "Missing\.Column" is missing/);
});

test("ambiguous restored parent identities, primary keys and columns remain unresolved", () => {
  const base = model(
    "CREATE TABLE p (id PRIMARY KEY); CREATE TABLE c (x REFERENCES p, y REFERENCES p(ID));",
  );
  const [parent, child] = base.tables;
  assert.ok(parent && child);
  const duplicate = resolve({ tables: [parent, parent, child] });
  assert.deepEqual(
    duplicate.diagnostics.map(({ code }) => code),
    ["sqlite.foreign-key.ambiguous-target", "sqlite.foreign-key.ambiguous-target"],
  );
  assert.deepEqual(
    duplicate.tables[2]?.foreignKeys.map(({ target }) => target.status),
    ["unresolved", "unresolved"],
  );

  const twoPrimary = model(
    "CREATE TABLE p (id PRIMARY KEY, code PRIMARY KEY); CREATE TABLE c (x REFERENCES p);",
  );
  const ambiguousPK = resolve(twoPrimary);
  assert.equal(ambiguousPK.diagnostics[0]?.code, "sqlite.foreign-key.ambiguous-target");
  assert.match(ambiguousPK.diagnostics[0]!.message, /Declare exactly one parent primary key/);

  const column = parent.columns[0]!;
  const duplicateColumn = resolve({ tables: [{ ...parent, columns: [column, column] }, child] });
  assert.equal(duplicateColumn.diagnostics[1]?.code, "sqlite.foreign-key.ambiguous-target");
  assert.match(
    duplicateColumn.diagnostics[1]!.message,
    /Parent column "ID" has multiple declarations/,
  );
});
