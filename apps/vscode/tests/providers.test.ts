import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import * as cli from "@uncutsql/cli";
import type { Dialect, LanguageService, SchemaAnalysis } from "@uncutsql/core";

import { dialectErrorOf, dialectOf, languageServiceOf } from "../src/providers.ts";

// These selectors are the production implementations used by extension.ts serviceFor/downFor,
// mapping.ts and status.ts. The pure tests exercise their result boundaries; extension-host wiring
// remains covered by the deferred GUI suite.

const analysis: SchemaAnalysis = {
  declarations: [],
  diagnostics: [],
  references: [],
  symbols: [
    {
      children: [],
      kind: "table",
      name: "users",
      range: { end: 5, start: 0 },
      selection: { end: 5, start: 0 },
    },
  ],
};

const service: LanguageService = { analyze: () => analysis };

const dialect = { name: "fixture" } as unknown as Dialect<unknown, unknown>;

// The package root exports ConfigurationError as a type only; the selectors preserve identity, so
// a shaped stand-in suffices here. The real errors are exercised below through loadDialectModule.
const error = {
  _tag: "ConfigurationError",
  message: "Configuration: managedSchemas must be a nonempty list of nonempty schema names",
} as unknown as cli.ConfigurationError;

const refused: cli.LoadedDialectModule = { dialectError: error, languageService: service };
const loaded: cli.LoadedDialectModule = { dialect, languageService: service };

test("languageServiceOf retains the exact service on a refusal, and the service analyzes", () => {
  const retained = languageServiceOf(refused);
  if (retained === undefined) {
    assert.fail("expected the language service to be retained on a refusal");
  }
  assert.equal(retained, service);
  const result = retained.analyze("create table users (id integer)");
  assert.equal(result, analysis);
  assert.equal(result.symbols.length, 1);
  assert.equal(result.symbols[0]?.name, "users");
});

test("dialectOf is undefined on a refusal, so mapping and down stay disabled", () => {
  assert.equal(dialectOf(refused), undefined);
  assert.equal(dialectOf(undefined), undefined);
  assert.equal(languageServiceOf(undefined), undefined);
  assert.equal(dialectErrorOf(undefined), undefined);
});

test("dialectErrorOf preserves the exact error for status and mapping reporting", () => {
  assert.equal(dialectErrorOf(refused), error);
  assert.equal(dialectErrorOf(refused)?.message, error.message);
});

test("valid-dialect controls: the dialect loads alongside the same service", () => {
  assert.equal(languageServiceOf(loaded), service);
  assert.equal(dialectOf(loaded), dialect);
  assert.equal(dialectErrorOf(loaded), undefined);
});

test("a module without a language service reports none but keeps its error", () => {
  const bare: cli.LoadedDialectModule = { dialectError: error, languageService: undefined };
  assert.equal(languageServiceOf(bare), undefined);
  assert.equal(dialectErrorOf(bare), error);
  assert.equal(dialectOf(bare), undefined);
});

// The real loadDialectModule boundary, read through the same selectors. The fixture dialects'
// methods are never called during loading and validation, only checked to be functions.
const fixture = (supported: boolean) => `
  export const analysis = {
    declarations: [],
    diagnostics: [],
    references: [],
    symbols: [
      { children: [], kind: "table", name: "users", range: { start: 0, end: 5 }, selection: { start: 0, end: 5 } },
    ],
  };
  export const languageService = { analyze: () => analysis };
  export const dialect = {
    name: "fixture",
    ${supported ? 'supportsManagedSchemas: true, managedSchemaRules: { noun: "Schema", predefined: ["public"] },' : ""}
    parse: () => null,
    format: () => null,
    toDatabaseSchema: () => null,
    lowerMigration: () => null,
    encodeMigration: () => null,
  };
`;

const loadModule = (cwd: string, specifier: string, managedSchemas?: readonly string[]) =>
  cli.runPromise(
    cli.loadDialectModule({
      config: managedSchemas === undefined ? {} : { managedSchemas },
      dialect: { directory: cwd, specifier },
    }),
  );

test("loadDialectModule refusals keep the exact usable languageService at the selector boundary", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-vscode-providers-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  writeFileSync(join(cwd, "fixture.mjs"), fixture(true));
  writeFileSync(join(cwd, "unsupported.mjs"), fixture(false));
  const fixtureModule = await import(pathToFileURL(join(cwd, "fixture.mjs")).href);
  const unsupportedModule = await import(pathToFileURL(join(cwd, "unsupported.mjs")).href);

  // Managed-schema shape errors: the exact error for status/mapping reporting, no dialect so
  // mapping and down stay disabled, and the exact languageService the module exported, usable.
  for (const [managedSchemas, message] of [
    [[], "Configuration: managedSchemas must be a nonempty list of nonempty schema names"],
    [
      ["app"],
      'Configuration: managedSchemas must include "public": an unmanaged public schema is not supported yet',
    ],
    [
      ["Public"],
      'Configuration: managedSchemas must include "public": an unmanaged public schema is not supported yet',
    ],
  ] as const) {
    const result = await loadModule(cwd, "./fixture.mjs", managedSchemas);
    assert.equal(dialectErrorOf(result)?.message, message);
    assert.equal(dialectOf(result), undefined);
    const retained = languageServiceOf(result);
    if (retained === undefined) {
      assert.fail("expected the language service to be retained on a refusal");
    }
    assert.equal(retained, fixtureModule.languageService);
    assert.equal(retained.analyze("create table users (id integer)"), fixtureModule.analysis);
    assert.equal(retained.analyze("").symbols.length, 1);
  }

  // The support refusal precedes the rules-shape checks (checkManagedSchemas tests
  // supportsManagedSchemas before the predefined-name shape), so every structurally valid list —
  // including [] and ["app"], which a rules-aware dialect would refuse on shape — gets the same
  // support message, the exact exported languageService, and no dialect.
  for (const managedSchemas of [["public"], [], ["app"]] as const) {
    const unsupported = await loadModule(cwd, "./unsupported.mjs", managedSchemas);
    assert.equal(
      dialectErrorOf(unsupported)?.message,
      "managedSchemas is not supported by the fixture dialect yet",
    );
    assert.equal(dialectOf(unsupported), undefined);
    assert.equal(languageServiceOf(unsupported), unsupportedModule.languageService);
  }

  // An absent list loads the dialect alongside the same service.
  const valid = await loadModule(cwd, "./fixture.mjs");
  assert.equal(dialectErrorOf(valid), undefined);
  assert.equal(dialectOf(valid), fixtureModule.dialect);
  assert.equal(languageServiceOf(valid), fixtureModule.languageService);
});
