// Access lists (ADR 0074 Decisions 5 and 8.4, planner decision E8), as PostgreSQL 18.7 changes
// them (`merge_acl_with_grant`, `aclupdate`, `recursive_revoke` and `aclnewowner`). Pure functions:
// the caller says who owns the target and which lists it knows. A role is its name in the model,
// `public` for PUBLIC. A list holds one item per grantee, privilege and grantor.
import type { DatabasePrivilegeItem } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import type { PrivilegeList } from "../codecs/grant.ts";

export type AccessItem = DatabasePrivilegeItem;

/**
 * A kind of securable object. FUNCTION is every routine, TABLE also views, materialized views and
 * foreign tables, TYPE also domains.
 */
export type AccessKind =
  | "COLUMN"
  | "DATABASE"
  | "FOREIGN DATA WRAPPER"
  | "FOREIGN SERVER"
  | "FUNCTION"
  | "LANGUAGE"
  | "LARGE OBJECT"
  | "PARAMETER"
  | "SCHEMA"
  | "SEQUENCE"
  | "TABLE"
  | "TABLESPACE"
  | "TYPE";

interface KindData {
  /** The kind as `invalid privilege type` messages name it. */
  readonly noun: string;
  /** The privileges the owner holds by default, when not all of them. */
  readonly ownerDefault?: readonly string[];
  /** Every privilege of the kind, in PostgreSQL's order. */
  readonly privileges: readonly string[];
  /** The privileges `PUBLIC` holds by default; `undefined`: the default list is not known. */
  readonly publicDefault?: readonly string[];
}

const kinds: Readonly<Record<AccessKind, KindData>> = {
  COLUMN: {
    noun: "column",
    ownerDefault: [],
    privileges: ["INSERT", "SELECT", "UPDATE", "REFERENCES"],
    publicDefault: [],
  },
  DATABASE: {
    noun: "database",
    privileges: ["CREATE", "TEMPORARY", "CONNECT"],
    publicDefault: ["TEMPORARY", "CONNECT"],
  },
  "FOREIGN DATA WRAPPER": {
    noun: "foreign-data wrapper",
    privileges: ["USAGE"],
    publicDefault: [],
  },
  "FOREIGN SERVER": { noun: "foreign server", privileges: ["USAGE"], publicDefault: [] },
  FUNCTION: { noun: "function", privileges: ["EXECUTE"], publicDefault: ["EXECUTE"] },
  LANGUAGE: { noun: "language", privileges: ["USAGE"], publicDefault: ["USAGE"] },
  "LARGE OBJECT": { noun: "large object", privileges: ["SELECT", "UPDATE"], publicDefault: [] },
  PARAMETER: { noun: "parameter", privileges: ["SET", "ALTER SYSTEM"] },
  SCHEMA: { noun: "schema", privileges: ["USAGE", "CREATE"], publicDefault: [] },
  SEQUENCE: { noun: "sequence", privileges: ["SELECT", "UPDATE", "USAGE"], publicDefault: [] },
  TABLE: {
    noun: "relation",
    privileges: [
      "INSERT",
      "SELECT",
      "UPDATE",
      "DELETE",
      "TRUNCATE",
      "REFERENCES",
      "TRIGGER",
      "MAINTAIN",
    ],
    publicDefault: [],
  },
  TABLESPACE: { noun: "tablespace", privileges: ["CREATE"], publicDefault: [] },
  TYPE: { noun: "type", privileges: ["USAGE"], publicDefault: ["USAGE"] },
};

export interface AccessRefusal {
  readonly code: "DependentObject" | "IncompatibleChange";
  readonly message: string;
}

/**
 * The privileges a statement writes, `ALL` being every privilege of the kind. A column list is
 * refused, at the privilege that has it, as PostgreSQL does for what is not a relation: a caller
 * with a relation takes the column lists out first. `columnRefusal` is the message for a column list.
 */
export const accessPrivileges = (
  kind: AccessKind,
  written: PrivilegeList,
  columnRefusal = "column privileges are only valid for relations",
): readonly string[] | AccessRefusal => {
  const { noun, privileges } = kinds[kind];
  if (written === "ALL") {
    return privileges;
  }
  const columns: AccessRefusal = {
    code: "IncompatibleChange",
    message: columnRefusal,
  };
  if ("columns" in written) {
    return columns;
  }
  for (const item of written) {
    if (item.columns !== undefined) {
      return columns;
    }
    if (!privileges.includes(item.name)) {
      return {
        code: "IncompatibleChange",
        message: `invalid privilege type ${item.name} for ${noun}`,
      };
    }
  }
  return written.map((item) => item.name);
};

/** The privileges a statement on relations writes, before the kind of each relation is known. */
export interface RelationPrivileges {
  /** Each column list with its privilege, `ALL` for every column privilege. */
  readonly columns: readonly { readonly columns: readonly string[]; readonly name: string }[];
  /** The privileges on the relation itself. */
  readonly relation: "ALL" | readonly string[];
}

/** `GRANT … ON [TABLE]`: PostgreSQL takes the privileges of a table and of a sequence here. */
export const relationPrivileges = (written: PrivilegeList): RelationPrivileges | AccessRefusal => {
  if (written === "ALL") {
    return { columns: [], relation: "ALL" };
  }
  if ("columns" in written) {
    return { columns: [{ columns: written.columns, name: "ALL" }], relation: [] };
  }
  const columns: RelationPrivileges["columns"][number][] = [];
  const relation: string[] = [];
  for (const item of written) {
    if (item.columns !== undefined) {
      columns.push({ columns: item.columns, name: item.name });
    } else if (
      kinds.TABLE.privileges.includes(item.name) ||
      kinds.SEQUENCE.privileges.includes(item.name)
    ) {
      relation.push(item.name);
    } else {
      return {
        code: "IncompatibleChange",
        message: `invalid privilege type ${item.name} for ${kinds.TABLE.noun}`,
      };
    }
  }
  return { columns, relation };
};

/**
 * The privileges one relation takes of `written`: a sequence drops those it lacks, as PostgreSQL
 * does with a warning, and a table refuses `USAGE`.
 */
export const privilegesOfRelation = (
  kind: "SEQUENCE" | "TABLE",
  written: RelationPrivileges["relation"],
): readonly string[] | AccessRefusal => {
  const { privileges } = kinds[kind];
  if (written === "ALL") {
    return privileges;
  }
  if (kind === "SEQUENCE") {
    return written.filter((name) => privileges.includes(name));
  }
  return written.includes("USAGE")
    ? { code: "IncompatibleChange", message: "invalid privilege type USAGE for table" }
    : written;
};

/**
 * The column privileges one relation takes of `name`: only `SELECT` on a sequence, the others
 * dropped with a warning.
 */
export const privilegesOfColumn = (
  kind: "SEQUENCE" | "TABLE",
  name: string,
): readonly string[] | AccessRefusal => {
  const { privileges } = kinds.COLUMN;
  if (name !== "ALL" && !privileges.includes(name)) {
    return { code: "IncompatibleChange", message: `invalid privilege type ${name} for column` };
  }
  const listed = name === "ALL" ? privileges : [name];
  return kind === "SEQUENCE" ? listed.filter((item) => item === "SELECT") : listed;
};

/** The privileges of `kind` among `names`, in PostgreSQL's order. */
export const inPrivilegeOrder = (kind: AccessKind, names: ReadonlySet<string>): readonly string[] =>
  kinds[kind].privileges.filter((name) => names.has(name));

/** The items of a list in the order of the model. */
export const sortAccessItems = (items: readonly AccessItem[]): readonly AccessItem[] =>
  items.toSorted(
    (left, right) =>
      compareCodePoints(left.grantee, right.grantee) ||
      compareCodePoints(left.grantor, right.grantor) ||
      compareCodePoints(left.privilege, right.privilege),
  );

const same = (left: AccessItem, right: AccessItem): boolean =>
  left.grantee === right.grantee &&
  left.grantor === right.grantor &&
  left.privilege === right.privilege;

/** The default list of a target `owner` owns; `undefined` when the kind has none known. */
export const defaultAccess = (
  kind: AccessKind,
  owner: string,
): readonly AccessItem[] | undefined => {
  const { ownerDefault, privileges, publicDefault } = kinds[kind];
  if (publicDefault === undefined) {
    return undefined;
  }
  const item = (grantee: string) => (privilege: string) => ({
    grantable: false,
    grantee,
    grantor: owner,
    privilege,
  });
  return sortAccessItems([
    ...publicDefault.map(item("public")),
    ...(ownerDefault ?? privileges).map(item(owner)),
  ]);
};

/** The owner in an initial list of a catalog; no role has an empty name. */
export const ownerPlaceholder = "";

/**
 * An initial list as the catalogs write it: `grantee=PRIVILEGE`, `*` added for a grant option,
 * granted by the owner. An empty grantee is the owner, `public` is PUBLIC.
 */
export const initialList = (entries: readonly string[]): readonly AccessItem[] =>
  entries.map((entry) => {
    const [grantee, privilege] = entry.split("=") as [string, string];
    const grantable = privilege.endsWith("*");
    return {
      grantable,
      grantee,
      grantor: ownerPlaceholder,
      privilege: grantable ? privilege.slice(0, -1) : privilege,
    };
  });

/** The initial list of the `public` schema, whose owner is `pg_database_owner` when none is set. */
export const publicSchemaInitialList = initialList(["=USAGE", "=CREATE", "public=USAGE"]);

/** Whether `items`, in any order, is the default list of a target `owner` owns. */
export const isDefaultAccess = (
  kind: AccessKind,
  owner: string,
  items: readonly AccessItem[],
): boolean => {
  const expected = defaultAccess(kind, owner);
  return expected !== undefined && sameAccess(expected, items);
};

/** Whether two lists, in any order, hold the same items. */
export const sameAccess = (left: readonly AccessItem[], right: readonly AccessItem[]): boolean =>
  left.length === right.length &&
  left.every((wanted) =>
    right.some((item) => same(item, wanted) && item.grantable === wanted.grantable),
  );

export interface AccessChange {
  readonly grantees: readonly string[];
  readonly grantor: string;
  readonly privileges: readonly string[];
}

interface Revocation {
  /** `CASCADE`. */
  readonly cascade: boolean;
  /** `GRANT OPTION FOR`: the privileges stay. */
  readonly optionOnly: boolean;
  /** The owner of the target, who never loses the right to grant. */
  readonly owner: string;
}

/** `items` without what one grantor's revoke takes from one grantee, dependents included. */
const revokeFrom = (
  items: readonly AccessItem[],
  grantee: string,
  grantor: string,
  privileges: readonly string[],
  revocation: Revocation,
): readonly AccessItem[] | AccessRefusal => {
  const { cascade, optionOnly, owner } = revocation;
  const lost: string[] = [];
  let next = items.flatMap((item) => {
    if (
      item.grantee !== grantee ||
      item.grantor !== grantor ||
      !privileges.includes(item.privilege)
    ) {
      return [item];
    }
    if (item.grantable) {
      lost.push(item.privilege);
    }
    return optionOnly ? [{ ...item, grantable: false }] : [];
  });
  if (grantee === owner) {
    return next;
  }
  // The grantee can still hold an option from another grantor. Memberships are not read.
  const abandoned = lost.filter(
    (privilege) =>
      !next.some(
        (item) => item.grantee === grantee && item.privilege === privilege && item.grantable,
      ),
  );
  const dependents = next.filter(
    (item) => item.grantor === grantee && abandoned.includes(item.privilege),
  );
  if (dependents.length > 0 && !cascade) {
    return { code: "DependentObject", message: "dependent privileges exist" };
  }
  for (const dependent of dependents) {
    const result = revokeFrom(next, dependent.grantee, grantee, [dependent.privilege], {
      ...revocation,
      optionOnly: false,
    });
    if ("code" in result) {
      return result;
    }
    next = [...result];
  }
  return next;
};

/**
 * Whether `grantor` still has the grant option of every privilege once every grant option of
 * `grantee`, and what depends on it, is gone (`check_circularity`).
 */
const holdsWithout = (
  items: readonly AccessItem[],
  grantee: string,
  { grantor, privileges }: AccessChange,
  owner: string,
): boolean => {
  let rest = items;
  for (const item of items) {
    if (item.grantee !== grantee || !item.grantable || !privileges.includes(item.privilege)) {
      continue;
    }
    const result = revokeFrom(rest, grantee, item.grantor, [item.privilege], {
      cascade: true,
      optionOnly: true,
      owner,
    });
    if (!("code" in result)) {
      rest = result;
    }
  }
  return privileges.every((privilege) =>
    rest.some((item) => item.grantee === grantor && item.privilege === privilege && item.grantable),
  );
};

/** A grant adds items and grant options; it removes no grant option. */
export const grantAccess = (
  items: readonly AccessItem[],
  {
    grantOption,
    owner,
    ...change
  }: AccessChange & { readonly grantOption: boolean; readonly owner: string },
): readonly AccessItem[] | AccessRefusal => {
  const { grantees, grantor, privileges } = change;
  if (grantOption && grantees.includes("public")) {
    return { code: "IncompatibleChange", message: "grant options can only be granted to roles" };
  }
  const next = [...items];
  for (const grantee of grantees) {
    // The owner always has grant options; another grantor cannot get its own back.
    if (grantOption && grantor !== owner && !holdsWithout(next, grantee, change, owner)) {
      return {
        code: "IncompatibleChange",
        message: "grant options cannot be granted back to your own grantor",
      };
    }
    for (const privilege of privileges) {
      const wanted = { grantable: grantOption, grantee, grantor, privilege };
      const at = next.findIndex((item) => same(item, wanted));
      if (at === -1) {
        next.push(wanted);
      } else if (grantOption) {
        next[at] = wanted;
      }
    }
  }
  return sortAccessItems(next);
};

/** A revoke takes only what `grantor` granted; an item that does not exist is left alone. */
export const revokeAccess = (
  items: readonly AccessItem[],
  { grantees, grantor, privileges, ...revocation }: AccessChange & Revocation,
): readonly AccessItem[] | AccessRefusal => {
  let next = items;
  for (const grantee of grantees) {
    const result = revokeFrom(next, grantee, grantor, privileges, revocation);
    if ("code" in result) {
      return result;
    }
    next = result;
  }
  return sortAccessItems(next);
};

/** `items` with those of `added`: a list gains items and grant options, as `aclmerge` does. */
export const mergeAccess = (
  items: readonly AccessItem[],
  added: readonly AccessItem[],
): readonly AccessItem[] => {
  const next = [...items];
  for (const item of added) {
    const at = next.findIndex((other) => same(other, item));
    if (at === -1) {
      next.push(item);
    } else if (item.grantable) {
      next[at] = item;
    }
  }
  return sortAccessItems(next);
};

/** `items` with the role `from` as `to`, as grantee and grantor, merging what becomes one. */
export const replaceAccessRole = (
  items: readonly AccessItem[],
  from: string,
  to: string,
): readonly AccessItem[] => {
  const renamed = (role: string) => (role === from ? to : role);
  return mergeAccess(
    [],
    items.map((item) => ({
      ...item,
      grantee: renamed(item.grantee),
      grantor: renamed(item.grantor),
    })),
  );
};

/** Whether an item names `role`, as grantee or grantor. */
export const namesRole = (items: readonly AccessItem[], role: string): boolean =>
  items.some((item) => item.grantee === role || item.grantor === role);

/**
 * The default list of a resolved object: its initial list when a catalog has one, with `owner` put
 * in, else the default of its kind.
 */
export const objectDefaultAccess = (
  kind: AccessKind,
  owner: string,
  initial?: readonly AccessItem[],
): readonly AccessItem[] | undefined =>
  initial === undefined
    ? defaultAccess(kind, owner)
    : replaceAccessRole(initial, ownerPlaceholder, owner);
