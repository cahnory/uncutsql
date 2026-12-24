// The managed scope of a run (ADR 0024 Decision 4, ADR 0073 Decision 17.1): the namespaces the model
// holds, and the database-wide objects it holds, by the model's keys.
import { defaultPrivilegesKey, privilegesKey } from "@uncutsql/core";
import type { DatabaseExternals, DatabaseSchema } from "@uncutsql/core";
import { compareCodePoints, stableJson } from "@uncutsql/core/utils";

/** The database-wide objects the model holds, by kind. */
export interface HeldObjects {
  readonly accessMethods: readonly string[];
  /** `privilegesKey` of the built-in objects whose access list is read (planner decision J6). */
  readonly builtins: readonly string[];
  /** `castKey`: the model's source and target types. */
  readonly casts: readonly string[];
  /**
   * `defaultPrivilegesKey` of the entries without schema of roles other than the migration role
   * that are read (planner decision J6).
   */
  readonly defaultPrivileges: readonly string[];
  /**
   * The external publications of the run (ADR 0073 Decision 17.2): only their members of managed
   * tables are read. Never created, dropped or compared otherwise.
   */
  readonly externalPublications: readonly string[];
  readonly languages: readonly string[];
  readonly publications: readonly string[];
  readonly servers: readonly string[];
  readonly subscriptions: readonly string[];
  /** `transformKey`: the model's type and language. */
  readonly transforms: readonly string[];
  /** The role as `inspect` gives it, then the server. */
  readonly userMappings: readonly (readonly [string, string])[];
  readonly wrappers: readonly string[];
}

/** Every database-wide object: for `extract`, which has no model, and for nothing else. */
export const everyObject = "every";

export interface Scope {
  readonly namespaces: readonly string[];
  readonly objects: HeldObjects | typeof everyObject;
}

/** No database-wide object: the scope of an empty model. */
export const noObjects: HeldObjects = {
  accessMethods: [],
  builtins: [],
  casts: [],
  defaultPrivileges: [],
  externalPublications: [],
  languages: [],
  publications: [],
  servers: [],
  subscriptions: [],
  transforms: [],
  userMappings: [],
  wrappers: [],
};

/** The key of a cast, by the model's types. */
export const castKey = (source: unknown, target: unknown): string => stableJson([source, target]);

/** The key of a transform, by the model's type and language. */
export const transformKey = (type: unknown, language: string): string =>
  stableJson([type, language]);

/**
 * The database-wide objects `model` holds, and the external publications that `externals` declare
 * or that its members name.
 */
export const heldObjects = (model: DatabaseSchema, externals?: DatabaseExternals): HeldObjects => {
  const foreign = model.foreignData ?? [];
  return {
    accessMethods: (model.accessMethods ?? []).map(({ name }) => name),
    // A list on a language or in `pg_catalog`; a key that names no built-in object reads nothing.
    builtins: (model.privileges ?? []).flatMap(({ target }) =>
      target.kind === "language" ||
      ("identity" in target &&
        "schema" in target.identity &&
        target.identity.schema === "pg_catalog")
        ? [privilegesKey(target)]
        : [],
    ),
    casts: (model.casts ?? []).map(({ source, target }) => castKey(source, target)),
    defaultPrivileges: (model.defaultPrivileges ?? []).flatMap((entry) =>
      entry.schema === undefined && entry.role !== "CURRENT_USER"
        ? [defaultPrivilegesKey(entry)]
        : [],
    ),
    externalPublications: [
      ...new Set([
        ...(externals?.publications ?? []).map(({ name }) => name),
        ...(model.publicationMembers ?? []).map(({ publication }) => publication),
      ]),
    ].toSorted(compareCodePoints),
    languages: (model.languages ?? []).map(({ name }) => name),
    publications: (model.publications ?? []).map(({ name }) => name),
    servers: foreign.flatMap((item) => (item.kind === "server" ? [item.name] : [])),
    subscriptions: (model.subscriptions ?? []).map(({ name }) => name),
    transforms: (model.transforms ?? []).map(({ language, type }) => transformKey(type, language)),
    userMappings: foreign.flatMap((item) =>
      item.kind === "userMapping" ? [[item.role, item.server] as const] : [],
    ),
    wrappers: foreign.flatMap((item) => (item.kind === "foreignDataWrapper" ? [item.name] : [])),
  };
};

/** A listing of the database-wide objects, with the lists J6 reads only when held or changed. */
export interface DatabaseWide extends HeldObjects {
  /** By `privilegesKey`: the text of each list that differs from its default. */
  readonly builtinLists: ReadonlyMap<string, string>;
  /** By `defaultPrivilegesKey`: the items of each entry without schema of another role. */
  readonly defaultPrivilegeLists: ReadonlyMap<string, string>;
}

/**
 * The scope after a script: the objects of `held` that `after` still lists, plus those that `before`
 * did not list; and the built-in objects and default privileges of `held` with those whose list the
 * script changed.
 */
export const grownObjects = (
  held: HeldObjects,
  before: DatabaseWide,
  after: DatabaseWide,
): HeldObjects => {
  const grown = <A extends string>(
    keep: readonly A[],
    old: readonly A[],
    found: readonly A[],
  ): readonly A[] => found.filter((key) => keep.includes(key) || !old.includes(key));
  const pairKey = (pair: readonly [string, string]) => JSON.stringify(pair);
  const keptPairs = held.userMappings.map(pairKey);
  const oldPairs = before.userMappings.map(pairKey);
  const changed = (
    keep: readonly string[],
    keys: readonly string[],
    old: ReadonlyMap<string, string>,
    found: ReadonlyMap<string, string>,
  ): readonly string[] => [
    ...new Set([...keep, ...keys.filter((key) => found.get(key) !== old.get(key))]),
  ];
  return {
    accessMethods: grown(held.accessMethods, before.accessMethods, after.accessMethods),
    builtins: changed(held.builtins, after.builtins, before.builtinLists, after.builtinLists),
    casts: grown(held.casts, before.casts, after.casts),
    defaultPrivileges: changed(
      held.defaultPrivileges,
      after.defaultPrivileges,
      before.defaultPrivilegeLists,
      after.defaultPrivilegeLists,
    ),
    externalPublications: held.externalPublications,
    languages: grown(held.languages, before.languages, after.languages),
    publications: grown(held.publications, before.publications, after.publications),
    servers: grown(held.servers, before.servers, after.servers),
    subscriptions: grown(held.subscriptions, before.subscriptions, after.subscriptions),
    transforms: grown(held.transforms, before.transforms, after.transforms),
    userMappings: after.userMappings.filter(
      (pair) => keptPairs.includes(pairKey(pair)) || !oldPairs.includes(pairKey(pair)),
    ),
    wrappers: grown(held.wrappers, before.wrappers, after.wrappers),
  };
};

/**
 * `scope` with the built-in lists and default privileges of `desired` added, for the last migration
 * of an up run (planner decision J6): a list the database already had is not changed by the script
 * that sets it, so the script alone would not hold it. Other kinds are not widened.
 */
export const withHeldLists = (scope: Scope, desired: HeldObjects): Scope => {
  if (scope.objects === everyObject) {
    return scope;
  }
  return {
    namespaces: scope.namespaces,
    objects: {
      ...scope.objects,
      builtins: [...new Set([...scope.objects.builtins, ...desired.builtins])],
      defaultPrivileges: [
        ...new Set([...scope.objects.defaultPrivileges, ...desired.defaultPrivileges]),
      ],
    },
  };
};
