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
CREATE TABLE x (id INTEGER);  /* kept */
DROP TABLE x ; -- after
CREATE TABLE y (id INTEGER)
-- last
`;

describe("editStatements skip", () => {
  it("removes the statement and its terminator, and nothing else", () => {
    assert.equal(
      edit(source, [{ action: "skip", statement: 1 }]),
      "-- first\nCREATE TABLE x (id INTEGER);  /* kept */\n -- after\nCREATE TABLE y (id INTEGER)\n-- last\n",
    );
  });

  it("removes a last statement without terminator, keeping the comment after it", () => {
    assert.equal(
      edit(source, [{ action: "skip", statement: 2 }]),
      "-- first\nCREATE TABLE x (id INTEGER);  /* kept */\nDROP TABLE x ; -- after\n\n-- last\n",
    );
  });

  it("applies several edits by their original indexes", () => {
    assert.equal(
      edit(source, [
        { action: "skip", statement: 0 },
        { action: "skip", statement: 1 },
      ]),
      "-- first\n  /* kept */\n -- after\nCREATE TABLE y (id INTEGER)\n-- last\n",
    );
  });

  it("refuses an index out of range and a repeated one", () => {
    for (const statement of [-1, 3, 0.5]) {
      assert.partialDeepStrictEqual(refusal(source, [{ action: "skip", statement }]), {
        reason: "OutOfRange",
        statement,
      });
    }
    assert.partialDeepStrictEqual(
      refusal(source, [
        { action: "skip", statement: 0 },
        { action: "skip", statement: 0 },
      ]),
      { reason: "DuplicateEdit" },
    );
  });
});

describe("editStatements retarget", () => {
  it("renames the missing table in that statement only", () => {
    const base = "CREATE TABLE renamed (id INTEGER, name TEXT);";
    const result = retarget(base, "-- keep\nCREATE INDEX i ON old (name); -- old\n", "renamed");
    assert.equal(result, '-- keep\nCREATE INDEX "i" ON "renamed" ("name"); -- old\n');
  });

  it("renames the table and its qualifiers in a data statement", () => {
    const result = retarget(
      "CREATE TABLE renamed (id INTEGER);",
      "SELECT old.id FROM old WHERE old.id > 0;",
      "renamed",
    );
    assert.ok(!result.includes("old"), result);
  });

  it("renames a missing column of the written table only", () => {
    const base = "CREATE TABLE t (renamed INTEGER); CREATE TABLE u (old INTEGER);";
    const result = retarget(base, "INSERT INTO t (old) SELECT old FROM u;", "renamed");
    assert.ok(result.includes('("renamed")'), result);
    assert.ok(result.includes('SELECT "old" FROM "u"'), result);
  });

  it("renames a missing column of a joined or aliased source", () => {
    const base = "CREATE TABLE t (id INTEGER); CREATE TABLE u (renamed INTEGER);";
    const result = retarget(base, "INSERT INTO t (id) SELECT a.old FROM u AS a;", "renamed");
    assert.ok(result.includes('"a"."renamed"'), result);
    assert.ok(result.includes('("id")'), result);
  });

  it("renames a column of an UPDATE", () => {
    const result = retarget(
      "CREATE TABLE t (renamed INTEGER);",
      "UPDATE t SET old = old + 1 WHERE t.old > 0;",
      "renamed",
    );
    assert.ok(!result.includes("old"), result);
  });

  it("renames a missing column in DELETE, UPDATE … FROM and ON CONFLICT", () => {
    const base =
      "CREATE TABLE t (id INTEGER PRIMARY KEY, renamed INTEGER); CREATE TABLE u (old INTEGER);";
    const cases: readonly (readonly [string, readonly string[]])[] = [
      ["DELETE FROM t WHERE old > 0;", ['"renamed" > 0']],
      ["UPDATE t SET old = u.old FROM u;", ['"renamed" = "u"."old"']],
      [
        "INSERT INTO t (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET old = excluded.old WHERE t.old > 0;",
        ['"renamed" = "excluded"."renamed"', '"t"."renamed" > 0'],
      ],
    ];
    for (const [sql, expected] of cases) {
      const result = retarget(base, sql, "renamed");
      for (const part of expected) {
        assert.ok(result.includes(part), `${part} in ${result}`);
      }
    }
  });

  it("renames a missing index of DROP INDEX", () => {
    const base = "CREATE TABLE t (id INTEGER); CREATE INDEX renamed ON t (id);";
    assert.equal(retarget(base, "DROP INDEX old;", "renamed"), 'DROP INDEX "renamed";');
  });

  it("refuses a target that is not a name, and a failure it cannot retarget", () => {
    const [diagnostic] = failures("", "DROP TABLE old;");
    const base = { action: "retarget", diagnostic: diagnostic!, statement: 0 } as const;
    assert.partialDeepStrictEqual(refusal("DROP TABLE old;", [{ ...base, target: "a b" }]), {
      reason: "InvalidTarget",
    });
    assert.partialDeepStrictEqual(
      refusal("DROP TABLE old;", [
        { ...base, diagnostic: { ...diagnostic!, code: "DuplicateTable" }, target: "t" },
      ]),
      { reason: "UnsupportedRetarget" },
    );
  });
});
