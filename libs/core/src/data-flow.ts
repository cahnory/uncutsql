/**
 * The data flow model (ADR 0048): what a migration's statements do to values and rows. Dialects
 * derive it from their replay; core reads only these values, never SQL text.
 */
import type { MigrationDecision, TypeChangeDecision } from "./decisions.ts";
import type { TypeChange, TypeChangeClassification, TypeChangeSupport } from "./dialect.ts";
import type { DiffDiagnostic } from "./diff.ts";
import { schemaValueEqual, tableKey } from "./model.ts";
import type {
  DatabaseColumn,
  DatabaseSchema,
  DatabaseTable,
  SchemaValue,
  TableIdentity,
} from "./model.ts";
import type { SemanticValueDomain } from "./semantic.ts";
import type { ColumnDomain, ValueDomain } from "./value-domain.ts";
import { isRecord, uniqueSorted } from "./values.ts";

/** A column by its names at the statement. */
export interface ColumnRef {
  readonly column: string;
  readonly table: TableIdentity;
}

export type ValueExpression =
  | (ColumnRef & {
      readonly _tag: "Column";
      /**
       * Which state of the column the statement reads (ADR 0048 Decision 4, ADR 0065 Decision 3.5).
       * Absent: the state before the statement, and the only spelling of it: a dialect never emits
       * 0. `n`, at least 1: the value the column holds after the first `n` assignments to it in this
       * flow, counted in `assignments` order, so `n` never exceeds the assignments to the column that
       * precede the reading one, and that order is meaningful in a flow that has a version. It names
       * a value of the same row of a single-table `UPDATE` only. Core reads a version that no
       * preceding assignment backs as `Opaque`, never as the value before the statement.
       * `Opaque.reads` and `OpaqueCondition.reads` have no version: they name columns before the
       * statement, those an assigned value was computed from.
       */
      readonly version?: number;
    })
  | {
      readonly _tag: "Literal";
      /**
       * Set by the dialect when the column would store another value than the one written; both are
       * printed as the refusal shows them. `checkDataFlows` refuses such an assignment.
       */
      readonly altered?: { readonly stored: string; readonly written: string };
      /** Exactly this value, in the type the dialect states it in. Absent: no fit is proven. */
      readonly domain?: SemanticValueDomain;
      readonly value: SchemaValue;
    }
  | { readonly _tag: "Null" }
  | {
      readonly _tag: "Convert";
      /** The domain of the target type. Absent: the conversion may produce any value. */
      readonly domain?: SemanticValueDomain;
      readonly failure: "error" | "null" | "garbage";
      /** Printed as `TypeChangeSupport.displayTypes` prints types, like `to`. */
      readonly from: string;
      readonly kind: "explicit" | "guarded" | "implicit";
      readonly mayError: boolean;
      readonly to: string;
      readonly value: ValueExpression;
    }
  | {
      readonly _tag: "Call";
      readonly args: readonly ValueExpression[];
      /** A neutral name (`substr`, `lower`, `concat` for `||`…); other functions are `Opaque`. */
      readonly function: string;
      readonly mayError: boolean;
      readonly volatile: boolean;
    }
  | {
      readonly _tag: "Case";
      readonly branches: readonly { readonly then: ValueExpression; readonly when: Condition }[];
      readonly else: ValueExpression;
    }
  /** Anything not modeled: reads the listed columns and may produce any value. */
  | { readonly _tag: "Opaque"; readonly reads: readonly ColumnRef[] };

export type Condition =
  | { readonly _tag: "IsNull"; readonly negated: boolean; readonly value: ValueExpression }
  | {
      readonly _tag: "Compare";
      readonly left: ValueExpression;
      readonly op: "=" | "!=" | "<" | "<=" | ">" | ">=";
      readonly right: ValueExpression;
    }
  | { readonly _tag: "And" | "Or"; readonly conditions: readonly Condition[] }
  | { readonly _tag: "Not"; readonly condition: Condition }
  | { readonly _tag: "OpaqueCondition"; readonly reads: readonly ColumnRef[] };

export type RowShape =
  | { readonly _tag: "Total" }
  | { readonly _tag: "Filtered"; readonly condition: Condition }
  | { readonly _tag: "MayMultiply" }
  | { readonly _tag: "Opaque" };

/**
 * What a statement costs when it runs, as a shape and never a number (ADR 0049 Decision 7). Tables
 * are named as at the statement. Only `costPreview` reads these.
 */
export type CostItem =
  /** Every row of `table` is written anew and its indexes rebuilt. */
  | { readonly _tag: "Rewrite"; readonly table: TableIdentity }
  /** A validation scan. */
  | {
      readonly _tag: "Scan";
      readonly reason: "guard" | "not null" | "check" | "unique" | "foreign key";
      readonly table: TableIdentity;
    }
  | { readonly _tag: "IndexBuild"; readonly index: string; readonly table: TableIdentity }
  /** A lock held until commit, or until its statement ends when `held` is `"statement"`. */
  | {
      readonly _tag: "Lock";
      readonly blocks: "reads and writes" | "writes";
      /** `"statement"`: the lock ends with its statement. Absent: it is held until commit. */
      readonly held?: "statement";
      /** The dialect's name for the lock mode. */
      readonly mode: string;
      /** Absent: the whole database. */
      readonly table?: TableIdentity;
    }
  /** The declared triggers a data statement fires on `table`. */
  | {
      readonly _tag: "TriggersFire";
      readonly table: TableIdentity;
      readonly triggers: readonly string[];
    };

interface FlowLocation {
  /** Index of the document in a combined schema, as in `DiffDiagnostic`. */
  readonly document?: number;
  readonly statement: number;
}

interface FlowBase extends FlowLocation {
  /** Set by the dialect from its replay state; composition and the checks ignore it. */
  readonly costs?: readonly CostItem[];
}

/** What one data statement does. */
export interface DataFlow extends FlowBase {
  readonly _tag: "DataFlow";
  /** An `insert` lists every target column; omitted ones are assigned their default. */
  readonly assignments: readonly { readonly column: string; readonly value: ValueExpression }[];
  /**
   * On an `update`, the target's column defaults at the statement, lowered as for an omitted
   * `INSERT` column. A column without an entry has no default to compare with.
   */
  readonly defaults?: readonly { readonly column: string; readonly value: ValueExpression }[];
  /**
   * Flows of one statement with the same `disjointGroup` write rows the engine keeps apart (the
   * actions of one MERGE); the same-table rule does not apply between them. The dialect sets it;
   * absent means no such guarantee.
   */
  readonly disjointGroup?: number;
  /** What the fit verdicts compare, at the statement. Absent: no verdict for the flow. */
  readonly domains?: {
    /** The values each column the flow reads may hold. */
    readonly reads: readonly { readonly column: ColumnRef; readonly holds: ValueDomain }[];
    /** The target as at the statement, for the fit guard hook. */
    readonly table?: DatabaseTable;
    /** The valid values of the target columns; a column without an entry is not checked. */
    readonly targets: readonly { readonly accepts: ColumnDomain; readonly column: string }[];
  };
  /** Set by the dialect on its own scratch guard forms only. */
  readonly guard?:
    | {
        readonly column?: string;
        readonly kind: "drop" | "type_change";
        readonly table: TableIdentity;
      }
    /** A check of the values an authored statement stored in a column (ADR 0049). */
    | { readonly column: string; readonly kind: "fit"; readonly table: TableIdentity }
    /** A check of the generated migration on the database, not on one column's data. */
    | { readonly kind: "integrity"; readonly table?: TableIdentity };
  readonly mayAbort: boolean;
  /** Every column read, conditions included. */
  readonly reads: "every table" | readonly ColumnRef[];
  readonly rows: { readonly shape: RowShape; readonly sources: readonly TableIdentity[] };
  /** Tables written by the triggers and foreign-key actions the statement fires. */
  readonly sideWrites: "every table" | readonly TableIdentity[];
  readonly target?: TableIdentity;
  readonly write: "insert" | "update" | "delete" | "truncate" | "none";
}

/** Marks a generated column, stored or virtual. */
export interface Generation {
  /** The other columns of its table that its expression reads, sorted. */
  readonly reads: readonly string[];
}

/** One effect of a structural statement on content. */
export type StructureStep =
  | {
      readonly _tag: "TableCreated";
      readonly columns: readonly {
        readonly column: string;
        readonly content: ValueExpression;
        readonly generated?: Generation;
      }[];
      readonly table: TableIdentity;
    }
  | { readonly _tag: "TableRenamed"; readonly from: TableIdentity; readonly to: TableIdentity }
  | { readonly _tag: "TableDropped"; readonly table: TableIdentity }
  | (ColumnRef & {
      readonly _tag: "ColumnAdded";
      /** Its default, or `Null`; of a generated column, its expression as the dialect lowers it. */
      readonly content: ValueExpression;
      readonly generated?: Generation;
    })
  /** A generated column gets a new expression; no stored data is destroyed. */
  | (ColumnRef & Generation & { readonly _tag: "ColumnRecomputed" })
  /** A generated column stops being one and keeps its values as its own data. */
  | (ColumnRef & { readonly _tag: "ColumnMaterialized" })
  | {
      readonly _tag: "ColumnRenamed";
      readonly from: string;
      readonly table: TableIdentity;
      readonly to: string;
    }
  | (ColumnRef & { readonly _tag: "ColumnDropped" })
  | (ColumnRef & {
      readonly _tag: "ColumnConverted";
      /** From the dialect's `typeChange.classify`. */
      readonly classification?: TypeChangeClassification;
      readonly value: ValueExpression;
    })
  | { readonly _tag: "TypeDropped"; readonly type: TableIdentity }
  /** A structural statement whose effect on content is not modeled. */
  | { readonly _tag: "Opaque"; readonly tables: "every table" | readonly TableIdentity[] };

/** What one structural statement does to content; no step when it has no effect on it. */
export interface StructureFlow extends FlowBase {
  readonly _tag: "StructureFlow";
  readonly steps: readonly StructureStep[];
  /**
   * The tables a statement without a content step alters, those that own a sequence it alters
   * included (ADR 0050 encoding i (7)).
   */
  readonly touches?: readonly TableIdentity[];
}

export type StatementFlow = DataFlow | StructureFlow;

export interface FlowClass extends FlowLocation {
  readonly class: "plumbing" | "authored";
}

export interface ClassifyFlowsInput {
  readonly after: DatabaseSchema;
  readonly before: DatabaseSchema;
  /** The resolved decisions of the file. */
  readonly decisions: readonly MigrationDecision[];
  /** The flows of one file, in order. */
  readonly flows: readonly StatementFlow[];
  /** The dialect's; without it no conversion is expected. */
  readonly typeChange?: TypeChangeSupport | undefined;
}

export const sameTable = (a: TableIdentity, b: TableIdentity) => tableKey(a) === tableKey(b);

/** A table, or one of its columns, as messages print it. */
export const label = (table: TableIdentity, column?: string) =>
  [table.catalog, table.schema, table.name, column].filter((part) => part !== undefined).join(".");

const virtualRelations = new WeakSet<DatabaseTable>();
const relationsOf = new WeakMap<DatabaseSchema, readonly DatabaseTable[]>();

/** Whether the relation `relations` gives stands for a virtual table. */
export const isVirtualRelation = (table: DatabaseTable) => virtualRelations.has(table);

/**
 * The relations the checks read: the tables, and the virtual tables with known columns as tables of
 * their visible columns, without a declared type (ADR 0077 Decision 10). The same schema gives the
 * same objects.
 */
export const relations = (schema: DatabaseSchema): readonly DatabaseTable[] => {
  if (!schema.virtualTables?.length) {
    return schema.tables;
  }
  let found = relationsOf.get(schema);
  if (!found) {
    const virtual = schema.virtualTables.flatMap(({ columns, identity, name }): DatabaseTable[] => {
      if (!columns) {
        return [];
      }
      const table: DatabaseTable = {
        columns: columns
          .filter((column) => !column.hidden)
          .map(({ key, name }) => ({ constraints: [], dataType: null, key, name })),
        constraints: [],
        identity,
        name,
        options: {},
      };
      virtualRelations.add(table);
      return [table];
    });
    found = [...schema.tables, ...virtual];
    relationsOf.set(schema, found);
  }
  return found;
};

export const findTable = (schema: DatabaseSchema, identity: TableIdentity) =>
  relations(schema).find((table) => sameTable(table.identity, identity));

/** Whether an answer about the table itself has this action. */
const answered = (
  decisions: readonly MigrationDecision[],
  table: TableIdentity,
  action: "copy" | "rebuild",
) =>
  decisions.some(
    (decision) =>
      !("enum" in decision) &&
      !("type" in decision) &&
      !("kind" in decision) &&
      decision.column === undefined &&
      decision.resolution.action === action &&
      sameTable(decision.table, table),
  );

export const findColumn = (table: DatabaseTable, name: string) =>
  table.columns.find((column) => column.key === name || column.name === name);

export const structureSteps = (flows: readonly StatementFlow[]): readonly StructureStep[] =>
  flows.flatMap((flow) => (flow._tag === "StructureFlow" ? flow.steps : []));

/**
 * The generated columns after the structure steps of `flows`: by table key, then by column, the
 * columns each reads (ADR 0048 Decision 2). A column not listed holds its own data.
 */
export const generatedColumns = (
  flows: readonly StatementFlow[],
): ReadonlyMap<string, ReadonlyMap<string, readonly string[]>> => {
  const found = new Map<string, Map<string, readonly string[]>>();
  const set = (table: TableIdentity, column: string, reads: readonly string[] | undefined) => {
    const key = tableKey(table);
    const columns = found.get(key) ?? new Map<string, readonly string[]>();
    if (reads) {
      found.set(key, columns.set(column, reads));
    } else if (columns.delete(column) && columns.size === 0) {
      found.delete(key);
    }
  };
  for (const step of structureSteps(flows)) {
    switch (step._tag) {
      case "TableCreated": {
        found.delete(tableKey(step.table));
        for (const { column, generated } of step.columns) {
          set(step.table, column, generated?.reads);
        }
        break;
      }
      case "TableRenamed": {
        const columns = found.get(tableKey(step.from));
        found.delete(tableKey(step.from));
        found.delete(tableKey(step.to));
        if (columns) {
          found.set(tableKey(step.to), columns);
        }
        break;
      }
      case "TableDropped": {
        found.delete(tableKey(step.table));
        break;
      }
      case "ColumnAdded": {
        set(step.table, step.column, step.generated?.reads);
        break;
      }
      case "ColumnRenamed": {
        const { from, table, to } = step;
        const reads = found.get(tableKey(table))?.get(from);
        set(table, from, undefined);
        set(table, to, reads);
        for (const [column, read] of found.get(tableKey(table)) ?? []) {
          if (read.includes(from)) {
            set(table, column, read.map((name) => (name === from ? to : name)).toSorted());
          }
        }
        break;
      }
      case "ColumnRecomputed": {
        set(step.table, step.column, step.reads);
        break;
      }
      case "ColumnDropped":
      case "ColumnMaterialized": {
        set(step.table, step.column, undefined);
        break;
      }
      // A conversion keeps the column generated or not; an unmodeled statement changes no entry.
      case "ColumnConverted":
      case "TypeDropped":
      case "Opaque": {
        break;
      }
    }
  }
  return found;
};

/** Follows a column back through earlier steps: its name before the file, or what created it. */
export const traceBack = (
  earlier: readonly StructureStep[],
  start: ColumnRef,
): ColumnRef | { readonly content: ValueExpression | undefined } => {
  let { column, table } = start;
  for (const step of earlier.toReversed()) {
    if (step._tag === "TableRenamed" && sameTable(step.to, table)) {
      table = step.from;
    } else if (step._tag === "TableCreated" && sameTable(step.table, table)) {
      return { content: step.columns.find((item) => item.column === column)?.content };
    } else if (step._tag === "ColumnRenamed" && sameTable(step.table, table)) {
      column = step.to === column ? step.from : column;
    } else if (
      step._tag === "ColumnAdded" &&
      sameTable(step.table, table) &&
      step.column === column
    ) {
      return { content: step.content };
    }
  }
  return { column, table };
};

/** The table's identity before the file; `undefined` when the file creates it. */
const tableBack = (
  earlier: readonly StructureStep[],
  start: TableIdentity,
): TableIdentity | undefined => {
  // No column has an empty name, so only the table steps apply.
  const traced = traceBack(earlier, { column: "", table: start });
  return "content" in traced ? undefined : traced.table;
};

/** Follows a column through later steps; `undefined` when it does not survive them. */
export const traceForward = (
  later: readonly StructureStep[],
  start: ColumnRef,
): ColumnRef | undefined => {
  let { column, table } = start;
  for (const step of later) {
    if (step._tag === "TableRenamed" && sameTable(step.from, table)) {
      table = step.to;
    } else if (step._tag === "TableDropped" && sameTable(step.table, table)) {
      return undefined;
    } else if (step._tag === "ColumnRenamed" && sameTable(step.table, table)) {
      column = step.from === column ? step.to : column;
    } else if (
      step._tag === "ColumnDropped" &&
      sameTable(step.table, table) &&
      step.column === column
    ) {
      return undefined;
    }
  }
  return { column, table };
};

/**
 * The relation of `before` a relation of `after` comes from, through the answered renames. A virtual
 * table the file creates again holds another one's rows only when the answer copies them.
 */
export const sourceTable = (
  input: ClassifyFlowsInput,
  target: DatabaseTable,
): DatabaseTable | undefined => {
  const sameKind = (source: DatabaseTable | undefined) =>
    source && isVirtualRelation(source) === isVirtualRelation(target) ? source : undefined;
  let renamedAway = false;
  for (const decision of input.decisions) {
    if (
      "enum" in decision ||
      "type" in decision ||
      "kind" in decision ||
      decision.column !== undefined
    ) {
      continue;
    }
    if (decision.resolution.action === "rename") {
      if (sameTable({ ...decision.table, name: decision.resolution.target }, target.identity)) {
        return sameKind(findTable(input.before, decision.table));
      }
      renamedAway ||= sameTable(decision.table, target.identity);
    }
  }
  if (
    renamedAway ||
    (isVirtualRelation(target) &&
      !answered(input.decisions, target.identity, "copy") &&
      tableBack(structureSteps(input.flows), target.identity) === undefined)
  ) {
    return undefined;
  }
  return sameKind(findTable(input.before, target.identity));
};

/** The column of `source` a column of `target` comes from; `undefined` for a new column. */
export const sourceColumn = (
  input: ClassifyFlowsInput,
  source: DatabaseTable,
  target: DatabaseTable,
  column: DatabaseColumn,
): DatabaseColumn | undefined => {
  let renamedAway = false;
  for (const decision of input.decisions) {
    if (
      "enum" in decision ||
      "type" in decision ||
      "kind" in decision ||
      decision.column === undefined ||
      decision.resolution.action !== "rename" ||
      // A column question of a renamed table names it by either identity.
      !(sameTable(decision.table, source.identity) || sameTable(decision.table, target.identity))
    ) {
      continue;
    }
    if (decision.resolution.target === column.key) {
      return findColumn(source, decision.column);
    }
    renamedAway ||= decision.column === column.key;
  }
  return renamedAway ? undefined : source.columns.find((item) => item.key === column.key);
};

export const conditionValues = (condition: Condition): readonly ValueExpression[] => {
  switch (condition._tag) {
    case "IsNull": {
      return [condition.value];
    }
    case "Compare": {
      return [condition.left, condition.right];
    }
    case "And":
    case "Or": {
      return condition.conditions.flatMap(conditionValues);
    }
    case "Not": {
      return conditionValues(condition.condition);
    }
    case "OpaqueCondition": {
      return [{ _tag: "Opaque", reads: condition.reads }];
    }
  }
};

/** The columns `value` reads; `whenReads` says what a `Case` condition contributes. */
const readsOf = (
  value: ValueExpression,
  whenReads: (condition: Condition) => readonly ColumnRef[],
): readonly ColumnRef[] => {
  const of = (item: ValueExpression) => readsOf(item, whenReads);
  switch (value._tag) {
    case "Column": {
      return [value];
    }
    case "Opaque": {
      return value.reads;
    }
    case "Convert": {
      return of(value.value);
    }
    case "Call": {
      return value.args.flatMap(of);
    }
    case "Case": {
      return [
        ...value.branches.flatMap((branch) => [...whenReads(branch.when), ...of(branch.then)]),
        ...of(value.else),
      ];
    }
    default: {
      return [];
    }
  }
};

/** Every column read, `Case` conditions included. */
export const columnsRead = (value: ValueExpression): readonly ColumnRef[] =>
  readsOf(value, (condition) => conditionValues(condition).flatMap(columnsRead));

/** The columns whose values may end up in `value`: `Case` conditions excluded. */
export const valueReads = (value: ValueExpression): readonly ColumnRef[] =>
  readsOf(value, () => []);

/** What a read of a column becomes; `undefined` when it is not known. */
export type ColumnRead = (
  ref: Extract<ValueExpression, { readonly _tag: "Column" }>,
) => ValueExpression | undefined;

/** Each column the values read, once. */
export const readsIn = (values: readonly ValueExpression[]): readonly ColumnRef[] => {
  const found = new Map<string, ColumnRef>();
  for (const { column, table } of values.flatMap(columnsRead)) {
    found.set(JSON.stringify([tableKey(table), column]), { column, table });
  }
  return [...found.values()];
};

const composeReads = (reads: readonly ColumnRef[], read: ColumnRead): readonly ColumnRef[] =>
  readsIn(reads.map((ref) => read({ _tag: "Column", ...ref }) ?? { _tag: "Opaque", reads: [] }));

/** `value` with each column it reads replaced by what `read` gives for it. */
export const compose = (value: ValueExpression, read: ColumnRead): ValueExpression => {
  switch (value._tag) {
    case "Column": {
      return read(value) ?? { _tag: "Opaque", reads: [] };
    }
    case "Opaque": {
      return { _tag: "Opaque", reads: composeReads(value.reads, read) };
    }
    case "Convert": {
      return { ...value, value: compose(value.value, read) };
    }
    case "Call": {
      return { ...value, args: value.args.map((arg) => compose(arg, read)) };
    }
    case "Case": {
      return {
        _tag: "Case",
        branches: value.branches.map((branch) => ({
          // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
          then: compose(branch.then, read),
          when: composeCondition(branch.when, read),
        })),
        else: compose(value.else, read),
      };
    }
    default: {
      return value;
    }
  }
};

export const composeCondition = (condition: Condition, read: ColumnRead): Condition => {
  switch (condition._tag) {
    case "IsNull": {
      return { ...condition, value: compose(condition.value, read) };
    }
    case "Compare": {
      return {
        ...condition,
        left: compose(condition.left, read),
        right: compose(condition.right, read),
      };
    }
    case "And":
    case "Or": {
      return {
        ...condition,
        conditions: condition.conditions.map((item) => composeCondition(item, read)),
      };
    }
    case "Not": {
      return { _tag: "Not", condition: composeCondition(condition.condition, read) };
    }
    case "OpaqueCondition": {
      return { _tag: "OpaqueCondition", reads: composeReads(condition.reads, read) };
    }
  }
};

const isVersioned = (ref: ColumnRef) => "version" in ref && ref.version !== undefined;

/**
 * `flow` with each versioned read replaced by the value it names, so that every read is of the state
 * before the statement. Composition, the checks and the comparison of flows read flows through it:
 * nothing else interprets `version`.
 */
const withoutVersions = (flow: DataFlow): DataFlow => {
  const { assignments, rows, target, write } = flow;
  const { shape, sources } = rows;
  const conditions = shape._tag === "Filtered" ? conditionValues(shape.condition) : [];
  const values = [...assignments.map(({ value }) => value), ...conditions];
  if (!values.some((value) => columnsRead(value).some(isVersioned))) {
    return flow;
  }
  // A value of the statement is that of the same row only in a single-table update.
  const ownRow =
    write === "update" &&
    target !== undefined &&
    sources.length === 1 &&
    sameTable(sources[0]!, target) &&
    shape._tag !== "MayMultiply";
  const assigned = new Map<string, ValueExpression[]>();
  const read: ColumnRead = (ref) => {
    const { column, table, version } = ref;
    if (version === undefined) {
      return ref;
    }
    const found =
      ownRow && sameTable(table, target) ? assigned.get(column)?.[version - 1] : undefined;
    return found ?? { _tag: "Opaque", reads: [{ column, table }] };
  };
  return {
    ...flow,
    assignments: assignments.map(({ column, value }) => {
      const resolved = compose(value, read);
      assigned.set(column, [...(assigned.get(column) ?? []), resolved]);
      return { column, value: resolved };
    }),
    // A condition reads before any assignment, so no version of one is backed.
    rows:
      shape._tag === "Filtered"
        ? {
            ...rows,
            shape: {
              _tag: "Filtered",
              condition: composeCondition(shape.condition, (ref) =>
                ref.version === undefined
                  ? ref
                  : { _tag: "Opaque", reads: [{ column: ref.column, table: ref.table }] },
              ),
            },
          }
        : rows,
  };
};

const conditionHasOpaque = (condition: Condition): boolean =>
  conditionValues(condition).some(hasOpaque);

const hasOpaque = (value: ValueExpression): boolean => {
  switch (value._tag) {
    case "Opaque": {
      return true;
    }
    case "Convert": {
      return hasOpaque(value.value);
    }
    case "Call": {
      return value.args.some(hasOpaque);
    }
    case "Case": {
      return (
        value.branches.some(
          (branch) => conditionHasOpaque(branch.when) || hasOpaque(branch.then),
        ) || hasOpaque(value.else)
      );
    }
    default: {
      return false;
    }
  }
};

const isColumn = (value: ValueExpression, source: ColumnRef) =>
  value._tag === "Column" && value.column === source.column && sameTable(value.table, source.table);

const isConversion = (
  value: ValueExpression,
  source: ColumnRef,
  types: { source: string; target: string },
  kind: "explicit" | "implicit",
) =>
  value._tag === "Convert" &&
  value.kind === kind &&
  value.from === types.source &&
  value.to === types.target &&
  isColumn(value.value, source);

const isLiteral = (value: ValueExpression, literal: SchemaValue) =>
  literal === null
    ? value._tag === "Null"
    : value._tag === "Literal" && schemaValueEqual(value.value, literal);

/** A number as a text of it spells it. */
const numberSpelling = /^-?\d+(\.\d+)?(e-?\d+)?$/;

/**
 * Whether `value` writes the fallback `literal` in the source type of an implicit conversion, which
 * may spell it as text (`'7'` for 7, `'1.50'` for 1.5) or as a number (`1` for `true`).
 */
const writesFallback = (value: ValueExpression, literal: SchemaValue) => {
  if (isLiteral(value, literal)) {
    return true;
  }
  if (value._tag !== "Literal" || typeof value.value === "object") {
    return false;
  }
  if (literal === null || typeof literal === "object") {
    return false;
  }
  const number = typeof literal === "boolean" ? Number(literal) : literal;
  return (
    String(value.value) === String(number) ||
    (typeof number === "number" &&
      typeof value.value === "string" &&
      numberSpelling.test(value.value) &&
      Number(value.value) === number)
  );
};

/** Whether `condition` reads no column but `source`. */
const testsOnly = (condition: Condition, source: ColumnRef) =>
  conditionValues(condition)
    .flatMap(columnsRead)
    .every((read) => read.column === source.column && sameTable(read.table, source.table));

/**
 * ADR 0042's fallback form: `NULL` kept, one branch converting the column under a test of that
 * column alone, and the answered literal otherwise. The test itself is not modeled.
 */
const isFallback = (
  value: ValueExpression,
  source: ColumnRef,
  types: { source: string; target: string },
  kind: "explicit" | "implicit",
  literal: SchemaValue,
) => {
  if (value._tag !== "Case") {
    return false;
  }
  const otherwise =
    value.else._tag === "Convert" && value.else.to === types.target ? value.else.value : value.else;
  const converting = value.branches.filter(
    (branch) =>
      !(
        branch.then._tag === "Null" &&
        branch.when._tag === "IsNull" &&
        !branch.when.negated &&
        isColumn(branch.when.value, source)
      ),
  );
  const [branch] = converting;
  return (
    isLiteral(otherwise, literal) &&
    converting.length === 1 &&
    isConversion(branch!.then, source, types, kind) &&
    testsOnly(branch!.when, source)
  );
};

/**
 * The fallback of an implicit conversion, written before it: the conversion of the column where a
 * test of that column alone gave it the answered literal.
 */
const isFilledConversion = (
  value: ValueExpression,
  source: ColumnRef,
  types: { source: string; target: string },
  literal: SchemaValue,
) => {
  if (
    value._tag !== "Convert" ||
    value.kind !== "implicit" ||
    value.from !== types.source ||
    value.to !== types.target ||
    value.value._tag !== "Case"
  ) {
    return false;
  }
  const { branches, else: otherwise } = value.value;
  const [branch, ...others] = branches;
  return (
    branch !== undefined &&
    others.length === 0 &&
    isColumn(otherwise, source) &&
    writesFallback(branch.then, literal) &&
    testsOnly(branch.when, source)
  );
};

/**
 * Whether `value` is `source` as the fallback `UPDATE`s of its table leave a column that each of
 * them assigns to itself: the column in every branch, under a test of a column whose implicit
 * conversion was answered with a fallback.
 */
const isKeptByFallbacks = (
  input: ClassifyFlowsInput,
  change: TypeChange,
  value: ValueExpression,
  source: ColumnRef,
): boolean => {
  if (value._tag !== "Case") {
    return isColumn(value, source);
  }
  const [branch, ...others] = value.branches;
  if (!branch || others.length > 0) {
    return false;
  }
  const { after, before } = change;
  const reads = conditionValues(branch.when).flatMap(columnsRead);
  return (
    reads.length > 0 &&
    reads.every((read) => {
      const column = after.table.columns.find(
        (item) =>
          sourceColumn(input, before.table, after.table, item)?.key === read.column &&
          sameTable(read.table, before.table.identity),
      );
      const previous = column && findColumn(before.table, read.column);
      if (!column || !previous) {
        return false;
      }
      const tested = {
        after: { ...after, column },
        before: { ...before, column: previous },
      };
      return (
        input.typeChange?.classify(tested) !== undefined &&
        input.typeChange.conversionKind(tested) === "implicit" &&
        typeAnswersOf(input, tested).some(({ resolution }) => "fallback" in resolution)
      );
    }) &&
    isKeptByFallbacks(input, change, branch.then, source) &&
    isKeptByFallbacks(input, change, value.else, source)
  );
};

/** The type-change answers for the column pair of `change`. */
const typeAnswersOf = (input: ClassifyFlowsInput, { after, before }: TypeChange) =>
  input.decisions.filter(
    (decision): decision is TypeChangeDecision =>
      "kind" in decision &&
      decision.column === before.column.key &&
      (sameTable(decision.table, before.table.identity) ||
        sameTable(decision.table, after.table.identity)),
  );

/** Whether `value` is what the diff expects when `source` fills the column of `change.after`. */
export const isExpected = (
  input: ClassifyFlowsInput,
  change: TypeChange,
  value: ValueExpression,
  source: ColumnRef,
): boolean => {
  const { after, before } = change;
  const answers = typeAnswersOf(input, change);
  if (answers.some((answer) => answer.resolution.action === "migrate")) {
    return false;
  }
  // A virtual table's column has no declared type, so nothing converts it.
  const virtual = isVirtualRelation(before.table);
  const classification = virtual ? undefined : input.typeChange?.classify(change);
  const keeps =
    virtual ||
    classification === "lossless" ||
    (classification === undefined &&
      (input.typeChange !== undefined ||
        schemaValueEqual(before.column.dataType, after.column.dataType)));
  if (keeps && isKeptByFallbacks(input, change, value, source)) {
    return true;
  }
  if (classification === undefined) {
    return false;
  }
  const types = input.typeChange!.displayTypes(change);
  const kind = input.typeChange!.conversionKind(change);
  return (
    isConversion(value, source, types, kind) ||
    answers.some(
      ({ resolution }) =>
        "fallback" in resolution &&
        (isFallback(value, source, types, kind, resolution.fallback.literal) ||
          (kind === "implicit" &&
            isFilledConversion(value, source, types, resolution.fallback.literal))),
    )
  );
};

/**
 * `value` without the domains of its literals and conversions and the alteration of its literals,
 * which say nothing about it.
 */
const withoutDomains = (value: unknown): SchemaValue => {
  if (Array.isArray(value)) {
    return value.map(withoutDomains);
  }
  if (!isRecord(value)) {
    return value as SchemaValue;
  }
  const tag = value["_tag"];
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, member]) =>
      (key === "domain" && (tag === "Literal" || tag === "Convert")) ||
      (key === "altered" && tag === "Literal")
        ? []
        : // A literal's value is data, not an expression.
          [[key, key === "value" && tag === "Literal" ? member : withoutDomains(member)]],
    ),
  ) as SchemaValue;
};

/**
 * Whether `value`, written into `written` by the statement between `earlier` and `later`, is the
 * expected source of the column `written` ends up as. `from` is the relation the rows come from.
 */
const isPlumbingAssignment = (
  input: ClassifyFlowsInput,
  earlier: readonly StructureStep[],
  later: readonly StructureStep[],
  written: ColumnRef,
  from: TableIdentity,
  value: ValueExpression,
): boolean => {
  const survivor = traceForward(later, written);
  const target = survivor && findTable(input.after, survivor.table);
  const virtual = target !== undefined && isVirtualRelation(target);
  // Only an answered copy explains a write to a virtual table.
  if (!target || (virtual && !answered(input.decisions, target.identity, "copy"))) {
    return false;
  }
  const column = findColumn(target, survivor!.column);
  const source = sourceTable(input, target);
  const origin = tableBack(earlier, from);
  if (!source || !origin || !sameTable(origin, source.identity)) {
    return false;
  }
  if (!column) {
    // The row key of a virtual table is none of its columns: a copy keeps it under its own name.
    return (
      virtual &&
      value._tag === "Column" &&
      value.column === survivor!.column &&
      sameTable(value.table, from)
    );
  }
  const previous = sourceColumn(input, source, target, column);
  if (!previous) {
    // Identity too: a column the file added earlier, copied as it is by a rebuild.
    const same = { column: written.column, table: from };
    if (isColumn(value, same) && "content" in traceBack(earlier, same)) {
      return true;
    }
    const created = traceBack(earlier, written);
    return (
      "content" in created &&
      created.content !== undefined &&
      !hasOpaque(created.content) &&
      schemaValueEqual(withoutDomains(value), withoutDomains(created.content))
    );
  }
  const [read] = columnsRead(value);
  if (!read || !sameTable(read.table, from)) {
    return false;
  }
  const traced = traceBack(earlier, read);
  if ("content" in traced || findColumn(source, traced.column) !== previous) {
    return false;
  }
  return isExpected(
    input,
    {
      after: { column, schema: input.after, table: target },
      before: { column: previous, schema: input.before, table: source },
    },
    value,
    read,
  );
};

/**
 * The `UPDATE` that gives the values an implicit conversion refuses the answered fallback: one
 * column takes the literal under a test of that column alone, every other keeps its value, and
 * `next` is the column's type-change guard.
 */
const isFallbackUpdate = (
  input: ClassifyFlowsInput,
  flow: DataFlow,
  earlier: readonly StructureStep[],
  later: readonly StructureStep[],
  next: StatementFlow | undefined,
): boolean => {
  const { assignments, reads, rows, sideWrites, target, write } = flow;
  if (
    write !== "update" ||
    !target ||
    rows.shape._tag !== "Filtered" ||
    rows.sources.length !== 1 ||
    !sameTable(rows.sources[0]!, target) ||
    reads === "every table" ||
    sideWrites === "every table" ||
    sideWrites.length > 0
  ) {
    return false;
  }
  const [filled, ...others] = assignments.filter(
    ({ column, value }) => !isColumn(value, { column, table: target }),
  );
  if (!filled || others.length > 0) {
    return false;
  }
  const written = { column: filled.column, table: target };
  if (
    next?._tag !== "DataFlow" ||
    next.document !== flow.document ||
    next.guard?.kind !== "type_change" ||
    next.guard.column !== written.column ||
    !next.guard.table ||
    !sameTable(next.guard.table, target) ||
    !testsOnly(rows.shape.condition, written)
  ) {
    return false;
  }
  const survivor = traceForward(later, written);
  const after = survivor && findTable(input.after, survivor.table);
  const column = after && findColumn(after, survivor!.column);
  const source = after && sourceTable(input, after);
  const origin = tableBack(earlier, target);
  const traced = traceBack(earlier, written);
  if (!column || !source || !origin || !sameTable(origin, source.identity) || "content" in traced) {
    return false;
  }
  const previous = sourceColumn(input, source, after, column);
  if (!previous || findColumn(source, traced.column) !== previous) {
    return false;
  }
  const change = {
    after: { column, schema: input.after, table: after },
    before: { column: previous, schema: input.before, table: source },
  };
  return (
    !isVirtualRelation(source) &&
    input.typeChange?.classify(change) !== undefined &&
    input.typeChange.conversionKind(change) === "implicit" &&
    typeAnswersOf(input, change).some(
      ({ resolution }) =>
        "fallback" in resolution && writesFallback(filled.value, resolution.fallback.literal),
    )
  );
};

const isPlumbingFlow = (
  input: ClassifyFlowsInput,
  flow: DataFlow,
  earlier: readonly StructureStep[],
  later: readonly StructureStep[],
  next: StatementFlow | undefined,
): boolean => {
  if (flow.guard || isFallbackUpdate(input, flow, earlier, later, next)) {
    return true;
  }
  const { assignments, reads, rows, sideWrites, target, write } = flow;
  // The command that re-reads the external source of a recreated table writes no row.
  if (write === "none") {
    return target !== undefined && answered(input.decisions, target, "rebuild");
  }
  const [from, ...others] = rows.sources;
  if (
    !target ||
    !from ||
    others.length > 0 ||
    rows.shape._tag !== "Total" ||
    reads === "every table" ||
    sideWrites === "every table" ||
    sideWrites.length > 0 ||
    assignments.length === 0 ||
    // A copy goes into another relation, an update stays in its own.
    !(
      (write === "insert" && !sameTable(from, target)) ||
      (write === "update" && sameTable(from, target))
    )
  ) {
    return false;
  }
  return assignments.every(({ column, value }) =>
    isPlumbingAssignment(input, earlier, later, { column, table: target }, from, value),
  );
};

const writesRows = (flow: StatementFlow): flow is DataFlow =>
  flow._tag === "DataFlow" && flow.write !== "none";

/** Whether the engine may let two writes of one statement meet on a row. */
const mayCollide = (a: DataFlow, b: DataFlow) =>
  (!a.target || !b.target || sameTable(a.target, b.target)) &&
  (a.disjointGroup === undefined || a.disjointGroup !== b.disjointGroup);

/** `flow` when which rows it writes, and with what, cannot be known. */
const unpredictable = (flow: DataFlow): DataFlow => ({
  ...flow,
  assignments: flow.assignments.map(({ column, value }) => ({
    column,
    value: {
      _tag: "Opaque",
      reads: columnsRead(value).map(({ column, table }) => ({ column, table })),
    },
  })),
  rows: { ...flow.rows, shape: { _tag: "Opaque" } },
});

/**
 * The flows of each statement, in order, as composition and the checks read them (ADR 0054
 * Decision 2): no read has a version, and writes of one statement that may meet on a row are
 * unpredictable. Applying it again changes nothing.
 */
export const statementGroups = (
  flows: readonly StatementFlow[],
): readonly (readonly StatementFlow[])[] => {
  const groups: StatementFlow[][] = [];
  for (const item of flows) {
    const flow = item._tag === "DataFlow" ? withoutVersions(item) : item;
    const group = groups.at(-1);
    if (group?.[0]!.statement === flow.statement && group[0].document === flow.document) {
      group.push(flow);
    } else {
      groups.push([flow]);
    }
  }
  return groups.map((group) =>
    group.map((flow, index) =>
      writesRows(flow) &&
      group.some((other, at) => at !== index && writesRows(other) && mayCollide(flow, other))
        ? unpredictable(flow)
        : flow,
    ),
  );
};

/** The fallback `UPDATE`s of answered type changes among `flows`. */
export const fallbackUpdates = (input: ClassifyFlowsInput): ReadonlySet<StatementFlow> => {
  const flows = statementGroups(input.flows).flat();
  return new Set(
    flows.filter(
      (flow, index) =>
        flow._tag === "DataFlow" &&
        isFallbackUpdate(
          input,
          flow,
          structureSteps(flows.slice(0, index)),
          structureSteps(flows.slice(index + 1)),
          flows[index + 1],
        ),
    ),
  );
};

/**
 * Classifies each data flow and each `ColumnConverted` step of a file (ADR 0048 Decision 6,
 * "First classification"). What the correspondence does not explain is authored.
 */
export const classifyFlows = (input: ClassifyFlowsInput): readonly FlowClass[] =>
  statementGroups(input.flows)
    .flat()
    .flatMap((flow, index, flows): FlowClass[] => {
      const earlier = structureSteps(flows.slice(0, index));
      const later = structureSteps(flows.slice(index + 1));
      const entry = (plumbing: boolean): FlowClass => ({
        class: plumbing ? "plumbing" : "authored",
        ...(flow.document === undefined ? {} : { document: flow.document }),
        statement: flow.statement,
      });
      if (flow._tag === "DataFlow") {
        return [entry(isPlumbingFlow(input, flow, earlier, later, flows[index + 1]))];
      }
      return flow.steps.flatMap((step, at) =>
        step._tag === "ColumnConverted"
          ? [
              entry(
                isPlumbingAssignment(
                  input,
                  [...earlier, ...flow.steps.slice(0, at)],
                  [...flow.steps.slice(at + 1), ...later],
                  step,
                  step.table,
                  step.value,
                ),
              ),
            ]
          : [],
      );
    });

/** Anything not modeled: reads the listed columns and may produce any value. */
export const opaque = (reads: readonly ColumnRef[] = []): ValueExpression => ({
  _tag: "Opaque",
  reads,
});

/** The identity the engine gives a new row: a rowid, an identity or a sequence value. */
export const identityCall: ValueExpression = {
  _tag: "Call",
  args: [],
  function: "identity",
  mayError: false,
  volatile: true,
};

/** One of `values`: which one a row holds is not modeled. */
export const anyOfValues = (values: readonly ValueExpression[]): ValueExpression => {
  const last = values.at(-1)!;
  return values.length === 1
    ? last
    : {
        _tag: "Case",
        branches: values.slice(0, -1).map((value) => ({
          // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
          then: value,
          when: { _tag: "OpaqueCondition", reads: [] },
        })),
        else: last,
      };
};

/**
 * What a column stores when an upsert inserts `inserted` or updates it to one of `updated` (ADR 0048
 * Decision 7 (4)). Explicit casts to one type are one cast of the chosen operand; `unknownType` is
 * the dialect's spelling of a source type when theirs differ.
 */
export const upsertValue = (
  inserted: ValueExpression,
  updated: readonly ValueExpression[],
  unknownType: string,
): ValueExpression => {
  const values = [inserted, ...updated];
  const casts = values.filter(
    (value): value is Extract<ValueExpression, { readonly _tag: "Convert" }> =>
      value._tag === "Convert" && value.kind === "explicit",
  );
  const [first] = casts;
  if (!updated.length || casts.length !== values.length) {
    return anyOfValues(values);
  }
  if (casts.some((cast) => cast.to !== first!.to)) {
    return anyOfValues(values);
  }
  return {
    ...first!,
    failure: (["garbage", "null", "error"] as const).find((failure) =>
      casts.some((cast) => cast.failure === failure),
    )!,
    from: casts.every((cast) => cast.from === first!.from) ? first!.from : unknownType,
    mayError: casts.some((cast) => cast.mayError),
    value: anyOfValues(casts.map((cast) => cast.value)),
  };
};

/** A write that may fire triggers and foreign-key actions; `columns` are those an update assigns. */
export interface FiringWrite {
  readonly columns?: readonly string[];
  readonly kind: Exclude<DataFlow["write"], "none">;
  readonly table: TableIdentity;
}

/**
 * The tables written because of `writes`: what `fired` gives for them, then for what it gave, since
 * a trigger or an action fires further ones (ADR 0048, D2).
 */
export const firedSideWrites = (
  writes: readonly FiringWrite[],
  fired: (write: FiringWrite) => "every table" | readonly FiringWrite[],
): DataFlow["sideWrites"] => {
  const key = ({ columns, kind, table }: FiringWrite) =>
    JSON.stringify([kind, tableKey(table), columns]);
  const seen = new Set(writes.map(key));
  const pending = [...writes];
  const found: TableIdentity[] = [];
  // `pending` grows while it is read.
  for (const write of pending) {
    const next = fired(write);
    if (next === "every table") {
      return next;
    }
    for (const item of next) {
      found.push(item.table);
      if (!seen.has(key(item))) {
        seen.add(key(item));
        pending.push(item);
      }
    }
  }
  return uniqueSorted(found, tableKey);
};

/** Whether a flow holds a part that is not modeled, so it cannot be proven equal to anything. */
const hasUnmodeled = (flow: DataFlow): boolean =>
  flow.reads === "every table" ||
  flow.sideWrites === "every table" ||
  flow.rows.shape._tag === "Opaque" ||
  (flow.rows.shape._tag === "Filtered" && conditionHasOpaque(flow.rows.shape.condition)) ||
  flow.assignments.some(({ value }) => hasOpaque(value));

/** What the statement does: not where it is, its costs, nor the domains of what it touches. */
const comparable = ({
  costs: _costs,
  document: _document,
  domains: _domains,
  statement: _statement,
  ...flow
}: DataFlow) =>
  withoutDomains({
    ...flow,
    assignments: flow.assignments.toSorted((a, b) => (a.column < b.column ? -1 : 1)),
  });

/**
 * Structural equality of two data flows, whatever their location and assignment order; the order a
 * version depends on is resolved first. False whenever either flow holds an unmodeled part, even
 * when they are the same object: an equivalence that cannot be proven is a difference (ADR 0048,
 * Decision 6).
 */
export const superficiallyEqual = (a: DataFlow, b: DataFlow): boolean => {
  const first = withoutVersions(a);
  const second = withoutVersions(b);
  return (
    !hasUnmodeled(first) &&
    !hasUnmodeled(second) &&
    schemaValueEqual(comparable(first), comparable(second))
  );
};

const writesEveryTable = (flow: DataFlow) =>
  flow.sideWrites === "every table" || (flow.write !== "none" && !flow.target);

const sideWritesTo = (flow: DataFlow, table: TableIdentity) =>
  flow.sideWrites !== "every table" && flow.sideWrites.some((item) => sameTable(item, table));

/** A side write is not modeled: it touches every column of its table (ADR 0048, D2). */
const touchesSideWrites = (a: DataFlow, b: DataFlow) =>
  a.sideWrites !== "every table" &&
  a.sideWrites.some(
    (table) =>
      (b.write !== "none" && b.target && sameTable(b.target, table)) || sideWritesTo(b, table),
  );

/** Rows removed, or a write whose columns are not listed: every column. */
const writesEveryColumn = (flow: DataFlow) =>
  flow.write === "delete" || flow.write === "truncate" || flow.assignments.length === 0;

/** Whether two data flows may write the same values (the same-relation overlap rule). */
export const overlappingWrites = (a: DataFlow, b: DataFlow): boolean => {
  if (writesEveryTable(a) || writesEveryTable(b)) {
    return true;
  }
  if (touchesSideWrites(a, b) || touchesSideWrites(b, a)) {
    return true;
  }
  if (a.write === "none" || b.write === "none" || !sameTable(a.target!, b.target!)) {
    return false;
  }
  const columns = new Set(a.assignments.map((assignment) => assignment.column));
  return (
    writesEveryColumn(a) ||
    writesEveryColumn(b) ||
    b.assignments.some(({ column }) => columns.has(column))
  );
};

/**
 * Whether `later` may read what `earlier` wrote: a column it writes or side-writes, or every table
 * when it writes anything.
 */
export const readsAfterWrite = (earlier: DataFlow, later: DataFlow): boolean => {
  const everything = writesEveryTable(earlier);
  if (later.reads === "every table") {
    return everything || earlier.write !== "none" || earlier.sideWrites.length > 0;
  }
  return later.reads.some(
    ({ column, table }) =>
      everything ||
      sideWritesTo(earlier, table) ||
      (earlier.write !== "none" &&
        sameTable(earlier.target!, table) &&
        (writesEveryColumn(earlier) ||
          earlier.assignments.some((assignment) => assignment.column === column))),
  );
};

/** The structural step a statement is part of (ADR 0050 encoding i). */
export type StructuralKey =
  | { readonly column: string; readonly kind: "convert"; readonly table: TableIdentity }
  | { readonly kind: "rebuild"; readonly table: TableIdentity };

/** The table that the insert `flows[at]` into `copy` rebuilds: `copy` takes its name once dropped. */
const rebuiltTable = (
  flows: readonly StatementFlow[],
  at: number,
  copy: TableIdentity,
): TableIdentity | undefined => {
  const created = structureSteps(flows.slice(0, at)).some(
    (step) => step._tag === "TableCreated" && sameTable(step.table, copy),
  );
  if (!created) {
    return undefined;
  }
  const later = structureSteps(flows.slice(at + 1));
  const renamed = later.findIndex(
    (step) => step._tag === "TableRenamed" && sameTable(step.from, copy),
  );
  const rename = later[renamed];
  return rename?._tag === "TableRenamed" &&
    later
      .slice(0, renamed)
      .some((step) => step._tag === "TableDropped" && sameTable(step.table, rename.to))
    ? rename.to
    : undefined;
};

/**
 * The key of the statement at index `statement` among the flows of one file: a column conversion,
 * or the copy of a table rebuild, which writes every column and so is keyed by its table.
 */
export const structuralKey = (
  flows: readonly StatementFlow[],
  statement: number,
): StructuralKey | undefined => {
  for (const [at, flow] of flows.entries()) {
    if (flow.statement !== statement) {
      continue;
    }
    if (flow._tag === "StructureFlow") {
      const converted = flow.steps.find((step) => step._tag === "ColumnConverted");
      if (converted) {
        return { column: converted.column, kind: "convert", table: converted.table };
      }
    } else if (flow.write === "insert" && flow.target) {
      const table = rebuiltTable(flows, at, flow.target);
      if (table) {
        return { kind: "rebuild", table };
      }
    }
  }
  return undefined;
};

export const sameStructuralKey = (a: StructuralKey, b: StructuralKey): boolean =>
  a.kind === b.kind &&
  sameTable(a.table, b.table) &&
  (a.kind === "convert" ? a.column : undefined) === (b.kind === "convert" ? b.column : undefined);

const stepTouches = (step: StructureStep, table: TableIdentity): boolean => {
  switch (step._tag) {
    case "TableRenamed": {
      return sameTable(step.from, table) || sameTable(step.to, table);
    }
    case "TypeDropped": {
      return false;
    }
    case "Opaque": {
      return step.tables === "every table" || step.tables.some((item) => sameTable(item, table));
    }
    default: {
      return sameTable(step.table, table);
    }
  }
};

/**
 * The statements, among the flows of one file, that hold a structure step or a write on `table`, or
 * alter it or a sequence it owns without a step (ADR 0050 encoding i (7)).
 */
export const tableStatements = (
  flows: readonly StatementFlow[],
  table: TableIdentity,
): readonly number[] => [
  ...new Set(
    flows.flatMap((flow) =>
      (
        flow._tag === "StructureFlow"
          ? flow.steps.some((step) => stepTouches(step, table)) ||
            flow.touches?.some((item) => sameTable(item, table))
          : flow.write !== "none" && flow.target !== undefined && sameTable(flow.target, table)
      )
        ? [flow.statement]
        : [],
    ),
  ),
];

/** A finding about a statement, in the diagnostics channel (ADR 0048 Decision 3). */
export const flowDiagnostic = (
  flow: StatementFlow,
  finding: {
    readonly code: string;
    readonly column?: string;
    readonly message: string;
    readonly table?: TableIdentity;
  },
): DiffDiagnostic => ({
  code: finding.code,
  ...(finding.column === undefined ? {} : { column: finding.column }),
  ...(flow.document === undefined ? {} : { document: flow.document }),
  message: finding.message,
  side: "after",
  statement: flow.statement,
  table: finding.table ?? (flow._tag === "DataFlow" ? flow.target : undefined) ?? { name: "" },
});
