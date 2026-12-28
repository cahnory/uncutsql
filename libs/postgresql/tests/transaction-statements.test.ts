// Parsing of transactions, savepoints, two-phase commit and SET CONSTRAINTS (ADR 0075 Decisions 3
// and 4, PGS-02-3).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { dialect } from "@uncutsql/postgresql";
import type { Statement, TransactionMode } from "@uncutsql/postgresql";

const parse = (text: string): readonly Statement[] => Effect.runSync(dialect.parse(text));
const format = (statements: readonly Statement[]): string =>
  Effect.runSync(dialect.format(statements)).trim();

const check = (written: string, expected: Statement, canonical: string) => {
  const parsed = parse(`${written};`);
  assert.deepEqual(parsed, [expected], written);
  assert.equal(format(parsed), `${canonical};`, written);
  assert.deepEqual(parse(`${canonical};`), parsed, written);
};

const serializable: TransactionMode = "ISOLATION LEVEL SERIALIZABLE";

test("BEGIN, START TRANSACTION, COMMIT, END, ROLLBACK and ABORT", () => {
  for (const written of ["BEGIN", "BEGIN WORK", "BEGIN TRANSACTION", "start transaction"]) {
    check(written, { _tag: "Begin" }, "BEGIN");
  }
  for (const written of ["COMMIT", "COMMIT WORK", "COMMIT TRANSACTION AND NO CHAIN", "END WORK"]) {
    check(written, { _tag: "Commit" }, "COMMIT");
  }
  for (const written of ["COMMIT AND CHAIN", "END TRANSACTION AND CHAIN"]) {
    check(written, { _tag: "Commit", chain: true }, "COMMIT AND CHAIN");
  }
  for (const written of ["ROLLBACK", "ABORT", "ABORT WORK AND NO CHAIN", "ROLLBACK TRANSACTION"]) {
    check(written, { _tag: "Rollback" }, "ROLLBACK");
  }
  for (const written of ["ROLLBACK WORK AND CHAIN", "ABORT AND CHAIN"]) {
    check(written, { _tag: "Rollback", chain: true }, "ROLLBACK AND CHAIN");
  }
});

test("mode lists take commas and spaces and keep their order", () => {
  const each: readonly TransactionMode[] = [
    "ISOLATION LEVEL READ COMMITTED",
    "ISOLATION LEVEL READ UNCOMMITTED",
    "ISOLATION LEVEL REPEATABLE READ",
    serializable,
    "DEFERRABLE",
    "NOT DEFERRABLE",
    "READ ONLY",
    "READ WRITE",
  ];
  const lists = [...each.map((mode) => [mode]), each, [serializable, "READ ONLY", "DEFERRABLE"]];
  for (const modes of lists as readonly (readonly TransactionMode[])[]) {
    const canonical = modes.join(", ");
    for (const separator of [", ", " "]) {
      const written = modes.join(separator);
      check(`BEGIN ${written}`, { _tag: "Begin", modes }, `BEGIN ${canonical}`);
      check(`START TRANSACTION ${written}`, { _tag: "Begin", modes }, `BEGIN ${canonical}`);
      check(
        `SET TRANSACTION ${written}`,
        { _tag: "SetTransaction", modes },
        `SET TRANSACTION ${canonical}`,
      );
      check(
        `SET SESSION CHARACTERISTICS AS TRANSACTION ${written}`,
        { _tag: "SetSessionCharacteristics", modes },
        `SET SESSION CHARACTERISTICS AS TRANSACTION ${canonical}`,
      );
    }
  }
});

test("savepoints", () => {
  check("SAVEPOINT a", { _tag: "Savepoint", name: "a" }, "SAVEPOINT a");
  for (const written of ["RELEASE a", "RELEASE SAVEPOINT a"]) {
    check(written, { _tag: "Release", name: "a" }, "RELEASE a");
  }
  for (const written of [
    "ROLLBACK TO a",
    "ROLLBACK TO SAVEPOINT a",
    "ROLLBACK WORK TO SAVEPOINT a",
    "ROLLBACK TRANSACTION TO A",
  ]) {
    check(written, { _tag: "Rollback", to: "a" }, "ROLLBACK TO a");
  }
  // `savepoint` is a name too, and quoted names keep their case.
  check("RELEASE savepoint", { _tag: "Release", name: "savepoint" }, "RELEASE savepoint");
  check("ROLLBACK TO savepoint", { _tag: "Rollback", to: "savepoint" }, "ROLLBACK TO savepoint");
  check('SAVEPOINT "A b"', { _tag: "Savepoint", name: "A b" }, 'SAVEPOINT "A b"');
});

test("the SET forms", () => {
  const modes: readonly TransactionMode[] = ["READ ONLY"];
  for (const scope of ["SESSION ", "LOCAL "]) {
    check(
      `SET ${scope}TRANSACTION READ ONLY`,
      { _tag: "SetTransaction", modes },
      "SET TRANSACTION READ ONLY",
    );
  }
  check(
    "SET SESSION SESSION CHARACTERISTICS AS TRANSACTION READ ONLY",
    { _tag: "SetSessionCharacteristics", modes },
    "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY",
  );
  check(
    "SET LOCAL SESSION CHARACTERISTICS AS TRANSACTION READ ONLY",
    { _tag: "SetSessionCharacteristics", local: true, modes },
    "SET LOCAL SESSION CHARACTERISTICS AS TRANSACTION READ ONLY",
  );
  for (const written of ["SET TRANSACTION", "SET SESSION TRANSACTION"]) {
    check(
      `${written} SNAPSHOT '00000003-1'`,
      { _tag: "SetTransaction", snapshot: "00000003-1" },
      "SET TRANSACTION SNAPSHOT '00000003-1'",
    );
  }
  check(
    "SET CONSTRAINTS ALL DEFERRED",
    { _tag: "SetConstraints", constraints: "ALL", mode: "DEFERRED" },
    "SET CONSTRAINTS ALL DEFERRED",
  );
  check(
    'SET CONSTRAINTS k, public."all" IMMEDIATE',
    {
      _tag: "SetConstraints",
      constraints: [{ name: "k" }, { name: "all", schema: "public" }],
      mode: "IMMEDIATE",
    },
    'SET CONSTRAINTS k, public."all" IMMEDIATE',
  );
});

test("two-phase commit, beside PREPARE of a statement named transaction", () => {
  for (const [tag, words] of [
    ["PrepareTransaction", "PREPARE TRANSACTION"],
    ["CommitPrepared", "COMMIT PREPARED"],
    ["RollbackPrepared", "ROLLBACK PREPARED"],
  ] as const) {
    check(`${words} 'g''1'`, { _tag: tag, gid: "g'1" }, `${words} 'g''1'`);
  }
  const [prepared] = parse("PREPARE transaction AS SELECT 1;");
  assert.ok(prepared?._tag === "Prepare" && prepared.name === "transaction");
});

test("what PostgreSQL refuses does not parse", () => {
  for (const written of [
    "SAVEPOINT",
    "ROLLBACK TO",
    "RELEASE",
    "PREPARE TRANSACTION gid",
    "COMMIT PREPARED gid",
    "COMMIT WORK PREPARED 'g'",
    "ABORT TO a",
    "ABORT PREPARED 'g'",
    "BEGIN ATOMIC",
    "BEGIN READ ONLY,",
    "START",
    "COMMIT AND",
    "SET TRANSACTION",
    "SET SESSION CHARACTERISTICS AS TRANSACTION",
    "SET LOCAL TRANSACTION SNAPSHOT '1'",
    "SET CONSTRAINTS ALL",
    "SET CONSTRAINTS k",
    "SET LOCAL CONSTRAINTS ALL DEFERRED",
  ]) {
    assert.ok(Effect.runSync(Effect.isFailure(dialect.parse(`${written};`))), written);
  }
});

test("a word of a transaction form followed by an assignment names a parameter", () => {
  for (const name of ["transaction", "constraints"]) {
    const [statement] = parse(`SET ${name} TO 1;`);
    assert.ok(statement?._tag === "SetSetting" && statement.name === name, name);
  }
});

test("encoding refuses empty lists", () => {
  for (const statement of [
    { _tag: "Begin", modes: [] },
    { _tag: "SetTransaction", modes: [] },
    { _tag: "SetSessionCharacteristics", modes: [] },
    { _tag: "SetConstraints", constraints: [], mode: "DEFERRED" },
  ] as const) {
    assert.ok(Effect.runSync(Effect.isFailure(dialect.format([statement]))), statement._tag);
  }
});
