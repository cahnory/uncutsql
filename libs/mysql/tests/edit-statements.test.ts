// `Dialect.editStatements` for MySQL (ADR 0037 Decision 3, MYF-04): skip and the conservative
// retarget of `model/retarget.ts`, over the statement codec and the document's source map.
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
    { action: "retarget", diagnostic, statement: diagnostic.statement!, target },
  ]);
  assert.deepEqual(failures(base, result), []);
  return result;
};

/** Retargets the one failure of `source` and expects the refusal `reason`. */
const refused = (base: string, source: string, target: string) => {
  const [diagnostic] = failures(base, source);
  assert.ok(diagnostic, "the statement fails before it is retargeted");
  return refusal(source, [
    { action: "retarget", diagnostic, statement: diagnostic.statement!, target },
  ]);
};

/** The one failure of replaying `donor` after `base`, for pairing with another statement. */
const failureOf = (base: string, donor: string): DiffDiagnostic => {
  const [diagnostic] = failures(base, donor);
  assert.ok(diagnostic, "the donor statement fails before it is retargeted");
  return diagnostic;
};

const source = `-- first
CREATE TABLE x (id INT);  /* kept */
DROP TABLE x ; -- after
CREATE TABLE y (id INT)
-- last
`;

describe("editStatements skip", () => {
  it("removes the statement and its terminator, and nothing else", () => {
    assert.equal(
      edit(source, [{ action: "skip", statement: 1 }]),
      "-- first\nCREATE TABLE x (id INT);  /* kept */\n -- after\nCREATE TABLE y (id INT)\n-- last\n",
    );
  });

  it("removes a last statement without terminator, keeping the comment after it", () => {
    assert.equal(
      edit(source, [{ action: "skip", statement: 2 }]),
      "-- first\nCREATE TABLE x (id INT);  /* kept */\nDROP TABLE x ; -- after\n\n-- last\n",
    );
  });

  it("refuses an index out of range", () => {
    assert.partialDeepStrictEqual(refusal(source, [{ action: "skip", statement: 3 }]), {
      reason: "OutOfRange",
      statement: 3,
    });
  });

  it("refuses a statement edited twice", () => {
    assert.partialDeepStrictEqual(
      refusal(source, [
        { action: "skip", statement: 0 },
        { action: "skip", statement: 0 },
      ]),
      { reason: "DuplicateEdit", statement: 0 },
    );
  });
});

describe("editStatements retarget of a direct table target", () => {
  const renamed = "CREATE TABLE renamed (id INT PRIMARY KEY);";

  for (const statement of [
    "ALTER TABLE old ADD COLUMN extra INT;",
    "ALTER TABLE old ADD KEY i (id);",
    "DROP TABLE old;",
    "RENAME TABLE old TO next;",
  ]) {
    it(`renames the missing table in ${statement}`, () => {
      const result = retarget(renamed, `-- keep\n${statement} -- old\n`, "renamed");
      assert.ok(result.startsWith("-- keep\n"), result);
      assert.ok(result.endsWith(" -- old\n"), result);
      assert.doesNotMatch(result.slice(0, -" -- old\n".length), /\bold\b/);
    });
  }

  it("renames the missing view of DROP VIEW", () => {
    const base = "CREATE TABLE t (a INT); CREATE VIEW renamed AS SELECT a FROM t;";
    assert.equal(retarget(base, "DROP VIEW old;", "renamed"), "DROP VIEW renamed;");
  });

  it("keeps the database qualifier of a qualified target", () => {
    const base = "CREATE DATABASE db; CREATE TABLE db.renamed (id INT PRIMARY KEY);";
    assert.equal(
      retarget(base, "ALTER TABLE db.old ADD COLUMN c INT;", "renamed"),
      "ALTER TABLE db.renamed ADD COLUMN c INT;",
    );
  });

  it("leaves the other statements and the text outside the edited one unchanged", () => {
    const result = retarget(
      renamed,
      "CREATE TABLE other (id INT);\nDROP  TABLE old;\nCREATE TABLE third (id INT);",
      "renamed",
    );
    assert.equal(
      result,
      "CREATE TABLE other (id INT);\nDROP TABLE renamed;\nCREATE TABLE third (id INT);",
    );
  });

  it("does not rewrite the declaration side of RENAME TABLE", () => {
    const source = "RENAME TABLE old TO next;";
    // The missing table is the `from` side; the noncolliding `to` side declares a name and stays.
    const result = edit(source, [
      {
        action: "retarget",
        diagnostic: failures(renamed, source)[0]!,
        statement: 0,
        target: "renamed",
      },
    ]);
    assert.equal(result, "RENAME TABLE renamed TO `next`;");
    assert.deepEqual(failures(renamed, result), []);
  });
});

describe("editStatements retarget of a direct column target", () => {
  const base = "CREATE TABLE t (id INT PRIMARY KEY, renamed INT);";

  for (const [statement, expected] of [
    ["ALTER TABLE t DROP COLUMN old;", "ALTER TABLE t DROP COLUMN renamed;"],
    ["ALTER TABLE t RENAME COLUMN old TO next;", "ALTER TABLE t RENAME COLUMN renamed TO `next`;"],
    [
      "ALTER TABLE t CHANGE COLUMN old next INT;",
      "ALTER TABLE t CHANGE COLUMN renamed `next` INT;",
    ],
    ["ALTER TABLE t MODIFY COLUMN old INT;", "ALTER TABLE t MODIFY COLUMN renamed INT;"],
    [
      "ALTER TABLE t ALTER COLUMN old SET DEFAULT 1;",
      "ALTER TABLE t ALTER COLUMN renamed SET DEFAULT 1;",
    ],
    [
      "ALTER TABLE t ALTER COLUMN old DROP DEFAULT;",
      "ALTER TABLE t ALTER COLUMN renamed DROP DEFAULT;",
    ],
  ] as const) {
    it(`renames the missing column in ${statement}`, () => {
      assert.equal(retarget(base, statement, "renamed"), expected);
    });
  }

  it("compares column names folded, whatever the spelling", () => {
    assert.equal(
      retarget(
        "CREATE TABLE t (id INT PRIMARY KEY, Renamed INT);",
        "ALTER TABLE t DROP COLUMN OLD;",
        "renamed",
      ),
      "ALTER TABLE t DROP COLUMN renamed;",
    );
  });

  it("reads a backticked name and writes the target in its encoded form", () => {
    assert.equal(
      retarget(base, "ALTER TABLE t DROP COLUMN `old`;", "renamed"),
      "ALTER TABLE t DROP COLUMN renamed;",
    );
  });
});

describe("editStatements retarget of an index or named-constraint target", () => {
  it("renames the missing index of DROP INDEX", () => {
    const base = "CREATE TABLE t (id INT PRIMARY KEY, a INT, INDEX renamed (a));";
    assert.equal(
      retarget(base, "ALTER TABLE t DROP INDEX old;", "renamed"),
      "ALTER TABLE t DROP INDEX renamed;",
    );
  });

  it("renames the missing index of RENAME INDEX, not its declared target", () => {
    const base = "CREATE TABLE t (id INT PRIMARY KEY, a INT, INDEX renamed (a));";
    assert.equal(
      retarget(base, "ALTER TABLE t RENAME INDEX old TO next;", "renamed"),
      "ALTER TABLE t RENAME INDEX renamed TO `next`;",
    );
  });

  it("renames the missing CHECK of DROP CHECK", () => {
    const base = "CREATE TABLE t (id INT PRIMARY KEY, a INT, CONSTRAINT renamed CHECK (a > 0));";
    assert.equal(
      retarget(base, "ALTER TABLE t DROP CHECK old;", "renamed"),
      "ALTER TABLE t DROP CHECK renamed;",
    );
  });

  it("renames the missing foreign key of DROP FOREIGN KEY", () => {
    const base =
      "CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE t (a INT, CONSTRAINT renamed FOREIGN KEY (a) REFERENCES p (id));";
    assert.equal(
      retarget(base, "ALTER TABLE t DROP FOREIGN KEY old;", "renamed"),
      "ALTER TABLE t DROP FOREIGN KEY renamed;",
    );
  });
});

describe("editStatements retarget index and constraint identity", () => {
  // The diagnostic carries the folded name of the missing index or
  // constraint in `missing` — and, for a constraint, its kind — and the rewriter compares the
  // full identity against the action's own name and kind. A diagnostic paired with a statement
  // that names a different object, or the other constraint kind of the same folded name, must
  // refuse, not rename that object; a diagnostic that carries no name or kind must refuse rather
  // than guess from the owner table alone.

  it("refuses DROP INDEX when the diagnostic misses a different index", () => {
    const base = "CREATE TABLE t (id INT PRIMARY KEY, a INT, INDEX renamed (a), INDEX other (a));";
    const diagnostic = failureOf(base, "ALTER TABLE t DROP INDEX old;");
    assert.equal(diagnostic.code, "UndeclaredIndex");
    assert.deepEqual(diagnostic.missing, { index: "old", table: { name: "t" } });
    // `other` exists, so only the identity comparison can refuse this pairing.
    assert.partialDeepStrictEqual(
      refusal("ALTER TABLE t DROP INDEX other;", [
        { action: "retarget", diagnostic, statement: 0, target: "renamed" },
      ]),
      { reason: "UnsupportedRetarget" },
    );
  });

  it("refuses RENAME INDEX when the diagnostic misses a different index", () => {
    const base = "CREATE TABLE t (id INT PRIMARY KEY, a INT, INDEX renamed (a), INDEX other (a));";
    const diagnostic = failureOf(base, "ALTER TABLE t RENAME INDEX old TO next;");
    assert.equal(diagnostic.code, "UndeclaredIndex");
    assert.deepEqual(diagnostic.missing, { index: "old", table: { name: "t" } });
    assert.partialDeepStrictEqual(
      refusal("ALTER TABLE t RENAME INDEX other TO next;", [
        { action: "retarget", diagnostic, statement: 0, target: "renamed" },
      ]),
      { reason: "UnsupportedRetarget" },
    );
  });

  it("refuses DROP CHECK when the diagnostic misses a different constraint", () => {
    const base =
      "CREATE TABLE t (id INT PRIMARY KEY, a INT, CONSTRAINT renamed CHECK (a > 0), CONSTRAINT other CHECK (a > 0));";
    const diagnostic = failureOf(base, "ALTER TABLE t DROP CHECK old;");
    assert.equal(diagnostic.code, "UndeclaredConstraint");
    assert.deepEqual(diagnostic.missing, {
      constraint: "old",
      constraintKind: "check",
      table: { name: "t" },
    });
    assert.partialDeepStrictEqual(
      refusal("ALTER TABLE t DROP CHECK other;", [
        { action: "retarget", diagnostic, statement: 0, target: "renamed" },
      ]),
      { reason: "UnsupportedRetarget" },
    );
  });

  it("refuses DROP FOREIGN KEY when the diagnostic misses a different constraint", () => {
    const base =
      "CREATE TABLE p (id INT PRIMARY KEY);" +
      " CREATE TABLE t (a INT, b INT, CONSTRAINT renamed FOREIGN KEY (a) REFERENCES p (id), CONSTRAINT other FOREIGN KEY (b) REFERENCES p (id));";
    const diagnostic = failureOf(base, "ALTER TABLE t DROP FOREIGN KEY old;");
    assert.equal(diagnostic.code, "UndeclaredConstraint");
    assert.deepEqual(diagnostic.missing, {
      constraint: "old",
      constraintKind: "foreignKey",
      table: { name: "t" },
    });
    assert.partialDeepStrictEqual(
      refusal("ALTER TABLE t DROP FOREIGN KEY other;", [
        { action: "retarget", diagnostic, statement: 0, target: "renamed" },
      ]),
      { reason: "UnsupportedRetarget" },
    );
  });

  it("refuses DROP CHECK when the diagnostic misses a foreign key of the same folded name", () => {
    const base =
      "CREATE TABLE t (a INT, CONSTRAINT old CHECK (a > 0), CONSTRAINT renamed CHECK (a > 0));";
    const diagnostic = failureOf(base, "ALTER TABLE t DROP FOREIGN KEY old;");
    assert.equal(diagnostic.code, "UndeclaredConstraint");
    // The pairing drops a CHECK that exists: only the carried kind can refuse it, and the
    // refusal means no SQL is rewritten.
    assert.partialDeepStrictEqual(
      refusal("ALTER TABLE t DROP CHECK old;", [
        { action: "retarget", diagnostic, statement: 0, target: "renamed" },
      ]),
      { reason: "UnsupportedRetarget" },
    );
    assert.deepEqual(diagnostic.missing, {
      constraint: "old",
      constraintKind: "foreignKey",
      table: { name: "t" },
    });
  });

  it("refuses DROP FOREIGN KEY when the diagnostic misses a CHECK of the same folded name", () => {
    const base =
      "CREATE TABLE p (id INT PRIMARY KEY);" +
      " CREATE TABLE t (a INT, b INT, CONSTRAINT old FOREIGN KEY (a) REFERENCES p (id), CONSTRAINT renamed FOREIGN KEY (b) REFERENCES p (id));";
    const diagnostic = failureOf(base, "ALTER TABLE t DROP CHECK old;");
    assert.equal(diagnostic.code, "UndeclaredConstraint");
    // The pairing drops a foreign key that exists: only the carried kind can refuse it.
    assert.partialDeepStrictEqual(
      refusal("ALTER TABLE t DROP FOREIGN KEY old;", [
        { action: "retarget", diagnostic, statement: 0, target: "renamed" },
      ]),
      { reason: "UnsupportedRetarget" },
    );
    assert.deepEqual(diagnostic.missing, {
      constraint: "old",
      constraintKind: "check",
      table: { name: "t" },
    });
  });

  it("carries and compares the index name folded, whatever the spelling", () => {
    const base = "CREATE TABLE t (id INT PRIMARY KEY, a INT, INDEX Renamed (a));";
    const donor = "ALTER TABLE t DROP INDEX OLD;";
    assert.deepEqual(failureOf(base, donor).missing, { index: "old", table: { name: "t" } });
    assert.equal(retarget(base, donor, "renamed"), "ALTER TABLE t DROP INDEX renamed;");
  });

  it("carries and compares the constraint name folded, whatever the spelling", () => {
    const base = "CREATE TABLE t (id INT PRIMARY KEY, a INT, CONSTRAINT Renamed CHECK (a > 0));";
    const donor = "ALTER TABLE t DROP CHECK OLD;";
    assert.deepEqual(failureOf(base, donor).missing, {
      constraint: "old",
      constraintKind: "check",
      table: { name: "t" },
    });
    assert.equal(retarget(base, donor, "renamed"), "ALTER TABLE t DROP CHECK renamed;");
  });

  it("retargets DROP FOREIGN KEY when the carried kind and name match", () => {
    const base =
      "CREATE TABLE p (id INT PRIMARY KEY);" +
      " CREATE TABLE t (a INT, CONSTRAINT renamed FOREIGN KEY (a) REFERENCES p (id));";
    const donor = "ALTER TABLE t DROP FOREIGN KEY old;";
    assert.deepEqual(failureOf(base, donor).missing, {
      constraint: "old",
      constraintKind: "foreignKey",
      table: { name: "t" },
    });
    assert.equal(retarget(base, donor, "renamed"), "ALTER TABLE t DROP FOREIGN KEY renamed;");
  });

  it("refuses an index retarget whose diagnostic carries no missing object", () => {
    const diagnostic: DiffDiagnostic = {
      code: "UndeclaredIndex",
      message: "other is not an index of t",
      side: "after",
      table: { name: "t" },
    };
    assert.partialDeepStrictEqual(
      refusal("ALTER TABLE t DROP INDEX other;", [
        { action: "retarget", diagnostic, statement: 0, target: "renamed" },
      ]),
      { reason: "UnsupportedRetarget" },
    );
  });

  it("refuses an index retarget whose diagnostic identifies only the owner table", () => {
    const diagnostic: DiffDiagnostic = {
      code: "UndeclaredIndex",
      message: "other is not an index of t",
      missing: { table: { name: "t" } },
      side: "after",
      table: { name: "t" },
    };
    assert.partialDeepStrictEqual(
      refusal("ALTER TABLE t DROP INDEX other;", [
        { action: "retarget", diagnostic, statement: 0, target: "renamed" },
      ]),
      { reason: "UnsupportedRetarget" },
    );
  });

  it("refuses a constraint retarget whose diagnostic names no constraint", () => {
    // `DROP PRIMARY KEY` reports UndeclaredConstraint without naming one, so the pairing must
    // refuse rather than rename the CHECK the statement happens to hold.
    const base = "CREATE TABLE t (a INT, CONSTRAINT other CHECK (a > 0));";
    const diagnostic = failureOf(base, "ALTER TABLE t DROP PRIMARY KEY;");
    assert.equal(diagnostic.code, "UndeclaredConstraint");
    assert.equal(diagnostic.missing, undefined);
    assert.partialDeepStrictEqual(
      refusal("ALTER TABLE t DROP CHECK other;", [
        { action: "retarget", diagnostic, statement: 0, target: "renamed" },
      ]),
      { reason: "UnsupportedRetarget" },
    );
  });

  it("refuses a constraint retarget whose diagnostic carries no constraint kind", () => {
    // A name without a kind is not a proven identity: the rewriter withholds it rather than
    // risking a cross-kind rewrite.
    const diagnostic: DiffDiagnostic = {
      code: "UndeclaredConstraint",
      message: "old is not a CHECK of t",
      missing: { constraint: "old", table: { name: "t" } },
      side: "after",
      table: { name: "t" },
    };
    assert.partialDeepStrictEqual(
      refusal("ALTER TABLE t DROP CHECK old;", [
        { action: "retarget", diagnostic, statement: 0, target: "renamed" },
      ]),
      { reason: "UnsupportedRetarget" },
    );
  });

  it("refuses an index retarget the conservative walk does not reach", () => {
    const base = "CREATE TABLE t (id INT PRIMARY KEY, a INT, INDEX renamed (a), INDEX other (a));";
    const diagnostic = failureOf(base, "ALTER TABLE t DROP INDEX old;");
    assert.deepEqual(diagnostic.missing, { index: "old", table: { name: "t" } });
    assert.partialDeepStrictEqual(
      refusal("ALTER TABLE t DROP INDEX other, DROP INDEX renamed;", [
        { action: "retarget", diagnostic, statement: 0, target: "renamed" },
      ]),
      { reason: "UnsupportedRetarget" },
    );
  });
});

describe("editStatements retarget of a foreign-key parent", () => {
  it("renames the missing parent table the diagnostic identifies", () => {
    const base = "CREATE TABLE renamed (id INT PRIMARY KEY); CREATE TABLE t (a INT);";
    assert.equal(
      retarget(base, "ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES old (id);", "renamed"),
      "ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES renamed (id);",
    );
  });

  it("renames the missing parent column the diagnostic identifies", () => {
    const base = "CREATE TABLE p (id INT PRIMARY KEY, renamed INT UNIQUE); CREATE TABLE t (a INT);";
    assert.equal(
      retarget(base, "ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES p (old);", "renamed"),
      "ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES p (renamed);",
    );
  });

  it("renames only the missing entry of a multi-column parent reference", () => {
    const base =
      "CREATE TABLE p (id INT, renamed INT, UNIQUE KEY pu (id, renamed)); CREATE TABLE t (a INT, b INT);";
    assert.equal(
      retarget(base, "ALTER TABLE t ADD FOREIGN KEY (a, b) REFERENCES p (id, old);", "renamed"),
      "ALTER TABLE t ADD FOREIGN KEY (a, b) REFERENCES p (id, renamed);",
    );
  });

  it("resolves an unqualified parent through the child table's database", () => {
    const base =
      "CREATE DATABASE db; CREATE TABLE db.renamed (id INT PRIMARY KEY); CREATE TABLE db.t (a INT);";
    assert.equal(
      retarget(base, "ALTER TABLE db.t ADD FOREIGN KEY (a) REFERENCES old (id);", "renamed"),
      "ALTER TABLE db.t ADD FOREIGN KEY (a) REFERENCES renamed (id);",
    );
  });

  it("keeps the written qualifier of a qualified parent", () => {
    const base =
      "CREATE DATABASE db; CREATE TABLE db.renamed (id INT PRIMARY KEY); CREATE TABLE db.t (a INT);";
    assert.equal(
      retarget(base, "ALTER TABLE db.t ADD FOREIGN KEY (a) REFERENCES db.old (id);", "renamed"),
      "ALTER TABLE db.t ADD FOREIGN KEY (a) REFERENCES db.renamed (id);",
    );
  });

  it("leaves the child columns and the constraint name, which declare the new key", () => {
    const base = "CREATE TABLE renamed (id INT PRIMARY KEY); CREATE TABLE t (a INT);";
    assert.equal(
      retarget(
        base,
        "ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY ix (a) REFERENCES old (id);",
        "renamed",
      ),
      "ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY ix (a) REFERENCES renamed (id);",
    );
  });
});

describe("editStatements retarget refusals", () => {
  it("refuses a target that is not one unqualified name", () => {
    const [diagnostic] = failures("", "DROP TABLE old;");
    assert.partialDeepStrictEqual(
      refusal("DROP TABLE old;", [
        { action: "retarget", diagnostic: diagnostic!, statement: 0, target: "a.b" },
      ]),
      { reason: "InvalidTarget" },
    );
    assert.partialDeepStrictEqual(
      refusal("DROP TABLE old;", [
        { action: "retarget", diagnostic: diagnostic!, statement: 0, target: "a " },
      ]),
      { reason: "InvalidTarget" },
    );
  });

  it("refuses a multi-action ALTER TABLE rather than guessing", () => {
    assert.partialDeepStrictEqual(
      refused("CREATE TABLE t (a INT);", "ALTER TABLE t DROP COLUMN a, DROP COLUMN zzz;", "a"),
      { reason: "UnsupportedRetarget" },
    );
  });

  it("refuses a multi-target DROP TABLE and DROP VIEW", () => {
    assert.partialDeepStrictEqual(refused("CREATE TABLE t (a INT);", "DROP TABLE t, zzz;", "t"), {
      reason: "UnsupportedRetarget",
    });
    assert.partialDeepStrictEqual(refused("CREATE TABLE t (a INT);", "DROP VIEW a, b;", "a"), {
      reason: "UnsupportedRetarget",
    });
  });

  it("refuses a multi-pair RENAME TABLE", () => {
    assert.partialDeepStrictEqual(
      refused("CREATE TABLE u (b INT);", "RENAME TABLE t TO x, u TO y;", "u"),
      { reason: "UnsupportedRetarget" },
    );
  });

  it("refuses column references that are not the action's direct target", () => {
    for (const statement of [
      "ALTER TABLE t ADD KEY j (zzz);",
      "ALTER TABLE t ADD COLUMN c INT AFTER zzz;",
      "ALTER TABLE t ADD FOREIGN KEY (zzz) REFERENCES t (a);",
      "ALTER TABLE t ADD CHECK (zzz > 0);",
    ]) {
      assert.partialDeepStrictEqual(
        refused("CREATE TABLE t (a INT);", statement, "a"),
        { reason: "UnsupportedRetarget" },
        statement,
      );
    }
  });

  it("refuses a definition when AFTER or an expression makes the diagnostic role ambiguous", () => {
    const base = "CREATE TABLE t (a INT, renamed INT);";
    for (const statement of [
      "ALTER TABLE t MODIFY COLUMN a INT AFTER a;",
      "ALTER TABLE t CHANGE COLUMN a b INT DEFAULT (a + 1);",
    ]) {
      assert.partialDeepStrictEqual(
        refused(base, statement, "renamed"),
        { reason: "UnsupportedRetarget" },
        statement,
      );
    }
  });

  it("refuses DROP PRIMARY KEY, which names no constraint", () => {
    assert.partialDeepStrictEqual(
      refused("CREATE TABLE t (a INT);", "ALTER TABLE t DROP PRIMARY KEY;", "a"),
      { reason: "UnsupportedRetarget" },
    );
  });

  it("keeps UndeclaredNamespace, UnknownTable, UnknownColumn and CaseMismatch unsupported", () => {
    assert.partialDeepStrictEqual(refused("", "ALTER TABLE db.missing ADD COLUMN c INT;", "x"), {
      reason: "UnsupportedRetarget",
    });
    assert.partialDeepStrictEqual(refused("", "CREATE INDEX i ON missing (a);", "x"), {
      reason: "UnsupportedRetarget",
    });
    assert.partialDeepStrictEqual(
      refused("CREATE TABLE t (a INT);", "CREATE INDEX i ON t (zzz);", "a"),
      { reason: "UnsupportedRetarget" },
    );
    assert.partialDeepStrictEqual(refused("CREATE TABLE T (a INT);", "DROP TABLE t;", "T"), {
      reason: "UnsupportedRetarget",
    });
  });
});

describe("editStatements retarget of a data statement's table", () => {
  const base = "CREATE TABLE renamed (id INT, x INT);";

  for (const [statement, expected] of [
    ["INSERT INTO old (x) VALUES (1);", "INSERT INTO renamed (x) VALUES (1);"],
    ["INSERT INTO old VALUES (1, 2);", "INSERT INTO renamed VALUES (1, 2);"],
    [
      "UPDATE old SET old.x = old.id WHERE old.id > 0;",
      "UPDATE renamed SET renamed.x = renamed.id WHERE renamed.id > 0;",
    ],
    [
      "UPDATE old AS o SET o.x = 1 WHERE o.id > 0;",
      "UPDATE renamed AS o SET o.x = 1 WHERE o.id > 0;",
    ],
    ["DELETE FROM old WHERE old.x = 1;", "DELETE FROM renamed WHERE renamed.x = 1;"],
    ["TRUNCATE TABLE old;", "TRUNCATE TABLE renamed;"],
  ] as const) {
    it(`renames the missing table in ${statement}`, () => {
      assert.equal(retarget(base, statement, "renamed"), expected);
    });
  }

  it("keeps the database of a qualified table and of its qualified columns", () => {
    const base = "CREATE DATABASE db; CREATE TABLE db.renamed (id INT);";
    assert.equal(
      retarget(base, "DELETE FROM db.old WHERE db.old.id = 1;", "renamed"),
      "DELETE FROM db.renamed WHERE db.renamed.id = 1;",
    );
  });

  it("refuses a qualifier that names another relation", () => {
    for (const statement of [
      "UPDATE t SET b.a = 1;",
      "UPDATE t SET a = 1 WHERE b.a = 1;",
      "DELETE FROM t WHERE b.a = 1;",
    ]) {
      assert.partialDeepStrictEqual(
        refused("CREATE TABLE t (a INT); CREATE TABLE b (a INT);", statement, "b"),
        { reason: "UnsupportedRetarget" },
        statement,
      );
    }
  });
});

describe("editStatements retarget of a data statement's column", () => {
  const base = "CREATE TABLE t (id INT, renamed INT);";

  for (const [statement, expected] of [
    ["INSERT INTO t (id, Old) VALUES (1, 2);", "INSERT INTO t (id, renamed) VALUES (1, 2);"],
    [
      "UPDATE t SET old = old + 1 WHERE t.old > 0;",
      "UPDATE t SET renamed = renamed + 1 WHERE t.renamed > 0;",
    ],
    [
      "UPDATE t AS a SET a.old = 1 WHERE a.old = 2;",
      "UPDATE t AS a SET a.renamed = 1 WHERE a.renamed = 2;",
    ],
    ["DELETE FROM t WHERE old = 1;", "DELETE FROM t WHERE renamed = 1;"],
  ] as const) {
    it(`renames the missing column in ${statement}`, () => {
      assert.equal(retarget(base, statement, "renamed"), expected);
    });
  }

  it("refuses a column of another statement's table", () => {
    const diagnostic = failureOf(base, "DELETE FROM t WHERE old = 1;");
    assert.partialDeepStrictEqual(
      refusal("DELETE FROM u WHERE old = 1;", [
        { action: "retarget", diagnostic, statement: 0, target: "renamed" },
      ]),
      { reason: "UnsupportedRetarget" },
    );
  });
});
