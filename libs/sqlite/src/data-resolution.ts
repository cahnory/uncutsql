import type { TableIdentity } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { CreateView } from "./codecs/create-view.ts";
// Name resolution of data statements (ADR 0036 Decision 3): every relation and column they name
// must resolve in the structure at the statement. Rows, values and types are not checked. The
// walks read shapes, so the expression forms of a derived grammar are covered.
import type { DataStatement } from "./codecs/data-statements.ts";
import type { Expression } from "./codecs/expression/types.ts";
import type {
  FromClause,
  Query,
  QueryCore,
  ResultColumn,
  TableSource,
} from "./codecs/query/types.ts";
import { foldIdentifier } from "./schema-identity.ts";

/** A table, view or system relation, as a statement reads it. Names are folded. */
export type Relation =
  | {
      readonly columns: readonly string[];
      readonly kind: "table";
      readonly rowid: boolean;
      readonly schema?: string;
    }
  | { readonly kind: "view"; readonly schema: string; readonly view: CreateView };

/** The structure at the statement. Names are folded. */
export interface Catalog {
  readonly hasIndex: (name: string, schema: string) => boolean;
  /** The table, view or system relation that `name` denotes; unqualified, as SQLite searches. */
  readonly relation: (name: string, schema: string | undefined) => Relation | undefined;
}

/** A name that did not resolve. */
interface ResolutionFailure {
  readonly code: "UndeclaredColumn" | "UndeclaredIndex" | "UndeclaredTable";
  readonly column?: string;
  readonly message: string;
  /** The relation that misses the column, when the reference tells which one it is. */
  readonly owner?: { readonly name: string; readonly schema?: string };
  /** Absent for a column. */
  readonly relation?: { readonly name: string; readonly schema?: string };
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

/** The folded names of a relation's columns in order; `undefined` when they are not known. */
type Columns = readonly string[] | undefined;

interface Source {
  readonly columns: Columns;
  /** The name that qualifies its columns: the alias, otherwise the table's. */
  readonly name?: string;
  /** `excluded`, the row proposed for insertion: not a read of the table. */
  readonly proposed?: true;
  readonly rowid: boolean;
  /** Absent for an aliased source, which only its alias qualifies. */
  readonly schema?: string;
  /** The relation read; absent for a query or a missing one. */
  readonly table?: { readonly name: string; readonly schema?: string };
}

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

const rowidNames: ReadonlySet<string> = new Set(["rowid", "_rowid_", "oid"]);

const written = (schema: string | undefined, name: string) =>
  schema === undefined ? name : `${schema}.${name}`;

const has = (source: Source, column: string) =>
  source.columns === undefined ||
  source.columns.includes(column) ||
  (source.rowid && rowidNames.has(column));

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

const resolver = (catalog: Catalog, tracked: ReadonlySet<unknown> = new Set()) => {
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
  const readColumn = (source: Source, column: string) => {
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

  const column = (parts: readonly string[], scope: Scope | undefined, env: Environment) => {
    const folded = parts.map(foldIdentifier);
    const name = folded.at(-1)!;
    const table = folded.at(-2);
    const schema = folded.length === 3 ? folded[0] : undefined;
    let nearest: readonly Source[] = [];
    for (let current = scope; current !== undefined; current = current.parent) {
      if (table === undefined) {
        nearest = nearest.length ? nearest : current.sources;
        const hit = current.sources.filter((source) => has(source, name));
        if (hit.length || current.aliases.has(name)) {
          for (const source of hit) {
            readColumn(source, name);
          }
          return;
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
        for (const source of named.filter((item) => has(item, name))) {
          readColumn(source, name);
        }
        return;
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
  };

  /** The relation that a statement names, or `undefined` after reporting that none exists. */
  const named = (
    name: string,
    schema: string | undefined,
    env: Environment,
    reads = true,
  ): { readonly schema?: string; readonly source: Source; readonly view: boolean } | undefined => {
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
      });
      return undefined;
    }
    const own = found.schema === undefined ? {} : { schema: found.schema };
    if (reads) {
      readTable({ name: folded, ...own });
    }
    return {
      ...own,
      source:
        found.kind === "table"
          ? {
              columns: found.columns,
              name: folded,
              rowid: found.rowid,
              table: { name: folded, ...own },
              ...own,
            }
          : {
              columns: view(found.view, found.schema, env),
              name: folded,
              rowid: false,
              table: { name: folded, ...own },
              ...own,
            },
      view: found.kind === "view",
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
    return statement.columns?.map(foldIdentifier) ?? columns;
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
        column(value["parts"] as readonly string[], scope, env);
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
          named(target.table.name, target.table.schema, env);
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
    for (const { constraint, right } of clause.joins) {
      const joined = tableSource(right, outer, env, deferred);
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
              readColumn(source, folded);
            }
          }
        }
      }
      sources.push(...joined);
    }
    return sources;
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
        return [{ columns: query(item.query, outer, env), rowid: false, ...own }];
      }
      const inner = from(item.from, outer, env, deferred);
      return alias === undefined
        ? inner
        : [{ columns: concat(inner.map((source) => source.columns)), rowid: false, ...own }];
    }
    const { name, schema } = item.table;
    const folded = foldIdentifier(name);
    if (item.arguments !== undefined) {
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
    const cte = schema === undefined ? env.ctes.get(folded) : undefined;
    if (cte !== undefined) {
      return [{ columns: cte(), name: alias ?? folded, rowid: false }];
    }
    const found = named(name, schema, env);
    if (item.indexHint?._tag === "IndexedBy" && found?.schema !== undefined) {
      const index = foldIdentifier(item.indexHint.name);
      if (!catalog.hasIndex(index, found.schema)) {
        fail({
          code: "UndeclaredIndex",
          message: `${env.verb}: index ${item.indexHint.name} is not declared`,
          relation: { name: index, schema: found.schema },
        });
      }
    }
    // A missing relation stays a source, so that its columns are not reported too.
    const source = found?.source ?? { columns: undefined, name: folded, rowid: false };
    return [
      alias === undefined
        ? source
        : {
            columns: source.columns,
            name: alias,
            rowid: source.rowid,
            ...("table" in source ? { table: source.table } : {}),
          },
    ];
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
    const unaliased: Scope = { aliases: new Set(), parent: outer, sources };
    const columns = value.columns.map((item): Columns => {
      if (item._tag === "StarColumn") {
        for (const source of sources) {
          for (const name of source.columns ?? []) {
            readColumn(source, name);
          }
        }
        return concat(sources.map((source) => source.columns));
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
            readColumn(source, name);
          }
        }
        return concat(found.map((source) => source.columns));
      }
      walk(item.expression, unaliased, env);
      return [columnName(item)];
    });
    walk([deferred, value.where, value.groupBy, value.having, value.windows], scope, env);
    return { columns: concat(columns), scope };
  };

  /** Resolves a query inside the scope `outer`, and returns its columns. */
  const query = (value: Query, outer: Scope | undefined, env: Environment): Columns => {
    let inner = env;
    if (value.with !== undefined) {
      const ctes = new Map(env.ctes);
      inner = { ...env, ctes };
      const resolved = value.with.expressions.map((expression) => {
        let result: { readonly columns: Columns } | undefined;
        let running = false;
        const columns = (): Columns => {
          // A recursive reference reads the declared columns, if any.
          if (result === undefined && !running) {
            running = true;
            result = { columns: query(expression.query, outer, inner) };
          }
          return expression.columns?.map(foldIdentifier) ?? result?.columns;
        };
        ctes.set(foldIdentifier(expression.name), columns);
        return columns;
      });
      for (const columns of resolved) {
        columns();
      }
    }
    const limit = "limit" in value ? value.limit : undefined;
    walk(limit, outer, inner);
    if (value._tag !== "CompoundQuery") {
      const result = core(value, outer, inner);
      walk("orderBy" in value ? value.orderBy : undefined, result.scope, inner);
      return result.columns;
    }
    const head = core(value.head, outer, inner);
    const rest = value.rest.map((item) => core(item.query, outer, inner));
    const all = [head, ...rest];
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
    return head.columns;
  };

  const statement = (value: DataStatement<Expression>) => {
    const verb =
      value._tag === "Select"
        ? "SELECT"
        : `${{ Delete: "DELETE FROM", Insert: "INSERT INTO", Update: "UPDATE" }[value._tag]} ${written(value.schema, value.name)}`;
    const env: Environment = { ctes: new Map(), home: undefined, verb, views: new Set() };
    if (value._tag === "Select") {
      query(value.query, undefined, env);
      return;
    }
    const resolved = named(value.name, value.schema, env, false);
    const target = resolved?.source;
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
    if (value._tag === "Delete") {
      readTable(identity);
      setWrite([], []);
      walk(value.where, scopeOf([own]), env);
      return;
    }
    if (value._tag === "Update") {
      readTable(identity);
      const columns = assigned(value.assignments.map((item) => item.column));
      setWrite(columns, columns);
      check(value.assignments.map((item) => item.column));
      const deferred: unknown[] = [];
      const joined = value.from === undefined ? [] : from(value.from, undefined, env, deferred);
      walk(
        [deferred, value.assignments.map((item) => item.value), value.where],
        scopeOf([own, ...joined]),
        env,
      );
      return;
    }
    check(value.columns ?? []);
    const updated: string[] = [];
    const replacing = value.or === "REPLACE";
    if (value.query !== undefined) {
      query(value.query, undefined, env);
    }
    for (const { action, target: conflict } of value.upsert ?? []) {
      readTable(identity);
      if (action._tag === "DoUpdate") {
        updated.push(...assigned(action.assignments.map((item) => item.column)));
      }
      if (conflict !== undefined) {
        check(conflict.columns.map((item) => item.column));
        walk(conflict.where, scopeOf([own]), env);
      }
      if (action._tag === "DoUpdate") {
        check(action.assignments.map((item) => item.column));
        // `excluded` is the row proposed for insertion, with the target's columns.
        const excluded: Source = { ...own, name: "excluded", proposed: true };
        walk(
          [action.assignments.map((item) => item.value), action.where],
          scopeOf([own, excluded]),
          env,
        );
      }
    }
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

  const access = (): Access => ({
    opaque,
    readColumns: [...readColumns.values()],
    readTables: [...readTables.values()],
    ...(write === undefined ? {} : { write }),
  });

  const readsOf = (expression: unknown): Access["readColumns"] => [
    ...(trackedReads.get(expression)?.values() ?? []),
  ];

  return { access, failures, index, readsOf, relations, statement };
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
