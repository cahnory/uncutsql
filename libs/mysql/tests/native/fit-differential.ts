// Fit verdicts and fit guard answers against the server (ADR 0048 Decision 9, ADR 0065 Decision 7),
// under the driver's sql_mode. Registered by `tests/native.test.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Connection, RowDataPacket } from "mysql2/promise";

import { guardAnswer, lastFlow, verdict } from "../fit-verdict.ts";
import type { NativeServer } from "./server.ts";

type Kind = "member" | "number" | "other" | "temporal";

interface Column {
  readonly kind: Kind;
  /** One row each, as SQL values of `v`; none for a column that is only written. */
  readonly seeds: readonly string[];
  readonly type: string;
}

const column = (type: string, kind: Kind, seeds: readonly string[] = []): Column => ({
  kind,
  seeds,
  type,
});

const texts = [
  "'a'",
  "'a '",
  "' 012 '",
  "'1.5'",
  "'On'",
  "'on'",
  "'1'",
  "'2020'",
  "'2020-01-02'",
  "'20200102'",
  "'2020/1/2 3:4:5'",
  "'2020-01-02 03:04:05.5'",
  "'12:00:00'",
  `'{"a":1,"a":2}'`,
  "'é'",
  "'abcd   '",
  "'99'",
  "'abcdefgh'",
  "'😀'",
];
const spacedShort = `'a${" ".repeat(20)}'`;
const spaced = `'a${" ".repeat(300)}'`;

// oxfmt-ignore
const columns: readonly Column[] = [
  column("TINYINT", "number", ["-128", "0", "1", "3", "5", "101", "127"]),
  column("BIGINT", "number", ["-1", "0", "1", "3", "50", "101", "2000", "16777217", "20200102", "20200102030405", "9007199254740993"]),
  column("BIGINT UNSIGNED", "number", ["0", "1", "101", "20200102", "20200102030405", "18446744073709551615"]),
  column("DECIMAL(20,0)", "number", ["1", "101", "2000", "16777217", "20200102", "20200102030405", "12345678901234567890"]),
  column("DECIMAL(20,6)", "number", ["1", "1.25", "1.5", "101", "2000.25", "123456.789012", "20200102", "20200102030405.5", "12345678901234.567891"]),
  column("DECIMAL(4,1)", "number", ["1.0", "1.5", "101"]),
  column("FLOAT", "number", ["0", "0.1", "1", "1.5", "101", "2000", "16777216", "3.14159265", "20200102", "-1.17549435e-38"]),
  column("DOUBLE", "number", ["0", "0.1", "1", "101", "0.30000000000000004", "1.2345678901234567", "1e300", "20200102", "20200102030405"]),
  column("YEAR", "number", ["0", "1999", "2020"]),
  column("CHAR(4)", "other", ["'a'", "'A'", "'12'", "'On'", "'1.5'", "'1e2'", "' 01'", "'2020'", "'é'", "'101'"]),
  column("CHAR(2)", "other", ["'a'", "'A'", "'1'", "' 1'", "'On'", "'99'"]),
  column("VARCHAR(400)", "other", [...texts, spaced]),
  column("VARCHAR(3)", "other", ["'a'", "'A'", "'a  '", "'1'", "' 1'", "'1e2'", "'On'", "'101'"]),
  column("TINYTEXT", "other", [...texts, "'A'", spacedShort]),
  column("TEXT", "other", [...texts, spaced, `'a${" ".repeat(500)}'`]),
  column("VARCHAR(10) CHARACTER SET latin1", "other", ["'a'", "'A'", "'é'", "' 012 '", "'On'", "'1.5'", "'99'", "'200102'", spacedShort, `'{"a":1}'`, "'2'"]),
  column("BINARY(2)", "other", ["'ab'", "'12'", "'a '", "' 1'", "'A'", "'99'"]),
  column("BINARY(4)", "other", ["'ab'", "'1234'", "' 01 '", "'0012'", "'0099'", "'a   '", "'A'", "'On'", "'101'"]),
  column("VARBINARY(3)", "other", ["'a'", "'12'", "'a '", "' 01'", "'On'", "'101'", "'A'"]),
  column("VARBINARY(40)", "other", ["'ab'", "'12'", "'a   '", "'2020-01-02'", `'{"a":1,"a":2}'`, "'012'", "'99'", "'A'", "'On'", "'a'", "'2020/1/2'", "'b,a'", spacedShort]),
  column("TINYBLOB", "other", ["'ab'", "'a   '", "' 012 '", "'On'", spacedShort, "'012'", "'99'", "'A'", "'2020/1/2'", "'b,a'", "'2'"]),
  column("BLOB", "other", ["'ab'", "'12'", `'a${" ".repeat(300)}'`, "'012'", "'99'", "'A'", "'On'", "'2020/1/2'", "'b,a'", "'2'", `'a${" ".repeat(500)}'`]),
  column("ENUM('on','3','off')", "member", ["'on'", "'3'", "'off'"]),
  column("ENUM('2020','101')", "member", ["'2020'", "'101'"]),
  column("ENUM('ON','x')", "member", ["'ON'", "'x'"]),
  column("SET('a','b','1')", "member", ["''", "'a'", "'a,b'", "'1'"]),
  column("SET('b','a')", "member", ["'a'", "'b,a'"]),
  column("ENUM('é','ss')", "member", ["'é'", "'ss'"]),
  column("ENUM('e','ß')", "member", ["'e'", "'ß'"]),
  column("JSON", "other", [`'{"a": 1}'`, "'1'", "'1.5'", `'"x"'`, `'"2020-01-02"'`, "'true'", "'null'", "'\"3\"'", `'"12:00:00"'`, `'"a"'`]),
  column(`ENUM('2020/1/2','{"b":1,"a":2}')`, "member", ["'2020/1/2'", '\'{"b":1,"a":2}\'']),
  column("DATE", "temporal", ["'2020-01-02'", "'1000-01-01'"]),
  column("TIME", "temporal", ["'00:00:00'", "'12:00:00'", "'-100:00:00'"]),
  column("TIME(6)", "temporal", ["'12:00:00'", "'12:00:00.5'", "'00:00:01'"]),
  column("DATETIME", "temporal", ["'2020-01-02 00:00:00'", "'2020-01-02 03:04:05'"]),
  column("DATETIME(6)", "temporal", ["'2020-01-02 03:04:05'", "'2020-01-02 03:04:05.5'"]),
  column("TIMESTAMP NULL", "temporal", ["'2020-01-02 03:04:05'"]),
  column("TIMESTAMP(6) NULL", "temporal", ["'2020-01-02 03:04:05'", "'2020-01-02 03:04:05.5'"]),
];

const member = /^(ENUM|SET)/;
const moment = /^(DATE|TIME)/;

/** Why no row changes although the answer is that no guard is possible: source, target, reason. */
// oxfmt-ignore
const unaltered: readonly (readonly [RegExp, RegExp, string])[] = [
  [/^TIMESTAMP/, /./, "the value is read in the session's time_zone, and the column refuses each seed"],
  [/^YEAR$/, /^ENUM/, "a year is past every label"],
  [/^(CHAR|VARCHAR\(3\)|BINARY|VARBINARY\(3\))/, moment, "no seed that short is a value of the column"],
  [member, moment, "no label is a value of the column"],
  [member, member, "no label is one of the column's"],
  [member, /^JSON$/, "each label is refused, or is the JSON text it spells"],
  [/BINARY|BLOB/, member, "no seed matches a label"],
  [/^JSON$/, /^SET/, "no seed spells a label in another case"],
  [/^(DATE|DATETIME)/, /^(TINYINT|DECIMAL\(4,1\))$/, "a date is past the column's range"],
];

const reasonOf = (source: string, target: string): string | undefined =>
  unaltered.find(([from, to]) => from.test(source) && to.test(target))?.[2];

const dated = new Set(["DATE", "DATETIME", "DATETIME(6)", "TIMESTAMP NULL", "TIMESTAMP(6) NULL"]);

/** Whether a value is compared as text rather than after converting it back. */
const comparedAsText = (source: Column, target: Column): boolean => {
  const kinds = new Set([source.kind, target.kind]);
  return (
    // A float holds another number than the one written, and converts back to it.
    (source.kind === "number" && /^(FLOAT|DOUBLE)/.test(target.type)) ||
    (kinds.has("number") && (kinds.has("temporal") || kinds.has("member"))) ||
    // A label matched under the collation converts back to the one written.
    (source.kind === "member" && target.kind === "member") ||
    // BINARY(n) pads, and some types read the padded bytes as the ones written.
    target.type.startsWith("BINARY(") ||
    (source.type.startsWith("TIME") &&
      !source.type.startsWith("TIMESTAMP") &&
      dated.has(target.type))
  );
};

const zones = ["+00:00", "+05:00"] as const;

/** A value without the trailing zeros of its fraction, from its bytes. */
const numeral = (bytes: string | null): string | undefined =>
  bytes === null
    ? undefined
    : Buffer.from(bytes, "hex")
        .toString()
        .replace(/^(-?\d+\.\d*?)\.?0*$/, "$1")
        .replace(/^0+(?=\d)/, "");

/** `kept`, `changed`, or the error number of the failed statement. */
type Outcome = "changed" | "kept" | number;

const errorOf = (cause: unknown): number => {
  const { errno } = cause as { readonly errno?: number };
  assert.ok(errno, String(cause));
  return errno;
};

/** The bytes of a value as the text protocol sends it; a float with every digit. */
const read = async (client: Connection, table: string, name: string, type: string, id: number) => {
  const value = /^(FLOAT|DOUBLE)/.test(type) ? `${name} + 0e0` : name;
  const [rows] = await client.query<RowDataPacket[]>({
    sql: `SELECT ${value} AS value FROM ${table} WHERE id = ${id}`,
    typeCast: (field) => field.buffer()?.toString("hex") ?? null,
  });
  return rows[0]!["value"] as string | null;
};

/** The outcome of one seed row under one time_zone, rolled back, with what `w` then holds. */
const outcomeOf = async (
  client: Connection,
  source: Column,
  target: Column,
  id: number,
  zone: string,
): Promise<readonly [Outcome, string | null]> => {
  await client.query("START TRANSACTION");
  try {
    await client.query(`SET time_zone = '${zone}'`);
    try {
      await client.query(`UPDATE t SET w = v WHERE id = ${id}`);
    } catch (cause) {
      return [errorOf(cause), null];
    }
    await client.query("SET time_zone = '+00:00'");
    const stored = await read(client, "t", "w", target.type, id);
    const held = await read(client, "t", "v", source.type, id);
    if (comparedAsText(source, target)) {
      return [numeral(stored) === numeral(held) ? "kept" : "changed", stored];
    }
    // A column of characters refuses the binary charset.
    const bytes = /(BINARY|BLOB)/.test(target.type) && !/(BINARY|BLOB)/.test(source.type);
    const charset = source.type.includes("latin1") ? "latin1" : "utf8mb4";
    try {
      await client.query(
        `INSERT INTO back SELECT id, ${bytes ? `CONVERT(w USING ${charset})` : "w"} FROM t WHERE id = ${id}`,
      );
    } catch {
      return ["changed", stored];
    }
    const back = await read(client, "back", "x", source.type, id);
    return [back === held ? "kept" : "changed", stored];
  } finally {
    await client.query("ROLLBACK");
    await client.query("SET time_zone = '+00:00'");
  }
};

/** A row changes when its value is altered or its result follows the session's time_zone. */
const rowOutcome = async (
  client: Connection,
  source: Column,
  target: Column,
  id: number,
): Promise<Outcome> => {
  const [[first, stored], [second, other]] = [
    await outcomeOf(client, source, target, id, zones[0]),
    await outcomeOf(client, source, target, id, zones[1]),
  ];
  if (typeof first === "number" && typeof second === "number") {
    return first;
  }
  return first === "kept" && second === "kept" && stored === other ? "kept" : "changed";
};

/** The mismatches between what is said of `source into target` and what the server does. */
const judge = (
  label: string,
  sql: string,
  outcomes: readonly Outcome[],
  reason: string | undefined,
): readonly string[] => {
  const flow = lastFlow(sql);
  const found = verdict(flow, "w");
  const answer = guardAnswer(flow, "w");
  const changed = outcomes.includes("changed");
  const failures: string[] = [];
  const report = (what: string) =>
    failures.push(`${label}: ${what} [${outcomes.join(",")}] ${JSON.stringify(answer ?? found)}`);
  assert.notEqual(answer?._tag, "Guard", label);
  if (found === "Fits" && changed) {
    report("fits, yet a row changed");
  }
  if (found === "NeverFits" && outcomes.includes("kept")) {
    report("never fits, yet a row is kept");
  }
  if (answer?._tag === "NoGuardNeeded" && changed) {
    report("needs no guard, yet a row changed");
  }
  if (answer?._tag === "NoGuardPossible" && !changed && reason === undefined) {
    report("no row changed");
  }
  return failures;
};

/** The outcome of each seed of `source`, and of NULL, written into `target`. */
const outcomesOf = async (client: Connection, source: Column, target: Column) => {
  await client.query("DROP TABLE IF EXISTS t, back");
  await client.query(
    `CREATE TABLE t (id INT PRIMARY KEY, v ${source.type}, w ${target.type}) CHARACTER SET utf8mb4`,
  );
  await client.query(
    `CREATE TABLE back (id INT PRIMARY KEY, x ${source.type}) CHARACTER SET utf8mb4`,
  );
  const seeds = [...source.seeds, "NULL"];
  for (const [id, seed] of seeds.entries()) {
    await client.query(`INSERT INTO t (id, v) VALUES (${id}, ${seed})`);
  }
  const outcomes: Outcome[] = [];
  for (const id of seeds.keys()) {
    outcomes.push(await rowOutcome(client, source, target, id));
  }
  return outcomes;
};

const pair = async (client: Connection, source: Column, target: Column) => {
  const outcomes = await outcomesOf(client, source, target);
  const label = `${source.type} into ${target.type}`;
  return judge(
    label,
    `CREATE TABLE t (v ${source.type}, w ${target.type}) CHARACTER SET utf8mb4;
     UPDATE t SET w = v;`,
    outcomes,
    reasonOf(source.type, target.type),
  );
};

const roman = "COLLATE utf8mb4_roman_ci";

/** Member pairs whose collation matches a label that is not spelled the same. */
const loose: readonly (readonly [Column, Column])[] = [
  [column("ENUM('é','ss')", "member", ["'é'", "'ss'"]), column("ENUM('e','ß')", "member")],
  [column("ENUM('é','x')", "member", ["'é'", "'x'"]), column("SET('e','x')", "member")],
  [
    column(`ENUM('i','x') ${roman}`, "member", ["'i'", "'x'"]),
    column(`ENUM('j','x') ${roman}`, "member"),
  ],
];

interface Literal {
  readonly expression: string;
  /** The error number, or what `w` holds, read in `+00:00`. */
  readonly stored: number | string | null;
  readonly target: string;
  readonly verdict: ReturnType<typeof verdict>;
  /** What `w` holds when the write runs in `+05:00`, when it differs. */
  readonly zoned?: string;
}

const instant = "2026-01-01 00:00:00";

// oxfmt-ignore
const literals: readonly Literal[] = [
  { expression: "NULL", stored: null, target: "INT", verdict: "Fits" },
  { expression: "NULL", stored: 1048, target: "INT NOT NULL", verdict: "NeverFits" },
  { expression: "300", stored: 1264, target: "TINYINT", verdict: "NeverFits" },
  { expression: "'abc'", stored: 1406, target: "VARCHAR(2)", verdict: "NeverFits" },
  { expression: "' 012 '", stored: "12", target: "INT", verdict: "MayNotFit" },
  { expression: `'${instant}'`, stored: instant, target: "DATETIME", verdict: "Fits" },
  { expression: `'${instant}'`, stored: instant, target: "TIMESTAMP NULL", verdict: "MayNotFit", zoned: "2025-12-31 19:00:00" },
  { expression: "'2026-01-01'", stored: instant, target: "TIMESTAMP NULL", verdict: "MayNotFit", zoned: "2025-12-31 19:00:00" },
  { expression: `TIMESTAMP '${instant}'`, stored: instant, target: "TIMESTAMP NULL", verdict: "MayNotFit", zoned: "2025-12-31 19:00:00" },
  { expression: `'${instant}+00:00'`, stored: instant, target: "TIMESTAMP NULL", verdict: "Fits" },
  { expression: `'${instant}+14:00'`, stored: "2025-12-31 10:00:00", target: "TIMESTAMP NULL", verdict: "Fits" },
  { expression: `'${instant}-14:00'`, stored: "2026-01-01 14:00:00", target: "TIMESTAMP NULL", verdict: "Fits" },
  { expression: `TIMESTAMP '${instant}+01:00'`, stored: "2025-12-31 23:00:00", target: "TIMESTAMP NULL", verdict: "Fits" },
  { expression: `'${instant}.5+00:00'`, stored: "2026-01-01 00:00:00.5", target: "TIMESTAMP(1) NULL", verdict: "Fits" },
  // Refused before the hook: the column would not hold the fraction. Rounding up, the server
  // drops the offset.
  { expression: `'${instant}.5+00:00'`, stored: "2026-01-01 00:00:01", target: "TIMESTAMP NULL", verdict: "MayNotFit", zoned: "2025-12-31 19:00:01" },
  { expression: `'${instant}+00:00'`, stored: instant, target: "DATETIME", verdict: "MayNotFit", zoned: "2026-01-01 05:00:00" },
];

/** Offsets MySQL refuses, which are therefore not proven. */
const refusedOffsets = ["-00:00", "-14:01", "+14:01", "+15:00"];

const literal = async (client: Connection, item: Literal) => {
  await client.query("DROP TABLE IF EXISTS t");
  await client.query(`CREATE TABLE t (w ${item.target})`);
  await client.query(`INSERT INTO t VALUES (${item.target.includes("NOT NULL") ? 1 : "NULL"})`);
  const label = `${item.expression} into ${item.target}`;
  const stored: (number | string | null)[] = [];
  for (const zone of zones) {
    await client.query("START TRANSACTION");
    await client.query(`SET time_zone = '${zone}'`);
    try {
      await client.query(`UPDATE t SET w = ${item.expression}`);
      await client.query("SET time_zone = '+00:00'");
      const [rows] = await client.query<RowDataPacket[]>("SELECT CAST(w AS CHAR) AS w FROM t");
      stored.push(rows[0]!["w"] as string | null);
    } catch (cause) {
      stored.push(errorOf(cause));
    } finally {
      await client.query("ROLLBACK");
      await client.query("SET time_zone = '+00:00'");
    }
  }
  assert.deepEqual(stored, [item.stored, item.zoned ?? item.stored], label);
  const flow = lastFlow(`CREATE TABLE t (w ${item.target}); UPDATE t SET w = ${item.expression};`);
  const written = flow.assignments[0]!.value;
  assert.equal(verdict(flow, "w"), item.verdict, label);
  if (item.zoned !== undefined && !(written._tag === "Literal" && written.altered)) {
    assert.match(JSON.stringify(guardAnswer(flow, "w")), /session's time_zone/, label);
  }
};

export const registerFitDifferential = (server: NativeServer, driverSqlMode: string): void => {
  const native = (name: string, body: (client: Connection) => Promise<void>): void => {
    test(`fit guard: ${name}`, { skip: server.skip }, () =>
      server.withDatabase(async (client) => {
        await client.query(`SET SESSION sql_mode = '${driverSqlMode}'`);
        await client.query("SET time_zone = '+00:00'");
        await body(client);
      }),
    );
  };

  native("every pair of type families stores what the answer says", async (client) => {
    const failures: string[] = [];
    for (const source of columns) {
      for (const target of columns) {
        failures.push(...(await pair(client, source, target)));
      }
    }
    assert.deepEqual(failures, []);
  });

  native("a label matched loosely by the collation changes a row", async (client) => {
    for (const [source, target] of loose) {
      const outcomes = await outcomesOf(client, source, target);
      const label = `${source.type} into ${target.type}: ${outcomes.join(",")}`;
      assert.ok(outcomes.includes("changed"), label);
    }
  });

  native("literals and NULL store what the verdict says", async (client) => {
    for (const item of literals) {
      await literal(client, item);
    }
    await client.query("DROP TABLE IF EXISTS t");
    await client.query("CREATE TABLE t (w TIMESTAMP NULL)");
    for (const offset of refusedOffsets) {
      const write = `UPDATE t SET w = '${instant}${offset}'`;
      await client.query("INSERT INTO t VALUES (NULL)");
      await assert.rejects(client.query(write), offset);
      const flow = lastFlow(`CREATE TABLE t (w TIMESTAMP NULL); ${write};`);
      assert.equal(verdict(flow, "w"), "MayNotFit", offset);
    }
  });
};
