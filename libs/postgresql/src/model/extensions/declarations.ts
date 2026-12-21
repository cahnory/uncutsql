// The extension declarations of ADR 0026 Decisions 1 to 3: the model of `CREATE EXTENSION` and
// `DECLARE EXTERNAL EXTENSION`, their diagnostics, and the statements that write a model back.
import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseExtension, DatabaseSchema } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { CreateExtension } from "../../codecs/create-extension.ts";
import type { DeclareExternalExtension } from "../../codecs/declare-external.ts";
import type { DropExtension } from "../../codecs/drop-objects.ts";
import type { Statement } from "../../codecs/schema.ts";
import { defaultNamespace, maxNameBytes, nameTooLong } from "../identity.ts";
import { extensionByName } from "./catalog.ts";
import type { ExtensionEntry } from "./entry.ts";

/** A problem of a declaration; `code` is the diagnostic code. */
export interface ExtensionProblem {
  readonly code: string;
  readonly message: string;
}

type CatalogLookup = (name: string) => ExtensionEntry | undefined;

/**
 * The extension that every PostgreSQL model holds from the start, like `public` (ADR 0061
 * Decision 13.4): `plpgsql`, with no version, no comment and no schema, because it is not
 * relocatable and always lives in `pg_catalog`, which no document declares (core refuses an
 * extension in an undeclared namespace). `DROP EXTENSION` removes it and `CREATE EXTENSION
 * plpgsql` adds it back.
 */
export const defaultExtension: DatabaseExtension = Object.freeze({ name: "plpgsql" });

/**
 * Whether one of `declared` (managed or external) is an extension the catalog does not list. The
 * names of the kinds such an extension may create (languages, wrappers, text search objects,
 * operator classes, access methods) that resolve nowhere are then recorded as written (ADR 0073
 * Decision 15.2 (b)): `DECLARE EXTERNAL` has none of these kinds. `plpgsql` is the default entry.
 */
export const declaresUnlistedExtension = (declared: readonly DatabaseExtension[]): boolean =>
  declared.some(
    (extension) =>
      extension.name !== defaultExtension.name && extensionByName(extension.name) === undefined,
  );

/** The schema `plpgsql` is installed in. */
const defaultExtensionSchema = "pg_catalog";

/**
 * The schema the control file of `name` fixes (ADR 0073 Decision 15.3): `pg_catalog` for `plpgsql`,
 * the entry's `schema` for a catalog extension that has one, `undefined` when `CREATE EXTENSION`
 * chooses it.
 */
export const fixedExtensionSchema = (name: string): string | undefined =>
  name === defaultExtension.name ? defaultExtensionSchema : extensionByName(name)?.schema;

/** Whether `extension` is the default entry, as the replay of an empty document holds it. */
export const isDefaultExtension = (extension: DatabaseExtension): boolean =>
  extension.name === defaultExtension.name &&
  extension.schema === undefined &&
  extension.version === undefined;

/** The schema an extension is installed in; a schema-less entry is in its fixed schema, else the default one. */
export const extensionSchema = (extension: DatabaseExtension): string =>
  extension.schema ?? fixedExtensionSchema(extension.name) ?? defaultNamespace;

/** `name` as a statement writes it, for messages. */
export const writtenName = (name: string): string =>
  /^[a-z_][a-z0-9_$]*$/.test(name) ? name : `"${name.replaceAll('"', '""')}"`;

/**
 * The model of a declaration. Without `SCHEMA` the extension is in `public` (P3), except one whose
 * control file fixes a schema, such as `plpgsql` (`pg_catalog`): it is recorded without its schema,
 * also when `CASCADE` makes PostgreSQL ignore a `SCHEMA` that names another one.
 */
export const extensionModel = (
  statement: CreateExtension | DeclareExternalExtension,
): DatabaseExtension => {
  const fixed = fixedExtensionSchema(statement.name);
  const cascaded = statement._tag === "CreateExtension" && statement.cascade === true;
  return {
    name: statement.name,
    ...(fixed !== undefined && (cascaded || (statement.schema ?? fixed) === fixed)
      ? {}
      : { schema: statement.schema ?? defaultNamespace }),
    ...(statement.version === undefined ? {} : { version: statement.version.value }),
  };
};

/** The diagnostics of one declaration that need no other statement. */
export const extensionProblems = (extension: DatabaseExtension): readonly ExtensionProblem[] => {
  const problems: ExtensionProblem[] = [];
  for (const name of new Set([extension.name, extension.schema])) {
    if (name !== undefined && nameTooLong(name)) {
      problems.push({
        code: "NameTooLong",
        message: `Name ${JSON.stringify(name)} in extension ${extension.name} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
      });
    }
  }
  return problems;
};

/** One `ExtensionRequirementMissing` per required extension that no declaration provides. */
export const requirementProblems = (
  declared: readonly DatabaseExtension[],
  lookup: CatalogLookup = extensionByName,
): readonly (ExtensionProblem & { readonly extension: DatabaseExtension })[] => {
  const names = new Set(declared.map((extension) => extension.name));
  return declared.flatMap((extension) =>
    (lookup(extension.name)?.requires ?? [])
      .filter((required) => !names.has(required))
      .map((required) => ({
        code: "ExtensionRequirementMissing",
        extension,
        message: `Extension ${extension.name} requires extension ${required}; declare it with CREATE EXTENSION ${writtenName(required)}`,
      })),
  );
};

/** The catalog extensions that `extension` requires, recursively, in the order they install. */
export const requiredExtensions = (
  extension: string,
  lookup: CatalogLookup = extensionByName,
): readonly string[] =>
  (lookup(extension)?.requires ?? []).flatMap((required) => [
    ...requiredExtensions(required, lookup),
    required,
  ]);

/**
 * Where a schema document first declares each extension, as a statement index: an extension's
 * objects can only be used by later statements (ADR 0026 Decision 1). `CREATE EXTENSION … CASCADE`
 * declares the extensions the catalog says it requires (ADR 0061 Decision 13.1).
 */
export const extensionPositions = (
  statements: readonly Statement[],
): ReadonlyMap<string, number> => {
  const positions = new Map<string, number>();
  for (const [position, statement] of statements.entries()) {
    // `CREATE LANGUAGE name` without a handler is `CREATE EXTENSION name` (ADR 0073 Decision 6.1).
    const declares =
      statement._tag === "CreateExtension" ||
      statement._tag === "DeclareExternalExtension" ||
      (statement._tag === "CreateLanguage" && statement.handler === undefined);
    if (!declares) {
      continue;
    }
    const names =
      statement._tag === "CreateExtension" && statement.cascade === true
        ? [...requiredExtensions(statement.name), statement.name]
        : [statement.name];
    for (const name of names) {
      if (!positions.has(name)) {
        positions.set(name, position);
      }
    }
  }
  return positions;
};

const byName = (left: DatabaseExtension, right: DatabaseExtension): number =>
  left.name < right.name ? -1 : left.name > right.name ? 1 : 0;

/** The canonical order: each extension after those it requires, otherwise by name. */
export const orderExtensions = (
  extensions: readonly DatabaseExtension[],
  lookup: CatalogLookup = extensionByName,
): readonly DatabaseExtension[] => {
  const sorted = extensions.toSorted(byName);
  const ordered: DatabaseExtension[] = [];
  const seen = new Set<DatabaseExtension>();
  const visit = (extension: DatabaseExtension) => {
    if (seen.has(extension)) {
      return;
    }
    seen.add(extension);
    const requires = lookup(extension.name)?.requires ?? [];
    sorted.filter((item) => requires.includes(item.name)).forEach(visit);
    ordered.push(extension);
  };
  sorted.forEach(visit);
  return ordered;
};

// From the model back to the AST.

const isExtensionList = (value: unknown): boolean =>
  value === undefined ||
  (Array.isArray(value) &&
    value.every(
      (item) =>
        isRecord(item) &&
        typeof item["name"] === "string" &&
        (typeof item["schema"] === "string" ||
          (typeof item["name"] === "string" && fixedExtensionSchema(item["name"]) !== undefined)) &&
        (item["version"] === undefined || typeof item["version"] === "string"),
    ));

const declarationFields = (extension: DatabaseExtension) => ({
  name: extension.name,
  // An extension with a fixed schema is written without `SCHEMA`.
  ...(extension.schema === undefined && fixedExtensionSchema(extension.name) !== undefined
    ? {}
    : { schema: extensionSchema(extension) }),
  ...(extension.version === undefined
    ? {}
    : { version: { kind: "string" as const, value: extension.version } }),
});

/**
 * The extension statements of a model, including a JSON-restored one, in canonical order:
 * `CREATE EXTENSION` for the managed ones, then `DECLARE EXTERNAL EXTENSION`. Malformed lists and
 * an extension without a schema fail with `EncodeError`.
 */
export const extensionStatements = (
  model: DatabaseSchema,
): Effect.Effect<
  readonly (CreateExtension | DeclareExternalExtension | DropExtension)[],
  EncodeError
> => {
  const managed: unknown = model.extensions;
  const external: unknown = model.externals?.extensions;
  if (!isExtensionList(managed) || !isExtensionList(external)) {
    return Effect.fail(
      new EncodeError({
        message:
          "Database model contains malformed extensions: each needs a name and a schema, and its version is text",
      }),
    );
  }
  // The default entry is never written; a model without it starts by dropping it.
  const written = (model.extensions ?? []).filter((extension) => !isDefaultExtension(extension));
  const dropped = !(model.extensions ?? []).some(isDefaultExtension);
  return Effect.succeed([
    ...(dropped
      ? [
          {
            _tag: "DropExtension",
            extensions: [{ name: defaultExtension.name }],
          } satisfies DropExtension,
        ]
      : []),
    ...orderExtensions(written).map((extension): CreateExtension => ({
      _tag: "CreateExtension",
      ifNotExists: false,
      ...declarationFields(extension),
    })),
    ...orderExtensions(model.externals?.extensions ?? []).map(
      (extension): DeclareExternalExtension => ({
        _tag: "DeclareExternalExtension",
        ...declarationFields(extension),
      }),
    ),
  ]);
};
