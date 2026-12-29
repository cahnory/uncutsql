// The data flow lowering (ADR 0048 Decisions 2 and 3, ADR 0065 Decision 3): what each statement of
// a replayed script does to values and rows, from the structure at the statement. Structural
// statements give their structure steps; data statements are coarse, with opaque values and rows.
import { Effect, Option, Result } from "effect";

import { identityCall, opaque, schemaValueEqual, tableKey } from "@uncutsql/core";
import type {
  ColumnRef,
  DatabaseColumn,
  DatabaseTable,
  DataFlow,
  SchemaValue,
  StatementFlow,
  StructureStep,
  TableIdentity,
  ValueExpression,
} from "@uncutsql/core";
import { uniqueSorted } from "@uncutsql/core/utils";

import type { AlterTable, AlterTableAction } from "../codecs/alter-table.ts";
import type { DataStatement } from "../codecs/data-statements.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type { Statement } from "../codecs/schema.ts";
import { statementLocation } from "../documents.ts";
import { familyGrammar } from "../grammar.ts";
import { referencesTable, targetOf } from "./alterations.ts";
import { expressionColumns } from "./constraints.ts";
import type { ResolvedDataStatement } from "./data-resolution.ts";
import { fromDataType } from "./data-type.ts";
import { guardCheck, isGuardName } from "./drop-guard.ts";
import { relationIdentity } from "./identity.ts";
import { foldKey } from "./names.ts";

/** The managed relations at the replay's current statement. */
export interface FlowStructure {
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
  return "now" in found
    ? { _tag: "Call", args: [], function: "now", mayError: false, volatile: true }
    : opaqueOver(found["expression"], column, table);
};

const generationMark = (column: DatabaseColumn, table: DatabaseTable) => {
  const generated = find(column, "Generated");
  return generated
    ? { generated: { reads: readsOf(generated.properties["expression"], column, table) } }
    : {};
};

const typeLabel = (type: DatabaseColumn["dataType"]): string =>
  Option.getOrElse(
    Option.flatMap(Result.getSuccess(fromDataType(type)), (name) =>
      Effect.runSync(Effect.option(familyGrammar.typeName.encode(name))),
    ),
    () => JSON.stringify(type),
  );

/** A type without what a change of leaves the values: the charset, and `BOOLEAN` as `TINYINT`. */
const storedType = (type: DatabaseColumn["dataType"]): SchemaValue => {
  const {
    charset: _charset,
    collation: _collation,
    name,
    ...rest
  } = type as unknown as Readonly<Record<string, SchemaValue>>;
  return { ...rest, name: name === "boolean" ? "tinyint" : name! };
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
    steps.push({
      _tag: "ColumnConverted",
      column,
      table: identity,
      value: schemaValueEqual(storedType(before.dataType), storedType(after.dataType))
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
          content: content(column, after),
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

const guardFlow = (guard: NonNullable<DataFlow["guard"]>): Flow => ({
  _tag: "DataFlow",
  assignments: [],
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

/** A data statement, coarse: the values it writes and the rows it reaches are not modeled. */
const dataFlow = (
  statement: DataStatement,
  { external, facts }: ResolvedDataStatement,
  structure: FlowStructure,
): Flow => {
  const identity = facts.target!;
  const target = external?.table ?? structure.table(identity)!;
  const reads = columnRefs(facts.reads.columns);
  // An UPDATE also writes the columns that take `ON UPDATE CURRENT_TIMESTAMP`.
  const written =
    statement._tag === "Insert"
      ? target.columns.map((column) => column.key)
      : statement._tag === "Update"
        ? [
            ...new Set([
              ...facts.writes.columns.map((item) => item.column),
              ...target.columns.filter((column) => find(column, "OnUpdate")).map(({ key }) => key),
            ]),
          ]
        : [];
  const keyed =
    target.constraints.some((item) => item.kind === "ForeignKey") ||
    [...structure.tables()].some((table) =>
      table.constraints.some((item) => referencesTable(item, target)),
    );
  return {
    _tag: "DataFlow",
    assignments: written.map((column) => ({ column, value: opaque(reads) })),
    mayAbort: true,
    reads,
    rows: {
      shape:
        statement._tag === "Truncate" || (statement._tag === "Delete" && !statement.where)
          ? { _tag: "Total" }
          : { _tag: "Opaque" },
      sources: [],
    },
    sideWrites: keyed ? "every table" : [],
    target: identity,
    write: facts.kind as DataFlow["write"],
  };
};

/** The flows of the statements a replay of `statements` walks, at least one per statement. */
export const flowCollector = (statements: readonly Statement[]) => {
  const flows: StatementFlow[] = [];
  const onStatement: StatementListener = (position, statement, structure) => {
    const location = statementLocation(statements, position);
    const structural = (
      steps: () => readonly StructureStep[],
      touches: readonly TableIdentity[] = [],
    ) => {
      return () => {
        const found = steps();
        flows.push({
          _tag: "StructureFlow",
          steps: found,
          ...(!found.length && touches.length ? { touches } : {}),
          ...location,
        });
      };
    };
    const identityOf = (item: { readonly database?: string; readonly name: string }) =>
      relationIdentity(item.database, item.name);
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
        const guard = before && guardOf(statement, before.identity);
        if (guard) {
          return () => void flows.push({ ...guardFlow(guard), ...location });
        }
        return structural(
          () => {
            const after = structure.table(identity);
            return before && after ? alterSteps(statement, before, after) : [];
          },
          before ? [before.identity] : [],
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
