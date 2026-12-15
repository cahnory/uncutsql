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

/*
 * Keys and foreign keys of ADR 0005 Decision 3. Identities are the model's own `{ schema, name }`
 * and column keys its folded names, compared exactly: the resolver folds and defaults nothing.
 */

interface KeyCandidate {
  /** Deferrable constraints are keys, but PostgreSQL refuses them as foreign-key targets. */
  readonly deferrable: boolean;
  readonly key: SemanticKey;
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

/** The column of a unique-index term that gives a key: a one-part reference without collation. */
const indexColumn = (term: SchemaValue): string | undefined => {
  if (!isRecord(term) || term["collation"] !== undefined) {
    return undefined;
  }
  const expression = term["expression"];
  return isRecord(expression) &&
    expression["_tag"] === "ColumnReference" &&
    expression["table"] === undefined &&
    expression["schema"] === undefined &&
    typeof expression["column"] === "string"
    ? expression["column"]
    : undefined;
};

const deriveTableKeys = (table: DatabaseTable): TableKeys => {
  const columns = new Map<string, boolean>();
  for (const column of list(table.columns)) {
    columns.set(column.key, !columns.has(column.key));
  }

  const keys: KeyCandidate[] = [];
  const add = (
    kind: SemanticKey["kind"],
    keyColumns: readonly (string | undefined)[],
    deferrable: boolean,
  ) => {
    // A key that names an undeclared (or ambiguously declared) column is dropped.
    if (
      keyColumns.length &&
      keyColumns.every((name) => name !== undefined && columns.get(name) === true)
    ) {
      keys.push({ deferrable, key: { columns: keyColumns as readonly string[], kind } });
    }
  };
  const isDeferrable = (constraint: Constraint) => constraint.properties?.["deferrable"] === true;

  for (const column of list(table.columns)) {
    for (const constraint of list(column.constraints)) {
      if (constraint?.kind === "PrimaryKey" || constraint?.kind === "Unique") {
        add(
          constraint.kind === "PrimaryKey" ? "primary" : "unique",
          [column.key],
          isDeferrable(constraint),
        );
      }
    }
  }
  for (const constraint of list(table.constraints)) {
    if (constraint?.kind === "PrimaryKey" || constraint?.kind === "Unique") {
      const keyColumns = names(constraint.properties["columns"]);
      if (keyColumns) {
        add(
          constraint.kind === "PrimaryKey" ? "primary" : "unique",
          keyColumns,
          isDeferrable(constraint),
        );
      }
    }
  }
  for (const index of list(table.indexes)) {
    if (index?.unique === true && index.where === null) {
      add("unique", list(index.terms).map(indexColumn), false);
    }
  }
  return { columns, keys, table };
};

interface TargetProblem {
  readonly code: "ambiguous-target" | "arity-mismatch" | "ineligible-target" | "missing-target";
  readonly message: string;
}

const arityMismatch = (target: number, arity: number): TargetProblem => ({
  code: "arity-mismatch",
  message: `The target has ${target} key columns for ${arity} child columns. Use the same number of columns on both sides.`,
});

const resolveTargetColumns = (
  parent: TableKeys,
  referenced: readonly string[] | undefined,
  arity: number,
): { readonly columns: readonly string[] } | TargetProblem => {
  if (!referenced) {
    const primary = parent.keys.filter(({ key }) => key.kind === "primary");
    if (primary.length > 1) {
      return { code: "ambiguous-target", message: "Declare exactly one parent primary key." };
    }
    const candidate = primary[0];
    if (!candidate) {
      return {
        code: "ineligible-target",
        message: "Declare a parent primary key or explicitly reference eligible unique columns.",
      };
    }
    if (candidate.deferrable) {
      return {
        code: "ineligible-target",
        message:
          "Make the parent primary key non-deferrable or explicitly reference eligible unique columns.",
      };
    }
    return candidate.key.columns.length === arity
      ? { columns: candidate.key.columns }
      : arityMismatch(candidate.key.columns.length, arity);
  }

  if (referenced.length !== arity) {
    return arityMismatch(referenced.length, arity);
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

  const requested = new Set(referenced);
  const eligible =
    requested.size === arity &&
    parent.keys.some(
      ({ deferrable, key }) =>
        !deferrable &&
        key.columns.length === arity &&
        new Set(key.columns).size === arity &&
        key.columns.every((column) => requested.has(column)),
    );
  return eligible
    ? { columns: referenced }
    : {
        code: "ineligible-target",
        message:
          "Reference all columns of a parent primary key, a non-deferrable unique constraint or a unique index. The index must be non-partial and use only column names without collations.",
      };
};

const quoted = (identity: TableIdentity) =>
  `${JSON.stringify(identity.schema)}.${JSON.stringify(identity.name)}`;

/**
 * The keys of every table and its foreign keys, resolved against `{ schema, name }` targets:
 * tables and external tables (ADR 0024 Decision 6). External tables get no entry of their own.
 */
export const resolveTableKeys = (schema: DatabaseSchema): TableKeysResolution => {
  const tables = list(schema.tables).map(deriveTableKeys);
  const externals = list(schema.externals?.tables).map(deriveTableKeys);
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

      const add = (
        constraint: Constraint,
        localNames: readonly string[] | undefined,
        referencedValue: SchemaValue | undefined,
      ) => {
        const { schema: targetSchema, table: name } = constraint.properties;
        // The constraint's name, as declared: a fact the SQL states.
        const constraintName = constraint.properties["name"];
        const named =
          typeof constraintName === "string" && constraintName !== ""
            ? { name: constraintName }
            : {};
        if (typeof name !== "string" || typeof targetSchema !== "string") {
          diagnostics.push({
            code: "postgresql.foreign-key.invalid-declaration",
            message: "Supply a parent table name and schema in the REFERENCES declaration.",
            severity: "error",
            subjects: [child],
          });
          return;
        }
        const columnNames = names(referencedValue);
        const identity: TableIdentity = { name, schema: targetSchema };
        const local = localNames ?? [];
        const parent = parents.get(tableKey(identity));
        const view = views.has(tableKey(identity));
        const unresolved = (code: string, message: string) => {
          diagnostics.push({
            code: `postgresql.foreign-key.${code}`,
            message: `Foreign key on ${JSON.stringify(local)} referencing ${quoted(identity)}${columnNames ? ` ${JSON.stringify(columnNames)}` : ""}. ${message}`,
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

        if (!local.length || local.some((column) => columns.get(column) !== true)) {
          unresolved("invalid-declaration", "Use child columns with exactly one declaration each.");
        } else if (referencedValue !== undefined && !columnNames) {
          unresolved(
            "invalid-declaration",
            "Use a nonempty list of parent column names or omit it.",
          );
        } else if (parent === null || (parent && view)) {
          unresolved("ambiguous-target", "Give relations in the parent schema distinct names.");
        } else if (!parent) {
          if (view) {
            unresolved("ineligible-target", "Reference a table with an eligible key.");
          } else {
            unresolved(
              "missing-target",
              "Declare the parent table in that schema or correct its name.",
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

      for (const column of list(table.columns)) {
        for (const constraint of list(column.constraints)) {
          if (constraint?.kind === "References") {
            const referenced = constraint.properties["column"];
            add(
              constraint,
              [column.key],
              referenced === undefined
                ? undefined
                : typeof referenced === "string"
                  ? [referenced]
                  : referenced,
            );
          }
        }
      }
      for (const constraint of list(table.constraints)) {
        if (constraint?.kind === "ForeignKey") {
          add(
            constraint,
            names(constraint.properties["columns"]),
            constraint.properties["referencedColumns"],
          );
        }
      }
      return { foreignKeys, identity: table.identity, keys: keys.map(({ key }) => key) };
    }),
  };
};
