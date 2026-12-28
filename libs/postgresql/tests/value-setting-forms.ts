// The forms of the table "Values" in `DEVELOPMENT.md` (ADR 0075 Decision 5.5): one row each, run by
// `value-settings.test.ts` over replay and by `native/session-settings.ts` over the engine.

export interface ValueSettingForm {
  readonly name: string;
  /** A `SET` that changes what `write` stores, or what the engine accepts. */
  readonly set: string;
  /** Creates the target `o (v …)` and what the write reads. */
  readonly setup: string;
  /** The same setting at its start value; absent where it has none. */
  readonly start?: string;
  /** Writes `o.v`. */
  readonly write: string;
}

const from = (
  name: string,
  set: string,
  start: string | undefined,
  source: string,
  value: string,
) =>
  ({
    name,
    set,
    ...(start === undefined ? {} : { start }),
    setup: `CREATE TABLE s (c ${source}); INSERT INTO s VALUES (${value}); CREATE TABLE o (v text);`,
    write: "INSERT INTO o (v) SELECT c FROM s",
  }) satisfies ValueSettingForm;

const input = (name: string, set: string, start: string | undefined, type: string, value: string) =>
  ({
    name,
    set,
    ...(start === undefined ? {} : { start }),
    setup: `CREATE TABLE o (v ${type});`,
    write: `INSERT INTO o (v) VALUES (${value})`,
  }) satisfies ValueSettingForm;

const german = "SET DateStyle TO German";
const dmy = "SET DateStyle TO SQL, DMY";
const isoDates = "SET DateStyle TO ISO, MDY";
const tokyo = "SET TimeZone TO 'Asia/Tokyo'";
const sqlStandard = "SET IntervalStyle TO sql_standard";
const postgresStyle = "SET IntervalStyle TO postgres";
const fewDigits = "SET extra_float_digits TO 0";
const oneDigit = "SET extra_float_digits TO 1";
const escape = "SET bytea_output TO escape";
const hex = "SET bytea_output TO hex";

/** What the engine gives follows the setting: replay gives the value no domain. */
export const dependentForms: readonly ValueSettingForm[] = [
  from("date to text", german, isoDates, "date", "'2020-01-02'"),
  from("timestamp to text", german, isoDates, "timestamp", "'2020-01-02 03:04:05'"),
  from("timestamptz to text", tokyo, undefined, "timestamptz", "'2020-01-02 03:04:05+00'"),
  from("interval to text", sqlStandard, postgresStyle, "interval", "'1 year 2 mons'"),
  from("double precision to text", fewDigits, oneDigit, "float8", "0.1::float8 + 0.2"),
  from("real to text", "SET extra_float_digits TO -3", oneDigit, "real", "1.23456"),
  from("point to text", fewDigits, oneDigit, "point", "point(0.1::float8 + 0.2, 0)"),
  from("bytea to text", escape, hex, "bytea", "'\\x61'"),
  from("daterange to text", german, isoDates, "daterange", "'[2020-01-02,2020-02-03)'"),
  from("date array to text", german, isoDates, "date[]", "'{2020-01-02}'"),
  {
    name: "domain over date to text",
    set: german,
    setup:
      "CREATE DOMAIN day AS date; CREATE TABLE s (c day); INSERT INTO s VALUES ('2020-01-02'); CREATE TABLE o (v text);",
    start: isoDates,
    write: "INSERT INTO o (v) SELECT c FROM s",
  },
  {
    name: "composite to text",
    set: german,
    setup:
      "CREATE TYPE pair AS (d date); CREATE TABLE s (c pair); INSERT INTO s VALUES (ROW('2020-01-02')); CREATE TABLE o (v text);",
    start: isoDates,
    write: "INSERT INTO o (v) SELECT c FROM s",
  },
  input("ambiguous date literal", dmy, isoDates, "date", "'01/02/2020'::date"),
  input("ambiguous typed date literal", dmy, isoDates, "date", "date '01/02/2020'"),
  {
    name: "text column to date",
    set: dmy,
    setup: "CREATE TABLE s (c text); INSERT INTO s VALUES ('01/02/2020'); CREATE TABLE o (v date);",
    start: isoDates,
    write: "INSERT INTO o (v) SELECT c::date FROM s",
  },
  input(
    "timestamptz literal without offset",
    tokyo,
    undefined,
    "timestamptz",
    "'2020-01-02 03:04:05'::timestamptz",
  ),
  input("timetz literal without offset", tokyo, undefined, "timetz", "'03:04:05'::timetz"),
  input(
    "interval literal with a leading sign",
    sqlStandard,
    postgresStyle,
    "interval",
    "'-1 2:00:00'::interval",
  ),
  input(
    "array literal with NULL",
    "SET array_nulls TO off",
    "SET array_nulls TO on",
    "text[]",
    "'{a,NULL}'::text[]",
  ),
  input(
    "xml literal",
    "SET xmloption TO document",
    "SET xmloption TO content",
    "xml",
    "'a<b/>'::xml",
  ),
  from("money to text", "SET lc_monetary TO 'ja_JP.UTF-8'", undefined, "money", "'12'::int::money"),
  {
    name: "numeric to money",
    set: "SET lc_monetary TO 'ja_JP.UTF-8'",
    setup: "CREATE TABLE s (c numeric); INSERT INTO s VALUES (1.25); CREATE TABLE o (v money);",
    write: "INSERT INTO o (v) SELECT c::money FROM s",
  },
  {
    name: "default converted at the insert",
    set: german,
    setup: "CREATE TABLE o (i int, v text DEFAULT '2020-01-02'::date::text);",
    start: isoDates,
    write: "INSERT INTO o (i) VALUES (1)",
  },
  {
    name: "default read from text at the insert",
    set: dmy,
    setup: "CREATE TABLE o (i int, v date DEFAULT '01/02/2020'::text::date);",
    start: isoDates,
    write: "INSERT INTO o (i) VALUES (1)",
  },
];

/** What the engine gives is the same under the setting: replay's flow does not change. */
export const independentForms: readonly ValueSettingForm[] = [
  input("ISO date literal", dmy, isoDates, "date", "'2020-01-02'::date"),
  input(
    "timestamptz literal with offset",
    tokyo,
    undefined,
    "timestamptz",
    "'2020-01-02 03:04:05+00'::timestamptz",
  ),
  input("interval literal", sqlStandard, postgresStyle, "interval", "'1 day'::interval"),
  input(
    "array literal without NULL",
    "SET array_nulls TO off",
    "SET array_nulls TO on",
    "text[]",
    "'{a,b}'::text[]",
  ),
  input("float literal", "SET extra_float_digits TO -15", oneDigit, "float8", "1.5"),
  input("bytea literal", escape, hex, "bytea", "'\\x61'::bytea"),
  from("time to text", german, isoDates, "time", "'03:04:05'"),
  from("numeric to text", "SET lc_numeric TO 'de_DE.UTF-8'", undefined, "numeric", "1.5"),
  from("integer to text", "SET lc_time TO 'de_DE.UTF-8'", undefined, "integer", "1"),
  {
    name: "double precision to numeric",
    set: fewDigits,
    setup:
      "CREATE TABLE s (c float8); INSERT INTO s VALUES (0.1::float8 + 0.2); CREATE TABLE o (v numeric);",
    start: oneDigit,
    write: "INSERT INTO o (v) SELECT c FROM s",
  },
];
