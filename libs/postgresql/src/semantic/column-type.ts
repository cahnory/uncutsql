import { Result } from "effect";

import type {
  DatabaseEnum,
  SemanticColumnType,
  SemanticDiagnostic,
  SemanticFact,
  SemanticValueDomain,
} from "@uncutsql/core";

import { precisionOf } from "../migration/casts.ts";
import { dataTypeLabel, fromDataType, isEnumDataType, toDataType } from "../model/data-type.ts";
import type { BuiltinDataType, DataType, DataTypeName, EnumDataType } from "../model/data-type.ts";

/** A diagnostic without its subject. The caller attaches the column subject. */
type ColumnTypeDiagnostic = Omit<SemanticDiagnostic, "subjects">;

export interface ColumnTypeResolution {
  readonly diagnostics: readonly ColumnTypeDiagnostic[];
  readonly type: SemanticColumnType;
}

type DomainOf = (type: BuiltinDataType) => SemanticValueDomain;

const known = <T>(value: T): SemanticFact<T> => ({ status: "known", value });
const unknown = { status: "unknown" } as const;

/** `varchar(n)` and `character(n)` hold at most `n` characters (code points). */
const bounded: DomainOf = ({ modifiers }) =>
  modifiers?.[0] === undefined ? { kind: "text" } : { kind: "text", maxLength: modifiers[0] };

const fixed =
  (domain: SemanticValueDomain): DomainOf =>
  () =>
    domain;

const smallint = {
  kind: "integer",
  maximum: "32767",
  minimum: "-32768",
  precision: { digits: 16, radix: 2 },
} as const satisfies SemanticValueDomain;
const integer = {
  kind: "integer",
  maximum: "2147483647",
  minimum: "-2147483648",
  precision: { digits: 32, radix: 2 },
} as const satisfies SemanticValueDomain;
const bigint = {
  kind: "integer",
  maximum: "9223372036854775807",
  minimum: "-9223372036854775808",
  precision: { digits: 64, radix: 2 },
} as const satisfies SemanticValueDomain;
/** What floating-point types and `numeric` without modifiers store besides finite numbers. */
const nonFinite = ["NaN", "Infinity", "-Infinity"] as const;
const real = {
  kind: "real",
  nonFinite,
  precision: { digits: 24, radix: 2 },
} as const satisfies SemanticValueDomain;
const doublePrecision = {
  kind: "real",
  nonFinite,
  precision: { digits: 53, radix: 2 },
} as const satisfies SemanticValueDomain;
const text = { kind: "text" } as const satisfies SemanticValueDomain;
const boolean = { kind: "boolean" } as const satisfies SemanticValueDomain;
const binary = { kind: "binary" } as const satisfies SemanticValueDomain;
const date = { kind: "date" } as const satisfies SemanticValueDomain;
const json = { kind: "json" } as const satisfies SemanticValueDomain;
const jsonb = { class: "postgresql:jsonb", kind: "json" } as const satisfies SemanticValueDomain;
const uuid = {
  class: "postgresql:uuid",
  kind: "text",
  maxLength: 36,
} as const satisfies SemanticValueDomain;
/**
 * The range, multirange and `tsvector` types: a text of any content, as drivers return it,
 * labelled so that no other type passes for one of them and none of them for another.
 */
const textual = (name: string): SemanticValueDomain => ({
  class: `postgresql:${name}`,
  kind: "text",
});
const opaque = { kind: "opaque" } as const satisfies SemanticValueDomain;

/**
 * The domain of a type whose values the model does not interpret (ADR 0057 Decision 4.5): any
 * value, labelled so that no other type passes for it. PGE-02-3 refines the ones whose domain
 * states exactly what PostgreSQL keeps on write.
 */
const nominal = (name: string): DomainOf =>
  fixed({ class: `postgresql:${name}`, kind: "opaque" } as const);

/** A type with fractional seconds, labelled so that none passes for another (ADR 0048). */
const temporal =
  (kind: "opaque" | "time" | "timestamp", label: string): DomainOf =>
  (type) => ({ class: `postgresql:${label}`, fractionalDigits: precisionOf(type), kind });

/**
 * The semantic domain of each base type name (ADR 0005, Decision 1), distinguishing what the engine
 * distinguishes on write (ADR 0048, Decision 7). Modifiers that do not change the domain are dropped. Array types are handled before this table is consulted.
 */
export const columnTypeDomains = {
  '"bit"': nominal("bit"),
  '"char"': nominal("char"),
  aclitem: nominal("aclitem"),
  bigint: fixed(bigint),
  bit: nominal("bit"),
  "bit varying": nominal("varbit"),
  boolean: fixed(boolean),
  box: nominal("box"),
  bpchar: nominal("bpchar"),
  bytea: fixed(binary),
  character: bounded,
  "character varying": bounded,
  cid: nominal("cid"),
  cidr: nominal("cidr"),
  circle: nominal("circle"),
  date: fixed(date),
  datemultirange: fixed(textual("datemultirange")),
  daterange: fixed(textual("daterange")),
  "double precision": fixed(doublePrecision),
  gtsvector: nominal("gtsvector"),
  inet: nominal("inet"),
  int2vector: nominal("int2vector"),
  int4multirange: fixed(textual("int4multirange")),
  int4range: fixed(textual("int4range")),
  int8multirange: fixed(textual("int8multirange")),
  int8range: fixed(textual("int8range")),
  integer: fixed(integer),
  interval: temporal("opaque", "interval"),
  json: fixed(json),
  jsonb: fixed(jsonb),
  jsonpath: nominal("jsonpath"),
  line: nominal("line"),
  lseg: nominal("lseg"),
  macaddr: nominal("macaddr"),
  macaddr8: nominal("macaddr8"),
  money: nominal("money"),
  name: nominal("name"),
  numeric: ({ modifiers }) =>
    modifiers === undefined
      ? { kind: "decimal", nonFinite }
      : (modifiers[1] ?? 0) < 0
        ? // A negative scale rounds to tens, hundreds, …: the decimal domain does not state it.
          { class: "postgresql:numeric", kind: "opaque" }
        : {
            kind: "decimal",
            // A precision refuses the infinities, not `NaN`.
            nonFinite: ["NaN"],
            precision: {
              digits: modifiers[0] ?? 0,
              radix: 10,
              scale: modifiers[1] ?? 0,
            },
          },
  nummultirange: fixed(textual("nummultirange")),
  numrange: fixed(textual("numrange")),
  oid: nominal("oid"),
  oidvector: nominal("oidvector"),
  path: nominal("path"),
  pg_brin_bloom_summary: nominal("pg_brin_bloom_summary"),
  pg_brin_minmax_multi_summary: nominal("pg_brin_minmax_multi_summary"),
  pg_dependencies: nominal("pg_dependencies"),
  pg_lsn: nominal("pg_lsn"),
  pg_mcv_list: nominal("pg_mcv_list"),
  pg_ndistinct: nominal("pg_ndistinct"),
  pg_node_tree: nominal("pg_node_tree"),
  pg_snapshot: nominal("pg_snapshot"),
  point: nominal("point"),
  polygon: nominal("polygon"),
  real: fixed(real),
  refcursor: nominal("refcursor"),
  regclass: nominal("regclass"),
  regcollation: nominal("regcollation"),
  regconfig: nominal("regconfig"),
  regdictionary: nominal("regdictionary"),
  regnamespace: nominal("regnamespace"),
  regoper: nominal("regoper"),
  regoperator: nominal("regoperator"),
  regproc: nominal("regproc"),
  regprocedure: nominal("regprocedure"),
  regrole: nominal("regrole"),
  regtype: nominal("regtype"),
  smallint: fixed(smallint),
  text: fixed(text),
  tid: nominal("tid"),
  "timestamp without time zone": temporal("timestamp", "timestamp"),
  "timestamp with time zone": temporal("timestamp", "timestamptz"),
  "time without time zone": temporal("time", "time"),
  "time with time zone": temporal("time", "timetz"),
  tsmultirange: fixed(textual("tsmultirange")),
  tsquery: nominal("tsquery"),
  tsrange: fixed(textual("tsrange")),
  tstzmultirange: fixed(textual("tstzmultirange")),
  tstzrange: fixed(textual("tstzrange")),
  tsvector: fixed(textual("tsvector")),
  txid_snapshot: nominal("txid_snapshot"),
  uuid: fixed(uuid),
  xid: nominal("xid"),
  xid8: nominal("xid8"),
  xml: nominal("xml"),
} satisfies Record<DataTypeName, DomainOf>;

/**
 * `format_type`-style spelling of a model value, such as `integer[]` or `interval(3)`. An
 * extension type is always qualified (`public.citext`), so the message names it unambiguously.
 */
const formatDataType = (type: DataType): string => dataTypeLabel(type, ",");

/** The labels of the referenced enum, in sort order; opaque when the model does not hold them. */
const enumDomain = (type: EnumDataType, enums: readonly DatabaseEnum[]): SemanticValueDomain => {
  const values: unknown = enums.find(
    ({ identity }) => identity?.schema === type.schema && identity.name === type.name,
  )?.values;
  return Array.isArray(values) && values.every((value) => typeof value === "string")
    ? { kind: "text", values: [...new Set<string>(values)] }
    : opaque;
};

/**
 * Arrays, of enums too (ADR 0028 Decision 6), and extension types (ADR 0026 Decision 4) are
 * opaque.
 */
const domainOf = (type: DataType, enums: readonly DatabaseEnum[]): SemanticValueDomain => {
  if (type.dimensions !== undefined) {
    return opaque;
  }
  if (isEnumDataType(type)) {
    return enumDomain(type, enums);
  }
  if (type.schema !== undefined) {
    return opaque;
  }
  // A system catalog row type: its attributes are not modelled.
  return Object.hasOwn(columnTypeDomains, type.name)
    ? columnTypeDomains[type.name as DataTypeName](type)
    : { class: `postgresql:${type.name}`, kind: "opaque" };
};

/** The canonical model value of a JSON-restored `dataType`, or the reason it is refused. */
const canonicalDataType = (
  value: unknown,
): Result.Result<DataType, { readonly message: string }> => {
  if (value === null) {
    return Result.fail({ message: "the column data type is missing" });
  }
  const type = fromDataType(value);
  if (Result.isFailure(type)) {
    return Result.fail(type.failure);
  }
  const model = toDataType(type.success);
  return Result.isFailure(model) ? Result.fail(model.failure) : Result.succeed(model.success);
};

/**
 * Resolves a PostgreSQL column's `dataType` (the model value, possibly JSON-restored) to its
 * semantic type. PostgreSQL types are strict, so a known domain is always enforced. Opaque
 * types and invalid values produce a diagnostic for the caller to attach to the column. `enums`
 * are the model's managed and external enums, which an enum reference does not repeat.
 */
export const resolveColumnType = (
  dataType: unknown,
  enums: readonly DatabaseEnum[] = [],
): ColumnTypeResolution => {
  const model = canonicalDataType(dataType);
  if (Result.isFailure(model)) {
    return {
      diagnostics: [
        {
          code: "postgresql.type.invalid",
          message: `Column type is invalid: ${model.failure.message}. Correct the column type declaration.`,
          severity: "error",
        },
      ],
      type: {
        declared: unknown,
        enforcement: unknown,
        possibleValues: unknown,
      },
    };
  }
  const type = model.success;
  const domain = domainOf(type, enums);
  return {
    diagnostics:
      domain.kind === "opaque"
        ? [
            {
              code: "postgresql.type.opaque",
              message: `Column type ${formatDataType(type)} has no semantic domain. Configure a qualified column type override in the mapper profile.`,
              severity: "warning",
            },
          ]
        : [],
    type: {
      declared: known(domain),
      enforcement: known("enforced"),
      possibleValues: known([domain]),
    },
  };
};
