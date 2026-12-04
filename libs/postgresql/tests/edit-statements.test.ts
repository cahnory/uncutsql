import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Effect, Result } from "effect";

import { StatementEditError } from "@uncutsql/core";
import type { DiffDiagnostic, StatementEdit } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const edit = (source: string, edits: readonly StatementEdit[]) =>
  Effect.runSync(dialect.editStatements!(source, edits));

/** The tag, reason and statement of the refusal of `edits`. */
const refusal = (source: string, edits: readonly StatementEdit[]) => {
  const error = Effect.runSync(Effect.flip(dialect.editStatements!(source, edits)));
  assert.ok(error instanceof StatementEditError, error.message);
  return { reason: error.reason, statement: error.statement };
};

/** The failures of replaying `source` after `base`, located in `source`. */
const failures = (base: string, source: string): readonly DiffDiagnostic[] => {
  const parts = [base, source].map((text) => Effect.runSync(dialect.parse(text)));
  const result = Effect.runSync(
    Effect.result(dialect.toDatabaseSchema(dialect.combineSchemas!(parts))),
  );
  if (Result.isSuccess(result)) {
    return [];
  }
  return (result.failure as { readonly diagnostics: readonly DiffDiagnostic[] }).diagnostics;
};

/** Retargets the one failure of `source` to `target`; the result must replay. */
const retarget = (base: string, source: string, target: string) => {
  const [diagnostic] = failures(base, source);
  assert.ok(diagnostic, "the statement fails before it is retargeted");
  const result = edit(source, [
    { action: "retarget", diagnostic: diagnostic!, statement: diagnostic!.statement!, target },
  ]);
  assert.deepEqual(failures(base, result), []);
  return result;
};

const source = `-- first
CREATE TABLE x (id integer);  /* kept */
DROP TABLE x ; -- after
CREATE TABLE y (id integer)
-- last
`;

describe("editStatements skip", () => {
  it("removes the statement and its terminator, and nothing else", () => {
    assert.equal(
      edit(source, [{ action: "skip", statement: 1 }]),
      "-- first\nCREATE TABLE x (id integer);  /* kept */\n -- after\nCREATE TABLE y (id integer)\n-- last\n",
    );
  });

  it("removes a last statement without terminator, keeping the comment after it", () => {
    assert.equal(
      edit(source, [{ action: "skip", statement: 2 }]),
      "-- first\nCREATE TABLE x (id integer);  /* kept */\nDROP TABLE x ; -- after\n\n-- last\n",
    );
  });

  it("refuses an index out of range", () => {
    assert.partialDeepStrictEqual(refusal(source, [{ action: "skip", statement: 3 }]), {
      reason: "OutOfRange",
      statement: 3,
    });
  });
});

describe("editStatements retarget", () => {
  const renamed = "CREATE TABLE renamed (id integer, name text);";

  for (const statement of [
    "ALTER TABLE old ADD COLUMN extra integer;",
    "ALTER TABLE public.old DROP COLUMN name;",
    "DROP TABLE old;",
    "CREATE INDEX i ON old (name) WHERE old.id > 0;",
    "CREATE TABLE child (id integer REFERENCES old (id));",
    "CREATE VIEW v AS SELECT old.id FROM old;",
    "INSERT INTO old (id) SELECT id FROM old;",
  ]) {
    it(`renames the missing table in ${statement}`, () => {
      const base = `${renamed} ALTER TABLE renamed ADD PRIMARY KEY (id);`;
      const result = retarget(base, `-- keep\n${statement} -- old\n`, "renamed");
      assert.ok(result.startsWith("-- keep\n"), result);
      assert.ok(result.endsWith("; -- old\n"), result);
      assert.doesNotMatch(result.slice(0, -"; -- old\n".length), /\bold\b/);
    });
  }

  it("leaves the other statements unchanged", () => {
    const result = retarget(
      renamed,
      "CREATE TABLE other (id integer);\nDROP  TABLE old;\ncomment on table other is 'old';",
      "renamed",
    );
    assert.equal(
      result,
      `CREATE TABLE other (id integer);\nDROP TABLE renamed;\ncomment on table other is 'old';`,
    );
  });

  for (const statement of [
    "ALTER TABLE t DROP COLUMN old;",
    "ALTER TABLE t RENAME COLUMN old TO next;",
    "ALTER TABLE t ALTER COLUMN old SET DEFAULT 1;",
    "INSERT INTO t (old) SELECT old FROM u;",
    "CREATE TABLE child (id integer REFERENCES t (old));",
  ]) {
    it(`renames the missing column in ${statement}`, () => {
      const base =
        "CREATE TABLE t (id integer, renamed integer UNIQUE); CREATE TABLE u (old integer);";
      const result = retarget(base, statement, "renamed");
      assert.ok(result.includes("renamed"), result);
      if (statement.startsWith("INSERT")) {
        assert.match(result, /SELECT "?old"? FROM/);
      } else {
        assert.doesNotMatch(result, /\bold\b/);
      }
    });
  }

  it("renames a missing column that a query reads", () => {
    const base = "CREATE TABLE t (id integer); CREATE TABLE u (renamed integer);";
    const result = retarget(base, "INSERT INTO t (id) SELECT a.old FROM u AS a;", "renamed");
    assert.ok(result.includes("renamed"), result);
    assert.doesNotMatch(result, /\bold\b/);
  });

  it("renames a missing index of DROP INDEX", () => {
    const base = "CREATE TABLE t (id integer); CREATE INDEX renamed ON t (id);";
    assert.equal(retarget(base, "DROP INDEX old;", "renamed"), "DROP INDEX renamed;");
  });

  it("refuses a target that is not a name", () => {
    const [diagnostic] = failures("", "DROP TABLE old;");
    assert.partialDeepStrictEqual(
      refusal("DROP TABLE old;", [
        { action: "retarget", diagnostic: diagnostic!, statement: 0, target: "a.b" },
      ]),
      { reason: "InvalidTarget" },
    );
  });
});
