import { Result } from "effect";

import type {
  DatabaseDomain,
  DatabaseEnum,
  SemanticColumnType,
  SemanticDiagnostic,
  SemanticFact,
  SemanticValueDomain,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { precisionOf } from "../migration/casts.ts";
import {
  dataTypeLabel,
  fromDataType,
  isEnumDataType,
  isUserDataType,
  toDataType,
} from "../model/data-type.ts";
import type { BuiltinDataType, DataType, DataTypeName, EnumDataType } from "../model/data-type.ts";
import { throughDomains } from "../model/domains.ts";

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
 * The range, multirange, `tsvector` and the other types that `pg` returns as strings: a text of
 * any content, as drivers return it (the value domains table in `DEVELOPMENT.md`), labelled so that no other type passes for one of them and none of them for another.
 */
const textual = (name: string): SemanticValueDomain => ({
  class: `postgresql:${name}`,
  kind: "text",
});
const opaque = { kind: "opaque" } as const satisfies SemanticValueDomain;

/**
 * The domain of a type that `pg` returns as a number or an object (`oid`, `point`, `circle`; ADR
 * 0057 Decision 4.5): any value, labelled so that no other type passes for it. No domain states
 * exactly what PostgreSQL keeps, and code generation asks for an override.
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
  '"bit"': fixed(textual("bit")),
  '"char"': fixed(textual("char")),
  aclitem: fixed(textual("aclitem")),
  bigint: fixed(bigint),
  bit: fixed(textual("bit")),
  "bit varying": fixed(textual("varbit")),
  boolean: fixed(boolean),
  box: fixed(textual("box")),
  bpchar: fixed(textual("bpchar")),
  bytea: fixed(binary),
  character: bounded,
  "character varying": bounded,
  cid: fixed(textual("cid")),
  cidr: fixed(textual("cidr")),
  circle: nominal("circle"),
  date: fixed(date),
  datemultirange: fixed(textual("datemultirange")),
  daterange: fixed(textual("daterange")),
  "double precision": fixed(doublePrecision),
  gtsvector: fixed(textual("gtsvector")),
  inet: fixed(textual("inet")),
  int2vector: fixed(textual("int2vector")),
  int4multirange: fixed(textual("int4multirange")),
  int4range: fixed(textual("int4range")),
  int8multirange: fixed(textual("int8multirange")),
  int8range: fixed(textual("int8range")),
  integer: fixed(integer),
  interval: temporal("opaque", "interval"),
  json: fixed(json),
  jsonb: fixed(jsonb),
  jsonpath: fixed(textual("jsonpath")),
  line: fixed(textual("line")),
  lseg: fixed(textual("lseg")),
  macaddr: fixed(textual("macaddr")),
  macaddr8: fixed(textual("macaddr8")),
  money: fixed(textual("money")),
  name: fixed(textual("name")),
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
  oidvector: fixed(textual("oidvector")),
  path: fixed(textual("path")),
  pg_brin_bloom_summary: fixed(textual("pg_brin_bloom_summary")),
  pg_brin_minmax_multi_summary: fixed(textual("pg_brin_minmax_multi_summary")),
  pg_dependencies: fixed(textual("pg_dependencies")),
  pg_lsn: fixed(textual("pg_lsn")),
  pg_mcv_list: fixed(textual("pg_mcv_list")),
  pg_ndistinct: fixed(textual("pg_ndistinct")),
  pg_node_tree: fixed(textual("pg_node_tree")),
  pg_snapshot: fixed(textual("pg_snapshot")),
  point: nominal("point"),
  polygon: fixed(textual("polygon")),
  real: fixed(real),
  refcursor: fixed(textual("refcursor")),
  regclass: fixed(textual("regclass")),
  regcollation: fixed(textual("regcollation")),
  regconfig: fixed(textual("regconfig")),
  regdictionary: fixed(textual("regdictionary")),
  regnamespace: fixed(textual("regnamespace")),
  regoper: fixed(textual("regoper")),
  regoperator: fixed(textual("regoperator")),
  regproc: fixed(textual("regproc")),
  regprocedure: fixed(textual("regprocedure")),
  regrole: fixed(textual("regrole")),
  regtype: fixed(textual("regtype")),
  smallint: fixed(smallint),
  text: fixed(text),
  tid: fixed(textual("tid")),
  "timestamp without time zone": temporal("timestamp", "timestamp"),
  "timestamp with time zone": temporal("timestamp", "timestamptz"),
  "time without time zone": temporal("time", "time"),
  "time with time zone": temporal("time", "timetz"),
  tsmultirange: fixed(textual("tsmultirange")),
  tsquery: fixed(textual("tsquery")),
  tsrange: fixed(textual("tsrange")),
  tstzmultirange: fixed(textual("tstzmultirange")),
  tstzrange: fixed(textual("tstzrange")),
  tsvector: fixed(textual("tsvector")),
  txid_snapshot: fixed(textual("txid_snapshot")),
  uuid: fixed(uuid),
  xid: fixed(textual("xid")),
  xid8: fixed(textual("xid8")),
  xml: fixed(textual("xml")),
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
 * Arrays, of enums too (ADR 0028 Decision 6), composite types (ADR 0057 Decision 5.7) and
 * extension types (ADR 0026 Decision 4) are opaque: their columns hold `anything`.
 */
const domainOf = (
  written: DataType,
  enums: readonly DatabaseEnum[],
  domains: readonly DatabaseDomain[],
): SemanticValueDomain => {
  // A domain column holds the values of its base type (ADR 0057 Decision 7.3); what the domain
  // refuses is the fit checks' business.
  const type = throughDomains(written, domains);
  if (type.kind === "domain") {
    return opaque;
  }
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
  // `fromDataType` reads a type of the schema without its kind: a domain stays what the model says.
  if (isRecord(value) && isUserDataType(value)) {
    return Result.succeed(value as unknown as DataType);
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
  domains: readonly DatabaseDomain[] = [],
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
  const domain = domainOf(type, enums, domains);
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
