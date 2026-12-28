/*
 * The built-in catalog: PostgreSQL 18.7's `pg_catalog` functions, aggregates, window functions,
 * operators, casts and types (ADR 0057 Decision 2.3), and the languages, access methods,
 * conversions and encodings (ADR 0073 Decision 14.1), and the predefined roles (ADR 0074 Decision 3.2). The rows are generated in
 * `builtin-catalog-data.ts` (DEVELOPMENT.md says how) and decoded on first use, so that loading
 * the dialect, and `toDatabaseSchema`, pay nothing for them. Types are `pg_type.typname`s, so
 * `int4` and `_int4`, not `integer` and `integer[]`; an absent type is `undefined`. The text search
 * objects are those of `pg_catalog` (`builtinTextSearchParsers()` and the others), and
 * `builtinInitialAccess` gives the initial access lists that are not their kind's default.
 */
import { initialList } from "./access-lists.ts";
import type { AccessItem, AccessKind } from "./access-lists.ts";
import {
  accessMethodsRows,
  castsRows,
  conversionsRows,
  encodingsRows,
  functionsRows,
  initialPrivilegesRows,
  internalsRows,
  languagesRows,
  operatorFamiliesRows,
  operatorsRows,
  rolesRows,
  settingsRows,
  textSearchConfigurationsRows,
  textSearchDictionariesRows,
  textSearchMappingsRows,
  textSearchParsersRows,
  textSearchTemplatesRows,
  textSearchTokenTypesRows,
  typesRows,
} from "./builtin-catalog-data.ts";

export type FunctionKind = "aggregate" | "function" | "procedure" | "window";
export type Volatility = "immutable" | "stable" | "volatile";
export type ArgumentMode = "in" | "inout" | "out" | "table" | "variadic";

export interface BuiltinFunction {
  /** Every argument, the output ones included (`proallargtypes`), else the input ones. */
  readonly allArgumentTypes: readonly string[];
  /** The modes of all the arguments (`proargmodes`); empty when every argument is `in`. */
  readonly argumentModes: readonly ArgumentMode[];
  /** The names of all the arguments (`proargnames`), empty strings for unnamed ones; or none. */
  readonly argumentNames: readonly string[];
  /** The input argument types (`proargtypes`). */
  readonly argumentTypes: readonly string[];
  /** The number of trailing input arguments with a default (`pronargdefaults`). */
  readonly defaults: number;
  readonly kind: FunctionKind;
  readonly name: string;
  readonly result: string;
  readonly setReturning: boolean;
  /** The element type of a `VARIADIC` parameter (`provariadic`). */
  readonly variadic: string | undefined;
  readonly volatility: Volatility;
}

export interface BuiltinOperator {
  readonly left: string | undefined;
  readonly name: string;
  readonly result: string;
  readonly right: string | undefined;
}

export type CastMethod = "binary" | "function" | "inout";

export interface BuiltinCast {
  readonly context: "assignment" | "explicit" | "implicit";
  readonly method: CastMethod;
  readonly source: string;
  readonly target: string;
}

export interface BuiltinType {
  readonly array: string | undefined;
  readonly category: string;
  /** `typcollation <> 0`: the type takes a `COLLATE` clause. */
  readonly collatable: boolean;
  readonly element: string | undefined;
  readonly name: string;
  readonly preferred: boolean;
  /** `typalign`: `c`har, `s`hort, `i`nt or `d`ouble alignment. */
  readonly typalign: string;
  /** `typbyval`: the value is passed by value. */
  readonly typbyval: boolean;
  /** `typlen`: the length in bytes, -1 for varlena, -2 for a C string. */
  readonly typlen: number;
  /** `pg_type.typtype`: `b`ase, `c`omposite, `d`omain, `e`num, `p`seudo, `r`ange, `m`ultirange. */
  readonly typtype: string;
}

export interface BuiltinLanguage {
  readonly name: string;
  /** `lanpltrusted`: a non-superuser may create it. */
  readonly trusted: boolean;
}

export interface BuiltinAccessMethod {
  readonly handler: string;
  readonly name: string;
  readonly type: "index" | "table";
}

export interface BuiltinOperatorFamily {
  readonly method: string;
  readonly name: string;
}

export interface BuiltinConversion {
  /** `condefault`: the conversion the server picks for its encodings. */
  readonly default: boolean;
  readonly from: string;
  readonly function: string;
  readonly name: string;
  readonly namespace: string;
  readonly to: string;
}

const kinds: Readonly<Record<string, FunctionKind>> = {
  a: "aggregate",
  f: "function",
  p: "procedure",
  w: "window",
};
const volatilities: Readonly<Record<string, Volatility>> = {
  i: "immutable",
  s: "stable",
  v: "volatile",
};
const modes: Readonly<Record<string, ArgumentMode>> = {
  b: "inout",
  i: "in",
  o: "out",
  t: "table",
  v: "variadic",
};
const contexts = { a: "assignment", e: "explicit", i: "implicit" } as const;
const methods: Readonly<Record<string, CastMethod>> = { b: "binary", f: "function", i: "inout" };

const words = (text: string | undefined): readonly string[] =>
  text === undefined || text === "" ? [] : text.split(" ");
const optional = (text: string | undefined): string | undefined =>
  text === undefined || text === "" ? undefined : text;

/** Decodes a table once, on the first call. */
const lazy = <A>(decode: () => readonly A[]): (() => readonly A[]) => {
  let decoded: readonly A[] | undefined;
  return () => (decoded ??= decode());
};

/** Functions, aggregates, window functions and procedures, sorted by name. */
export const builtinFunctions = lazy((): readonly BuiltinFunction[] =>
  functionsRows.map((row) => {
    const [
      name,
      kind,
      args,
      all,
      argModes,
      names,
      variadic,
      defaults,
      result,
      setReturning,
      volatility,
    ] = row.split("\t");
    return {
      allArgumentTypes: words(all === "" ? args : all),
      argumentModes: [...(argModes ?? "")].map((mode) => modes[mode]!),
      argumentNames: names === undefined || names === "" ? [] : names.split(","),
      argumentTypes: words(args),
      defaults: Number(defaults),
      kind: kinds[kind!]!,
      name: name!,
      result: result!,
      setReturning: setReturning === "1",
      variadic: optional(variadic),
      volatility: volatilities[volatility!]!,
    };
  }),
);

export const builtinOperators = lazy((): readonly BuiltinOperator[] =>
  operatorsRows.map((row) => {
    const [name, left, right, result] = row.split("\t");
    return { left: optional(left), name: name!, result: result!, right: optional(right) };
  }),
);

export const builtinCasts = lazy((): readonly BuiltinCast[] =>
  castsRows.map((row) => {
    const [source, target, context, method] = row.split("\t");
    return {
      context: contexts[context as keyof typeof contexts],
      method: methods[method!]!,
      source: source!,
      target: target!,
    };
  }),
);

export const builtinTypes = lazy((): readonly BuiltinType[] =>
  typesRows.map((row) => {
    const [name, category, preferred, element, array, typtype, collatable, typlen, byval, align] =
      row.split("\t");
    return {
      array: optional(array),
      category: category!,
      collatable: collatable === "1",
      element: optional(element),
      name: name!,
      preferred: preferred === "1",
      typalign: align!,
      typbyval: byval === "1",
      typlen: Number(typlen),
      typtype: typtype!,
    };
  }),
);

const initialKey = (kind: AccessKind, name: string, args: readonly string[]): string =>
  JSON.stringify([kind, name, ...args]);

let initialLists: ReadonlyMap<string, readonly AccessItem[]> | undefined;

/**
 * The initial list of a routine, type or language of the catalog (`ownerPlaceholder` as the
 * owner); `undefined` when it has the default of its kind. `argumentTypes` are a routine's input
 * types.
 */
export const builtinInitialAccess = (
  kind: AccessKind,
  name: string,
  argumentTypes: readonly string[] = [],
): readonly AccessItem[] | undefined =>
  (initialLists ??= new Map(
    initialPrivilegesRows.map((row) => {
      const [rowKind, rowName, args, items] = row.split("\t");
      return [initialKey(rowKind as AccessKind, rowName!, words(args)), initialList(words(items))];
    }),
  )).get(initialKey(kind, name, argumentTypes));

/** The languages that are not extension members (`pg_language` without an `e` dependency). */
export const builtinLanguages = lazy((): readonly BuiltinLanguage[] =>
  languagesRows.map((row) => {
    const [name, trusted] = row.split("\t");
    return { name: name!, trusted: trusted === "1" };
  }),
);

/** The access methods of `pg_am`: index and table methods, with their handler. */
export const builtinAccessMethods = lazy((): readonly BuiltinAccessMethod[] =>
  accessMethodsRows.map((row) => {
    const [name, type, handler] = row.split("\t");
    return { handler: handler!, name: name!, type: type === "index" ? "index" : "table" };
  }),
);

/** The operator families of `pg_catalog` (`pg_opfamily`), with their access method. */
export const builtinOperatorFamilies = lazy((): readonly BuiltinOperatorFamily[] =>
  operatorFamiliesRows.map((row) => {
    const [name, method] = row.split("\t");
    return { method: method!, name: name! };
  }),
);

/** The conversions of `pg_conversion`, with the encodings they convert between. */
export const builtinConversions = lazy((): readonly BuiltinConversion[] =>
  conversionsRows.map((row) => {
    const [name, namespace, from, to, fn, isDefault] = row.split("\t");
    return {
      default: isDefault === "1",
      from: from!,
      function: fn!,
      name: name!,
      namespace: namespace!,
      to: to!,
    };
  }),
);

/** The canonical names of the server encodings, `pg_encoding_to_char(i)` for `i` in 0..63. */
export const builtinEncodings = lazy((): readonly string[] => encodingsRows);

export interface BuiltinTextSearchParser {
  /** `prsend`. */
  readonly end: string;
  /** `prstoken`, the `GETTOKEN` function. */
  readonly gettoken: string;
  /** `prsheadline`; absent for a parser without `HEADLINE`. */
  readonly headline: string | undefined;
  /** `prslextype`, the `LEXTYPES` function. */
  readonly lextypes: string;
  readonly name: string;
  /** `prsstart`. */
  readonly start: string;
}

export interface BuiltinTextSearchTemplate {
  /** `tmplinit`; absent for a template without `INIT`. */
  readonly init: string | undefined;
  /** `tmpllexize`. */
  readonly lexize: string;
  readonly name: string;
}

export interface BuiltinTextSearchDictionary {
  readonly name: string;
  /** `dictinitoption` as stored (`language = 'english'`); absent when the dictionary has none. */
  readonly options: string | undefined;
  /** The name of `dicttemplate`. */
  readonly template: string;
}

export interface BuiltinTextSearchMapping {
  readonly dictionary: string;
  /** `mapseqno`: the order of the dictionaries of one token. */
  readonly sequence: number;
  /** The token alias of `ts_token_type(parser)` that `maptokentype` names. */
  readonly token: string;
}

export interface BuiltinTextSearchConfiguration {
  /** The mappings of the configuration, sorted by token alias, then by `sequence`. */
  readonly mappings: readonly BuiltinTextSearchMapping[];
  readonly name: string;
  /** The name of `cfgparser`. */
  readonly parser: string;
}

export interface BuiltinTextSearchTokenType {
  readonly alias: string;
  /** `tokid` of `ts_token_type('default')`. */
  readonly id: number;
}

/** The text search parsers of `pg_catalog` (`pg_ts_parser`), with their functions. */
export const builtinTextSearchParsers = lazy((): readonly BuiltinTextSearchParser[] =>
  textSearchParsersRows.map((row) => {
    const [name, start, gettoken, end, headline, lextypes] = row.split("\t");
    return {
      end: end!,
      gettoken: gettoken!,
      headline: optional(headline),
      lextypes: lextypes!,
      name: name!,
      start: start!,
    };
  }),
);

/** The text search templates of `pg_catalog` (`pg_ts_template`), with their functions. */
export const builtinTextSearchTemplates = lazy((): readonly BuiltinTextSearchTemplate[] =>
  textSearchTemplatesRows.map((row) => {
    const [name, init, lexize] = row.split("\t");
    return { init: optional(init), lexize: lexize!, name: name! };
  }),
);

/** The text search dictionaries of `pg_catalog` (`pg_ts_dict`), with their template. */
export const builtinTextSearchDictionaries = lazy((): readonly BuiltinTextSearchDictionary[] =>
  textSearchDictionariesRows.map((row) => {
    const [name, template, options] = row.split("\t");
    return { name: name!, options: optional(options), template: template! };
  }),
);

/**
 * The text search configurations of `pg_catalog` (`pg_ts_config`), with their parser and their
 * mappings (`pg_ts_config_map`), which are sorted by token alias and then by sequence number.
 */
export const builtinTextSearchConfigurations = lazy(
  (): readonly BuiltinTextSearchConfiguration[] => {
    const mappings = new Map<string, BuiltinTextSearchMapping[]>();
    for (const row of textSearchMappingsRows) {
      const [configuration, token, sequence, dictionary] = row.split("\t");
      const list = mappings.get(configuration!) ?? [];
      list.push({ dictionary: dictionary!, sequence: Number(sequence), token: token! });
      mappings.set(configuration!, list);
    }
    return textSearchConfigurationsRows.map((row) => {
      const [name, parser] = row.split("\t");
      const ordered = (mappings.get(name!) ?? []).toSorted((left, right) =>
        left.token === right.token
          ? left.sequence - right.sequence
          : left.token < right.token
            ? -1
            : 1,
      );
      return { mappings: ordered, name: name!, parser: parser! };
    });
  },
);

/** The token types of `ts_token_type('default')`, in `tokid` order. */
export const builtinTextSearchTokenTypes = lazy((): readonly BuiltinTextSearchTokenType[] =>
  textSearchTokenTypesRows
    .map((row) => {
      const [id, alias] = row.split("\t");
      return { alias: alias!, id: Number(id) };
    })
    .toSorted((left, right) => left.id - right.id),
);

/**
 * `pg_encname_tbl` of PostgreSQL 18.7 (`src/common/encnames.c`): each name `clean_encoding_name`
 * produces (lowercase ASCII letters and digits) to its canonical encoding name. It holds the
 * canonical names too, and the aliases (`unicode`, `latin1`, `win1251`, `sjis`…). The table was
 * taken from the 18.7 binary's strings and the engine accepts exactly these names; the native
 * test asserts each alias.
 */
export const encodingNameTable: ReadonlyMap<string, string> = new Map([
  ["abc", "WIN1258"],
  ["alt", "WIN866"],
  ["big5", "BIG5"],
  ["euccn", "EUC_CN"],
  ["eucjis2004", "EUC_JIS_2004"],
  ["eucjp", "EUC_JP"],
  ["euckr", "EUC_KR"],
  ["euctw", "EUC_TW"],
  ["gb18030", "GB18030"],
  ["gbk", "GBK"],
  ["iso88591", "LATIN1"],
  ["iso88592", "LATIN2"],
  ["iso88593", "LATIN3"],
  ["iso88594", "LATIN4"],
  ["iso88595", "ISO_8859_5"],
  ["iso88596", "ISO_8859_6"],
  ["iso88597", "ISO_8859_7"],
  ["iso88598", "ISO_8859_8"],
  ["iso88599", "LATIN5"],
  ["iso885910", "LATIN6"],
  ["iso885913", "LATIN7"],
  ["iso885914", "LATIN8"],
  ["iso885915", "LATIN9"],
  ["iso885916", "LATIN10"],
  ["johab", "JOHAB"],
  ["koi8", "KOI8R"],
  ["koi8r", "KOI8R"],
  ["koi8u", "KOI8U"],
  ["latin1", "LATIN1"],
  ["latin2", "LATIN2"],
  ["latin3", "LATIN3"],
  ["latin4", "LATIN4"],
  ["latin5", "LATIN5"],
  ["latin6", "LATIN6"],
  ["latin7", "LATIN7"],
  ["latin8", "LATIN8"],
  ["latin9", "LATIN9"],
  ["latin10", "LATIN10"],
  ["mskanji", "SJIS"],
  ["muleinternal", "MULE_INTERNAL"],
  ["shiftjis", "SJIS"],
  ["shiftjis2004", "SHIFT_JIS_2004"],
  ["sjis", "SJIS"],
  ["sqlascii", "SQL_ASCII"],
  ["tcvn", "WIN1258"],
  ["tcvn5712", "WIN1258"],
  ["uhc", "UHC"],
  ["unicode", "UTF8"],
  ["utf8", "UTF8"],
  ["vscii", "WIN1258"],
  ["win", "WIN1251"],
  ["win866", "WIN866"],
  ["win874", "WIN874"],
  ["win932", "SJIS"],
  ["win936", "GBK"],
  ["win949", "UHC"],
  ["win950", "BIG5"],
  ["win1250", "WIN1250"],
  ["win1251", "WIN1251"],
  ["win1252", "WIN1252"],
  ["win1253", "WIN1253"],
  ["win1254", "WIN1254"],
  ["win1255", "WIN1255"],
  ["win1256", "WIN1256"],
  ["win1257", "WIN1257"],
  ["win1258", "WIN1258"],
  ["windows866", "WIN866"],
  ["windows874", "WIN874"],
  ["windows932", "SJIS"],
  ["windows936", "GBK"],
  ["windows949", "UHC"],
  ["windows950", "BIG5"],
  ["windows1250", "WIN1250"],
  ["windows1251", "WIN1251"],
  ["windows1252", "WIN1252"],
  ["windows1253", "WIN1253"],
  ["windows1254", "WIN1254"],
  ["windows1255", "WIN1255"],
  ["windows1256", "WIN1256"],
  ["windows1257", "WIN1257"],
  ["windows1258", "WIN1258"],
]);

/** PostgreSQL's `NAMEDATALEN`: a name of this many bytes or more is not an encoding. */
const maxEncodingNameBytes = 64;

/**
 * The canonical name of the encoding `written` names, as `pg_char_to_encoding` reads it: the
 * name is compared case-insensitively and without its non-alphanumeric characters (`UTF-8`,
 * `utf_8`, `Unicode`). `undefined` for a name that names no encoding.
 */
export const encodingName = (written: string): string | undefined => {
  if (new TextEncoder().encode(written).length >= maxEncodingNameBytes) {
    return undefined;
  }
  return encodingNameTable.get(written.replace(/[^A-Za-z0-9]/g, "").toLowerCase());
};

/**
 * The names of the configuration parameters of `pg_settings`, in PostgreSQL's spelling (`DateStyle`,
 * `TimeZone`), without the names of loadable modules, which contain a dot.
 */
export const builtinSettings = lazy((): readonly string[] =>
  settingsRows.map((row) => row.split("\t")[0]!),
);

let settingContexts: ReadonlyMap<string, string> | undefined;

/** The `pg_settings.context` of each name of `builtinSettings`, decoded once. */
export const builtinSettingContexts = (): ReadonlyMap<string, string> =>
  (settingContexts ??= new Map(
    settingsRows.map((row) => {
      const [name, context] = row.split("\t");
      return [name!, context!];
    }),
  ));

/** A row of `pg_settings`: what a value of the parameter is checked against. */
export interface BuiltinSettingParameter {
  /** Absent where it depends on the platform or the build. */
  readonly bootValue?: string;
  readonly context: string;
  readonly enumValues?: readonly string[];
  readonly max?: number;
  readonly min?: number;
  readonly type: "bool" | "enum" | "integer" | "real" | "string";
  /** The base unit of a number, such as `kB` or `8kB`. */
  readonly unit?: string;
}

let settingParameters: ReadonlyMap<string, BuiltinSettingParameter> | undefined;

/** The parameter of each name of `builtinSettings`, decoded once. An empty field is absent. */
export const builtinSettingParameters = (): ReadonlyMap<string, BuiltinSettingParameter> =>
  (settingParameters ??= new Map(
    settingsRows.map((row) => {
      const [name, context, type, unit, min, max, values, boot] = row.split("\t");
      return [
        name!,
        {
          context: context!,
          type: type as BuiltinSettingParameter["type"],
          ...(unit ? { unit } : {}),
          ...(min ? { min: Number(min) } : {}),
          ...(max ? { max: Number(max) } : {}),
          ...(values ? { enumValues: values.split(",") } : {}),
          ...(boot ? { bootValue: boot } : {}),
        },
      ];
    }),
  ));

/** The predefined roles of `pg_authid` (`pg_database_owner`, `pg_read_all_data`, …; ADR 0074 Decision 3.2). */
export const builtinRoles = lazy((): readonly string[] => rolesRows);

const namesOf = (rows: readonly string[], kinds: string): Set<string> =>
  new Set(
    rows.flatMap((row) => {
      const [name, kind] = row.split("\t");
      return kinds.includes(kind!) ? [name!] : [];
    }),
  );

let functionNames: ReadonlySet<string> | undefined;
let aggregateNames: ReadonlySet<string> | undefined;

/** The distinct names of the functions, aggregates, window functions and procedures. */
export const builtinFunctionNames = (): ReadonlySet<string> =>
  (functionNames ??= namesOf(functionsRows, "afpw"));

/** The names of the aggregates, which a trigger condition and a recursive term cannot call. */
export const builtinAggregateNames = (): ReadonlySet<string> =>
  (aggregateNames ??= namesOf(functionsRows, "a"));

/**
 * The C names of the built-in functions (`prosrc` of the `internal` language): what
 * `LANGUAGE internal AS 'name'` can name. They are not always `proname`s (`window_row_number`).
 */
export const builtinInternalNames = lazy((): readonly string[] => internalsRows);

let internalNames: ReadonlySet<string> | undefined;

/** `builtinInternalNames` as a set. */
export const builtinInternalNameSet = (): ReadonlySet<string> =>
  (internalNames ??= new Set(builtinInternalNames()));

let windowNames: ReadonlySet<string> | undefined;
let plainNames: ReadonlySet<string> | undefined;

/** The names of the window functions (`prokind = 'w'`). */
export const builtinWindowNames = (): ReadonlySet<string> =>
  (windowNames ??= namesOf(functionsRows, "w"));

/** The names of the ordinary functions and procedures. */
export const builtinPlainNames = (): ReadonlySet<string> =>
  (plainNames ??= namesOf(functionsRows, "fp"));

/**
 * The built-in ordered-set and hypothetical-set aggregates (`aggkind` of `o` and `h` in
 * `pg_aggregate`, which the generated catalog does not hold); a native test asserts them.
 */
export const orderedSetAggregates: ReadonlySet<string> = new Set([
  "cume_dist",
  "dense_rank",
  "mode",
  "percent_rank",
  "percentile_cont",
  "percentile_disc",
  "rank",
]);
