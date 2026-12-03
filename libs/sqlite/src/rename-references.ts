// The references that SQLite's table rename rewrites (ADR 0036, H4). Like `references.ts`, the
// walk reads shapes more than tags, so the expression forms of a derived grammar are covered.
import type { CreateIndex } from "./codecs/create-index.ts";
import type { CreateTrigger } from "./codecs/create-trigger.ts";
import type { CreateView } from "./codecs/create-view.ts";
import type { CreateTable } from "./create-table.ts";
import { foldIdentifier } from "./schema-identity.ts";

export interface TableRename {
  /** Folded. */
  readonly from: string;
  /** The folded schema of the table. */
  readonly schema: string;
  /** As the statement writes it. */
  readonly to: string;
  /** Whether an unqualified use of the old name, in the declaration at hand, is the table. */
  readonly unqualified: boolean;
}

type Node = Readonly<Record<string, unknown>>;
/** The names that qualify columns, folded: whether each one is the renamed table. */
type Bindings = ReadonlyMap<string, boolean>;

interface Scope {
  readonly bindings: Bindings;
  /** The names of the enclosing WITH clauses. */
  readonly ctes: ReadonlySet<string>;
}

const empty: Scope = { bindings: new Map(), ctes: new Set() };

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null;

const isName = (rename: TableRename, name: unknown): boolean =>
  typeof name === "string" && foldIdentifier(name) === rename.from;

/** A table source or reference that is the renamed table; a WITH name hides an unqualified one. */
const isTable = (rename: TableRename, table: Node, ctes: ReadonlySet<string>): boolean => {
  if (!isName(rename, table["name"])) {
    return false;
  }
  const schema = table["schema"];
  return typeof schema === "string"
    ? foldIdentifier(schema) === rename.schema
    : rename.unqualified && !ctes.has(rename.from);
};

/** Adds the names that a FROM clause binds. An alias hides the name of its source. */
const bind = (
  rename: TableRename,
  from: unknown,
  ctes: ReadonlySet<string>,
  bindings: Map<string, boolean>,
): void => {
  if (Array.isArray(from)) {
    for (const source of from) {
      bind(rename, source, ctes, bindings);
    }
    return;
  }
  if (!isNode(from)) {
    return;
  }
  const joins = from["joins"];
  if (Array.isArray(joins)) {
    bind(rename, from["head"], ctes, bindings);
    for (const join of joins as readonly Node[]) {
      bind(rename, join["right"], ctes, bindings);
    }
    return;
  }
  bind(rename, from["from"], ctes, bindings);
  const alias = from["alias"];
  const table = from["table"];
  if (typeof alias === "string") {
    bindings.set(foldIdentifier(alias), false);
  } else if (isNode(table) && typeof table["name"] === "string") {
    bindings.set(
      foldIdentifier(table["name"]),
      from["arguments"] === undefined && isTable(rename, table, ctes),
    );
  }
};

const withSources = (rename: TableRename, from: unknown, scope: Scope): Scope => {
  const bindings = new Map(scope.bindings);
  bind(rename, from, scope.ctes, bindings);
  return { ...scope, bindings };
};

const columnParts = (
  rename: TableRename,
  parts: readonly string[],
  { bindings }: Scope,
): readonly string[] => {
  const position = parts.length - 2;
  const qualifier = parts[position];
  return qualifier !== undefined &&
    isName(rename, qualifier) &&
    bindings.get(rename.from) === true &&
    (parts.length === 2 || foldIdentifier(parts[0]!) === rename.schema)
    ? parts.with(position, rename.to)
    : parts;
};

const walk = (rename: TableRename, value: unknown, outer: Scope): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => walk(rename, item, outer));
  }
  if (!isNode(value)) {
    return value;
  }
  let scope = outer;
  const clause = value["with"] as { readonly expressions: readonly { name: string }[] } | undefined;
  if (clause) {
    const names = clause.expressions.map((item) => foldIdentifier(item.name));
    scope = {
      bindings: new Map([...scope.bindings, ...names.map((name) => [name, false] as const)]),
      ctes: new Set([...scope.ctes, ...names]),
    };
  }
  if (value["_tag"] === "ColumnReference") {
    return { ...value, parts: columnParts(rename, value["parts"] as readonly string[], scope) };
  }
  if (value["_tag"] === "SelectQuery") {
    scope = withSources(rename, value["from"], scope);
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    // SQLite does not rewrite `x IN t`: the rename then fails on the old name.
    if (key === "target" && value["_tag"] === "InTableExpression") {
      result[key] = item;
      continue;
    }
    // The ORDER BY of a compound query may name the sources of any of its SELECTs.
    const inner =
      key === "orderBy" && value["_tag"] === "CompoundQuery"
        ? [
            value["head"],
            ...(value["rest"] as readonly Node[]).map((part) => part["query"]),
          ].reduce(
            (found: Scope, select) => withSources(rename, (select as Node)["from"], found),
            scope,
          )
        : scope;
    result[key] = walk(rename, item, inner);
  }
  const table = value["table"];
  if (isNode(table) && value["arguments"] === undefined && isTable(rename, table, scope.ctes)) {
    result["table"] = { ...table, name: rename.to };
  }
  if (value["_tag"] === "TableStarColumn" && isName(rename, table)) {
    if (scope.bindings.get(rename.from) === true) {
      result["table"] = rename.to;
    }
  }
  return result;
};

/** The expressions and queries of a data statement; `onTable` when it writes the renamed table. */
export const renameInExpression = (
  rename: TableRename,
  value: unknown,
  onTable: boolean,
): unknown => walk(rename, value, onTable ? own(rename) : empty);

export const renameInView = (rename: TableRename, view: CreateView): CreateView => ({
  ...view,
  query: walk(rename, view.query, empty) as CreateView["query"],
});

/** The WHEN clause and actions of a trigger, and its target when `onTable`. */
export const renameInTrigger = (
  rename: TableRename,
  trigger: CreateTrigger,
  onTable: boolean,
): CreateTrigger => {
  const rows: Scope = {
    ...empty,
    bindings: new Map([
      ["new", false],
      ["old", false],
    ]),
  };
  const actions = trigger.actions.map((action) => {
    if (action._tag === "TriggerSelect") {
      return { ...action, value: walk(rename, action.value, rows) };
    }
    const { table } = action.value;
    const renamed = isTable(rename, { name: table }, empty.ctes);
    // UPDATE and DELETE name the columns of their table; INSERT only its source's.
    const scope =
      action._tag === "TriggerInsert"
        ? rows
        : { ...rows, bindings: new Map([...rows.bindings, [foldIdentifier(table), renamed]]) };
    return {
      ...action,
      value: {
        ...(walk(rename, action.value, scope) as object),
        table: renamed ? rename.to : table,
      },
    };
  });
  return {
    ...trigger,
    actions: actions as CreateTrigger["actions"],
    target: onTable ? { ...trigger.target, name: rename.to } : trigger.target,
    when: walk(rename, trigger.when, rows) as CreateTrigger["when"],
  };
};

/** The scope of the expressions of the renamed table's own constraints and indexes. */
const own = (rename: TableRename): Scope => ({
  ...empty,
  bindings: new Map([[rename.from, true]]),
});

/**
 * A table of the renamed table's schema: its foreign-key parents and, when it is the table
 * itself, its name and the expressions that qualify columns with it.
 */
export const renameInTable = (
  rename: TableRename,
  table: CreateTable,
  isRenamed: boolean,
): CreateTable => {
  const constraint = <A extends object>(item: A): A => {
    const result = (isRenamed ? walk(rename, item, own(rename)) : item) as A & {
      readonly references?: Node;
    };
    const references = result.references;
    return references && isName(rename, references["table"])
      ? { ...result, references: { ...references, table: rename.to } }
      : result;
  };
  return {
    ...table,
    ...(isRenamed ? { name: rename.to } : {}),
    columns: table.columns.map((column) => ({
      ...column,
      constraints: column.constraints.map(constraint),
    })),
    tableConstraints: table.tableConstraints.map(constraint),
  };
};

/** An index of the renamed table. */
export const renameInIndex = (rename: TableRename, index: CreateIndex): CreateIndex => ({
  ...index,
  table: rename.to,
  terms: walk(rename, index.terms, own(rename)) as CreateIndex["terms"],
  ...(index.where === undefined
    ? {}
    : { where: walk(rename, index.where, own(rename)) as NonNullable<CreateIndex["where"]> }),
});
