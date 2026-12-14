import { Effect } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type { Constraint, DatabaseColumn, DatabaseTable, SchemaValue } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { PartitionBound, PartitionDatum } from "../codecs/create-table/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { grammar } from "../grammar.ts";
import { checkName, namedConstraints } from "../migration/names.ts";
import { trivia } from "../tokens.ts";
import { hasOwnIndex, inheritedKind, isLeadingKind, tableConstraintModel } from "./constraints.ts";
import { dataTypeLabel } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { attachedToParent, detachedFromParent, mergedWithParents } from "./inheritance.ts";
import type { ParentName } from "./inheritance.ts";
import { partitionProblem } from "./partitioning.ts";
import type { PartitionProblem } from "./partitioning.ts";
import { inheritsOption, partitionByOption, partitionOfOption } from "./table-options.ts";

/*
 * Partitions (ADR 0056 Decisions 5.2, 5.3 and 5.7): the link of a partition to its parent and its
 * bound, the checks PostgreSQL 18 makes on a bound (`transformPartitionBound`,
 * `check_new_partition_bound`, checked natively, `tests/native/partitions.ts`) and the merge of the
 * parent's columns.
 */

/** A partition's option: the parent and the bound as the model holds them. */
export interface PartitionLink {
  readonly bound: SchemaValue;
  readonly parent: ParentName;
}

/** The link of a partition to its parent, `undefined` for a table that is not a partition. */
export const partitionLinkOf = (
  table: Pick<DatabaseTable, "options"> | undefined,
): PartitionLink | undefined => {
  const value = table?.options?.[partitionOfOption];
  return isRecord(value) &&
    typeof value["name"] === "string" &&
    typeof value["schema"] === "string" &&
    value["bound"] !== undefined
    ? { bound: value["bound"], parent: { name: value["name"], schema: value["schema"] } }
    : undefined;
};

/** The partitions among `tables` whose parent is `parent`, with their bounds. */
export const siblingsOf = (
  tables: Iterable<DatabaseTable>,
  parent: ParentName,
): readonly Sibling[] =>
  [...tables].flatMap((item) => {
    const link = partitionLinkOf(item);
    return link !== undefined && tableKey(link.parent) === tableKey(parent)
      ? [{ bound: link.bound, name: item.name }]
      : [];
  });

/** The key of the parent of a partition in the table maps. */
const parentKeyOf = (table: Pick<DatabaseTable, "options">): string | undefined => {
  const link = partitionLinkOf(table);
  return link === undefined ? undefined : tableKey(link.parent);
};

/** The direct partitions of `key`. */
export const partitionChildren = (
  relations: ReadonlyMap<string, DatabaseTable>,
  key: string,
): readonly string[] =>
  [...relations].filter(([, table]) => parentKeyOf(table) === key).map(([child]) => child);

/** The keys of every partition below `key`, recursively, nearest first. */
export const partitionKeys = (
  relations: ReadonlyMap<string, DatabaseTable>,
  key: string,
): readonly string[] => {
  const found: string[] = [];
  const queue = [key];
  while (queue.length > 0) {
    for (const child of partitionChildren(relations, queue.shift()!)) {
      if (!found.includes(child)) {
        found.push(child);
        queue.push(child);
      }
    }
  }
  return found;
};

/** `table` with the parent of its partition link rewritten to `to` when it is `from`. */
export const withRenamedPartitionParent = (
  table: DatabaseTable,
  from: string,
  to: ParentName,
): DatabaseTable => {
  const link = partitionLinkOf(table);
  return link === undefined || tableKey(link.parent) !== from
    ? table
    : {
        ...table,
        options: {
          ...table.options,
          [partitionOfOption]: { bound: link.bound, name: to.name, schema: to.schema },
        },
      };
};

// Bounds.

/** What the key of the parent says about each datum: the type kind of each key column. */
type Kind = "bool" | "int" | "other" | "text";

const integerRanges: Readonly<Record<string, readonly [bigint, bigint]>> = {
  bigint: [-(2n ** 63n), 2n ** 63n - 1n],
  integer: [-(2n ** 31n), 2n ** 31n - 1n],
  smallint: [-(2n ** 15n), 2n ** 15n - 1n],
};

/** A datum the model can compare: an integer or a boolean by order, a string by equality. */
type Datum =
  | { readonly kind: "max" | "min" | "null" }
  | { readonly kind: "number"; readonly value: bigint }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "unknown" };

const plainColumn = (term: SchemaValue): string | undefined => {
  const expression = isRecord(term) ? term["expression"] : undefined;
  return isRecord(expression) &&
    expression["_tag"] === "ColumnReference" &&
    expression["table"] === undefined &&
    typeof expression["column"] === "string"
    ? expression["column"]
    : undefined;
};

const typeOfColumn = (table: DatabaseTable, name: string | undefined): DataType | undefined =>
  name === undefined
    ? undefined
    : (table.columns.find((item) => item.name === name)?.dataType as unknown as
        | DataType
        | undefined);

const kindOf = (type: DataType | undefined): Kind => {
  if (type === undefined || type.schema !== undefined || (type.dimensions ?? 0) > 0) {
    return "other";
  }
  if (type.name in integerRanges) {
    return "int";
  }
  if (type.name === "boolean") {
    return "bool";
  }
  return type.name === "text" || type.name === "character varying" ? "text" : "other";
};

/** The partition key of a partitioned table: its strategy and, for each element, the type of its column. */
const partitionKeyTypes = (
  parent: DatabaseTable,
):
  | {
      readonly columns: readonly (string | undefined)[];
      readonly strategy: string;
      readonly types: readonly (DataType | undefined)[];
    }
  | undefined => {
  const value = parent.options?.[partitionByOption];
  if (!isRecord(value) || !Array.isArray(value["key"]) || typeof value["strategy"] !== "string") {
    return undefined;
  }
  const columns = value["key"].map((term) => plainColumn(term as SchemaValue));
  return {
    columns,
    strategy: value["strategy"],
    types: columns.map((name) => typeOfColumn(parent, name)),
  };
};

/** A value PostgreSQL stores as the printed text `text`, with what the model can compare of it. */
interface Printed {
  readonly datum: Datum;
  readonly text: string;
}

const quoted = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** An integer as `pg_get_expr` prints it: only a non-negative `integer` goes bare; the other widths and negatives are quoted. */
const integerText = (type: DataType, value: bigint): string =>
  type.name === "integer" && value >= 0n ? String(value) : quoted(String(value));

const unquoted = (text: string): string | undefined =>
  /^'(?:[^']|'')*'$/s.test(text) ? text.slice(1, -1).replaceAll("''", "'") : undefined;

/** The datum a stored text stands for, given the kind of its key column. */
const datumOf = (text: string, kind: Kind): Datum => {
  if (text === "MINVALUE") {
    return { kind: "min" };
  }
  if (text === "MAXVALUE") {
    return { kind: "max" };
  }
  if (text === "NULL") {
    return { kind: "null" };
  }
  if (kind === "int") {
    const digits = unquoted(text) ?? text;
    return /^-?[0-9]+$/.test(digits)
      ? { kind: "number", value: BigInt(digits) }
      : { kind: "unknown" };
  }
  if (kind === "bool") {
    return text === "true" || text === "false"
      ? { kind: "number", value: text === "true" ? 1n : 0n }
      : { kind: "unknown" };
  }
  if (kind === "text") {
    const value = unquoted(text);
    return value === undefined ? { kind: "unknown" } : { kind: "string", value };
  }
  return { kind: "unknown" };
};

const readColumns = (node: unknown): boolean => {
  if (Array.isArray(node)) {
    return node.some(readColumns);
  }
  return isRecord(node)
    ? node["_tag"] === "ColumnReference" || Object.values(node).some(readColumns)
    : false;
};

/** The decimal digits of a numeric literal as a scaled integer rounded half away from zero. */
const roundedInteger = (text: string): bigint | undefined => {
  const match = /^(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (match === null || (match[1] === "" && (match[2] ?? "") === "")) {
    return undefined;
  }
  const exponent = Number(match[3] ?? "0");
  if (!Number.isInteger(exponent) || Math.abs(exponent) > 1000) {
    return undefined;
  }
  const digits = `${match[1] ?? ""}${match[2] ?? ""}`;
  const shift = exponent - (match[2] ?? "").length;
  if (shift >= 0) {
    return BigInt(digits) * 10n ** BigInt(shift);
  }
  const divisor = 10n ** BigInt(-shift);
  const whole = BigInt(digits);
  const rest = whole % divisor;
  return whole / divisor + (rest * 2n >= divisor ? 1n : 0n);
};

const booleanWords: readonly (readonly [string, boolean, number])[] = [
  ["true", true, 1],
  ["false", false, 1],
  ["yes", true, 1],
  ["no", false, 1],
  ["on", true, 2],
  ["off", false, 2],
  ["1", true, 1],
  ["0", false, 1],
];

const booleanOf = (text: string): boolean | undefined => {
  const word = text.trim().toLowerCase();
  return booleanWords.find(
    ([full, , least]) =>
      word.length >= least && word.length <= full.length && full.startsWith(word),
  )?.[1];
};

/** What the type name of an error message is for a column type. */
const typeLabel = (type: DataType): string => dataTypeLabel(type);

/**
 * The stored text of a datum written as the literal `expression` for a key column of `type`, or the
 * refusal of PostgreSQL; `undefined` when the model cannot evaluate it (a call, a cast, a type it does
 * not coerce): PostgreSQL then stores the constant it computes.
 */
const coerced = (
  expression: Expression,
  type: DataType | undefined,
  column: string | undefined,
): Printed | PartitionProblem | undefined => {
  if (expression._tag === "NullLiteral") {
    return { datum: { kind: "null" }, text: "NULL" };
  }
  const kind = kindOf(type);
  if (type === undefined || kind === "other") {
    return undefined;
  }
  const signed =
    expression._tag === "UnaryExpression" && expression.operand._tag === "NumericLiteral"
      ? {
          ...expression.operand,
          value: `${expression.operator === "-" ? "-" : ""}${expression.operand.value}`,
        }
      : expression;
  const cannotCast = () =>
    partitionProblem(
      `specified value cannot be cast to type ${typeLabel(type)} for column "${column ?? ""}"`,
    );
  if (kind === "int") {
    const range = integerRanges[type.name]!;
    const outside = (value: bigint) => value < range[0] || value > range[1];
    if (signed._tag === "NumericLiteral") {
      const negative = signed.value.startsWith("-");
      const magnitude = roundedInteger(negative ? signed.value.slice(1) : signed.value);
      if (magnitude === undefined) {
        return undefined;
      }
      const value = negative ? -magnitude : magnitude;
      return outside(value)
        ? partitionProblem(`${type.name} out of range`)
        : { datum: { kind: "number", value }, text: integerText(type, value) };
    }
    if (signed._tag === "StringLiteral") {
      const text = signed.value;
      if (/^\s*[+-]?[0-9]+\s*$/.test(text)) {
        const value = BigInt(text.trim());
        return outside(value)
          ? partitionProblem(`value "${text}" is out of range for type ${typeLabel(type)}`)
          : { datum: { kind: "number", value }, text: integerText(type, value) };
      }
      return /_|^\s*[+-]?0[xXoObB]/.test(text)
        ? undefined
        : partitionProblem(`invalid input syntax for type ${typeLabel(type)}: "${text}"`);
    }
    return signed._tag === "BooleanLiteral" ? cannotCast() : undefined;
  }
  if (kind === "bool") {
    const value =
      signed._tag === "BooleanLiteral"
        ? signed.value
        : signed._tag === "StringLiteral"
          ? booleanOf(signed.value)
          : undefined;
    if (signed._tag === "StringLiteral" && value === undefined) {
      return partitionProblem(`invalid input syntax for type boolean: "${signed.value}"`);
    }
    if (signed._tag === "NumericLiteral") {
      return cannotCast();
    }
    return value === undefined
      ? undefined
      : { datum: { kind: "number", value: value ? 1n : 0n }, text: String(value) };
  }
  // text and character varying.
  const printed =
    signed._tag === "StringLiteral"
      ? signed.value
      : signed._tag === "NumericLiteral"
        ? signed.value
        : signed._tag === "BooleanLiteral"
          ? String(signed.value)
          : undefined;
  if (printed === undefined) {
    return undefined;
  }
  const limit = type.modifiers?.[0];
  if (type.name === "character varying" && limit !== undefined && [...printed].length > limit) {
    return partitionProblem(`value too long for type character varying(${limit})`);
  }
  return { datum: { kind: "string", value: printed }, text: quoted(printed) };
};

/** The canonical print of an expression, which stands for the constant PostgreSQL computes. */
const printedExpression = (expression: Expression): string => {
  const written = Effect.runSync(Effect.result(grammar.expression.encode(expression)));
  return written._tag === "Success" ? written.success : "?";
};

const boundProblem = (reason: string, code?: string) => ({
  problem: partitionProblem(reason, code),
});

/** The existing partitions of a parent, by name, with their stored bound. */
export interface Sibling {
  readonly bound: SchemaValue;
  readonly name: string;
}

/** The bound of an existing partition as a comparable list of datums, or `undefined`. */
const siblingBound = (
  bound: SchemaValue,
  kinds: readonly Kind[],
): { readonly lists: readonly (readonly Datum[])[] } | "default" | undefined => {
  if (bound === "default") {
    return "default";
  }
  if (!isRecord(bound)) {
    return undefined;
  }
  const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  if (Array.isArray(bound["in"])) {
    return { lists: [strings(bound["in"]).map((text) => datumOf(text, kinds[0] ?? "other"))] };
  }
  if (Array.isArray(bound["from"])) {
    return {
      lists: [bound["from"], bound["to"]].map((list) =>
        strings(list).map((text, at) => datumOf(text, kinds[at] ?? "other")),
      ),
    };
  }
  return undefined;
};

/** Where datums of tuples compare as PostgreSQL's range bounds do: `MINVALUE` before values before `MAXVALUE`. */
const compareTuples = (left: readonly Datum[], right: readonly Datum[]): number | undefined => {
  const rank = (datum: Datum) => (datum.kind === "min" ? -1 : datum.kind === "max" ? 1 : 0);
  for (let at = 0; at < left.length; at++) {
    const a = left[at]!;
    const b = right[at]!;
    if (rank(a) !== rank(b)) {
      return rank(a) < rank(b) ? -1 : 1;
    }
    if (rank(a) === 0) {
      if (a.kind !== "number" || b.kind !== "number") {
        return undefined;
      }
      if (a.value !== b.value) {
        return a.value < b.value ? -1 : 1;
      }
    }
  }
  return 0;
};

const sameDatum = (left: Datum, right: Datum): boolean | undefined => {
  if (left.kind === "unknown" || right.kind === "unknown") {
    return undefined;
  }
  if (left.kind === "number" && right.kind === "number") {
    return left.value === right.value;
  }
  if (left.kind === "string" && right.kind === "string") {
    return left.value === right.value;
  }
  return left.kind === right.kind;
};

/** The unsigned integer value of a hash bound text, which the model holds as a number. */
const hashOf = (bound: SchemaValue): { modulus: number; remainder: number } | undefined =>
  isRecord(bound) && typeof bound["modulus"] === "number" && typeof bound["remainder"] === "number"
    ? { modulus: bound["modulus"], remainder: bound["remainder"] }
    : undefined;

/**
 * The model of the bound `bound` of the partition `name` of `parent`, or the refusal of PostgreSQL
 * (ADR 0056 Decision 5.3). `siblings` are the partitions that exist; a bound the model cannot
 * evaluate (a call, a type it does not coerce) is stored as the print of its expression and is not
 * compared. `resolve` gives an expression its resolved calls.
 */
export const partitionBoundModel = (
  parent: DatabaseTable,
  bound: PartitionBound,
  name: string,
  siblings: readonly Sibling[],
  resolve: (expression: Expression) => Expression,
): { readonly value: SchemaValue } | { readonly problem: PartitionProblem } => {
  const key = partitionKeyTypes(parent);
  if (key === undefined) {
    return boundProblem(`"${parent.name}" is not partitioned`, "WrongObjectKind");
  }
  const { columns, strategy, types } = key;
  const kinds = types.map(kindOf);
  const wanted =
    bound._tag === "In"
      ? "list"
      : bound._tag === "Range"
        ? "range"
        : bound._tag === "Hash"
          ? "hash"
          : undefined;
  if (wanted !== undefined && wanted !== strategy) {
    return boundProblem(`invalid bound specification for a ${strategy} partition`);
  }
  if (bound._tag === "Default" && strategy === "hash") {
    return boundProblem("a hash-partitioned table may not have a default partition");
  }
  const datumText = (
    expression: Expression,
    at: number,
  ): { readonly datum: Datum; readonly text: string } | { readonly problem: PartitionProblem } => {
    if (readColumns(expression)) {
      return {
        problem: partitionProblem("cannot use column reference in partition bound expression"),
      };
    }
    const printed = coerced(expression, types[at], columns[at]);
    if (printed === undefined) {
      return { datum: { kind: "unknown" }, text: printedExpression(resolve(expression)) };
    }
    return "reason" in printed ? { problem: printed } : printed;
  };
  const read = (
    list: readonly PartitionDatum[],
  ):
    | { readonly datums: readonly Datum[]; readonly texts: readonly string[] }
    | PartitionProblem => {
    let infinite: "MAXVALUE" | "MINVALUE" | undefined;
    for (const item of list) {
      const own =
        item._tag === "MaxValue" ? "MAXVALUE" : item._tag === "MinValue" ? "MINVALUE" : undefined;
      if (infinite !== undefined && own !== infinite) {
        return partitionProblem(`every bound following ${infinite} must also be ${infinite}`);
      }
      infinite = own ?? infinite;
    }
    const datums: Datum[] = [];
    const texts: string[] = [];
    for (const [at, item] of list.entries()) {
      if (item._tag === "MaxValue" || item._tag === "MinValue") {
        datums.push({ kind: item._tag === "MaxValue" ? "max" : "min" });
        texts.push(item._tag === "MaxValue" ? "MAXVALUE" : "MINVALUE");
        continue;
      }
      const found = datumText(item, at);
      if ("problem" in found) {
        return found.problem;
      }
      if (found.datum.kind === "null") {
        return partitionProblem("cannot specify NULL in range bound");
      }
      datums.push(found.datum);
      texts.push(found.text);
    }
    return { datums, texts };
  };

  switch (bound._tag) {
    case "Default": {
      const other = siblings.find((item) => item.bound === "default");
      return other === undefined
        ? { value: "default" }
        : boundProblem(
            `partition "${name}" conflicts with existing default partition "${other.name}"`,
          );
    }
    case "Hash": {
      if (bound.modulus <= 0) {
        return boundProblem(
          "modulus for hash partition must be an integer value greater than zero",
        );
      }
      if (bound.remainder >= bound.modulus) {
        return boundProblem("remainder for hash partition must be less than modulus");
      }
      const others = siblings.flatMap((item) => {
        const hash = hashOf(item.bound);
        return hash === undefined ? [] : [{ ...hash, name: item.name }];
      });
      const moduli = [...new Set([...others.map((item) => item.modulus), bound.modulus])].toSorted(
        (a, b) => a - b,
      );
      if (moduli.some((value, at) => at > 0 && value % moduli[at - 1]! !== 0)) {
        return boundProblem(
          "every hash partition modulus must be a factor of the next larger modulus",
        );
      }
      const clash = others.find((item) =>
        item.modulus <= bound.modulus
          ? bound.remainder % item.modulus === item.remainder
          : item.remainder % bound.modulus === bound.remainder,
      );
      return clash === undefined
        ? { value: { modulus: bound.modulus, remainder: bound.remainder } }
        : boundProblem(`partition "${name}" would overlap partition "${clash.name}"`);
    }
    case "In": {
      const datums: Datum[] = [];
      const texts: string[] = [];
      for (const item of bound.values) {
        const found = datumText(item, 0);
        if ("problem" in found) {
          return found;
        }
        // PostgreSQL keeps the first of equal values.
        if (!texts.includes(found.text)) {
          datums.push(found.datum);
          texts.push(found.text);
        }
      }
      for (const other of siblings) {
        const known = siblingBound(other.bound, kinds);
        if (known === undefined || known === "default") {
          continue;
        }
        const taken = known.lists[0]!;
        if (datums.some((datum) => taken.some((item) => sameDatum(datum, item) === true))) {
          return boundProblem(`partition "${name}" would overlap partition "${other.name}"`);
        }
      }
      return { value: { in: texts } };
    }
    case "Range": {
      if (bound.from.length !== types.length) {
        return boundProblem("FROM must specify exactly one value per partitioning column");
      }
      if (bound.to.length !== types.length) {
        return boundProblem("TO must specify exactly one value per partitioning column");
      }
      const from = read(bound.from);
      if ("reason" in from) {
        return { problem: from };
      }
      const to = read(bound.to);
      if ("reason" in to) {
        return { problem: to };
      }
      const empty = compareTuples(from.datums, to.datums);
      if (empty !== undefined && empty >= 0) {
        return boundProblem(`empty range bound specified for partition "${name}"`);
      }
      for (const other of siblings) {
        const known = siblingBound(other.bound, kinds);
        if (known === undefined || known === "default" || known.lists.length !== 2) {
          continue;
        }
        const [otherFrom, otherTo] = known.lists as [readonly Datum[], readonly Datum[]];
        const before = compareTuples(from.datums, otherTo);
        const after = compareTuples(otherFrom, to.datums);
        if (before !== undefined && after !== undefined && before < 0 && after < 0) {
          return boundProblem(`partition "${name}" would overlap partition "${other.name}"`);
        }
      }
      return { value: { from: from.texts, to: to.texts } };
    }
    default:
      return boundProblem("unknown partition bound");
  }
};

// Merge.

/** Removes `local` from a `CHECK` entry: a partition's merged `CHECK` is not its own (checked natively). */
const notLocalCheck = (item: Constraint): Constraint => {
  if (item.kind !== "Check" || item.properties["local"] === undefined) {
    return item;
  }
  const { local: _local, ...rest } = item.properties;
  return { ...item, properties: rest };
};

/**
 * `column` as a partition holds it: no `local` on its `Inherited` entry or on a merged `CHECK`, and, with
 * `notNull`, none on its `NOT NULL` (after `ATTACH`; `PARTITION OF` keeps the one a partition declares).
 */
const partitionColumn = (column: DatabaseColumn, notNull: boolean): DatabaseColumn => ({
  ...column,
  constraints: column.constraints.map((item) => {
    if (
      item.kind === inheritedKind ||
      (notNull && item.kind === "NotNull" && typeof item.properties["inherited"] === "number")
    ) {
      const { local: _local, ...rest } = item.properties;
      return { ...item, properties: rest };
    }
    return notLocalCheck(item);
  }),
});

/**
 * The model of a new partition `own` (its own columns and constraints, from the element list) with
 * the columns of `parent`, in the parent's order: the marks of PostgreSQL 18, which sets
 * `attislocal` false on every column of a partition and `conislocal` false on a merged `CHECK`.
 */
export const mergedWithPartitionParent = (
  own: DatabaseTable,
  parent: DatabaseTable,
  link: PartitionLink,
):
  | { readonly table: DatabaseTable }
  | { readonly problem: { code: string; column?: string; reason: string } } => {
  const merged = mergedWithParents(own, [parent]);
  if ("problem" in merged) {
    return merged;
  }
  const { [inheritsOption]: _parents, ...options } = merged.table.options ?? {};
  return {
    table: {
      ...merged.table,
      columns: merged.table.columns.map((column) => partitionColumn(column, false)),
      constraints: merged.table.constraints.map(notLocalCheck),
      options: {
        ...options,
        [partitionOfOption]: {
          bound: link.bound,
          name: link.parent.name,
          schema: link.parent.schema,
        },
      },
    },
  };
};

// Write-back.

/** Whether a constraint is inherited only: the parent gives it and the partition does not declare it. */
const inheritedOnly = (item: Constraint): boolean =>
  typeof item.properties["inherited"] === "number" &&
  item.properties["inherited"] > 0 &&
  item.properties["local"] !== true;

const withoutMarks = (item: Constraint): Constraint => {
  const { inherited: _inherited, local: _local, ...rest } = item.properties;
  return { ...item, properties: rest };
};

/**
 * `table`, a partition, as `CREATE TABLE … PARTITION OF` declares it (ADR 0056 Decision 5.7): only
 * the columns that carry something of the partition's own (a default, a generation, a `NOT NULL` or
 * `CHECK` it declares) and its own table constraints. What the parent gives alone is left out, so
 * is the order of the columns, which is the parent's. A default or generation equal to the
 * parent's (when `parent` is given) is the parent's too.
 */
export const partitionDeclaredPart = (
  table: DatabaseTable,
  parent?: DatabaseTable,
): DatabaseTable => {
  const own = (items: readonly Constraint[]) =>
    items.filter((item) => !inheritedOnly(item)).map(withoutMarks);
  return {
    ...table,
    columns: (table.columns ?? []).flatMap((column) => {
      const given = parent?.columns.find((item) => item.name === column.name);
      // A default or a generation equal to the parent's is the parent's.
      const copied = (item: Constraint) =>
        (item.kind === "Default" || item.kind === "Generated") &&
        given?.constraints.some(
          (other) =>
            other.kind === item.kind &&
            JSON.stringify(other.properties) === JSON.stringify(item.properties),
        ) === true;
      const kept = own(
        (column.constraints ?? []).filter((item) => !isLeadingKind(item.kind) && !copied(item)),
      );
      return kept.length === 0 ? [] : [{ ...column, constraints: kept }];
    }),
    constraints: own(table.constraints ?? []),
  };
};

/** The `PARTITION OF` clause of a partition's option: the parent and the bound as written. */
export const partitionOfSyntax = (
  label: string,
  link: PartitionLink | undefined,
): Effect.Effect<{ readonly bound: PartitionBound; readonly parent: ParentName }, EncodeError> =>
  Effect.gen(function* () {
    const bad = () =>
      Effect.fail(
        new EncodeError({ message: `${label} has a malformed ${partitionOfOption} option` }),
      );
    if (link === undefined) {
      return yield* bad();
    }
    const datum = (text: unknown): Effect.Effect<PartitionDatum, EncodeError> => {
      if (text === "MINVALUE") {
        return Effect.succeed({ _tag: "MinValue" });
      }
      if (text === "MAXVALUE") {
        return Effect.succeed({ _tag: "MaxValue" });
      }
      if (typeof text !== "string") {
        return bad();
      }
      const parsed = Effect.runSync(
        Effect.result(document(grammar.expression, trivia).decode(text)),
      );
      return parsed._tag === "Success" ? Effect.succeed(parsed.success) : bad();
    };
    const { bound } = link;
    if (bound === "default") {
      return { bound: { _tag: "Default" as const }, parent: link.parent };
    }
    if (!isRecord(bound)) {
      return yield* bad();
    }
    if (Array.isArray(bound["in"])) {
      const values = yield* Effect.forEach(bound["in"], datum);
      return {
        bound: { _tag: "In" as const, values: values as readonly Expression[] },
        parent: link.parent,
      };
    }
    if (Array.isArray(bound["from"]) && Array.isArray(bound["to"])) {
      return {
        bound: {
          _tag: "Range" as const,
          from: yield* Effect.forEach(bound["from"], datum),
          to: yield* Effect.forEach(bound["to"], datum),
        },
        parent: link.parent,
      };
    }
    if (typeof bound["modulus"] === "number" && typeof bound["remainder"] === "number") {
      return {
        bound: { _tag: "Hash" as const, modulus: bound["modulus"], remainder: bound["remainder"] },
        parent: link.parent,
      };
    }
    return yield* bad();
  });

// ATTACH and DETACH (ADR 0056 Decisions 5.2 and 5.6, PGT-08-4).

/** Why PostgreSQL refuses an `ATTACH` or `DETACH`, as the other refusals of this file. */
type Problem = { readonly code: string; readonly column?: string; readonly reason: string };

/**
 * `table`, an existing table, after `ATTACH PARTITION` to `parent` with `link`, in the order
 * PostgreSQL checks it (`ATExecAttachPartition`, checked natively): an identity column, a column
 * the parent lacks, then the merge of `CreateInheritance` (the parent's columns and constraints
 * must be there as they are). The marks are those of a partition: every column `Inherited` with
 * count 1 and none local, the parent's `CHECK` and `NOT NULL` with `inherited: 1`. `bound` checks the
 * bound and gives what the table holds of it, between the two.
 */
export const attachedAsPartition = (
  table: DatabaseTable,
  parent: DatabaseTable,
  parentName: ParentName,
  bound: () => { readonly value: SchemaValue } | { readonly problem: PartitionProblem },
): { readonly table: DatabaseTable } | { readonly problem: Problem } => {
  const refuse = (reason: string, column?: string) => ({
    problem: { code: "IncompatibleChange", ...(column === undefined ? {} : { column }), reason },
  });
  const identity = table.columns.find((column) =>
    column.constraints.some((item) => item.kind === "Identity"),
  );
  if (identity !== undefined) {
    return refuse(
      `table ${JSON.stringify(table.name)} being attached contains an identity column ${JSON.stringify(identity.name)}`,
      identity.name,
    );
  }
  const extra = table.columns.find(
    (column) => !parent.columns.some((item) => item.name === column.name),
  );
  if (extra !== undefined) {
    return refuse(
      `table ${JSON.stringify(table.name)} contains column ${JSON.stringify(extra.name)} not found in parent ${JSON.stringify(parent.name)}`,
      extra.name,
    );
  }
  const found = bound();
  if ("problem" in found) {
    return found;
  }
  const link: PartitionLink = { bound: found.value, parent: parentName };
  const own = new Set(
    namedConstraints(table).flatMap((item) =>
      item.kind === "Check" && item.constraint?.properties["noInherit"] === true ? [item.name] : [],
    ),
  );
  const clash = namedConstraints(parent).find(
    (item) =>
      item.kind === "Check" &&
      item.constraint?.properties["noInherit"] !== true &&
      own.has(item.name),
  );
  const attached = attachedToParent(table, parent);
  if ("problem" in attached) {
    // A `NO INHERIT` check of the parent's name is found before the parent's checks are compared.
    return clash !== undefined && attached.problem.reason.startsWith("child table")
      ? {
          problem: {
            code: "IncompatibleChange",
            reason: `constraint ${JSON.stringify(clash.name)} conflicts with non-inherited constraint on child table ${JSON.stringify(table.name)}`,
          },
        }
      : attached;
  }
  if (clash !== undefined) {
    return {
      problem: {
        code: "IncompatibleChange",
        reason: `constraint ${JSON.stringify(clash.name)} conflicts with non-inherited constraint on child table ${JSON.stringify(table.name)}`,
      },
    };
  }
  const { [inheritsOption]: _parents, ...options } = attached.table.options ?? {};
  return {
    table: {
      ...attached.table,
      columns: attached.table.columns.map((column) => partitionColumn(column, true)),
      constraints: attached.table.constraints.map(notLocalCheck),
      options: {
        ...options,
        [partitionOfOption]: {
          bound: link.bound,
          name: link.parent.name,
          schema: link.parent.schema,
        },
      },
    },
  };
};

/**
 * `table` after `DETACH PARTITION`: the columns and constraints that the parent gave become the
 * table's own, as `NO INHERIT` does, and the link is gone.
 */
export const detachedPartition = (table: DatabaseTable, parent: DatabaseTable): DatabaseTable => {
  const detached = detachedFromParent(table, parent);
  const { [partitionOfOption]: _link, ...options } = detached.options ?? {};
  // PostgreSQL keeps the clones of the parent's keys (checked natively) and makes them the table's own.
  const released = (item: Constraint): Constraint =>
    hasOwnIndex(item.kind) && typeof item.properties["inherited"] === "number"
      ? withoutMarks(item)
      : item;
  return { ...detached, constraints: detached.constraints.map(released), options };
};

// The `CHECK` of a concurrent detach.

/** A datum of a stored bound as an expression text: the constant PostgreSQL prints for the key's type. */
const constantText = (stored: string, type: DataType | undefined): string =>
  stored.startsWith("'") && type !== undefined && type.schema === undefined
    ? `${stored}::${type.name}`
    : stored;

/** An array element as `array_out` writes it. */
const arrayElement = (text: string): string =>
  text === "" || /^null$/i.test(text) || /[\s{}",\\]/.test(text)
    ? `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
    : text;

/** The conjuncts of the partition constraint of one level: the table's own bound over its parent's key. */
const levelQual = (parent: DatabaseTable, bound: SchemaValue): readonly string[] => {
  const key = partitionKeyTypes(parent);
  const terms = (parent.options?.[partitionByOption] as { key?: unknown } | undefined)?.key;
  if (key === undefined || !Array.isArray(terms) || bound === "default" || !isRecord(bound)) {
    return [];
  }
  const keys = terms.map((term) => {
    const expression = isRecord(term) ? (term["expression"] as Expression) : undefined;
    return expression === undefined ? "NULL" : `(${printedExpression(expression)})`;
  });
  const types = key.types;
  const constant = (at: number, stored: string) => constantText(stored, types[at]);
  if (Array.isArray(bound["in"])) {
    const stored = bound["in"] as readonly string[];
    const hasNull = stored.includes("NULL");
    const values = stored.filter((item) => item !== "NULL");
    const type = types[0];
    const test =
      values.length === 0
        ? undefined
        : values.length === 1
          ? kindOf(type) === "bool"
            ? values[0] === "true"
              ? keys[0]!
              : `NOT ${keys[0]!}`
            : `${keys[0]!} = ${constant(0, values[0]!)}`
          : `${keys[0]!} = ANY ('{${values
              .map((item) => arrayElement(unquoted(item) ?? item))
              .join(",")
              .replaceAll("'", "''")}}'::${type === undefined ? "text" : type.name}[])`;
    return test === undefined
      ? [`${keys[0]!} IS NULL`]
      : hasNull
        ? [`((${keys[0]!} IS NULL) OR (${test}))`]
        : [`${keys[0]!} IS NOT NULL`, `(${test})`];
  }
  if (Array.isArray(bound["from"]) && Array.isArray(bound["to"])) {
    const lower = bound["from"] as readonly string[];
    const upper = bound["to"] as readonly string[];
    const atoms = keys.map((item) => `${item} IS NOT NULL`);
    let at = 0;
    while (
      at < lower.length &&
      lower[at] === upper[at] &&
      lower[at] !== "MINVALUE" &&
      lower[at] !== "MAXVALUE"
    ) {
      atoms.push(`${keys[at]!} = ${constant(at, lower[at]!)}`);
      at += 1;
    }
    /** The arms of one side: each compares one column after the equal ones before it. */
    const arms = (datums: readonly string[], lowerSide: boolean) => {
      const found: string[][] = [];
      for (let column = at; column < datums.length; column += 1) {
        const datum = datums[column]!;
        if (datum === "MINVALUE" || datum === "MAXVALUE") {
          break;
        }
        const next = datums[column + 1];
        const inclusive = lowerSide
          ? column === datums.length - 1 || next === "MINVALUE"
          : next === "MAXVALUE";
        const prefix = Array.from(
          { length: column - at },
          (_, offset) => `${keys[at + offset]!} = ${constant(at + offset, datums[at + offset]!)}`,
        );
        found.push([
          ...prefix,
          `${keys[column]!} ${lowerSide ? (inclusive ? ">=" : ">") : inclusive ? "<=" : "<"} ${constant(column, datum)}`,
        ]);
      }
      return found;
    };
    for (const side of [arms(lower, true), arms(upper, false)]) {
      if (side.length === 1) {
        atoms.push(...side[0]!);
      } else if (side.length > 1) {
        atoms.push(`(${side.map((arm) => `(${arm.join(" AND ")})`).join(" OR ")})`);
      }
    }
    return atoms;
  }
  return [];
};

/** The partition constraint of `table`: the quals of its ancestors, then its own. */
const partitionQual = (
  relations: ReadonlyMap<string, DatabaseTable>,
  table: DatabaseTable,
): readonly string[] => {
  const link = partitionLinkOf(table);
  const parent = link === undefined ? undefined : relations.get(tableKey(link.parent));
  return link === undefined || parent === undefined
    ? []
    : [...partitionQual(relations, parent), ...levelQual(parent, link.bound)];
};

/**
 * `table` with the `CHECK` that `DETACH PARTITION … CONCURRENTLY` (and `FINALIZE`) leaves on it:
 * the partition constraint of the partition, named as PostgreSQL names it (`ChooseConstraintName`),
 * as checked natively. A hash partition, which `satisfies_hash_partition` constrains, gets none.
 */
export const withDetachedCheck = (
  relations: ReadonlyMap<string, DatabaseTable>,
  table: DatabaseTable,
): DatabaseTable => {
  const atoms = partitionQual(relations, table);
  if (atoms.length === 0) {
    return table;
  }
  const parsed = Effect.runSync(
    Effect.result(document(grammar.expression, trivia).decode(atoms.join(" AND "))),
  );
  if (parsed._tag !== "Success") {
    return table;
  }
  const check = tableConstraintModel({ _tag: "Check", expression: parsed.success });
  // PostgreSQL adds nothing when the table's constraints imply the partition constraint; the model
  // knows the equal one only (a left-over of an earlier detach).
  const wanted = JSON.stringify(check.properties["expression"]);
  if (
    namedConstraints(table).some(
      (item) =>
        item.kind === "Check" &&
        JSON.stringify(item.constraint?.properties["expression"]) === wanted,
    )
  ) {
    return table;
  }
  const base = checkName(table.name, check.properties["expression"]);
  const taken = new Set(namedConstraints(table).map((item) => item.name));
  let name = base;
  for (let counter = 1; taken.has(name); counter += 1) {
    name = `${base}${counter}`;
  }
  return {
    ...table,
    constraints: [
      ...table.constraints,
      name === base ? check : { ...check, properties: { ...check.properties, name } },
    ],
  };
};
