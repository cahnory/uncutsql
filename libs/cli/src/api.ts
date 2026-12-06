export {
  compareGeneratedSchema,
  generateMigration,
  prepareGeneratedDecisions,
} from "./generate.ts";
export type { ConfirmExternals } from "./generate.ts";
export { adoptGenerated, applyGenerated, verifyGenerated } from "./apply.ts";
export type { ApplyOptions } from "./apply.ts";
export { rebaseGenerated } from "./rebase.ts";
export type { RebaseResult } from "./rebase.ts";
export { generate, hashMigrationPair, mapProfiles } from "@uncutsql/core";
export type { GenerationFailure, MappedProfile, MappingFailure } from "@uncutsql/core";
export { compareSchemas, renderMigration } from "./workflow.ts";
export { defineConfig } from "./config.ts";
export type { UncutConfig } from "./config.ts";
export { resolveConfig } from "./config.ts";
export { schemaFiles } from "./schema-files.ts";
export { generateCode } from "./codegen.ts";
export { loadLanguageService } from "./plugins.ts";
export type {
  CodegenOptions,
  CodegenWorkflowDiagnostic,
  CodegenWorkflowResult,
  GeneratedOutput,
} from "./codegen.ts";
