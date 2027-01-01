import { Effect } from "effect";

import type { resolveConfig as resolveConfigEffect } from "./config.ts";

export {
  compareGeneratedSchema,
  generateMigration,
  prepareGeneratedDecisions,
} from "./generate.ts";
export type { ConfirmExternals } from "./generate.ts";
export { adoptGenerated, applyGenerated, verifyGenerated } from "./apply.ts";
export type { ApplyOptions } from "./apply.ts";
export { rebaseGenerated } from "./rebase.ts";
// ADR 0076: the CI report, for the integrations that read `uncutsql ci --format json`.
export { ciSituations, renderMarkdown, renderText, runCi } from "./ci.ts";
export type {
  CiCheckResult,
  CiMessage,
  CiMigration,
  CiOptions,
  CiReport,
  CiRisk,
  CiSituation,
} from "./ci.ts";
export type { RebaseResult } from "./rebase.ts";
export { generate, hashMigrationPair, mapProfiles } from "@uncutsql/core";
export type { GenerationFailure, MappedProfile, MappingFailure } from "@uncutsql/core";
export { compareSchemas, renderMigration } from "./workflow.ts";
export { defineConfig } from "./config.ts";
export type { UncutConfig } from "./config.ts";
export { resolveConfig } from "./config.ts";
export type { ConfigurationError, PluginSelection } from "./shared-config.ts";
export { schemaFiles } from "./schema-files.ts";
export { generateCode, resolveConfiguredSchema } from "./codegen.ts";
export { loadDialectModule, loadMapper, pluginPackage } from "./plugins.ts";
export type { LoadedDialectModule, PluginError, PluginPackage } from "./plugins.ts";
export { downContext } from "./down-context.ts";
export type { DownContext } from "./down-context.ts";
export { combineSchemaParts } from "./schema-input.ts";
export type { InputError } from "./schema-input.ts";
export type {
  CodegenOptions,
  CodegenWorkflowDiagnostic,
  CodegenWorkflowResult,
  GeneratedOutput,
} from "./codegen.ts";
// The extension's contract with an UncutSQL installation (ADR 0044, Decision 4): everything it
// calls comes from this module, so cli, core and effect versions never mix.
export {
  completionCandidates,
  declarationAt,
  definitions,
  referenceAt,
  referencesTo,
  renameSiteAt,
  renameSpans,
} from "@uncutsql/core";
/** The CLI's own `Effect.runPromise`: Effects of an installation run on its effect runtime. */
export const runPromise = Effect.runPromise;
/** A configuration as `resolveConfig` resolves it. */
export type ResolvedConfig = Effect.Success<ReturnType<typeof resolveConfigEffect>>;
