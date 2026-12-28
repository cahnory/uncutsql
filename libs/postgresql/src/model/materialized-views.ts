import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { Constraint, DatabaseTable, DatabaseView, SchemaValue } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type {
  AlterMaterializedView,
  AlterMaterializedViewAction,
  AlterMaterializedViewColumnAction,
  AlterMaterializedViewDependsOn,
} from "../codecs/alter-materialized-view.ts";
import { isOwnerWord } from "../codecs/alter-table.ts";
import type { CreateView } from "../codecs/create-view.ts";
import type { Statement } from "../codecs/schema.ts";
import type { Structure } from "./alterations.ts";
import {
  compressionEntry,
  optionsEntry,
  statisticsEntry,
  storageEntry,
} from "./column-properties.ts";
import type { Checked } from "./column-properties.ts";
import {
  compressionKind,
  optionsKind,
  statisticsKind,
  storageKind,
  withLeadingEntry,
} from "./constraints.ts";
import type { DataType } from "./data-type.ts";
import { ownerOption } from "./identity.ts";
import { withRenamedIndexProperties, withSettledIndexProperties } from "./index-properties.ts";
import { dependsOnOption } from "./indexes.ts";
import { clusterOnOption, storageParameterOf, tableOptionsOf } from "./table-options.ts";
import { columnPropertiesOption, isMaterialized } from "./views.ts";

/*
 * The properties of a materialized view (ADR 0061 Decision 5.1): the table property keys of ADR
 * 0056 Decision 2 in the view's `options`, the extensions it depends on and the properties of its
 * output columns. A property equal to PostgreSQL's default is absent.
 */

type Options = { readonly [key: string]: SchemaValue };

const optionsOf = (view: DatabaseView): Options => (isRecord(view.options) ? view.options : {});

/**
 * The options a `CREATE MATERIALIZED VIEW` writes (`USING`, `WITH (…)`, `TABLESPACE`), or the
 * refusal of PostgreSQL for its storage parameters.
 */
export const materializedOptionsOf = (
  statement: CreateView,
): { readonly options: Options } | { readonly refusal: string } =>
  tableOptionsOf({
    parameters: statement.options,
    tablespace: statement.tablespace,
    using: statement.using,
  }) as { readonly options: Options } | { readonly refusal: string };

/** The view as the table checks of index properties read it: the indexes are in its structure key. */
export const viewAsTable = (view: DatabaseView): DatabaseTable => ({
  columns: [],
  constraints: [],
  identity: view.identity,
  name: view.name,
  options: optionsOf(view),
});

/** `view` with the options of `table`, which a table check returned. */
const withOptionsOf = (view: DatabaseView, table: DatabaseTable): DatabaseView =>
  table.options === view.options ? view : { ...view, options: table.options };

/** The view after its indexes changed: a clustering index that is gone is no longer set. */
export const settledView = (state: Structure, view: DatabaseView): DatabaseView =>
  withOptionsOf(view, withSettledIndexProperties(state, viewAsTable(view)));

/** The view with the index `name` renamed to `to` in the properties that name it. */
export const withRenamedViewIndex = (view: DatabaseView, name: string, to: string): DatabaseView =>
  withOptionsOf(view, withRenamedIndexProperties(viewAsTable(view), name, to));

/**
 * The view as its `CREATE MATERIALIZED VIEW` declares it: the properties that a later `ALTER` sets
 * (owner, clustering index, column properties, extensions) are left out, so that `IF NOT EXISTS`
 * compares what the statement writes.
 */
export const declarationOf = (view: DatabaseView): DatabaseView => {
  const later = new Set([clusterOnOption, columnPropertiesOption, dependsOnOption, ownerOption]);
  const options = Object.fromEntries(
    Object.entries(optionsOf(view)).filter(([key]) => !later.has(key)),
  );
  return { ...view, options };
};

/** The column properties of a view, by output column name. */
export const viewColumnProperties = (
  view: DatabaseView,
): Readonly<Record<string, readonly Constraint[]>> => {
  const found = optionsOf(view)[columnPropertiesOption];
  return isRecord(found) ? (found as unknown as Record<string, readonly Constraint[]>) : {};
};

/** `view` with `properties` as its column properties; none removes the key. */
const withColumnProperties = (
  view: DatabaseView,
  properties: Readonly<Record<string, readonly Constraint[]>>,
): DatabaseView => {
  const { [columnPropertiesOption]: _gone, ...rest } = optionsOf(view);
  const kept = Object.fromEntries(Object.entries(properties).filter(([, list]) => list.length > 0));
  return {
    ...view,
    options:
      Object.keys(kept).length === 0
        ? rest
        : { ...rest, [columnPropertiesOption]: kept as unknown as SchemaValue },
  };
};

/**
 * The view after one column action of `ALTER MATERIALIZED VIEW`, checked as PostgreSQL checks it
 * (`GetAttributeStorage`, `GetAttributeCompression`, `ATExecSetStatistics`, `ATExecSetOptions`), or
 * its refusal. `type` is the column's type, `null` when the model does not know it.
 */
export const withColumnAction = (
  view: DatabaseView,
  action: AlterMaterializedViewColumnAction,
  type: DataType | null,
): DatabaseView | { readonly refusal: string } => {
  const properties = viewColumnProperties(view);
  const current = properties[action.column] ?? [];
  const checked: Checked =
    action._tag === "SetStorage"
      ? storageEntry(type, action.storage)
      : action._tag === "SetCompression"
        ? compressionEntry(type, action.compression)
        : action._tag === "SetStatistics"
          ? statisticsEntry(action.target)
          : optionsEntry(
              current.find((item) => item.kind === optionsKind),
              action.parameters,
              action._tag === "ResetColumnOptions",
            );
  if ("refusal" in checked) {
    return checked;
  }
  const kind =
    action._tag === "SetStorage"
      ? storageKind
      : action._tag === "SetCompression"
        ? compressionKind
        : action._tag === "SetStatistics"
          ? statisticsKind
          : optionsKind;
  return withColumnProperties(view, {
    ...properties,
    [action.column]: withLeadingEntry(current, kind, checked.entry),
  });
};

/** The view with a column renamed in its column properties. */
export const withRenamedColumnProperties = (
  view: DatabaseView,
  from: string,
  to: string,
): DatabaseView => {
  const properties = viewColumnProperties(view);
  return properties[from] === undefined
    ? view
    : withColumnProperties(
        view,
        Object.fromEntries(
          Object.entries(properties).map(([name, list]) => [name === from ? to : name, list]),
        ),
      );
};

/** The extensions a view depends on, sorted. */
export const viewExtensions = (view: DatabaseView): readonly string[] => {
  const found = optionsOf(view)[dependsOnOption];
  return Array.isArray(found)
    ? found.filter((name): name is string => typeof name === "string")
    : [];
};

/** The view with the dependency on `extension` added or, for `NO`, removed. */
export const withViewDependency = (
  view: DatabaseView,
  extension: string,
  depends: boolean,
): DatabaseView => {
  const { [dependsOnOption]: _gone, ...rest } = optionsOf(view);
  const names = [
    ...viewExtensions(view).filter((name) => name !== extension),
    ...(depends ? [extension] : []),
  ].toSorted(compareCodePoints);
  return { ...view, options: names.length === 0 ? rest : { ...rest, [dependsOnOption]: names } };
};

const malformed = (label: string, key: string) =>
  Effect.fail(new EncodeError({ message: `${label} has a malformed ${key} option` }));

/** The `ALTER MATERIALIZED VIEW` actions of the owner, the clustering index and the columns. */
const propertyActions = (
  view: DatabaseView,
  label: string,
): Effect.Effect<readonly AlterMaterializedViewAction[], EncodeError> =>
  Effect.gen(function* () {
    const options = optionsOf(view);
    const actions: AlterMaterializedViewAction[] = [];
    const owner = options[ownerOption];
    if (owner !== undefined) {
      if (typeof owner !== "string" || owner === "" || isOwnerWord(owner)) {
        return yield* malformed(label, ownerOption);
      }
      actions.push({ _tag: "OwnerTo", role: owner });
    }
    const cluster = options[clusterOnOption];
    if (cluster !== undefined) {
      if (typeof cluster !== "string" || cluster === "") {
        return yield* malformed(label, clusterOnOption);
      }
      actions.push({ _tag: "ClusterOn", index: cluster });
    }
    const properties = options[columnPropertiesOption];
    if (
      properties !== undefined &&
      (!isRecord(properties) || Object.keys(properties).length === 0)
    ) {
      return yield* malformed(label, columnPropertiesOption);
    }
    for (const [column, list] of Object.entries(viewColumnProperties(view)).toSorted(
      ([left], [right]) => compareCodePoints(left, right),
    )) {
      if (!Array.isArray(list) || list.length === 0) {
        return yield* malformed(label, columnPropertiesOption);
      }
      for (const item of list) {
        const target = item.properties["target"];
        const written = item.properties["options"];
        const base = { column, columnKeyword: true as const };
        if (
          item.kind === statisticsKind &&
          typeof target === "number" &&
          Number.isInteger(target)
        ) {
          actions.push({ _tag: "SetStatistics", ...base, target: String(target) });
        } else if (
          item.kind === optionsKind &&
          Array.isArray(written) &&
          written.length > 0 &&
          written.every((text) => typeof text === "string" && text.includes("="))
        ) {
          actions.push({
            _tag: "SetColumnOptions",
            ...base,
            parameters: (written as readonly string[]).map(storageParameterOf),
          });
        } else if (item.kind === storageKind && typeof item.properties["storage"] === "string") {
          actions.push({
            _tag: "SetStorage",
            ...base,
            storage: item.properties["storage"].toLowerCase(),
          });
        } else if (item.kind === compressionKind && typeof item.properties["method"] === "string") {
          actions.push({ _tag: "SetCompression", ...base, compression: item.properties["method"] });
        } else {
          return yield* malformed(label, columnPropertiesOption);
        }
      }
    }
    return actions;
  });

/**
 * The statements that follow the `CREATE MATERIALIZED VIEW` of a view and its indexes: one `ALTER
 * MATERIALIZED VIEW` with the owner, the clustering index and the column properties, then one
 * `DEPENDS ON EXTENSION` statement for each extension (PostgreSQL takes it alone, without `IF
 * EXISTS`). None when the view has no such property.
 */
export const materializedPropertyStatements = (
  view: DatabaseView,
): Effect.Effect<readonly Statement[], EncodeError> =>
  Effect.gen(function* () {
    if (!isMaterialized(view)) {
      return [];
    }
    const label = `View ${view.identity.schema}.${view.name}`;
    const actions = yield* propertyActions(view, label);
    const statements: Statement[] = [];
    if (actions.length > 0) {
      const statement: AlterMaterializedView = {
        _tag: "AlterMaterializedView",
        actions,
        name: view.name,
        schema: view.identity.schema!,
      };
      statements.push(statement);
    }
    const found = optionsOf(view)[dependsOnOption];
    if (found !== undefined && !Array.isArray(found)) {
      return yield* malformed(label, dependsOnOption);
    }
    for (const extension of viewExtensions(view)) {
      const statement: AlterMaterializedViewDependsOn = {
        _tag: "AlterMaterializedViewDependsOn",
        depends: true,
        extension,
        name: view.name,
        schema: view.identity.schema!,
      };
      statements.push(statement);
    }
    return statements;
  });
