// `ALTER DEFAULT PRIVILEGES` in replay (ADR 0074 Decision 6, planner decisions G3 to G6), as
// PostgreSQL 18.7 runs it (`ExecAlterDefaultPrivilegesStmt` and `SetDefaultACL`): repeated clauses,
// the grantees, the privileges, then each role and schema in turn. All entries change, or none. The
// entries are attached to no object, so they have a map of their own. An object takes the entries
// that apply when it is created (`get_user_default_acl`).
import { defaultPrivilegesKey, tableKey } from "@uncutsql/core";
import type { DatabaseDefaultPrivileges } from "@uncutsql/core";

import type { AlterDefaultPrivileges } from "../codecs/default-privileges.ts";
import type { Statement } from "../codecs/schema.ts";
import { serialSequenceName } from "../migration/names.ts";
import { accessPrivileges, defaultAccess, mergeAccess, sameAccess } from "./access-lists.ts";
import type { AccessItem, AccessKind } from "./access-lists.ts";
import { slotOf } from "./comments.ts";
import type { CommentState } from "./comments.ts";
import { absentDefaultPrivileges, defaultPrivilegeObjects } from "./default-privilege-entries.ts";
import type {
  DefaultPrivilegesObjects,
  DefaultPrivilegesState,
} from "./default-privilege-entries.ts";
import { relationIdentity } from "./identity.ts";
import { identitySequenceKind, privilegeSlot } from "./label-slots.ts";
import { resolveNamed, slotAccess } from "./object-privileges.ts";
import type { ObjectPrivilegeRefusal } from "./object-privileges.ts";
import { changeList, resolveGrantees } from "./privilege-statements.ts";
import { resolveRole } from "./roles.ts";

export interface DefaultPrivilegesContext {
  readonly entries: DefaultPrivilegesState;
  readonly state: CommentState;
  /** Told each external role the statement resolved. */
  readonly useRole: (name: string) => void;
}

const verb = "ALTER DEFAULT PRIVILEGES";

const refused = (code: string, message: string): ObjectPrivilegeRefusal => ({
  code,
  message: `${verb}: ${message}`,
});

/** The roles and schemas of the clauses, or the refusal of a repeated one. */
const clausesOf = ({
  clauses,
}: AlterDefaultPrivileges):
  | ObjectPrivilegeRefusal
  | { readonly roles: readonly string[]; readonly schemas: readonly string[] } => {
  const roles = clauses.flatMap((clause) => (clause._tag === "ForRoles" ? [clause.roles] : []));
  const schemas = clauses.flatMap((clause) =>
    clause._tag === "InSchemas" ? [clause.schemas] : [],
  );
  return roles.length > 1 || schemas.length > 1
    ? refused("IncompatibleChange", "conflicting or redundant options")
    : { roles: roles[0] ?? ["CURRENT_USER"], schemas: schemas[0] ?? [] };
};

export const changeDefaultPrivileges = (
  { entries, state, useRole }: DefaultPrivilegesContext,
  statement: AlterDefaultPrivileges,
): ObjectPrivilegeRefusal | undefined => {
  const clauses = clausesOf(statement);
  if ("code" in clauses) {
    return clauses;
  }
  const { action } = statement;
  const objects = (Object.keys(defaultPrivilegeObjects) as DefaultPrivilegesObjects[]).find(
    (key) => defaultPrivilegeObjects[key].target === statement.objects,
  )!;
  const resolved = resolveGrantees(action, state.roles, verb);
  if ("code" in resolved) {
    return resolved;
  }
  const privileges = accessPrivileges(
    defaultPrivilegeObjects[objects].kind,
    action.privileges,
    "default privileges cannot be set for columns",
  );
  if ("code" in privileges) {
    return refused(privileges.code, privileges.message);
  }
  const external = new Set(resolved.external);
  // A role or schema listed twice changes on top of its first change.
  const changed = new Map<string, DatabaseDefaultPrivileges | undefined>();
  for (const written of clauses.roles) {
    const found = resolveRole({ allowsPublic: false, role: written, verb }, state.roles);
    if ("code" in found) {
      return found;
    }
    if (found.kind === "external") {
      external.add(written);
    }
    const role = found.kind === "current" ? "CURRENT_USER" : written;
    for (const schema of clauses.schemas.length ? clauses.schemas : [undefined]) {
      if (schema !== undefined) {
        const namespace = resolveNamed(state, "SCHEMA", schema);
        if ("code" in namespace) {
          return refused(namespace.code, namespace.reason);
        }
        // PostgreSQL looks the schema up before it refuses the clause for the kind.
        if (objects === "schemas" || objects === "largeObjects") {
          return refused(
            "IncompatibleChange",
            `cannot use IN SCHEMA clause when using GRANT/REVOKE ON ${statement.objects}`,
          );
        }
      }
      const identity = { objects, role, ...(schema === undefined ? {} : { schema }) };
      const key = defaultPrivilegesKey(identity);
      const absent = absentDefaultPrivileges(identity);
      const entry = changed.has(key) ? changed.get(key) : entries.get(key);
      const items = changeList(action, entry?.items ?? absent, {
        grantees: resolved.grantees,
        owner: role,
        privileges,
      });
      if ("code" in items) {
        return refused(items.code, items.message);
      }
      changed.set(key, sameAccess(items, absent) ? undefined : { ...identity, items });
    }
  }
  for (const [key, entry] of changed) {
    if (entry === undefined) {
      entries.delete(key);
    } else {
      entries.set(key, entry);
    }
  }
  external.forEach(useRole);
  return undefined;
};

/** The kinds that have default privileges, by the access kind of an object. */
const defaultedKinds: Partial<Record<AccessKind, DefaultPrivilegesObjects>> = Object.fromEntries(
  Object.entries(defaultPrivilegeObjects).map(([objects, { kind }]) => [kind, objects]),
);

/**
 * The access list of an object of `kind` that `owner` creates in `schema`: the entry without
 * schema, or the default of the kind, with what the entry of the schema adds. `undefined` when no
 * entry applies. A schema takes the entries without schema only.
 */
export const creationAccess = (
  entries: ReadonlyMap<string, DatabaseDefaultPrivileges>,
  kind: AccessKind,
  owner: string,
  schema?: string,
): readonly AccessItem[] | undefined => {
  const objects = defaultedKinds[kind];
  if (objects === undefined) {
    return undefined;
  }
  const global = entries.get(defaultPrivilegesKey({ objects, role: owner }));
  const local =
    schema === undefined || kind === "SCHEMA"
      ? undefined
      : entries.get(defaultPrivilegesKey({ objects, role: owner, schema }));
  return global === undefined && local === undefined
    ? undefined
    : mergeAccess(global?.items ?? defaultAccess(kind, owner)!, local?.items ?? []);
};

/** An object that takes default privileges: its list slot, access kind and schema. */
interface Creatable {
  readonly kind: AccessKind;
  readonly schema?: string;
  readonly slot: readonly string[];
}

/**
 * The objects of the state that take default privileges (planner decision G6), by slot. A row
 * type, a shell type and a multirange type take none, and temporary objects are not among them.
 */
const creatableObjects = (state: CommentState): ReadonlyMap<string, Creatable> => {
  const found = new Map<string, Creatable>();
  const add = (kind: AccessKind, schema: string | undefined, ...slot: readonly string[]) =>
    found.set(slotOf(...slot), { kind, slot, ...(schema === undefined ? {} : { schema }) });
  const inSchema = <A extends { readonly identity: { readonly schema?: string } }>(
    slotKind: string,
    kind: AccessKind,
    items: ReadonlyMap<string, A>,
  ) => items.forEach(({ identity }, key) => add(kind, identity.schema, slotKind, key));
  inSchema("table", "TABLE", state.tables);
  inSchema("view", "TABLE", state.views);
  inSchema("sequence", "SEQUENCE", state.sequences);
  inSchema("function", "FUNCTION", state.functions);
  inSchema("enum", "TYPE", state.enums);
  inSchema("domain", "TYPE", state.domains);
  state.types.forEach(({ identity, kind }, key) => {
    if (kind !== "shell") {
      add("TYPE", identity.schema, "type", key);
    }
  });
  state.tables.forEach(({ columns, identity }, key) => {
    for (const column of columns) {
      if (column.constraints.some((item) => item.kind === "Identity")) {
        add("SEQUENCE", identity.schema, identitySequenceKind, key, column.name);
      }
    }
  });
  state.namespaces.forEach((_, name) => add("SCHEMA", undefined, "namespace", name));
  return found;
};

/**
 * Whether `statement` can create an object that takes default privileges. A rename and a move
 * are alone in their `ALTER TABLE`, so only an added column or identity is read there.
 */
const creates = (statement: Statement): boolean => {
  switch (statement._tag) {
    case "CreateAggregate":
    case "CreateBaseType":
    case "CreateCompositeType":
    case "CreateDomain":
    case "CreateEnumType":
    case "CreateForeignTable":
    case "CreateFunction":
    case "CreateRangeType":
    case "CreateSchema":
    case "CreateSequence":
    case "CreateTable":
    case "CreateTableAs":
    case "CreateView":
      return true;
    case "AlterTable":
      return statement.actions.some(
        (action) => action._tag === "AddColumn" || action._tag === "AddIdentity",
      );
    default:
      return false;
  }
};

/** The sequences of the columns `statement` drops: one of the same name after it is a new one. */
const droppedSequences = (state: CommentState, statement: Statement): readonly string[] => {
  if (statement._tag !== "AlterTable") {
    return [];
  }
  const table = relationIdentity(statement.schema, statement.table);
  return statement.actions.flatMap((action) => {
    if (action._tag !== "DropColumn" && action._tag !== "DropIdentity") {
      return [];
    }
    const key = tableKey({ ...table, name: serialSequenceName(table.name, action.column) });
    const owner = state.sequences.get(key)?.owner;
    return [
      slotOf(identitySequenceKind, tableKey(table), action.column),
      ...(owner?.column === action.column && tableKey(owner.table) === tableKey(table)
        ? [slotOf("sequence", key)]
        : []),
    ];
  });
};

/** Before a statement: the objects that exist, when entries exist and it can create one. */
export const beforeCreation = (
  entries: DefaultPrivilegesState,
  statement: Statement,
  state: () => CommentState,
): ReadonlySet<string> | undefined => {
  if (entries.size === 0 || !creates(statement)) {
    return undefined;
  }
  const current = state();
  const existing = new Set(creatableObjects(current).keys());
  droppedSequences(current, statement).forEach((slot) => existing.delete(slot));
  return existing;
};

/**
 * After the statement: records in `comments` the list of each object it created that the entries
 * give another list than its default. Returns whether it recorded one.
 */
export const applyAtCreation = (
  comments: Map<string, string>,
  entries: DefaultPrivilegesState,
  state: CommentState,
  before: ReadonlySet<string>,
): boolean => {
  let recorded = false;
  for (const [key, { kind, schema, slot }] of creatableObjects(state)) {
    if (before.has(key)) {
      continue;
    }
    const { fallback, owner } = slotAccess(state, slot)!;
    const items = creationAccess(entries, kind, owner, schema);
    // A new object has no earlier list: the type that completes a shell type drops what was
    // granted on the shell.
    if (items === undefined || sameAccess(items, fallback)) {
      comments.delete(privilegeSlot(key));
    } else {
      comments.set(privilegeSlot(key), JSON.stringify(items));
      recorded = true;
    }
  }
  return recorded;
};
