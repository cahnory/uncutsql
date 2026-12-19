// Characterization of PostgreSQL's script diagnostics adapter on the core frame (ADR 0065
// Decision 2.2): preconditions and outcomes shown, external suppression before the local-failure
// flag, and local failure recorded before code filtering.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { dialect } from "../src/index.ts";
import { scriptDiagnostics } from "../src/script-diagnostics.ts";

const diagnose = (sql: string) => scriptDiagnostics(Effect.runSync(dialect.parse(sql)));

test("a script that applies gives empty results", () => {
  const result = diagnose("CREATE TABLE t (a int);");
  assert.deepEqual(Object.keys(result).sort(), ["failed", "hasLocalFailure", "shown"]);
  assert.deepEqual([...result.failed], []);
  assert.deepEqual([...result.shown], []);
  assert.equal(result.hasLocalFailure, false);
});

test("a precondition failure fails and shows its statement", () => {
  const result = diagnose("CREATE TABLE t (a int);\nALTER TABLE t ADD COLUMN a int;");
  assert.deepEqual([...result.failed], [1]);
  assert.deepEqual(
    result.shown.get(1)?.map((item) => item.code),
    ["DuplicateColumn"],
  );
  assert.equal(result.hasLocalFailure, true);
});

test("an object the document never declares is external and leaves no local failure", () => {
  const result = diagnose("ALTER TABLE t ADD COLUMN b int;");
  assert.deepEqual([...result.failed], []);
  assert.deepEqual([...result.shown], []);
  assert.equal(result.hasLocalFailure, false);
});

test("an object the document declares only later is a local failure", () => {
  const result = diagnose("DROP TABLE t; CREATE TABLE t (a int);");
  assert.deepEqual([...result.failed], [0]);
  assert.deepEqual(
    result.shown.get(0)?.map((item) => item.code),
    ["UndeclaredTable"],
  );
  assert.equal(result.hasLocalFailure, true);
});

test("a local failure is flagged before code filtering, so an unlisted code is neither failed nor shown", () => {
  // `NameTooLong` is no precondition or outcome code: it flags the local failure only.
  const result = diagnose(`CREATE TABLE ${"t".repeat(64)} (a int);`);
  assert.deepEqual([...result.failed], []);
  assert.deepEqual([...result.shown], []);
  assert.equal(result.hasLocalFailure, true);
});

test("an outcome fails and shows its statement", () => {
  const result = diagnose("SELECT set_config('search_path', 'x', false);");
  assert.deepEqual([...result.failed], [0]);
  assert.deepEqual(
    result.shown.get(0)?.map((item) => item.code),
    ["NotModelledYet"],
  );
  assert.equal(result.hasLocalFailure, true);
});

test("diagnostics keep their order, per statement and overall", () => {
  const result = diagnose(
    "CREATE TABLE t (a int);\nALTER TABLE t ADD COLUMN a int;\nALTER TABLE t ADD COLUMN a int;",
  );
  assert.deepEqual([...result.failed], [1, 2]);
  assert.deepEqual([...result.shown.keys()], [1, 2]);
  assert.deepEqual(
    result.shown.get(1)?.map((item) => item.code),
    ["DuplicateColumn"],
  );
  assert.deepEqual(
    result.shown.get(2)?.map((item) => item.code),
    ["DuplicateColumn"],
  );
});
