import type { DatabaseIndex, DatabaseTable, SchemaValue } from "@uncutsql/core";

import type { CreateIndex } from "../codecs/create-index.ts";
import type { IndexType, IndexUsing, KeyPart } from "../codecs/create-table/types.ts";
import { indexModel, keyPartColumns } from "./constraints.ts";
import { relationLabel } from "./identity.ts";
import { foldKey } from "./names.ts";
import { indexTypeOf, mysqlUsableKeyPart } from "./profile.ts";
import type { ColumnTerm, ModelRules, UsableKeyPart } from "./profile.ts";
import type { Report } from "./tables.ts";

/*
 * Indexes of ADR 0009 Decision 4. Every key but PRIMARY KEY and FOREIGN KEY is one
 * `DatabaseIndex` keyed by its folded name: column-attribute `UNIQUE`, table-level `UNIQUE …`
 * and `INDEX`/`KEY`, and `CREATE [UNIQUE] INDEX`. Equal declarations give equal models.
 *
 * InnoDB also generates a key for each foreign key that no other key covers (ADR 0010 fact 5).
 * Those keys are not modeled, but they take part in naming: `toDatabaseSchema` walks them as the
 * server does, and `supportIndexes` gives them from the model alone.
 */

/** A key of a `CREATE TABLE` that becomes an index; an unnamed one is a `UNIQUE`. */
export interface DeclaredKey {
  readonly name?: string;
  readonly parts: readonly KeyPart[];
  readonly unique: boolean;
  readonly using?: IndexUsing;
}

/**
 * The terms of the keys that can cover a foreign key: a `HASH` index covers none, since the
 * server adds its own supporting index next to it (ADR 0021 Decision 2, probe I15).
 */
export const coveringTerms = (
  indexes: readonly DatabaseIndex[],
): readonly (readonly SchemaValue[])[] =>
  indexes.filter((index) => indexTypeOf(index) === undefined).map((index) => index.terms);

/** The generated key of a `FOREIGN KEY` of a `CREATE TABLE`, a candidate until survival. */
export interface GeneratedKey {
  /** The folded columns. */
  readonly columns: readonly string[];
  /** How messages name the foreign key. */
  readonly foreignKey: string;
  /** The constraint name, else the `index_name`. */
  readonly name?: string;
}

/** A generated key that the server holds, with its name. */
export interface LiveKey {
  readonly columns: readonly string[];
  readonly foreignKey: string;
  /** Whether the key is also one of the model's indexes (`model/key-alterations.ts`). */
  readonly modeled?: boolean;
  readonly name: string;
}

/** MySQL rejects `PRIMARY` as the name of any other index. */
const primary = "primary";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The leading usable terms of a key part list, folded: columns that `usable` accepts (MySQL's
 * rule: no length and no `DESC`).
 */
const usableColumns = (terms: readonly SchemaValue[], usable: UsableKeyPart): readonly string[] => {
  const columns: string[] = [];
  for (const term of terms) {
    if (
      !isRecord(term) ||
      typeof term["column"] !== "string" ||
      !usable(term as unknown as ColumnTerm)
    ) {
      break;
    }
    columns.push(foldKey(term["column"]));
  }
  return columns;
};

/** Whether `columns` are the first entries of `prefix`, in order. */
const startsWith = (prefix: readonly string[], columns: readonly string[]): boolean =>
  columns.length > 0 &&
  columns.length <= prefix.length &&
  columns.every((column, i) => prefix[i] === column);

/** Whether a key with these model terms covers the folded columns (ADR 0010 fact 5). */
export const covers = (
  terms: readonly SchemaValue[],
  columns: readonly string[],
  usable: UsableKeyPart,
): boolean => startsWith(usableColumns(terms, usable), columns);

/**
 * The candidates the server keeps, in order: none covered by one of `keys`, by a candidate with
 * more columns, or by a later candidate with the same columns.
 */
export const surviving = <T extends { readonly columns: readonly string[] }>(
  candidates: readonly T[],
  keys: readonly (readonly SchemaValue[])[],
  usable: UsableKeyPart,
): readonly T[] =>
  candidates.filter(
    (item, i) =>
      item.columns.length > 0 &&
      !keys.some((terms) => covers(terms, item.columns, usable)) &&
      !candidates.some((other, j) =>
        other.columns.length === item.columns.length
          ? j > i && startsWith(other.columns, item.columns)
          : other.columns.length > item.columns.length && startsWith(other.columns, item.columns),
      ),
  );

/** `base`, else `base_2`, `base_3`, … : the first name that is free in `taken` (folded). */
const freeName = (base: string, taken: ReadonlySet<string>): string => {
  let name = base;
  for (let suffix = 2; taken.has(foldKey(name)); suffix++) {
    name = `${base}_${suffix}`;
  }
  return name;
};

/** The base of a derived key name: the first key part's column, or `functional_index`. */
const derivedBase = (parts: readonly KeyPart[], spelling: (column: string) => string): string => {
  const first = parts[0];
  return first === undefined || !("column" in first) ? "functional_index" : spelling(first.column);
};

/**
 * Reports a declared index name that is `PRIMARY` or already used; `true` when usable. `subject`
 * names the declaration in messages.
 */
export const checkIndexName = (
  name: string,
  used: ReadonlySet<string>,
  label: string,
  report: Report,
  subject = `Index ${name}`,
): boolean => {
  const key = foldKey(name);
  if (key === primary) {
    report("ReservedIndexName", `${subject} of ${label}: PRIMARY names only the primary key`);
    return false;
  }
  if (used.has(key)) {
    report("DuplicateIndex", `Index name ${name} is used twice in ${label}`);
    return false;
  }
  return true;
};

const isGenerated = (key: DeclaredKey | GeneratedKey): key is GeneratedKey => "foreignKey" in key;

/** The indexes of a `CREATE TABLE` and the generated keys the server holds after it. */
export interface TableKeys {
  readonly indexes: readonly DatabaseIndex[];
  readonly live: readonly LiveKey[];
}

/**
 * The indexes of a `CREATE TABLE`'s keys, named as MySQL does (ADR 0010, "Supporting foreign-key
 * indexes are explicit", steps 1 to 3). `keys` are in source order, with each foreign key's
 * generated key at its position. Generated keys covered by the primary key (`primaryTerms`), a
 * table key or another generated key are dropped. The others take part in naming: an unnamed key
 * takes the first free derived name, and a declared name that an earlier key holds, or
 * `PRIMARY`, is reported. `spelling` gives a column's declared name; `usable` is the profile's
 * key-part rule.
 */
export const tableIndexes = (
  keys: readonly (DeclaredKey | GeneratedKey)[],
  primaryTerms: readonly SchemaValue[] | undefined,
  label: string,
  report: Report,
  spelling: (column: string) => string,
  usable: UsableKeyPart,
): TableKeys => {
  const declared = keys.flatMap((key) =>
    isGenerated(key) ? [] : [indexModel("", key.unique, key.parts, key.using)],
  );
  const survivors = new Set(
    surviving(
      keys.filter(isGenerated),
      [...(primaryTerms === undefined ? [] : [primaryTerms]), ...coveringTerms(declared)],
      usable,
    ),
  );
  const taken = new Set([primary]);
  const indexes: DatabaseIndex[] = [];
  const live: LiveKey[] = [];
  for (const key of keys) {
    if (isGenerated(key)) {
      if (!survivors.has(key)) {
        continue;
      }
      // A refused declared name stays live, as `supportIndexes` keeps it, so the form check
      // does not report it again.
      if (key.name !== undefined) {
        checkIndexName(key.name, taken, label, report, `Foreign key ${key.foreignKey}`);
      }
      const name = key.name ?? freeName(spelling(key.columns[0]!), taken);
      taken.add(foldKey(name));
      live.push({ columns: key.columns, foreignKey: key.foreignKey, name });
      continue;
    }
    if (key.name !== undefined && !checkIndexName(key.name, taken, label, report)) {
      continue;
    }
    const name = key.name ?? freeName(derivedBase(key.parts, spelling), taken);
    taken.add(foldKey(name));
    indexes.push(indexModel(name, key.unique, key.parts, key.using));
  }
  return { indexes, live };
};

/**
 * The table model with the index of a `CREATE INDEX` appended, which is what the server reports
 * for the equal table-level declaration, and the generated keys left: the statement drops those
 * the new index covers, then checks its name against the indexes and the remaining keys. A
 * reserved or used name and an unknown column are reported.
 */
export const withIndex = (
  table: DatabaseTable,
  live: readonly LiveKey[],
  statement: CreateIndex,
  report: Report,
  usable: UsableKeyPart,
): { readonly live: readonly LiveKey[]; readonly table: DatabaseTable } => {
  const label = `table ${relationLabel(table.identity)}`;
  const index = indexModel(statement.name, statement.unique, statement.keyParts, statement.using);
  const remaining = live.filter(
    (key) => !coveringTerms([index]).some((terms) => covers(terms, key.columns, usable)),
  );
  // A covered generated key that the model holds as an index goes too.
  const gone = new Set(
    live.filter((key) => key.modeled && !remaining.includes(key)).map((key) => foldKey(key.name)),
  );
  const existing = (table.indexes ?? []).filter((item) => !gone.has(item.key));
  const used = new Set([
    ...existing.map((item) => item.key),
    ...remaining.map((key) => foldKey(key.name)),
  ]);
  if (!checkIndexName(statement.name, used, label, report)) {
    return { live, table };
  }
  const columns = new Set(table.columns.map((column) => column.key));
  for (const name of keyPartColumns(index.terms)) {
    if (!columns.has(name)) {
      report(
        "UnknownColumn",
        `Index ${statement.name} of ${label} refers to unknown column ${name}`,
      );
    }
  }
  return { live: remaining, table: { ...table, indexes: [...existing, index] } };
};

const stringList = (value: SchemaValue | undefined): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/**
 * The indexes InnoDB needs for the foreign keys of a table, from the model alone (ADR 0010,
 * "`supportIndexes(table)` is pure on the model"). A foreign key survives unless the primary
 * key, a model index, a foreign key with more columns or a later one with the same columns
 * covers it. Survivors are named in foreign-key order: the constraint name, else the `index`
 * name, else the first column as the column definition spells it, with `_2`, `_3`, … while the
 * primary key, a model index or an earlier survivor holds the name. Each is a non-unique
 * ascending `KEY` on the foreign key's columns. `usable` is the key-part rule, MySQL's by
 * default.
 */
export const supportIndexes = (
  table: DatabaseTable,
  usable: UsableKeyPart = mysqlUsableKeyPart,
): readonly DatabaseIndex[] => {
  const candidates = table.constraints.flatMap((item) => {
    if (item.kind !== "ForeignKey") {
      return [];
    }
    const declared = [item.properties["name"], item.properties["index"]].find(
      (value): value is string => typeof value === "string",
    );
    return [
      {
        columns: stringList(item.properties["columns"]).map(foldKey),
        ...(declared === undefined ? {} : { name: declared }),
      },
    ];
  });
  const covering = [
    ...table.constraints.flatMap((item) =>
      item.kind === "PrimaryKey" && Array.isArray(item.properties["parts"])
        ? [item.properties["parts"]]
        : [],
    ),
    ...coveringTerms(table.indexes ?? []),
  ];
  const spellings = new Map(table.columns.map((column) => [column.key, column.name]));
  const taken = new Set([primary, ...(table.indexes ?? []).map((index) => foldKey(index.name))]);
  return surviving(candidates, covering, usable).map((item) => {
    const name = item.name ?? freeName(spellings.get(item.columns[0]!) ?? item.columns[0]!, taken);
    taken.add(foldKey(name));
    return {
      key: foldKey(name),
      name,
      terms: item.columns.map((column) => ({ column })),
      unique: false,
      where: null,
    };
  });
};

/**
 * Reports the index types a table's indexes use that the profile does not keep, and a `DESC` key
 * part in an index the server stores as `HASH`, written or chosen by the server: the server drops
 * the order, so the model would not read back (ADR 0021 Decision 2).
 */
export const checkIndexTypes = (
  table: DatabaseTable,
  report: Report,
  rules: Pick<ModelRules, "impliedIndexType" | "indexTypes">,
): void => {
  const label = `table ${relationLabel(table.identity)}`;
  const columns = new Map(table.columns.map((column) => [column.key, column]));
  for (const index of table.indexes ?? []) {
    const type = indexTypeOf(index);
    if (type !== undefined && !rules.indexTypes.includes(type as IndexType)) {
      report(
        "UnsupportedIndexType",
        `Index ${index.name} of ${label}: USING ${type} is not supported`,
      );
      continue;
    }
    const implied = rules.impliedIndexType(index, (key) => columns.get(key));
    if (type === "HASH" && index.unique && implied !== "HASH") {
      // PGA-08-11-b probe: a server that implies HASH turns such a key into a BTREE at the next ALTER TABLE.
      report(
        "UnsupportedIndexType",
        `Index ${index.name} of ${label}: UNIQUE … USING HASH is kept only on a key the server stores as HASH anyway (a TEXT or BLOB part without a prefix, or more than 3072 bytes with declared charsets); the server turns this one into a BTREE at the next ALTER TABLE, so remove USING HASH`,
      );
      continue;
    }
    const hashed = type === "HASH" || (type === undefined && implied === "HASH");
    if (hashed && index.terms.some((term) => isRecord(term) && term["order"] === "DESC")) {
      report(
        "UnsupportedIndexOrder",
        `Index ${index.name} of ${label}: the server stores it as USING HASH, which drops DESC; remove DESC`,
      );
    }
  }
};

/**
 * Reports a table whose generated keys, as the server holds them after its `CREATE TABLE` and
 * `CREATE INDEX` statements, differ from `supportIndexes` of its model: the server's names then
 * depend on the statement form (ADR 0010 fact 5).
 */
export const checkFormDependence = (
  table: DatabaseTable,
  live: readonly LiveKey[],
  report: Report,
  usable: UsableKeyPart,
): void => {
  const expected = supportIndexes(table, usable).map((index) => ({
    columns: keyPartColumns(index.terms),
    name: index.name,
  }));
  const id = (key: { readonly columns: readonly string[]; readonly name: string }) =>
    JSON.stringify([foldKey(key.name), key.columns]);
  const expectedIds = new Set(expected.map(id));
  const held = live.filter((key) => !key.modeled);
  const liveIds = new Set(held.map(id));
  if (expectedIds.size === liveIds.size && [...liveIds].every((item) => expectedIds.has(item))) {
    return;
  }
  const label = `table ${relationLabel(table.identity)}`;
  const remedy = "declare the covering index inside CREATE TABLE or name the foreign key";
  const differing = held.filter((key) => !expectedIds.has(id(key)));
  for (const key of differing) {
    const model = expected.find(
      (item) => JSON.stringify(item.columns) === JSON.stringify(key.columns),
    );
    report(
      "FormDependentIndexName",
      `The generated index of foreign key ${key.foreignKey} of ${label} is named ${key.name} by the server and ${model?.name ?? "absent"} by the model: ${remedy}`,
    );
  }
  if (differing.length === 0) {
    report(
      "FormDependentIndexName",
      `The generated indexes of the foreign keys of ${label} depend on the statement form: ${remedy}`,
    );
  }
};
