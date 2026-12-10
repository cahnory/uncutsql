// Transactions and savepoints in static replay (ADR 0053 Decision 4), and the statements that
// cannot run in the migration's transaction (ADR 0045 Decision 4.3).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DataStatementUse, SchemaDiffError, StatementFlow } from "@uncutsql/core";

import { dialect, toDatabaseSchema } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const model = (sql: string) => Effect.runSync(toDatabaseSchema(parse(sql)));

const failures = (...documents: readonly string[]) => {
  const ast =
    documents.length === 1 ? parse(documents[0]!) : dialect.combineSchemas!(documents.map(parse));
  const result = Effect.runSync(Effect.result(toDatabaseSchema(ast)));
  return result._tag === "Success" ? [] : (result.failure as SchemaDiffError).diagnostics;
};

const codes = (...documents: readonly string[]) =>
  failures(...documents).map(({ code, statement }) => `${code}@${statement}`);

const table = "CREATE TABLE t (a, b);";

test("every transaction form round-trips with the words it was written with", () => {
  const forms = [
    "BEGIN",
    "BEGIN TRANSACTION",
    ...["DEFERRED", "IMMEDIATE", "EXCLUSIVE"].flatMap((mode) => [
      `BEGIN ${mode}`,
      `BEGIN ${mode} TRANSACTION`,
    ]),
    "COMMIT",
    "COMMIT TRANSACTION",
    "END",
    "END TRANSACTION",
    "ROLLBACK",
    "ROLLBACK TRANSACTION",
    'ROLLBACK TO "sp"',
    'ROLLBACK TO SAVEPOINT "sp"',
    'ROLLBACK TRANSACTION TO "sp"',
    'ROLLBACK TRANSACTION TO SAVEPOINT "sp"',
    'SAVEPOINT "sp1"',
    'RELEASE "sp"',
    'RELEASE SAVEPOINT "sp"',
  ];
  const source = `${forms.join(";\n")};`;
  assert.equal(Effect.runSync(dialect.format(parse(source))), source);
  assert.deepEqual(parse("rollback transaction to savepoint sp; release 'a b'; end"), [
    { _tag: "Rollback", to: { name: "sp", savepoint: true }, transaction: true },
    { _tag: "Release", name: "a b" },
    { _tag: "Commit", keyword: "END" },
  ]);
});

test("ROLLBACK TO restores the structure at its savepoint and keeps the savepoint", () => {
  const script = `${table}
    SAVEPOINT sp;
    CREATE TABLE u (a);
    CREATE INDEX i ON t (a);
    CREATE VIEW v AS SELECT a FROM t;
    CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; END;
    ALTER TABLE t ADD COLUMN c;
    ALTER TABLE t RENAME TO w;
    ROLLBACK TO SP;`;
  assert.deepEqual(model(script), model(table));
  // The savepoint stays, and the names that were rolled back are free again.
  assert.deepEqual(
    model(`${script} CREATE INDEX i ON t (b); ROLLBACK TO sp; RELEASE sp;`),
    model(table),
  );
});

test("ROLLBACK restores the structure at the transaction start", () => {
  for (const start of ["BEGIN", "BEGIN EXCLUSIVE TRANSACTION", "SAVEPOINT first"]) {
    assert.deepEqual(
      model(`${table} ${start}; DROP TABLE t; SAVEPOINT sp; CREATE TABLE u (a); ROLLBACK;`),
      model(table),
      start,
    );
    assert.deepEqual(codes(`${start}; ROLLBACK; ROLLBACK;`), ["UnmatchedTransaction@2"], start);
  }
});

test("a rolled back section leaves no failed name or pending reference", () => {
  // The failed CREATE would silence the later report of the missing table.
  assert.deepEqual(codes("BEGIN; CREATE INDEX i ON u (a); ROLLBACK; DROP TABLE u;"), [
    "UndeclaredTable@1",
    "UndeclaredTable@3",
  ]);
  const view = `${table} CREATE VIEW v AS SELECT a FROM t;`;
  assert.deepEqual(codes(`${view} BEGIN; DROP TABLE t; ROLLBACK;`), []);
});

test("an unmatched statement is UnmatchedTransaction at its statement", () => {
  for (const [script, at, verb, message] of [
    ["ROLLBACK", 0, "ROLLBACK", "ROLLBACK: no transaction is open"],
    ["ROLLBACK TO sp", 0, "ROLLBACK TO", "ROLLBACK TO sp: no savepoint sp is open"],
    ["BEGIN; ROLLBACK TO sp", 1, "ROLLBACK TO", "ROLLBACK TO sp: no savepoint sp is open"],
    ["RELEASE sp", 0, "RELEASE", "RELEASE sp: no savepoint sp is open"],
    ["COMMIT", 0, "COMMIT", "COMMIT: no transaction is open"],
    ["END", 0, "END", "END: no transaction is open"],
    ["BEGIN; BEGIN IMMEDIATE", 1, "BEGIN", "BEGIN: a transaction is already open"],
    ["SAVEPOINT a; BEGIN", 1, "BEGIN", "BEGIN: a transaction is already open"],
    ["SAVEPOINT sp; RELEASE sp; COMMIT", 2, "COMMIT", "COMMIT: no transaction is open"],
    ["SAVEPOINT sp; COMMIT; RELEASE sp", 2, "RELEASE", "RELEASE sp: no savepoint sp is open"],
    [
      "BEGIN; SAVEPOINT sp; RELEASE sp; ROLLBACK TO sp",
      3,
      "ROLLBACK TO",
      "ROLLBACK TO sp: no savepoint sp is open",
    ],
    [
      "SAVEPOINT a; SAVEPOINT b; ROLLBACK TO a; RELEASE b",
      3,
      "RELEASE",
      "RELEASE b: no savepoint b is open",
    ],
  ] as const) {
    assert.deepEqual(
      failures(`${script};`).map((item) => [item.code, item.statement, item.table, item.message]),
      [["UnmatchedTransaction", at, { catalog: "main", name: verb }, message]],
      script,
    );
  }
});

test("RELEASE drops the most recent savepoint of the name and those after it", () => {
  assert.deepEqual(codes("BEGIN; SAVEPOINT sp; RELEASE sp; COMMIT;"), []);
  assert.deepEqual(
    model(`SAVEPOINT s; ${table} SAVEPOINT s; CREATE TABLE u (a); RELEASE s; ROLLBACK TO s;`),
    { tables: [] },
  );
});

test("each document starts with no open transaction", () => {
  assert.deepEqual(codes("BEGIN;", "BEGIN; COMMIT;"), []);
  assert.deepEqual(
    failures("SAVEPOINT sp;", "RELEASE sp;").map(({ code, document }) => `${code}@${document}`),
    ["UnmatchedTransaction@1"],
  );
});

test("the data flow leaves out the effects of a rolled back section", () => {
  const sql = `${table}
    BEGIN;
    SAVEPOINT sp;
    CREATE TABLE u (a);
    INSERT INTO u (a) SELECT 1;
    ROLLBACK TO sp;
    UPDATE t SET a = 1;
    COMMIT;`;
  const flows: readonly StatementFlow[] = Effect.runSync(dialect.toDataFlow!(parse(sql)));
  assert.deepEqual(
    flows.map((flow) => (flow._tag === "DataFlow" ? flow.write : flow.steps.map((s) => s._tag))),
    [["TableCreated"], [], [], [], [], [], "update", []],
  );
  const uses: DataStatementUse[] = [];
  Effect.runSync(
    toDatabaseSchema(parse(sql), "after", { onDataStatement: (use) => uses.push(use) }),
  );
  assert.deepEqual(
    uses.map((use) => use.kind),
    ["insert", "update"],
  );
});

test("the transaction rules hold for every BEGIN form, closed by COMMIT or END", () => {
  for (const mode of ["", " DEFERRED", " IMMEDIATE", " EXCLUSIVE TRANSACTION"]) {
    for (const end of ["COMMIT", "END", "END TRANSACTION"]) {
      assert.deepEqual(
        codes(`${table}\nSELECT 1;\nBEGIN${mode};\nPRAGMA foreign_keys = ON;\n${end};\nSELECT 1;`),
        [
          "DataStatementOutsideTransaction@1",
          "PragmaInTransaction@3",
          "DataStatementOutsideTransaction@5",
        ],
        `${mode} ${end}`,
      );
    }
  }
});

test("PRAGMA foreign_keys inside the envelope is diagnosed at its statement", () => {
  assert.deepEqual(codes(`BEGIN;\n${table}\nPRAGMA foreign_keys = ON;\nCOMMIT;`), [
    "PragmaInTransaction@2",
  ]);
});

test("PRAGMA foreign_keys around the envelope, as generated, is accepted", () => {
  assert.deepEqual(
    codes(`PRAGMA foreign_keys = OFF;\nBEGIN;\n${table}\nCOMMIT;\nPRAGMA foreign_keys = ON;`),
    [],
  );
});

test("a data statement outside the envelope is diagnosed", () => {
  assert.deepEqual(
    codes(`${table}\nINSERT INTO t (a) SELECT 1;\nBEGIN;\nCOMMIT;\nUPDATE t SET a = 2;`),
    ["DataStatementOutsideTransaction@1", "DataStatementOutsideTransaction@4"],
  );
  assert.match(
    Effect.runSync(
      Effect.flip(
        toDatabaseSchema(Effect.runSync(dialect.parse(`${table}\nBEGIN;\nCOMMIT;\nSELECT 1;`))),
      ),
    ).message,
    /outside the migration's transaction/,
  );
});

test("a data statement inside the envelope is accepted", () => {
  assert.deepEqual(codes(`${table}\nBEGIN;\nINSERT INTO t (a) SELECT 1;\nCOMMIT;`), []);
});

test("a script without an envelope is unaffected", () => {
  assert.deepEqual(
    codes(`PRAGMA foreign_keys = ON;\n${table}\nINSERT INTO t (a) SELECT 1;\nSELECT * FROM t;`),
    [],
  );
});
