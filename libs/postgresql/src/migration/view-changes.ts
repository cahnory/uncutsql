import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import type { DatabaseColumn, DatabaseSchema, DatabaseView, SchemaValue } from "@uncutsql/core";
import { schemaValueEqual } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type {
  AlterMaterializedView,
  AlterMaterializedViewDependsOn,
  AlterMaterializedViewProperty,
} from "../codecs/alter-materialized-view.ts";
import type { AlterTablePropertyAction } from "../codecs/alter-table.ts";
import type { AlterView } from "../codecs/alter-view.ts";
import type { StorageParameter } from "../codecs/create-table/types.ts";
import type { CreateView } from "../codecs/create-view.ts";
import type { Query } from "../codecs/query/types.ts";
import { defaultNamespace } from "../model/identity.ts";
import { viewColumnProperties, viewExtensions } from "../model/materialized-views.ts";
import { queryResultTypes } from "../model/query-result-types.ts";
import {
  checkOptionKey,
  columnDefaultsKey,
  dropViewDefault,
  isMaterialized,
  materializedPropertyKeys,
  replaceViewRefusal,
  setViewDefault,
  setViewOwner,
  viewDefaults,
  viewIndexesOption,
  viewOptionKeys,
  viewOwner,
  viewSyntax,
} from "../model/views.ts";
import type { ViewColumn } from "../model/views.ts";
import { columnPropertyChanges } from "./column-properties.ts";
import { propertyChanges } from "./table-properties.ts";

/** What PostgreSQL changes in place of a view (ADR 0061 Decision 3): no drop, no dependents. */
export interface ViewInPlace {
  /** The statements after the replace, if any. */
  readonly alters: readonly AlterView[];
  /** A materialized view: its properties and indexes change in place (`materializedChanges`). */
  readonly materialized?: true;
  /** `CREATE OR REPLACE VIEW`, when the query changes within PostgreSQL's column rules. */
  readonly replace?: CreateView;
}

const parameterNames: Readonly<Record<string, string>> = {
  [checkOptionKey]: "check_option",
  "postgresql:securityBarrier": "security_barrier",
  "postgresql:securityInvoker": "security_invoker",
};

const outputColumns = (
  view: DatabaseView,
  schema: DatabaseSchema,
): readonly ViewColumn[] | undefined =>
  queryResultTypes(view.query as unknown as Query, schema)?.map((item, at) => ({
    name: view.columns?.[at] ?? item.name,
    type: item.type,
  }));

/** The model values of the view options other than the ones a plan below writes. */
const otherOptions = (view: DatabaseView): Readonly<Record<string, SchemaValue>> =>
  Object.fromEntries(
    Object.entries(isRecord(view.options) ? view.options : {}).filter(
      ([key]) =>
        !viewOptionKeys.has(key) &&
        !materializedPropertyKeys.has(key) &&
        key !== columnDefaultsKey &&
        key !== viewIndexesOption,
    ),
  ) as Record<string, SchemaValue>;

/**
 * How a view that is in both models becomes the one of `after` without dropping it, or `undefined`
 * when PostgreSQL cannot: a materialized view whose query or columns change, a query whose columns break the rules of `CREATE OR
 * REPLACE VIEW` (the same leading names and types, columns only appended), or one whose columns
 * cannot be typed: a column of `before`, or one of the leading columns of `after` the typer cannot
 * type, means drop and create, since the replace rule cannot be checked on it. `before` and `after`
 * are the models the two views are read in.
 */
export const viewInPlace = (
  before: DatabaseView,
  after: DatabaseView,
  models: { readonly after: DatabaseSchema; readonly before: DatabaseSchema },
  declared: ReadonlySet<string>,
): Effect.Effect<ViewInPlace | undefined, EncodeError> =>
  Effect.gen(function* () {
    if (
      isMaterialized(before) !== isMaterialized(after) ||
      !schemaValueEqual(otherOptions(before), otherOptions(after))
    ) {
      return undefined;
    }
    if (isMaterialized(after)) {
      // A materialized view keeps its rows and readers only when the query and columns are equal
      // (ADR 0061 Decision 5, Keys): the other differences are properties and indexes.
      return schemaValueEqual(before.columns ?? null, after.columns ?? null) &&
        schemaValueEqual(before.query, after.query)
        ? { alters: [], materialized: true }
        : undefined;
    }
    const sameQuery =
      schemaValueEqual(before.columns ?? null, after.columns ?? null) &&
      schemaValueEqual(before.query, after.query);
    let replace: CreateView | undefined;
    if (!sameQuery) {
      const previous = outputColumns(before, models.before);
      const next = outputColumns(after, models.after);
      if (
        previous === undefined ||
        next === undefined ||
        previous.some((item) => item.type === "untyped") ||
        next.slice(0, previous.length).some((item) => item.type === "untyped") ||
        replaceViewRefusal(previous, next) !== undefined
      ) {
        return undefined;
      }
      // The replaced options are the ones written: any other ones go with it.
      replace = { ...(yield* viewSyntax(after, declared)), orReplace: true };
    }
    const alters: AlterView[] = [];
    const identity = after.identity;
    if (replace === undefined) {
      const options = (view: DatabaseView) =>
        isRecord(view.options) ? (view.options as Record<string, SchemaValue>) : {};
      const set: StorageParameter[] = [];
      const reset: StorageParameter[] = [];
      for (const [key, name] of Object.entries(parameterNames)) {
        const [was, now] = [options(before)[key], options(after)[key]];
        if (now === undefined && was !== undefined) {
          reset.push({ name });
        } else if (now !== undefined && !schemaValueEqual(was ?? null, now)) {
          set.push({ name, value: { _tag: "Word", value: String(now) } });
        }
      }
      const target = { name: identity.name, schema: identity.schema ?? defaultNamespace };
      if (set.length) {
        alters.push({
          _tag: "AlterView",
          action: { _tag: "SetParameters", parameters: set },
          ...target,
        });
      }
      if (reset.length) {
        alters.push({
          _tag: "AlterView",
          action: { _tag: "ResetParameters", parameters: reset },
          ...target,
        });
      }
    }
    const [was, now] = [viewOwner(before), viewOwner(after)];
    if (was !== now) {
      alters.push(setViewOwner(identity, now ?? "CURRENT_USER"));
    }
    const [oldDefaults, newDefaults] = [viewDefaults(before), viewDefaults(after)];
    for (const column of [
      ...new Set([...Object.keys(oldDefaults), ...Object.keys(newDefaults)]),
    ].sort(compareCodePoints)) {
      const [old, next] = [oldDefaults[column], newDefaults[column]];
      if (next === undefined) {
        alters.push(dropViewDefault(identity, column));
      } else if (old === undefined || !schemaValueEqual(old as never, next as never)) {
        alters.push(setViewDefault(identity, column, next));
      }
    }
    return { alters, ...(replace === undefined ? {} : { replace }) };
  });

/** The `ALTER MATERIALIZED VIEW` statements of a change of properties, in the slot each runs in. */
export interface MaterializedChanges {
  /** After the indexes that are created: the properties that name an index. */
  readonly indexed: readonly MaterializedStatement[];
  /** Before the indexes they name are dropped. */
  readonly released: readonly MaterializedStatement[];
  /** The other changes, in any order. */
  readonly storage: readonly MaterializedStatement[];
}

export type MaterializedStatement = AlterMaterializedView | AlterMaterializedViewDependsOn;

const viewActionTags: ReadonlySet<string> = new Set<AlterMaterializedViewProperty["_tag"]>([
  "ClusterOn",
  "OwnerTo",
  "ResetParameters",
  "SetAccessMethod",
  "SetParameters",
  "SetTablespace",
  "SetWithoutCluster",
]);

const isViewProperty = (
  action: AlterTablePropertyAction,
): action is AlterMaterializedViewProperty => viewActionTags.has(action._tag);

/** The properties of a column list as a column, for the helper that diffs the columns of a table. */
const propertyColumn = (name: string, list: readonly unknown[] | undefined): DatabaseColumn =>
  ({ constraints: list ?? [], name }) as unknown as DatabaseColumn;

/**
 * The statements that turn the properties of the materialized view `before` into those of `after`
 * (ADR 0061 Decision 5.1): the table properties as `propertyChanges` writes them, the column
 * properties as `columnPropertyChanges` writes them, then the extensions. `gone` and `recreated`
 * are those of `propertyChanges`, about the indexes of the view.
 */
export const materializedChanges = (
  before: DatabaseView,
  after: DatabaseView,
  hooks: {
    readonly gone: (index: string) => boolean;
    readonly recreated: (index: string) => boolean;
  },
): MaterializedChanges => {
  const target = { name: after.name, schema: after.identity.schema ?? defaultNamespace };
  const options = (view: DatabaseView) => (isRecord(view.options) ? view.options : {});
  const found = propertyChanges(options(before), options(after), hooks);
  const alter = (action: AlterTablePropertyAction): readonly MaterializedStatement[] =>
    isViewProperty(action) ? [{ _tag: "AlterMaterializedView", actions: [action], ...target }] : [];
  const [was, now] = [viewColumnProperties(before), viewColumnProperties(after)];
  const columns = [...new Set([...Object.keys(was), ...Object.keys(now)])]
    .sort(compareCodePoints)
    .flatMap((column) =>
      columnPropertyChanges(
        propertyColumn(column, was[column]),
        propertyColumn(column, now[column]),
        false,
      ).map((action): MaterializedStatement => ({
        _tag: "AlterMaterializedView",
        actions: [action],
        ...target,
      })),
    );
  const [had, has] = [new Set(viewExtensions(before)), new Set(viewExtensions(after))];
  const extensions = [
    ...[...has].filter((name) => !had.has(name)).map((name) => [name, true] as const),
    ...[...had].filter((name) => !has.has(name)).map((name) => [name, false] as const),
  ].map(([extension, depends]): MaterializedStatement => ({
    _tag: "AlterMaterializedViewDependsOn",
    depends,
    extension,
    ...target,
  }));
  return {
    indexed: found.indexed.flatMap(alter),
    released: found.released.flatMap(alter),
    storage: [...found.storage.flatMap(alter), ...columns, ...extensions],
  };
};
