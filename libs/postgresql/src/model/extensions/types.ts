// The extension types of ADR 0026 Decision 3 in a statement: their resolution against the declared
// extensions, and the model form of their names.
import type { DatabaseExtension } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { isBuiltinTypeName, isUserTypeName } from "../../codecs/type-name.ts";
import { defaultNamespace } from "../identity.ts";
import { extensionType } from "./catalog.ts";
import { extensionSchema } from "./declarations.ts";

/** The extensions a statement's types and calls can resolve to. */
export interface ExtensionScope {
  /** Whether the document declares the extension anywhere, managed or external. */
  readonly declared: (extension: string) => boolean;
  /** The extension of that name declared before the statement, managed or external. */
  readonly earlier: (extension: string) => DatabaseExtension | undefined;
  /** Told each declared extension that provides an object a statement names. */
  readonly used?: (extension: DatabaseExtension) => void;
}

/** An `UndeclaredType` problem, with the column whose type or expression holds the type. */
export interface ExtensionTypeProblem {
  readonly column?: string;
  readonly message: string;
}

type Record_ = Readonly<Record<string, unknown>>;

/** `name` as a statement writes it, for messages. */
const written = (name: string): string =>
  /^[a-z_][a-z0-9_$]*$/.test(name) ? name : `"${name.replaceAll('"', '""')}"`;

/** A type name as written: qualified unless the schema is `public`. */
const extensionTypeText = (schema: string, name: string): string =>
  schema === defaultNamespace ? name : `${written(schema)}.${name}`;

/**
 * The problem of one type name, or `undefined` when it is built-in or resolves: unqualified, the
 * type needs its extension in `public`; qualified, the qualifier must be the extension's schema;
 * and the extension must be declared before the statement.
 */
const extensionTypeProblem = (
  type: { readonly name: string; readonly schema?: string },
  scope: ExtensionScope,
): string | undefined => {
  if (isBuiltinTypeName(type) && type.schema === undefined) {
    return undefined;
  }
  const provided = extensionType(type.name);
  if (provided === undefined) {
    return undefined;
  }
  const extension = provided.extension.name;
  const text = type.schema === undefined ? type.name : `${type.schema}.${type.name}`;
  const found = scope.earlier(extension);
  if (found === undefined) {
    return scope.declared(extension)
      ? `Type ${text} is provided by extension ${extension}, which is declared later; declare an extension before the statements that use its types`
      : `Type ${text} is provided by extension ${extension}, which no CREATE EXTENSION or DECLARE EXTERNAL EXTENSION declares`;
  }
  const schema = extensionSchema(found);
  // `pg_catalog` is on every search path: an unqualified name reaches it.
  if (schema !== (type.schema ?? (schema === "pg_catalog" ? schema : defaultNamespace))) {
    return `Type ${text}: extension ${extension} is in schema ${schema}; write ${extensionTypeText(schema, type.name)}`;
  }
  scope.used?.(found);
  return undefined;
};

/** The column a node belongs to: a table or external table column. */
const columnOf = (node: Record_): string | undefined =>
  (node["_tag"] === "ColumnDefinition" || node["_tag"] === "Column") &&
  typeof node["name"] === "string"
    ? node["name"]
    : undefined;

/**
 * The statement with every type name in its model form, and the problems of its extension types.
 * Every `type` field of the PostgreSQL ASTs holds a type name: column, argument, result, sequence,
 * cast and typed literal types. The model form drops the `public` qualifier, as `format_type` and
 * `pg_get_expr` write it under the migrations' `search_path`, so `x::citext` and
 * `x::public.citext` are one value.
 */
export const resolveExtensionTypes = <T>(
  statement: T,
  scope: ExtensionScope,
): {
  readonly problems: readonly ExtensionTypeProblem[];
  readonly statement: T;
} => {
  const problems: ExtensionTypeProblem[] = [];
  const seen = new Set<string>();
  const check = (type: Record_, column: string | undefined): Record_ => {
    // User types keep their schema: `resolveUserTypes` resolves them (ADR 0028).
    if (typeof type["name"] !== "string" || isUserTypeName(type)) {
      return type;
    }
    const schema = type["schema"];
    const message = extensionTypeProblem(
      {
        name: type["name"],
        ...(typeof schema === "string" ? { schema } : {}),
      },
      scope,
    );
    const key = JSON.stringify([message, column ?? null]);
    if (message !== undefined && !seen.has(key)) {
      seen.add(key);
      problems.push({ message, ...(column === undefined ? {} : { column }) });
    }
    if (schema === defaultNamespace) {
      const { schema: _schema, ...rest } = type;
      return rest;
    }
    return type;
  };
  const walk = (value: unknown, column: string | undefined): unknown => {
    if (Array.isArray(value)) {
      return value.map((item) => walk(item, column));
    }
    if (!isRecord(value)) {
      return value;
    }
    const owner = columnOf(value) ?? column;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        key === "type" && isRecord(item) ? check(item, owner) : walk(item, owner),
      ]),
    );
  };
  return { problems, statement: walk(statement, undefined) as T };
};
