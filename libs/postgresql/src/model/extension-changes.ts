// `ALTER EXTENSION … UPDATE`, `SET SCHEMA` and `DROP EXTENSION` (ADR 0036 slice S5-5, ADR 0061
// Decision 13), and what uses an extension: its types, functions, index access methods and operator
// classes (ADR 0026).
import {
  functionKey,
  operatorFamilyKey,
  policyKey,
  ruleKey,
  statisticsKey,
  tableKey,
} from "@uncutsql/core";
import type {
  DatabaseExtension,
  DatabaseFunction,
  DatabaseIndex,
  DatabasePolicy,
  DatabaseRule,
  DatabaseStatistics,
  DatabaseTable,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { Expression } from "../codecs/expression/types.ts";
import { dependentIndexes } from "./alter-index.ts";
import {
  dropColumn,
  dropDependentTriggers,
  dropFunctions,
  dropIndexes,
  dropViews,
  indexHolder,
  removeServer,
  removeTextSearch,
  removeViews,
  saved,
} from "./alterations.ts";
import type { Refusal } from "./alterations.ts";
import type { DataType } from "./data-type.ts";
import { isEnumDataType } from "./data-type.ts";
import { dropMembers, functionLabel, moveMembers } from "./extension-members.ts";
import type { MemberDrops } from "./extension-members.ts";
import { notManaged } from "./extension-structure.ts";
import type { ExtensionStructure } from "./extension-structure.ts";
import { accessMethodExtension, extensionByName } from "./extensions/catalog.ts";
import {
  defaultExtension,
  extensionSchema,
  fixedExtensionSchema,
  writtenName,
} from "./extensions/declarations.ts";
import type { ExtensionEntry } from "./extensions/entry.ts";
import { acceptsExtensionCall } from "./extensions/functions.ts";
import { writtenClassExtension } from "./extensions/indexes.ts";
import { extensionServers } from "./foreign-data.ts";
import { callableFunctions } from "./functions.ts";
import { defaultNamespace, relationIdentity } from "./identity.ts";
import { methodOption, termColumn } from "./indexes.ts";
import { forgetProvided, labelSlot, readLabelSlot } from "./label-slots.ts";
import { viewExtensions } from "./materialized-views.ts";
import { removeClassWithUses } from "./operator-class-uses.ts";
import { extensionColumnDefault } from "./operator-classes.ts";
import type { ClassScope } from "./operator-classes.ts";
import { classesOwning, dropLooseMembers } from "./operator-family-members.ts";
import type { OwnedUse } from "./operator-family-members.ts";
import type { ModelFunctionMember, ModelOperatorMember } from "./operator-family-writing.ts";
import { mapChildren } from "./query-nodes.ts";
import { dictionaryTemplate } from "./text-search.ts";
import { typeUsers } from "./type-changes.ts";
import { isMaterialized } from "./views.ts";

type Node = Readonly<Record<string, unknown>>;

type CatalogLookup = (name: string) => ExtensionEntry | undefined;

/**
 * `ALTER EXTENSION … UPDATE [TO version]`: the version is taken as written. Without `TO`, a catalog
 * extension is pinned to its default version; one the catalog does not list loses its pin, which
 * means the server's default version (ADR 0061 Decision 13, planner item 3).
 */
export const updateExtension = (
  state: ExtensionStructure,
  name: string,
  version: string | undefined,
  lookup: CatalogLookup = extensionByName,
): Refusal | undefined => {
  const refusal = notManaged(state, name);
  if (refusal !== undefined) {
    return refusal;
  }
  const target = version ?? lookup(name)?.defaultVersion;
  state.extensions.forEach((item, at) => {
    if (item.name === name) {
      const { version: _pinned, ...rest } = item;
      state.extensions[at] = target === undefined ? rest : { ...rest, version: target };
    }
  });
  return undefined;
};

/** What a declared extension provides in its schema. */
interface Provision {
  readonly entry: ExtensionEntry;
  readonly schema: string;
}

/** Whether `value`, a model type or the type name of a cast, is a type of the extension. */
const isTypeOf = ({ entry, schema }: Provision, value: unknown): boolean =>
  isRecord(value) &&
  value["kind"] !== "enum" &&
  value["userDefined"] !== true &&
  (value["schema"] ?? defaultNamespace) === schema &&
  entry.types.some((type) => type.name === value["name"]);

/**
 * Whether the call resolves to a function of the extension. Resolved calls to extension functions
 * carry their schema; unqualified ones are built-in. A declared function of that name wins.
 */
const isCallOf = (state: ExtensionStructure, { entry, schema }: Provision, call: Node): boolean => {
  if (call["schema"] !== schema) {
    return false;
  }
  const declared = [
    ...callableFunctions(state.functions.values()),
    ...state.declaredExternalFunctions,
  ].some((fn) => fn.identity.schema === schema && fn.name === call["name"]);
  const count = Array.isArray(call["arguments"]) ? call["arguments"].length : undefined;
  return (
    !declared &&
    entry.functions.some((fn) => fn.name === call["name"] && acceptsExtensionCall(fn, count))
  );
};

/** Whether a type or a function call of the extension occurs in `value`. */
const occurs = (state: ExtensionStructure, provision: Provision, value: unknown): boolean => {
  if (Array.isArray(value)) {
    return value.some((item) => occurs(state, provision, item));
  }
  if (!isRecord(value)) {
    return false;
  }
  if (value["_tag"] === "FunctionCall" && isCallOf(state, provision, value)) {
    return true;
  }
  return Object.entries(value).some(
    ([key, item]) =>
      ((key === "type" || key === "dataType") && isTypeOf(provision, item)) ||
      occurs(state, provision, item),
  );
};

/** The type `value` with the schema `to`, which `public` leaves out as the model writes it. */
const retyped = (value: Node, to: string): Node => {
  const { schema: _schema, ...rest } = value;
  return to === defaultNamespace ? rest : { ...rest, schema: to };
};

/** `value` with the types and calls of the extension moved to the schema `to`. */
const movedTo = (
  state: ExtensionStructure,
  provision: Provision,
  to: string,
  value: unknown,
): unknown => {
  const walk = (item: unknown, key?: string): unknown => {
    if (Array.isArray(item)) {
      const items = item.map((entry) => walk(entry, key));
      return items.some((entry, at) => entry !== item[at]) ? items : item;
    }
    if (!isRecord(item)) {
      return item;
    }
    if (
      (key === "type" || key === "dataType" || key === "signature") &&
      isTypeOf(provision, item)
    ) {
      return retyped(item, to);
    }
    const next = mapChildren(item, walk) as Node;
    return next["_tag"] === "FunctionCall" && isCallOf(state, provision, next)
      ? { ...next, schema: to }
      : next;
  };
  return walk(value);
};

/**
 * `ALTER EXTENSION … SET SCHEMA` (ADR 0061 Decision 13, planner item 4), in PostgreSQL's order
 * (`AlterExtensionNamespace`, `extension.c`): the extension, the schema, then nothing to do when it
 * is there already, then relocatability. A catalog extension moves with the types and functions the
 * model names through it. One the catalog does not list moves alone: its `DECLARE EXTERNAL` objects
 * stay where they are declared.
 */
export const setExtensionSchema = (
  state: ExtensionStructure & { readonly namespaces: ReadonlyMap<string, unknown> },
  name: string,
  schema: string,
  lookup: CatalogLookup = extensionByName,
  moved: (readonly [string, string])[] = [],
): Refusal | undefined => {
  const refusal = notManaged(state, name);
  if (refusal !== undefined) {
    return refusal;
  }
  // A fixed schema such as `pg_catalog` exists although no document declares it.
  const fixed = fixedExtensionSchema(name);
  if (fixed !== undefined && schema === fixed) {
    return undefined;
  }
  if (!state.namespaces.has(schema)) {
    return {
      code: "UndeclaredNamespace",
      missing: JSON.stringify(["namespace", schema]),
      reason: `schema "${schema}" does not exist, or no earlier statement declares it`,
    };
  }
  const extension = state.extensions.find((item) => item.name === name)!;
  const from = extensionSchema(extension);
  if (from === schema) {
    return undefined;
  }
  const entry = lookup(name);
  // `plpgsql` and the procedural languages are not relocatable: their control files fix `pg_catalog`.
  if ((entry !== undefined && !entry.relocatable) || fixed !== undefined) {
    return {
      code: "IncompatibleChange",
      reason: `extension "${name}" does not support SET SCHEMA`,
    };
  }
  const restore = saved(state);
  const members = moveMembers(state, name, from, schema);
  if ("code" in members) {
    restore();
    return members;
  }
  moved.push(...members);
  if (entry !== undefined) {
    moveProvision(state, { entry, schema: from }, schema);
  }
  state.extensions.forEach((item, at) => {
    if (item.name === name) {
      state.extensions[at] = { ...item, schema };
    }
  });
  return undefined;
};

/** Every object of the model that names a type or function of the extension, requalified. */
const moveProvision = (state: ExtensionStructure, provision: Provision, to: string): void => {
  const move = <T>(item: T): T => movedTo(state, provision, to, item) as T;
  const rekey = <T>(map: Map<string, T> | undefined, key: (item: T, was: string) => string) => {
    if (map === undefined) {
      return;
    }
    const entries = [...map].map(([was, item]) => {
      const next = move(item);
      return [key(next, was), next] as const;
    });
    map.clear();
    entries.forEach(([at, item]) => map.set(at, item));
  };
  const same = (_item: unknown, was: string) => was;
  rekey(state.relations, same);
  rekey(state.views, same);
  rekey(state.domains, same);
  rekey(state.types, same);
  rekey(state.triggers, same);
  rekey(state.tableIndexes, same);
  rekey(state.indexes, same);
  rekey(state.eventTriggers, same);
  rekey(state.rules, (item: DatabaseRule) => ruleKey(item));
  rekey(state.policies, (item: DatabasePolicy) => policyKey(item));
  const functions = new Map<string, string>();
  rekey(state.functions, (item: DatabaseFunction, was) => {
    const at = functionKey(item);
    functions.set(was, at);
    return at;
  });
  // The key of a provided object is `[catalog, schema, name, …]`; a function's signature is requalified too.
  const keyOf = (key: string) => {
    const at: unknown = JSON.parse(key);
    return Array.isArray(at)
      ? JSON.stringify([
          at[0],
          at[1] === provision.schema ? to : at[1],
          at[2],
          ...at.slice(3).map((signature) => move({ signature }).signature),
        ])
      : key;
  };
  const moved = [...state.comments].map(([slot, text]) => {
    // A security label is read as the slot of its object, then written back with its provider.
    const label = readLabelSlot(slot);
    const parts: unknown[] = label?.slot.slice() ?? JSON.parse(slot);
    const owner =
      Array.isArray(parts) && parts[0] === "function" ? functions.get(String(parts[1])) : undefined;
    const provided =
      parts[0] === "provided" && parts[1] === provision.entry.name && typeof parts[3] === "string";
    const next = provided
      ? [...parts.slice(0, 3), keyOf(parts[3] as string)]
      : owner === undefined
        ? parts
        : [parts[0], owner, ...parts.slice(2)];
    return [
      label === undefined ? JSON.stringify(next) : labelSlot(label.provider, JSON.stringify(next)),
      text,
    ] as const;
  });
  state.comments.clear();
  moved.forEach(([slot, text]) => state.comments.set(slot, text));
};

/** Whether the index relies on an access method or operator class of the extension. */
const indexUses = (
  { entry }: Provision,
  columns: DatabaseTable["columns"],
  index: DatabaseIndex,
  declared: ClassScope,
): boolean => {
  const method = String(index.options?.[methodOption] ?? "btree");
  if (accessMethodExtension(method)?.name === entry.name) {
    return true;
  }
  return (index.terms as unknown as readonly Node[]).some((term) => {
    const opclass = term["opclass"];
    if (typeof opclass === "string") {
      const schema = term["opclassSchema"];
      return (
        writtenClassExtension(method, {
          name: opclass,
          ...(typeof schema === "string" ? { schema } : {}),
        }) === entry.name
      );
    }
    // A column term without a class may rely on the extension's default class for its type.
    const column = termColumn(term["expression"] as unknown as Expression);
    const type = columns.find((item) => item.name === column)?.dataType as unknown as
      | DataType
      | undefined;
    return (
      type !== undefined &&
      !isEnumDataType(type) &&
      extensionColumnDefault(method, type, declared)?.extension.name === entry.name
    );
  });
};

/**
 * The functions and procedures written in a language that `extension` provides: `plpgsql` for its
 * extension (ADR 0061 Decision 13.4), the languages of the catalog entry for the others (ADR 0073
 * Decision 6.2). PostgreSQL's dependency is on the language.
 */
const languageUsers = (
  state: ExtensionStructure,
  extension: DatabaseExtension,
): readonly DatabaseFunction[] => {
  const names =
    extension.name === defaultExtension.name
      ? [defaultExtension.name]
      : (extensionByName(extension.name)?.languages ?? []).map((language) => language.name);
  return [...state.functions.values()].filter((fn) =>
    names.includes(fn.definition["language"] as string),
  );
};

/**
 * The dictionaries (by `textSearchKey`, with their template) whose template `extension` provides:
 * PostgreSQL's dependency of a dictionary is on its template.
 */
const dictionaryUsers = (
  state: ExtensionStructure,
  extension: DatabaseExtension,
): readonly { readonly key: string; readonly label: string; readonly template: string }[] => {
  const schema = extensionSchema(extension);
  const provided = extensionByName(extension.name)?.textSearch ?? [];
  return [...(state.textSearch ?? [])].flatMap(([key, item]) => {
    const template = item.kind === "dictionary" ? dictionaryTemplate(item) : undefined;
    return template !== undefined &&
      template.schema === schema &&
      provided.some((entry) => entry.kind === "template" && entry.name === template.name)
      ? [
          {
            key,
            label: `text search dictionary ${item.identity.schema}.${item.identity.name}`,
            template: template.name,
          },
        ]
      : [];
  });
};

/**
 * What the members of operator families and classes name of the extension: its functions, its
 * operators, its families as sort families and its types.
 */
const memberTests = (state: ExtensionStructure, provision: Provision) => {
  const { entry, schema } = provision;
  const typed = (member: { readonly left?: unknown; readonly right?: unknown }) =>
    isTypeOf(provision, member.left) || isTypeOf(provision, member.right);
  return {
    function: (member: ModelFunctionMember) =>
      typed(member) ||
      isCallOf(state, provision, {
        arguments: member.function.arguments,
        name: member.function.name,
        schema: member.function.schema,
      }),
    operator: (member: ModelOperatorMember) =>
      typed(member) ||
      (member.operator.schema === schema &&
        entry.operators.some((item) => item.name === member.operator.name)) ||
      (member.orderFamily?.schema === schema &&
        entry.operatorFamilies.some(
          (item) => item.method === "btree" && item.name === member.orderFamily?.name,
        )),
  };
};

/** The first object that uses the extension, as messages write it. */
const userOf = (
  state: ExtensionStructure,
  extension: DatabaseExtension,
  dropping: ReadonlySet<string>,
): string | undefined => {
  const requiring = [...state.extensions, ...state.externalExtensions].find(
    (item) =>
      !dropping.has(item.name) && extensionByName(item.name)?.requires.includes(extension.name),
  );
  if (requiring !== undefined) {
    return `extension ${writtenName(requiring.name)}`;
  }
  const language = languageUsers(state, extension)[0];
  if (language !== undefined) {
    return functionLabel(language);
  }
  const dictionary = dictionaryUsers(state, extension)[0];
  if (dictionary !== undefined) {
    return dictionary.label;
  }
  const server = extensionServers(state.foreignData?.values() ?? [], extension.name)[0];
  if (server !== undefined) {
    return `server ${server.server}`;
  }
  const entry = extensionByName(extension.name);
  if (entry === undefined) {
    return undefined;
  }
  const provision = { entry, schema: extensionSchema(extension) };
  for (const [key, indexes] of state.tableIndexes) {
    // The default class of a materialized view column follows its type, which the table that the
    // view reads already holds (a view with such a column depends on that table's column).
    const table = state.relations.get(key);
    const holder = table ?? state.views.get(key)!;
    const index = indexes.find((item) =>
      indexUses(provision, table?.columns ?? [], item, { families: state.operatorFamilies }),
    );
    if (index !== undefined) {
      return `index ${holder.identity.schema}.${index.name}`;
    }
  }
  for (const [user, value] of typeUsers(state)) {
    if (occurs(state, provision, value)) {
      return user;
    }
  }
  const [owning] = classesOwning(
    state.operatorFamilies?.values(),
    state.accessMethods ?? new Map(),
    memberTests(state, provision),
  );
  if (owning !== undefined) {
    return `operator class ${owning.class.identity.schema}.${owning.class.identity.name} for access method ${owning.family.method}`;
  }
  for (const [what, functions] of [
    ["function", [...state.functions.values()]],
    ["external function", state.declaredExternalFunctions],
  ] as const) {
    const fn = functions.find((item) => item.signature.some((type) => isTypeOf(provision, type)));
    if (fn !== undefined) {
      return `${what} ${fn.identity.schema}.${fn.name}`;
    }
  }
  return undefined;
};

/** What `DROP EXTENSION … CASCADE` drops besides the extension, found before anything changes. */
interface Dependents {
  readonly classes: readonly OwnedUse[];
  readonly columns: readonly { readonly column: string; readonly table: string }[];
  readonly dictionaries: readonly string[];
  readonly functions: ReadonlyMap<string, string>;
  readonly indexes: readonly TableIdentity[];
  readonly policies: readonly DatabasePolicy[];
  readonly rules: readonly DatabaseRule[];
  /** The servers on a wrapper of the extension. */
  readonly servers: readonly string[];
  readonly statistics: readonly DatabaseStatistics[];
  readonly views: readonly string[];
}

const label = ({ name, schema }: TableIdentity): string => `${schema}.${name}`;

/**
 * The objects that use the extension, as `CASCADE` drops them: the columns of its types (not their
 * tables), the functions that name them, the views, policies, rules and indexes that use it. Any
 * other user, and an external object, refuses: the model does not drop it.
 */
const dependentsOf = (
  state: ExtensionStructure,
  extension: DatabaseExtension,
  indexes: readonly TableIdentity[],
): Dependents | Refusal => {
  const entry = extensionByName(extension.name);
  const found = {
    classes: [] as OwnedUse[],
    columns: [] as { column: string; table: string }[],
    dictionaries: dictionaryUsers(state, extension).map((item) => item.key),
    functions: new Map<string, string>(),
    indexes: [...indexes],
    policies: [] as DatabasePolicy[],
    rules: [] as DatabaseRule[],
    servers: extensionServers(state.foreignData?.values() ?? [], extension.name).map(
      (item) => item.server,
    ),
    statistics: [] as DatabaseStatistics[],
    views: [] as string[],
  };
  for (const fn of languageUsers(state, extension)) {
    found.functions.set(functionKey(fn), label(fn.identity));
  }
  if (entry === undefined) {
    return found;
  }
  const provision = { entry, schema: extensionSchema(extension) };
  const named = new Set(indexes.map(tableKey));
  for (const [key, list] of state.tableIndexes) {
    const table = state.relations.get(key);
    for (const index of list) {
      const identity = relationIdentity(indexHolder(state, key).identity.schema, index.name);
      if (
        !named.has(tableKey(identity)) &&
        indexUses(provision, table?.columns ?? [], index, { families: state.operatorFamilies })
      ) {
        found.indexes.push(identity);
        named.add(tableKey(identity));
      }
    }
  }
  const dropped = new Set(found.indexes.map((identity) => label(identity)));
  for (const use of classesOwning(
    state.operatorFamilies?.values(),
    state.accessMethods ?? new Map(),
    memberTests(state, provision),
  )) {
    found.classes.push(use);
  }
  for (const [user, value, owner] of typeUsers(state)) {
    if (user.startsWith("index ") && dropped.has(user.slice("index ".length))) {
      continue;
    }
    if (!occurs(state, provision, value)) {
      continue;
    }
    const reason = `${user} depends on extension ${writtenName(extension.name)}`;
    if (
      owner?.kind === "column" &&
      (isTypeOf(provision, owner.dataType) || occurs(state, provision, owner.dataType))
    ) {
      found.columns.push(owner);
    } else if (owner?.kind === "function") {
      found.functions.set(owner.key, label(state.functions.get(owner.key)!.identity));
    } else if (owner?.kind === "operatorClass") {
      found.classes.push(owner);
    } else if (owner?.kind === "view") {
      found.views.push(owner.key);
    } else if (owner?.kind === "policy") {
      found.policies.push(owner.policy);
    } else if (owner?.kind === "rule") {
      found.rules.push(owner.rule);
    } else if (owner?.kind === "statistics") {
      found.statistics.push(owner.statistics);
    } else {
      return {
        code: "DependentObject",
        reason: `${reason}, and DROP EXTENSION … CASCADE does not drop it in this model`,
      };
    }
  }
  return found;
};

/**
 * `DROP EXTENSION` of the extension `name`, whose dependents in `dropping` go with the statement.
 * It is refused while an object, external ones included, uses it. The plain indexes that depend on
 * it (`ALTER INDEX … DEPENDS ON EXTENSION`) are dropped with it; the index of a key constraint is
 * not, so that the extension is refused without `CASCADE` (checked natively). With `cascade` the
 * objects that use it go too (`dependentsOf`).
 */
const dropOne = (
  state: ExtensionStructure,
  name: string,
  cascade: boolean,
  dropping: ReadonlySet<string>,
  drops: MemberDrops,
): Refusal | undefined => {
  const extension = state.extensions.find((item) => item.name === name)!;
  // The members go first: what they use is no reason to keep the extension (ADR 0061 Decision 13.6).
  const members = dropMembers(state, name, cascade, drops);
  if (members !== undefined) {
    return members;
  }
  const { keys, plain } = dependentIndexes(state, name);
  const key = keys[0];
  if (key !== undefined) {
    return {
      code: "DependentObject",
      reason: `index ${key.schema}.${key.name} depends on extension ${writtenName(name)}`,
    };
  }
  // The indexes that depend on the extension go with it: they use it in no other way.
  const gone = new Set(plain.map((item) => `${item.schema}.${item.name}`));
  const without = {
    ...state,
    tableIndexes: new Map(
      [...state.tableIndexes].map(([table, indexes]) => [
        table,
        indexes.filter(
          (index) => !gone.has(`${indexHolder(state, table).identity.schema}.${index.name}`),
        ),
      ]),
    ),
  };
  const user = userOf(without, extension, dropping);
  let dependents: Dependents = {
    classes: [],
    columns: [],
    dictionaries: [],
    functions: new Map(),
    indexes: plain,
    policies: [],
    rules: [],
    servers: [],
    statistics: [],
    views: [],
  };
  if (user !== undefined) {
    const found =
      cascade && !user.startsWith("extension ")
        ? dependentsOf(without, extension, plain)
        : undefined;
    if (found === undefined || "code" in found) {
      return (
        found ?? {
          code: "DependentObject",
          // PostgreSQL's dependency of a routine is on its language, not on the extension.
          reason: languageUsers(without, extension).some((fn) => user === functionLabel(fn))
            ? `${user} depends on language ${writtenName(name)}`
            : dictionaryUsers(without, extension).some((item) => user === item.label)
              ? `${user} depends on text search template ${dictionaryUsers(without, extension).find((item) => user === item.label)!.template}`
              : extensionServers(state.foreignData?.values() ?? [], name).some(
                    (item) => user === `server ${item.server}`,
                  )
                ? `${user} depends on foreign-data wrapper ${extensionServers(state.foreignData?.values() ?? [], name).find((item) => user === `server ${item.server}`)!.wrapper}`
                : `${user} depends on extension ${writtenName(name)}`,
        }
      );
    }
    dependents = found;
  }
  for (const { class: item, family } of dependents.classes) {
    removeClassWithUses(state, operatorFamilyKey(family), item.identity);
  }
  dependents.dictionaries.forEach((key) => removeTextSearch(state, key));
  dependents.servers.forEach((server) => removeServer(state, server));
  dependents.rules.forEach((rule) => state.rules?.delete(ruleKey(rule)));
  dependents.policies.forEach((policy) => state.policies?.delete(policyKey(policy)));
  dependents.statistics.forEach((item) => state.statistics?.delete(statisticsKey(item)));
  const dropping_ = dropIndexes(state, dependents.indexes, false, cascade);
  if (dropping_ !== undefined) {
    return dropping_;
  }
  for (const { column, table } of dependents.columns) {
    if (!state.relations.has(table)) {
      continue;
    }
    const refused = dropColumn(state, table, column, true, true);
    if (refused !== undefined) {
      return refused;
    }
  }
  const views = dependents.views.filter((view) => state.views.has(view));
  if (views.length > 0) {
    removeViews(state, views);
  }
  const functions = new Map([...dependents.functions].filter(([fn]) => state.functions.has(fn)));
  const droppedFunctions = functions.size > 0 ? dropFunctions(state, functions, true) : undefined;
  if (droppedFunctions !== undefined) {
    return droppedFunctions;
  }
  // The triggers that depend on the extension go with it (`DEPENDS ON EXTENSION`, checked natively).
  dropDependentTriggers(state, name);
  // A materialized view that depends on the extension goes with it, if nothing reads the view.
  const dependent = [...state.views.values()].filter(
    (view) => isMaterialized(view) && viewExtensions(view).includes(name),
  );
  if (dependent.length > 0) {
    const viewDrop = dropViews(
      state,
      dependent.map((view) => view.identity),
      true,
      false,
      cascade,
    );
    if (viewDrop !== undefined) {
      return viewDrop;
    }
  }
  // A member of a family alone goes with what it names of the extension (`AUTO`, checked natively).
  const entry = extensionByName(name);
  if (entry !== undefined) {
    dropLooseMembers(
      state.operatorFamilies,
      state.accessMethods ?? new Map(),
      memberTests(state, { entry, schema: extensionSchema(extension) }),
    );
  }
  for (let at = state.extensions.length - 1; at >= 0; at -= 1) {
    if (state.extensions[at]!.name === name) {
      state.extensions.splice(at, 1);
    }
  }
  state.comments.delete(JSON.stringify(["extension", name]));
  forgetProvided(state.comments, name);
  return undefined;
};

/** What `DROP EXTENSION` takes: the names, `IF EXISTS` and `CASCADE`. */
export interface ExtensionDrop {
  readonly cascade: boolean;
  /** Where a member collation is used, as messages name it; none when absent. */
  readonly collationUsers?: (identity: TableIdentity) => readonly string[];
  /** Drops member schemas, as `DROP SCHEMA` does (`schemaDropper`). */
  readonly dropSchemas: MemberDrops["dropSchemas"];
  readonly ifExists: boolean;
  readonly names: readonly string[];
}

/**
 * `DROP EXTENSION` of a list, all or none (ADR 0061 Decision 13.6). With `ifExists`, a name no
 * statement declares is skipped. The listed extensions may require one another; without `cascade`
 * an extension that requires a listed one refuses, and with it goes too, with what uses it.
 */
export const dropExtensions = (
  state: ExtensionStructure,
  { cascade, collationUsers = () => [], dropSchemas, ifExists, names }: ExtensionDrop,
): Refusal | undefined => {
  const present: string[] = [];
  for (const name of new Set(names)) {
    const refusal = notManaged(state, name);
    if (refusal === undefined) {
      present.push(name);
    } else if (!(ifExists && refusal.missing !== undefined)) {
      return refusal;
    }
  }
  const dropping = new Set(present);
  if (cascade) {
    for (const name of dropping) {
      state.extensions
        .filter((item) => extensionByName(item.name)?.requires.includes(name))
        .forEach((item) => dropping.add(item.name));
    }
  }
  const restore = saved(state);
  for (const name of dropping) {
    const refusal = dropOne(state, name, cascade, dropping, { collationUsers, dropSchemas });
    if (refusal !== undefined) {
      restore();
      return refusal;
    }
  }
  return undefined;
};

/** `DROP EXTENSION … CASCADE` of one extension, which `DROP SCHEMA … CASCADE` of its schema does. */
export const dropExtension = (
  state: ExtensionStructure,
  name: string,
  drops: MemberDrops,
): Refusal | undefined =>
  dropExtensions(state, { cascade: true, ...drops, ifExists: false, names: [name] });

/** The columns and tables that a `DROP EXTENSION` drops from `state`, which is left as it was. */
export const extensionDropLosses = (
  state: ExtensionStructure,
  drop: ExtensionDrop,
): {
  readonly columns: readonly { readonly column: string; readonly table: TableIdentity }[];
  readonly tables: readonly TableIdentity[];
} => {
  const before = [...state.relations].map(([key, table]) => [key, table] as const);
  const restore = saved(state);
  const refusal = dropExtensions(state, drop);
  const kept = state.relations;
  const losses =
    refusal === undefined
      ? {
          columns: before.flatMap(([key, table]) =>
            kept.has(key)
              ? table.columns
                  .filter(
                    (column) => !kept.get(key)!.columns.some((item) => item.name === column.name),
                  )
                  .map((column) => ({ column: column.name, table: table.identity }))
              : [],
          ),
          tables: before.filter(([key]) => !kept.has(key)).map(([, table]) => table.identity),
        }
      : { columns: [], tables: [] };
  restore();
  return losses;
};
