import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { ruleKey, tableKey } from "@uncutsql/core";
import type { DatabaseRule, DatabaseSchema, SchemaValue, TableIdentity } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { AlterTable, AlterTableSetRule } from "../codecs/alter-table.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type { CreateRule, RuleAction, RuleEvent } from "../codecs/rule.ts";
import { rewriteRelation } from "./column-uses.ts";
import type { RelationChange } from "./column-uses.ts";
import { dataTypeLabel } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import type { ColumnsOf, Entry } from "./scopes.ts";
import { enabledKey, firesIn, isTriggerState, triggerStateOf } from "./trigger-states.ts";
import type { ReplicationRole, TriggerState } from "./trigger-states.ts";
import { queryRelations } from "./views.ts";

/*
 * Rules of ADR 0061 Decision 11. A rule's name is unique on its target, so the model identity is
 * `{ schema: target.schema, name }`. `definition` keys: `event` (`insert`, `update`, `delete`),
 * `instead: true` (absent for `ALSO`), `where` (absent without a condition), `actions` (in written
 * order, `[]` for `NOTHING`) and `enabled` (`disabled`, `replica` or `always`; absent for
 * `origin`). The `"_RETURN"` rule of a view is the view's query and is never listed.
 */

/** The name PostgreSQL gives the `ON SELECT` rule of a view. */
export const viewRuleName = "_RETURN";

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/** The rule with the state a mode gives; `ENABLE` is the default `origin`, not kept. */
export const ruleStateOfMode = (mode: AlterTableSetRule["mode"]): TriggerState | undefined =>
  mode === "ENABLE"
    ? undefined
    : mode === "DISABLE"
      ? "disabled"
      : mode === "REPLICA"
        ? "replica"
        : "always";

export const modeOfRuleState = (state: TriggerState | undefined): AlterTableSetRule["mode"] =>
  state === undefined
    ? "ENABLE"
    : state === "disabled"
      ? "DISABLE"
      : state === "replica"
        ? "REPLICA"
        : "ALWAYS";

/** The rules `gone` relations had, taken out of `rules`. */
export const dropRulesOn = <T extends { readonly target: TableIdentity }>(
  rules: Map<string, T> | undefined,
  gone: ReadonlySet<string>,
): void => {
  for (const [id, rule] of rules ?? []) {
    if (gone.has(tableKey(rule.target))) {
      rules!.delete(id);
    }
  }
};

/** The rules of the relation `key`, which now has the identity `next`. */
export const retargetRules = <
  T extends {
    readonly identity: TableIdentity;
    readonly name: string;
    readonly target: TableIdentity;
  },
>(
  rules: Map<string, T> | undefined,
  key: string,
  next: TableIdentity,
  keyOf: (item: T) => string = ruleKey,
): void => {
  if (rules === undefined) {
    return;
  }
  const moved = [...rules].map(([id, rule]): readonly [string, T] => {
    if (tableKey(rule.target) !== key) {
      return [id, rule];
    }
    const target = { ...rule.target, name: next.name, schema: next.schema! };
    const item = { ...rule, identity: { ...rule.identity, schema: next.schema! }, target };
    return [keyOf(item), item];
  });
  rules.clear();
  moved.forEach(([id, rule]) => rules.set(id, rule));
};

/** What a rule reads: its condition and its actions, as the model holds them resolved. */
export const ruleParts = (rule: DatabaseRule): readonly unknown[] => {
  const definition = rule.definition as Readonly<Record<string, unknown>>;
  return [definition["where"], definition["actions"]];
};

/**
 * The relations a rule reads or writes, qualified (ADR 0061 Decision 11.1): PostgreSQL records a
 * dependency on each. The relation the rule is on is not counted, nor are `OLD` and `NEW`.
 */
export const ruleRelations = (
  rule: DatabaseRule,
): readonly { readonly name: string; readonly schema: string }[] =>
  queryRelations(ruleParts(rule)).filter(
    (relation) => tableKey(relation) !== tableKey(rule.target),
  );

/**
 * The rule with `change` applied to what it reads, as the view queries are rewritten: a renamed or
 * moved relation, or a renamed column, of the relation it is on included (`OLD` and `NEW`). `used`
 * says whether it reads the changed column. The condition of an `INSERT` rule sees `NEW` only, and
 * that of a `DELETE` rule `OLD` only, which bare column names reach.
 */
export const rewriteRule = (
  rule: DatabaseRule,
  change: RelationChange,
  read: ColumnsOf,
): { readonly rule: DatabaseRule; readonly unsupported?: string; readonly used: boolean } => {
  const definition = rule.definition as Readonly<Record<string, SchemaValue>>;
  const columns = read(rule.target.schema!, rule.target.name);
  const rows = (names: readonly string[]): readonly Entry[] =>
    names.map((name) => ({ columns, name, relation: tableKey(rule.target) }));
  const event = definition["event"];
  const where =
    definition["where"] === undefined
      ? undefined
      : rewriteRelation(
          definition["where"],
          change,
          read,
          rows(event === "insert" ? ["new"] : event === "delete" ? ["old"] : ["old", "new"]),
        );
  const actions = rewriteRelation(definition["actions"], change, read, rows(["old", "new"]));
  const unsupported = where?.unsupported ?? actions.unsupported;
  return {
    rule:
      (where === undefined || where.node === definition["where"]) &&
      actions.node === definition["actions"]
        ? rule
        : {
            ...rule,
            definition: {
              ...definition,
              ...(where === undefined ? {} : { where: where.node }),
              actions: actions.node as SchemaValue,
            },
          },
    ...(unsupported === undefined ? {} : { unsupported }),
    used: (where?.used ?? false) || actions.used,
  };
};

/** Rules by target, then name. */
export const byRule = (left: DatabaseRule, right: DatabaseRule): number => {
  const a = tableKey(left.target);
  const b = tableKey(right.target);
  return a < b ? -1 : a > b ? 1 : left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
};

/** The rule with its state set. */
export const withRuleState = (
  rule: DatabaseRule,
  state: TriggerState | undefined,
): DatabaseRule => {
  const { [enabledKey]: _removed, ...rest } = rule.definition as Readonly<Record<string, never>>;
  return { ...rule, definition: state === undefined ? rest : { ...rest, [enabledKey]: state } };
};

/** The state of a rule, absent for `origin`. */
export const ruleState = (rule: DatabaseRule): TriggerState | undefined => triggerStateOf(rule);

/** The definition of a rule, as `ruleDefinition` writes it. */
export const ruleDefinitionOf = (rule: DatabaseRule) =>
  rule.definition as unknown as {
    readonly actions: readonly unknown[];
    readonly event: string;
    readonly instead?: true;
    readonly where?: Expression;
  };

/** The rules of the structure, and the replication role they fire in. */
interface RuleState {
  readonly replicationRole?: ReplicationRole | undefined;
  readonly rules?: ReadonlyMap<string, DatabaseRule> | undefined;
}

/**
 * The rules that fire for `event` on a relation, in name order (ADR 0061 Decision 11.3), by their
 * state and the replication role at the statement.
 */
export const firingRules = (
  { replicationRole, rules }: RuleState,
  identity: TableIdentity,
  event: string,
): readonly DatabaseRule[] =>
  [...(rules?.values() ?? [])]
    .filter(
      (rule) =>
        tableKey(rule.target) === tableKey(identity) &&
        ruleDefinitionOf(rule).event === event &&
        firesIn(ruleState(rule), replicationRole),
    )
    .toSorted((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

/** The rules of every event on a relation that fire, as `matchLocks` takes them for a `MERGE`. */
export const firingRulesOfAnyEvent = (
  { replicationRole, rules }: RuleState,
  identity: TableIdentity,
): readonly DatabaseRule[] =>
  [...(rules?.values() ?? [])].filter(
    (rule) =>
      tableKey(rule.target) === tableKey(identity) && firesIn(ruleState(rule), replicationRole),
  );

/** Whether the relation has a rule for `event`, in any state (`hasUpdate` of `matchLocks`). */
export const hasRuleFor = (
  rules: ReadonlyMap<string, DatabaseRule> | undefined,
  identity: TableIdentity,
  event: string,
): boolean =>
  [...(rules?.values() ?? [])].some(
    (rule) =>
      tableKey(rule.target) === tableKey(identity) && ruleDefinitionOf(rule).event === event,
  );

/**
 * Whether a firing `INSTEAD` rule applies to `event` on the relation: an unconditional one, or with
 * `conditional` one with a condition.
 */
export const insteadRule = (
  state: RuleState,
  identity: TableIdentity,
  event: string,
  conditional = false,
): boolean =>
  firingRules(state, identity, event).some(
    (rule) =>
      ruleDefinitionOf(rule).instead === true &&
      (ruleDefinitionOf(rule).where !== undefined) === conditional,
  );

const rowTags = new Set(["AllColumns", "ColumnReference", "WholeRowReference"]);

/**
 * Whether `node` reads the `OLD` or `NEW` row of the rule. The `RETURNING` of an action has its own
 * `old` and `new`, so it is not looked into.
 */
export const readsRow = (node: unknown, row: "new" | "old"): boolean => {
  if (Array.isArray(node)) {
    return node.some((item) => readsRow(item, row));
  }
  if (!isRecord(node)) {
    return false;
  }
  if (
    rowTags.has(node["_tag"] as string) &&
    node["table"] === row &&
    node["schema"] === undefined
  ) {
    return true;
  }
  return Object.entries(node).some(([key, value]) => key !== "returning" && readsRow(value, row));
};

/** One typed column of a list a rule is checked against. */
export interface ListColumn {
  readonly name: string;
  readonly type: DataType | "untyped";
}

/**
 * `checkRuleResultList` (`rewriteDefine.c`): why `got` does not fit the columns `expected` of the
 * relation, in PostgreSQL's order and words. `select` is the `ON SELECT` case, which also matches
 * names; otherwise the list is a `RETURNING`. An untyped column is not compared.
 */
export const ruleListRefusal = (
  expected: readonly ListColumn[],
  got: readonly ListColumn[],
  select: boolean,
): string | undefined => {
  const list = select ? "SELECT rule's target list" : "RETURNING list";
  const entry = select ? "SELECT rule's target entry" : "RETURNING list's entry";
  for (const [at, column] of got.entries()) {
    const want = expected[at];
    if (want === undefined) {
      return `${list} has too many entries`;
    }
    if (select && want.name !== column.name) {
      return `${entry} ${at + 1} has different column name from column ${JSON.stringify(want.name)}`;
    }
    if (want.type === "untyped" || column.type === "untyped") {
      continue;
    }
    const same = (type: DataType): DataType => {
      const { modifiers: _modifiers, ...rest } = type;
      return rest;
    };
    if (dataTypeLabel(same(want.type)) !== dataTypeLabel(same(column.type))) {
      return `${entry} ${at + 1} has different type from column ${JSON.stringify(want.name)}`;
    }
    if (dataTypeLabel(want.type) !== dataTypeLabel(column.type)) {
      return `${entry} ${at + 1} has different size from column ${JSON.stringify(want.name)}`;
    }
  }
  return got.length < expected.length ? `${list} has too few entries` : undefined;
};

const ruleKeys = new Set(["actions", "enabled", "event", "instead", "where"]);
const events = new Set<string>(["delete", "insert", "update"]);

/** The `CREATE RULE` of a rule of the model; the encoder judges what it names. */
const ruleSyntax = (rule: DatabaseRule): Effect.Effect<CreateRule, EncodeError> =>
  Effect.gen(function* () {
    const definition: unknown = rule.definition;
    if (
      !isRecord(rule) ||
      !isRecord(definition) ||
      !isRecord(rule.target) ||
      typeof rule.target.schema !== "string" ||
      typeof rule.name !== "string"
    ) {
      return yield* refuse("Database model contains malformed rules");
    }
    const label = `Rule ${rule.name} on ${rule.target.name}`;
    if (Object.keys(definition).some((key) => !ruleKeys.has(key))) {
      return yield* refuse(`${label} has a definition key PostgreSQL does not write`);
    }
    const event = definition["event"];
    if (typeof event !== "string" || !events.has(event)) {
      return yield* refuse(`${label} has an event PostgreSQL does not write`);
    }
    if (definition["instead"] !== undefined && definition["instead"] !== true) {
      return yield* refuse(`${label} has an instead flag other than true`);
    }
    const actions = definition["actions"];
    if (!Array.isArray(actions)) {
      return yield* refuse(`${label} has no action list`);
    }
    if (definition[enabledKey] !== undefined && !isTriggerState(definition[enabledKey])) {
      return yield* refuse(`${label} has an unknown state`);
    }
    return {
      _tag: "CreateRule",
      actions: actions as unknown as readonly RuleAction[],
      event: event.toUpperCase() as RuleEvent,
      instead: definition["instead"] === true,
      name: rule.name,
      orReplace: false,
      schema: rule.target.schema,
      table: rule.target.name,
      ...(definition["where"] === undefined
        ? {}
        : { where: definition["where"] as unknown as Expression }),
    };
  });

/**
 * The statements of the rules of a model, in rule order: each `CREATE RULE`, then the
 * `ALTER TABLE … ENABLE | DISABLE RULE` of the rules not in `origin` mode.
 */
export const ruleStatements = (
  model: DatabaseSchema,
): Effect.Effect<readonly (AlterTable | CreateRule)[], EncodeError> =>
  Effect.gen(function* () {
    const rules: unknown = model.rules;
    if (rules !== undefined && !Array.isArray(rules)) {
      return yield* refuse("Database model contains malformed rules");
    }
    const ordered = [...(model.rules ?? [])].sort(byRule);
    const created = yield* Effect.forEach(ordered, ruleSyntax);
    const states = ordered.flatMap((rule): readonly AlterTable[] => {
      const state = ruleState(rule);
      return state === undefined
        ? []
        : [
            {
              _tag: "AlterTable",
              actions: [{ _tag: "SetRule", mode: modeOfRuleState(state), name: rule.name }],
              schema: rule.target.schema!,
              table: rule.target.name,
            },
          ];
    });
    return [...created, ...states];
  });

/** The `definition` of a rule from what the statement read, `where` and actions resolved. */
export const ruleDefinition = (
  statement: Pick<CreateRule, "event" | "instead">,
  parts: {
    readonly actions: readonly unknown[];
    readonly enabled?: TriggerState | undefined;
    readonly where?: unknown;
  },
): Record<string, SchemaValue> => ({
  event: statement.event.toLowerCase(),
  ...(statement.instead ? { instead: true } : {}),
  ...(parts.where === undefined ? {} : { where: parts.where as SchemaValue }),
  actions: parts.actions as SchemaValue[],
  ...(parts.enabled === undefined ? {} : { [enabledKey]: parts.enabled }),
});
