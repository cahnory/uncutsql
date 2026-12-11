// UPDATE, DELETE, INSERT … VALUES / DEFAULT VALUES / ON CONFLICT, TRUNCATE and the DO refusal
// (ADR 0046 Decision 1).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";

import type { Statement } from "../src/index.ts";

const parse = (source: string) => Effect.runSync(Effect.result(dialect.parse(source)));

const statements = (source: string): readonly Statement[] => {
  const result = parse(source);
  assert.ok(
    Result.isSuccess(result),
    `${source}: ${String(Result.isFailure(result) && result.failure)}`,
  );
  return result.success as readonly Statement[];
};

const refusal = (source: string): string => {
  const result = parse(source);
  assert.ok(Result.isFailure(result), `${source} is accepted`);
  return String(result.failure);
};

const roundTrips: readonly (readonly [string, string, string?])[] = [
  ["Update", "UPDATE t SET a = 1"],
  ["Update", "UPDATE ONLY s.t AS x SET a = DEFAULT, b = x.b + 1 FROM u WHERE x.a = u.a"],
  ["Update", "UPDATE t x SET a = 1", "UPDATE t AS x SET a = 1"],
  ["Update", "UPDATE t SET a = 1 FROM u JOIN v ON u.a = v.a WHERE EXISTS (SELECT 1 FROM w)"],
  ["Delete", "DELETE FROM t"],
  ["Delete", "DELETE FROM ONLY s.t AS x USING u WHERE x.a = u.a"],
  [
    "Delete",
    "DELETE FROM t x WHERE x.a IN (SELECT a FROM u)",
    "DELETE FROM t AS x WHERE x.a IN (SELECT a FROM u)",
  ],
  ["Insert", "INSERT INTO t VALUES (1)"],
  ["Insert", "INSERT INTO s.t (a, b) VALUES (1, DEFAULT), ('x', 2 + 3)"],
  ["Insert", "INSERT INTO t DEFAULT VALUES"],
  ["Insert", "INSERT INTO t OVERRIDING SYSTEM VALUE VALUES (1)"],
  ["Insert", "INSERT INTO s.t (a, b) OVERRIDING USER VALUE SELECT 1, 2 ON CONFLICT DO NOTHING"],
  ["Insert", "INSERT INTO t (a) SELECT 1 ON CONFLICT DO NOTHING"],
  ["Insert", "INSERT INTO t VALUES (1) ON CONFLICT (a) WHERE a > 0 DO NOTHING"],
  [
    "Insert",
    "INSERT INTO t VALUES (1) ON CONFLICT (a, b) DO UPDATE SET a = 2, b = DEFAULT WHERE t.a < 3",
  ],
  ["Update", "UPDATE t * SET a = 1 WHERE CURRENT OF c", "UPDATE t SET a = 1 WHERE CURRENT OF c"],
  ["Delete", "delete from t * where current of c", "DELETE FROM t WHERE CURRENT OF c"],
  ["Truncate", "TRUNCATE TABLE a"],
  ["Truncate", "TRUNCATE TABLE a, s.b"],
  ["Truncate", "TRUNCATE a, s.b", "TRUNCATE TABLE a, s.b"],
  ["Truncate", "TRUNCATE TABLE ONLY a, ONLY s.b, c RESTART IDENTITY CASCADE"],
  ["Truncate", "TRUNCATE ONLY (a), b *", "TRUNCATE TABLE ONLY a, b"],
  ["Truncate", "TRUNCATE a CONTINUE IDENTITY RESTRICT", "TRUNCATE TABLE a"],
  ["Truncate", "TRUNCATE a RESTART IDENTITY RESTRICT", "TRUNCATE TABLE a RESTART IDENTITY"],
  ["Truncate", "TRUNCATE a CONTINUE IDENTITY CASCADE", "TRUNCATE TABLE a CASCADE"],
];

test("each data statement form parses, round-trips and keeps its tag", () => {
  for (const [tag, source, formatted = source] of roundTrips) {
    const ast = statements(source);
    assert.equal(ast[0]?._tag, tag, source);
    const text = Effect.runSync(dialect.format(ast)).trim().replace(/;$/, "");
    assert.equal(text, formatted, source);
    assert.deepEqual(statements(text), ast, source);
    assert.deepEqual(JSON.parse(JSON.stringify(ast)), ast, source);
  }
});

test("a MERGE form PostgreSQL does not read is a parse error at its position", () => {
  const on = "MERGE INTO t USING u ON t.a = u.a";
  // The word PostgreSQL 18 reports its syntax error at.
  const refused: readonly (readonly [string, string])[] = [
    [`${on} WHEN MATCHED THEN INSERT VALUES (1)`, "INSERT"],
    [`${on} WHEN NOT MATCHED BY SOURCE THEN INSERT VALUES (1)`, "INSERT"],
    [`${on} WHEN NOT MATCHED THEN UPDATE SET a = 1`, "UPDATE"],
    [`${on} WHEN NOT MATCHED BY TARGET THEN DELETE`, "DELETE"],
    [`${on} WHEN NOT MATCHED THEN INSERT OVERRIDING SYSTEM VALUE DEFAULT VALUES`, "DEFAULT"],
    [`${on} WHEN NOT MATCHED THEN INSERT (a) DEFAULT VALUES`, "DEFAULT"],
    [`${on} WHEN NOT MATCHED THEN INSERT VALUES (1), (2)`, ", (2)"],
    ["MERGE INTO t USING u, v ON TRUE WHEN MATCHED THEN DELETE", ", v"],
  ];
  for (const [source, at] of refused) {
    const column = source.lastIndexOf(at) + 1;
    assert.match(refusal(source), new RegExp(`at 1:${column}\\b`), source);
  }
  assert.match(refusal(on), /WHEN/);
  assert.match(
    refusal("SELECT merge_action()"),
    /can only be used in the RETURNING list of a MERGE/,
  );
  assert.match(
    refusal(`${on} WHEN MATCHED AND merge_action() = 'x' THEN DELETE`),
    /can only be used in the RETURNING list of a MERGE/,
  );
});

test("replay refuses every MERGE as not modelled yet, at the statement", () => {
  const source = `CREATE TABLE t (a integer);
MERGE INTO t USING t AS s ON t.a = s.a WHEN MATCHED THEN DELETE;
MERGE INTO app.x USING missing ON TRUE WHEN NOT MATCHED THEN DO NOTHING;`;
  const failure = Effect.runSync(
    Effect.flip(Effect.flatMap(dialect.parse(source), dialect.toDatabaseSchema)),
  ) as SchemaDiffError;
  assert.deepEqual(
    failure.diagnostics.map(({ code, message, statement }) => [code, statement, message]),
    [
      ["NotModelledYet", 1, "MERGE INTO public.t: MERGE is not supported yet"],
      ["NotModelledYet", 2, "MERGE INTO app.x: MERGE is not supported yet"],
    ],
  );
});

test("an incomplete OVERRIDING clause is a parse error at the statement", () => {
  for (const source of [
    "INSERT INTO t OVERRIDING VALUE VALUES (1)",
    "INSERT INTO t OVERRIDING SYSTEM VALUES (1)",
    "INSERT INTO t (a) OVERRIDING SYSTEM SELECT 1",
    "INSERT INTO t OVERRIDING USER VALUES (1)",
  ]) {
    assert.match(refusal(source), /SYSTEM VALUE or USER VALUE/, source);
  }
  // PostgreSQL has no such form.
  assert.match(
    refusal("INSERT INTO t OVERRIDING SYSTEM VALUE DEFAULT VALUES"),
    /VALUES or a query/,
  );
});

test("a DO block is refused, saying to write the statements directly", () => {
  for (const source of [
    "DO $$ BEGIN DELETE FROM t; END $$",
    "DO LANGUAGE plpgsql $$ BEGIN END $$",
  ]) {
    const message = refusal(source);
    assert.ok(message.includes("DO blocks are not supported yet"), message);
    assert.ok(message.includes("write the statements directly"), message);
    assert.ok(message.includes("PL/pgSQL"), message);
  }
});

test("data statements have no structural effect on replay", () => {
  const table = "CREATE TABLE public.t (a integer UNIQUE, b integer);";
  const base = Effect.runSync(Effect.flatMap(dialect.parse(table), dialect.toDatabaseSchema));
  const script = `${table}
UPDATE t SET a = 1 WHERE b = 2;
DELETE FROM t WHERE a = 1;
INSERT INTO t (a) VALUES (1);
INSERT INTO t DEFAULT VALUES;
INSERT INTO t (a, b) VALUES (1, 2) ON CONFLICT (a) DO UPDATE SET b = 3;
TRUNCATE TABLE t;`;
  const replayed = Effect.runSync(Effect.flatMap(dialect.parse(script), dialect.toDatabaseSchema));
  assert.deepEqual(replayed, base);
});
