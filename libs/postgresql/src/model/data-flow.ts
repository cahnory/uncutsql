// The data flow lowering (ADR 0048 Decisions 2 and 3): what each statement of a replayed script
// does to values and rows, from the structure at the statement. The forms `generate` writes are
// recognized by their parsed shape; anything else is an ordinary, `Opaque` flow.
import { Effect, Option, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import {
  anyOfValues,
  firedSideWrites,
  identityCall,
  opaque,
  schemaValueEqual,
  tableKey,
  upsertValue,
} from "@uncutsql/core";
import type {
  ColumnRef,
  Condition,
  Constraint,
  CostItem,
  DatabaseCollation,
  DatabaseColumn,
  DatabaseExtension,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
  DataFlow,
  FiringWrite,
  RowShape,
  SchemaValue,
  StatementFlow,
  StructureStep,
  TableIdentity,
  TypeChange,
  ValueExpression,
} from "@uncutsql/core";
import { taggedNodes, uniqueSorted } from "@uncutsql/core/utils";

import type {
  AlterTable,
  AlterTableColumnType,
  AlterTableStatementAction,
} from "../codecs/alter-table.ts";
import type {
  AlterTypeAction,
  AlterTypeAttributes,
  AlterTypeRenameAttribute,
} from "../codecs/create-type.ts";
import { assignedColumns } from "../codecs/data-statements.ts";
import type { AssignedColumn, SetClause, SetTarget } from "../codecs/data-statements.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { subqueryTags } from "../codecs/expression/types.ts";
import type { Merge, MergeInsert, MergeWhen } from "../codecs/merge.ts";
import type {
  FromItem,
  Query,
  SelectCore,
  TableReference,
  WithClause,
} from "../codecs/query/types.ts";
import { isCteWrite } from "../codecs/query/types.ts";
import type { RefreshMaterializedView } from "../codecs/refresh-materialized-view.ts";
import type { Statement } from "../codecs/schema.ts";
import type { Insert } from "../codecs/session-data.ts";
import { statementAt, statementLocation } from "../documents.ts";
import { grammar } from "../grammar.ts";
import { enumRetype } from "../migration/casts.ts";
import { dropGuardInsert, lockTableSql, typeChangeGuardInsert } from "../migration/encode.ts";
import { identitySequenceOf } from "../migration/names.ts";
import {
  generatedReads,
  typeChange,
  typeChangeAction,
  typeConversion,
} from "../migration/type-change.ts";
import { trivia } from "../tokens.ts";
import { applicationOrder, reachedTables } from "./alter-order.ts";
import { columnsHolding, typedTablesOf } from "./alter-types.ts";
import { columnsOf, skippedAction } from "./alterations.ts";
import { builtinAggregateNames } from "./builtin-functions.ts";
import { mergeSides } from "./column-uses.ts";
import { copyInsert } from "./copy.ts";
import { carriedWrite } from "./cte-sources.ts";
import { cursorQuery, cursorsOf } from "./cursors.ts";
import { lockCosts, refreshLock, structureCosts } from "./data-flow-costs.ts";
import {
  assignedValue,
  constant,
  converted,
  dataTypeOf,
  domainFit,
  loweredCondition,
  matchesOnce,
  typeDomain,
  valueReads,
} from "./data-flow-values.ts";
import type { ScopedTable, ValueContext } from "./data-flow-values.ts";
import {
  callsDeclared,
  callsVolatileDeclared,
  mergeAssignments,
  qualified,
  resolveDataStatement,
} from "./data-resolution.ts";
import type { DataStatement, RowSecurity } from "./data-resolution.ts";
import { dataTypeLabel } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import {
  conjunction,
  hasWith,
  inlinedCtes,
  opaqueSource,
  placedQuery,
  placedSource,
  plainCore,
  reshapesRows,
  selectBody,
  substituted,
} from "./derived-tables.ts";
import type { Descends, NamesOf } from "./derived-tables.ts";
import { extensionDropLosses } from "./extension-changes.ts";
import { listMembers } from "./extension-members.ts";
import { isForeignTable } from "./foreign-tables.ts";
import { defaultNamespace, namespaceModel, relationIdentity } from "./identity.ts";
import { descendantKeys, treeDescendantKeys } from "./inheritance.ts";
import { lockedRelations } from "./locks.ts";
import { schemaDropper, schemaDropTables } from "./namespace-changes.ts";
import { dropOwnedLosses } from "./owned.ts";
import type { OwnedDropContext } from "./owned.ts";
import { foreignKeyActions } from "./partition-foreign-keys.ts";
import { boundColumns, treeRelations, writtenKeys } from "./partition-tree.ts";
import { isPartitioned } from "./partitioning.ts";
import { partitionKeys } from "./partitions.ts";
import { hasRowSecurity } from "./policies.ts";
import { argumentsQuery } from "./prepared-statements.ts";
import { partCtes } from "./query-nodes.ts";
import { createTableInsert } from "./query-result-types.ts";
import { partsRewrite, ruleRewrite } from "./rule-rewrite.ts";
import type { RewrittenQuery } from "./rule-rewrite.ts";
import { searchPathsOf } from "./search-path.ts";
import { nextvalDefault } from "./sequences.ts";
import {
  dropsTemporaries,
  externalTable,
  temporaryOf,
  temporarySchema,
} from "./temporary-tables.ts";
import type { Temporaries } from "./temporary-tables.ts";
import { transactionsOf } from "./transactions.ts";
import { firesIn } from "./trigger-states.ts";
import { columnsUsingTypes } from "./type-changes.ts";
import type { TypeStructure } from "./type-changes.ts";
import { attributesOf } from "./types.ts";
import type { ValueSettings } from "./value-settings.ts";
import { rewriteReferences } from "./views.ts";

/** The replay's state. It is the structure before the statement until the statement applies. */
export interface ReplayState {
  /** The collations and schemas, which a member of an extension may be. */
  readonly collations?: Map<string, DatabaseCollation>;
  /** The reads of the query of the open cursor `name`, `undefined` when not known. */
  readonly currentOf?: (name: string) => readonly ColumnRef[] | undefined;
  /** The extensions declared so far, managed and external. */
  readonly extensions?: {
    readonly external: readonly DatabaseExtension[];
    readonly managed: DatabaseExtension[];
  };
  readonly namespaces?: Map<string, DatabaseNamespace>;
  /** The objects with their owners, and the owners of the extensions, which `DROP OWNED` reads. */
  readonly ownedDrop?: () => OwnedDropContext;
  /** A statement as the replay reads it, with its type names resolved. */
  readonly resolve: (statement: Statement) => Statement;
  readonly structure: TypeStructure;
  readonly temporaries: Temporaries;
}

type Flow = Omit<DataFlow, "document" | "statement">;
type Resolution = ReturnType<typeof resolveDataStatement>;
type Reads = (node: unknown) => readonly ColumnRef[];

/** The scratch table of the generated drop and type-change guards. */
const guardName = "__uncutsql_drop_guard";

// Reads are deduplicated and ordered by name: core compares them in order.
const columnRefs = (reads: readonly ColumnRef[]) =>
  uniqueSorted(reads, ({ column, table }) => JSON.stringify([tableKey(table), column]));
const tables = (items: readonly TableIdentity[]) => uniqueSorted(items, tableKey);

const same = (left: unknown, right: unknown) =>
  schemaValueEqual(left as SchemaValue, right as SchemaValue);

const parsed = <A>(codec: Codec<A>, source: string): A | undefined =>
  Option.getOrUndefined(
    Effect.runSync(Effect.option(document(codec, trivia).decode(source))) as Option.Option<A>,
  );

/**
 * What `effect` writes, or `undefined` when it fails. It writes what generate would: what it cannot
 * write is not recognized as generated.
 */
const printed = <A, E>(effect: Effect.Effect<A, E>): A | undefined =>
  Result.getOrUndefined(Effect.runSync(Effect.result(effect)));

const constraintOf = (column: DatabaseColumn, kind: string) =>
  column.constraints.find((item) => item.kind === kind);

/** The enums and domains at the statement, as a schema. */
const enumSchema = ({
  casts,
  domains,
  enums,
  externalEnums,
  operators,
}: TypeStructure): DatabaseSchema => ({
  domains: [...domains.values()],
  enums: [...enums.values()],
  externals: { enums: externalEnums },
  // The declared casts: a value through one is opaque (ADR 0073 Decision 5.3).
  ...(casts?.size ? { casts: [...casts.values()] } : {}),
  // The declared operators: a condition or value that uses one is opaque (ADR 0073 Decision 3.4).
  ...(operators?.size ? { operators: [...operators.values()] } : {}),
  tables: [],
});

/**
 * A sequence value as the column stores it: `nextval` returns `bigint`, and the assignment raises
 * on one outside the type (ADR 0048 Decision 7 (4)).
 */
const sequenceValue = (column: DatabaseColumn, schema: DatabaseSchema): ValueExpression => {
  const type = column.dataType as unknown as DataType;
  const domain = typeDomain(type, schema);
  const to = dataTypeLabel(type);
  return {
    _tag: "Convert",
    ...(domain ? { domain } : {}),
    failure: "error",
    from: "bigint",
    kind: "implicit",
    mayError: to !== "bigint",
    to,
    value: identityCall,
  };
};

/**
 * What a new row holds in a column that no statement assigns. `filled` is the default of a view the
 * row is inserted through, which fills the column first (ADR 0061 Decision 4.3).
 */
const defaultContent = (
  column: DatabaseColumn,
  schema: DatabaseSchema,
  settings: ValueSettings | undefined,
  filled?: Constraint,
): ValueExpression => {
  if (filled === undefined && constraintOf(column, "Identity")) {
    return sequenceValue(column, schema);
  }
  const found = filled ?? constraintOf(column, "Default");
  if (!found) {
    return { _tag: "Null" };
  }
  const expression = found.properties["expression"] as unknown as Expression;
  // The replay holds a bare `nextval` call as written, or resolved to `NextValue`.
  if (
    (expression as { readonly _tag: string })._tag === "NextValue" ||
    nextvalDefault(expression).kind !== "other"
  ) {
    return sequenceValue(column, schema);
  }
  const assigned = assignedValue(expression, column, { reads: () => [], schema, settings });
  if (assigned) {
    return assigned;
  }
  // A constant the type prints otherwise keeps its written value, of no known domain.
  const value = constant(expression);
  return value === undefined || value === null ? opaque() : { _tag: "Literal", value };
};

const columnOf = (table: DatabaseTable | undefined, name: string) =>
  table?.columns.find((item) => item.name === name);

/**
 * What existing or defaulted rows hold in a column. A generated one that copies another column of
 * the same type is that column; any other may use every other column.
 */
const content = (
  column: DatabaseColumn,
  table: DatabaseTable,
  schema: DatabaseSchema,
  settings: ValueSettings | undefined,
): ValueExpression => {
  const generation = constraintOf(column, "Generated");
  if (!generation) {
    return defaultContent(column, schema, settings);
  }
  const expression = generation.properties["expression"] as unknown as Expression;
  const source =
    expression._tag === "ColumnReference" && expression.table === undefined
      ? columnOf(table, expression.column)
      : undefined;
  // Across types PostgreSQL applies an assignment cast, which may change the value.
  return source && source !== column && same(source.dataType, column.dataType)
    ? { _tag: "Column", column: source.name, table: table.identity }
    : opaque(
        columnRefs(
          table.columns
            .filter((item) => item.name !== column.name)
            .map((item) => ({ column: item.name, table: table.identity })),
        ),
      );
};

/** The other columns of `table` that the generation of `column` reads, sorted. */
const readsOf = (column: DatabaseColumn, table: DatabaseTable) => {
  const read = new Set(generatedReads(column));
  return table.columns
    .map((item) => item.name)
    .filter((name) => name !== column.name && read.has(name))
    .toSorted();
};

/** The `generated` mark of a column of `table`, empty for an ordinary one. */
const generationMark = (column: DatabaseColumn, table: DatabaseTable) =>
  constraintOf(column, "Generated") ? { generated: { reads: readsOf(column, table) } } : {};

/** The pair `typeChange` reads, from the table at the statement and the column's new type. */
const changeOf = (
  { structure }: ReplayState,
  table: DatabaseTable,
  before: DatabaseColumn,
  after: DatabaseColumn,
): TypeChange => {
  const schema = (own: DatabaseTable): DatabaseSchema => ({
    ...(structure.casts?.size ? { casts: [...structure.casts.values()] } : {}),
    enums: [...structure.enums.values()],
    externals: { enums: structure.externalEnums },
    tables: [own],
  });
  const changed = {
    ...table,
    columns: table.columns.map((item) => (item.name === before.name ? after : item)),
  };
  return {
    after: { column: after, schema: schema(changed), table: changed },
    before: { column: before, schema: schema(table), table },
  };
};

/** A literal stored by the statement itself is read under its settings. */
const storedNow = (settings: ValueSettings | undefined): ValueSettings | undefined =>
  settings && { now: settings.now, stored: settings.now };

/**
 * What `ALTER COLUMN … TYPE` writes into the column: the conversion, ADR 0042's fallback around
 * it, or `Opaque` for any other `USING`. `written` is the action before its types resolve.
 */
const conversionValue = (
  change: TypeChange,
  action: AlterTableColumnType,
  written: AlterTableColumnType,
  settings: ValueSettings | undefined,
): ValueExpression => {
  const { column, table } = change.before;
  const identity = table.identity;
  const read: ValueExpression = { _tag: "Column", column: column.name, table: identity };
  const source = column.dataType as unknown as DataType;
  const target = change.after.column.dataType as unknown as DataType;
  const unchanged = same(source, target);
  const classification = typeChange.classify(change);
  const types = typeChange.displayTypes(change);
  const conversion = (kind: "explicit" | "implicit"): ValueExpression => {
    if (unchanged) {
      return read;
    }
    const value = converted(
      read,
      source,
      target,
      kind,
      change.after.schema,
      classification !== "lossless" && classification !== "may_lose",
      settings,
    );
    // A declared cast is opaque over the column.
    return value._tag === "Convert" ? { ...value, from: types.source, to: types.target } : value;
  };
  const isRead = (value: Expression) =>
    value._tag === "ColumnReference" && value.column === column.name && value.table === undefined;
  /** `c::T`, or `c::text::e`: no cast leads to an enum from another type. */
  const isCast = (value: Expression) => {
    if (value._tag !== "CastExpression" || !same(dataTypeOf(value.type), target)) {
      return false;
    }
    const inner = value.expression;
    if (isRead(inner)) {
      return true;
    }
    if (inner._tag !== "CastExpression" || enumRetype(source, target) !== "using") {
      return false;
    }
    const through = dataTypeOf(inner.type);
    return (
      through?.name === "text" &&
      (through.dimensions ?? 0) === (source.dimensions ?? 0) &&
      isRead(inner.expression)
    );
  };
  const { using } = action;
  if (using === undefined || isRead(using)) {
    return conversion("implicit");
  }
  if (isCast(using)) {
    return conversion("explicit");
  }
  const fallback = (): ValueExpression | undefined => {
    const generatedForm = typeConversion(change);
    if (using._tag !== "CaseExpression" || using.branches.length !== 2 || !generatedForm) {
      return undefined;
    }
    const own = written.using as typeof using;
    const result = using.branches[1]!.result;
    const otherwise = using.else?._tag === "CastExpression" ? using.else.expression : undefined;
    const literal = otherwise && constant(otherwise);
    if (literal === undefined || !isCast(result)) {
      return undefined;
    }
    const columnSql = printed(grammar.names.columnId.encode(column.name));
    const typeSql = printed(grammar.typeName.encode(written.type));
    const castSql = printed(grammar.expression.encode(own.branches[1]!.result));
    if (columnSql === undefined || typeSql === undefined || castSql === undefined) {
      return undefined;
    }
    const generated = typeChangeAction(generatedForm, "", {
      failure: { fallback: { literal } },
    } as Parameters<typeof typeChangeAction>[2]).using?.(columnSql, typeSql, castSql);
    if (generated === undefined || !same(parsed(grammar.expression, generated), own)) {
      return undefined;
    }
    return {
      _tag: "Case",
      branches: [
        // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
        { then: { _tag: "Null" }, when: { _tag: "IsNull", negated: false, value: read } },
        {
          // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
          then: conversion("explicit"),
          when: { _tag: "OpaqueCondition", reads: [{ column: column.name, table: identity }] },
        },
      ],
      else: literal === null ? { _tag: "Null" } : { _tag: "Literal", value: literal },
    };
  };
  const references = taggedNodes(using, "ColumnReference").map((item) => item["column"] as string);
  // A bare table name reads the whole row.
  const every = references.includes(table.name);
  return (
    fallback() ??
    opaque(
      columnRefs(
        table.columns
          .filter((item) => every || references.includes(item.name))
          .map((item) => ({ column: item.name, table: identity })),
      ),
    )
  );
};

const alterSteps = (
  statement: AlterTable,
  written: AlterTable,
  state: ReplayState,
): (() => readonly StructureStep[]) => {
  const key = tableKey(relationIdentity(statement.schema, statement.table));
  const { relations } = state.structure;
  const before = relations.get(key);
  // The descendants an action changes, as they are before the statement (ADR 0056 Decision 4.2).
  const reached = new Map(
    statement.actions.map((action) => [
      action,
      reachedTables(relations, key, statement, action).map(
        (child) => [child, relations.get(child)!] as const,
      ),
    ]),
  );
  /**
   * The steps of one action on the table `at`, which was `from` before the statement; `writtenAction`
   * is the same action before its types resolve.
   */
  const stepsOf = (
    action: AlterTableStatementAction,
    writtenAction: AlterTableStatementAction | undefined,
    at = key,
    from = before,
  ): readonly StructureStep[] => {
    if (!from) {
      return [];
    }
    const table = from.identity;
    const descendant = at !== key;
    // A foreign table holds no local data: its columns lose, convert and fill nothing (Decision 9.5).
    if (
      isForeignTable(from) &&
      action._tag !== "RenameTable" &&
      action._tag !== "SetSchema" &&
      action._tag !== "RenameColumn"
    ) {
      return [];
    }
    if (!descendant && skippedAction(from, action, statement.actions)) {
      return [];
    }
    switch (action._tag) {
      case "RenameTable": {
        return [{ _tag: "TableRenamed", from: table, to: { ...table, name: action.target } }];
      }
      case "SetSchema": {
        return table.schema === action.schema
          ? []
          : [{ _tag: "TableRenamed", from: table, to: { ...table, schema: action.schema } }];
      }
      case "RenameColumn": {
        return [{ _tag: "ColumnRenamed", from: action.column, table, to: action.target }];
      }
      case "DropColumn": {
        // A descendant that keeps the column as its own has no drop.
        return descendant && columnOf(relations.get(at), action.column)
          ? []
          : [{ _tag: "ColumnDropped", column: action.column, table }];
      }
      case "AddColumn": {
        const after = relations.get(at)!;
        const column = columnOf(after, action.column.name);
        return column && !(descendant && columnOf(from, column.name))
          ? [
              {
                _tag: "ColumnAdded",
                column: column.name,
                // The statement that adds the column stores its default.
                content: content(
                  column,
                  after,
                  enumSchema(state.structure),
                  storedNow(state.structure.valueSettings),
                ),
                table,
                ...generationMark(column, after),
              },
            ]
          : [];
      }
      case "AlterColumnType": {
        const column = columnOf(from, action.column);
        const after = columnOf(relations.get(at), action.column);
        if (!column || !after) {
          return [];
        }
        const change = changeOf(state, from, column, after);
        const classification = typeChange.classify(change);
        return [
          {
            _tag: "ColumnConverted",
            column: column.name,
            table,
            value: conversionValue(
              change,
              action,
              writtenAction as AlterTableColumnType,
              state.structure.valueSettings,
            ),
            ...(classification === undefined ? {} : { classification }),
          },
        ];
      }
      case "SetExpression": {
        const after = relations.get(at)!;
        const column = columnOf(after, action.column);
        return column
          ? [
              {
                _tag: "ColumnRecomputed",
                column: column.name,
                reads: readsOf(column, after),
                table,
              },
            ]
          : [];
      }
      case "DropExpression": {
        return [{ _tag: "ColumnMaterialized", column: action.column, table }];
      }
      default: {
        return [];
      }
    }
  };
  return () =>
    applicationOrder(statement).flatMap(({ action, at }) => [
      ...stepsOf(action, written.actions[at]),
      ...(reached.get(action) ?? []).flatMap(([child, from]) =>
        stepsOf(action, written.actions[at], child, from),
      ),
    ]);
};

/**
 * The steps of `ALTER TYPE … ADD | DROP | ALTER | RENAME ATTRIBUTE` on a composite type (ADR 0057
 * Decision 6.3), read from the structure before and after the statement. A column that holds the
 * type loses the attribute a drop removes, so each such column is converted (`may_lose`); the typed
 * tables that `CASCADE` reaches get the column change of their own.
 */
const attributeSteps = (
  statement: AlterTypeAttributes | AlterTypeRenameAttribute,
  state: ReplayState,
): (() => readonly StructureStep[]) => {
  const { structure } = state;
  const identity = relationIdentity(statement.schema, statement.name);
  const key = tableKey(identity);
  const before = structure.types.get(key);
  if (before?.kind !== "composite") {
    return () => [];
  }
  const attributesBefore = attributesOf(before);
  // A foreign table holds no local data (ADR 0073 Decision 9.5).
  const holders = columnsHolding(structure, key).filter(
    ({ table }) => !isForeignTable(structure.relations.get(tableKey(table))),
  );
  const typed = new Map(
    typedTablesOf(structure, identity).all.map((table) => [table, structure.relations.get(table)!]),
  );
  const actions: readonly (AlterTypeAction | { readonly _tag: "RenameAttribute" })[] =
    statement._tag === "AlterTypeAttributes" ? statement.actions : [{ _tag: "RenameAttribute" }];
  return () => {
    const after = structure.types.get(key);
    if (after === undefined) {
      return [];
    }
    const names = new Set(attributesOf(after).map((item) => item.name));
    const steps: StructureStep[] = [];
    for (const action of actions) {
      const tables = [...typed].map(
        ([table, from]) => [from, structure.relations.get(table)] as const,
      );
      switch (action._tag) {
        case "AddAttribute": {
          const added = action.attribute.name;
          if (attributesBefore.some((item) => item.name === added) || !names.has(added)) {
            break;
          }
          for (const [from, table] of tables) {
            const column = columnOf(table, added);
            if (table !== undefined && column !== undefined) {
              steps.push({
                _tag: "ColumnAdded",
                column: added,
                content: content(column, table, enumSchema(structure), structure.valueSettings),
                table: from.identity,
              });
            }
          }
          break;
        }
        case "DropAttribute": {
          if (
            !attributesBefore.some((item) => item.name === action.attribute) ||
            names.has(action.attribute)
          ) {
            break;
          }
          for (const [from] of tables) {
            if (columnOf(from, action.attribute) !== undefined) {
              steps.push({ _tag: "ColumnDropped", column: action.attribute, table: from.identity });
            }
          }
          for (const { column, table } of holders) {
            steps.push({
              _tag: "ColumnConverted",
              classification: "may_lose",
              column: column.name,
              table,
              value: opaque(columnRefs([{ column: column.name, table }])),
            });
          }
          break;
        }
        case "AlterAttribute": {
          const was = attributesBefore.find((item) => item.name === action.attribute);
          const now = attributesOf(after).find((item) => item.name === action.attribute);
          if (
            was === undefined ||
            now === undefined ||
            schemaValueEqual(was as unknown as SchemaValue, now as unknown as SchemaValue)
          ) {
            break;
          }
          for (const [from, table] of tables) {
            const column = columnOf(from, action.attribute);
            const retyped = columnOf(table, action.attribute);
            if (column === undefined || retyped === undefined) {
              continue;
            }
            const change = changeOf(state, from, column, retyped);
            const classification = typeChange.classify(change);
            steps.push({
              _tag: "ColumnConverted",
              column: column.name,
              table: from.identity,
              value: conversionValue(
                change,
                { _tag: "AlterColumnType", column: column.name } as unknown as AlterTableColumnType,
                { _tag: "AlterColumnType", column: column.name } as unknown as AlterTableColumnType,
                structure.valueSettings,
              ),
              ...(classification === undefined ? {} : { classification }),
            });
          }
          break;
        }
        default: {
          const rename = statement as AlterTypeRenameAttribute;
          if (
            !attributesBefore.some((item) => item.name === rename.attribute) ||
            !names.has(rename.target) ||
            names.has(rename.attribute)
          ) {
            break;
          }
          for (const [from] of tables) {
            steps.push({
              _tag: "ColumnRenamed",
              from: rename.attribute,
              table: from.identity,
              to: rename.target,
            });
          }
        }
      }
    }
    return steps;
  };
};

/** The content steps of a structural statement, to call once it applied. */
/** The steps of the columns and tables a drop takes; a foreign table holds no local data. */
const lossSteps = (
  structure: TypeStructure,
  { columns, tables }: ReturnType<typeof extensionDropLosses>,
): StructureStep[] => [
  ...columns.map(({ column, table }): StructureStep => ({ _tag: "ColumnDropped", column, table })),
  ...tables
    .filter((table) => !isForeignTable(structure.relations.get(tableKey(table))))
    .map((table): StructureStep => ({ _tag: "TableDropped", table })),
];

const structureSteps = (
  statement: Statement,
  written: Statement,
  state: ReplayState,
): (() => readonly StructureStep[]) => {
  const { structure, temporaries } = state;
  const created = (table: DatabaseTable, identity: TableIdentity): StructureStep => {
    const own = { ...table, identity };
    return {
      _tag: "TableCreated",
      columns: own.columns.map((column) => ({
        column: column.name,
        content: content(column, own, enumSchema(structure), structure.valueSettings),
        ...generationMark(column, own),
      })),
      table: identity,
    };
  };
  /** The step of a table the statement creates; IF NOT EXISTS over an existing table has none. */
  const persistent = (schema: string | undefined, name: string) => {
    const key = tableKey(relationIdentity(schema, name));
    const existed = structure.relations.has(key);
    return () => {
      const table = structure.relations.get(key);
      return existed || !table ? [] : [created(table, table.identity)];
    };
  };
  const temporary = (name: string) => {
    const existed = temporaries.has(name);
    return () => {
      const table = temporaries.get(name)?.table;
      return existed || !table ? [] : [created(table, { name, schema: temporarySchema })];
    };
  };
  switch (statement._tag) {
    case "CreateTable": {
      return persistent(statement.schema, statement.name);
    }
    case "CreateTemporaryTable": {
      return temporary(statement.table.name);
    }
    case "CreateTableAs": {
      const { name, persistence, schema } = statement;
      return persistence === "TEMP" || persistence === "TEMPORARY"
        ? temporary(name)
        : persistent(schema, name);
    }
    case "Commit": {
      const dropped = [...temporaries].filter(([, item]) => item.onCommit === "DROP");
      return () =>
        dropped.map(([name]) => ({
          _tag: "TableDropped",
          table: { name, schema: temporarySchema },
        }));
    }
    case "Discard": {
      const steps = dropsTemporaries(statement)
        ? [...temporaries]
            .filter(([, item]) => item.view !== true)
            .map(([name]): StructureStep => ({
              _tag: "TableDropped",
              table: { name, schema: temporarySchema },
            }))
        : [];
      return () => steps;
    }
    case "DropTable": {
      const steps = statement.tables.flatMap(({ name, schema }): StructureStep[] => {
        if (temporaryOf(temporaries, schema, name)) {
          // A temporary partitioned table takes its partitions with it.
          const tables = new Map(
            [...temporaries.values()].map(
              (item) => [tableKey(item.table.identity), item.table] as const,
            ),
          );
          const below = partitionKeys(
            tables,
            tableKey(relationIdentity(temporarySchema, name)),
          ).map((item) => tables.get(item)!.name);
          return [name, ...below].map((dropped): StructureStep => ({
            _tag: "TableDropped",
            table: { name: dropped, schema: temporarySchema },
          }));
        }
        const key = tableKey(relationIdentity(schema, name));
        const table = structure.relations.get(key);
        if (!table) {
          return [];
        }
        // `CASCADE` drops the inheritance descendants too (ADR 0056 Decision 4.5).
        const gone = statement.cascade === true ? descendantKeys(structure.relations, key) : [];
        // A partitioned table takes its partitions with it, without CASCADE (ADR 0056 Decision 9.2).
        const dropped = [...new Set([key, ...gone])];
        const partitions = dropped.flatMap((item) => partitionKeys(structure.relations, item));
        const all = [...new Set([...gone, ...partitions])];
        return [table, ...all.map((item) => structure.relations.get(item)!)]
          .filter((item) => !isForeignTable(item))
          .map((item): StructureStep => ({ _tag: "TableDropped", table: item.identity }));
      });
      return () => steps;
    }
    case "DropSchema": {
      // `CASCADE` drops the tables of the schemas, and those that depend on them, as DROP TABLE does.
      const steps = schemaDropTables(
        {
          ...state.structure,
          collations: new Map(),
          extensions: [],
          externalExtensions: [],
          namespaces: new Map(statement.schemas.map((name) => [name, namespaceModel(name)])),
        },
        {
          cascade: statement.cascade === true,
          collationUsers: () => [],
          ifExists: true,
          names: statement.schemas,
        },
      )
        .filter((table) => !isForeignTable(structure.relations.get(tableKey(table))))
        .map((table): StructureStep => ({ _tag: "TableDropped", table }));
      return () => steps;
    }
    case "DropExtension": {
      // The members go with the extension, and with `CASCADE` the columns of its types, and the
      // tables that lose them whole.
      if (state.extensions === undefined) {
        return () => [];
      }
      const dropping = {
        ...state.structure,
        collations: state.collations ?? new Map(),
        extensions: state.extensions.managed,
        externalExtensions: state.extensions.external,
        namespaces: state.namespaces ?? new Map(),
      };
      const steps = lossSteps(
        structure,
        extensionDropLosses(dropping, {
          cascade: statement.cascade === true,
          ...schemaDropper(dropping, () => []),
          ifExists: statement.ifExists === true,
          names: statement.extensions.map((item) => item.name),
        }),
      );
      return () => steps;
    }
    case "DropOwned": {
      const context = state.ownedDrop?.();
      const steps =
        context === undefined ? [] : lossSteps(structure, dropOwnedLosses(context, statement));
      return () => steps;
    }
    case "AlterExtensionSetSchema": {
      // The member tables in the extension's schema move as `ALTER TABLE … SET SCHEMA` moves them.
      const steps = listMembers({
        ...state.structure,
        extensions: state.extensions?.managed ?? [],
        externalExtensions: [],
      })
        .filter((member) => member.extension === statement.name && member.slot === "relations")
        .flatMap(({ key }): StructureStep[] => {
          const { identity } = state.structure.relations.get(key)!;
          return identity.schema === statement.schema
            ? []
            : [
                {
                  _tag: "TableRenamed",
                  from: identity,
                  to: { ...identity, schema: statement.schema },
                },
              ];
        });
      return () => steps;
    }
    case "AlterSchemaRename": {
      // Each table of the schema moves as `ALTER TABLE … SET SCHEMA` moves it.
      const steps = [...state.structure.relations.values()]
        .filter((table) => table.identity.schema === statement.name)
        .map(({ identity }): StructureStep => ({
          _tag: "TableRenamed",
          from: identity,
          to: { ...identity, schema: statement.target },
        }));
      return () => steps;
    }
    case "DropType": {
      // The columns that `CASCADE` drops are those of the structure before the statement.
      const keys = statement.types.map((item) =>
        tableKey(relationIdentity(item.schema, item.name)),
      );
      const present = keys.filter(
        (key) => state.structure.enums.has(key) || state.structure.types.has(key),
      );
      const columns =
        statement.cascade === true
          ? columnsUsingTypes(state.structure, present).map(({ column, table }): StructureStep => ({
              _tag: "ColumnDropped",
              column,
              table,
            }))
          : [];
      // `CASCADE` drops the typed tables of a composite type whole.
      const tables =
        statement.cascade === true
          ? present.flatMap((key) => {
              const type = state.structure.types.get(key);
              return type === undefined || type.kind !== "composite"
                ? []
                : typedTablesOf(state.structure, type.identity).all.map((table): StructureStep => ({
                    _tag: "TableDropped",
                    table: state.structure.relations.get(table)!.identity,
                  }));
            })
          : [];
      const dropped = [...new Set(present)].map((key): StructureStep => ({
        _tag: "TypeDropped",
        type: (state.structure.types.get(key) ?? state.structure.enums.get(key)!).identity,
      }));
      return () => [...columns, ...tables, ...dropped];
    }
    case "AlterTable": {
      return alterSteps(statement, written as AlterTable, state);
    }
    case "AlterTypeAttributes":
    case "AlterTypeRenameAttribute": {
      return attributeSteps(statement, state);
    }
    default: {
      return () => [];
    }
  }
};

/** The relation a table reference reads. */
const identityOf = (
  temporaries: Temporaries,
  { schema, table }: { readonly schema?: string; readonly table: string },
): TableIdentity =>
  temporaryOf(temporaries, schema, table)
    ? { name: table, schema: temporarySchema }
    : relationIdentity(schema, table);

/**
 * The relations of a `FROM` item, those inside its derived tables included; `derived` when one has
 * rows of its own, such as a view.
 */
const fromSources = (
  item: FromItem | undefined,
  { structure, temporaries }: Pick<ReplayState, "structure" | "temporaries">,
) => {
  const sources: TableIdentity[] = [];
  let derived = false;
  let inherited = false;
  // Another system holds the rows of a foreign table (ADR 0073 Decision 9.3).
  let foreign = false;
  /** The relations of the subqueries under `node`. */
  const nested = (node: unknown) => {
    rewriteReferences(node, (found, cte) => {
      const reference = found as unknown as TableReference;
      // A name that is no relation is a CTE.
      if (!cte && scopedTable({ structure, temporaries }, identityOf(temporaries, reference))) {
        visit(reference);
      }
      return found;
    });
  };
  const visit = (from: FromItem) => {
    if (from._tag === "TableFunction") {
      nested(from.functions);
      return;
    }
    if (from._tag === "JsonTable" || from._tag === "XmlTable") {
      nested(from);
      return;
    }
    if (from._tag === "Join") {
      visit(from.left);
      visit(from.right);
      return;
    }
    if (from._tag === "FromList") {
      from.items.forEach(visit);
      return;
    }
    if (from._tag === "DerivedTable") {
      // A recursive CTE keeps its `WITH`: its relations are those its query reads.
      const core = from.query.with ? undefined : selectBody(from.query);
      if (core) {
        if (core.from) {
          visit(core.from);
        }
        return;
      }
      nested(from.query);
      return;
    }
    const identity = identityOf(temporaries, from);
    const key = tableKey(identity);
    foreign ||= isForeignTable(structure.relations.get(key));
    derived ||=
      foreign ||
      (identity.schema !== temporarySchema &&
        !structure.relations.has(key) &&
        !externalTable(structure, key));
    // Without `ONLY` the table is a `UNION ALL` of itself and its descendants, rows opaque
    // (ADR 0056 Decision 4.3); a partitioned table holds no row, its leaf partitions do.
    const tree = treeRelations(structure.relations, temporaries);
    const below = from.only === true ? [] : treeDescendantKeys(tree, key);
    const leaves = writtenKeys(tree, key, from.only === true);
    if (below.length > 0) {
      inherited = true;
    }
    sources.push(
      ...(below.length > 0 && leaves.length > 0 && leaves[0] !== key ? [] : [identity]),
      ...leaves.filter((item) => item !== key).map((child) => tree.get(child)!.identity),
    );
  };
  if (item) {
    visit(item);
  }
  return { derived: derived || inherited, foreign, inherited, sources };
};

/** Whether a table reference reads descendants: it has some and is written without `ONLY`. */
const descendsIn =
  ({ structure, temporaries }: Pick<ReplayState, "structure" | "temporaries">): Descends =>
  (reference) =>
    isForeignTable(structure.relations.get(tableKey(identityOf(temporaries, reference)))) ||
    (reference.only !== true &&
      treeDescendantKeys(
        treeRelations(structure.relations, temporaries),
        tableKey(identityOf(temporaries, reference)),
      ).length > 0);

/** The table at the statement as a scope; `undefined` for a view or an unknown relation. */
const scopedTable = (
  { structure, temporaries }: Pick<ReplayState, "structure" | "temporaries">,
  identity: TableIdentity,
  alias?: string,
  columnAliases?: readonly string[],
): ScopedTable | undefined => {
  const key = tableKey(identity);
  const table =
    identity.schema === temporarySchema
      ? temporaries.get(identity.name)?.table
      : (structure.relations.get(key) ?? externalTable(structure, key));
  return table && { alias, columnAliases, identity, schema: enumSchema(structure), table };
};

const namesOf =
  (state: ReplayState): NamesOf =>
  (reference) =>
    scopedTable(state, identityOf(state.temporaries, reference))?.table.columns.map(
      (column) => column.name,
    );

/** `scoped` is the table whose rows the condition reads, when it is modeled. */
const filtered = (
  where: Expression | undefined,
  reads: Reads,
  scoped: ScopedTable | undefined,
): RowShape =>
  where === undefined
    ? { _tag: "Total" }
    : {
        _tag: "Filtered",
        condition: scoped
          ? loweredCondition(where, scoped, reads)
          : { _tag: "OpaqueCondition", reads: reads(where) },
      };

/** The declared defaults of a table, as an insert that omits their columns stores them. */
const columnDefaults = (
  table: DatabaseTable,
  schema: DatabaseSchema,
  settings: ValueSettings | undefined,
): NonNullable<DataFlow["defaults"]> =>
  table.columns
    .filter((column) => constraintOf(column, "Default") || constraintOf(column, "Identity"))
    .map((column) => ({ column: column.name, value: defaultContent(column, schema, settings) }));

/**
 * `read` without the partitioned tables whose partitions are read too: a partitioned table holds no
 * row, its leaf partitions are the source (ADR 0056 Decision 4.3).
 */
const leafSources = (
  { structure, temporaries }: ReplayState,
  read: readonly TableIdentity[],
): readonly TableIdentity[] => {
  const tree = treeRelations(structure.relations, temporaries);
  return read.filter(
    (table) =>
      !isPartitioned(tree.get(tableKey(table))) ||
      !treeDescendantKeys(tree, tableKey(table)).some((key) =>
        read.some((other) => tableKey(other) === key),
      ),
  );
};

const queryRows = (query: Query, resolution: Resolution, state: ReplayState): DataFlow["rows"] => {
  const placed = placedQuery(query, namesOf(state));
  const core = placed && plainCore(placed);
  if (!core || opaqueSource(core.from, namesOf(state), descendsIn(state))) {
    return {
      shape: { _tag: "Opaque" },
      // A refused statement names no set: the replay then fails and drops the flows.
      sources:
        resolution.facts.reads === "every table"
          ? []
          : leafSources(state, tables(resolution.sourceReads.tables)),
    };
  }
  const { derived, sources } = fromSources(core.from, state);
  const { from } = core;
  return {
    shape:
      derived || reshapesRows(placed, core)
        ? { _tag: "Opaque" }
        : from?._tag === "Join" || from?._tag === "FromList"
          ? { _tag: "MayMultiply" }
          : filtered(
              core.where,
              (node) => columnRefs(resolution.readsOf(node, resolution.scopeOf(from))),
              from?._tag === "TableReference"
                ? scopedTable(state, sources[0]!, from.alias, from.columnAliases)
                : undefined,
            ),
    sources: tables(sources),
  };
};

/** Whether the select core groups its rows or aggregates them. */
const grouped = (core: SelectCore) =>
  core.groupBy !== undefined ||
  core.having !== undefined ||
  taggedNodes(core.columns, "FunctionCall").some((call) =>
    builtinAggregateNames().has(call["name"] as string),
  );

/**
 * The value of the listed column at `index` of `VALUES` rows or of a single `SELECT`; `undefined`
 * when not modeled. A `SELECT` not from one table models only its top-level casts, with no row in
 * scope (ADR 0048 Decision 7 (4)).
 */
const insertedValue = (
  statement: Insert,
  column: DatabaseColumn,
  index: number,
  resolution: Resolution,
  state: ReplayState,
  /** The view default that `DEFAULT` takes first. */
  filled?: Constraint,
): ValueExpression | undefined => {
  const schema = enumSchema(state.structure);
  const settings = state.structure.valueSettings;
  const { query, values } = statement;
  if (values) {
    const context: ValueContext = { reads: () => [], schema, settings };
    const rows = values.map((row) => {
      const value = row[index];
      return value?._tag === "DefaultValue"
        ? defaultContent(column, schema, settings, filled)
        : value && assignedValue(value, column, context);
    });
    if (!rows.every((row) => row !== undefined)) {
      return undefined;
    }
    const [last, ...others] = [...new Map(rows.map((row) => [JSON.stringify(row), row])).values()];
    return anyOfValues([...others, last!]);
  }
  const core = query && selectBody(query);
  const item = core?.columns[index];
  if (
    item?._tag !== "ExpressionColumn" ||
    core!.columns.some((other) => other._tag !== "ExpressionColumn")
  ) {
    return undefined;
  }
  const { from } = core!;
  const scoped =
    plainCore(query!) &&
    from?._tag === "TableReference" &&
    !grouped(core!) &&
    !fromSources(from, state).inherited &&
    !fromSources(from, state).foreign
      ? scopedTable(state, fromSources(from, state).sources[0]!, from.alias, from.columnAliases)
      : undefined;
  const reads: Reads = (node) => columnRefs(resolution.readsOf(node, resolution.scopeOf(from)));
  return scoped || item.expression._tag === "CastExpression"
    ? assignedValue(item.expression, column, { reads, schema, scoped, settings })
    : undefined;
};

/**
 * `statement` with the derived table its query selects from placed in it; `SELECT *` over `VALUES`
 * inserts those rows. A query that cannot be placed stays as written.
 */
const placedInsert = (statement: Insert, state: ReplayState): Insert => {
  const { query, ...rest } = statement;
  const placed = query && placedQuery(query, namesOf(state));
  if (!placed || placed === query) {
    return statement;
  }
  return placed.body._tag === "ValuesBody"
    ? { ...rest, values: placed.body.rows }
    : { ...rest, query: placed };
};

/** The columns that a target writes only a subfield or element of (ADR 0054 Decision 5.1). */
const partlyWritten = (targets: readonly SetTarget[]): ReadonlySet<string> =>
  new Set(targets.flatMap((item) => (item.path === undefined ? [] : [item.column])));

/** Whether `node` reads the row an upsert failed to insert. */
const readsExcluded = (node: unknown) =>
  taggedNodes(node, "ColumnReference").some((reference) => reference["table"] === "excluded");

/**
 * Every column of an insert: the written ones as `insertedValue` lowers them, else `Opaque`, the
 * omitted ones their default. A column a `DO UPDATE` assigns holds either that or the updated
 * value. With `OVERRIDING USER VALUE`, PostgreSQL ignores what is supplied for identity columns.
 */
const insertAssignments = (
  statement: Insert,
  table: DatabaseTable | undefined,
  resolution: Resolution,
  every: readonly ColumnRef[],
  state: ReplayState,
  modeled: boolean,
  /** The column that a name of `excluded` is: another one through a view. */
  excludedColumn: (name: string) => string,
  /** Through a view, the view defaults that fill base columns first. */
  filled: ReadonlyMap<string, Constraint> = new Map(),
): DataFlow["assignments"] => {
  const schema = enumSchema(state.structure);
  const { onConflict, query, values } = statement;
  const core = query && plainCore(query);
  const results = core?.columns.every((item) => item._tag === "ExpressionColumn")
    ? core.columns
    : undefined;
  const names = table?.columns.map((column) => column.name) ?? [];
  const listed = statement.defaultValues
    ? []
    : (statement.columns?.map((item) => item.column) ??
      names.slice(
        0,
        values?.[0]?.length ??
          results?.length ??
          (query?.body._tag === "ValuesBody" ? query.body.rows[0]!.length : undefined),
      ));
  const inserted = (index: number): readonly ColumnRef[] => {
    if (values) {
      return values.flatMap((row) => resolution.readsOf(row[index]));
    }
    const item = results?.[index];
    return item?._tag === "ExpressionColumn"
      ? resolution.readsOf(item.expression, resolution.scopeOf(core!.from))
      : every;
  };
  const updates = assignedColumns(onConflict?.update?.assignments ?? []);
  const partlyInserted = partlyWritten(statement.columns ?? []);
  const partlyUpdated = partlyWritten(updates);
  const generated = new Set(
    table?.columns.filter((item) => constraintOf(item, "Generated")).map((item) => item.name),
  );
  const ignored = new Set(
    statement.overriding === "user"
      ? table?.columns.filter((item) => constraintOf(item, "Identity")).map((item) => item.name)
      : [],
  );
  const columns = new Set([...listed, ...names, ...updates.map((item) => item.column)]);
  // `excluded` stands for the inserted row, so reading it reads what the row came from.
  const updateReads: Reads = (node) =>
    columnRefs([
      ...resolution.readsOf(node),
      ...(readsExcluded(node) ? listed.flatMap((_, at) => inserted(at)) : []),
    ]);
  return [...columns]
    .filter((column) => !generated.has(column))
    .map((column) => {
      const index = ignored.has(column) ? -1 : listed.indexOf(column);
      const updated = updates.filter((item) => item.column === column);
      const definition = columnOf(table, column);
      /** What the targets of the column read. */
      const insertedReads = () =>
        listed.flatMap((name, at) => (name === column && !ignored.has(name) ? inserted(at) : []));
      /** What the new row holds. */
      const proposed = (): ValueExpression => {
        if (index >= 0 && partlyInserted.has(column)) {
          const paths = statement.columns!.map((item) => item.column === column && item.path);
          return opaque(
            columnRefs([...insertedReads(), ...resolution.readsOf(paths, { entries: [] })]),
          );
        }
        if (index < 0) {
          return definition
            ? defaultContent(definition, schema, state.structure.valueSettings, filled.get(column))
            : opaque();
        }
        const value =
          modeled && definition
            ? insertedValue(statement, definition, index, resolution, state, filled.get(column))
            : undefined;
        return value ?? opaque(columnRefs(inserted(index)));
      };
      if (!updated.length) {
        return { column, value: proposed() };
      }
      const partly = partlyUpdated.has(column);
      if (partly || !modeled || !definition) {
        return {
          column,
          value: opaque(
            columnRefs([
              ...insertedReads(),
              // A subfield or subscript keeps the rest of the old value.
              ...(partly ? [{ column, table: resolution.facts.target! }] : []),
              ...updated.flatMap((item) => updateReads([item.value, item.path])),
            ]),
          ),
        };
      }
      const changed = updated
        .map((item) => item.value)
        // `excluded` of the same column stores what the insert would.
        .filter(
          (value) =>
            value._tag !== "ColumnReference" ||
            value.table !== "excluded" ||
            excludedColumn(value.column) !== column,
        )
        .map(
          (value) =>
            (value._tag === "CastExpression"
              ? assignedValue(value, definition, {
                  reads: updateReads,
                  schema,
                  settings: state.structure.valueSettings,
                })
              : undefined) ?? opaque(updateReads(value)),
        );
      return { column, value: upsertValue(proposed(), changed, "unknown") };
    });
};

/** `SELECT columns FROM from`. */
const selectFrom = (columns: SelectCore["columns"], from: FromItem): Query => ({
  _tag: "Query",
  body: { _tag: "SelectCore", columns, distinct: false, from },
});

/**
 * An `INSERT` action as the `INSERT … SELECT` from the source it is. A `DEFAULT` value leaves its
 * column out. `names` are the columns of the target, in order.
 */
const mergeInsert = (
  { alias, name, schema, source }: Merge,
  { columns, overriding, values }: MergeInsert,
  names: readonly string[],
): Insert => {
  const kept = (values ?? []).flatMap((expression, at) => {
    const target = columns ? columns[at] : names[at] && { column: names[at] };
    return expression._tag === "DefaultValue" || !target ? [] : [{ expression, target }];
  });
  return {
    _tag: "Insert",
    name,
    ...(alias === undefined ? {} : { alias }),
    ...(schema === undefined ? {} : { schema }),
    ...(overriding === undefined ? {} : { overriding }),
    ...(kept.length
      ? {
          columns: kept.map(({ target }) => target),
          query: selectFrom(
            kept.map(({ expression }) => ({ _tag: "ExpressionColumn", expression })),
            source,
          ),
        }
      : { defaultValues: true }),
  };
};

/**
 * Whether a `LOCK TABLE` is the lock `generate` writes before a guard, recognized by writing it
 * again. Any other lock, such as one without a schema, is an ordinary write-none flow.
 */
const generatedLock = (statement: Statement): boolean => {
  if (statement._tag !== "LockTable") {
    return false;
  }
  const { name, schema } = statement.tables[0]!;
  const identity = { name, schema: schema ?? defaultNamespace };
  const lock = printed(lockTableSql(identity));
  return lock !== undefined && same(parsed(grammar.statement, lock), statement);
};

/**
 * The declared triggers that a write fires, by their state and the replication role at the statement
 * (ADR 0056 Decision 8.4).
 */
const firedTriggers = (
  { structure }: ReplayState,
  { columns, kind, table }: FiringWrite,
  rowsOnly: ReadonlySet<string> = new Set(),
) =>
  [...structure.triggers.values()].filter(({ definition, target }) => {
    const {
      columns: listed,
      enabled,
      events,
      level,
    } = definition as {
      readonly columns?: readonly string[];
      readonly enabled?: string;
      readonly events: readonly string[];
      readonly level?: string;
    };
    return (
      firesIn(enabled, structure.replicationRole) &&
      // A statement on a parent fires the statement triggers of the parent only, and the row
      // triggers of each table it writes (ADR 0056 Decision 4.4).
      // A partitioned table holds no row: its row triggers fire on its partitions, as clones.
      (level === "row"
        ? !isPartitioned(structure.relations.get(tableKey(table)))
        : !rowsOnly.has(tableKey(table))) &&
      tableKey(target) === tableKey(table) &&
      events.includes(kind) &&
      (kind !== "update" || !listed || listed.some((item) => columns?.includes(item)))
    );
  });

/**
 * What the declared triggers and foreign-key actions write when a statement writes (ADR 0048, D2),
 * and the triggers that fire on each table on the way. Trigger functions are not modeled: one that
 * fires writes every table. `rowsOnly` holds the tables a statement writes only because they
 * descend from the table it names: their statement triggers do not fire.
 */
const sideWrites = (
  state: ReplayState,
  writes: readonly FiringWrite[],
  rowsOnly: ReadonlySet<string> = new Set(),
): { readonly tables: DataFlow["sideWrites"]; readonly triggers: readonly CostItem[] } => {
  const { structure } = state;
  const firing = new Map<string, { readonly names: Set<string>; readonly table: TableIdentity }>();
  // TRUNCATE runs no foreign-key action, so it fires no trigger of a referencing table.
  const truncates = writes.some((write) => write.kind === "truncate");
  let triggered = false;
  const found = firedSideWrites(writes, (write) => {
    const fired = firedTriggers(state, write, rowsOnly);
    if (fired.length && (!truncates || write.kind === "truncate")) {
      triggered = true;
      const key = tableKey(write.table);
      const on = firing.get(key) ?? { names: new Set<string>(), table: write.table };
      firing.set(key, on);
      for (const { identity } of fired) {
        on.names.add(identity.name);
      }
    }
    return foreignKeyActions(structure, write).map((item) => item.write);
  });
  return {
    tables: triggered ? "every table" : found,
    triggers: [...firing.values()].map(({ names, table }) => ({
      _tag: "TriggersFire",
      table,
      triggers: [...names].toSorted(),
    })),
  };
};

/**
 * Whether a column refuses `NULL`: what a read may assume of the stored rows (`writing` false), or
 * what a new row is checked against (`writing`). A `NOT VALID` NOT NULL is not assumed of existing
 * rows but still checks new ones; a `NOT ENFORCED` one checks nothing (ADR 0056 Decision 8).
 */
const notNull = (table: DatabaseTable, column: DatabaseColumn, writing: boolean) =>
  ["Identity", "PrimaryKey"].some((kind) => constraintOf(column, kind)) ||
  column.constraints.some(
    (item) =>
      item.kind === "NotNull" &&
      item.properties["notEnforced"] !== true &&
      (writing || item.properties["notValid"] !== true),
  ) ||
  table.constraints.some(
    (item) =>
      item.kind === "PrimaryKey" &&
      (item.properties["columns"] as readonly string[]).includes(column.name),
  );

/** What the columns a flow reads may hold, and what the columns it writes accept. */
const valueDomains = (
  state: ReplayState,
  { assignments, reads, target }: Flow,
): DataFlow["domains"] => {
  const columnDomain = ({ column, table }: ColumnRef, writing: boolean) => {
    const scoped = scopedTable(state, table);
    const found = columnOf(scoped?.table, column);
    if (!found) {
      return undefined;
    }
    const type = found.dataType as unknown as DataType;
    const domain = typeDomain(type, scoped!.schema);
    // A domain's NOT NULL and CHECK constraints are enforced on writes, and not assumed of reads.
    const required = writing ? domainFit(type, scoped!.schema) : undefined;
    return {
      ...(required && required.checks.length > 0 ? { checks: required.checks } : {}),
      nullable: !(notNull(scoped!.table, found, writing) || required?.notNull),
      values: domain ? [domain] : ("anything" as const),
    };
  };
  const table = scopedTable(state, target!)?.table;
  return {
    ...(table ? { table } : {}),
    reads: (reads === "every table" ? [] : reads).flatMap((column) => {
      const found = columnDomain(column, false);
      return found
        ? [
            {
              column,
              holds: {
                null: found.nullable ? ("maybe" as const) : ("never" as const),
                values: found.values,
              },
            },
          ]
        : [];
    }),
    targets: assignments.flatMap(({ column }) => {
      const found = columnDomain({ column, table: target! }, true);
      return found ? [{ accepts: found, column }] : [];
    }),
  };
};

/** The flow of a data statement, guards apart; one per truncated table for a `TRUNCATE`. */
const unsecuredFlow = (
  authored: Exclude<DataStatement, RefreshMaterializedView>,
  state: ReplayState,
  /** The group of the flows of a `MERGE`: one per `MERGE` of a statement. */
  disjointGroup = 0,
): Flow | readonly Flow[] => {
  const resolved = resolveDataStatement(state.structure, state.temporaries, authored);
  // The lowering reads the CTEs as derived tables; what the statement reads and writes is as
  // written, unreferenced CTEs included.
  const inlined = hasWith(authored)
    ? inlinedCtes(qualified(authored, state.temporaries), undefined, carriedWrite(namesOf(state)))
    : authored;
  const resolution =
    inlined === authored
      ? resolved
      : {
          ...resolveDataStatement(state.structure, state.temporaries, inlined),
          calls: resolved.calls,
          facts: resolved.facts,
          opaque: resolved.opaque,
          sourceReads: resolved.sourceReads,
        };
  const { facts, view } = resolution;
  const through = view?._tag === "Table" ? view : undefined;
  // A write through a view is lowered as the write of its base table.
  const statement: Exclude<DataStatement, RefreshMaterializedView> = through?.statement ?? inlined;
  const unresolved =
    facts.reads === "every table" ||
    resolution.opaque ||
    callsDeclared([authored, through?.levels], state.structure);
  // The body of a function that may write is not modeled: it may write any table.
  const mayWrite = callsVolatileDeclared(resolution.calls, state.structure);
  const every = facts.reads === "every table" ? [] : columnRefs(facts.reads.columns);
  const reads: Reads = (node) => columnRefs(resolution.readsOf(node));
  // `WHERE CURRENT OF` keeps the current row of its cursor (ADR 0075 Decision 7.4).
  const cursor =
    statement._tag === "Delete" || statement._tag === "Update" ? statement.cursor : undefined;
  const cursorReads = cursor === undefined ? undefined : state.currentOf?.(cursor);
  const currentRow: RowShape | undefined =
    cursor === undefined
      ? undefined
      : cursorReads === undefined
        ? { _tag: "Opaque" }
        : {
            _tag: "Filtered",
            condition: { _tag: "OpaqueCondition", reads: columnRefs(cursorReads) },
          };
  const base = {
    _tag: "DataFlow" as const,
    assignments: [],
    mayAbort: true,
    reads: unresolved ? ("every table" as const) : columnRefs([...every, ...(cursorReads ?? [])]),
    sideWrites: mayWrite ? ("every table" as const) : [],
  };
  /** The writes that fire triggers and actions: an upsert also updates. */
  const firing = (kind: FiringWrite["kind"], targets: readonly TableIdentity[]) => {
    const assignments =
      statement._tag === "Update"
        ? statement.assignments
        : statement._tag === "Insert"
          ? statement.onConflict?.update?.assignments
          : statement._tag === "Merge" && kind === "update"
            ? mergeAssignments(statement)
            : undefined;
    const columns = assignments && assignedColumns(assignments).map((item) => item.column);
    return targets.flatMap((table): FiringWrite[] =>
      kind === "insert" && columns
        ? [
            { kind, table },
            { columns, kind: "update", table },
          ]
        : [{ kind, table, ...(columns ? { columns } : {}) }],
    );
  };
  /** A flow that writes, with the domains of what it touches. */
  const writing = (
    kind: FiringWrite["kind"],
    targets: readonly TableIdentity[],
    flow: Omit<Flow, "_tag" | "mayAbort" | "reads" | "sideWrites" | "write">,
    rowsOnly = false,
    /** Partitioned tables the statement names or empties: they hold no row, only statement triggers. */
    partitioned: readonly TableIdentity[] = [],
  ): Flow => {
    const writes = firing(kind, [...targets, ...partitioned]);
    const rows = new Set(rowsOnly ? targets.map(tableKey) : []);
    const fired = sideWrites(state, writes, rows);
    const own: Flow = {
      ...base,
      ...flow,
      ...(fired.triggers.length ? { costs: fired.triggers } : {}),
      sideWrites: mayWrite ? "every table" : fired.tables,
      write: kind,
    };
    // A BEFORE row trigger may replace what the statement writes.
    const replaced = writes.some((write) =>
      firedTriggers(state, write, rows).some(({ definition }) => {
        const { level, timing } = definition as Readonly<Record<string, unknown>>;
        return level === "row" && timing === "before";
      }),
    );
    const domains = own.target && !replaced ? valueDomains(state, own) : undefined;
    return domains ? { ...own, domains } : own;
  };
  const shaped = (rows: DataFlow["rows"]): DataFlow["rows"] =>
    unresolved ? { ...rows, shape: { _tag: "Opaque" } } : rows;
  const target = facts.target;
  // Without `ONLY`, an `UPDATE`, `DELETE` and the matched actions of a `MERGE` write each
  // descendant of the table too, one flow per table on the statement's snapshot (ADR 0056
  // Decision 4.4). The tables are distinct, so the same-rows rule does not apply between them.
  // A partitioned table holds no row: a write of it is one flow per leaf partition, the rows kept
  // by the bound of the partition (Decision 5.4). `ONLY` on it writes nothing; an insert is routed
  // to the partitions all the same.
  const relations = treeRelations(state.structure.relations, state.temporaries);
  const targetKey = target === undefined ? undefined : tableKey(target);
  const partitionedTarget = targetKey !== undefined && isPartitioned(relations.get(targetKey));
  const onlyTarget = "only" in statement && statement.only === true;
  /** The tables whose rows a write of `kind` on the target reaches, the target itself first. */
  const reaching = (kind: "delete" | "insert" | "update"): readonly TableIdentity[] =>
    target === undefined
      ? []
      : view?._tag === "Trigger"
        ? [target]
        : writtenKeys(
            relations,
            targetKey!,
            kind === "insert" ? !partitionedTarget : onlyTarget,
          ).map((key) => (key === targetKey ? target : relations.get(key)!.identity));
  const descendants: readonly TableIdentity[] =
    statement._tag === "Update" || statement._tag === "Delete" || statement._tag === "Merge"
      ? reaching("update").filter((table) => tableKey(table) !== targetKey)
      : [];
  /** The partitioned table that statement triggers fire on, with no row of its own. */
  const named: readonly TableIdentity[] =
    partitionedTarget && view?._tag !== "Trigger" ? [target!] : [];
  /**
   * `rows` of a write of `table`, as the partition it is: the rows its bound keeps, all of them
   * unknown when the statement assigns a column of the key (the rows may move, Decision 5.4).
   * `listed` are the tables the statement names, which are written as they are.
   */
  const bounded = (
    table: TableIdentity,
    rows: DataFlow["rows"],
    listed: ReadonlySet<string> = new Set(targetKey === undefined ? [] : [targetKey]),
    assigned: readonly string[] = [],
  ): DataFlow["rows"] => {
    const columns = boundColumns(relations, tableKey(table), listed);
    if (columns.length === 0) {
      return rows;
    }
    const { shape } = rows;
    if (assigned.some((column) => columns.includes(column))) {
      return { ...rows, shape: { _tag: "Opaque" } };
    }
    const bound: Condition = {
      _tag: "OpaqueCondition",
      reads: columnRefs(columns.map((column) => ({ column, table }))),
    };
    return shape._tag === "Total"
      ? { ...rows, shape: { _tag: "Filtered", condition: bound } }
      : shape._tag === "Filtered"
        ? {
            ...rows,
            shape: {
              _tag: "Filtered",
              condition: { _tag: "And", conditions: [shape.condition, bound] },
            },
          }
        : rows;
  };
  /** What a statement that writes no row does: its statement triggers on the named table fire. */
  const writingNothing = (kind: FiringWrite["kind"], on = named): Flow => {
    const fired = sideWrites(state, firing(kind, on));
    return {
      ...base,
      ...(fired.triggers.length ? { costs: fired.triggers } : {}),
      rows: { shape: { _tag: "Total" }, sources: [] },
      sideWrites: mayWrite ? "every table" : fired.tables,
      write: "none",
    };
  };
  /**
   * Whether the statement may read the written table other than as the row it writes: a subquery,
   * or a reference to it in a `FROM`, `USING` or `MERGE` source.
   */
  const rereads = (node: unknown): boolean =>
    Array.isArray(node)
      ? node.some(rereads)
      : typeof node === "object" && node !== null
        ? subqueryTags.has((node as { _tag?: string })._tag as string) ||
          ((node as { _tag?: string })._tag === "TableReference" &&
            (node as { table?: string }).table === target?.name) ||
          Object.values(node).some(rereads)
        : false;
  const mixed = (descendants.length > 0 || partitionedTarget) && rereads(statement);
  /**
   * The flow of the written table as the one of `child`: its own table, the same columns by name,
   * its own side writes. A read of the written row is a read of the row of `child`; where the
   * statement may also read the written table as a whole, both are read.
   */
  const retargeted = (node: unknown, child: TableIdentity): unknown => {
    if (Array.isArray(node)) {
      return node.map((item) => retargeted(item, child));
    }
    if (typeof node !== "object" || node === null) {
      return node;
    }
    const record = node as Record<string, unknown>;
    const ofTarget = (value: unknown) =>
      typeof value === "object" &&
      value !== null &&
      tableKey(value as TableIdentity) === tableKey(target!);
    if (record["_tag"] === "Column" && ofTarget(record["table"])) {
      return { ...record, table: child };
    }
    return Object.fromEntries(
      Object.entries(record).map(([key, value]): [string, unknown] => [
        key,
        key === "reads" && Array.isArray(value)
          ? value.flatMap((ref: { readonly table?: unknown }) =>
              ofTarget(ref.table) ? [...(mixed ? [ref] : []), { ...ref, table: child }] : [ref],
            )
          : retargeted(value, child),
      ]),
    );
  };
  /** The flows of a write of the written table and of each descendant; `others` are its other sources. */
  const writingEach = (
    kind: "delete" | "update",
    flow: Omit<Flow, "_tag" | "mayAbort" | "reads" | "sideWrites" | "write">,
    others: readonly TableIdentity[],
    /** The columns an `UPDATE` assigns. */
    assigned: readonly string[] = [],
  ): Flow[] => {
    const reached = target === undefined ? [] : reaching(kind);
    if (target === undefined) {
      return [writing(kind, [target!], flow)];
    }
    if (reached.length === 0) {
      return [writingNothing(kind)];
    }
    return reached.map((table, at) => {
      const own = tableKey(table) === targetKey;
      const moved = own ? flow : (retargeted(flow, table) as typeof flow);
      return writing(
        kind,
        [table],
        own
          ? moved
          : {
              ...moved,
              rows: bounded(
                table,
                { ...moved.rows, sources: tables([table, ...others]) },
                undefined,
                assigned,
              ),
              target: table,
            },
        !own,
        at === 0 ? named : [],
      );
    });
  };
  /** The flows of an insert: one per leaf partition of a partitioned target, whose bound keeps the rows. */
  const insertingEach = (
    flow: Omit<Flow, "_tag" | "mayAbort" | "reads" | "sideWrites" | "write">,
  ): Flow[] => {
    const reached = target === undefined ? [] : reaching("insert");
    if (target === undefined || !partitionedTarget || view?._tag === "Trigger") {
      return [writing("insert", [target!], flow)];
    }
    if (reached.length === 0) {
      return [writingNothing("insert")];
    }
    return reached.map((table, at) => {
      const moved = retargeted(flow, table) as typeof flow;
      return writing(
        "insert",
        [table],
        { ...moved, rows: bounded(table, moved.rows), target: table },
        true,
        at === 0 ? named : [],
      );
    });
  };
  const own =
    target &&
    scopedTable(
      state,
      target,
      "alias" in statement ? (statement.alias as string) : undefined,
      through?.columnAliases,
    );
  // Nothing of an unresolved statement is modeled.
  const modeled = unresolved ? undefined : own;
  /** The write of each `MERGE` action kind, in the order of their flows. */
  const mergeKinds = ({ whens }: Merge) =>
    (
      [
        ["MergeUpdate", "update"],
        ["MergeDelete", "delete"],
        ["MergeInsert", "insert"],
      ] as const
    ).flatMap(([tag, kind]) => (whens.some(({ action }) => action._tag === tag) ? [kind] : []));
  /** PostgreSQL keeps the rows of the actions of one `MERGE` apart. */
  if (view?._tag === "Trigger") {
    const flow = {
      assignments: [],
      rows: {
        shape: { _tag: "Opaque" as const },
        sources: tables(resolution.sourceReads.tables),
      },
    };
    if (statement._tag === "Merge") {
      return mergeKinds(statement).map((kind) =>
        writing(kind, [view.on], { ...flow, disjointGroup }),
      );
    }
    const kind =
      statement._tag === "CopyFrom" || statement._tag === "Insert"
        ? "insert"
        : statement._tag === "Update"
          ? "update"
          : "delete";
    return writing(kind, [view.on], flow);
  }
  /** The rows a write keeps are also those the `WHERE` of each written view keeps. */
  const viewed = (shape: RowShape): RowShape => {
    if (!through?.filters.length || (shape._tag !== "Total" && shape._tag !== "Filtered")) {
      return shape;
    }
    const conditions = [
      ...(shape._tag === "Filtered" ? [shape.condition] : []),
      ...through.filters.map(({ alias, columnAliases, condition, scope }) => {
        const read: Reads = (node) => columnRefs(resolution.readsOf(node, scope));
        return modeled
          ? loweredCondition(condition, { ...modeled, alias, columnAliases }, read)
          : { _tag: "OpaqueCondition" as const, reads: read(condition) };
      }),
    ];
    return {
      _tag: "Filtered",
      condition: conditions.length === 1 ? conditions[0]! : { _tag: "And", conditions },
    };
  };
  /**
   * What a `SET` list assigns. `sameRow` is the target when its row is the only one the values
   * read.
   */
  const setValues = (
    clauses: readonly SetClause[],
    sameRow: ScopedTable | undefined,
    read: Reads,
  ): DataFlow["assignments"] => {
    const assigned = ({ column: name, fromQuery, value }: AssignedColumn) => {
      const column = columnOf(modeled?.table, name);
      return (
        (column &&
        !fromQuery &&
        value._tag !== "DefaultValue" &&
        (sameRow || value._tag === "CastExpression")
          ? assignedValue(value, column, {
              reads: read,
              schema: modeled!.schema,
              scoped: sameRow,
              settings: state.structure.valueSettings,
            })
          : undefined) ?? opaque(read(value))
      );
    };
    const set = assignedColumns(clauses);
    const partly = partlyWritten(set);
    /** A subfield or subscript assignment writes the whole column, over its old value. */
    const rewritten = [...partly].map((column) => ({
      column,
      value: opaque(
        columnRefs([
          { column, table: target! },
          ...set
            .filter((item) => item.column === column)
            .flatMap((item) => read([item.value, item.path])),
        ]),
      ),
    }));
    return [
      ...set
        .filter((item) => !partly.has(item.column))
        .map((item) => ({ column: item.column, value: assigned(item) })),
      ...rewritten,
    ];
  };
  /** One flow per action kind (ADR 0054 Decision 5.3). */
  const mergeFlows = (merge: Merge): readonly Flow[] => {
    const { source, whens } = merge;
    const sideReads = (when: MergeWhen): Reads => {
      const scope = resolution.sidesOf(mergeSides(when));
      return (node) => columnRefs(resolution.readsOf(node, scope));
    };
    const joinReads = [
      ...reads(merge.on),
      ...(through?.filters ?? []).flatMap(({ condition, scope }) =>
        resolution.readsOf(condition, scope),
      ),
    ];
    /** Which rows the join and the `AND` conditions of `clauses` choose. */
    const chosen = (clauses: readonly MergeWhen[]): Condition => ({
      _tag: "OpaqueCondition",
      reads: columnRefs([
        ...joinReads,
        ...clauses.flatMap((when) => (when.condition ? sideReads(when)(when.condition) : [])),
      ]),
    });
    const sources = fromSources(source, state).sources;
    // A target row matches at most one source row, or PostgreSQL aborts.
    const matched = (): DataFlow["rows"] =>
      shaped({
        shape: viewed({ _tag: "Filtered", condition: chosen(whens) }),
        sources: tables([target!, ...sources]),
      });
    const updates = whens.flatMap((when) => {
      const { action } = when;
      if (action._tag !== "MergeUpdate") {
        return [];
      }
      const sameRow = mergeSides(when) === "target" ? modeled : undefined;
      return [
        {
          set: setValues(action.assignments, sameRow, sideReads(when)),
          when: chosen([when]),
        },
      ];
    });
    const inserts = whens.flatMap((when) =>
      when.action._tag === "MergeInsert" ? [{ action: when.action, when }] : [],
    );
    const updateFlow = (): Flow[] => {
      const columns = [...new Set(updates.flatMap(({ set }) => set.map((item) => item.column)))];
      return writingEach(
        "update",
        {
          assignments: columns.map((column) => ({
            column,
            value: {
              _tag: "Case",
              branches: updates.flatMap(({ set, when }) =>
                set
                  .filter((item) => item.column === column)
                  // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
                  .map((item) => ({ then: item.value, when })),
              ),
              else: { _tag: "Column", column, table: target! },
            },
          })),
          ...(own
            ? { defaults: columnDefaults(own.table, own.schema, state.structure.valueSettings) }
            : {}),
          disjointGroup,
          rows: matched(),
          target: target!,
        },
        sources,
        columns,
      );
    };
    const insertFlow = (): Flow[] => {
      const names = own?.table.columns.map((column) => column.name) ?? [];
      const branches = inserts.map(({ action, when }) => ({
        assignments: insertAssignments(
          placedInsert(mergeInsert(merge, action, names), state),
          own?.table,
          resolution,
          [],
          state,
          !unresolved,
          (name) => name,
          through?.defaults,
        ),
        when: chosen([when]),
      }));
      const rows = queryRows(selectFrom([{ _tag: "AllColumns" }], source), resolution, state);
      const { shape } = rows;
      return insertingEach({
        assignments: [
          ...new Set(branches.flatMap(({ assignments }) => assignments.map((item) => item.column))),
        ].map((column) => {
          const definition = columnOf(own?.table, column);
          // A branch that does not list the column stores its default, as `insertAssignments` does.
          const values = branches.map(({ assignments, when }) => ({
            value:
              assignments.find((item) => item.column === column)?.value ??
              (definition
                ? defaultContent(
                    definition,
                    enumSchema(state.structure),
                    state.structure.valueSettings,
                    through?.defaults.get(column),
                  )
                : opaque()),
            when,
          }));
          const last = values.at(-1)!.value;
          return {
            column,
            value: values.every(({ value }) => same(value, last))
              ? last
              : {
                  _tag: "Case",
                  branches: values
                    .slice(0, -1)
                    // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
                    .map(({ value, when }) => ({ then: value, when })),
                  else: last,
                },
          };
        }),
        disjointGroup,
        rows: shaped({
          ...rows,
          shape:
            shape._tag === "Total"
              ? { _tag: "Filtered", condition: chosen(whens) }
              : shape._tag === "Filtered"
                ? {
                    _tag: "Filtered",
                    condition: { _tag: "And", conditions: [shape.condition, chosen(whens)] },
                  }
                : shape,
        }),
        target: target!,
      });
    };
    return mergeKinds(merge).flatMap((kind) =>
      kind === "update"
        ? updateFlow()
        : kind === "insert"
          ? insertFlow()
          : writingEach(
              "delete",
              {
                assignments: [],
                disjointGroup,
                rows: matched(),
                target: target!,
              },
              sources,
            ),
    );
  };
  switch (statement._tag) {
    case "Merge": {
      return mergeFlows(statement);
    }
    // Its sources are the relations it locks, whatever the mode.
    case "LockTable": {
      const locked = lockedRelations(state.structure, state.temporaries, statement);
      const costs = lockCosts(locked, statement.mode);
      return {
        ...base,
        ...(costs.length > 0 ? { costs } : {}),
        rows: { shape: { _tag: "Total" }, sources: locked },
        write: "none",
      };
    }
    case "QueryStatement": {
      return {
        ...base,
        rows: shaped(queryRows(statement.query, resolution, state)),
        write: "none",
      };
    }
    case "Truncate": {
      // A refused statement names no set: the replay then fails and drops the flows.
      const truncated = facts.writes === "every table" ? [target!] : facts.writes.tables;
      // A partitioned table holds no row: it is emptied through its leaf partitions, the rows its
      // bound keeps, and fires its statement triggers once.
      const listed = new Set(
        statement.tables.map((item) =>
          tableKey(
            identityOf(state.temporaries, {
              ...(item.schema === undefined ? {} : { schema: item.schema }),
              table: item.name,
            }),
          ),
        ),
      );
      const holders = truncated.filter((table) => isPartitioned(relations.get(tableKey(table))));
      const leaves = truncated.filter((table) => !isPartitioned(relations.get(tableKey(table))));
      if (leaves.length === 0) {
        return holders.length === 0 ? [] : [writingNothing("truncate", holders)];
      }
      return leaves.map((table, at) =>
        writing(
          "truncate",
          [table],
          {
            assignments: [],
            rows: bounded(table, shaped({ shape: { _tag: "Total" }, sources: [table] }), listed),
            target: table,
          },
          false,
          at === 0 ? holders : [],
        ),
      );
    }
    case "Delete": {
      const item = statement.using;
      const { sources } = fromSources(item, state);
      return writingEach(
        "delete",
        {
          assignments: [],
          rows: shaped({
            shape: opaqueSource(item, namesOf(state), descendsIn(state))
              ? { _tag: "Opaque" }
              : item
                ? { _tag: "MayMultiply" }
                : (currentRow ?? viewed(filtered(statement.where, reads, modeled))),
            sources: tables([target!, ...sources]),
          }),
          target: target!,
        },
        sources,
      );
    }
    case "Update": {
      const { from, where } = statement;
      const { sources } = fromSources(from, state);
      /** The condition of an UPDATE … FROM that matches each updated row at most once. */
      const keyed = (): RowShape | undefined => {
        if (!modeled || !from) {
          return undefined;
        }
        // A derived table that is the whole FROM matches as its query placed there does.
        const placed =
          from._tag === "DerivedTable" ? placedSource(from, namesOf(state)) : undefined;
        let item: FromItem | undefined = from;
        let condition = where;
        let inner: readonly ColumnRef[] = [];
        if (from._tag === "DerivedTable") {
          if (placed?._tag !== "Select") {
            return undefined;
          }
          const exposed = where && placed.columns();
          const outer = exposed && substituted(where, exposed, from.alias, "kept");
          if (where && !outer) {
            return undefined;
          }
          item = placed.core.from;
          condition = conjunction(placed.where, outer);
          inner = resolution.readsOf(placed.where, resolution.scopeOf(item));
        }
        const matches =
          condition !== undefined &&
          item !== undefined &&
          matchesOnce(
            condition,
            modeled,
            resolution.scopeOf(item).from as FromItem,
            (reference) => {
              const identity = identityOf(state.temporaries, reference);
              const found = scopedTable(state, identity);
              const indexes = state.structure.tableIndexes.get(tableKey(identity)) ?? [];
              return found && { ...found, indexes };
            },
          );
        return matches
          ? {
              _tag: "Filtered",
              condition: {
                _tag: "OpaqueCondition",
                reads: columnRefs([...reads(where), ...inner]),
              },
            }
          : undefined;
      };
      // Values of an UPDATE … FROM are not modeled, except a top-level explicit cast, which is
      // lowered with no row in scope (ADR 0048 Decision 7).
      const sameRow = from === undefined ? modeled : undefined;
      return writingEach(
        "update",
        {
          assignments: setValues(statement.assignments, sameRow, reads),
          ...(own
            ? { defaults: columnDefaults(own.table, own.schema, state.structure.valueSettings) }
            : {}),
          rows: shaped({
            shape: opaqueSource(from, namesOf(state), descendsIn(state))
              ? { _tag: "Opaque" }
              : viewed(
                  from === undefined
                    ? (currentRow ?? filtered(where, reads, modeled))
                    : (keyed() ?? { _tag: "MayMultiply" }),
                ),
            sources: tables([target!, ...sources]),
          }),
          target: target!,
        },
        sources,
        assignedColumns(statement.assignments).map((item) => item.column),
      );
    }
    // The insert of the listed columns, or of those that are not generated (ADR 0075 Decision 8.2).
    case "CopyFrom": {
      const columns =
        statement.columns ??
        own?.table.columns
          .filter((column) => !constraintOf(column, "Generated"))
          .map((column) => column.name) ??
        [];
      return insertingEach({
        assignments: insertAssignments(
          copyInsert(statement, columns),
          own?.table,
          resolution,
          [],
          state,
          !unresolved,
          (name) => name,
        ),
        rows: { shape: { _tag: "Opaque" }, sources: [] },
        target: target!,
      });
    }
    case "Insert": {
      const inserted = placedInsert(statement, state);
      const rows: DataFlow["rows"] = inserted.query
        ? queryRows(inserted.query, resolution, state)
        : { shape: { _tag: "Total" }, sources: [] };
      return insertingEach({
        assignments: insertAssignments(
          inserted,
          own?.table,
          resolution,
          facts.reads === "every table" ? [] : columnRefs(resolution.sourceReads.columns),
          state,
          !unresolved,
          through?.baseName ?? ((name) => name),
          through?.defaults,
        ),
        // Conflicting rows are skipped or updated instead.
        rows: shaped(statement.onConflict ? { ...rows, shape: { _tag: "Opaque" } } : rows),
        target: target!,
      });
    }
  }
};

/**
 * The flows of `flow` with the rows of the tables that have row security filtered (ADR 0061
 * Decision 12.2): by an `OpaqueCondition` over the reads of the policies, none when no policy
 * applies (default deny). The matched rows of an `UPDATE` and `DELETE` follow the policies of
 * their command; every other read, those of `SELECT`. `TRUNCATE` is not filtered.
 */
const secured = (flow: Flow, rowSecurity: ReadonlyMap<string, RowSecurity>): Flow => {
  if (flow.write === "truncate") {
    return flow;
  }
  const matching = flow.write === "update" || flow.write === "delete";
  const found = flow.rows.sources.flatMap((source) => {
    const info = rowSecurity.get(tableKey(source));
    if (info === undefined) {
      return [];
    }
    const matched =
      matching && flow.target !== undefined && tableKey(flow.target) === tableKey(source);
    return [matched ? info.matched : info.select];
  });
  if (found.length === 0) {
    return flow;
  }
  const condition: Condition = { _tag: "OpaqueCondition", reads: columnRefs(found.flat()) };
  const { shape } = flow.rows;
  const next: RowShape =
    shape._tag === "Total"
      ? { _tag: "Filtered", condition }
      : shape._tag === "Filtered"
        ? { _tag: "Filtered", condition: { _tag: "And", conditions: [shape.condition, condition] } }
        : shape._tag === "MayMultiply" && matching
          ? // The update question of a row that may be matched more than once stays.
            shape
          : { _tag: "Opaque" };
  return { ...flow, rows: { ...flow.rows, shape: next } };
};

/** The flows of a data statement, the rows of tables with row security filtered. */
const dataFlow = (
  authored: Exclude<DataStatement, RefreshMaterializedView>,
  state: ReplayState,
  disjointGroup = 0,
): Flow | readonly Flow[] => {
  const flows = unsecuredFlow(authored, state, disjointGroup);
  // Schemas without row security keep their flows as they are.
  if (![...state.structure.relations.values()].some(hasRowSecurity)) {
    return flows;
  }
  const { rowSecurity } = resolveDataStatement(state.structure, state.temporaries, authored);
  if (rowSecurity.size === 0) {
    return flows;
  }
  return Array.isArray(flows)
    ? (flows as readonly Flow[]).map((flow) => secured(flow, rowSecurity))
    : secured(flows as Flow, rowSecurity);
};

/**
 * The flows of `REFRESH MATERIALIZED VIEW` (ADR 0061 Decision 5.4): the view is truncated, then,
 * unless `WITH NO DATA`, filled from its stored query. The rows and values are opaque over what
 * the query reads: the view holds no authored data. The statement may abort, as a unique index of
 * the view may refuse its rows. The calls of the query are the statement's (Decision 8.2).
 */
const refreshFlows = (statement: RefreshMaterializedView, state: ReplayState): readonly Flow[] => {
  const resolution = resolveDataStatement(state.structure, state.temporaries, statement);
  const { facts } = resolution;
  const view = relationIdentity(statement.schema, statement.name);
  // A refused statement names no set: the replay then fails and drops the flows.
  const found = state.structure.views.get(tableKey(view));
  const unresolved =
    facts.reads === "every table" ||
    resolution.opaque ||
    callsDeclared(resolution.calls, state.structure);
  const mayWrite = callsVolatileDeclared(resolution.calls, state.structure);
  const lock = refreshLock(view, statement.concurrently === true);
  const base = {
    _tag: "DataFlow" as const,
    assignments: [],
    mayAbort: true,
    sideWrites: mayWrite ? ("every table" as const) : [],
    target: found?.identity ?? view,
  };
  const emptied: Flow = {
    ...base,
    costs: lock,
    reads: [],
    rows: { shape: { _tag: "Total" }, sources: [view] },
    // The calls run with the query, after the view is emptied.
    sideWrites: [],
    write: "truncate",
  };
  if (statement.withData === false) {
    return [emptied];
  }
  const reads = unresolved ? [] : columnRefs(resolution.sourceReads.columns);
  const output = columnsOf(state.structure)(view.schema!, view.name) ?? [];
  return [
    emptied,
    {
      ...base,
      assignments: output.map((column) => ({ column, value: opaque(reads) })),
      reads: unresolved ? "every table" : reads,
      // The query's tables are read, not copied: a materialized view holds no authored data, so no
      // source is named and finalize asks nothing (core asks about the rows copied from a source).
      rows: { shape: { _tag: "Opaque" }, sources: [] },
      write: "insert",
    },
  ];
};

/** A flow whose rows and values cannot be known: opaque over what they read. */
const opaqueFlow = (flow: Flow): Flow => ({
  ...flow,
  assignments: flow.assignments.map((assignment) => ({
    ...assignment,
    value: opaque(columnRefs(valueReads(assignment.value))),
  })),
  rows: { ...flow.rows, shape: { _tag: "Opaque" } },
});

/**
 * The flows of the queries of a rule rewrite (ADR 0061 Decision 11.4), in PostgreSQL's order, all on
 * the statement's snapshot. A query that reads a table an earlier one writes, or that could not be
 * built exactly, gets opaque rows and values.
 */
const rewrittenFlows = (
  queries: readonly RewrittenQuery[],
  state: ReplayState,
  /**
   * Whether the statement has a `WHERE CURRENT OF`: PostgreSQL adds it to each action, whose rows
   * and values are then not known.
   */
  currentOf = false,
): readonly Flow[] => {
  const written = new Set<string>();
  let everything = false;
  return queries.flatMap(({ opaque: inexact, statement }) => {
    const { facts } = resolveDataStatement(state.structure, state.temporaries, statement);
    const late =
      (everything || written.size > 0) &&
      (everything ||
        facts.reads === "every table" ||
        facts.reads.tables.some((table) => written.has(tableKey(table))));
    const flows = [dataFlow(statement, state)].flat();
    for (const flow of flows) {
      if (flow.write !== "none" && flow.target !== undefined) {
        written.add(tableKey(flow.target));
      }
      if (flow.sideWrites === "every table") {
        everything = true;
      } else {
        flow.sideWrites.forEach((table) => written.add(tableKey(table)));
      }
    }
    if (facts.writes === "every table") {
      everything = true;
    } else {
      facts.writes.tables.forEach((table) => written.add(tableKey(table)));
    }
    const action = currentOf && !("cursor" in statement && statement.cursor !== undefined);
    return late || action || inexact === true ? flows.map(opaqueFlow) : flows;
  });
};

/**
 * The flows of a data statement: those of its data-modifying CTEs first, all on the statement's
 * snapshot, then its own; or those of the queries its rules rewrite it into.
 */
const writeFlows = (statement: DataStatement, state: ReplayState): readonly Flow[] => {
  if (statement._tag === "RefreshMaterializedView") {
    return refreshFlows(statement, state);
  }
  const rewrite =
    statement._tag === "Delete" || statement._tag === "Insert" || statement._tag === "Update"
      ? ruleRewrite(state.structure, qualified(statement, state.temporaries))
      : undefined;
  // A refused rewrite fails the replay, which drops the flows.
  const inParts = partsRewrite(state.structure, state.temporaries, statement);
  const replaced = inParts?._tag === "Rewritten" ? inParts : undefined;
  const holder: WithClause =
    statement._tag === "QueryStatement" ? statement.query : "with" in statement ? statement : {};
  const ctes = holder.with ?? [];
  const parts = ctes.flatMap((cte, at): readonly Flow[] => {
    if (!isCteWrite(cte.query)) {
      return [];
    }
    const rewrittenPart = replaced?.parts.get(at);
    if (rewrittenPart !== undefined) {
      return rewrittenFlows(rewrittenPart, state, "cursor" in cte.query);
    }
    const visible = partCtes(holder, cte, at);
    return [
      dataFlow(
        {
          ...cte.query,
          ...(visible.length === 0
            ? {}
            : {
                ...(holder.recursive ? { recursive: true as const } : {}),
                with: [...visible, ...(cte.query.with ?? [])],
              }),
        },
        state,
        at,
      ),
    ].flat();
  });
  const own: readonly Flow[] =
    rewrite?._tag === "Rewritten"
      ? rewrittenFlows(rewrite.queries, state, "cursor" in statement)
      : [dataFlow(statement, state, ctes.length)].flat();
  // A part a rule replaced answers with the `RETURNING` of the rule's action, which the statement
  // reads as written: what the statement does with those rows is not known.
  return [...parts, ...(replaced?.returning === true ? own.map(opaqueFlow) : own)];
};

export const flowLowering = (statements: readonly Statement[]) => {
  const cursors = cursorsOf(statements);
  /**
   * The flows of the cursors whose query may write, by the position of their `DECLARE`:
   * PostgreSQL runs it again at each `FETCH` and `MOVE`, and to its end at the `COMMIT` that
   * keeps the cursor (ADR 0075 Decision 7.3).
   */
  const cursorWrites = new Map<number, readonly DataFlow[]>();
  /** What each cursor's query reads, by the position of its `DECLARE`; absent when not known. */
  const cursorReads = new Map<number, readonly ColumnRef[]>();
  /** The writes of the cursor declared at `declared`, as the statement at `location` gives them. */
  const rerun = (declared: number, location: ReturnType<typeof statementLocation>) =>
    (cursorWrites.get(declared) ?? []).map((flow) => ({ ...flow, ...location }));

  /** The type change a guard precedes: the next retype of the column in its document. */
  const retype = (position: number, key: string, column: string, state: ReplayState) => {
    const { document: own } = statementLocation(statements, position);
    for (let at = position + 1; at < statements.length; at += 1) {
      if (statementLocation(statements, at).document !== own) {
        break;
      }
      const statement = statementAt(statements, at);
      // Not walked yet: a name without schema is read from the path there, not from `public`.
      const elsewhere = (item: AlterTable) =>
        item.schema === undefined &&
        searchPathsOf(statements, transactionsOf(statements))?.[at] !== undefined;
      if (
        statement._tag === "AlterTable" &&
        tableKey(relationIdentity(statement.schema, statement.table)) === key &&
        !elsewhere(statement)
      ) {
        const order = statement.actions.findIndex(
          (action) => action._tag === "AlterColumnType" && action.column === column,
        );
        if (order !== -1) {
          return (state.resolve(statement) as AlterTable).actions[order] as AlterTableColumnType;
        }
      }
    }
    return undefined;
  };

  /** The subject of a generated guard, recognized by writing it again. */
  const guardOf = (
    statement: Statement,
    position: number,
    state: ReplayState,
  ): DataFlow["guard"] => {
    if (
      statement._tag !== "Insert" ||
      statement.schema !== temporarySchema ||
      statement.name !== guardName
    ) {
      return undefined;
    }
    const core = statement.query?.body;
    if (core?._tag !== "SelectCore" || core.from?._tag !== "TableReference") {
      return undefined;
    }
    const { schema, table: name } = core.from;
    const key = tableKey(relationIdentity(schema, name));
    const table = state.structure.relations.get(key);
    if (!table || schema === undefined) {
      return undefined;
    }
    const written = (source: string | undefined) =>
      source !== undefined && same(parsed(grammar.statement, source), statement);
    const column = taggedNodes(core.where, "ColumnReference")[0]?.["column"] as string | undefined;
    if (written(printed(dropGuardInsert(table.identity, column)))) {
      return {
        kind: "drop",
        table: table.identity,
        ...(column === undefined ? {} : { column }),
      };
    }
    const before = column === undefined ? undefined : columnOf(table, column);
    const action = before && retype(position, key, before.name, state);
    const dataType = action && dataTypeOf(action.type);
    if (!before || !dataType) {
      return undefined;
    }
    const conversion = typeConversion(
      changeOf(state, table, before, {
        ...before,
        dataType: dataType as unknown as DatabaseColumn["dataType"],
      }),
    );
    if (!conversion) {
      return undefined;
    }
    const label = `${table.identity.schema}.${table.identity.name}.${before.name}`;
    const { guards } = typeChangeAction(conversion, label, {
      failure: { action: "accept_failure" },
      loss: "guard",
    } as Parameters<typeof typeChangeAction>[2]);
    return guards.some((guard) =>
      written(printed(typeChangeGuardInsert(table.identity, before.name, label, guard))),
    )
      ? { column: before.name, kind: "type_change", table: table.identity }
      : undefined;
  };

  /**
   * The tables that a statement without a content step alters, or whose sequences it alters or
   * copies (ADR 0050 encoding i (7)).
   */
  const touched = (statement: Statement, { structure }: ReplayState): TableIdentity[] => {
    const ownerOf = ({ name, schema }: { readonly name: string; readonly schema?: string }) => {
      const key = tableKey(relationIdentity(schema, name));
      const owner =
        structure.sequences.get(key)?.owner?.table ??
        identitySequenceOf(structure.relations.values(), key)?.table;
      return owner ? [owner] : [];
    };
    switch (statement._tag) {
      case "AlterTable": {
        const key = tableKey(relationIdentity(statement.schema, statement.table));
        const table = structure.relations.get(key);
        return table ? [table.identity] : [];
      }
      case "AlterSequenceOptions": {
        const owned = statement.options.find((option) => option._tag === "OwnedBy");
        if (owned === undefined) {
          return [];
        }
        const { owner } = owned;
        const named = owner === "NONE" ? [] : [relationIdentity(owner.schema, owner.table)];
        return [...ownerOf(statement), ...named];
      }
      case "AlterSequenceRename":
      case "AlterSequenceSetPersistence":
      case "AlterSequenceSetSchema": {
        return ownerOf(statement);
      }
      case "SequencePositionCopy": {
        return [...ownerOf(statement.target), ...ownerOf(statement.source)];
      }
      default: {
        return [];
      }
    }
  };

  /**
   * Reads `statement` before it applies; the returned function gives its flows once it applied.
   */
  return (
    position: number,
    statement: Statement,
    state: ReplayState,
  ): (() => StatementFlow | readonly StatementFlow[]) => {
    const location = statementLocation(statements, position);
    // A lock changes no content inside the transaction (ADR 0048 Decision 3), and sequence
    // positions are not modeled (ADR 0047 Decision 6 (j)).
    if (statement._tag === "SequencePositionCopy") {
      const touches = touched(statement, state);
      return () => ({
        _tag: "StructureFlow",
        steps: [],
        ...(touches.length ? { touches } : {}),
        ...location,
      });
    }
    if (statement._tag === "LockTable" && generatedLock(statementAt(statements, position))) {
      const costs = lockCosts(
        lockedRelations(state.structure, state.temporaries, statement),
        statement.mode,
      );
      return () => ({ _tag: "StructureFlow", costs, steps: [], ...location });
    }
    switch (statement._tag) {
      case "CopyFrom":
      case "Delete":
      case "Insert":
      case "LockTable":
      case "Merge":
      case "QueryStatement":
      case "RefreshMaterializedView":
      case "Truncate":
      case "Update": {
        const guard = guardOf(statementAt(statements, position), position, state);
        const guarded: Pick<DataFlow, "costs" | "guard"> = guard
          ? { costs: [{ _tag: "Scan", reason: "guard", table: guard.table! }], guard }
          : {};
        const currentOf = (name: string) => {
          const declared = cursors[position]?.currentOf?.get(name)?.cursor;
          return declared === undefined ? undefined : cursorReads.get(declared);
        };
        const flows = writeFlows(statement, { ...state, currentOf }).map((flow) => ({
          ...flow,
          ...guarded,
          ...location,
        }));
        return () => flows;
      }
      case "DeclareCursor": {
        const flows = writeFlows(cursorQuery(statement), state).map((flow) => ({
          ...flow,
          ...location,
        }));
        if (flows.every((flow) => flow.reads !== "every table")) {
          cursorReads.set(
            position,
            flows.flatMap((flow) => flow.reads as readonly ColumnRef[]),
          );
        }
        cursorWrites.set(
          position,
          flows.flatMap(({ costs: _, ...flow }) =>
            flow.sideWrites === "every table" ? [flow] : [],
          ),
        );
        return () => flows;
      }
      // `EXPLAIN` runs nothing but the arguments of the `EXECUTE` it explains.
      case "Explain": {
        const args = state.structure.executeArguments;
        const flows =
          args && callsVolatileDeclared(args, state.structure)
            ? writeFlows({ _tag: "QueryStatement", query: argumentsQuery(args) }, state).map(
                (flow) => ({ ...flow, ...location }),
              )
            : [];
        return () => (flows.length > 0 ? flows : { _tag: "StructureFlow", steps: [], ...location });
      }
      case "Fetch": {
        const declared = cursors[position]?.cursor;
        const again = declared === undefined ? [] : rerun(declared, location);
        return () => (again.length > 0 ? again : { _tag: "StructureFlow", steps: [], ...location });
      }
      case "CreateTableAs": {
        // `EXECUTE` is replaced by the prepared query before replay.
        const query = statement.query as Query;
        // The query runs before the table exists: its names resolve without the new table.
        const source = qualified(query, state.temporaries);
        const target =
          statement.persistence === "TEMP" || statement.persistence === "TEMPORARY"
            ? { name: statement.name, schema: temporarySchema }
            : relationIdentity(statement.schema, statement.name);
        const steps = structureSteps(statement, statementAt(statements, position), state);
        return () => {
          const own = steps();
          const structural: StatementFlow = {
            _tag: "StructureFlow",
            steps: own,
            ...location,
          };
          // A table that existed is not created, and its query does not run.
          const args = state.structure.executeArguments;
          // Without data the query does not run; the arguments of an `EXECUTE` still do.
          const run: DataStatement | undefined = !own.length
            ? undefined
            : statement.noData !== true
              ? createTableInsert(target, source)
              : args && callsVolatileDeclared(args, state.structure)
                ? { _tag: "QueryStatement", query: argumentsQuery(args) }
                : undefined;
          if (run === undefined) {
            return structural;
          }
          const written = writeFlows(run, state);
          return [structural, ...written.map((flow) => ({ ...flow, ...location }))];
        };
      }
      default: {
        const steps = structureSteps(statement, statementAt(statements, position), state);
        // `DROP OWNED` locks as `DROP TABLE` of the tables it takes does.
        const costs = structureCosts(
          statement._tag === "DropOwned"
            ? {
                _tag: "DropTable",
                ...(statement.cascade === true ? { cascade: true as const } : {}),
                tables: steps().flatMap((step) =>
                  step._tag === "TableDropped"
                    ? [{ name: step.table.name, schema: step.table.schema! }]
                    : [],
                ),
              }
            : statement,
          state.structure,
          state.temporaries,
        );
        const touches = touched(statement, state);
        // `COMMIT` empties the `ON COMMIT DELETE ROWS` tables (ADR 0056 Decision 2.7).
        const emptied: readonly DataStatement[] =
          statement._tag === "Commit"
            ? [...state.temporaries]
                .filter(([, item]) => item.onCommit === "DELETE ROWS")
                .map(([name]): DataStatement => ({
                  _tag: "Truncate",
                  tables: [{ name, schema: temporarySchema }],
                }))
            : [];
        // PostgreSQL runs the kept cursors to their end before it empties the tables.
        const truncating = [
          ...(cursors[position]?.kept ?? []).flatMap((declared) => rerun(declared, location)),
          ...emptied.flatMap((item) => writeFlows(item, state)),
        ];
        return () => {
          const own = steps();
          const found = costs(own);
          const structural: StatementFlow = {
            _tag: "StructureFlow",
            ...(found.length ? { costs: found } : {}),
            steps: own,
            ...(!own.length && touches.length ? { touches } : {}),
            ...location,
          };
          return truncating.length
            ? [structural, ...truncating.map((flow) => ({ ...flow, ...location }))]
            : structural;
        };
      }
    }
  };
};
