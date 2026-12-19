// `Dialect.carryStatements` for MySQL (ADR 0050 Decision 1, MYF-04): carried statements are
// delimited by the statement codec and inserted at the core fill point. MySQL's grammar parses no
// data statement yet (MYF-05), so the carried statements here are the DDL forms it reads; the
// placement, terminator and failure rules are the shared core ones.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Effect } from "effect";

import { StatementEditError } from "@uncutsql/core";
import type { CarriedSource, InPlaceCarry } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const fill = "-- Fill: write the data step here.";

const carry = (
  up: string,
  carried: readonly CarriedSource[],
  inPlace: readonly InPlaceCarry[] = [],
) => Effect.runSync(dialect.carryStatements!(up, carried, inPlace));

const refusal = (
  up: string,
  carried: readonly CarriedSource[],
  inPlace: readonly InPlaceCarry[] = [],
) => Effect.runSync(Effect.flip(dialect.carryStatements!(up, carried, inPlace)));

describe("carryStatements fill point", () => {
  it("inserts the original text in the order given, sources in order", () => {
    assert.equal(
      carry(
        `-- Expand\nCREATE TABLE t (a INT);\n${fill}\n-- Contract\nALTER TABLE t ADD KEY i (a);`,
        [
          { source: "CREATE TABLE u (b INT);\nALTER TABLE u ADD KEY j (b);", statements: [1, 0] },
          { source: "DROP TABLE u;", statements: [0] },
        ],
      ),
      "-- Expand\nCREATE TABLE t (a INT);\nALTER TABLE u ADD KEY j (b);\nCREATE TABLE u (b INT);\nDROP TABLE u;\n-- Contract\nALTER TABLE t ADD KEY i (a);",
    );
  });

  it("keeps the subject lines of the fill", () => {
    assert.equal(
      carry(`${fill}\n-- t.a still holds the old values.`, [
        { source: "CREATE TABLE u (b INT); DROP TABLE u;", statements: [1, 0] },
      ]),
      "DROP TABLE u;\nCREATE TABLE u (b INT);\n-- t.a still holds the old values.",
    );
  });

  it("adds a terminator a carried statement lacks and keeps one it has", () => {
    assert.equal(
      carry(fill, [{ source: "CREATE TABLE u (b INT)", statements: [0] }]),
      "CREATE TABLE u (b INT)\n;",
    );
    assert.equal(
      carry(fill, [{ source: "CREATE TABLE u (b INT) ;", statements: [0] }]),
      "CREATE TABLE u (b INT) ;",
    );
  });

  it("fails without a fill point", () => {
    assert.match(
      refusal("CREATE TABLE t (a INT);", [{ source: "DROP TABLE u;", statements: [0] }]).message,
      /no line "-- Fill: write the data step here\."/,
    );
  });

  it("fails on a statement index out of range", () => {
    for (const index of [-1, 1, 0.5]) {
      const error = refusal(fill, [{ source: "CREATE TABLE u (b INT);", statements: [index] }]);
      assert.ok(error instanceof StatementEditError);
      assert.equal(error.reason, "OutOfRange");
      assert.equal(error.statement, index);
    }
  });
});

describe("carryStatements in place", () => {
  const up = `CREATE TABLE t (a INT);\n${fill}\nALTER TABLE t ADD KEY i (a);`;

  it("replaces the regenerated statement with the carried text, in the same pass as the fill", () => {
    assert.equal(
      carry(
        up,
        [{ source: "DROP TABLE z;", statements: [0] }],
        [{ replaces: 1, source: "ALTER TABLE t ADD KEY j (a);", statement: 0 }],
      ),
      "CREATE TABLE t (a INT);\nDROP TABLE z;\nALTER TABLE t ADD KEY j (a);",
    );
  });

  it("adds a terminator the carried statement lacks", () => {
    assert.equal(
      carry(up, [], [{ replaces: 1, source: "ALTER TABLE t ADD KEY j (a)", statement: 0 }]),
      "CREATE TABLE t (a INT);\nALTER TABLE t ADD KEY j (a)\n;",
    );
  });

  it("fails on an index out of range or a statement replaced twice", () => {
    const outOfRange = refusal(up, [], [{ replaces: 2, source: "DROP TABLE z;", statement: 0 }]);
    assert.ok(outOfRange instanceof StatementEditError);
    assert.equal(outOfRange.reason, "OutOfRange");
    const duplicate = refusal(
      `CREATE TABLE t (a INT);\n${fill}`,
      [],
      [
        { replaces: 0, source: "DROP TABLE z;", statement: 0 },
        { replaces: 0, source: "DROP TABLE y;", statement: 0 },
      ],
    );
    assert.ok(duplicate instanceof StatementEditError);
    assert.equal(duplicate.reason, "DuplicateEdit");
  });
});
