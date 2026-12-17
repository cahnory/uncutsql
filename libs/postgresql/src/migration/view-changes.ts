import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import type { DatabaseSchema, DatabaseView, SchemaValue } from "@uncutsql/core";
import { schemaValueEqual } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { AlterView } from "../codecs/alter-view.ts";
import type { StorageParameter } from "../codecs/create-table/types.ts";
import type { CreateView } from "../codecs/create-view.ts";
import type { Query } from "../codecs/query/types.ts";
import { defaultNamespace, ownerOption } from "../model/identity.ts";
import { queryResultTypes } from "../model/query-result-types.ts";
import {
  checkOptionKey,
  columnDefaultsKey,
  dropViewDefault,
  isMaterialized,
  replaceViewRefusal,
  setViewDefault,
  setViewOwner,
  viewDefaults,
  viewOptionKeys,
  viewOwner,
  viewSyntax,
} from "../model/views.ts";
import type { ViewColumn } from "../model/views.ts";

/** What PostgreSQL changes in place of a view (ADR 0061 Decision 3): no drop, no dependents. */
export interface ViewInPlace {
  /** The statements after the replace, if any. */
  readonly alters: readonly AlterView[];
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
      ([key]) => !viewOptionKeys.has(key) && key !== columnDefaultsKey && key !== ownerOption,
    ),
  ) as Record<string, SchemaValue>;

/**
 * How a view that is in both models becomes the one of `after` without dropping it, or `undefined`
 * when PostgreSQL cannot: a materialized view, a query whose columns break the rules of `CREATE OR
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
      isMaterialized(before) ||
      isMaterialized(after) ||
      !schemaValueEqual(otherOptions(before), otherOptions(after))
    ) {
      return undefined;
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
