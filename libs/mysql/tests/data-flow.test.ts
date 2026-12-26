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
 * A hand-written INSERT marker after an emitted removal: a fixture for the core observer in the
 * TRUNCATE/DELETE differential tests below. The restricted internal INSERT producer of this slice
 * is tested separately, through the actual replayed flows.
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
    "CREATE TABLE t (id INT); INSERT INTO t (id) VALUES (1)",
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
  // The same all-or-nothing holds for a mixed TRUNCATE + DELETE + INSERT buffer.
  const mixed =
    "CREATE TABLE t (id INT); CREATE TABLE u (id INT); TRUNCATE TABLE t; DELETE FROM u; INSERT INTO t (id) VALUES (1)";
  const mixedOk = run(replayData([mixed]));
  assert.equal(mixedOk.flows.length, 3);
  assert.equal(mixedOk.uses.length, 3);
  const mixedResult = run(
    Effect.result(replayData([`${mixed}; ALTER TABLE missing ADD COLUMN a INT`])),
  );
  assert.ok(Result.isFailure(mixedResult), "the failing mixed replay is accepted");
  only((mixedResult.failure as SchemaDiffError).diagnostics, "UndeclaredTable");
});

test("combined documents locate flows and uses in their own document", () => {
  const result = run(
    replayData([
      "CREATE TABLE t (id INT); CREATE TABLE u (id INT)",
      "TRUNCATE TABLE t; INSERT INTO u (id) VALUES (1)",
    ]),
  );
  assert.equal(result.flows.length, 2);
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
  assert.deepEqual(result.flows[1], {
    _tag: "DataFlow",
    assignments: [{ column: "id", value: { _tag: "Literal", value: 1 } }],
    document: 1,
    mayAbort: true,
    reads: [],
    rows: { shape: { _tag: "Total" }, sources: [] },
    sideWrites: [],
    statement: 1,
    target: { name: "u" },
    write: "insert",
  });
  assert.equal(result.uses[0]!.document, 1);
  assert.equal(result.uses[0]!.statement, 0);
  assert.equal(result.uses[1]!.document, 1);
  assert.equal(result.uses[1]!.statement, 1);
  assert.equal(result.uses[1]!.print, "INSERT INTO u (id) VALUES (1)");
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

test("INSERT INTO lowers to one exact flow and use in written column order", () => {
  const source =
    "CREATE TABLE t (id INT, a INT); CREATE TABLE u (id INT); INSERT INTO t (a, id) VALUES (2, 1)";
  const statements = run(internal.decode(source));
  assert.deepEqual(
    statements.map((item) => item._tag),
    ["CreateTable", "CreateTable", "Insert"],
  );
  const result = run(replayData([source]));
  const target = { name: "t" };
  // The explicit list keeps its written order — a first, then id — not the model order, and the
  // assignments carry canonical column keys with plain literals: no domain, no altered value.
  assert.deepEqual(result.flows, [
    {
      _tag: "DataFlow",
      assignments: [
        { column: "a", value: { _tag: "Literal", value: 2 } },
        { column: "id", value: { _tag: "Literal", value: 1 } },
      ],
      mayAbort: true,
      reads: [],
      rows: { shape: { _tag: "Total" }, sources: [] },
      sideWrites: [],
      statement: 2,
      target,
      write: "insert",
    },
  ]);
  assert.deepEqual(result.uses, [
    {
      kind: "insert",
      overwrites: [],
      print: "INSERT INTO t (a, id) VALUES (2, 1)",
      reads: { columns: [], tables: [] },
      statement: 2,
      target,
      writes: {
        columns: [
          { column: "a", table: target },
          { column: "id", table: target },
        ],
        tables: [target],
      },
    },
  ]);
});

test("an omitted column list lowers in model order and a NULL cell stays Null", () => {
  const result = run(
    replayData(["CREATE TABLE t (id INT, a INT NULL); INSERT INTO t VALUES (1, NULL)"]),
  );
  const target = { name: "t" };
  // No written list: the model order (id, a) pairs the values, and the print keeps the list absent.
  assert.deepEqual(result.flows, [
    {
      _tag: "DataFlow",
      assignments: [
        { column: "id", value: { _tag: "Literal", value: 1 } },
        { column: "a", value: { _tag: "Null" } },
      ],
      mayAbort: true,
      reads: [],
      rows: { shape: { _tag: "Total" }, sources: [] },
      sideWrites: [],
      statement: 1,
      target,
      write: "insert",
    },
  ]);
  assert.deepEqual(result.uses, [
    {
      kind: "insert",
      overwrites: [],
      print: "INSERT INTO t VALUES (1, NULL)",
      reads: { columns: [], tables: [] },
      statement: 1,
      target,
      writes: {
        columns: [
          { column: "id", table: target },
          { column: "a", table: target },
        ],
        tables: [target],
      },
    },
  ]);
});

test("insert targets keep the walk's own diagnostics and the shared FK and external guards", () => {
  for (const [source, code, message] of [
    [
      "CREATE TABLE t (id INT); INSERT INTO missing (id) VALUES (1)",
      "UndeclaredTable",
      "INSERT INTO missing: table missing is not declared by an earlier statement",
    ],
    [
      "CREATE TABLE t (id INT); CREATE VIEW v AS SELECT id FROM t; INSERT INTO v (id) VALUES (1)",
      "WrongObjectKind",
      "INSERT INTO v: v is a view",
    ],
    [
      "CREATE TABLE t (id INT); INSERT INTO T (id) VALUES (1)",
      "CaseMismatch",
      "INSERT INTO T: table T is declared as t: the spellings differ only by case",
    ],
    [
      "CREATE TABLE t (id INT); INSERT INTO d.t (id) VALUES (1)",
      "UndeclaredNamespace",
      "INSERT INTO d.t: database d is not declared by an earlier statement",
    ],
  ] as const) {
    const finding = only(refusal(source), code);
    assert.equal(finding.message, message, source);
  }
  const own = only(
    refusal(
      "CREATE TABLE p (id INT PRIMARY KEY);" +
        " CREATE TABLE c (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES p (id));" +
        " INSERT INTO c (id, p) VALUES (1, 1)",
    ),
    "NotModelledYet",
  );
  assert.match(own.message, /foreign keys of the inserted table are not supported yet$/);
  const incoming = only(
    refusal(
      "CREATE TABLE p (id INT PRIMARY KEY);" +
        " CREATE TABLE c (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES p (id));" +
        " INSERT INTO p (id) VALUES (1)",
    ),
    "NotModelledYet",
  );
  assert.match(
    incoming.message,
    /foreign keys referencing the inserted table are not supported yet$/,
  );
  const external = only(
    refusal(
      "CREATE TABLE t (id INT); DECLARE EXTERNAL TABLE app.ext (id INT); INSERT INTO t (id) VALUES (1)",
    ),
    "NotModelledYet",
  );
  assert.match(external.message, /external tables in the replay are not supported yet$/);
  // Control: without the FK and the external the same insert succeeds.
  const control = run(replayData(["CREATE TABLE t (id INT); INSERT INTO t (id) VALUES (1)"]));
  assert.equal(control.flows.length, 1);
});

test("an unknown insert column reports the walk's structured UndeclaredColumn", () => {
  // The complete diagnostic object: the folded key in column, missing:{column, table}, the written
  // spelling in the message, and the walk's own side and statement location.
  const diagnostics = refusal("CREATE TABLE t (id INT); INSERT INTO t (id, missing) VALUES (1, 2)");
  assert.equal(diagnostics.length, 1, JSON.stringify(diagnostics));
  assert.deepEqual(diagnostics[0], {
    code: "UndeclaredColumn",
    column: "missing",
    message: "column missing is not a column of t",
    missing: { column: "missing", table: { name: "t" } },
    side: "after",
    statement: 1,
    table: { name: "t" },
  });
  // The written spelling stays in the message while the folded key identifies the column.
  const spelled = only(
    refusal("CREATE TABLE t (id INT); INSERT INTO t (id, MISSING) VALUES (1, 2)"),
    "UndeclaredColumn",
  );
  assert.equal(spelled.message, "column MISSING is not a column of t");
  assert.equal(spelled.column, "missing");
  assert.deepEqual(spelled.missing, { column: "missing", table: { name: "t" } });
});

test("the unknown-name pass precedes the duplicate, arity and coverage checks", () => {
  // Unknown + duplicate: the UndeclaredColumn wins, not the NotModelledYet duplicate refusal.
  const duplicated = only(
    refusal("CREATE TABLE t (id INT); INSERT INTO t (id, id, missing) VALUES (1, 2, 3)"),
    "UndeclaredColumn",
  );
  assert.equal(duplicated.message, "column missing is not a column of t");
  // Unknown + arity: the UndeclaredColumn wins too.
  const arity = only(
    refusal("CREATE TABLE t (id INT); INSERT INTO t (missing) VALUES (1, 2)"),
    "UndeclaredColumn",
  );
  assert.equal(arity.message, "column missing is not a column of t");
});

test("duplicate, arity and coverage insert forms are NotModelledYet refusals", () => {
  const duplicate = only(
    refusal("CREATE TABLE t (id INT); INSERT INTO t (id, ID) VALUES (1, 2)"),
    "NotModelledYet",
  );
  assert.equal(
    duplicate.message,
    "INSERT INTO t: column ID is listed more than once, which is not supported yet",
  );
  const arity = only(
    refusal("CREATE TABLE t (id INT, a INT); INSERT INTO t (id, a) VALUES (1)"),
    "NotModelledYet",
  );
  assert.equal(
    arity.message,
    "INSERT INTO t: 1 values for 2 listed columns, which is not supported yet",
  );
  const omitted = only(
    refusal("CREATE TABLE t (id INT, a INT); INSERT INTO t VALUES (1)"),
    "NotModelledYet",
  );
  assert.equal(
    omitted.message,
    "INSERT INTO t: 1 values for the 2 columns of t, which is not supported yet",
  );
  const coverage = only(
    refusal("CREATE TABLE t (id INT, a INT); INSERT INTO t (id) VALUES (1)"),
    "NotModelledYet",
  );
  assert.equal(
    coverage.message,
    "INSERT INTO t: the column list does not cover every column of t, which is not supported yet",
  );
});

test("tables with Default, AutoIncrement or Generated constraints refuse the insert wholesale", () => {
  for (const [source, kind] of [
    ["CREATE TABLE t (id INT, a INT DEFAULT 5); INSERT INTO t (id, a) VALUES (1, 2)", "Default"],
    [
      "CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY, a INT); INSERT INTO t (id, a) VALUES (1, 2)",
      "AutoIncrement",
    ],
    [
      "CREATE TABLE t (a INT, b INT GENERATED ALWAYS AS (a + 1) STORED); INSERT INTO t (a, b) VALUES (1, 2)",
      "Generated",
    ],
  ] as const) {
    // Even a full explicit row is refused: the policy boundary is wholesale, not per omitted column.
    const finding = only(refusal(source), "NotModelledYet");
    assert.equal(
      finding.message,
      `INSERT INTO t: tables with ${kind} constraints are not supported yet`,
    );
  }
});

test("non-integer column types refuse the insert by canonical name", () => {
  for (const [source, message] of [
    [
      "CREATE TABLE t (d BOOLEAN); INSERT INTO t (d) VALUES (1)",
      "INSERT INTO t: column d of type BOOLEAN is not supported yet",
    ],
    [
      "CREATE TABLE t (e YEAR); INSERT INTO t (e) VALUES (2000)",
      "INSERT INTO t: column e of type YEAR is not supported yet",
    ],
    [
      "CREATE TABLE t (s VARCHAR(3)); INSERT INTO t (s) VALUES (1)",
      "INSERT INTO t: column s of type VARCHAR is not supported yet",
    ],
  ] as const) {
    assert.equal(only(refusal(source), "NotModelledYet").message, message, source);
  }
});

test("integer bounds are proven exactly, with accepted controls at each bound", () => {
  // TINYINT: both domain bounds accepted, one past each refused.
  assert.equal(
    run(replayData(["CREATE TABLE t (x TINYINT); INSERT INTO t (x) VALUES (127)"])).flows.length,
    1,
  );
  assert.equal(
    run(replayData(["CREATE TABLE t (x TINYINT); INSERT INTO t (x) VALUES (-128)"])).flows.length,
    1,
  );
  assert.equal(
    only(refusal("CREATE TABLE t (x TINYINT); INSERT INTO t (x) VALUES (128)"), "NotModelledYet")
      .message,
    "INSERT INTO t: value 128 for column x is out of range, which is not supported yet",
  );
  assert.equal(
    only(refusal("CREATE TABLE t (x TINYINT); INSERT INTO t (x) VALUES (-129)"), "NotModelledYet")
      .message,
    "INSERT INTO t: value -129 for column x is out of range, which is not supported yet",
  );
  // Unsigned: the domain minimum is 0, so -1 is out of range while 255 is accepted.
  assert.equal(
    run(replayData(["CREATE TABLE t (x TINYINT UNSIGNED); INSERT INTO t (x) VALUES (255)"])).flows
      .length,
    1,
  );
  assert.match(
    only(
      refusal("CREATE TABLE t (x TINYINT UNSIGNED); INSERT INTO t (x) VALUES (-1)"),
      "NotModelledYet",
    ).message,
    /value -1 for column x is out of range, which is not supported yet$/,
  );
  // BIGINT: the domain bound and the JS-safe bound are distinct proofs — 2^53-1 is accepted,
  // 2^53+1 is inside the domain but not a safe integer, and 2^63 is out of the domain.
  assert.equal(
    run(replayData(["CREATE TABLE t (x BIGINT); INSERT INTO t (x) VALUES (9007199254740991)"]))
      .flows.length,
    1,
  );
  assert.match(
    only(
      refusal("CREATE TABLE t (x BIGINT); INSERT INTO t (x) VALUES (9007199254740993)"),
      "NotModelledYet",
    ).message,
    /value 9007199254740993 for column x is not a safe integer, which is not supported yet$/,
  );
  assert.match(
    only(
      refusal("CREATE TABLE t (x BIGINT); INSERT INTO t (x) VALUES (9223372036854775808)"),
      "NotModelledYet",
    ).message,
    /value 9223372036854775808 for column x is out of range, which is not supported yet$/,
  );
});

test("a NULL for a NOT NULL primary key is refused, where a nullable column accepts it", () => {
  // Walk-produced primary-key columns carry NotNull, so the explicit NULL is proven rejected.
  const finding = only(
    refusal("CREATE TABLE t (id INT PRIMARY KEY); INSERT INTO t (id) VALUES (NULL)"),
    "NotModelledYet",
  );
  assert.equal(finding.message, "INSERT INTO t: NULL for column id is not supported yet");
  // Precedence: the wholesale AutoIncrement policy refusal fires before per-value NULL lowering,
  // so an AUTO_INCREMENT column never reaches the explicitNull proof at all.
  const autoIncrement = only(
    refusal(
      "CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY, a INT); INSERT INTO t (id, a) VALUES (NULL, 1)",
    ),
    "NotModelledYet",
  );
  assert.equal(
    autoIncrement.message,
    "INSERT INTO t: tables with AutoIncrement constraints are not supported yet",
  );
  // Control: a nullable column accepts the explicit NULL (pinned in the model-order test above).
  const ok = run(
    replayData(["CREATE TABLE t (id INT, a INT NULL); INSERT INTO t (id, a) VALUES (1, NULL)"]),
  );
  assert.equal(ok.flows.length, 1);
});

test("the insert flow attaches no domains, so the fit hook is never called", () => {
  const replayed = run(replayData(["CREATE TABLE t (id INT); INSERT INTO t (id) VALUES (1)"]));
  const flow = replayed.flows[0]!;
  assert.equal(flow._tag, "DataFlow");
  if (flow._tag === "DataFlow") {
    assert.equal(flow.domains, undefined);
    for (const assignment of flow.assignments) {
      assert.deepEqual(Object.keys(assignment.value).sort(), ["_tag", "value"]);
    }
  }
  let calls = 0;
  const checked = checkDataFlows({
    after: replayed.schema,
    answers: [],
    fitGuard: () => {
      calls += 1;
      return { _tag: "NoGuardNeeded" };
    },
    flows: replayed.flows,
    schema: replayed.schema,
  });
  assert.equal(calls, 0, "the fit hook was called for a domain-free insert flow");
  assert.deepEqual(checked.fitGuards, []);
});

test("the actual replayed insert flow changes what a later truncate may harmlessly write", () => {
  // The composition test consumes the ACTUAL replayed flows, not a hand-written marker: two
  // truncates clear t and u, the insert adds a row to t, and the later truncates observe it.
  const replayed = run(
    replayData([
      "CREATE TABLE t (id INT); CREATE TABLE u (id INT); TRUNCATE TABLE t; TRUNCATE TABLE u;" +
        " INSERT INTO t (id) VALUES (1); TRUNCATE TABLE t; TRUNCATE TABLE u",
    ]),
  );
  assert.deepEqual(
    replayed.flows.map((flow) => [
      flow._tag === "DataFlow" ? flow.write : flow._tag,
      flow.statement,
    ]),
    [
      ["truncate", 2],
      ["truncate", 3],
      ["insert", 4],
      ["truncate", 5],
      ["truncate", 6],
    ],
  );
  const input = (flows: readonly StatementFlow[]) => ({
    after: replayed.schema,
    answers: [],
    flows,
    schema: replayed.schema,
  });
  const withInsert = checkDataFlows(input(replayed.flows));
  // The insert at statement 4 may harmlessly write every column of the emptied t, and it leaves a
  // row behind, so the truncate at statement 5 may harmlessly write nothing; u, truncated at 3 and
  // never inserted into, is known empty again at statement 6.
  assert.deepEqual(withInsert.harmlessWrites, [
    { columns: [], statement: 2 },
    { columns: [], statement: 3 },
    { columns: "every column", statement: 4 },
    { columns: [], statement: 5 },
    { columns: "every column", statement: 6 },
  ]);
  // Without the actual insert flow the statement-5 truncate would see an empty t: the differential
  // proves the replayed insert flow, its target and its sources:[] are load-bearing.
  const withoutInsert = checkDataFlows(
    input(replayed.flows.filter((flow) => flow.statement !== 4)),
  );
  assert.deepEqual(withoutInsert.harmlessWrites, [
    { columns: [], statement: 2 },
    { columns: [], statement: 3 },
    { columns: "every column", statement: 5 },
    { columns: "every column", statement: 6 },
  ]);
});

test("a hand-built Insert fails closed publicly and replays through the internal dispatch", () => {
  const statements = run(internal.decode("CREATE TABLE t (id INT)"));
  // The document is DDL-only, so every parsed value is a public Statement.
  const ddl = statements as readonly Statement[];
  const valid = {
    _tag: "Insert",
    columns: ["id"],
    table: { name: "t" },
    values: [{ _tag: "Integer", text: "1" }],
  } as const;
  // Public walk, no handler: fail closed with the INSERT wording.
  const result = run(Effect.result(toDatabaseSchema([...ddl, valid as unknown as Statement])));
  assert.ok(Result.isFailure(result), "the hand-built Insert is accepted");
  const finding = only((result.failure as SchemaDiffError).diagnostics, "NotModelledYet");
  assert.equal(finding.message, "INSERT INTO t: data statements are not supported yet");
  assert.equal(finding.statement, 1);
  // Malformed hand-built shapes fail closed too, without crashing.
  for (const malformed of [
    { _tag: "Insert" },
    { _tag: "Insert", table: 42 },
    { _tag: "Insert", table: { name: "t" } },
    { _tag: "Insert", table: { name: "t" }, values: [] },
    { _tag: "Insert", table: { name: "t" }, values: [{ _tag: "Integer", text: 1 }] },
    { _tag: "Insert", table: { name: "t" }, values: [{ _tag: "Whatever" }] },
    { _tag: "Insert", columns: "id", table: { name: "t" }, values: [{ _tag: "Null" }] },
    { _tag: "Insert", columns: [1], table: { name: "t" }, values: [{ _tag: "Null" }] },
  ]) {
    const refused = run(
      Effect.result(toDatabaseSchema([...ddl, malformed as unknown as Statement])),
    );
    assert.ok(Result.isFailure(refused), JSON.stringify(malformed));
    only((refused.failure as SchemaDiffError).diagnostics, "NotModelledYet");
  }
  // Malformed hand-built shapes fail closed through the internal dispatch as well, with no
  // exception — sparse column and value lists included. The sparse arrays below are genuine holes
  // (built by length assignment, since sparse literals are lint-forbidden): for…of reads a hole
  // as undefined while some/map skip it, so they are malformed here instead of crashing foldKey
  // on an undefined name.
  const sparseColumns: unknown[] = [];
  sparseColumns.length = 1;
  const idThenHole: unknown[] = ["id"];
  idThenHole.length = 2;
  const sparseValues: unknown[] = [];
  sparseValues.length = 1;
  for (const malformed of [
    { _tag: "Insert", table: { name: "t" } },
    { _tag: "Insert", columns: sparseColumns, table: { name: "t" }, values: [{ _tag: "Null" }] },
    { _tag: "Insert", columns: idThenHole, table: { name: "t" }, values: [{ _tag: "Null" }] },
    { _tag: "Insert", columns: ["id"], table: { name: "t" }, values: sparseValues },
    { _tag: "Insert", columns: "id", table: { name: "t" }, values: [{ _tag: "Null" }] },
  ]) {
    const refused = run(
      Effect.result(replayDataStatements([...statements, malformed as unknown as Statement])),
    );
    assert.ok(Result.isFailure(refused), JSON.stringify(malformed));
    assert.equal(
      only((refused.failure as SchemaDiffError).diagnostics, "NotModelledYet").message,
      "INSERT INTO t: a malformed INSERT is not supported yet",
      JSON.stringify(malformed),
    );
  }
  // Internal dispatch: a hand-built valid Insert replays and emits its flow and use.
  const replayed = run(replayDataStatements([...statements, valid]));
  assert.equal(replayed.flows.length, 1);
  assert.equal(replayed.uses.length, 1);
  assert.equal(replayed.uses[0]!.print, "INSERT INTO t (id) VALUES (1)");
  assert.equal(replayed.uses[0]!.kind, "insert");
  const flow = replayed.flows[0]!;
  assert.equal(flow._tag, "DataFlow");
  if (flow._tag === "DataFlow") {
    assert.deepEqual(flow.assignments, [{ column: "id", value: { _tag: "Literal", value: 1 } }]);
  }
});

test("a hand-built trigger tag is refused internally, justifying the empty sideWrites", () => {
  // sideWrites:[] rests on the closed replay envelope — the public Statement union has no trigger
  // members and the internal replay refuses hand-built unknown tags — not on live-database trigger
  // discovery. A trigger-shaped tag must therefore never reach a resolution.
  const statements = run(internal.decode("CREATE TABLE t (id INT)"));
  const result = run(
    Effect.result(
      replayDataStatements([...statements, { _tag: "CreateTrigger" } as unknown as Statement]),
    ),
  );
  assert.ok(Result.isFailure(result), "the hand-built trigger tag is accepted internally");
  const finding = only((result.failure as SchemaDiffError).diagnostics, "NotModelledYet");
  assert.equal(
    finding.message,
    "CreateTrigger statements: this statement tag is not supported yet",
  );
  assert.equal(finding.statement, 1);
  // The accepted INSERT flow itself carries empty sideWrites, and the public no-handler control
  // above keeps the old unknown-tag ignore.
  const ok = run(replayData(["CREATE TABLE t (id INT); INSERT INTO t (id) VALUES (1)"]));
  const flow = ok.flows[0]!;
  assert.equal(flow._tag, "DataFlow");
  if (flow._tag === "DataFlow") {
    assert.deepEqual(flow.sideWrites, []);
  }
});
