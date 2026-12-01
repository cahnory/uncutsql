// Catalog snapshot of a set of databases, for the native tests only (ADR 0009, Decision 7). Live
// introspection into a model belongs to the driver; this snapshot only compares two runs. The
// per-check default database is renamed `<default>`, so equal schemas give equal snapshots.
import type { Connection, RowDataPacket } from "mysql2/promise";

/** The name the per-check default database takes in a snapshot. */
export const defaultDatabase = "<default>";

const queries = {
  checkConstraints: `
    SELECT CONSTRAINT_SCHEMA AS \`schema\`, CONSTRAINT_NAME AS name, CHECK_CLAUSE AS clause
    FROM INFORMATION_SCHEMA.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA IN (?)`,
  columns: `
    SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS \`table\`, ORDINAL_POSITION AS position,
      COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
      COLUMN_DEFAULT AS \`default\`, EXTRA AS extra, CHARACTER_SET_NAME AS charset,
      COLLATION_NAME AS collation, GENERATION_EXPRESSION AS generation
    FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA IN (?)`,
  keyColumnUsage: `
    SELECT CONSTRAINT_SCHEMA AS \`schema\`, CONSTRAINT_NAME AS name, TABLE_NAME AS \`table\`,
      COLUMN_NAME AS \`column\`, ORDINAL_POSITION AS position,
      POSITION_IN_UNIQUE_CONSTRAINT AS uniquePosition,
      REFERENCED_TABLE_SCHEMA AS referencedSchema, REFERENCED_TABLE_NAME AS referencedTable,
      REFERENCED_COLUMN_NAME AS referencedColumn
    FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE WHERE CONSTRAINT_SCHEMA IN (?)`,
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
      EXPRESSION AS expression, SUB_PART AS subPart, COLLATION AS collation
    FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA IN (?)`,
  tableConstraints: `
    SELECT CONSTRAINT_SCHEMA AS \`schema\`, TABLE_NAME AS \`table\`, CONSTRAINT_NAME AS name,
      CONSTRAINT_TYPE AS type, ENFORCED AS enforced
    FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA IN (?)`,
  tables: `
    SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine,
      TABLE_COLLATION AS collation
    FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA IN (?)`,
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
