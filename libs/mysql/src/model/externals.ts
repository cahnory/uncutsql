import { Result } from "effect";

import { tableKey } from "@uncutsql/core";
import type { Constraint, DatabaseColumn, DatabaseTable, TableIdentity } from "@uncutsql/core";

import type { DeclareExternalTable } from "../codecs/declare-external.ts";
import { toDataType } from "./data-type.ts";
import { relationIdentity, relationLabel } from "./identity.ts";
import { caseKey, foldKey } from "./names.ts";
import type { ModelRules } from "./profile.ts";
import type { Report } from "./tables.ts";

/*
 * The model of `DECLARE EXTERNAL TABLE` (ADR 0065 Decision 10.4, Option A): a core `DatabaseTable`
 * outside the managed scope, carrying only what the declaration states. It reuses the column
 * model's type and nullability terms, but none of the managed table's machinery (`tableModel`,
 * `tableIndexes`, `normalForm`): no indexes, no options, no charset inheritance, no derived names.
 * Writing a model back to declarations belongs to the canonical slice.
 *
 * Reference resolution (MYF-03 S2b) reads this model only: a foreign key or a view FROM clause
 * resolves against a declaration the walk has already reached, and a foreign key's parent match
 * uses the Option A `properties.columns` keys exactly — ordered column keys and arity, nothing
 * derived. The declaration registry itself stays write-only for managed statements.
 */

/**
 * The model of an external table declaration, reporting its diagnostics. A column keeps its
 * declared name, its key is the folded name, and only an explicit `NOT NULL` constrains it; an
 * inline or table key becomes an unnamed `PrimaryKey` or `Unique` constraint whose `columns` are
 * the folded column keys in written order, the primary key first.
 *
 * The declaration is validated over its folded column keys once every element is read, so a key
 * may name a later column. As in the managed table model, only the first primary key is kept (later
 * ones are reported and dropped), and every column a kept key names must be declared.
 */
export const externalTableModel = (
  statement: DeclareExternalTable,
  report: Report,
  rules: ModelRules,
): DatabaseTable => {
  const identity = relationIdentity(statement.database, statement.name);
  const label = `External table ${relationLabel(identity)}`;
  const columns: DatabaseColumn[] = [];
  const keys: Constraint[] = [];
  const key = (kind: "PrimaryKey" | "Unique", names: readonly string[]) =>
    keys.push({ kind, properties: { columns: names.map(foldKey) } });
  for (const element of statement.elements) {
    if (element._tag !== "Column") {
      key(element._tag, element.columns);
      continue;
    }
    const columnKey = foldKey(element.name);
    const dataType = toDataType(element.type, rules.charsets);
    if (Result.isFailure(dataType)) {
      report("InvalidDataType", `Column ${element.name}: ${dataType.failure.message}`, columnKey);
    }
    columns.push({
      constraints: element.notNull === true ? [{ kind: "NotNull", properties: {} }] : [],
      dataType: Result.isSuccess(dataType) ? dataType.success : null,
      key: columnKey,
      name: element.name,
    });
    if (element.key !== undefined) {
      key(element.key === "PRIMARY KEY" ? "PrimaryKey" : "Unique", [element.name]);
    }
  }
  const declared = new Set(columns.map((column) => column.key));
  let primary: Constraint | undefined;
  const uniques: Constraint[] = [];
  for (const item of keys) {
    if (item.kind !== "PrimaryKey") {
      uniques.push(item);
    } else if (primary === undefined) {
      primary = item;
    } else {
      report("MultiplePrimaryKeys", `${label} declares more than one PRIMARY KEY`);
    }
  }
  const known = (owner: string, item: Constraint) => {
    for (const name of item.properties["columns"] as readonly string[]) {
      if (!declared.has(name)) {
        report(
          "UnknownColumn",
          `${owner} of ${label.toLowerCase()} refers to unknown column ${name}`,
        );
      }
    }
  };
  if (primary !== undefined) {
    known("The primary key", primary);
  }
  for (const item of uniques) {
    known("A unique key", item);
  }
  return {
    columns,
    constraints: [...(primary === undefined ? [] : [primary]), ...uniques],
    identity,
    name: identity.name,
    options: {},
  };
};

/**
 * Whether the declaration carries a primary or unique key on exactly `columns`, in the written
 * order and arity (ADR 0065 Decision 10.4, Option A). The keys are full-column ordered column
 * keys, so no permutation, leading subset, prefix, functional or mixed part, or nonunique key
 * satisfies a reference, and no implicit primary-key resolution applies: MySQL authored foreign
 * keys name their referenced columns explicitly.
 */
export const hasExternalKey = (table: DatabaseTable, columns: readonly string[]): boolean =>
  table.constraints.some((item) => {
    if (item.kind !== "PrimaryKey" && item.kind !== "Unique") {
      return false;
    }
    const key = item.properties["columns"];
    return (
      Array.isArray(key) &&
      key.length === columns.length &&
      key.every((column, index) => column === columns[index])
    );
  });

/**
 * Reports why a foreign key's reference to the external table `parent` does not resolve, with the
 * diagnostics `checkReference` gives for a managed parent: every referenced column must be
 * declared, the column counts must agree, and the referenced columns must be a declared primary or
 * unique key exactly, in order and arity (`hasExternalKey`).
 */
export const checkExternalReference = (
  constraint: Constraint,
  parent: DatabaseTable,
  report: Report,
): void => {
  const label = relationLabel(parent.identity);
  const referenced = constraint.properties["referencedColumns"] as readonly string[];
  const absent = referenced.find((name) => !parent.columns.some((column) => column.key === name));
  if (absent !== undefined) {
    report("UndeclaredColumn", `${absent} is not a column of ${label}`, absent, {
      column: absent,
      table: parent.identity,
    });
  } else if (referenced.length !== (constraint.properties["columns"] as readonly string[]).length) {
    report("IncompatibleChange", "the foreign key and its reference differ in column count");
  } else if (!hasExternalKey(parent, referenced)) {
    report(
      "MissingReferencedKey",
      `table ${label} has no primary key or unique index on (${referenced.join(", ")})`,
    );
  }
};

/**
 * The reached external declarations a reference resolves against (MYF-03 S2b), indexed by exact
 * table key and by a case-folded key of database and name. Both keep the first declaration of a
 * key, as a managed relation keeps its first CREATE TABLE.
 */
export interface VisibleExternals {
  readonly byCaseKey: ReadonlyMap<string, DatabaseTable>;
  readonly byKey: ReadonlyMap<string, DatabaseTable>;
}

/**
 * A declaration event of the document, dated by its statement position (MYF-03 S2b): an authored
 * external table declaration or a managed relation declaration (CREATE TABLE, CREATE VIEW, RENAME
 * TABLE destination). Forward-reference decisions use only the events later than the reference,
 * so an earlier declaration that a DROP or RENAME removed cannot suppress a forward external.
 */
export interface DeclarationEvent {
  readonly external: boolean;
  readonly identity: TableIdentity;
  readonly position: number;
}

/**
 * What a reference resolves against beyond the managed tables (MYF-03 S2b): the reached external
 * declarations; the case-folded database-and-name keys of the live managed relations and views,
 * which take precedence over any external lookup so the base managed diagnostic is preserved; and
 * the document's dated declaration events, with the referencing statement's position, for
 * forward-reference decisions.
 */
export interface ReferenceContext {
  readonly events: readonly DeclarationEvent[];
  readonly externals: VisibleExternals;
  readonly managedCaseKeys: ReadonlySet<string>;
  readonly position: number;
}

/**
 * The reference-resolution case key of an identity: database and name, both case-folded. Unlike
 * the declaration registries' case key, which keeps the database spelling exact, a reference is
 * case-aware in both parts, as the managed qualifier and relation checks are.
 */
export const externalReferenceCaseKey = (identity: TableIdentity): string =>
  JSON.stringify([
    identity.schema === undefined ? null : caseKey(identity.schema),
    caseKey(identity.name),
  ]);

/**
 * The reached external declaration whose database and name spellings differ only by case from
 * `identity`, if one exists. An exact-key match is a resolution, not a variant, and is left to
 * the caller, which looks it up first.
 */
export const caseVariantExternal = (
  externals: VisibleExternals,
  identity: TableIdentity,
): DatabaseTable | undefined =>
  externals.byKey.has(tableKey(identity))
    ? undefined
    : externals.byCaseKey.get(externalReferenceCaseKey(identity));

/**
 * The forward-reference decision for a target at `position` (MYF-03 S2b): the earliest later
 * external declaration whose database and name case-match the target, with whether any later
 * external declaration matches its exact key. `undefined` when no later external declaration
 * case-matches, or when a later managed declaration case-matches — a managed declaration, reached
 * or not, keeps the base managed behavior and its forward leniency.
 */
export const forwardExternalDeclaration = (
  events: readonly DeclarationEvent[],
  position: number,
  identity: TableIdentity,
): { readonly event: DeclarationEvent; readonly exact: boolean } | undefined => {
  const folded = externalReferenceCaseKey(identity);
  const later = events.filter(
    (event) => event.position > position && externalReferenceCaseKey(event.identity) === folded,
  );
  if (later.some((event) => !event.external)) {
    return undefined;
  }
  const external = later.filter((event) => event.external);
  const first = external[0];
  return first === undefined
    ? undefined
    : {
        event: first,
        exact: external.some((event) => tableKey(event.identity) === tableKey(identity)),
      };
};
