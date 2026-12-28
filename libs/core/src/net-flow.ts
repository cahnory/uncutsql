/**
 * The net flow of a file (ADR 0048 Decision 4): what each surviving column and row set holds, as
 * expressions over the schema the file starts from. It reads only flow values, never SQL text.
 */
import {
  backedUpdateOf,
  columnsRead,
  conditionValues,
  flowHasNonInputRead,
  generatedColumns,
  normalizedShape,
  relations,
  sameTable,
  statementGroups,
  versionClass,
} from "./data-flow.ts";
import type {
  ColumnRef,
  Condition,
  DataFlow,
  RowShape,
  StatementFlow,
  StructureStep,
  ValueExpression,
  VersionedColumnRef,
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
type Read = (ref: VersionedColumnRef) => ValueExpression | undefined;

const unknown: ValueExpression = { _tag: "Opaque", reads: [] };

/**
 * Each column the values read, once, at the input version: read versions erase here, after
 * resolution, explicit 0 included (ADR 0065 Decision 3.5).
 */
const readsIn = (values: readonly ValueExpression[]): readonly ColumnRef[] => {
  const found = new Map<string, ColumnRef>();
  for (const { column, table } of values.flatMap(columnsRead)) {
    found.set(JSON.stringify([tableKey(table), column]), { column, table });
  }
  return [...found.values()];
};

const composeReads = (reads: readonly VersionedColumnRef[], read: Read): readonly ColumnRef[] =>
  readsIn(reads.map((ref) => read(ref) ?? unknown));

/** The statement-local assignment history of one row class: column → latest ordinal and content. */
type History = Map<string, { readonly content: ValueExpression; readonly ordinal: number }>;

/**
 * `input` with statement-local version resolution (ADR 0065 Decision 3.5): input versions read the
 * statement-before snapshot; positive versions read only the row class's local history, at their
 * column's latest prior ordinal; malformed and unbacked versions read nothing, so composition
 * lowers them to the canonical unknown `Opaque`, never to the input.
 */
const versionedRead =
  (input: Read, history: History | undefined, table: TableIdentity): Read =>
  (ref) => {
    switch (versionClass(ref)) {
      case "input": {
        return input(ref);
      }
      case "malformed": {
        return undefined;
      }
      case "positive": {
        const entry = history?.get(ref.column);
        return entry !== undefined && sameTable(ref.table, table) && entry.ordinal === ref.version
          ? entry.content
          : undefined;
      }
    }
  };

/** How a flow application wraps its row-class input readers with version resolution. */
type WrapRead = (input: Read, row: AddedRows | undefined, index: number) => Read;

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
  wrapRead?: WrapRead,
) => {
  const found = state.columns.get(column);
  const carried = carriedRead(before);
  state.columns.set(column, {
    content: next(wrapRead ? wrapRead(carried, undefined, -1) : carried, found?.content ?? unknown),
    writers: written(found?.writers ?? [], location),
  });
  const previous = before.get(tableKey(state.table))?.added;
  state.added = state.added.map((row, index) => {
    const added = addedRead(before, state.table, previous?.[index]);
    return {
      ...row,
      values: new Map(row.values).set(
        column,
        next(wrapRead ? wrapRead(added, row, index) : added, row.values.get(column) ?? unknown),
      ),
    };
  });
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

const applyStep = (
  tables: Tables,
  before: Tables,
  location: Location,
  step: StructureStep,
  versioned: boolean,
) => {
  switch (step._tag) {
    case "TableCreated": {
      const carried = carriedRead(before);
      const read = versioned ? versionedRead(carried, undefined, step.table) : carried;
      tables.set(tableKey(step.table), {
        added: [],
        columns: new Map(
          step.columns.map(({ column, content }) => [
            column,
            { content: compose(content, read), fresh: true, writers: [location] },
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
        assign(
          state,
          before,
          location,
          step.column,
          composed(value),
          versioned ? (input: Read) => versionedRead(input, undefined, step.table) : undefined,
        );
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
  flow: DataFlow,
  backed: boolean,
) => {
  const { assignments, rows } = flow;
  // Absent/0-only flows run the pre-version composition unchanged; positive or malformed read
  // versions take the version-aware readers (ADR 0065 Decision 3.5).
  const versioned = flowHasNonInputRead(flow);
  const shape = normalizedShape(rows.shape);
  // A top-level condition holding a positive or malformed read version selects statement-local
  // content: the row shape is exactly Opaque for every consumer, carried and added rows alike
  // (ADR 0065 Decision 3.5). An already-Opaque shape is left as it is.
  if (rows.shape._tag === "Filtered" && shape._tag === "Opaque") {
    state.rows = { _tag: "Opaque" };
    state.added = state.added.map((row) => ({
      ...row,
      rows: { ...row.rows, shape: { _tag: "Opaque" } },
    }));
  }
  const { sources } = rows;
  const own =
    sources.length === 1 &&
    tableKey(sources[0]!) === tableKey(state.table) &&
    (shape._tag === "Total" || shape._tag === "Filtered");
  // The statement-local history of each row class, filled only for the group's backed update:
  // independent latest-value maps for the carried content and for every added row.
  const backing = versioned && backed;
  const carriedHistory: History = new Map();
  const addedHistories: History[] = state.added.map(() => new Map());
  const wrapRead: WrapRead | undefined = versioned
    ? (input, row, index) =>
        versionedRead(
          input,
          backing ? (row === undefined ? carriedHistory : addedHistories[index]!) : undefined,
          state.table,
        )
    : undefined;
  for (const { column, value } of assignments) {
    if (!state.columns.has(column)) {
      continue;
    }
    let next = composed(value);
    if (!own) {
      // The reads come from the original shape: the normalized Opaque shape holds no condition,
      // and its reads are resolved through the versioned reader before versions erase in readsIn.
      const conditionReads =
        rows.shape._tag === "Filtered"
          ? conditionValues(rows.shape.condition).flatMap(columnsRead)
          : [];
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
    assign(state, before, location, column, next, wrapRead);
    if (backing) {
      // History entries are the fully composed, version-free contents just written; a Total shape
      // adds no filter wrapper. Recorded after the write, so a read sees earlier assignments only.
      carriedHistory.set(column, {
        content: state.columns.get(column)!.content,
        ordinal: (carriedHistory.get(column)?.ordinal ?? 0) + 1,
      });
      state.added.forEach((row, index) => {
        const history = addedHistories[index]!;
        history.set(column, {
          content: row.values.get(column) ?? unknown,
          ordinal: (history.get(column)?.ordinal ?? 0) + 1,
        });
      });
    }
  }
};

const holdsRows = (state: TableState) => state.origin !== undefined || state.added.length > 0;

const applyInsert = (
  tables: Tables,
  before: Tables,
  state: TableState,
  location: Location,
  flow: DataFlow,
) => {
  const { assignments, rows } = flow;
  // Inserts are never backed: positive or malformed read versions resolve to unknown, not input.
  const versioned = flowHasNonInputRead(flow);
  const shape = normalizedShape(rows.shape);
  const wrap = (input: Read): Read =>
    versioned ? versionedRead(input, undefined, state.table) : input;
  const carried = wrap(carriedRead(before));
  const [first, ...others] = rows.sources;
  const source = first && others.length === 0 ? before.get(tableKey(first)) : undefined;
  const values = (read: Read) =>
    new Map(assignments.map(({ column, value }) => [column, compose(value, read)]));
  if (source && shape._tag !== "Opaque" && !holdsRows(state)) {
    // A copy: the source's rows, the added ones included, become the table's rows.
    state.origin = source.origin;
    state.rows = thenShape(source.rows, composeShape(shape, carried));
    state.added = source.added.map((row) => {
      const read = wrap(addedRead(before, source.table, row));
      return {
        location: row.location,
        rows: {
          shape: thenShape(row.rows.shape, composeShape(shape, read)),
          sources: row.rows.sources,
        },
        values: values(read),
      };
    });
    const contents = values(carried);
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
    rows: { shape: composeShape(shape, carried), sources: rows.sources },
    values: values(carried),
  };
  // Conflict handling may skip, replace or update the rows already there.
  if (shape._tag === "Opaque" && holdsRows(state)) {
    blur(tables, location, [state.table]);
  }
  state.added = [...state.added, inserted];
};

const removeRows = (state: TableState, before: Tables, flow: DataFlow) => {
  const { rows, write } = flow;
  // Deletes are never backed: positive or malformed read versions resolve to unknown, not input.
  const versioned = flowHasNonInputRead(flow);
  const shape = normalizedShape(rows.shape);
  const wrap = (input: Read): Read =>
    versioned ? versionedRead(input, undefined, state.table) : input;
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
  state.rows = thenShape(state.rows, kept(wrap(carriedRead(before))));
  const previous = before.get(tableKey(state.table))?.added;
  state.added = state.added.map((row, index) => ({
    ...row,
    rows: {
      ...row.rows,
      shape: thenShape(
        row.rows.shape,
        kept(wrap(addedRead(before, state.table, previous?.[index]))),
      ),
    },
  }));
};

const isInsert = (flow: StatementFlow): flow is DataFlow =>
  flow._tag === "DataFlow" && flow.write === "insert" && !flow.guard;

/** The write of `flow` to its target, without its side writes. */
const applyData = (
  tables: Tables,
  before: Tables,
  location: Location,
  flow: DataFlow,
  backed: DataFlow | undefined,
) => {
  const { target, write } = flow;
  const state =
    !flow.guard && write !== "none" && target ? tables.get(tableKey(target)) : undefined;
  if (!state) {
    return;
  }
  if (write === "update") {
    applyUpdate(state, before, location, flow, backed === flow);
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
  // The one flow whose positive read versions this statement backs, on the groups output.
  const backed = backedUpdateOf(group);
  // Inserts come last: no other write of the statement sees the rows it adds.
  for (const flow of [...group.filter((flow) => !isInsert(flow)), ...group.filter(isInsert)]) {
    if (flow._tag === "DataFlow") {
      applyData(tables, before, location, flow, backed);
    } else {
      // Structure steps are never backed: versioned reads in their contents resolve to unknown.
      const versioned = flowHasNonInputRead(flow);
      for (const step of flow.steps) {
        applyStep(tables, before, location, step, versioned);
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

/** `ref` without its statement-local read version, which net output never carries (0 included). */
const eraseRef = <T extends VersionedColumnRef>(ref: T): T => {
  if (ref.version === undefined) {
    return ref;
  }
  const { version: _version, ...rest } = ref;
  return rest as T;
};

/**
 * `value` with every read version erased, after resolution (ADR 0065 Decision 3.5). Literal data
 * is data, never a read position, so it is never touched; unchanged values keep their identity.
 */
const eraseValue = (value: ValueExpression): ValueExpression => {
  switch (value._tag) {
    case "Column": {
      return eraseRef(value);
    }
    case "Opaque": {
      return value.reads.some((ref) => ref.version !== undefined)
        ? { ...value, reads: value.reads.map(eraseRef) }
        : value;
    }
    case "Convert": {
      const inner = eraseValue(value.value);
      return inner === value.value ? value : { ...value, value: inner };
    }
    case "Call": {
      const args = value.args.map(eraseValue);
      return args.every((arg, at) => arg === value.args[at]) ? value : { ...value, args };
    }
    case "Case": {
      const branches = value.branches.map((branch) => ({
        // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
        then: eraseValue(branch.then),
        when: eraseCondition(branch.when),
      }));
      const otherwise = eraseValue(value.else);
      return branches.every(
        (branch, at) =>
          branch.then === value.branches[at]!.then && branch.when === value.branches[at]!.when,
      ) && otherwise === value.else
        ? value
        : { ...value, branches, else: otherwise };
    }
    default: {
      return value;
    }
  }
};

/** `condition` with every read version erased, after resolution; see `eraseValue`. */
const eraseCondition = (condition: Condition): Condition => {
  switch (condition._tag) {
    case "IsNull": {
      const value = eraseValue(condition.value);
      return value === condition.value ? condition : { ...condition, value };
    }
    case "Compare": {
      const left = eraseValue(condition.left);
      const right = eraseValue(condition.right);
      return left === condition.left && right === condition.right
        ? condition
        : { ...condition, left, right };
    }
    case "And":
    case "Or": {
      const conditions = condition.conditions.map(eraseCondition);
      return conditions.every((item, at) => item === condition.conditions[at])
        ? condition
        : { ...condition, conditions };
    }
    case "Not": {
      const inner = eraseCondition(condition.condition);
      return inner === condition.condition ? condition : { _tag: "Not", condition: inner };
    }
    case "OpaqueCondition": {
      return condition.reads.some((ref) => ref.version !== undefined)
        ? { ...condition, reads: condition.reads.map(eraseRef) }
        : condition;
    }
  }
};

/** `shape` with every read version erased, after resolution; see `eraseValue`. */
const eraseShape = (shape: RowShape): RowShape => {
  if (shape._tag !== "Filtered") {
    return shape;
  }
  const condition = eraseCondition(shape.condition);
  return condition === shape.condition ? shape : { ...shape, condition };
};

/** `rows` with its shape's read versions erased, after resolution; see `eraseValue`. */
const eraseRows = (rows: DataFlow["rows"]): DataFlow["rows"] => {
  const shape = eraseShape(rows.shape);
  return shape === rows.shape ? rows : { ...rows, shape };
};

const toNetTable = ({ added, columns, origin, rows, table }: TableState): NetTable => ({
  added: added.map(({ location, rows, values }) => ({
    ...location,
    assignments: [...values].map(([column, value]) => ({ column, value: eraseValue(value) })),
    rows: eraseRows(rows),
  })),
  columns: [...columns].map(([column, { content, writers }]) => ({
    column,
    content: eraseValue(content),
    writers,
  })),
  ...(origin ? { origin } : {}),
  rows: eraseShape(rows),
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
