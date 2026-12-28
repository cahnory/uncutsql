import { Result } from "effect";

import type {
  Constraint,
  DatabaseDomain,
  DatabaseEnum,
  DatabaseSchema,
  DatabaseTable,
  SemanticColumn,
  SemanticDiagnostic,
  SemanticFact,
  SemanticKey,
  SemanticValueDomain,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { fromDataType, toDataType } from "../model/data-type.ts";
import type { DataType } from "../model/data-type.ts";
import { extensionByName } from "../model/extensions/catalog.ts";
import { callName } from "../model/function-calls.ts";
import { callableFunctions } from "../model/functions.ts";
import { defaultNamespace } from "../model/identity.ts";
import { resolveColumnType } from "./column-type.ts";

const known = <T>(value: T): SemanticFact<T> => ({ status: "known", value });
const conditional = (reason: string) => ({ reason, status: "conditional" }) as const;
const unknown = { status: "unknown" } as const;

/**
 * The zero-argument unqualified functions whose call never returns NULL (ADR 0005, Decision 2).
 * The list is closed: any other function call is not a usable default.
 */
export const nonNullDefaultFunctions: readonly string[] = Object.freeze([
  "now",
  "clock_timestamp",
  "statement_timestamp",
  "transaction_timestamp",
  "gen_random_uuid",
]);

/**
 * The zero-argument extension functions whose call never returns NULL (ADR 0026 Decision 4), the
 * `uuid-ossp` generators and constants and pgcrypto's `gen_random_uuid`. Closed, like the list
 * above.
 */
const nonNullExtensionDefaultFunctions: readonly string[] = Object.freeze([
  "gen_random_uuid",
  "uuid_generate_v1",
  "uuid_generate_v1mc",
  "uuid_generate_v4",
  "uuid_nil",
  "uuid_ns_dns",
  "uuid_ns_oid",
  "uuid_ns_url",
  "uuid_ns_x500",
]);

const records = (value: unknown): readonly Readonly<Record<string, unknown>>[] =>
  Array.isArray(value) ? (value as unknown[]).filter(isRecord) : [];

/** The managed and external enums of a model, which `resolveColumnType` reads labels from. */
export const modelEnums = (model: DatabaseSchema): readonly DatabaseEnum[] =>
  [...records(model.enums), ...records(model.externals?.enums)] as unknown as DatabaseEnum[];

/**
 * The qualified calls that are usable defaults because a declared extension, managed or external,
 * provides the function, by `callName(schema, name)`. A name that the model also declares as a
 * function of that schema is left out.
 */
export const usableExtensionCalls = (model: DatabaseSchema): ReadonlySet<string> => {
  const declared = new Set(
    [
      // Procedures are not exposed to codegen: no call reaches them.
      ...records(callableFunctions(model.functions ?? [])),
      ...records(model.externals?.functions),
    ].map((fn) =>
      callName(String(isRecord(fn["identity"]) && fn["identity"]["schema"]), String(fn["name"])),
    ),
  );
  const calls = [...records(model.extensions), ...records(model.externals?.extensions)].flatMap(
    (extension) =>
      (extensionByName(String(extension["name"]))?.functions ?? [])
        .filter(
          (fn) => fn.arguments.length === 0 && nonNullExtensionDefaultFunctions.includes(fn.name),
        )
        .map((fn) => callName(String(extension["schema"] ?? defaultNamespace), fn.name)),
  );
  return new Set(calls.filter((call) => !declared.has(call)));
};

/** The SQL value functions that are usable defaults. The user and schema ones are not listed. */
const nonNullValueFunctions: readonly string[] = [
  "CURRENT_DATE",
  "CURRENT_TIME",
  "CURRENT_TIMESTAMP",
  "LOCALTIME",
  "LOCALTIMESTAMP",
];

type Node = { readonly _tag: string; readonly [key: string]: unknown };

const node = (value: unknown): Node | undefined =>
  isRecord(value) && typeof value["_tag"] === "string" ? (value as Node) : undefined;

/** The canonical model value of a type, from a model value or a type-name AST. */
const modelType = (value: unknown, ast: boolean): DataType | undefined => {
  const syntax = ast ? Result.succeed(value) : fromDataType(value);
  if (Result.isFailure(syntax)) {
    return undefined;
  }
  try {
    const model = toDataType(syntax.success as Parameters<typeof toDataType>[0]);
    return Result.isSuccess(model) ? model.success : undefined;
  } catch {
    return undefined;
  }
};

const sameType = (left: DataType, right: DataType): boolean =>
  left.kind === right.kind &&
  left.name === right.name &&
  left.schema === right.schema &&
  (left.dimensions ?? 0) === (right.dimensions ?? 0) &&
  JSON.stringify(left.modifiers ?? []) === JSON.stringify(right.modifiers ?? []);

/** An exact decimal `digits × 10^-scale`, or undefined for a text that is not a numeric constant. */
const decimal = (text: unknown): { digits: bigint; scale: number } | undefined => {
  const match =
    typeof text === "string" ? /^(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text) : null;
  if (match === null || `${match[1]}${match[2] ?? ""}` === "") {
    return undefined;
  }
  const exponent = Number(match[3] ?? "0");
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1_000_000) {
    return undefined;
  }
  const fraction = match[2] ?? "";
  return {
    digits: BigInt(`${match[1]}${fraction}`),
    scale: fraction.length - exponent,
  };
};

const power = (exponent: number): bigint => 10n ** BigInt(exponent);

/** The finite, normal magnitude range of each binary floating-point precision. */
const floatRange = (digits: number): readonly [number, number] =>
  digits <= 24
    ? [1.1754943508222875e-38, 3.4028234663852886e38]
    : [2.2250738585072014e-308, 1.7976931348623157e308];

/**
 * Whether a signed numeric literal is stored as-is in the column domain. Integer narrowing and
 * numeric precision checks happen at insert time, so an out-of-range literal is not usable.
 */
const numericFits = (
  domain: SemanticValueDomain,
  negative: boolean,
  { digits, scale }: { digits: bigint; scale: number },
): boolean => {
  switch (domain.kind) {
    case "integer": {
      if (scale > 0 && digits % power(scale) !== 0n) {
        return false;
      }
      const magnitude = scale > 0 ? digits / power(scale) : digits * power(-scale);
      const value = negative ? -magnitude : magnitude;
      return (
        (domain.minimum === undefined || value >= BigInt(domain.minimum)) &&
        (domain.maximum === undefined || value <= BigInt(domain.maximum))
      );
    }
    case "decimal": {
      if (domain.precision === undefined) {
        return true;
      }
      // Rounded to `s` places, |v| must stay below 10^(p-s): 2·|v|·10^s < 2·10^p − 1.
      const { digits: p, scale: s = 0 } = domain.precision;
      const limit = 2n * power(p) - 1n;
      return s >= scale
        ? 2n * digits * power(s - scale) < limit
        : 2n * digits < limit * power(scale - s);
    }
    case "real": {
      const value = Number(`${digits}e${-scale}`);
      const [minimum, maximum] = floatRange(domain.precision?.digits ?? 53);
      return value === 0 || (value >= minimum && value <= maximum);
    }
    default:
      return false;
  }
};

/** Whether omission provably stores a permitted non-NULL value (ADR 0005, Decision 2, item 3). */
const isUsable = (
  expression: Node,
  column: DataType | undefined,
  domain: SemanticValueDomain | undefined,
  extensionCalls: ReadonlySet<string>,
): boolean => {
  // PostgreSQL converts a literal with the type's input function when it accepts CREATE TABLE,
  // but it applies type modifiers (lengths, precisions) at insert time. An explicit conversion to
  // a character type truncates; any other modifier check can fail.
  const modified = column === undefined || column.modifiers !== undefined;
  const character = column?.name === "character" || column?.name === "character varying";
  const explicitFits = !modified || (character && column?.dimensions === undefined);
  const literal = (value: Node, cast: boolean): boolean => {
    switch (value._tag) {
      case "BooleanLiteral":
        // A bare boolean is assigned through a cast that may fail at insert, except to boolean.
        // No boolean converts to an enum, whatever the enum is named.
        if (column?.kind === "enum") {
          return false;
        }
        return cast ? explicitFits : column?.name === "boolean";
      case "StringLiteral":
        if (cast || !modified) {
          return cast ? explicitFits : true;
        }
        return (
          explicitFits &&
          typeof value["value"] === "string" &&
          [...value["value"]].length <= (column?.modifiers?.[0] ?? 0)
        );
      case "TypedLiteral": {
        const type = modelType(value["type"], true);
        return explicitFits && type !== undefined && column !== undefined && sameType(type, column);
      }
      default:
        return false;
    }
  };
  switch (expression._tag) {
    case "BooleanLiteral":
    case "StringLiteral":
    case "TypedLiteral":
      return literal(expression, false);
    case "CastExpression": {
      const operand = node(expression["expression"]);
      const type = modelType(expression["type"], true);
      return (
        operand !== undefined &&
        type !== undefined &&
        column !== undefined &&
        sameType(type, column) &&
        literal(operand, true)
      );
    }
    case "NumericLiteral":
    case "UnaryExpression": {
      const signed = expression._tag === "UnaryExpression";
      if (
        signed &&
        (expression["explicit"] !== undefined ||
          (expression["operator"] !== "-" && expression["operator"] !== "+"))
      ) {
        return false;
      }
      const operand = signed ? node(expression["operand"]) : expression;
      const value = operand?._tag === "NumericLiteral" ? decimal(operand["value"]) : undefined;
      return (
        value !== undefined &&
        domain !== undefined &&
        numericFits(domain, signed && expression["operator"] === "-", value)
      );
    }
    case "NextValue":
      // nextval never returns NULL: it fails when the sequence is exhausted (ADR 0022, Decision 7).
      return true;
    case "SqlValueFunction":
      return nonNullValueFunctions.includes(expression["name"] as string);
    case "FunctionCall":
      return (
        expression["distinct"] === undefined &&
        Array.isArray(expression["arguments"]) &&
        expression["arguments"].length === 0 &&
        (typeof expression["schema"] === "string"
          ? extensionCalls.has(callName(expression["schema"], expression["name"] as string))
          : nonNullDefaultFunctions.includes(expression["name"] as string))
      );
    default:
      return false;
  }
};

type DefaultResolution = {
  readonly kind: SemanticColumn["default"];
  readonly usable: boolean;
};

const resolveDefault = (
  constraint: Constraint | undefined,
  column: DataType | undefined,
  domain: SemanticValueDomain | undefined,
  extensionCalls: ReadonlySet<string>,
): DefaultResolution => {
  if (constraint === undefined) {
    return { kind: known("none"), usable: false };
  }
  const expression = node(constraint.properties["expression"]);
  if (expression === undefined) {
    return { kind: unknown, usable: false };
  }
  if (
    expression._tag === "NullLiteral" ||
    (expression._tag === "CastExpression" && node(expression["expression"])?._tag === "NullLiteral")
  ) {
    return { kind: known("null"), usable: false };
  }
  return {
    kind: known("expression"),
    usable: isUsable(expression, column, domain, extensionCalls),
  };
};

const resolveComputed = (constraint: Constraint | undefined): SemanticColumn["computed"] => {
  if (constraint === undefined) {
    return known(null);
  }
  const { storage } = constraint.properties;
  return known({
    storage:
      storage === "STORED" ? known("stored") : storage === "VIRTUAL" ? known("virtual") : unknown,
  });
};

type WritePolicies = Pick<SemanticColumn, "insert" | "update">;

const rejectedWrites: WritePolicies = {
  insert: {
    allowed: known(false),
    explicitNull: known("rejected"),
    omission: known("allowed"),
  },
  update: { allowed: known(false), explicitNull: known("rejected") },
};
const byDefaultIdentityWrites: WritePolicies = {
  insert: {
    allowed: known(true),
    explicitNull: known("rejected"),
    omission: known("allowed"),
  },
  update: { allowed: known(true), explicitNull: known("rejected") },
};
const unknownWrites: WritePolicies = {
  insert: { allowed: unknown, explicitNull: unknown, omission: unknown },
  update: { allowed: unknown, explicitNull: unknown },
};

const ordinaryWrites = (notNull: boolean, { kind, usable }: DefaultResolution): WritePolicies => {
  const explicitNull = known(notNull ? ("rejected" as const) : ("accepted" as const));
  const omission: SemanticColumn["insert"]["omission"] =
    kind.status !== "known"
      ? unknown
      : !notNull || usable
        ? known("allowed")
        : kind.value === "expression"
          ? conditional(
              "Omission depends on the default expression evaluating to a non-NULL value.",
            )
          : known("required");
  return {
    insert: { allowed: known(true), explicitNull, omission },
    update: { allowed: known(true), explicitNull },
  };
};

const lastOf = (constraints: readonly Constraint[], kind: string): Constraint | undefined =>
  constraints.findLast((item) => item?.kind === kind);

const quoted = (name: unknown): string => JSON.stringify(String(name));

export interface TableColumnsResolution {
  readonly columns: readonly SemanticColumn[];
  /** Column diagnostics with their column subject: type diagnostics and conflicting generation. */
  readonly diagnostics: readonly SemanticDiagnostic[];
}

/**
 * The column facts of a structural table (ADR 0005, Decision 2). The primary key comes from the
 * resolved keys and from the column and table `PrimaryKey` constraints. `extensionCalls` is
 * `usableExtensionCalls` and `enums` is `modelEnums` of the table's model.
 */
export const resolveTableColumns = (
  table: DatabaseTable,
  keys: readonly SemanticKey[],
  extensionCalls: ReadonlySet<string> = new Set(),
  enums: readonly DatabaseEnum[] = [],
  domains: readonly DatabaseDomain[] = [],
): TableColumnsResolution => {
  const primary = new Set<string>(keys.find(({ kind }) => kind === "primary")?.columns ?? []);
  for (const item of table.constraints ?? []) {
    const columns = item?.kind === "PrimaryKey" ? item.properties["columns"] : undefined;
    if (Array.isArray(columns)) {
      for (const name of columns) {
        if (typeof name === "string") {
          primary.add(name);
        }
      }
    }
  }
  const diagnostics: SemanticDiagnostic[] = [];

  const columns = table.columns.map((column): SemanticColumn => {
    const constraints: readonly Constraint[] = Array.isArray(column.constraints)
      ? column.constraints
      : [];
    const subject = {
      identity: { key: column.key, table: table.identity },
      kind: "column",
    } as const;
    const resolution = resolveColumnType(column.dataType, enums, domains);
    for (const diagnostic of resolution.diagnostics) {
      diagnostics.push({ ...diagnostic, subjects: [subject] });
    }
    const { type } = resolution;
    const domain =
      type.declared.status === "known" ? (type.declared.value ?? undefined) : undefined;
    const dataType = modelType(column.dataType, false);

    const identity = lastOf(constraints, "Identity");
    const generated = lastOf(constraints, "Generated");
    const defaultConstraint = lastOf(constraints, "Default");
    const notNull =
      identity !== undefined ||
      primary.has(column.key) ||
      primary.has(column.name) ||
      constraints.some((item) => item?.kind === "NotNull" || item?.kind === "PrimaryKey");

    const declared = [
      ["Identity", identity],
      ["Generated", generated],
      ["Default", defaultConstraint],
    ].flatMap(([kind, item]) => (item === undefined ? [] : [kind as string]));

    const base = {
      ...(column.comment === undefined ? {} : { comment: column.comment }),
      identity: subject.identity,
      name: column.name,
      readNullable: known(!notNull),
      type,
    };

    if (declared.length > 1) {
      const schema = table.identity.schema;
      const name = `${schema === undefined ? "" : `${quoted(schema)}.`}${quoted(table.name)}.${quoted(column.name)}`;
      diagnostics.push({
        code: "postgresql.column.conflicting-generation",
        message: `Column ${name} combines ${declared.slice(0, -1).join(", ")} and ${declared.at(-1)}, which PostgreSQL rejects. Keep at most one of an identity, a generation expression and a default.`,
        severity: "error",
        subjects: [subject],
      });
      return {
        ...base,
        ...unknownWrites,
        computed: unknown,
        default: unknown,
        identityGeneration: unknown,
      };
    }

    if (identity !== undefined) {
      const always = identity.properties["generation"] === "ALWAYS";
      const byDefault = identity.properties["generation"] === "BY DEFAULT";
      return {
        ...base,
        ...(always ? rejectedWrites : byDefault ? byDefaultIdentityWrites : unknownWrites),
        computed: known(null),
        default: known("none"),
        identityGeneration: always ? known("always") : byDefault ? known("by-default") : unknown,
      };
    }

    if (generated !== undefined) {
      return {
        ...base,
        ...rejectedWrites,
        computed: resolveComputed(generated),
        default: known("none"),
        identityGeneration: known("none"),
      };
    }

    const defaultValue = resolveDefault(defaultConstraint, dataType, domain, extensionCalls);
    return {
      ...base,
      ...ordinaryWrites(notNull, defaultValue),
      computed: known(null),
      default: defaultValue.kind,
      identityGeneration: known("none"),
    };
  });

  return { columns, diagnostics };
};
