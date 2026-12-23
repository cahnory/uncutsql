// Role references (ADR 0074 Decisions 3.2, 3.4 and 4.4): the one resolver every role a statement
// names goes through, the list of the role references of each statement, and the references the
// model holds, which a rename follows and a drop is refused for.
import type {
  DatabaseForeignData,
  DatabasePolicy,
  DatabasePublication,
  DatabaseStatistics,
  DatabaseSubscription,
  SchemaValue,
} from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import { isOwnerWord } from "../codecs/alter-table.ts";
import type { Statement } from "../codecs/schema.ts";
import { namesRole } from "./access-lists.ts";
import { builtinRoles } from "./builtin-catalog.ts";
import { recordedAccess, renameAccessRole } from "./cluster-privileges.ts";
import { labelOf, qualifiedName, shown, slots } from "./extension-members.ts";
import { bagName, mapOf, setItem } from "./extension-structure.ts";
import type { ExtensionStructure, Item, Slot } from "./extension-structure.ts";
import { userMappingId } from "./foreign-data.ts";
import { ownerOption } from "./identity.ts";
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
  readonly foreignData: Map<string, DatabaseForeignData>;
  readonly policies: Map<string, DatabasePolicy>;
  readonly publications: Map<string, DatabasePublication>;
  readonly statistics: Map<string, DatabaseStatistics>;
  readonly subscriptions: Map<string, DatabaseSubscription>;
}

interface Owned {
  /** The key of the owner in the object's options or definition. */
  readonly key: string;
  readonly label: () => string;
  readonly owner: unknown;
  readonly replace: (owner: string) => void;
}

const owned = (
  item: object,
  key: string,
  label: () => string,
  set: (next: object) => void,
): Owned => {
  const name = bagName(item);
  const bag = (item as Record<string, unknown>)[name];
  return {
    key,
    label,
    owner: isRecord(bag) ? bag[key] : undefined,
    replace: (owner) => set({ ...item, [name]: { ...(bag as object), [key]: owner } }),
  };
};

/** Every object of the state that may record an owner. */
function* ownedObjects(state: RoleHolders): Generator<Owned> {
  for (const slot of slots) {
    for (const [key, item] of mapOf(state, slot) ?? []) {
      yield owned(
        item,
        slot === "collations" ? "owner" : ownerOption,
        () => labelOf(slot as Slot, item),
        (next) => setItem(state, slot, key, next as Item),
      );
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
      yield owned(
        item,
        ownerOption,
        () => `${noun} ${identity === undefined ? name : shown(qualifiedName(identity))}`,
        (next) => (map as Map<string, object>).set(key, next),
      );
    }
  }
  const cluster = [
    ["database", state.clusterDatabases],
    ["tablespace", state.clusterTablespaces],
  ] as const;
  for (const [noun, definitions] of cluster) {
    for (const [name, definition] of definitions) {
      if (definition !== undefined) {
        yield {
          key: ownerOption,
          label: () => `${noun} ${name}`,
          owner: definition[ownerOption],
          replace: (owner) => definitions.set(name, { ...definition, [ownerOption]: owner }),
        };
      }
    }
  }
}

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
  ...[...clusterDefinitions(state)].flatMap(({ definition, label }) =>
    namesRole(recordedAccess(definition) ?? [], role) ? [`privileges for ${label}`] : [],
  ),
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
