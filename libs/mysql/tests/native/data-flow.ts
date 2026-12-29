// The engine facts the data flow lowering relies on (ADR 0065 Decision 3), under the driver's
// sql_mode. Registered by `tests/native.test.ts`, which keeps one server process.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type { Connection, RowDataPacket } from "mysql2/promise";

import { document } from "@uncutsql/codec";
import type { DataFlow, ValueExpression } from "@uncutsql/core";

import { dialect, schema } from "../../src/index.ts";
import { trivia } from "../../src/tokens.ts";
import type { NativeServer } from "./server.ts";

/**
 * The row an `UPDATE` flow leaves of `held`, each read taken at its `version`, for the forms the
 * `SET` probes state.
 */
const rowAfter = (
  assignments: DataFlow["assignments"],
  held: Readonly<Record<string, string>>,
): readonly string[] => {
  const assigned = new Map<string, string[]>();
  const evaluate = (value: ValueExpression): string => {
    switch (value._tag) {
      case "Column":
        return value.version === undefined
          ? held[value.column]!
          : assigned.get(value.column)![value.version - 1]!;
      case "Convert":
        return evaluate(value.value);
      case "Literal":
        return String(value.value);
      case "Call":
        assert.equal(value.function, "concat");
        return value.args.map(evaluate).join("");
      default:
        return assert.fail(`not evaluated: ${value._tag}`);
    }
  };
  for (const { column, value } of assignments) {
    assigned.set(column, [...(assigned.get(column) ?? []), evaluate(value)]);
  }
  return Object.keys(held).map((column) => assigned.get(column)?.at(-1) ?? held[column]!);
};

export const registerDataFlowProbes = (server: NativeServer, driverSqlMode: string): void => {
  const native = (name: string, body: (client: Connection) => Promise<void>): void => {
    test(`data flow: ${name}`, { skip: server.skip }, () =>
      server.withDatabase(async (client) => {
        await client.query(`SET SESSION sql_mode = '${driverSqlMode}'`);
        await client.query("SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci");
        await body(client);
      }),
    );
  };
  /** Every row, its values as text. */
  const rows = async (client: Connection, columns: string) => {
    const [found] = await client.query<RowDataPacket[]>(`SELECT ${columns} FROM t`);
    return found.map((row) =>
      Object.values(row).map((value) => (value === null ? null : String(value))),
    );
  };

  native("the flow of an UPDATE gives the rows of a left-to-right SET", async (client) => {
    const table = "CREATE TABLE t (a VARCHAR(20), b VARCHAR(20))";
    const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
    const parse = (source: string) => run(document(schema, trivia).decode(source));
    for (const [assignments, stored] of [
      ["a = b, b = a", ["2", "2"]],
      ["a = concat(a, '!'), b = a", ["1!", "1!"]],
      ["a = concat(a, 'x'), a = concat(a, 'y'), b = a", ["1xy", "1xy"]],
    ] as const) {
      await client.query("DROP TABLE IF EXISTS t");
      await client.query(table);
      await client.query("INSERT INTO t VALUES ('1', '2')");
      await client.query(`UPDATE t SET ${assignments}`);
      assert.deepEqual(await rows(client, "a, b"), [stored], assignments);
      const flows = run(dialect.toDataFlow!(parse(`${table}; UPDATE t SET ${assignments};`)));
      const update = flows.at(-1)!;
      assert.ok(update._tag === "DataFlow");
      assert.deepEqual(rowAfter(update.assignments, { a: "1", b: "2" }), stored, assignments);
    }
  });

  native("SET reads a generated column as before the statement", async (client) => {
    for (const kind of ["VIRTUAL", "STORED"]) {
      await client.query("DROP TABLE IF EXISTS t");
      await client.query(`CREATE TABLE t (a INT, g INT AS (a * 10) ${kind}, b INT)`);
      await client.query("INSERT INTO t (a) VALUES (1)");
      await client.query("UPDATE t SET a = 2, b = g");
      assert.deepEqual(await rows(client, "a, g, b"), [["2", "20", "10"]], kind);
    }
  });

  native("NULL and 0 in an AUTO_INCREMENT column generate a value", async (client) => {
    await client.query("CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY, a INT)");
    for (const id of ["NULL", "0", "'0'", "FALSE", "0.4"]) {
      await client.query(`INSERT INTO t VALUES (${id}, 1)`);
    }
    assert.deepEqual(await rows(client, "id"), [["1"], ["2"], ["3"], ["4"], ["5"]]);
  });

  native("ON UPDATE CURRENT_TIMESTAMP changes an unassigned column", async (client) => {
    await client.query(
      "CREATE TABLE t (a INT, u TIMESTAMP NULL ON UPDATE CURRENT_TIMESTAMP, b TIMESTAMP NULL)",
    );
    await client.query("INSERT INTO t VALUES (1, '2000-01-01', NULL)");
    await client.query("UPDATE t SET a = 2, b = u");
    assert.deepEqual(await rows(client, "u > '2001-01-01', CAST(b AS CHAR)"), [
      ["1", "2000-01-01 00:00:00"],
    ]);
  });

  native("SET applies left to right; a generated column changes after it", async (client) => {
    await client.query(
      "CREATE TABLE t (a INT, b INT, g INT AS (a) VIRTUAL, h INT AS (a) STORED, c INT, d INT)",
    );
    await client.query("INSERT INTO t (a, b) VALUES (1, 2)");
    await client.query("UPDATE t SET a = b, b = a");
    assert.deepEqual(await rows(client, "a, b"), [["2", "2"]]);
    await client.query("UPDATE t SET a = 5, c = g, d = h");
    assert.deepEqual(await rows(client, "c, d, g, h"), [["2", "2", "5", "5"]]);
  });

  native("what an omitted column and a value naming a column hold", async (client) => {
    await client.query("CREATE TABLE t (a INT, b INT, e ENUM('one', 'two') NOT NULL)");
    await client.query("INSERT INTO t (a, b) VALUES (1, a + 1)");
    assert.deepEqual(await rows(client, "a, b, e"), [["1", "2", "one"]]);
  });

  native("the literals stated as altered are stored altered without an error", async (client) => {
    const cases: readonly (readonly [type: string, written: string, stored: string])[] = [
      ["INT", "1.5", "2"],
      ["INT", "'-2.5'", "-3"],
      ["DECIMAL(5, 2)", "1.005", "1.01"],
      ["CHAR(3)", "'a '", "a"],
      ["VARCHAR(3)", "'abc '", "abc"],
      ["ENUM('one', 'two')", "'ONE'", "one"],
      ["ENUM('one', 'two')", "2", "two"],
      ["DATETIME", "'2020-12-31 23:59:59.5'", "2021-01-01 00:00:00"],
      ["DATE", "'2020-01-02 10:00:00'", "2020-01-02"],
      ["YEAR", "5", "2005"],
      ["SET('a', 'b')", "'b,a'", "a,b"],
      ["BINARY(3)", "'a'", "a\0\0"],
      ["YEAR", "'0'", "2000"],
      ["YEAR", "'00'", "2000"],
      ["TIME", "'10:00:00.6'", "10:00:01"],
      ["TIME", "'10:59:59.5'", "11:00:00"],
      ["TIME", "'-10:00:00.6'", "-10:00:01"],
      ["TIME(2)", "'10:00:00.285'", "10:00:00.29"],
    ];
    for (const [type, written, stored] of cases) {
      await client.query("DROP TABLE IF EXISTS t");
      await client.query(`CREATE TABLE t (v ${type})`);
      await client.query("INSERT INTO t VALUES (NULL)");
      await client.query(`UPDATE t SET v = ${written}`);
      assert.deepEqual(await rows(client, "CAST(v AS CHAR)"), [[stored]], `${type} ${written}`);
    }
  });

  native("a time past the end of its range is refused", async (client) => {
    for (const [type, written] of [
      ["DATETIME", "'2020-01-01 00:00:75'"],
      ["TIME", "'838:59:59.5'"],
    ] as const) {
      await client.query("DROP TABLE IF EXISTS t");
      await client.query(`CREATE TABLE t (v ${type})`);
      await client.query("INSERT INTO t VALUES (NULL)");
      await assert.rejects(client.query(`UPDATE t SET v = ${written}`), `${type} ${written}`);
    }
  });

  native("LOWER and UPPER keep the number of characters", async (client) => {
    const [found] = await client.query<RowDataPacket[]>(
      "SELECT CHAR_LENGTH(LOWER('İẞ')) AS lower, CHAR_LENGTH(UPPER('ßŉﬁ')) AS upper",
    );
    assert.deepEqual([Number(found[0]!["lower"]), Number(found[0]!["upper"])], [2, 3]);
  });
};
