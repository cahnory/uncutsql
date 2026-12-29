// The native differential of ADR 0065 Decision 6: for each pair of types and each boundary value,
// the guard predicates against what the strict `MODIFY` of the pinned server does with the value.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type { Connection, RowDataPacket } from "mysql2/promise";

import { familyGrammar } from "../../src/grammar.ts";
import { guardPredicates, typeConversion } from "../../src/migration/type-change.ts";
import { migrationScript, modelOf, scriptStatements } from "./migrations.ts";
import type { NativeServer } from "./server.ts";

const integers = [
  "TINYINT",
  "TINYINT UNSIGNED",
  "SMALLINT",
  "MEDIUMINT",
  "MEDIUMINT UNSIGNED",
  "INT",
  "INT UNSIGNED",
  "BIGINT",
  "BIGINT UNSIGNED",
];
const decimals = [
  "DECIMAL(5, 2)",
  "DECIMAL(5, 0)",
  "DECIMAL(3, 3)",
  "DECIMAL(20, 0)",
  "DECIMAL(22, 1)",
  "DECIMAL(65, 30)",
  "DECIMAL(65, 0)",
];
const floats = ["FLOAT", "DOUBLE"];
const numbers = ["BOOLEAN", ...integers, ...decimals, ...floats];

const integerValues = [
  0n,
  1n,
  -1n,
  127n,
  128n,
  -128n,
  -129n,
  255n,
  256n,
  32_767n,
  32_768n,
  65_536n,
  99_999n,
  100_000n,
  8_388_607n,
  8_388_608n,
  16_777_215n,
  16_777_216n,
  16_777_217n,
  2_147_483_647n,
  2_147_483_648n,
  -2_147_483_648n,
  4_294_967_295n,
  4_294_967_296n,
  9_007_199_254_740_992n,
  9_007_199_254_740_993n,
  1_152_921_504_606_846_976n,
  9_223_372_036_854_775_807n,
  -9_223_372_036_854_775_808n,
  18_446_744_073_709_551_615n,
].map(String);
const decimalValues = [
  "0",
  "0.1",
  "0.5",
  "-0.4",
  "-0.5",
  "0.999",
  "9.995",
  "99.994",
  "99.995",
  "127.4",
  "127.5",
  "-128.4",
  "-128.5",
  "255.5",
  "999.99",
  "99999.4",
  "99999.5",
  "9007199254740993",
  "9223372036854775807.4",
  "9223372036854775807.5",
  "-9223372036854775808.4",
  "-9223372036854775808.5",
  "18446744073709551615",
  "18446744073709551615.4",
  "99999999999999999999999999999999999.999999999999999999999999999999",
  "340282346638528859811704183484516925440",
  "340282356779733661637539395458142568448",
  "0.000000000000000000000000000001",
  "16777217",
  "1234567.8901234567",
];
const floatValues = [
  "0e0",
  "-0e0",
  "1e0",
  "-1e0",
  "0.5e0",
  "1.5e0",
  "2.5e0",
  "-0.4e0",
  "-0.5e0",
  "-0.5000001e0",
  "0.1e0",
  "1.005e0",
  "99.995e0",
  "99.99499e0",
  "127.4e0",
  "127.5e0",
  "-128.5e0",
  "-128.6e0",
  "255.5e0",
  "32767.5e0",
  "99999.5e0",
  "8388607.5e0",
  "16777216e0",
  "16777217e0",
  "2147483647.5e0",
  "-2147483648.5e0",
  "4294967295.5e0",
  "9223371487098961920e0",
  "9223372036854773760e0",
  "9223372036854774784e0",
  "9223372036854775808e0",
  "-9223372036854774784e0",
  "-9223372036854775808e0",
  "1e19",
  "1e35",
  "1e38",
  "3.4028234663852886e38",
  "1e39",
  "1e300",
  "1e-40",
  "1e-46",
  "-1e-50",
];

/** The text that holds every digit of a stored value; a FLOAT is read through DOUBLE. */
const read = (type: string) =>
  floats.includes(type)
    ? "SELECT CAST(CAST(c AS DOUBLE) AS CHAR) AS v FROM t"
    : "SELECT CAST(c AS CHAR) AS v FROM t";

const columnOf = (type: string) => modelOf(`CREATE TABLE t (c ${type})`).tables[0]!.columns[0]!;

const encode = (name: string, expression: Parameters<typeof familyGrammar.expression.encode>[0]) =>
  Effect.runSync(
    familyGrammar.tableElement.encode({ _tag: "Check", constraint: name, expression }),
  );

const errnoOf = async (client: Connection, sql: string): Promise<number | undefined> => {
  try {
    await client.query(sql);
    return undefined;
  } catch (error) {
    return (error as { errno: number }).errno;
  }
};

const valueOf = async (client: Connection, sql: string): Promise<string> => {
  const [rows] = await client.query<RowDataPacket[]>(sql);
  return String(rows[0]!["v"]);
};

/** Whether the server stored another integer than the one a floating value stands for. */
const invented = (source: string, stored: string) => {
  const value = Number(source);
  return Math.abs(value) >= 2 ** 53 && BigInt(value) !== BigInt(stored);
};

interface Failure {
  readonly case: string;
  readonly found: unknown;
}

const checkPair = async (
  client: Connection,
  from: string,
  to: string,
  values: readonly string[],
  failures: Failure[],
) => {
  const conversion = typeConversion({
    after: { column: columnOf(to) },
    before: { column: columnOf(from) },
  });
  assert.ok(typeof conversion === "object", `${from} → ${to} has no conversion`);
  const guards = guardPredicates(conversion, { failure: true, loss: true }).map((expression) =>
    encode("__uncutsql_guard_1", expression),
  );
  for (const value of values) {
    await client.query("DROP TABLE IF EXISTS t");
    await client.query(`CREATE TABLE t (c ${from})`);
    // A value out of the source type's range is not a stored value.
    if ((await errnoOf(client, `INSERT INTO t VALUES (${value})`)) !== undefined) {
      continue;
    }
    const source = await valueOf(client, read(from));
    const passed: boolean[] = [];
    for (const guard of guards) {
      const errno = await errnoOf(client, `ALTER TABLE t ADD ${guard}`);
      if (errno !== undefined && errno !== 3819) {
        failures.push({ case: `${from} ${value} → ${to}: guard`, found: errno });
      }
      passed.push(errno === undefined);
      if (errno === undefined) {
        await client.query("ALTER TABLE t DROP CHECK __uncutsql_guard_1");
      }
    }
    const refused = (await errnoOf(client, `ALTER TABLE t MODIFY c ${to}`)) !== undefined;
    let convertible = !refused;
    let kept = false;
    if (!refused) {
      const stored = await valueOf(client, read(to));
      if (
        source !== "null" &&
        floats.includes(from) &&
        !floats.includes(to) &&
        !decimals.includes(to)
      ) {
        convertible = !invented(source, stored);
      }
      if (source === "null") {
        kept = true;
      } else if (integers.includes(from) || from === "BOOLEAN") {
        // An integer source is compared exactly: converting back is limited to the signed range.
        kept = floats.includes(to)
          ? BigInt(Number(stored)) === BigInt(source)
          : stored.replace(/\.0+$/, "") === source;
      } else {
        kept =
          (await errnoOf(client, `ALTER TABLE t MODIFY c ${from}`)) === undefined &&
          (await valueOf(client, read(from))) === source;
      }
    }
    const expected = [
      ...(conversion.convertible ? [convertible] : []),
      ...(conversion.kept ? [!convertible || kept] : []),
    ];
    if (
      (!conversion.convertible && !convertible) ||
      (!conversion.kept && convertible && !kept) ||
      JSON.stringify(passed) !== JSON.stringify(expected)
    ) {
      failures.push({
        case: `${from} ${value} → ${to}`,
        found: { convertible, kept, passed, source },
      });
    }
  }
};

export const registerTypeChangeProbes = (server: NativeServer, driverSqlMode: string): void => {
  const native = (name: string, body: (client: Connection) => Promise<void>): void => {
    test(name, { skip: server.skip }, () =>
      server.withDatabase(async (client) => {
        await client.query(`SET SESSION sql_mode = '${driverSqlMode}'`);
        await body(client);
      }),
    );
  };

  for (const from of numbers) {
    native(`MYF-07: guard predicates match MODIFY from ${from}`, async (client) => {
      const values = [
        ...(floats.includes(from)
          ? floatValues
          : decimals.includes(from)
            ? [...decimalValues, ...integerValues]
            : integerValues),
        "NULL",
      ];
      const failures: Failure[] = [];
      for (const to of numbers) {
        const same = from === to || (from === "BOOLEAN" && to === "TINYINT");
        if (!same && !(from === "TINYINT" && to === "BOOLEAN")) {
          await checkPair(client, from, to, values, failures);
        }
      }
      assert.deepEqual(failures.slice(0, 40), [], `${failures.length} mismatches`);
    });
  }

  native("MYF-07: a generated destination is recomputed, not converted", async (client) => {
    for (const storage of ["STORED", "VIRTUAL"]) {
      await client.query("DROP TABLE IF EXISTS t");
      await client.query(
        `CREATE TABLE t (a INT, c BIGINT GENERATED ALWAYS AS (a * 1000) ${storage})`,
      );
      await client.query("INSERT INTO t (a) VALUES (7)");
      await client.query(
        `ALTER TABLE t MODIFY c SMALLINT GENERATED ALWAYS AS (a * 100) ${storage}`,
      );
      assert.equal(await valueOf(client, "SELECT CAST(c AS CHAR) AS v FROM t"), "700");
    }
  });

  native("MYF-07: a fallback replaces exactly the values that do not convert", async (client) => {
    for (const [from, to] of [
      ["BIGINT", "INT"],
      ["INT UNSIGNED", "TINYINT"],
      ["INT", "BOOLEAN"],
      ["BIGINT", "DECIMAL(5, 0)"],
      ["DECIMAL(22, 1)", "DECIMAL(5, 2)"],
      ["DECIMAL(65, 30)", "BIGINT UNSIGNED"],
      ["DOUBLE", "INT"],
      ["DOUBLE", "FLOAT"],
      ["FLOAT", "SMALLINT"],
    ] as const) {
      const literal = to === "BOOLEAN" ? true : 1;
      const table = (type: string) =>
        `CREATE TABLE t (i INT NOT NULL, c ${type}, at TIMESTAMP NULL ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (i))`;
      const values = floats.includes(from)
        ? floatValues
        : decimals.includes(from)
          ? decimalValues
          : integerValues;
      await client.query("DROP TABLE IF EXISTS t");
      await client.query(`CREATE TABLE t (c ${to})`);
      await client.query(`INSERT INTO t VALUES (${literal})`);
      const written = await valueOf(client, read(to));
      // What each stored value becomes when the server converts it alone.
      const expected: { at: string; c: string | null; i: number }[] = [];
      const stored: string[] = [];
      let replaced = 0;
      for (const value of [...values, "NULL"]) {
        await client.query("DROP TABLE IF EXISTS t");
        await client.query(`CREATE TABLE t (c ${from})`);
        if ((await errnoOf(client, `INSERT INTO t VALUES (${value})`)) !== undefined) {
          continue;
        }
        const source = await valueOf(client, read(from));
        const refused = (await errnoOf(client, `ALTER TABLE t MODIFY c ${to}`)) !== undefined;
        const converted = refused ? "" : await valueOf(client, read(to));
        const fails =
          refused ||
          (source !== "null" &&
            floats.includes(from) &&
            !floats.includes(to) &&
            !decimals.includes(to) &&
            invented(source, converted));
        replaced += fails ? 1 : 0;
        stored.push(value);
        expected.push({
          at: "2001-02-03 04:05:06",
          c: fails ? written : converted === "null" ? null : converted,
          i: stored.length,
        });
      }
      assert.ok(replaced > 0, `${from} → ${to} has no failing value`);
      await client.query("DROP TABLE IF EXISTS t");
      await client.query(table(from));
      for (const [index, value] of stored.entries()) {
        await client.query(`INSERT INTO t VALUES (${index + 1}, ${value}, '2001-02-03 04:05:06')`);
      }
      const conversion = typeConversion({
        after: { column: columnOf(to) },
        before: { column: columnOf(from) },
      });
      assert.ok(typeof conversion === "object");
      const script = migrationScript(modelOf(table(from)), modelOf(table(to)), {
        "t.c:failure": { fallback: { literal } },
        ...(conversion.kept ? { "t.c:loss": { action: "accept_loss" } } : {}),
      });
      for (const statement of scriptStatements(script)) {
        await client.query(statement);
      }
      const [rows] = await client.query<RowDataPacket[]>(
        `SELECT i, CAST(${floats.includes(to) ? "CAST(c AS DOUBLE)" : "c"} AS CHAR) AS c, CAST(at AS CHAR) AS at FROM t ORDER BY i`,
      );
      assert.deepEqual(
        rows.map(({ at, c, i }) => ({ at, c, i })),
        expected,
        `${from} → ${to}`,
      );
    }
  });

  native("MYF-07: the generated script guards and converts, renames included", async (client) => {
    const before = "CREATE TABLE a (n BIGINT, d DOUBLE, id INT NOT NULL, PRIMARY KEY (id))";
    const after =
      "CREATE TABLE b (m INT, d FLOAT, id TINYINT NOT NULL AUTO_INCREMENT, PRIMARY KEY (id))";
    const script = migrationScript(modelOf(before), modelOf(after), {
      a: { action: "rename", target: "b" },
      "a.d:failure": { action: "accept_failure" },
      "a.d:loss": { action: "guard" },
      "a.id:failure": { action: "accept_failure" },
      "a.n": { action: "rename", target: "m" },
      "a.n:failure": { action: "accept_failure" },
    });
    await client.query(before);
    await client.query("INSERT INTO a VALUES (5, 0.5, 1)");
    for (const statement of scriptStatements(script)) {
      await client.query(statement);
    }
    const [rows] = await client.query<RowDataPacket[]>("SELECT m, d, id FROM b");
    assert.deepEqual(rows, [{ d: 0.5, id: 1, m: 5 }]);
  });
};
