// The tablespace statements of replay (ADR 0074 Decision 8, planner decisions E1 to E4). Messages
// and the order of the checks are those of PostgreSQL 18.7 (`CreateTableSpace`, `RenameTableSpace`,
// `AlterTableSpaceOptions`, `DropTableSpace` and `ExecAlterOwnerStmt`). The location is not
// checked. A refused statement changes nothing.
import { isOwnerWord } from "../codecs/alter-table.ts";
import type {
  AlterTablespaceOptions,
  AlterTablespaceOwner,
  AlterTablespaceRename,
  CreateTablespace,
  DropTablespace,
} from "../codecs/tablespace.ts";
import { followOwner } from "./cluster-privileges.ts";
import { ownerOption } from "./identity.ts";
import { namedRole, recordChange, refusal } from "./role-statements.ts";
import type {
  ClusterDefinition,
  ClusterRefusal,
  ClusterState,
  RoleContext,
} from "./role-statements.ts";
import { tablespaceAttributeOptions } from "./storage-parameters.ts";
import { tablespaceKind, visitTablespaces } from "./tablespaces.ts";
import type { TablespaceHolders, TablespaceScope } from "./tablespaces.ts";

const locationKey = "postgresql:location";
const optionsKey = "postgresql:options";

/** What a tablespace statement reads and writes, besides what a role statement does. */
export interface TablespaceContext extends RoleContext {
  /** The external tablespaces, seeded or declared, the removed ones included. */
  readonly externalTablespaces: readonly { readonly name: string }[];
  readonly holders: RoleContext["holders"] & TablespaceHolders;
  /** Told each external tablespace the statement resolved. */
  readonly useTablespace: (name: string) => void;
}

/** The tablespaces that exist at a statement. */
export const clusterTablespaceScope = (
  cluster: ClusterState,
  externals: readonly { readonly name: string }[],
): TablespaceScope => ({
  environment: [...cluster.tablespaces.keys()].map((name) => ({ name })),
  externals: externals.filter((item) => !cluster.removedTablespaces.has(item.name)),
  system: cluster.systemTablespaces,
});

/** Why no environment can provide or create a tablespace of a `pg_` name. */
export const reservedTablespaceName = (name: string): string =>
  `unacceptable tablespace name ${JSON.stringify(name)}. The prefix "pg_" is reserved for system tablespaces.`;

const kindOf = (context: TablespaceContext, name: string) =>
  tablespaceKind(name, clusterTablespaceScope(context.cluster, context.externalTablespaces));

const missing = (verb: string, name: string): ClusterRefusal =>
  refusal("UndeclaredTablespace", verb, `tablespace "${name}" does not exist`);

const duplicate = (verb: string, name: string): ClusterRefusal =>
  refusal("DuplicateTablespace", verb, `tablespace "${name}" already exists`);

/** `definition` with the options, which a tablespace without any does not have. */
const withOptions = (
  definition: ClusterDefinition,
  options: readonly string[],
): ClusterDefinition => {
  const { [optionsKey]: _, ...rest } = definition;
  return options.length === 0 ? rest : { ...rest, [optionsKey]: [...options] };
};

/** `definition` owned by `owner` as the model records it: no key for the running role. */
export const withOwner = (definition: ClusterDefinition, owner: string): ClusterDefinition => {
  const { [ownerOption]: _, ...rest } = definition;
  return isOwnerWord(owner) ? rest : { ...rest, [ownerOption]: owner };
};

/** Whether the definition is that of a tablespace replay created (planner decision E1). */
export const isCreatedTablespace = (definition: ClusterDefinition | undefined): boolean =>
  definition?.[locationKey] !== undefined;

export const createTablespace = (
  context: TablespaceContext,
  statement: CreateTablespace,
): ClusterRefusal | undefined => {
  const { cluster } = context;
  const { location, name, owner } = statement;
  const verb = `CREATE TABLESPACE ${name}`;
  const used = new Set<string>();
  if (owner !== undefined) {
    const role = namedRole(context, verb, owner, used);
    if (typeof role !== "string") {
      return role;
    }
  }
  if (name.startsWith("pg_")) {
    return refusal("IncompatibleChange", verb, reservedTablespaceName(name));
  }
  if (kindOf(context, name) !== undefined) {
    return duplicate(verb, name);
  }
  const options = tablespaceAttributeOptions([], statement.parameters ?? [], false);
  if ("refusal" in options) {
    return refusal("IncompatibleChange", verb, options.refusal);
  }
  cluster.tablespaces.set(
    name,
    withOptions(
      withOwner({ [locationKey]: location }, owner ?? "CURRENT_USER"),
      options.parameters,
    ),
  );
  used.forEach(context.use);
  recordChange(cluster, "tablespace", "create", name);
  return undefined;
};

/** The effect every `ALTER TABLESPACE` of a tablespace that resolved has. */
const altered = (context: TablespaceContext, name: string): void => {
  if (kindOf(context, name) === "external") {
    context.useTablespace(name);
  }
  recordChange(context.cluster, "tablespace", "alter", name);
};

/** `ALTER TABLESPACE … OWNER TO`: the role resolves first. */
export const alterTablespaceOwner = (
  context: TablespaceContext,
  statement: AlterTablespaceOwner,
): ClusterRefusal | undefined => {
  const { cluster } = context;
  const { name, owner } = statement;
  const verb = `ALTER TABLESPACE ${name}`;
  const used = new Set<string>();
  const role = namedRole(context, verb, owner, used);
  if (typeof role !== "string") {
    return role;
  }
  if (kindOf(context, name) === undefined) {
    return missing(verb, name);
  }
  const definition = cluster.tablespaces.get(name);
  // Only a tablespace replay created keeps its owner (planner decision E1).
  if (definition !== undefined && isCreatedTablespace(definition)) {
    cluster.tablespaces.set(
      name,
      followOwner("TABLESPACE", definition, withOwner(definition, owner)),
    );
  }
  used.forEach(context.use);
  altered(context, name);
  return undefined;
};

/** `ALTER TABLESPACE … SET | RESET`. */
export const alterTablespaceOptions = (
  context: TablespaceContext,
  statement: AlterTablespaceOptions,
): ClusterRefusal | undefined => {
  const { cluster } = context;
  const { name } = statement;
  const verb = `ALTER TABLESPACE ${name}`;
  if (kindOf(context, name) === undefined) {
    return missing(verb, name);
  }
  const definition = cluster.tablespaces.get(name);
  const next = tablespaceAttributeOptions(
    (definition?.[optionsKey] ?? []) as readonly string[],
    statement.parameters,
    statement.action === "RESET",
  );
  if ("refusal" in next) {
    return refusal("IncompatibleChange", verb, next.refusal);
  }
  if (definition?.[locationKey] !== undefined) {
    cluster.tablespaces.set(name, withOptions(definition, next.parameters));
  }
  altered(context, name);
  return undefined;
};

/** `ALTER TABLESPACE … RENAME TO`: every reference follows. */
export const renameTablespace = (
  context: TablespaceContext,
  statement: AlterTablespaceRename,
): ClusterRefusal | undefined => {
  const { cluster } = context;
  const { name, newName } = statement;
  const verb = `ALTER TABLESPACE ${name}`;
  const kind = kindOf(context, name);
  if (kind === undefined) {
    return missing(verb, name);
  }
  if (newName.startsWith("pg_")) {
    return refusal("IncompatibleChange", verb, reservedTablespaceName(newName));
  }
  if (kindOf(context, newName) !== undefined) {
    return duplicate(verb, newName);
  }
  altered(context, name);
  const definition = cluster.tablespaces.get(name);
  cluster.tablespaces.delete(name);
  cluster.tablespaces.set(newName, definition);
  cluster.removedTablespaces.add(name);
  if (kind === "system") {
    // The model records the system tablespaces by no name, so no reference changes.
    const { systemTablespaces: system } = cluster;
    cluster.systemTablespaces =
      name === system.pg_default
        ? { ...system, pg_default: newName }
        : { ...system, pg_global: newName };
  } else {
    visitTablespaces(context.holders, (held) => (held === name ? newName : held));
  }
  return undefined;
};

/** `DROP TABLESPACE [IF EXISTS]`: a tablespace the model uses is not dropped (E4). */
export const dropTablespace = (
  context: TablespaceContext,
  statement: DropTablespace,
): ClusterRefusal | undefined => {
  const { cluster } = context;
  const { name } = statement;
  const verb = `DROP TABLESPACE ${name}`;
  const kind = kindOf(context, name);
  if (kind === "system") {
    return refusal("IncompatibleChange", verb, `permission denied for tablespace ${name}`);
  }
  if (kind === undefined) {
    if (statement.ifExists !== true) {
      return missing(verb, name);
    }
  } else {
    const storage: boolean[] = [];
    visitTablespaces(context.holders, (held, stored) => {
      if (held === name) {
        storage.push(stored);
      }
      return held;
    });
    // PostgreSQL reads the dependencies of relations without storage before the directory.
    if (storage.includes(false)) {
      return refusal(
        "DependentObject",
        verb,
        `tablespace "${name}" cannot be dropped because some objects depend on it`,
      );
    }
    if (storage.length > 0) {
      return refusal("IncompatibleChange", verb, `tablespace "${name}" is not empty`);
    }
    if (kind === "external") {
      context.useTablespace(name);
    }
    cluster.tablespaces.delete(name);
    cluster.removedTablespaces.add(name);
  }
  recordChange(cluster, "tablespace", "drop", name);
  return undefined;
};
