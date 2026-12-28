import type { TableIdentity } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { CreateTrigger } from "./codecs/create-trigger/create-trigger-rule.ts";
import type { CreateView } from "./codecs/create-view/create-view-rule.ts";
// Name resolution of data statements (ADR 0036 Decision 3): every relation and column they name
// must resolve in the structure at the statement. Rows, values and types are not checked. The
// walks read shapes, so the expression forms of a derived grammar are covered.
import { assignedColumns } from "./codecs/data-statements.ts";
import type { DataStatement, Upsert } from "./codecs/data-statements.ts";
import type { Expression, FunctionCall, PatternExpression } from "./codecs/expression/types.ts";
import type {
  FromClause,
  IndexHint,
  Query,
  QueryCore,
  ResultColumn,
  TableSource,
  WithClause,
} from "./codecs/query/types.ts";
import { foldIdentifier } from "./schema-identity.ts";
import type { ExternalContent, VocabularySource } from "./virtual-tables.ts";

/** A table, view or system relation, as a statement reads it. Names are folded. */
export type Relation =
  /** Its columns are not known: any column name resolves, `rowid` included. */
  | { readonly columns: undefined; readonly kind: "opaque"; readonly schema: string }
  /**
   * A virtual table (ADR 0077 Decisions 7 and 8): the columns of a known module, and none for
   * another, whose names are then not checked.
   */
  | {
      readonly columns: readonly string[] | undefined;
      /** `content=''`. */
      readonly contentless: boolean;
      /** The external content, which each read and write of the table reads. */
      readonly external?: ExternalContent;
      /** The columns that only their name reaches. */
      readonly hidden: readonly string[];
      readonly kind: "virtual";
      /** Folded. */
      readonly module: string;
      readonly readsAnyTable: boolean;
      readonly rowid: boolean;
      readonly schema: string;
      /** The FTS table that each read looks up. */
      readonly searched?: VocabularySource;
    }
  /** A shadow table: known columns, rows that its module writes (ADR 0077 Decision 6.3). */
  | {
      readonly columns: readonly string[];
      readonly kind: "shadow";
      readonly rowid: boolean;
      readonly schema: string;
    }
  | {
      readonly columns: readonly string[];
      readonly kind: "table";
      readonly rowid: boolean;
      readonly schema?: string;
    }
  | { readonly kind: "view"; readonly schema: string; readonly view: CreateView };

/** The structure at the statement. Names are folded. */
export interface Catalog {
  /**
   * Whether the schema has the index. `undefined`: an attached file may have it, and replay cannot
   * see it.
   */
  readonly hasIndex: (name: string, schema: string) => boolean | undefined;
  /** The table, view or system relation that `name` denotes; unqualified, as SQLite searches. */
  readonly relation: (name: string, schema: string | undefined) => Relation | undefined;
}

/** A name that did not resolve, or a query that a column trace refuses. */
interface ResolutionFailure {
  readonly code: "IncompatibleChange" | "UndeclaredColumn" | "UndeclaredIndex" | "UndeclaredTable";
  readonly column?: string;
  readonly message: string;
  /** The relation that misses the column, when the reference tells which one it is. */
  readonly owner?: { readonly name: string; readonly schema?: string };
  /** Absent for a column. */
  readonly relation?: { readonly name: string; readonly schema?: string };
  /** A relation named without a schema that no known schema has: an attached one may. */
  readonly unqualified?: string;
}

/** What a data statement reads and writes, from the relations the resolver found. */
export interface Access {
  /** A read the resolver cannot enumerate, such as a table-valued function. */
  readonly opaque: boolean;
  readonly readColumns: readonly { readonly column: string; readonly table: TableIdentity }[];
  readonly readTables: readonly TableIdentity[];
  /** The written table; absent for SELECT. */
  readonly write?: {
    /** The columns assigned or inserted, folded. */
    readonly columns: readonly string[];
    readonly overwrites: "every column" | readonly string[];
    readonly target: TableIdentity;
    /** The target is a view, whose triggers write elsewhere. */
    readonly view: boolean;
  };
}

export interface Resolution {
  readonly access: Access;
  readonly failures: readonly ResolutionFailure[];
  /** The columns read inside one of the `tracked` expressions. */
  readonly readsOf: (expression: unknown) => Access["readColumns"];
  /** Every declared or missing relation that the statement names, view bodies included. */
  readonly relations: readonly { readonly name: string; readonly schema?: string }[];
}

/** A column whose readers a column rename looks for. Names are folded. */
export interface WatchedColumn {
  readonly column: string;
  readonly table: { readonly name: string; readonly schema: string };
}

/** A view or trigger of the schema `schema`. */
export type SchemaBody =
  | { readonly schema: string; readonly view: CreateView }
  | { readonly schema: string; readonly trigger: CreateTrigger };

export interface ColumnTrace {
  /** The column references that read the watched column. */
  readonly bound: ReadonlySet<unknown>;
  readonly failures: readonly ResolutionFailure[];
  /** Why SQLite alone can tell what a reference with the column's name reads. */
  readonly problem: string | undefined;
  readonly relations: Resolution["relations"];
}

/** The folded names of a relation's columns in order; `undefined` when they are not known. */
type Columns = readonly string[] | undefined;

interface Source {
  readonly columns: Columns;
  /** The columns that only their name reaches: `*`, NATURAL and INSERT leave them out. */
  readonly hidden?: readonly string[];
  /** What full-text search takes each column as. */
  readonly marks?: ReadonlyMap<string, Mark>;
  /** The columns that NATURAL or USING merges into those of an earlier source. */
  readonly merged?: ReadonlySet<string>;
  /** The name that qualifies its columns: the alias, otherwise the table's. */
  readonly name?: string;
  /** `excluded`, the row proposed for insertion: not a read of the table. */
  readonly proposed?: true;
  /** `new` and `old` of a trigger, which only their name reaches. */
  readonly qualifiedOnly?: true;
  /**
   * The columns of a contentless `fts4` table, which only a `MATCH` query reads and no query
   * reads the value of (ADR 0077 Decision 9.1).
   */
  readonly refused?: ReadonlySet<string>;
  readonly rowid: boolean;
  /** Absent for an aliased source, which only its alias qualifies. */
  readonly schema?: string;
  /** The relation read; absent for a query or a missing one. */
  readonly table?: { readonly name: string; readonly schema?: string };
}

/** A column that `MATCH` and the auxiliary functions treat as one of a module's. */
interface FullText {
  readonly module: string;
  /** `geometry`: an R*Tree column, whose `MATCH` calls a function of the application. */
  readonly role: "column" | "geometry" | "rank" | "rowid" | "table";
}

/** `unknown` is never refused; `undefined` is a column that is not full-text. */
type Mark = FullText | "unknown" | undefined;

/** What a column reference resolved to. */
interface Reference {
  readonly mark: Mark;
  readonly source?: Source;
}

/** The auxiliary functions of the full-text modules, whose first argument is the table. */
const auxiliaryFunctions: Readonly<Record<string, readonly string[]>> = {
  bm25: ["fts5"],
  highlight: ["fts5"],
  matchinfo: ["fts3", "fts4"],
  offsets: ["fts3", "fts4"],
  optimize: ["fts3", "fts4"],
  snippet: ["fts3", "fts4", "fts5"],
};

const markOf = (source: Source, column: string): Mark =>
  source.columns === undefined ? "unknown" : source.marks?.get(column);

/** A written table: the rules of reads of a contentless `fts4` table do not apply to it. */
const writeTarget = ({ refused: _, ...source }: Source): Source => source;

/** The full-text marks of a virtual table's columns; `undefined` for another module. */
const virtualMarks = (
  { columns, hidden, module }: Extract<Relation, { readonly kind: "virtual" }>,
  table: string,
): ReadonlyMap<string, Mark> | undefined => {
  if (columns === undefined) {
    return undefined;
  }
  if (module === "rtree" || module === "rtree_i32") {
    const geometry: FullText = { module, role: "geometry" };
    return new Map([...columns, ...hidden].map((column) => [column, geometry]));
  }
  if (module !== "fts3" && module !== "fts4" && module !== "fts5") {
    return undefined;
  }
  const five = module === "fts5";
  return new Map<string, Mark>([
    // `rowid` of `fts5` has a refusal of its own.
    ...(five
      ? [...rowidNames].map((name): [string, Mark] => [name, { module, role: "rowid" }])
      : []),
    ...columns.map((name): [string, Mark] => [name, { module, role: "column" }]),
    ...hidden.flatMap((name): [string, Mark][] =>
      name === table
        ? [[name, { module, role: "table" }]]
        : five && name === "rank"
          ? [[name, { module, role: "rank" }]]
          : [],
    ),
  ]);
};

/** The operands of nested `AND` expressions. */
const conjuncts = (value: unknown): readonly unknown[] =>
  isRecord(value) && value["_tag"] === "BinaryExpression" && value["operator"] === "AND"
    ? [...conjuncts(value["left"]), ...conjuncts(value["right"])]
    : [value];

interface Scope {
  readonly aliases: ReadonlySet<string>;
  readonly parent: Scope | undefined;
  readonly sources: readonly Source[];
}

interface Environment {
  readonly ctes: ReadonlyMap<string, () => Columns>;
  /** The schema that unqualified names resolve in: that of the enclosing non-temp view. */
  readonly home: string | undefined;
  /** Starts the messages. */
  readonly verb: string;
  /** The views being resolved. */
  readonly views: ReadonlySet<CreateView>;
}

export const rowidNames: ReadonlySet<string> = new Set(["rowid", "_rowid_", "oid"]);

const written = (schema: string | undefined, name: string) =>
  schema === undefined ? name : `${schema}.${name}`;

const has = (source: Source, column: string) =>
  source.columns === undefined ||
  source.columns.includes(column) ||
  source.hidden?.includes(column) === true ||
  (source.rowid && rowidNames.has(column));

/** A column reference that is a whole ORDER BY term, COLLATE aside. */
const bareColumn = (term: unknown): { readonly parts: readonly string[] } | undefined => {
  let expression = (term as { readonly expression: unknown }).expression;
  while (isRecord(expression) && expression["_tag"] === "CollateExpression") {
    expression = expression["operand"];
  }
  return isRecord(expression) &&
    expression["_tag"] === "ColumnReference" &&
    (expression["parts"] as readonly string[]).length === 1
    ? (expression as unknown as { readonly parts: readonly string[] })
    : undefined;
};

export const columnReferences = (
  value: unknown,
): readonly { readonly parts: readonly string[] }[] => {
  if (Array.isArray(value)) {
    return value.flatMap(columnReferences);
  }
  if (!isRecord(value)) {
    return [];
  }
  return value["_tag"] === "ColumnReference"
    ? [value as unknown as { readonly parts: readonly string[] }]
    : Object.values(value).flatMap(columnReferences);
};

const concat = (lists: readonly Columns[]): Columns =>
  lists.some((list) => list === undefined) ? undefined : lists.flatMap((list) => list!);

/** The name that SQLite gives a result column that has an expression. */
const columnName = (column: Extract<ResultColumn, { _tag: "ExpressionColumn" }>): string => {
  if (column.alias !== undefined) {
    return foldIdentifier(column.alias);
  }
  if (column.implicitBooleanSource !== undefined) {
    return foldIdentifier(column.implicitBooleanSource);
  }
  let expression: unknown = column.expression;
  while (isRecord(expression)) {
    if (expression["_tag"] === "ColumnReference") {
      return foldIdentifier((expression["parts"] as readonly string[]).at(-1)!);
    }
    expression =
      expression["_tag"] === "CollateExpression"
        ? expression["operand"]
        : expression["_tag"] === "FunctionCall"
          ? (expression["arguments"] as readonly unknown[])[0]
          : undefined;
  }
  return "";
};

const resolver = (
  catalog: Catalog,
  tracked: ReadonlySet<unknown> = new Set(),
  watch?: WatchedColumn,
) => {
  const bound = new Set<unknown>();
  /**
   * A view or trigger body is resolved, not run: the lookups of its virtual tables and the
   * refusals of a running query (`failRead`) do not apply, only the names that must resolve.
   */
  let inBody = false;
  /** The ORDER BY references that `observe` does not judge from the sources. */
  const ordering = new Set<unknown>();
  let problem: string | undefined;
  const failures: ResolutionFailure[] = [];
  const relations: { name: string; schema?: string }[] = [];
  const readTables = new Map<string, TableIdentity>();
  const readColumns = new Map<string, { column: string; table: TableIdentity }>();
  const trackedReads = new Map<unknown, typeof readColumns>();
  /** The reads of the tracked expressions being walked. */
  const collecting: (typeof readColumns)[] = [];
  let opaque = false;
  let write: Access["write"];

  const identityOf = (table: {
    readonly name: string;
    readonly schema?: string;
  }): TableIdentity => ({
    catalog: table.schema ?? "main",
    name: table.name,
  });
  const readTable = (table: { readonly name: string; readonly schema?: string }) => {
    const identity = identityOf(table);
    readTables.set(`${identity.catalog}.${identity.name}`, identity);
  };
  /** The marks of the columns that a query gives, aligned with them. */
  const provenance = new WeakMap<readonly string[], readonly Mark[]>();
  const references = new WeakMap<object, Reference>();
  /** Whether the walk is in the left operand of `MATCH`, which reads no value. */
  let matching = false;
  const sourceColumns = (columns: Columns): Pick<Source, "columns" | "marks"> => {
    const marks = columns && provenance.get(columns);
    return {
      columns,
      ...(marks ? { marks: new Map(columns!.map((name, index) => [name, marks[index]])) } : {}),
    };
  };
  /** `names` with the marks that `from` had at the same positions. */
  const renamed = (names: Columns, from: Columns): Columns => {
    if (names !== undefined && names !== from) {
      provenance.set(
        names,
        from === undefined ? names.map(() => "unknown") : (provenance.get(from) ?? []),
      );
    }
    return names;
  };
  /** Refusals that SQLite raises only when the query runs, so not in a view or trigger body. */
  const failRead = (failure: ResolutionFailure) => {
    if (!inBody) {
      fail(failure);
    }
  };
  const logicError = (env: Environment) =>
    failRead({ code: "IncompatibleChange", message: `${env.verb}: SQL logic error` });
  const readColumn = (source: Source, column: string, env: Environment) => {
    if (!matching && source.refused?.has(column)) {
      logicError(env);
    }
    if (source.table === undefined || source.proposed) {
      return;
    }
    const table = identityOf(source.table);
    for (const reads of [readColumns, ...collecting]) {
      reads.set(`${table.catalog}.${table.name}.${column}`, { column, table });
    }
  };

  const fail = (failure: ResolutionFailure) => {
    if (!failures.some((item) => item.message === failure.message)) {
      failures.push(failure);
    }
  };

  const noColumn = (env: Environment, parts: readonly string[], source?: Source) =>
    fail({
      code: "UndeclaredColumn",
      ...(source?.table === undefined ? {} : { owner: source.table }),
      column: foldIdentifier(parts.at(-1)!),
      message: `${env.verb}: column ${parts.join(".")} is not declared`,
    });

  /** Judges what the reference `node` reads among the sources `hit` that have its column. */
  const observe = (node: unknown, hit: readonly Source[], name: string, qualified: boolean) => {
    if (watch === undefined || name !== watch.column || ordering.has(node)) {
      return;
    }
    if (!qualified && hit.some((source) => source.merged?.has(name))) {
      problem ??= `reads ${name}, which a NATURAL or USING join merges`;
    }
    const known = hit.filter(
      (source) => source.columns !== undefined && (qualified || !source.merged?.has(name)),
    );
    if (hit.length && !hit.some((source) => source.columns !== undefined)) {
      problem ??= `reads ${name} from a source whose columns are not known`;
    } else if (known.length > 1) {
      problem ??= `would read the ambiguous column name ${name}`;
    } else if (
      known[0]?.table?.name === watch.table.name &&
      known[0].table.schema === watch.table.schema
    ) {
      bound.add(node);
    }
  };

  /** The ORDER BY of a compound query names a result column of the first query that has it. */
  const compoundOrder = (orderBy: unknown, cores: readonly QueryCore[]) => {
    if (watch === undefined || !Array.isArray(orderBy)) {
      return;
    }
    const matches = (name: string) => foldIdentifier(name) === watch.column;
    for (const term of orderBy) {
      const references = columnReferences(term).filter((item) => matches(item.parts.at(-1)!));
      for (const item of columnReferences(term)) {
        ordering.add(item);
      }
      if (!references.length) {
        continue;
      }
      const node = bareColumn(term);
      const found = cores
        .flatMap((item) => (item._tag === "SelectQuery" ? item.columns : []))
        .flatMap((item): { readonly read: { readonly parts: readonly string[] } | undefined }[] => {
          if (item._tag !== "ExpressionColumn") {
            return [];
          }
          if (item.alias !== undefined) {
            return matches(item.alias) ? [{ read: undefined }] : [];
          }
          const [read] = columnReferences(item.expression);
          return read && matches(read.parts.at(-1)!) ? [{ read }] : [];
        })[0];
      if (node === undefined || found === undefined) {
        problem ??= `orders a compound query by ${watch.column}`;
      } else if (found.read !== undefined && bound.has(found.read)) {
        bound.add(node);
      }
    }
  };

  const column = (
    parts: readonly string[],
    scope: Scope | undefined,
    env: Environment,
    node?: unknown,
  ): Reference => {
    const unknown: Reference = { mark: "unknown" };
    const reference = (hit: readonly Source[], name: string): Reference =>
      hit.length ? { mark: markOf(hit[0]!, name), source: hit[0]! } : unknown;
    const folded = parts.map(foldIdentifier);
    const name = folded.at(-1)!;
    const table = folded.at(-2);
    const schema = folded.length === 3 ? folded[0] : undefined;
    let nearest: readonly Source[] = [];
    for (let current = scope; current !== undefined; current = current.parent) {
      if (table === undefined) {
        nearest = nearest.length ? nearest : current.sources;
        const hit = current.sources.filter((source) => !source.qualifiedOnly && has(source, name));
        if (hit.length || current.aliases.has(name)) {
          observe(node, hit, name, false);
          for (const source of hit) {
            readColumn(source, name, env);
          }
          return reference(hit, name);
        }
        continue;
      }
      const named = current.sources.filter(
        (source) => source.name === table && (schema === undefined || source.schema === schema),
      );
      if (named.length) {
        if (!named.some((source) => has(source, name))) {
          noColumn(env, parts, named.length === 1 ? named[0] : undefined);
        }
        const hit = named.filter((item) => has(item, name));
        observe(node, hit, name, true);
        for (const source of hit) {
          readColumn(source, name, env);
        }
        return reference(hit, name);
      }
    }
    if (table === undefined) {
      noColumn(env, parts, nearest.length === 1 ? nearest[0] : undefined);
    } else {
      const qualifier = parts.slice(0, -1).join(".");
      fail({
        code: "UndeclaredTable",
        message: `${env.verb}: table ${qualifier} is not named by the query`,
        relation: { name: table, ...(schema === undefined ? {} : { schema }) },
      });
    }
    return unknown;
  };

  /** The relation that a statement names, or `undefined` after reporting that none exists. */
  const named = (
    name: string,
    schema: string | undefined,
    env: Environment,
    reads = true,
  ):
    | {
        readonly opaque: boolean;
        readonly schema?: string;
        readonly source: Source;
        readonly view: boolean;
        /** A virtual table whose rows may follow from any table. */
        readonly virtual: boolean;
      }
    | undefined => {
    const folded = foldIdentifier(name);
    const scope = schema === undefined ? env.home : foldIdentifier(schema);
    const requested = { name: folded, ...(scope === undefined ? {} : { schema: scope }) };
    relations.push(requested);
    const found = catalog.relation(folded, scope);
    if (found === undefined) {
      fail({
        code: "UndeclaredTable",
        message: `${env.verb}: table ${written(schema, name)} is not declared`,
        relation: requested,
        ...(scope === undefined ? { unqualified: `${env.verb}: table ${name}` } : {}),
      });
      return undefined;
    }
    const own = found.schema === undefined ? {} : { schema: found.schema };
    if (reads) {
      readTable({ name: folded, ...own });
      opaque ||= readsUnknown(found);
    }
    if (found.kind === "virtual" && !inBody) {
      moduleReads(found, env, new Set([`${found.schema}.${folded}`]));
      if (reads) {
        searchedTable(found, env);
      }
    }
    return {
      ...own,
      opaque: found.kind === "opaque",
      source: {
        ...(found.kind === "view"
          ? sourceColumns(view(found.view, found.schema, env))
          : { columns: found.columns }),
        name: folded,
        ...(found.kind === "virtual" ? virtualSource(found, folded) : {}),
        rowid: found.kind !== "view" && found.kind !== "opaque" && found.rowid,
        table: { name: folded, ...own },
        ...own,
      },
      view: found.kind === "view",
      virtual: found.kind === "virtual" && readsUnknown(found),
    };
  };

  /**
   * Whether a read of the relation may read tables that replay cannot tell. A shadow table's
   * content follows from what its module reads.
   */
  const readsUnknown = (found: Relation) =>
    found.kind === "shadow" || (found.kind === "virtual" && found.readsAnyTable && !found.external);

  /**
   * Each read and write of an FTS table with external content reads the source, which must have
   * the columns it names (ADR 0077 Decision 7.2). `visited` holds the tables that led here.
   */
  const moduleReads = (
    { external, module, schema }: Extract<Relation, { readonly kind: "virtual" }>,
    env: Environment,
    visited: ReadonlySet<string>,
  ) => {
    if (!external) {
      return;
    }
    const { columns, rowid, source: name } = external;
    const requested = { name, schema };
    relations.push(requested);
    // FTS3 and FTS4 have one message for what they cannot read.
    const message = (reason: string) =>
      `${env.verb}: ${module === "fts5" ? reason : "SQL logic error"}`;
    const found = catalog.relation(name, schema);
    if (found === undefined) {
      fail({
        code: "UndeclaredTable",
        message: message(`no such table: ${schema}.${name}`),
        relation: requested,
      });
      return;
    }
    readTable(requested);
    opaque ||= readsUnknown(found);
    if (found.kind === "virtual" && found.external) {
      if (visited.has(`${schema}.${name}`)) {
        fail({
          code: "IncompatibleChange",
          message: message("recursively defined fts5 content table"),
        });
        return;
      }
      moduleReads(found, env, new Set([...visited, `${schema}.${name}`]));
    }
    const source: Source = {
      columns: found.kind === "view" ? view(found.view, found.schema, env) : found.columns,
      ...(found.kind === "virtual" ? { hidden: found.hidden } : {}),
      rowid: found.kind !== "view" && found.kind !== "opaque" && found.rowid,
      table: requested,
    };
    const needed = [rowid, ...columns];
    const missing = needed.find((column) => !has(source, column));
    if (missing !== undefined) {
      fail({
        code: "UndeclaredColumn",
        column: missing,
        message: message(`no such column: T.${missing}`),
        owner: requested,
      });
      return;
    }
    for (const column of needed) {
      readColumn(source, column, env);
    }
  };

  /** `fts5vocab` and `fts4aux` look their FTS table up at each read (ADR 0077 Decision 7.2). */
  const searchedTable = (
    found: Extract<Relation, { readonly kind: "virtual" }>,
    env: Environment,
  ) => {
    if (!found.searched) {
      return;
    }
    const { modules, schema = found.schema, table } = found.searched;
    const requested = { name: table, schema };
    relations.push(requested);
    const target = catalog.relation(table, schema);
    // The unknown part of an attached schema may have the table.
    if (
      target?.kind === "opaque" ||
      (target?.kind === "virtual" && modules.includes(target.module))
    ) {
      return;
    }
    fail({
      code: "UndeclaredTable",
      message: `${env.verb}: ${found.module === "fts5vocab" ? `no such fts5 table: ${schema}.${table}` : "SQL logic error"}`,
      ...(target === undefined ? { relation: requested } : {}),
    });
  };

  const virtualSource = (
    found: Extract<Relation, { readonly kind: "virtual" }>,
    table: string,
  ): Pick<Source, "hidden" | "marks" | "refused"> => {
    const marks = virtualMarks(found, table);
    return {
      hidden: found.hidden,
      ...(marks ? { marks } : {}),
      ...(found.contentless && found.module === "fts4" && found.columns
        ? { refused: new Set(found.columns) }
        : {}),
    };
  };

  /** Resolves a view's body, and returns its columns. */
  const view = (statement: CreateView, schema: string, env: Environment): Columns => {
    if (env.views.has(statement)) {
      return undefined;
    }
    const columns = query(statement.query, undefined, {
      ctes: new Map(),
      home: schema === "temp" ? undefined : schema,
      verb: `${env.verb}: view ${written(statement.schema, statement.name)}`,
      views: new Set([...env.views, statement]),
    });
    return renamed(statement.columns?.map(foldIdentifier) ?? columns, columns);
  };

  /** Whether the columns of every source in scope are known. */
  const allKnown = (scope: Scope | undefined): boolean =>
    scope === undefined ||
    (scope.sources.every((source) => source.columns !== undefined) && allKnown(scope.parent));

  const unusable = (name: string, env: Environment) =>
    failRead({
      code: "IncompatibleChange",
      message: `${env.verb}: unable to use function ${name} in the requested context`,
    });

  /** `left MATCH …`, refused where `left` cannot be a column that full-text search reads. */
  const match = (left: Expression, scope: Scope | undefined, env: Environment) => {
    const outer = matching;
    matching = true;
    walk(left, scope, env);
    matching = outer;
    if (left._tag !== "ColumnReference") {
      if (allKnown(scope)) {
        unusable("MATCH", env);
      }
      return;
    }
    const mark = references.get(left)?.mark;
    if (mark === "unknown") {
      return;
    }
    if (mark === undefined) {
      unusable("MATCH", env);
    } else if (mark.role === "rowid") {
      failRead({ code: "IncompatibleChange", message: `${env.verb}: no query solution` });
    }
  };

  /** The first argument of an auxiliary function of a full-text module. */
  const auxiliary = (
    name: string,
    first: Expression,
    scope: Scope | undefined,
    env: Environment,
  ) => {
    walk(first, scope, env);
    if (first._tag !== "ColumnReference") {
      if (allKnown(scope)) {
        unusable(name, env);
      }
      return;
    }
    const { mark, source } = references.get(first) ?? { mark: "unknown" as const };
    if (mark === "unknown") {
      return;
    }
    if (mark === undefined || !auxiliaryFunctions[name]!.includes(mark.module)) {
      unusable(name, env);
    } else if (mark.role === "column") {
      failRead({
        code: "IncompatibleChange",
        message: `${env.verb}: ${mark.module === "fts5" ? "no such cursor: 0" : `illegal first argument to ${name}`}`,
      });
    } else if (mark.role !== "table") {
      unusable(name, env);
    } else if (source?.refused && (name === "snippet" || name === "offsets")) {
      logicError(env);
    }
  };

  /** A contentless `fts4` table is only read through `MATCH`, even where no column is named. */
  const requireMatch = (
    sources: readonly Source[],
    conditions: readonly unknown[],
    env: Environment,
  ) => {
    for (const source of sources) {
      if (
        source.refused &&
        !conditions.flatMap(conjuncts).some((item) => {
          const found = item as Expression | undefined;
          return (
            found?._tag === "PatternExpression" &&
            found.operator === "MATCH" &&
            references.get(found.left)?.source === source
          );
        })
      ) {
        logicError(env);
      }
    }
  };

  /** Walks expressions, resolving their columns, subqueries and `IN table` targets. */
  const walk = (value: unknown, scope: Scope | undefined, env: Environment): void => {
    if (value !== undefined && tracked.has(value) && !trackedReads.has(value)) {
      const reads: typeof readColumns = new Map();
      trackedReads.set(value, reads);
      collecting.push(reads);
      walk(value, scope, env);
      collecting.pop();
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item, scope, env);
      }
      return;
    }
    if (!isRecord(value)) {
      return;
    }
    switch (value["_tag"]) {
      case "ColumnReference": {
        references.set(value, column(value["parts"] as readonly string[], scope, env, value));
        return;
      }
      case "PatternExpression": {
        const { escape, left, operator, right } = value as unknown as PatternExpression;
        if (operator === "MATCH") {
          match(left, scope, env);
        } else {
          walk(left, scope, env);
        }
        walk([right, escape], scope, env);
        return;
      }
      case "FunctionCall": {
        const call = value as unknown as FunctionCall;
        const name = foldIdentifier(call.name);
        const [first, ...rest] = call.arguments;
        if (first === undefined || !Object.hasOwn(auxiliaryFunctions, name)) {
          for (const item of Object.values(value)) {
            walk(item, scope, env);
          }
          return;
        }
        auxiliary(name, first, scope, env);
        walk([rest, call.filter, call.orderBy, call.over], scope, env);
        return;
      }
      case "CompoundQuery":
      case "SelectQuery":
      case "ValuesQuery": {
        query(value as unknown as Query, scope, env);
        return;
      }
      case "InTableExpression": {
        walk(value["operand"], scope, env);
        const target = value["target"] as {
          readonly arguments?: readonly unknown[];
          readonly table: { readonly name: string; readonly schema?: string };
        };
        if (target.arguments !== undefined) {
          walk(target.arguments, scope, env);
        } else if (
          target.table.schema !== undefined ||
          !env.ctes.has(foldIdentifier(target.table.name))
        ) {
          // It scans the table, without MATCH.
          if (named(target.table.name, target.table.schema, env)?.source.refused) {
            logicError(env);
          }
        }
        return;
      }
      default: {
        for (const item of Object.values(value)) {
          walk(item, scope, env);
        }
      }
    }
  };

  /** The sources of a FROM clause. Expressions that may read them are added to `deferred`. */
  const from = (
    clause: FromClause,
    outer: Scope | undefined,
    env: Environment,
    deferred: unknown[],
  ): readonly Source[] => {
    if (!("_tag" in clause)) {
      return clause.flatMap((item) => tableSource(item, outer, env, deferred));
    }
    const sources = [...tableSource(clause.head, outer, env, deferred)];
    for (const { constraint, operator, right } of clause.joins) {
      let joined = tableSource(right, outer, env, deferred);
      if (constraint?._tag === "On") {
        deferred.push(constraint.expression);
      } else if (constraint?._tag === "Using") {
        for (const name of constraint.columns) {
          const folded = foldIdentifier(name);
          if (![sources, joined].every((side) => side.some((source) => has(source, folded)))) {
            noColumn(env, [name]);
          }
          for (const source of [...sources, ...joined]) {
            if (has(source, folded)) {
              readColumn(source, folded, env);
            }
          }
        }
      }
      const merged = new Set(
        constraint?._tag === "Using"
          ? constraint.columns.map(foldIdentifier)
          : "modifiers" in operator && operator.modifiers.includes("NATURAL")
            ? joined
                .flatMap((source) => source.columns ?? [])
                .filter((name) => sources.some((source) => source.columns?.includes(name)))
            : [],
      );
      if (merged.size) {
        joined = joined.map((source) => ({ ...source, merged }));
      }
      sources.push(...joined);
    }
    return sources;
  };

  /**
   * Reports the index of `INDEXED BY` that the schema of its table does not have. An index that an
   * attached file may have is accepted only on a table whose columns are not known.
   */
  const hinted = (
    hint: IndexHint | undefined,
    relation: { readonly opaque: boolean; readonly schema?: string } | undefined,
    env: Environment,
  ) => {
    const schema = relation?.schema;
    if (hint?._tag !== "IndexedBy" || relation === undefined || schema === undefined) {
      return;
    }
    const index = foldIdentifier(hint.name);
    const has = catalog.hasIndex(index, schema);
    if (has === true || (has === undefined && relation.opaque)) {
      return;
    }
    fail({
      code: "UndeclaredIndex",
      message: `${env.verb}: index ${hint.name} is not declared`,
      relation: { name: index, schema },
    });
  };

  const tableSource = (
    item: TableSource,
    outer: Scope | undefined,
    env: Environment,
    deferred: unknown[],
  ): readonly Source[] => {
    const alias = item.alias === undefined ? undefined : foldIdentifier(item.alias);
    const own = alias === undefined ? {} : { name: alias };
    if ("_tag" in item) {
      if (item._tag === "SubquerySource") {
        return [{ ...sourceColumns(query(item.query, outer, env)), rowid: false, ...own }];
      }
      const inner = from(item.from, outer, env, deferred);
      if (alias === undefined) {
        return inner;
      }
      const columns = concat(inner.map((source) => source.columns));
      if (columns !== undefined) {
        provenance.set(
          columns,
          inner.flatMap((source) => source.columns!.map((column) => markOf(source, column))),
        );
      }
      return [{ ...sourceColumns(columns), rowid: false, ...own }];
    }
    const { name, schema } = item.table;
    const folded = foldIdentifier(name);
    const cte = schema === undefined ? env.ctes.get(folded) : undefined;
    // `t(…)` over a virtual table reads it, its arguments equal to its hidden columns.
    const relation =
      item.arguments === undefined || cte !== undefined
        ? undefined
        : catalog.relation(folded, schema === undefined ? env.home : foldIdentifier(schema));
    const called = relation?.kind === "virtual" && relation.columns !== undefined;
    if (called) {
      deferred.push(item.arguments);
      if (item.arguments!.length > relation.hidden.length) {
        failRead({
          code: "IncompatibleChange",
          message: `${env.verb}: too many arguments on ${name}() - max ${relation.hidden.length}`,
        });
      }
    } else if (item.arguments !== undefined) {
      deferred.push(item.arguments);
      // Its rows are not those of a declared relation: it may read any table.
      opaque = true;
      // Other table-valued functions are not relations of the structure: their columns are
      // not known.
      const columns =
        folded === "pragma_foreign_key_check" ? catalog.relation(folded, undefined) : undefined;
      return [
        {
          columns: columns?.kind === "table" ? columns.columns : undefined,
          name: alias ?? folded,
          rowid: false,
        },
      ];
    }
    if (cte !== undefined) {
      return [{ ...sourceColumns(cte()), name: alias ?? folded, rowid: false }];
    }
    const found = named(name, schema, env);
    hinted(item.indexHint, found, env);
    // A missing relation stays a source, so that its columns are not reported too.
    const source: Source = found?.source ?? { columns: undefined, name: folded, rowid: false };
    if (alias === undefined) {
      return [source];
    }
    const { schema: _, ...unqualified } = source;
    return [{ ...unqualified, name: alias }];
  };

  const core = (
    value: QueryCore,
    outer: Scope | undefined,
    env: Environment,
  ): { readonly columns: Columns; readonly scope: Scope } => {
    if (value._tag === "ValuesQuery") {
      walk(value.rows, outer, env);
      return {
        columns: value.rows[0]!.map((_item, index) => `column${index + 1}`),
        scope: { aliases: new Set(), parent: outer, sources: [] },
      };
    }
    const deferred: unknown[] = [];
    const sources = value.from === undefined ? [] : from(value.from, outer, env, deferred);
    const aliases = new Set(
      value.columns.flatMap((item) =>
        item._tag === "ExpressionColumn" && item.alias !== undefined
          ? [foldIdentifier(item.alias)]
          : [],
      ),
    );
    const scope: Scope = { aliases, parent: outer, sources };
    const columns = resultColumns(
      value.columns,
      { aliases: new Set(), parent: outer, sources },
      env,
    );
    walk([deferred, value.where, value.groupBy, value.having, value.windows], scope, env);
    requireMatch(sources, [value.where, ...deferred], env);
    return { columns, scope };
  };

  /** Resolves the result columns of a SELECT core or RETURNING, and returns their names. */
  const resultColumns = (
    items: readonly ResultColumn[],
    scope: Scope,
    env: Environment,
  ): Columns => {
    const { sources } = scope;
    const marks: Mark[] = [];
    const listed = (source: Source, names: Columns): Columns => {
      marks.push(...(names ?? []).map((name) => markOf(source, name)));
      return names;
    };
    const columns = items.map((item): Columns => {
      if (item._tag === "StarColumn") {
        for (const source of sources) {
          for (const name of source.columns ?? []) {
            readColumn(source, name, env);
          }
        }
        // `*` lists a column that NATURAL or USING merges once.
        return concat(
          sources.map((source) =>
            listed(
              source,
              source.columns?.filter((name) => !source.merged?.has(name)),
            ),
          ),
        );
      }
      if (item._tag === "TableStarColumn") {
        const table = foldIdentifier(item.table);
        const found = sources.filter((source) => source.name === table);
        if (!found.length) {
          fail({
            code: "UndeclaredTable",
            message: `${env.verb}: table ${item.table} is not named by the query`,
            relation: { name: table },
          });
          return undefined;
        }
        for (const source of found) {
          for (const name of source.columns ?? []) {
            readColumn(source, name, env);
          }
        }
        return concat(found.map((source) => listed(source, source.columns)));
      }
      walk(item.expression, scope, env);
      marks.push(references.get(item.expression)?.mark);
      return [columnName(item)];
    });
    const names = concat(columns);
    if (names !== undefined) {
      provenance.set(names, marks);
    }
    return names;
  };

  /** A column of a compound query is full-text where every query gives one. */
  const compoundColumns = (all: readonly Columns[]): Columns => {
    const [head] = all;
    if (head === undefined) {
      return head;
    }
    const names = [...head];
    provenance.set(
      names,
      head.map((_name, index) => {
        const marks = all.map((columns) =>
          columns === undefined ? "unknown" : provenance.get(columns)?.[index],
        );
        return marks.includes("unknown")
          ? "unknown"
          : marks.includes(undefined)
            ? undefined
            : marks[0];
      }),
    );
    return names;
  };

  /** The environment of what follows a WITH clause: its names are relations. */
  const withNames = (
    clause: WithClause,
    outer: Scope | undefined,
    env: Environment,
  ): Environment => {
    const ctes = new Map(env.ctes);
    const inner = { ...env, ctes };
    const resolved = clause.expressions.map((expression) => {
      let result: { readonly columns: Columns } | undefined;
      let running = false;
      const columns = (): Columns => {
        // A recursive reference reads the declared columns, if any.
        if (result === undefined && !running) {
          running = true;
          result = { columns: query(expression.query, outer, inner) };
        }
        return renamed(expression.columns?.map(foldIdentifier) ?? result?.columns, result?.columns);
      };
      ctes.set(foldIdentifier(expression.name), columns);
      return columns;
    });
    for (const columns of resolved) {
      columns();
    }
    return inner;
  };

  /** Resolves a query inside the scope `outer`, and returns its columns. */
  const query = (value: Query, outer: Scope | undefined, env: Environment): Columns => {
    const inner = value.with === undefined ? env : withNames(value.with, outer, env);
    const limit = "limit" in value ? value.limit : undefined;
    walk(limit, outer, inner);
    if (value._tag !== "CompoundQuery") {
      const result = core(value, outer, inner);
      const orderBy = "orderBy" in value ? value.orderBy : undefined;
      for (const term of orderBy ?? []) {
        const node = bareColumn(term);
        if (node && result.scope.aliases.has(foldIdentifier(node.parts[0]!))) {
          ordering.add(node);
        }
      }
      walk(orderBy, result.scope, inner);
      return result.columns;
    }
    const head = core(value.head, outer, inner);
    const rest = value.rest.map((item) => core(item.query, outer, inner));
    const all = [head, ...rest];
    // A dropped column may leave `*` with fewer columns than the other queries.
    if (
      watch !== undefined &&
      new Set(all.flatMap((item) => (item.columns ? [item.columns.length] : []))).size > 1
    ) {
      fail({
        code: "IncompatibleChange",
        message: `${env.verb}: the queries of a compound query differ in their number of columns`,
      });
    }
    compoundOrder(value.orderBy, [value.head, ...value.rest.map((item) => item.query)]);
    // ORDER BY of a compound query names a column of any of its queries.
    walk(
      value.orderBy,
      {
        aliases: new Set(all.flatMap((item) => item.columns ?? [])),
        parent: outer,
        sources: all.flatMap((item) => item.scope.sources),
      },
      inner,
    );
    return compoundColumns(all.map((item) => item.columns));
  };

  /**
   * Resolves the expressions of upsert clauses over the target `own`. `excluded`, the row proposed
   * for insertion, has the target's columns and only its name reaches it.
   */
  const upserts = (
    clauses: readonly Upsert[],
    own: Source,
    parent: Scope | undefined,
    env: Environment,
  ) => {
    const excluded: Source = { ...own, name: "excluded", proposed: true, qualifiedOnly: true };
    for (const { action, target } of clauses) {
      walk(target?.where, { aliases: new Set(), parent, sources: [own] }, env);
      if (action._tag === "DoUpdate") {
        walk(
          [action.assignments.map((item) => item.value), action.where],
          { aliases: new Set(), parent, sources: [own, excluded] },
          env,
        );
      }
    }
  };

  const statement = (value: DataStatement<Expression>) => {
    const verb =
      value._tag === "Select"
        ? "SELECT"
        : `${value._tag === "Insert" && value.replace ? "REPLACE INTO" : { Delete: "DELETE FROM", Insert: "INSERT INTO", Update: "UPDATE" }[value._tag]} ${written(value.schema, value.name)}`;
    let env: Environment = { ctes: new Map(), home: undefined, verb, views: new Set() };
    if (value._tag === "Select") {
      query(value.query, undefined, env);
      return;
    }
    // The target is never a WITH name; what follows reads them.
    const resolved = named(value.name, value.schema, env, false);
    if (value.with !== undefined) {
      env = withNames(value.with, undefined, env);
    }
    const target = resolved && writeTarget(resolved.source);
    const schemaName =
      resolved?.schema ?? (value.schema === undefined ? undefined : foldIdentifier(value.schema));
    const identity = identityOf({
      name: foldIdentifier(value.name),
      ...(schemaName === undefined ? {} : { schema: schemaName }),
    });
    const own = target ?? { columns: undefined, name: foldIdentifier(value.name), rowid: false };
    const scopeOf = (sources: readonly Source[]): Scope => ({
      aliases: new Set(),
      parent: undefined,
      sources,
    });
    /** Reports the columns that the target table does not have. */
    const check = (names: readonly string[]) => {
      for (const name of names) {
        if (target !== undefined && !has(target, foldIdentifier(name))) {
          noColumn(env, [name]);
        }
      }
    };
    const assigned = (columns: readonly string[]) => columns.map(foldIdentifier);
    const all = target?.columns ?? [];
    const setWrite = (
      columns: readonly string[],
      overwrites: "every column" | readonly string[],
    ) => {
      write = { columns, overwrites, target: identity, view: resolved?.view ?? false };
    };
    // The table without an alias or a schema, which is how RETURNING reaches it.
    const unqualified: Source = {
      columns: own.columns,
      ...("hidden" in own ? { hidden: own.hidden } : {}),
      ...("marks" in own ? { marks: own.marks } : {}),
      name: foldIdentifier(value.name),
      rowid: own.rowid,
      ...(target?.table === undefined ? {} : { table: target.table }),
    };
    // An alias hides the table's name and schema, except in RETURNING.
    const aliased =
      value.alias === undefined ? own : { ...unqualified, name: foldIdentifier(value.alias) };
    const returning = () => {
      if (value.returning !== undefined) {
        readTable(identity);
        resultColumns(value.returning, scopeOf([unqualified]), env);
      }
    };
    // DELETE and UPDATE read the rows of the table, through its module.
    opaque ||= value._tag !== "Insert" && resolved?.virtual === true;
    if (value._tag === "Delete") {
      readTable(identity);
      setWrite([], []);
      hinted(value.indexed, resolved, env);
      walk(value.where, scopeOf([aliased]), env);
      returning();
      return;
    }
    if (value._tag === "Update") {
      readTable(identity);
      const names = value.assignments.flatMap(assignedColumns);
      const columns = assigned(names);
      // OR REPLACE deletes the rows that conflict, whatever their columns hold.
      setWrite(columns, value.or === "REPLACE" ? "every column" : columns);
      check(names);
      hinted(value.indexed, resolved, env);
      const deferred: unknown[] = [];
      const joined = value.from === undefined ? [] : from(value.from, undefined, env, deferred);
      walk(
        [deferred, value.assignments.map((item) => item.value), value.where],
        scopeOf([aliased, ...joined]),
        env,
      );
      requireMatch(joined, [value.where, ...deferred], env);
      returning();
      return;
    }
    check(value.columns ?? []);
    const updated: string[] = [];
    const replacing = value.or === "REPLACE" || value.replace === true;
    if (value.query !== undefined) {
      query(value.query, undefined, env);
    }
    for (const { action, target: conflict } of value.upsert ?? []) {
      readTable(identity);
      if (conflict !== undefined) {
        check(conflict.columns.map((item) => item.column));
      }
      if (action._tag === "DoUpdate") {
        const columns = action.assignments.flatMap(assignedColumns);
        updated.push(...assigned(columns));
        check(columns);
      }
    }
    upserts(value.upsert ?? [], aliased, undefined, env);
    returning();
    const inserted = value.columns === undefined ? all : assigned(value.columns);
    setWrite(
      replacing ? all : [...new Set([...inserted, ...updated])],
      replacing ? "every column" : [...new Set(updated)],
    );
  };

  /** The columns of an index's terms and predicate, which only its table declares. */
  const index = (value: IndexExpressions, table: IndexedTable, verb: string) => {
    const env: Environment = { ctes: new Map(), home: undefined, verb, views: new Set() };
    const scopeOf = (rowid: boolean): Scope => ({
      aliases: new Set(),
      parent: undefined,
      sources: [{ columns: table.columns, name: table.name, rowid, schema: table.schema }],
    });
    // SQLite names the rowid in the predicate of an index, never in a term.
    walk(
      value.terms.map((term) => term.expression),
      scopeOf(false),
      env,
    );
    walk(value.where, scopeOf(table.rowid), env);
  };

  /** An expression that no relation is in scope of. */
  const expression = (value: Expression, verb: string) => {
    walk(
      value,
      { aliases: new Set(), parent: undefined, sources: [] },
      { ctes: new Map(), home: undefined, verb, views: new Set() },
    );
  };

  /**
   * The body of a view or trigger. SQLite does not resolve the columns that a trigger's INSERT
   * lists or its UPDATE assigns; it resolves those of a conflict target.
   */
  const body = (value: SchemaBody) => {
    inBody = true;
    const { schema } = value;
    if ("view" in value) {
      const { view: statement } = value;
      view(statement, schema, {
        ctes: new Map(),
        home: undefined,
        verb: `view ${written(statement.schema, statement.name)}`,
        views: new Set(),
      });
      return;
    }
    const { trigger } = value;
    const env: Environment = {
      ctes: new Map(),
      home: schema === "temp" ? undefined : schema,
      verb: `trigger ${written(trigger.schema, trigger.name)}`,
      views: new Set(),
    };
    const target = named(trigger.target.name, trigger.target.schema, env, false)?.source;
    const row = (name: string): Source => ({
      columns: target?.columns,
      name,
      qualifiedOnly: true,
      rowid: target?.rowid ?? false,
      ...(target?.table === undefined ? {} : { table: target.table }),
    });
    const rows: Scope = {
      aliases: new Set(),
      parent: undefined,
      sources: [row("new"), row("old")],
    };
    walk(trigger.when, rows, env);
    for (const action of trigger.actions) {
      if (action._tag === "TriggerSelect") {
        query(action.value, rows, env);
        continue;
      }
      const found = named(action.value.table, undefined, env, false);
      if (action._tag === "TriggerInsert") {
        query(action.value.source, rows, env);
        const own = found?.source ?? {
          columns: undefined,
          name: foldIdentifier(action.value.table),
          rowid: false,
        };
        for (const { target: conflict } of action.value.upsert ?? []) {
          for (const item of conflict?.columns ?? []) {
            if (!has(own, foldIdentifier(item.column))) {
              noColumn(env, [item.column], own);
            }
          }
        }
        upserts(action.value.upsert ?? [], own, rows, env);
        continue;
      }
      const scope: Scope = {
        aliases: new Set(),
        parent: rows,
        sources: found === undefined ? [] : [writeTarget(found.source)],
      };
      walk(
        action._tag === "TriggerUpdate"
          ? [action.value.assignments.map((item) => item.value), action.value.where]
          : action.value.where,
        scope,
        env,
      );
    }
  };

  const access = (): Access => ({
    opaque,
    readColumns: [...readColumns.values()],
    readTables: [...readTables.values()],
    ...(write === undefined ? {} : { write }),
  });

  const readsOf = (expression: unknown): Access["readColumns"] => [
    ...(trackedReads.get(expression)?.values() ?? []),
  ];

  const trace = (): ColumnTrace => ({
    bound,
    failures,
    // Only a body that names the watched table can read the column.
    problem: relations.some((item) => item.name === watch?.table.name) ? problem : undefined,
    relations,
  });

  return { access, body, expression, failures, index, readsOf, relations, statement, trace };
};

interface IndexExpressions {
  readonly terms: readonly { readonly expression: unknown }[];
  readonly where?: unknown;
}

/** The indexed table, with folded names. */
interface IndexedTable {
  readonly columns: readonly string[];
  readonly name: string;
  readonly rowid: boolean;
  readonly schema: string;
}

/**
 * The columns that an index names and its table does not have. Qualifiers that name another table
 * are not reported.
 */
export const unresolvedIndexColumns = (
  index: IndexExpressions,
  table: IndexedTable,
  verb: string,
): readonly ResolutionFailure[] => {
  const resolving = resolver({ hasIndex: () => false, relation: () => undefined });
  resolving.index(index, table, verb);
  return resolving.failures.filter((failure) => failure.code === "UndeclaredColumn");
};

/** Resolves a view or trigger as SQLite does around a column rename. */
export const traceColumn = (
  value: SchemaBody,
  catalog: Catalog,
  watch: WatchedColumn,
): ColumnTrace => {
  const resolving = resolver(catalog, new Set(), watch);
  resolving.body(value);
  return resolving.trace();
};

/** Resolves every name of a data statement. */
export const resolveDataStatement = (
  statement: DataStatement<Expression>,
  catalog: Catalog,
  tracked?: ReadonlySet<unknown>,
): Resolution => {
  const resolving = resolver(catalog, tracked);
  const { access, failures, readsOf, relations } = resolving;
  resolving.statement(statement);
  return { access: access(), failures, readsOf, relations };
};

/** Resolves every name of an expression that stands alone, as the file of VACUUM INTO does. */
export const resolveExpression = (
  value: Expression,
  catalog: Catalog,
  verb: string,
): Pick<Resolution, "failures" | "relations"> => {
  const { expression, failures, relations } = resolver(catalog);
  expression(value, verb);
  return { failures, relations };
};
