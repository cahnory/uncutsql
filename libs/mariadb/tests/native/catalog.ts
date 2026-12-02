// Catalog snapshot of a set of MariaDB databases, for the native tests only (ADR 0012 Decision 7,
// modeled on `libs/mysql/tests/native/catalog.ts`). Live introspection into a model belongs to the
// driver; this snapshot only compares two runs on the same server. The per-check default database
// is renamed `<default>`, so equal schemas give equal snapshots.
//
// MariaDB's catalog differs from MySQL's (ADR 0012 rows 26–29, probes P15 and P16):
// - `STATISTICS` has `IGNORED`, and neither `EXPRESSION` nor `IS_VISIBLE`;
// - `CHECK_CONSTRAINTS` has `TABLE_NAME` and `LEVEL` (`Column` or `Table`);
// - `COLUMN_DEFAULT` quotes string literals and spells a NULL default `NULL`; it is compared as text;
// - `VIEW_DEFINITION` is opaque text (qualified columns, no introducers);
// - `TABLE_CONSTRAINTS` has no `ENFORCED`;
// - temporary tables are listed as `TEMPORARY`, and every query skips them.
import type { Connection, RowDataPacket } from "mysql2/promise";

/** The name the per-check default database takes in a snapshot. */
export const defaultDatabase = "<default>";

/** Excludes the session's temporary tables, which `TABLES` lists as `TEMPORARY` (P16). */
const notTemporary = (schema: string, table: string): string =>
  `(${schema}, ${table}) NOT IN (SELECT TABLE_SCHEMA, TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
    WHERE TABLE_TYPE = 'TEMPORARY')`;

const queries = {
  checkConstraints: `
    SELECT CONSTRAINT_SCHEMA AS \`schema\`, TABLE_NAME AS \`table\`, CONSTRAINT_NAME AS name,
      LEVEL AS level, CHECK_CLAUSE AS clause
    FROM INFORMATION_SCHEMA.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA IN (?)
      AND ${notTemporary("CONSTRAINT_SCHEMA", "TABLE_NAME")}`,
  columns: `
    SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS \`table\`, ORDINAL_POSITION AS position,
      COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
      COLUMN_DEFAULT AS \`default\`, EXTRA AS extra, CHARACTER_SET_NAME AS charset,
      COLLATION_NAME AS collation, GENERATION_EXPRESSION AS generation
    FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA IN (?)
      AND ${notTemporary("TABLE_SCHEMA", "TABLE_NAME")}`,
  keyColumnUsage: `
    SELECT CONSTRAINT_SCHEMA AS \`schema\`, CONSTRAINT_NAME AS name, TABLE_NAME AS \`table\`,
      COLUMN_NAME AS \`column\`, ORDINAL_POSITION AS position,
      POSITION_IN_UNIQUE_CONSTRAINT AS uniquePosition,
      REFERENCED_TABLE_SCHEMA AS referencedSchema, REFERENCED_TABLE_NAME AS referencedTable,
      REFERENCED_COLUMN_NAME AS referencedColumn
    FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE WHERE CONSTRAINT_SCHEMA IN (?)
      AND ${notTemporary("TABLE_SCHEMA", "TABLE_NAME")}`,
  referentialConstraints: `
    SELECT CONSTRAINT_SCHEMA AS \`schema\`, CONSTRAINT_NAME AS name, TABLE_NAME AS \`table\`,
      UNIQUE_CONSTRAINT_SCHEMA AS uniqueSchema, UNIQUE_CONSTRAINT_NAME AS uniqueName,
      REFERENCED_TABLE_NAME AS referencedTable, MATCH_OPTION AS \`match\`,
      UPDATE_RULE AS onUpdate, DELETE_RULE AS onDelete
    FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA IN (?)`,
  schemata: `
    SELECT SCHEMA_NAME AS name, DEFAULT_CHARACTER_SET_NAME AS charset,
      DEFAULT_COLLATION_NAME AS collation
    FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME IN (?)`,
  statistics: `
    SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS \`table\`, INDEX_NAME AS name,
      NON_UNIQUE AS nonUnique, SEQ_IN_INDEX AS position, COLUMN_NAME AS \`column\`,
      SUB_PART AS subPart, COLLATION AS collation, IGNORED AS ignored
    FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA IN (?)
      AND ${notTemporary("TABLE_SCHEMA", "TABLE_NAME")}`,
  tableConstraints: `
    SELECT CONSTRAINT_SCHEMA AS \`schema\`, TABLE_NAME AS \`table\`, CONSTRAINT_NAME AS name,
      CONSTRAINT_TYPE AS type
    FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA IN (?)
      AND ${notTemporary("TABLE_SCHEMA", "TABLE_NAME")}`,
  tables: `
    SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine,
      TABLE_COLLATION AS collation
    FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA IN (?) AND TABLE_TYPE <> 'TEMPORARY'`,
  views: `
    SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS name, VIEW_DEFINITION AS definition,
      SECURITY_TYPE AS security, CHECK_OPTION AS checkOption
    FROM INFORMATION_SCHEMA.VIEWS WHERE TABLE_SCHEMA IN (?)`,
} as const;

export type CatalogSnapshot = {
  readonly [K in keyof typeof queries]: readonly Readonly<Record<string, unknown>>[];
};

/** Replaces every occurrence of the default database name in a value with `<default>`. */
const relative = (value: unknown, name: string): unknown => {
  if (Buffer.isBuffer(value)) {
    return relative(value.toString("utf8"), name);
  }
  return typeof value === "string" ? value.replaceAll(name, defaultDatabase) : value;
};

const compareRows = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Reads the catalog snapshot of `databases`, which must include the default database of
 * `client`. Rows are plain objects sorted by their JSON text, so `deepEqual` compares values only.
 */
export const catalogSnapshot = async (
  client: Connection,
  databases: readonly string[],
): Promise<CatalogSnapshot> => {
  const [current] = await client.query<RowDataPacket[]>("SELECT DATABASE() AS name");
  const name = String(current[0]?.["name"]);
  const entries: [string, readonly Record<string, unknown>[]][] = [];
  for (const [key, sql] of Object.entries(queries)) {
    const [rows] = await client.query<RowDataPacket[]>(sql, [[name, ...databases]]);
    const renamed = rows.map((row) =>
      Object.fromEntries(Object.entries(row).map(([column, v]) => [column, relative(v, name)])),
    );
    entries.push([
      key,
      renamed
        .map((row) => [JSON.stringify(row), row] as const)
        .toSorted(([a], [b]) => compareRows(a, b))
        .map(([, row]) => row),
    ]);
  }
  return Object.fromEntries(entries) as CatalogSnapshot;
};
