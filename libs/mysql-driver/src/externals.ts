// The check of external tables (ADR 0024 Decision 5, adapted by ADR 0065 Decision 10.4 under the
// Option A declaration contract): the declarations that generated migrations rely on, compared
// with the live INFORMATION_SCHEMA catalog without locking anything. The mismatch shape carries
// its external and its part (column, key or whole object) so that the ADR 0038 Decision 2
// preflight can attribute each mismatch to the migrations relying on it; that wiring, like
// public `supportsExternals` and the apply/CLI capability, is a later slice.
//
// Option A comparison rules, proven natively on MySQL 8.4 (libs/mysql/tests/native/externals.ts
// and native.test.ts): only an unpartitioned InnoDB BASE TABLE is FK-capable (views and
// non-InnoDB tables fail with errno 1824, a partitioned InnoDB table with errno 1506, and
// TABLES.CREATE_OPTIONS distinguishes partitioning, which TABLE_TYPE and ENGINE cannot see). A
// declared PRIMARY KEY or UNIQUE matches a live key on exactly the declared columns, in the
// declared order and arity: permuted and leading-subset references fail with errno 6125, and a
// non-lexical live key (b, a) satisfies only the (b, a) declaration, so parts compare in
// SEQ_IN_INDEX order, never sorted. Prefix (SUB_PART), functional or mixed (EXPRESSION) and
// nonunique (NON_UNIQUE) keys never satisfy a declaration. The live index name, the index-part
// COLLATION (A/D) and IS_VISIBLE are not declaration properties and are ignored: the proofs show
// DESC parts and a secondary invisible unique key satisfy the same ordered full-column
// declaration.
//
// Column charsets follow the user decision "Comparer si déclarée" (compare if declared,
// 2026-12-20). The declaration grammar reads CHARACTER SET and COLLATE in a column type through
// the shared type codec, and the model carries the resolved canonical pair, so a declared pair
// is reachable from authored declarations. When a declared column data type carries that pair,
// the check requires exact equality with the live COLUMNS.CHARACTER_SET_NAME and
// COLLATION_NAME, with pair-aware diagnostics (pair text is "charset/collation"). A column
// declared without a pair leaves it unspecified: the live effective pair is neither compared
// nor inherited, and no live pair is required. This is separate from the index-part COLLATION
// above, which stays ignored.
//
// TABLE_CONSTRAINTS is deliberately not read: the proofs show it reports a functional or mixed
// unique index as a plain UNIQUE, ENFORCED = YES row, so it cannot distinguish what
// STATISTICS.SUB_PART and EXPRESSION distinguish, and NON_UNIQUE already covers unique table
// constraints and standalone CREATE UNIQUE INDEX alike.
import { Effect } from "effect";

import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type { DatabaseExternals, DatabaseSchema, DatabaseTable, SchemaValue } from "@uncutsql/core";
import { compareCodePoints, lowercaseAscii } from "@uncutsql/core/utils";

import type { MysqlSession } from "./connection.ts";
import { MysqlExecutionError } from "./error.ts";
import { parseColumnType, projectColumnType, query, quoteString } from "./inspect.ts";

type Row = Readonly<Record<string, unknown>>;

const text = (value: unknown): string => {
  if (value === null || value === undefined) {
    return "";
  }
  return value instanceof Uint8Array ? new TextDecoder().decode(value) : String(value);
};

const nullish = (value: unknown): boolean => value === null || value === undefined;

const optionalText = (value: unknown): string | undefined =>
  nullish(value) ? undefined : text(value);

/** What of an external a mismatch is about. */
export type ExternalPart =
  | { readonly column: string; readonly kind: "column" }
  | { readonly columns: readonly string[]; readonly kind: "key"; readonly primary: boolean }
  /** A missing object, one of another kind, or any other whole-object mismatch. */
  | { readonly kind: "object" };

/** An external object: its identity among the externals, and its name in messages. */
export interface ExternalObject {
  readonly key: string;
  readonly label: string;
}

export interface ExternalMismatch {
  readonly external: ExternalObject;
  /** The whole mismatch, starting with the label of its external. */
  readonly message: string;
  readonly part: ExternalPart;
}

/** The catalog rows of one declared table, as the checker's statements read them. */
export interface ExternalCatalog {
  /** The INFORMATION_SCHEMA.COLUMNS rows, in ordinal order. */
  readonly columns: readonly Row[];
  /** The INFORMATION_SCHEMA.STATISTICS rows of the table, any order. */
  readonly statistics: readonly Row[];
  /** The INFORMATION_SCHEMA.TABLES row, absent when no object has the declared identity. */
  readonly table: Row | undefined;
}

const tableObject = (table: DatabaseTable): ExternalObject => ({
  key: `table ${tableKey(table.identity)}`,
  label:
    table.identity.schema === undefined
      ? `table ${table.name}`
      : `table ${table.identity.schema}.${table.name}`,
});

/** A mismatch of `external`, where `what` follows its label. */
const mismatchOf = (
  external: ExternalObject,
  what: string,
  part: ExternalPart = { kind: "object" },
): ExternalMismatch => ({ external, message: `${external.label} ${what}`, part });

/** The charset and collation names a model data type carries, each when present. */
interface PairNames {
  readonly charset?: string;
  readonly collation?: string;
}

/** The charset pair a model data type carries, declared or live-projected, each name when present. */
const pairOf = (dataType: SchemaValue): PairNames => {
  if (typeof dataType !== "object" || dataType === null || Array.isArray(dataType)) {
    return {};
  }
  const record = dataType as { readonly [key: string]: SchemaValue };
  return {
    ...(typeof record["charset"] === "string" ? { charset: record["charset"] } : {}),
    ...(typeof record["collation"] === "string" ? { collation: record["collation"] } : {}),
  };
};

/** A pair as message text: `charset/collation`, each present name, or "" when none. */
const pairText = ({ charset, collation }: PairNames): string =>
  [charset, collation].flatMap((name) => (name === undefined ? [] : [name])).join("/");

/**
 * The COLUMN_TYPE side of a model data type: the value without its charset pair. The pair is
 * never deleted silently — {@link pairOf} extracts it and the check compares it exactly when
 * the declaration carries one (module header, "Comparer si déclarée"); this projection is only
 * the COLUMN_TYPE half of the comparison, which ADR 0065 Decision 10.4 rules on `COLUMN_TYPE`.
 */
const baseType = (dataType: SchemaValue): SchemaValue => {
  if (typeof dataType !== "object" || dataType === null || Array.isArray(dataType)) {
    return dataType;
  }
  return Object.fromEntries(
    Object.entries(dataType).filter(([key]) => key !== "charset" && key !== "collation"),
  );
};

/**
 * The COLUMN_TYPE text of a model data type's base, mirroring `parseColumnType`'s closed list.
 * Message rendering only.
 */
const columnBaseText = (record: { readonly [key: string]: SchemaValue }, name: string): string => {
  const count = (key: string): number =>
    typeof record[key] === "number" ? Number(record[key]) : 0;
  switch (name) {
    case "decimal":
      return `decimal(${count("precision")},${count("scale")})`;
    case "time":
    case "datetime":
    case "timestamp": {
      const fsp = count("fsp");
      return fsp === 0 ? name : `${name}(${fsp})`;
    }
    case "char":
    case "varchar":
    case "binary":
    case "varbinary":
      return `${name}(${count("length")})`;
    case "enum":
    case "set": {
      const values = Array.isArray(record["values"]) ? record["values"] : [];
      return `${name}(${values.map((value) => quoteString(String(value))).join(",")})`;
    }
    default:
      return record["unsigned"] === true ? `${name} unsigned` : name;
  }
};

/**
 * A declared model data type as MySQL DDL writes it, pair included when carried: a declared
 * pair is never dropped from a diagnostic. The dialect exports no shared model-to-text
 * formatter (`fromDataType` stays internal to @uncutsql/mysql), so the base text mirrors
 * `parseColumnType`'s closed list here and that limitation stays explicit rather than silently
 * expanded into a new public path.
 */
const columnTypeText = (dataType: SchemaValue): string => {
  if (typeof dataType !== "object" || dataType === null || Array.isArray(dataType)) {
    return JSON.stringify(dataType);
  }
  const record = dataType as { readonly [key: string]: SchemaValue };
  const name = typeof record["name"] === "string" ? record["name"] : JSON.stringify(dataType);
  const { charset, collation } = pairOf(dataType);
  const pair =
    charset === undefined
      ? collation === undefined
        ? ""
        : ` collate ${collation}`
      : collation === undefined
        ? ` character set ${charset}`
        : ` character set ${charset} collate ${collation}`;
  return `${columnBaseText(record, name)}${pair}`;
};

/** Whether two column lists are equal in order and arity: no permutation, no leading subset. */
const orderedEqual = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((column, index) => column === right[index]);

interface LiveKey {
  readonly columns: readonly string[];
  /** Whether every part is a full column: no SUB_PART prefix and no EXPRESSION term. */
  readonly fullColumn: boolean;
  readonly primary: boolean;
  readonly unique: boolean;
}

/**
 * The live keys of a table's STATISTICS rows, grouped by index name with parts in SEQ_IN_INDEX
 * order. The index name only groups parts and recognizes PRIMARY; it is never compared with a
 * declaration, which names no key. COLLATION and IS_VISIBLE are not read at all.
 */
const liveKeys = (rows: readonly Row[]): readonly LiveKey[] => {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const name = text(row["name"]);
    const group = groups.get(name) ?? [];
    group.push(row);
    groups.set(name, group);
  }
  return [...groups.entries()].map(([name, parts]) => {
    const ordered = parts.toSorted(
      (left, right) => Number(left["position"]) - Number(right["position"]),
    );
    return {
      columns: ordered.map((row) => lowercaseAscii(text(row["col"]))),
      fullColumn: ordered.every(
        (row) => !nullish(row["col"]) && nullish(row["subPart"]) && nullish(row["expression"]),
      ),
      primary: name === "PRIMARY",
      unique: Number(ordered[0]?.["nonUnique"]) === 0,
    };
  });
};

/**
 * Every mismatch between one declared external table and its catalog rows, in declaration order:
 * the whole-object refusals first (missing, not a base table, not InnoDB, partitioned), then
 * each declared column (missing, type, declared charset pair, nullability), then each declared
 * key. Column names compare folded, as MySQL compares them case-insensitively and the model keys
 * are folded; a declared NOT NULL requires the live column to be NOT NULL, while a live NOT NULL
 * the declaration does not state is accepted, as ADR 0024 Decision 5 rules. A declared canonical
 * charset/collation pair is compared exactly with the live pair; an absent declared pair is
 * unspecified and the live effective pair is ignored. Extra live columns, keys and indexes are
 * ignored. The input is a validated Option A external model; malformed key properties never
 * match and report as a missing key rather than defecting.
 */
export const compareExternalTable = (
  table: DatabaseTable,
  catalog: ExternalCatalog,
): readonly ExternalMismatch[] => {
  const external = tableObject(table);
  if (table.identity.schema === undefined) {
    // The model layer refuses an unqualified declaration; this guard keeps a JSON-restored
    // model total. Which database the connection itself holds is the apply slice's check.
    return [mismatchOf(external, "is not qualified by a database")];
  }
  const row = catalog.table;
  if (row === undefined) {
    return [mismatchOf(external, "is missing")];
  }
  const type = text(row["type"]);
  if (type !== "BASE TABLE") {
    return [mismatchOf(external, `is a ${type.toLowerCase()}, not a base table`)];
  }
  const engine = text(row["engine"]);
  if (engine.toLowerCase() !== "innodb") {
    return [
      mismatchOf(
        external,
        engine === "" ? "has no engine, not InnoDB" : `is a ${engine} table, not InnoDB`,
      ),
    ];
  }
  if (/\bpartitioned\b/i.test(text(row["options"]))) {
    return [mismatchOf(external, "is a partitioned table")];
  }
  const mismatches: ExternalMismatch[] = [];
  for (const column of table.columns) {
    const live = catalog.columns.find((item) => lowercaseAscii(text(item["name"])) === column.key);
    const add = (what: string) =>
      mismatches.push(
        mismatchOf(external, `column ${column.name} ${what}`, {
          column: column.name,
          kind: "column",
        }),
      );
    if (live === undefined) {
      add("is missing");
      continue;
    }
    const actual = text(live["type"]);
    const parsed = parseColumnType(actual);
    // The live model value is the same projection introspection builds (inspect.ts
    // projectColumnType), so the check and liveColumn never drift on type knowledge. The
    // default MySQL 8.4 parser is used; a profile-threaded parser is an apply-integration gate.
    const liveType =
      parsed === undefined
        ? undefined
        : projectColumnType(parsed, optionalText(live["charset"]), optionalText(live["collation"]));
    const declaredPair = pairOf(column.dataType);
    if (declaredPair.charset !== undefined && declaredPair.collation === undefined) {
      // A half pair is malformed — the model gates refuse it — and fails closed here rather
      // than silently dropping the declared name.
      add(`declares charset ${declaredPair.charset} without a collation`);
    } else if (declaredPair.collation !== undefined && declaredPair.charset === undefined) {
      add(`declares collation ${declaredPair.collation} without a charset`);
    }
    if (
      liveType === undefined ||
      !schemaValueEqual(baseType(column.dataType), baseType(liveType))
    ) {
      add(`is ${actual}, declared ${columnTypeText(column.dataType)}`);
    } else if (declaredPair.charset !== undefined && declaredPair.collation !== undefined) {
      // "Comparer si déclarée": a declared canonical pair is compared exactly with the live
      // pair; an absent declared pair is unspecified, and the live effective pair is neither
      // compared nor inherited. The pair check runs only on a matching base type.
      const livePair = pairOf(liveType);
      if (
        livePair.charset !== declaredPair.charset ||
        livePair.collation !== declaredPair.collation
      ) {
        const found = pairText(livePair);
        add(
          found === ""
            ? `has no charset or collation, declared ${pairText(declaredPair)}`
            : `is ${found}, declared ${pairText(declaredPair)}`,
        );
      }
    }
    if (
      text(live["nullable"]) !== "NO" &&
      column.constraints.some((item) => item.kind === "NotNull")
    ) {
      add("is nullable, declared NOT NULL");
    }
  }
  const keys = liveKeys(catalog.statistics);
  const spellings = new Map(table.columns.map((column) => [column.key, column.name]));
  for (const constraint of table.constraints) {
    if (constraint.kind !== "PrimaryKey" && constraint.kind !== "Unique") {
      continue;
    }
    const primary = constraint.kind === "PrimaryKey";
    const raw: unknown = constraint.properties["columns"];
    const wellFormed =
      Array.isArray(raw) && raw.length > 0 && raw.every((item) => typeof item === "string");
    const declared = wellFormed ? (raw as readonly string[]) : [];
    // A declared UNIQUE is satisfied by the live primary key too, as ADR 0024 Decision 5 rules
    // for PostgreSQL; a declared PRIMARY KEY only by the live primary key.
    const found =
      wellFormed &&
      keys.some(
        (key) =>
          key.unique &&
          key.fullColumn &&
          (primary ? key.primary : true) &&
          orderedEqual(key.columns, declared),
      );
    if (!found) {
      const listed = wellFormed
        ? declared.map((key) => spellings.get(key) ?? key).join(", ")
        : String(raw);
      mismatches.push(
        mismatchOf(external, `has no ${primary ? "primary" : "unique"} key on (${listed})`, {
          columns: declared,
          kind: "key",
          primary,
        }),
      );
    }
  }
  return mismatches;
};

// The catalog statements, one per INFORMATION_SCHEMA table and declared table. STATISTICS
// reads no index-part COLLATION and no IS_VISIBLE: Option A ignores both (see the header).
// COLUMNS reads CHARACTER_SET_NAME and COLLATION_NAME for the declared-pair comparison.

const tablesQuery = (database: string, name: string): string =>
  `SELECT TABLE_TYPE AS type, ENGINE AS engine, CREATE_OPTIONS AS options
  FROM INFORMATION_SCHEMA.TABLES
  WHERE TABLE_SCHEMA = ${quoteString(database)} AND TABLE_NAME = ${quoteString(name)}`;

const columnsQuery = (database: string, name: string): string =>
  `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
    CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation
  FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = ${quoteString(database)} AND TABLE_NAME = ${quoteString(name)}
  ORDER BY ORDINAL_POSITION`;

const statisticsQuery = (database: string, name: string): string =>
  `SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, SEQ_IN_INDEX AS position,
    COLUMN_NAME AS col, SUB_PART AS subPart, EXPRESSION AS expression
  FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = ${quoteString(database)} AND TABLE_NAME = ${quoteString(name)}
  ORDER BY INDEX_NAME, SEQ_IN_INDEX`;

const checkTable = (session: MysqlSession, table: DatabaseTable) =>
  Effect.gen(function* () {
    const database = table.identity.schema;
    const external = tableObject(table);
    if (database === undefined) {
      return [mismatchOf(external, "is not qualified by a database")];
    }
    const label = `${database}.${table.name}`;
    const [row] = yield* query(
      session,
      tablesQuery(database, table.name),
      `Read INFORMATION_SCHEMA.TABLES for external table ${label}`,
    );
    if (row === undefined) {
      return [mismatchOf(external, "is missing")];
    }
    const columns = yield* query(
      session,
      columnsQuery(database, table.name),
      `Read INFORMATION_SCHEMA.COLUMNS for external table ${label}`,
    );
    const statistics = yield* query(
      session,
      statisticsQuery(database, table.name),
      `Read INFORMATION_SCHEMA.STATISTICS for external table ${label}`,
    );
    return compareExternalTable(table, { columns, statistics, table: row });
  });

/**
 * Every mismatch between `externals` and the live catalog, the tables in key order. Must run on
 * a session set up by the driver. Not checked, as ADR 0024 Decision 5 rules for PostgreSQL:
 * privileges and foreign-key type compatibility (the server fails at the statement), and locks
 * (the check reads the catalog without locking).
 *
 * Apply-integration gates, recorded for the later wiring slice and deliberately not solved in
 * this internal checker:
 * - an external whose database is the connection's own, which the static model cannot see;
 * - `lower_case_table_names` and identity-case folding of the declared database and table
 *   spellings — the catalog match is exact-spelling, and run-time `checkNameCase` covers
 *   managed names only, not externals;
 * - the active introspection profile — the check reads `COLUMN_TYPE` with the default MySQL
 *   8.4 `parseColumnType` and the shared `projectColumnType` projection, not a
 *   profile-threaded parser, so a custom `MysqlIntrospection.parseColumnType` is not honored
 *   yet.
 */
export const externalMismatches = (
  session: MysqlSession,
  externals: DatabaseExternals | undefined,
): Effect.Effect<readonly ExternalMismatch[], MysqlExecutionError> =>
  Effect.gen(function* () {
    const tables = (externals?.tables ?? []).toSorted((left, right) =>
      compareCodePoints(tableKey(left.identity), tableKey(right.identity)),
    );
    return [...(yield* Effect.forEach(tables, (table) => checkTable(session, table)))].flat();
  });

/** Fails with every mismatch of {@link externalMismatches} for the externals of `model`. */
export const checkExternals = (
  session: MysqlSession,
  model: DatabaseSchema,
): Effect.Effect<void, MysqlExecutionError> =>
  Effect.gen(function* () {
    const mismatches = yield* externalMismatches(session, model.externals);
    if (mismatches.length) {
      const list = mismatches.map(({ message }) => message).join("; ");
      return yield* Effect.fail(
        new MysqlExecutionError({
          message: `External objects do not match their declarations: ${list}`,
        }),
      );
    }
  });
