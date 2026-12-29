// MariaDB 12.3.4's driver profile for `mysqlExecutor` (ADR 0012 Decision 4, rows 7, 10, 26–29,
// 33–35, after probes P2, P6, P15, P16, P18 and P19). Every field not listed here is MySQL's.
import { Effect } from "effect";

import { canonicalDatabaseSchema, dialect } from "@uncutsql/mariadb";
import { mariadbTrivia } from "@uncutsql/mariadb/tokens";
import { MysqlExecutionError, mysqlProfile, parseColumnType } from "@uncutsql/mysql-driver";
import type {
  ColumnDefaultReader,
  FingerprintQueries,
  InspectionQueries,
  MysqlDriverProfile,
  MysqlIntrospection,
  MysqlSessionSettings,
} from "@uncutsql/mysql-driver";

/** The environment variable that supplies the password when the target has none. */
export const passwordVariable = "UNCUTSQL_MARIADB_PASSWORD";

/** Refuses a server whose `VERSION()` is not `12.3.<patch>-MariaDB…` (row 33, M26). */
export const checkServerVersion = (version: string): Effect.Effect<void, MysqlExecutionError> =>
  version.startsWith("12.3.") && version.includes("-MariaDB")
    ? Effect.void
    : Effect.fail(
        new MysqlExecutionError({
          message: `@uncutsql/mariadb targets MariaDB 12.3 LTS (VERSION() is ${JSON.stringify(version)})`,
        }),
      );

/**
 * P2 and P18: the subset's `sql_mode`, `SET NAMES … COLLATE utf8mb4_uca1400_ai_ci`, mysql2's
 * `charset` option kept at `utf8mb4_0900_ai_ci` (mysql2 3.24.6 does not know the 1400 collation,
 * and the session's `SET NAMES` sets it), and MariaDB's default lock wait of one day lowered to 5 s.
 */
export const mariadbSessionSettings: MysqlSessionSettings = Object.freeze({
  clientCharset: mysqlProfile.session.clientCharset,
  defaultLockWaitTimeout: "86400",
  namesCollation: "utf8mb4_uca1400_ai_ci",
  sqlMode: mysqlProfile.session.sqlMode,
});

const integerWidth = /^(tinyint|smallint|mediumint|int|bigint)\(\d+\)/;

/**
 * P6: MariaDB writes display widths (`int(11)`, `int(10) unsigned`, `bigint(20)`, `year(4)`) and
 * `tinyint(1)` for `boolean`. The widths are dropped, then MySQL's parser applies.
 */
export const parseMariadbColumnType: MysqlIntrospection["parseColumnType"] = (columnType) => {
  const type = columnType.trim();
  if (type === "tinyint(1)") {
    return { name: "boolean" };
  }
  return parseColumnType(type === "year(4)" ? "year" : type.replace(integerWidth, "$1"));
};

const stringLiteral = /^'(?:[^'\\]|''|\\.)*'$/s;
const numberLiteral = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const currentTimestamp = /^current_timestamp(?:\(([0-6]?)\))?$/i;

/**
 * P15: SQL NULL and the text `NULL` are no default; `current_timestamp([n])` on `datetime` or
 * `timestamp` is `now`; a quoted string or a number is a literal; anything else (`(1 + 1)`,
 * `uuid()`) is an expression. MariaDB stores `DEFAULT ('t')` as `'t'`, so a parenthesized
 * constant reads back as a literal.
 */
export const mariadbColumnDefault: ColumnDefaultReader = ({ columnDefault, typeName }) => {
  if (columnDefault === undefined || columnDefault === "NULL") {
    return undefined;
  }
  const now = currentTimestamp.exec(columnDefault);
  if (now && (typeName === "datetime" || typeName === "timestamp")) {
    return { now: Number(now[1] || 0) };
  }
  return stringLiteral.test(columnDefault) || numberLiteral.test(columnDefault)
    ? { literal: null }
    : { expression: null };
};

/** Excludes the session's temporary tables, which `TABLES` lists as `TEMPORARY` (P16). */
const notTemporary = (schema: string, table: string): string =>
  `(${schema}, ${table}) NOT IN (SELECT TABLE_SCHEMA, TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_TYPE = 'TEMPORARY')`;

/**
 * MySQL's statements, except: `STATISTICS` has `IGNORED` and neither `EXPRESSION` nor `IS_VISIBLE`
 * (P15; an ignored index reads as invisible); `TABLE_CONSTRAINTS` has no `ENFORCED`; `TABLES`
 * skips temporary tables (P16).
 */
export const mariadbInspectionQueries: InspectionQueries = (databases) => {
  const inList = (column: string) => `${column} IN (${databases})`;
  return {
    ...mysqlProfile.introspection.queries(databases),
    statistics: `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS tbl, INDEX_NAME AS name,
      NON_UNIQUE AS nonUnique, COLUMN_NAME AS col, SUB_PART AS subPart, COLLATION AS coll,
      INDEX_TYPE AS indexType, IF(IGNORED = 'YES', 'NO', 'YES') AS visible, 0 AS isExpression
    FROM INFORMATION_SCHEMA.STATISTICS WHERE ${inList("TABLE_SCHEMA")}
    ORDER BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
    tableConstraints: `SELECT CONSTRAINT_SCHEMA AS db, TABLE_NAME AS tbl, CONSTRAINT_NAME AS name,
      'YES' AS enforced
    FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
    WHERE ${inList("CONSTRAINT_SCHEMA")} AND CONSTRAINT_TYPE = 'CHECK'`,
    tables: `SELECT t.TABLE_SCHEMA AS db, t.TABLE_NAME AS name, t.TABLE_TYPE AS type,
      t.ENGINE AS engine, t.CREATE_OPTIONS AS options, t.TABLE_COLLATION AS coll,
      c.CHARACTER_SET_NAME AS charset
    FROM INFORMATION_SCHEMA.TABLES t
    LEFT JOIN INFORMATION_SCHEMA.COLLATION_CHARACTER_SET_APPLICABILITY c
      ON c.FULL_COLLATION_NAME = t.TABLE_COLLATION
    WHERE ${inList("t.TABLE_SCHEMA")} AND t.TABLE_TYPE <> 'TEMPORARY'`,
  };
};

/** MariaDB 12.3.4's introspection; `INDEX_TYPE` HASH is `mysql:using` (ADR 0021 Decision 2). */
export const mariadbIntrospection: MysqlIntrospection = Object.freeze({
  columnDefault: mariadbColumnDefault,
  indexTypes: Object.freeze(["HASH"]),
  parseColumnType: parseMariadbColumnType,
  queries: mariadbInspectionQueries,
});

/**
 * MySQL's `column` and `view` statements, without temporary tables. `check` reads
 * `CHECK_CONSTRAINTS` alone, which has `TABLE_NAME` (row 28), without `LEVEL`, which a migrated
 * check reports differently from a created one. `STATISTICS` has no `EXPRESSION`, so there is no
 * `expression` kind.
 */
export const mariadbFingerprintQueries: FingerprintQueries = (databases) => {
  const inList = (column: string) => `${column} IN (${databases})`;
  const { view } = mysqlProfile.fingerprint(databases);
  return {
    check: `SELECT CONSTRAINT_SCHEMA AS db, TABLE_NAME AS tbl, CONSTRAINT_NAME AS name,
      CHECK_CLAUSE AS value
    FROM INFORMATION_SCHEMA.CHECK_CONSTRAINTS
    WHERE ${inList("CONSTRAINT_SCHEMA")} AND ${notTemporary("CONSTRAINT_SCHEMA", "TABLE_NAME")}`,
    column: `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS tbl, COLUMN_NAME AS name,
      GENERATION_EXPRESSION AS generation, COLUMN_DEFAULT AS dflt, EXTRA AS extra
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE ${inList("TABLE_SCHEMA")} AND ${notTemporary("TABLE_SCHEMA", "TABLE_NAME")}
      AND (COLUMN_DEFAULT IS NOT NULL OR EXTRA <> '' OR GENERATION_EXPRESSION <> '')`,
    ...(view === undefined ? {} : { view }),
  };
};

/**
 * MariaDB 12.3.4's driver profile: `@uncutsql/mariadb`'s dialect record name and canonical form
 * (history rows hold `dialect = 'mariadb'`), the `mariadb` scheme and
 * `UNCUTSQL_MARIADB_PASSWORD`, MySQL's four system databases (P19), the grammar's comment
 * rules for the script protocol, and guards that fail with `ER_CONSTRAINT_FAILED` and are removed
 * with `DROP CONSTRAINT` (MariaDB has no `DROP CHECK`).
 *
 * `externalTables` is deliberately absent: MariaDB has no `DECLARE EXTERNAL TABLE` subset, and
 * the shared executor refuses a run whose inputs carry externals before connecting rather than
 * leaking MySQL's external support through this profile.
 */
export const mariadbProfile: MysqlDriverProfile = Object.freeze({
  checkServerVersion,
  dataStatements: false,
  dialect: Object.freeze({ canonicalDatabaseSchema, name: dialect.name }),
  fingerprint: mariadbFingerprintQueries,
  guard: Object.freeze({ drop: "dropConstraint", violationErrno: 4025 }),
  introspection: mariadbIntrospection,
  // `GET_LOCK` refuses a negative timeout (NULL, warning 1411), so the wait is one year, issued
  // again; `max_statement_time` ends it with NULL.
  lock: Object.freeze({
    timeout: 31_536_000,
    withoutTimeLimit: (select: string) => `SET STATEMENT max_statement_time = 0 FOR ${select}`,
  }),
  passwordVariable,
  session: mariadbSessionSettings,
  systemDatabases: mysqlProfile.systemDatabases,
  targetScheme: "mariadb",
  trivia: mariadbTrivia,
});
