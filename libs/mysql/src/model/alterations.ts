import { Result } from "effect";

import { tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseTable,
  MissingObject,
  SchemaValue,
} from "@uncutsql/core";

import type { AlterTableAction, ColumnPosition } from "../codecs/alter-table.ts";
import type {
  ColumnAttribute,
  ColumnDefinition,
  ForeignKeyElement,
  KeyPart,
} from "../codecs/create-table/types.ts";
import { charsetTypes } from "../codecs/type-name.ts";
import type { TypeNameKey } from "../codecs/type-name.ts";
import type { CharsetPair } from "./charsets.ts";
import {
  checkModel,
  columnAttributeModel,
  expressionColumns,
  foreignKeyModel,
  indexModel,
  keyPartColumns,
  primaryKeyModel,
  sortColumnConstraints,
} from "./constraints.ts";
import type { ReferenceContext } from "./externals.ts";
import {
  charsetOption,
  charsetOptions,
  collationOption,
  relationIdentity,
  relationLabel,
} from "./identity.ts";
import { checkIndexName, coveringTerms, covers } from "./indexes.ts";
import type { LiveKey } from "./indexes.ts";
import {
  addGeneratedKeys,
  adoptKeys,
  checkNeededKeys,
  checkReference,
  dropKeys,
  nameConstraints,
} from "./key-alterations.ts";
import { foldKey } from "./names.ts";
import type { ModelRules } from "./profile.ts";
import { checkAutoIncrement, columnModel } from "./tables.ts";
import type { Report } from "./tables.ts";

/*
 * `ALTER TABLE` on the model; keys and constraints are in `key-alterations.ts`. The column actions (ADR 0036 Decision 3, H6), as MySQL 8.4 applies
 * one statement: every target names a column as it was before the statement, and each column is
 * targeted once. Renamed and redefined columns keep their place; then added columns and columns
 * with `FIRST` or `AFTER` are placed in statement order, `AFTER` naming a column as it is after the
 * statement. Dropped columns leave indexes (unless the statement adds a column of the same name,
 * which then takes their place) and take with them the `CHECK`s that read only them; renames carry
 * into indexes and foreign keys. Other expressions that read a dropped or renamed
 * column refuse the statement.
 */

/** The columns a statement renames, by their previous key. */
export type ColumnRenames = ReadonlyMap<string, string>;

export interface AlteredTable {
  /** The generated keys of foreign keys the server holds after the statement. */
  readonly live: readonly LiveKey[];
  readonly renames: ColumnRenames;
  readonly table: DatabaseTable;
}

type DefinitionAction = Extract<AlterTableAction, { readonly column: ColumnDefinition }>;

/** How messages name an action. */
export const describeAction = (action: AlterTableAction): string => {
  switch (action._tag) {
    case "AddColumn":
      return `ADD COLUMN ${action.column.name}`;
    case "ModifyColumn":
      return `MODIFY COLUMN ${action.column.name}`;
    case "ChangeColumn":
      return `CHANGE COLUMN ${action.name}`;
    case "DropColumn":
      return `DROP COLUMN ${action.column}`;
    case "RenameColumn":
      return `RENAME COLUMN ${action.name} TO ${action.target}`;
    case "SetDefault":
      return `ALTER COLUMN ${action.column} SET DEFAULT`;
    case "DropDefault":
      return `ALTER COLUMN ${action.column} DROP DEFAULT`;
    case "DefaultCharset":
      return "DEFAULT CHARACTER SET";
    case "AddPrimaryKey":
      return "ADD PRIMARY KEY";
    case "AddIndex": {
      const name = action.element.name;
      return `ADD ${action.element._tag === "Unique" ? "UNIQUE KEY" : "INDEX"}${name === undefined ? "" : ` ${name}`}`;
    }
    case "AddCheck":
    case "AddForeignKey": {
      const name = action.element.constraint;
      return `ADD ${name === undefined ? "" : `CONSTRAINT ${name} `}${action._tag === "AddCheck" ? "CHECK" : "FOREIGN KEY"}`;
    }
    case "DropPrimaryKey":
      return "DROP PRIMARY KEY";
    case "DropIndex":
      return `DROP INDEX ${action.name}`;
    case "DropForeignKey":
      return `DROP FOREIGN KEY ${action.name}`;
    case "DropCheck":
      return `DROP CHECK ${action.name}`;
    case "DropConstraint":
      return `DROP CONSTRAINT ${action.name}`;
    case "RenameIndex":
      return `RENAME INDEX ${action.name} TO ${action.target}`;
  }
};

/**
 * The name of the existing column an action targets, as it is before the statement. Exported
 * module-internally for the language service.
 */
export const targetOf = (action: AlterTableAction): string | undefined => {
  switch (action._tag) {
    case "ModifyColumn":
      return action.column.name;
    case "ChangeColumn":
    case "RenameColumn":
      return action.name;
    case "DropColumn":
    case "SetDefault":
    case "DropDefault":
      return action.column;
    default:
      return undefined;
  }
};

const defines = (action: AlterTableAction): action is DefinitionAction =>
  action._tag === "AddColumn" || action._tag === "ModifyColumn" || action._tag === "ChangeColumn";

const find = (column: DatabaseColumn, kind: string): Constraint | undefined =>
  column.constraints.find((item) => item.kind === kind);

const storageOf = (column: DatabaseColumn): unknown =>
  find(column, "Generated")?.properties["storage"];

/** Whether a column has a string type without a charset pair. */
const lacksCharset = (column: DatabaseColumn): boolean => {
  const type = column.dataType as { readonly charset?: unknown; readonly name?: unknown } | null;
  return type !== null && charsetTypes.has(type.name as TypeNameKey) && type.charset === undefined;
};

/** Whether a key part on the column needs a prefix length. */
const needsPrefix = (column: DatabaseColumn): boolean => {
  const type = column.dataType as { readonly name?: unknown } | null;
  return /(?:text|blob|^json)$/.test(String(type?.name));
};

const columnsOf = (item: Constraint, key: "columns" | "referencedColumns"): readonly string[] =>
  item.properties[key] as readonly string[];

/**
 * Whether a constraint references `table`. Exported module-internally for the internal data
 * resolution (`model/data-resolution.ts`); not re-exported by the package index.
 */
export const referencesTable = (
  item: Constraint,
  table: Pick<DatabaseTable, "identity">,
): boolean =>
  item.kind === "ForeignKey" &&
  tableKey(
    relationIdentity(
      item.properties["database"] as string | undefined,
      item.properties["table"] as string,
    ),
  ) === tableKey(table.identity);

/** A table whose foreign keys to `parent` follow the renames of its columns. */
export const renameReferencedColumns = (
  table: DatabaseTable,
  parent: DatabaseTable,
  renames: ColumnRenames,
): DatabaseTable => {
  const affected = (item: Constraint): boolean =>
    referencesTable(item, parent) &&
    columnsOf(item, "referencedColumns").some((column) => renames.has(column));
  if (!table.constraints.some(affected)) {
    return table;
  }
  return {
    ...table,
    constraints: table.constraints.map((item) =>
      affected(item)
        ? {
            ...item,
            properties: {
              ...item.properties,
              referencedColumns: columnsOf(item, "referencedColumns").map(
                (column) => renames.get(column) ?? column,
              ),
            },
          }
        : item,
    ),
  };
};

/**
 * The table after the actions of one statement, or `undefined` after reporting why the statement
 * cannot apply. `declared` are all the declared tables, this one included, for the foreign keys
 * that reference it; `context` holds what new foreign keys resolve against beyond them:
 * the reached external declarations under the Option A key rules, the live managed relations
 * and views case-folded, which take precedence over any external lookup, and the dated declaration
 * events for forward references. `held` are its generated keys. Drops and index renames apply
 * first (`model/key-alterations.ts`), then the columns, then what the statement adds.
 */
export const alterTableModel = (
  original: DatabaseTable,
  held: readonly LiveKey[],
  actions: readonly AlterTableAction[],
  declared: readonly DatabaseTable[],
  context: ReferenceContext,
  report: Report,
  rules: ModelRules,
): AlteredTable | undefined => {
  const label = relationLabel(original.identity);
  let refused = false;
  const fail = (
    what: string,
    code: string,
    message: string,
    column?: string,
    missing?: MissingObject,
  ) => {
    refused = true;
    report(
      code,
      `ALTER TABLE ${label}${what === "" ? "" : ` ${what}`}: ${message}`,
      column,
      missing,
    );
  };
  const refuse = (
    action: AlterTableAction,
    code: string,
    message: string,
    column?: string,
    missing?: MissingObject,
  ) => fail(describeAction(action), code, message, column, missing);

  const pruned = dropKeys(original, held, actions, refuse, rules);
  const { live, table } = pruned;
  const self = tableKey(original.identity);
  const tables = declared.map((item) => (tableKey(item.identity) === self ? table : item));

  // The default charset, which new definitions without their own pair inherit.
  const charsets = actions.flatMap((action) => (action._tag === "DefaultCharset" ? [action] : []));
  const previousPair: CharsetPair | undefined =
    table.options?.[charsetOption] === undefined
      ? undefined
      : {
          charset: table.options[charsetOption] as string,
          collation: table.options[collationOption] as string,
        };
  let pair = previousPair;
  if (charsets.length) {
    const resolved = rules.charsets.optionsCharsetPair(
      charsets.flatMap(({ charset, collation }) => [
        { _tag: "CharacterSet" as const, charset },
        ...(collation === undefined ? [] : [{ _tag: "Collate" as const, collation }]),
      ]),
    );
    if (Result.isFailure(resolved)) {
      refuse(charsets[0]!, "InvalidCharset", resolved.failure.message);
    } else {
      pair = resolved.success;
    }
  }

  // The targets, by the key they had before the statement.
  const existing = new Map(table.columns.map((column) => [column.key, column]));
  const targets = new Map<string, AlterTableAction>();
  for (const action of actions) {
    const name = targetOf(action);
    if (name === undefined) {
      continue;
    }
    const key = foldKey(name);
    if (!existing.has(key)) {
      refuse(action, "UndeclaredColumn", `column ${name} is not a column of ${label}`, key);
    } else if (targets.has(key)) {
      refuse(
        action,
        "UndeclaredColumn",
        `column ${name} is already changed by an earlier action of the statement`,
        key,
      );
    } else {
      targets.set(key, action);
    }
  }

  // The new definitions, with whether each writes NULL.
  const definitions = new Map<AlterTableAction, ReturnType<typeof columnModel>>();
  for (const action of actions) {
    if (defines(action)) {
      definitions.set(
        action,
        columnModel(
          action.column,
          pair,
          (code, message, column) => refuse(action, code, message, column),
          rules,
        ),
      );
    }
  }

  // The columns in place, then the placements in statement order.
  interface Entry {
    readonly action?: AlterTableAction;
    readonly column: DatabaseColumn;
    /** The key before the statement; absent for an added column. */
    readonly origin?: string;
  }
  const entries: Entry[] = [];
  const dropped = new Set<string>();
  const renames = new Map<string, string>();
  for (const column of table.columns) {
    const origin = column.key;
    const action = targets.get(origin);
    if (action === undefined) {
      entries.push({ column, origin });
      continue;
    }
    switch (action._tag) {
      case "DropColumn":
        dropped.add(origin);
        break;
      case "RenameColumn": {
        const key = foldKey(action.target);
        if (key !== origin) {
          renames.set(origin, key);
        }
        entries.push({ action, column: { ...column, key, name: action.target }, origin });
        break;
      }
      case "ModifyColumn":
      case "ChangeColumn": {
        const next = definitions.get(action)!.column;
        if (next.key !== origin) {
          renames.set(origin, next.key);
        }
        const from = storageOf(column);
        const to = storageOf(next);
        if (
          from !== to &&
          !(from === "STORED" && to === undefined) &&
          !(from === undefined && to === "STORED")
        ) {
          refuse(
            action,
            "IncompatibleChange",
            `the server cannot change a ${String(from ?? "plain")} column to ${String(to ?? "plain")} in place`,
            origin,
          );
        }
        // A check that is a constraint of the table survives a redefinition; one that is an
        // attribute of the column is replaced.
        const checks =
          rules.columnChecks === "constraint"
            ? column.constraints.filter((item) => item.kind === "Check")
            : [];
        entries.push({
          action,
          column: {
            ...next,
            constraints: sortColumnConstraints([...checks, ...next.constraints]),
          },
          origin,
        });
        break;
      }
      case "SetDefault":
      case "DropDefault": {
        if (action._tag === "SetDefault" && find(column, "Generated") !== undefined) {
          refuse(action, "IncompatibleChange", "a generated column takes no default", origin);
        }
        const others = column.constraints.filter((item) => item.kind !== "Default");
        entries.push({
          action,
          column: {
            ...column,
            constraints: sortColumnConstraints(
              action._tag === "SetDefault"
                ? [...others, columnAttributeModel(action.value)!]
                : others,
            ),
          },
          origin,
        });
        break;
      }
    }
  }
  const place = (entry: Entry, action: AlterTableAction, position: ColumnPosition | undefined) => {
    if (position === undefined) {
      entries.push(entry);
    } else if ("first" in position) {
      entries.unshift(entry);
    } else {
      const key = foldKey(position.after);
      const at = entries.findIndex((item) => item.column.key === key);
      if (at < 0) {
        refuse(
          action,
          "UndeclaredColumn",
          `AFTER names ${position.after}, which is not a column of ${label} at this point of the statement`,
          key,
        );
        entries.push(entry);
      } else {
        entries.splice(at + 1, 0, entry);
      }
    }
  };
  for (const action of actions) {
    if (action._tag === "AddColumn") {
      place({ action, column: definitions.get(action)!.column }, action, action.position);
    } else if (defines(action) && action.position !== undefined) {
      const at = entries.findIndex((item) => item.action === action);
      if (at >= 0) {
        const [entry] = entries.splice(at, 1);
        place(entry!, action, action.position);
      }
    }
  }

  // Column names are free once every action has applied, so renames may swap them.
  const byKey = new Map<string, Entry[]>();
  for (const entry of entries) {
    byKey.set(entry.column.key, [...(byKey.get(entry.column.key) ?? []), entry]);
  }
  for (const [key, same] of byKey) {
    if (same.length > 1) {
      const entry =
        same.find((item) => item.origin !== key && item.action !== undefined) ??
        same.find((item) => item.action !== undefined)!;
      refuse(
        entry.action!,
        "DuplicateColumn",
        `column ${entry.column.name} already exists in ${label}`,
        key,
      );
    }
  }
  if (!entries.length) {
    fail("", "IncompatibleChange", `the statement would leave ${label} without a column`);
  }
  if (refused) {
    return undefined;
  }

  const gone = (columns: Iterable<string>): string | undefined =>
    [...columns].find((column) => dropped.has(column));
  const moved = (columns: Iterable<string>): string | undefined =>
    [...columns].find((column) => dropped.has(column) || renames.has(column));
  const spelled = (key: string): string => existing.get(key)?.name ?? key;
  /** Refuses a change of the column `key`, which something of the table or another one uses. */
  const dependent = (key: string, user: string) => {
    const action = targets.get(key)!;
    refuse(
      action,
      "DependentObject",
      `${user} uses column ${spelled(key)}, which cannot be ${dropped.has(key) ? "dropped" : "renamed"}`,
      key,
    );
  };
  const renamed = (key: string): string => renames.get(key) ?? key;

  /**
   * The column a key part on the column `key` is on after the statement, or `undefined` when the
   * part goes. The server takes the first column, in the new order, that was that column or that
   * the statement adds under its name.
   */
  const keyed = (key: string, user: string): string | undefined => {
    const entry = entries.find((item) =>
      item.origin === undefined ? item.column.key === key : item.origin === key,
    );
    if (entry === undefined) {
      return undefined;
    }
    if (entry.origin === undefined && needsPrefix(entry.column)) {
      refuse(
        entry.action!,
        "IncompatibleChange",
        `the server keeps ${user} on the added column ${entry.column.name}, whose type needs a prefix there: add it in a later statement`,
        key,
      );
    }
    return entry.column.key;
  };

  /** Key parts on their columns after the statement. */
  const keyParts = (terms: readonly SchemaValue[], user: string): readonly SchemaValue[] =>
    terms.flatMap((term) => {
      const part = term as { readonly column?: string; readonly expression?: SchemaValue };
      if (part.column === undefined) {
        const read = moved(expressionColumns(part.expression));
        if (read !== undefined) {
          dependent(read, `a functional key part of ${user}`);
        }
        return [term];
      }
      const column = keyed(part.column, user);
      return column === undefined ? [] : [{ ...(term as object), column } as SchemaValue];
    });

  let primaryKey: Constraint | undefined;
  const indexes: DatabaseIndex[] = [];
  for (const index of table.indexes ?? []) {
    const terms = keyParts(index.terms, `index ${index.name}`);
    if (terms.length) {
      indexes.push({ ...index, terms });
    }
  }

  // Foreign keys, of this table and of those that reference it.
  for (const other of tables) {
    const own = tableKey(other.identity) === tableKey(table.identity);
    for (const item of other.constraints) {
      if (item.kind !== "ForeignKey") {
        continue;
      }
      const user = `foreign key ${String(item.properties["name"] ?? `(${columnsOf(item, "columns").join(", ")})`)}${own ? "" : ` of table ${relationLabel(other.identity)}`}`;
      const used = [
        own ? gone(columnsOf(item, "columns")) : undefined,
        referencesTable(item, table) ? gone(columnsOf(item, "referencedColumns")) : undefined,
      ].find((column) => column !== undefined);
      if (used !== undefined) {
        dependent(used, user);
      }
    }
  }

  // CHECKs: one that reads only a dropped column goes with it. Under "attribute" a column CHECK
  // belongs to its own column, so it refuses the drop of another column it reads.
  const removed = new Set<Constraint>(
    rules.columnChecks === "constraint"
      ? []
      : table.columns.flatMap((column) => {
          const action = targets.get(column.key);
          return action !== undefined && (defines(action) || action._tag === "DropColumn")
            ? column.constraints.filter((item) => item.kind === "Check")
            : [];
        }),
  );
  const checks = [
    ...table.constraints.map((item) => ({ column: undefined, item })),
    ...table.columns.flatMap((column) => column.constraints.map((item) => ({ column, item }))),
  ];
  for (const { column, item } of checks) {
    if (item.kind !== "Check" || removed.has(item)) {
      continue;
    }
    const read = expressionColumns(item.properties["expression"]);
    const used = moved(read);
    if (used === undefined) {
      continue;
    }
    if (
      dropped.has(used) &&
      read.size === 1 &&
      (column === undefined || rules.columnChecks === "constraint")
    ) {
      removed.add(item);
    } else if (column !== undefined && rules.columnChecks === "attribute") {
      dependent(used, `CHECK of column ${column.name}`);
    } else {
      dependent(used, `CHECK ${String(item.properties["name"] ?? "without a name")}`);
    }
  }

  // Generated and default expressions that the statement keeps.
  for (const column of table.columns) {
    const action = targets.get(column.key);
    if (action !== undefined && (defines(action) || action._tag === "DropColumn")) {
      continue;
    }
    for (const item of column.constraints) {
      if (
        item.kind !== "Generated" &&
        (item.kind !== "Default" || action?._tag === "SetDefault" || action?._tag === "DropDefault")
      ) {
        continue;
      }
      const used = moved(expressionColumns(item.properties["expression"]));
      if (used !== undefined) {
        dependent(
          used,
          `the ${item.kind === "Default" ? "default" : "generation expression"} of column ${column.name}`,
        );
      }
    }
  }

  // New expressions read columns of the table as it is after the statement.
  const final = new Map(entries.map((entry) => [entry.column.key, entry.column.name]));
  for (const action of actions) {
    const attributes: readonly ColumnAttribute[] = defines(action)
      ? action.column.attributes
      : action._tag === "SetDefault"
        ? [action.value]
        : [];
    for (const attribute of attributes) {
      if ("expression" in attribute) {
        for (const column of expressionColumns(attribute.expression)) {
          if (!final.has(column)) {
            refuse(
              action,
              "UndeclaredColumn",
              `an expression reads ${column}, which is not a column of ${label} after the statement`,
              column,
            );
          }
        }
      }
    }
  }

  // The primary key and the keys that column attributes add.
  const previousPrimary = table.constraints.find((item) => item.kind === "PrimaryKey");
  if (previousPrimary !== undefined) {
    const parts = keyParts(
      previousPrimary.properties["parts"] as readonly SchemaValue[],
      "the primary key",
    );
    if (parts.length) {
      primaryKey = { ...previousPrimary, properties: { parts } };
    }
  }
  // Generated keys follow the columns; those the model holds follow their index.
  let remaining: readonly LiveKey[] = live.flatMap((key) => {
    if (!key.modeled) {
      return [{ ...key, columns: key.columns.map(renamed) }];
    }
    const index = indexes.find((item) => item.key === foldKey(key.name));
    return index === undefined ? [] : [{ ...key, columns: keyPartColumns(index.terms) }];
  });
  /** Removes the generated keys that a new key covers. */
  const cover = (terms: readonly SchemaValue[]) => {
    const covered = remaining.filter((key) => covers(terms, key.columns, rules.usableKeyPart));
    remaining = remaining.filter((key) => !covered.includes(key));
    for (const key of covered.filter((item) => item.modeled)) {
      const at = indexes.findIndex((index) => index.key === foldKey(key.name));
      if (at >= 0) {
        indexes.splice(at, 1);
      }
    }
  };
  const addPrimaryKey = (action: AlterTableAction, parts: readonly KeyPart[]) => {
    if (primaryKey !== undefined) {
      refuse(action, "IncompatibleChange", `${label} already has a primary key`);
      return;
    }
    primaryKey = primaryKeyModel(parts);
    cover(primaryKey.properties["parts"] as readonly SchemaValue[]);
  };
  const takenNames = () =>
    new Set([
      "primary",
      ...indexes.map((index) => index.key),
      ...remaining.map((key) => foldKey(key.name)),
    ]);
  /** `base`, else the first of `base_2`, `base_3`, … that is free. */
  const freeName = (base: string): string => {
    const taken = takenNames();
    let name = base;
    for (let suffix = 2; taken.has(foldKey(name)); suffix++) {
      name = `${base}_${suffix}`;
    }
    return name;
  };
  const read = (action: AlterTableAction, what: string, columns: Iterable<string>) => {
    for (const column of columns) {
      if (!final.has(column)) {
        refuse(
          action,
          "UndeclaredColumn",
          `${what} ${column}, which is not a column of ${label} after the statement`,
          column,
        );
      }
    }
  };
  const readParts = (action: AlterTableAction, parts: readonly KeyPart[]) => {
    for (const part of parts) {
      if ("column" in part) {
        read(action, "a key part is on", [foldKey(part.column)]);
      } else {
        read(action, "an expression reads", expressionColumns(part.expression));
      }
    }
  };
  // The new constraints, in statement order.
  const added: Constraint[] = [];
  const newConstraints: Constraint[] = [];
  const foreignKeys: { action: AlterTableAction; element: ForeignKeyElement }[] = [];
  for (const action of actions) {
    switch (action._tag) {
      case "AddColumn":
      case "ModifyColumn":
      case "ChangeColumn":
        added.push(
          ...definitions.get(action)!.column.constraints.filter((item) => item.kind === "Check"),
        );
        for (const attribute of action.column.attributes) {
          const parts = [{ column: action.column.name }];
          if (attribute._tag === "PrimaryKey") {
            addPrimaryKey(action, parts);
          } else if (attribute._tag === "Unique") {
            cover(indexModel("", true, parts).terms);
            // The server names it after the column.
            indexes.push(indexModel(freeName(action.column.name), true, parts));
          }
        }
        break;
      case "AddPrimaryKey":
        readParts(action, action.keyParts);
        addPrimaryKey(action, action.keyParts);
        break;
      case "AddIndex": {
        const element = action.element;
        readParts(action, element.keyParts);
        const unique = element._tag === "Unique";
        const index = indexModel("", unique, element.keyParts, element.using);
        for (const terms of coveringTerms([index])) {
          cover(terms);
        }
        const declaredName =
          element.name ?? (element._tag === "Unique" ? element.constraint : undefined);
        const first = element.keyParts[0]!;
        const name =
          declaredName ??
          freeName(
            "column" in first
              ? (final.get(foldKey(first.column)) ?? first.column)
              : "functional_index",
          );
        if (
          checkIndexName(name, takenNames(), label, (code, message) =>
            refuse(action, code, message),
          )
        ) {
          indexes.push(indexModel(name, unique, element.keyParts, element.using));
        }
        break;
      }
      case "AddCheck": {
        const item = checkModel(action.element);
        read(action, "an expression reads", expressionColumns(item.properties["expression"]));
        added.push(item);
        newConstraints.push(item);
        break;
      }
      case "AddForeignKey": {
        const item = foreignKeyModel(action.element, table.identity.schema);
        read(action, "the foreign key is on", columnsOf(item, "columns"));
        added.push(item);
        newConstraints.push(item);
        foreignKeys.push({ action, element: action.element });
        break;
      }
    }
  }
  if (foreignKeys.length && !refused) {
    const next = addGeneratedKeys(
      primaryKey?.properties["parts"] as readonly SchemaValue[] | undefined,
      indexes,
      remaining,
      foreignKeys,
      (column) => final.get(column) ?? column,
      label,
      refuse,
      rules,
    );
    indexes.splice(0, indexes.length, ...next.indexes);
    remaining = next.live;
  }

  // Primary-key columns are NOT NULL.
  const primaryColumns = new Set(
    keyPartColumns((primaryKey?.properties["parts"] as readonly SchemaValue[] | undefined) ?? []),
  );
  const columns = entries.map(({ action, column }) => {
    const kept = {
      ...column,
      constraints: column.constraints.filter((item) => !removed.has(item)),
    };
    if (!primaryColumns.has(column.key)) {
      return kept;
    }
    if (action !== undefined && definitions.get(action)?.explicitNull) {
      refuse(
        action,
        "IncompatibleChange",
        `column ${column.name} is in the primary key and cannot be NULL`,
        column.key,
      );
    }
    return find(kept, "NotNull") === undefined
      ? {
          ...kept,
          constraints: sortColumnConstraints([
            ...kept.constraints,
            { kind: "NotNull", properties: {} },
          ]),
        }
      : kept;
  });

  // A table that gains a default charset cannot keep a string column on the unknown previous one.
  if (previousPair === undefined && pair !== undefined) {
    for (const column of columns.filter(lacksCharset)) {
      refuse(
        charsets[0]!,
        "IncompatibleChange",
        `column ${column.name} has no known CHARACTER SET, which the new default does not change: redefine it in the same statement`,
        column.key,
      );
    }
  }

  const previous = new Map(
    pruned.names
      .filter((item) => !pruned.removed.has(item.constraint) && !removed.has(item.constraint))
      .map((item) => [item.constraint, item]),
  );
  const constraints = table.constraints.flatMap((item) => {
    if (item.kind === "PrimaryKey" || removed.has(item)) {
      return [];
    }
    if (item.kind !== "ForeignKey") {
      return [item];
    }
    const next = {
      ...item,
      properties: {
        ...item.properties,
        columns: columnsOf(item, "columns").map(renamed),
        ...(referencesTable(item, table)
          ? { referencedColumns: columnsOf(item, "referencedColumns").map(renamed) }
          : {}),
      },
    };
    const named = previous.get(item);
    if (named !== undefined) {
      previous.set(next, named);
    }
    return [next];
  });
  checkAutoIncrement(
    columns.filter((column) => find(column, "AutoIncrement")).map((column) => column.name),
    "the table",
    primaryKey,
    indexes,
    [...constraints, ...newConstraints],
    (code, message, column) => fail("", code, message, column),
  );
  if (refused) {
    return undefined;
  }
  const { indexes: _, ...rest } = table;
  const result: DatabaseTable = {
    ...rest,
    columns,
    constraints: [
      ...(primaryKey === undefined ? [] : [primaryKey]),
      ...constraints,
      ...newConstraints,
    ],
    ...(indexes.length ? { indexes } : {}),
    ...(charsets.length ? { options: charsetOptions(pair) } : {}),
  };
  const droppedForeignKeys = pruned.names
    .filter((item) => item.kind === "ForeignKey" && pruned.removed.has(item.constraint))
    .map((item) => item.name);
  const named = nameConstraints(result, previous, added, droppedForeignKeys, rules);
  const after = named.renamed
    ? adoptKeys(result, named.table, remaining, rules.usableKeyPart)
    : { live: remaining, table: named.table };

  if (added.length) {
    const seen = new Set<string>();
    for (const name of named.names) {
      if (seen.has(foldKey(name))) {
        fail("", "DuplicateConstraintName", `constraint name ${name} is used twice in ${label}`);
      }
      seen.add(foldKey(name));
    }
  }
  const droppedNames = new Set(
    rules.foreignKeyReplacement === "refused" ? droppedForeignKeys.map(foldKey) : [],
  );
  for (const [index, { action, element }] of foreignKeys.entries()) {
    const name = element.constraint;
    if (name !== undefined && droppedNames.has(foldKey(name))) {
      refuse(
        action,
        "DuplicateConstraintName",
        `the server cannot add foreign key ${name} in the statement that drops it: add it in a later statement`,
      );
    }
    const item = newConstraints.filter((entry) => entry.kind === "ForeignKey")[index]!;
    checkReference(
      item,
      after.table,
      tables,
      (code, message, column, missing) => refuse(action, code, message, column, missing),
      context,
    );
  }
  const keyDrop = actions.find(
    (action) => action._tag === "DropIndex" || action._tag === "DropPrimaryKey",
  );
  if (keyDrop !== undefined) {
    checkNeededKeys(
      keyDrop,
      { live: held, table: original },
      after,
      declared,
      pruned.removed,
      renamed,
      refuse,
      rules.usableKeyPart,
    );
  }
  return refused ? undefined : { ...after, renames };
};
