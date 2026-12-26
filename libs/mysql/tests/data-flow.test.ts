import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { checkDataFlows } from "@uncutsql/core";
import type { DataFlow, DiffDiagnostic, SchemaDiffError, StatementFlow } from "@uncutsql/core";

import { dataSchema, replayData, replayDataStatements } from "../src/data-replay.ts";
import { toDatabaseSchema } from "../src/index.ts";
import type { ReplayOptions, Statement } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const internal = document(dataSchema, trivia);

/** The diagnostics of a replay the walk refuses; the parse itself must succeed. */
const refusal = (
  source: string,
  options: Pick<ReplayOptions, "externals"> = {},
): readonly DiffDiagnostic[] => {
  const result = run(Effect.result(replayData([source], options)));
  assert.ok(Result.isFailure(result), `${source} is accepted`);
  return (result.failure as SchemaDiffError).diagnostics;
};

/** The single diagnostic with `code`, asserting there is exactly one. */
const only = (diagnostics: readonly DiffDiagnostic[], code: string): DiffDiagnostic => {
  const found = diagnostics.filter((item) => item.code === code);
  assert.equal(found.length, 1, JSON.stringify(diagnostics));
  return found[0]!;
};

/**
 * A hand-written INSERT marker after an emitted removal: a fixture for the core observer, not a
 * MySQL INSERT producer.
 */
const marker = (target: { name: string }, statement: number): DataFlow => ({
  _tag: "DataFlow",
  assignments: [{ column: "id", value: { _tag: "Literal", value: 1 } }],
  mayAbort: false,
  reads: [],
  rows: { shape: { _tag: "Total" }, sources: [] },
  sideWrites: [],
  statement,
  target,
  write: "insert",
});

test("TRUNCATE TABLE t lowers to one exact flow and use at its own statement", () => {
  const source = "CREATE TABLE t (id INT); CREATE TABLE u (id INT); TRUNCATE TABLE t";
  const statements = run(internal.decode(source));
  assert.deepEqual(
    statements.map((item) => item._tag),
    ["CreateTable", "CreateTable", "Truncate"],
  );
  const result = run(replayData([source]));
  const target = { name: "t" };
  // Exactly one flow, targeting t and not u.
  assert.deepEqual(result.flows, [
    {
      _tag: "DataFlow",
      assignments: [],
      mayAbort: true,
      reads: [],
      rows: { shape: { _tag: "Total" }, sources: [target] },
      sideWrites: [],
      statement: 2,
      target,
      write: "truncate",
    },
  ]);
  assert.deepEqual(result.uses, [
    {
      kind: "truncate",
      overwrites: [],
      print: "TRUNCATE TABLE t",
      reads: { columns: [], tables: [] },
      statement: 2,
      target,
      writes: { columns: [], tables: [target] },
    },
  ]);
  assert.deepEqual(
    result.schema.tables.map((table) => table.identity),
    [{ name: "t" }, { name: "u" }],
  );
});

test("DELETE FROM t lowers to one exact flow and use at its own statement", () => {
  const source = "CREATE TABLE t (id INT); CREATE TABLE u (id INT); DELETE FROM t";
  const statements = run(internal.decode(source));
  assert.deepEqual(
    statements.map((item) => item._tag),
    ["CreateTable", "CreateTable", "Delete"],
  );
  const result = run(replayData([source]));
  const target = { name: "t" };
  // Exactly one flow, targeting t and not u; the flow's own reads stay empty.
  assert.deepEqual(result.flows, [
    {
      _tag: "DataFlow",
      assignments: [],
      mayAbort: true,
      reads: [],
      rows: { shape: { _tag: "Total" }, sources: [target] },
      sideWrites: [],
      statement: 2,
      target,
      write: "delete",
    },
  ]);
  // The use deliberately reports the target in reads.tables, unlike TRUNCATE.
  assert.deepEqual(result.uses, [
    {
      kind: "delete",
      overwrites: [],
      print: "DELETE FROM t",
      reads: { columns: [], tables: [target] },
      statement: 2,
      target,
      writes: { columns: [], tables: [target] },
    },
  ]);
  assert.deepEqual(
    result.schema.tables.map((table) => table.identity),
    [{ name: "t" }, { name: "u" }],
  );
});

test("mixed TRUNCATE and DELETE replay in source order, flows and uses alike", () => {
  const source =
    "CREATE TABLE t (id INT); CREATE TABLE u (id INT); TRUNCATE TABLE t; DELETE FROM u";
  const result = run(replayData([source]));
  assert.deepEqual(
    result.flows.map((flow) => [flow._tag === "DataFlow" ? flow.write : flow._tag, flow.statement]),
    [
      ["truncate", 2],
      ["delete", 3],
    ],
  );
  assert.deepEqual(
    result.uses.map((use) => [use.kind, use.print, use.statement]),
    [
      ["truncate", "TRUNCATE TABLE t", 2],
      ["delete", "DELETE FROM u", 3],
    ],
  );
});

test("unknown, view, case-mismatched and undeclared-database targets are refused by the walk's own check", () => {
  for (const [source, code, message] of [
    [
      "CREATE TABLE t (id INT); TRUNCATE TABLE missing",
      "UndeclaredTable",
      "TRUNCATE TABLE missing: table missing is not declared by an earlier statement",
    ],
    [
      "CREATE TABLE t (id INT); CREATE VIEW v AS SELECT id FROM t; TRUNCATE TABLE v",
      "WrongObjectKind",
      "TRUNCATE TABLE v: v is a view",
    ],
    [
      "CREATE TABLE t (id INT); TRUNCATE TABLE T",
      "CaseMismatch",
      "TRUNCATE TABLE T: table T is declared as t: the spellings differ only by case",
    ],
    [
      "CREATE TABLE t (id INT); TRUNCATE TABLE d.t",
      "UndeclaredNamespace",
      "TRUNCATE TABLE d.t: database d is not declared by an earlier statement",
    ],
    [
      "CREATE TABLE t (id INT); DELETE FROM missing",
      "UndeclaredTable",
      "DELETE FROM missing: table missing is not declared by an earlier statement",
    ],
    [
      "CREATE TABLE t (id INT); CREATE VIEW v AS SELECT id FROM t; DELETE FROM v",
      "WrongObjectKind",
      "DELETE FROM v: v is a view",
    ],
    [
      "CREATE TABLE t (id INT); DELETE FROM T",
      "CaseMismatch",
      "DELETE FROM T: table T is declared as t: the spellings differ only by case",
    ],
    [
      "CREATE TABLE t (id INT); DELETE FROM d.t",
      "UndeclaredNamespace",
      "DELETE FROM d.t: database d is not declared by an earlier statement",
    ],
  ] as const) {
    const finding = only(refusal(source), code);
    assert.equal(finding.message, message, source);
    assert.equal(finding.statement, source.split(";").length - 1, source);
  }
});

test("a table with its own foreign keys is refused, where a foreign-key-free control succeeds", () => {
  const finding = only(
    refusal(
      "CREATE TABLE p (id INT PRIMARY KEY);" +
        " CREATE TABLE c (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES p (id));" +
        " TRUNCATE TABLE c",
    ),
    "NotModelledYet",
  );
  assert.match(finding.message, /foreign keys of the truncated table are not supported yet$/);
  assert.equal(finding.statement, 2);
  // Control: the same shape without the foreign key replays and emits its flow and use.
  const control = run(
    replayData([
      "CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE c (id INT PRIMARY KEY, p INT); TRUNCATE TABLE c",
    ]),
  );
  assert.equal(control.flows.length, 1);
  assert.equal(control.uses.length, 1);
});

test("a table any managed foreign key references is refused: the FK counterexample", () => {
  // Parent p with a primary key, child c with a foreign key referencing p: TRUNCATE p must be
  // refused with no flow or use. An always-emit mutant would make this replay succeed, failing
  // the refusal assertion below.
  const finding = only(
    refusal(
      "CREATE TABLE p (id INT PRIMARY KEY);" +
        " CREATE TABLE c (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES p (id));" +
        " TRUNCATE TABLE p",
    ),
    "NotModelledYet",
  );
  assert.match(
    finding.message,
    /foreign keys referencing the truncated table are not supported yet$/,
  );
  assert.equal(finding.statement, 2);
  // Control: truncating the child c, which no foreign key references, is refused only for its own
  // foreign key, and truncating a foreign-key-free table succeeds.
  const free = run(
    replayData(["CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE q (id INT); TRUNCATE TABLE q"]),
  );
  assert.equal(free.flows.length, 1);
  const flow = free.flows[0]!;
  assert.equal(flow._tag, "DataFlow");
  if (flow._tag === "DataFlow") {
    assert.deepEqual(flow.target, { name: "q" });
  }
});

test("a DELETE target with its own foreign keys is refused, where a foreign-key-free control succeeds", () => {
  const finding = only(
    refusal(
      "CREATE TABLE p (id INT PRIMARY KEY);" +
        " CREATE TABLE c (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES p (id));" +
        " DELETE FROM c",
    ),
    "NotModelledYet",
  );
  assert.match(finding.message, /foreign keys of the deleted table are not supported yet$/);
  assert.equal(finding.statement, 2);
  // Control: the same shape without the foreign key replays and emits its flow and use.
  const control = run(
    replayData([
      "CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE c (id INT PRIMARY KEY, p INT); DELETE FROM c",
    ]),
  );
  assert.equal(control.flows.length, 1);
  assert.equal(control.uses.length, 1);
});

test("a DELETE target any managed foreign key references is refused", () => {
  const finding = only(
    refusal(
      "CREATE TABLE p (id INT PRIMARY KEY);" +
        " CREATE TABLE c (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES p (id));" +
        " DELETE FROM p",
    ),
    "NotModelledYet",
  );
  assert.match(
    finding.message,
    /foreign keys referencing the deleted table are not supported yet$/,
  );
  assert.equal(finding.statement, 2);
});

test("a self-referencing foreign key refuses the DELETE at the own-FK guard first", () => {
  // A self-FK is both an own and an incoming reference: the own-FK guard fires first, pinning
  // the ratified guard order.
  const finding = only(
    refusal(
      "CREATE TABLE t (id INT PRIMARY KEY, parent INT, FOREIGN KEY (parent) REFERENCES t (id));" +
        " DELETE FROM t",
    ),
    "NotModelledYet",
  );
  assert.match(finding.message, /foreign keys of the deleted table are not supported yet$/);
  assert.equal(finding.statement, 1);
});

test("any external table in the replay refuses the truncate", () => {
  const finding = only(
    refusal("CREATE TABLE t (id INT); DECLARE EXTERNAL TABLE app.ext (id INT); TRUNCATE TABLE t"),
    "NotModelledYet",
  );
  assert.match(finding.message, /external tables in the replay are not supported yet$/);
  assert.equal(finding.statement, 2);
  // Control: without the external declaration the same truncate succeeds.
  const control = run(replayData(["CREATE TABLE t (id INT); TRUNCATE TABLE t"]));
  assert.equal(control.flows.length, 1);
  // A proven external seed refuses the truncate too, through the same shared guard.
  const seed = run(replayData(["DECLARE EXTERNAL TABLE app.ext (id INT)"])).schema.externals!;
  const seeded = only(
    refusal("CREATE TABLE t (id INT); TRUNCATE TABLE t", { externals: seed }),
    "NotModelledYet",
  );
  assert.match(seeded.message, /external tables in the replay are not supported yet$/);
});

test("any external table in the replay refuses the delete", () => {
  const finding = only(
    refusal("CREATE TABLE t (id INT); DECLARE EXTERNAL TABLE app.ext (id INT); DELETE FROM t"),
    "NotModelledYet",
  );
  assert.match(finding.message, /external tables in the replay are not supported yet$/);
  assert.equal(finding.statement, 2);
  // Control: without the external declaration the same delete succeeds.
  const control = run(replayData(["CREATE TABLE t (id INT); DELETE FROM t"]));
  assert.equal(control.flows.length, 1);
});

test("a proven external seed refuses the delete, where the unseeded control succeeds", () => {
  // The seed is the proven model of an authored declaration, passed through the internal-only
  // options argument; no public callback is involved.
  const seed = run(replayData(["DECLARE EXTERNAL TABLE app.ext (id INT)"])).schema.externals!;
  const diagnostics = refusal("CREATE TABLE t (id INT); DELETE FROM t", { externals: seed });
  assert.equal(diagnostics.length, 1, JSON.stringify(diagnostics));
  const finding = only(diagnostics, "NotModelledYet");
  assert.match(finding.message, /external tables in the replay are not supported yet$/);
  assert.equal(finding.statement, 1);
  // Control: the same delete without the seed succeeds.
  const control = run(replayData(["CREATE TABLE t (id INT); DELETE FROM t"]));
  assert.equal(control.flows.length, 1);
  assert.equal(control.uses.length, 1);
});

test("the internal replay never invokes public callbacks, even with a full ReplayOptions variable", () => {
  // A full ReplayOptions variable is structurally assignable to the internal
  // Pick<ReplayOptions, "externals"> parameter, so its callbacks would ride along at runtime
  // unless the walk boundary copies a fresh externals-only options object. This regression pins
  // that runtime isolation, on the success path that records external uses and on the refusal
  // path alike.
  const seed = run(replayData(["DECLARE EXTERNAL TABLE app.ext (id INT PRIMARY KEY)"])).schema
    .externals!;
  let externalCalls = 0;
  let dataCalls = 0;
  const options: ReplayOptions = {
    externals: seed,
    onDataStatement: () => {
      dataCalls += 1;
    },
    onExternalUse: () => {
      externalCalls += 1;
    },
  };
  // A successful internal replay whose DDL fallback references the seeded external table: the
  // walk records an external use on success, which must not reach the public callback.
  const ok = run(
    replayData(["CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES app.ext (id))"], options),
  );
  assert.deepEqual(
    ok.schema.tables.map((table) => table.identity),
    [{ name: "c" }],
  );
  assert.equal(ok.flows.length, 0);
  assert.equal(ok.uses.length, 0);
  assert.equal(externalCalls, 0, "onExternalUse fired through the internal replay");
  assert.equal(dataCalls, 0, "onDataStatement fired through the internal replay");
  // The proven-seed refusals hold with the same full options variable, and still no callback fires.
  for (const source of [
    "CREATE TABLE t (id INT); TRUNCATE TABLE t",
    "CREATE TABLE t (id INT); DELETE FROM t",
  ]) {
    const finding = only(refusal(source, options), "NotModelledYet");
    assert.match(finding.message, /external tables in the replay are not supported yet$/);
  }
  assert.equal(externalCalls, 0, "onExternalUse fired on the refusal path");
  assert.equal(dataCalls, 0, "onDataStatement fired on the refusal path");
});

test("a later DDL failure discards every buffered flow and use", () => {
  const prefix = "CREATE TABLE t (id INT); TRUNCATE TABLE t";
  const ok = run(replayData([prefix]));
  assert.equal(ok.flows.length, 1);
  assert.equal(ok.uses.length, 1);
  // The truncate is buffered, then the later ALTER fails the walk: the whole replay fails, so no
  // flow or use is returned. A flush-on-failure mutant would return them and fail this assertion.
  const result = run(
    Effect.result(replayData([`${prefix}; ALTER TABLE missing ADD COLUMN a INT`])),
  );
  assert.ok(Result.isFailure(result), "the failing replay is accepted");
  only((result.failure as SchemaDiffError).diagnostics, "UndeclaredTable");
  // The same all-or-nothing holds for a mixed TRUNCATE + DELETE buffer.
  const mixed = "CREATE TABLE t (id INT); CREATE TABLE u (id INT); TRUNCATE TABLE t; DELETE FROM u";
  const mixedOk = run(replayData([mixed]));
  assert.equal(mixedOk.flows.length, 2);
  assert.equal(mixedOk.uses.length, 2);
  const mixedResult = run(
    Effect.result(replayData([`${mixed}; ALTER TABLE missing ADD COLUMN a INT`])),
  );
  assert.ok(Result.isFailure(mixedResult), "the failing mixed replay is accepted");
  only((mixedResult.failure as SchemaDiffError).diagnostics, "UndeclaredTable");
});

test("combined documents locate flows and uses in their own document", () => {
  const result = run(replayData(["CREATE TABLE t (id INT)", "TRUNCATE TABLE t"]));
  assert.equal(result.flows.length, 1);
  assert.deepEqual(result.flows[0], {
    _tag: "DataFlow",
    assignments: [],
    document: 1,
    mayAbort: true,
    reads: [],
    rows: { shape: { _tag: "Total" }, sources: [{ name: "t" }] },
    sideWrites: [],
    statement: 0,
    target: { name: "t" },
    write: "truncate",
  });
  assert.equal(result.uses[0]!.document, 1);
  assert.equal(result.uses[0]!.statement, 0);
});

test("a hand-built Truncate fails closed in the public walk, and the old unknown-tag default is kept", () => {
  const statements = run(internal.decode("CREATE TABLE t (id INT)"));
  // The document is DDL-only, so every parsed value is a public Statement.
  const ddl = statements as readonly Statement[];
  const result = run(
    Effect.result(
      toDatabaseSchema([
        ...ddl,
        { _tag: "Truncate", table: { name: "t" } } as unknown as Statement,
      ]),
    ),
  );
  assert.ok(Result.isFailure(result), "the hand-built Truncate is accepted");
  const finding = only((result.failure as SchemaDiffError).diagnostics, "NotModelledYet");
  assert.equal(finding.message, "TRUNCATE TABLE t: data statements are not supported yet");
  assert.equal(finding.statement, 1);
  // Malformed hand-built shapes fail closed too, without crashing.
  for (const malformed of [
    { _tag: "Truncate" },
    { _tag: "Truncate", table: 42 },
    { _tag: "Truncate", table: { name: 7 } },
    { _tag: "Truncate", table: { database: 3, name: "t" } },
  ]) {
    const refused = run(
      Effect.result(toDatabaseSchema([...ddl, malformed as unknown as Statement])),
    );
    assert.ok(Result.isFailure(refused), JSON.stringify(malformed));
    only((refused.failure as SchemaDiffError).diagnostics, "NotModelledYet");
  }
  // The old unknown-tag default is unchanged: a hand-built tag outside the union is still ignored.
  const ignored = run(toDatabaseSchema([...ddl, { _tag: "Whatever" } as unknown as Statement]));
  assert.deepEqual(
    ignored.tables.map((table) => table.identity),
    [{ name: "t" }],
  );
});

test("a hand-built Delete fails closed publicly and replays through the internal dispatch", () => {
  const statements = run(internal.decode("CREATE TABLE t (id INT)"));
  // The document is DDL-only, so every parsed value is a public Statement.
  const ddl = statements as readonly Statement[];
  // Public walk, no handler: fail closed with the DELETE wording.
  const result = run(
    Effect.result(
      toDatabaseSchema([...ddl, { _tag: "Delete", table: { name: "t" } } as unknown as Statement]),
    ),
  );
  assert.ok(Result.isFailure(result), "the hand-built Delete is accepted");
  const finding = only((result.failure as SchemaDiffError).diagnostics, "NotModelledYet");
  assert.equal(finding.message, "DELETE FROM t: data statements are not supported yet");
  assert.equal(finding.statement, 1);
  // Malformed hand-built shapes fail closed too, without crashing.
  for (const malformed of [
    { _tag: "Delete" },
    { _tag: "Delete", table: 42 },
    { _tag: "Delete", table: { name: 7 } },
  ]) {
    const refused = run(
      Effect.result(toDatabaseSchema([...ddl, malformed as unknown as Statement])),
    );
    assert.ok(Result.isFailure(refused), JSON.stringify(malformed));
    only((refused.failure as SchemaDiffError).diagnostics, "NotModelledYet");
  }
  // A malformed hand-built Delete fails closed through the internal dispatch as well.
  const malformedInternal = run(
    Effect.result(
      replayDataStatements([...statements, { _tag: "Delete" } as unknown as Statement]),
    ),
  );
  assert.ok(Result.isFailure(malformedInternal), "the malformed internal Delete is accepted");
  assert.equal(
    only((malformedInternal.failure as SchemaDiffError).diagnostics, "NotModelledYet").message,
    "DELETE FROM <unknown>: a malformed DELETE is not supported yet",
  );
  // Internal dispatch: a hand-built valid Delete replays and emits its flow and use.
  const replayed = run(
    replayDataStatements([...statements, { _tag: "Delete", table: { name: "t" } }]),
  );
  assert.equal(replayed.flows.length, 1);
  assert.equal(replayed.uses.length, 1);
  assert.equal(replayed.uses[0]!.print, "DELETE FROM t");
  assert.equal(replayed.uses[0]!.kind, "delete");
});

test("a hand-built unknown tag fails closed through the internal handler dispatch", () => {
  const statements = run(internal.decode("CREATE TABLE t (id INT)"));
  // A hand-built tag outside the old union + Truncate, driven through the same internal handler
  // dispatch the source replay uses: the walk's default branch calls the data handler, which
  // refuses the tag with NotModelledYet. The public no-handler control above keeps the old ignore.
  const result = run(
    Effect.result(
      replayDataStatements([...statements, { _tag: "Whatever" } as unknown as Statement]),
    ),
  );
  assert.ok(Result.isFailure(result), "the hand-built unknown tag is accepted internally");
  const finding = only((result.failure as SchemaDiffError).diagnostics, "NotModelledYet");
  assert.equal(finding.message, "Whatever statements: this statement tag is not supported yet");
  assert.equal(finding.statement, 1);
  assert.deepEqual(finding.table, { name: "Whatever" });
});

test("the emitted truncate changes what a later insert into t may harmlessly write, not u's", () => {
  const replayed = run(
    replayData(["CREATE TABLE t (id INT); CREATE TABLE u (id INT); TRUNCATE TABLE t"]),
  );
  const schema = replayed.schema;
  const truncate = replayed.flows[0]!;
  assert.equal(truncate._tag, "DataFlow");
  const markerT = marker({ name: "t" }, 3);
  const markerU = marker({ name: "u" }, 4);
  const input = (flows: readonly StatementFlow[]) => ({
    after: schema,
    answers: [],
    flows,
    schema,
  });
  const withTruncate = checkDataFlows(input([truncate, markerT, markerU]));
  const baseline = checkDataFlows(input([markerT, markerU]));
  // The truncate cleared t's origin, so the later insert into t may harmlessly write every column;
  // u is untouched, and without the emitted truncate t's insert may harmlessly write nothing.
  assert.deepEqual(withTruncate.harmlessWrites, [
    { columns: [], statement: 2 },
    { columns: "every column", statement: 3 },
    { columns: [], statement: 4 },
  ]);
  assert.deepEqual(baseline.harmlessWrites, [
    { columns: [], statement: 3 },
    { columns: [], statement: 4 },
  ]);
});

test("the emitted delete changes what a later insert into t may harmlessly write, not u's", () => {
  const replayed = run(
    replayData(["CREATE TABLE t (id INT); CREATE TABLE u (id INT); DELETE FROM t"]),
  );
  const schema = replayed.schema;
  const remove = replayed.flows[0]!;
  assert.equal(remove._tag, "DataFlow");
  const markerT = marker({ name: "t" }, 3);
  const markerU = marker({ name: "u" }, 4);
  const input = (flows: readonly StatementFlow[]) => ({
    after: schema,
    answers: [],
    flows,
    schema,
  });
  const withDelete = checkDataFlows(input([remove, markerT, markerU]));
  const baseline = checkDataFlows(input([markerT, markerU]));
  // A Total delete clears t's origin and added rows like a truncate, so the target is known empty
  // afterward and the later insert into t may harmlessly write every column; u is untouched, and
  // without the emitted delete t's insert may harmlessly write nothing.
  assert.deepEqual(withDelete.harmlessWrites, [
    { columns: [], statement: 2 },
    { columns: "every column", statement: 3 },
    { columns: [], statement: 4 },
  ]);
  assert.deepEqual(baseline.harmlessWrites, [
    { columns: [], statement: 3 },
    { columns: [], statement: 4 },
  ]);
});
