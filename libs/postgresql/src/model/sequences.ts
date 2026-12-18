import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseSequence, SchemaValue } from "@uncutsql/core";
import { isRecord, lowercaseAscii } from "@uncutsql/core/utils";

import type {
  AlterSequenceOptions,
  AlterSequenceOwner,
  AlterSequenceSetPersistence,
} from "../codecs/alter-sequence.ts";
import type {
  CreateSequence,
  CreateSequenceOption,
  SequenceOwnerName,
} from "../codecs/create-sequence.ts";
import type { IdentityOption, SequenceOption } from "../codecs/create-table/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { isUserTypeName, regclassName } from "../codecs/type-name.ts";
import { defaultNamespace, memberOfKey, ownerOption } from "./identity.ts";

/*
 * Sequences of ADR 0022 Decisions 2 and 4: the model of `CREATE SEQUENCE`, the `nextval` default
 * and the functions that read or change a sequence. Identity columns share `canonicalSequenceValues`
 * so that equal parameters give equal property values.
 */

type Properties = { [key: string]: SchemaValue };

/** The integer types a sequence can have, with the smallest and largest value of each. */
export const integerLimits: Readonly<Record<string, readonly [bigint, bigint]>> = {
  bigint: [-(2n ** 63n), 2n ** 63n - 1n],
  integer: [-(2n ** 31n), 2n ** 31n - 1n],
  smallint: [-(2n ** 15n), 2n ** 15n - 1n],
};

/** The integer of a canonical decimal string, or `undefined`. */
export const integerOf = (value: SchemaValue | undefined): bigint | undefined => {
  if (typeof value !== "string") {
    return undefined;
  }
  try {
    return BigInt(value);
  } catch {
    return undefined;
  }
};

/** Signed integer text in canonical form (`+05` → `5`). */
const integer = (text: string): string => {
  try {
    return BigInt(text).toString();
  } catch {
    return text;
  }
};

/** The sequence options by name as properties, with canonical integers. */
export const sequenceProperties = (options: readonly IdentityOption[] = []): Properties => {
  const properties: Properties = {};
  for (const option of options) {
    switch (option._tag) {
      case "Start":
        properties["start"] = integer(option.value);
        break;
      case "Increment":
        properties["increment"] = integer(option.value);
        break;
      case "MinValue":
        properties["minValue"] = integer(option.value);
        break;
      case "MaxValue":
        properties["maxValue"] = integer(option.value);
        break;
      case "Cache":
        properties["cache"] = integer(option.value);
        break;
      case "Cycle":
        if (option.cycle) {
          properties["cycle"] = true;
        }
        break;
      case "SequenceName":
        properties["sequenceName"] = option.name;
        break;
      case "Persistence":
        properties["sequencePersistence"] = option.unlogged ? "unlogged" : "logged";
        break;
      case "NoMinValue":
      case "NoMaxValue":
        break;
    }
  }
  return properties;
};

const valueKeys = ["start", "increment", "minValue", "maxValue", "cache", "cycle"] as const;

/**
 * The sequence values without those that equal the defaults for `typeName`: increment 1, cache 1,
 * no cycle, minimum 1 and maximum the type's largest value when ascending, minimum the type's
 * smallest value and maximum -1 when descending, and start at the minimum (ascending) or maximum
 * (descending). Other keys of `properties` are kept. A type that is not an integer type, or a value
 * that is not an integer, leaves them as they are.
 */
export const canonicalSequenceValues = (
  properties: Readonly<Properties>,
  typeName: string,
): Properties => {
  const result: Properties = { ...properties };
  if (result["cycle"] === false) {
    delete result["cycle"];
  }
  const limits = Object.hasOwn(integerLimits, typeName) ? integerLimits[typeName] : undefined;
  const increment = properties["increment"] === undefined ? 1n : integerOf(properties["increment"]);
  if (limits === undefined || increment === undefined || increment === 0n) {
    return result;
  }
  const ascending = increment > 0n;
  const minDefault = ascending ? 1n : limits[0];
  const maxDefault = ascending ? limits[1] : -1n;
  const min = integerOf(properties["minValue"]) ?? minDefault;
  const max = integerOf(properties["maxValue"]) ?? maxDefault;
  const defaults: Readonly<Record<string, bigint>> = {
    cache: 1n,
    increment: 1n,
    maxValue: maxDefault,
    minValue: minDefault,
    start: ascending ? min : max,
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (integerOf(result[key]) === value) {
      delete result[key];
    }
  }
  return result;
};

/** The model type names a sequence accepts, by the type-name codec's canonical spelling. */
const sequenceTypes: readonly string[] = ["smallint", "integer", "bigint"];

/** What `toDatabaseSchema` makes of a `CREATE SEQUENCE`. */
export interface SequenceModel {
  readonly definition: { [key: string]: SchemaValue };
  /** One message per option PostgreSQL rejects at creation; each names the option. */
  readonly problems: readonly string[];
}

/** The `definition` of a `CREATE SEQUENCE`, with PostgreSQL's checks. */
export const sequenceModel = (statement: CreateSequence): SequenceModel => {
  const problems: string[] = [];
  const asOption = statement.options.find((option) => option._tag === "As");
  let typeName = "bigint";
  if (asOption !== undefined) {
    const type = asOption.type;
    if (
      isUserTypeName(type) ||
      !sequenceTypes.includes(type.name) ||
      type.modifiers !== undefined ||
      type.dimensions !== undefined
    ) {
      problems.push(`AS ${type.name}: a sequence has type smallint, integer or bigint`);
    } else {
      typeName = type.name;
    }
  }
  const options: SequenceOption[] = statement.options.filter(
    (option): option is SequenceOption => option._tag !== "As" && option._tag !== "OwnedBy",
  );
  const values = sequenceProperties(options);
  const increment = values["increment"] === undefined ? 1n : integerOf(values["increment"]);
  const cache = values["cache"] === undefined ? 1n : integerOf(values["cache"]);
  const limits = Object.hasOwn(integerLimits, typeName) ? integerLimits[typeName]! : undefined;
  if (increment === 0n) {
    problems.push("INCREMENT must not be zero");
  }
  if (cache !== undefined && cache < 1n) {
    problems.push(`CACHE (${cache}) must be greater than zero`);
  }
  if (increment !== undefined && increment !== 0n && limits !== undefined) {
    const ascending = increment > 0n;
    const explicitMin = integerOf(values["minValue"]);
    const explicitMax = integerOf(values["maxValue"]);
    const min = explicitMin ?? (ascending ? 1n : limits[0]);
    const max = explicitMax ?? (ascending ? limits[1] : -1n);
    const start = integerOf(values["start"]) ?? (ascending ? min : max);
    if (explicitMin !== undefined && (explicitMin < limits[0] || explicitMin > limits[1])) {
      problems.push(`MINVALUE (${explicitMin}) is out of range for sequence data type ${typeName}`);
    }
    if (explicitMax !== undefined && (explicitMax < limits[0] || explicitMax > limits[1])) {
      problems.push(`MAXVALUE (${explicitMax}) is out of range for sequence data type ${typeName}`);
    }
    if (min >= max) {
      problems.push(`MINVALUE (${min}) must be less than MAXVALUE (${max})`);
    } else if (start < min) {
      problems.push(`START value (${start}) cannot be less than MINVALUE (${min})`);
    } else if (start > max) {
      problems.push(`START value (${start}) cannot be greater than MAXVALUE (${max})`);
    }
  }
  return {
    definition: {
      dataType: typeName,
      ...canonicalSequenceValues(values, typeName),
      // The persistence key `ALTER SEQUENCE … SET UNLOGGED` sets (ADR 0056 Decision 2.9).
      ...(statement.persistence === "UNLOGGED" ? { unlogged: true } : {}),
    } as {
      [key: string]: SchemaValue;
    },
    problems,
  };
};

/**
 * The `definition` after `ALTER SEQUENCE … [AS type] option …`, with `CREATE SEQUENCE`'s checks.
 * The model omits default values, so the old ones are made explicit first: PostgreSQL stores them,
 * and a changed increment does not move them. `AS` moves a bound that is the old type's extreme to
 * the new type's, and `NO MINVALUE`/`NO MAXVALUE` restore the default for the new type and
 * increment.
 */
export const alteredSequenceModel = (
  definition: Readonly<Properties>,
  statement: AlterSequenceOptions,
): SequenceModel => {
  const as = statement.options.find((option) => option._tag === "As");
  const restart = statement.options.find((option) => option._tag === "Restart");
  const changes = statement.options.filter(
    (option): option is SequenceOption =>
      option._tag !== "As" && option._tag !== "OwnedBy" && option._tag !== "Restart",
  );
  const oldType = String(definition["dataType"]);
  const newType = as === undefined ? oldType : as.type.name;
  const given = sequenceProperties(changes);
  const old = (key: string) => integerOf(definition[key]);
  const [oldLow, oldHigh] = integerLimits[oldType]!;
  // An `AS` type that is not an integer type is reported by `sequenceModel`.
  const [low, high] = integerLimits[Object.hasOwn(integerLimits, newType) ? newType : oldType]!;
  const oldIncrement = old("increment") ?? 1n;
  const oldMin = old("minValue") ?? (oldIncrement > 0n ? 1n : oldLow);
  const oldMax = old("maxValue") ?? (oldIncrement > 0n ? oldHigh : -1n);
  const increment = integerOf(given["increment"]) ?? oldIncrement;
  const has = (tag: SequenceOption["_tag"]) => changes.some((option) => option._tag === tag);
  const min = has("NoMinValue")
    ? increment > 0n
      ? 1n
      : low
    : as !== undefined && oldMin === oldLow
      ? low
      : oldMin;
  const max = has("NoMaxValue")
    ? increment > 0n
      ? high
      : -1n
    : as !== undefined && oldMax === oldHigh
      ? high
      : oldMax;
  const cycle = changes.find((option) => option._tag === "Cycle");
  const values: Readonly<Record<string, SchemaValue | undefined>> = {
    Cache: given["cache"] ?? definition["cache"] ?? "1",
    Increment: String(increment),
    MaxValue: given["maxValue"] ?? String(max),
    MinValue: given["minValue"] ?? String(min),
    Start: given["start"] ?? definition["start"] ?? String(oldIncrement > 0n ? oldMin : oldMax),
  };
  const options: CreateSequenceOption[] = Object.entries(values).map(
    ([tag, value]) => ({ _tag: tag, value: String(value) }) as SequenceOption,
  );
  if (cycle?.cycle ?? definition["cycle"] === true) {
    options.push({ _tag: "Cycle", cycle: true });
  }
  const altered = sequenceModel({
    _tag: "CreateSequence",
    ifNotExists: false,
    name: statement.name,
    options: [as ?? { _tag: "As", type: { name: oldType as "bigint" } }, ...options],
  });
  // `RESTART WITH n` is checked against the new bounds, as `init_params` does (sequence.c).
  const restarted = integerOf(restart?.value);
  const problems = [...altered.problems];
  if (restarted !== undefined && !problems.length) {
    const lowest = integerOf(altered.definition["minValue"]) ?? min;
    const highest = integerOf(altered.definition["maxValue"]) ?? max;
    if (restarted < lowest) {
      problems.push(`RESTART value (${restarted}) cannot be less than MINVALUE (${lowest})`);
    } else if (restarted > highest) {
      problems.push(`RESTART value (${restarted}) cannot be greater than MAXVALUE (${highest})`);
    }
  }
  // The persistence and the owner are no option of `ALTER SEQUENCE … option`: they stay.
  const kept = Object.fromEntries(
    [unloggedKey, ownerOption]
      .filter((key) => definition[key] !== undefined)
      .map((key) => [key, definition[key]!]),
  );
  return { ...altered, definition: { ...altered.definition, ...kept }, problems };
};

/** The `OWNED BY` target of a `CREATE SEQUENCE`, or `undefined` when absent or `NONE`. */
export const ownedByOf = (statement: CreateSequence): SequenceOwnerName | undefined => {
  const option = statement.options.find((item) => item._tag === "OwnedBy");
  return option === undefined || option.owner === "NONE" ? undefined : option.owner;
};

// regclass names.

/** A name read from a `regclass` literal: PostgreSQL's `stringToQualifiedNameList`. */
interface RegclassName {
  readonly name: string;
  readonly schema?: string;
}

/**
 * Reads a `regclass` literal: one or two parts separated by dots, each unquoted (folded to lower
 * case) or double-quoted (kept, with `""` for a quote). Spaces around the parts are ignored. An
 * object identifier (digits only) or any other shape gives `undefined`.
 */
export const parseRegclass = (text: string): RegclassName | undefined => {
  const parts: string[] = [];
  let at = 0;
  const skip = () => {
    while (at < text.length && /\s/.test(text[at]!)) {
      at += 1;
    }
  };
  while (true) {
    skip();
    if (text[at] === '"') {
      let part = "";
      at += 1;
      while (true) {
        if (at >= text.length) {
          return undefined;
        }
        if (text[at] === '"') {
          if (text[at + 1] === '"') {
            part += '"';
            at += 2;
            continue;
          }
          at += 1;
          break;
        }
        part += text[at];
        at += 1;
      }
      if (part === "") {
        return undefined;
      }
      parts.push(part);
    } else {
      const start = at;
      while (at < text.length && text[at] !== "." && !/\s/.test(text[at]!)) {
        at += 1;
      }
      if (at === start) {
        return undefined;
      }
      parts.push(lowercaseAscii(text.slice(start, at)));
    }
    skip();
    if (at >= text.length) {
      break;
    }
    if (text[at] !== ".") {
      return undefined;
    }
    at += 1;
  }
  if (parts.length === 1 && /^[0-9]+$/.test(parts[0]!)) {
    return undefined;
  }
  return parts.length === 1
    ? { name: parts[0]! }
    : parts.length === 2
      ? { name: parts[1]!, schema: parts[0]! }
      : undefined;
};

const quotedPart = (part: string): string =>
  /^[a-z_][a-z0-9_$]*$/.test(part) ? part : `"${part.replaceAll('"', '""')}"`;

/** A `regclass` literal of `name`, qualified when a schema is given. */
export const regclassLiteral = ({ name, schema }: RegclassName): string =>
  schema === undefined ? quotedPart(name) : `${quotedPart(schema)}.${quotedPart(name)}`;

/** The `regclass` literal of a sequence: schema-qualified unless it is in `public`. */
const regclassText = (schema: string, name: string): string =>
  regclassLiteral(schema === defaultNamespace ? { name } : { name, schema });

// nextval.

/** The result of looking at a default for a bare `nextval` call. */
export type NextvalDefault =
  | { readonly kind: "other" }
  | { readonly kind: "unbound"; readonly reason: string }
  | {
      readonly kind: "sequence";
      readonly sequence: { readonly name: string; readonly schema: string };
    };

/** The sequence functions, in `public` or `pg_catalog` terms. */
const sequenceFunctions: readonly string[] = ["nextval", "currval", "lastval", "setval"];

const isSequenceFunction = (value: Readonly<Record<string, unknown>>, names = sequenceFunctions) =>
  value["_tag"] === "FunctionCall" &&
  typeof value["name"] === "string" &&
  names.includes(value["name"]) &&
  (value["schema"] === undefined || value["schema"] === "pg_catalog");

/**
 * Whether the whole default is a call to `nextval`, and the sequence it names: the argument is
 * `'name'`, `'name'::regclass` or `CAST('name' AS regclass)`.
 */
export const nextvalDefault = (expression: unknown): NextvalDefault => {
  if (!isRecord(expression) || !isSequenceFunction(expression, ["nextval"])) {
    return { kind: "other" };
  }
  const args = expression["arguments"];
  if (!Array.isArray(args) || args.length !== 1 || expression["distinct"] !== undefined) {
    return { kind: "unbound", reason: "nextval takes exactly one argument" };
  }
  const argument: unknown = args[0];
  const literal =
    isRecord(argument) && argument["_tag"] === "CastExpression"
      ? isRecord(argument["type"]) &&
        argument["type"]["userDefined"] === undefined &&
        argument["type"]["kind"] === undefined &&
        argument["type"]["name"] === regclassName
        ? argument["expression"]
        : undefined
      : argument;
  if (!isRecord(literal) || literal["_tag"] !== "StringLiteral") {
    return {
      kind: "unbound",
      reason: "its argument is not a string literal, so PostgreSQL resolves the name at each call",
    };
  }
  const name = parseRegclass(String(literal["value"]));
  return name === undefined
    ? {
        kind: "unbound",
        reason: `${JSON.stringify(literal["value"])} is not a sequence name`,
      }
    : { kind: "sequence", sequence: { name: name.name, schema: name.schema ?? defaultNamespace } };
};

/** The sequence functions called anywhere in an AST, by name, in document order. */
export const sequenceFunctionCalls = (node: unknown): readonly string[] => {
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (isRecord(value)) {
      if (isSequenceFunction(value)) {
        found.push(value["name"] as string);
      }
      Object.values(value).forEach(visit);
    }
  };
  visit(node);
  return found;
};

/** The default expression that writes a `NextValue`: `nextval('name'::regclass)`. */
const nextvalSyntax = (value: unknown): Expression | undefined =>
  isRecord(value) &&
  value["_tag"] === "NextValue" &&
  isRecord(value["sequence"]) &&
  typeof value["sequence"]["name"] === "string" &&
  typeof value["sequence"]["schema"] === "string" &&
  Object.keys(value).length === 2 &&
  Object.keys(value["sequence"]).length === 2
    ? ({
        _tag: "FunctionCall",
        arguments: [
          {
            _tag: "CastExpression",
            expression: {
              _tag: "StringLiteral",
              value: regclassText(value["sequence"]["schema"], value["sequence"]["name"]),
            },
            syntax: "::",
            type: { name: regclassName },
          },
        ],
        name: "nextval",
      } as unknown as Expression)
    : undefined;

/** A default expression of the model as the AST that writes it. */
export const defaultSyntax = (value: unknown): Expression =>
  nextvalSyntax(value) ?? (value as Expression);

// From the model back to the AST.

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const sequenceKeys: readonly string[] = ["dataType", ...valueKeys];

/** The key of a sequence's `definition` that holds an unlogged persistence (ADR 0056 2.9). */
const unloggedKey = "unlogged";

/**
 * The `CREATE SEQUENCE` of a sequence model, with a qualified name and `AS`, and without
 * `OWNED BY` (see `alterSequenceSyntax`) or persistence (see `sequencePersistenceSyntax`). A
 * catalog, an undeclared namespace or a definition the subset cannot write fail with
 * `EncodeError`; so does an unlogged sequence unless `persistence` says the caller writes it.
 */
export const sequenceSyntax = (
  sequence: DatabaseSequence,
  declared: ReadonlySet<string>,
  persistence = false,
): Effect.Effect<CreateSequence, EncodeError> =>
  Effect.gen(function* () {
    const identity = isRecord(sequence.identity) ? sequence.identity : undefined;
    if (
      identity === undefined ||
      identity["catalog"] !== undefined ||
      typeof identity["schema"] !== "string" ||
      identity["name"] !== sequence.name ||
      typeof sequence.name !== "string"
    ) {
      return yield* refuse(
        "Database model contains a sequence identity unsupported by PostgreSQL: no catalog, a schema and a name equal to the sequence name",
      );
    }
    const label = `${identity["schema"]}.${sequence.name}`;
    if (!declared.has(identity["schema"])) {
      return yield* refuse(`Sequence ${label} is in an undeclared namespace ${identity["schema"]}`);
    }
    const definition = sequence.definition;
    if (!isRecord(definition)) {
      return yield* refuse(`Sequence ${label} has a malformed definition`);
    }
    const unknown = Object.keys(definition).filter(
      (key) =>
        !sequenceKeys.includes(key) &&
        key !== memberOfKey &&
        !(persistence && (key === unloggedKey || key === ownerOption)),
    );
    if (
      persistence &&
      definition[ownerOption] !== undefined &&
      typeof definition[ownerOption] !== "string"
    ) {
      return yield* refuse(`Sequence ${label} has an owner role that is not a name`);
    }
    if (persistence && definition[unloggedKey] !== undefined && definition[unloggedKey] !== true) {
      return yield* refuse(`Sequence ${label} has an unlogged value other than true`);
    }
    if (unknown.length) {
      return yield* refuse(
        `Sequence ${label} has definition properties unsupported by PostgreSQL: ${unknown.join(", ")}`,
      );
    }
    const dataType = definition["dataType"];
    if (typeof dataType !== "string" || !sequenceTypes.includes(dataType)) {
      return yield* refuse(`Sequence ${label} has an unsupported data type`);
    }
    const written: CreateSequenceOption[] = [{ _tag: "As", type: { name: dataType as "bigint" } }];
    const pairs = [
      ["start", "Start"],
      ["increment", "Increment"],
      ["minValue", "MinValue"],
      ["maxValue", "MaxValue"],
      ["cache", "Cache"],
    ] as const;
    for (const [key, tag] of pairs) {
      const value = definition[key];
      if (value !== undefined) {
        if (typeof value !== "string") {
          return yield* refuse(`Sequence ${label} has a non-text ${key}`);
        }
        written.push({ _tag: tag, value });
      }
    }
    if (definition["cycle"] !== undefined) {
      if (definition["cycle"] !== true) {
        return yield* refuse(`Sequence ${label} has a cycle value other than true`);
      }
      written.push({ _tag: "Cycle", cycle: true });
    }
    return {
      _tag: "CreateSequence",
      ifNotExists: false,
      name: sequence.name,
      options: written,
      schema: identity["schema"],
    };
  });

/** The `ALTER SEQUENCE … OWNER TO` of a sequence model that records an owner role, or `undefined`. */
export const sequenceRoleSyntax = (sequence: DatabaseSequence): AlterSequenceOwner | undefined => {
  const role = (sequence.definition as { readonly [key: string]: unknown })[ownerOption];
  return typeof role === "string"
    ? {
        _tag: "AlterSequenceOwner",
        ifExists: false,
        name: sequence.name,
        role,
        schema: sequence.identity.schema!,
      }
    : undefined;
};

/**
 * The `ALTER SEQUENCE … SET UNLOGGED` of an unlogged sequence model, written after its
 * `CREATE SEQUENCE`; `undefined` for a logged one.
 */
export const sequencePersistenceSyntax = (
  sequence: DatabaseSequence,
): AlterSequenceSetPersistence | undefined =>
  (sequence.definition as { readonly unlogged?: unknown })[unloggedKey] === true
    ? {
        _tag: "AlterSequenceSetPersistence",
        ifExists: false,
        name: sequence.name,
        schema: sequence.identity.schema!,
        unlogged: true,
      }
    : undefined;

/**
 * The `ALTER SEQUENCE … OWNED BY` of an owned sequence model, with qualified names; `undefined` for
 * an unowned one. A malformed owner fails with `EncodeError`.
 */
export const alterSequenceSyntax = (
  sequence: DatabaseSequence,
): Effect.Effect<
  { readonly owner: SequenceOwnerName; readonly statement: AlterSequenceOptions } | undefined,
  EncodeError
> =>
  Effect.gen(function* () {
    if (sequence.owner === undefined) {
      return undefined;
    }
    const owner: unknown = sequence.owner;
    const table = isRecord(owner) && isRecord(owner["table"]) ? owner["table"] : undefined;
    if (
      !isRecord(owner) ||
      table === undefined ||
      typeof owner["column"] !== "string" ||
      typeof table["name"] !== "string" ||
      typeof table["schema"] !== "string" ||
      table["catalog"] !== undefined
    ) {
      return yield* refuse(
        `Sequence ${sequence.identity.schema}.${sequence.name} has an owner unsupported by PostgreSQL: a table with a schema and a name, and a column`,
      );
    }
    const written = { column: owner["column"], schema: table["schema"], table: table["name"] };
    return {
      owner: written,
      statement: {
        _tag: "AlterSequenceOptions",
        ifExists: false,
        name: sequence.name,
        options: [{ _tag: "OwnedBy", owner: written }],
        schema: sequence.identity.schema!,
      },
    };
  });
