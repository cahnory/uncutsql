export {
  commentObjects,
  enumObjects,
  extensionObjects,
  externalObjects,
  functionKey,
  functionLabel,
  schemaValueEqual,
  tableKey,
  triggerKey,
} from "./model.ts";
export { NotModelledYet, OpaqueStatement, UnmatchedTransaction } from "./statement-outcomes.ts";
export type { StatementOutcomeCode } from "./statement-outcomes.ts";
export { replayProbe } from "./replay-probe.ts";
export type { ProbeReplay } from "./replay-probe.ts";
export type {
  CommentObject,
  CommentTarget,
  Constraint,
  DatabaseCollation,
  DatabaseColumn,
  DatabaseDomain,
  DatabaseEnum,
  DatabaseExtension,
  DatabaseExternals,
  DatabaseFunction,
  DatabaseIndex,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseSequence,
  DatabaseTable,
  DatabaseTrigger,
  DatabaseType,
  DatabaseView,
  EnumObject,
  ExternalObject,
  NamespaceIdentity,
  SchemaValue,
  SequenceOwner,
  TableIdentity,
} from "./model.ts";
export {
  checkManagedScope,
  describeChange,
  diffDatabases,
  pairedColumns,
  SchemaDiffError,
  validateDatabase,
} from "./diff.ts";
export type {
  AttributeRenames,
  CollationChange,
  ColumnPair,
  CommentChange,
  DatabaseDiff,
  DiffDiagnostic,
  DomainChange,
  DropGuard,
  EnumChange,
  EnumRenames,
  EnumValueRename,
  ExtensionChange,
  FunctionChange,
  MigratedEnumValueSubject,
  MigratedSubject,
  MigratedTableSubject,
  MissingObject,
  NamespaceChange,
  ObjectRenames,
  SequenceChange,
  TableAlteration,
  TableChange,
  TriggerChange,
  TypeChangeAnswer,
  TypeObjectChange,
  ViewChange,
} from "./diff.ts";
export { planDatabaseMigration, planDownMigration } from "./migration.ts";
export type { DatabaseMigration, DownConversions, MigrationProcedure } from "./migration.ts";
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
  generatedColumns,
  identityCall,
  opaque,
  overlappingWrites,
  readsAfterWrite,
  sameStructuralKey,
  structuralKey,
  tableStatements,
  upsertValue,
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
  VersionedColumnRef,
} from "./data-flow.ts";
export { domainOf, fitsInto, writtenValue } from "./value-domain.ts";
export type { ColumnDomain, FitOutcome, ValueDomain } from "./value-domain.ts";
export { costPreview } from "./cost-preview.ts";
export type { CostLine } from "./cost-preview.ts";
export { checkDataFlows, invertRenameDecisions } from "./data-checks.ts";
export type {
  DataChecks,
  DataChecksInput,
  EnumAnswer,
  HarmlessWrites,
  LossAnswer,
  StatementRisk,
} from "./data-checks.ts";
export { normalizeManagedSchemaRules, StatementEditError } from "./dialect.ts";
export { orderSchemaDocuments, SchemaFileCycle } from "./schema-order.ts";
export type { SchemaCycleStep } from "./schema-order.ts";
export { fillPoint, statementCarrier, statementEditor, temporaryName } from "./statement-edits.ts";
export type { StatementEditing } from "./statement-edits.ts";
export type {
  CarriedSource,
  DataStatementPart,
  DataStatementSet,
  DataStatementUse,
  Dialect,
  DocumentDependencies,
  ExternalUse,
  FitGuardAnswer,
  FitGuardRequest,
  InPlaceCarry,
  ManagedSchemaRules,
  SchemaKey,
  SchemaNeed,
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
export {
  mergeMigrationDecisions,
  MigrationDecisionError,
  prepareDownDecisions,
  prepareMigrationDecisions,
  resolveDownDecisions,
  resolveMigrationDecisions,
  validateTypeChangeFallback,
} from "./decisions.ts";
export type {
  DownDecision,
  EnumMigrationDecision,
  MigrationDecision,
  MigrationDecisions,
  TableMigrationDecision,
  TypeChangeDecision,
  TypeMigrationDecision,
} from "./decisions.ts";
export { space } from "./script-lifetimes.ts";
export type { KeyFold, Lifetime, Space } from "./script-lifetimes.ts";
export { scriptDiagnosticsFrame } from "./script-diagnostics.ts";
export type {
  ScriptDiagnosticAccumulator,
  ScriptDiagnosticsAdapter,
} from "./script-diagnostics.ts";
export {
  completionCandidates,
  declarationAt,
  definitions,
  followingDiagnostics,
  followingScript,
  referenceAt,
  referencesTo,
  renameSiteAt,
  renameSpans,
} from "./language-service.ts";
export type {
  LanguageService,
  ParsedScript,
  SchemaAnalysis,
  SchemaCandidate,
  SchemaCompletion,
  SchemaCompletionKind,
  SchemaContext,
  SchemaDeclaration,
  SchemaDiagnostic,
  SchemaName,
  SchemaNameContext,
  SchemaNameUse,
  SchemaReference,
  SchemaSymbol,
  SchemaSymbolKind,
  SourceSpan,
  SourceTree,
} from "./language-service.ts";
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
