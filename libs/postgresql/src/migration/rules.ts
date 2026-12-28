// Rules in a migration (ADR 0061 Decision 2.5). A rule is dropped before anything it reads, writes
// or is on goes or changes (phase 2c, with the triggers) and written after everything it names
// exists in its final form (phase 12a, after the triggers): see "Rules in a migration" in
// `libs/postgresql/DEVELOPMENT.md`.

import { ruleKey, schemaValueEqual } from "@uncutsql/core";
import type { DatabaseRule, DatabaseSchema, MigrationProcedure } from "@uncutsql/core";

import type { Statement } from "../codecs/schema.ts";
import { modeOfRuleState, ruleRelations, ruleState, withRuleState } from "../model/rules.ts";
import { resolvedTableKey } from "./names.ts";
import type { MigrationOperation } from "./plan.ts";

/** How the after model's rule is written. */
type Mode = "create" | "replace" | "state";

const keyOf = (rule: DatabaseRule): string => ruleKey(rule);

/** The statements of the rules: `drops` in phase 2c, `writes` after the triggers. */
export const ruleOperations = ({
  after,
  before,
  blocked,
  changed,
  gone,
  procedures,
  renamedBefore,
  statements,
}: {
  readonly after: DatabaseSchema;
  readonly before: DatabaseSchema;
  /** `ruleKey`s of the before rules that call a function this migration drops or recreates. */
  readonly blocked: ReadonlySet<string>;
  /** Before relations (resolved keys) that are dropped, created again or changed in a way that rebuilds what reads them. */
  readonly changed: ReadonlySet<string>;
  /** Before relations (resolved keys) whose drop takes the rules on them. */
  readonly gone: ReadonlySet<string>;
  readonly procedures: readonly MigrationProcedure[];
  /** The before model after the table renames, rule by rule as `before`. */
  readonly renamedBefore: DatabaseSchema;
  /** The statements of the after model, with the rules' in order. */
  readonly statements: readonly Statement[];
}): {
  readonly drops: readonly MigrationOperation[];
  /** `ruleKey`s of the before rules the migration drops, explicitly or with their relation. */
  readonly released: ReadonlySet<string>;
  readonly writes: readonly MigrationOperation[];
} => {
  const removed = new Set<string>();
  for (const procedure of procedures) {
    if (procedure._tag === "DropRule") {
      removed.add(keyOf(procedure.rule));
    }
  }
  const replaced = new Map<string, DatabaseRule>();
  const created = new Set<string>();
  for (const procedure of procedures) {
    if (procedure._tag === "ReplaceRule") {
      replaced.set(keyOf(procedure.before), procedure.after);
    } else if (procedure._tag === "CreateRule") {
      created.add(keyOf(procedure.rule));
    }
  }
  const drops: MigrationOperation[] = [];
  const released = new Set<string>();
  /** After `ruleKey` → how it is written and the state it starts from. */
  const modes = new Map<
    string,
    { readonly mode: Mode; readonly state: DatabaseRule | undefined }
  >();
  for (const key of created) {
    modes.set(key, { mode: "create", state: undefined });
  }
  const afterRules = new Map((after.rules ?? []).map((rule) => [keyOf(rule), rule]));
  for (const [index, rule] of (before.rules ?? []).entries()) {
    const key = keyOf(rule);
    const next = replaced.get(key) ?? (renamedBefore.rules ?? [])[index];
    const target = resolvedTableKey(rule.target);
    const implicit = gone.has(target);
    const drop = (): void => {
      released.add(key);
      if (!implicit) {
        drops.push({
          _tag: "DropRule",
          name: rule.name,
          table: { name: rule.target.name, schema: rule.target.schema! },
        });
      }
    };
    if (removed.has(key)) {
      drop();
      continue;
    }
    const wanted = next === undefined ? undefined : afterRules.get(keyOf(next));
    if (wanted === undefined) {
      continue;
    }
    const disturbed =
      blocked.has(key) ||
      changed.has(target) ||
      ruleRelations(rule).some((relation) => changed.has(resolvedTableKey(relation)));
    if (disturbed) {
      drop();
      modes.set(keyOf(wanted), { mode: "create", state: undefined });
    } else if (
      !schemaValueEqual(
        withRuleState(rule, undefined).definition,
        withRuleState(wanted, undefined).definition,
      )
    ) {
      modes.set(keyOf(wanted), { mode: "replace", state: rule });
    } else if (ruleState(rule) !== ruleState(wanted)) {
      modes.set(keyOf(wanted), { mode: "state", state: rule });
    }
  }
  const writes: MigrationOperation[] = [];
  for (const statement of statements) {
    if (statement._tag !== "CreateRule") {
      continue;
    }
    const target = { name: statement.table, schema: statement.schema! };
    const wanted = afterRules.get(ruleKey({ name: statement.name, target }));
    const how = wanted === undefined ? undefined : modes.get(keyOf(wanted));
    if (wanted === undefined || how === undefined) {
      continue;
    }
    if (how.mode !== "state") {
      writes.push({
        _tag: "CreateRule",
        definition: how.mode === "replace" ? { ...statement, orReplace: true } : statement,
      });
    }
    // `OR REPLACE` keeps the state of the rule it replaces; a new rule starts enabled.
    const was = how.state === undefined ? undefined : ruleState(how.state);
    const now = ruleState(wanted);
    if (was !== now) {
      writes.push({
        _tag: "AlterTable",
        action: { _tag: "SetRule", mode: modeOfRuleState(now), name: statement.name },
        table: target,
      });
    }
  }
  return { drops, released, writes };
};
