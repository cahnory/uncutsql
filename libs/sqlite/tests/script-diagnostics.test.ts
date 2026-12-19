// Characterization of SQLite's script diagnostics adapter on the core frame (ADR 0065
// Decision 2.2): the exact two-field result, undeclared and dependent-object suppression, and
// references that only resolve at the end of the script, shown but not failed.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { dialect } from "../src/index.ts";
import { scriptDiagnostics } from "../src/script-diagnostics.ts";

const diagnose = (sql: string) => scriptDiagnostics(Effect.runSync(dialect.parse(sql)));

test("a script that applies gives the exact two-field empty result", () => {
  const result = diagnose("CREATE TABLE t (a);");
  assert.deepEqual(Object.keys(result).sort(), ["failed", "shown"]);
  assert.deepEqual([...result.failed], []);
  assert.deepEqual([...result.shown], []);
});

test("a precondition failure fails and shows its statement", () => {
  const result = diagnose("CREATE TABLE t (a);\nALTER TABLE t ADD COLUMN a;");
  assert.deepEqual([...result.failed], [1]);
  assert.deepEqual(
    result.shown.get(1)?.map((item) => item.code),
    ["DuplicateColumn"],
  );
});

test("an object the document never declares is external", () => {
  const result = diagnose("ALTER TABLE t ADD COLUMN b;");
  assert.deepEqual([...result.failed], []);
  assert.deepEqual([...result.shown], []);
});

test("an object the document declares only later is not external", () => {
  const result = diagnose("ALTER TABLE t ADD COLUMN b;\nCREATE TABLE t (a);");
  assert.deepEqual([...result.failed], [0]);
  assert.deepEqual(
    result.shown.get(0)?.map((item) => item.code),
    ["UndeclaredTable"],
  );
});

test("a reference that only resolves at the end of the script is shown but not failed", () => {
  const result = diagnose(
    "CREATE TABLE p (id PRIMARY KEY);\nCREATE TABLE c (a REFERENCES p);\nDROP TABLE p;",
  );
  assert.deepEqual([...result.failed], []);
  const shown = result.shown.get(1)?.map((item) => `${item.code}: ${item.message}`);
  assert.deepEqual(shown, [
    "UndeclaredTable: CREATE TABLE c: foreign-key parent p is not declared at the end of the script",
  ]);
});

test("a dropped holder's foreign keys are never checked at the end", () => {
  const result = diagnose("CREATE TABLE c (a REFERENCES p);\nDROP TABLE c;");
  assert.deepEqual([...result.failed], []);
  assert.deepEqual([...result.shown], []);
});

test("a dependent object the document declares is shown and failed", () => {
  const result = diagnose(
    "CREATE TABLE p (a, b);\nCREATE VIEW v AS SELECT a FROM p;\nALTER TABLE p DROP COLUMN a;",
  );
  assert.deepEqual([...result.failed], [2]);
  assert.deepEqual(
    result.shown.get(2)?.map((item) => item.code),
    ["DependentObject"],
  );
});

test("a dependent object refused over a name another document may declare is external", () => {
  for (const sql of [
    "CREATE TABLE a (x); CREATE VIEW v AS SELECT * FROM other; ALTER TABLE a RENAME TO b;",
    "CREATE TABLE p (a, b); CREATE VIEW v AS SELECT a FROM p JOIN u ON TRUE; ALTER TABLE p DROP COLUMN a;",
    "CREATE TABLE p (a); CREATE VIEW v AS SELECT a FROM p JOIN u ON TRUE; ALTER TABLE p RENAME COLUMN a TO c;",
  ]) {
    const result = diagnose(sql);
    assert.deepEqual([...result.failed], [], sql);
    assert.deepEqual([...result.shown], [], sql);
  }
});
