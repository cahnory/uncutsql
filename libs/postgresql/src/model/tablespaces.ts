// Tablespace references (ADR 0074 Decision 8.3): the one resolver every tablespace a statement
// names goes through, the list of the tablespace references of each statement, and the places the
// model holds a tablespace, which a rename follows and a drop is refused for. `pg_default` stays
// absent from the model.
import type {
  Constraint,
  DatabaseIndex,
  DatabaseTable,
  DatabaseView,
  SchemaValue,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { AlterTableStatementAction } from "../codecs/alter-table.ts";
import type { ColumnConstraint, CreateTable, TableElement } from "../codecs/create-table/types.ts";
import type { Statement } from "../codecs/schema.ts";
import { schemaQualified } from "./roles.ts";
import { defaultTablespace, partitionByOption, tablespaceOption } from "./table-options.ts";
import { temporarySchema } from "./temporary-tables.ts";

/** The tablespace of the shared catalogs, which no relation of a database can be placed in. */
export const globalTablespace = "pg_global";

/** The current names of the two system tablespaces, which `ALTER TABLESPACE` can rename. */
export interface SystemTablespaces {
  readonly pg_default: string;
  readonly pg_global: string;
}

export const initialSystemTablespaces: SystemTablespaces = {
  pg_default: defaultTablespace,
  pg_global: globalTablespace,
};

/** One tablespace a statement names, with the statement as its message words it. */
export interface TablespaceReference {
  /** `ALL IN TABLESPACE` names two: a move into or out of `pg_global` is one refusal for both. */
  readonly move: boolean;
  /** The folded name. */
  readonly name: string;
  /** The statement up to the tablespace, as `UndeclaredServer` messages write it. */
  readonly verb: string;
}

/** The tablespaces that exist where a statement runs. */
export interface TablespaceScope {
  /** The tablespaces of `environment.tablespaces` at the statement. */
  readonly environment: readonly { readonly name: string }[];
  /** The external tablespaces that still resolve: declared, and those the environment seeds. */
  readonly externals: readonly { readonly name: string }[];
  readonly system: SystemTablespaces;
}

/** What `name` denotes where a statement runs; `undefined` when nothing does. */
export const tablespaceKind = (
  name: string,
  { environment, externals, system }: TablespaceScope,
): "environment" | "external" | "system" | undefined => {
  if (name === system.pg_default || name === system.pg_global) {
    return "system";
  }
  if (externals.some((item) => item.name === name)) {
    return "external";
  }
  return environment.some((item) => item.name === name) ? "environment" : undefined;
};

export type TablespaceResolution =
  | {
      /** The names of the external tablespaces the references resolved to, recorded as uses. */
      readonly externals: readonly string[];
    }
  | {
      readonly code: "IncompatibleChange" | "UndeclaredTablespace";
      readonly message: string;
    };

/**
 * Resolves the references of one statement in the order PostgreSQL reads them: each name against
 * the system tablespaces, the external tablespaces and the environment (the first missing one is
 * `UndeclaredTablespace`, `<verb>: tablespace "x" does not exist`), then `pg_global`, which no
 * relation, index or `ALL IN TABLESPACE` move accepts (`DefineRelation`, `DefineIndex`,
 * `ATExecSetTableSpace`, `AlterTableMoveAll`; 22023).
 */
export const resolveTablespaces = (
  references: readonly TablespaceReference[],
  scope: TablespaceScope,
): TablespaceResolution => {
  const externals: string[] = [];
  for (const reference of references) {
    const { name } = reference;
    const kind = tablespaceKind(name, scope);
    if (kind === undefined) {
      return {
        code: "UndeclaredTablespace",
        message: `${reference.verb}: tablespace "${name}" does not exist`,
      };
    }
    if (kind === "external") {
      externals.push(name);
    }
  }
  for (const reference of references) {
    if (reference.name === scope.system.pg_global) {
      return {
        code: "IncompatibleChange",
        message: reference.move
          ? "cannot move relations in to or out of pg_global tablespace"
          : "only shared relations can be placed in pg_global tablespace",
      };
    }
  }
  return { externals };
};

const place = (verb: string, name: string | undefined): readonly TablespaceReference[] =>
  name === undefined ? [] : [{ move: false, name, verb }];

/** The `USING INDEX TABLESPACE` of the constraints of a column. */
const columnConstraints = (
  verb: string,
  constraints: readonly ColumnConstraint[],
): readonly TablespaceReference[] =>
  constraints.flatMap((constraint) =>
    constraint._tag === "PrimaryKey" || constraint._tag === "Unique"
      ? place(verb, constraint.tablespace)
      : [],
  );

const elementReferences = (
  verb: string,
  elements: readonly TableElement[],
): readonly TablespaceReference[] =>
  elements.flatMap((element) => {
    switch (element._tag) {
      case "ColumnDefinition":
      case "ColumnOptions":
        return columnConstraints(verb, element.constraints);
      case "Exclude":
      case "PrimaryKey":
      case "Unique":
        return place(verb, element.tablespace);
      default:
        return [];
    }
  });

const tableReferences = (verb: string, statement: CreateTable): readonly TablespaceReference[] => [
  ...place(verb, statement.tablespace),
  ...elementReferences(verb, statement.elements),
];

const alterAction = (
  verb: string,
  action: AlterTableStatementAction,
): readonly TablespaceReference[] => {
  switch (action._tag) {
    case "AddColumn":
      return columnConstraints(verb, action.column.constraints);
    case "AddConstraint":
      return elementReferences(verb, [action.constraint]);
    case "SetTablespace":
      return place(verb, action.tablespace);
    default:
      return [];
  }
};

const moveAll = (verb: string, from: string, to: string): readonly TablespaceReference[] => [
  { move: true, name: from, verb },
  { move: true, name: to, verb: `${verb} ${from} SET TABLESPACE` },
];

/**
 * The tablespaces a statement names, in the order PostgreSQL reads them: the one of the relation,
 * then those of its constraint indexes; `ALL IN TABLESPACE` names the source and the target. A
 * statement that names none gives `[]`.
 */
export const tablespaceReferences = (statement: Statement): readonly TablespaceReference[] => {
  switch (statement._tag) {
    case "CreateTable":
      return tableReferences(
        `CREATE TABLE ${schemaQualified(statement.name, statement.schema)}`,
        statement,
      );
    case "CreateTemporaryTable":
      return tableReferences(
        `CREATE TEMPORARY TABLE ${schemaQualified(statement.table.name, statement.table.schema)}`,
        statement.table,
      );
    case "CreateTableAs":
      return place(
        `CREATE TABLE ${schemaQualified(statement.name, statement.schema)}`,
        statement.tablespace,
      );
    case "CreateView":
      return statement.materialized === true
        ? place(
            `CREATE MATERIALIZED VIEW ${schemaQualified(statement.name, statement.schema)}`,
            statement.tablespace,
          )
        : [];
    case "Reindex":
      return place(
        `REINDEX ${statement.kind}${statement.name === undefined ? "" : ` ${schemaQualified(statement.name, statement.schema)}`}`,
        statement.tablespace,
      );
    case "CreateIndex":
      return place(
        `CREATE INDEX${statement.name === undefined ? "" : ` ${statement.name}`} ON ${schemaQualified(statement.table, statement.schema)}`,
        statement.tablespace,
      );
    case "AlterTable": {
      const verb = `ALTER ${statement.foreign === true ? "FOREIGN TABLE" : "TABLE"} ${schemaQualified(statement.table, statement.schema)}`;
      return statement.actions.flatMap((action) => alterAction(verb, action));
    }
    case "AlterIndex": {
      const verb = `ALTER INDEX ${schemaQualified(statement.name, statement.schema)}`;
      return statement.actions.flatMap((action) =>
        action._tag === "SetTablespace" ? place(verb, action.tablespace) : [],
      );
    }
    case "AlterMaterializedView": {
      const verb = `ALTER MATERIALIZED VIEW ${schemaQualified(statement.name, statement.schema)}`;
      return statement.actions.flatMap((action) =>
        action._tag === "SetTablespace" ? place(verb, action.tablespace) : [],
      );
    }
    case "AlterTableMoveAll":
      return moveAll("ALTER TABLE ALL IN TABLESPACE", statement.tablespace, statement.target);
    case "AlterIndexMoveAll":
      return moveAll("ALTER INDEX ALL IN TABLESPACE", statement.tablespace, statement.target);
    case "AlterMaterializedViewMoveAll":
      return moveAll(
        "ALTER MATERIALIZED VIEW ALL IN TABLESPACE",
        statement.tablespace,
        statement.target,
      );
    default:
      return [];
  }
};

const onColumn = (
  constraints: readonly ColumnConstraint[],
  tablespace: string,
): readonly ColumnConstraint[] =>
  constraints.map((item) =>
    (item._tag === "PrimaryKey" || item._tag === "Unique") && item.tablespace === undefined
      ? { ...item, tablespace }
      : item,
  );

const onElement = (element: TableElement, tablespace: string): TableElement => {
  switch (element._tag) {
    case "ColumnDefinition":
    case "ColumnOptions":
      return { ...element, constraints: onColumn(element.constraints, tablespace) };
    case "Exclude":
    case "PrimaryKey":
    case "Unique":
      return { ...element, tablespace: element.tablespace ?? tablespace };
    default:
      return element;
  }
};

const onAction = (
  action: AlterTableStatementAction,
  tablespace: string,
): AlterTableStatementAction => {
  if (action._tag === "AddColumn") {
    const constraints = onColumn(action.column.constraints, tablespace);
    return { ...action, column: { ...action.column, constraints } };
  }
  return action._tag === "AddConstraint"
    ? {
        ...action,
        constraint: onElement(action.constraint, tablespace) as typeof action.constraint,
      }
    : action;
};

/**
 * `statement` with `TABLESPACE` written where it leaves it out, as `default_tablespace` fills it
 * (`GetDefaultTablespace`): tables, materialized views, indexes and the indexes of constraints,
 * none of them temporary. A partition takes the tablespace of a parent that has one instead. The
 * statement is the same object when the setting names no tablespace.
 */
export const withDefaultTablespace = (
  statement: Statement,
  tablespace: string | undefined,
  parentOf: (parent: {
    readonly name: string;
    readonly schema?: string;
  }) => DatabaseTable | undefined,
): Statement => {
  if (tablespace === undefined) {
    return statement;
  }
  switch (statement._tag) {
    case "CreateTable": {
      if (statement.schema === temporarySchema) {
        return statement;
      }
      const parent = statement.partitionOf && parentOf(statement.partitionOf.parent);
      return {
        ...statement,
        ...(parent?.options?.[tablespaceOption] === undefined
          ? { tablespace: statement.tablespace ?? tablespace }
          : {}),
        elements: statement.elements.map((element) => onElement(element, tablespace)),
      };
    }
    case "CreateTableAs":
      return statement.persistence === "TEMP" || statement.persistence === "TEMPORARY"
        ? statement
        : { ...statement, tablespace: statement.tablespace ?? tablespace };
    case "CreateView":
      return statement.materialized === true
        ? { ...statement, tablespace: statement.tablespace ?? tablespace }
        : statement;
    case "CreateIndex":
      return { ...statement, tablespace: statement.tablespace ?? tablespace };
    case "AlterTable":
      return statement.foreign === true
        ? statement
        : { ...statement, actions: statement.actions.map((item) => onAction(item, tablespace)) };
    default:
      return statement;
  }
};

/**
 * Whether an index that `statement` creates on a partitioned table names the database's tablespace,
 * which PostgreSQL refuses (0A000). The verb words the message; the table's own clause is checked
 * with its properties (`partitionedProperties`).
 */
export const defaultIndexTablespace = (statement: Statement): string | undefined => {
  let indexes: Statement = statement;
  if (statement._tag === "CreateTable") {
    const { tablespace: _own, ...rest } = statement;
    indexes = rest;
  } else if (statement._tag === "AlterTable") {
    const actions = statement.actions.filter((action) => action._tag !== "SetTablespace");
    indexes = { ...statement, actions };
  } else if (statement._tag !== "CreateIndex") {
    return undefined;
  }
  return tablespaceReferences(indexes).find((item) => item.name === defaultTablespace)?.verb;
};

/** `index`, a copy PostgreSQL builds without a tablespace, in `tablespace` when one is given. */
export const indexInTablespace = (
  index: DatabaseIndex,
  tablespace: string | undefined,
): DatabaseIndex =>
  tablespace === undefined || index.options?.[tablespaceOption] !== undefined
    ? index
    : { ...index, options: { ...index.options, [tablespaceOption]: tablespace } };

/** The same for the key or exclusion constraint of such a copy. */
export const constraintInTablespace = (
  constraint: Constraint,
  tablespace: string | undefined,
): Constraint =>
  tablespace === undefined || constraint.properties["tablespace"] !== undefined
    ? constraint
    : { ...constraint, properties: { ...constraint.properties, tablespace } };

/**
 * `statement` with every tablespace name that denotes a renamed system tablespace read as its
 * system name (the model records the tablespace PostgreSQL stores by OID, not its name).
 */
export const withSystemNames = (statement: Statement, system: SystemTablespaces): Statement => {
  if (system.pg_default === defaultTablespace && system.pg_global === globalTablespace) {
    return statement;
  }
  const canonical = new Map([
    [system.pg_default, defaultTablespace],
    [system.pg_global, globalTablespace],
  ]);
  const movesAll =
    statement._tag === "AlterTableMoveAll" ||
    statement._tag === "AlterIndexMoveAll" ||
    statement._tag === "AlterMaterializedViewMoveAll";
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node.map(walk);
    }
    if (!isRecord(node)) {
      return node;
    }
    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => [
        key,
        (key === "tablespace" || (movesAll && key === "target")) && typeof value === "string"
          ? (canonical.get(value) ?? value)
          : walk(value),
      ]),
    );
  };
  return walk(statement) as Statement;
};

/** The lists of a replay state that hold a tablespace. */
export interface TablespaceHolders {
  /** The definitions of the databases of the cluster state, and of those replay did not create. */
  readonly databaseDefinitions: readonly Map<
    string,
    { readonly [key: string]: SchemaValue } | undefined
  >[];
  readonly indexes: Map<string, { readonly index: DatabaseIndex; readonly table: string }>;
  readonly relations: Map<string, DatabaseTable>;
  readonly tableIndexes: Map<string, DatabaseIndex[]>;
  readonly views: Map<string, DatabaseView>;
}

/** The tablespace of one place of the model; `storage` is false for a partitioned relation. */
type Rewrite = (name: string, storage: boolean) => string;

/**
 * Visits every tablespace the model holds: tables, materialized views, indexes (those of
 * materialized views included) and the indexes of constraints. A place takes the name `rewrite`
 * returns, so the same walk renames references and, returning the name as it is, lists them.
 */
export const visitTablespaces = (state: TablespaceHolders, rewrite: Rewrite): void => {
  const options = <T extends { readonly options?: DatabaseTable["options"] }>(
    item: T,
    storage: boolean,
  ): T => {
    const name = item.options?.[tablespaceOption];
    if (typeof name !== "string") {
      return item;
    }
    const next = rewrite(name, storage);
    return next === name
      ? item
      : { ...item, options: { ...item.options, [tablespaceOption]: next } };
  };
  const constraints = (list: readonly Constraint[], storage: boolean): readonly Constraint[] => {
    const next = list.map((item) => {
      const name = item.properties["tablespace"];
      if (typeof name !== "string") {
        return item;
      }
      const renamed = rewrite(name, storage);
      return renamed === name
        ? item
        : { ...item, properties: { ...item.properties, tablespace: renamed } };
    });
    return next.some((item, at) => item !== list[at]) ? next : list;
  };
  const partitioned = new Set<string>();
  for (const [key, table] of state.relations) {
    const storage = table.options[partitionByOption] === undefined;
    if (!storage) {
      partitioned.add(key);
    }
    const next = options(table, storage);
    const own = constraints(table.constraints, storage);
    const columns = table.columns.map((column) => {
      const list = constraints(column.constraints, storage);
      return list === column.constraints ? column : { ...column, constraints: list };
    });
    if (
      next !== table ||
      own !== table.constraints ||
      columns.some((column, at) => column !== table.columns[at])
    ) {
      state.relations.set(key, { ...next, columns, constraints: own });
    }
  }
  for (const [key, view] of state.views) {
    const next = options(view, true);
    if (next !== view) {
      state.views.set(key, next);
    }
  }
  const renamed = new Map<DatabaseIndex, DatabaseIndex>();
  for (const [key, list] of state.tableIndexes) {
    const next = list.map((index) => {
      const item = options(index, !partitioned.has(key));
      if (item !== index) {
        renamed.set(index, item);
      }
      return item;
    });
    if (next.some((item, at) => item !== list[at])) {
      state.tableIndexes.set(key, next);
    }
  }
  for (const [key, entry] of state.indexes) {
    const index = renamed.get(entry.index);
    if (index !== undefined) {
      state.indexes.set(key, { ...entry, index });
    }
  }
  for (const definitions of state.databaseDefinitions) {
    for (const [name, definition] of definitions) {
      const tablespace = definition?.[tablespaceOption];
      if (typeof tablespace !== "string") {
        continue;
      }
      const next = rewrite(tablespace, true);
      if (next !== tablespace) {
        definitions.set(name, { ...definition, [tablespaceOption]: next });
      }
    }
  }
};
