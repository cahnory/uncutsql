// libSQL's model rules (ADR 0017 Decisions 2 and 4): refusals that SQLite's model does not make,
// as `SchemaDiffError` diagnostics whose message ends with the remedy.
import type { DiffDiagnostic, TableIdentity } from "@uncutsql/core";
import type {
  CreateIndex,
  CreateTable,
  Expression,
  FunctionCall,
  SqliteModelStatement,
  TableDefinition,
} from "@uncutsql/sqlite";

import type { LibsqlTableOption } from "./grammar.ts";
import { isVectorType } from "./vector.ts";

/** A schema statement of the libSQL grammar. */
export type LibsqlStatement = SqliteModelStatement<LibsqlTableOption>;

type Table = CreateTable<TableDefinition, LibsqlTableOption>;

/** SQLite folds ASCII letters only. */
const fold = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

const schemaOf = (statement: { readonly schema?: string; readonly temporary?: boolean }) =>
  fold(statement.schema ?? (statement.temporary ? "temp" : "main"));

/** The function that marks a vector index (`vectorIndex.c`, `VECTOR_INDEX_MARKER_FUNCTION`). */
const marker = "libsql_vector_idx";

const isMarker = (expression: Expression): expression is FunctionCall =>
  expression._tag === "FunctionCall" && fold(expression.name) === marker;

/** The marker call of a key part, directly or under COLLATE. */
const markerOf = (expression: Expression): FunctionCall | undefined =>
  isMarker(expression)
    ? expression
    : expression._tag === "CollateExpression" && isMarker(expression.operand)
      ? expression.operand
      : undefined;

/** Whether an index is a vector index: one of its key parts calls `libsql_vector_idx`. */
export const isVectorIndex = (index: CreateIndex): boolean =>
  index.terms.some((term) => markerOf(term.expression) !== undefined);

const numeric = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$|^0x[0-9a-f]+$/i;

/**
 * The parameters of a vector index (`vectorIndex.c:407-418`): words compared in any case, numbers
 * in any SQL numeric form. Numeric ranges are left to the engine.
 */
const parameters: Readonly<Record<string, readonly string[] | RegExp>> = {
  alpha: numeric,
  compress_neighbors: ["float1bit", "float8", "float16", "floatb16", "float32"],
  insert_l: numeric,
  max_neighbors: numeric,
  metric: ["cosine", "l2"],
  search_l: numeric,
  type: ["diskann"],
};

const validParameter = (text: string): boolean => {
  const separator = text.indexOf("=");
  if (separator < 0) {
    return false;
  }
  const allowed = parameters[fold(text.slice(0, separator))];
  const value = text.slice(separator + 1);
  return allowed === undefined
    ? false
    : allowed instanceof RegExp
      ? allowed.test(value)
      : allowed.includes(fold(value));
};

const parameterList = Object.entries(parameters)
  .map(([key, allowed]) =>
    allowed instanceof RegExp ? `'${key}=<number>'` : `'${key}=${allowed.join("|")}'`,
  )
  .join(", ");

const tableIdentity = (table: Table): TableIdentity => ({
  catalog: schemaOf(table),
  name: table.name,
});

/** The rules on `RANDOM ROWID` and on vector columns of one table. */
const tableDiagnostics = (table: Table, side: DiffDiagnostic["side"]): DiffDiagnostic[] => {
  const diagnostics: DiffDiagnostic[] = [];
  const options: readonly string[] = table.options ?? [];
  const identity = tableIdentity(table);
  if (options.includes("RANDOM ROWID")) {
    if (options.includes("WITHOUT ROWID")) {
      diagnostics.push({
        code: "RandomRowidWithoutRowid",
        message: `Table ${table.name} combines RANDOM ROWID with WITHOUT ROWID, but a WITHOUT ROWID table has no rowid to randomize; remove one of the two options`,
        side,
        table: identity,
      });
    }
    for (const column of table.columns) {
      if (
        column.constraints.some(
          (constraint) => constraint._tag === "PrimaryKey" && constraint.autoIncrement,
        )
      ) {
        diagnostics.push({
          code: "RandomRowidAutoincrement",
          column: column.name,
          message: `Table ${table.name} combines RANDOM ROWID with AUTOINCREMENT on column ${column.name}, which libSQL refuses; remove AUTOINCREMENT or RANDOM ROWID`,
          side,
          table: identity,
        });
      }
    }
  }
  if (options.includes("STRICT")) {
    for (const column of table.columns) {
      if (isVectorType(column.typeName)) {
        diagnostics.push({
          code: "VectorTypeInStrictTable",
          column: column.name,
          message: `Column ${column.name} of STRICT table ${table.name} has the vector type ${column.typeName}, which libSQL refuses in STRICT tables; remove STRICT, or declare the column BLOB`,
          side,
          table: identity,
        });
      }
    }
  }
  return diagnostics;
};

/** The table an index names: in its schema, else the temp one, then the main one. */
const indexedTable = (index: CreateIndex, tables: readonly Table[]): Table | undefined => {
  const candidates = tables.filter(
    (table) =>
      fold(table.name) === fold(index.table) &&
      (index.schema === undefined || schemaOf(table) === fold(index.schema)),
  );
  return index.schema === undefined
    ? (candidates.find((table) => schemaOf(table) === "temp") ??
        candidates.find((table) => schemaOf(table) === "main"))
    : candidates[0];
};

/** The rules of `vectorIndex.c:876-893` for one vector index. */
const vectorIndexDiagnostics = (
  index: CreateIndex,
  tables: readonly Table[],
  side: DiffDiagnostic["side"],
): DiffDiagnostic[] => {
  const identity: TableIdentity = { catalog: fold(index.schema ?? "main"), name: index.table };
  const refuse = (code: string, message: string): DiffDiagnostic => ({
    code,
    message,
    side,
    table: identity,
  });
  if (index.terms.length !== 1) {
    return [
      refuse(
        "VectorIndexKeyParts",
        `Vector index ${index.name} has ${index.terms.length} key parts, but libSQL requires exactly one, libsql_vector_idx(column, ...); index the other columns in another index`,
      ),
    ];
  }
  const { expression } = index.terms[0]!;
  const call = markerOf(expression)!;
  const diagnostics: DiffDiagnostic[] = [];
  if (expression._tag === "CollateExpression") {
    diagnostics.push(
      refuse(
        "VectorIndexCollation",
        `Vector index ${index.name} applies COLLATE to libsql_vector_idx, which libSQL refuses; remove the COLLATE clause`,
      ),
    );
  }
  const [first, ...rest] = call.arguments;
  const table = indexedTable(index, tables);
  if (first?._tag !== "ColumnReference" || first.parts.length !== 1) {
    diagnostics.push(
      refuse(
        "VectorIndexColumn",
        `The first argument of libsql_vector_idx in index ${index.name} must be a column of table ${index.table}; pass the column name alone, unqualified and without an expression`,
      ),
    );
  } else if (table !== undefined) {
    const name = first.parts[0];
    const column = table.columns.find((item) => fold(item.name) === fold(name));
    if (column === undefined) {
      diagnostics.push(
        refuse(
          "VectorIndexColumn",
          `Vector index ${index.name} names column ${name}, which table ${table.name} does not declare; pass a vector column of the table`,
        ),
      );
    } else if (!isVectorType(column.typeName)) {
      diagnostics.push(
        refuse(
          "VectorIndexColumnType",
          `Vector index ${index.name} names column ${column.name}, whose type ${column.typeName ?? "(none)"} is not a vector type; declare the column with a vector type such as F32_BLOB(3)`,
        ),
      );
    }
  }
  for (const parameter of rest) {
    if (parameter._tag !== "StringLiteral" || !validParameter(parameter.value)) {
      const shown = parameter._tag === "StringLiteral" ? `'${parameter.value}'` : "an expression";
      diagnostics.push(
        refuse(
          "VectorIndexParameter",
          `Vector index ${index.name} passes ${shown} to libsql_vector_idx, which is not a vector index parameter; pass string literals of the form 'key=value' among ${parameterList}`,
        ),
      );
    }
  }
  return diagnostics;
};

/** The table, view or index names that libSQL keeps for the shadow objects of vector indexes. */
const reservedDiagnostics = (
  statements: readonly LibsqlStatement[],
  side: DiffDiagnostic["side"],
): DiffDiagnostic[] => {
  const owners = new Map<string, string>();
  for (const statement of statements) {
    if (statement._tag === "CreateIndex" && isVectorIndex(statement)) {
      const schema = schemaOf(statement);
      for (const suffix of ["_shadow", "_shadow_idx"]) {
        owners.set(`${schema}.${fold(statement.name)}${suffix}`, statement.name);
      }
    }
  }
  const diagnostics: DiffDiagnostic[] = [];
  for (const statement of statements) {
    // Triggers, DROP and session statements take no table, view or index name.
    if (
      statement._tag === "CreateTrigger" ||
      statement._tag.startsWith("Drop") ||
      !("name" in statement)
    ) {
      continue;
    }
    const name = fold(statement.name);
    const owner = owners.get(`${schemaOf(statement)}.${name}`);
    if (owner === undefined && name !== "libsql_vector_meta_shadow") {
      continue;
    }
    const table: TableIdentity =
      statement._tag === "CreateIndex"
        ? { catalog: schemaOf(statement), name: statement.table }
        : { catalog: schemaOf(statement), name: statement.name };
    diagnostics.push({
      code: "ReservedVectorName",
      message:
        owner === undefined
          ? `The name ${statement.name} is reserved by libSQL for the metadata table of vector indexes; rename the object`
          : `The name ${statement.name} is reserved by libSQL for a shadow object of vector index ${owner}; rename the object or the index`,
      side,
      table,
    });
  }
  return diagnostics;
};

/**
 * libSQL's model rules over statements that SQLite's model accepted: `RANDOM ROWID` with
 * `WITHOUT ROWID` or `AUTOINCREMENT`, vector types in `STRICT` tables, the vector index rules and
 * the reserved shadow names.
 */
export const libsqlDiagnostics = (
  statements: readonly LibsqlStatement[],
  side: DiffDiagnostic["side"],
): DiffDiagnostic[] => {
  const tables = statements.filter((statement) => statement._tag === "CreateTable");
  return [
    ...tables.flatMap((table) => tableDiagnostics(table, side)),
    ...statements.flatMap((statement, index) =>
      statement._tag === "CreateIndex" && isVectorIndex(statement)
        ? // The indexed table is the latest declared before the index: one may be dropped.
          vectorIndexDiagnostics(
            statement,
            statements
              .slice(0, index)
              .filter((item) => item._tag === "CreateTable")
              .reverse(),
            side,
          )
        : [],
    ),
    ...reservedDiagnostics(statements, side),
  ];
};
