export * from "./model.ts";
export * from "./diff.ts";
export * from "./migration.ts";
export { hashMigrationPair } from "./migration-checksum.ts";
export {
  dataStatementKeys,
  mergeStatementDecisions,
  prepareStatementDecisions,
  resolveStatementDecisions,
  retypedColumns,
  StatementDecisionError,
  statementDecisionsRecord,
  statementQuestions,
} from "./data-statements.ts";
export type {
  StatementAt,
  StatementDecision,
  StatementDecisions,
  StatementFile,
  StatementQuestionInput,
  StatementRecord,
  StatementResolution,
} from "./data-statements.ts";
export {
  anyOfValues,
  classifyFlows,
  firedSideWrites,
  flowDiagnostic,
  generatedColumns,
  identityCall,
  overlappingWrites,
  readsAfterWrite,
  sameStructuralKey,
  structuralKey,
  superficiallyEqual,
  tableStatements,
  upsertValue,
  valueReads,
} from "./data-flow.ts";
export type {
  ClassifyFlowsInput,
  ColumnRef,
  Condition,
  CostItem,
  DataFlow,
  FiringWrite,
  FlowClass,
  Generation,
  RowShape,
  StatementFlow,
  StructuralKey,
  StructureFlow,
  StructureStep,
  ValueExpression,
} from "./data-flow.ts";
export { domainOf, fitsInto } from "./value-domain.ts";
export type { ColumnDomain, FitOutcome, ValueDomain } from "./value-domain.ts";
export { costPreview } from "./cost-preview.ts";
export type { CostLine } from "./cost-preview.ts";
export { composeFlows } from "./net-flow.ts";
export type { NetFlow, NetTable } from "./net-flow.ts";
export { checkDataFlows, invertRenameDecisions } from "./data-checks.ts";
export type {
  DataChecks,
  DataChecksInput,
  EnumAnswer,
  HarmlessWrites,
  LossAnswer,
  StatementRisk,
} from "./data-checks.ts";
export { StatementEditError } from "./dialect.ts";
export { statementCarrier, statementEditor } from "./statement-edits.ts";
export type { StatementEditing } from "./statement-edits.ts";
export type {
  CarriedSource,
  DataStatementSet,
  DataStatementUse,
  Dialect,
  ExternalUse,
  FitGuardAnswer,
  FitGuardRequest,
  InPlaceCarry,
  StatementEdit,
  TypeChange,
  TypeChangeClassification,
  TypeChangeLiteral,
  TypeChangeSupport,
} from "./dialect.ts";
export { changedExternals, diffStructures } from "./structure.ts";
export type { ExternalChange } from "./structure.ts";
export { decodeDatabaseSchema, SchemaModelError } from "./decode.ts";
export type {
  ExecutionOptions,
  ExecutionResult,
  ExecutorCapabilities,
  ExtractedPart,
  ExtractOmission,
  ExtractOptions,
  ExtractResult,
  MigrationCheckpoint,
  MigrationExecutor,
  MigrationRun,
  MigrationSource,
  ReplayOptions,
} from "./executor.ts";
export {
  continuesRun,
  formatExtractOmissions,
  migrationRun,
  nextMigration,
  sortExtractOmissions,
} from "./executor.ts";

export * from "./decisions.ts";
export * from "./language-service.ts";
export { CodegenError, generatedFileHeader } from "./codegen.ts";
export type {
  ApplicationContract,
  ApplicationMapper,
  CodegenDiagnostic,
  GeneratedFile,
  GenerationResult,
  Generator,
  GeneratorDescriptor,
  GeneratorPlugin,
  MapperDescriptor,
  MapperPlugin,
  MapperSubjectDescription,
  MappingResult,
} from "./codegen.ts";
export {
  artifactPathSchema,
  codegenDiagnosticSchema,
  decodeGenerationResult,
  decodeGeneratorPlugin,
  decodeMapperPlugin,
  relationIdentitySchema,
  validateApplicationCompatibility,
} from "./codegen-validation.ts";
export type { DynamicGeneratorPlugin, DynamicMapperPlugin } from "./codegen-validation.ts";
export { generate, mapProfiles } from "./codegen-pipeline.ts";
export type { GenerationFailure, MappedProfile, MappingFailure } from "./codegen-pipeline.ts";
export type {
  ColumnIdentity,
  SemanticColumn,
  SemanticColumnType,
  SemanticDatabaseSchema,
  SemanticDiagnostic,
  SemanticDiagnosticSubject,
  SemanticElement,
  SemanticFact,
  SemanticForeignKey,
  SemanticForeignKeyTarget,
  SemanticInsertPolicy,
  SemanticKey,
  SemanticRelation,
  SemanticSchemaResolution,
  SemanticStructField,
  SemanticSubject,
  SemanticValueDomain,
  SemanticWritePolicy,
} from "./semantic.ts";
