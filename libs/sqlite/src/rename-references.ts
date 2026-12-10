import { isRecord } from "@uncutsql/core/utils";

// The references that SQLite's table and column renames rewrite (ADR 0036, H4; ADR 0047). Like `references.ts`, the
// walk reads shapes more than tags, so the expression forms of a derived grammar are covered.
import type { CreateIndex } from "./codecs/create-index/create-index-rule.ts";
import type { CreateTable } from "./codecs/create-table-statement/create-table-statement-rule.ts";
import type { CreateTrigger } from "./codecs/create-trigger/create-trigger-rule.ts";
import type { CreateView } from "./codecs/create-view/create-view-rule.ts";
import { renameAssigned } from "./codecs/data-statements.ts";
import type { Upsert } from "./codecs/data-statements.ts";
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
  if (!isRecord(from)) {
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
  } else if (isRecord(table) && typeof table["name"] === "string") {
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
  if (!isRecord(value)) {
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
  if (isRecord(table) && value["arguments"] === undefined && isTable(rename, table, scope.ctes)) {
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

/**
 * Renaming the target of a trigger's upsert, SQLite (3.54) also rewrites `excluded.column` to the
 * table's new name: it is written as the target, for the walk to rename.
 */
const excludedAs = (table: string, value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => excludedAs(table, item));
  }
  if (!isRecord(value)) {
    return value;
  }
  const parts = value["_tag"] === "ColumnReference" ? (value["parts"] as readonly string[]) : [];
  if (parts.length === 2 && foldIdentifier(parts[0]!) === "excluded") {
    return { ...value, parts: [table, parts[1]] };
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, excludedAs(table, item)]),
  );
};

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
    const targeted = {
      ...rows,
      bindings: new Map([...rows.bindings, [foldIdentifier(table), renamed]]),
    };
    const { upsert, ...value } = action.value as { readonly upsert?: unknown };
    return {
      ...action,
      value: {
        ...(walk(rename, value, action._tag === "TriggerInsert" ? rows : targeted) as object),
        ...(upsert === undefined
          ? {}
          : { upsert: walk(rename, renamed ? excludedAs(table, upsert) : upsert, targeted) }),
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

export interface ColumnRename {
  /** The folded name of the column. */
  readonly from: string;
  /** The folded name of its table, which is in the schema of the declarations rewritten. */
  readonly table: string;
  /** As the statement writes it. */
  readonly to: string;
}

const renamedColumn = (rename: ColumnRename, name: string): string =>
  foldIdentifier(name) === rename.from ? rename.to : name;

const columnReference = (rename: ColumnRename, value: Node): Node => {
  const parts = value["parts"] as readonly string[];
  return { ...value, parts: parts.with(-1, renamedColumn(rename, parts.at(-1)!)) };
};

/** Rewrites the column references that `reads` says read the column. */
const mapColumns = (
  rename: ColumnRename,
  value: unknown,
  reads: (node: Node) => boolean,
): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => mapColumns(rename, item, reads));
  }
  if (!isRecord(value)) {
    return value;
  }
  if (value["_tag"] === "ColumnReference") {
    return reads(value) ? columnReference(rename, value) : value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, mapColumns(rename, item, reads)]),
  );
};

/** The expressions of the table's own constraints and indexes name no other table's columns. */
const ownColumns = <A>(rename: ColumnRename, value: A): A =>
  mapColumns(rename, value, () => true) as A;

/**
 * A table of the renamed column's schema: its foreign keys to the table and, when it is that
 * table, its column, keys and expressions. SQLite leaves DEFAULT values alone.
 */
export const renameColumnInTable = (
  rename: ColumnRename,
  table: CreateTable,
  isRenamed: boolean,
): CreateTable => {
  const name = (column: string) => renamedColumn(rename, column);
  const constraint = <A extends { readonly _tag: string }>(item: A): A => {
    let result = (isRenamed && item._tag !== "Default" ? ownColumns(rename, item) : item) as A & {
      readonly columns?: readonly (string | { readonly column: string })[];
      readonly references?: { readonly columns?: readonly string[]; readonly table: string };
    };
    if (isRenamed && result.columns) {
      result = {
        ...result,
        columns: result.columns.map((column) =>
          typeof column === "string" ? name(column) : { ...column, column: name(column.column) },
        ),
      };
    }
    const references = result.references;
    return references?.columns && foldIdentifier(references.table) === rename.table
      ? { ...result, references: { ...references, columns: references.columns.map(name) } }
      : result;
  };
  return {
    ...table,
    columns: table.columns.map((column) => ({
      ...column,
      ...(isRenamed ? { name: name(column.name) } : {}),
      constraints: column.constraints.map(constraint),
    })),
    tableConstraints: table.tableConstraints.map(constraint),
  };
};

/** An index of the renamed column's table. SQLite reads a string term that names it as it. */
export const renameColumnInIndex = (rename: ColumnRename, index: CreateIndex): CreateIndex => {
  const term = (expression: unknown): unknown => {
    const node = expression as Node;
    if (node["_tag"] === "CollateExpression") {
      return { ...node, operand: term(node["operand"]) };
    }
    return node["_tag"] === "StringLiteral" &&
      foldIdentifier(node["value"] as string) === rename.from
      ? { _tag: "ColumnReference", parts: [rename.to] }
      : ownColumns(rename, node);
  };
  return {
    ...index,
    terms: index.terms.map((item) => ({
      ...item,
      expression: term(item.expression),
    })) as unknown as CreateIndex["terms"],
    ...(index.where === undefined ? {} : { where: ownColumns(rename, index.where) }),
  };
};

/** A view, with the references that resolved to the column. */
export const renameColumnInView = (
  rename: ColumnRename,
  view: CreateView,
  bound: ReadonlySet<unknown>,
): CreateView => ({
  ...view,
  query: mapColumns(rename, view.query, (node) => bound.has(node)) as CreateView["query"],
});

/** An upsert clause with the columns that its conflict target and SET name renamed. */
export const renameUpsertColumns = <A extends Upsert>(
  clause: A,
  name: (column: string) => string,
): A => ({
  ...clause,
  action:
    clause.action._tag === "DoUpdate"
      ? {
          ...clause.action,
          assignments: clause.action.assignments.map((item) => renameAssigned(item, name)),
        }
      : clause.action,
  ...(clause.target === undefined
    ? {}
    : {
        target: {
          ...clause.target,
          columns: clause.target.columns.map((item) => ({ ...item, column: name(item.column) })),
        },
      }),
});

/**
 * A trigger: the references that resolved to the column and the column lists that name it, those
 * of UPDATE OF when `onTable` and of the actions that `writes` the table.
 */
export const renameColumnInTrigger = (
  rename: ColumnRename,
  trigger: CreateTrigger,
  bound: ReadonlySet<unknown>,
  onTable: boolean,
  writes: (table: string) => boolean,
): CreateTrigger => {
  const name = (column: string) => renamedColumn(rename, column);
  const resolved = <A>(value: A): A => mapColumns(rename, value, (node) => bound.has(node)) as A;
  const { event } = trigger;
  return {
    ...trigger,
    actions: trigger.actions.map((action) => {
      const value = resolved(action.value);
      if (action._tag === "TriggerSelect" || !writes(action.value.table)) {
        return { ...action, value };
      }
      const written = value as {
        readonly assignments?: readonly { readonly column: string }[];
        readonly columns?: readonly string[];
        readonly upsert?: readonly Upsert[];
      };
      return {
        ...action,
        value: {
          ...written,
          ...(written.columns ? { columns: written.columns.map(name) } : {}),
          ...(written.upsert
            ? { upsert: written.upsert.map((clause) => renameUpsertColumns(clause, name)) }
            : {}),
          ...(written.assignments
            ? {
                assignments: written.assignments.map((item) => ({
                  ...item,
                  column: name(item.column),
                })),
              }
            : {}),
        },
      };
    }) as CreateTrigger["actions"],
    event:
      onTable && event._tag === "UPDATE" && event.columns
        ? { ...event, columns: event.columns.map(name) }
        : event,
    when: resolved(trigger.when),
  };
};

/**
 * Whether a result column that reads the column is named after the text of its expression, which
 * SQLite rewrites with a quoting that the statements do not keep.
 */
export const namesTextOfColumn = (
  rename: ColumnRename,
  value: unknown,
  bound: ReadonlySet<unknown>,
): boolean => {
  if (Array.isArray(value)) {
    return value.some((item) => namesTextOfColumn(rename, item, bound));
  }
  if (!isRecord(value)) {
    return false;
  }
  const alias = value["alias"];
  if (
    value["_tag"] === "ExpressionColumn" &&
    typeof alias === "string" &&
    !/^[\p{L}_][\p{L}\p{N}_$]*$/u.test(alias) &&
    foldIdentifier(alias).includes(rename.from) &&
    reads(value["expression"], bound)
  ) {
    return true;
  }
  return Object.values(value).some((item) => namesTextOfColumn(rename, item, bound));
};

const reads = (value: unknown, bound: ReadonlySet<unknown>): boolean =>
  bound.has(value) ||
  (typeof value === "object" &&
    value !== null &&
    Object.values(value).some((item) => reads(item, bound)));
