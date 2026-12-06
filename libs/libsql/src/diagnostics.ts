// libSQL's model rules (ADR 0017 Decisions 2 and 4): refusals that SQLite's model does not make,
// as `SchemaDiffError` diagnostics whose message ends with the remedy. Each statement is checked
// against the structure at that point of the script (ADR 0036 Decision 3).
import type { DiffDiagnostic, TableIdentity } from "@uncutsql/core";
import { lowercaseAscii } from "@uncutsql/core/utils";
import type {
  CreateIndex,
  CreateTable,
  Expression,
  FunctionCall,
  SqliteDeclaration,
  SqliteModelStatement,
  SqliteStatementRule,
  TableDefinition,
} from "@uncutsql/sqlite";

import type { LibsqlTableOption } from "./grammar.ts";
import { isVectorType } from "./vector.ts";

/** A schema statement of the libSQL grammar. */
export type LibsqlStatement = SqliteModelStatement<LibsqlTableOption>;

type Table = CreateTable<TableDefinition, LibsqlTableOption>;

/** The function that marks a vector index (`vectorIndex.c`, `VECTOR_INDEX_MARKER_FUNCTION`). */
const marker = "libsql_vector_idx";

const isMarker = (expression: Expression): expression is FunctionCall =>
  expression._tag === "FunctionCall" && lowercaseAscii(expression.name) === marker;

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
  const allowed = parameters[lowercaseAscii(text.slice(0, separator))];
  const value = text.slice(separator + 1);
  return allowed === undefined
    ? false
    : allowed instanceof RegExp
      ? allowed.test(value)
      : allowed.includes(lowercaseAscii(value));
};

const parameterList = Object.entries(parameters)
  .map(([key, allowed]) =>
    allowed instanceof RegExp ? `'${key}=<number>'` : `'${key}=${allowed.join("|")}'`,
  )
  .join(", ");

/** The rules on `RANDOM ROWID` and on vector columns of one table. */
const tableDiagnostics = (
  table: Table,
  schema: string,
  side: DiffDiagnostic["side"],
): DiffDiagnostic[] => {
  const diagnostics: DiffDiagnostic[] = [];
  const options: readonly string[] = table.options ?? [];
  const identity: TableIdentity = { catalog: schema, name: table.name };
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

/** The rules of `vectorIndex.c:876-893` for one vector index on `table`. */
const vectorIndexDiagnostics = (
  index: CreateIndex,
  table: Table,
  schema: string,
  side: DiffDiagnostic["side"],
): DiffDiagnostic[] => {
  const identity: TableIdentity = { catalog: schema, name: index.table };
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
  if (first?._tag !== "ColumnReference" || first.parts.length !== 1) {
    diagnostics.push(
      refuse(
        "VectorIndexColumn",
        `The first argument of libsql_vector_idx in index ${index.name} must be a column of table ${index.table}; pass the column name alone, unqualified and without an expression`,
      ),
    );
  } else {
    const name = first.parts[0];
    const column = table.columns.find((item) => lowercaseAscii(item.name) === lowercaseAscii(name));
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

type Declaration = SqliteDeclaration<LibsqlTableOption>;

/** The names libSQL gives the shadow objects of a vector index, after the index's own. */
const shadowSuffixes = ["_shadow", "_shadow_idx"];
const metadataTable = "libsql_vector_meta_shadow";

const reserved = (
  { schema, statement }: Declaration,
  owner: string | undefined,
  side: DiffDiagnostic["side"],
): DiffDiagnostic => ({
  code: "ReservedVectorName",
  message:
    owner === undefined
      ? `The name ${statement.name} is reserved by libSQL for the metadata table of vector indexes; rename the object`
      : `The name ${statement.name} is reserved by libSQL for a shadow object of vector index ${owner}; rename the object or the index`,
  side,
  table: {
    catalog: schema,
    name: statement._tag === "CreateIndex" ? statement.table : statement.name,
  },
});

/** A name that a statement gives to a table, view or index, against the reserved ones. */
const takenNameDiagnostics = (
  declaration: Declaration,
  declarations: () => readonly Declaration[],
  side: DiffDiagnostic["side"],
): DiffDiagnostic[] => {
  const name = lowercaseAscii(declaration.statement.name);
  if (name === metadataTable) {
    return [reserved(declaration, undefined, side)];
  }
  const suffix = shadowSuffixes.find((item) => name.endsWith(item));
  if (suffix === undefined) {
    return [];
  }
  const owner = declarations().find(
    ({ schema, statement }) =>
      schema === declaration.schema &&
      statement._tag === "CreateIndex" &&
      isVectorIndex(statement) &&
      lowercaseAscii(statement.name) === name.slice(0, -suffix.length),
  );
  return owner === undefined ? [] : [reserved(declaration, owner.statement.name, side)];
};

/** A new vector index against the names its shadow objects need. */
const shadowDiagnostics = (
  index: Declaration,
  declarations: () => readonly Declaration[],
  side: DiffDiagnostic["side"],
): DiffDiagnostic[] => {
  const names = shadowSuffixes.map((suffix) => lowercaseAscii(index.statement.name) + suffix);
  return declarations()
    .filter(
      ({ schema, statement }) =>
        schema === index.schema && names.includes(lowercaseAscii(statement.name)),
    )
    .map((declaration) => reserved(declaration, index.statement.name, side));
};

/**
 * libSQL's model rules on a statement that SQLite's model applied: `RANDOM ROWID` with
 * `WITHOUT ROWID` or `AUTOINCREMENT`, vector types in `STRICT` tables, the vector index rules and
 * the reserved shadow names.
 */
export const libsqlDiagnostics: SqliteStatementRule<LibsqlTableOption> = (
  { declaration, declarations, statement },
  side,
) => {
  const { schema, statement: declared } = declaration;
  if (statement._tag === "AlterTableAddColumn") {
    // The table's other columns were checked by the statements that declared them.
    return tableDiagnostics(declared as Table, schema, side).filter(
      (diagnostic) => diagnostic.column === statement.column.name,
    );
  }
  const names = takenNameDiagnostics(declaration, declarations, side);
  if (statement._tag === "CreateTable") {
    return [...tableDiagnostics(statement, schema, side), ...names];
  }
  if (statement._tag !== "CreateIndex" || !isVectorIndex(statement)) {
    return names;
  }
  // SQLite's model applied the index, so its table is declared in the index's schema.
  const table = declarations().find(
    (item) =>
      item.schema === schema &&
      item.statement._tag === "CreateTable" &&
      lowercaseAscii(item.statement.name) === lowercaseAscii(statement.table),
  )!.statement as Table;
  return [
    ...vectorIndexDiagnostics(statement, table, schema, side),
    ...names,
    ...shadowDiagnostics(declaration, declarations, side),
  ];
};
