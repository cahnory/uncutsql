// Where each statement and expression names an object that lives in a schema, and the one walk that
// gives those names a schema: for the elements of `CREATE SCHEMA` (`schema-elements.ts`) and for the
// statements that run under another `search_path` (`search-path.ts`, planner decision S7 of PGS-03).
import { isRecord } from "@uncutsql/core/utils";

import type { Statement } from "../codecs/schema.ts";
import { isBuiltinTypeName, isUserTypeName, regclassName } from "../codecs/type-name.ts";
import { extensionType } from "./extensions/catalog.ts";
import { parseRegclass, regclassLiteral } from "./sequences.ts";
import { textSearchConstants, writtenTextSearchName } from "./text-search-uses.ts";
import { rewriteReferences } from "./views.ts";

type Json = Readonly<Record<string, unknown>>;

/** What a name denotes. */
export type NameKind =
  | "built-in type"
  | "collation"
  | "conversion"
  | "extension"
  | "function"
  /** Its own creation schema, whatever that of its range type. */
  | "multirange type"
  | "operator"
  | "operator class"
  | "operator family"
  | "relation"
  | "statistics object"
  | "text search configuration"
  | "text search dictionary"
  | "text search parser"
  | "text search template"
  | "type";

/** The schema a name written without one is in; `undefined` leaves the name as written. */
export interface NameSchemas {
  /** The schema of an object the statement creates. */
  readonly created: (kind: NameKind, name: string) => string | undefined;
  /** `CURRENT_SCHEMA`; absent, it stays as written. */
  readonly current?: () => string | undefined;
  /**
   * The schema of an object the statement refers to. `node` holds the name and says which routine
   * or operator is meant; absent for an operator that a keyword form looks up.
   */
  readonly named: (
    kind: NameKind,
    name: string,
    node?: Readonly<Record<string, unknown>>,
  ) => string | undefined;
}

/** A place that holds names of one kind. */
interface Place {
  /** The fields that lead to the named records, a record or a list; absent, the node itself. */
  readonly at?: string;
  readonly created?: true;
  readonly kind: NameKind;
  /** The field of the name: `name` unless given. */
  readonly name?: string;
  /** A routine that takes no argument, as the one a trigger executes. */
  readonly noArguments?: true;
  /** The field of the schema: `schema` unless given. */
  readonly schema?: string;
}

type Places = readonly Place[] | ((node: Json) => readonly Place[]);

const none: Places = [];
const relation: Places = [{ kind: "relation" }];
const onTable: Places = [{ kind: "relation", name: "table" }];
const type: Places = [{ kind: "type" }];
const newType: Places = [{ created: true, kind: "type" }];
const named = (kind: NameKind): Place => ({ kind });
const created = (kind: NameKind): Place => ({ created: true, kind });
const at = (kind: NameKind, ...fields: readonly string[]): readonly Place[] =>
  fields.map((field) => ({ at: field, kind }));

const commentKinds: Readonly<Record<string, Place>> = {
  AGGREGATE: named("function"),
  COLLATION: named("collation"),
  COLUMN: { kind: "relation", name: "table" },
  CONSTRAINT: { kind: "relation", name: "table" },
  CONVERSION: named("conversion"),
  DOMAIN: named("type"),
  "DOMAIN CONSTRAINT": { kind: "type", name: "domain" },
  "FOREIGN TABLE": named("relation"),
  FUNCTION: named("function"),
  INDEX: named("relation"),
  "MATERIALIZED VIEW": named("relation"),
  OPERATOR: named("operator"),
  "OPERATOR CLASS": named("operator class"),
  "OPERATOR FAMILY": named("operator family"),
  POLICY: { kind: "relation", name: "table" },
  PROCEDURE: named("function"),
  ROUTINE: named("function"),
  RULE: { kind: "relation", name: "table" },
  SEQUENCE: named("relation"),
  STATISTICS: named("statistics object"),
  TABLE: named("relation"),
  "TEXT SEARCH CONFIGURATION": named("text search configuration"),
  "TEXT SEARCH DICTIONARY": named("text search dictionary"),
  "TEXT SEARCH PARSER": named("text search parser"),
  "TEXT SEARCH TEMPLATE": named("text search template"),
  TRIGGER: { kind: "relation", name: "table" },
  TYPE: named("type"),
  VIEW: named("relation"),
};

/** The object that a `COMMENT`, a `SECURITY LABEL` or an extension member names in `field`. */
const described =
  (field: string): Places =>
  (node) => {
    const kind = (node[field] as Json)["kind"] as string;
    const place = commentKinds[kind];
    return place === undefined ? [] : [{ ...place, at: field }];
  };

/** The targets of `GRANT` and `REVOKE`. */
const granted: Places = ({ target }) => {
  // `ALTER DEFAULT PRIVILEGES` names no object.
  const kind = isRecord(target) ? target["kind"] : undefined;
  return [
    { at: "target.objects", kind: kind === "DOMAIN" || kind === "TYPE" ? "type" : "relation" },
    { at: "target.routines", kind: "function" },
  ];
};

const textSearch =
  (make: (kind: NameKind) => Place): Places =>
  (node) => [make(`text search ${node["kind"] as "configuration"}`)];

const isTemporary = ({ persistence }: Json): boolean =>
  persistence === "TEMP" || persistence === "TEMPORARY";

/** A table, view or sequence: a temporary one is created in `pg_temp` whatever the path. */
const newRelation =
  (...others: readonly Place[]): Places =>
  (node) => [
    ...(isTemporary(node) || node["temporary"] === true ? [] : [created("relation")]),
    ...others,
  ];

const tableNames: readonly Place[] = [
  ...at("relation", "inherits", "partitionOf.parent"),
  ...at("type", "ofType"),
];

const operatorFunctions = at("function", "function", "join", "restrict");
const operatorLinks = at("operator", "commutator", "negator");
// PostgreSQL creates a shell for a missing commutator or negator where it creates operators.
const newOperatorLinks = operatorLinks.map((place): Place => ({ ...place, created: true }));
const triggerFunction = at("function", "function").map((place): Place => ({
  ...place,
  noArguments: true,
}));

/**
 * The names of each statement that its nodes (`nodeNames`), its type names and its clauses do not
 * give. A new statement does not type without an entry. `DECLARE EXTERNAL` is no PostgreSQL
 * statement: its names do not follow the path.
 */
const statementNames: Readonly<Record<Statement["_tag"], Places>> = {
  AlterCollationOwner: [named("collation")],
  AlterCollationRefreshVersion: [named("collation")],
  AlterCollationRename: [named("collation")],
  AlterCollationSetSchema: [named("collation")],
  AlterConversionOwner: [named("conversion")],
  AlterConversionRename: [named("conversion")],
  AlterConversionSetSchema: [named("conversion")],
  AlterDatabase: none,
  AlterDatabaseOwner: none,
  AlterDatabaseRefreshCollationVersion: none,
  AlterDatabaseRename: none,
  AlterDatabaseSetting: none,
  AlterDatabaseTablespace: none,
  AlterDefaultPrivileges: none,
  AlterDomainAddConstraint: type,
  AlterDomainDropConstraint: type,
  AlterDomainDropDefault: type,
  AlterDomainDropNotNull: type,
  AlterDomainOwner: type,
  AlterDomainRename: type,
  AlterDomainRenameConstraint: type,
  AlterDomainSetDefault: type,
  AlterDomainSetNotNull: type,
  AlterDomainSetSchema: type,
  AlterDomainValidateConstraint: type,
  AlterEventTriggerOwner: none,
  AlterEventTriggerRename: none,
  AlterEventTriggerState: none,
  AlterExtensionMember: described("member"),
  AlterExtensionSetSchema: none,
  AlterExtensionUpdate: none,
  AlterForeignDataWrapper: at("function", "handler", "validator"),
  AlterForeignDataWrapperOwner: none,
  AlterForeignDataWrapperRename: none,
  AlterFunction: [named("function")],
  AlterFunctionDependsOn: [named("function")],
  AlterFunctionOwner: [named("function")],
  AlterFunctionRename: [named("function")],
  AlterFunctionSetSchema: [named("function")],
  AlterGroupMembers: none,
  AlterIndex: relation,
  AlterIndexAttach: [named("relation"), ...at("relation", "partition")],
  AlterIndexDependsOn: relation,
  AlterIndexMoveAll: none,
  AlterIndexRename: relation,
  AlterLanguageOwner: none,
  AlterLanguageRename: none,
  AlterLargeObject: none,
  AlterMaterializedView: relation,
  AlterMaterializedViewDependsOn: relation,
  AlterMaterializedViewMoveAll: none,
  AlterOperatorClassOwner: [named("operator class")],
  AlterOperatorClassRename: [named("operator class")],
  AlterOperatorClassSetSchema: [named("operator class")],
  AlterOperatorFamilyAdd: [named("operator family")],
  AlterOperatorFamilyDrop: [named("operator family")],
  AlterOperatorFamilyOwner: [named("operator family")],
  AlterOperatorFamilyRename: [named("operator family")],
  AlterOperatorFamilySetSchema: [named("operator family")],
  AlterOperatorOwner: [named("operator")],
  AlterOperatorSet: [named("operator"), ...operatorLinks, ...operatorFunctions],
  AlterOperatorSetSchema: [named("operator")],
  AlterPolicyChange: onTable,
  AlterPolicyRename: onTable,
  AlterPublicationObjects: none,
  AlterPublicationOwner: none,
  AlterPublicationParameters: none,
  AlterPublicationRename: none,
  AlterRole: none,
  AlterRoleRename: none,
  AlterRoleSetting: none,
  AlterRuleRename: onTable,
  AlterSchemaOwner: none,
  AlterSchemaRename: none,
  AlterSequenceOptions: relation,
  AlterSequenceOwner: relation,
  AlterSequenceRename: relation,
  AlterSequenceSetPersistence: relation,
  AlterSequenceSetSchema: relation,
  AlterServer: none,
  AlterServerOwner: none,
  AlterServerRename: none,
  AlterStatisticsOwner: [named("statistics object")],
  AlterStatisticsRename: [named("statistics object")],
  AlterStatisticsSetSchema: [named("statistics object")],
  AlterStatisticsSetTarget: [named("statistics object")],
  AlterSubscriptionConnection: none,
  AlterSubscriptionOwner: none,
  AlterSubscriptionParameters: none,
  AlterSubscriptionPublications: none,
  AlterSubscriptionRefresh: none,
  AlterSubscriptionRename: none,
  AlterSubscriptionSkip: none,
  AlterSubscriptionState: none,
  AlterSystem: none,
  AlterTable: onTable,
  AlterTableMoveAll: none,
  AlterTablespaceOptions: none,
  AlterTablespaceOwner: none,
  AlterTablespaceRename: none,
  AlterTextSearchDictionary: [named("text search dictionary")],
  AlterTextSearchMapping: [
    named("text search configuration"),
    ...at("text search dictionary", "dictionaries", "new", "old"),
  ],
  AlterTextSearchOwner: textSearch(named),
  AlterTextSearchRename: textSearch(named),
  AlterTextSearchSetSchema: textSearch(named),
  AlterTriggerDependsOn: onTable,
  AlterTriggerRename: onTable,
  AlterTypeAddValue: type,
  AlterTypeAttributes: type,
  AlterTypeOwner: type,
  AlterTypeRename: type,
  AlterTypeRenameAttribute: type,
  AlterTypeRenameValue: type,
  AlterTypeSet: [
    named("type"),
    ...at("function", "analyze", "receive", "send", "subscript", "typmodIn", "typmodOut"),
  ],
  AlterTypeSetSchema: type,
  AlterUserMapping: none,
  AlterView: relation,
  Analyze: at("relation", "tables"),
  Begin: none,
  Call: [named("function")],
  Checkpoint: none,
  CloseAllCursors: none,
  CloseCursor: none,
  Cluster: onTable,
  CommentOn: described("target"),
  Commit: none,
  CommitPrepared: none,
  // The query and the `WHERE` condition are reached by the walk.
  CopyFrom: relation,
  CopyTo: ({ name }) => (name === undefined ? none : relation),
  CreateAccessMethod: at("function", "handler"),
  CreateAggregate: [created("function")],
  CreateBaseType: [
    created("type"),
    ...at(
      "function",
      "analyze",
      "input",
      "output",
      "receive",
      "send",
      "subscript",
      "typmodIn",
      "typmodOut",
    ),
  ],
  CreateCast: at("function", "function"),
  CreateCollation: [created("collation")],
  CreateCollationFrom: [created("collation"), ...at("collation", "from")],
  CreateCompositeType: newType,
  CreateConversion: [created("conversion"), ...at("function", "function")],
  CreateDatabase: none,
  CreateDomain: newType,
  CreateEnumType: newType,
  CreateEventTrigger: triggerFunction,
  CreateExtension: [created("extension")],
  CreateForeignDataWrapper: at("function", "handler", "validator"),
  CreateForeignTable: [created("relation"), ...tableNames],
  CreateFunction: [created("function")],
  CreateIndex: onTable,
  CreateLanguage: at("function", "handler", "inline", "validator"),
  CreateOperator: [created("operator"), ...newOperatorLinks, ...operatorFunctions],
  CreateOperatorClass: [created("operator class"), ...at("operator family", "family")],
  CreateOperatorFamily: [created("operator family")],
  CreatePolicy: onTable,
  CreatePublication: none,
  CreateRangeType: [
    created("type"),
    { at: "multirangeTypeName", created: true, kind: "multirange type" },
    ...at("function", "canonical", "subtypeDiff"),
    ...at("operator class", "subtypeOpclass"),
  ],
  CreateRole: none,
  CreateRule: onTable,
  CreateSchema: none,
  CreateSequence: newRelation(),
  CreateServer: none,
  CreateShellType: newType,
  // Without a name, the statistics object takes the schema of its table.
  CreateStatistics: [
    created("statistics object"),
    { kind: "relation", name: "table", schema: "tableSchema" },
  ],
  CreateSubscription: none,
  CreateTable: newRelation(...tableNames),
  CreateTableAs: newRelation(),
  CreateTablespace: none,
  CreateTemporaryTable: none,
  CreateTextSearchConfiguration: [
    created("text search configuration"),
    ...at("text search configuration", "copy"),
    ...at("text search parser", "parser"),
  ],
  CreateTextSearchDictionary: [
    created("text search dictionary"),
    ...at("text search template", "template"),
  ],
  CreateTextSearchParser: [
    created("text search parser"),
    ...at("function", "end", "gettoken", "headline", "lextypes", "start"),
  ],
  CreateTextSearchTemplate: [created("text search template"), ...at("function", "init", "lexize")],
  CreateTransform: at("function", "fromSql", "toSql"),
  CreateTrigger: [
    { kind: "relation", name: "table" },
    ...at("relation", "from"),
    ...triggerFunction,
  ],
  CreateUserMapping: none,
  CreateView: newRelation(),
  Deallocate: none,
  DeallocateAll: none,
  DeclareCursor: none,
  DeclareExternalDatabase: none,
  DeclareExternalExtension: none,
  DeclareExternalForeignDataWrapper: none,
  DeclareExternalFunction: none,
  DeclareExternalPublication: none,
  DeclareExternalRole: none,
  DeclareExternalServer: none,
  DeclareExternalTable: none,
  DeclareExternalTablespace: none,
  DeclareExternalType: none,
  Delete: relation,
  Discard: none,
  Do: none,
  DropAccessMethod: none,
  DropCast: none,
  DropCollation: at("collation", "collations"),
  DropConversion: [named("conversion")],
  DropDatabase: none,
  DropDomain: at("type", "domains"),
  DropEventTrigger: none,
  DropExtension: none,
  DropForeignDataWrapper: none,
  DropForeignTable: at("relation", "tables"),
  DropFunction: at("function", "functions"),
  DropIndex: at("relation", "indexes"),
  DropLanguage: none,
  DropOperator: at("operator", "operators"),
  DropOperatorClass: [named("operator class")],
  DropOperatorFamily: [named("operator family")],
  DropOwned: none,
  DropPolicy: onTable,
  DropPublication: none,
  DropRole: none,
  DropRule: onTable,
  DropSchema: none,
  DropSequence: at("relation", "sequences"),
  DropServer: none,
  DropStatistics: at("statistics object", "names"),
  DropSubscription: none,
  DropTable: at("relation", "tables"),
  DropTablespace: none,
  DropTextSearch: textSearch((kind) => ({ at: "names", kind })),
  DropTransform: none,
  DropTrigger: onTable,
  DropType: at("type", "types"),
  DropUserMapping: none,
  DropView: at("relation", "views"),
  Execute: none,
  // The explained statement is read as itself.
  Explain: none,
  Fetch: none,
  GrantPrivileges: granted,
  GrantRole: none,
  // The tables of the filter are those of the remote server.
  ImportForeignSchema: none,
  Insert: relation,
  Listen: none,
  Load: none,
  LockTable: at("relation", "tables"),
  Merge: relation,
  Notify: none,
  Prepare: none,
  PrepareTransaction: none,
  QueryStatement: none,
  ReassignOwned: none,
  RefreshMaterializedView: relation,
  Reindex: ({ kind }) => (kind === "INDEX" || kind === "TABLE" ? relation : none),
  Release: none,
  ResetAllSettings: none,
  ResetRole: none,
  ResetSessionAuthorization: none,
  ResetSetting: none,
  RevokePrivileges: granted,
  RevokeRole: none,
  Rollback: none,
  RollbackPrepared: none,
  Savepoint: none,
  SecurityLabel: described("target"),
  SequencePositionCopy: at("relation", "source", "target"),
  // `model/set-constraints.ts` searches the path itself.
  SetConstraints: none,
  SetRole: none,
  SetSessionAuthorization: none,
  SetSessionCharacteristics: none,
  SetSetting: none,
  SetTransaction: none,
  ShowAllSettings: none,
  ShowSetting: none,
  Truncate: at("relation", "tables"),
  Unlisten: none,
  Update: relation,
  Vacuum: at("relation", "tables"),
};

/**
 * The names of the nodes that statements and queries hold, by tag. A `TableReference` is not here:
 * `rewriteReferences` tells it from the name of a CTE.
 */
const nodeNames: Readonly<Record<string, Places>> = {
  AttachPartition: at("relation", "partition"),
  BinaryExpression: [{ kind: "operator", name: "operator" }],
  CollateExpression: [{ kind: "collation", name: "collation" }],
  ColumnTypeReference: onTable,
  DetachPartition: at("relation", "partition"),
  ForeignKey: onTable,
  Function: [named("function")],
  FunctionCall: [named("function")],
  Inherit: at("relation", "parent"),
  Like: at("relation", "source"),
  NoInherit: at("relation", "parent"),
  Of: at("type", "type"),
  OwnedBy: [{ at: "owner", kind: "relation", name: "table" }],
  PublicationTable: onTable,
  QuantifiedComparison: [{ kind: "operator", name: "operator" }],
  QuantifiedSubquery: [{ kind: "operator", name: "operator" }],
  References: onTable,
  SelectCore: ({ into }) =>
    isRecord(into) && !isTemporary(into) ? [{ at: "into", created: true, kind: "relation" }] : [],
  SortOperator: [{ kind: "operator", name: "operator" }],
  Support: [named("function")],
  UnaryExpression: [{ kind: "operator", name: "operator" }],
};

/** The operators that the keyword forms look up by name. */
const keywordOperators: Readonly<Record<string, (node: Json) => readonly string[]>> = {
  BetweenExpression: () => ["<=", ">="],
  CaseExpression: ({ operand }) => (operand === undefined ? [] : ["="]),
  ConditionalExpression: (node) => (node["function"] === "NULLIF" ? ["="] : []),
  DistinctExpression: () => ["="],
  InExpression: () => ["=", "<>"],
  InSubquery: () => ["=", "<>"],
  Join: ({ natural, using }) => (natural === true || using !== undefined ? ["="] : []),
  PatternExpression: ({ negated, operator }) =>
    operator === "SIMILAR TO"
      ? [negated === true ? "!~" : "~"]
      : [`${negated === true ? "!" : ""}~~${operator === "ILIKE" ? "*" : ""}`],
};

/** The operators that `LIKE ANY` and its twins look up by name; the word itself takes no schema. */
export const wordOperators: Readonly<Record<string, string>> = {
  ILIKE: "~~*",
  LIKE: "~~",
  "NOT ILIKE": "!~~*",
  "NOT LIKE": "!~~",
};

/** The named clauses without tag, by the field that holds them in any node. */
const clauseNames: Readonly<Record<string, readonly Place[]>> = {
  function: [named("function")],
  opclass: [named("operator class")],
  // Of an exclusion constraint, and of a member of an operator class.
  operator: [{ kind: "operator", name: "operator" }, named("operator")],
  orderBy: [named("operator family")],
  sample: [{ kind: "function", name: "method" }],
  using: [{ kind: "operator", name: "operator" }],
};

/** The fields that hold type names, or a list of them. */
const typeFields: ReadonlySet<string> = new Set(["element", "like", "subtype", "type", "types"]);

const sequenceFunctions: ReadonlySet<unknown> = new Set(["currval", "nextval", "setval"]);

/** `node` with its name at `place` in the schema `schemas` gives. */
const placed = (node: Json, place: Place, schemas: NameSchemas): Json => {
  const { created: isNew, kind, name: field = "name", schema: schemaField = "schema" } = place;
  const use = place.noArguments === true ? { arguments: [] } : node;
  const name = node[field];
  if (typeof name !== "string" || node[schemaField] !== undefined) {
    return node;
  }
  if (kind === "operator" && Object.hasOwn(wordOperators, name)) {
    schemas.named(kind, wordOperators[name]!);
    return node;
  }
  const schema = isNew === true ? schemas.created(kind, name) : schemas.named(kind, name, use);
  return schema === undefined ? node : { ...node, [schemaField]: schema };
};

/** `node` with the records that `path` leads to changed; a word (`NONE`) or an absent field is not one. */
const changedAt = (
  node: unknown,
  path: readonly string[],
  change: (record: Json) => Json,
): unknown => {
  if (Array.isArray(node)) {
    return node.map((item) => changedAt(item, path, change));
  }
  if (!isRecord(node)) {
    return node;
  }
  const [field, ...rest] = path;
  return field === undefined
    ? change(node)
    : node[field] === undefined
      ? node
      : { ...node, [field]: changedAt(node[field], rest, change) };
};

/** A string constant that names a relation as `regclass` reads it. */
const relationText = (value: string, schemas: NameSchemas): string => {
  const written = parseRegclass(value);
  if (written === undefined || written.schema !== undefined) {
    return value;
  }
  const schema = schemas.named("relation", written.name);
  return schema === undefined ? value : regclassLiteral({ name: written.name, schema });
};

/** The first argument of a sequence function, or the operand of a cast to `regclass`. */
const relationConstant = (argument: unknown, schemas: NameSchemas): unknown =>
  !isRecord(argument)
    ? argument
    : argument["_tag"] === "CastExpression"
      ? { ...argument, expression: relationConstant(argument["expression"], schemas) }
      : argument["_tag"] === "StringLiteral"
        ? { ...argument, value: relationText(String(argument["value"]), schemas) }
        : argument;

const isRegclass = (value: unknown): boolean =>
  isRecord(value) && value["name"] === regclassName && !isUserTypeName(value);

/** The `regclass` texts of `node` itself. */
const withRelationTexts = (node: Json, schemas: NameSchemas): Json => {
  switch (node["_tag"]) {
    case "CastExpression":
      return isRegclass(node["type"]) ? (relationConstant({ ...node }, schemas) as Json) : node;
    case "FunctionCall": {
      const list = node["arguments"];
      if (
        !sequenceFunctions.has(node["name"]) ||
        (node["schema"] !== undefined && node["schema"] !== "pg_catalog") ||
        !Array.isArray(list) ||
        list.length === 0
      ) {
        return node;
      }
      const [first, ...rest] = list as readonly unknown[];
      return { ...node, arguments: [relationConstant(first, schemas), ...rest] };
    }
    case "TypedLiteral":
      return isRegclass(node["type"])
        ? { ...node, value: relationText(String(node["value"]), schemas) }
        : node;
    default:
      return node;
  }
};

/** A type name in the schema of its type. */
const typeName = (value: Json, schemas: NameSchemas): Json => {
  const name = value["name"];
  if (typeof name !== "string" || value["schema"] !== undefined) {
    return value;
  }
  if (isBuiltinTypeName(value as { readonly name: string })) {
    schemas.named("built-in type", name);
    return value;
  }
  return isUserTypeName(value) || extensionType(name) !== undefined
    ? placed(value, { kind: "type" }, schemas)
    : value;
};

const walk = (value: unknown, field: string | undefined, schemas: NameSchemas): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => walk(item, field, schemas));
  }
  if (!isRecord(value)) {
    return value;
  }
  const tag = value["_tag"];
  let node: Json = value;
  /** The fields the places of the statement or node have read. */
  const read = new Set<string>();
  if (tag === undefined && field !== undefined && typeFields.has(field)) {
    node = typeName(node, schemas);
  } else if (isUserTypeName(node)) {
    return typeName(node, schemas);
  }
  if (typeof tag === "string") {
    if (tag === "PublicationSchema" && node["current"] === true) {
      const schema = schemas.current?.();
      return schema === undefined ? node : { _tag: tag, schema };
    }
    const places =
      statementNames[tag as Statement["_tag"]] ??
      (Object.hasOwn(nodeNames, tag) ? nodeNames[tag]! : none);
    for (const place of typeof places === "function" ? places(node) : places) {
      if (place.at !== undefined) {
        read.add(place.at);
      }
      node = changedAt(node, place.at?.split(".") ?? [], (record) =>
        placed(record, place, schemas),
      ) as Json;
    }
    node = withRelationTexts(node, schemas);
    (Object.hasOwn(keywordOperators, tag) ? keywordOperators[tag]!(node) : []).forEach((name) =>
      schemas.named("operator", name),
    );
    for (const constant of textSearchConstants(node, [])) {
      const written = writtenTextSearchName(constant.text);
      if (written !== undefined && written.schema === undefined) {
        const schema = schemas.named(`text search ${constant.kind}`, written.name);
        node =
          schema === undefined
            ? node
            : constant.replace(regclassLiteral({ name: written.name, schema }));
      }
    }
  }
  for (const [key, places] of Object.entries(clauseNames)) {
    const clause = node[key];
    if (!read.has(key) && isRecord(clause) && clause["_tag"] === undefined) {
      node = {
        ...node,
        [key]: places.reduce((item, place) => placed(item, place, schemas), clause as Json),
      };
    }
  }
  if (tag !== "CollateExpression") {
    node = placed(
      node,
      { kind: "collation", name: "collation", schema: "collationSchema" },
      schemas,
    );
  }
  const cast = tag === "CreateCast" || tag === "DropCast" || node["kind"] === "CAST";
  // A temporary table is created in `pg_temp` whatever the path.
  const inner = tag === "CreateTemporaryTable" ? { ...schemas, created: () => undefined } : schemas;
  return Object.fromEntries(
    Object.entries(node).map(([key, item]) => [
      key,
      walk(item, cast && (key === "source" || key === "target") ? "type" : key, inner),
    ]),
  );
};

/**
 * `statement` with each name written without schema in the schema `schemas` gives it. The name of
 * a CTE, an alias and `excluded` name no object. The bodies that routines hold as text are not read.
 */
export const qualifyNames = <Node>(statement: Node, schemas: NameSchemas): Node =>
  walk(
    rewriteReferences(statement, (reference, cte) =>
      cte ? reference : placed(reference, { kind: "relation", name: "table" }, schemas),
    ),
    undefined,
    schemas,
  ) as Node;
