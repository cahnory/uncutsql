// Role references (ADR 0074 Decisions 3.2, 3.4 and 4.4): the one resolver every role a statement
// names goes through, the list of the role references of each statement, and the references the
// model holds, which a rename follows and a drop is refused for.
import type {
  DatabaseForeignData,
  DatabaseFunction,
  DatabasePolicy,
  DatabasePublication,
  DatabaseStatistics,
  DatabaseSubscription,
  DatabaseTable,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import { isOwnerWord } from "../codecs/alter-table.ts";
import type { Statement } from "../codecs/schema.ts";
import { modelTypeName } from "../codecs/type-name.ts";
import { identitySequenceNameOf } from "../migration/names.ts";
import { namesRole, replaceAccessRole } from "./access-lists.ts";
import type { AccessItem } from "./access-lists.ts";
import { builtinRoles } from "./builtin-catalog.ts";
import { changeOwner, recordedAccess, renameAccessRole } from "./cluster-privileges.ts";
import {
  defaultPrivilegeDependents,
  renameRoleDefaultPrivileges,
} from "./default-privilege-entries.ts";
import type { DefaultPrivilegesState } from "./default-privilege-entries.ts";
import {
  functionLabel,
  labelOf,
  optionalBag,
  qualifiedName,
  shown,
  slots,
} from "./extension-members.ts";
import { bagName, mapOf, setItem } from "./extension-structure.ts";
import type { ExtensionStructure, Item, Slot } from "./extension-structure.ts";
import { userMappingId } from "./foreign-data.ts";
import { defaultNamespace, identityOfKey, ownerOption } from "./identity.ts";
import { identitySequenceColumnOf, readPrivilegeSlot } from "./label-slots.ts";
import { privilegeVerb } from "./privilege-targets.ts";
import type { RoleMembership } from "./role-statements.ts";

/** One role a statement names, with the statement as its message words it. */
export interface RoleReference {
  /** `PUBLIC` is accepted: a policy `TO` list and a user mapping `FOR`. */
  readonly allowsPublic: boolean;
  /** The role as the model records it: a folded name, or one of the words for the running role. */
  readonly role: string;
  /** The statement up to the role, as `UndeclaredServer` messages write it. */
  readonly verb: string;
}

/** The roles that exist where a statement runs. */
export interface RoleScope {
  /** The roles of `environment.roles` at the statement. */
  readonly environment: readonly { readonly name: string }[];
  /** The external roles declared so far, and those the environment seeds. */
  readonly externals: readonly { readonly name: string }[];
}

export type RoleResolution =
  | {
      /** `current` is the migration role, `public` is PUBLIC, and `external` is recorded as a use. */
      readonly kind: "current" | "environment" | "external" | "predefined" | "public";
    }
  | {
      readonly code: "IncompatibleChange" | "UndeclaredRole";
      readonly message: string;
    };

/**
 * Resolves a role in the order of Decision 3.2: the words for the running role, `PUBLIC`
 * (where PostgreSQL accepts it), the reserved name `none`, a predefined role, an external role,
 * then a role of the environment. `UndeclaredRole` is `<verb>: role "x" does not exist`.
 */
export const resolveRole = (reference: RoleReference, scope: RoleScope): RoleResolution => {
  const { role } = reference;
  if (role === "USER" || isOwnerWord(role)) {
    return { kind: "current" };
  }
  // The word `PUBLIC` and a role named `public` are one to PostgreSQL; elsewhere `PUBLIC` is a name.
  if (role === "public" || (role === "PUBLIC" && reference.allowsPublic)) {
    return reference.allowsPublic
      ? { kind: "public" }
      : { code: "UndeclaredRole", message: `${reference.verb}: role "public" does not exist` };
  }
  if (role === "none") {
    return {
      code: "IncompatibleChange",
      message: `${reference.verb}: role name "none" is reserved`,
    };
  }
  if (builtinRoles().includes(role)) {
    return { kind: "predefined" };
  }
  if (scope.externals.some((item) => item.name === role)) {
    return { kind: "external" };
  }
  if (scope.environment.some((item) => item.name === role)) {
    return { kind: "environment" };
  }
  return { code: "UndeclaredRole", message: `${reference.verb}: role "${role}" does not exist` };
};

/**
 * A role PostgreSQL reads as a plain name rather than a role specification: a word for a role is
 * only a role that does not exist. `undefined` when none resolves.
 */
export const resolvePlainRole = (
  role: string,
  scope: RoleScope,
): "environment" | "external" | "predefined" | undefined => {
  if (isOwnerWord(role) || role === "USER" || role === "none") {
    return undefined;
  }
  const found = resolveRole({ allowsPublic: false, role, verb: "" }, scope);
  return "code" in found ? undefined : (found.kind as "environment" | "external" | "predefined");
};

export const schemaQualified = (name: string, schema: string | undefined) =>
  schema === undefined ? name : `${schema}.${name}`;

const owner = (verb: string, role: string): RoleReference => ({
  allowsPublic: false,
  role,
  verb: `${verb} OWNER TO`,
});

const grantees = (
  verb: string,
  roles: readonly (
    | { readonly _tag: "Public" }
    | { readonly _tag: "Role"; readonly role: string }
  )[],
): readonly RoleReference[] =>
  roles.flatMap((grantee) =>
    grantee._tag === "Role" ? [{ allowsPublic: true, role: grantee.role, verb }] : [],
  );

/** The routine words, as written in the statement. */
const routineNoun = (word: string): string => word.toUpperCase();

/**
 * The roles a statement names, in the order PostgreSQL reads them: the owner of every `OWNER TO`,
 * `AUTHORIZATION`, the `OWNED BY` of `ALL IN TABLESPACE`, the roles of a policy and the role of a
 * user mapping. A statement that names none gives `[]`.
 */
export const roleReferences = (statement: Statement): readonly RoleReference[] => {
  switch (statement._tag) {
    case "AlterTable": {
      const verb = `ALTER ${statement.foreign === true ? "FOREIGN TABLE" : "TABLE"} ${schemaQualified(statement.table, statement.schema)}`;
      return statement.actions.flatMap((action) =>
        action._tag === "OwnerTo" ? [owner(verb, action.role)] : [],
      );
    }
    case "AlterView":
      return statement.action._tag === "OwnerTo"
        ? [
            owner(
              `ALTER VIEW ${schemaQualified(statement.name, statement.schema)}`,
              statement.action.role,
            ),
          ]
        : [];
    case "AlterMaterializedView": {
      const verb = `ALTER MATERIALIZED VIEW ${schemaQualified(statement.name, statement.schema)}`;
      return statement.actions.flatMap((action) =>
        action._tag === "OwnerTo" ? [owner(verb, action.role)] : [],
      );
    }
    case "AlterTableMoveAll":
    case "AlterIndexMoveAll":
    case "AlterMaterializedViewMoveAll": {
      const noun =
        statement._tag === "AlterTableMoveAll"
          ? "TABLE"
          : statement._tag === "AlterIndexMoveAll"
            ? "INDEX"
            : "MATERIALIZED VIEW";
      return (statement.owners ?? []).map((role) => ({
        allowsPublic: false,
        role,
        verb: `ALTER ${noun} ALL IN TABLESPACE ${statement.tablespace} OWNED BY`,
      }));
    }
    case "AlterSequenceOwner":
      return [
        owner(
          `ALTER SEQUENCE ${schemaQualified(statement.name, statement.schema)}`,
          statement.role,
        ),
      ];
    case "AlterSchemaOwner":
      return [owner(`ALTER SCHEMA ${statement.name}`, statement.role)];
    case "AlterFunctionOwner":
      return [
        owner(
          `ALTER ${routineNoun(statement.routine)} ${schemaQualified(statement.name, statement.schema)}`,
          statement.role,
        ),
      ];
    case "AlterTypeOwner":
      return [
        owner(`ALTER TYPE ${schemaQualified(statement.name, statement.schema)}`, statement.role),
      ];
    case "AlterDomainOwner":
      return [
        owner(`ALTER DOMAIN ${schemaQualified(statement.name, statement.schema)}`, statement.role),
      ];
    case "AlterCollationOwner":
      return [
        owner(
          `ALTER COLLATION ${schemaQualified(statement.name, statement.schema)}`,
          statement.role,
        ),
      ];
    case "AlterLargeObject":
      return [owner(`ALTER LARGE OBJECT ${statement.oid}`, statement.role)];
    // A large object is refused after its roles; other targets resolve theirs with their objects.
    // The command resolves them, in the order PostgreSQL does.
    case "AlterDefaultPrivileges":
      return [];
    case "GrantPrivileges":
    case "RevokePrivileges": {
      if (statement.target.kind !== "LARGE OBJECT") {
        return [];
      }
      const verb = privilegeVerb(statement);
      return [
        ...(statement.grantedBy === undefined
          ? []
          : [{ allowsPublic: false, role: statement.grantedBy, verb }]),
        ...grantees(verb, statement.grantees),
      ];
    }
    case "AlterEventTriggerOwner":
      return [owner(`ALTER EVENT TRIGGER ${statement.name}`, statement.role)];
    case "AlterStatisticsOwner":
      return [
        owner(
          `ALTER STATISTICS ${schemaQualified(statement.name, statement.schema)}`,
          statement.role,
        ),
      ];
    case "AlterOperatorOwner":
      return [
        owner(
          `ALTER OPERATOR ${schemaQualified(statement.name, statement.schema)}`,
          statement.role,
        ),
      ];
    case "AlterOperatorClassOwner":
    case "AlterOperatorFamilyOwner":
      return [
        owner(
          `ALTER OPERATOR ${statement._tag === "AlterOperatorClassOwner" ? "CLASS" : "FAMILY"} ${schemaQualified(statement.name, statement.schema)} USING ${statement.method}`,
          statement.role,
        ),
      ];
    case "AlterConversionOwner":
      return [
        owner(
          `ALTER CONVERSION ${schemaQualified(statement.name, statement.schema)}`,
          statement.role,
        ),
      ];
    case "AlterLanguageOwner":
      return [owner(`ALTER LANGUAGE ${statement.name}`, statement.role)];
    case "AlterTextSearchOwner":
      return [
        owner(
          `ALTER TEXT SEARCH ${statement.kind.toUpperCase()} ${schemaQualified(statement.name, statement.schema)}`,
          statement.role,
        ),
      ];
    case "AlterForeignDataWrapperOwner":
      return [owner(`ALTER FOREIGN DATA WRAPPER ${statement.name}`, statement.role)];
    case "AlterServerOwner":
      return [owner(`ALTER SERVER ${statement.name}`, statement.role)];
    case "AlterPublicationOwner":
      return [owner(`ALTER PUBLICATION ${statement.name}`, statement.role)];
    case "AlterSubscriptionOwner":
      return [owner(`ALTER SUBSCRIPTION ${statement.name}`, statement.role)];
    case "CreateSchema":
      return statement.authorization === undefined
        ? []
        : [
            {
              allowsPublic: false,
              role: statement.authorization,
              verb: `CREATE SCHEMA${statement.name === undefined ? "" : ` ${statement.name}`} AUTHORIZATION`,
            },
          ];
    case "CreatePolicy":
      return grantees(
        `CREATE POLICY ${statement.name} ON ${schemaQualified(statement.table, statement.schema)}`,
        statement.roles ?? [],
      );
    case "AlterPolicyChange":
      return grantees(
        `ALTER POLICY ${statement.name} ON ${schemaQualified(statement.table, statement.schema)}`,
        statement.roles ?? [],
      );
    case "CreateUserMapping":
      return [
        {
          allowsPublic: true,
          role: statement.role,
          verb: `CREATE USER MAPPING FOR ${statement.role} SERVER ${statement.server}`,
        },
      ];
    case "AlterUserMapping":
      return [
        {
          allowsPublic: true,
          role: statement.role,
          verb: `ALTER USER MAPPING FOR ${statement.role} SERVER ${statement.server}`,
        },
      ];
    case "DropUserMapping":
      // `IF EXISTS` skips a role that does not exist (`RemoveUserMapping`).
      return statement.ifExists === true
        ? []
        : [
            {
              allowsPublic: true,
              role: statement.role,
              verb: `DROP USER MAPPING FOR ${statement.role} SERVER ${statement.server}`,
            },
          ];
    default:
      return [];
  }
};

/** The lists of a replay state that hold a role: the owners, the policies and the user mappings. */
export interface RoleHolders extends ExtensionStructure {
  /** The cluster objects, whose definitions record an owner and access lists. */
  readonly clusterDatabases: Map<string, { readonly [key: string]: SchemaValue } | undefined>;
  readonly clusterParameters: Map<string, { readonly [key: string]: SchemaValue }>;
  readonly clusterTablespaces: Map<string, { readonly [key: string]: SchemaValue } | undefined>;
  /** The replay's comments, which hold the access lists of the objects of the database. */
  readonly comments: Map<string, string>;
  readonly defaultPrivileges: DefaultPrivilegesState;
  /** The role that created each extension, where replay knows a named one. */
  readonly extensionOwners: Map<string, string>;
  readonly foreignData: Map<string, DatabaseForeignData>;
  readonly policies: Map<string, DatabasePolicy>;
  readonly publications: Map<string, DatabasePublication>;
  readonly statistics: Map<string, DatabaseStatistics>;
  readonly subscriptions: Map<string, DatabaseSubscription>;
}

export interface Owned {
  /** Tells the object from every other one of the state. */
  readonly id: string;
  /** The key of the owner in the object's options or definition. */
  readonly key: string;
  /** The list of the state that holds the object, or `database` and `tablespace`. */
  readonly kind: string;
  readonly label: () => string;
  /** The key of the object in that list. */
  readonly name: string;
  /**
   * Whether PostgreSQL gives the object its creator as owner: casts, transforms, access methods,
   * text search parsers and templates and user mappings have none, and a sequence a column owns
   * has its table's.
   */
  readonly ownable: boolean;
  readonly owner: unknown;
  /** Records `owner`, or none for the migration role; a cluster object's list follows. */
  readonly replace: (owner: string) => void;
}

const owned = (
  item: object,
  key: string,
  label: () => string,
  set: (next: object) => void,
  keepsEmptyBag = false,
): Pick<Owned, "key" | "label" | "owner" | "replace"> => {
  const name = bagName(item);
  const bag = (item as Record<string, unknown>)[name];
  return {
    key,
    label,
    owner: isRecord(bag) ? bag[key] : undefined,
    replace: (owner) => {
      const { [key]: _was, ...rest } = isRecord(bag) ? bag : {};
      const next = isOwnerWord(owner) ? rest : { ...rest, [key]: owner };
      // The `options` bag of an enum or a view without a key is absent; the other bags stay.
      if (name === "options" && !keepsEmptyBag && Object.keys(next).length === 0) {
        const { [name]: _bag, ...without } = item as Record<string, unknown>;
        set(without);
      } else {
        set({ ...item, [name]: next });
      }
    },
  };
};

const isOwnable = (slot: Slot, item: object): boolean => {
  const { kind, owner } = item as { readonly kind?: unknown; readonly owner?: unknown };
  switch (slot) {
    case "accessMethods":
    case "casts":
    case "transforms":
      return false;
    case "foreignData":
      return kind !== "userMapping";
    case "textSearch":
      return kind !== "parser" && kind !== "template";
    case "sequences":
      // `DatabaseSequence.owner` is the column that owns it.
      return owner === undefined;
    default:
      return true;
  }
};

/** Every object of the state that may record an owner. */
export function* ownedObjects(state: RoleHolders): Generator<Owned> {
  for (const slot of slots) {
    for (const [key, item] of mapOf(state, slot) ?? []) {
      yield {
        ...owned(
          item,
          slot === "collations" ? "owner" : ownerOption,
          () => labelOf(slot as Slot, item),
          (next) => setItem(state, slot, key, next as Item),
          !optionalBag.has(slot as Slot),
        ),
        id: `${slot}\u0000${key}`,
        kind: slot,
        name: key,
        ownable: isOwnable(slot, item),
      };
    }
  }
  const others = [
    ["statistics object", state.statistics],
    ["publication", state.publications],
    ["subscription", state.subscriptions],
  ] as const;
  for (const [noun, map] of others) {
    for (const [key, item] of map as ReadonlyMap<string, object>) {
      const { identity, name } = item as Item;
      yield {
        ...owned(
          item,
          ownerOption,
          () => `${noun} ${identity === undefined ? name : shown(qualifiedName(identity))}`,
          (next) => (map as Map<string, object>).set(key, next),
        ),
        id: `${noun}\u0000${key}`,
        kind: noun,
        name: key,
        ownable: true,
      };
    }
  }
  const cluster = [
    ["database", "DATABASE", state.clusterDatabases],
    ["tablespace", "TABLESPACE", state.clusterTablespaces],
  ] as const;
  for (const [noun, access, definitions] of cluster) {
    for (const [name, definition] of definitions) {
      if (definition !== undefined) {
        yield {
          id: `${noun}\u0000${name}`,
          key: ownerOption,
          kind: noun,
          label: () => `${noun} ${name}`,
          name,
          ownable: true,
          owner: definition[ownerOption],
          replace: (owner) => definitions.set(name, changeOwner(access, definition, owner)),
        };
      }
    }
  }
}

/** The objects of the state, to tell what a statement creates. */
export const ownedKeys = (state: RoleHolders): ReadonlySet<string> =>
  new Set([...ownedObjects(state)].map((item) => item.id));

/** Gives `role` the objects that are not of `before` and record no owner (planner decision H3). */
export const ownCreated = (state: RoleHolders, before: ReadonlySet<string>, role: string): void => {
  for (const item of ownedObjects(state)) {
    if (item.ownable && item.owner === undefined && !before.has(item.id)) {
      item.replace(role);
    }
  }
};

/** `item` without `role` as its recorded owner, and without an empty bag, to compare two so. */
export const withoutOwner = <A extends object>(item: A, role: string): A => {
  const name = bagName(item);
  const bag = (item as Record<string, unknown>)[name];
  if (!isRecord(bag)) {
    return item;
  }
  const key = [ownerOption, "owner"].find((found) => bag[found] === role);
  const rest = Object.fromEntries(Object.entries(bag).filter(([found]) => found !== key));
  if (Object.keys(rest).length > 0) {
    return { ...item, [name]: rest };
  }
  return Object.fromEntries(Object.entries(item).filter(([found]) => found !== name)) as A;
};

const policyRolesOf = (policy: DatabasePolicy): readonly string[] =>
  (policy.definition["roles"] as readonly string[] | undefined) ?? [];

/** Every definition of the cluster state that may record an access list, with what names it. */
function* clusterDefinitions(state: RoleHolders) {
  const kinds = [
    ["database", state.clusterDatabases],
    ["tablespace", state.clusterTablespaces],
    ["parameter", state.clusterParameters],
  ] as const;
  for (const [noun, definitions] of kinds) {
    for (const [name, definition] of definitions) {
      if (definition !== undefined) {
        // `pg_parameter_acl` names parameters in lower case.
        const shownName = noun === "parameter" ? name.toLowerCase() : name;
        yield {
          definition,
          label: `${noun} ${shownName}`,
          replace: (next: { readonly [key: string]: SchemaValue }) =>
            (definitions as Map<string, typeof next>).set(name, next),
        };
      }
    }
  }
}

/** Every access list of an object of the database: its slot key, its object and its items. */
const objectLists = (state: RoleHolders) =>
  [...state.comments].flatMap(([key, text]) => {
    const slot = readPrivilegeSlot(key);
    return slot === undefined ? [] : [{ items: JSON.parse(text) as AccessItem[], key, slot }];
  });

/** An object with a list, as a detail line words it, and where it sorts among the others. */
interface Listed {
  readonly label: string;
  readonly order: readonly [kind: number, object: number, column: number];
}

/** A function as `getObjectDescription` writes it, from its `functionKey`. */
const functionKeyLabel = (key: string): string => {
  const [, schema, name, signature] = JSON.parse(key) as [
    string | null,
    string,
    string,
    DatabaseFunction["signature"],
  ];
  return functionLabel({
    identity: { name, schema: schema === "pg_catalog" ? defaultNamespace : schema },
    signature,
  } as DatabaseFunction);
};

const relationName = (identity: TableIdentity): string => shown(qualifiedName(identity));

const listStates: Readonly<Record<string, Slot>> = {
  column: "relations",
  domain: "domains",
  enum: "enums",
  foreignDataWrapper: "foreignData",
  function: "functions",
  language: "languages",
  namespace: "namespaces",
  rowType: "relations",
  sequence: "sequences",
  sequenceColumn: "sequences",
  server: "foreignData",
  table: "relations",
  type: "types",
  view: "views",
  viewColumn: "views",
};

/** A list of a built-in or extension object, which sorts after the objects of the state. */
const catalogListed = (slot: readonly string[]): Listed => {
  const [kind, id, member] = (slot[0] === "builtin" ? slot.slice(1) : slot.slice(2)) as [
    string,
    string,
    string?,
  ];
  const name = () => relationName(identityOfKey(id));
  const label =
    kind === "function"
      ? functionKeyLabel(id)
      : kind === "column"
        ? `column ${member} of table ${name()}`
        : kind === "type"
          ? `type ${slot[0] === "builtin" ? (modelTypeName(id) ?? id) : name()}`
          : kind === "foreignDataWrapper"
            ? `foreign-data wrapper ${id}`
            : kind === "language"
              ? `language ${id}`
              : `${kind} ${name()}`;
  return { label, order: [slots.length, 0, 0] };
};

const listedObject = (state: RoleHolders, slot: readonly string[]): Listed | undefined => {
  const [kind, key, member] = slot as [string, string, string];
  if (kind === "builtin" || kind === "provided") {
    return catalogListed(slot);
  }
  const sequenceColumn = identitySequenceColumnOf(kind);
  const held =
    sequenceColumn !== undefined || kind === "identitySequence"
      ? "relations"
      : kind === "rowType" && !state.relations.has(key)
        ? "views"
        : listStates[kind];
  const map = held === undefined ? undefined : mapOf(state, held);
  const item = map?.get(key) as Item | undefined;
  if (held === undefined || item === undefined) {
    return undefined;
  }
  const object = [...map!.keys()].indexOf(key);
  const columns = (item as { readonly columns?: readonly { readonly name: string }[] }).columns;
  const at = (column: string) => (columns?.findIndex((one) => one.name === column) ?? 0) + 1;
  const listed = (label: string, column = 0): Listed => ({
    label,
    order: [slots.indexOf(held), object, column],
  });
  if (sequenceColumn !== undefined || kind === "identitySequence") {
    const table = item as unknown as DatabaseTable;
    const sequence = relationName({
      ...table.identity,
      name: identitySequenceNameOf(table, member),
    });
    return sequenceColumn === undefined
      ? listed(`sequence ${sequence}`)
      : listed(`column ${sequenceColumn} of sequence ${sequence}`, at(member));
  }
  if (kind === "rowType") {
    return listed(`type ${relationName(item.identity!)}`);
  }
  const label = labelOf(held, item);
  return kind === "column" || kind === "viewColumn" || kind === "sequenceColumn"
    ? listed(`column ${member} of ${label}`, at(member))
    : listed(label);
};

/** PostgreSQL writes an argument type of `public` without its schema. */
const publicArgument = /(?<=[(,])public\./g;

/** The `privileges for …` lines of the objects of the database whose lists name `role`. */
const listDependents = (state: RoleHolders, role: string): readonly string[] =>
  objectLists(state)
    .flatMap(({ items, slot }) => {
      const found = namesRole(items, role) ? listedObject(state, slot) : undefined;
      return found === undefined ? [] : [found];
    })
    .toSorted(
      (left, right) =>
        left.order[0] - right.order[0] ||
        left.order[1] - right.order[1] ||
        left.order[2] - right.order[2] ||
        compareCodePoints(left.label, right.label),
    )
    .map(({ label }) => `privileges for ${label.replace(publicArgument, "")}`);

/**
 * What depends on `role`, each as a detail line of PostgreSQL's `DROP ROLE` words it (ADR 0074
 * Decision 4.4): the objects it owns, the access lists that name it, its user mappings, the policies
 * that target it and the memberships of `memberships` it is the grantor of.
 */
export const roleDependents = (
  state: RoleHolders,
  role: string,
  memberships: readonly Pick<RoleMembership, "grantor" | "member" | "role">[],
): readonly string[] => [
  ...[...ownedObjects(state)].flatMap((item) =>
    item.owner === role ? [`owner of ${item.label()}`] : [],
  ),
  ...[...state.extensionOwners].flatMap(([name, owner]) =>
    owner === role ? [`owner of extension ${name}`] : [],
  ),
  ...[...clusterDefinitions(state)].flatMap(({ definition, label }) =>
    namesRole(recordedAccess(definition) ?? [], role) ? [`privileges for ${label}`] : [],
  ),
  ...listDependents(state, role),
  ...defaultPrivilegeDependents(state.defaultPrivileges, role),
  ...[...state.foreignData.values()].flatMap((item) =>
    item.kind === "userMapping" && item.role === role
      ? [`owner of user mapping for ${role} on server ${item.server}`]
      : [],
  ),
  ...[...state.policies.values()].flatMap((policy) =>
    policyRolesOf(policy).includes(role)
      ? [`target of policy ${policy.name} on table ${shown(qualifiedName(policy.target))}`]
      : [],
  ),
  ...memberships.flatMap((item) =>
    item.grantor === role
      ? [`privileges for membership of role ${item.member} in role ${item.role}`]
      : [],
  ),
];

/** Renames every reference of the state to the role `from` (ADR 0074 Decision 3.4). */
export const renameRoleReferences = (state: RoleHolders, from: string, to: string): void => {
  for (const item of ownedObjects(state)) {
    if (item.owner === from) {
      item.replace(to);
    }
  }
  for (const [name, owner] of state.extensionOwners) {
    if (owner === from) {
      state.extensionOwners.set(name, to);
    }
  }
  renameRoleDefaultPrivileges(state.defaultPrivileges, from, to);
  for (const { items, key } of objectLists(state)) {
    state.comments.set(key, JSON.stringify(replaceAccessRole(items, from, to)));
  }
  // Read again: the owners are already renamed.
  for (const { definition, replace } of clusterDefinitions(state)) {
    replace(renameAccessRole(definition, from, to));
  }
  for (const [key, item] of state.foreignData) {
    if (item.kind === "userMapping" && item.role === from) {
      state.foreignData.delete(key);
      state.foreignData.set(userMappingId(to, item.server), { ...item, role: to });
    }
  }
  for (const [key, policy] of state.policies) {
    const roles = policyRolesOf(policy);
    if (roles.includes(from)) {
      const next = new Set(roles.map((role) => (role === from ? to : role)));
      state.policies.set(key, {
        ...policy,
        definition: {
          ...policy.definition,
          roles: [...next].toSorted(compareCodePoints) as SchemaValue,
        },
      });
    }
  }
};
