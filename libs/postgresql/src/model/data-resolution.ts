// Name resolution and read/write sets of data statements (ADR 0046 Decisions 1.2–1.4). A data
// statement changes no structure: its names must resolve in the structure at the statement.
// Queries resolve through `unresolvedNames`, the walk that `INSERT … SELECT` and views use.
import { NotModelledYet, tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseTable,
  DataStatementPart,
  DataStatementSet,
  DataStatementUse,
  FiringWrite,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord, taggedNodes } from "@uncutsql/core/utils";

import type { CopyFrom } from "../codecs/copy.ts";
import { assignedColumns } from "../codecs/data-statements.ts";
import type {
  ConflictTarget,
  Delete,
  Returning,
  SetClause,
  Truncate,
  Update,
  Value,
} from "../codecs/data-statements.ts";
import type { Indirection } from "../codecs/data-statements.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type { Merge, MergeAction } from "../codecs/merge.ts";
import { resultCount } from "../codecs/query/result-count.ts";
import { isCteWrite } from "../codecs/query/types.ts";
import type { WithClause } from "../codecs/query/types.ts";
import type { RefreshMaterializedView } from "../codecs/refresh-materialized-view.ts";
import type { Insert, LockTable, QueryStatement } from "../codecs/session-data.ts";
import { identitySequenceOf } from "../migration/names.ts";
import { aggregateSupports } from "./aggregates.ts";
import {
  arbiterRefusal,
  columnsOf,
  holderOfName,
  missingColumn,
  tableEntry,
  truncatedTables,
} from "./alterations.ts";
import type { Refusal, Structure } from "./alterations.ts";
import { builtinFunctions } from "./builtin-catalog.ts";
import { mergeSides, queryColumns, unresolvedNames } from "./column-uses.ts";
import type { MergeSides, NameReads, ReturningReads } from "./column-uses.ts";
import { hasInsteadOfInsert } from "./copy.ts";
import type { DataType } from "./data-type.ts";
import { castFunction, isCastFunction } from "./declared-casts.ts";
import { mapReferences } from "./derived-tables.ts";
import { baseOf, defaultKey, domainChecks } from "./domains.ts";
import { isAggregate } from "./functions.ts";
import { defaultNamespace, relationIdentity } from "./identity.ts";
import { termColumn } from "./indexes.ts";
import { treeDescendantKeys } from "./inheritance.ts";
import {
  isOperatorFunction,
  operatorFunctionKey,
  operatorFunctionTypes,
  operatorReference,
  visibleOperators,
} from "./operators.ts";
import { foreignKeyActions } from "./partition-foreign-keys.ts";
import { treeRelations, writtenKeys } from "./partition-tree.ts";
import { isPartitioned } from "./partitioning.ts";
import { hasRowSecurity, policiesFor } from "./policies.ts";
import type { PolicyOn } from "./policies.ts";
import { cteQuery, partCtes } from "./query-nodes.ts";
import { relationOfKey } from "./scopes.ts";
import type { ColumnsOf, Entry, UnresolvedName } from "./scopes.ts";
import { wordOperators } from "./statement-names.ts";
import {
  externalTable,
  lockRefusal,
  temporaryOf,
  temporarySchema,
  undeclared,
} from "./temporary-tables.ts";
import type { Temporaries } from "./temporary-tables.ts";
import { subfieldProblem } from "./types.ts";
import { viewPath, writtenViewColumns } from "./view-writes.ts";
import type { ViewLevel, ViewOperation, ViewPath } from "./view-writes.ts";
import { isMaterialized, resolveQuery, rewriteReferences, viewDefaults } from "./views.ts";

export type DataStatement =
  | CopyFrom
  | Delete
  | Insert
  | LockTable
  | Merge
  | QueryStatement
  | RefreshMaterializedView
  | Truncate
  | Update;

const mergeOperations: Partial<Record<MergeAction["_tag"], ViewOperation>> = {
  MergeDelete: "delete",
  MergeInsert: "insert",
  MergeUpdate: "update",
};

/** The `SET` lists of the `UPDATE` actions of a `MERGE`, as one. */
export const mergeAssignments = ({ whens }: Merge): readonly SetClause[] =>
  whens.flatMap(({ action }) => (action._tag === "MergeUpdate" ? action.assignments : []));

/** A name of a data statement that does not resolve, with the object it is reported on. */
export interface DataRefusal {
  readonly identity: TableIdentity;
  readonly refusal: Refusal;
  /** The statement as messages write it: `UPDATE public.t`. */
  readonly verb: string;
}

/** What a data statement reads, writes and overwrites (`DataStatementUse` without its print). */
export interface DataFacts {
  readonly kind: DataStatementUse["kind"];
  readonly overwrites: DataStatementUse["overwrites"];
  /** The writes of the data-modifying CTEs, in order; their reads and writes are joined below. */
  readonly parts?: readonly DataStatementPart[];
  readonly reads: DataStatementSet;
  readonly target?: TableIdentity;
  readonly writes: DataStatementSet;
}

/** The first scope level of a node: entries, then a `FROM` item (ADR 0054 Decision 3.2). */
export interface NodeScope {
  readonly entries: readonly Entry[];
  readonly from?: unknown;
  readonly merge?: MergeSides;
}

/** A `WHERE` of a written view, over the relation that view selects from. */
export interface ViewFilter {
  readonly alias: string;
  /** The names it reads the base table's columns by. */
  readonly columnAliases: readonly string[];
  readonly condition: Expression;
  readonly scope: NodeScope;
}

/**
 * A condition that each row a write through a view inserts or updates must satisfy, or the
 * statement aborts (44000): the `WHERE` of `view`, checked by a check option (ADR 0061 Decision
 * 4.2). Recorded for the language service; not a fit question.
 */
export interface ViewCheck extends ViewFilter {
  readonly view: TableIdentity;
}

/** How a write to a view is done (ADR 0054 Decision 5.2). */
export type ViewWrite =
  /** The `INSTEAD OF` trigger of `on` writes. */
  | { readonly _tag: "Trigger"; readonly on: TableIdentity }
  /** The base table is written. */
  | {
      readonly _tag: "Table";
      /** The name and the column names the statement reads the base table by. */
      readonly alias: string;
      /** The base column that a view column is. */
      readonly baseName: (name: string) => string;
      /** The checked conditions, from the base table up. */
      readonly checks: readonly ViewCheck[];
      readonly columnAliases: readonly string[];
      /**
       * The view column default that fills a base column an `INSERT` omits, by base column: that
       * of the highest view that has one (ADR 0061 Decision 4.3).
       */
      readonly defaults: ReadonlyMap<string, Constraint>;
      readonly filters: readonly ViewFilter[];
      readonly levels: readonly ViewLevel[];
      /** The statement with its target and written columns named on the base table. */
      readonly statement: Delete | Insert | Merge | Update;
    };

/** What filters the rows of a table with row security enabled (ADR 0061 Decision 12.2). */
export interface RowSecurity {
  /** What the `USING` of the policies of the statement's command read: the rows it matches. */
  readonly matched: readonly { readonly column: string; readonly table: TableIdentity }[];
  /** What the `USING` of the `SELECT` policies read: the rows a read sees. */
  readonly select: readonly { readonly column: string; readonly table: TableIdentity }[];
}

/** A table a statement updates or deletes from, which a publication may refuse (Decision 11.4). */
export interface ReplicaWrite {
  readonly action: "delete" | "update";
  readonly identity: TableIdentity;
  /** The statement as messages write it: `UPDATE public.t`. */
  readonly verb: string;
}

export interface DataResolution {
  /** Every call the statement runs (`runCalls`): what the volatile-call rule reads. */
  readonly calls: readonly unknown[];
  readonly facts: DataFacts;
  /** Whether a read cannot be enumerated: every column of a relation whose columns are unknown. */
  readonly opaque: boolean;
  /**
   * The columns `node` alone reads. `scope` is its first scope level: by default the written table
   * and the `FROM` or `USING` item (for an `INSERT`, the table and `excluded`).
   */
  readonly readsOf: (
    node: unknown,
    scope?: NodeScope,
  ) => readonly { readonly column: string; readonly table: TableIdentity }[];
  readonly refusals: readonly DataRefusal[];
  /** The updates and deletes the statement runs, its data-modifying CTEs first, in order. */
  readonly replicaWrites: readonly ReplicaWrite[];
  /** The tables of the statement with row security enabled, by `tableKey`. */
  readonly rowSecurity: ReadonlyMap<string, RowSecurity>;
  /** The scope of a `FROM` item alone, for `readsOf`. */
  readonly scopeOf: (item: unknown) => NodeScope;
  /** The scope of a clause of a `MERGE` that sees `sides`, for `readsOf`. */
  readonly sidesOf: (sides: MergeSides) => NodeScope;
  /** The reads without those of an `INSERT`'s `RETURNING`: what its rows and values come from. */
  readonly sourceReads: {
    readonly columns: readonly { readonly column: string; readonly table: TableIdentity }[];
    readonly tables: readonly TableIdentity[];
  };
  /** Present for a write to a view. */
  readonly view?: ViewWrite;
}

const kinds = {
  CopyFrom: "insert",
  Delete: "delete",
  Insert: "insert",
  LockTable: "lock",
  QueryStatement: "query",
  // The rows of a materialized view are no authored data: the statement is told as a query, which
  // writes no table (ADR 0061 Decision 5.4).
  RefreshMaterializedView: "query",
  Truncate: "truncate",
  Update: "update",
} as const;

const writeVerbs = {
  Delete: "DELETE FROM",
  Insert: "INSERT INTO",
  Merge: "MERGE INTO",
  Update: "UPDATE",
} as const;

/** The leading word of a query, as messages write it. */
export const queryVerb = ({ query }: QueryStatement): string =>
  query.body._tag === "ValuesBody"
    ? "VALUES"
    : query.body._tag === "TableBody"
      ? "TABLE"
      : "SELECT";

const labelOf = ({ name, schema }: TableIdentity): string => `${schema}.${name}`;

/** Each table once, in the order first named. */
const tables = (items: readonly TableIdentity[]): readonly TableIdentity[] => [
  ...new Map(items.map((item) => [tableKey(item), item])).values(),
];

/**
 * Every unqualified table name that a temporary table holds reads `pg_temp` before `public`.
 * `ctes` are the CTE names `node` sees from outside it.
 */
export const qualified = <Node>(
  node: Node,
  temporaries: Temporaries,
  ctes?: ReadonlySet<string>,
): Node =>
  resolveQuery(
    rewriteReferences(
      node,
      (reference, cte) =>
        !cte && reference["schema"] === undefined && temporaries.has(reference["table"] as string)
          ? { ...reference, schema: temporarySchema }
          : reference,
      ctes,
    ) as Node,
    ctes,
  );

/** Whether `node` writes a cast: `CAST`, `::`, `type 'text'` or `type(value)` (any call may be one). */
const castsWritten = (node: unknown): boolean =>
  ["CastExpression", "TypedLiteral", "FunctionCall"].some(
    (tag) => taggedNodes(node, tag).length > 0,
  );

/** An operator a node runs: its name, schema when written, and operand count. */
interface OperatorUse {
  readonly arity: 1 | 2;
  readonly name: string;
  readonly schema?: string;
}

/** The operators `node` can run, in every expression it holds (the comparison forms included). */
const operatorUses = (node: unknown): readonly OperatorUse[] => {
  if (Array.isArray(node)) {
    return node.flatMap(operatorUses);
  }
  if (!isRecord(node)) {
    return [];
  }
  const binary = (name: string, schema?: unknown): OperatorUse => ({
    arity: 2,
    name,
    ...(typeof schema === "string" ? { schema } : {}),
  });
  const own = ((): readonly OperatorUse[] => {
    const operator = node["operator"];
    switch (node["_tag"]) {
      case "BinaryExpression":
      case "QuantifiedComparison":
      case "QuantifiedSubquery": {
        return typeof operator === "string"
          ? [binary(wordOperators[operator] ?? operator, node["schema"])]
          : [];
      }
      case "UnaryExpression": {
        return typeof operator === "string"
          ? [
              {
                arity: 1,
                name: operator,
                ...(typeof node["schema"] === "string" ? { schema: node["schema"] } : {}),
              },
            ]
          : [];
      }
      case "DistinctExpression":
      case "InExpression":
      case "InSubquery": {
        return [binary("="), binary("<>")];
      }
      case "BetweenExpression": {
        return [binary(">="), binary("<=")];
      }
      case "PatternExpression": {
        return node["operator"] === "SIMILAR TO"
          ? []
          : node["operator"] === "ILIKE"
            ? [binary("~~*"), binary("!~~*")]
            : [binary("~~"), binary("!~~")];
      }
      default: {
        return [];
      }
    }
  })();
  return [...own, ...Object.values(node).flatMap(operatorUses)];
};

/**
 * The declared and declared external functions `node` calls, matched by name and schema, and with
 * `operators` those of the declared operators it can run (ADR 0073 Decision 3.4: an operator call
 * is a call of its function; sound before exact, every visible operator of the name and arity
 * counts), and the functions of the declared casts it can run (ADR 0073 Decision 5.3, as for
 * operators: an assignment or implicit cast may run in any statement, an explicit one where the node
 * writes a cast). Only the volatile-call rule reads the operators and casts: a condition with one
 * is opaque instead.
 */
const declaredCalled = (node: unknown, structure: Structure, operators: boolean) => {
  const declared = [...structure.functions.values(), ...structure.declaredExternalFunctions];
  const operated = (operators && structure.operators?.size ? operatorUses(node) : []).flatMap(
    (use) =>
      visibleOperators(structure.operators?.values(), use, use.arity).flatMap((operator) => {
        const ref = operatorReference(operator, operatorFunctionKey);
        const types = operatorFunctionTypes(operator, operatorFunctionKey);
        return ref === undefined ? [] : declared.filter((fn) => isOperatorFunction(fn, ref, types));
      }),
  );
  const written = operators && structure.casts?.size ? castsWritten(node) : false;
  const cast = (operators ? [...(structure.casts?.values() ?? [])] : []).flatMap((item) => {
    const ref = castFunction(item);
    return ref === undefined || (item.definition["postgresql:context"] === undefined && !written)
      ? []
      : declared.filter((fn) => isCastFunction(fn, ref));
  });
  return [
    ...cast,
    ...taggedNodes(node, "FunctionCall").flatMap((call) =>
      declared.filter(
        ({ identity }) =>
          identity.name === call["name"] &&
          identity.schema === (call["schema"] ?? defaultNamespace),
      ),
    ),
    ...operated,
  ];
};

/** The declared functions `node` calls by name (not the operators and casts that may run). */
export const declaredCalls = (node: unknown, structure: Structure) =>
  declaredCalled(node, structure, false);

/** Whether `node` calls a function the document declares, whose body is not modeled. */
export const callsDeclared = (node: unknown, structure: Structure): boolean =>
  declaredCalled(node, structure, false).length > 0;

/**
 * Whether a support function of an aggregate may write: a declared one, by the rule of any
 * function; a built-in one by the volatility of the built-in catalog. One that is neither is
 * unknown, so volatile.
 */
const supportVolatile = (
  support: ReturnType<typeof aggregateSupports>[number],
  structure: Structure,
): boolean => {
  const declared = [...structure.functions.values()].filter(
    (fn) =>
      !isAggregate(fn) &&
      fn.name === support.name &&
      fn.identity.schema === support.schema &&
      fn.signature.length === support.arguments,
  );
  if (declared.length > 0) {
    return declared.some((fn) => fn.definition["volatility"] === undefined);
  }
  const builtin = builtinFunctions().filter(
    (fn) => fn.name === support.name && fn.argumentTypes.length === support.arguments,
  );
  return support.schema !== "pg_catalog" || builtin.length === 0
    ? true
    : builtin.some((fn) => fn.volatility === "volatile");
};

/**
 * Whether `node` calls a declared function that may write: a volatile one, which the structure
 * stores without a volatility (`VOLATILE` is the default and is not kept). Its body is not modeled,
 * so it may write any table. A call of a declared aggregate counts as calls of its support
 * functions (ADR 0061 Decision 8.2).
 */
export const callsVolatileDeclared = (node: unknown, structure: Structure): boolean =>
  declaredCalled(node, structure, true).some((fn) =>
    isAggregate(fn)
      ? aggregateSupports(fn).some((support) => supportVolatile(support, structure))
      : fn.definition["volatility"] === undefined,
  );

/** The columns of `table` that a statement fills with their default, by the written column names. */
const filledColumns = (statement: DataStatement, table: DatabaseTable): ReadonlySet<string> => {
  const names = table.columns.map((column) => column.name);
  const filled = new Set<string>();
  const defaulted = (list: readonly SetClause[] | undefined) => {
    for (const { column, value } of assignedColumns(list ?? [])) {
      if (value._tag === "DefaultValue") {
        filled.add(column);
      }
    }
  };
  const inserted = (item: {
    readonly columns?: readonly { readonly column: string }[] | undefined;
    readonly defaultValues?: true | undefined;
    readonly values?: readonly (readonly Value[])[] | undefined;
  }) => {
    const given = item.columns?.map(({ column }) => column);
    const width = item.values?.[0]?.length;
    if (item.defaultValues === true || (given === undefined && width === undefined)) {
      names.forEach((name) => filled.add(name));
      return;
    }
    const listed = given ?? names.slice(0, width);
    names.filter((name) => !listed.includes(name)).forEach((name) => filled.add(name));
    for (const row of item.values ?? []) {
      row.forEach((value, at) => {
        if (value._tag === "DefaultValue" && listed[at] !== undefined) {
          filled.add(listed[at]);
        }
      });
    }
  };
  if (statement._tag === "CopyFrom") {
    // Without a list every column that is not generated is written: nothing is filled.
    if (statement.columns !== undefined) {
      inserted({ columns: statement.columns.map((column) => ({ column })) });
    }
  } else if (statement._tag === "Insert") {
    inserted(statement);
    defaulted(statement.onConflict?.update?.assignments);
  } else if (statement._tag === "Update") {
    defaulted(statement.assignments);
  } else if (statement._tag === "Merge") {
    for (const { action } of statement.whens) {
      if (action._tag === "MergeInsert") {
        inserted({ ...action, values: action.values && [action.values] });
      } else if (action._tag === "MergeUpdate") {
        defaulted(action.assignments);
      }
    }
  }
  return filled;
};

/**
 * Every call a data statement runs, as nodes the volatile-call rule reads (ADR 0061 Decision 8.2):
 * the statement as written, the queries of the plain views it reads or writes through, the
 * defaults it fills (a view column's first), the generated columns and `CHECK` constraints it
 * evaluates, and the domain `CHECK` constraints of the written columns' types, and the calls that
 * foreign-key actions run on the rows they rewrite. `REFRESH` runs the
 * stored query of its view, unless `WITH NO DATA`. Reading a materialized view runs no query.
 * PGO-09 (rule actions) and PGO-10 (policies) add their calls here.
 */
const runCalls = (
  state: Structure,
  statement: DataStatement,
  /** What the resolution met: the view queries followed, the tables written and how to find them. */
  met: {
    readonly followed?: readonly unknown[];
    /** The statement on the written table, for a write through a view. */
    readonly onBase?: DataStatement;
    readonly tableOf?: (identity: TableIdentity) => DatabaseTable | undefined;
    readonly viewDefaults?: ReadonlyMap<string, Constraint>;
    readonly written?: readonly TableIdentity[];
  } = {},
): readonly unknown[] => {
  if (statement._tag === "RefreshMaterializedView") {
    return statement.withData !== false
      ? [state.views.get(tableKey(relationIdentity(statement.schema, statement.name)))?.query]
      : [];
  }
  const run = met.onBase ?? statement;
  const writing =
    run._tag === "CopyFrom" ||
    run._tag === "Insert" ||
    run._tag === "Merge" ||
    run._tag === "Update";
  const calls: unknown[] = [statement, ...(met.followed ?? [])];
  /** The calls on the rows written to `table`: `filled` columns get their default. */
  const onRows = (
    table: DatabaseTable,
    filled: ReadonlySet<string>,
    viewDefaults?: ReadonlyMap<string, Constraint>,
  ) => {
    calls.push(
      table.constraints.filter((item) => item.kind === "Check").map((item) => item.properties),
    );
    for (const column of table.columns) {
      const view = viewDefaults?.get(column.name);
      const filling = filled.has(column.name);
      const own = column.constraints.find((item) => item.kind === "Default");
      calls.push(
        column.constraints
          .filter(
            (item) =>
              item.kind === "Check" ||
              item.kind === "Generated" ||
              (item === own && filling && view === undefined),
          )
          .map((item) => item.properties),
        filling ? view?.properties : undefined,
      );
      // The domains of the column's type: their checks, and their default when nothing else fills.
      let type = column.dataType as unknown as DataType;
      const seen = new Set<string>();
      while (type.kind === "domain") {
        const key = tableKey({ name: type.name, schema: type.schema });
        const domain = state.domains?.get(key);
        if (domain === undefined || seen.has(key)) {
          break;
        }
        seen.add(key);
        calls.push(domainChecks(domain).map((check) => check.expression));
        if (filling && view === undefined && own === undefined) {
          calls.push(domain.definition[defaultKey]);
        }
        type = baseOf(domain);
      }
    }
  };
  for (const identity of writing ? (met.written ?? []) : []) {
    const table = met.tableOf?.(identity);
    if (table !== undefined) {
      onRows(table, filledColumns(run, table), met.viewDefaults);
    }
  }
  // The foreign-key actions rewrite child rows: their checks run, and `SET DEFAULT` fills defaults.
  const starts: FiringWrite[] = [];
  if (run._tag === "Update" || run._tag === "Delete" || run._tag === "Merge") {
    const merged = run._tag === "Merge" ? run.whens.map(({ action }) => action._tag) : [];
    const kinds: FiringWrite["kind"][] =
      run._tag === "Update"
        ? ["update"]
        : run._tag === "Delete"
          ? ["delete"]
          : [
              ...(merged.includes("MergeUpdate") ? (["update"] as const) : []),
              ...(merged.includes("MergeDelete") ? (["delete"] as const) : []),
            ];
    for (const table of met.written ?? []) {
      starts.push(...kinds.map((kind): FiringWrite => ({ kind, table })));
    }
  }
  const walked = new Set<string>();
  while (starts.length > 0) {
    const from = starts.pop()!;
    for (const { action, write } of foreignKeyActions(state, from)) {
      const key = `${write.kind}:${tableKey(write.table)}`;
      if (walked.has(key)) {
        continue;
      }
      walked.add(key);
      const child = met.tableOf?.(write.table);
      if (write.kind === "update" && child !== undefined) {
        onRows(child, new Set(action === "SET DEFAULT" ? write.columns : []));
      }
      starts.push(write);
    }
  }
  return calls;
};

/**
 * Every name of a data statement that does not resolve in the structure at the statement, and what
 * the statement reads and writes: "every table" for both when a name does not resolve. Not
 * modeled: writes by triggers and by foreign-key actions, inheritance and partitions.
 * `onRead` is told each relation of a `FROM`, for the uses of externals. `routine` is the routine
 * whose `BEGIN ATOMIC` body holds the statement: its arguments are the outermost scope level.
 * `rows` are the `OLD` and `NEW` rows of the rule whose action the statement is.
 */
export const resolveDataStatement = (
  state: Structure,
  temporaries: Temporaries,
  statement: DataStatement,
  onRead?: (identity: TableIdentity) => void,
  routine?: NameReads["arguments"],
  rows?: NameReads["rows"],
): DataResolution => {
  const refusals: DataRefusal[] = [];
  // The partition trees of the structure and of the temporary tables (ADR 0056 Decision 5.10).
  const tree = treeRelations(state.relations, temporaries);
  const collector = () => ({
    columns: new Map<string, { column: string; table: TableIdentity }>(),
    tables: new Map<string, TableIdentity>(),
    /** The views already followed. */
    views: new Set<string>(),
  });
  const statementReads = collector();
  const { columns: readColumns, tables: readTables } = statementReads;
  /** The queries of the plain views the statement reads, recursively. */
  const followed: unknown[] = [];
  let opaque = false;
  let partReadsEvery = false;
  let scope: NodeScope = { entries: [] };
  const read = columnsOf(state);
  const columns: ColumnsOf = Object.assign(
    (schema: string, name: string) =>
      schema === temporarySchema
        ? temporaries.get(name)?.table.columns.map((column) => column.name)
        : read(schema, name),
    { resultOf: read.resultOf! },
  );
  const exists = (schema: string, name: string): boolean => {
    if (schema === temporarySchema) {
      return temporaries.has(name);
    }
    const relation = tableKey({ name, schema });
    return (
      state.relations.has(relation) ||
      state.views.has(relation) ||
      state.sequences.has(relation) ||
      identitySequenceOf(state.relations.values(), relation) !== undefined ||
      externalTable(state, relation) !== undefined
    );
  };

  const onColumn = (into: ReturnType<typeof collector>, entry: Entry, column?: string) => {
    if (entry.through !== undefined) {
      const found =
        column === undefined ? [...entry.through.values()] : [entry.through.get(column)];
      for (const refs of found) {
        opaque ||= refs === undefined;
        for (const ref of refs ?? []) {
          into.columns.set(JSON.stringify([tableKey(ref.table), ref.column]), ref);
        }
      }
      return;
    }
    if (entry.relation === undefined) {
      return;
    }
    // Without `ONLY` the descendants are read by the parent's column names (ADR 0056 Decision 4.3).
    for (const key of [
      entry.relation,
      ...(entry.descends === true ? treeDescendantKeys(tree, entry.relation) : []),
    ]) {
      const table = relationOfKey(key);
      const every = column === undefined ? columns(table.schema, table.name) : [column];
      opaque ||= every === undefined;
      for (const name of every ?? []) {
        into.columns.set(JSON.stringify([key, name]), { column: name, table });
      }
    }
  };
  /** The relations and columns of `node`, and a view's own reads, recursively. */
  const isView = (schema: string, name: string) => {
    const view = state.views.get(tableKey({ name, schema }));
    return view !== undefined && !isMaterialized(view);
  };
  // The `WITH` of a data statement: its CTEs are in scope everywhere but at the written name.
  const statementWith: WithClause =
    "with" in statement && statement.with !== undefined
      ? { ...(statement.recursive ? { recursive: true } : {}), with: statement.with }
      : {};
  const cteNames = new Set((statementWith.with ?? []).map((cte) => cte.name));
  const clause = qualified(statementWith, temporaries);
  const reads = (
    node: unknown,
    { entries, from, merge }: NodeScope,
    outer: boolean,
    into = statementReads,
    returning?: ReturningReads,
    ctes = clause,
    lazyFrom = false,
  ): readonly UnresolvedName[] =>
    unresolvedNames(
      node,
      (schema, name) => {
        if (outer && schema !== temporarySchema) {
          onRead?.({ name, schema });
        }
        return exists(schema, name);
      },
      columns,
      {
        // The statement's own nodes see the arguments; a view it follows does not.
        ...(outer && routine !== undefined ? { arguments: routine } : {}),
        ...(outer && rows !== undefined ? { rows } : {}),
        entries,
        ...(from === undefined ? {} : { from }),
        ...(lazyFrom ? { lazyFrom: true as const } : {}),
        ...(merge === undefined ? {} : { merge }),
        ...(returning === undefined ? {} : { returning }),
        isView,
        onColumn: (entry, column) => onColumn(into, entry, column),
        onTable: (relation, only) => {
          into.tables.set(tableKey(relation), relation);
          if (!only) {
            for (const key of treeDescendantKeys(tree, tableKey(relation))) {
              into.tables.set(key, relationOfKey(key));
            }
          }
          const view = state.views.get(tableKey(relation));
          if (view !== undefined && !into.views.has(tableKey(relation))) {
            into.views.add(tableKey(relation));
            // Reading a materialized view runs no query.
            if (into === statementReads && !isMaterialized(view)) {
              followed.push(view.query);
            }
            reads(view.query, { entries: [] }, false, into);
          }
        },
        with: ctes,
      },
    );

  const ownReads = (node: unknown, nodeScope: NodeScope) => {
    const into = collector();
    reads(qualified(node, temporaries, cteNames), nodeScope, false, into, undefined, clause, true);
    return [...into.columns.values()];
  };

  interface Target {
    readonly identity: TableIdentity;
    readonly isView?: true;
    readonly table: DatabaseTable | undefined;
    /** The output names of a written view, each absent when not known. */
    readonly view?: readonly (string | undefined)[] | undefined;
  }
  /**
   * The table a statement writes or locks; the refusal when it names none. With `writable`, a
   * view is a target too.
   */
  const targetOf = (
    named: { readonly name: string; readonly schema?: string },
    verb: (identity: TableIdentity) => string,
    writable = false,
  ): Target => {
    const found = temporaryOf(temporaries, named.schema, named.name);
    const temporary = found?.table;
    const identity =
      temporary === undefined
        ? relationIdentity(named.schema, named.name)
        : { name: named.name, schema: temporarySchema };
    const key = tableKey(identity);
    if (found?.view === true && writable) {
      // A temporary view is outside the structure: its write path is not modelled yet.
      refusals.push({
        identity,
        refusal: {
          code: NotModelledYet,
          reason: "writes through a temporary view are not supported yet",
        },
        verb: verb(identity),
      });
      return { identity, table: undefined };
    }
    const table = temporary ?? state.relations.get(key) ?? externalTable(state, key);
    if (table === undefined) {
      const found = state.views.get(key);
      if (writable && found !== undefined && !isMaterialized(found)) {
        return {
          identity,
          isView: true,
          table,
          view: writtenViewColumns(state, columns, identity),
        };
      }
      refusals.push({
        identity,
        refusal: undeclared(state, key, labelOf(identity)),
        verb: verb(identity),
      });
    }
    return { identity, table };
  };
  /** The refusals of the subfield targets in `items`, against the composite type of each column. */
  const checkFields = (
    place: Target,
    verb: string,
    items: readonly { readonly column: string; readonly path?: readonly Indirection[] }[],
  ) => {
    for (const { column, path } of items) {
      const dataType = place.table?.columns.find((item) => item.name === column)?.dataType;
      const problem =
        path === undefined || dataType === undefined
          ? undefined
          : subfieldProblem(state.types, column, dataType, path);
      if (problem !== undefined) {
        refusals.push({
          identity: place.identity,
          refusal: { code: problem.code, column, reason: problem.reason },
          verb,
        });
      }
    }
  };
  /** The column names of a target, when all are known. */
  const columnNames = ({ table, view }: Target): readonly string[] | undefined =>
    table?.columns.map((column) => column.name) ??
    (view?.every((name) => name !== undefined) === true ? (view as string[]) : undefined);
  /** `UndeclaredColumn` for each of `names` that the target does not have. */
  const checkColumns = (place: Target, verb: string, names: readonly string[] | undefined) => {
    const { identity, isView: view } = place;
    const declared = columnNames(place);
    for (const column of names ?? []) {
      if (declared !== undefined && !declared.includes(column)) {
        refusals.push({
          identity,
          refusal: {
            code: "UndeclaredColumn",
            column,
            missing: missingColumn(tableKey(identity), column),
            reason: `${view ? "view" : "table"} ${labelOf(identity)} has no column ${column}`,
          },
          verb,
        });
      }
    }
  };

  let viewRefused: DataRefusal | undefined;
  let viewWrite: ViewWrite | undefined;
  /** The written table or view as a scope entry, under its alias when it has one. */
  const entryOf = (place: Target, alias: string | undefined): readonly Entry[] => {
    const { identity, isView: view, table } = place;
    if (view) {
      return [
        {
          columns: columnNames(place),
          name: alias ?? identity.name,
          relation: tableKey(identity),
          ...(alias === undefined ? { schema: identity.schema! } : {}),
        },
      ];
    }
    if (table === undefined) {
      return [];
    }
    const own = tableEntry(table);
    return [
      alias === undefined ? own : { columns: own.columns, name: alias, relation: own.relation! },
    ];
  };

  /**
   * Where a write of the columns `written` of a view goes, with the scope entry of the view: its
   * columns read the base columns when the base table is written.
   */
  const throughView = (
    place: Target,
    verb: string,
    alias: string | undefined,
    operations: readonly ViewOperation[],
    written: readonly string[],
    merge = false,
    /** The view columns each `INSERT` lists, when known. */
    inserts: readonly (readonly string[])[] = [],
  ) => {
    const own = entryOf(place, alias);
    const path = viewPath(state, columns, place.identity, operations, written, merge, {
      inserts,
    });
    if (path._tag !== "Table") {
      if (path._tag === "Refused") {
        viewRefused = { identity: place.identity, refusal: path.refusal, verb };
      } else if (path._tag === "Rule" && tableKey(path.on) !== tableKey(place.identity)) {
        // The rules of a view an automatic update reaches rewrite that update (ADR 0061 Decision
        // 4.1); the model rewrites a statement by the rules of the relation it names only.
        viewRefused = {
          identity: place.identity,
          refusal: {
            code: NotModelledYet,
            reason: `the rules of view ${labelOf(path.on)} apply to it through the automatically updatable view ${labelOf(place.identity)}, and that rewrite is not modelled yet`,
          },
          verb,
        };
      }
      return { own, path };
    }
    const base = path.table;
    let row = base.columns.map((column) => ({
      base: column.name as string | undefined,
      name: column.name as string | undefined,
      reads: [{ column: column.name, table: base.identity }] as ReturnType<typeof ownReads>,
    }));
    let below: TableIdentity = base.identity;
    const aliases = (from: typeof row) =>
      base.columns.map(
        (column) => from.find((item) => item.base === column.name)?.name ?? "\u0000",
      );
    const filters: ViewFilter[] = [];
    const checks: ViewCheck[] = [];
    const defaults = new Map<string, Constraint>();
    for (const level of path.levels.toReversed()) {
      const from = level.names.map((name, at) => ({ ...row[at]!, name }));
      const entry: Entry = {
        columns: level.names,
        name: level.from.alias ?? level.from.table,
        relation: tableKey(below),
        through: new Map(from.map((item) => [item.name, item.reads])),
        ...(level.from.alias === undefined ? { schema: below.schema! } : {}),
      };
      if (level.where !== undefined) {
        const filter: ViewFilter = {
          alias: entry.name,
          columnAliases: aliases(from),
          condition: level.where,
          scope: { entries: [entry] },
        };
        filters.push(filter);
        if (level.checked) {
          checks.push({ ...filter, view: level.identity });
        }
      }
      row = level.outputs.map((output) => {
        const found = output.at === undefined ? undefined : from[output.at];
        return {
          base: found?.base,
          name: output.name,
          reads: found?.reads ?? ownReads(output.expression, { entries: [entry] }),
        };
      });
      // A higher view's default comes first: it fills the column before the views under it see it.
      const own = viewDefaults(state.views.get(tableKey(level.identity))!);
      for (const { base, name } of row) {
        const found = name === undefined ? undefined : own[name];
        if (base !== undefined && found !== undefined) {
          defaults.set(base, found);
        }
      }
      below = level.identity;
    }
    const through = new Map(
      row.flatMap((item) => (item.name === undefined ? [] : [[item.name, item.reads] as const])),
    );
    const baseName = (name: string) =>
      row.find((item) => item.name === name)?.base ?? `\u0000${name}`;
    return {
      own: [{ ...own[0]!, through }],
      path,
      write: {
        _tag: "Table" as const,
        alias: alias ?? place.identity.name,
        baseName,
        checks,
        columnAliases: aliases(row),
        defaults,
        filters,
        levels: path.levels,
      },
    };
  };

  /** The scope entry of the written relation, and the table or view that takes the rows. */
  const writtenAs = (
    place: Target,
    alias: string | undefined,
    throughTo: ReturnType<typeof throughView> | undefined,
  ) => ({
    own: throughTo?.own ?? entryOf(place, alias),
    writtenTo: throughTo?.path._tag === "Table" ? throughTo.path.table.identity : place.identity,
  });

  /** The statement on the base table, with each written column named there. */
  const onBase = <S extends Delete | Insert | Merge | Update>(
    statement: S,
    {
      alias,
      baseName,
      levels,
    }: { alias: string; baseName: (name: string) => string; levels: readonly ViewLevel[] },
    { identity }: DatabaseTable,
  ): S => {
    const renamed = <A extends { readonly column: string }>(item: A): A => ({
      ...item,
      column: baseName(item.column),
    });
    const clauses = (list: readonly SetClause[]): readonly SetClause[] =>
      list.map((clause) =>
        "targets" in clause ? { ...clause, targets: clause.targets.map(renamed) } : renamed(clause),
      );
    // The view's own reference to its base relation says whether the descendants are written, not
    // the `ONLY` of the statement (ADR 0056 Decision 4.4).
    const { only: _only, ...unrestricted } = statement as S & { readonly only?: true };
    const target = {
      ...(statement._tag === "Insert" ? statement : unrestricted),
      alias,
      name: identity.name,
      schema: identity.schema!,
      ...(statement._tag !== "Insert" && levels.at(-1)!.from.only === true
        ? { only: true as const }
        : {}),
    } as S;
    if (target._tag === "Update") {
      return { ...target, assignments: clauses((target as Update).assignments) };
    }
    if (target._tag === "Merge") {
      const whens = (target as Merge).whens.map((when) => {
        const { action } = when;
        return action._tag === "MergeUpdate"
          ? { ...when, action: { ...action, assignments: clauses(action.assignments) } }
          : action._tag === "MergeInsert" && action.columns !== undefined
            ? { ...when, action: { ...action, columns: action.columns.map(renamed) } }
            : when;
      });
      return { ...target, whens };
    }
    if (target._tag !== "Insert") {
      return target;
    }
    const { columns: listed, onConflict } = target as Insert;
    return {
      ...target,
      ...(listed === undefined ? {} : { columns: listed.map(renamed) }),
      ...(onConflict?.update === undefined
        ? {}
        : {
            onConflict: {
              ...onConflict,
              update: {
                ...onConflict.update,
                assignments: clauses(onConflict.update.assignments),
              },
            },
          }),
    };
  };

  /** Why an `ON CONFLICT` target names no arbiter, of a table or of the base table of a view. */
  const conflictRefusal = (
    place: Target,
    path: ViewPath | undefined,
    conflict: ConflictTarget,
  ): Refusal | undefined => {
    if (path === undefined) {
      return place.table && arbiterRefusal(state, place.table, conflict);
    }
    // A view has no constraint and no index of its own.
    if ("constraint" in conflict || path._tag !== "Table" || viewWrite?._tag !== "Table") {
      const { identity } = place;
      return arbiterRefusal(
        state,
        { columns: [], constraints: [], identity, name: identity.name, options: {} },
        conflict,
      );
    }
    const { baseName } = viewWrite;
    const onColumns = (node: Expression) =>
      mapReferences(
        node,
        (reference) => ({ _tag: "ColumnReference", column: baseName(reference.column) }),
        (subquery) => subquery,
      ) as Expression;
    return arbiterRefusal(state, path.table, {
      ...conflict,
      terms: conflict.terms.map((term) => ({ ...term, expression: onColumns(term.expression) })),
    });
  };

  /**
   * The names of `nodes` that do not resolve, reported on the written table; a query, which has
   * none, reports on the missing relation.
   */
  const resolveNodes = (
    place: Pick<Target, "identity"> | undefined,
    verb: string,
    nodes: readonly unknown[],
    nodeScope: NodeScope,
    into = statementReads,
    returning?: ReturningReads,
    ctes = clause,
  ) => {
    const names = new Set((ctes.with ?? []).map((cte) => cte.name));
    const found = reads(
      qualified(nodes, temporaries, names),
      nodeScope,
      true,
      into,
      returning && { ...returning, outputs: qualified(returning.outputs, temporaries, names) },
      ctes,
    );
    for (const item of found) {
      refusals.push({
        identity: place?.identity ?? item.relation ?? { name: "" },
        refusal: {
          code: item.code,
          ...(item.column === undefined ? {} : { column: item.column }),
          ...(item.relation === undefined
            ? {}
            : {
                object: {
                  ...(item.column === undefined ? {} : { column: item.column }),
                  table: item.relation,
                },
              }),
          reason:
            item.reason ??
            (item.code === "UndeclaredTable"
              ? `relation ${item.name} is not declared by an earlier statement`
              : `column ${item.name} is not declared`),
        },
        verb,
      });
    }
  };

  /** The `RETURNING` of a statement on `own`, the written table; none when it is not declared. */
  const returningOf = (
    returning: Returning | undefined,
    own: readonly Entry[],
  ): ReturningReads | undefined =>
    returning === undefined || own[0] === undefined ? undefined : { ...returning, row: own[0] };

  /** What a `SET` list evaluates: values, subqueries and the subscripts of its targets. */
  const evaluated = (clauses: readonly SetClause[]): readonly unknown[] =>
    clauses.flatMap((clause): readonly unknown[] =>
      "targets" in clause
        ? [clause.query ?? clause.values, clause.targets.map((item) => item.path)]
        : [clause.value, clause.path],
    );
  /**
   * The columns a `SET` list writes. A subfield or subscript keeps the rest of the column, so its
   * old value is read.
   */
  const setColumns = (
    place: Target,
    verb: string,
    own: readonly Entry[],
    clauses: readonly SetClause[],
  ): readonly string[] => {
    const items = assignedColumns(clauses);
    const names = [...new Set(items.map((item) => item.column))];
    checkColumns(place, verb, names);
    checkFields(place, verb, items);
    for (const { column, path } of items) {
      if (path !== undefined && own[0] !== undefined) {
        onColumn(statementReads, own[0], column);
      }
    }
    return names;
  };

  /** The descendants a write of `identity` reaches, unless it is `only` (ADR 0056 Decision 4.4). */
  const reached = (identity: TableIdentity, only: boolean): readonly TableIdentity[] =>
    only ? [] : treeDescendantKeys(tree, tableKey(identity)).map(relationOfKey);
  /** The leaf partitions an insert into `identity` is routed to: none unless it is partitioned. */
  const routed = (identity: TableIdentity): readonly TableIdentity[] =>
    isPartitioned(tree.get(tableKey(identity)))
      ? writtenKeys(tree, tableKey(identity), false).map(relationOfKey)
      : [];
  /** `only` of the statement that writes a table, the base one when it writes through a view. */
  const writtenOnly = (written: Delete | Merge | Update) => {
    const own = viewWrite?._tag === "Table" ? viewWrite.statement : written;
    return "only" in own && own.only === true;
  };
  let below: readonly TableIdentity[] = [];
  let kind: DataStatementUse["kind"] =
    statement._tag === "Merge" ? "update" : kinds[statement._tag];
  let target: TableIdentity | undefined;
  let overwrites: readonly string[] = [];
  let written: readonly { column: string; table: TableIdentity }[] = [];
  let writes: readonly TableIdentity[] = [];
  let reading = false;
  let sourced: DataResolution["sourceReads"] | undefined;
  // PostgreSQL analyzes the CTEs first, as a query of their own.
  if (
    statementWith.with !== undefined &&
    (statement._tag === "Delete" ||
      statement._tag === "Insert" ||
      statement._tag === "Merge" ||
      statement._tag === "Update")
  ) {
    const identity = relationIdentity(statement.schema, statement.name);
    const query = {
      _tag: "Query",
      ...statementWith,
      body: { _tag: "SelectCore", columns: [], distinct: false },
    };
    resolveNodes(
      { identity },
      `${writeVerbs[statement._tag]} ${labelOf(identity)}`,
      [query],
      { entries: [] },
      statementReads,
      undefined,
      {},
    );
  }
  // Each data-modifying CTE is resolved like the same statement, over the CTEs before it.
  const parts: DataStatementPart[] = [];
  const replicaWrites: ReplicaWrite[] = [];
  const partWrites = {
    columns: [] as { column: string; table: TableIdentity }[],
    every: false,
    tables: [] as TableIdentity[],
  };
  const holder = statement._tag === "QueryStatement" ? statement.query : statementWith;
  const ctes = holder.with ?? [];
  for (const [at, cte] of ctes.entries()) {
    if (!isCteWrite(cte.query)) {
      continue;
    }
    const before = partCtes(holder, cte, at).map((item) => ({
      ...item,
      query: cteQuery(item.query),
    }));
    const inner = resolveDataStatement(
      state,
      temporaries,
      {
        ...cte.query,
        ...(before.length
          ? {
              ...(holder.recursive ? { recursive: true as const } : {}),
              with: [...before, ...(cte.query.with ?? [])],
            }
          : {}),
      },
      onRead,
      routine,
    );
    refusals.push(...inner.refusals);
    replicaWrites.push(...inner.replicaWrites);
    opaque ||= inner.opaque;
    if (inner.facts.reads === "every table") {
      partReadsEvery = true;
    } else {
      for (const item of inner.facts.reads.columns) {
        readColumns.set(JSON.stringify([tableKey(item.table), item.column]), item);
      }
      for (const table of inner.facts.reads.tables) {
        readTables.set(tableKey(table), table);
      }
    }
    if (inner.facts.writes === "every table") {
      partWrites.every = true;
    } else {
      partWrites.columns.push(...inner.facts.writes.columns);
      partWrites.tables.push(...inner.facts.writes.tables);
    }
    if (inner.facts.kind !== "lock" && inner.facts.kind !== "query") {
      parts.push({
        kind: inner.facts.kind,
        overwrites: inner.facts.overwrites,
        ...(inner.facts.target === undefined ? {} : { target: inner.facts.target }),
      });
    }
  }
  switch (statement._tag) {
    case "Insert": {
      const verb = (identity: TableIdentity) => `INSERT INTO ${labelOf(identity)}`;
      const place = targetOf(statement, verb, true);
      const where = verb(place.identity);
      const listed = statement.columns && [
        ...new Set(statement.columns.map((item) => item.column)),
      ];
      checkColumns(place, where, listed);
      const { onConflict } = statement;
      const conflict = onConflict?.target;
      // Without a column list, a view's first columns are written, as many as the rows have.
      const count =
        statement.values?.[0]?.length ??
        (statement.query &&
          (queryColumns(qualified(statement.query, temporaries, cteNames), columns, clause)
            ?.length ??
            resultCount(statement.query)));
      const positional =
        listed === undefined && !statement.defaultValues
          ? (place.view ?? []).slice(0, count).map((name) => name ?? "?column?")
          : [];
      const declared = columnNames(place);
      const isDeclared = (name: string) => declared?.includes(name) !== false;
      // Without a known count, no column is certainly written or omitted.
      const insertList = statement.defaultValues
        ? []
        : (listed ?? (count === undefined ? undefined : positional));
      const throughTo = place.isView
        ? throughView(
            place,
            where,
            statement.alias,
            ["insert"],
            [
              ...(insertList ?? []),
              ...assignedColumns(onConflict?.update?.assignments ?? []).map((item) => item.column),
            ].filter(isDeclared),
            false,
            insertList === undefined ? [] : [insertList.filter(isDeclared)],
          )
        : undefined;
      let inserting = statement;
      if (throughTo?.path._tag === "Table") {
        const { baseName } = throughTo.write!;
        const base = onBase(statement, throughTo.write!, throughTo.path.table);
        inserting =
          positional.length === 0
            ? base
            : {
                ...base,
                columns: positional
                  .map((name) => ({ column: baseName(name) }))
                  .filter((item) => !item.column.startsWith("\u0000")),
              };
        viewWrite = { ...throughTo.write!, statement: inserting };
      } else if (throughTo?.path._tag === "Trigger") {
        viewWrite = throughTo.path;
      }
      const { own, writtenTo } = writtenAs(place, statement.alias, throughTo);
      const excluded = own.map((entry) => ({ columns: entry.columns, name: "excluded" }));
      scope = { entries: [...own, ...excluded] };
      const updated = setColumns(place, where, own, onConflict?.update?.assignments ?? []);
      if (statement.columns !== undefined) {
        checkFields(place, where, statement.columns);
        resolveNodes(place, where, [statement.columns.map((item) => item.path)], { entries: [] });
      }
      if (statement.query !== undefined) {
        resolveNodes(place, where, [statement.query], { entries: [] });
      }
      if (statement.values !== undefined) {
        resolveNodes(place, where, [statement.values], { entries: [] });
      }
      if (conflict !== undefined && "terms" in conflict) {
        const expressions = conflict.terms.map((term) => term.expression);
        checkColumns(
          place,
          where,
          expressions.flatMap((item) => termColumn(item) ?? []),
        );
        // The terms only choose the arbiter: their names are checked and nothing is read.
        resolveNodes(
          place,
          where,
          expressions.filter((item) => termColumn(item) === undefined),
          { entries: own },
          collector(),
        );
        if (conflict.where !== undefined) {
          resolveNodes(place, where, [conflict.where], { entries: own });
        }
      }
      if (onConflict?.update !== undefined) {
        resolveNodes(
          place,
          where,
          [evaluated(onConflict.update.assignments), onConflict.update.where],
          scope,
        );
      }
      if (conflict !== undefined && refusals.length === 0 && viewRefused === undefined) {
        const refusal = conflictRefusal(place, throughTo?.path, conflict);
        if (refusal !== undefined) {
          refusals.push({ identity: place.identity, refusal, verb: where });
        }
      }
      sourced = {
        columns: [...readColumns.values()],
        tables: tables([...readTables.values(), ...(onConflict ? [writtenTo] : [])]),
      };
      const returning = returningOf(statement.returning, own);
      if (returning !== undefined) {
        // `excluded` is not visible in `RETURNING`.
        resolveNodes(place, where, [], { entries: own }, statementReads, returning);
      }
      reading =
        onConflict !== undefined ||
        [...readColumns.values()].some((item) => tableKey(item.table) === tableKey(writtenTo));
      target = writtenTo;
      overwrites = throughTo?.write === undefined ? updated : updated.map(throughTo.write.baseName);
      below = routed(writtenTo);
      writes = [writtenTo, ...below];
      const inserted =
        inserting.columns?.map((item) => item.column) ??
        (throughTo?.path._tag === "Table" ? throughTo.path.table : place.table)?.columns.map(
          (column) => column.name,
        ) ??
        [];
      written = [...new Set([...inserted, ...overwrites])].flatMap((column) =>
        writes.map((table) => ({ column, table })),
      );
      break;
    }
    case "CopyFrom": {
      // An insert that applies no rule and no updatable view: only an `INSTEAD OF` trigger writes a
      // view. Replay refuses the other relations and the column list before this.
      const verb = (identity: TableIdentity) => `COPY ${labelOf(identity)}`;
      const place = targetOf(statement, verb, true);
      if (place.isView && hasInsteadOfInsert(state.triggers, place.identity)) {
        viewWrite = { _tag: "Trigger", on: place.identity };
      }
      scope = { entries: entryOf(place, undefined) };
      if (statement.where !== undefined) {
        resolveNodes(place, verb(place.identity), [statement.where], scope);
      }
      // `WHERE` reads the new row: no row is copied from a table.
      sourced = { columns: [], tables: [] };
      target = place.identity;
      reading = [...readColumns.values()].some(
        (item) => tableKey(item.table) === tableKey(place.identity),
      );
      below = routed(place.identity);
      writes = [place.identity, ...below];
      written = (statement.columns ?? columnNames(place) ?? []).flatMap((column) =>
        writes.map((table) => ({ column, table })),
      );
      break;
    }
    case "Update":
    case "Delete": {
      const update = statement._tag === "Update";
      const verb = (identity: TableIdentity) =>
        `${update ? "UPDATE" : "DELETE FROM"} ${labelOf(identity)}`;
      const place = targetOf(statement, verb, true);
      const where = verb(place.identity);
      const declared = columnNames(place);
      // PostgreSQL refuses the view before it looks at what writing through it takes.
      const currentOfView = place.isView === true && statement.cursor !== undefined;
      const throughTo =
        place.isView && !currentOfView
          ? throughView(
              place,
              where,
              statement.alias,
              [update ? "update" : "delete"],
              update
                ? [
                    ...new Set(assignedColumns(statement.assignments).map((item) => item.column)),
                  ].filter((name) => declared?.includes(name) !== false)
                : [],
            )
          : undefined;
      if (throughTo?.path._tag === "Table") {
        viewWrite = {
          ...throughTo.write!,
          statement: onBase(statement, throughTo.write!, throughTo.path.table),
        };
      } else if (throughTo?.path._tag === "Trigger") {
        viewWrite = throughTo.path;
      }
      const { own, writtenTo } = writtenAs(place, statement.alias, throughTo);
      const assigned = update ? setColumns(place, where, own, statement.assignments) : [];
      const item = update ? statement.from : statement.using;
      // The written table comes first in the level of the `FROM` or `USING` item.
      scope = {
        entries: own,
        ...(item === undefined ? {} : { from: qualified(item, temporaries, cteNames) }),
      };
      if (place.table !== undefined || place.isView) {
        resolveNodes(
          place,
          where,
          [update ? evaluated(statement.assignments) : [], statement.where],
          scope,
          statementReads,
          returningOf(statement.returning, own),
        );
      }
      if (currentOfView) {
        refusals.push({
          identity: place.identity,
          refusal: {
            code: "IncompatibleChange",
            reason: "WHERE CURRENT OF on a view is not implemented",
          },
          verb: where,
        });
      }
      reading = true;
      target = writtenTo;
      overwrites =
        throughTo?.write === undefined ? assigned : assigned.map(throughTo.write.baseName);
      below = reached(writtenTo, writtenOnly(statement));
      writes = [writtenTo, ...below];
      written = overwrites.flatMap((column) => writes.map((table) => ({ column, table })));
      break;
    }
    case "Merge": {
      const verb = (identity: TableIdentity) => `MERGE INTO ${labelOf(identity)}`;
      const place = targetOf(statement, verb, true);
      const where = verb(place.identity);
      const declared = columnNames(place);
      const operations = [
        ...new Set(statement.whens.flatMap(({ action }) => mergeOperations[action._tag] ?? [])),
      ];
      // Without a column list, a view's first columns are written, as many as the values.
      const listed: Merge = place.isView
        ? {
            ...statement,
            whens: statement.whens.map((when) => {
              const { action } = when;
              if (action._tag !== "MergeInsert" || action.columns || !action.values) {
                return when;
              }
              const names = (place.view ?? []).slice(0, action.values.length);
              return names.length === 0
                ? when
                : {
                    ...when,
                    action: {
                      ...action,
                      columns: names.map((name) => ({ column: name ?? "?column?" })),
                    },
                  };
            }),
          }
        : statement;
      const insertedBy = ({ whens }: Merge) =>
        whens.flatMap(({ action }) => (action._tag === "MergeInsert" ? [action] : []));
      const isDeclared = (name: string) => declared?.includes(name) !== false;
      const throughTo =
        place.isView && operations.length > 0
          ? throughView(
              place,
              where,
              statement.alias,
              operations,
              [
                ...assignedColumns(mergeAssignments(listed)),
                ...insertedBy(listed).flatMap((action) => action.columns ?? []),
              ]
                .map((item) => item.column)
                .filter(isDeclared),
              true,
              // `INSERT DEFAULT VALUES` lists none; values without a known column list say nothing.
              insertedBy(listed).flatMap((action) =>
                action.columns
                  ? [action.columns.map((item) => item.column).filter(isDeclared)]
                  : action.values
                    ? []
                    : [[]],
              ),
            )
          : undefined;
      let merging = statement;
      if (throughTo?.path._tag === "Table") {
        merging = onBase(listed, throughTo.write!, throughTo.path.table);
        viewWrite = { ...throughTo.write!, statement: merging };
      } else if (throughTo?.path._tag === "Trigger") {
        viewWrite = throughTo.path;
      }
      const { own, writtenTo } = writtenAs(place, statement.alias, throughTo);
      scope = {
        entries: own,
        from: qualified(statement.source, temporaries, cteNames),
        merge: "both",
      };
      if (place.table !== undefined || place.isView) {
        resolveNodes(
          place,
          where,
          [statement.on],
          scope,
          statementReads,
          returningOf(statement.returning, own),
        );
        for (const when of statement.whens) {
          const { action, condition } = when;
          const values =
            action._tag === "MergeUpdate"
              ? evaluated(action.assignments)
              : action._tag === "MergeInsert"
                ? [action.values]
                : [];
          resolveNodes(place, where, [condition, values], { ...scope, merge: mergeSides(when) });
          if (action._tag === "MergeInsert" && action.columns !== undefined) {
            checkColumns(place, where, [...new Set(action.columns.map((item) => item.column))]);
            resolveNodes(place, where, [action.columns.map((item) => item.path)], {
              entries: [],
            });
          }
        }
      }
      const assigned = setColumns(place, where, own, mergeAssignments(statement));
      // An unqualified name in the source is reported by each clause that resolves it.
      const once = new Map(refusals.map((item) => [JSON.stringify(item), item]));
      refusals.splice(0, refusals.length, ...once.values());
      // A view that nothing writes is still read.
      if (place.isView && operations.length === 0) {
        resolveNodes(
          place,
          where,
          [{ _tag: "TableReference", ...place.identity, table: place.identity.name }],
          {
            entries: [],
          },
        );
      }
      reading = true;
      target = writtenTo;
      overwrites =
        throughTo?.write === undefined ? assigned : assigned.map(throughTo.write.baseName);
      // A delete is asked about first: core words the question of a statement by its kind.
      kind = operations.includes("delete")
        ? "delete"
        : operations.length === 1 && operations[0] === "insert"
          ? "insert"
          : "update";
      // Only the matched actions write the descendants; a `NOT MATCHED` insert writes the parent.
      below = [
        ...(operations.some((operation) => operation !== "insert")
          ? reached(writtenTo, writtenOnly(statement))
          : []),
        ...(operations.includes("insert") ? routed(writtenTo) : []),
      ].filter(
        (table, at, all) => all.findIndex((other) => tableKey(other) === tableKey(table)) === at,
      );
      writes = [writtenTo, ...below];
      const table = throughTo?.path._tag === "Table" ? throughTo.path.table : place.table;
      const inserted = insertedBy(merging).flatMap(
        (action) =>
          action.columns?.map((item) => item.column) ??
          table?.columns.map((column) => column.name) ??
          [],
      );
      written = [
        ...inserted.map((column) => ({ column, table: writtenTo })),
        ...overwrites.flatMap((column) => writes.map((table) => ({ column, table }))),
      ].filter(
        (item, at, all) =>
          all.findIndex(
            (other) =>
              other.column === item.column && tableKey(other.table) === tableKey(item.table),
          ) === at,
      );
      break;
    }
    case "QueryStatement": {
      resolveNodes(undefined, queryVerb(statement), [statement.query], { entries: [] });
      break;
    }
    case "Truncate": {
      const verb = (identity: TableIdentity) => `TRUNCATE ${labelOf(identity)}`;
      const places = statement.tables.map((named) => targetOf(named, verb));
      target = places[0]?.identity;
      writes = tables(places.map((place) => place.identity));
      if (places.every((place) => place.table !== undefined)) {
        const found = truncatedTables(
          { ...state, relations: tree },
          places.map(({ identity }, at) => ({
            identity,
            only: statement.tables[at]!.only === true,
          })),
          statement.cascade === true,
        );
        if ("refusal" in found) {
          refusals.push({ ...found, verb: verb(found.identity) });
        } else {
          writes = found.tables;
        }
      }
      break;
    }
    case "RefreshMaterializedView": {
      const identity = relationIdentity(statement.schema, statement.name);
      const key = tableKey(identity);
      const view = state.views.get(key);
      const verb = `REFRESH MATERIALIZED VIEW ${labelOf(identity)}`;
      const temporary = temporaryOf(temporaries, statement.schema, statement.name);
      if (view === undefined || !isMaterialized(view) || temporary !== undefined) {
        refusals.push({
          identity,
          refusal:
            view === undefined &&
            holderOfName(state, identity) === undefined &&
            temporary === undefined
              ? {
                  code: "UndeclaredView",
                  missing: key,
                  reason: `materialized view ${labelOf(identity)} is not declared by an earlier statement`,
                }
              : {
                  code: "WrongObjectKind",
                  // PostgreSQL: a table passes the maintenance check and is refused as not a
                  // materialized view; any other relation is neither (`RangeVarCallbackMaintainsTable`).
                  reason: `"${identity.name}" is not a ${
                    state.relations.has(key) || (temporary !== undefined && temporary.view !== true)
                      ? "materialized view"
                      : "table or materialized view"
                  }`,
                },
          verb,
        });
      } else if (statement.withData !== false) {
        // The stored query runs; with `WITH NO DATA` nothing is read.
        resolveNodes(undefined, verb, [view.query], { entries: [] });
      }
      break;
    }
    case "LockTable": {
      for (const item of statement.tables) {
        const identity =
          temporaryOf(temporaries, item.schema, item.name) === undefined
            ? relationIdentity(item.schema, item.name)
            : { name: item.name, schema: temporarySchema };
        const refusal = lockRefusal(state, temporaries, item);
        if (refusal !== undefined) {
          refusals.push({ identity, refusal, verb: `LOCK TABLE ${labelOf(identity)}` });
        }
      }
      kind = "lock";
      break;
    }
  }

  // The names of the statement resolve before PostgreSQL rewrites the view.
  if (viewRefused !== undefined && refusals.length === 0) {
    refusals.push(viewRefused);
  }
  if (viewWrite !== undefined) {
    const { name, schema } = statement as Insert;
    const identity = relationIdentity(schema, name);
    // The view and what its query reads.
    resolveNodes(
      { identity },
      "",
      [{ _tag: "TableReference", schema: identity.schema, table: identity.name }],
      { entries: [] },
    );
  }
  if (viewWrite?._tag === "Trigger") {
    target = undefined;
  }
  {
    // What PostgreSQL checks at the start of the statement against the publications of each table
    // it updates or deletes from; a partitioned table holds no row, its leaves are the written ones.
    const run = viewWrite?._tag === "Table" ? viewWrite.statement : statement;
    const actions: ("delete" | "update")[] =
      run._tag === "Update"
        ? ["update"]
        : run._tag === "Delete"
          ? ["delete"]
          : run._tag === "Insert"
            ? run.onConflict?.update === undefined
              ? []
              : ["update"]
            : run._tag === "Merge"
              ? run.whens.flatMap(({ action }) =>
                  action._tag === "MergeUpdate"
                    ? ["update" as const]
                    : action._tag === "MergeDelete"
                      ? ["delete" as const]
                      : [],
                )
              : [];
    if (target !== undefined && actions.length > 0 && refusals.length === 0) {
      const { name, schema } = statement as Insert;
      const verb = `${writeVerbs[statement._tag as keyof typeof writeVerbs]} ${labelOf(relationIdentity(schema, name))}`;
      for (const action of actions) {
        for (const identity of [target, ...below]) {
          if (!isPartitioned(tree.get(tableKey(identity)))) {
            replicaWrites.push({ action, identity, verb });
          }
        }
      }
    }
  }
  if (reading && target !== undefined) {
    readTables.set(tableKey(target), target);
    // What is read of the written table is read of each descendant it writes (ADR 0056 Decision
    // 4.4): a row read by its parent's column names.
    for (const table of below) {
      readTables.set(tableKey(table), table);
      for (const item of readColumns.values()) {
        if (tableKey(item.table) === tableKey(target)) {
          readColumns.set(JSON.stringify([tableKey(table), item.column]), {
            column: item.column,
            table,
          });
        }
      }
    }
  }
  // Row security (ADR 0061 Decision 12.2): the policies of each enabled table the statement reads
  // or matches join its reads and calls; `rowSecurity` tells the flows what filters the rows.
  const rowSecurity = new Map<string, RowSecurity>();
  const policyCalls: unknown[] = [];
  {
    const run = viewWrite?._tag === "Table" ? viewWrite.statement : statement;
    const targetKey = target === undefined ? undefined : tableKey(target);
    const targetRead = [...readColumns.values()].some((item) => tableKey(item.table) === targetKey);
    const matching = (): ReadonlySet<PolicyOn> => {
      const commands = new Set<PolicyOn>();
      // The statement reads existing rows where it names a column, returns rows or upserts.
      if (targetRead || ("returning" in run && run.returning !== undefined)) {
        commands.add("select");
      }
      if (run._tag === "Insert") {
        commands.add("insert");
        if (run.onConflict !== undefined) {
          commands.add("select");
          if (run.onConflict.update !== undefined) {
            commands.add("update");
          }
        }
      } else if (run._tag === "Update") {
        commands.add("update");
      } else if (run._tag === "Delete") {
        commands.add("delete");
      } else if (run._tag === "Merge") {
        // `MERGE` reads its target.
        commands.add("select");
        for (const { action } of run.whens) {
          commands.add(
            action._tag === "MergeInsert"
              ? "insert"
              : action._tag === "MergeUpdate"
                ? "update"
                : "delete",
          );
        }
      }
      return commands;
    };
    const done = new Set<string>();
    // `COPY … FROM` runs no policy: PostgreSQL refuses it where one applies to the role.
    const pending =
      statement._tag === "CopyFrom"
        ? []
        : [...readTables.keys(), ...(targetKey === undefined ? [] : [targetKey])];
    while (pending.length > 0) {
      const key = pending.pop()!;
      const table = state.relations.get(key);
      if (done.has(key) || table === undefined || !hasRowSecurity(table)) {
        done.add(key);
        continue;
      }
      done.add(key);
      const own = tableEntry(table);
      /** What the `USING` of `commands`' policies read; every part joins the statement's reads. */
      const policiesRead = (commands: ReadonlySet<PolicyOn>) => {
        const filter = collector();
        for (const policy of policiesFor(state.policies?.values(), table.identity, commands)) {
          const { check, using } = policy.definition as Readonly<Record<string, unknown>>;
          for (const part of [using, check]) {
            if (part !== undefined) {
              policyCalls.push(part);
              reads(part, { entries: [own] }, false, statementReads);
            }
          }
          if (using !== undefined) {
            reads(using, { entries: [own] }, false, filter);
          }
        }
        return [...filter.columns.values()];
      };
      const isTarget =
        key === targetKey &&
        (run._tag === "Insert" ||
          run._tag === "Update" ||
          run._tag === "Delete" ||
          run._tag === "Merge");
      const select = policiesRead(new Set<PolicyOn>(["select"]));
      const info: RowSecurity = { matched: isTarget ? policiesRead(matching()) : select, select };
      rowSecurity.set(key, info);
      for (const below of treeDescendantKeys(tree, key)) {
        if (!rowSecurity.has(below)) {
          rowSecurity.set(below, info);
        }
      }
      pending.push(...readTables.keys());
    }
  }
  const unknown = refusals.length > 0 || partReadsEvery;
  const calls = [
    ...policyCalls,
    ...runCalls(state, statement, {
      followed,
      ...(viewWrite?._tag === "Table"
        ? { onBase: viewWrite.statement, viewDefaults: viewWrite.defaults }
        : {}),
      tableOf: (identity) =>
        identity.schema === temporarySchema
          ? temporaries.get(identity.name)?.table
          : state.relations.get(tableKey(identity)),
      written: writes,
    }),
    viewWrite?._tag === "Table" ? viewWrite.levels : undefined,
    // The arguments of an `EXECUTE` run with the statement (ADR 0075 Decision 6.2).
    state.executeArguments,
  ];
  // An `INSTEAD OF` trigger may write anything.
  const unbounded =
    viewWrite?._tag === "Trigger" || partWrites.every || callsVolatileDeclared(calls, state);
  return {
    calls,
    facts: {
      kind,
      overwrites:
        unbounded ||
        (unknown && statement._tag !== "LockTable" && statement._tag !== "QueryStatement")
          ? "every column"
          : overwrites,
      reads: unknown
        ? "every table"
        : { columns: [...readColumns.values()], tables: [...readTables.values()] },
      ...(target === undefined ? {} : { target }),
      writes:
        unbounded || (unknown && statement._tag !== "QueryStatement")
          ? "every table"
          : {
              columns: [...written, ...partWrites.columns],
              tables: [...writes, ...partWrites.tables],
            },
      ...(parts.length ? { parts } : {}),
    },
    // The statement's own walk above has met every read `readsOf` can.
    opaque,
    readsOf: (node, nodeScope = scope) => ownReads(node, nodeScope),
    refusals,
    replicaWrites,
    rowSecurity,
    ...(viewWrite === undefined ? {} : { view: viewWrite }),
    scopeOf: (item) => ({
      entries: [],
      ...(item === undefined ? {} : { from: qualified(item, temporaries, cteNames) }),
    }),
    sidesOf: (sides) => ({ ...scope, merge: sides }),
    sourceReads: sourced ?? {
      columns: [...readColumns.values()],
      tables: [...readTables.values()],
    },
  };
};
