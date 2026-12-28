import type { DatabaseOperatorFamily, SchemaValue, TableIdentity } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { IndexMethod } from "../codecs/create-index.ts";
import { isEnumDataType } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { extensionDefaultOperatorClass, extensionOperatorClass } from "./extensions/catalog.ts";
import type { Provided } from "./extensions/catalog.ts";
import type { ExtensionOperatorClass } from "./extensions/entry.ts";
import { defaultNamespace } from "./identity.ts";
import { classDefaultKey, typeKey } from "./operator-family-writing.ts";
import { catalogBinaryCoercible, resolutionType } from "./type-resolution.ts";

/**
 * One built-in operator class: its input type (`format_type(opcintype)`) and whether it is the
 * default for that type and its method (`opcdefault`).
 */
export type OperatorClass = readonly [input: string, isDefault: boolean];

/**
 * The operator classes of the six built-in index access methods (ADR 0020 Decision 3), all in
 * `pg_catalog`, from `pg_opclass` on PostgreSQL 18.7. The native suite checks this table against
 * the server. Classes from extensions (`gin_trgm_ops`, `vector_cosine_ops`, …) are in the
 * extension catalog.
 */
export const operatorClasses: Readonly<
  Record<IndexMethod, Readonly<Record<string, OperatorClass>>>
> = {
  brin: {
    bit_minmax_ops: ["bit", true],
    box_inclusion_ops: ["box", true],
    bpchar_bloom_ops: ["character", false],
    bpchar_minmax_ops: ["character", true],
    bytea_bloom_ops: ["bytea", false],
    bytea_minmax_ops: ["bytea", true],
    char_bloom_ops: ['"char"', false],
    char_minmax_ops: ['"char"', true],
    date_bloom_ops: ["date", false],
    date_minmax_multi_ops: ["date", false],
    date_minmax_ops: ["date", true],
    float4_bloom_ops: ["real", false],
    float4_minmax_multi_ops: ["real", false],
    float4_minmax_ops: ["real", true],
    float8_bloom_ops: ["double precision", false],
    float8_minmax_multi_ops: ["double precision", false],
    float8_minmax_ops: ["double precision", true],
    inet_bloom_ops: ["inet", false],
    inet_inclusion_ops: ["inet", true],
    inet_minmax_multi_ops: ["inet", false],
    inet_minmax_ops: ["inet", false],
    int2_bloom_ops: ["smallint", false],
    int2_minmax_multi_ops: ["smallint", false],
    int2_minmax_ops: ["smallint", true],
    int4_bloom_ops: ["integer", false],
    int4_minmax_multi_ops: ["integer", false],
    int4_minmax_ops: ["integer", true],
    int8_bloom_ops: ["bigint", false],
    int8_minmax_multi_ops: ["bigint", false],
    int8_minmax_ops: ["bigint", true],
    interval_bloom_ops: ["interval", false],
    interval_minmax_multi_ops: ["interval", false],
    interval_minmax_ops: ["interval", true],
    macaddr_bloom_ops: ["macaddr", false],
    macaddr_minmax_multi_ops: ["macaddr", false],
    macaddr_minmax_ops: ["macaddr", true],
    macaddr8_bloom_ops: ["macaddr8", false],
    macaddr8_minmax_multi_ops: ["macaddr8", false],
    macaddr8_minmax_ops: ["macaddr8", true],
    name_bloom_ops: ["name", false],
    name_minmax_ops: ["name", true],
    numeric_bloom_ops: ["numeric", false],
    numeric_minmax_multi_ops: ["numeric", false],
    numeric_minmax_ops: ["numeric", true],
    oid_bloom_ops: ["oid", false],
    oid_minmax_multi_ops: ["oid", false],
    oid_minmax_ops: ["oid", true],
    pg_lsn_bloom_ops: ["pg_lsn", false],
    pg_lsn_minmax_multi_ops: ["pg_lsn", false],
    pg_lsn_minmax_ops: ["pg_lsn", true],
    range_inclusion_ops: ["anyrange", true],
    text_bloom_ops: ["text", false],
    text_minmax_ops: ["text", true],
    tid_bloom_ops: ["tid", false],
    tid_minmax_multi_ops: ["tid", false],
    tid_minmax_ops: ["tid", true],
    time_bloom_ops: ["time without time zone", false],
    time_minmax_multi_ops: ["time without time zone", false],
    time_minmax_ops: ["time without time zone", true],
    timestamp_bloom_ops: ["timestamp without time zone", false],
    timestamp_minmax_multi_ops: ["timestamp without time zone", false],
    timestamp_minmax_ops: ["timestamp without time zone", true],
    timestamptz_bloom_ops: ["timestamp with time zone", false],
    timestamptz_minmax_multi_ops: ["timestamp with time zone", false],
    timestamptz_minmax_ops: ["timestamp with time zone", true],
    timetz_bloom_ops: ["time with time zone", false],
    timetz_minmax_multi_ops: ["time with time zone", false],
    timetz_minmax_ops: ["time with time zone", true],
    uuid_bloom_ops: ["uuid", false],
    uuid_minmax_multi_ops: ["uuid", false],
    uuid_minmax_ops: ["uuid", true],
    varbit_minmax_ops: ["bit varying", true],
  },
  btree: {
    array_ops: ["anyarray", true],
    bit_ops: ["bit", true],
    bool_ops: ["boolean", true],
    bpchar_ops: ["character", true],
    bpchar_pattern_ops: ["character", false],
    bytea_ops: ["bytea", true],
    char_ops: ['"char"', true],
    cidr_ops: ["inet", false],
    date_ops: ["date", true],
    enum_ops: ["anyenum", true],
    float4_ops: ["real", true],
    float8_ops: ["double precision", true],
    inet_ops: ["inet", true],
    int2_ops: ["smallint", true],
    int4_ops: ["integer", true],
    int8_ops: ["bigint", true],
    interval_ops: ["interval", true],
    jsonb_ops: ["jsonb", true],
    macaddr_ops: ["macaddr", true],
    macaddr8_ops: ["macaddr8", true],
    money_ops: ["money", true],
    multirange_ops: ["anymultirange", true],
    name_ops: ["name", true],
    numeric_ops: ["numeric", true],
    oid_ops: ["oid", true],
    oidvector_ops: ["oidvector", true],
    pg_lsn_ops: ["pg_lsn", true],
    range_ops: ["anyrange", true],
    record_image_ops: ["record", false],
    record_ops: ["record", true],
    text_ops: ["text", true],
    text_pattern_ops: ["text", false],
    tid_ops: ["tid", true],
    time_ops: ["time without time zone", true],
    timestamp_ops: ["timestamp without time zone", true],
    timestamptz_ops: ["timestamp with time zone", true],
    timetz_ops: ["time with time zone", true],
    tsquery_ops: ["tsquery", true],
    tsvector_ops: ["tsvector", true],
    uuid_ops: ["uuid", true],
    varbit_ops: ["bit varying", true],
    varchar_ops: ["text", false],
    varchar_pattern_ops: ["text", false],
    xid8_ops: ["xid8", true],
  },
  gin: {
    array_ops: ["anyarray", true],
    jsonb_ops: ["jsonb", true],
    jsonb_path_ops: ["jsonb", false],
    tsvector_ops: ["tsvector", true],
  },
  gist: {
    box_ops: ["box", true],
    circle_ops: ["circle", true],
    inet_ops: ["inet", false],
    multirange_ops: ["anymultirange", true],
    point_ops: ["point", true],
    poly_ops: ["polygon", true],
    range_ops: ["anyrange", true],
    tsquery_ops: ["tsquery", true],
    tsvector_ops: ["tsvector", true],
  },
  hash: {
    aclitem_ops: ["aclitem", true],
    array_ops: ["anyarray", true],
    bool_ops: ["boolean", true],
    bpchar_ops: ["character", true],
    bpchar_pattern_ops: ["character", false],
    bytea_ops: ["bytea", true],
    char_ops: ['"char"', true],
    cid_ops: ["cid", true],
    cidr_ops: ["inet", false],
    date_ops: ["date", true],
    enum_ops: ["anyenum", true],
    float4_ops: ["real", true],
    float8_ops: ["double precision", true],
    inet_ops: ["inet", true],
    int2_ops: ["smallint", true],
    int4_ops: ["integer", true],
    int8_ops: ["bigint", true],
    interval_ops: ["interval", true],
    jsonb_ops: ["jsonb", true],
    macaddr_ops: ["macaddr", true],
    macaddr8_ops: ["macaddr8", true],
    multirange_ops: ["anymultirange", true],
    name_ops: ["name", true],
    numeric_ops: ["numeric", true],
    oid_ops: ["oid", true],
    oidvector_ops: ["oidvector", true],
    pg_lsn_ops: ["pg_lsn", true],
    range_ops: ["anyrange", true],
    record_ops: ["record", true],
    text_ops: ["text", true],
    text_pattern_ops: ["text", false],
    tid_ops: ["tid", true],
    time_ops: ["time without time zone", true],
    timestamp_ops: ["timestamp without time zone", true],
    timestamptz_ops: ["timestamp with time zone", true],
    timetz_ops: ["time with time zone", true],
    uuid_ops: ["uuid", true],
    varchar_ops: ["text", false],
    varchar_pattern_ops: ["text", false],
    xid_ops: ["xid", true],
    xid8_ops: ["xid8", true],
  },
  spgist: {
    box_ops: ["box", true],
    inet_ops: ["inet", true],
    kd_point_ops: ["point", false],
    poly_ops: ["polygon", true],
    quad_point_ops: ["point", true],
    range_ops: ["anyrange", true],
    text_ops: ["text", true],
  },
};

const classesOf = (method: string): Readonly<Record<string, OperatorClass>> =>
  Object.hasOwn(operatorClasses, method) ? operatorClasses[method as IndexMethod] : {};

/** Whether `name` is a built-in operator class of `method`. */
export const isOperatorClassOf = (method: string, name: string): boolean =>
  Object.hasOwn(classesOf(method), name);

/** The names of every built-in operator class, whatever its method. */
export const operatorClassNames: ReadonlySet<string> = new Set(
  Object.values(operatorClasses).flatMap((classes) => Object.keys(classes)),
);

/**
 * Default classes that PostgreSQL also accepts, and then writes in `pg_get_indexdef`, on another
 * supported type that is binary coercible to their input: `bpchar_ops` on `text` and
 * `character varying`, `oid_ops` on `integer`. A written one is kept on an expression term, whose
 * type the dialect does not infer. The native suite checks this list.
 */
export const ambiguousDefaults: Readonly<Record<IndexMethod, readonly string[]>> = {
  brin: ["bpchar_minmax_ops", "oid_minmax_ops"],
  btree: ["bpchar_ops", "oid_ops"],
  gin: [],
  gist: [],
  hash: ["bpchar_ops", "oid_ops"],
  spgist: [],
};

/**
 * Extension default classes that PostgreSQL also accepts, and then writes, on another type that is
 * binary coercible to their input. As `ambiguousDefaults`, a written one is kept on an expression
 * term. The native suite checks this list.
 */
export const ambiguousExtensionDefaults: Readonly<Record<string, readonly string[]>> = {
  gin: ["bpchar_ops", "oid_ops", "text_ops", "varchar_ops"],
  gist: ["gist_bpchar_ops", "gist_oid_ops"],
};

/** The types that use a `text` extension default when their method has none of their own. */
const textCoercible: ReadonlySet<string> = new Set(["character varying", "citext"]);

/**
 * What the replay holds that classes resolve against (ADR 0073 Decision 4.3): the declared
 * families with their classes, and whether a declared extension that the catalog does not list may
 * provide any class (Decision 15.2 (b)).
 */
export interface ClassScope {
  /** Whether a type is binary coercible to another; `undefined` where the model cannot tell. */
  readonly coercible?: (from: DataType, to: DataType) => boolean | undefined;
  readonly families: ReadonlyMap<string, DatabaseOperatorFamily> | undefined;
  readonly unlisted?: boolean;
}

/** A declared operator class: where it is, what it takes and whether it is its type's default. */
export interface DeclaredClass {
  readonly identity: TableIdentity;
  readonly input: SchemaValue | undefined;
  readonly isDefault: boolean;
}

/** The declared classes of `method`. */
export const declaredClasses = (
  scope: ClassScope | undefined,
  method: string,
): readonly DeclaredClass[] =>
  [...(scope?.families?.values() ?? [])].flatMap((family) =>
    family.method === method
      ? (family.classes ?? []).map((item) => ({
          identity: item.identity,
          input: item.definition[typeKey],
          isDefault: item.definition[classDefaultKey] === true,
        }))
      : [],
  );

/**
 * The declared class `written` names for `method`: in its schema, or `pg_catalog` then `public`, as
 * the search path gives.
 */
export const findDeclaredClass = (
  scope: ClassScope | undefined,
  method: string,
  written: { readonly name: string; readonly schema?: string },
): DeclaredClass | undefined => {
  const found = declaredClasses(scope, method).filter(
    (item) => item.identity.name === written.name,
  );
  for (const schema of written.schema === undefined
    ? ["pg_catalog", defaultNamespace]
    : [written.schema]) {
    const item = found.find((other) => other.identity.schema === schema);
    if (item !== undefined) {
      return item;
    }
  }
  return undefined;
};

/** Whether a class of input `input` takes a column of `type`: the same type or binary coercible. */
const takes = (
  scope: ClassScope | undefined,
  input: SchemaValue | undefined,
  type: DataType,
): boolean | undefined => {
  if (!isRecord(input)) {
    return undefined;
  }
  const to = input as unknown as DataType;
  const [source, target] = [resolutionType(type), resolutionType(to)];
  return source === target
    ? true
    : (scope?.coercible?.(type, to) ?? catalogBinaryCoercible(source, target));
};

/**
 * Whether the declared class takes a column of `type`, as PostgreSQL's `IsBinaryCoercible` says; a
 * class or a type the model cannot compare is taken to accept it.
 */
export const declaredClassAccepts = (
  scope: ClassScope | undefined,
  item: DeclaredClass,
  type: DataType,
): boolean => takes(scope, item.input, type) !== false;

/**
 * The declared default class of `method` for `type`, as `GetDefaultOpClass` picks it: the class of
 * exactly that type, else one whose input the type is binary coercible to.
 */
export const declaredDefault = (
  scope: ClassScope | undefined,
  method: string,
  type: DataType,
  exactOnly = false,
): DeclaredClass | undefined => {
  const defaults = declaredClasses(scope, method).filter((item) => item.isDefault);
  const exact = defaults.find(
    (item) =>
      isRecord(item.input) &&
      resolutionType(item.input as unknown as DataType) === resolutionType(type),
  );
  return (
    exact ??
    (exactOnly ? undefined : defaults.find((item) => takes(scope, item.input, type) === true))
  );
};

/**
 * The built-in class PostgreSQL picks for a column of `type` without a written class, or
 * `undefined` when the method has no built-in one for it. An array uses the `anyarray` class, a range type the `anyrange` one,
 * a multirange type the `anymultirange` one, and `character varying` the `text` one, to which it
 * is binary coercible. A declared default class (`declared`) counts too.
 */
export const defaultOperatorClass = (
  method: string,
  type: DataType,
  declared?: ClassScope,
): string | undefined => {
  const input = classInput(type);
  return (
    declaredDefault(declared, method, type, true)?.identity.name ??
    Object.entries(classesOf(method)).find(
      ([, [found, isDefault]]) => isDefault && found === input,
    )?.[0] ??
    declaredDefault(declared, method, type)?.identity.name
  );
};

/** The input type of the built-in classes that take a column of `type`. */
const classInput = (type: DataType): string =>
  type.dimensions !== undefined
    ? "anyarray"
    : isEnumDataType(type)
      ? "anyenum"
      : type.name === "character varying"
        ? "text"
        : type.schema === undefined && type.name.endsWith("multirange")
          ? "anymultirange"
          : type.schema === undefined && type.name.endsWith("range")
            ? "anyrange"
            : type.name;

/** The input types that a built-in class of the key accepts besides its own: binary coercible ones. */
const coercibleInputs: Readonly<Record<string, readonly string[]>> = {
  character: ["text"],
  inet: ["cidr"],
  oid: ["integer"],
  text: ["character", "name"],
};

/**
 * Whether the built-in class `name` of `method` takes a column of `type`: its input is the type's
 * or one the type is binary coercible to. A class the table does not hold, and a type of a schema,
 * are accepted: the model does not know what they take.
 */
export const operatorClassAccepts = (method: string, name: string, type: DataType): boolean => {
  const found = classesOf(method)[name];
  if (found === undefined || (type.schema !== undefined && !isEnumDataType(type))) {
    return true;
  }
  const input = classInput(type);
  return found[0] === input || (coercibleInputs[found[0]] ?? []).includes(input);
};

/**
 * The extension class PostgreSQL picks for a column of `type` when the method has no built-in
 * default for it and the providing extension is installed. `character varying` and `citext` fall
 * back to `text`, to which they are binary coercible. An array only has the built-in `anyarray`
 * classes.
 */
export const extensionColumnDefault = (
  method: string,
  type: DataType,
  declared?: ClassScope,
): Provided<ExtensionOperatorClass> | undefined =>
  type.dimensions !== undefined || defaultOperatorClass(method, type, declared) !== undefined
    ? undefined
    : isEnumDataType(type)
      ? extensionDefaultOperatorClass(method, "anyenum")
      : (extensionDefaultOperatorClass(method, type.name) ??
        (textCoercible.has(type.name) ? extensionDefaultOperatorClass(method, "text") : undefined));

/**
 * Whether a written class is the one PostgreSQL would pick anyway, so `pg_get_indexdef` omits it
 * (ADR 0020 Decision 3, ADR 0026 Decision 3): for a column term, the default for the column's
 * type; for an expression term (`type` undefined), a default class that is not ambiguous.
 */
export const isDefaultOperatorClass = (
  method: string,
  name: string,
  type: DataType | undefined,
  declared?: ClassScope,
  schema?: string,
): boolean => {
  const own = findDeclaredClass(declared, method, {
    name,
    ...(schema === undefined ? {} : { schema }),
  });
  if (own !== undefined && !(schema === undefined && isOperatorClassOf(method, name))) {
    // A declared class is the default of its type (an expression term has no known type).
    return (
      type !== undefined &&
      own.isDefault &&
      declaredDefault(declared, method, type)?.identity === own.identity
    );
  }
  if (type !== undefined) {
    return (
      (defaultOperatorClass(method, type, declared) ??
        extensionColumnDefault(method, type, declared)?.value.name) === name
    );
  }
  if (isOperatorClassOf(method, name)) {
    return classesOf(method)[name]![1] && !ambiguousDefaults[method as IndexMethod].includes(name);
  }
  return (
    extensionOperatorClass(method, name)?.value.default === true &&
    !(ambiguousExtensionDefaults[method]?.includes(name) ?? false)
  );
};

/** What the schema declares about the types a lookup of the default class meets. */
export interface DeclaredTypes {
  /** The declared classes, whose defaults count. */
  readonly classes?: ClassScope;
  /** The base type a domain names; `undefined` when the domain is not declared. */
  readonly domainBase: (type: DataType) => DataType | undefined;
  /** Whether `type` is a base type declared with `CREATE TYPE (INPUT = …)`, which has no class. */
  readonly isBaseType: (type: DataType) => boolean;
}

/** The types with no built-in btree class of their own, binary coercible to one that has it. */
const btreeCoercible = (type: DataType): DataType | undefined =>
  type.schema !== undefined
    ? undefined
    : type.name === ("cidr" as string)
      ? { name: "inet" }
      : /^reg[a-z]+$/.test(type.name)
        ? { name: "oid" }
        : undefined;

/**
 * Whether PostgreSQL finds a default btree operator class for `type` (`lookup_type_cache` with
 * `TYPECACHE_LT_OPR`). A domain follows its base type and an array its element type; an enum, a
 * range and a composite type have one, and a declared base type none. A type the model does not
 * know (an extension type, an external one) is taken to have one.
 */
export const hasDefaultBtreeClass = (type: DataType, declared: DeclaredTypes): boolean => {
  if (type.dimensions !== undefined) {
    const { dimensions: _dimensions, ...element } = type;
    return hasDefaultBtreeClass(element as DataType, declared);
  }
  if (type.kind === "domain") {
    const base = declared.domainBase(type);
    return base === undefined || hasDefaultBtreeClass(base, declared);
  }
  if (type.kind === "composite") {
    return !declared.isBaseType(type);
  }
  if (type.kind === "enum" || type.schema !== undefined) {
    return true;
  }
  return (
    defaultOperatorClass("btree", type, declared.classes) !== undefined ||
    extensionColumnDefault("btree", type, declared.classes) !== undefined ||
    (btreeCoercible(type) !== undefined &&
      defaultOperatorClass("btree", btreeCoercible(type)!, declared.classes) !== undefined)
  );
};

/**
 * The declared class PostgreSQL's `GetDefaultOpClass` picks for `type` in `method`, or `undefined`
 * where a built-in or extension default is picked instead: an exact declared one first, then the
 * built-in and extension defaults, then a declared one the type is binary coercible to.
 */
export const declaredDefaultClass = (
  scope: ClassScope | undefined,
  method: string,
  type: DataType,
): DeclaredClass | undefined =>
  declaredDefault(scope, method, type, true) ??
  (defaultOperatorClass(method, type) !== undefined ||
  extensionColumnDefault(method, type) !== undefined
    ? undefined
    : declaredDefault(scope, method, type));
