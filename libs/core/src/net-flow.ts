/**
 * The net flow of a file (ADR 0048 Decision 4): what each surviving column and row set holds, as
 * expressions over the schema the file starts from. It reads only flow values, never SQL text.
 */
import {
  columnsRead,
  conditionValues,
  generatedColumns,
  relations,
  statementGroups,
} from "./data-flow.ts";
import type {
  ColumnRef,
  Condition,
  DataFlow,
  RowShape,
  StatementFlow,
  StructureStep,
  ValueExpression,
} from "./data-flow.ts";
import { tableKey } from "./model.ts";
import type { DatabaseSchema, TableIdentity } from "./model.ts";
import { uniqueSorted } from "./values.ts";

type Location = Pick<DataFlow, "document" | "statement">;

export interface NetTable {
  /** Rows inserted next to the carried ones, per insert. */
  readonly added: readonly (Location & Pick<DataFlow, "assignments" | "rows">)[];
  readonly columns: readonly {
    readonly column: string;
    readonly content: ValueExpression;
    /** The statements that changed the content, in order. */
    readonly writers: readonly Location[];
  }[];
  /** The starting table whose rows this one carries; absent when it holds none of them. */
  readonly origin?: TableIdentity;
  /** The shape of the carried rows relative to `origin`. */
  readonly rows: RowShape;
  readonly table: TableIdentity;
}

/** One entry per table that exists after the file. */
export type NetFlow = readonly NetTable[];

interface NetColumn {
  readonly content: ValueExpression;
  /** Set while a column the file created still holds its creation content: any write drops it. */
  readonly fresh?: true;
  readonly writers: readonly Location[];
}

interface AddedRows {
  readonly location: Location;
  readonly rows: DataFlow["rows"];
  readonly values: ReadonlyMap<string, ValueExpression>;
}

/** Entries of `columns` and `added` are replaced, never mutated, so a shallow copy is a snapshot. */
interface TableState {
  added: AddedRows[];
  columns: Map<string, NetColumn>;
  /** Whether a data statement of the file inserted into the table. */
  inserted: boolean;
  origin: TableIdentity | undefined;
  rows: RowShape;
  table: TableIdentity;
}

type Tables = Map<string, TableState>;

/** The state of the fold, by table key, as a visitor of `foldFlows` reads it. */
export type FoldState = ReadonlyMap<string, Readonly<TableState>>;

/** The content of a column a statement reads; `undefined` when the net flow does not know it. */
type Read = (ref: ColumnRef) => ValueExpression | undefined;

const unknown: ValueExpression = { _tag: "Opaque", reads: [] };

/** Each column the values read, once. */
const readsIn = (values: readonly ValueExpression[]): readonly ColumnRef[] => {
  const found = new Map<string, ColumnRef>();
  for (const { column, table } of values.flatMap(columnsRead)) {
    found.set(JSON.stringify([tableKey(table), column]), { column, table });
  }
  return [...found.values()];
};

const composeReads = (reads: readonly ColumnRef[], read: Read): readonly ColumnRef[] =>
  readsIn(reads.map((ref) => read(ref) ?? unknown));

/** `value` with each column it reads replaced by that column's content. */
const compose = (value: ValueExpression, read: Read): ValueExpression => {
  switch (value._tag) {
    case "Column": {
      return read(value) ?? unknown;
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

const composeCondition = (condition: Condition, read: Read): Condition => {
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

const composeShape = (shape: RowShape, read: Read): RowShape =>
  shape._tag === "Filtered"
    ? { _tag: "Filtered", condition: composeCondition(shape.condition, read) }
    : shape;

/** The shape of rows shaped by `first`, then by `next`. */
const thenShape = (first: RowShape, next: RowShape): RowShape => {
  if (first._tag === "Total") {
    return next;
  }
  if (next._tag === "Total") {
    return first;
  }
  return first._tag === "Filtered" && next._tag === "Filtered"
    ? {
        _tag: "Filtered",
        condition: { _tag: "And", conditions: [first.condition, next.condition] },
      }
    : { _tag: "Opaque" };
};

const snapshot = (tables: Tables): Tables =>
  new Map(
    [...tables].map(([key, state]) => [
      key,
      { ...state, added: [...state.added], columns: new Map(state.columns) },
    ]),
  );

const carriedRead =
  (before: Tables): Read =>
  (ref) =>
    before.get(tableKey(ref.table))?.columns.get(ref.column)?.content;

/** Reads by one added row: its own table's columns come from its assignments. */
const addedRead =
  (before: Tables, table: TableIdentity, row: AddedRows | undefined): Read =>
  (ref) =>
    tableKey(ref.table) === tableKey(table)
      ? row?.values.get(ref.column)
      : carriedRead(before)(ref);

const written = (writers: readonly Location[], location: Location): readonly Location[] => {
  const last = writers.at(-1);
  return last?.document === location.document && last?.statement === location.statement
    ? writers
    : [...writers, location];
};

/** Each location once, in file order. */
const inOrder = (writers: readonly Location[]): readonly Location[] =>
  writers
    .toSorted((a, b) => (a.document ?? 0) - (b.document ?? 0) || a.statement - b.statement)
    .reduce(written, []);

/**
 * The new content of a column: `read` gives what the statement reads, `held` what the column holds
 * so far, which another write of the same statement to other rows may have changed.
 */
type Next = (read: Read, held: ValueExpression) => ValueExpression;

const composed =
  (value: ValueExpression): Next =>
  (read) =>
    compose(value, read);

/** Gives `column` the content `next`, in the carried rows and in each added row. */
const assign = (
  state: TableState,
  before: Tables,
  location: Location,
  column: string,
  next: Next,
) => {
  const found = state.columns.get(column);
  state.columns.set(column, {
    content: next(carriedRead(before), found?.content ?? unknown),
    writers: written(found?.writers ?? [], location),
  });
  const previous = before.get(tableKey(state.table))?.added;
  state.added = state.added.map((row, index) => ({
    ...row,
    values: new Map(row.values).set(
      column,
      next(addedRead(before, state.table, previous?.[index]), row.values.get(column) ?? unknown),
    ),
  }));
};

const self = (state: TableState, column: string): ColumnRef => ({ column, table: state.table });

/** An effect that is not modeled, on every column and row of the tables. */
const blur = (
  tables: Tables,
  location: Location,
  touched: "every table" | readonly TableIdentity[],
) => {
  const before = snapshot(tables);
  const states =
    touched === "every table"
      ? [...tables.values()]
      : uniqueSorted(touched, tableKey).flatMap((table) => tables.get(tableKey(table)) ?? []);
  for (const state of states) {
    for (const column of state.columns.keys()) {
      const value: ValueExpression = { _tag: "Opaque", reads: [self(state, column)] };
      assign(state, before, location, column, composed(value));
    }
    state.rows = { _tag: "Opaque" };
    state.added = state.added.map((row) => ({
      ...row,
      rows: { ...row.rows, shape: { _tag: "Opaque" } },
    }));
  }
};

const renameKey = <T>(map: ReadonlyMap<string, T>, from: string, to: string) =>
  new Map([...map].map(([key, value]) => [key === from ? to : key, value]));

const renameColumn = (state: TableState, from: string, to: string) => {
  state.columns = renameKey(state.columns, from, to);
  state.added = state.added.map((row) => ({ ...row, values: renameKey(row.values, from, to) }));
};

const applyStep = (tables: Tables, before: Tables, location: Location, step: StructureStep) => {
  switch (step._tag) {
    case "TableCreated": {
      tables.set(tableKey(step.table), {
        added: [],
        columns: new Map(
          step.columns.map(({ column, content }) => [
            column,
            { content: compose(content, carriedRead(before)), fresh: true, writers: [location] },
          ]),
        ),
        inserted: false,
        origin: undefined,
        rows: { _tag: "Total" },
        table: step.table,
      });
      break;
    }
    case "TableRenamed": {
      // The snapshot follows too: later steps of the statement use the new name.
      for (const map of [tables, before]) {
        const state = map.get(tableKey(step.from));
        if (state) {
          map.delete(tableKey(step.from));
          map.set(tableKey(step.to), { ...state, table: step.to });
        }
      }
      break;
    }
    case "TableDropped": {
      tables.delete(tableKey(step.table));
      break;
    }
    case "ColumnRenamed": {
      for (const map of [tables, before]) {
        const state = map.get(tableKey(step.table));
        if (state) {
          renameColumn(state, step.from, step.to);
        }
      }
      break;
    }
    case "ColumnDropped": {
      const state = tables.get(tableKey(step.table));
      if (state) {
        state.columns.delete(step.column);
        state.added = state.added.map((row) => {
          const values = new Map(row.values);
          values.delete(step.column);
          return { ...row, values };
        });
      }
      break;
    }
    case "ColumnAdded":
    case "ColumnConverted":
    case "ColumnRecomputed": {
      const state = tables.get(tableKey(step.table));
      if (state) {
        const value: ValueExpression =
          step._tag === "ColumnAdded"
            ? step.content
            : step._tag === "ColumnConverted"
              ? step.value
              : { _tag: "Opaque", reads: step.reads.map((column) => self(state, column)) };
        assign(state, before, location, step.column, composed(value));
        if (step._tag === "ColumnAdded") {
          state.columns.set(step.column, { ...state.columns.get(step.column)!, fresh: true });
        }
      }
      break;
    }
    case "Opaque": {
      blur(tables, location, step.tables);
      break;
    }
    case "ColumnMaterialized":
    case "TypeDropped": {
      break;
    }
  }
};

const applyUpdate = (
  state: TableState,
  before: Tables,
  location: Location,
  { assignments, rows }: DataFlow,
) => {
  const { shape, sources } = rows;
  const own =
    sources.length === 1 &&
    tableKey(sources[0]!) === tableKey(state.table) &&
    (shape._tag === "Total" || shape._tag === "Filtered");
  for (const { column, value } of assignments) {
    if (!state.columns.has(column)) {
      continue;
    }
    let next = composed(value);
    if (!own) {
      const conditionReads =
        shape._tag === "Filtered" ? conditionValues(shape.condition).flatMap(columnsRead) : [];
      next = (read, held) => ({
        _tag: "Opaque",
        reads: readsIn([
          ...[...columnsRead(value), ...conditionReads].map((ref) => read(ref) ?? unknown),
          held,
        ]),
      });
    } else if (shape._tag === "Filtered") {
      next = (read, held) => ({
        _tag: "Case",
        branches: [
          // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
          { then: compose(value, read), when: composeCondition(shape.condition, read) },
        ],
        else: held,
      });
    }
    assign(state, before, location, column, next);
  }
};

const holdsRows = (state: TableState) => state.origin !== undefined || state.added.length > 0;

const applyInsert = (
  tables: Tables,
  before: Tables,
  state: TableState,
  location: Location,
  { assignments, rows }: DataFlow,
) => {
  const [first, ...others] = rows.sources;
  const source = first && others.length === 0 ? before.get(tableKey(first)) : undefined;
  const values = (read: Read) =>
    new Map(assignments.map(({ column, value }) => [column, compose(value, read)]));
  if (source && rows.shape._tag !== "Opaque" && !holdsRows(state)) {
    // A copy: the source's rows, the added ones included, become the table's rows.
    state.origin = source.origin;
    state.rows = thenShape(source.rows, composeShape(rows.shape, carriedRead(before)));
    state.added = source.added.map((row) => {
      const read = addedRead(before, source.table, row);
      return {
        location: row.location,
        rows: {
          shape: thenShape(row.rows.shape, composeShape(rows.shape, read)),
          sources: row.rows.sources,
        },
        values: values(read),
      };
    });
    const contents = values(carriedRead(before));
    for (const { column, value } of assignments) {
      const found = state.columns.get(column);
      if (found) {
        // What changed the values the copy reads changed this column's content too.
        const read = columnsRead(value).flatMap(
          (ref) => before.get(tableKey(ref.table))?.columns.get(ref.column)?.writers ?? [],
        );
        state.columns.set(column, {
          content: contents.get(column)!,
          writers: written(inOrder([...found.writers, ...read]), location),
        });
      }
    }
    return;
  }
  const inserted: AddedRows = {
    location,
    rows: { shape: composeShape(rows.shape, carriedRead(before)), sources: rows.sources },
    values: values(carriedRead(before)),
  };
  // Conflict handling may skip, replace or update the rows already there.
  if (rows.shape._tag === "Opaque" && holdsRows(state)) {
    blur(tables, location, [state.table]);
  }
  state.added = [...state.added, inserted];
};

const removeRows = (state: TableState, before: Tables, { rows, write }: DataFlow) => {
  const { shape } = rows;
  if (write === "truncate" || shape._tag === "Total") {
    state.added = [];
    state.origin = undefined;
    state.rows = { _tag: "Total" };
    return;
  }
  const kept = (read: Read): RowShape =>
    shape._tag === "Filtered"
      ? {
          _tag: "Filtered",
          condition: { _tag: "Not", condition: composeCondition(shape.condition, read) },
        }
      : { _tag: "Opaque" };
  state.rows = thenShape(state.rows, kept(carriedRead(before)));
  const previous = before.get(tableKey(state.table))?.added;
  state.added = state.added.map((row, index) => ({
    ...row,
    rows: {
      ...row.rows,
      shape: thenShape(row.rows.shape, kept(addedRead(before, state.table, previous?.[index]))),
    },
  }));
};

const isInsert = (flow: StatementFlow): flow is DataFlow =>
  flow._tag === "DataFlow" && flow.write === "insert" && !flow.guard;

/** The write of `flow` to its target, without its side writes. */
const applyData = (tables: Tables, before: Tables, location: Location, flow: DataFlow) => {
  const { target, write } = flow;
  const state =
    !flow.guard && write !== "none" && target ? tables.get(tableKey(target)) : undefined;
  if (!state) {
    return;
  }
  if (write === "update") {
    applyUpdate(state, before, location, flow);
  } else if (write === "insert") {
    applyInsert(tables, before, state, location, flow);
    state.inserted = true;
  } else {
    removeRows(state, before, flow);
  }
};

/** Applies the flows of one statement, which all read `before`, the state it starts from. */
const applyStatement = (
  tables: Tables,
  before: Tables,
  location: Location,
  group: readonly StatementFlow[],
) => {
  // Inserts come last: no other write of the statement sees the rows it adds.
  for (const flow of [...group.filter((flow) => !isInsert(flow)), ...group.filter(isInsert)]) {
    if (flow._tag === "DataFlow") {
      applyData(tables, before, location, flow);
    } else {
      for (const step of flow.steps) {
        applyStep(tables, before, location, step);
      }
    }
  }
  // Then side writes: triggers and actions may reach any row the statement leaves.
  for (const flow of group) {
    if (flow._tag === "DataFlow" && !flow.guard) {
      const unknownTarget = flow.write !== "none" && !flow.target;
      blur(tables, location, unknownTarget ? "every table" : flow.sideWrites);
    }
  }
};

/**
 * Makes each still-generated column `Opaque` over its current reads when the statement that took
 * `before` wrote one of them.
 */
const recompute = (
  tables: Tables,
  before: Tables,
  generated: ReturnType<typeof generatedColumns>,
  location: Location,
  group: readonly StatementFlow[],
) => {
  const after = snapshot(tables);
  // An insert writes its added rows only, which leaves the target's column entries as they were.
  const inserts = group.filter(isInsert);
  for (const [key, state] of tables) {
    const previous = before.get(key)?.columns;
    const written = (name: string) =>
      inserts.some(
        ({ assignments, target }) =>
          target && tableKey(target) === key && assignments.some(({ column }) => column === name),
      ) ||
      (previous !== undefined &&
        state.columns.has(name) &&
        state.columns.get(name) !== previous.get(name));
    for (const [column, reads] of generated.get(key) ?? []) {
      if (reads.some(written)) {
        const value: ValueExpression = {
          _tag: "Opaque",
          reads: reads.map((name) => self(state, name)),
        };
        assign(state, after, location, column, composed(value));
      }
    }
  }
};

const toNetTable = ({ added, columns, origin, rows, table }: TableState): NetTable => ({
  added: added.map(({ location, rows, values }) => ({
    ...location,
    assignments: [...values].map(([column, value]) => ({ column, value })),
    rows,
  })),
  columns: [...columns].map(([column, { content, writers }]) => ({ column, content, writers })),
  ...(origin ? { origin } : {}),
  rows,
  table,
});

interface FoldInput {
  readonly flows: readonly StatementFlow[];
  readonly schema: DatabaseSchema;
}

/** `composeFlows`, showing `visit` the flows of each statement and the state before it. */
export const foldFlows = (
  { flows, schema }: FoldInput,
  visit?: (group: readonly StatementFlow[], tables: FoldState) => void,
): NetFlow => {
  const tables: Tables = new Map(
    relations(schema).map(({ columns, identity }) => [
      tableKey(identity),
      {
        added: [],
        columns: new Map(
          columns.map(({ key }) => [
            key,
            { content: { _tag: "Column", column: key, table: identity }, writers: [] },
          ]),
        ),
        inserted: false,
        origin: identity,
        rows: { _tag: "Total" },
        table: identity,
      },
    ]),
  );
  let end = 0;
  for (const group of statementGroups(flows)) {
    const { document, statement } = group[0]!;
    const location: Location = { ...(document === undefined ? {} : { document }), statement };
    end += group.length;
    visit?.(group, tables);
    const before = snapshot(tables);
    applyStatement(tables, before, location, group);
    recompute(tables, before, generatedColumns(flows.slice(0, end)), location, group);
  }
  return [...tables.values()].map(toNetTable);
};

/**
 * Folds the flows of one file, in order, from `schema`, the schema the file starts from. Each read
 * of a statement, by any of its flows, sees the content from before the statement.
 */
export const composeFlows = (input: FoldInput): NetFlow => foldFlows(input);
