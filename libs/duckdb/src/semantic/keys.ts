import { Effect, Result } from "effect";

import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseSchema,
  DatabaseTable,
  SchemaValue,
  SemanticDiagnostic,
  SemanticForeignKey,
  SemanticKey,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { formatDataType, fromDataType, toDataType } from "../model/data-type.ts";

/*
 * Keys and foreign keys of ADR 0015 Decision 4. Identities are the model's own `{ name, schema }`
 * and column keys its folded names, compared exactly: the resolver folds and defaults nothing.
 * `PRIMARY KEY`, `UNIQUE` and `FOREIGN KEY` are table constraints whatever their placement
 * (ADR 0013 Decision 6). Only constraints are foreign-key targets; a unique index alone is not.
 */

interface KeyCandidate {
  /** Whether a `PrimaryKey` or `Unique` constraint gives the key: only those are FK targets. */
  readonly constraint: boolean;
  readonly key: SemanticKey;
}

interface TableKeys {
  /** Declared columns by key; `null` for a key declared more than once (hand-written models). */
  readonly columns: ReadonlyMap<string, DatabaseColumn | null>;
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

/** The column of an index term `{ column }`; an expression term gives `undefined`. */
const indexColumn = (term: SchemaValue): string | undefined =>
  isRecord(term) && Object.keys(term).length === 1 && typeof term["column"] === "string"
    ? term["column"]
    : undefined;

const nestedNames: ReadonlySet<string> = new Set(["array", "list", "map", "struct", "union"]);

/** The canonical spelling of `dataType`, or `undefined` when the model value is invalid. */
const canonicalText = (dataType: SchemaValue): string | undefined =>
  Result.getOrUndefined(Effect.runSync(Effect.result(formatDataType(dataType))));

/** The canonical spelling of a valid nested `dataType`, or undefined for any other value. */
const nestedTypeText = (dataType: SchemaValue): string | undefined => {
  const syntax = fromDataType(dataType);
  return Result.isSuccess(syntax) && nestedNames.has(toDataType(syntax.success).name)
    ? canonicalText(dataType)
    : undefined;
};

/** A type for messages: its canonical spelling, or its JSON when the model value is invalid. */
const typeText = (dataType: SchemaValue): string =>
  canonicalText(dataType) ?? JSON.stringify(dataType);

const isGenerated = (column: DatabaseColumn): boolean =>
  list(column.constraints).some((item) => item?.kind === "Generated");

/** A relation as `"schema"."table"`. */
export const quotedRelation = (identity: TableIdentity): string =>
  `${JSON.stringify(identity.schema)}.${JSON.stringify(identity.name)}`;

const columnSubject = (table: DatabaseTable, column: DatabaseColumn) =>
  ({ identity: { key: column.key, table: table.identity }, kind: "column" }) as const;

/** The `duckdb.key.unsupported-column` error of a nested-type or generated key column. */
const unsupportedColumn = (
  table: DatabaseTable,
  column: DatabaseColumn,
  nestedType: string | undefined,
): SemanticDiagnostic => {
  const name = `${quotedRelation(table.identity)}.${JSON.stringify(column.name)}`;
  return {
    code: "duckdb.key.unsupported-column",
    message:
      nestedType === undefined
        ? `Generated column ${name} cannot be part of a DuckDB primary key, unique constraint or foreign key. Remove it from the key.`
        : `Column ${name} of type ${nestedType} cannot be part of a DuckDB key or index. Remove it from the key.`,
    severity: "error",
    subjects: [columnSubject(table, column)],
  };
};

const deriveTableKeys = (table: DatabaseTable, diagnostics: SemanticDiagnostic[]): TableKeys => {
  const columns = new Map<string, DatabaseColumn | null>();
  for (const column of list(table.columns)) {
    columns.set(column.key, columns.has(column.key) ? null : column);
  }

  const keys: KeyCandidate[] = [];
  const add = (
    kind: SemanticKey["kind"],
    keyColumns: readonly (string | undefined)[],
    constraint: boolean,
  ) => {
    const declared = keyColumns.map((name) => (name === undefined ? undefined : columns.get(name)));
    // A key with an expression term, or naming an undeclared (or ambiguous) column, is dropped.
    if (!declared.length || declared.some((column) => column === undefined || column === null)) {
      return;
    }
    // Keys the server refuses (facts 8, 9, P10): nested types, and generated columns of a constraint.
    const refused = (declared as readonly DatabaseColumn[]).flatMap((column) => {
      const nestedType = nestedTypeText(column.dataType);
      return nestedType !== undefined || (constraint && isGenerated(column))
        ? [unsupportedColumn(table, column, nestedType)]
        : [];
    });
    if (refused.length) {
      diagnostics.push(...refused);
      return;
    }
    keys.push({ constraint, key: { columns: keyColumns as readonly string[], kind } });
  };

  for (const constraint of list(table.constraints)) {
    if (constraint?.kind === "PrimaryKey" || constraint?.kind === "Unique") {
      const keyColumns = names(constraint.properties?.["columns"]);
      if (keyColumns) {
        add(constraint.kind === "PrimaryKey" ? "primary" : "unique", keyColumns, true);
      }
    }
  }
  for (const index of list(table.indexes)) {
    if (index?.unique === true) {
      add("unique", list(index.terms).map(indexColumn), false);
    }
  }
  return { columns, keys, table };
};

interface TargetProblem {
  readonly code:
    | "ambiguous-target"
    | "arity-mismatch"
    | "ineligible-target"
    | "missing-target"
    | "type-mismatch";
  readonly message: string;
}

const resolveTargetColumns = (
  parent: TableKeys,
  local: readonly DatabaseColumn[],
  referenced: readonly string[],
): TargetProblem | undefined => {
  if (referenced.length !== local.length) {
    return {
      code: "arity-mismatch",
      message: `The target has ${referenced.length} key columns for ${local.length} child columns. Use the same number of columns on both sides.`,
    };
  }
  const targets: DatabaseColumn[] = [];
  for (const name of referenced) {
    const declared = parent.columns.get(name);
    if (declared === undefined) {
      return {
        code: "missing-target",
        message: `Parent column ${JSON.stringify(name)} is missing. Correct the referenced name or declare that column.`,
      };
    }
    if (declared === null) {
      return {
        code: "ambiguous-target",
        message: `Parent column ${JSON.stringify(name)} has multiple declarations. Give the parent columns distinct names.`,
      };
    }
    targets.push(declared);
  }

  // Fact 10: the columns, in order, of the primary key or of a unique constraint.
  const eligible = parent.keys.some(
    ({ constraint, key }) =>
      constraint &&
      key.columns.length === referenced.length &&
      key.columns.every((column, index) => referenced[index] === column),
  );
  if (!eligible) {
    return {
      code: "ineligible-target",
      message:
        "Reference, in order, all columns of the parent primary key or of a parent unique constraint. A unique index alone is not eligible.",
    };
  }
  for (const [index, column] of local.entries()) {
    const target = targets[index]!;
    if (!schemaValueEqual(column.dataType, target.dataType)) {
      return {
        code: "type-mismatch",
        message: `Child column ${JSON.stringify(column.name)} has type ${typeText(column.dataType)} and parent column ${JSON.stringify(target.name)} has type ${typeText(target.dataType)}. Declare both columns with the same type.`,
      };
    }
  }
  return undefined;
};

/** The keys of every table and its foreign keys, resolved against `{ name, schema }` targets. */
export const resolveTableKeys = (schema: DatabaseSchema): TableKeysResolution => {
  const diagnostics: SemanticDiagnostic[] = [];
  const tables = list(schema.tables).map((table) => deriveTableKeys(table, diagnostics));
  const parents = new Map<string, TableKeys | null>();
  for (const table of tables) {
    const key = tableKey(table.table.identity);
    parents.set(key, parents.has(key) ? null : table);
  }
  const views = new Set(list(schema.views).map(({ identity }) => tableKey(identity)));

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
        const { schema: targetSchema, table: name } = properties;
        // A DuckDB foreign key stays in its table's schema (P9).
        if (
          typeof name !== "string" ||
          (targetSchema !== undefined && targetSchema !== table.identity.schema)
        ) {
          diagnostics.push({
            code: "duckdb.foreign-key.invalid-declaration",
            message: `Supply a parent table name in the REFERENCES declaration, in the child's schema ${JSON.stringify(table.identity.schema)}.`,
            severity: "error",
            subjects: [child],
          });
          return;
        }
        const local = names(properties["columns"] as SchemaValue | undefined) ?? [];
        const columnNames = names(properties["referencedColumns"] as SchemaValue | undefined);
        const identity: TableIdentity = { ...table.identity, name };
        const parent = parents.get(tableKey(identity));
        const view = views.has(tableKey(identity));
        const unresolved = (code: string, message: string) => {
          diagnostics.push({
            code: `duckdb.foreign-key.${code}`,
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

        const localColumns = local.map((column) => columns.get(column));
        if (
          !local.length ||
          new Set(local).size !== local.length ||
          localColumns.some((column) => column === undefined || column === null)
        ) {
          unresolved("invalid-declaration", "Use child columns with exactly one declaration each.");
          return;
        }
        if (!columnNames) {
          unresolved("invalid-declaration", "Use a nonempty list of parent column names.");
          return;
        }
        const declared = localColumns as readonly DatabaseColumn[];
        const generated = declared.filter(isGenerated);
        if (generated.length) {
          // Fact 8: the server refuses the foreign key, which is dropped.
          for (const column of generated) {
            diagnostics.push(unsupportedColumn(table, column, undefined));
          }
          return;
        }
        if (parent === null || (parent && view)) {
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
          const problem = resolveTargetColumns(parent, declared, columnNames);
          if (problem) {
            unresolved(problem.code, problem.message);
          } else {
            foreignKeys.push({
              columns: local,
              ...named,
              target: { columns: columnNames, status: "resolved", table: parent.table.identity },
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
