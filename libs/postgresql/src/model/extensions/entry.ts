import type { AccessItem, AccessKind } from "../access-lists.ts";

/** The accepted type modifiers of an extension type: none, or one integer within bounds. */
export type ExtensionTypeModifier =
  | "none"
  | { readonly kind: "positive integer"; readonly max: number; readonly min: number };

export interface ExtensionType {
  /** Whether PostgreSQL has an array type for it. */
  readonly arrays: boolean;
  readonly modifier: ExtensionTypeModifier;
  readonly name: string;
  /** `pg_type.typstorage` of the type, the default storage of a column of it (ADR 0056 Decision 2.3). */
  readonly storage: "EXTENDED" | "EXTERNAL" | "MAIN" | "PLAIN";
}

export type ExtensionVolatility = "immutable" | "stable" | "volatile";

/** One overload of a function callable from SQL. */
export interface ExtensionFunction {
  readonly aggregate?: true;
  /** The input argument types, as `format_type` writes them under `search_path = public`. */
  readonly arguments: readonly string[];
  /** How many trailing arguments have a default. */
  readonly defaults?: number;
  readonly name: string;
  /** As `pg_get_function_result` writes it, for example `SETOF record`. */
  readonly result: string;
  readonly variadic?: true;
  readonly volatility: ExtensionVolatility;
}

export interface ExtensionOperatorClass {
  /** Whether it is the default class of its method for `input`. */
  readonly default: boolean;
  /** `format_type(opcintype)`. */
  readonly input: string;
  readonly method: string;
  readonly name: string;
}

/** An operator the extension creates; types as `format_type` writes them under `search_path = public`. */
export interface ExtensionOperator {
  /** The left operand, `null` for a prefix operator. */
  readonly left: string | null;
  readonly name: string;
  readonly result: string;
  readonly right: string;
}

export interface ExtensionOperatorFamily {
  readonly method: string;
  readonly name: string;
}

/** A cast the extension creates, as `BuiltinCast` records one. */
export interface ExtensionCast {
  readonly context: "assignment" | "explicit" | "implicit";
  readonly method: "binary" | "function" | "inout";
  readonly source: string;
  readonly target: string;
}

export interface ExtensionLanguage {
  readonly name: string;
  readonly trusted: boolean;
}

/** A foreign data wrapper; `handler` and `validator` as `regproc` writes them, absent when it has none. */
export interface ExtensionForeignDataWrapper {
  readonly handler?: string;
  readonly name: string;
  readonly validator?: string;
}

export interface ExtensionTextSearchObject {
  readonly kind: "configuration" | "dictionary" | "parser" | "template";
  readonly name: string;
}

/** The initial access list of a member that differs from its kind's default (`pg_init_privs`). */
export interface ExtensionInitialAccess {
  /** The input argument types of a routine, as `ExtensionFunction.arguments`. */
  readonly arguments?: readonly string[];
  /** With `ownerPlaceholder` as the owner. */
  readonly items: readonly AccessItem[];
  readonly kind: AccessKind;
  readonly name: string;
}

/** A relation the extension creates, listed for privileges only. */
export interface ExtensionRelation {
  /** The column names, for a relation PostgreSQL grants per column on. */
  readonly columns?: readonly string[];
  readonly kind: "materialized view" | "sequence" | "table" | "view";
  readonly name: string;
}

/** What one declared extension makes available (ADR 0026 Decision 3). */
export interface ExtensionEntry {
  /** The index access methods it provides (no catalog extension provides a table access method). */
  readonly accessMethods: readonly string[];
  readonly casts: readonly ExtensionCast[];
  /** The comment `CREATE EXTENSION` gives it, from its control file (ADR 0029 Decision 1). */
  readonly comment: string;
  /** `pg_available_extensions.default_version` of PostgreSQL 18.7: what `UPDATE` without `TO` installs. */
  readonly defaultVersion: string;
  readonly foreignDataWrappers: readonly ExtensionForeignDataWrapper[];
  readonly functions: readonly ExtensionFunction[];
  readonly initialAccess: readonly ExtensionInitialAccess[];
  readonly languages: readonly ExtensionLanguage[];
  readonly name: string;
  readonly operatorClasses: readonly ExtensionOperatorClass[];
  readonly operatorFamilies: readonly ExtensionOperatorFamily[];
  readonly operators: readonly ExtensionOperator[];
  readonly relations: readonly ExtensionRelation[];
  /** Whether `ALTER EXTENSION … SET SCHEMA` is allowed (`pg_available_extension_versions.relocatable`). */
  readonly relocatable: boolean;
  readonly requires: readonly string[];
  /**
   * The schema the control file fixes (`pg_available_extension_versions.schema`); absent when
   * `CREATE EXTENSION` chooses it (ADR 0073 Decision 15.3).
   */
  readonly schema?: string;
  readonly textSearch: readonly ExtensionTextSearchObject[];
  /** Whether a non-superuser with `CREATE` on the database may create it. */
  readonly trusted: boolean;
  readonly types: readonly ExtensionType[];
}

type FunctionFlags = Pick<ExtensionFunction, "aggregate" | "defaults" | "variadic">;

const functionOf =
  (volatility: ExtensionVolatility) =>
  (
    name: string,
    args: readonly string[],
    result: string,
    flags: FunctionFlags = {},
  ): ExtensionFunction => ({ arguments: args, name, result, volatility, ...flags });

export const immutable = functionOf("immutable");
export const stable = functionOf("stable");
export const volatile = functionOf("volatile");

export const operatorClass = (
  method: string,
  name: string,
  input: string,
  isDefault = false,
): ExtensionOperatorClass => ({ default: isDefault, input, method, name });
