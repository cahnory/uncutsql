// ADR 0075 Decision 9 (PGS-06-2): VACUUM, ANALYZE, CLUSTER, REINDEX and CHECKPOINT parse to typed
// nodes and are written back canonically. Replay does not model them yet.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { schema } from "../src/index.ts";
import { commandTag } from "../src/model/command-tags.ts";
import { transactionsOf } from "../src/model/transactions.ts";
import { trivia } from "../src/tokens.ts";
import { optionRefusals, syntaxRefusals } from "./maintenance-forms.ts";

const documents = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(documents.decode(sql));
const nodes = (sql: string) =>
  parse(sql).map((statement) => {
    const { source: _source, ...node } = statement as typeof statement & { source?: unknown };
    return node;
  });
const roundTrip = (sql: string, expected = sql) => {
  const written = Effect.runSync(documents.encode(parse(sql)));
  assert.equal(written, `${expected};`, sql);
  assert.deepEqual(nodes(written), nodes(sql), sql);
};
const failure = (sql: string) => {
  const result = Effect.runSync(Effect.result(documents.decode(sql)));
  assert.ok(Result.isFailure(result), sql);
  return result.failure.message;
};

test("VACUUM reads every option and table form", () => {
  for (const [written, printed = written] of [
    ["VACUUM"],
    ["VACUUM t"],
    ["VACUUM public.t, u (a, b)"],
    ["VACUUM ONLY t"],
    ["VACUUM ONLY (s.t) (a)", "VACUUM ONLY s.t (a)"],
    ["VACUUM t * (a)", "VACUUM t (a)"],
    ["VACUUM FULL t", "VACUUM (FULL) t"],
    ["VACUUM FREEZE", "VACUUM (FREEZE)"],
    ["VACUUM VERBOSE t", "VACUUM (VERBOSE) t"],
    ["VACUUM ANALYZE t", "VACUUM (ANALYZE) t"],
    ["VACUUM FULL FREEZE VERBOSE ANALYSE t (a)", "VACUUM (FULL, FREEZE, VERBOSE, ANALYZE) t (a)"],
    ["VACUUM (ANALYSE) t", "VACUUM (ANALYZE) t"],
    ["VACUUM (FULL true, FREEZE on, VERBOSE 1) t", "VACUUM (FULL, FREEZE, VERBOSE) t"],
    [
      "VACUUM (FULL off, VERBOSE 'FALSE', freeze \"Off\", analyze 0) t",
      "VACUUM (FULL false, FREEZE false, VERBOSE false, ANALYZE false) t",
    ],
    ["VACUUM (DISABLE_PAGE_SKIPPING, SKIP_LOCKED false) t", undefined],
    ["VACUUM (INDEX_CLEANUP) t", "VACUUM (INDEX_CLEANUP AUTO) t"],
    ["VACUUM (INDEX_CLEANUP 'Auto') t", "VACUUM (INDEX_CLEANUP AUTO) t"],
    ["VACUUM (INDEX_CLEANUP on) t", "VACUUM (INDEX_CLEANUP true) t"],
    ["VACUUM (INDEX_CLEANUP false) t"],
    ["VACUUM (PROCESS_MAIN false, PROCESS_TOAST false, TRUNCATE false) t"],
    ["VACUUM (PARALLEL 4, SKIP_DATABASE_STATS) t"],
    ["VACUUM (PARALLEL +0) t", "VACUUM (PARALLEL 0) t"],
    ["VACUUM (PARALLEL -1) t"],
    ["VACUUM (ONLY_DATABASE_STATS)"],
    ["VACUUM (BUFFER_USAGE_LIMIT '1MB') t"],
    ["VACUUM (BUFFER_USAGE_LIMIT 256) t", "VACUUM (BUFFER_USAGE_LIMIT '256') t"],
    ["VACUUM (BUFFER_USAGE_LIMIT 1.5) t", "VACUUM (BUFFER_USAGE_LIMIT '1.5') t"],
    ["VACUUM (TRUNCATE, FULL, FULL false) t", "VACUUM (FULL false, TRUNCATE) t"],
  ] as const) {
    roundTrip(written, printed);
  }
  assert.deepEqual(nodes("VACUUM (PROCESS_TOAST false) ONLY s.t (a)")[0], {
    _tag: "Vacuum",
    options: { processToast: false },
    tables: [{ columns: ["a"], name: "t", only: true, schema: "s" }],
  });
  assert.deepEqual(nodes("VACUUM FULL ANALYZE t"), nodes("VACUUM (FULL, ANALYZE) t"));
  assert.deepEqual(nodes("VACUUM")[0], { _tag: "Vacuum" });
});

test("ANALYZE and ANALYSE read their options", () => {
  for (const [written, printed = written] of [
    ["ANALYZE"],
    ["ANALYSE", "ANALYZE"],
    ["ANALYZE t, s.u (a)"],
    ["ANALYZE ONLY t"],
    ["ANALYZE VERBOSE", "ANALYZE (VERBOSE)"],
    ["ANALYSE VERBOSE t (a)", "ANALYZE (VERBOSE) t (a)"],
    ["ANALYZE (VERBOSE false, SKIP_LOCKED, BUFFER_USAGE_LIMIT '128kB') t", undefined],
  ] as const) {
    roundTrip(written, printed);
  }
  assert.deepEqual(nodes("ANALYZE VERBOSE t"), nodes("ANALYZE (VERBOSE) t"));
});

test("CLUSTER reads its forms, the legacy ones included", () => {
  for (const [written, printed = written] of [
    ["CLUSTER"],
    ["CLUSTER t"],
    ["CLUSTER public.t USING i"],
    ["CLUSTER VERBOSE", "CLUSTER (VERBOSE)"],
    ["CLUSTER VERBOSE t", "CLUSTER (VERBOSE) t"],
    ["CLUSTER VERBOSE t USING i", "CLUSTER (VERBOSE) t USING i"],
    ["CLUSTER (VERBOSE false) t"],
    ["CLUSTER (VERBOSE) t USING i"],
    ["CLUSTER i ON t", "CLUSTER t USING i"],
    ["CLUSTER i ON s.t", "CLUSTER s.t USING i"],
    ["CLUSTER VERBOSE i ON t", "CLUSTER (VERBOSE) t USING i"],
  ] as const) {
    roundTrip(written, printed);
  }
  assert.deepEqual(nodes("CLUSTER i ON s.t"), nodes("CLUSTER s.t USING i"));
});

test("REINDEX reads every kind and option", () => {
  for (const [written, printed = written] of [
    ["REINDEX INDEX i"],
    ["REINDEX INDEX public.i"],
    ["REINDEX TABLE t"],
    ["REINDEX SCHEMA public"],
    ["REINDEX DATABASE"],
    ["REINDEX DATABASE d"],
    ["REINDEX SYSTEM"],
    ["REINDEX SYSTEM d"],
    ["REINDEX INDEX CONCURRENTLY i"],
    ["REINDEX TABLE CONCURRENTLY s.t"],
    ["REINDEX SCHEMA CONCURRENTLY public"],
    ["REINDEX DATABASE CONCURRENTLY"],
    ["REINDEX DATABASE CONCURRENTLY d"],
    ["REINDEX (CONCURRENTLY) TABLE t", "REINDEX TABLE CONCURRENTLY t"],
    ["REINDEX (CONCURRENTLY false) INDEX i"],
    // The key word wins over the option.
    ["REINDEX (CONCURRENTLY false) TABLE CONCURRENTLY t", "REINDEX TABLE CONCURRENTLY t"],
    ["REINDEX (TABLESPACE pg_default) TABLE t", "REINDEX (TABLESPACE 'pg_default') TABLE t"],
    [
      "REINDEX (TABLESPACE a, VERBOSE false, TABLESPACE b) INDEX i",
      "REINDEX (VERBOSE false, TABLESPACE 'b') INDEX i",
    ],
    [
      "REINDEX (VERBOSE, TABLESPACE pg_default, CONCURRENTLY) TABLE t",
      "REINDEX (VERBOSE, TABLESPACE 'pg_default') TABLE CONCURRENTLY t",
    ],
    ["REINDEX (VERBOSE) SYSTEM"],
  ] as const) {
    roundTrip(written, printed);
  }
  assert.deepEqual(nodes("REINDEX (CONCURRENTLY) TABLE s.t")[0], {
    _tag: "Reindex",
    concurrently: true,
    kind: "TABLE",
    name: "t",
    schema: "s",
  });
});

test("CHECKPOINT parses", () => {
  roundTrip("CHECKPOINT");
  assert.deepEqual(nodes("CHECKPOINT"), [{ _tag: "Checkpoint" }]);
});

test("the parse refusals have PostgreSQL's messages", () => {
  for (const [sql, message] of optionRefusals) {
    assert.ok(failure(sql).includes(message), `${sql}: ${failure(sql)}`);
  }
  for (const sql of syntaxRefusals) {
    failure(sql);
  }
});

test("a value no node holds fails to encode", () => {
  for (const bad of [
    { _tag: "Vacuum", options: {} },
    { _tag: "Vacuum", options: { nope: true } },
    { _tag: "Vacuum", options: { parallel: 1.5 } },
    { _tag: "Vacuum", tables: [] },
    { _tag: "Cluster", index: "i" },
    { _tag: "Reindex", kind: "TABLE" },
    { _tag: "Reindex", kind: "SCHEMA", name: "a", schema: "b" },
  ]) {
    const result = Effect.runSync(Effect.result(documents.encode([bad] as never)));
    assert.ok(Result.isFailure(result), JSON.stringify(bad));
  }
});

test("command tags, structure and interim replay", () => {
  const sql = "VACUUM; ANALYZE; CLUSTER; REINDEX SYSTEM; CHECKPOINT";
  assert.deepEqual(parse(sql).map(commandTag), [
    "VACUUM",
    "ANALYZE",
    "CLUSTER",
    "REINDEX",
    "CHECKPOINT",
  ]);
  // Only `CLUSTER … USING` and `REINDEX (TABLESPACE …)` change the structure.
  const held = (statement: string) =>
    transactionsOf(parse(`BEGIN; PREPARE TRANSACTION 'g'; ${statement}; COMMIT PREPARED 'g'`)).at(
      -1,
    )!.refused?.code;
  assert.equal(held("CLUSTER t"), undefined);
  assert.equal(held("REINDEX TABLE t"), undefined);
  assert.equal(held("VACUUM"), undefined);
  assert.equal(held("CLUSTER t USING i"), "OpaqueStatement");
  assert.equal(held("REINDEX (TABLESPACE x) TABLE t"), "OpaqueStatement");
});
