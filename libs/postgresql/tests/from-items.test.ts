import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { NotModelledYet } from "@uncutsql/core";

import { dialect, languageService, query } from "../src/index.ts";
import type { Query, SelectCore } from "../src/index.ts";

const full = document(query);
const decode = (source: string): Query => Effect.runSync(full.decode(source));
const from = (source: string) => (decode(source).body as SelectCore).from;
const roundTrip = (source: string, expected = source) => {
  const printed = Effect.runSync(full.encode(decode(source)));
  assert.equal(printed, expected, source);
  assert.deepEqual(decode(printed), decode(source), source);
  assert.equal(Effect.runSync(full.encode(decode(printed))), printed, source);
};

test("table references keep ONLY, column aliases and TABLESAMPLE", () => {
  roundTrip("SELECT * FROM ONLY t");
  roundTrip("SELECT * FROM ONLY (s.t) x", "SELECT * FROM ONLY s.t AS x");
  roundTrip("SELECT * FROM t *", "SELECT * FROM t");
  roundTrip("SELECT * FROM t * AS x", "SELECT * FROM t AS x");
  roundTrip("SELECT * FROM t x (p, q)", "SELECT * FROM t AS x (p, q)");
  roundTrip(
    "WITH w AS (SELECT 1) SELECT * FROM w x (p)",
    "WITH w AS (SELECT 1) SELECT * FROM w AS x (p)",
  );
  roundTrip("SELECT * FROM t TABLESAMPLE system (10)");
  roundTrip("SELECT * FROM t AS x TABLESAMPLE pg_catalog.bernoulli (5 + 1) REPEATABLE (7)");
});

test("derived tables, with and without alias and LATERAL", () => {
  roundTrip("SELECT * FROM (SELECT 1)");
  roundTrip(
    "SELECT * FROM (SELECT a, b FROM t) s (p, q)",
    "SELECT * FROM (SELECT a, b FROM t) AS s (p, q)",
  );
  roundTrip("SELECT * FROM (VALUES (1, 'x')) AS v (p, q)");
  roundTrip("SELECT * FROM a, LATERAL (SELECT a.x) AS s");
  roundTrip("SELECT * FROM ((SELECT 1)) x", "SELECT * FROM (SELECT 1) AS x");
  roundTrip(
    "SELECT * FROM ((SELECT 1) UNION (SELECT 2)) x",
    "SELECT * FROM (SELECT 1 UNION SELECT 2) AS x",
  );
  roundTrip(
    "SELECT * FROM ((SELECT 1) AS x CROSS JOIN b)",
    "SELECT * FROM (SELECT 1) AS x CROSS JOIN b",
  );
  roundTrip("SELECT (SELECT 1 FROM (SELECT 2) AS x)");
});

test("comma lists bind looser than joins", () => {
  roundTrip("SELECT * FROM a, b JOIN c ON TRUE, d");
  const list = from("SELECT * FROM a, b JOIN c ON TRUE");
  assert.deepEqual(list?._tag === "FromList" && list.items.map((item) => item._tag), [
    "TableReference",
    "Join",
  ]);
});

test("NATURAL joins, USING aliases and aliased parenthesized joins", () => {
  roundTrip("SELECT * FROM a NATURAL INNER JOIN b", "SELECT * FROM a NATURAL JOIN b");
  for (const kind of ["LEFT", "RIGHT", "FULL"]) {
    roundTrip(
      `SELECT * FROM a NATURAL ${kind} OUTER JOIN b`,
      `SELECT * FROM a NATURAL ${kind} JOIN b`,
    );
  }
  roundTrip("SELECT * FROM a JOIN b USING (x) AS j");
  roundTrip("SELECT * FROM (a JOIN b USING (x)) j", "SELECT * FROM (a JOIN b USING (x)) AS j");
  roundTrip("SELECT * FROM (a CROSS JOIN b) AS j (p, q) CROSS JOIN c");
  roundTrip("SELECT * FROM c CROSS JOIN (a CROSS JOIN b) AS j");
  roundTrip("SELECT * FROM ((a CROSS JOIN b) AS j CROSS JOIN c) AS k");
});

test("what PostgreSQL's grammar refuses fails", () => {
  for (const source of [
    "SELECT * FROM a NATURAL CROSS JOIN b",
    "SELECT * FROM a NATURAL b",
    "SELECT * FROM a NATURAL JOIN b ON TRUE",
    "SELECT * FROM a JOIN b ON TRUE AS j",
    "SELECT * FROM ((a CROSS JOIN b) AS j)",
    "SELECT * FROM (a) AS x",
    "SELECT * FROM LATERAL t",
    "SELECT * FROM (a, b)",
    "SELECT * FROM a,",
    "SELECT * FROM t AS (p)",
    "SELECT * FROM t TABLESAMPLE system",
    "SELECT * FROM ((SELECT 1) x)",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(full.decode(source)))), source);
  }
});

test("locking reads the items of comma lists", () => {
  roundTrip("SELECT * FROM a, b FOR UPDATE OF b NOWAIT FOR SHARE OF a");
  const result = Effect.runSync(
    Effect.result(full.decode("WITH w AS (SELECT 1) SELECT * FROM a, w FOR UPDATE OF w")),
  );
  assert.ok(Result.isFailure(result) && /WITH query/.test(result.failure.message));
});

const diagnose = (source: string) => {
  const statements = Effect.runSync(dialect.parse(source));
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(statements)));
  if (Result.isSuccess(result)) {
    return [];
  }
  assert.ok("diagnostics" in result.failure);
  return result.failure.diagnostics.map(({ code, message }) => [code, message]);
};

const tables = "CREATE TABLE t (a int); CREATE TABLE u (a int);\n";

test("replay refuses the new FROM forms as not modelled yet", () => {
  const cases: readonly (readonly [source: string, subject: string, form: string])[] = [
    ["SELECT * FROM ONLY t", "SELECT", "ONLY in FROM"],
    ["SELECT * FROM t AS x (p)", "SELECT", "a column alias list"],
    ["SELECT * FROM t TABLESAMPLE system (1)", "SELECT", "TABLESAMPLE"],
    ["SELECT * FROM (SELECT 1) AS s", "SELECT", "a derived table"],
    ["SELECT * FROM LATERAL (SELECT 1) AS s", "SELECT", "a LATERAL derived table"],
    ["SELECT * FROM t, u", "SELECT", "a comma-separated FROM list"],
    ["SELECT * FROM t NATURAL JOIN u", "SELECT", "NATURAL JOIN"],
    ["SELECT * FROM t JOIN u USING (a) AS j", "SELECT", "an alias of USING"],
    ["SELECT * FROM (t JOIN u USING (a)) AS j", "SELECT", "an alias of a parenthesized join"],
    ["CREATE VIEW v AS SELECT * FROM t, u", "CREATE VIEW public.v", "a comma-separated FROM list"],
    [
      "CREATE MATERIALIZED VIEW v AS SELECT 1 WHERE EXISTS (SELECT 1 FROM ONLY t)",
      "CREATE MATERIALIZED VIEW public.v",
      "ONLY in FROM",
    ],
    ["UPDATE t SET a = 1 FROM ONLY u", "UPDATE public.t", "ONLY in FROM"],
    ["DELETE FROM t USING (SELECT 1) AS s", "DELETE FROM public.t", "a derived table"],
    ["INSERT INTO t SELECT a FROM t, u", "INSERT INTO public.t", "a comma-separated FROM list"],
  ];
  for (const [source, subject, form] of cases) {
    assert.deepEqual(
      diagnose(`${tables}${source};`),
      [[NotModelledYet, `${subject}: ${form} is not modelled yet`]],
      source,
    );
  }
});

test("the FROM forms already modelled still apply", () => {
  assert.deepEqual(
    diagnose(`${tables}SELECT * FROM t * AS x CROSS JOIN (u JOIN t USING (a));`),
    [],
  );
});

test("the language service reads the tables of the new forms", () => {
  const source = `${tables}CREATE VIEW v AS SELECT 1 FROM ONLY t, (SELECT a FROM u) FOR UPDATE OF t;`;
  const { diagnostics, references } = languageService.analyze(source);
  const view = source.indexOf("CREATE VIEW");
  assert.deepEqual(
    references
      .filter((item) => item.start > view)
      .map(({ end, start }) => source.slice(start, end))
      .sort(),
    ["t", "t", "u"],
  );
  assert.deepEqual(
    diagnostics.map((item) => item.message),
    ["CREATE VIEW public.v: a comma-separated FROM list is not modelled yet"],
  );
});
