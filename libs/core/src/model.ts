/** Serializable semantic values. Dialects normalize their details before comparison. */
export type SchemaValue =
  | null
  | boolean
  | number
  | string
  | readonly SchemaValue[]
  | { readonly [key: string]: SchemaValue };

/** Keys are already normalized by the dialect. Core never folds or resolves names. */
export interface TableIdentity {
  readonly catalog?: string;
  readonly name: string;
  readonly schema?: string;
}

export interface Constraint {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  readonly kind: string;
  readonly properties: { readonly [key: string]: SchemaValue };
}

export interface DatabaseColumn {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  readonly constraints: readonly Constraint[];
  readonly dataType: SchemaValue;
  readonly key: string;
  readonly name: string;
}

/** Standalone indexes belong to a table; keys are normalized within its namespace. */
export interface DatabaseIndex {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  readonly key: string;
  readonly name: string;
  /**
   * Namespaced keys retain vendor-specific index features without teaching core their meaning.
   * Absent and `{}` are the same value; writers omit the field when it would be empty.
   */
  readonly options?: { readonly [key: string]: SchemaValue };
  readonly terms: readonly SchemaValue[];
  readonly unique: boolean;
  readonly where: SchemaValue;
}

export interface DatabaseTable {
  readonly columns: readonly DatabaseColumn[];
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  readonly constraints: readonly Constraint[];
  readonly identity: TableIdentity;
  readonly indexes?: readonly DatabaseIndex[];
  readonly name: string;
  /** Namespaced keys retain vendor-specific features without teaching core their meaning. */
  readonly options: { readonly [key: string]: SchemaValue };
}

export interface DatabaseView {
  /**
   * Comments of columns, keyed by output column name; each is non-empty. Absent and `{}` are the
   * same value; writers omit the field when it would be empty.
   */
  readonly columnComments?: { readonly [column: string]: string };
  readonly columns?: readonly string[];
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  readonly identity: TableIdentity;
  readonly name: string;
  /**
   * Namespaced keys retain vendor-specific view features without teaching core their meaning.
   * Absent and `{}` are the same value; writers omit the field when it would be empty.
   */
  readonly options?: { readonly [key: string]: SchemaValue };
  readonly query: SchemaValue;
}

/**
 * A virtual table (ADR 0077 Decision 6.1): a relation that shares its name space with tables and
 * views, has no constraints, indexes, triggers or comment, and is created and dropped whole. Core
 * knows no module.
 */
export interface DatabaseVirtualTable {
  /** Derived by the dialect from `definition`, absent for a module it does not know. Never compared. */
  readonly columns?: readonly {
    readonly hidden?: true;
    readonly key: string;
    readonly name: string;
  }[];
  /** Dialect-normalized module arguments. Core compares them with `schemaValueEqual` only. */
  readonly definition: { readonly [key: string]: SchemaValue };
  readonly identity: TableIdentity;
  /** The module name, folded as the dialect folds it. */
  readonly module: string;
  readonly name: string;
}

export interface DatabaseTrigger {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /** Dialect-normalized timing, event, condition and ordered actions. */
  readonly definition: SchemaValue;
  readonly identity: TableIdentity;
  readonly name: string;
  /**
   * Where the name is unique. Absent: in its namespace (SQLite). `"target"`: on its target
   * (PostgreSQL), so `identity` and `target` together are the key.
   */
  readonly scope?: "target";
  /** Normalized identity of the table or view that owns this trigger. */
  readonly target: TableIdentity;
}

export interface SequenceOwner {
  /** A column key of `table`. */
  readonly column: string;
  readonly table: TableIdentity;
}

export interface DatabaseSequence {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized data type and parameters. Core compares it with `schemaValueEqual`
   * and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  readonly identity: TableIdentity;
  readonly name: string;
  /** The column whose removal drops the sequence. */
  readonly owner?: SequenceOwner;
}

export interface DatabaseFunction {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized language, arguments, result, attributes and body. Core compares it with
   * `schemaValueEqual` and never interprets its keys. A dialect may hold a `kind` key for the
   * routine kinds that share the function name space (PostgreSQL: `"procedure"`, later
   * `"aggregate"`; absent for a function); core does not interpret it.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  readonly identity: TableIdentity;
  readonly name: string;
  /**
   * Dialect-normalized types of the arguments that identify the function among overloads, in
   * order. Together with `identity` it is the function's key.
   */
  readonly signature: readonly SchemaValue[];
}

/** A container of named objects one level below an optional catalog. Keys are already normalized by the dialect. */
export interface NamespaceIdentity {
  readonly catalog?: string;
  readonly name: string;
}

export interface DatabaseNamespace {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  readonly identity: NamespaceIdentity;
  readonly name: string;
  /** Namespaced keys retain vendor-specific features without teaching core their meaning. */
  readonly options: { readonly [key: string]: SchemaValue };
}

export interface DatabaseExtension {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /** The name as the database stores it. Unique in a model. */
  readonly name: string;
  /** The namespace that holds the extension's objects; absent in dialects without namespaces. */
  readonly schema?: string;
  /** The pinned version. Absent: the server's default version at creation, never compared. */
  readonly version?: string;
}

/** An event trigger. Names are unique per database. */
export interface DatabaseEventTrigger {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /** The dialect-normalized definition. */
  readonly definition: SchemaValue;
  readonly name: string;
}

/** A procedural language. Names are unique per database. */
export interface DatabaseLanguage {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized handler, inline and validator functions, and trust. Core compares it with
   * `schemaValueEqual` and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  readonly name: string;
}

/** A transform: one per type and language. */
export interface DatabaseTransform {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized `FROM SQL` and `TO SQL` functions. Core compares it with `schemaValueEqual`
   * and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  /** The name of the language the transform is for. */
  readonly language: string;
  /** The type the transform converts, as the dialect normalizes it. */
  readonly type: SchemaValue;
}

/** An access method. Names are unique per database. */
export interface DatabaseAccessMethod {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized handler. Core compares it with `schemaValueEqual` and never interprets its
   * keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  readonly kind: "index" | "table";
  readonly name: string;
}

/** A conversion between character encodings (PostgreSQL). Names are unique per schema. */
export interface DatabaseConversion {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized encodings, default flag and function. Core compares it with
   * `schemaValueEqual` and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  /** The schema and the name of the conversion. */
  readonly identity: TableIdentity;
  readonly name: string;
}

/**
 * An operator (PostgreSQL). Name, left and right operand types are unique together; a prefix
 * operator has no left type.
 */
export interface DatabaseOperator {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized procedure, commutator, negator, estimators, hashes and merges. Core compares
   * it with `schemaValueEqual` and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  /** The schema and the name of the operator. */
  readonly identity: TableIdentity;
  /** The left operand type, as the dialect normalizes it. Absent for a prefix operator. */
  readonly left?: SchemaValue;
  /** The right operand type, as the dialect normalizes it. */
  readonly right: SchemaValue;
}

/** A cast (PostgreSQL): one per source and target type. */
export interface DatabaseCast {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized function and cast context (`AS ASSIGNMENT`, `AS IMPLICIT`, or none). Core
   * compares it with `schemaValueEqual` and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  /** The type the cast converts from, as the dialect normalizes it. */
  readonly source: SchemaValue;
  /** The type the cast converts to, as the dialect normalizes it. */
  readonly target: SchemaValue;
}

/**
 * An operator family (PostgreSQL): one per schema, name and access method. Its classes are listed
 * inside it.
 */
export interface DatabaseOperatorFamily {
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly classes?: readonly DatabaseOperatorClass[];
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized owner and other family properties. Core compares it with `schemaValueEqual`
   * and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  /** The schema and the name of the family. */
  readonly identity: TableIdentity;
  /** The access method the family belongs to, by name. */
  readonly method: string;
}

/** An operator class (PostgreSQL), listed inside its family. Its name is unique per access method. */
export interface DatabaseOperatorClass {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized input type, default flag, storage type, members and owner. Core compares it
   * with `schemaValueEqual` and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  /** The schema and the name of the class. */
  readonly identity: TableIdentity;
}

/**
 * A text search object (PostgreSQL): one parser, template, dictionary or configuration per kind,
 * schema and name.
 */
export interface DatabaseTextSearchObject {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized functions, template, options, parser, mappings and owner. Core compares it
   * with `schemaValueEqual` and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  readonly identity: TableIdentity;
  readonly kind: "configuration" | "dictionary" | "parser" | "template";
}

interface ForeignDataOption {
  readonly name: string;
  readonly value: string;
}

/**
 * A foreign data wrapper or server (PostgreSQL), named per database, or a user mapping, named by
 * its role and server. `definition` holds the handler, validator, wrapper, type, version and owner
 * under dialect keys. `options` are the `OPTIONS` pairs in written order; their order is not
 * semantic.
 */
export type DatabaseForeignData =
  | {
      /** Documentation text: non-empty, compared exactly. Absent: no comment. */
      readonly comment?: string;
      /** Dialect-normalized handler, validator, type, version and owner. Core never interprets it. */
      readonly definition: { readonly [key: string]: SchemaValue };
      readonly kind: "foreignDataWrapper" | "server";
      readonly name: string;
      /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
      readonly options?: readonly ForeignDataOption[];
    }
  | {
      /** Dialect-normalized properties of the mapping. Core never interprets it. */
      readonly definition: { readonly [key: string]: SchemaValue };
      readonly kind: "userMapping";
      /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
      readonly options?: readonly ForeignDataOption[];
      readonly role: string;
      readonly server: string;
    };

/** A publication (PostgreSQL). Names are unique per database. */
export interface DatabasePublication {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized tables, schemas, row filters, column lists, parameters and owner. Core
   * compares it with `schemaValueEqual` and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  readonly name: string;
}

/**
 * A managed table that is a member of an external publication (PostgreSQL), one per publication and
 * table. The publication itself is not in the model; only the membership is managed.
 */
export interface DatabasePublicationMember {
  /**
   * Dialect-normalized column list and row filter. Core compares it with `schemaValueEqual` and
   * never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  /** The name of the external publication. */
  readonly publication: string;
  /** Normalized identity of the member table. */
  readonly table: TableIdentity;
}

/** A subscription (PostgreSQL). Names are unique per database. */
export interface DatabaseSubscription {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized connection, publications, parameters and owner. Core compares it with
   * `schemaValueEqual` and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  readonly name: string;
}

/**
 * A security label (PostgreSQL), one per target and provider. An object with no label has no entry:
 * `IS NULL` removes it. Labels are not checked: a provider is a server module.
 */
export interface DatabaseSecurityLabel {
  /** The label text. Compared exactly. */
  readonly label: string;
  /** The provider of `SECURITY LABEL FOR provider`. Absent for a label written without `FOR`. */
  readonly provider?: string;
  /** The labelled object, named as `COMMENT ON` names it. */
  readonly target: CommentTarget;
}

/** One privilege a role holds on an object (PostgreSQL, ADR 0074 Decision 5). */
export interface DatabasePrivilegeItem {
  /** Whether the grantee may grant the privilege on. */
  readonly grantable: boolean;
  readonly grantee: string;
  readonly grantor: string;
  readonly privilege: string;
}

/**
 * The access list of one object whose list is not the default. An empty `items` is a value:
 * everything was revoked. An object with the default list has no entry. Core never interprets a
 * role or a privilege.
 */
export interface DatabasePrivileges {
  readonly items: readonly DatabasePrivilegeItem[];
  /** The object, named as `COMMENT ON` names it. */
  readonly target: CommentTarget;
}

/**
 * The privileges a role gives by default on the objects of one kind that it creates, in one schema
 * or (without `schema`) in all (PostgreSQL, ADR 0074 Decision 6). One per `defaultPrivilegesKey`.
 * An empty `items` is a value. Core never interprets a role or a privilege.
 */
export interface DatabaseDefaultPrivileges {
  readonly items: readonly DatabasePrivilegeItem[];
  readonly objects: "tables" | "sequences" | "functions" | "types" | "schemas" | "largeObjects";
  readonly role: string;
  readonly schema?: string;
}

/** A rule (PostgreSQL): a name per table or view. */
export interface DatabaseRule {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized event, condition, instead flag and actions. Core compares it with
   * `schemaValueEqual` and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  /** The schema of the target and the name of the rule. */
  readonly identity: TableIdentity;
  readonly name: string;
  /** Normalized identity of the table or view that owns this rule. */
  readonly target: TableIdentity;
}

/** A row-level security policy (PostgreSQL): a name per table. */
export interface DatabasePolicy {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized command, roles, permissive flag, `USING` and `WITH CHECK`. Core compares it
   * with `schemaValueEqual` and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  /** The schema of the target and the name of the policy. */
  readonly identity: TableIdentity;
  readonly name: string;
  /** Normalized identity of the table that owns this policy. */
  readonly target: TableIdentity;
}

/** Extended statistics (PostgreSQL): a name per schema, on one table. */
export interface DatabaseStatistics {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized kinds, columns and expressions. Core compares it with `schemaValueEqual`
   * and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  /** The schema and the name of the statistics. */
  readonly identity: TableIdentity;
  readonly name: string;
  /** Normalized identity of the table the statistics describe. */
  readonly target: TableIdentity;
}

/** A named type that holds one of an ordered list of labels. */
export interface DatabaseEnum {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  readonly identity: TableIdentity;
  readonly name: string;
  /**
   * Namespaced keys retain vendor-specific enum properties (PostgreSQL's `postgresql:owner`)
   * without teaching core their meaning. Absent and `{}` are the same value; writers omit the
   * field when it would be empty.
   */
  readonly options?: { readonly [key: string]: SchemaValue };
  /** Labels in sort order, unique, compared exactly (case and spaces count). May be empty. */
  readonly values: readonly string[];
}

/** A named type object other than an enum: composite, range, base or shell. */
export interface DatabaseType {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized definition. Core compares it with `schemaValueEqual` and never interprets
   * its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  readonly identity: TableIdentity;
  readonly kind: "base" | "composite" | "range" | "shell";
  readonly name: string;
}

/** A named domain. */
export interface DatabaseDomain {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized definition. Core compares it with `schemaValueEqual` and never interprets
   * its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  readonly identity: TableIdentity;
  readonly name: string;
}

/** A named collation. */
export interface DatabaseCollation {
  /** Documentation text: non-empty, compared exactly. Absent: no comment. */
  readonly comment?: string;
  /**
   * Dialect-normalized definition. Core compares it with `schemaValueEqual` and never interprets
   * its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  readonly identity: TableIdentity;
  readonly name: string;
}

/** A cluster object replay knows (ADR 0074 Decision 2.3). */
export interface EnvironmentObject {
  /** Dialect-normalized definition. Core never interprets its keys. */
  readonly definition: { readonly [key: string]: SchemaValue };
  readonly name: string;
}

/** One environment-class statement replay applied, for `checkManagedScope`. */
export interface EnvironmentChange {
  readonly action: "alter" | "create" | "drop";
  readonly kind: "database" | "parameter" | "role" | "tablespace";
  readonly name: string;
}

/** Absent and `[]` are the same value for each list. */
export interface DatabaseEnvironment {
  readonly changes?: readonly EnvironmentChange[];
  readonly databases?: readonly EnvironmentObject[];
  readonly parameters?: readonly EnvironmentObject[];
  readonly roles?: readonly EnvironmentObject[];
  readonly tablespaces?: readonly EnvironmentObject[];
}

export interface DatabaseExternals {
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly databases?: readonly { readonly name: string }[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly enums?: readonly DatabaseEnum[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly extensions?: readonly DatabaseExtension[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly foreignData?: readonly Extract<
    DatabaseForeignData,
    { readonly kind: "foreignDataWrapper" | "server" }
  >[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly functions?: readonly DatabaseFunction[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly publications?: readonly DatabasePublication[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly roles?: readonly { readonly name: string }[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly tables?: readonly DatabaseTable[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly tablespaces?: readonly { readonly name: string }[];
}

export interface DatabaseSchema {
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly accessMethods?: readonly DatabaseAccessMethod[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly casts?: readonly DatabaseCast[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly collations?: readonly DatabaseCollation[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly conversions?: readonly DatabaseConversion[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly defaultPrivileges?: readonly DatabaseDefaultPrivileges[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly domains?: readonly DatabaseDomain[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly enums?: readonly DatabaseEnum[];
  /**
   * Cluster state of replay (ADR 0074 Decision 2.3). Diff, procedures and lowering never read or
   * write it; canonical models drop it. Absent and `{}` are the same value.
   */
  readonly environment?: DatabaseEnvironment;
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly eventTriggers?: readonly DatabaseEventTrigger[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly extensions?: readonly DatabaseExtension[];
  /**
   * Objects outside the managed scope that the model references. Diff, procedures and lowering
   * never create, alter or drop them. Absent and `{}` are the same value.
   */
  readonly externals?: DatabaseExternals;
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly foreignData?: readonly DatabaseForeignData[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly functions?: readonly DatabaseFunction[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly languages?: readonly DatabaseLanguage[];
  /** Absent means namespaces are not declared and no namespace check runs. */
  readonly namespaces?: readonly DatabaseNamespace[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly operatorFamilies?: readonly DatabaseOperatorFamily[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly operators?: readonly DatabaseOperator[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly policies?: readonly DatabasePolicy[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly privileges?: readonly DatabasePrivileges[];
  /**
   * Managed tables in external publications, one per publication and table. Absent and `[]` are
   * the same value; writers omit the field when it would be empty.
   */
  readonly publicationMembers?: readonly DatabasePublicationMember[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly publications?: readonly DatabasePublication[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly rules?: readonly DatabaseRule[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly securityLabels?: readonly DatabaseSecurityLabel[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly sequences?: readonly DatabaseSequence[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly statistics?: readonly DatabaseStatistics[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly subscriptions?: readonly DatabaseSubscription[];
  readonly tables: readonly DatabaseTable[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly textSearch?: readonly DatabaseTextSearchObject[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly transforms?: readonly DatabaseTransform[];
  readonly triggers?: readonly DatabaseTrigger[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly types?: readonly DatabaseType[];
  readonly views?: readonly DatabaseView[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly virtualTables?: readonly DatabaseVirtualTable[];
}

export const languageKey = (language: Pick<DatabaseLanguage, "name">): string => language.name;

export const transformKey = (transform: Pick<DatabaseTransform, "language" | "type">): string =>
  JSON.stringify([transform.type, transform.language]);

export const conversionKey = (conversion: Pick<DatabaseConversion, "identity">): string =>
  tableKey(conversion.identity);

export const operatorKey = (
  operator: Pick<DatabaseOperator, "identity" | "left" | "right">,
): string =>
  JSON.stringify([
    tableKey(operator.identity),
    operator.left === undefined ? null : operator.left,
    operator.right,
  ]);

export const castKey = (cast: Pick<DatabaseCast, "source" | "target">): string =>
  JSON.stringify([cast.source, cast.target]);

/** A wrapper or server is keyed by its kind and name; a user mapping by its role and server. */
export const foreignDataKey = (item: DatabaseForeignData): string =>
  item.kind === "userMapping"
    ? JSON.stringify([item.kind, item.role, item.server])
    : JSON.stringify([item.kind, item.name]);

/** `foreign-data wrapper n`, `server n` or `user mapping for r server s`, for diagnostics. */
export const foreignDataLabel = (item: DatabaseForeignData): string => {
  switch (item.kind) {
    case "foreignDataWrapper":
      return `foreign-data wrapper ${item.name}`;
    case "server":
      return `server ${item.name}`;
    case "userMapping":
      return `user mapping for ${item.role} server ${item.server}`;
  }
};

/** A text search object is its kind and identity: a parser and a dictionary may share a name. */
export const textSearchKey = (item: Pick<DatabaseTextSearchObject, "identity" | "kind">): string =>
  JSON.stringify([item.kind, tableKey(item.identity)]);

/** `text search <kind> schema.name` for diagnostics. */
export const textSearchLabel = (
  item: Pick<DatabaseTextSearchObject, "identity" | "kind">,
): string => `text search ${item.kind} ${dotted(item.identity)}`;

/** `schema.name(left, right)` for diagnostics; `NONE` is a missing left type. Types print as JSON. */
export const operatorLabel = (
  operator: Pick<DatabaseOperator, "identity" | "left" | "right">,
): string =>
  `${dotted(operator.identity)}(${operator.left === undefined ? "NONE" : JSON.stringify(operator.left)}, ${JSON.stringify(operator.right)})`;

/** A family is its identity and its access method. */
export const operatorFamilyKey = (
  family: Pick<DatabaseOperatorFamily, "identity" | "method">,
): string => JSON.stringify([tableKey(family.identity), family.method]);

/** A class is its access method and its identity: unique across the families of the method. */
export const operatorClassKey = (
  method: string,
  operatorClass: Pick<DatabaseOperatorClass, "identity">,
): string => JSON.stringify([method, tableKey(operatorClass.identity)]);

/** `schema.name USING method` for diagnostics. */
export const operatorFamilyLabel = (
  family: Pick<DatabaseOperatorFamily, "identity" | "method">,
): string => `${dotted(family.identity)} USING ${family.method}`;

/** `schema.name USING method` for diagnostics. */
export const operatorClassLabel = (
  operatorClass: Pick<DatabaseOperatorClass, "identity"> & { readonly method: string },
): string => `${dotted(operatorClass.identity)} USING ${operatorClass.method}`;

export const tableKey = (table: TableIdentity): string =>
  JSON.stringify([table.catalog ?? null, table.schema ?? null, table.name]);

export const triggerKey = (trigger: DatabaseTrigger): string =>
  trigger.scope === "target"
    ? JSON.stringify([tableKey(trigger.target), trigger.identity.name])
    : tableKey(trigger.identity);

export const ruleKey = (rule: Pick<DatabaseRule, "name" | "target">): string =>
  JSON.stringify([tableKey(rule.target), rule.name]);

export const policyKey = (policy: Pick<DatabasePolicy, "name" | "target">): string =>
  JSON.stringify([tableKey(policy.target), policy.name]);

/** The key of statistics is their identity: names are unique per schema. */
export const statisticsKey = (statistics: Pick<DatabaseStatistics, "identity">): string =>
  tableKey(statistics.identity);

export const functionKey = (fn: Pick<DatabaseFunction, "identity" | "signature">): string =>
  JSON.stringify([
    fn.identity.catalog ?? null,
    fn.identity.schema ?? null,
    fn.identity.name,
    fn.signature,
  ]);

/** `schema.name(type, …)` for diagnostics; signature entries that are not strings print as JSON. */
export const functionLabel = (fn: Pick<DatabaseFunction, "identity" | "signature">): string =>
  `${[fn.identity.catalog, fn.identity.schema, fn.identity.name]
    .filter((part) => part !== undefined)
    .join(".")}(${fn.signature
    .map((item) => (typeof item === "string" ? item : JSON.stringify(item)))
    .join(", ")})`;

export interface ExternalObject {
  /** Set when the external is a function. */
  readonly function?: DatabaseFunction;
  readonly identity: TableIdentity;
  /** `External table schema.name` or `External function schema.name(type, …)`. */
  readonly label: string;
}

/** The external objects of the models, tables before functions, each listed once by its key. */
export const externalObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly ExternalObject[] => {
  const found = new Map<string, ExternalObject>();
  for (const { externals } of databases) {
    for (const { identity } of externals?.tables ?? []) {
      const name = [identity.catalog, identity.schema, identity.name]
        .filter((part) => part !== undefined)
        .join(".");
      found.set(`table ${tableKey(identity)}`, { identity, label: `External table ${name}` });
    }
    for (const fn of externals?.functions ?? []) {
      found.set(`function ${functionKey(fn)}`, {
        function: fn,
        identity: fn.identity,
        label: `External function ${functionLabel(fn)}`,
      });
    }
    for (const { kind, name } of externals?.foreignData ?? []) {
      const noun = kind === "server" ? "server" : "foreign data wrapper";
      found.set(`${kind} ${name}`, { identity: { name }, label: `External ${noun} ${name}` });
    }
    for (const { name } of externals?.publications ?? []) {
      found.set(`publication ${name}`, {
        identity: { name },
        label: `External publication ${name}`,
      });
    }
  }
  return [...found.values()];
};

export interface EnumObject {
  readonly identity: TableIdentity;
  /** `Enum schema.name` or `External enum schema.name`. */
  readonly label: string;
}

/** The managed and external enums of the models, each listed once by its key. */
export const enumObjects = (...databases: readonly DatabaseSchema[]): readonly EnumObject[] => {
  const found = new Map<string, EnumObject>();
  for (const database of databases) {
    for (const [kind, enums] of [
      ["Enum", database.enums],
      ["External enum", database.externals?.enums],
    ] as const) {
      for (const { identity } of enums ?? []) {
        const name = [identity.catalog, identity.schema, identity.name]
          .filter((part) => part !== undefined)
          .join(".");
        found.set(tableKey(identity), { identity, label: `${kind} ${name}` });
      }
    }
  }
  return [...found.values()];
};

/** The event triggers of the models, each listed once by its name. */
export const eventTriggerObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly DatabaseEventTrigger[] => [
  ...new Map(
    databases.flatMap((database) => database.eventTriggers ?? []).map((item) => [item.name, item]),
  ).values(),
];

/**
 * The virtual tables of the models, each listed once by its identity. A dialect that does not model
 * them refuses them.
 */
export const virtualTableObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly DatabaseVirtualTable[] => [
  ...new Map(
    databases
      .flatMap((database) => database.virtualTables ?? [])
      .map((item) => [tableKey(item.identity), item]),
  ).values(),
];

/** The languages of the models, each listed once by its key. */
export const languageObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly DatabaseLanguage[] => [
  ...new Map(
    databases
      .flatMap((database) => database.languages ?? [])
      .map((item) => [languageKey(item), item]),
  ).values(),
];

/** The transforms of the models, each listed once by its key. */
export const transformObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly DatabaseTransform[] => [
  ...new Map(
    databases
      .flatMap((database) => database.transforms ?? [])
      .map((item) => [transformKey(item), item]),
  ).values(),
];

/** The access methods of the models, each listed once by its name. */
export const accessMethodObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly DatabaseAccessMethod[] => [
  ...new Map(
    databases.flatMap((database) => database.accessMethods ?? []).map((item) => [item.name, item]),
  ).values(),
];

/** The publications of the models, each listed once by its name. */
export const publicationObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly DatabasePublication[] => [
  ...new Map(
    databases.flatMap((database) => database.publications ?? []).map((item) => [item.name, item]),
  ).values(),
];

/** Pairs publication members by publication and table. */
export const publicationMemberKey = (
  item: Pick<DatabasePublicationMember, "publication" | "table">,
): string => JSON.stringify([item.publication, tableKey(item.table)]);

/**
 * The publication members of the models and of `members` (for example those of the member
 * procedures), each listed once by its key.
 */
export const publicationMemberObjects = (
  databases: readonly DatabaseSchema[],
  members: readonly DatabasePublicationMember[] = [],
): readonly DatabasePublicationMember[] => [
  ...new Map(
    [...databases.flatMap((database) => database.publicationMembers ?? []), ...members].map(
      (item) => [publicationMemberKey(item), item],
    ),
  ).values(),
];

/** The `schema.table` of a member, for messages: the parts of its identity that are set. */
export const publicationMemberLabel = (item: DatabasePublicationMember): string =>
  [item.table.catalog, item.table.schema, item.table.name]
    .filter((part) => part !== undefined)
    .join(".");

/** The subscriptions of the models, each listed once by its name. */
export const subscriptionObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly DatabaseSubscription[] => [
  ...new Map(
    databases.flatMap((database) => database.subscriptions ?? []).map((item) => [item.name, item]),
  ).values(),
];

/** The conversions of the models, each listed once by its key. */
export const conversionObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly DatabaseConversion[] => [
  ...new Map(
    databases
      .flatMap((database) => database.conversions ?? [])
      .map((item) => [conversionKey(item), item]),
  ).values(),
];

/** The operators of the models, each listed once by its key. */
export const operatorObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly DatabaseOperator[] => [
  ...new Map(
    databases
      .flatMap((database) => database.operators ?? [])
      .map((item) => [operatorKey(item), item]),
  ).values(),
];

/** The operator families of the models, each listed once by its key, with their classes. */
export const operatorFamilyObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly DatabaseOperatorFamily[] => [
  ...new Map(
    databases
      .flatMap((database) => database.operatorFamilies ?? [])
      .map((item) => [operatorFamilyKey(item), item]),
  ).values(),
];

/** The text search objects of the models, each listed once by its kind and identity. */
export const textSearchObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly DatabaseTextSearchObject[] => [
  ...new Map(
    databases
      .flatMap((database) => database.textSearch ?? [])
      .map((item) => [textSearchKey(item), item]),
  ).values(),
];

/** The casts of the models, each listed once by its key. */
export const castObjects = (...databases: readonly DatabaseSchema[]): readonly DatabaseCast[] => [
  ...new Map(
    databases.flatMap((database) => database.casts ?? []).map((item) => [castKey(item), item]),
  ).values(),
];

/** The foreign data of the models, each listed once by its key. */
export const foreignDataObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly DatabaseForeignData[] => [
  ...new Map(
    databases
      .flatMap((database) => database.foreignData ?? [])
      .map((item) => [foreignDataKey(item), item]),
  ).values(),
];

/** The rules of the models, each listed once by its key. */
export const ruleObjects = (...databases: readonly DatabaseSchema[]): readonly DatabaseRule[] => [
  ...new Map(
    databases.flatMap((database) => database.rules ?? []).map((item) => [ruleKey(item), item]),
  ).values(),
];

/** The policies of the models, each listed once by its key. */
export const policyObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly DatabasePolicy[] => [
  ...new Map(
    databases.flatMap((database) => database.policies ?? []).map((item) => [policyKey(item), item]),
  ).values(),
];

/** The statistics of the models, each listed once by its key. */
export const statisticsObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly DatabaseStatistics[] => [
  ...new Map(
    databases
      .flatMap((database) => database.statistics ?? [])
      .map((item) => [statisticsKey(item), item]),
  ).values(),
];

/** The managed and external extensions of the models, each listed once by its name. */
export const extensionObjects = (
  ...databases: readonly DatabaseSchema[]
): readonly DatabaseExtension[] => {
  const found = new Map<string, DatabaseExtension>();
  for (const database of databases) {
    for (const extension of [
      ...(database.extensions ?? []),
      ...(database.externals?.extensions ?? []),
    ]) {
      found.set(extension.name, extension);
    }
  }
  return [...found.values()];
};

/** The comment target kind of each text search kind. */
export const textSearchTargetKind = {
  configuration: "textSearchConfiguration",
  dictionary: "textSearchDictionary",
  parser: "textSearchParser",
  template: "textSearchTemplate",
} as const;

/** The object a comment belongs to. Table, column and other names are those of the after model. */
export type CommentTarget =
  /** `domain` and `type` name the objects that security labels of PostgreSQL name (ADR 0073 Decision 13.6). */
  | {
      readonly identity: TableIdentity;
      readonly kind: "domain" | "enum" | "sequence" | "table" | "type" | "view";
    }
  /** `column` is a column key. */
  | { readonly column: string; readonly kind: "column"; readonly table: TableIdentity }
  /** `column` is an output column name. */
  | { readonly column: string; readonly kind: "viewColumn"; readonly view: TableIdentity }
  /** `index` is an index key. */
  | { readonly index: string; readonly kind: "index"; readonly table: TableIdentity }
  /** Core does not know constraint names: the constraint is its value, without its comment. */
  | { readonly constraint: Constraint; readonly kind: "constraint"; readonly table: TableIdentity }
  | {
      readonly identity: TableIdentity;
      readonly kind: "function";
      readonly signature: readonly SchemaValue[];
    }
  | { readonly kind: "trigger"; readonly name: string; readonly target: TableIdentity }
  | { readonly kind: "eventTrigger"; readonly name: string }
  | {
      readonly kind: "accessMethod" | "language" | "publication" | "subscription";
      readonly name: string;
    }
  | { readonly kind: "transform"; readonly language: string; readonly type: SchemaValue }
  | { readonly identity: TableIdentity; readonly kind: "conversion" }
  /** `left` is absent for a prefix operator. */
  | {
      readonly identity: TableIdentity;
      readonly kind: "operator";
      readonly left?: SchemaValue;
      readonly right: SchemaValue;
    }
  | { readonly kind: "cast"; readonly source: SchemaValue; readonly target: SchemaValue }
  | { readonly kind: "foreignDataWrapper" | "server"; readonly name: string }
  | {
      readonly identity: TableIdentity;
      readonly kind:
        | "textSearchConfiguration"
        | "textSearchDictionary"
        | "textSearchParser"
        | "textSearchTemplate";
    }
  /** `identity` is the family's or the class's own identity; `method` is its access method. */
  | {
      readonly identity: TableIdentity;
      readonly kind: "operatorFamily" | "operatorClass";
      readonly method: string;
    }
  | { readonly kind: "policy" | "rule"; readonly name: string; readonly target: TableIdentity }
  | { readonly identity: TableIdentity; readonly kind: "statistics" }
  | { readonly identity: NamespaceIdentity; readonly kind: "namespace" }
  | { readonly kind: "extension"; readonly name: string };

export interface CommentObject {
  /** The relation or named object, for the location of a diagnostic. */
  readonly identity: TableIdentity;
  /** `Comment on table schema.name`, `Comment on column schema.table.column`, and so on. */
  readonly label: string;
}

const dotted = ({ catalog, name, schema }: TableIdentity) =>
  [catalog, schema, name].filter((part) => part !== undefined).join(".");

/** What a target names, as `COMMENT ON` says it: `table schema.name`, `column schema.table.c`. */
const targetDescription = (target: CommentTarget): { identity: TableIdentity; text: string } => {
  const on = (identity: TableIdentity, text: string) => ({ identity, text });
  switch (target.kind) {
    case "domain":
    case "enum":
    case "sequence":
    case "table":
    case "type":
    case "view":
      return on(target.identity, `${target.kind} ${dotted(target.identity)}`);
    case "column":
      return on(target.table, `column ${dotted(target.table)}.${target.column}`);
    case "viewColumn":
      return on(target.view, `view column ${dotted(target.view)}.${target.column}`);
    case "index":
      return on(target.table, `index ${target.index} of table ${dotted(target.table)}`);
    case "constraint":
      return on(target.table, `${target.constraint.kind} constraint of ${dotted(target.table)}`);
    case "function":
      return on(target.identity, `function ${functionLabel(target)}`);
    case "trigger":
      return on(target.target, `trigger ${target.name} on ${dotted(target.target)}`);
    case "eventTrigger":
      return on({ name: target.name }, `event trigger ${target.name}`);
    case "accessMethod":
      return on({ name: target.name }, `access method ${target.name}`);
    case "language":
      return on({ name: target.name }, `language ${target.name}`);
    case "publication":
      return on({ name: target.name }, `publication ${target.name}`);
    case "subscription":
      return on({ name: target.name }, `subscription ${target.name}`);
    case "transform":
      return on(
        { name: target.language },
        `transform for ${JSON.stringify(target.type)} language ${target.language}`,
      );
    case "conversion":
      return on(target.identity, `conversion ${dotted(target.identity)}`);
    case "operator":
      return on(target.identity, `operator ${operatorLabel(target)}`);
    case "cast":
      return on(
        { name: JSON.stringify(target.source) },
        `cast (${JSON.stringify(target.source)} AS ${JSON.stringify(target.target)})`,
      );
    case "foreignDataWrapper":
      return on({ name: target.name }, `foreign-data wrapper ${target.name}`);
    case "server":
      return on({ name: target.name }, `server ${target.name}`);
    case "textSearchConfiguration":
      return on(target.identity, `text search configuration ${dotted(target.identity)}`);
    case "textSearchDictionary":
      return on(target.identity, `text search dictionary ${dotted(target.identity)}`);
    case "textSearchParser":
      return on(target.identity, `text search parser ${dotted(target.identity)}`);
    case "textSearchTemplate":
      return on(target.identity, `text search template ${dotted(target.identity)}`);
    case "operatorFamily":
      return on(target.identity, `operator family ${operatorFamilyLabel(target)}`);
    case "operatorClass":
      return on(target.identity, `operator class ${operatorClassLabel(target)}`);
    case "rule":
    case "policy":
      return on(target.target, `${target.kind} ${target.name} on ${dotted(target.target)}`);
    case "statistics":
      return on(target.identity, `statistics ${dotted(target.identity)}`);
    case "namespace":
      return on(target.identity, `schema ${dotted(target.identity)}`);
    case "extension":
      return on({ name: target.name }, `extension ${target.name}`);
  }
};

const commentObject = (target: CommentTarget): CommentObject => {
  const { identity, text } = targetDescription(target);
  return { identity, label: `Comment on ${text}` };
};

/** Pairs security labels by target and provider. A target is keyed by the text of its comment. */
export const securityLabelKey = (
  item: Pick<DatabaseSecurityLabel, "provider" | "target">,
): string => JSON.stringify([commentObject(item.target).label, item.provider ?? null]);

/** A labelled object of a security label: `description` is what `SECURITY LABEL ON` names. */
export interface SecurityLabelObject {
  /** For example `table schema.name` or `column schema.table.column`. */
  readonly description: string;
  /** The relation or named object, for the location of a diagnostic. */
  readonly identity: TableIdentity;
  readonly provider?: string;
}

/**
 * Every security label of the models and of `targets` (for example those of `SetSecurityLabel`
 * procedures), each listed once by target and provider. A dialect without labels refuses them.
 */
export const securityLabelObjects = (
  databases: readonly DatabaseSchema[],
  targets: readonly Pick<DatabaseSecurityLabel, "provider" | "target">[] = [],
): readonly SecurityLabelObject[] => {
  const found = new Map<string, SecurityLabelObject>();
  for (const item of [
    ...databases.flatMap((database) => database.securityLabels ?? []),
    ...targets,
  ]) {
    const { identity, text } = targetDescription(item.target);
    found.set(securityLabelKey(item), {
      description: text,
      identity,
      ...(item.provider === undefined ? {} : { provider: item.provider }),
    });
  }
  return [...found.values()];
};

/** Pairs access lists by target, keyed by what its comment names. */
export const privilegesKey = (target: CommentTarget): string => targetDescription(target).text;

/** The object of an access list: `description` is what `GRANT ON` names. */
export interface PrivilegeObject {
  /** For example `table schema.name` or `column schema.table.column`. */
  readonly description: string;
  /** The relation or named object, for the location of a diagnostic. */
  readonly identity: TableIdentity;
}

/**
 * Every object with an access list in the models and in `targets` (for example those of
 * `SetPrivileges` procedures), each listed once. A dialect without privileges refuses them.
 */
export const privilegeObjects = (
  databases: readonly DatabaseSchema[],
  targets: readonly Pick<DatabasePrivileges, "target">[] = [],
): readonly PrivilegeObject[] => {
  const found = new Map<string, PrivilegeObject>();
  for (const item of [...databases.flatMap((database) => database.privileges ?? []), ...targets]) {
    const { identity, text } = targetDescription(item.target);
    found.set(privilegesKey(item.target), { description: text, identity });
  }
  return [...found.values()];
};

/** Pairs default privileges by role, schema and object kind. */
export const defaultPrivilegesKey = ({
  objects,
  role,
  schema,
}: Pick<DatabaseDefaultPrivileges, "objects" | "role" | "schema">): string =>
  JSON.stringify([role, schema ?? null, objects]);

/**
 * Whether a model has default privileges or a procedure sets them. A dialect that does not write
 * them refuses both.
 */
export const declaresDefaultPrivileges = (
  databases: readonly DatabaseSchema[],
  procedures: readonly { readonly _tag: string }[] = [],
): boolean =>
  databases.some((database) => database.defaultPrivileges?.length) ||
  procedures.some((procedure) => procedure._tag === "SetDefaultPrivileges");

/** The targets of a model's own comments; externals are not included. */
const commentTargets = (database: Partial<DatabaseSchema>): readonly CommentTarget[] => {
  const targets: CommentTarget[] = [];
  const add = (item: { readonly comment?: string }, target: () => CommentTarget) => {
    if (item.comment !== undefined) {
      targets.push(target());
    }
  };
  for (const item of database.namespaces ?? []) {
    add(item, () => ({ identity: item.identity, kind: "namespace" }));
  }
  for (const item of database.extensions ?? []) {
    add(item, () => ({ kind: "extension", name: item.name }));
  }
  for (const item of database.enums ?? []) {
    add(item, () => ({ identity: item.identity, kind: "enum" }));
  }
  for (const table of database.tables ?? []) {
    const { identity } = table;
    const constraints = (items: readonly Constraint[] | undefined) => {
      for (const item of items ?? []) {
        add(item, () => ({
          constraint: { kind: item.kind, properties: item.properties },
          kind: "constraint",
          table: identity,
        }));
      }
    };
    add(table, () => ({ identity, kind: "table" }));
    for (const column of table.columns ?? []) {
      add(column, () => ({ column: column.key, kind: "column", table: identity }));
      constraints(column.constraints);
    }
    constraints(table.constraints);
    for (const index of table.indexes ?? []) {
      add(index, () => ({ index: index.key, kind: "index", table: identity }));
    }
  }
  for (const view of database.views ?? []) {
    add(view, () => ({ identity: view.identity, kind: "view" }));
    for (const column of Object.keys(view.columnComments ?? {})) {
      targets.push({ column, kind: "viewColumn", view: view.identity });
    }
  }
  for (const item of database.triggers ?? []) {
    add(item, () => ({ kind: "trigger", name: item.identity.name, target: item.target }));
  }
  for (const item of database.sequences ?? []) {
    add(item, () => ({ identity: item.identity, kind: "sequence" }));
  }
  for (const item of database.eventTriggers ?? []) {
    add(item, () => ({ kind: "eventTrigger", name: item.name }));
  }
  for (const item of database.languages ?? []) {
    add(item, () => ({ kind: "language", name: item.name }));
  }
  for (const item of database.transforms ?? []) {
    add(item, () => ({ kind: "transform", language: item.language, type: item.type }));
  }
  for (const item of database.accessMethods ?? []) {
    add(item, () => ({ kind: "accessMethod", name: item.name }));
  }
  for (const item of database.publications ?? []) {
    add(item, () => ({ kind: "publication", name: item.name }));
  }
  for (const item of database.subscriptions ?? []) {
    add(item, () => ({ kind: "subscription", name: item.name }));
  }
  for (const item of database.conversions ?? []) {
    add(item, () => ({ identity: item.identity, kind: "conversion" }));
  }
  for (const item of database.operators ?? []) {
    add(item, () => ({
      identity: item.identity,
      kind: "operator",
      ...(item.left === undefined ? {} : { left: item.left }),
      right: item.right,
    }));
  }
  for (const item of database.casts ?? []) {
    add(item, () => ({ kind: "cast", source: item.source, target: item.target }));
  }
  for (const item of database.foreignData ?? []) {
    // A user mapping has no comment.
    if (item.kind !== "userMapping") {
      add(item, () => ({ kind: item.kind, name: item.name }));
    }
  }
  for (const item of database.textSearch ?? []) {
    add(item, () => ({ identity: item.identity, kind: textSearchTargetKind[item.kind] }));
  }
  for (const family of database.operatorFamilies ?? []) {
    add(family, () => ({
      identity: family.identity,
      kind: "operatorFamily",
      method: family.method,
    }));
    for (const operatorClass of family.classes ?? []) {
      add(operatorClass, () => ({
        identity: operatorClass.identity,
        kind: "operatorClass",
        method: family.method,
      }));
    }
  }
  for (const item of database.rules ?? []) {
    add(item, () => ({ kind: "rule", name: item.name, target: item.target }));
  }
  for (const item of database.policies ?? []) {
    add(item, () => ({ kind: "policy", name: item.name, target: item.target }));
  }
  for (const item of database.statistics ?? []) {
    add(item, () => ({ identity: item.identity, kind: "statistics" }));
  }
  for (const item of database.functions ?? []) {
    add(item, () => ({ identity: item.identity, kind: "function", signature: item.signature }));
  }
  return targets;
};

/**
 * Every commented object of the models, externals included, and of `targets` (for example those of
 * `SetComment` procedures), each listed once by its label. A dialect without comments refuses them.
 */
export const commentObjects = (
  databases: readonly DatabaseSchema[],
  targets: readonly CommentTarget[] = [],
): readonly CommentObject[] => {
  const found = new Map<string, CommentObject>();
  const all = [
    ...databases.flatMap((database) => [
      ...commentTargets(database),
      ...commentTargets(database.externals ?? {}),
    ]),
    ...targets,
  ];
  for (const target of all) {
    const object = commentObject(target);
    found.set(object.label, object);
  }
  return [...found.values()];
};

export const namespaceKey = (namespace: NamespaceIdentity): string =>
  JSON.stringify([namespace.catalog ?? null, namespace.name]);

/** The namespace that contains an object, or undefined when its identity has no schema level. */
export const namespaceOf = (identity: TableIdentity): NamespaceIdentity | undefined =>
  identity.schema === undefined
    ? undefined
    : identity.catalog === undefined
      ? { name: identity.schema }
      : { catalog: identity.catalog, name: identity.schema };

/** Object property insertion order is not semantic; array order is retained. */
export const schemaValueEqual = (before: SchemaValue, after: SchemaValue): boolean => {
  if (before === after) {
    return true;
  }
  if (
    before === null ||
    after === null ||
    typeof before !== "object" ||
    typeof after !== "object"
  ) {
    return false;
  }
  if (Array.isArray(before) || Array.isArray(after)) {
    return (
      Array.isArray(before) &&
      Array.isArray(after) &&
      before.length === after.length &&
      before.every((value, index) => schemaValueEqual(value, after[index]!))
    );
  }
  const left = before as { readonly [key: string]: SchemaValue };
  const right = after as { readonly [key: string]: SchemaValue };
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && schemaValueEqual(left[key]!, right[key]!))
  );
};
