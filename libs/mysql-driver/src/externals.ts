// The check of external tables (ADR 0024 Decision 5, adapted by ADR 0065 Decision 10.4 under the
// Option A declaration contract): the declarations that generated migrations rely on, compared
// with the live INFORMATION_SCHEMA catalog without locking anything, and the reports that
// attribute each mismatch to the migrations relying on it (ADR 0038 Decisions 2 and 3, adapted
// to MySQL's per-statement commits).
//
// The check reads through `ExternalCheckOptions`: the actual connection identity (DATABASE() and
// lower_case_table_names, read together in connection.ts), the active profile's COLUMN_TYPE
// parser, and the profile's catalog query builders. The catalog side of the identity — the
// SCHEMATA spellings — is read separately, only when a check actually resolves external table
// identities (see externalMismatches), so runs without externals issue no catalog statements and
// the basic identity read plus the name-case rule keep their established first position. A
// profile without the `externalTables` capability refuses a run whose inputs carry externals
// before connecting (profile.ts); this module never invents a default identity or parser.
//
// Identity resolution is connection/case-aware under the per-part external relation (decision
// item 11, fail-closed non-ASCII): setting 0 keeps every part exact; settings 1 and 2 fold ASCII
// parts with the proven ASCII fold and keep non-ASCII parts EXACT — unproven non-ASCII aliases
// are refused, never folded, and no complete Unicode mapping is invented. The historical
// JavaScript connection-name fold (foldConnectionName) is NOT this relation: lockName and the
// managed folding keep its bytes, and this module never calls it. The TABLES statement is a
// broad candidate read with NO case predicate: no SQL-side case mapping (LOWER or a collation)
// is proven to agree with the server's own fold for every Unicode name (context-sensitive final
// sigma, İ expanding to i + U+0307, …), so any SQL-side prefilter could false-negative a
// candidate; the relation is applied in JavaScript to the broad rows, and repeat checks reread
// the broad statement uncached to observe intervening changes. One relation-match resolves the
// table, and its ACTUAL returned TABLE_SCHEMA/TABLE_NAME spelling drives the COLUMNS and
// STATISTICS reads; more than one match is ambiguous and fails closed. Zero matches are an
// ordinary "is missing" ONLY when non-ASCII aliasing is ruled out by the evidence — no
// possibly-aliasing candidate row exists, or the declaration and every possibly-aliasing
// candidate are all-ASCII, where the proven fold is complete on both sides; otherwise the check
// refuses with a truthful disjunction ("is missing or has an unproven non-ASCII alias …"), which
// never claims an alias exists, only that the declaration and catalog evidence cannot rule one
// out. Those follow-ups select TABLE_SCHEMA/TABLE_NAME and the check filters their rows by the
// resolved identity exactly: their plain-equality WHERE is only a superset prefilter (any
// collation returns the exact rows; a case-insensitive one also returns case variants), so at
// setting 0 the case variants app.P and app.p never mix their columns or keys. Rejections split
// into two passes. The STATIC pass needs no catalog read and runs first: unqualified identities,
// unsupported non-table external kinds, folded duplicate identities, and externals owned by the
// connection database through DATABASE()'s own connection spelling — any static rejection fails
// the whole check with zero catalog statements. The OWNERSHIP pass is the one documented
// exception that must read the catalog: recognizing the connection database by the spelling
// INFORMATION_SCHEMA.SCHEMATA retains (so an exact non-ASCII match can never bypass ownership)
// requires the SCHEMATA read, which therefore runs only after the static pass found nothing and
// at least one table remains, and always before the broad TABLES read. When neither spelling
// relation-matches: setting 0 is exact and decides; two all-ASCII spellings are decided by the
// proven fold; everything else — any non-ASCII part on either side — is UNRESOLVED and fails
// closed with its own dedicated refusal rather than proceeding as an external. No rule clears a
// declaration by relation-matching some OTHER catalog row: that would assume the server refuses
// every fold-duplicate schema name, proven for ASCII pairs only, so potentially aliasing rows
// are never treated as proof of distinctness.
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
//
// Reports come in two forms. The fresh locked preflight of a genuinely fresh run (no prior
// progress or DDL) keeps ADR 0038 Decision 2's attribution and headers (`formatExternalsReport`).
// Every other check — the preflight of a run with prior progress or DDL, the per-migration
// repeats, and the no-op recheck — uses single-migration attribution and truthful non-fresh
// wording (`formatRepeatExternalsReport`): MySQL commits each DDL statement, so such a failure
// must not claim that nothing was applied or rolled back; it says no further statement was run,
// and the executor's existing committed-migration information stays intact.
import { Effect } from "effect";

import { functionKey, schemaValueEqual, tableKey } from "@uncutsql/core";
import type {
  DatabaseEnum,
  DatabaseExtension,
  DatabaseExternals,
  DatabaseFunction,
  DatabaseSchema,
  DatabaseTable,
  MigrationSource,
  SchemaValue,
} from "@uncutsql/core";
import { compareCodePoints, lowercaseAscii } from "@uncutsql/core/utils";

import type { MysqlSession } from "./connection.ts";
import { readConnectionCatalogIdentity } from "./connection.ts";
import { MysqlExecutionError } from "./error.ts";
import { projectColumnType, query, quoteString } from "./inspect.ts";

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
  /** The INFORMATION_SCHEMA.COLUMNS rows of the resolved identity, in ordinal order. */
  readonly columns: readonly Row[];
  /** The INFORMATION_SCHEMA.STATISTICS rows of the resolved identity, any order. */
  readonly statistics: readonly Row[];
  /** The resolved INFORMATION_SCHEMA.TABLES row, absent when no candidate matched. */
  readonly table: Row | undefined;
}

/** The catalog statements of the external check, by INFORMATION_SCHEMA table. */
export interface ExternalCatalogQueries {
  /**
   * The COLUMNS rows of a resolved table, by its actual catalog spelling. Selects TABLE_SCHEMA
   * and TABLE_NAME so the checker can filter the rows by the resolved identity exactly.
   */
  readonly columns: (database: string, name: string) => string;
  /**
   * The STATISTICS rows of a resolved table, by its actual catalog spelling. Selects
   * TABLE_SCHEMA and TABLE_NAME so the checker can filter the rows by the resolved identity
   * exactly.
   */
  readonly statistics: (database: string, name: string) => string;
  /**
   * The broad TABLES candidate read: every visible table row, with no case predicate. The checker
   * applies the per-part external relation in JavaScript; no SQL-side case mapping is proven to
   * agree with the server's own fold for every Unicode name, so none may prefilter. The read is
   * intentionally a superset of any folding: its cost scales with the catalog rows visible to the
   * connection, and repeat checks intentionally reread it (no cross-repeat caching) so an
   * intervening change to an external table is observed before the next statement.
   */
  readonly tables: () => string;
}

/** The connection identity and catalog access the external check reads through. */
export interface ExternalCheckOptions {
  /** The actual connection database, as DATABASE() returns it. */
  readonly connectionDatabase: string;
  readonly lowerCaseTableNames: number;
  /** The active profile's COLUMN_TYPE parser. */
  readonly parseColumnType: (
    columnType: string,
  ) => { readonly [key: string]: SchemaValue } | undefined;
  readonly queries: ExternalCatalogQueries;
}

/**
 * The options of one check after its catalog identity read: the basic options plus the connection
 * database's catalog spelling read from the session (see {@link externalMismatches}). Internal:
 * callers build only the basic options; the catalog side is read only when a check actually
 * resolves table identities and the static pass found nothing, so runs without externals issue
 * no catalog statements.
 */
interface ResolvedExternalCheckOptions extends ExternalCheckOptions {
  /**
   * The connection database's catalog spelling (the `SCHEMATA` row the server flagged as
   * current), or `null` when zero or several rows were flagged — unresolved, and every
   * non-ASCII-involved ownership then fails closed.
   */
  readonly connectionCatalogDatabase: string | null;
}

/** A migration of a run and what the SQL it runs relies on: without `externals`, everything. */
export interface ExternalReliance {
  readonly externals?: DatabaseExternals | undefined;
  readonly id: number;
}

/** Whether an identity part is pure ASCII — the only case mapping proven against the server. */
const isAsciiPart = (part: string): boolean => {
  for (const character of part) {
    if ((character.codePointAt(0) ?? 0) > 0x7f) {
      return false;
    }
  }
  return true;
};

/** The proven ASCII case fold: ASCII letters only, every other code point left untouched. */
const asciiFoldPart = (part: string): string =>
  part.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/**
 * The canonical form of one external identity part under the per-part relation (decision item
 * 11, fail-closed non-ASCII). Setting 0 keeps the exact spelling; settings 1 and 2 fold ASCII
 * parts with the proven ASCII fold and keep non-ASCII parts EXACT — unproven non-ASCII aliases
 * are refused, never folded, and no complete Unicode mapping is invented. Two parts are
 * relation-equal exactly when their canonical forms are equal, so keys built from these forms
 * (ownership, duplicates, reliance attribution, table object keys) all use the same relation.
 * This relation is external-identity only: `foldConnectionName` and `lockName` keep their
 * historical bytes for managed names, and managed folding is unchanged.
 */
const externalPartKey = (part: string, lowerCaseTableNames: number): string =>
  lowerCaseTableNames === 0 || !isAsciiPart(part) ? part : asciiFoldPart(part);

/** Whether two identity parts are equal under the per-part external relation. */
const externalPartsEqual = (left: string, right: string, lowerCaseTableNames: number): boolean =>
  externalPartKey(left, lowerCaseTableNames) === externalPartKey(right, lowerCaseTableNames);

/**
 * Whether two identity parts could be server-fold aliases of each other: relation-equal, or
 * either side non-ASCII, whose server fold is unproven. This invents no mapping — it only
 * refuses to rule aliasing out where the proven ASCII fold cannot decide.
 */
const couldAliasPart = (left: string, right: string, lowerCaseTableNames: number): boolean =>
  externalPartsEqual(left, right, lowerCaseTableNames) || !isAsciiPart(left) || !isAsciiPart(right);

/**
 * Whether non-ASCII aliasing is RULED OUT for an unresolved declaration, from both the
 * declaration and the candidate evidence (decision item 11). Aliasing is ruled out only when no
 * possibly-aliasing candidate row exists (nothing visible to alias to), or when the declaration
 * and every possibly-aliasing candidate are all-ASCII, where the proven fold is complete on
 * both sides. A candidate is possibly-aliasing when both of its parts could alias the
 * declaration's parts; a row in a proven-distinct all-ASCII schema is not evidence. Everything
 * else cannot rule aliasing out and gets the dedicated truthful refusal, which claims no alias
 * exists — only that the evidence cannot rule one out.
 */
const aliasingRuledOut = (
  candidates: readonly Row[],
  database: string,
  name: string,
  lowerCaseTableNames: number,
): boolean => {
  const relevant = candidates.filter(
    (row) =>
      couldAliasPart(database, text(row["db"]), lowerCaseTableNames) &&
      couldAliasPart(name, text(row["name"]), lowerCaseTableNames),
  );
  if (relevant.length === 0) {
    return true;
  }
  const declarationNonAscii = !isAsciiPart(database) || !isAsciiPart(name);
  const candidateNonAscii = relevant.some(
    (row) => !isAsciiPart(text(row["db"])) || !isAsciiPart(text(row["name"])),
  );
  return !declarationNonAscii && !candidateNonAscii;
};

/**
 * An external table's identity for attribution and its name in messages. The key canonicalizes
 * the database and name with the per-part external relation, so a migration's relied declaration
 * matches the checked declaration under the same relation at every setting; the label keeps the
 * declared spelling. At setting 0 the key is exactly core's `table ${tableKey(identity)}`, and
 * for all-ASCII identities at settings 1 and 2 it is byte-identical to the historical
 * connection-name fold.
 */
const tableObject = (table: DatabaseTable, options: ExternalCheckOptions): ExternalObject => {
  const identity = table.identity;
  const key = (name: string) => externalPartKey(name, options.lowerCaseTableNames);
  return {
    key: `table ${JSON.stringify([
      identity.catalog ?? null,
      identity.schema === undefined ? null : key(identity.schema),
      key(identity.name),
    ])}`,
    label:
      identity.schema === undefined
        ? `table ${table.name}`
        : `table ${identity.schema}.${table.name}`,
  };
};

// The non-table kinds are rejected before any query; their objects exist so that attribution
// still names them truthfully in a report over a JSON-restored model.

const functionObject = (fn: DatabaseFunction): ExternalObject => ({
  key: `function ${functionKey(fn)}`,
  label: `function ${fn.identity.schema === undefined ? "" : `${fn.identity.schema}.`}${fn.name}`,
});

const enumObject = (item: DatabaseEnum): ExternalObject => ({
  key: `type ${tableKey(item.identity)}`,
  label: `type ${item.identity.schema === undefined ? "" : `${item.identity.schema}.`}${item.name}`,
});

const extensionObject = (extension: DatabaseExtension): ExternalObject => ({
  key: `extension ${extension.name}`,
  label: `extension ${extension.name}`,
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
 * The COLUMN_TYPE text of a model data type's base, mirroring the closed list the active
 * parser reads. Message rendering only.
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
 * formatter (`fromDataType` stays internal to @uncutsql/mysql), so the base text mirrors the
 * parser's closed list here and that limitation stays explicit rather than silently expanded
 * into a new public path.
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
 * order, whatever their arrival order. The index name only groups parts and recognizes PRIMARY;
 * it is never compared with a declaration, which names no key. COLLATION and IS_VISIBLE are not
 * read at all.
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
 * charset/collation pair is compared exactly with the live pair through the active profile's
 * parser and the shared `projectColumnType` projection; an absent declared pair is unspecified
 * and the live effective pair is ignored. Extra live columns, keys and indexes are ignored. The
 * input is a validated Option A external model; malformed key properties never match and report
 * as a missing key rather than defecting.
 */
export const compareExternalTable = (
  table: DatabaseTable,
  catalog: ExternalCatalog,
  options: ExternalCheckOptions,
): readonly ExternalMismatch[] => {
  const external = tableObject(table, options);
  if (table.identity.schema === undefined) {
    // The model layer refuses an unqualified declaration; this guard keeps a JSON-restored
    // model total.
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
    const parsed = options.parseColumnType(actual);
    // The live model value is the same projection introspection builds (inspect.ts
    // projectColumnType), so the check and liveColumn never drift on type knowledge.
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

/**
 * MySQL 8.4's external-check catalog statements (ADR 0065 Decision 10.4), the `externalTables`
 * capability of mysqlProfile. The TABLES statement is a broad candidate read with no case
 * predicate — intentionally a superset of the JavaScript Unicode folding, at a cost that scales
 * with the visible catalog rows; repeat checks reread it on purpose (no caching) to observe
 * intervening changes. The COLUMNS and STATISTICS statements take a resolved table's ACTUAL
 * spelling; their plain-equality WHERE is a superset prefilter (any collation returns the exact
 * rows), and both select TABLE_SCHEMA and TABLE_NAME so the checker filters the rows by the
 * resolved identity exactly — at setting 0 the case variants app.P and app.p never mix.
 * STATISTICS reads no index-part COLLATION and no IS_VISIBLE: Option A ignores both (see the
 * header).
 */
export const mysqlExternalCatalogQueries: ExternalCatalogQueries = Object.freeze({
  columns: (database: string, name: string) =>
    `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS tbl, COLUMN_NAME AS name, COLUMN_TYPE AS type,
      IS_NULLABLE AS nullable, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = ${quoteString(database)} AND TABLE_NAME = ${quoteString(name)}
    ORDER BY ORDINAL_POSITION`,
  statistics: (database: string, name: string) =>
    `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS tbl, INDEX_NAME AS name, NON_UNIQUE AS nonUnique,
      SEQ_IN_INDEX AS position, COLUMN_NAME AS col, SUB_PART AS subPart, EXPRESSION AS expression
    FROM INFORMATION_SCHEMA.STATISTICS
    WHERE TABLE_SCHEMA = ${quoteString(database)} AND TABLE_NAME = ${quoteString(name)}
    ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
  tables: () =>
    `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine, CREATE_OPTIONS AS options
    FROM INFORMATION_SCHEMA.TABLES`,
});

/**
 * Whether a declaration's schema is the connection database, which is always managed. The
 * connection database is recognized by BOTH its actual spellings — DATABASE()'s connection
 * spelling (decided statically, before any catalog read, in {@link staticMismatches}) and the
 * catalog spelling INFORMATION_SCHEMA.SCHEMATA retains, read independently in connection.ts —
 * under the per-part relation, so an exact non-ASCII match can never bypass ownership (the
 * setting-2 reproduction: DATABASE() = i, catalog TABLE_SCHEMA = İ, declaration İ.own). When
 * neither spelling relation-matches: setting 0 is exact and decides; two all-ASCII spellings are
 * decided by the proven fold — which already said no match, and the catalog spelling of the same
 * database folds identically, so no catalog row can re-match an all-ASCII declaration the
 * connection spelling refused. Everything else — any non-ASCII part on either side — is
 * UNRESOLVED and fails closed. No clearance rule infers distinctness from a relation-matching
 * catalog row OTHER than the connection database's: that would assume the server refuses every
 * fold-duplicate schema name, which is proven for ASCII pairs only — not for non-ASCII alias
 * pairs — so potentially aliasing rows are never treated as proof of distinctness.
 */
const connectionOwnership = (
  database: string,
  options: ResolvedExternalCheckOptions,
): "distinct" | "owned" | "unresolved" => {
  const setting = options.lowerCaseTableNames;
  if (externalPartsEqual(database, options.connectionDatabase, setting)) {
    return "owned";
  }
  const catalog = options.connectionCatalogDatabase;
  if (catalog !== null && externalPartsEqual(database, catalog, setting)) {
    return "owned";
  }
  if (setting === 0) {
    return "distinct";
  }
  if (isAsciiPart(database) && isAsciiPart(options.connectionDatabase)) {
    return "distinct";
  }
  return "unresolved";
};

/**
 * The STATIC rejections, decided from the declarations alone — no catalog read: unqualified
 * identities, externals owned by the connection database through DATABASE()'s own connection
 * spelling, duplicate identities under the per-part relation, and unsupported non-table kinds.
 * Any static rejection fails the whole check with zero catalog statements. Ownership against the
 * catalog spelling is deliberately NOT decided here — it needs the SCHEMATA read (see
 * {@link ownershipMismatches}).
 */
const staticMismatches = (
  externals: DatabaseExternals | undefined,
  tables: readonly DatabaseTable[],
  options: ExternalCheckOptions,
): readonly ExternalMismatch[] => {
  const mismatches: ExternalMismatch[] = [];
  const seen = new Map<string, ExternalObject>();
  for (const table of tables) {
    const external = tableObject(table, options);
    const database = table.identity.schema;
    if (database === undefined) {
      mismatches.push(mismatchOf(external, "is not qualified by a database"));
      continue;
    }
    // Ownership through the connection spelling alone needs no catalog read.
    if (externalPartsEqual(database, options.connectionDatabase, options.lowerCaseTableNames)) {
      mismatches.push(
        mismatchOf(
          external,
          `is in the connection database ${options.connectionDatabase}, which is always managed`,
        ),
      );
      continue;
    }
    // The canonical key is relation-equal exactly when the identities are, so duplicates are
    // detected under the same per-part relation as ownership and candidate resolution.
    const first = seen.get(external.key);
    if (first !== undefined) {
      mismatches.push(mismatchOf(external, `duplicates the folded identity of ${first.label}`));
      continue;
    }
    seen.set(external.key, external);
  }
  for (const fn of externals?.functions ?? []) {
    mismatches.push(
      mismatchOf(
        functionObject(fn),
        "has an unsupported external kind; only external tables are checked",
      ),
    );
  }
  for (const item of externals?.enums ?? []) {
    mismatches.push(
      mismatchOf(
        enumObject(item),
        "has an unsupported external kind; only external tables are checked",
      ),
    );
  }
  for (const extension of externals?.extensions ?? []) {
    mismatches.push(
      mismatchOf(
        extensionObject(extension),
        "has an unsupported external kind; only external tables are checked",
      ),
    );
  }
  return mismatches;
};

/**
 * The OWNERSHIP rejections — the one pass that must read the catalog. Recognizing the connection
 * database by the spelling INFORMATION_SCHEMA.SCHEMATA retains requires the SCHEMATA read, so
 * this pass runs only after the static pass found nothing, and always before the broad TABLES
 * read. Owned and unresolved ownership both fail closed here; an unresolved refusal claims no
 * ownership — only that the evidence cannot rule it out.
 */
const ownershipMismatches = (
  tables: readonly DatabaseTable[],
  options: ResolvedExternalCheckOptions,
): readonly ExternalMismatch[] => {
  const mismatches: ExternalMismatch[] = [];
  for (const table of tables) {
    const database = table.identity.schema;
    if (database === undefined) {
      continue; // Decided statically; kept total for direct calls.
    }
    const ownership = connectionOwnership(database, options);
    if (ownership === "owned") {
      mismatches.push(
        mismatchOf(
          tableObject(table, options),
          `is in the connection database ${options.connectionDatabase}, which is always managed`,
        ),
      );
    } else if (ownership === "unresolved") {
      // Fail-closed: non-ASCII aliasing cannot be ruled out for the connection database, so the
      // declaration is never proceeded with as an external. This claims no ownership — only that
      // the evidence cannot rule it out.
      mismatches.push(
        mismatchOf(
          tableObject(table, options),
          `has unproven connection-database ownership under lower_case_table_names=${options.lowerCaseTableNames}: the catalog evidence cannot rule out that schema ${JSON.stringify(database)} is the connection database, which is always managed — declare a schema distinct from the connection database`,
        ),
      );
    }
  }
  return mismatches;
};

/**
 * One declared table against the live catalog. The broad TABLES candidates are resolved with the
 * per-part external relation (zero means missing, more than one match is ambiguous and fails
 * closed), and the resolved row's actual spelling drives the COLUMNS and STATISTICS reads. Those
 * follow-ups select TABLE_SCHEMA/TABLE_NAME, and their rows are filtered by the resolved identity
 * exactly before any comparison: the plain-equality WHERE is only a superset prefilter, so a
 * case-insensitive catalog collation cannot mix the rows of setting-0 case variants.
 */
const checkTable = (
  session: MysqlSession,
  table: DatabaseTable,
  candidates: readonly Row[],
  options: ExternalCheckOptions,
) =>
  Effect.gen(function* () {
    const database = table.identity.schema;
    const external = tableObject(table, options);
    if (database === undefined) {
      // Unreachable after staticMismatches; kept total for direct calls.
      return [mismatchOf(external, "is not qualified by a database")];
    }
    const matching = candidates.filter(
      (row) =>
        externalPartsEqual(text(row["db"]), database, options.lowerCaseTableNames) &&
        externalPartsEqual(text(row["name"]), table.name, options.lowerCaseTableNames),
    );
    if (matching.length === 0) {
      // Fail-closed non-ASCII (decision item 11): an unresolved declaration is an ordinary
      // missing ONLY when the declaration and candidate evidence rule non-ASCII aliasing out.
      // Otherwise the check refuses with a truthful disjunction — it never claims an alias
      // exists, only that the evidence cannot rule one out — and demands the exact stored
      // spelling rather than inventing a Unicode mapping.
      if (
        options.lowerCaseTableNames !== 0 &&
        !aliasingRuledOut(candidates, database, table.name, options.lowerCaseTableNames)
      ) {
        return [
          mismatchOf(
            external,
            `is missing or has an unproven non-ASCII alias under lower_case_table_names=${options.lowerCaseTableNames}: the declaration and catalog evidence cannot rule out a non-ASCII alias — declare the exact stored spelling retained in INFORMATION_SCHEMA`,
          ),
        ];
      }
      return [mismatchOf(external, "is missing")];
    }
    if (matching.length > 1) {
      return [
        mismatchOf(
          external,
          "has ambiguous catalog candidates under the per-part external identity relation",
        ),
      ];
    }
    const row = matching[0]!;
    const actualDatabase = text(row["db"]);
    const actualName = text(row["name"]);
    const actualLabel = `${actualDatabase}.${actualName}`;
    // The resolved identity, exactly: the follow-up WHERE may have returned case variants under
    // a case-insensitive catalog collation, and only the resolved table's own rows may compare.
    const ofResolved = (item: Row) =>
      text(item["db"]) === actualDatabase && text(item["tbl"]) === actualName;
    const columns = (yield* query(
      session,
      options.queries.columns(actualDatabase, actualName),
      `Read INFORMATION_SCHEMA.COLUMNS for external table ${actualLabel}`,
    )).filter(ofResolved);
    const statistics = (yield* query(
      session,
      options.queries.statistics(actualDatabase, actualName),
      `Read INFORMATION_SCHEMA.STATISTICS for external table ${actualLabel}`,
    )).filter(ofResolved);
    return compareExternalTable(table, { columns, statistics, table: row }, options);
  });

/**
 * Every mismatch between `externals` and the live catalog, the tables in key order. The static
 * rejections (unqualified identities, connection-spelling ownership, folded duplicates,
 * unsupported kinds) fail the check with zero catalog statements; the ownership pass against the
 * catalog spelling is the one documented exception that reads SCHEMATA, only when the static pass
 * found nothing and at least one table remains, and always before the broad TABLES candidate
 * read, which runs once for the whole check. Must run on a session set up by the driver. Not
 * checked, as ADR 0024 Decision 5 rules for PostgreSQL: privileges and foreign-key type
 * compatibility (the server fails at the statement), and locks (the check reads the catalog
 * without locking).
 */
export const externalMismatches = (
  session: MysqlSession,
  externals: DatabaseExternals | undefined,
  options: ExternalCheckOptions,
): Effect.Effect<readonly ExternalMismatch[], MysqlExecutionError> =>
  Effect.gen(function* () {
    const tables = (externals?.tables ?? []).toSorted((left, right) =>
      compareCodePoints(tableKey(left.identity), tableKey(right.identity)),
    );
    // The static pass needs no catalog read: any rejection fails the check with zero catalog
    // statements, and a run without external tables issues no catalog statements at all — the
    // basic identity read plus the name-case rule keep their established first position.
    const statutory = staticMismatches(externals, tables, options);
    if (statutory.length > 0) {
      return statutory;
    }
    if (tables.length === 0) {
      return [];
    }
    // The ownership pass is the documented exception that must read the catalog: the SCHEMATA
    // spelling is read ONLY here — when external tables actually require it and the static pass
    // found nothing — under the lock, before the broad TABLES read. It is reread on every check,
    // like the broad TABLES read: migrations create and drop schemas mid-run, and ownership must
    // observe the current list.
    const catalog = yield* readConnectionCatalogIdentity(session);
    const resolved: ResolvedExternalCheckOptions = {
      ...options,
      connectionCatalogDatabase: catalog.catalogDatabase,
    };
    const owned = ownershipMismatches(tables, resolved);
    if (owned.length > 0) {
      return owned;
    }
    // One broad read for the whole check: no SQL-side case predicate may suppress a candidate
    // the per-part external relation would match.
    const candidates = yield* query(
      session,
      options.queries.tables(),
      "Read INFORMATION_SCHEMA.TABLES for the external tables",
    );
    return [
      ...(yield* Effect.forEach(tables, (table) =>
        checkTable(session, table, candidates, resolved),
      )),
    ].flat();
  });

/** Fails with every mismatch of {@link externalMismatches} for the externals of `model`. */
export const checkExternals = (
  session: MysqlSession,
  model: DatabaseSchema,
  options: ExternalCheckOptions,
): Effect.Effect<void, MysqlExecutionError> =>
  Effect.gen(function* () {
    const mismatches = yield* externalMismatches(session, model.externals, options);
    if (mismatches.length) {
      const list = mismatches.map(({ message }) => message).join("; ");
      return yield* Effect.fail(
        new MysqlExecutionError({
          message: `External objects do not match their declarations: ${list}`,
        }),
      );
    }
  });

// ---------------------------------------------------------------------------
// Attribution and reports (ADR 0038 Decisions 2 and 3, adapted to MySQL).

/** Every external object of `externals`, in report order: enums, tables, functions, extensions. */
const objectsOf = (
  externals: DatabaseExternals | undefined,
  options: ExternalCheckOptions,
): readonly ExternalObject[] => [
  ...(externals?.enums ?? []).map((item) => enumObject(item)),
  ...(externals?.tables ?? []).map((table) => tableObject(table, options)),
  ...(externals?.functions ?? []).map((fn) => functionObject(fn)),
  ...(externals?.extensions ?? []).map((extension) => extensionObject(extension)),
];

/**
 * Whether SQL relying on `externals` relies on `part` of the external `key`. Absent externals
 * mean everything; an empty object means none. Table identity compares through the same
 * per-part relation that built the keys (canonical forms, so attribution matches resolution);
 * columns compare by their `DatabaseColumn.key` ASCII fold; keys compare kind, arity and
 * ORDERED column keys — never sorted sets and never leading subsets. A whole-object part
 * attributes to every migration relying on any part of the object.
 */
const reliesOn = (
  externals: DatabaseExternals | undefined,
  key: string,
  options: ExternalCheckOptions,
  part: ExternalPart = { kind: "object" },
): boolean => {
  if (externals === undefined) {
    return true;
  }
  if (part.kind === "object") {
    return objectsOf(externals, options).some((item) => item.key === key);
  }
  return (externals.tables ?? [])
    .filter((table) => tableObject(table, options).key === key)
    .some((table) =>
      part.kind === "column"
        ? table.columns.some((column) => column.key === lowercaseAscii(part.column))
        : table.constraints.some(
            (constraint) =>
              constraint.kind === (part.primary ? "PrimaryKey" : "Unique") &&
              orderedEqual(
                Array.isArray(constraint.properties["columns"])
                  ? (constraint.properties["columns"] as readonly string[])
                  : [],
                part.columns,
              ),
          ),
    );
};

const migrationList = (ids: readonly number[]): string =>
  `${ids.length === 1 ? "migration" : "migrations"} ${ids.join(", ")}`;

/**
 * The fresh locked preflight report of ADR 0038 Decision 2: every mismatch in order, each with
 * the migrations relying on it, then the window of each external the range relies on, sorted by
 * external key. With nothing pending, no migration and no window is listed. Used only by the
 * preflight of a genuinely fresh run (no prior progress or DDL), whose headers truthfully claim
 * that nothing was applied or rolled back; every other check uses
 * {@link formatRepeatExternalsReport}.
 */
export const formatExternalsReport = (
  direction: "down" | "up",
  checked: DatabaseExternals | undefined,
  mismatches: readonly ExternalMismatch[],
  migrations: readonly ExternalReliance[],
  options: ExternalCheckOptions,
): string => {
  const down = direction === "down";
  const idsRelyingOn = (key: string, part?: ExternalPart) =>
    migrations
      .filter(({ externals }) => reliesOn(externals, key, options, part))
      .map(({ id }) => id);
  const needs = mismatches.map(({ external, message, part }) => {
    const ids = idsRelyingOn(external.key, part);
    const need = ids.length
      ? `needed by ${down ? "the down script of " : ""}${migrationList(ids)}`
      : "declared in the lock; no migration to apply relies on it";
    return `  ${message}: ${need}`;
  });
  const windows = objectsOf(checked, options)
    .toSorted((left, right) => compareCodePoints(left.key, right.key))
    .flatMap(({ key, label }) => {
      const ids = idsRelyingOn(key);
      const [first] = ids;
      const last = ids.at(-1);
      return first === undefined
        ? []
        : [`  ${label}: ${first === last ? first : `${first}–${last}`}`];
    });
  const header = down
    ? `External objects are not compatible with the rollback of ${migrationList(migrations.map(({ id }) => id))}; nothing was rolled back:`
    : "External objects are not compatible with the migrations to apply; nothing was applied:";
  return [
    header,
    ...needs,
    ...(windows.length
      ? ["Migrations relying on each external (change one before the first or after the last):"]
      : []),
    ...windows,
  ].join("\n");
};

/**
 * The repeat-check report: single-migration attribution and truthful non-fresh wording. MySQL
 * commits each DDL statement, so unlike the fresh preflight a repeat failure must not claim
 * that nothing was applied or rolled back — earlier migrations and earlier statements of this
 * migration may have committed. It says no further statement was run, and the executor keeps
 * its committed-migration information. Without a migration (the no-op recheck), no migration
 * relies on anything.
 */
export const formatRepeatExternalsReport = (
  direction: "down" | "up",
  mismatches: readonly ExternalMismatch[],
  migration: ExternalReliance | undefined,
  options: ExternalCheckOptions,
): string => {
  const down = direction === "down";
  const header =
    migration === undefined
      ? down
        ? "External objects are not compatible with the rollback; no further statement was run:"
        : "External objects are not compatible with the desired model; no further statement was run:"
      : down
        ? `External objects are not compatible with the rollback of migration ${migration.id}; no further statement was run:`
        : `External objects are not compatible with migration ${migration.id}; no further statement was run:`;
  const lines = mismatches.map(({ external, message, part }) => {
    const need =
      migration === undefined
        ? down
          ? "declared in the lock; no migration to roll back relies on it"
          : "declared in the lock; no migration to apply relies on it"
        : reliesOn(migration.externals, external.key, options, part)
          ? `needed by ${down ? "the down script of " : ""}migration ${migration.id}`
          : `not relied on by migration ${migration.id}`;
    return `  ${message}: ${need}`;
  });
  return [header, ...lines].join("\n");
};

const failWith = (message: string): Effect.Effect<never, MysqlExecutionError> =>
  Effect.fail(new MysqlExecutionError({ message }));

/**
 * The fresh locked preflight of a genuinely fresh `apply` run (ADR 0038 Decision 2): the
 * externals of `desired`, attributed to the `pending` migrations. A source without `externals`
 * relies on everything. Runs with prior progress or DDL use {@link checkRepeatExternals}
 * instead, with single-migration attribution and truthful non-fresh wording.
 */
export const checkPendingExternals = (
  session: MysqlSession,
  desired: DatabaseSchema,
  pending: readonly MigrationSource[],
  options: ExternalCheckOptions,
): Effect.Effect<void, MysqlExecutionError> =>
  Effect.gen(function* () {
    const mismatches = yield* externalMismatches(session, desired.externals, options);
    if (mismatches.length) {
      return yield* failWith(
        formatExternalsReport("up", desired.externals, mismatches, pending, options),
      );
    }
  });

/** What the down SQL of `migration` relies on, when its source says. */
export const downExternals = ({ down }: MigrationSource): DatabaseExternals | undefined =>
  "sql" in down ? down.externals : undefined;

/**
 * The fresh-form locked preflight report of a rollback (ADR 0038 Decision 2): only the tip's
 * `down.externals`, attributed to that migration. A down source without `externals` checks
 * nothing. The executor does not call this helper: a rollback always has prior DDL (its history
 * tip), so its preflight uses {@link checkRepeatExternals} with truthful non-fresh wording; this
 * helper keeps the fresh-form down report available for direct use.
 */
export const checkDownExternals = (
  session: MysqlSession,
  migration: MigrationSource,
  options: ExternalCheckOptions,
): Effect.Effect<void, MysqlExecutionError> =>
  Effect.gen(function* () {
    const externals = downExternals(migration);
    if (externals === undefined) {
      return;
    }
    const mismatches = yield* externalMismatches(session, externals, options);
    if (mismatches.length) {
      return yield* failWith(
        formatExternalsReport(
          "down",
          externals,
          mismatches,
          [{ externals, id: migration.id }],
          options,
        ),
      );
    }
  });

/**
 * A repeat check (ADR 0038 Decision 3, adapted to MySQL's per-statement commits): the relevant
 * externals — `desired.externals` for an up migration, the migration's `down.externals` for a
 * rollback, `desired.externals` again for the no-op recheck — attributed to the single migration
 * with truthful non-fresh wording. An absent checked set checks nothing and reads nothing.
 */
export const checkRepeatExternals = (
  session: MysqlSession,
  direction: "down" | "up",
  checked: DatabaseExternals | undefined,
  migration: ExternalReliance | undefined,
  options: ExternalCheckOptions,
): Effect.Effect<void, MysqlExecutionError> =>
  Effect.gen(function* () {
    if (checked === undefined) {
      return;
    }
    const mismatches = yield* externalMismatches(session, checked, options);
    if (mismatches.length) {
      return yield* failWith(
        formatRepeatExternalsReport(direction, mismatches, migration, options),
      );
    }
  });
