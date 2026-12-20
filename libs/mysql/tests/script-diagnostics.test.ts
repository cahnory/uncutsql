// Characterization of MySQL's script diagnostics adapter on the core frame (ADR 0065
// Decision 2.2, MYF-02b): the PostgreSQL-shaped result (failed, hasLocalFailure, shown), the
// show-all record policy, and the suppression of exactly those absence diagnostics whose target
// the document nowhere declares — a target declared anywhere, even later or through ALTER,
// keeps the earlier failure local and visible, while ambiguous or unidentified targets and
// every non-absence code are shown (fail closed).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { dialect, toDatabaseSchema } from "../src/index.ts";
import { scriptDiagnostics } from "../src/script-diagnostics.ts";

const diagnose = (sql: string) => scriptDiagnostics(Effect.runSync(dialect.parse(sql)));

/** The shown diagnostic codes at `index`, in order. */
const codesAt = (result: ReturnType<typeof diagnose>, index: number) =>
  result.shown.get(index)?.map((item) => item.code);

/**
 * The raw replay diagnostics (code and statement index) before any adapter suppression, so a
 * suppression assertion is never vacuous: the diagnostic must exist in replay to be suppressed.
 */
const rawDiagnostics = (
  sql: string,
): readonly { code: string; statement: number | undefined }[] => {
  const result = Effect.runSync(
    Effect.result(toDatabaseSchema(Effect.runSync(dialect.parse(sql)))),
  );
  return Result.isFailure(result)
    ? result.failure.diagnostics.map((item) => ({ code: item.code, statement: item.statement }))
    : [];
};

test("a script that applies gives the empty result", () => {
  const result = diagnose("CREATE TABLE t (a INT);");
  assert.deepEqual(Object.keys(result).sort(), ["failed", "hasLocalFailure", "shown"]);
  assert.deepEqual([...result.failed], []);
  assert.deepEqual([...result.shown], []);
  assert.equal(result.hasLocalFailure, false);
});

test("a duplicate column fails and shows its statement", () => {
  const result = diagnose("CREATE TABLE t (a INT, a INT);");
  assert.deepEqual([...result.failed], [0]);
  assert.deepEqual(codesAt(result, 0), ["DuplicateColumn"]);
  assert.equal(result.hasLocalFailure, true);
});

test("a duplicate relation fails and shows its statement", () => {
  const result = diagnose("CREATE TABLE t (a INT); CREATE TABLE t (b INT);");
  assert.deepEqual([...result.failed], [1]);
  assert.deepEqual(codesAt(result, 1), ["RelationNameCollision"]);
  assert.equal(result.hasLocalFailure, true);
});

test("a duplicate index fails and shows its statement", () => {
  const result = diagnose("CREATE TABLE t (a INT, INDEX i (a), INDEX i (a));");
  assert.deepEqual([...result.failed], [0]);
  assert.deepEqual(codesAt(result, 0), ["DuplicateIndex"]);
  assert.equal(result.hasLocalFailure, true);
});

test("an absence whose target the document never declares is external and suppressed", () => {
  // Each case pairs the SQL with the diagnostic raw replay emits for it; the raw assertion
  // comes first so the suppression below is never vacuous.
  const cases: [string, string][] = [
    // [sql, the raw replay code]
    // ALTER TABLE on a missing table.
    ["ALTER TABLE t ADD COLUMN b INT;", "UndeclaredTable"],
    // DROP TABLE and DROP VIEW on missing relations.
    ["DROP TABLE t;", "UndeclaredTable"],
    ["DROP VIEW v;", "UndeclaredView"],
    // CREATE INDEX on a missing table.
    ["CREATE INDEX i ON t (a);", "UnknownTable"],
    // A view body reading a missing table.
    ["CREATE VIEW v AS SELECT a FROM t;", "UnknownTable"],
    // A foreign key whose parent table is missing (the structured `missing` names it).
    [
      "CREATE TABLE c (a INT); ALTER TABLE c ADD FOREIGN KEY (a) REFERENCES p (id);",
      "UndeclaredTable",
    ],
    // A qualified name in a database no CREATE DATABASE declares.
    ["CREATE TABLE db.t (a INT);", "UndeclaredNamespace"],
    ["DROP DATABASE db;", "UndeclaredNamespace"],
    // RENAME TABLE from a missing relation.
    ["RENAME TABLE a TO b;", "UndeclaredTable"],
  ];
  for (const [sql, code] of cases) {
    assert.deepEqual(
      rawDiagnostics(sql).map((item) => item.code),
      [code],
      sql,
    );
    const result = diagnose(sql);
    assert.deepEqual([...result.failed], [], sql);
    assert.deepEqual([...result.shown], [], sql);
    assert.equal(result.hasLocalFailure, false, sql);
  }
});

test("a target the document declares only later keeps the earlier failure local and visible", () => {
  const cases: [string, number, string][] = [
    // [sql, the earlier statement's index, the shown code]
    ["DROP TABLE t; CREATE TABLE t (a INT);", 0, "UndeclaredTable"],
    ["ALTER TABLE t ADD COLUMN b INT; CREATE TABLE t (a INT);", 0, "UndeclaredTable"],
    ["CREATE INDEX i ON t (a); CREATE TABLE t (a INT);", 0, "UnknownTable"],
    [
      "CREATE TABLE c (a INT); ALTER TABLE c ADD FOREIGN KEY (a) REFERENCES p (id); CREATE TABLE p (id INT);",
      1,
      "UndeclaredTable",
    ],
    ["CREATE TABLE db.t (a INT); CREATE DATABASE db;", 0, "UndeclaredNamespace"],
    ["RENAME TABLE a TO b; CREATE TABLE a (x INT);", 0, "UndeclaredTable"],
    // A column declared later through ALTER TABLE makes the earlier DROP COLUMN local.
    [
      "CREATE TABLE t (a INT); ALTER TABLE t DROP COLUMN b; ALTER TABLE t ADD COLUMN b INT;",
      1,
      "UndeclaredColumn",
    ],
  ];
  for (const [sql, index, code] of cases) {
    const result = diagnose(sql);
    assert.deepEqual([...result.failed], [index], sql);
    assert.deepEqual(codesAt(result, index), [code], sql);
    assert.equal(result.hasLocalFailure, true, sql);
  }
});

test("a wrong-kind UnknownTable remains visible", () => {
  // CREATE INDEX on a view: the target relation IS declared (as a view), so the wrong-kind
  // failure is local, not an external absence.
  const result = diagnose(
    "CREATE TABLE t (a INT); CREATE VIEW v AS SELECT a FROM t; CREATE INDEX i ON v (a);",
  );
  assert.deepEqual([...result.failed], [2]);
  assert.deepEqual(codesAt(result, 2), ["UnknownTable"]);
  assert.equal(result.hasLocalFailure, true);
});

test("a wrong-kind drop is a visible non-absence failure", () => {
  const result = diagnose("CREATE TABLE t (a INT); DROP VIEW t;");
  assert.deepEqual([...result.failed], [1]);
  assert.deepEqual(codesAt(result, 1), ["WrongObjectKind"]);
  assert.equal(result.hasLocalFailure, true);
});

test("an ambiguous or unidentified target is shown rather than guessed external", () => {
  // A view body reading two missing tables: `table` names the owning view for both diagnostics,
  // so neither target can be identified and both are shown.
  const view = diagnose("CREATE VIEW v AS SELECT a FROM t1 JOIN t2 ON TRUE;");
  assert.deepEqual([...view.failed], [0]);
  assert.deepEqual(codesAt(view, 0), ["UnknownTable", "UnknownTable"]);
  assert.equal(view.hasLocalFailure, true);
  // A statement writing two candidate databases: the missing one is ambiguous, so both
  // UndeclaredNamespace diagnostics are shown.
  const databases = diagnose("CREATE TABLE db1.c (a INT, FOREIGN KEY (a) REFERENCES db2.p (id));");
  assert.deepEqual([...databases.failed], [0]);
  assert.deepEqual(codesAt(databases, 0), ["UndeclaredNamespace", "UndeclaredNamespace"]);
  assert.equal(databases.hasLocalFailure, true);
});

test("absences this slice does not track (index, constraint) are shown, fail closed", () => {
  const index = diagnose("CREATE TABLE t (a INT, INDEX i (a)); ALTER TABLE t DROP INDEX j;");
  assert.deepEqual([...index.failed], [1]);
  assert.deepEqual(codesAt(index, 1), ["UndeclaredIndex"]);
  assert.equal(index.hasLocalFailure, true);
  const constraint = diagnose("CREATE TABLE t (a INT); ALTER TABLE t DROP FOREIGN KEY fk;");
  assert.deepEqual([...constraint.failed], [1]);
  assert.deepEqual(codesAt(constraint, 1), ["UndeclaredConstraint"]);
  assert.equal(constraint.hasLocalFailure, true);
});

test("diagnostics keep their order, per statement and across statements", () => {
  // Two duplicates of one CREATE TABLE keep their written order (a, then b).
  const within = diagnose("CREATE TABLE t (a INT, a INT, b INT, b INT);");
  assert.deepEqual([...within.failed], [0]);
  assert.deepEqual(codesAt(within, 0), ["DuplicateColumn", "DuplicateColumn"]);
  assert.deepEqual(
    within.shown.get(0)?.map((item) => item.message),
    [
      'Duplicate column "a" in table [null,null,"t"]',
      'Duplicate column "b" in table [null,null,"t"]',
    ],
  );
  // A suppressed absence between two shown diagnostics leaves the shown order intact.
  const across = diagnose(
    "CREATE TABLE t (a INT); ALTER TABLE t ADD COLUMN a INT; DROP TABLE missing; CREATE TABLE u (x INT, x INT);",
  );
  assert.deepEqual([...across.failed], [1, 3]);
  assert.deepEqual([...across.shown.keys()], [1, 3]);
  assert.deepEqual(codesAt(across, 1), ["DuplicateColumn"]);
  assert.deepEqual(codesAt(across, 3), ["DuplicateColumn"]);
  assert.equal(across.shown.has(2), false);
});

test("a model-limit code is shown under the show-all policy", () => {
  // FormDependentIndexName is no absence code: the show-all record policy fails and shows it.
  const result = diagnose(
    "CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES p (id)); ALTER TABLE t RENAME COLUMN a TO z;",
  );
  assert.deepEqual([...result.failed], [2]);
  assert.deepEqual(codesAt(result, 2), ["FormDependentIndexName"]);
  assert.equal(result.hasLocalFailure, true);
});

test("a column absence on a declared relation is shown (relation-anchored, fail closed)", () => {
  // The parent relation `t` is declared, so a missing column on it is a local error, shown —
  // not guessed to be a column another document may ALTER-add. Raw replay confirmed first.
  const localSql = "CREATE TABLE t (a INT); ALTER TABLE t DROP COLUMN b;";
  assert.deepEqual(rawDiagnostics(localSql), [{ code: "UndeclaredColumn", statement: 1 }]);
  const local = diagnose(localSql);
  assert.deepEqual([...local.failed], [1]);
  assert.deepEqual(codesAt(local, 1), ["UndeclaredColumn"]);
  assert.equal(local.hasLocalFailure, true);
  // Dropping an already-dropped column is a local error too: declarations are cumulative, so
  // the second DROP COLUMN stays visible.
  const twiceSql =
    "CREATE TABLE t (a INT, b INT); ALTER TABLE t DROP COLUMN b; ALTER TABLE t DROP COLUMN b;";
  assert.deepEqual(rawDiagnostics(twiceSql), [{ code: "UndeclaredColumn", statement: 2 }]);
  const twice = diagnose(twiceSql);
  assert.deepEqual([...twice.failed], [2]);
  assert.deepEqual(codesAt(twice, 2), ["UndeclaredColumn"]);
  assert.equal(twice.hasLocalFailure, true);
});

test("a column absence after RENAME TABLE stays visible on the declared destination", () => {
  // `u` is declared by the RENAME TABLE destination, so the second DROP COLUMN of `b` on `u`
  // is local and visible; the relation-anchored rule does not suppress it.
  const sql =
    "CREATE TABLE t (a INT, b INT); RENAME TABLE t TO u; ALTER TABLE u DROP COLUMN b; ALTER TABLE u DROP COLUMN b;";
  assert.deepEqual(rawDiagnostics(sql), [{ code: "UndeclaredColumn", statement: 3 }]);
  const result = diagnose(sql);
  assert.deepEqual([...result.failed], [3]);
  assert.deepEqual(codesAt(result, 3), ["UndeclaredColumn"]);
  assert.equal(result.hasLocalFailure, true);
});

test("a foreign key missing a column of a locally declared parent is shown", () => {
  // The parent `p` is declared in the document, so the FK's reference to its missing column
  // `nope` is a local error, shown — the structured `missing` names (p, nope), and `p` is declared.
  const sql =
    "CREATE TABLE p (id INT); CREATE TABLE c (a INT); ALTER TABLE c ADD FOREIGN KEY (a) REFERENCES p (nope);";
  assert.deepEqual(rawDiagnostics(sql), [{ code: "UndeclaredColumn", statement: 2 }]);
  const result = diagnose(sql);
  assert.deepEqual([...result.failed], [2]);
  assert.deepEqual(codesAt(result, 2), ["UndeclaredColumn"]);
  assert.equal(result.hasLocalFailure, true);
});
