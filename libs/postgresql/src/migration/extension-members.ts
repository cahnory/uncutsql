// The members of extensions in `generate` (ADR 0061 Decisions 2.5 and 13.3). Membership is the key
// `postgresql:memberOf` in the bag of the member, which `diff` sees as a change of the object; the
// lowering reads it apart from the object and writes `ALTER EXTENSION … ADD | DROP`:
// - a new member, or a kept object that becomes a member, is added once both exist (last);
// - a kept object that stops being a member, a removed member of a kept extension, and a member
//   that the plan drops and creates again are released first, because PostgreSQL refuses to drop a
//   member (2BP01);
// - the members of a dropped extension that the after model removes are written as nothing: only
//   `DROP EXTENSION` removes them.
import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type {
  DatabaseFunction,
  DatabaseMigration,
  DatabaseSchema,
  MigrationProcedure,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { ExtensionMember } from "../codecs/create-extension.ts";
import {
  functionText,
  memberOrder,
  modelObjects,
  withoutMembership,
} from "../model/extension-members.ts";
import type { ModelObject } from "../model/extension-members.ts";
import { extensionByName } from "../model/extensions/catalog.ts";
import { extensionSchema } from "../model/extensions/declarations.ts";
import { isAggregate, typeSyntax } from "../model/functions.ts";
import type { FunctionSignature, MigrationOperation } from "./plan.ts";

/** What the lowering needs of the members: the models and migration it reads, and the operations. */
export interface MemberPlan {
  readonly after: DatabaseSchema;
  readonly before: DatabaseSchema;
  /**
   * The operations with the membership statements: releases first, additions last, and no drop of
   * what `DROP EXTENSION` removes. `marks` are positions in `operations` that follow the changes.
   */
  readonly finish: (
    operations: readonly MigrationOperation[],
    marks: readonly number[],
  ) => { readonly marks: readonly number[]; readonly operations: readonly MigrationOperation[] };
  readonly migration: DatabaseMigration;
}

/** The procedures that hold an object before and after, which a change of membership alone makes. */
const pairedTags: ReadonlySet<string> = new Set([
  "AlterAccessMethod",
  "AlterCast",
  "AlterCollation",
  "AlterConversion",
  "AlterDomain",
  "AlterEnum",
  "AlterEventTrigger",
  "AlterForeignData",
  "AlterLanguage",
  "AlterNamespace",
  "AlterOperator",
  "AlterOperatorClass",
  "AlterOperatorFamily",
  "AlterSequence",
  "AlterTextSearchObject",
  "AlterTransform",
  "AlterType",
  "ReplaceFunction",
  "ReplaceView",
]);

/** `value` with every object of `replaced` swapped for its replacement, sharing what did not change. */
const substitute = (value: unknown, replaced: ReadonlyMap<object, object>): unknown => {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const hit = replaced.get(value);
  if (hit !== undefined) {
    return hit;
  }
  if (Array.isArray(value)) {
    const next = value.map((item) => substitute(item, replaced));
    return next.every((item, at) => item === value[at]) ? value : next;
  }
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    return value;
  }
  let changed = false;
  const entries = Object.entries(value).map(([key, item]) => {
    const next = substitute(item, replaced);
    changed ||= next !== item;
    return [key, next] as const;
  });
  return changed ? Object.fromEntries(entries) : value;
};

const sameValue = (left: unknown, right: unknown): boolean =>
  schemaValueEqual(left as SchemaValue, right as SchemaValue);

/** The order keys of the members of the before model that `test` accepts. */
type MemberFinder = (test: (member: ExtensionMember) => boolean) => readonly string[];

/** The catalog kinds' drop operations name a member by its syntax; the order key is found among the members. */
const catalogDrop = (
  operation: MigrationOperation,
  find: MemberFinder,
): readonly string[] | undefined => {
  const named = (kind: string, name: string, schema?: string) =>
    find(
      (member) =>
        member.kind === kind &&
        "name" in member &&
        member.name === name &&
        (schema === undefined || ("schema" in member && member.schema === schema)),
    );
  switch (operation._tag) {
    case "DropAccessMethod":
      return named("ACCESS METHOD", operation.name);
    case "DropConversion":
      return named("CONVERSION", operation.name, operation.schema);
    case "DropLanguage":
      return named("LANGUAGE", operation.name);
    case "DropTextSearch":
      return named(`TEXT SEARCH ${operation.kind.toUpperCase()}`, operation.name, operation.schema);
    case "DropForeignData":
      return operation.kind === "userMapping"
        ? []
        : named(operation.kind === "server" ? "SERVER" : "FOREIGN DATA WRAPPER", operation.name);
    case "DropCast":
      return find(
        (member) =>
          member.kind === "CAST" &&
          sameValue(member.source, operation.source) &&
          sameValue(member.target, operation.target),
      );
    case "DropTransform":
      return find(
        (member) =>
          member.kind === "TRANSFORM" &&
          member.language === operation.statement.language &&
          sameValue(member.type, operation.statement.type),
      );
    case "DropOperatorClass": {
      const { method, name, schema } = operation.statement;
      return find(
        (member) =>
          member.kind ===
            (operation.statement._tag === "DropOperatorClass"
              ? "OPERATOR CLASS"
              : "OPERATOR FAMILY") &&
          "method" in member &&
          member.method === method &&
          member.name === name &&
          (schema === undefined || ("schema" in member && member.schema === schema)),
      );
    }
    case "DropOperator": {
      const { left, name, right, schema } = operation.operator;
      const same = find(
        (member) =>
          member.kind === "OPERATOR" &&
          member.name === name &&
          (schema === undefined || member.schema === schema),
      );
      return same.length <= 1
        ? same
        : find(
            (member) =>
              member.kind === "OPERATOR" &&
              member.name === name &&
              (schema === undefined || member.schema === schema) &&
              sameValue(member.left, left?.type) &&
              sameValue(member.right, right.type),
          );
    }
    default:
      return undefined;
  }
};

/** The member ids of a drop: the order keys of `modelObjects`, for the kinds a drop operation names. */
const droppedBy = (
  operation: MigrationOperation,
  functionId: (signature: FunctionSignature) => string | undefined,
  find: MemberFinder,
): readonly string[] => {
  const catalog = catalogDrop(operation, find);
  if (catalog !== undefined) {
    return catalog;
  }
  const keyed = (kind: number, items: readonly TableIdentity[]) =>
    items.map((item) => `${kind} ${tableKey(item)}`);
  switch (operation._tag) {
    case "DropTables":
      return keyed(1, operation.tables);
    case "DropView":
      return keyed(2, [operation.view]);
    case "DropSequences":
      return keyed(3, operation.sequences);
    case "DropFunctions":
      return operation.functions.flatMap((item) => functionId(item) ?? []);
    case "DropType":
      return keyed(5, [operation.type]);
    case "DropDomain":
      return keyed(5, [operation.domain]);
    case "DropCollation":
      return keyed(6, [operation.collation]);
    case "DropEventTrigger":
      return [`7 ${operation.name}`];
    case "DropSchema":
      return [`0 ${operation.name}`];
    default:
      return [];
  }
};

/** `operation` without the objects of `gone`, or `undefined` when nothing is left of it. */
const withoutDropped = (
  operation: MigrationOperation,
  gone: ReadonlySet<string>,
  functionId: (signature: FunctionSignature) => string | undefined,
  find: MemberFinder,
): MigrationOperation | undefined => {
  const ids = droppedBy(operation, functionId, find);
  if (!ids.some((id) => gone.has(id))) {
    return operation;
  }
  switch (operation._tag) {
    case "DropTables": {
      const tables = operation.tables.filter((item) => !gone.has(`1 ${tableKey(item)}`));
      return tables.length === 0 ? undefined : { ...operation, tables };
    }
    case "DropSequences": {
      const sequences = operation.sequences.filter((item) => !gone.has(`3 ${tableKey(item)}`));
      return sequences.length === 0 ? undefined : { ...operation, sequences };
    }
    case "DropFunctions": {
      const functions = operation.functions.filter((item) => !gone.has(functionId(item) ?? ""));
      return functions.length === 0 ? undefined : { ...operation, functions };
    }
    default:
      return undefined;
  }
};

/**
 * `value` with the schema `from` read as `to` where it qualifies one of `names`; one result per
 * object, so the model and the procedures keep sharing what they share.
 */
const followed = (
  value: unknown,
  from: string,
  to: string,
  names: ReadonlySet<string>,
  memo: Map<object, unknown>,
): unknown => {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (memo.has(value)) {
    return memo.get(value);
  }
  let result: unknown = value;
  if (Array.isArray(value)) {
    const next = value.map((item) => followed(item, from, to, names, memo));
    result = next.every((item, at) => item === value[at]) ? value : next;
  } else if (isRecord(value) && Object.getPrototypeOf(value) === Object.prototype) {
    let changed = false;
    const entries = Object.entries(value).map(([key, item]) => {
      const next = followed(item, from, to, names, memo);
      changed ||= next !== item;
      return [key, next] as const;
    });
    const moves =
      value["schema"] === from && typeof value["name"] === "string" && names.has(value["name"]);
    result =
      changed || moves
        ? Object.fromEntries(
            entries.map(([key, item]) => [key, key === "schema" && moves ? to : item]),
          )
        : value;
  }
  memo.set(value, result);
  return result;
};

/** The family of a create or drop procedure, and its subject: `Drop` and `Create` of one family pair. */
const familyOf = (
  procedure: MigrationProcedure,
): { family: string; subject: unknown } | undefined => {
  const match = /^(Create|Drop)(.+)$/.exec(procedure._tag);
  if (match === null || match[2] === "Namespace" || match[2] === "Extension") {
    return undefined;
  }
  const subject = Object.entries(procedure).find(([key]) => key !== "_tag")?.[1];
  return { family: `${match[1]}:${match[2]}`, subject };
};

/** The procedures without the ones that only follow a moved extension (Decision 13.4). */
const withoutFollowers = (procedures: readonly MigrationProcedure[]): MigrationProcedure[] => {
  const dropped = new Set<number>();
  const creates = procedures.map((procedure) => familyOf(procedure));
  creates.forEach((drop, at) => {
    if (drop === undefined || !drop.family.startsWith("Drop:")) {
      return;
    }
    const match = creates.findIndex(
      (create, other) =>
        create !== undefined &&
        !dropped.has(other) &&
        create.family === `Create:${drop.family.slice(5)}` &&
        sameValue(create.subject, drop.subject),
    );
    if (match >= 0) {
      dropped.add(at).add(match);
    }
  });
  return procedures.filter((procedure, at) => {
    if (dropped.has(at)) {
      return false;
    }
    if (procedure._tag === "MoveExtension" || procedure._tag === "SetComment") {
      return true;
    }
    return !(
      "before" in procedure &&
      "after" in procedure &&
      isRecord(procedure.before) &&
      sameValue(procedure.before, procedure.after)
    );
  });
};

const unchanged = (
  migration: DatabaseMigration,
  before: DatabaseSchema,
  after: DatabaseSchema,
): MemberPlan => ({
  after,
  before,
  finish: (operations, marks) => ({ marks, operations }),
  migration,
});

/** Reads the membership apart from the objects of the migration and the models (see the top). */
export const planMembers = (
  migration: DatabaseMigration,
  before: DatabaseSchema,
  after: DatabaseSchema,
): Effect.Effect<MemberPlan, EncodeError> =>
  Effect.gen(function* () {
    const replaced = new Map<object, object>();
    const freeBefore = withoutMembership(before, replaced);
    const freeAfter = withoutMembership(after, replaced);
    if (
      replaced.size === 0 &&
      !migration.procedures.some((item) => item._tag === "MoveExtension")
    ) {
      return unchanged(migration, before, after);
    }
    const moves = migration.procedures.flatMap((procedure) =>
      procedure._tag === "MoveExtension" &&
      (extensionByName(procedure.before.name)?.relocatable ?? true)
        ? [procedure]
        : [],
    );
    const memo = new Map<object, unknown>();
    const objectsOf = yield* modelObjects(before);
    const namesOf = (extension: string, schema: string) =>
      new Set([
        ...objectsOf.flatMap(({ extension: owner, member }) =>
          owner === extension && "schema" in member && member.schema === schema
            ? [member.name]
            : [],
        ),
        ...(extensionByName(extension) === undefined
          ? []
          : [
              ...extensionByName(extension)!.types.map(({ name }) => name),
              ...extensionByName(extension)!.functions.map(({ name }) => name),
              ...extensionByName(extension)!.operatorClasses.map(({ name }) => name),
            ]),
      ]);
    const follow = <T>(value: T): T =>
      moves.reduce(
        (result, { after: next, before: old }) =>
          followed(
            result,
            extensionSchema(old),
            extensionSchema(next),
            namesOf(old.name, extensionSchema(old)),
            memo,
          ) as T,
        value,
      );
    const objectsBefore = yield* modelObjects(follow(before));
    const objectsAfter = yield* modelObjects(after);
    const was = new Map(objectsBefore.map((item) => [item.order, item]));
    const is = new Map(objectsAfter.map((item) => [item.order, item]));
    const settled = migration.procedures.map(
      (procedure) => follow(substitute(procedure, replaced)) as MigrationProcedure,
    );
    const procedures = (moves.length === 0 ? settled : withoutFollowers(settled)).flatMap(
      (next): MigrationProcedure[] => {
        return pairedTags.has(next._tag) &&
          "before" in next &&
          "after" in next &&
          sameValue(next.before, next.after)
          ? []
          : [next];
      },
    );
    const extensionsDropped = new Set(
      migration.procedures.flatMap((procedure) =>
        procedure._tag === "DropExtension" ? [procedure.extension.name] : [],
      ),
    );
    const find: MemberFinder = (test) =>
      objectsBefore.filter(({ member }) => test(member)).map(({ order }) => order);
    const functions = (before.functions ?? []).map((fn: DatabaseFunction) => ({
      aggregate: isAggregate(fn),
      fn,
      id: `4 ${functionText(fn)}`,
      types: JSON.stringify(fn.signature.map((type) => typeSyntax(type))),
    }));
    const functionId = (signature: FunctionSignature): string | undefined => {
      const candidates = functions.filter(
        ({ fn }) => tableKey(fn.identity) === tableKey(signature.identity),
      );
      const exact = candidates.filter(
        ({ aggregate, types }) =>
          aggregate === (signature.aggregate !== undefined) &&
          (aggregate || types === JSON.stringify(signature.types)),
      );
      return (exact.length === 1 ? exact : candidates.length === 1 ? candidates : [])[0]?.id;
    };
    const finish: MemberPlan["finish"] = (operations, marks) => {
      const dropped = new Set(operations.flatMap((item) => droppedBy(item, functionId, find)));
      const gone = new Set<string>();
      const released: (ModelObject & { readonly extension: string })[] = [];
      for (const [id, item] of was) {
        if (item.extension === undefined) {
          continue;
        }
        const now = is.get(id);
        if (extensionsDropped.has(item.extension) && now === undefined) {
          gone.add(id);
        } else if (now?.extension !== item.extension || dropped.has(id)) {
          released.push(item as ModelObject & { readonly extension: string });
        }
      }
      const added = [...is].flatMap(([id, item]) =>
        item.extension !== undefined &&
        (was.get(id)?.extension !== item.extension || dropped.has(id))
          ? [item as ModelObject & { readonly extension: string }]
          : [],
      );
      const kept: MigrationOperation[] = [];
      const positions: number[] = [];
      operations.forEach((operation) => {
        positions.push(kept.length);
        const next =
          gone.size === 0 ? operation : withoutDropped(operation, gone, functionId, find);
        if (next !== undefined) {
          kept.push(next);
        }
      });
      positions.push(kept.length);
      const statement = (action: "ADD" | "DROP", items: typeof released) =>
        memberOrder(items, action).map((item): MigrationOperation => ({
          _tag: "AlterExtensionMember",
          statement: item,
        }));
      const first = statement("DROP", released);
      return {
        marks: marks.map((mark) => positions[mark]! + first.length),
        operations: [...first, ...kept, ...statement("ADD", added)],
      };
    };
    return {
      after: freeAfter,
      before: follow(freeBefore),
      finish,
      migration: { ...migration, procedures },
    };
  });
