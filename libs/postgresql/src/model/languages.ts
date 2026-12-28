import type { DatabaseExtension, DatabaseLanguage, SchemaValue } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { CreateLanguage } from "../codecs/language.ts";
import type { Statement } from "../codecs/schema.ts";
import { builtinLanguages } from "./builtin-catalog.ts";
import { extensionByName } from "./extensions/catalog.ts";
import { declaresUnlistedExtension, defaultExtension } from "./extensions/declarations.ts";
import { memberOfKey, ownerOption } from "./identity.ts";

/*
 * Languages (ADR 0073 Decisions 6.1, 6.2 and 6.5). The definition holds `postgresql:handler`,
 * `postgresql:inline` and `postgresql:validator` as `{ name, schema }` references, `postgresql:trusted`
 * only when true (a default is absent, Decision 2.2) and the owner under `postgresql:owner`. Names
 * are unique per database, whatever created the language.
 */

const handlerKey = "postgresql:handler";
const inlineKey = "postgresql:inline";
const validatorKey = "postgresql:validator";
const trustedKey = "postgresql:trusted";

/** A function a language names, as the model records it. */
export type LanguageFunctionReference = { readonly name: string; readonly schema: string };

/** Where a language comes from. */
export type LanguageSource =
  | { readonly kind: "builtin" }
  | { readonly kind: "declared"; readonly language: DatabaseLanguage }
  | { readonly extension: string; readonly kind: "extension" };

/** What the replay holds that names languages. */
export interface LanguageScope {
  /** Every declared extension, managed or external. */
  readonly extensions: readonly DatabaseExtension[];
  readonly languages: ReadonlyMap<string, DatabaseLanguage>;
}

/** The languages of the declared extensions: `plpgsql` for its extension, the catalog entries' others. */
const extensionOf = (name: string, extensions: readonly DatabaseExtension[]): string | undefined =>
  extensions.find(
    (extension) =>
      (extension.name === defaultExtension.name && name === defaultExtension.name) ||
      extensionByName(extension.name)?.languages.some((language) => language.name === name) ===
        true,
  )?.name;

/** Where the language `name` comes from, or `undefined` when no statement before declares it. */
export const languageSource = (name: string, scope: LanguageScope): LanguageSource | undefined => {
  if (builtinLanguages().some((language) => language.name === name)) {
    return { kind: "builtin" };
  }
  const declared = scope.languages.get(name);
  if (declared !== undefined) {
    return { kind: "declared", language: declared };
  }
  const extension = extensionOf(name, scope.extensions);
  return extension === undefined ? undefined : { extension, kind: "extension" };
};

/** Whether `DO` can run a block of the language: it has an inline handler. */
export const runsInline = (source: LanguageSource): boolean => {
  switch (source.kind) {
    case "builtin":
      return false;
    case "declared":
      return source.language.definition[inlineKey] !== undefined;
    case "extension":
      return (
        source.extension === defaultExtension.name ||
        extensionByName(source.extension)!.functions.some((fn) =>
          fn.name.endsWith("_inline_handler"),
        )
      );
  }
};

/**
 * How a routine's `LANGUAGE name` resolves, in the order of ADR 0073 Decision 6.5: `sql`, `internal`
 * and `c`, a declared language, a language of a declared catalog extension; else `plpgsql` is
 * `missing-extension` (ADR 0061 Decision 13.4), a name that an unlisted extension may provide is
 * `recorded` as written (Decision 15.2 (b)), and any other is `undeclared`.
 */
export const routineLanguage = (
  name: string,
  scope: LanguageScope,
): "found" | "missing-extension" | "recorded" | "undeclared" => {
  if (languageSource(name, scope) !== undefined) {
    return "found";
  }
  if (name === defaultExtension.name) {
    return "missing-extension";
  }
  return declaresUnlistedExtension(scope.extensions) ? "recorded" : "undeclared";
};

/** The model of `CREATE LANGUAGE … HANDLER`; `replaced` is the language it replaces, whose owner it keeps. */
export const languageModel = (
  statement: CreateLanguage,
  functions: {
    readonly handler: LanguageFunctionReference;
    readonly inline?: LanguageFunctionReference;
    readonly validator?: LanguageFunctionReference;
  },
  replaced?: DatabaseLanguage,
): DatabaseLanguage => {
  const owner = replaced?.definition[ownerOption];
  // The extension a language is a member of keeps it through `CREATE OR REPLACE`, as functions do.
  const member = replaced?.definition[memberOfKey];
  return {
    ...(replaced?.comment === undefined ? {} : { comment: replaced.comment }),
    definition: {
      [handlerKey]: functions.handler,
      ...(functions.inline === undefined ? {} : { [inlineKey]: functions.inline }),
      ...(functions.validator === undefined ? {} : { [validatorKey]: functions.validator }),
      ...(statement.trusted === true ? { [trustedKey]: true } : {}),
      ...(owner === undefined ? {} : { [ownerOption]: owner }),
      ...(member === undefined ? {} : { [memberOfKey]: member }),
    },
    name: statement.name,
  };
};

/** `language` owned by `role`; the words that denote the running role clear it. */
export const withLanguageOwner = (
  language: DatabaseLanguage,
  role: string | undefined,
): DatabaseLanguage => {
  const { [ownerOption]: _owner, ...rest } = language.definition as Record<string, SchemaValue>;
  return { ...language, definition: role === undefined ? rest : { ...rest, [ownerOption]: role } };
};

const referenceOf = (value: unknown): LanguageFunctionReference | undefined =>
  isRecord(value) && typeof value["name"] === "string" && typeof value["schema"] === "string"
    ? { name: value["name"], schema: value["schema"] }
    : undefined;

/** The functions each language names, as keys of `orderFunctions`: a routine in it is written after them. */
export const languageFunctionNames = (
  items: readonly DatabaseLanguage[],
): ReadonlyMap<string, readonly string[]> =>
  new Map(
    items.map((item) => [
      item.name,
      [handlerKey, inlineKey, validatorKey].flatMap((key) => {
        const reference = referenceOf(item.definition[key]);
        return reference === undefined ? [] : [JSON.stringify([reference.schema, reference.name])];
      }),
    ]),
  );

/**
 * The statements that write `items` by name: `CREATE LANGUAGE … HANDLER`, then its owner when it has
 * one; `byName` holds each language's own. A definition that is not the model of this dialect is
 * `{ error }`.
 */
export const languageStatements = (
  items: readonly DatabaseLanguage[],
):
  | { readonly error: string }
  | {
      readonly byName: ReadonlyMap<string, readonly Statement[]>;
      readonly statements: readonly Statement[];
    } => {
  const statements: Statement[] = [];
  const byName = new Map<string, Statement[]>();
  for (const item of items.toSorted((left, right) => compareCodePoints(left.name, right.name))) {
    const { definition } = item;
    const handler = referenceOf(definition[handlerKey]);
    const inline =
      definition[inlineKey] === undefined ? undefined : referenceOf(definition[inlineKey]);
    const validator =
      definition[validatorKey] === undefined ? undefined : referenceOf(definition[validatorKey]);
    const owner = definition[ownerOption];
    if (
      handler === undefined ||
      (definition[inlineKey] !== undefined && inline === undefined) ||
      (definition[validatorKey] !== undefined && validator === undefined) ||
      (definition[trustedKey] !== undefined && definition[trustedKey] !== true) ||
      (owner !== undefined && typeof owner !== "string")
    ) {
      return { error: `Language ${item.name} has a definition PostgreSQL does not represent` };
    }
    const own: Statement[] = [];
    byName.set(item.name, own);
    own.push({
      _tag: "CreateLanguage",
      handler,
      ...(inline === undefined ? {} : { inline }),
      name: item.name,
      ...(definition[trustedKey] === true ? { trusted: true as const } : {}),
      ...(validator === undefined ? {} : { validator }),
    });
    if (typeof owner === "string") {
      own.push({ _tag: "AlterLanguageOwner", name: item.name, role: owner });
    }
    statements.push(...own);
  }
  return { byName, statements };
};
