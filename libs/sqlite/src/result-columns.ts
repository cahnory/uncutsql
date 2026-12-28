// The columns that CREATE TABLE … AS gives its table (docs: libs/sqlite/DEVELOPMENT.md, "CREATE
// TABLE … AS"): each is named as SQLite names a result column and declared with the type that
// SQLite writes from the affinity of its expression. What cannot be derived without running the
// engine is a `Refusal`, never a guess.
import { isRecord } from "@uncutsql/core/utils";

import type { CreateTableAs } from "./codecs/create-table-as/create-table-as-rule.ts";
import type { CreateTable } from "./codecs/create-table-statement/create-table-statement-rule.ts";
import type { CreateView } from "./codecs/create-view/create-view-rule.ts";
import type { Expression } from "./codecs/expression/types.ts";
import type {
  FromClause,
  Query,
  QueryCore,
  ResultColumn,
  TableSource,
} from "./codecs/query/types.ts";
import type { Catalog } from "./data-resolution.ts";
import { foldIdentifier } from "./schema-identity.ts";
import { columnAffinity } from "./semantic-column-type.ts";

/** Why a column cannot be named or typed; a noun phrase that `… is not supported yet` follows. */
export interface Refusal {
  readonly refusal: string;
}

/** The structure that column references resolve in; names are folded. */
export interface TypingStructure {
  readonly catalog: Catalog;
  readonly table: (schema: string, name: string) => { readonly statement: CreateTable } | undefined;
  /** The columns of a virtual table with the types its module reports, when known. */
  readonly virtual: (
    schema: string,
    name: string,
  ) =>
    | readonly { readonly hidden: boolean; readonly name: string; readonly type: string }[]
    | undefined;
}

/** The affinity of an expression; `undefined` is none, and BLOB, which SQLite declares as none. */
type Typed = "integer" | "numeric" | "real" | "text" | undefined;

interface Column {
  readonly affinity: Typed;
  /** A hidden column of a virtual table, which only its name reaches. */
  readonly hidden?: true;
  readonly name: string;
}

type Columns = readonly Column[] | Refusal;

interface Source {
  readonly columns: () => Columns;
  /** The columns that NATURAL or USING merges into those of an earlier source. */
  readonly merged?: ReadonlySet<string>;
  /** The alias, otherwise the table's name, folded. */
  readonly name?: string;
  /** Absent for an aliased source. */
  readonly schema?: string;
}

interface Scope {
  readonly parent: Scope | undefined;
  readonly sources: readonly Source[];
}

interface Environment {
  readonly ctes: ReadonlyMap<string, () => Columns>;
  /** The schema that unqualified names resolve in: that of the enclosing non-temp view. */
  readonly home: string | undefined;
  readonly views: ReadonlySet<CreateView>;
}

const refuse = (refusal: string): Refusal => ({ refusal });
export const isRefusal = (value: unknown): value is Refusal =>
  isRecord(value) && typeof value["refusal"] === "string";

const declared = { integer: "INT", numeric: "NUM", real: "REAL", text: "TEXT" } as const;

/** The affinity of a declared type; BLOB and an absent type have none. */
const affinityOfType = (typeName: string | null | undefined, strict: boolean): Typed => {
  if (strict && /^any$/i.test(typeName ?? "")) {
    return undefined;
  }
  const affinity = columnAffinity(typeName ?? null);
  return affinity === "blob" ? undefined : affinity;
};

const columnsOf = (query: Query, structure: TypingStructure) => {
  /** `named`: false when only the types matter, as in a scalar subquery. */
  const typeQuery = (
    value: Query,
    outer: Scope | undefined,
    env: Environment,
    named = true,
  ): Columns => {
    const inner = value.with === undefined ? env : withNames(value, outer, env);
    if (value._tag !== "CompoundQuery") {
      return typeCore(value, outer, inner, named);
    }
    const arms: Column[][] = [];
    for (const core of [value.head, ...value.rest.map((item) => item.query)]) {
      const columns = typeCore(core, outer, inner, named);
      if (isRefusal(columns)) {
        return columns;
      }
      arms.push([...columns]);
    }
    const [head] = arms;
    for (const arm of arms) {
      if (arm.length !== head!.length) {
        return refuse("a compound query whose queries differ in their number of columns");
      }
    }
    // SQLite combines the affinities of a compound query in ways that depend on the operator and
    // their order; only equal ones are certain.
    for (const [index, column] of head!.entries()) {
      if (arms.some((arm) => arm[index]!.affinity !== column.affinity)) {
        return refuse(`the type of column ${column.name} of a compound query whose queries differ`);
      }
    }
    return head!;
  };

  const withNames = (value: Query, outer: Scope | undefined, env: Environment): Environment => {
    const ctes = new Map(env.ctes);
    const inner = { ...env, ctes };
    for (const expression of value.with!.expressions) {
      let cached: Columns | undefined;
      let running = false;
      ctes.set(foldIdentifier(expression.name), () => {
        if (cached !== undefined) {
          return cached;
        }
        if (running) {
          return refuse(`the columns of ${expression.name} as its own recursive query reads them`);
        }
        running = true;
        const columns = typeQuery(expression.query, outer, inner);
        running = false;
        cached =
          isRefusal(columns) || expression.columns === undefined
            ? columns
            : columns.map((column, index) => ({
                ...column,
                name: expression.columns![index] ?? column.name,
              }));
        return cached;
      });
    }
    return inner;
  };

  const typeCore = (
    core: QueryCore,
    outer: Scope | undefined,
    env: Environment,
    named: boolean,
  ): Columns => {
    if (core._tag === "ValuesQuery") {
      const scope: Scope = { parent: outer, sources: [] };
      const [first] = core.rows;
      const columns: Column[] = [];
      for (const [index] of first!.entries()) {
        let affinity: Typed;
        for (const [at, row] of core.rows.entries()) {
          const found = affinityOf(row[index]!, scope, env);
          if (isRefusal(found)) {
            return found;
          }
          if (at > 0 && found.affinity !== affinity) {
            return refuse(`the type of column column${index + 1} of VALUES rows that differ`);
          }
          affinity = found.affinity;
        }
        columns.push({ affinity, name: `column${index + 1}` });
      }
      return columns;
    }
    const sources = core.from === undefined ? [] : fromSources(core.from, outer, env);
    if (isRefusal(sources)) {
      return sources;
    }
    const scope: Scope = { parent: outer, sources };
    const listed: Column[] = [];
    for (const [position, item] of core.columns.entries()) {
      const found = resultColumn(item, position, scope, env, named);
      if (isRefusal(found)) {
        return found;
      }
      listed.push(...found);
    }
    return named ? uniqueNames(listed) : listed;
  };

  /** What `*` lists of the sources: their columns but those that NATURAL or USING merged. */
  const starColumns = (sources: readonly Source[]): Columns => {
    const lists: Column[] = [];
    for (const source of sources) {
      const columns = source.columns();
      if (isRefusal(columns)) {
        return columns;
      }
      lists.push(
        ...columns.filter(
          (column) => !column.hidden && !source.merged?.has(foldIdentifier(column.name)),
        ),
      );
    }
    return lists;
  };

  /** The columns of one item of a result list, named but not yet made unique. */
  const resultColumn = (
    item: ResultColumn,
    position: number,
    scope: Scope,
    env: Environment,
    named: boolean,
  ): Columns => {
    if (item._tag === "StarColumn") {
      return starColumns(scope.sources);
    }
    if (item._tag === "TableStarColumn") {
      const table = foldIdentifier(item.table);
      const found = scope.sources.filter((source) => source.name === table);
      if (!found.length) {
        return refuse(`the columns of ${item.table}.* (the query does not name it)`);
      }
      const lists: Column[] = [];
      for (const source of found) {
        const columns = source.columns();
        if (isRefusal(columns)) {
          return columns;
        }
        lists.push(...columns.filter((column) => !column.hidden));
      }
      return lists;
    }
    const typed = affinityOf(item.expression, scope, env);
    if (isRefusal(typed)) {
      return typed;
    }
    if (item.alias !== undefined) {
      return [{ affinity: typed.affinity, name: item.alias }];
    }
    // The parser keeps no alias for a column that SQLite names after the column it reads, looking
    // through COLLATE and the likelihood functions.
    const source = nameSource(item.expression);
    if (!named) {
      return [{ affinity: typed.affinity, name: "" }];
    }
    if (source === undefined || item.implicitBooleanSource !== undefined) {
      return refuse(
        `the name of column ${position + 1} (SQLite takes it from how a TRUE or FALSE resolves)`,
      );
    }
    const column = lookup(source.parts, scope);
    return isRefusal(column) ? column : [{ affinity: typed.affinity, name: column.found.name }];
  };

  /** SQLite's `ColumnsFromExprList`: a repeated name takes `:1` to `:4`, and later ones at random. */
  const uniqueNames = (columns: readonly Column[]): Columns => {
    const taken = new Set<string>();
    const result: Column[] = [];
    for (const column of columns) {
      let name = column.name;
      if (taken.has(foldIdentifier(name))) {
        const colon = name.search(/:\d*$/);
        const base = colon >= 0 ? name.slice(0, colon) : name;
        const free = [1, 2, 3, 4]
          .map((count) => `${base}:${count}`)
          .find((candidate) => !taken.has(foldIdentifier(candidate)));
        if (free === undefined) {
          return refuse(
            `the name of column ${column.name} (SQLite makes it unique with a random number)`,
          );
        }
        name = free;
      }
      taken.add(foldIdentifier(name));
      result.push({ affinity: column.affinity, name });
    }
    return result;
  };

  /** The column reference that names a result column without an alias. */
  const nameSource = (value: unknown): { readonly parts: readonly string[] } | undefined => {
    let expression = value;
    while (isRecord(expression)) {
      if (expression["_tag"] === "ColumnReference") {
        return expression as unknown as { readonly parts: readonly string[] };
      }
      if (expression["_tag"] === "CollateExpression") {
        expression = expression["operand"];
      } else if (
        expression["_tag"] === "FunctionCall" &&
        typeof expression["name"] === "string" &&
        /^(?:likely|unlikely|likelihood)$/i.test(expression["name"])
      ) {
        expression = (expression["arguments"] as readonly unknown[] | undefined)?.[0];
      } else {
        return undefined;
      }
    }
    return undefined;
  };

  const lookup = (
    parts: readonly string[],
    scope: Scope | undefined,
  ): { readonly found: Column } | Refusal => {
    const folded = parts.map(foldIdentifier);
    const name = folded.at(-1)!;
    const table = folded.at(-2);
    const schema = folded.length === 3 ? folded[0] : undefined;
    for (let current = scope; current !== undefined; current = current.parent) {
      const found: Column[] = [];
      for (const source of current.sources) {
        if (
          table !== undefined &&
          (source.name !== table || (schema !== undefined && source.schema !== schema))
        ) {
          continue;
        }
        const columns = source.columns();
        if (isRefusal(columns)) {
          return columns;
        }
        found.push(
          ...columns.filter(
            (column) =>
              foldIdentifier(column.name) === name &&
              (table !== undefined || !source.merged?.has(name)),
          ),
        );
      }
      if (found.length === 1) {
        return { found: found[0]! };
      }
      if (found.length > 1) {
        return refuse(`the column reference ${parts.join(".")} (it names several columns)`);
      }
    }
    return refuse(`the column reference ${parts.join(".")} (not a declared column of its sources)`);
  };

  /** The affinity of an expression, as `sqlite3ExprAffinity` has it. */
  const affinityOf = (
    value: Expression,
    scope: Scope | undefined,
    env: Environment,
  ): { readonly affinity: Typed } | Refusal => {
    switch (value._tag) {
      case "ColumnReference": {
        const column = lookup(value.parts, scope);
        return isRefusal(column) ? column : { affinity: column.found.affinity };
      }
      case "CollateExpression": {
        return affinityOf(value.operand, scope, env);
      }
      case "CastExpression": {
        return { affinity: affinityOfType(value.typeName, false) };
      }
      case "SubqueryExpression": {
        const columns = typeQuery(value.query, scope, env, false);
        return isRefusal(columns) ? columns : { affinity: columns[0]?.affinity };
      }
      default: {
        return { affinity: undefined };
      }
    }
  };

  const fromSources = (
    clause: FromClause,
    outer: Scope | undefined,
    env: Environment,
  ): readonly Source[] | Refusal => {
    const sources: Source[] = [];
    if (!("_tag" in clause)) {
      for (const item of clause) {
        const found = tableSource(item, outer, env);
        if (isRefusal(found)) {
          return found;
        }
        sources.push(...found);
      }
      return sources;
    }
    const head = tableSource(clause.head, outer, env);
    if (isRefusal(head)) {
      return head;
    }
    sources.push(...head);
    for (const { constraint, operator, right } of clause.joins) {
      const joined = tableSource(right, outer, env);
      if (isRefusal(joined)) {
        return joined;
      }
      const natural = "modifiers" in operator && operator.modifiers.includes("NATURAL");
      if (
        (constraint?._tag === "Using" || natural) &&
        "modifiers" in operator &&
        (operator.modifiers.includes("RIGHT") || operator.modifiers.includes("FULL"))
      ) {
        return refuse("the columns of a RIGHT or FULL JOIN with USING or NATURAL");
      }
      let merged: ReadonlySet<string> = new Set();
      if (constraint?._tag === "Using") {
        merged = new Set(constraint.columns.map(foldIdentifier));
      } else if (natural) {
        const names = new Set<string>();
        for (const source of sources) {
          const columns = source.columns();
          if (isRefusal(columns)) {
            return columns;
          }
          for (const column of columns) {
            names.add(foldIdentifier(column.name));
          }
        }
        merged = new Set<string>();
        for (const source of joined) {
          const columns = source.columns();
          if (isRefusal(columns)) {
            return columns;
          }
          for (const column of columns) {
            if (names.has(foldIdentifier(column.name))) {
              (merged as Set<string>).add(foldIdentifier(column.name));
            }
          }
        }
      }
      sources.push(...(merged.size ? joined.map((source) => ({ ...source, merged })) : joined));
    }
    return sources;
  };

  const tableSource = (
    item: TableSource,
    outer: Scope | undefined,
    env: Environment,
  ): readonly Source[] | Refusal => {
    const alias = item.alias === undefined ? undefined : foldIdentifier(item.alias);
    const own = alias === undefined ? {} : { name: alias };
    if ("_tag" in item) {
      if (item._tag === "SubquerySource") {
        let cached: Columns | undefined;
        return [{ columns: () => (cached ??= typeQuery(item.query, outer, env)), ...own }];
      }
      const inner = fromSources(item.from, outer, env);
      if (isRefusal(inner) || alias === undefined) {
        return inner;
      }
      return [
        {
          columns: () => starColumns(inner),
          ...own,
        },
      ];
    }
    const { name, schema } = item.table;
    const folded = foldIdentifier(name);
    const cte = schema === undefined ? env.ctes.get(folded) : undefined;
    if (cte !== undefined) {
      return [{ columns: cte, name: alias ?? folded }];
    }
    const found =
      cte === undefined
        ? structure.catalog.relation(
            folded,
            schema === undefined ? env.home : foldIdentifier(schema),
          )
        : undefined;
    // `t(…)` over a virtual table reads it; over anything else it is a table-valued function.
    if (item.arguments !== undefined && found?.kind !== "virtual") {
      return refuse(`the columns of the table-valued function ${name}`);
    }
    if (found === undefined) {
      return refuse(`the columns of ${name} (not declared)`);
    }
    const base = {
      name: alias ?? folded,
      ...(alias === undefined ? { schema: found.schema } : {}),
    };
    const virtual = found.kind === "virtual" ? structure.virtual(found.schema, folded) : undefined;
    if (virtual) {
      const columns = virtual.map(({ hidden, name: column, type }) => ({
        // SQLite gives a hidden column without a type a numeric affinity.
        affinity: affinityOfType(type || (hidden ? "NUMERIC" : ""), false),
        name: column,
        ...(hidden ? { hidden } : {}),
      }));
      return [{ ...base, columns: () => columns }];
    }
    if (found.kind === "opaque" || found.kind === "virtual" || found.kind === "shadow") {
      // Refused only when a column name or type is needed.
      return [{ ...base, columns: () => refuse(`the columns of ${name} (not known)`) }];
    }
    if (found.kind === "view") {
      const { view } = found;
      return [
        {
          ...base,
          columns: () => {
            if (env.views.has(view)) {
              return refuse(`the columns of the view ${name} (it reads itself)`);
            }
            const columns = typeQuery(view.query, undefined, {
              ctes: new Map(),
              home: found.schema === "temp" ? undefined : found.schema,
              views: new Set([...env.views, view]),
            });
            return isRefusal(columns) || view.columns === undefined
              ? columns
              : columns.map((column, index) => ({
                  ...column,
                  name: view.columns![index] ?? column.name,
                }));
          },
        },
      ];
    }
    const table = found.schema === undefined ? undefined : structure.table(found.schema, folded);
    if (table === undefined) {
      return refuse(`the columns of ${name} (a table of SQLite's own)`);
    }
    const strict = (table.statement.options as readonly string[] | undefined)?.includes("STRICT");
    return [
      {
        ...base,
        columns: () =>
          table.statement.columns.map((column) => ({
            affinity: affinityOfType(column.typeName, strict === true),
            name: column.name,
          })),
      },
    ];
  };

  return typeQuery(query, undefined, { ctes: new Map(), home: undefined, views: new Set() });
};

/**
 * The table that `CREATE TABLE … AS` creates: the columns of its query, with the declared types
 * SQLite writes, and no constraint, default or option.
 */
export const createdTable = (
  statement: CreateTableAs,
  structure: TypingStructure,
): CreateTable | Refusal => {
  const columns = columnsOf(statement.query, structure);
  if (isRefusal(columns)) {
    return columns;
  }
  const { ifNotExists, name, schema, temporary } = statement;
  return {
    _tag: "CreateTable",
    columns: columns.map((column) => ({
      constraints: [],
      name: column.name,
      typeName: column.affinity === undefined ? undefined : declared[column.affinity],
    })),
    ifNotExists,
    name,
    ...(schema === undefined ? {} : { schema }),
    tableConstraints: [],
    temporary,
  };
};
