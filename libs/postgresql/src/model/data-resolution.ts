// Name resolution and read/write sets of data statements (ADR 0046 Decisions 1.2–1.4). A data
// statement changes no structure: its names must resolve in the structure at the statement.
// Queries resolve through `unresolvedNames`, the walk that `INSERT … SELECT` and views use.
import { NotModelledYet, tableKey } from "@uncutsql/core";
import type {
  DatabaseTable,
  DataStatementSet,
  DataStatementUse,
  TableIdentity,
} from "@uncutsql/core";

import { assignedColumns } from "../codecs/data-statements.ts";
import type { Delete, Returning, SetClause, Truncate, Update } from "../codecs/data-statements.ts";
import type { Insert, LockTable, QueryStatement } from "../codecs/session-data.ts";
import { identitySequenceOf } from "../migration/names.ts";
import {
  arbiterRefusal,
  columnsOf,
  missingColumn,
  tableEntry,
  truncatedTables,
} from "./alterations.ts";
import type { Refusal, Structure } from "./alterations.ts";
import { unresolvedNames } from "./column-uses.ts";
import type { ReturningReads } from "./column-uses.ts";
import { relationIdentity } from "./identity.ts";
import { termColumn } from "./indexes.ts";
import { relationOfKey } from "./scopes.ts";
import type { ColumnsOf, Entry, UnresolvedName } from "./scopes.ts";
import {
  externalTable,
  lockRefusal,
  temporaryOf,
  temporarySchema,
  undeclared,
} from "./temporary-tables.ts";
import type { Temporaries } from "./temporary-tables.ts";
import { isMaterialized, resolveQuery, rewriteReferences } from "./views.ts";

export type DataStatement = Delete | Insert | LockTable | QueryStatement | Truncate | Update;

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
  readonly reads: DataStatementSet;
  readonly target?: TableIdentity;
  readonly writes: DataStatementSet;
}

/** The first scope level of a node: entries, then a `FROM` item (ADR 0054 Decision 3.2). */
export interface NodeScope {
  readonly entries: readonly Entry[];
  readonly from?: unknown;
}

export interface DataResolution {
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
  /** The scope of a `FROM` item alone, for `readsOf`. */
  readonly scopeOf: (item: unknown) => NodeScope;
  /** The reads without those of an `INSERT`'s `RETURNING`: what its rows and values come from. */
  readonly sourceReads: {
    readonly columns: readonly { readonly column: string; readonly table: TableIdentity }[];
    readonly tables: readonly TableIdentity[];
  };
}

const kinds = {
  Delete: "delete",
  Insert: "insert",
  LockTable: "lock",
  QueryStatement: "query",
  Truncate: "truncate",
  Update: "update",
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

/** Every unqualified table name that a temporary table holds reads `pg_temp` before `public`. */
const qualified = <Node>(node: Node, temporaries: Temporaries): Node =>
  resolveQuery(
    rewriteReferences(node, (reference, cte) =>
      !cte && reference["schema"] === undefined && temporaries.has(reference["table"] as string)
        ? { ...reference, schema: temporarySchema }
        : reference,
    ) as Node,
  );

/**
 * Every name of a data statement that does not resolve in the structure at the statement, and what
 * the statement reads and writes: "every table" for both when a name does not resolve. Not
 * modeled: writes by triggers and by foreign-key actions, inheritance and partitions.
 * `onRead` is told each relation of a `FROM`, for the uses of externals.
 */
export const resolveDataStatement = (
  state: Structure,
  temporaries: Temporaries,
  statement: DataStatement,
  onRead?: (identity: TableIdentity) => void,
): DataResolution => {
  const refusals: DataRefusal[] = [];
  const collector = () => ({
    columns: new Map<string, { column: string; table: TableIdentity }>(),
    tables: new Map<string, TableIdentity>(),
    /** The views already followed. */
    views: new Set<string>(),
  });
  const statementReads = collector();
  const { columns: readColumns, tables: readTables } = statementReads;
  let opaque = false;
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
    if (entry.relation === undefined) {
      return;
    }
    const table = relationOfKey(entry.relation);
    const every = column === undefined ? columns(table.schema, table.name) : [column];
    opaque ||= every === undefined;
    for (const name of every ?? []) {
      into.columns.set(JSON.stringify([entry.relation, name]), { column: name, table });
    }
  };
  /** The relations and columns of `node`, and a view's own reads, recursively. */
  const isView = (schema: string, name: string) => {
    const view = state.views.get(tableKey({ name, schema }));
    return view !== undefined && !isMaterialized(view);
  };
  const reads = (
    node: unknown,
    { entries, from }: NodeScope,
    outer: boolean,
    into = statementReads,
    returning?: ReturningReads,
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
        entries,
        ...(from === undefined ? {} : { from }),
        ...(returning === undefined ? {} : { returning }),
        isView,
        onColumn: (entry, column) => onColumn(into, entry, column),
        onTable: (relation) => {
          into.tables.set(tableKey(relation), relation);
          const view = state.views.get(tableKey(relation));
          if (view !== undefined && !into.views.has(tableKey(relation))) {
            into.views.add(tableKey(relation));
            reads(view.query, { entries: [] }, false, into);
          }
        },
      },
    );

  interface Target {
    readonly identity: TableIdentity;
    readonly table: DatabaseTable | undefined;
  }
  /**
   * The table a statement writes or locks; the refusal when it names none. `view` words the
   * refusal of a view where PostgreSQL would accept one.
   */
  const targetOf = (
    named: { readonly name: string; readonly schema?: string },
    verb: (identity: TableIdentity) => string,
    view?: string,
  ): Target => {
    const temporary = temporaryOf(temporaries, named.schema, named.name)?.table;
    const identity =
      temporary === undefined
        ? relationIdentity(named.schema, named.name)
        : { name: named.name, schema: temporarySchema };
    const key = tableKey(identity);
    const table = temporary ?? state.relations.get(key) ?? externalTable(state, key);
    if (table === undefined) {
      const found = state.views.get(key);
      refusals.push({
        identity,
        refusal:
          view !== undefined && found !== undefined && !isMaterialized(found)
            ? { code: "UnsupportedStatement", reason: `${view} is not supported yet` }
            : undeclared(state, key, labelOf(identity)),
        verb: verb(identity),
      });
    }
    return { identity, table };
  };
  /** `UndeclaredColumn` for each of `names` that `table` does not have. */
  const checkColumns = (
    { identity, table }: Target,
    verb: string,
    names: readonly string[] | undefined,
  ) => {
    for (const column of names ?? []) {
      if (table !== undefined && !table.columns.some((item) => item.name === column)) {
        refusals.push({
          identity,
          refusal: {
            code: "UndeclaredColumn",
            column,
            missing: missingColumn(tableKey(table.identity), column),
            reason: `table ${labelOf(identity)} has no column ${column}`,
          },
          verb,
        });
      }
    }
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
  ) => {
    const found = reads(
      qualified(nodes, temporaries),
      nodeScope,
      true,
      into,
      returning && { ...returning, outputs: qualified(returning.outputs, temporaries) },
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

  /** The written table as a scope entry, under its alias when it has one. */
  const entryOf = ({ table }: Target, alias: string | undefined): readonly Entry[] => {
    if (table === undefined) {
      return [];
    }
    const own = tableEntry(table);
    return [
      alias === undefined ? own : { columns: own.columns, name: alias, relation: own.relation! },
    ];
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
    for (const { column, path } of items) {
      if (path !== undefined && own[0] !== undefined) {
        onColumn(statementReads, own[0], column);
      }
    }
    return names;
  };

  let kind: DataStatementUse["kind"] = kinds[statement._tag];
  let target: TableIdentity | undefined;
  let overwrites: readonly string[] = [];
  let written: readonly { column: string; table: TableIdentity }[] = [];
  let writes: readonly TableIdentity[] = [];
  let reading = false;
  let sourced: DataResolution["sourceReads"] | undefined;
  switch (statement._tag) {
    case "Insert": {
      const verb = (identity: TableIdentity) => `INSERT INTO ${labelOf(identity)}`;
      const place = targetOf(statement, verb, "an INSERT into a view");
      const where = verb(place.identity);
      const listed = statement.columns && [
        ...new Set(statement.columns.map((item) => item.column)),
      ];
      checkColumns(place, where, listed);
      const { onConflict } = statement;
      const conflict = onConflict?.target;
      const own = entryOf(place, statement.alias);
      const excluded = own.map((entry) => ({ columns: entry.columns, name: "excluded" }));
      scope = { entries: [...own, ...excluded] };
      const updated = setColumns(place, where, own, onConflict?.update?.assignments ?? []);
      if (statement.columns !== undefined) {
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
      if (conflict !== undefined && place.table !== undefined && refusals.length === 0) {
        const refusal = arbiterRefusal(state, place.table, conflict);
        if (refusal !== undefined) {
          refusals.push({ identity: place.identity, refusal, verb: where });
        }
      }
      sourced = {
        columns: [...readColumns.values()],
        tables: tables([...readTables.values(), ...(onConflict ? [place.identity] : [])]),
      };
      const returning = returningOf(statement.returning, own);
      if (returning !== undefined) {
        // `excluded` is not visible in `RETURNING`.
        resolveNodes(place, where, [], { entries: own }, statementReads, returning);
      }
      reading =
        onConflict !== undefined ||
        [...readColumns.values()].some((item) => tableKey(item.table) === tableKey(place.identity));
      target = place.identity;
      overwrites = updated;
      writes = [place.identity];
      const inserted = listed ?? (place.table?.columns ?? []).map((column) => column.name);
      written = [...new Set([...inserted, ...overwrites])].map((column) => ({
        column,
        table: place.identity,
      }));
      break;
    }
    case "Update":
    case "Delete": {
      const update = statement._tag === "Update";
      const verb = (identity: TableIdentity) =>
        `${update ? "UPDATE" : "DELETE FROM"} ${labelOf(identity)}`;
      const place = targetOf(statement, verb, `${update ? "an UPDATE" : "a DELETE"} of a view`);
      const where = verb(place.identity);
      const own = entryOf(place, statement.alias);
      const assigned = update ? setColumns(place, where, own, statement.assignments) : [];
      const item = update ? statement.from : statement.using;
      // The written table comes first in the level of the `FROM` or `USING` item.
      scope = {
        entries: own,
        ...(item === undefined ? {} : { from: qualified(item, temporaries) }),
      };
      if (place.table !== undefined) {
        resolveNodes(
          place,
          where,
          [update ? evaluated(statement.assignments) : [], statement.where],
          scope,
          statementReads,
          returningOf(statement.returning, own),
        );
      }
      if (statement.cursor !== undefined) {
        refusals.push({
          identity: place.identity,
          refusal: { code: NotModelledYet, reason: "cursors are not supported yet" },
          verb: `${where} … WHERE CURRENT OF`,
        });
      }
      reading = true;
      target = place.identity;
      overwrites = assigned;
      writes = [place.identity];
      written = assigned.map((column) => ({ column, table: place.identity }));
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
        const found = truncatedTables(state, writes, statement.cascade === true);
        if ("refusal" in found) {
          refusals.push({ ...found, verb: verb(found.identity) });
        } else {
          writes = found.tables;
        }
      }
      break;
    }
    case "LockTable": {
      const identity =
        temporaryOf(temporaries, statement.schema, statement.name) === undefined
          ? relationIdentity(statement.schema, statement.name)
          : { name: statement.name, schema: temporarySchema };
      const refusal = lockRefusal(state, temporaries, statement);
      if (refusal !== undefined) {
        refusals.push({ identity, refusal, verb: `LOCK TABLE ${labelOf(identity)}` });
      }
      kind = "lock";
      break;
    }
  }

  if (reading && target !== undefined) {
    readTables.set(tableKey(target), target);
  }
  const unknown = refusals.length > 0;
  return {
    facts: {
      kind,
      overwrites:
        unknown && statement._tag !== "LockTable" && statement._tag !== "QueryStatement"
          ? "every column"
          : overwrites,
      reads: unknown
        ? "every table"
        : { columns: [...readColumns.values()], tables: [...readTables.values()] },
      ...(target === undefined ? {} : { target }),
      writes:
        unknown && statement._tag !== "QueryStatement"
          ? "every table"
          : { columns: written, tables: writes },
    },
    // The statement's own walk above has met every read `readsOf` can.
    opaque,
    readsOf: (node, nodeScope = scope) => {
      const into = collector();
      reads(qualified(node, temporaries), nodeScope, false, into);
      return [...into.columns.values()];
    },
    refusals,
    scopeOf: (item) => ({
      entries: [],
      ...(item === undefined ? {} : { from: qualified(item, temporaries) }),
    }),
    sourceReads: sourced ?? {
      columns: [...readColumns.values()],
      tables: [...readTables.values()],
    },
  };
};
