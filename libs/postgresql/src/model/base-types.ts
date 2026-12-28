// Base types (ADR 0057 Decision 5.6): their model, the checks of `DefineType` and the statement
// that writes them back. The definition of a base type holds the functions it names and the
// properties that differ from PostgreSQL's defaults; a default is absent. With `LIKE`, the defaults
// of length, passing, alignment and storage are the other type's, so what is written is kept.
import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseFunction, DatabaseType, SchemaValue, TableIdentity } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { AlterTypeSet, CreateBaseType } from "../codecs/create-type.ts";
import { builtinFunctions } from "./builtin-catalog.ts";
import { columnTypeMessage, fromDataType, toDataType } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { defaultNamespace, memberOfKey, relationIdentity } from "./identity.ts";
import { reference, sameType, withoutModifiers } from "./range-types.ts";

const key = (name: string): string => `postgresql:${name}`;

/** The functions a base type names, by the property that names them, with the keys of the model. */
const functionOptions = [
  ["input", "input"],
  ["output", "output"],
  ["receive", "receive"],
  ["send", "send"],
  ["typmodIn", "typmod-in"],
  ["typmodOut", "typmod-out"],
  ["analyze", "analyze"],
  ["subscript", "subscript"],
] as const;

type FunctionOption = (typeof functionOptions)[number][0];

/** A problem of a base type declaration; `code` is the diagnostic code. */
export interface BaseProblem {
  readonly code: string;
  readonly message: string;
}

/** What replay knows when it reads `CREATE TYPE name (…)`. */
export interface BaseScope {
  /** The functions declared before the statement. */
  readonly functions: () => Iterable<DatabaseFunction>;
  /** Whether a shell type of the name exists, which the base type completes. */
  readonly shell: boolean;
  /** Called with each declared function the type names. */
  readonly used?: (fn: DatabaseFunction) => void;
}

const label = ({ name, schema }: TableIdentity): string => `${schema}.${name}`;

/** After the name, as `typeValue` writes a pseudo-type array. */
const oneDimension = { dimensions: 1 };

/** A type of a signature: its `pg_type.typname`, as the catalog writes it, and as a model type. */
const slotTypes: Readonly<Record<string, { readonly label: string; readonly type: DataType }>> = {
  _cstring: {
    label: "cstring[]",
    type: { name: "cstring", ...oneDimension } as unknown as DataType,
  },
  bool: { label: "boolean", type: { name: "boolean" } },
  bytea: { label: "bytea", type: { name: "bytea" } },
  cstring: { label: "cstring", type: { name: "cstring" } as unknown as DataType },
  int4: { label: "integer", type: { name: "integer" } },
  internal: { label: "internal", type: { name: "internal" } as unknown as DataType },
  oid: { label: "oid", type: { name: "oid" } },
};

/** The signatures PostgreSQL accepts for a function of a role, and what it must return. */
interface Role {
  readonly arguments: readonly (readonly string[])[];
  readonly mustReturn: string;
  /** The text before the function in the message of a result that is not the required one. */
  readonly noun: string;
}

const roles: Readonly<Record<FunctionOption, Role>> = {
  analyze: { arguments: [["internal"]], mustReturn: "bool", noun: "type analyze function" },
  input: {
    arguments: [["cstring"], ["cstring", "oid", "int4"]],
    mustReturn: "self",
    noun: "type input function",
  },
  output: { arguments: [["self"]], mustReturn: "cstring", noun: "type output function" },
  receive: {
    arguments: [["internal"], ["internal", "oid", "int4"]],
    mustReturn: "self",
    noun: "type receive function",
  },
  send: { arguments: [["self"]], mustReturn: "bytea", noun: "type send function" },
  subscript: {
    arguments: [["internal"]],
    mustReturn: "internal",
    noun: "type subscripting function",
  },
  typmodIn: { arguments: [["_cstring"]], mustReturn: "int4", noun: "typmod_in function" },
  typmodOut: { arguments: [["int4"]], mustReturn: "cstring", noun: "typmod_out function" },
};

const alignments = { char: "c", double: "d", int2: "s", int4: "i" } as const;
const storages = ["plain", "external", "extended", "main"] as const;

type Alignment = keyof typeof alignments;

const defaults = { category: "U", delimiter: "," } as const;

/** The functions with the signatures of `role` that `written` can name. */
const lookup = (
  written: { readonly name: string; readonly schema?: string },
  role: Role,
  own: { readonly label: string; readonly type: DataType },
  scope: BaseScope,
): {
  readonly problem?: BaseProblem;
  readonly ref?: { readonly name: string; readonly schema: string };
} => {
  const slot = (name: string) => (name === "self" ? own : slotTypes[name]!);
  const schema = written.schema ?? defaultNamespace;
  for (const types of role.arguments) {
    let result: boolean | undefined;
    let resolved = schema;
    if (written.schema === undefined || written.schema === "pg_catalog") {
      const builtin = builtinFunctions().find(
        (fn) =>
          fn.name === written.name &&
          fn.kind === "function" &&
          fn.argumentTypes.length === types.length &&
          fn.argumentTypes.every((type, at) => type === types[at]),
      );
      if (builtin !== undefined) {
        resolved = "pg_catalog";
        result = builtin.result === role.mustReturn;
      }
    }
    if (result === undefined) {
      const declared = [...scope.functions()].find(
        (fn) =>
          fn.identity.schema === schema &&
          fn.name === written.name &&
          fn.signature.length === types.length &&
          fn.signature.every((type, at) => sameType(type, slot(types[at]!).type)),
      );
      if (declared !== undefined) {
        scope.used?.(declared);
        const returns: unknown = declared.definition["returns"];
        result =
          isRecord(returns) &&
          returns["setOf"] === undefined &&
          sameType(returns["type"], slot(role.mustReturn).type);
      }
    }
    if (result === undefined) {
      continue;
    }
    return result
      ? { ref: { name: written.name, schema: resolved } }
      : {
          problem: {
            code: "IncompatibleChange",
            message: `${role.noun} ${reference(written)} must return type ${slot(role.mustReturn).label}`,
          },
        };
  }
  const first = role.arguments[0]!;
  return {
    problem: {
      code: "UndeclaredFunction",
      message: `function ${reference(written)}(${first.map((name) => slot(name).label).join(", ")}) does not exist`,
    },
  };
};

/**
 * Why a subscripting function is refused: the handlers of arrays are for the types PostgreSQL itself
 * makes (`findTypeSubscriptingFunction`).
 */
const arrayHandler = (
  found: { readonly name: string; readonly schema: string },
  written: { readonly name: string; readonly schema?: string },
): string | undefined =>
  found.schema === "pg_catalog" &&
  ["array_subscript_handler", "raw_array_subscript_handler"].includes(found.name)
    ? `user-defined types cannot use subscripting function ${reference(written)}`
    : undefined;

/**
 * The model of `CREATE TYPE name (…)` and its first problem, if any: PostgreSQL stops at the first
 * error of `DefineType`, so the problems are at most one.
 */
export const baseModel = (
  statement: CreateBaseType,
  scope: BaseScope,
): { readonly problems: readonly BaseProblem[]; readonly type: DatabaseType } => {
  const identity = relationIdentity(statement.schema, statement.name);
  const subject = `CREATE TYPE ${label(identity)}`;
  const base = { identity, kind: "base" as const, name: identity.name };
  const definition: { [key: string]: SchemaValue } = {};
  const fail = (code: string, message: string) => ({
    problems: [{ code, message: `${subject}: ${message}` }],
    type: { ...base, definition },
  });
  const own = {
    label: identity.schema === defaultNamespace ? identity.name : label(identity),
    type: { kind: "composite", name: identity.name, schema: identity.schema! } as DataType,
  };
  if (statement.input === undefined) {
    return fail("IncompatibleChange", "type input function must be specified");
  }
  if (statement.output === undefined) {
    return fail("IncompatibleChange", "type output function must be specified");
  }
  if (statement.typmodIn === undefined && statement.typmodOut !== undefined) {
    return fail(
      "IncompatibleChange",
      "type modifier output function is useless without a type modifier input function",
    );
  }
  if (!scope.shell) {
    return fail("UndeclaredType", `type ${JSON.stringify(identity.name)} does not exist`);
  }
  const { alignment, category } = statement;
  if (category !== undefined) {
    const first = new TextEncoder().encode(category)[0];
    if (first === undefined || first < 32 || first > 126) {
      return fail(
        "IncompatibleChange",
        `invalid type category "${category}": must be simple ASCII`,
      );
    }
  }
  if (alignment !== undefined && !(alignment in alignments)) {
    return fail("IncompatibleChange", `alignment "${alignment}" not recognized`);
  }
  const { storage } = statement;
  if (storage !== undefined && !(storages as readonly string[]).includes(storage)) {
    return fail("IncompatibleChange", `storage "${storage}" not recognized`);
  }
  const typeOptions = [
    ["like", statement.like],
    ["element", statement.element],
  ] as const;
  const typed: { [name: string]: DataType } = {};
  for (const [name, written] of typeOptions) {
    if (written === undefined) {
      continue;
    }
    const type = toDataType(written);
    if (Result.isFailure(type)) {
      return fail("InvalidDataType", columnTypeMessage(name, type.failure));
    }
    typed[name] = withoutModifiers(type.success);
  }
  for (const [option, name] of functionOptions) {
    const written = statement[option];
    if (written === undefined) {
      continue;
    }
    const found = lookup(written, roles[option], own, scope);
    if (found.problem !== undefined) {
      return fail(found.problem.code, found.problem.message);
    }
    const handler =
      option === "subscript" ? arrayHandler(found.ref!, statement[option]!) : undefined;
    if (handler !== undefined) {
      return fail("IncompatibleChange", handler);
    }
    definition[key(name)] = found.ref as unknown as SchemaValue;
  }
  // `LIKE` takes length, passing, alignment and storage from the other type, which the model does
  // not hold: what depends on a value that is not written is not checked.
  const like = statement.like !== undefined;
  const length =
    statement.internalLength === undefined
      ? like
        ? undefined
        : -1
      : statement.internalLength === "variable"
        ? -1
        : statement.internalLength;
  const byValue = statement.passedByValue ?? (like ? undefined : false);
  const letter =
    alignment === undefined ? (like ? undefined : "i") : alignments[alignment as Alignment];
  const stored = storage === undefined ? (like ? undefined : "plain") : storage;
  if (length !== undefined && length !== -1 && length !== -2 && length <= 0) {
    return fail("IncompatibleChange", `invalid type internal size ${length}`);
  }
  if (length !== undefined && byValue === true) {
    const required = { 1: "c", 2: "s", 4: "i", 8: "d" }[length];
    if (required === undefined) {
      return fail(
        "IncompatibleChange",
        `internal size ${length} is invalid for passed-by-value type`,
      );
    }
    if (letter !== undefined && letter !== required) {
      return fail(
        "IncompatibleChange",
        `alignment "${letter}" is invalid for passed-by-value type of size ${length}`,
      );
    }
  } else if (length !== undefined && byValue === false && letter !== undefined) {
    if ((length === -1 && letter !== "i" && letter !== "d") || (length === -2 && letter !== "c")) {
      return fail(
        "IncompatibleChange",
        `alignment "${letter}" is invalid for variable-length type`,
      );
    }
  }
  if (length !== undefined && length !== -1 && stored !== undefined && stored !== "plain") {
    return fail("IncompatibleChange", "fixed-size types must have storage PLAIN");
  }
  // Without a subscripting function, the element of a fixed-length array type is the only one
  // PostgreSQL accepts; the length of the element type is not checked.
  if (
    statement.element !== undefined &&
    statement.subscript === undefined &&
    length !== undefined &&
    byValue !== undefined &&
    (length <= 0 || byValue)
  ) {
    return fail(
      "IncompatibleChange",
      "element type cannot be specified without a subscripting function",
    );
  }
  // Defaults are absent, except where `LIKE` gives other ones.
  if (length !== undefined && statement.internalLength !== undefined && (like || length !== -1)) {
    definition[key("internallength")] = length;
  }
  const { passedByValue } = statement;
  if (passedByValue !== undefined && (passedByValue || like)) {
    definition[key("passedbyvalue")] = passedByValue;
  }
  if (alignment !== undefined && (like || alignment !== "int4")) {
    definition[key("alignment")] = alignment;
  }
  if (storage !== undefined && (like || storage !== "plain")) {
    definition[key("storage")] = storage;
  }
  if (typed["like"] !== undefined) {
    definition[key("like")] = typed["like"] as unknown as SchemaValue;
  }
  if (category !== undefined && category !== defaults.category) {
    definition[key("category")] = [...category][0]!;
  }
  if (statement.preferred === true) {
    definition[key("preferred")] = true;
  }
  if (statement.default !== undefined) {
    definition[key("default")] = statement.default;
  }
  if (typed["element"] !== undefined) {
    definition[key("element")] = typed["element"] as unknown as SchemaValue;
  }
  if (statement.delimiter !== undefined && statement.delimiter[0] !== defaults.delimiter) {
    definition[key("delimiter")] = [...statement.delimiter][0] ?? "";
  }
  if (statement.collatable === true) {
    definition[key("collatable")] = true;
  }
  return { problems: [], type: { ...base, definition } };
};

/** The storage of the types that are not base types, where PostgreSQL's catalog has a fixed one. */
const fixedStorage: Readonly<Record<string, string>> = {
  composite: "extended",
  range: "extended",
};

/**
 * `ALTER TYPE … SET ( … )` on `type`, a base type, composite, range or enum type being refused as
 * PostgreSQL does (`AlterType`): the first problem, as for `CREATE TYPE`, or the type changed. A
 * repeated property is read once, last; `NONE` removes a function.
 */
export const alterBase = (
  type: DatabaseType,
  statement: AlterTypeSet,
  kind: DatabaseType["kind"] | "enum",
  scope: Pick<BaseScope, "functions" | "used">,
): { readonly problem?: BaseProblem; readonly type?: DatabaseType } => {
  const { identity } = type;
  const subject = `ALTER TYPE ${label(identity)}`;
  const fail = (code: string, message: string) => ({
    problem: { code, message: `${subject}: ${message}` },
  });
  const definition: { [key: string]: SchemaValue } = { ...type.definition };
  const { storage } = statement;
  const current = kind === "base" ? definition[key("storage")] : (fixedStorage[kind] ?? "plain");
  if (storage !== undefined) {
    if (!(storages as readonly string[]).includes(storage)) {
      return fail("IncompatibleChange", `storage "${storage}" not recognized`);
    }
    if (storage === "plain" && current !== undefined && current !== "plain") {
      return fail("IncompatibleChange", "cannot change type's storage to PLAIN");
    }
    // An enum is fixed-size (four bytes).
    if (storage !== "plain" && kind === "enum") {
      return fail("IncompatibleChange", "fixed-size types must have storage PLAIN");
    }
  }
  if (kind !== "base") {
    return {
      problem: {
        code: "WrongObjectKind",
        message: `${subject}: ${identity.schema === defaultNamespace ? identity.name : label(identity)} is not a base type`,
      },
    };
  }
  const own = {
    label: identity.schema === defaultNamespace ? identity.name : label(identity),
    type: { kind: "composite", name: identity.name, schema: identity.schema! } as DataType,
  };
  for (const [option, name] of functionOptions) {
    const written = (statement as Partial<Record<FunctionOption, unknown>>)[option] as
      | { readonly name: string; readonly schema?: string }
      | "NONE"
      | undefined;
    if (written === undefined) {
      continue;
    }
    if (written === "NONE") {
      delete definition[key(name)];
      continue;
    }
    const found = lookup(written, roles[option], own, { ...scope, shell: true });
    if (found.problem !== undefined) {
      return fail(found.problem.code, found.problem.message);
    }
    const handler = option === "subscript" ? arrayHandler(found.ref!, written) : undefined;
    if (handler !== undefined) {
      return fail("IncompatibleChange", handler);
    }
    definition[key(name)] = found.ref as unknown as SchemaValue;
  }
  if (storage !== undefined) {
    // A fixed-size type is plain, unless `LIKE` hides its size.
    const length = definition[key("internallength")];
    if (storage !== "plain" && typeof length === "number" && length !== -1) {
      return fail("IncompatibleChange", "fixed-size types must have storage PLAIN");
    }
    if (storage === "plain" && definition[key("like")] === undefined) {
      delete definition[key("storage")];
    } else {
      definition[key("storage")] = storage;
    }
  }
  return { type: { ...type, definition } };
};

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/** The statement of a base type: the properties that differ from the defaults are written. */
export const baseStatement = (
  type: DatabaseType,
  target: { readonly name: string; readonly schema: string },
): Effect.Effect<CreateBaseType, EncodeError> =>
  Effect.gen(function* () {
    const name = label(type.identity);
    const malformed = () => refuse(`Base type ${name} has a malformed definition`);
    const known = new Set(
      [
        ...functionOptions.map(([, option]) => option),
        "internallength",
        "passedbyvalue",
        "alignment",
        "storage",
        "like",
        "category",
        "preferred",
        "default",
        "element",
        "delimiter",
        "collatable",
      ].map(key),
    );
    if (Object.keys(type.definition).some((item) => item !== memberOfKey && !known.has(item))) {
      return yield* malformed();
    }
    const read = (option: string): unknown => type.definition[key(option)];
    const written: { -readonly [Key in keyof CreateBaseType]?: CreateBaseType[Key] } = {};
    for (const [field, option] of functionOptions) {
      const value = read(option);
      if (value === undefined) {
        continue;
      }
      if (
        !isRecord(value) ||
        typeof value["name"] !== "string" ||
        typeof value["schema"] !== "string"
      ) {
        return yield* malformed();
      }
      written[field] = { name: value["name"], schema: value["schema"] };
    }
    for (const [field, option] of [
      ["like", "like"],
      ["element", "element"],
    ] as const) {
      const value = read(option);
      if (value === undefined) {
        continue;
      }
      const converted = fromDataType(value);
      if (Result.isFailure(converted)) {
        return yield* refuse(`Type ${name}: ${converted.failure.message}`);
      }
      written[field] = converted.success;
    }
    const length = read("internallength");
    const alignment = read("alignment");
    const storage = read("storage");
    const category = read("category");
    const delimiter = read("delimiter");
    const text = read("default");
    if (
      (length !== undefined && typeof length !== "number") ||
      (alignment !== undefined && (typeof alignment !== "string" || !(alignment in alignments))) ||
      (storage !== undefined && !(storages as readonly unknown[]).includes(storage)) ||
      (category !== undefined && typeof category !== "string") ||
      (delimiter !== undefined && typeof delimiter !== "string") ||
      (text !== undefined && typeof text !== "string") ||
      (["passedbyvalue", "preferred", "collatable"] as const).some((option) => {
        const value = read(option);
        return value !== undefined && typeof value !== "boolean";
      })
    ) {
      return yield* malformed();
    }
    // `LIKE` gives other defaults: a property written then is kept, so a false one is written too.
    return {
      _tag: "CreateBaseType" as const,
      ...written,
      ...(alignment === undefined ? {} : { alignment: alignment as string }),
      ...(category === undefined ? {} : { category: category as string }),
      ...(read("collatable") === undefined ? {} : { collatable: read("collatable") as boolean }),
      ...(text === undefined ? {} : { default: text as string }),
      ...(delimiter === undefined ? {} : { delimiter: delimiter as string }),
      ...(length === undefined ? {} : { internalLength: length as number }),
      ...(read("passedbyvalue") === undefined
        ? {}
        : { passedByValue: read("passedbyvalue") as boolean }),
      ...(read("preferred") === undefined ? {} : { preferred: read("preferred") as boolean }),
      ...(storage === undefined ? {} : { storage: storage as string }),
      ...target,
    };
  });
