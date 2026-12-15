// Aggregate and window calls (ADR 0057 Decision 2, PGE-06-2): every form is accepted by PostgreSQL
// and by the parser, and where PostgreSQL refuses a call (SQLSTATE 42803, 42P20, 42809, 42704,
// 0A000) the replay refuses it with the engine's message. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";

import { dialect } from "../../src/index.ts";
import { orderedSetAggregates } from "../../src/model/builtin-catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const setup = "CREATE TABLE s (i integer, k integer, t text, b boolean, f double precision);";

/** Forms the engine runs. */
const accepted: readonly string[] = [
  "SELECT sum(ALL i), count(DISTINCT i), count(*) FILTER (WHERE i > 0) FROM s",
  "SELECT string_agg(t, ',' ORDER BY t), array_agg(i ORDER BY k DESC NULLS FIRST, i ASC) FROM s",
  "SELECT array_agg(i ORDER BY i USING >), array_agg(DISTINCT i ORDER BY i) FROM s",
  "SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY f), mode() WITHIN GROUP (ORDER BY i DESC) FROM s",
  "SELECT rank(1) WITHIN GROUP (ORDER BY i), percentile_disc(0.5) WITHIN GROUP (ORDER BY i) FILTER (WHERE i > 0) FROM s",
  "SELECT row_number() OVER (), sum(i) OVER (), sum(i) FILTER (WHERE b) OVER () FROM s",
  "SELECT rank() OVER w, sum(i) OVER (w ROWS UNBOUNDED PRECEDING) FROM s WINDOW w AS (ORDER BY i)",
  "SELECT sum(i) OVER (PARTITION BY t ORDER BY k) FROM s",
  "SELECT sum(sum(i)) OVER (ORDER BY sum(i)) FROM s",
  ...["ROWS", "RANGE", "GROUPS"].flatMap((mode) => [
    `SELECT sum(i) OVER (ORDER BY k ${mode} UNBOUNDED PRECEDING) FROM s`,
    `SELECT sum(i) OVER (ORDER BY k ${mode} BETWEEN 1 PRECEDING AND 2 FOLLOWING) FROM s`,
    `SELECT sum(i) OVER (ORDER BY k ${mode} BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING) FROM s`,
    ...["CURRENT ROW", "GROUP", "TIES", "NO OTHERS"].map(
      (exclusion) =>
        `SELECT sum(i) OVER (ORDER BY k ${mode} BETWEEN 1 PRECEDING AND CURRENT ROW EXCLUDE ${exclusion}) FROM s`,
    ),
  ]),
];

/** Calls the engine refuses: the statement and the message it gives. */
const refused: readonly (readonly [sql: string, code: string, message: string])[] = [
  ["SELECT i FROM s WHERE sum(i) > 0", "42803", "aggregate functions are not allowed in WHERE"],
  [
    "SELECT i FROM s WHERE row_number() OVER () > 0",
    "42P20",
    "window functions are not allowed in WHERE",
  ],
  ["SELECT i FROM s GROUP BY sum(i)", "42803", "aggregate functions are not allowed in GROUP BY"],
  [
    "SELECT i FROM s GROUP BY i HAVING row_number() OVER () > 0",
    "42P20",
    "window functions are not allowed in HAVING",
  ],
  [
    "SELECT s.i FROM s JOIN s AS u ON sum(s.i) > 0",
    "42803",
    "aggregate functions are not allowed in JOIN conditions",
  ],
  ["SELECT sum(sum(i)) FROM s", "42803", "aggregate function calls cannot be nested"],
  [
    "SELECT sum(row_number() OVER ()) FROM s",
    "42803",
    "aggregate function calls cannot contain window function calls",
  ],
  [
    "SELECT sum(row_number() OVER ()) OVER () FROM s",
    "42P20",
    "window function calls cannot be nested",
  ],
  [
    "SELECT row_number() OVER (ORDER BY row_number() OVER ()) FROM s",
    "42P20",
    "window functions are not allowed in window definitions",
  ],
  [
    "SELECT sum(i) FILTER (WHERE sum(i) > 0) FROM s",
    "42803",
    "aggregate functions are not allowed in FILTER",
  ],
  [
    "SELECT sum(i) OVER (PARTITION BY row_number() OVER ()) FROM s",
    "42P20",
    "window functions are not allowed in window definitions",
  ],
  [
    "SELECT sum(i) OVER (ROWS BETWEEN sum(i) PRECEDING AND CURRENT ROW) FROM s",
    "42803",
    "aggregate functions are not allowed in window ROWS",
  ],
  ["SELECT row_number() FROM s", "42809", "window function row_number requires an OVER clause"],
  ["SELECT rank() FROM s", "42809", "window function rank requires an OVER clause"],
  [
    "SELECT abs(i) FILTER (WHERE i > 0) FROM s",
    "42809",
    "FILTER specified, but abs is not an aggregate function",
  ],
  [
    "SELECT abs(i) OVER () FROM s",
    "42809",
    "OVER specified, but abs is not a window function nor an aggregate function",
  ],
  ["SELECT rank() OVER w FROM s", "42704", 'window "w" does not exist'],
  ["SELECT sum(i) OVER (w) FROM s", "42704", 'window "w" does not exist'],
  [
    "SELECT sum(i) OVER (RANGE BETWEEN 1 PRECEDING AND CURRENT ROW) FROM s",
    "42P20",
    "RANGE with offset PRECEDING/FOLLOWING requires exactly one ORDER BY column",
  ],
  [
    "SELECT sum(i) OVER (GROUPS CURRENT ROW) FROM s",
    "42P20",
    "GROUPS mode requires an ORDER BY clause",
  ],
  [
    "SELECT count(DISTINCT i) OVER () FROM s",
    "0A000",
    "DISTINCT is not implemented for window functions",
  ],
  [
    "SELECT array_agg(i ORDER BY i) OVER () FROM s",
    "0A000",
    "aggregate ORDER BY is not implemented for window functions",
  ],
  ["SELECT rank(1) FROM s", "42809", "WITHIN GROUP is required for ordered-set aggregate rank"],
  ["SELECT mode(i) FROM s", "42809", "WITHIN GROUP is required for ordered-set aggregate mode"],
  [
    "SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY f) OVER () FROM s",
    "0A000",
    "OVER is not supported for ordered-set aggregate percentile_cont",
  ],
  [
    "SELECT percentile_cont(0.5 ORDER BY f) WITHIN GROUP (ORDER BY f) FROM s",
    "42601",
    "cannot use multiple ORDER BY clauses with WITHIN GROUP",
  ],
  [
    "SELECT percentile_cont(DISTINCT 0.5) WITHIN GROUP (ORDER BY f) FROM s",
    "42601",
    "cannot use DISTINCT with WITHIN GROUP",
  ],
  ...(
    [
      ["UPDATE s SET i = row_number() OVER ()", "window functions", "UPDATE"],
      ["UPDATE s SET i = sum(i)", "aggregate functions", "UPDATE"],
      ["UPDATE s SET i = 1 WHERE sum(i) > 0", "aggregate functions", "WHERE"],
      ["DELETE FROM s WHERE rank() OVER () > 0", "window functions", "WHERE"],
      ["INSERT INTO s (i) VALUES (sum(1) OVER ())", "window functions", "VALUES"],
      ["INSERT INTO s (i) VALUES (sum(1))", "aggregate functions", "VALUES"],
      ["INSERT INTO s (i) VALUES (1), (sum(1))", "aggregate functions", "VALUES"],
      [
        "INSERT INTO s (i) VALUES (1) RETURNING row_number() OVER ()",
        "window functions",
        "RETURNING",
      ],
      ["DELETE FROM s RETURNING sum(i)", "aggregate functions", "RETURNING"],
      ["UPDATE s SET i = 1 RETURNING rank() OVER ()", "window functions", "RETURNING"],
      [
        "CREATE TABLE ex_c (n integer CHECK (rank() OVER () > 0))",
        "window functions",
        "check constraints",
      ],
      [
        "CREATE TABLE ex_c (n integer, CHECK (sum(n) > 0))",
        "aggregate functions",
        "check constraints",
      ],
      [
        "CREATE TABLE ex_d (n integer DEFAULT row_number() OVER ())",
        "window functions",
        "DEFAULT expressions",
      ],
      [
        "ALTER TABLE s ALTER COLUMN i SET DEFAULT sum(1)",
        "aggregate functions",
        "DEFAULT expressions",
      ],
      ["CREATE INDEX ex_i ON s ((sum(i)))", "aggregate functions", "index expressions"],
      ["CREATE INDEX ex_i ON s (i) WHERE sum(i) > 0", "aggregate functions", "index predicates"],
      ["SELECT i FROM s LIMIT sum(1)", "aggregate functions", "LIMIT"],
      ["SELECT i FROM s OFFSET row_number() OVER ()", "window functions", "OFFSET"],
    ] as const
  ).map(
    ([sql, kind, place]) =>
      [
        sql,
        kind === "window functions" ? "42P20" : "42803",
        `${kind} are not allowed in ${place}`,
      ] as const,
  ),
  [
    "CREATE FUNCTION ex_f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$; CREATE TRIGGER ex_g AFTER UPDATE ON s FOR EACH ROW WHEN (sum(NEW.i) > 0) EXECUTE FUNCTION ex_f()",
    "42803",
    "aggregate functions are not allowed in trigger WHEN conditions",
  ],
  ["SELECT i FROM s LIMIT GROUPING(i)", "42803", "grouping operations are not allowed in LIMIT"],
];

/** The diagnostics, or the parse failure, of the replay of `sql`. */
export const refusals = (sql: string): string => {
  const parsed = Effect.runSync(Effect.result(dialect.parse(sql)));
  if (Result.isFailure(parsed)) {
    return String(parsed.failure);
  }
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(parsed.success)));
  return Result.isSuccess(result)
    ? ""
    : (result.failure as { diagnostics: readonly { code: string; message: string }[] }).diagnostics
        .map(({ code, message }) => `${code}: ${message}`)
        .join("\n");
};

export const aggregateWindowCallTests = (native: Native, server: NativeServer): void => {
  native("aggregate and window forms run on PostgreSQL and replay", () =>
    server.withDatabase(async (client) => {
      await client.query(setup);
      const wrong: string[] = [];
      for (const sql of accepted) {
        const error = await client.query(sql).then(
          () => "",
          (found: { message: string }) => found.message,
        );
        const ours = refusals(`${setup} ${sql};`);
        if (error !== "" || ours !== "") {
          wrong.push(`${sql} | engine: ${error} | replay: ${ours}`);
        }
      }
      assert.deepEqual(wrong, []);
    }),
  );

  native("aggregate and window calls are refused as PostgreSQL refuses them", () =>
    server.withDatabase(async (client) => {
      await client.query(setup);
      const wrong: string[] = [];
      for (const [sql, code, message] of refused) {
        const error = await client.query(sql).then(
          () => ({ code: "", message: "accepted" }),
          (found: { code: string; message: string }) => found,
        );
        if (error.code !== code || error.message !== message) {
          wrong.push(`${sql} | engine ${error.code}: ${error.message}`);
          continue;
        }
        const found = refusals(`${setup} ${sql};`);
        const same =
          found.includes(`IncompatibleChange: ${message}`) || found.includes(`(${message})`);
        if (!same) {
          wrong.push(`${sql} | replay: ${found}`);
        }
      }
      assert.deepEqual(wrong, []);
    }),
  );

  native("a WITHIN GROUP the function cannot take is an unresolved call, as PostgreSQL says", () =>
    server.withDatabase(async (client) => {
      await client.query(setup);
      for (const call of ["sum(i) WITHIN GROUP (ORDER BY i)", "abs(i) WITHIN GROUP (ORDER BY i)"]) {
        const error = await client.query(`CREATE VIEW ex_v AS SELECT ${call} FROM s`).then(
          () => assert.fail(call),
          (found: { code: string; message: string }) => found,
        );
        assert.equal(error.code, "42883");
        const found = refusals(`${setup} CREATE VIEW ex_v AS SELECT ${call} FROM s;`);
        assert.ok(found.includes(error.message), `${call}: ${found}`);
      }
    }),
  );

  native("the ordered-set aggregates are the ones pg_aggregate lists", () =>
    server.withDatabase(async (client) => {
      const { rows } = await client.query<{ proname: string }>(
        `SELECT DISTINCT p.proname FROM pg_aggregate a JOIN pg_proc p ON p.oid = a.aggfnoid
         WHERE a.aggkind IN ('o', 'h') AND p.pronamespace = 'pg_catalog'::regnamespace
         ORDER BY 1`,
      );
      assert.deepEqual(
        rows.map((row) => row.proname),
        [...orderedSetAggregates].sort(),
      );
    }),
  );
};
