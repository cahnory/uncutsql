import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  dataStatementKeys,
  mergeStatementDecisions,
  prepareStatementDecisions,
  resolveStatementDecisions,
  retypedColumns,
  statementDecisionsRecord,
  statementQuestions,
} from "../src/index.ts";
import type {
  DatabaseSchema,
  DataStatementUse,
  HarmlessWrites,
  StatementAt,
} from "../src/index.ts";

const keys = (...prints: string[]) => dataStatementKeys(prints.map((print) => ({ print })));

test("a key is the sha256 of the print and the occurrence", () => {
  assert.deepEqual(keys("abc"), [
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad.1",
  ]);
});

test("moving a statement keeps its key", () => {
  const [a, b] = keys("DELETE FROM t", "UPDATE t SET a = 1");
  const [b2, a2] = keys("UPDATE t SET a = 1", "DELETE FROM t");
  assert.equal(a, a2);
  assert.equal(b, b2);
});

test("an edit changes the key", () => {
  assert.notEqual(keys("UPDATE t SET a = 1")[0], keys("UPDATE t SET a = 2")[0]);
});

test("identical statements get distinct occurrences, in file order", () => {
  const [first, other, second] = keys("DELETE FROM t", "DELETE FROM u", "DELETE FROM t");
  assert.ok(first!.endsWith(".1"));
  assert.ok(second!.endsWith(".2"));
  assert.ok(other!.endsWith(".1"));
  assert.equal(first!.split(".")[0], second!.split(".")[0]);
});

const id = { name: "users" };
const use = (over: Partial<DataStatementUse> & { print: string }): DataStatementUse => ({
  kind: "update",
  overwrites: [],
  reads: { columns: [], tables: [] },
  statement: 0,
  target: id,
  writes: { columns: [], tables: [id] },
  ...over,
});
const update = (print: string, overwrites: string[], condition?: string, statement = 0) =>
  use({ ...(condition ? { condition } : {}), overwrites, print, statement });
const ask = (uses: DataStatementUse[], harmlessWrites?: readonly HarmlessWrites[]) =>
  statementQuestions({ file: "up", uses, ...(harmlessWrites ? { harmlessWrites } : {}) });

test("without harmless writes every overwrite asks", () => {
  const first = update("UPDATE users SET age = 1", ["age"], undefined, 2);
  const replace = use({
    kind: "insert",
    overwrites: "every column",
    print: "REPLACE",
    statement: 4,
  });
  assert.equal(ask([first, replace]).length, 2);
  assert.equal(ask([first, replace], []).length, 2);
});

test("only the columns that are not harmless are asked about, per statement", () => {
  const both = update("UPDATE users SET age = 1, email = 2", ["age", "email"], undefined, 2);
  const [q] = ask([both], [{ columns: ["age"], statement: 2 }]);
  assert.match(q!.question, /overwrites `users\.email` on every row$/);
  assert.equal(ask([both], [{ columns: ["age", "email"], statement: 2 }]).length, 0);
  assert.equal(ask([both], [{ columns: "every column", statement: 2 }]).length, 0);
  assert.equal(ask([both], [{ columns: ["age", "email"], statement: 3 }]).length, 1);
});

test("a replacement of every column asks unless every column is harmless", () => {
  const replace = use({ kind: "insert", overwrites: "every column", print: "REPLACE" });
  const [q] = ask([replace], [{ columns: ["id", "email"], statement: 0 }]);
  assert.match(q!.question, /replaces existing rows of `users` on every row$/);
  assert.equal(ask([replace], [{ columns: "every column", statement: 0 }]).length, 0);
});

test("an UPDATE of an overwritten column names its condition", () => {
  const [q] = ask([update("UPDATE users SET email = 'x'", ["email"], "id > 3", 2)]);
  assert.equal(
    q!.question,
    "statement 3 of draft.up.sql (`UPDATE users SET email = 'x'`) overwrites `users.email` on every row matching id > 3",
  );
});

test("INSERT without overwrites never asks", () => {
  assert.equal(ask([use({ kind: "insert", print: "INSERT INTO users VALUES (1)" })]).length, 0);
});

test("DELETE and TRUNCATE ask, also when every column is harmless", () => {
  const del = use({ kind: "delete", print: "DELETE FROM fresh", target: { name: "fresh" } });
  const trunc = use({ kind: "truncate", print: "TRUNCATE fresh", target: { name: "fresh" } });
  const questions = ask([del, trunc], [{ columns: "every column", statement: 0 }]);
  assert.equal(questions.length, 2);
  assert.match(questions[0]!.question, /deletes rows of `fresh` on every row/);
});

test("an unresolved statement asks one question saying it may write anything", () => {
  const u = use({
    overwrites: "every column",
    print: "UPDATE nope SET a = 1",
    writes: "every table",
  });
  const [q] = ask([u], [{ columns: "every column", statement: 0 }]);
  assert.match(q!.question, /may write or delete anything/);
});

test("documents are sorted and resolve, merge and record work", async () => {
  const uses = [
    update("UPDATE users SET email = 'x'", ["email"]),
    use({ kind: "delete", print: "DELETE FROM users" }),
  ];
  const doc = Effect.runSync(
    prepareStatementDecisions([
      { file: "up", uses },
      { file: "down", uses: [uses[1]!] },
    ]),
  );
  assert.deepEqual(
    doc.decisions.map((d) => d.file),
    ["down", "up", "up"],
  );
  await assert.rejects(Effect.runPromise(resolveStatementDecisions(doc, doc)), /pending/);
  const answered = {
    ...doc,
    decisions: doc.decisions.map((d) => ({ ...d, resolution: { action: "accept" } })),
  };
  const records = await Effect.runPromise(resolveStatementDecisions(doc, answered));
  assert.equal(records.up.length, 2);
  assert.equal(records.down.length, 1);
  assert.ok(records.up[0]!.key < records.up[1]!.key);
  await assert.rejects(
    Effect.runPromise(
      resolveStatementDecisions(doc, {
        decisions: [
          ...answered.decisions,
          { file: "up", key: "gone", resolution: { action: "accept" } },
        ],
      }),
    ),
    /unknown/,
  );
  const fewer = Effect.runSync(prepareStatementDecisions([{ file: "up", uses: [uses[1]!] }]));
  const merged = mergeStatementDecisions(fewer, answered);
  assert.equal(merged.decisions.length, 1);
  assert.equal(merged.decisions[0]!.resolution?.action, "accept");
  assert.deepEqual(
    statementDecisionsRecord(merged.decisions, "up").map((r) => r.key),
    [fewer.decisions[0]!.key],
  );
  assert.equal(statementDecisionsRecord(fewer.decisions, "up").length, 0);
});

test("risks join a statement's question or form one, without changing keys", () => {
  const overwrite = update("UPDATE users SET email = ''", ["email"], undefined, 1);
  const filled = update("UPDATE users SET age = 1", ["age"], undefined, 3);
  const uses = [overwrite, filled];
  const risks = [
    { statement: 1, text: "changes `users.email`" },
    { statement: 3, text: "copies only some rows" },
    { statement: 3, text: "changes `users.id`" },
  ];
  const harmlessWrites: HarmlessWrites[] = [{ columns: ["age"], statement: 3 }];
  const plain = statementQuestions({ file: "up", harmlessWrites, uses });
  const risky = statementQuestions({ file: "up", harmlessWrites, risks, uses });
  const [first, second] = dataStatementKeys(uses);
  assert.deepEqual(
    risky.map((item) => item.key),
    [first, second],
  );
  assert.equal(risky[0]!.question, `${plain[0]!.question}; it also changes \`users.email\``);
  assert.equal(
    risky[1]!.question,
    "statement 4 of draft.up.sql (`UPDATE users SET age = 1`) copies only some rows; changes `users.id`",
  );
});

test("a risk on a statement without a use is a caller bug", () => {
  assert.throws(
    () =>
      Effect.runSync(
        prepareStatementDecisions([
          { file: "down", risks: [{ statement: 4, text: "x" }], uses: [] },
        ]),
      ),
    /statement 5 of draft\.down\.sql/,
  );
});

test("retypedColumns names the used columns whose type differs between two places", () => {
  const table = { name: "t" };
  const schema = (...types: [string, string][]): DatabaseSchema => ({
    tables: [
      {
        columns: types.map(([name, dataType]) => ({ constraints: [], dataType, key: name, name })),
        constraints: [],
        identity: table,
        name: "t",
        options: {},
      },
    ],
  });
  const use = (...columns: string[]) => ({
    reads: { columns: columns.map((column) => ({ column, table })), tables: [table] },
    writes: { columns: [], tables: [] },
  });
  const original = schema(["a", "integer"], ["b", "text"], ["gone", "text"], ["unused", "text"]);
  const now = schema(["a", "real"], ["b", "text"], ["new", "text"], ["unused", "blob"]);
  const names = (before: StatementAt["use"], after: StatementAt["use"]) =>
    retypedColumns({ schema: original, use: before }, { schema: now, use: after }).map(
      (change) => change.after.column.name,
    );
  const used = use("a", "b", "gone", "new");
  assert.deepEqual(names(used, used), ["a"]);
  // A column that the statement names on one side only is left to the name findings.
  assert.deepEqual(names(used, use("b")), []);
  const unresolved = { reads: "every table", writes: "every table" } as const;
  assert.deepEqual(names(unresolved, unresolved), ["a", "unused"]);
});

test("a destructive part of a WITH asks for its own table, whatever the main statement is", () => {
  const other = { name: "orders" };
  const select = use({
    kind: "query",
    overwrites: [],
    parts: [{ kind: "delete", overwrites: [], target: other }],
    print: "WITH d AS (DELETE FROM orders RETURNING *) SELECT * FROM d",
  });
  const [q] = ask([select]);
  assert.match(q!.question, /deletes rows of `orders`$/);
  const insert = use({
    kind: "insert",
    parts: [{ kind: "update", overwrites: ["age"], target: other }],
    print: "WITH u AS (UPDATE orders SET age = 1 RETURNING *) INSERT INTO users SELECT * FROM u",
  });
  const [r] = ask([insert], [{ columns: "every column", statement: 0 }]);
  assert.match(r!.question, /^statement 1 .* overwrites `orders.age`$/);
  assert.equal(
    ask([
      use({
        kind: "query",
        parts: [{ kind: "insert", overwrites: [], target: other }],
        print: "q",
      }),
    ]).length,
    0,
  );
});
