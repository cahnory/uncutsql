import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import type { Readable } from "node:stream";

import { Data, Effect, Result } from "effect";

import { ParseError } from "@uncutsql/codec";
import { checkManagedScope, orderSchemaDocuments, SchemaDiffError } from "@uncutsql/core";
import type { Dialect } from "@uncutsql/core";

import { checkManagedSchemas, loadDialect } from "./plugins.ts";
import { schemaFiles } from "./schema-files.ts";
import type { PluginSelection } from "./shared-config.ts";
import { style } from "./terminal.ts";

export class InputError extends Data.TaggedError("InputError")<{ readonly message: string }> {}

/** Loads the selected dialect and refuses configuration keys that it does not support. */
export const loadConfiguredDialect = (settings: {
  readonly config: { readonly managedSchemas?: readonly string[] };
  readonly dialect: PluginSelection | undefined;
}) =>
  loadDialect(settings.dialect).pipe(
    Effect.flatMap((dialect) => checkManagedSchemas(dialect, settings.config.managedSchemas)),
  );

/**
 * Converts schema files to the desired model, checked against an explicit list of managed schemas
 * under the dialect's `managedSchemaRules`. `loadConfiguredDialect` refuses a list on a dialect
 * without rules.
 */
export const toDesiredSchema = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  ast: Ast,
  managedSchemas: readonly string[] | undefined,
) =>
  Effect.tap(dialect.toDatabaseSchema(ast, "after"), (model) => {
    const rules = dialect.managedSchemaRules;
    const diagnostics = checkManagedScope(
      model,
      managedSchemas && rules ? { names: managedSchemas, rules } : undefined,
    );
    return diagnostics.length ? Effect.fail(new SchemaDiffError({ diagnostics })) : Effect.void;
  });

const readSource = (filename: string, stdin?: Readable) =>
  Effect.tryPromise({
    catch: (cause) =>
      new InputError({
        message: `${filename === "-" ? "<stdin>" : filename}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
    try: async () => {
      if (!stdin) {
        return await readFile(filename, "utf8");
      }
      stdin.setEncoding("utf8");
      let input = "";
      for await (const chunk of stdin) {
        input += chunk;
      }
      return input;
    },
  });

/** The text of a `*.down.sql` file; `undefined` for any other input, directories included. */
export const readStandaloneDown = (path: string) =>
  Effect.gen(function* () {
    if (!basename(path).endsWith(".down.sql")) {
      return undefined;
    }
    const info = yield* Effect.tryPromise({
      catch: (cause) => new InputError({ message: `${path}: ${String(cause)}` }),
      try: () => stat(path),
    });
    if (info.isDirectory()) {
      return undefined;
    }
    return yield* readSource(path);
  });

const readFileWith = (dialect: Dialect<unknown, unknown>, filename: string, stdin: Readable) =>
  Effect.gen(function* () {
    const label = filename === "-" ? "<stdin>" : filename;
    const source = yield* readSource(filename, filename === "-" ? stdin : undefined);
    return yield* dialect.parse(source).pipe(
      Effect.mapError((error) => {
        if (!(error instanceof ParseError)) {
          return new InputError({ message: `${label}: ${error.message}` });
        }
        const line = source.split(/\r\n|\r|\n/)[error.line - 1] ?? "";
        const prefix = line.slice(0, error.column - 1).replace(/[^\t]/g, " ");
        return new InputError({
          message: `${style("bold", `${label}:${error.line}:${error.column}`)}: ${error.message}\n${line}\n${prefix}${style("red", "^")}`,
        });
      }),
    );
  });

const multipartUnsupported = (dialect: Dialect<unknown, unknown>) =>
  new InputError({ message: `Dialect ${dialect.name} does not support multipart schemas` });

/**
 * ADR 0062 Decisions 1 and 4: the load order of the documents of a schema directory, as document
 * indexes. Fails with the cycle message when the files need each other. Without `paths`, files are
 * named `document 1`, `document 2` in the order given. Migrations are never ordered.
 */
export const orderSchemaParts = (
  dialect: Dialect<unknown, unknown>,
  parts: readonly unknown[],
  paths?: readonly string[],
) => {
  const result = orderSchemaDocuments(dialect, parts);
  if (Result.isSuccess(result)) {
    return Effect.succeed(result.success);
  }
  const name = (index: number) => paths?.[index] ?? `document ${index + 1}`;
  const lines = result.failure.steps.map(
    (step) =>
      `  ${name(step.document)} statement ${step.statement + 1} needs ${step.label}, declared in ${name(step.declaredBy)}`,
  );
  return Effect.fail(
    new InputError({
      message: [
        "schema: the files need each other, so no load order declares everything before its use:",
        ...lines,
        "Move one of these statements into the other file, or split a file so that no two files need each other.",
      ].join("\n"),
    }),
  );
};

/** Orders the parts by their dependencies (`orderSchemaParts`), then combines them. */
export const combineSchemaParts = (
  dialect: Dialect<unknown, unknown>,
  parts: readonly unknown[],
  paths?: readonly string[],
) =>
  Effect.gen(function* () {
    if (parts.length === 1) {
      return parts[0];
    }
    if (!dialect.combineSchemas) {
      return yield* multipartUnsupported(dialect);
    }
    const order = yield* orderSchemaParts(dialect, parts, paths);
    return dialect.combineSchemas(order.map((index) => parts[index]));
  });

/** The parsed schema, with its files in the order of their documents. */
export const readSchemaDocuments = (
  dialect: Dialect<unknown, unknown>,
  path: string,
  stdin: Readable,
) =>
  Effect.gen(function* () {
    if (path === "-") {
      const ast = yield* readFileWith(dialect, path, stdin);
      return { ast, files: [{ path: "<stdin>" }] };
    }
    const files = yield* Effect.tryPromise({
      catch: (cause) => new InputError({ message: `${path}: ${String(cause)}` }),
      try: () => schemaFiles(path),
    });
    if (!files.length) {
      return yield* Effect.fail(
        new InputError({ message: `${path}: no *.uncut.sql schema files found` }),
      );
    }
    // Refuse an unsupported directory before trying to parse any of its files.
    if (files.length > 1 && !dialect.combineSchemas) {
      return yield* multipartUnsupported(dialect);
    }
    const parts = yield* Effect.forEach(files, (file) => readFileWith(dialect, file, stdin));
    if (parts.length === 1) {
      return { ast: parts[0], files: [{ path: files[0]! }] };
    }
    // Parts and files take the same permutation, so diagnostics name the file of their statement.
    const order = yield* orderSchemaParts(dialect, parts, files);
    const ast = dialect.combineSchemas!(order.map((index) => parts[index]));
    return { ast, files: order.map((index) => ({ path: files[index]! })) };
  });

export const readSchemaWith = (dialect: Dialect<unknown, unknown>, path: string, stdin: Readable) =>
  Effect.map(readSchemaDocuments(dialect, path, stdin), ({ ast }) => ast);
