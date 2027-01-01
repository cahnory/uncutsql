// The data flow lowering (ADR 0048 Decisions 2 and 3, ADR 0065 Decision 3): what each statement of
// a replayed script does to values and rows, from the structure at the statement. Structural
// statements give their structure steps; data statements give their assignments, rows and side
// writes.
import { Result } from "effect";

import {
  anyOfValues,
  firedSideWrites,
  identityCall,
  opaque,
  schemaValueEqual,
  tableKey,
} from "@uncutsql/core";
import type {
  ColumnRef,
  CostItem,
  DatabaseColumn,
  DatabaseTable,
  DataFlow,
  FiringWrite,
  SchemaValue,
  StatementFlow,
  StructureStep,
  TableIdentity,
  ValueExpression,
} from "@uncutsql/core";
import { uniqueSorted } from "@uncutsql/core/utils";

import type { AlterTable, AlterTableAction } from "../codecs/alter-table.ts";
import type { CreateIndex } from "../codecs/create-index.ts";
import type { ColumnDefinition } from "../codecs/create-table/types.ts";
import type { DataStatement, Insert, Update } from "../codecs/data-statements.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type { Statement } from "../codecs/schema.ts";
import { statementLocation } from "../documents.ts";
import { fallbackFill, guardPredicates, typeConversion } from "../migration/type-change.ts";
import { referencesTable, targetOf } from "./alterations.ts";
import { expressionColumns } from "./constraints.ts";
import { structureCosts } from "./data-flow-costs.ts";
import {
  constantOf,
  domainOfType,
  storedType,
  storesZero,
  typeLabel,
  typeOf,
} from "./data-flow-domains.ts";
import {
  assignedValue,
  converted,
  declaredValue,
  isGeneratedValue,
  loweredCondition,
  now,
  numeric,
} from "./data-flow-values.ts";
import type { ResolvedDataStatement } from "./data-resolution.ts";
import { toDataType } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { guardCheck, isGuardName } from "./drop-guard.ts";
import { relationIdentity } from "./identity.ts";
import { foldKey } from "./names.ts";

/** The managed relations at the replay's current statement. */
export interface FlowStructure {
  /** The external tables the statement can see. */
  readonly externals: () => Iterable<DatabaseTable>;
  readonly table: (identity: TableIdentity) => DatabaseTable | undefined;
  readonly tables: () => Iterable<DatabaseTable>;
}

/**
 * Reads the structure before `statement` applies; the returned function, called once it applied,
 * takes the resolution of a data statement.
 */
export type StatementListener = (
  position: number,
  statement: Statement,
  structure: FlowStructure,
) => (resolved: ResolvedDataStatement | undefined) => void;

type Flow = Omit<DataFlow, "document" | "statement">;

// Reads are deduplicated and ordered by name: core compares them in order.
const columnRefs = (reads: readonly ColumnRef[]) =>
  uniqueSorted(reads, ({ column, table }) => JSON.stringify([tableKey(table), column]));

const find = (column: DatabaseColumn, kind: string) =>
  column.constraints.find((item) => item.kind === kind);

const columnOf = (table: DatabaseTable | undefined, key: string) =>
  table?.columns.find((item) => item.key === key);

/** The other columns of `table` that `expression` reads, sorted. */
const readsOf = (expression: unknown, column: DatabaseColumn, table: DatabaseTable) => {
  const read = expressionColumns(expression);
  return table.columns
    .map((item) => item.key)
    .filter((key) => key !== column.key && read.has(key))
    .toSorted();
};

const opaqueOver = (expression: unknown, column: DatabaseColumn, table: DatabaseTable) =>
  opaque(readsOf(expression, column, table).map((key) => ({ column: key, table: table.identity })));

/** A literal default; a number stays text when its spelling is not kept. */
const literalValue = (value: Expression): ValueExpression => {
  const number = (spelling: string): number | string =>
    String(Number(spelling)) === spelling ? Number(spelling) : spelling;
  switch (value._tag) {
    case "NullLiteral":
      return { _tag: "Null" };
    case "BooleanLiteral":
    case "StringLiteral":
    case "TypedLiteral":
      return { _tag: "Literal", value: value.value };
    case "NumericLiteral":
      return { _tag: "Literal", value: number(value.value) };
    case "UnaryExpression":
      return value.operator === "-" && value.operand._tag === "NumericLiteral"
        ? { _tag: "Literal", value: number(`-${value.operand.value}`) }
        : opaque();
    default:
      return opaque();
  }
};

/** What a new or existing row holds in a column that no statement assigns. */
const content = (column: DatabaseColumn, table: DatabaseTable): ValueExpression => {
  const generated = find(column, "Generated");
  if (generated) {
    return opaqueOver(generated.properties["expression"], column, table);
  }
  if (find(column, "AutoIncrement")) {
    return identityCall;
  }
  const found = find(column, "Default")?.properties;
  if (!found) {
    return { _tag: "Null" };
  }
  if ("literal" in found) {
    return literalValue(found["literal"] as unknown as Expression);
  }
  return "now" in found ? now : opaqueOver(found["expression"], column, table);
};

/** Existing rows of an added NOT NULL column without a default hold its type's implicit default. */
const addedContent = (column: DatabaseColumn, table: DatabaseTable): ValueExpression => {
  if (
    !find(column, "NotNull") ||
    ["Default", "Generated", "AutoIncrement"].some((kind) => find(column, kind))
  ) {
    return content(column, table);
  }
  const type = typeOf(column);
  switch (type.name) {
    case "bigint":
    case "boolean":
    case "decimal":
    case "double":
    case "float":
    case "int":
    case "mediumint":
    case "smallint":
    case "tinyint":
      return { _tag: "Literal", value: 0 };
    case "char":
    case "varchar":
    case "tinytext":
    case "text":
    case "mediumtext":
    case "longtext":
      return { _tag: "Literal", value: "" };
    case "enum":
      return { _tag: "Literal", value: type.values[0]! };
    default:
      return opaque();
  }
};

const generationMark = (column: DatabaseColumn, table: DatabaseTable) => {
  const generated = find(column, "Generated");
  return generated
    ? { generated: { reads: readsOf(generated.properties["expression"], column, table) } }
    : {};
};

/** What a `MODIFY` or `CHANGE` does to the content of the column it redefines. */
const redefinitionSteps = (
  before: DatabaseColumn,
  after: DatabaseColumn,
  table: DatabaseTable,
): readonly StructureStep[] => {
  const column = after.key;
  const identity = table.identity;
  const steps: StructureStep[] = [];
  if (
    !schemaValueEqual(
      before.dataType as unknown as SchemaValue,
      after.dataType as unknown as SchemaValue,
    )
  ) {
    const read: ValueExpression = { _tag: "Column", column, table: identity };
    const conversion = typeConversion({ after: { column: after }, before: { column: before } });
    const classification = typeof conversion === "object" ? conversion.classification : undefined;
    steps.push({
      _tag: "ColumnConverted",
      ...(classification === undefined ? {} : { classification }),
      column,
      table: identity,
      // A change of charset or collation that keeps every value reads the column as it is.
      value:
        (classification ?? "lossless") === "lossless" &&
        schemaValueEqual(storedType(before.dataType), storedType(after.dataType))
          ? read
          : {
              _tag: "Convert",
              // Not proven: the server may round or cut a value.
              failure: "garbage",
              from: typeLabel(before.dataType),
              kind: "implicit",
              mayError: true,
              to: typeLabel(after.dataType),
              value: read,
            },
    });
  }
  const was = find(before, "Generated");
  const is = find(after, "Generated");
  if (was && !is) {
    steps.push({ _tag: "ColumnMaterialized", column, table: identity });
  } else if (
    is &&
    !schemaValueEqual(
      (was?.properties["expression"] ?? null) as SchemaValue,
      is.properties["expression"] as SchemaValue,
    )
  ) {
    steps.push({
      _tag: "ColumnRecomputed",
      column,
      reads: readsOf(is.properties["expression"], after, table),
      table: identity,
    });
  }
  return steps;
};

/**
 * The column renames of one statement, which apply at once, as renames applied one by one: a name
 * is freed before it is taken, and a cycle goes through a name that no column can have.
 */
const sequentialRenames = (
  renames: readonly (readonly [string, string])[],
): readonly (readonly [string, string])[] => {
  const pending = [...renames];
  const found: (readonly [string, string])[] = [];
  while (pending.length) {
    const free = pending.findIndex(([, to]) => !pending.some(([from]) => from === to));
    if (free >= 0) {
      found.push(...pending.splice(free, 1));
    } else {
      const [from, to] = pending[0]!;
      const temporary = `${from}\0`;
      found.push([from, temporary]);
      pending[0] = [temporary, to];
    }
  }
  return found;
};

/** The key a column action leaves its column under. */
const resultKey = (action: AlterTableAction): string | undefined => {
  switch (action._tag) {
    case "RenameColumn":
      return foldKey(action.target);
    case "ModifyColumn":
    case "ChangeColumn":
      return foldKey(action.column.name);
    default:
      return undefined;
  }
};

/**
 * The content steps of `ALTER TABLE`, whose actions all name columns as before the statement:
 * drops, then renames, then redefinitions, then added columns.
 */
const alterSteps = (
  { actions }: AlterTable,
  before: DatabaseTable,
  after: DatabaseTable,
): readonly StructureStep[] => {
  const table = before.identity;
  const drops: StructureStep[] = [];
  const renames: (readonly [string, string])[] = [];
  const redefinitions: StructureStep[] = [];
  const adds: StructureStep[] = [];
  for (const action of actions) {
    if (action._tag === "AddColumn") {
      const column = columnOf(after, foldKey(action.column.name));
      if (column) {
        adds.push({
          _tag: "ColumnAdded",
          column: column.key,
          content: addedContent(column, after),
          table,
          ...generationMark(column, after),
        });
      }
      continue;
    }
    const name = targetOf(action);
    const origin = name === undefined ? undefined : columnOf(before, foldKey(name));
    if (!origin) {
      continue;
    }
    if (action._tag === "DropColumn") {
      drops.push({ _tag: "ColumnDropped", column: origin.key, table });
      continue;
    }
    const key = resultKey(action);
    const column = key === undefined ? undefined : columnOf(after, key);
    if (!column) {
      continue;
    }
    if (column.key !== origin.key) {
      renames.push([origin.key, column.key]);
    }
    if (action._tag !== "RenameColumn") {
      redefinitions.push(...redefinitionSteps(origin, column, after));
    }
  }
  return [
    ...drops,
    ...sequentialRenames(renames).map(([from, to]): StructureStep => ({
      _tag: "ColumnRenamed",
      from,
      table,
      to,
    })),
    ...redefinitions,
    ...adds,
  ];
};

/** The column a generated drop guard protects (`null`: the table), recognized by its shape. */
const guardOf = ({ actions }: AlterTable, table: TableIdentity): DataFlow["guard"] => {
  const [action] = actions;
  if (actions.length !== 1 || action?._tag !== "AddCheck") {
    return undefined;
  }
  const { constraint, expression } = action.element;
  if (constraint === undefined || !isGuardName(constraint)) {
    return undefined;
  }
  const column =
    expression._tag === "IsExpression" && expression.expression._tag === "ColumnReference"
      ? expression.expression.column
      : undefined;
  return schemaValueEqual(
    action.element as unknown as SchemaValue,
    guardCheck(constraint, column) as unknown as SchemaValue,
  )
    ? { kind: "drop", table, ...(column === undefined ? {} : { column: foldKey(column) }) }
    : undefined;
};

/** The column as a `MODIFY` or `CHANGE` of it leaves it; `undefined` for any other action. */
const redefined = (
  action: AlterTableAction,
  column: DatabaseColumn,
): DatabaseColumn | undefined => {
  const origin =
    action._tag === "ModifyColumn"
      ? action.column.name
      : action._tag === "ChangeColumn"
        ? action.name
        : undefined;
  if (origin === undefined || foldKey(origin) !== column.key) {
    return undefined;
  }
  const definition = (action as { readonly column: ColumnDefinition }).column;
  return Result.getOrUndefined(
    Result.map(toDataType(definition.type), (dataType) => ({
      ...column,
      constraints: definition.attributes.some((attribute) => attribute._tag === "Generated")
        ? [{ kind: "Generated", properties: {} }]
        : [],
      dataType: dataType as unknown as DatabaseColumn["dataType"],
    })),
  );
};

/**
 * The column a generated type-change guard protects, recognized by writing the guard again from
 * the retype that drops it: the first `ALTER TABLE` of `following` that drops the guard's name,
 * through the table renames before it (ADR 0065 Decision 6, Precision j).
 */
const typeGuardOf = (
  { actions }: AlterTable,
  table: DatabaseTable,
  following: readonly Statement[],
): DataFlow["guard"] => {
  const [action] = actions;
  if (actions.length !== 1 || action?._tag !== "AddCheck") {
    return undefined;
  }
  const { constraint } = action.element;
  if (constraint === undefined || !isGuardName(constraint)) {
    return undefined;
  }
  let identity = table.identity;
  const identityOf = (item: { readonly database?: string; readonly name: string }) =>
    tableKey(relationIdentity(item.database, item.name));
  for (const statement of following) {
    if (statement._tag === "RenameTable") {
      for (const { from, to } of statement.renames) {
        if (identityOf(from) === tableKey(identity)) {
          identity = relationIdentity(to.database, to.name);
        }
      }
    }
    if (
      statement._tag !== "AlterTable" ||
      identityOf(statement.table) !== tableKey(identity) ||
      !statement.actions.some((item) => item._tag === "DropCheck" && item.name === constraint)
    ) {
      continue;
    }
    const found = table.columns.find((column) =>
      statement.actions.some((item) => {
        const after = redefined(item, column);
        const conversion =
          after && typeConversion({ after: { column: after }, before: { column } });
        return (
          typeof conversion === "object" &&
          guardPredicates(conversion, { failure: true, loss: true }).some((expression) =>
            schemaValueEqual(
              { _tag: "Check", constraint, expression } as unknown as SchemaValue,
              action.element as unknown as SchemaValue,
            ),
          )
        );
      }),
    );
    return found && { column: found.key, kind: "type_change", table: table.identity };
  }
  return undefined;
};

/** The flow of a generated guard, which runs for its scan beside what its `ADD CHECK` costs. */
const guardFlow = (guard: NonNullable<DataFlow["guard"]>, costs: readonly CostItem[]): Flow => ({
  _tag: "DataFlow",
  assignments: [],
  costs: [...costs, { _tag: "Scan", reason: "guard", table: guard.table! }],
  guard,
  mayAbort: true,
  reads:
    "column" in guard && guard.column !== undefined
      ? [{ column: guard.column, table: guard.table! }]
      : [],
  rows: { shape: { _tag: "Total" }, sources: [] },
  sideWrites: [],
  write: "none",
});

/** The columns of `table` that `node` references; resolution proved each names one. */
const referenced = (node: unknown, table: DatabaseTable): readonly ColumnRef[] =>
  columnRefs([...expressionColumns(node)].map((column) => ({ column, table: table.identity })));

/**
 * What a row holds in a column that a statement gives no value, as a written value: a literal
 * default carries the domain of the column.
 */
const defaultValue = (column: DatabaseColumn): ValueExpression => {
  if (find(column, "AutoIncrement")) {
    return identityCall;
  }
  const found = find(column, "Default")?.properties;
  if (found && "literal" in found) {
    const value = declaredValue(found["literal"] as unknown as Expression, column);
    // The server converts a default when it declares it, so it stores no literal as altered.
    return value._tag === "Literal" && value.altered ? opaque() : value;
  }
  if (found) {
    // An expression default reads the new row, which no stored value holds.
    return "now" in found ? now : opaque();
  }
  const type = typeOf(column);
  // A NOT NULL ENUM without default takes its first member.
  if (type.name === "enum" && find(column, "NotNull")) {
    return assignedValue({ _tag: "StringLiteral", value: type.values[0]! }, column, {
      reads: () => [],
    })!;
  }
  return { _tag: "Null" };
};

/** What one cell of a `VALUES` row stores; `undefined` when not modeled. */
const insertedValue = (
  value: Expression,
  column: DatabaseColumn,
  table: DatabaseTable,
): ValueExpression | undefined => {
  // A column named in a value reads the row being inserted, not a stored one.
  if (referenced(value, table).length) {
    return undefined;
  }
  if (find(column, "AutoIncrement")) {
    const constant = constantOf(value);
    // NULL and 0 generate a value; an unknown value may be either.
    if (!constant) {
      return undefined;
    }
    if (constant.kind === "null" || storesZero(constant)) {
      return identityCall;
    }
  }
  return assignedValue(value, column, { reads: () => [] });
};

const insertAssignments = (
  statement: Insert,
  table: DatabaseTable,
  external: boolean,
): DataFlow["assignments"] => {
  // An external declaration may leave columns out, so positions without a list are unknown.
  const listed =
    statement.columns?.map(foldKey) ?? (external ? undefined : table.columns.map(({ key }) => key));
  return table.columns
    .filter((column) => !find(column, "Generated"))
    .map((column) => {
      const at = listed?.indexOf(column.key) ?? -1;
      if (listed && at < 0) {
        return { column: column.key, value: defaultValue(column) };
      }
      const cells = listed ? statement.values.map((row) => row[at]!) : statement.values.flat();
      const rows = listed ? cells.map((cell) => insertedValue(cell, column, table)) : [undefined];
      if (!rows.every((row) => row !== undefined)) {
        return { column: column.key, value: opaque(referenced(cells, table)) };
      }
      const distinct = new Map(rows.map((row) => [JSON.stringify(row), row]));
      return { column: column.key, value: anyOfValues([...distinct.values()]) };
    });
};

/**
 * The assignments of an `UPDATE`, which MySQL applies left to right: a value that reads a column
 * written before it reads the new value, stated by the read's `version`. An unmodeled part has no
 * version: it lists the columns those values were computed from.
 */
const updateAssignments = (statement: Update, table: DatabaseTable): DataFlow["assignments"] => {
  const versions = new Map<string, number>();
  /** What the value each written column holds was computed from, before the statement. */
  const origins = new Map<string, readonly ColumnRef[]>();
  const context = {
    reads: (node: unknown) =>
      columnRefs(referenced(node, table).flatMap((read) => origins.get(read.column) ?? [read])),
    table,
    versions,
  };
  const assignments = statement.assignments.map((assignment) => {
    const column = columnOf(table, foldKey(assignment.column))!;
    const reads = context.reads(assignment.value);
    const value = assignedValue(assignment.value, column, context) ?? opaque(reads);
    origins.set(column.key, reads);
    versions.set(column.key, (versions.get(column.key) ?? 0) + 1);
    return { column: column.key, value };
  });
  return [
    ...assignments,
    ...table.columns
      .filter((column) => find(column, "OnUpdate") && !versions.has(column.key))
      .map((column) => ({ column: column.key, value: now })),
  ];
};

/** A constant as the answered literal of a column of `type` spells it. */
const answeredLiteral = ({ name }: DataType, value: string): SchemaValue => {
  if (name === "boolean") {
    return value === "1";
  }
  return numeric.has(name) ? Number(value) : value;
};

/**
 * The assignments of the generated fill of a column that takes the expand/fill/contract layout
 * (ADR 0065 Decision 8, Precision k), recognized by writing it again from the old and the new
 * column: the new one takes the old value converted, else the literal. Each `ON UPDATE` column is
 * assigned to itself, which writes nothing. `undefined` for any other `UPDATE`.
 */
const fillAssignments = (
  { assignments, where }: Update,
  table: DatabaseTable,
): DataFlow["assignments"] | undefined => {
  const changes = assignments.filter(
    ({ column, value }) =>
      value._tag !== "ColumnReference" || foldKey(value.column) !== foldKey(column),
  );
  const [filled] = changes;
  if (where || changes.length !== 1 || filled?.value._tag !== "CaseExpression") {
    return undefined;
  }
  const { branches, else: otherwise } = filled.value;
  const condition = branches[0]?.condition;
  if (condition?._tag !== "IsExpression" || condition.expression._tag !== "ColumnReference") {
    return undefined;
  }
  const name = condition.expression.column;
  const source = columnOf(table, foldKey(name));
  const target = columnOf(table, foldKey(filled.column));
  const constant = otherwise && constantOf(otherwise);
  if (!source || !target || !otherwise || !constant || constant.kind === "null") {
    return undefined;
  }
  const kept = assignments.filter((item) => item !== filled).map((item) => foldKey(item.column));
  const updated = table.columns.filter(
    (column) => column.key !== target.key && find(column, "OnUpdate"),
  );
  const conversion = typeConversion({ after: { column: target }, before: { column: source } });
  if (
    kept.length !== updated.length ||
    !updated.every((column) => kept.includes(column.key)) ||
    typeof conversion !== "object" ||
    !conversion.convertible ||
    !schemaValueEqual(
      fallbackFill(name, conversion.convertible, otherwise) as unknown as SchemaValue,
      filled.value as unknown as SchemaValue,
    )
  ) {
    return undefined;
  }
  const stored = assignedValue(otherwise, target, { reads: () => [] });
  if (stored?._tag !== "Literal") {
    return undefined;
  }
  const read = { column: source.key, table: table.identity };
  const value: ValueExpression = { _tag: "Column", ...read };
  return [
    {
      column: target.key,
      value: {
        _tag: "Case",
        branches: [
          // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
          { then: { _tag: "Null" }, when: { _tag: "IsNull", negated: false, value } },
          {
            // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
            then: converted(value, typeOf(source), typeOf(target), "implicit"),
            when: { _tag: "OpaqueCondition", reads: [read] },
          },
        ],
        else: { ...stored, value: answeredLiteral(typeOf(target), constant.text) },
      },
    },
  ];
};

/** The tables that the referential actions of the foreign keys write, transitively. */
const sideWrites = (
  { externals, tables }: FlowStructure,
  writes: readonly FiringWrite[],
): DataFlow["sideWrites"] => {
  const children = [...tables(), ...externals()];
  return firedSideWrites(writes, ({ kind, table }) =>
    kind === "insert"
      ? []
      : children.flatMap((child) =>
          child.constraints.flatMap((key): FiringWrite[] => {
            const action = key.properties[kind === "update" ? "onUpdate" : "onDelete"];
            if (
              !referencesTable(key, { identity: table }) ||
              (action !== "CASCADE" && action !== "SET NULL")
            ) {
              return [];
            }
            return [
              action === "CASCADE" && kind === "delete"
                ? { kind: "delete", table: child.identity }
                : {
                    columns: key.properties["columns"] as readonly string[],
                    kind: "update",
                    table: child.identity,
                  },
            ];
          }),
        ),
  );
};

/** What the columns a flow reads may hold, and what the columns it writes accept. */
const valueDomains = (
  table: DatabaseTable,
  reads: readonly ColumnRef[],
  assignments: DataFlow["assignments"],
): NonNullable<DataFlow["domains"]> => {
  const columnDomain = (key: string) => {
    const column = columnOf(table, key)!;
    const domain = domainOfType(typeOf(column));
    return {
      nullable: !find(column, "NotNull"),
      values: domain ? [domain] : ("anything" as const),
    };
  };
  return {
    reads: reads.map((column) => {
      const { nullable, values } = columnDomain(column.column);
      return { column, holds: { null: nullable ? "maybe" : "never", values } };
    }),
    table,
    targets: assignments.flatMap(({ column, value }) =>
      isGeneratedValue(value) ? [] : [{ accepts: columnDomain(column), column }],
    ),
  };
};

/** The flow of a data statement. */
const dataFlow = (
  statement: DataStatement,
  { external, facts }: ResolvedDataStatement,
  structure: FlowStructure,
): Flow => {
  const identity = facts.target!;
  const target = external?.table ?? structure.table(identity)!;
  const reads = columnRefs(facts.reads.columns);
  const where = "where" in statement ? statement.where : undefined;
  const assignments =
    statement._tag === "Insert"
      ? insertAssignments(statement, target, external !== undefined)
      : statement._tag === "Update"
        ? (fillAssignments(statement, target) ?? updateAssignments(statement, target))
        : [];
  const write = facts.kind as FiringWrite["kind"];
  return {
    _tag: "DataFlow",
    assignments,
    ...(statement._tag === "Update"
      ? {
          defaults: target.columns
            .filter(
              (column) =>
                !find(column, "Generated") &&
                (find(column, "Default") || find(column, "AutoIncrement")),
            )
            .map((column) => ({ column: column.key, value: defaultValue(column) })),
        }
      : {}),
    domains: valueDomains(target, reads, assignments),
    mayAbort: true,
    reads,
    rows: {
      shape: where
        ? {
            _tag: "Filtered",
            condition: loweredCondition(where, {
              reads: (node) => referenced(node, target),
              table: target,
            }),
          }
        : { _tag: "Total" },
      sources: statement._tag === "Update" || statement._tag === "Delete" ? [identity] : [],
    },
    // TRUNCATE runs no referential action.
    sideWrites:
      write === "truncate"
        ? []
        : sideWrites(structure, [
            {
              ...(write === "update" ? { columns: assignments.map((item) => item.column) } : {}),
              kind: write,
              table: identity,
            },
          ]),
    target: identity,
    write,
  };
};

/** The flows of the statements a replay of `statements` walks, at least one per statement. */
export const flowCollector = (statements: readonly Statement[]) => {
  const flows: StatementFlow[] = [];
  /** The statements after `position` in its document. */
  const documentRest = (position: number) => {
    const { document } = statementLocation(statements, position);
    const end = statements.findIndex(
      (_, at) => at > position && statementLocation(statements, at).document !== document,
    );
    return statements.slice(position + 1, end < 0 ? undefined : end);
  };
  const onStatement: StatementListener = (position, statement, structure) => {
    const location = statementLocation(statements, position);
    const structural = (
      steps: () => readonly StructureStep[],
      touches: readonly TableIdentity[] = [],
      costs: () => readonly CostItem[] = () => [],
    ) => {
      return () => {
        const found = steps();
        const cost = costs();
        flows.push({
          _tag: "StructureFlow",
          ...(cost.length ? { costs: cost } : {}),
          steps: found,
          ...(!found.length && touches.length ? { touches } : {}),
          ...location,
        });
      };
    };
    const identityOf = (item: { readonly database?: string; readonly name: string }) =>
      relationIdentity(item.database, item.name);
    /** Reads the table before `altering` applies; the result gives its costs once it applied. */
    const costsOf = (altering: AlterTable | CreateIndex, identity: TableIdentity) => {
      const before = structure.table(identity);
      const costs = before && structureCosts(altering, before);
      return () => {
        const after = structure.table(identity);
        return costs && after ? costs(after) : [];
      };
    };
    const dropped = (tables: readonly TableIdentity[]) =>
      structural(() => tables.map((table): StructureStep => ({ _tag: "TableDropped", table })));
    switch (statement._tag) {
      case "CreateTable": {
        const identity = relationIdentity(statement.database, statement.name);
        const existed = structure.table(identity) !== undefined;
        return structural(() => {
          const table = structure.table(identity);
          return existed || !table
            ? []
            : [
                {
                  _tag: "TableCreated",
                  columns: table.columns.map((column) => ({
                    column: column.key,
                    content: content(column, table),
                    ...generationMark(column, table),
                  })),
                  table: identity,
                },
              ];
        });
      }
      case "DropTable": {
        return dropped(
          statement.tables.map(identityOf).filter((identity) => structure.table(identity)),
        );
      }
      case "DropDatabase": {
        return dropped(
          [...structure.tables()]
            .map((table) => table.identity)
            .filter((identity) => identity.schema === statement.name),
        );
      }
      case "RenameTable": {
        return structural(() =>
          statement.renames.map((item): StructureStep => ({
            _tag: "TableRenamed",
            from: identityOf(item.from),
            to: identityOf(item.to),
          })),
        );
      }
      case "AlterTable": {
        const identity = identityOf(statement.table);
        const before = structure.table(identity);
        const guard =
          before &&
          (guardOf(statement, before.identity) ??
            typeGuardOf(statement, before, documentRest(position)));
        const costs = costsOf(statement, identity);
        if (guard) {
          return () => void flows.push({ ...guardFlow(guard, costs()), ...location });
        }
        return structural(
          () => {
            const after = structure.table(identity);
            return before && after ? alterSteps(statement, before, after) : [];
          },
          before ? [before.identity] : [],
          costs,
        );
      }
      case "CreateIndex": {
        return structural(
          () => [],
          [],
          costsOf(statement, relationIdentity(statement.database, statement.table)),
        );
      }
      case "Delete":
      case "Insert":
      case "Truncate":
      case "Update": {
        return (resolved) => {
          // A refused statement fails the replay, which drops the flows.
          if (resolved) {
            flows.push({ ...dataFlow(statement, resolved, structure), ...location });
          }
        };
      }
      default: {
        return structural(() => []);
      }
    }
  };
  return { flows, onStatement };
};
