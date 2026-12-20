// Range types (ADR 0057 Decision 5.5): their model, the checks of a declaration, the multirange
// type they create and the constructor functions of both. The definition of a range type holds
// its subtype and the options that differ from PostgreSQL's defaults; a default is absent.
import { Result } from "effect";

import { tableKey } from "@uncutsql/core";
import type { DatabaseFunction, DatabaseType, SchemaValue, TableIdentity } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { CreateRangeType } from "../codecs/create-type.ts";
import { builtinFunctions } from "./builtin-catalog.ts";
import { rangeCollationKey } from "./collation-keys.ts";
import { collatableProblem } from "./collations.ts";
import type { CollationProblem, CollationReference } from "./collations.ts";
import { columnTypeMessage, dataTypeLabel, toDataType } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { defaultNamespace, maxNameBytes, relationIdentity } from "./identity.ts";
import {
  declaredClassAccepts,
  findDeclaredClass,
  isDefaultOperatorClass,
  isOperatorClassOf,
  operatorClassAccepts,
} from "./operator-classes.ts";
import type { ClassScope } from "./operator-classes.ts";
import { catalogTypname } from "./type-resolution.ts";

export const subtypeKey = "postgresql:subtype";
export const opclassKey = "postgresql:subtype-opclass";
/** The schema of a subtype operator class that is not `public`, absent otherwise. */
export const opclassSchemaKey = "postgresql:subtype-opclass-schema";
export const canonicalKey = "postgresql:canonical";
export const subtypeDiffKey = "postgresql:subtype-diff";
export const multirangeKey = "postgresql:multirange";

/**
 * The key of the name of the constructor functions of a range type, where it is not the type's own:
 * PostgreSQL does not rename them with the type, nor move them with its schema.
 */
export const constructorKey = "postgresql:constructor";

/** A problem of a range type declaration; `code` is the diagnostic code. */
export interface RangeProblem {
  readonly code: string;
  readonly message: string;
}

/** What replay knows when it reads `CREATE TYPE … AS RANGE`. */
export interface RangeScope {
  /** The declared operator classes, which `SUBTYPE_OPCLASS` and the default class resolve against. */
  readonly classes?: ClassScope;
  readonly collationProblem: (reference: CollationReference) => CollationProblem | undefined;
  /** The functions declared before the statement. */
  readonly functions: () => Iterable<DatabaseFunction>;
  /** Whether a shell type of the name exists, which the range type completes. */
  readonly shell: boolean;
}

const label = ({ name, schema }: TableIdentity): string => `${schema}.${name}`;

/**
 * The name PostgreSQL gives the multirange type (`makeMultirangeTypeName`): the first `range` of
 * the name becomes `multirange`, else `_multirange` follows the name.
 */
const derivedMultirangeName = (name: string): string => {
  const at = name.indexOf("range");
  const derived =
    at < 0 ? `${name}_multirange` : `${name.slice(0, at)}multirange${name.slice(at + 5)}`;
  const bytes = new TextEncoder().encode(derived);
  return bytes.length <= maxNameBytes
    ? derived
    : new TextDecoder().decode(bytes.slice(0, maxNameBytes));
};

/** The identity of the multirange type of a range type. */
export const multirangeIdentity = (type: DatabaseType): TableIdentity => {
  const written: unknown = type.definition[multirangeKey];
  return isRecord(written) && typeof written["name"] === "string"
    ? relationIdentity(written["schema"] as string, written["name"])
    : relationIdentity(type.identity.schema, derivedMultirangeName(type.name));
};

/** The identity of the range constructor functions of a range type. */
const constructorIdentity = (type: DatabaseType): TableIdentity => {
  const written: unknown = type.definition[constructorKey];
  return isRecord(written) && typeof written["name"] === "string"
    ? relationIdentity(written["schema"] as string, written["name"])
    : type.identity;
};

/**
 * The range type `type` once it is renamed or moved to `to`: its multirange type and its
 * constructor functions stay where they are, so the model names them unless the new name derives
 * them.
 */
export const relocatedRange = (type: DatabaseType, to: TableIdentity): DatabaseType => {
  const multirange = multirangeIdentity(type);
  const constructors = constructorIdentity(type);
  const { [constructorKey]: _constructor, [multirangeKey]: _multirange, ...rest } = type.definition;
  const moved = { ...type, definition: rest, identity: to, name: to.name };
  const pinned: { [key: string]: SchemaValue } = { ...rest };
  if (tableKey(multirangeIdentity(moved)) !== tableKey(multirange)) {
    pinned[multirangeKey] = { name: multirange.name, schema: multirange.schema! };
  }
  if (tableKey(constructors) !== tableKey(to)) {
    pinned[constructorKey] = { name: constructors.name, schema: constructors.schema! };
  }
  return { ...moved, definition: pinned };
};

/** The range type whose multirange type is `key`, if any. */
export const rangeOfMultirange = (
  types: Iterable<DatabaseType>,
  key: string,
): DatabaseType | undefined => {
  for (const type of types) {
    if (type.kind === "range" && tableKey(multirangeIdentity(type)) === key) {
      return type;
    }
  }
  return undefined;
};

/** The subtype of a range type, as the model holds it. */
const subtypeOf = (type: DatabaseType): DataType | undefined => {
  const subtype: unknown = type.definition[subtypeKey];
  return isRecord(subtype) ? (subtype as unknown as DataType) : undefined;
};

export const withoutModifiers = (type: DataType): DataType => {
  const { modifiers: _modifiers, ...rest } = type as DataType & { modifiers?: unknown };
  return rest as DataType;
};

export const sameType = (left: unknown, right: DataType): boolean =>
  isRecord(left) &&
  JSON.stringify(withoutModifiers(left as unknown as DataType)) ===
    JSON.stringify(withoutModifiers(right));

export const reference = (written: { readonly name: string; readonly schema?: string }): string =>
  written.schema === undefined ? written.name : `${written.schema}.${written.name}`;

const signature = (name: string, types: readonly DataType[]): string =>
  `${name}(${types.map((type) => dataTypeLabel(withoutModifiers(type))).join(", ")})`;

/**
 * The problem of a `SUBTYPE_DIFF` or `CANONICAL` function: it must exist with `arguments`, return
 * `result` and be immutable (`findRangeSubtypeDiffFunction`, `findRangeCanonicalFunction`).
 */
const functionProblem = (
  written: { readonly name: string; readonly schema?: string },
  option: "canonical" | "subtype diff",
  argumentTypes: readonly DataType[],
  result: DataType,
  scope: RangeScope,
): { readonly problem?: RangeProblem; readonly schema: string } => {
  const schema = written.schema ?? defaultNamespace;
  const missing: RangeProblem = {
    code: "UndeclaredFunction",
    message: `function ${signature(reference(written), argumentTypes)} does not exist`,
  };
  let found: { readonly immutable: boolean; readonly result: boolean } | undefined;
  let resolved = schema;
  if (written.schema === undefined || written.schema === "pg_catalog") {
    const typnames = argumentTypes.map(catalogTypname);
    const builtin = builtinFunctions().find(
      (fn) =>
        fn.name === written.name &&
        fn.kind === "function" &&
        fn.argumentTypes.length === typnames.length &&
        fn.argumentTypes.every((type, at) => type === typnames[at]),
    );
    if (builtin !== undefined) {
      resolved = "pg_catalog";
      found = {
        immutable: builtin.volatility === "immutable",
        result: builtin.result === catalogTypname(result),
      };
    }
  }
  if (found === undefined) {
    const declared = [...scope.functions()].find(
      (fn) =>
        fn.identity.schema === schema &&
        fn.name === written.name &&
        fn.signature.length === argumentTypes.length &&
        fn.signature.every((type, at) => sameType(type, argumentTypes[at]!)),
    );
    if (declared === undefined) {
      return { problem: missing, schema };
    }
    const returns: unknown = declared.definition["returns"];
    found = {
      immutable: declared.definition["volatility"] === "immutable",
      result: isRecord(returns) && sameType(returns["type"], result),
    };
  }
  const named = signature(reference(written), argumentTypes);
  const refuse = (message: string) => ({
    problem: { code: "IncompatibleChange", message },
    schema: resolved,
  });
  if (!found.result) {
    return refuse(
      option === "canonical"
        ? `range canonical function ${named} must return range type`
        : `range subtype diff function ${named} must return type double precision`,
    );
  }
  return found.immutable
    ? { schema: resolved }
    : refuse(`range ${option} function ${named} must be immutable`);
};

/** The model of `CREATE TYPE name AS RANGE (…)` and its problems. */
export const rangeModel = (
  statement: CreateRangeType,
  scope: RangeScope,
): { readonly problems: readonly RangeProblem[]; readonly type: DatabaseType } => {
  const identity = relationIdentity(statement.schema, statement.name);
  const subject = `CREATE TYPE ${label(identity)}`;
  const problems: RangeProblem[] = [];
  const problem = (code: string, message: string) => problems.push({ code, message });
  const base = { identity, kind: "range" as const, name: identity.name };
  const subtyped = statement.subtype === undefined ? undefined : toDataType(statement.subtype);
  if (statement.subtype === undefined) {
    problem("IncompatibleChange", `${subject}: type attribute "subtype" is required`);
  } else if (subtyped !== undefined && Result.isFailure(subtyped)) {
    problem("InvalidDataType", `${subject}: ${columnTypeMessage("subtype", subtyped.failure)}`);
  }
  const subtype =
    subtyped !== undefined && Result.isSuccess(subtyped)
      ? withoutModifiers(subtyped.success)
      : undefined;
  const definition: { [key: string]: SchemaValue } = {};
  if (subtype !== undefined) {
    definition[subtypeKey] = subtype as unknown as SchemaValue;
  }
  const { collation, subtypeOpclass: opclass } = statement;
  if (opclass !== undefined && subtype !== undefined) {
    const builtin =
      (opclass.schema === undefined || opclass.schema === "pg_catalog") &&
      isOperatorClassOf("btree", opclass.name);
    const own = builtin ? undefined : findDeclaredClass(scope.classes, "btree", opclass);
    if (!builtin && own === undefined && scope.classes?.unlisted !== true) {
      problem(
        "UndeclaredOperatorClass",
        `${subject}: operator class ${JSON.stringify(reference(opclass))} does not exist for access method "btree"`,
      );
    } else if (
      own === undefined
        ? builtin && !operatorClassAccepts("btree", opclass.name, subtype)
        : !declaredClassAccepts(scope.classes, own, subtype)
    ) {
      problem(
        "IncompatibleChange",
        `${subject}: operator class ${JSON.stringify(opclass.name)} does not accept data type ${dataTypeLabel(subtype)}`,
      );
    } else if (
      !isDefaultOperatorClass("btree", opclass.name, subtype, scope.classes, opclass.schema)
    ) {
      definition[opclassKey] = opclass.name;
      if (own !== undefined && own.identity.schema !== defaultNamespace) {
        definition[opclassSchemaKey] = own.identity.schema!;
      }
    }
  }
  if (collation !== undefined) {
    const refused = scope.collationProblem(collation);
    if (refused !== undefined) {
      problem(refused.code, `${subject}: ${refused.message}`);
    } else if (subtype !== undefined) {
      if (collatableProblem(subtype) !== undefined) {
        problem(
          "InvalidDataType",
          `${subject}: range collation specified but subtype does not support collation`,
        );
      } else if (!(collation.collation === "default" && collation.collationSchema === undefined)) {
        definition[rangeCollationKey] = {
          name: collation.collation,
          ...(collation.collationSchema === undefined ? {} : { schema: collation.collationSchema }),
        };
      }
    }
  }
  const rangeType: DataType = { kind: "composite", name: identity.name, schema: identity.schema! };
  if (statement.canonical !== undefined) {
    const found = scope.shell
      ? functionProblem(statement.canonical, "canonical", [rangeType], rangeType, scope)
      : {
          problem: {
            code: "IncompatibleChange",
            message: "cannot specify a canonical function without a pre-created shell type",
          },
          schema: defaultNamespace,
        };
    if (found.problem !== undefined) {
      problem(found.problem.code, `${subject}: ${found.problem.message}`);
    } else {
      definition[canonicalKey] = { name: statement.canonical.name, schema: found.schema };
    }
  }
  if (statement.subtypeDiff !== undefined && subtype !== undefined) {
    const found = functionProblem(
      statement.subtypeDiff,
      "subtype diff",
      [subtype, subtype],
      { name: "double precision" },
      scope,
    );
    if (found.problem !== undefined) {
      problem(found.problem.code, `${subject}: ${found.problem.message}`);
    } else {
      definition[subtypeDiffKey] = { name: statement.subtypeDiff.name, schema: found.schema };
    }
  }
  if (statement.multirangeTypeName !== undefined) {
    const written = relationIdentity(
      statement.multirangeTypeName.schema ?? identity.schema,
      statement.multirangeTypeName.name,
    );
    if (tableKey(written) === tableKey(identity)) {
      problem("DuplicateType", `${subject}: type ${JSON.stringify(identity.name)} already exists`);
    } else if (
      tableKey(written) !== tableKey({ ...identity, name: derivedMultirangeName(identity.name) })
    ) {
      definition[multirangeKey] = { name: written.name, schema: written.schema! };
    }
  }
  return { problems, type: { ...base, definition } };
};

/** `format_type` of a range or multirange type, as a model type. */
const rangeDataType = (identity: TableIdentity, dimensions?: number): DataType =>
  ({
    kind: "composite",
    name: identity.name,
    schema: identity.schema!,
    ...(dimensions === undefined ? {} : { dimensions }),
  }) as DataType;

const constructor = (
  identity: TableIdentity,
  parameters: readonly { readonly mode?: "variadic"; readonly type: DataType }[],
  result: DataType,
): DatabaseFunction => ({
  definition: {
    arguments: parameters.map(({ mode, type }) => ({
      ...(mode === undefined ? {} : { mode }),
      type: type as unknown as SchemaValue,
    })),
    language: "internal",
    returns: { type: result as unknown as SchemaValue },
    volatility: "immutable",
  },
  identity,
  name: identity.name,
  signature: parameters.map(({ type }) => type as unknown as SchemaValue),
});

/**
 * The constructor functions of range types: `range(low, high)` and `range(low, high, flags)`, and
 * `multirange()`, `multirange(range)` and `multirange(VARIADIC range[])`. They are not model
 * entries: the type creates them, and calls resolve to them among the declared functions.
 */
export const rangeConstructors = (types: Iterable<DatabaseType>): readonly DatabaseFunction[] =>
  [...types].flatMap((type) => {
    const subtype = subtypeOf(type);
    if (type.kind !== "range" || subtype === undefined) {
      return [];
    }
    const range = rangeDataType(type.identity);
    const multirange = multirangeIdentity(type);
    const own = constructorIdentity(type);
    const flags: DataType = { name: "text" };
    return [
      constructor(own, [{ type: subtype }, { type: subtype }], range),
      constructor(own, [{ type: subtype }, { type: subtype }, { type: flags }], range),
      constructor(multirange, [], rangeDataType(multirange)),
      constructor(multirange, [{ type: range }], rangeDataType(multirange)),
      constructor(
        multirange,
        [{ mode: "variadic", type: rangeDataType(type.identity, 1) }],
        rangeDataType(multirange),
      ),
    ];
  });

/**
 * `DuplicateType` for each range or multirange type named like a relation with a row type that
 * comes after it (PostgreSQL's 42710). `holder` tells what holds a row type name, if anything.
 */
export const rangeCollisions = (
  types: readonly DatabaseType[],
  holder: (key: string) => string | undefined,
): readonly (RangeProblem & { readonly identity: TableIdentity })[] =>
  types.flatMap((type) =>
    type.kind !== "range"
      ? []
      : [type.identity, multirangeIdentity(type)].flatMap((identity) => {
          const other = holder(tableKey(identity));
          return other === undefined
            ? []
            : [
                {
                  code: "DuplicateType",
                  identity: type.identity,
                  message: `Type ${label(identity)} has the name of ${other}, whose row type PostgreSQL gives that name`,
                },
              ];
        }),
  );
