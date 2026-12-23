// Comments of ADR 0029 Decision 1: the object a `COMMENT ON` names, the folding of its text into
// the model, and the statements that write a model's comments back.
import { Effect, Result } from "effect";

import {
  functionKey,
  NotModelledYet,
  operatorFamilyKey,
  operatorKey,
  policyKey,
  ruleKey,
  tableKey,
  textSearchKey,
} from "@uncutsql/core";
import type {
  Constraint,
  DatabaseAccessMethod,
  DatabaseCast,
  DatabaseCollation,
  DatabaseConversion,
  DatabaseDomain,
  DatabaseEnum,
  DatabaseEventTrigger,
  DatabaseExtension,
  DatabaseForeignData,
  DatabaseFunction,
  DatabaseIndex,
  DatabaseLanguage,
  DatabaseNamespace,
  DatabaseOperator,
  DatabaseOperatorFamily,
  DatabasePolicy,
  DatabasePublication,
  DatabaseRule,
  DatabaseSchema,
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
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import type { CommentOn, CommentTarget } from "../codecs/comment.ts";
import { isCatalogTypeName, typeNames } from "../codecs/type-name.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { identitySequenceOf, namedConstraints } from "../migration/names.ts";
import { accessMethodSource } from "./access-methods.ts";
import { aggregateSignatureOf } from "./aggregates.ts";
import { commentStatements } from "./comment-statements.ts";
import { hasOwnIndex } from "./constraints.ts";
import { conversionSource } from "./conversions.ts";
import { dataTypeLabel } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { resolveDatabase } from "./databases.ts";
import type { DatabaseScope } from "./databases.ts";
import { castKey, existingCast } from "./declared-casts.ts";
import { domainChecks, domainConstraintNames, notNullOf } from "./domains.ts";
import { extensionByName, extensionFunctions, extensionType } from "./extensions/catalog.ts";
import { defaultExtension, extensionSchema } from "./extensions/declarations.ts";
import type { ExtensionScope } from "./extensions/types.ts";
import { isExternalForeignData, serverId, wrapperId, wrapperSource } from "./foreign-data.ts";
import { isForeignTable } from "./foreign-tables.ts";
import {
  aggregateInputs,
  functionModel,
  isAggregate,
  isProcedure,
  resolveRoutine,
  typeSyntax,
  typeValue,
} from "./functions.ts";
import type { RoutineName } from "./functions.ts";
import { defaultNamespace, relationIdentity } from "./identity.ts";
import { languageSource, routineLanguage } from "./languages.ts";
import { findClass, findFamily } from "./operator-families.ts";
import { operatorOperands, operatorSignature, operatorSource, operatorText } from "./operators.ts";
import { resolvePlainRole } from "./roles.ts";
import type { RoleScope } from "./roles.ts";
import { transformId, typeText } from "./routine-transforms.ts";
import { tablespaceKind } from "./tablespaces.ts";
import type { TablespaceScope } from "./tablespaces.ts";
import { textSearchSource } from "./text-search.ts";
import { viewColumns } from "./triggers.ts";
import { isMaterialized, viewIndexesOption } from "./views.ts";

/** The objects of a schema document that a comment can name, as read so far. */
export interface CommentState {
  readonly accessMethods: ReadonlyMap<string, DatabaseAccessMethod>;
  readonly casts: ReadonlyMap<string, DatabaseCast>;
  readonly collations: ReadonlyMap<string, DatabaseCollation>;
  readonly conversions: ReadonlyMap<string, DatabaseConversion>;
  /** The databases that exist at the statement. */
  readonly databases: DatabaseScope;
  readonly domains: ReadonlyMap<string, DatabaseDomain>;
  readonly enums: ReadonlyMap<string, DatabaseEnum>;
  readonly eventTriggers: ReadonlyMap<string, DatabaseEventTrigger>;
  readonly extensions: readonly DatabaseExtension[];
  readonly extensionScope: ExtensionScope;
  readonly externalEnums: ReadonlyMap<string, DatabaseEnum>;
  readonly externalExtensions: readonly DatabaseExtension[];
  readonly externalForeignData: readonly DatabaseForeignData[];
  readonly externalFunctions: readonly DatabaseFunction[];
  readonly externalPublications: readonly DatabasePublication[];
  readonly externalTables: readonly DatabaseTable[];
  readonly foreignData: ReadonlyMap<string, DatabaseForeignData>;
  readonly functions: ReadonlyMap<string, DatabaseFunction>;
  readonly indexes: ReadonlyMap<string, { readonly index: DatabaseIndex; readonly table: string }>;
  readonly languages: ReadonlyMap<string, DatabaseLanguage>;
  readonly namespaces: ReadonlyMap<string, DatabaseNamespace>;
  readonly operatorFamilies: ReadonlyMap<string, DatabaseOperatorFamily>;
  readonly operators: ReadonlyMap<string, DatabaseOperator>;
  readonly policies: ReadonlyMap<string, DatabasePolicy>;
  readonly publications: ReadonlyMap<string, DatabasePublication>;
  /** The roles that exist at the statement. */
  readonly roles: RoleScope;
  readonly rules: ReadonlyMap<string, DatabaseRule>;
  /** Every schema the whole document creates, with the predefined ones. */
  readonly schemas: ReadonlySet<string>;
  readonly sequences: ReadonlyMap<string, DatabaseSequence>;
  readonly statistics: ReadonlyMap<string, DatabaseStatistics>;
  readonly subscriptions: ReadonlyMap<string, DatabaseSubscription>;
  readonly tables: ReadonlyMap<string, DatabaseTable>;
  /** The tablespaces that exist at the statement. */
  readonly tablespaces: TablespaceScope;
  readonly textSearch: ReadonlyMap<string, DatabaseTextSearchObject>;
  readonly transforms: ReadonlyMap<string, DatabaseTransform>;
  /** By `JSON.stringify([target table key, name])`. */
  readonly triggers: ReadonlyMap<string, DatabaseTrigger>;
  /** The composite and shell types, by table key. */
  readonly types: ReadonlyMap<string, DatabaseType>;
  readonly views: ReadonlyMap<string, DatabaseView>;
}

/** The comment slot a target names, or why it names none. `label` is the target as messages write it. */
export type CommentResolution =
  | { readonly label: string; readonly slot: string }
  | {
      readonly code: string;
      readonly label: string;
      readonly message: string;
      /** For `ExtensionObjectComment`: the extension and the slot of the object it provides. */
      readonly provided?: { readonly extension: string; readonly slot: readonly string[] };
    };

/** Whether a failed resolution means that no declaration was found. */
export const isUndeclared = (resolution: CommentResolution): boolean =>
  "code" in resolution && resolution.code.startsWith("Undeclared");

/** The comment slot of an object: its kind, then its key and, for a member, its name. */
export const slotOf = (...parts: readonly string[]): string => JSON.stringify(parts);

/** Names PostgreSQL also reads as built-in types, beyond the catalog and canonical spellings. */
const typeAliases: readonly string[] = ["char", "decimal", "int", "varchar"];

const isBuiltinType = (name: string): boolean =>
  isCatalogTypeName(name) ||
  (typeNames as readonly string[]).includes(name) ||
  typeAliases.includes(name);

const primaryOrUnique = (table: DatabaseTable, name: string) =>
  namedConstraints(table).some((item) => item.name === name && hasOwnIndex(item.kind));

type RelationKind =
  | "a foreign table"
  | "a materialized view"
  | "a sequence"
  | "a table"
  | "a view"
  | "an identity sequence"
  | "an index"
  | "the index of a constraint";

/** What the relation name `identity` stands for, implicit relations included. */
const relationKind = (identity: TableIdentity, state: CommentState): RelationKind | undefined => {
  const key = tableKey(identity);
  const table = state.tables.get(key);
  if (table !== undefined) {
    return isForeignTable(table) ? "a foreign table" : "a table";
  }
  const view = state.views.get(key);
  if (view !== undefined) {
    return isMaterialized(view) ? "a materialized view" : "a view";
  }
  if (state.sequences.has(key)) {
    return "a sequence";
  }
  if (state.indexes.has(key)) {
    return "an index";
  }
  for (const table of state.tables.values()) {
    if (table.identity.schema !== identity.schema) {
      continue;
    }
    if (primaryOrUnique(table, identity.name)) {
      return "the index of a constraint";
    }
    if (identitySequenceOf([table], key) !== undefined) {
      return "an identity sequence";
    }
  }
  return undefined;
};

const qualified = (name: string, schema: string | undefined): string =>
  `${schema ?? defaultNamespace}.${name}`;

type RoutineTarget = Extract<
  CommentTarget,
  { readonly kind: "AGGREGATE" | "FUNCTION" | "PROCEDURE" | "ROUTINE" }
>;

/** The routine a target names, as `resolveRoutine` reads it. */
const routineName = (target: RoutineTarget): RoutineName => ({
  name: target.name,
  ...(target.schema === undefined ? {} : { schema: target.schema }),
  ...(target.kind === "AGGREGATE"
    ? { signature: target.signature }
    : target.arguments === undefined
      ? {}
      : { arguments: target.arguments }),
});

/** The input arguments of a target that names them: an aggregate's, or a written list. */
const targetArguments = (target: RoutineTarget): RoutineName["arguments"] => {
  if (target.kind !== "AGGREGATE") {
    return target.arguments;
  }
  const inputs = aggregateInputs(target.signature);
  return "inputs" in inputs ? inputs.inputs : undefined;
};

/** The `signature` of a routine target: argument names and modes (but `OUT`) do not take part (ADR 0023). */
const targetFunction = (target: RoutineTarget) =>
  functionModel({
    _tag: "CreateFunction",
    arguments: (targetArguments(target) ?? []).map(({ mode, type }) => ({
      type: type as TypeName,
      ...(mode === "OUT" ? { mode } : {}),
    })),
    name: target.name,
    options: [],
    orReplace: false,
    ...(target.schema === undefined ? {} : { schema: target.schema }),
  });

/** The kind words of a target as messages write them. */
const kindText = (target: CommentTarget): string =>
  target.kind === "DOMAIN CONSTRAINT" ? "CONSTRAINT" : target.kind;

const typeLabelOf = (type: TypeName): string => (type as { readonly name?: string }).name ?? "?";

/** The kind words of a text search target and the kind of the object. */
const textSearchKinds: Readonly<Record<string, DatabaseTextSearchObject["kind"]>> = {
  "TEXT SEARCH CONFIGURATION": "configuration",
  "TEXT SEARCH DICTIONARY": "dictionary",
  "TEXT SEARCH PARSER": "parser",
  "TEXT SEARCH TEMPLATE": "template",
};

/** The object `target` names in `state` (ADR 0029 Decision 1, "Folding" and "Diagnostics"). */
export const resolveComment = (target: CommentTarget, state: CommentState): CommentResolution => {
  let label: string;
  const found = (...parts: readonly string[]): CommentResolution => ({
    label,
    slot: slotOf(...parts),
  });
  const fail = (code: string, reason: string): CommentResolution => ({
    code,
    label,
    message: `COMMENT ON ${kindText(target)} ${label}: ${reason}`,
  });
  const invalid = (reason: string) => fail("InvalidCommentTarget", reason);
  const external = (what: string) =>
    fail(
      "ExternalObjectComment",
      `${what}; its comment belongs to the tool that owns it, so remove the statement`,
    );
  const unmanaged = (schema: string) =>
    external(`schema ${schema} is unmanaged: no CREATE SCHEMA declares it`);
  const extensionOwned = (extension: string, ...slot: readonly string[]): CommentResolution => ({
    ...fail(
      "ExtensionObjectComment",
      `it belongs to extension ${extension}, and its comment would be lost when the extension is created again`,
    ),
    provided: { extension, slot },
  });
  const declaresExtension = (extension: string, schema: string) =>
    [...state.extensions, ...state.externalExtensions].some(
      (item) => item.name === extension && extensionSchema(item) === schema,
    );
  const builtIn = () => invalid(`${label} is built in, which no schema file declares`);
  /** Why a schema-qualified object is not found: its schema is unmanaged, or no declaration gives it. */
  const missingIn = (schema: string, code: string, reason: string) =>
    state.schemas.has(schema) ? fail(code, reason) : unmanaged(schema);
  /** Why no managed relation has the name: external, in an unmanaged schema or undeclared. */
  const missing = (identity: TableIdentity, code: string, creator: string) => {
    const key = tableKey(identity);
    if (state.externalTables.some((table) => tableKey(table.identity) === key)) {
      return external(`${identity.schema}.${identity.name} is external`);
    }
    return state.schemas.has(identity.schema!)
      ? fail(code, `no earlier ${creator} declares ${identity.schema}.${identity.name}`)
      : unmanaged(identity.schema!);
  };

  switch (target.kind) {
    case "SCHEMA": {
      label = target.name;
      if (state.namespaces.has(target.name)) {
        return found("namespace", target.name);
      }
      const holdsExternals = [
        ...state.externalTables,
        ...state.externalFunctions,
        ...state.externalEnums.values(),
        ...state.externalExtensions.map((item) => ({ identity: { schema: item.schema } })),
      ].some((item) => item.identity.schema === target.name);
      return holdsExternals && !state.schemas.has(target.name)
        ? unmanaged(target.name)
        : fail("UndeclaredNamespace", `no earlier CREATE SCHEMA declares ${target.name}`);
    }
    case "EXTENSION": {
      label = target.name;
      if (state.extensions.some((item) => item.name === target.name)) {
        return found("extension", target.name);
      }
      return state.externalExtensions.some((item) => item.name === target.name)
        ? external(`extension ${target.name} is external`)
        : fail("UndeclaredExtension", `no earlier CREATE EXTENSION declares ${target.name}`);
    }
    case "TYPE": {
      const identity = relationIdentity(target.schema, target.name);
      const key = tableKey(identity);
      label = qualified(target.name, target.schema);
      if (
        (target.schema === undefined || target.schema === "pg_catalog") &&
        isBuiltinType(target.name)
      ) {
        return invalid(`${target.name} is a built-in type, which no schema file declares`);
      }
      if (state.enums.has(key)) {
        return found("enum", key);
      }
      if (state.types.has(key)) {
        return found("type", key);
      }
      if (state.externalEnums.has(key)) {
        return external(`type ${label} is external`);
      }
      const provided = extensionType(target.name);
      if (provided !== undefined && declaresExtension(provided.extension.name, identity.schema!)) {
        return extensionOwned(provided.extension.name, "type", key);
      }
      const kind = relationKind(identity, state);
      if (kind !== undefined) {
        return invalid(`${label} is ${kind}, not an enum type`);
      }
      return state.schemas.has(identity.schema!)
        ? fail("UndeclaredType", `no earlier CREATE TYPE declares ${label}`)
        : unmanaged(identity.schema!);
    }
    case "AGGREGATE":
    case "FUNCTION":
    case "PROCEDURE":
    case "ROUTINE": {
      const { function: wanted } = targetFunction(target);
      const key = functionKey(wanted);
      const { schema } = wanted.identity;
      const listed = target.kind === "AGGREGATE" || target.arguments !== undefined;
      const types = wanted.signature.map((type) => dataTypeLabel(type as unknown as DataType));
      const lookup = resolveRoutine(state.functions, routineName(target), target.kind);
      label = listed
        ? `${schema}.${wanted.name}(${target.kind === "AGGREGATE" && target.signature.star === true ? "*" : types.join(", ")})`
        : `${schema}.${wanted.name}`;
      if ("found" in lookup) {
        return found("function", lookup.key);
      }
      const { code } = lookup.problem;
      // The messages of PostgreSQL, with the types as it prints them.
      const noun = target.kind === "PROCEDURE" ? "procedure" : "function";
      const reason =
        code === "WrongObjectKind"
          ? target.kind === "AGGREGATE"
            ? `function ${label} is not an aggregate`
            : `${label} is not a ${noun}`
          : code === "UndeclaredFunction" && listed
            ? `${target.kind === "AGGREGATE" ? "aggregate" : noun} ${label} does not exist, or no earlier statement declares it`
            : lookup.problem.reason;
      if (code !== "UndeclaredFunction") {
        return fail(code, reason);
      }
      if (listed && state.externalFunctions.some((item) => functionKey(item) === key)) {
        return external(`function ${label} is external`);
      }
      const provided = extensionFunctions(target.name).find(({ extension }) =>
        declaresExtension(extension.name, schema!),
      );
      if (provided !== undefined) {
        return extensionOwned(
          provided.extension.name,
          "function",
          listed
            ? key
            : functionKey({ identity: wanted.identity, signature: provided.value.arguments }),
        );
      }
      return state.schemas.has(schema!) ? fail(code, reason) : unmanaged(schema!);
    }
    case "EVENT TRIGGER": {
      label = target.name;
      return state.eventTriggers.has(target.name)
        ? found("eventTrigger", target.name)
        : fail(
            "UndeclaredEventTrigger",
            `event trigger ${JSON.stringify(target.name)} does not exist, or no earlier CREATE EVENT TRIGGER declares it`,
          );
    }
    case "PUBLICATION": {
      label = target.name;
      if (
        !state.publications.has(target.name) &&
        state.externalPublications.some((item) => item.name === target.name)
      ) {
        return external(`publication ${target.name} is external`);
      }
      return state.publications.has(target.name)
        ? found("publication", target.name)
        : fail(
            "UndeclaredPublication",
            `publication ${JSON.stringify(target.name)} does not exist, or no earlier CREATE PUBLICATION declares it`,
          );
    }
    case "SUBSCRIPTION": {
      label = target.name;
      return state.subscriptions.has(target.name)
        ? found("subscription", target.name)
        : fail(
            "UndeclaredSubscription",
            `subscription ${JSON.stringify(target.name)} does not exist, or no earlier CREATE SUBSCRIPTION declares it`,
          );
    }
    case "POLICY":
    case "RULE": {
      const identity = relationIdentity(target.schema, target.table);
      const relation = qualified(target.table, target.schema);
      label = `${target.name} ON ${relation}`;
      if (relationKind(identity, state) === undefined) {
        return missing(identity, "UndeclaredTable", "CREATE TABLE");
      }
      const owner = { name: target.name, target: identity };
      if (target.kind === "POLICY") {
        return state.policies.has(policyKey(owner))
          ? found("policy", policyKey(owner))
          : fail(
              "UndeclaredPolicy",
              `policy ${JSON.stringify(target.name)} for table ${JSON.stringify(target.table)} does not exist, or no earlier CREATE POLICY declares it`,
            );
      }
      return state.rules.has(ruleKey(owner))
        ? found("rule", ruleKey(owner))
        : fail(
            "UndeclaredRule",
            `rule ${JSON.stringify(target.name)} for relation ${JSON.stringify(target.table)} does not exist, or no earlier CREATE RULE declares it`,
          );
    }
    case "STATISTICS": {
      const identity = relationIdentity(target.schema, target.name);
      label = qualified(target.name, target.schema);
      if (state.statistics.has(tableKey(identity))) {
        return found("statistics", tableKey(identity));
      }
      return state.schemas.has(identity.schema!)
        ? fail(
            "UndeclaredStatistics",
            `statistics object ${JSON.stringify(target.schema === undefined ? target.name : label)} does not exist, or no earlier CREATE STATISTICS declares it`,
          )
        : unmanaged(identity.schema!);
    }
    case "COLLATION": {
      const identity = relationIdentity(target.schema, target.name);
      label = qualified(target.name, target.schema);
      if (state.collations.has(tableKey(identity))) {
        return found("collation", tableKey(identity));
      }
      return state.schemas.has(identity.schema!)
        ? fail(
            "UndeclaredCollation",
            `collation ${JSON.stringify(target.schema === undefined ? target.name : label)} for encoding "UTF8" does not exist, or no earlier CREATE COLLATION declares it`,
          )
        : unmanaged(identity.schema!);
    }
    case "DOMAIN":
    case "DOMAIN CONSTRAINT": {
      const name = "domain" in target ? target.domain : target.name;
      const identity = relationIdentity(target.schema, name);
      const key = tableKey(identity);
      const written = qualified(name, target.schema);
      label = target.kind === "DOMAIN" ? written : `${target.name} ON DOMAIN ${written}`;
      const domain = state.domains.get(key);
      if (domain === undefined) {
        const holder =
          state.enums.has(key) ||
          state.types.has(key) ||
          state.externalEnums.has(key) ||
          relationKind(identity, state) !== undefined ||
          ((target.schema === undefined || target.schema === "pg_catalog") && isBuiltinType(name));
        return holder
          ? fail(
              "WrongObjectKind",
              `${identity.schema === defaultNamespace ? name : written} is not a domain`,
            )
          : state.schemas.has(identity.schema!)
            ? fail(
                "UndeclaredType",
                `type ${JSON.stringify(name)} does not exist, or no earlier CREATE DOMAIN declares it`,
              )
            : unmanaged(identity.schema!);
      }
      if (target.kind === "DOMAIN") {
        return found("domain", key);
      }
      return domainConstraintNames(domain).includes(target.name)
        ? found("domainConstraint", key, target.name)
        : fail(
            "UndeclaredConstraint",
            `constraint ${JSON.stringify(target.name)} for domain ${name} does not exist, or no earlier declaration gives it`,
          );
    }
    case "LANGUAGE": {
      label = target.name;
      const source = languageSource(target.name, {
        extensions: [...state.extensions, ...state.externalExtensions],
        languages: state.languages,
      });
      if (source === undefined) {
        return fail(
          "UndeclaredLanguage",
          `language ${JSON.stringify(target.name)} does not exist, or no earlier CREATE LANGUAGE declares it`,
        );
      }
      return source.kind === "declared"
        ? found("language", target.name)
        : source.kind === "builtin"
          ? builtIn()
          : extensionOwned(source.extension, "language", target.name);
    }
    case "ACCESS METHOD": {
      label = target.name;
      const source = accessMethodSource(target.name, {
        accessMethods: state.accessMethods,
        extensions: [...state.extensions, ...state.externalExtensions],
      });
      if (source === undefined) {
        return fail(
          "UndeclaredAccessMethod",
          `access method ${JSON.stringify(target.name)} does not exist, or no earlier CREATE ACCESS METHOD declares it`,
        );
      }
      return source.kind === "declared"
        ? found("accessMethod", target.name)
        : source.kind === "builtin"
          ? builtIn()
          : extensionOwned(source.extension);
    }
    case "CONVERSION": {
      const identity = relationIdentity(target.schema, target.name);
      label = qualified(target.name, target.schema);
      const source = conversionSource(target, state.conversions);
      if (source?.kind === "declared") {
        return found("conversion", tableKey(source.conversion.identity));
      }
      return source?.kind === "builtin"
        ? builtIn()
        : missingIn(
            identity.schema!,
            "UndeclaredConversion",
            `conversion ${JSON.stringify(target.schema === undefined ? target.name : label)} does not exist, or no earlier CREATE CONVERSION declares it`,
          );
    }
    case "TEXT SEARCH CONFIGURATION":
    case "TEXT SEARCH DICTIONARY":
    case "TEXT SEARCH PARSER":
    case "TEXT SEARCH TEMPLATE": {
      const kind = textSearchKinds[target.kind]!;
      const identity = relationIdentity(target.schema, target.name);
      label = qualified(target.name, target.schema);
      const source = textSearchSource(kind, target, {
        extensions: [...state.extensions, ...state.externalExtensions],
        objects: state.textSearch,
      });
      if (source?.kind === "declared") {
        return found("textSearch", textSearchKey(source.item));
      }
      if (source !== undefined) {
        return source.kind === "builtin" ? builtIn() : extensionOwned(source.extension);
      }
      return missingIn(
        identity.schema!,
        `UndeclaredTextSearch${kind[0]!.toUpperCase()}${kind.slice(1)}`,
        `text search ${kind} ${JSON.stringify(target.schema === undefined ? target.name : label)} does not exist, or no earlier CREATE TEXT SEARCH ${kind.toUpperCase()} declares it`,
      );
    }
    case "OPERATOR": {
      const identity = relationIdentity(target.schema, target.name);
      label = `${qualified(target.name, target.schema)}(${target.left === undefined ? "NONE" : typeLabelOf(target.left)}, ${typeLabelOf(target.right)})`;
      const operands = operatorOperands({
        ...(target.left === undefined
          ? {}
          : { left: typeValue(target.left as never, []) as SchemaValue }),
        right: typeValue(target.right as never, []) as SchemaValue,
      });
      const source =
        target.schema !== undefined &&
        target.schema !== "pg_catalog" &&
        !state.schemas.has(target.schema)
          ? undefined
          : operatorSource(target, operands, state.operators, state.extensionScope);
      if (source?.kind === "declared") {
        return found("operator", operatorKey(source.operator));
      }
      if (source !== undefined) {
        return source.kind === "builtin" ? builtIn() : extensionOwned(source.extension);
      }
      return missingIn(
        identity.schema!,
        "UndeclaredOperator",
        `operator does not exist: ${operatorSignature(operatorText(target), operands)}, or no earlier CREATE OPERATOR declares it`,
      );
    }
    case "OPERATOR CLASS":
    case "OPERATOR FAMILY": {
      const identity = relationIdentity(target.schema, target.name);
      const isFamily = target.kind === "OPERATOR FAMILY";
      label = `${qualified(target.name, target.schema)} USING ${target.method}`;
      if (
        accessMethodSource(target.method, {
          accessMethods: state.accessMethods,
          extensions: [...state.extensions, ...state.externalExtensions],
        }) === undefined
      ) {
        return fail(
          "UndeclaredAccessMethod",
          `access method ${JSON.stringify(target.method)} does not exist, or no earlier CREATE ACCESS METHOD declares it`,
        );
      }
      const scope = {
        extensions: state.extensionScope,
        families: state.operatorFamilies,
      };
      const source = isFamily
        ? findFamily(scope, target, target.method)
        : findClass(scope, target, target.method);
      if (source?.kind === "declared") {
        if (isFamily) {
          return found("operatorFamily", operatorFamilyKey(source.value as DatabaseOperatorFamily));
        }
        const { class: item, family } = source.value as {
          readonly class: { readonly identity: TableIdentity };
          readonly family: DatabaseOperatorFamily;
        };
        return found("operatorClass", operatorFamilyKey(family), tableKey(item.identity));
      }
      if (source !== undefined) {
        return source.kind === "builtin" ? builtIn() : extensionOwned(source.extension);
      }
      const noun = isFamily ? "family" : "class";
      return missingIn(
        identity.schema!,
        isFamily ? "UndeclaredOperatorFamily" : "UndeclaredOperatorClass",
        `operator ${noun} ${JSON.stringify(target.name)} does not exist for access method ${JSON.stringify(target.method)}, or no earlier CREATE OPERATOR ${noun.toUpperCase()} declares it`,
      );
    }
    case "CAST": {
      const [from, to] = [
        typeValue(target.source as never, []),
        typeValue(target.target as never, []),
      ];
      label = `(${typeText(from)} AS ${typeText(to)})`;
      const key = castKey({ source: from as SchemaValue, target: to as SchemaValue });
      if (state.casts.has(key)) {
        return found("cast", key);
      }
      const existing = existingCast(from, to, {
        casts: state.casts,
        extensions: [...state.extensions, ...state.externalExtensions].map((item) => item.name),
      });
      if (existing !== undefined) {
        return existing.kind === "extension" ? extensionOwned(existing.extension) : builtIn();
      }
      return fail(
        "UndeclaredCast",
        `cast from type ${typeText(from)} to type ${typeText(to)} does not exist, or no earlier CREATE CAST declares it`,
      );
    }
    case "TRANSFORM": {
      const type = typeValue(target.type as never, []);
      label = `FOR ${typeText(type)} LANGUAGE ${target.language}`;
      const language = routineLanguage(target.language, {
        extensions: [...state.extensions, ...state.externalExtensions],
        languages: state.languages,
      });
      if (language === "missing-extension" || language === "undeclared") {
        return fail(
          "UndeclaredLanguage",
          `language ${JSON.stringify(target.language)} does not exist, or no earlier CREATE LANGUAGE declares it`,
        );
      }
      const key = transformId(type, target.language);
      return state.transforms.has(key)
        ? found("transform", key)
        : fail(
            "UndeclaredTransform",
            `transform for type ${typeText(type)} language ${JSON.stringify(target.language)} does not exist, or no earlier CREATE TRANSFORM declares it`,
          );
    }
    case "FOREIGN DATA WRAPPER": {
      label = target.name;
      const source = wrapperSource(target.name, {
        extensions: [...state.extensions, ...state.externalExtensions],
        externalForeignData: state.externalForeignData,
        foreignData: state.foreignData,
      });
      if (source === undefined) {
        return fail(
          "UndeclaredForeignDataWrapper",
          `foreign-data wrapper ${JSON.stringify(target.name)} does not exist, or no earlier CREATE FOREIGN DATA WRAPPER declares it`,
        );
      }
      if (source.kind === "external") {
        return external(`foreign-data wrapper ${target.name} is external`);
      }
      return source.kind === "declared"
        ? found("foreignDataWrapper", wrapperId(target.name))
        : extensionOwned(source.extension);
    }
    case "SERVER": {
      label = target.name;
      if (
        !state.foreignData.has(serverId(target.name)) &&
        isExternalForeignData(state.externalForeignData, "server", target.name)
      ) {
        return external(`server ${target.name} is external`);
      }
      return state.foreignData.get(serverId(target.name))?.kind === "server"
        ? found("server", serverId(target.name))
        : fail(
            "UndeclaredServer",
            `server ${JSON.stringify(target.name)} does not exist, or no earlier CREATE SERVER declares it`,
          );
    }
    case "ROLE": {
      label = target.name;
      // PostgreSQL reads a plain name here, not a role specification: a word for a role is only a
      // role that does not exist. The comment or label is kept in the cluster state, not in a slot.
      return resolvePlainRole(target.name, state.roles) === undefined
        ? fail("UndeclaredRole", `role ${JSON.stringify(target.name)} does not exist`)
        : found("role", target.name);
    }
    case "DATABASE": {
      label = target.name;
      return "code" in resolveDatabase(target.name, "", state.databases)
        ? fail("UndeclaredDatabase", `database ${JSON.stringify(target.name)} does not exist`)
        : found("database", target.name);
    }
    case "TABLESPACE": {
      label = target.name;
      return tablespaceKind(target.name, state.tablespaces) === undefined
        ? fail("UndeclaredTablespace", `tablespace ${JSON.stringify(target.name)} does not exist`)
        : found("tablespace", target.name);
    }
    case "LARGE OBJECT": {
      label = target.oid;
      return fail(
        NotModelledYet,
        `comments on ${target.kind.toLowerCase()} objects are not modelled yet; ${target.kind.toLowerCase()} is a later roadmap's object`,
      );
    }
    case "COLUMN": {
      const identity = relationIdentity(target.schema, target.table);
      const key = tableKey(identity);
      const relation = qualified(target.table, target.schema);
      label = `${relation}.${target.column}`;
      const table = state.tables.get(key);
      if (table !== undefined) {
        return table.columns.some((column) => column.name === target.column)
          ? found("column", key, target.column)
          : fail("UndeclaredColumn", `${relation} does not declare column ${target.column}`);
      }
      const view = state.views.get(key);
      if (view !== undefined) {
        // A view whose output names the declaration does not state accepts any column.
        return (viewColumns(view)?.has(target.column) ?? true)
          ? found("viewColumn", key, target.column)
          : fail("UndeclaredColumn", `${relation} has no output column ${target.column}`);
      }
      const kind = relationKind(identity, state);
      return kind === undefined
        ? missing(identity, "UndeclaredTable", "CREATE TABLE or CREATE VIEW")
        : invalid(`${relation} is ${kind}, which has no columns to comment on`);
    }
    case "CONSTRAINT":
    case "TRIGGER": {
      const identity = relationIdentity(target.schema, target.table);
      const key = tableKey(identity);
      const relation = qualified(target.table, target.schema);
      label = `${target.name} ON ${relation}`;
      const table = state.tables.get(key);
      const view = state.views.get(key);
      const accepted =
        table !== undefined ||
        (target.kind === "TRIGGER" && view !== undefined && !isMaterialized(view));
      if (!accepted) {
        const kind = relationKind(identity, state);
        return kind === undefined
          ? missing(identity, "UndeclaredTable", "CREATE TABLE")
          : invalid(
              `${relation} is ${kind}, which has no ${target.kind === "TRIGGER" ? "triggers" : "constraints"}`,
            );
      }
      const trigger = state.triggers.get(JSON.stringify([key, target.name]));
      if (target.kind === "TRIGGER") {
        return trigger === undefined
          ? fail(
              "UndeclaredCommentTarget",
              `no earlier CREATE TRIGGER declares ${target.name} on ${relation}`,
            )
          : found("trigger", key, target.name);
      }
      const named = namedConstraints(table!).filter((item) => item.name === target.name);
      const commentable = named.filter((item) => item.kind !== "NotNull");
      if (commentable.length > 1) {
        return invalid(
          `${commentable.length} constraints of ${relation} have the name ${target.name}; name them explicitly`,
        );
      }
      if (commentable.length === 1) {
        return found("constraint", key, target.name);
      }
      if (named.length) {
        return invalid(
          `${target.name} is a NOT NULL constraint, whose comment is not supported yet`,
        );
      }
      if (
        (trigger?.definition as { readonly constraint?: unknown } | undefined)?.constraint !==
        undefined
      ) {
        return invalid(`${target.name} is a constraint trigger; comment on the trigger`);
      }
      return fail(
        "UndeclaredCommentTarget",
        `no earlier declaration gives ${relation} a constraint ${target.name}`,
      );
    }
    default: {
      const identity = relationIdentity(target.schema, target.name);
      const key = tableKey(identity);
      label = qualified(target.name, target.schema);
      const kind = relationKind(identity, state);
      const expected = {
        "FOREIGN TABLE": ["a foreign table", "table", "UndeclaredTable", "CREATE FOREIGN TABLE"],
        INDEX: ["an index", "index", "UndeclaredCommentTarget", "CREATE INDEX"],
        "MATERIALIZED VIEW": [
          "a materialized view",
          "view",
          "UndeclaredTable",
          "CREATE MATERIALIZED VIEW",
        ],
        SEQUENCE: ["a sequence", "sequence", "UndeclaredCommentTarget", "CREATE SEQUENCE"],
        TABLE: ["a table", "table", "UndeclaredTable", "CREATE TABLE"],
        VIEW: ["a view", "view", "UndeclaredTable", "CREATE VIEW"],
      } as const;
      const [wanted, slot, code, creator] = expected[target.kind];
      if (kind === undefined) {
        return missing(identity, code, creator);
      }
      if (kind === wanted) {
        return found(slot, key);
      }
      if (target.kind === "INDEX" && kind === "the index of a constraint") {
        return invalid(
          `${target.name} is the index of constraint ${target.name}; comment on the constraint`,
        );
      }
      if (target.kind === "SEQUENCE" && kind === "an identity sequence") {
        return invalid(`${label} is the internal sequence of an identity column`);
      }
      return invalid(`${label} is ${kind}, not ${wanted}`);
    }
  }
};

/** The problems of the argument types of a function target. */
export const commentTypeProblems = (target: CommentTarget) =>
  (target.kind === "FUNCTION" || target.kind === "PROCEDURE" || target.kind === "ROUTINE") &&
  target.arguments !== undefined
    ? targetFunction(target).problems
    : [];

/** The comment a new cluster gives `public`. */
const publicComment = "standard public schema";

/** The comment `plpgsql` has in every database. */
const plpgsqlComment = "PL/pgSQL procedural language";

/**
 * The comment a schema or extension has without any `COMMENT ON`: that of `public`, or the one
 * `CREATE EXTENSION` gives (ADR 0029 Decision 1, "Default comments").
 */
export const defaultComment = (
  kind: "extension" | "namespace",
  name: string,
): string | undefined =>
  kind === "extension"
    ? name === defaultExtension.name
      ? plpgsqlComment
      : extensionByName(name)?.comment
    : name === defaultNamespace
      ? publicComment
      : undefined;

const isDefaultComment = (kind: "extension" | "namespace", name: string, text: unknown): boolean =>
  text !== undefined && text === defaultComment(kind, name);

/** `database` without the comments that equal a default one, which the model does not hold. */
export const withoutDefaultComments = (database: DatabaseSchema): DatabaseSchema => {
  const strip = <T extends { readonly comment?: string; readonly name: string }>(
    kind: "extension" | "namespace",
    items: readonly T[],
  ): readonly T[] =>
    items.map((item) => {
      if (!isDefaultComment(kind, item.name, item.comment)) {
        return item;
      }
      const { comment: _, ...rest } = item;
      return rest as unknown as T;
    });
  return {
    ...database,
    ...(Array.isArray(database.namespaces)
      ? { namespaces: strip("namespace", database.namespaces) }
      : {}),
    ...(Array.isArray(database.extensions)
      ? { extensions: strip("extension", database.extensions) }
      : {}),
  };
};

/**
 * `database` with the comment of every slot of `comments` set on its object. A default comment
 * folds to none.
 */
export const applyComments = (
  database: DatabaseSchema,
  comments: ReadonlyMap<string, string>,
): DatabaseSchema => {
  if (!comments.size) {
    return database;
  }
  const set = <T extends object>(item: T, ...slot: readonly string[]): T => {
    const comment = comments.get(slotOf(...slot));
    return comment === undefined ? item : { ...item, comment };
  };
  const identified = <T extends { readonly identity: TableIdentity }>(
    kind: string,
    items: readonly T[],
  ) => items.map((item) => set(item, kind, tableKey(item.identity)));
  const table = (item: DatabaseTable): DatabaseTable => {
    const key = tableKey(item.identity);
    const names = new Map(
      namedConstraints(item).flatMap(({ constraint, name }) =>
        constraint === undefined ? [] : [[constraint, name] as const],
      ),
    );
    const constraint = (value: Constraint) => {
      const name = names.get(value);
      return name === undefined ? value : set(value, "constraint", key, name);
    };
    return set(
      {
        ...item,
        columns: item.columns.map((column) =>
          set(
            { ...column, constraints: column.constraints.map(constraint) },
            "column",
            key,
            column.name,
          ),
        ),
        constraints: item.constraints.map(constraint),
        ...(item.indexes === undefined
          ? {}
          : {
              indexes: item.indexes.map((index) =>
                set(index, "index", tableKey(relationIdentity(item.identity.schema, index.name))),
              ),
            }),
      },
      "table",
      key,
    );
  };
  const view = (item: DatabaseView): DatabaseView => {
    const key = tableKey(item.identity);
    const columns = [...comments].flatMap(([slot, text]) => {
      const [kind, owner, column] = JSON.parse(slot) as readonly string[];
      return kind === "viewColumn" && owner === key ? [[column!, text] as const] : [];
    });
    const commented = columns.length
      ? { ...item, columnComments: Object.fromEntries(columns) }
      : item;
    // The comments of the indexes of a materialized view are in its `postgresql:indexes` option.
    const listed = item.options?.[viewIndexesOption];
    return set(
      Array.isArray(listed)
        ? {
            ...commented,
            options: {
              ...item.options,
              [viewIndexesOption]: (listed as unknown as readonly DatabaseIndex[]).map((index) =>
                set(index, "index", tableKey(relationIdentity(item.identity.schema, index.name))),
              ) as unknown as SchemaValue,
            },
          }
        : commented,
      "view",
      key,
    );
  };
  return withoutDefaultComments({
    ...database,
    namespaces: database.namespaces!.map((item) => set(item, "namespace", item.name)),
    tables: database.tables.map(table),
    ...(database.enums ? { enums: identified("enum", database.enums) } : {}),
    ...(database.types ? { types: identified("type", database.types) } : {}),
    ...(database.sequences ? { sequences: identified("sequence", database.sequences) } : {}),
    ...(database.functions
      ? { functions: database.functions.map((item) => set(item, "function", functionKey(item))) }
      : {}),
    ...(database.views ? { views: database.views.map(view) } : {}),
    ...(database.triggers
      ? {
          triggers: database.triggers.map((item) =>
            set(item, "trigger", tableKey(item.target), item.name),
          ),
        }
      : {}),
    ...(database.extensions
      ? { extensions: database.extensions.map((item) => set(item, "extension", item.name)) }
      : {}),
  });
};

// From the model back to the AST.

/** The comments of a table's own parts: the table, its columns, then its constraints. */
export const tableComments = (table: DatabaseTable): readonly CommentOn[] => {
  const schema = table.identity.schema!;
  return [
    ...commentStatements(table.comment, () => ({
      kind: isForeignTable(table) ? "FOREIGN TABLE" : "TABLE",
      name: table.name,
      schema,
    })),
    ...table.columns.flatMap((column) =>
      commentStatements(column.comment, () => ({
        column: column.name,
        kind: "COLUMN",
        schema,
        table: table.name,
      })),
    ),
    // A comment on any other constraint is not written, so the model is refused as not read back.
    ...namedConstraints(table).flatMap(({ constraint, kind, name }) =>
      kind === "NotNull"
        ? []
        : commentStatements(constraint?.comment, () => ({
            kind: "CONSTRAINT",
            name,
            schema,
            table: table.name,
          })),
    ),
  ];
};

/** The comments of a view and of its columns, in output order where the declaration states it. */
export const viewComments = (view: DatabaseView): readonly CommentOn[] => {
  const schema = view.identity.schema!;
  const comments = view.columnComments ?? {};
  const output = [...(viewColumns(view) ?? view.columns ?? [])];
  const position = (column: string) => {
    const at = output.indexOf(column);
    return at < 0 ? output.length : at;
  };
  const columns = Object.keys(comments)
    .sort(compareCodePoints)
    .sort((left, right) => position(left) - position(right));
  return [
    ...commentStatements(view.comment, () => ({
      kind: isMaterialized(view) ? "MATERIALIZED VIEW" : "VIEW",
      name: view.name,
      schema,
    })),
    ...columns.flatMap((column) =>
      commentStatements(comments[column], () => ({
        column,
        kind: "COLUMN",
        schema,
        table: view.name,
      })),
    ),
  ];
};

/**
 * The comment of a routine, which its signature types name: `COMMENT ON AGGREGATE` for an
 * aggregate, `PROCEDURE` for a procedure and `FUNCTION` for the rest.
 */
export const functionComments = (fn: DatabaseFunction): readonly CommentOn[] => {
  const target = functionTarget(fn);
  return target === undefined ? [] : commentStatements(fn.comment, () => target);
};

/** The `COMMENT ON` target of a routine; none for an aggregate whose signature cannot be written. */
export const functionTarget = (fn: DatabaseFunction): CommentTarget | undefined => {
  const name = { name: fn.name, schema: fn.identity.schema! };
  if (isAggregate(fn)) {
    // `routineSyntax` has refused the aggregates whose signature cannot be written.
    const signature = Effect.runSync(Effect.result(aggregateSignatureOf(fn)));
    return Result.isSuccess(signature)
      ? { kind: "AGGREGATE", ...name, signature: signature.success }
      : undefined;
  }
  return {
    // `functionSyntax` has refused the types that cannot be written.
    arguments: fn.signature.map((value) => ({ type: typeSyntax(value) as TypeName })),
    kind: isProcedure(fn) ? "PROCEDURE" : "FUNCTION",
    ...name,
  } as CommentTarget;
};

/**
 * The comments of the objects whose comment is a field of their model: rules, policies, statistics,
 * event triggers, collations, domains and the constraints of domains. They follow every statement
 * that creates one of these objects.
 */
/** The `COMMENT ON` kind of each text search kind. */
export const textSearchCommentKind = {
  configuration: "TEXT SEARCH CONFIGURATION",
  dictionary: "TEXT SEARCH DICTIONARY",
  parser: "TEXT SEARCH PARSER",
  template: "TEXT SEARCH TEMPLATE",
} as const;

export const objectComments = (model: DatabaseSchema): readonly CommentOn[] => {
  const list = <T>(items: readonly T[] | undefined): readonly T[] =>
    Array.isArray(items) ? items : [];
  return [
    ...list(model.collations).flatMap((item) =>
      commentStatements(item.comment, () => ({
        kind: "COLLATION",
        name: item.name,
        schema: item.identity.schema!,
      })),
    ),
    ...list(model.domains).flatMap((item) => [
      ...commentStatements(item.comment, () => ({
        kind: "DOMAIN",
        name: item.name,
        schema: item.identity.schema!,
      })),
      ...[
        ...domainChecks(item),
        ...(notNullOf(item) === undefined ? [] : [notNullOf(item)!]),
      ].flatMap((constraint) =>
        commentStatements(constraint.comment, () => ({
          domain: item.name,
          kind: "DOMAIN CONSTRAINT",
          name: constraint.name,
          schema: item.identity.schema!,
        })),
      ),
    ]),
    ...list(model.rules).flatMap((item) =>
      commentStatements(item.comment, () => ({
        kind: "RULE",
        name: item.name,
        schema: item.target.schema!,
        table: item.target.name,
      })),
    ),
    ...list(model.policies).flatMap((item) =>
      commentStatements(item.comment, () => ({
        kind: "POLICY",
        name: item.name,
        schema: item.target.schema!,
        table: item.target.name,
      })),
    ),
    ...list(model.statistics).flatMap((item) =>
      commentStatements(item.comment, () => ({
        kind: "STATISTICS",
        name: item.name,
        schema: item.identity.schema!,
      })),
    ),
    ...list(model.eventTriggers).flatMap((item) =>
      commentStatements(item.comment, () => ({ kind: "EVENT TRIGGER", name: item.name })),
    ),
    ...list(model.languages).flatMap((item) =>
      commentStatements(item.comment, () => ({ kind: "LANGUAGE", name: item.name })),
    ),
    ...list(model.transforms).flatMap((item) =>
      commentStatements(item.comment, () => ({
        kind: "TRANSFORM",
        language: item.language,
        type: typeSyntax(item.type) as TypeName,
      })),
    ),
    ...list(model.accessMethods).flatMap((item) =>
      commentStatements(item.comment, () => ({ kind: "ACCESS METHOD", name: item.name })),
    ),
    ...list(model.publications).flatMap((item) =>
      commentStatements(item.comment, () => ({ kind: "PUBLICATION", name: item.name })),
    ),
    ...list(model.subscriptions).flatMap((item) =>
      commentStatements(item.comment, () => ({ kind: "SUBSCRIPTION", name: item.name })),
    ),
    ...list(model.conversions).flatMap((item) =>
      commentStatements(item.comment, () => ({
        kind: "CONVERSION",
        name: item.name,
        schema: item.identity.schema!,
      })),
    ),
    ...list(model.textSearch).flatMap((item) =>
      commentStatements(item.comment, () => ({
        kind: textSearchCommentKind[item.kind],
        name: item.identity.name,
        ...(item.identity.schema === undefined ? {} : { schema: item.identity.schema }),
      })),
    ),
    ...list(model.operators).flatMap((item) =>
      commentStatements(item.comment, () => ({
        kind: "OPERATOR",
        name: item.identity.name,
        ...(item.identity.schema === undefined ? {} : { schema: item.identity.schema }),
        ...(item.left === undefined ? {} : { left: typeSyntax(item.left) as TypeName }),
        right: typeSyntax(item.right) as TypeName,
      })),
    ),
    ...list(model.casts).flatMap((item) =>
      commentStatements(item.comment, () => ({
        kind: "CAST",
        source: typeSyntax(item.source) as TypeName,
        target: typeSyntax(item.target) as TypeName,
      })),
    ),
    ...list(model.operatorFamilies).flatMap((item) => [
      ...commentStatements(item.comment, () => ({
        kind: "OPERATOR FAMILY",
        method: item.method,
        name: item.identity.name,
        ...(item.identity.schema === undefined ? {} : { schema: item.identity.schema }),
      })),
      ...(item.classes ?? []).flatMap((member) =>
        commentStatements(member.comment, () => ({
          kind: "OPERATOR CLASS",
          method: item.method,
          name: member.identity.name,
          ...(member.identity.schema === undefined ? {} : { schema: member.identity.schema }),
        })),
      ),
    ]),
    ...list(model.foreignData).flatMap((item) =>
      item.kind === "userMapping"
        ? []
        : commentStatements(item.comment, () => ({
            kind: item.kind === "server" ? "SERVER" : "FOREIGN DATA WRAPPER",
            name: item.name,
          })),
    ),
  ];
};
