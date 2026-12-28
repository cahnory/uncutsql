// Cursors (ADR 0075 Decision 7, PGS-04-4): what replay refuses of `DECLARE`, `FETCH`, `MOVE` and
// `CLOSE` is what PostgreSQL refuses, with its message, and the cursors it holds open are those of
// `pg_cursors`. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";
import type pg from "pg";

import { dialect } from "../../src/index.ts";
import { cursorsOf } from "../../src/model/cursors.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { firstError, refusalDisagreements, replayedScript } from "./session-settings.ts";

/** The diagnostic code of each SQLSTATE these scripts get. */
const codes: Readonly<Record<string, string>> = {
  "0A000": "IncompatibleChange",
  "24000": "IncompatibleChange",
  "25006": "ReadOnlyTransaction",
  "25P01": "UnmatchedTransaction",
  "34000": "UndeclaredCursor",
  "42P03": "DuplicateCursor",
  "42P11": "IncompatibleChange",
};

const table = "CREATE TABLE t (a integer PRIMARY KEY, b text)";
const filled = [table, "INSERT INTO t VALUES (1, 'x'), (2, 'y'), (3, 'z')"];
const c = "DECLARE c CURSOR FOR SELECT a FROM t";
const held = "DECLARE c CURSOR WITH HOLD FOR SELECT a FROM t";
const locking = "SELECT a FROM t FOR UPDATE";

/** Which locking clauses count: those of the cursor's query itself. */
const lockingQueries = [
  locking,
  "SELECT a FROM t FOR SHARE",
  "TABLE t FOR NO KEY UPDATE",
  "SELECT * FROM (SELECT a FROM t FOR UPDATE) s",
  "SELECT * FROM (SELECT a FROM t) s FOR UPDATE",
  "SELECT * FROM (SELECT 1) s FOR UPDATE",
  "SELECT 1 FOR UPDATE",
  "WITH w AS (SELECT a FROM t) SELECT * FROM w FOR UPDATE",
  "WITH w AS (SELECT a FROM t FOR UPDATE) SELECT * FROM w",
  "SELECT (SELECT a FROM t FOR UPDATE LIMIT 1) FROM t",
];

const refusals: readonly (readonly string[])[] = [
  ...["WITH HOLD", "SCROLL", "INSENSITIVE"].flatMap((option) =>
    lockingQueries.map((query) => [
      ...filled,
      "BEGIN",
      option === "WITH HOLD"
        ? `DECLARE c CURSOR WITH HOLD FOR ${query}`
        : `DECLARE c ${option} CURSOR FOR ${query}`,
    ]),
  ),
  [table, c],
  [table, `DECLARE c SCROLL CURSOR FOR ${locking}`],
  [table, "BEGIN", c, c],
  [table, held, held],
  [table, "FETCH c"],
  [table, "MOVE c"],
  [table, "CLOSE c"],
  [table, "CLOSE ALL"],
  [table, "BEGIN READ ONLY", `${c} FOR UPDATE`],
  [table, "BEGIN READ ONLY", c, "FETCH c", "MOVE c", "CLOSE c"],
  [table, "BEGIN", held, "PREPARE TRANSACTION 'g'"],
  [table, "BEGIN", "CREATE TEMPORARY TABLE u (a integer)", held, "PREPARE TRANSACTION 'g'"],
];

const trees = [
  ...filled,
  "CREATE TABLE u (a integer)",
  "CREATE VIEW v AS SELECT * FROM t",
  "CREATE TABLE p (a integer, b text) PARTITION BY RANGE (a)",
  "CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (2)",
  "CREATE TABLE p2 PARTITION OF p FOR VALUES FROM (2) TO (9)",
  "INSERT INTO p VALUES (1, 'x'), (2, 'y')",
  "CREATE TABLE h (a integer, b text)",
  "CREATE TABLE h1 () INHERITS (h)",
  "INSERT INTO h VALUES (1, 'x')",
  "INSERT INTO h1 VALUES (2, 'y')",
];
const update = (target: string) => `UPDATE ${target} SET b = 'n' WHERE CURRENT OF c`;
const remove = (target: string) => `DELETE FROM ${target} WHERE CURRENT OF c`;
const declared = (query: string, fetch = true) => [
  ...trees,
  "BEGIN",
  `DECLARE c CURSOR FOR ${query}`,
  ...(fetch ? ["FETCH c"] : []),
];

/** Queries PostgreSQL refuses to update `t` through whatever its plan, and ones it accepts. */
const shapes = [
  "SELECT * FROM t",
  "TABLE t",
  "SELECT * FROM t LIMIT 1",
  "SELECT * FROM u",
  "SELECT 1",
  "VALUES (1)",
  "SELECT a FROM t GROUP BY a",
  "SELECT 1 FROM t HAVING true",
  "SELECT DISTINCT * FROM t",
  "SELECT DISTINCT ON (a) * FROM t",
  "SELECT count(*) FROM t",
  "SELECT count(*) OVER () FROM t",
  "SELECT generate_series(1, 2) FROM t",
  "SELECT * FROM t UNION SELECT * FROM t",
  "SELECT a FROM t INTERSECT SELECT a FROM u",
  "SELECT a FROM t EXCEPT SELECT a FROM u",
  "SELECT * FROM t UNION ALL SELECT a, a::text FROM u",
  "SELECT * FROM (SELECT * FROM t) s",
  "SELECT * FROM (SELECT DISTINCT * FROM t) s",
  "SELECT * FROM v",
  "WITH w AS (SELECT * FROM t) SELECT * FROM w",
  "WITH w AS MATERIALIZED (SELECT * FROM t) SELECT * FROM w",
  "WITH w AS NOT MATERIALIZED (SELECT * FROM t) SELECT * FROM w",
  "WITH w AS (SELECT * FROM t) SELECT * FROM w, w x",
  "SELECT (SELECT count(*) FROM t) FROM u",
  "SELECT * FROM t WHERE EXISTS (SELECT 1)",
];
/** With a locking clause the plan does not matter. */
const locked = [
  "SELECT * FROM t FOR UPDATE",
  "SELECT * FROM t FOR KEY SHARE",
  "SELECT * FROM u FOR UPDATE",
  "SELECT * FROM t FOR UPDATE OF t",
  "SELECT * FROM t, u FOR UPDATE OF u",
  "SELECT * FROM t a, t b FOR UPDATE",
  "SELECT * FROM t a, t b FOR UPDATE OF a",
  "SELECT * FROM v FOR UPDATE",
  "SELECT * FROM (SELECT * FROM t) s FOR UPDATE",
  "SELECT * FROM (SELECT * FROM t FOR UPDATE) s",
  "WITH w AS (SELECT * FROM t FOR UPDATE) SELECT * FROM w",
  "SELECT (SELECT a FROM t FOR UPDATE LIMIT 1) FROM t",
  "SELECT (SELECT a FROM u FOR UPDATE LIMIT 1) FROM t",
  "WITH w AS (SELECT * FROM t) SELECT * FROM w FOR UPDATE",
];
/** Every tree against every target, with and without a locking clause. */
const treeScripts = (
  [
    [
      ["p", "p1", "p2"],
      ["p", "p1", "p2", "ONLY p"],
    ],
    [
      ["h", "ONLY h", "h1"],
      ["h", "h1", "ONLY h"],
    ],
  ] as const
).flatMap(([sources, targets]) =>
  sources.flatMap((source) =>
    targets.flatMap((target) =>
      ["", " FOR UPDATE"].map((locking) => [
        ...declared(`SELECT * FROM ${source}${locking}`),
        update(target),
      ]),
    ),
  ),
);

const writeRefusals: readonly (readonly string[])[] = [
  ...[...shapes, ...locked].map((query) => [...declared(query), update("t")]),
  ...treeScripts,
  // Missing, not positioned and held.
  [...trees, update("t")],
  [...trees, remove("t")],
  [...declared("SELECT * FROM t", false), update("t")],
  [...declared("SELECT * FROM u", false), update("t")],
  [...declared("SELECT * FROM t"), "FETCH ALL FROM c", remove("t")],
  [
    ...trees,
    "BEGIN",
    "DECLARE c CURSOR WITH HOLD FOR SELECT * FROM t",
    "FETCH c",
    "COMMIT",
    update("t"),
  ],
  // A view, also where the statement does not run.
  [...declared("SELECT * FROM v"), update("v")],
  [...trees, remove("v")],
  [...trees, `PREPARE s AS ${update("v")}`],
  [...trees, `CREATE FUNCTION f() RETURNS void LANGUAGE sql BEGIN ATOMIC ${remove("v")}; END`],
  [...trees, `CREATE RULE r AS ON DELETE TO u DO ALSO ${remove("v")}`],
  // The cursor is looked up where the statement runs.
  [...trees, `PREPARE s AS ${update("t")}`],
  [...trees, `PREPARE s AS ${update("t")}`, "EXECUTE s"],
  [...trees, `WITH d AS (${remove("t")}) SELECT 1`],
  [...trees, `CREATE FUNCTION f() RETURNS void LANGUAGE sql BEGIN ATOMIC ${remove("t")}; END`],
  [...trees, `CREATE RULE r AS ON DELETE TO u DO ALSO ${remove("t")}`],
  // Where nothing is scanned or nothing runs, no cursor is looked up.
  [...trees, "CREATE TABLE e (a integer, b text) PARTITION BY RANGE (a)", update("e")],
  [...trees, "CREATE RULE r AS ON UPDATE TO t DO INSTEAD NOTHING", update("t")],
  [...trees, "CREATE RULE r AS ON UPDATE TO t DO ALSO NOTHING", update("t")],
];

/** Writes PostgreSQL refuses or accepts by its plan, which replay accepts. */
const planDecides = ["SELECT * FROM t ORDER BY b", "SELECT * FROM t, u", "SELECT * FROM t a, t b"];

/** Differential runs: the cursor's query, and the written table. */
const differentials = [
  ["SELECT * FROM t WHERE a > 1", "t"],
  ["SELECT * FROM p", "p"],
  ["SELECT * FROM v", "t"],
] as const;

/** Scripts after which `pg_cursors` lists what replay holds open. */
const lifetimes: readonly (readonly string[])[] = [
  ["BEGIN", c, "COMMIT"],
  ["BEGIN", c, "COMMIT AND CHAIN"],
  ["BEGIN", held, "COMMIT AND CHAIN", "ROLLBACK"],
  ["BEGIN", c, "ROLLBACK"],
  ["BEGIN", held, "ROLLBACK"],
  ["BEGIN", held, "COMMIT"],
  [held, "BEGIN", "ROLLBACK"],
  ["BEGIN", "SAVEPOINT s", held, "ROLLBACK TO s"],
  ["BEGIN", c, "SAVEPOINT s", "ROLLBACK TO s"],
  ["BEGIN", "SAVEPOINT s", "SAVEPOINT u", c, "RELEASE u", "ROLLBACK TO s"],
  ["BEGIN", c, "SAVEPOINT s", "CLOSE c", "ROLLBACK TO s"],
  [held, "BEGIN", "CLOSE c", "ROLLBACK"],
];

const directions = [
  "NEXT",
  "PRIOR",
  "FIRST",
  "LAST",
  "ABSOLUTE 2",
  "ABSOLUTE 0",
  "ABSOLUTE -2",
  "RELATIVE 2",
  "RELATIVE 0",
  "RELATIVE -1",
  "RELATIVE -2",
  "0",
  "2",
  "-1",
  "ALL",
  "FORWARD",
  "FORWARD 0",
  "FORWARD -1",
  "FORWARD ALL",
  "BACKWARD",
  "BACKWARD 0",
  "BACKWARD -1",
  "BACKWARD ALL",
];

export const cursorTests = (native: Native, server: NativeServer): void => {
  native("the refusals of cursors are PostgreSQL's", async () => {
    assert.deepEqual(await refusalDisagreements(server, refusals, codes), []);
  });

  native("the refusals of WHERE CURRENT OF are PostgreSQL's", async () => {
    assert.deepEqual(await refusalDisagreements(server, writeRefusals, codes), []);
  });

  native("a write whose plan PostgreSQL decides on is accepted", async () => {
    for (const query of planDecides) {
      assert.deepEqual(await replayedScript([...declared(query), update("t")]), [], query);
    }
  });

  native("WHERE CURRENT OF changes at most the row its flow says", async () => {
    for (const [query, target] of differentials) {
      for (const statement of [update(target), remove(target)]) {
        await server.withDatabase(async (client) => {
          assert.equal(await firstError(client, declared(query)), undefined, query);
          const rows = async () =>
            (
              await client.query<{ a: number; b: string; table: string }>(
                "SELECT tableoid::regclass::text AS table, a, b FROM t UNION ALL SELECT tableoid::regclass::text, a, b FROM p ORDER BY 1, 2",
              )
            ).rows;
          const before = await rows();
          assert.equal((await client.query(statement)).rowCount, 1, statement);
          const after = await rows();
          const gone = before.filter(
            (row) => !after.some((other) => other.table === row.table && other.a === row.a),
          );
          const changed = before.filter((row) =>
            after.some(
              (other) => other.table === row.table && other.a === row.a && other.b !== row.b,
            ),
          );
          const script = `${[...declared(query), statement, "COMMIT"].join(";\n")};`;
          const flows = (
            await Effect.runPromise(
              Effect.flatMap(dialect.parse(script), (ast) => dialect.toDataFlow!(ast)),
            )
          ).filter((flow) => flow._tag === "DataFlow" && flow.statement === trees.length + 3);
          const written = flows.flatMap((flow) =>
            flow._tag === "DataFlow" && flow.target !== undefined ? [flow] : [],
          );
          const targets = new Set(written.map((flow) => flow.target!.name));
          const update_ = statement.startsWith("UPDATE");
          assert.equal((update_ ? changed : gone).length, 1, statement);
          assert.equal((update_ ? gone : changed).length, 0, statement);
          for (const row of [...gone, ...changed]) {
            assert.equal(targets.has(row.table), true, `${statement}: ${row.table}`);
          }
          assert.equal(after.length, before.length - gone.length);
          for (const flow of written) {
            assert.equal(flow.rows.shape._tag, "Filtered", statement);
            assert.deepEqual(
              flow.assignments.map((item) => item.column),
              update_ ? ["b"] : [],
            );
          }
        });
      }
    }
  });

  native("a data-modifying WITH in a DECLARE is refused as PostgreSQL refuses it", () =>
    server.withDatabase(async (client) => {
      const sql = "DECLARE c CURSOR FOR WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d";
      const error = await firstError(client, [table, "BEGIN", sql]);
      assert.equal(error?.code, "0A000");
      await assert.rejects(Effect.runPromise(dialect.parse(sql)), (failure: Error) =>
        failure.message.includes(error.message),
      );
    }),
  );

  native("the cursors replay holds open are those of pg_cursors", async () => {
    for (const script of lifetimes) {
      await server.withDatabase(async (client) => {
        assert.equal(await firstError(client, [table, ...script]), undefined, script.join("; "));
        const { rows } = await client.query<{ name: string }>(
          "SELECT name FROM pg_cursors WHERE name <> ''",
        );
        const statements = await Effect.runPromise(
          dialect.parse(`${[table, ...script, "FETCH c"].join(";\n")};`),
        );
        assert.deepEqual(
          cursorsOf(statements).at(-1)?.cursor === undefined ? [] : ["c"],
          rows.map((row) => row.name),
          script.join("; "),
        );
      });
    }
  });

  native("a NO SCROLL cursor refuses the directions PostgreSQL always refuses", () =>
    server.withDatabase(async (client) => {
      await firstError(client, filled);
      const disagreements: string[] = [];
      for (const verb of ["FETCH", "MOVE"]) {
        for (const direction of directions) {
          const statement = `${verb} ${direction} FROM c`;
          const errors: (pg.DatabaseError | undefined)[] = [];
          for (const before of [[], ["FETCH 2 FROM c"]]) {
            const declare = "DECLARE c NO SCROLL CURSOR FOR SELECT a FROM t";
            errors.push(await firstError(client, ["BEGIN", declare, ...before, statement]));
            await client.query("ROLLBACK");
          }
          const always = errors.every((error) => error?.code === "55000");
          const found = await replayedScript([
            table,
            "BEGIN",
            "DECLARE c NO SCROLL CURSOR FOR SELECT a FROM t",
            statement,
            "COMMIT",
          ]);
          const agrees = always
            ? found[0]?.code === "IncompatibleChange" &&
              found[0].message.endsWith(errors[0]!.message)
            : found.length === 0;
          if (!agrees) {
            disagreements.push(
              `${statement}: ${errors.map((error) => error?.code).join(", ")}, replay says ${JSON.stringify(found)}`,
            );
          }
        }
      }
      assert.deepEqual(disagreements, []);
    }),
  );

  native("a cursor's volatile function runs at each FETCH and at the COMMIT that keeps it", () =>
    server.withDatabase(async (client) => {
      const setup = [
        ...filled,
        "CREATE TABLE log (n integer)",
        "CREATE FUNCTION w() RETURNS integer LANGUAGE sql AS 'INSERT INTO log VALUES (1) RETURNING n'",
      ];
      assert.equal(await firstError(client, setup), undefined);
      const logged = async () =>
        (await client.query<{ n: number }>("SELECT count(*)::integer AS n FROM log")).rows[0]!.n;
      await client.query("BEGIN");
      await client.query("DECLARE c CURSOR WITH HOLD FOR SELECT w() FROM t");
      assert.equal(await logged(), 0);
      await client.query("FETCH c");
      assert.equal(await logged(), 1);
      await client.query("COMMIT");
      // PostgreSQL rewinds the cursor and runs the query to its end.
      assert.equal(await logged(), 4);
    }),
  );
};
