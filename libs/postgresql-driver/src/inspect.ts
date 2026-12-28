// Live introspection into the canonical model (ADR 0004, "Live introspection", item 1). The
// catalogs are read directly into the shape `canonicalDatabaseSchema` gives a declared model, so
// that the two compare with `verifySchema`. Unsupported live objects fail introspection.
import { Data, Effect, Option } from "effect";

import {
  defaultPrivilegesKey,
  functionKey,
  tableKey as identityKey,
  operatorClassKey,
  operatorFamilyKey,
  privilegesKey,
  publicationMemberKey,
  securityLabelKey,
  triggerKey,
} from "@uncutsql/core";
import type {
  Constraint,
  DatabaseAccessMethod,
  DatabaseCast,
  DatabaseCollation,
  DatabaseColumn,
  DatabaseConversion,
  DatabaseDefaultPrivileges,
  DatabaseDomain,
  DatabaseEnum,
  DatabaseExtension,
  DatabaseForeignData,
  DatabaseFunction,
  DatabaseIndex,
  DatabaseLanguage,
  DatabaseNamespace,
  DatabaseOperator,
  DatabaseOperatorClass,
  DatabaseOperatorFamily,
  DatabasePrivileges,
  DatabasePublication,
  DatabasePublicationMember,
  DatabaseSchema,
  DatabaseSecurityLabel,
  DatabaseSequence,
  DatabaseStatistics,
  DatabaseSubscription,
  DatabaseTable,
  DatabaseTextSearchObject,
  DatabaseTransform,
  DatabaseTrigger,
  DatabaseType,
  DatabaseView,
  SchemaValue,
} from "@uncutsql/core";
import { compareCodePoints, lowercaseAscii } from "@uncutsql/core/utils";
import {
  accessMethodExtension,
  builtinSignature,
  columnDefaultsKey,
  dialect,
  extensionCatalog,
  extensionFunctions,
  extensionOperatorClass,
  extensionRelation,
  extensionType,
  fixedExtensionSchema,
  identitySequenceName,
  intervalFullPrecision,
  intervalRanges,
  isBuiltinTypeName,
  isOperatorClassOf,
  multirangeIdentity,
  sameAccess,
  sortAccessItems,
  typeOfLabel,
  viewReloptions,
} from "@uncutsql/postgresql";
import type { DataType, DataTypeName, IndexMethod } from "@uncutsql/postgresql";

import type { PostgresSession } from "./connection.ts";
import { describeCause, PostgresExecutionError } from "./error.ts";
import { afterKeyExpression, partitionBound, partitionKeyText } from "./partitions.ts";
import { castKey, noObjects, transformKey } from "./scope.ts";
import type { DatabaseWide, Scope } from "./scope.ts";

/**
 * The history table of ADR 0004 and the progress table of ADR 0030 Decision 5, excluded from
 * introspection with their constraints and indexes.
 */
export const historySchema = "public";
export const historyTable = "__uncutsql_migrations";
export const progressTable = "__uncutsql_progress";

/** The SQL list of the driver's reserved tables, in `historySchema`. */
export const driverTables = `('${historyTable}', '${progressTable}')`;

/** An escape string literal, whatever `standard_conforming_strings` is. */
/** A name as a quoted identifier. */
export const quoteIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`;

export const literal = (value: string): string =>
  `E'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

/** User namespaces: not `pg_*` (system, toast and temporary schemas) nor `information_schema`. */
export const userNamespace = (alias: string): string =>
  `${alias}.nspname NOT LIKE 'pg\\_%' AND ${alias}.nspname <> 'information_schema' AND ${alias}.oid <> pg_my_temp_schema()`;

/** The user namespaces named in `scope`, the managed ones (ADR 0024 Decision 4). */
export const managedNamespace = (alias: string, scope: readonly string[]): string =>
  `${alias}.nspname = ANY(ARRAY[${scope.map(literal).join(", ")}]::text[]) AND ${userNamespace(alias)}`;

/**
 * The database-wide objects of one kind that the scope holds, by name (ADR 0073 Decision 17.1):
 * `column` is the name expression of the kind's catalog row.
 */
export const heldNames = (
  objects: Scope["objects"],
  kind:
    | "accessMethods"
    | "externalPublications"
    | "languages"
    | "publications"
    | "servers"
    | "subscriptions"
    | "wrappers",
  column: string,
): string =>
  objects === "every"
    ? // `extract` has no external declaration: it reads no member of an external publication.
      kind === "externalPublications"
      ? "FALSE"
      : "TRUE"
    : `${column}::text = ANY(ARRAY[${objects[kind].map(literal).join(", ")}]::text[])`;

/** The role of the user mapping row `alias` (`pg_user_mappings`) as `inspect` gives it. */
const userMappingRole = (alias: string): string =>
  `CASE WHEN ${alias}.umuser = 0 THEN 'PUBLIC' WHEN ${alias}.usename = current_user THEN 'CURRENT_USER'
        ELSE ${alias}.usename::text END`;

/** The user mappings of the scope, by role and server, for the `pg_user_mappings` row `alias`. */
export const heldMappings = (objects: Scope["objects"], alias: string): string =>
  objects === "every"
    ? "TRUE"
    : heldPairs(objects.userMappings, userMappingRole(alias), `${alias}.srvname::text`);

/** The row whose two expressions `first` and `second` are one of `pairs`; none when there are none. */
export const heldPairs = (
  pairs: readonly (readonly [string, string])[],
  first: string,
  second: string,
): string =>
  pairs.length === 0
    ? "FALSE"
    : `EXISTS (SELECT 1 FROM (VALUES ${pairs
        .map((pair) => `(${literal(pair[0])}, ${literal(pair[1])})`)
        .join(", ")}) held(one, two) WHERE held.one = ${first} AND held.two = ${second})`;

/**
 * The extensions that `pg_catalog` holds: `plpgsql`, the model's default entry (ADR 0061 Decision
 * 13.4), and the catalog entries whose control file fixes that schema (ADR 0073 Decision 15.3).
 */
export const catalogExtensionNames: readonly string[] = [
  "plpgsql",
  ...extensionCatalog.map(({ name }) => name),
].filter((name) => fixedExtensionSchema(name) === "pg_catalog");

/** The `pg_extension` row `extension` is one of the extensions that `pg_catalog` holds. */
export const catalogExtension = (extension: string): string =>
  `${extension}.extname IN (${catalogExtensionNames.map(literal).join(", ")})`;

/** Not a member of an extension, for the row `oid` of the catalog `catalog`. */
export const notExtensionOwned = (catalog: string, oid: string): string => `NOT EXISTS (
  SELECT 1 FROM pg_depend member
  WHERE member.classid = '${catalog}'::regclass AND member.objid = ${oid}
    AND member.refclassid = 'pg_extension'::regclass AND member.deptype = 'e')`;

/**
 * Neither a member of an extension nor part of one, for the `pg_class` row `relation`: an index
 * follows its table, and the relation of a composite type has no membership row of its own.
 */
export const notExtensionRelation = (relation: string): string =>
  [
    notExtensionOwned("pg_class", `${relation}.oid`),
    notExtensionOwned(
      "pg_class",
      `ANY(SELECT x.indrelid FROM pg_index x WHERE x.indexrelid = ${relation}.oid)`,
    ),
    `(${relation}.relkind <> 'c' OR ${notExtensionOwned("pg_type", `${relation}.reltype`)})`,
  ].join(" AND ");

/** Neither the history nor the progress table, for a relation `relation` in `namespace`. */
export const notHistory = (namespace: string, relation: string): string =>
  `NOT (${namespace}.nspname = '${historySchema}' AND ${relation}.relname IN ${driverTables})`;

/** Whether the sequence `relation` is owned by an identity column (an internal dependency). */
export const identityOwned = (relation: string): string => `EXISTS (
  SELECT 1 FROM pg_depend dep
  JOIN pg_attribute owner ON owner.attrelid = dep.refobjid AND owner.attnum = dep.refobjsubid
  WHERE dep.classid = 'pg_class'::regclass AND dep.objid = ${relation}.oid
    AND dep.refclassid = 'pg_class'::regclass AND dep.deptype = 'i' AND owner.attidentity <> '')`;

/**
 * The `pg_description` text of the row `oid` of the catalog `catalog`, or of its column
 * `subobject`, or NULL (ADR 0029 Decision 4).
 */
export const description = (catalog: string, oid: string, subobject = "0"): string =>
  `(SELECT note.description FROM pg_description note
  WHERE note.classoid = '${catalog}'::regclass AND note.objoid = ${oid}
    AND note.objsubid = ${subobject})`;

/**
 * The role `owner` (an `oid` of `pg_authid`) names, NULL for the connected role: the migration role
 * has no name in the model nor the fingerprint (ADR 0074 Decision 3.3).
 */
export const ownerRole = (owner: string): string =>
  `NULLIF(pg_get_userbyid(${owner}), current_user)`;

/** The tablespace of `relation`, NULL for the default one and for `pg_default`. */
export const tablespaceName = (relation: string): string => `(SELECT s.spcname FROM pg_tablespace s
  WHERE s.oid = ${relation}.reltablespace AND s.spcname <> 'pg_default')`;

/** `ownerRole` of the schema `namespace`: the `pg_database_owner` of a fresh `public` reads as none. */
export const namespaceOwnerRole = (namespace: string): string => `CASE
    WHEN ${namespace}.nspname = 'public' AND pg_get_userbyid(${namespace}.nspowner) = 'pg_database_owner'
    THEN NULL ELSE ${ownerRole(`${namespace}.nspowner`)} END`;

/** `model` with the owner of `row` where replay records it: under `key` in `bag`. */
const withOwner = <A extends object>(
  row: Row,
  model: A,
  bag: "definition" | "options" = "definition",
  key = "postgresql:owner",
): A =>
  typeof row["ownerRole"] === "string"
    ? {
        ...model,
        [bag]: { ...(model as Record<string, object | undefined>)[bag], [key]: row["ownerRole"] },
      }
    : model;

/**
 * The comment of the `pg_namespace` row `namespace`: NULL for a member of an extension and for
 * the default comment of `public`.
 */
export const namespaceComment = (namespace: string): string => `CASE
  WHEN NOT ${notExtensionOwned("pg_namespace", `${namespace}.oid`)} THEN NULL
  WHEN ${namespace}.nspname = 'public'
    THEN NULLIF(${description("pg_namespace", `${namespace}.oid`)}, 'standard public schema')
  ELSE ${description("pg_namespace", `${namespace}.oid`)} END`;

/**
 * The comment of the `pg_extension` row `extension`: NULL for the default one of its installed
 * version.
 */
export const extensionComment = (extension: string): string => `NULLIF(
  ${description("pg_extension", `${extension}.oid`)},
  (SELECT available.comment FROM pg_available_extension_versions available
    WHERE available.name = ${extension}.extname AND available.version = ${extension}.extversion))`;

/**
 * The extension that owns the row `oid` of the catalog `catalog`, as a scalar subquery selecting
 * `value` from the `pg_extension` row `ex`.
 */
const owningExtension = (catalog: string, oid: string, value: string): string => `(SELECT ${value}
  FROM pg_depend dep JOIN pg_extension ex ON ex.oid = dep.refobjid
  WHERE dep.classid = '${catalog}'::regclass AND dep.objid = ${oid}
    AND dep.refclassid = 'pg_extension'::regclass AND dep.deptype = 'e')`;

/**
 * The extension type behind the type `oid`, or NULL: the type itself, or the element of an array
 * type, when an extension owns it. Names come from `pg_type`, so they do not depend on
 * `search_path`.
 */
export const extensionTypeOf = (oid: string): string => `(SELECT json_build_object(
    'schema', tn.nspname, 'name', base.typname, 'array', base.oid <> declared.oid,
    'extension', ${owningExtension("pg_type", "base.oid", "ex.extname")})
  FROM pg_type declared
  LEFT JOIN pg_type element ON element.typarray = declared.oid
  JOIN pg_type base ON base.oid = COALESCE(element.oid, declared.oid)
  JOIN pg_namespace tn ON tn.oid = base.typnamespace
  WHERE declared.oid = ${oid}
    AND ${owningExtension("pg_type", "base.oid", "ex.oid")} IS NOT NULL)`;

/**
 * The type of one of the kinds `typtypes` behind the type `oid`, or NULL: the type itself, or the element
 * (`typelem`) of an array type. Names come from `pg_type`, so they do not depend on
 * `search_path`.
 */
const typeOfKind = (
  oid: string,
  typtypes: readonly string[],
  also = "true",
): string => `(SELECT json_build_object(
    'schema', tn.nspname, 'name', base.typname, 'array', base.oid <> declared.oid)
  FROM pg_type declared
  LEFT JOIN pg_type element ON element.oid = declared.typelem AND element.typarray = declared.oid
  JOIN pg_type base ON base.oid = COALESCE(element.oid, declared.oid)
  JOIN pg_namespace tn ON tn.oid = base.typnamespace
  WHERE declared.oid = ${oid} AND base.typtype IN (${typtypes.map((kind) => `'${kind}'`).join(", ")}) AND ${also})`;

/** The enum behind the type `oid`, or NULL (ADR 0028 Decision 5). */
export const enumTypeOf = (oid: string): string => typeOfKind(oid, ["e"]);

/**
 * The domain behind the type `oid`, or NULL (ADR 0057 Decision 5.10). A domain of an extension is
 * not one of the model.
 */
const domainTypeOf = (oid: string): string =>
  typeOfKind(oid, ["d"], notExtensionOwned("pg_type", "base.oid"));

/**
 * The composite type of the model behind the type `oid`: a composite type of its own (relation
 * kind `c`, not a table's row type), a range or a multirange type of a user schema (ADR 0057
 * Decision 5.10), or NULL.
 */
const compositeTypeOf = (oid: string): string =>
  typeOfKind(
    oid,
    ["c", "r", "m"],
    `${userNamespace("tn")} AND ${notExtensionOwned("pg_type", "base.oid")}
    AND (base.typtype <> 'c'
      OR EXISTS (SELECT 1 FROM pg_class rc WHERE rc.oid = base.typrelid AND rc.relkind = 'c'))`,
  );

/**
 * The address of the unit (ADR 0031 Decision 3) that the row `oid` of the catalog `catalog`
 * belongs to, as `<catalog>:<oid>`.
 */
export const unitAddress = (catalog: string, oid: string): string => `'${catalog}:' || ${oid}`;

/** The table of the `pg_class` row `relation` when it is the index of one of its constraints. */
export const constraintIndexTable = (
  relation: string,
): string => `(SELECT x.indrelid FROM pg_index x
  JOIN pg_constraint k ON k.conindid = x.indexrelid AND k.conrelid = x.indrelid
    AND k.contype IN ('p', 'u', 'x')
  WHERE x.indexrelid = ${relation}.oid LIMIT 1)`;

/** A type of an operator family member, as the other live types are read. */
const memberType = (oid: string): string => `json_build_object('type', format_type(${oid}, NULL),
  'extensionType', ${extensionTypeOf(oid)}, 'enumType', ${enumTypeOf(oid)},
  'domainType', ${domainTypeOf(oid)}, 'compositeType', ${compositeTypeOf(oid)})`;

/**
 * The members of a family or class (ADR 0073 Decision 2.6): a member is the class's when it has an
 * `INTERNAL` dependency on a class, and the family's otherwise, so that `ALTER OPERATOR FAMILY … ADD`
 * members and the members of other types or of GiST, GIN and SP-GiST classes are read as the family's.
 * `owner` is the `oid` of the family or class.
 */
const memberQueries = (owner: string, held: "class" | "family"): string => {
  const owns = (catalog: string, member: string) => {
    const dependency = `SELECT 1 FROM pg_depend d WHERE d.classid = '${catalog}'::regclass
      AND d.objid = ${member}.oid AND d.refclassid = 'pg_opclass'::regclass AND d.deptype = 'i'`;
    return held === "class"
      ? `${member}.oid IN (SELECT d.objid FROM pg_depend d WHERE d.classid = '${catalog}'::regclass
          AND d.refclassid = 'pg_opclass'::regclass AND d.refobjid = ${owner} AND d.deptype = 'i')`
      : `${member}.${catalog === "pg_amop" ? "amopfamily" : "amprocfamily"} = ${owner}
          AND NOT EXISTS (${dependency})`;
  };
  return `json_build_object(
    'operators', (SELECT json_agg(json_build_object(
        'strategy', a.amopstrategy::int,
        'operator', (SELECT json_build_object('schema', on_.nspname, 'name', o.oprname)
          FROM pg_operator o JOIN pg_namespace on_ ON on_.oid = o.oprnamespace
          WHERE o.oid = a.amopopr),
        'left', ${memberType("a.amoplefttype")}, 'right', ${memberType("a.amoprighttype")},
        'orderFamily', (SELECT json_build_object('schema', sn.nspname, 'name', sf.opfname)
          FROM pg_opfamily sf JOIN pg_namespace sn ON sn.oid = sf.opfnamespace
          WHERE a.amoppurpose = 'o' AND sf.oid = a.amopsortfamily)))
      FROM pg_amop a WHERE ${owns("pg_amop", "a")}),
    'functions', (SELECT json_agg(json_build_object(
        'support', a.amprocnum::int,
        'left', CASE WHEN a.amproclefttype <> 0 THEN ${memberType("a.amproclefttype")} END,
        'right', CASE WHEN a.amproclefttype <> 0 THEN ${memberType("a.amprocrighttype")} END,
        'function', (SELECT json_build_object('schema', fn.nspname, 'name', p.proname, 'arguments',
            (SELECT COALESCE(json_agg(${memberType("u.type")} ORDER BY u.i), '[]'::json)
              FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY u(type, i)))
          FROM pg_proc p JOIN pg_namespace fn ON fn.oid = p.pronamespace
          WHERE p.oid = a.amproc)))
      FROM pg_amproc a WHERE ${owns("pg_amproc", "a")}))`;
};

/** The `OPTIONS` of `options` (a `text[]` of `name=value`) as a JSON list, in their stored order. */
const optionRows = (
  options: string,
): string => `(SELECT json_agg(json_build_object('name', o.name, 'value', o.value) ORDER BY o.at)
    FROM pg_options_to_table(${options}) WITH ORDINALITY o(name, value, at))`;

/** The function `oid` as `{ schema, name }`; `NULL` for no function. */
const functionRef = (
  oid: string,
): string => `(SELECT json_build_object('schema', n.nspname, 'name', p.proname)
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = ${oid})`;

/**
 * The subscriptions of this database that `held` keeps; `connection` is the expression of the
 * connection string.
 */
const subscriptionQuery = (connection: string, held: string): string => `
    SELECT ${unitAddress("pg_subscription", "s.oid")} AS unit, s.subname::text AS name,
      ${connection} AS connection, s.subenabled AS enabled, s.subbinary AS binary,
      s.substream::text AS streaming, s.subtwophasestate::text AS "twoPhase",
      s.subdisableonerr AS "disableOnError", s.subpasswordrequired AS "passwordRequired",
      s.subrunasowner AS "runAsOwner", s.subfailover AS failover, s.subslotname::text AS "slotName",
      s.subsynccommit AS "synchronousCommit", s.subpublications AS publications,
      s.suborigin AS origin, ${ownerRole("s.subowner")} AS "ownerRole",
      ${description("pg_subscription", "s.oid")} AS comment
    FROM pg_subscription s
    WHERE s.subdbid = (SELECT d.oid FROM pg_database d WHERE d.datname = current_database())
      AND ${held}
    ORDER BY s.subname::text COLLATE "C"`;

/**
 * ADR 0073 Decision 13.5: the labels of `pg_seclabel` (never `pg_shseclabel`, which holds the shared
 * objects) of the objects the model holds, and of the objects that a declared extension provides:
 * `extension` names the owner of those. `column` is set for a column label. `argKey` is read by
 * `inspect` only: the fingerprint holds no object identifier.
 */
export const securityLabelQuery = ({ namespaces: scope, objects }: Scope): string => `
    SELECT l.provider, l.label, CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'view'
        WHEN 'S' THEN 'sequence' ELSE 'table' END AS kind,
      n.nspname AS schema, c.relname AS name, a.attname AS "column", NULL::text AS extension,
      NULL::text AS "argKey", NULL::text[] AS "argTypes"
    FROM pg_seclabel l
    JOIN pg_class c ON l.classoid = 'pg_class'::regclass AND c.oid = l.objoid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = l.objsubid AND l.objsubid > 0
    WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm', 'S') AND ${managedNamespace("n", scope)}
      AND ${notHistory("n", "c")} AND ${notExtensionRelation("c")}
    UNION ALL
    SELECT l.provider, l.label, 'namespace', n.nspname, n.nspname, NULL, NULL, NULL, NULL
    FROM pg_seclabel l
    JOIN pg_namespace n ON l.classoid = 'pg_namespace'::regclass AND n.oid = l.objoid
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_namespace", "n.oid")}
    UNION ALL
    SELECT l.provider, l.label, CASE t.typtype WHEN 'e' THEN 'enum' WHEN 'd' THEN 'domain'
        ELSE 'type' END,
      n.nspname, t.typname, NULL, ${owningExtension("pg_type", "t.oid", "ex.extname")}, NULL, NULL
    FROM pg_seclabel l
    JOIN pg_type t ON l.classoid = 'pg_type'::regclass AND t.oid = l.objoid
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typtype IN ('e', 'd', 'c', 'r')
      AND (${managedNamespace("n", scope)} OR ${owningExtension("pg_type", "t.oid", "ex.extname")} IS NOT NULL)
      AND (${notExtensionOwned("pg_type", "t.oid")} OR ${owningExtension("pg_type", "t.oid", "ex.extname")} IS NOT NULL)
    UNION ALL
    SELECT l.provider, l.label, 'function', n.nspname, p.proname, NULL,
      ${owningExtension("pg_proc", "p.oid", "ex.extname")}, p.proargtypes::text,
      ARRAY(SELECT format_type(u.type, NULL) FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY u(type, i)
        ORDER BY u.i)
    FROM pg_seclabel l
    JOIN pg_proc p ON l.classoid = 'pg_proc'::regclass AND p.oid = l.objoid
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE ${managedNamespace("n", scope)} OR ${owningExtension("pg_proc", "p.oid", "ex.extname")} IS NOT NULL
    UNION ALL
    SELECT l.provider, l.label, 'language', NULL, g.lanname, NULL,
      ${owningExtension("pg_language", "g.oid", "ex.extname")}, NULL, NULL
    FROM pg_seclabel l
    JOIN pg_language g ON l.classoid = 'pg_language'::regclass AND g.oid = l.objoid
    WHERE ${owningExtension("pg_language", "g.oid", "ex.extname")} IS NOT NULL
      OR ${heldNames(objects, "languages", "g.lanname")}
    UNION ALL
    SELECT l.provider, l.label, 'publication', NULL, p.pubname, NULL, NULL, NULL, NULL
    FROM pg_seclabel l
    JOIN pg_publication p ON l.classoid = 'pg_publication'::regclass AND p.oid = l.objoid
    WHERE ${heldNames(objects, "publications", "p.pubname")}
    UNION ALL
    SELECT l.provider, l.label, 'subscription', NULL, s.subname, NULL, NULL, NULL, NULL
    FROM pg_seclabel l
    JOIN pg_subscription s ON l.classoid = 'pg_subscription'::regclass AND s.oid = l.objoid
    WHERE l.objsubid = 0 AND ${heldNames(objects, "subscriptions", "s.subname")}
    ORDER BY 3, 4, 5, 6, 1`;

/**
 * Not a function that belongs to a type, for the `pg_proc` row `p`: the constructors of a range or
 * multirange type (ADR 0057 Decision 5.10) and the I/O functions of a base type, which is refused.
 */
const notTypeFunction = `NOT EXISTS (SELECT 1 FROM pg_depend d JOIN pg_type rt ON rt.oid = d.refobjid
        WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid
          AND d.refclassid = 'pg_type'::regclass AND d.deptype = 'i' AND rt.typtype IN ('r', 'm'))
      AND NOT EXISTS (SELECT 1 FROM pg_type bt WHERE bt.typtype = 'b' AND p.oid IN (
        bt.typinput, bt.typoutput, bt.typreceive, bt.typsend, bt.typmodin, bt.typmodout,
        bt.typanalyze, bt.typsubscript))`;

/** The held extension (managed or in `pg_catalog`) that owns the row `oid` of `catalog`. */
const heldExtensionOf = (
  catalog: string,
  oid: string,
  scope: readonly string[],
): string => `(SELECT ex.extname::text FROM pg_depend dep
  JOIN pg_extension ex ON ex.oid = dep.refobjid
  JOIN pg_namespace en ON en.oid = ex.extnamespace
  WHERE dep.classid = '${catalog}'::regclass AND dep.objid = ${oid}
    AND dep.refclassid = 'pg_extension'::regclass AND dep.deptype = 'e'
    AND (${managedNamespace("en", scope)} OR ${catalogExtension("ex")}))`;

/** A built-in object of `pg_catalog`: created by initdb, and no extension's. */
const builtinObject = (catalog: string, oid: string): string =>
  `(${oid} < 16384 AND ${notExtensionOwned(catalog, oid)})`;

/** The role `role` (an `oid`) as an item of the list of row `o` names it. */
const accessRole = (role: string): string => `CASE
    WHEN ${role} = 0 THEN 'public'
    WHEN pg_get_userbyid(${role}) = current_user THEN
      CASE WHEN o."publicSchema" AND ${role} = o.owner THEN 'pg_database_owner' ELSE 'CURRENT_USER' END
    WHEN o.system AND ${role} = o.owner THEN 'CURRENT_USER'
    ELSE pg_get_userbyid(${role})::text END`;

/** The items of the list `list` that are state: not those of the migration role on `public`. */
const accessState = (
  list: string,
): string => `SELECT x.grantor, x.grantee, x.privilege_type, x.is_grantable
    FROM aclexplode(${list}) x
    WHERE NOT (o."publicSchema" AND x.grantee <> o.owner AND pg_get_userbyid(x.grantee) = current_user)`;

const accessJson = (
  list: string,
): string => `(SELECT COALESCE(json_agg(json_build_object('grantee', ${accessRole("i.grantee")},
    'grantor', ${accessRole("i.grantor")}, 'privilege', i.privilege_type,
    'grantable', i.is_grantable)), '[]'::json) FROM (${accessState(list)}) i)`;

/**
 * ADR 0074 Decision 11.3, planner decisions J2, J4 to J6: the access lists that differ, as sets,
 * from their default: `pg_init_privs` when the object has a row there, else `acldefault` of the
 * owner. One row per object or column, with its items and those of its default. Read: the objects
 * of managed schemas, the database-wide objects the scope holds, the members of the extensions of
 * the managed schemas and of `pg_catalog`, and every built-in object (`heldPrivilegeRows` keeps
 * those the scope holds).
 */
export const privilegeQuery = ({ namespaces: scope, objects }: Scope): string => {
  const columns = `classid, objid, objsubid, kind, owner, acl, object, schema, name, "column",
    extension, system, builtin, "publicSchema", "argKey", "argTypes", "argNames", holder, unit`;
  const noArguments = "NULL::text, NULL::text[], NULL::text[]";
  const relationFilter = `c.relkind IN ('r', 'p', 'f', 'v', 'm', 'S')
      AND (e.extension IS NOT NULL OR (${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
        AND ${notExtensionRelation("c")}))`;
  const relation = `FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL (SELECT ${heldExtensionOf("pg_class", "c.oid", scope)} AS extension) e
    CROSS JOIN LATERAL (SELECT (SELECT t.oid FROM pg_depend d JOIN pg_class t ON t.oid = d.refobjid
        WHERE c.relkind = 'S' AND d.classid = 'pg_class'::regclass AND d.objid = c.oid
          AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'i' LIMIT 1) AS oid) holder`;
  const holder = `(SELECT t.relname::text FROM pg_class t WHERE t.oid = holder.oid)`;
  const relationUnit = unitAddress("pg_class", "COALESCE(holder.oid, c.oid)");
  const lists = [
    `SELECT 'pg_class'::regclass::oid, c.oid, 0,
      CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END::"char", c.relowner, c.relacl,
      CASE c.relkind WHEN 'S' THEN 'sequence' WHEN 'v' THEN 'view' WHEN 'm' THEN 'view'
        ELSE 'table' END,
      n.nspname::text, c.relname::text, NULL::text, e.extension, e.extension IS NOT NULL, false,
      false, ${noArguments}, ${holder}, ${relationUnit}
    ${relation}
    WHERE ${relationFilter}`,
    `SELECT 'pg_class'::regclass::oid, c.oid, a.attnum::integer, 'c'::"char", c.relowner, a.attacl,
      CASE WHEN e.extension IS NULL AND c.relkind IN ('v', 'm') THEN 'viewColumn' ELSE 'column' END,
      n.nspname::text, c.relname::text, a.attname::text, e.extension, e.extension IS NOT NULL,
      false, false, ${noArguments}, ${holder}, ${relationUnit}
    ${relation}
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE ${relationFilter}`,
    `SELECT 'pg_namespace'::regclass::oid, n.oid, 0, 'n'::"char", n.nspowner, n.nspacl, 'namespace',
      NULL::text, n.nspname::text, NULL::text, NULL::text, false, false, n.nspname = 'public',
      ${noArguments}, NULL::text, NULL::text
    FROM pg_namespace n
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_namespace", "n.oid")}`,
    `SELECT 'pg_type'::regclass::oid, t.oid, 0, 'T'::"char", t.typowner, t.typacl,
      CASE WHEN e.extension IS NOT NULL OR n.nspname = 'pg_catalog' THEN 'type'
        WHEN t.typtype = 'e' THEN 'enum' WHEN t.typtype = 'd' THEN 'domain' ELSE 'type' END,
      n.nspname::text, t.typname::text, NULL::text, e.extension,
      e.extension IS NOT NULL OR b.builtin, b.builtin, false, ${noArguments},
      CASE WHEN r.relkind <> 'c' THEN r.relname::text END,
      CASE WHEN r.oid IS NULL OR r.relkind = 'c' THEN ${unitAddress("pg_type", "t.oid")}
        ELSE ${unitAddress("pg_class", "r.oid")} END
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    LEFT JOIN pg_class r ON r.oid = t.typrelid
    CROSS JOIN LATERAL (SELECT ${heldExtensionOf("pg_type", "t.oid", scope)} AS extension) e
    CROSS JOIN LATERAL (SELECT n.nspname = 'pg_catalog'
      AND ${builtinObject("pg_type", "t.oid")} AS builtin) b
    WHERE t.typtype <> 'm' AND NOT EXISTS (SELECT 1 FROM pg_type el WHERE el.typarray = t.oid)
      AND (e.extension IS NOT NULL OR b.builtin
        OR (${managedNamespace("n", scope)} AND t.typtype <> 'b'
          AND ${notExtensionOwned("pg_type", "t.oid")}
          AND (r.oid IS NULL OR (${notHistory("n", "r")} AND ${notExtensionRelation("r")}))))`,
    `SELECT 'pg_proc'::regclass::oid, p.oid, 0, 'f'::"char", p.proowner, p.proacl, 'function',
      n.nspname::text, p.proname::text, NULL::text, e.extension,
      e.extension IS NOT NULL OR b.builtin, b.builtin, false, p.proargtypes::text,
      ARRAY(SELECT format_type(u.type, NULL) FROM unnest(p.proargtypes::oid[])
        WITH ORDINALITY u(type, i) ORDER BY u.i),
      ARRAY(SELECT y.typname::text FROM unnest(p.proargtypes::oid[])
        WITH ORDINALITY u(type, i) JOIN pg_type y ON y.oid = u.type ORDER BY u.i),
      NULL::text, ${unitAddress("pg_proc", "p.oid")}
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN LATERAL (SELECT ${heldExtensionOf("pg_proc", "p.oid", scope)} AS extension) e
    CROSS JOIN LATERAL (SELECT n.nspname = 'pg_catalog'
      AND ${builtinObject("pg_proc", "p.oid")} AS builtin) b
    WHERE e.extension IS NOT NULL OR b.builtin
      OR (${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_proc", "p.oid")}
        AND ${notTypeFunction})`,
    `SELECT 'pg_language'::regclass::oid, g.oid, 0, 'l'::"char", g.lanowner, g.lanacl, 'language',
      NULL::text, g.lanname::text, NULL::text, e.extension,
      e.extension IS NOT NULL OR b.builtin, b.builtin, false, ${noArguments}, NULL::text,
      ${unitAddress("pg_language", "g.oid")}
    FROM pg_language g
    CROSS JOIN LATERAL (SELECT ${heldExtensionOf("pg_language", "g.oid", scope)} AS extension) e
    CROSS JOIN LATERAL (SELECT ${builtinObject("pg_language", "g.oid")} AS builtin) b
    WHERE e.extension IS NOT NULL OR b.builtin
      OR (g.oid >= 16384 AND ${notExtensionOwned("pg_language", "g.oid")}
        AND ${heldNames(objects, "languages", "g.lanname")})`,
    `SELECT 'pg_foreign_data_wrapper'::regclass::oid, w.oid, 0, 'F'::"char", w.fdwowner, w.fdwacl,
      'foreignDataWrapper', NULL::text, w.fdwname::text, NULL::text, e.extension,
      e.extension IS NOT NULL, false, false, ${noArguments}, NULL::text,
      ${unitAddress("pg_foreign_data_wrapper", "w.oid")}
    FROM pg_foreign_data_wrapper w
    CROSS JOIN LATERAL (SELECT
      ${heldExtensionOf("pg_foreign_data_wrapper", "w.oid", scope)} AS extension) e
    WHERE e.extension IS NOT NULL
      OR (${notExtensionOwned("pg_foreign_data_wrapper", "w.oid")}
        AND ${heldNames(objects, "wrappers", "w.fdwname")})`,
    `SELECT 'pg_foreign_server'::regclass::oid, s.oid, 0, 'S'::"char", s.srvowner, s.srvacl,
      'server', NULL::text, s.srvname::text, NULL::text, NULL::text, false, false, false,
      ${noArguments}, NULL::text, ${unitAddress("pg_foreign_server", "s.oid")}
    FROM pg_foreign_server s
    WHERE ${notExtensionOwned("pg_foreign_server", "s.oid")}
      AND ${heldNames(objects, "servers", "s.srvname")}`,
  ];
  return `
    SELECT o.object, o.schema, o.name, o."column", o.extension, o.builtin, o."argKey",
      o."argTypes", o."argNames", o.holder, o.unit, ${accessRole("o.owner")} AS owner,
      ${accessJson("o.acl")} AS items, ${accessJson("d.list")} AS defaults
    FROM (${lists.join("\n    UNION ALL\n    ")}) o(${columns})
    CROSS JOIN LATERAL (SELECT CASE WHEN o."publicSchema"
      THEN ARRAY[makeaclitem(o.owner, o.owner, 'USAGE, CREATE', false),
        makeaclitem(0::oid, o.owner, 'USAGE', false)]
      ELSE COALESCE((SELECT init.initprivs FROM pg_init_privs init
        WHERE init.classoid = o.classid AND init.objoid = o.objid AND init.objsubid = o.objsubid),
        acldefault(o.kind, o.owner)) END AS list) d
    WHERE o.acl IS NOT NULL
      AND (EXISTS (${accessState("o.acl")} EXCEPT ${accessState("d.list")})
        OR EXISTS (${accessState("d.list")} EXCEPT ${accessState("o.acl")}))
    ORDER BY o.object COLLATE "C", o.schema COLLATE "C", o.name COLLATE "C",
      o."column" COLLATE "C", array_to_string(o."argTypes", ',') COLLATE "C"`;
};

type PrivilegeItem = DatabasePrivileges["items"][number];

/** The items of a row of `privilegeQuery`, in the order of the model. */
export const privilegeItems = (value: unknown): readonly PrivilegeItem[] =>
  sortAccessItems(
    (value as readonly PrivilegeItem[]).map(({ grantable, grantee, grantor, privilege }) => ({
      grantable,
      grantee,
      grantor,
      privilege,
    })),
  );

/**
 * The model's target of a row of `privilegeQuery`, as replay builds it. `functionSignature` gives
 * that of a routine of a managed schema; none for an object the model cannot name.
 */
const privilegeTarget = (
  row: Row,
  functionSignature?: () => DatabaseFunction | undefined,
): DatabasePrivileges["target"] | undefined => {
  const object = text(row["object"]) as DatabasePrivileges["target"]["kind"];
  const name = text(row["name"]);
  const identity = { name, schema: text(row["schema"]) };
  const extension = typeof row["extension"] === "string" ? row["extension"] : undefined;
  switch (object) {
    case "namespace":
      return { identity: { name }, kind: object };
    case "language":
    case "foreignDataWrapper":
    case "server":
      return { kind: object, name };
    case "column":
      return { column: text(row["column"]), kind: object, table: identity };
    case "viewColumn":
      return { column: text(row["column"]), kind: object, view: identity };
    case "function": {
      if (row["builtin"] === true) {
        const signature = builtinSignature({ argumentTypes: strings(row["argNames"]) });
        return { identity, kind: object, signature: signature as never };
      }
      if (extension !== undefined) {
        const types = strings(row["argTypes"]).join(",");
        const found = extensionFunctions(name).find(
          (item) => item.extension.name === extension && item.value.arguments.join(",") === types,
        );
        return found === undefined
          ? undefined
          : {
              identity,
              kind: object,
              signature: found.value.arguments.map(typeOfLabel) as never,
            };
      }
      const model = functionSignature?.();
      return model === undefined
        ? undefined
        : { identity: model.identity, kind: object, signature: model.signature };
    }
    default:
      return { identity, kind: object } as DatabasePrivileges["target"];
  }
};

/** The key of the list of a built-in row of `privilegeQuery`. */
const builtinListKey = (row: Row): string => privilegesKey(privilegeTarget(row)!);

/** The rows of `privilegeQuery` without the lists of built-in objects the scope does not hold. */
export const heldPrivilegeRows = (
  rows: readonly Row[],
  objects: Scope["objects"],
): readonly Row[] =>
  objects === "every"
    ? rows
    : rows.filter(
        (row) => row["builtin"] !== true || objects.builtins.includes(builtinListKey(row)),
      );

/** The role `role` (an `oid`) as default privileges name it. */
const defaultRole = (role: string): string => `CASE
    WHEN ${role} = 0 THEN 'public'
    WHEN pg_get_userbyid(${role}) = current_user THEN 'CURRENT_USER'
    ELSE pg_get_userbyid(${role})::text END`;

/**
 * Planner decisions J2 and J6: the entries of `pg_default_acl` as PostgreSQL stores them, those
 * without schema (of every role) and those of the managed schemas. `heldDefaultPrivilegeRows` keeps
 * those the scope holds.
 */
export const defaultPrivilegeQuery = ({ namespaces: scope }: Scope): string => `
  SELECT e.role, e.schema, e.objects, e.items
  FROM (SELECT ${defaultRole("d.defaclrole")} AS role, n.nspname::text AS schema,
      CASE d.defaclobjtype WHEN 'r' THEN 'tables' WHEN 'S' THEN 'sequences'
        WHEN 'f' THEN 'functions' WHEN 'T' THEN 'types' WHEN 'n' THEN 'schemas'
        WHEN 'L' THEN 'largeObjects' END AS objects,
      (SELECT COALESCE(json_agg(json_build_object('grantee', ${defaultRole("i.grantee")},
        'grantor', ${defaultRole("i.grantor")}, 'privilege', i.privilege_type,
        'grantable', i.is_grantable)), '[]'::json) FROM aclexplode(d.defaclacl) i) AS items
    FROM pg_default_acl d
    LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
    WHERE d.defaclnamespace = 0 OR (${managedNamespace("n", scope)})) e
  ORDER BY e.role COLLATE "C", e.schema COLLATE "C", e.objects COLLATE "C"`;

/** The entry of a row of `defaultPrivilegeQuery`. */
const defaultPrivilegeEntry = (row: Row): DatabaseDefaultPrivileges => ({
  items: privilegeItems(row["items"]),
  objects: text(row["objects"]) as DatabaseDefaultPrivileges["objects"],
  role: text(row["role"]),
  ...(typeof row["schema"] === "string" ? { schema: row["schema"] } : {}),
});

/** An entry that the scope reads only when it holds it: without schema, of another role. */
const otherRoleEntry = (row: Row): boolean =>
  typeof row["schema"] !== "string" && row["role"] !== "CURRENT_USER";

/** The rows of `defaultPrivilegeQuery` without the entries the scope does not hold. */
export const heldDefaultPrivilegeRows = (
  rows: readonly Row[],
  objects: Scope["objects"],
): readonly Row[] =>
  objects === "every"
    ? rows
    : rows.filter(
        (row) =>
          !otherRoleEntry(row) ||
          objects.defaultPrivileges.includes(defaultPrivilegesKey(defaultPrivilegeEntry(row))),
      );

const queries = (full: Scope, { namespaces: scope, objects } = full) => ({
  // ADR 0073 Decision 2.1: the user access methods, the `pg_am` rows that are neither built in (an
  // OID below `FirstNormalObjectId`) nor members of an extension. `kind` is `amtype`; the handler is
  // named by schema and name.
  accessMethods: `
    SELECT ${unitAddress("pg_am", "am.oid")} AS unit, am.amname AS name,
      CASE am.amtype WHEN 'i' THEN 'index' ELSE 'table' END AS kind,
      (SELECT json_build_object('schema', n.nspname, 'name', p.proname)
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.oid = am.amhandler::oid) AS handler,
      ${description("pg_am", "am.oid")} AS comment
    FROM pg_am am
    WHERE am.oid >= 16384 AND ${notExtensionOwned("pg_am", "am.oid")}
      AND ${heldNames(objects, "accessMethods", "am.amname")}
    ORDER BY am.amname COLLATE "C"`,
  // ADR 0073 Decision 2.1: the user casts, the `pg_cast` rows of OID 16384 and above that are not
  // extension members: the two types, the context, the method, and the function with the types of
  // its input arguments.
  casts: `
    SELECT ${unitAddress("pg_cast", "c.oid")} AS unit,
      format_type(c.castsource, NULL) AS source,
      ${extensionTypeOf("c.castsource")} AS "sourceExtensionType",
      ${enumTypeOf("c.castsource")} AS "sourceEnumType",
      ${domainTypeOf("c.castsource")} AS "sourceDomainType",
      ${compositeTypeOf("c.castsource")} AS "sourceCompositeType",
      format_type(c.casttarget, NULL) AS target,
      ${extensionTypeOf("c.casttarget")} AS "targetExtensionType",
      ${enumTypeOf("c.casttarget")} AS "targetEnumType",
      ${domainTypeOf("c.casttarget")} AS "targetDomainType",
      ${compositeTypeOf("c.casttarget")} AS "targetCompositeType",
      c.castcontext::text AS context, c.castmethod::text AS method,
      (SELECT json_build_object('schema', fn.nspname, 'name', p.proname, 'arguments',
          (SELECT COALESCE(json_agg(json_build_object('type', format_type(u.type, NULL),
            'extensionType', ${extensionTypeOf("u.type")}, 'enumType', ${enumTypeOf("u.type")},
            'domainType', ${domainTypeOf("u.type")},
            'compositeType', ${compositeTypeOf("u.type")}) ORDER BY u.i), '[]'::json)
            FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY u(type, i)))
        FROM pg_proc p JOIN pg_namespace fn ON fn.oid = p.pronamespace
        WHERE p.oid = c.castfunc) AS function,
      ${description("pg_cast", "c.oid")} AS comment
    FROM pg_cast c
    WHERE c.oid >= 16384 AND ${notExtensionOwned("pg_cast", "c.oid")}
      -- The cast of a range type to its multirange type belongs to the range (internal dependency).
      AND NOT EXISTS (SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_cast'::regclass AND d.objid = c.oid AND d.deptype = 'i')
    ORDER BY format_type(c.castsource, NULL) COLLATE "C", format_type(c.casttarget, NULL) COLLATE "C"`,
  // ADR 0057 Decision 5.10: the canonical form keeps a collation's identity and comment only.
  collations: `
    SELECT ${unitAddress("pg_collation", "co.oid")} AS unit, n.nspname AS schema,
      co.collname AS name, ${ownerRole("co.collowner")} AS "ownerRole",
      ${description("pg_collation", "co.oid")} AS comment
    FROM pg_collation co
    JOIN pg_namespace n ON n.oid = co.collnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_collation", "co.oid")}
    ORDER BY n.nspname, co.collname`,
  columns: `
    SELECT ${unitAddress("pg_class", "c.oid")} AS unit,
      n.nspname AS schema, c.relname AS "table", a.attname AS name,
      format_type(a.atttypid, a.atttypmod) AS type, a.attndims AS dimensions,
      ${extensionTypeOf("a.atttypid")} AS "extensionType",
      ${enumTypeOf("a.atttypid")} AS "enumType",
      ${domainTypeOf("a.atttypid")} AS "domainType",
      ${compositeTypeOf("a.atttypid")} AS "compositeType",
      a.attnotnull AS "notNull", nn.convalidated AS "notNullValidated",
      nn.connoinherit AS "notNullNoInherit", nn.coninhcount AS "notNullInherited",
      nn.conislocal AS "notNullLocal", nn.conname AS "notNullName", a.attinhcount AS "inheritCount", a.attislocal AS "isLocal",
      a.attidentity AS identity, a.attgenerated AS generated,
      d.oid IS NOT NULL AS "hasDefault",
      CASE WHEN a.attcollation = ty.typcollation THEN NULL ELSE co.collname END AS collation,
      CASE WHEN d.oid IS NULL THEN NULL ELSE pg_get_expr(d.adbin, d.adrelid) END AS "defaultText",
      -- ADR 0022 Decision 6: the sequences a default reads come from its pg_attrdef dependencies.
      (SELECT count(*) FROM pg_depend dep JOIN pg_class sc ON sc.oid = dep.refobjid
        WHERE dep.classid = 'pg_attrdef'::regclass AND dep.objid = d.oid
          AND dep.refclassid = 'pg_class'::regclass AND dep.deptype = 'n'
          AND sc.relkind = 'S')::integer AS "sequenceReads",
      (SELECT json_build_object('schema', sn.nspname, 'name', sc.relname)
        FROM pg_depend dep
        JOIN pg_class sc ON sc.oid = dep.refobjid
        JOIN pg_namespace sn ON sn.oid = sc.relnamespace
        WHERE dep.classid = 'pg_attrdef'::regclass AND dep.objid = d.oid
          AND dep.refclassid = 'pg_class'::regclass AND dep.deptype = 'n' AND sc.relkind = 'S'
          AND pg_get_expr(d.adbin, d.adrelid)
            = format('nextval(%L::regclass)', sc.oid::regclass::text)) AS "nextval",
      s."sequenceName", s."sequencePersistence", s.seqstart::text AS start, s.seqincrement::text AS increment,
      s.seqmin::text AS "minValue",
      s.seqmax::text AS "maxValue", s.seqcache::text AS cache, s.seqcycle AS cycle,
      CASE NULLIF(a.attstorage, ty.typstorage) WHEN 'p' THEN 'PLAIN' WHEN 'e' THEN 'EXTERNAL'
        WHEN 'm' THEN 'MAIN' WHEN 'x' THEN 'EXTENDED' END AS "columnStorage",
      CASE a.attcompression WHEN 'p' THEN 'pglz' WHEN 'l' THEN 'lz4' END AS compression,
      a.attstattarget AS statistics,
      NULLIF(ARRAY(SELECT o FROM unnest(a.attoptions) o WHERE o NOT LIKE 'pg\\_attver=%'
        ORDER BY o COLLATE "C"), '{}') AS "columnOptions",
      -- ADR 0073 Decision 9.1: the OPTIONS of a foreign table column, in written order.
      a.attfdwoptions AS "fdwOptions",
      ${description("pg_class", "c.oid", "a.attnum")} AS comment
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_type ty ON ty.oid = a.atttypid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    LEFT JOIN pg_collation co ON co.oid = a.attcollation
    -- A column has at most one NOT NULL constraint (pg_constraint_conrelid_contypid_conname_index
    -- and the one-per-column rule of PostgreSQL 18), so the join adds no row.
    LEFT JOIN pg_constraint nn ON nn.conrelid = a.attrelid AND nn.contype = 'n'
      AND nn.conkey[1] = a.attnum
    LEFT JOIN LATERAL (
      SELECT seq.*, sc.relname AS "sequenceName", sc.relpersistence AS "sequencePersistence"
      FROM pg_depend dep
      JOIN pg_sequence seq ON seq.seqrelid = dep.objid
      JOIN pg_class sc ON sc.oid = seq.seqrelid
      WHERE a.attidentity <> '' AND dep.classid = 'pg_class'::regclass
        AND dep.refclassid = 'pg_class'::regclass AND dep.refobjid = a.attrelid
        AND dep.refobjsubid = a.attnum AND dep.deptype = 'i'
      LIMIT 1
    ) s ON true
    WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'f')
      AND ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
      AND ${notExtensionRelation("c")}
    ORDER BY n.nspname, c.relname, a.attnum`,
  // ADR 0057 Decision 5.10: a composite type is the `pg_class` row of kind `c` of its `pg_type`
  // row, not a table's row type. Its attributes are one JSON array in order; a collation is read
  // only where it differs from the default one of the attribute's type.
  composites: `
    SELECT ${unitAddress("pg_type", "t.oid")} AS unit, n.nspname AS schema, t.typname AS name,
      (SELECT COALESCE(json_agg(json_build_object(
          'name', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
          'dimensions', a.attndims,
          'extensionType', ${extensionTypeOf("a.atttypid")},
          'enumType', ${enumTypeOf("a.atttypid")},
          'domainType', ${domainTypeOf("a.atttypid")},
          'compositeType', ${compositeTypeOf("a.atttypid")},
          'collation', CASE WHEN a.attcollation = at.typcollation THEN NULL ELSE co.collname END,
          'collationSchema', CASE WHEN a.attcollation = at.typcollation THEN NULL
            ELSE cn.nspname END) ORDER BY a.attnum), '[]'::json)
        FROM pg_attribute a
        JOIN pg_type at ON at.oid = a.atttypid
        LEFT JOIN pg_collation co ON co.oid = a.attcollation
        LEFT JOIN pg_namespace cn ON cn.oid = co.collnamespace
        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS attributes,
      ${ownerRole("t.typowner")} AS "ownerRole",
      ${description("pg_type", "t.oid")} AS comment
    FROM pg_class c
    JOIN pg_type t ON t.oid = c.reltype
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'c' AND ${managedNamespace("n", scope)}
      AND ${notExtensionOwned("pg_type", "t.oid")}
    ORDER BY n.nspname, t.typname`,
  constraints: `
    SELECT ${unitAddress("pg_class", "c.oid")} AS unit,
      n.nspname AS schema, c.relname AS "table", con.conname AS name, con.contype AS type,
      con.condeferrable AS deferrable, con.condeferred AS deferred,
      con.convalidated AS validated, con.conenforced AS enforced, con.conperiod AS period,
      con.connoinherit AS "noInherit", con.coninhcount AS "inheritCount",
      con.conislocal AS "isLocal", con.confmatchtype AS match,
      con.confupdtype AS "onUpdate", con.confdeltype AS "onDelete",
      con.confdelsetcols IS NOT NULL AS "deleteSetColumns",
      ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(attnum, i)
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
        ORDER BY k.i) AS columns,
      rn.nspname AS "referencedSchema", rc.relname AS "referencedTable",
      ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(attnum, i)
        JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
        ORDER BY k.i) AS "referencedColumns",
      COALESCE(ix.indnullsnotdistinct, false) AS "nullsNotDistinct",
      -- The index of a key: its INCLUDE columns, parameters and tablespace.
      ARRAY(SELECT a.attname::text FROM generate_series(ix.indnkeyatts + 1, ix.indnatts) k(i)
        JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = ix.indkey[k.i - 1]
        ORDER BY k.i) AS include,
      (SELECT array_agg(o ORDER BY o COLLATE "C") FROM unnest(ci.reloptions) o) AS parameters,
      ${tablespaceName("ci")} AS tablespace,
      ${description("pg_constraint", "con.oid")} AS comment
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_class rc ON rc.oid = con.confrelid
    LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
    LEFT JOIN pg_index ix ON ix.indexrelid = con.conindid AND con.contype IN ('p', 'u')
    LEFT JOIN pg_class ci ON ci.oid = ix.indexrelid
    -- 'n': NOT NULL is read from the column. 't': the row belongs to its constraint trigger.
    WHERE con.contype NOT IN ('n', 't') AND ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
      AND ${notExtensionRelation("c")}
    ORDER BY n.nspname, c.relname, con.conname`,
  // ADR 0073 Decision 2.1: the user conversions, the `pg_conversion` rows of managed schemas that
  // are not extension members: the canonical encoding names, the default flag and the function
  // named by schema and name.
  conversions: `
    SELECT ${unitAddress("pg_conversion", "co.oid")} AS unit, n.nspname AS schema,
      co.conname AS name, pg_encoding_to_char(co.conforencoding) AS source,
      pg_encoding_to_char(co.contoencoding) AS destination, co.condefault AS "default",
      (SELECT json_build_object('schema', fn.nspname, 'name', p.proname)
        FROM pg_proc p JOIN pg_namespace fn ON fn.oid = p.pronamespace
        WHERE p.oid = co.conproc) AS function,
      ${ownerRole("co.conowner")} AS "ownerRole",
      ${description("pg_conversion", "co.oid")} AS comment
    FROM pg_conversion co
    JOIN pg_namespace n ON n.oid = co.connamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_conversion", "co.oid")}
    ORDER BY n.nspname COLLATE "C", co.conname COLLATE "C"`,
  // ADR 0057 Decision 5.10: a domain has its base type, an optional collation of its own, its
  // default and its constraints. `NOT NULL` is a `pg_constraint` row of kind `n`.
  defaultPrivileges: defaultPrivilegeQuery(full),
  domains: `
    SELECT ${unitAddress("pg_type", "t.oid")} AS unit, n.nspname AS schema, t.typname AS name,
      format_type(t.typbasetype, t.typtypmod) AS type, t.typndims AS dimensions,
      ${extensionTypeOf("t.typbasetype")} AS "extensionType",
      ${enumTypeOf("t.typbasetype")} AS "enumType",
      ${domainTypeOf("t.typbasetype")} AS "domainType",
      ${compositeTypeOf("t.typbasetype")} AS "compositeType",
      CASE WHEN t.typcollation = bt.typcollation THEN NULL ELSE co.collname END AS collation,
      CASE WHEN t.typcollation = bt.typcollation THEN NULL ELSE cn.nspname END AS "collationSchema",
      t.typdefaultbin IS NOT NULL AS "hasDefault",
      (SELECT json_build_object('name', k.conname, 'validated', k.convalidated)
        FROM pg_constraint k WHERE k.contypid = t.oid AND k.contype = 'n') AS "notNullConstraint",
      (SELECT COALESCE(json_agg(json_build_object('name', k.conname, 'validated', k.convalidated)
          ORDER BY k.conname COLLATE "C"), '[]'::json)
        FROM pg_constraint k WHERE k.contypid = t.oid AND k.contype = 'c') AS checks,
      ${ownerRole("t.typowner")} AS "ownerRole",
      ${description("pg_type", "t.oid")} AS comment
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    JOIN pg_type bt ON bt.oid = t.typbasetype
    LEFT JOIN pg_collation co ON co.oid = t.typcollation
    LEFT JOIN pg_namespace cn ON cn.oid = co.collnamespace
    WHERE t.typtype = 'd' AND ${managedNamespace("n", scope)}
      AND ${notExtensionOwned("pg_type", "t.oid")}
    ORDER BY n.nspname, t.typname`,
  // ADR 0028 Decision 5. `enumsortorder` is fractional after `BEFORE` and `AFTER`; the outer join
  // keeps empty enums.
  enums: `
    SELECT ${unitAddress("pg_type", "t.oid")} AS unit, n.nspname AS schema, t.typname AS name,
      ${owningExtension("pg_type", "t.oid", "ex.extname")} AS extension,
      COALESCE(array_agg(e.enumlabel::text ORDER BY e.enumsortorder)
        FILTER (WHERE e.oid IS NOT NULL), ARRAY[]::text[]) AS labels,
      ${ownerRole("t.typowner")} AS "ownerRole",
      ${description("pg_type", "t.oid")} AS comment
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    LEFT JOIN pg_enum e ON e.enumtypid = t.oid
    WHERE t.typtype = 'e' AND ${managedNamespace("n", scope)}
    GROUP BY n.nspname, t.typname, t.oid
    ORDER BY n.nspname, t.typname`,
  // ADR 0026 Decision 6: the extensions installed in managed namespaces, and `plpgsql`, which the
  // model holds as its default entry (ADR 0061 Decision 13.4).
  extensions: `
    SELECT e.extname AS name, n.nspname AS schema, e.extversion AS version,
      ${extensionComment("e")} AS comment
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE ${managedNamespace("n", scope)} OR ${catalogExtension("e")}
    ORDER BY e.extname`,
  // ADR 0073 Decisions 2.1 and 8: the wrappers, servers and user mappings that no extension owns
  // (the wrapper of `file_fdw` is the extension's). `pg_user_mappings` shows the options of a
  // mapping to a superuser, the owner of its server and, for its own role, a role with `USAGE` on
  // the server, and `NULL` to everyone else: `visible` says whether `NULL` is "no options".
  foreignDataWrappers: `
    SELECT ${unitAddress("pg_foreign_data_wrapper", "w.oid")} AS unit, w.fdwname AS name,
      ${functionRef("w.fdwhandler")} AS handler, ${functionRef("w.fdwvalidator")} AS validator,
      ${optionRows("w.fdwoptions")} AS options,
      ${ownerRole("w.fdwowner")} AS "ownerRole",
      ${description("pg_foreign_data_wrapper", "w.oid")} AS comment
    FROM pg_foreign_data_wrapper w
    WHERE ${notExtensionOwned("pg_foreign_data_wrapper", "w.oid")}
      AND ${heldNames(objects, "wrappers", "w.fdwname")}
    ORDER BY w.fdwname COLLATE "C"`,
  foreignServers: `
    SELECT ${unitAddress("pg_foreign_server", "s.oid")} AS unit, s.srvname AS name,
      w.fdwname AS wrapper, s.srvtype AS type, s.srvversion AS version,
      ${optionRows("s.srvoptions")} AS options,
      ${ownerRole("s.srvowner")} AS "ownerRole",
      ${description("pg_foreign_server", "s.oid")} AS comment
    FROM pg_foreign_server s
    JOIN pg_foreign_data_wrapper w ON w.oid = s.srvfdw
    WHERE ${notExtensionOwned("pg_foreign_server", "s.oid")}
      AND ${heldNames(objects, "servers", "s.srvname")}
    ORDER BY s.srvname COLLATE "C"`,
  // ADR 0023 Decision 7. The body is `prosrc` verbatim, never the `pg_get_functiondef` text.
  // `allTypes`, `modes` and `names` cover OUT and TABLE columns too; `modes` is null when every
  // argument is IN.
  functions: `
    SELECT ${unitAddress("pg_proc", "p.oid")} AS unit,
      n.nspname AS schema, p.proname AS name, p.prokind::text AS kind, l.lanname AS language,
      p.provolatile::text AS volatility, p.proisstrict AS strict, p.prosecdef AS "securityDefiner",
      p.proleakproof AS leakproof, p.proparallel::text AS parallel, p.procost::text AS cost,
      p.prorows::text AS rows, p.proretset AS "returnsSet",
      format_type(p.prorettype, NULL) AS result,
      ${extensionTypeOf("p.prorettype")} AS "resultExtensionType",
      ${enumTypeOf("p.prorettype")} AS "resultEnumType",
      (SELECT json_agg(${enumTypeOf("u.type")} ORDER BY u.i)
        FROM unnest(COALESCE(p.proallargtypes, p.proargtypes::oid[])) WITH ORDINALITY u(type, i))
        AS "allEnumTypes",
      ARRAY(SELECT format_type(u.type, NULL)
        FROM unnest(COALESCE(p.proallargtypes, p.proargtypes::oid[])) WITH ORDINALITY u(type, i)
        ORDER BY u.i) AS "allTypes",
      (SELECT json_agg(${extensionTypeOf("u.type")} ORDER BY u.i)
        FROM unnest(COALESCE(p.proallargtypes, p.proargtypes::oid[])) WITH ORDINALITY u(type, i))
        AS "allExtensionTypes",
      p.proargtypes::text AS "argKey",
      p.proargmodes::text[] AS modes, p.proargnames AS names, p.pronargdefaults AS "defaultCount",
      pg_get_expr(p.proargdefaults, 0) AS "defaultText", p.proconfig AS configuration,
      p.prosrc AS body, p.probin AS "objectFile", p.prosqlbody IS NOT NULL AS "sqlBody",
      left(pg_get_function_sqlbody(p.oid), 6) = 'RETURN' AS "returnBody",
      (SELECT json_build_object('schema', sn.nspname, 'name', s.proname)
        FROM pg_proc s JOIN pg_namespace sn ON sn.oid = s.pronamespace
        WHERE s.oid = p.prosupport) AS support,
      -- ADR 0073 Decision 6.7: the types of TRANSFORM FOR TYPE, in stored order, repeats kept.
      p.protrftypes IS NOT NULL AS transform,
      ARRAY(SELECT format_type(u.type, NULL)
        FROM unnest(p.protrftypes) WITH ORDINALITY u(type, i) ORDER BY u.i) AS "transformTypes",
      (SELECT json_agg(${extensionTypeOf("u.type")} ORDER BY u.i)
        FROM unnest(p.protrftypes) WITH ORDINALITY u(type, i)) AS "transformExtensionTypes",
      (SELECT json_agg(${enumTypeOf("u.type")} ORDER BY u.i)
        FROM unnest(p.protrftypes) WITH ORDINALITY u(type, i)) AS "transformEnumTypes",
      ${ownerRole("p.proowner")} AS "ownerRole",
      ${description("pg_proc", "p.oid")} AS comment
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_language l ON l.oid = p.prolang
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_proc", "p.oid")}
      AND ${notTypeFunction}
    ORDER BY n.nspname, p.proname, p.proargtypes::text`,
  indexes: `
    SELECT ${unitAddress("pg_class", "i.oid")} AS unit,
      n.nspname AS schema, t.relname AS "table", i.relname AS name,
      t.relkind AS "tableKind", x.indisunique AS "unique", x.indnkeyatts AS "keyCount", x.indnatts AS count,
      ${tablespaceName("i")} AS tablespace,
      x.indnullsnotdistinct AS "nullsNotDistinct", am.amname AS method,
      ${owningExtension("pg_am", "am.oid", "ex.extname")} AS "methodExtension",
      am.oid >= 16384 AND ${notExtensionOwned("pg_am", "am.oid")} AS "methodUser",
      pg_get_indexdef(x.indexrelid) AS definition,
      -- pg_get_indexdef writes ONLY for every partitioned index, attached or not.
      format('CREATE %sINDEX %I ON %s%I.%I USING %I (',
        CASE WHEN x.indisunique THEN 'UNIQUE ' ELSE '' END,
        i.relname, CASE WHEN i.relkind = 'I' THEN 'ONLY ' ELSE '' END,
        n.nspname, t.relname, am.amname) AS header,
      (SELECT json_build_object('schema', pn.nspname, 'name', pi.relname)
        FROM pg_inherits h
        JOIN pg_class pi ON pi.oid = h.inhparent
        JOIN pg_namespace pn ON pn.oid = pi.relnamespace
        WHERE h.inhrelid = i.oid) AS "attachedTo",
      CASE WHEN x.indpred IS NULL THEN NULL ELSE pg_get_expr(x.indpred, x.indrelid) END
        AS predicate,
      (SELECT json_agg(json_build_object(
          'column', a.attname,
          'option', x.indoption[k.i - 1],
          'collation', co.collname,
          'collationSql', quote_ident(co.collname),
          'opclass', oc.opcname,
          'opclassSql', quote_ident(oc.opcname),
          'opclassSchema', ocn.nspname,
          'opclassSchemaSql', quote_ident(ocn.nspname),
          'opclassUser', oc.oid >= 16384 AND ${notExtensionOwned("pg_opclass", "oc.oid")},
          'opclassExtension', ${owningExtension("pg_opclass", "oc.oid", "ex.extname")},
          'opclassExtensionSchema', ${owningExtension(
            "pg_opclass",
            "oc.oid",
            "(SELECT en.nspname FROM pg_namespace en WHERE en.oid = ex.extnamespace)",
          )},
          'text', pg_get_indexdef(x.indexrelid, k.i, false)) ORDER BY k.i)
        FROM generate_series(1, x.indnkeyatts) k(i)
        LEFT JOIN pg_attribute a ON x.indkey[k.i - 1] <> 0 AND a.attrelid = x.indrelid
          AND a.attnum = x.indkey[k.i - 1]
        LEFT JOIN pg_collation co ON co.oid = x.indcollation[k.i - 1]
        LEFT JOIN pg_opclass oc ON oc.oid = x.indclass[k.i - 1]
        LEFT JOIN pg_namespace ocn ON ocn.oid = oc.opcnamespace) AS terms,
      (SELECT json_agg(json_build_object('column', a.attname, 'sql', quote_ident(a.attname))
          ORDER BY k.i)
        FROM generate_series(x.indnkeyatts + 1, x.indnatts) k(i)
        JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = x.indkey[k.i - 1])
        AS include,
      ${description("pg_class", "i.oid")} AS comment
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_am am ON am.oid = i.relam
    WHERE ${managedNamespace("n", scope)} AND ${notHistory("n", "t")}
      AND ${notExtensionRelation("t")} AND ${notExtensionRelation("i")}
      AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = x.indexrelid
        AND k.conrelid = x.indrelid AND k.contype IN ('p', 'u', 'x'))
    ORDER BY n.nspname, t.relname, i.relname`,
  // ADR 0030 Decision 6. A partitioned index (`I`) is never invalid: completeness is derived.
  invalidIndexes: `
    SELECT ${unitAddress("pg_class", `COALESCE(${constraintIndexTable("i")}, i.oid)`)} AS unit,
      n.nspname AS schema, i.relname AS name
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE i.relkind = 'i' AND NOT (x.indisvalid AND x.indisready AND x.indislive)
      AND ${managedNamespace("n", scope)} AND ${notHistory("n", "t")}
      AND ${notExtensionRelation("t")} AND ${notExtensionRelation("i")}
    ORDER BY n.nspname, i.relname`,
  // ADR 0073 Decision 2.1: the user languages, the `pg_language` rows that are neither built in
  // (an OID below `FirstNormalObjectId`) nor members of an extension. The functions are named by
  // schema and name; `inline` and `validator` are absent when they are 0.
  languages: `
    SELECT ${unitAddress("pg_language", "l.oid")} AS unit, l.lanname AS name,
      l.lanpltrusted AS trusted,
      (SELECT json_build_object('schema', n.nspname, 'name', p.proname)
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.oid = l.lanplcallfoid) AS handler,
      (SELECT json_build_object('schema', n.nspname, 'name', p.proname)
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.oid = l.laninline) AS inline,
      (SELECT json_build_object('schema', n.nspname, 'name', p.proname)
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.oid = l.lanvalidator) AS validator,
      ${ownerRole("l.lanowner")} AS "ownerRole",
      ${description("pg_language", "l.oid")} AS comment
    FROM pg_language l
    WHERE l.oid >= 16384 AND ${notExtensionOwned("pg_language", "l.oid")}
      AND ${heldNames(objects, "languages", "l.lanname")}
    ORDER BY l.lanname COLLATE "C"`,
  namespaces: `
    SELECT n.nspname AS name, ${namespaceOwnerRole("n")} AS "ownerRole",
      ${namespaceComment("n")} AS comment
    FROM pg_namespace n WHERE ${managedNamespace("n", scope)}
    ORDER BY n.nspname`,
  // The user operator classes, with their family, input and storage types and the members they own.
  operatorClasses: `
    SELECT ${unitAddress("pg_opclass", "c.oid")} AS unit, n.nspname AS schema, c.opcname AS name,
      am.amname AS method, c.opcdefault AS "default",
      (SELECT json_build_object('schema', fn.nspname, 'name', f.opfname) FROM pg_opfamily f
        JOIN pg_namespace fn ON fn.oid = f.opfnamespace WHERE f.oid = c.opcfamily) AS family,
      ${memberType("c.opcintype")} AS type,
      CASE WHEN c.opckeytype <> 0 AND c.opckeytype <> c.opcintype
        THEN ${memberType("c.opckeytype")} END AS storage,
      ${memberQueries("c.oid", "class")} AS members,
      ${ownerRole("c.opcowner")} AS "ownerRole",
      ${description("pg_opclass", "c.oid")} AS comment
    FROM pg_opclass c
    JOIN pg_namespace n ON n.oid = c.opcnamespace
    JOIN pg_am am ON am.oid = c.opcmethod
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_opclass", "c.oid")}
    ORDER BY n.nspname COLLATE "C", c.opcname COLLATE "C", am.amname COLLATE "C"`,
  // ADR 0073 Decision 4: the user operator families, the `pg_opfamily` rows of managed schemas that
  // are not extension members, with the members that no class owns (the loose ones, without an
  // `INTERNAL` dependency on a class).
  operatorFamilies: `
    SELECT ${unitAddress("pg_opfamily", "f.oid")} AS unit, n.nspname AS schema, f.opfname AS name,
      am.amname AS method,
      ${memberQueries("f.oid", "family")} AS members,
      ${ownerRole("f.opfowner")} AS "ownerRole",
      ${description("pg_opfamily", "f.oid")} AS comment
    FROM pg_opfamily f
    JOIN pg_namespace n ON n.oid = f.opfnamespace
    JOIN pg_am am ON am.oid = f.opfmethod
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_opfamily", "f.oid")}
    ORDER BY n.nspname COLLATE "C", f.opfname COLLATE "C", am.amname COLLATE "C"`,
  // ADR 0073 Decision 2.1: the user operators, the `pg_operator` rows of managed schemas that are
  // not extension members, shells (`oprcode = 0`) included: the operand types, the function, the
  // estimators and the two links named by schema and name, and the flags.
  operators: `
    SELECT ${unitAddress("pg_operator", "o.oid")} AS unit, n.nspname AS schema, o.oprname AS name,
      CASE WHEN o.oprleft = 0 THEN NULL ELSE format_type(o.oprleft, NULL) END AS "left",
      ${extensionTypeOf("o.oprleft")} AS "leftExtensionType",
      ${enumTypeOf("o.oprleft")} AS "leftEnumType", ${domainTypeOf("o.oprleft")} AS "leftDomainType",
      ${compositeTypeOf("o.oprleft")} AS "leftCompositeType",
      format_type(o.oprright, NULL) AS "right",
      ${extensionTypeOf("o.oprright")} AS "rightExtensionType",
      ${enumTypeOf("o.oprright")} AS "rightEnumType",
      ${domainTypeOf("o.oprright")} AS "rightDomainType",
      ${compositeTypeOf("o.oprright")} AS "rightCompositeType",
      (SELECT json_build_object('schema', fn.nspname, 'name', p.proname)
        FROM pg_proc p JOIN pg_namespace fn ON fn.oid = p.pronamespace
        WHERE p.oid = o.oprcode::oid) AS function,
      (SELECT json_build_object('schema', fn.nspname, 'name', p.proname)
        FROM pg_proc p JOIN pg_namespace fn ON fn.oid = p.pronamespace
        WHERE p.oid = o.oprrest::oid) AS "restrict",
      (SELECT json_build_object('schema', fn.nspname, 'name', p.proname)
        FROM pg_proc p JOIN pg_namespace fn ON fn.oid = p.pronamespace
        WHERE p.oid = o.oprjoin::oid) AS "join",
      (SELECT json_build_object('schema', on_.nspname, 'name', c.oprname)
        FROM pg_operator c JOIN pg_namespace on_ ON on_.oid = c.oprnamespace
        WHERE c.oid = o.oprcom) AS commutator,
      (SELECT json_build_object('schema', on_.nspname, 'name', c.oprname)
        FROM pg_operator c JOIN pg_namespace on_ ON on_.oid = c.oprnamespace
        WHERE c.oid = o.oprnegate) AS negator,
      o.oprcanhash AS hashes, o.oprcanmerge AS merges,
      ${ownerRole("o.oprowner")} AS "ownerRole",
      ${description("pg_operator", "o.oid")} AS comment
    FROM pg_operator o
    JOIN pg_namespace n ON n.oid = o.oprnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_operator", "o.oid")}
    ORDER BY n.nspname COLLATE "C", o.oprname COLLATE "C", o.oprleft, o.oprright`,
  // ADR 0075 Decision 14.6: the partitions that an interrupted concurrent detach left pending.
  pendingDetaches: `
    SELECT ${unitAddress("pg_class", "c.oid")} AS unit,
      n.nspname AS schema, c.relname AS name, pn.nspname AS "parentSchema", p.relname AS parent
    FROM pg_inherits h
    JOIN pg_class c ON c.oid = h.inhrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_class p ON p.oid = h.inhparent
    JOIN pg_namespace pn ON pn.oid = p.relnamespace
    WHERE h.inhdetachpending AND ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
      AND ${notExtensionRelation("c")}
    ORDER BY n.nspname, c.relname`,
  policies: `
    SELECT n.nspname AS schema, c.relname AS "table", p.polname AS name
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionRelation("c")}
    ORDER BY n.nspname, c.relname, p.polname`,
  // ADR 0073 Decision 17.3: the members of the external publications that are managed tables, and
  // nothing else of those publications.
  // ADR 0074 Decision 11.3: the access lists that differ from their default.
  privileges: privilegeQuery(full),
  publicationMembers: `
    SELECT p.pubname AS publication, n.nspname AS schema, c.relname AS name,
      (SELECT json_agg(a.attname ORDER BY k.at)
        FROM unnest(r.prattrs) WITH ORDINALITY k(attnum, at)
        JOIN pg_attribute a ON a.attrelid = r.prrelid AND a.attnum = k.attnum) AS columns,
      r.prqual IS NOT NULL AS "hasWhere"
    FROM pg_publication_rel r
    JOIN pg_publication p ON p.oid = r.prpubid
    JOIN pg_class c ON c.oid = r.prrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${heldNames(objects, "externalPublications", "p.pubname")}
      AND ${managedNamespace("n", scope)} AND ${notExtensionRelation("c")}
    ORDER BY p.pubname COLLATE "C", n.nspname COLLATE "C", c.relname COLLATE "C"`,
  // ADR 0073 Decisions 2.1 and 11: a publication, its parameters, the members of `pg_publication_rel`
  // (column list by name, row filter as the catalog deparses it) and the schemas of
  // `pg_publication_namespace`.
  publications: `
    SELECT ${unitAddress("pg_publication", "p.oid")} AS unit, p.pubname AS name,
      p.puballtables AS "allTables", p.pubinsert AS "insert", p.pubupdate AS "update",
      p.pubdelete AS "delete", p.pubtruncate AS "truncate", p.pubviaroot AS "viaRoot",
      p.pubgencols::text AS "generatedColumns",
      (SELECT json_agg(json_build_object('schema', n.nspname, 'name', c.relname,
          'columns', (SELECT json_agg(a.attname ORDER BY k.at)
            FROM unnest(r.prattrs) WITH ORDINALITY k(attnum, at)
            JOIN pg_attribute a ON a.attrelid = r.prrelid AND a.attnum = k.attnum),
          'where', pg_get_expr(r.prqual, r.prrelid)))
        FROM pg_publication_rel r
        JOIN pg_class c ON c.oid = r.prrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE r.prpubid = p.oid) AS tables,
      (SELECT json_agg(n.nspname)
        FROM pg_publication_namespace pn
        JOIN pg_namespace n ON n.oid = pn.pnnspid
        WHERE pn.pnpubid = p.oid) AS schemas,
      ${ownerRole("p.pubowner")} AS "ownerRole",
      ${description("pg_publication", "p.oid")} AS comment
    FROM pg_publication p
    WHERE ${heldNames(objects, "publications", "p.pubname")}
    ORDER BY p.pubname COLLATE "C"`,
  // ADR 0057 Decision 5.10: a range type, with the options that differ from the defaults. The
  // constructor functions are named only where they do not carry the type's name.
  ranges: `
    SELECT ${unitAddress("pg_type", "t.oid")} AS unit, n.nspname AS schema, t.typname AS name,
      format_type(r.rngsubtype, NULL) AS type,
      ${extensionTypeOf("r.rngsubtype")} AS "extensionType",
      ${enumTypeOf("r.rngsubtype")} AS "enumType",
      ${domainTypeOf("r.rngsubtype")} AS "domainType",
      ${compositeTypeOf("r.rngsubtype")} AS "compositeType",
      CASE WHEN oc.opcdefault THEN NULL ELSE oc.opcname END AS opclass,
      CASE WHEN r.rngcollation IN (0, st.typcollation) THEN NULL ELSE co.collname END AS collation,
      CASE WHEN r.rngcollation IN (0, st.typcollation) THEN NULL ELSE cn.nspname END
        AS "collationSchema",
      (SELECT json_build_object('schema', pn.nspname, 'name', p.proname)
        FROM pg_proc p JOIN pg_namespace pn ON pn.oid = p.pronamespace
        WHERE p.oid = r.rngcanonical) AS canonical,
      (SELECT json_build_object('schema', pn.nspname, 'name', p.proname)
        FROM pg_proc p JOIN pg_namespace pn ON pn.oid = p.pronamespace
        WHERE p.oid = r.rngsubdiff) AS "subtypeDiff",
      (SELECT json_build_object('schema', mn.nspname, 'name', mt.typname)
        FROM pg_type mt JOIN pg_namespace mn ON mn.oid = mt.typnamespace
        WHERE mt.oid = r.rngmultitypid) AS multirange,
      (SELECT json_build_object('schema', pn.nspname, 'name', p.proname)
        FROM pg_depend d
        JOIN pg_proc p ON p.oid = d.objid
        JOIN pg_namespace pn ON pn.oid = p.pronamespace
        WHERE d.classid = 'pg_proc'::regclass AND d.refclassid = 'pg_type'::regclass
          AND d.refobjid = t.oid AND d.deptype = 'i'
        ORDER BY p.oid LIMIT 1) AS constructor,
      ${ownerRole("t.typowner")} AS "ownerRole",
      ${description("pg_type", "t.oid")} AS comment
    FROM pg_range r
    JOIN pg_type t ON t.oid = r.rngtypid
    JOIN pg_namespace n ON n.oid = t.typnamespace
    JOIN pg_type st ON st.oid = r.rngsubtype
    JOIN pg_opclass oc ON oc.oid = r.rngsubopc
    LEFT JOIN pg_collation co ON co.oid = r.rngcollation
    LEFT JOIN pg_namespace cn ON cn.oid = co.collnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_type", "t.oid")}
    ORDER BY n.nspname, t.typname`,
  relations: `
    SELECT ${unitAddress("pg_class", "c.oid")} AS unit,
      ${constraintIndexTable("c")} IS NOT NULL AS "constraintIndex",
      c.relrowsecurity AS "rlsEnabled", c.relforcerowsecurity AS "rlsForced",
      n.nspname AS schema, c.relname AS name, c.relkind AS kind,
      c.relpersistence AS persistence, c.relispartition AS partition,
      -- The options of a view (ADR 0061 Decision 3.1).
      c.reloptions AS reloptions,
      -- ADR 0073 Decision 6.3: the access method of a table, absent for heap.
      CASE WHEN c.relkind IN ('r', 'p') THEN (SELECT am.amname FROM pg_am am
        WHERE am.oid = c.relam AND am.oid >= 16384) END AS "tableMethod",
      -- ADR 0061 Decision 5, Keys: the properties of a materialized view.
      CASE WHEN c.relkind = 'm' THEN (SELECT am.amname FROM pg_am am WHERE am.oid = c.relam) END
        AS "viewMethod",
      ${tablespaceName("c")} AS tablespace,
      CASE WHEN c.relkind = 'm' THEN (SELECT ci.relname FROM pg_index x
        JOIN pg_class ci ON ci.oid = x.indexrelid
        WHERE x.indrelid = c.oid AND x.indisclustered) END AS "viewClustered",
      CASE WHEN c.relkind = 'm' THEN (SELECT array_agg(e.extname::text ORDER BY e.extname COLLATE "C")
        FROM pg_depend d JOIN pg_extension e ON e.oid = d.refobjid
        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
          AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'x') END AS "viewExtensions",
      CASE WHEN c.relkind = 'm' THEN (SELECT toast.reloptions FROM pg_class toast
        WHERE toast.oid = c.reltoastrelid) END AS "toastOptions",
      c.relrowsecurity OR c.relforcerowsecurity AS "rowSecurity",
      -- ADR 0073 Decision 9.1: the server and the options of a foreign table, in written order.
      (SELECT s.srvname FROM pg_foreign_table ft JOIN pg_foreign_server s ON s.oid = ft.ftserver
        WHERE ft.ftrelid = c.oid) AS "foreignServer",
      (SELECT ft.ftoptions FROM pg_foreign_table ft WHERE ft.ftrelid = c.oid) AS "foreignOptions",
      -- ADR 0057 Decision 5.10: the composite type of a typed table.
      (SELECT json_build_object('schema', tn.nspname, 'name', tt.typname)
        FROM pg_type tt JOIN pg_namespace tn ON tn.oid = tt.typnamespace
        WHERE tt.oid = c.reloftype) AS "ofType",
      -- The direct parents in INHERITS order (ADR 0056 Decision 4.6); a partition's is below.
      (SELECT json_agg(json_build_object('schema', pn.nspname, 'name', pc.relname)
          ORDER BY h.inhseqno)
        FROM pg_inherits h
        JOIN pg_class pc ON pc.oid = h.inhparent
        JOIN pg_namespace pn ON pn.oid = pc.relnamespace
        WHERE h.inhrelid = c.oid AND NOT c.relispartition) AS parents,
      -- ADR 0056 Decision 5.11: the parent and the bound of a partition, the key of a partitioned table.
      (SELECT json_build_object('schema', pn.nspname, 'name', pc.relname)
        FROM pg_inherits h
        JOIN pg_class pc ON pc.oid = h.inhparent
        JOIN pg_namespace pn ON pn.oid = pc.relnamespace
        WHERE h.inhrelid = c.oid AND c.relispartition) AS "partitionParent",
      CASE WHEN c.relispartition THEN pg_get_expr(c.relpartbound, c.oid) END AS "partitionBound",
      (SELECT json_build_object('definition', pg_get_partkeydef(c.oid), 'terms',
          (SELECT json_agg(json_build_object(
              'column', a.attname,
              'columnSql', quote_ident(a.attname),
              'collation', co.collname,
              'collationSql', quote_ident(co.collname),
              'opclass', oc.opcname,
              'opclassSql', quote_ident(oc.opcname),
              'opclassSchema', ocn.nspname,
              'opclassSchemaSql', quote_ident(ocn.nspname),
              'opclassUser', oc.oid >= 16384 AND ${notExtensionOwned("pg_opclass", "oc.oid")},
          'opclassExtension', ${owningExtension("pg_opclass", "oc.oid", "ex.extname")},
              'opclassExtensionSchema', ${owningExtension(
                "pg_opclass",
                "oc.oid",
                "(SELECT en.nspname FROM pg_namespace en WHERE en.oid = ex.extnamespace)",
              )},
              'option', 0, 'text', '') ORDER BY k.i)
            FROM generate_series(1, p.partnatts) k(i)
            LEFT JOIN pg_attribute a ON p.partattrs[k.i - 1] <> 0 AND a.attrelid = p.partrelid
              AND a.attnum = p.partattrs[k.i - 1]
            LEFT JOIN pg_collation co ON co.oid = p.partcollation[k.i - 1]
            LEFT JOIN pg_opclass oc ON oc.oid = p.partclass[k.i - 1]
            LEFT JOIN pg_namespace ocn ON ocn.oid = oc.opcnamespace))
        FROM pg_partitioned_table p WHERE p.partrelid = c.oid) AS "partitionKey",
      -- An inheritance link to a relation that is not a table, a foreign table or an index.
      EXISTS (SELECT 1 FROM pg_inherits h
        JOIN pg_class o ON o.oid = CASE WHEN h.inhrelid = c.oid THEN h.inhparent ELSE h.inhrelid END
        WHERE (h.inhrelid = c.oid OR h.inhparent = c.oid) AND o.relkind NOT IN ('r', 'p', 'f', 'i', 'I'))
        AS "inheritsOther",
      c.relkind = 'S' AND ${identityOwned("c")} AS "identitySequence",
      ${ownerRole("c.relowner")} AS "ownerRole",
      ${description("pg_class", "c.oid")} AS comment
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
      AND ${notExtensionRelation("c")}
    ORDER BY n.nspname, c.relname`,
  rules: `
    SELECT n.nspname AS schema, c.relname AS "table", r.rulename AS name
    FROM pg_rewrite r
    JOIN pg_class c ON c.oid = r.ev_class
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE r.rulename <> '_RETURN' AND ${managedNamespace("n", scope)}
      AND ${notExtensionRelation("c")}
    ORDER BY n.nspname, c.relname, r.rulename`,
  // Sequences without an identity dependency, with the owner of their `deptype 'a'` dependency.
  // `last_value` and `is_called` are data state and are never read.
  // ADR 0073 Decision 13.5: the labels of `pg_seclabel` (never `pg_shseclabel`, which holds the
  // shared objects) of the objects the model holds, and of the objects that a declared extension
  // provides: `extension` names the owner of those. `column` is set for a column label.
  securityLabels: securityLabelQuery(full),
  sequences: `
    SELECT ${unitAddress("pg_class", "c.oid")} AS unit,
      n.nspname AS schema, c.relname AS name, format_type(s.seqtypid, NULL) AS type,
      s.seqstart::text AS start, s.seqincrement::text AS increment,
      s.seqmin::text AS "minValue",
      s.seqmax::text AS "maxValue", s.seqcache::text AS cache, s.seqcycle AS cycle,
      o.schema AS "ownerSchema", o.name AS "ownerTable", o.kind AS "ownerKind",
      o."column" AS "ownerColumn", ${description("pg_class", "c.oid")} AS comment,
      -- A sequence a column owns has its table's owner, which the model holds on the table.
      CASE WHEN o.name IS NULL THEN ${ownerRole("c.relowner")} END AS "ownerRole",
      c.relpersistence = 'u' AS unlogged
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_sequence s ON s.seqrelid = c.oid
    LEFT JOIN LATERAL (
      SELECT on_.nspname AS schema, oc.relname AS name, oc.relkind AS kind, oa.attname AS "column"
      FROM pg_depend dep
      JOIN pg_class oc ON oc.oid = dep.refobjid
      JOIN pg_namespace on_ ON on_.oid = oc.relnamespace
      JOIN pg_attribute oa ON oa.attrelid = oc.oid AND oa.attnum = dep.refobjsubid
      WHERE dep.classid = 'pg_class'::regclass AND dep.objid = c.oid
        AND dep.refclassid = 'pg_class'::regclass AND dep.refobjsubid > 0 AND dep.deptype = 'a'
      LIMIT 1
    ) o ON true
    WHERE c.relkind = 'S' AND ${managedNamespace("n", scope)} AND NOT ${identityOwned("c")}
      AND ${notExtensionRelation("c")}
    ORDER BY n.nspname, c.relname`,
  // ADR 0057 Decision 5.10: a shell type, `CREATE TYPE name` not yet completed.
  shells: `
    SELECT ${unitAddress("pg_type", "t.oid")} AS unit, n.nspname AS schema, t.typname AS name,
      ${ownerRole("t.typowner")} AS "ownerRole",
      ${description("pg_type", "t.oid")} AS comment
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typtype = 'p' AND NOT t.typisdefined AND ${managedNamespace("n", scope)}
      AND ${notExtensionOwned("pg_type", "t.oid")}
    ORDER BY n.nspname, t.typname`,
  // ADR 0061 Decision 14.2: extended statistics. The terms are read as `stxkeys` gives the columns
  // and the deparsed definition gives the expressions, which the model holds as presence only (as
  // a check constraint's); `extract` restores them. `managed` tells whether the table is in the
  // model.
  statistics: `
    SELECT n.nspname AS schema, s.stxname AS name, tn.nspname AS "tableSchema",
      c.relname AS "table", c.relkind AS "tableKind",
      ARRAY(SELECT a.attname::text FROM unnest(s.stxkeys::smallint[]) WITH ORDINALITY k(attnum, i)
        JOIN pg_attribute a ON a.attrelid = s.stxrelid AND a.attnum = k.attnum
        ORDER BY k.i) AS columns,
      cardinality(s.stxkeys::smallint[]) AS "columnCount",
      array_to_string(s.stxkind, '') AS kinds, s.stxstattarget AS target,
      pg_get_statisticsobjdef(s.oid) AS definition,
      (${managedNamespace("tn", scope)} AND ${notHistory("tn", "c")}
        AND ${notExtensionRelation("c")}) AS managed,
      ${unitAddress("pg_statistic_ext", "s.oid")} AS unit,
      ${ownerRole("s.stxowner")} AS "ownerRole",
      ${description("pg_statistic_ext", "s.oid")} AS comment
    FROM pg_statistic_ext s
    JOIN pg_namespace n ON n.oid = s.stxnamespace
    JOIN pg_class c ON c.oid = s.stxrelid
    JOIN pg_namespace tn ON tn.oid = c.relnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_statistic_ext", "s.oid")}
    ORDER BY n.nspname, s.stxname`,
  // ADR 0073 Decisions 2.1 and 12: a subscription of this database. `pg_subscription` is shared and
  // a role that is not a superuser reads every column but `subconninfo`: `connection` is NULL for
  // it (`readRows` reads the column when the role may).
  subscriptions: subscriptionQuery("NULL::text", heldNames(objects, "subscriptions", "s.subname")),
  textSearchConfigurations: `
    SELECT ${unitAddress("pg_ts_config", "o.oid")} AS unit, n.nspname AS schema,
      o.cfgname AS name,
      (SELECT json_build_object('schema', pn.nspname, 'name', p.prsname)
        FROM pg_ts_parser p JOIN pg_namespace pn ON pn.oid = p.prsnamespace
        WHERE p.oid = o.cfgparser) AS parser,
      (SELECT json_agg(json_build_object('token', m.token, 'dictionaries', m.dictionaries)
          ORDER BY m.tokid)
        FROM (
          SELECT t.tokid, t.alias AS token,
            json_agg(json_build_object('schema', dn.nspname, 'name', d.dictname)
              ORDER BY cm.mapseqno) AS dictionaries
          FROM pg_ts_config_map cm
          JOIN ts_token_type(o.cfgparser) t ON t.tokid = cm.maptokentype
          JOIN pg_ts_dict d ON d.oid = cm.mapdict
          JOIN pg_namespace dn ON dn.oid = d.dictnamespace
          WHERE cm.mapcfg = o.oid
          GROUP BY t.tokid, t.alias) m) AS mappings,
      ${ownerRole("o.cfgowner")} AS "ownerRole",
      ${description("pg_ts_config", "o.oid")} AS comment
    FROM pg_ts_config o
    JOIN pg_namespace n ON n.oid = o.cfgnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_ts_config", "o.oid")}
    ORDER BY n.nspname COLLATE "C", o.cfgname COLLATE "C"`,
  textSearchDictionaries: `
    SELECT ${unitAddress("pg_ts_dict", "o.oid")} AS unit, n.nspname AS schema, o.dictname AS name,
      (SELECT json_build_object('schema', tn.nspname, 'name', t.tmplname)
        FROM pg_ts_template t JOIN pg_namespace tn ON tn.oid = t.tmplnamespace
        WHERE t.oid = o.dicttemplate) AS template,
      o.dictinitoption AS options, ${ownerRole("o.dictowner")} AS "ownerRole",
      ${description("pg_ts_dict", "o.oid")} AS comment
    FROM pg_ts_dict o
    JOIN pg_namespace n ON n.oid = o.dictnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_ts_dict", "o.oid")}
    ORDER BY n.nspname COLLATE "C", o.dictname COLLATE "C"`,
  // ADR 0073 Decisions 2.1 and 7: the user text search objects, the rows of managed schemas that are
  // not extension members. Functions, templates, parsers and dictionaries are named by schema and name.
  textSearchParsers: `
    SELECT ${unitAddress("pg_ts_parser", "o.oid")} AS unit, n.nspname AS schema, o.prsname AS name,
      (SELECT json_build_object('schema', fn.nspname, 'name', f.proname)
        FROM pg_proc f JOIN pg_namespace fn ON fn.oid = f.pronamespace
        WHERE f.oid = o.prsstart::oid) AS start,
      (SELECT json_build_object('schema', fn.nspname, 'name', f.proname)
        FROM pg_proc f JOIN pg_namespace fn ON fn.oid = f.pronamespace
        WHERE f.oid = o.prstoken::oid) AS gettoken,
      (SELECT json_build_object('schema', fn.nspname, 'name', f.proname)
        FROM pg_proc f JOIN pg_namespace fn ON fn.oid = f.pronamespace
        WHERE f.oid = o.prsend::oid) AS "end",
      (SELECT json_build_object('schema', fn.nspname, 'name', f.proname)
        FROM pg_proc f JOIN pg_namespace fn ON fn.oid = f.pronamespace
        WHERE f.oid = o.prslextype::oid) AS lextypes,
      (SELECT json_build_object('schema', fn.nspname, 'name', f.proname)
        FROM pg_proc f JOIN pg_namespace fn ON fn.oid = f.pronamespace
        WHERE f.oid = o.prsheadline::oid) AS headline,
      ${description("pg_ts_parser", "o.oid")} AS comment
    FROM pg_ts_parser o
    JOIN pg_namespace n ON n.oid = o.prsnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_ts_parser", "o.oid")}
    ORDER BY n.nspname COLLATE "C", o.prsname COLLATE "C"`,
  textSearchTemplates: `
    SELECT ${unitAddress("pg_ts_template", "o.oid")} AS unit, n.nspname AS schema,
      o.tmplname AS name, (SELECT json_build_object('schema', fn.nspname, 'name', f.proname)
        FROM pg_proc f JOIN pg_namespace fn ON fn.oid = f.pronamespace
        WHERE f.oid = o.tmplinit::oid) AS init, (SELECT json_build_object('schema', fn.nspname, 'name', f.proname)
        FROM pg_proc f JOIN pg_namespace fn ON fn.oid = f.pronamespace
        WHERE f.oid = o.tmpllexize::oid) AS lexize,
      ${description("pg_ts_template", "o.oid")} AS comment
    FROM pg_ts_template o
    JOIN pg_namespace n ON n.oid = o.tmplnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_ts_template", "o.oid")}
    ORDER BY n.nspname COLLATE "C", o.tmplname COLLATE "C"`,
  // ADR 0073 Decision 2.1: the user transforms, the `pg_transform` rows that are not extension
  // members: the type, the language and the two functions named by schema and name.
  transforms: `
    SELECT ${unitAddress("pg_transform", "tr.oid")} AS unit,
      format_type(tr.trftype, NULL) AS type,
      ${extensionTypeOf("tr.trftype")} AS "extensionType", ${enumTypeOf("tr.trftype")} AS "enumType",
      l.lanname AS language,
      (SELECT json_build_object('schema', n.nspname, 'name', p.proname)
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.oid = tr.trffromsql) AS "fromSql",
      (SELECT json_build_object('schema', n.nspname, 'name', p.proname)
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.oid = tr.trftosql) AS "toSql",
      ${description("pg_transform", "tr.oid")} AS comment
    FROM pg_transform tr
    JOIN pg_language l ON l.oid = tr.trflang
    WHERE ${notExtensionOwned("pg_transform", "tr.oid")}
    ORDER BY format_type(tr.trftype, NULL) COLLATE "C", l.lanname COLLATE "C"`,
  // ADR 0027 Decision 5. `tgargs` holds each argument followed by a NUL, so it is read as hex.
  triggers: `
    SELECT ${unitAddress("pg_trigger", "t.oid")} AS unit,
      n.nspname AS schema, c.relname AS "table", t.tgname AS name, c.relkind AS "tableKind",
      t.tgtype::integer AS type,
      ARRAY(SELECT a.attname::text FROM unnest(t.tgattr::smallint[]) WITH ORDINALITY k(attnum, i)
        JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = k.attnum
        ORDER BY k.i) AS columns,
      encode(t.tgargs, 'hex') AS arguments,
      t.tgoldtable AS "oldTable", t.tgnewtable AS "newTable", t.tgqual IS NOT NULL AS "hasWhen",
      t.tgconstraint <> 0 AS "isConstraint", t.tgdeferrable AS deferrable,
      t.tginitdeferred AS deferred, t.tgenabled AS enabled, t.tgparentid <> 0 AS "onPartition",
      fromns.nspname AS "fromSchema", fromrel.relname AS "fromTable",
      ARRAY(SELECT e.extname::text FROM pg_depend dep
        JOIN pg_extension e ON e.oid = dep.refobjid AND dep.refclassid = 'pg_extension'::regclass
        WHERE dep.classid = 'pg_trigger'::regclass AND dep.objid = t.oid AND dep.deptype = 'x'
        ORDER BY e.extname COLLATE "C") AS "dependsOn", fn.nspname AS "functionSchema",
      f.proname AS "functionName",
      ${owningExtension("pg_proc", "f.oid", "ex.extname")} AS "functionExtension",
      ${description("pg_trigger", "t.oid")} AS comment
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_proc f ON f.oid = t.tgfoid
    JOIN pg_namespace fn ON fn.oid = f.pronamespace
    LEFT JOIN pg_class fromrel ON fromrel.oid = t.tgconstrrelid
    LEFT JOIN pg_namespace fromns ON fromns.oid = fromrel.relnamespace
    WHERE NOT t.tgisinternal AND ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
      AND ${notExtensionRelation("c")}
    ORDER BY n.nspname, c.relname, t.tgname`,
  // Composite, range and shell types, enums, domains and collations are modeled, a multirange type
  // belongs to its range and array types are reported through their element: what remains is a
  // base type.
  types: `
    SELECT n.nspname AS schema, t.typname AS name, t.typtype::text AS kind,
      ${unitAddress("pg_type", "t.oid")} AS unit
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typtype NOT IN ('c', 'e', 'd', 'r', 'm') AND NOT (t.typtype = 'p' AND NOT t.typisdefined)
      AND ${managedNamespace("n", scope)}
      AND ${notExtensionOwned("pg_type", "t.oid")}
      AND NOT EXISTS (SELECT 1 FROM pg_type e WHERE e.typarray = t.oid)
    ORDER BY 1, 2`,
  // ADR 0029 Decision 4: comments on managed objects that the model cannot hold them for: those
  // of NOT NULL constraints and constraint triggers, of the indexes of primary key and unique
  // constraints and of identity sequences.
  unrepresentedComments: `
    SELECT 0 AS rank, con.contype::text AS reason, n.nspname AS schema, c.relname AS "table",
      con.conname AS name
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE con.contype IN ('n', 't') AND ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
      AND ${notExtensionRelation("c")} AND ${description("pg_constraint", "con.oid")} IS NOT NULL
    UNION ALL
    SELECT 1, 'index', n.nspname, k.conname, i.relname
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_constraint k ON k.conindid = x.indexrelid AND k.conrelid = x.indrelid
      AND k.contype IN ('p', 'u')
    WHERE ${managedNamespace("n", scope)} AND ${notHistory("n", "t")}
      AND ${notExtensionRelation("t")} AND ${description("pg_class", "i.oid")} IS NOT NULL
    UNION ALL
    SELECT 2, 'sequence', n.nspname, NULL, c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'S' AND ${managedNamespace("n", scope)} AND ${identityOwned("c")}
      AND ${notExtensionRelation("c")} AND ${description("pg_class", "c.oid")} IS NOT NULL
    ORDER BY 1, 3, 4, 5`,
  userMappings: `
    SELECT ${unitAddress("pg_user_mapping", "m.umid")} AS unit, m.srvname AS server,
      ${userMappingRole("m")} AS role,
      ${optionRows("m.umoptions")} AS options,
      ((m.umuser <> 0 AND m.usename = current_user
          AND (pg_has_role(s.srvowner, 'USAGE') OR has_server_privilege(s.oid, 'USAGE')))
        OR (m.umuser = 0 AND pg_has_role(s.srvowner, 'USAGE'))
        OR (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)) AS visible
    FROM pg_user_mappings m
    JOIN pg_foreign_server s ON s.oid = m.srvid
    WHERE ${notExtensionOwned("pg_foreign_server", "s.oid")} AND ${heldMappings(objects, "m")}
    ORDER BY m.srvname COLLATE "C", 3`,
  // The commented columns of views and materialized views; those of tables are read with them.
  viewColumnComments: `
    SELECT n.nspname AS schema, c.relname AS "table", a.attname AS name,
      ${description("pg_class", "c.oid", "a.attnum")} AS comment
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('v', 'm')
      AND ${managedNamespace("n", scope)} AND ${notExtensionRelation("c")}
      AND ${description("pg_class", "c.oid", "a.attnum")} IS NOT NULL
    ORDER BY n.nspname, c.relname, a.attnum`,
  // The columns of views that have a default (ADR 0061 Decision 3.5); materialized views have none.
  viewColumnDefaults: `
    SELECT n.nspname AS schema, c.relname AS "table", a.attname AS name
    FROM pg_attrdef d
    JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
    JOIN pg_class c ON c.oid = d.adrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'v' AND ${managedNamespace("n", scope)} AND ${notExtensionRelation("c")}
    ORDER BY n.nspname, c.relname, a.attnum`,
  // The column properties of materialized views (ADR 0061 Decision 5, Keys (b)): storage only
  // where it differs from the type's, compression, statistics target and options without the
  // internal pg_attver.
  viewColumnProperties: `
    SELECT n.nspname AS schema, c.relname AS "table", a.attname AS name,
      CASE NULLIF(a.attstorage, ty.typstorage) WHEN 'p' THEN 'PLAIN' WHEN 'e' THEN 'EXTERNAL'
        WHEN 'm' THEN 'MAIN' WHEN 'x' THEN 'EXTENDED' END AS "columnStorage",
      CASE a.attcompression WHEN 'p' THEN 'pglz' WHEN 'l' THEN 'lz4' END AS compression,
      a.attstattarget AS statistics,
      NULLIF(ARRAY(SELECT o FROM unnest(a.attoptions) o WHERE o NOT LIKE 'pg\\_attver=%'
        ORDER BY o COLLATE "C"), '{}') AS "columnOptions"
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_type ty ON ty.oid = a.atttypid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind = 'm'
      AND ${managedNamespace("n", scope)} AND ${notExtensionRelation("c")}
    ORDER BY n.nspname, c.relname, a.attnum`,
});

/**
 * The attributes the model lacks (ADR 0031 Decision 3), one row per attribute and relation or
 * column. Only `inspectForExtract` reads them. The storage and statistics target of a table
 * column are read into the model by the column query, and those of a materialized view and its
 * columns by the relation and view column queries (ADR 0061 Decision 5, Keys), so the statistics
 * target is listed here only for the columns of indexes.
 */
const attributeQuery = (scope: readonly string[]): string => {
  const relations = (kinds: string, relation = "c") =>
    `${relation}.relkind IN (${kinds}) AND ${managedNamespace("n", scope)}
      AND ${notHistory("n", relation)} AND ${notExtensionRelation(relation)}`;
  const from = `FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace`;
  const columns = `${from}
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped`;
  const indexes = `${from} LEFT JOIN pg_index x ON x.indexrelid = c.oid
    LEFT JOIN pg_class t ON t.oid = x.indrelid`;
  const notHistoryIndex = `(t.oid IS NULL OR ${notHistory("n", "t")})`;
  return `
    SELECT 'storage parameter ' || split_part(o.entry, '=', 1) AS kind, n.nspname AS schema,
      c.relname AS name, NULL AS "column"
    ${indexes} CROSS JOIN LATERAL (
      SELECT unnest(c.reloptions) AS entry
      UNION ALL
      SELECT 'toast.' || unnest(toast.reloptions) FROM pg_class toast
      WHERE toast.oid = c.reltoastrelid) o
    WHERE ${relations("'r', 'p', 'i', 'I'")} AND ${notHistoryIndex}
    UNION ALL
    SELECT 'column statistics target', n.nspname, c.relname, a.attname
    ${columns} LEFT JOIN pg_index x ON x.indexrelid = c.oid LEFT JOIN pg_class t ON t.oid = x.indrelid
    WHERE a.attstattarget >= 0 AND ${relations("'i', 'I'")} AND ${notHistoryIndex}
    UNION ALL
    SELECT 'replica identity', n.nspname, c.relname, NULL
    ${from} WHERE c.relreplident <> 'd' AND ${relations("'r', 'p'")}
    UNION ALL
    SELECT 'clustered index', n.nspname, c.relname, NULL
    ${indexes} WHERE x.indisclustered AND ${relations("'i', 'I'")} AND ${notHistoryIndex}
      AND t.relkind <> 'm'
    ORDER BY 2, 3, 4, 1`;
};

/** The `NOT NULL` constraints of managed tables. Only `inspectForExtract` reads them. */
const notNullQuery = (scope: readonly string[]): string => `
  SELECT n.nspname AS schema, c.relname AS "table", a.attname AS "column", con.conname AS name,
    (con.coninhcount > 0 AND NOT con.conislocal) AS "taken"
  FROM pg_constraint con
  JOIN pg_class c ON c.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = con.conkey[1]
  WHERE con.contype = 'n' AND c.relkind IN ('r', 'p', 'f') AND ${managedNamespace("n", scope)}
    AND ${notHistory("n", "c")} AND ${notExtensionRelation("c")}
  ORDER BY 1, 2, 3`;

/** The longest prefix of `name` of at most `bytes` UTF-8 bytes that ends at a character. */
const clipBytes = (name: string, bytes: number): string => {
  let clipped = "";
  let length = 0;
  for (const character of name) {
    length += Buffer.byteLength(character);
    if (length > bytes) {
      break;
    }
    clipped += character;
  }
  return clipped;
};

/**
 * The name PostgreSQL gives the `NOT NULL` constraint of `column` unless it is taken:
 * `makeObjectName(table, column, "not_null")`, which shortens the longer name until the whole
 * fits an identifier of 63 bytes.
 */
export const defaultNotNullName = (table: string, column: string): string => {
  const label = "not_null";
  const available = 63 - label.length - 2;
  let tableBytes = Buffer.byteLength(table);
  let columnBytes = Buffer.byteLength(column);
  while (tableBytes + columnBytes > available) {
    if (tableBytes > columnBytes) {
      tableBytes -= 1;
    } else {
      columnBytes -= 1;
    }
  }
  return `${clipBytes(table, tableBytes)}_${clipBytes(column, columnBytes)}_${label}`;
};

type Row = Readonly<Record<string, unknown>>;
type Rows = { readonly [K in keyof ReturnType<typeof queries>]: readonly Row[] };

/** Runs one catalog query of `label`, failing with {@link PostgresExecutionError}. */
export const catalogQuery = (
  session: PostgresSession,
  label: string,
  sql: string,
): Effect.Effect<readonly Row[], PostgresExecutionError> =>
  Effect.tryPromise({
    catch: (cause) =>
      new PostgresExecutionError({
        message: `Cannot read the database catalog (${label}): ${describeCause(cause)}`,
      }),
    try: async () => (await session.query(sql)).rows,
  });

/** The invalid indexes of the managed namespaces `scope` (ADR 0030 Decision 5, step 2). */
export const readInvalidIndexes = (
  session: PostgresSession,
  scope: Scope,
): Effect.Effect<readonly IndexName[], PostgresExecutionError> =>
  Effect.map(catalogQuery(session, "invalidIndexes", queries(scope).invalidIndexes), (rows) =>
    rows.map((row) => ({
      name: String(row["name"]),
      schema: String(row["schema"]),
    })),
  );

/**
 * The invalid indexes of `relations` and of their TOAST tables, whatever their schema; `droppable`
 * says whether the connected role may name the index's schema, which `pg_toast` denies to others
 * than superusers.
 */
export const readInvalidIndexesOn = (
  session: PostgresSession,
  relations: readonly IndexName[],
): Effect.Effect<
  readonly (IndexName & { readonly droppable: boolean })[],
  PostgresExecutionError
> => {
  if (!relations.length) {
    return Effect.succeed([]);
  }
  const names = relations.map(({ name, schema }) => `(${literal(schema)}, ${literal(name)})`);
  return Effect.map(
    catalogQuery(
      session,
      "invalid indexes of a step",
      `WITH reached AS (
        SELECT c.oid, c.reltoastrelid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE (n.nspname, c.relname) IN (${names.join(", ")}))
      SELECT n.nspname AS schema, i.relname AS name,
        has_schema_privilege(n.oid, 'USAGE') AS droppable
      FROM pg_index x
      JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_namespace n ON n.oid = i.relnamespace
      WHERE i.relkind = 'i' AND NOT (x.indisvalid AND x.indisready AND x.indislive)
        AND x.indrelid IN (SELECT oid FROM reached UNION ALL SELECT reltoastrelid FROM reached)
      ORDER BY 1, 2`,
    ),
    (rows) =>
      rows.map((row) => ({
        droppable: row["droppable"] === true,
        name: String(row["name"]),
        schema: String(row["schema"]),
      })),
  );
};

/** The names of every user namespace, managed or not. */
export const listUserNamespaces = (
  session: PostgresSession,
): Effect.Effect<readonly string[], PostgresExecutionError> =>
  Effect.map(
    catalogQuery(
      session,
      "user namespaces",
      `SELECT n.nspname AS name FROM pg_namespace n WHERE ${userNamespace("n")} ORDER BY 1`,
    ),
    (rows) => rows.map((row) => String(row["name"])),
  );

const castRowKey = (row: Row): string | undefined => {
  const model = castModel(row);
  return model === undefined ? undefined : castKey(model.source, model.target);
};

const transformRowKey = (row: Row): string | undefined => {
  const model = transformModel(row);
  return model === undefined ? undefined : transformKey(model.type, model.language);
};

/** The rows of a kind keyed by the model's types, which no query can compare: those the scope holds. */
const heldRows = (
  rows: readonly Row[],
  key: (row: Row) => string | undefined,
  held: readonly string[] | "every",
): readonly Row[] =>
  held === "every"
    ? rows
    : rows.filter((row) => {
        const found = key(row);
        return found !== undefined && held.includes(found);
      });

/** The casts (source, target) and transforms (type, language) of the scope, as live texts. */
export interface HeldTypeTexts {
  readonly casts: readonly (readonly [string, string])[];
  readonly transforms: readonly (readonly [string, string])[];
}

/**
 * The live texts of the casts and transforms that the scope holds, as the fingerprint and its
 * comments name them: `format_type` of the two types, and of the type with the language.
 */
export const heldTypeTexts = (
  session: PostgresSession,
  scope: Scope,
): Effect.Effect<HeldTypeTexts, PostgresExecutionError> =>
  Effect.gen(function* () {
    const { objects } = scope;
    const casts = yield* catalogQuery(session, "casts", queries(scope).casts);
    const transforms = yield* catalogQuery(session, "transforms", queries(scope).transforms);
    return {
      casts: heldRows(casts, castRowKey, objects === "every" ? objects : objects.casts).map(
        (row) => [text(row["source"]), text(row["target"])] as const,
      ),
      transforms: heldRows(
        transforms,
        transformRowKey,
        objects === "every" ? objects : objects.transforms,
      ).map((row) => [text(row["type"]), text(row["language"])] as const),
    };
  });

/**
 * The database-wide objects that exist, by the keys of the scope (ADR 0073 Decision 17.1): those
 * that no extension owns and that are not built in; and the built-in objects whose access list
 * differs from its default, with that list, and the default privileges entries without schema of
 * other roles (ADR 0074 planner decision J6). It never reads `subconninfo`.
 */
export const listDatabaseWide = (
  session: PostgresSession,
): Effect.Effect<DatabaseWide, PostgresExecutionError> =>
  Effect.gen(function* () {
    const names = (label: string, sql: string) =>
      Effect.map(catalogQuery(session, label, sql), (rows) => rows.map((row) => text(row["name"])));
    const scope: Scope = { namespaces: [], objects: noObjects };
    const casts = yield* catalogQuery(session, "casts", queries(scope).casts);
    const transforms = yield* catalogQuery(session, "transforms", queries(scope).transforms);
    const mappings = yield* catalogQuery(
      session,
      "user mappings",
      `SELECT ${userMappingRole("m")} AS role, m.srvname::text AS server
      FROM pg_user_mappings m JOIN pg_foreign_server s ON s.oid = m.srvid
      WHERE ${notExtensionOwned("pg_foreign_server", "s.oid")}`,
    );
    const builtinLists = new Map(
      (yield* catalogQuery(session, "privileges", privilegeQuery(scope)))
        .filter((row) => row["builtin"] === true)
        .map((row) => [builtinListKey(row), JSON.stringify(privilegeItems(row["items"]))]),
    );
    const defaultPrivilegeLists = new Map(
      (yield* catalogQuery(session, "default privileges", defaultPrivilegeQuery(scope)))
        .filter(otherRoleEntry)
        .map(defaultPrivilegeEntry)
        .map((entry) => [defaultPrivilegesKey(entry), JSON.stringify(entry.items)]),
    );
    return {
      accessMethods: yield* names(
        "access methods",
        `SELECT am.amname::text AS name FROM pg_am am
        WHERE am.oid >= 16384 AND ${notExtensionOwned("pg_am", "am.oid")}`,
      ),
      builtinLists,
      builtins: [...builtinLists.keys()],
      casts: casts.flatMap((row) => castRowKey(row) ?? []),
      defaultPrivilegeLists,
      defaultPrivileges: [...defaultPrivilegeLists.keys()],
      externalPublications: [],
      languages: yield* names(
        "languages",
        `SELECT l.lanname::text AS name FROM pg_language l
        WHERE l.oid >= 16384 AND ${notExtensionOwned("pg_language", "l.oid")}`,
      ),
      publications: yield* names(
        "publications",
        "SELECT p.pubname::text AS name FROM pg_publication p",
      ),
      servers: yield* names(
        "servers",
        `SELECT s.srvname::text AS name FROM pg_foreign_server s
        WHERE ${notExtensionOwned("pg_foreign_server", "s.oid")}`,
      ),
      subscriptions: yield* names(
        "subscriptions",
        `SELECT s.subname::text AS name FROM pg_subscription s
        WHERE s.subdbid = (SELECT d.oid FROM pg_database d WHERE d.datname = current_database())`,
      ),
      transforms: transforms.flatMap((row) => transformRowKey(row) ?? []),
      userMappings: mappings.map((row) => [text(row["role"]), text(row["server"])] as const),
      wrappers: yield* names(
        "foreign data wrappers",
        `SELECT w.fdwname::text AS name FROM pg_foreign_data_wrapper w
        WHERE ${notExtensionOwned("pg_foreign_data_wrapper", "w.oid")}`,
      ),
    };
  });

const readRows = (
  session: PostgresSession,
  scope: Scope,
): Effect.Effect<Rows, PostgresExecutionError> =>
  Effect.gen(function* () {
    const rows: Record<string, readonly Row[]> = {};
    const { objects } = scope;
    // `subconninfo` is read, and its privilege checked, only for held subscriptions (Decision 17.4).
    const readable =
      objects === "every" || objects.subscriptions.length > 0
        ? yield* catalogQuery(
            session,
            "subscription privilege",
            "SELECT has_column_privilege('pg_subscription', 'subconninfo', 'SELECT') AS readable",
          )
        : [];
    for (const [name, sql] of Object.entries(queries(scope))) {
      const found = yield* catalogQuery(
        session,
        name,
        name === "subscriptions" && readable[0]?.["readable"] === true
          ? subscriptionQuery("s.subconninfo", heldNames(objects, "subscriptions", "s.subname"))
          : sql,
      );
      rows[name] =
        name === "casts"
          ? heldRows(found, castRowKey, objects === "every" ? objects : objects.casts)
          : name === "transforms"
            ? heldRows(found, transformRowKey, objects === "every" ? objects : objects.transforms)
            : name === "privileges"
              ? heldPrivilegeRows(found, objects)
              : name === "defaultPrivileges"
                ? heldDefaultPrivilegeRows(found, objects)
                : found;
    }
    return rows as Rows;
  });

/** A part of a live database that the model cannot hold. */
export interface Refusal {
  readonly category: "unmanaged" | "unsupported";
  /** For example "partitioned table", "policy", "column type ltree". */
  readonly kind: string;
  /** Qualified catalog name: schema.object, then the sub-object. */
  readonly name: string;
  /** What the message says after the name, or the flags of row-level security. */
  readonly suffix?: string;
  /** The address of the unit that is dropped; absent when no modeled object is. */
  readonly unit?: string;
}

/** A {@link Refusal} as a failure, with the message of `inspectDatabase`; `object` is its name. */
class RefusalError extends Data.TaggedError("RefusalError")<{
  readonly kind: string;
  readonly message: string;
  readonly object: string;
  readonly suffix: string | undefined;
}> {}

/** Unsupported live object: "Unsupported live schema object <kind> <schema.name>[ <suffix>]". */
const refused = (
  kind: string,
  suffix: string | undefined,
  ...names: readonly unknown[]
): RefusalError => {
  const object = names.map(String).join(".");
  return new RefusalError({
    kind,
    message: `Unsupported live schema object ${kind} ${object}${suffix === undefined ? "" : ` ${suffix}`}`,
    object,
    suffix,
  });
};

const unsupported = (kind: string, ...names: readonly unknown[]): RefusalError =>
  refused(kind, undefined, ...names);

const text = (value: unknown): string => String(value);

/**
 * The model of a `pg_extension` row. The default entry has no schema and no version, as replay
 * holds it; an extension in its fixed schema has a version and no schema (ADR 0073 Decision 15.3).
 */
export const extensionOfRow = (row: Row): DatabaseExtension => {
  const name = text(row["name"]);
  const schema = text(row["schema"]);
  if (name === "plpgsql" && schema === "pg_catalog") {
    return { ...commentOf(row), name };
  }
  return {
    ...commentOf(row),
    name,
    ...(fixedExtensionSchema(name) === schema ? {} : { schema }),
    version: text(row["version"]),
  };
};

const commentOf = (row: Row): { readonly comment?: string } =>
  typeof row["comment"] === "string" ? { comment: row["comment"] } : {};

/** `model` with the comment of its row. */
const withComment =
  <A extends object>(model: (row: Row) => A) =>
  (row: Row): A & { readonly comment?: string } => ({ ...model(row), ...commentOf(row) });

/** {@link withComment} for a model that may be refused. */
const refusableWithComment =
  <A extends object>(model: (row: Row) => Effect.Effect<A, RefusalError>) =>
  (row: Row): Effect.Effect<A & { readonly comment?: string }, RefusalError> =>
    Effect.map(model(row), (object) => ({ ...object, ...commentOf(row) }));

/** Refuses a row of `unrepresentedComments`: "comment on <kind> <name> cannot be represented: …". */
const refuseComment = (row: Row): RefusalError => {
  const schema = text(row["schema"]);
  const name = text(row["name"]);
  const reason = text(row["reason"]);
  const [object, target, why] =
    reason === "index"
      ? [
          "index",
          `${schema}.${name}`,
          `it is the index of constraint ${text(row["table"])}; remove the comment, or comment on the constraint`,
        ]
      : reason === "sequence"
        ? ["sequence", `${schema}.${name}`, "it is the sequence of an identity column; remove it"]
        : [
            "constraint",
            `${schema}.${text(row["table"])}.${name}`,
            reason === "n"
              ? "it is a NOT NULL constraint; remove the comment"
              : "it belongs to a constraint trigger; remove the comment, or comment on the trigger",
          ];
  const suffix = `cannot be represented: ${why}`;
  return new RefusalError({
    kind: `comment on ${object}`,
    message: `comment on ${object} ${target} ${suffix}`,
    object: target,
    suffix,
  });
};

// ---------------------------------------------------------------------------
// Types.

const formattedType =
  /^("char"|"bit"|[a-z][a-z0-9_]*(?: [a-z]+)*?)(?:\((-?\d+)(?:,(-?\d+))?\))?((?: with| without) time zone)?$/;

/** The field range of `format_type`'s `interval day to second`, by its PostgreSQL mask. */
const intervalMasks: ReadonlyMap<string, number> = new Map(
  Object.entries(intervalRanges).map(([mask, range]) => [`interval ${range}`, Number(mask)]),
);

/**
 * The canonical data type of a `format_type` result and `attndims`, or `undefined` outside the
 * closed type list. `format_type` writes one `[]` whatever the dimension count.
 */
const parseFormatType = (formatted: string, dimensions: number): DataType | undefined => {
  const array = formatted.endsWith("[]");
  const match = formattedType.exec(array ? formatted.slice(0, -2) : formatted);
  if (match === null) {
    return undefined;
  }
  const name = `${match[1]}${match[4] ?? ""}`;
  const mask = intervalMasks.get(name);
  // `interval day to second(3)`: the fields are a modifier, the parenthesis is the precision.
  const modifiers =
    mask === undefined
      ? [match[2], match[3]].filter((item) => item !== undefined).map(Number)
      : [mask, match[2] === undefined ? intervalFullPrecision : Number(match[2])];
  if (name === "float" || !isBuiltinTypeName({ name: mask === undefined ? name : "interval" })) {
    return undefined;
  }
  const count = array ? Math.max(dimensions, 1) : 0;
  return {
    name: (mask === undefined ? name : "interval") as DataTypeName,
    ...(modifiers.length ? { modifiers } : {}),
    ...(count > 0 ? { dimensions: count } : {}),
  };
};

/** The extension type behind a live type, as `extensionTypeOf` reads it. */
interface ExtensionTypeRow {
  readonly array: boolean;
  readonly extension: string;
  readonly name: string;
  readonly schema: string;
}

/** The enum, domain or composite type behind a live type, as `typeOfKind` reads it. */
interface EnumTypeRow {
  readonly array: boolean;
  readonly name: string;
  readonly schema: string;
}

const formattedModifiers = /\((\d+(?:,\d+)*)\)(?:\[\])?$/;

/**
 * The canonical data type of a live type. An enum is a reference by its `pg_type` namespace and
 * name, without parsing `format_type`, which quotes and qualifies (ADR 0028 Decision 5). A type of
 * a catalog extension comes from `pg_type` with the modifiers `format_type` writes (ADR 0026
 * Decision 6), any other from `parseFormatType`. A type of an extension outside the catalog stays
 * outside the type list.
 */
export const liveType = (
  formatted: string,
  dimensions: number,
  found: unknown,
  enumeration: unknown,
  domain?: unknown,
  composite?: unknown,
): DataType | undefined => {
  const references = [
    ["enum", enumeration],
    ["domain", domain],
    ["composite", composite],
  ] as const;
  const [kind, referenced] = (references.find(
    ([, value]) => value !== null && value !== undefined,
  ) ?? []) as readonly [("composite" | "domain" | "enum")?, EnumTypeRow?];
  if (kind !== undefined && referenced !== undefined) {
    return {
      kind,
      name: referenced.name,
      schema: referenced.schema,
      ...(referenced.array ? { dimensions: Math.max(dimensions, 1) } : {}),
    };
  }
  const type = (found ?? undefined) as ExtensionTypeRow | undefined;
  if (type === undefined || extensionType(type.name)?.extension.name !== type.extension) {
    return parseFormatType(formatted, dimensions);
  }
  const modifiers = formattedModifiers.exec(formatted)?.[1]?.split(",").map(Number);
  return {
    name: type.name,
    schema: type.schema,
    ...(modifiers === undefined ? {} : { modifiers }),
    ...(type.array ? { dimensions: Math.max(dimensions, 1) } : {}),
  };
};

// ---------------------------------------------------------------------------
// Columns.

const integerLimits: Readonly<Record<string, readonly [bigint, bigint]>> = {
  bigint: [-(2n ** 63n), 2n ** 63n - 1n],
  integer: [-(2n ** 31n), 2n ** 31n - 1n],
  smallint: [-(2n ** 15n), 2n ** 15n - 1n],
};

/** The sequence properties of the canonical model: values that equal the defaults of the type are left out. */
const sequenceValues = (
  row: Row,
  type: DataType,
  properties: Record<string, SchemaValue> = {},
): Record<string, SchemaValue> => {
  const values = {
    cache: BigInt(text(row["cache"])),
    increment: BigInt(text(row["increment"])),
    maxValue: BigInt(text(row["maxValue"])),
    minValue: BigInt(text(row["minValue"])),
    start: BigInt(text(row["start"])),
  };
  const limits = integerLimits[type.name];
  const ascending = values.increment > 0n;
  const defaults: Readonly<Record<string, bigint>> | undefined =
    limits === undefined
      ? undefined
      : {
          cache: 1n,
          increment: 1n,
          maxValue: ascending ? limits[1] : -1n,
          minValue: ascending ? 1n : limits[0],
          start: ascending ? values.minValue : values.maxValue,
        };
  for (const [key, value] of Object.entries(values)) {
    if (defaults?.[key] !== value) {
      properties[key] = value.toString();
    }
  }
  if (row["cycle"] === true) {
    properties["cycle"] = true;
  }
  return properties;
};

/** The identity properties of the canonical model. */
const identityProperties = (row: Row, type: DataType): Record<string, SchemaValue> =>
  sequenceValues(row, type, {
    generation: row["identity"] === "a" ? "ALWAYS" : "BY DEFAULT",
    // ADR 0056 Decision 2.9: the sequence keeps its name under renames, so the name is state.
    ...(row["sequenceName"] === identitySequenceName(text(row["table"]), text(row["name"]))
      ? {}
      : { sequenceName: text(row["sequenceName"]) }),
    // ADR 0056 Decision 2.9: absent when it equals the table's persistence. A table that is not
    // logged is refused, so the table's persistence is logged here.
    ...(row["sequencePersistence"] === "u" ? { sequencePersistence: "unlogged" } : {}),
  });

const sequenceKey = (schema: unknown, name: unknown): string =>
  JSON.stringify([text(schema), text(name)]);

const sequenceFunction = /\b(?:nextval|currval|setval|lastval)\s*\(/i;

/**
 * Refuses a default that reads a sequence other than as `nextval('…'::regclass)` of a modeled
 * sequence (ADR 0022 Decision 6). The sequence comes from the dependency, not from the text.
 */
const checkDefault = (
  row: Row,
  sequences: ReadonlySet<string>,
): Effect.Effect<void, RefusalError> => {
  if (row["hasDefault"] !== true || row["generated"] !== "") {
    return Effect.void;
  }
  const found = row["nextval"] as { name: string; schema: string } | null;
  const reads = Number(row["sequenceReads"]);
  const exact = found !== null && reads === 1;
  if (
    (exact && sequences.has(sequenceKey(found.schema, found.name))) ||
    (reads === 0 && !sequenceFunction.test(text(row["defaultText"])))
  ) {
    return Effect.void;
  }
  return Effect.fail(
    unsupported("default reading a sequence", row["schema"], row["table"], row["name"]),
  );
};

/** The data type of a row of `columns` or `domains`. */
const rowType = (row: Row): DataType | undefined =>
  liveType(
    text(row["type"]),
    Number(row["dimensions"]),
    row["extensionType"],
    row["enumType"],
    row["domainType"],
    row["compositeType"],
  );

/** The `name=value` entries of `attfdwoptions` or `ftoptions` as `{ name, value }`, by name as the canonical model has them. */
const optionList = (entries: readonly unknown[]): SchemaValue[] =>
  entries
    .map((entry) => {
      const text = String(entry);
      const at = text.indexOf("=");
      return { name: text.slice(0, at), value: text.slice(at + 1) };
    })
    .toSorted((left, right) => compareCodePoints(left.name, right.name));

const columnModel = (row: Row): Effect.Effect<DatabaseColumn, RefusalError> =>
  Effect.gen(function* () {
    const name = text(row["name"]);
    const type = rowType(row);
    if (type === undefined) {
      return yield* unsupported(
        `column type ${text(row["type"])}`,
        row["schema"],
        row["table"],
        name,
      );
    }
    const dataType = type;
    const constraints: Constraint[] = [];
    if (row["collation"] !== null && row["collation"] !== "default") {
      constraints.push({ kind: "Collate", properties: { collation: text(row["collation"]) } });
    }
    if (typeof row["columnStorage"] === "string") {
      constraints.push({ kind: "Storage", properties: { storage: row["columnStorage"] } });
    }
    if (typeof row["compression"] === "string") {
      constraints.push({ kind: "Compression", properties: { method: row["compression"] } });
    }
    if (typeof row["statistics"] === "number") {
      constraints.push({ kind: "Statistics", properties: { target: row["statistics"] } });
    }
    if (Array.isArray(row["columnOptions"])) {
      constraints.push({ kind: "Options", properties: { options: row["columnOptions"] } });
    }
    if (Array.isArray(row["fdwOptions"])) {
      constraints.push({
        kind: "FdwOptions",
        properties: { options: optionList(row["fdwOptions"]) },
      });
    }
    if (typeof row["inheritCount"] === "number" && row["inheritCount"] > 0) {
      constraints.push({
        kind: "Inherited",
        properties: {
          count: row["inheritCount"],
          ...(row["isLocal"] === true ? { local: true } : {}),
        },
      });
    }
    if (row["notNull"] === true) {
      const inherited = typeof row["notNullInherited"] === "number" ? row["notNullInherited"] : 0;
      const given = String(row["notNullName"]);
      constraints.push({
        kind: "NotNull",
        properties: {
          ...inheritance(inherited, row["notNullLocal"] === true),
          // A constraint taken from a parent keeps the parent's name, as replay does.
          ...(inherited > 0 && given !== defaultNotNullName(text(row["table"]), name)
            ? { name: given }
            : {}),
          ...(row["notNullValidated"] === false ? { notValid: true } : {}),
          ...(row["notNullNoInherit"] === true ? { noInherit: true } : {}),
        },
      });
    }
    if (row["hasDefault"] === true && row["generated"] === "") {
      constraints.push({ kind: "Default", properties: {} });
    }
    if (row["identity"] !== "") {
      if (row["start"] === null) {
        return yield* unsupported(
          "identity column without its sequence",
          row["schema"],
          row["table"],
          name,
        );
      }
      constraints.push({ kind: "Identity", properties: identityProperties(row, dataType) });
    }
    if (row["generated"] !== "") {
      constraints.push({
        kind: "Generated",
        properties: { storage: row["generated"] === "s" ? "STORED" : "VIRTUAL" },
      });
    }
    return { constraints, dataType: dataType as unknown as SchemaValue, key: name, name };
  });

// ---------------------------------------------------------------------------
// Domains (ADR 0057 Decision 5.10).

/** The order of canonical collations and domains: by schema, then name. */
const byModelIdentity = (
  left: { readonly identity: { readonly name: string; readonly schema?: string } },
  right: { readonly identity: { readonly name: string; readonly schema?: string } },
): number =>
  compareCodePoints(left.identity.schema ?? "", right.identity.schema ?? "") ||
  compareCodePoints(left.identity.name, right.identity.name);

/** The schemas whose collations an unqualified `COLLATE` name finds: they are not written. */
const searchedSchemas = ["pg_catalog", "public"];

/**
 * The model of a live domain in the shape of `canonicalDatabaseSchema`: its base type, the
 * collation it does not take from the base type, a default as presence, `NOT NULL` and its
 * `CHECK`s by name and validity, sorted by name.
 */
const domainModel = (row: Row): Effect.Effect<DatabaseDomain, RefusalError> =>
  Effect.gen(function* () {
    const type = rowType(row);
    if (type === undefined) {
      return yield* unsupported(`domain type ${text(row["type"])}`, row["schema"], row["name"]);
    }
    const notNull = row["notNullConstraint"] as { name: string; validated: boolean } | null;
    if (notNull !== null && !notNull.validated) {
      return yield* unsupported("domain NOT NULL constraint not valid", row["schema"], row["name"]);
    }
    const checks = (row["checks"] as readonly { name: string; validated: boolean }[]).map(
      (check) => ({ name: check.name, ...(check.validated ? {} : { notValid: true }) }),
    );
    const collation = row["collation"];
    const collationSchema = row["collationSchema"];
    return {
      ...commentOf(row),
      definition: {
        "postgresql:type": type as unknown as SchemaValue,
        ...(typeof collation === "string"
          ? {
              "postgresql:collation": collation,
              ...(typeof collationSchema === "string" && !searchedSchemas.includes(collationSchema)
                ? { "postgresql:collationSchema": collationSchema }
                : {}),
            }
          : {}),
        ...(row["hasDefault"] === true ? { "postgresql:default": true } : {}),
        ...(notNull === null ? {} : { "postgresql:notNull": { name: notNull.name } }),
        ...(checks.length ? { "postgresql:checks": checks } : {}),
      },
      identity: { name: text(row["name"]), schema: text(row["schema"]) },
      name: text(row["name"]),
    };
  });

// ---------------------------------------------------------------------------
// Composite, range and shell types (ADR 0057 Decision 5.10).

/** The collation of a type attribute or a range, as the model holds it: no schema where searched. */
const collationEntry = (row: Row) =>
  typeof row["collation"] === "string"
    ? {
        collation: row["collation"],
        ...(typeof row["collationSchema"] === "string" &&
        !searchedSchemas.includes(row["collationSchema"])
          ? { collationSchema: row["collationSchema"] }
          : {}),
      }
    : undefined;

/** A `{ name, schema }` value of the model, from a row's JSON object. */
const qualifiedEntry = (found: unknown): { name: string; schema: string } | undefined => {
  const { name, schema } = (found ?? {}) as { name?: string; schema?: string };
  return name === undefined || schema === undefined ? undefined : { name, schema };
};

/** The model of a live composite type: its attributes in order, with the types replay gives them. */
const compositeModel = (row: Row): Effect.Effect<DatabaseType, RefusalError> =>
  Effect.gen(function* () {
    const attributes: SchemaValue[] = [];
    for (const attribute of row["attributes"] as readonly Row[]) {
      const type = rowType(attribute);
      if (type === undefined) {
        return yield* unsupported(
          `attribute type ${text(attribute["type"])}`,
          row["schema"],
          row["name"],
          attribute["name"],
        );
      }
      const collation = collationEntry(attribute);
      attributes.push({
        ...collation,
        name: text(attribute["name"]),
        type: type as unknown as SchemaValue,
      });
    }
    return {
      ...commentOf(row),
      definition: { "postgresql:attributes": attributes },
      identity: { name: text(row["name"]), schema: text(row["schema"]) },
      kind: "composite",
      name: text(row["name"]),
    };
  });

/**
 * The model of a live range type: the subtype and the options that differ from the defaults. The
 * multirange type and the constructors are named only where they are not the derived ones.
 */
const rangeModel = (row: Row): Effect.Effect<DatabaseType, RefusalError> =>
  Effect.gen(function* () {
    const subtype = rowType({ ...row, dimensions: 0 });
    if (subtype === undefined) {
      return yield* unsupported(`range subtype ${text(row["type"])}`, row["schema"], row["name"]);
    }
    const identity = { name: text(row["name"]), schema: text(row["schema"]) };
    const collation = collationEntry(row);
    const canonical = qualifiedEntry(row["canonical"]);
    const subtypeDiff = qualifiedEntry(row["subtypeDiff"]);
    const multirange = qualifiedEntry(row["multirange"]);
    const constructor = qualifiedEntry(row["constructor"]);
    const range: DatabaseType = {
      ...commentOf(row),
      definition: {
        "postgresql:subtype": subtype as unknown as SchemaValue,
        ...(typeof row["opclass"] === "string"
          ? { "postgresql:subtype-opclass": row["opclass"] }
          : {}),
        ...(collation === undefined
          ? {}
          : {
              "postgresql:collation": {
                name: collation.collation,
                ...(collation.collationSchema === undefined
                  ? {}
                  : { schema: collation.collationSchema }),
              },
            }),
        ...(canonical === undefined ? {} : { "postgresql:canonical": canonical }),
        ...(subtypeDiff === undefined ? {} : { "postgresql:subtype-diff": subtypeDiff }),
      },
      identity,
      kind: "range",
      name: identity.name,
    };
    const derived = multirangeIdentity(range);
    return {
      ...range,
      definition: {
        ...range.definition,
        ...(multirange === undefined ||
        (multirange.name === derived.name && multirange.schema === derived.schema)
          ? {}
          : { "postgresql:multirange": multirange }),
        ...(constructor === undefined ||
        (constructor.name === identity.name && constructor.schema === identity.schema)
          ? {}
          : { "postgresql:constructor": constructor }),
      },
    };
  });

// ---------------------------------------------------------------------------
// Constraints.

const actions: Readonly<Record<string, string | undefined>> = {
  a: undefined,
  c: "CASCADE",
  d: "SET DEFAULT",
  n: "SET NULL",
  r: "RESTRICT",
};

const deferrability = (row: Row): Record<string, SchemaValue> => ({
  ...(row["deferrable"] === true ? { deferrable: true } : {}),
  ...(row["deferred"] === true ? { initially: "DEFERRED" } : {}),
});

/** The `postgresql:tablespace` of the options of a relation or index row. */
const tablespaceOptions = (row: Row): Record<string, SchemaValue> =>
  typeof row["tablespace"] === "string" ? { "postgresql:tablespace": row["tablespace"] } : {};

/** The `include`, `parameters` and `tablespace` of the index of a key. */
const keyIndex = (row: Row): Record<string, SchemaValue> => ({
  ...(strings(row["include"]).length === 0 ? {} : { include: strings(row["include"]) }),
  ...(strings(row["parameters"]).length === 0 ? {} : { parameters: strings(row["parameters"]) }),
  ...(typeof row["tablespace"] === "string" ? { tablespace: row["tablespace"] } : {}),
});

/** `notValid` and `notEnforced` as the dialect's model has them: a not enforced constraint is stored not valid. */
const validity = (row: Row): Record<string, SchemaValue> => ({
  ...(row["validated"] === true ? {} : { notValid: true }),
  ...(row["enforced"] === true ? {} : { notEnforced: true }),
});

/** The `inherited` and `local` keys of a constraint (ADR 0056 Decision 4.6); none when not inherited. */
const inheritance = (inherited: number, local: boolean): Record<string, SchemaValue> =>
  inherited > 0 ? { inherited, ...(local ? { local: true } : {}) } : {};

/** The `inherited` and `local` keys of the constraint row `row`. */
const inheritanceOf = (row: Row): Record<string, SchemaValue> =>
  inheritance(
    typeof row["inheritCount"] === "number" ? row["inheritCount"] : 0,
    row["isLocal"] === true,
  );

/** `tables` (in name order) with each parent before its children, as a script creates them. */
const keyOf = (identity: { readonly name: string; readonly schema?: string }): string =>
  JSON.stringify([identity.schema, identity.name]);

const parentsFirst = (tables: readonly DatabaseTable[]): DatabaseTable[] => {
  const byKey = new Map(tables.map((table) => [keyOf(table.identity), table]));
  const ordered: DatabaseTable[] = [];
  const seen = new Set<string>();
  const visit = (table: DatabaseTable): void => {
    const key = keyOf(table.identity);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    const inherits = table.options?.["postgresql:inherits"];
    const partitionOf = table.options?.["postgresql:partitionOf"];
    const parents = [
      ...(Array.isArray(inherits) ? inherits : []),
      ...(partitionOf === undefined ? [] : [partitionOf]),
    ];
    for (const parent of parents) {
      const found = byKey.get(keyOf(parent as { name: string; schema: string }));
      if (found !== undefined) {
        visit(found);
      }
    }
    ordered.push(table);
  };
  tables.forEach(visit);
  return ordered;
};

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

const constraintModel = (row: Row): Effect.Effect<Constraint, RefusalError> =>
  Effect.gen(function* () {
    const name = text(row["name"]);
    const label = [row["schema"], row["table"], name] as const;
    // Only a check or a foreign key can be not valid or not enforced (ADR 0056 Decision 8).
    const checkable = row["type"] === "c" || row["type"] === "f";
    if (
      (!checkable && (row["validated"] !== true || row["enforced"] !== true)) ||
      row["period"] === true ||
      (row["noInherit"] === true && row["type"] === "c")
    ) {
      return yield* unsupported("constraint", ...label);
    }
    switch (row["type"]) {
      case "c":
        return {
          kind: "Check",
          properties: {
            name,
            ...validity(row),
            ...inheritanceOf(row),
          },
        };
      case "p":
        return {
          kind: "PrimaryKey",
          properties: {
            columns: strings(row["columns"]),
            name,
            ...keyIndex(row),
            ...deferrability(row),
            ...inheritanceOf(row),
          },
        };
      case "u":
        return {
          kind: "Unique",
          properties: {
            columns: strings(row["columns"]),
            name,
            ...(row["nullsNotDistinct"] === true ? { nulls: "NOT DISTINCT" } : {}),
            ...keyIndex(row),
            ...deferrability(row),
            ...inheritanceOf(row),
          },
        };
      case "f": {
        const onDelete = actions[text(row["onDelete"])];
        const onUpdate = actions[text(row["onUpdate"])];
        if (
          !["s", "f"].includes(text(row["match"])) ||
          row["deleteSetColumns"] === true ||
          !Object.hasOwn(actions, text(row["onDelete"])) ||
          !Object.hasOwn(actions, text(row["onUpdate"]))
        ) {
          return yield* unsupported("constraint", ...label);
        }
        return {
          kind: "ForeignKey",
          properties: {
            columns: strings(row["columns"]),
            name,
            referencedColumns: strings(row["referencedColumns"]),
            schema: text(row["referencedSchema"]),
            table: text(row["referencedTable"]),
            ...(row["match"] === "f" ? { match: "FULL" } : {}),
            ...(onDelete === undefined ? {} : { onDelete }),
            ...(onUpdate === undefined ? {} : { onUpdate }),
            ...deferrability(row),
            ...validity(row),
            ...inheritanceOf(row),
          },
        };
      }
      default:
        return yield* unsupported("constraint", ...label);
    }
  });

// ---------------------------------------------------------------------------
// Indexes.

interface TermRow {
  readonly collation: string | null;
  /** The collation name as `pg_get_indexdef` writes it (`quote_ident`). */
  readonly collationSql: string | null;
  readonly column: string | null;
  /** The column name as `pg_get_partkeydef` writes it (`quote_ident`); a partition key only. */
  readonly columnSql?: string;
  readonly opclass: string;
  /** The extension that owns the operator class, and the namespace of that extension. */
  readonly opclassExtension: string | null;
  readonly opclassExtensionSchema: string | null;
  readonly opclassSchema: string;
  readonly opclassSchemaSql: string;
  /** The operator class name as `pg_get_indexdef` writes it when it is visible (`quote_ident`). */
  readonly opclassSql: string;
  /** A class the schema files declare (ADR 0073 Decision 4.3). */
  readonly opclassUser?: boolean;
  readonly option: number;
  readonly text: string;
}

/** The built-in index access methods the dialect models (ADR 0020 Decision 2). */
const indexMethods: ReadonlySet<unknown> = new Set([
  "brin",
  "btree",
  "gin",
  "gist",
  "hash",
  "spgist",
]);

/**
 * Whether the method is built in, or one a catalog extension provides and owns. Any other method
 * is refused by name.
 */
const isModelMethod = (method: string, extension: unknown, user: unknown): boolean =>
  indexMethods.has(method) ||
  user === true ||
  (extension !== null && accessMethodExtension(method)?.name === extension);

/**
 * Whether the class of a term is a built-in one, or one a catalog extension owns in its own
 * namespace (ADR 0026 Decision 6).
 */
const isModelClass = (method: string, term: TermRow): boolean =>
  term.opclassUser === true ||
  (term.opclassExtension === null
    ? term.opclassSchema === "pg_catalog" && isOperatorClassOf(method as IndexMethod, term.opclass)
    : term.opclassSchema === term.opclassExtensionSchema &&
      extensionOperatorClass(method, term.opclass)?.extension.name === term.opclassExtension);

/**
 * The canonical model of an index. The explicit collation of each term, which only the
 * definition states (as `pg_get_indexdef` writes it when it differs from the term's own), the
 * operator class of each term (written only when it is not the default, ADR 0020 Decision 3), the
 * `INCLUDE` list and the absence of storage parameters and `NULLS NOT DISTINCT` are read by
 * matching `pg_get_indexdef` against the text of each term and included column. The access method
 * is kept as `postgresql:method`, except btree, the default, which a parsed model never stores
 * either; the included columns (`indkey` positions after `indnkeyatts`) as `postgresql:include`.
 */
const indexModel = (row: Row): Effect.Effect<DatabaseIndex, RefusalError> =>
  Effect.gen(function* () {
    const name = text(row["name"]);
    const refuse = () => unsupported("index", row["schema"], name);
    const definition = text(row["definition"]);
    const header = text(row["header"]);
    const method = text(row["method"]);
    const include = (row["include"] ?? []) as readonly { column: string; sql: string }[];
    if (
      !isModelMethod(method, row["methodExtension"], row["methodUser"]) ||
      Number(row["count"]) - Number(row["keyCount"]) !== include.length ||
      row["nullsNotDistinct"] === true ||
      !definition.startsWith(header)
    ) {
      return yield* refuse();
    }
    const rows = (row["terms"] ?? []) as readonly TermRow[];
    let position = header.length;
    const take = (part: string): boolean => {
      if (definition.startsWith(part, position)) {
        position += part.length;
        return true;
      }
      return false;
    };
    const terms: SchemaValue[] = [];
    for (const [index, term] of rows.entries()) {
      if (index > 0 && !take(", ")) {
        return yield* refuse();
      }
      if (!take(term.text) && !take(`(${term.text})`)) {
        return yield* refuse();
      }
      const explicit =
        term.collation !== null && take(` COLLATE ${term.collationSql}`)
          ? term.collation
          : undefined;
      // The definition writes the operator class only when it is not the default for the term,
      // qualified when its schema is not on `search_path`. A user class is refused.
      const written =
        take(` ${term.opclassSchemaSql}.${term.opclassSql}`) || take(` ${term.opclassSql}`);
      if (!isModelClass(method, term)) {
        return yield* refuse();
      }
      // As in a parsed model, only an extension schema other than `public` is stored.
      const opclassSchema =
        term.opclassSchema === "pg_catalog" || term.opclassSchema === "public"
          ? undefined
          : term.opclassSchema;
      const descending = (term.option & 1) !== 0;
      const nullsFirst = (term.option & 2) !== 0;
      const nulls = descending === nullsFirst ? undefined : nullsFirst ? "FIRST" : "LAST";
      // Anything else here is an operator class parameter or a qualified class.
      if (descending && !take(" DESC")) {
        return yield* refuse();
      }
      if (nulls !== undefined && !take(` NULLS ${nulls}`)) {
        return yield* refuse();
      }
      terms.push({
        ...(term.column === null ? { expression: null } : { column: term.column }),
        ...(descending ? { order: "DESC" } : {}),
        ...(nulls === undefined ? {} : { nulls }),
        ...(explicit === undefined ? {} : { collation: explicit }),
        ...(written ? { opclass: term.opclass } : {}),
        ...(written && opclassSchema !== undefined ? { opclassSchema } : {}),
      });
    }
    const predicate = row["predicate"];
    if (
      !take(")") ||
      (include.length > 0 && !take(` INCLUDE (${include.map((item) => item.sql).join(", ")})`)) ||
      definition.slice(position) !== (predicate === null ? "" : ` WHERE ${text(predicate)}`)
    ) {
      return yield* refuse();
    }
    const attachedTo = row["attachedTo"] as { name: string; schema: string } | null;
    const options = {
      ...(include.length === 0 ? {} : { "postgresql:include": include.map((item) => item.column) }),
      ...(method === "btree" ? {} : { "postgresql:method": method }),
      ...tablespaceOptions(row),
      ...(attachedTo === null
        ? {}
        : { "postgresql:attachedTo": { name: attachedTo.name, schema: attachedTo.schema } }),
    };
    return {
      key: name,
      name,
      ...(Object.keys(options).length === 0 ? {} : { options }),
      terms,
      unique: row["unique"] === true,
      where: predicate === null ? null : true,
    };
  });

/**
 * The `postgresql:partitionBy` of a partitioned table in the shape of an index term of the model
 * (ADR 0056 Decision 5.7): a column or an expression, with a collation that differs from the
 * element's own and an operator class that is not the default, which `pg_get_partkeydef` writes
 * as `pg_get_indexdef` does for an index.
 */
const partitionKeyModel = (row: Row): Effect.Effect<SchemaValue, RefusalError> =>
  Effect.gen(function* () {
    const refuse = () => unsupported("partition key", row["schema"], row["name"]);
    const key = row["partitionKey"] as { definition: string; terms: readonly TermRow[] };
    const parsed = partitionKeyText(key.definition);
    if (parsed === undefined || parsed.elements.length !== key.terms.length) {
      return yield* refuse();
    }
    const method = parsed.strategy === "hash" ? "hash" : "btree";
    const terms: SchemaValue[] = [];
    for (const [index, term] of key.terms.entries()) {
      const rest = afterKeyExpression(
        parsed.elements[index]!,
        term.column === null ? null : (term.columnSql ?? term.column),
      );
      if (rest === undefined) {
        return yield* refuse();
      }
      let position = 0;
      const take = (part: string): boolean => {
        if (rest.startsWith(part, position)) {
          position += part.length;
          return true;
        }
        return false;
      };
      const explicit =
        term.collation !== null && take(` COLLATE ${term.collationSql}`)
          ? term.collation
          : undefined;
      const written =
        take(` ${term.opclassSchemaSql}.${term.opclassSql}`) || take(` ${term.opclassSql}`);
      if (position !== rest.length || !isModelClass(method, term)) {
        return yield* refuse();
      }
      const opclassSchema =
        term.opclassSchema === "pg_catalog" || term.opclassSchema === "public"
          ? undefined
          : term.opclassSchema;
      // As an index term of the canonical model: a column, or an expression that `extract`
      // restores from `pg_get_partkeydef`.
      terms.push({
        ...(term.column === null ? { expression: null } : { column: term.column }),
        ...(explicit === undefined ? {} : { collation: explicit }),
        ...(written ? { opclass: term.opclass } : {}),
        ...(written && opclassSchema !== undefined ? { opclassSchema } : {}),
      });
    }
    return { key: terms, strategy: parsed.strategy };
  });

/** The `postgresql:partitionOf` of a partition: its parent and the bound PostgreSQL stores. */
const partitionOfModel = (row: Row): Effect.Effect<SchemaValue, RefusalError> => {
  const parent = row["partitionParent"] as { name: string; schema: string };
  const bound = partitionBound(text(row["partitionBound"]));
  return bound === undefined
    ? Effect.fail(unsupported("partition bound", row["schema"], row["name"]))
    : Effect.succeed({ bound, name: parent.name, schema: parent.schema });
};

// ---------------------------------------------------------------------------
// Unsupported objects.

const relationKinds: Readonly<Record<string, string>> = {
  t: "TOAST table",
};

// ---------------------------------------------------------------------------
// Functions (ADR 0023 Decision 7).

export const functionKinds: Readonly<Record<string, string>> = {
  a: "aggregate",
  p: "procedure",
  w: "window function",
};

const polymorphicTypes: ReadonlySet<string> = new Set([
  "anyarray",
  "anycompatible",
  "anycompatiblearray",
  "anycompatiblemultirange",
  "anycompatiblenonarray",
  "anycompatiblerange",
  "anyelement",
  "anyenum",
  "anymultirange",
  "anynonarray",
  "anyrange",
]);

/** The pseudo-types a routine signature names outside the column type list (Decision 7.5). */
const pseudoSignatureTypes: ReadonlySet<string> = new Set([
  "cstring",
  "fdw_handler",
  "index_am_handler",
  "internal",
  "language_handler",
  "table_am_handler",
  "tsm_handler",
]);

/** The result types outside the column type list that the subset writes. */
const specialResults: ReadonlySet<string> = new Set(["record", "trigger", "void"]);

/** A `real` as PostgreSQL writes it (`100`, `0.5`, `1e+06`) in the model's plain decimal form. */
const plainDecimal = (value: string): string => {
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(value);
  if (match === null || match[3] === undefined) {
    return value;
  }
  const digits = `${match[1]}${match[2] ?? ""}`;
  const point = match[1]!.length + Number(match[3]);
  if (point <= 0) {
    return `0.${"0".repeat(-point)}${digits}`;
  }
  return point >= digits.length
    ? digits + "0".repeat(point - digits.length)
    : `${digits.slice(0, point)}.${digits.slice(point)}`;
};

const searchPathItem = /\s*(?:"((?:[^"]|"")*)"|([^",\s]+))\s*(,|$)/y;

/**
 * The schema names of a stored `search_path` value, read as PostgreSQL splits identifier lists
 * (quoted names verbatim, others folded to lower case), or `undefined` when it is empty or not
 * such a list.
 */
const searchPath = (value: string): readonly string[] | undefined => {
  const names: string[] = [];
  searchPathItem.lastIndex = 0;
  for (;;) {
    const match = searchPathItem.exec(value);
    if (match === null) {
      return undefined;
    }
    names.push(match[1] === undefined ? lowercaseAscii(match[2]!) : match[1].replaceAll('""', '"'));
    if (match[3] === "") {
      return names;
    }
  }
};

/** The model of a live function in the shape of `canonicalDatabaseSchema`, or its refusal. */
const functionModel = (row: Row): Effect.Effect<DatabaseFunction, RefusalError> =>
  Effect.gen(function* () {
    const schema = text(row["schema"]);
    const name = text(row["name"]);
    const label = `${schema}.${name}`;
    const refuse = (suffix: string) => refused("function", suffix, label);
    const kind = row["kind"] === "a" ? functionKinds["a"] : undefined;
    if (kind !== undefined) {
      return yield* unsupported(kind, label);
    }
    const procedure = row["kind"] === "p";
    const language = text(row["language"]);
    const allTypes = strings(row["allTypes"]);
    const modes = row["modes"] === null ? allTypes.map(() => "i") : strings(row["modes"]);
    const names = strings(row["names"]);
    const result = text(row["result"]);
    if (result === "event_trigger") {
      return yield* unsupported("event_trigger function", label);
    }
    const polymorphic = [...allTypes, result].find((type) => polymorphicTypes.has(type));
    if (polymorphic !== undefined) {
      return yield* refuse(`with polymorphic type ${polymorphic}`);
    }
    // The column `dataType` shape without modifiers, which PostgreSQL does not keep.
    const typeValue = (
      formatted: string,
      role: "argument" | "result",
      found: unknown,
      enumeration: unknown,
    ): Effect.Effect<SchemaValue, RefusalError> => {
      const type = pseudoSignatureTypes.has(formatted)
        ? ({ name: formatted } as unknown as DataType)
        : liveType(formatted, 0, found, enumeration);
      return type === undefined
        ? Effect.fail(refuse(`with ${role} type ${formatted}`))
        : Effect.succeed(type as unknown as SchemaValue);
    };
    const allExtensionTypes = (row["allExtensionTypes"] ?? []) as readonly unknown[];
    const allEnumTypes = (row["allEnumTypes"] ?? []) as readonly unknown[];
    const resultExtensionType = row["resultExtensionType"];
    const resultEnumType = row["resultEnumType"];
    const isInput = (mode: string | undefined) => mode === "i" || mode === "b" || mode === "v";
    const inputs = modes.filter(isInput).length;
    const firstDefault = inputs - Number(row["defaultCount"]);
    const args: SchemaValue[] = [];
    const signature: SchemaValue[] = [];
    const columns: SchemaValue[] = [];
    let input = 0;
    for (const [at, formatted] of allTypes.entries()) {
      const mode = modes[at];
      const argumentName = names[at] ?? "";
      if (mode === "t") {
        columns.push({
          name: argumentName,
          type: yield* typeValue(formatted, "result", allExtensionTypes[at], allEnumTypes[at]),
        });
        continue;
      }
      const type = yield* typeValue(formatted, "argument", allExtensionTypes[at], allEnumTypes[at]);
      const defaulted = isInput(mode) && input >= firstDefault;
      if (isInput(mode)) {
        input += 1;
        signature.push(type);
      }
      args.push({
        type,
        ...(mode === "o"
          ? { mode: "out" }
          : mode === "b"
            ? { mode: "inout" }
            : mode === "v"
              ? { mode: "variadic" }
              : {}),
        ...(argumentName === "" ? {} : { name: argumentName }),
        ...(defaulted ? { default: true } : {}),
      });
    }
    // As for column defaults: no model default reads a sequence other than a whole column default.
    if (row["defaultText"] !== null && sequenceFunction.test(text(row["defaultText"]))) {
      return yield* refuse("with an argument default reading a sequence");
    }
    const setOf = row["returnsSet"] === true;
    const outputs = modes.filter((mode) => mode !== "i").length;
    const returns: SchemaValue | undefined = procedure
      ? undefined
      : modes.includes("t")
        ? { table: columns }
        : {
            type:
              specialResults.has(result) && (result !== "record" || outputs > 1)
                ? { name: result }
                : yield* typeValue(result, "result", resultExtensionType, resultEnumType),
            ...(setOf ? { setOf: true } : {}),
          };
    // Every parameter, as `proconfig` stores it (ADR 0061 Decision 7.3).
    const settings: Record<string, SchemaValue> = {};
    for (const entry of strings(row["configuration"])) {
      const separator = entry.indexOf("=");
      const parameter = entry.slice(0, separator);
      const value = entry.slice(separator + 1);
      if (parameter === "search_path" && searchPath(value) === undefined) {
        return yield* refuse("with an empty or unreadable search_path");
      }
      settings[parameter] = value;
    }
    const volatility = row["volatility"];
    const parallel = row["parallel"];
    const defaultCost = language === "c" || language === "internal" ? "1" : "100";
    const cost = plainDecimal(text(row["cost"]));
    const rows = plainDecimal(text(row["rows"]));
    const support = row["support"] as { name: string; schema: string } | null;
    // A SQL-standard body is presence only, as a view query is (see `canonicalDatabaseSchema`).
    const sqlBody = row["sqlBody"] === true;
    // The C form keeps the object file as the body and the symbol as the link symbol.
    const c = language === "c";
    // `TRANSFORM FOR TYPE`: the stored types, in order, repeats kept (ADR 0073 Decision 6.7).
    const transformExtensionTypes = (row["transformExtensionTypes"] ?? []) as readonly unknown[];
    const transformEnumTypes = (row["transformEnumTypes"] ?? []) as readonly unknown[];
    const transformList: SchemaValue[] = [];
    for (const [at, formatted] of strings(row["transformTypes"]).entries()) {
      transformList.push(
        yield* typeValue(
          formatted,
          "argument",
          transformExtensionTypes[at],
          transformEnumTypes[at],
        ),
      );
    }
    return {
      // Values equal to PostgreSQL's defaults are omitted (ADR 0023 Decision 1).
      definition: {
        arguments: args,
        ...(procedure ? { kind: "procedure" } : {}),
        language,
        ...(returns === undefined ? {} : { returns }),
        ...(volatility === "i" ? { volatility: "immutable" } : {}),
        ...(volatility === "s" ? { volatility: "stable" } : {}),
        ...(row["strict"] === true ? { strict: true } : {}),
        ...(row["securityDefiner"] === true ? { security: "definer" } : {}),
        ...(row["leakproof"] === true ? { leakproof: true } : {}),
        ...(parallel === "s" ? { parallel: "safe" } : {}),
        ...(parallel === "r" ? { parallel: "restricted" } : {}),
        ...(row["kind"] === "w" ? { window: true } : {}),
        ...(cost === defaultCost ? {} : { cost }),
        ...(!setOf || rows === "1000" ? {} : { rows }),
        ...(support === null ? {} : { support }),
        ...(transformList.length === 0 ? {} : { "postgresql:transforms": transformList }),
        ...(Object.keys(settings).length === 0 ? {} : { set: settings }),
        // A symbol equal to the function name is PostgreSQL's default and is omitted.
        ...(c && text(row["body"]) !== name ? { linkSymbol: text(row["body"]) } : {}),
        ...(sqlBody
          ? row["returnBody"] === true
            ? { returnBody: null }
            : { atomicBody: null }
          : { body: c ? text(row["objectFile"]) : text(row["body"]) }),
      },
      identity: { name, schema },
      name,
      signature,
    };
  });

/** The model of the routine of a managed schema that `row` names; none when it is refused. */
const routineOfRow = (
  functionRows: readonly Row[],
  row: Row,
): Effect.Effect<DatabaseFunction | undefined> => {
  const found = functionRows.find(
    (item) =>
      item["schema"] === row["schema"] &&
      item["name"] === row["name"] &&
      item["argKey"] === row["argKey"],
  );
  return found === undefined
    ? Effect.succeed(undefined)
    : Effect.map(Effect.option(functionModel(found)), Option.getOrUndefined);
};

/**
 * The `securityLabels` of the rows of `pg_seclabel` (ADR 0073 Decision 13.5): each row names its
 * object as `COMMENT ON` does, `objsubid` giving the column. An object the model does not hold is
 * skipped (it is refused or omitted on its own); the object of an extension the model does not
 * declare is refused.
 */
const securityLabelModels = (
  rows: readonly Row[],
  held: {
    readonly extensions: readonly string[];
    readonly functionRows: readonly Row[];
    readonly names: Readonly<
      Record<"language" | "namespace" | "publication" | "subscription", ReadonlySet<string>>
    >;
    readonly relations: Readonly<
      Record<"domain" | "enum" | "sequence" | "table" | "type" | "view", ReadonlySet<string>>
    >;
  },
): Effect.Effect<readonly DatabaseSecurityLabel[], RefusalError> =>
  Effect.gen(function* () {
    const items: DatabaseSecurityLabel[] = [];
    const declared = new Set(["plpgsql", ...held.extensions]);
    for (const row of rows) {
      const kind = text(row["kind"]);
      const identity = { name: text(row["name"]), schema: text(row["schema"]) };
      const owner = row["extension"] === null ? undefined : text(row["extension"]);
      if (owner !== undefined && !declared.has(owner)) {
        return yield* Effect.fail(
          refused(
            "security label",
            `on an object of extension ${owner}, which the model does not declare`,
            row["schema"] ?? "",
            row["name"],
          ),
        );
      }
      const at = (): DatabaseSecurityLabel["target"] | undefined => {
        switch (kind) {
          case "namespace":
            return held.names.namespace.has(identity.name)
              ? { identity: { name: identity.name }, kind }
              : undefined;
          case "language":
          case "publication":
          case "subscription":
            return owner !== undefined || held.names[kind].has(identity.name)
              ? { kind, name: identity.name }
              : undefined;
          case "table":
          case "view": {
            if (!held.relations[kind].has(identityKey(identity))) {
              return undefined;
            }
            if (row["column"] === null) {
              return { identity, kind };
            }
            const column = text(row["column"]);
            return kind === "table"
              ? { column, kind: "column", table: identity }
              : { column, kind: "viewColumn", view: identity };
          }
          case "sequence":
          case "enum":
          case "domain":
          case "type":
            return owner !== undefined || held.relations[kind].has(identityKey(identity))
              ? { identity, kind }
              : undefined;
          case "function": {
            if (owner === undefined) {
              return undefined;
            }
            const types = strings(row["argTypes"]);
            const found = extensionFunctions(identity.name).find(
              ({ extension, value }) =>
                extension.name === owner &&
                value.arguments.length === types.length &&
                value.arguments.every((type, index) => type === types[index]),
            );
            return found === undefined
              ? undefined
              : { identity, kind, signature: found.value.arguments as never };
          }
          default:
            return undefined;
        }
      };
      let target = at();
      if (kind === "function" && owner === undefined) {
        const model = yield* routineOfRow(held.functionRows, row);
        target =
          model === undefined
            ? undefined
            : { identity: model.identity, kind: "function", signature: model.signature };
      }
      if (target !== undefined) {
        items.push({
          label: text(row["label"]),
          ...(typeof row["provider"] === "string" && row["provider"] !== ""
            ? { provider: row["provider"] }
            : {}),
          target,
        });
      }
    }
    return items.toSorted((left, right) =>
      compareCodePoints(securityLabelKey(left), securityLabelKey(right)),
    );
  });

/** The words that name the object of a row of `privilegeQuery` in an omission. */
const listedName = (row: Row): string => {
  const name = [row["schema"], row["name"], row["column"]]
    .filter((part) => typeof part === "string")
    .join(".");
  return row["object"] === "function" ? `${name}(${strings(row["argTypes"]).join(", ")})` : name;
};

/**
 * The `privileges` of the rows of `privilegeQuery`. An object the model does not hold is skipped:
 * it is refused or omitted on its own, or is a member of an extension the catalog does not list.
 * For `extract`, an item whose grantor is not the owner cannot be written (planner decision J8).
 */
const privilegeModels = (
  rows: readonly Row[],
  held: {
    readonly extensions: readonly string[];
    readonly functionRows: readonly Row[];
    readonly names: Readonly<
      Record<"foreignDataWrapper" | "language" | "namespace" | "server", ReadonlySet<string>>
    >;
    readonly relations: ReadonlySet<string>;
    readonly types: ReadonlySet<string>;
  },
  collection: Collection | undefined,
): Effect.Effect<readonly DatabasePrivileges[], RefusalError> =>
  Effect.gen(function* () {
    const declared = new Set(["plpgsql", ...held.extensions]);
    const holds = (row: Row): boolean => {
      const object = text(row["object"]);
      const name = text(row["name"]);
      const schema = text(row["schema"]);
      const extension = typeof row["extension"] === "string" ? row["extension"] : undefined;
      if (extension !== undefined) {
        if (!declared.has(extension)) {
          return false;
        }
        switch (object) {
          case "type":
            return extensionType(name)?.extension.name === extension;
          case "table":
          case "view":
          case "sequence":
          case "column":
            return extensionRelation(name)?.extension.name === extension;
          default:
            return true;
        }
      }
      if (row["builtin"] === true) {
        return true;
      }
      switch (object) {
        case "namespace":
        case "language":
        case "foreignDataWrapper":
        case "server":
          return held.names[object].has(name);
        case "function":
          return true;
        case "enum":
        case "domain":
        case "type":
          return typeof row["holder"] === "string"
            ? held.relations.has(identityKey({ name: row["holder"], schema }))
            : held.types.has(identityKey({ name, schema }));
        default:
          // An identity sequence and its columns go with their table.
          return held.relations.has(
            identityKey({ name: typeof row["holder"] === "string" ? row["holder"] : name, schema }),
          );
      }
    };
    const lists: DatabasePrivileges[] = [];
    for (const row of rows) {
      const unit = typeof row["unit"] === "string" ? row["unit"] : undefined;
      if ((unit !== undefined && collection?.omitted.has(unit)) || !holds(row)) {
        continue;
      }
      const model =
        row["object"] === "function" ? yield* routineOfRow(held.functionRows, row) : undefined;
      const target = privilegeTarget(row, () => model);
      if (target === undefined) {
        continue;
      }
      let items = privilegeItems(row["items"]);
      if (collection?.lists !== undefined) {
        const owner = text(row["owner"]);
        const foreign = [
          ...new Set(items.filter((item) => item.grantor !== owner).map((item) => item.grantor)),
        ];
        if (foreign.length) {
          for (const grantor of foreign.toSorted(compareCodePoints)) {
            collection.refusals.push({
              category: "unsupported",
              kind: `privileges granted by ${grantor}`,
              name: listedName(row),
            });
          }
          items = items.filter((item) => item.grantor === owner);
          if (sameAccess(items, privilegeItems(row["defaults"]))) {
            continue;
          }
        }
      }
      const list = { items, target };
      collection?.lists?.set(list, unit ?? "");
      lists.push(list);
    }
    return lists.toSorted((left, right) =>
      compareCodePoints(privilegesKey(left.target), privilegesKey(right.target)),
    );
  });

// ---------------------------------------------------------------------------
// Refusing or collecting.

/** A modeled object that can be omitted, with the words that name it. */
export interface ModelUnit {
  readonly kind: string;
  readonly name: string;
  /** The object in the model. */
  readonly object: object;
}

/** The refusals and units of `inspectForExtract`, filled while the model is built. */
interface Collection {
  /**
   * Set for `extract` only: the unit of each access list, and items that no statement can write
   * are omitted.
   */
  readonly lists?: Map<DatabasePrivileges, string>;
  readonly omitted: Set<string>;
  readonly refusals: Refusal[];
  readonly units: Map<string, ModelUnit>;
}

/**
 * Runs `build` for the unit of `row`, or for no unit. Without a collection, a refusal propagates.
 * With one, it is recorded, the unit is dropped and later checks of that unit are skipped.
 */
const attempt = <A>(
  collection: Collection | undefined,
  row: Row | undefined,
  build: () => Effect.Effect<A, RefusalError>,
  category: Refusal["category"] = "unsupported",
): Effect.Effect<A | undefined, RefusalError> => {
  if (collection === undefined) {
    return build();
  }
  const unit = row === undefined ? undefined : text(row["unit"]);
  if (unit !== undefined && collection.omitted.has(unit)) {
    return Effect.succeed(undefined);
  }
  return Effect.catchTag(build(), "RefusalError", (cause) =>
    Effect.sync(() => {
      collection.refusals.push({
        category,
        kind: cause.kind,
        name: cause.object,
        ...(cause.suffix === undefined ? {} : { suffix: cause.suffix }),
        ...(unit === undefined ? {} : { unit }),
      });
      if (unit !== undefined) {
        collection.omitted.add(unit);
      }
      return undefined;
    }),
  );
};

const isOmitted = (collection: Collection | undefined, row: Row): boolean =>
  collection?.omitted.has(text(row["unit"])) === true;

/** Records the unit of `row` and returns `object`, its model. */
const unitOf = <A extends object>(
  collection: Collection | undefined,
  row: Row,
  kind: string,
  object: A,
  ...names: readonly unknown[]
): A => {
  collection?.units.set(text(row["unit"]), { kind, name: names.map(String).join("."), object });
  return object;
};

const rowSecurity = (
  rows: readonly Row[],
  collection: Collection | undefined,
): Effect.Effect<void, RefusalError> => {
  for (const row of rows.filter((row) => row["rowSecurity"] === true)) {
    const flags = [
      row["rlsEnabled"] === true ? "enabled" : undefined,
      row["rlsForced"] === true ? "forced" : undefined,
    ].filter((flag) => flag !== undefined);
    if (collection === undefined) {
      return Effect.fail(unsupported("row-level security", row["schema"], row["name"]));
    } else {
      collection.refusals.push({
        category: "unmanaged",
        kind: "row-level security",
        name: `${text(row["schema"])}.${text(row["name"])}`,
        suffix: flags.join(", "),
      });
    }
  }
  return Effect.void;
};

/** Refuses the unsupported live objects, and returns the models of the functions. */
const refuseUnsupported = (
  rows: Rows,
  collection: Collection | undefined,
): Effect.Effect<DatabaseFunction[], RefusalError> =>
  Effect.gen(function* () {
    for (const row of rows.relations) {
      const kind = text(row["kind"]);
      // Collecting, the index of a constraint is part of its table, which is checked itself.
      if (
        (kind === "S" && row["identitySequence"] === true) ||
        (collection !== undefined && row["constraintIndex"] === true)
      ) {
        continue;
      }
      yield* attempt(collection, row, () => {
        if (!["r", "p", "f", "v", "m", "i", "I", "S", "c"].includes(kind)) {
          return Effect.fail(
            unsupported(
              relationKinds[kind] ?? `relation of kind ${kind}`,
              row["schema"],
              row["name"],
            ),
          );
        }
        if (row["persistence"] !== "p" && !(kind === "S" && row["persistence"] === "u")) {
          const noun = kind === "S" ? "sequence" : "table";
          return Effect.fail(
            unsupported(
              row["persistence"] === "u" ? `unlogged ${noun}` : `temporary ${noun}`,
              row["schema"],
              row["name"],
            ),
          );
        }
        if (row["inheritsOther"] === true) {
          return Effect.fail(unsupported("inheritance", row["schema"], row["name"]));
        }
        return Effect.void;
      });
    }
    for (const row of rows.triggers) {
      yield* attempt(collection, row, () => checkTrigger(row));
    }
    for (const [kind, list] of [
      ["rule", rows.rules],
      ["policy", rows.policies],
    ] as const) {
      for (const row of list) {
        yield* attempt(
          collection,
          undefined,
          () => Effect.fail(unsupported(kind, row["schema"], row["table"], row["name"])),
          "unmanaged",
        );
      }
    }
    yield* rowSecurity(rows.relations, collection);
    // Before types, so that a function using a user type is the object named.
    const functions: DatabaseFunction[] = [];
    for (const row of rows.functions) {
      const model = yield* attempt(collection, row, () => refusableWithComment(functionModel)(row));
      if (model !== undefined) {
        functions.push(
          unitOf(collection, row, "function", withOwner(row, model), row["schema"], row["name"]),
        );
      }
    }
    for (const row of rows.enums.filter((row) => row["extension"] !== null)) {
      yield* attempt(collection, row, () =>
        Effect.fail(
          refused(
            "type",
            `is owned by extension ${text(row["extension"])}`,
            row["schema"],
            row["name"],
          ),
        ),
      );
    }
    for (const row of rows.types) {
      yield* attempt(collection, row, () =>
        Effect.fail(unsupported("type", row["schema"], row["name"])),
      );
    }
    return functions;
  });

// ---------------------------------------------------------------------------
// Triggers (ADR 0027 Decision 5).

const firingStates: Readonly<Record<string, string>> = {
  A: "always-enabled trigger",
  D: "disabled trigger",
  R: "replica trigger",
};

const checkTrigger = (row: Row): Effect.Effect<void, RefusalError> => {
  const label = [row["schema"], row["table"], row["name"]] as const;
  const state = firingStates[text(row["enabled"])];
  if (state !== undefined) {
    return Effect.fail(unsupported(state, ...label));
  }
  if (!["f", "p", "r", "v"].includes(text(row["tableKind"]))) {
    return Effect.fail(
      unsupported(`trigger on relation of kind ${text(row["tableKind"])}`, ...label),
    );
  }
  if (row["functionExtension"] !== null) {
    return Effect.fail(
      refused(
        "trigger",
        `calls function ${text(row["functionSchema"])}.${text(row["functionName"])} owned by extension ${text(row["functionExtension"])}`,
        ...label,
      ),
    );
  }
  return Effect.void;
};

/** The bits of `pg_trigger.tgtype`. */
const triggerType = {
  before: 2,
  delete: 8,
  insert: 4,
  insteadOf: 64,
  row: 1,
  truncate: 32,
  update: 16,
} as const;

/** The model of a live trigger in the shape of `canonicalDatabaseSchema`. */
/**
 * The model of a live statistics object (ADR 0061 Decision 14.2) as replay holds it: the columns
 * in the order of `stxkeys`, the expressions as presence only (the count read from the deparsed
 * definition; `extract` restores them), the kinds when they are not all the default ones, the
 * target when it is not the default. Statistics on a table the model lacks are refused.
 */
const statisticsModel = (row: Row): Effect.Effect<DatabaseStatistics, RefusalError> =>
  Effect.gen(function* () {
    const refuse = () => unsupported("statistics", row["schema"], row["name"]);
    if (row["managed"] !== true || !["m", "p", "r"].includes(text(row["tableKind"]))) {
      return yield* refuse();
    }
    const statements = yield* dialect.parse(text(row["definition"])).pipe(Effect.mapError(refuse));
    const statement = statements[0];
    if (statements.length !== 1 || statement?._tag !== "CreateStatistics") {
      return yield* refuse();
    }
    const columns = strings(row["columns"]);
    const expressions = statement.terms.length - columns.length;
    if (expressions < 0 || columns.length !== Number(row["columnCount"])) {
      return yield* refuse();
    }
    // `stxkind` lists `e` for expressions: the kinds the statement names are the other letters.
    const kinds = (
      [
        ["d", "ndistinct"],
        ["f", "dependencies"],
        ["m", "mcv"],
      ] as const
    )
      .filter(([letter]) => text(row["kinds"]).includes(letter))
      .map(([, kind]) => kind);
    const name = text(row["name"]);
    const target = row["target"];
    return {
      ...commentOf(row),
      definition: {
        ...(columns.length === 0 ? {} : { columns }),
        ...(expressions === 0
          ? {}
          : { expressions: Array.from({ length: expressions }, () => null) }),
        ...(kinds.length === 0 || kinds.length === 3 ? {} : { "postgresql:kinds": kinds }),
        ...(typeof target === "number" && target >= 0
          ? { "postgresql:statisticsTarget": target }
          : {}),
      },
      identity: { name, schema: text(row["schema"]) },
      name,
      target: { name: text(row["table"]), schema: text(row["tableSchema"]) },
    };
  });

/** The options of a live wrapper, server or user mapping, in their stored order. */
const foreignOptions = (row: Row): Pick<DatabaseForeignData, "options"> =>
  Array.isArray(row["options"]) && row["options"].length > 0
    ? {
        options: (row["options"] as readonly { name: string; value: string }[]).map(
          ({ name, value }) => ({ name, value }),
        ),
      }
    : {};

/** The model of a live user wrapper or server (ADR 0073 Decisions 2.1 and 8), without its owner. */
const foreignDataModel = (kind: "foreignDataWrapper" | "server", row: Row): DatabaseForeignData => {
  const named = (key: string, value: string) => {
    const found = reference(row[key]);
    return found === undefined ? {} : { [value]: found };
  };
  return {
    ...commentOf(row),
    definition:
      kind === "foreignDataWrapper"
        ? {
            ...named("handler", "postgresql:handler"),
            ...named("validator", "postgresql:validator"),
          }
        : {
            "postgresql:wrapper": { name: text(row["wrapper"]) },
            ...(row["type"] === null ? {} : { "postgresql:type": text(row["type"]) }),
            ...(row["version"] === null ? {} : { "postgresql:version": text(row["version"]) }),
          },
    kind,
    name: text(row["name"]),
    ...foreignOptions(row),
  };
};

/** The model of a live user mapping; the role of the connection is `CURRENT_USER`, as replay holds it. */
const userMappingModel = (row: Row): DatabaseForeignData => ({
  definition: {},
  kind: "userMapping",
  ...foreignOptions(row),
  role: text(row["role"]),
  server: text(row["server"]),
});

/**
 * The model of a live publication (ADR 0073 Decisions 2.1 and 11), in the shape of
 * `canonicalDatabaseSchema` without its owner: a row filter is presence only and a column list is
 * sorted.
 */
const publicationModel = (row: Row): DatabasePublication => {
  const name = text(row["name"]);
  const members: {
    readonly columns?: readonly string[];
    readonly name: string;
    readonly schema: string;
    readonly where?: true;
  }[] = [];
  for (const member of (row["tables"] ?? []) as readonly {
    readonly columns: readonly string[] | null;
    readonly name: string;
    readonly schema: string;
    readonly where: string | null;
  }[]) {
    members.push({
      // A row filter is presence only, as an index predicate is: `extract` reads its text.
      ...(member.columns === null
        ? {}
        : { columns: [...member.columns].toSorted(compareCodePoints) }),
      name: member.name,
      schema: member.schema,
      ...(member.where === null ? {} : { where: true }),
    });
  }
  const publish = (["insert", "update", "delete", "truncate"] as const).filter(
    (action) => row[action] === true,
  );
  const schemas = ((row["schemas"] ?? []) as readonly string[]).toSorted(compareCodePoints);
  return {
    ...commentOf(row),
    definition: {
      ...(row["allTables"] === true ? { "postgresql:allTables": true } : {}),
      ...(row["generatedColumns"] === "s" ? { "postgresql:generatedColumns": "stored" } : {}),
      ...(publish.length === 4 ? {} : { "postgresql:publish": publish }),
      ...(schemas.length === 0 ? {} : { "postgresql:schemas": schemas }),
      ...(members.length === 0
        ? {}
        : {
            "postgresql:tables": members.toSorted((left, right) =>
              compareCodePoints(
                identityKey({ name: left.name, schema: left.schema }),
                identityKey({ name: right.name, schema: right.schema }),
              ),
            ),
          }),
      ...(row["viaRoot"] === true ? { "postgresql:viaRoot": true } : {}),
    },
    name,
  };
};

/** The `synchronous_commit` value the model holds for the text the catalog keeps. */
const synchronousCommitOf = (value: string): string => {
  const written = lowercaseAscii(value);
  return ["true", "yes", "1"].includes(written)
    ? "on"
    : ["false", "no", "0"].includes(written)
      ? "off"
      : written;
};

/**
 * The model of a live subscription (ADR 0073 Decisions 2.1 and 12), in the shape of
 * `canonicalDatabaseSchema` without its owner: defaults are absent. A role that cannot read
 * the connection string (superusers only) cannot model the subscription: refused.
 */
const subscriptionModel = (row: Row): Effect.Effect<DatabaseSubscription, RefusalError> => {
  const name = text(row["name"]);
  if (typeof row["connection"] !== "string") {
    return Effect.fail(
      refused("subscription", "(its connection string is readable by superusers only)", name),
    );
  }
  const streaming = row["streaming"] === "t" ? "on" : row["streaming"] === "p" ? "parallel" : "off";
  const slot = row["slotName"] === null ? null : text(row["slotName"]);
  const commit = synchronousCommitOf(text(row["synchronousCommit"]));
  return Effect.succeed({
    ...commentOf(row),
    definition: {
      ...(row["binary"] === true ? { "postgresql:binary": true } : {}),
      "postgresql:connection": row["connection"],
      ...(row["disableOnError"] === true ? { "postgresql:disableOnError": true } : {}),
      ...(row["enabled"] === true ? {} : { "postgresql:enabled": false }),
      ...(row["failover"] === true ? { "postgresql:failover": true } : {}),
      ...(row["origin"] === "none" ? { "postgresql:origin": "none" } : {}),
      ...(row["passwordRequired"] === true ? {} : { "postgresql:passwordRequired": false }),
      "postgresql:publications": [...(row["publications"] as readonly string[])],
      ...(row["runAsOwner"] === true ? { "postgresql:runAsOwner": true } : {}),
      ...(slot === name ? {} : { "postgresql:slotName": slot }),
      ...(streaming === "parallel" ? {} : { "postgresql:streaming": streaming }),
      ...(commit === "off" ? {} : { "postgresql:synchronousCommit": commit }),
      ...(row["twoPhase"] === "d" ? {} : { "postgresql:twoPhase": true }),
    },
    name,
  });
};

/** The model of a live user access method (ADR 0073 Decision 2.1): its kind and handler function. */
const accessMethodModel = (row: Row): DatabaseAccessMethod => {
  const { name, schema } = row["handler"] as { name: string; schema: string };
  return {
    definition: { "postgresql:handler": { name, schema } },
    kind: row["kind"] === "index" ? "index" : "table",
    name: text(row["name"]),
  };
};

/** The model of a live user conversion (ADR 0073 Decision 2.1): its encodings, function and default flag. */
const conversionModel = (row: Row): DatabaseConversion => {
  const { name, schema } = row["function"] as { name: string; schema: string };
  return {
    ...commentOf(row),
    definition: {
      "postgresql:for": text(row["source"]),
      "postgresql:function": { name, schema },
      "postgresql:to": text(row["destination"]),
      ...(row["default"] === true ? { "postgresql:default": true } : {}),
    },
    identity: { name: text(row["name"]), schema: text(row["schema"]) },
    name: text(row["name"]),
  };
};

type Reference = { readonly name: string; readonly schema: string };

const reference = (value: unknown): Reference | undefined => {
  const found = value as Reference | null;
  return found === null || found === undefined
    ? undefined
    : { name: found.name, schema: found.schema };
};

/**
 * The options of a live dictionary (`pg_ts_dict.dictinitoption`): `name = 'value'` pairs separated by
 * a comma, a quote doubled and a backslash escaped, as `serialize_deflist` writes them. PostgreSQL
 * keeps every value as text, so a number written without quotes reads back as a string.
 */
const dictionaryOptions = (value: unknown): readonly { name: string; value: string }[] => {
  if (typeof value !== "string") {
    return [];
  }
  const options: { name: string; value: string }[] = [];
  const pattern = /\s*([^\s=,]+)\s*=\s*'((?:[^'\\]|''|\\.)*)'\s*(?:,|$)/y;
  for (let match = pattern.exec(value); match !== null; match = pattern.exec(value)) {
    options.push({
      name: match[1]!,
      value: match[2]!.replaceAll("''", "'").replaceAll(/\\(.)/g, "$1"),
    });
  }
  return options;
};

/** The model of a live user text search object of `kind` (ADR 0073 Decisions 2.1 and 7). */
const textSearchModel = (
  kind: "configuration" | "dictionary" | "parser" | "template",
  row: Row,
): DatabaseTextSearchObject => {
  const named = (key: string, value: string | undefined) => {
    const found = reference(row[key]);
    return found === undefined || value === undefined ? {} : { [value]: found };
  };
  const options = dictionaryOptions(row["options"]);
  const definition: Record<string, SchemaValue> =
    kind === "parser"
      ? {
          ...named("start", "postgresql:start"),
          ...named("gettoken", "postgresql:gettoken"),
          ...named("end", "postgresql:end"),
          ...named("lextypes", "postgresql:lextypes"),
          ...named("headline", "postgresql:headline"),
        }
      : kind === "template"
        ? { ...named("init", "postgresql:init"), ...named("lexize", "postgresql:lexize") }
        : kind === "dictionary"
          ? {
              ...named("template", "postgresql:template"),
              ...(options.length ? { "postgresql:options": options } : {}),
            }
          : {
              ...named("parser", "postgresql:parser"),
              ...(Array.isArray(row["mappings"]) && row["mappings"].length
                ? { "postgresql:mappings": row["mappings"] as SchemaValue }
                : {}),
            };
  return {
    ...commentOf(row),
    definition,
    identity: { name: text(row["name"]), schema: text(row["schema"]) },
    kind,
  };
};

/**
 * The model of a live user operator (ADR 0073 Decision 2.1): the operand types, and the function,
 * links, estimators and flags that are set; a shell has no function. `undefined` for an operand
 * type outside the model.
 */
const liveOperatorModel = (row: Row): DatabaseOperator | undefined => {
  const operand = (side: "left" | "right") =>
    row[side] === null
      ? null
      : liveType(
          text(row[side]),
          0,
          row[`${side}ExtensionType`],
          row[`${side}EnumType`],
          row[`${side}DomainType`],
          row[`${side}CompositeType`],
        );
  const left = operand("left");
  const right = operand("right");
  if (left === undefined || right === undefined || right === null) {
    return undefined;
  }
  const reference = (key: string, value: string) => {
    const found = row[key] as { name: string; schema: string } | null;
    return found === null ? {} : { [value]: { name: found.name, schema: found.schema } };
  };
  return {
    ...commentOf(row),
    definition: {
      ...reference("function", "postgresql:function"),
      ...reference("commutator", "postgresql:commutator"),
      ...reference("negator", "postgresql:negator"),
      ...reference("restrict", "postgresql:restrict"),
      ...reference("join", "postgresql:join"),
      ...(row["hashes"] === true ? { "postgresql:hashes": true } : {}),
      ...(row["merges"] === true ? { "postgresql:merges": true } : {}),
    },
    identity: { name: text(row["name"]), schema: text(row["schema"]) },
    ...(left === null ? {} : { left: left as unknown as SchemaValue }),
    right: right as unknown as SchemaValue,
  };
};

/** The members of a live family or class, sorted as the model keeps them; `undefined` for a type outside the model. */
const liveMembers = (value: unknown): { readonly [key: string]: SchemaValue } | undefined => {
  const found = value as {
    functions: readonly Record<string, any>[] | null;
    operators: readonly Record<string, any>[] | null;
  };
  const type = (item: any) =>
    item === null
      ? undefined
      : (liveType(
          text(item.type),
          0,
          item.extensionType,
          item.enumType,
          item.domainType,
          item.compositeType,
        ) as unknown as SchemaValue | undefined);
  let missing = false;
  const typed = (item: any) => {
    const result = type(item);
    missing ||= item !== null && result === undefined;
    return result;
  };
  const byNumber = (number: (member: any) => number) => (left: any, right: any) =>
    number(left) - number(right) ||
    compareCodePoints(JSON.stringify(left.left ?? null), JSON.stringify(right.left ?? null)) ||
    compareCodePoints(JSON.stringify(left.right ?? null), JSON.stringify(right.right ?? null));
  const operators = (found.operators ?? [])
    .map((item) => ({
      left: typed(item["left"]),
      operator: { name: text(item["operator"].name), schema: text(item["operator"].schema) },
      ...(item["orderFamily"] === null
        ? {}
        : {
            orderFamily: {
              name: text(item["orderFamily"].name),
              schema: text(item["orderFamily"].schema),
            },
          }),
      right: typed(item["right"]),
      strategy: Number(item["strategy"]),
    }))
    .toSorted(byNumber((member) => member.strategy));
  const functions = (found.functions ?? [])
    .map((item) => ({
      function: {
        arguments: (item["function"].arguments as readonly any[]).map(typed),
        name: text(item["function"].name),
        schema: text(item["function"].schema),
      },
      ...(item["left"] === null ? {} : { left: typed(item["left"]), right: typed(item["right"]) }),
      support: Number(item["support"]),
    }))
    .toSorted(byNumber((member) => member.support));
  return missing
    ? undefined
    : ({
        ...(operators.length ? { "postgresql:operators": operators } : {}),
        ...(functions.length ? { "postgresql:functions": functions } : {}),
      } as unknown as { readonly [key: string]: SchemaValue });
};

/**
 * The model of a live user operator family or class (ADR 0073 Decision 4): a family with the
 * members of no class, each class with the type, default flag, storage type and members it owns.
 * The owner is added by the caller. `undefined` for a type outside the model.
 */
const liveClassModel = (row: Row): DatabaseOperatorClass | undefined => {
  const members = liveMembers(row["members"]);
  const type = row["type"] as Record<string, unknown>;
  const input = liveType(
    text(type["type"]),
    0,
    type["extensionType"],
    type["enumType"],
    type["domainType"],
    type["compositeType"],
  );
  const storage = row["storage"] as Record<string, unknown> | null;
  const key =
    storage === null
      ? undefined
      : liveType(
          text(storage["type"]),
          0,
          storage["extensionType"],
          storage["enumType"],
          storage["domainType"],
          storage["compositeType"],
        );
  if (members === undefined || input === undefined || (storage !== null && key === undefined)) {
    return undefined;
  }
  return {
    ...commentOf(row),
    definition: {
      ...members,
      "postgresql:type": input as unknown as SchemaValue,
      ...(row["default"] === true ? { "postgresql:default": true } : {}),
      ...(key === undefined ? {} : { "postgresql:storage": key as unknown as SchemaValue }),
    },
    identity: { name: text(row["name"]), schema: text(row["schema"]) },
  };
};

/**
 * The model of a live user cast (ADR 0073 Decision 2.1): the two types, the function with its input
 * argument types for `WITH FUNCTION`, otherwise the method, and the context unless explicit.
 * `undefined` for a type outside the model.
 */
const castModel = (row: Row): DatabaseCast | undefined => {
  const side = (name: "source" | "target") =>
    liveType(
      text(row[name]),
      0,
      row[`${name}ExtensionType`],
      row[`${name}EnumType`],
      row[`${name}DomainType`],
      row[`${name}CompositeType`],
    );
  const source = side("source");
  const target = side("target");
  const found = row["function"] as {
    arguments: readonly Record<string, unknown>[];
    name: string;
    schema: string;
  } | null;
  const argumentTypes = (found?.arguments ?? []).map((argument) =>
    liveType(
      text(argument["type"]),
      0,
      argument["extensionType"],
      argument["enumType"],
      argument["domainType"],
      argument["compositeType"],
    ),
  );
  if (source === undefined || target === undefined || argumentTypes.includes(undefined)) {
    return undefined;
  }
  return {
    ...commentOf(row),
    definition: {
      ...(found === null
        ? { "postgresql:method": row["method"] === "i" ? "inout" : "binary" }
        : {
            "postgresql:function": {
              arguments: argumentTypes as unknown as SchemaValue[],
              name: found.name,
              schema: found.schema,
            },
          }),
      ...(row["context"] === "a"
        ? { "postgresql:context": "assignment" }
        : row["context"] === "i"
          ? { "postgresql:context": "implicit" }
          : {}),
    },
    source: source as unknown as SchemaValue,
    target: target as unknown as SchemaValue,
  };
};

/** The model of a live user transform (ADR 0073 Decision 2.1): its type, language and the functions it names. */
const transformModel = (row: Row): DatabaseTransform | undefined => {
  const type = liveType(text(row["type"]), 0, row["extensionType"], row["enumType"]);
  if (type === undefined) {
    return undefined;
  }
  const reference = (value: unknown) => {
    const { name, schema } = value as { name: string; schema: string };
    return { name, schema };
  };
  return {
    ...commentOf(row),
    definition: {
      ...(row["fromSql"] === null ? {} : { "postgresql:fromSql": reference(row["fromSql"]) }),
      ...(row["toSql"] === null ? {} : { "postgresql:toSql": reference(row["toSql"]) }),
    },
    language: text(row["language"]),
    type: type as unknown as SchemaValue,
  } as DatabaseTransform;
};

/** The model of a live user language (ADR 0073 Decision 2.1): its functions and `postgresql:trusted` when true. */
const languageModel = (row: Row): DatabaseLanguage => {
  const reference = (value: unknown) => {
    const { name, schema } = value as { name: string; schema: string };
    return { name, schema };
  };
  const name = text(row["name"]);
  return {
    ...commentOf(row),
    definition: {
      "postgresql:handler": reference(row["handler"]),
      ...(row["inline"] === null ? {} : { "postgresql:inline": reference(row["inline"]) }),
      ...(row["validator"] === null ? {} : { "postgresql:validator": reference(row["validator"]) }),
      ...(row["trusted"] === true ? { "postgresql:trusted": true } : {}),
    },
    name,
  };
};

const triggerModel = (row: Row): DatabaseTrigger => {
  const schema = text(row["schema"]);
  const name = text(row["name"]);
  const type = Number(row["type"]);
  const has = (bit: number) => (type & bit) !== 0;
  const columns = strings(row["columns"]);
  // Every argument ends with a NUL.
  const args = Buffer.from(text(row["arguments"]), "hex").toString("utf8").split("\0").slice(0, -1);
  return {
    definition: {
      events: (["insert", "delete", "update", "truncate"] as const).filter((event) =>
        has(triggerType[event]),
      ),
      timing: has(triggerType.insteadOf)
        ? "instead of"
        : has(triggerType.before)
          ? "before"
          : "after",
      ...(columns.length ? { columns } : {}),
      ...(has(triggerType.row) ? { level: "row" } : {}),
      // Presence only: the catalog deparses the condition in its own spelling.
      ...(row["hasWhen"] === true ? { when: true } : {}),
      ...(row["oldTable"] === null ? {} : { oldTable: text(row["oldTable"]) }),
      ...(row["newTable"] === null ? {} : { newTable: text(row["newTable"]) }),
      function: { name: text(row["functionName"]), schema: text(row["functionSchema"]) },
      ...(args.length ? { arguments: args } : {}),
      ...(row["isConstraint"] === true
        ? {
            constraint: {
              ...(row["deferrable"] === true ? { deferrable: true } : {}),
              ...(row["deferred"] === true ? { initiallyDeferred: true } : {}),
              ...(row["fromTable"] === null
                ? {}
                : { from: { name: text(row["fromTable"]), schema: text(row["fromSchema"]) } }),
            },
          }
        : {}),
      ...(strings(row["dependsOn"]).length
        ? { "postgresql:dependsOn": strings(row["dependsOn"]) }
        : {}),
      // A clone from a partitioned table's trigger (ADR 0056 Decision 5.8).
      ...(row["onPartition"] === true ? { inherited: true } : {}),
    },
    identity: { name, schema },
    name,
    scope: "target",
    target: { name: text(row["table"]), schema },
  };
};

// ---------------------------------------------------------------------------
// The canonical model.

const tableKey = (row: Row, name = "table"): string =>
  JSON.stringify([text(row["schema"]), text(row[name])]);

/** The results of `map` by table, without the dropped rows, for which it returns `undefined`. */
const groupBy = <A, E>(
  rows: readonly Row[],
  map: (row: Row) => Effect.Effect<A | undefined, E>,
): Effect.Effect<Map<string, A[]>, E> =>
  Effect.gen(function* () {
    const groups = new Map<string, A[]>();
    for (const row of rows) {
      const key = tableKey(row);
      const item = yield* map(row);
      if (item !== undefined) {
        groups.set(key, [...(groups.get(key) ?? []), item]);
      }
    }
    return groups;
  });

/** What a materialized view has besides its row: column properties and indexes. */
interface MaterializedExtras {
  readonly columnProperties: readonly (readonly [string, readonly Constraint[]])[];
  readonly indexes: readonly DatabaseIndex[];
}

/**
 * The `options` of a view row: for a materialized view, the mark and the keys of ADR 0061
 * Decision 5 (Keys), each absent at PostgreSQL's default; else its reloptions and column defaults.
 */
const viewOptions = (
  row: Row,
  defaults: readonly string[] | undefined,
  extras: MaterializedExtras,
): { readonly options?: { readonly [key: string]: SchemaValue } } => {
  if (row["kind"] === "m") {
    const parameters = [
      ...strings(row["reloptions"]),
      ...strings(row["toastOptions"]).map((option) => `toast.${option}`),
    ].toSorted(compareCodePoints);
    const extensions = strings(row["viewExtensions"]);
    return {
      options: {
        "postgresql:materialized": true,
        ...(typeof row["viewMethod"] === "string" && row["viewMethod"] !== "heap"
          ? { "postgresql:accessMethod": row["viewMethod"] }
          : {}),
        ...(parameters.length === 0 ? {} : { "postgresql:parameters": parameters }),
        ...tablespaceOptions(row),
        ...(typeof row["viewClustered"] === "string"
          ? { "postgresql:clusterOn": row["viewClustered"] }
          : {}),
        ...(extensions.length === 0 ? {} : { "postgresql:dependsOn": extensions }),
        ...(extras.columnProperties.length === 0
          ? {}
          : {
              "postgresql:columnProperties": Object.fromEntries(
                extras.columnProperties,
              ) as unknown as SchemaValue,
            }),
        ...(extras.indexes.length === 0
          ? {}
          : { "postgresql:indexes": extras.indexes as unknown as SchemaValue }),
      },
    };
  }
  const options: { [key: string]: SchemaValue } = {
    ...viewReloptions(strings(row["reloptions"])),
    ...(defaults === undefined
      ? {}
      : {
          [columnDefaultsKey]: Object.fromEntries(
            defaults.map((name) => [name, { kind: "Default", properties: {} }]),
          ),
        }),
  };
  return Object.keys(options).length === 0 ? {} : { options };
};

const namespaceModel = (name: string): DatabaseNamespace => ({
  identity: { name },
  name,
  options: name === "public" ? { "postgresql:predefined": true } : {},
});

const ownerKinds: Readonly<Record<string, string>> = {
  f: "a foreign table column",
  m: "a view column",
  v: "a view column",
};

const sequenceModel = (row: Row): Effect.Effect<DatabaseSequence, RefusalError> => {
  const schema = text(row["schema"]);
  const name = text(row["name"]);
  const dataType = parseFormatType(text(row["type"]), 0);
  if (dataType === undefined || !Object.hasOwn(integerLimits, dataType.name)) {
    return Effect.fail(unsupported("sequence", schema, name));
  }
  if (row["ownerColumn"] !== null && row["ownerKind"] !== "r" && row["ownerKind"] !== "p") {
    return Effect.fail(
      refused(
        "sequence",
        `owned by ${ownerKinds[text(row["ownerKind"])] ?? "a column of another relation"}`,
        schema,
        name,
      ),
    );
  }
  return Effect.succeed({
    definition: {
      dataType: dataType.name,
      ...sequenceValues(row, dataType),
      ...(row["unlogged"] === true ? { unlogged: true } : {}),
    },
    identity: { name, schema },
    name,
    ...(row["ownerColumn"] === null
      ? {}
      : {
          owner: {
            column: text(row["ownerColumn"]),
            table: { name: text(row["ownerTable"]), schema: text(row["ownerSchema"]) },
          },
        }),
  });
};

/** An index named by its schema and name. */
export interface IndexName {
  readonly name: string;
  readonly schema: string;
}

export interface InspectOptions {
  /** Invalid indexes that are not refused: the targets of an unfinished step (ADR 0030). */
  readonly exemptInvalidIndexes?: readonly IndexName[];
  /** Partitions pending detach that are not refused: that of an unfinished step. */
  readonly exemptPendingDetaches?: readonly IndexName[];
}

/**
 * Refuses each row whose object is not exempt, by name: "<kind> <schema.name> <suffix>".
 */
const refuseByName = (
  kind: "index" | "partition",
  rows: readonly Row[],
  exempt: readonly IndexName[],
  collection: Collection | undefined,
  suffixOf: (row: Row) => string,
): Effect.Effect<void, RefusalError> =>
  Effect.gen(function* () {
    for (const row of rows) {
      if (exempt.some(({ name, schema }) => row["schema"] === schema && row["name"] === name)) {
        continue;
      }
      yield* attempt(collection, row, () => {
        const object = `${text(row["schema"])}.${text(row["name"])}`;
        const suffix = suffixOf(row);
        return Effect.fail(
          new RefusalError({ kind, message: `${kind} ${object} ${suffix}`, object, suffix }),
        );
      });
    }
  });

/** Why an invalid index is refused (ADR 0030 Decision 6). */
const invalidIndexSuffix = () =>
  "is invalid (a failed or interrupted concurrent build or drop): drop it with DROP INDEX CONCURRENTLY, or rebuild it with REINDEX INDEX CONCURRENTLY";

/** Why a partition pending detach is refused (planner decision Y7). */
const pendingDetachSuffix = (row: Row) => {
  const [schema, name, parentSchema, parent] = [
    text(row["schema"]),
    text(row["name"]),
    text(row["parentSchema"]),
    text(row["parent"]),
  ];
  const finalize = `ALTER TABLE ${quoteIdent(parentSchema)}.${quoteIdent(parent)} DETACH PARTITION ${quoteIdent(schema)}.${quoteIdent(name)} FINALIZE`;
  return `of ${parentSchema}.${parent} is pending detach (an interrupted DETACH PARTITION ... CONCURRENTLY): run ${finalize}`;
};

const buildModel = (
  rows: Rows,
  options: InspectOptions,
  collection?: Collection,
): Effect.Effect<DatabaseSchema, RefusalError> =>
  Effect.gen(function* () {
    yield* refuseByName(
      "index",
      rows.invalidIndexes,
      options.exemptInvalidIndexes ?? [],
      collection,
      invalidIndexSuffix,
    );
    yield* refuseByName(
      "partition",
      rows.pendingDetaches,
      options.exemptPendingDetaches ?? [],
      collection,
      pendingDetachSuffix,
    );
    const functions = (yield* refuseUnsupported(rows, collection)).toSorted((left, right) =>
      compareCodePoints(functionKey(left), functionKey(right)),
    );
    const sequences: DatabaseSequence[] = [];
    for (const row of rows.sequences) {
      const model = yield* attempt(collection, row, () => refusableWithComment(sequenceModel)(row));
      if (model !== undefined) {
        sequences.push(
          unitOf(collection, row, "sequence", withOwner(row, model), row["schema"], row["name"]),
        );
      }
    }
    // Of every sequence: a default reading a dropped one makes its table a dependent.
    const sequenceKeys = new Set(
      rows.sequences.map((row) => sequenceKey(row["schema"], row["name"])),
    );
    for (const row of rows.columns) {
      yield* attempt(collection, row, () => checkDefault(row, sequenceKeys));
    }
    const columns = yield* groupBy(rows.columns, (row) =>
      attempt(collection, row, () => refusableWithComment(columnModel)(row)),
    );
    const constraints = yield* groupBy(rows.constraints, (row) =>
      attempt(collection, row, () => refusableWithComment(constraintModel)(row)),
    );
    const indexes = yield* groupBy(rows.indexes, (row) =>
      Effect.map(
        attempt(collection, row, () => refusableWithComment(indexModel)(row)),
        (model) =>
          model === undefined
            ? undefined
            : unitOf(collection, row, "index", model, row["schema"], row["name"]),
      ),
    );
    for (const row of rows.unrepresentedComments) {
      yield* attempt(collection, undefined, () => Effect.fail(refuseComment(row)));
    }
    const byIdentity = (left: Row, right: Row) =>
      compareCodePoints(text(left["schema"]), text(right["schema"])) ||
      compareCodePoints(text(left["name"]), text(right["name"]));
    const relations = rows.relations.toSorted(byIdentity);
    // ADR 0056 Decision 5.11: the key of a partitioned table and the link of a partition.
    const partitioning = new Map<string, Record<string, SchemaValue>>();
    for (const row of relations.filter((item) => ["f", "p", "r"].includes(text(item["kind"])))) {
      const options: Record<string, SchemaValue> = {};
      if (row["kind"] === "p") {
        const key = yield* attempt(collection, row, () => partitionKeyModel(row));
        if (key !== undefined) {
          options["postgresql:partitionBy"] = key;
        }
      }
      if (row["partitionParent"] !== null) {
        const link = yield* attempt(collection, row, () => partitionOfModel(row));
        if (link !== undefined) {
          options["postgresql:partitionOf"] = link;
        }
      }
      partitioning.set(tableKey(row, "name"), options);
    }
    const named = relations
      .filter((row) => ["f", "p", "r"].includes(text(row["kind"])) && !isOmitted(collection, row))
      .map((row): DatabaseTable => {
        const key = tableKey(row, "name");
        const name = text(row["name"]);
        const tableIndexes = (indexes.get(key) ?? []).toSorted((left, right) =>
          compareCodePoints(left.name, right.name),
        );
        const table: DatabaseTable = {
          ...commentOf(row),
          columns: columns.get(key) ?? [],
          constraints: (constraints.get(key) ?? []).toSorted((left, right) =>
            compareCodePoints(text(left.properties["name"]), text(right.properties["name"])),
          ),
          identity: { name, schema: text(row["schema"]) },
          ...(tableIndexes.length ? { indexes: tableIndexes } : {}),
          name,
          options: {
            ...(Array.isArray(row["parents"])
              ? {
                  "postgresql:inherits": row["parents"].map((parent) => ({
                    name: text(parent.name),
                    schema: text(parent.schema),
                  })),
                }
              : {}),
            ...partitioning.get(key),
            ...(typeof row["tableMethod"] === "string"
              ? { "postgresql:accessMethod": row["tableMethod"] }
              : {}),
            ...tablespaceOptions(row),
            ...(row["ofType"] === null
              ? {}
              : {
                  "postgresql:ofType": qualifiedEntry(row["ofType"]) as unknown as SchemaValue,
                }),
            ...(typeof row["foreignServer"] === "string"
              ? {
                  "postgresql:server": { name: row["foreignServer"] },
                  ...(Array.isArray(row["foreignOptions"]) && row["foreignOptions"].length > 0
                    ? { "postgresql:options": optionList(row["foreignOptions"]) }
                    : {}),
                }
              : {}),
          },
        };
        return unitOf(
          collection,
          row,
          "table",
          withOwner(row, table, "options"),
          row["schema"],
          name,
        );
      });
    const tables = parentsFirst(named);
    const viewColumnComments = yield* groupBy(rows.viewColumnComments, (row) =>
      Effect.succeed([text(row["name"]), text(row["comment"])] as const),
    );
    const viewColumnDefaults = yield* groupBy(rows.viewColumnDefaults, (row) =>
      Effect.succeed(text(row["name"])),
    );
    const viewColumnProperties = yield* groupBy(rows.viewColumnProperties, (row) => {
      const properties: Constraint[] = [];
      if (typeof row["columnStorage"] === "string") {
        properties.push({ kind: "Storage", properties: { storage: row["columnStorage"] } });
      }
      if (typeof row["compression"] === "string") {
        properties.push({ kind: "Compression", properties: { method: row["compression"] } });
      }
      if (typeof row["statistics"] === "number") {
        properties.push({ kind: "Statistics", properties: { target: row["statistics"] } });
      }
      if (Array.isArray(row["columnOptions"])) {
        properties.push({ kind: "Options", properties: { options: row["columnOptions"] } });
      }
      return Effect.succeed(
        properties.length === 0 ? undefined : ([text(row["name"]), properties] as const),
      );
    });
    const views = relations
      .filter((row) => (row["kind"] === "v" || row["kind"] === "m") && !isOmitted(collection, row))
      .map((row): DatabaseView => {
        const columnComments = viewColumnComments.get(tableKey(row, "name"));
        const view: DatabaseView = {
          ...commentOf(row),
          ...(columnComments === undefined
            ? {}
            : { columnComments: Object.fromEntries(columnComments) }),
          identity: { name: text(row["name"]), schema: text(row["schema"]) },
          name: text(row["name"]),
          ...viewOptions(row, viewColumnDefaults.get(tableKey(row, "name")), {
            columnProperties: viewColumnProperties.get(tableKey(row, "name")) ?? [],
            indexes: (indexes.get(tableKey(row, "name")) ?? []).toSorted((left, right) =>
              compareCodePoints(left.name, right.name),
            ),
          }),
          query: null,
        };
        const kind = row["kind"] === "m" ? "materialized view" : "view";
        return unitOf(
          collection,
          row,
          kind,
          withOwner(row, view, "options"),
          row["schema"],
          row["name"],
        );
      });
    const namespaces = rows.namespaces
      .toSorted((left, right) => compareCodePoints(text(left["name"]), text(right["name"])))
      .map(withComment((row) => withOwner(row, namespaceModel(text(row["name"])), "options")));
    sequences.sort(
      (left, right) =>
        compareCodePoints(left.identity.schema!, right.identity.schema!) ||
        compareCodePoints(left.name, right.name),
    );
    const triggers = rows.triggers
      .filter((row) => !isOmitted(collection, row))
      .map((row) => {
        const model = withComment(triggerModel)(row);
        return unitOf(collection, row, "trigger", model, row["schema"], row["table"], row["name"]);
      })
      .toSorted((left, right) => compareCodePoints(triggerKey(left), triggerKey(right)));
    const statistics: DatabaseStatistics[] = [];
    for (const row of rows.statistics.filter((row) => !isOmitted(collection, row))) {
      const model = yield* attempt(collection, row, () => statisticsModel(row));
      if (model !== undefined) {
        statistics.push(
          unitOf(collection, row, "statistics", withOwner(row, model), row["schema"], row["name"]),
        );
      }
    }
    statistics.sort((left, right) =>
      compareCodePoints(identityKey(left.identity), identityKey(right.identity)),
    );
    const accessMethods = rows.accessMethods
      .filter((row) => row["handler"] !== null && !isOmitted(collection, row))
      .map((row) =>
        unitOf(collection, row, "access method", withComment(accessMethodModel)(row), row["name"]),
      );
    const conversions = rows.conversions
      .filter((row) => row["function"] !== null && !isOmitted(collection, row))
      .map((row) =>
        unitOf(
          collection,
          row,
          "conversion",
          withOwner(row, conversionModel(row)),
          row["schema"],
          row["name"],
        ),
      );
    const textSearch = (
      [
        ["parser", rows.textSearchParsers],
        ["template", rows.textSearchTemplates],
        ["dictionary", rows.textSearchDictionaries],
        ["configuration", rows.textSearchConfigurations],
      ] as const
    ).flatMap(([kind, list]) =>
      list
        .filter((row) => !isOmitted(collection, row))
        .map((row) =>
          unitOf(
            collection,
            row,
            `text search ${kind}`,
            withOwner(row, textSearchModel(kind, row)),
            row["schema"],
            row["name"],
          ),
        ),
    );
    const foreignData: DatabaseForeignData[] = [
      ...rows.foreignDataWrappers
        .filter((row) => !isOmitted(collection, row))
        .map((row) =>
          unitOf(
            collection,
            row,
            "foreign data wrapper",
            withOwner(row, foreignDataModel("foreignDataWrapper", row)),
            row["name"],
          ),
        ),
      ...rows.foreignServers
        .filter((row) => !isOmitted(collection, row))
        .map((row) =>
          unitOf(
            collection,
            row,
            "server",
            withOwner(row, foreignDataModel("server", row)),
            row["name"],
          ),
        ),
    ];
    for (const row of rows.userMappings.filter((row) => !isOmitted(collection, row))) {
      const mapping = yield* attempt(collection, row, () =>
        row["visible"] === true
          ? Effect.succeed(userMappingModel(row))
          : Effect.fail(
              refused(
                "user mapping",
                "whose options the connected role cannot read",
                row["role"],
                row["server"],
              ),
            ),
      );
      if (mapping !== undefined) {
        foreignData.push(
          unitOf(collection, row, "user mapping", mapping, row["role"], row["server"]),
        );
      }
    }
    const publications = rows.publications
      .filter((row) => !isOmitted(collection, row))
      .map((row) =>
        unitOf(collection, row, "publication", withOwner(row, publicationModel(row)), row["name"]),
      );
    // The columns of a member are sorted and its row filter is presence only, as in a managed one.
    const publicationMembers: DatabasePublicationMember[] = rows.publicationMembers.map((row) => {
      const columns = row["columns"] as readonly string[] | null;
      return {
        definition: {
          ...(columns === null
            ? {}
            : { "postgresql:columns": [...columns].toSorted(compareCodePoints) }),
          ...(row["hasWhere"] === true ? { "postgresql:where": true } : {}),
        },
        publication: text(row["publication"]),
        table: { name: text(row["name"]), schema: text(row["schema"]) },
      };
    });
    publicationMembers.sort((left, right) =>
      compareCodePoints(publicationMemberKey(left), publicationMemberKey(right)),
    );
    const subscriptions: DatabaseSubscription[] = [];
    for (const row of rows.subscriptions) {
      const model = yield* attempt(collection, row, () => subscriptionModel(row));
      if (model !== undefined) {
        subscriptions.push(
          unitOf(collection, row, "subscription", withOwner(row, model), row["name"]),
        );
      }
    }
    const operators = rows.operators
      .filter((row) => !isOmitted(collection, row))
      .flatMap((row) => {
        const model = liveOperatorModel(row);
        return model === undefined
          ? []
          : [
              unitOf(
                collection,
                row,
                "operator",
                withOwner(row, model),
                row["schema"],
                `${text(row["name"])}(${row["left"] === null ? "NONE" : text(row["left"])}, ${text(row["right"])})`,
              ),
            ];
      });
    const liveClasses = rows.operatorClasses
      .filter((row) => !isOmitted(collection, row))
      .flatMap((row) => {
        const model = liveClassModel(row);
        return model === undefined
          ? []
          : [
              {
                class: unitOf(
                  collection,
                  row,
                  "operator class",
                  withOwner(row, model),
                  row["schema"],
                  `${text(row["name"])} USING ${text(row["method"])}`,
                ),
                family: row["family"] as { name: string; schema: string },
                method: text(row["method"]),
              },
            ];
      });
    const operatorFamilies = rows.operatorFamilies
      .filter((row) => !isOmitted(collection, row))
      .flatMap((row) => {
        const members = liveMembers(row["members"]);
        if (members === undefined) {
          return [];
        }
        const [schema, name, method] = [
          text(row["schema"]),
          text(row["name"]),
          text(row["method"]),
        ];
        const classes = liveClasses
          .filter(
            (item) =>
              item.method === method && item.family.name === name && item.family.schema === schema,
          )
          .map((item) => item.class)
          .toSorted((left, right) =>
            compareCodePoints(operatorClassKey(method, left), operatorClassKey(method, right)),
          );
        const family: DatabaseOperatorFamily = {
          ...(classes.length ? { classes } : {}),
          ...commentOf(row),
          definition: members,
          identity: { name, schema },
          method,
        };
        return [
          unitOf(
            collection,
            row,
            "operator family",
            withOwner(row, family),
            schema,
            `${name} USING ${method}`,
          ),
        ];
      })
      .toSorted((left, right) =>
        compareCodePoints(operatorFamilyKey(left), operatorFamilyKey(right)),
      );
    const casts = rows.casts
      .filter((row) => !isOmitted(collection, row))
      .flatMap((row) => {
        const model = castModel(row);
        return model === undefined
          ? []
          : [
              unitOf(
                collection,
                row,
                "cast",
                model,
                `cast from ${text(row["source"])} to ${text(row["target"])}`,
              ),
            ];
      });
    const transforms = rows.transforms
      .filter((row) => !isOmitted(collection, row))
      .flatMap((row) => {
        const model = transformModel(row);
        return model === undefined
          ? []
          : [
              unitOf(
                collection,
                row,
                "transform",
                model,
                `for ${text(row["type"])} language ${text(row["language"])}`,
              ),
            ];
      });
    const languages = rows.languages
      .filter((row) => row["handler"] !== null && !isOmitted(collection, row))
      .map((row) =>
        unitOf(collection, row, "language", withOwner(row, languageModel(row)), row["name"]),
      );
    const extensions = rows.extensions
      .map(extensionOfRow)
      .toSorted((left, right) => compareCodePoints(left.name, right.name));
    const enums = rows.enums
      .filter((row) => !isOmitted(collection, row))
      .toSorted((left, right) => compareCodePoints(tableKey(left, "name"), tableKey(right, "name")))
      .map((row) => {
        const model: DatabaseEnum = {
          ...commentOf(row),
          identity: { name: text(row["name"]), schema: text(row["schema"]) },
          name: text(row["name"]),
          values: strings(row["labels"]),
        };
        return unitOf(
          collection,
          row,
          "enum",
          withOwner(row, model, "options"),
          row["schema"],
          row["name"],
        );
      });
    const collations = rows.collations
      .filter((row) => !isOmitted(collection, row))
      .map((row) => {
        const model: DatabaseCollation = {
          ...commentOf(row),
          definition: {},
          identity: { name: text(row["name"]), schema: text(row["schema"]) },
          name: text(row["name"]),
        };
        // Replay records a collation's owner under `owner`.
        return unitOf(
          collection,
          row,
          "collation",
          withOwner(row, model, "definition", "owner"),
          row["schema"],
          row["name"],
        );
      })
      .toSorted(byModelIdentity);
    const domains: DatabaseDomain[] = [];
    for (const row of rows.domains.filter((row) => !isOmitted(collection, row))) {
      const model = yield* attempt(collection, row, () => domainModel(row));
      if (model !== undefined) {
        domains.push(
          unitOf(collection, row, "domain", withOwner(row, model), row["schema"], row["name"]),
        );
      }
    }
    domains.sort(byModelIdentity);
    const types: DatabaseType[] = [];
    for (const [kind, list, model] of [
      ["composite", rows.composites, compositeModel],
      ["range", rows.ranges, rangeModel],
    ] as const) {
      for (const row of list.filter((row) => !isOmitted(collection, row))) {
        const found = yield* attempt(collection, row, () => model(row));
        if (found !== undefined) {
          types.push(
            unitOf(
              collection,
              row,
              `${kind} type`,
              withOwner(row, found),
              row["schema"],
              row["name"],
            ),
          );
        }
      }
    }
    for (const row of rows.shells.filter((row) => !isOmitted(collection, row))) {
      const shell: DatabaseType = {
        ...commentOf(row),
        definition: {},
        identity: { name: text(row["name"]), schema: text(row["schema"]) },
        kind: "shell",
        name: text(row["name"]),
      };
      types.push(
        unitOf(collection, row, "shell type", withOwner(row, shell), row["schema"], row["name"]),
      );
    }
    types.sort(byModelIdentity);
    const securityLabels = yield* securityLabelModels(rows.securityLabels, {
      extensions: extensions.map(({ name }) => name),
      functionRows: rows.functions,
      names: {
        language: new Set(languages.map(({ name }) => name)),
        namespace: new Set(namespaces.map(({ name }) => name)),
        publication: new Set(publications.map(({ name }) => name)),
        subscription: new Set(subscriptions.map(({ name }) => name)),
      },
      relations: {
        domain: new Set(domains.map(({ identity }) => identityKey(identity))),
        enum: new Set(enums.map(({ identity }) => identityKey(identity))),
        sequence: new Set(sequences.map(({ identity }) => identityKey(identity))),
        table: new Set(tables.map(({ identity }) => identityKey(identity))),
        type: new Set(types.map(({ identity }) => identityKey(identity))),
        view: new Set(views.map(({ identity }) => identityKey(identity))),
      },
    });
    const privileges = yield* privilegeModels(
      rows.privileges,
      {
        extensions: extensions.map(({ name }) => name),
        functionRows: rows.functions,
        names: {
          foreignDataWrapper: new Set(
            foreignData.flatMap((item) => (item.kind === "foreignDataWrapper" ? [item.name] : [])),
          ),
          language: new Set(languages.map(({ name }) => name)),
          namespace: new Set(namespaces.map(({ name }) => name)),
          server: new Set(
            foreignData.flatMap((item) => (item.kind === "server" ? [item.name] : [])),
          ),
        },
        relations: new Set(
          [...tables, ...views, ...sequences].map(({ identity }) => identityKey(identity)),
        ),
        types: new Set(
          [...enums, ...types, ...domains].map(({ identity }) => identityKey(identity)),
        ),
      },
      collection,
    );
    const defaultPrivileges = rows.defaultPrivileges
      .map(defaultPrivilegeEntry)
      .toSorted((left, right) =>
        compareCodePoints(defaultPrivilegesKey(left), defaultPrivilegesKey(right)),
      );
    return {
      ...(extensions.length ? { extensions } : {}),
      ...(enums.length ? { enums } : {}),
      ...(collations.length ? { collations } : {}),
      ...(domains.length ? { domains } : {}),
      ...(types.length ? { types } : {}),
      ...(functions.length ? { functions } : {}),
      namespaces,
      ...(sequences.length ? { sequences } : {}),
      tables,
      ...(views.length ? { views } : {}),
      ...(triggers.length ? { triggers } : {}),
      ...(statistics.length ? { statistics } : {}),
      ...(languages.length ? { languages } : {}),
      ...(accessMethods.length ? { accessMethods } : {}),
      ...(conversions.length ? { conversions } : {}),
      ...(operators.length ? { operators } : {}),
      ...(textSearch.length ? { textSearch } : {}),
      ...(foreignData.length ? { foreignData } : {}),
      ...(publications.length ? { publications } : {}),
      ...(publicationMembers.length ? { publicationMembers } : {}),
      ...(subscriptions.length ? { subscriptions } : {}),
      ...(operatorFamilies.length ? { operatorFamilies } : {}),
      ...(casts.length ? { casts } : {}),
      ...(transforms.length ? { transforms } : {}),
      ...(securityLabels.length ? { securityLabels } : {}),
      ...(privileges.length ? { privileges } : {}),
      ...(defaultPrivileges.length ? { defaultPrivileges } : {}),
    };
  });

/**
 * The canonical model of the managed namespaces `scope` of the database `session` is connected
 * to, in the shape of `canonicalDatabaseSchema` (ADR 0004 Decision 8): those of the namespaces
 * that exist, their extensions with their versions, enum types, `sql` and `plpgsql` functions,
 * sequences, ordinary tables with their columns, physical constraints and indexes, views and
 * triggers, without the history table, the session's temporary schema and the objects extensions
 * own (an extension-owned enum is refused), with the comments of those objects (ADR 0029 Decision 4;
 * default comments read as none, and a comment the model cannot hold is refused). Columns and functions may use enums of any namespace,
 * and with indexes the types, access methods and operator classes of catalog extensions,
 * installed in any namespace. Other objects of the managed namespaces fail with
 * "Unsupported live schema object <kind> <schema.name>". Each object has its owner where it is not
 * the connected role, its access list where it is not the default, and the default privileges
 * entries of the scope (ADR 0074 Decision 11.3). An invalid index is refused by name unless
 * `options` exempts it.
 */
export const inspectDatabase = (
  session: PostgresSession,
  scope: Scope,
  options: InspectOptions = {},
): Effect.Effect<DatabaseSchema, PostgresExecutionError> =>
  Effect.flatMap(readRows(session, scope), (rows) => building(buildModel(rows, options)));

/**
 * A refusal as the failure of the inspection; an unexpected catalog row that breaks the model's
 * construction as "Cannot read the database catalog".
 */
const building = <A>(
  build: Effect.Effect<A, RefusalError>,
): Effect.Effect<A, PostgresExecutionError> =>
  Effect.suspend(() => build).pipe(
    Effect.mapError((refusal) => new PostgresExecutionError({ message: refusal.message })),
    Effect.catchDefect((cause) =>
      Effect.fail(
        new PostgresExecutionError({
          message: `Cannot read the database catalog: ${describeCause(cause)}`,
        }),
      ),
    ),
  );

/**
 * Every refusal `inspectDatabase` would throw for `scope`, none of the invalid indexes exempted
 * (ADR 0032 Decision 3).
 */
export const inspectRefusals = (
  session: PostgresSession,
  scope: Scope,
): Effect.Effect<readonly Refusal[], PostgresExecutionError> =>
  Effect.flatMap(readRows(session, scope), (rows) =>
    building(
      Effect.gen(function* () {
        const collection: Collection = { omitted: new Set(), refusals: [], units: new Map() };
        yield* buildModel(rows, {}, collection);
        return collection.refusals;
      }),
    ),
  );

export interface ExtractInspection {
  /** The unit of each access list of `model`, by address; empty for none. */
  readonly lists: ReadonlyMap<DatabasePrivileges, string>;
  /** The canonical model without the refused units; their dependents are still in it. */
  readonly model: DatabaseSchema;
  readonly refusals: readonly Refusal[];
  /** The units of `model` that can be omitted, by address. */
  readonly units: ReadonlyMap<string, ModelUnit>;
}

/**
 * `inspectDatabase` for `extract` (ADR 0031 Decisions 3 and 4): the same queries and checks, which
 * record each refusal and drop its unit instead of failing, then the attributes the model lacks.
 * `omitDependents` completes the result.
 */
export const inspectForExtract = (
  session: PostgresSession,
  scope: Scope,
): Effect.Effect<ExtractInspection, PostgresExecutionError> =>
  Effect.gen(function* () {
    const rows = yield* readRows(session, scope);
    const attributes = yield* catalogQuery(session, "attributes", attributeQuery(scope.namespaces));
    const notNulls = yield* catalogQuery(
      session,
      "notNullConstraints",
      notNullQuery(scope.namespaces),
    );
    return yield* building(
      Effect.gen(function* () {
        const lists = new Map<DatabasePrivileges, string>();
        const collection: Collection = {
          lists,
          omitted: new Set(),
          refusals: [],
          units: new Map(),
        };
        const model = yield* buildModel(rows, {}, collection);
        for (const row of attributes) {
          const names = [row["schema"], row["name"], row["column"]].filter((name) => name !== null);
          yield* attempt(collection, undefined, () =>
            Effect.fail(unsupported(text(row["kind"]), ...names)),
          );
        }
        for (const row of notNulls) {
          const name = text(row["name"]);
          // A constraint only taken from a parent has the name PostgreSQL derives from it.
          if (
            row["taken"] !== true &&
            name !== defaultNotNullName(text(row["table"]), text(row["column"]))
          ) {
            yield* attempt(collection, undefined, () =>
              Effect.fail(
                refused(
                  "not-null constraint name",
                  name,
                  row["schema"],
                  row["table"],
                  row["column"],
                ),
              ),
            );
          }
        }
        return { lists, model, refusals: collection.refusals, units: collection.units };
      }),
    );
  });
