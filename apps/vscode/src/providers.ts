// Pure selectors over a loadDialectModule result, used by the extension host wiring in
// extension.ts (serviceFor, downFor), mapping.ts and status.ts. No vscode import: the pure tests
// exercise these exact selectors at the provider boundary.

import type { ConfigurationError, LoadedDialectModule, PluginError } from "@uncutsql/cli";
import type { Dialect, LanguageService } from "@uncutsql/core";

/**
 * The language service of a loaded dialect module, whenever one is available — including on
 * `{ dialectError, languageService }`, so regular schema providers keep the exact service the
 * module exported when managed-schema validation refuses the list.
 */
export const languageServiceOf = (
  module: LoadedDialectModule | undefined,
): LanguageService | undefined => module?.languageService;

/**
 * The loaded dialect, `undefined` on `{ dialectError, languageService }` and on a failed import:
 * mapping and down analysis/completion that require the dialect stay disabled on a refusal.
 */
export const dialectOf = (
  module: LoadedDialectModule | undefined,
): Dialect<unknown, unknown> | undefined =>
  module !== undefined && "dialect" in module ? module.dialect : undefined;

/**
 * The validation or load error of a loaded dialect module, preserved exactly for status and
 * mapping reporting; `undefined` when the dialect loaded.
 */
export const dialectErrorOf = (
  module: LoadedDialectModule | undefined,
): PluginError | ConfigurationError | undefined =>
  module !== undefined && "dialectError" in module ? module.dialectError : undefined;
