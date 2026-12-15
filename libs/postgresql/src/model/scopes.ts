// FROM scopes (ADR 0054 Decision 3.2): the names each FROM item exposes to its query, as
// PostgreSQL's parse namespace exposes them, and the reference errors PostgreSQL raises on them.
// One implementation serves views, top-level queries and data statements: `column-uses.ts` walks
// queries with it, and `data-resolution.ts` resolves `UPDATE … FROM` and `DELETE … USING` with it.
import { tableKey } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { FunctionCall } from "../codecs/expression/types.ts";
import { functionItemName } from "../codecs/query/from.ts";
import type {
  CommonTableExpression,
  JsonTable,
  TableFunction,
  WithClause,
  XmlTable,
} from "../codecs/query/types.ts";
import type { ResultColumns } from "./builtin-functions.ts";
import { jsonTableColumnNames, jsonTableDuplicate } from "./json-table.ts";
import {
  addedColumns,
  cteQuery,
  orderedCtes,
  tableBodyCore,
  valuesColumns,
} from "./query-nodes.ts";
import { xmlTableColumnNames, xmlTableDuplicate } from "./xml-table.ts";

type Record_ = Readonly<Record<string, unknown>>;

/** The column names of a table or view, `undefined` when they are not all known. */
export interface ColumnsOf {
  (schema: string, name: string): readonly string[] | undefined;
  /** The result columns of the function a call of FROM reaches; absent: not known. */
  readonly resultOf?: (call: FunctionCall) => ResultColumns;
}

/** The sides of a joined table and the columns it merges. */
interface Joined {
  readonly left: Entry;
  /** `USING` or `NATURAL` columns; `undefined` when not known (`NATURAL` over unknown columns). */
  readonly merged: readonly string[] | undefined;
  readonly natural?: true;
  readonly right: Entry;
}

/**
 * An item a query reads columns from: a relation, a CTE, a derived table, a joined table, or one of
 * them under an alias column list.
 */
export interface Entry {
  /** The names of its columns in order, `undefined` when they are not all known. */
  readonly columns: readonly string[] | undefined;
  /** Written without `ONLY`: reading the relation reads its inheritance descendants too. */
  readonly descends?: true;
  readonly join?: Joined;
  /** The name it goes by; empty for an item without one (a derived table or a join). */
  readonly name: string;
  /** `tableKey` of the relation read; absent for any other item. */
  readonly relation?: string;
  /** An alias column list: the item renamed and the new names of its first columns. */
  readonly renames?: { readonly aliases: readonly string[]; readonly item: Entry };
  /** Present when the entry goes by the relation's own name, which a rename then changes. */
  readonly schema?: string;
  /** On the written view of a data statement: the base columns each of its columns reads. */
  readonly through?: ReadonlyMap<
    string,
    readonly { readonly column: string; readonly table: { name: string; schema?: string } }[]
  >;
}

/** A relation column a name reads; `column` is `undefined` for every column of `entry`. */
export interface Origin {
  readonly column: string | undefined;
  readonly entry: Entry;
}

/** The items of one query level, as PostgreSQL's parse namespace holds them. */
export interface Level {
  /** Items that a LATERAL reference may not use, with why (PostgreSQL's detail or hint). */
  readonly blocked?: ReadonlyMap<Entry, string>;
  /** Items of the query's FROM that this part cannot reference. */
  readonly hidden: readonly Entry[];
  /** Items that bare column names and `*` reach, in order. */
  readonly items: readonly Entry[];
  /** Items that qualified names reach. */
  readonly named: readonly Entry[];
}

/** Columns whose number is known, each name `undefined` when not known. */
type Columns = readonly (string | undefined)[];

/** The names of `columns` when they are all known. */
const allNamed = (columns: Columns | undefined): readonly string[] | undefined =>
  columns?.every((name) => name !== undefined) === true ? (columns as string[]) : undefined;

export interface Scope {
  readonly ctes: ReadonlyMap<string, Columns | undefined>;
  /** Innermost first. */
  readonly levels: readonly Level[];
  /** Whether a bare name may also be an output column not known: ambiguity is not certain. */
  readonly uncertain?: true;
}

/** A name of a query that does not resolve, or a reference PostgreSQL refuses. */
export interface UnresolvedName {
  readonly code:
    | "DuplicateColumn"
    | "DuplicateRelation"
    | "IncompatibleChange"
    | "UndeclaredColumn"
    | "UndeclaredFunction"
    | "UndeclaredTable"
    | "WrongObjectKind";
  readonly column?: string;
  /** What is not declared, as messages write it. */
  readonly name: string;
  /** The message, when it is not the one of the code. */
  readonly reason?: string;
  /** The missing table, or the one that misses the column when the reference tells which. */
  readonly relation?: { readonly name: string; readonly schema: string };
}

/** The columns every table has without declaring them. */
export const systemColumns: ReadonlySet<string> = new Set([
  "cmax",
  "cmin",
  "ctid",
  "tableoid",
  "xmax",
  "xmin",
]);

/** The relation a `tableKey` names. */
export const relationOfKey = (key: string): { readonly name: string; readonly schema: string } => {
  const [, schema, name] = JSON.parse(key) as [null, string, string];
  return { name, schema };
};

export const emptyScope: Scope = { ctes: new Map(), levels: [] };

/** A level whose entries are all visible: a table's own row, or `old` and `new` of a trigger. */
export const plainLevel = (entries: readonly Entry[]): Level => ({
  hidden: [],
  items: entries,
  named: entries,
});

const hiddenLevel = (hidden: readonly Entry[]): Level => ({ hidden, items: [], named: [] });

/** Whether `entry` may have a column `column`. */
const mayHave = (entry: Entry, column: string): boolean =>
  entry.columns === undefined || entry.columns.includes(column);

/** How many columns of `entry` are certainly named `column`. */
export const knownCount = (entry: Entry, column: string): number => {
  const { columns, join, renames } = entry;
  if (columns !== undefined) {
    return columns.filter((name) => name === column).length;
  }
  if (renames !== undefined) {
    return renames.aliases.filter((name) => name === column).length;
  }
  if (join !== undefined) {
    const sides = knownCount(join.left, column) + knownCount(join.right, column);
    // Unknown merged columns may hold it once.
    return join.merged === undefined
      ? Math.min(sides, 1)
      : join.merged.includes(column)
        ? 1
        : sides;
  }
  return 0;
};

/** The relation columns all columns of `entry` read. */
export const rowOrigins = (entry: Entry): readonly Origin[] =>
  entry.renames !== undefined
    ? rowOrigins(entry.renames.item)
    : entry.join !== undefined
      ? [...rowOrigins(entry.join.left), ...rowOrigins(entry.join.right)]
      : [{ column: undefined, entry }];

/** The positions of the columns of `left` (or `right`) that a join keeps after its merged ones. */
const keptPositions = (
  columns: readonly string[],
  merged: readonly string[],
): readonly number[] => {
  const dropped = new Set(merged.map((name) => columns.indexOf(name)));
  return columns.flatMap((_, at) => (dropped.has(at) ? [] : [at]));
};

/** The relation columns that the column at `at` of `entry` reads; its columns are known. */
export const positionOrigins = (entry: Entry, at: number): readonly Origin[] => {
  const { columns, join, renames } = entry;
  if (renames !== undefined) {
    return renames.item.columns === undefined
      ? rowOrigins(renames.item)
      : positionOrigins(renames.item, at);
  }
  if (join === undefined) {
    return [{ column: columns![at], entry }];
  }
  // A join's columns are known only when its sides and merged columns are.
  const { left, right } = join;
  const merged = join.merged!;
  if (at < merged.length) {
    return originsOf(entry, merged[at]!);
  }
  const kept = keptPositions(left.columns!, merged);
  const offset = at - merged.length;
  return offset < kept.length
    ? positionOrigins(left, kept[offset]!)
    : positionOrigins(right, keptPositions(right.columns!, merged)[offset - kept.length]!);
};

/** The relation columns that the column `column` of `entry` reads. */
export const originsOf = (entry: Entry, column: string): readonly Origin[] => {
  const { join, renames } = entry;
  if (renames !== undefined) {
    const { aliases, item } = renames;
    const at = aliases.indexOf(column);
    if (at >= 0) {
      return item.columns === undefined ? rowOrigins(item) : positionOrigins(item, at);
    }
    // A renamed column no longer goes by its own name.
    return item.columns === undefined
      ? originsOf(item, column)
      : item.columns.flatMap((name, position) =>
          name === column && position >= aliases.length ? positionOrigins(item, position) : [],
        );
  }
  if (join !== undefined) {
    return [join.left, join.right].flatMap((side) =>
      mayHave(side, column) ? originsOf(side, column) : [],
    );
  }
  return [{ column, entry }];
};

const isRelation = (entry: Entry): boolean => (entry.renames?.item ?? entry).relation !== undefined;

const invalidReference = (name: string) =>
  `invalid reference to FROM-clause entry for table "${name}"`;

/** PostgreSQL's detail for a table that a part of the query cannot reference. */
const unreferenceable = (name: string) =>
  `There is an entry for table "${name}", but it cannot be referenced from this part of the query.`;

/**
 * `problem` with PostgreSQL's words when what it misses is in `concealed`, the items of the query
 * that the part cannot reference.
 */
export const concealedReference = (
  problem: UnresolvedName,
  concealed: readonly Entry[],
): UnresolvedName => {
  const { code, column, name, reason } = problem;
  if (code === "UndeclaredTable" && reason === invalidReference(name)) {
    return concealed.some((entry) => entry.name === name)
      ? { ...problem, reason: `${reason}. ${unreferenceable(name)}` }
      : problem;
  }
  const holder =
    code === "UndeclaredColumn" && reason === undefined && name === column
      ? concealed.find((entry) => entry.columns?.includes(name))
      : undefined;
  return holder === undefined
    ? problem
    : {
        code,
        column: name,
        name,
        reason: `column "${name}" does not exist. There is a column named "${name}" in table "${holder.name}", but it cannot be referenced from this part of the query.`,
      };
};

/** The refusal of a LATERAL reference to `entry` that `level` blocks. */
const blockedReference = (level: Level, entry: Entry): UnresolvedName | undefined => {
  const why = level.blocked?.get(entry);
  const name = entry.name || "unnamed_join";
  return why === undefined
    ? undefined
    : { code: "IncompatibleChange", name, reason: `${invalidReference(name)}. ${why}` };
};

const ambiguousColumn = (column: string): UnresolvedName => ({
  code: "IncompatibleChange",
  column,
  name: column,
  reason: `column reference "${column}" is ambiguous`,
});

/** What a column reference or a `*` resolves to. */
export interface Found {
  /** The named item, or the items that hold a bare name. */
  readonly entries: readonly Entry[];
  /** The relation columns it reads. */
  readonly origins: readonly Origin[];
  /** Why PostgreSQL refuses it. */
  readonly problem?: UnresolvedName;
  /** Whether a bare name is a whole row. */
  readonly row?: true;
}

const withProblem = (found: Found, problem: UnresolvedName | undefined): Found =>
  problem === undefined ? found : { ...found, problem };

/** The item a qualified name reaches, innermost level first. */
const namedItem = (
  scope: Scope,
  name: string,
  schema: string | undefined,
): { readonly entries: readonly Entry[]; readonly problem?: UnresolvedName } => {
  for (const level of scope.levels) {
    const named = level.named.filter(
      (entry) => entry.name === name && (schema === undefined || entry.schema === schema),
    );
    if (named.length > 1) {
      return {
        entries: named,
        problem: {
          code: "IncompatibleChange",
          name,
          reason: `table reference "${name}" is ambiguous`,
        },
      };
    }
    if (named.length === 1) {
      const problem = blockedReference(level, named[0]!);
      return problem === undefined ? { entries: named } : { entries: named, problem };
    }
  }
  return scope.levels.some((level) => level.hidden.some((entry) => entry.name === name))
    ? { entries: [], problem: { code: "UndeclaredTable", name, reason: invalidReference(name) } }
    : { entries: [] };
};

/** The column `name` missing from `entries`, attributed to their relation when there is one. */
const missingColumn = (entries: readonly Entry[], name: string, written: string): Found => {
  const [only, ...others] = entries;
  const key = others.length ? undefined : only?.relation;
  return {
    entries,
    origins: [],
    problem: {
      code: "UndeclaredColumn",
      column: name,
      name: written,
      ...(key === undefined ? {} : { relation: relationOfKey(key) }),
    },
  };
};

/**
 * What a column reference reads (ADR 0054 Decision 3.2), as PostgreSQL resolves it: innermost level
 * first; a bare name is a column of the items of a level, else a whole row; two columns of one name
 * at a level are ambiguous.
 */
export const lookupColumn = (reference: Record_, scope: Scope): Found => {
  const name = reference["column"] as string;
  const qualifier = reference["table"] as string | undefined;
  const schema = reference["schema"] as string | undefined;
  const system = systemColumns.has(name);
  const certain = scope.uncertain !== true;
  const written = [schema, qualifier, name].filter((part) => part !== undefined).join(".");
  if (qualifier !== undefined) {
    const { entries, problem } = namedItem(scope, qualifier, schema);
    const entry = entries[0];
    if (problem !== undefined || entry === undefined) {
      return problem === undefined
        ? missingColumn(
            scope.levels.find((level) => level.items.length)?.items ?? [],
            name,
            written,
          )
        : { entries, origins: [], problem };
    }
    if (system) {
      return { entries, origins: [] };
    }
    if (!mayHave(entry, name)) {
      return missingColumn(entries, name, written);
    }
    return withProblem(
      { entries, origins: originsOf(entry, name) },
      certain && knownCount(entry, name) > 1 ? ambiguousColumn(name) : undefined,
    );
  }
  for (const level of scope.levels) {
    const holding = level.items.filter((entry) =>
      system ? isRelation(entry) : mayHave(entry, name),
    );
    if (holding.length) {
      const count = system
        ? holding.length
        : holding.reduce((sum, entry) => sum + knownCount(entry, name), 0);
      const blocked = holding
        .map((entry) => blockedReference(level, entry))
        .find((problem) => problem !== undefined);
      return withProblem(
        {
          entries: holding,
          origins: system ? [] : holding.flatMap((entry) => originsOf(entry, name)),
        },
        blocked ?? (certain && count > 1 ? ambiguousColumn(name) : undefined),
      );
    }
    const row = level.named.filter((entry) => entry.name === name);
    if (row.length) {
      return withProblem(
        { entries: row, origins: row.flatMap(rowOrigins), row: true },
        blockedReference(level, row[0]!),
      );
    }
  }
  return missingColumn(scope.levels.find((level) => level.items.length)?.items ?? [], name, name);
};

/**
 * The items a `*` covers: those of the innermost level for `*`, else the item `[schema.]table.*`
 * names. `entries` is empty when nothing is named so.
 */
export const starItems = (star: Record_, scope: Scope): Omit<Found, "origins"> => {
  const table = star["table"] as string | undefined;
  return table === undefined
    ? { entries: scope.levels[0]?.items ?? [] }
    : namedItem(scope, table, star["schema"] as string | undefined);
};

/**
 * The scope of a `WITH`: every CTE with the names of its columns, those `SEARCH` and `CYCLE` add
 * included. A recursive CTE takes its names from its non-recursive term, the leftmost one.
 */
export const withCtes = (clause: WithClause, scope: Scope, columnsOf: ColumnsOf): Scope =>
  orderedCtes(clause).reduce<Scope>((inner, cte) => {
    const names = outputList(cteQuery(cte.query) as unknown as Record_, inner, columnsOf);
    const listed = cte.columns ?? [];
    const own = names && [...names.map((name, at) => listed[at] ?? name), ...addedColumns(cte)];
    return { ...inner, ctes: new Map([...inner.ctes, [cte.name, own]]) };
  }, scope);

/**
 * The scope each CTE of a `WITH` is read in: the CTEs before it, or all of them with `RECURSIVE`.
 * As in PostgreSQL, a recursive term reads the columns `SEARCH` and `CYCLE` add to itself.
 */
export const cteScopes = (
  clause: WithClause,
  scope: Scope,
  columnsOf: ColumnsOf,
): ((cte: CommonTableExpression) => Scope) => {
  const items = clause.with ?? [];
  const all = clause.recursive === true ? withCtes(clause, scope, columnsOf) : undefined;
  return (cte) => all ?? withCtes({ with: items.slice(0, items.indexOf(cte)) }, scope, columnsOf);
};

/** The column an unlabelled result column is named after: a column reference or a cast of one. */
export const namingColumn = (expression: unknown): string | undefined => {
  if (!isRecord(expression)) {
    return undefined;
  }
  return expression["_tag"] === "CastExpression"
    ? namingColumn(expression["expression"])
    : expression["_tag"] === "ColumnReference"
      ? (expression["column"] as string)
      : undefined;
};

/** The output column names of a query, `undefined` when one is not known. */
export const outputNames = (
  query: Record_,
  scope: Scope,
  columnsOf: ColumnsOf,
): readonly string[] | undefined => {
  return allNamed(outputList(query, scope, columnsOf));
};

/**
 * The output columns of a query, each name `undefined` when not known (PostgreSQL names more than
 * column references); `undefined` when their number is not known.
 */
const outputList = (query: Record_, scope: Scope, columnsOf: ColumnsOf): Columns | undefined => {
  const inner = withCtes(query as WithClause, scope, columnsOf);
  let body = query["body"] as Record_;
  while (body["_tag"] === "CompoundSelect") {
    const left = body["left"] as Record_;
    if (left["_tag"] === "Query") {
      return outputList(left, inner, columnsOf);
    }
    body = left;
  }
  if (body["_tag"] === "ValuesBody") {
    return valuesColumns(body);
  }
  if (body["_tag"] === "TableBody") {
    body = tableBodyCore(body);
  }
  const { level } = fromLevel(body["from"], inner, { columnsOf });
  const core = { ...inner, levels: [level, ...inner.levels] };
  const names: (string | undefined)[] = [];
  for (const item of body["columns"] as readonly Record_[]) {
    if (item["_tag"] === "AllColumns") {
      const { entries } = starItems(item, core);
      if (entries.some((entry) => entry.columns === undefined)) {
        return undefined;
      }
      names.push(...entries.flatMap((entry) => entry.columns!));
      continue;
    }
    if (item["_tag"] === "FieldExpansion") {
      return undefined;
    }
    names.push((item["label"] as string | undefined) ?? namingColumn(item["expression"]));
  }
  return names;
};

/** How a FROM item is read, and what is told while it is. */
export interface Resolver {
  readonly columnsOf: ColumnsOf;
  /** Whether a relation is a view that is not materialized. */
  readonly isView?: (schema: string, name: string) => boolean;
  /** A reference PostgreSQL refuses while it builds the FROM. */
  readonly report?: (problem: UnresolvedName) => void;
  /** Whether the items may repeat the name of a leading entry: `MERGE` has its own refusal. */
  readonly separateNames?: true;
  /**
   * Each part of the FROM with the scope that reads it: the table references, `TABLESAMPLE`
   * arguments, derived queries and `ON` conditions. Returns the part, changed or the same.
   */
  readonly visit?: (node: unknown, scope: Scope) => unknown;
}

/** One FROM item, built. */
interface Built {
  /** Its columns, for bare names and `*`. */
  readonly item: Entry;
  /** Its names, for qualified names. */
  readonly named: readonly Entry[];
  readonly node: unknown;
  /** Every entry it adds to the query's FROM, named or hidden. */
  readonly rtable: readonly Entry[];
}

const lateralDetail = "The combining JOIN type must be INNER or LEFT for a LATERAL reference.";

/** `columns` without one occurrence of each of `merged`. */
const unmerged = (columns: readonly string[], merged: readonly string[]): readonly string[] => {
  const rest = [...columns];
  for (const name of merged) {
    const at = rest.indexOf(name);
    if (at >= 0) {
      rest.splice(at, 1);
    }
  }
  return rest;
};

const builtinSamples = new Set(["bernoulli", "system"]);

/**
 * The level of a FROM item (absent for none) after the `leading` entries (the written table of a
 * data statement), as PostgreSQL builds it: each item introduces its columns, alias column lists
 * rename the first ones, LATERAL items see the items before them, `USING` and `NATURAL` merge
 * columns, and an aliased joined table hides the names inside it. `scope` is the scope outside
 * the query. The parts of the item are told to `resolver.visit`, and the refusals to
 * `resolver.report`; `node` is the item with the parts `visit` returned. `sources` gives, for the
 * leaf entry of a derived table, a table function or a relation (the one `originsOf` returns), the
 * part that makes its columns and the scope that reads it: its query, its functions, its reference
 * without `TABLESAMPLE`. A CTE reference and an `ON` condition have none.
 */
export const fromLevel = (
  item: unknown,
  scope: Scope,
  resolver: Resolver,
  leading: readonly Entry[] = [],
): {
  readonly level: Level;
  readonly node: unknown;
  readonly sources: ReadonlyMap<Entry, { readonly node: unknown; readonly scope: Scope }>;
} => {
  const sources = new Map<Entry, { readonly node: unknown; readonly scope: Scope }>();
  const { columnsOf, isView, report = () => undefined, visit = (node) => node } = resolver;
  const within = (level: Level): Scope => ({ ctes: scope.ctes, levels: [level, ...scope.levels] });
  /** Two named items of one name, but two tables of different relations without alias. */
  const conflicts = (before: readonly Entry[], added: readonly Entry[]) => {
    for (const entry of added) {
      if (
        entry.name !== "" &&
        before.some(
          (other) =>
            other.name === entry.name &&
            !(
              other.schema !== undefined &&
              entry.schema !== undefined &&
              other.relation !== entry.relation
            ),
        )
      ) {
        report({
          code: "DuplicateRelation",
          name: entry.name,
          reason: `table name "${entry.name}" specified more than once`,
        });
      }
    }
  };
  /** `entry` under an alias column list; `available` are its columns, names not all known. */
  const renamed = (
    entry: Entry,
    aliases: readonly string[] | undefined,
    label: "JSON_TABLE function" | "join expression" | "table" | "XMLTABLE function",
    available: Columns | undefined = entry.columns,
  ): Entry => {
    if (aliases === undefined) {
      return entry;
    }
    const { name } = entry;
    if (available !== undefined && aliases.length > available.length) {
      report({
        code: "IncompatibleChange",
        name,
        reason: `${label === "JSON_TABLE function" || label === "XMLTABLE function" ? label : `${label} "${name}"`} has ${available.length} columns available but ${aliases.length} columns specified`,
      });
    }
    return {
      columns: allNamed(available && [...aliases, ...available.slice(aliases.length)]),
      name,
      renames: { aliases, item: entry },
    };
  };
  /**
   * The columns of a table function: of each function its definition list or its result, then
   * `ordinality`; `undefined` when one function's are not known.
   */
  const functionColumns = (item: TableFunction): readonly string[] | undefined => {
    const name = functionItemName(item);
    const lists = item.functions.map(({ call, definitions }) => {
      if (definitions !== undefined) {
        const names = definitions.map((definition) => definition.name);
        const twice = names.find((column, at) => names.indexOf(column) !== at);
        if (twice !== undefined) {
          report({
            code: "DuplicateColumn",
            column: twice,
            name: twice,
            reason: `column name "${twice}" specified more than once`,
          });
        }
        return names;
      }
      const result = columnsOf.resultOf?.(call);
      // Only a function alone takes the alias for its one column.
      return result === "scalar" ? [item.functions.length === 1 ? name : call.name] : result;
    });
    return lists.every((list) => list !== undefined)
      ? [...lists.flat(), ...(item.ordinality === true ? ["ordinality"] : [])]
      : undefined;
  };
  /** The merged columns of a join, refusing what PostgreSQL refuses; the first refusal only. */
  const mergedColumns = (node: Record_, left: Entry, right: Entry) => {
    const sides = [
      ["left", left],
      ["right", right],
    ] as const;
    const using = node["using"] as readonly string[] | undefined;
    const merged =
      using ??
      (node["natural"] === true
        ? left.columns &&
          right.columns && [
            ...new Set(left.columns.filter((name) => right.columns!.includes(name))),
          ]
        : []);
    const seen = new Set<string>();
    for (const column of merged ?? []) {
      if (seen.has(column)) {
        report({
          code: "DuplicateColumn",
          column,
          name: column,
          reason: `column name "${column}" appears more than once in USING clause`,
        });
        return [...new Set(merged)];
      }
      seen.add(column);
      for (const [side, entry] of sides) {
        const count = knownCount(entry, column);
        if (count === 0 && entry.columns !== undefined) {
          report({
            code: "UndeclaredColumn",
            column,
            name: column,
            reason: `column "${column}" specified in USING clause does not exist in ${side} table`,
          });
          return merged;
        }
        if (count > 1) {
          report({
            code: "IncompatibleChange",
            column,
            name: column,
            reason: `common column name "${column}" appears more than once in ${side} table`,
          });
          return merged;
        }
      }
    }
    return merged;
  };

  const build = (node: Record_, lateral: Level, rtable: readonly Entry[]): Built => {
    const aliases = node["columnAliases"] as readonly string[] | undefined;
    const alias = node["alias"] as string | undefined;
    switch (node["_tag"]) {
      case "DerivedTable": {
        // A derived table that is not LATERAL sees none of the items before it.
        const inner = within(node["lateral"] === true ? lateral : hiddenLevel(rtable));
        const query = visit(node["query"], inner);
        const outputs = outputList(node["query"] as Record_, inner, columnsOf);
        const leaf: Entry = { columns: allNamed(outputs), name: alias ?? "" };
        sources.set(leaf, { node: node["query"], scope: inner });
        const entry = renamed(leaf, aliases, "table", outputs);
        return {
          item: entry,
          named: alias === undefined ? [] : [entry],
          node: query === node["query"] ? node : { ...node, query },
          rtable: [entry],
        };
      }
      case "JsonTable": {
        const item = node as unknown as JsonTable;
        // Like a function, PostgreSQL reads it as LATERAL, written so or not.
        const reads = within(lateral);
        const twice = jsonTableDuplicate(item);
        if (twice !== undefined) {
          report({
            code: "DuplicateColumn",
            column: twice,
            name: twice,
            reason: `duplicate JSON_TABLE column or path name: ${twice}`,
          });
        }
        const visited = visit(node, reads);
        const leaf: Entry = {
          columns: allNamed(jsonTableColumnNames(item)),
          name: functionItemName(item),
        };
        sources.set(leaf, { node, scope: reads });
        const entry = renamed(leaf, aliases, "JSON_TABLE function");
        return { item: entry, named: [entry], node: visited, rtable: [entry] };
      }
      case "XmlTable": {
        const item = node as unknown as XmlTable;
        // Like a function, PostgreSQL reads it as LATERAL, written so or not.
        const reads = within(lateral);
        const twice = xmlTableDuplicate(item);
        if (twice !== undefined) {
          report({
            code: "DuplicateColumn",
            column: twice,
            name: twice,
            reason: `column name "${twice}" is not unique`,
          });
        }
        const visited = visit(node, reads);
        const leaf: Entry = {
          columns: allNamed(xmlTableColumnNames(item)),
          name: functionItemName(item),
        };
        sources.set(leaf, { node, scope: reads });
        const entry = renamed(leaf, aliases, "XMLTABLE function");
        return { item: entry, named: [entry], node: visited, rtable: [entry] };
      }
      case "TableFunction": {
        const item = node as unknown as TableFunction;
        // PostgreSQL reads every function of FROM as LATERAL, written so or not.
        const functions = visit(node["functions"], within(lateral));
        const leaf: Entry = { columns: functionColumns(item), name: functionItemName(item) };
        sources.set(leaf, { node: node["functions"], scope: within(lateral) });
        const entry = renamed(leaf, aliases, "table");
        return {
          item: entry,
          named: [entry],
          node: functions === node["functions"] ? node : { ...node, functions },
          rtable: [entry],
        };
      }
      case "Join": {
        const left = build(node["left"] as Record_, lateral, rtable);
        const kind = node["kind"];
        const blocking = kind === "RIGHT" || kind === "FULL";
        const right = build(
          node["right"] as Record_,
          {
            blocked: new Map([
              ...(lateral.blocked ?? []),
              ...(blocking
                ? [...left.named, left.item].map((entry) => [entry, lateralDetail] as const)
                : []),
            ]),
            hidden: [...lateral.hidden, ...left.rtable],
            items: [...lateral.items, left.item],
            named: [...lateral.named, ...left.named],
          },
          [...rtable, ...left.rtable],
        );
        conflicts(left.named, right.named);
        const merged = mergedColumns(node, left.item, right.item);
        const sides = [...left.rtable, ...right.rtable];
        // `ON` sees the two sides only.
        const on =
          node["on"] === undefined
            ? undefined
            : visit(
                node["on"],
                within({
                  hidden: [...rtable, ...sides],
                  items: [left.item, right.item],
                  named: [...left.named, ...right.named],
                }),
              );
        const joined: Joined = {
          left: left.item,
          merged,
          ...(node["natural"] === true ? { natural: true as const } : {}),
          right: right.item,
        };
        const join: Entry = {
          columns:
            merged !== undefined &&
            left.item.columns !== undefined &&
            right.item.columns !== undefined
              ? [
                  ...merged,
                  ...unmerged(left.item.columns, merged),
                  ...unmerged(right.item.columns, merged),
                ]
              : undefined,
          join: joined,
          name: "",
        };
        const usingAlias = node["usingAlias"] as string | undefined;
        const named: readonly Entry[] =
          usingAlias === undefined ? [] : [{ columns: merged, join: joined, name: usingAlias }];
        conflicts([...left.named, ...right.named], named);
        const written =
          left.node === node["left"] && right.node === node["right"] && on === node["on"]
            ? node
            : { ...node, left: left.node, right: right.node, ...(on === undefined ? {} : { on }) };
        if (alias !== undefined) {
          const entry = renamed({ ...join, name: alias }, aliases, "join expression");
          return {
            item: entry,
            named: [entry],
            node: written,
            rtable: [...sides, ...named, entry],
          };
        }
        return {
          item: join,
          named: [...left.named, ...right.named, ...named],
          node: written,
          rtable: [...sides, ...named],
        };
      }
      default: {
        const { only, sample, schema, table } = node as {
          readonly only?: true;
          readonly sample?: Record_;
          readonly schema?: string;
          readonly table: string;
        };
        // After `resolveQuery`, a name without a schema is a CTE.
        const cte = schema === undefined ? scope.ctes.get(table) : undefined;
        const own: Entry =
          schema === undefined
            ? { columns: allNamed(cte), name: alias ?? table }
            : {
                columns: columnsOf(schema, table),
                ...(only === true ? {} : { descends: true as const }),
                name: alias ?? table,
                relation: tableKey({ name: table, schema }),
                ...(alias === undefined ? { schema } : {}),
              };
        let written: unknown = node;
        if (sample !== undefined) {
          if (schema === undefined || isView?.(schema, table) === true) {
            report({
              code: "WrongObjectKind",
              name: table,
              reason: "TABLESAMPLE clause can only be applied to tables and materialized views",
            });
          }
          const method = sample["method"] as string;
          const methodSchema = sample["schema"] as string | undefined;
          if (
            !builtinSamples.has(method) ||
            (methodSchema !== undefined && methodSchema !== "pg_catalog")
          ) {
            const name = methodSchema === undefined ? method : `${methodSchema}.${method}`;
            report({
              code: "UndeclaredFunction",
              name,
              reason: `tablesample method ${name} does not exist`,
            });
          }
          // Its arguments see none of the FROM items, its own included.
          const arguments_ = visit(sample, within(hiddenLevel([...rtable, own])));
          written = arguments_ === sample ? node : { ...node, sample: arguments_ };
        }
        if (schema !== undefined) {
          const { sample: _sample, ...bare } = node as Record_;
          sources.set(own, { node: bare, scope: within(hiddenLevel(rtable)) });
        }
        const entry = renamed(own, aliases, "table", cte ?? own.columns);
        return {
          item: entry,
          named: [entry],
          node: visit(written, within(hiddenLevel(rtable))),
          rtable: [entry],
        };
      }
    }
  };

  const list = isRecord(item) && item["_tag"] === "FromList";
  const elements = (list ? item["items"] : item === undefined ? [] : [item]) as readonly Record_[];
  // The written table of a data statement is not for its FROM items to read.
  const blocked = new Map(leading.map((entry) => [entry, unreferenceable(entry.name)]));
  let named = leading;
  let items = leading;
  let rtable = leading;
  const nodes: unknown[] = [];
  for (const element of elements) {
    const built = build(element, { blocked, hidden: rtable, items, named }, rtable);
    if (resolver.separateNames !== true) {
      conflicts(named, built.named);
    }
    named = [...named, ...built.named];
    items = [...items, built.item];
    rtable = [...rtable, ...built.rtable];
    nodes.push(built.node);
  }
  const node = list
    ? nodes.some((entry, at) => entry !== elements[at])
      ? { ...item, items: nodes }
      : item
    : (nodes[0] ?? item);
  return {
    level: { hidden: rtable.filter((entry) => !named.includes(entry)), items, named },
    node,
    sources,
  };
};
