import type { DatabaseIndex, DatabaseTable } from "@uncutsql/core";

import type { CreateIndex } from "../codecs/create-index.ts";
import type { KeyPart } from "../codecs/create-table/types.ts";
import { indexModel, keyPartColumns } from "./constraints.ts";
import { relationLabel } from "./identity.ts";
import { foldKey } from "./names.ts";
import type { Report } from "./tables.ts";

/*
 * Indexes of ADR 0009 Decision 4. Every key but PRIMARY KEY and FOREIGN KEY is one
 * `DatabaseIndex` keyed by its folded name: column-attribute `UNIQUE`, table-level `UNIQUE …`
 * and `INDEX`/`KEY`, and `CREATE [UNIQUE] INDEX`. Equal declarations give equal models.
 */

/** A key of a `CREATE TABLE` that becomes an index; an unnamed one is a `UNIQUE`. */
export interface DeclaredKey {
  readonly name?: string;
  readonly parts: readonly KeyPart[];
  readonly unique: boolean;
}

/** MySQL rejects `PRIMARY` as the name of any other index. */
const primary = "primary";

/**
 * The name MySQL derives for an unnamed `UNIQUE`: its first key part's column as the column
 * definition spells it, or `functional_index` for an expression, then `_2`, `_3`, … until the
 * name is free in the table.
 */
const derivedName = (
  parts: readonly KeyPart[],
  taken: ReadonlySet<string>,
  spelling: (column: string) => string,
): string => {
  const first = parts[0];
  const base =
    first === undefined || !("column" in first) ? "functional_index" : spelling(first.column);
  let name = base;
  for (let suffix = 2; taken.has(foldKey(name)); suffix++) {
    name = `${base}_${suffix}`;
  }
  return name;
};

/** Reports a declared index name that is `PRIMARY` or already used; `true` when usable. */
const checkName = (
  name: string,
  used: ReadonlySet<string>,
  label: string,
  report: Report,
): boolean => {
  const key = foldKey(name);
  if (key === primary) {
    report("ReservedIndexName", `Index ${name} of ${label}: PRIMARY names only the primary key`);
    return false;
  }
  if (used.has(key)) {
    report("DuplicateIndex", `Index name ${name} is used twice in ${label}`);
    return false;
  }
  return true;
};

/**
 * The indexes of a `CREATE TABLE`'s keys, named in declaration order as MySQL does: an unnamed
 * `UNIQUE` takes the derived name that no earlier key uses, and a declared name that an earlier
 * key uses, derived or not, is reported. `spelling` gives a key part column's declared name.
 */
export const tableIndexes = (
  keys: readonly DeclaredKey[],
  label: string,
  report: Report,
  spelling: (column: string) => string,
): readonly DatabaseIndex[] => {
  const taken = new Set([primary]);
  return keys.flatMap((item) => {
    if (item.name !== undefined && !checkName(item.name, taken, label, report)) {
      return [];
    }
    const name = item.name ?? derivedName(item.parts, taken, spelling);
    taken.add(foldKey(name));
    return [indexModel(name, item.unique, item.parts)];
  });
};

/**
 * The table model with the index of a `CREATE INDEX` appended, which is what the server reports
 * for the equal table-level declaration. A reserved or used name and an unknown column are
 * reported.
 */
export const withIndex = (
  table: DatabaseTable,
  statement: CreateIndex,
  report: Report,
): DatabaseTable => {
  const label = `table ${relationLabel(table.identity)}`;
  const existing = table.indexes ?? [];
  if (!checkName(statement.name, new Set(existing.map((index) => index.key)), label, report)) {
    return table;
  }
  const index = indexModel(statement.name, statement.unique, statement.keyParts);
  const columns = new Set(table.columns.map((column) => column.key));
  for (const name of keyPartColumns(index.terms)) {
    if (!columns.has(name)) {
      report(
        "UnknownColumn",
        `Index ${statement.name} of ${label} refers to unknown column ${name}`,
      );
    }
  }
  return { ...table, indexes: [...existing, index] };
};
