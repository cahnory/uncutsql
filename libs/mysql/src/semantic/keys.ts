import { tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseSchema,
  DatabaseTable,
  SchemaValue,
  SemanticDiagnostic,
  SemanticForeignKey,
  SemanticKey,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { relationIdentity } from "../model/identity.ts";

/*
 * Keys and foreign keys of ADR 0011 Decision 3. Identities are the model's own `{ name, schema? }`
 * and column keys its folded names, compared exactly: the resolver folds and defaults nothing.
 * Nothing is derived from InnoDB's implicit foreign-key index or the `index` name of a foreign key.
 */

interface KeyCandidate {
  readonly key: SemanticKey;
  /** Whether a unique index has a prefix part: still a key, but not a foreign-key target. */
  readonly prefix: boolean;
}

interface TableKeys {
  /** Declared column keys; `false` for a key declared more than once (hand-written models). */
  readonly columns: ReadonlyMap<string, boolean>;
  readonly keys: readonly KeyCandidate[];
  readonly table: DatabaseTable;
}

interface ResolvedTableKeys {
  readonly foreignKeys: readonly SemanticForeignKey[];
  readonly identity: TableIdentity;
  readonly keys: readonly SemanticKey[];
}

export interface TableKeysResolution {
  readonly diagnostics: readonly SemanticDiagnostic[];
  /** One entry per structural table, in the model's order. */
  readonly tables: readonly ResolvedTableKeys[];
}

const names = (value: SchemaValue | undefined): readonly string[] | undefined =>
  Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")
    ? value
    : undefined;

const list = <T>(value: readonly T[] | undefined): readonly T[] =>
  Array.isArray(value) ? value : [];

/** A column key part `{ column, length?, order? }`; a functional part gives `undefined`. */
const columnPart = (
  part: SchemaValue,
): { readonly column: string; readonly prefix: boolean } | undefined =>
  isRecord(part) &&
  typeof part["column"] === "string" &&
  Object.keys(part).every((key) => key === "column" || key === "length" || key === "order")
    ? { column: part["column"], prefix: part["length"] !== undefined }
    : undefined;

/** A relation in backticks: `` `db`.`table` `` or `` `table` ``. */
export const quotedRelation = (identity: TableIdentity): string => {
  const quote = (name: string) => `\`${name.replaceAll("`", "``")}\``;
  return identity.schema === undefined
    ? quote(identity.name)
    : `${quote(identity.schema)}.${quote(identity.name)}`;
};

const deriveTableKeys = (table: DatabaseTable): TableKeys => {
  const columns = new Map<string, boolean>();
  for (const column of list(table.columns)) {
    columns.set(column.key, !columns.has(column.key));
  }

  const keys: KeyCandidate[] = [];
  const add = (kind: SemanticKey["kind"], parts: readonly SchemaValue[]) => {
    const resolved = parts.map(columnPart);
    // A key with a functional part, or naming an undeclared (or ambiguous) column, is dropped.
    if (
      resolved.length &&
      resolved.every((part) => part !== undefined && columns.get(part.column) === true)
    ) {
      const columnParts = resolved as readonly { column: string; prefix: boolean }[];
      keys.push({
        key: { columns: columnParts.map(({ column }) => column), kind },
        prefix: columnParts.some(({ prefix }) => prefix),
      });
    }
  };

  for (const constraint of list(table.constraints)) {
    if (constraint?.kind === "PrimaryKey" && isRecord(constraint.properties)) {
      add("primary", list(constraint.properties["parts"] as readonly SchemaValue[] | undefined));
    }
  }
  for (const index of list(table.indexes)) {
    if (index?.unique === true) {
      add("unique", list(index.terms));
    }
  }
  return { columns, keys, table };
};

/**
 * The keys of an external table as a foreign-key parent (MYF-03 S2b, ADR 0065 Decision 10.4
 * Option A): its declared column keys, and one candidate per `PrimaryKey`/`Unique` constraint
 * whose `properties.columns` are declared column keys. The declaration's keys are full-column and
 * ordered by construction, so a candidate never has a prefix part; a key naming an undeclared (or
 * ambiguous) column is dropped, as in `deriveTableKeys`. External tables get no resolution entry
 * of their own: they only serve as parents.
 */
const deriveExternalTableKeys = (table: DatabaseTable): TableKeys => {
  const columns = new Map<string, boolean>();
  for (const column of list(table.columns)) {
    columns.set(column.key, !columns.has(column.key));
  }
  const keys: KeyCandidate[] = [];
  for (const constraint of list(table.constraints)) {
    if (
      (constraint?.kind === "PrimaryKey" || constraint?.kind === "Unique") &&
      isRecord(constraint.properties)
    ) {
      const declared = names(constraint.properties["columns"]);
      if (declared !== undefined && declared.every((column) => columns.get(column) === true)) {
        keys.push({
          key: {
            columns: declared,
            kind: constraint.kind === "PrimaryKey" ? "primary" : "unique",
          },
          prefix: false,
        });
      }
    }
  }
  return { columns, keys, table };
};

interface TargetProblem {
  readonly code: "ambiguous-target" | "arity-mismatch" | "ineligible-target" | "missing-target";
  readonly message: string;
}

const resolveTargetColumns = (
  parent: TableKeys,
  referenced: readonly string[],
  arity: number,
): { readonly columns: readonly string[] } | TargetProblem => {
  if (referenced.length !== arity) {
    return {
      code: "arity-mismatch",
      message: `The target has ${referenced.length} key columns for ${arity} child columns. Use the same number of columns on both sides.`,
    };
  }
  for (const column of referenced) {
    const declared = parent.columns.get(column);
    if (declared === undefined) {
      return {
        code: "missing-target",
        message: `Parent column ${JSON.stringify(column)} is missing. Correct the referenced name or declare that column.`,
      };
    }
    if (!declared) {
      return {
        code: "ambiguous-target",
        message: `Parent column ${JSON.stringify(column)} has multiple declarations. Give the parent columns distinct names.`,
      };
    }
  }

  // MySQL 8.4 under restrict_fk_on_non_standard_key: the same columns in the same order.
  const eligible = parent.keys.some(
    ({ key, prefix }) =>
      (key.kind === "primary" || !prefix) &&
      key.columns.length === arity &&
      key.columns.every((column, index) => referenced[index] === column),
  );
  return eligible
    ? { columns: referenced }
    : {
        code: "ineligible-target",
        message:
          "Reference, in order, all columns of the parent primary key or of a unique index without prefix or functional parts.",
      };
};

/**
 * The keys of every table and its foreign keys, resolved against `{ name, schema? }` targets:
 * managed tables and the external tables of the model, which serve as parents only and get no
 * entry of their own (MYF-03 S2b).
 */
export const resolveTableKeys = (schema: DatabaseSchema): TableKeysResolution => {
  const tables = list(schema.tables).map(deriveTableKeys);
  const externals = list(schema.externals?.tables).map(deriveExternalTableKeys);
  const parents = new Map<string, TableKeys | null>();
  for (const table of [...tables, ...externals]) {
    const key = tableKey(table.table.identity);
    parents.set(key, parents.has(key) ? null : table);
  }
  const views = new Set(list(schema.views).map(({ identity }) => tableKey(identity)));

  const diagnostics: SemanticDiagnostic[] = [];
  return {
    diagnostics,
    tables: tables.map(({ columns, keys, table }) => {
      const foreignKeys: SemanticForeignKey[] = [];
      const child = { identity: table.identity, kind: "relation" } as const;

      const add = (constraint: Constraint) => {
        const properties = isRecord(constraint.properties) ? constraint.properties : {};
        // The constraint's name, as declared: a fact the SQL states.
        const constraintName = properties["name"];
        const named =
          typeof constraintName === "string" && constraintName !== ""
            ? { name: constraintName }
            : {};
        const { database, table: name } = properties;
        if (typeof name !== "string" || (database !== undefined && typeof database !== "string")) {
          diagnostics.push({
            code: "mysql.foreign-key.invalid-declaration",
            message:
              "Supply a parent table name and an optional database in the REFERENCES clause.",
            severity: "error",
            subjects: [child],
          });
          return;
        }
        const local = names(properties["columns"] as SchemaValue | undefined) ?? [];
        const referencedValue = properties["referencedColumns"] as SchemaValue | undefined;
        const columnNames = names(referencedValue);
        const identity = relationIdentity(database, name);
        const parent = parents.get(tableKey(identity));
        const view = views.has(tableKey(identity));
        const unresolved = (code: string, message: string) => {
          diagnostics.push({
            code: `mysql.foreign-key.${code}`,
            message: `Foreign key on ${JSON.stringify(local)} referencing ${quotedRelation(identity)}${columnNames ? ` ${JSON.stringify(columnNames)}` : ""}. ${message}`,
            severity: "error",
            subjects: [child, { identity, kind: "relation" }],
          });
          foreignKeys.push({
            columns: local,
            ...named,
            target: {
              ...(columnNames === undefined ? {} : { columnNames }),
              name,
              status: "unresolved",
              table: identity,
            },
          });
        };

        if (
          !local.length ||
          new Set(local).size !== local.length ||
          local.some((column) => columns.get(column) !== true)
        ) {
          unresolved("invalid-declaration", "Use child columns with exactly one declaration each.");
        } else if (!columnNames) {
          unresolved("invalid-declaration", "Use a nonempty list of parent column names.");
        } else if (parent === null || (parent && view)) {
          unresolved("ambiguous-target", "Give relations in the parent database distinct names.");
        } else if (!parent) {
          if (view) {
            unresolved("ineligible-target", "Reference a table with an eligible key.");
          } else {
            unresolved(
              "missing-target",
              "Declare the parent table in that database or correct its name.",
            );
          }
        } else {
          const target = resolveTargetColumns(parent, columnNames, local.length);
          if ("code" in target) {
            unresolved(target.code, target.message);
          } else {
            foreignKeys.push({
              columns: local,
              ...named,
              target: { columns: target.columns, status: "resolved", table: parent.table.identity },
            });
          }
        }
      };

      for (const constraint of list(table.constraints)) {
        if (constraint?.kind === "ForeignKey") {
          add(constraint);
        }
      }
      return { foreignKeys, identity: table.identity, keys: keys.map(({ key }) => key) };
    }),
  };
};
