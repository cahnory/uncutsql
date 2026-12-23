// The database statements of replay (ADR 0074 Decision 8.1, planner decisions E1, E2, E5 and E6).
// Messages and the order of the checks are those of PostgreSQL 18.7 (`createdb`, `AlterDatabase`,
// `movedb`, `RenameDatabase`, `ExecAlterOwnerStmt`, `AlterDatabaseSet` and `dropdb`). Only what the
// text of a statement and the cluster state decide is refused: what depends on the contents of the
// template or on the host is not. A refused statement changes nothing.
import type {
  AlterDatabase,
  AlterDatabaseOwner,
  AlterDatabaseRefreshCollationVersion,
  AlterDatabaseRename,
  AlterDatabaseSetting,
  AlterDatabaseTablespace,
  CreateDatabase,
  DatabaseOption,
  DatabaseOptionName,
  DatabaseValue,
  DropDatabase,
} from "../codecs/database.ts";
import { encodingName } from "./builtin-catalog.ts";
import { followOwner } from "./cluster-privileges.ts";
import { clusterDatabaseScope, isCreatedDatabase, resolveDatabase } from "./databases.ts";
import { alterSettings, followDatabaseSettings, namedRole } from "./role-statements.ts";
import { recordChange, refusal, roleScope } from "./role-statements.ts";
import type { ClusterDefinition, ClusterRefusal } from "./role-statements.ts";
import { resolvePlainRole } from "./roles.ts";
import { tablespaceOption } from "./table-options.ts";
import { clusterTablespaceScope, withOwner } from "./tablespace-statements.ts";
import type { TablespaceContext } from "./tablespace-statements.ts";
import { tablespaceKind } from "./tablespaces.ts";

const allowConnectionsKey = "postgresql:allowConnections";
const collationVersionKey = "postgresql:collationVersion";
const connectionLimitKey = "postgresql:connectionLimit";
const encodingKey = "postgresql:encoding";
const oidKey = "postgresql:oid";
const templateKey = "postgresql:isTemplate";

/** The options stored as written. */
const writtenKeys: readonly (readonly [DatabaseOptionName, string])[] = [
  ["BUILTIN_LOCALE", "postgresql:builtinLocale"],
  ["COLLATION_VERSION", collationVersionKey],
  ["ICU_LOCALE", "postgresql:icuLocale"],
  ["ICU_RULES", "postgresql:icuRules"],
  ["LC_COLLATE", "postgresql:lcCollate"],
  ["LC_CTYPE", "postgresql:lcCtype"],
  ["LOCALE", "postgresql:locale"],
  ["LOCALE_PROVIDER", "postgresql:localeProvider"],
  ["STRATEGY", "postgresql:strategy"],
];

/**
 * The server encodings by their number (`pg_enc`); those after them are for clients only.
 * `tests/native/databases.ts` checks each on the engine.
 */
const serverEncodings: readonly string[] = [
  "SQL_ASCII",
  "EUC_JP",
  "EUC_CN",
  "EUC_KR",
  "EUC_TW",
  "EUC_JIS_2004",
  "UTF8",
  "MULE_INTERNAL",
  "LATIN1",
  "LATIN2",
  "LATIN3",
  "LATIN4",
  "LATIN5",
  "LATIN6",
  "LATIN7",
  "LATIN8",
  "LATIN9",
  "LATIN10",
  "WIN1256",
  "WIN1258",
  "WIN866",
  "WIN874",
  "KOI8R",
  "WIN1251",
  "WIN1252",
  "ISO_8859_5",
  "ISO_8859_6",
  "ISO_8859_7",
  "ISO_8859_8",
  "WIN1250",
  "WIN1253",
  "WIN1254",
  "WIN1255",
  "WIN1257",
  "KOI8U",
];

const int32Max = 2147483647;

/** A value an option writes: `DEFAULT` is as if not written. */
type Written = Exclude<DatabaseValue, { readonly kind: "default" }>;

/** The number of an integer constant PostgreSQL's lexer keeps as an integer, else `undefined`. */
const integerConstant = ({ kind, value }: Written): number | undefined => {
  if (kind !== "number") {
    return undefined;
  }
  const digits = value.replace(/^[+-]/, "").replaceAll("_", "");
  const magnitude = Number(digits);
  return Number.isInteger(magnitude) && !/^\d*\.|^\d+e/i.test(digits) && magnitude <= int32Max
    ? value.startsWith("-")
      ? -magnitude
      : magnitude
    : undefined;
};

/** The text of a value, as `defGetString` reads it. */
const textOf = (written: Written): string => String(integerConstant(written) ?? written.value);

const booleanOf = (written: Written): boolean | undefined => {
  const integer = integerConstant(written);
  if (integer !== undefined) {
    return integer === 0 ? false : integer === 1 ? true : undefined;
  }
  const word = written.value.toLowerCase();
  return written.kind !== "number" && ["false", "off", "on", "true"].includes(word)
    ? word === "on" || word === "true"
    : undefined;
};

/** The `OID` option, which every occurrence checks: the last one wins. */
const oidOf = (verb: string, value: DatabaseValue): number | ClusterRefusal => {
  const incompatible = (reason: string) => refusal("IncompatibleChange", verb, reason);
  if (value.kind !== "number") {
    return incompatible("oid requires a numeric value");
  }
  let oid = integerConstant(value);
  if (oid === undefined) {
    // A constant that is no integer is read from its text, as `oidin` reads it.
    if (!/^-?(\d+|0x[0-9a-f]+)$/i.test(value.value)) {
      return incompatible(`invalid input syntax for type oid: "${value.value}"`);
    }
    oid = Number(value.value.replace("-", "")) * (value.value.startsWith("-") ? -1 : 1);
    if (oid > 4294967295 || oid < -int32Max - 1) {
      return incompatible(`value "${value.value}" is out of range for type oid`);
    }
  }
  // Unsigned, as `oid` is.
  oid >>>= 0;
  return oid < 16384 ? incompatible("OIDs less than 16384 are reserved for system objects") : oid;
};

interface Options {
  /** The names written, `DEFAULT` ones included. */
  readonly names: ReadonlySet<DatabaseOptionName>;
  readonly oid?: number;
  /** The values written, without the `DEFAULT` ones. */
  readonly values: ReadonlyMap<DatabaseOptionName, Written>;
}

const readOptions = (
  verb: string,
  options: readonly DatabaseOption[],
): Options | ClusterRefusal => {
  const names = new Set<DatabaseOptionName>();
  const values = new Map<DatabaseOptionName, Written>();
  let oid: number | undefined;
  for (const { name, value } of options) {
    if (name === "OID") {
      const found = oidOf(verb, value);
      if (typeof found !== "number") {
        return found;
      }
      oid = found;
    } else if (names.has(name)) {
      return refusal("IncompatibleChange", verb, "conflicting or redundant options");
    }
    names.add(name);
    if (value.kind !== "default") {
      values.set(name, value);
    }
  }
  return { names, values, ...(oid === undefined ? {} : { oid }) };
};

/** `IS_TEMPLATE`, `ALLOW_CONNECTIONS` and `CONNECTION LIMIT`, checked in that order. */
const attributesOf = (verb: string, { values }: Options) => {
  const found: { allowConnections?: boolean; connectionLimit?: number; isTemplate?: boolean } = {};
  for (const [name, key] of [
    ["IS_TEMPLATE", "isTemplate"],
    ["ALLOW_CONNECTIONS", "allowConnections"],
  ] as const) {
    const written = values.get(name);
    if (written !== undefined) {
      const value = booleanOf(written);
      if (value === undefined) {
        return refusal(
          "IncompatibleChange",
          verb,
          `${name.toLowerCase()} requires a Boolean value`,
        );
      }
      found[key] = value;
    }
  }
  const limit = values.get("CONNECTION LIMIT");
  if (limit !== undefined) {
    const value = integerConstant(limit);
    if (value === undefined) {
      return refusal("IncompatibleChange", verb, "connection_limit requires an integer value");
    }
    if (value < -1) {
      return refusal("IncompatibleChange", verb, `invalid connection limit: ${value}`);
    }
    found.connectionLimit = value;
  }
  return found;
};

/** The canonical name of the encoding a value names, or PostgreSQL's refusal. */
const encodingOf = (verb: string, written: Written): string | ClusterRefusal => {
  const code = integerConstant(written);
  const name = code === undefined ? encodingName(textOf(written)) : serverEncodings[code];
  return name !== undefined && serverEncodings.includes(name)
    ? name
    : refusal(
        "IncompatibleChange",
        verb,
        `${textOf(written)} is not a valid encoding ${code === undefined ? "name" : "code"}`,
      );
};

/** The provider-specific options and the providers that take them, in the order checked. */
const providerOptions = [
  [
    "BUILTIN_LOCALE",
    "builtin",
    "BUILTIN_LOCALE cannot be specified unless locale provider is builtin",
  ],
  ["ICU_LOCALE", "icu", "ICU locale cannot be specified unless locale provider is ICU"],
  ["ICU_RULES", "icu", "ICU rules cannot be specified unless locale provider is ICU"],
] as const;

const databaseScope = (context: TablespaceContext) =>
  clusterDatabaseScope(context.cluster, context.databases.externals);

const resolve = (context: TablespaceContext, verb: string, name: string) =>
  resolveDatabase(name, verb, databaseScope(context));

/** What replay knows of a database: its definition, or the facts of one it did not create. */
const knownOf = (context: TablespaceContext, name: string): ClusterDefinition => {
  const { cluster } = context;
  const definition = cluster.databases.get(name);
  return isCreatedDatabase(definition) ? definition : (cluster.databaseFacts.get(name) ?? {});
};

/** `template0` and `template1` are templates until a statement says otherwise. */
const isTemplate = (context: TablespaceContext, name: string): boolean =>
  (knownOf(context, name)[templateKey] as boolean | undefined) ??
  (name === "template0" || name === "template1");

/** Writes what a statement changes of the database `name`, created by replay or not. */
const update = (
  context: TablespaceContext,
  name: string,
  edit: (known: ClusterDefinition) => ClusterDefinition,
): void => {
  const { cluster } = context;
  const next = edit(knownOf(context, name));
  const map = isCreatedDatabase(cluster.databases.get(name))
    ? cluster.databases
    : cluster.databaseFacts;
  map.set(name, next);
};

/** `definition` in the tablespace `name`; the default one is absent from the model. */
const withTablespace = (
  context: TablespaceContext,
  definition: ClusterDefinition,
  name: string | undefined,
): ClusterDefinition => {
  const { [tablespaceOption]: _, ...rest } = definition;
  return name === undefined || name === context.cluster.systemTablespaces.pg_default
    ? rest
    : { ...rest, [tablespaceOption]: name };
};

/** The tablespace a database can have as its default, resolved. */
const databaseTablespace = (
  context: TablespaceContext,
  verb: string,
  name: string,
  used: Set<string>,
): ClusterRefusal | undefined => {
  const kind = tablespaceKind(
    name,
    clusterTablespaceScope(context.cluster, context.externalTablespaces),
  );
  if (kind === undefined) {
    return refusal("UndeclaredTablespace", verb, `tablespace "${name}" does not exist`);
  }
  if (name === context.cluster.systemTablespaces.pg_global) {
    return refusal("IncompatibleChange", verb, "pg_global cannot be used as default tablespace");
  }
  if (kind === "external") {
    used.add(name);
  }
  return undefined;
};

export const createDatabase = (
  context: TablespaceContext,
  statement: CreateDatabase,
): ClusterRefusal | undefined => {
  const { cluster } = context;
  const { name } = statement;
  const verb = `CREATE DATABASE ${name}`;
  const incompatible = (reason: string) => refusal("IncompatibleChange", verb, reason);
  const options = readOptions(verb, statement.options);
  if ("code" in options) {
    return options;
  }
  const { oid, values } = options;
  const text = (option: DatabaseOptionName) => {
    const written = values.get(option);
    return written === undefined ? undefined : textOf(written);
  };
  const encodingValue = values.get("ENCODING");
  const encoding = encodingValue === undefined ? undefined : encodingOf(verb, encodingValue);
  if (typeof encoding === "object") {
    return encoding;
  }
  const provider = text("LOCALE_PROVIDER")?.toLowerCase();
  if (provider !== undefined && !["builtin", "icu", "libc"].includes(provider)) {
    return incompatible(`unrecognized locale provider: ${text("LOCALE_PROVIDER")}`);
  }
  const attributes = attributesOf(verb, options);
  if ("code" in attributes) {
    return attributes;
  }
  // A plain name, not a role specification (planner decision E5).
  const owner = text("OWNER");
  const roles = roleScope(cluster, context.externals);
  const ownerKind = owner === undefined ? undefined : resolvePlainRole(owner, roles);
  if (owner !== undefined && ownerKind === undefined) {
    return refusal("UndeclaredRole", verb, `role "${owner}" does not exist`);
  }
  const template = text("TEMPLATE") ?? "template1";
  const source = resolve(context, verb, template);
  if ("code" in source) {
    return refusal(source.code, verb, `template database "${template}" does not exist`);
  }
  const strategy = text("STRATEGY");
  if (strategy !== undefined && !["file_copy", "wal_log"].includes(strategy.toLowerCase())) {
    return incompatible(`invalid create database strategy "${strategy}"`);
  }
  for (const [option, takes, reason] of providerOptions) {
    // Without a written provider, the one of the template decides, which replay does not know.
    if (provider !== undefined && provider !== takes && values.has(option)) {
      return incompatible(reason);
    }
  }
  const tablespace = text("TABLESPACE");
  const used = new Set<string>();
  if (tablespace !== undefined) {
    const problem = databaseTablespace(context, verb, tablespace, used);
    if (problem !== undefined) {
      return problem;
    }
  }
  if (!("code" in resolve(context, verb, name))) {
    return refusal("DuplicateDatabase", verb, `database "${name}" already exists`);
  }
  if (oid !== undefined) {
    for (const [other, definition] of cluster.databases) {
      if (definition?.[oidKey] === oid) {
        return incompatible(`database OID ${oid} is already in use by database "${other}"`);
      }
    }
  }
  let definition: ClusterDefinition = {
    [allowConnectionsKey]: attributes.allowConnections ?? true,
    [connectionLimitKey]: attributes.connectionLimit ?? -1,
    [templateKey]: attributes.isTemplate ?? false,
    ...(encoding === undefined ? {} : { [encodingKey]: encoding }),
    ...(oid === undefined ? {} : { [oidKey]: oid }),
    ...Object.fromEntries(
      writtenKeys.flatMap(([option, key]) => {
        const value = text(option);
        return value === undefined ? [] : [[key, value]];
      }),
    ),
  };
  definition = withTablespace(
    context,
    definition,
    tablespace ?? (knownOf(context, template)[tablespaceOption] as string | undefined),
  );
  cluster.databases.set(name, owner === undefined ? definition : withOwner(definition, owner));
  cluster.databaseFacts.delete(name);
  if (ownerKind === "external") {
    context.use(owner!);
  }
  if (source.kind === "external") {
    context.useDatabase(template);
  }
  used.forEach(context.useTablespace);
  recordChange(cluster, "database", "create", name);
  return undefined;
};

/** The effect every `ALTER DATABASE` of a database that resolved has. */
const altered = (context: TablespaceContext, name: string, kind: string): void => {
  if (kind === "external") {
    context.useDatabase(name);
  }
  recordChange(context.cluster, "database", "alter", name);
};

/** `ALTER DATABASE name [[WITH] option …]`: `DEFAULT` sets the default. */
export const alterDatabase = (
  context: TablespaceContext,
  statement: AlterDatabase,
): ClusterRefusal | undefined => {
  const { name } = statement;
  const verb = `ALTER DATABASE ${name}`;
  const options = readOptions(verb, statement.options);
  if ("code" in options) {
    return options;
  }
  const attributes = attributesOf(verb, options);
  if ("code" in attributes) {
    return attributes;
  }
  const found = resolve(context, verb, name);
  if ("code" in found) {
    return found;
  }
  const { names } = options;
  const created = isCreatedDatabase(context.cluster.databases.get(name));
  update(context, name, (known) => ({
    ...known,
    ...(names.has("IS_TEMPLATE") ? { [templateKey]: attributes.isTemplate ?? false } : {}),
    // Of a database replay did not create, only the template flag is read again.
    ...(created && names.has("ALLOW_CONNECTIONS")
      ? { [allowConnectionsKey]: attributes.allowConnections ?? true }
      : {}),
    ...(created && names.has("CONNECTION LIMIT")
      ? { [connectionLimitKey]: attributes.connectionLimit ?? -1 }
      : {}),
  }));
  altered(context, name, found.kind);
  return undefined;
};

/** `ALTER DATABASE … OWNER TO`: the role resolves first. */
export const alterDatabaseOwner = (
  context: TablespaceContext,
  statement: AlterDatabaseOwner,
): ClusterRefusal | undefined => {
  const { cluster } = context;
  const { name, owner } = statement;
  const verb = `ALTER DATABASE ${name}`;
  const used = new Set<string>();
  const role = namedRole(context, verb, owner, used);
  if (typeof role !== "string") {
    return role;
  }
  const found = resolve(context, verb, name);
  if ("code" in found) {
    return found;
  }
  const definition = cluster.databases.get(name);
  if (isCreatedDatabase(definition)) {
    cluster.databases.set(name, followOwner("DATABASE", definition, withOwner(definition, owner)));
  }
  used.forEach(context.use);
  altered(context, name, found.kind);
  return undefined;
};

/** `ALTER DATABASE … [SET] TABLESPACE`, the statement read with its names as written. */
export const alterDatabaseTablespace = (
  context: TablespaceContext,
  statement: AlterDatabaseTablespace,
): ClusterRefusal | undefined => {
  const { name, tablespace } = statement;
  const verb = `ALTER DATABASE ${name}`;
  const found = resolve(context, verb, name);
  if ("code" in found) {
    return found;
  }
  const used = new Set<string>();
  const problem = databaseTablespace(context, verb, tablespace, used);
  if (problem !== undefined) {
    return problem;
  }
  update(context, name, (known) => withTablespace(context, known, tablespace));
  used.forEach(context.useTablespace);
  altered(context, name, found.kind);
  return undefined;
};

/** `REFRESH COLLATION VERSION`: the new version is the host's, so a recorded one goes. */
export const refreshDatabaseCollationVersion = (
  context: TablespaceContext,
  statement: AlterDatabaseRefreshCollationVersion,
): ClusterRefusal | undefined => {
  const { name } = statement;
  const found = resolve(context, `ALTER DATABASE ${name}`, name);
  if ("code" in found) {
    return found;
  }
  update(context, name, ({ [collationVersionKey]: _, ...rest }) => rest);
  altered(context, name, found.kind);
  return undefined;
};

/** `ALTER DATABASE … SET | RESET`: the database, then the parameter (planner decision E6). */
export const alterDatabaseSetting = (
  context: TablespaceContext,
  statement: AlterDatabaseSetting,
): ClusterRefusal | undefined => {
  const { cluster } = context;
  const { name, setting } = statement;
  const verb = `ALTER DATABASE ${name}`;
  const found = resolve(context, verb, name);
  if ("code" in found) {
    return found;
  }
  const definition = cluster.databases.get(name);
  const result = alterSettings(
    isCreatedDatabase(definition) ? definition : undefined,
    undefined,
    setting,
    verb,
  );
  if ("code" in result) {
    return result;
  }
  if (result.definition !== undefined) {
    cluster.databases.set(name, result.definition);
  }
  altered(context, name, found.kind);
  return undefined;
};

/** `ALTER DATABASE … RENAME TO`: the settings of roles follow. */
export const renameDatabase = (
  context: TablespaceContext,
  statement: AlterDatabaseRename,
): ClusterRefusal | undefined => {
  const { cluster } = context;
  const { name, newName } = statement;
  const verb = `ALTER DATABASE ${name}`;
  const found = resolve(context, verb, name);
  if ("code" in found) {
    return found;
  }
  if (!("code" in resolve(context, verb, newName))) {
    return refusal("DuplicateDatabase", verb, `database "${newName}" already exists`);
  }
  altered(context, name, found.kind);
  const definition = cluster.databases.get(name);
  // The template flag of `template0` and `template1` goes with them.
  const facts = isCreatedDatabase(definition)
    ? undefined
    : { ...cluster.databaseFacts.get(name), [templateKey]: isTemplate(context, name) };
  cluster.databases.delete(name);
  cluster.databaseFacts.delete(name);
  cluster.databases.set(newName, definition);
  if (facts !== undefined) {
    cluster.databaseFacts.set(newName, facts);
  }
  cluster.removedDatabases.add(name);
  followDatabaseSettings(cluster, name, newName);
  return undefined;
};

/** `DROP DATABASE [IF EXISTS] [(FORCE)]`: a template is not dropped. */
export const dropDatabase = (
  context: TablespaceContext,
  statement: DropDatabase,
): ClusterRefusal | undefined => {
  const { cluster } = context;
  const { name } = statement;
  const verb = `DROP DATABASE ${name}`;
  const found = resolve(context, verb, name);
  if ("code" in found) {
    if (statement.ifExists !== true) {
      return found;
    }
  } else {
    if (isTemplate(context, name)) {
      return refusal("IncompatibleChange", verb, "cannot drop a template database");
    }
    if (found.kind === "external") {
      context.useDatabase(name);
    }
    cluster.databases.delete(name);
    cluster.databaseFacts.delete(name);
    cluster.removedDatabases.add(name);
    followDatabaseSettings(cluster, name);
  }
  recordChange(cluster, "database", "drop", name);
  return undefined;
};
