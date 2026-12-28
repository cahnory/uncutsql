import { tableKey } from "@uncutsql/core";
import type {
  DatabaseAccessMethod,
  DatabaseExtension,
  DatabaseTable,
  DatabaseView,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { CreateIndex, IndexMethod } from "../codecs/create-index.ts";
import type { CreateTable } from "../codecs/create-table/types.ts";
import type { Statement } from "../codecs/schema.ts";
import { dropConstraint, dropIndexes, dropTables, dropViews } from "./alterations.ts";
import type { Refusal, Structure } from "./alterations.ts";
import { builtinAccessMethods } from "./builtin-catalog.ts";
import { dataTypeLabel } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { accessMethodExtension } from "./extensions/catalog.ts";
import { declaresUnlistedExtension } from "./extensions/declarations.ts";
import { methodOption } from "./indexes.ts";
import type { ColumnTypes } from "./indexes.ts";
import { termColumn } from "./indexes.ts";
import { declaredClasses, declaredDefault } from "./operator-classes.ts";
import type { ClassScope } from "./operator-classes.ts";
import { accessMethodOf, accessMethodOption, partitionByOption } from "./table-options.ts";
import { isMaterialized } from "./views.ts";

/*
 * Access methods (ADR 0073 Decisions 6.3 and 6.6). A declared method is `{ name, kind, definition }`
 * with its handler under `postgresql:handler`. A method resolves, for an index or for a table, from
 * the built-in list (`pg_am`), the catalog extensions declared before, or a declared method.
 */

const handlerKey = "postgresql:handler";

/** The handler function of a method, as the model records it. */
export type AccessMethodHandler = { readonly name: string; readonly schema: string };

/** Where an access method comes from. */
export type AccessMethodSource =
  | { readonly handler: string; readonly kind: "builtin"; readonly type: "index" | "table" }
  | { readonly kind: "declared"; readonly method: DatabaseAccessMethod }
  | { readonly extension: string; readonly kind: "extension"; readonly type: "index" };

/** What the replay holds that names access methods. */
export interface AccessMethodScope {
  readonly accessMethods: ReadonlyMap<string, DatabaseAccessMethod>;
  /** The declared operator classes the replay holds (ADR 0073 Decision 4.3). */
  readonly classes?: ClassScope;
  /** Every declared extension, managed or external. */
  readonly extensions: readonly DatabaseExtension[];
}

/** A problem of a method name: the diagnostic code and PostgreSQL's message. */
export interface MethodProblem {
  readonly code: "IncompatibleChange" | "UndeclaredAccessMethod" | "UndeclaredIndexMethod";
  readonly message: string;
}

/** Where the method `name` comes from, or `undefined` when no statement before declares it. */
export const accessMethodSource = (
  name: string,
  scope: AccessMethodScope,
): AccessMethodSource | undefined => {
  const builtin = builtinAccessMethods().find((method) => method.name === name);
  if (builtin !== undefined) {
    return { handler: builtin.handler, kind: "builtin", type: builtin.type };
  }
  const declared = scope.accessMethods.get(name);
  if (declared !== undefined) {
    return { kind: "declared", method: declared };
  }
  const provider = accessMethodExtension(name)?.name;
  return provider !== undefined && scope.extensions.some((item) => item.name === provider)
    ? { extension: provider, kind: "extension", type: "index" }
    : undefined;
};

/** The built-in index method whose handler `method` declares, whose capabilities it has. */
const likeOf = (method: DatabaseAccessMethod): IndexMethod | undefined => {
  const handler = method.definition[handlerKey];
  if (!isRecord(handler) || handler["schema"] !== "pg_catalog") {
    return undefined;
  }
  return builtinAccessMethods().find(
    (item) => item.type === "index" && item.handler === handler["name"],
  )?.name as IndexMethod | undefined;
};

/** How an index's access method resolves: the method the model records, and the capabilities it borrows. */
export type IndexResolution =
  | { readonly like?: IndexMethod; readonly method: string }
  | { readonly problem: MethodProblem };

const notOfType = (name: string, type: "INDEX" | "TABLE"): MethodProblem => ({
  code: "IncompatibleChange",
  message: `access method "${name}" is not of type ${type}`,
});

/**
 * The access method of `USING method` in an index or an exclusion constraint (Decisions 6.3 and
 * 6.6): built-in, of a catalog extension (whose declaration `indexExtensionProblems` checks), or
 * declared; a written `rtree` that none of these names is `gist`; a name that an unlisted extension
 * may provide is recorded as written.
 */
export const resolveIndexMethod = (written: string, scope: AccessMethodScope): IndexResolution => {
  const source = accessMethodSource(written, scope);
  if (source !== undefined) {
    if (source.kind === "declared") {
      if (source.method.kind !== "index") {
        return { problem: notOfType(written, "INDEX") };
      }
      const like = likeOf(source.method);
      return like === undefined ? { method: written } : { like, method: written };
    }
    return source.type === "index" ? { method: written } : { problem: notOfType(written, "INDEX") };
  }
  if (accessMethodExtension(written) !== undefined) {
    return { method: written };
  }
  if (written === "rtree") {
    return { method: "gist" };
  }
  return declaresUnlistedExtension(scope.extensions)
    ? { method: written }
    : {
        problem: {
          code: "UndeclaredIndexMethod",
          message: `access method "${written}" does not exist`,
        },
      };
};

/**
 * The problem of the table access method of `USING` or `SET ACCESS METHOD`, or `undefined`: `heap`,
 * a declared table method, or a name an unlisted extension may provide. `rtree` has no fallback here.
 */
export const tableMethodProblem = (
  written: string,
  scope: AccessMethodScope,
): MethodProblem | undefined => {
  const source = accessMethodSource(written, scope);
  if (source !== undefined) {
    const type = source.kind === "declared" ? source.method.kind : source.type;
    return type === "table" ? undefined : notOfType(written, "TABLE");
  }
  return declaresUnlistedExtension(scope.extensions)
    ? undefined
    : { code: "UndeclaredAccessMethod", message: `access method "${written}" does not exist` };
};

/** The built-in index method whose capabilities `method` has, when it is declared with a built-in handler. */
export const capabilitiesOf = (
  method: string,
  scope: AccessMethodScope,
): IndexMethod | undefined => {
  const resolved = resolveIndexMethod(method, scope);
  return "problem" in resolved ? undefined : resolved.like;
};

/**
 * What a declared index method lacks: a term without a class needs a declared default class of the
 * method for its type (`GetIndexOpClass`, 42704). A written class is checked by
 * `indexExtensionProblems`.
 */
export const declaredMethodClassProblems = (
  statement: CreateIndex,
  columnTypes: ColumnTypes,
  scope: AccessMethodScope,
): readonly { readonly column?: string; readonly message: string }[] => {
  const method = statement.method;
  const source = method === undefined ? undefined : accessMethodSource(method, scope);
  if (source?.kind !== "declared" || source.method.kind !== "index") {
    return [];
  }
  return statement.terms.flatMap((term) => {
    if (term.opclass !== undefined) {
      return [];
    }
    const column = termColumn(term.expression);
    const type = column === undefined ? undefined : (columnTypes(column) as DataType | undefined);
    // An expression has no known type: any default class of the method may be its own.
    if (
      type === undefined
        ? declaredClasses(scope.classes, method!).some((item) => item.isDefault)
        : declaredDefault(scope.classes, method!, type) !== undefined
    ) {
      return [];
    }
    const subject = type === undefined ? "the data type" : `data type ${dataTypeLabel(type)}`;
    return [
      {
        ...(column === undefined ? {} : { column }),
        message: `${subject} has no default operator class for access method "${method}"`,
      },
    ];
  });
};

/** A `CREATE INDEX`, `EXCLUDE` or `ALTER TABLE … ADD EXCLUDE` with the method of `Decision 6.6` applied. */
export const withResolvedMethods = (statement: Statement, scope: AccessMethodScope): Statement => {
  const resolved = (method: string | undefined): string | undefined => {
    if (method === undefined) {
      return undefined;
    }
    const found = resolveIndexMethod(method, scope);
    return "problem" in found ? method : found.method;
  };
  switch (statement._tag) {
    case "CreateIndex": {
      const method = resolved(statement.method);
      return method === statement.method || method === undefined
        ? statement
        : { ...statement, method };
    }
    case "CreateTable": {
      if (!statement.elements.some((element) => element._tag === "Exclude")) {
        return statement;
      }
      return {
        ...statement,
        elements: statement.elements.map((element) =>
          element._tag === "Exclude" && element.method !== undefined
            ? { ...element, method: resolved(element.method)! }
            : element,
        ),
      };
    }
    case "AlterTable": {
      if (
        !statement.actions.some(
          (action) => action._tag === "AddConstraint" && action.constraint._tag === "Exclude",
        )
      ) {
        return statement;
      }
      return {
        ...statement,
        actions: statement.actions.map((action) =>
          action._tag === "AddConstraint" &&
          action.constraint._tag === "Exclude" &&
          action.constraint.method !== undefined
            ? {
                ...action,
                constraint: { ...action.constraint, method: resolved(action.constraint.method)! },
              }
            : action,
        ),
      };
    }
    default:
      return statement;
  }
};

/**
 * `statement` with `USING` written where it leaves it out, as `default_table_access_method` fills
 * it: tables, temporary ones and partitions included (a parent's method first), materialized views
 * and `SET ACCESS METHOD DEFAULT`. A partitioned or foreign table takes none. The statement is the
 * same object when the setting is at its start value.
 */
export const withDefaultAccessMethod = (
  statement: Statement,
  method: string | undefined,
  tableOf: (name: { readonly name: string; readonly schema?: string }) => DatabaseTable | undefined,
): Statement => {
  if (method === undefined) {
    return statement;
  }
  const forTable = (table: CreateTable): string | undefined => {
    if (table.using !== undefined || table.partitionBy !== undefined) {
      return table.using;
    }
    const parent = table.partitionOf && tableOf(table.partitionOf.parent);
    const inherited = parent?.options?.[accessMethodOption];
    return typeof inherited === "string" ? inherited : method;
  };
  switch (statement._tag) {
    case "CreateTable": {
      const using = forTable(statement);
      return using === statement.using ? statement : { ...statement, using: using! };
    }
    case "CreateTemporaryTable": {
      const using = forTable(statement.table);
      return using === statement.table.using
        ? statement
        : { ...statement, table: { ...statement.table, using: using! } };
    }
    case "CreateTableAs":
      return { ...statement, using: statement.using ?? method };
    case "CreateView":
      return statement.materialized === true
        ? { ...statement, using: statement.using ?? method }
        : statement;
    case "AlterTable": {
      const table = tableOf({
        name: statement.table,
        ...(statement.schema === undefined ? {} : { schema: statement.schema }),
      });
      // `DEFAULT` of a partitioned table clears its method, whatever the setting says.
      if (statement.foreign === true || table?.options[partitionByOption] !== undefined) {
        return statement;
      }
      return {
        ...statement,
        actions: statement.actions.map((action) =>
          action._tag === "SetAccessMethod" && action.method === undefined
            ? { ...action, method }
            : action,
        ),
      };
    }
    case "AlterMaterializedView":
      return {
        ...statement,
        actions: statement.actions.map((action) =>
          action._tag === "SetAccessMethod" && action.method === undefined
            ? { ...action, method }
            : action,
        ),
      };
    default:
      return statement;
  }
};

/** The model of `CREATE ACCESS METHOD`. */
export const accessMethodModel = (
  name: string,
  kind: "index" | "table",
  handler: AccessMethodHandler,
): DatabaseAccessMethod => ({ definition: { [handlerKey]: handler }, kind, name });

interface Dependents {
  readonly constraints: readonly { readonly key: string; readonly name: string }[];
  readonly indexes: readonly TableIdentity[];
  readonly tables: readonly TableIdentity[];
  readonly views: readonly TableIdentity[];
}

const label = ({ name, schema }: TableIdentity): string => `${schema}.${name}`;

/** The objects that use the method `name`, by kind. */
const dependentsOf = (state: Structure, name: string, kind: "index" | "table"): Dependents => {
  if (kind === "table") {
    return {
      constraints: [],
      indexes: [],
      tables: [...state.relations.values()]
        .filter((table: DatabaseTable) => accessMethodOf(table.options) === name)
        .map((table) => table.identity),
      views: [...state.views.values()]
        .filter(
          (view: DatabaseView) =>
            isMaterialized(view) && view.options?.[accessMethodOption] === name,
        )
        .map((view) => view.identity),
    };
  }
  const owner = (key: string): TableIdentity | undefined =>
    state.relations.get(key)?.identity ?? state.views.get(key)?.identity;
  return {
    constraints: [...state.relations].flatMap(([key, table]) =>
      (table.constraints ?? []).flatMap((item) =>
        item.kind === "Exclude" &&
        item.properties["method"] === name &&
        typeof item.properties["name"] === "string"
          ? [{ key, name: item.properties["name"] }]
          : [],
      ),
    ),
    indexes: [...state.indexes.values()].flatMap(({ index, table }) => {
      const identity = owner(table);
      return index.options?.[methodOption] === name && identity !== undefined
        ? [{ name: index.name, schema: identity.schema! }]
        : [];
    }),
    tables: [],
    views: [],
  };
};

/** The first dependent of the method, as PostgreSQL's detail names it. */
const firstDependent = (state: Structure, found: Dependents, name: string): string | undefined => {
  const index = found.indexes[0];
  if (index !== undefined) {
    return `index ${label(index)} depends on access method ${name}`;
  }
  const constraint = found.constraints[0];
  if (constraint !== undefined) {
    return `constraint ${constraint.name} on table ${label(state.relations.get(constraint.key)!.identity)} depends on access method ${name}`;
  }
  const table = found.tables[0];
  if (table !== undefined) {
    return `table ${label(table)} depends on access method ${name}`;
  }
  const view = found.views[0];
  return view === undefined
    ? undefined
    : `materialized view ${label(view)} depends on access method ${name}`;
};

/**
 * `DROP ACCESS METHOD` of a declared method: its indexes and exclusion constraints (an index
 * method), or its tables and materialized views (a table method), refuse it, or with `cascade` go
 * with it through the drops of ADR 0056 Decision 9.
 */
export const dropAccessMethodDependents = (
  state: Structure,
  method: DatabaseAccessMethod,
  cascade: boolean,
): Refusal | undefined => {
  const refused = dropDependents(state, method, cascade);
  if (refused === undefined) {
    // Its operator families go with it, and their classes and members, with or without `cascade`:
    // a family depends on its access method with `AUTO` (checked natively).
    for (const [key, family] of state.operatorFamilies ?? []) {
      if (family.method === method.name) {
        state.operatorFamilies?.delete(key);
      }
    }
  }
  return refused;
};

const dropDependents = (
  state: Structure,
  method: DatabaseAccessMethod,
  cascade: boolean,
): Refusal | undefined => {
  const found = dependentsOf(state, method.name, method.kind);
  const first = firstDependent(state, found, method.name);
  if (first === undefined) {
    return undefined;
  }
  if (!cascade) {
    return {
      code: "DependentObject",
      reason: `cannot drop access method ${method.name} because other objects depend on it (${first})`,
    };
  }
  for (const { key, name } of found.constraints) {
    if (state.relations.has(key)) {
      const refused = dropConstraint(state, key, name, true, true);
      if (refused !== undefined) {
        return refused;
      }
    }
  }
  const indexes = found.indexes.filter((identity) => state.indexes.has(tableKey(identity)));
  if (indexes.length > 0) {
    const refused = dropIndexes(state, indexes, true, true);
    if (refused !== undefined) {
      return refused;
    }
  }
  const views = found.views.filter((identity) => state.views.has(tableKey(identity)));
  if (views.length > 0) {
    const refused = dropViews(state, views, true, false, true);
    if (refused !== undefined) {
      return refused;
    }
  }
  const tables = found.tables.filter((identity) => state.relations.has(tableKey(identity)));
  return tables.length > 0 ? dropTables(state, tables.map(tableKey), true) : undefined;
};
