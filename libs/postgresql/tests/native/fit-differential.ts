// Fit verdicts against the engine (ADR 0048 Decision 9), described in `DEVELOPMENT.md`. Registered
// by `native.test.ts`.
import assert from "node:assert/strict";

import type { FitOutcome } from "@uncutsql/core";

import { guardAnswer, lastFlow, verdict } from "../fit-verdict.ts";
import { values } from "./expand-contract.ts";
import type { Client, Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

/** `DateStyle`, `IntervalStyle` and `extra_float_digits`. */
const settings = [
  ["ISO, MDY", "postgres", 1],
  ["SQL, DMY", "sql_standard", 0],
] as const;

/** `kept`, `changed`, or the SQLSTATE of the failed statement. */
type Outcome = string;

interface Case {
  /** Why a `MayNotFit` case has no row that is not kept. */
  readonly conservative?: string;
  /** `UPDATE t SET w = <expression>`. */
  readonly expression: string;
  /** Per seed, under both settings sets unless `second` gives those of the second one. */
  readonly outcomes: readonly Outcome[];
  /** Why a row reads as changed although the hook answers that no guard is needed. */
  readonly respelled?: string;
  readonly second?: readonly Outcome[];
  /** One row each, as the SQL value of `v`; a constant expression has one row without it. */
  readonly seeds?: readonly string[];
  /** Statements that precede the table, such as the domains of `target`. */
  readonly setup?: string;
  /** The type and constraints of the source column `v`; absent for a constant expression. */
  readonly source?: string;
  /** The type and constraints of the target column `w`. */
  readonly target: string;
  /** Why no row changes although the fit guard hook answers that no guard is possible. */
  readonly unaltered?: string;
  readonly verdict: FitOutcome["_tag"];
}

/** What the parser does not read: created in the engine only. */
const collation =
  "CREATE COLLATION nd (provider = icu, locale = 'und-u-ks-level2', deterministic = false)";

const inside = "the cast alters inside the expression, before the value that is compared";
const spaceless = "no seed has trailing spaces to cut";
// An exponent, or another spelling than the column type prints, is an unknown value.
const unstated = "the literal is not stated, so the value is unknown";
const x = (count: number) => `'${"x".repeat(count)}'`;
const required = "text NOT NULL DEFAULT 'x'";
const uuid = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";

// oxfmt-ignore
const families: Readonly<Record<string, readonly Case[]>> = {
  "character(n)": [
    // Trailing spaces are not part of a `character` value.
    { expression: "v", outcomes: ["kept"], seeds: ["'a'"], source: "character(4)", target: "text", verdict: "Fits" },
    { expression: "v", outcomes: ["kept"], seeds: ["'ab  '"], source: "character(4)", target: "varchar(4)", verdict: "Fits" },
    { expression: "v", outcomes: ["kept", "kept", "22001"], seeds: ["'a '", "'a   '", "'abc'"], source: "text", target: "character(2)", unaltered: "cut spaces are not part of a character value", verdict: "MayNotFit" },
    { conservative: "a literal with trailing spaces is not stated", expression: "'a '", outcomes: ["kept"], target: "character(2)", verdict: "MayNotFit" },
    { expression: "'ab'", outcomes: ["kept"], target: "character(2)", verdict: "Fits" },
    { expression: "'abc'", outcomes: ["22001"], target: "character(2)", verdict: "NeverFits" },
  ],
  "clock values": [
    { expression: "CURRENT_DATE", outcomes: ["kept"], target: "date", verdict: "Fits" },
    { expression: "CURRENT_TIME", outcomes: ["kept"], target: "timetz", verdict: "Fits" },
    { expression: "CURRENT_TIMESTAMP", outcomes: ["kept"], target: "timestamptz", verdict: "Fits" },
    { expression: "now()", outcomes: ["changed"], target: "timestamptz(0)", verdict: "MayNotFit" },
    { conservative: "the clock is never NULL", expression: "now()", outcomes: ["kept"], target: "timestamptz NOT NULL DEFAULT now()", verdict: "MayNotFit" },
  ],
  "collations and multibyte": [
    { expression: "v", outcomes: ["kept", "22001", "changed"], seeds: ["'é€😀'", "'é€😀é'", "'é€😀 '"], source: "text", target: "varchar(3)", verdict: "MayNotFit" },
    { expression: "'é€😀'", outcomes: ["kept"], target: "varchar(3)", verdict: "Fits" },
    { expression: "'é€😀é'", outcomes: ["22001"], target: "varchar(3)", verdict: "NeverFits" },
    { expression: "upper(v)", outcomes: ["kept", "22001"], seeds: ["'abc'", "'ßß'"], source: 'varchar(3) COLLATE "und-x-icu"', target: "varchar(3)", unaltered: spaceless, verdict: "MayNotFit" },
    { conservative: "the database's C collation does not lengthen ß", expression: "upper('ß')", outcomes: ["kept"], target: "varchar(1)", verdict: "MayNotFit" },
    { expression: "v", outcomes: ["kept", "kept"], seeds: ["'A'", "U&'e\\0301'"], source: "text COLLATE nd", target: "text", verdict: "Fits" },
    // The collation equates `A` with `a`.
    { expression: "nullif(v, 'a')", outcomes: ["kept", "23502"], seeds: ["'b'", "'A'"], source: "text COLLATE nd NOT NULL", target: required, verdict: "MayNotFit" },
  ],
  // A domain's CHECK and NOT NULL are fit checks on literals (ADR 0057 Decision 7.3).
  "domain checks": [
    { expression: "-1", outcomes: ["23514"], setup: "CREATE DOMAIN d AS integer CHECK (VALUE > 0);", target: "d", verdict: "NeverFits" },
    { expression: "5", outcomes: ["kept"], setup: "CREATE DOMAIN d AS integer CHECK (VALUE > 0);", target: "d", verdict: "Fits" },
    { expression: "v", outcomes: ["kept", "23514"], seeds: ["1", "-1"], setup: "CREATE DOMAIN d AS integer CHECK (VALUE > 0);", source: "integer", target: "d", verdict: "MayNotFit" },
    { expression: "'z'", outcomes: ["23514"], setup: "CREATE DOMAIN d AS text CHECK (VALUE = 'a' OR VALUE = 'b');", target: "d", verdict: "NeverFits" },
    { expression: "'a'", outcomes: ["kept"], setup: "CREATE DOMAIN d AS text CHECK (VALUE = 'a' OR VALUE = 'b');", target: "d", verdict: "Fits" },
    { expression: "150", outcomes: ["23514"], setup: "CREATE DOMAIN p AS integer CHECK (VALUE > 0); CREATE DOMAIN d AS p CHECK (VALUE < 100);", target: "d", verdict: "NeverFits" },
    { conservative: "the check is not lowered", expression: "3", outcomes: ["kept"], setup: "CREATE DOMAIN d AS integer CHECK (VALUE % 2 = 1);", target: "d", verdict: "MayNotFit" },
    { expression: "NULL", outcomes: ["23502"], setup: "CREATE DOMAIN d AS integer NOT NULL;", target: "d DEFAULT 1", verdict: "NeverFits" },
    { expression: "NULL", outcomes: ["kept"], setup: "CREATE DOMAIN d AS integer CHECK (VALUE > 0);", target: "d", verdict: "Fits" },
    { expression: "-1", outcomes: ["23514"], setup: "CREATE DOMAIN d AS integer; ALTER DOMAIN d ADD CHECK (VALUE > 0) NOT VALID;", target: "d", verdict: "NeverFits" },
  ],
  enums: [
    { expression: "'off'", outcomes: ["kept"], target: "e", verdict: "Fits" },
    { expression: "'maybe'", outcomes: ["22P02"], target: "e", verdict: "MayNotFit" },
    { expression: "v", outcomes: ["42804"], seeds: ["'on'"], source: "text", target: "e", verdict: "MayNotFit" },
    { expression: "v::e", outcomes: ["kept", "22P02"], seeds: ["'on'", "'maybe'"], source: "text", target: "e", verdict: "Fits" },
    { expression: "v", outcomes: ["kept"], seeds: ["'on'"], source: "e", target: "text", verdict: "Fits" },
  ],
  formatting: [
    { expression: "v", outcomes: ["kept", "kept", "kept"], seeds: ["1.50", "'NaN'", "-0.00001"], source: "numeric", target: "text", verdict: "Fits" },
    { expression: "v", outcomes: ["kept", "kept"], seeds: ["true", "false"], source: "boolean", target: "text", verdict: "Fits" },
    { expression: "v", outcomes: ["kept", "22001"], seeds: ["true", "false"], source: "boolean", target: "varchar(4)", verdict: "Fits" },
    // The text follows DateStyle, and the same session reads it back.
    { expression: "v", outcomes: ["kept"], seeds: ["'2026-02-03 04:05:06.789'"], source: "timestamp", target: "text", verdict: "Fits" },
    { expression: "v", outcomes: ["kept", "22001"], seeds: ["'2026-02-03'", "'10000-01-01'"], source: "date", target: "varchar(10)", verdict: "Fits" },
    { expression: "v::text", outcomes: ["kept"], seeds: ["'2026-02-03'"], source: "date", target: "text", verdict: "Fits" },
    { expression: "v::text", outcomes: ["kept", "22001"], seeds: ["'2026-02-03 04:05:06'", "'2026-02-03 04:05:06.5'"], source: "timestamp", target: "varchar(19)", unaltered: spaceless, verdict: "MayNotFit" },
    { expression: "v", outcomes: ["kept"], seeds: ["'1 year -2 days 03:04:05'"], source: "interval", target: "text", verdict: "Fits" },
    // `extra_float_digits = 0` rounds the text of a float.
    { expression: "v", outcomes: ["kept", "kept"], second: ["changed", "kept"], seeds: ["0.30000000000000004", "1.5"], source: "double precision", target: "text", verdict: "MayNotFit" },
    { expression: "v", outcomes: ["kept"], second: ["changed"], seeds: ["123456.78"], source: "real", target: "varchar(50)", verdict: "MayNotFit" },
    { expression: "v", outcomes: ["kept"], second: ["changed"], seeds: ["'{123456.78}'"], source: "real[]", target: "text", verdict: "MayNotFit" },
    { conservative: inside, expression: "v::text", outcomes: ["kept"], seeds: ["0.30000000000000004"], source: "double precision", target: "text", verdict: "MayNotFit" },
    // A float literal is stated only with digits that every setting prints.
    { expression: "1.5", outcomes: ["kept"], target: "real", verdict: "Fits" },
    { expression: "123456.78125", outcomes: ["changed"], target: "real", verdict: "MayNotFit" },
  ],
  "fractional seconds": [
    { expression: "v", outcomes: ["kept", "changed"], seeds: ["'2026-02-03 04:05:06'", "'2026-02-03 04:05:06.123456'"], source: "timestamp(6)", target: "timestamp(0)", verdict: "MayNotFit" },
    { expression: "v", outcomes: ["kept"], seeds: ["'2026-02-03 04:05:06'"], source: "timestamp(0)", target: "timestamp(6)", verdict: "Fits" },
    { expression: "v", outcomes: ["kept", "changed"], seeds: ["'04:05:06'", "'04:05:06.123456'"], source: "time(6)", target: "time(0)", verdict: "MayNotFit" },
    { expression: "v", outcomes: ["kept"], seeds: ["'04:05:06'"], source: "time(0)", target: "time(6)", verdict: "Fits" },
    { expression: "v", outcomes: ["kept", "changed"], seeds: ["'1 day 04:05:06'", "'1 day 04:05:06.123456'"], source: "interval(6)", target: "interval(0)", verdict: "MayNotFit" },
    { expression: "v", outcomes: ["kept"], seeds: ["'1 day 04:05:06'"], source: "interval(0)", target: "interval(6)", verdict: "Fits" },
  ],
  jsonb: [
    // `jsonb` keeps the last of duplicate keys. The first row is already in the form it prints.
    { expression: "v", outcomes: ["kept", "changed"], seeds: [`'{"a": 2}'`, `'{"a": 1, "a": 2}'`], source: "json", target: "jsonb", verdict: "MayNotFit" },
  ],
  // Fills a refusal would be a false positive for, beside the values that justify the refusals.
  "legitimate fills": [
    { expression: "v", outcomes: ["kept", "kept"], seeds: ["-2147483648", "2147483647"], source: "integer", target: "double precision", verdict: "Fits" },
    { expression: "v", outcomes: ["kept", "changed"], seeds: ["9007199254740992", "9007199254740993"], source: "bigint", target: "double precision", verdict: "MayNotFit" },
    { expression: "v", outcomes: ["kept", "kept"], seeds: ["9007199254740993", "-9223372036854775808"], source: "bigint", target: "numeric", verdict: "Fits" },
    { expression: "v", outcomes: ["kept", "kept"], seeds: ["9223372036854775807", "-9223372036854775808"], source: "bigint", target: "varchar(20)", verdict: "Fits" },
    { expression: "v", outcomes: ["kept", "kept"], seeds: ["1e100", "-1e-100"], source: "numeric", target: "numeric", verdict: "Fits" },
    { expression: "100", outcomes: ["kept"], target: "integer", verdict: "Fits" },
    { expression: "1.50", outcomes: ["kept"], target: "numeric(6,2)", verdict: "Fits" },
    { conservative: unstated, expression: "1e2", outcomes: ["kept"], target: "integer", verdict: "MayNotFit" },
    { conservative: unstated, expression: "1.5", outcomes: ["kept"], target: "numeric(6,2)", verdict: "MayNotFit" },
    { conservative: unstated, expression: "-0.0", outcomes: ["kept"], target: "numeric", verdict: "MayNotFit" },
    { conservative: unstated, expression: "1e300", outcomes: ["kept"], target: "double precision", verdict: "MayNotFit" },
    { conservative: unstated, expression: "9007199254740992", outcomes: ["kept"], target: "double precision", verdict: "MayNotFit" },
    { expression: "v", outcomes: ["kept", "kept"], seeds: ["' 0012 '", "'1e2'"], source: "text", target: "text", verdict: "Fits" },
    { expression: "v", outcomes: ["kept", "kept"], seeds: ["'a '", "'A'"], source: 'text COLLATE "C"', target: 'text COLLATE "und-x-icu"', verdict: "Fits" },
    { expression: "v", outcomes: ["kept", "kept"], seeds: ["'ab '", "NULL"], source: "varchar(3) COLLATE nd", target: "varchar(3)", verdict: "Fits" },
  ],
  "loud overflows": [
    { expression: "v", outcomes: ["kept", "22003"], seeds: ["1.25", "10000.5"], source: "numeric(10,2)", target: "numeric(6,2)", verdict: "MayNotFit" },
    { expression: "v", outcomes: ["kept", "22003"], seeds: ["2", "3000000000"], source: "numeric(10,0)", target: "integer", verdict: "MayNotFit" },
  ],
  "NULL handling": [
    { expression: "v", outcomes: ["kept", "23502"], seeds: ["'a'", "NULL"], source: "text", target: required, verdict: "MayNotFit" },
    { expression: "NULL", outcomes: ["23502"], target: required, verdict: "NeverFits" },
    { expression: "coalesce(v, 'x')", outcomes: ["kept", "kept"], seeds: ["'a'", "NULL"], source: "text", target: required, verdict: "Fits" },
    { expression: "nullif(v, '')", outcomes: ["kept", "23502"], seeds: ["'a'", "''"], source: "text NOT NULL", target: required, verdict: "MayNotFit" },
    { expression: "nullif(v, '')", outcomes: ["kept", "kept"], seeds: ["''", "NULL"], source: "text", target: "text", verdict: "Fits" },
  ],
  "numeric edges": [
    { expression: "v", outcomes: ["kept", "kept"], seeds: ["-2147483648", "2147483647"], source: "integer", target: "bigint", verdict: "Fits" },
    // An assignment out of range raises.
    { expression: "v", outcomes: ["kept", "22003", "22003"], seeds: ["2147483647", "2147483648", "-9223372036854775808"], source: "bigint", target: "integer", verdict: "Fits" },
    { expression: "9223372036854775807", outcomes: ["kept"], target: "bigint", verdict: "Fits" },
    { expression: "v", outcomes: ["kept", "changed", "0A000", "0A000"], seeds: ["2", "2.5", "'NaN'", "'Infinity'"], source: "numeric", target: "integer", verdict: "MayNotFit" },
    { expression: "v", outcomes: ["kept", "changed", "22003", "kept", "22003"], seeds: ["1.25", "1.005", "10000", "'NaN'", "'Infinity'"], source: "numeric", target: "numeric(6,2)", verdict: "MayNotFit" },
    { conservative: inside, expression: "v::numeric(6,2)", outcomes: ["kept"], seeds: ["1.005"], source: "numeric", target: "numeric(6,2)", verdict: "MayNotFit" },
    { expression: "v", outcomes: ["kept", "kept", "kept"], seeds: ["'NaN'", "'Infinity'", "'-Infinity'"], source: "numeric", target: "numeric", verdict: "Fits" },
    { expression: "v", outcomes: ["kept", "changed"], seeds: ["16777216", "9007199254740993"], source: "bigint", target: "real", verdict: "MayNotFit" },
    { expression: "v", outcomes: ["changed", "kept", "kept", "kept"], seeds: ["0.30000000000000004", "'NaN'", "'Infinity'", "'-0'"], source: "double precision", target: "numeric", verdict: "MayNotFit" },
    { expression: "v", outcomes: ["kept", "kept", "kept"], seeds: ["'-0'", "'NaN'", "'Infinity'"], source: "double precision", target: "double precision", verdict: "Fits" },
    { expression: "v", outcomes: ["kept", "kept"], seeds: ["'-0'", "123456.78"], source: "real", target: "double precision", verdict: "Fits" },
    // There is no assignment cast from `integer` to `boolean`.
    { expression: "v", outcomes: ["42804"], seeds: ["1"], source: "integer", target: "boolean", verdict: "MayNotFit" },
  ],
  "temporal conversions": [
    { expression: "v", outcomes: ["changed"], seeds: ["'1 day 04:05:06'"], source: "interval", target: "time", verdict: "MayNotFit" },
    // The stored instant follows the session's TimeZone, and the same session reads it back.
    { conservative: "another session's TimeZone would store another instant", expression: "v", outcomes: ["kept"], seeds: ["'2026-02-03 04:05:06'"], source: "timestamp", target: "timestamptz", verdict: "MayNotFit" },
  ],
  "timestamp into date": [
    { expression: "v", outcomes: ["kept", "changed"], seeds: ["'2026-02-03 00:00:00'", "'2026-02-03 04:05:06'"], source: "timestamp", target: "date", verdict: "MayNotFit" },
    { expression: "v", outcomes: ["kept", "kept"], seeds: ["'2026-02-03'", "'infinity'"], source: "date", target: "timestamp", verdict: "Fits" },
  ],
  "time zones": [
    // The stored local time follows the session's TimeZone, and the same session reads it back.
    { conservative: "another session's TimeZone, or a repeated local hour, would read another instant", expression: "v", outcomes: ["kept"], seeds: ["'2026-02-03 04:05:06+00'"], source: "timestamptz", target: "timestamp", verdict: "MayNotFit" },
    // The offset is dropped. No TimeZone has +15, so reading back never restores it.
    { expression: "v", outcomes: ["changed"], seeds: ["'04:05:06+15'"], source: "timetz", target: "time", verdict: "MayNotFit" },
  ],
  uuid: [
    // There is no assignment cast from `text` to `uuid`.
    { expression: "v", outcomes: ["42804", "42804"], seeds: ["'not a uuid'", `'${uuid.toUpperCase()}'`], source: "text", target: "uuid", verdict: "MayNotFit" },
    { expression: "'not a uuid'", outcomes: ["22P02"], target: "uuid", verdict: "MayNotFit" },
    { expression: `'${uuid.toUpperCase()}'`, outcomes: ["changed"], respelled: "the same uuid, which prints in lowercase", target: "uuid", verdict: "MayNotFit" },
    { expression: `'${uuid}'`, outcomes: ["kept"], target: "uuid", verdict: "Fits" },
    // The cast rewrites a non-canonical text inside the expression, before the value that is compared.
    { expression: "v::uuid", outcomes: ["kept", "22P02"], seeds: [`'${uuid.toUpperCase()}'`, "'not a uuid'"], source: "text", target: "uuid", verdict: "Fits" },
  ],
  "varchar widening and narrowing": [
    { expression: "v", outcomes: ["kept", "kept"], seeds: [x(50), "NULL"], source: "varchar(50)", target: "varchar(255)", verdict: "Fits" },
    { expression: "v", outcomes: ["kept", "22001", "changed"], seeds: [x(50), x(51), `'a${" ".repeat(60)}'`], source: "varchar(255)", target: "varchar(50)", verdict: "MayNotFit" },
    // Excess trailing spaces are truncated without an error.
    { expression: `'a${" ".repeat(60)}'`, outcomes: ["changed"], target: "varchar(50)", verdict: "MayNotFit" },
    // Text longer than the length, by characters other than spaces, fails loudly: no guard needed.
    { expression: "CASE WHEN v > 0 THEN 'abcdefgh' ELSE 'ab' END", outcomes: ["22001", "kept"], seeds: ["1", "0"], source: "integer", target: "varchar(5)", verdict: "MayNotFit" },
    { expression: "COALESCE(v, 'abcdefgh')", outcomes: ["kept", "22001"], seeds: ["'abc'", "NULL"], source: "varchar(3)", target: "varchar(5)", verdict: "MayNotFit" },
  ],
};

const structureOf = ({ setup = "", source, target }: Case) =>
  `CREATE TYPE e AS ENUM ('on', 'off');
${setup}
CREATE TABLE t (id integer PRIMARY KEY${source ? `, v ${source}` : ""}, w ${target});`;

/** Whether the value stored in `w` is the one the expression had before the assignment. */
const comparison = async (client: Client, { target }: Case) => {
  const [row] = await values(
    client,
    `SELECT format_type(a.atttypid, -1), t.typcollation <> 0
     FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
     WHERE a.attrelid = 'before'::regclass AND a.attname = 'v'`,
  );
  const [type, collatable] = row as [string, boolean];
  const bounded = target.startsWith("character(");
  // `json` has no equality: its text is compared.
  const asText = type === "json";
  const compared = bounded ? "bpchar" : asText ? "text" : type;
  // Byte for byte, whatever the collation of either side.
  const bytes = bounded || asText || collatable ? ' COLLATE "C"' : "";
  return `SELECT (t.w::${compared})${bytes} IS NOT DISTINCT FROM (before.v::${compared})${bytes}
    FROM t JOIN before USING (id)`;
};

const sqlState = (cause: unknown): string => {
  const { code } = cause as { readonly code?: string };
  assert.ok(code, String(cause));
  return code;
};

/** The outcome of one seed row, in a transaction that is rolled back. */
const outcomeOf = async (
  client: Client,
  item: Case,
  seed: string | undefined,
  [dateStyle, intervalStyle, floatDigits]: (typeof settings)[number],
): Promise<Outcome> => {
  await client.query("BEGIN");
  try {
    await client.query(`${collation}; ${structureOf(item)}`);
    await client.query(
      seed === undefined
        ? "INSERT INTO t (id) VALUES (1)"
        : `INSERT INTO t (id, v) VALUES (1, ${seed})`,
    );
    await client.query(
      `SET LOCAL DateStyle = '${dateStyle}'; SET LOCAL IntervalStyle = '${intervalStyle}';
       SET LOCAL extra_float_digits = ${floatDigits}; SAVEPOINT seeded`,
    );
    const update = `UPDATE t SET w = ${item.expression}`;
    try {
      await client.query(`CREATE TEMP TABLE before AS SELECT id, (${item.expression}) AS v FROM t`);
    } catch (cause) {
      // The expression itself raises, so the statement does too.
      await client.query("ROLLBACK TO seeded");
      await assert.rejects(client.query(update));
      return sqlState(cause);
    }
    try {
      await client.query(update);
    } catch (cause) {
      return sqlState(cause);
    }
    const rows = await values(client, await comparison(client, item));
    assert.equal(rows.length, 1);
    return rows[0]![0] ? "kept" : "changed";
  } finally {
    await client.query("ROLLBACK");
  }
};

const check = async (client: Client, item: Case) => {
  const label = `${item.source ?? "constant"}: ${item.expression} into ${item.target}`;
  const flow = lastFlow(`${structureOf(item)}\nUPDATE t SET w = ${item.expression};`);
  const found = verdict(flow, "w");
  assert.equal(found, item.verdict, label);

  const outcomes: Outcome[][] = [];
  for (const set of settings) {
    const rows: Outcome[] = [];
    for (const seed of item.seeds ?? [undefined]) {
      rows.push(await outcomeOf(client, item, seed, set));
    }
    outcomes.push(rows);
  }
  assert.deepEqual(outcomes, [item.outcomes, item.second ?? item.outcomes], label);

  const all = outcomes.flat();
  // The fit guard hook (ADR 0049): it needs no guard only where every row is kept or fails.
  const answer = guardAnswer(flow, "w")?._tag;
  if (answer === "NoGuardNeeded") {
    assert.equal(all.includes("changed"), item.respelled !== undefined, `${label}: ${answer}`);
  } else if (answer !== undefined) {
    assert.equal(answer, "NoGuardPossible", label);
    const reason = item.unaltered ?? item.conservative;
    assert.equal(all.includes("changed"), reason === undefined, `${label}: ${answer}`);
  }
  if (found === "Fits") {
    assert.ok(!all.includes("changed"), `${label}: fits, yet a row changed`);
  } else if (found === "NeverFits") {
    assert.ok(!all.includes("kept"), `${label}: never fits, yet a row is kept`);
  } else {
    assert.equal(
      all.every((outcome) => outcome === "kept"),
      item.conservative !== undefined,
      `${label}: every row is kept exactly when the verdict is documented as conservative`,
    );
  }
};

/** `w = v` stored under two `TimeZone`s, as text read under one. */
const storedByZone = async (client: Client, source: string, target: string, seed: string) => {
  const stored: unknown[] = [];
  for (const zone of ["UTC", "Asia/Tokyo"]) {
    await client.query("BEGIN");
    await client.query(`CREATE TABLE t (v ${source}, w ${target});
      SET LOCAL TimeZone = 'UTC'; INSERT INTO t (v) VALUES (${seed});
      SET LOCAL TimeZone = '${zone}'; UPDATE t SET w = v; SET LOCAL TimeZone = 'UTC'`);
    stored.push((await values(client, "SELECT w::text FROM t"))[0]![0]);
    await client.query("ROLLBACK");
  }
  return stored;
};

export const fitDifferentialTests = (native: Native, server: NativeServer): void => {
  native("conversions the hook refuses store what the session's TimeZone says", () =>
    server.withDatabase(async (client) => {
      for (const [source, target, seed] of [
        ["timestamptz", "timestamp", "'2026-02-03 04:05:06'"],
        ["timestamp", "timestamptz", "'2026-02-03 04:05:06'"],
        ["date", "timestamptz", "'2026-02-03'"],
      ] as const) {
        const [utc, tokyo] = await storedByZone(client, source, target, seed);
        assert.notEqual(utc, tokyo, `${source} into ${target}`);
      }
      // No cast leads back from `time`, so the differential families cannot compare it.
      const [dropped] = await storedByZone(client, "timestamp", "time", "'2026-02-03 04:05:06'");
      assert.equal(dropped, "04:05:06");
    }),
  );

  for (const [family, cases] of Object.entries(families)) {
    native(`fit verdicts against the engine: ${family}`, () =>
      server.withDatabase(async (client) => {
        for (const item of cases) {
          await check(client, item);
        }
      }),
    );
  }
};
