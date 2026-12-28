import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseSchema,
  DatabaseTable,
  DatabaseTrigger,
  DatabaseView,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { AlterTriggerDependsOn } from "../codecs/alter-trigger.ts";
import type {
  CreateTrigger,
  TriggerArgument,
  TriggerEvent,
  TriggerTiming,
} from "../codecs/create-trigger.ts";
import { subqueryTags } from "../codecs/expression/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { builtinAggregateNames, builtinTriggerFunctions } from "./builtin-functions.ts";
import { resolveCalls, resolveTriggerFunction } from "./function-calls.ts";
import type { CallProblem, CallScope } from "./function-calls.ts";
import { defaultNamespace, maxNameBytes, nameTooLong, relationIdentity } from "./identity.ts";
import { dependsOnOption } from "./indexes.ts";
import { foreignKeySides, foreignKeysOf } from "./partition-foreign-keys.ts";
import { isTriggerClone } from "./partition-trigger-clones.ts";
import { valuesColumns } from "./query-nodes.ts";
import {
  actionTriggersKey,
  checkTriggersKey,
  hasRecheckTrigger,
  isForeignKeyConstraint,
  isTriggerState,
  mapTableConstraints,
  recheckTriggerKey,
  withConstraintState,
} from "./trigger-states.ts";
import type { TriggerState } from "./trigger-states.ts";

/*
 * Triggers of ADR 0027 Decisions 2 and 3. A trigger's name is unique on its target, so the model
 * identity is `{ schema: target.schema, name }` with `scope: "target"`. `definition` omits
 * PostgreSQL's defaults.
 */

type Record_ = Readonly<Record<string, unknown>>;

const eventOrder = ["insert", "delete", "update", "truncate"] as const;

const timings = { AFTER: "after", BEFORE: "before", "INSTEAD OF": "instead of" } as const;

/** The columns every table has; a view has none. */
const systemColumns: ReadonlySet<string> = new Set([
  "cmax",
  "cmin",
  "ctid",
  "tableoid",
  "xmax",
  "xmin",
]);

/** The stored text of an argument: an integer is printed, a word is folded (P1, P2). */
const argumentText = ({ kind, value }: TriggerArgument): string =>
  // PostgreSQL reads an integer that fits 32 bits as a number and prints it again.
  kind === "number" && /^\d+$/.test(value) && BigInt(value) <= 2147483647n
    ? String(BigInt(value))
    : value;

/**
 * The output column names of a view, or `undefined` when one is not stated by the declaration: a
 * `*`, or an unlabelled expression other than a column reference.
 */
export const viewColumns = (view: DatabaseView): ReadonlySet<string> | undefined => {
  let body: unknown = (view.query as Record_ | null)?.["body"];
  while (isRecord(body) && body["_tag"] === "CompoundSelect") {
    const left: unknown = body["left"];
    body = isRecord(left) && left["_tag"] === "Query" ? left["body"] : left;
  }
  if (isRecord(body) && body["_tag"] === "ValuesBody") {
    return new Set(valuesColumns(body).map((name, at) => view.columns?.[at] ?? name));
  }
  const items = isRecord(body) ? body["columns"] : undefined;
  if (!Array.isArray(items)) {
    return undefined;
  }
  const names: string[] = [];
  for (const [index, item] of (items as Record_[]).entries()) {
    const listed = view.columns?.[index];
    const expression = item["expression"];
    const name =
      listed ??
      (typeof item["label"] === "string"
        ? item["label"]
        : isRecord(expression) && expression["_tag"] === "ColumnReference"
          ? (expression["column"] as string)
          : undefined);
    if (item["_tag"] !== "ExpressionColumn" || name === undefined) {
      return undefined;
    }
    names.push(name);
  }
  return new Set(names);
};

const rowNames: ReadonlySet<string> = new Set(["new", "old"]);

/**
 * The nodes under a `WHEN` condition that PostgreSQL refuses there, its column references, and its
 * whole-row references: `OLD.*`, `NEW.*` and the bare `OLD` and `NEW` (ADR 0061 Decision 10.1).
 */
const inspectCondition = (condition: unknown) => {
  const columns: Record_[] = [];
  const rows: Record_[] = [];
  let aggregate = false;
  let subquery = false;
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (isRecord(value)) {
      const tag = value["_tag"];
      if (tag === "WholeRowReference") {
        rows.push(value);
      } else if (
        tag === "ColumnReference" &&
        value["table"] === undefined &&
        rowNames.has(value["column"] as string)
      ) {
        rows.push({ table: value["column"] });
      } else if (tag === "ColumnReference") {
        columns.push(value);
      } else if (typeof tag === "string" && subqueryTags.has(tag as never)) {
        subquery = true;
        return;
      } else if (
        tag === "FunctionCall" &&
        (value["schema"] === undefined || value["schema"] === "pg_catalog") &&
        builtinAggregateNames().has(value["name"] as string)
      ) {
        aggregate = true;
      }
      Object.values(value).forEach(visit);
    }
  };
  visit(condition);
  return { aggregate, columns, rows, subquery };
};

/** The relation a trigger is on, as the statements read so far declare it. */
export type TriggerRelation =
  | { readonly kind: "table"; readonly table: DatabaseTable }
  | { readonly kind: "view"; readonly view: DatabaseView };

export interface TriggerModel {
  /** `column` is the column a problem is at. */
  readonly problems: readonly (CallProblem & { readonly column?: string })[];
  readonly trigger: DatabaseTrigger;
}

/** The model of a `CREATE TRIGGER` on `relation`, with PostgreSQL's creation rules. */
export const triggerModel = (
  statement: CreateTrigger,
  relation: TriggerRelation,
  scope: CallScope,
): TriggerModel => {
  const target = relationIdentity(statement.schema, statement.table);
  const targetLabel = `${target.schema}.${target.name}`;
  const label = `trigger ${statement.name} on ${targetLabel}`;
  const problems: (CallProblem & { column?: string })[] = [];
  const report = (code: string, message: string, column?: string) => {
    problems.push({
      code,
      message: `Trigger ${statement.name} on ${targetLabel}: ${message}`,
      ...(column === undefined ? {} : { column }),
    });
  };
  const invalid = (reason: string, column?: string) => report("InvalidTrigger", reason, column);
  for (const name of [
    statement.name,
    statement.schema,
    statement.table,
    statement.function.schema,
    statement.function.name,
    statement.from?.schema,
    statement.from?.name,
    ...(statement.referencing ?? []).map((item) => item.name),
  ]) {
    if (name !== undefined && nameTooLong(name)) {
      report(
        "NameTooLong",
        `name ${JSON.stringify(name)} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
      );
    }
  }
  const view = relation.kind === "view";
  const row = statement.forEach?.level === "ROW";
  const insteadOf = statement.timing === "INSTEAD OF";
  const events = eventOrder.filter((event) =>
    statement.events.some((item) => item.kind.toLowerCase() === event),
  );
  const updateOf = statement.events.flatMap((item) =>
    item.kind === "UPDATE" && item.columns !== undefined ? item.columns : [],
  );
  const columns =
    relation.kind === "table"
      ? new Set(relation.table.columns.map((column) => column.name))
      : viewColumns(relation.view);
  const requireColumn = (column: string) => {
    if (columns !== undefined && !columns.has(column)) {
      report("UndeclaredColumn", `${targetLabel} does not declare column ${column}`, column);
    }
  };

  if (events.includes("truncate") && row) {
    invalid("TRUNCATE triggers cannot be FOR EACH ROW");
  }
  if (insteadOf) {
    if (!view) {
      invalid(`${targetLabel} is a table, and tables cannot have INSTEAD OF triggers`);
    }
    if (!row) {
      invalid("INSTEAD OF triggers must be FOR EACH ROW");
    }
    if (updateOf.length) {
      invalid("INSTEAD OF triggers cannot have column lists");
    }
    if (statement.when !== undefined) {
      invalid("INSTEAD OF triggers cannot have WHEN conditions");
    }
  } else if (view && row) {
    invalid("views cannot have row-level BEFORE or AFTER triggers");
  }
  if (view && events.includes("truncate")) {
    invalid("views cannot have TRUNCATE triggers");
  }
  updateOf.forEach(requireColumn);

  const transitions = statement.referencing ?? [];
  if (transitions.length) {
    if (view) {
      invalid("triggers on views cannot have transition tables");
    }
    if (statement.timing !== "AFTER") {
      invalid("a transition table can only be specified for an AFTER trigger");
    }
    if (events.length > 1) {
      invalid("transition tables cannot be specified for triggers with more than one event");
    }
    if (updateOf.length) {
      invalid("transition tables cannot be specified for triggers with column lists");
    }
    for (const item of transitions) {
      const allowed = item.kind === "OLD" ? ["delete", "update"] : ["insert", "update"];
      if (!events.some((event) => allowed.includes(event))) {
        invalid(
          `${item.kind} TABLE can only be specified for ${item.kind === "OLD" ? "a DELETE or UPDATE" : "an INSERT or UPDATE"} trigger`,
        );
      }
    }
    if (transitions.length === 2 && transitions[0]!.name === transitions[1]!.name) {
      invalid("OLD TABLE name and NEW TABLE name cannot be the same");
    }
  }

  let when: Expression | undefined;
  if (statement.when !== undefined) {
    const resolved = resolveCalls(
      statement.when,
      "trigger condition",
      `the WHEN condition of ${label}`,
      scope,
    );
    problems.push(...resolved.problems);
    when = resolved.node;
    const found = inspectCondition(when);
    if (found.subquery) {
      invalid("a subquery cannot be used in WHEN");
    }
    if (found.aggregate) {
      invalid("aggregate functions are not allowed in WHEN");
    }
    if ((found.columns.length || found.rows.length) && !row) {
      invalid("the WHEN condition of a statement trigger cannot reference column values");
    }
    for (const reference of found.rows) {
      const qualifier = reference["table"] as string;
      if (
        reference["schema"] !== undefined ||
        reference["database"] !== undefined ||
        !rowNames.has(qualifier)
      ) {
        invalid(`WHEN can only reference columns as OLD.column or NEW.column, not ${qualifier}.*`);
        continue;
      }
      if (qualifier === "old" && events.includes("insert")) {
        invalid("the WHEN condition of an INSERT trigger cannot reference OLD values");
      }
      if (qualifier === "new" && events.includes("delete")) {
        invalid("the WHEN condition of a DELETE trigger cannot reference NEW values");
      }
      if (
        qualifier === "new" &&
        statement.timing === "BEFORE" &&
        relation.kind === "table" &&
        relation.table.columns.some((item) =>
          item.constraints.some((constraint) => constraint.kind === "Generated"),
        )
      ) {
        invalid("the WHEN condition of a BEFORE trigger cannot reference NEW generated columns");
      }
    }
    for (const reference of found.columns) {
      const column = reference["column"] as string;
      const qualifier = reference["table"];
      if (reference["schema"] !== undefined || (qualifier !== "old" && qualifier !== "new")) {
        invalid(`WHEN can only reference columns as OLD.column or NEW.column, not ${column}`);
        continue;
      }
      if (qualifier === "old" && events.includes("insert")) {
        invalid("the WHEN condition of an INSERT trigger cannot reference OLD values", column);
      }
      if (qualifier === "new" && events.includes("delete")) {
        invalid("the WHEN condition of a DELETE trigger cannot reference NEW values", column);
      }
      if (relation.kind === "table" && systemColumns.has(column)) {
        if (qualifier === "new" && statement.timing === "BEFORE") {
          invalid(`the WHEN condition of a BEFORE trigger cannot reference NEW system columns`);
        }
        continue;
      }
      requireColumn(column);
      if (
        qualifier === "new" &&
        statement.timing === "BEFORE" &&
        relation.kind === "table" &&
        relation.table.columns.some(
          (item) =>
            item.name === column &&
            item.constraints.some((constraint) => constraint.kind === "Generated"),
        )
      ) {
        invalid(
          `the WHEN condition of a BEFORE trigger cannot reference NEW.${column}, a generated column`,
          column,
        );
      }
    }
  }

  const called = resolveTriggerFunction(statement.function, label, scope);
  problems.push(...called.problems);

  const deferrable =
    statement.deferral?.deferrable === true || statement.deferral?.initially === "DEFERRED";
  const definition: Record<string, SchemaValue> = {
    events: [...events],
    timing: timings[statement.timing],
    ...(updateOf.length ? { columns: updateOf } : {}),
    ...(row ? { level: "row" } : {}),
    ...(when === undefined ? {} : { when: when as unknown as SchemaValue }),
  };
  for (const [kind, key] of [
    ["OLD", "oldTable"],
    ["NEW", "newTable"],
  ] as const) {
    const item = transitions.find((transition) => transition.kind === kind);
    if (item !== undefined) {
      definition[key] = item.name;
    }
  }
  definition["function"] = called.function;
  if (statement.arguments.length) {
    definition["arguments"] = statement.arguments.map(argumentText);
  }
  if (statement.constraint) {
    const from =
      statement.from === undefined
        ? undefined
        : relationIdentity(statement.from.schema, statement.from.name);
    definition["constraint"] = {
      ...(deferrable ? { deferrable: true } : {}),
      ...(statement.deferral?.initially === "DEFERRED" ? { initiallyDeferred: true } : {}),
      ...(from === undefined ? {} : { from: { name: from.name, schema: from.schema! } }),
    };
  }
  return {
    problems,
    trigger: {
      definition,
      identity: { name: statement.name, schema: target.schema! },
      name: statement.name,
      scope: "target",
      target,
    },
  };
};

// From the model back to the AST.

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const definitionKeys = new Set([
  dependsOnOption,
  "arguments",
  "columns",
  "constraint",
  "enabled",
  "events",
  "function",
  "level",
  "newTable",
  "oldTable",
  "timing",
  "when",
]);

const isTextList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * The `CREATE TRIGGER` statement of a trigger in pg_dump's shape; its `enabled` state is written
 * by an `ALTER TABLE` statement of its own (`stateStatements`). `declaredInPublic` holds the
 * function names `public` declares: a built-in function of such a name is written
 * `pg_catalog.f`. The caller checks that the written statements map back to the model.
 */
const triggerSyntax = (
  trigger: DatabaseTrigger,
  declaredInPublic: ReadonlySet<string>,
): Effect.Effect<CreateTrigger, EncodeError> =>
  Effect.gen(function* () {
    const identity: unknown = trigger.identity;
    const target: unknown = trigger.target;
    if (
      !isRecord(identity) ||
      !isRecord(target) ||
      identity["catalog"] !== undefined ||
      target["catalog"] !== undefined ||
      typeof target["schema"] !== "string" ||
      typeof target["name"] !== "string" ||
      identity["schema"] !== target["schema"] ||
      identity["name"] !== trigger.name ||
      typeof trigger.name !== "string" ||
      trigger.scope !== "target"
    ) {
      return yield* refuse(
        'Database model contains a trigger identity unsupported by PostgreSQL: scope "target", no catalog, the schema of the target and a name equal to the trigger name',
      );
    }
    const label = `Trigger ${trigger.name} on ${target["schema"]}.${target["name"]}`;
    const definition: unknown = trigger.definition;
    if (!isRecord(definition)) {
      return yield* refuse(`${label} has a malformed definition`);
    }
    const unknown = Object.keys(definition).filter((key) => !definitionKeys.has(key));
    if (unknown.length) {
      return yield* refuse(
        `${label} has definition properties unsupported by PostgreSQL: ${unknown.join(", ")}`,
      );
    }
    const timing = (Object.keys(timings) as TriggerTiming[]).find(
      (key) => timings[key] === definition["timing"],
    );
    const { arguments: args = [], columns, constraint, events, level } = definition;
    const called = definition["function"];
    const transitions = ["oldTable", "newTable"].flatMap((key) =>
      definition[key] === undefined ? [] : [[key, definition[key]] as const],
    );
    if (
      timing === undefined ||
      !isTextList(events) ||
      !events.every((event) => (eventOrder as readonly string[]).includes(event)) ||
      (columns !== undefined && (!isTextList(columns) || !events.includes("update"))) ||
      (level !== undefined && level !== "row") ||
      (definition["enabled"] !== undefined && !isTriggerState(definition["enabled"])) ||
      !isTextList(args) ||
      transitions.some(([, name]) => typeof name !== "string") ||
      (definition["when"] !== undefined && !isRecord(definition["when"])) ||
      (definition[dependsOnOption] !== undefined && !isTextList(definition[dependsOnOption])) ||
      !isRecord(called) ||
      typeof called["schema"] !== "string" ||
      typeof called["name"] !== "string" ||
      (constraint !== undefined &&
        (!isRecord(constraint) ||
          Object.entries(constraint).some(([key, value]) =>
            key === "from"
              ? !isRecord(value) ||
                typeof value["name"] !== "string" ||
                typeof value["schema"] !== "string"
              : (key !== "deferrable" && key !== "initiallyDeferred") || value !== true,
          )))
    ) {
      return yield* refuse(`${label} has a malformed definition`);
    }
    const name = called["name"];
    const builtin = called["schema"] === "pg_catalog" && builtinTriggerFunctions.has(name);
    const deferred = isRecord(constraint) && constraint["initiallyDeferred"] === true;
    return {
      _tag: "CreateTrigger" as const,
      arguments: args.map((value) => ({ kind: "string" as const, value })),
      constraint: constraint !== undefined,
      ...(isRecord(constraint)
        ? {
            deferral: {
              deferrable: constraint["deferrable"] === true,
              initially: deferred ? ("DEFERRED" as const) : ("IMMEDIATE" as const),
            },
          }
        : {}),
      events: events.map((event): TriggerEvent =>
        event === "update"
          ? { ...(columns === undefined ? {} : { columns: columns as string[] }), kind: "UPDATE" }
          : { kind: event.toUpperCase() as "DELETE" | "INSERT" | "TRUNCATE" },
      ),
      execute: "FUNCTION" as const,
      ...(isRecord(constraint) && isRecord(constraint["from"])
        ? {
            from: {
              name: constraint["from"]["name"] as string,
              schema: constraint["from"]["schema"] as string,
            },
          }
        : {}),
      forEach: { each: true, level: level === "row" ? ("ROW" as const) : ("STATEMENT" as const) },
      function:
        builtin && !declaredInPublic.has(name) ? { name } : { name, schema: called["schema"] },
      name: trigger.name,
      orReplace: false,
      ...(transitions.length
        ? {
            referencing: transitions.map(([key, value]) => ({
              as: true as const,
              kind: key === "oldTable" ? ("OLD" as const) : ("NEW" as const),
              name: value as string,
            })),
          }
        : {}),
      schema: target["schema"],
      table: target["name"],
      timing,
      ...(definition["when"] === undefined
        ? {}
        : { when: definition["when"] as unknown as Expression }),
    };
  });

const utf8 = new TextEncoder();

/** Names in byte order, the order PostgreSQL fires triggers in (P8). */
const byName = (left: string, right: string): number => {
  const a = utf8.encode(left);
  const b = utf8.encode(right);
  const at = a.findIndex((byte, index) => byte !== b[index]);
  return at < 0 || at >= b.length ? a.length - b.length : a[at]! - b[at]!;
};

/** The triggers ordered by their target in model order (tables, then views), then by name. */
export const orderTriggers = (model: DatabaseSchema): readonly DatabaseTrigger[] => {
  const targets: readonly TableIdentity[] = [
    ...model.tables.map((table) => table.identity),
    ...(model.views ?? []).map((view) => view.identity),
  ];
  const position = new Map(targets.map((identity, index) => [tableKey(identity), index]));
  const at = (trigger: DatabaseTrigger) => position.get(tableKey(trigger.target)) ?? targets.length;
  return (model.triggers ?? []).toSorted(
    (left, right) => at(left) - at(right) || byName(left.name, right.name),
  );
};

/** The `CREATE TRIGGER` statements of a model, including a JSON-restored one, in order. */
export const triggerStatements = (
  model: DatabaseSchema,
): Effect.Effect<readonly CreateTrigger[], EncodeError> =>
  Effect.gen(function* () {
    const triggers: unknown = model.triggers;
    if (
      triggers !== undefined &&
      !(
        Array.isArray(triggers) &&
        triggers.every((item) => isRecord(item) && isRecord(item["target"]))
      )
    ) {
      return yield* refuse("Database model contains malformed triggers");
    }
    const declaredInPublic = new Set(
      [...(model.functions ?? []), ...(model.externals?.functions ?? [])]
        .filter((fn) => fn.identity?.schema === defaultNamespace)
        .map((fn) => fn.name),
    );
    // A clone on a partition is never written: the parent's trigger gives it (ADR 0056 Decision 5.8).
    return yield* Effect.forEach(
      orderTriggers(model).filter((trigger) => !isTriggerClone(trigger)),
      (trigger) => triggerSyntax(trigger, declaredInPublic),
    );
  });

/**
 * The `ALTER TRIGGER … DEPENDS ON EXTENSION` statements of a model, in trigger order, after the
 * triggers they name. A clone on a partition has its own (PostgreSQL adds the dependency to one
 * trigger).
 */
export const triggerDependencies = (model: DatabaseSchema): readonly AlterTriggerDependsOn[] =>
  orderTriggers(model).flatMap((trigger) => {
    const names: unknown = isRecord(trigger.definition)
      ? trigger.definition[dependsOnOption]
      : undefined;
    return isTextList(names)
      ? names.map((extension) => ({
          _tag: "AlterTriggerDependsOn" as const,
          depends: true,
          extension,
          name: trigger.name,
          schema: trigger.target.schema!,
          table: trigger.target.name,
        }))
      : [];
  });

// Trigger states (ADR 0056 Decision 8.4).

/** What names an internal constraint trigger in a message. */
export interface InternalSlot {
  readonly label: string;
  readonly state: TriggerState | undefined;
}

/**
 * The message of `UnreproducibleTriggerState` for the internal triggers of `table`: static SQL
 * reproduces one mode for all of them (`DISABLE TRIGGER ALL`), and no mode but `disabled`.
 */
export const unreproducibleStatesMessage = (
  table: TableIdentity,
  slots: readonly { readonly label: string; readonly state: string | undefined }[],
): string =>
  `Table ${table.schema}.${table.name} has internal constraint triggers that static SQL cannot reproduce (${slots
    .map(({ label, state }) => `${label}: ${state ?? "enabled"}`)
    .join(
      ", ",
    )}); PostgreSQL's ENABLE TRIGGER ALL and DISABLE TRIGGER ALL give them one mode, and ENABLE REPLICA and ENABLE ALWAYS take a trigger name. Write the ENABLE and DISABLE TRIGGER statements in a hand-written migration`;

const constraintLabel = (item: Constraint, kind: string): string => {
  const { columns, name } = item.properties as { columns?: unknown; name?: unknown };
  return typeof name === "string"
    ? `${kind} ${name}`
    : `${kind} on ${isTextList(columns) ? columns.join(", ") : "a column"}`;
};

/** The internal trigger states of each table, by table key: check, action and recheck sides. */
export const internalSlots = (
  model: DatabaseSchema,
): ReadonlyMap<string, readonly InternalSlot[]> => {
  const slots = new Map<string, InternalSlot[]>();
  const add = (key: string, label: string, value: unknown) => {
    const list = slots.get(key) ?? [];
    slots.set(key, list);
    list.push({ label, state: isTriggerState(value) ? value : undefined });
  };
  const relations = new Map(
    model.tables.map((table) => [tableKey(table.identity), table] as const),
  );
  for (const table of model.tables) {
    const key = tableKey(table.identity);
    const entries = foreignKeysOf(table);
    const each = (item: Constraint, column?: string) => {
      const { properties } = item;
      if (isForeignKeyConstraint(item)) {
        // A clone has one side of the triggers: the check side on a partition, the action side
        // on the referenced partition (ADR 0056 Decision 5.8).
        const entry = entries.find((candidate) => candidate.constraint === item);
        const sides =
          entry === undefined
            ? { action: true, check: true }
            : foreignKeySides(relations, table, entry);
        const label = constraintLabel(
          {
            ...item,
            properties: { ...properties, ...(column === undefined ? {} : { columns: [column] }) },
          },
          "foreign key",
        );
        if (sides.check) {
          add(key, `${label} (check)`, properties[checkTriggersKey]);
        }
        if (sides.action) {
          add(
            tableKey({
              name: properties["table"] as string,
              schema: properties["schema"] as string,
            }),
            `${label} of ${table.identity.schema}.${table.name} (action)`,
            properties[actionTriggersKey],
          );
        }
      } else if (hasRecheckTrigger(item)) {
        add(
          key,
          constraintLabel(
            {
              ...item,
              properties: { ...properties, ...(column === undefined ? {} : { columns: [column] }) },
            },
            item.kind === "PrimaryKey" ? "primary key" : "unique constraint",
          ),
          properties[recheckTriggerKey],
        );
      }
    };
    table.columns.forEach((column) =>
      column.constraints.forEach((item) => each(item, column.name)),
    );
    table.constraints.forEach((item) => each(item));
  }
  return slots;
};

/** Whether static SQL gives these internal triggers their states: one mode, `origin` or `disabled`. */
export const reproducible = (slots: readonly InternalSlot[]): boolean => {
  const states = new Set(slots.map(({ state }) => state));
  const [uniform] = [...states];
  return !(states.size > 1 || (uniform !== undefined && uniform !== "disabled"));
};

/**
 * The model without the internal trigger states of the tables whose states static SQL cannot
 * write. A migration refuses them only when it must write them (`UnreproducibleTriggerState`).
 */
export const withoutUnreproducibleStates = (model: DatabaseSchema): DatabaseSchema => {
  const refused = new Set(
    [...internalSlots(model)].filter(([, slots]) => !reproducible(slots)).map(([key]) => key),
  );
  if (refused.size === 0) {
    return model;
  }
  return {
    ...model,
    tables: model.tables.map((table) => {
      const own = refused.has(tableKey(table.identity));
      return mapTableConstraints(table, (item) => {
        if (isForeignKeyConstraint(item)) {
          const checked = own ? withConstraintState(item, checkTriggersKey, undefined) : item;
          const target = tableKey({
            name: item.properties["table"] as string,
            schema: item.properties["schema"] as string,
          });
          return refused.has(target)
            ? withConstraintState(checked, actionTriggersKey, undefined)
            : checked;
        }
        return own && hasRecheckTrigger(item)
          ? withConstraintState(item, recheckTriggerKey, undefined)
          : item;
      });
    }),
  };
};
