// How a changed routine is written (ADR 0061 Decisions 2.5 and 7.8): `ALTER FUNCTION | PROCEDURE`
// when only options that PostgreSQL changes in place differ, else `CREATE OR REPLACE` or a drop and
// a creation (`lower.ts`).
import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import { schemaValueEqual } from "@uncutsql/core";
import type { DatabaseFunction } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { AlterFunctionOption } from "../codecs/alter-function.ts";
import type { CommonFunctionOption } from "../codecs/create-function.ts";
import { defaultCost, defaultRows } from "../model/alter-function.ts";
import { functionSyntax, isAggregate } from "../model/functions.ts";
import { ownerOption } from "../model/identity.ts";

/** The definition keys of the options that `ALTER FUNCTION` and `ALTER PROCEDURE` change. */
const alterableKeys: readonly string[] = [
  "cost",
  "leakproof",
  "parallel",
  "rows",
  "security",
  "set",
  "strict",
  "support",
  "volatility",
];

/** The owner role a routine records, absent for the running role. */
export const routineOwner = (fn: DatabaseFunction): string | undefined => {
  const owner = fn.definition[ownerOption];
  return typeof owner === "string" ? owner : undefined;
};

/** `definition` without the keys of `omitted`, which a comparison leaves aside. */
const without = (fn: DatabaseFunction, omitted: readonly string[]) =>
  Object.fromEntries(Object.entries(fn.definition).filter(([key]) => !omitted.includes(key)));

/** The settings of a routine by name. */
const settingsOf = (fn: DatabaseFunction): Record<string, unknown> => {
  const stored = fn.definition["set"];
  return isRecord(stored) ? stored : {};
};

/**
 * The `ALTER` actions that turn `before` into `after`, or `undefined` when something else differs
 * (the body, the arguments, the result, the language, `WINDOW`) or PostgreSQL has no action for the
 * change (`SUPPORT` removed). An option back at its default is written as that default: `VOLATILE`,
 * `CALLED ON NULL INPUT`, `SECURITY INVOKER`, `PARALLEL UNSAFE`, `NOT LEAKPROOF`, the language's
 * `COST`, `ROWS 1000`. The owner is not an action: see {@link routineOwner}. The list is empty when
 * only the owner differs.
 */
export const alterActions = (
  before: DatabaseFunction,
  after: DatabaseFunction,
  declared: ReadonlySet<string>,
): Effect.Effect<readonly AlterFunctionOption[] | undefined, EncodeError> =>
  Effect.gen(function* () {
    if (isAggregate(after)) {
      // `ALTER AGGREGATE` changes the owner only: anything else is `CREATE OR REPLACE`.
      return schemaValueEqual(without(before, [ownerOption]), without(after, [ownerOption]))
        ? []
        : undefined;
    }
    const omitted = [ownerOption, ...alterableKeys];
    if (!schemaValueEqual(without(before, omitted), without(after, omitted))) {
      return undefined;
    }
    const changed = (key: string) =>
      !schemaValueEqual(before.definition[key] ?? null, after.definition[key] ?? null);
    if (before.definition["support"] !== undefined && after.definition["support"] === undefined) {
      return undefined;
    }
    const written = (yield* functionSyntax(after, declared)).options;
    const found = <Tag extends CommonFunctionOption["_tag"]>(tag: Tag) =>
      written.find(
        (option): option is Extract<CommonFunctionOption, { _tag: Tag }> => option._tag === tag,
      );
    const actions: AlterFunctionOption[] = [];
    if (changed("volatility")) {
      actions.push(found("Volatility") ?? { _tag: "Volatility", value: "VOLATILE" });
    }
    if (changed("strict")) {
      actions.push(found("Strictness") ?? { _tag: "Strictness", value: "CALLED ON NULL INPUT" });
    }
    if (changed("security")) {
      actions.push(found("Security") ?? { _tag: "Security", external: false, value: "INVOKER" });
    }
    if (changed("leakproof")) {
      actions.push(found("Leakproof") ?? { _tag: "Leakproof", value: false });
    }
    if (changed("parallel")) {
      actions.push(found("Parallel") ?? { _tag: "Parallel", value: "UNSAFE" });
    }
    if (changed("cost")) {
      actions.push(
        found("Cost") ?? { _tag: "Cost", value: defaultCost(after.definition["language"]) },
      );
    }
    if (changed("rows")) {
      actions.push(found("Rows") ?? { _tag: "Rows", value: defaultRows });
    }
    if (changed("support")) {
      actions.push(found("Support")!);
    }
    if (changed("set")) {
      const was = settingsOf(before);
      const now = settingsOf(after);
      if (Object.keys(now).length === 0) {
        actions.push({ _tag: "ResetAll" });
      } else {
        for (const name of Object.keys(was)) {
          if (!(name in now)) {
            actions.push({ _tag: "Reset", name });
          }
        }
        for (const [name, value] of Object.entries(now)) {
          if (!schemaValueEqual((was[name] ?? null) as never, value as never)) {
            actions.push(
              ...written.filter(
                (
                  option,
                ): option is Extract<CommonFunctionOption, { _tag: "Set" | "SetFromCurrent" }> =>
                  (option._tag === "Set" || option._tag === "SetFromCurrent") &&
                  option.name === name,
              ),
            );
          }
        }
      }
    }
    return actions;
  });
