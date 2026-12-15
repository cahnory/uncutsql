import { tableKey } from "@uncutsql/core";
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

import { foldIdentifier } from "./schema-identity.ts";
import { isIntegerDeclaration } from "./semantic-column-type.ts";

interface KeyTerm {
  readonly collation: string;
  readonly column: DatabaseColumn;
}

interface KeyCandidate {
  readonly key: SemanticKey;
  readonly usesColumnCollations: boolean;
}

interface TableKeys {
  readonly columns: ReadonlyMap<string, KeyTerm | null>;
  readonly keys: readonly KeyCandidate[];
  readonly table: DatabaseTable;
}

interface ResolvedTableKeys {
  readonly foreignKeys: readonly SemanticForeignKey[];
  readonly identity: TableIdentity;
  readonly keys: readonly SemanticKey[];
}

const record = (value: SchemaValue | undefined) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Constraint["properties"])
    : undefined;

const names = (value: SchemaValue | undefined): readonly string[] | undefined =>
  Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")
    ? value
    : undefined;

const addByIdentity = <T>(map: Map<string, T | null>, key: string, value: T) => {
  map.set(key, map.has(key) ? null : value);
};

const columnCollation = (column: DatabaseColumn) => {
  const collation = column.constraints.findLast(({ kind }) => kind === "Collate")?.properties
    .collation;
  return typeof collation === "string" ? foldIdentifier(collation) : "binary";
};

const indexTerm = (value: SchemaValue) => {
  let expression = record(record(value)?.expression);
  let collation: SchemaValue | undefined;
  while (expression?.kind === "CollateExpression") {
    collation ??= expression.collation;
    expression = record(expression.operand);
  }
  if (expression?.kind === "ColumnReference") {
    const parts = names(expression.parts);
    return parts?.length === 1 ? { collation, name: parts[0] } : undefined;
  }
  // SQLite accepts single-quoted column names in this position. Bare TRUE/FALSE
  // also resolve to columns when those names are declared.
  if (
    expression?.kind === "StringLiteral" ||
    (expression?.kind === "KeywordLiteral" &&
      (expression.value === "TRUE" || expression.value === "FALSE"))
  ) {
    return { collation, name: expression.value };
  }
  return undefined;
};

/** The columns of a table and the primary and unique keys over them. */
export const deriveTableKeys = (table: DatabaseTable): TableKeys => {
  const columns = new Map<string, KeyTerm | null>();
  for (const column of table.columns) {
    addByIdentity(columns, column.key, { collation: columnCollation(column), column });
  }

  const keys: KeyCandidate[] = [];
  const term = (name: SchemaValue | undefined, collation: SchemaValue | undefined) => {
    const declared = typeof name === "string" ? columns.get(foldIdentifier(name)) : undefined;
    if (!declared) {
      return undefined;
    }
    return {
      collation: typeof collation === "string" ? foldIdentifier(collation) : declared.collation,
      column: declared.column,
    };
  };
  const add = (kind: SemanticKey["kind"], terms: readonly (KeyTerm | undefined)[]) => {
    if (!terms.length || !terms.every((item) => item !== undefined)) {
      return;
    }
    let keyTerms = terms;
    if (kind === "primary" && table.options["sqlite:WITHOUT ROWID"] === true) {
      // In a WITHOUT ROWID primary key SQLite removes redundant column/collation pairs.
      const seen = new Set<string>();
      keyTerms = terms.filter(({ collation, column }) => {
        const pair = JSON.stringify([column.key, collation]);
        const isNew = !seen.has(pair);
        seen.add(pair);
        return isNew;
      });
    }
    keys.push({
      key: { columns: keyTerms.map(({ column }) => column.key), kind },
      usesColumnCollations: keyTerms.every(
        ({ collation, column }) => collation === columns.get(column.key)?.collation,
      ),
    });
  };

  for (const column of table.columns) {
    const declared = columns.get(column.key);
    if (declared) {
      for (const { kind } of column.constraints) {
        if (kind === "PrimaryKey" || kind === "Unique") {
          add(kind === "PrimaryKey" ? "primary" : "unique", [declared]);
        }
      }
    }
  }
  for (const { kind, properties } of table.constraints) {
    if ((kind === "PrimaryKey" || kind === "Unique") && Array.isArray(properties.columns)) {
      const terms = properties.columns.map((value: SchemaValue) => {
        const item = record(value);
        return term(item?.column, item?.collation);
      });
      const [first] = terms;
      // A one-column table INTEGER PRIMARY KEY uses the rowid, even with DESC
      // or a key-level collation. WITHOUT ROWID rebuilds it with the column collation.
      if (
        kind === "PrimaryKey" &&
        terms.length === 1 &&
        first &&
        isIntegerDeclaration(first.column.dataType)
      ) {
        add("primary", [term(first.column.name, undefined)]);
      } else {
        add(kind === "PrimaryKey" ? "primary" : "unique", terms);
      }
    }
  }
  for (const index of table.indexes ?? []) {
    if (index.unique && index.where === null) {
      add(
        "unique",
        index.terms.map((value) => {
          const item = indexTerm(value);
          return term(item?.name, item?.collation);
        }),
      );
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
  referenced: readonly string[] | undefined,
  arity: number,
): { readonly columns: readonly string[] } | TargetProblem => {
  const requireArity = (columns: readonly string[]) =>
    columns.length === arity
      ? { columns }
      : {
          code: "arity-mismatch" as const,
          message: `The target has ${columns.length} key columns for ${arity} child columns. Use the same number of columns on both sides.`,
        };

  if (!referenced) {
    const primary = parent.keys.filter(({ key }) => key.kind === "primary");
    if (primary.length > 1) {
      return { code: "ambiguous-target", message: "Declare exactly one parent primary key." };
    }
    const key = primary[0]?.key;
    return key
      ? requireArity(key.columns)
      : {
          code: "ineligible-target",
          message: "Declare a parent primary key or explicitly reference eligible unique columns.",
        };
  }

  const columns = referenced.map(foldIdentifier);
  const arityCheck = requireArity(columns);
  if ("code" in arityCheck) {
    return arityCheck;
  }
  for (const [index, column] of columns.entries()) {
    const declared = parent.columns.get(column);
    if (declared === undefined) {
      return {
        code: "missing-target",
        message: `Parent column ${JSON.stringify(referenced[index])} is missing. Correct the referenced name or declare that column.`,
      };
    }
    if (declared === null) {
      return {
        code: "ambiguous-target",
        message: `Parent column ${JSON.stringify(referenced[index])} has multiple declarations. Give the parent columns distinct names.`,
      };
    }
  }

  const requested = new Set(columns);
  const matching = parent.keys.filter(
    ({ key, usesColumnCollations }) =>
      usesColumnCollations &&
      key.columns.length === arity &&
      key.columns.every((column) => requested.has(column)),
  );
  // SQLite can look up repeated terms using the first matching reference
  // position. That lookup cannot be represented as a one-to-one FK edge.
  if (matching.some(({ key }) => new Set(key.columns).size !== arity)) {
    return {
      code: "ambiguous-target",
      message: "Use a parent key and reference list with distinct columns for each position.",
    };
  }
  return matching.length
    ? { columns }
    : {
        code: "ineligible-target",
        message:
          "Reference all columns of a parent primary or unique key that uses the declared column collations. A standalone index must be unique, non-partial and use only named columns.",
      };
};

/** Derive keys and direct, same-catalog FK edges from the SQLite structural schema. */
export const resolveTableKeys = (
  schema: DatabaseSchema,
): {
  readonly diagnostics: readonly SemanticDiagnostic[];
  readonly tables: readonly ResolvedTableKeys[];
} => {
  const tables = schema.tables.map(deriveTableKeys);
  const parents = new Map<string, TableKeys | null>();
  const views = new Set(schema.views?.map(({ identity }) => tableKey(identity)));
  for (const table of tables) {
    addByIdentity(parents, tableKey(table.table.identity), table);
  }

  const diagnostics: SemanticDiagnostic[] = [];
  return {
    diagnostics,
    tables: tables.map(({ columns, keys, table }) => {
      const foreignKeys: SemanticForeignKey[] = [];
      const add = (constraint: Constraint, localNames: readonly string[] | undefined) => {
        const references = record(constraint.properties.references);
        // The constraint's name, as declared: a fact the SQL states.
        const constraintName = constraint.properties["name"];
        const named =
          typeof constraintName === "string" && constraintName !== ""
            ? { name: constraintName }
            : {};
        const name = references?.table;
        const child = { identity: table.identity, kind: "relation" } as const;
        if (!references || typeof name !== "string") {
          diagnostics.push({
            code: "sqlite.foreign-key.invalid-declaration",
            message: "Supply a parent table name in the REFERENCES declaration.",
            severity: "error",
            subjects: [child],
          });
          return;
        }
        const columnNames = names(references.columns);
        const identity = { catalog: table.identity.catalog ?? "main", name: foldIdentifier(name) };
        const local = localNames?.map(foldIdentifier) ?? [];
        const parent = parents.get(tableKey(identity));
        const view = views.has(tableKey(identity));
        const reportedTarget = `${JSON.stringify(identity.catalog)}.${JSON.stringify(name)}`;
        const unresolved = (code: string, message: string) => {
          diagnostics.push({
            code: `sqlite.foreign-key.${code}`,
            message: `Foreign key on ${JSON.stringify(localNames ?? [])} referencing ${reportedTarget}${columnNames ? ` ${JSON.stringify(columnNames)}` : ""}. ${message}`,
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

        if (!local.length || local.some((column) => !columns.get(column))) {
          unresolved("invalid-declaration", "Use child columns with exactly one declaration each.");
        } else if (references.columns !== undefined && !columnNames) {
          unresolved(
            "invalid-declaration",
            "Use a nonempty list of parent column names or omit it.",
          );
        } else if (parent === null || (parent && view)) {
          unresolved("ambiguous-target", "Give relations in the parent catalog distinct names.");
        } else if (!parent) {
          if (view) {
            unresolved("ineligible-target", "Reference a table with an eligible key.");
          } else {
            unresolved(
              "missing-target",
              "Declare the parent table in the child table's catalog or correct its name.",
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
      for (const column of table.columns) {
        for (const constraint of column.constraints) {
          if (constraint.kind === "References") {
            add(constraint, [column.name]);
          }
        }
      }
      for (const constraint of table.constraints) {
        if (constraint.kind === "ForeignKey") {
          add(constraint, names(constraint.properties.columns));
        }
      }
      return { foreignKeys, identity: table.identity, keys: keys.map(({ key }) => key) };
    }),
  };
};
