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

/** Probe 4: values beyond the range of `float` and `double`. */
export const realRefusals: readonly (readonly [string, string])[] = [
  ["float", "1e39"],
  ["double", "1e309"],
];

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
