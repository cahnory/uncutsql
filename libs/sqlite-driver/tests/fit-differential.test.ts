// The fit differential tests of ADR 0048 Decision 9 on the bundled `node:sqlite`.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import { checkDataFlows } from "@uncutsql/core";
import { dialect } from "@uncutsql/sqlite";
import { fitDifferential } from "@uncutsql/sqlite/conformance";

import { nodeSqliteProfile } from "../src/index.ts";

fitDifferential({
  connector: (target, access) => Effect.runSync(nodeSqliteProfile.connector(target, access)),
  name: "node:sqlite",
});

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));

/** Whether the checks refuse `migration` over `before` (ADR 0077 Decision 9.3). */
const reported = (before: string, migration: string) => {
  const flows = Effect.runSync(dialect.toDataFlow!(parse(`${before}\n${migration}`)));
  const model = (sql: string) => Effect.runSync(dialect.toDatabaseSchema(parse(sql)));
  return (
    checkDataFlows({
      after: model(`${before}\n${migration}`),
      answers: [],
      fitGuard: dialect.fitGuard!,
      flows: flows.slice(parse(before).length),
      schema: model(before),
      typeChange: dialect.typeChange,
    }).refusals.length > 0
  );
};

const values = [
  "NULL",
  "'abc'",
  "'5'",
  "'0.5'",
  "x'00'",
  "TRUE",
  "0",
  "-0.0",
  "0.1",
  "0.5",
  "1.7",
  "3.0",
  "3.5",
  "16777216",
  "16777217",
  "-16777217",
  "33554432",
  "33554433",
  "2147483647",
  "2147483648",
  "-2147483649",
  "3000000000",
  "9007199254740993",
  "9223372036854775807",
  "1e30",
  "1e39",
  "9e999",
  "CAST(0.1 AS REAL)",
  "CAST('abc' AS INTEGER)",
];

for (const module of ["rtree", "rtree_i32"]) {
  test(`node:sqlite fit differential: every value ${module} changes is reported`, () => {
    const table = `CREATE VIRTUAL TABLE r USING ${module}(id, x0, x1);`;
    const accepted: string[] = [];
    for (const value of values) {
      for (const column of ["id", "coordinate"]) {
        // A NULL `id` of an insert takes the next one, as in a rowid table.
        const insert =
          column === "id"
            ? { before: "", into: `(${value}, 0, 1)`, skip: value === "NULL" }
            : { before: "", into: `(1, ${value}, ${value})`, skip: false };
        const update = column === "id" ? `SET id = ${value}` : `SET x0 = ${value}, x1 = ${value}`;
        const cases = [
          ...(insert.skip ? [] : [["", `INSERT INTO r VALUES ${insert.into};`]]),
          ["INSERT INTO r VALUES (1, 0, 1);", `UPDATE r ${update};`],
          // The same value read from a column.
          [
            `CREATE TABLE s (v); INSERT INTO s VALUES (${value}); INSERT INTO r VALUES (1, 0, 1);`,
            column === "id"
              ? "UPDATE r SET id = s.v FROM s;"
              : "UPDATE r SET x0 = s.v, x1 = s.v FROM s;",
          ],
        ] as const;
        for (const [seed, statement] of cases) {
          const database = new DatabaseSync(":memory:");
          database.exec(`${table} ${seed!}`);
          try {
            database.exec(statement!);
          } catch {
            // A refused write changes nothing.
            continue;
          }
          const stored = column === "id" ? "id" : "x0";
          // An INTEGER and a REAL of the same number are the same value.
          const { same } = database
            .prepare(
              `SELECT typeof(v) IN ('integer', 'real') AND v = stored AS same FROM (SELECT (${value}) AS v), (SELECT ${stored} AS stored FROM r)`,
            )
            .get()!;
          database.close();
          const found = reported(`${table} ${seed!}`, statement!);
          assert.ok(same === 1 || found, `${module}: ${seed} ${statement} is changed unreported`);
          if (!found) {
            accepted.push(`${column} ${value}`);
          }
        }
      }
    }
    // The check does not refuse everything.
    assert.ok(accepted.includes("id 3.0"));
    assert.ok(accepted.includes("coordinate 16777216"));
    assert.equal(accepted.includes("coordinate 0.5"), module === "rtree");
    assert.equal(accepted.includes("coordinate 2147483647"), module === "rtree_i32");
  });
}
