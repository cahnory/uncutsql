import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  dataStatementKeys,
  mergeStatementDecisions,
  prepareStatementDecisions,
  resolveStatementDecisions,
  statementDecisionsRecord,
  statementQuestions,
} from "../src/index.ts";
import type { DatabaseSchema, DataStatementUse, StatementRenameAnswer } from "../src/index.ts";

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

const table = (name: string, ...columns: string[]) => ({
  columns: columns.map((column) => ({
    constraints: [],
    dataType: "text",
    key: column,
    name: column,
  })),
  constraints: [],
  identity: { name },
  name,
  options: {},
});
const parent = { tables: [table("users", "id", "email")] } as unknown as DatabaseSchema;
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
const insert = (print: string, name = "users") => use({ kind: "insert", print, target: { name } });
const ask = (
  file: "up" | "down",
  uses: DataStatementUse[],
  renames?: StatementRenameAnswer[],
  schema = parent,
) => statementQuestions({ file, schema, uses, ...(renames ? { renames } : {}) });

test("the first write to a created column needs no answer; a second asks", () => {
  // Statement numbers count every statement of the file, not only the data statements.
  const a = update("UPDATE users SET age = 1", ["age"], undefined, 2);
  const b = update("UPDATE users SET age = 2", ["age"], undefined, 4);
  assert.equal(ask("up", [a]).length, 0);
  const questions = ask("up", [a, b]);
  assert.equal(questions.length, 1);
  assert.match(questions[0]!.question, /^statement 5 of draft\.up\.sql/);
});

test("an UPDATE of a parent column asks, with and without WHERE", () => {
  const [with_] = ask("up", [update("UPDATE users SET email = 'x'", ["email"], "id > 3", 2)]);
  assert.equal(
    with_!.question,
    "statement 3 of draft.up.sql (`UPDATE users SET email = 'x'`) overwrites `users.email` on every row matching id > 3",
  );
  const [without] = ask("up", [update("UPDATE users SET email = 'x'", ["email"])]);
  assert.match(without!.question, /overwrites `users\.email` on every row$/);
});

test("DELETE and TRUNCATE ask, also on a created table", () => {
  const del = use({ kind: "delete", print: "DELETE FROM fresh", target: { name: "fresh" } });
  const trunc = use({ kind: "truncate", print: "TRUNCATE fresh", target: { name: "fresh" } });
  assert.equal(ask("up", [del, trunc]).length, 2);
  assert.match(ask("up", [del])[0]!.question, /deletes rows of `fresh` on every row/);
});

test("INSERT alone never asks; an UPDATE of the inserted created table asks", () => {
  const i = insert("INSERT INTO fresh VALUES (1)", "fresh");
  const u = use({ overwrites: ["a"], print: "UPDATE fresh SET a = 1", target: { name: "fresh" } });
  assert.equal(ask("up", [i]).length, 0);
  assert.equal(ask("up", [u]).length, 0);
  assert.equal(ask("up", [i, u]).length, 1);
});

test("a column renamed by a rename answer asks; a hand rename under drop counts as created", () => {
  const u = update("UPDATE users SET mail = 'x'", ["mail"]);
  const renamed: StatementRenameAnswer = {
    column: "email",
    resolution: { action: "rename", target: "mail" },
    table: id,
  };
  assert.equal(ask("up", [u], [renamed]).length, 1);
  const dropped: StatementRenameAnswer = {
    column: "email",
    resolution: { action: "drop" },
    table: id,
  };
  assert.equal(ask("up", [u], [dropped]).length, 0);
});

test("a renamed table asks for its columns", () => {
  const u = use({
    overwrites: ["email"],
    print: "UPDATE accounts SET email = 1",
    target: { name: "accounts" },
  });
  const renamed: StatementRenameAnswer = {
    resolution: { action: "rename", target: "accounts" },
    table: id,
  };
  assert.equal(ask("up", [u], [renamed]).length, 1);
});

test("an unresolved statement asks one question saying it may write anything", () => {
  const u = use({
    overwrites: "every column",
    print: "UPDATE nope SET a = 1",
    writes: "every table",
  });
  const [q] = ask("up", [u]);
  assert.match(q!.question, /may write or delete anything/);
});

test("a statement writing every table makes later writes ask", () => {
  const unresolved = use({
    kind: "query",
    overwrites: [],
    print: "CALL f()",
    writes: "every table",
  });
  const u = update("UPDATE users SET age = 1", ["age"]);
  assert.equal(ask("up", [u]).length, 0);
  assert.equal(ask("up", [unresolved, u]).length, 2);
});

test("down is evaluated against the post-up schema", () => {
  const u = update("UPDATE users SET age = 1", ["age"], undefined, 6);
  const postUp = { tables: [table("users", "id", "email", "age")] } as unknown as DatabaseSchema;
  assert.equal(ask("down", [u], undefined, parent).length, 0);
  const [q] = ask("down", [u], undefined, postUp);
  assert.match(q!.question, /^statement 7 of draft\.down\.sql/);
});

test("documents are sorted and resolve, merge and record work", async () => {
  const uses = [
    update("UPDATE users SET email = 'x'", ["email"]),
    use({ kind: "delete", print: "DELETE FROM users" }),
  ];
  const doc = prepareStatementDecisions([
    { file: "up", schema: parent, uses },
    { file: "down", schema: parent, uses: [uses[1]!] },
  ]);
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
  const fewer = prepareStatementDecisions([{ file: "up", schema: parent, uses: [uses[1]!] }]);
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
  const plain = statementQuestions({ file: "up", schema: parent, uses });
  const risky = statementQuestions({ file: "up", risks, schema: parent, uses });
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
      statementQuestions({
        file: "down",
        risks: [{ statement: 4, text: "x" }],
        schema: parent,
        uses: [],
      }),
    /statement 5 of draft\.down\.sql/,
  );
});
