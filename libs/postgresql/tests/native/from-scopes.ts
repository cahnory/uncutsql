// FROM-clause reference refusals (ADR 0054 Decision 3.2 and its refusal table): the replay refuses
// what PostgreSQL refuses, with PostgreSQL's reason after the statement. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const tables = `CREATE SCHEMA s;
CREATE TABLE t (a integer, b integer, c integer);
CREATE TABLE u (a integer, d integer);
CREATE TABLE v (a integer, a2 integer);
CREATE TABLE s.t (a integer);
CREATE TABLE z (k integer);`;

/** A refused statement, the prefix of the replay's message, and PostgreSQL's part after `. `. */
type Case = readonly [sql: string, prefix: string, more?: "detail" | "hint"];

const refusals: Readonly<
  Record<string, { readonly cases: readonly Case[]; readonly code: string }>
> = {
  "a duplicate FROM name": {
    cases: [
      ["SELECT 1 FROM t, t", "SELECT"],
      ["SELECT 1 FROM t AS x, u AS x", "SELECT"],
      ["SELECT 1 FROM t JOIN u USING (a) AS u", "SELECT"],
      ["CREATE VIEW w AS SELECT 1 FROM t, public.t", "View public.w"],
      ["UPDATE z SET k = 1 FROM z", "UPDATE public.z"],
      ["DELETE FROM z USING u, u", "DELETE FROM public.z"],
      ["SELECT 1 FROM generate_series(1, 2), generate_series(1, 2)", "SELECT"],
    ],
    code: "DuplicateRelation",
  },
  "a LATERAL reference across a RIGHT or FULL join": {
    cases: [
      ["SELECT 1 FROM t RIGHT JOIN LATERAL (SELECT t.a) AS d ON true", "SELECT", "detail"],
      [
        "CREATE VIEW w AS SELECT 1 FROM t FULL JOIN LATERAL (SELECT b) AS d ON true",
        "View public.w",
        "detail",
      ],
      [
        "DELETE FROM z USING t RIGHT JOIN LATERAL (SELECT t.a) AS d ON true",
        "DELETE FROM public.z",
        "detail",
      ],
      ["UPDATE z SET k = 1 FROM LATERAL (SELECT z.k) AS d", "UPDATE public.z", "hint"],
    ],
    code: "IncompatibleChange",
  },
  "an ambiguous reference": {
    cases: [
      ["SELECT a FROM t, u", "SELECT"],
      ["SELECT a FROM t JOIN u USING (a) CROSS JOIN v", "SELECT"],
      ["SELECT x.b FROM t AS x (b)", "SELECT"],
      ["SELECT t.a FROM t, s.t", "SELECT"],
      ["SELECT * FROM t, u ORDER BY a", "SELECT"],
      ["SELECT 1 AS a FROM t, u GROUP BY a", "SELECT"],
      ["CREATE VIEW w AS SELECT 1 FROM t NATURAL JOIN (u CROSS JOIN v)", "View public.w"],
      ["UPDATE t SET b = 1 FROM u WHERE a = 1", "UPDATE public.t"],
      ["DELETE FROM z USING (t CROSS JOIN u) JOIN v USING (a)", "DELETE FROM public.z"],
    ],
    code: "IncompatibleChange",
  },
  "a reference PostgreSQL cannot resolve": {
    cases: [
      ["SELECT 1 FROM t, (SELECT t.a) AS d", "SELECT"],
      ["SELECT t.a FROM (t CROSS JOIN u) AS j", "SELECT"],
      ["SELECT 1 FROM t JOIN u USING (zz)", "SELECT"],
      ["SELECT 1 FROM t JOIN u USING (a, a)", "SELECT"],
      ["SELECT 1 FROM t TABLESAMPLE foo (1)", "SELECT"],
      ["SELECT 1 FROM json_to_record('{}') AS (x integer, x text)", "SELECT"],
      ["WITH c AS (SELECT 1) SELECT 1 FROM c TABLESAMPLE system (1)", "SELECT"],
    ],
    code: "",
  },
  "too many column aliases": {
    cases: [
      ["SELECT 1 FROM t AS x (p, q, r, y)", "SELECT"],
      ["SELECT 1 FROM generate_series(1, 2) AS g (p, q)", "SELECT"],
      ["WITH c AS (SELECT 1) SELECT 1 FROM c AS x (p, q)", "SELECT"],
      ["SELECT 1 FROM (SELECT 1) AS x (p, q)", "SELECT"],
      ["CREATE VIEW w AS SELECT 1 FROM (VALUES (1)) AS x (p, q)", "View public.w"],
      ["UPDATE z SET k = 1 FROM (t CROSS JOIN u) AS j (p, q, r, x, y, w)", "UPDATE public.z"],
    ],
    code: "IncompatibleChange",
  },
};

/** The code of the replay for what PostgreSQL refuses with `sqlstate`, outside the four refusals. */
const codes: Readonly<Record<string, string>> = {
  "0A000": "WrongObjectKind",
  "42701": "DuplicateColumn",
  "42703": "UndeclaredColumn",
  "42704": "UndeclaredFunction",
  "42P01": "UndeclaredTable",
};

const replay = (sql: string) =>
  Effect.flatMap(dialect.parse(`${tables}\n${sql};`), (ast) => dialect.toDatabaseSchema(ast));

const functions = `CREATE FUNCTION pairs(n integer) RETURNS TABLE (x integer, y text)
  LANGUAGE sql AS 'SELECT 1, ''a''';
CREATE FUNCTION outs(n integer, OUT p integer, OUT integer) LANGUAGE sql AS 'SELECT 1, 2';
CREATE FUNCTION one(OUT q integer) LANGUAGE sql AS 'SELECT 1';`;

/** Queries whose columns both PostgreSQL and the replay find. */
const functionColumns: readonly string[] = [
  "SELECT p, column2 FROM outs(1)",
  "SELECT q FROM one() AS o",
  "SELECT x, p.y, p FROM pairs(1) AS p",
  "SELECT g, g.g FROM generate_series(1, 2) AS g",
  "SELECT unnest FROM unnest(ARRAY[1])",
  "SELECT key, value FROM json_each('{}') AS j",
  "SELECT value FROM jsonb_array_elements_text('[]')",
  "SELECT json_object_keys FROM json_object_keys('{}')",
  "SELECT regexp_matches, string_to_table FROM regexp_matches('a', 'a'), string_to_table('a', ',')",
  "SELECT n, o FROM generate_series(1, 2) WITH ORDINALITY AS g (n, o)",
  "SELECT generate_series, x, z, ordinality FROM ROWS FROM (generate_series(1, 2), pairs(1), json_to_record('{}') AS (z integer)) WITH ORDINALITY",
  "SELECT r FROM t, LATERAL ROWS FROM (generate_series(1, t.a)) AS r",
  "SELECT g FROM t, generate_series(1, t.a) AS g",
  "SELECT x FROM ROWS FROM (json_to_record('{}')) AS r (x integer)",
  "SELECT 1 FROM generate_series(1, 2) FOR UPDATE",
];

/** Table function syntax PostgreSQL refuses while it analyzes, and the parser with its words. */
const functionSyntax: readonly string[] = [
  "SELECT 1 FROM json_to_record('{}') WITH ORDINALITY AS (x integer)",
  "SELECT 1 FROM ROWS FROM (generate_series(1, 2), generate_series(1, 2)) AS r (x integer)",
  "SELECT 1 FROM ROWS FROM (json_to_record('{}') AS (x integer)) AS r (y integer)",
  "SELECT 1 FROM unnest(ARRAY[1], ARRAY[2]) AS r (x integer)",
  "SELECT 1 FROM generate_series(1, 2) FOR UPDATE OF generate_series",
];

export const fromScopeTests = (native: Native, server: NativeServer): void => {
  native("table function columns and refusals match PostgreSQL", () =>
    server.withDatabase(async (client) => {
      await client.query(`${tables}\n${functions}`);
      for (const sql of functionColumns) {
        await client.query(sql);
        await Effect.runPromise(replay(`${functions}\n${sql}`));
      }
      for (const sql of functionSyntax) {
        const { message } = (await client.query(sql).then(
          () => assert.fail(`${sql} was accepted`),
          (error: unknown) => error,
        )) as Error;
        const error = await Effect.runPromise(Effect.flip(dialect.parse(sql)));
        assert.ok(error.message.includes(message), `${sql}: ${error.message} / ${message}`);
      }
    }),
  );
  for (const [name, { cases, code }] of Object.entries(refusals)) {
    native(`${name} is refused by PostgreSQL and the replay alike`, () =>
      server.withDatabase(async (client) => {
        await client.query(tables);
        for (const [sql, prefix, more] of cases) {
          const refusal = (await client.query(sql).then(
            () => assert.fail(`${sql} was accepted`),
            (error: unknown) => error,
          )) as { code: string; detail?: string; hint?: string; message: string };
          const reason =
            more === undefined ? refusal.message : `${refusal.message}. ${refusal[more]!}`;
          const error = (await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError;
          assert.deepEqual(
            error.diagnostics.map((item) => [item.code, item.message]),
            [[code || codes[refusal.code]!, `${prefix}: ${reason}`]],
            sql,
          );
        }
      }),
    );
  }
};
