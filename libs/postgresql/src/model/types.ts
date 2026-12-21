// Shell and composite types (ADR 0057 Decision 5): their model, the checks of a declaration and
// the statements that write them back. The definition of a composite type holds its attributes in
// order; a shell type has none.
import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type { DatabaseSchema, DatabaseType, SchemaValue, TableIdentity } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type {
  CompositeAttribute,
  CreateBaseType,
  CreateCompositeType,
  CreateRangeType,
  CreateShellType,
} from "../codecs/create-type.ts";
import { isUserTypeName } from "../codecs/type-name.ts";
import { baseStatement } from "./base-types.ts";
import { rangeCollationKey } from "./collation-keys.ts";
import { columnTypeMessage, fromDataType, isCompositeDataType, toDataType } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { memberOfKey, relationIdentity } from "./identity.ts";
import {
  canonicalKey,
  constructorKey,
  multirangeIdentity,
  multirangeKey,
  opclassKey,
  opclassSchemaKey,
  subtypeDiffKey,
  subtypeKey,
} from "./range-types.ts";

/** A problem of a type declaration; `code` is the diagnostic code. */
export interface TypeProblem {
  readonly code: string;
  readonly column?: string;
  readonly identity: TableIdentity;
  readonly message: string;
}

/** The key of the owner of a type in its definition: a role as written, absent for the creator. */
export const ownerKey = "postgresql:owner";

/** The role recorded as the owner of `type`, if any. */
export const ownerOf = (type: DatabaseType): string | undefined => {
  const owner: unknown = type.definition[ownerKey];
  return typeof owner === "string" ? owner : undefined;
};

/** `type` without its owner, which `ALTER TYPE … OWNER TO` writes and `CREATE TYPE` cannot. */
const unowned = (type: DatabaseType): DatabaseType => {
  const { [ownerKey]: _owner, ...definition } = type.definition;
  return { ...type, definition };
};

/** The key of the attribute list in the definition of a composite type. */
export const attributesKey = "postgresql:attributes";

/** One attribute of a composite type: the collation is absent at the default one. */
export interface TypeAttribute {
  readonly collation?: string;
  readonly collationSchema?: string;
  readonly name: string;
  readonly type: DataType;
}

/** The name of the collation that every type has by default. */
const defaultCollation = "default";

const label = ({ name, schema }: TableIdentity): string => `${schema}.${name}`;

/** The attributes of a composite type, or none for another kind. */
export const attributesOf = (type: DatabaseType): readonly TypeAttribute[] => {
  const attributes: unknown = type.definition[attributesKey];
  return Array.isArray(attributes) ? (attributes as readonly TypeAttribute[]) : [];
};

/** The model of `CREATE TYPE name`. */
export const shellModel = (statement: CreateShellType): DatabaseType => {
  const identity = relationIdentity(statement.schema, statement.name);
  return { definition: {}, identity, kind: "shell", name: identity.name };
};

/** An attribute of the model: the collation is absent at the default one. */
export const attributeOf = (
  name: string,
  type: DataType,
  {
    collation,
    collationSchema,
  }: { readonly collation?: string; readonly collationSchema?: string },
): TypeAttribute => ({
  name,
  type,
  ...(collation === undefined || (collation === defaultCollation && collationSchema === undefined)
    ? {}
    : { collation, ...(collationSchema === undefined ? {} : { collationSchema }) }),
});

/** The model of `CREATE TYPE name AS (…)` and its problems. */
export const compositeModel = (
  statement: CreateCompositeType,
): { readonly problems: readonly TypeProblem[]; readonly type: DatabaseType } => {
  const identity = relationIdentity(statement.schema, statement.name);
  const problems: TypeProblem[] = [];
  const attributes: TypeAttribute[] = [];
  for (const attribute of statement.attributes) {
    const type = toDataType(attribute.type);
    if (Result.isFailure(type)) {
      problems.push({
        code: "InvalidDataType",
        column: attribute.name,
        identity,
        message: columnTypeMessage(attribute.name, type.failure),
      });
      continue;
    }
    if (attributes.some((item) => item.name === attribute.name)) {
      problems.push({
        code: "DuplicateColumn",
        column: attribute.name,
        identity,
        message: `CREATE TYPE ${label(identity)}: column ${JSON.stringify(attribute.name)} specified more than once`,
      });
      continue;
    }
    attributes.push(attributeOf(attribute.name, type.success, attribute));
  }
  return {
    problems,
    type: {
      definition: { [attributesKey]: attributes as unknown as SchemaValue },
      identity,
      kind: "composite",
      name: identity.name,
    },
  };
};

/** `format_type_be` of a model type: its name without modifiers, `[]` for an array. */
const typeLabel = (type: Record<string, unknown>): string =>
  `${String(type["name"])}${"[]".repeat(typeof type["dimensions"] === "number" ? type["dimensions"] : 0)}`;

/**
 * What PostgreSQL refuses in a subfield target `column.field…` of a column of type `dataType`
 * (`transformAssignmentIndirection`): a field of a type that is not composite (42809), or one the
 * composite type lacks (42703). A subscript or slice ends the check, as the elements they reach
 * are typed with the subscripts (PGE-04). None when the path is accepted or its type is unknown.
 */
export const subfieldProblem = (
  types: ReadonlyMap<string, DatabaseType> | undefined,
  column: string,
  dataType: unknown,
  path: readonly { readonly _tag: string; readonly field?: string }[],
): { readonly code: string; readonly reason: string } | undefined => {
  let current = dataType;
  for (const step of path) {
    if (step._tag !== "FieldSelector" || step.field === undefined || !isRecord(current)) {
      return undefined;
    }
    if (!isCompositeDataType(current) || current.dimensions !== undefined) {
      return {
        code: "WrongObjectKind",
        reason: `cannot assign to field "${step.field}" of column "${column}" because its type ${typeLabel(current)} is not a composite type`,
      };
    }
    const type = types?.get(tableKey(relationIdentity(current.schema, current.name)));
    if (type === undefined) {
      return undefined;
    }
    if (type.kind === "range") {
      return {
        code: "WrongObjectKind",
        reason: `cannot assign to field "${step.field}" of column "${column}" because its type ${typeLabel(current)} is not a composite type`,
      };
    }
    const attribute = attributesOf(type).find((item) => item.name === step.field);
    if (attribute === undefined) {
      return {
        code: "UndeclaredColumn",
        reason: `cannot assign to field "${step.field}" of column "${column}" because there is no such column in data type ${current.name}`,
      };
    }
    current = attribute.type;
  }
  return undefined;
};

/** `types` in canonical order, by key. */
export const orderTypes = (types: readonly DatabaseType[]): readonly DatabaseType[] =>
  types.toSorted((left, right) =>
    compareCodePoints(tableKey(left.identity), tableKey(right.identity)),
  );

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/** The statement of an attribute: its type is written back as a type name. */
export const attributeSyntax = (
  type: DatabaseType,
  attribute: unknown,
): Effect.Effect<CompositeAttribute, EncodeError> => {
  const label_ = `${type.identity.schema}.${type.name}`;
  if (
    !isRecord(attribute) ||
    typeof attribute["name"] !== "string" ||
    Object.keys(attribute).some(
      (key) => !["collation", "collationSchema", "name", "type"].includes(key),
    ) ||
    (attribute["collationSchema"] !== undefined &&
      (attribute["collation"] === undefined || typeof attribute["collationSchema"] !== "string")) ||
    (attribute["collation"] !== undefined &&
      (typeof attribute["collation"] !== "string" || attribute["collation"] === ""))
  ) {
    return refuse(`Type ${label_} has a malformed attribute`);
  }
  const written = fromDataType(attribute["type"]);
  if (Result.isFailure(written)) {
    return refuse(`Type ${label_}: ${written.failure.message}`);
  }
  return Effect.succeed({
    name: attribute["name"],
    type: written.success,
    ...(attribute["collation"] === undefined ? {} : { collation: attribute["collation"] }),
    ...(attribute["collationSchema"] === undefined
      ? {}
      : { collationSchema: attribute["collationSchema"] as string }),
  });
};

export type TypeStatement =
  | CreateBaseType
  | CreateCompositeType
  | CreateRangeType
  | CreateShellType;

const functionRef = (
  type: DatabaseType,
  key: string,
  option: string,
): Effect.Effect<{ readonly name: string; readonly schema: string } | undefined, EncodeError> => {
  const value: unknown = type.definition[key];
  if (value === undefined) {
    return Effect.succeed(undefined);
  }
  if (
    !isRecord(value) ||
    typeof value["name"] !== "string" ||
    typeof value["schema"] !== "string"
  ) {
    return refuse(`Range type ${label(type.identity)} has a malformed ${option}`);
  }
  // A declared function is written after the types: its range type cannot wait for it.
  return value["schema"] === "pg_catalog"
    ? Effect.succeed({ name: value["name"], schema: value["schema"] })
    : refuse(
        `Range type ${label(type.identity)} names the declared function ${value["schema"]}.${value["name"]} as its ${option}, which is not generated yet`,
      );
};

/** The statement of a range type: the options that differ from the defaults are written. */
const rangeStatement = (
  type: DatabaseType,
  target: { readonly name: string; readonly schema: string },
): Effect.Effect<CreateRangeType, EncodeError> =>
  Effect.gen(function* () {
    const known = [
      subtypeKey,
      opclassKey,
      opclassSchemaKey,
      rangeCollationKey,
      canonicalKey,
      subtypeDiffKey,
      multirangeKey,
      memberOfKey,
    ];
    const malformed = () => refuse(`Range type ${label(type.identity)} has a malformed definition`);
    if (type.definition[constructorKey] !== undefined) {
      // `ALTER TYPE … RENAME TO | SET SCHEMA` leaves the constructor functions under the old name.
      return yield* refuse(
        `Range type ${label(type.identity)} has constructor functions named after an earlier name, which CREATE TYPE cannot write`,
      );
    }
    if (Object.keys(type.definition).some((key) => !known.includes(key))) {
      return yield* malformed();
    }
    const subtype = fromDataType(type.definition[subtypeKey]);
    if (Result.isFailure(subtype)) {
      return yield* refuse(`Type ${label(type.identity)}: ${subtype.failure.message}`);
    }
    const opclass: unknown = type.definition[opclassKey];
    const collation: unknown = type.definition[rangeCollationKey];
    const multirange: unknown = type.definition[multirangeKey];
    if (
      (opclass !== undefined && typeof opclass !== "string") ||
      (collation !== undefined &&
        (!isRecord(collation) || typeof collation["name"] !== "string")) ||
      (multirange !== undefined &&
        (!isRecord(multirange) ||
          typeof multirange["name"] !== "string" ||
          typeof multirange["schema"] !== "string"))
    ) {
      return yield* malformed();
    }
    const canonical = yield* functionRef(type, canonicalKey, "CANONICAL function");
    const subtypeDiff = yield* functionRef(type, subtypeDiffKey, "SUBTYPE_DIFF function");
    return {
      _tag: "CreateRangeType" as const,
      ...(canonical === undefined ? {} : { canonical }),
      ...(isRecord(collation)
        ? {
            collation: {
              collation: collation["name"] as string,
              ...(typeof collation["schema"] === "string"
                ? { collationSchema: collation["schema"] }
                : {}),
            },
          }
        : {}),
      ...(isRecord(multirange)
        ? {
            multirangeTypeName: {
              name: multirange["name"] as string,
              schema: multirange["schema"] as string,
            },
          }
        : {}),
      subtype: subtype.success,
      ...(subtypeDiff === undefined ? {} : { subtypeDiff }),
      ...(typeof opclass === "string"
        ? {
            subtypeOpclass: {
              name: opclass,
              ...(typeof type.definition[opclassSchemaKey] === "string"
                ? { schema: type.definition[opclassSchemaKey] }
                : {}),
            },
          }
        : {}),
      ...target,
    };
  });

/**
 * The `CREATE TYPE` statements of the shell, composite and range types of a model, ordered by key
 * and after the types they use.
 */
export const createTypeStatements = (
  model: DatabaseSchema,
  declared: ReadonlySet<string>,
): Effect.Effect<readonly TypeStatement[], EncodeError> =>
  Effect.gen(function* () {
    const types: unknown = model.types ?? [];
    if (!Array.isArray(types) || !types.every(isRecord)) {
      return yield* refuse("Database model contains malformed types");
    }
    const statements: TypeStatement[] = [];
    for (const written of orderTypes(model.types ?? [])) {
      const item = unowned(written);
      const identity: unknown = item.identity;
      if (
        !isRecord(identity) ||
        identity["catalog"] !== undefined ||
        typeof identity["schema"] !== "string" ||
        typeof item.name !== "string" ||
        identity["name"] !== item.name ||
        !isRecord(item.definition)
      ) {
        return yield* refuse(
          "Database model contains a type identity unsupported by PostgreSQL: no catalog, a schema and a name equal to the type name",
        );
      }
      if (!declared.has(identity["schema"])) {
        return yield* refuse(
          `Type ${identity["schema"]}.${item.name} is in an undeclared namespace ${identity["schema"]}`,
        );
      }
      const target = { name: item.name, schema: identity["schema"] };
      if (item.kind === "shell") {
        if (Object.keys(item.definition).some((key) => key !== memberOfKey)) {
          return yield* refuse(`Shell type ${label(item.identity)} has a definition`);
        }
        statements.push({ _tag: "CreateShellType", ...target });
      } else if (item.kind === "composite") {
        const attributes = item.definition[attributesKey];
        if (
          !Array.isArray(attributes) ||
          Object.keys(item.definition).filter((key) => key !== memberOfKey).length !== 1
        ) {
          return yield* refuse(`Composite type ${label(item.identity)} has a malformed definition`);
        }
        statements.push({
          _tag: "CreateCompositeType",
          attributes: yield* Effect.forEach(attributes, (attribute) =>
            attributeSyntax(item, attribute),
          ),
          ...target,
        });
      } else if (item.kind === "range") {
        statements.push(yield* rangeStatement(item, target));
      } else if (item.kind === "base") {
        // The shell comes first: the functions of the type name it (Decision 5.6).
        statements.push({ _tag: "CreateShellType", ...target }, yield* baseStatement(item, target));
      } else {
        return yield* refuse(
          `Type ${label(item.identity)} is a ${String(item.kind)} type, which is not written yet`,
        );
      }
    }
    // A type is written after the types it uses: a composite type its attributes', a range type
    // its subtype, a base type its shell, `LIKE` and element. A multirange type is written with its
    // range type. A base type is completed after the functions it names, which a schema file
    // declares after its types: the completion and what uses the type come last (`late`).
    const own = new Set(
      statements.map((item) => tableKey(relationIdentity(item.schema, item.name))),
    );
    const ranges = new Map(
      (model.types ?? []).flatMap((item) =>
        item.kind === "range"
          ? [[tableKey(multirangeIdentity(item)), tableKey(item.identity)] as const]
          : [],
      ),
    );
    const used = (type: unknown): readonly string[] => {
      if (!isRecord(type) || (!isUserTypeName(type) && typeof type["schema"] !== "string")) {
        return [];
      }
      const key = tableKey(
        relationIdentity(type["schema"] as string | undefined, type["name"] as string),
      );
      return [ranges.get(key) ?? key];
    };
    const idOf = (item: TypeStatement): string => {
      const key = tableKey(relationIdentity(item.schema, item.name));
      return item._tag === "CreateShellType" && baseKeys.has(key) ? `${key}#shell` : key;
    };
    const baseKeys = new Set(
      statements.flatMap((item) =>
        item._tag === "CreateBaseType" ? [tableKey(relationIdentity(item.schema, item.name))] : [],
      ),
    );
    const needs = (item: TypeStatement): readonly string[] =>
      item._tag === "CreateCompositeType"
        ? item.attributes.flatMap(({ type }) => used(type))
        : item._tag === "CreateRangeType"
          ? used(item.subtype)
          : item._tag === "CreateBaseType"
            ? [`${idOf(item)}#shell`, ...used(item.like), ...used(item.element)]
            : [];
    const ordered: TypeStatement[] = [];
    const placed = new Set<string>();
    let pending = statements;
    while (pending.length > 0) {
      const ready = pending.filter((item) =>
        needs(item).every((key) => placed.has(key) || (!own.has(key) && !key.endsWith("#shell"))),
      );
      if (ready.length === 0) {
        return yield* refuse("Database model contains composite types that use each other");
      }
      for (const item of ready) {
        placed.add(idOf(item));
        ordered.push(item);
      }
      pending = pending.filter((item) => !ready.includes(item));
    }
    const late = new Set<TypeStatement>();
    for (let changed = true; changed;) {
      changed = false;
      for (const item of ordered) {
        if (
          !late.has(item) &&
          (item._tag === "CreateBaseType" ||
            needs(item).some((key) =>
              ordered.some((other) => late.has(other) && idOf(other) === key),
            ))
        ) {
          late.add(item);
          changed = true;
        }
      }
    }
    return [
      ...ordered.filter((item) => !late.has(item)),
      ...ordered.filter((item) => late.has(item)),
    ];
  });

/**
 * `DuplicateType` for each composite type named like a relation: a composite type is a relation
 * (PostgreSQL's 42P07). `holder` tells what holds a relation name, if anything.
 */
export const typeCollisions = (
  types: readonly DatabaseType[],
  holder: (key: string) => string | undefined,
): readonly TypeProblem[] =>
  types.flatMap(({ identity, kind }) => {
    const other = kind === "composite" ? holder(tableKey(identity)) : undefined;
    return other === undefined
      ? []
      : [
          {
            code: "DuplicateType",
            identity,
            message: `Type ${label(identity)} has the name of ${other}: relation ${JSON.stringify(identity.name)} already exists`,
          },
        ];
  });
