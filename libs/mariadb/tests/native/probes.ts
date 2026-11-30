// Native probes P2–P20 of ADR 0012, Decision 7. Each probe returns an observation as plain data,
// which `tests/native.test.ts` compares with the expected value recorded here, so a server change
// fails the test. The results are recorded in ADR 0012's "Probe results (DIA-11-3)" amendment.
// The SQL of P13 and P20 is copied from the MySQL package's native cases (ADR 0010 fact 5, ADR
// 0011 Decision 7); the MySQL names P13 compares with come from `@uncutsql/mysql`'s exports.
import { Effect } from "effect";
import mysql2 from "mysql2/promise";
import type { Connection, ConnectionOptions, RowDataPacket } from "mysql2/promise";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";
import { constraintNames, schema, supportIndexes, toDatabaseSchema, trivia } from "@uncutsql/mysql";

// ---------------------------------------------------------------------------
// Helpers.

/**
 * The error of a failed statement: mysql2's name below 1900, where MariaDB and MySQL share the
 * numbers, and `errno <n>` above, where mysql2's MySQL names would mislead.
 */
const errorCode = (cause: unknown): string => {
  const error = cause as { readonly code?: unknown; readonly errno?: unknown };
  return typeof error.code === "string" && typeof error.errno === "number" && error.errno < 1900
    ? error.code
    : `errno ${String(error.errno)}`;
};

const text = (value: unknown): string =>
  value === null
    ? "NULL"
    : Buffer.isBuffer(value)
      ? `0x${value.toString("hex")}`
      : value instanceof Date
        ? value.toISOString()
        : String(value);

/**
 * The outcome of one statement: the first column of its first row as text, `ok` for a statement
 * without rows, `no rows`, or `error <code>`.
 */
export const outcome = async (client: Connection, sql: string): Promise<string> => {
  try {
    const [result] = await client.query(sql);
    if (!Array.isArray(result)) {
      return "ok";
    }
    const row = result[0] as Record<string, unknown> | undefined;
    return row === undefined ? "no rows" : text(Object.values(row)[0]);
  } catch (cause) {
    return `error ${errorCode(cause)}`;
  }
};

/**
 * The outcome of each statement, run in order, keyed by the statement; a repeated statement is
 * keyed `<sql> (2)`, `<sql> (3)`, ….
 */
export const outcomes = async (
  client: Connection,
  statements: readonly string[],
): Promise<Record<string, string>> => {
  const result: Record<string, string> = {};
  for (const sql of statements) {
    let key = sql;
    for (let n = 2; key in result; n++) {
      key = `${sql} (${n})`;
    }
    result[key] = await outcome(client, sql);
  }
  return result;
};

/** The `CREATE TABLE` text `SHOW CREATE TABLE` gives, or the error. */
const showCreate = async (client: Connection, table: string): Promise<string> => {
  try {
    return (await rows(client, `SHOW CREATE TABLE \`${table}\``))[0]![1]!;
  } catch (cause) {
    return `error ${errorCode(cause)}`;
  }
};

/** The rows of `sql` with every value as text. */
const rows = async (client: Connection, sql: string): Promise<readonly string[][]> => {
  const [result] = await client.query<RowDataPacket[]>(sql);
  return result.map((row) => Object.values(row).map(text));
};

/** The rows of `sql`, each joined with spaces. */
const lines = async (client: Connection, sql: string): Promise<readonly string[]> =>
  (await rows(client, sql)).map((row) => row.join(" "));

/** Runs each statement of a `;`-separated script, one at a time. */
const runScript = async (client: Connection, script: string): Promise<void> => {
  for (const statement of script.split(";")) {
    if (statement.trim() !== "") {
      await client.query(statement);
    }
  }
};

/** The outcome of a `;`-separated script: `ok`, or the code of the first failing statement. */
const scriptOutcome = async (client: Connection, script: string): Promise<string> => {
  try {
    await runScript(client, script);
    return "ok";
  } catch (cause) {
    return `error ${errorCode(cause)}`;
  }
};

/** Drops every table and view of the current database, so the next case starts empty. */
const emptyDatabase = async (client: Connection): Promise<void> => {
  const views = await lines(
    client,
    "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.VIEWS WHERE TABLE_SCHEMA = DATABASE()",
  );
  for (const view of views) {
    await client.query(`DROP VIEW \`${view}\``);
  }
  await client.query("SET SESSION foreign_key_checks = 0");
  const tables = await lines(
    client,
    "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE()",
  );
  for (const table of tables) {
    await client.query(`DROP TABLE \`${table}\``);
  }
  await client.query("SET SESSION foreign_key_checks = 1");
};

/** The non-primary indexes of the current database: `table.index (parts)`, sorted. */
const indexes = (client: Connection): Promise<readonly string[]> =>
  lines(
    client,
    `SELECT CONCAT(TABLE_NAME, '.', INDEX_NAME, ' (',
      GROUP_CONCAT(CONCAT(COLUMN_NAME, IFNULL(CONCAT('(', SUB_PART, ')'), ''),
        IF(COLLATION = 'D', ' DESC', '')) ORDER BY SEQ_IN_INDEX SEPARATOR ', '), ')')
    FROM INFORMATION_SCHEMA.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME <> 'PRIMARY'
    GROUP BY TABLE_NAME, INDEX_NAME ORDER BY TABLE_NAME, INDEX_NAME`,
  );

/** The CHECK and FOREIGN KEY constraints of the current database: `table.name type`, sorted. */
const constraints = (client: Connection): Promise<readonly string[]> =>
  lines(
    client,
    `SELECT CONCAT(TABLE_NAME, '.', CONSTRAINT_NAME, ' ', CONSTRAINT_TYPE)
    FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND CONSTRAINT_TYPE IN ('CHECK', 'FOREIGN KEY')
    ORDER BY TABLE_NAME, CONSTRAINT_NAME`,
  );

/** The CHECK constraints of the current database: `table.name level clause`, sorted. */
const checks = (client: Connection): Promise<readonly string[]> =>
  lines(
    client,
    `SELECT CONCAT(TABLE_NAME, '.', CONSTRAINT_NAME), LEVEL, CHECK_CLAUSE
    FROM INFORMATION_SCHEMA.CHECK_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() ORDER BY TABLE_NAME, CONSTRAINT_NAME`,
  );

/** The tables and views of the current database, sorted. */
const relations = (client: Connection): Promise<readonly string[]> =>
  lines(
    client,
    `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
    WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME`,
  );

const count = async (client: Connection, sql: string): Promise<string> =>
  (await rows(client, `SELECT CAST(COUNT(*) AS CHAR) FROM (${sql}) AS q`))[0]![0]!;

// ---------------------------------------------------------------------------
// P2. The session settings of Decision 1, read back.

/** ADR 0010 Decision 7's `sql_mode`, which the MariaDB session sets too. */
export const subsetSqlMode =
  "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION";

export const sessionStatements: readonly string[] = [
  `SET SESSION sql_mode = '${subsetSqlMode}'`,
  "SET NAMES utf8mb4 COLLATE utf8mb4_uca1400_ai_ci",
  "SET SESSION foreign_key_checks = 1",
  "SET SESSION lock_wait_timeout = 5",
];

const sessionReadBack = `SELECT @@SESSION.sql_mode, @@SESSION.character_set_client,
  @@SESSION.character_set_connection, @@SESSION.character_set_results,
  @@SESSION.collation_connection, @@SESSION.foreign_key_checks, @@SESSION.lock_wait_timeout`;

export const sessionProbe = async (client: Connection) => {
  const before = (await rows(client, "SELECT @@SESSION.lock_wait_timeout"))[0]![0]!;
  for (const statement of sessionStatements) {
    await client.query(statement);
  }
  return { after: (await rows(client, sessionReadBack))[0]!, lockWaitTimeoutBefore: before };
};

export const expectedSession = {
  after: [subsetSqlMode, "utf8mb4", "utf8mb4", "utf8mb4", "utf8mb4_uca1400_ai_ci", "1", "5"],
  lockWaitTimeoutBefore: "86400",
};

// ---------------------------------------------------------------------------
// P3. Comment forms.

/** Each statement with its result: `2` when the comment's `+ 1` was executed. */
export const commentCases: Readonly<Record<string, string>> = {
  "SELECT /*+ MAX_EXECUTION_TIME(1) */ 1": "1",
  "SELECT 1 --": "1",
  "SELECT 1 --\t\n+ 1": "2",
  "SELECT 1 -- c\n+ 1": "2",
  "SELECT 1 /*! + 1 */": "2",
  // MariaDB skips the MySQL 5.7+ versions 50700–99999.
  "SELECT 1 /*!50700 + 1 */": "1",
  "SELECT 1 /*!99999 + 1 */": "1",
  // Comments do not nest: the first `*/` closes.
  "SELECT 1 /* a /* b */ + 1": "2",
  "SELECT 1 /* a /* b */ + 1 */": "error ER_PARSE_ERROR",
  "SELECT 1 /*M! + 1 */": "2",
  // Lower-case `m` is a plain comment.
  "SELECT 1 /*m! + 1 */": "1",
  "SELECT 1 /*M!100000 + 1 */": "2",
  "SELECT 1 /*M!120304 + 1 */": "2",
  "SELECT 1 /*M!120305 + 1 */": "1",
  "SELECT 1 # c\n+ 1": "2",
  "SELECT 5--1": "6",
};

// ---------------------------------------------------------------------------
// P4. Reserved-ness of every KEYWORDS word.

/** Each word of `INFORMATION_SCHEMA.KEYWORDS` that is a name, and those `CREATE TABLE` refuses. */
export const keywordProbe = async (client: Connection) => {
  const words = (await lines(client, "SELECT WORD FROM INFORMATION_SCHEMA.KEYWORDS"))
    .filter((word) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(word))
    .toSorted();
  const reserved: string[] = [];
  for (const word of words) {
    try {
      // A temporary table has the same grammar and creates no tablespace file.
      await client.query(`CREATE TEMPORARY TABLE probe (${word} INT)`);
      await client.query("DROP TEMPORARY TABLE probe");
    } catch {
      reserved.push(word);
    }
  }
  return { reserved, words: words.length };
};

/** The 247 words MariaDB 12.3.4 reserves, of 686 name-like `KEYWORDS` words. */
export const expectedKeywords = {
  reserved:
    `ADD ALL ALTER ANALYZE AND AS ASC ASENSITIVE BEFORE BETWEEN BIGINT BINARY BLOB BOTH BY CALL
    CASCADE CASE CHANGE CHAR CHARACTER CHECK COLLATE COLUMN CONDITION CONSTRAINT CONTINUE CONVERSION
    CONVERT CREATE CROSS CURRENT_DATE CURRENT_PATH CURRENT_ROLE CURRENT_TIME CURRENT_TIMESTAMP
    CURRENT_USER CURSOR DATABASES DAY_HOUR DAY_MICROSECOND DAY_MINUTE DAY_SECOND DEC DECIMAL DECLARE
    DEFAULT DELAYED DELETE DELETE_DOMAIN_ID DESC DESCRIBE DETERMINISTIC DISTINCT DISTINCTROW DIV
    DOUBLE DO_DOMAIN_IDS DROP DUAL EACH ELSE ELSEIF ENCLOSED ESCAPED EXCEPT EXISTS EXIT EXPLAIN FALSE
    FETCH FLOAT FLOAT4 FLOAT8 FOR FORCE FOREIGN FROM FULLTEXT GRANT GROUP HAVING HIGH_PRIORITY
    HOUR_MICROSECOND HOUR_MINUTE HOUR_SECOND IF IGNORE IGNORE_DOMAIN_IDS IN INDEX INFILE INNER INOUT
    INSENSITIVE INSERT INT INT1 INT2 INT3 INT4 INT8 INTEGER INTERSECT INTERVAL INTO IS ITERATE JOIN
    KEY KEYS KILL LEADING LEAVE LEFT LIKE LIMIT LINEAR LINES LOAD LOCALTIME LOCALTIMESTAMP LOCK LONG
    LONGBLOB LONGTEXT LOOP LOW_PRIORITY MASTER_DEMOTE_TO_REPLICA MASTER_DEMOTE_TO_SLAVE MATCH
    MAXVALUE MEDIUMBLOB MEDIUMINT MEDIUMTEXT MIDDLEINT MINUTE_MICROSECOND MINUTE_SECOND MOD MODIFIES
    NATURAL NOT NO_WRITE_TO_BINLOG NULL NUMERIC OFFSET ON OPTIMIZE OPTIONALLY OR ORDER OUT OUTER
    OUTFILE OVER PAGE_CHECKSUM PARSE_VCOL_EXPR PARTITION PORTION PRECISION PRIMARY PROCEDURE PURGE
    RANGE READ READS READ_WRITE REAL RECURSIVE REFERENCES REF_SYSTEM_ID REGEXP RELEASE RENAME REPEAT
    REPLACE REQUIRE RESIGNAL RESTRICT RETURN RETURNING REVOKE RIGHT RLIKE ROWS SCHEMAS
    SECOND_MICROSECOND SELECT SENSITIVE SEPARATOR SET SHOW SIGNAL SMALLINT SPATIAL SPECIFIC SQL
    SQLEXCEPTION SQLSTATE SQLWARNING SQL_AFTER_GTIDS SQL_BEFORE_GTIDS SQL_BIG_RESULT
    SQL_CALC_FOUND_ROWS SQL_SMALL_RESULT SSL STARTING STATS_AUTO_RECALC STATS_PERSISTENT
    STATS_SAMPLE_PAGES STRAIGHT_JOIN TABLE TERMINATED THEN TINYBLOB TINYINT TINYTEXT TO TRAILING
    TRIGGER TRUE UNDO UNION UNIQUE UNLOCK UNSIGNED UPDATE USAGE USE USING UTC_DATE UTC_TIME
    UTC_TIMESTAMP VALUES VARBINARY VARCHAR VARCHARACTER VARYING VECTOR WHEN WHERE WHILE WITH WRITE
    XOR YEAR_MONTH ZEROFILL`
      .trim()
      .split(/\s+/),
  words: 686,
};

// ---------------------------------------------------------------------------
// P5. Strings, double quotes, names and numbers under the default mode.

export const lexicalCases: Readonly<Record<string, string>> = {
  "CREATE TABLE `é` (`ü` INT)": "ok",
  "CREATE TABLE `t😀` (a INT)": "error ER_INVALID_CHARACTER_STRING",
  "CREATE TABLE $t ($c INT)": "ok",
  "CREATE TABLE 1abc (2c INT)": "ok",
  "CREATE TABLE é2 (ü INT)": "ok",
  "CREATE TABLE t😀 (a INT)": "error ER_INVALID_CHARACTER_STRING",
  "SELECT .5": "0.5",
  "SELECT 'a' 'b'": "ab",
  "SELECT 'it''s'": "it's",
  "SELECT \"a\" = 'a'": "1",
  'SELECT "abc"': "abc",
  "SELECT 0x41": "0x41",
  "SELECT 1.": "1",
  "SELECT 1.5E-3": "0.0015",
  "SELECT 1abc": "error ER_BAD_FIELD_ERROR",
  "SELECT 1e3": "1000",
  // ADR 0009 Decision 3's escapes: \% and \_ keep their backslash, \x decodes to x.
  "SELECT HEX('\\0\\'\\\"\\b\\n\\r\\t\\Z\\\\\\%\\_\\x')": "002722080A0D091A5C5C255C5F78",
};

// ---------------------------------------------------------------------------
// P6. COLUMN_TYPE of each type of the closed list.

/** Each declaration with its `COLUMN_TYPE / DATA_TYPE`: integers and `year` carry widths. */
export const columnTypes: Readonly<Record<string, string>> = {
  bigint: "bigint(20) / bigint",
  "bigint unsigned": "bigint(20) unsigned / bigint",
  binary: "binary(1) / binary",
  blob: "blob / blob",
  boolean: "tinyint(1) / tinyint",
  char: "char(1) / char",
  "char(3)": "char(3) / char",
  date: "date / date",
  datetime: "datetime / datetime",
  "datetime(6)": "datetime(6) / datetime",
  decimal: "decimal(10,0) / decimal",
  "decimal(5,2)": "decimal(5,2) / decimal",
  double: "double / double",
  "enum('a','b')": "enum('a','b') / enum",
  float: "float / float",
  int: "int(11) / int",
  "int unsigned": "int(10) unsigned / int",
  json: "longtext / longtext",
  longblob: "longblob / longblob",
  longtext: "longtext / longtext",
  mediumblob: "mediumblob / mediumblob",
  mediumint: "mediumint(9) / mediumint",
  "mediumint unsigned": "mediumint(8) unsigned / mediumint",
  mediumtext: "mediumtext / mediumtext",
  "set('a','b')": "set('a','b') / set",
  smallint: "smallint(6) / smallint",
  "smallint unsigned": "smallint(5) unsigned / smallint",
  text: "text / text",
  time: "time / time",
  "time(3)": "time(3) / time",
  timestamp: "timestamp / timestamp",
  tinyblob: "tinyblob / tinyblob",
  tinyint: "tinyint(4) / tinyint",
  "tinyint unsigned": "tinyint(3) unsigned / tinyint",
  tinytext: "tinytext / tinytext",
  "varbinary(10)": "varbinary(10) / varbinary",
  "varchar(10)": "varchar(10) / varchar",
  year: "year(4) / year",
};

/** `COLUMN_TYPE` and `DATA_TYPE` of a one-column table per declaration. */
export const columnTypeProbe = async (client: Connection) => {
  const result: Record<string, string> = {};
  for (const declaration of Object.keys(columnTypes)) {
    await client.query(`CREATE TABLE probe (v ${declaration})`);
    result[declaration] = (
      await rows(
        client,
        `SELECT COLUMN_TYPE, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'probe'`,
      )
    )[0]!.join(" / ");
    await client.query("DROP TABLE probe");
  }
  return result;
};

// ---------------------------------------------------------------------------
// P7. The cast types of the subset.

/**
 * Each cast type with `<SELECT CAST('2024-01-02 12.5' AS type) as text> | <generated column>`.
 * `FLOAT(p)`, `REAL`, `JSON` and `YEAR` are parse errors in both places.
 */
export const castTypes: Readonly<Record<string, string>> = {
  BINARY: "2024-01-02 12.5 | ok",
  "BINARY(2)": "20 | ok",
  CHAR: "2024-01-02 12.5 | ok",
  "CHAR(2)": "20 | ok",
  DATE: "2024-01-02 | ok",
  DATETIME: "2024-01-02 12:05:00 | ok",
  "DATETIME(3)": "2024-01-02 12:05:00.000 | ok",
  DECIMAL: "2024 | ok",
  "DECIMAL(5, 2)": "999.99 | ok",
  "DECIMAL(5)": "2024 | ok",
  DOUBLE: "2024 | ok",
  FLOAT: "2024 | ok",
  "FLOAT(10)": "error ER_PARSE_ERROR | error ER_PARSE_ERROR",
  "FLOAT(30)": "error ER_PARSE_ERROR | error ER_PARSE_ERROR",
  JSON: "error ER_PARSE_ERROR | error ER_PARSE_ERROR",
  REAL: "error ER_PARSE_ERROR | error ER_PARSE_ERROR",
  SIGNED: "2024 | ok",
  "SIGNED INT": "2024 | ok",
  "SIGNED INTEGER": "2024 | ok",
  TIME: "12:05:00 | ok",
  "TIME(3)": "12:05:00.000 | ok",
  UNSIGNED: "2024 | ok",
  "UNSIGNED INTEGER": "2024 | ok",
  YEAR: "error ER_PARSE_ERROR | error ER_PARSE_ERROR",
};

/** Each cast in a `SELECT` and in a generated column. */
export const castProbe = async (client: Connection) => {
  const result: Record<string, string> = {};
  for (const type of Object.keys(castTypes)) {
    const select = await outcome(client, `SELECT CAST(CAST('2024-01-02 12.5' AS ${type}) AS CHAR)`);
    const column = await outcome(
      client,
      `CREATE TABLE probe (x VARCHAR(30), v TEXT AS (CAST(x AS ${type})) VIRTUAL)`,
    );
    if (column === "ok") {
      await client.query("DROP TABLE probe");
    }
    result[type] = `${select} | ${column}`;
  }
  return result;
};

// ---------------------------------------------------------------------------
// P8. Operator precedence on ADR 0009's levels, and the set operators.

/**
 * Each expression with its value. Each case tells ADR 0009 Decision 4's grouping from the
 * alternative, and the value is the one that grouping gives.
 */
export const precedenceCases: Readonly<Record<string, string>> = {
  "SELECT - 2 * 3": "-6",
  "SELECT ! 0": "1",
  "SELECT '{\"a\": 1}' -> '$.a'": "error ER_PARSE_ERROR",
  // COLLATE binds to the operand.
  "SELECT 'a' = 'A' COLLATE utf8mb4_bin": "0",
  "SELECT 'a' || 'b'": "0",
  "SELECT 'a' COLLATE utf8mb4_bin = 'A'": "0",
  "SELECT 'a' NOT LIKE 'A' COLLATE utf8mb4_bin": "1",
  "SELECT 0 AND 1 XOR 1": "1",
  "SELECT 1 && 0": "0",
  // Row 6: `||` and `&&` are OR and AND under the default mode; no JSON arrows.
  "SELECT 1 || 0": "1",
  "SELECT 10 - 2 - 3": "5",
  "SELECT 1 BETWEEN 0 AND 2 AND 0": "0",
  "SELECT 1 OR 1 XOR 1": "1",
  "SELECT 1 XOR 1 AND 0": "1",
  // XOR between AND and OR.
  "SELECT 1 XOR 1 OR 1": "1",
  "SELECT 2 + 3 * 4": "14",
  // (2 = 0) IS NOT TRUE.
  "SELECT 2 = 0 IS NOT TRUE": "1",
  "SELECT 3 IN (1, 2) = 0": "1",
  "SELECT 7 DIV 2 * 2": "6",
  "SELECT 7 MOD 4 * 2": "6",
  // NOT (0 BETWEEN 0 AND 1).
  "SELECT NOT 0 BETWEEN 0 AND 1": "0",
  "SELECT NOT 1 = 2": "1",
  "SELECT NOT 1 AND 0": "0",
  // NOT (NULL IS NULL).
  "SELECT NOT NULL IS NULL": "0",
  // (NULL = 1) IS NULL.
  "SELECT NULL = 1 IS NULL": "1",
  "SELECT NULL IS NULL = 1": "1",
};

/** Each query with its row count: INTERSECT binds tighter, and the ALL forms keep duplicates. */
export const setOperationCases: Readonly<Record<string, string>> = {
  "(SELECT 1 UNION ALL SELECT 1) INTERSECT ALL (SELECT 1 UNION ALL SELECT 1)": "2",
  "SELECT * FROM (SELECT 1 AS a UNION ALL SELECT 2 UNION ALL SELECT 3) AS r ORDER BY a LIMIT 1, 1":
    "1",
  "SELECT * FROM (SELECT 1 AS a UNION ALL SELECT 2 UNION ALL SELECT 3) AS r ORDER BY a LIMIT 2 OFFSET 1":
    "2",
  "SELECT 1 EXCEPT DISTINCT SELECT 2": "1",
  "SELECT 1 EXCEPT SELECT 1": "0",
  "SELECT 1 INTERSECT SELECT 1": "1",
  "SELECT 1 UNION ALL SELECT 1": "2",
  "SELECT 1 UNION ALL SELECT 1 EXCEPT ALL SELECT 1": "1",
  "SELECT 1 UNION ALL SELECT 2 INTERSECT SELECT 3": "1",
  "SELECT 1 UNION DISTINCT SELECT 1": "1",
  "SELECT 1 UNION SELECT 1": "1",
};

/** The row count of each set operation, or its error. */
export const setOperationProbe = async (client: Connection) => {
  const result: Record<string, string> = {};
  for (const sql of Object.keys(setOperationCases)) {
    try {
      result[sql] = await count(client, sql);
    } catch (cause) {
      result[sql] = `error ${errorCode(cause)}`;
    }
  }
  return result;
};

// ---------------------------------------------------------------------------
// P9. Charsets and collations.

export const subsetCharsets: readonly string[] = ["ascii", "latin1", "utf8mb3", "utf8mb4"];

export const charsetProbe = async (client: Connection) => {
  const list = subsetCharsets.map((name) => `'${name}'`).join(", ");
  const characterSets = await lines(
    client,
    `SELECT CHARACTER_SET_NAME, DEFAULT_COLLATE_NAME, CAST(MAXLEN AS CHAR)
    FROM INFORMATION_SCHEMA.CHARACTER_SETS WHERE CHARACTER_SET_NAME IN (${list})
    ORDER BY CHARACTER_SET_NAME`,
  );
  const collationCounts = await lines(
    client,
    `SELECT CHARACTER_SET_NAME, CAST(COUNT(*) AS CHAR) FROM INFORMATION_SCHEMA.COLLATIONS
    WHERE CHARACTER_SET_NAME IN (${list}) GROUP BY CHARACTER_SET_NAME ORDER BY CHARACTER_SET_NAME`,
  );
  const defaults = await lines(
    client,
    `SELECT COLLATION_NAME FROM INFORMATION_SCHEMA.COLLATIONS
    WHERE CHARACTER_SET_NAME IN (${list}) AND IS_DEFAULT = 'Yes' ORDER BY COLLATION_NAME`,
  );
  const applicability = await lines(
    client,
    `SELECT FULL_COLLATION_NAME, COLLATION_NAME, CAST(ID AS CHAR), IS_DEFAULT
    FROM INFORMATION_SCHEMA.COLLATION_CHARACTER_SET_APPLICABILITY
    WHERE FULL_COLLATION_NAME IN ('utf8mb4_0900_ai_ci', 'utf8mb4_0900_bin',
      'utf8mb4_uca1400_ai_ci', 'utf8mb4_uca1400_nopad_ai_ci', 'utf8mb3_general_ci')
    ORDER BY FULL_COLLATION_NAME`,
  );
  const named0900 = await lines(
    client,
    `SELECT CAST(COUNT(*) AS CHAR) FROM INFORMATION_SCHEMA.COLLATIONS
    WHERE COLLATION_NAME LIKE '%0900%'`,
  );
  const declarations = [
    "CREATE DATABASE uncutsql_probe_bin CHARACTER SET utf8mb4 COLLATE utf8mb4_bin",
    "CREATE DATABASE uncutsql_probe_cs CHARACTER SET utf8mb4",
    "CREATE DATABASE uncutsql_probe_alias COLLATE utf8mb4_0900_ai_ci",
    "CREATE TABLE uncutsql_probe_bin.t1 (a VARCHAR(5))",
    "CREATE TABLE uncutsql_probe_bin.t2 (a VARCHAR(5)) CHARACTER SET utf8mb4",
    "CREATE TABLE uncutsql_probe_bin.t3 (a VARCHAR(5) CHARACTER SET utf8mb4) COLLATE utf8mb4_bin",
    "CREATE TABLE uncutsql_probe_bin.t4 (a VARCHAR(5) CHARACTER SET latin1)",
    "CREATE TABLE uncutsql_probe_bin.t5 (a VARCHAR(5)) CHARACTER SET latin1",
    "CREATE TABLE uncutsql_probe_bin.t6 (a VARCHAR(5) COLLATE utf8mb4_0900_ai_ci) COLLATE utf8mb4_0900_as_cs",
    "CREATE TABLE uncutsql_probe_bin.t7 (a VARCHAR(5) CHARACTER SET utf8mb3, b VARCHAR(5) CHARACTER SET utf8)",
    "CREATE TABLE uncutsql_probe_bin.t8 (a VARCHAR(5)) COLLATE utf8mb4_unicode_ci",
  ];
  for (const statement of declarations) {
    await client.query(statement);
  }
  const schemata = await lines(
    client,
    `SELECT SCHEMA_NAME, DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME
    FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME LIKE 'uncutsql\\_probe\\_%'
    ORDER BY SCHEMA_NAME`,
  );
  const tables = await lines(
    client,
    `SELECT TABLE_NAME, TABLE_COLLATION FROM INFORMATION_SCHEMA.TABLES
    WHERE TABLE_SCHEMA = 'uncutsql_probe_bin' ORDER BY TABLE_NAME`,
  );
  const columns = await lines(
    client,
    `SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME), CHARACTER_SET_NAME, COLLATION_NAME
    FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'uncutsql_probe_bin'
    ORDER BY TABLE_NAME, COLUMN_NAME`,
  );
  const names = await outcomes(client, [
    "SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci",
    "SELECT @@collation_connection",
    "SELECT COLLATION('a' COLLATE utf8mb4_0900_ai_ci)",
    "SET NAMES utf8mb4 COLLATE utf8mb4_uca1400_ai_ci",
  ]);
  return {
    applicability,
    characterSets,
    collationCounts,
    columns,
    defaults,
    named0900,
    names,
    schemata,
    tables,
  };
};

/**
 * The utf8 defaults come from `character_set_collations`; a `0900` alias is reported under its own
 * name; and a charset without `COLLATE` takes that charset's default, not the enclosing one.
 */
export const expectedCharsets = {
  applicability: [
    "utf8mb3_general_ci utf8mb3_general_ci 33 ",
    "utf8mb4_0900_ai_ci utf8mb4_0900_ai_ci 255 ",
    "utf8mb4_0900_bin utf8mb4_0900_bin 309 ",
    "utf8mb4_uca1400_ai_ci uca1400_ai_ci 2304 Yes",
    "utf8mb4_uca1400_nopad_ai_ci uca1400_nopad_ai_ci 2308 ",
  ],
  characterSets: [
    "ascii ascii_general_ci 1",
    "latin1 latin1_swedish_ci 1",
    "utf8mb3 utf8mb3_uca1400_ai_ci 3",
    "utf8mb4 utf8mb4_uca1400_ai_ci 4",
  ],
  collationCounts: ["ascii 4", "latin1 10", "utf8mb3 35", "utf8mb4 78"],
  columns: [
    "t1.a utf8mb4 utf8mb4_bin",
    "t2.a utf8mb4 utf8mb4_uca1400_ai_ci",
    "t3.a utf8mb4 utf8mb4_uca1400_ai_ci",
    "t4.a latin1 latin1_swedish_ci",
    "t5.a latin1 latin1_swedish_ci",
    "t6.a utf8mb4 utf8mb4_0900_ai_ci",
    "t7.a utf8mb3 utf8mb3_uca1400_ai_ci",
    "t7.b utf8mb3 utf8mb3_uca1400_ai_ci",
    "t8.a utf8mb4 utf8mb4_unicode_ci",
  ],
  defaults: ["ascii_general_ci", "latin1_swedish_ci"],
  named0900: ["44"],
  names: {
    "SELECT @@collation_connection": "utf8mb4_0900_ai_ci",
    "SELECT COLLATION('a' COLLATE utf8mb4_0900_ai_ci)": "utf8mb4_0900_ai_ci",
    "SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci": "ok",
    "SET NAMES utf8mb4 COLLATE utf8mb4_uca1400_ai_ci": "ok",
  },
  schemata: [
    "uncutsql_probe_alias utf8mb4 utf8mb4_0900_ai_ci",
    "uncutsql_probe_bin utf8mb4 utf8mb4_bin",
    "uncutsql_probe_cs utf8mb4 utf8mb4_uca1400_ai_ci",
  ],
  tables: [
    "t1 utf8mb4_bin",
    "t2 utf8mb4_uca1400_ai_ci",
    "t3 utf8mb4_bin",
    "t4 utf8mb4_bin",
    "t5 latin1_swedish_ci",
    "t6 utf8mb4_0900_as_cs",
    "t7 utf8mb4_bin",
    "t8 utf8mb4_unicode_ci",
  ],
};

// ---------------------------------------------------------------------------
// P10. Inline REFERENCES.

export const inlineReferencesProbe = async (client: Connection) => {
  await runScript(
    client,
    "CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE c (a INT REFERENCES p (id))",
  );
  return {
    constraints: await constraints(client),
    indexes: await indexes(client),
    insert: await outcome(client, "INSERT INTO c VALUES (1)"),
  };
};

/** MariaDB creates and enforces an inline REFERENCES, which MySQL 8.4 ignores. */
export const expectedInlineReferences = {
  constraints: ["c.1 FOREIGN KEY"],
  indexes: ["c.a (a)"],
  insert: "error ER_NO_REFERENCED_ROW_2",
};

// ---------------------------------------------------------------------------
// P11. Generated columns: NOT NULL, DEFAULT, PERSISTENT and the storage conversions.

export const generatedDefinitions: readonly string[] = [
  "CREATE TABLE probe (x INT, v INT AS (x + 1) VIRTUAL NOT NULL)",
  "CREATE TABLE probe (x INT, v INT AS (x + 1) STORED NOT NULL)",
  "CREATE TABLE probe (x INT, v INT AS (x + 1) VIRTUAL DEFAULT 1)",
  "CREATE TABLE probe (x INT, v INT DEFAULT 1 AS (x + 1) STORED)",
  "CREATE TABLE probe (x INT, v INT NOT NULL AS (x + 1) STORED)",
  "CREATE TABLE probe (x INT, v INT AS (x + 1) STORED NULL)",
  "CREATE TABLE probe (x INT, v INT AS (x + 1) STORED UNIQUE)",
  "CREATE TABLE probe (x INT, v INT AS (x + 1) STORED PRIMARY KEY)",
  "CREATE TABLE probe (x INT, v INT AS (x + 1) VIRTUAL CHECK (v > 0))",
  "CREATE TABLE probe (x INT, v INT GENERATED ALWAYS AS (x + 1) STORED)",
  "CREATE TABLE probe (x INT, v INT AS (x + 1) PERSISTENT)",
  "CREATE TABLE probe (x INT, v INT AS (x + 1))",
];

/** `from → to` storage conversions of a column of a nonempty table. */
export const generatedConversions: Readonly<Record<string, readonly [string, string]>> = {
  "plain → STORED": ["v INT", "v INT AS (x + 1) STORED"],
  "plain → VIRTUAL": ["v INT", "v INT AS (x + 1) VIRTUAL"],
  "STORED → plain": ["v INT AS (x + 1) STORED", "v INT"],
  "STORED → VIRTUAL": ["v INT AS (x + 1) STORED", "v INT AS (x + 1) VIRTUAL"],
  "VIRTUAL → plain": ["v INT AS (x + 1) VIRTUAL", "v INT"],
  "VIRTUAL → STORED": ["v INT AS (x + 1) VIRTUAL", "v INT AS (x + 1) STORED"],
};

export const generatedProbe = async (client: Connection) => {
  const definitions: Record<string, string> = {};
  for (const sql of generatedDefinitions) {
    const result = await outcome(client, sql);
    definitions[sql] =
      result === "ok"
        ? (
            await rows(
              client,
              `SELECT IS_NULLABLE, EXTRA, IS_GENERATED FROM INFORMATION_SCHEMA.COLUMNS
              WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'probe' AND COLUMN_NAME = 'v'`,
            )
          )[0]!.join(" / ")
        : result;
    if (result === "ok") {
      await client.query("DROP TABLE probe");
    }
  }
  const conversions: Record<string, string> = {};
  for (const [name, [from, to]] of Object.entries(generatedConversions)) {
    await client.query(`CREATE TABLE probe (x INT, ${from})`);
    await client.query("INSERT INTO probe (x) VALUES (1)");
    conversions[name] = await outcome(client, `ALTER TABLE probe MODIFY ${to}`);
    await client.query("DROP TABLE probe");
  }
  return { conversions, definitions };
};

/**
 * A generated column takes no NULL, NOT NULL, DEFAULT or PRIMARY KEY attribute, and reads back as
 * nullable. Errno 1907 is ER_UNSUPPORTED_ACTION_ON_GENERATED_COLUMN.
 */
export const expectedGenerated = {
  conversions: {
    "plain → STORED": "ok",
    "plain → VIRTUAL": "error errno 1907",
    "STORED → plain": "ok",
    "STORED → VIRTUAL": "error errno 1907",
    "VIRTUAL → plain": "error errno 1907",
    "VIRTUAL → STORED": "error errno 1907",
  },
  definitions: {
    "CREATE TABLE probe (x INT, v INT AS (x + 1))": "YES / VIRTUAL GENERATED / ALWAYS",
    "CREATE TABLE probe (x INT, v INT AS (x + 1) PERSISTENT)": "YES / STORED GENERATED / ALWAYS",
    "CREATE TABLE probe (x INT, v INT AS (x + 1) STORED NOT NULL)": "error ER_PARSE_ERROR",
    "CREATE TABLE probe (x INT, v INT AS (x + 1) STORED NULL)": "error ER_PARSE_ERROR",
    "CREATE TABLE probe (x INT, v INT AS (x + 1) STORED PRIMARY KEY)": "error ER_PARSE_ERROR",
    "CREATE TABLE probe (x INT, v INT AS (x + 1) STORED UNIQUE)": "YES / STORED GENERATED / ALWAYS",
    "CREATE TABLE probe (x INT, v INT AS (x + 1) VIRTUAL CHECK (v > 0))":
      "YES / VIRTUAL GENERATED / ALWAYS",
    "CREATE TABLE probe (x INT, v INT AS (x + 1) VIRTUAL DEFAULT 1)": "error ER_PARSE_ERROR",
    "CREATE TABLE probe (x INT, v INT AS (x + 1) VIRTUAL NOT NULL)": "error ER_PARSE_ERROR",
    "CREATE TABLE probe (x INT, v INT DEFAULT 1 AS (x + 1) STORED)": "error ER_PARSE_ERROR",
    "CREATE TABLE probe (x INT, v INT GENERATED ALWAYS AS (x + 1) STORED)":
      "YES / STORED GENERATED / ALWAYS",
    "CREATE TABLE probe (x INT, v INT NOT NULL AS (x + 1) STORED)": "error ER_PARSE_ERROR",
  },
};

// ---------------------------------------------------------------------------
// P12. Derived CHECK names, duplicate names across tables, and the JSON implicit check.

export const checkNameProbe = async (client: Connection) => {
  const forms = await outcomes(client, [
    `CREATE TABLE ck (a INT CHECK (a > 0), b INT CHECK (b > 0), CHECK (a < b),
      CONSTRAINT other CHECK (a <> 5), CHECK (a <> 7))`,
    "CREATE TABLE named (b INT CONSTRAINT named CHECK (b > 0))",
    "CREATE TABLE twice (b INT CHECK (b > 0) CHECK (b < 9))",
    "CREATE TABLE ck2 (a INT, CHECK (a > 0))",
    "CREATE TABLE d (a INT, CHECK (a > 1), CHECK (a > 2), CHECK (a > 3), CHECK (a > 4))",
  ]);
  const created = await checks(client);
  const altered = await outcomes(client, [
    "ALTER TABLE ck2 ADD CHECK (a < 100)",
    "ALTER TABLE d DROP CONSTRAINT CONSTRAINT_1",
    "ALTER TABLE d ADD CHECK (a > 5)",
    "ALTER TABLE ck2 ADD CONSTRAINT CONSTRAINT_9 CHECK (a < 50)",
    "ALTER TABLE ck2 ADD CHECK (a < 60)",
    "ALTER TABLE ck2 MODIFY a INT CHECK (a <> 3)",
    "ALTER TABLE ck2 ADD COLUMN e INT CHECK (e > 0)",
  ]);
  const afterAlter = await checks(client);
  await emptyDatabase(client);
  const long = `t${"x".repeat(62)}`;
  const scope = await outcomes(client, [
    "CREATE TABLE t1 (a INT, CONSTRAINT same CHECK (a > 0))",
    "CREATE TABLE t2 (a INT, CONSTRAINT same CHECK (a > 0))",
    "CREATE TABLE t3 (a INT, CONSTRAINT dup CHECK (a > 0), CONSTRAINT dup CHECK (a < 9))",
    "CREATE TABLE t5 (a INT CHECK (a > 0), CONSTRAINT a CHECK (a < 9))",
    "CREATE TABLE p (id INT PRIMARY KEY)",
    "CREATE TABLE f1 (a INT, CONSTRAINT fk FOREIGN KEY (a) REFERENCES p (id))",
    "CREATE TABLE f2 (a INT, CONSTRAINT fk FOREIGN KEY (a) REFERENCES p (id))",
    "CREATE TABLE f3 (a INT, CONSTRAINT same FOREIGN KEY (a) REFERENCES p (id))",
    "CREATE TABLE f5 (a INT, CONSTRAINT x CHECK (a > 0), CONSTRAINT x FOREIGN KEY (a) REFERENCES p (id))",
    `CREATE TABLE ${long} (a INT, CHECK (a > 0), FOREIGN KEY (a) REFERENCES p (id))`,
    `CREATE TABLE f4 (a INT, b INT, c INT, d INT, FOREIGN KEY (a) REFERENCES p (id),
      CONSTRAINT named FOREIGN KEY (b) REFERENCES p (id), FOREIGN KEY (c) REFERENCES p (id),
      FOREIGN KEY (d) REFERENCES p (id))`,
    "ALTER TABLE f4 ADD FOREIGN KEY (a) REFERENCES p (id)",
    "ALTER TABLE f4 DROP FOREIGN KEY `1`",
    "ALTER TABLE f4 ADD FOREIGN KEY (b) REFERENCES p (id)",
    "ALTER TABLE f4 ADD FOREIGN KEY fi (c) REFERENCES p (id)",
    `CREATE TABLE f6 (a INT, b INT, CONSTRAINT \`1\` FOREIGN KEY (a) REFERENCES p (id),
      FOREIGN KEY (b) REFERENCES p (id))`,
    `CREATE TABLE f7 (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id),
      CONSTRAINT \`2\` FOREIGN KEY (b) REFERENCES p (id))`,
    `CREATE TABLE f8 (a INT, b INT, CONSTRAINT \`2\` FOREIGN KEY (a) REFERENCES p (id),
      FOREIGN KEY (b) REFERENCES p (id))`,
    `CREATE TABLE f9 (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id),
      CONSTRAINT \`1\` FOREIGN KEY (b) REFERENCES p (id))`,
  ]);
  const scoped = await constraints(client);
  const f4 = await showCreate(client, "f4");
  await emptyDatabase(client);
  await client.query("CREATE TABLE j (doc JSON, other JSON CHECK (other <> '[]'))");
  const json = {
    checks: await checks(client),
    column: await lines(
      client,
      `SELECT COLUMN_NAME, COLUMN_TYPE, COLLATION_NAME FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'j' ORDER BY ORDINAL_POSITION`,
    ),
    insert: await outcome(client, "INSERT INTO j (doc) VALUES ('{')"),
  };
  return { afterAlter, altered, created, f4, forms, json, scope, scoped };
};

const ok = (statements: readonly string[]): Record<string, string> =>
  Object.fromEntries(statements.map((sql) => [sql, "ok"]));

/**
 * A column-level CHECK is named after its column and takes no CONSTRAINT name; a table-level one
 * is `CONSTRAINT_<n>`, the lowest free number. Unnamed foreign keys take their `index_name`, else
 * a number: 1, 2, … in a CREATE TABLE, and the highest plus one in an ALTER TABLE. CHECK and
 * foreign-key names share one scope per table. Errno 4025 is ER_CONSTRAINT_FAILED.
 */
export const expectedCheckNames = {
  afterAlter: [
    "ck.a Column `a` > 0",
    "ck.b Column `b` > 0",
    "ck.CONSTRAINT_1 Table `a` < `b`",
    "ck.CONSTRAINT_2 Table `a` <> 7",
    "ck.other Table `a` <> 5",
    "ck2.a Column `a` <> 3",
    "ck2.CONSTRAINT_1 Table `a` > 0",
    "ck2.CONSTRAINT_2 Table `a` < 100",
    "ck2.CONSTRAINT_3 Table `a` < 60",
    "ck2.CONSTRAINT_9 Table `a` < 50",
    "ck2.e Column `e` > 0",
    "d.CONSTRAINT_1 Table `a` > 5",
    "d.CONSTRAINT_2 Table `a` > 2",
    "d.CONSTRAINT_3 Table `a` > 3",
    "d.CONSTRAINT_4 Table `a` > 4",
  ],
  altered: ok([
    "ALTER TABLE ck2 ADD CHECK (a < 100)",
    "ALTER TABLE d DROP CONSTRAINT CONSTRAINT_1",
    "ALTER TABLE d ADD CHECK (a > 5)",
    "ALTER TABLE ck2 ADD CONSTRAINT CONSTRAINT_9 CHECK (a < 50)",
    "ALTER TABLE ck2 ADD CHECK (a < 60)",
    "ALTER TABLE ck2 MODIFY a INT CHECK (a <> 3)",
    "ALTER TABLE ck2 ADD COLUMN e INT CHECK (e > 0)",
  ]),
  created: [
    "ck.a Column `a` > 0",
    "ck.b Column `b` > 0",
    "ck.CONSTRAINT_1 Table `a` < `b`",
    "ck.CONSTRAINT_2 Table `a` <> 7",
    "ck.other Table `a` <> 5",
    "ck2.CONSTRAINT_1 Table `a` > 0",
    "d.CONSTRAINT_1 Table `a` > 1",
    "d.CONSTRAINT_2 Table `a` > 2",
    "d.CONSTRAINT_3 Table `a` > 3",
    "d.CONSTRAINT_4 Table `a` > 4",
  ],
  f4: [
    "CREATE TABLE `f4` (",
    "  `a` int(11) DEFAULT NULL,",
    "  `b` int(11) DEFAULT NULL,",
    "  `c` int(11) DEFAULT NULL,",
    "  `d` int(11) DEFAULT NULL,",
    "  KEY `d` (`d`),",
    "  KEY `a` (`a`),",
    "  KEY `b` (`b`),",
    "  KEY `fi` (`c`),",
    "  CONSTRAINT `2` FOREIGN KEY (`c`) REFERENCES `p` (`id`),",
    "  CONSTRAINT `3` FOREIGN KEY (`d`) REFERENCES `p` (`id`),",
    "  CONSTRAINT `4` FOREIGN KEY (`a`) REFERENCES `p` (`id`),",
    "  CONSTRAINT `5` FOREIGN KEY (`b`) REFERENCES `p` (`id`),",
    "  CONSTRAINT `fi` FOREIGN KEY (`c`) REFERENCES `p` (`id`),",
    "  CONSTRAINT `named` FOREIGN KEY (`b`) REFERENCES `p` (`id`)",
    ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci",
  ].join("\n"),
  forms: {
    [`CREATE TABLE ck (a INT CHECK (a > 0), b INT CHECK (b > 0), CHECK (a < b),
      CONSTRAINT other CHECK (a <> 5), CHECK (a <> 7))`]: "ok",
    "CREATE TABLE ck2 (a INT, CHECK (a > 0))": "ok",
    "CREATE TABLE d (a INT, CHECK (a > 1), CHECK (a > 2), CHECK (a > 3), CHECK (a > 4))": "ok",
    "CREATE TABLE named (b INT CONSTRAINT named CHECK (b > 0))": "error ER_PARSE_ERROR",
    "CREATE TABLE twice (b INT CHECK (b > 0) CHECK (b < 9))": "error ER_PARSE_ERROR",
  },
  json: {
    // An explicit column CHECK replaces the implicit JSON_VALID one.
    checks: ["j.doc Column json_valid(`doc`)", "j.other Column `other` <> '[]'"],
    column: ["doc longtext utf8mb4_bin", "other longtext utf8mb4_bin"],
    insert: "error errno 4025",
  },
  scope: {
    "CREATE TABLE f1 (a INT, CONSTRAINT fk FOREIGN KEY (a) REFERENCES p (id))": "ok",
    "CREATE TABLE f2 (a INT, CONSTRAINT fk FOREIGN KEY (a) REFERENCES p (id))": "ok",
    "CREATE TABLE f3 (a INT, CONSTRAINT same FOREIGN KEY (a) REFERENCES p (id))": "ok",
    "CREATE TABLE f5 (a INT, CONSTRAINT x CHECK (a > 0), CONSTRAINT x FOREIGN KEY (a) REFERENCES p (id))":
      "error ER_FK_DUP_NAME",
    "CREATE TABLE p (id INT PRIMARY KEY)": "ok",
    "CREATE TABLE t1 (a INT, CONSTRAINT same CHECK (a > 0))": "ok",
    "CREATE TABLE t2 (a INT, CONSTRAINT same CHECK (a > 0))": "ok",
    "CREATE TABLE t3 (a INT, CONSTRAINT dup CHECK (a > 0), CONSTRAINT dup CHECK (a < 9))":
      "error ER_FK_DUP_NAME",
    "CREATE TABLE t5 (a INT CHECK (a > 0), CONSTRAINT a CHECK (a < 9))": "error ER_FK_DUP_NAME",
    [`CREATE TABLE t${"x".repeat(62)} (a INT, CHECK (a > 0), FOREIGN KEY (a) REFERENCES p (id))`]:
      "ok",
    [`CREATE TABLE f4 (a INT, b INT, c INT, d INT, FOREIGN KEY (a) REFERENCES p (id),
      CONSTRAINT named FOREIGN KEY (b) REFERENCES p (id), FOREIGN KEY (c) REFERENCES p (id),
      FOREIGN KEY (d) REFERENCES p (id))`]: "ok",
    "ALTER TABLE f4 ADD FOREIGN KEY (a) REFERENCES p (id)": "ok",
    "ALTER TABLE f4 ADD FOREIGN KEY (b) REFERENCES p (id)": "ok",
    "ALTER TABLE f4 ADD FOREIGN KEY fi (c) REFERENCES p (id)": "ok",
    "ALTER TABLE f4 DROP FOREIGN KEY `1`": "ok",
    // A declared number that an unnamed foreign key of the statement takes is refused.
    [`CREATE TABLE f6 (a INT, b INT, CONSTRAINT \`1\` FOREIGN KEY (a) REFERENCES p (id),
      FOREIGN KEY (b) REFERENCES p (id))`]: "error ER_CANT_CREATE_TABLE",
    [`CREATE TABLE f7 (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id),
      CONSTRAINT \`2\` FOREIGN KEY (b) REFERENCES p (id))`]: "ok",
    [`CREATE TABLE f8 (a INT, b INT, CONSTRAINT \`2\` FOREIGN KEY (a) REFERENCES p (id),
      FOREIGN KEY (b) REFERENCES p (id))`]: "ok",
    [`CREATE TABLE f9 (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id),
      CONSTRAINT \`1\` FOREIGN KEY (b) REFERENCES p (id))`]: "error ER_CANT_CREATE_TABLE",
  },
  scoped: [
    "f1.fk FOREIGN KEY",
    "f2.fk FOREIGN KEY",
    "f3.same FOREIGN KEY",
    "f4.2 FOREIGN KEY",
    "f4.3 FOREIGN KEY",
    "f4.4 FOREIGN KEY",
    "f4.5 FOREIGN KEY",
    "f4.fi FOREIGN KEY",
    "f4.named FOREIGN KEY",
    "f7.1 FOREIGN KEY",
    "f7.2 FOREIGN KEY",
    "f8.1 FOREIGN KEY",
    "f8.2 FOREIGN KEY",
    "t1.same CHECK",
    "t2.same CHECK",
    `t${"x".repeat(62)}.1 FOREIGN KEY`,
    `t${"x".repeat(62)}.CONSTRAINT_1 CHECK`,
  ],
};

// ---------------------------------------------------------------------------
// P13. Foreign-key keys (ADR 0010 fact 5).

const schemaDocument = document(schema, trivia);

/** The MySQL model of a schema document, from `@uncutsql/mysql`. */
const modelOf = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items)));

/**
 * The names MySQL assigns, from `@uncutsql/mysql`'s naming exports, in the form of `indexes` and
 * the foreign keys of `constraints`: the model's indexes plus the supporting indexes.
 */
export const mysqlNames = (sql: string) => {
  const model = modelOf(sql);
  return {
    foreignKeys: model.tables
      .flatMap((table) =>
        constraintNames(table)
          .filter((item) => item.kind === "ForeignKey")
          .map((item) => `${table.name}.${item.name} FOREIGN KEY`),
      )
      .toSorted(),
    indexes: model.tables
      .flatMap((table) => [
        ...(table.indexes ?? []).map((index) => `${table.name}.${index.name}`),
        ...supportIndexes(table).map((index) => `${table.name}.${index.name}`),
      ])
      .toSorted(),
  };
};

/** The schemas of `libs/mysql/tests/native/migrations.ts`'s `namingCases` with foreign keys. */
export const foreignKeyNamingCases: readonly string[] = [
  `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE (k), UNIQUE KEY pk2 (id, k));
  CREATE TABLE c (a INT, b INT, c INT, d INT, e INT, f INT, INDEX a (b), INDEX ix (c DESC, a),
    INDEX e (f),
    CONSTRAINT fa FOREIGN KEY ia (a) REFERENCES p (id),
    FOREIGN KEY (b) REFERENCES p (id),
    FOREIGN KEY (c) REFERENCES p (id),
    FOREIGN KEY (d, e) REFERENCES p (id, k),
    FOREIGN KEY ie (e) REFERENCES p (id),
    FOREIGN KEY (f) REFERENCES p (id));
  CREATE TABLE g (a INT, b INT, INDEX a (b), FOREIGN KEY (a) REFERENCES p (id))`,
  `CREATE TABLE p (id INT PRIMARY KEY, s VARCHAR(20), UNIQUE (s));
  CREATE TABLE c (id INT, s VARCHAR(20), t VARCHAR(20), PRIMARY KEY (id, s), INDEX t (t(4)),
    FOREIGN KEY (id) REFERENCES p (id), FOREIGN KEY (s) REFERENCES p (s),
    FOREIGN KEY (t) REFERENCES p (s))`,
  `CREATE TABLE p (id INT PRIMARY KEY);
  CREATE TABLE c (a INT, CONSTRAINT fa FOREIGN KEY ia (a) REFERENCES p (id),
    FOREIGN KEY ib (a) REFERENCES p (id));
  CREATE TABLE r (a INT, FOREIGN KEY ib (a) REFERENCES p (id),
    CONSTRAINT fr FOREIGN KEY ia (a) REFERENCES p (id))`,
  `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
  CREATE TABLE c (d INT, e INT, FOREIGN KEY (d) REFERENCES p (id),
    FOREIGN KEY (d, e) REFERENCES p (id, k));
  CREATE TABLE r (d INT, e INT, FOREIGN KEY (d, e) REFERENCES p (id, k),
    FOREIGN KEY (d) REFERENCES p (id))`,
  `CREATE TABLE p (id INT PRIMARY KEY);
  CREATE TABLE c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id));
  CREATE INDEX a ON c (a, b)`,
  `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
  CREATE TABLE c (a INT, b INT, FOREIGN KEY (a, b) REFERENCES p (id, k), UNIQUE (a));
  CREATE TABLE r (a INT, b INT, UNIQUE (a), FOREIGN KEY (a, b) REFERENCES p (id, k));
  CREATE TABLE s (d INT, e INT, b INT, FOREIGN KEY (d) REFERENCES p (id), KEY d (b),
    FOREIGN KEY (d, e) REFERENCES p (id, k))`,
];

/** The schemas of `refusalCases`, with MySQL's error, and the form-dependent pair. */
export const foreignKeyRefusalCases: Readonly<Record<string, string>> = {
  [`CREATE TABLE p (id INT PRIMARY KEY);
  CREATE TABLE c (a INT, b INT, KEY a (b), CONSTRAINT a FOREIGN KEY (a) REFERENCES p (id))`]:
    "error ER_DUP_KEYNAME",
  [`CREATE TABLE p (id INT PRIMARY KEY);
  CREATE TABLE c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id), KEY a (b))`]:
    "error ER_DUP_KEYNAME",
  [`CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
  CREATE TABLE c (a INT, b INT, c INT, FOREIGN KEY (a, b) REFERENCES p (id, k), UNIQUE (a),
    KEY a_2 (c))`]: "error ER_DUP_KEYNAME",
  [`CREATE TABLE p (id INT PRIMARY KEY);
  CREATE TABLE c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id));
  CREATE INDEX a ON c (b)`]: "error ER_DUP_KEYNAME",
  [`CREATE TABLE p (id INT PRIMARY KEY);
  CREATE TABLE c (a INT, FOREIGN KEY \`primary\` (a) REFERENCES p (id))`]:
    "error ER_WRONG_NAME_FOR_INDEX",
};

/** ADR 0010 fact 5's form dependence: the same model through `CREATE INDEX` or inside. */
export const formDependentCases: readonly [string, string] = [
  `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
  CREATE TABLE c (a INT, b INT, c INT, d INT, FOREIGN KEY (a, b) REFERENCES p (id, k),
    FOREIGN KEY (a, c) REFERENCES p (id, k));
  CREATE INDEX x ON c (a, b, d)`,
  `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
  CREATE TABLE c (a INT, b INT, c INT, d INT, KEY x (a, b, d),
    FOREIGN KEY (a, b) REFERENCES p (id, k), FOREIGN KEY (a, c) REFERENCES p (id, k))`,
];

/**
 * The other listed examples of ADR 0010 fact 5, each with the keys MariaDB gives. The three marked
 * cases differ from MySQL 8.4.
 */
export const foreignKeyExamples: Readonly<Record<string, string>> = {
  "c (Aa INT, FOREIGN KEY (aA) REFERENCES p (id))": "c.Aa (Aa)",
  "c (a INT, b INT, CONSTRAINT b FOREIGN KEY (a) REFERENCES p (id), UNIQUE (b))":
    "c.b (a) | c.b_2 (b)",
  "c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id), KEY x (a, b DESC))": "c.x (a, b DESC)",
  "c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id), KEY x (b, a))": "c.a (a) | c.x (b, a)",
  "c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id), PRIMARY KEY (a, b))": "",
  "c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id), UNIQUE KEY u (a, b))": "c.u (a, b)",
  // Differs: refused even though the key is covered (MySQL gives c.x (a, b)).
  "c (a INT, b INT, FOREIGN KEY `primary` (a) REFERENCES p (id), KEY x (a, b))":
    "error ER_WRONG_NAME_FOR_INDEX",
  "c (a INT, b INT, FOREIGN KEY ix (a) REFERENCES p (id), FOREIGN KEY ix (b) REFERENCES p (id))":
    "error ER_DUP_KEYNAME",
  "c (a INT, b INT, KEY x (b), KEY y (a), CONSTRAINT x FOREIGN KEY (a) REFERENCES p (id))":
    "c.x (b) | c.y (a)",
  "c (a INT, b INT, UNIQUE (b), CONSTRAINT b FOREIGN KEY (a) REFERENCES p (id))":
    "error ER_DUP_KEYNAME",
  "c (a INT, FOREIGN KEY (a) REFERENCES p (id), FOREIGN KEY (a) REFERENCES p (id), FOREIGN KEY (a) REFERENCES p (id))":
    "c.a (a)",
  // Differs: a DESC part covers (MySQL keeps c.a (a)).
  "c (a INT, FOREIGN KEY (a) REFERENCES p (id), KEY x (a DESC))": "c.x (a DESC)",
  // Differs: the index_name is also the constraint name, so the two foreign keys collide.
  "c (a INT, FOREIGN KEY fx (a) REFERENCES p (id), FOREIGN KEY fx (a) REFERENCES p (id))":
    "error ER_CANT_CREATE_TABLE",
  "c (a INT, t VARCHAR(20), FOREIGN KEY (a) REFERENCES p (id), KEY x (a, t(4)))": "c.x (a, t(4))",
  "c (d INT, e INT, FOREIGN KEY (d) REFERENCES p (id), UNIQUE (d DESC), FOREIGN KEY (d, e) REFERENCES p (id, k))":
    "c.d (d DESC) | c.d_2 (d, e)",
  "c (t VARCHAR(20), FOREIGN KEY (t) REFERENCES p (s), KEY x (t(4)))": "c.t (t) | c.x (t(4))",
};

/** ADR 0010 fact 5's statements after the table, each with MariaDB's outcome and keys. */
export const foreignKeyAlterations: Readonly<Record<string, string>> = {
  "CREATE TABLE c (a INT, b INT, c INT, FOREIGN KEY (a, b) REFERENCES p (id, k), UNIQUE (a)); CREATE INDEX x ON c (a, b, c)":
    "c.a_2 (a) | c.x (a, b, c)",
  "CREATE TABLE c (a INT, b INT, CONSTRAINT f FOREIGN KEY (a) REFERENCES p (id)); ALTER TABLE c DROP INDEX f, ADD KEY y (a, b)":
    "c.y (a, b)",
  "CREATE TABLE c (a INT, b INT, FOREIGN KEY (a, b) REFERENCES p (id, k)); CREATE INDEX a ON c (a)":
    "error ER_DUP_KEYNAME",
  "CREATE TABLE c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id)); ALTER TABLE c ADD KEY x (a, b)":
    "c.x (a, b)",
  "CREATE TABLE c (a INT, CONSTRAINT f FOREIGN KEY (a) REFERENCES p (id)); ALTER TABLE c DROP FOREIGN KEY f":
    "c.f (a)",
  // The generated key is renamed after the new constraint.
  "CREATE TABLE c (a INT, CONSTRAINT f FOREIGN KEY (a) REFERENCES p (id)); ALTER TABLE c DROP FOREIGN KEY f, ADD CONSTRAINT g FOREIGN KEY (a) REFERENCES p (id)":
    "c.g (a)",
  "CREATE TABLE c (a INT, CONSTRAINT f FOREIGN KEY (a) REFERENCES p (id)); ALTER TABLE c DROP INDEX f":
    "error ER_DROP_INDEX_FK",
  "CREATE TABLE c (a INT, CONSTRAINT x FOREIGN KEY (a) REFERENCES p (id)); ALTER TABLE c DROP FOREIGN KEY x, DROP INDEX x":
    "",
};

/**
 * The foreign-key names of `foreignKeyNamingCases`: the constraint name, else the `index_name`,
 * else 1, 2, … per table (MySQL: `<table>_ibfk_<n>`, counting `index_name` ones).
 */
export const expectedForeignKeyNames: readonly (readonly string[])[] = [
  [
    "c.1 FOREIGN KEY",
    "c.2 FOREIGN KEY",
    "c.3 FOREIGN KEY",
    "c.4 FOREIGN KEY",
    "c.fa FOREIGN KEY",
    "c.ie FOREIGN KEY",
    "g.1 FOREIGN KEY",
  ],
  ["c.1 FOREIGN KEY", "c.2 FOREIGN KEY", "c.3 FOREIGN KEY"],
  ["c.fa FOREIGN KEY", "c.ib FOREIGN KEY", "r.fr FOREIGN KEY", "r.ib FOREIGN KEY"],
  ["c.1 FOREIGN KEY", "c.2 FOREIGN KEY", "r.1 FOREIGN KEY", "r.2 FOREIGN KEY"],
  ["c.1 FOREIGN KEY"],
  ["c.1 FOREIGN KEY", "r.1 FOREIGN KEY", "s.1 FOREIGN KEY", "s.2 FOREIGN KEY"],
];

/**
 * The indexes MySQL names that MariaDB does not create, per naming case: `INDEX ix (c DESC, a)`
 * covers `FOREIGN KEY (c)`. Every other index name is MySQL's.
 */
export const descCoveredIndexes: readonly (readonly string[])[] = [["c.c"], [], [], [], [], []];

/** The form dependence of fact 5 holds: `CREATE INDEX` after the table gives `a_2`. */
export const expectedFormDependence: readonly (readonly string[])[] = [
  ["c.a_2 (a, c)", "c.x (a, b, d)", "p.pk2 (id, k)"],
  ["c.a (a, c)", "c.x (a, b, d)", "p.pk2 (id, k)"],
];

const fkParent =
  "CREATE TABLE p (id INT PRIMARY KEY, k INT, s VARCHAR(20), UNIQUE KEY pk2 (id, k), UNIQUE (s))";

/** The foreign keys and keys the server gives each case, or the error. */
export const foreignKeyProbe = async (client: Connection) => {
  const naming: { foreignKeys: readonly string[]; indexes: readonly string[] }[] = [];
  for (const sql of foreignKeyNamingCases) {
    await runScript(client, sql);
    naming.push({
      foreignKeys: (await constraints(client)).filter((line) => line.endsWith("FOREIGN KEY")),
      indexes: (await indexes(client)).map((line) => line.replace(/ \(.*$/, "")),
    });
    await emptyDatabase(client);
  }
  const refusals: Record<string, string> = {};
  for (const sql of Object.keys(foreignKeyRefusalCases)) {
    refusals[sql] = await scriptOutcome(client, sql);
    await emptyDatabase(client);
  }
  const formDependent: (readonly string[])[] = [];
  for (const sql of formDependentCases) {
    await runScript(client, sql);
    formDependent.push(await indexes(client));
    await emptyDatabase(client);
  }
  const keys = async (script: string): Promise<string> => {
    const result = await scriptOutcome(client, script);
    const value =
      result === "ok"
        ? (await indexes(client)).filter((line) => !line.startsWith("p.")).join(" | ")
        : result;
    await emptyDatabase(client);
    return value;
  };
  const examples: Record<string, string> = {};
  for (const table of Object.keys(foreignKeyExamples)) {
    examples[table] = await keys(`${fkParent}; CREATE TABLE ${table}`);
  }
  const alterations: Record<string, string> = {};
  for (const script of Object.keys(foreignKeyAlterations)) {
    alterations[script] = await keys(`${fkParent}; ${script}`);
  }
  return { alterations, examples, formDependent, naming, refusals };
};

// ---------------------------------------------------------------------------
// P14. Renames (ADR 0010 fact 6).

export const renameProbe = async (client: Connection) => {
  await runScript(
    client,
    `CREATE TABLE p (id INT PRIMARY KEY);
    CREATE TABLE ch (a INT, b INT, CHECK (a > 0), CONSTRAINT ch_chk_abc CHECK (a < 9),
      CONSTRAINT ch_ibfk_x FOREIGN KEY (a) REFERENCES p (id), FOREIGN KEY (b) REFERENCES p (id),
      CONSTRAINT keep FOREIGN KEY (b) REFERENCES p (id), INDEX ch_ibfk_i (a, b))`,
  );
  const before = [...(await constraints(client)), ...(await indexes(client))];
  await client.query("RENAME TABLE ch TO cr");
  const renamed = [...(await constraints(client)), ...(await indexes(client))];
  await client.query("ALTER TABLE cr RENAME TO cs");
  const altered = [...(await constraints(client)), ...(await indexes(client))];
  await emptyDatabase(client);
  const columns = await outcomes(client, [
    "CREATE TABLE k (a INT, CONSTRAINT k1 CHECK (a > 0), b INT CHECK (b > 0))",
    "ALTER TABLE k RENAME COLUMN a TO c",
    "ALTER TABLE k RENAME COLUMN b TO d",
    "SELECT GROUP_CONCAT(CONSTRAINT_NAME, ': ', CHECK_CLAUSE ORDER BY CONSTRAINT_NAME SEPARATOR ', ') FROM INFORMATION_SCHEMA.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'k'",
    "CREATE TABLE k2 (a INT, CONSTRAINT k2c CHECK (a > 0))",
    "ALTER TABLE k2 DROP CONSTRAINT k2c, RENAME COLUMN a TO c, ADD CONSTRAINT k2c CHECK (c > 0)",
    "CREATE TABLE g (a INT, v INT AS (a + 1) VIRTUAL)",
    "ALTER TABLE g RENAME COLUMN a TO b",
    "SELECT GENERATION_EXPRESSION FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'g' AND COLUMN_NAME = 'v'",
    "CREATE TABLE g2 (a INT, v INT AS (a + 1) VIRTUAL)",
    "ALTER TABLE g2 RENAME COLUMN a TO c, MODIFY v INT AS (c + 1) VIRTUAL",
    "CREATE TABLE fp (id INT PRIMARY KEY)",
    "CREATE TABLE fc (a INT, CONSTRAINT f FOREIGN KEY (a) REFERENCES fp (id))",
    "ALTER TABLE fc RENAME COLUMN a TO b",
    "ALTER TABLE fp RENAME COLUMN id TO pid",
    "SELECT CONCAT(COLUMN_NAME, ' -> ', REFERENCED_COLUMN_NAME) FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_NAME = 'f'",
    "ALTER TABLE fc MODIFY b BIGINT",
    "CREATE TABLE vt (a INT)",
    "CREATE VIEW v AS SELECT a FROM vt",
    "RENAME TABLE vt TO vt2",
    "SELECT * FROM v",
    "DROP TABLE vt2",
    "SELECT * FROM v",
  ]);
  return { altered, before, columns, renamed };
};

const renameNames = (table: string): readonly string[] => [
  `${table}.1 FOREIGN KEY`,
  `${table}.ch_chk_abc CHECK`,
  `${table}.ch_ibfk_x FOREIGN KEY`,
  `${table}.CONSTRAINT_1 CHECK`,
  `${table}.keep FOREIGN KEY`,
  `${table}.ch_ibfk_i (a, b)`,
  `${table}.keep (b)`,
];

/**
 * Table renames keep every constraint name. Column renames rewrite the CHECK clauses and the
 * generation expressions that read the column, alone or with the drop-and-add form.
 */
export const expectedRenames = {
  altered: renameNames("cs"),
  before: renameNames("ch"),
  columns: {
    ...ok([
      "CREATE TABLE k (a INT, CONSTRAINT k1 CHECK (a > 0), b INT CHECK (b > 0))",
      "ALTER TABLE k RENAME COLUMN a TO c",
      "ALTER TABLE k RENAME COLUMN b TO d",
    ]),
    "SELECT GROUP_CONCAT(CONSTRAINT_NAME, ': ', CHECK_CLAUSE ORDER BY CONSTRAINT_NAME SEPARATOR ', ') FROM INFORMATION_SCHEMA.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'k'":
      "b: `d` > 0, k1: `c` > 0",
    ...ok([
      "CREATE TABLE k2 (a INT, CONSTRAINT k2c CHECK (a > 0))",
      "ALTER TABLE k2 DROP CONSTRAINT k2c, RENAME COLUMN a TO c, ADD CONSTRAINT k2c CHECK (c > 0)",
      "CREATE TABLE g (a INT, v INT AS (a + 1) VIRTUAL)",
      "ALTER TABLE g RENAME COLUMN a TO b",
    ]),
    "SELECT GENERATION_EXPRESSION FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'g' AND COLUMN_NAME = 'v'":
      "`b` + 1",
    ...ok([
      "CREATE TABLE g2 (a INT, v INT AS (a + 1) VIRTUAL)",
      "ALTER TABLE g2 RENAME COLUMN a TO c, MODIFY v INT AS (c + 1) VIRTUAL",
      "CREATE TABLE fp (id INT PRIMARY KEY)",
      "CREATE TABLE fc (a INT, CONSTRAINT f FOREIGN KEY (a) REFERENCES fp (id))",
      "ALTER TABLE fc RENAME COLUMN a TO b",
      "ALTER TABLE fp RENAME COLUMN id TO pid",
    ]),
    "ALTER TABLE fc MODIFY b BIGINT": "error ER_FK_COLUMN_CANNOT_CHANGE",
    "SELECT CONCAT(COLUMN_NAME, ' -> ', REFERENCED_COLUMN_NAME) FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_NAME = 'f'":
      "b -> pid",
    ...ok([
      "CREATE TABLE vt (a INT)",
      "CREATE VIEW v AS SELECT a FROM vt",
      "RENAME TABLE vt TO vt2",
    ]),
    "DROP TABLE vt2": "ok",
    "SELECT * FROM v": "error ER_VIEW_INVALID",
    "SELECT * FROM v (2)": "error ER_VIEW_INVALID",
  },
  renamed: renameNames("cr"),
};

// ---------------------------------------------------------------------------
// P15. STATISTICS and VIEWS columns, VIEW_DEFINITION and the COLUMN_DEFAULT forms.

const catalogColumns = (client: Connection, table: string): Promise<readonly string[]> =>
  lines(
    client,
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = 'information_schema' AND TABLE_NAME = '${table}'
    ORDER BY ORDINAL_POSITION`,
  );

export const catalogProbe = async (client: Connection) => {
  await runScript(
    client,
    `CREATE TABLE t (id INT PRIMARY KEY, a INT DEFAULT 1, b VARCHAR(5) DEFAULT 'x',
      c VARCHAR(5) DEFAULT NULL, d INT, e INT NOT NULL, f DATETIME DEFAULT CURRENT_TIMESTAMP,
      g INT DEFAULT (1 + 1), h VARCHAR(5) DEFAULT '', i DECIMAL(5, 2) DEFAULT 1.5,
      j ENUM('a', 'b') DEFAULT 'a', k BOOLEAN DEFAULT TRUE, l DATE DEFAULT '2024-01-01',
      m TEXT DEFAULT ('t'), n DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      o VARCHAR(5) DEFAULT 'it''s', q DOUBLE DEFAULT -2.5, r TIMESTAMP NULL DEFAULT NULL,
      s VARCHAR(10) DEFAULT (UUID()), u INT AS (a + 1) VIRTUAL, w VARCHAR(5) DEFAULT 'NULL',
      INDEX ia (a), INDEX ib (b DESC, a), UNIQUE KEY uc (c(3)));
    CREATE VIEW v AS SELECT a + 1 AS b, 'x' AS s, CAST(a AS CHAR) AS c, _utf8mb4'y' AS y
      FROM t WHERE a > 0 AND b COLLATE utf8mb4_bin = 'x'`,
  );
  const database = (await rows(client, "SELECT DATABASE()"))[0]![0]!;
  return {
    defaults: await lines(
      client,
      `SELECT COLUMN_NAME, IFNULL(COLUMN_DEFAULT, '<NULL>'), EXTRA FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 't' ORDER BY ORDINAL_POSITION`,
    ),
    ignored: await outcomes(client, [
      "CREATE INDEX ig ON t (d) IGNORED",
      "SELECT IGNORED FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME = 'ig'",
      "CREATE INDEX inv ON t (e) INVISIBLE",
    ]),
    indexes: await indexes(client),
    statisticsColumns: await catalogColumns(client, "STATISTICS"),
    // The check's database name, which the definition qualifies every column with, as `<db>`.
    viewDefinition: (
      await rows(
        client,
        "SELECT VIEW_DEFINITION FROM INFORMATION_SCHEMA.VIEWS WHERE TABLE_SCHEMA = DATABASE()",
      )
    )[0]![0]!.replaceAll(`\`${database}\``, "<db>"),
    viewsColumns: await catalogColumns(client, "VIEWS"),
  };
};

/**
 * `COLUMN_DEFAULT` quotes string literals and spells a NULL default `NULL`; SQL NULL means no
 * default. `STATISTICS` has `IGNORED`, and neither `EXPRESSION` nor `IS_VISIBLE`.
 */
export const expectedCatalog = {
  defaults: [
    "id <NULL> ",
    "a 1 ",
    "b 'x' ",
    "c NULL ",
    "d NULL ",
    "e <NULL> ",
    "f current_timestamp() ",
    "g (1 + 1) ",
    "h '' ",
    "i 1.50 ",
    "j 'a' ",
    "k 1 ",
    "l '2024-01-01' ",
    "m 't' ",
    "n current_timestamp(3) on update current_timestamp(3)",
    "o 'it''s' ",
    "q -2.5 ",
    "r NULL ",
    "s uuid() ",
    "u NULL VIRTUAL GENERATED",
    "w 'NULL' ",
  ],
  ignored: {
    "CREATE INDEX ig ON t (d) IGNORED": "ok",
    "CREATE INDEX inv ON t (e) INVISIBLE": "error ER_PARSE_ERROR",
    "SELECT IGNORED FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME = 'ig'":
      "YES",
  },
  indexes: ["t.ia (a)", "t.ib (b DESC, a)", "t.ig (d)", "t.uc (c(3))"],
  statisticsColumns: [
    "TABLE_CATALOG",
    "TABLE_SCHEMA",
    "TABLE_NAME",
    "NON_UNIQUE",
    "INDEX_SCHEMA",
    "INDEX_NAME",
    "SEQ_IN_INDEX",
    "COLUMN_NAME",
    "COLLATION",
    "CARDINALITY",
    "SUB_PART",
    "PACKED",
    "NULLABLE",
    "INDEX_TYPE",
    "COMMENT",
    "INDEX_COMMENT",
    "IGNORED",
  ],
  viewDefinition:
    "select <db>.`t`.`a` + 1 AS `b`,'x' AS `s`,cast(<db>.`t`.`a` as char charset utf8mb4) AS `c`,'y' AS `y` from <db>.`t` where <db>.`t`.`a` > 0 and <db>.`t`.`b` collate utf8mb4_bin = 'x'",
  viewsColumns: [
    "TABLE_CATALOG",
    "TABLE_SCHEMA",
    "TABLE_NAME",
    "VIEW_DEFINITION",
    "CHECK_OPTION",
    "IS_UPDATABLE",
    "DEFINER",
    "SECURITY_TYPE",
    "CHARACTER_SET_CLIENT",
    "COLLATION_CONNECTION",
    "ALGORITHM",
  ],
};

// ---------------------------------------------------------------------------
// P16. Implicit commits and atomic statements (ADR 0010 facts 1–2).

export const atomicityProbe = async (client: Connection) => {
  await client.query("CREATE TABLE r (a INT)");
  const implicit = await outcomes(client, [
    "START TRANSACTION",
    "INSERT INTO r VALUES (1)",
    "CREATE TABLE r (a INT)",
    "ROLLBACK",
    "SELECT COUNT(*) FROM r",
    "START TRANSACTION",
    "INSERT INTO r VALUES (2)",
    "CREATE TEMPORARY TABLE tt (a INT)",
    "ROLLBACK",
    "SELECT COUNT(*) FROM r",
  ]);
  await runScript(
    client,
    `CREATE TABLE d (v INT); INSERT INTO d VALUES (1), (1); CREATE TABLE da (a INT);
    CREATE TABLE db (a INT); CREATE TABLE ra (a INT)`,
  );
  const atomic = await outcomes(client, [
    "ALTER TABLE d ADD COLUMN c INT, ADD UNIQUE KEY uv (v)",
    "SELECT GROUP_CONCAT(COLUMN_NAME) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'd'",
    "DROP TABLE da, nosuch",
    "DROP TABLE nosuch, db",
    "RENAME TABLE ra TO ra2, nosuch TO x",
    "SELECT TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tt'",
  ]);
  return { atomic, implicit, relations: await relations(client) };
};

/**
 * DDL commits the open transaction even when it fails, and a temporary table does not. ALTER and
 * RENAME are atomic, but `DROP TABLE` drops every table it finds: `da` and `db` are gone. The
 * temporary table is listed in `TABLES`.
 */
export const expectedAtomicity = {
  atomic: {
    "ALTER TABLE d ADD COLUMN c INT, ADD UNIQUE KEY uv (v)": "error ER_DUP_ENTRY",
    "DROP TABLE da, nosuch": "error ER_BAD_TABLE_ERROR",
    "DROP TABLE nosuch, db": "error ER_BAD_TABLE_ERROR",
    "RENAME TABLE ra TO ra2, nosuch TO x": "error ER_NO_SUCH_TABLE",
    "SELECT GROUP_CONCAT(COLUMN_NAME) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'd'":
      "v",
    "SELECT TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tt'":
      "TEMPORARY",
  },
  implicit: {
    "CREATE TABLE r (a INT)": "error ER_TABLE_EXISTS_ERROR",
    "CREATE TEMPORARY TABLE tt (a INT)": "ok",
    "INSERT INTO r VALUES (1)": "ok",
    "INSERT INTO r VALUES (2)": "ok",
    ROLLBACK: "ok",
    "ROLLBACK (2)": "ok",
    "SELECT COUNT(*) FROM r": "1",
    "SELECT COUNT(*) FROM r (2)": "1",
    "START TRANSACTION": "ok",
    "START TRANSACTION (2)": "ok",
  },
  relations: ["d", "r", "ra", "tt"],
};

// ---------------------------------------------------------------------------
// P17. GET_LOCK across DDL, and the name length.

/** The driver's lock name: `uncutsql:` and 32 hex digits. */
export const lockName41 = `uncutsql:${"0123456789abcdef".repeat(2)}`;

export const lockProbe = async (client: Connection) => {
  const name64 = "l".repeat(64);
  const name65 = "l".repeat(65);
  return outcomes(client, [
    `SELECT GET_LOCK('${lockName41}', 0)`,
    "CREATE TABLE lk (a INT)",
    "START TRANSACTION",
    "INSERT INTO lk VALUES (1)",
    "COMMIT",
    "DROP TABLE lk",
    `SELECT IS_USED_LOCK('${lockName41}') = CONNECTION_ID()`,
    `SELECT RELEASE_LOCK('${lockName41}')`,
    `SELECT GET_LOCK('${name64}', 0)`,
    `SELECT RELEASE_LOCK('${name64}')`,
    `SELECT GET_LOCK('${name65}', 0)`,
    `SELECT RELEASE_LOCK('${name65}')`,
  ]);
};

/** The lock survives DDL and COMMIT, and names of 64 and 65 characters are accepted. */
export const expectedLock: Readonly<Record<string, string>> = {
  [`SELECT GET_LOCK('${lockName41}', 0)`]: "1",
  COMMIT: "ok",
  "CREATE TABLE lk (a INT)": "ok",
  "DROP TABLE lk": "ok",
  "INSERT INTO lk VALUES (1)": "ok",
  "START TRANSACTION": "ok",
  [`SELECT IS_USED_LOCK('${lockName41}') = CONNECTION_ID()`]: "1",
  [`SELECT RELEASE_LOCK('${lockName41}')`]: "1",
  [`SELECT GET_LOCK('${"l".repeat(64)}', 0)`]: "1",
  [`SELECT RELEASE_LOCK('${"l".repeat(64)}')`]: "1",
  [`SELECT GET_LOCK('${"l".repeat(65)}', 0)`]: "1",
  [`SELECT RELEASE_LOCK('${"l".repeat(65)}')`]: "1",
};

// ---------------------------------------------------------------------------
// P18. mysql2: authentication, the `charset` option and `-IGNORE_SPACE`.

const withConnection = async <A>(
  options: ConnectionOptions,
  body: (client: Connection) => Promise<A>,
): Promise<A> => {
  const client = await mysql2.createConnection(options);
  try {
    return await body(client);
  } finally {
    await client.end();
  }
};

const clientSettings = `SELECT @@SESSION.character_set_client, @@SESSION.collation_connection,
  FIND_IN_SET('IGNORE_SPACE', @@SESSION.sql_mode) > 0`;

/** The client settings under each `charset` option, from `options` (the harness connection). */
export const clientProbe = async (options: ConnectionOptions) => {
  const result: Record<string, string> = {};
  result["plugin"] = await withConnection(options, async (client) =>
    outcome(client, "SELECT plugin FROM mysql.user WHERE CONCAT(User, '@', Host) = CURRENT_USER()"),
  );
  for (const charset of [
    undefined,
    "utf8mb4_0900_ai_ci",
    "utf8mb4_general_ci",
    "utf8mb4_uca1400_ai_ci",
  ]) {
    const label = charset ?? "default";
    try {
      result[label] = await withConnection(
        charset === undefined ? options : { ...options, charset },
        async (client) => (await rows(client, clientSettings))[0]!.join(" / "),
      );
    } catch (cause) {
      result[label] = `error ${cause instanceof Error ? cause.message : String(cause)}`;
    }
  }
  const { flags: _flags, ...withoutFlags } = options;
  result["without -IGNORE_SPACE"] = await withConnection(withoutFlags, async (client) =>
    (await rows(client, clientSettings))[0]!.join(" / "),
  );
  return result;
};

/**
 * `character_set_client / collation_connection / IGNORE_SPACE` per `charset` option. mysql2 3.24.6
 * sends id 255 (`utf8mb4_0900_ai_ci`), which the server keeps; it does not know
 * `utf8mb4_uca1400_ai_ci` (id 2304). The embedded root has an empty `plugin`: native password.
 */
export const expectedClient: Readonly<Record<string, string>> = {
  default: "utf8mb4 / utf8mb4_unicode_ci / 0",
  plugin: "",
  utf8mb4_0900_ai_ci: "utf8mb4 / utf8mb4_0900_ai_ci / 0",
  utf8mb4_general_ci: "utf8mb4 / utf8mb4_uca1400_ai_ci / 0",
  utf8mb4_uca1400_ai_ci: "error Unknown charset 'utf8mb4_uca1400_ai_ci'",
  "without -IGNORE_SPACE": "utf8mb4 / utf8mb4_unicode_ci / 1",
};

// ---------------------------------------------------------------------------
// P19. System databases.

export const systemDatabases: readonly string[] = [
  "information_schema",
  "mysql",
  "performance_schema",
  "sys",
];

/** The databases a server has besides the harness's `uncutsql_` ones. */
export const databaseProbe = async (client: Connection) =>
  (await lines(client, "SHOW DATABASES"))
    .filter((name) => !name.startsWith("uncutsql_"))
    .toSorted();

/** The embedded server's databases: the four system ones, and `test` from `mariadb-install-db`. */
export const embeddedDatabases: readonly string[] = [...systemDatabases, "test"];

// ---------------------------------------------------------------------------
// P20. ADR 0011's probes 2–14, recorded for the follow-up ADR (Decision 6). The SQL is that of
// `libs/mysql/tests/native/semantic.ts`.

/**
 * Stores `value` in a one-column table of `type` and reads it back as text, or gives the error.
 * A string is written quoted and a number bare.
 */
const store = async (client: Connection, type: string, value: string | number): Promise<string> => {
  const literal = typeof value === "number" ? String(value) : `'${value}'`;
  await client.query(`CREATE TABLE probe (v ${type})`);
  try {
    return await outcome(client, `INSERT INTO probe (v) VALUES (${literal})`).then((result) =>
      result === "ok" ? outcome(client, "SELECT CAST(v AS CHAR) FROM probe") : result,
    );
  } finally {
    await client.query("DROP TABLE probe");
  }
};

/** What omitting column `v` stores: its text, `NULL`, or the failing statement. */
const omit = async (client: Connection, definition: string): Promise<string> => {
  const created = await outcome(client, `CREATE TABLE probe (id int, v ${definition})`);
  if (created !== "ok") {
    return `create ${created}`;
  }
  try {
    const inserted = await outcome(client, "INSERT INTO probe (id) VALUES (1)");
    return inserted === "ok"
      ? await outcome(client, "SELECT CAST(v AS CHAR) FROM probe")
      : `insert ${inserted}`;
  } finally {
    await client.query("DROP TABLE probe");
  }
};

const integerTypes: readonly (readonly [string, number])[] = [
  ["tinyint", 8],
  ["smallint", 16],
  ["mediumint", 24],
  ["int", 32],
  ["bigint", 64],
];

const usableLiterals: readonly string[] = [
  "tinyint NOT NULL DEFAULT -128",
  "tinyint unsigned NOT NULL DEFAULT 255",
  "bigint unsigned NOT NULL DEFAULT 18446744073709551615",
  "int NOT NULL DEFAULT '0'",
  "int NOT NULL DEFAULT TRUE",
  "int NOT NULL DEFAULT (-5)",
  "boolean NOT NULL DEFAULT 5",
  "decimal(5, 2) NOT NULL DEFAULT 999.99",
  "decimal(5, 2) NOT NULL DEFAULT '-999.99'",
  "float NOT NULL DEFAULT 1.5",
  "double NOT NULL DEFAULT -2.5",
  "year NOT NULL DEFAULT 2155",
  "varchar(3) NOT NULL DEFAULT 'abc'",
  "char(3) CHARACTER SET ascii NOT NULL DEFAULT 'abc'",
  "varchar(1) CHARACTER SET utf8mb3 NOT NULL DEFAULT 'é'",
  "varchar(1) CHARACTER SET utf8mb4 NOT NULL DEFAULT '😀'",
  "tinytext CHARACTER SET utf8mb4 NOT NULL DEFAULT ('😀')",
  "text NOT NULL DEFAULT ('abc')",
  "varbinary(3) NOT NULL DEFAULT 'abc'",
  "binary(3) NOT NULL DEFAULT 'abc'",
  "blob NOT NULL DEFAULT ('ab')",
  "enum('a', 'b') NOT NULL DEFAULT 'b'",
  "set('a', 'b') NOT NULL DEFAULT 'a,b'",
  "set('a', 'b') NOT NULL DEFAULT ''",
  "date NOT NULL DEFAULT '2024-02-29'",
  "datetime(3) NOT NULL DEFAULT '9999-12-31 23:59:59.123'",
  "timestamp NOT NULL DEFAULT '1970-01-02 00:00:00'",
  "timestamp NOT NULL DEFAULT '2038-01-18 23:59:59'",
  "time NOT NULL DEFAULT '-838:59:59'",
  // The counterparts.
  "tinyint NOT NULL DEFAULT 300",
  "tinyint NOT NULL DEFAULT (300)",
  "varchar(3) NOT NULL DEFAULT 'abcd'",
  "enum('a') NOT NULL DEFAULT 'b'",
  "varchar(3) CHARACTER SET ascii NOT NULL DEFAULT 'é'",
  "date NOT NULL DEFAULT '2023-02-29'",
];

const expressionDefaults: readonly string[] = [
  "datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP",
  "datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)",
  "timestamp NOT NULL DEFAULT NOW()",
  ...["CURRENT_DATE", "UTC_DATE"].map((item) => `date NOT NULL DEFAULT (${item})`),
  ...["CURRENT_TIMESTAMP", "LOCALTIMESTAMP", "LOCALTIME", "UTC_TIMESTAMP"].flatMap((item) => [
    `datetime NOT NULL DEFAULT (${item})`,
    `timestamp NOT NULL DEFAULT (${item})`,
  ]),
  ...["CURRENT_TIME", "UTC_TIME"].map((item) => `time NOT NULL DEFAULT (${item})`),
  "char(36) NOT NULL DEFAULT (uuid())",
  "varchar(36) NOT NULL DEFAULT (uuid())",
  "date NOT NULL DEFAULT (curdate())",
  "datetime NOT NULL DEFAULT (now())",
  "datetime NOT NULL DEFAULT (sysdate())",
  "timestamp NOT NULL DEFAULT (now())",
  "timestamp NOT NULL DEFAULT (sysdate())",
  "json NOT NULL DEFAULT (json_array())",
  "json NOT NULL DEFAULT (json_object())",
  "time NOT NULL DEFAULT (curtime())",
];

const foreignKeyParents = `CREATE DATABASE uncutsql_probe_other;
CREATE TABLE p (
  a INT NOT NULL, b INT NOT NULL, c VARCHAR(20), d INT, e INT,
  PRIMARY KEY (a, b), UNIQUE KEY u_c (c(5)), UNIQUE KEY u_d (d), KEY k_e (e)
);
CREATE VIEW v AS SELECT a FROM p;
CREATE TABLE uncutsql_probe_other.q (id INT PRIMARY KEY)`;

const foreignKeyChildren: readonly string[] = [
  "CREATE TABLE c (x INT, y INT, FOREIGN KEY (x, y) REFERENCES p (b, a))",
  "CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (e))",
  "CREATE TABLE c (x VARCHAR(20), FOREIGN KEY (x) REFERENCES p (c))",
  "CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES v (a))",
  "CREATE TABLE c (x INT, y INT, FOREIGN KEY (x, y) REFERENCES p (a, b))",
  "CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (d))",
  "CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES uncutsql_probe_other.q (id))",
];

export const semanticProbe = async (client: Connection) => {
  const settings = (
    await rows(
      client,
      `SELECT CAST(@@explicit_defaults_for_timestamp AS CHAR),
      (SELECT COUNT(*) FROM INFORMATION_SCHEMA.SYSTEM_VARIABLES
        WHERE VARIABLE_NAME = 'RESTRICT_FK_ON_NON_STANDARD_KEY')`,
    )
  )[0]!.join(" / ");
  // Probe 2.
  const integers: Record<string, string> = {};
  for (const [name, bits] of integerTypes) {
    for (const unsigned of [false, true]) {
      const type = unsigned ? `${name} unsigned` : name;
      const width = BigInt(bits);
      const [minimum, maximum] = unsigned
        ? [0n, 2n ** width - 1n]
        : [-(2n ** (width - 1n)), 2n ** (width - 1n) - 1n];
      for (const value of [minimum - 1n, minimum, maximum, maximum + 1n]) {
        integers[`${type} ${value}`] = await store(client, type, String(value));
      }
    }
  }
  // Probes 3–5, with the TIMESTAMP bound of M11 in UTC.
  const domains: Record<string, string> = {};
  const stored: readonly (readonly [string, string | number])[] = [
    ["boolean", "5"],
    ["boolean", "-128"],
    ["boolean", "127"],
    ["boolean", "128"],
    ["decimal(5,2)", "999.99"],
    ["decimal(5,2)", "-999.99"],
    ["decimal(5,2)", "1000"],
    ["decimal(5,2)", "999.995"],
    ["float", "1e39"],
    ["double", "1e309"],
    ["time", "838:59:59"],
    ["time", "-01:00:00"],
    ["year", 0],
    ["year", "1901"],
    ["year", "2155"],
    ["year", "1900"],
    ["date", "0000-00-00"],
    ["datetime", "0000-00-00"],
    ["timestamp", "0000-00-00"],
    ["timestamp", "2038-01-19 03:14:08"],
    ["timestamp", "2106-02-07 06:28:15"],
    ["timestamp", "2106-02-07 06:28:16"],
  ];
  await client.query("SET SESSION time_zone = '+00:00'");
  for (const [type, value] of stored) {
    domains[`${type} ${value}`] = await store(client, type, value);
  }
  await client.query(`SET SESSION sql_mode = '${subsetSqlMode}'`);
  for (const type of ["date", "datetime", "timestamp"]) {
    domains[`${type} 0000-00-00 (subset mode)`] = await store(client, type, "0000-00-00");
  }
  await client.query("SET SESSION sql_mode = DEFAULT");
  // Probes 6–8 and 13.
  const omissions: Record<string, string> = {};
  for (const definition of [
    ...usableLiterals,
    "int NOT NULL",
    "int",
    "timestamp",
    "int AUTO_INCREMENT DEFAULT 1 PRIMARY KEY",
    "int GENERATED ALWAYS AS (id) VIRTUAL DEFAULT 1",
    "int DEFAULT 1 GENERATED ALWAYS AS (id) STORED",
  ]) {
    omissions[definition] = await omit(client, definition);
  }
  // Time- and random-dependent values are recorded as their kind only.
  for (const definition of expressionDefaults) {
    const result = await omit(client, definition);
    omissions[definition] = /^(create|insert|NULL)/.test(result) ? result : "a value";
  }
  // Probes 9–12.
  const writes: Record<string, string> = {};
  for (const definition of [
    "v int AUTO_INCREMENT PRIMARY KEY",
    "v int AUTO_INCREMENT UNIQUE",
    "v int NULL AUTO_INCREMENT, UNIQUE (v)",
  ]) {
    await client.query(`CREATE TABLE probe (${definition}, x int)`);
    writes[definition] = [
      await outcome(
        client,
        "SELECT IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'probe' AND COLUMN_NAME = 'v'",
      ),
      await outcome(client, "INSERT INTO probe (x) VALUES (1)"),
      await outcome(client, "INSERT INTO probe (v, x) VALUES (NULL, 2)"),
      await outcome(client, "INSERT INTO probe (v, x) VALUES (10, 3)"),
      await outcome(client, "UPDATE probe SET v = 20 WHERE x = 3"),
      (await lines(client, "SELECT CAST(v AS CHAR) FROM probe ORDER BY x")).join(","),
      await outcome(client, "UPDATE probe SET v = NULL WHERE x = 1"),
    ].join(" / ");
    await client.query("DROP TABLE probe");
  }
  for (const storage of ["VIRTUAL", "STORED"]) {
    await client.query(`CREATE TABLE probe (x int, v int AS (x + 1) ${storage})`);
    writes[storage] = [
      await outcome(client, "INSERT INTO probe (x, v) VALUES (1, 5)"),
      await outcome(client, "INSERT INTO probe (x, v) VALUES (1, NULL)"),
      await outcome(client, "INSERT INTO probe (x) VALUES (1)"),
      await outcome(client, "UPDATE probe SET v = 3"),
    ].join(" / ");
    await client.query("DROP TABLE probe");
  }
  await client.query(
    `CREATE TABLE probe (x int, v datetime(6) NOT NULL
      DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6))`,
  );
  await client.query("INSERT INTO probe (x) VALUES (1)");
  await client.query("UPDATE probe SET x = 2, v = '2000-01-01 00:00:00'");
  const explicit = await outcome(client, "SELECT CAST(v AS CHAR) FROM probe");
  await client.query("UPDATE probe SET x = 3");
  const refreshed = await outcome(client, "SELECT CAST(v AS CHAR) FROM probe");
  writes["ON UPDATE"] = `${explicit} / ${refreshed === explicit ? "kept" : "refreshed"}`;
  await client.query("DROP TABLE probe");
  // Probe 14.
  await runScript(client, foreignKeyParents);
  const foreignKeys: Record<string, string> = {};
  for (const child of foreignKeyChildren) {
    const result = await outcome(client, child);
    foreignKeys[child] = result;
    if (result === "ok") {
      await client.query("DROP TABLE c");
    }
  }
  return { domains, foreignKeys, integers, omissions, settings, writes };
};

const outOfRange = "error ER_WARN_DATA_OUT_OF_RANGE";

/** Probe 2 as in MySQL: each bound is stored, and one beyond each fails. */
const expectedIntegers = (): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const [name, bits] of integerTypes) {
    for (const unsigned of [false, true]) {
      const type = unsigned ? `${name} unsigned` : name;
      const width = BigInt(bits);
      const [minimum, maximum] = unsigned
        ? [0n, 2n ** width - 1n]
        : [-(2n ** (width - 1n)), 2n ** (width - 1n) - 1n];
      result[`${type} ${minimum - 1n}`] = outOfRange;
      result[`${type} ${minimum}`] = String(minimum);
      result[`${type} ${maximum}`] = String(maximum);
      result[`${type} ${maximum + 1n}`] = outOfRange;
    }
  }
  return result;
};

/**
 * ADR 0011's probes 2–14 on MariaDB. Differences from MySQL 8.4: zero dates are stored under the
 * default mode (refused under the subset's); the TIMESTAMP bound is 2106; `datetime(3) DEFAULT
 * CURRENT_TIMESTAMP` is accepted; a generated column accepts an explicit NULL; `DEFAULT` on a
 * generated column is a parse error; and a foreign key may reference a non-unique key, since there
 * is no `restrict_fk_on_non_standard_key`. Errno 1906 is ER_WARNING_NON_DEFAULT_VALUE_FOR_GENERATED_COLUMN.
 */
export const expectedSemantic = {
  domains: {
    "boolean -128": "-128",
    "boolean 127": "127",
    "boolean 128": outOfRange,
    "boolean 5": "5",
    "date 0000-00-00": "0000-00-00",
    "date 0000-00-00 (subset mode)": "error ER_TRUNCATED_WRONG_VALUE",
    "datetime 0000-00-00": "0000-00-00 00:00:00",
    "datetime 0000-00-00 (subset mode)": "error ER_TRUNCATED_WRONG_VALUE",
    "decimal(5,2) -999.99": "-999.99",
    "decimal(5,2) 1000": outOfRange,
    "decimal(5,2) 999.99": "999.99",
    "decimal(5,2) 999.995": outOfRange,
    "double 1e309": outOfRange,
    "float 1e39": outOfRange,
    "time -01:00:00": "-01:00:00",
    "time 838:59:59": "838:59:59",
    "timestamp 0000-00-00": "0000-00-00 00:00:00",
    "timestamp 0000-00-00 (subset mode)": "error ER_TRUNCATED_WRONG_VALUE",
    "timestamp 2038-01-19 03:14:08": "2038-01-19 03:14:08",
    "timestamp 2106-02-07 06:28:15": "2106-02-07 06:28:15",
    "timestamp 2106-02-07 06:28:16": "error ER_TRUNCATED_WRONG_VALUE",
    "year 0": "0000",
    "year 1900": outOfRange,
    "year 1901": "1901",
    "year 2155": "2155",
  },
  foreignKeys: {
    "CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (d))": "ok",
    "CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (e))": "ok",
    "CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES uncutsql_probe_other.q (id))": "ok",
    "CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES v (a))": "error ER_CANT_CREATE_TABLE",
    "CREATE TABLE c (x INT, y INT, FOREIGN KEY (x, y) REFERENCES p (a, b))": "ok",
    "CREATE TABLE c (x INT, y INT, FOREIGN KEY (x, y) REFERENCES p (b, a))":
      "error ER_CANT_CREATE_TABLE",
    "CREATE TABLE c (x VARCHAR(20), FOREIGN KEY (x) REFERENCES p (c))":
      "error ER_CANT_CREATE_TABLE",
  },
  integers: expectedIntegers(),
  omissions: {
    "bigint unsigned NOT NULL DEFAULT 18446744073709551615": "18446744073709551615",
    "binary(3) NOT NULL DEFAULT 'abc'": "abc",
    "blob NOT NULL DEFAULT ('ab')": "ab",
    "boolean NOT NULL DEFAULT 5": "5",
    "char(3) CHARACTER SET ascii NOT NULL DEFAULT 'abc'": "abc",
    "date NOT NULL DEFAULT '2023-02-29'": "create error ER_INVALID_DEFAULT",
    "date NOT NULL DEFAULT '2024-02-29'": "2024-02-29",
    "datetime(3) NOT NULL DEFAULT '9999-12-31 23:59:59.123'": "9999-12-31 23:59:59.123",
    "decimal(5, 2) NOT NULL DEFAULT '-999.99'": "-999.99",
    "decimal(5, 2) NOT NULL DEFAULT 999.99": "999.99",
    "double NOT NULL DEFAULT -2.5": "-2.5",
    "enum('a', 'b') NOT NULL DEFAULT 'b'": "b",
    "enum('a') NOT NULL DEFAULT 'b'": "create error ER_INVALID_DEFAULT",
    "float NOT NULL DEFAULT 1.5": "1.5",
    int: "NULL",
    "int AUTO_INCREMENT DEFAULT 1 PRIMARY KEY": "create error ER_INVALID_DEFAULT",
    "int DEFAULT 1 GENERATED ALWAYS AS (id) STORED": "create error ER_PARSE_ERROR",
    "int GENERATED ALWAYS AS (id) VIRTUAL DEFAULT 1": "create error ER_PARSE_ERROR",
    "int NOT NULL": "insert error ER_NO_DEFAULT_FOR_FIELD",
    "int NOT NULL DEFAULT '0'": "0",
    "int NOT NULL DEFAULT (-5)": "-5",
    "int NOT NULL DEFAULT TRUE": "1",
    "set('a', 'b') NOT NULL DEFAULT ''": "",
    "set('a', 'b') NOT NULL DEFAULT 'a,b'": "a,b",
    "text NOT NULL DEFAULT ('abc')": "abc",
    "time NOT NULL DEFAULT '-838:59:59'": "-838:59:59",
    timestamp: "NULL",
    "timestamp NOT NULL DEFAULT '1970-01-02 00:00:00'": "1970-01-02 00:00:00",
    "timestamp NOT NULL DEFAULT '2038-01-18 23:59:59'": "2038-01-18 23:59:59",
    "tinyint NOT NULL DEFAULT -128": "-128",
    "tinyint NOT NULL DEFAULT (300)": "create error ER_INVALID_DEFAULT",
    "tinyint NOT NULL DEFAULT 300": "create error ER_INVALID_DEFAULT",
    "tinyint unsigned NOT NULL DEFAULT 255": "255",
    "tinytext CHARACTER SET utf8mb4 NOT NULL DEFAULT ('😀')": "😀",
    "varbinary(3) NOT NULL DEFAULT 'abc'": "abc",
    "varchar(1) CHARACTER SET utf8mb3 NOT NULL DEFAULT 'é'": "é",
    "varchar(1) CHARACTER SET utf8mb4 NOT NULL DEFAULT '😀'": "😀",
    "varchar(3) CHARACTER SET ascii NOT NULL DEFAULT 'é'": "create error ER_INVALID_DEFAULT",
    "varchar(3) NOT NULL DEFAULT 'abc'": "abc",
    "varchar(3) NOT NULL DEFAULT 'abcd'": "create error ER_INVALID_DEFAULT",
    "year NOT NULL DEFAULT 2155": "2155",
    ...Object.fromEntries(expressionDefaults.map((definition) => [definition, "a value"])),
  },
  settings: "ON / 0",
  writes: {
    "ON UPDATE": "2000-01-01 00:00:00.000000 / refreshed",
    STORED: "error errno 1906 / ok / ok / error errno 1906",
    "v int AUTO_INCREMENT PRIMARY KEY": "NO / ok / ok / ok / ok / 1,2,20 / error ER_BAD_NULL_ERROR",
    "v int AUTO_INCREMENT UNIQUE": "NO / ok / ok / ok / ok / 1,2,20 / error ER_BAD_NULL_ERROR",
    "v int NULL AUTO_INCREMENT, UNIQUE (v)":
      "NO / ok / ok / ok / ok / 1,2,20 / error ER_BAD_NULL_ERROR",
    VIRTUAL: "error errno 1906 / ok / ok / error errno 1906",
  },
};
