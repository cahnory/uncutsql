// Live introspection into the canonical model (ADR 0010 Decision 7, "Live introspection", item 1).
import { Effect, Result } from "effect";

import type {
  Constraint,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
  DatabaseView,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints, lowercaseAscii } from "@uncutsql/core/utils";
import { foreignKeyNeedsIndex } from "@uncutsql/mysql";
import type { CharsetDefaults, CharsetPair } from "@uncutsql/mysql";

import type { MysqlSession } from "./connection.ts";
import { describeCause, MysqlExecutionError } from "./error.ts";

/** The history tables of the connection's database, which introspection never reports. */
export const historyTables: readonly string[] = Object.freeze([
  "__uncutsql_migrations",
  "__uncutsql_progress",
]);

type Row = Readonly<Record<string, unknown>>;

/** A string literal for a session with ADR 0009's `sql_mode` (backslash escapes on). */
export const quoteString = (value: string): string =>
  `'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;

/** A quoted identifier. */
export const quoteName = (name: string): string => `\`${name.replaceAll("`", "``")}\``;

export const text = (value: unknown): string => {
  if (value === null || value === undefined) {
    return "";
  }
  return value instanceof Uint8Array ? new TextDecoder().decode(value) : String(value);
};

export const nullableText = (value: unknown): string | undefined =>
  value === null || value === undefined ? undefined : text(value);

/** The order of `canonicalDatabaseSchema`: the connection's database first, then database, name. */
const byIdentity = (left: TableIdentity, right: TableIdentity): number =>
  (left.schema === undefined ? 0 : 1) - (right.schema === undefined ? 0 : 1) ||
  compareCodePoints(left.schema ?? "", right.schema ?? "") ||
  compareCodePoints(left.name, right.name);

const byName = <T extends { readonly name: string }>(left: T, right: T): number =>
  compareCodePoints(left.name, right.name);

const unsupported = (kind: string, name: string) =>
  new MysqlExecutionError({ message: `Unsupported live schema object ${kind} ${name}` });

/** Runs one introspection query. */
export const query = (
  session: MysqlSession,
  sql: string,
  label: string,
): Effect.Effect<readonly Row[], MysqlExecutionError> =>
  Effect.tryPromise({
    catch: (cause) => new MysqlExecutionError({ message: `${label}: ${describeCause(cause)}` }),
    try: () => session.query(sql),
  });

// ---------------------------------------------------------------------------
// Refusals.

/** An object the model does not hold, or one of its attributes. */
export interface Refusal {
  readonly detail?: string;
  /** For example "partitioned table", "trigger", "column type geometry". */
  readonly kind: string;
  /** Qualified catalog name: database.object, then the sub-object. */
  readonly name: string;
  /** The unit that is dropped with it (see `unitKey`); absent when none is. */
  readonly unit?: string;
}

/**
 * The address of a unit, what `extract` keeps or omits as a whole. Tables and views share one
 * name space, so both are `relation` units.
 */
export const unitKey = (
  kind: "database" | "event" | "function" | "procedure" | "relation" | "trigger",
  database: string,
  name?: string,
): string => JSON.stringify([kind, database, name]);

/** The refusals of `inspectForExtract`, filled while the model is built. */
type Collection = Refusal[];

/** Without a collection, the refusal fails the introspection; with one, it is recorded. */
const refuse = (
  collection: Collection | undefined,
  refusal: Refusal,
): Effect.Effect<void, MysqlExecutionError> =>
  collection === undefined
    ? Effect.fail(unsupported(refusal.kind, refusal.name))
    : Effect.sync(() => {
        collection.push(refusal);
      });

// ---------------------------------------------------------------------------
// Column types.

const charsetTypes = new Set([
  "char",
  "varchar",
  "tinytext",
  "text",
  "mediumtext",
  "longtext",
  "enum",
  "set",
]);

const bareTypes = new Set([
  "float",
  "double",
  "date",
  "year",
  "json",
  "tinytext",
  "text",
  "mediumtext",
  "longtext",
  "tinyblob",
  "blob",
  "mediumblob",
  "longblob",
]);

/** The values of `enum('a','b''c')` as `COLUMN_TYPE` writes them, or `undefined`. */
const enumValues = (list: string): string[] | undefined => {
  const values: string[] = [];
  let index = 0;
  while (index < list.length) {
    if (list[index] !== "'") {
      return undefined;
    }
    let value = "";
    index += 1;
    for (;;) {
      if (index >= list.length) {
        return undefined;
      }
      const char = list[index]!;
      if (char === "'" && list[index + 1] === "'") {
        value += "'";
        index += 2;
      } else if (char === "\\" && index + 1 < list.length) {
        value += list[index + 1];
        index += 2;
      } else if (char === "'") {
        index += 1;
        break;
      } else {
        value += char;
        index += 1;
      }
    }
    values.push(value);
    if (index < list.length) {
      if (list[index] !== ",") {
        return undefined;
      }
      index += 1;
    }
  }
  return values.length > 0 ? values : undefined;
};

/**
 * The model data type of a `COLUMN_TYPE` in the closed list of ADR 0009 Decision 4, without
 * charset, or `undefined` for any other type. `tinyint(1)` is how MySQL stores `boolean`.
 */
export const parseColumnType = (
  columnType: string,
): { readonly [key: string]: SchemaValue } | undefined => {
  const type = columnType.trim();
  if (type === "tinyint(1)") {
    return { name: "boolean" };
  }
  let match = /^(tinyint|smallint|mediumint|int|bigint)( unsigned)?$/.exec(type);
  if (match) {
    return match[2] ? { name: match[1]!, unsigned: true } : { name: match[1]! };
  }
  match = /^decimal\((\d+),(\d+)\)$/.exec(type);
  if (match) {
    return { name: "decimal", precision: Number(match[1]), scale: Number(match[2]) };
  }
  match = /^(time|datetime|timestamp)(?:\(([0-6])\))?$/.exec(type);
  if (match) {
    return { fsp: Number(match[2] ?? 0), name: match[1]! };
  }
  match = /^(char|varchar|binary|varbinary)\((\d+)\)$/.exec(type);
  if (match) {
    return { length: Number(match[2]), name: match[1]! };
  }
  match = /^(enum|set)\((.*)\)$/s.exec(type);
  if (match) {
    const values = enumValues(match[2]!);
    return values === undefined ? undefined : { name: match[1]!, values };
  }
  return bareTypes.has(type) ? { name: type } : undefined;
};

/**
 * The model data type of a parsed `COLUMN_TYPE` with a row's charset pair attached, as
 * `liveColumn` projects it: the pair attaches only on a charset type and only when the row
 * carries both names. Shared with the external-table checker (src/externals.ts), which compares
 * a declared column against this same live projection, so the two never drift.
 */
export const projectColumnType = (
  parsed: { readonly [key: string]: SchemaValue },
  charset: string | undefined,
  collation: string | undefined,
): { readonly [key: string]: SchemaValue } =>
  charsetTypes.has(String(parsed["name"])) && charset !== undefined && collation !== undefined
    ? { ...parsed, charset, collation }
    : parsed;

// ---------------------------------------------------------------------------
// Queries.

/** The SQL list of `databases` as string literals, the argument of the profile's queries. */
export const databaseList = (databases: readonly string[]): string =>
  databases.map(quoteString).join(", ");

/** The statements `inspectDatabase` runs after the defaults, by name. */
export type InspectionQuery =
  | "columns"
  | "foreignKeys"
  | "objects"
  | "schemata"
  | "statistics"
  | "tableConstraints"
  | "tables"
  | "views";

/**
 * The introspection statements for `databases`, a list of string literals (`'shop', 'audit'`).
 * Each statement selects the aliases that MySQL's statements select.
 */
export type InspectionQueries = (databases: string) => Readonly<Record<InspectionQuery, string>>;

const mysqlInspectionQueries: InspectionQueries = (databases) => {
  const inList = (column: string) => `${column} IN (${databases})`;
  return {
    columns: `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS tbl, COLUMN_NAME AS name,
      COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra,
      CHARACTER_SET_NAME AS charset, COLLATION_NAME AS coll
    FROM INFORMATION_SCHEMA.COLUMNS WHERE ${inList("TABLE_SCHEMA")}
    ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
    foreignKeys: `SELECT k.CONSTRAINT_SCHEMA AS db, k.TABLE_NAME AS tbl, k.CONSTRAINT_NAME AS name,
      k.COLUMN_NAME AS col, k.REFERENCED_TABLE_SCHEMA AS refDb,
      k.REFERENCED_TABLE_NAME AS refTable, k.REFERENCED_COLUMN_NAME AS refCol,
      r.UPDATE_RULE AS onUpdate, r.DELETE_RULE AS onDelete
    FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
    JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS r
      ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
        AND r.TABLE_NAME = k.TABLE_NAME
    WHERE ${inList("k.CONSTRAINT_SCHEMA")} AND k.REFERENCED_TABLE_NAME IS NOT NULL
    ORDER BY k.CONSTRAINT_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
    objects: `SELECT 'trigger' AS kind, TRIGGER_SCHEMA AS db, TRIGGER_NAME AS name
      FROM INFORMATION_SCHEMA.TRIGGERS WHERE ${inList("TRIGGER_SCHEMA")}
    UNION ALL SELECT LOWER(ROUTINE_TYPE), ROUTINE_SCHEMA, ROUTINE_NAME
      FROM INFORMATION_SCHEMA.ROUTINES WHERE ${inList("ROUTINE_SCHEMA")}
    UNION ALL SELECT 'event', EVENT_SCHEMA, EVENT_NAME
      FROM INFORMATION_SCHEMA.EVENTS WHERE ${inList("EVENT_SCHEMA")}`,
    schemata: `SELECT SCHEMA_NAME AS name, DEFAULT_CHARACTER_SET_NAME AS charset,
      DEFAULT_COLLATION_NAME AS coll
    FROM INFORMATION_SCHEMA.SCHEMATA WHERE ${inList("SCHEMA_NAME")}`,
    statistics: `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS tbl, INDEX_NAME AS name,
      NON_UNIQUE AS nonUnique, COLUMN_NAME AS col, SUB_PART AS subPart, COLLATION AS coll,
      INDEX_TYPE AS indexType, IS_VISIBLE AS visible, EXPRESSION IS NOT NULL AS isExpression
    FROM INFORMATION_SCHEMA.STATISTICS WHERE ${inList("TABLE_SCHEMA")}
    ORDER BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
    tableConstraints: `SELECT CONSTRAINT_SCHEMA AS db, TABLE_NAME AS tbl, CONSTRAINT_NAME AS name,
      ENFORCED AS enforced
    FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
    WHERE ${inList("CONSTRAINT_SCHEMA")} AND CONSTRAINT_TYPE = 'CHECK'`,
    tables: `SELECT t.TABLE_SCHEMA AS db, t.TABLE_NAME AS name, t.TABLE_TYPE AS type,
      t.ENGINE AS engine, t.CREATE_OPTIONS AS options, t.TABLE_COLLATION AS coll,
      c.CHARACTER_SET_NAME AS charset
    FROM INFORMATION_SCHEMA.TABLES t
    LEFT JOIN INFORMATION_SCHEMA.COLLATION_CHARACTER_SET_APPLICABILITY c
      ON c.COLLATION_NAME = t.TABLE_COLLATION
    WHERE ${inList("t.TABLE_SCHEMA")}`,
    views: `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name, SECURITY_TYPE AS security,
      CHECK_OPTION AS checkOption
    FROM INFORMATION_SCHEMA.VIEWS WHERE ${inList("TABLE_SCHEMA")}`,
  };
};

/**
 * The `DatabaseView.options` of a `VIEWS` row (ADR 0021 Decision 5): `INVOKER` and a `LOCAL` or
 * `CASCADED` check option, the defaults `DEFINER` and `NONE` omitted.
 */
const viewOptions = (row: Row | undefined): { readonly [key: string]: SchemaValue } => {
  const security = text(row?.["security"]).toUpperCase();
  const check = text(row?.["checkOption"]).toUpperCase();
  return {
    ...(check === "LOCAL" || check === "CASCADED" ? { "mysql:checkOption": check } : {}),
    ...(security === "INVOKER" ? { "mysql:sqlSecurity": "INVOKER" } : {}),
  };
};

/** Properties of a column's `Default` constraint, or `undefined` for a column without default. */
export type ColumnDefaultReader = (column: {
  /** `COLUMN_DEFAULT`, `undefined` for SQL NULL. */
  readonly columnDefault: string | undefined;
  readonly extra: string;
  /** The model type name that the `COLUMN_TYPE` parser returned. */
  readonly typeName: string;
}) => { readonly [key: string]: SchemaValue } | undefined;

const timePattern = /^CURRENT_TIMESTAMP(?:\(([0-6])\))?$/i;

/**
 * MySQL's reading: SQL NULL is no default; `CURRENT_TIMESTAMP[(n)]` on a temporal column is
 * `now`; `DEFAULT_GENERATED` in `EXTRA` is an expression; anything else is a literal.
 */
const mysqlColumnDefault: ColumnDefaultReader = ({ columnDefault, extra, typeName }) => {
  if (columnDefault === undefined) {
    return undefined;
  }
  const now = timePattern.exec(columnDefault);
  return now && (typeName === "datetime" || typeName === "timestamp")
    ? { now: Number(now[1] ?? 0) }
    : /\bDEFAULT_GENERATED\b/i.test(extra)
      ? { expression: null }
      : { literal: null };
};

/** The introspection fields of a driver profile (ADR 0012 Decision 4). */
export interface MysqlIntrospection {
  /** Reads `COLUMN_DEFAULT` with `EXTRA`. */
  readonly columnDefault: ColumnDefaultReader;
  /**
   * The `INDEX_TYPE`s besides `BTREE` that the server keeps (none when absent), read as `mysql:using` on an index
   * that is not the primary key (ADR 0021 Decision 2). Any other type is refused by name.
   */
  readonly indexTypes?: readonly string[];
  /** The model data type of a `COLUMN_TYPE`, or `undefined` for an unsupported type. */
  readonly parseColumnType: (
    columnType: string,
  ) => { readonly [key: string]: SchemaValue } | undefined;
  readonly queries: InspectionQueries;
}

/** MySQL 8.4's introspection. */
export const mysqlIntrospection: MysqlIntrospection = Object.freeze({
  columnDefault: mysqlColumnDefault,
  // InnoDB in MySQL builds every index as BTREE and keeps no other type (ADR 0021, I1).
  indexTypes: Object.freeze([]),
  parseColumnType,
  queries: mysqlInspectionQueries,
});

const defaultsQuery =
  "SELECT DATABASE() AS db, @@character_set_server AS charset, @@collation_server AS coll";

// ---------------------------------------------------------------------------
// Model.

/** The live state of the introspected databases. */
export interface LiveSchema {
  /** The connection's database. */
  readonly database: string;
  /** The charset defaults that `canonicalDatabaseSchema` needs for the desired model. */
  readonly defaults: CharsetDefaults;
  /** The live databases in the shape of `canonicalDatabaseSchema(model, defaults)`. */
  readonly schema: DatabaseSchema;
}

const pairOptions = (pair: CharsetPair): { readonly [key: string]: SchemaValue } => ({
  "mysql:charset": pair.charset,
  "mysql:collation": pair.collation,
});

interface TableEntry {
  readonly columns: DatabaseColumn[];
  readonly constraints: Constraint[];
  readonly identity: TableIdentity;
  readonly indexes: DatabaseIndex[];
  readonly label: string;
  readonly pair: CharsetPair;
  /** The indexes among `indexes` that the model does not hold, when collecting. */
  readonly refused: { readonly index: DatabaseIndex; readonly refusal: Refusal }[];
  readonly unit: string;
}

const tableModel = (table: TableEntry): DatabaseTable => ({
  columns: table.columns,
  constraints: table.constraints.toSorted((left, right) =>
    compareCodePoints(String(left.properties["name"]), String(right.properties["name"])),
  ),
  identity: table.identity,
  ...(table.indexes.length ? { indexes: table.indexes.toSorted(byName) } : {}),
  name: table.identity.name,
  options: pairOptions(table.pair),
});

const onUpdatePattern = /\bon update CURRENT_TIMESTAMP(?:\(([0-6])\))?/i;

/** The model of a `COLUMNS` row, or the kind of what the model does not hold. */
const liveColumn = (
  introspection: MysqlIntrospection,
  row: Row,
): Result.Result<DatabaseColumn, string> => {
  const name = text(row["name"]);
  const extra = text(row["extra"]);
  if (/\bINVISIBLE\b/i.test(extra)) {
    return Result.fail("invisible column");
  }
  const parsed = introspection.parseColumnType(text(row["type"]));
  if (parsed === undefined) {
    return Result.fail(`column type ${text(row["type"])}`);
  }
  const typeName = String(parsed["name"]);
  const dataType = projectColumnType(
    parsed,
    nullableText(row["charset"]),
    nullableText(row["coll"]),
  );
  const constraints: Constraint[] = [];
  const generated = /\b(VIRTUAL|STORED) GENERATED\b/i.exec(extra);
  if (generated) {
    constraints.push({ kind: "Generated", properties: { storage: generated[1]!.toUpperCase() } });
  }
  if (text(row["nullable"]) === "NO") {
    constraints.push({ kind: "NotNull", properties: {} });
  }
  const fallback = generated
    ? undefined
    : introspection.columnDefault({ columnDefault: nullableText(row["dflt"]), extra, typeName });
  if (fallback !== undefined) {
    constraints.push({ kind: "Default", properties: fallback });
  }
  const onUpdate = onUpdatePattern.exec(extra);
  if (onUpdate) {
    constraints.push({ kind: "OnUpdate", properties: { now: Number(onUpdate[1] ?? 0) } });
  }
  if (/\bauto_increment\b/i.test(extra)) {
    constraints.push({ kind: "AutoIncrement", properties: {} });
  }
  return Result.succeed({ constraints, dataType, key: lowercaseAscii(name), name });
};

const tableKey = (db: unknown, name: unknown): string => JSON.stringify([text(db), text(name)]);

/**
 * Reads the connection's database and `databases` (the databases a desired model, the last history
 * snapshot or the progress snapshot names) into the canonical model, with the charset defaults.
 * Other databases are ignored, and so are the history tables. An unsupported live object fails
 * with "Unsupported live schema object <kind> <db.name>". `CHECK` names come from
 * `TABLE_CONSTRAINTS`, view identities from `TABLES` and view characteristics from `VIEWS`
 * (ADR 0021 Decision 5); the check clauses and view definitions
 * belong to `catalogFingerprint`. Requires a session set up by the driver. `introspection`
 * replaces the statements, the `COLUMN_TYPE` parser and the `COLUMN_DEFAULT` reader.
 */
export const inspectDatabase = (
  session: MysqlSession,
  databases: readonly string[] = [],
  introspection: MysqlIntrospection = mysqlIntrospection,
): Effect.Effect<LiveSchema, MysqlExecutionError> => inspect(session, databases, introspection);

/**
 * `inspectDatabase` for `extract`: the same statements and checks in the same order, but each
 * unsupported object is recorded, its unit dropped from the model and the reading continued. A
 * refused column, constraint or engine drops its table. A refused index drops only itself, unless
 * a foreign key needs it.
 */
export const inspectForExtract = (
  session: MysqlSession,
  databases: readonly string[],
  introspection: MysqlIntrospection,
): Effect.Effect<LiveSchema & { readonly refusals: readonly Refusal[] }, MysqlExecutionError> =>
  Effect.suspend(() => {
    const refusals: Collection = [];
    return Effect.map(inspect(session, databases, introspection, refusals), (live) => ({
      ...live,
      refusals,
    }));
  });

const inspect = (
  session: MysqlSession,
  databases: readonly string[],
  introspection: MysqlIntrospection,
  collection?: Collection,
): Effect.Effect<LiveSchema, MysqlExecutionError> =>
  Effect.gen(function* () {
    const [current] = yield* query(session, defaultsQuery, "Read the server defaults");
    const database = text(current?.["db"]);
    if (database === "") {
      return yield* Effect.fail(
        new MysqlExecutionError({ message: "The connection has no default database" }),
      );
    }
    const server = { charset: text(current?.["charset"]), collation: text(current?.["coll"]) };
    const names = [...new Set([database, ...databases])];
    const sql = introspection.queries(databaseList(names));
    const read = (key: InspectionQuery) => query(session, sql[key], `Introspect ${key}`);
    const label = (db: string, name: string) => `${db}.${name}`;
    const identityOf = (db: string, name: string): TableIdentity =>
      db === database ? { name } : { name, schema: db };
    const isHistory = (db: unknown, name: unknown) =>
      text(db) === database && historyTables.includes(text(name));

    for (const row of yield* read("objects")) {
      const kind = text(row["kind"]) as "event" | "function" | "procedure" | "trigger";
      const db = text(row["db"]);
      const name = text(row["name"]);
      yield* refuse(collection, { kind, name: label(db, name), unit: unitKey(kind, db, name) });
    }

    const schemata = yield* read("schemata");
    const pairs = new Map(
      schemata.map((row) => [
        text(row["name"]),
        { charset: text(row["charset"]), collation: text(row["coll"]) },
      ]),
    );
    const connection = pairs.get(database);
    if (connection === undefined) {
      return yield* Effect.fail(
        new MysqlExecutionError({ message: `Database ${database} is not in SCHEMATA` }),
      );
    }
    const namespaces: DatabaseNamespace[] = [...pairs]
      .filter(([name]) => name !== database)
      .map(([name, pair]) => ({ identity: { name }, name, options: pairOptions(pair) }))
      .toSorted(byName);

    const tables = new Map<string, TableEntry>();
    const views: DatabaseView[] = [];
    const viewRows = new Map(
      (yield* read("views")).map((row) => [tableKey(row["db"], row["name"]), row] as const),
    );
    for (const row of yield* read("tables")) {
      const db = text(row["db"]);
      const name = text(row["name"]);
      if (isHistory(db, name)) {
        continue;
      }
      if (text(row["type"]) === "VIEW") {
        const options = viewOptions(viewRows.get(tableKey(db, name)));
        views.push({
          identity: identityOf(db, name),
          name,
          ...(Object.keys(options).length ? { options } : {}),
          query: null,
        });
        continue;
      }
      const unit = unitKey("relation", db, name);
      const refused =
        text(row["type"]) !== "BASE TABLE"
          ? text(row["type"]).toLowerCase()
          : text(row["engine"]).toLowerCase() !== "innodb"
            ? `${text(row["engine"])} table`
            : /\bpartitioned\b/i.test(text(row["options"]))
              ? "partitioned table"
              : undefined;
      if (refused !== undefined) {
        yield* refuse(collection, { kind: refused, name: label(db, name), unit });
        continue;
      }
      tables.set(tableKey(db, name), {
        columns: [],
        constraints: [],
        identity: identityOf(db, name),
        indexes: [],
        label: label(db, name),
        pair: { charset: text(row["charset"]), collation: text(row["coll"]) },
        refused: [],
        unit,
      });
    }

    /** Refuses a member of a table that cannot be written without it. */
    const dropTable = (key: string, table: TableEntry, kind: string, member: string) =>
      Effect.map(
        refuse(collection, { kind, name: `${table.label}.${member}`, unit: table.unit }),
        () => {
          tables.delete(key);
        },
      );

    // Indexes, grouped by name; rows arrive in key-part order. They are read before the columns
    // so that a SPATIAL index is reported as such rather than through its spatial column type.
    const indexRows = new Map<
      string,
      { name: string; refused: string | undefined; rows: Row[]; table: TableEntry }
    >();
    for (const row of yield* read("statistics")) {
      const table = tables.get(tableKey(row["db"], row["tbl"]));
      if (table === undefined) {
        continue;
      }
      const name = text(row["name"]);
      const indexType = text(row["indexType"]).toUpperCase();
      const refused =
        indexType !== "BTREE" &&
        (name === "PRIMARY" || !(introspection.indexTypes ?? []).includes(indexType))
          ? name === "PRIMARY"
            ? `${indexType} primary key`
            : `${indexType} index`
          : text(row["visible"]) === "NO"
            ? "invisible index"
            : undefined;
      // A refused primary key is no index to leave out: its table goes with it.
      if (refused !== undefined && (collection === undefined || name === "PRIMARY")) {
        yield* dropTable(tableKey(row["db"], row["tbl"]), table, refused, name);
        continue;
      }
      const key = JSON.stringify([table.label, name]);
      const entry = indexRows.get(key) ?? { name, refused, rows: [], table };
      entry.rows.push(row);
      indexRows.set(key, entry);
    }
    const refusing = new Set<TableEntry>();
    for (const { name, refused, rows, table } of indexRows.values()) {
      const terms: SchemaValue[] = rows.map((row) => {
        const order = text(row["coll"]) === "D" ? { order: "DESC" } : {};
        if (Number(row["isExpression"]) === 1) {
          return { expression: null, ...order };
        }
        const subPart = row["subPart"];
        return {
          column: text(row["col"]),
          ...(subPart === null || subPart === undefined ? {} : { length: Number(subPart) }),
          ...order,
        };
      });
      const indexType = text(rows[0]!["indexType"]).toUpperCase();
      if (name === "PRIMARY") {
        table.constraints.push({ kind: "PrimaryKey", properties: { name, parts: terms } });
        continue;
      }
      const index: DatabaseIndex = {
        key: lowercaseAscii(name),
        name,
        ...(indexType === "BTREE" ? {} : { options: { "mysql:using": indexType } }),
        terms,
        unique: Number(rows[0]!["nonUnique"]) === 0,
        where: null,
      };
      table.indexes.push(index);
      if (refused !== undefined) {
        refusing.add(table);
        table.refused.push({
          index,
          refusal: { kind: refused, name: `${table.label}.${name}` },
        });
      }
    }

    for (const row of yield* read("columns")) {
      const key = tableKey(row["db"], row["tbl"]);
      const table = tables.get(key);
      if (table === undefined) {
        continue;
      }
      const column = liveColumn(introspection, row);
      if (Result.isFailure(column)) {
        yield* dropTable(key, table, column.failure, text(row["name"]));
        continue;
      }
      table.columns.push(column.success);
    }

    for (const row of yield* read("tableConstraints")) {
      const table = tables.get(tableKey(row["db"], row["tbl"]));
      if (table === undefined) {
        continue;
      }
      const name = text(row["name"]);
      if (text(row["enforced"]) === "NO") {
        yield* dropTable(tableKey(row["db"], row["tbl"]), table, "NOT ENFORCED check", name);
        continue;
      }
      table.constraints.push({ kind: "Check", properties: { name } });
    }

    const foreignKeys = new Map<
      string,
      { columns: string[]; properties: Row; referencedColumns: string[]; table: TableEntry }
    >();
    for (const row of yield* read("foreignKeys")) {
      const table = tables.get(tableKey(row["db"], row["tbl"]));
      if (table === undefined) {
        continue;
      }
      const name = text(row["name"]);
      const key = JSON.stringify([table.label, name]);
      const entry = foreignKeys.get(key) ?? {
        columns: [],
        properties: row,
        referencedColumns: [],
        table,
      };
      entry.columns.push(text(row["col"]));
      entry.referencedColumns.push(text(row["refCol"]));
      foreignKeys.set(key, entry);
    }
    for (const { columns, properties, referencedColumns, table } of foreignKeys.values()) {
      const referenced = text(properties["refDb"]);
      table.constraints.push({
        kind: "ForeignKey",
        properties: {
          columns,
          ...(referenced === database ? {} : { database: referenced }),
          name: text(properties["name"]),
          onDelete: text(properties["onDelete"]),
          onUpdate: text(properties["onUpdate"]),
          referencedColumns,
          table: text(properties["refTable"]),
        },
      });
    }

    // A foreign key needs some indexes, which is known once every foreign key is read.
    const allTables = [...tables.values()].map(tableModel);
    // A table that is dropped for another reason still reports its refused indexes.
    for (const table of refusing) {
      const key = tableKey(table.identity.schema ?? database, table.identity.name);
      const indexes = table.refused.map((item) => item.index);
      const needed = tables.has(key) && foreignKeyNeedsIndex(tableModel(table), indexes, allTables);
      for (const { refusal } of table.refused) {
        yield* refuse(
          collection,
          needed
            ? {
                ...refusal,
                detail: "a foreign key needs the index, so its table is left out",
                unit: table.unit,
              }
            : refusal,
        );
      }
      if (needed) {
        tables.delete(key);
      } else {
        const kept = table.indexes.filter((index) => !indexes.includes(index));
        table.indexes.splice(0, table.indexes.length, ...kept);
      }
    }

    const liveTables: DatabaseTable[] = [...tables.values()]
      .map(tableModel)
      .toSorted((left, right) => byIdentity(left.identity, right.identity));
    const sortedViews = views.toSorted((left, right) => byIdentity(left.identity, right.identity));
    return {
      database,
      defaults: { connection, server },
      schema: {
        namespaces,
        tables: liveTables,
        ...(sortedViews.length ? { views: sortedViews } : {}),
      },
    };
  });
