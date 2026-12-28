// Replay of VACUUM, ANALYZE and CHECKPOINT (ADR 0075 Decision 9, planner decisions M3 to M5 and M7
// of PGS-06): names, options, block rules and costs. Compared with PostgreSQL in
// `native/maintenance.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { completionCandidates, definitions, referenceAt } from "@uncutsql/core";
import type { CostItem, DiffDiagnostic, ExternalUse } from "@uncutsql/core";

import { dialect, languageService } from "../src/index.ts";
import { indexState } from "./index-maintenance-state.ts";
import {
  beforeBlock,
  blockedRuns,
  clusterRuns,
  costTables,
  indexAccepted,
  indexedTables,
  indexRefusals,
  nameRefusals,
  optionRefusals,
  reindexRuns,
  rewriteCases,
  skipped,
  vacuumOptionRefusals,
} from "./maintenance-runs.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const run = (sql: string) =>
  Effect.runSync(Effect.result(dialect.toDatabaseSchema(parse(sql), "after")));

const diagnostics = (sql: string): readonly string[] => {
  const result = run(sql);
  return Result.isSuccess(result)
    ? []
    : (result.failure as unknown as { diagnostics: readonly DiffDiagnostic[] }).diagnostics.map(
        ({ code, message }) => `${code}: ${message}`,
      );
};

const table = "CREATE TABLE t (a integer, b text)";

test("each option refusal of VACUUM and ANALYZE has PostgreSQL's message", () => {
  for (const [sql, message] of vacuumOptionRefusals) {
    assert.deepEqual(diagnostics(`${table}; ${sql};`), [`IncompatibleChange: ${message}`], sql);
  }
  for (const sql of optionRefusals) {
    assert.deepEqual(diagnostics(`${table}; ${sql};`), [], sql);
  }
});

test("options are refused before the transaction block, names after it", () => {
  const block = "InTransactionBlock: VACUUM cannot run inside a transaction block";
  const inBlock = (sql: string) => diagnostics(`${table}; BEGIN; ${sql}; COMMIT;`);
  assert.deepEqual(inBlock("VACUUM"), [block]);
  assert.deepEqual(inBlock("VACUUM nope"), [block]);
  assert.deepEqual(inBlock("VACUUM FULL t"), [block]);
  assert.deepEqual(inBlock("VACUUM (FULL, PARALLEL 2) t"), [
    "IncompatibleChange: VACUUM FULL cannot be performed in parallel",
  ]);
  assert.deepEqual(inBlock("ANALYZE t; CHECKPOINT"), []);
});

test("after COMMIT, VACUUM and ANALYZE are steps and CHECKPOINT is not", () => {
  const envelope = `BEGIN; ${table}; VACUUM; ANALYZE t; COMMIT`;
  assert.deepEqual(diagnostics(`BEGIN; ${table}; COMMIT; VACUUM FULL t; ANALYZE t;`), []);
  assert.deepEqual(diagnostics(`BEGIN; ${table}; COMMIT; CHECKPOINT;`), [
    "StatementAfterCommit: CHECKPOINT comes after COMMIT: the migration runner runs only steps after COMMIT, so write it between BEGIN and COMMIT",
  ]);
  assert.equal(diagnostics(`${envelope};`).length, 1);
});

test("a missing relation or column, and a column twice, are refused", () => {
  for (const [sql, , diagnostic] of nameRefusals) {
    assert.deepEqual(diagnostics(`${table}; ${sql};`), [diagnostic], sql);
  }
});

test("relations PostgreSQL skips, temporary and external ones are accepted", () => {
  for (const sql of skipped.statements) {
    assert.deepEqual(diagnostics(`${skipped.setup}; ${sql};`), [], sql);
  }
  const temporary =
    "CREATE TEMPORARY TABLE u (a integer); CREATE TEMPORARY VIEW w AS SELECT 1 AS x";
  assert.deepEqual(diagnostics(`${temporary}; ANALYZE u (a), w (y); VACUUM FULL u;`), []);
  const external = "DECLARE EXTERNAL TABLE auth.users (id integer)";
  assert.deepEqual(diagnostics(`${external}; ANALYZE auth.users (id); VACUUM auth.users;`), []);
  assert.deepEqual(diagnostics(`${external}; ANALYZE auth.users (nope);`), [
    'UndeclaredColumn: ANALYZE auth.users: column "nope" of relation "users" does not exist',
  ]);
});

test("external uses are the named table and columns", () => {
  const uses: ExternalUse[] = [];
  Effect.runSync(
    dialect.toDatabaseSchema(
      parse("DECLARE EXTERNAL TABLE auth.users (id integer, name text); ANALYZE auth.users (id);"),
      "after",
      { onExternalUse: (use) => uses.push(use) },
    ),
  );
  assert.deepEqual(
    uses.map((use) => use.externals.tables?.map((item) => item.columns.map(({ name }) => name))),
    [[["id"]]],
  );
});

const costsOf = (sql: string): readonly CostItem[] => {
  const flow = Effect.runSync(dialect.toDataFlow!(parse(sql))).at(-1)!;
  assert.ok(flow._tag === "StructureFlow" && flow.steps.length === 0, sql);
  return flow.costs ?? [];
};

test("VACUUM FULL locks and rewrites each table with storage it reaches", () => {
  for (const [sql, rewritten] of rewriteCases) {
    const costs = costsOf(`${costTables}; ${sql};`);
    const names = (tag: CostItem["_tag"]) =>
      costs
        .flatMap((item) => (item._tag === tag && "table" in item ? [item.table!.name] : []))
        .toSorted();
    assert.deepEqual(names("Rewrite"), rewritten, sql);
    assert.deepEqual(names("Lock"), rewritten, sql);
    for (const item of costs) {
      assert.ok(item._tag !== "Lock" || item.mode === "ACCESS EXCLUSIVE", sql);
    }
  }
  // Another session holds no temporary table.
  assert.deepEqual(costsOf("CREATE TEMPORARY TABLE u (a integer); VACUUM FULL u;"), []);
  for (const sql of ["VACUUM", "VACUUM (FULL false) t", "ANALYZE", "CHECKPOINT"]) {
    assert.deepEqual(costsOf(`${table}; ${sql};`), [], sql);
  }
});

test("the tables and columns of VACUUM and ANALYZE resolve and complete", () => {
  const source = `${table}; VACUUM (ANALYZE, VERBOSE) t (b); ANALYZE t (a, nope);`;
  const analysis = languageService.analyze(source);
  for (const [token, declared] of [
    ["t (b)", "t (a integer"],
    ["b);", "b text"],
    ["a, nope", "a integer"],
  ]) {
    const reference = referenceAt(analysis, source.indexOf(token!));
    assert.ok(reference, token);
    assert.deepEqual(
      definitions(reference, analysis).map((span) => span.start),
      [source.indexOf(declared!)],
      token,
    );
  }
  // The option words are no references.
  assert.equal(referenceAt(analysis, source.indexOf("VERBOSE")), undefined);
  assert.deepEqual(
    analysis.diagnostics.map((item) => item.message),
    ['ANALYZE public.t: column "nope" of relation "t" does not exist'],
  );
  for (const [text, expected] of [
    ["ANALYZE ", "t"],
    ["VACUUM (ANALYZE) t (", "a"],
  ]) {
    const completion = languageService.complete!(text!, text!.length)!;
    const candidates = completionCandidates(completion, [
      { declarations: completion.declarations ?? [] },
      languageService.analyze(`${table};`),
    ]).map((candidate) => candidate.text);
    assert.ok(candidates.includes(expected!), text);
  }
});

const fast = "DECLARE EXTERNAL TABLESPACE fast";
const state = (sql: string) => {
  const result = run(sql);
  assert.ok(Result.isSuccess(result), `${sql}: ${diagnostics(sql).join("; ")}`);
  return indexState(result.success);
};
const after = (statements: readonly string[]) =>
  state([fast, indexedTables, ...statements].join(";\n"));

test("CLUSTER sets the clustering index of a table, a view and each leaf partition", () => {
  assert.deepEqual(
    clusterRuns.map((statements) => after(statements).clustered),
    [
      ["t.i"],
      ["t.i"],
      ["t.t_pkey"],
      ["m.mi"],
      ["p1.p1_a_idx", "p3.p3_a_idx"],
      ["p1.p1_pkey", "p3.p3_pkey"],
      ["t.i"],
    ],
  );
});

test("REINDEX (TABLESPACE) moves the indexes it rebuilds, and nothing else does", () => {
  const moved = (target: string) =>
    after([`REINDEX (TABLESPACE fast) ${target}`]).moved.map((item) => item.replace(":fast", ""));
  const ofT = ["h", "i", "part", "t_pkey", "t_r_excl"];
  const leaves = ["p1_a_idx", "p1_pkey", "p3_a_idx", "p3_pkey"];
  assert.deepEqual(moved("INDEX t_pkey"), ["t_pkey"]);
  assert.deepEqual(moved("INDEX pi"), ["p1_a_idx", "p3_a_idx"]);
  assert.deepEqual(moved("INDEX p_pkey"), ["p1_pkey", "p3_pkey"]);
  assert.deepEqual(moved("TABLE t"), ofT);
  assert.deepEqual(moved("TABLE CONCURRENTLY t"), ofT.slice(0, -1));
  assert.deepEqual(moved("TABLE p"), leaves);
  assert.deepEqual(moved("SCHEMA sc"), ["xi"]);
  assert.deepEqual(moved("DATABASE"), [...ofT, "mi", ...leaves, "xi"].toSorted());
  assert.deepEqual(moved("SYSTEM"), []);
  assert.deepEqual(after(reindexRuns.at(-2)!).moved, [
    "h:fast",
    "part:fast",
    "t_pkey:fast",
    "t_r_excl:fast",
  ]);
  assert.deepEqual(after(reindexRuns.at(-1)!).moved, []);
  assert.deepEqual(after(["REINDEX TABLE t", "REINDEX DATABASE other"]).moved, []);
});

test("each refusal of CLUSTER and REINDEX is PostgreSQL's", () => {
  for (const [sql, , diagnostic] of indexRefusals) {
    assert.deepEqual(diagnostics(`${indexedTables}; ${sql};`), [diagnostic], sql);
  }
  for (const sql of [...indexAccepted, "CLUSTER"]) {
    assert.deepEqual(diagnostics(`${indexedTables}; ${sql};`), [], sql);
  }
});

test("the forms of a block are refused there and are steps after COMMIT", () => {
  for (const [sql, what] of blockedRuns) {
    assert.deepEqual(
      diagnostics(`${indexedTables}; BEGIN; ${sql}; COMMIT;`),
      [`InTransactionBlock: ${what} cannot run inside a transaction block`],
      sql,
    );
  }
  for (const sql of beforeBlock) {
    const found = diagnostics(`${indexedTables}; BEGIN; ${sql}; COMMIT;`);
    assert.equal(found.length, 1, sql);
    assert.ok(!found[0]!.startsWith("InTransactionBlock"), sql);
  }
  for (const sql of [
    "CLUSTER",
    "CLUSTER p USING pi",
    "REINDEX TABLE p",
    "REINDEX SCHEMA CONCURRENTLY public",
    "REINDEX DATABASE",
    "CLUSTER t USING i",
  ]) {
    assert.deepEqual(diagnostics(`BEGIN; ${indexedTables}; COMMIT; ${sql};`), [], sql);
  }
});

test("temporary and external tables are clustered and reindexed on their own entries", () => {
  const temporary = "CREATE TEMPORARY TABLE w (a integer PRIMARY KEY)";
  for (const sql of [
    "CLUSTER w USING w_pkey; CLUSTER w",
    "REINDEX (TABLESPACE fast) TABLE CONCURRENTLY w",
    "REINDEX (TABLESPACE fast) INDEX w_pkey",
  ]) {
    assert.deepEqual(diagnostics(`${fast}; ${temporary}; ${sql};`), [], sql);
  }
  assert.deepEqual(diagnostics(`${temporary}; CLUSTER w;`), [
    'UndeclaredIndex: CLUSTER public.w: there is no previously clustered index for table "w"',
  ]);
  const external = "DECLARE EXTERNAL TABLE auth.users (id integer)";
  assert.deepEqual(diagnostics(`${external}; REINDEX TABLE auth.users;`), []);
});

test("PREPARE TRANSACTION is refused when a maintenance statement operates on a temporary object", () => {
  const setup = `CREATE TABLE s (a integer); CREATE INDEX i ON s (a); CREATE TEMPORARY TABLE w (a integer PRIMARY KEY); CREATE TEMPORARY TABLE l (LIKE s INCLUDING INDEXES)`;
  const refused = [
    "IncompatibleChange: cannot PREPARE a transaction that has operated on temporary objects",
  ];
  for (const sql of [
    "CLUSTER w USING w_pkey",
    "REINDEX INDEX w_pkey",
    "REINDEX TABLE w",
    "REINDEX INDEX l_a_idx",
    "ANALYZE",
  ]) {
    assert.deepEqual(
      diagnostics(`${setup}; BEGIN; ${sql}; PREPARE TRANSACTION 'x';`),
      refused,
      sql,
    );
  }
  assert.deepEqual(diagnostics(`${setup}; BEGIN; PREPARE TRANSACTION 'x';`), []);
  for (const sql of ["REINDEX TABLE s", "REINDEX INDEX i"]) {
    assert.deepEqual(diagnostics(`${setup}; BEGIN; ${sql}; PREPARE TRANSACTION 'x';`), [], sql);
  }
  assert.deepEqual(
    diagnostics(
      "CREATE TABLE s (a integer); CREATE TEMPORARY VIEW v AS SELECT 1 AS x; BEGIN; ANALYZE; PREPARE TRANSACTION 'x';",
    ),
    [],
  );
  assert.deepEqual(
    diagnostics(
      "CREATE TABLE s (a integer); CREATE INDEX i ON s (a); CREATE TEMPORARY TABLE k (a integer CONSTRAINT i CHECK (a > 0)); BEGIN; REINDEX INDEX i; PREPARE TRANSACTION 'x';",
    ),
    [],
  );
});

test("a prepared transaction is stale after CLUSTER USING and REINDEX (TABLESPACE)", () => {
  for (const sql of ["CLUSTER t USING i", "REINDEX (TABLESPACE fast) TABLE t"]) {
    const found = diagnostics(
      `${fast}; ${indexedTables}; BEGIN; PREPARE TRANSACTION 'x'; ${sql}; COMMIT PREPARED 'x';`,
    );
    assert.equal(found.length, 1, sql);
    assert.match(found[0]!, /changed since PREPARE TRANSACTION/, sql);
  }
});

test("CLUSTER USING leaves the schema ALTER TABLE CLUSTER ON leaves", () => {
  const schema = (sql: string) => Result.getOrThrow(run(`${indexedTables}; ${sql};`));
  assert.deepEqual(schema("CLUSTER t USING i"), schema("ALTER TABLE t CLUSTER ON i"));
  assert.deepEqual(schema("CLUSTER m USING mi"), schema("ALTER MATERIALIZED VIEW m CLUSTER ON mi"));
});

test("CLUSTER and REINDEX cost their locks, rewrites and index builds", () => {
  const costs = (sql: string) =>
    costsOf(`${indexedTables}; ${sql};`).map((item) =>
      item._tag === "Lock"
        ? `${item.mode} ${item.table!.name}`
        : item._tag === "IndexBuild"
          ? `build ${item.index} on ${item.table.name}`
          : `${item._tag} ${"table" in item ? item.table!.name : ""}`,
    );
  assert.deepEqual(costs("REINDEX INDEX i"), ["SHARE t", "ACCESS EXCLUSIVE i", "build i on t"]);
  assert.deepEqual(costs("REINDEX TABLE u"), ["SHARE u"]);
  assert.deepEqual(costs("CLUSTER t USING i"), ["ACCESS EXCLUSIVE t", "Rewrite t"]);
  assert.deepEqual(
    costs("CLUSTER p USING pi").filter((item) => item.startsWith("Rewrite")),
    ["Rewrite p1", "Rewrite p3"],
  );
  assert.deepEqual(
    costs("CLUSTER t USING i; CLUSTER p USING pi; CLUSTER").filter((item) =>
      item.startsWith("Rewrite"),
    ),
    ["Rewrite t", "Rewrite p1", "Rewrite p3"],
  );
  assert.deepEqual(
    costs("REINDEX INDEX pi").filter((item) => item.startsWith("build")),
    ["build p1_a_idx on p1", "build p3_a_idx on p3"],
  );
  for (const sql of ["REINDEX TABLE CONCURRENTLY t", "REINDEX SYSTEM"]) {
    assert.deepEqual(costs(sql), [], sql);
  }
});

test("the tables of CLUSTER and REINDEX resolve and complete", () => {
  const source = `${table}; CREATE INDEX i ON t (a); CLUSTER i ON t; REINDEX TABLE t; CLUSTER t USING nope;`;
  const analysis = languageService.analyze(source);
  for (const token of ["t; REINDEX", "t; CLUSTER t USING"]) {
    const reference = referenceAt(analysis, source.indexOf(token));
    assert.ok(reference, token);
    assert.deepEqual(
      definitions(reference, analysis).map((span) => span.start),
      [source.indexOf("t (a integer")],
      token,
    );
  }
  assert.deepEqual(
    analysis.diagnostics.map((item) => item.message),
    ['CLUSTER public.t: index "nope" for table "t" does not exist'],
  );
  for (const text of ["CLUSTER ", "REINDEX TABLE "]) {
    const completion = languageService.complete!(text, text.length)!;
    const candidates = completionCandidates(completion, [
      { declarations: completion.declarations ?? [] },
      languageService.analyze(`${table};`),
    ]).map((candidate) => candidate.text);
    assert.ok(candidates.includes("t"), text);
  }
});

test("COPY FREEZE follows a CLUSTER of its block, which rewrites the table", () => {
  const freeze = (statement: string) =>
    diagnostics(
      `CREATE TABLE t (a integer PRIMARY KEY); BEGIN; ${statement}; COPY t FROM '/dev/null' (FREEZE); COMMIT;`,
    );
  assert.deepEqual(freeze("CLUSTER t USING t_pkey"), []);
  assert.equal(freeze("REINDEX TABLE t").length, 1);
});
