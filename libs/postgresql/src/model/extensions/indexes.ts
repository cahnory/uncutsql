// The extension index methods and operator classes of ADR 0026 Decision 3 in a `CREATE INDEX`:
// whether the declared extensions provide what the index names, or the default class it relies on.
import { isIndexMethod } from "../../codecs/create-index.ts";
import type { CreateIndex, OperatorClassName } from "../../codecs/create-index.ts";
import { dataTypeLabel, isEnumDataType } from "../data-type.ts";
import { defaultNamespace } from "../identity.ts";
import { termColumn } from "../indexes.ts";
import type { ColumnTypes } from "../indexes.ts";
import {
  extensionColumnDefault,
  findDeclaredClass,
  isOperatorClassOf,
  operatorClassNames,
} from "../operator-classes.ts";
import type { ClassScope } from "../operator-classes.ts";
import {
  accessMethodExtension,
  extensionOperatorClass,
  extensionOperatorClassesNamed,
} from "./catalog.ts";
import { extensionSchema, writtenName } from "./declarations.ts";
import type { ExtensionScope } from "./types.ts";

/** A problem of an index; `code` is the diagnostic code. */
export interface ExtensionIndexProblem {
  readonly code: "UndeclaredIndexMethod" | "UndeclaredOperatorClass";
  readonly column?: string;
  readonly message: string;
}

/** Why `extension` is not declared before the statement. */
const missing = (extension: string, scope: ExtensionScope, objects: string): string =>
  scope.declared(extension)
    ? `which is declared later; declare an extension before the statements that use its ${objects}`
    : `which no CREATE EXTENSION or DECLARE EXTERNAL EXTENSION declares`;

/** `USING method requires extension …`, or `undefined` when the method is available. */
const methodProblem = (method: string, scope: ExtensionScope): string | undefined => {
  const extension = isIndexMethod(method) ? undefined : accessMethodExtension(method)?.name;
  if (extension === undefined) {
    return undefined;
  }
  const found = scope.earlier(extension);
  if (found !== undefined) {
    scope.used?.(found);
    return undefined;
  }
  return scope.declared(extension)
    ? `USING ${method} requires extension ${extension}, ${missing(extension, scope, "index methods")}`
    : `USING ${method} requires extension ${extension}; declare it with CREATE EXTENSION ${writtenName(extension)}`;
};

/**
 * The problem of a written class under `method`, or `undefined`. A built-in class resolves first
 * when unqualified or in `pg_catalog`. A built-in name that no extension provides under this
 * method is left to `methodViolations`.
 */
const classProblem = (
  method: string,
  { name, schema }: OperatorClassName,
  scope: ExtensionScope,
  declared: ClassScope | undefined,
): string | undefined => {
  const inCatalog = schema === undefined || schema === "pg_catalog";
  if (inCatalog && isOperatorClassOf(method, name)) {
    return undefined;
  }
  const text = schema === undefined ? name : `${writtenName(schema)}.${name}`;
  const provided = extensionOperatorClass(method, name);
  if (provided === undefined) {
    if (
      findDeclaredClass(declared, method, { name, ...(schema === undefined ? {} : { schema }) })
    ) {
      return undefined;
    }
    const others = extensionOperatorClassesNamed(name);
    if (inCatalog && operatorClassNames.has(name)) {
      return undefined;
    }
    if (others.length === 0) {
      // A name nothing declares: an unlisted extension may provide it (Decision 15.2 (b)).
      return declared?.unlisted === true
        ? undefined
        : `operator class "${schema === undefined ? name : `${schema}.${name}`}" does not exist for access method "${method}"`;
    }
    const methods = [...new Set(others.map(({ value }) => value.method))];
    return `Operator class ${text} is for access method ${methods.join(" or ")}, not ${method}`;
  }
  const extension = provided.extension.name;
  const found = scope.earlier(extension);
  if (found === undefined) {
    // A built-in name of another method exists for this one only with the extension.
    const subject =
      inCatalog && operatorClassNames.has(name)
        ? `does not exist for access method ${method} without extension ${extension}`
        : `is provided by extension ${extension}`;
    return `Operator class ${text} ${subject}, ${missing(extension, scope, "operator classes")}`;
  }
  const actual = extensionSchema(found);
  // `pg_catalog` is on every search path: an unqualified name reaches it.
  if (actual !== (schema ?? (actual === "pg_catalog" ? actual : defaultNamespace))) {
    return `Operator class ${text}: extension ${extension} is in schema ${actual}; write ${actual === defaultNamespace ? name : `${writtenName(actual)}.${name}`}`;
  }
  scope.used?.(found);
  return undefined;
};

/**
 * The extension a written class of `method` names, whether or not it is declared, or `undefined`
 * for a built-in or unknown class. A class of another method still names its extension.
 */
export const writtenClassExtension = (
  method: string,
  { name, schema }: OperatorClassName,
): string | undefined => {
  const inCatalog = schema === undefined || schema === "pg_catalog";
  if (inCatalog && isOperatorClassOf(method, name)) {
    return undefined;
  }
  const provided = extensionOperatorClass(method, name);
  if (provided !== undefined) {
    return provided.extension.name;
  }
  return inCatalog && operatorClassNames.has(name)
    ? undefined
    : extensionOperatorClassesNamed(name)[0]?.extension.name;
};

/**
 * The problems of an index's access method and operator classes against the extensions declared
 * before it. A column term without a class needs the extension that provides the default class of
 * its type, when no built-in default exists. Expression terms have no known type.
 */
export const indexExtensionProblems = (
  statement: CreateIndex,
  scope: ExtensionScope,
  columnTypes: ColumnTypes,
  declared?: ClassScope,
): readonly ExtensionIndexProblem[] => {
  const method = statement.method ?? "btree";
  const unavailable = methodProblem(method, scope);
  if (unavailable !== undefined) {
    return [{ code: "UndeclaredIndexMethod", message: unavailable }];
  }
  return statement.terms.flatMap((term): readonly ExtensionIndexProblem[] => {
    const column = termColumn(term.expression);
    const owner = column === undefined ? {} : { column };
    if (term.opclass !== undefined) {
      const message = classProblem(method, term.opclass, scope, declared);
      return message === undefined ? [] : [{ code: "UndeclaredOperatorClass", message, ...owner }];
    }
    const type = column === undefined ? undefined : columnTypes(column);
    const fallback =
      type === undefined ? undefined : extensionColumnDefault(method, type, declared);
    if (fallback === undefined) {
      return [];
    }
    const provider = scope.earlier(fallback.extension.name);
    if (provider !== undefined) {
      scope.used?.(provider);
      return [];
    }
    const extension = fallback.extension.name;
    const typeText = isEnumDataType(type!) ? dataTypeLabel(type!) : type!.name;
    const subject = `Column ${column} of type ${typeText} has no built-in default operator class for access method ${method}; extension ${extension} provides ${fallback.value.name}`;
    return [
      {
        code: "UndeclaredOperatorClass",
        message: scope.declared(extension)
          ? `${subject}, ${missing(extension, scope, "operator classes")}`
          : `${subject}; declare it with CREATE EXTENSION ${writtenName(extension)}`,
        ...owner,
      },
    ];
  });
};
