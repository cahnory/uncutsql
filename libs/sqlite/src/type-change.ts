import type {
  DatabaseColumn,
  SchemaValue,
  TypeChange,
  TypeChangeClassification,
  TypeChangeLiteral,
  TypeChangeSupport,
} from "@uncutsql/core";

import type { Expression } from "./codecs/expression/types.ts";
import { foldIdentifier } from "./schema-identity.ts";
import { syntaxValue } from "./schema-value.ts";
import {
  columnAffinity,
  normalizedDeclaration,
  resolveColumnType,
} from "./semantic-column-type.ts";
import { resolveTableColumns } from "./semantic-columns.ts";
import { resolveTableKeys } from "./semantic-keys.ts";
import { virtualTableSupport } from "./virtual-changes.ts";

type Side = TypeChange["before"];
/** What of a column and its table decides what the column stores. */
export interface Declaration {
  readonly column: Pick<DatabaseColumn, "dataType">;
  readonly table: Pick<Side["table"], "options">;
}
export type Affinity = ReturnType<typeof columnAffinity> | "any";
type Storage = "integer" | "real" | "text" | "binary";
type Source = Storage | "all";

const generated = (column: DatabaseColumn) =>
  column.constraints.some(({ kind }) => kind === "Generated");
export const strict = ({ table }: Declaration) => table.options["sqlite:STRICT"] === true;
const strictType = ({ column, table }: Declaration): Storage | "any" | undefined => {
  const { declared, enforcement } = resolveColumnType(column, table.options);
  if (declared.status !== "known" || enforcement.status !== "known") {
    return undefined;
  }
  switch (declared.value?.kind) {
    case "integer":
    case "real":
    case "text":
    case "binary":
      return declared.value.kind;
    case undefined:
      return "any";
    default:
      return undefined;
  }
};
export const declaration = ({ column }: Declaration) =>
  typeof column.dataType === "string" ? column.dataType : null;

export const affinity = (side: Declaration): Affinity =>
  strict(side) && strictType(side) === "any" ? "any" : columnAffinity(declaration(side));

const sourceDomain = (side: Side): Source => {
  if (!strict(side) || generated(side.column)) {
    return "all";
  }
  const type = strictType(side);
  return type === undefined || type === "any" ? "all" : type;
};

// Declarations are case-insensitive. Under the same declaration, a copy still converts when the
// destination applies an affinity the source did not: STRICT ANY stores values as given, while the
// same declaration in an ordinary table has NUMERIC affinity. Copying into STRICT ANY changes
// nothing, so that direction does not convert.
const sameDeclaration = ({ after, before }: TypeChange) =>
  normalizedDeclaration(declaration(before)) === normalizedDeclaration(declaration(after));

const converts = (change: TypeChange) =>
  !generated(change.after.column) &&
  (!sameDeclaration(change) ||
    (affinity(change.after) !== "any" && affinity(change.before) !== affinity(change.after)));

export const unsupportedTypeChange = (change: TypeChange): string | undefined => {
  if (!converts(change) || affinity(change.after) !== "text") {
    return undefined;
  }
  const source = sourceDomain(change.before);
  return source === "all" || source === "binary"
    ? "No reliable convertibility predicate for BLOB values converted to TEXT (ADR 0042)."
    : undefined;
};

const classifications = {
  all: {
    any: "both",
    blob: "may_lose",
    integer: "both",
    numeric: "both",
    real: "both",
    text: "both",
  },
  binary: {
    any: "both",
    blob: "lossless",
    integer: "both",
    numeric: "both",
    real: "both",
    text: "may_fail",
  },
  integer: {
    any: "lossless",
    blob: "lossless",
    integer: "lossless",
    numeric: "lossless",
    real: "may_lose",
    text: "lossless",
  },
  real: {
    any: "lossless",
    blob: "may_lose",
    integer: "may_lose",
    numeric: "lossless",
    real: "lossless",
    text: "may_lose",
  },
  text: {
    any: "both",
    blob: "lossless",
    integer: "both",
    numeric: "both",
    real: "both",
    text: "lossless",
  },
} as const satisfies Record<Source, Record<Affinity, TypeChangeClassification>>;

const displayTypes: TypeChangeSupport["displayTypes"] = (change) => {
  const mode = (side: Side) =>
    sameDeclaration(change) && strict(change.before) !== strict(change.after)
      ? ` in ${strict(side) ? "a STRICT" : "an ordinary"} table`
      : "";
  return {
    source: `${declaration(change.before) ?? "no type"}${mode(change.before)}`,
    target: `${declaration(change.after) ?? "no type"}${mode(change.after)}`,
  };
};

export const conversionDomain = ({ after, before }: TypeChange) => ({
  source: sourceDomain(before),
  target: affinity(after),
});

export const conversionCast = (value: string, target: Affinity) => {
  const cast = `CAST(${value} AS ${target.toUpperCase()})`;
  if (target !== "numeric") {
    return cast;
  }
  // Match NUMERIC affinity's stored representation (ADR 0042, P2).
  const integer = `CAST(${cast} AS INTEGER)`;
  return `CASE WHEN typeof(${cast}) = 'real' AND +${cast} > -9223372036854775808 AND +${cast} < 9223372036854775807 AND ${integer} = +${cast} THEN ${integer} ELSE ${cast} END`;
};

export const convertible = (
  value: string,
  { source, target }: ReturnType<typeof conversionDomain>,
) => {
  if (target === "blob" || target === "text" || source === "integer" || source === "real") {
    return "1";
  }
  const text = `CAST(${value} AS TEXT)`;
  let spelling = `CAST(${value} AS NUMERIC) = ${text}`;
  if (target === "integer") {
    const trimmed = `trim(${text}, char(9, 10, 11, 12, 13, 32))`;
    const digits = `(CASE WHEN substr(${trimmed}, 1, 1) IN ('+', '-') THEN substr(${trimmed}, 2) ELSE ${trimmed} END)`;
    spelling = `${digits} <> '' AND ${digits} NOT GLOB '*[^0-9]*'`;
  }
  const complete = `instr(${text}, char(0)) = 0 AND ${spelling}`;
  const branches = [
    ...(source !== "binary" ? [`WHEN 'text' THEN ${complete}`] : []),
    ...(source !== "text"
      ? [`WHEN 'blob' THEN CAST(${text} AS BLOB) = +${value} AND ${complete}`]
      : []),
  ];
  return `CASE typeof(${value}) ${branches.join(" ")} ELSE 1 END`;
};

// Compare a validated decimal spelling with the exact value of an INTEGER or REAL.
// The recursive terms scale the REAL to an integer, then multiply its decimal digits
// in 15-digit chunks. A chunk times five plus carry fits in a SQLite INTEGER.
const exactDecimal = (numeric: string, spelling: string) => `(
  WITH RECURSIVE
  inputs(n, spelling) AS (
    SELECT ${numeric}, lower(trim(${spelling}, char(9, 10, 11, 12, 13, 32)))
  ),
  unsigned(n, negative, body) AS (
    SELECT n, substr(spelling, 1, 1) = '-',
      CASE WHEN substr(spelling, 1, 1) IN ('+', '-') THEN substr(spelling, 2) ELSE spelling END
    FROM inputs
  ),
  exponent(n, negative, body, marker) AS (
    SELECT n, negative, body, instr(body, 'e') FROM unsigned
  ),
  mantissa(n, negative, whole, power) AS (
    SELECT n, negative,
      CASE WHEN marker = 0 THEN body ELSE substr(body, 1, marker - 1) END,
      CASE WHEN marker = 0 THEN 0 ELSE CAST(substr(body, marker + 1) AS INTEGER) END
    FROM exponent
  ),
  spelled(n, negative, digits, scale) AS (
    SELECT n, negative, ltrim(replace(whole, '.', ''), '0'),
      CASE WHEN instr(whole, '.') = 0 THEN 0 ELSE length(whole) - instr(whole, '.') END - power
    FROM mantissa
  ),
  binary(magnitude, power) AS (
    SELECT abs(n), 0 FROM spelled
      WHERE typeof(n) = 'real' AND +n <> 0 AND +n < 1e999 AND +n > -1e999
    UNION ALL
    SELECT magnitude * 0.5, power + 1 FROM binary WHERE magnitude >= 9007199254740992.0
    UNION ALL
    SELECT magnitude * 2.0, power - 1 FROM binary
      WHERE magnitude < 9007199254740992.0 AND +magnitude <> CAST(magnitude AS INTEGER)
  ),
  significand(digits, power) AS (
    SELECT CAST(CAST(magnitude AS INTEGER) AS TEXT), power FROM binary
      WHERE magnitude < 9007199254740992.0 AND +magnitude = CAST(magnitude AS INTEGER)
    UNION ALL
    SELECT ltrim(CAST(n AS TEXT), '-'), 0 FROM spelled WHERE typeof(n) = 'integer'
  ),
  product(digits, factor, remaining, scale, offset, carry, tail) AS (
    SELECT digits, CASE WHEN power < 0 THEN 5 ELSE 2 END, abs(power), max(0, -power),
      length(digits), 0, '' FROM significand
    UNION ALL
    SELECT digits, factor, remaining, scale, max(0, offset - 15),
      (factor * CAST(substr(digits, max(1, offset - 14), min(15, offset)) AS INTEGER) + carry) / 1000000000000000,
      printf('%015lld', (factor * CAST(substr(digits, max(1, offset - 14), min(15, offset)) AS INTEGER) + carry) % 1000000000000000) || tail
    FROM product WHERE remaining > 0 AND offset > 0
    UNION ALL
    SELECT ltrim(CAST(carry AS TEXT) || tail, '0'), factor, remaining - 1, scale,
      length(ltrim(CAST(carry AS TEXT) || tail, '0')), 0, ''
    FROM product WHERE remaining > 0 AND offset = 0
  )
  SELECT CASE WHEN digits = '' THEN +n = 0
    ELSE negative = (+n < 0) AND EXISTS (
      SELECT 1 FROM product AS exact WHERE remaining = 0
        AND CAST(rtrim(spelled.digits, '0') AS BLOB) = CAST(rtrim(exact.digits, '0') AS BLOB)
        AND spelled.scale - (length(spelled.digits) - length(rtrim(spelled.digits, '0')))
          = exact.scale - (length(exact.digits) - length(rtrim(exact.digits, '0')))
    ) END
  FROM spelled
)`;

export const lossy = (
  value: string,
  cast: string,
  { source, target }: ReturnType<typeof conversionDomain>,
) => {
  const numeric = target !== "text" && target !== "blob";
  const classes = target === "numeric" || target === "any" ? "'integer', 'real'" : `'${target}'`;
  // Every comparison uses the uncoerced values or the spelling's bytes.
  const same = `+${cast} = +${value}`;
  const integer = `CAST(${cast} AS INTEGER) = +${value}`;
  const real = `CAST(${cast} AS REAL) = +${value}`;
  const spelling = `CAST(${cast} AS TEXT)`;
  const bytes = `CAST(${spelling} AS BLOB) = CAST(${value} AS BLOB)`;
  const exact = (check: string, number: string, decimal: string) =>
    `CASE WHEN ${check} THEN ${exactDecimal(number, decimal)} ELSE 0 END`;
  const tests = {
    binary: numeric
      ? exact(`CAST(${cast} AS BLOB) = +${value}`, cast, `CAST(${value} AS TEXT)`)
      : undefined,
    integer: target === "real" ? `${integer} AND ${same}` : undefined,
    real:
      target === "integer"
        ? `${real} AND ${same}`
        : numeric
          ? undefined
          : exact(real, value, spelling),
    text: numeric ? exact(bytes, cast, value) : undefined,
  } satisfies Record<Storage, string | undefined>;
  const branches = Object.entries(tests).flatMap(([storage, test]) =>
    test && (source === "all" || source === storage)
      ? [`WHEN '${storage === "binary" ? "blob" : storage}' THEN NOT (${test})`]
      : [],
  );
  const wrongClass = `typeof(${cast}) NOT IN (${classes})`;
  return branches.length
    ? `CASE WHEN ${wrongClass} THEN 1 ELSE CASE typeof(${value}) ${branches.join(" ")} ELSE 0 END END`
    : wrongClass;
};

type Numeric = number | bigint;
export type CheckValue = Numeric | string | Uint8Array | null;
type Truth = 0 | 1 | null;
type Operand = { readonly column?: true; readonly value: CheckValue };

const minInteger = -(2n ** 63n);
const maxInteger = 2n ** 63n - 1n;
const inIntegerRange = (value: bigint) => value >= minInteger && value <= maxInteger;
const isNumeric = (value: CheckValue): value is Numeric =>
  typeof value === "number" || typeof value === "bigint";
const decimalPrefix = /^[\t\n\v\f\r ]*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/;

const decimal = (spelling: string): Numeric => {
  if (/^[+-]?\d+$/.test(spelling)) {
    const integer = BigInt(spelling);
    if (inIntegerRange(integer)) {
      return integer;
    }
  }
  return Number(spelling);
};

export const numericAffinity = (value: NonNullable<CheckValue>): NonNullable<CheckValue> => {
  if (typeof value !== "string") {
    return value;
  }
  const prefix = decimalPrefix.exec(value)?.[0];
  return prefix !== undefined && /^[\t\n\v\f\r ]*$/.test(value.slice(prefix.length))
    ? decimal(prefix.trim())
    : value;
};

const textTruth = (value: string): Truth =>
  Number(decimalPrefix.exec(value)?.[0] ?? 0) === 0 ? 0 : 1;
const truth = (value: CheckValue): Truth | undefined => {
  if (value === null) {
    return null;
  }
  if (isNumeric(value)) {
    return value === 0 || value === 0n ? 0 : 1;
  }
  if (typeof value === "string") {
    return textTruth(value);
  }
  // SQLite coerces a BLOB to a number through text in the database encoding.
  const [utf8, le, be] = ["utf-8", "utf-16le", "utf-16be"].map((encoding) =>
    textTruth(new TextDecoder(encoding, { ignoreBOM: true }).decode(value)),
  );
  return utf8 === le && utf8 === be ? utf8 : undefined;
};
const not = (value: Truth): Truth => (value === null ? null : value === 0 ? 1 : 0);
const and = (left: Truth, right: Truth): Truth =>
  left === 0 || right === 0 ? 0 : left === null || right === null ? null : 1;
const or = (left: Truth, right: Truth): Truth =>
  left === 1 || right === 1 ? 1 : left === null || right === null ? null : 0;
const compareNumeric = (left: Numeric, right: Numeric) =>
  left < right ? -1 : left > right ? 1 : 0;
const bytesOrder = (left: Uint8Array, right: Uint8Array) => {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const comparison = compareNumeric(left[index]!, right[index]!);
    if (comparison) {
      return comparison;
    }
  }
  return compareNumeric(left.length, right.length);
};
const storageOrder = (value: NonNullable<CheckValue>) =>
  isNumeric(value) ? 0 : typeof value === "string" ? 1 : 2;
const wellFormed = (value: string) => !/[\uD800-\uDFFF]/u.test(value);

const comparisons = {
  "!=": (value: number) => value !== 0,
  "<": (value: number) => value < 0,
  "<=": (value: number) => value <= 0,
  "=": (value: number) => value === 0,
  ">": (value: number) => value > 0,
  ">=": (value: number) => value >= 0,
  IS: (value: number) => value === 0,
  "IS NOT": (value: number) => value !== 0,
};
type Comparison = keyof typeof comparisons;

const textOrder = (left: string, right: string, collation: string, equality: boolean) => {
  if (!wellFormed(left) || !wellFormed(right)) {
    return undefined;
  }
  if (collation === "nocase") {
    if (left.includes("\0") || right.includes("\0")) {
      return undefined;
    }
    return textOrder(foldIdentifier(left), foldIdentifier(right), "binary", equality);
  }
  if (collation === "rtrim") {
    return textOrder(
      left.replace(/ +(?![\s\S])/, ""),
      right.replace(/ +(?![\s\S])/, ""),
      "binary",
      equality,
    );
  }
  if (collation !== "binary") {
    return undefined;
  }
  if (left === right || equality) {
    return left === right ? 0 : 1;
  }
  const encoder = new TextEncoder();
  const utf8 = bytesOrder(encoder.encode(left), encoder.encode(right));
  // BINARY ordering depends on database encoding. It is reproducible only when
  // the byte order agrees for UTF-8, UTF-16LE and UTF-16BE.
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const l = left.charCodeAt(index);
    const r = right.charCodeAt(index);
    if (l !== r) {
      const littleEndian = compareNumeric(l & 255, r & 255) || compareNumeric(l >> 8, r >> 8);
      return utf8 === littleEndian && utf8 === compareNumeric(l, r) ? utf8 : undefined;
    }
  }
  return utf8;
};

const comparisonOrder = (
  left: NonNullable<CheckValue>,
  right: NonNullable<CheckValue>,
  collation: string,
  equality: boolean,
) => {
  if (isNumeric(left) && isNumeric(right)) {
    return compareNumeric(left, right);
  }
  if (typeof left === "string" && typeof right === "string") {
    return textOrder(left, right, collation, equality);
  }
  if (left instanceof Uint8Array && right instanceof Uint8Array) {
    return bytesOrder(left, right);
  }
  return compareNumeric(storageOrder(left), storageOrder(right));
};

const sqlNumber = (spelling: string, negative = false): Operand | undefined => {
  const clean = spelling.replaceAll("_", "");
  if (/^0x/i.test(clean)) {
    const integer = BigInt.asIntN(64, BigInt(clean));
    if (negative && integer === minInteger) {
      return undefined;
    }
    return { value: negative ? -integer : integer };
  }
  return { value: decimal(negative ? `-${clean}` : clean) };
};

/** The value a literal states; `undefined` for any other expression. */
export const literalConstant = (
  expression: Expression,
): { readonly value: CheckValue } | undefined => {
  switch (expression._tag) {
    case "NullLiteral":
      return { value: null };
    case "StringLiteral":
      return { value: expression.value };
    case "NumericLiteral":
      return sqlNumber(expression.value);
    case "BlobLiteral":
      return {
        value: Uint8Array.from(expression.value.match(/../g) ?? [], (byte) => parseInt(byte, 16)),
      };
    case "KeywordLiteral":
      return expression.value === "TRUE" || expression.value === "FALSE"
        ? { value: expression.value === "TRUE" ? 1n : 0n }
        : undefined;
    case "UnaryExpression":
      return (expression.operator === "-" || expression.operator === "+") &&
        expression.operand._tag === "NumericLiteral"
        ? sqlNumber(expression.operand.value, expression.operator === "-")
        : undefined;
    default:
      return undefined;
  }
};

/** Evaluates only CHECK expressions whose SQLite result can be reproduced locally. */
const checkEvaluator = (target: Side, targetAffinity: Affinity, literal: CheckValue) => {
  const column: Operand = { column: true, value: literal };
  const collation = target.column.constraints.findLast(({ kind }) => kind === "Collate")?.properties
    .collation;
  const targetCollation = typeof collation === "string" ? foldIdentifier(collation) : "binary";
  const compare = (operator: Comparison, left: Operand, right: Operand): Truth | undefined => {
    let a = left.value;
    let b = right.value;
    if (a === null || b === null) {
      if (operator === "IS" || operator === "IS NOT") {
        return (a === b) === (operator === "IS") ? 1 : 0;
      }
      return null;
    }
    if (targetAffinity === "integer" || targetAffinity === "real" || targetAffinity === "numeric") {
      if (left.column && !right.column) {
        b = numericAffinity(b);
      } else if (right.column && !left.column) {
        a = numericAffinity(a);
      }
    }
    const result = comparisonOrder(
      a,
      b,
      left.column || right.column ? targetCollation : "binary",
      operator === "=" || operator === "!=" || operator === "IS" || operator === "IS NOT",
    );
    return result === undefined ? undefined : comparisons[operator](result) ? 1 : 0;
  };
  const reference = (parts: readonly string[]): Operand | undefined => {
    const [key, table, schema] = parts.map(foldIdentifier).reverse();
    return key === target.column.key &&
      (table === undefined || table === target.table.identity.name) &&
      (schema === undefined || schema === target.table.identity.catalog)
      ? column
      : undefined;
  };
  const constant = (expression: Expression): Operand | undefined => {
    // A column named `true` or `false` takes the keyword.
    if (expression._tag === "KeywordLiteral") {
      const key = foldIdentifier(expression.value);
      if (target.table.columns.some((item) => item.key === key)) {
        return reference([key]);
      }
    }
    return literalConstant(expression);
  };
  const evaluate = (expression: Expression): Operand | undefined => {
    switch (expression._tag) {
      case "ColumnReference":
        return reference(expression.parts);
      case "UnaryExpression": {
        if (expression.operator !== "NOT") {
          return constant(expression);
        }
        const operand = evaluate(expression.operand);
        const value = operand && truth(operand.value);
        return value === undefined ? undefined : { value: not(value) };
      }
      case "NullTestExpression": {
        const operand = evaluate(expression.operand);
        return (
          operand && {
            value: (operand.value === null) === (expression.operator === "ISNULL") ? 1 : 0,
          }
        );
      }
      case "BinaryExpression": {
        const { operator } = expression;
        const left = evaluate(expression.left);
        const right = evaluate(expression.right);
        if (!left || !right) {
          return undefined;
        }
        if (operator === "AND" || operator === "OR") {
          const a = truth(left.value);
          const b = truth(right.value);
          return a === undefined || b === undefined
            ? undefined
            : { value: (operator === "AND" ? and : or)(a, b) };
        }
        if (!Object.hasOwn(comparisons, operator)) {
          return undefined;
        }
        if (
          (operator === "IS" || operator === "IS NOT") &&
          expression.right._tag === "KeywordLiteral" &&
          !right.column
        ) {
          const value = truth(left.value);
          return value === undefined
            ? undefined
            : { value: (value === truth(right.value)) === (operator === "IS") ? 1 : 0 };
        }
        const result = compare(operator as Comparison, left, right);
        return result === undefined ? undefined : { value: result };
      }
      case "BetweenExpression": {
        const value = evaluate(expression.operand);
        const lower = evaluate(expression.lower);
        const upper = evaluate(expression.upper);
        if (!value || !lower || !upper) {
          return undefined;
        }
        const low = compare(">=", value, lower);
        const high = compare("<=", value, upper);
        if (low === undefined || high === undefined) {
          return undefined;
        }
        const result = and(low, high);
        return { value: expression.operator === "BETWEEN" ? result : not(result) };
      }
      case "InExpression": {
        const value = evaluate(expression.operand);
        if (!value) {
          return undefined;
        }
        let result: Truth = 0;
        for (const expressionItem of expression.values) {
          const item = constant(expressionItem);
          if (!item || item.column) {
            return undefined;
          }
          const equal = compare("=", value, item);
          if (equal === undefined) {
            return undefined;
          }
          result = or(result, equal);
        }
        return { value: expression.operator === "IN" ? result : not(result) };
      }
      default:
        return constant(expression);
    }
  };
  return (value: SchemaValue) => {
    const result = evaluate(syntaxValue(value) as Expression);
    return result && truth(result.value) === 0;
  };
};

const validateFallback = (
  { after }: TypeChange,
  literal: TypeChangeLiteral,
): string | undefined => {
  if (generated(after.column)) {
    return "A fallback cannot be written to a generated column.";
  }
  const targetAffinity = affinity(after);
  const target = declaration(after) ?? "no type";
  if (strict(after) && strictType(after) === undefined) {
    return `The target declaration ${target} is invalid in a STRICT table.`;
  }
  let value: CheckValue;
  if (literal === null) {
    const keys = resolveTableKeys({ tables: [after.table] }).tables[0]!.keys;
    const column = resolveTableColumns(after.table, keys).find(
      ({ identity }) => identity.key === after.column.key,
    );
    if (column?.readNullable.status !== "known" || !column.readNullable.value) {
      return "A null fallback requires a nullable target column.";
    }
    value = null;
  } else if (
    targetAffinity === "integer" &&
    typeof literal === "number" &&
    Number.isSafeInteger(literal)
  ) {
    value = BigInt(literal);
  } else if (
    (targetAffinity === "real" || targetAffinity === "numeric" || targetAffinity === "any") &&
    typeof literal === "number" &&
    Number.isFinite(literal)
  ) {
    value = literal;
  } else if (targetAffinity === "any" && typeof literal === "string" && wellFormed(literal)) {
    value = literal;
  } else {
    return `The fallback literal does not fit the target type ${target}.`;
  }
  const fails = checkEvaluator(after, targetAffinity, value);
  const constraints = [
    ...after.table.constraints,
    ...after.table.columns.flatMap(({ constraints }) => constraints),
  ];
  if (
    constraints.some(
      ({ kind, properties }) =>
        kind === "Check" && properties.expression !== undefined && fails(properties.expression),
    )
  ) {
    return "The fallback literal violates a CHECK constraint.";
  }
  return undefined;
};

export const typeChange: TypeChangeSupport = {
  classify: (change) =>
    converts(change) && !unsupportedTypeChange(change)
      ? classifications[sourceDomain(change.before)][affinity(change.after)]
      : undefined,
  // The rebuild copy always casts.
  conversionKind: () => "explicit",
  displayTypes,
  validateFallback,
  virtualTables: virtualTableSupport,
};
