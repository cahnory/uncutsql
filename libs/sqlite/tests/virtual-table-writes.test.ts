// Writes to virtual tables (ADR 0077 Decisions 9.2 to 9.4), refusals compared with node:sqlite.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { checkDataFlows, classifyFlows } from "@uncutsql/core";
import type { DataFlow, MigrationDecision, SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { checked } from "./fit-verdict.ts";

const setup = `
CREATE VIRTUAL TABLE f5 USING fts5(title, body);
INSERT INTO f5 (rowid, title, body) VALUES (1, 'a word', 'some body');
CREATE VIRTUAL TABLE f4 USING fts4(title, body);
INSERT INTO f4 (rowid, title, body) VALUES (1, 'a word', 'some body');
CREATE VIRTUAL TABLE f3 USING fts3(title, body);
INSERT INTO f3 (rowid, title, body) VALUES (1, 'a word', 'some body');
CREATE VIRTUAL TABLE rt USING rtree(id, x0, x1, +label TEXT);
INSERT INTO rt VALUES (1, 0, 1, 'x');
CREATE VIRTUAL TABLE ri USING rtree_i32(id, x0, x1);
INSERT INTO ri VALUES (1, 0, 1);
CREATE VIRTUAL TABLE g USING geopoly(x);
CREATE VIRTUAL TABLE c5 USING fts5(a, b UNINDEXED, content='');
INSERT INTO c5 (rowid, a, b) VALUES (1, 'word', 'kept');
CREATE VIRTUAL TABLE d5 USING fts5(a, c, b UNINDEXED, content='', contentless_delete=1);
INSERT INTO d5 (rowid, a, c, b) VALUES (1, 'word', 'other', 'kept');
CREATE VIRTUAL TABLE c4 USING fts4(a, content='');
INSERT INTO c4 (docid, a) VALUES (1, 'word');
CREATE TABLE t (i INTEGER, r REAL, s TEXT);
INSERT INTO t VALUES (2, 2.5, 'word');
CREATE VIRTUAL TABLE e5 USING fts5(s, content='t');
CREATE TRIGGER t_sync AFTER INSERT ON t BEGIN
  INSERT INTO e5 (rowid, s) VALUES (new.rowid, new.s);
END;
`;

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const diagnostics = (sql: string) => {
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(parse(sql))));
  return Result.isFailure(result) ? (result.failure as SchemaDiffError).diagnostics : [];
};
const flow = (sql: string) =>
  Effect.runSync(dialect.toDataFlow!(parse(setup + sql))).at(-1) as DataFlow;

const engine = (sql: string) => {
  const database = new DatabaseSync(":memory:");
  database.exec(setup);
  return () => database.exec(sql);
};

const accepted = (sql: string) => {
  assert.doesNotThrow(engine(sql), sql);
  assert.deepEqual(diagnostics(setup + sql), [], sql);
};

const refused = (sql: string, message: string) => {
  assert.throws(engine(sql), { message }, sql);
  assert.deepEqual(
    diagnostics(setup + sql).map((item) => [item.code, item.message.endsWith(`: ${message}`)]),
    [["IncompatibleChange", true]],
    sql,
  );
};

/** The codes and columns of the fit refusals of a write. */
const refusals = (sql: string) =>
  checked(setup, sql, dialect.fitGuard!).refusals.map((item) => [item.code, item.column]);

test("an ordinary FTS5 write is a flow of the table", () => {
  const sql = "INSERT INTO f5 (rowid, title, body) VALUES (2, 'b', 3)";
  accepted(sql);
  const inserted = flow(sql);
  assert.equal(inserted.write, "insert");
  assert.deepEqual(inserted.target, { catalog: "main", name: "f5" });
  assert.equal(inserted.rows.shape._tag, "Total");
  assert.deepEqual(refusals(sql), []);

  const update = "UPDATE f5 SET title = x'00' WHERE rowid = 1";
  accepted(update);
  assert.equal(flow(update).rows.shape._tag, "Filtered");
  assert.deepEqual(refusals(update), []);
  const remove = "DELETE FROM f4 WHERE title = 'a word'";
  accepted(remove);
  assert.equal(flow(remove).write, "delete");
  assert.equal(flow(remove).rows.shape._tag, "Filtered");
});

test("an FTS command is a flow that writes no row", () => {
  for (const sql of [
    "INSERT INTO f5 (f5) VALUES ('rebuild')",
    "INSERT INTO f5 (f5, rank) VALUES ('rank', 'bm25(10.0)')",
    "INSERT INTO e5 (e5) VALUES ('delete-all')",
    "INSERT INTO c5 (c5, rowid, a, b) VALUES ('delete', 1, 'word', 'kept')",
    "INSERT INTO f4 (f4) VALUES ('optimize')",
    "INSERT INTO f3 (title, f3) VALUES ('hello', 'optimize')",
  ]) {
    accepted(sql);
    const found = flow(sql);
    assert.equal(found.write, "none", sql);
    // Only a rebuild names its table.
    assert.equal(found.target?.name, sql.includes("'rebuild'") ? "f5" : undefined, sql);
    assert.equal(found.mayAbort, true, sql);
    assert.deepEqual(found.assignments, [], sql);
  }
  // A NULL command writes the row; an unknown one may or may not.
  const row = "INSERT INTO f5 (title, f5) VALUES ('hello', NULL)";
  accepted(row);
  assert.equal(flow(row).rows.shape._tag, "Total");
  const unknown = "INSERT INTO f5 (f5) VALUES (upper('optimize'))";
  accepted(unknown);
  assert.equal(flow(unknown).write, "insert");
  assert.equal(flow(unknown).rows.shape._tag, "Opaque");
});

test("upsert and UPDATE or DELETE RETURNING are refused as SQLite refuses them", () => {
  for (const name of ["f5", "rt"]) {
    refused(
      `INSERT INTO ${name} (rowid) VALUES (1) ON CONFLICT DO NOTHING`,
      `UPSERT not implemented for virtual table "${name}"`,
    );
    refused(
      `UPDATE ${name} SET rowid = 1 RETURNING rowid`,
      "UPDATE RETURNING is not available on virtual tables",
    );
    refused(
      `DELETE FROM ${name} RETURNING rowid`,
      "DELETE RETURNING is not available on virtual tables",
    );
  }
  accepted("INSERT OR REPLACE INTO f5 (rowid, title) VALUES (1, 'b') RETURNING rowid");
  accepted("UPDATE OR IGNORE rt SET label = 'y'");
});

test("contentless tables refuse the writes SQLite refuses", () => {
  refused("DELETE FROM c5", "cannot DELETE from contentless fts5 table: c5");
  refused("UPDATE c5 SET a = 'b'", "cannot UPDATE contentless fts5 table: c5");
  refused("UPDATE c5 SET rowid = 2", "cannot UPDATE contentless fts5 table: c5");
  accepted("UPDATE c5 SET b = 'b'");
  accepted("DELETE FROM d5");
  accepted("UPDATE d5 SET a = 'x', c = 'y', rowid = 3");
  accepted("UPDATE d5 SET b = 'x'");
  const subset = "cannot UPDATE a subset of columns on fts5 contentless-delete table: d5";
  refused("UPDATE d5 SET a = 'x'", subset);
  refused("UPDATE d5 SET rowid = 3", subset);
  refused("DELETE FROM c4", "SQL logic error");
  refused("UPDATE c4 SET a = 'x'", "SQL logic error");
});

test("an R*Tree write that SQLite would convert needs a fit guard", () => {
  const sql = "INSERT INTO rt (id, x0, x1) VALUES (2, 0.1, 1)";
  accepted(sql);
  assert.equal(flow(sql).mayAbort, true);
  assert.deepEqual(refusals(sql), [["NoFitGuard", "x0"]]);
  assert.deepEqual(refusals("UPDATE rt SET x1 = 16777217"), [["NoFitGuard", "x1"]]);
  assert.deepEqual(refusals("INSERT INTO ri SELECT i, i, i FROM t"), [
    ["NoFitGuard", "id"],
    ["NoFitGuard", "x0"],
    ["NoFitGuard", "x1"],
  ]);
  assert.deepEqual(refusals("UPDATE rt SET x0 = CAST(0.1 AS REAL)"), [["NoFitGuard", "x0"]]);
  assert.deepEqual(refusals("UPDATE ri SET x0 = 1.7"), [["NoFitGuard", "x0"]]);
  assert.deepEqual(refusals("UPDATE ri SET id = 3.5"), [["NoFitGuard", "id"]]);
  assert.deepEqual(refusals("UPDATE ri SET x0 = 3000000000"), [["NeverFits", "x0"]]);
  assert.deepEqual(refusals("UPDATE rt SET x0 = '5'"), [["NeverFits", "x0"]]);
});

test("a NULL that an R*Tree stores as a number is refused", () => {
  for (const sql of [
    "UPDATE rt SET x0 = NULL",
    "INSERT INTO rt (id) VALUES (2)",
    "INSERT INTO rt (id, x0, x1) SELECT id, NULL, NULL FROM rt",
  ]) {
    assert.deepEqual(
      refusals(sql).map(([code]) => code),
      ["AlteredLiteral", "AlteredLiteral"].slice(0, sql.startsWith("UPDATE") ? 1 : 2),
      sql,
    );
  }
  assert.deepEqual(refusals("UPDATE rt SET id = NULL"), [["AlteredLiteral", "id"]]);
  // An insert takes the next `id`, as a rowid table does.
  assert.deepEqual(refusals("INSERT INTO rt (id, x0, x1) VALUES (NULL, 0, 1)"), []);
  assert.deepEqual(refusals("INSERT INTO rt (x0, x1) VALUES (0, 1)"), []);
});

test("an R*Tree write proven to fit asks nothing", () => {
  for (const sql of [
    "INSERT INTO rt VALUES (2, -16777216, 0.5, 5)",
    "INSERT INTO rt VALUES (2.0, 33554432, 1e10, x'00'), (3, 0, 1, 'y')",
    "INSERT INTO ri VALUES (2, -2147483648, 2147483647)",
    "INSERT INTO ri VALUES (2, 1.0, 2)",
    "INSERT INTO rt (id, x0, x1) SELECT id, x0, x1 FROM rt",
    "INSERT INTO rt (id, x0, x1) SELECT id + 0, x0, x1 FROM rt WHERE 0",
    "INSERT INTO ri (id, x0, x1) SELECT id, x0, x1 FROM ri",
    "UPDATE rt SET x0 = x1",
    "UPDATE rt SET label = 1",
    "INSERT INTO g (_shape, x) VALUES ('[[0,0],[1,0],[1,1],[0,0]]', 1)",
  ]) {
    if (sql.includes("id + 0")) {
      assert.deepEqual(refusals(sql), [["NoFitGuard", "id"]], sql);
    } else {
      assert.deepEqual(refusals(sql), [], sql);
    }
  }
});

test("a write to an unknown module is opaque and may abort", () => {
  const sql = "CREATE VIRTUAL TABLE u USING mine(a); INSERT INTO u (a) VALUES (1)";
  assert.deepEqual(diagnostics(sql), []);
  const found = flow(sql);
  assert.equal(found.mayAbort, true);
  assert.equal(found.rows.shape._tag, "Opaque");
  assert.equal(found.assignments[0]!.value._tag, "Opaque");
  assert.equal(found.domains, undefined);
});

test("a trigger's write into a full-text table is a side write", () => {
  const sql = "INSERT INTO t (s) VALUES ('new')";
  accepted(sql);
  assert.deepEqual(flow(sql).sideWrites, [{ catalog: "main", name: "e5" }]);
});

const schemaOf = (sql: string) => Effect.runSync(dialect.toDatabaseSchema(parse(sql)));

/** The checks of `migration` over `start`, the one table answered `action`. */
const dropChecks = (start: string, migration: string, table: string, action: string) =>
  checkDataFlows({
    after: schemaOf(start + migration),
    answers: [{ resolution: { action }, table: { catalog: "main", name: table } }],
    flows: Effect.runSync(dialect.toDataFlow!(parse(start + migration))).slice(
      Effect.runSync(dialect.toDataFlow!(parse(start))).length,
    ),
    schema: schemaOf(start),
    typeChange: dialect.typeChange,
  }).refusals.map((item) => item.code);

test("a copy of a virtual table and its rowid is carried and plumbing", () => {
  const start = "CREATE VIRTUAL TABLE docs USING fts5(a, b);\n";
  const copy = `CREATE VIRTUAL TABLE __uncutsql_virtual USING fts5(a, b, c, tokenize='porter');
INSERT INTO __uncutsql_virtual (rowid, a, b) SELECT rowid, a, b FROM docs;
DROP TABLE docs;
ALTER TABLE __uncutsql_virtual RENAME TO docs;
`;
  const native = new DatabaseSync(":memory:");
  native.exec(start + copy);
  native.close();
  assert.deepEqual(dropChecks(start, copy, "docs", "copy"), []);
  const flows = Effect.runSync(dialect.toDataFlow!(parse(start + copy)));
  const [created, inserted] = flows.slice(1);
  assert.deepEqual(
    created?._tag === "StructureFlow" &&
      created.steps[0]?._tag === "TableCreated" &&
      created.steps[0].columns.map(({ column }) => column),
    ["a", "b", "c"],
  );
  assert.deepEqual((inserted as DataFlow).assignments[0], {
    column: "rowid",
    value: { _tag: "Column", column: "rowid", table: { catalog: "main", name: "docs" } },
  });
  const classes = (action: string) =>
    classifyFlows({
      after: schemaOf(start + copy),
      before: schemaOf(start),
      decisions: [
        { resolution: { action }, table: { catalog: "main", name: "docs" } },
      ] as unknown as MigrationDecision[],
      flows: flows.slice(1),
      typeChange: dialect.typeChange,
    }).map((item) => item.class);
  assert.deepEqual(classes("copy"), ["plumbing"]);
  assert.deepEqual(classes("drop"), ["authored"]);
});

test("a contentless table answered migrate is not carried by a read of its own columns", () => {
  const start = "CREATE VIRTUAL TABLE c USING fts5(a, content='');\n";
  const fill = `CREATE VIRTUAL TABLE n USING fts5(a, content='');
INSERT INTO n (rowid, a) SELECT rowid, a FROM c;
DROP TABLE c;
`;
  assert.deepEqual(dropChecks(start, fill, "c", "migrate"), ["UncarriedTable"]);
});
