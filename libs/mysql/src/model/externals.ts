import { Result } from "effect";

import type { Constraint, DatabaseColumn, DatabaseTable } from "@uncutsql/core";

import type { DeclareExternalTable } from "../codecs/declare-external.ts";
import { toDataType } from "./data-type.ts";
import { relationIdentity, relationLabel } from "./identity.ts";
import { foldKey } from "./names.ts";
import type { ModelRules } from "./profile.ts";
import type { Report } from "./tables.ts";

/*
 * The model of `DECLARE EXTERNAL TABLE` (ADR 0065 Decision 10.4, Option A): a core `DatabaseTable`
 * outside the managed scope, carrying only what the declaration states. It reuses the column
 * model's type and nullability terms, but none of the managed table's machinery (`tableModel`,
 * `tableIndexes`, `normalForm`): no indexes, no options, no charset inheritance, no derived names.
 * Writing a model back to declarations belongs to the canonical slice.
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
