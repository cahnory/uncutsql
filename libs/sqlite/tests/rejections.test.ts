// Forms SQLite's parser refuses although the shape of its grammar suggests them.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { dialect } from "../src/index.ts";

const parses = (sql: string) => Result.isSuccess(Effect.runSync(Effect.result(dialect.parse(sql))));

/** The dialect and SQLite refuse `refused` and take `accepted`. */
const agree = (accepted: readonly string[], refused: readonly string[]) => {
  using db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t(a INTEGER PRIMARY KEY, b UNIQUE)");
  for (const sql of accepted) {
    assert.doesNotThrow(() => db.prepare(sql), sql);
    assert.ok(parses(sql), sql);
  }
  for (const sql of refused) {
    assert.throws(() => db.prepare(sql), sql);
    assert.ok(!parses(sql), sql);
  }
};

const insert = "INSERT INTO t VALUES (1, 2)";
const inTrigger = (body: string) => `CREATE TRIGGER r AFTER INSERT ON t BEGIN ${body}; END;`;

test("only the last ON CONFLICT clause omits its target", () => {
  const targeted = "ON CONFLICT (a) DO NOTHING";
  const bare = "ON CONFLICT DO NOTHING";
  agree(
    [`${insert} ${targeted} ${bare};`, inTrigger(`${insert} ${targeted} ${bare}`)],
    [`${insert} ${bare} ${targeted};`, inTrigger(`${insert} ${bare} ${targeted}`)],
  );
});

test("DEFAULT VALUES takes no ON CONFLICT clause", () => {
  agree(
    ["INSERT INTO t DEFAULT VALUES RETURNING a;"],
    ["INSERT INTO t DEFAULT VALUES ON CONFLICT DO NOTHING;"],
  );
});

test("a window frame does not end before it starts", () => {
  const bounds = [
    "UNBOUNDED PRECEDING",
    "1 PRECEDING",
    "CURRENT ROW",
    "1 FOLLOWING",
    "UNBOUNDED FOLLOWING",
  ];
  const frames = bounds.flatMap((start) => [
    start,
    ...bounds.map((end) => `BETWEEN ${start} AND ${end}`),
  ]);
  using db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t(a)");
  for (const frame of frames) {
    const sql = `SELECT sum(a) OVER (ORDER BY a ROWS ${frame}) FROM t;`;
    let native = true;
    try {
      db.prepare(sql);
    } catch {
      native = false;
    }
    assert.equal(parses(sql), native, sql);
  }
});

test("a numbered parameter starts at 1", () => {
  agree(["SELECT ?1;", "SELECT ?01;"], ["SELECT ?0;", "SELECT ?00;"]);
});

test("ATTACH and DETACH take no bare CAST or RAISE", () => {
  agree(
    ["ATTACH ':memory:' AS \"cast\";", "ATTACH ':memory:' AS current_date;", 'DETACH "raise";'],
    ["ATTACH ':memory:' AS cast;", "ATTACH ':memory:' AS raise;", "DETACH cast;", "DETACH raise;"],
  );
});
