// `ALTER FUNCTION | PROCEDURE | ROUTINE` in replay (ADR 0061 Decisions 7.1 and 7.3): the options of
// the entry, `SET` and `RESET` as `proconfig` takes them, renames and moves with the callers that
// follow, the owner, and the dependency on an extension. Checked natively on PostgreSQL 18.7
// (`tests/native/alter-function.ts`).
import { functionKey, functionLabel, textSearchKey } from "@uncutsql/core";
import type {
  DatabaseFunction,
  DatabaseOperator,
  DatabaseTextSearchObject,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import { functionOnlyActions } from "../codecs/alter-function.ts";
import type { AlterFunctionOption, AlterFunctionStatement } from "../codecs/alter-function.ts";
import { isOwnerWord } from "../codecs/alter-table.ts";
import { aggregateSupports } from "./aggregates.ts";
import { moveComments, setIndexes, slot } from "./alterations.ts";
import type { Refusal } from "./alterations.ts";
import { conversionFunction } from "./conversions.ts";
import { castFunction, castText, isCastFunction } from "./declared-casts.ts";
import { wrapperReference } from "./foreign-data.ts";
import {
  callReaches,
  eventTriggerFunction,
  isTextSearchFunction,
  isWrapperFunction,
  operatorUseOf,
  returnsSet,
} from "./function-calls.ts";
import { resolveSetting, settingEntry } from "./function-settings.ts";
import {
  callableFunctions,
  canonicalDecimal,
  isAggregate,
  isProcedure,
  isSupportFunction,
  resolveRoutine,
  supportFunction,
} from "./functions.ts";
import type { Properties } from "./functions.ts";
import { defaultNamespace, memberOfKey, relationIdentity } from "./identity.ts";
import { dependsOnOption } from "./indexes.ts";
import { followFunction } from "./operator-family-members.ts";
import {
  builtinOperatorNamed,
  isOperatorFunction,
  operatorFunctionTypes,
  operatorReference,
  visibleOperators,
  withOperatorKey,
} from "./operators.ts";
import { mapChildren } from "./query-nodes.ts";
import { transformText } from "./routine-transforms.ts";
import { namedDeclared, textSearchConstants, textSearchConstantText } from "./text-search-uses.ts";
import { textSearchFunctionUses, withFunction } from "./text-search.ts";
import type { TypeStructure } from "./type-changes.ts";
import { ownerKey } from "./types.ts";

/** What replay knows besides the structure. */
export interface RoutineScope {
  readonly declaredExtension: (name: string) => boolean;
  readonly declaredSchema: (name: string) => boolean;
}

/** `procost` of a routine whose `COST` is not written: 1 for C and internal, else 100. */
export const defaultCost = (language: unknown): string =>
  language === "c" || language === "internal" ? "1" : "100";
export const defaultRows = "1000";

const refusal = (code: string, reason: string, more: Partial<Refusal> = {}): Refusal => ({
  code,
  reason,
  ...more,
});

/**
 * `definition` after `options`, applied as PostgreSQL's `AlterFunction` does: the options set their
 * key and an option at its default removes it; `SET` and `RESET` edit the setting list left to
 * right, as `update_proconfig_value` does.
 */
const alteredDefinition = (
  fn: DatabaseFunction,
  options: readonly AlterFunctionOption[],
  functions: Iterable<DatabaseFunction>,
): Properties | Refusal => {
  const definition: Properties = { ...fn.definition };
  if (isProcedure(fn) && options.some((option) => functionOnlyActions.has(option._tag))) {
    return refusal("InvalidFunctionOptions", "invalid attribute in procedure definition");
  }
  const settings = new Map<string, { name: string; value: SchemaValue }>();
  const stored = definition["set"];
  if (isRecord(stored)) {
    for (const [name, value] of Object.entries(stored)) {
      settings.set(name.toLowerCase(), { name, value: value as SchemaValue });
    }
  }
  const keyed = (key: string, value: SchemaValue | undefined) => {
    if (value === undefined) {
      delete definition[key];
    } else {
      definition[key] = value;
    }
  };
  for (const option of options) {
    switch (option._tag) {
      case "Volatility":
        keyed("volatility", option.value === "VOLATILE" ? undefined : option.value.toLowerCase());
        break;
      case "Strictness":
        keyed("strict", option.value === "CALLED ON NULL INPUT" ? undefined : true);
        break;
      case "Security":
        keyed("security", option.value === "DEFINER" ? "definer" : undefined);
        break;
      case "Parallel":
        keyed("parallel", option.value === "UNSAFE" ? undefined : option.value.toLowerCase());
        break;
      case "Leakproof":
        keyed("leakproof", option.value ? true : undefined);
        break;
      case "Cost": {
        const value = canonicalDecimal(option.value);
        if (value === undefined || value === "0") {
          return refusal("InvalidFunctionOptions", "COST must be positive");
        }
        keyed("cost", value === defaultCost(definition["language"]) ? undefined : value);
        break;
      }
      case "Rows": {
        const value = canonicalDecimal(option.value);
        if (value === undefined || value === "0") {
          return refusal("InvalidFunctionOptions", "ROWS must be positive");
        }
        if (!returnsSet(fn)) {
          return refusal(
            "InvalidFunctionOptions",
            "ROWS is not applicable when function does not return a set",
          );
        }
        keyed("rows", value === defaultRows ? undefined : value);
        break;
      }
      case "Support": {
        const found = supportFunction(option, functions);
        if ("message" in found) {
          return refusal(found.code, found.message);
        }
        const { name, schema } = relationIdentity(found.schema, option.name);
        keyed("support", { name, schema: schema! });
        break;
      }
      case "Set":
      case "SetFromCurrent": {
        const entry = settingEntry(option);
        if ("message" in entry) {
          return refusal(entry.code, entry.message);
        }
        // A setting that is already there changes in place, as `proconfig` is edited.
        settings.set(entry.key, {
          name: settings.get(entry.key)?.name ?? entry.name,
          value: entry.value,
        });
        break;
      }
      case "SetDefault":
      case "Reset": {
        const found = resolveSetting(option.name);
        if ("message" in found) {
          return refusal("IncompatibleChange", found.message);
        }
        settings.delete(found.name.toLowerCase());
        break;
      }
      case "ResetAll":
        settings.clear();
        break;
    }
  }
  keyed(
    "set",
    settings.size === 0
      ? undefined
      : Object.fromEntries([...settings.values()].map((item) => [item.name, item.value])),
  );
  return definition;
};

/** The callers a rename or a move rewrites: every store that holds a resolved call. */
interface Callers {
  readonly commit: () => void;
  readonly conflicts: string[];
}

/** How a store of expressions is rewritten: which nodes, and how each one follows. */
interface Follow {
  readonly matches: (node: Properties) => boolean;
  /** The node rewritten, or `"conflict"` when it cannot be told from another it may mean. */
  readonly rewrite: (node: Properties) => Properties | "conflict";
}

/**
 * Rewrites the nodes `follow` matches in every object that holds an expression, as PostgreSQL holds
 * what they resolve to by OID. A node that cannot be told from another is named in `conflicts` and
 * nothing is rewritten. With `move`, the objects that hold the function by name follow it too.
 * `commit` stores the rewritten objects.
 */
const followStored = (
  state: TypeStructure,
  follow: Follow,
  move?: { readonly from: DatabaseFunction; readonly to: DatabaseFunction },
): Callers => {
  const conflicts: string[] = [];
  let holder = "";
  const walk = (value: unknown): unknown => {
    const inner = mapChildren(value, (item) => walk(item));
    if (!isRecord(inner) || !follow.matches(inner as Properties)) {
      return inner;
    }
    const next = follow.rewrite(inner as Properties);
    if (next === "conflict") {
      conflicts.push(holder);
      return inner;
    }
    return next;
  };
  const named = ({ name, schema }: TableIdentity) => `${schema}.${name}`;
  const commits: (() => void)[] = [];
  const store = <T>(
    map: Map<string, T>,
    describe: (item: T) => string,
    rewrite: (item: T) => T = (item) => walk(item) as T,
  ) => {
    for (const [key, item] of map) {
      holder = describe(item);
      const next = rewrite(item);
      if (next !== item) {
        commits.push(() => map.set(key, next));
      }
    }
  };
  store(state.relations, (table) => `table ${named(table.identity)}`);
  store(state.views, (view) => `view ${named(view.identity)}`);
  store(state.domains, (domain) => `domain ${named(domain.identity)}`);
  store(
    state.triggers,
    (trigger) => `trigger ${trigger.name} on ${named(trigger.target)}`,
    (trigger) => {
      const definition = walk(trigger.definition) as Properties;
      const executed = definition["function"];
      const runs =
        move !== undefined &&
        isRecord(executed) &&
        executed["name"] === move.from.name &&
        executed["schema"] === move.from.identity.schema &&
        move.from.signature.length === 0;
      const next = runs
        ? { ...definition, function: { name: move.to.name, schema: move.to.identity.schema! } }
        : definition;
      return next === trigger.definition ? trigger : { ...trigger, definition: next };
    },
  );
  if (state.policies !== undefined) {
    store(state.policies, (policy) => `policy ${policy.name} on ${named(policy.target)}`);
  }
  if (state.statistics !== undefined) {
    store(state.statistics, (item) => `statistics object ${named(item.identity)}`);
  }
  if (state.rules !== undefined) {
    store(state.rules, (rule) => `rule ${rule.name} on ${named(rule.target)}`);
  }
  if (move !== undefined && state.eventTriggers !== undefined) {
    const { from, to } = move;
    // An event trigger runs the overload without input parameters.
    store(
      state.eventTriggers,
      (trigger) => `event trigger ${trigger.name}`,
      (trigger) => {
        const executed = eventTriggerFunction(trigger);
        return executed !== undefined &&
          executed.name === from.name &&
          executed.schema === from.identity.schema &&
          from.signature.length === 0
          ? {
              ...trigger,
              definition: {
                ...(trigger.definition as Properties),
                function: { name: to.name, schema: to.identity.schema! },
              },
            }
          : trigger;
      },
    );
  }
  if (move !== undefined && state.casts !== undefined) {
    const { from, to } = move;
    // A cast runs the overload of the argument types it records.
    store(
      state.casts,
      (item) => castText(item.source, item.target),
      (item) => {
        const ref = castFunction(item);
        return ref !== undefined &&
          ref.name === from.name &&
          ref.schema === from.identity.schema &&
          isCastFunction(from, ref)
          ? {
              ...item,
              definition: {
                ...item.definition,
                "postgresql:function": { ...ref, name: to.name, schema: to.identity.schema! },
              },
            }
          : item;
      },
    );
  }
  if (move !== undefined && state.conversions !== undefined) {
    const { from, to } = move;
    // A conversion runs the overload of six arguments.
    store(
      state.conversions,
      (item) => `conversion ${named(item.identity)}`,
      (item) => {
        const executed = conversionFunction(item);
        return executed !== undefined &&
          executed.name === from.name &&
          executed.schema === from.identity.schema &&
          from.signature.length === 6
          ? {
              ...item,
              definition: {
                ...item.definition,
                "postgresql:function": { name: to.name, schema: to.identity.schema! },
              },
            }
          : item;
      },
    );
  }
  if (move !== undefined && state.foreignData !== undefined) {
    const { from, to } = move;
    // A wrapper runs its handler, which takes no argument, and its validator of `(text[], oid)`.
    store(
      state.foreignData,
      (item) => `foreign-data wrapper ${item.kind === "userMapping" ? "" : item.name}`,
      (item) => {
        let next = item;
        for (const [role, key] of [
          ["handler", "postgresql:handler"],
          ["validator", "postgresql:validator"],
        ] as const) {
          const ref = item.kind === "foreignDataWrapper" ? wrapperReference(item, role) : undefined;
          if (
            ref !== undefined &&
            ref.name === from.name &&
            ref.schema === from.identity.schema &&
            isWrapperFunction(from, role)
          ) {
            next = {
              ...next,
              definition: {
                ...next.definition,
                [key]: { name: to.name, schema: to.identity.schema! },
              },
            };
          }
        }
        return next;
      },
    );
  }
  if (move !== undefined && state.textSearch !== undefined) {
    const { from, to } = move;
    // A parser or template runs the overloads of the signatures PostgreSQL requires.
    store(
      state.textSearch,
      (item) => `text search ${item.kind} ${named(item.identity)}`,
      (item) =>
        textSearchFunctionUses(item).reduce(
          (next, use) =>
            use.function.name === from.name &&
            use.function.schema === from.identity.schema &&
            isTextSearchFunction(from, use.function, use.parameter)
              ? withFunction(next, use.function, { name: to.name, schema: to.identity.schema! })
              : next,
          item,
        ),
    );
  }
  if (move !== undefined && state.operators !== undefined) {
    const { from, to } = move;
    // An operator runs the overload of its operand types, and its estimators.
    store(
      state.operators,
      (item) => `operator ${item.identity.name}`,
      (item) => {
        let next = item;
        for (const key of ["postgresql:function", "postgresql:restrict", "postgresql:join"]) {
          const ref = operatorReference(item, key);
          const types = operatorFunctionTypes(item, key);
          if (
            ref !== undefined &&
            ref.name === from.name &&
            ref.schema === from.identity.schema &&
            isOperatorFunction(from, ref, types)
          ) {
            next = withOperatorKey(next, key, { name: to.name, schema: to.identity.schema! });
          }
        }
        return next;
      },
    );
  }
  if (move !== undefined && state.operatorFamilies !== undefined) {
    // The support functions of families and classes run the overload by OID.
    const { families } = { families: state.operatorFamilies };
    commits.push(() => followFunction(families, move.from, move.to));
  }
  if (move !== undefined && state.transforms !== undefined) {
    const { from, to } = move;
    // A transform runs the overload with one `internal` argument.
    store(
      state.transforms,
      (transform) => transformText(transform),
      (transform) => {
        const reaches = (key: string, value: unknown) =>
          isRecord(value) &&
          value["name"] === from.name &&
          value["schema"] === from.identity.schema &&
          from.signature.length === 1 &&
          isRecord(from.signature[0]) &&
          from.signature[0]["name"] === "internal"
            ? { [key]: { name: to.name, schema: to.identity.schema! } }
            : {};
        const moved = {
          ...reaches("postgresql:fromSql", transform.definition["postgresql:fromSql"]),
          ...reaches("postgresql:toSql", transform.definition["postgresql:toSql"]),
        };
        return Object.keys(moved).length === 0
          ? transform
          : { ...transform, definition: { ...transform.definition, ...moved } };
      },
    );
  }
  store(
    state.functions,
    (item) => `function ${named(item.identity)}`,
    (item) => {
      const walked = walk(item.definition) as typeof item.definition;
      if (move === undefined) {
        return walked === item.definition ? item : { ...item, definition: walked };
      }
      const { from, to } = move;
      const support = walked["support"];
      let definition: Properties =
        isRecord(support) &&
        isSupportFunction(from, { name: support["name"], schema: support["schema"] })
          ? { ...walked, support: { name: to.name, schema: to.identity.schema! } }
          : walked;
      // An aggregate holds its support functions by OID, found by the arity it looks each up with.
      if (isAggregate(item) && !isAggregate(from)) {
        for (const { arguments: arity, key } of aggregateSupports(item)) {
          const written = definition[key];
          if (
            isRecord(written) &&
            written["name"] === from.name &&
            written["schema"] === from.identity.schema &&
            arity === from.signature.length
          ) {
            definition = { ...definition, [key]: { name: to.name, schema: to.identity.schema! } };
          }
        }
      }
      return definition === item.definition ? item : { ...item, definition };
    },
  );
  for (const [table, list] of state.tableIndexes) {
    holder = `an index of table ${table}`;
    const next = walk(list) as typeof list;
    if (next !== list) {
      commits.push(() => setIndexes(state, table, next));
    }
  }
  return { commit: () => commits.forEach((commit) => commit()), conflicts };
};

/**
 * Rewrites the resolved calls to `from` in every object that holds one, so that they reach `to`:
 * PostgreSQL holds them by OID. A call that reaches `from` among other overloads cannot be told
 * from them, and its object is named in `conflicts` and nothing is rewritten.
 */
const followCallers = (
  state: TypeStructure,
  from: DatabaseFunction,
  to: DatabaseFunction,
): Callers => {
  const callable = callableFunctions(state.functions.values(), true);
  return followStored(
    state,
    {
      matches: (node) => node["_tag"] === "FunctionCall" && typeof node["name"] === "string",
      rewrite: (node) => {
        const reached = callReaches(node, callable);
        if (!reached.includes(from)) {
          return node;
        }
        return reached.length > 1
          ? "conflict"
          : { ...node, name: to.name, schema: to.identity.schema! };
      },
    },
    { from, to },
  );
};

/**
 * Rewrites the uses of the operator `from` in every stored expression so that they still mean it
 * in `schema`: PostgreSQL holds them by OID. A use is requalified, `OPERATOR(schema.op)`, unless
 * the schema is the one an unqualified name searches. A use whose name may be a built-in operator,
 * or another declared one, cannot be told from them and is named in `conflicts`.
 */
export const followOperatorUses = (
  state: TypeStructure,
  from: DatabaseOperator,
  schema: string,
): Callers =>
  followStored(state, {
    matches: (node) => operatorUseOf(node) !== undefined,
    rewrite: (node) => {
      const use = operatorUseOf(node)!;
      const reached = visibleOperators(state.operators?.values(), use, use.arity);
      if (!reached.includes(from)) {
        return node;
      }
      if (reached.length > 1 || builtinOperatorNamed(use.name, use.arity)) {
        return "conflict";
      }
      const { explicit: _explicit, schema: _schema, ...rest } = node;
      return schema === defaultNamespace
        ? (rest as Properties)
        : { ...rest, explicit: true, schema };
    },
  });

/**
 * Rewrites the `regconfig` and `regdictionary` constants of every stored expression that name the
 * text search object `from`, so that they name it as `to` (ADR 0073 Decision 7.5): PostgreSQL
 * holds them by OID and prints the name qualified unless its schema is on the search path. A
 * constant that may be one only (a call whose candidates differ at that argument) is named in
 * `conflicts` and nothing is rewritten.
 */
export const followTextSearchUses = (
  state: TypeStructure,
  from: DatabaseTextSearchObject,
  to: TableIdentity,
): Callers => {
  const functions = [...state.functions.values()];
  const scope = { extensions: [], objects: state.textSearch ?? new Map() };
  const text = textSearchConstantText(to);
  return followStored(state, {
    matches: (node) => textSearchConstants(node, functions).length > 0,
    rewrite: (node) => {
      let next: Properties = node;
      for (const constant of textSearchConstants(node, functions)) {
        const named = namedDeclared(constant, scope);
        if (named === undefined || textSearchKey(named) !== textSearchKey(from)) {
          continue;
        }
        if (!constant.sure) {
          return "conflict";
        }
        // The constants of one call are rewritten one at a time, each from the node so far.
        next = textSearchConstants(next, functions)
          .find((item) => item.kind === constant.kind && item.text === constant.text)!
          .replace(text) as Properties;
      }
      return next;
    },
  });
};

/**
 * The definition of `fn` once renamed to `name`. A rename leaves prosrc alone: a C routine with no
 * link symbol keeps its old name as one, and a link equal to the new name is the default again.
 */
const pinned = (fn: DatabaseFunction, name: string, renaming: boolean): Properties => {
  const { definition } = fn;
  if (!renaming || definition["language"] !== "c" || fn.name === name) {
    return definition;
  }
  const link = definition["linkSymbol"];
  if (link === undefined) {
    return { ...definition, linkSymbol: fn.name };
  }
  if (link === name) {
    const { linkSymbol: _link, ...rest } = definition;
    return rest;
  }
  return definition;
};

/**
 * The function `found` under `to`: renamed or moved. A routine of that signature there is
 * `DuplicateFunction` (42723); the entry keeps its place and its callers follow. Moving to where it
 * already is changes nothing.
 */
export const relocate = (
  state: TypeStructure,
  key: string,
  found: DatabaseFunction,
  to: TableIdentity,
  renaming: boolean,
): Refusal | undefined => {
  const moved: DatabaseFunction = { ...found, identity: to, name: to.name };
  const nextKey = functionKey(moved);
  if (!renaming && nextKey === key) {
    return undefined;
  }
  if (state.functions.has(nextKey)) {
    return refusal(
      "DuplicateFunction",
      `function ${functionLabel(moved)} already exists in schema ${JSON.stringify(to.schema)}`,
    );
  }
  const callers = followCallers(state, found, moved);
  if (callers.conflicts.length > 0) {
    return refusal(
      "NotModelledYet",
      `${functionLabel(found)} is called with other overloads of its name by ${[...new Set(callers.conflicts)].join(", ")}: the model does not tell which of them each call reaches, so the callers cannot follow ${renaming ? "the rename" : "the move"}`,
    );
  }
  // The callers first, the routines among them; then the entry takes its new key in place.
  callers.commit();
  const entries = [...state.functions].map(([item, fn]) =>
    item === key
      ? ([nextKey, { ...moved, definition: pinned(fn, to.name, renaming) }] as const)
      : ([item, fn] as const),
  );
  state.functions.clear();
  entries.forEach(([item, fn]) => state.functions.set(item, fn));
  moveComments(state, (kind, owner, name) =>
    slot(kind, kind === "function" && owner === key ? nextKey : owner, name),
  );
  return undefined;
};

/** The name as the statement wrote it, which PostgreSQL's messages repeat. */
export const writtenRoutineName = ({ name, schema }: { name: string; schema?: string }): string =>
  schema === undefined ? name : `${schema}.${name}`;

/** The entry with its owner set, or removed for a word that denotes the running role. */
const owned = (fn: DatabaseFunction, role: string): DatabaseFunction => {
  const { [ownerKey]: _owner, ...rest } = fn.definition;
  return { ...fn, definition: isOwnerWord(role) ? rest : { ...rest, [ownerKey]: role } };
};

/** The extension names a routine depends on, sorted. */
const dependsOf = (fn: DatabaseFunction): readonly string[] => {
  const names = fn.definition[dependsOnOption];
  return Array.isArray(names) ? names.filter((item) => typeof item === "string") : [];
};

/**
 * The properties that `CREATE OR REPLACE` keeps, as PostgreSQL does: the owner, the dependency on
 * an extension, and membership of an extension.
 */
export const keptByReplace = (existing: DatabaseFunction, replacing: DatabaseFunction) => {
  const kept: Properties = {};
  for (const key of [ownerKey, dependsOnOption, memberOfKey]) {
    const value = existing.definition[key];
    if (value !== undefined) {
      kept[key] = value;
    }
  }
  return Object.keys(kept).length === 0
    ? replacing
    : { ...replacing, definition: { ...replacing.definition, ...kept } };
};

/**
 * `ALTER FUNCTION | PROCEDURE | ROUTINE`: the refusal, with nothing changed, or `undefined` after
 * the change. The schema is checked first, then the routine, as PostgreSQL's lookup does.
 */
export const alterRoutine = (
  state: TypeStructure,
  statement: AlterFunctionStatement,
  scope: RoutineScope,
): Refusal | undefined => {
  if (statement.schema !== undefined && !scope.declaredSchema(statement.schema)) {
    return refusal(
      "UndeclaredNamespace",
      `schema ${JSON.stringify(statement.schema)} does not exist, or no earlier statement declares it`,
      { missing: JSON.stringify(["namespace", statement.schema]) },
    );
  }
  const lookup = resolveRoutine(state.functions, statement, statement.routine);
  if ("problem" in lookup) {
    return refusal(
      lookup.problem.code,
      lookup.problem.reason,
      lookup.problem.missing === undefined ? {} : { missing: lookup.problem.missing },
    );
  }
  const { found, key } = lookup;
  switch (statement._tag) {
    case "AlterFunction": {
      if (isAggregate(found)) {
        return refusal(
          "WrongObjectKind",
          `"${writtenRoutineName(statement)}" is an aggregate function`,
        );
      }
      const definition = alteredDefinition(found, statement.options, state.functions.values());
      if ("code" in definition && "reason" in definition) {
        return definition as Refusal;
      }
      state.functions.set(key, { ...found, definition: definition as Properties });
      return undefined;
    }
    case "AlterFunctionOwner":
      state.functions.set(key, owned(found, statement.role));
      return undefined;
    case "AlterFunctionRename":
      return relocate(
        state,
        key,
        found,
        relationIdentity(found.identity.schema, statement.target),
        true,
      );
    case "AlterFunctionSetSchema":
      if (!scope.declaredSchema(statement.target)) {
        return refusal(
          "UndeclaredNamespace",
          `schema ${JSON.stringify(statement.target)} does not exist, or no earlier statement declares it`,
          { missing: JSON.stringify(["namespace", statement.target]) },
        );
      }
      return relocate(state, key, found, relationIdentity(statement.target, found.name), false);
    case "AlterFunctionDependsOn": {
      if (!scope.declaredExtension(statement.extension)) {
        return refusal("UndeclaredExtension", `extension "${statement.extension}" does not exist`, {
          missing: JSON.stringify(["extension", statement.extension]),
        });
      }
      const others = dependsOf(found).filter((name) => name !== statement.extension);
      const names = (statement.depends ? [...others, statement.extension] : others).toSorted(
        compareCodePoints,
      );
      const { [dependsOnOption]: _depends, ...rest } = found.definition;
      state.functions.set(key, {
        ...found,
        definition: names.length === 0 ? rest : { ...rest, [dependsOnOption]: names },
      });
      return undefined;
    }
  }
};
