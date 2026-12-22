// The report of what the references of a document resolved against (ADR 0038 Decision 1). It reads
// the structure and changes nothing.
import { tableKey } from "@uncutsql/core";
import type {
  DatabaseEnum,
  DatabaseExtension,
  DatabaseExternals,
  DatabaseForeignData,
  DatabaseFunction,
  DatabasePublication,
  DatabaseTable,
  ExternalUse,
  TableIdentity,
} from "@uncutsql/core";

import type { Statement } from "../codecs/schema.ts";
import { statementLocation } from "../documents.ts";
import { foreignKeyReferences } from "./constraints.ts";
import { modelUserTypes } from "./enums.ts";
import { extensionByName } from "./extensions/catalog.ts";

/** The lists of the structure being read, as they are at the time of a call. */
export interface ExternalUseState {
  /** The external tables declared so far, in their final form once every statement is read. */
  readonly declaredTables: readonly DatabaseTable[];
  /** The external extensions declared so far. */
  readonly extensions: readonly DatabaseExtension[];
  /** The external foreign data wrappers and servers declared so far. */
  readonly foreignData: readonly DatabaseForeignData[];
  /** The external functions declared so far. */
  readonly functions: readonly DatabaseFunction[];
  /** Whether the structure manages a relation of that key. */
  readonly managed: (key: string) => boolean;
  /** The external publications declared so far. */
  readonly publications: readonly DatabasePublication[];
  /** The external tables that references resolve to, declared anywhere. */
  readonly tables: () => readonly DatabaseTable[];
}

export interface ExternalUses {
  /** Sets the statement being read; `undefined` when what it names is not a use. */
  readonly at: (position: number | undefined) => void;
  /** Records the external database of that name. */
  readonly database: (name: string) => void;
  readonly enum: (item: DatabaseEnum) => void;
  /** Records the extension when it is external. */
  readonly extension: (item: DatabaseExtension) => void;
  /** Records the external foreign data wrapper or server of that name. */
  readonly foreignData: (kind: "foreignDataWrapper" | "server", name: string) => void;
  /** Records the external targets of the table's foreign keys, with the referenced columns. */
  readonly foreignKeys: (table: DatabaseTable) => void;
  /** Records the function when it is external. */
  readonly function: (item: DatabaseFunction) => void;
  /** Records the external publication of that name. */
  readonly publication: (name: string) => void;
  /** Records the relation, with the named columns, when it is an external table. */
  readonly relation: (identity: TableIdentity, columns?: readonly string[]) => void;
  /** Calls the callback with the uses in the order they were found. */
  readonly report: () => void;
  /** Records the external role of that name. */
  readonly role: (name: string) => void;
  /** Records the external tablespace of that name. */
  readonly tablespace: (name: string) => void;
}

const columnsOfKey = (item: DatabaseTable["constraints"][number]): readonly string[] =>
  item.kind === "PrimaryKey" || item.kind === "Unique"
    ? (item.properties["columns"] as readonly string[])
    : [];

/**
 * The part of `table` that a reference uses: the named columns and, for a foreign key, the key they
 * match. An empty list of a foreign key stands for the columns of the primary key.
 */
const tablePart = (
  table: DatabaseTable,
  names: readonly string[],
  foreignKey: boolean,
): DatabaseTable => {
  const primary = table.constraints.find((item) => item.kind === "PrimaryKey");
  const used = new Set(
    foreignKey && !names.length && primary !== undefined ? columnsOfKey(primary) : names,
  );
  const key = foreignKey
    ? table.constraints.find((item) => {
        const columns = columnsOfKey(item);
        return columns.length === used.size && columns.every((column) => used.has(column));
      })
    : undefined;
  return {
    columns: table.columns.filter((column) => used.has(column.name)),
    constraints: key === undefined ? [] : [key],
    identity: table.identity,
    name: table.name,
    options: table.options,
  };
};

export const externalUses = (
  statements: readonly Statement[],
  state: ExternalUseState,
  onExternalUse: ((use: ExternalUse) => void) | undefined,
): ExternalUses => {
  let current: number | undefined;
  // Shapes are read once every statement is: a table can be declared after its reference.
  const found: { readonly at: number; readonly externals: () => DatabaseExternals }[] = [];
  const add = (externals: () => DatabaseExternals, at = current) => {
    if (onExternalUse !== undefined && at !== undefined) {
      found.push({ at, externals });
    }
  };
  const externalTable = (identity: TableIdentity) => {
    const key = tableKey(identity);
    return state.managed(key)
      ? undefined
      : state.tables().find((item) => tableKey(item.identity) === key);
  };
  const table = (seen: DatabaseTable, columns: readonly string[], foreignKey: boolean) => {
    add(() => {
      const key = tableKey(seen.identity);
      const final = state.declaredTables.find((item) => tableKey(item.identity) === key) ?? seen;
      return { tables: [tablePart(final, columns, foreignKey)] };
    });
  };
  /** An extension another extension requires is used by the `CREATE EXTENSION` of the latter. */
  const requirements = () => {
    for (const [position, statement] of statements.entries()) {
      if (statement._tag !== "CreateExtension") {
        continue;
      }
      for (const required of extensionByName(statement.name)?.requires ?? []) {
        const item = state.extensions.find((other) => other.name === required);
        if (item !== undefined) {
          add(() => ({ extensions: [item] }), position);
        }
      }
    }
  };
  return {
    at: (position) => {
      current = position;
    },
    database: (name) => add(() => ({ databases: [{ name }] })),
    enum: (item) => add(() => ({ enums: [item] })),
    extension: (item) => {
      if (state.extensions.includes(item)) {
        add(() => ({ extensions: [item] }));
      }
    },
    foreignData: (kind, name) => {
      const item = state.foreignData.find((one) => one.kind === kind && one.name === name);
      if (item !== undefined) {
        add(() => ({
          foreignData: [item as Extract<DatabaseForeignData, { readonly name: string }>],
        }));
      }
    },
    foreignKeys: (referencing) => {
      for (const { referenced, target } of foreignKeyReferences(referencing)) {
        const item = externalTable(target);
        if (item !== undefined) {
          table(item, referenced, true);
        }
      }
    },
    function: (item) => {
      if (state.functions.includes(item)) {
        add(() => ({ functions: [item] }));
      }
    },
    publication: (name) => {
      const item = state.publications.find((one) => one.name === name);
      if (item !== undefined) {
        add(() => ({ publications: [{ definition: {}, name: item.name }] }));
      }
    },
    relation: (identity, columns = []) => {
      const item = externalTable(identity);
      if (item !== undefined) {
        table(item, columns, false);
      }
    },
    report: () => {
      if (onExternalUse === undefined) {
        return;
      }
      requirements();
      const reported = new Set<string>();
      for (const { at, externals } of found.toSorted((left, right) => left.at - right.at)) {
        const use: ExternalUse = {
          ...statementLocation(statements, at),
          externals: modelUserTypes(externals()),
        };
        const key = JSON.stringify(use);
        if (!reported.has(key)) {
          reported.add(key);
          onExternalUse(use);
        }
      }
    },
    role: (name) => add(() => ({ roles: [{ name }] })),
    tablespace: (name) => add(() => ({ tablespaces: [{ name }] })),
  };
};
