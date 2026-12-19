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

/** What one declared extension makes available (ADR 0026 Decision 3). */
export interface ExtensionEntry {
  /** The index access methods it provides. */
  readonly accessMethods: readonly string[];
  /** The comment `CREATE EXTENSION` gives it, from its control file (ADR 0029 Decision 1). */
  readonly comment: string;
  /** `pg_available_extensions.default_version` of PostgreSQL 18.7: what `UPDATE` without `TO` installs. */
  readonly defaultVersion: string;
  readonly functions: readonly ExtensionFunction[];
  readonly name: string;
  readonly operatorClasses: readonly ExtensionOperatorClass[];
  /** Whether `ALTER EXTENSION … SET SCHEMA` is allowed (`pg_available_extension_versions.relocatable`). */
  readonly relocatable: boolean;
  readonly requires: readonly string[];
  /**
   * The schema the control file fixes (`pg_available_extension_versions.schema`); absent when
   * `CREATE EXTENSION` chooses it (ADR 0073 Decision 15.3).
   */
  readonly schema?: string;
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
