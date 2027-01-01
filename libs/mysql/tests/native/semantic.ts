// Native probes 2 to 5 of ADR 0011, Decision 7: the value domains of the column types that
// `src/semantic/column-type.ts` maps. The probes run in `tests/native.test.ts`. Each value is
// stored in a one-column table of the probed type and read back as `CAST(… AS CHAR)`, so that the
// client's number conversion cannot hide it.
import type { Connection, RowDataPacket } from "mysql2/promise";

/** The integer types of probe 2, with their bit widths. */
export const integerTypes: readonly { readonly bits: number; readonly name: string }[] = [
  { bits: 8, name: "tinyint" },
  { bits: 16, name: "smallint" },
  { bits: 24, name: "mediumint" },
  { bits: 32, name: "int" },
  { bits: 64, name: "bigint" },
];

/** The inclusive bounds of a `bits`-wide integer, as exact decimal strings. */
export const integerBounds = (
  bits: number,
  unsigned: boolean,
): { readonly maximum: string; readonly minimum: string } => {
  const width = BigInt(bits);
  return unsigned
    ? { maximum: (2n ** width - 1n).toString(), minimum: "0" }
    : {
        maximum: (2n ** (width - 1n) - 1n).toString(),
        minimum: (-(2n ** (width - 1n))).toString(),
      };
};

/** The integer one step beyond `value`, as an exact decimal string. */
export const stepBeyond = (value: string, step: 1 | -1): string =>
  (BigInt(value) + BigInt(step)).toString();

/**
 * Stores `value` in a fresh one-column table of `type`, reads it back as text and drops the table.
 * A string is written quoted and a number bare: a quoted `'0'` is the YEAR 2000, not 0. A value the
 * server refuses makes the promise reject.
 */
export const store = async (
  client: Connection,
  type: string,
  value: string | number,
): Promise<string> => {
  const literal = typeof value === "number" ? String(value) : `'${value}'`;
  await client.query(`CREATE TABLE probe (v ${type})`);
  try {
    await client.query(`INSERT INTO probe (v) VALUES (${literal})`);
    const [rows] = await client.query<RowDataPacket[]>(
      "SELECT CAST(v AS CHAR) AS value FROM probe",
    );
    return String(rows[0]?.["value"]);
  } finally {
    await client.query("DROP TABLE probe");
  }
};

/** The column type of a one-column table, as `INFORMATION_SCHEMA` spells it. */
export const columnType = async (client: Connection, definition: string): Promise<string> => {
  await client.query(`CREATE TABLE probe (v ${definition})`);
  try {
    const [rows] = await client.query<RowDataPacket[]>(
      `SELECT COLUMN_TYPE AS type FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'probe' AND COLUMN_NAME = 'v'`,
    );
    return String(rows[0]?.["type"]);
  } finally {
    await client.query("DROP TABLE probe");
  }
};

/** Probe 4: `decimal(5, 2)` values that fit and values that do not. */
export const decimalFits: readonly (readonly [string, string])[] = [
  ["999.99", "999.99"],
  ["-999.99", "-999.99"],
];
export const decimalRefusals: readonly string[] = ["1000", "999.995"];

/** Probe 4: overflow and non-finite text that `float` and `double` refuse. */
export const realRefusals: readonly (readonly [string, string])[] = [
  ["float", "1e39"],
  ["double", "1e309"],
  ["float", "NaN"],
  ["float", "Infinity"],
  ["float", "-Infinity"],
  ["double", "NaN"],
  ["double", "Infinity"],
  ["double", "-Infinity"],
];

/** Probe 4b: MySQL accepts these declarations, but they store only the empty text. */
export const zeroLengthTypes = ["char(0)", "varchar(0)"] as const;

/** Probe 5: the temporal values the server accepts and refuses. */
export const timeFits: readonly (readonly [string, string])[] = [
  ["838:59:59", "838:59:59"],
  ["-01:00:00", "-01:00:00"],
];
export const yearFits: readonly (readonly [string | number, string])[] = [
  [0, "0000"],
  ["1901", "1901"],
  ["2155", "2155"],
];
export const yearRefusals: readonly string[] = ["1900"];
export const zeroDateTypes: readonly string[] = ["date", "datetime", "timestamp"];

// Native probes 6 to 13: the column facts of `src/semantic/columns.ts`.

/** What omitting a column stores, or the statement that failed. */
export type Omission =
  | { readonly stored: string | null }
  | { readonly failed: "create" | "insert" };

/**
 * Creates `probe (id int, v <definition>)`, inserts a row without `v`, reads `v` back as text and
 * drops the table. A refusal is recorded as the failing statement.
 */
export const omit = async (client: Connection, definition: string): Promise<Omission> => {
  try {
    await client.query(`CREATE TABLE probe (id int, v ${definition})`);
  } catch {
    return { failed: "create" };
  }
  try {
    await client.query("INSERT INTO probe (id) VALUES (1)");
    const [rows] = await client.query<RowDataPacket[]>(
      "SELECT CAST(v AS CHAR) AS value FROM probe",
    );
    const value = rows[0]?.["value"];
    return { stored: value === null ? null : String(value) };
  } catch {
    return { failed: "insert" };
  } finally {
    await client.query("DROP TABLE probe");
  }
};

/** Probe 6: one fitting default per row of the literal table, with the stored text. */
export const usableLiterals: readonly (readonly [string, string])[] = [
  ["tinyint NOT NULL DEFAULT -128", "-128"],
  ["tinyint unsigned NOT NULL DEFAULT 255", "255"],
  ["bigint unsigned NOT NULL DEFAULT 18446744073709551615", "18446744073709551615"],
  ["int NOT NULL DEFAULT '0'", "0"],
  ["int NOT NULL DEFAULT TRUE", "1"],
  ["int NOT NULL DEFAULT (-5)", "-5"],
  ["boolean NOT NULL DEFAULT 5", "5"],
  ["decimal(5, 2) NOT NULL DEFAULT 999.99", "999.99"],
  ["decimal(5, 2) NOT NULL DEFAULT '-999.99'", "-999.99"],
  ["float NOT NULL DEFAULT 1.5", "1.5"],
  ["double NOT NULL DEFAULT -2.5", "-2.5"],
  ["year NOT NULL DEFAULT 2155", "2155"],
  ["varchar(3) NOT NULL DEFAULT 'abc'", "abc"],
  ["char(3) CHARACTER SET ascii NOT NULL DEFAULT 'abc'", "abc"],
  ["varchar(1) CHARACTER SET utf8mb3 NOT NULL DEFAULT 'é'", "é"],
  ["varchar(1) CHARACTER SET utf8mb4 NOT NULL DEFAULT '😀'", "😀"],
  ["tinytext CHARACTER SET utf8mb4 NOT NULL DEFAULT ('😀')", "😀"],
  ["text NOT NULL DEFAULT ('abc')", "abc"],
  ["varbinary(3) NOT NULL DEFAULT 'abc'", "abc"],
  ["binary(3) NOT NULL DEFAULT 'abc'", "abc"],
  ["blob NOT NULL DEFAULT ('ab')", "ab"],
  ["enum('a', 'b') NOT NULL DEFAULT 'b'", "b"],
  ["set('a', 'b') NOT NULL DEFAULT 'a,b'", "a,b"],
  ["set('a', 'b') NOT NULL DEFAULT ''", ""],
  ["date NOT NULL DEFAULT '2024-02-29'", "2024-02-29"],
  ["datetime(3) NOT NULL DEFAULT '9999-12-31 23:59:59.123'", "9999-12-31 23:59:59.123"],
  ["timestamp NOT NULL DEFAULT '1970-01-02 00:00:00'", "1970-01-02 00:00:00"],
  ["timestamp NOT NULL DEFAULT '2038-01-18 23:59:59'", "2038-01-18 23:59:59"],
  ["time NOT NULL DEFAULT '-838:59:59'", "-838:59:59"],
];

/** Probe 6: the non-fitting counterparts, with the statement that refuses them. */
export const unusableLiterals: readonly (readonly [string, "create" | "insert"])[] = [
  ["tinyint NOT NULL DEFAULT 300", "create"],
  ["tinyint NOT NULL DEFAULT (300)", "insert"],
  ["varchar(3) NOT NULL DEFAULT 'abcd'", "create"],
  ["enum('a') NOT NULL DEFAULT 'b'", "create"],
  ["varchar(3) CHARACTER SET ascii NOT NULL DEFAULT 'é'", "create"],
  ["date NOT NULL DEFAULT '2023-02-29'", "create"],
];

/** The column type each expression-default list applies to, in probe 7. */
export const expressionDefaultTypes: Readonly<Record<string, string>> = {
  char: "char(36)",
  date: "date",
  datetime: "datetime",
  json: "json",
  time: "time",
  timestamp: "timestamp",
  varchar: "varchar(36)",
};

// Native probe 14: foreign-key eligibility, as `src/semantic/keys.ts` resolves it.

/** The second database of probe 14. Databases created in a check are dropped after it. */
const otherDatabase = "uncutsql_probe_other";

/** The parents of probe 14: a composite primary key, prefix, unique and plain indexes, a view. */
export const foreignKeyParents = `CREATE DATABASE ${otherDatabase};
CREATE TABLE p (
  a INT NOT NULL, b INT NOT NULL, c VARCHAR(20), d INT, e INT,
  PRIMARY KEY (a, b), UNIQUE KEY u_c (c(5)), UNIQUE KEY u_d (d), KEY k_e (e)
);
CREATE VIEW v AS SELECT a FROM p;
CREATE TABLE ${otherDatabase}.q (id INT PRIMARY KEY);`;

/** The child tables of probe 14, each with whether the server accepts its foreign key. */
export const foreignKeyChildren: readonly (readonly [string, boolean])[] = [
  ["CREATE TABLE c (x INT, y INT, FOREIGN KEY (x, y) REFERENCES p (b, a))", false],
  ["CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (e))", false],
  ["CREATE TABLE c (x VARCHAR(20), FOREIGN KEY (x) REFERENCES p (c))", false],
  ["CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES v (a))", false],
  ["CREATE TABLE c (x INT, y INT, FOREIGN KEY (x, y) REFERENCES p (a, b))", true],
  ["CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (d))", true],
  [`CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ${otherDatabase}.q (id))`, true],
];
