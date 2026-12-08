// The data flow lowering (ADR 0048 Decisions 2 and 3): what each statement of a replayed script
// does to values and rows, from the structure at the statement. The forms `generate` writes are
// recognized by their parsed shape; anything else is an ordinary, `Opaque` flow.
import { Effect, Option } from "effect";

import { document } from "@uncutsql/codec";
import type { Codec, EncodeError } from "@uncutsql/codec";
import { firedSideWrites, schemaValueEqual } from "@uncutsql/core";
import type {
  ColumnRef,
  Condition,
  CostItem,
  DatabaseTable,
  DatabaseTrigger,
  DataFlow,
  FiringWrite,
  RowShape,
  StatementFlow,
  StructureFlow,
  StructureStep,
  TableIdentity,
  TypeChange,
  ValueExpression,
} from "@uncutsql/core";
import { isRecord, taggedNodes, uniqueSorted } from "@uncutsql/core/utils";

import type { ColumnDefinition } from "./codecs/column-definition.ts";
import type { CreateIndex } from "./codecs/create-index.ts";
import type { CreateTrigger } from "./codecs/create-trigger.ts";
import type { DataStatement, Insert, Update } from "./codecs/data-statements.ts";
import type { Expression } from "./codecs/expression/types.ts";
import type { FromClause, Query, TableSource } from "./codecs/query/types.ts";
import type { CreateTable } from "./create-table.ts";
import { resolveDataStatement } from "./data-resolution.ts";
import type { Catalog } from "./data-resolution.ts";
import { indexModel } from "./indexes.ts";
import { trivia } from "./operators/trivia.ts";
import { generatedReads } from "./phases.ts";
import type { ProfileCodecs } from "./profile-codecs.ts";
import {
  dropGuardSelect,
  foreignKeyCheckSelect,
  generated,
  hasRowid,
  hiddenRowid,
  integerPrimaryKey,
  lossPredicate,
  sequenceStatements,
  sqlString,
  typeChangeSelect,
  viewCheckSelect,
} from "./rebuild.ts";
import { foldIdentifier, tableIdentity } from "./schema-identity.ts";
import { semanticValue } from "./schema-value.ts";
import type { Statement } from "./schema.ts";
import { columnAffinity } from "./semantic-column-type.ts";
import { deriveTableKeys } from "./semantic-keys.ts";
import { conversionCast, conversionDomain, convertible, typeChange } from "./type-change.ts";

/** A table of the structure, with the statement that declares it. */
interface DeclaredTable {
  readonly indexes: readonly CreateIndex[];
  /** Without the indexes. */
  readonly model: DatabaseTable;
  readonly statement: CreateTable;
}

/** The replay's structure before a statement applies. Names are folded. */
export interface StatementStructure {
  readonly catalog: Catalog;
  readonly table: (schema: string, name: string) => DeclaredTable | undefined;
  readonly tables: () => Iterable<DeclaredTable>;
  readonly triggers: () => Iterable<{
    readonly model: DatabaseTrigger;
    readonly statement: CreateTrigger;
  }>;
}

interface Location {
  readonly document?: number;
  readonly statement: number;
}

type Flow = Omit<DataFlow, "document" | "statement">;
type NamedSource = Extract<TableSource, { readonly table: unknown }>;
type Reads = (expression: unknown) => readonly ColumnRef[];

const opaque = (reads: readonly ColumnRef[] = []): ValueExpression => ({ _tag: "Opaque", reads });

// Reads are deduplicated and ordered by name: core compares them in order.
const tableName = ({ catalog, name }: TableIdentity) => JSON.stringify([catalog, name]);
const columnRefs = (reads: readonly ColumnRef[]) =>
  uniqueSorted(reads, ({ column, table }) => JSON.stringify([table.catalog, table.name, column]));
const tables = (items: readonly TableIdentity[]) => uniqueSorted(items, tableName);

/**
 * `value` without the names the parser gives unaliased result columns: their source text, which
 * layout changes. Written aliases are identifiers, and stay.
 */
const unnamed = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(unnamed);
  }
  if (!isRecord(value)) {
    return value;
  }
  const implicit =
    value["_tag"] === "ExpressionColumn" &&
    !/^[A-Za-z_]\w*$/.test((value["alias"] as string | undefined) ?? "");
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !implicit || (key !== "alias" && key !== "implicitBooleanSource"))
      .map(([key, item]) => [key, unnamed(item)]),
  );
};

const same = (left: unknown, right: unknown) =>
  schemaValueEqual(semanticValue(unnamed(left)), semanticValue(unnamed(right)));

const firstColumn = (value: unknown): string | undefined =>
  (taggedNodes(value, "ColumnReference")[0]?.["parts"] as readonly string[] | undefined)?.at(-1);

/** A string literal, NUL characters included as the generator writes them. */
const text = (value: Expression): string | undefined => {
  if (value._tag === "StringLiteral") {
    return value.value;
  }
  if (value._tag === "FunctionCall") {
    const [code, ...rest] = value.arguments;
    return foldIdentifier(value.name) === "char" &&
      rest.length === 0 &&
      code?._tag === "NumericLiteral" &&
      code.value === "0"
      ? "\0"
      : undefined;
  }
  if (value._tag !== "BinaryExpression" || value.operator !== "||") {
    return undefined;
  }
  const left = text(value.left);
  const right = text(value.right);
  return left === undefined || right === undefined ? undefined : left + right;
};

/** A number only when it keeps the spelling, so that `1` and `1.0` stay different. */
const number = (spelling: string, node: Expression): ValueExpression => ({
  _tag: "Literal",
  value: String(Number(spelling)) === spelling ? Number(spelling) : semanticValue(node),
});

/** A constant; `undefined` for any other expression, `CURRENT_TIMESTAMP` and its kin included. */
const literal = (value: Expression): ValueExpression | undefined => {
  switch (value._tag) {
    case "NullLiteral": {
      return { _tag: "Null" };
    }
    case "NumericLiteral": {
      return number(value.value, value);
    }
    case "BlobLiteral": {
      return { _tag: "Literal", value: semanticValue(value) };
    }
    case "KeywordLiteral": {
      return value.value === "TRUE" || value.value === "FALSE"
        ? { _tag: "Literal", value: semanticValue(value) }
        : undefined;
    }
    case "UnaryExpression": {
      return value.operator === "-" && value.operand._tag === "NumericLiteral"
        ? number(`-${value.operand.value}`, value)
        : undefined;
    }
    default: {
      const string = text(value);
      return string === undefined ? undefined : { _tag: "Literal", value: string };
    }
  }
};

/** What a new row holds in a column that no statement assigns. */
const defaultContent = (column: ColumnDefinition): ValueExpression => {
  const found = column.constraints.find((item) => item._tag === "Default");
  return found === undefined ? { _tag: "Null" } : (literal(found.value) ?? opaque());
};

/** The content of a rowid table's INTEGER PRIMARY KEY: the identity SQLite gives the row. */
const identity: ValueExpression = {
  _tag: "Call",
  args: [],
  function: "identity",
  mayError: false,
  volatile: true,
};

const isIntegerPrimaryKey = (table: CreateTable, column: string) => {
  const key = integerPrimaryKey(table);
  return key !== undefined && foldIdentifier(key) === column;
};

/** Whether a rebuild copy of `source` into `target` is the rowid pair `rebuildCopy` prepends. */
const carriesRowid = (before: CreateTable, after: CreateTable, source: string, target: string) =>
  hasRowid(before) &&
  hasRowid(after) &&
  hiddenRowid(before, source) &&
  (hiddenRowid(after, target) || isIntegerPrimaryKey(after, target));

/** What existing or defaulted rows hold in a column; a generated one may use any other. */
const content = (
  column: ColumnDefinition,
  columns: readonly ColumnDefinition[],
  table: TableIdentity,
): ValueExpression =>
  generated(column)
    ? opaque(
        columnRefs(
          columns
            .filter((item) => item !== column)
            .map((item) => ({ column: foldIdentifier(item.name), table })),
        ),
      )
    : defaultContent(column);

/** The `generated` mark of a column of a table with `columns`, empty for an ordinary one. */
const generation = (column: ColumnDefinition, columns: readonly ColumnDefinition[]) => {
  if (!generated(column)) {
    return {};
  }
  // CHECK and the other constraints are not part of the expression.
  const read = new Set(
    generatedReads(
      column,
      column.constraints.filter((item) => item._tag === "Generated"),
    ),
  );
  // Only the table's columns: a rowid or a double-quoted string is not one.
  const names = columns.map((item) => foldIdentifier(item.name));
  return { generated: { reads: names.filter((name) => read.has(name)).toSorted() } };
};

const structureSteps = (statement: Statement, at: StatementStructure): readonly StructureStep[] => {
  const declared = (name: string, schema: string | undefined) => {
    const found = at.catalog.relation(
      foldIdentifier(name),
      schema === undefined ? undefined : foldIdentifier(schema),
    );
    return found?.kind === "table" && found.schema !== undefined
      ? at.table(found.schema, foldIdentifier(name))
      : undefined;
  };
  switch (statement._tag) {
    case "CreateTable": {
      const { name, schema } = tableIdentity(statement);
      // IF NOT EXISTS over an existing table has no effect.
      if (at.table(schema, name)) {
        return [];
      }
      const table = { catalog: schema, name };
      return [
        {
          _tag: "TableCreated",
          columns: statement.columns.map((column) => ({
            column: foldIdentifier(column.name),
            content:
              hasRowid(statement) && isIntegerPrimaryKey(statement, foldIdentifier(column.name))
                ? identity
                : content(column, statement.columns, table),
            ...generation(column, statement.columns),
          })),
          table,
        },
      ];
    }
    case "CreateTableAs": {
      return [{ _tag: "Opaque", tables: "every table" }];
    }
    case "DropTable": {
      const table = declared(statement.name, statement.schema);
      return table ? [{ _tag: "TableDropped", table: table.model.identity }] : [];
    }
    case "AlterTableRename": {
      const table = declared(statement.name, statement.schema);
      if (!table) {
        return [];
      }
      const from = table.model.identity;
      return [
        { _tag: "TableRenamed", from, to: { ...from, name: foldIdentifier(statement.newName) } },
      ];
    }
    case "AlterTableRenameColumn": {
      const table = declared(statement.name, statement.schema);
      return table
        ? [
            {
              _tag: "ColumnRenamed",
              from: foldIdentifier(statement.column),
              table: table.model.identity,
              to: foldIdentifier(statement.newColumn),
            },
          ]
        : [];
    }
    case "AlterTableAddColumn": {
      const table = declared(statement.name, statement.schema);
      return table
        ? [
            {
              _tag: "ColumnAdded",
              column: foldIdentifier(statement.column.name),
              content: content(statement.column, table.statement.columns, table.model.identity),
              ...generation(statement.column, table.statement.columns),
              table: table.model.identity,
            },
          ]
        : [];
    }
    default: {
      return [];
    }
  }
};

/** The source when a FROM clause is one table named alone. */
const singleTable = (from: FromClause | undefined): NamedSource | undefined => {
  if (from === undefined || "_tag" in from || from.length !== 1) {
    return undefined;
  }
  const [source] = from;
  return !source ||
    "_tag" in source ||
    source.alias !== undefined ||
    source.arguments !== undefined ||
    source.indexHint !== undefined
    ? undefined
    : source;
};

/** The named relations of a FROM clause; `joined` and `derived` describe its other forms. */
const fromSources = (from: FromClause | undefined, catalog: Catalog) => {
  const sources: TableIdentity[] = [];
  let derived = false;
  let joined = false;
  const source = (item: TableSource) => {
    if ("_tag" in item) {
      if (item._tag === "GroupedSource") {
        clause(item.from);
      } else {
        derived = true;
      }
      return;
    }
    const name = foldIdentifier(item.table.name);
    const found = catalog.relation(
      name,
      item.table.schema === undefined ? undefined : foldIdentifier(item.table.schema),
    );
    // A view, a table-valued function or a common table expression has rows of its own.
    derived ||= item.arguments !== undefined || found?.kind !== "table";
    if (found) {
      sources.push({ catalog: found.schema ?? "main", name });
    }
  };
  const clause = (value: FromClause) => {
    if ("_tag" in value) {
      joined = true;
      source(value.head);
      for (const join of value.joins) {
        source(join.right);
      }
      return;
    }
    joined ||= value.length > 1;
    for (const item of value) {
      source(item);
    }
  };
  if (from !== undefined) {
    clause(from);
  }
  return { derived, joined, sources };
};

const aggregates = new Set([
  "avg",
  "count",
  "group_concat",
  "json_group_array",
  "json_group_object",
  "jsonb_group_array",
  "jsonb_group_object",
  "string_agg",
  "sum",
  "total",
]);

/** `min` and `max` aggregate with one argument only. */
const aggregated = (value: unknown) =>
  taggedNodes(value, "FunctionCall").some((call) => {
    const name = foldIdentifier(call["name"] as string);
    return (
      call["over"] === undefined &&
      (aggregates.has(name) ||
        ((name === "min" || name === "max") && (call["arguments"] as unknown[]).length === 1))
    );
  });

type Side = TypeChange["before"];

const sideOf = (table: DeclaredTable, column: string): TypeChange["before"] | undefined => {
  const found = table.model.columns.find((item) => item.key === foldIdentifier(column));
  return found && { column: found, schema: { tables: [table.model] }, table: table.model };
};

/** A table whose rows an expression reads, under the alias the statement gives it. */
interface ScopedTable {
  readonly alias?: string | undefined;
  readonly table: DeclaredTable;
}

/** The one scoped table that a column reference names, a hidden rowid included. */
const bind = (value: Expression, scope: readonly ScopedTable[]) => {
  if (value._tag !== "ColumnReference") {
    return undefined;
  }
  const parts = value.parts.map(foldIdentifier);
  const name = parts.at(-1)!;
  const qualifier = parts.at(-2);
  const schema = parts.length === 3 ? parts[0] : undefined;
  const found = scope.filter(
    ({ alias, table }) =>
      (qualifier === undefined || qualifier === (alias ?? table.model.identity.name)) &&
      (schema === undefined || (alias === undefined && schema === table.model.identity.catalog)) &&
      (sideOf(table, name) !== undefined ||
        (hasRowid(table.statement) && hiddenRowid(table.statement, name))),
  );
  return found.length === 1 ? { name, scoped: found[0]! } : undefined;
};

/** A bare declared column of the scope, with its value; a hidden rowid is not one. */
const boundColumn = (value: Expression, scope: readonly ScopedTable[]) => {
  const found = bind(value, scope);
  const side = found && sideOf(found.scoped.table, found.name);
  return side === undefined
    ? undefined
    : {
        side,
        value: {
          _tag: "Column",
          column: found!.name,
          table: found!.scoped.table.model.identity,
        } satisfies ValueExpression,
      };
};

const affinityOf = (side: Side) => conversionDomain({ after: side, before: side }).target;

const sameType = (source: Side, target: Side) => {
  const types = typeChange.displayTypes({ after: target, before: source });
  return types.source === types.target;
};

const numericClass = (spelling: string, negative: boolean) => {
  const digits = spelling.replaceAll("_", "");
  return /^0x/i.test(digits) ||
    (/^[0-9]+$/.test(digits) && BigInt(digits) < 2n ** 63n + (negative ? 1n : 0n))
    ? "integer"
    : "real";
};

/** The storage class of a literal written as one. */
const storageClass = (value: Expression) => {
  switch (value._tag) {
    case "StringLiteral": {
      return "text";
    }
    case "BlobLiteral": {
      return "blob";
    }
    case "KeywordLiteral": {
      return value.value === "TRUE" || value.value === "FALSE" ? "integer" : undefined;
    }
    case "NumericLiteral": {
      return numericClass(value.value, false);
    }
    case "UnaryExpression": {
      return value.operator === "-" && value.operand._tag === "NumericLiteral"
        ? numericClass(value.operand.value, true)
        : undefined;
    }
    default: {
      return undefined;
    }
  }
};

/** Whether the column stores the literal without converting it. */
const keeps = (side: Side, value: Expression) => {
  const found = storageClass(value);
  // A column named `true` or `false` takes the keyword.
  if (
    found === undefined ||
    (value._tag === "KeywordLiteral" &&
      side.table.columns.some((column) => column.key === foldIdentifier(value.value)))
  ) {
    return false;
  }
  const affinity = affinityOf(side);
  switch (affinity) {
    case "any": {
      return true;
    }
    case "blob": {
      return side.table.options["sqlite:STRICT"] !== true || found === "blob";
    }
    case "numeric": {
      // NUMERIC stores an integral REAL as an INTEGER.
      return (
        found === "integer" ||
        (value._tag === "NumericLiteral" &&
          !Number.isInteger(Number(value.value.replaceAll("_", ""))))
      );
    }
    default: {
      return found === affinity;
    }
  }
};

/** The value of an operand or assignment of the column `side`; `undefined` when not modeled. */
const typedValue = (
  value: Expression,
  side: Side,
  scope: readonly ScopedTable[],
): ValueExpression | undefined => {
  if (value._tag === "NullLiteral") {
    return { _tag: "Null" };
  }
  const column = boundColumn(value, scope);
  if (column) {
    return sameType(column.side, side) ? column.value : undefined;
  }
  return keeps(side, value) ? literal(value) : undefined;
};

const collationOf = (side: Side) =>
  deriveTableKeys(side.table).columns.get(side.column.key)?.collation ?? "binary";

const comparisons = new Set(["=", "!=", "<", "<=", ">", ">="] as const);
type Comparison = Extract<Condition, { readonly _tag: "Compare" }>["op"];

/** The operands of nested `operator` expressions. */
const operands = (value: Expression, operator: "AND" | "OR"): readonly Expression[] =>
  value._tag === "BinaryExpression" && value.operator === operator
    ? [...operands(value.left, operator), ...operands(value.right, operator)]
    : [value];

/** A `WHERE` over the rows of `scope` (ADR 0048 Decision 7). */
const loweredCondition = (
  value: Expression,
  scope: readonly ScopedTable[],
  reads: Reads,
): Condition => {
  const lowered = (item: Expression) => loweredCondition(item, scope, reads);
  const unmodeled: Condition = { _tag: "OpaqueCondition", reads: reads(value) };
  const isNull = (operand: Expression, negated: boolean): Condition => {
    const column = boundColumn(operand, scope);
    return column ? { _tag: "IsNull", negated, value: column.value } : unmodeled;
  };
  const compare = (op: Comparison, left: Expression, right: Expression): Condition => {
    const columns = [boundColumn(left, scope), boundColumn(right, scope)] as const;
    const side = (columns[0] ?? columns[1])?.side;
    // Collations are not modeled.
    if (!side || columns.some((item) => item && collationOf(item.side) !== "binary")) {
      return unmodeled;
    }
    const first = columns[0]?.value ?? typedValue(left, side, scope);
    const second = typedValue(right, side, scope);
    return first && second ? { _tag: "Compare", left: first, op, right: second } : unmodeled;
  };
  switch (value._tag) {
    case "NullTestExpression": {
      return isNull(value.operand, value.operator === "NOTNULL");
    }
    case "UnaryExpression": {
      return value.operator === "NOT"
        ? { _tag: "Not", condition: lowered(value.operand) }
        : unmodeled;
    }
    case "BinaryExpression": {
      const { left, operator, right } = value;
      if (operator === "AND" || operator === "OR") {
        return {
          _tag: operator === "AND" ? "And" : "Or",
          conditions: operands(value, operator).map(lowered),
        };
      }
      if (operator === "IS" || operator === "IS NOT") {
        return right._tag === "NullLiteral" ? isNull(left, operator === "IS NOT") : unmodeled;
      }
      return comparisons.has(operator as Comparison)
        ? compare(operator as Comparison, left, right)
        : unmodeled;
    }
    default: {
      return unmodeled;
    }
  }
};

/** Every node of a syntax tree. */
const nodes = (value: unknown): readonly unknown[] => {
  if (Array.isArray(value)) {
    return value.flatMap(nodes);
  }
  return isRecord(value) ? [value, ...Object.values(value).flatMap(nodes)] : [];
};

/** The table of a FROM clause that names exactly one declared table. */
const fromTable = (
  from: FromClause | undefined,
  at: StatementStructure,
): ScopedTable | undefined => {
  if (from === undefined || "_tag" in from || from.length !== 1) {
    return undefined;
  }
  const [source] = from;
  if (!source || "_tag" in source || source.arguments !== undefined) {
    return undefined;
  }
  const name = foldIdentifier(source.table.name);
  const found = at.catalog.relation(
    name,
    source.table.schema === undefined ? undefined : foldIdentifier(source.table.schema),
  );
  const table =
    found?.kind === "table" && found.schema !== undefined
      ? at.table(found.schema, name)
      : undefined;
  return table && { alias: source.alias && foldIdentifier(source.alias), table };
};

const subqueries = new Set([
  "ExistsExpression",
  "InQueryExpression",
  "InTableExpression",
  "SubqueryExpression",
]);

const readsOnly = (value: Expression, target: ScopedTable, scope: readonly ScopedTable[]) =>
  (nodes(value) as readonly Expression[]).every((node) => {
    switch (node._tag) {
      case "ColumnReference": {
        return bind(node, scope)?.scoped === target;
      }
      case "FunctionCall": {
        return !["random", "randomblob"].includes(foldIdentifier(node.name));
      }
      default: {
        return !subqueries.has(node._tag);
      }
    }
  });

/** An operand without its `COLLATE`, with the collation that one names. */
const uncollated = (value: Expression): { collation?: string; operand: Expression } =>
  value._tag === "CollateExpression"
    ? { collation: foldIdentifier(value.collation), operand: uncollated(value.operand).operand }
    : { operand: value };

const numericAffinities = new Set(["integer", "numeric", "real"]);

/** The affinity an expression brings to a comparison. */
const comparisonAffinity = (value: Expression, scope: readonly ScopedTable[]) => {
  if (value._tag === "CastExpression") {
    return columnAffinity(value.typeName);
  }
  const found = bind(value, scope);
  const side = found && sideOf(found.scoped.table, found.name);
  // A hidden rowid is an INTEGER.
  return side ? affinityOf(side) : found && "integer";
};

/**
 * Whether each target row matches at most one row of the `FROM` table: the `WHERE` equates every
 * column of one of its keys with the target row, as the key compares them.
 */
const matchesOnce = (statement: Update, target: DeclaredTable, at: StatementStructure) => {
  const source = fromTable(statement.from, at);
  if (!source || !statement.where) {
    return false;
  }
  const own: ScopedTable = { table: target };
  const scope = [own, source];
  const { columns, keys } = deriveTableKeys({
    ...source.table.model,
    indexes: source.table.indexes.map(indexModel),
  });
  const rowidKey = integerPrimaryKey(source.table.statement);
  const equated = new Set<string>();
  for (const conjunct of operands(statement.where, "AND")) {
    if (conjunct._tag !== "BinaryExpression" || conjunct.operator !== "=") {
      continue;
    }
    const left = uncollated(conjunct.left);
    const right = uncollated(conjunct.right);
    // SQLite takes an explicit collation first, then a column's, the left one before the right.
    const implicit = [left, right].flatMap(({ operand }) => {
      const found = boundColumn(operand, scope);
      return found ? [collationOf(found.side)] : [];
    });
    const collation = left.collation ?? right.collation ?? implicit[0] ?? "binary";
    for (const [key, other] of [
      [left.operand, right.operand],
      [right.operand, left.operand],
    ] as const) {
      const found = bind(key, scope);
      if (found?.scoped !== source || !readsOnly(other, own, scope)) {
        continue;
      }
      const hidden = !sideOf(source.table, found.name);
      const name = hidden ? rowidKey && foldIdentifier(rowidKey) : found.name;
      const side = name === undefined ? undefined : sideOf(source.table, name);
      // A numeric operand converts a key of another affinity, so that `1` and `01` both match.
      if (
        side &&
        (collation === "binary" || collation === columns.get(name!)?.collation) &&
        (numericAffinities.has(affinityOf(side)) ||
          !numericAffinities.has(comparisonAffinity(other, scope) ?? ""))
      ) {
        equated.add(name!);
      }
    }
  }
  return keys.some(
    ({ key, usesColumnCollations }) =>
      usesColumnCollations && key.columns.every((column) => equated.has(column)),
  );
};

/** `scope` is the table whose rows the condition reads, when it is modeled. */
const filtered = (
  where: Expression | undefined,
  reads: Reads,
  scope: ScopedTable | undefined,
): RowShape =>
  where === undefined
    ? { _tag: "Total" }
    : {
        _tag: "Filtered",
        condition: scope
          ? loweredCondition(where, [scope], reads)
          : { _tag: "OpaqueCondition", reads: reads(where) },
      };

const queryRows = (
  query: Query,
  catalog: Catalog,
  reads: Reads,
  readTables: readonly TableIdentity[],
  lowered?: StatementStructure,
): DataFlow["rows"] => {
  if (query.with !== undefined || query._tag === "CompoundQuery") {
    return { shape: { _tag: "Opaque" }, sources: tables(readTables) };
  }
  if (query._tag === "ValuesQuery") {
    return { shape: { _tag: "Total" }, sources: [] };
  }
  const { derived, joined, sources } = fromSources(query.from, catalog);
  const unknown =
    derived ||
    query.groupBy !== undefined ||
    query.having !== undefined ||
    query.limit !== undefined ||
    query.modifier === "DISTINCT" ||
    aggregated(query.columns);
  return {
    shape: unknown
      ? { _tag: "Opaque" }
      : joined
        ? { _tag: "MayMultiply" }
        : filtered(query.where, reads, lowered && fromTable(query.from, lowered)),
    sources: tables(derived ? readTables : sources),
  };
};

/** The expressions whose own reads a flow reports apart from the statement's. */
const trackedExpressions = (statement: DataStatement): readonly unknown[] => {
  const cores = (query: Query) =>
    query._tag === "CompoundQuery"
      ? [query.head, ...query.rest.map((item) => item.query)]
      : [query];
  const ofQuery = (query: Query) =>
    cores(query).flatMap((core): unknown[] =>
      core._tag === "ValuesQuery"
        ? core.rows.flat()
        : [
            core.where,
            ...core.columns.map((item) =>
              item._tag === "ExpressionColumn" ? item.expression : undefined,
            ),
          ],
    );
  switch (statement._tag) {
    case "Select": {
      return ofQuery(statement.query);
    }
    case "Delete": {
      return [statement.where];
    }
    case "Update": {
      return [statement.where, ...statement.assignments.map((item) => item.value)];
    }
    case "Insert": {
      return [
        ...(statement.query ? ofQuery(statement.query) : []),
        ...(statement.upsert ?? []).flatMap(({ action }) =>
          action._tag === "DoUpdate" ? action.assignments.map((item) => item.value) : [],
        ),
      ];
    }
  }
};

/** What an insert that omits a column stores in it. */
const omittedValue = (table: DeclaredTable, column: string): ValueExpression => {
  const definition = table.statement.columns.find((item) => foldIdentifier(item.name) === column);
  if (!definition) {
    return opaque();
  }
  if (!isIntegerPrimaryKey(table.statement, column)) {
    return defaultContent(definition);
  }
  // An omitted INTEGER PRIMARY KEY is the rowid that SQLite picks.
  return hasRowid(table.statement) ? identity : opaque();
};

/** The declared defaults of a table, as an insert that omits their columns stores them. */
const columnDefaults = (table: DeclaredTable): NonNullable<DataFlow["defaults"]> =>
  table.statement.columns
    .filter(
      (column) => !generated(column) && column.constraints.some((item) => item._tag === "Default"),
    )
    .map((column) => {
      const name = foldIdentifier(column.name);
      return { column: name, value: omittedValue(table, name) };
    });

/** Every column of an insert: the listed ones are `Opaque`, the omitted ones their default. */
const insertAssignments = (
  statement: Insert,
  table: DeclaredTable | undefined,
  written: readonly string[],
  reads: Reads,
  every: readonly ColumnRef[],
): DataFlow["assignments"] => {
  const writable = table
    ? table.statement.columns
        .filter((column) => !generated(column))
        .map((column) => foldIdentifier(column.name))
    : written;
  const { query } = statement;
  const listed =
    query === undefined ? [] : (statement.columns?.map(foldIdentifier) ?? [...writable]);
  const inserted = (index: number): readonly ColumnRef[] => {
    if (query?.with === undefined && query?._tag === "ValuesQuery") {
      return query.rows.flatMap((row) => reads(row[index]));
    }
    if (
      query?.with === undefined &&
      query?._tag === "SelectQuery" &&
      query.columns.every((item) => item._tag === "ExpressionColumn")
    ) {
      const item = query.columns[index];
      return item?._tag === "ExpressionColumn" ? reads(item.expression) : [];
    }
    return every;
  };
  const updates = (statement.upsert ?? []).flatMap(({ action }) =>
    action._tag === "DoUpdate" ? action.assignments : [],
  );
  const columns = new Set([
    ...listed,
    ...writable,
    ...updates.map((u) => foldIdentifier(u.column)),
  ]);
  return [...columns].map((column) => {
    const index = listed.indexOf(column);
    const updated = updates.filter((item) => foldIdentifier(item.column) === column);
    if (index >= 0 || updated.length) {
      return {
        column,
        value: opaque(
          columnRefs([
            ...(index >= 0 ? inserted(index) : []),
            ...updated.flatMap((item) => reads(item.value)),
          ]),
        ),
      };
    }
    return { column, value: table ? omittedValue(table, column) : opaque() };
  });
};

type WriteKind = "delete" | "insert" | "update";
type ForeignKey = Extract<CreateTable["tableConstraints"][number], { readonly _tag: "ForeignKey" }>;

/** The foreign keys of a table, with their referencing columns. */
const foreignKeys = (table: CreateTable) => [
  ...table.columns.flatMap((column) =>
    column.constraints.flatMap((item) =>
      item._tag === "References" ? [{ ...item.references, referencing: [column.name] }] : [],
    ),
  ),
  ...table.tableConstraints
    .filter((item): item is ForeignKey => item._tag === "ForeignKey")
    .map((item) => ({ ...item.references, referencing: item.columns })),
];

const declaresReplace = (table: CreateTable) =>
  [...table.columns.flatMap((column) => column.constraints), ...table.tableConstraints].some(
    (item) => "onConflict" in item && item.onConflict === "REPLACE",
  );

/**
 * What the declared triggers and foreign-key actions write when a statement writes (ADR 0048, D2),
 * and the triggers that fire on each table on the way. `statementOr` is the statement's `OR` verb,
 * which overrides those of the writes it fires.
 */
const sideWrites = (
  at: StatementStructure,
  statementOr: string | undefined,
  writes: readonly {
    readonly columns?: readonly string[];
    readonly kind: WriteKind;
    readonly or?: string | undefined;
    readonly table: TableIdentity;
  }[],
): { readonly tables: DataFlow["sideWrites"]; readonly triggers: readonly CostItem[] } => {
  const firing = new Map<string, { readonly names: Set<string>; readonly table: TableIdentity }>();
  const declared = (table: TableIdentity) => at.table(table.catalog!, table.name)?.statement;
  /** A write, with the delete of the rows it replaces on a conflict. */
  const expanded = ({ or, ...write }: (typeof writes)[number]): FiringWrite[] => {
    const verb = statementOr ?? or;
    const table = declared(write.table);
    const replaces =
      write.kind !== "delete" &&
      (verb === undefined
        ? table !== undefined && declaresReplace(table)
        : verb.toUpperCase() === "REPLACE");
    return replaces ? [write, { kind: "delete", table: write.table }] : [write];
  };
  /** The rowid and the INTEGER PRIMARY KEY that is it go by several names. */
  const columnName = (table: TableIdentity, column: string) => {
    const own = declared(table);
    return own && hasRowid(own) && (hiddenRowid(own, column) || isIntegerPrimaryKey(own, column))
      ? "rowid"
      : column;
  };
  const triggered = (write: FiringWrite): "every table" | FiringWrite[] => {
    const found: FiringWrite[] = [];
    let unresolved = false;
    for (const { model, statement } of at.triggers()) {
      const { event } = statement;
      const assigned = write.columns?.map((column) => columnName(write.table, column));
      if (
        tableName(model.target) !== tableName(write.table) ||
        event._tag.toLowerCase() !== write.kind ||
        (event._tag === "UPDATE" &&
          event.columns !== undefined &&
          !event.columns.some((column) =>
            assigned?.includes(columnName(write.table, foldIdentifier(column))),
          ))
      ) {
        continue;
      }
      const key = tableName(write.table);
      const on = firing.get(key) ?? { names: new Set<string>(), table: write.table };
      firing.set(key, on);
      on.names.add(model.identity.name);
      for (const action of statement.actions) {
        if (action._tag === "TriggerSelect") {
          continue;
        }
        const name = foldIdentifier(action.value.table);
        const own = model.identity.catalog!;
        // The body of a temporary trigger searches every schema, any other its own.
        const relation = at.catalog.relation(name, own === "temp" ? undefined : own);
        // A view's own triggers write elsewhere.
        if (relation?.kind !== "table" || relation.schema === undefined) {
          unresolved = true;
          continue;
        }
        found.push(
          ...expanded({
            table: { catalog: relation.schema, name },
            ...(action._tag === "TriggerDelete"
              ? { kind: "delete" }
              : action._tag === "TriggerInsert"
                ? { kind: "insert", or: action.value.conflict }
                : {
                    columns: action.value.assignments.map((item) => foldIdentifier(item.column)),
                    kind: "update",
                    or: action.value.conflict,
                  }),
          }),
        );
      }
    }
    return unresolved ? "every table" : found;
  };
  const cascaded = ({ kind, table }: FiringWrite): FiringWrite[] => {
    if (kind === "insert") {
      return [];
    }
    const tag = kind === "update" ? "OnUpdate" : "OnDelete";
    return [...at.tables()].flatMap(({ model, statement }) =>
      model.identity.catalog !== table.catalog
        ? []
        : foreignKeys(statement).flatMap((key): FiringWrite[] => {
            const option = key.options.findLast((item) => item._tag === tag);
            const action = option && "action" in option ? option.action : "NO ACTION";
            if (
              foldIdentifier(key.table) !== table.name ||
              action === "NO ACTION" ||
              action === "RESTRICT"
            ) {
              return [];
            }
            return action === "CASCADE" && tag === "OnDelete"
              ? [{ kind: "delete", table: model.identity }]
              : expanded({
                  columns: key.referencing.map(foldIdentifier),
                  kind: "update",
                  table: model.identity,
                });
          }),
    );
  };
  const written = firedSideWrites(writes.flatMap(expanded), (write) => {
    const found = triggered(write);
    return found === "every table" ? found : [...found, ...cascaded(write)];
  });
  return {
    tables: written,
    triggers: uniqueSorted([...firing.keys()], (key) => key).map((key) => {
      const { names, table } = firing.get(key)!;
      return { _tag: "TriggersFire", table, triggers: [...names].toSorted() };
    }),
  };
};

/** The writes of a data statement on its target: an upsert also updates. */
const statementWrites = (
  statement: DataStatement,
  table: TableIdentity,
): Parameters<typeof sideWrites>[2] => {
  const updated = (assignments: readonly { readonly column: string }[]) => ({
    columns: assignments.map((item) => foldIdentifier(item.column)),
    kind: "update" as const,
    table,
  });
  switch (statement._tag) {
    case "Select": {
      return [];
    }
    case "Delete": {
      return [{ kind: "delete", table }];
    }
    case "Update": {
      return [updated(statement.assignments)];
    }
    case "Insert": {
      return [
        { kind: "insert", table },
        ...(statement.upsert ?? []).flatMap(({ action }) =>
          action._tag === "DoUpdate" ? [updated(action.assignments)] : [],
        ),
      ];
    }
  }
};

/** The flow of a data statement that is not a generated form. */
const ordinaryFlow = (statement: DataStatement, at: StatementStructure): Flow => {
  const { access, failures, readsOf } = resolveDataStatement(
    statement,
    at.catalog,
    new Set(trackedExpressions(statement).flatMap(nodes)),
  );
  const reads: Reads = (expression) => columnRefs(readsOf(expression));
  const unresolved = access.opaque || failures.length > 0;
  const every = columnRefs(access.readColumns);
  const target = access.write?.target;
  const fired = target
    ? sideWrites(
        at,
        statement._tag === "Insert" ? statement.or : undefined,
        statementWrites(statement, target),
      )
    : undefined;
  const base = {
    ...(fired?.triggers.length ? { costs: fired.triggers } : {}),
    mayAbort: true,
    reads: unresolved ? ("every table" as const) : every,
    sideWrites: fired?.tables ?? [],
  };
  const own = target && at.table(target.catalog!, target.name);
  // Nothing of an unresolved statement is modeled.
  const modeled = unresolved || !own ? undefined : { table: own };
  const shaped = (rows: DataFlow["rows"]): DataFlow["rows"] =>
    unresolved ? { ...rows, shape: { _tag: "Opaque" } } : rows;
  switch (statement._tag) {
    case "Select": {
      return {
        ...base,
        _tag: "DataFlow",
        assignments: [],
        rows: shaped(queryRows(statement.query, at.catalog, reads, access.readTables)),
        write: "none",
      };
    }
    case "Delete": {
      return {
        ...base,
        _tag: "DataFlow",
        assignments: [],
        rows: shaped({ shape: filtered(statement.where, reads, modeled), sources: [target!] }),
        target: target!,
        write: "delete",
      };
    }
    case "Update": {
      const { sources } = fromSources(statement.from, at.catalog);
      // Values of an UPDATE … FROM are not modeled.
      const sameRow = statement.from === undefined ? modeled : undefined;
      const assigned = (column: string, value: Expression) => {
        const side = sameRow && sideOf(sameRow.table, column);
        return (side && typedValue(value, side, [sameRow!])) ?? opaque(reads(value));
      };
      return {
        ...base,
        _tag: "DataFlow",
        assignments: statement.assignments.map(({ column, value }) => ({
          column: foldIdentifier(column),
          value: assigned(foldIdentifier(column), value),
        })),
        ...(own ? { defaults: columnDefaults(own) } : {}),
        rows: shaped({
          shape:
            statement.from === undefined
              ? filtered(statement.where, reads, modeled)
              : own && matchesOnce(statement, own, at)
                ? filtered(statement.where, reads, undefined)
                : { _tag: "MayMultiply" },
          sources: tables([target!, ...sources]),
        }),
        target: target!,
        write: "update",
      };
    }
    case "Insert": {
      const rows: DataFlow["rows"] =
        statement.query === undefined
          ? { shape: { _tag: "Total" }, sources: [] }
          : queryRows(statement.query, at.catalog, reads, access.readTables, at);
      // Conflicting rows are skipped, replaced or updated instead.
      const conflicts =
        statement.upsert !== undefined || statement.or === "IGNORE" || statement.or === "REPLACE";
      return {
        ...base,
        _tag: "DataFlow",
        assignments: insertAssignments(statement, own, access.write!.columns, reads, every),
        rows: shaped(conflicts ? { ...rows, shape: { _tag: "Opaque" } } : rows),
        target: target!,
        write: "insert",
      };
    }
  }
};

/** Whether `name` is one of the generator's `__uncutsql_<prefix>` names. */
const scratch = (name: string, prefix: string) =>
  new RegExp(`^__uncutsql_${prefix}(?:_[0-9]+)?$`).test(foldIdentifier(name));

/** The schema a `pragma_foreign_key_check` query names, as written. */
const checkedSchema = (statement: Insert): string | undefined => {
  const from = statement.query?._tag === "SelectQuery" ? statement.query.from : undefined;
  const source = from && !("_tag" in from) ? from[0] : undefined;
  if (
    !source ||
    "_tag" in source ||
    foldIdentifier(source.table.name) !== "pragma_foreign_key_check"
  ) {
    return undefined;
  }
  const schema = source.arguments?.[1];
  return schema?._tag === "StringLiteral" ? schema.value : undefined;
};

const recognizer = (codecs: ProfileCodecs) => {
  const parse = <A>(codec: Codec<A>, source: string) =>
    Effect.option(document(codec, trivia).decode(source));
  /** Whether `statement` reads as `source` does. */
  const written = (statement: DataStatement, source: string) =>
    Effect.map(Effect.option(codecs.parseDataStatement(source)), (parsed) =>
      Option.exists(parsed, (value) => same(value, statement)),
    );
  const expression = (value: unknown, source: string) =>
    Effect.map(parse(codecs.expression, source), (parsed) =>
      Option.exists(parsed, (item) => same(item, value)),
    );
  const name = (value: string) => codecs.identifier.encode(value);
  const qualified = (table: { readonly name: string; readonly schema?: string }) =>
    Effect.gen(function* () {
      const own = yield* name(table.name);
      return table.schema === undefined ? own : `${yield* name(table.schema)}.${own}`;
    });

  /** The declared table a source names with its schema, as the generator writes it. */
  const declared = (source: NamedSource | undefined, at: StatementStructure) =>
    source?.table.schema === undefined
      ? undefined
      : at.table(foldIdentifier(source.table.schema), foldIdentifier(source.table.name));

  /** What a rebuild copy writes from one result column; `undefined` for another expression. */
  const copyValue = (
    value: Expression,
    source: DeclaredTable,
    target: DeclaredTable,
    targetColumn: string,
  ) =>
    Effect.gen(function* () {
      const read = (column: string): ValueExpression => ({
        _tag: "Column",
        column: foldIdentifier(column),
        table: source.model.identity,
      });
      if (value._tag === "ColumnReference") {
        return value.parts.length === 1 ? read(value.parts[0]) : undefined;
      }
      const constant = literal(value);
      if (constant) {
        return constant;
      }
      const column = firstColumn(value);
      const before = column === undefined ? undefined : sideOf(source, column);
      const after = sideOf(target, targetColumn);
      if (!before || !after) {
        return undefined;
      }
      const change = { after, before };
      const domain = conversionDomain(change);
      const operand = yield* name(column!);
      const cast = conversionCast(operand, domain.target);
      const types = typeChange.displayTypes(change);
      const converted: ValueExpression = {
        _tag: "Convert",
        // SQLite's CAST never fails: what it cannot convert becomes another value.
        failure: "garbage",
        from: types.source,
        kind: "explicit",
        mayError: false,
        to: types.target,
        value: read(column!),
      };
      if (yield* expression(value, cast)) {
        return converted;
      }
      // ADR 0042's fallback: the conversion under its test, the answered literal otherwise.
      if (value._tag !== "CaseExpression" || value.base || value.branches.length !== 1) {
        return undefined;
      }
      const [branch] = value.branches;
      const otherwise = value.else && literal(value.else);
      const predicate = convertible(operand, domain);
      if (
        !otherwise ||
        !(yield* expression(branch!.result, cast)) ||
        !(yield* expression(branch!.condition, predicate))
      ) {
        return undefined;
      }
      const when = taggedNodes(branch!.condition, "ColumnReference").length ? [read(column!)] : [];
      return {
        _tag: "Case",
        branches: [
          // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
          { then: converted, when: { _tag: "OpaqueCondition", reads: when as ColumnRef[] } },
        ],
        else: otherwise,
      } satisfies ValueExpression;
    });

  /** The rebuilt table and the assignments of a rebuild copy, `undefined` for another insert. */
  const rebuildCopyFlow = (statement: Insert, at: StatementStructure) =>
    Effect.gen(function* () {
      const { columns, query } = statement;
      if (
        statement.schema === undefined ||
        !columns ||
        query?._tag !== "SelectQuery" ||
        Object.entries(query).some(
          ([key, item]) => item !== undefined && !["_tag", "columns", "from"].includes(key),
        ) ||
        query.columns.length !== columns.length
      ) {
        return undefined;
      }
      const source = declared(singleTable(query.from), at);
      const target = at.table(foldIdentifier(statement.schema), foldIdentifier(statement.name));
      if (!source || !target) {
        return undefined;
      }
      const assignments: { column: string; value: ValueExpression }[] = [];
      for (const [index, item] of query.columns.entries()) {
        // An insert ignores the names of its source's columns.
        if (item._tag !== "ExpressionColumn") {
          return undefined;
        }
        const column = foldIdentifier(columns[index]!);
        const value = yield* copyValue(item.expression, source, target, column);
        if (!value) {
          return undefined;
        }
        if (
          value._tag === "Column" &&
          carriesRowid(source.statement, target.statement, value.column, column)
        ) {
          // A hidden rowid is not a column of the model: only a declared key is assigned.
          if (isIntegerPrimaryKey(target.statement, column)) {
            assignments.push({ column, value: identity });
          }
          continue;
        }
        assignments.push({ column, value });
      }
      const listed = new Set(assignments.map((item) => item.column));
      for (const definition of target.statement.columns) {
        const column = foldIdentifier(definition.name);
        if (!listed.has(column) && !generated(definition)) {
          assignments.push({ column, value: omittedValue(target, column) });
        }
      }
      return { assignments, table: source.model.identity };
    });

  /** What a guard counts: one declared table, and the column its condition names first. */
  const guarded = (statement: Insert, at: StatementStructure) =>
    Effect.gen(function* () {
      const query = statement.query;
      const source = query?._tag === "SelectQuery" ? singleTable(query.from) : undefined;
      const table = declared(source, at);
      return query?._tag === "SelectQuery" && table
        ? {
            column: firstColumn(query.where),
            from: yield* qualified(source!.table),
            table,
            where: query.where,
          }
        : undefined;
    });

  const dropGuard = (statement: Insert, into: string, at: StatementStructure) =>
    Effect.gen(function* () {
      const counted = yield* guarded(statement, at);
      if (!counted) {
        return undefined;
      }
      const { column, from, table } = counted;
      const reference = column === undefined ? undefined : `${from}.${yield* name(column)}`;
      return (yield* written(statement, into + dropGuardSelect(from, reference)))
        ? {
            kind: "drop" as const,
            table: table.model.identity,
            ...(column === undefined ? {} : { column: foldIdentifier(column) }),
          }
        : undefined;
    });

  const typeChangeGuard = (statement: Insert, into: string, at: StatementStructure) =>
    Effect.gen(function* () {
      const counted = yield* guarded(statement, at);
      const column = counted?.column;
      const side = column === undefined ? undefined : sideOf(counted!.table, column);
      if (!side) {
        return undefined;
      }
      const { from, table, where } = counted!;
      const value = yield* name(column!);
      const domain = conversionDomain({ after: side, before: side }).source;
      // The replacement does not exist yet: the guard may test for any destination.
      const predicates = new Set(
        (["any", "blob", "integer", "numeric", "real", "text"] as const).flatMap((target) => {
          const conversion = { source: domain, target };
          return [
            `NOT (${convertible(value, conversion)})`,
            lossPredicate(value, conversionCast(value, target), conversion),
          ];
        }),
      );
      const negated = where?._tag === "UnaryExpression";
      // The lossy predicates are long to read: only try the family the condition belongs to.
      for (const predicate of [...predicates].filter(
        (item) => item.startsWith("NOT") === negated,
      )) {
        if (yield* written(statement, into + typeChangeSelect(from, predicate))) {
          return {
            column: foldIdentifier(column!),
            kind: "type_change" as const,
            table: table.model.identity,
          };
        }
      }
      return undefined;
    });

  /** The conditions the catalog preflights are made of, with `'x'` for any name. */
  const atoms = [
    "type = 'x'",
    "tbl_name = 'x' COLLATE NOCASE",
    "name COLLATE NOCASE IN ('x')",
    "name COLLATE NOCASE NOT IN ('x')",
    "sql IS NOT NULL",
  ];
  const anonymous = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(anonymous);
    }
    if (!isRecord(value)) {
      return value;
    }
    if (value["_tag"] === "StringLiteral") {
      return { ...value, value: "x" };
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        value["_tag"] === "InExpression" && key === "values"
          ? anonymous((item as unknown[]).slice(0, 1))
          : anonymous(item),
      ]),
    );
  };
  const preflightCondition = (value: Expression): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (
        value._tag === "BinaryExpression" &&
        (value.operator === "AND" || value.operator === "OR")
      ) {
        return (yield* preflightCondition(value.left)) && (yield* preflightCondition(value.right));
      }
      const normalized = anonymous(value);
      for (const atom of atoms) {
        if (yield* expression(normalized, atom)) {
          return true;
        }
      }
      return false;
    });

  /** A catalog preflight or a foreign-key check of a rebuild or view drop. */
  const migrationGuard = (statement: Insert, into: string) =>
    Effect.gen(function* () {
      const query = statement.query;
      if (query?._tag !== "SelectQuery" || !query.from || "_tag" in query.from) {
        return false;
      }
      const [source] = query.from;
      if (!source || "_tag" in source) {
        return false;
      }
      if (foldIdentifier(source.table.name) === "pragma_foreign_key_check") {
        const schema = checkedSchema(statement);
        return (
          schema !== undefined &&
          (yield* written(statement, into + foreignKeyCheckSelect(yield* sqlString(schema))))
        );
      }
      const [result] = query.columns;
      if (
        statement.columns ||
        statement.upsert ||
        (statement.or !== undefined && statement.or !== "ROLLBACK") ||
        foldIdentifier(source.table.name) !== "sqlite_schema" ||
        source.table.schema === undefined ||
        singleTable(query.from) === undefined ||
        Object.entries(query).some(
          ([key, item]) =>
            item !== undefined && !["_tag", "columns", "from", "where"].includes(key),
        ) ||
        query.columns.length !== 1 ||
        result?._tag !== "ExpressionColumn" ||
        !query.where
      ) {
        return false;
      }
      const count = taggedNodes(result.expression, "NumericLiteral")[0]?.["value"];
      return (
        ((yield* expression(result.expression, "count(*)")) ||
          (typeof count === "string" &&
            (yield* expression(result.expression, `abs(count(*) - ${count})`)))) &&
        (yield* preflightCondition(query.where))
      );
    });

  /** The two statements that carry an AUTOINCREMENT sequence to a replacement table. */
  const sequence = (statement: DataStatement) =>
    Effect.gen(function* () {
      if (
        (statement._tag !== "Insert" && statement._tag !== "Update") ||
        foldIdentifier(statement.name) !== "sqlite_sequence" ||
        statement.schema === undefined
      ) {
        return false;
      }
      const table = yield* qualified({ name: statement.name, schema: statement.schema });
      const strings = [
        ...new Set(taggedNodes(statement, "StringLiteral").map((item) => item["value"] as string)),
      ];
      for (const fresh of strings.filter((item) => scratch(item, "rebuild"))) {
        for (const old of strings) {
          const [update, insert] = sequenceStatements(
            table,
            yield* sqlString(old),
            yield* sqlString(fresh),
          );
          if (yield* written(statement, statement._tag === "Update" ? update : insert)) {
            return true;
          }
        }
      }
      return false;
    });

  const viewCheck = (statement: DataStatement, at: StatementStructure) =>
    Effect.gen(function* () {
      if (statement._tag !== "Select" || statement.query._tag !== "SelectQuery") {
        return undefined;
      }
      const source = singleTable(statement.query.from);
      if (source?.table.schema === undefined) {
        return undefined;
      }
      const view = {
        catalog: foldIdentifier(source.table.schema),
        name: foldIdentifier(source.table.name),
      };
      return at.catalog.relation(view.name, view.catalog)?.kind === "view" &&
        (yield* written(statement, viewCheckSelect(yield* qualified(source.table))))
        ? { kind: "integrity" as const, table: view }
        : undefined;
    });

  const guard = (statement: DataStatement, at: StatementStructure) =>
    Effect.gen(function* () {
      if (statement._tag !== "Insert" || statement.schema === undefined) {
        return yield* viewCheck(statement, at);
      }
      const verb = statement.or === "ROLLBACK" ? "INSERT OR ROLLBACK" : "INSERT";
      const into = `${verb} INTO ${yield* qualified({ name: statement.name, schema: statement.schema })} `;
      if (scratch(statement.name, "drop_guard")) {
        return yield* dropGuard(statement, into, at);
      }
      if (scratch(statement.name, "type_change_guard")) {
        return yield* typeChangeGuard(statement, into, at);
      }
      return scratch(statement.name, "migration_guard") && (yield* migrationGuard(statement, into))
        ? { kind: "integrity" as const }
        : undefined;
    });

  /** The scan a guard runs; a foreign-key check reads each table that declares a foreign key. */
  const guardCosts = (
    found: NonNullable<DataFlow["guard"]>,
    statement: DataStatement,
    at: StatementStructure,
  ): readonly CostItem[] => {
    if (found.kind !== "integrity") {
      return [{ _tag: "Scan", reason: "guard", table: found.table }];
    }
    const schema = statement._tag === "Insert" ? checkedSchema(statement) : undefined;
    return schema === undefined
      ? []
      : tables(
          [...at.tables()]
            .filter(
              ({ model, statement: table }) =>
                model.identity.catalog === foldIdentifier(schema) && foreignKeys(table).length > 0,
            )
            .map(({ model }) => model.identity),
        ).map((table) => ({ _tag: "Scan", reason: "foreign key", table }));
  };

  const data = (statement: DataStatement, at: StatementStructure) =>
    Effect.gen(function* () {
      if (yield* sequence(statement)) {
        return { _tag: "StructureFlow" as const, steps: [] };
      }
      const flow = ordinaryFlow(statement, at);
      const costs = flow.costs ?? [];
      if (
        statement._tag === "Insert" &&
        scratch(statement.name, "rebuild") &&
        !statement.upsert &&
        (statement.or === undefined || statement.or === "ROLLBACK")
      ) {
        const copy = yield* rebuildCopyFlow(statement, at);
        return copy
          ? {
              ...flow,
              assignments: copy.assignments,
              costs: [{ _tag: "Rewrite" as const, table: copy.table }, ...costs],
            }
          : flow;
      }
      const found = yield* guard(statement, at);
      return found
        ? { ...flow, costs: [...guardCosts(found, statement, at), ...costs], guard: found }
        : flow;
    });

  return data;
};

/** Whether the structure holds an object of this kind and folded name, in any schema by default. */
const exists = (
  kind: "index" | "table" | "trigger" | "view",
  statement: { readonly name: string; readonly schema?: string },
  at: StatementStructure,
): boolean => {
  const name = foldIdentifier(statement.name);
  const schema = statement.schema === undefined ? undefined : foldIdentifier(statement.schema);
  const named = ({ identity }: { readonly identity: TableIdentity }) =>
    identity.name === name && (schema === undefined || identity.catalog === schema);
  switch (kind) {
    case "index": {
      return [...at.tables()].some(
        (table) =>
          (schema === undefined || table.model.identity.catalog === schema) &&
          table.indexes.some((index) => foldIdentifier(index.name) === name),
      );
    }
    case "trigger": {
      return [...at.triggers()].some(({ model }) => named(model));
    }
    default: {
      return at.catalog.relation(name, schema)?.kind === kind;
    }
  }
};

/** Whether the statement writes to the database, and so needs its write lock. */
const writes = (statement: Statement, at: StatementStructure): boolean => {
  switch (statement._tag) {
    case "Begin":
    case "Commit":
    case "PragmaForeignKeys":
    case "Select": {
      return false;
    }
    // Creating what exists and dropping what does not have no effect.
    case "CreateTable": {
      return !exists("table", tableIdentity(statement), at);
    }
    case "CreateView": {
      return !exists("view", tableIdentity(statement), at);
    }
    case "CreateTrigger": {
      return !exists("trigger", tableIdentity(statement), at);
    }
    case "CreateIndex": {
      return !exists("index", statement, at);
    }
    case "DropTable": {
      return exists("table", statement, at);
    }
    case "DropView": {
      return exists("view", statement, at);
    }
    case "DropTrigger": {
      return exists("trigger", statement, at);
    }
    case "DropIndex": {
      return exists("index", statement, at);
    }
    default: {
      return true;
    }
  }
};

/** The index builds and the validations of existing rows of a structural statement. */
const structureCosts = (statement: Statement, at: StatementStructure): readonly CostItem[] => {
  if (statement._tag === "CreateIndex") {
    const name = foldIdentifier(statement.table);
    const schema = statement.schema === undefined ? undefined : foldIdentifier(statement.schema);
    const found = at.catalog.relation(name, schema);
    if (found?.schema === undefined || exists("index", statement, at)) {
      return [];
    }
    const table = { catalog: found.schema, name };
    return [
      { _tag: "IndexBuild", index: foldIdentifier(statement.name), table },
      ...(statement.unique ? [{ _tag: "Scan", reason: "unique", table } as const] : []),
    ];
  }
  if (statement._tag === "AlterTableAddColumn") {
    const name = foldIdentifier(statement.name);
    const schema = statement.schema === undefined ? undefined : foldIdentifier(statement.schema);
    const found = at.catalog.relation(name, schema);
    // SQLite 3.37 and later test existing rows against an added CHECK. An added NOT NULL needs a
    // non-NULL default, which the replay requires, and is not tested.
    return found?.schema !== undefined &&
      statement.column.constraints.some((item) => item._tag === "Check")
      ? [{ _tag: "Scan", reason: "check", table: { catalog: found.schema, name } }]
      : [];
  }
  return [];
};

/**
 * The flow of each statement, given the structure before it applies. One lowering serves one
 * replay: it remembers which documents already hold the write lock.
 */
export const flowLowering = (codecs: ProfileCodecs) => {
  const data = recognizer(codecs);
  const locked = new Set<number | undefined>();
  return (
    statement: Statement,
    location: Location,
    at: StatementStructure,
  ): Effect.Effect<StatementFlow, EncodeError> => {
    const lock: CostItem[] = [];
    if (!locked.has(location.document) && writes(statement, at)) {
      locked.add(location.document);
      lock.push({ _tag: "Lock", blocks: "writes", mode: "write" });
    }
    const located = (lowered: Flow | Omit<StructureFlow, "document" | "statement">) => {
      const { costs: own = [], ...flow } = lowered;
      const costs = [...lock, ...own];
      return { ...flow, ...(costs.length ? { costs } : {}), ...location } as StatementFlow;
    };
    switch (statement._tag) {
      case "Delete":
      case "Insert":
      case "Select":
      case "Update": {
        return Effect.map(data(statement, at), located);
      }
      default: {
        return Effect.sync(() =>
          located({
            _tag: "StructureFlow",
            costs: structureCosts(statement, at),
            steps: structureSteps(statement, at),
          }),
        );
      }
    }
  };
};
