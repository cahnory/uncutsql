// ALTER TABLE … ATTACH PARTITION and DETACH PARTITION (ADR 0056 Decisions 5.2, 5.6 and 5.11, PGT-08-4): they parse and print
// canonically, alone in their statement, replay with the marks and the checks of PostgreSQL, and cost what ADR 0056
// Decision 5.11 says. `tests/native/partitions.ts` compares the same forms with PostgreSQL 18.7.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { CostItem, DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, languageService, schema } from "../src/index.ts";
import type { AlterTable } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { forms, refusals } from "./fixtures/partition-attach-cases.ts";

const documentCodec = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const modelFor = (sql: string): DatabaseSchema => {
  const result = replay(sql);
  assert.ok(
    Result.isSuccess(result),
    `${sql}: ${Result.isFailure(result) ? JSON.stringify(result.failure) : ""}`,
  );
  return result.success;
};

const tableOf = (sql: string, name: string): DatabaseTable => {
  const found = modelFor(sql).tables.find((item) => item.name === name);
  assert.ok(found, `${name} in ${sql}`);
  return found;
};

const failures = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  const { diagnostics } = result.failure as {
    diagnostics?: readonly { code: string; message: string }[];
  };
  assert.ok(diagnostics, `${sql} does not parse: ${JSON.stringify(result.failure)}`);
  return diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

const roundTrip = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(printed.trim().replace(/;$/, "").replaceAll(/\n\s*/g, " "), expected);
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
  return value[0];
};

const parseFails = (sql: string) =>
  Result.isFailure(Effect.runSync(Effect.result(documentCodec.decode(sql))));

const marks = (table: DatabaseTable) => ({
  checks: table.constraints
    .filter((item) => item.kind === "Check")
    .map((item) => [
      item.properties["name"],
      item.properties["inherited"],
      item.properties["local"],
    ]),
  columns: table.columns.map((column) => [
    column.name,
    column.constraints
      .filter((item) => ["Inherited", "NotNull"].includes(item.kind))
      .map((item) => [
        item.kind,
        item.properties["count"],
        item.properties["inherited"],
        item.properties["local"],
      ]),
  ]),
});

const list = "CREATE TABLE p (a integer, b text) PARTITION BY LIST (a); ";

test("ATTACH PARTITION and DETACH PARTITION parse and print canonically", () => {
  roundTrip("ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1, 'x', NULL)");
  roundTrip("ALTER TABLE s.p ATTACH PARTITION s.c FOR VALUES FROM (1, MINVALUE) TO (2, MAXVALUE)");
  roundTrip(
    "alter table p attach partition c for values with (remainder 1, modulus 4)",
    "ALTER TABLE p ATTACH PARTITION c FOR VALUES WITH (MODULUS 4, REMAINDER 1)",
  );
  roundTrip("ALTER TABLE IF EXISTS p ATTACH PARTITION c DEFAULT");
  roundTrip("ALTER TABLE ONLY p DETACH PARTITION c");
  roundTrip("ALTER TABLE p* DETACH PARTITION c", "ALTER TABLE p DETACH PARTITION c");
  roundTrip("ALTER TABLE IF EXISTS p DETACH PARTITION s.c");
  roundTrip("ALTER TABLE p DETACH PARTITION c CONCURRENTLY");
  roundTrip("ALTER TABLE p DETACH PARTITION c FINALIZE");
  const attached = roundTrip("ALTER TABLE p ATTACH PARTITION s.c FOR VALUES IN (1)") as AlterTable;
  assert.deepEqual(
    attached.actions.map((action) => action._tag),
    ["AttachPartition"],
  );
  const [detached] = (roundTrip("ALTER TABLE p DETACH PARTITION c CONCURRENTLY") as AlterTable)
    .actions;
  assert.deepEqual(detached, {
    _tag: "DetachPartition",
    mode: "CONCURRENTLY",
    partition: { name: "c" },
  });
  const [plain] = (roundTrip("ALTER TABLE p DETACH PARTITION c") as AlterTable).actions;
  assert.equal("mode" in plain!, false);
});

test("ATTACH and DETACH are the only action of their statement, as in PostgreSQL", () => {
  for (const sql of [
    "ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1), ADD COLUMN z integer",
    "ALTER TABLE p DETACH PARTITION c, ADD COLUMN z integer",
    "ALTER TABLE p ADD COLUMN z integer, ATTACH PARTITION c FOR VALUES IN (1)",
    "ALTER TABLE p ADD COLUMN z integer, DETACH PARTITION c",
    "ALTER TABLE p DETACH PARTITION c, DETACH PARTITION d",
    "ALTER TABLE p ATTACH PARTITION c",
    "ALTER TABLE p ATTACH PARTITION c FOR VALUES",
    "ALTER TABLE p DETACH PARTITION c CONCURRENTLY FINALIZE",
    "ALTER TABLE p DETACH c",
  ]) {
    assert.ok(parseFails(sql), sql);
  }
});

for (const [name, sql, expected, sameMessage] of refusals) {
  test(`${name} is refused with PostgreSQL's message`, () => {
    const found = failures(sql).at(-1)!;
    const [, code, message] = /^(\w+): .*?\b(?:public|pg_temp)\.\w+[^:]*: (.*)$/.exec(expected)!;
    assert.ok(found.startsWith(`${code}: `), `${found} is not ${expected}`);
    if (sameMessage !== false) {
      assert.ok(found.endsWith(`: ${message}`), `${found} is not ${expected}`);
    }
  });
}

test("every form replays, and written back replays as itself when it can be written", () => {
  for (const [name, sql, writable] of forms) {
    const model = modelFor(sql);
    if (writable === false) {
      continue;
    }
    const written = Effect.runSync(
      Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), documentCodec.encode),
    );
    assert.deepEqual(modelFor(written), model, `${name}\n${written}`);
  }
});

test("ATTACH links the table, keeps its column order and marks what the parent gives", () => {
  const sql =
    "CREATE TABLE p (a integer NOT NULL, b text, CONSTRAINT pc CHECK (a > 0)) PARTITION BY LIST (a); CREATE TABLE c (b text, a integer NOT NULL, z integer, CONSTRAINT pc CHECK (a > 0), CONSTRAINT own CHECK (b <> '')); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1, 2)";
  // `z` is not the parent's: refused. Without it:
  assert.ok(
    failures(sql).at(-1)!.endsWith('table "c" contains column "z" not found in parent "p"'),
  );
  const table = tableOf(sql.replace(" z integer,", ""), "c");
  assert.deepEqual(table.options?.["postgresql:partitionOf"], {
    bound: { in: ["1", "2"] },
    name: "p",
    schema: "public",
  });
  assert.deepEqual(
    table.columns.map((column) => column.name),
    ["b", "a"],
  );
  assert.deepEqual(marks(table), {
    checks: [
      ["pc", 1, undefined],
      ["own", undefined, undefined],
    ],
    columns: [
      ["b", [["Inherited", 1, undefined, undefined]]],
      [
        "a",
        [
          ["Inherited", 1, undefined, undefined],
          ["NotNull", undefined, 1, undefined],
        ],
      ],
    ],
  });
  assert.equal(table.options?.["postgresql:inherits"], undefined);
});

test("DETACH unlinks the table and makes what the parent gave its own", () => {
  const attached = `CREATE TABLE p (a integer NOT NULL, b text, CONSTRAINT pc CHECK (a > 0)) PARTITION BY LIST (a); CREATE TABLE c PARTITION OF p (CONSTRAINT own CHECK (b <> '')) FOR VALUES IN (1)`;
  assert.deepEqual(marks(tableOf(attached, "c")).checks, [
    ["pc", 1, undefined],
    ["own", undefined, undefined],
  ]);
  const table = tableOf(`${attached}; ALTER TABLE p DETACH PARTITION c`, "c");
  assert.equal(table.options?.["postgresql:partitionOf"], undefined);
  assert.deepEqual(marks(table), {
    checks: [
      ["pc", undefined, undefined],
      ["own", undefined, undefined],
    ],
    columns: [
      ["a", [["NotNull", undefined, undefined, undefined]]],
      ["b", []],
    ],
  });
  // The parent is untouched, and the table can be attached again with another bound.
  const again = tableOf(
    `${attached}; ALTER TABLE p DETACH PARTITION c; ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (9)`,
    "c",
  );
  const link = again.options?.["postgresql:partitionOf"] as { bound: unknown };
  assert.deepEqual(link.bound, { in: ["9"] });
});

test("IF EXISTS over a parent that does not exist has no effect, and a partition that does not exist is refused", () => {
  const model = modelFor(
    `${list}CREATE TABLE c (a integer, b text); ALTER TABLE IF EXISTS nope ATTACH PARTITION c DEFAULT`,
  );
  assert.equal(
    model.tables.find((item) => item.name === "c")?.options?.["postgresql:partitionOf"],
    undefined,
  );
  assert.ok(
    failures(`${list}ALTER TABLE IF EXISTS p DETACH PARTITION nope`)
      .at(-1)!
      .startsWith("UndeclaredTable: "),
  );
});

test("a temporary parent is refused as every ALTER TABLE on a temporary table", () => {
  assert.ok(
    failures(
      "CREATE TEMP TABLE p (a integer) PARTITION BY LIST (a); CREATE TEMP TABLE c (a integer); ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)",
    )
      .at(-1)!
      .startsWith("UnsupportedTemporaryTable: "),
  );
});

test("CONCURRENTLY leaves the partition constraint, FINALIZE finishes the same detach", () => {
  const sql = `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1, 2)`;
  for (const mode of ["CONCURRENTLY", "FINALIZE"]) {
    const table = tableOf(`${sql}; ALTER TABLE p DETACH PARTITION c ${mode}`, "c");
    assert.deepEqual(
      table.constraints.map((item) => [item.kind, item.properties["name"]]),
      [["Check", undefined]],
    );
    assert.equal(table.options?.["postgresql:partitionOf"], undefined);
  }
  // A plain DETACH leaves none; a hash partition, which has no such constraint, none either.
  assert.deepEqual(tableOf(`${sql}; ALTER TABLE p DETACH PARTITION c`, "c").constraints, []);
  assert.deepEqual(
    tableOf(
      "CREATE TABLE h (a integer) PARTITION BY HASH (a); CREATE TABLE c PARTITION OF h FOR VALUES WITH (MODULUS 2, REMAINDER 0); ALTER TABLE h DETACH PARTITION c CONCURRENTLY",
      "c",
    ).constraints,
    [],
  );
  // A second detach finds the same constraint and adds none; another name gets a number.
  const again = tableOf(
    `${sql}; ALTER TABLE p DETACH PARTITION c CONCURRENTLY; ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1, 2); ALTER TABLE p DETACH PARTITION c CONCURRENTLY`,
    "c",
  );
  assert.equal(again.constraints.length, 1);
  const numbered = tableOf(
    `${list}CREATE TABLE c PARTITION OF p (CONSTRAINT c_a_check CHECK (b <> '')) FOR VALUES IN (1); ALTER TABLE p DETACH PARTITION c CONCURRENTLY`,
    "c",
  );
  assert.deepEqual(
    numbered.constraints.map((item) => item.properties["name"]),
    ["c_a_check", "c_a_check1"],
  );
  // The partitions of a detached partitioned table take the same CHECK, under its name.
  const tree = `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1) PARTITION BY LIST (b); CREATE TABLE cc PARTITION OF c FOR VALUES IN ('x'); ALTER TABLE p DETACH PARTITION c CONCURRENTLY`;
  assert.deepEqual(
    tableOf(tree, "cc").constraints.map((item) => [
      item.properties["name"],
      item.properties["inherited"],
    ]),
    [["c_a_check", 1]],
  );
});

const flows = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)));

const label = (item: CostItem) => {
  const on = "table" in item && item.table ? item.table.name : "";
  return item._tag === "Lock"
    ? `lock ${item.mode} ${on}`
    : item._tag === "Scan"
      ? `scan ${item.reason} ${on}`
      : `${item._tag} ${on}`;
};

/** The costs of the last statement of `sql`. */
const costs = (sql: string) => (flows(sql).at(-1)?.costs ?? []).map(label).toSorted();

test("ATTACH costs a check scan of the table, and of the default partition when there is one", () => {
  const setup = `${list}CREATE TABLE c (a integer, b text)`;
  assert.deepEqual(costs(`${setup}; ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)`), [
    "lock ACCESS EXCLUSIVE c",
    "scan check c",
  ]);
  assert.deepEqual(
    costs(
      `${setup}; CREATE TABLE d PARTITION OF p DEFAULT; ALTER TABLE p ATTACH PARTITION c FOR VALUES IN (1)`,
    ),
    ["lock ACCESS EXCLUSIVE c", "lock ACCESS EXCLUSIVE d", "scan check c", "scan check d"],
  );
  // The default partition itself has no default partition to check.
  assert.deepEqual(costs(`${setup}; ALTER TABLE p ATTACH PARTITION c DEFAULT`), [
    "lock ACCESS EXCLUSIVE c",
    "scan check c",
  ]);
});

test("DETACH scans nothing; its locks follow the form", () => {
  const setup = `${list}CREATE TABLE c PARTITION OF p FOR VALUES IN (1)`;
  assert.deepEqual(costs(`${setup}; ALTER TABLE p DETACH PARTITION c`), [
    "lock ACCESS EXCLUSIVE c",
    "lock ACCESS EXCLUSIVE p",
  ]);
  assert.deepEqual(
    costs(`${setup}; CREATE TABLE d PARTITION OF p DEFAULT; ALTER TABLE p DETACH PARTITION c`),
    ["lock ACCESS EXCLUSIVE c", "lock ACCESS EXCLUSIVE d", "lock ACCESS EXCLUSIVE p"],
  );
  assert.deepEqual(costs(`${setup}; ALTER TABLE p DETACH PARTITION c CONCURRENTLY`), [
    "lock ACCESS EXCLUSIVE c",
  ]);
});

test("the language service resolves the partition of ATTACH and DETACH as a table", () => {
  const source =
    "CREATE TABLE parent_table (a int) PARTITION BY LIST (a);\nCREATE TABLE child_table (a int);\nALTER TABLE parent_table ATTACH PARTITION child_table FOR VALUES IN (1);\nALTER TABLE parent_table DETACH PARTITION child_table;";
  const analysis = languageService.analyze(source);
  for (const at of [
    source.indexOf("child_table", source.indexOf("ATTACH")),
    source.lastIndexOf("child_table"),
  ]) {
    assert.ok(
      analysis.references
        .concat(analysis.occurrences ?? [])
        .some((item) => item.start === at && source.slice(item.start, item.end) === "child_table"),
      `${at}: ${JSON.stringify(analysis.references)}`,
    );
  }
  const partial =
    "CREATE TABLE parent_table (a int) PARTITION BY LIST (a);\nALTER TABLE parent_table ATTACH PARTITION ch";
  assert.equal(languageService.complete!(partial, partial.length)!.expected, "table");
});
