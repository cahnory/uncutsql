// The default privilege entries of a replay (ADR 0074 Decision 6, planner decisions G1 and G3):
// their kinds, their place in the model and what follows a schema or a role. The statement that
// changes them is in `default-privileges.ts`.
import { defaultPrivilegesKey } from "@uncutsql/core";
import type { DatabaseDefaultPrivileges, DatabaseSchema } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import type { DefaultPrivilegesTarget } from "../codecs/default-privileges.ts";
import { defaultAccess, namesRole, replaceAccessRole, sameAccess } from "./access-lists.ts";
import type { AccessItem, AccessKind } from "./access-lists.ts";

/** The entries of a replay, by `defaultPrivilegesKey`. */
export type DefaultPrivilegesState = Map<string, DatabaseDefaultPrivileges>;

export type DefaultPrivilegesObjects = DatabaseDefaultPrivileges["objects"];

interface ObjectsData {
  readonly kind: AccessKind;
  /** As `DROP ROLE` names the objects. */
  readonly noun: string;
  /** The word after `ON`. */
  readonly target: DefaultPrivilegesTarget;
}

export const defaultPrivilegeObjects: Readonly<Record<DefaultPrivilegesObjects, ObjectsData>> = {
  functions: { kind: "FUNCTION", noun: "functions", target: "FUNCTIONS" },
  largeObjects: { kind: "LARGE OBJECT", noun: "large objects", target: "LARGE OBJECTS" },
  schemas: { kind: "SCHEMA", noun: "schemas", target: "SCHEMAS" },
  sequences: { kind: "SEQUENCE", noun: "sequences", target: "SEQUENCES" },
  tables: { kind: "TABLE", noun: "relations", target: "TABLES" },
  types: { kind: "TYPE", noun: "types", target: "TYPES" },
};

/** The list an absent entry stands for: the built-in default, or nothing for a schema. */
export const absentDefaultPrivileges = ({
  objects,
  role,
  schema,
}: Pick<DatabaseDefaultPrivileges, "objects" | "role" | "schema">): readonly AccessItem[] =>
  schema === undefined ? defaultAccess(defaultPrivilegeObjects[objects].kind, role)! : [];

/** The entries in the order of the model: by `defaultPrivilegesKey`. */
export const orderDefaultPrivileges = (
  entries: readonly DatabaseDefaultPrivileges[],
): readonly DatabaseDefaultPrivileges[] =>
  entries.toSorted((left, right) =>
    compareCodePoints(defaultPrivilegesKey(left), defaultPrivilegesKey(right)),
  );

/** `database` with the entries of a replay; no key without one. */
export const foldDefaultPrivileges = (
  database: DatabaseSchema,
  entries: DefaultPrivilegesState,
): DatabaseSchema =>
  entries.size
    ? { ...database, defaultPrivileges: orderDefaultPrivileges([...entries.values()]) }
    : database;

/** Replaces each entry by what `change` makes of it, under its new key. */
const rekey = (
  entries: DefaultPrivilegesState,
  change: (entry: DatabaseDefaultPrivileges) => DatabaseDefaultPrivileges | undefined,
): void => {
  const next = [...entries.values()].flatMap((entry) => change(entry) ?? []);
  entries.clear();
  next.forEach((entry) => entries.set(defaultPrivilegesKey(entry), entry));
};

export const dropSchemaDefaultPrivileges = (
  entries: DefaultPrivilegesState,
  schemas: ReadonlySet<string>,
): void =>
  rekey(entries, (entry) =>
    entry.schema !== undefined && schemas.has(entry.schema) ? undefined : entry,
  );

export const renameSchemaDefaultPrivileges = (
  entries: DefaultPrivilegesState,
  from: string,
  to: string,
): void => rekey(entries, (entry) => (entry.schema === from ? { ...entry, schema: to } : entry));

/** `ALTER ROLE … RENAME TO`: the role of each entry, its grantees and grantors. */
export const renameRoleDefaultPrivileges = (
  entries: DefaultPrivilegesState,
  from: string,
  to: string,
): void =>
  rekey(entries, (entry) => ({
    ...entry,
    items: replaceAccessRole(entry.items, from, to),
    role: entry.role === from ? to : entry.role,
  }));

/**
 * `DROP OWNED`: the entries of `role` go, and its items in those of others. An entry left as its
 * absent form goes.
 */
export const dropRoleDefaultPrivileges = (entries: DefaultPrivilegesState, role: string): void =>
  rekey(entries, (entry) => {
    if (entry.role === role) {
      return undefined;
    }
    const items = entry.items.filter((item) => item.grantee !== role);
    if (items.length === entry.items.length) {
      return entry;
    }
    return sameAccess(items, absentDefaultPrivileges(entry)) ? undefined : { ...entry, items };
  });

/**
 * The `DROP ROLE` detail lines of the entries of `role` and of those that name it, as PostgreSQL
 * words them.
 */
export const defaultPrivilegeDependents = (
  entries: DefaultPrivilegesState,
  role: string,
): readonly string[] => {
  const ordered = orderDefaultPrivileges([...entries.values()]);
  const described = ({ objects, role: owner, schema }: DatabaseDefaultPrivileges) =>
    `default privileges on new ${defaultPrivilegeObjects[objects].noun} belonging to role ${owner}${schema === undefined ? "" : ` in schema ${schema}`}`;
  return [
    ...ordered.flatMap((entry) => (entry.role === role ? [`owner of ${described(entry)}`] : [])),
    ...ordered.flatMap((entry) =>
      entry.role !== role && namesRole(entry.items, role)
        ? [`privileges for ${described(entry)}`]
        : [],
    ),
  ];
};
