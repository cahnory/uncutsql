import { operatorFamilyKey } from "@uncutsql/core";
import type {
  DatabaseOperatorClass,
  DatabaseOperatorFamily,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { isOwnerWord } from "../codecs/alter-table.ts";
import type { AlterOperatorClass, ClassItem, DroppedMember } from "../codecs/operator-class.ts";
import type { CreateOperatorClass, CreateOperatorFamily } from "../codecs/operator-class.ts";
import type { OperandType } from "../codecs/operator.ts";
import { accessMethodSource, capabilitiesOf } from "./access-methods.ts";
import type { AccessMethodScope } from "./access-methods.ts";
import { builtinOperatorFamilies } from "./builtin-catalog.ts";
import { dataTypeLabel } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { extensionCatalog } from "./extensions/catalog.ts";
import { declaresUnlistedExtension, extensionSchema } from "./extensions/declarations.ts";
import type { ExtensionScope } from "./extensions/types.ts";
import type { CallScope } from "./function-calls.ts";
import { defaultNamespace, ownerOption, relationIdentity } from "./identity.ts";
import { isOperatorClassOf, operatorClasses } from "./operator-classes.ts";
import { withoutClass, withoutSortFamily } from "./operator-family-members.ts";
import {
  classDefaultKey,
  functionsKey,
  list,
  operatorsKey,
  storageKey,
  typeKey,
  withMembers,
} from "./operator-family-writing.ts";
import type {
  FamilyValue,
  ModelFunctionMember,
  ModelOperatorMember,
} from "./operator-family-writing.ts";
import { operatorSource } from "./operators.ts";
import type { OperatorScope } from "./operators.ts";
import { typeText } from "./routine-transforms.ts";
import { resolveTransformFunction } from "./transforms.ts";
import type { TransformFunction } from "./transforms.ts";
import { resolutionDataType, resolutionType } from "./type-resolution.ts";

/*
 * Operator families and classes (ADR 0073 Decision 4). The core list `operatorFamilies` holds
 * families sorted by key, each with its classes sorted. Defaults are absent (Decision 2.2).
 * Family definition: `postgresql:operators` and `postgresql:functions` (the loose members added by
 * `ALTER … ADD`) and `postgresql:owner`. Class definition: `postgresql:type`, `postgresql:default`
 * (only when true), `postgresql:storage` (only when it differs from the type), the members created
 * with the class in `postgresql:operators` and `postgresql:functions`, and `postgresql:owner`. An
 * operator member is `{ strategy, operator, left, right, orderFamily? }` and a function member
 * `{ support, left, right, function }`, as PostgreSQL's `assignOperTypes` and `assignProcTypes`
 * assign the types; members are sorted by kind, number, left, right. The built-in families and
 * classes and those of catalog extensions are not in the model (Decision 14.4).
 */

type Families = ReadonlyMap<string, DatabaseOperatorFamily>;

export interface Problem {
  readonly code: string;
  readonly message: string;
}

/** What a statement leaves: the new families, a refusal, or nothing to record. */
export type Outcome =
  | { readonly families: Families }
  | { readonly problem: Problem }
  | { readonly skip: true };

/** What the replay holds that families and classes read. */
export interface FamilyScope {
  readonly calls: CallScope;
  readonly extensions: ExtensionScope;
  readonly families: Families;
  readonly hasNamespace: (schema: string) => boolean;
  readonly methods: AccessMethodScope;
  readonly operators: OperatorScope;
  readonly typeOf: (type: OperandType) => SchemaValue;
}

const familyOperators = (family: DatabaseOperatorFamily): readonly ModelOperatorMember[] => [
  ...list<ModelOperatorMember>(family.definition, operatorsKey),
  ...(family.classes ?? []).flatMap((item) =>
    list<ModelOperatorMember>(item.definition, operatorsKey),
  ),
];
const familyFunctions = (family: DatabaseOperatorFamily): readonly ModelFunctionMember[] => [
  ...list<ModelFunctionMember>(family.definition, functionsKey),
  ...(family.classes ?? []).flatMap((item) =>
    list<ModelFunctionMember>(item.definition, functionsKey),
  ),
];

const withFamily = (families: Families, family: DatabaseOperatorFamily): Families =>
  new Map(families).set(operatorFamilyKey(family), family);

const problem = (code: string, message: string): { readonly problem: Problem } => ({
  problem: { code, message },
});

/** What the engine allows of a built-in index method (`amroutine`), from `pg_am` handlers. */
interface Shape {
  readonly functions: number;
  readonly operators: number;
  readonly options?: number;
  readonly ordering: boolean;
  readonly storage: boolean;
}
const shapes: Readonly<Record<string, Shape>> = {
  brin: { functions: 15, operators: 32767, options: 5, ordering: false, storage: true },
  btree: { functions: 6, operators: 5, options: 5, ordering: false, storage: false },
  gin: { functions: 7, operators: 32767, options: 7, ordering: false, storage: true },
  gist: { functions: 12, operators: 32767, options: 10, ordering: true, storage: true },
  hash: { functions: 3, operators: 1, options: 3, ordering: false, storage: false },
  spgist: { functions: 7, operators: 32767, ordering: true, storage: true },
};

/** The method of `USING`: its name and the capabilities it has, or the refusal. */
const methodOf = (
  scope: FamilyScope,
  written: string,
): { readonly name: string; readonly shape?: Shape } | { readonly problem: Problem } => {
  const source = accessMethodSource(written, scope.methods);
  if (source === undefined) {
    return declaresUnlistedExtension(scope.methods.extensions)
      ? { name: written }
      : {
          problem: {
            code: "UndeclaredAccessMethod",
            message: `access method "${written}" does not exist`,
          },
        };
  }
  const type = source.kind === "declared" ? source.method.kind : source.type;
  if (type !== "index") {
    return {
      problem: {
        code: "WrongObjectKind",
        message: `access method "${written}" is not of type INDEX`,
      },
    };
  }
  const like = source.kind === "builtin" ? written : capabilitiesOf(written, scope.methods);
  const shape = like === undefined ? undefined : shapes[like];
  return shape === undefined ? { name: written } : { name: written, shape };
};

/** What a name of a family or class resolves to. */
type Source<T> =
  | { readonly kind: "builtin" }
  | { readonly extension: string; readonly kind: "extension" }
  | { readonly kind: "declared"; readonly value: T };

const searchSchemas = (schema: string | undefined): readonly string[] =>
  schema === undefined ? ["pg_catalog", defaultNamespace] : [schema];

const extensionsIn = (scope: Pick<FamilyScope, "extensions">, schema: string) =>
  extensionCatalog.filter((entry) => {
    const declared = scope.extensions.earlier(entry.name);
    return declared !== undefined && extensionSchema(declared) === schema;
  });

/** The family `written` USING `method`, as `get_opfamily_oid` finds it. */
export const findFamily = (
  scope: Pick<FamilyScope, "extensions" | "families">,
  written: { readonly name: string; readonly schema?: string },
  method: string,
): Source<DatabaseOperatorFamily> | undefined => {
  for (const schema of searchSchemas(written.schema)) {
    const declared = scope.families.get(
      operatorFamilyKey({ identity: relationIdentity(schema, written.name), method }),
    );
    if (declared !== undefined) {
      return { kind: "declared", value: declared };
    }
    if (
      schema === "pg_catalog" &&
      builtinOperatorFamilies().some((item) => item.name === written.name && item.method === method)
    ) {
      return { kind: "builtin" };
    }
    const provided = extensionsIn(scope, schema).find((entry) =>
      entry.operatorFamilies.some((item) => item.name === written.name && item.method === method),
    );
    if (provided !== undefined) {
      return { extension: provided.name, kind: "extension" };
    }
  }
  return undefined;
};

/** The class `written` USING `method`. */
export const findClass = (
  scope: Pick<FamilyScope, "extensions" | "families">,
  written: { readonly name: string; readonly schema?: string },
  method: string,
):
  | Source<{ readonly class: DatabaseOperatorClass; readonly family: DatabaseOperatorFamily }>
  | undefined => {
  for (const schema of searchSchemas(written.schema)) {
    for (const family of scope.families.values()) {
      const found =
        family.method === method
          ? (family.classes ?? []).find(
              (item) => item.identity.name === written.name && item.identity.schema === schema,
            )
          : undefined;
      if (found !== undefined) {
        return { kind: "declared", value: { class: found, family } };
      }
    }
    if (schema === "pg_catalog" && isOperatorClassOf(method, written.name)) {
      return { kind: "builtin" };
    }
    const provided = extensionsIn(scope, schema).find((entry) =>
      entry.operatorClasses.some((item) => item.name === written.name && item.method === method),
    );
    if (provided !== undefined) {
      return { extension: provided.name, kind: "extension" };
    }
  }
  return undefined;
};

const named = (value: { readonly name: string; readonly schema?: string }): string =>
  `${value.schema === undefined ? "" : `${value.schema}.`}${value.name}`;

const notDeclared = (
  verb: string,
  kind: "OperatorClass" | "OperatorFamily",
  label: string,
  source: { readonly kind: "builtin" } | { readonly extension: string; readonly kind: "extension" },
) =>
  problem(
    `Undeclared${kind}`,
    `${verb}: ${label} ${
      source.kind === "builtin" ? "is built in" : `is provided by extension ${source.extension}`
    }, which no schema file declares`,
  );

/** The schema a family or class is created in, or the refusal. */
const creationSchema = (
  scope: FamilyScope,
  written: { readonly name: string; readonly schema?: string },
  what: string,
): { readonly schema: string } | { readonly problem: Problem } => {
  const schema = written.schema ?? defaultNamespace;
  return scope.hasNamespace(schema)
    ? { schema }
    : problem(
        "UndeclaredNamespace",
        `${what} ${written.name} is in schema ${schema}, which no earlier CREATE SCHEMA declares`,
      );
};

/** `CREATE OPERATOR FAMILY`, as `DefineOpFamily` runs it. */
export const createOperatorFamily = (
  scope: FamilyScope,
  statement: CreateOperatorFamily,
  options: { readonly owner?: string } = {},
): Outcome => {
  const verb = `CREATE OPERATOR FAMILY ${named(statement)}`;
  const method = methodOf(scope, statement.method);
  if ("problem" in method) {
    return { problem: { ...method.problem, message: `${verb}: ${method.problem.message}` } };
  }
  const where = creationSchema(scope, statement, "Operator family");
  if ("problem" in where) {
    return where;
  }
  const identity = relationIdentity(where.schema, statement.name);
  const key = operatorFamilyKey({ identity, method: statement.method });
  if (scope.families.has(key)) {
    return problem(
      "DuplicateOperatorFamily",
      `${verb}: operator family "${statement.name}" for access method "${statement.method}" already exists`,
    );
  }
  return {
    families: withFamily(scope.families, {
      definition: options.owner === undefined ? {} : { [ownerOption]: options.owner },
      identity,
      method: statement.method,
    }),
  };
};

/** The model type of a class's operand or storage, and its text in messages. */
const typeLabel = (type: SchemaValue): string => typeText(type);

/** Parse-time names of the types a statement writes: `int` is `pg_catalog.int4` in `TypeNameToString`. */
const parserNames: Readonly<Record<string, string>> = {
  bigint: "pg_catalog.int8",
  boolean: "pg_catalog.bool",
  "double precision": "pg_catalog.float8",
  integer: "pg_catalog.int4",
  real: "pg_catalog.float4",
  smallint: "pg_catalog.int2",
};

const builtinDefault = (method: string, type: SchemaValue): string | undefined => {
  const label = isRecord(type) ? dataTypeLabel(type as unknown as DataType) : undefined;
  return label === undefined
    ? undefined
    : Object.entries(operatorClasses[method as keyof typeof operatorClasses] ?? {}).find(
        ([, [input, isDefault]]) => isDefault && input === label,
      )?.[0];
};

/** The default class of `method` for `type`, built in, of a catalog extension or declared. */
const existingDefault = (
  scope: FamilyScope,
  method: string,
  type: SchemaValue,
): string | undefined => {
  const label = isRecord(type) ? dataTypeLabel(type as unknown as DataType) : undefined;
  const built = builtinDefault(method, type);
  if (built !== undefined) {
    return built;
  }
  for (const entry of extensionCatalog) {
    if (scope.extensions.earlier(entry.name) === undefined) {
      continue;
    }
    const found = entry.operatorClasses.find(
      (item) => item.method === method && item.default && item.input === label,
    );
    if (found !== undefined) {
      return found.name;
    }
  }
  for (const family of scope.families.values()) {
    if (family.method !== method) {
      continue;
    }
    for (const item of family.classes ?? []) {
      if (
        item.definition[classDefaultKey] === true &&
        JSON.stringify(item.definition[typeKey]) === JSON.stringify(type)
      ) {
        return item.identity.name;
      }
    }
  }
  return undefined;
};

const builtinName = (type: SchemaValue): string => {
  const label = isRecord(type) ? dataTypeLabel(type as unknown as DataType) : typeLabel(type);
  return parserNames[label] ?? label;
};

/** The operand types `(left, right)` a member writes, or the class's type. */
const operandsOf = (
  scope: FamilyScope,
  written: readonly OperandType[] | undefined,
  fallback: SchemaValue | undefined,
): { readonly left: SchemaValue; readonly right: SchemaValue } | undefined => {
  if (written !== undefined && written.length > 0) {
    const left = scope.typeOf(written[0]!);
    return { left, right: written.length > 1 ? scope.typeOf(written[1]!) : left };
  }
  return fallback === undefined ? undefined : { left: fallback, right: fallback };
};

const pair = (left: SchemaValue, right: SchemaValue): string =>
  `(${typeLabel(left)},${typeLabel(right)})`;

const isBoolean = (result: string): boolean => result === "bool" || result === "boolean";

/** The model type of a catalog type name. */
const modelOfName = (text: string): SchemaValue => {
  const type = resolutionDataType(text);
  return (type === undefined ? { name: text } : (type as unknown as SchemaValue)) as SchemaValue;
};

/** One operator item, as `DefineOpClass` and `AlterOpFamily` check it. */
const operatorMember = (
  scope: FamilyScope,
  item: Extract<ClassItem, { kind: "operator" }>,
  method: { readonly name: string; readonly shape?: Shape },
  classType: SchemaValue | undefined,
  verb: string,
): { readonly member: ModelOperatorMember } | { readonly problem: Problem } => {
  const fail = (code: string, message: string) => problem(code, `${verb}: ${message}`);
  const shape = method.shape;
  if (shape !== undefined && (item.number <= 0 || item.number > shape.operators)) {
    return fail(
      "IncompatibleChange",
      `invalid operator number ${item.number}, must be between 1 and ${shape.operators}`,
    );
  }
  const types = operandsOf(scope, item.types, classType);
  if (types === undefined) {
    return fail(
      "IncompatibleChange",
      "operator argument types must be specified in ALTER OPERATOR FAMILY",
    );
  }
  const operands = {
    left: resolutionType(types.left as DataType),
    right: resolutionType(types.right as DataType),
  };
  const source = operatorSource(item.operator, operands, scope.operators, scope.extensions);
  if (source === undefined) {
    return fail(
      "UndeclaredOperator",
      `operator does not exist: ${typeLabel(types.left)} ${item.operator.name} ${typeLabel(types.right)}`,
    );
  }
  let orderFamily: { name: string; schema: string } | undefined;
  if (item.orderBy !== undefined) {
    const sort = findFamily(scope, item.orderBy, "btree");
    if (sort === undefined) {
      return fail(
        "UndeclaredOperatorFamily",
        `operator family "${item.orderBy.name}" does not exist for access method "btree"`,
      );
    }
    orderFamily = {
      name: item.orderBy.name,
      schema:
        sort.kind === "declared"
          ? sort.value.identity.schema!
          : (item.orderBy.schema ?? "pg_catalog"),
    };
    if (shape !== undefined && !shape.ordering) {
      return fail(
        "IncompatibleChange",
        `access method "${method.name}" does not support ordering operators`,
      );
    }
  } else if (shape !== undefined || source.kind !== "declared") {
    const result = source.kind === "declared" ? undefined : source.result;
    if (result !== undefined && !isBoolean(result)) {
      return fail("IncompatibleChange", "index search operators must return boolean");
    }
  }
  return {
    member: {
      left: types.left,
      operator: { name: item.operator.name, schema: source.schema },
      ...(orderFamily === undefined ? {} : { orderFamily }),
      right: types.right,
      strategy: item.number,
    },
  };
};

const internal = "internal";

/** The checks of `assignProcTypes` on a support function, and the operand types it assigns. */
const functionMember = (
  scope: FamilyScope,
  item: Extract<ClassItem, { kind: "function" }>,
  method: { readonly name: string; readonly shape?: Shape },
  classType: SchemaValue | undefined,
  verb: string,
): { readonly member: ModelFunctionMember } | { readonly problem: Problem } => {
  const fail = (code: string, message: string) => problem(code, `${verb}: ${message}`);
  const shape = method.shape;
  if (shape !== undefined && (item.number <= 0 || item.number > shape.functions)) {
    return fail(
      "IncompatibleChange",
      `invalid function number ${item.number}, must be between 1 and ${shape.functions}`,
    );
  }
  const resolved = resolveTransformFunction(item.function, scope.calls);
  if (resolved.problem !== undefined) {
    return fail(resolved.problem.code, resolved.problem.message);
  }
  const fn: TransformFunction = resolved.function!;
  const arguments_ = fn.arguments.map((text) => typeText(modelOfName(text)));
  const result = typeText(modelOfName(fn.result));
  const invalid = (message: string) => fail("IncompatibleChange", message);
  const given = operandsOf(scope, item.types, undefined);
  const argumentType = (at: number): SchemaValue =>
    (fn.types?.arguments[at] ?? modelOfName(fn.arguments[at]!)) as SchemaValue;
  let left: SchemaValue | undefined = given?.left;
  let right: SchemaValue | undefined = given?.right;
  let typeless = false;
  if (method.name === "btree" && shape !== undefined) {
    switch (item.number) {
      case 1:
        if (arguments_.length !== 2) {
          return invalid("ordering comparison functions must have two arguments");
        }
        if (result !== "integer") {
          return invalid("ordering comparison functions must return integer");
        }
        left ??= argumentType(0);
        right ??= argumentType(1);
        break;
      case 2:
        if (arguments_.length !== 1 || arguments_[0] !== internal) {
          return invalid('ordering sort support functions must accept type "internal"');
        }
        if (result !== "void") {
          return invalid("ordering sort support functions must return void");
        }
        break;
      case 3:
        if (arguments_.length !== 5) {
          return invalid("ordering in_range functions must have five arguments");
        }
        if (result !== "boolean") {
          return invalid("ordering in_range functions must return boolean");
        }
        left ??= argumentType(0);
        right ??= argumentType(2);
        break;
      case 4:
        if (arguments_.length !== 1) {
          return invalid("ordering equal image functions must have one argument");
        }
        if (result !== "boolean") {
          return invalid("ordering equal image functions must return boolean");
        }
        break;
      case 5:
        if (arguments_.length !== 1 || arguments_[0] !== internal || result !== "void") {
          return invalid("invalid operator class options parsing function");
        }
        typeless = true;
        break;
      case 6:
        if (arguments_.length !== 1 || arguments_[0] !== internal) {
          return invalid('btree skip support functions must accept type "internal"');
        }
        if (result !== "void") {
          return invalid("btree skip support functions must return void");
        }
        break;
      default:
        break;
    }
  } else if (method.name === "hash" && shape !== undefined) {
    switch (item.number) {
      case 1:
        if (arguments_.length !== 1) {
          return invalid("hash function 1 must have one argument");
        }
        if (result !== "integer") {
          return invalid("hash function 1 must return integer");
        }
        left ??= argumentType(0);
        right ??= argumentType(0);
        break;
      case 2:
        if (arguments_.length !== 2) {
          return invalid("hash function 2 must have two arguments");
        }
        if (arguments_[1] !== "bigint") {
          return invalid("hash function 2 must have bigint as its second argument");
        }
        if (result !== "bigint") {
          return invalid("hash function 2 must return bigint");
        }
        left ??= argumentType(0);
        right ??= argumentType(0);
        break;
      case 3:
        if (arguments_.length !== 1 || arguments_[0] !== internal || result !== "void") {
          return invalid("invalid operator class options parsing function");
        }
        typeless = true;
        break;
      default:
        break;
    }
  } else if (shape?.options === item.number) {
    if (arguments_.length !== 1 || arguments_[0] !== internal || result !== "void") {
      return invalid("invalid operator class options parsing function");
    }
    typeless = true;
  }
  const reference = {
    arguments: (fn.types?.arguments ?? []).map(
      (type, at) => (type ?? { name: fn.arguments[at]! }) as SchemaValue,
    ),
    name: fn.name,
    schema: fn.schema,
  };
  if (typeless) {
    return { member: { function: reference, support: item.number } };
  }
  left ??= classType;
  right ??= classType;
  if (left === undefined || right === undefined) {
    return invalid("associated data types must be specified for index support function");
  }
  return { member: { function: reference, left, right, support: item.number } };
};

/** The key of a member in the family's unique indexes. */
const sameTypes = (
  a: { readonly left?: SchemaValue; readonly right?: SchemaValue },
  b: { readonly left?: SchemaValue; readonly right?: SchemaValue },
): boolean =>
  JSON.stringify(a.left ?? null) === JSON.stringify(b.left ?? null) &&
  JSON.stringify(a.right ?? null) === JSON.stringify(b.right ?? null);

const sameOperator = (a: ModelOperatorMember, b: ModelOperatorMember): boolean =>
  a.operator.name === b.operator.name &&
  a.operator.schema === b.operator.schema &&
  JSON.stringify(a.left) === JSON.stringify(b.left) &&
  JSON.stringify(a.right) === JSON.stringify(b.right) &&
  (a.orderFamily === undefined) === (b.orderFamily === undefined);

/** The members of `items`, checked in order, with the duplicates of one statement refused. */
const membersOf = (
  scope: FamilyScope,
  items: readonly ClassItem[],
  method: { readonly name: string; readonly shape?: Shape },
  classType: SchemaValue | undefined,
  verb: string,
):
  | {
      readonly functions: readonly ModelFunctionMember[];
      readonly operators: readonly ModelOperatorMember[];
      readonly storage?: SchemaValue;
    }
  | { readonly problem: Problem } => {
  const operators: ModelOperatorMember[] = [];
  const functions: ModelFunctionMember[] = [];
  let storage: SchemaValue | undefined;
  for (const item of items) {
    if (item.kind === "storage") {
      if (storage !== undefined) {
        return problem("IncompatibleChange", `${verb}: storage type specified more than once`);
      }
      storage = scope.typeOf(item.type);
    } else if (item.kind === "operator") {
      const found = operatorMember(scope, item, method, classType, verb);
      if ("problem" in found) {
        return found;
      }
      if (
        operators.some(
          (other) => other.strategy === found.member.strategy && sameTypes(other, found.member),
        )
      ) {
        return problem(
          "IncompatibleChange",
          `${verb}: operator number ${found.member.strategy} for ${pair(found.member.left, found.member.right)} appears more than once`,
        );
      }
      const twice = operators.find((other) => sameOperator(other, found.member));
      if (twice !== undefined) {
        return problem(
          "IncompatibleChange",
          `${verb}: operator ${found.member.operator.name}${pair(found.member.left, found.member.right)} already exists in operator family`,
        );
      }
      operators.push(found.member);
    } else {
      const found = functionMember(scope, item, method, classType, verb);
      if ("problem" in found) {
        return found;
      }
      if (
        found.member.left !== undefined &&
        functions.some(
          (other) => other.support === found.member.support && sameTypes(other, found.member),
        )
      ) {
        return problem(
          "IncompatibleChange",
          `${verb}: function number ${found.member.support} for ${pair(found.member.left, found.member.right!)} appears more than once`,
        );
      }
      functions.push(found.member);
    }
  }
  return { functions, operators, ...(storage === undefined ? {} : { storage }) };
};

const familyText = (family: DatabaseOperatorFamily): string => family.identity.name;

/** The clash of new members with those the family already has: `kind` is where it is found. */
const clash = (
  family: DatabaseOperatorFamily,
  operators: readonly ModelOperatorMember[],
  functions: readonly ModelFunctionMember[],
  verb: string,
  inAlter: boolean,
): Problem | undefined => {
  const have = familyOperators(family);
  for (const member of operators) {
    const same = have.find((old) => old.strategy === member.strategy && sameTypes(old, member));
    if (same !== undefined) {
      return inAlter
        ? {
            code: "DuplicateOperatorFamily",
            message: `${verb}: operator ${member.strategy}${pair(member.left, member.right)} already exists in operator family "${familyText(family)}"`,
          }
        : {
            code: "IncompatibleChange",
            message: `${verb}: operator ${member.strategy}${pair(member.left, member.right)} already exists in operator family "${familyText(family)}"`,
          };
    }
    if (have.some((old) => sameOperator(old, member))) {
      return {
        code: "IncompatibleChange",
        message: `${verb}: operator ${member.operator.name}${pair(member.left, member.right)} already exists in operator family "${familyText(family)}"`,
      };
    }
  }
  const haveFunctions = familyFunctions(family);
  for (const member of functions) {
    if (haveFunctions.some((old) => old.support === member.support && sameTypes(old, member))) {
      return {
        code: inAlter ? "DuplicateOperatorFamily" : "IncompatibleChange",
        message: `${verb}: function ${member.support}${pair(member.left ?? {}, member.right ?? {})} already exists in operator family "${familyText(family)}"`,
      };
    }
  }
  return undefined;
};

/** `CREATE OPERATOR CLASS`, as `DefineOpClass` runs it. */
export const createOperatorClass = (
  scope: FamilyScope,
  statement: CreateOperatorClass,
  options: { readonly owner?: string } = {},
): Outcome => {
  const verb = `CREATE OPERATOR CLASS ${named(statement)}`;
  const method = methodOf(scope, statement.method);
  if ("problem" in method) {
    return { problem: { ...method.problem, message: `${verb}: ${method.problem.message}` } };
  }
  const where = creationSchema(scope, statement, "Operator class");
  if ("problem" in where) {
    return where;
  }
  const identity = relationIdentity(where.schema, statement.name);
  for (const family of scope.families.values()) {
    if (
      family.method === statement.method &&
      (family.classes ?? []).some(
        (item) => item.identity.name === identity.name && item.identity.schema === identity.schema,
      )
    ) {
      return problem(
        "DuplicateOperatorClass",
        `${verb}: operator class "${statement.name}" for access method "${statement.method}" already exists`,
      );
    }
  }
  if (where.schema === "pg_catalog" && isOperatorClassOf(statement.method, statement.name)) {
    return problem(
      "DuplicateOperatorClass",
      `${verb}: operator class "${statement.name}" for access method "${statement.method}" already exists`,
    );
  }
  // The family: the one written, which a schema file declares, or the one of the class's own name.
  let family: DatabaseOperatorFamily | undefined;
  if (statement.family !== undefined) {
    const found = findFamily(scope, statement.family, statement.method);
    if (found === undefined) {
      return problem(
        "UndeclaredOperatorFamily",
        `${verb}: operator family "${statement.family.name}" does not exist for access method "${statement.method}"`,
      );
    }
    if (found.kind !== "declared") {
      return notDeclared(
        verb,
        "OperatorFamily",
        `operator family ${named(statement.family)}`,
        found,
      );
    }
    family = found.value;
  } else {
    family = scope.families.get(operatorFamilyKey({ identity, method: statement.method }));
  }
  const type = scope.typeOf(statement.type);
  if (statement.default === true) {
    const existing = existingDefault(scope, statement.method, type);
    if (existing !== undefined) {
      return problem(
        "DuplicateOperatorClass",
        `${verb}: could not make operator class "${statement.name}" be default for type ${builtinName(type)}. Operator class "${existing}" already is the default.`,
      );
    }
  }
  const members = membersOf(scope, statement.items, method, type, verb);
  if ("problem" in members) {
    return members;
  }
  if (members.storage !== undefined) {
    const same = JSON.stringify(members.storage) === JSON.stringify(type);
    if (!same && method.shape !== undefined && !method.shape.storage) {
      return problem(
        "IncompatibleChange",
        `${verb}: storage type cannot be different from data type for access method "${statement.method}"`,
      );
    }
  }
  const base: DatabaseOperatorFamily = family ?? {
    definition: {},
    identity,
    method: statement.method,
  };
  const found = clash(base, members.operators, members.functions, verb, false);
  if (found !== undefined) {
    return { problem: found };
  }
  const storage =
    members.storage !== undefined && JSON.stringify(members.storage) !== JSON.stringify(type)
      ? { [storageKey]: members.storage }
      : {};
  const definition: FamilyValue = withMembers(
    {
      [typeKey]: type,
      ...(statement.default === true ? { [classDefaultKey]: true } : {}),
      ...storage,
      ...(options.owner === undefined ? {} : { [ownerOption]: options.owner }),
    },
    members.operators,
    members.functions,
  );
  return {
    families: withFamily(scope.families, {
      ...base,
      classes: [...(base.classes ?? []), { definition, identity }],
    }),
  };
};

/** `ALTER OPERATOR FAMILY … ADD | DROP`, `RENAME TO`, `OWNER TO`, `SET SCHEMA` and the class forms. */
export const alterOperatorClass = (scope: FamilyScope, statement: AlterOperatorClass): Outcome => {
  const isFamily = statement._tag.startsWith("AlterOperatorFamily");
  const verb = `ALTER OPERATOR ${isFamily ? "FAMILY" : "CLASS"} ${named(statement)}`;
  const kind = isFamily ? "OperatorFamily" : "OperatorClass";
  const noun = isFamily ? "operator family" : "operator class";
  const method = methodOf(scope, statement.method);
  if ("problem" in method) {
    return { problem: { ...method.problem, message: `${verb}: ${method.problem.message}` } };
  }
  const missing = problem(
    `Undeclared${kind}`,
    `${verb}: ${noun} "${statement.name}" does not exist for access method "${statement.method}"`,
  );
  const found = isFamily
    ? findFamily(scope, statement, statement.method)
    : findClass(scope, statement, statement.method);
  if (found === undefined) {
    return declaresUnlistedExtension(scope.methods.extensions) && !isFamily
      ? { skip: true }
      : missing;
  }
  if (found.kind !== "declared") {
    return notDeclared(verb, kind, `${noun} ${named(statement)}`, found);
  }
  const family: DatabaseOperatorFamily = isFamily
    ? (found.value as DatabaseOperatorFamily)
    : (found.value as { family: DatabaseOperatorFamily }).family;
  const current: DatabaseOperatorClass | undefined = isFamily
    ? undefined
    : (found.value as { class: DatabaseOperatorClass }).class;
  const target = current?.identity ?? family.identity;
  const replace = (next: {
    readonly family?: DatabaseOperatorFamily;
    readonly moved?: DatabaseOperatorClass;
  }): Outcome => {
    const out = new Map(scope.families);
    if (isFamily) {
      out.delete(operatorFamilyKey(family));
      const moved = next.family!;
      out.set(operatorFamilyKey(moved), moved);
    } else {
      const without = {
        ...family,
        classes: (family.classes ?? []).filter((item) => item !== current),
      };
      out.set(operatorFamilyKey(family), {
        ...without,
        classes: [...without.classes, next.moved!],
      });
    }
    return { families: out };
  };
  const exists = (identity: TableIdentity): boolean =>
    isFamily
      ? scope.families.has(operatorFamilyKey({ identity, method: statement.method }))
      : [...scope.families.values()].some(
          (item) =>
            item.method === statement.method &&
            (item.classes ?? []).some(
              (other) =>
                other.identity.name === identity.name && other.identity.schema === identity.schema,
            ),
        );
  const duplicate = (identity: TableIdentity) =>
    problem(
      `Duplicate${kind}`,
      `${verb}: ${noun} "${identity.name}" for access method "${statement.method}" already exists in schema "${identity.schema}"`,
    );
  switch (statement._tag) {
    case "AlterOperatorClassRename":
    case "AlterOperatorFamilyRename": {
      const identity = relationIdentity(target.schema, statement.to);
      if (exists(identity)) {
        return duplicate(identity);
      }
      return isFamily
        ? replace({ family: { ...family, identity } })
        : replace({ moved: { ...current!, identity } });
    }
    case "AlterOperatorClassSetSchema":
    case "AlterOperatorFamilySetSchema": {
      if (!scope.hasNamespace(statement.target)) {
        return problem(
          "UndeclaredNamespace",
          `${verb}: schema ${statement.target} is not declared by an earlier CREATE SCHEMA`,
        );
      }
      const identity = relationIdentity(statement.target, target.name);
      if (exists(identity)) {
        return duplicate(identity);
      }
      return isFamily
        ? replace({ family: { ...family, identity } })
        : replace({ moved: { ...current!, identity } });
    }
    case "AlterOperatorClassOwner":
    case "AlterOperatorFamilyOwner": {
      // `OWNER TO` an owner word is the default, which is no property (ADR 0074 Decision 7.1).
      const { [ownerOption]: _owner, ...unowned } = (current ?? family).definition;
      const definition = isOwnerWord(statement.role)
        ? unowned
        : { ...unowned, [ownerOption]: statement.role };
      return isFamily
        ? replace({ family: { ...family, definition } })
        : replace({ moved: { ...current!, definition } });
    }
    case "AlterOperatorFamilyAdd": {
      const members = membersOf(scope, statement.items, method, undefined, verb);
      if ("problem" in members) {
        return members;
      }
      if (statement.items.some((item) => item.kind === "storage")) {
        return problem(
          "IncompatibleChange",
          `${verb}: STORAGE cannot be specified in ALTER OPERATOR FAMILY`,
        );
      }
      const clashing = clash(family, members.operators, members.functions, verb, true);
      if (clashing !== undefined) {
        return { problem: clashing };
      }
      return replace({
        family: {
          ...family,
          definition: withMembers(
            family.definition,
            [...list<ModelOperatorMember>(family.definition, operatorsKey), ...members.operators],
            [...list<ModelFunctionMember>(family.definition, functionsKey), ...members.functions],
          ),
        },
      });
    }
    case "AlterOperatorFamilyDrop": {
      return dropMembers(scope, family, statement.items, verb, replace);
    }
  }
};

const dropMembers = (
  scope: FamilyScope,
  family: DatabaseOperatorFamily,
  items: readonly DroppedMember[],
  verb: string,
  replace: (next: { readonly family: DatabaseOperatorFamily }) => Outcome,
): Outcome => {
  let operators = list<ModelOperatorMember>(family.definition, operatorsKey);
  let functions = list<ModelFunctionMember>(family.definition, functionsKey);
  for (const item of items) {
    if (item.types.length > 2) {
      return problem("IncompatibleChange", `${verb}: one or two argument types must be specified`);
    }
    const left = scope.typeOf(item.types[0]!);
    const right = item.types.length > 1 ? scope.typeOf(item.types[1]!) : left;
    const probe = { left, right };
    if (item.kind === "operator") {
      const at = operators.findIndex(
        (old) => old.strategy === item.number && sameTypes(old, probe),
      );
      if (at < 0) {
        return problem(
          "UndeclaredOperator",
          `${verb}: operator ${item.number}${pair(left, right)} does not exist in operator family "${familyText(family)}"`,
        );
      }
      operators = operators.filter((_, index) => index !== at);
    } else {
      const at = functions.findIndex((old) => old.support === item.number && sameTypes(old, probe));
      if (at < 0) {
        return problem(
          "UndeclaredFunction",
          `${verb}: function ${item.number}${pair(left, right)} does not exist in operator family "${familyText(family)}"`,
        );
      }
      functions = functions.filter((_, index) => index !== at);
    }
  }
  return replace({
    family: { ...family, definition: withMembers(family.definition, operators, functions) },
  });
};

/** `DROP OPERATOR CLASS | FAMILY`. */
export const dropOperatorClass = (
  scope: FamilyScope,
  statement: {
    readonly _tag: "DropOperatorClass" | "DropOperatorFamily";
    readonly ifExists?: true;
    readonly method: string;
    readonly name: string;
    readonly schema?: string;
  },
): Outcome => {
  const isFamily = statement._tag === "DropOperatorFamily";
  const noun = isFamily ? "operator family" : "operator class";
  const verb = `DROP OPERATOR ${isFamily ? "FAMILY" : "CLASS"} ${named(statement)}`;
  const method = methodOf(scope, statement.method);
  if ("problem" in method) {
    return statement.ifExists === true
      ? { skip: true }
      : { problem: { ...method.problem, message: `${verb}: ${method.problem.message}` } };
  }
  const found = isFamily
    ? findFamily(scope, statement, statement.method)
    : findClass(scope, statement, statement.method);
  if (found === undefined) {
    if (statement.ifExists === true) {
      return { skip: true };
    }
    return declaresUnlistedExtension(scope.methods.extensions) && !isFamily
      ? { skip: true }
      : problem(
          `Undeclared${isFamily ? "OperatorFamily" : "OperatorClass"}`,
          `${verb}: ${noun} "${statement.name}" does not exist for access method "${statement.method}"`,
        );
  }
  const label = `${noun} ${statement.name} for access method ${statement.method}`;
  if (found.kind === "builtin") {
    return problem(
      "DependentObject",
      `${verb}: cannot drop ${label} because it is required by the database system`,
    );
  }
  if (found.kind === "extension") {
    return problem(
      "DependentObject",
      `${verb}: cannot drop ${label} because extension ${found.extension} requires it`,
    );
  }
  const out = new Map(scope.families);
  if (isFamily) {
    // The members that name the family as their sort family go with it (`AUTO`, checked natively).
    const dropped = found.value as DatabaseOperatorFamily;
    out.delete(operatorFamilyKey(dropped));
    withoutSortFamily(out, scope.methods.accessMethods, dropped);
  } else {
    // The members of the family alone stay in it, as PostgreSQL leaves them.
    const { class: dropped, family } = found.value as {
      class: DatabaseOperatorClass;
      family: DatabaseOperatorFamily;
    };
    out.set(operatorFamilyKey(family), withoutClass(family, dropped, scope.methods.accessMethods));
  }
  return { families: out };
};
