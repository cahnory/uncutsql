// The members of an extension (ADR 0061 Decisions 13.3, 13.6 and 13.7, ADR 0073 Decision 2.7):
// `ALTER EXTENSION … ADD | DROP`, the key `postgresql:memberOf` that records a member on the member,
// what `DROP EXTENSION` and `SET SCHEMA` do with members, and the check that no statement but those
// drops one. Checked natively on PostgreSQL 18.7 (`ExecAlterExtensionContentsStmt`,
// `AlterExtensionNamespace`).
import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import {
  NotModelledYet,
  operatorFamilyKey,
  operatorKey,
  tableKey,
  textSearchKey,
} from "@uncutsql/core";
import type { DatabaseFunction, DatabaseSchema, TableIdentity } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { RoutineWord } from "../codecs/alter-function.ts";
import type { CommentTarget } from "../codecs/comment.ts";
import type { AlterExtensionMember, ExtensionMember } from "../codecs/create-extension.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { aggregateSignatureOf } from "./aggregates.ts";
import { relocate } from "./alter-function.ts";
import {
  dropFunctions,
  dropSequences,
  dropTables,
  dropViews,
  moveSequence,
  moveTable,
  moveView,
} from "./alterations.ts";
import type { Refusal } from "./alterations.ts";
import { movedCollation } from "./collations.ts";
import type { CommentResolution } from "./comments.ts";
import { dataTypeLabel } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import {
  dropConversionsCastsTransforms,
  dropForeign,
  dropLanguages,
  dropSearchAndOperators,
} from "./extension-member-drops.ts";
import type { MemberDrop } from "./extension-member-drops.ts";
import { moveCatalogMember } from "./extension-member-moves.ts";
import { bagName, itemName, mapOf, memberOf, notManaged, setItem } from "./extension-structure.ts";
import type { ExtensionStructure, Item, Slot } from "./extension-structure.ts";
import { extensionFunctions, extensionType } from "./extensions/catalog.ts";
import { extensionSchema, writtenName } from "./extensions/declarations.ts";
import { isForeignTable } from "./foreign-tables.ts";
import { isAggregate, isProcedure, resolveRoutine, typeSyntax } from "./functions.ts";
import { defaultNamespace, memberOfKey, relationIdentity } from "./identity.ts";
import { forgetSlot } from "./label-slots.ts";
import { operatorDescription, operatorOperands } from "./operators.ts";
import { transformId, transformText, typeText } from "./routine-transforms.ts";
import { dropTypes, relocateType } from "./type-changes.ts";
import { isMaterialized } from "./views.ts";

/** What `DROP EXTENSION` asks of its caller: who uses a collation, and dropping schemas (`dropNamespaces`). */
export interface MemberDrops {
  readonly collationUsers: (identity: TableIdentity) => readonly string[];
  readonly dropSchemas: (names: readonly string[], cascade: boolean) => Refusal | undefined;
}

/** Every slot: the lists of a state that hold objects. */
export const slots: readonly Slot[] = [
  "namespaces",
  "relations",
  "views",
  "sequences",
  "functions",
  "enums",
  "types",
  "domains",
  "collations",
  "eventTriggers",
  "accessMethods",
  "casts",
  "conversions",
  "foreignData",
  "languages",
  "operatorClasses",
  "operatorFamilies",
  "operators",
  "textSearch",
  "transforms",
];

/** The kinds whose bag is `options` and absent when empty (the others hold at least one key). */
export const optionalBag: ReadonlySet<Slot> = new Set(["enums", "views"]);

/** `item` with the key set to `extension`, or removed. */
const withMember = <T extends object>(item: T, slot: Slot, extension: string | undefined): T => {
  const name = bagName(item);
  const bag = (item as Record<string, unknown>)[name];
  const { [memberOfKey]: _was, ...rest } = isRecord(bag) ? bag : {};
  if (extension === undefined && optionalBag.has(slot) && Object.keys(rest).length === 0) {
    const { [name]: _bag, ...without } = item as Record<string, unknown>;
    return without as T;
  }
  return {
    ...item,
    [name]: extension === undefined ? rest : { ...rest, [memberOfKey]: extension },
  };
};

/** An object that is a member, as the state holds it. */
export interface Member {
  readonly extension: string;
  readonly key: string;
  /** The object as PostgreSQL's messages describe it, `table t`. */
  readonly label: string;
  /** The name, and the schema of what lives in one, as a `DROP` statement writes them. */
  readonly name: string;
  readonly schema?: string;
  readonly slot: Slot;
}

/** `text` without the schema PostgreSQL's descriptions leave out. */
export const shown = (text: string): string =>
  text.replace(new RegExp(`^${defaultNamespace}\\.`), "");

export const qualifiedName = ({ name, schema }: TableIdentity): string => `${schema}.${name}`;

export const functionText = (fn: DatabaseFunction): string =>
  `${qualifiedName(fn.identity)}(${fn.signature.map((type) => dataTypeLabel(type as unknown as DataType)).join(",")})`;

/** A function as PostgreSQL's `getObjectDescription` writes it (procedures and aggregates too). */
export const functionLabel = (fn: DatabaseFunction): string =>
  `function ${shown(functionText(fn))}`;

type Described = Item & {
  readonly kind?: string;
  readonly language?: string;
  readonly left?: unknown;
  readonly method?: string;
  readonly right?: unknown;
  readonly source?: unknown;
  readonly target?: unknown;
  readonly type?: unknown;
};

const nounOf = (slot: Slot, item: object): string => {
  switch (slot) {
    case "relations":
      return isForeignTable(item as never) ? "foreign table" : "table";
    case "views":
      return isMaterialized(item as never) ? "materialized view" : "view";
    case "functions":
      // PostgreSQL describes procedures and aggregates as functions (`getObjectDescription`).
      return "function";
    case "enums":
    case "types":
    case "domains":
      return "type";
    case "eventTriggers":
      return "event trigger";
    case "namespaces":
      return "schema";
    case "collations":
      return "collation";
    case "sequences":
      return "sequence";
    case "accessMethods":
      return "access method";
    case "casts":
      return "cast";
    case "conversions":
      return "conversion";
    case "foreignData":
      return (item as Described).kind === "server" ? "server" : "foreign-data wrapper";
    case "languages":
      return "language";
    case "operatorClasses":
      return "operator class";
    case "operatorFamilies":
      return "operator family";
    case "operators":
      return "operator";
    case "textSearch":
      return `text search ${(item as Described).kind}`;
    case "transforms":
      return "transform";
  }
};

/** The object as `getObjectDescription` writes it, in the words of PostgreSQL 18.7. */
export const labelOf = (slot: Slot, item: Described): string => {
  const noun = nounOf(slot, item);
  switch (slot) {
    case "namespaces":
    case "eventTriggers":
    case "accessMethods":
    case "foreignData":
    case "languages":
      return `${noun} ${item.name}`;
    case "functions":
      return functionLabel(item as DatabaseFunction);
    case "casts":
      return `cast from ${typeText(item.source)} to ${typeText(item.target)}`;
    case "transforms":
      return transformText(item as never);
    case "operators": {
      const { identity } = item;
      const text = operatorDescription(
        identity!.schema === defaultNamespace ? identity!.name : qualifiedName(identity!),
        operatorOperands(item as never),
      );
      return `${noun} ${text}`;
    }
    case "operatorClasses":
    case "operatorFamilies":
      return `${noun} ${shown(qualifiedName(item.identity!))} for access method ${item.method}`;
    default:
      return `${noun} ${shown(qualifiedName(item.identity!))}`;
  }
};

/** Every member of the state, with the extension it is a member of. */
export const listMembers = (state: ExtensionStructure): readonly Member[] =>
  slots.flatMap((slot) =>
    [...(mapOf(state, slot) ?? [])].flatMap(([key, item]) => {
      const extension = memberOf(item);
      return extension === undefined
        ? []
        : [
            {
              extension,
              key,
              label: labelOf(slot, item),
              name: itemName(slot, item),
              ...(item.identity?.schema === undefined ? {} : { schema: item.identity.schema }),
              slot,
            },
          ];
    }),
  );

const dropTags: ReadonlySet<string> = new Set([
  "DropAccessMethod",
  "DropCast",
  "DropCollation",
  "DropConversion",
  "DropDomain",
  "DropEventTrigger",
  "DropForeignDataWrapper",
  "DropForeignTable",
  "DropFunction",
  "DropLanguage",
  "DropOperator",
  "DropOperatorClass",
  "DropOperatorFamily",
  "DropSchema",
  "DropSequence",
  "DropServer",
  "DropTable",
  "DropTextSearch",
  "DropTransform",
  "DropType",
  "DropView",
]);

/** The statement that drops an object that no name tells apart, and a cast or a transform. */
const dropTagOf: Partial<Record<Slot, string>> = { casts: "DropCast", transforms: "DropTransform" };

/** The `[schema.]name` pairs a statement writes, and the schemas of a `DROP SCHEMA`. */
const written = (value: unknown): readonly { name: string; schema?: string }[] => {
  if (Array.isArray(value)) {
    return value.flatMap(written);
  }
  if (!isRecord(value)) {
    return [];
  }
  return [
    ...(typeof value["name"] === "string"
      ? [
          {
            name: value["name"],
            ...(typeof value["schema"] === "string" ? { schema: value["schema"] } : {}),
          },
        ]
      : []),
    ...(value["_tag"] === "DropSchema" ||
    value["_tag"] === "DropForeignDataWrapper" ||
    value["_tag"] === "DropServer"
      ? (value[value["_tag"] === "DropSchema" ? "schemas" : "names"] as readonly string[]).map(
          (name) => ({ name }),
        )
      : []),
    ...Object.values(value).flatMap(written),
  ];
};

/** What a statement did to the members: a refusal, or the extensions whose members it reached. */
export interface LostMembers {
  readonly extensions: readonly string[];
  readonly refusal?: Refusal;
}

/**
 * The members that `statement` removed from extensions that are still there. PostgreSQL refuses a
 * `DROP` that names a member, and a cascade that reaches one drops its extension (and with it every
 * member and what depends on them), as `findDependentObjects` does (checked on 18.7): the refusal,
 * or the extensions to drop with `CASCADE`. `before` is the members before the statement, and
 * `targeted` the objects (`slot\\0key`) that `DROP OWNED` names by their owner.
 */
export const lostMembers = (
  before: readonly Member[],
  after: ExtensionStructure,
  statement: { readonly _tag: string },
  targeted?: ReadonlySet<string>,
): LostMembers => {
  const now = listMembers(after);
  const declared = new Set(after.extensions.map((item) => item.name));
  const counts = (members: readonly Member[]) => {
    const found = new Map<string, number>();
    members.forEach(({ extension }) => found.set(extension, (found.get(extension) ?? 0) + 1));
    return found;
  };
  const was = counts(before);
  const is = counts(now);
  const extensions = [...was.keys()].filter(
    (name) => declared.has(name) && (is.get(name) ?? 0) < was.get(name)!,
  );
  if (extensions.length === 0) {
    return { extensions };
  }
  const kept = new Set(now.map(({ key, slot }) => `${slot}\u0000${key}`));
  // A lost member whose object is still in the state lost its mark by a replay bug: no cascade.
  const gone = new Set(
    before
      .filter(
        (member) =>
          !kept.has(`${member.slot}\u0000${member.key}`) &&
          !(mapOf(after, member.slot)?.has(member.key) ?? false),
      )
      .map(({ extension }) => extension),
  );
  const names = dropTags.has(statement._tag) ? written(statement) : [];
  const named = before.find(
    (member) =>
      extensions.includes(member.extension) &&
      !kept.has(`${member.slot}\u0000${member.key}`) &&
      (targeted?.has(`${member.slot}\u0000${member.key}`) === true ||
        (dropTagOf[member.slot] !== undefined
          ? statement._tag === dropTagOf[member.slot]
          : names.some(
              (item) =>
                item.name === member.name &&
                (member.schema === undefined || extensionSchema(item) === member.schema),
            ))),
  );
  return named === undefined
    ? { extensions: extensions.filter((name) => gone.has(name)) }
    : {
        extensions: [],
        refusal: {
          code: "DependentObject",
          reason: `cannot drop ${named.label} because extension ${writtenName(named.extension)} requires it`,
        },
      };
};

type Located =
  | {
      readonly extension: string | undefined;
      readonly key: string;
      readonly label: string;
      readonly slot: Slot;
    }
  | { readonly catalog: string; readonly label: string }
  | Refusal;

const undeclared = (code: string, what: string): Refusal => ({
  code,
  reason: `${what} does not exist, or no earlier statement declares it`,
});

const wrongKind = (name: string, wanted: string): Refusal => ({
  code: "WrongObjectKind",
  reason: `"${name}" is not ${wanted}`,
});

const routineWants = new Set<string>(["AGGREGATE", "FUNCTION", "PROCEDURE", "ROUTINE"]);

/** The diagnostic code of a missing object of each catalog kind (ADR 0073 Decision 14.2). */
const missingCodes: Readonly<Record<string, string>> = {
  "ACCESS METHOD": "UndeclaredAccessMethod",
  CAST: "UndeclaredCast",
  CONVERSION: "UndeclaredConversion",
  "FOREIGN DATA WRAPPER": "UndeclaredForeignDataWrapper",
  LANGUAGE: "UndeclaredLanguage",
  OPERATOR: "UndeclaredOperator",
  "OPERATOR CLASS": "UndeclaredOperatorClass",
  "OPERATOR FAMILY": "UndeclaredOperatorFamily",
  SERVER: "UndeclaredServer",
  "TEXT SEARCH CONFIGURATION": "UndeclaredTextSearchConfiguration",
  "TEXT SEARCH DICTIONARY": "UndeclaredTextSearchDictionary",
  "TEXT SEARCH PARSER": "UndeclaredTextSearchParser",
  "TEXT SEARCH TEMPLATE": "UndeclaredTextSearchTemplate",
  TRANSFORM: "UndeclaredTransform",
};

/** The slot of the kinds a comment target names, by the first part of its slot. */
const slotOfKind: Readonly<Record<string, Slot>> = {
  accessMethod: "accessMethods",
  cast: "casts",
  conversion: "conversions",
  foreignDataWrapper: "foreignData",
  language: "languages",
  operator: "operators",
  operatorClass: "operatorClasses",
  operatorFamily: "operatorFamilies",
  server: "foreignData",
  textSearch: "textSearch",
  transform: "transforms",
};

/** Resolves a catalog kind as `COMMENT ON` does: the replay's own lookups, with their codes. */
export type MemberResolver = (target: CommentTarget) => CommentResolution;

/** The object a member of the catalog kinds names, a catalog object of a declared extension, or why it names none. */
const locateCatalog = (
  state: ExtensionStructure,
  member: ExtensionMember,
  resolve: MemberResolver | undefined,
): Located => {
  const noun = member.kind.toLowerCase();
  const code = missingCodes[member.kind]!;
  if (resolve === undefined) {
    return undeclared(code, noun);
  }
  const resolution = resolve(member as CommentTarget);
  if (!("code" in resolution)) {
    const [kind, ...keys] = JSON.parse(resolution.slot) as string[];
    const slot = slotOfKind[kind!]!;
    const key = slot === "operatorClasses" ? `${keys[0]}\u0001${keys[1]}` : keys[0]!;
    const item = mapOf(state, slot)!.get(key)!;
    return { extension: memberOf(item), key, label: labelOf(slot, item), slot };
  }
  if (resolution.provided !== undefined) {
    return { catalog: resolution.provided.extension, label: `${noun} ${resolution.label}` };
  }
  if (
    resolution.code === "ExternalObjectComment" &&
    (member.kind === "FOREIGN DATA WRAPPER" || member.kind === "SERVER")
  ) {
    return {
      code,
      reason: `${noun} "${resolution.label}" is external, which another tool owns, so it cannot be a member`,
    };
  }
  if (resolution.code === "InvalidCommentTarget" && resolution.message.includes("is built in")) {
    return {
      code,
      reason: `${noun} ${resolution.label} is built in, which no schema file declares`,
    };
  }
  return {
    code: resolution.code.startsWith("Undeclared") ? resolution.code : code,
    reason: resolution.message.replace(/^COMMENT ON [^:]*: /u, ""),
  };
};

/** The object a member names, a catalog object of a declared extension, or why it names none. */
const locate = (
  state: ExtensionStructure,
  member: AlterExtensionMember["member"],
  resolve: MemberResolver | undefined,
): Located => {
  const found = (slot: Slot, key: string): Located => {
    const item = mapOf(state, slot)!.get(key)!;
    return { extension: memberOf(item), key, label: labelOf(slot, item), slot };
  };
  const holds = (slot: Slot, key: string) => mapOf(state, slot)?.has(key) === true;
  const declares = (extension: string, schema: string) =>
    [...state.extensions, ...state.externalExtensions].some(
      (item) => item.name === extension && extensionSchema(item) === schema,
    );
  switch (member.kind) {
    case "SCHEMA":
      return holds("namespaces", member.name)
        ? found("namespaces", member.name)
        : undeclared("UndeclaredNamespace", `schema "${member.name}"`);
    case "EVENT TRIGGER":
      return holds("eventTriggers", member.name)
        ? found("eventTriggers", member.name)
        : undeclared("UndeclaredEventTrigger", `event trigger "${member.name}"`);
    case "TABLE":
    case "FOREIGN TABLE":
    case "VIEW":
    case "MATERIALIZED VIEW":
    case "SEQUENCE":
    case "DOMAIN":
    case "TYPE":
    case "COLLATION": {
      const identity = relationIdentity(member.schema, member.name);
      const key = tableKey(identity);
      const written = shown(qualifiedName(identity));
      const view = state.views.get(key);
      const table = state.relations.get(key);
      const held: { readonly noun: string; readonly slot: Slot } | undefined =
        table !== undefined
          ? { noun: isForeignTable(table) ? "foreign table" : "table", slot: "relations" }
          : view !== undefined
            ? { noun: isMaterialized(view) ? "materialized view" : "view", slot: "views" }
            : state.sequences.has(key)
              ? { noun: "sequence", slot: "sequences" }
              : undefined;
      switch (member.kind) {
        case "TABLE":
        case "FOREIGN TABLE":
        case "VIEW":
        case "MATERIALIZED VIEW":
        case "SEQUENCE": {
          const wanted = member.kind.toLowerCase();
          if (held?.noun === wanted) {
            return found(held.slot, key);
          }
          if (held !== undefined) {
            return wrongKind(member.name, `a ${wanted}`);
          }
          const code =
            member.kind === "TABLE" || member.kind === "FOREIGN TABLE"
              ? "UndeclaredTable"
              : member.kind === "SEQUENCE"
                ? "UndeclaredSequence"
                : "UndeclaredView";
          return state.declaredExternalTables.some((item) => tableKey(item.identity) === key)
            ? {
                code,
                reason: `${wanted} "${written}" is external, which another tool owns, so it cannot be a member`,
              }
            : undeclared(code, `relation "${written}"`);
        }
        case "COLLATION":
          return holds("collations", key)
            ? found("collations", key)
            : undeclared("UndeclaredCollation", `collation "${written}"`);
        case "DOMAIN":
          if (holds("domains", key)) {
            return found("domains", key);
          }
          return holds("enums", key) || holds("types", key)
            ? wrongKind(member.name, "a domain")
            : undeclared("UndeclaredType", `type "${written}"`);
        case "TYPE": {
          for (const slot of ["enums", "types", "domains"] as const) {
            if (holds(slot, key)) {
              return found(slot, key);
            }
          }
          const provided = extensionType(member.name);
          return provided !== undefined && declares(provided.extension.name, identity.schema!)
            ? { catalog: provided.extension.name, label: `type ${shown(written)}` }
            : undeclared("UndeclaredType", `type "${written}"`);
        }
      }
      return undeclared("UndeclaredTable", `relation "${written}"`);
    }
    default: {
      if (!routineWants.has(member.kind)) {
        return locateCatalog(state, member, resolve);
      }
      const lookup = resolveRoutine(state.functions, member as never, member.kind as RoutineWord);
      if ("problem" in lookup) {
        const { code, reason } = lookup.problem;
        const identity = relationIdentity(
          (member as { schema?: string }).schema,
          (member as { name: string }).name,
        );
        const overloads = extensionFunctions((member as { name: string }).name).filter(
          ({ extension }) => declares(extension.name, identity.schema!),
        );
        const listed = (member as { arguments?: readonly unknown[] }).arguments?.length;
        const provided =
          overloads.find(({ value }) => value.arguments.length === listed) ?? overloads[0];
        return code === "UndeclaredFunction" && provided !== undefined
          ? {
              catalog: provided.extension.name,
              label: `function ${shown(qualifiedName(identity))}(${provided.value.arguments.join(",")})`,
            }
          : { code, reason };
      }
      return found("functions", lookup.key);
    }
  }
};

export const forgetsComments = (state: ExtensionStructure, slot: Slot, key: string) => {
  const kinds: Partial<Record<Slot, readonly string[]>> = {
    accessMethods: ["accessMethod"],
    casts: ["cast"],
    collations: ["collation"],
    conversions: ["conversion"],
    domains: ["domain"],
    enums: ["enum", "type"],
    eventTriggers: ["eventTrigger"],
    foreignData: ["foreignDataWrapper", "server"],
    functions: ["function"],
    languages: ["language"],
    namespaces: ["namespace"],
    operatorClasses: ["operatorClass"],
    operatorFamilies: ["operatorFamily"],
    operators: ["operator"],
    relations: ["table"],
    sequences: ["sequence"],
    textSearch: ["textSearch"],
    transforms: ["transform"],
    types: ["type"],
    views: ["view"],
  };
  (kinds[slot] ?? []).forEach((kind) =>
    forgetSlot(state.comments, JSON.stringify([kind, ...key.split("\u0001")])),
  );
};

/**
 * `ALTER EXTENSION name ADD | DROP member`, in PostgreSQL's order: the extension, the object, then
 * its membership. Nothing changes when a refusal is returned. `resolve` finds the objects of the
 * catalog kinds (ADR 0073 Decision 2.7) as `COMMENT ON` does.
 */
export const changeMember = (
  state: ExtensionStructure,
  statement: AlterExtensionMember,
  resolve?: MemberResolver,
): Refusal | undefined => {
  const { name } = statement;
  const unmanaged = notManaged(state, name);
  if (unmanaged !== undefined) {
    return unmanaged;
  }
  const adding = statement.action === "ADD";
  const target = locate(state, statement.member, resolve);
  if ("code" in target) {
    return target;
  }
  const extension = state.extensions.find((item) => item.name === name)!;
  if ("catalog" in target) {
    // A catalog object belongs to the extension that provides it (Decision 13.3).
    return adding
      ? {
          code: "IncompatibleChange",
          reason: `${target.label} is already a member of extension "${target.catalog}"`,
        }
      : {
          code: NotModelledYet,
          reason: `DROP ${statement.member.kind}: ${target.label} is provided by the catalog of extension "${target.catalog}"; dropping a catalog member is a limit of the model (it holds no object of an extension's catalog), not a PostgreSQL refusal`,
        };
  }
  if (
    adding &&
    statement.member.kind === "SCHEMA" &&
    extensionSchema(extension) === statement.member.name
  ) {
    return {
      code: "IncompatibleChange",
      reason: `cannot add schema "${statement.member.name}" to extension "${name}" because the schema contains the extension`,
    };
  }
  if (adding && target.extension !== undefined) {
    return {
      code: "IncompatibleChange",
      reason: `${target.label} is already a member of extension "${target.extension}"`,
    };
  }
  if (!adding && target.extension !== name) {
    return {
      code: "IncompatibleChange",
      reason: `${target.label} is not a member of extension "${name}"`,
    };
  }
  setItem(
    state,
    target.slot,
    target.key,
    withMember(mapOf(state, target.slot)!.get(target.key)!, target.slot, adding ? name : undefined),
  );
  return undefined;
};

const identitiesOf = (state: ExtensionStructure, slot: Slot, keys: readonly string[]) =>
  keys.flatMap((key) => {
    const item = mapOf(state, slot)?.get(key);
    return item?.identity === undefined ? [] : [item.identity];
  });

/**
 * Drops the members of `extension` as `DROP EXTENSION` does, in an order in which members that use
 * one another go together: event triggers, casts, transforms and conversions, views, foreign
 * tables with their servers and wrappers, text search objects, operator classes and families,
 * operators, access methods, languages with the functions written in them, then functions, tables,
 * sequences, types, collations and schemas. What else depends on a member refuses, or with
 * `cascade` goes with it.
 */
export const dropMembers = (
  state: ExtensionStructure,
  extension: string,
  cascade: boolean,
  { collationUsers, dropSchemas }: MemberDrops,
): Refusal | undefined => {
  const members = (slot: Slot) =>
    listMembers(state)
      .filter((member) => member.extension === extension && member.slot === slot)
      .map(({ key }) => key);
  const drop: MemberDrop = {
    cascade,
    extension,
    forget: (slot, key) => forgetsComments(state, slot, key),
    members,
  };
  members("eventTriggers").forEach((key) => {
    state.eventTriggers?.delete(key);
    forgetsComments(state, "eventTriggers", key);
  });
  const early = dropConversionsCastsTransforms(state, drop);
  if (early !== undefined) {
    return early;
  }
  for (const materialized of [false, true]) {
    const views = members("views").filter(
      (key) => isMaterialized(state.views.get(key)!) === materialized,
    );
    const refusal =
      views.length === 0
        ? undefined
        : dropViews(state, identitiesOf(state, "views", views), materialized, false, cascade);
    if (refusal !== undefined) {
      return refusal;
    }
  }
  for (const phase of [dropForeign, dropSearchAndOperators, dropLanguages]) {
    const refusal = phase(state, drop);
    if (refusal !== undefined) {
      return refusal;
    }
  }
  const functions = new Map(
    members("functions").map((key) => [key, functionText(state.functions.get(key)!)] as const),
  );
  const droppedFunctions =
    functions.size === 0 ? undefined : dropFunctions(state, functions, cascade);
  if (droppedFunctions !== undefined) {
    return droppedFunctions;
  }
  const tables = members("relations");
  const droppedTables = tables.length === 0 ? undefined : dropTables(state, tables, cascade);
  if (droppedTables !== undefined) {
    return droppedTables;
  }
  const sequences = identitiesOf(state, "sequences", members("sequences"));
  const droppedSequences =
    sequences.length === 0 ? undefined : dropSequences(state, sequences, false, cascade);
  if (droppedSequences !== undefined) {
    return droppedSequences;
  }
  const domains = members("domains");
  const types = [
    ...identitiesOf(state, "enums", members("enums")),
    ...identitiesOf(state, "types", members("types")),
    ...identitiesOf(state, "domains", domains),
  ];
  const droppedTypes = types.length === 0 ? undefined : dropTypes(state, types, cascade);
  if (droppedTypes !== undefined) {
    return droppedTypes;
  }
  for (const key of domains) {
    state.domains.delete(key);
    forgetsComments(state, "domains", key);
  }
  for (const key of members("collations")) {
    const identity = state.collations!.get(key)!.identity;
    const users = collationUsers(identity);
    if (users.length > 0) {
      return {
        code: "DependentObject",
        reason: `collation ${qualifiedName(identity)} is used by ${users.join(", ")}; CASCADE would drop them, which is not modelled`,
      };
    }
    state.collations!.delete(key);
    forgetsComments(state, "collations", key);
  }
  const schemas = members("namespaces");
  return schemas.length === 0 ? undefined : dropSchemas(schemas, cascade);
};

/**
 * `ALTER EXTENSION … SET SCHEMA` moves the members that are in the extension's schema, as
 * `AlterExtensionNamespace` does. A member elsewhere refuses the move, a member schema does not
 * move, and the target may not be one of them. Returns the refusal, or the keys of the relations
 * and views it moved (old key, new key).
 */
export const moveMembers = (
  state: ExtensionStructure,
  extension: string,
  from: string,
  to: string,
): Refusal | readonly (readonly [string, string])[] => {
  const members = listMembers(state).filter((member) => member.extension === extension);
  if (members.some(({ key, slot }) => slot === "namespaces" && key === to)) {
    return {
      code: "IncompatibleChange",
      reason: `cannot move extension "${extension}" into schema "${to}" because the extension contains the schema`,
    };
  }
  const moving = members.filter(({ slot }) => !unscoped.has(slot));
  for (const member of moving) {
    const item = mapOf(state, member.slot)!.get(member.key)!;
    if (item.identity?.schema !== from) {
      return {
        code: "IncompatibleChange",
        reason: `extension "${extension}" does not support SET SCHEMA: ${member.label} is not in the extension's schema "${from}"`,
      };
    }
  }
  const moved: (readonly [string, string])[] = [];
  for (const member of moving) {
    const item = mapOf(state, member.slot)!.get(member.key)!;
    const next = relationIdentity(to, item.identity!.name);
    let refusal: Refusal | undefined;
    switch (member.slot) {
      case "relations":
        refusal = moveTable(state, member.key, to);
        break;
      case "views":
        refusal = moveView(state, member.key, to);
        break;
      case "sequences":
        refusal = moveSequence(state, member.key, to);
        break;
      case "functions":
        refusal = relocate(state, member.key, item as DatabaseFunction, next, false);
        break;
      case "collations": {
        const target = tableKey(next);
        if (state.collations!.has(target)) {
          refusal = {
            code: "DuplicateCollation",
            reason: `collation "${next.name}" already exists in schema "${to}"`,
          };
          break;
        }
        const collation = state.collations!.get(member.key)!;
        state.collations!.delete(member.key);
        state.collations!.set(target, movedCollation(collation, next));
        break;
      }
      case "conversions":
      case "operatorClasses":
      case "operatorFamilies":
      case "operators":
      case "textSearch":
        refusal = moveCatalogMember(state, member.slot, member.key, next);
        break;
      default:
        refusal = relocateType(state, item.identity!, next);
    }
    if (refusal !== undefined) {
      return refusal;
    }
    if (member.slot === "relations" || member.slot === "views") {
      moved.push([member.key, tableKey(next)]);
    }
  }
  return moved;
};

/** The members that live in no schema: the others are moved, or refuse the move. */
const unscoped: ReadonlySet<Slot> = new Set([
  "accessMethods",
  "casts",
  "eventTriggers",
  "foreignData",
  "languages",
  "namespaces",
  "transforms",
]);
const failure = (message: string) => Effect.fail(new EncodeError({ message }));

/** An object of a model of a kind an extension can own, as `ALTER EXTENSION` names it. */
export interface ModelObject {
  /** The extension it is a member of, if any. */
  readonly extension?: string;
  readonly member: ExtensionMember;
  /** Identifies the object among those of a model, and sorts the members of one extension. */
  readonly order: string;
}

/**
 * The objects of a model that an extension can own, with their membership. A member of an extension
 * the model does not declare, or a function whose argument types the syntax cannot write, fails with
 * `EncodeError`.
 */
export const modelObjects = (
  model: DatabaseSchema,
): Effect.Effect<readonly ModelObject[], EncodeError> =>
  Effect.gen(function* () {
    const declared = new Set((model.extensions ?? []).map((item) => item.name));
    const found: {
      extension?: string;
      readonly member: ExtensionMember;
      readonly order: string;
    }[] = [];
    const add = function* (
      item: object,
      order: string,
      member: () => Effect.Effect<ExtensionMember, EncodeError>,
    ) {
      const extension = memberOf(item);
      if (extension !== undefined && !declared.has(extension)) {
        return yield* failure(
          `Database model has an object that is a member of extension ${writtenName(extension)}, which it does not declare`,
        );
      }
      found.push({
        ...(extension === undefined ? {} : { extension }),
        member: yield* member(),
        order,
      });
    };
    const relation =
      (
        kind:
          | "SEQUENCE"
          | "TABLE"
          | "FOREIGN TABLE"
          | "VIEW"
          | "MATERIALIZED VIEW"
          | "COLLATION"
          | "CONVERSION"
          | "DOMAIN"
          | "TYPE"
          | "TEXT SEARCH CONFIGURATION"
          | "TEXT SEARCH DICTIONARY"
          | "TEXT SEARCH PARSER"
          | "TEXT SEARCH TEMPLATE",
      ) =>
      (item: { readonly identity: TableIdentity }) =>
        Effect.succeed<ExtensionMember>({
          kind,
          name: item.identity.name,
          schema: item.identity.schema!,
        });
    for (const item of model.namespaces ?? []) {
      yield* add(item, `0 ${item.name}`, () => Effect.succeed({ kind: "SCHEMA", name: item.name }));
    }
    for (const item of model.tables ?? []) {
      yield* add(item, `1 ${tableKey(item.identity)}`, () =>
        relation(isForeignTable(item) ? "FOREIGN TABLE" : "TABLE")(item),
      );
    }
    for (const item of model.views ?? []) {
      yield* add(item, `2 ${tableKey(item.identity)}`, () =>
        relation(isMaterialized(item) ? "MATERIALIZED VIEW" : "VIEW")(item),
      );
    }
    for (const item of model.sequences ?? []) {
      yield* add(item, `3 ${tableKey(item.identity)}`, () => relation("SEQUENCE")(item));
    }
    for (const fn of model.functions ?? []) {
      yield* add(fn, `4 ${functionText(fn)}`, () =>
        Effect.gen(function* () {
          const name = { name: fn.name, schema: fn.identity.schema! };
          if (isAggregate(fn)) {
            return { kind: "AGGREGATE", ...name, signature: yield* aggregateSignatureOf(fn) };
          }
          const types = fn.signature.map((value) => typeSyntax(value));
          if (types.some((type) => type === undefined)) {
            return yield* failure(
              `Function ${functionText(fn)} has an argument type that PostgreSQL syntax cannot write`,
            );
          }
          return {
            kind: isProcedure(fn) ? "PROCEDURE" : "FUNCTION",
            ...name,
            arguments: types.map((type) => ({ type: type as TypeName })),
          };
        }),
      );
    }
    for (const item of model.enums ?? []) {
      yield* add(item, `5 ${tableKey(item.identity)}`, () => relation("TYPE")(item));
    }
    for (const item of model.types ?? []) {
      yield* add(item, `5 ${tableKey(item.identity)}`, () => relation("TYPE")(item));
    }
    for (const item of model.domains ?? []) {
      yield* add(item, `5 ${tableKey(item.identity)}`, () => relation("DOMAIN")(item));
    }
    for (const item of model.collations ?? []) {
      yield* add(item, `6 ${tableKey(item.identity)}`, () => relation("COLLATION")(item));
    }
    for (const item of model.eventTriggers ?? []) {
      yield* add(item, `7 ${item.name}`, () =>
        Effect.succeed({ kind: "EVENT TRIGGER", name: item.name }),
      );
    }
    const written = function* (value: unknown, what: string) {
      const type = typeSyntax(value);
      if (type === undefined) {
        return yield* failure(`${what} has a type that PostgreSQL syntax cannot write`);
      }
      return type as TypeName;
    };
    for (const item of model.accessMethods ?? []) {
      yield* add(item, `8 accessMethod ${item.name}`, () =>
        Effect.succeed({ kind: "ACCESS METHOD", name: item.name }),
      );
    }
    for (const item of model.casts ?? []) {
      yield* add(item, `8 cast ${JSON.stringify([item.source, item.target])}`, () =>
        Effect.gen(function* () {
          const source = yield* written(item.source, "A cast");
          const target = yield* written(item.target, "A cast");
          return { kind: "CAST", source, target } as const;
        }),
      );
    }
    for (const item of model.conversions ?? []) {
      yield* add(item, `8 conversion ${tableKey(item.identity)}`, () =>
        relation("CONVERSION")(item),
      );
    }
    for (const item of model.foreignData ?? []) {
      if (item.kind !== "userMapping") {
        yield* add(item, `8 foreignData ${item.kind} ${item.name}`, () =>
          Effect.succeed<ExtensionMember>({
            kind: item.kind === "server" ? "SERVER" : "FOREIGN DATA WRAPPER",
            name: item.name,
          }),
        );
      }
    }
    for (const item of model.languages ?? []) {
      yield* add(item, `8 language ${item.name}`, () =>
        Effect.succeed({ kind: "LANGUAGE", name: item.name }),
      );
    }
    for (const item of model.operators ?? []) {
      yield* add(item, `8 operator ${operatorKey(item)}`, () =>
        Effect.gen(function* () {
          return {
            kind: "OPERATOR",
            ...(item.left === undefined ? {} : { left: yield* written(item.left, "An operator") }),
            name: item.identity.name,
            right: yield* written(item.right, "An operator"),
            schema: item.identity.schema!,
          } as const;
        }),
      );
    }
    for (const family of model.operatorFamilies ?? []) {
      const of = (kind: "OPERATOR CLASS" | "OPERATOR FAMILY", identity: TableIdentity) =>
        Effect.succeed<ExtensionMember>({
          kind,
          method: family.method,
          name: identity.name,
          schema: identity.schema!,
        });
      yield* add(family, `8 family ${operatorFamilyKey(family)}`, () =>
        of("OPERATOR FAMILY", family.identity),
      );
      for (const item of family.classes ?? []) {
        yield* add(
          item,
          `8 family ${operatorFamilyKey(family)} class ${tableKey(item.identity)}`,
          () => of("OPERATOR CLASS", item.identity),
        );
      }
    }
    for (const item of model.textSearch ?? []) {
      yield* add(item, `8 textSearch ${textSearchKey(item)}`, () =>
        relation(`TEXT SEARCH ${item.kind.toUpperCase()}` as "TEXT SEARCH PARSER")(item),
      );
    }
    for (const item of model.transforms ?? []) {
      yield* add(item, `8 transform ${transformId(item.type, item.language)}`, () =>
        Effect.gen(function* () {
          return {
            kind: "TRANSFORM",
            language: item.language,
            type: yield* written(item.type, "A transform"),
          } as const;
        }),
      );
    }
    return found;
  });

/** `ALTER EXTENSION name ADD | DROP member` for the objects, by extension then kind. */
export const memberOrder = (
  objects: readonly (ModelObject & { readonly extension: string })[],
  action: "ADD" | "DROP",
): readonly AlterExtensionMember[] =>
  objects
    .toSorted(
      (left, right) =>
        compareCodePoints(left.extension, right.extension) ||
        compareCodePoints(left.order, right.order),
    )
    .map(({ extension, member }): AlterExtensionMember => ({
      _tag: "AlterExtensionMember",
      action,
      member,
      name: extension,
    }));

/**
 * The `ALTER EXTENSION … ADD` of every member of a model, by extension and kind. They come after
 * the objects and the extensions they name exist.
 */
export const memberStatements = (
  model: DatabaseSchema,
): Effect.Effect<readonly AlterExtensionMember[], EncodeError> =>
  Effect.map(modelObjects(model), (objects) =>
    memberOrder(
      objects.filter(
        (item): item is ModelObject & { readonly extension: string } =>
          item.extension !== undefined,
      ),
      "ADD",
    ),
  );

const slotLists = [
  "accessMethods",
  "casts",
  "collations",
  "conversions",
  "domains",
  "enums",
  "eventTriggers",
  "foreignData",
  "functions",
  "languages",
  "namespaces",
  "operators",
  "sequences",
  "tables",
  "textSearch",
  "transforms",
  "types",
  "views",
] as const;

const slotOf: Record<(typeof slotLists)[number], Slot> = {
  accessMethods: "accessMethods",
  casts: "casts",
  collations: "collations",
  conversions: "conversions",
  domains: "domains",
  enums: "enums",
  eventTriggers: "eventTriggers",
  foreignData: "foreignData",
  functions: "functions",
  languages: "languages",
  namespaces: "namespaces",
  operators: "operators",
  sequences: "sequences",
  tables: "relations",
  textSearch: "textSearch",
  transforms: "transforms",
  types: "types",
  views: "views",
};

/**
 * The model without the membership of its objects (their bags lose `postgresql:memberOf`), and
 * each object that changed with its replacement: membership is written by `ALTER EXTENSION`, so a
 * change of it alone is no change of the object.
 */
export const withoutMembership = (
  model: DatabaseSchema,
  replaced: Map<object, object>,
): DatabaseSchema => {
  const lists: Record<string, unknown> = {};
  for (const list of slotLists) {
    const items = (model as unknown as Record<string, readonly object[] | undefined>)[list];
    if (items?.some((item) => memberOf(item) !== undefined)) {
      lists[list] = items.map((item) => {
        if (memberOf(item) === undefined) {
          return item;
        }
        const next = withMember(item, slotOf[list], undefined);
        replaced.set(item, next);
        return next;
      });
    }
  }
  // The classes live in their families: the family and each class lose their own membership.
  const families = model.operatorFamilies;
  if (
    families?.some(
      (family) =>
        memberOf(family) !== undefined ||
        (family.classes ?? []).some((item) => memberOf(item) !== undefined),
    )
  ) {
    lists["operatorFamilies"] = families.map((family) => {
      const classes = (family.classes ?? []).map((item) => {
        if (memberOf(item) === undefined) {
          return item;
        }
        const next = withMember(item, "operatorClasses", undefined);
        replaced.set(item, next);
        return next;
      });
      const free =
        memberOf(family) === undefined ? family : withMember(family, "operatorFamilies", undefined);
      if (free === family && classes.every((item, at) => item === family.classes![at])) {
        return family;
      }
      const next = { ...free, ...(family.classes === undefined ? {} : { classes }) };
      replaced.set(family, next);
      return next;
    });
  }
  return Object.keys(lists).length === 0 ? model : { ...model, ...lists };
};
