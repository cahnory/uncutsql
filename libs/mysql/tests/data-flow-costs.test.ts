// The costs of MySQL structure statements (ADR 0049 Decision 7, ADR 0065 Decision 7 item 4). The
// algorithm of each action is measured natively in `native/online-ddl.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { CostItem } from "@uncutsql/core";

import { dialect, schema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const flowsOf = (source: string) =>
  Effect.runSync(dialect.toDataFlow!(Effect.runSync(document(schema, trivia).decode(source))));

const base = `CREATE TABLE p (id INT PRIMARY KEY);
CREATE TABLE t (id INT PRIMARY KEY, a INT, b INT, s VARCHAR(20), KEY ia (a))
  DEFAULT CHARACTER SET utf8mb4;
`;

/** The costs of the last statement of `statements` over the base tables. */
const costsOf = (statements: string) => flowsOf(`${base}${statements};`).at(-1)!.costs;

const t = { name: "t" };
const lock: CostItem = {
  _tag: "Lock",
  blocks: "writes",
  held: "statement",
  mode: "SHARED_NO_WRITE",
  table: t,
};
const rewrite: CostItem = { _tag: "Rewrite", table: t };
const build = (index: string): CostItem => ({ _tag: "IndexBuild", index, table: t });
const unique: CostItem = { _tag: "Scan", reason: "unique", table: t };

const cases: readonly (readonly [string, readonly CostItem[] | undefined])[] = [
  ["ALTER TABLE t ADD COLUMN n INT", undefined],
  ["ALTER TABLE t RENAME COLUMN a TO c", undefined],
  ["ALTER TABLE t DROP INDEX ia", undefined],
  ["ALTER TABLE t MODIFY COLUMN s VARCHAR(30)", undefined],
  ["ALTER TABLE t MODIFY COLUMN a BIGINT", [lock, rewrite]],
  ["ALTER TABLE t MODIFY COLUMN a INT NOT NULL", [rewrite]],
  ["ALTER TABLE t ADD CHECK (a > 0)", [lock, rewrite]],
  ["ALTER TABLE t DROP PRIMARY KEY", [lock, rewrite]],
  ["ALTER TABLE t DROP PRIMARY KEY, ADD PRIMARY KEY (a)", [rewrite]],
  ["ALTER TABLE t ADD INDEX ib (b)", [build("ib")]],
  ["CREATE INDEX ib ON t (b)", [build("ib")]],
  ["ALTER TABLE t ADD UNIQUE KEY (b)", [build("b"), unique]],
  ["CREATE UNIQUE INDEX ub ON t (b)", [build("ub"), unique]],
  ["ALTER TABLE t ADD INDEX fx ((b + 1))", [lock, build("fx")]],
  // A rewrite checks uniqueness in its pass; the build is still listed.
  ["ALTER TABLE t ADD UNIQUE KEY ub (b), ADD COLUMN n INT", [rewrite, build("ub")]],
  ["ALTER TABLE t DROP INDEX ia, ADD INDEX ia (b)", [build("ia")]],
  ["ALTER TABLE t RENAME INDEX ia TO ib", undefined],
  ["ALTER TABLE t RENAME COLUMN a TO c, ADD INDEX ib (b)", [build("ib")]],
  ["ALTER TABLE t ADD COLUMN n INT, ADD INDEX ib (b)", [rewrite, build("ib")]],
  ["CREATE TABLE u (a INT)", undefined],
  ["DROP TABLE t", undefined],
  ["RENAME TABLE t TO u", undefined],
  ["TRUNCATE TABLE t", undefined],
  ["UPDATE t SET a = 1", undefined],
];

test("mysql: the costs of each structure statement", () => {
  for (const [statement, costs] of cases) {
    assert.deepEqual(costsOf(statement), costs, statement);
  }
});

test("mysql: an added foreign key locks the referenced table and builds its index", () => {
  assert.deepEqual(costsOf("ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY (b) REFERENCES p (id)"), [
    { ...lock, mode: "SHARED_READ_ONLY", table: { name: "p" } },
    lock,
    rewrite,
    build("fk"),
  ]);
});

/** A table whose foreign key has only the index the server generates for it. */
const referencing = (constraint: string) =>
  `CREATE TABLE p (id INT PRIMARY KEY);
CREATE TABLE t (id INT PRIMARY KEY, a INT, b INT, ${constraint} FOREIGN KEY (b) REFERENCES p (id));
`;

test("mysql: the index generated for a foreign key is a build only when a new key replaces it", () => {
  const named = referencing("CONSTRAINT f");
  const unnamed = referencing("");
  const adopted = `${named}ALTER TABLE t DROP FOREIGN KEY f;\n`;
  const ordinary = `CREATE TABLE t (id INT PRIMARY KEY, b INT, UNIQUE KEY b (b));\n`;
  const expected: readonly (readonly [string, string, readonly CostItem[] | undefined])[] = [
    [named, "ALTER TABLE t DROP FOREIGN KEY f", undefined],
    [named, "ALTER TABLE t RENAME INDEX f TO z", undefined],
    [named, "ALTER TABLE t DROP FOREIGN KEY f, ADD INDEX ib (a)", [build("ib")]],
    [named, "ALTER TABLE t ADD INDEX f (b)", [build("f")]],
    [named, "CREATE INDEX f ON t (b)", [build("f")]],
    [adopted, "ALTER TABLE t ADD INDEX f (b)", [build("f")]],
    [adopted, "CREATE INDEX f ON t (b)", [build("f")]],
    [unnamed, "ALTER TABLE t ADD INDEX b (b)", [build("b")]],
    [unnamed, "ALTER TABLE t ADD UNIQUE KEY (b)", [build("b"), unique]],
    [unnamed, "ALTER TABLE t MODIFY COLUMN b INT UNIQUE", [build("b"), unique]],
    [
      unnamed,
      "ALTER TABLE t ADD UNIQUE KEY (b), ADD UNIQUE KEY (b)",
      [build("b"), build("b_2"), unique],
    ],
    [
      unnamed,
      "ALTER TABLE t ADD UNIQUE KEY z (b), ADD UNIQUE KEY (b)",
      [build("z"), build("b"), unique],
    ],
    [ordinary, "ALTER TABLE t ADD UNIQUE KEY (b)", [build("b_2"), unique]],
  ];
  for (const [tables, statement, costs] of expected) {
    assert.deepEqual(flowsOf(`${tables}${statement};`).at(-1)!.costs, costs, statement);
  }
});

test("mysql: an undeclared charset counts at four bytes a character", () => {
  const resized = (options: string) =>
    flowsOf(
      `CREATE TABLE u (s VARCHAR(60))${options}; ALTER TABLE u MODIFY COLUMN s VARCHAR(64);`,
    ).at(-1)!.costs;
  const u = { name: "u" };
  assert.deepEqual(resized(""), [
    { ...lock, table: u },
    { ...rewrite, table: u },
  ]);
  assert.equal(resized(" DEFAULT CHARACTER SET latin1"), undefined);
});

test("mysql: a renamed table and column keep their costs on the new names", () => {
  const [, , renamed] = flowsOf(`
    CREATE TABLE t (a INT);
    RENAME TABLE t TO u;
    ALTER TABLE u CHANGE COLUMN a b BIGINT, ADD INDEX ib (b);`);
  const table = { name: "u" };
  assert.deepEqual(renamed!.costs, [
    { ...lock, table },
    { ...rewrite, table },
    { _tag: "IndexBuild", index: "ib", table },
  ]);
});

test("mysql: a generated guard keeps its scan beside the rewrite of its CHECK", () => {
  const flows = flowsOf(`${base}
    ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_1 CHECK (b IS NULL);
    ALTER TABLE t DROP CHECK __uncutsql_guard_1, DROP COLUMN b;`);
  const [guard, drop] = flows.slice(-2);
  assert.deepEqual(guard!.costs, [lock, rewrite, { _tag: "Scan", reason: "guard", table: t }]);
  assert.equal(guard!._tag === "DataFlow" && guard!.guard?.kind, "drop");
  assert.equal(drop!.costs, undefined);
});

test("mysql: a refused statement fails the flows as a schema error", () => {
  for (const statement of [
    "ALTER TABLE t ADD COLUMN a INT",
    "ALTER TABLE t DROP COLUMN missing",
    "ALTER TABLE t MODIFY COLUMN missing INT",
    "ALTER TABLE t CHANGE COLUMN missing m INT",
    "ALTER TABLE t CHANGE COLUMN a b INT",
    "ALTER TABLE t MODIFY COLUMN a VARCHAR(999999)",
    "ALTER TABLE t ADD COLUMN v INT AS (missing) VIRTUAL, ADD INDEX iv (v)",
    "ALTER TABLE t ADD INDEX ia (b)",
    "CREATE INDEX ia ON t (b)",
    "ALTER TABLE t ADD FOREIGN KEY (missing) REFERENCES p (id)",
  ]) {
    const statements = Effect.runSync(document(schema, trivia).decode(`${base}${statement};`));
    const result = Effect.runSync(Effect.result(dialect.toDataFlow!(statements)));
    assert.equal(Result.isFailure(result), true, statement);
  }
});
