import { Effect, Exit, Result } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import {
  functionKey,
  functionLabel,
  NotModelledYet,
  OpaqueStatement,
  operatorKey,
  policyKey,
  publicationMemberKey,
  ruleKey,
  SchemaDiffError,
  schemaValueEqual,
  tableKey,
  textSearchKey,
  triggerKey,
  UnmatchedTransaction,
  validateDatabase,
  virtualTableObjects,
} from "@uncutsql/core";
import type {
  Constraint,
  DatabaseAccessMethod,
  DatabaseCast,
  DatabaseCollation,
  DatabaseColumn,
  DatabaseConversion,
  DatabaseDefaultPrivileges,
  DatabaseDomain,
  DatabaseEnum,
  DatabaseEventTrigger,
  DatabaseExtension,
  DatabaseExternals,
  DatabaseForeignData,
  DatabaseFunction,
  DatabaseIndex,
  DatabaseLanguage,
  DatabaseNamespace,
  DatabaseOperator,
  DatabaseOperatorFamily,
  DatabasePolicy,
  DatabasePublication,
  DatabaseRule,
  DatabaseSchema,
  DatabaseSequence,
  DatabaseStatistics,
  DatabaseSubscription,
  DatabaseTable,
  DatabaseTextSearchObject,
  DatabaseTransform,
  DatabaseTrigger,
  DatabaseType,
  DatabaseView,
  DataStatementUse,
  DiffDiagnostic,
  ExternalUse,
  MissingObject,
  SchemaValue,
  StatementFlow,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints, isRecord, taggedNodes } from "@uncutsql/core/utils";

import type { CreateAccessMethod, DropAccessMethod } from "./codecs/access-method.ts";
import type { AlterFunctionStatement } from "./codecs/alter-function.ts";
import type { AlterIndexAction, AlterIndexStatement } from "./codecs/alter-index.ts";
import type {
  AlterMaterializedView,
  AlterMaterializedViewAction,
  AlterMaterializedViewDependsOn,
  AlterMaterializedViewMoveAll,
} from "./codecs/alter-materialized-view.ts";
import type { AlterSchema } from "./codecs/alter-schema.ts";
import type { AlterSequence } from "./codecs/alter-sequence.ts";
import { isOwnerWord } from "./codecs/alter-table.ts";
import type {
  AlterTable,
  AlterTableAddColumn,
  AlterTableColumnAction,
  AlterTableColumnFdwOptions,
  AlterTableMoveAll,
  AlterTablePropertyAction,
  AlterTableSetOptions,
  AlterTableSetRule,
  AlterTableStatementAction,
} from "./codecs/alter-table.ts";
import type { AlterTrigger } from "./codecs/alter-trigger.ts";
import type { AlterView } from "./codecs/alter-view.ts";
import type { CreateCast, DropCast } from "./codecs/cast.ts";
import type { CommentOn, CommentTarget } from "./codecs/comment.ts";
import type { AlterConversion, CreateConversion, DropConversion } from "./codecs/conversion.ts";
import type { CopyFrom, CopyTo } from "./codecs/copy.ts";
import type { AggregateSignature, CreateAggregate } from "./codecs/create-aggregate.ts";
import type {
  AlterCollation,
  CreateCollation,
  CreateCollationFrom,
  DropCollation,
} from "./codecs/create-collation.ts";
import type { AlterDomain, CreateDomain, DropDomain } from "./codecs/create-domain.ts";
import type { CreateExtension } from "./codecs/create-extension.ts";
import type { AlterExtension } from "./codecs/create-extension.ts";
import type { CreateForeignTable, DropForeignTable } from "./codecs/create-foreign-table.ts";
import { isColumnTypeReference } from "./codecs/create-function.ts";
import type {
  AtomicStatement,
  ColumnTypeReference,
  CreateFunction,
  FunctionType,
} from "./codecs/create-function.ts";
import type { CreateIndex, NamedCreateIndex } from "./codecs/create-index.ts";
import type { CreateSchema } from "./codecs/create-schema.ts";
import type { CreateSequence, SequenceOwnerName } from "./codecs/create-sequence.ts";
import type { QualifiedName } from "./codecs/create-table/clauses.ts";
import type {
  ColumnDefinition,
  CreateTable,
  CreateTableAs,
  CreateTemporaryTable,
  ExcludeTableConstraint,
  NotNullTableConstraint,
  PrimaryKeyTableConstraint,
  TableElement,
  TableLike,
  UniqueTableConstraint,
} from "./codecs/create-table/types.ts";
import type { CreateTrigger } from "./codecs/create-trigger.ts";
import type {
  AlterType,
  AlterTypeAddValue,
  CreateBaseType,
  CreateCompositeType,
  CreateEnumType,
  CreateRangeType,
  CreateShellType,
} from "./codecs/create-type.ts";
import type { CreateView } from "./codecs/create-view.ts";
import type { DeclareCursor } from "./codecs/cursor.ts";
import { assignedColumns } from "./codecs/data-statements.ts";
import type { Delete, SetClause, Update } from "./codecs/data-statements.ts";
import type {
  DeclareExternalDatabase,
  DeclareExternalExtension,
  DeclareExternalForeignDataWrapper,
  DeclareExternalFunction,
  DeclareExternalPublication,
  DeclareExternalRole,
  DeclareExternalServer,
  DeclareExternalTable,
  DeclareExternalTablespace,
  DeclareExternalType,
} from "./codecs/declare-external.ts";
import type {
  DropExtension,
  DropFunction,
  DropIndex,
  DropSchema,
  DropSequence,
  DropTrigger,
  DropType,
  DropView,
} from "./codecs/drop-objects.ts";
import type { DropTable } from "./codecs/drop-table.ts";
import type {
  AlterEventTrigger,
  CreateEventTrigger,
  DropEventTrigger,
} from "./codecs/event-trigger.ts";
import type { Explain, ExplainableStatement } from "./codecs/explain.ts";
import type { Expression } from "./codecs/expression/types.ts";
import type {
  AlterForeignDataWrapper,
  AlterForeignDataWrapperStatement,
  AlterServerStatement,
  AlterUserMapping,
  CreateForeignDataWrapper,
  CreateServer,
  CreateUserMapping,
  DropForeignDataWrapper,
  DropServer,
  DropUserMapping,
} from "./codecs/foreign-data.ts";
import type { ImportForeignSchema } from "./codecs/import-foreign-schema.ts";
import type { AlterLanguage, CreateLanguage, DropLanguage } from "./codecs/language.ts";
import type { Analyze, Cluster, Reindex, Vacuum, VacuumTable } from "./codecs/maintenance.ts";
import type { Merge } from "./codecs/merge.ts";
import type {
  AlterOperatorClass,
  CreateOperatorClass,
  CreateOperatorFamily,
  DropOperatorClass,
} from "./codecs/operator-class.ts";
import type {
  AlterOperator,
  CreateOperator,
  DropOperator,
  OperandType,
  OperatorSignature,
} from "./codecs/operator.ts";
import type { AlterOption, CreateOption } from "./codecs/options.ts";
import { policyMessages } from "./codecs/policy.ts";
import type { AlterPolicy, CreatePolicy, DropPolicy } from "./codecs/policy.ts";
import type {
  AlterPublication,
  CreatePublication,
  DropPublication,
  PublicationObject,
} from "./codecs/publication.ts";
import { resultCount } from "./codecs/query/result-count.ts";
import { isCteWrite } from "./codecs/query/types.ts";
import type { Query, WithClause } from "./codecs/query/types.ts";
import type { RefreshMaterializedView } from "./codecs/refresh-materialized-view.ts";
import type { Call, Do } from "./codecs/routine-calls.ts";
import type { AlterRuleRename, CreateRule, DropRule, RuleAction } from "./codecs/rule.ts";
import type { Statement } from "./codecs/schema.ts";
import type { SecurityLabel } from "./codecs/security-label.ts";
import { positionCopyQuery } from "./codecs/session-data.ts";
import type {
  Insert,
  Preparable,
  Prepare,
  QueryStatement,
  SequencePositionCopy,
} from "./codecs/session-data.ts";
import type { SetRole, SetSessionAuthorization } from "./codecs/session-setting.ts";
import type { AlterStatistics, CreateStatistics, DropStatistics } from "./codecs/statistics.ts";
import type {
  AlterSubscription,
  CreateSubscription,
  DropSubscription,
} from "./codecs/subscription.ts";
import type {
  AlterTextSearch,
  AlterTextSearchMapping,
  CreateTextSearchConfiguration,
  CreateTextSearchDictionary,
  CreateTextSearchParser,
  CreateTextSearchTemplate,
  DropTextSearch,
  TextSearchKind,
} from "./codecs/text-search.ts";
import type { SetConstraints } from "./codecs/transaction.ts";
import type { CreateTransform, DropTransform } from "./codecs/transform.ts";
import { isPseudoTypeName, serialSpelling, serialTypes } from "./codecs/type-name.ts";
import type { TypeName } from "./codecs/type-name.ts";
import {
  combineDocuments,
  expandStatements,
  isExplained,
  preparedUse,
  runningRole,
  settleStatement,
  statementAt,
  statementLocation,
} from "./documents.ts";
import type { RunningRole } from "./documents.ts";
import { grammar, schema } from "./grammar.ts";
import { trivia } from "./lexer/trivia.ts";
import { deferCalls } from "./migration/domain-changes.ts";
import {
  checkName,
  derivedIndexName,
  identitySequenceOf,
  identitySequences,
  makeObjectName,
  namedConstraints,
  primaryKeyColumns,
  serialSequenceName,
  tableConstraintNames,
} from "./migration/names.ts";
import { accessMethodStatements } from "./model/access-method-statements.ts";
import {
  accessMethodModel,
  accessMethodSource,
  capabilitiesOf,
  declaredMethodClassProblems,
  dropAccessMethodDependents,
  resolveIndexMethod,
  tableMethodProblem,
  withDefaultAccessMethod,
  withResolvedMethods,
} from "./model/access-methods.ts";
import type { AccessMethodScope } from "./model/access-methods.ts";
import { aggregateModel, aggregateRefusals, routineSyntax } from "./model/aggregates.ts";
import {
  alterRoutine,
  followOperatorUses,
  keptByReplace,
  writtenRoutineName,
} from "./model/alter-function.ts";
import {
  alterIndex,
  attachPartitionIndex,
  dependIndex,
  indexUsesColumn,
  moveAllIndexes,
  renameIndex,
  resetRebuiltIndexes,
} from "./model/alter-index.ts";
import { applicationOrder, reachedTables } from "./model/alter-order.ts";
import {
  alterAttributes,
  ownedEnum,
  ownedType,
  ownerKey,
  renameAttribute,
} from "./model/alter-types.ts";
import {
  addedConstraintProblem,
  addKeyUsingIndex,
  addNotNull,
  alterColumn,
  alterConstraint,
  columnsOf,
  createdNotNull,
  dependTrigger,
  describedOperator,
  dropColumn,
  dropConstraint,
  dropFunctions,
  dropIndexes,
  dropOperators,
  dropSequences,
  dropTables,
  dropTextSearchUses,
  dropTrigger,
  dropViews,
  foreignAttachIndexRefusal,
  foreignAttachKeyRefusal,
  foreignPartitionRefusal,
  holderOfName,
  identitiesAfterPersistence,
  identityInTable,
  identityNameProblem,
  missingColumn,
  missingConstraint,
  moveSequence,
  moveTable,
  moveView,
  ownedSequencesAfterPersistence,
  relationKindOf,
  removeServer,
  removeTextSearch,
  removeWrapper,
  renameColumn,
  renameConstraint,
  renameIdentitySequence,
  renameSequence,
  renameTable,
  renameTrigger,
  renameView,
  renameViewColumn,
  saved,
  serverTableKeys,
  setConstraintInheritance,
  setIndexes,
  setSequencePersistence,
  setTriggerState,
  validateConstraint,
} from "./model/alterations.ts";
import type { ColumnAlteration, Refusal } from "./model/alterations.ts";
import { alterBase, baseModel } from "./model/base-types.ts";
import { callPlacementProblem } from "./model/call-placement.ts";
import { commentOnClusterObject, labelClusterObject } from "./model/cluster-annotations.ts";
import type { ClusterObject } from "./model/cluster-annotations.ts";
import {
  collatableProblem,
  collateEntries,
  collateExpressions,
  collationIdentity,
  collationLabel,
  collationModel,
  collationProblem,
  collationStatements,
  collationUsers,
  movedCollation,
  orderCollations,
  ownedCollation,
  resolveCollation,
} from "./model/collations.ts";
import type { CollationProblem, CollationReference, CollationScope } from "./model/collations.ts";
import { definedEntries, statisticsEntry } from "./model/column-properties.ts";
import { unresolvedNames } from "./model/column-uses.ts";
import { commandTag } from "./model/command-tags.ts";
import { commentStatements } from "./model/comment-statements.ts";
import {
  applyComments,
  commentTypeProblems,
  functionComments,
  isUndeclared,
  objectComments,
  resolveComment,
  slotOf,
  tableComments,
  viewComments,
  withoutDefaultComments,
} from "./model/comments.ts";
import type { CommentState } from "./model/comments.ts";
import {
  collateKind,
  columnConstraintModel,
  constraintIndexRefusal,
  constraintNames,
  createdValid,
  fdwOptionsKind,
  foreignKeyReferences,
  hasOwnIndex,
  isLeadingKind,
  tableConstraintModel,
} from "./model/constraints.ts";
import {
  conversionEncoding,
  conversionFunctionShape,
  conversionModel,
  conversionSource,
  conversionStatements,
  hasDefaultConversion,
  movedConversion,
  orderConversions,
  withConversionOwner,
} from "./model/conversions.ts";
import {
  copiedColumns,
  copiedStatement,
  copiedTable,
  copyColumnRefusal,
  copyOptionRefusal,
  copyWhereRefusal,
  hasInsteadOfInsert,
} from "./model/copy.ts";
import type { CopiedColumn } from "./model/copy.ts";
import { currentOfRefusal, cursorScan } from "./model/current-of.ts";
import type { CursorScan } from "./model/current-of.ts";
import { applyRoleSwitches, createsForCurrentRole, elementRole } from "./model/current-role.ts";
import { currentOfWrites, cursorQuery, cursorsOf, declarationRefusal } from "./model/cursors.ts";
import { structureCosts } from "./model/data-flow-costs.ts";
import { flowLowering } from "./model/data-flow.ts";
import type { ReplayState } from "./model/data-flow.ts";
import {
  mergeAssignments,
  qualified,
  queryVerb,
  resolveDataStatement,
} from "./model/data-resolution.ts";
import type { DataFacts, DataStatement } from "./model/data-resolution.ts";
import { columnTypeMessage, fromDataType, isEnumDataType, toDataType } from "./model/data-type.ts";
import type { DataType } from "./model/data-type.ts";
import {
  alterDatabase,
  alterDatabaseOwner,
  alterDatabaseSetting,
  alterDatabaseTablespace,
  createDatabase,
  dropDatabase,
  refreshDatabaseCollationVersion,
  renameDatabase,
} from "./model/database-statements.ts";
import { clusterDatabaseScope } from "./model/databases.ts";
import {
  castKey,
  castStatements,
  createCast,
  existingCast,
  isBinaryCoercible,
  orderCasts,
  typeFacts,
} from "./model/declared-casts.ts";
import type { CastTable, CastTypes } from "./model/declared-casts.ts";
import {
  foldDefaultPrivileges,
  orderDefaultPrivileges,
} from "./model/default-privilege-entries.ts";
import type { DefaultPrivilegesState } from "./model/default-privilege-entries.ts";
import {
  applyAtCreation,
  beforeCreation,
  changeDefaultPrivileges,
} from "./model/default-privileges.ts";
import {
  alteredDomain,
  baseOf,
  dependencyOrder,
  domainChecks,
  domainCollisions,
  domainModel,
  domainStatements,
  notNullOf,
  orderDomains,
  referencedTypes,
  withConstraintComment,
} from "./model/domains.ts";
import type { DomainScope } from "./model/domains.ts";
import {
  unknownEnumValues,
  visitDataEnumLiterals,
  visitInsertEnumLiterals,
} from "./model/enum-literals.ts";
import type { VisitEnumLiteral } from "./model/enum-literals.ts";
import {
  addEnumValue,
  createEnumStatements,
  enumCollisions,
  enumModel,
  enumScope,
  enumTypeSyntax,
  managedEnum,
  modelUserTypes,
  orderEnums,
  resolveUserTypes,
  shadowedTypeName,
  spellingProblems,
} from "./model/enums.ts";
import type { EnumProblem, EnumScope } from "./model/enums.ts";
import {
  eventTriggerModel,
  eventTriggerStatements,
  withEventTriggerOwner,
  withEventTriggerState,
} from "./model/event-triggers.ts";
import { excludeAsIndex, excludeProblems } from "./model/exclusions.ts";
import { examinedStatement, explainOptionRefusal } from "./model/explain.ts";
import { dropExtensions, setExtensionSchema, updateExtension } from "./model/extension-changes.ts";
import { moveTextSearchObject } from "./model/extension-member-moves.ts";
import {
  changeMember,
  functionLabel as describeFunction,
  listMembers,
  lostMembers,
  memberStatements,
} from "./model/extension-members.ts";
import {
  declaresUnlistedExtension,
  defaultExtension,
  extensionModel,
  extensionPositions,
  extensionProblems,
  extensionSchema,
  extensionStatements,
  fixedExtensionSchema,
  isDefaultExtension,
  orderExtensions,
  requiredExtensions,
  requirementProblems,
  writtenName,
} from "./model/extensions/declarations.ts";
import { indexExtensionProblems } from "./model/extensions/indexes.ts";
import { resolveExtensionTypes } from "./model/extensions/types.ts";
import type { ExtensionScope } from "./model/extensions/types.ts";
import { externalUses } from "./model/external-uses.ts";
import {
  externalFunctionModel,
  externalStatements,
  externalTableModel,
  orderExternals,
} from "./model/externals.ts";
import {
  alteredServer,
  alteredWrapper,
  applyOptions,
  foreignDataStatements,
  isExternalForeignData,
  mappingName,
  mappingRole,
  mappingWithOptions,
  orderForeignData,
  renamedForeignData,
  serverId,
  serverMappings,
  serverModel,
  serverWrapper,
  userMappingId,
  userMappingModel,
  withForeignDataOwner,
  withWrapperName,
  wrapperFunctionShapes,
  wrapperId,
  wrapperModel,
  wrapperReference,
  wrapperServers,
  wrapperSource,
} from "./model/foreign-data.ts";
import type {
  NamedForeignData,
  UserMapping,
  WrapperFunctionReference,
  WrapperScope,
} from "./model/foreign-data.ts";
import {
  columnOptionList,
  fdwOptionsEntries,
  foreignActionRefusal,
  foreignElementRefusal,
  foreignTableOptions,
  isForeignTable,
  optionsOnTableRefusal,
  tableOptionList,
} from "./model/foreign-tables.ts";
import {
  callName,
  isWrapperFunction,
  mayBeComposite,
  qualifyBuiltinCalls,
  resolveCalls,
  resolveLanguageFunction,
  returnsSet,
} from "./model/function-calls.ts";
import type { CallPosition, CallScope } from "./model/function-calls.ts";
import {
  aggregateInputs,
  argumentsOf,
  callableFunctions,
  functionModel,
  functionOwner,
  isAggregate,
  isProcedure,
  lateFunctionKeys,
  orderFunctions,
  replacementRefusals,
  resolveRoutine,
  routineKind,
  routineKindText,
  supportFunction,
  typeValue,
  undeclaredBodyColumns,
} from "./model/functions.ts";
import type { Properties } from "./model/functions.ts";
import {
  defaultNamespace,
  maxNameBytes,
  namespaceModel,
  nameTooLong,
  ownerOption,
  predefinedNamespaces,
  relationIdentity,
  reservedNamespaceName,
} from "./model/identity.ts";
import {
  cluster as clusterRelation,
  namesPartitioned,
  reindex,
} from "./model/index-maintenance.ts";
import type { IndexMaintenanceScope, OpenedRelation } from "./model/index-maintenance.ts";
import { clusteredOn, clusterOn, replicaIdentityIndex } from "./model/index-properties.ts";
import {
  indexModel,
  indexParameterRefusal,
  methodViolations,
  termColumn,
  undeclaredIndexColumns,
} from "./model/indexes.ts";
import type { ColumnTypes } from "./model/indexes.ts";
import {
  attachedToParent,
  checkGiven,
  checksOf,
  childKeys,
  columnGiven,
  columnParents,
  columnTaken,
  constraintParents,
  constraintRemoved,
  constraintsGiven,
  constraintTaken,
  descendantKeys,
  detachedFromParent,
  inheritsDown,
  markedConstraint,
  markedNotNull,
  mergedWithParents,
  notNullGiven,
  notNullKept,
  parentKey,
  parentsFirst,
  parentsOf,
  precedingTables,
  treeChildKeys,
  treeDescendantKeys,
} from "./model/inheritance.ts";
import type { ParentName } from "./model/inheritance.ts";
import {
  identitySequenceColumnKind,
  labelSlot,
  moveSlot,
  pruneAttached,
  readAttachedSlot,
  readPrivilegeSlot,
} from "./model/label-slots.ts";
import {
  languageFunctionNames,
  languageModel,
  languageSource,
  languageStatements,
  routineLanguage,
  withLanguageOwner,
} from "./model/languages.ts";
import type { LanguageFunctionReference, LanguageScope } from "./model/languages.ts";
import { largeObjectRefusal } from "./model/large-objects.ts";
import { likeChecks, likeColumns, likeFlags, likeIndexes, likeStatistics } from "./model/like.ts";
import type { LikeCopy, LikeResult } from "./model/like.ts";
import { maintenanceNameRefusal, maintenanceOptionRefusal } from "./model/maintenance.ts";
import type { MaintainedRelation } from "./model/maintenance.ts";
import {
  declarationOf,
  materializedOptionsOf,
  materializedPropertyStatements,
  viewAsTable,
  withColumnAction,
  withViewDependency,
} from "./model/materialized-views.ts";
import {
  dropNamespaces,
  ownedNamespace,
  qualifiedKeyMover,
  renameNamespace,
  schemaDropper,
} from "./model/namespace-changes.ts";
import { namespaceStatement } from "./model/namespaces.ts";
import { objectOwner } from "./model/object-access.ts";
import {
  changeObjectPrivileges,
  followOwners,
  isObjectPrivileges,
  listOwners,
} from "./model/object-privileges.ts";
import {
  classChanges,
  dropClassUses,
  registerClassOps,
  renameClassUses,
} from "./model/operator-class-uses.ts";
import { hasDefaultBtreeClass } from "./model/operator-classes.ts";
import type { ClassScope } from "./model/operator-classes.ts";
import {
  alterOperatorClass,
  createOperatorClass,
  createOperatorFamily,
  dropOperatorClass,
} from "./model/operator-families.ts";
import type { FamilyScope, Outcome } from "./model/operator-families.ts";
import { canonicalMembers, followOperator } from "./model/operator-family-members.ts";
import {
  operatorFamilyStatements,
  orderOperatorFamilies,
} from "./model/operator-family-writing.ts";
import {
  commutatorKey,
  hashesKey,
  isShellOperator,
  joinKey,
  joinTypes,
  linkOperator,
  mergesKey,
  movedOperator,
  moveOperator,
  negatorKey,
  operatorDescription,
  operatorFunctionKey,
  operatorFunctionTypes,
  operatorModel,
  operatorOperands,
  operatorParamsProblem,
  operatorReference,
  operatorSignature,
  operatorSource,
  operatorStatements,
  operatorText,
  orderOperators,
  resolveOperatorFunction,
  restrictKey,
  restrictTypes,
  returnsCatalogType,
  withOperatorKey,
  withOperatorOwner,
} from "./model/operators.ts";
import type { OperatorProblem, OperatorReference } from "./model/operators.ts";
import { dropOwned, reassignOwned } from "./model/owned.ts";
import type { OwnedDropContext } from "./model/owned.ts";
import {
  detachForeignKeys,
  foreignKeyNameClash,
  reconcileForeignKeys,
} from "./model/partition-foreign-keys.ts";
import {
  cloneIndexToPartitions,
  cloneKeysToPartitions,
  detachIndexes,
  inheritIndexesAndKeys,
} from "./model/partition-index-clones.ts";
import { indexWritings, writingKey } from "./model/partition-index-writing.ts";
import { keyConstraintsOf } from "./model/partition-indexes.ts";
import { treeRelations, writtenKeys } from "./model/partition-tree.ts";
import {
  addTriggerClones,
  isTriggerClone,
  pruneTriggerClones,
  rowTriggersOf,
  triggerClonePlan,
  triggerClonesOf,
} from "./model/partition-trigger-clones.ts";
import {
  isPartitioned,
  keyColumnProblem,
  keyedConstraintProblem,
  noInheritProblem,
  partitionedProperties,
  partitionedSetProblem,
  partitionKeyModel,
  partitionProblem,
} from "./model/partitioning.ts";
import type { PartitionProblem } from "./model/partitioning.ts";
import {
  attachedAsPartition,
  detachedPartition,
  mergedWithPartitionParent,
  partitionBoundModel,
  partitionKeys,
  partitionLinkOf,
  siblingsOf,
  withDetachedCheck,
} from "./model/partitions.ts";
import type { Sibling } from "./model/partitions.ts";
import {
  byPolicy,
  policyDefinition,
  policyRoles,
  policyStatements,
  setReturningCall,
} from "./model/policies.ts";
import { concurrentlyRefusal, notPopulated, unpopulatedRead } from "./model/population.ts";
import {
  argumentProblem,
  preparedColumns,
  preparedParameterTypes,
  resultChanged,
  valuesProblem,
  withRunStatements,
} from "./model/prepared-statements.ts";
import type { ArgumentScope, PreparedFacts } from "./model/prepared-statements.ts";
import { changePrivileges, isClusterPrivileges } from "./model/privilege-statements.ts";
import { privilegeVerb, targetObjects } from "./model/privilege-targets.ts";
import {
  defaultPrivilegeStatements,
  foldPrivileges,
  orderPrivileges,
  privilegeStatements,
} from "./model/privilege-writing.ts";
import { cteQuery, writeOutputs } from "./model/query-nodes.ts";
import {
  analyseQuery,
  createTableInsert,
  declaredCastsOf,
  selectIntoTable,
} from "./model/query-result-types.ts";
import type { OuterRelation } from "./model/query-result-types.ts";
import {
  multirangeIdentity,
  rangeCollisions,
  rangeConstructors,
  rangeModel,
  rangeOfMultirange,
} from "./model/range-types.ts";
import { readOnlyRefusal, readOnlyTransaction } from "./model/read-only.ts";
import {
  alterGroupMembers,
  alterRole,
  alterRoleSetting,
  changeRoleMembership,
  clusterState,
  createRole,
  dropRole,
  environmentOf,
  renameRole,
  roleScope,
} from "./model/role-statements.ts";
import type { ClusterRefusal, ClusterState } from "./model/role-statements.ts";
import {
  ownCreated,
  ownedKeys,
  resolvePlainRole,
  resolveRole,
  roleReferences,
  withoutOwner,
} from "./model/roles.ts";
import type { RoleHolders } from "./model/roles.ts";
import { callProblem, doProblem } from "./model/routine-calls.ts";
import {
  transformId,
  transformText,
  transformUsers,
  typeText,
} from "./model/routine-transforms.ts";
import {
  copyRuleRefusal,
  partsRewrite,
  replicaWritesOf,
  rewrittenFacts,
  ruleRewrite,
  rulesRefusal,
} from "./model/rule-rewrite.ts";
import {
  byRule,
  firingRules,
  readsRow,
  ruleDefinition,
  ruleListRefusal,
  ruleState,
  ruleStatements,
  ruleStateOfMode,
  viewRuleName,
  withRuleState,
} from "./model/rules.ts";
import type { ListColumn } from "./model/rules.ts";
import { schemaName, schemaOwner, schemaPlan } from "./model/schema-elements.ts";
import { systemColumns } from "./model/scopes.ts";
import {
  inSearchPath,
  noSchemaSelected,
  searched,
  searchPathsOf,
  withCreatedNames,
} from "./model/search-path.ts";
import type { SearchPath } from "./model/search-path.ts";
import {
  foldSecurityLabels,
  resolveSecurityLabel,
  securityLabelStatements,
} from "./model/security-labels.ts";
import { seedExternals } from "./model/seeded-externals.ts";
import {
  alteredSequenceModel,
  alterSequenceSyntax,
  nextvalDefault,
  ownedByOf,
  sequenceFunctionCalls,
  sequenceModel,
  sequencePersistenceSyntax,
  sequenceRoleSyntax,
  sequenceSyntax,
} from "./model/sequences.ts";
import { serialColumns } from "./model/serial.ts";
import { replicationRoleOf, sessionSettingsOf, settingNames } from "./model/session-settings.ts";
import { constraintProblem } from "./model/set-constraints.ts";
import { isDiscardAll, settingEffects } from "./model/setting-changes.ts";
import { sessionSettingRefusal } from "./model/setting-values.ts";
import {
  byStatistics,
  derivedStatisticsName,
  maxStatisticsTerms,
  modelKinds,
  noBtreeClassMessage,
  statisticsDefinition,
  statisticsStatements,
  statisticsTargetOption,
  withoutQualifiers,
} from "./model/statistics.ts";
import { alterSystem } from "./model/system-settings.ts";
import {
  accessMethodOf,
  alteredTableOptions,
  foreignOptionsOption,
  inheritedTablespace,
  movedByAll,
  ofTypeOption,
  partitionByOption,
  partitionOfOption,
  replicaIdentityOption,
  tableOptionsOf,
  unloggedOption,
} from "./model/table-options.ts";
import {
  indexPropertyStatements,
  tableAdditions,
  tablePropertyStatements,
  tableStatements,
} from "./model/tables.ts";
import {
  alterTablespaceOptions,
  alterTablespaceOwner,
  clusterTablespaceScope,
  createTablespace,
  dropTablespace,
  renameTablespace,
  reservedTablespaceName,
} from "./model/tablespace-statements.ts";
import type { TablespaceContext } from "./model/tablespace-statements.ts";
import {
  constraintInTablespace,
  defaultIndexTablespace,
  indexInTablespace,
  resolveTablespaces,
  tablespaceKind,
  tablespaceReferences,
  withDefaultTablespace,
  withSystemNames,
} from "./model/tablespaces.ts";
import {
  periodActionProblem,
  periodReferenceProblem,
  temporalKeyProblems,
} from "./model/temporal-keys.ts";
import {
  dropsTemporaries,
  endTransaction,
  externalTable,
  onCommitOf,
  temporaryOf,
  temporarySchema,
  temporarySequenceOf,
  temporaryTarget,
  undeclared,
  usesTemporaries,
} from "./model/temporary-tables.ts";
import type {
  Temporaries,
  TemporarySequence,
  TemporarySequences,
  TemporaryTable,
} from "./model/temporary-tables.ts";
import {
  alteredOptions,
  builtinConfigurationParser,
  builtinMappings,
  configurationMappings,
  configurationModel,
  configurationParser,
  dictionaryModel,
  dictionaryOptions,
  dictionaryTemplate,
  droppedTokens,
  mappedTokens,
  optionsProblem,
  orderTextSearch,
  parserFunctions,
  parserModel,
  parserTokenTypes,
  quotedName,
  recordedOptions,
  replacedDictionary,
  templateFunctions,
  templateModel,
  textSearchFunctionShapes,
  textSearchSource,
  textSearchStatements,
  textSearchUsers,
  unknownToken,
  withMappings,
  withTextSearchOwner,
} from "./model/text-search.ts";
import type {
  TextSearchMapping,
  TextSearchReference,
  TextSearchScope,
  TextSearchSource,
} from "./model/text-search.ts";
import {
  blockedForm,
  isDiscarded,
  isStep,
  savedContents,
  savedRecord,
  standingStatements,
  transactionsOf,
} from "./model/transactions.ts";
import type { BlockedForm } from "./model/transactions.ts";
import {
  clauseTransforms,
  cycleFunctions,
  functionsOf,
  orderWithTransforms,
  withoutClause,
} from "./model/transform-order.ts";
import { transformStatements } from "./model/transform-statements.ts";
import {
  resolveRoutineTransforms,
  resolveTransformFunction,
  transformFunctionProblem,
  transformModel,
} from "./model/transforms.ts";
import { stateStatements } from "./model/trigger-state-statements.ts";
import type { ReplicationRole } from "./model/trigger-states.ts";
import {
  orderTriggers,
  triggerDependencies,
  triggerModel,
  triggerStatements,
} from "./model/triggers.ts";
import { dropTypes, relocateType, renameValue } from "./model/type-changes.ts";
import type { TypeStructure } from "./model/type-changes.ts";
import type { ValueSettings } from "./model/value-settings.ts";

registerClassOps({ dropConstraint, dropIndexes, dropTables, dropTypes, setIndexes });
import {
  byPublication,
  changeObjects,
  externalMembersOf,
  filterProblem,
  initialPublication,
  publicationDefinition,
  publicationMemberStatements,
  publicationState,
  publicationStatements,
  replicaWriteRefusal,
  systemColumnNames,
  viaRootRefusal,
  withParameters,
  withPublicationOwner,
} from "./model/publications.ts";
import type { PublicationMember, PublicationState, ResolvedObjects } from "./model/publications.ts";
import {
  bySubscription,
  createdSubscription,
  skipRefusal,
  subscriptionDefinition,
  subscriptionEnabled,
  subscriptionPublications,
  subscriptionRefreshed,
  subscriptionState,
  subscriptionStatements,
  subscriptionWithParameters,
  withSubscriptionOwner,
} from "./model/subscriptions.ts";
import { lacksAssignment, typeLabel, withDeclaredCasts } from "./model/type-resolution.ts";
import { ofProblem, ofTypeEntry, ofTypeOf, typedDefinition } from "./model/typed-tables.ts";
import {
  attributesOf,
  compositeModel,
  createTypeStatements,
  orderTypes,
  ownerOf,
  shellModel,
  typeCollisions,
} from "./model/types.ts";
import type { TypeAttribute } from "./model/types.ts";
import { viewIndexStatements } from "./model/view-indexes.ts";
import { checkOptionRefusal } from "./model/view-writes.ts";
import {
  alteredViewOptions,
  columnDefaultsKey,
  isMaterialized,
  queryRelations,
  replaceViewRefusal,
  resolveQuery,
  resolveWrites,
  storedView,
  viewDefaultStatements,
  viewIndexesOption,
  viewModel,
  viewOptionKeys,
  viewOptionsOf,
  viewSyntax,
  writingTags,
} from "./model/views.ts";
import type { ViewColumn } from "./model/views.ts";
import { virtualTablesUnsupported } from "./model/virtual-tables.ts";

type Side = DiffDiagnostic["side"];

/** The remedy for an object in a schema the files do not create (ADR 0024). */
const externalHint = "declare objects that another tool owns with DECLARE EXTERNAL";

/** Why the schema of a new object is not declared: none was written, or the one written is missing. */
const missingSchema = (written: string | undefined, schema: string | undefined, what: string) =>
  written === undefined && schema === defaultNamespace
    ? noSchemaSelected
    : `${what} is in schema ${schema}, which no earlier CREATE SCHEMA declares; ${externalHint}`;

/** The positions whose expressions are typed over their table (Decision 2.5). */
const typedPositions: ReadonlySet<CallPosition> = new Set<CallPosition>([
  "check",
  "default",
  "generated",
  "index expression",
  "index predicate",
  "partition key",
  "virtual",
]);

/** The sequence checks of the schema being read, which a table's expressions need. */
interface TableHooks {
  /** The expression with its function calls resolved (ADR 0023 Decision 5). */
  readonly calls: <T>(
    position: CallPosition,
    place: string,
    node: T,
    column?: string,
    /** The table the expression is typed over, when the position has columns in scope. */
    over?: () => DatabaseTable | undefined,
  ) => T;
  /** The declared operator classes, for the classes an `EXCLUDE` writes (ADR 0073 Decision 4.3). */
  readonly classes: () => ClassScope;
  /** What PostgreSQL refuses in `COLLATE` on a column of `type`: no such collation, or a type with none. */
  readonly collation: (
    reference: CollationReference,
    type: DataType | null,
  ) => CollationProblem | undefined;
  /** What the access method of an `EXCLUDE` refuses, with the codes of its diagnostics. */
  readonly excludeProblems: (
    item: ExcludeTableConstraint,
    columnTypes: ColumnTypes,
  ) => readonly { readonly code: string; readonly column?: string; readonly message: string }[];
  /** The built-in method whose capabilities the declared index method has (ADR 0073 Decision 6.3). */
  readonly indexLike: (written: string | undefined) => string | undefined;
  /** The tablespace of an index `LIKE` copies without one (`default_tablespace`). */
  readonly indexTablespace?: string | undefined;
  /**
   * The column of the parent that a partition's `name [WITH OPTIONS] …` element names: present
   * exactly when the table is a partition, whose elements take their types from its parent.
   */
  readonly inheritedColumn?: (name: string) => DatabaseColumn | undefined;
  /** What a `LIKE` element copies, or none after its source has been refused. */
  readonly like?: (element: TableLike) => LikeCopy | undefined;
  /** The `Default` constraint with its `nextval` call resolved to a sequence. */
  readonly resolveDefault: (model: Constraint, column: string) => Constraint;
  /** Reports the sequence functions called in `node`, which stands in `place`. */
  readonly scan: (place: string, node: unknown, column?: string) => void;
  /** Whether a relation of the table's schema has the name, which an index copied by `LIKE` cannot take. */
  readonly taken?: (name: string) => boolean;
  /** What PostgreSQL refuses in a key `WITHOUT OVERLAPS`, with the codes of its diagnostics. */
  readonly temporalKeyProblems: (
    item: PrimaryKeyTableConstraint | UniqueTableConstraint,
    columnTypes: ColumnTypes,
  ) => readonly { readonly code: string; readonly column?: string; readonly message: string }[];
}

/** A serial column of a table and the integer type its sequence has. */
interface SerialColumn {
  readonly column: string;
  readonly dataType: string;
}

/** The constraints a serial column cannot combine with, and what PostgreSQL calls them. */
const serialConflicts: Readonly<Record<string, string>> = {
  Default: "DEFAULT",
  Generated: "GENERATED ALWAYS AS (…)",
  Identity: "GENERATED … AS IDENTITY",
  Null: "NULL",
};

/**
 * What PostgreSQL refuses in the column list of `ON DELETE SET NULL | SET DEFAULT (…)`: a column
 * the table does not declare, then one that is not a column of the foreign key.
 */
const deleteColumnsProblem = (
  listed: readonly string[] | undefined,
  own: readonly string[],
  declared: readonly string[],
): { readonly code: string; readonly column: string; readonly message: string } | undefined => {
  const unknown = (listed ?? []).find((column) => !declared.includes(column));
  if (unknown !== undefined) {
    return {
      code: "UndeclaredColumn",
      column: unknown,
      message: `column "${unknown}" referenced in foreign key constraint does not exist`,
    };
  }
  const outside = (listed ?? []).find((column) => !own.includes(column));
  return outside === undefined
    ? undefined
    : {
        code: "IncompatibleChange",
        column: outside,
        message: `column "${outside}" referenced in ON DELETE SET action must be part of foreign key`,
      };
};

/** The model of a table and its serial columns, with the diagnostics of its names and types. */
const tableModel = (
  statement: CreateTable,
  identity: TableIdentity,
  report: (code: string, message: string, column?: string) => void,
  hooks: TableHooks,
): {
  readonly likes: readonly LikeResult[];
  readonly serials: readonly SerialColumn[];
  readonly table: DatabaseTable;
} => {
  const serials: SerialColumn[] = [];
  const names = (owner: string, items: readonly string[], column?: string) => {
    for (const name of items) {
      if (nameTooLong(name)) {
        report(
          "NameTooLong",
          `Name ${JSON.stringify(name)} in ${owner} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          column,
        );
      }
    }
  };
  const label = `table ${identity.schema}.${identity.name}`;
  names(label, [...(statement.schema === undefined ? [] : [statement.schema]), statement.name]);
  /**
   * The elements, where a partition's `name [WITH OPTIONS] …` is a column definition of the parent's
   * type (PostgreSQL refuses a name the parent lacks, a name twice and an identity).
   */
  const inherited = new Map<ColumnDefinition, DatabaseColumn>();
  const elements = statement.elements.flatMap((item): readonly TableElement[] => {
    if (item._tag !== "ColumnOptions" || hooks.inheritedColumn === undefined) {
      return [item];
    }
    const parentColumn = hooks.inheritedColumn(item.name);
    if (parentColumn === undefined) {
      report("UndeclaredColumn", `${label}: column "${item.name}" does not exist`, item.name);
      return [];
    }
    if (
      statement.elements.findIndex(
        (other) => other._tag === "ColumnOptions" && other.name === item.name,
      ) !== statement.elements.indexOf(item)
    ) {
      report(
        "DuplicateColumn",
        `${label}: column "${item.name}" specified more than once`,
        item.name,
      );
      return [];
    }
    if (item.constraints.some((constraint) => constraint._tag === "Identity")) {
      report(
        "IncompatibleChange",
        `${label}: identity columns are not supported on partitions`,
        item.name,
      );
      return [];
    }
    const definition: ColumnDefinition = {
      _tag: "ColumnDefinition",
      constraints: item.constraints,
      name: item.name,
      type: { name: "integer" } as TypeName,
    };
    inherited.set(definition, parentColumn);
    return [definition];
  });
  /** What each `LIKE` element copies, read before the elements so that its columns are declared. */
  const copies = new Map<TableLike, LikeCopy | undefined>();
  for (const element of elements) {
    if (element._tag === "Like") {
      copies.set(element, hooks.like?.(element));
    }
  }
  const copiedColumns = [...copies.values()].flatMap((copy) => copy?.columns ?? []);
  /** The names of the columns the table declares, written or copied. */
  const declaredNames = [
    ...elements.flatMap((item) => (item._tag === "ColumnDefinition" ? [item.name] : [])),
    ...copiedColumns.map((column) => column.name),
  ];
  /** The type of a declared column, for the operator classes of an `EXCLUDE`. */
  const declaredTypes: ColumnTypes = (name) => {
    const column = elements.find(
      (element) => element._tag === "ColumnDefinition" && element.name === name,
    ) as ColumnDefinition | undefined;
    if (column === undefined) {
      return copiedColumns.find((item) => item.name === name)?.dataType as DataType | undefined;
    }
    const fromParent = inherited.get(column);
    if (fromParent !== undefined) {
      return fromParent.dataType as unknown as DataType;
    }
    const spelling = serialSpelling(column.type);
    if (spelling !== undefined) {
      return { name: serialTypes[spelling] } as DataType;
    }
    const made = toDataType(column.type as TypeName);
    return Result.isSuccess(made) ? made.success : undefined;
  };
  /** The table as far as its columns are typed, which its expressions are typed over. */
  let defined: DatabaseTable | undefined;
  const definedTable = (): DatabaseTable => {
    defined ??= {
      columns: declaredNames.flatMap((name) => {
        const dataType = declaredTypes(name);
        return dataType === undefined
          ? []
          : [{ constraints: [], dataType, key: name, name } as unknown as DatabaseColumn];
      }),
      constraints: [],
      identity,
      name: identity.name,
      options: {},
    };
    return defined;
  };
  const columns: DatabaseColumn[] = [];
  const constraints: Constraint[] = [];
  /** The table-level NOT NULL constraints: they join their column's own once all are known. */
  const notNulls: NotNullTableConstraint[] = [];
  for (const element of elements) {
    if (element._tag === "Like") {
      const copy = copies.get(element);
      if (copy !== undefined) {
        columns.push(...copy.columns);
        constraints.push(...copy.checks);
      }
      continue;
    }
    if (element._tag === "ColumnOptions") {
      // A typed table is refused before its elements are read, and a partition's are definitions.
      continue;
    }
    if (element._tag === "NotNull") {
      notNulls.push(element);
      names(label, [element.column, ...(element.name === undefined ? [] : [element.name])]);
      continue;
    }
    if (element._tag !== "ColumnDefinition") {
      const written =
        element._tag === "Check"
          ? {
              ...element,
              expression: hooks.calls(
                "check",
                `a CHECK constraint of ${label}`,
                element.expression,
                undefined,
                definedTable,
              ),
            }
          : element._tag === "Exclude"
            ? {
                ...element,
                elements: element.elements.map((item) => ({
                  ...item,
                  expression: hooks.calls(
                    "index expression",
                    `an EXCLUDE constraint of ${label}`,
                    item.expression,
                    undefined,
                    definedTable,
                  ),
                })),
                ...(element.where === undefined
                  ? {}
                  : {
                      where: hooks.calls(
                        "index predicate",
                        `the predicate of an EXCLUDE constraint of ${label}`,
                        element.where,
                        undefined,
                        definedTable,
                      ),
                    }),
              }
            : element;
      const refusedIndex = constraintIndexRefusal(
        element,
        element._tag === "Exclude" ? hooks.indexLike(element.method) : undefined,
      );
      if (refusedIndex !== undefined) {
        report("IncompatibleChange", `${label}: ${refusedIndex}`);
      }
      if (element._tag === "Exclude") {
        for (const column of undeclaredIndexColumns(
          excludeAsIndex(element),
          identity,
          declaredNames,
        )) {
          report(
            "UndeclaredColumn",
            `${label}: an EXCLUDE constraint reads column ${column}, which the table does not declare`,
            column,
          );
        }
        for (const problem of hooks.excludeProblems(element, declaredTypes)) {
          report(problem.code, `${label}: ${problem.message}`, problem.column);
        }
      }
      if (element._tag === "Unique" || element._tag === "PrimaryKey") {
        for (const problem of hooks.temporalKeyProblems(element, declaredTypes)) {
          report(problem.code, `${label}: ${problem.message}`, problem.column);
        }
      }
      if (element._tag === "ForeignKey") {
        const problem = deleteColumnsProblem(
          element.onDeleteColumns,
          element.columns,
          declaredNames,
        );
        if (problem !== undefined) {
          report(problem.code, `${label}: ${problem.message}`, problem.column);
        }
      }
      // PostgreSQL marks the constraints of a new table valid, even when NOT VALID is written.
      const model = createdValid(
        tableConstraintModel(
          written,
          declaredTypes,
          written._tag === "Exclude" ? hooks.indexLike(written.method) : undefined,
          hooks.classes(),
        ),
      );
      hooks.scan(label, element);
      names(label, constraintNames(model));
      constraints.push(model);
      continue;
    }
    const parentColumn = inherited.get(element);
    const spelling = parentColumn === undefined ? serialSpelling(element.type) : undefined;
    const dataType =
      parentColumn !== undefined
        ? Result.succeed(parentColumn.dataType as unknown as DataType)
        : spelling === undefined
          ? toDataType(element.type as TypeName)
          : Result.succeed<DataType>({ name: serialTypes[spelling] });
    if (Result.isFailure(dataType)) {
      report("InvalidDataType", columnTypeMessage(element.name, dataType.failure), element.name);
    }
    if (parentColumn === undefined && element.collation !== undefined) {
      const problem = hooks.collation(
        element,
        Result.isSuccess(dataType) ? dataType.success : null,
      );
      if (problem !== undefined) {
        report(problem.code, `Column ${element.name}: ${problem.message}`, element.name);
      }
    }
    const defined = definedEntries(Result.isSuccess(dataType) ? dataType.success : null, element);
    if ("refusal" in defined) {
      report("IncompatibleChange", `Column ${element.name}: ${defined.refusal}`, element.name);
    }
    const columnConstraints: Constraint[] = [
      ...(parentColumn !== undefined
        ? parentColumn.constraints.filter((item) => item.kind === collateKind)
        : collateEntries(element)),
      ...("entries" in defined ? defined.entries : []),
      ...fdwOptionsEntries(element.options),
      ...element.constraints.map((original) => {
        const constraint =
          original._tag === "Check" || original._tag === "Default" || original._tag === "Generated"
            ? {
                ...original,
                expression: hooks.calls(
                  original._tag === "Check"
                    ? "check"
                    : original._tag === "Default"
                      ? "default"
                      : original.storage === "VIRTUAL"
                        ? "virtual"
                        : "generated",
                  `${
                    original._tag === "Check"
                      ? "the CHECK constraint"
                      : original._tag === "Default"
                        ? "the default"
                        : "the generated expression"
                  } of column ${element.name}`,
                  original.expression,
                  element.name,
                  definedTable,
                ),
              }
            : original;
        const refusedIndex = constraintIndexRefusal(constraint);
        if (refusedIndex !== undefined) {
          report("IncompatibleChange", `Column ${element.name}: ${refusedIndex}`, element.name);
        }
        if (constraint._tag === "References") {
          const problem = deleteColumnsProblem(
            constraint.onDeleteColumns,
            [element.name],
            declaredNames,
          );
          if (problem !== undefined) {
            report(problem.code, `Column ${element.name}: ${problem.message}`, problem.column);
          }
        }
        if (constraint._tag === "Identity") {
          // PostgreSQL looks the table up in the schema of a qualified sequence name.
          const other = constraint.options?.find(
            (option) =>
              option._tag === "SequenceName" &&
              option.schema !== undefined &&
              option.schema !== identity.schema,
          );
          if (other?._tag === "SequenceName") {
            report(
              "SequenceOwnerSchema",
              `Column ${element.name}: relation "${other.schema}.${identity.name}" does not exist: SEQUENCE NAME ${other.schema}.${other.name} is in another schema than table ${identity.schema}.${identity.name}, and an identity sequence is in its table's schema`,
              element.name,
            );
          }
        }
        const model = columnConstraintModel(constraint);
        if (constraint._tag === "Default") {
          return hooks.resolveDefault(model, element.name);
        }
        hooks.scan(label, constraint, element.name);
        return model;
      }),
    ];
    names(label, [element.name, ...columnConstraints.flatMap(constraintNames)], element.name);
    if (spelling !== undefined) {
      // ADR 0022 Decision 3: NOT NULL unless declared, and the nextval default last.
      let valid = true;
      for (const constraint of element.constraints) {
        const conflict = serialConflicts[constraint._tag];
        if (conflict !== undefined) {
          valid = false;
          report(
            "InvalidSerialColumn",
            `Column ${element.name} is ${spelling}, which PostgreSQL does not accept with ${conflict}: a serial column is NOT NULL with a nextval default`,
            element.name,
          );
        }
      }
      if (valid) {
        const sequence = serialSequenceName(identity.name, element.name);
        const notNull = columnConstraints.some((item) => item.kind === "NotNull");
        const leading = columnConstraints.findIndex((item) => !isLeadingKind(item.kind));
        columnConstraints.splice(
          leading < 0 ? columnConstraints.length : leading,
          0,
          ...(notNull ? [] : [{ kind: "NotNull", properties: {} }]),
        );
        columnConstraints.push({
          kind: "Default",
          properties: {
            expression: {
              _tag: "NextValue",
              sequence: { name: sequence, schema: identity.schema! },
            },
          },
        });
        serials.push({ column: element.name, dataType: serialTypes[spelling] });
      }
    }
    columns.push({
      constraints: columnConstraints.map((item) =>
        identityInTable(item, identity.name, element.name, statement.unlogged === true),
      ),
      dataType: Result.isSuccess(dataType) ? dataType.success : null,
      key: element.name,
      name: element.name,
    });
  }
  for (const element of notNulls) {
    let at = columns.findIndex((column) => column.name === element.column);
    const fromParent = at < 0 ? hooks.inheritedColumn?.(element.column) : undefined;
    if (fromParent !== undefined) {
      columns.push({
        constraints: fromParent.constraints.filter((item) => item.kind === collateKind),
        dataType: fromParent.dataType,
        key: element.column,
        name: element.column,
      });
      at = columns.length - 1;
    }
    if (at < 0) {
      report(
        "UndeclaredColumn",
        `column ${JSON.stringify(element.column)} of relation ${JSON.stringify(identity.name)} does not exist`,
        element.column,
      );
      continue;
    }
    const merged = createdNotNull(columns[at]!, tableConstraintModel(element));
    if (typeof merged === "string") {
      report("IncompatibleChange", `Column ${element.column}: ${merged}`, element.column);
    } else {
      columns[at] = merged;
    }
  }
  const likes: LikeResult[] = [];
  if (copies.size > 0) {
    // PostgreSQL expands each LIKE into column definitions, so a name written twice is refused.
    const seen = new Set<string>();
    for (let at = 0; at < columns.length; at++) {
      const name = columns[at]!.name;
      if (seen.has(name)) {
        report("DuplicateColumn", `column "${name}" specified more than once`, name);
        columns.splice(at--, 1);
      }
      seen.add(name);
    }
    const current = (): DatabaseTable => ({
      columns,
      constraints,
      identity,
      name: identity.name,
      options: {},
    });
    for (const copy of copies.values()) {
      if (copy === undefined) {
        continue;
      }
      if (!copy.flags.indexes) {
        likes.push({ copy, indexes: [] });
        continue;
      }
      // The table's own indexes and sequences exist first; each copy then takes the names left.
      const own = new Set([
        identity.name,
        ...namedConstraints(current()).flatMap((item) =>
          hasOwnIndex(item.kind) ? [item.name] : [],
        ),
        ...identitySequences([current()]).map((item) => item.name),
        ...serials.map((item) => serialSequenceName(identity.name, item.column)),
      ]);
      const named = likeIndexes(
        copy.source,
        copy.indexes,
        identity.name,
        (name) => own.has(name) || hooks.taken?.(name) === true,
      );
      const hasKey = primaryKeyColumns(current()) !== undefined;
      for (const item of named.constraints) {
        if (item.kind === "PrimaryKey" && hasKey) {
          report(
            "IncompatibleChange",
            `multiple primary keys for table "${identity.name}" are not allowed`,
          );
        } else {
          constraints.push(constraintInTablespace(item, hooks.indexTablespace));
        }
      }
      likes.push({
        copy,
        indexes: named.indexes.map(({ from, index }) => ({
          from,
          index: indexInTablespace(index, hooks.indexTablespace),
        })),
      });
    }
    const resolved = namedConstraints(current());
    const repeated = resolved.find(
      (item, at) =>
        resolved.findIndex((other) => other.name === item.name) !== at &&
        (!item.derived || resolved.some((other) => other.name === item.name && !other.derived)),
    );
    if (repeated !== undefined) {
      report(
        "IncompatibleChange",
        `constraint "${repeated.name}" for relation "${identity.name}" already exists`,
        repeated.column,
      );
    }
  }
  // PostgreSQL refuses a NO INHERIT NOT NULL constraint on a column of the primary key.
  const keyed = primaryKeyColumns({ columns, constraints } as unknown as DatabaseTable) ?? [];
  for (const column of columns.filter((item) => keyed.includes(item.name))) {
    if (
      column.constraints.some(
        (item) => item.kind === "NotNull" && item.properties["noInherit"] === true,
      )
    ) {
      report(
        "IncompatibleChange",
        `Column ${column.name}: conflicting NO INHERIT declaration${column.constraints.some((item) => item.kind === "PrimaryKey") ? "s" : ""} for not-null constraint${column.constraints.some((item) => item.kind === "PrimaryKey") ? "s" : ""} on column "${column.name}"`,
        column.name,
      );
    }
  }
  return {
    likes,
    serials,
    table: { columns, constraints, identity, name: identity.name, options: {} },
  };
};

/** An `ALTER TABLE` action as messages write it, without definitions. */
const actionText = (action: AlterTableStatementAction): string => {
  switch (action._tag) {
    case "AddColumn":
      return `ADD COLUMN ${action.column.name}`;
    case "AddConstraint": {
      const { _tag: kind, name } = action.constraint;
      const words = {
        Check: "CHECK",
        Exclude: "EXCLUDE",
        ForeignKey: "FOREIGN KEY",
        NotNull: "NOT NULL",
        PrimaryKey: "PRIMARY KEY",
      };
      return name === undefined
        ? `ADD ${kind === "Unique" ? "UNIQUE" : words[kind]}`
        : `ADD CONSTRAINT ${name}`;
    }
    case "AddConstraintUsingIndex":
      return `ADD ${action.name === undefined ? "" : `CONSTRAINT ${action.name} `}${action.key === "Unique" ? "UNIQUE" : "PRIMARY KEY"} USING INDEX ${action.index}`;
    case "DropColumn":
      return `DROP COLUMN ${action.column}`;
    case "DropConstraint":
      return `DROP CONSTRAINT ${action.name}`;
    case "ValidateConstraint":
      return `VALIDATE CONSTRAINT ${action.name}`;
    case "AlterConstraint":
      return `ALTER CONSTRAINT ${action.name}`;
    case "SetConstraintInheritance":
      return `ALTER CONSTRAINT ${action.name} ${action.inherit ? "" : "NO "}INHERIT`;
    case "Inherit":
    case "NoInherit":
      return `${action._tag === "Inherit" ? "" : "NO "}INHERIT ${action.parent.name}`;
    case "AttachPartition":
      return `ATTACH PARTITION ${action.partition.name}`;
    case "DetachPartition":
      return `DETACH PARTITION ${action.partition.name}${action.mode === undefined ? "" : ` ${action.mode}`}`;
    case "Of":
      return `OF ${action.type.name}`;
    case "NotOf":
      return "NOT OF";
    case "RenameColumn":
      return `RENAME COLUMN ${action.column} TO ${action.target}`;
    case "RenameConstraint":
      return `RENAME CONSTRAINT ${action.name} TO ${action.target}`;
    case "RenameTable":
      return `RENAME TO ${action.target}`;
    case "SetSchema":
      return `SET SCHEMA ${action.schema}`;
    case "SetDefault":
      return `ALTER COLUMN ${action.column} SET DEFAULT`;
    case "DropDefault":
      return `ALTER COLUMN ${action.column} DROP DEFAULT`;
    case "SetNotNull":
      return `ALTER COLUMN ${action.column} SET NOT NULL`;
    case "DropNotNull":
      return `ALTER COLUMN ${action.column} DROP NOT NULL`;
    case "DropIdentity":
      return `ALTER COLUMN ${action.column} DROP IDENTITY`;
    case "DropExpression":
      return `ALTER COLUMN ${action.column} DROP EXPRESSION`;
    case "SetExpression":
      return `ALTER COLUMN ${action.column} SET EXPRESSION`;
    case "AlterColumnType":
      return `ALTER COLUMN ${action.column} TYPE`;
    case "AddIdentity":
      return `ALTER COLUMN ${action.column} ADD GENERATED`;
    case "SetIdentity":
      return `ALTER COLUMN ${action.column} ${action.changes[0]?._tag === "Restart" ? "RESTART" : `SET ${action.changes[0]?._tag === "Generation" ? "GENERATED" : "identity options"}`}`;
    case "SetStorage":
      return `ALTER COLUMN ${action.column} SET STORAGE`;
    case "SetCompression":
      return `ALTER COLUMN ${action.column} SET COMPRESSION`;
    case "SetStatistics":
      return `ALTER COLUMN ${action.column} SET STATISTICS`;
    case "SetColumnOptions":
      return `ALTER COLUMN ${action.column} SET (…)`;
    case "ResetColumnOptions":
      return `ALTER COLUMN ${action.column} RESET (…)`;
    case "SetOptions":
      return "OPTIONS (…)";
    case "AlterColumnOptions":
      return `ALTER COLUMN ${action.column} OPTIONS (…)`;
    case "SetPersistence":
      return `SET ${action.persistence}`;
    case "SetAccessMethod":
      return `SET ACCESS METHOD ${action.method ?? "DEFAULT"}`;
    case "SetTablespace":
      return `SET TABLESPACE ${action.tablespace}`;
    case "SetParameters":
      return "SET (…)";
    case "ResetParameters":
      return "RESET (…)";
    case "SetWithoutOids":
      return "SET WITHOUT OIDS";
    case "OwnerTo":
      return `OWNER TO ${action.role}`;
    case "ClusterOn":
      return `CLUSTER ON ${action.index}`;
    case "SetWithoutCluster":
      return "SET WITHOUT CLUSTER";
    case "SetRowSecurity":
      return `${action.enabled ? "ENABLE" : "DISABLE"} ROW LEVEL SECURITY`;
    case "SetForceRowSecurity":
      return `${action.forced ? "" : "NO "}FORCE ROW LEVEL SECURITY`;
    case "SetTriggerState": {
      const word = {
        ALWAYS: "ENABLE ALWAYS",
        DISABLED: "DISABLE",
        ORIGIN: "ENABLE",
        REPLICA: "ENABLE REPLICA",
      };
      return `${word[action.mode]} TRIGGER ${typeof action.trigger === "string" ? action.trigger : action.trigger.name}`;
    }
    case "SetRule":
      return `${action.mode === "DISABLE" ? "DISABLE" : "ENABLE"}${action.mode === "REPLICA" || action.mode === "ALWAYS" ? ` ${action.mode}` : ""} RULE ${action.name}`;
    case "ReplicaIdentity":
      return typeof action.identity === "object"
        ? `REPLICA IDENTITY USING INDEX ${action.identity.index}`
        : `REPLICA IDENTITY ${action.identity}`;
  }
};

/** An `ALTER MATERIALIZED VIEW` action as messages write it. */
const materializedActionText = (action: AlterMaterializedViewAction): string => {
  switch (action._tag) {
    case "ClusterOn":
      return `CLUSTER ON ${action.index}`;
    case "OwnerTo":
      return `OWNER TO ${action.role}`;
    case "RenameColumn":
      return `RENAME COLUMN ${action.column} TO ${action.target}`;
    case "RenameTable":
      return `RENAME TO ${action.target}`;
    case "ResetColumnOptions":
      return `ALTER COLUMN ${action.column} RESET (…)`;
    case "ResetParameters":
      return "RESET (…)";
    case "SetAccessMethod":
      return `SET ACCESS METHOD ${action.method ?? "DEFAULT"}`;
    case "SetColumnOptions":
      return `ALTER COLUMN ${action.column} SET (…)`;
    case "SetCompression":
      return `ALTER COLUMN ${action.column} SET COMPRESSION ${action.compression}`;
    case "SetParameters":
      return "SET (…)";
    case "SetSchema":
      return `SET SCHEMA ${action.schema}`;
    case "SetStatistics":
      return `ALTER COLUMN ${action.column} SET STATISTICS ${action.target ?? "DEFAULT"}`;
    case "SetStorage":
      return `ALTER COLUMN ${action.column} SET STORAGE ${action.storage}`;
    case "SetTablespace":
      return `SET TABLESPACE ${action.tablespace}`;
    case "SetWithoutCluster":
      return "SET WITHOUT CLUSTER";
  }
};

/** An `ALTER INDEX` action as messages write it. */
const indexActionText = (action: AlterIndexAction): string => {
  switch (action._tag) {
    case "SetTablespace":
      return `SET TABLESPACE ${action.tablespace}`;
    case "SetParameters":
      return "SET (…)";
    case "ResetParameters":
      return "RESET (…)";
    case "SetStatistics":
      return `ALTER COLUMN ${action.column} SET STATISTICS ${action.target ?? "DEFAULT"}`;
  }
};

const propertyActionTags: ReadonlySet<string> = new Set<AlterTablePropertyAction["_tag"]>([
  "ClusterOn",
  "OwnerTo",
  "ReplicaIdentity",
  "SetWithoutCluster",
  "ResetParameters",
  "SetAccessMethod",
  "SetForceRowSecurity",
  "SetParameters",
  "SetPersistence",
  "SetRowSecurity",
  "SetTablespace",
  "SetWithoutOids",
]);

const isPropertyAction = (action: AlterTableStatementAction): action is AlterTablePropertyAction =>
  propertyActionTags.has(action._tag);

/** Replaces the entries of `map` with those of `saved`. */
const restoreMap = <K, V>(map: Map<K, V>, saved: ReadonlyMap<K, V>): void => {
  map.clear();
  saved.forEach((value, key) => map.set(key, value));
};

/** The `ALTER COLUMN` actions that change a column in place; `SET DEFAULT` is read apart. */
type ColumnChangeAction = Exclude<AlterTableColumnAction, { readonly _tag: "SetDefault" }>;

const columnChangeTags: ReadonlySet<string> = new Set<ColumnChangeAction["_tag"]>([
  "AddIdentity",
  "AlterColumnType",
  "DropDefault",
  "DropExpression",
  "DropIdentity",
  "DropNotNull",
  "ResetColumnOptions",
  "SetColumnOptions",
  "SetCompression",
  "SetExpression",
  "SetIdentity",
  "SetNotNull",
  "SetStatistics",
  "SetStorage",
]);

/** The table of parameters a `RETURN` body is typed against; no statement can name it. */
const parametersIdentity: TableIdentity = { name: "parameters", schema: "pg_function_body" };

/** A statement that writes a relation: the data statements of a `BEGIN ATOMIC` body. */
const isWriting = (item: AtomicStatement): item is Delete | Insert | Merge | Update =>
  (writingTags as readonly string[]).includes(item._tag);

/**
 * Why a statement of a `BEGIN ATOMIC` body is refused where the function is created, or
 * `undefined` when it is modelled. PostgreSQL 18.7 refuses a statement that parse analysis turns
 * into a utility command with 0A000 `%s is not yet supported in unquoted SQL function body`, and
 * `SELECT … INTO` with 42601.
 */
const atomicRefusal = (
  item: AtomicStatement,
): { readonly code: string; readonly message: string } | undefined => {
  switch (item._tag) {
    case "ReturnStatement":
    case "Delete":
    case "Insert":
    case "Merge":
    case "Update":
      return undefined;
    case "QueryStatement":
      return selectIntoTable(item) === undefined
        ? undefined
        : { code: "IncompatibleChange", message: "SELECT ... INTO is not allowed here" };
    default:
      return {
        code: "IncompatibleChange",
        message: `${commandTag(item)} is not yet supported in unquoted SQL function body`,
      };
  }
};

const isColumnChange = (action: AlterTableStatementAction): action is ColumnChangeAction =>
  columnChangeTags.has(action._tag);

/** The object a `COMMENT ON` is reported on. */
const commentIdentity = ({ target }: { readonly target: CommentTarget }): TableIdentity => {
  switch (target.kind) {
    case "COLUMN":
    case "CONSTRAINT":
    case "POLICY":
    case "RULE":
    case "TRIGGER":
      return relationIdentity(target.schema, target.table);
    case "DOMAIN CONSTRAINT":
      return relationIdentity(target.schema, target.domain);
    case "CAST":
    case "LARGE OBJECT":
    case "TRANSFORM":
      return { name: target.kind.toLowerCase() };
    case "AGGREGATE":
    case "COLLATION":
    case "DOMAIN":
    case "FUNCTION":
    case "INDEX":
    case "MATERIALIZED VIEW":
    case "PROCEDURE":
    case "ROUTINE":
    case "SEQUENCE":
    case "STATISTICS":
    case "TABLE":
    case "TYPE":
    case "VIEW":
      return relationIdentity(target.schema, target.name);
    default:
      return { name: (target as { readonly name: string }).name };
  }
};

/**
 * The `BEGIN … COMMIT` envelope of each document that has one, by document index: the positions
 * of its first `BEGIN` whose transaction commits and of the first `COMMIT` without `AND CHAIN`
 * after it, within the document, and the document's offset in the combined statements (ADR 0075
 * planner decision T6).
 */
const transactionEnvelopes = (
  statements: readonly Statement[],
): ReadonlyMap<number, { begin: number; commit: number; offset: number }> => {
  const found = new Map<number, { begin: number; commit: number; offset: number }>();
  const open = new Map<number, { begin: number; offset: number }>();
  for (const [position, statement] of statements.entries()) {
    const { document = 0, statement: at } = statementLocation(statements, position);
    if (statement._tag === "Begin" && !open.has(document) && !found.has(document)) {
      open.set(document, { begin: at, offset: position - at });
    } else if (statement._tag === "Commit" && open.has(document) && !found.has(document)) {
      if (statement.chain !== true) {
        found.set(document, { ...open.get(document)!, commit: at });
      }
    } else if (
      statement._tag === "PrepareTransaction" ||
      (statement._tag === "Rollback" && statement.to === undefined)
    ) {
      open.delete(document);
    }
  }
  return found;
};

/** The statement as messages write it. */
const dataVerbs = {
  CopyFrom: "COPY",
  Delete: "DELETE FROM",
  Insert: "INSERT INTO",
  LockTable: "LOCK TABLE",
  Merge: "MERGE INTO",
  RefreshMaterializedView: "REFRESH MATERIALIZED VIEW",
  SequencePositionCopy: "SELECT setval of",
  Truncate: "TRUNCATE",
  Update: "UPDATE",
} as const;

/** `query` with its data-modifying CTEs read as the queries of their outputs. */
const readableCtes = <Q extends WithClause>(query: Q): Q =>
  query.with === undefined
    ? query
    : { ...query, with: query.with.map((cte) => ({ ...cte, query: cteQuery(cte.query) })) };

/**
 * Calls `visit` for each string literal of an `INSERT`, `UPDATE` or `DELETE` that PostgreSQL
 * reads as an enum label (ADR 0028 Decision 3): the values written to enum columns, the
 * comparisons of conditions and the casts.
 */
const visitDataLabels = (
  statement: CopyFrom | Delete | Insert | Merge | QueryStatement | Update,
  identity: TableIdentity,
  table: DatabaseTable | undefined,
  tables: readonly DatabaseTable[],
  visit: VisitEnumLiteral,
): void => {
  if (statement._tag === "CopyFrom") {
    visitDataEnumLiterals(
      {
        assigned: [],
        read: modelUserTypes([statement.where]),
        target: { ...(table === undefined ? {} : { columns: table.columns }), identity },
      },
      tables,
      visit,
      { identity, place: `COPY ${identity.schema}.${identity.name}`, source: statement },
    );
    return;
  }
  // A data-modifying CTE is visited as the statement it is, and read by the others as its output.
  const holder: WithClause = statement._tag === "QueryStatement" ? statement.query : statement;
  for (const part of holder.with ?? []) {
    if (isCteWrite(part.query)) {
      const written = relationIdentity(part.query.schema, part.query.name);
      visitDataLabels(
        part.query,
        written,
        tables.find((item) => tableKey(item.identity) === tableKey(written)),
        tables,
        visit,
      );
    }
  }
  if (statement._tag === "QueryStatement") {
    visitInsertEnumLiterals(
      resolveQuery(modelUserTypes(readableCtes(statement.query))),
      tables,
      [],
      visit,
      {
        identity,
        place: queryVerb(statement),
        source: statement,
      },
    );
    return;
  }
  const owner = {
    identity,
    place: `${dataVerbs[statement._tag]} ${identity.schema}.${identity.name}`,
    source: statement,
  };
  if (statement.with !== undefined) {
    const ctes = {
      _tag: "Query" as const,
      body: { _tag: "SelectCore" as const, columns: [], distinct: false },
      ...(statement.recursive === undefined ? {} : { recursive: statement.recursive }),
      with: statement.with,
    };
    visitInsertEnumLiterals(
      resolveQuery(modelUserTypes(readableCtes(ctes))),
      tables,
      [],
      visit,
      owner,
    );
  }
  const typeOf = (column: string | undefined) =>
    table?.columns.find((item) => item.name === column)?.dataType ?? null;
  /** The written table and `RETURNING`, as every data statement has them. */
  const written = {
    ...(statement.returning === undefined
      ? {}
      : { returning: modelUserTypes(statement.returning) }),
    target: {
      ...(table === undefined ? {} : { columns: table.columns }),
      ...(statement.alias === undefined ? {} : { alias: statement.alias }),
      identity,
    },
  };
  /** The literals of a `SET` list: those of `= (query)` by the position of its result columns. */
  const assigned = (clauses: readonly SetClause[]) => {
    for (const clause of clauses) {
      if ("targets" in clause && clause.query !== undefined) {
        visitInsertEnumLiterals(
          modelUserTypes(clause.query),
          tables,
          clause.targets.map(({ column }) => ({ dataType: typeOf(column) })),
          visit,
          owner,
        );
      }
    }
    return assignedColumns(clauses).flatMap(({ column, fromQuery, value }) =>
      fromQuery ? [] : [[modelUserTypes(value), typeOf(column)] as const],
    );
  };
  if (statement._tag === "Insert") {
    const names =
      statement.columns?.map((item) => item.column) ??
      (table?.columns ?? []).map((column) => column.name);
    if (statement.query !== undefined) {
      visitInsertEnumLiterals(
        modelUserTypes(statement.query),
        tables,
        names.map((name) => ({ dataType: typeOf(name) })),
        visit,
        owner,
      );
    }
    const conflict = statement.onConflict;
    if (
      statement.values !== undefined ||
      conflict !== undefined ||
      statement.returning !== undefined
    ) {
      visitDataEnumLiterals(
        {
          assigned: [
            ...(statement.values ?? []).flatMap((row) =>
              row.map((value, at) => [modelUserTypes(value), typeOf(names[at])] as const),
            ),
            ...assigned(conflict?.update?.assignments ?? []),
          ],
          excluded: true,
          read: modelUserTypes([conflict?.target, conflict?.update?.where]),
          ...written,
        },
        tables,
        visit,
        owner,
      );
    }
    return;
  }
  if (statement._tag === "Merge") {
    visitDataEnumLiterals(
      {
        assigned: [
          ...assigned(mergeAssignments(statement)),
          ...statement.whens.flatMap(({ action }) =>
            action._tag === "MergeInsert"
              ? (action.values ?? []).map(
                  (value, at) =>
                    [
                      modelUserTypes(value),
                      typeOf(action.columns?.[at]?.column ?? table?.columns[at]?.name),
                    ] as const,
                )
              : [],
          ),
        ],
        from: modelUserTypes(statement.source),
        read: modelUserTypes([statement.on, statement.whens.map(({ condition }) => condition)]),
        ...written,
      },
      tables,
      visit,
      owner,
    );
    return;
  }
  const update = statement._tag === "Update";
  visitDataEnumLiterals(
    {
      assigned: update ? assigned(statement.assignments) : [],
      from: modelUserTypes(update ? statement.from : statement.using),
      read: modelUserTypes([statement.where]),
      ...written,
    },
    tables,
    visit,
    owner,
  );
};

/**
 * The first positional parameter a statement holds where PostgreSQL gives it no value: everywhere
 * but a SQL-standard function body and `PREPARE`.
 */
const strayParameter = (statement: Statement): number | undefined => {
  if (statement._tag === "Prepare") {
    return undefined;
  }
  const held =
    statement._tag === "CreateFunction"
      ? {
          ...statement,
          options: statement.options.filter(
            (option) => option._tag !== "Return" && option._tag !== "AtomicBody",
          ),
        }
      : statement;
  return taggedNodes(held, "ParameterReference")[0]?.["index"] as number | undefined;
};

/** PostgreSQL's `NOTIFY_PAYLOAD_MAX_LENGTH` (`async.c`): a payload has fewer bytes. */
const notifyPayloadLimit = 8000;

/** The object a statement's diagnostics are reported on. */
const statementIdentity = (statement: Statement): TableIdentity => {
  switch (statement._tag) {
    case "Explain":
      return statementIdentity(statement.statement as Statement);
    case "CommentOn":
    case "SecurityLabel":
      return commentIdentity(statement);
    case "AlterEventTriggerOwner":
    case "AlterEventTriggerRename":
    case "AlterEventTriggerState":
    case "AlterPublicationObjects":
    case "AlterPublicationOwner":
    case "AlterPublicationParameters":
    case "AlterPublicationRename":
    case "CreatePublication":
    case "AlterSubscriptionConnection":
    case "AlterSubscriptionOwner":
    case "AlterSubscriptionParameters":
    case "AlterSubscriptionPublications":
    case "AlterSubscriptionRefresh":
    case "AlterSubscriptionRename":
    case "AlterSubscriptionSkip":
    case "AlterSubscriptionState":
    case "CreateSubscription":
    case "DropSubscription":
    case "AlterLanguageOwner":
    case "AlterLanguageRename":
    case "CreateAccessMethod":
    case "CreateEventTrigger":
    case "CreateLanguage":
    case "DropAccessMethod":
    case "DropEventTrigger":
    case "DropLanguage":
    case "AlterForeignDataWrapper":
    case "AlterForeignDataWrapperOwner":
    case "AlterForeignDataWrapperRename":
    case "CreateForeignDataWrapper":
    case "AlterServer":
    case "AlterServerOwner":
    case "AlterServerRename":
    case "CreateServer":
    case "DeclareExternalForeignDataWrapper":
    case "DeclareExternalDatabase":
    case "DeclareExternalPublication":
    case "DeclareExternalRole":
    case "DeclareExternalServer":
    case "DeclareExternalTablespace":
      return { name: statement.name };
    case "DropForeignDataWrapper":
    case "DropPublication":
    case "DropServer":
      return { name: statement.names[0]! };
    case "CreateTransform":
    case "DropTransform":
      return {
        name: `${(statement.type as { readonly name: string }).name} ${statement.language}`,
      };
    case "CreateCast":
    case "DropCast":
      return {
        name: `${(statement.source as { readonly name: string }).name} ${(statement.target as { readonly name: string }).name}`,
      };
    case "AlterPolicyChange":
    case "AlterPolicyRename":
    case "AlterRuleRename":
    case "AlterTable":
    case "AlterTriggerDependsOn":
    case "AlterTriggerRename":
    case "CreatePolicy":
    case "CreateRule":
    case "CreateTrigger":
    case "DropPolicy":
    case "DropRule":
    case "DropTrigger":
      return relationIdentity(statement.schema, statement.table);
    case "DropIndex":
      return relationIdentity(statement.indexes[0]!.schema, statement.indexes[0]!.name);
    case "DropForeignTable":
    case "DropTable":
      return relationIdentity(statement.tables[0]!.schema, statement.tables[0]!.name);
    case "ImportForeignSchema":
      return { name: statement.server };
    case "DropView":
      return relationIdentity(statement.views[0]!.schema, statement.views[0]!.name);
    case "LockTable":
    case "Truncate":
      return relationIdentity(statement.tables[0]!.schema, statement.tables[0]!.name);
    case "SequencePositionCopy":
      return relationIdentity(statement.target.schema, statement.target.name);
    case "AlterIndex":
    case "AlterIndexAttach":
    case "AlterIndexDependsOn":
    case "AlterIndexRename":
    case "AlterMaterializedView":
    case "AlterMaterializedViewDependsOn":
      return relationIdentity(statement.schema, statement.name);
    case "Begin":
    case "Commit":
    case "CommitPrepared":
    case "PrepareTransaction":
    case "Release":
    case "Rollback":
    case "RollbackPrepared":
    case "Savepoint":
    case "SetConstraints":
    case "SetSessionCharacteristics":
    case "SetTransaction":
    case "QueryStatement":
    case "AlterIndexMoveAll":
    case "AlterMaterializedViewMoveAll":
    case "AlterTableMoveAll":
      // Names no object.
      return { name: "" };
    case "CreateTemporaryTable":
      return relationIdentity(statement.table.schema ?? temporarySchema, statement.table.name);
    case "CreateTableAs":
      return statement.persistence === "UNLOGGED" || statement.persistence === undefined
        ? relationIdentity(statement.schema, statement.name)
        : relationIdentity(statement.schema ?? temporarySchema, statement.name);
    case "DropSequence":
      return relationIdentity(statement.sequences[0]!.schema, statement.sequences[0]!.name);
    case "CreateStatistics":
      // Without a name, the statistics are reported on their table.
      return statement.name === undefined
        ? relationIdentity(statement.tableSchema, statement.table)
        : relationIdentity(statement.schema, statement.name);
    case "DropStatistics":
      return relationIdentity(statement.names[0]!.schema, statement.names[0]!.name);
    case "DropType":
      return relationIdentity(statement.types[0]!.schema, statement.types[0]!.name);
    case "AlterFunction":
    case "AlterFunctionDependsOn":
    case "AlterFunctionOwner":
    case "AlterFunctionRename":
    case "AlterFunctionSetSchema":
      return relationIdentity(statement.schema, statement.name);
    case "DropFunction":
      return relationIdentity(statement.functions[0]!.schema, statement.functions[0]!.name);
    case "DropCollation":
      return relationIdentity(statement.collations[0]!.schema, statement.collations[0]!.name);
    case "DropDomain":
      return relationIdentity(statement.domains[0]!.schema, statement.domains[0]!.name);
    case "CreateIndex":
      // An unnamed index is reported on its table: its name is derived when it is replayed.
      return relationIdentity(
        relationIdentity(statement.schema, statement.table).schema,
        statement.name ?? statement.table,
      );
    case "DropOperator":
      return relationIdentity(statement.operators[0]!.schema, statement.operators[0]!.name);
    case "DropTextSearch":
      return relationIdentity(statement.names[0]!.schema, statement.names[0]!.name);
    case "DropExtension":
      return { name: statement.extensions[0]!.name };
    case "AlterExtensionMember":
    case "AlterExtensionSetSchema":
    case "AlterExtensionUpdate":
    case "CreateExtension":
    case "DeclareExternalExtension":
    case "CloseCursor":
    case "Deallocate":
    case "DeclareCursor":
    case "Execute":
    // A prepared statement or a cursor is no relation; the statement it holds names its own objects.
    case "Prepare":
      return { name: statement.name };
    case "CreateSchema":
      return { name: schemaName(statement) ?? statement.authorization! };
    case "DropSchema":
      return { name: statement.schemas[0]! };
    case "AlterSchemaOwner":
    case "AlterSchemaRename":
      return { name: statement.name };
    case "AlterUserMapping":
    case "CreateUserMapping":
    case "DropUserMapping":
      return { name: statement.server };
    case "CreateRole":
      return { name: statement.name };
    case "AlterRole":
    case "AlterRoleRename":
      return { name: statement.role };
    case "AlterRoleSetting":
      return { name: statement.role ?? "ALL" };
    case "AlterGroupMembers":
      return { name: statement.group };
    case "DropRole":
    case "GrantRole":
    case "RevokeRole":
      return { name: statement.roles[0]! };
    case "CreateDatabase":
    case "AlterDatabase":
    case "AlterDatabaseOwner":
    case "AlterDatabaseRefreshCollationVersion":
    case "AlterDatabaseRename":
    case "AlterDatabaseSetting":
    case "AlterDatabaseTablespace":
    case "DropDatabase":
    case "CreateTablespace":
    case "AlterTablespaceOptions":
    case "AlterTablespaceOwner":
    case "AlterTablespaceRename":
    case "DropTablespace":
      return { name: statement.name };
    case "AlterSystem":
      return { name: "name" in statement.setting ? statement.setting.name : "ALL" };
    case "GrantPrivileges":
    case "RevokePrivileges": {
      const object = targetObjects(statement.target)[0]!;
      return "objects" in statement.target || "routines" in statement.target
        ? relationIdentity(object.schema, object.name)
        : object;
    }
    case "AlterDefaultPrivileges": {
      const [clause] = statement.clauses;
      return {
        name:
          clause === undefined
            ? "CURRENT_USER"
            : (clause._tag === "ForRoles" ? clause.roles : clause.schemas)[0]!,
      };
    }
    case "AlterLargeObject":
      return { name: statement.oid };
    case "ReassignOwned":
    case "DropOwned":
      return { name: statement.roles[0]! };
    case "Fetch":
      return { name: statement.cursor };
    case "CopyTo":
      // `COPY (query) TO` is on no relation.
      return statement.name === undefined
        ? { name: "" }
        : relationIdentity(statement.schema, statement.name);
    case "Analyze":
    case "Vacuum": {
      const first = statement.tables?.[0];
      return first === undefined ? { name: "" } : relationIdentity(first.schema, first.name);
    }
    case "Cluster":
      return statement.table === undefined
        ? { name: "" }
        : relationIdentity(statement.schema, statement.table);
    case "Reindex":
      return statement.kind === "INDEX" || statement.kind === "TABLE"
        ? relationIdentity(statement.schema, statement.name!)
        : { name: statement.name ?? "" };
    case "Checkpoint":
    case "Discard":
    case "Do":
    case "Listen":
    case "Load":
    case "Notify":
    case "Unlisten":
    case "CloseAllCursors":
    case "DeallocateAll":
    case "SetRole":
    case "SetSessionAuthorization":
    case "ResetRole":
    case "ResetSessionAuthorization":
    case "SetSetting":
    case "ResetSetting":
    case "ResetAllSettings":
    case "ShowSetting":
    case "ShowAllSettings":
      // Changes the session, not an object.
      return { name: "" };
    default:
      return relationIdentity(statement.schema, statement.name);
  }
};

/**
 * Whether two declarations of an object are equal. A type rename leaves casts in their model
 * form, which a declaration still writes as type names.
 */
const sameDeclaration = (left: unknown, right: unknown): boolean =>
  schemaValueEqual(modelUserTypes(left) as SchemaValue, modelUserTypes(right) as SchemaValue);

/**
 * Maps a PostgreSQL schema document to the shared model (ADR 0003 Decision 5). Identities have no
 * catalog: `schema` is the namespace, and unqualified names resolve to `public`. `namespaces`
 * holds the predefined `public` and one entry per `CREATE SCHEMA`.
 *
 * Statements are read in order, as PostgreSQL executes them: an object must follow the
 * `CREATE SCHEMA` of its namespace, and `IF NOT EXISTS` on an existing object adds nothing.
 * It fails with a `SchemaDiffError` listing every diagnostic.
 *
 * `options.externals` seeds the document with externals declared elsewhere (`seedExternals`).
 * `options.onExternalUse` is told, on success, what references resolved against externals
 * (`externalUses`). `options.onDataStatement` is told each data statement, in order, with what it
 * reads, writes and overwrites (ADR 0046 Decision 1.4), also when the replay fails; the result
 * and the diagnostics do not depend on it. A told statement that cannot be written fails the
 * replay with an `UnwritableStatement` diagnostic.
 */
export const toDatabaseSchema = (
  statements: readonly Statement[],
  side: Side = "after",
  options: ReplayOptions = {},
): Effect.Effect<DatabaseSchema, SchemaDiffError> =>
  replay(expandSchemaElements(statements), side, options);

/**
 * The statements the replay reads: each `EXECUTE` replaced by the statement it runs, the role words
 * named after the role switches, then each `CREATE SCHEMA` with elements replaced by the plan of
 * its elements.
 */
const expandSchemaElements = (statements: readonly Statement[]): readonly Statement[] =>
  expandStatements(
    applyRoleSwitches(withRunStatements(statements)),
    (statement) => {
      const plan = statement._tag === "CreateSchema" ? schemaPlan(statement) : undefined;
      return plan?.kind === "expand" ? plan.statements : undefined;
    },
    elementRole,
  );

/**
 * The data flow of each statement (ADR 0048), from the same replay as `toDatabaseSchema`, which
 * fails as it does there.
 */
export const toDataFlow = (
  written: readonly Statement[],
  options: { readonly externals?: DatabaseExternals } = {},
): Effect.Effect<readonly StatementFlow[], SchemaDiffError> =>
  Effect.suspend(() => {
    const statements = expandSchemaElements(written);
    const collected = flowCollector(statements);
    return Effect.as(replay(statements, "after", options, collected.onStatement), collected.flows);
  });

/**
 * `Dialect.replayAfter` (ADR 0061 Decision 16): `replayAfter(setup)(probe)` is
 * `toDatabaseSchema(combineDocuments([setup, probe]), "after", { onDataStatement: () => {} })`
 * then, on success, `toDataFlow` of the same document. The setup is walked once, on the first
 * probe, and each probe continues from a copy of the state after it. The combined document is
 * replayed instead when the setup's walk reports, throws, or consulted a whole-document scan entry
 * the probe contributes (`scanEntries`). `onWalk` is told each walk of the setup alone and each replay of the combined document, for tests.
 */
export const replayAfter = (
  writtenSetup: readonly Statement[],
  onWalk?: (walk: "combined" | "setup") => void,
): ((probe: readonly Statement[]) => Effect.Effect<readonly StatementFlow[], SchemaDiffError>) => {
  const setup = expandSchemaElements(writtenSetup);
  interface Prepared {
    readonly consulted: ReadonlySet<string>;
    readonly flows: readonly StatementFlow[];
    readonly state: ReplayCopy;
  }
  const prepare: Effect.Effect<Prepared | undefined> = Effect.suspend(() => {
    onWalk?.("setup");
    // An empty second document gives the setup's statements their locations in the combined one.
    const statements = combineDocuments([setup, []]);
    const consulted = new Set<string>();
    const collected = flowCollector(statements, true);
    return Effect.map(
      Effect.exit(
        replayWalk(statements, "after", {}, collected.onStatement, {
          consult: (entry) => void consulted.add(entry),
        }),
      ),
      (exit) =>
        Exit.isSuccess(exit) && exit.value.reported === 0 && !collected.threw
          ? { consulted, flows: collected.flows, state: exit.value.copy() }
          : undefined,
    );
  });
  let prepared: { readonly ready: Prepared | undefined } | undefined;
  return (written) =>
    Effect.gen(function* () {
      const probe = expandSchemaElements(written);
      prepared ??= { ready: yield* prepare };
      const { ready } = prepared;
      const statements = combineDocuments([setup, probe]);
      // The statements as written: the role switches are applied once.
      const combined = () => combineDocuments([writtenSetup, written]);
      const entries = scanEntries(probe);
      if (
        ready === undefined ||
        entries === undefined ||
        [...ready.consulted].some((entry) => entries.has(entry))
      ) {
        onWalk?.("combined");
        yield* toDatabaseSchema(combined(), "after", { onDataStatement: () => {} });
        return yield* toDataFlow(combined());
      }
      const collected = flowCollector(statements, true, [...ready.flows]);
      const walk = yield* replayWalk(
        statements,
        "after",
        { onDataStatement: () => {} },
        collected.onStatement,
        { resume: { from: setup.length, state: ready.state } },
      );
      yield* walk.finish();
      // `toDataFlow` runs only when `toDatabaseSchema` succeeds; a lowering that threw then throws
      // again in it.
      return collected.threw ? yield* toDataFlow(combined()) : collected.flows;
    });
};

/**
 * The flow of a statement that a rollback undoes: no effect on content. It keeps its costs, since
 * the engine runs it.
 */
const rolledBack = ({ costs, document, statement }: StatementFlow): StatementFlow => ({
  _tag: "StructureFlow",
  ...(costs === undefined ? {} : { costs }),
  ...(document === undefined ? {} : { document }),
  statement,
  steps: [],
});

/**
 * The flows of the statements a walk reads, collected in `flows`. With `catching`, a lowering that
 * throws sets `threw` and ends the collection, not the walk: the replay's own outcome comes first,
 * as `toDatabaseSchema` before `toDataFlow`.
 */
const flowCollector = (
  statements: readonly Statement[],
  catching = false,
  flows: StatementFlow[] = [],
) => {
  const lower = flowLowering(statements);
  const transactions = transactionsOf(statements);
  /** The flows of prepared transactions, by the `COMMIT PREPARED` that applies them. */
  const held = new Map<number, StatementFlow[]>();
  /**
   * The flows of one statement: without effect when a rollback or a prepared transaction undoes
   * it, and at its `COMMIT PREPARED` those of the transaction it applies.
   */
  const flowsOf = (position: number, flow: StatementFlow | readonly StatementFlow[]) => {
    const { committedBy, undone } = transactions[position]!;
    const own = [flow].flat();
    const applied = held.get(position);
    if (applied !== undefined) {
      const location = statementLocation(statements, position);
      return applied.map((item) => ({ ...item, ...location }));
    }
    if (undone && committedBy !== undefined) {
      held.set(committedBy, [...(held.get(committedBy) ?? []), ...own]);
    }
    return undone ? own.map(rolledBack) : own;
  };
  const collected: {
    readonly flows: StatementFlow[];
    readonly onStatement: OnStatement;
    threw: boolean;
  } = {
    flows,
    onStatement: (position, statement, state) => {
      if (!catching) {
        const flow = lower(position, statement, state);
        return () => void flows.push(...flowsOf(position, flow()));
      }
      if (collected.threw) {
        return () => {};
      }
      try {
        const flow = lower(position, statement, state);
        return () => {
          try {
            if (!collected.threw) {
              flows.push(...flowsOf(position, flow()));
            }
          } catch {
            collected.threw = true;
          }
        };
      } catch {
        collected.threw = true;
        return () => {};
      }
    },
    threw: false,
  };
  return collected;
};

/**
 * The whole-document scan entries that `statements` contribute, written as `replayWalk` consults
 * them: relations, functions, extensions, schemas and types declared anywhere. `undefined` when one
 * declares an external, which the scans of externals read in any order, or runs under another
 * `search_path` than the start value.
 */
const scanEntries = (statements: readonly Statement[]): ReadonlySet<string> | undefined => {
  // The names depend on the path, and the schemas on the setup.
  if (searchPathsOf(statements, transactionsOf(statements)) !== undefined) {
    return undefined;
  }
  const entries = new Set<string>();
  for (const statement of standingStatements(statements)) {
    switch (statement._tag) {
      case "CreateForeignTable":
      case "CreateIndex":
      case "CreateSequence":
      case "CreateTable":
      case "CreateTableAs":
      case "CreateView":
        if (statement.name !== undefined) {
          entries.add(`relation:${tableKey(relationIdentity(statement.schema, statement.name))}`);
        }
        break;
      case "CreateAggregate":
      case "CreateFunction":
        entries.add(
          `function:${callName(relationIdentity(statement.schema, statement.name).schema!, statement.name)}`,
        );
        break;
      case "CreateExtension":
        entries.add(`extension:${statement.name}`);
        break;
      case "CreateSchema": {
        const name = schemaName(statement);
        if (name !== undefined) {
          entries.add(`namespace:${name}`);
        }
        break;
      }
      case "CreateBaseType":
      case "CreateCompositeType":
      case "CreateDomain":
      case "CreateEnumType":
      case "CreateRangeType":
      case "CreateShellType":
        entries.add(`type:${tableKey(relationIdentity(statement.schema, statement.name))}`);
        entries.add("types:*");
        break;
      case "DeclareExternalExtension":
      case "DeclareExternalForeignDataWrapper":
      case "DeclareExternalFunction":
      case "DeclareExternalDatabase":
      case "DeclareExternalPublication":
      case "DeclareExternalRole":
      case "DeclareExternalServer":
      case "DeclareExternalTablespace":
      case "DeclareExternalTable":
      case "DeclareExternalType":
        return undefined;
    }
  }
  return entries;
};

/** A map that tells `consult` each key it is asked for. */
class ConsultedMap<K, V> extends Map<K, V> {
  consult: (key: K) => void = () => {};
  override get(key: K): V | undefined {
    this.consult(key);
    return super.get(key);
  }
  override has(key: K): boolean {
    this.consult(key);
    return super.has(key);
  }
}

/** A set that tells `consult` each key it is asked for. */
class ConsultedSet<K> extends Set<K> {
  consult: (key: K) => void = () => {};
  override has(key: K): boolean {
    this.consult(key);
    return super.has(key);
  }
}

/** `entries` as a copy that tells `consult` each key it is asked for, when there is one. */
const consulting = <T extends ConsultedMap<string, unknown> | ConsultedSet<string>>(
  copy: T,
  consult: ((key: string) => void) | undefined,
): T => {
  if (consult !== undefined) {
    copy.consult = consult;
  }
  return copy;
};

export interface ReplayOptions {
  readonly externals?: DatabaseExternals;
  readonly onDataStatement?: (use: DataStatementUse) => void;
  readonly onExternalUse?: (use: ExternalUse) => void;
}

/** `onStatement` sees each statement before it applies, and returns what to run after it. */
type OnStatement = (position: number, statement: Statement, state: ReplayState) => () => void;

/** An external role, database or tablespace: only its name is known (ADR 0074). */
type ExternalName = { readonly name: string };

type DataFact = { facts: DataFacts; position: number; statement: Statement };

/**
 * The state of a walk after its statements, which `replayAfter` continues from copies of. Every
 * mutable variable of `replayWalk` is here: a new one must join it, or the equivalence tests of
 * `replayAfter` fail.
 */
interface ReplayCopy {
  readonly accessMethods: ReadonlyMap<string, DatabaseAccessMethod>;
  readonly addedLabels: ReadonlySet<string>;
  readonly adopting: ReadonlySet<string>;
  readonly anyEncoding: ReadonlySet<string>;
  readonly casts: ReadonlyMap<string, DatabaseCast>;
  /** The cluster state (ADR 0074): roles, memberships and environment changes. */
  readonly cluster: ClusterState;
  readonly collations: ReadonlyMap<string, DatabaseCollation>;
  readonly comments: ReadonlyMap<string, string>;
  readonly conversions: ReadonlyMap<string, DatabaseConversion>;
  /** The tables of each `DECLARE` query, as resolved there (ADR 0075 Decision 7.4). */
  readonly cursorScans: ReadonlyMap<string, CursorScan>;
  readonly dataFacts: readonly DataFact[];
  readonly defaultPrivileges: ReadonlyMap<string, DatabaseDefaultPrivileges>;
  readonly diagnostics: readonly DiffDiagnostic[];
  readonly documentEnums: readonly DatabaseEnum[];
  readonly documentTables: readonly DatabaseTable[];
  readonly domains: ReadonlyMap<string, DatabaseDomain>;
  readonly enums: ReadonlyMap<string, DatabaseEnum>;
  readonly eventTriggers: ReadonlyMap<string, DatabaseEventTrigger>;
  readonly extensions: readonly DatabaseExtension[];
  readonly externalDatabases: readonly ExternalName[];
  readonly externalEnums: readonly DatabaseEnum[];
  readonly externalExtensions: readonly DatabaseExtension[];
  readonly externalForeignData: readonly DatabaseForeignData[];
  readonly externalFunctions: readonly DatabaseFunction[];
  readonly externalPublicationMembers: ReadonlyMap<string, DatabasePublication>;
  readonly externalPublications: readonly DatabasePublication[];
  readonly externalRoles: readonly ExternalName[];
  readonly externalTables: readonly DatabaseTable[];
  readonly externalTablespaces: readonly ExternalName[];
  readonly externalTypes: ReadonlyMap<string, DatabaseEnum>;
  readonly failed: ReadonlySet<string>;
  readonly foreignData: ReadonlyMap<string, DatabaseForeignData>;
  readonly functions: ReadonlyMap<string, DatabaseFunction>;
  readonly indexes: ReadonlyMap<string, { readonly index: DatabaseIndex; readonly table: string }>;
  readonly languages: ReadonlyMap<string, DatabaseLanguage>;
  readonly namespaces: ReadonlyMap<string, DatabaseNamespace>;
  /** The positions at which each relation got new storage, which `COPY … FREEZE` asks about. */
  readonly newStorage: ReadonlyMap<number | string, readonly number[]>;
  readonly operatorFamilies: ReadonlyMap<string, DatabaseOperatorFamily>;
  readonly operators: ReadonlyMap<string, DatabaseOperator>;
  readonly origin: ReadonlyMap<string, number>;
  readonly policies: ReadonlyMap<string, DatabasePolicy>;
  /** What each `PREPARE` fixes. No rollback restores or removes one (ADR 0075 Decision 3.3). */
  readonly preparedFacts: ReadonlyMap<string, PreparedFacts>;
  readonly publications: ReadonlyMap<string, DatabasePublication>;
  readonly relations: ReadonlyMap<string, DatabaseTable>;
  /** The extensions of the walked statements that a `DROP EXTENSION` took out of the scan. */
  readonly removedExtensions: readonly string[];
  readonly removedTypes: ReadonlySet<string>;
  readonly rules: ReadonlyMap<string, DatabaseRule>;
  readonly sequences: ReadonlyMap<string, DatabaseSequence>;
  readonly statistics: ReadonlyMap<string, DatabaseStatistics>;
  readonly subscriptions: ReadonlyMap<string, DatabaseSubscription>;
  readonly tableIndexes: ReadonlyMap<string, readonly DatabaseIndex[]>;
  readonly temporaries: ReadonlyMap<string, TemporaryTable>;
  readonly temporarySequences: ReadonlyMap<string, TemporarySequence>;
  readonly textSearch: ReadonlyMap<string, DatabaseTextSearchObject>;
  readonly transforms: ReadonlyMap<string, DatabaseTransform>;
  readonly triggers: ReadonlyMap<string, DatabaseTrigger>;
  readonly types: ReadonlyMap<string, DatabaseType>;
  /** The materialized views known unpopulated (ADR 0061 Decision 5.3). */
  readonly unpopulated: ReadonlySet<string>;
  readonly unresolved: readonly { readonly at: number; readonly statement: CommentOn }[];
  readonly views: ReadonlyMap<string, DatabaseView>;
}

/**
 * How `replayAfter` drives a walk: `consult` is told each whole-document scan entry the walk reads,
 * and `resume` starts the walk at `from` with a copy of `state`, the state after the statements
 * before it. The scans are made over `statements` either way.
 */
interface WalkControl {
  readonly consult?: (entry: string) => void;
  readonly resume?: { readonly from: number; readonly state: ReplayCopy };
}

/** A walked replay: `finish` runs the checks on the whole document and gives its outcome. */
interface ReplayWalk {
  readonly copy: () => ReplayCopy;
  readonly finish: () => Effect.Effect<DatabaseSchema, SchemaDiffError>;
  /** How many diagnostics the walk reported. */
  readonly reported: number;
}

const replay = (
  statements: readonly Statement[],
  side: Side,
  options: ReplayOptions,
  onStatement?: OnStatement,
): Effect.Effect<DatabaseSchema, SchemaDiffError> =>
  Effect.flatMap(replayWalk(statements, side, options, onStatement), (walk) => walk.finish());

/** Walks the statements, from `control.resume` when given; one walk serves every replay. */
const replayWalk = (
  statements: readonly Statement[],
  side: Side,
  options: ReplayOptions,
  onStatement?: OnStatement,
  control: WalkControl = {},
): Effect.Effect<ReplayWalk> =>
  Effect.suspend(() => {
    const { consult } = control;
    const from = control.resume?.state;
    const diagnostics: DiffDiagnostic[] = [...(from?.diagnostics ?? [])];
    // The role the current statement runs as, read from the statements: set before each one, so no
    // state of `ReplayCopy`.
    let running: RunningRole | undefined;
    /** `item` without the owner a creation by the current role would record. */
    const disowned = <A extends object>(item: A): A =>
      running?.current === undefined ? item : withoutOwner(item, running.current);
    const report = (
      table: TableIdentity,
      code: string,
      message: string,
      column?: string,
      missing?: MissingObject,
    ) => {
      diagnostics.push({
        code,
        message,
        side,
        table,
        ...(column === undefined ? {} : { column }),
        ...(missing === undefined ? {} : { missing }),
      });
    };
    const namespaces = new Map<string, DatabaseNamespace>(
      from?.namespaces ?? predefinedNamespaces.map((name) => [name, namespaceModel(name)]),
    );
    // The transaction state of each statement; the scans made before the walk read the statements
    // that no rollback undoes (ADR 0075 planner decisions T1 and T2).
    const transactions = transactionsOf(statements);
    const cursors = cursorsOf(statements, transactions);
    // Under another `search_path` than the start value, the scans read the created names in their
    // schema, and the walk qualifies each statement (planner decisions S7 and S8 of PGS-03).
    const paths = searchPathsOf(statements, transactions);
    // The role that triggers and rules fire in (ADR 0075 Decision 5.4), set before each statement.
    const settings = sessionSettingsOf(statements, transactions);
    let replicationRole: ReplicationRole | undefined;
    // The settings that change how the statement's values print or read (Decision 5.5).
    let valueSettings: ValueSettings | undefined;
    // The tablespace `default_tablespace` gives the indexes a statement copies (Decision 5.4).
    let indexTablespace: string | undefined;
    const standing = standingStatements(
      paths === undefined
        ? statements
        : withCreatedNames(statements, paths, transactions, options.externals),
      transactions,
    );
    // PostgreSQL relations share one name space per schema (`pg_class`): tables, indexes and
    // views. `indexes` maps an index's relation key to its table's key.
    const relations = new Map<string, DatabaseTable>(from?.relations);
    const indexes = new Map<string, { readonly index: DatabaseIndex; readonly table: string }>(
      from?.indexes,
    );
    const tableIndexes = new Map<string, DatabaseIndex[]>(
      [...(from?.tableIndexes ?? [])].map(([key, list]) => [key, [...list]]),
    );
    const views = new Map<string, DatabaseView>(from?.views);
    const unpopulated = new Set<string>(from?.unpopulated);
    const sequences = new Map<string, DatabaseSequence>(from?.sequences);
    // Every relation the document declares, anywhere: a serial column's derived sequence name
    // must not equal one (ADR 0022 Decision 3). Indexes live in their table's schema.
    const declaredRelations = new Set<string>();
    for (const statement of standing) {
      switch (statement._tag) {
        case "CreateForeignTable":
        case "CreateIndex":
        case "CreateSequence":
        case "CreateTable":
        case "CreateView":
          // An unnamed index has the name its replay derives.
          if (statement.name !== undefined) {
            declaredRelations.add(tableKey(relationIdentity(statement.schema, statement.name)));
          }
          break;
        case "CreateTableAs":
          if (statement.persistence === undefined || statement.persistence === "UNLOGGED") {
            declaredRelations.add(tableKey(relationIdentity(statement.schema, statement.name)));
          }
          break;
      }
    }
    // Collations, which resolve once declared (ADR 0057 Decision 8). `anyEncoding` holds the
    // ones copied from `C` or `POSIX`, which have no encoding, as PostgreSQL's messages tell.
    const collations = new Map<string, DatabaseCollation>(from?.collations);
    const anyEncoding = new Set<string>(from?.anyEncoding);
    // Conversions by `tableKey` of their identity (ADR 0073 Decisions 5.4 to 5.6); the built-in ones are not here.
    const conversions = new Map<string, DatabaseConversion>(from?.conversions);
    // Declared text search parsers, templates and dictionaries by `textSearchKey` (ADR 0073 Decision 7); the built-in and extension ones are not here.
    const textSearch = new Map<string, DatabaseTextSearchObject>(from?.textSearch);
    // Declared foreign data wrappers and servers by `foreignDataKey` (ADR 0073 Decision 8); the wrappers of catalog extensions are not here.
    const foreignData = new Map<string, DatabaseForeignData>(from?.foreignData);
    // Operators by `operatorKey` (ADR 0073 Decisions 3.1 and 3.2), shells included; built-in ones are not here.
    const operators = new Map<string, DatabaseOperator>(from?.operators);
    // Declared operator families by `operatorFamilyKey`, with their classes (ADR 0073 Decision 4).
    const operatorFamilies = new Map<string, DatabaseOperatorFamily>(from?.operatorFamilies);
    const collationScope: CollationScope = { collations, schemas: namespaces };
    /** What PostgreSQL refuses in `COLLATE` of a column or attribute of `type`. */
    const collateProblem = (
      reference: CollationReference,
      type: DataType | null,
    ): CollationProblem | undefined =>
      reference.collation === undefined
        ? undefined
        : (collationProblem(reference, collationScope) ?? collatableProblem(type));
    const taken = (key: string) =>
      relations.has(key) ||
      indexes.has(key) ||
      views.has(key) ||
      sequences.has(key) ||
      identitySequenceOf(relations.values(), key)?.explicit === true;
    const scan = (identity: TableIdentity, place: string, node: unknown, column?: string) => {
      for (const found of collateExpressions(node)) {
        const problem = collationProblem(
          { collation: found.collation, collationSchema: found.schema },
          collationScope,
        );
        if (problem !== undefined) {
          report(identity, problem.code, `${place}: ${problem.message}`, column);
        }
      }
      for (const name of sequenceFunctionCalls(node)) {
        report(
          identity,
          "UnsupportedSequenceFunction",
          `${name} in ${place} is not supported: ${name === "nextval" ? "only a whole column default can call nextval" : `${name} reads or changes session state, which is not a declaration`}`,
          column,
        );
      }
    };
    // Every function the document declares, by name, for ambiguity and "declared later".
    const declaredFunctions = consulting(
      new ConsultedMap<string, number>(),
      consult && ((key) => consult(`function:${key}`)),
    );
    for (const statement of standing) {
      // A procedure is no function in an expression: calls do not see it.
      if (
        (statement._tag === "CreateFunction" && statement.kind !== "procedure") ||
        statement._tag === "CreateAggregate" ||
        statement._tag === "DeclareExternalFunction"
      ) {
        const key = callName(
          relationIdentity(statement.schema, statement.name).schema!,
          statement.name,
        );
        declaredFunctions.set(key, (declaredFunctions.get(key) ?? 0) + 1);
      }
    }
    // Functions do not share the relation namespace: a table and a function can have one name.
    const functions = new Map<string, DatabaseFunction>(from?.functions);
    // Duplicates are kept, for `validateDatabase` to report them.
    // Every database starts with `plpgsql`, as with `public` (ADR 0061 Decision 13.4).
    const extensions: DatabaseExtension[] = [...(from?.extensions ?? [defaultExtension])];
    const externalExtensions: DatabaseExtension[] = [...(from?.externalExtensions ?? [])];
    // External publications, wrappers and servers, by name (ADR 0073 Decision 17.2).
    const externalPublications: DatabasePublication[] = [...(from?.externalPublications ?? [])];
    // External roles, databases and tablespaces, by name (ADR 0074 Decisions 3.1, 8.1, 8.2).
    const externalRoles: ExternalName[] = [...(from?.externalRoles ?? [])];
    const cluster = clusterState(from?.cluster);
    /** The external roles: seeded, and declared anywhere in the replayed statements. */
    const declaredRoles = standing.flatMap((item) =>
      item._tag === "DeclareExternalRole" ? [{ name: item.name }] : [],
    );
    /**
     * Reports each role of the statement that does not resolve (ADR 0074 Decision 3.2) and records
     * the external ones as uses; the model keeps what it kept. `false` when one was refused.
     */
    const checkRoles = (statement: Statement): boolean => {
      let resolved = true;
      for (const reference of roleReferences(statement)) {
        const found = resolveRole(
          reference,
          roleScope(cluster, [...externalRoles, ...declaredRoles]),
        );
        if ("code" in found) {
          report(statementIdentity(statement), found.code, found.message);
          resolved = false;
        } else if (found.kind === "external") {
          uses.role(reference.role);
        }
      }
      return resolved;
    };
    const externalDatabases: ExternalName[] = [...(from?.externalDatabases ?? [])];
    const externalTablespaces: ExternalName[] = [...(from?.externalTablespaces ?? [])];
    /** The external databases: seeded, and declared anywhere in the replayed statements. */
    const declaredDatabases = standing.flatMap((item) =>
      item._tag === "DeclareExternalDatabase" ? [{ name: item.name }] : [],
    );
    /** The external tablespaces: seeded, and declared anywhere in the replayed statements. */
    const declaredTablespaces = standing.flatMap((item) =>
      item._tag === "DeclareExternalTablespace" ? [{ name: item.name }] : [],
    );
    /**
     * Reports the first tablespace of the statement that does not resolve (ADR 0074 Decision 8.3)
     * and records the external ones as uses; the model keeps what it kept. `false` when refused.
     */
    const checkTablespaces = (statement: Statement): boolean => {
      const found = resolveTablespaces(
        tablespaceReferences(statement),
        clusterTablespaceScope(cluster, [...externalTablespaces, ...declaredTablespaces]),
      );
      if ("code" in found) {
        report(statementIdentity(statement), found.code, found.message);
        return false;
      }
      found.externals.forEach((name) => uses.tablespace(name));
      return true;
    };
    /**
     * Reports the first object a setting of `statement` names that does not resolve (ADR 0075
     * Decision 5.4) and records the others as uses; `false` when refused.
     */
    const checkSettingNames = (statement: Statement, path: SearchPath | undefined): boolean => {
      for (const change of settingEffects(statement).changes) {
        const found = settingNames(change, {
          accessMethods: accessMethodScope(),
          schemas: path === undefined ? undefined : searched(path),
          tablespaces: clusterTablespaceScope(cluster, [
            ...externalTablespaces,
            ...declaredTablespaces,
          ]),
          textSearch: {
            extensions: [...extensions, ...externalExtensions],
            objects: textSearch,
          },
        });
        if ("code" in found) {
          report(statementIdentity(statement), found.code, found.message);
          return false;
        }
        found.tablespaces.forEach((name) => uses.tablespace(name));
        for (const extension of [...extensions, ...externalExtensions]) {
          if (found.extensions.includes(extension.name)) {
            uses.extension(extension);
          }
        }
      }
      return true;
    };
    /** The managed members of each external publication, by name (Decision 17.3). */
    const externalPublicationMembers = new Map<string, DatabasePublication>(
      from?.externalPublicationMembers,
    );
    const externalForeignData: DatabaseForeignData[] = [...(from?.externalForeignData ?? [])];
    /** Whether the server is managed or external, which foreign tables and user mappings accept. */
    const serverKnown = (name: string) =>
      foreignData.get(serverId(name))?.kind === "server" ||
      isExternalForeignData(externalForeignData, "server", name);
    // Languages by name (ADR 0073 Decision 6.1); the extensions' and the built-in ones are not here.
    const languages = new Map<string, DatabaseLanguage>(from?.languages);
    const languageScope = (): LanguageScope => ({
      extensions: [...extensions, ...externalExtensions],
      languages,
    });
    // Declared access methods by name (ADR 0073 Decision 6.3); the built-in and extension ones are not here.
    const transforms = new Map<string, DatabaseTransform>(from?.transforms);
    // Declared casts by `castKey` (ADR 0073 Decision 5.1); the built-in ones and the extensions' are not here.
    const casts = new Map<string, DatabaseCast>(from?.casts);
    const accessMethods = new Map<string, DatabaseAccessMethod>(from?.accessMethods);
    /** The declared operator classes that index checks resolve against (ADR 0073 Decision 4.3). */
    const classScope = (): ClassScope => ({
      coercible: (from, to) =>
        isBinaryCoercible(
          from as unknown as Parameters<typeof isBinaryCoercible>[0],
          to as unknown as Parameters<typeof isBinaryCoercible>[1],
          castTypes(),
          castTable(),
        ),
      families: operatorFamilies,
      unlisted: declaresUnlistedExtension([...extensions, ...externalExtensions]),
    });
    const accessMethodScope = (): AccessMethodScope => ({
      accessMethods,
      classes: classScope(),
      extensions: [...extensions, ...externalExtensions],
    });
    /** The problem of the table access method a statement writes, or none when it resolves. */
    const tableMethodRefusal = (written: string | undefined) =>
      written === undefined ? undefined : tableMethodProblem(written, accessMethodScope());
    /** The built-in method whose capabilities the declared method `written` has, if any. */
    const indexLike = (written: string | undefined) =>
      written === undefined ? undefined : capabilitiesOf(written, accessMethodScope());
    /** The problems of the access method of an index or exclusion constraint that does not resolve. */
    const indexMethodProblems = (written: string | undefined) => {
      const found =
        written === undefined ? undefined : resolveIndexMethod(written, accessMethodScope());
      return found !== undefined && "problem" in found ? [found.problem] : [];
    };
    /** Whether an earlier statement, or the database, declares the extension, managed or external. */
    const isDeclaredExtension = (name: string) =>
      extensions.some((item) => item.name === name) ||
      externalExtensions.some((item) => item.name === name);
    const externalTables: DatabaseTable[] = [...(from?.externalTables ?? [])];
    const externalFunctions: DatabaseFunction[] = [...(from?.externalFunctions ?? [])];
    // Extension types and functions resolve against the extensions declared before their statement
    // (ADR 0026 Decision 3).
    const scannedExtensions = extensionPositions(standing);
    const declaredExtensions = new Map(scannedExtensions);
    from?.removedExtensions.forEach((name) => declaredExtensions.delete(name));
    const extensionScope: ExtensionScope = {
      declared: (name) => {
        consult?.(`extension:${name}`);
        return declaredExtensions.has(name);
      },
      earlier: (name) =>
        [...extensions, ...externalExtensions].find((extension) => extension.name === name),
      used: (extension) => uses.extension(extension),
    };
    const callScope: CallScope = {
      compositeFields: (schema, name) => {
        const found = types.get(tableKey(relationIdentity(schema, name)));
        return found?.kind === "composite" ? attributesOf(found).length : undefined;
      },
      declared: declaredFunctions,
      earlier: () => [
        ...functions.values(),
        ...externalFunctions,
        ...rangeConstructors(types.values()),
      ],
      extensions: extensionScope,
      fieldNamed: (name) =>
        [...types.values()].some(
          (type) =>
            type.kind === "composite" && attributesOf(type).some((item) => item.name === name),
        ) ||
        [...relations.values()].some((table) =>
          table.columns.some((column) => column.name === name),
        ),
      used: (fn) => uses.function(fn),
    };
    /**
     * The scope of a call in an expression over `tables`, whose own columns count as in scope; no
     * table is a scope where the columns are not known.
     */
    const scopeOver = (tables: readonly DatabaseTable[]): CallScope => ({
      ...callScope,
      fieldNamed: (name, argument) =>
        callScope.fieldNamed!(name, argument) && mayBeComposite(argument, tables),
    });
    /** The tables a view's query reads, none when one is not a table (a view, or not declared). */
    const readTables = (query: unknown): readonly DatabaseTable[] => {
      const found = queryRelations(query).map((relation) =>
        relations.get(
          tableKey(
            relationIdentity(
              relation.schema === "undefined" ? undefined : relation.schema,
              relation.name,
            ),
          ),
        ),
      );
      return found.every((table) => table !== undefined) ? (found as DatabaseTable[]) : [];
    };
    const excludeProblemsOf: TableHooks["excludeProblems"] = (item, columnTypes) => [
      ...indexMethodProblems(item.method).map(({ code, message }) => ({ code, message })),
      ...excludeProblems(item, columnTypes, indexLike(item.method), classScope()).map(
        (message) => ({
          code: "UnsupportedIndexMethodOption",
          message,
        }),
      ),
      ...declaredMethodClassProblems(excludeAsIndex(item), columnTypes, accessMethodScope()).map(
        ({ column, message }) => ({
          code: "UndeclaredOperatorClass",
          ...(column === undefined ? {} : { column }),
          message,
        }),
      ),
      ...indexExtensionProblems(
        excludeAsIndex(item),
        extensionScope,
        columnTypes,
        classScope(),
      ).map(({ code, column, message }) => ({
        code,
        ...(column === undefined ? {} : { column }),
        message,
      })),
    ];
    const temporalKeyProblemsOf: TableHooks["temporalKeyProblems"] = (item, columnTypes) =>
      temporalKeyProblems(item, columnTypes, extensionScope, classScope());
    const calls = <T>(
      identity: TableIdentity,
      position: CallPosition,
      place: string,
      node: T,
      column?: string,
      over?: () => DatabaseTable | undefined,
    ): T => {
      const owner = over?.();
      const resolved = resolveCalls(
        node,
        position,
        place,
        scopeOver(owner !== undefined ? [owner] : position === "view" ? readTables(node) : []),
      );
      for (const problem of resolved.problems) {
        report(identity, problem.code, problem.message, column);
      }
      // The expression is typed by the helper, as a column of a query over the table it belongs
      // to; the pre-filter skips the schema model for expressions with nothing to resolve.
      if (
        resolved.problems.length === 0 &&
        typedPositions.has(position) &&
        (
          [
            "FunctionCall",
            "BinaryExpression",
            "UnaryExpression",
            "CastExpression",
            "TypedLiteral",
          ] as const
        ).some((tag) => taggedNodes(resolved.node, tag).length > 0)
      ) {
        const table = position === "default" ? undefined : over?.();
        const registered =
          table === undefined ? undefined : relations.get(tableKey(table.identity));
        const analysis = analysed(
          {
            _tag: "Query",
            body: {
              _tag: "SelectCore",
              columns: [{ _tag: "ExpressionColumn", expression: resolved.node }],
              distinct: false,
              ...(table === undefined
                ? {}
                : {
                    from: {
                      _tag: "TableReference",
                      schema: table.identity.schema!,
                      table: table.identity.name,
                    },
                  }),
            },
          } as unknown as Query,
          table === undefined || registered !== undefined ? undefined : table,
        );
        for (const found of analysis.problems) {
          report(identity, found.code, `${place}: ${found.message}`, column);
        }
      }
      return resolved.node;
    };
    const resolveDefault = (identity: TableIdentity, model: Constraint, column: string) => {
      const expression = model.properties["expression"];
      const found = nextvalDefault(expression);
      if (found.kind === "other") {
        scan(identity, `the default of column ${column}`, expression, column);
        return model;
      }
      if (found.kind === "unbound") {
        report(
          identity,
          "UnboundSequenceReference",
          `The default of column ${column} calls nextval, but ${found.reason}`,
          column,
        );
        return model;
      }
      const key = tableKey(found.sequence);
      if (!sequences.has(key)) {
        const other = relations.has(key)
          ? "a table"
          : views.has(key)
            ? "a view"
            : indexes.has(key)
              ? "an index"
              : undefined;
        report(
          identity,
          other === undefined ? "UndeclaredSequence" : "NotASequence",
          other === undefined
            ? `The default of column ${column} uses sequence ${found.sequence.schema}.${found.sequence.name}, which no earlier CREATE SEQUENCE declares`
            : `The default of column ${column} calls nextval on ${found.sequence.schema}.${found.sequence.name}, which is ${other}, not a sequence`,
          column,
        );
        return model;
      }
      return {
        ...model,
        properties: {
          ...model.properties,
          expression: { _tag: "NextValue", sequence: found.sequence },
        },
      };
    };
    /**
     * The owner a sequence is declared with, or `undefined` after reporting why it is not one.
     * `alter` is the `ALTER SEQUENCE` that sets it, as messages write it.
     */
    const sequenceOwner = (
      identity: TableIdentity,
      written: SequenceOwnerName,
      alter?: string,
    ): DatabaseSequence["owner"] => {
      const target = relationIdentity(written.schema, written.table);
      const key = tableKey(target);
      const label = `${target.schema}.${target.name}.${written.column}`;
      const table = relations.get(key);
      const subject = `${alter === undefined ? "Sequence" : `${alter}: sequence`} ${identity.schema}.${identity.name} is owned by ${label}`;
      const undeclared = (code: string) => (alter === undefined ? code : "UndeclaredSequenceOwner");
      if (target.schema !== identity.schema) {
        report(
          identity,
          "SequenceOwnerSchema",
          `${subject}, which is in another schema: PostgreSQL requires the same schema`,
        );
      } else if (table === undefined) {
        const other = views.has(key) ? "a view" : indexes.has(key) ? "an index" : undefined;
        report(
          identity,
          other === undefined ? undeclared("UndeclaredTable") : "SequenceOwnerNotTable",
          other === undefined
            ? `${subject}, whose table no earlier CREATE TABLE declares`
            : `${subject}, but ${target.name} is ${other}, not a table`,
        );
      } else if (!(table.columns ?? []).some((column) => column.name === written.column)) {
        report(
          identity,
          undeclared("UndeclaredColumn"),
          `${subject}, but the table does not declare column ${written.column}`,
          written.column,
        );
      } else {
        return { column: written.column, table: target };
      }
      return undefined;
    };
    const alterSequence = (statement: AlterSequence) => {
      const identity = relationIdentity(statement.schema, statement.name);
      const key = tableKey(identity);
      const label = `${identity.schema}.${identity.name}`;
      let verb = `ALTER SEQUENCE ${label}`;
      if (statement._tag === "AlterSequenceRename") {
        verb += ` RENAME TO ${statement.target}`;
      } else if (statement._tag === "AlterSequenceSetPersistence") {
        verb += ` SET ${statement.unlogged ? "UNLOGGED" : "LOGGED"}`;
      } else if (statement._tag === "AlterSequenceSetSchema") {
        verb += ` SET SCHEMA ${statement.target}`;
      } else if (statement._tag === "AlterSequenceOwner") {
        verb += ` OWNER TO ${statement.role}`;
      } else {
        const written = statement.options.find((option) => option._tag === "OwnedBy")?.owner;
        if (written !== undefined) {
          verb +=
            written === "NONE"
              ? " OWNED BY NONE"
              : ` OWNED BY ${written.schema === undefined ? "" : `${written.schema}.`}${written.table}.${written.column}`;
        }
      }
      if (temporarySequenceOf(temporarySequences, statement.schema, statement.name) !== undefined) {
        report(
          { name: statement.name, schema: temporarySchema },
          "UnsupportedTemporaryTable",
          `ALTER SEQUENCE on temporary sequence ${temporarySchema}.${statement.name} is not supported yet`,
        );
        return;
      }
      for (const name of [statement.schema, statement.name]) {
        if (name !== undefined && nameTooLong(name)) {
          report(
            identity,
            "NameTooLong",
            `Name ${JSON.stringify(name)} in sequence ${label} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          );
        }
      }
      const sequence = sequences.get(key);
      if (sequence === undefined) {
        const other = relationKindOf(structure, key);
        // An identity's sequence can be renamed in any document (ADR 0056 Decision 2.9).
        const owned = other === undefined ? identitySequenceOf(relations.values(), key) : undefined;
        if (statement._tag === "AlterSequenceRename" && owned !== undefined) {
          const refusal = renameIdentitySequence(structure, owned, statement.target);
          if (refusal !== undefined) {
            refused(identity, verb, refusal);
          }
          return;
        }
        if (owned !== undefined && statement._tag === "AlterSequenceSetPersistence") {
          setSequencePersistence(structure, key, statement.unlogged);
          return;
        }
        if (owned !== undefined && statement._tag === "AlterSequenceOwner") {
          refused(identity, verb, linkedSequenceOwner(identity, owned.table));
          return;
        }
        if (owned !== undefined && statement._tag === "AlterSequenceSetSchema") {
          // PostgreSQL refuses an owned sequence before it looks the schema up.
          const refusal = moveSequence(structure, key, statement.target);
          if (refusal !== undefined) {
            refused(identity, verb, refusal);
          }
          return;
        }
        // `IF EXISTS` on a missing relation has no effect, as for `ALTER TABLE IF EXISTS`.
        if (other === undefined && statement.ifExists) {
          return;
        }
        refused(
          identity,
          verb,
          other === undefined
            ? {
                code: "UndeclaredSequence",
                missing: key,
                reason: `sequence ${label} is not declared by an earlier statement`,
              }
            : { code: "NotASequence", reason: `${label} is ${other}, not a sequence` },
        );
        return;
      }
      if (statement._tag === "AlterSequenceRename") {
        const refusal = renameSequence(structure, key, statement.target);
        if (refusal !== undefined) {
          refused(identity, verb, refusal);
        }
        return;
      }
      if (statement._tag === "AlterSequenceSetPersistence") {
        setSequencePersistence(structure, key, statement.unlogged);
        return;
      }
      if (statement._tag === "AlterSequenceSetSchema") {
        if (sequence.owner === undefined && !namespaces.has(statement.target)) {
          refused(identity, verb, {
            code: "UndeclaredNamespace",
            reason: `schema ${statement.target} is not declared by an earlier CREATE SCHEMA; ${externalHint}`,
          });
          return;
        }
        const refusal = moveSequence(structure, key, statement.target);
        if (refusal !== undefined) {
          refused(identity, verb, refusal);
        }
        return;
      }
      if (statement._tag === "AlterSequenceOwner") {
        if (sequence.owner !== undefined) {
          refused(identity, verb, linkedSequenceOwner(identity, sequence.owner.table));
          return;
        }
        recordSequenceOwner(key, statement.role);
        return;
      }
      // The options apply together, in PostgreSQL's order: the values, then `OWNED BY`.
      const { definition, problems } = alteredSequenceModel(
        sequence.definition as Parameters<typeof alteredSequenceModel>[0],
        statement,
      );
      for (const problem of problems) {
        report(identity, "InvalidSequenceOptions", `${verb}: ${problem}`);
      }
      if (problems.length) {
        return;
      }
      const written = statement.options.find((option) => option._tag === "OwnedBy")?.owner;
      if (written === undefined) {
        sequences.set(key, { ...sequence, definition });
        return;
      }
      if (written === "NONE") {
        const { owner: held, ...unowned } = sequence;
        sequences.set(key, { ...unowned, definition });
        // It keeps the owner of its table.
        const table = held === undefined ? undefined : relations.get(tableKey(held.table));
        if (table !== undefined) {
          recordSequenceOwner(key, objectOwner(table));
        }
        return;
      }
      const owner = sequenceOwner(identity, written, verb);
      if (owner === undefined) {
        return;
      }
      if (sequence.owner !== undefined) {
        report(
          identity,
          "DuplicateSequenceOwner",
          `${verb}: the sequence is already owned by ${sequence.owner.table.schema}.${sequence.owner.table.name}.${sequence.owner.column}`,
          written.column,
        );
        return;
      }
      sequences.set(key, { ...sequence, definition, owner });
    };
    /** Records `role` as the owner of a sequence; a word for the running role records none. */
    const recordSequenceOwner = (key: string, role: string) => {
      const sequence = sequences.get(key)!;
      const { [ownerOption]: _owner, ...rest } = sequence.definition as Record<string, unknown>;
      sequences.set(key, {
        ...sequence,
        definition: (isOwnerWord(role)
          ? rest
          : { ...rest, [ownerOption]: role }) as DatabaseSequence["definition"],
      });
    };
    /**
     * `ALTER TABLE … OWNER TO` also gives the sequences the table owns the new owner: a recorded one
     * follows. An unrecorded one is read from the table (`sequenceOwner`).
     */
    const followTableOwner = (table: string, role: string) => {
      for (const [key, sequence] of sequences) {
        if (
          sequence.owner !== undefined &&
          tableKey(sequence.owner.table) === table &&
          (sequence.definition as Record<string, unknown>)[ownerOption] !== undefined
        ) {
          recordSequenceOwner(key, role);
        }
      }
    };
    /** `ALTER SEQUENCE … OWNER TO` of a sequence that a column owns (tablecmds.c, ATExecChangeOwner). */
    const linkedSequenceOwner = (identity: TableIdentity, table: TableIdentity): Refusal => ({
      code: "IncompatibleChange",
      reason: `cannot change owner of sequence ${JSON.stringify(identity.name)}: the sequence is linked to table ${JSON.stringify(table.name)}`,
    });
    const dropSequence = (statement: DropSequence) => {
      // Names read `pg_temp` first; a statement drops all its sequences or none.
      const temporary = statement.sequences.filter(
        (item) => temporarySequenceOf(temporarySequences, item.schema, item.name) !== undefined,
      );
      const targets = statement.sequences
        .filter((item) => !temporary.includes(item))
        .map((item) => relationIdentity(item.schema, item.name));
      const verb = `DROP SEQUENCE ${statement.sequences
        .map((item) =>
          temporary.includes(item)
            ? `${temporarySchema}.${item.name}`
            : `${relationIdentity(item.schema, item.name).schema}.${item.name}`,
        )
        .join(", ")}`;
      const refusal =
        targets.length === 0
          ? undefined
          : dropSequences(
              structure,
              targets,
              statement.ifExists === true,
              statement.cascade === true,
            );
      if (refusal !== undefined) {
        refused(targets[0]!, verb, refusal);
        return;
      }
      temporary.forEach((item) => temporarySequences.delete(item.name));
    };
    /** A routine name as written, with its input argument types when a list is given. */
    const writtenRoutine = (item: {
      readonly arguments?: readonly { readonly mode?: string; readonly type: unknown }[];
      readonly name: string;
      readonly schema?: string;
      readonly signature?: AggregateSignature;
    }) => {
      const identity = relationIdentity(item.schema, item.name);
      const inputs = item.signature === undefined ? undefined : aggregateInputs(item.signature);
      return `${identity.schema}.${identity.name}${
        item.signature?.star === true
          ? "(*)"
          : inputs !== undefined && "inputs" in inputs
            ? `(${inputs.inputs.map((argument) => typeLabel(argument.type as unknown as DataType)).join(", ")})`
            : item.arguments === undefined
              ? ""
              : `(${item.arguments
                  .filter((argument) => argument.mode !== "OUT")
                  .map((argument) => typeLabel(argument.type as DataType))
                  .join(", ")})`
      }`;
    };
    /**
     * `DROP FUNCTION | PROCEDURE | ROUTINE` (ADR 0061 Decisions 2.6 and 7.7): all or none. With
     * `IF EXISTS`, a name that finds no routine is skipped, as in PostgreSQL; a routine of
     * another kind or an ambiguous name still refuses.
     */
    const dropFunction = (statement: DropFunction) => {
      const verb = `DROP ${statement.kind} ${statement.functions.map(writtenRoutine).join(", ")}`;
      const identity = relationIdentity(
        statement.functions[0]!.schema,
        statement.functions[0]!.name,
      );
      const targets = new Map<string, string>();
      for (const item of statement.functions) {
        const missingSchema = item.schema !== undefined && !namespaces.has(item.schema);
        const lookup = missingSchema
          ? {
              problem: {
                code: "UndeclaredNamespace",
                missing: JSON.stringify(["namespace", item.schema]),
                reason: `schema ${JSON.stringify(item.schema)} does not exist, or no earlier statement declares it`,
              },
            }
          : resolveRoutine(structure.functions, item, statement.kind);
        if ("problem" in lookup) {
          const { code } = lookup.problem;
          if (
            statement.ifExists === true &&
            (missingSchema || code === "UndeclaredFunction" || code === "UndeclaredType")
          ) {
            continue;
          }
          refused(identity, verb, lookup.problem);
          return;
        }
        // PostgreSQL finds an aggregate by `FUNCTION` and then refuses it, `IF EXISTS` or not.
        if (statement.kind === "FUNCTION" && isAggregate(lookup.found)) {
          refused(identity, verb, {
            code: "WrongObjectKind",
            reason: `"${writtenRoutineName(item)}" is an aggregate function (hint: Use DROP AGGREGATE to drop aggregate functions.)`,
          });
          return;
        }
        targets.set(lookup.key, functionLabel(lookup.found));
      }
      const refusal = dropFunctions(structure, targets, statement.cascade === true);
      if (refusal !== undefined) {
        refused(identity, verb, refusal);
      }
    };
    /** `ALTER FUNCTION | PROCEDURE | ROUTINE` (ADR 0061 Decisions 7.1 and 7.3). */
    const alterFunction = (statement: AlterFunctionStatement) => {
      const identity = relationIdentity(statement.schema, statement.name);
      const verb = `ALTER ${statement.routine} ${writtenRoutine(statement)}`;
      const refusal = alterRoutine(structure, statement, {
        declaredExtension: isDeclaredExtension,
        declaredSchema: (name) => namespaces.has(name),
      });
      if (refusal !== undefined) {
        refused(identity, verb, refusal);
      }
    };
    // The BEGIN … COMMIT envelope of each document: the signal of a migration document.
    const envelopes = transactionEnvelopes(statements);
    const documentOf = (position: number) => statementLocation(statements, position).document ?? 0;
    const inMigration = (position: number) => envelopes.has(documentOf(position));
    /** A routine of the one name space, created or replaced (ADR 0061 Decisions 2.4 and 7.1). */
    const registerRoutine = (
      fn: DatabaseFunction,
      orReplace: boolean,
      noun: string,
      identity: TableIdentity,
      position: number,
    ) => {
      const key = functionKey(fn);
      const existing = functions.get(key);
      if (existing === undefined) {
        functions.set(key, fn);
      } else if (orReplace && routineKind(existing) !== routineKind(fn)) {
        // PostgreSQL ProcedureCreate: 42809, before the result is compared.
        report(
          identity,
          "WrongObjectKind",
          `${noun} ${functionLabel(fn)}: cannot change routine kind (${functionLabel(existing)} is ${routineKindText(routineKind(existing))})`,
        );
      } else if (orReplace) {
        // ADR 0061 Decision 2.4: OR REPLACE replaces in every document, as PostgreSQL does, when
        // it can change the function in place.
        const refusals = [
          ...replacementRefusals(existing, fn),
          ...(isAggregate(existing) && isAggregate(fn) ? aggregateRefusals(existing, fn) : []),
        ];
        if (refusals.length === 0) {
          // The owner and the dependency on an extension stay, as PostgreSQL keeps them.
          functions.set(key, keptByReplace(existing, fn));
        } else {
          report(
            identity,
            "InvalidFunctionReplacement",
            `${noun} ${functionLabel(fn)}: CREATE OR REPLACE ${refusals.join(" and ")}, which PostgreSQL refuses; DROP ${noun.toUpperCase()} it first`,
          );
        }
      } else {
        report(
          identity,
          "DuplicateFunction",
          inMigration(position)
            ? `${noun} ${functionLabel(fn)} already exists; use CREATE OR REPLACE ${noun.toUpperCase()} to change it`
            : `${noun} ${functionLabel(fn)} is declared twice; a schema file declares each function once or uses CREATE OR REPLACE ${noun.toUpperCase()}`,
        );
      }
    };
    /** `CREATE [OR REPLACE] AGGREGATE` (ADR 0061 Decision 9.1). */
    const createAggregate = (statement: CreateAggregate, position: number) => {
      const identity = relationIdentity(statement.schema, statement.name);
      const label = `${identity.schema}.${identity.name}`;
      for (const name of [statement.schema, statement.name]) {
        if (name !== undefined && nameTooLong(name)) {
          report(
            identity,
            "NameTooLong",
            `Name ${JSON.stringify(name)} in aggregate ${label} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          );
        }
      }
      if (!namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          missingSchema(statement.schema, identity.schema, `Aggregate ${label}`),
        );
      }
      const { function: fn, problems } = aggregateModel(statement, {
        declared: [...functions.values(), ...externalFunctions],
        // `plpgsql` provides no operator.
        extensions: [...extensions, ...externalExtensions].some(
          (item) => !isDefaultExtension(item),
        ),
        hasNamespace: (name) => namespaces.has(name),
      });
      for (const problem of problems) {
        report(identity, problem.code, `Aggregate ${label}: ${problem.message}`);
      }
      registerRoutine(fn, statement.orReplace, "Aggregate", identity, position);
    };
    const createFunction = (original: CreateFunction, position: number) => {
      const identity = relationIdentity(original.schema, original.name);
      const label = `${identity.schema}.${identity.name}`;
      const noun = original.kind === "procedure" ? "Procedure" : "Function";
      // Argument defaults see the functions declared before this one, not the function itself.
      const statement: CreateFunction = {
        ...original,
        arguments: original.arguments.map((argument) =>
          argument.default === undefined
            ? argument
            : {
                ...argument,
                default: {
                  ...argument.default,
                  expression: calls(
                    identity,
                    "argument default",
                    `an argument default of ${noun.toLowerCase()} ${label}`,
                    argument.default.expression,
                  ),
                },
              },
        ),
      };
      for (const name of [
        statement.schema,
        statement.name,
        ...statement.arguments.map((argument) => argument.name),
      ]) {
        if (name !== undefined && nameTooLong(name)) {
          report(
            identity,
            "NameTooLong",
            `Name ${JSON.stringify(name)} in ${noun.toLowerCase()} ${label} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          );
        }
      }
      if (!namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          missingSchema(original.schema, identity.schema, `${noun} ${label}`),
        );
      }
      /** The column a `%TYPE` reference names, as PostgreSQL resolves it where the function is created. */
      const columnTypeOf = (reference: ColumnTypeReference): TypeName => {
        const written =
          reference.schema === undefined
            ? reference.table
            : `${reference.schema}.${reference.table}`;
        const where = relationIdentity(reference.schema, reference.table);
        const table = relations.get(tableKey(where));
        const view = views.get(tableKey(where));
        // The type of a view column is the one its query is typed with; a column the dialect cannot
        // type is not known yet (ADR 0057 Decision 2.4).
        const viewResult =
          table === undefined && view !== undefined
            ? resultTypes(view.query as unknown as Query)
            : undefined;
        const viewAt =
          viewResult?.findIndex(
            ({ name }, at) => (view?.columns?.[at] ?? name) === reference.column,
          ) ?? -1;
        const problem =
          table !== undefined || view !== undefined
            ? undefined
            : (["UndeclaredTable", `relation ${JSON.stringify(written)} does not exist`] as const);
        const column = table?.columns.find((item) => item.name === reference.column);
        const viewType = viewAt < 0 ? undefined : viewResult![viewAt]!.type;
        if (problem === undefined && column === undefined && viewAt < 0) {
          report(
            identity,
            "UndeclaredColumn",
            `${noun} ${label}: column ${JSON.stringify(reference.column)} of relation ${JSON.stringify(reference.table)} does not exist`,
          );
        } else if (problem !== undefined) {
          report(identity, problem[0], `${noun} ${label}: ${problem[1]}`);
        } else if (viewAt >= 0 && viewType === "untyped") {
          report(
            identity,
            NotModelledYet,
            `${noun} ${label}: the type of ${reference.column}%TYPE of the view ${JSON.stringify(written)} is not known to UncutSQL; this is not supported yet`,
          );
        }
        const model =
          column !== undefined
            ? fromDataType(column.dataType)
            : viewType === undefined || viewType === "untyped"
              ? undefined
              : fromDataType(viewType as DataType);
        if (model === undefined || Result.isFailure(model)) {
          // The problem is reported above; the placeholder keeps the signature checks going.
          return { name: "text" };
        }
        return model.success;
      };
      const withColumnTypes = <T extends ColumnTypeReference | FunctionType>(type: T) =>
        isColumnTypeReference(type) ? columnTypeOf(type) : type;
      // A SQL-standard body is resolved here, where PostgreSQL parses it (ADR 0057 Settled
      // question 1): its calls, its relations and its parameter names.
      const bodyPlace = `the body of ${noun.toLowerCase()} ${label}`;
      const options = statement.options.map((option) => {
        if (option._tag === "Support") {
          const support = supportFunction(option, functions.values());
          if ("message" in support) {
            report(identity, support.code, `${noun} ${label}: ${support.message}`);
            return option;
          }
          return { ...option, schema: support.schema };
        }
        if (option._tag === "AtomicBody") {
          return {
            ...option,
            statements: option.statements.map((item): AtomicStatement => {
              if (item._tag === "ReturnStatement") {
                return {
                  ...item,
                  expression: resolveQuery(
                    calls(identity, "function body", bodyPlace, item.expression),
                  ),
                };
              }
              if (item._tag === "QueryStatement") {
                return {
                  ...item,
                  query: resolveWrites(
                    resolveQuery(calls(identity, "function body", bodyPlace, item.query)),
                  ),
                };
              }
              return isWriting(item)
                ? resolveWrites(resolveQuery(calls(identity, "function body", bodyPlace, item)))
                : item;
            }),
          };
        }
        return option._tag === "Return"
          ? {
              ...option,
              expression: resolveQuery(
                calls(identity, "function body", bodyPlace, option.expression),
              ),
            }
          : option;
      });
      const atomic = options.find((option) => option._tag === "AtomicBody");
      // PostgreSQL's parse analysis refuses a utility statement in the body (functioncmds.c); the
      // data statements are not modelled in a body yet.
      let refusedBody = false;
      for (const item of atomic?.statements ?? []) {
        const refusal = atomicRefusal(item);
        if (refusal !== undefined) {
          report(identity, refusal.code, `${noun} ${label}: ${refusal.message}`);
          refusedBody = true;
        }
      }
      if (refusedBody) {
        return;
      }
      const resolved: CreateFunction = {
        ...statement,
        arguments: statement.arguments.map((argument) => ({
          ...argument,
          type: withColumnTypes(argument.type),
        })),
        options,
        ...(statement.returns === undefined
          ? {}
          : {
              returns:
                statement.returns.kind === "table"
                  ? {
                      ...statement.returns,
                      columns: statement.returns.columns.map((column) => ({
                        ...column,
                        type: withColumnTypes(column.type),
                      })),
                    }
                  : { ...statement.returns, type: withColumnTypes(statement.returns.type) },
            }),
      };
      let modelled = functionModel(resolved);
      const returned = options.find((option) => option._tag === "Return");
      if (returned !== undefined || atomic !== undefined) {
        const inputs = argumentsOf(modelled.function).filter(
          (argument) => argument["mode"] !== "out" && typeof argument["name"] === "string",
        );
        const inputNames = new Set(inputs.map((argument) => argument["name"] as string));
        // The body is typed over the parameters as the columns of a table without rows.
        const parameters: DatabaseTable = {
          columns: inputs.map((argument) => ({
            constraints: [],
            dataType: argument["type"] as SchemaValue,
            key: argument["name"] as string,
            name: argument["name"] as string,
          })),
          constraints: [],
          identity: parametersIdentity,
          name: parametersIdentity.name,
          options: {},
        };
        // `$n` is the n-th input argument, named or not.
        const positional = argumentsOf(modelled.function)
          .filter((argument) => argument["mode"] !== "out")
          .map((argument) =>
            isRecord(argument["type"]) ? (argument["type"] as unknown as DataType) : undefined,
          );
        const undeclared = (node: unknown) => {
          for (const column of new Set(undeclaredBodyColumns(node, inputNames, statement.name))) {
            report(
              identity,
              "UndeclaredColumn",
              `${noun} ${label}: column ${JSON.stringify(column)} does not exist in ${bodyPlace}`,
            );
          }
        };
        /** `$n` must name an input argument. */
        const checkParameters = (node: unknown) => {
          for (const index of new Set(
            taggedNodes(node, "ParameterReference").map((item) => item["index"] as number),
          )) {
            if (index < 1 || index > positional.length) {
              report(
                identity,
                "IncompatibleChange",
                `${noun} ${label}: there is no parameter $${index}`,
              );
            }
          }
        };
        /** The relations and `$n` that a node of the body reads must exist. */
        const reads = (node: unknown) => {
          checkParameters(node);
          for (const relation of queryRelations(node)) {
            uses.relation(relation);
            const key = tableKey(relation);
            if (
              !relations.has(key) &&
              !views.has(key) &&
              externalTable(structure, key) === undefined
            ) {
              report(
                identity,
                "UndeclaredTable",
                `${noun} ${label}: relation ${JSON.stringify(`${relation.schema}.${relation.name}`)} in ${bodyPlace} does not exist`,
              );
            }
          }
        };
        /** The columns a typed query gives, its problems reported. */
        const typed = (analysis: ReturnType<typeof analysed>) => {
          for (const found of analysis.problems) {
            report(identity, found.code, `${noun} ${label}: ${found.message}`);
          }
          return analysis.columns;
        };
        /** `RETURN expression`: typed as the one column of a query over the parameters. */
        /** Whether no assignment cast, built in or declared, converts `from` to `to`. */
        const lacksAssigned = (from: DataType, to: DataType): boolean =>
          withDeclaredCasts(declaredCastsOf(modelUserTypes<DatabaseSchema>(declaredSchema())), () =>
            lacksAssignment(from, to),
          );
        const returnColumn = (expression: Expression) => {
          undeclared(expression);
          reads(expression);
          return typed(
            analysed(
              {
                _tag: "Query",
                body: {
                  _tag: "SelectCore",
                  columns: [{ _tag: "ExpressionColumn", expression }],
                  distinct: false,
                  ...(inputs.length === 0
                    ? {}
                    : {
                        from: {
                          _tag: "TableReference",
                          schema: parametersIdentity.schema!,
                          table: parametersIdentity.name,
                        },
                      }),
                },
              },
              parameters,
              positional,
            ),
          )?.[0]?.type;
        };
        const { returns } = modelled.function.definition as { readonly returns?: unknown };
        const procedure = isProcedure(modelled.function);
        const declaredType =
          isRecord(returns) && returns["setOf"] !== true ? returns["type"] : null;
        const hasOutput = argumentsOf(modelled.function).some(
          (argument) => argument["mode"] === "out" || argument["mode"] === "inout",
        );
        if (returned !== undefined) {
          const result = returnColumn(returned.expression);
          // The body is not checked against RETURNS here beyond the assignment of its type.
          if (
            result !== undefined &&
            result !== "untyped" &&
            isRecord(declaredType) &&
            typeof declaredType["name"] === "string" &&
            !hasOutput &&
            lacksAssigned(result, declaredType as unknown as DataType)
          ) {
            report(
              identity,
              "IncompatibleChange",
              `${noun} ${label}: return type mismatch in function declared to return ${typeLabel(declaredType as unknown as DataType)}. Actual return type is ${typeLabel(result)}.`,
            );
          }
          if (result !== undefined && result !== "untyped") {
            const { modifiers: _modifiers, ...bare } = result as typeof result & {
              modifiers?: unknown;
            };
            modelled = functionModel(resolved, bare as unknown as Properties);
          }
        }
        if (atomic !== undefined) {
          // A query statement reads the arguments as the columns of a relation outside it.
          const outer = {
            columns: inputs.map(
              (argument) =>
                [
                  argument["name"] as string,
                  isRecord(argument["type"])
                    ? (argument["type"] as unknown as DataType)
                    : undefined,
                ] as const,
            ),
            name: statement.name,
          };
          let last: readonly { readonly type: unknown }[] | undefined;
          // The names of a data statement resolve through the replay's own resolution, with the
          // arguments as its outermost scope level.
          const argumentScope = {
            columns: inputs.map((argument) => argument["name"] as string),
            name: statement.name,
          };
          const resolveWritten = (item: Delete | Insert | Merge | QueryStatement | Update) => {
            checkParameters(item);
            relate(item);
            const { refusals } = resolveDataStatement(
              structure,
              temporaries,
              item,
              (relation) => uses.relation(relation),
              argumentScope,
            );
            for (const { identity: at, refusal, verb } of refusals) {
              report(
                at,
                refusal.code,
                `${noun} ${label}: ${verb}: ${refusal.reason}`,
                refusal.column,
                refusal.object,
              );
            }
          };
          for (const item of atomic.statements) {
            if (item._tag === "ReturnStatement") {
              const type = returnColumn(item.expression);
              last = type === undefined ? undefined : [{ type }];
            } else if (isWriting(item)) {
              resolveWritten(item);
              // `RETURNING` is typed as the query that reads it: the write's output.
              last =
                item.returning === undefined
                  ? undefined
                  : typed(
                      analysed(
                        {
                          ...writeOutputs(item),
                          ...(item.with === undefined
                            ? {}
                            : {
                                with: item.with,
                                ...(item.recursive === true ? { recursive: true as const } : {}),
                              }),
                        },
                        undefined,
                        positional,
                        outer,
                      ),
                    );
            } else if (item._tag === "QueryStatement") {
              const writes = writingTags.some((tag) => taggedNodes(item, tag).length > 0);
              const core = isRecord(item.query.body) ? item.query.body : undefined;
              if (writes) {
                resolveWritten(item);
              } else {
                if (core?.["_tag"] === "SelectCore" && core["from"] === undefined) {
                  undeclared(
                    Object.entries(core)
                      .filter(([key]) => key !== "_tag")
                      .map(([, value]) => value),
                  );
                }
                reads(item.query);
              }
              last = typed(analysed(item.query, undefined, positional, outer));
            }
          }
          // PostgreSQL's check_sql_fn_retval: the last statement gives the result. A procedure,
          // `void`, a record or a table result are not checked against its columns.
          const name = isRecord(declaredType) ? declaredType["name"] : undefined;
          const mismatch = (detail: string) =>
            report(
              identity,
              "IncompatibleChange",
              `${noun} ${label}: return type mismatch in function declared to return ${
                isRecord(declaredType) ? typeLabel(declaredType as unknown as DataType) : "record"
              }. ${detail}`,
            );
          if (!procedure && name !== "void") {
            const finalStatement = atomic.statements.at(-1);
            if (
              finalStatement === undefined ||
              (isWriting(finalStatement) && finalStatement.returning === undefined)
            ) {
              mismatch(
                "Function's final statement must be SELECT or INSERT/UPDATE/DELETE/MERGE RETURNING.",
              );
            } else if (
              isRecord(declaredType) &&
              name !== "record" &&
              !hasOutput &&
              last !== undefined
            ) {
              if (last.length !== 1) {
                mismatch(
                  `Final statement returns too ${last.length === 0 ? "few" : "many"} columns.`,
                );
              } else if (
                last[0]!.type !== "untyped" &&
                lacksAssigned(last[0]!.type as DataType, declaredType as unknown as DataType)
              ) {
                mismatch(
                  `Final statement returns ${typeLabel(last[0]!.type as DataType)} instead of ${typeLabel(declaredType as unknown as DataType)} at column 1.`,
                );
              }
            }
          }
        }
      }
      const { function: fn, problems } = modelled;
      for (const problem of problems) {
        report(identity, problem.code, `${noun} ${label}: ${problem.message}`);
      }
      // The language resolves in the order of ADR 0073 Decision 6.5. `plpgsql` is the extension of
      // that name unless a language declares it: without either PostgreSQL refuses the function (ADR
      // 0061 Decision 13.4).
      const language = statement.options.find((option) => option._tag === "Language");
      const resolvedLanguage =
        language === undefined ? "found" : routineLanguage(language.name, languageScope());
      if (language !== undefined && resolvedLanguage === "missing-extension") {
        refused(identity, `CREATE ${noun.toUpperCase()} ${label}`, {
          code: "UndeclaredExtension",
          missing: JSON.stringify(["extension", language.name]),
          reason: `language "${language.name}" does not exist (hint: Use CREATE EXTENSION to load the language into the database.)`,
        });
        return;
      }
      if (language !== undefined && resolvedLanguage === "undeclared") {
        refused(identity, `CREATE ${noun.toUpperCase()} ${label}`, {
          code: "UndeclaredLanguage",
          missing: JSON.stringify(["language", language.name]),
          reason: `language "${language.name}" does not exist`,
        });
        return;
      }
      // `TRANSFORM FOR TYPE` stores the resolved types (ADR 0073 Decision 6.7).
      const listed = fn.definition["postgresql:transforms"];
      let stored = fn;
      if (Array.isArray(listed)) {
        const found = resolveRoutineTransforms(
          listed as Properties[],
          fn.definition["language"] as string,
          { domains, transforms },
        );
        if ("problem" in found) {
          report(identity, found.problem.code, `${noun} ${label}: ${found.problem.message}`);
          return;
        }
        stored = {
          ...fn,
          definition: { ...fn.definition, "postgresql:transforms": found.types },
        };
      }
      registerRoutine(stored, statement.orReplace, noun, identity, position);
    };
    /** `CREATE TEMPORARY SEQUENCE`: kept outside the structure, with the temporary tables. */
    const createTemporarySequence = (statement: CreateSequence) => {
      const identity = relationIdentity(statement.schema ?? temporarySchema, statement.name);
      const label = `${temporarySchema}.${statement.name}`;
      if (identity.schema !== temporarySchema) {
        report(
          identity,
          "InvalidTemporaryTable",
          `Temporary sequence ${identity.schema}.${identity.name} cannot be in schema ${identity.schema}; PostgreSQL creates it in ${temporarySchema}`,
        );
        return;
      }
      if (nameTooLong(statement.name)) {
        report(
          identity,
          "NameTooLong",
          `Name ${JSON.stringify(statement.name)} in sequence ${label} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
        );
      }
      const { definition, problems } = sequenceModel(statement);
      for (const problem of problems) {
        report(identity, "InvalidSequenceOptions", `Sequence ${label}: ${problem}`);
      }
      const written = ownedByOf(statement);
      let owner: TemporarySequence["owner"];
      if (written !== undefined) {
        const subject = `Sequence ${label} is owned by ${written.schema === undefined ? "" : `${written.schema}.`}${written.table}.${written.column}`;
        const table = temporaryOf(temporaries, written.schema, written.table);
        if (table === undefined) {
          const persistent = relations.has(
            tableKey(relationIdentity(written.schema, written.table)),
          );
          report(
            identity,
            persistent ? "SequenceOwnerSchema" : "UndeclaredTable",
            persistent
              ? `${subject}, which is in another schema: PostgreSQL requires the same schema`
              : `${subject}, whose table no earlier CREATE TABLE declares`,
          );
        } else if (!table.table.columns.some((column) => column.name === written.column)) {
          report(
            identity,
            "UndeclaredColumn",
            `${subject}, but the table does not declare column ${written.column}`,
            written.column,
          );
        } else {
          owner = { column: written.column, table: written.table };
        }
      }
      const created: TemporarySequence = { definition, ...(owner === undefined ? {} : { owner }) };
      const existing = temporarySequences.get(statement.name);
      if (existing === undefined && !temporaries.has(statement.name)) {
        temporarySequences.set(statement.name, created);
      } else if (
        !statement.ifNotExists ||
        existing === undefined ||
        !schemaValueEqual(existing as unknown as SchemaValue, created as unknown as SchemaValue)
      ) {
        report(
          identity,
          statement.ifNotExists ? "IgnoredIfNotExists" : "RelationNameCollision",
          statement.ifNotExists
            ? `CREATE SEQUENCE IF NOT EXISTS ${label} differs from the existing relation and would be skipped`
            : `Temporary sequence ${label} is declared twice`,
        );
      }
    };
    const createSequence = (statement: CreateSequence) => {
      if (statement.persistence === "TEMPORARY") {
        createTemporarySequence(statement);
        return;
      }
      const identity = relationIdentity(statement.schema, statement.name);
      for (const name of [statement.schema, statement.name]) {
        if (name !== undefined && nameTooLong(name)) {
          report(
            identity,
            "NameTooLong",
            `Name ${JSON.stringify(name)} in sequence ${identity.schema}.${identity.name} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          );
        }
      }
      if (!namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          missingSchema(
            statement.schema,
            identity.schema,
            `Sequence ${identity.schema}.${identity.name}`,
          ),
        );
      }
      const { definition, problems } = sequenceModel(statement);
      for (const problem of problems) {
        report(
          identity,
          "InvalidSequenceOptions",
          `Sequence ${identity.schema}.${identity.name}: ${problem}`,
        );
      }
      const written = ownedByOf(statement);
      const owner = written === undefined ? undefined : sequenceOwner(identity, written);
      const sequence: DatabaseSequence = {
        definition,
        identity,
        name: identity.name,
        ...(owner === undefined ? {} : { owner }),
      };
      const key = tableKey(identity);
      const existing = sequences.get(key);
      if (!taken(key)) {
        sequences.set(key, sequence);
      } else if (
        !statement.ifNotExists ||
        existing === undefined ||
        !schemaValueEqual(
          disowned(existing) as unknown as SchemaValue,
          disowned(sequence) as unknown as SchemaValue,
        )
      ) {
        // IF NOT EXISTS has no model meaning: a different definition would be silently skipped.
        report(
          identity,
          statement.ifNotExists ? "IgnoredIfNotExists" : "RelationNameCollision",
          statement.ifNotExists
            ? `CREATE SEQUENCE IF NOT EXISTS ${identity.schema}.${identity.name} differs from the existing relation and would be skipped`
            : `Relation ${identity.schema}.${identity.name} is declared twice in its schema`,
        );
      }
    };
    const createSchema = (statement: CreateSchema) => {
      const plan = schemaPlan(statement);
      if (plan?.kind === "refused") {
        // PostgreSQL runs nothing of the statement.
        report(statementIdentity(plan.element as Statement), "IncompatibleChange", plan.message);
        return;
      }
      if (plan?.kind === "opaque") {
        report({ name: statement.authorization! }, "OpaqueStatement", plan.message);
        return;
      }
      const name = schemaName(statement)!;
      const identity = { name };
      if (nameTooLong(name)) {
        report(
          identity,
          "NameTooLong",
          `Schema name ${JSON.stringify(name)} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
        );
      }
      if (reservedNamespaceName(name)) {
        report(
          identity,
          "ReservedNamespaceName",
          `Schema name ${JSON.stringify(name)} is reserved for system schemas (pg_ prefix and information_schema)`,
        );
      }
      const namespace = namespaceModel(name, schemaOwner(statement));
      const existing = namespaces.get(name);
      if (existing === undefined) {
        namespaces.set(name, namespace);
      } else if (statement.ifNotExists) {
        // Written `AUTHORIZATION` compares; else the owner the current role gave does not.
        const compared = (item: DatabaseNamespace) =>
          (statement.authorization === undefined ? disowned(item) : item).options as SchemaValue;
        if (!schemaValueEqual(compared(existing), compared(namespace))) {
          report(
            identity,
            "IgnoredIfNotExists",
            `CREATE SCHEMA IF NOT EXISTS ${name} differs from the existing schema and would be skipped`,
          );
        }
      } else {
        report(
          identity,
          predefinedNamespaces.includes(name) ? "PredefinedNamespace" : "DuplicateNamespace",
          predefinedNamespaces.includes(name)
            ? `Schema ${name} already exists in every database; use CREATE SCHEMA IF NOT EXISTS or remove the statement`
            : `Schema ${name} is created twice`,
        );
      }
    };
    /** The keys that a statement may drop or move, for `forgetDropped`. */
    const keysBefore = () => ({
      domains: new Set(domains.keys()),
      enums: new Set(enums.keys()),
      extensions: extensions.map((item) => item.name),
      relations: new Set([...relations.keys(), ...views.keys()]),
    });
    /**
     * What a statement dropped or moved is gone from the document's bookkeeping too (`moved` maps
     * the old key of a relation to its new one).
     */
    const forgetDropped = (
      before: ReturnType<typeof keysBefore>,
      position: number,
      moved: readonly (readonly [string, string])[] = [],
    ) => {
      [...before.relations]
        .filter((key) => !relations.has(key) && !views.has(key))
        .forEach((key) => origin.delete(key));
      for (const [from, to] of moved) {
        const at = origin.get(from);
        if (at !== undefined) {
          origin.set(to, at);
        }
      }
      for (const key of [...before.enums, ...before.domains]) {
        if (!enums.has(key) && !domains.has(key)) {
          enumTypes.removed.add(key);
        }
      }
      for (const key of [...enums.keys(), ...domains.keys()]) {
        if (!before.enums.has(key) && !before.domains.has(key)) {
          enumTypes.removed.delete(key);
        }
      }
      for (const name of before.extensions.filter(
        (item) => !extensions.some((one) => one.name === item),
      )) {
        consult?.(`extension:${name}`);
        forgetExtension(name, position);
      }
      for (const key of anyEncoding) {
        if (!collations.has(key)) {
          anyEncoding.delete(key);
        }
      }
    };
    const dropSchema = (statement: DropSchema, position: number) => {
      const { schemas } = statement;
      const before = keysBefore();
      const refusal = dropNamespaces(
        { ...structure, collations, extensions, externalEnums, externalExtensions, namespaces },
        {
          cascade: statement.cascade === true,
          collationUsers: (identity) => collationUsers(identity, declaredSchema()),
          ifExists: statement.ifExists === true,
          names: schemas,
        },
      );
      if (refusal !== undefined) {
        refused({ name: schemas[0]! }, `DROP SCHEMA ${schemas.join(", ")}`, refusal);
        return;
      }
      forgetDropped(before, position);
    };
    /** `ALTER SCHEMA … OWNER TO` and `RENAME TO` (ADR 0061 Decision 6.2). */
    const alterSchema = (statement: AlterSchema) => {
      const { name } = statement;
      const identity = { name };
      const found = namespaces.get(name);
      if (statement._tag === "AlterSchemaOwner") {
        if (found === undefined) {
          report(
            identity,
            "UndeclaredNamespace",
            `ALTER SCHEMA ${name} OWNER TO: schema "${name}" does not exist, or no earlier statement declares it`,
          );
        } else {
          namespaces.set(name, ownedNamespace(found, statement.role));
        }
        return;
      }
      const { target } = statement;
      const verb = `ALTER SCHEMA ${name} RENAME TO ${target}`;
      if (found !== undefined && !namespaces.has(target)) {
        if (nameTooLong(target)) {
          report(
            identity,
            "NameTooLong",
            `${verb}: schema name ${JSON.stringify(target)} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          );
          return;
        }
        if (reservedNamespaceName(target)) {
          report(
            identity,
            "ReservedNamespaceName",
            `${verb}: schema name ${JSON.stringify(target)} is reserved for system schemas (pg_ prefix and information_schema)`,
          );
          return;
        }
      }
      const moved = qualifiedKeyMover(name, target);
      const typeKeys = [...enums.keys(), ...types.keys(), ...domains.keys()];
      const refusal = renameNamespace(
        { ...structure, collations, extensions, externalEnums, externalExtensions, namespaces },
        name,
        target,
      );
      if (refusal !== undefined) {
        refused(identity, verb, refusal);
        return;
      }
      // The document's bookkeeping follows the keys.
      const origins = [...origin];
      origin.clear();
      origins.forEach(([key, at]) => origin.set(moved(key), at));
      for (const key of typeKeys.filter((item) => moved(item) !== item)) {
        enumTypes.removed.add(key);
        enumTypes.removed.delete(moved(key));
      }
      const encodings = [...anyEncoding];
      anyEncoding.clear();
      encodings.forEach((key) => anyEncoding.add(moved(key)));
    };
    /** `ALTER EXTENSION` and `DROP EXTENSION`, at the statement `position`. */
    const changeExtension = (statement: AlterExtension | DropExtension, position: number) => {
      const state = {
        ...structure,
        collations,
        extensions,
        externalExtensions,
        languages,
        namespaces,
      };
      if (statement._tag === "DropExtension") {
        const names = statement.extensions.map((item) => item.name);
        const before = keysBefore();
        const refusal = dropExtensions(state, {
          cascade: statement.cascade === true,
          ...schemaDropper(state, (identity) => collationUsers(identity, declaredSchema())),
          ifExists: statement.ifExists === true,
          names,
        });
        const first = names[0]!;
        if (refusal !== undefined) {
          refused({ name: first }, `DROP EXTENSION ${names.map(writtenName).join(", ")}`, refusal);
          return;
        }
        names.forEach((name) => consult?.(`extension:${name}`));
        names.forEach((name) => forgetExtension(name, position));
        forgetDropped(before, position);
        return;
      }
      const { name } = statement;
      const verb = `ALTER EXTENSION ${writtenName(name)}`;
      const was = keysBefore();
      const moved: (readonly [string, string])[] = [];
      const refusal =
        statement._tag === "AlterExtensionMember"
          ? changeMember(state, statement, (target) => resolveComment(target, commentState()))
          : statement._tag === "AlterExtensionSetSchema"
            ? setExtensionSchema(state, name, statement.schema, undefined, moved)
            : updateExtension(state, name, statement.version?.value);
      if (refusal !== undefined) {
        refused({ name }, verb, refusal);
        return;
      }
      if (statement._tag === "AlterExtensionMember") {
        membersSeen = true;
      }
      if (statement._tag === "AlterExtensionSetSchema") {
        forgetDropped(was, position, moved);
      }
      consult?.(`extension:${name}`);
    };
    /** A dropped extension leaves the document's declarations, unless a later statement creates it. */
    const forgetExtension = (name: string, position: number) => {
      const createdLater = statements
        .slice(position + 1)
        .some(
          (item) =>
            (item._tag === "CreateExtension" ||
              item._tag === "DeclareExternalExtension" ||
              (item._tag === "CreateLanguage" && item.handler === undefined)) &&
            (item.name === name ||
              (item._tag === "CreateExtension" &&
                item.cascade === true &&
                requiredExtensions(item.name).includes(name))),
        );
      if (!createdLater) {
        declaredExtensions.delete(name);
      }
    };
    const extensionIdentity = (extension: DatabaseExtension): TableIdentity => ({
      name: extension.name,
      schema: extensionSchema(extension),
    });
    /** The model of an extension declaration, with its diagnostics at the extension's name. */
    const declaredExtension = (statement: CreateExtension | DeclareExternalExtension) => {
      const extension = extensionModel(statement);
      for (const problem of extensionProblems(extension)) {
        report(extensionIdentity(extension), problem.code, problem.message);
      }
      return extension;
    };
    const createExtension = (statement: CreateExtension) => {
      const extension = declaredExtension(statement);
      const existing = extensions.find((item) => item.name === extension.name);
      // An extension with a fixed schema is installed there only, `pg_catalog` for `plpgsql` and the
      // procedural languages, which no document declares (ADR 0073 Decision 15.3, checked natively).
      const fixed = fixedExtensionSchema(extension.name);
      if (fixed !== undefined) {
        if (existing === undefined && extension.schema !== undefined) {
          refused(extensionIdentity(extension), `CREATE EXTENSION ${extension.name}`, {
            code: "IncompatibleChange",
            reason: `extension "${extension.name}" must be installed in schema "${fixed}"`,
          });
          return;
        }
      } else if (!namespaces.has(extension.schema!)) {
        report(
          extensionIdentity(extension),
          "UndeclaredNamespace",
          statement.schema === undefined && extension.schema === defaultNamespace
            ? noSchemaSelected
            : `Extension ${extension.name} is in schema ${extension.schema}, which no earlier CREATE SCHEMA declares; declare an extension that another tool installs with DECLARE EXTERNAL EXTENSION`,
        );
      }
      if (existing !== undefined && !statement.ifNotExists) {
        report(
          extensionIdentity(extension),
          "DuplicateExtension",
          `CREATE EXTENSION ${writtenName(extension.name)}: extension "${extension.name}" already exists`,
        );
      } else if (existing === undefined) {
        extensions.push(extension);
        if (statement.cascade === true) {
          // The required extensions that are not declared yet, in the same schema.
          for (const required of requiredExtensions(extension.name)) {
            if (![...extensions, ...externalExtensions].some((item) => item.name === required)) {
              consult?.(`extension:${required}`);
              extensions.push({
                name: required,
                ...(fixedExtensionSchema(required) === undefined
                  ? { schema: extensionSchema(extension) }
                  : {}),
              });
            }
          }
        }
      } else if (
        !schemaValueEqual(existing as unknown as SchemaValue, extension as unknown as SchemaValue)
      ) {
        report(
          extensionIdentity(extension),
          "IgnoredIfNotExists",
          `CREATE EXTENSION IF NOT EXISTS ${extension.name} differs from the earlier declaration and would be skipped`,
        );
      }
    };
    const declareExternalTable = (statement: DeclareExternalTable, undone: boolean) => {
      const { problems, table } = externalTableModel(statement);
      for (const problem of problems) {
        report(table.identity, problem.code, problem.message, problem.column);
      }
      externalTables.push(table);
      // The scan of the document skips an undone declaration, which holds until the rollback.
      if (undone) {
        documentTables.push(table);
      }
    };
    const declareExternalFunction = (statement: DeclareExternalFunction) => {
      const { function: fn, problems } = externalFunctionModel(statement);
      for (const problem of problems) {
        report(fn.identity, problem.code, problem.message);
      }
      externalFunctions.push(fn);
      seed.shadowFunction(fn);
    };
    /** The sequences of the serial columns of a table, which must have free derived names. */
    /** `unlogged`: the persistence of the table, which its serial sequences take (ADR 0056 2.9). */
    const addSerialSequences = (
      identity: TableIdentity,
      serials: readonly SerialColumn[],
      unlogged: boolean,
    ) => {
      for (const { column, dataType } of serials) {
        const name = serialSequenceName(identity.name, column);
        const sequenceIdentity = relationIdentity(identity.schema, name);
        const sequenceKey = tableKey(sequenceIdentity);
        consult?.(`relation:${sequenceKey}`);
        if (declaredRelations.has(sequenceKey) || sequences.has(sequenceKey)) {
          report(
            identity,
            "SerialSequenceNameCollision",
            `Serial column ${column} would own sequence ${identity.schema}.${name}, but that name is also another relation or serial column of the schema; PostgreSQL would pick a name that depends on creation order. Declare the sequence explicitly: CREATE SEQUENCE … OWNED BY ${identity.name}.${column} and DEFAULT nextval('…')`,
            column,
          );
          continue;
        }
        sequences.set(sequenceKey, {
          definition: unlogged ? { dataType, unlogged: true } : { dataType },
          identity: sequenceIdentity,
          name,
          owner: { column, table: identity },
        });
      }
    };
    /** Reports each of `names` that PostgreSQL would truncate. */
    const tooLong = (
      identity: TableIdentity,
      label: string,
      names: readonly (string | undefined)[],
    ) => {
      for (const name of names) {
        if (name !== undefined && nameTooLong(name)) {
          report(
            identity,
            "NameTooLong",
            `Name ${JSON.stringify(name)} in ${label} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          );
        }
      }
    };
    /**
     * The tables `INHERITS` or `INHERIT` names, or none after reporting why one cannot be a parent
     * (ADR 0056 Decisions 4.1 and 4.7). `NO INHERIT` takes any relation: PostgreSQL asks whether it
     * is a parent, not what it is.
     */
    const parentTables = (
      identity: TableIdentity,
      verb: string,
      parents: readonly { readonly name: string; readonly schema?: string }[],
      detaching = false,
    ): readonly DatabaseTable[] | undefined => {
      const found: DatabaseTable[] = [];
      for (const written of parents) {
        const parent = relationIdentity(written.schema, written.name);
        const key = tableKey(parent);
        const name = JSON.stringify(parent.name);
        if (!detaching && temporaryOf(temporaries, written.schema, written.name) !== undefined) {
          refused(identity, verb, {
            code: "IncompatibleChange",
            reason: `cannot inherit from temporary relation ${name}`,
          });
          return undefined;
        }
        const table = relations.get(key) ?? externalTable(structure, key);
        if (table === undefined) {
          const refusal = undeclared(structure, key, `${parent.schema}.${parent.name}`);
          refused(
            identity,
            verb,
            refusal.code === "UndeclaredTable"
              ? refusal
              : {
                  code: detaching ? "IncompatibleChange" : "WrongObjectKind",
                  reason: detaching
                    ? `relation ${name} is not a parent of relation ${JSON.stringify(identity.name)}`
                    : verb.startsWith("ALTER")
                      ? `ALTER action INHERIT cannot be performed on relation ${name}`
                      : `inherited relation ${name} is not a table or foreign table`,
                },
          );
          return undefined;
        }
        if (!detaching && isPartitioned(table)) {
          refused(identity, verb, {
            code: "IncompatibleChange",
            reason: `cannot inherit from partitioned table ${name}`,
          });
          return undefined;
        }
        uses.relation(parent);
        found.push(table);
      }
      return found;
    };
    /** The result columns of a query over what the replay holds now, and the temporary tables. */
    const analysed = (
      source: Query,
      parameters?: DatabaseTable,
      positional?: readonly (DataType | undefined)[],
      outer?: OuterRelation | readonly OuterRelation[],
    ) => {
      const schema = modelUserTypes<DatabaseSchema>(declaredSchema());
      return analyseQuery(
        source,
        {
          ...schema,
          externals: {
            ...schema.externals,
            tables: [
              ...new Map(
                [...externalTables, ...structure.externalTables].map((item) => [
                  tableKey(item.identity),
                  item,
                ]),
              ).values(),
            ],
          },
          tables: [
            ...schema.tables,
            ...[...temporaries.values()].map(({ table }) => table),
            ...(parameters === undefined ? [] : [parameters]),
          ],
        },
        positional,
        outer,
      );
    };
    const resultTypes = (source: Query, parameters?: DatabaseTable) =>
      analysed(source, parameters).columns;
    /** Whether a relation of the schema has the name: any relation, constraint index or identity sequence. */
    const relationNameTaken = (schema: string | undefined, name: string) => {
      const key = tableKey(relationIdentity(schema, name));
      return (
        taken(key) ||
        [...relations.values()].some(
          (table) =>
            (table.identity.schema ?? defaultNamespace) === schema &&
            (tableConstraintNames(table).some(
              (item) =>
                (item.kind === "PrimaryKey" || item.kind === "Unique") && item.name === name,
            ) ||
              identitySequences([table]).some((item) => item.name === name)),
        )
      );
    };
    /**
     * What a `LIKE` element copies (ADR 0056 Decision 10.1): the columns of a table, an external
     * table, a temporary table, or the result columns of a view, as `CREATE TABLE … AS` types
     * them. A source that is missing or not a table or view is refused as PostgreSQL refuses it.
     */
    const likeCopy = (
      element: TableLike,
      target: TableIdentity,
      verb: string,
    ): LikeCopy | undefined => {
      const source = relationIdentity(element.source.schema, element.source.name);
      const key = tableKey(source);
      const flags = likeFlags(element.options);
      const found = (
        table: DatabaseTable,
        sourceIndexes: readonly DatabaseIndex[],
        view?: true,
      ): LikeCopy => ({
        checks: flags.constraints ? likeChecks(table, target.name) : [],
        columns: likeColumns(table, flags, target.name),
        flags,
        indexes: flags.indexes ? sourceIndexes : [],
        key,
        source: table,
        ...(view === undefined ? {} : { view }),
      });
      const temporary = temporaryOf(temporaries, element.source.schema, element.source.name);
      if (temporary !== undefined) {
        return found(temporary.table, temporary.table.indexes ?? []);
      }
      const table = relations.get(key) ?? externalTable(structure, key);
      if (table !== undefined) {
        return found(table, tableIndexes.get(key) ?? []);
      }
      const view = views.get(key);
      if (view === undefined) {
        const other =
          holderOfName(structure, source) ??
          (identitySequenceOf(relations.values(), key) === undefined
            ? undefined
            : "an identity sequence");
        const written =
          element.source.schema === undefined
            ? element.source.name
            : `${element.source.schema}.${element.source.name}`;
        refused(
          target,
          verb,
          other === undefined
            ? {
                code: "UndeclaredTable",
                missing: key,
                reason: `relation ${JSON.stringify(written)} does not exist`,
              }
            : {
                code: "WrongObjectKind",
                reason: `relation ${JSON.stringify(element.source.name)} is invalid in LIKE clause`,
              },
        );
        return undefined;
      }
      const result = resultTypes(view.query as unknown as Query);
      const untyped = result?.find((item) => item.type === "untyped");
      if (result === undefined || untyped !== undefined) {
        report(
          target,
          NotModelledYet,
          `${verb} LIKE ${element.source.name}: the columns of the view are not known to UncutSQL; this is not supported yet`,
        );
        return undefined;
      }
      const written = view.columns ?? [];
      const columns = result.map(({ name, type }, at) => ({
        constraints: [],
        dataType: type as DataType,
        key: written[at] ?? name,
        name: written[at] ?? name,
      }));
      return found(
        { columns, constraints: [], identity: source, name: source.name, options: {} },
        isMaterialized(view) ? (tableIndexes.get(key) ?? []) : [],
        true,
      );
    };
    /** The comments a `LIKE … INCLUDING COMMENTS` copies: those of the objects it copied, as they are now. */
    const copyComments = (target: TableIdentity, likes: readonly LikeResult[]) => {
      const key = tableKey(target);
      const copyTo = (from: readonly string[], to: readonly string[]) => {
        const text = comments.get(slotOf(...from));
        if (text !== undefined) {
          comments.set(slotOf(...to), text);
        }
      };
      for (const { copy, indexes: named } of likes) {
        if (!copy.flags.comments) {
          continue;
        }
        for (const column of copy.columns) {
          copyTo(
            [copy.view === true ? "viewColumn" : "column", copy.key, column.name],
            ["column", key, column.name],
          );
        }
        for (const item of namedConstraints(copy.source)) {
          if (item.kind === "Check" && copy.flags.constraints) {
            copyTo(["constraint", copy.key, item.name], ["constraint", key, item.name]);
          }
        }
        for (const { from, index } of named) {
          copyTo(
            ["index", tableKey(relationIdentity(copy.source.identity.schema, from))],
            ["index", tableKey(relationIdentity(target.schema, index.name))],
          );
        }
      }
    };
    /** The hooks of a table's model: the replay's checks on the table `identity`, and what `LIKE` needs. */
    const tableHooks = (
      identity: TableIdentity,
      like: Pick<TableHooks, "inheritedColumn" | "like" | "taken"> = {},
    ): TableHooks => ({
      calls: (position, place, node, column, over) =>
        calls(identity, position, place, node, column, over),
      classes: classScope,
      collation: collateProblem,
      excludeProblems: excludeProblemsOf,
      indexLike,
      resolveDefault: (model, column) => resolveDefault(identity, model, column),
      scan: (place, node, column) => scan(identity, place, node, column),
      temporalKeyProblems: temporalKeyProblemsOf,
      ...like,
    });
    /**
     * The composite type a typed table or `ALTER TABLE … OF` names, or none after reporting why
     * PostgreSQL refuses it (`typenameType`, then `check_of_type`).
     */
    const ofCompositeType = (
      identity: TableIdentity,
      written: { readonly name: string; readonly schema?: string },
      verb: string,
    ):
      | { readonly attributes: readonly TypeAttribute[]; readonly key: TableIdentity }
      | undefined => {
      const typeIdentity = relationIdentity(written.schema, written.name);
      const typeKey = tableKey(typeIdentity);
      const found = types.get(typeKey);
      const name = JSON.stringify(typeIdentity.name);
      if (found?.kind === "composite") {
        return { attributes: attributesOf(found), key: typeIdentity };
      }
      if (found !== undefined) {
        report(identity, "UndeclaredType", `${verb}: type ${name} is only a shell`);
      } else if (relations.has(typeKey) || views.has(typeKey)) {
        // PostgreSQL 18 (checked natively): a relation's row type is no stand-alone composite type.
        report(
          identity,
          "WrongObjectKind",
          `${verb}: type ${typeIdentity.name} is the row type of another table`,
        );
      } else if (enums.has(typeKey) || enumTypes.external.has(typeKey)) {
        report(
          identity,
          "WrongObjectKind",
          `${verb}: type ${typeIdentity.name} is not a composite type`,
        );
      } else {
        report(identity, "UndeclaredType", `${verb}: type ${name} does not exist`);
      }
      return undefined;
    };
    /**
     * The statement of a typed table with its columns taken from the type, and the option that
     * records the type; none after the report when the type is refused.
     */
    const typedTable = (
      statement: CreateTable,
      identity: TableIdentity,
      label: string,
    ):
      | {
          readonly option: Readonly<Record<string, SchemaValue>>;
          readonly statement: CreateTable;
        }
      | undefined => {
      if (statement.ofType === undefined) {
        return { option: {}, statement };
      }
      const verb = `CREATE TABLE ${label}`;
      const type = ofCompositeType(identity, statement.ofType, verb);
      if (type === undefined) {
        return undefined;
      }
      const { problems, statement: plain } = typedDefinition(
        statement,
        `table ${label}`,
        type.attributes,
      );
      for (const problem of problems) {
        report(identity, problem.code, problem.message, problem.column);
      }
      return { option: ofTypeEntry(type.key), statement: plain };
    };
    /**
     * The options of a new table: its properties and, when it is partitioned, its key, after the
     * checks of PostgreSQL on both (ADR 0056 Decisions 5.1 and 5.9). A refusal is reported and gives
     * `undefined`.
     */
    const newTableOptions = (
      statement: CreateTable,
      identity: TableIdentity,
      label: string,
      table: DatabaseTable,
      copied: readonly DatabaseIndex[],
    ): DatabaseTable["options"] | undefined => {
      const refuse = (reason: string, code = "IncompatibleChange", column?: string) => {
        report(identity, code, `CREATE TABLE ${label}: ${reason}`, column);
        return undefined;
      };
      const { partitionBy } = statement;
      if (partitionBy !== undefined && statement.inherits !== undefined) {
        return refuse("cannot create partitioned table as inheritance child");
      }
      const wanted =
        partitionBy === undefined ? { properties: statement } : partitionedProperties(statement);
      if ("refusal" in wanted) {
        return refuse(wanted.refusal.reason, wanted.refusal.code);
      }
      const methodProblem = tableMethodRefusal(wanted.properties.using);
      if (methodProblem !== undefined) {
        return refuse(methodProblem.message, methodProblem.code);
      }
      const properties = tableOptionsOf(wanted.properties);
      if ("refusal" in properties) {
        return refuse(properties.refusal);
      }
      if (partitionBy === undefined) {
        return properties.options;
      }
      const key = partitionKeyModel(
        partitionBy,
        table,
        (expression) =>
          calls(
            identity,
            "partition key",
            `the partition key of table ${label}`,
            expression,
            undefined,
            () => table,
          ),
        classScope(),
      );
      if ("problem" in key) {
        return refuse(key.problem.reason, key.problem.code, key.problem.column);
      }
      const options = { ...properties.options, [partitionByOption]: key.value };
      const refused =
        noInheritProblem({ ...table, options }) ??
        keyedConstraintProblem({ ...table, options }, copied);
      return refused === undefined ? options : refuse(refused.reason, refused.code, refused.column);
    };
    /**
     * The partitioned parent `PARTITION OF` names, or none after reporting why it cannot be one:
     * it must exist, be partitioned and be as temporary as the partition (ADR 0056 Decisions 5.2
     * and 5.10, checked natively).
     */
    const partitionParent = (
      identity: TableIdentity,
      verb: string,
      written: { readonly name: string; readonly schema?: string },
      temporary: boolean,
    ): { readonly name: ParentName; readonly table: DatabaseTable } | undefined => {
      const parent = relationIdentity(written.schema, written.name);
      const key = tableKey(parent);
      const name = JSON.stringify(parent.name);
      const kept = temporaryOf(temporaries, written.schema, written.name);
      const stored = kept?.table ?? relations.get(key) ?? externalTable(structure, key);
      if (stored === undefined) {
        const refusal = undeclared(structure, key, `${parent.schema}.${parent.name}`);
        refused(
          identity,
          verb,
          refusal.code === "UndeclaredTable"
            ? refusal
            : {
                code: "WrongObjectKind",
                reason: `inherited relation ${name} is not a table or foreign table`,
              },
        );
        return undefined;
      }
      if (temporary !== (kept !== undefined)) {
        refused(identity, verb, {
          code: "IncompatibleChange",
          reason: temporary
            ? `cannot create a temporary relation as partition of permanent relation ${name}`
            : `cannot create a permanent relation as partition of temporary relation ${name}`,
        });
        return undefined;
      }
      if (!isPartitioned(stored)) {
        refused(identity, verb, { code: "WrongObjectKind", reason: `${name} is not partitioned` });
        return undefined;
      }
      if (!temporary) {
        uses.relation(parent);
      }
      return {
        name: { name: parent.name, schema: temporary ? temporarySchema : parent.schema! },
        table: stored,
      };
    };
    /**
     * `table`, a new partition, with its bound checked against `siblings` and its columns and
     * constraints merged with the parent's, or none after reporting why PostgreSQL refuses it.
     */
    const partitionedFrom = (
      identity: TableIdentity,
      verb: string,
      partitionOf: NonNullable<CreateTable["partitionOf"]>,
      table: DatabaseTable,
      parent: { readonly name: ParentName; readonly table: DatabaseTable },
      siblings: readonly Sibling[],
    ): DatabaseTable | undefined => {
      const bound = partitionBoundModel(
        parent.table,
        partitionOf.bound,
        identity.name,
        siblings,
        (expression) =>
          calls(identity, "partition bound", `a partition bound of ${identity.name}`, expression),
      );
      if ("problem" in bound) {
        report(
          identity,
          bound.problem.code,
          `${verb}: ${bound.problem.reason}`,
          bound.problem.column,
        );
        return undefined;
      }
      const merged = mergedWithPartitionParent(table, parent.table, {
        bound: bound.value,
        parent: parent.name,
      });
      if ("problem" in merged) {
        refused(identity, verb, merged.problem);
        return undefined;
      }
      return merged.table;
    };
    /** The hook that gives a partition's elements the columns of its parent. */
    const parentColumns = (
      parent: { readonly table: DatabaseTable } | undefined,
    ): Pick<TableHooks, "inheritedColumn"> =>
      parent === undefined
        ? {}
        : {
            inheritedColumn: (name) => parent.table.columns.find((column) => column.name === name),
          };
    /** The `postgresql:partitionOf` entry of a merged partition, to put in its options. */
    const partitionOfEntry = (table: DatabaseTable) =>
      table.options?.[partitionOfOption] === undefined
        ? {}
        : { [partitionOfOption]: table.options[partitionOfOption] };
    const createTable = (written: CreateTable, foreign?: CreateForeignTable) => {
      const identity = relationIdentity(written.schema, written.name);
      const head = foreign === undefined ? "CREATE TABLE" : "CREATE FOREIGN TABLE";
      const typed = typedTable(written, identity, `${identity.schema}.${identity.name}`);
      if (typed === undefined) {
        return;
      }
      // PostgreSQL skips `IF NOT EXISTS` over an existing relation before it reads the elements.
      if (foreign !== undefined && !(written.ifNotExists && relations.has(tableKey(identity)))) {
        const reason = foreignElementRefusal(written.elements);
        if (reason !== undefined) {
          refused(identity, `${head} ${identity.schema}.${identity.name}`, {
            code: "IncompatibleChange",
            reason,
          });
          return;
        }
        for (const element of written.elements) {
          if (element._tag === "ColumnDefinition" && element.options !== undefined) {
            const applied = applyOptions([], element.options);
            if ("problem" in applied) {
              report(
                identity,
                applied.problem.code,
                `${head} ${identity.schema}.${identity.name}: ${applied.problem.message}`,
                element.name,
              );
              return;
            }
          }
        }
      }
      const { statement } = typed;
      const { partitionOf } = statement;
      const parent =
        partitionOf === undefined
          ? undefined
          : partitionParent(
              identity,
              `${head} ${identity.schema}.${identity.name}`,
              partitionOf.parent,
              false,
            );
      if (partitionOf !== undefined && parent === undefined) {
        return;
      }
      const modelled = tableModel(
        statement,
        identity,
        (code, message, column) => report(identity, code, message, column),
        tableHooks(identity, {
          ...parentColumns(parent),
          ...(foreign === undefined ? { indexTablespace } : {}),
          like: (element) =>
            likeCopy(element, identity, `${head} ${identity.schema}.${identity.name}`),
          taken: (name) => relationNameTaken(identity.schema, name),
        }),
      );
      const { serials } = modelled;
      let { table } = modelled;
      uses.foreignKeys(table);
      if (!namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          missingSchema(
            statement.schema,
            identity.schema,
            `Table ${identity.schema}.${identity.name}`,
          ),
        );
      }
      if (statement.onCommit !== undefined) {
        report(
          identity,
          "InvalidTemporaryTable",
          `${head} ${identity.schema}.${identity.name}: ON COMMIT can only be used on temporary tables`,
        );
        return;
      }
      if (partitionOf !== undefined && parent !== undefined) {
        // The partition has the columns of its parent, which its own key and constraints read.
        // IF NOT EXISTS leaves an existing table alone: its bound is not checked against itself.
        const placed = partitionedFrom(
          identity,
          `${head} ${identity.schema}.${identity.name}`,
          partitionOf,
          table,
          parent,
          taken(tableKey(identity)) ? [] : siblingsOf(relations.values(), parent.name),
        );
        if (placed === undefined) {
          return;
        }
        table = placed;
      }
      // The indexes a `LIKE` copies are not built on a foreign table, which PostgreSQL leaves out.
      const copiedIndexes =
        foreign === undefined
          ? modelled.likes.flatMap((item) => item.indexes.map(({ index }) => index))
          : [];
      const options = newTableOptions(
        statement,
        identity,
        `${identity.schema}.${identity.name}`,
        table,
        copiedIndexes,
      );
      if (options === undefined) {
        return;
      }
      let foreignEntries: Readonly<Record<string, SchemaValue>> = {};
      if (foreign !== undefined) {
        foreignEntries = foreignTableOptions(foreign.server, foreign.options ?? []);
        if (!taken(tableKey(identity))) {
          const verb = `${head} ${identity.schema}.${identity.name}`;
          if (!serverKnown(foreign.server)) {
            report(
              identity,
              "UndeclaredServer",
              `${verb}: server "${foreign.server}" does not exist`,
            );
            return;
          }
          if (isExternalForeignData(externalForeignData, "server", foreign.server)) {
            uses.foreignData("server", foreign.server);
          }
          if (optionsAfter([], foreign.options ?? [], identity, verb) === undefined) {
            return;
          }
        }
      }
      table = {
        ...table,
        options: {
          ...options,
          ...(foreign === undefined
            ? inheritedTablespace(statement.tablespace, parent?.table)
            : {}),
          ...partitionOfEntry(table),
          ...typed.option,
          ...foreignEntries,
        },
      };
      if (statement.inherits !== undefined) {
        const verb = `${head} ${identity.schema}.${identity.name}`;
        const parents = parentTables(identity, verb, statement.inherits);
        if (parents === undefined) {
          return;
        }
        const repeated = parents.find((item, at) => parents.indexOf(item) !== at);
        if (repeated !== undefined) {
          refused(identity, verb, {
            code: "IncompatibleChange",
            reason: `relation ${JSON.stringify(repeated.name)} would be inherited from more than once`,
          });
          return;
        }
        const merged = mergedWithParents(table, parents);
        if ("problem" in merged) {
          refused(identity, verb, merged.problem);
          return;
        }
        table = merged.table;
      }
      const key = tableKey(identity);
      const existing = relations.get(key);
      if (!taken(key)) {
        const collision = identityNameProblem(
          structure,
          table,
          table.columns.map((column) => column.name),
        );
        if (collision !== undefined) {
          report(
            identity,
            collision.code,
            `${head} ${identity.schema}.${identity.name}: ${collision.reason}`,
            collision.column,
          );
        }
        if (parent === undefined) {
          relations.set(key, table);
        } else {
          // The partition gets an index and a key clone for each one of its parent.
          const parentKey = tableKey(parent.name);
          // The foreign keys of the parent are cloned first: a constraint of the partition with the
          // name of one fails (PostgreSQL 18, checked natively).
          const clash = foreignKeyNameClash(relations, parentKey, table);
          if (clash !== undefined) {
            report(
              identity,
              "DuplicateConstraintName",
              `${head} ${identity.schema}.${identity.name}: constraint ${JSON.stringify(clash)} for relation ${JSON.stringify(identity.name)} already exists`,
            );
            return;
          }
          if (foreign !== undefined) {
            const problem = foreignPartitionRefusal(structure, parentKey);
            if (problem !== undefined) {
              refused(identity, `${head} ${identity.schema}.${identity.name}`, problem);
              return;
            }
          }
          const failure = inheritIndexesAndKeys(structure, parentKey, key, () =>
            relations.set(key, table),
          );
          if (failure !== undefined) {
            refused(identity, `${head} ${identity.schema}.${identity.name}`, failure);
            return;
          }
          const plan = triggerClonePlan(
            structure,
            parentKey,
            rowTriggersOf(structure, parentKey),
            key,
          );
          if ("clones" in plan) {
            addTriggerClones(structure, plan.clones);
          }
        }
        addSerialSequences(identity, serials, statement.unlogged === true);
        const copied = copiedIndexes;
        if (copied.length > 0) {
          tableIndexes.set(key, copied);
          for (const index of copied) {
            indexes.set(tableKey(relationIdentity(identity.schema, index.name)), {
              index,
              table: key,
            });
          }
        }
        copyComments(identity, modelled.likes);
        // INCLUDING STATISTICS copies each source's statistics objects, after the table (ADR 0061 14.3).
        for (const { copy } of modelled.likes) {
          if (copy.flags.statistics && foreign === undefined) {
            const copies = likeStatistics(
              [...statistics.values()].filter((item) => tableKey(item.target) === copy.key),
              identity,
              (name) => statistics.has(tableKey({ name, schema: identity.schema! })),
            );
            for (const item of copies) {
              statistics.set(tableKey(item.identity), item);
            }
          }
        }
      } else if (
        !statement.ifNotExists ||
        existing === undefined ||
        !sameDeclaration(disowned(existing), disowned(table))
      ) {
        // IF NOT EXISTS has no model meaning: a different definition would be silently skipped.
        report(
          identity,
          statement.ifNotExists ? "IgnoredIfNotExists" : "RelationNameCollision",
          statement.ifNotExists
            ? `${head} IF NOT EXISTS ${identity.schema}.${identity.name} differs from the existing relation and would be skipped`
            : `Relation ${identity.schema}.${identity.name} is declared twice in its schema`,
        );
      }
    };
    /** `CREATE FOREIGN TABLE`: the table paths with a server and its options (ADR 0073 Decision 9.1). */
    const createForeignTable = (written: CreateForeignTable) => {
      createTable(
        {
          _tag: "CreateTable",
          elements: written.elements,
          ifNotExists: written.ifNotExists,
          ...(written.inherits === undefined ? {} : { inherits: written.inherits }),
          name: written.name,
          ...(written.partitionOf === undefined ? {} : { partitionOf: written.partitionOf }),
          ...(written.schema === undefined ? {} : { schema: written.schema }),
        },
        written,
      );
    };
    /** The typed output columns of a view, or `undefined` when its query is not understood. */
    const viewOutput = (view: DatabaseView): readonly ViewColumn[] | undefined =>
      analysed(view.query as unknown as Query).columns?.map((item, at) => ({
        name: view.columns?.[at] ?? item.name,
        type: item.type,
      }));
    const createIndex = (written: CreateIndex) => {
      const target = relationIdentity(written.schema, written.table);
      // An unnamed index gets the name PostgreSQL derives from the relations that exist now
      // (ADR 0056 Decision 10.2): any relation of the schema, constraint indexes and sequences too.
      const inSchema = (name: string) => relationNameTaken(target.schema, name);
      const statement = {
        ...written,
        name:
          written.name ?? derivedIndexName(written.table, written.terms, written.include, inSchema),
      };
      // The index lives in its table's schema; PostgreSQL forbids qualifying its name.
      const identity = relationIdentity(target.schema, statement.name);
      for (const name of [statement.schema, statement.table, statement.name]) {
        if (name !== undefined && nameTooLong(name)) {
          report(
            identity,
            "NameTooLong",
            `Name ${JSON.stringify(name)} in index ${identity.schema}.${identity.name} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          );
        }
      }
      scan(identity, "an index", statement);
      const owner = tableKey(target);
      const ownerView = views.get(owner);
      // The indexes of a materialized view are modelled as those of a table (ADR 0061 Decision
      // 5.2); its terms resolve against its output columns, typed as `CREATE TABLE … AS` types them.
      const viewOwner =
        ownerView !== undefined && isMaterialized(ownerView)
          ? { output: viewOutput(ownerView), view: ownerView }
          : undefined;
      if (viewOwner?.output === undefined && viewOwner !== undefined) {
        report(
          identity,
          NotModelledYet,
          `Index ${identity.schema}.${identity.name} is on materialized view ${target.schema}.${target.name}, whose columns are not known to UncutSQL; this is not supported yet`,
        );
        return;
      }
      const viewTable: DatabaseTable | undefined =
        viewOwner?.output === undefined
          ? undefined
          : {
              columns: viewOwner.output.map(({ name, type }) => ({
                constraints: [],
                dataType: type as DataType,
                key: name,
                name,
              })),
              constraints: [],
              identity: viewOwner.view.identity,
              name: viewOwner.view.name,
              options: {},
            };
      const ownerTable = () => relations.get(owner) ?? viewTable;
      if (ownerTable() === undefined) {
        report(
          identity,
          "UndeclaredTable",
          `Index ${identity.schema}.${identity.name} is on table ${target.schema}.${target.name}, which no earlier CREATE TABLE declares`,
          undefined,
          { table: target },
        );
        return;
      }
      if (isForeignTable(relations.get(owner))) {
        // `DefineIndex`: no index on a foreign table, whatever the index (PostgreSQL 18.7).
        report(
          identity,
          "WrongObjectKind",
          `CREATE INDEX ${identity.schema}.${identity.name}: cannot create index on relation ${JSON.stringify(target.name)}. This operation is not supported for foreign tables.`,
        );
        return;
      }
      if (written.concurrently === true && isPartitioned(relations.get(owner))) {
        // PostgreSQL refuses it also with ONLY (checked natively).
        report(
          identity,
          "IncompatibleChange",
          `CREATE INDEX ${identity.schema}.${identity.name}: cannot create index on partitioned table ${JSON.stringify(target.name)} concurrently`,
        );
        return;
      }
      const undeclared = undeclaredIndexColumns(
        statement,
        target,
        ownerTable()!.columns.map((column) => column.name),
      );
      for (const column of undeclared) {
        report(
          identity,
          "UndeclaredColumn",
          `Index ${identity.schema}.${identity.name} reads column ${column}, which table ${target.schema}.${target.name} does not declare`,
          column,
          { table: target },
        );
      }
      if (undeclared.length) {
        return;
      }
      const methodProblem = indexMethodProblems(statement.method)[0];
      if (methodProblem !== undefined) {
        report(
          identity,
          methodProblem.code,
          `CREATE INDEX ${identity.schema}.${identity.name}: ${methodProblem.message}`,
        );
        return;
      }
      const like = indexLike(statement.method) as Parameters<typeof methodViolations>[2];
      const refusedParameters = indexParameterRefusal(statement, like);
      if (refusedParameters !== undefined) {
        report(
          identity,
          "IncompatibleChange",
          `CREATE INDEX ${identity.schema}.${identity.name}: ${refusedParameters}`,
        );
        return;
      }
      const resolved: NamedCreateIndex = {
        ...statement,
        terms: statement.terms.map((term) => ({
          ...term,
          expression: calls(
            identity,
            "index expression",
            `index ${identity.schema}.${identity.name}`,
            term.expression,
            undefined,
            ownerTable,
          ),
        })),
        ...(statement.where === undefined
          ? {}
          : {
              where: calls(
                identity,
                "index predicate",
                `the predicate of index ${identity.schema}.${identity.name}`,
                statement.where,
                undefined,
                ownerTable,
              ),
            }),
      };
      const columns = ownerTable()!.columns;
      const columnTypes = (name: string) => {
        const type = columns.find((column) => column.name === name)?.dataType as unknown as
          | DataType
          | "untyped"
          | undefined;
        return type === "untyped" ? undefined : type;
      };
      for (const term of statement.terms) {
        const column = termColumn(term.expression);
        const problem = collateProblem(
          term,
          column === undefined ? null : (columnTypes(column) ?? null),
        );
        if (problem !== undefined) {
          report(
            identity,
            problem.code,
            `Index ${identity.schema}.${identity.name}: ${problem.message}`,
            column,
          );
        }
      }
      for (const problem of declaredMethodClassProblems(
        statement,
        columnTypes,
        accessMethodScope(),
      )) {
        report(
          identity,
          "UndeclaredOperatorClass",
          `Index ${identity.schema}.${identity.name}: ${problem.message}`,
          problem.column,
        );
      }
      for (const violation of methodViolations(statement, columnTypes, like, classScope())) {
        report(
          identity,
          "UnsupportedIndexMethodOption",
          `Index ${identity.schema}.${identity.name}: ${violation}`,
        );
      }
      for (const problem of indexExtensionProblems(
        statement,
        extensionScope,
        columnTypes,
        classScope(),
      )) {
        report(identity, problem.code, problem.message, problem.column);
      }
      const index = indexModel(resolved, columnTypes, like, classScope());
      // A term on a column the typing helper leaves untyped cannot be checked (ADR 0061 Decision 3.6).
      const untypedRead = viewOwner?.output?.find(
        (column) => column.type === "untyped" && indexUsesColumn(index, column.name),
      );
      if (untypedRead !== undefined) {
        report(
          identity,
          NotModelledYet,
          `Index ${identity.schema}.${identity.name} reads column ${untypedRead.name} of materialized view ${target.schema}.${target.name}, which has a type UncutSQL cannot infer; this is not supported yet`,
          untypedRead.name,
        );
        return;
      }
      const key = tableKey(identity);
      const existing = indexes.get(key);
      if (!taken(key)) {
        const place = () => {
          indexes.set(key, { index, table: owner });
          tableIndexes.set(owner, [...(tableIndexes.get(owner) ?? []), index]);
        };
        if (viewTable !== undefined) {
          place();
          return;
        }
        // On a partitioned table, every partition gets an index attached to this one, unless ONLY.
        const failure = cloneIndexToPartitions(
          structure,
          owner,
          index,
          written.only === true,
          place,
        );
        if (failure !== undefined) {
          refused(identity, `CREATE INDEX ${identity.schema}.${identity.name}`, failure);
        }
      } else if (
        !statement.ifNotExists ||
        existing === undefined ||
        existing.table !== owner ||
        !sameDeclaration(existing.index, index)
      ) {
        // IF NOT EXISTS has no model meaning: a different definition would be silently skipped.
        report(
          identity,
          statement.ifNotExists ? "IgnoredIfNotExists" : "RelationNameCollision",
          statement.ifNotExists
            ? `CREATE INDEX IF NOT EXISTS ${identity.schema}.${identity.name} differs from the existing relation and would be skipped`
            : `Relation ${identity.schema}.${identity.name} is declared twice in its schema`,
        );
      }
    };
    const createView = (written: CreateView) => {
      const statement = storedView(written);
      const plainIdentity = relationIdentity(statement.schema, statement.name);
      const label = `view ${plainIdentity.schema}.${plainIdentity.name}`;
      tooLong(plainIdentity, label, [statement.schema, statement.name, ...(written.columns ?? [])]);
      const explicit = written.temporary === true || statement.schema === temporarySchema;
      if (!explicit && !namespaces.has(plainIdentity.schema!)) {
        report(
          plainIdentity,
          "UndeclaredNamespace",
          missingSchema(
            statement.schema,
            plainIdentity.schema,
            `View ${plainIdentity.schema}.${plainIdentity.name}`,
          ),
        );
      }
      const reported = diagnostics.length;
      const query = calls(plainIdentity, "view", label, statement.query);
      // The columns are typed as `CREATE TABLE … AS` types them (ADR 0057 Decision 2.4).
      const verb = `CREATE ${statement.materialized === true ? "MATERIALIZED VIEW" : "VIEW"} ${plainIdentity.schema}.${plainIdentity.name}`;
      if (
        written.recursive === true &&
        written.columns !== undefined &&
        written.columns.length > (resultCount(written.query) ?? written.columns.length)
      ) {
        report(
          plainIdentity,
          "IncompatibleChange",
          `${verb}: WITH query "${written.name}" has ${resultCount(written.query)} columns available but ${written.columns.length} columns specified`,
        );
        return;
      }
      const analysis = analysed(query);
      for (const found of analysis.problems) {
        report(plainIdentity, found.code, `${verb} ${found.message}`);
      }
      if (analysis.problems.length > 0) {
        return;
      }
      const listed = statement.columns ?? [];
      // A view may read a relation that a later statement declares: its columns are not typed yet.
      const readsKnown = (read: ReturnType<typeof queryRelations>, seen: Set<string>): boolean =>
        read.every((relation) => {
          const at = tableKey(relation);
          const view = views.get(at);
          if (view !== undefined) {
            // A view that reads a missing relation has columns that are not typed.
            return seen.has(at) || (seen.add(at), readsKnown(queryRelations(view.query), seen));
          }
          return (
            relations.has(at) ||
            externalTable(structure, at) !== undefined ||
            temporaryOf(temporaries, relation.schema, relation.name) !== undefined
          );
        });
      const known = readsKnown(queryRelations(resolveQuery(query)), new Set());
      const qualifiedQuery = qualified(query, temporaries);
      // A view that reads a temporary relation is temporary (ADR 0061 Decision 3.3).
      const temporary =
        explicit ||
        queryRelations(resolveQuery(qualifiedQuery)).some(
          (relation) => relation.schema === temporarySchema,
        );
      const identity: TableIdentity = temporary
        ? { name: statement.name, schema: temporarySchema }
        : plainIdentity;
      // What the statement already refuses is reported once, not again as an untyped column.
      const refusals = resolveDataStatement(structure, temporaries, {
        _tag: "QueryStatement",
        query: qualifiedQuery,
      }).refusals;
      const untyped =
        known && diagnostics.length === reported && refusals.length === 0
          ? (analysis.columns?.findIndex((item) => item.type === "untyped") ?? -1)
          : -1;
      if (untyped >= 0) {
        const name = analysis.columns![untyped]!.name;
        report(
          plainIdentity,
          NotModelledYet,
          `${verb} column ${name} has a type UncutSQL cannot infer (add a cast, such as ${name}::text); this is not supported yet`,
          listed[untyped] ?? name,
        );
        return;
      }
      if (temporary && statement.materialized === true) {
        report(
          plainIdentity,
          "IncompatibleChange",
          `${verb}: materialized views must not use temporary tables or views`,
        );
        return;
      }
      if (temporary && statement.schema !== undefined && statement.schema !== temporarySchema) {
        report(
          plainIdentity,
          "IncompatibleChange",
          `${verb}: cannot create temporary relation in non-temporary schema`,
        );
        return;
      }
      const parameters = statement.materialized === true ? {} : viewOptionsOf(statement);
      if ("refusal" in parameters) {
        report(plainIdentity, "IncompatibleChange", `${verb}: ${parameters.refusal}`);
        return;
      }
      // A materialized view keeps the table properties of its `USING`, `WITH` and `TABLESPACE`.
      const viewMethodProblem =
        statement.materialized === true ? tableMethodRefusal(statement.using) : undefined;
      if (viewMethodProblem !== undefined) {
        report(plainIdentity, viewMethodProblem.code, `${verb}: ${viewMethodProblem.message}`);
        return;
      }
      const materializedProperties =
        statement.materialized === true ? materializedOptionsOf(statement) : { options: {} };
      if ("refusal" in materializedProperties) {
        report(plainIdentity, "IncompatibleChange", `${verb}: ${materializedProperties.refusal}`);
        return;
      }
      if (parameters.checkOption !== undefined) {
        const detail = checkOptionRefusal(
          structure,
          columnsOf(structure),
          (schema, name) => (schema === temporarySchema ? temporaries.get(name)?.table : undefined),
          statement.columns,
          resolveQuery(qualifiedQuery),
        );
        if (detail !== undefined) {
          report(
            plainIdentity,
            "IncompatibleChange",
            `${verb}: WITH CHECK OPTION is supported only on automatically updatable views (${detail})`,
          );
          return;
        }
      }
      const modelled = viewModel({ ...statement, query }, identity, parameters);
      const view: DatabaseView =
        Object.keys(materializedProperties.options).length === 0
          ? modelled
          : {
              ...modelled,
              options: { ...modelled.options, ...materializedProperties.options },
            };
      const named: readonly ViewColumn[] | undefined = analysis.columns?.map((item, at) => ({
        name: listed[at] ?? item.name,
        type: item.type,
      }));
      const key = tableKey(identity);
      const previousTemporary = temporary ? temporaries.get(identity.name) : undefined;
      const previousView = temporary ? undefined : views.get(key);
      const exists = temporary ? previousTemporary !== undefined : taken(key);
      const replaced = temporary
        ? previousTemporary?.view === true
          ? previousTemporary
          : undefined
        : previousView !== undefined && !isMaterialized(previousView)
          ? previousView
          : undefined;
      if (exists && written.orReplace === true) {
        const name = `${plainIdentity.schema}.${plainIdentity.name}`;
        if (replaced === undefined) {
          report(
            plainIdentity,
            "WrongObjectKind",
            `CREATE OR REPLACE VIEW ${name}: "${identity.name}" is not a view`,
          );
          return;
        }
        const before: readonly ViewColumn[] =
          "table" in replaced
            ? replaced.table.columns.map((item) => ({
                name: item.name,
                type: item.dataType as DataType,
              }))
            : (analysed(replaced.query as unknown as Query).columns ?? []).map((item, at) => ({
                name: replaced.columns?.[at] ?? item.name,
                type: item.type,
              }));
        const refusal = named === undefined ? undefined : replaceViewRefusal(before, named);
        if (refusal !== undefined) {
          report(plainIdentity, "IncompatibleChange", `CREATE OR REPLACE VIEW ${name}: ${refusal}`);
          return;
        }
        scan(identity, "a view", statement);
        queryRelations(view.query).forEach((relation) => uses.relation(relation));
        if ("table" in replaced) {
          temporaries.set(identity.name, temporaryViewEntry(identity, named));
        } else {
          // The options other than the replaced ones, the owner among them, stay.
          const options = {
            ...Object.fromEntries(
              Object.entries(replaced.options ?? {}).filter(([at]) => !viewOptionKeys.has(at)),
            ),
            ...view.options,
          };
          views.set(key, {
            ...view,
            ...(replaced.columnComments === undefined
              ? {}
              : { columnComments: replaced.columnComments }),
            ...(replaced.comment === undefined ? {} : { comment: replaced.comment }),
            ...(Object.keys(options).length === 0 ? {} : { options }),
          });
        }
        return;
      }
      scan(identity, "a view", statement);
      queryRelations(view.query).forEach((relation) => uses.relation(relation));
      if (exists) {
        if (
          statement.ifNotExists !== true ||
          previousView === undefined ||
          !sameDeclaration(declarationOf(previousView), view)
        ) {
          // IF NOT EXISTS has no model meaning: a different definition would be silently skipped.
          report(
            identity,
            statement.ifNotExists === true ? "IgnoredIfNotExists" : "RelationNameCollision",
            statement.ifNotExists === true
              ? `CREATE MATERIALIZED VIEW IF NOT EXISTS ${identity.schema}.${identity.name} differs from the existing relation and would be skipped`
              : `Relation ${identity.schema}.${identity.name} is declared twice in its schema`,
          );
        }
        return;
      }
      if (temporary) {
        temporaries.set(identity.name, temporaryViewEntry(identity, named));
      } else {
        // The query of a materialized view with data runs (ADR 0061 Decision 5.3).
        if (
          isMaterialized(view) &&
          statement.withData !== false &&
          readUnpopulated(view.query, plainIdentity, verb)
        ) {
          return;
        }
        views.set(key, view);
        if (isMaterialized(view) && statement.withData === false) {
          unpopulated.add(key);
        } else {
          unpopulated.delete(key);
        }
      }
    };
    /** A temporary view as the `pg_temp` name space holds it: its output columns, typed. */
    const temporaryViewEntry = (
      identity: TableIdentity,
      columns: readonly ViewColumn[] | undefined,
    ): TemporaryTable => ({
      table: {
        columns: (columns ?? []).map(({ name, type }) => ({
          constraints: [],
          dataType: type as DataType,
          key: name,
          name,
        })),
        constraints: [],
        identity,
        name: identity.name,
        options: {},
      },
      view: true,
    });
    // The missing objects that a failed statement names: nothing more is reported on them
    // (ADR 0036 Decision 3).
    const failed = new Set<string>(from?.failed);
    /** The partitions the statement attached: their equal foreign keys become clones. */
    const adopting = new Set<string>(from?.adopting);
    const refused = (identity: TableIdentity, verb: string, refusal: Refusal) => {
      if (refusal.missing !== undefined && failed.has(refusal.missing)) {
        return;
      }
      if (refusal.missing !== undefined) {
        failed.add(refusal.missing);
      }
      report(identity, refusal.code, `${verb}: ${refusal.reason}`, refusal.column, refusal.object);
    };
    /** The table an `ALTER TABLE` names, after reporting why it names none. */
    const alteredTable = (target: TableIdentity, verb: string): DatabaseTable | undefined => {
      const key = tableKey(target);
      const label = `${target.schema}.${target.name}`;
      const table = relations.get(key);
      if (table === undefined) {
        const other = views.has(key)
          ? "a view"
          : indexes.has(key)
            ? "an index"
            : sequences.has(key)
              ? "a sequence"
              : undefined;
        if (other !== undefined) {
          report(
            target,
            "AlterTableTargetNotTable",
            `ALTER TABLE ${label} targets ${other}, not a table`,
          );
        } else {
          refused(target, verb, {
            code: "UndeclaredTable",
            missing: key,
            reason: `table ${label} is not declared by an earlier statement`,
          });
        }
      }
      return table;
    };
    const dropTable = (statement: DropForeignTable | DropTable) => {
      const foreignDrop = statement._tag === "DropForeignTable";
      const noun = foreignDrop ? "FOREIGN TABLE" : "TABLE";
      const named = statement.tables.map((item) => relationIdentity(item.schema, item.name));
      const verb = `DROP ${noun} ${named.map((item) => `${item.schema}.${item.name}`).join(", ")}`;
      // IF EXISTS skips the names that nothing has; another kind of relation, or an external
      // table, still refuses.
      const targets =
        statement.ifExists === true
          ? named.filter(
              (item) =>
                relations.has(tableKey(item)) ||
                relationKindOf(structure, tableKey(item)) !== undefined ||
                externalTable(structure, tableKey(item)) !== undefined,
            )
          : named;
      if (targets.length === 0) {
        return;
      }
      for (const target of targets) {
        const key = tableKey(target);
        const label = `${target.schema}.${target.name}`;
        if (!relations.has(key)) {
          const other = relationKindOf(structure, key);
          refused(
            target,
            `DROP ${noun} ${label}`,
            other === undefined
              ? {
                  code: "UndeclaredTable",
                  missing: key,
                  reason: `${foreignDrop ? "foreign table" : "table"} ${label} is not declared by an earlier statement`,
                }
              : {
                  code: "WrongObjectKind",
                  reason: foreignDrop
                    ? `"${target.name}" is not a foreign table. Use DROP ${other === "a view" ? "VIEW" : other === "an index" ? "INDEX" : "SEQUENCE"} to remove ${other}.`
                    : `${label} is ${other}, not a table`,
                },
          );
          return;
        }
        // PostgreSQL's `DropErrorMsgWrongType`: a foreign table is dropped as one only.
        if (isForeignTable(relations.get(key)) !== foreignDrop) {
          refused(target, `DROP ${noun} ${label}`, {
            code: "WrongObjectKind",
            reason: foreignDrop
              ? `"${target.name}" is not a foreign table. Use DROP TABLE to remove a table.`
              : `"${target.name}" is not a table. Use DROP FOREIGN TABLE to remove a foreign table.`,
          });
          return;
        }
      }
      const keys = [...new Set(targets.map(tableKey))];
      const readers = [...views.keys()];
      const descendants = [
        ...(statement.cascade === true
          ? keys.flatMap((key) => descendantKeys(relations, key))
          : []),
        ...keys.flatMap((key) => partitionKeys(relations, key)),
      ];
      const refusal = dropTables(structure, keys, statement.cascade === true);
      if (refusal !== undefined) {
        refused(targets[0]!, verb, refusal);
        return;
      }
      [...keys, ...descendants].forEach((key) => origin.delete(key));
      forgetViews(readers);
    };
    /** The origin of the views of `before` that a `CASCADE` dropped is gone. */
    const forgetViews = (before: readonly string[]) => {
      before.filter((key) => !views.has(key)).forEach((key) => origin.delete(key));
    };
    /** The text of an `ALTER VIEW` action, as messages write it. */
    const viewActionText = (action: AlterView["action"]): string => {
      switch (action._tag) {
        case "SetDefault":
          return `ALTER COLUMN ${action.column} SET DEFAULT`;
        case "DropDefault":
          return `ALTER COLUMN ${action.column} DROP DEFAULT`;
        case "OwnerTo":
          return `OWNER TO ${action.role}`;
        case "RenameColumn":
          return `RENAME COLUMN ${action.column} TO ${action.target}`;
        case "RenameTable":
          return `RENAME TO ${action.target}`;
        case "SetSchema":
          return `SET SCHEMA ${action.schema}`;
        case "SetParameters":
          return "SET (…)";
        case "ResetParameters":
          return "RESET (…)";
      }
    };
    /** `ALTER VIEW`, one action (ADR 0061 Decision 3.5). */
    const alterView = (statement: AlterView) => {
      const identity = relationIdentity(statement.schema, statement.name);
      const key = tableKey(identity);
      const label = `${identity.schema}.${identity.name}`;
      const action = statement.action;
      const verb = `ALTER VIEW ${label} ${viewActionText(action)}`;
      if (temporaryOf(temporaries, statement.schema, statement.name) !== undefined) {
        report(
          { name: statement.name, schema: temporarySchema },
          "UnsupportedTemporaryTable",
          `ALTER VIEW on temporary view ${temporarySchema}.${statement.name} is not supported yet`,
        );
        return;
      }
      tooLong(identity, `view ${label}`, [
        statement.schema,
        statement.name,
        ...(action._tag === "RenameColumn" ? [action.target] : []),
      ]);
      const view = views.get(key);
      if (view === undefined) {
        const holder = holderOfName(structure, identity);
        if (holder === undefined && statement.ifExists === true) {
          return;
        }
        refused(
          identity,
          verb,
          holder === undefined
            ? {
                code: "UndeclaredView",
                missing: key,
                reason: `view ${label} is not declared by an earlier statement`,
              }
            : { code: "WrongObjectKind", reason: `"${identity.name}" is not a view` },
        );
        return;
      }
      if (isMaterialized(view)) {
        refused(identity, verb, {
          code: "WrongObjectKind",
          reason: `"${identity.name}" is not a view`,
        });
        return;
      }
      const withOptions = (options: Record<string, SchemaValue>) => {
        const { options: _options, ...rest } = view;
        views.set(key, Object.keys(options).length === 0 ? rest : { ...rest, options });
      };
      const current: Record<string, SchemaValue> = (view.options ?? {}) as Record<
        string,
        SchemaValue
      >;
      switch (action._tag) {
        case "OwnerTo": {
          const { [ownerOption]: _owner, ...rest } = current;
          withOptions(isOwnerWord(action.role) ? rest : { ...rest, [ownerOption]: action.role });
          return;
        }
        case "SetParameters":
        case "ResetParameters": {
          const altered = alteredViewOptions(
            view,
            action.parameters,
            action._tag === "ResetParameters",
          );
          if ("refusal" in altered) {
            refused(identity, verb, { code: "IncompatibleChange", reason: altered.refusal });
            return;
          }
          if (action._tag === "SetParameters" && altered.checkOption !== undefined) {
            const detail = checkOptionRefusal(
              structure,
              columnsOf(structure),
              (schema, name) =>
                schema === temporarySchema ? temporaries.get(name)?.table : undefined,
              view.columns,
              view.query as unknown as Query,
            );
            if (detail !== undefined) {
              refused(identity, verb, {
                code: "IncompatibleChange",
                reason: `WITH CHECK OPTION is supported only on automatically updatable views (${detail})`,
              });
              return;
            }
          }
          withOptions(altered.options);
          return;
        }
        case "RenameColumn": {
          const refusal = renameViewColumn(structure, key, action.column, action.target);
          if (refusal !== undefined) {
            refused(identity, verb, refusal);
          }
          return;
        }
        case "RenameTable":
        case "SetSchema": {
          const renamed = action._tag === "RenameTable";
          if (!renamed && !namespaces.has(action.schema)) {
            refused(identity, verb, {
              code: "UndeclaredNamespace",
              reason: `schema ${action.schema} is not declared by an earlier CREATE SCHEMA; ${externalHint}`,
            });
            return;
          }
          const refusal = renamed
            ? renameView(structure, key, action.target)
            : moveView(structure, key, action.schema);
          if (refusal !== undefined) {
            refused(identity, verb, refusal);
            return;
          }
          const at = origin.get(key);
          if (at !== undefined) {
            origin.delete(key);
            origin.set(
              tableKey(
                renamed
                  ? { ...identity, name: action.target }
                  : { ...identity, schema: action.schema },
              ),
              at,
            );
          }
          return;
        }
        case "SetDefault":
        case "DropDefault": {
          const output = columnsOf(structure)(identity.schema!, identity.name);
          if (output === undefined) {
            report(
              identity,
              NotModelledYet,
              `${verb}: the columns of view ${label} are not known yet; this is not supported yet`,
              action.column,
            );
            return;
          }
          if (!output.includes(action.column)) {
            refused(identity, verb, {
              code: "UndeclaredColumn",
              column: action.column,
              missing: missingColumn(key, action.column),
              reason: `column "${action.column}" of relation "${identity.name}" does not exist`,
            });
            return;
          }
          const { [columnDefaultsKey]: written, ...rest } = current;
          const { [action.column]: _gone, ...others } = (written ?? {}) as Record<
            string,
            SchemaValue
          >;
          const defaults: Record<string, SchemaValue> =
            action._tag === "DropDefault"
              ? others
              : {
                  ...((written ?? {}) as Record<string, SchemaValue>),
                  [action.column]: resolveDefault(
                    identity,
                    columnConstraintModel({
                      _tag: "Default",
                      expression: calls(
                        identity,
                        "default",
                        `the default of column ${action.column}`,
                        action.expression,
                        action.column,
                      ),
                    }),
                    action.column,
                  ) as unknown as SchemaValue,
                };
          withOptions(
            Object.keys(defaults).length === 0 ? rest : { ...rest, [columnDefaultsKey]: defaults },
          );
          return;
        }
      }
    };
    /** `ALTER MATERIALIZED VIEW`, every action in written order (ADR 0061 Decision 5.1). */
    const alterMaterializedView = (statement: AlterMaterializedView) => {
      const identity = relationIdentity(statement.schema, statement.name);
      const key = tableKey(identity);
      const label = `${identity.schema}.${identity.name}`;
      const verb = `ALTER MATERIALIZED VIEW ${label} ${statement.actions.map(materializedActionText).join(", ")}`;
      tooLong(identity, `materialized view ${label}`, [
        statement.schema,
        statement.name,
        ...statement.actions.flatMap((action) =>
          action._tag === "RenameColumn" || action._tag === "RenameTable" ? [action.target] : [],
        ),
      ]);
      const view = views.get(key);
      if (view === undefined || !isMaterialized(view)) {
        const holder = holderOfName(structure, identity);
        const temporary = temporaryOf(temporaries, statement.schema, statement.name) !== undefined;
        if (
          view === undefined &&
          holder === undefined &&
          !temporary &&
          statement.ifExists === true
        ) {
          return;
        }
        refused(
          identity,
          verb,
          view === undefined && holder === undefined && !temporary
            ? {
                code: "UndeclaredView",
                missing: key,
                reason: `materialized view ${label} is not declared by an earlier statement`,
              }
            : { code: "WrongObjectKind", reason: `"${identity.name}" is not a materialized view` },
        );
        return;
      }
      let at = key;
      for (const action of statement.actions) {
        const current = views.get(at)!;
        const currentIdentity = current.identity;
        switch (action._tag) {
          case "RenameColumn":
          case "RenameTable":
          case "SetSchema": {
            const renamed = action._tag === "RenameTable";
            if (action._tag === "SetSchema" && !namespaces.has(action.schema)) {
              refused(identity, verb, {
                code: "UndeclaredNamespace",
                reason: `schema ${action.schema} is not declared by an earlier CREATE SCHEMA; ${externalHint}`,
              });
              return;
            }
            const refusal =
              action._tag === "RenameColumn"
                ? renameViewColumn(structure, at, action.column, action.target)
                : renamed
                  ? renameView(structure, at, action.target)
                  : moveView(structure, at, action.schema);
            if (refusal !== undefined) {
              refused(identity, verb, refusal);
              return;
            }
            if (action._tag !== "RenameColumn") {
              const next = tableKey(
                renamed
                  ? { ...currentIdentity, name: action.target }
                  : { ...currentIdentity, schema: action.schema },
              );
              const from = origin.get(at);
              if (from !== undefined) {
                origin.delete(at);
                origin.set(next, from);
              }
              at = next;
            }
            break;
          }
          case "ClusterOn": {
            const refusal = clusterOn(structure, viewAsTable(current), action.index);
            if (refusal !== undefined) {
              refused(identity, verb, refusal);
              return;
            }
            views.set(at, clusteredOn(current, action.index));
            break;
          }
          case "OwnerTo":
          case "SetWithoutCluster":
          case "SetAccessMethod":
          case "SetTablespace":
          case "SetParameters":
          case "ResetParameters": {
            const setMethod =
              action._tag === "SetAccessMethod" ? tableMethodRefusal(action.method) : undefined;
            if (setMethod !== undefined) {
              refused(identity, verb, { code: setMethod.code, reason: setMethod.message });
              return;
            }
            const altered = alteredTableOptions(current.options ?? {}, action);
            if ("refusal" in altered) {
              refused(identity, verb, { code: "IncompatibleChange", reason: altered.refusal });
              return;
            }
            views.set(at, { ...current, options: altered.options });
            break;
          }
          case "SetStatistics":
          case "SetColumnOptions":
          case "ResetColumnOptions":
          case "SetStorage":
          case "SetCompression": {
            const output = viewOutput(current);
            if (output === undefined) {
              report(
                identity,
                NotModelledYet,
                `${verb}: the columns of materialized view ${label} are not known yet; this is not supported yet`,
                action.column,
              );
              return;
            }
            const column = output.find((item) => item.name === action.column);
            if (column === undefined) {
              refused(identity, verb, {
                code: "UndeclaredColumn",
                column: action.column,
                missing: missingColumn(at, action.column),
                reason: `column "${action.column}" of relation "${identity.name}" does not exist`,
              });
              return;
            }
            const typed = action._tag === "SetStorage" || action._tag === "SetCompression";
            if (typed && column.type === "untyped") {
              report(
                identity,
                NotModelledYet,
                `${verb}: column ${column.name} has a type UncutSQL cannot infer (add a cast, such as ${column.name}::text); this is not supported yet`,
                column.name,
              );
              return;
            }
            const next = withColumnAction(
              current,
              action,
              column.type === "untyped" ? null : column.type,
            );
            if ("refusal" in next) {
              refused(identity, verb, {
                code: "IncompatibleChange",
                column: action.column,
                reason: next.refusal,
              });
              return;
            }
            views.set(at, next);
            break;
          }
        }
      }
    };
    /** `ALTER MATERIALIZED VIEW … [NO] DEPENDS ON EXTENSION`. */
    const dependMaterializedView = (statement: AlterMaterializedViewDependsOn) => {
      const identity = relationIdentity(statement.schema, statement.name);
      const key = tableKey(identity);
      const label = `${identity.schema}.${identity.name}`;
      const verb = `ALTER MATERIALIZED VIEW ${label} ${statement.depends ? "" : "NO "}DEPENDS ON EXTENSION ${statement.extension}`;
      const view = views.get(key);
      if (view === undefined || !isMaterialized(view)) {
        const holder = holderOfName(structure, identity);
        refused(
          identity,
          verb,
          view === undefined && holder === undefined
            ? {
                code: "UndeclaredView",
                missing: key,
                reason: `materialized view ${label} is not declared by an earlier statement`,
              }
            : { code: "WrongObjectKind", reason: `"${identity.name}" is not a materialized view` },
        );
        return;
      }
      if (!isDeclaredExtension(statement.extension)) {
        refused(identity, verb, {
          code: "UndeclaredExtension",
          missing: JSON.stringify(["extension", statement.extension]),
          reason: `extension "${statement.extension}" does not exist`,
        });
        return;
      }
      views.set(key, withViewDependency(view, statement.extension, statement.depends));
    };
    /** `ALTER MATERIALIZED VIEW ALL IN TABLESPACE … SET TABLESPACE …`: the matching views move. */
    const moveAllMaterializedViews = (statement: AlterMaterializedViewMoveAll) => {
      for (const [key, view] of views) {
        if (isMaterialized(view) && movedByAll(view.options, statement)) {
          const moved = alteredTableOptions(view.options ?? {}, {
            _tag: "SetTablespace",
            tablespace: statement.target,
          });
          if ("options" in moved) {
            views.set(key, { ...view, options: moved.options });
          }
        }
      }
    };
    const dropObject = (statement: DropIndex | DropTrigger | DropView) => {
      const identity = statementIdentity(statement);
      const label = `${identity.schema}.${identity.name}`;
      let refusal: Refusal | undefined;
      let verb: string;
      switch (statement._tag) {
        case "DropIndex": {
          const named = statement.indexes.map((item) => relationIdentity(item.schema, item.name));
          verb = `DROP INDEX ${named.map((item) => `${item.schema}.${item.name}`).join(", ")}`;
          // PostgreSQL: RemoveRelations in tablecmds.c (SQLSTATE 0A000).
          refusal =
            statement.concurrently === true && statement.indexes.length > 1
              ? {
                  code: "IncompatibleChange",
                  reason: "DROP INDEX CONCURRENTLY does not support dropping multiple objects",
                }
              : statement.concurrently === true && statement.cascade === true
                ? {
                    code: "IncompatibleChange",
                    reason: "DROP INDEX CONCURRENTLY does not support CASCADE",
                  }
                : dropIndexes(
                    structure,
                    named,
                    statement.ifExists === true,
                    statement.cascade === true,
                  );
          break;
        }
        case "DropTrigger":
          verb = `DROP TRIGGER ${statement.ifExists === true ? "IF EXISTS " : ""}${statement.name} ON ${label}`;
          refusal = dropTrigger(structure, identity, statement.name, statement.ifExists === true);
          break;
        case "DropView": {
          const named = statement.views.map((item) => relationIdentity(item.schema, item.name));
          verb = `DROP ${statement.materialized === true ? "MATERIALIZED VIEW" : "VIEW"} ${named.map((item) => `${item.schema}.${item.name}`).join(", ")}`;
          // The names read `pg_temp` first; a temporary view is dropped only by a plain DROP VIEW.
          const temporaryNames: string[] = [];
          const rest: TableIdentity[] = [];
          statement.views.forEach((item, index) => {
            const entry = temporaryOf(temporaries, item.schema, item.name);
            if (entry === undefined) {
              rest.push(named[index]!);
            } else if (entry.view !== true) {
              refusal ??= { code: "WrongObjectKind", reason: `"${item.name}" is not a view` };
            } else if (statement.materialized === true) {
              refusal ??= {
                code: "WrongObjectKind",
                reason: `"${item.name}" is not a materialized view`,
              };
            } else {
              temporaryNames.push(entry.table.name);
            }
          });
          if (refusal === undefined && rest.length > 0) {
            const before = [...views.keys()];
            refusal = dropViews(
              structure,
              rest,
              statement.materialized === true,
              statement.ifExists === true,
              statement.cascade === true,
            );
            if (refusal === undefined) {
              forgetViews(before);
            }
          }
          if (refusal === undefined) {
            temporaryNames.forEach((name) => temporaries.delete(name));
          }
          break;
        }
      }
      if (refusal !== undefined) {
        refused(identity, verb, refusal);
      }
    };
    const addColumn = (
      statement: AlterTable,
      action: AlterTableAddColumn,
      verb: string,
      before: number,
    ) => {
      const target = relationIdentity(statement.schema, statement.table);
      const key = tableKey(target);
      const name = action.column.name;
      /** The column as a one-column `CREATE TABLE` models it. */
      const build = (unlogged: boolean) =>
        tableModel(
          {
            _tag: "CreateTable",
            elements: [action.column],
            ifNotExists: false,
            name: statement.table,
            ...(unlogged ? { unlogged: true } : {}),
            ...(statement.schema === undefined ? {} : { schema: statement.schema }),
          },
          target,
          (code, message, column) => report(target, code, message, column),
          tableHooks(target),
        );
      const apply = () => {
        const table = alteredTable(target, verb);
        if (table === undefined) {
          return;
        }
        const existing = table.columns.find((column) => column.name === name);
        if (existing !== undefined && action.ifNotExists === true) {
          const label = `${target.schema}.${target.name}`;
          const { table: added } = build(table.options?.[unloggedOption] === true);
          if (!sameDeclaration(existing, added.columns[0])) {
            report(
              target,
              "IgnoredIfNotExists",
              `ALTER TABLE ${label} ADD COLUMN IF NOT EXISTS ${name} differs from the existing column and would be skipped`,
              name,
            );
          }
          return;
        }
        if (existing !== undefined) {
          refused(target, verb, {
            code: "DuplicateColumn",
            column: name,
            reason: `table ${target.schema}.${target.name} already has column ${name}`,
          });
          return;
        }
        const { serials, table: added } = build(table.options?.[unloggedOption] === true);
        uses.foreignKeys(added);
        const column = added.columns[0]!;
        const next = { ...table, columns: [...table.columns, column] };
        const problem = addedConstraintProblem(
          structure,
          table,
          next,
          column.constraints.map((constraint) => ({ column: name, constraint })),
        );
        if (problem !== undefined) {
          refused(target, verb, problem);
          return;
        }
        const collision = identityNameProblem(structure, next, [name]);
        if (collision !== undefined) {
          refused(target, verb, collision);
          return;
        }
        // Problems of the type or of an expression are reported above.
        if (diagnostics.length === before) {
          relations.set(key, next);
          addSerialSequences(target, serials, table.options?.[unloggedOption] === true);
        }
      };
      apply();
      if (diagnostics.length > before) {
        failed.add(missingColumn(key, name));
      }
    };
    /** An `ALTER COLUMN` action other than `SET DEFAULT`. */
    const alterTableColumn = (
      statement: AlterTable,
      action: ColumnChangeAction,
      verb: string,
      before: number,
    ) => {
      const target = relationIdentity(statement.schema, statement.table);
      const key = tableKey(target);
      const name = action.column;
      const table = alteredTable(target, verb);
      if (table === undefined) {
        return;
      }
      /** The expression with its calls resolved; it is checked as one in `position`. */
      const resolve = (position: CallPosition, place: string, expression: Expression) =>
        calls(target, position, `${place} of column ${name}`, expression, name, () =>
          relations.get(key),
        );
      let change: ColumnAlteration;
      switch (action._tag) {
        case "SetExpression": {
          const generated = table.columns
            .find((column) => column.name === name)
            ?.constraints.find((item) => item.kind === "Generated");
          const expression = resolve(
            generated?.properties["storage"] === "VIRTUAL" ? "virtual" : "generated",
            "the generated expression",
            action.expression,
          );
          scan(target, `the generated expression of column ${name}`, expression, name);
          change = { _tag: action._tag, expression };
          break;
        }
        case "AlterColumnType": {
          const dataType = toDataType(action.type);
          if (Result.isFailure(dataType)) {
            report(target, "InvalidDataType", columnTypeMessage(name, dataType.failure), name);
            return;
          }
          if (action.collation !== undefined) {
            const problem = collateProblem(action, dataType.success);
            if (problem !== undefined) {
              report(target, problem.code, `Column ${name}: ${problem.message}`, name);
            }
          }
          if (action.collation !== undefined && nameTooLong(action.collation)) {
            report(
              target,
              "NameTooLong",
              `Name ${JSON.stringify(action.collation)} in table ${target.schema}.${target.name} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
              name,
            );
          }
          change = {
            _tag: action._tag,
            dataType: dataType.success,
            ...(action.collation === undefined ? {} : { collation: action.collation }),
            ...(action.collationSchema === undefined
              ? {}
              : { collationSchema: action.collationSchema }),
            ...(action.using === undefined
              ? {}
              : { using: resolve("default", "the USING expression", action.using) }),
          };
          break;
        }
        case "AddIdentity": {
          const other = action.options?.find(
            (option) =>
              option._tag === "SequenceName" &&
              option.schema !== undefined &&
              option.schema !== target.schema,
          );
          if (other?._tag === "SequenceName") {
            report(
              target,
              "SequenceOwnerSchema",
              `Column ${name}: relation "${other.schema}.${target.name}" does not exist: SEQUENCE NAME ${other.schema}.${other.name} is in another schema than table ${target.schema}.${target.name}, and an identity sequence is in its table's schema`,
              name,
            );
            return;
          }
          change = {
            _tag: action._tag,
            constraint: columnConstraintModel({
              _tag: "Identity",
              generation: action.generation,
              ...(action.options === undefined ? {} : { options: action.options }),
            }),
          };
          break;
        }
        case "SetIdentity":
          change = { _tag: action._tag, changes: action.changes };
          break;
        case "SetStorage":
          change = { _tag: action._tag, storage: action.storage };
          break;
        case "SetCompression":
          change = { _tag: action._tag, compression: action.compression };
          break;
        case "SetStatistics":
          change = {
            _tag: action._tag,
            ...(action.target === undefined ? {} : { target: action.target }),
          };
          break;
        case "SetColumnOptions":
        case "ResetColumnOptions":
          change = { _tag: action._tag, parameters: action.parameters };
          break;
        default:
          change = {
            _tag: action._tag,
            ...("ifExists" in action && action.ifExists === true
              ? { ifExists: true as const }
              : {}),
          };
      }
      // Problems of the type or of an expression are reported above.
      if (diagnostics.length > before) {
        return;
      }
      const refusal = alterColumn(structure, key, name, change);
      if (refusal !== undefined) {
        refused(target, verb, refusal);
      } else if (action._tag === "AlterColumnType") {
        resetRebuiltIndexes(structure, key, name);
      }
    };
    /** The actions that only rewrite the structure as it is. */
    const rewriteTableAction = (
      statement: AlterTable,
      action: Exclude<
        AlterTableStatementAction,
        | AlterTableColumnAction
        | AlterTablePropertyAction
        | {
            readonly _tag:
              | "AddColumn"
              | "AddConstraint"
              | "AddConstraintUsingIndex"
              | "AlterColumnOptions"
              | "SetOptions"
              | "SetTriggerState";
          }
      >,
      verb: string,
    ) => {
      const target = relationIdentity(statement.schema, statement.table);
      const key = tableKey(target);
      for (const name of "target" in action ? [action.target] : []) {
        if (nameTooLong(name)) {
          report(
            target,
            "NameTooLong",
            `Name ${JSON.stringify(name)} in table ${target.schema}.${target.name} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          );
        }
      }
      const renamedTo =
        action._tag === "RenameTable"
          ? tableKey({ ...target, name: action.target })
          : action._tag === "RenameColumn"
            ? missingColumn(key, action.target)
            : action._tag === "RenameConstraint"
              ? missingConstraint(key, action.target)
              : undefined;
      let refusal: Refusal | undefined;
      const table = alteredTable(target, verb);
      if (table !== undefined) {
        switch (action._tag) {
          case "DropColumn": {
            const readers = [...views.keys()];
            refusal = dropColumn(
              structure,
              key,
              action.column,
              action.ifExists === true,
              action.cascade === true,
            );
            forgetViews(readers);
            break;
          }
          case "DropConstraint":
            refusal = dropConstraint(
              structure,
              key,
              action.name,
              action.ifExists === true,
              action.cascade === true,
            );
            break;
          case "ValidateConstraint":
            refusal = validateConstraint(structure, key, action.name);
            break;
          case "AlterConstraint":
            refusal = alterConstraint(structure, key, action);
            break;
          case "SetConstraintInheritance":
            refusal = setConstraintInheritance(structure, key, action.name, action.inherit);
            break;
          case "RenameColumn":
            refusal = renameColumn(structure, key, action.column, action.target);
            break;
          case "RenameConstraint":
            refusal = renameConstraint(structure, key, action.name, action.target);
            break;
          case "RenameTable": {
            refusal = renameTable(structure, key, action.target);
            const at = origin.get(key);
            if (refusal === undefined && at !== undefined) {
              origin.delete(key);
              origin.set(renamedTo!, at);
            }
            break;
          }
          case "SetSchema": {
            if (!namespaces.has(action.schema)) {
              refusal = {
                code: "UndeclaredNamespace",
                reason: `schema ${action.schema} is not declared by an earlier CREATE SCHEMA; ${externalHint}`,
              };
              break;
            }
            refusal = moveTable(structure, key, action.schema);
            const at = origin.get(key);
            if (refusal === undefined && at !== undefined) {
              origin.delete(key);
              origin.set(tableKey({ ...target, schema: action.schema }), at);
            }
            break;
          }
        }
        if (refusal !== undefined) {
          refused(target, verb, refusal);
        }
      }
      if ((table === undefined || refusal !== undefined) && renamedTo !== undefined) {
        failed.add(renamedTo);
      }
    };
    /**
     * What PostgreSQL's `ATPrepCmd` refuses before it runs any action of the statement, read in
     * written order on the table as it is before the statement: a second `SET TABLESPACE`, a
     * second `SET ACCESS METHOD` or persistence change after one that changes the table, and a
     * persistence change that breaks the rule that permanent tables reference only permanent
     * ones. Returns whether it refused.
     */
    /**
     * What PostgreSQL refuses before it runs a statement, for a foreign table or on one (ADR 0073
     * Decision 9.2): `ALTER FOREIGN TABLE` on another relation, the actions it does not run on a
     * foreign table, and `OPTIONS` on a table that is not foreign. The first action in written order.
     */
    const refusedAsForeign = (statement: AlterTable): boolean => {
      const target = relationIdentity(statement.schema, statement.table);
      const key = tableKey(target);
      const table = relations.get(key);
      const head = `ALTER ${statement.foreign === true ? "FOREIGN " : ""}TABLE ${target.schema}.${target.name}`;
      if (statement.foreign === true && !isForeignTable(table) && relationKindOf(structure, key)) {
        report(target, "WrongObjectKind", `${head}: "${target.name}" is not a foreign table`);
        return true;
      }
      if (table === undefined) {
        return false;
      }
      const foreign = isForeignTable(table);
      for (const action of statement.actions) {
        const refusal = foreign
          ? foreignActionRefusal(action, target.name)
          : action._tag === "SetOptions" || action._tag === "AlterColumnOptions"
            ? {
                code: "WrongObjectKind" as const,
                reason: optionsOnTableRefusal(action, target.name, isPartitioned(table)),
              }
            : undefined;
        if (refusal !== undefined) {
          refused(target, `${head} ${actionText(action)}`, refusal);
          return true;
        }
      }
      return false;
    };
    /** `OPTIONS` of a foreign table or of one of its columns: `ADD`, `SET` and `DROP` in order. */
    const alterOptions = (
      statement: AlterTable,
      action: AlterTableColumnFdwOptions | AlterTableSetOptions,
      verb: string,
    ) => {
      const target = relationIdentity(statement.schema, statement.table);
      const key = tableKey(target);
      const table = alteredTable(target, verb);
      if (table === undefined) {
        return;
      }
      const current = action._tag === "SetOptions" ? tableOptionList(table) : [];
      const column =
        action._tag === "AlterColumnOptions"
          ? table.columns.find((item) => item.name === action.column)
          : undefined;
      if (action._tag === "AlterColumnOptions" && column === undefined) {
        refused(target, verb, {
          code: "UndeclaredColumn",
          column: action.column,
          missing: missingColumn(key, action.column),
          reason: `table ${target.schema}.${target.name} does not declare column ${action.column}`,
        });
        return;
      }
      const applied = applyOptions(
        action._tag === "SetOptions" ? current : (columnOptionList(column!.constraints) ?? []),
        action.options,
      );
      if ("problem" in applied) {
        refused(target, verb, {
          code: applied.problem.code,
          ...(action._tag === "AlterColumnOptions" ? { column: action.column } : {}),
          reason: applied.problem.message,
        });
        return;
      }
      if (action._tag === "SetOptions") {
        const { [foreignOptionsOption]: _previous, ...rest } = table.options ?? {};
        relations.set(key, {
          ...table,
          options:
            applied.options.length === 0
              ? rest
              : { ...rest, [foreignOptionsOption]: applied.options },
        });
        return;
      }
      const entries = fdwOptionsEntries(applied.options.length === 0 ? undefined : applied.options);
      relations.set(key, {
        ...table,
        columns: table.columns.map((item) =>
          item.name === action.column
            ? {
                ...item,
                constraints: [
                  ...item.constraints.filter((constraint) => constraint.kind !== fdwOptionsKind),
                  ...entries,
                ],
              }
            : item,
        ),
      });
    };
    const refusedBeforeApplying = (statement: AlterTable): boolean => {
      const target = relationIdentity(statement.schema, statement.table);
      const key = tableKey(target);
      const table = relations.get(key);
      if (table === undefined) {
        return false;
      }
      const label = `${target.schema}.${target.name}`;
      let changesMethod = false;
      let changesPersistence = false;
      let changesTablespace = false;
      for (const action of statement.actions) {
        const refuse = (reason: string) => {
          refused(target, `ALTER TABLE ${label} ${actionText(action)}`, {
            code: "IncompatibleChange",
            reason,
          });
          return true;
        };
        if (action._tag === "SetTablespace") {
          if (changesTablespace) {
            return refuse("cannot have multiple SET TABLESPACE subcommands");
          }
          changesTablespace = true;
        } else if (action._tag === "SetAccessMethod") {
          if (changesMethod) {
            return refuse("cannot have multiple SET ACCESS METHOD subcommands");
          }
          changesMethod = (action.method ?? "heap") !== accessMethodOf(table.options);
        } else if (action._tag === "SetPersistence") {
          if (changesPersistence) {
            return refuse("cannot change persistence setting twice");
          }
          const unlogged = action.persistence === "UNLOGGED";
          if (unlogged === (table.options?.[unloggedOption] === true)) {
            continue;
          }
          // A table a publication names itself is replicated: it must stay logged (`ATPrepChangePersistence`).
          if (
            unlogged &&
            [...publications.values()].some((item) =>
              publicationState(item.definition)?.members.some(
                (member) => tableKey(member.identity) === key,
              ),
            )
          ) {
            return refuse(
              `cannot change table "${target.name}" to unlogged because it is part of a publication. Unlogged relations cannot be replicated.`,
            );
          }
          // Self-references are ignored, as PostgreSQL does.
          const others = [...relations.values()].filter((item) => tableKey(item.identity) !== key);
          const conflict = unlogged
            ? others.find(
                (item) =>
                  item.options?.[unloggedOption] !== true &&
                  foreignKeyReferences(item).some(({ target: to }) => tableKey(to) === key),
              )
            : foreignKeyReferences(table)
                .map(({ target: to }) => relations.get(tableKey(to)))
                .find((item) => item?.options?.[unloggedOption] === true && item !== table);
          if (conflict !== undefined) {
            return refuse(
              unlogged
                ? `could not change table "${target.name}" to unlogged because it references logged table "${conflict.identity.name}"`
                : `could not change table "${target.name}" to logged because it references unlogged table "${conflict.identity.name}"`,
            );
          }
          changesPersistence = true;
        }
      }
      return false;
    };
    /** `SET LOGGED | UNLOGGED`, `SET ACCESS METHOD`, `SET TABLESPACE`, `SET (…)`, `RESET (…)`, `SET WITHOUT OIDS`. */
    const propertyAction = (
      statement: AlterTable,
      action: AlterTablePropertyAction,
      verb: string,
    ) => {
      const target = relationIdentity(statement.schema, statement.table);
      const table = alteredTable(target, verb);
      if (table === undefined) {
        return;
      }
      if (action._tag === "ClusterOn" || action._tag === "ReplicaIdentity") {
        const using = action._tag === "ClusterOn" ? action.index : action.identity;
        const problem =
          typeof using !== "string"
            ? replicaIdentityIndex(structure, table, using.index)
            : action._tag === "ClusterOn"
              ? clusterOn(structure, table, using)
              : undefined;
        if (problem !== undefined) {
          refused(target, verb, problem);
          return;
        }
        if (action._tag === "ClusterOn") {
          relations.set(tableKey(target), clusteredOn(table, action.index));
          return;
        }
        const options = { ...table.options };
        if (action.identity === "DEFAULT") {
          delete options[replicaIdentityOption];
        } else {
          options[replicaIdentityOption] =
            typeof action.identity === "object"
              ? { index: action.identity.index }
              : action.identity === "FULL"
                ? "full"
                : "nothing";
        }
        relations.set(tableKey(target), { ...table, options });
        return;
      }
      if (
        isPartitioned(table) &&
        (action._tag === "SetParameters" || action._tag === "ResetParameters")
      ) {
        // A table without a toast table keeps no `toast.` parameter: PostgreSQL accepts them and stores nothing.
        const refusal =
          action._tag === "SetParameters"
            ? partitionedSetProblem(action.parameters)
            : action.parameters.some((item) => item.value !== undefined)
              ? partitionProblem("RESET must not include values for parameters")
              : undefined;
        if (refusal !== undefined) {
          refused(target, verb, refusal);
        }
        return;
      }
      const setMethod =
        action._tag === "SetAccessMethod" ? tableMethodRefusal(action.method) : undefined;
      if (setMethod !== undefined) {
        refused(target, verb, { code: setMethod.code, reason: setMethod.message });
        return;
      }
      const next = alteredTableOptions(table.options, action);
      if ("refusal" in next) {
        refused(target, verb, { code: "IncompatibleChange", reason: next.refusal });
        return;
      }
      // A change of persistence gives the sequences the table owns its new one (ADR 0056 2.9).
      const unlogged = action._tag === "SetPersistence" && action.persistence === "UNLOGGED";
      const changesPersistence =
        action._tag === "SetPersistence" && unlogged !== (table.options?.[unloggedOption] === true);
      const created = new Set(
        changesPersistence
          ? statement.actions.flatMap((item) =>
              item._tag === "AddColumn" ? [item.column.name] : [],
            )
          : [],
      );
      relations.set(
        tableKey(target),
        changesPersistence
          ? identitiesAfterPersistence({ ...table, options: next.options }, created, unlogged)
          : { ...table, options: next.options },
      );
      if (action._tag === "OwnerTo") {
        followTableOwner(tableKey(target), action.role);
      }
      if (changesPersistence) {
        for (const [name, sequence] of ownedSequencesAfterPersistence(
          sequences,
          tableKey(target),
          unlogged,
          created,
        )) {
          sequences.set(name, sequence);
        }
      }
    };
    /** `ALTER TABLE ALL IN TABLESPACE … SET TABLESPACE …`: the matching tables move. */
    const moveAllTables = (statement: AlterTableMoveAll) => {
      for (const [key, table] of relations) {
        if (movedByAll(table.options, statement)) {
          const moved = alteredTableOptions(table.options, {
            _tag: "SetTablespace",
            tablespace: statement.target,
          });
          if ("options" in moved) {
            relations.set(key, { ...table, options: moved.options });
          }
        }
      }
    };
    /** `ALTER INDEX`: the properties of one index, or the name of one. */
    const alterIndexStatement = (
      statement: Exclude<AlterIndexStatement, { readonly _tag: "AlterIndexMoveAll" }>,
    ) => {
      const identity = statementIdentity(statement);
      const head = `ALTER INDEX ${identity.schema}.${identity.name}`;
      let refusal: Refusal | undefined;
      let verb: string;
      switch (statement._tag) {
        case "AlterIndex":
          verb = `${head} ${statement.actions.map(indexActionText).join(", ")}`;
          refusal = alterIndex(structure, statement);
          break;
        case "AlterIndexRename":
          verb = `${head} RENAME TO ${statement.target}`;
          refusal = renameIndex(structure, statement);
          break;
        case "AlterIndexAttach":
          verb = `${head} ATTACH PARTITION ${statement.partition.name}`;
          refusal = attachPartitionIndex(structure, statement);
          break;
        case "AlterIndexDependsOn":
          verb = `${head} ${statement.depends ? "" : "NO "}DEPENDS ON EXTENSION ${statement.extension}`;
          refusal = dependIndex(structure, statement, isDeclaredExtension);
          break;
      }
      if (refusal !== undefined) {
        refused(identity, verb, refusal);
      }
    };
    /** `ALTER TRIGGER … RENAME TO` and `[NO] DEPENDS ON EXTENSION` (ADR 0061 Decision 10.1). */
    const alterTrigger = (statement: AlterTrigger) => {
      const target = relationIdentity(statement.schema, statement.table);
      const head = `ALTER TRIGGER ${statement.name} ON ${target.schema}.${target.name}`;
      const refusal =
        statement._tag === "AlterTriggerRename"
          ? renameTrigger(structure, target, statement.name, statement.to)
          : dependTrigger(
              structure,
              target,
              statement.name,
              statement.extension,
              statement.depends,
              isDeclaredExtension,
            );
      if (refusal !== undefined) {
        refused(
          target,
          statement._tag === "AlterTriggerRename"
            ? `${head} RENAME TO ${statement.to}`
            : `${head} ${statement.depends ? "" : "NO "}DEPENDS ON EXTENSION ${statement.extension}`,
          refusal,
        );
      }
    };
    /** `INHERIT parent` and `NO INHERIT parent` (ADR 0056 Decision 4.1). */
    const inheritanceAction = (
      target: TableIdentity,
      action: Extract<AlterTableStatementAction, { readonly _tag: "Inherit" | "NoInherit" }>,
      verb: string,
    ) => {
      const key = tableKey(target);
      const table = alteredTable(target, verb);
      if (table === undefined) {
        return;
      }
      // PostgreSQL refuses before it looks at the parent: `INHERIT` on a partitioned table, either
      // direction on a partition (ATPrepAddInherit, ATExecDropInherit).
      const inheritRefusal =
        action._tag === "Inherit" && isPartitioned(table)
          ? "cannot change inheritance of partitioned table"
          : partitionLinkOf(table) !== undefined
            ? "cannot change inheritance of a partition"
            : undefined;
      if (inheritRefusal !== undefined) {
        refused(target, verb, { code: "IncompatibleChange", reason: inheritRefusal });
        return;
      }
      const found = parentTables(target, verb, [action.parent], action._tag === "NoInherit");
      if (found === undefined) {
        return;
      }
      const parent = found[0]!;
      const parentLabel = JSON.stringify(parent.name);
      const listed = parentsOf(table).some((item) => parentKey(item) === tableKey(parent.identity));
      const refuse = (reason: string) =>
        refused(target, verb, { code: "IncompatibleChange", reason });
      if (action._tag === "NoInherit") {
        if (listed) {
          relations.set(key, detachedFromParent(table, parent));
        } else {
          refuse(
            isPartitioned(parent)
              ? `relation ${JSON.stringify(target.name)} is not a partition of relation ${parentLabel}`
              : `relation ${parentLabel} is not a parent of relation ${JSON.stringify(target.name)}`,
          );
        }
        return;
      }
      const parentKeyOf = tableKey(parent.identity);
      if (parentKeyOf === key || descendantKeys(relations, key).includes(parentKeyOf)) {
        refuse("circular inheritance not allowed");
      } else if (listed) {
        refuse(`relation ${parentLabel} would be inherited from more than once`);
      } else {
        const attached = attachedToParent(table, parent);
        if ("problem" in attached) {
          refused(target, verb, attached.problem);
        } else {
          relations.set(key, attached.table);
        }
      }
    };
    /** `ATTACH PARTITION` and `DETACH PARTITION` (ADR 0056 Decisions 5.2 and 5.6, checked natively). */
    /**
     * `ALTER TABLE … OF type` and `NOT OF` (ADR 0057 Decision 5.8): the table must match the type's
     * attributes as `ATExecAddOf` checks, and `NOT OF` clears the link.
     */
    const typeAction = (
      target: TableIdentity,
      action: Extract<AlterTableStatementAction, { readonly _tag: "NotOf" | "Of" }>,
      verb: string,
    ) => {
      const table = alteredTable(target, verb);
      if (table === undefined) {
        return;
      }
      const key = tableKey(target);
      if (action._tag === "NotOf") {
        if (ofTypeOf(table) === undefined) {
          refused(target, verb, {
            code: "WrongObjectKind",
            reason: `${JSON.stringify(table.name)} is not a typed table`,
          });
          return;
        }
        const { [ofTypeOption]: _type, ...options } = table.options ?? {};
        relations.set(key, { ...table, options });
        return;
      }
      const type = ofCompositeType(target, action.type, verb);
      if (type === undefined) {
        return;
      }
      const problem = ofProblem(table, table.name, type.attributes);
      if (problem !== undefined) {
        refused(target, verb, {
          code: problem.code,
          reason: problem.message,
          ...(problem.column === undefined ? {} : { column: problem.column }),
        });
        return;
      }
      relations.set(key, {
        ...table,
        options: { ...table.options, ...ofTypeEntry(type.key) },
      });
    };
    /**
     * What PostgreSQL refuses on a typed table: its columns are its type's, and it is not part of an
     * inheritance tree (`ATPrepAddColumn` and its kin, all 42809). Reports the refusal and returns
     * whether it did.
     */
    const refusedByTypedTable = (statement: AlterTable, action: AlterTableStatementAction) => {
      const target = relationIdentity(statement.schema, statement.table);
      if (ofTypeOf(relations.get(tableKey(target))) === undefined) {
        return false;
      }
      const reason = ((): { readonly column?: string; readonly reason: string } | undefined => {
        switch (action._tag) {
          case "AddColumn":
            return { column: action.column.name, reason: "cannot add column to typed table" };
          case "DropColumn":
            return { column: action.column, reason: "cannot drop column from typed table" };
          case "AlterColumnType":
            return { column: action.column, reason: "cannot alter column type of typed table" };
          case "RenameColumn":
            return { column: action.column, reason: "cannot rename column of typed table" };
          case "Inherit":
          case "NoInherit":
            return { reason: "cannot change inheritance of typed table" };
          default:
            return undefined;
        }
      })();
      if (reason === undefined) {
        return false;
      }
      refused(target, `ALTER TABLE ${target.schema}.${target.name} ${actionText(action)}`, {
        code: "WrongObjectKind",
        ...reason,
      });
      return true;
    };
    const partitionAction = (
      target: TableIdentity,
      action: Extract<
        AlterTableStatementAction,
        { readonly _tag: "AttachPartition" | "DetachPartition" }
      >,
      verb: string,
    ) => {
      const key = tableKey(target);
      const parent = alteredTable(target, verb);
      if (parent === undefined) {
        return;
      }
      const attaching = action._tag === "AttachPartition";
      const refuse = (reason: string, code = "IncompatibleChange") =>
        refused(target, verb, { code, reason });
      if (!isPartitioned(parent)) {
        refuse(
          `ALTER action ${attaching ? "ATTACH" : "DETACH"} PARTITION cannot be performed on relation ${JSON.stringify(parent.name)}`,
          "WrongObjectKind",
        );
        return;
      }
      const parentName = { name: parent.name, schema: target.schema! };
      // PostgreSQL looks for the default partition before it opens the partition.
      if (
        action._tag === "DetachPartition" &&
        action.mode === "CONCURRENTLY" &&
        siblingsOf(relations.values(), parentName).some((item) => item.bound === "default")
      ) {
        refuse("cannot detach partitions concurrently when a default partition exists");
        return;
      }
      const written = relationIdentity(action.partition.schema, action.partition.name);
      const partitionKey = tableKey(written);
      const quoted = JSON.stringify(written.name);
      const parentLabel = JSON.stringify(parent.name);
      if (temporaryOf(temporaries, action.partition.schema, action.partition.name) !== undefined) {
        refuse(
          attaching
            ? `cannot attach a temporary relation as partition of permanent relation ${parentLabel}`
            : `relation ${quoted} is not a partition of relation ${parentLabel}`,
        );
        return;
      }
      const partition = relations.get(partitionKey);
      if (partition === undefined) {
        refused(
          target,
          verb,
          undeclared(structure, partitionKey, `${written.schema}.${written.name}`),
        );
        return;
      }
      uses.relation(written);
      const link = partitionLinkOf(partition);
      if (!attaching) {
        if (link === undefined || tableKey(link.parent) !== key) {
          refuse(`relation ${quoted} is not a partition of relation ${parentLabel}`);
          return;
        }
        // The partition constraint a concurrent detach leaves on the table, read with the link.
        // Its foreign key clones become its own while it still has its link.
        detachForeignKeys(structure, partitionKey);
        const detaching = relations.get(partitionKey)!;
        const kept =
          action.mode === undefined ? detaching : withDetachedCheck(relations, detaching);
        relations.set(partitionKey, detachedPartition(kept, parent));
        // The partitions below take the `CHECK` as they take one of `ADD CONSTRAINT`.
        for (const added of kept.constraints.filter(
          (item) => !detaching.constraints.includes(item),
        )) {
          const check = {
            expression: added.properties["expression"],
            name:
              (added.properties["name"] as string | undefined) ??
              checkName(written.name, added.properties["expression"]),
            notEnforced: false,
          };
          for (const childKey of partitionKeys(relations, partitionKey)) {
            const given = checkGiven(relations.get(childKey)!, check);
            if ("table" in given) {
              relations.set(childKey, given.table);
            }
          }
        }
        detachIndexes(structure, partitionKey, key);
        return;
      }
      if (link !== undefined) {
        refuse(`${quoted} is already a partition`);
      } else if (parentsOf(partition).length > 0) {
        refuse("cannot attach inheritance child as partition");
      } else if (childKeys(relations, partitionKey).length > 0) {
        refuse("cannot attach inheritance parent as partition");
      } else if (partitionKey === key || partitionKeys(relations, partitionKey).includes(key)) {
        refuse("circular inheritance not allowed");
      } else {
        const placed = attachedAsPartition(partition, parent, parentName, () => {
          const bound = partitionBoundModel(
            parent,
            action.bound,
            written.name,
            siblingsOf(relations.values(), parentName),
            (expression) =>
              calls(written, "partition bound", `a partition bound of ${written.name}`, expression),
          );
          return bound;
        });
        if ("problem" in placed) {
          refused(target, verb, placed.problem);
        } else {
          const foreignPartition = isForeignTable(partition);
          // A foreign partition cannot take the unique indexes of its parent (checked before the triggers).
          const indexProblem = foreignPartition
            ? foreignAttachIndexRefusal(structure, key, partition.name)
            : undefined;
          if (indexProblem !== undefined) {
            refused(target, verb, indexProblem);
            return;
          }
          // The row triggers of the parent are cloned: a trigger of the same name refuses.
          const plan = triggerClonePlan(
            structure,
            key,
            rowTriggersOf(structure, key),
            partitionKey,
          );
          if ("refusal" in plan) {
            refused(target, verb, plan.refusal);
            return;
          }
          const keyProblem = foreignPartition ? foreignAttachKeyRefusal(structure, key) : undefined;
          if (keyProblem !== undefined) {
            refused(target, verb, keyProblem);
            return;
          }
          const failure = inheritIndexesAndKeys(structure, key, partitionKey, () =>
            relations.set(partitionKey, placed.table),
          );
          if (failure !== undefined) {
            refused(target, verb, failure);
            return;
          }
          addTriggerClones(structure, plan.clones);
          // An equal foreign key of the table is adopted when the statement is done.
          adopting.add(partitionKey);
        }
      }
    };
    /**
     * What PostgreSQL refuses on a partitioned table (ADR 0056 Decisions 5.1 and 5.9): properties and
     * constraints it cannot have, and a change to a column of the key. Reports it and returns whether it did.
     */
    const refusedByPartitioning = (statement: AlterTable, action: AlterTableStatementAction) => {
      const target = relationIdentity(statement.schema, statement.table);
      const table = relations.get(tableKey(target));
      if (table === undefined || !isPartitioned(table)) {
        return false;
      }
      const quoted = JSON.stringify(table.name);
      const refusal = ((): PartitionProblem | undefined => {
        switch (action._tag) {
          case "SetPersistence":
            return partitionProblem(
              `ALTER action SET ${action.persistence} cannot be performed on relation ${quoted}`,
              "WrongObjectKind",
            );
          case "ClusterOn":
          case "SetWithoutCluster":
            return partitionProblem("cannot mark index clustered in partitioned table");
          case "AddConstraintUsingIndex":
            return partitionProblem(
              "ALTER TABLE / ADD CONSTRAINT USING INDEX is not supported on partitioned tables",
            );
          case "DropColumn":
            return keyColumnProblem(table, action.column, "drop");
          case "AlterColumnType":
            return keyColumnProblem(table, action.column, "alter");
          case "AddColumn": {
            const added = {
              constraints: action.column.constraints.map(columnConstraintModel),
              dataType: {} as DatabaseColumn["dataType"],
              key: action.column.name,
              name: action.column.name,
            };
            const next = { ...table, columns: [...table.columns, added] };
            return noInheritProblem(next) ?? keyedConstraintProblem(next);
          }
          case "AddConstraint": {
            const next = {
              ...table,
              constraints: [...(table.constraints ?? []), tableConstraintModel(action.constraint)],
            };
            return noInheritProblem(next) ?? keyedConstraintProblem(next);
          }
          default:
            return undefined;
        }
      })();
      if (refusal === undefined) {
        return false;
      }
      refused(target, `ALTER TABLE ${target.schema}.${target.name} ${actionText(action)}`, refusal);
      return true;
    };
    /**
     * What PostgreSQL refuses on the named table of an `ALTER TABLE` because of inheritance (ADR 0056
     * Decisions 4.2 and 7.3): `ONLY` where it recurses, and a change to what a parent gives. Reports
     * the refusal and returns whether it did.
     */
    const refusedByInheritance = (statement: AlterTable, action: AlterTableStatementAction) => {
      const target = relationIdentity(statement.schema, statement.table);
      const key = tableKey(target);
      const table = relations.get(key);
      if (table === undefined) {
        return false;
      }
      const children = treeChildKeys(relations, key).length > 0;
      if (!children && precedingTables(table).length === 0) {
        return false;
      }
      const partitioned = isPartitioned(table);
      const link = partitionLinkOf(table);
      const only = statement.only === true;
      const has = (column: string) => table.columns.some((item) => item.name === column);
      const quoted = (name: string) => JSON.stringify(name);
      const reason = ((): { readonly column?: string; readonly reason: string } | undefined => {
        switch (action._tag) {
          case "AddColumn": {
            const { name } = action.column;
            if (link !== undefined) {
              return { column: name, reason: "cannot add column to a partition" };
            }
            if (!children || has(name)) {
              return undefined;
            }
            if (only) {
              return { column: name, reason: "column must be added to child tables too" };
            }
            return action.column.constraints.some((item) => item._tag === "Identity")
              ? {
                  column: name,
                  reason: "cannot recursively add identity column to table that has child tables",
                }
              : undefined;
          }
          case "DropColumn": {
            if (columnParents(table, action.column) === 0) {
              return only && partitioned && children && has(action.column)
                ? {
                    column: action.column,
                    reason:
                      "cannot drop column from only the partitioned table when partitions exist",
                  }
                : undefined;
            }
            return {
              column: action.column,
              reason: `cannot drop inherited column ${quoted(action.column)}`,
            };
          }
          case "DropConstraint":
          case "DropNotNull": {
            const parent = link === undefined ? undefined : relations.get(tableKey(link.parent));
            if (
              action._tag === "DropNotNull" &&
              parent !== undefined &&
              markedNotNull(parent, action.column) !== undefined
            ) {
              return {
                column: action.column,
                reason: `column ${quoted(action.column)} is marked NOT NULL in parent table`,
              };
            }
            const item =
              action._tag === "DropConstraint"
                ? markedConstraint(table, action.name)
                : markedNotNull(table, action.column);
            return item !== undefined && constraintParents(item) > 0
              ? {
                  reason: `cannot drop inherited constraint ${quoted(item.name)} of relation ${quoted(table.name)}`,
                }
              : undefined;
          }
          case "SetNotNull": {
            // A parent that is not partitioned takes `ONLY` (its constraint is then `NO INHERIT`).
            return only &&
              partitioned &&
              children &&
              has(action.column) &&
              markedNotNull(table, action.column) === undefined
              ? { column: action.column, reason: "constraint must be added to child tables too" }
              : undefined;
          }
          case "AddConstraint": {
            const added = action.constraint;
            if (!children || !only) {
              return undefined;
            }
            if ((added._tag === "Check" || added._tag === "NotNull") && added.noInherit !== true) {
              return { reason: "constraint must be added to child tables too" };
            }
            if (added._tag === "PrimaryKey") {
              for (const childKey of treeDescendantKeys(relations, key)) {
                const child = relations.get(childKey)!;
                const missing = added.columns.find(
                  (column) => markedNotNull(child, column) === undefined,
                );
                if (missing !== undefined) {
                  return {
                    column: missing,
                    reason: `column ${quoted(missing)} of table ${quoted(child.name)} is not marked NOT NULL`,
                  };
                }
              }
            }
            return undefined;
          }
          case "RenameConstraint": {
            const item = markedConstraint(table, action.name);
            if (item === undefined) {
              return undefined;
            }
            if (constraintParents(item) > 0) {
              return { reason: `cannot rename inherited constraint ${quoted(item.name)}` };
            }
            return only && children && inheritsDown(item)
              ? {
                  reason: `inherited constraint ${quoted(item.name)} must be renamed in child tables too`,
                }
              : undefined;
          }
          case "RenameColumn": {
            if (!has(action.column)) {
              return undefined;
            }
            if (columnParents(table, action.column) > 0) {
              return {
                column: action.column,
                reason: `cannot rename inherited column ${quoted(action.column)}`,
              };
            }
            return only && children
              ? {
                  column: action.column,
                  reason: `inherited column ${quoted(action.column)} must be renamed in child tables too`,
                }
              : undefined;
          }
          case "AlterColumnType": {
            if (!has(action.column)) {
              return undefined;
            }
            if (columnParents(table, action.column) > 0) {
              return {
                column: action.column,
                reason: `cannot alter inherited column ${quoted(action.column)}`,
              };
            }
            return only && children
              ? {
                  column: action.column,
                  reason: `type of inherited column ${quoted(action.column)} must be changed in child tables too`,
                }
              : undefined;
          }
          case "DropExpression": {
            if (columnParents(table, action.column) > 0) {
              return {
                column: action.column,
                reason: "cannot drop generation expression from inherited column",
              };
            }
            return only && children && has(action.column)
              ? {
                  column: action.column,
                  reason: "ALTER TABLE / DROP EXPRESSION must be applied to child tables too",
                }
              : undefined;
          }
          case "ValidateConstraint": {
            const item = markedConstraint(table, action.name);
            return only &&
              children &&
              item?.kind === "Check" &&
              inheritsDown(item) &&
              item.entry?.properties["notValid"] === true
              ? { reason: "constraint must be validated on child tables too" }
              : undefined;
          }
          case "SetConstraintInheritance": {
            const item = markedConstraint(table, action.name);
            if (partitioned && item?.kind === "NotNull" && !action.inherit) {
              return {
                reason: `not-null constraint ${quoted(item.name)} on partitioned table ${quoted(table.name)} cannot be NO INHERIT`,
              };
            }
            return item !== undefined && constraintParents(item) > 0
              ? {
                  reason: `cannot alter inherited constraint ${quoted(item.name)} on relation ${quoted(table.name)}`,
                }
              : undefined;
          }
          default: {
            return undefined;
          }
        }
      })();
      if (reason === undefined) {
        return false;
      }
      refused(target, `ALTER TABLE ${target.schema}.${target.name} ${actionText(action)}`, {
        code: "IncompatibleChange",
        ...reason,
      });
      return true;
    };
    /**
     * What an action of `ALTER TABLE` on a parent does to its descendants, after it applied to the
     * named table (`pre`, the table before it): PostgreSQL's recursion, action by action (ADR 0056
     * Decision 4.2). A refusal on any of them refuses the statement.
     */
    const descend = (
      statement: AlterTable,
      action: AlterTableStatementAction,
      pre: DatabaseTable | undefined,
      before: number,
    ) => {
      const target = relationIdentity(statement.schema, statement.table);
      const key = tableKey(target);
      const post = relations.get(key);
      if (pre === undefined || post === undefined || treeChildKeys(relations, key).length === 0) {
        return;
      }
      const only = statement.only === true;
      const verb = `ALTER TABLE ${target.schema}.${target.name} ${actionText(action)}`;
      const fail = (child: DatabaseTable, reason: string, column?: string) =>
        refused(child.identity as TableIdentity, verb, {
          code: "IncompatibleChange",
          ...(column === undefined ? {} : { column }),
          reason,
        });
      /** Goes down one level at a time; `step` says whether to go on below a child, or refuses. */
      const edges = (
        from: string,
        step: (
          parent: DatabaseTable,
          childKey: string,
          child: DatabaseTable,
        ) => boolean | undefined,
      ): boolean => {
        for (const childKey of treeChildKeys(relations, from)) {
          const parent = relations.get(from);
          const child = relations.get(childKey);
          if (parent === undefined || child === undefined) {
            continue;
          }
          const goOn = step(parent, childKey, child);
          if (goOn === undefined || (goOn && !edges(childKey, step))) {
            return false;
          }
        }
        return true;
      };
      const giveNotNull = (column: string) =>
        edges(key, (parent, childKey, child) => {
          const given = notNullGiven(child, column, markedNotNull(parent, column)!.name);
          if ("problem" in given) {
            fail(child, given.problem.reason, column);
            return undefined;
          }
          relations.set(childKey, given.table);
          return given.created;
        });
      /** The keys the action added to a partitioned table are cloned onto its partitions. */
      const cloneNewKeys = () => {
        if (!isPartitioned(post)) {
          return;
        }
        const known = new Set(keyConstraintsOf(pre).map((item) => item.name));
        const added = keyConstraintsOf(post).filter((item) => !known.has(item.name));
        if (added.length > 0) {
          const failure = cloneKeysToPartitions(
            structure,
            key,
            new Set(added.map((item) => item.name)),
          );
          if (failure !== undefined) {
            refused(target, verb, failure);
          }
        }
      };
      const takeConstraint = (item: ReturnType<typeof markedConstraint>, alone: boolean) =>
        edges(key, (_parent, childKey, child) => {
          const taken = constraintTaken(child, item!, alone);
          if ("drop" in taken) {
            relations.set(childKey, constraintRemoved(child, item!));
            return true;
          }
          relations.set(childKey, taken.table);
          return false;
        });
      switch (action._tag) {
        case "AddColumn": {
          const column = post.columns.find((item) => item.name === action.column.name);
          if (
            only ||
            column === undefined ||
            pre.columns.some((item) => item.name === column.name)
          ) {
            return;
          }
          const known = new Set(checksOf(pre).map((item) => item.name));
          const fresh = new Set(
            checksOf(post).flatMap((item) => (known.has(item.name) ? [] : [item.name])),
          );
          // A child that lacks the column gets it, and its own children may lack it; one that has
          // it counts a parent more and passes on only the constraints it lacked.
          const give = (from: string, withColumn: boolean): boolean => {
            for (const childKey of treeChildKeys(relations, from)) {
              const parent = relations.get(from)!;
              const child = relations.get(childKey)!;
              const notNull = markedNotNull(parent, column.name)?.name;
              const checks = checksOf(parent).filter((item) => fresh.has(item.name));
              const given = withColumn
                ? columnGiven(
                    child,
                    parent.columns.find((item) => item.name === column.name)!,
                    notNull,
                    checks,
                  )
                : constraintsGiven(child, column.name, notNull, checks);
              if ("problem" in given) {
                fail(child, given.problem.reason, column.name);
                return false;
              }
              relations.set(childKey, given.table);
              if (
                given.created &&
                !give(
                  childKey,
                  withColumn && !child.columns.some((item) => item.name === column.name),
                )
              ) {
                return false;
              }
            }
            return true;
          };
          give(key, true);
          return;
        }
        case "DropColumn": {
          if (!pre.columns.some((item) => item.name === action.column)) {
            return;
          }
          edges(key, (_parent, childKey, child) => {
            const taken = columnTaken(child, action.column, only);
            if (!("drop" in taken)) {
              relations.set(childKey, taken.table);
              return false;
            }
            const readers = [...views.keys()];
            const refusal = dropColumn(
              structure,
              childKey,
              action.column,
              false,
              action.cascade === true,
            );
            forgetViews(readers);
            if (refusal !== undefined) {
              refused(child.identity as TableIdentity, verb, refusal);
              return undefined;
            }
            return true;
          });
          return;
        }
        case "DropConstraint":
        case "DropNotNull": {
          const item =
            action._tag === "DropConstraint"
              ? markedConstraint(pre, action.name)
              : markedNotNull(pre, action.column);
          if (item !== undefined && inheritsDown(item)) {
            takeConstraint(item, only);
          }
          return;
        }
        case "SetNotNull": {
          if (markedNotNull(pre, action.column) !== undefined) {
            return;
          }
          if (only) {
            relations.set(key, notNullKept(post, action.column));
          } else if (markedNotNull(post, action.column) !== undefined) {
            giveNotNull(action.column);
          }
          return;
        }
        case "AddConstraint":
        case "AddConstraintUsingIndex": {
          const added = action._tag === "AddConstraint" ? action.constraint : undefined;
          if (added?._tag === "Check") {
            if (only || added.noInherit === true) {
              return;
            }
            const known = new Set(checksOf(pre).map((item) => item.name));
            for (const check of checksOf(post).filter((item) => !known.has(item.name))) {
              edges(key, (_parent, childKey, child) => {
                const given = checkGiven(child, check);
                if ("problem" in given) {
                  fail(child, given.problem.reason);
                  return undefined;
                }
                relations.set(childKey, given.table);
                return given.created;
              });
            }
          } else if (added?._tag === "NotNull") {
            if (
              !only &&
              added.noInherit !== true &&
              markedNotNull(pre, added.column) === undefined
            ) {
              giveNotNull(added.column);
            }
          } else if (added?._tag === "PrimaryKey" || action._tag === "AddConstraintUsingIndex") {
            // A key makes its columns NOT NULL in the children too, `ONLY` or not.
            for (const column of primaryKeyColumns(post) ?? []) {
              if (
                markedNotNull(pre, column) === undefined &&
                markedNotNull(post, column) !== undefined
              ) {
                giveNotNull(column);
              }
            }
          }
          if (!only) {
            cloneNewKeys();
          }
          return;
        }
        case "ValidateConstraint":
        case "RenameConstraint": {
          const item = markedConstraint(pre, action.name);
          if (only || item === undefined || !inheritsDown(item)) {
            return;
          }
          for (const childKey of treeDescendantKeys(relations, key)) {
            const child = relations.get(childKey)!;
            const found =
              item.kind === "NotNull"
                ? markedNotNull(child, item.column!)
                : markedConstraint(child, item.name);
            const refusal =
              found === undefined
                ? undefined
                : action._tag === "ValidateConstraint"
                  ? validateConstraint(structure, childKey, found.name)
                  : renameConstraint(structure, childKey, found.name, action.target);
            if (refusal !== undefined) {
              refused(child.identity as TableIdentity, verb, refusal);
              return;
            }
          }
          return;
        }
        case "SetConstraintInheritance": {
          const item = markedConstraint(pre, action.name);
          if (item?.kind !== "NotNull" || inheritsDown(item) !== !action.inherit) {
            return;
          }
          if (action.inherit) {
            giveNotNull(item.column!);
          } else {
            for (const childKey of treeChildKeys(relations, key)) {
              const taken = constraintTaken(relations.get(childKey)!, item, true);
              if (!("drop" in taken)) {
                relations.set(childKey, taken.table);
              }
            }
          }
          return;
        }
        case "AlterColumnType":
        case "DropDefault":
        case "DropExpression":
        case "RenameColumn":
        case "SetDefault":
        case "SetExpression":
        case "SetStatistics":
        case "SetStorage": {
          for (const childKey of reachedTables(relations, key, statement, action)) {
            const child = relations.get(childKey)!;
            const mark = diagnostics.length;
            alterAction(
              {
                ...statement,
                only: true,
                schema: child.identity.schema!,
                table: child.name,
              },
              action,
              before,
            );
            if (diagnostics.slice(mark).some((item) => item.code !== "NameTooLong")) {
              return;
            }
          }
          return;
        }
        default: {
          return;
        }
      }
    };
    const alterAction = (
      statement: AlterTable,
      action: AlterTableStatementAction,
      before: number,
    ) => {
      const target = relationIdentity(statement.schema, statement.table);
      const key = tableKey(target);
      const label = `${target.schema}.${target.name}`;
      const verb = `ALTER ${statement.foreign === true ? "FOREIGN " : ""}TABLE ${label} ${actionText(action)}`;
      if (action._tag === "AddColumn") {
        addColumn(statement, action, verb, before);
        return;
      }
      if (action._tag === "SetOptions" || action._tag === "AlterColumnOptions") {
        alterOptions(statement, action, verb);
        return;
      }
      if (action._tag === "Inherit" || action._tag === "NoInherit") {
        inheritanceAction(target, action, verb);
        return;
      }
      if (action._tag === "AttachPartition" || action._tag === "DetachPartition") {
        partitionAction(target, action, verb);
        return;
      }
      if (action._tag === "Of" || action._tag === "NotOf") {
        typeAction(target, action, verb);
        return;
      }
      if (isPropertyAction(action)) {
        propertyAction(statement, action, verb);
        return;
      }
      if (action._tag === "SetRule") {
        if (alteredTable(target, verb) !== undefined) {
          setRuleState(target, verb, action);
        }
        return;
      }
      if (action._tag === "SetTriggerState") {
        if (alteredTable(target, verb) !== undefined) {
          const refusal = setTriggerState(
            structure,
            target,
            action.trigger,
            action.mode,
            statement.only === true,
          );
          if (refusal !== undefined) {
            refused(target, verb, refusal);
          }
        }
        return;
      }
      if (action._tag === "AddConstraintUsingIndex") {
        if (action.name !== undefined && nameTooLong(action.name)) {
          report(
            target,
            "NameTooLong",
            `Name ${JSON.stringify(action.name)} in table ${label} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          );
        }
        if (alteredTable(target, verb) !== undefined) {
          const problem = addKeyUsingIndex(structure, key, action);
          if (problem !== undefined) {
            refused(target, verb, problem);
          }
        }
        return;
      }
      if (isColumnChange(action)) {
        alterTableColumn(statement, action, verb, before);
        return;
      }
      if (action._tag !== "AddConstraint" && action._tag !== "SetDefault") {
        rewriteTableAction(statement, action, verb);
        return;
      }
      if (action._tag === "AddConstraint" && action.constraint._tag === "NotNull") {
        const { column, name } = action.constraint;
        const model = tableConstraintModel(action.constraint);
        for (const written of [
          ...(statement.schema === undefined ? [] : [statement.schema]),
          statement.table,
          column,
          ...constraintNames(model),
        ]) {
          if (nameTooLong(written)) {
            report(
              target,
              "NameTooLong",
              `Name ${JSON.stringify(written)} in table ${label} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
            );
          }
        }
        if (alteredTable(target, verb) !== undefined) {
          const problem = addNotNull(structure, key, column, model);
          if (problem !== undefined) {
            refused(target, verb, problem);
            if (name !== undefined) {
              failed.add(missingConstraint(key, name));
            }
          }
        }
        return;
      }
      const written =
        action._tag === "AddConstraint" && action.constraint._tag === "Check"
          ? {
              ...action.constraint,
              expression: calls(
                target,
                "check",
                `a CHECK constraint of table ${label}`,
                action.constraint.expression,
                undefined,
                () => relations.get(key),
              ),
            }
          : action._tag === "AddConstraint" && action.constraint._tag === "Exclude"
            ? {
                ...action.constraint,
                elements: action.constraint.elements.map((item) => ({
                  ...item,
                  expression: calls(
                    target,
                    "index expression",
                    `an EXCLUDE constraint of table ${label}`,
                    item.expression,
                    undefined,
                    () => relations.get(key),
                  ),
                })),
                ...(action.constraint.where === undefined
                  ? {}
                  : {
                      where: calls(
                        target,
                        "index predicate",
                        `the predicate of an EXCLUDE constraint of table ${label}`,
                        action.constraint.where,
                        undefined,
                        () => relations.get(key),
                      ),
                    }),
              }
            : action._tag === "AddConstraint"
              ? action.constraint
              : undefined;
      const addedTypes: ColumnTypes = (column) =>
        relations.get(key)?.columns.find((item) => item.name === column)?.dataType as unknown as
          | DataType
          | undefined;
      const model =
        action._tag === "AddConstraint"
          ? tableConstraintModel(
              written!,
              addedTypes,
              written?._tag === "Exclude" ? indexLike(written.method) : undefined,
              classScope(),
            )
          : columnConstraintModel({
              _tag: "Default",
              expression: calls(
                target,
                "default",
                `the default of column ${action.column}`,
                action.expression,
                action.column,
              ),
            });
      if (action._tag === "AddConstraint") {
        scan(target, `table ${label}`, action.constraint);
      }
      for (const name of [
        ...(statement.schema === undefined ? [] : [statement.schema]),
        statement.table,
        ...(action._tag === "AddConstraint" ? constraintNames(model) : [action.column]),
      ]) {
        if (nameTooLong(name)) {
          report(
            target,
            "NameTooLong",
            `Name ${JSON.stringify(name)} in table ${label} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          );
        }
      }
      if (model.kind === "ForeignKey") {
        uses.foreignKeys({
          columns: [],
          constraints: [model],
          identity: target,
          name: target.name,
          options: {},
        });
      }
      const table = alteredTable(target, verb);
      if (table === undefined) {
        return;
      }
      if (action._tag === "SetDefault") {
        const columns = table.columns ?? [];
        const index = columns.findIndex((column) => column.name === action.column);
        if (index < 0) {
          refused(target, verb, {
            code: "UndeclaredColumn",
            column: action.column,
            missing: missingColumn(key, action.column),
            reason: `table ${label} does not declare column ${action.column}`,
          });
          return;
        }
        const column = columns[index]!;
        const kinds = (column.constraints ?? []).map((item) => item.kind);
        const reason = kinds.includes("Identity")
          ? "is an identity column, which cannot have a default"
          : kinds.includes("Generated")
            ? "is a generated column, which cannot have a default"
            : undefined;
        if (reason !== undefined) {
          report(
            target,
            "InvalidColumnDefault",
            `ALTER TABLE ${label} sets the default of column ${action.column}, which ${reason}`,
            action.column,
          );
          return;
        }
        const resolved = resolveDefault(target, model, action.column);
        // As in PostgreSQL, a new default replaces the one the column has.
        const constraints = kinds.includes("Default")
          ? column.constraints.map((item) => (item.kind === "Default" ? resolved : item))
          : [...column.constraints, resolved];
        relations.set(key, {
          ...table,
          columns: columns.map((item, at) => (at === index ? { ...item, constraints } : item)),
        });
        return;
      }
      const refusedIndex =
        action._tag === "AddConstraint"
          ? constraintIndexRefusal(
              action.constraint,
              action.constraint._tag === "Exclude"
                ? indexLike(action.constraint.method)
                : undefined,
            )
          : undefined;
      if (refusedIndex !== undefined) {
        report(target, "IncompatibleChange", `ALTER TABLE ${label}: ${refusedIndex}`);
        return;
      }
      const added = action._tag === "AddConstraint" ? action.constraint : undefined;
      const problems =
        added?._tag === "Exclude"
          ? excludeProblemsOf(added, addedTypes)
          : added?._tag === "Unique" || added?._tag === "PrimaryKey"
            ? temporalKeyProblemsOf(added, addedTypes)
            : [];
      for (const problem of problems) {
        report(target, problem.code, `ALTER TABLE ${label}: ${problem.message}`, problem.column);
      }
      if (problems.length > 0) {
        return;
      }
      const name = model.properties.name;
      const declared = [
        ...(table.constraints ?? []),
        ...(table.columns ?? []).flatMap((column) => column.constraints ?? []),
      ].some((item) => name !== undefined && item.properties.name === name);
      if (declared) {
        report(
          target,
          "DuplicateConstraintName",
          `ALTER TABLE ${label} adds constraint ${JSON.stringify(name)}, which the table already declares`,
        );
        return;
      }
      const next = { ...table, constraints: [...(table.constraints ?? []), model] };
      const problem = addedConstraintProblem(structure, table, next, [{ constraint: model }]);
      if (problem !== undefined) {
        refused(target, verb, problem);
        if (typeof name === "string") {
          failed.add(missingConstraint(key, name));
        }
        return;
      }
      relations.set(key, next);
    };
    /**
     * One `ALTER TABLE`, all or none (ADR 0056 Decision 7): the actions apply in PostgreSQL's pass
     * order, and at the first refusal the structure returns to what the statement found, so that
     * only that refusal is reported.
     */
    const alterTable = (statement: AlterTable, before: number) => {
      const key = tableKey(relationIdentity(statement.schema, statement.table));
      if (
        statement.ifExists === true &&
        relationKindOf(structure, key) === undefined &&
        externalTable(structure, key) === undefined
      ) {
        return;
      }
      if (refusedAsForeign(statement) || refusedBeforeApplying(statement)) {
        return;
      }
      const start = diagnostics.length;
      const saved = {
        comments: new Map(comments),
        failed: new Set(failed),
        indexes: new Map(indexes),
        origin: new Map(origin),
        policies: new Map(policies),
        relations: new Map(relations),
        rules: new Map(rules),
        sequences: new Map(sequences),
        statistics: new Map(statistics),
        tableIndexes: new Map([...tableIndexes].map(([name, list]) => [name, [...list]])),
        triggers: new Map(triggers),
        views: new Map(views),
      };
      for (const { action } of applicationOrder(statement)) {
        const mark = diagnostics.length;
        const known = new Set(failed);
        const pre = relations.get(key);
        if (
          !refusedByTypedTable(statement, action) &&
          !refusedByPartitioning(statement, action) &&
          !refusedByInheritance(statement, action)
        ) {
          alterAction(statement, action, before);
          if (diagnostics.slice(mark).every((item) => item.code === "NameTooLong")) {
            descend(statement, action, pre, before);
          }
        }
        // A too-long name is reported and the action still applies; any other report refuses it.
        if (diagnostics.slice(mark).every((item) => item.code === "NameTooLong")) {
          continue;
        }
        const refusal = diagnostics.slice(mark);
        const added = [...failed].filter((item) => !known.has(item));
        diagnostics.length = start;
        diagnostics.push(...refusal);
        restoreMap(comments, saved.comments);
        restoreMap(indexes, saved.indexes);
        restoreMap(origin, saved.origin);
        restoreMap(relations, saved.relations);
        restoreMap(policies, saved.policies);
        restoreMap(statistics, saved.statistics);
        restoreMap(rules, saved.rules);
        restoreMap(sequences, saved.sequences);
        restoreMap(tableIndexes, saved.tableIndexes);
        restoreMap(triggers, saved.triggers);
        restoreMap(views, saved.views);
        failed.clear();
        [...saved.failed, ...added].forEach((item) => failed.add(item));
        return;
      }
    };
    // Triggers by target and name, which together identify one (ADR 0027 Decision 2).
    const triggers = new Map<string, DatabaseTrigger>(from?.triggers);
    const createTrigger = (statement: CreateTrigger) => {
      const target = relationIdentity(statement.schema, statement.table);
      const key = tableKey(target);
      const name = `${target.schema}.${target.name}`;
      const label = `Trigger ${statement.name} on ${name}`;
      const table = relations.get(key);
      const view = views.get(key);
      if (view !== undefined && isMaterialized(view)) {
        report(
          target,
          "InvalidTrigger",
          `${label}: ${name} is a materialized view, which cannot have triggers`,
        );
        return;
      }
      if (table === undefined && view === undefined) {
        const other = indexes.has(key) ? "an index" : sequences.has(key) ? "a sequence" : undefined;
        consult?.(`relation:${key}`);
        const later = statements.some(
          (item) =>
            (item._tag === "CreateTable" ||
              item._tag === "CreateTableAs" ||
              item._tag === "CreateView") &&
            tableKey(relationIdentity(item.schema, item.name)) === key,
        );
        // External tables resolve in any order (ADR 0024 Decision 3).
        if (structure.externalTables.some((item) => tableKey(item.identity) === key)) {
          report(
            target,
            "ExternalTriggerTarget",
            `Trigger ${statement.name} on ${name} cannot be created: ${name} is external, and a trigger on it would alter an object outside the managed scope`,
          );
        } else if (other !== undefined) {
          report(
            target,
            "InvalidTrigger",
            `${label}: ${name} is ${other}, which cannot have triggers`,
          );
        } else {
          report(
            target,
            "UndeclaredTable",
            `${label}: no earlier CREATE TABLE or CREATE VIEW declares ${name}${later ? `; ${name} is declared later` : ""}`,
          );
        }
        return;
      }
      if (statement.from !== undefined) {
        const referenced = relationIdentity(statement.from.schema, statement.from.name);
        const referencedKey = tableKey(referenced);
        consult?.(`relation:${referencedKey}`);
        if (
          !relations.has(referencedKey) &&
          !views.has(referencedKey) &&
          !structure.externalTables.some((item) => tableKey(item.identity) === referencedKey)
        ) {
          report(
            target,
            "UndeclaredTable",
            `${label}: no earlier CREATE TABLE or CREATE VIEW declares ${referenced.schema}.${referenced.name}, the FROM relation of the constraint trigger`,
          );
          return;
        }
      }
      scan(target, `the WHEN condition of ${label}`, statement.when);
      const { problems, trigger } = triggerModel(
        statement,
        table === undefined ? { kind: "view", view: view! } : { kind: "table", table },
        callScope,
      );
      for (const problem of problems) {
        report(target, problem.code, problem.message, problem.column);
      }
      const transitions = trigger.definition as {
        readonly level?: string;
        readonly newTable?: string;
        readonly oldTable?: string;
      };
      if (
        isPartitioned(table) &&
        transitions.level === "row" &&
        (transitions.newTable !== undefined || transitions.oldTable !== undefined)
      ) {
        // PostgreSQL 18 (checked natively): its message names the table, with the detail that
        // ROW triggers with transition tables are not supported on partitioned tables.
        report(
          target,
          "InvalidTrigger",
          `${label}: ${JSON.stringify(target.name)} is a partitioned table; ROW triggers with transition tables are not supported on partitioned tables`,
        );
        return;
      }
      const identity = JSON.stringify([key, statement.name]);
      const existing = triggers.get(identity);
      // PostgreSQL 18.7 (checked natively): OR REPLACE replaces a user trigger of any definition,
      // and refuses a constraint trigger and the clone a partitioned parent gives.
      const notReplaceable =
        existing === undefined
          ? undefined
          : !statement.orReplace
            ? `trigger "${statement.name}" for relation "${target.name}" already exists`
            : isTriggerClone(existing)
              ? `trigger "${statement.name}" for relation "${target.name}" is an internal or a child trigger`
              : (existing.definition as { readonly constraint?: unknown }).constraint !== undefined
                ? `trigger "${statement.name}" for relation "${target.name}" is a constraint trigger`
                : undefined;
      if (notReplaceable !== undefined) {
        report(target, "DuplicateTrigger", `${label}: ${notReplaceable}`);
        return;
      }
      // A row trigger of a partitioned table is cloned to its partitions, which refuse a trigger
      // of the same name (ADR 0056 Decision 5.8); a replaced one gives new clones.
      const replacedClones =
        existing === undefined ? [] : triggerClonesOf(structure, key, statement.name);
      replacedClones.forEach((clone) =>
        triggers.delete(JSON.stringify([tableKey(clone.target), clone.name])),
      );
      const plan = isPartitioned(table)
        ? triggerClonePlan(structure, key, [trigger])
        : { clones: [] };
      if ("refusal" in plan) {
        replacedClones.forEach((clone) =>
          triggers.set(JSON.stringify([tableKey(clone.target), clone.name]), clone),
        );
        report(target, plan.refusal.code, `${label}: ${plan.refusal.reason}`);
        return;
      }
      // PostgreSQL replaces the row of the trigger, which is enabled in `origin` mode again; the
      // comment stays, and the dependency on an extension goes.
      triggers.set(identity, trigger);
      addTriggerClones(structure, plan.clones);
    };
    // Event triggers, by name (ADR 0061 Decision 10.3). They fire nothing in replay (Decision 10.4).
    const eventTriggers = new Map<string, DatabaseEventTrigger>(from?.eventTriggers);
    const publications = new Map<string, DatabasePublication>(from?.publications);
    const subscriptions = new Map<string, DatabaseSubscription>(from?.subscriptions);
    const createEventTrigger = (statement: CreateEventTrigger) => {
      const made = eventTriggerModel(statement, callScope, eventTriggers.has(statement.name));
      if ("refusal" in made) {
        report({ name: statement.name }, made.refusal.code, made.refusal.message);
        return;
      }
      eventTriggers.set(statement.name, made.trigger);
    };
    const alterEventTrigger = (statement: AlterEventTrigger) => {
      const identity = { name: statement.name };
      const verb =
        statement._tag === "AlterEventTriggerRename"
          ? `ALTER EVENT TRIGGER ${statement.name} RENAME TO ${statement.to}`
          : `ALTER EVENT TRIGGER ${statement.name}`;
      const found = eventTriggers.get(statement.name);
      if (found === undefined) {
        report(
          identity,
          "UndeclaredEventTrigger",
          `${verb}: event trigger ${JSON.stringify(statement.name)} does not exist, or no earlier CREATE EVENT TRIGGER declares it`,
        );
        return;
      }
      switch (statement._tag) {
        case "AlterEventTriggerState":
          eventTriggers.set(statement.name, withEventTriggerState(found, statement.mode));
          return;
        case "AlterEventTriggerOwner":
          eventTriggers.set(
            statement.name,
            withEventTriggerOwner(found, isOwnerWord(statement.role) ? undefined : statement.role),
          );
          return;
        case "AlterEventTriggerRename":
          // Renaming to its own name is a duplicate too (PostgreSQL 18.7, checked natively).
          if (eventTriggers.has(statement.to)) {
            report(
              identity,
              "DuplicateEventTrigger",
              `${verb}: event trigger ${JSON.stringify(statement.to)} already exists`,
            );
            return;
          }
          eventTriggers.delete(statement.name);
          eventTriggers.set(statement.to, { ...found, name: statement.to });
          moveSlot(
            comments,
            slotOf("eventTrigger", statement.name),
            slotOf("eventTrigger", statement.to),
          );
          return;
      }
    };
    const dropEventTrigger = (statement: DropEventTrigger) => {
      if (eventTriggers.delete(statement.name) || statement.ifExists === true) {
        return;
      }
      report(
        { name: statement.name },
        "UndeclaredEventTrigger",
        `DROP EVENT TRIGGER ${statement.name}: event trigger ${JSON.stringify(statement.name)} does not exist, or no earlier CREATE EVENT TRIGGER declares it`,
      );
    };
    // Languages (ADR 0073 Decisions 6.1 and 6.2). `CREATE LANGUAGE` without a handler is `CREATE EXTENSION`.
    const languageShapes = {
      handler: { arguments: [], result: "language_handler" },
      inline: { arguments: ["internal"] },
      validator: { arguments: ["oid"] },
    } as const;
    const createLanguage = (statement: CreateLanguage) => {
      const identity = { name: statement.name };
      const verb = `CREATE LANGUAGE ${statement.name}`;
      if (statement.handler === undefined) {
        createExtension({
          _tag: "CreateExtension",
          ifNotExists: statement.orReplace === true,
          name: statement.name,
        });
        return;
      }
      // PostgreSQL looks the functions up in this order, before it looks at the name.
      const found: {
        -readonly [K in "handler" | "inline" | "validator"]?: LanguageFunctionReference;
      } = {};
      for (const role of ["handler", "inline", "validator"] as const) {
        const written = statement[role];
        if (written === undefined) {
          continue;
        }
        const resolved = resolveLanguageFunction(
          written,
          languageShapes[role],
          callScope,
          isDeclaredExtension(defaultExtension.name),
        );
        if (resolved.problem !== undefined) {
          report(identity, resolved.problem.code, `${verb}: ${resolved.problem.message}`);
          return;
        }
        found[role] = resolved.function!;
      }
      const existing = languageSource(statement.name, languageScope());
      const replaced = existing?.kind === "declared" ? existing.language : undefined;
      if (existing !== undefined && !(statement.orReplace === true && replaced !== undefined)) {
        report(
          identity,
          "DuplicateLanguage",
          `${verb}: language "${statement.name}" already exists`,
        );
        return;
      }
      languages.set(
        statement.name,
        languageModel(statement, { ...found, handler: found.handler! }, replaced),
      );
    };
    // Access methods (ADR 0073 Decision 6.3): `h(internal)` returns the handler type of the kind.
    const accessMethodShapes = {
      index: { arguments: ["internal"], result: "index_am_handler" },
      table: { arguments: ["internal"], result: "table_am_handler" },
    } as const;
    const createAccessMethod = (statement: CreateAccessMethod) => {
      const identity = { name: statement.name };
      const verb = `CREATE ACCESS METHOD ${statement.name}`;
      // PostgreSQL looks the name up before the handler.
      if (accessMethodSource(statement.name, accessMethodScope()) !== undefined) {
        report(
          identity,
          "DuplicateAccessMethod",
          `${verb}: access method "${statement.name}" already exists`,
        );
        return;
      }
      const resolved = resolveLanguageFunction(
        statement.handler,
        accessMethodShapes[statement.kind],
        callScope,
        isDeclaredExtension(defaultExtension.name),
      );
      if (resolved.problem !== undefined) {
        report(identity, resolved.problem.code, `${verb}: ${resolved.problem.message}`);
        return;
      }
      accessMethods.set(
        statement.name,
        accessMethodModel(statement.name, statement.kind, resolved.function!),
      );
    };
    const dropAccessMethod = (statement: DropAccessMethod) => {
      const identity = { name: statement.name };
      const verb = `DROP ACCESS METHOD ${statement.name}`;
      const source = accessMethodSource(statement.name, accessMethodScope());
      if (source === undefined) {
        if (statement.ifExists !== true) {
          report(
            identity,
            "UndeclaredAccessMethod",
            `${verb}: access method "${statement.name}" does not exist`,
          );
        }
        return;
      }
      if (source.kind !== "declared") {
        report(
          identity,
          "DependentObject",
          `${verb}: cannot drop access method ${statement.name} because ${source.kind === "builtin" ? "it is required by the database system" : `extension ${source.extension} requires it`}`,
        );
        return;
      }
      const refusal = dropAccessMethodDependents(
        structure,
        source.method,
        statement.cascade === true,
      );
      if (refusal !== undefined) {
        refused(identity, verb, refusal);
        return;
      }
      accessMethods.delete(statement.name);
    };
    // Conversions (ADR 0073 Decisions 5.4 to 5.6), in the order of PostgreSQL's `CreateConversionCommand`
    // and `ConversionCreate`. The conversion function is not called, as PostgreSQL calls it at creation.
    const createConversion = (statement: CreateConversion) => {
      const identity = statementIdentity(statement);
      const label = `${identity.schema}.${identity.name}`;
      const verb = `CREATE ${statement.default === true ? "DEFAULT " : ""}CONVERSION ${label}`;
      if (nameTooLong(identity.name)) {
        report(
          identity,
          "NameTooLong",
          `Name ${JSON.stringify(identity.name)} in conversion ${label} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
        );
      }
      if (!namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          missingSchema(statement.schema, identity.schema, `Conversion ${label}`),
        );
        return;
      }
      const source = conversionEncoding(statement.source, "source");
      if ("problem" in source) {
        report(identity, "IncompatibleChange", `${verb}: ${source.problem}`);
        return;
      }
      const destination = conversionEncoding(statement.destination, "destination");
      if ("problem" in destination) {
        report(identity, "IncompatibleChange", `${verb}: ${destination.problem}`);
        return;
      }
      // PostgreSQL refuses it before it looks at the function.
      if (source.name === "SQL_ASCII" || destination.name === "SQL_ASCII") {
        report(
          identity,
          "IncompatibleChange",
          `${verb}: encoding conversion to or from "SQL_ASCII" is not supported`,
        );
        return;
      }
      const resolved = resolveLanguageFunction(
        statement.function,
        conversionFunctionShape,
        callScope,
        isDeclaredExtension(defaultExtension.name),
      );
      if (resolved.problem !== undefined) {
        report(identity, resolved.problem.code, `${verb}: ${resolved.problem.message}`);
        return;
      }
      const key = tableKey(identity);
      if (conversions.has(key)) {
        report(
          identity,
          "DuplicateConversion",
          `${verb}: conversion ${JSON.stringify(identity.name)} already exists`,
        );
        return;
      }
      // Only CREATE checks the default (Decision 5.6): SET SCHEMA and RENAME TO may leave two.
      if (
        statement.default === true &&
        hasDefaultConversion(identity.schema!, source.name, destination.name, conversions)
      ) {
        report(
          identity,
          "DuplicateConversion",
          `${verb}: default conversion for ${source.name} to ${destination.name} already exists`,
        );
        return;
      }
      conversions.set(
        key,
        conversionModel(identity, {
          default: statement.default === true,
          destination: destination.name,
          function: resolved.function!,
          source: source.name,
        }),
      );
    };
    /** The conversion a statement names, after reporting why it names none. */
    const namedConversion = (
      statement: AlterConversion | DropConversion,
      verb: string,
      quiet: boolean,
    ): DatabaseConversion | "builtin" | undefined => {
      const identity = statementIdentity(statement);
      if (
        statement.schema !== undefined &&
        statement.schema !== "pg_catalog" &&
        !namespaces.has(statement.schema)
      ) {
        if (!quiet) {
          report(
            identity,
            "UndeclaredNamespace",
            `${verb}: schema ${JSON.stringify(statement.schema)} does not exist, or no earlier statement declares it`,
          );
        }
        return undefined;
      }
      const found = conversionSource(statement, conversions);
      if (found === undefined) {
        if (!quiet) {
          report(
            identity,
            "UndeclaredConversion",
            `${verb}: conversion ${JSON.stringify(statement.name)} does not exist`,
          );
        }
        return undefined;
      }
      return found.kind === "builtin" ? "builtin" : found.conversion;
    };
    const alterConversion = (statement: AlterConversion) => {
      const identity = statementIdentity(statement);
      const label = `${identity.schema}.${identity.name}`;
      const verb =
        statement._tag === "AlterConversionRename"
          ? `ALTER CONVERSION ${label} RENAME TO ${statement.target}`
          : statement._tag === "AlterConversionSetSchema"
            ? `ALTER CONVERSION ${label} SET SCHEMA ${statement.target}`
            : `ALTER CONVERSION ${label} OWNER TO`;
      const found = namedConversion(statement, verb, false);
      if (found === undefined) {
        return;
      }
      if (found === "builtin") {
        // A built-in conversion is no object of a schema file (Decision 5.5).
        report(
          identity,
          "UndeclaredConversion",
          `${verb}: conversion ${JSON.stringify(statement.name)} is built in, which no schema file declares`,
        );
        return;
      }
      const key = tableKey(found.identity);
      if (statement._tag === "AlterConversionOwner") {
        conversions.set(
          key,
          withConversionOwner(found, isOwnerWord(statement.role) ? undefined : statement.role),
        );
        return;
      }
      const renamed = statement._tag === "AlterConversionRename";
      const moved = relationIdentity(
        renamed ? found.identity.schema : statement.target,
        renamed ? statement.target : found.identity.name,
      );
      if (!renamed && !namespaces.has(moved.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          `${verb}: schema ${JSON.stringify(moved.schema)} does not exist, or no earlier statement declares it`,
        );
        return;
      }
      // A move into its own schema changes nothing; a rename to its own name is a duplicate.
      if (!renamed && tableKey(moved) === key) {
        return;
      }
      // Only the name is checked, not the default of the encodings (Decision 5.6).
      if (conversions.has(tableKey(moved))) {
        report(
          identity,
          "DuplicateConversion",
          `${verb}: conversion ${JSON.stringify(moved.name)} already exists in schema ${JSON.stringify(moved.schema)}`,
        );
        return;
      }
      conversions.delete(key);
      conversions.set(tableKey(moved), movedConversion(found, moved));
    };
    const dropConversion = (statement: DropConversion) => {
      const identity = statementIdentity(statement);
      const verb = `DROP CONVERSION ${identity.schema}.${identity.name}`;
      const found = namedConversion(statement, verb, statement.ifExists === true);
      if (found === undefined) {
        return;
      }
      if (found === "builtin") {
        report(
          identity,
          "DependentObject",
          `${verb}: cannot drop conversion ${statement.name} because it is required by the database system`,
        );
        return;
      }
      conversions.delete(tableKey(found.identity));
    };
    // Operators (ADR 0073 Decisions 3.1 and 3.2), in the order of PostgreSQL's `DefineOperator`,
    // `OperatorCreate` and `AlterOperator`. The functions are not called.
    const operatorContext = {
      extensions: extensionScope,
      hasNamespace: (schema: string) => namespaces.has(schema),
    };
    const operandValue = (operand: OperandType | undefined): SchemaValue | undefined =>
      operand === undefined ? undefined : (typeValue(operand.type as never, []) as SchemaValue);
    const operandTypes = (operator: Pick<DatabaseOperator, "left" | "right">) =>
      operatorOperands(operator);
    /** Resolves an estimator `written`, as `ValidateRestrictionEstimator` and `ValidateJoinEstimator` do. */
    const estimator = (
      written: { readonly name: string; readonly schema?: string },
      role: "join" | "restriction",
    ): { readonly function: OperatorReference } | OperatorProblem => {
      const resolved = resolveOperatorFunction(
        written,
        role === "join" ? joinTypes : restrictTypes,
        callScope,
      );
      if (resolved.problem !== undefined) {
        return resolved.problem;
      }
      return returnsCatalogType(resolved.result, "float8")
        ? { function: resolved.function! }
        : {
            code: "IncompatibleChange",
            message: `${role} estimator function ${operatorText(written)} must return type float8`,
          };
    };
    const createOperator = (statement: CreateOperator) => {
      const identity = statementIdentity(statement);
      const verb = `CREATE OPERATOR ${operatorText(statement)}`;
      if (!namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          missingSchema(statement.schema, identity.schema, `Operator ${statement.name}`),
        );
        return;
      }
      const invalid = (message: string) =>
        report(identity, "IncompatibleChange", `${verb}: ${message}`);
      if (statement.function === undefined) {
        invalid("operator function must be specified");
        return;
      }
      const left = operandValue(statement.left);
      const right = operandValue(statement.right);
      if (right === undefined) {
        invalid(
          left === undefined
            ? "operator argument types must be specified"
            : "operator right argument type must be specified. Postfix operators are not supported.",
        );
        return;
      }
      const operands = operandTypes({ ...(left === undefined ? {} : { left }), right });
      const resolved = resolveOperatorFunction(
        statement.function,
        operands.left === undefined ? [operands.right] : [operands.left, operands.right],
        callScope,
      );
      if (resolved.problem !== undefined) {
        report(identity, resolved.problem.code, `${verb}: ${resolved.problem.message}`);
        return;
      }
      const definition: Record<string, SchemaValue> = { [operatorFunctionKey]: resolved.function! };
      for (const [written, role, key] of [
        [statement.restrict, "restriction", restrictKey],
        [statement.join, "join", joinKey],
      ] as const) {
        if (written === undefined) {
          continue;
        }
        const found = estimator(written, role);
        if ("code" in found) {
          report(identity, found.code, `${verb}: ${found.message}`);
          return;
        }
        definition[key] = found.function;
      }
      if (statement.hashes === true) {
        definition[hashesKey] = true;
      }
      if (statement.merges === true) {
        definition[mergesKey] = true;
      }
      const model = operatorModel(identity, left, right, definition);
      const problem = operatorParamsProblem(model, resolved.result, {
        commutator: statement.commutator !== undefined,
        negator: statement.negator !== undefined,
      });
      if (problem !== undefined) {
        report(identity, problem.code, `${verb}: ${problem.message}`);
        return;
      }
      const key = operatorKey(model);
      const existing = operators.get(key);
      if (existing !== undefined && !isShellOperator(existing)) {
        report(identity, "DuplicateOperator", `${verb}: operator ${statement.name} already exists`);
        return;
      }
      // A shell keeps the links that other operators gave it (`OperatorCreate` fills it in); a link
      // written to another operator is refused, as the engine does.
      for (const [which, link, linkKey] of [
        ["commutator", statement.commutator, commutatorKey],
        ["negator", statement.negator, negatorKey],
      ] as const) {
        const kept = existing === undefined ? undefined : operatorReference(existing, linkKey);
        if (
          kept !== undefined &&
          link !== undefined &&
          (kept.name !== link.name || kept.schema !== (link.schema ?? defaultNamespace))
        ) {
          report(
            identity,
            "IncompatibleChange",
            `${verb}: ${which} operator ${kept.name} is already the ${which} of operator ${statement.name}`,
          );
          return;
        }
      }
      // A completed shell keeps its key, so the current role is recorded here (H3).
      const retained =
        existing === undefined
          ? model
          : withOperatorOwner(
              [commutatorKey, negatorKey].reduce((made, linkKey) => {
                const kept = operatorReference(existing, linkKey);
                return kept === undefined ? made : withOperatorKey(made, linkKey, kept);
              }, model),
              running?.current,
            );
      let next: ReadonlyMap<string, DatabaseOperator> = new Map(operators).set(key, retained);
      for (const [which, link] of [
        ["commutator", statement.commutator],
        ["negator", statement.negator],
      ] as const) {
        if (link === undefined) {
          continue;
        }
        const linked = linkOperator(next, key, which, link, operatorContext);
        if ("problem" in linked) {
          report(identity, linked.problem.code, `${verb}: ${linked.problem.message}`);
          return;
        }
        next = linked.operators;
      }
      next.forEach((value, at) => operators.set(at, value));
    };
    /** The operator a statement names, or "builtin" for one a schema file cannot change, after reporting why it names none. */
    const namedOperator = (
      written: OperatorSignature,
      verb: string,
      quiet: boolean,
    ): DatabaseOperator | "builtin" | undefined => {
      const identity = relationIdentity(written.schema, written.name);
      const operands = operandTypes({
        ...(written.left === undefined ? {} : { left: operandValue(written.left)! }),
        right: operandValue(written.right)!,
      });
      // A schema that does not exist holds no operator: PostgreSQL says so, not 3F000.
      const found =
        written.schema !== undefined &&
        written.schema !== "pg_catalog" &&
        !namespaces.has(written.schema)
          ? undefined
          : operatorSource(written, operands, operators, extensionScope);
      if (found === undefined) {
        if (!quiet) {
          report(
            identity,
            "UndeclaredOperator",
            `${verb}: operator does not exist: ${operatorSignature(operatorText(written), operands)}`,
          );
        }
        return undefined;
      }
      return found.kind === "declared" ? found.operator : "builtin";
    };
    const alterOperator = (statement: AlterOperator) => {
      const identity = statementIdentity(statement);
      const verb = `ALTER OPERATOR ${operatorText(statement)}`;
      const found = namedOperator(statement, verb, false);
      if (found === undefined) {
        return;
      }
      if (found === "builtin") {
        // A built-in or extension operator is no object of a schema file.
        report(
          identity,
          "UndeclaredOperator",
          `${verb}: operator ${statement.name} is built in or provided by an extension, which no schema file declares`,
        );
        return;
      }
      const key = operatorKey(found);
      if (statement._tag === "AlterOperatorOwner") {
        operators.set(
          key,
          withOperatorOwner(found, isOwnerWord(statement.role) ? undefined : statement.role),
        );
        return;
      }
      if (statement._tag === "AlterOperatorSetSchema") {
        if (!namespaces.has(statement.target)) {
          report(
            identity,
            "UndeclaredNamespace",
            `${verb}: schema ${JSON.stringify(statement.target)} does not exist, or no earlier statement declares it`,
          );
          return;
        }
        if (statement.target === found.identity.schema) {
          return;
        }
        const moved = movedOperator(found, statement.target);
        if (operators.has(operatorKey(moved))) {
          report(
            identity,
            "DuplicateOperator",
            `${verb}: operator ${statement.name} already exists in schema ${JSON.stringify(statement.target)}`,
          );
          return;
        }
        // The expressions that use it keep meaning it (PostgreSQL holds them by OID).
        const followers = followOperatorUses(structure, found, statement.target);
        if (followers.conflicts.length > 0) {
          report(
            identity,
            "NotModelledYet",
            `${verb}: ${[...new Set(followers.conflicts)].join(", ")} use an operator named ${statement.name} that may be another one, which the model does not tell: the uses cannot follow the move`,
          );
          return;
        }
        followers.commit();
        followOperator(operatorFamilies, found, statement.target);
        moveOperator(operators, key, statement.target);
        return;
      }
      // `SET ( … )`: the attributes in PostgreSQL's order, all or none.
      const resolvedFunction = resolveOperatorFunction(
        operatorReference(found, operatorFunctionKey)!,
        operatorFunctionTypes(found, operatorFunctionKey),
        callScope,
      );
      let next: ReadonlyMap<string, DatabaseOperator> = operators;
      let current = found;
      const fail = (problem: OperatorProblem) =>
        report(identity, problem.code, `${verb}: ${problem.message}`);
      for (const [written, role, definitionKey] of [
        [statement.restrict, "restriction", restrictKey],
        [statement.join, "join", joinKey],
      ] as const) {
        if (written === undefined) {
          continue;
        }
        if (written === null) {
          current = withOperatorKey(current, definitionKey, undefined);
          continue;
        }
        const resolved = estimator(written, role);
        if ("code" in resolved) {
          fail(resolved);
          return;
        }
        current = withOperatorKey(current, definitionKey, resolved.function);
      }
      for (const [flag, definitionKey] of [
        [statement.hashes, hashesKey],
        [statement.merges, mergesKey],
      ] as const) {
        if (flag === true) {
          current = withOperatorKey(current, definitionKey, true);
        }
      }
      const problem = operatorParamsProblem(current, resolvedFunction.result, {
        commutator: statement.commutator !== undefined,
        negator: statement.negator !== undefined,
      });
      if (problem !== undefined) {
        fail(problem);
        return;
      }
      next = new Map(next).set(key, current);
      for (const [which, link] of [
        ["commutator", statement.commutator],
        ["negator", statement.negator],
      ] as const) {
        if (link === undefined) {
          continue;
        }
        const set = operatorReference(current, which === "commutator" ? commutatorKey : negatorKey);
        const wanted = link.schema ?? defaultNamespace;
        if (set !== undefined && (set.name !== link.name || set.schema !== wanted)) {
          fail({
            code: "IncompatibleChange",
            message: `operator attribute "${which}" cannot be changed if it has already been set`,
          });
          return;
        }
        const linked = linkOperator(next, key, which, link, operatorContext, false);
        if ("problem" in linked) {
          fail(linked.problem);
          return;
        }
        next = linked.operators;
      }
      next.forEach((value, at) => operators.set(at, value));
    };
    const dropOperator = (statement: DropOperator) => {
      const found: DatabaseOperator[] = [];
      for (const item of statement.operators) {
        const verb = `DROP OPERATOR ${operatorText(item)}`;
        const identity = relationIdentity(item.schema, item.name);
        const named = namedOperator(item, verb, statement.ifExists === true);
        if (named === undefined) {
          if (statement.ifExists === true) {
            continue;
          }
          return;
        }
        if (named === "builtin") {
          report(
            identity,
            "DependentObject",
            `${verb}: cannot drop operator ${operatorDescription(item.name, operandTypes({ ...(item.left === undefined ? {} : { left: operandValue(item.left)! }), right: operandValue(item.right)! }))} because it is required by the database system`,
          );
          return;
        }
        found.push(named);
      }
      const refusal = dropOperators(
        structure,
        new Map(found.map((item) => [operatorKey(item), describedOperator(item)])),
        statement.cascade === true,
      );
      if (refusal !== undefined) {
        const [first] = statement.operators;
        refused(
          relationIdentity(first!.schema, first!.name),
          `DROP OPERATOR ${operatorText(first!)}`,
          refusal,
        );
      }
    };
    // Operator families and classes (ADR 0073 Decisions 4.1, 4.2 and 14.4), in the order of
    // PostgreSQL's `DefineOpFamily`, `DefineOpClass`, `AlterOpFamily` and `RemoveOpClassById`.
    const familyScope = (): FamilyScope => ({
      calls: callScope,
      extensions: extensionScope,
      families: operatorFamilies,
      hasNamespace: (schema) => namespaces.has(schema),
      methods: accessMethodScope(),
      operators,
      typeOf: (operand) => typeValue(operand.type as never, []) as SchemaValue,
    });
    const settleFamilies = (statement: Statement, outcome: Outcome) => {
      if ("families" in outcome) {
        operatorFamilies.clear();
        outcome.families.forEach((family, key) => operatorFamilies.set(key, family));
      } else if ("problem" in outcome) {
        report(statementIdentity(statement), outcome.problem.code, outcome.problem.message);
      }
    };
    const createFamilyStatement = (statement: CreateOperatorFamily) =>
      settleFamilies(statement, createOperatorFamily(familyScope(), statement));
    const createClassStatement = (statement: CreateOperatorClass) =>
      settleFamilies(statement, createOperatorClass(familyScope(), statement));
    const alterClassStatement = (statement: AlterOperatorClass) => {
      const outcome = alterOperatorClass(familyScope(), statement);
      if ("families" in outcome) {
        // The terms that name a renamed or moved class follow it.
        const { added, removed } = classChanges(
          operatorFamilies.values(),
          outcome.families.values(),
        );
        if (added.length === 1 && removed.length === 1) {
          renameClassUses(structure, removed[0]!, added[0]!);
        }
      }
      settleFamilies(statement, outcome);
    };
    const dropClassStatement = (statement: DropOperatorClass) => {
      const outcome = dropOperatorClass(familyScope(), statement);
      if ("families" in outcome) {
        // What uses a dropped class, or a class of a dropped family, refuses it or goes with it.
        const { removed } = classChanges(operatorFamilies.values(), outcome.families.values());
        const isFamily = statement._tag === "DropOperatorFamily";
        const name = `${statement.schema === undefined ? "" : `${statement.schema}.`}${statement.name}`;
        const refusal = dropClassUses(
          structure,
          removed,
          `operator ${isFamily ? "family" : "class"} ${name} for access method ${statement.method}`,
          statement.cascade === true,
        );
        if (refusal !== undefined) {
          refused(
            statementIdentity(statement),
            `DROP OPERATOR ${isFamily ? "FAMILY" : "CLASS"} ${name}`,
            refusal,
          );
          return;
        }
      }
      settleFamilies(statement, outcome);
    };
    // Casts (ADR 0073 Decision 5.1), in the order of PostgreSQL's `CreateCast` and `CastCreate`.
    const castTypes = (): CastTypes => ({ domains, enums, types });
    const castTable = (): CastTable => ({
      casts,
      extensions: [...extensions, ...externalExtensions].map((item) => item.name),
    });
    const createCastStatement = (statement: CreateCast) => {
      const identity = statementIdentity(statement);
      const source = typeValue(statement.source as never, []);
      const target = typeValue(statement.target as never, []);
      const verb = `CREATE CAST (${typeText(source)} AS ${typeText(target)})`;
      for (const [role, written, value] of [
        ["source", statement.source, source],
        ["target", statement.target, target],
      ] as const) {
        if (isPseudoTypeName(written) || typeFacts(value, castTypes())?.kind === "p") {
          report(
            identity,
            "IncompatibleChange",
            `${verb}: ${role} data type ${(written as { readonly name: string }).name} is a pseudo-type`,
          );
          return;
        }
      }
      const created = createCast(statement, source, target, castTypes(), castTable(), callScope);
      if (created.problem !== undefined) {
        report(identity, created.problem.code, `${verb}: ${created.problem.message}`);
        return;
      }
      casts.set(castKey(created.cast!), created.cast!);
    };
    const dropCastStatement = (statement: DropCast) => {
      const identity = statementIdentity(statement);
      const source = typeValue(statement.source as never, []);
      const target = typeValue(statement.target as never, []);
      const verb = `DROP CAST (${typeText(source)} AS ${typeText(target)})`;
      const key = castKey({ source: source as SchemaValue, target: target as SchemaValue });
      if (casts.has(key)) {
        casts.delete(key);
        return;
      }
      const existing = existingCast(source, target, castTable());
      const text = `cast from ${typeText(source)} to ${typeText(target)}`;
      if (existing?.kind === "builtin") {
        report(
          identity,
          "DependentObject",
          `${verb}: cannot drop ${text} because it is required by the database system`,
        );
      } else if (existing?.kind === "extension") {
        report(
          identity,
          "DependentObject",
          `${verb}: cannot drop ${text} because extension ${existing.extension} requires it`,
        );
      } else if (statement.ifExists !== true) {
        report(
          identity,
          "UndeclaredCast",
          `${verb}: cast from type ${typeText(source)} to type ${typeText(target)} does not exist`,
        );
      }
    };
    // Text search parsers, templates and dictionaries (ADR 0073 Decisions 7.1, 7.3, 7.6 and 14.4), in the
    // order of PostgreSQL's `DefineTSParser`, `DefineTSTemplate`, `DefineTSDictionary` and `AlterTSDictionary`.
    // The functions and the files of a dictionary are not run.
    const textSearchScope = (): TextSearchScope => ({
      extensions: [...extensions, ...externalExtensions],
      objects: textSearch,
    });
    const textSearchCode = (prefix: string, kind: TextSearchKind) =>
      `${prefix}TextSearch${kind[0]!.toUpperCase()}${kind.slice(1)}`;
    const writtenText = (written: { readonly name: string; readonly schema?: string }) =>
      `${written.schema === undefined ? "" : `${written.schema}.`}${written.name}`;
    const shownName = ({ name, schema }: TableIdentity) =>
      schema === defaultNamespace ? name : `${schema}.${name}`;
    /** The object a name reaches, after reporting why it reaches none; `"recorded"` when an unlisted extension may provide it. */
    const namedTextSearch = (
      kind: TextSearchKind,
      written: { readonly name: string; readonly schema?: string },
      identity: TableIdentity,
      verb: string,
      quiet: boolean,
    ): TextSearchSource | "recorded" | undefined => {
      if (
        written.schema !== undefined &&
        written.schema !== "pg_catalog" &&
        !namespaces.has(written.schema)
      ) {
        if (!quiet) {
          report(
            identity,
            "UndeclaredNamespace",
            `${verb}: schema ${JSON.stringify(written.schema)} does not exist, or no earlier statement declares it`,
          );
        }
        return undefined;
      }
      const found = textSearchSource(kind, written, textSearchScope());
      if (found !== undefined) {
        return found;
      }
      if (declaresUnlistedExtension([...extensions, ...externalExtensions])) {
        return "recorded";
      }
      if (!quiet) {
        report(
          identity,
          textSearchCode("Undeclared", kind),
          `${verb}: text search ${kind} ${JSON.stringify(writtenText(written))} does not exist`,
        );
      }
      return undefined;
    };
    /** Where the template of a dictionary, as recorded, comes from. */
    const templateOf = (dictionary: DatabaseTextSearchObject) => {
      const named = dictionaryTemplate(dictionary);
      return named === undefined
        ? undefined
        : textSearchSource("template", named, textSearchScope());
    };
    const optionsOf = (source: TextSearchSource | "recorded" | undefined, template: string) =>
      source === undefined || source === "recorded" || source.kind === "extension"
        ? undefined
        : source.kind === "builtin"
          ? ({ kind: "builtin", name: template } as const)
          : ({ item: source.item, kind: "declared" } as const);
    /** The `{ name, schema }` a written name resolves to, as the model records it. */
    const referenceOf = (
      source: TextSearchSource | "recorded",
      written: { readonly name: string; readonly schema?: string },
    ): TextSearchReference =>
      source === "recorded"
        ? { name: written.name, schema: written.schema ?? defaultNamespace }
        : source.kind === "builtin"
          ? { name: written.name, schema: "pg_catalog" }
          : source.kind === "declared"
            ? { name: source.item.identity.name, schema: source.item.identity.schema! }
            : { name: written.name, schema: source.schema };
    // Configurations (ADR 0073 Decisions 7.1 and 7.2), in the order of PostgreSQL's `DefineTSConfiguration`.
    const createConfiguration = (statement: CreateTextSearchConfiguration) => {
      const identity = statementIdentity(statement);
      const label = `${identity.schema}.${identity.name}`;
      const verb = `CREATE TEXT SEARCH CONFIGURATION ${label}`;
      if (nameTooLong(identity.name)) {
        report(
          identity,
          "NameTooLong",
          `Name ${JSON.stringify(identity.name)} in text search configuration ${label} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
        );
      }
      if (!namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          missingSchema(statement.schema, identity.schema, `Text search configuration ${label}`),
        );
        return;
      }
      let parser: TextSearchReference | undefined;
      let mappings: readonly TextSearchMapping[] = [];
      let sourceRef: TextSearchReference | undefined;
      if (statement.parser !== undefined) {
        const found = namedTextSearch("parser", statement.parser, identity, verb, false);
        if (found === undefined) {
          return;
        }
        parser = referenceOf(found, statement.parser);
      }
      if (statement.copy !== undefined) {
        const found = namedTextSearch("configuration", statement.copy, identity, verb, false);
        if (found === undefined) {
          return;
        }
        if (found === "recorded" || found.kind === "extension") {
          report(
            identity,
            "IncompatibleChange",
            `${verb}: the parser and mappings of configuration ${JSON.stringify(writtenText(statement.copy))} are not known: ${found === "recorded" ? "an extension the catalog does not list is declared" : `extension ${found.extension} provides it`}`,
          );
          return;
        }
        sourceRef = referenceOf(found, statement.copy);
        if (found.kind === "builtin") {
          parser = builtinConfigurationParser(statement.copy.name);
          mappings = builtinMappings(statement.copy.name);
        } else {
          parser = configurationParser(found.item);
          mappings = configurationMappings(found.item) ?? [];
        }
      }
      if (statement.parser !== undefined && sourceRef !== undefined) {
        report(
          identity,
          "IncompatibleChange",
          `${verb}: cannot specify both PARSER and COPY options`,
        );
        return;
      }
      if (parser === undefined) {
        report(identity, "IncompatibleChange", `${verb}: text search parser is required`);
        return;
      }
      const key = textSearchKey({ identity, kind: "configuration" });
      if (textSearch.has(key)) {
        report(
          identity,
          "DuplicateTextSearchConfiguration",
          `${verb}: duplicate key value violates unique constraint "pg_ts_config_cfgname_index"`,
        );
        return;
      }
      textSearch.set(key, configurationModel(identity, parser, mappings));
    };
    // `ALTER TEXT SEARCH CONFIGURATION … ADD | ALTER | DROP MAPPING`, as `AlterTSConfiguration` runs it:
    // the token types (22023), then the dictionaries (42704), then the change.
    const alterMapping = (statement: AlterTextSearchMapping) => {
      const identity = statementIdentity(statement);
      const verb = `ALTER TEXT SEARCH CONFIGURATION ${identity.schema}.${identity.name} ${statement.action.toUpperCase()} MAPPING`;
      const found = namedTextSearch("configuration", statement, identity, verb, false);
      if (found === undefined || found === "recorded") {
        return;
      }
      if (found.kind !== "declared") {
        notDeclared("configuration", identity, statement, verb, found);
        return;
      }
      const item = found.item;
      const parser = configurationParser(item);
      const ids = parser === undefined ? undefined : parserTokenTypes(parser, textSearch);
      const unknown = unknownToken(statement.tokens, ids);
      if (unknown !== undefined) {
        report(identity, "IncompatibleChange", `${verb}: ${unknown.message}`);
        return;
      }
      const resolved: TextSearchReference[] = [];
      for (const written of statement.action === "replace"
        ? [statement.old, statement.new]
        : statement.action === "drop"
          ? []
          : statement.dictionaries) {
        const dictionary = namedTextSearch("dictionary", written, identity, verb, false);
        if (dictionary === undefined) {
          return;
        }
        resolved.push(referenceOf(dictionary, written));
      }
      const current = configurationMappings(item) ?? [];
      const changed =
        statement.action === "replace"
          ? { mappings: replacedDictionary(current, statement.tokens, resolved[0]!, resolved[1]!) }
          : statement.action === "drop"
            ? droppedTokens(current, statement.tokens, statement.ifExists === true)
            : mappedTokens(current, statement.tokens, resolved, statement.action === "alter", ids);
      if ("message" in changed) {
        report(identity, "IncompatibleChange", `${verb}: ${changed.message}`);
        return;
      }
      textSearch.set(textSearchKey(item), withMappings(item, changed.mappings));
    };
    const createTextSearchFunctions = (
      statement: CreateTextSearchParser | CreateTextSearchTemplate,
    ) => {
      const identity = statementIdentity(statement);
      const kind = statement._tag === "CreateTextSearchParser" ? "parser" : "template";
      const label = `${identity.schema}.${identity.name}`;
      const verb = `CREATE TEXT SEARCH ${kind.toUpperCase()} ${label}`;
      if (nameTooLong(identity.name)) {
        report(
          identity,
          "NameTooLong",
          `Name ${JSON.stringify(identity.name)} in text search ${kind} ${label} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
        );
      }
      if (!namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          missingSchema(statement.schema, identity.schema, `Text search ${kind} ${label}`),
        );
        return;
      }
      const resolved: Record<string, TextSearchReference | undefined> = {};
      for (const parameter of kind === "parser" ? parserFunctions : templateFunctions) {
        const written = (statement as unknown as Record<string, QualifiedName | undefined>)[
          parameter
        ];
        if (written === undefined) {
          continue;
        }
        const found = resolveLanguageFunction(
          written,
          textSearchFunctionShapes[parameter],
          callScope,
          isDeclaredExtension(defaultExtension.name),
        );
        if (found.problem !== undefined) {
          report(identity, found.problem.code, `${verb}: ${found.problem.message}`);
          return;
        }
        resolved[parameter] = found.function;
      }
      const missing = (
        kind === "parser" ? ["start", "gettoken", "end", "lextypes"] : ["lexize"]
      ).find((parameter) => resolved[parameter] === undefined);
      if (missing !== undefined) {
        report(
          identity,
          "IncompatibleChange",
          `${verb}: text search ${kind} ${missing} method is required`,
        );
        return;
      }
      const key = textSearchKey({ identity, kind });
      if (textSearch.has(key)) {
        report(
          identity,
          textSearchCode("Duplicate", kind),
          `${verb}: duplicate key value violates unique constraint "pg_ts_${kind}_${kind === "parser" ? "prs" : "tmpl"}name_index"`,
        );
        return;
      }
      textSearch.set(
        key,
        kind === "parser"
          ? parserModel(identity, resolved as never)
          : templateModel(identity, resolved as never),
      );
    };
    const createDictionary = (statement: CreateTextSearchDictionary) => {
      const identity = statementIdentity(statement);
      const label = `${identity.schema}.${identity.name}`;
      const verb = `CREATE TEXT SEARCH DICTIONARY ${label}`;
      if (nameTooLong(identity.name)) {
        report(
          identity,
          "NameTooLong",
          `Name ${JSON.stringify(identity.name)} in text search dictionary ${label} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
        );
      }
      if (!namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          missingSchema(statement.schema, identity.schema, `Text search dictionary ${label}`),
        );
        return;
      }
      if (statement.template === undefined) {
        report(identity, "IncompatibleChange", `${verb}: text search template is required`);
        return;
      }
      const source = namedTextSearch("template", statement.template, identity, verb, false);
      if (source === undefined) {
        return;
      }
      const template = referenceOf(source, statement.template);
      const options = recordedOptions(statement.options);
      const problem = optionsProblem(optionsOf(source, statement.template.name), options);
      if (problem !== undefined) {
        report(identity, "IncompatibleChange", `${verb}: ${problem}`);
        return;
      }
      const key = textSearchKey({ identity, kind: "dictionary" });
      if (textSearch.has(key)) {
        report(
          identity,
          "DuplicateTextSearchDictionary",
          `${verb}: duplicate key value violates unique constraint "pg_ts_dict_dictname_index"`,
        );
        return;
      }
      textSearch.set(key, dictionaryModel(identity, template, options));
    };
    /** Why a built-in or extension object is no object of a schema file (Decision 14.4). */
    const notDeclared = (
      kind: TextSearchKind,
      identity: TableIdentity,
      written: { readonly name: string },
      verb: string,
      source: Exclude<TextSearchSource, { kind: "declared" }>,
    ) =>
      report(
        identity,
        textSearchCode("Undeclared", kind),
        `${verb}: text search ${kind} ${JSON.stringify(written.name)} is ${source.kind === "builtin" ? "built in" : `provided by extension ${source.extension}`}, which no schema file declares`,
      );
    const alterTextSearch = (statement: Exclude<AlterTextSearch, AlterTextSearchMapping>) => {
      const identity = statementIdentity(statement);
      const kind = statement._tag === "AlterTextSearchDictionary" ? "dictionary" : statement.kind;
      const label = `${identity.schema}.${identity.name}`;
      const verb = `ALTER TEXT SEARCH ${kind.toUpperCase()} ${label}${
        statement._tag === "AlterTextSearchRename"
          ? ` RENAME TO ${statement.target}`
          : statement._tag === "AlterTextSearchSetSchema"
            ? ` SET SCHEMA ${statement.target}`
            : statement._tag === "AlterTextSearchOwner"
              ? " OWNER TO"
              : ""
      }`;
      const found = namedTextSearch(kind, statement, identity, verb, false);
      if (found === undefined || found === "recorded") {
        return;
      }
      if (found.kind !== "declared") {
        notDeclared(kind, identity, statement, verb, found);
        return;
      }
      const item = found.item;
      const key = textSearchKey(item);
      if (statement._tag === "AlterTextSearchOwner") {
        textSearch.set(
          key,
          withTextSearchOwner(item, isOwnerWord(statement.role) ? undefined : statement.role),
        );
        return;
      }
      if (statement._tag === "AlterTextSearchDictionary") {
        const options = alteredOptions(dictionaryOptions(item) ?? [], statement.options);
        const named = dictionaryTemplate(item);
        const template = templateOf(item);
        const problem =
          named === undefined
            ? undefined
            : optionsProblem(optionsOf(template, named.name), options);
        if (problem !== undefined) {
          report(identity, "IncompatibleChange", `${verb}: ${problem}`);
          return;
        }
        // The owner and the comment stay.
        const rebuilt = dictionaryModel(item.identity, named!, options);
        textSearch.set(key, {
          ...rebuilt,
          ...(item.comment === undefined ? {} : { comment: item.comment }),
          definition: {
            ...rebuilt.definition,
            ...(item.definition[ownerOption] === undefined
              ? {}
              : { [ownerOption]: item.definition[ownerOption] }),
          },
        });
        return;
      }
      const renamed = statement._tag === "AlterTextSearchRename";
      const moved = relationIdentity(
        renamed ? item.identity.schema : statement.target,
        renamed ? statement.target : item.identity.name,
      );
      if (!renamed && !namespaces.has(moved.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          `${verb}: schema ${JSON.stringify(moved.schema)} does not exist, or no earlier statement declares it`,
        );
        return;
      }
      // A move into its own schema changes nothing; a rename to its own name is a duplicate.
      if (!renamed && tableKey(moved) === tableKey(item.identity)) {
        return;
      }
      if (textSearch.has(textSearchKey({ identity: moved, kind }))) {
        report(
          identity,
          textSearchCode("Duplicate", kind),
          `${verb}: text search ${kind} ${JSON.stringify(moved.name)} already exists in schema ${JSON.stringify(moved.schema)}`,
        );
        return;
      }
      const refusal = moveTextSearchObject(structure, item, moved);
      if (refusal !== undefined) {
        refused(identity, verb, refusal);
      }
    };
    const dropTextSearch = (statement: DropTextSearch) => {
      const identity = statementIdentity(statement);
      const kind = statement.kind;
      const verb = `DROP TEXT SEARCH ${kind.toUpperCase()} ${statement.names.map((item) => `${item.schema ?? defaultNamespace}.${item.name}`).join(", ")}`;
      const found: DatabaseTextSearchObject[] = [];
      for (const written of statement.names) {
        const source = namedTextSearch(kind, written, identity, verb, statement.ifExists === true);
        if (source === undefined) {
          if (statement.ifExists !== true) {
            return;
          }
          continue;
        }
        if (source === "recorded") {
          continue;
        }
        if (source.kind === "declared") {
          found.push(source.item);
          continue;
        }
        report(
          identity,
          "DependentObject",
          `${verb}: cannot drop text search ${kind} ${quotedName(written.name)} because ${source.kind === "builtin" ? "it is required by the database system" : `extension ${source.extension} requires it`}`,
        );
        return;
      }
      // What names the object depends on it: `CASCADE` drops it (a template takes its dictionaries, and
      // a dictionary or a parser the configurations that name it).
      const gone = new Set(found.map((item) => textSearchKey(item)));
      for (const item of found) {
        const users = textSearchUsers(textSearch.values(), item).filter(
          (user) => !gone.has(textSearchKey(user)),
        );
        if (users.length > 0 && statement.cascade !== true) {
          report(
            identity,
            "DependentObject",
            `${verb}: cannot drop text search ${kind} ${shownName(item.identity)} because other objects depend on it (text search ${users[0]!.kind} ${shownName(users[0]!.identity)} depends on text search ${kind} ${shownName(item.identity)})`,
          );
          return;
        }
      }
      // A stored expression that names one in a `regconfig` or `regdictionary` constant depends on it too,
      // and so on what goes with it.
      const dropped = new Map(found.map((item) => [textSearchKey(item), item]));
      if (statement.cascade === true) {
        for (const item of dropped.values()) {
          for (const user of textSearchUsers(textSearch.values(), item)) {
            dropped.set(textSearchKey(user), user);
          }
        }
      }
      const refusal = dropTextSearchUses(
        structure,
        new Map(
          [...dropped].map(([key, item]) => [
            key,
            `text search ${item.kind} ${shownName(item.identity)}`,
          ]),
        ),
        statement.cascade === true,
      );
      if (refusal !== undefined) {
        refused(identity, verb, refusal);
        return;
      }
      for (const item of found) {
        removeTextSearch(structure, textSearchKey(item));
      }
    };
    // Transforms (ADR 0073 Decisions 6.4 and 6.7), in the order of PostgreSQL's `CreateTransform`.
    const createTransform = (statement: CreateTransform) => {
      const identity = statementIdentity(statement);
      const type = typeValue(statement.type as never, []);
      const text = typeText(type);
      const verb = `CREATE TRANSFORM FOR ${text} LANGUAGE ${statement.language}`;
      if (isPseudoTypeName(statement.type) || type["kind"] === "domain") {
        const name = (statement.type as { readonly name: string }).name;
        report(
          identity,
          "IncompatibleChange",
          `${verb}: data type ${isPseudoTypeName(statement.type) ? name : text} is a ${isPseudoTypeName(statement.type) ? "pseudo-type" : "domain"}`,
        );
        return;
      }
      const resolvedLanguage = routineLanguage(statement.language, languageScope());
      if (resolvedLanguage === "missing-extension" || resolvedLanguage === "undeclared") {
        report(
          identity,
          "UndeclaredLanguage",
          `${verb}: language "${statement.language}" does not exist`,
        );
        return;
      }
      const functionsOf: {
        fromSql?: LanguageFunctionReference;
        toSql?: LanguageFunctionReference;
      } = {};
      for (const [role, written, key] of [
        ["FROM SQL", statement.fromSql, "fromSql"],
        ["TO SQL", statement.toSql, "toSql"],
      ] as const) {
        if (written === undefined) {
          continue;
        }
        const resolved = resolveTransformFunction(written, callScope);
        const problem =
          resolved.problem ?? transformFunctionProblem(resolved.function!, role, type);
        if (problem !== undefined) {
          report(identity, problem.code, `${verb}: ${problem.message}`);
          return;
        }
        functionsOf[key] = { name: resolved.function!.name, schema: resolved.function!.schema };
      }
      const key = transformId(type, statement.language);
      const existing = transforms.get(key);
      if (existing !== undefined && statement.orReplace !== true) {
        report(
          identity,
          "DuplicateTransform",
          `${verb}: transform for type ${text} language "${statement.language}" already exists`,
        );
        return;
      }
      transforms.set(key, transformModel(type, statement.language, functionsOf, existing));
    };
    const dropTransform = (statement: DropTransform) => {
      const identity = statementIdentity(statement);
      const type = typeValue(statement.type as never, []);
      const text = typeText(type);
      const verb = `DROP TRANSFORM FOR ${text} LANGUAGE ${statement.language}`;
      const resolvedLanguage = routineLanguage(statement.language, languageScope());
      if (resolvedLanguage === "missing-extension" || resolvedLanguage === "undeclared") {
        if (statement.ifExists !== true) {
          report(
            identity,
            "UndeclaredLanguage",
            `${verb}: language "${statement.language}" does not exist`,
          );
        }
        return;
      }
      const key = transformId(type, statement.language);
      const found = transforms.get(key);
      if (found === undefined) {
        if (statement.ifExists !== true) {
          report(
            identity,
            "UndeclaredTransform",
            `${verb}: transform for type ${text} language "${statement.language}" does not exist`,
          );
        }
        return;
      }
      const users = transformUsers(functions.values(), found);
      if (users.length > 0) {
        if (statement.cascade !== true) {
          report(
            identity,
            "DependentObject",
            `${verb}: cannot drop ${transformText(found)} because other objects depend on it (${describeFunction(users[0]!)} depends on ${transformText(found)})`,
          );
          return;
        }
        const refusal = dropFunctions(
          structure,
          new Map(users.map((fn) => [functionKey(fn), functionLabel(fn)])),
          true,
        );
        if (refusal !== undefined) {
          refused(identity, verb, refusal);
          return;
        }
      }
      transforms.delete(key);
    };
    const alterLanguage = (statement: AlterLanguage) => {
      const identity = { name: statement.name };
      const verb =
        statement._tag === "AlterLanguageRename"
          ? `ALTER LANGUAGE ${statement.name} RENAME TO ${statement.to}`
          : `ALTER LANGUAGE ${statement.name} OWNER TO`;
      const source = languageSource(statement.name, languageScope());
      if (source === undefined) {
        report(
          identity,
          "UndeclaredLanguage",
          `${verb}: language "${statement.name}" does not exist`,
        );
        return;
      }
      if (source.kind !== "declared") {
        // A built-in language or one of an extension is no object of a schema file.
        report(
          identity,
          "UndeclaredLanguage",
          `${verb}: language "${statement.name}" is ${source.kind === "builtin" ? "built in" : `provided by extension ${source.extension}`}, which no schema file declares`,
        );
        return;
      }
      if (statement._tag === "AlterLanguageOwner") {
        languages.set(
          statement.name,
          withLanguageOwner(
            source.language,
            isOwnerWord(statement.role) ? undefined : statement.role,
          ),
        );
        return;
      }
      // Renaming to its own name is a duplicate too.
      if (languageSource(statement.to, languageScope()) !== undefined) {
        report(identity, "DuplicateLanguage", `${verb}: language "${statement.to}" already exists`);
        return;
      }
      languages.delete(statement.name);
      languages.set(statement.to, { ...source.language, name: statement.to });
      moveSlot(comments, slotOf("language", statement.name), slotOf("language", statement.to));
      // PostgreSQL stores the OID: the routines follow the rename.
      for (const [key, fn] of functions) {
        if (fn.definition["language"] === statement.name) {
          functions.set(key, { ...fn, definition: { ...fn.definition, language: statement.to } });
        }
      }
      // So do the transforms, which the language's OID keys.
      for (const transform of [...transforms.values()].filter(
        (item) => item.language === statement.name,
      )) {
        transforms.delete(transformId(transform.type, transform.language));
        transforms.set(transformId(transform.type, statement.to), {
          ...transform,
          language: statement.to,
        });
      }
    };
    const dropLanguage = (statement: DropLanguage) => {
      const identity = { name: statement.name };
      const verb = `DROP LANGUAGE ${statement.name}`;
      const source = languageSource(statement.name, languageScope());
      if (source === undefined) {
        if (statement.ifExists !== true) {
          report(
            identity,
            "UndeclaredLanguage",
            `${verb}: language "${statement.name}" does not exist`,
          );
        }
        return;
      }
      if (source.kind !== "declared") {
        report(
          identity,
          "DependentObject",
          `${verb}: cannot drop language ${statement.name} because ${source.kind === "builtin" ? "it is required by the database system" : `extension ${source.extension} requires it`}`,
        );
        return;
      }
      const dependentTransforms = [...transforms.values()].filter(
        (transform) => transform.language === statement.name,
      );
      if (dependentTransforms.length > 0 && statement.cascade !== true) {
        report(
          identity,
          "DependentObject",
          `${verb}: ${transformText(dependentTransforms[0]!)} depends on language ${statement.name}`,
        );
        return;
      }
      const users = [...functions.values()].filter(
        (fn) => fn.definition["language"] === statement.name,
      );
      if (users.length > 0) {
        if (statement.cascade !== true) {
          report(
            identity,
            "DependentObject",
            `${verb}: ${describeFunction(users[0]!)} depends on language ${statement.name}`,
          );
          return;
        }
        const refusal = dropFunctions(
          structure,
          new Map(users.map((fn) => [functionKey(fn), functionLabel(fn)])),
          true,
        );
        if (refusal !== undefined) {
          refused(identity, verb, refusal);
          return;
        }
      }
      for (const transform of dependentTransforms) {
        transforms.delete(transformId(transform.type, transform.language));
      }
      languages.delete(statement.name);
    };
    // Foreign data wrappers and servers (ADR 0073 Decisions 8.1, 8.2 and 8.4), in the order of
    // `CreateForeignDataWrapper`, `AlterForeignDataWrapper`, `CreateForeignServer` and
    // `AlterForeignServer` (`foreigncmds.c`), then the user mappings of Decision 8.3.
    const wrapperScope = (): WrapperScope => ({
      extensions: [...extensions, ...externalExtensions],
      externalForeignData,
      foreignData,
    });
    /** The refusal of a statement that alters or drops what another tool owns (Decision 17.2). */
    const refuseExternal = (name: string, code: string, verb: string, noun: string) =>
      report({ name }, code, `${verb}: ${noun} "${name}" is external, which another tool owns`);
    const externalServer = (name: string) =>
      isExternalForeignData(externalForeignData, "server", name);
    const externalPublication = (name: string) =>
      externalPublications.some((item) => item.name === name);
    /** `DECLARE EXTERNAL FOREIGN DATA WRAPPER | SERVER` (Decision 17.2). */
    const declareExternalForeignData = (
      statement: DeclareExternalForeignDataWrapper | DeclareExternalServer,
    ) => {
      const identity = { name: statement.name };
      const wrapper = statement._tag === "DeclareExternalForeignDataWrapper";
      const noun = wrapper ? "foreign-data wrapper" : "server";
      const verb = `DECLARE EXTERNAL ${wrapper ? "FOREIGN DATA WRAPPER" : "SERVER"} ${statement.name}`;
      tooLong(identity, `${wrapper ? "foreign data wrapper" : "server"} ${statement.name}`, [
        statement.name,
      ]);
      const source = wrapper ? wrapperSource(statement.name, wrapperScope()) : undefined;
      const held = wrapper
        ? source !== undefined && source.kind !== "external"
        : foreignData.has(serverId(statement.name));
      if (held) {
        report(
          identity,
          wrapper ? "DuplicateForeignDataWrapper" : "DuplicateServer",
          `${verb}: ${noun} "${statement.name}" already exists`,
        );
        return;
      }
      const kind = wrapper ? "foreignDataWrapper" : "server";
      externalForeignData.push({ definition: {}, kind, name: statement.name });
      seed.shadowForeignData(kind, statement.name);
    };
    const declareExternalPublication = (statement: DeclareExternalPublication) => {
      const identity = { name: statement.name };
      tooLong(identity, `publication ${statement.name}`, [statement.name]);
      if (publications.has(statement.name)) {
        report(
          identity,
          "DuplicatePublication",
          `DECLARE EXTERNAL PUBLICATION ${statement.name}: publication "${statement.name}" already exists`,
        );
        return;
      }
      externalPublications.push({ definition: {}, name: statement.name });
      seed.shadowPublication(statement.name);
    };
    /**
     * `DECLARE EXTERNAL ROLE | DATABASE | TABLESPACE`. PostgreSQL 18.7 refuses to create a role
     * named `public`, `none` or `pg_…` and a tablespace named `pg_…` (42939), so no environment
     * can provide them as external; every declaration is kept, and `validateDatabase` reports a
     * name declared twice.
     */
    const declareExternalCluster = (
      statement: DeclareExternalRole | DeclareExternalDatabase | DeclareExternalTablespace,
    ) => {
      const identity = { name: statement.name };
      const noun =
        statement._tag === "DeclareExternalRole"
          ? "ROLE"
          : statement._tag === "DeclareExternalDatabase"
            ? "DATABASE"
            : "TABLESPACE";
      const verb = `DECLARE EXTERNAL ${noun} ${statement.name}`;
      tooLong(identity, `${noun.toLowerCase()} ${statement.name}`, [statement.name]);
      const pgPrefix = statement.name.startsWith("pg_");
      if (
        statement._tag === "DeclareExternalRole" &&
        (statement.name === "public" || statement.name === "none" || pgPrefix)
      ) {
        report(
          identity,
          "IncompatibleChange",
          `${verb}: role name ${JSON.stringify(statement.name)} is reserved${
            pgPrefix ? '. Role names starting with "pg_" are reserved.' : ""
          }`,
        );
        return;
      }
      if (statement._tag === "DeclareExternalTablespace" && pgPrefix) {
        report(
          identity,
          "IncompatibleChange",
          `${verb}: ${reservedTablespaceName(statement.name)}`,
        );
        return;
      }
      const [list, shadow] =
        statement._tag === "DeclareExternalRole"
          ? ([externalRoles, seed.shadowRole] as const)
          : statement._tag === "DeclareExternalDatabase"
            ? ([externalDatabases, seed.shadowDatabase] as const)
            : ([externalTablespaces, seed.shadowTablespace] as const);
      list.push({ name: statement.name });
      shadow(statement.name);
    };
    /** Runs a statement on the cluster state and reports its refusal. */
    /** The lists of the state that hold a role. */
    const roleHolders = (): RoleHolders => ({
      ...structure,
      clusterDatabases: cluster.databases,
      clusterParameters: cluster.parameters,
      clusterTablespaces: cluster.tablespaces,
      collations,
      comments,
      defaultPrivileges,
      extensionOwners: cluster.extensionOwners,
      extensions,
      externalExtensions,
      foreignData,
      languages,
      namespaces,
      policies,
      publications,
      statistics,
      subscriptions,
    });
    /** What `DROP OWNED` takes objects out of. */
    const ownedDrop = (): OwnedDropContext => ({
      cluster,
      collationUsers: (identity) => collationUsers(identity, declaredSchema()),
      holders: {
        ...structure,
        ...roleHolders(),
        collations,
        extensions,
        externalEnums,
        externalExtensions,
        namespaces,
      },
    });
    /** `SET ROLE` and `SET SESSION AUTHORIZATION`: the role must exist (H2). */
    const switchRole = (statement: SetRole | SetSessionAuthorization) => {
      const { role } = statement;
      if (role === undefined) {
        return;
      }
      const kind = resolvePlainRole(role, roleScope(cluster, [...externalRoles, ...declaredRoles]));
      if (kind === undefined) {
        const verb = statement._tag === "SetRole" ? "SET ROLE" : "SET SESSION AUTHORIZATION";
        report(
          statementIdentity(statement),
          "UndeclaredRole",
          `${verb}: role "${role}" does not exist`,
        );
      } else if (kind === "external") {
        uses.role(role);
      }
    };
    const clusterStatement = <S extends Statement>(
      statement: S,
      run: (context: TablespaceContext, statement: S) => ClusterRefusal | undefined,
    ) => {
      const problem = run(
        {
          cluster,
          databases: clusterDatabaseScope(cluster, [...externalDatabases, ...declaredDatabases]),
          externals: [...externalRoles, ...declaredRoles],
          externalTablespaces: [...externalTablespaces, ...declaredTablespaces],
          holders: {
            ...roleHolders(),
            databaseDefinitions: [cluster.databases, cluster.databaseFacts],
          },
          running,
          use: (name) => uses.role(name),
          useDatabase: (name) => uses.database(name),
          useTablespace: (name) => uses.tablespace(name),
        },
        statement,
      );
      if (problem !== undefined) {
        report(statementIdentity(statement), problem.code, problem.message);
      }
    };
    /** The handler and validator a wrapper statement names, or why one of them cannot be used. */
    const wrapperFunctions = (
      statement: CreateForeignDataWrapper | AlterForeignDataWrapper,
      identity: TableIdentity,
      verb: string,
    ): { -readonly [K in "handler" | "validator"]?: WrapperFunctionReference } | undefined => {
      const found: { -readonly [K in "handler" | "validator"]?: WrapperFunctionReference } = {};
      for (const role of ["handler", "validator"] as const) {
        const written = statement[role];
        if (written === undefined) {
          continue;
        }
        const resolved = resolveLanguageFunction(
          written,
          wrapperFunctionShapes[role],
          callScope,
          isDeclaredExtension(defaultExtension.name),
        );
        if (resolved.problem !== undefined) {
          report(identity, resolved.problem.code, `${verb}: ${resolved.problem.message}`);
          return undefined;
        }
        found[role] = resolved.function!;
      }
      return found;
    };
    /** The options after `list`, or `undefined` once the refusal is reported. */
    const optionsAfter = (
      current: NonNullable<NamedForeignData["options"]>,
      list: readonly (AlterOption | CreateOption)[],
      identity: TableIdentity,
      verb: string,
    ): NonNullable<NamedForeignData["options"]> | undefined => {
      const applied = applyOptions(current, list);
      if ("problem" in applied) {
        report(identity, applied.problem.code, `${verb}: ${applied.problem.message}`);
        return undefined;
      }
      return applied.options;
    };
    const createWrapper = (statement: CreateForeignDataWrapper) => {
      const identity = { name: statement.name };
      const verb = `CREATE FOREIGN DATA WRAPPER ${statement.name}`;
      if (wrapperSource(statement.name, wrapperScope()) !== undefined) {
        report(
          identity,
          "DuplicateForeignDataWrapper",
          `${verb}: foreign-data wrapper "${statement.name}" already exists`,
        );
        return;
      }
      const functionsFound = wrapperFunctions(statement, identity, verb);
      if (functionsFound === undefined) {
        return;
      }
      const options = optionsAfter([], statement.options ?? [], identity, verb);
      if (options === undefined) {
        return;
      }
      foreignData.set(
        wrapperId(statement.name),
        wrapperModel(statement.name, functionsFound, options),
      );
    };
    /** The wrapper a statement names, after reporting why it names none. */
    const alterableWrapper = (name: string, verb: string): NamedForeignData | undefined => {
      const identity = { name };
      const source = wrapperSource(name, wrapperScope());
      if (source === undefined) {
        report(
          identity,
          "UndeclaredForeignDataWrapper",
          `${verb}: foreign-data wrapper "${name}" does not exist`,
        );
        return undefined;
      }
      if (source.kind === "external") {
        refuseExternal(name, "UndeclaredForeignDataWrapper", verb, "foreign-data wrapper");
        return undefined;
      }
      if (source.kind !== "declared") {
        // A wrapper of an extension is no object of a schema file (Decision 14.4).
        report(
          identity,
          "UndeclaredForeignDataWrapper",
          `${verb}: foreign-data wrapper "${name}" is provided by extension ${source.extension}, which no schema file declares`,
        );
        return undefined;
      }
      return source.wrapper;
    };
    const alterWrapper = (statement: AlterForeignDataWrapperStatement) => {
      const identity = { name: statement.name };
      const head = `ALTER FOREIGN DATA WRAPPER ${statement.name}`;
      const verb =
        statement._tag === "AlterForeignDataWrapperRename"
          ? `${head} RENAME TO ${statement.to}`
          : statement._tag === "AlterForeignDataWrapperOwner"
            ? `${head} OWNER TO`
            : head;
      const wrapper = alterableWrapper(statement.name, verb);
      if (wrapper === undefined) {
        return;
      }
      if (statement._tag === "AlterForeignDataWrapperOwner") {
        foreignData.set(
          wrapperId(statement.name),
          withForeignDataOwner(wrapper, isOwnerWord(statement.role) ? undefined : statement.role),
        );
        return;
      }
      if (statement._tag === "AlterForeignDataWrapperRename") {
        // Renaming to its own name is a duplicate too.
        if (wrapperSource(statement.to, wrapperScope()) !== undefined) {
          report(
            identity,
            "DuplicateForeignDataWrapper",
            `${verb}: foreign-data wrapper "${statement.to}" already exists`,
          );
          return;
        }
        // PostgreSQL stores the OID: the servers follow the rename.
        for (const server of wrapperServers(foreignData.values(), statement.name)) {
          foreignData.set(serverId(server.name), withWrapperName(server, statement.to));
        }
        foreignData.delete(wrapperId(statement.name));
        foreignData.set(wrapperId(statement.to), renamedForeignData(wrapper, statement.to));
        moveSlot(
          comments,
          slotOf("foreignDataWrapper", wrapperId(statement.name)),
          slotOf("foreignDataWrapper", wrapperId(statement.to)),
        );
        return;
      }
      const functionsFound = wrapperFunctions(statement, identity, verb);
      if (functionsFound === undefined) {
        return;
      }
      const options = optionsAfter(wrapper.options ?? [], statement.options ?? [], identity, verb);
      if (options === undefined) {
        return;
      }
      foreignData.set(
        wrapperId(statement.name),
        alteredWrapper(wrapper, statement, functionsFound, options),
      );
    };
    const dropWrappers = (statement: DropForeignDataWrapper) => {
      const identity = { name: statement.names[0]! };
      const verb = `DROP FOREIGN DATA WRAPPER ${statement.names.join(", ")}`;
      const dropped = new Set<string>();
      for (const name of statement.names) {
        const source = wrapperSource(name, wrapperScope());
        if (source === undefined) {
          if (statement.ifExists !== true) {
            report(
              identity,
              "UndeclaredForeignDataWrapper",
              `${verb}: foreign-data wrapper "${name}" does not exist`,
            );
            return;
          }
        } else if (source.kind === "external") {
          refuseExternal(name, "UndeclaredForeignDataWrapper", verb, "foreign-data wrapper");
          return;
        } else if (source.kind === "extension") {
          report(
            identity,
            "DependentObject",
            `${verb}: cannot drop foreign-data wrapper ${name} because extension ${source.extension} requires it`,
          );
          return;
        } else if (source.kind === "declared") {
          dropped.add(name);
        }
      }
      if (statement.cascade !== true) {
        for (const name of dropped) {
          const [server] = wrapperServers(foreignData.values(), name);
          if (server !== undefined) {
            report(
              identity,
              "DependentObject",
              `${verb}: server ${server.name} depends on foreign-data wrapper ${name}`,
            );
            return;
          }
        }
      }
      for (const name of dropped) {
        removeWrapper(structure, name);
      }
    };
    const createForeignServer = (statement: CreateServer) => {
      const identity = { name: statement.name };
      const verb = `CREATE SERVER ${statement.name}`;
      const existing = foreignData.get(serverId(statement.name));
      if (existing === undefined && externalServer(statement.name)) {
        // Nothing of an external server is known, so `IF NOT EXISTS` cannot tell it is the same.
        report(
          identity,
          statement.ifNotExists === true ? "IgnoredIfNotExists" : "DuplicateServer",
          statement.ifNotExists === true
            ? `CREATE SERVER IF NOT EXISTS ${statement.name} differs from the existing server and would be skipped`
            : `${verb}: server "${statement.name}" already exists`,
        );
        return;
      }
      if (existing !== undefined) {
        if (statement.ifNotExists === true) {
          const applied = applyOptions([], statement.options ?? []);
          const { [ownerOption]: _owner, ...kept } = existing.definition as Record<
            string,
            SchemaValue
          >;
          const same =
            !("problem" in applied) &&
            schemaValueEqual(
              { ...existing, definition: kept } as unknown as SchemaValue,
              serverModel(
                statement.name,
                statement.wrapper,
                statement,
                applied.options,
              ) as unknown as SchemaValue,
            );
          if (!same) {
            report(
              identity,
              "IgnoredIfNotExists",
              `CREATE SERVER IF NOT EXISTS ${statement.name} differs from the existing server and would be skipped`,
            );
          }
          return;
        }
        report(identity, "DuplicateServer", `${verb}: server "${statement.name}" already exists`);
        return;
      }
      const resolved = serverWrapper(statement.wrapper, wrapperScope());
      if (resolved === "undeclared") {
        report(
          identity,
          "UndeclaredForeignDataWrapper",
          `${verb}: foreign-data wrapper "${statement.wrapper}" does not exist`,
        );
        return;
      }
      if (resolved === "external") {
        uses.foreignData("foreignDataWrapper", statement.wrapper);
      }
      const options = optionsAfter([], statement.options ?? [], identity, verb);
      if (options === undefined) {
        return;
      }
      foreignData.set(
        serverId(statement.name),
        serverModel(statement.name, statement.wrapper, statement, options),
      );
    };
    /** The server a statement names, after reporting why it names none. */
    const alterableServer = (name: string, verb: string): NamedForeignData | undefined => {
      const found = foreignData.get(serverId(name));
      if (found === undefined && externalServer(name)) {
        refuseExternal(name, "UndeclaredServer", verb, "server");
        return undefined;
      }
      if (found === undefined || found.kind === "userMapping") {
        report({ name }, "UndeclaredServer", `${verb}: server "${name}" does not exist`);
        return undefined;
      }
      return found;
    };
    const alterForeignServer = (statement: AlterServerStatement) => {
      const identity = { name: statement.name };
      const head = `ALTER SERVER ${statement.name}`;
      const verb =
        statement._tag === "AlterServerRename"
          ? `${head} RENAME TO ${statement.to}`
          : statement._tag === "AlterServerOwner"
            ? `${head} OWNER TO`
            : head;
      const server = alterableServer(statement.name, verb);
      if (server === undefined) {
        return;
      }
      if (statement._tag === "AlterServerOwner") {
        foreignData.set(
          serverId(statement.name),
          withForeignDataOwner(server, isOwnerWord(statement.role) ? undefined : statement.role),
        );
        return;
      }
      if (statement._tag === "AlterServerRename") {
        if (foreignData.has(serverId(statement.to)) || externalServer(statement.to)) {
          report(identity, "DuplicateServer", `${verb}: server "${statement.to}" already exists`);
          return;
        }
        // The user mappings and the foreign tables follow the rename (PostgreSQL stores the server's OID).
        for (const key of serverTableKeys(structure, statement.name)) {
          const table = relations.get(key)!;
          relations.set(key, {
            ...table,
            options: {
              ...table.options,
              ...foreignTableOptions(
                statement.to,
                (table.options?.["postgresql:options"] as readonly CreateOption[] | undefined) ??
                  [],
              ),
            },
          });
        }
        for (const mapping of serverMappings(foreignData.values(), statement.name)) {
          foreignData.delete(userMappingId(mapping.role, statement.name));
          foreignData.set(userMappingId(mapping.role, statement.to), {
            ...mapping,
            server: statement.to,
          });
        }
        foreignData.delete(serverId(statement.name));
        foreignData.set(serverId(statement.to), renamedForeignData(server, statement.to));
        moveSlot(
          comments,
          slotOf("server", serverId(statement.name)),
          slotOf("server", serverId(statement.to)),
        );
        return;
      }
      const options = optionsAfter(server.options ?? [], statement.options ?? [], identity, verb);
      if (options === undefined) {
        return;
      }
      foreignData.set(serverId(statement.name), alteredServer(server, statement, options));
    };
    const dropServers = (statement: DropServer) => {
      const identity = { name: statement.names[0]! };
      const verb = `DROP SERVER ${statement.names.join(", ")}`;
      const dropped: string[] = [];
      for (const name of statement.names) {
        if (!foreignData.has(serverId(name)) && externalServer(name)) {
          refuseExternal(name, "UndeclaredServer", verb, "server");
          return;
        }
        if (!foreignData.has(serverId(name))) {
          if (statement.ifExists !== true) {
            report(identity, "UndeclaredServer", `${verb}: server "${name}" does not exist`);
            return;
          }
        } else {
          dropped.push(name);
        }
      }
      if (statement.cascade !== true) {
        for (const name of dropped) {
          const [foreignTable] = serverTableKeys(structure, name);
          if (foreignTable !== undefined) {
            report(
              identity,
              "DependentObject",
              `${verb}: foreign table ${relations.get(foreignTable)!.name} depends on server ${name}`,
            );
            return;
          }
          const [mapping] = serverMappings(foreignData.values(), name);
          if (mapping !== undefined) {
            report(
              identity,
              "DependentObject",
              `${verb}: user mapping for ${mappingName(mapping.role)} on server ${name} depends on server ${name}`,
            );
            return;
          }
        }
      }
      for (const name of dropped) {
        removeServer(structure, name);
      }
    };
    /**
     * `IMPORT FOREIGN SCHEMA` (ADR 0073 Decision 10): the names are checked, then the statement is
     * refused, as the tables it creates are decided by the remote server when it runs.
     */
    const importForeignSchema = (statement: ImportForeignSchema) => {
      const identity = { name: statement.server };
      const verb = `IMPORT FOREIGN SCHEMA ${statement.remote} FROM SERVER ${statement.server} INTO ${statement.into}`;
      if (!serverKnown(statement.server)) {
        report(
          identity,
          "UndeclaredServer",
          `${verb}: server "${statement.server}" does not exist`,
        );
        return;
      }
      if (externalServer(statement.server)) {
        uses.foreignData("server", statement.server);
      }
      if (!namespaces.has(statement.into)) {
        report(
          identity,
          "UndeclaredNamespace",
          `${verb}: schema "${statement.into}" does not exist; ${externalHint}`,
        );
        return;
      }
      report(
        identity,
        OpaqueStatement,
        `${verb}: write \`CREATE FOREIGN TABLE\` for each table instead`,
      );
    };
    /** Large objects are data (ADR 0074 Decision 10): the roles are checked, then it is refused. */
    const largeObject = (statement: Statement, verb: string) => {
      if (checkRoles(statement)) {
        report(statementIdentity(statement), OpaqueStatement, `${verb}: ${largeObjectRefusal}`);
      }
    };
    /** The user mapping a statement names, the server being checked first as PostgreSQL does. */
    const mappingOf = (
      statement: AlterUserMapping | CreateUserMapping | DropUserMapping,
    ): { readonly found?: UserMapping; readonly id: string; readonly server: boolean } => {
      const id = userMappingId(statement.role, statement.server);
      const found = foreignData.get(id);
      if (externalServer(statement.server)) {
        uses.foreignData("server", statement.server);
      }
      return {
        id,
        server: serverKnown(statement.server),
        ...(found?.kind === "userMapping" ? { found } : {}),
      };
    };
    const missingMapping = (statement: AlterUserMapping | DropUserMapping, verb: string) =>
      report(
        { name: statement.server },
        "UndeclaredUserMapping",
        `${verb}: user mapping for "${mappingName(mappingRole(statement.role))}" does not exist for server "${statement.server}"`,
      );
    const createUserMapping = (statement: CreateUserMapping) => {
      const identity = { name: statement.server };
      const verb = `CREATE USER MAPPING FOR ${statement.role} SERVER ${statement.server}`;
      const { found, id, server } = mappingOf(statement);
      if (!server) {
        report(
          identity,
          "UndeclaredServer",
          `${verb}: server "${statement.server}" does not exist`,
        );
        return;
      }
      const options = optionsAfter([], statement.options ?? [], identity, verb);
      const role = mappingRole(statement.role);
      const name = mappingName(role);
      if (found !== undefined) {
        if (statement.ifNotExists !== true) {
          report(
            identity,
            "DuplicateUserMapping",
            `${verb}: user mapping for "${name}" already exists for server "${statement.server}"`,
          );
        } else if (
          options === undefined ||
          !schemaValueEqual(
            found as unknown as SchemaValue,
            userMappingModel(statement.role, statement.server, options) as unknown as SchemaValue,
          )
        ) {
          report(
            identity,
            "IgnoredIfNotExists",
            `CREATE USER MAPPING IF NOT EXISTS FOR ${name} SERVER ${statement.server} differs from the existing user mapping and would be skipped`,
          );
        }
        return;
      }
      if (options === undefined) {
        return;
      }
      foreignData.set(id, userMappingModel(statement.role, statement.server, options));
    };
    const alterUserMapping = (statement: AlterUserMapping) => {
      const identity = { name: statement.server };
      const verb = `ALTER USER MAPPING FOR ${statement.role} SERVER ${statement.server}`;
      const { found, id, server } = mappingOf(statement);
      if (!server) {
        report(
          identity,
          "UndeclaredServer",
          `${verb}: server "${statement.server}" does not exist`,
        );
        return;
      }
      if (found === undefined) {
        missingMapping(statement, verb);
        return;
      }
      const options = optionsAfter(found.options ?? [], statement.options, identity, verb);
      if (options !== undefined) {
        foreignData.set(id, mappingWithOptions(found, options));
      }
    };
    const dropUserMapping = (statement: DropUserMapping) => {
      const verb = `DROP USER MAPPING FOR ${statement.role} SERVER ${statement.server}`;
      const { found, id, server } = mappingOf(statement);
      if (!server) {
        if (statement.ifExists !== true) {
          report(
            { name: statement.server },
            "UndeclaredServer",
            `${verb}: server "${statement.server}" does not exist`,
          );
        }
        return;
      }
      if (found === undefined) {
        if (statement.ifExists !== true) {
          missingMapping(statement, verb);
        }
        return;
      }
      foreignData.delete(id);
    };
    // Rules, by target and name (ADR 0061 Decision 11). Their rewrite of data statements waits for
    // PGO-09-4: a data statement on a relation with an enabled rule for its event is refused.
    const rules = new Map<string, DatabaseRule>(from?.rules);
    /** The columns of the row of a table or view, typed; `undefined` when a view's are not known. */
    const rowColumns = (key: string): readonly ListColumn[] | undefined => {
      const table = relations.get(key);
      if (table !== undefined) {
        return table.columns.map((column) => ({
          name: column.name,
          type: column.dataType as DataType,
        }));
      }
      const view = views.get(key);
      return view === undefined
        ? undefined
        : analysed(view.query as unknown as Query).columns?.map((item, at) => ({
            name: view.columns?.[at] ?? item.name,
            type: item.type,
          }));
    };
    const writeOutputsOf = (item: Delete | Insert | Update): Query => ({
      ...writeOutputs(item),
      ...(item.with === undefined
        ? {}
        : { with: item.with, ...(item.recursive === true ? { recursive: true as const } : {}) }),
    });
    /**
     * The table or view a rule statement names, after reporting why PostgreSQL refuses it: a relation
     * that cannot have rules, or none (`DefineQueryRewrite`, `rewriteDefine.c`).
     */
    const ruleRelation = (
      target: TableIdentity,
      verb: string,
      required = true,
    ): "table" | "view" | undefined => {
      const key = tableKey(target);
      const name = JSON.stringify(target.name);
      const refuse = (code: string, reason: string) => report(target, code, `${verb}: ${reason}`);
      if (relations.has(key)) {
        return "table";
      }
      const view = views.get(key);
      if (view !== undefined) {
        if (isMaterialized(view)) {
          refuse("IncompatibleChange", "rules on materialized views are not supported");
          return undefined;
        }
        return "view";
      }
      consult?.(`relation:${key}`);
      if (indexes.has(key) || types.has(key)) {
        refuse("WrongObjectKind", `cannot open relation ${name}`);
      } else if (sequences.has(key)) {
        refuse("WrongObjectKind", `relation ${name} cannot have rules`);
      } else if (structure.externalTables.some((item) => tableKey(item.identity) === key)) {
        refuse(
          "ExternalTriggerTarget",
          `${target.schema}.${target.name} is external, and a rule on it would alter an object outside the managed scope`,
        );
      } else if (temporaryOf(temporaries, target.schema, target.name) !== undefined) {
        refuse(NotModelledYet, `rules on the temporary relation ${name} are not modelled yet`);
      } else if (required) {
        refused(target, verb, {
          code: "UndeclaredTable",
          missing: key,
          reason: `no earlier CREATE TABLE or CREATE VIEW declares ${target.schema}.${target.name}`,
        });
      }
      return undefined;
    };
    const missingRule = (statement: { readonly name: string }, target: TableIdentity) =>
      `rule ${JSON.stringify(statement.name)} for relation ${JSON.stringify(target.name)} does not exist`;
    const createRule = (statement: CreateRule) => {
      const target = relationIdentity(statement.schema, statement.table);
      const key = tableKey(target);
      const verb = `CREATE ${statement.orReplace ? "OR REPLACE " : ""}RULE ${statement.name} ON ${target.schema}.${target.name}`;
      const refuse = (code: string, reason: string) => report(target, code, `${verb}: ${reason}`);
      tooLong(target, `rule ${statement.name}`, [statement.name]);
      const kind = ruleRelation(target, verb);
      if (kind === undefined) {
        return;
      }
      const name = JSON.stringify(target.name);
      const event = statement.event;
      if (event === "SELECT" && kind === "table") {
        refuse("WrongObjectKind", `relation ${name} cannot have ON SELECT rules`);
        return;
      }
      const columns = rowColumns(key);
      const rowNames = columns?.map((column) => column.name);
      const outers = (names: readonly string[]): OuterRelation[] | undefined =>
        columns === undefined
          ? undefined
          : names.map((item) => ({
              columns: columns.map(
                (column) =>
                  [column.name, column.type === "untyped" ? undefined : column.type] as const,
              ),
              name: item,
            }));
      const reported = diagnostics.length;
      /** The names of a statement of the rule, with `OLD` and `NEW` as the outermost level. */
      const resolveNames = (
        node: Delete | Insert | Merge | QueryStatement | Update,
        bare: readonly string[],
        named: readonly string[],
      ) => {
        const { refusals } = resolveDataStatement(
          structure,
          temporaries,
          node,
          (relation) => uses.relation(relation),
          undefined,
          { bare, columns: rowNames, named },
        );
        for (const { identity: at, refusal, verb: written } of refusals) {
          report(
            at,
            refusal.code,
            `${verb}: ${written}: ${refusal.reason}`,
            refusal.column,
            refusal.object,
          );
        }
      };
      const typeProblems = (query: Query, names: readonly string[]) => {
        for (const found of analysed(query, undefined, undefined, outers(names)).problems) {
          report(target, found.code, `${verb}: ${found.message}`);
        }
      };
      // The condition sees one row for `INSERT` and `DELETE`, both for `UPDATE`, qualified or not.
      const conditionRows =
        event === "INSERT" ? ["new"] : event === "UPDATE" ? ["old", "new"] : ["old"];
      let where: Expression | undefined;
      if (statement.where !== undefined) {
        const place = `the WHERE condition of ${verb}`;
        scan(target, place, statement.where);
        where = resolveQuery(calls(target, "function body", place, statement.where)) as Expression;
        const wrapped: QueryStatement = {
          _tag: "QueryStatement",
          query: {
            _tag: "Query",
            body: {
              _tag: "SelectCore",
              columns: [{ _tag: "ExpressionColumn", expression: where }],
              distinct: false,
            },
          },
        };
        resolveNames(wrapped, conditionRows, conditionRows);
        typeProblems(wrapped.query, conditionRows);
      }
      const place = `the actions of ${verb}`;
      const actions: RuleAction[] = [];
      for (const action of statement.actions) {
        if (action._tag === "Notify") {
          actions.push(action);
          continue;
        }
        scan(target, place, action);
        const resolved: Delete | Insert | QueryStatement | Update =
          action._tag === "QueryStatement"
            ? {
                ...action,
                query:
                  event === "SELECT"
                    ? resolveQuery(calls(target, "view", place, action.query))
                    : resolveWrites(
                        resolveQuery(calls(target, "function body", place, action.query)),
                      ),
              }
            : resolveWrites(resolveQuery(calls(target, "function body", place, action)));
        actions.push(resolved);
        if (resolved._tag === "QueryStatement" && selectIntoTable(resolved) !== undefined) {
          refuse("IncompatibleChange", "SELECT ... INTO is not allowed here");
          continue;
        }
        relate(resolved);
        resolveNames(resolved, [], ["old", "new"]);
        if (resolved._tag === "QueryStatement") {
          typeProblems(resolved.query, ["old", "new"]);
        } else if (resolved.returning !== undefined) {
          typeProblems(writeOutputsOf(resolved), ["old", "new"]);
        }
      }
      if (diagnostics.length > reported) {
        return;
      }
      // Parse analysis (`transformRuleStmt`).
      if (statement.where !== undefined && actions.some((item) => item._tag === "Notify")) {
        refuse(
          "IncompatibleChange",
          "rules with WHERE conditions can only have SELECT, INSERT, UPDATE, or DELETE actions",
        );
        return;
      }
      if (
        statement.where !== undefined &&
        actions.some(
          (item) => item._tag === "QueryStatement" && item.query.body._tag === "CompoundSelect",
        )
      ) {
        refuse(
          "IncompatibleChange",
          "conditional UNION/INTERSECT/EXCEPT statements are not implemented",
        );
        return;
      }
      const used = (row: "new" | "old") =>
        readsRow(
          actions.filter((item) => item._tag !== "Notify"),
          row,
        ) ||
        (where !== undefined && readsRow(where, row));
      for (const action of actions) {
        const parts =
          action._tag === "QueryStatement"
            ? action.query.with
            : action._tag === "Notify"
              ? undefined
              : action.with;
        const row = (["old", "new"] as const).find((item) => readsRow(parts, item));
        if (row !== undefined) {
          refuse("IncompatibleChange", `cannot refer to ${row.toUpperCase()} within WITH query`);
          return;
        }
      }
      const forbidden =
        event === "SELECT"
          ? (["old", "new"] as const).find(used)
          : event === "INSERT"
            ? used("old")
              ? "old"
              : undefined
            : event === "DELETE" && used("new")
              ? "new"
              : undefined;
      if (forbidden !== undefined) {
        refuse("IncompatibleChange", `ON ${event} rule cannot use ${forbidden.toUpperCase()}`);
        return;
      }
      const id = ruleKey({ name: statement.name, target });
      if (event === "SELECT") {
        selectRule(statement, target, key, verb, actions, columns);
        return;
      }
      // `DefineQueryRewrite`.
      if (statement.name === viewRuleName) {
        refuse(
          "IncompatibleChange",
          `non-view rule for ${name} must not be named "${viewRuleName}"`,
        );
        return;
      }
      let returning = false;
      for (const action of actions) {
        if (
          action._tag === "Notify" ||
          action._tag === "QueryStatement" ||
          action.returning === undefined
        ) {
          continue;
        }
        if (returning) {
          refuse("IncompatibleChange", "cannot have multiple RETURNING lists in a rule");
          return;
        }
        returning = true;
        if (statement.where !== undefined) {
          refuse("IncompatibleChange", "RETURNING lists are not supported in conditional rules");
          return;
        }
        if (!statement.instead) {
          refuse("IncompatibleChange", "RETURNING lists are not supported in non-INSTEAD rules");
          return;
        }
        const got = analysed(writeOutputsOf(action), undefined, undefined, outers(["old", "new"]));
        const problem =
          columns === undefined || got.columns === undefined
            ? undefined
            : ruleListRefusal(columns, got.columns, false);
        if (problem !== undefined) {
          refuse("IncompatibleChange", problem);
          return;
        }
      }
      const existing = rules.get(id);
      if (existing !== undefined && !statement.orReplace) {
        refuse(
          "DuplicateRule",
          `rule ${JSON.stringify(statement.name)} for relation ${name} already exists`,
        );
        return;
      }
      // PostgreSQL keeps the state and the comment of the rule it replaces.
      rules.set(id, {
        ...(existing?.comment === undefined ? {} : { comment: existing.comment }),
        definition: ruleDefinition(statement, {
          actions,
          enabled: existing === undefined ? undefined : ruleState(existing),
          where,
        }),
        identity: { name: statement.name, schema: target.schema! },
        name: statement.name,
        target,
      });
    };
    /** `ON SELECT`: the `"_RETURN"` rule of a view replaces its query (ADR 0061 Decision 11.2). */
    const selectRule = (
      statement: CreateRule,
      target: TableIdentity,
      key: string,
      verb: string,
      actions: readonly RuleAction[],
      columns: readonly ListColumn[] | undefined,
    ) => {
      const refuse = (code: string, reason: string) => report(target, code, `${verb}: ${reason}`);
      const name = JSON.stringify(target.name);
      const [action] = actions;
      if (!statement.instead || action?._tag !== "QueryStatement") {
        refuse("IncompatibleChange", "rules on SELECT must have action INSTEAD SELECT");
        return;
      }
      if (actions.length > 1) {
        refuse("IncompatibleChange", "multiple actions for rules on SELECT are not implemented");
        return;
      }
      if (writingTags.some((tag) => taggedNodes(action, tag).length > 0)) {
        refuse(
          "IncompatibleChange",
          "rules on SELECT must not contain data-modifying statements in WITH",
        );
        return;
      }
      if (statement.where !== undefined) {
        refuse(
          "IncompatibleChange",
          "event qualifications are not implemented for rules on SELECT",
        );
        return;
      }
      const analysis = analysed(action.query);
      const got = analysis.columns;
      if (columns === undefined || got === undefined) {
        report(
          target,
          NotModelledYet,
          `${verb}: the columns of the rule's query or of the view cannot be typed, so they are not compared; this is not supported yet`,
        );
        return;
      }
      const problem = ruleListRefusal(columns, got, true);
      if (problem !== undefined) {
        refuse("IncompatibleChange", problem);
        return;
      }
      if (!statement.orReplace) {
        refuse("IncompatibleChange", `${name} is already a view`);
        return;
      }
      if (statement.name !== viewRuleName) {
        refuse("IncompatibleChange", `view rule for ${name} must be named "${viewRuleName}"`);
        return;
      }
      const untyped = got.findIndex((item) => item.type === "untyped");
      if (untyped >= 0) {
        report(
          target,
          NotModelledYet,
          `${verb} column ${got[untyped]!.name} has a type UncutSQL cannot infer (add a cast, such as ${got[untyped]!.name}::text); this is not supported yet`,
        );
        return;
      }
      const view = views.get(key)!;
      queryRelations(action.query).forEach((relation) => uses.relation(relation));
      // The options of the view, its comments and its columns stay.
      views.set(key, { ...view, query: action.query as unknown as SchemaValue });
    };
    const alterRule = (statement: AlterRuleRename) => {
      const target = relationIdentity(statement.schema, statement.table);
      const verb = `ALTER RULE ${statement.name} ON ${target.schema}.${target.name} RENAME TO ${statement.to}`;
      const kind = ruleRelation(target, verb);
      if (kind === undefined) {
        return;
      }
      const refuse = (code: string, reason: string) => report(target, code, `${verb}: ${reason}`);
      const id = ruleKey({ name: statement.name, target });
      const found = rules.get(id);
      if (kind === "view" && statement.name === viewRuleName) {
        refuse("IncompatibleChange", "renaming an ON SELECT rule is not allowed");
        return;
      }
      if (found === undefined) {
        refuse("UndeclaredRule", missingRule(statement, target));
        return;
      }
      tooLong(target, `rule ${statement.to}`, [statement.to]);
      if (statement.to === viewRuleName) {
        refuse(
          "IncompatibleChange",
          `non-view rule for ${JSON.stringify(target.name)} must not be named "${viewRuleName}"`,
        );
        return;
      }
      // Renaming a rule to its own name is a duplicate too (PostgreSQL 18.7, checked natively).
      const next = ruleKey({ name: statement.to, target });
      if (rules.has(next)) {
        refuse(
          "DuplicateRule",
          `rule ${JSON.stringify(statement.to)} for relation ${JSON.stringify(target.name)} already exists`,
        );
        return;
      }
      rules.delete(id);
      rules.set(next, {
        ...found,
        identity: { ...found.identity, name: statement.to },
        name: statement.to,
      });
    };
    const dropRule = (statement: DropRule) => {
      const target = relationIdentity(statement.schema, statement.table);
      const verb = `DROP RULE ${statement.name} ON ${target.schema}.${target.name}`;
      const kind = ruleRelation(target, verb, statement.ifExists !== true);
      if (kind === undefined) {
        return;
      }
      if (kind === "view" && statement.name === viewRuleName) {
        report(
          target,
          "DependentObject",
          `${verb}: cannot drop rule ${viewRuleName} on view ${target.name} because view ${target.name} requires it`,
        );
        return;
      }
      if (rules.delete(ruleKey({ name: statement.name, target })) || statement.ifExists === true) {
        return;
      }
      report(target, "UndeclaredRule", `${verb}: ${missingRule(statement, target)}`);
    };
    // Policies, by table and name (ADR 0061 Decision 12).
    const policies = new Map<string, DatabasePolicy>(from?.policies);
    /**
     * Whether the table a policy statement names is a table the replay holds, after reporting why
     * PostgreSQL refuses it (`CreatePolicy`, policy.c): a relation that is no table, or none.
     */
    const policyTable = (target: TableIdentity, verb: string, required = true): boolean => {
      const key = tableKey(target);
      if (relations.has(key)) {
        return true;
      }
      const refuse = (code: string, reason: string) => report(target, code, `${verb}: ${reason}`);
      consult?.(`relation:${key}`);
      if (views.has(key) || indexes.has(key) || types.has(key) || sequences.has(key)) {
        refuse("WrongObjectKind", `${JSON.stringify(target.name)} is not a table`);
      } else if (structure.externalTables.some((item) => tableKey(item.identity) === key)) {
        refuse(
          "ExternalTriggerTarget",
          `${target.schema}.${target.name} is external, and a policy on it would alter an object outside the managed scope`,
        );
      } else if (temporaryOf(temporaries, target.schema, target.name) !== undefined) {
        refuse(
          NotModelledYet,
          `policies on the temporary table ${JSON.stringify(target.name)} are not modelled yet`,
        );
      } else if (required) {
        refused(target, verb, {
          code: "UndeclaredTable",
          missing: key,
          reason: `no earlier CREATE TABLE declares ${target.schema}.${target.name}`,
        });
      }
      return false;
    };
    const missingPolicy = (name: string, target: TableIdentity) =>
      `policy ${JSON.stringify(name)} for table ${JSON.stringify(target.name)} does not exist`;
    const takenPolicy = (name: string, target: TableIdentity) =>
      `policy ${JSON.stringify(name)} for table ${JSON.stringify(target.name)} already exists`;
    /**
     * An expression of a policy, resolved and checked as the engine reads it: the columns of the
     * table are in scope, bare or qualified, and a subquery or a call is allowed. `undefined` after a
     * diagnostic.
     */
    const policyExpression = (
      target: TableIdentity,
      verb: string,
      part: string,
      written: Expression,
      onType?: (type: unknown) => void,
    ): Expression | undefined => {
      const before = diagnostics.length;
      const place = `the ${part} expression of ${verb}`;
      scan(target, place, written);
      const resolved = resolveQuery(
        calls(target, "check", place, written, undefined, () => relations.get(tableKey(target))),
      ) as Expression;
      const srf = setReturningCall(resolved, (name) =>
        [...functions.values()].some((fn) => fn.name === name),
      );
      if (srf !== undefined) {
        report(
          target,
          "SetReturningFunctionCall",
          `${place}: set-returning functions are not allowed in policy expressions (${srf})`,
        );
      }
      const wrapped: QueryStatement = {
        _tag: "QueryStatement",
        query: {
          _tag: "Query",
          body: {
            _tag: "SelectCore",
            columns: [{ _tag: "ExpressionColumn", expression: resolved }],
            distinct: false,
            from: { _tag: "TableReference", schema: target.schema!, table: target.name },
          },
        },
      } as unknown as QueryStatement;
      const { refusals } = resolveDataStatement(structure, temporaries, wrapped, (relation) =>
        uses.relation(relation),
      );
      for (const { identity: at, refusal, verb: written } of refusals) {
        report(
          at,
          refusal.code,
          `${verb}: ${written}: ${refusal.reason}`,
          refusal.column,
          refusal.object,
        );
      }
      // The typing of `calls` reports its own problems; the rest are typed here once.
      if (diagnostics.length === before) {
        const analysis = analysed(wrapped.query);
        for (const found of analysis.problems) {
          report(target, found.code, `${place}: ${found.message}`);
        }
        if (diagnostics.length === before) {
          onType?.(analysis.columns?.[0]?.type);
        }
      }
      return diagnostics.length > before ? undefined : resolved;
    };
    /** Why `statement`'s expressions do not fit the command of the policy, as PostgreSQL words it. */
    const policyCommandRefusal = (
      command: string | undefined,
      using: unknown,
      check: unknown,
      altered: boolean,
    ): string | undefined =>
      command === "insert" && using !== undefined
        ? policyMessages.insertUsing
        : (command === "select" || command === "delete") && check !== undefined
          ? altered
            ? policyMessages.selectCheckAlter
            : policyMessages.selectCheck
          : undefined;
    /** The `USING` and `WITH CHECK` expressions of a statement, resolved; `undefined` after a diagnostic. */
    const policyExpressions = (
      target: TableIdentity,
      verb: string,
      statement: { readonly check?: Expression; readonly using?: Expression },
    ): { readonly check?: Expression; readonly using?: Expression } | undefined => {
      const using =
        statement.using === undefined
          ? undefined
          : policyExpression(target, verb, "USING", statement.using);
      const check =
        statement.check === undefined
          ? undefined
          : policyExpression(target, verb, "WITH CHECK", statement.check);
      return (statement.using !== undefined && using === undefined) ||
        (statement.check !== undefined && check === undefined)
        ? undefined
        : { ...(check === undefined ? {} : { check }), ...(using === undefined ? {} : { using }) };
    };
    const createPolicy = (statement: CreatePolicy) => {
      const target = relationIdentity(statement.schema, statement.table);
      const verb = `CREATE POLICY ${statement.name} ON ${target.schema}.${target.name}`;
      tooLong(target, `policy ${statement.name}`, [statement.name]);
      if (!policyTable(target, verb)) {
        return;
      }
      const parts = policyExpressions(target, verb, statement);
      if (parts === undefined) {
        return;
      }
      const { check, using } = parts;
      const id = policyKey({ name: statement.name, target });
      if (policies.has(id)) {
        report(target, "DuplicatePolicy", `${verb}: ${takenPolicy(statement.name, target)}`);
        return;
      }
      policies.set(id, {
        definition: policyDefinition(statement, {
          check,
          roles: policyRoles(statement.roles),
          using,
        }),
        identity: { name: statement.name, schema: target.schema! },
        name: statement.name,
        target,
      });
    };
    const alterPolicy = (statement: AlterPolicy) => {
      const target = relationIdentity(statement.schema, statement.table);
      const verb =
        statement._tag === "AlterPolicyRename"
          ? `ALTER POLICY ${statement.name} ON ${target.schema}.${target.name} RENAME TO ${statement.to}`
          : `ALTER POLICY ${statement.name} ON ${target.schema}.${target.name}`;
      if (!policyTable(target, verb)) {
        return;
      }
      const id = policyKey({ name: statement.name, target });
      const found = policies.get(id);
      if (found === undefined) {
        report(target, "UndeclaredPolicy", `${verb}: ${missingPolicy(statement.name, target)}`);
        return;
      }
      if (statement._tag === "AlterPolicyRename") {
        tooLong(target, `policy ${statement.to}`, [statement.to]);
        // Renaming a policy to its own name is a duplicate too (PostgreSQL 18.7, checked natively).
        const next = policyKey({ name: statement.to, target });
        if (policies.has(next)) {
          report(target, "DuplicatePolicy", `${verb}: ${takenPolicy(statement.to, target)}`);
          return;
        }
        policies.delete(id);
        policies.set(next, {
          ...found,
          identity: { ...found.identity, name: statement.to },
          name: statement.to,
        });
        return;
      }
      const definition = found.definition as Readonly<Record<string, SchemaValue>>;
      const incompatible = policyCommandRefusal(
        definition["command"] as string | undefined,
        statement.using,
        statement.check,
        true,
      );
      if (incompatible !== undefined) {
        report(target, "IncompatibleChange", `${verb}: ${incompatible}`);
        return;
      }
      const parts = policyExpressions(target, verb, statement);
      if (parts === undefined) {
        return;
      }
      const { check, using } = parts;
      // Only the parts the statement names are replaced; `TO PUBLIC` removes the roles.
      const { check: _check, roles: _roles, using: _using, ...kept } = definition;
      const roles =
        statement.roles === undefined ? definition["roles"] : policyRoles(statement.roles);
      policies.set(id, {
        ...found,
        definition: {
          ...kept,
          ...(roles === undefined ? {} : { roles: roles as SchemaValue }),
          ...((using ?? definition["using"]) === undefined
            ? {}
            : { using: (using ?? definition["using"]) as SchemaValue }),
          ...((check ?? definition["check"]) === undefined
            ? {}
            : { check: (check ?? definition["check"]) as SchemaValue }),
        },
      });
    };
    const dropPolicy = (statement: DropPolicy) => {
      const target = relationIdentity(statement.schema, statement.table);
      const verb = `DROP POLICY ${statement.name} ON ${target.schema}.${target.name}`;
      if (!policyTable(target, verb, statement.ifExists !== true)) {
        return;
      }
      if (
        policies.delete(policyKey({ name: statement.name, target })) ||
        statement.ifExists === true
      ) {
        return;
      }
      report(target, "UndeclaredPolicy", `${verb}: ${missingPolicy(statement.name, target)}`);
    };
    // Publications, by name (ADR 0073 Decision 11).
    const missingPublication = (name: string) =>
      `publication ${JSON.stringify(name)} does not exist`;
    /**
     * The relations a publication object names (`OpenTableList`, publicationcmds.c): the table, its
     * inheritance descendants unless `ONLY`, each checked as `check_publication_add_relation` does
     * (`add`), with the column list and the row filter resolved. A table named twice is one member.
     */
    const publicationObjects = (
      name: string,
      verb: string,
      objects: readonly PublicationObject[],
      add: boolean,
    ): ResolvedObjects | undefined => {
      const identity = { name };
      const tables: PublicationMember[] = [];
      const schemas: string[] = [];
      const seen = new Set<string>();
      const filtered = new Set<string>();
      const listed = new Set<string>();
      const fail = (code: string, message: string) => {
        report(identity, code, `${verb}: ${message}`);
        return undefined;
      };
      for (const item of objects) {
        if (item._tag === "PublicationSchema") {
          const schema = item.current === true ? defaultNamespace : item.schema!;
          if (add && /^pg_|^information_schema$/.test(schema)) {
            return fail(
              "IncompatibleChange",
              `cannot add schema ${JSON.stringify(schema)} to publication. This operation is not supported for system schemas.`,
            );
          }
          if (!namespaces.has(schema)) {
            return fail("UndeclaredNamespace", `schema ${JSON.stringify(schema)} does not exist`);
          }
          if (!schemas.includes(schema)) {
            schemas.push(schema);
          }
          continue;
        }
        const target = relationIdentity(item.schema, item.table);
        const key = tableKey(target);
        const table = relations.get(key);
        if (table === undefined) {
          consult?.(`relation:${key}`);
          if (temporaryOf(temporaries, item.schema, item.table) !== undefined) {
            return fail(
              "IncompatibleChange",
              add
                ? `cannot add relation ${JSON.stringify(target.name)} to publication. This operation is not supported for temporary tables.`
                : `relation ${JSON.stringify(target.name)} is not part of the publication`,
            );
          }
          const kind = views.has(key)
            ? isMaterialized(views.get(key)!)
              ? "materialized views"
              : "views"
            : sequences.has(key)
              ? "sequences"
              : indexes.has(key)
                ? "indexes"
                : /^pg_|^information_schema$/.test(target.schema!)
                  ? "system tables"
                  : undefined;
          if (kind !== undefined) {
            return fail(
              "IncompatibleChange",
              add
                ? `cannot add relation ${JSON.stringify(target.name)} to publication. This operation is not supported for ${kind}.`
                : `relation ${JSON.stringify(target.name)} is not part of the publication`,
            );
          }
          refused(identity, verb, {
            code: "UndeclaredTable",
            missing: key,
            reason: `relation ${JSON.stringify(target.name)} does not exist, or no earlier CREATE TABLE declares ${target.schema}.${target.name}`,
          });
          return undefined;
        }
        const written = table!;
        // The column list, in the order of the table's columns, as PostgreSQL stores it.
        let columns: readonly string[] | undefined;
        if (item.columns !== undefined) {
          const seenColumns = new Set<string>();
          for (const column of item.columns) {
            const found = written.columns.find((candidate) => candidate.name === column);
            if (found === undefined) {
              return fail(
                systemColumnNames.has(column) ? "IncompatibleChange" : "UndeclaredColumn",
                systemColumnNames.has(column)
                  ? `cannot use system column ${JSON.stringify(column)} in publication column list`
                  : `column ${JSON.stringify(column)} of relation ${JSON.stringify(target.name)} does not exist`,
              );
            }
            if (seenColumns.has(column)) {
              return fail(
                "IncompatibleChange",
                `duplicate column ${JSON.stringify(column)} in publication column list`,
              );
            }
            seenColumns.add(column);
            const generated = found.constraints.find((entry) => entry.kind === "Generated");
            if (generated !== undefined && generated.properties["storage"] !== "STORED") {
              return fail(
                "IncompatibleChange",
                `cannot use virtual generated column ${JSON.stringify(column)} in publication column list`,
              );
            }
          }
          columns = written.columns
            .filter((candidate) => seenColumns.has(candidate.name))
            .map((candidate) => candidate.name);
        }
        let where: Expression | undefined;
        if (item.where !== undefined) {
          where = publicationFilter(target, verb, written, item.where);
          if (where === undefined) {
            return undefined;
          }
        }
        const family = [
          { key, table: written },
          ...(item.only === true || isPartitioned(written)
            ? []
            : descendantKeys(relations, key).map((child) => ({
                key: child,
                table: relations.get(child)!,
              }))),
        ];
        for (const [index, member] of family.entries()) {
          if (seen.has(member.key)) {
            // Only a table the statement names is checked: its descendants are skipped.
            if (index > 0) {
              continue;
            }
            if (item.where !== undefined || filtered.has(member.key)) {
              return fail(
                "IncompatibleChange",
                `conflicting or redundant WHERE clauses for table ${JSON.stringify(target.name)}`,
              );
            }
            if (item.columns !== undefined || listed.has(member.key)) {
              return fail(
                "IncompatibleChange",
                `conflicting or redundant column lists for table ${JSON.stringify(target.name)}`,
              );
            }
            continue;
          }
          seen.add(member.key);
          if (where !== undefined) {
            filtered.add(member.key);
          }
          if (columns !== undefined) {
            listed.add(member.key);
          }
          if (add) {
            const kind = isForeignTable(member.table)
              ? "foreign tables"
              : member.table.options?.[unloggedOption] === true
                ? "unlogged tables"
                : undefined;
            if (kind !== undefined) {
              return fail(
                "IncompatibleChange",
                `cannot add relation ${JSON.stringify(member.table.name)} to publication. This operation is not supported for ${kind}.`,
              );
            }
          }
          tables.push({
            ...(columns === undefined ? {} : { columns }),
            identity: member.table.identity,
            ...(where === undefined ? {} : { where: where as unknown as SchemaValue }),
          });
        }
      }
      return { schemas, tables };
    };
    /** A row filter, resolved and checked as `TransformPubWhereClauses` and `check_simple_rowfilter_expr` do. */
    const publicationFilter = (
      target: TableIdentity,
      verb: string,
      table: DatabaseTable,
      written: Expression,
    ): Expression | undefined => {
      let type: unknown;
      const resolved = policyExpression(target, verb, "WHERE", written, (found) => {
        type = found;
      });
      if (resolved === undefined) {
        return undefined;
      }
      if (type !== undefined && type !== "untyped" && typeLabel(type as DataType) !== "boolean") {
        report(
          target,
          "IncompatibleChange",
          `${verb}: argument of PUBLICATION WHERE must be type boolean, not type ${typeLabel(type as DataType)}`,
        );
        return undefined;
      }
      const problem = filterProblem(resolved, table);
      if (problem !== undefined) {
        report(target, problem.code, `${verb}: ${problem.message}`);
        return undefined;
      }
      return resolved;
    };
    const partitionedTable = (identity: TableIdentity) =>
      isPartitioned(relations.get(tableKey(identity)));
    const createPublication = (statement: CreatePublication) => {
      const identity = { name: statement.name };
      const verb = `CREATE PUBLICATION ${statement.name}`;
      tooLong(identity, `publication ${statement.name}`, [statement.name]);
      if (publications.has(statement.name) || externalPublication(statement.name)) {
        report(
          identity,
          "DuplicatePublication",
          `${verb}: publication ${JSON.stringify(statement.name)} already exists`,
        );
        return;
      }
      let state = initialPublication(statement.parameters, statement.allTables === true);
      if (statement.objects !== undefined) {
        const resolved = publicationObjects(statement.name, verb, statement.objects, true);
        if (resolved === undefined) {
          return;
        }
        const changed = changeObjects(statement.name, state, "ADD", resolved, partitionedTable);
        if ("refusal" in changed) {
          report(identity, changed.refusal.code, `${verb}: ${changed.refusal.message}`);
          return;
        }
        state = changed.state;
      }
      publications.set(statement.name, {
        definition: publicationDefinition(state),
        name: statement.name,
      });
    };
    /**
     * `ALTER PUBLICATION <external> ADD | DROP | SET TABLE` acts on the managed members, checked as a
     * managed publication's are; everything else of an external publication is refused (Decision 17.3).
     */
    const alterExternalPublication = (statement: AlterPublication, verb: string) => {
      const identity = { name: statement.name };
      if (statement._tag !== "AlterPublicationObjects") {
        refuseExternal(statement.name, "UndeclaredPublication", verb, "publication");
        return;
      }
      if (statement.objects.some((item) => item._tag === "PublicationSchema")) {
        report(
          identity,
          "UndeclaredPublication",
          `${verb}: publication "${statement.name}" is external, which another tool owns; only its TABLE members among managed tables are managed`,
        );
        return;
      }
      uses.publication(statement.name);
      const held = externalPublicationMembers.get(statement.name);
      const state =
        (held && publicationState(held.definition)) ?? initialPublication(undefined, false);
      const resolved = publicationObjects(
        statement.name,
        verb,
        statement.objects,
        statement.action !== "DROP",
      );
      if (resolved === undefined) {
        return;
      }
      const changed = changeObjects(
        statement.name,
        state,
        statement.action,
        resolved,
        partitionedTable,
      );
      if ("refusal" in changed) {
        report(identity, changed.refusal.code, `${verb}: ${changed.refusal.message}`);
        return;
      }
      externalPublicationMembers.set(statement.name, {
        definition: publicationDefinition(changed.state),
        name: statement.name,
      });
    };
    const alterPublication = (statement: AlterPublication) => {
      const identity = { name: statement.name };
      const verb =
        statement._tag === "AlterPublicationRename"
          ? `ALTER PUBLICATION ${statement.name} RENAME TO ${statement.to}`
          : `ALTER PUBLICATION ${statement.name}`;
      const found = publications.get(statement.name);
      if (found === undefined && externalPublication(statement.name)) {
        alterExternalPublication(statement, verb);
        return;
      }
      if (found === undefined) {
        report(
          identity,
          "UndeclaredPublication",
          `${verb}: ${missingPublication(statement.name)}, or no earlier CREATE PUBLICATION declares it`,
        );
        return;
      }
      const state = publicationState(found.definition);
      if (state === undefined) {
        report(
          identity,
          NotModelledYet,
          `${verb}: the publication has a definition UncutSQL cannot read`,
        );
        return;
      }
      const set = (next: PublicationState) =>
        publications.set(statement.name, { ...found, definition: publicationDefinition(next) });
      switch (statement._tag) {
        case "AlterPublicationRename": {
          // Renaming to its own name is a duplicate too (PostgreSQL 18.7, checked natively).
          if (publications.has(statement.to) || externalPublication(statement.to)) {
            report(
              identity,
              "DuplicatePublication",
              `${verb}: publication ${JSON.stringify(statement.to)} already exists`,
            );
            return;
          }
          tooLong(identity, `publication ${statement.to}`, [statement.to]);
          publications.delete(statement.name);
          publications.set(statement.to, { ...found, name: statement.to });
          moveSlot(
            comments,
            slotOf("publication", statement.name),
            slotOf("publication", statement.to),
          );
          return;
        }
        case "AlterPublicationOwner":
          set(
            withPublicationOwner(state, isOwnerWord(statement.role) ? undefined : statement.role),
          );
          return;
        case "AlterPublicationParameters": {
          const next = withParameters(state, statement.parameters);
          if (state.viaRoot && !next.viaRoot) {
            const refusal = viaRootRefusal(statement.name, next, partitionedTable);
            if (refusal !== undefined) {
              report(identity, refusal.refusal.code, `${verb}: ${refusal.refusal.message}`);
              return;
            }
          }
          set(next);
          return;
        }
        case "AlterPublicationObjects": {
          const resolved = publicationObjects(
            statement.name,
            verb,
            statement.objects,
            statement.action !== "DROP",
          );
          if (resolved === undefined) {
            return;
          }
          const changed = changeObjects(
            statement.name,
            state,
            statement.action,
            resolved,
            partitionedTable,
          );
          if ("refusal" in changed) {
            report(identity, changed.refusal.code, `${verb}: ${changed.refusal.message}`);
            return;
          }
          set(changed.state);
          return;
        }
      }
    };
    const dropPublication = (statement: DropPublication) => {
      const owned = statement.names.find(
        (name) => !publications.has(name) && externalPublication(name),
      );
      if (owned !== undefined) {
        refuseExternal(
          owned,
          "UndeclaredPublication",
          `DROP PUBLICATION ${statement.names.join(", ")}`,
          "publication",
        );
        return;
      }
      const missing = statement.names.filter((name) => !publications.has(name));
      if (missing.length > 0 && statement.ifExists !== true) {
        report(
          { name: missing[0]! },
          "UndeclaredPublication",
          `DROP PUBLICATION ${statement.names.join(", ")}: ${missingPublication(missing[0]!)}, or no earlier CREATE PUBLICATION declares it`,
        );
        return;
      }
      for (const name of statement.names) {
        publications.delete(name);
      }
    };
    // Subscriptions, by name (ADR 0073 Decision 12). Replay checks neither the connection nor the
    // remote publications (Decision 16.3), and a subscription has no data-flow effect (Decision 12.3).
    const missingSubscription = (name: string) =>
      `subscription ${JSON.stringify(name)} does not exist`;
    const createSubscription = (statement: CreateSubscription) => {
      const identity = { name: statement.name };
      const verb = `CREATE SUBSCRIPTION ${statement.name}`;
      tooLong(identity, `subscription ${statement.name}`, [statement.name]);
      if (subscriptions.has(statement.name)) {
        report(
          identity,
          "DuplicateSubscription",
          `${verb}: subscription ${JSON.stringify(statement.name)} already exists`,
        );
        return;
      }
      const made = createdSubscription(
        statement.name,
        statement.connection,
        statement.publications,
        statement.parameters,
      );
      if ("refusal" in made) {
        report(identity, made.refusal.code, `${verb}: ${made.refusal.message}`);
        return;
      }
      subscriptions.set(statement.name, {
        definition: subscriptionDefinition(statement.name, made.state),
        name: statement.name,
      });
    };
    const alterSubscription = (statement: AlterSubscription) => {
      const identity = { name: statement.name };
      const verb =
        statement._tag === "AlterSubscriptionRename"
          ? `ALTER SUBSCRIPTION ${statement.name} RENAME TO ${statement.to}`
          : `ALTER SUBSCRIPTION ${statement.name}`;
      const found = subscriptions.get(statement.name);
      if (found === undefined) {
        report(
          identity,
          "UndeclaredSubscription",
          `${verb}: ${missingSubscription(statement.name)}, or no earlier CREATE SUBSCRIPTION declares it`,
        );
        return;
      }
      const state = subscriptionState(statement.name, found.definition);
      if (state === undefined) {
        report(
          identity,
          NotModelledYet,
          `${verb}: the subscription has a definition UncutSQL cannot read`,
        );
        return;
      }
      const store = (made: ReturnType<typeof subscriptionEnabled>, name = statement.name) => {
        if ("refusal" in made) {
          report(identity, made.refusal.code, `${verb}: ${made.refusal.message}`);
          return;
        }
        if (name !== statement.name) {
          subscriptions.delete(statement.name);
          moveSlot(comments, slotOf("subscription", statement.name), slotOf("subscription", name));
        }
        subscriptions.set(name, {
          ...found,
          definition: subscriptionDefinition(name, made.state),
          name,
        });
      };
      switch (statement._tag) {
        case "AlterSubscriptionRename": {
          // Renaming to its own name is a duplicate too (PostgreSQL 18.7, checked natively).
          if (subscriptions.has(statement.to)) {
            report(
              identity,
              "DuplicateSubscription",
              `${verb}: subscription ${JSON.stringify(statement.to)} already exists`,
            );
            return;
          }
          tooLong(identity, `subscription ${statement.to}`, [statement.to]);
          // The slot keeps its name: the state holds it resolved.
          store({ state }, statement.to);
          return;
        }
        case "AlterSubscriptionOwner":
          store({
            state: withSubscriptionOwner(
              state,
              isOwnerWord(statement.role) ? undefined : statement.role,
            ),
          });
          return;
        case "AlterSubscriptionConnection":
          store({ state: { ...state, connection: statement.connection } });
          return;
        case "AlterSubscriptionParameters":
          store(subscriptionWithParameters(state, statement.parameters));
          return;
        case "AlterSubscriptionState":
          store(subscriptionEnabled(state, statement.enabled));
          return;
        case "AlterSubscriptionPublications":
          store(
            subscriptionPublications(
              statement.name,
              state,
              statement.action,
              statement.publications,
              statement.refresh !== false,
            ),
          );
          return;
        case "AlterSubscriptionRefresh":
          store(subscriptionRefreshed(state));
          return;
        case "AlterSubscriptionSkip": {
          const refused = skipRefusal(statement.lsn);
          if (refused !== undefined) {
            report(identity, refused.code, `${verb}: ${refused.message}`);
          }
          return;
        }
      }
    };
    const dropSubscription = (statement: DropSubscription) => {
      if (!subscriptions.delete(statement.name) && statement.ifExists !== true) {
        report(
          { name: statement.name },
          "UndeclaredSubscription",
          `DROP SUBSCRIPTION ${statement.name}: ${missingSubscription(statement.name)}, or no earlier CREATE SUBSCRIPTION declares it`,
        );
      }
    };
    // Extended statistics, by schema and name (ADR 0061 Decision 14.2).
    const statistics = new Map<string, DatabaseStatistics>(from?.statistics);
    /**
     * The table (or materialized view, typed as an index types it) a `CREATE STATISTICS` names, or
     * `undefined` after reporting why PostgreSQL refuses it (`CreateStatistics`, statscmds.c).
     */
    const statisticsTable = (
      target: TableIdentity,
      report_: TableIdentity,
      verb: string,
    ): DatabaseTable | undefined => {
      const key = tableKey(target);
      const found = relations.get(key);
      if (found !== undefined) {
        return found;
      }
      consult?.(`relation:${key}`);
      const view = views.get(key);
      if (view !== undefined && isMaterialized(view)) {
        const output = viewOutput(view);
        if (output === undefined) {
          report(
            report_,
            NotModelledYet,
            `${verb}: materialized view ${target.schema}.${target.name} has columns UncutSQL cannot know; this is not supported yet`,
          );
          return undefined;
        }
        return {
          columns: output.map(({ name, type }) => ({
            constraints: [],
            dataType: type as DataType,
            key: name,
            name,
          })),
          constraints: [],
          identity: view.identity,
          name: view.name,
          options: {},
        };
      }
      if (view !== undefined || indexes.has(key) || types.has(key) || sequences.has(key)) {
        report(
          report_,
          "WrongObjectKind",
          `${verb}: cannot define statistics for relation ${JSON.stringify(target.name)}`,
        );
      } else if (structure.externalTables.some((item) => tableKey(item.identity) === key)) {
        report(
          report_,
          "ExternalTriggerTarget",
          `${verb}: ${target.schema}.${target.name} is external, and statistics on it would alter an object outside the managed scope`,
        );
      } else if (temporaryOf(temporaries, target.schema, target.name) !== undefined) {
        report(
          report_,
          NotModelledYet,
          `${verb}: statistics on the temporary table ${JSON.stringify(target.name)} are not modelled yet`,
        );
      } else {
        refused(report_, verb, {
          code: "UndeclaredTable",
          missing: key,
          reason: `no earlier CREATE TABLE declares ${target.schema}.${target.name}`,
        });
      }
      return undefined;
    };
    const createStatistics = (statement: CreateStatistics) => {
      const target = relationIdentity(statement.tableSchema, statement.table);
      // A given name is placed in the first schema of the search path (or the one it names), an
      // omitted name in the schema of the table (checked natively).
      const schema =
        statement.name === undefined
          ? target.schema!
          : relationIdentity(statement.schema, statement.name).schema!;
      const at: TableIdentity = { name: statement.name ?? target.name, schema };
      const verb = `CREATE STATISTICS ${statement.name === undefined ? `ON ${target.schema}.${target.name}` : `${schema}.${statement.name}`}`;
      tooLong(at, `statistics ${at.name}`, [
        statement.name,
        ...statement.terms.flatMap((term) =>
          term._tag === "StatisticsColumn" ? [term.column] : [],
        ),
      ]);
      const owner = statisticsTable(target, at, verb);
      if (owner === undefined) {
        return;
      }
      if (statement.name !== undefined && !namespaces.has(schema)) {
        report(
          at,
          "UndeclaredNamespace",
          `${verb}: ${missingSchema(statement.schema, schema, `Statistics ${statement.name}`)}`,
        );
        return;
      }
      const existing = statement.name === undefined ? undefined : statistics.get(tableKey(at));
      /** Whether PostgreSQL finds a default btree class for a column or expression type. */
      const hasClass = (type: unknown): boolean =>
        type === undefined ||
        type === "untyped" ||
        hasDefaultBtreeClass(type as DataType, {
          classes: classScope(),
          domainBase: (domain) => {
            const found = domains.get(tableKey({ name: domain.name, schema: domain.schema! }));
            return found === undefined ? undefined : baseOf(found);
          },
          isBaseType: (named) =>
            types.get(tableKey({ name: named.name, schema: named.schema! }))?.kind === "base",
        });
      /** The model of what the statement names, after the checks of `CreateStatistics`. */
      const build = () => {
        const problem = (code: string, message: string, column?: string) =>
          report(at, code, `${verb}: ${message}`, column);
        if (statement.terms.length > maxStatisticsTerms) {
          // PostgreSQL: 54011, "cannot have more than 8 columns in statistics", counted over the
          // columns and expressions together. A program limit has no code of its own in the
          // dialect: it is an `IncompatibleChange` (ADR 0061 Decision 14.2 (a)).
          problem("IncompatibleChange", "cannot have more than 8 columns in statistics");
          return undefined;
        }
        const names = owner.columns.map((column) => column.name);
        const before = diagnostics.length;
        const columns: string[] = [];
        const expressions: unknown[] = [];
        const seen = new Set<string>();
        for (const term of statement.terms) {
          let column = term._tag === "StatisticsColumn" ? term.column : undefined;
          let expression: unknown;
          if (term._tag === "StatisticsExpression") {
            const stripped = withoutQualifiers(term.expression, target);
            if (stripped.foreign !== undefined) {
              report(
                at,
                "UndeclaredTable",
                `${verb}: missing FROM-clause entry for table ${JSON.stringify(stripped.foreign)}`,
              );
              continue;
            }
            const bare = stripped.node as Expression;
            if (bare._tag === "ColumnReference" && bare.table === undefined) {
              column = bare.column;
            } else {
              expression = bare;
            }
          }
          if (column !== undefined) {
            if (systemColumns.has(column)) {
              problem(
                "IncompatibleChange",
                "statistics creation on system columns is not supported",
              );
            } else if (!names.includes(column)) {
              problem(
                "UndeclaredColumn",
                `column ${JSON.stringify(column)} does not exist in ${target.schema}.${target.name}`,
                column,
              );
            } else if (!hasClass(owner.columns.find((item) => item.name === column)?.dataType)) {
              problem(
                "IncompatibleChange",
                noBtreeClassMessage(
                  owner.columns.find((item) => item.name === column)!
                    .dataType as unknown as DataType,
                  column,
                ),
                column,
              );
            } else if (columns.includes(column)) {
              problem("DuplicateColumn", "duplicate column name in statistics definition", column);
            } else {
              columns.push(column);
            }
            continue;
          }
          const unknown = undeclaredIndexColumns(
            { terms: [{ expression }] } as unknown as CreateIndex,
            target,
            names,
          );
          for (const missing of unknown) {
            problem(
              "UndeclaredColumn",
              `column ${JSON.stringify(missing)} does not exist`,
              missing,
            );
          }
          if (unknown.length) {
            continue;
          }
          if (taggedNodes(expression, "Query").length > 0) {
            problem("IncompatibleChange", "cannot use subquery in statistics expression");
            continue;
          }
          scan(at, verb, expression);
          const resolved = calls(
            at,
            "check",
            `the expression of ${verb}`,
            expression as Expression,
            undefined,
            () => owner,
          );
          const srf = setReturningCall(resolved, (name) =>
            [...functions.values()].some((fn) => fn.name === name),
          );
          if (srf !== undefined) {
            problem(
              "SetReturningFunctionCall",
              `set-returning functions are not allowed in statistics expressions (${srf})`,
            );
            continue;
          }
          // An expression among other terms needs a default btree class; a single one does not.
          const type =
            statement.terms.length > 1
              ? analysed({
                  _tag: "Query",
                  body: {
                    _tag: "SelectCore",
                    columns: [{ _tag: "ExpressionColumn", expression: resolved }],
                    distinct: false,
                    from: { _tag: "TableReference", schema: target.schema!, table: target.name },
                  },
                } as unknown as Query).columns?.[0]?.type
              : undefined;
          if (type !== undefined && type !== "untyped" && !hasClass(type)) {
            problem("IncompatibleChange", noBtreeClassMessage(type));
            continue;
          }
          const text = JSON.stringify(resolved);
          if (seen.has(text)) {
            problem("DuplicateColumn", "duplicate expression in statistics definition");
          } else {
            seen.add(text);
            expressions.push(resolved);
          }
        }
        if (diagnostics.length > before) {
          return undefined;
        }
        if (columns.length + expressions.length < 2 && expressions.length !== 1) {
          problem("IncompatibleChange", "extended statistics require at least 2 columns");
          return undefined;
        }
        if (statement.kinds !== undefined && columns.length === 0 && expressions.length === 1) {
          problem(
            "IncompatibleChange",
            "when building statistics on a single expression, statistics kinds may not be specified",
          );
          return undefined;
        }
        return statisticsDefinition({
          columns: columns.toSorted((left, right) => names.indexOf(left) - names.indexOf(right)),
          expressions,
          kinds: modelKinds(statement.kinds),
        });
      };
      if (existing !== undefined) {
        if (statement.ifNotExists !== true) {
          report(at, "DuplicateStatistics", `${verb}: ${takenStatistics(statement.name!)}`);
          return;
        }
        // The engine skips the statement before it checks the terms: nothing is lost when it is
        // the same object, and a different one would be silently skipped.
        const before = diagnostics.length;
        const definition = build();
        diagnostics.length = before;
        const {
          [ownerOption]: _owner,
          [statisticsTargetOption]: _target,
          ...kept
        } = existing.definition as Record<string, SchemaValue>;
        if (
          definition === undefined ||
          tableKey(existing.target) !== tableKey(target) ||
          !schemaValueEqual(kept, definition)
        ) {
          report(
            at,
            "IgnoredIfNotExists",
            `CREATE STATISTICS IF NOT EXISTS ${schema}.${statement.name} differs from the existing statistics and would be skipped`,
          );
        }
        return;
      }
      const definition = build();
      if (definition === undefined) {
        return;
      }
      const name =
        statement.name ??
        derivedStatisticsName(target.name, statement.terms, (candidate) =>
          statistics.has(tableKey({ name: candidate, schema })),
        );
      const identity = { name, schema };
      if (statement.name === undefined) {
        tooLong(at, `statistics ${name}`, [name]);
      }
      statistics.set(tableKey(identity), { definition, identity, name, target });
    };
    const takenStatistics = (name: string) =>
      `statistics object ${JSON.stringify(name)} already exists`;
    /**
     * The statistics a name finds, `undefined` after reporting why not: a schema that is not there,
     * or no such statistics, unless `ifExists`.
     */
    const findStatistics = (
      written: { readonly name: string; readonly schema?: string },
      verb: string,
      ifExists: boolean,
    ): DatabaseStatistics | undefined => {
      const identity = relationIdentity(written.schema, written.name);
      if (written.schema !== undefined && !namespaces.has(written.schema)) {
        if (!ifExists) {
          report(
            identity,
            "UndeclaredNamespace",
            `${verb}: schema ${JSON.stringify(written.schema)} does not exist`,
          );
        }
        return undefined;
      }
      const found = statistics.get(tableKey(identity));
      if (found === undefined && !ifExists) {
        report(
          identity,
          "UndeclaredStatistics",
          `${verb}: statistics object ${JSON.stringify(written.schema === undefined ? written.name : `${written.schema}.${written.name}`)} does not exist`,
        );
      }
      return found;
    };
    const alterStatistics = (statement: AlterStatistics) => {
      const ifExists = statement._tag === "AlterStatisticsSetTarget" && statement.ifExists === true;
      const label = `${relationIdentity(statement.schema, statement.name).schema}.${statement.name}`;
      const verb = `ALTER STATISTICS ${label}`;
      const found = findStatistics(statement, verb, ifExists);
      if (found === undefined) {
        return;
      }
      const id = tableKey(found.identity);
      const definition = found.definition as Readonly<Record<string, SchemaValue>>;
      const without = (key: string) => {
        const { [key]: _removed, ...rest } = definition;
        return rest;
      };
      switch (statement._tag) {
        case "AlterStatisticsOwner":
          statistics.set(id, {
            ...found,
            definition: isOwnerWord(statement.role)
              ? without(ownerOption)
              : { ...definition, [ownerOption]: statement.role },
          });
          return;
        case "AlterStatisticsRename": {
          tooLong(found.identity, `statistics ${statement.to}`, [statement.to]);
          const next = { ...found.identity, name: statement.to };
          // A rename onto its own name is a duplicate too (checked natively).
          if (statistics.has(tableKey(next))) {
            report(
              found.identity,
              "DuplicateStatistics",
              `${verb} RENAME TO ${statement.to}: statistics object ${JSON.stringify(statement.to)} already exists in schema ${JSON.stringify(next.schema)}`,
            );
            return;
          }
          statistics.delete(id);
          statistics.set(tableKey(next), { ...found, identity: next, name: statement.to });
          return;
        }
        case "AlterStatisticsSetSchema": {
          if (!namespaces.has(statement.target)) {
            report(
              found.identity,
              "UndeclaredNamespace",
              `${verb} SET SCHEMA ${statement.target}: schema ${JSON.stringify(statement.target)} does not exist`,
            );
            return;
          }
          const next = { ...found.identity, schema: statement.target };
          if (statement.target === found.identity.schema) {
            return;
          }
          if (statistics.has(tableKey(next))) {
            report(
              found.identity,
              "DuplicateStatistics",
              `${verb} SET SCHEMA ${statement.target}: statistics object ${JSON.stringify(found.name)} already exists in schema ${JSON.stringify(statement.target)}`,
            );
            return;
          }
          statistics.delete(id);
          statistics.set(tableKey(next), { ...found, identity: next });
          return;
        }
        case "AlterStatisticsSetTarget": {
          const checked = statisticsEntry(statement.target);
          if ("refusal" in checked) {
            report(found.identity, "IncompatibleChange", `${verb}: ${checked.refusal}`);
            return;
          }
          const level = checked.entry?.properties["target"] as number | undefined;
          statistics.set(id, {
            ...found,
            definition:
              level === undefined
                ? without(statisticsTargetOption)
                : { ...definition, [statisticsTargetOption]: level },
          });
          return;
        }
      }
    };
    const dropStatistics = (statement: DropStatistics) => {
      const verb = `DROP STATISTICS ${statement.names
        .map((item) => `${relationIdentity(item.schema, item.name).schema}.${item.name}`)
        .join(", ")}`;
      // A statement drops all its statistics or none.
      const before = diagnostics.length;
      const found = statement.names.map((item) =>
        findStatistics(item, verb, statement.ifExists === true),
      );
      if (diagnostics.length > before) {
        return;
      }
      for (const item of found) {
        if (item !== undefined) {
          statistics.delete(tableKey(item.identity));
        }
      }
    };
    /** `ALTER TABLE … ENABLE [REPLICA | ALWAYS] | DISABLE RULE name`. */
    const setRuleState = (target: TableIdentity, verb: string, action: AlterTableSetRule) => {
      const id = ruleKey({ name: action.name, target });
      const found = rules.get(id);
      if (found === undefined) {
        report(target, "UndeclaredRule", `${verb}: ${missingRule(action, target)}`);
        return;
      }
      rules.set(id, withRuleState(found, ruleStateOfMode(action.mode)));
    };
    /**
     * Why PostgreSQL's rule rewrite refuses a data statement, or why it waits, or `undefined` (ADR
     * 0061 Decisions 11.3 and 11.5): `RETURNING`, `ON CONFLICT`, `MERGE`, data-modifying `WITH`
     * parts and a `WITH` rewritten into several queries are refused as PostgreSQL refuses them
     * (0A000), a cycle as 42P17. Only the rules an automatic view update reaches wait.
     */
    const ruleRewriteRefusal = (
      statement: DataStatement,
    ): { readonly code: string; readonly reason: string } | undefined => {
      if (rules.size === 0) {
        return undefined;
      }
      const refusal = rulesRefusal(structure, temporaries, statement);
      if (refusal !== undefined) {
        return { code: "IncompatibleChange", reason: refusal.reason };
      }
      // The statement's own queries, then its data-modifying WITH parts and what they become.
      const queries: DataStatement[] = [];
      if (
        statement._tag === "Delete" ||
        statement._tag === "Insert" ||
        statement._tag === "Update"
      ) {
        const rewrite = ruleRewrite(structure, qualified(statement, temporaries));
        queries.push(
          ...(rewrite?._tag === "Rewritten"
            ? rewrite.queries.map((item) => item.statement)
            : [statement]),
        );
      }
      const holder: WithClause =
        statement._tag === "QueryStatement"
          ? statement.query
          : "with" in statement
            ? statement
            : {};
      const inParts = partsRewrite(structure, temporaries, statement);
      for (const [at, cte] of (holder.with ?? []).entries()) {
        if (!isCteWrite(cte.query)) {
          continue;
        }
        const part = qualified(cte.query, temporaries);
        const substitutes = inParts?._tag === "Rewritten" ? inParts.parts.get(at) : undefined;
        if (substitutes !== undefined) {
          queries.push(...substitutes.map((item) => item.statement));
        } else if (part._tag !== "Merge") {
          queries.push(part as DataStatement);
        }
      }
      for (const query of queries) {
        if (query._tag !== "Delete" && query._tag !== "Insert" && query._tag !== "Update") {
          continue;
        }
        const own = relationIdentity(query.schema, query.name);
        if (!views.has(tableKey(own))) {
          continue;
        }
        const { facts: through, view } = resolveDataStatement(structure, temporaries, query);
        const lower = view?._tag === "Table" ? view.levels.map((level) => level.identity) : [];
        const below = [
          ...lower.filter((level) => tableKey(level) !== tableKey(own)),
          ...(through.writes === "every table" ? [] : through.writes.tables),
        ];
        for (const table of below) {
          const [rule] = firingRules(structure, table, query._tag.toLowerCase());
          if (tableKey(table) !== tableKey(own) && rule !== undefined) {
            return {
              code: NotModelledYet,
              reason: `rule ${rule.name} on ${table.schema}.${table.name} applies to it through the automatically updatable view ${own.schema}.${own.name}, and that rewrite is not modelled yet`,
            };
          }
        }
      }
      return undefined;
    };
    /** A constraint trigger also records a constraint of its name (ADR 0027 Decision 2, P6). */
    const checkConstraintTriggers = () => {
      for (const trigger of triggers.values()) {
        const table = relations.get(tableKey(trigger.target));
        if (
          (trigger.definition as { readonly constraint?: unknown }).constraint !== undefined &&
          table !== undefined &&
          tableConstraintNames(table).some((item) => item.name === trigger.name)
        ) {
          report(
            trigger.target,
            "DuplicateConstraintName",
            `Constraint trigger ${trigger.name} on ${trigger.target.schema}.${trigger.target.name} has the name of a constraint of the table`,
          );
        }
      }
    };
    // Managed enums resolve once declared, external ones in any order (ADR 0028 Decision 3).
    const enums = new Map<string, DatabaseEnum>(from?.enums);
    // Composite and shell types (ADR 0057 Decision 5), which share the type name space.
    const types = new Map<string, DatabaseType>(from?.types);
    // Domains (ADR 0057 Decision 7), which share the type name space.
    const domains = new Map<string, DatabaseDomain>(from?.domains);
    const externalEnums: DatabaseEnum[] = [...(from?.externalEnums ?? [])];
    const scope = enumScope(standing, enums, types, domains);
    const externalTypes = new Map(from?.externalTypes ?? scope.external);
    const enumTypes: EnumScope = {
      ...scope,
      external: externalTypes,
      managed: consulting(
        new ConsultedSet(scope.managed),
        consult && ((key) => consult(`type:${key}`)),
      ),
      namespaces: consulting(
        new ConsultedSet(scope.namespaces),
        consult && ((name) => consult(`namespace:${name}`)),
      ),
      removed: new Set(from?.removedTypes),
    };
    if (consult !== undefined) {
      // Any type the document declares can be the one a name differs from only in case.
      Object.defineProperty(enumTypes, "all", {
        get: () => {
          consult("types:*");
          return scope.all;
        },
      });
    }
    const reportEnum = ({ code, column, identity, message }: EnumProblem) =>
      report(identity, code, message, column);
    const createEnumType = (statement: CreateEnumType) => {
      const { enum: item, problems } = enumModel(statement);
      problems.forEach(reportEnum);
      const shadowed = shadowedTypeName(statement);
      if (shadowed !== undefined) {
        reportEnum(shadowed);
      }
      const label = `${item.identity.schema}.${item.name}`;
      if (!namespaces.has(item.identity.schema!)) {
        report(
          item.identity,
          "UndeclaredNamespace",
          missingSchema(statement.schema, item.identity.schema, `Type ${label}`),
        );
      }
      const key = tableKey(item.identity);
      if (enums.has(key)) {
        report(
          item.identity,
          "DuplicateType",
          `Type ${label} is declared twice; a schema file declares each type once`,
        );
        return;
      }
      // An enum completes the shell type of its name, as PostgreSQL's TypeCreate does.
      if (types.get(key)?.kind === "shell") {
        types.delete(key);
        // A comment on the shell is keyed by the type slot; the enum is keyed by its own slot.
        moveSlot(comments, slotOf("type", key), slotOf("enum", key));
        enums.set(key, item);
        enumTypes.removed.delete(key);
        return;
      }
      if (
        types.has(key) ||
        domains.has(key) ||
        rangeOfMultirange(types.values(), key) !== undefined
      ) {
        report(
          item.identity,
          "DuplicateType",
          `CREATE TYPE ${label}: type ${JSON.stringify(item.name)} already exists`,
        );
        return;
      }
      enums.set(key, item);
      enumTypes.removed.delete(key);
    };
    /** What holds the type name `key`, or none: a type, or the row type of a relation. */
    const typeHolder = (key: string): string | undefined =>
      enums.has(key) ||
      types.has(key) ||
      domains.has(key) ||
      rangeOfMultirange(types.values(), key) !== undefined
        ? "a type"
        : relations.has(key)
          ? "the row type of a table"
          : views.has(key)
            ? "the row type of a view"
            : externalTables.some((table) => tableKey(table.identity) === key)
              ? "the row type of an external table"
              : undefined;
    /** `CREATE TYPE name`, `CREATE TYPE name AS (…)` and `CREATE TYPE name AS RANGE (…)`. */
    const createType = (
      statement: CreateBaseType | CreateCompositeType | CreateRangeType | CreateShellType,
    ) => {
      const composite = statement._tag === "CreateCompositeType";
      const range = statement._tag === "CreateRangeType";
      const own = tableKey(relationIdentity(statement.schema, statement.name));
      // A range type or a base type completes the shell type of its name.
      const completes =
        (range || statement._tag === "CreateBaseType") && types.get(own)?.kind === "shell";
      const { problems, type: item } = composite
        ? compositeModel(statement)
        : statement._tag === "CreateBaseType"
          ? (() => {
              const found = baseModel(statement, {
                functions: () => [...callableFunctions(functions.values()), ...externalFunctions],
                shell: completes,
                used: (fn) => uses.function(fn),
              });
              return {
                problems: found.problems.map((problem) => ({
                  ...problem,
                  identity: found.type.identity,
                })),
                type: found.type,
              };
            })()
          : range
            ? (() => {
                const found = rangeModel(statement, {
                  classes: classScope(),
                  collationProblem: (reference) => collationProblem(reference, collationScope),
                  functions: () => [...callableFunctions(functions.values()), ...externalFunctions],
                  shell: completes,
                });
                return {
                  problems: found.problems.map((problem) => ({
                    ...problem,
                    identity: found.type.identity,
                  })),
                  type: found.type,
                };
              })()
            : { problems: [], type: shellModel(statement) };
      const { identity } = item;
      // A name that is taken is reported alone, as PostgreSQL does before it looks for a shell.
      (statement._tag === "CreateBaseType" && !completes && typeHolder(own) !== undefined
        ? []
        : problems
      ).forEach(reportEnum);
      for (const attribute of composite ? statement.attributes : []) {
        const type = toDataType(attribute.type);
        const problem = collateProblem(attribute, Result.isSuccess(type) ? type.success : null);
        if (problem !== undefined) {
          report(
            identity,
            problem.code,
            `CREATE TYPE ${identity.schema}.${identity.name}: ${problem.message}`,
            attribute.name,
          );
        }
      }
      spellingProblems(
        identity,
        [
          statement.schema,
          statement.name,
          ...(composite ? statement.attributes.map((attribute) => attribute.name) : []),
        ],
        [],
      ).forEach(reportEnum);
      const shadowed = shadowedTypeName(statement);
      if (shadowed !== undefined) {
        reportEnum(shadowed);
      }
      const label = `${identity.schema}.${item.name}`;
      if (!namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          missingSchema(statement.schema, identity.schema, `Type ${label}`),
        );
      }
      const key = tableKey(identity);
      // PostgreSQL's 42710: a type, or the row type of a relation, holds the name. A composite type
      // is a relation itself (42P07) for a sequence or an index that exists already; a relation that
      // comes after it is checked once every statement is read.
      // A composite type completes the shell type of its name; a shell over a shell is a duplicate.
      const completesShell = composite && types.get(key)?.kind === "shell";
      const holder = completes || completesShell ? undefined : typeHolder(key);
      const relation = composite && (sequences.has(key) || indexes.has(key));
      if (holder !== undefined || relation) {
        report(
          identity,
          "DuplicateType",
          relation
            ? `CREATE TYPE ${label}: relation ${JSON.stringify(item.name)} already exists`
            : `CREATE TYPE ${label}: type ${JSON.stringify(item.name)} already exists${holder === "a type" ? "" : ` (the name is held by ${holder})`}`,
        );
        return;
      }
      // The multirange type takes a name of the type name space too.
      if (range && item.kind === "range") {
        const multirange = multirangeIdentity(item);
        if (problems.some(({ code }) => code === "DuplicateType")) {
          return;
        }
        if (typeHolder(tableKey(multirange)) !== undefined) {
          report(
            identity,
            "DuplicateType",
            `CREATE TYPE ${label}: type ${JSON.stringify(multirange.name)} already exists (it is the name of the multirange type of ${label})`,
          );
          return;
        }
      }
      // A completed shell is no new key for `ownCreated`, so its owner is recorded here (H3).
      const owned =
        (completes || completesShell) && running?.current !== undefined
          ? { ...item, definition: { ...item.definition, [ownerOption]: running.current } }
          : item;
      types.set(key, owned);
      enumTypes.removed.delete(key);
    };
    /** `DROP TYPE` of enums, composite and shell types, in a list. */
    const dropTypeStatement = (statement: DropType) => {
      const present: TableIdentity[] = [];
      for (const item of statement.types) {
        const identity = relationIdentity(item.schema, item.name);
        const key = tableKey(identity);
        if (types.has(key)) {
          present.push(identity);
          continue;
        }
        // A multirange type goes with its range type, never alone.
        const owner = rangeOfMultirange(types.values(), key);
        if (owner !== undefined) {
          refused(identity, `DROP TYPE ${identity.schema}.${identity.name}`, {
            code: "DependentObject",
            reason: `type ${owner.identity.schema}.${owner.name} requires it`,
          });
          return;
        }
        // PostgreSQL's `DROP TYPE` of a relation's row type: the relation requires it.
        const row = relations.has(key) ? "table" : views.has(key) ? "view" : undefined;
        if (row !== undefined) {
          refused(identity, `DROP TYPE ${identity.schema}.${identity.name}`, {
            code: "DependentObject",
            reason: `${row} ${identity.name} requires it`,
          });
          return;
        }
        const found = managedEnum(
          identity,
          `DROP TYPE ${identity.schema}.${identity.name}`,
          "change its DECLARE EXTERNAL TYPE",
          enumTypes,
        );
        if ("problem" in found) {
          // `IF EXISTS` skips a type that does not exist, not one that another tool owns.
          if (
            statement.ifExists === true &&
            found.problem.code === "UndeclaredType" &&
            !enumTypes.external.has(key)
          ) {
            continue;
          }
          reportEnum(found.problem);
          return;
        }
        present.push(identity);
      }
      const verb = `DROP TYPE ${present.map((item) => `${item.schema}.${item.name}`).join(", ")}`;
      const refusal = dropTypes(structure, present, statement.cascade === true);
      if (refusal !== undefined) {
        refused(present[0]!, verb, refusal);
        return;
      }
      for (const identity of present) {
        enumTypes.removed.add(tableKey(identity));
      }
    };
    /** `ALTER TYPE` in every form but `ADD VALUE`, and `DROP TYPE`. */
    const changeType = (
      statement: Exclude<AlterType, AlterTypeAddValue> | DropType,
      before: number,
    ) => {
      if (statement._tag === "DropType") {
        dropTypeStatement(statement);
        return;
      }
      const identity = relationIdentity(statement.schema, statement.name);
      const key = tableKey(identity);
      const name = `${identity.schema}.${identity.name}`;
      const subject = `ALTER TYPE ${name}`;
      const kind = enums.has(key) ? "enum" : types.get(key)?.kind;
      const attributeAction =
        statement._tag === "AlterTypeAttributes" || statement._tag === "AlterTypeRenameAttribute";
      if (kind === undefined) {
        const row = relations.has(key) ? "table" : views.has(key) ? "view" : undefined;
        if (row !== undefined) {
          if (statement._tag === "AlterTypeRenameAttribute" && row === "table") {
            // `ALTER TYPE t RENAME ATTRIBUTE` renames the column of the table `t`.
            alterTable(
              {
                _tag: "AlterTable",
                actions: [
                  { _tag: "RenameColumn", column: statement.attribute, target: statement.target },
                ],
                schema: statement.schema,
                table: statement.name,
              } as AlterTable,
              before,
            );
            return;
          }
          report(
            identity,
            "WrongObjectKind",
            attributeAction
              ? `${subject}: ${JSON.stringify(identity.name)} is not a composite type`
              : `${subject}: ${identity.name} is a ${row === "table" ? "table" : "view"}'s row type`,
          );
          return;
        }
        const found = managedEnum(identity, subject, "change its DECLARE EXTERNAL TYPE", enumTypes);
        if ("problem" in found) {
          reportEnum(found.problem);
        }
        return;
      }
      const onlyShell = () =>
        report(
          identity,
          "UndeclaredType",
          `${subject}: type ${JSON.stringify(identity.name)} is only a shell`,
        );
      switch (statement._tag) {
        case "AlterTypeOwner": {
          if (kind === "enum") {
            const found = managedEnum(
              identity,
              subject,
              "change its DECLARE EXTERNAL TYPE",
              enumTypes,
            );
            if ("problem" in found) {
              reportEnum(found.problem);
            } else {
              enums.set(key, ownedEnum(found.enum, statement.role));
            }
            return;
          }
          types.set(key, ownedType(types.get(key)!, statement.role));
          return;
        }
        case "AlterTypeRename":
        case "AlterTypeSetSchema": {
          if (kind === "shell") {
            onlyShell();
            return;
          }
          const renamed = statement._tag === "AlterTypeRename";
          const to = relationIdentity(
            renamed ? identity.schema : statement.target,
            renamed ? statement.target : identity.name,
          );
          const verb = `${subject} ${renamed ? "RENAME TO" : "SET SCHEMA"} ${statement.target}`;
          if (!renamed && !namespaces.has(to.schema!)) {
            report(
              identity,
              "UndeclaredNamespace",
              `${verb}: schema ${to.schema} is not declared by an earlier statement`,
            );
            return;
          }
          if (!renamed && tableKey(to) === key) {
            return;
          }
          const refusal = relocateType(structure, identity, to);
          if (refusal !== undefined) {
            refused(identity, verb, refusal);
            return;
          }
          enumTypes.removed.add(key);
          enumTypes.removed.delete(tableKey(to));
          return;
        }
        case "AlterTypeRenameValue": {
          const found = managedEnum(
            identity,
            subject,
            "change its DECLARE EXTERNAL TYPE",
            enumTypes,
          );
          if ("problem" in found) {
            reportEnum(found.problem);
            return;
          }
          const refusal = renameValue(structure, identity, statement.label, statement.target);
          if (refusal !== undefined) {
            const verb = `${subject} RENAME VALUE ${JSON.stringify(statement.label)} TO ${JSON.stringify(statement.target)}`;
            refused(identity, verb, refusal);
          }
          return;
        }
        case "AlterTypeSet": {
          if (kind === "shell") {
            onlyShell();
            return;
          }
          const found = alterBase(
            types.get(key) ?? { definition: {}, identity, kind: "shell", name: identity.name },
            statement,
            kind,
            {
              functions: () => [...callableFunctions(functions.values()), ...externalFunctions],
              used: (fn) => uses.function(fn),
            },
          );
          if (found.problem !== undefined) {
            report(identity, found.problem.code, found.problem.message);
          } else if (found.type !== undefined) {
            types.set(key, found.type);
          }
          return;
        }
        default: {
          if (kind !== "composite") {
            report(
              identity,
              "WrongObjectKind",
              `${subject}: relation ${JSON.stringify(identity.name)} does not exist (${identity.name} is ${kind === "enum" ? "an enum" : kind === "shell" ? "a shell type" : kind === "range" ? "a range type" : "a base type"}, not a composite type)`,
            );
            return;
          }
          const saved = {
            comments: new Map(comments),
            functions: new Map(functions),
            indexes: new Map(indexes),
            policies: new Map(policies),
            relations: new Map(relations),
            rules: new Map(rules),
            sequences: new Map(sequences),
            statistics: new Map(statistics),
            tableIndexes: new Map([...tableIndexes].map(([item, list]) => [item, [...list]])),
            triggers: new Map(triggers),
            types: new Map(types),
            views: new Map(views),
          };
          const refusal =
            statement._tag === "AlterTypeRenameAttribute"
              ? renameAttribute(
                  structure,
                  identity,
                  statement.attribute,
                  statement.target,
                  statement.cascade === true,
                )
              : alterAttributes(structure, identity, statement.actions, { collateProblem });
          if (refusal !== undefined) {
            restoreMap(comments, saved.comments);
            restoreMap(functions, saved.functions);
            restoreMap(indexes, saved.indexes);
            restoreMap(relations, saved.relations);
            restoreMap(policies, saved.policies);
            restoreMap(statistics, saved.statistics);
            restoreMap(rules, saved.rules);
            restoreMap(sequences, saved.sequences);
            restoreMap(tableIndexes, saved.tableIndexes);
            restoreMap(triggers, saved.triggers);
            restoreMap(types, saved.types);
            restoreMap(views, saved.views);
            refused(identity, subject, refusal);
          }
        }
      }
    };
    /** `ALTER TYPE … ADD VALUE`: an existing label with `IF NOT EXISTS` has no effect. */
    const alterType = (statement: AlterTypeAddValue) => {
      const { enum: item, problems } = addEnumValue(statement, enumTypes);
      problems.forEach(reportEnum);
      if (item !== undefined) {
        enums.set(tableKey(item.identity), item);
      }
    };
    const declareExternalType = (statement: DeclareExternalType, undone: boolean) => {
      const { enum: item, problems } = enumModel(statement);
      problems.forEach(reportEnum);
      externalEnums.push(item);
      if (undone) {
        externalTypes.set(tableKey(item.identity), item);
        documentEnums.push(item);
      }
    };
    /** `CREATE COLLATION` in every form (ADR 0057 Decision 8). */
    const createCollation = (statement: CreateCollation | CreateCollationFrom) => {
      const identity = collationIdentity(statement);
      const label = `${identity.schema}.${identity.name}`;
      const verb = `CREATE COLLATION ${statement.ifNotExists ? "IF NOT EXISTS " : ""}${label}`;
      if (nameTooLong(identity.name)) {
        report(
          identity,
          "NameTooLong",
          `Name ${JSON.stringify(identity.name)} in collation ${label} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
        );
      }
      if (!namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          missingSchema(statement.schema, identity.schema, `Collation ${label}`),
        );
      }
      const made = collationModel(statement, collationScope);
      if ("problem" in made) {
        report(identity, made.problem.code, `${verb}: ${made.problem.message}`);
        return;
      }
      const { collation } = made;
      // A copy of `C` or `POSIX` has no encoding, which the message of a duplicate tells.
      const source =
        statement._tag === "CreateCollationFrom"
          ? resolveCollation(statement.from.name, statement.from.schema, collationScope)
          : undefined;
      const encoded =
        collation.definition["provider"] === undefined &&
        collation.definition["lcCollate"] !== undefined &&
        !(
          source !== undefined &&
          (source.kind === "predefined" ||
            (source.kind === "declared" && anyEncoding.has(tableKey(source.collation.identity))))
        );
      const key = tableKey(identity);
      const existing = collations.get(key);
      if (existing !== undefined) {
        if (!statement.ifNotExists) {
          report(
            identity,
            "DuplicateCollation",
            `${verb}: collation ${JSON.stringify(identity.name)}${encoded ? ' for encoding "UTF8"' : ""} already exists`,
          );
        } else if (
          !schemaValueEqual(disowned(existing).definition, disowned(collation).definition)
        ) {
          // IF NOT EXISTS has no model meaning: a different definition would be silently skipped.
          report(
            identity,
            "IgnoredIfNotExists",
            `${verb} differs from the existing collation and would be skipped`,
          );
        }
        return;
      }
      collations.set(key, collation);
      if (!encoded && collation.definition["provider"] === undefined) {
        anyEncoding.add(key);
      }
    };
    /** The statements that use the collation `identity` (`DependentObject` when there are any). */
    const collationDependents = (identity: TableIdentity, verb: string, cascade: boolean) => {
      const users = collationUsers(identity, declaredSchema());
      if (users.length > 0) {
        report(
          identity,
          "DependentObject",
          `${verb}: collation ${identity.schema}.${identity.name} is used by ${users.join(", ")}${cascade ? "; CASCADE would drop them, which is not modelled" : ""}`,
        );
      }
      return users.length > 0;
    };
    const dropCollation = (statement: DropCollation) => {
      const present: DatabaseCollation[] = [];
      for (const item of statement.collations) {
        const identity = collationIdentity(item);
        const found = collations.get(tableKey(identity));
        if (found !== undefined) {
          present.push(found);
        } else if (statement.ifExists !== true) {
          report(
            identity,
            "UndeclaredCollation",
            `DROP COLLATION ${identity.schema}.${identity.name}: collation ${JSON.stringify(collationLabel(item.schema, item.name))} for encoding "UTF8" does not exist, or no earlier CREATE COLLATION declares it`,
          );
          return;
        }
      }
      const verb = `DROP COLLATION ${present.map(({ identity }) => `${identity.schema}.${identity.name}`).join(", ")}`;
      if (
        present.some(({ identity }) =>
          collationDependents(identity, verb, statement.cascade === true),
        )
      ) {
        return;
      }
      for (const { identity } of present) {
        collations.delete(tableKey(identity));
        anyEncoding.delete(tableKey(identity));
      }
    };
    const alterCollation = (statement: AlterCollation) => {
      const identity = collationIdentity(statement);
      const key = tableKey(identity);
      const label = `${identity.schema}.${identity.name}`;
      const verb = `ALTER COLLATION ${label}`;
      const found = collations.get(key);
      if (found === undefined) {
        report(
          identity,
          "UndeclaredCollation",
          `${verb}: collation ${JSON.stringify(collationLabel(statement.schema, statement.name))} for encoding "UTF8" does not exist, or no earlier CREATE COLLATION declares it`,
        );
        return;
      }
      switch (statement._tag) {
        case "AlterCollationRefreshVersion":
          // The version is the server's: nothing in the model changes.
          return;
        case "AlterCollationOwner":
          collations.set(key, ownedCollation(found, statement.role));
          return;
        case "AlterCollationRename":
        case "AlterCollationSetSchema": {
          const renamed = statement._tag === "AlterCollationRename";
          const moved = relationIdentity(
            renamed ? identity.schema : statement.target,
            renamed ? statement.target : identity.name,
          );
          if (!renamed && !namespaces.has(moved.schema!)) {
            report(
              identity,
              "UndeclaredNamespace",
              `${verb} SET SCHEMA: schema ${moved.schema} is not declared by an earlier statement`,
            );
            return;
          }
          if (tableKey(moved) === key) {
            return;
          }
          if (collations.has(tableKey(moved))) {
            report(
              identity,
              "DuplicateCollation",
              `${verb}: collation ${JSON.stringify(moved.name)}${anyEncoding.has(key) || found.definition["provider"] !== undefined ? "" : ' for encoding "UTF8"'} already exists in schema ${JSON.stringify(moved.schema)}`,
            );
            return;
          }
          if (
            collationDependents(identity, `${verb} ${renamed ? "RENAME TO" : "SET SCHEMA"}`, false)
          ) {
            return;
          }
          collations.delete(key);
          collations.set(tableKey(moved), movedCollation(found, moved));
          if (anyEncoding.delete(key)) {
            anyEncoding.add(tableKey(moved));
          }
          return;
        }
      }
    };
    /** The names of the constraints that other objects of `schema` hold, which a derived name avoids. */
    const reservedConstraintNames = (schema: string): ReadonlySet<string> =>
      new Set([
        ...[...relations.values()]
          .filter((table) => table.identity.schema === schema)
          .flatMap((table) => tableConstraintNames(table).map((item) => item.name)),
        ...[...domains.values()]
          .filter((item) => item.identity.schema === schema)
          .flatMap((item) => [
            ...domainChecks(item).map((check) => check.name),
            ...(notNullOf(item) === undefined ? [] : [notNullOf(item)!.name]),
          ]),
      ]);
    const domainScope = (identity: TableIdentity, base: DataType | null): DomainScope => ({
      calls: (position, place, node) => calls(identity, position, place, node),
      collationProblem: (reference) => collateProblem(reference, base),
      makeName: (name, label) => makeObjectName(name, undefined, label),
      // The constraints of the domain itself are held by its definition; the others by the schema.
      reserved: (schema) => {
        const own = domains.get(tableKey(identity));
        const held = new Set(reservedConstraintNames(schema));
        for (const name of own === undefined
          ? []
          : [
              ...domainChecks(own).map((check) => check.name),
              ...(notNullOf(own) ? [notNullOf(own)!.name] : []),
            ]) {
          held.delete(name);
        }
        return held;
      },
      scan: (place, node) => scan(identity, place, node),
    });
    /** The domain a statement names, or none after reporting why PostgreSQL refuses it. */
    const namedDomain = (
      identity: TableIdentity,
      verb: string,
      ifExists = false,
    ): DatabaseDomain | undefined => {
      const key = tableKey(identity);
      const found = domains.get(key);
      if (found !== undefined) {
        return found;
      }
      const holder = typeHolder(key);
      if (holder !== undefined || enumTypes.external.has(key)) {
        report(
          identity,
          "WrongObjectKind",
          `${verb}: ${identity.schema === defaultNamespace ? identity.name : `${identity.schema}.${identity.name}`} is not a domain`,
        );
      } else if (!ifExists) {
        report(
          identity,
          "UndeclaredType",
          `${verb}: type ${JSON.stringify(identity.name)} does not exist, or no earlier CREATE DOMAIN declares it`,
        );
      }
      return undefined;
    };
    const createDomain = (statement: CreateDomain) => {
      const identity = relationIdentity(statement.schema, statement.name);
      const key = tableKey(identity);
      const label = `${identity.schema}.${identity.name}`;
      const verb = `CREATE DOMAIN ${label}`;
      if (!namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          missingSchema(statement.schema, identity.schema, `Domain ${label}`),
        );
      }
      const base = toDataType(statement.type);
      // A base type that no declaration gives is reported once, with the statement's types.
      if (
        Result.isSuccess(base) &&
        isEnumDataType(base.success) &&
        !enums.has(tableKey(base.success)) &&
        !enumTypes.external.has(tableKey(base.success))
      ) {
        return;
      }
      if (typeHolder(key) !== undefined) {
        report(
          identity,
          "DuplicateType",
          `${verb}: type ${JSON.stringify(identity.name)} already exists`,
        );
        return;
      }
      const made = domainModel(
        statement,
        base,
        domainScope(identity, Result.isSuccess(base) ? base.success : null),
      );
      if ("problem" in made) {
        report(identity, made.problem.code, `${verb}: ${made.problem.message}`);
        return;
      }
      domains.set(key, made.domain);
      enumTypes.removed.delete(key);
    };
    /** `DROP DOMAIN` of a list, all or none (`DependentObject` when something uses one). */
    const dropDomain = (statement: DropDomain) => {
      const present: DatabaseDomain[] = [];
      for (const item of statement.domains) {
        const identity = relationIdentity(item.schema, item.name);
        const found = namedDomain(
          identity,
          `DROP DOMAIN ${identity.schema}.${identity.name}`,
          statement.ifExists === true,
        );
        if (found !== undefined) {
          present.push(found);
        } else if (statement.ifExists !== true) {
          return;
        } else if (typeHolder(tableKey(identity)) !== undefined) {
          return;
        }
      }
      const verb = `DROP DOMAIN ${present.map(({ identity }) => `${identity.schema}.${identity.name}`).join(", ")}`;
      const refusal = dropTypes(
        structure,
        present.map(({ identity }) => identity),
        statement.cascade === true,
      );
      if (refusal !== undefined) {
        refused(present[0]!.identity, verb, refusal);
        return;
      }
      for (const { identity } of present) {
        domains.delete(tableKey(identity));
        enumTypes.removed.add(tableKey(identity));
      }
    };
    const alterDomain = (statement: AlterDomain) => {
      const identity = relationIdentity(statement.schema, statement.name);
      const key = tableKey(identity);
      const verb = `ALTER DOMAIN ${identity.schema}.${identity.name}`;
      const found = namedDomain(identity, verb);
      if (found === undefined) {
        return;
      }
      if (statement._tag === "AlterDomainRename" || statement._tag === "AlterDomainSetSchema") {
        const renamed = statement._tag === "AlterDomainRename";
        const to = relationIdentity(
          renamed ? identity.schema : statement.target,
          renamed ? statement.target : identity.name,
        );
        if (!renamed && !namespaces.has(to.schema!)) {
          report(
            identity,
            "UndeclaredNamespace",
            `${verb} SET SCHEMA: schema ${to.schema} is not declared by an earlier statement`,
          );
          return;
        }
        if (tableKey(to) === key) {
          return;
        }
        if (typeHolder(tableKey(to)) !== undefined || enumTypes.external.has(tableKey(to))) {
          report(
            identity,
            "DuplicateType",
            renamed
              ? `${verb} RENAME TO: type ${JSON.stringify(to.name)} already exists`
              : `${verb} SET SCHEMA: type ${JSON.stringify(to.name)} already exists in schema ${JSON.stringify(to.schema)}`,
          );
          return;
        }
        const refusal = relocateType(structure, identity, to);
        if (refusal !== undefined) {
          refused(
            identity,
            `${verb} ${renamed ? "RENAME TO" : "SET SCHEMA"} ${statement.target}`,
            refusal,
          );
          return;
        }
        enumTypes.removed.add(key);
        enumTypes.removed.delete(tableKey(to));
        return;
      }
      const base = baseOf(found);
      const changed = alteredDomain(found, statement, domainScope(identity, base));
      if ("problem" in changed) {
        report(identity, changed.problem.code, `${verb}: ${changed.problem.message}`);
        return;
      }
      domains.set(key, changed.domain);
    };
    // Comments fold into their objects once every statement is read, so that they take no part in
    // the comparisons of repeated declarations (ADR 0029 Decision 1).
    const comments = new Map<string, string>(from?.comments);
    const defaultPrivileges: DefaultPrivilegesState = new Map(from?.defaultPrivileges);
    const unresolved: { readonly at: number; readonly statement: CommentOn }[] = [
      ...(from?.unresolved ?? []),
    ];
    const commentState = (): CommentState => ({
      accessMethods,
      casts,
      collations,
      conversions,
      databases: clusterDatabaseScope(cluster, [...externalDatabases, ...declaredDatabases]),
      domains,
      enums,
      eventTriggers,
      extensions,
      extensionScope,
      externalEnums: enumTypes.external,
      externalExtensions,
      externalForeignData,
      externalFunctions,
      externalPublications,
      externalTables,
      foreignData,
      functions,
      indexes,
      languages,
      namespaces,
      operatorFamilies,
      operators,
      policies,
      publications,
      roles: roleScope(cluster, [...externalRoles, ...declaredRoles]),
      rules,
      schemas: enumTypes.namespaces,
      sequences,
      statistics,
      subscriptions,
      tables: relations,
      tablespaces: clusterTablespaceScope(cluster, [
        ...externalTablespaces,
        ...declaredTablespaces,
      ]),
      textSearch,
      transforms,
      triggers,
      types,
      views,
    });
    /** Whether a label or a list was recorded, so that their objects are checked. */
    let attached = [...comments.keys()].some((slot) => readAttachedSlot(slot) !== undefined);
    /** Whether a list was recorded, so that owner changes are followed. */
    let listed = [...comments.keys()].some((slot) => readPrivilegeSlot(slot) !== undefined);
    /**
     * A label or a list goes with its object: the objects that no drop removes by slot are checked
     * after each statement.
     */
    const pruneGoneAttachments = () =>
      pruneAttached(comments, (kind, key, member) => {
        switch (kind) {
          case "foreignDataWrapper":
          case "server":
            return foreignData.has(key);
          case "rowType":
            return relations.has(key) || views.has(key);
          case "identitySequence":
          case identitySequenceColumnKind("is_called"):
          case identitySequenceColumnKind("last_value"):
          case identitySequenceColumnKind("log_cnt"):
            return (
              relations
                .get(key)
                ?.columns.some(
                  (column) =>
                    column.name === member &&
                    column.constraints.some((item) => item.kind === "Identity"),
                ) === true
            );
          case "sequenceColumn":
            return sequences.has(key);
          case "domain":
            return domains.has(key);
          case "eventTrigger":
            return eventTriggers.has(key);
          case "language":
            return languages.has(key);
          case "publication":
            return publications.has(key);
          case "subscription":
            return subscriptions.has(key);
          default:
            return undefined;
        }
      });
    /** `SECURITY LABEL` (ADR 0073 Decision 13): recorded as written, not checked. */
    const securityLabel = (statement: SecurityLabel) => {
      const identity = commentIdentity(statement);
      const invalidTypes = commentTypeProblems(statement.target);
      for (const problem of invalidTypes) {
        report(identity, problem.code, problem.message);
      }
      if (invalidTypes.length) {
        return;
      }
      const resolution = resolveSecurityLabel(statement.target, commentState());
      if ("code" in resolution) {
        report(
          identity,
          resolution.code,
          resolution.message,
          statement.target.kind === "COLUMN" ? statement.target.column : undefined,
        );
        return;
      }
      const { target } = statement;
      if (target.kind === "DATABASE" || target.kind === "ROLE" || target.kind === "TABLESPACE") {
        clusterStatement(statement, (context) => {
          labelClusterObject(
            context,
            { kind: target.kind as ClusterObject["kind"], name: target.name },
            statement.provider,
            statement.label,
          );
          return undefined;
        });
        return;
      }
      const slot = labelSlot(statement.provider, resolution.slot);
      if (statement.label === undefined) {
        comments.delete(slot);
      } else {
        comments.set(slot, statement.label);
        attached = true;
      }
    };
    const objectPrivileges = (statement: Parameters<typeof changeObjectPrivileges>[1]) => {
      const refusal = changeObjectPrivileges(
        { cluster, comments, running, state: commentState(), useRole: (name) => uses.role(name) },
        statement,
      );
      if (refusal !== undefined) {
        report(statementIdentity(statement), refusal.code, refusal.message);
      } else {
        attached = true;
        listed = true;
      }
    };
    const commentOn = (statement: CommentOn) => {
      const identity = commentIdentity(statement);
      const column = statement.target.kind === "COLUMN" ? statement.target.column : undefined;
      const invalidTypes = commentTypeProblems(statement.target);
      for (const problem of invalidTypes) {
        report(identity, problem.code, problem.message);
      }
      if (invalidTypes.length) {
        return;
      }
      const resolution = resolveComment(statement.target, commentState());
      if ("code" in resolution) {
        if (isUndeclared(resolution)) {
          unresolved.push({ at: diagnostics.length, statement });
        }
        report(identity, resolution.code, resolution.message, column);
      } else if (
        statement.target.kind === "DATABASE" ||
        statement.target.kind === "ROLE" ||
        statement.target.kind === "TABLESPACE"
      ) {
        const { target } = statement;
        clusterStatement(statement, (context) => {
          commentOnClusterObject(
            context,
            { kind: target.kind as ClusterObject["kind"], name: target.name },
            statement.text,
          );
          return undefined;
        });
      } else if (!attachComment(resolution.slot, statement.text)) {
        if (statement.text === undefined) {
          comments.delete(resolution.slot);
        } else {
          comments.set(resolution.slot, statement.text);
        }
      }
    };
    /**
     * Sets the comment of the objects that hold it themselves, so that it follows them through
     * renames and moves and goes with them when they are dropped; `false` for any other slot.
     */
    const attachComment = (slot: string, text: string | undefined): boolean => {
      const [kind, key, name] = JSON.parse(slot) as [string, string, string?];
      const set = <T extends { readonly comment?: string }>(item: T): T => {
        const { comment: _, ...rest } = item;
        return (text === undefined ? rest : { ...rest, comment: text }) as T;
      };
      const update = <T extends { readonly comment?: string }>(map: Map<string, T>) => {
        map.set(key, set(map.get(key)!));
        return true;
      };
      switch (kind) {
        case "accessMethod":
          return update(accessMethods);
        case "cast":
          return update(casts);
        case "collation":
          return update(collations);
        case "conversion":
          return update(conversions);
        case "foreignDataWrapper":
        case "server":
          foreignData.set(
            key,
            set(foreignData.get(key)! as { readonly comment?: string }) as never,
          );
          return true;
        case "language":
          return update(languages);
        case "operator":
          return update(operators);
        case "operatorFamily":
          return update(operatorFamilies);
        case "operatorClass": {
          const family = operatorFamilies.get(key)!;
          operatorFamilies.set(key, {
            ...family,
            classes: (family.classes ?? []).map((item) =>
              tableKey(item.identity) === name ? set(item) : item,
            ),
          });
          return true;
        }
        case "textSearch":
          return update(textSearch);
        case "transform":
          return update(transforms);
        case "domain":
          return update(domains);
        case "domainConstraint":
          domains.set(key, withConstraintComment(domains.get(key)!, name!, text));
          return true;
        case "eventTrigger":
          return update(eventTriggers);
        case "publication":
          return update(publications);
        case "subscription":
          return update(subscriptions);
        case "policy":
          return update(policies);
        case "rule":
          return update(rules);
        case "statistics":
          return update(statistics);
        default:
          return false;
      }
    };
    /** Tells an object that is declared after its comment from one that is not declared. */
    const explainUnresolvedComments = () => {
      for (const { at, statement } of unresolved) {
        const final = resolveComment(statement.target, commentState());
        const reported = diagnostics[at]!;
        if (!("code" in final)) {
          diagnostics[at] = {
            ...reported,
            message: `${reported.message}; ${final.label} is declared later`,
          };
        } else if (!isUndeclared(final)) {
          diagnostics[at] = { ...reported, code: final.code, message: final.message };
        }
      }
    };
    // Temporary tables are never part of the resulting structure (ADR 0036 Decision 4).
    const temporaries: Temporaries = new Map(from?.temporaries);
    const temporarySequences: TemporarySequences = new Map(from?.temporarySequences);
    /** A temporary sequence goes with the temporary table that owns it. */
    const dropOwnedTemporarySequences = () => {
      for (const [name, { owner }] of temporarySequences) {
        if (owner !== undefined && !temporaries.has(owner.table)) {
          temporarySequences.delete(name);
        }
      }
    };
    const createTemporaryTable = (statement: CreateTemporaryTable) => {
      const identity = relationIdentity(
        statement.table.schema ?? temporarySchema,
        statement.table.name,
      );
      const label = `${temporarySchema}.${statement.table.name}`;
      const typed = typedTable(statement.table, identity, label);
      if (typed === undefined) {
        return;
      }
      const definition = typed.statement;
      if (identity.schema !== temporarySchema) {
        report(
          identity,
          "InvalidTemporaryTable",
          `Temporary table ${identity.schema}.${identity.name} cannot be in schema ${identity.schema}; PostgreSQL creates it in ${temporarySchema}`,
        );
      }
      const { partitionOf } = definition;
      const parent =
        partitionOf === undefined
          ? undefined
          : partitionParent(identity, `CREATE TABLE ${label}`, partitionOf.parent, true);
      if (partitionOf !== undefined && parent === undefined) {
        return;
      }
      const modelled = tableModel(
        definition,
        { name: definition.name, schema: temporarySchema },
        (code, message, column) => report(identity, code, message, column),
        tableHooks(identity, {
          ...parentColumns(parent),
          like: (element) =>
            likeCopy(
              element,
              { name: definition.name, schema: temporarySchema },
              `CREATE TABLE ${label}`,
            ),
          taken: (name) => temporaries.has(name),
        }),
      );
      for (const element of definition.elements) {
        if (
          element._tag === "ColumnDefinition" &&
          element.constraints.some(
            (item) =>
              item._tag === "Identity" &&
              item.options?.some((option) => option._tag === "Persistence"),
          )
        ) {
          report(
            identity,
            "InvalidTemporaryTable",
            `Column ${element.name}: cannot set logged status of a temporary sequence`,
            element.name,
          );
        }
      }
      const copied = modelled.likes.flatMap((item) => item.indexes.map(({ index }) => index));
      let named = modelled.table;
      if (partitionOf !== undefined && parent !== undefined) {
        const placed = partitionedFrom(
          identity,
          `CREATE TABLE ${label}`,
          partitionOf,
          named,
          parent,
          temporaries.has(definition.name)
            ? []
            : siblingsOf(
                [...temporaries.values()].map((item) => item.table),
                parent.name,
              ),
        );
        if (placed === undefined) {
          return;
        }
        named = placed;
      }
      const options = newTableOptions(definition, identity, label, named, copied);
      if (options === undefined) {
        return;
      }
      if (definition.inherits !== undefined) {
        report(
          identity,
          "UnsupportedTemporaryTable",
          `Temporary table ${label}: INHERITS of a temporary table is not supported yet`,
        );
      }
      const table: DatabaseTable = {
        ...named,
        ...(copied.length === 0 ? {} : { indexes: copied }),
        options: {
          ...options,
          ...inheritedTablespace(definition.tablespace, parent?.table),
          ...partitionOfEntry(named),
          ...typed.option,
        },
      };
      if (foreignKeyReferences(table).length) {
        report(
          identity,
          "UnsupportedTemporaryTable",
          `Temporary table ${label}: a foreign key of a temporary table is not supported yet`,
        );
      }
      const seen = new Set<string>();
      for (const { name } of table.columns) {
        if (seen.has(name)) {
          report(identity, "DuplicateColumn", `Column ${name} of ${label} is declared twice`, name);
        }
        seen.add(name);
      }
      if (temporaries.has(definition.name) || temporarySequences.has(definition.name)) {
        report(identity, "RelationNameCollision", `Temporary table ${label} is declared twice`);
        return;
      }
      temporaries.set(definition.name, { ...onCommitOf(statement.onCommit), table });
    };
    /** `DROP TABLE`, whose names read `pg_temp` first. */
    const dropAnyTable = (statement: DropTable) => {
      const temporary = statement.tables.filter(
        (item) => temporaryOf(temporaries, item.schema, item.name) !== undefined,
      );
      const rest = statement.tables.filter((item) => !temporary.includes(item));
      const temporaryView = temporary.find(
        (item) => temporaryOf(temporaries, item.schema, item.name)?.view === true,
      );
      if (temporaryView !== undefined) {
        const target = relationIdentity(temporaryView.schema, temporaryView.name);
        refused(
          target,
          `DROP TABLE ${statement.tables.map((item) => `${relationIdentity(item.schema, item.name).schema}.${item.name}`).join(", ")}`,
          { code: "WrongObjectKind", reason: `"${temporaryView.name}" is not a table` },
        );
        return;
      }
      const reported = diagnostics.length;
      if (rest.length) {
        dropTable({ ...statement, tables: rest });
      }
      if (diagnostics.length === reported) {
        // A partitioned table takes its partitions with it, without CASCADE.
        const tables = new Map(
          [...temporaries.values()].map(
            (item) => [tableKey(item.table.identity), item.table] as const,
          ),
        );
        for (const item of temporary) {
          partitionKeys(tables, tableKey(relationIdentity(temporarySchema, item.name))).forEach(
            (key) => temporaries.delete(tables.get(key)!.name),
          );
          temporaries.delete(item.name);
        }
        dropOwnedTemporarySequences();
      }
    };
    // The positions at which each relation got new storage, which `COPY … FREEZE` asks about
    // (planner decision C6 of PGS-05). A permanent relation is known by the statement that created
    // it, which follows its renames; `everyRelation` stands for those the statements do not name.
    const newStorage = new Map<number | string, readonly number[]>(from?.newStorage);
    const everyRelation = "*";
    const storageId = (identity: TableIdentity): number | string =>
      (identity.schema === temporarySchema ? undefined : origin.get(tableKey(identity))) ??
      tableKey(identity);
    const gaveStorage = (id: number | string, position: number) => {
      newStorage.set(id, [...(newStorage.get(id) ?? []), position]);
    };
    /** Whether the relation got new storage in the subtransaction of the statement. */
    const hasNewStorage = (identity: TableIdentity, position: number): boolean => {
      const { since } = transactions[position]!;
      return (
        since !== undefined &&
        [storageId(identity), everyRelation].some(
          (id) => newStorage.get(id)?.some((at) => at > since && at < position) === true,
        )
      );
    };
    /** Records the relation `statement` creates, once it has applied. */
    const creationCheck = (statement: Statement): ((position: number) => void) => {
      const identity = statementIdentity(statement);
      const key = tableKey(identity);
      const temporary = { name: identity.name, schema: temporarySchema };
      const existed = relations.has(key) || views.has(key);
      const existedTemporary = temporaries.has(identity.name);
      return (position) => {
        if (!existed && (relations.has(key) || views.has(key))) {
          gaveStorage(storageId(identity), position);
        }
        if (!existedTemporary && temporaries.has(identity.name)) {
          gaveStorage(storageId(temporary), position);
        }
      };
    };
    /** What the data statements read and write, told at the end of the replay. */
    const dataFacts: DataFact[] = [...(from?.dataFacts ?? [])];
    const preparedFacts = new Map<string, PreparedFacts>(from?.preparedFacts);
    const cursorScans = new Map<string, CursorScan>(from?.cursorScans);
    // The arguments of the `EXECUTE` that runs the statement being read.
    let executeArguments: readonly Expression[] | undefined;
    /** The external uses of the tables a data statement, or one of its data-modifying CTEs, names. */
    const relate = (statement: DataStatement) => {
      const named =
        statement._tag === "Truncate" || statement._tag === "LockTable"
          ? statement.tables
          : statement._tag === "QueryStatement"
            ? []
            : [statement];
      const columns =
        statement._tag === "CopyFrom"
          ? statement.columns
          : statement._tag === "Insert"
            ? statement.columns?.map((item) => item.column)
            : statement._tag === "Update"
              ? assignedColumns(statement.assignments).map((item) => item.column)
              : statement._tag === "Merge"
                ? [
                    ...assignedColumns(mergeAssignments(statement)),
                    ...statement.whens.flatMap(({ action }) =>
                      action._tag === "MergeInsert" ? (action.columns ?? []) : [],
                    ),
                  ].map((item) => item.column)
                : [];
      for (const { name, schema } of named) {
        if (temporaryOf(temporaries, schema, name) === undefined) {
          uses.relation(relationIdentity(schema, name), columns);
        }
      }
      const holder: WithClause =
        statement._tag === "QueryStatement"
          ? statement.query
          : "with" in statement
            ? statement
            : {};
      for (const part of holder.with ?? []) {
        if (isCteWrite(part.query)) {
          relate(part.query);
        }
      }
    };
    /**
     * A data statement. `mode` says how far PostgreSQL takes it: `unrun` does not run its query
     * (`CREATE TABLE … AS … WITH NO DATA`), which PostgreSQL lets read a view without data;
     * `planned` and `analyzed` are a statement `EXPLAIN` shows, which gives no data fact, the
     * first rewritten and checked as its plan is, the second only for its names.
     */
    const data = (
      statement: DataStatement,
      position: number,
      mode: "analyzed" | "planned" | "run" | "unrun" = "run",
    ) => {
      relate(statement);
      const resolution = resolveDataStatement(structure, temporaries, statement, (relation) =>
        uses.relation(relation),
      );
      const { facts, refusals } = resolution;
      for (const { identity, refusal, verb } of refusals) {
        refused(identity, verb, refusal);
      }
      if (mode === "analyzed") {
        return;
      }
      const executes = mode === "run" || mode === "unrun";
      const rewritten = refusals.length === 0 ? ruleRewriteRefusal(statement) : undefined;
      if (rewritten !== undefined) {
        const identity = statementIdentity(statement);
        refused(
          identity,
          statement._tag === "QueryStatement"
            ? queryVerb(statement)
            : `${dataVerbs[statement._tag as keyof typeof dataVerbs]} ${identity.schema}.${identity.name}`,
          rewritten,
        );
      }
      // A `WHERE CURRENT OF` cursor is looked up when the statement runs.
      const unwritable =
        executes && refusals.length === 0 && rewritten === undefined
          ? currentOfProblem(statement, position)
          : undefined;
      if (unwritable !== undefined) {
        report(unwritable.identity, unwritable.code, unwritable.message);
      }
      if (refusals.length === 0 && rewritten === undefined) {
        // The updates and deletes it runs, on a table a publication publishes them from (Decision 11.4).
        const at = statementIdentity(statement);
        const written = replicaWritesOf(
          structure,
          temporaries,
          statement,
          resolution,
          statement._tag === "QueryStatement"
            ? queryVerb(statement)
            : `${dataVerbs[statement._tag as keyof typeof dataVerbs]} ${at.schema}.${at.name}`,
        );
        for (const { action, identity, verb } of written) {
          const problem = replicaWriteRefusal(structure, identity, action);
          if (problem !== undefined) {
            refused(identity, verb, { code: problem.code, reason: problem.message });
            break;
          }
        }
      }
      if (!executes) {
        return;
      }
      dataFacts.push({
        facts: rewrittenFacts(structure, temporaries, statement, facts),
        position,
        statement: statementAt(statements, position),
      });
      if (refusals.length === 0 && transactions[position]!.since !== undefined) {
        if (facts.writes === "every table") {
          // What a function or a trigger truncates or rewrites, the statements do not tell.
          gaveStorage(everyRelation, position);
        } else if (statement._tag === "Truncate") {
          for (const table of facts.writes.tables) {
            gaveStorage(storageId(table), position);
          }
        }
      }
      if (refusals.length === 0 && mode === "run") {
        const identity = statementIdentity(statement);
        readUnpopulated(
          statement._tag === "RefreshMaterializedView"
            ? statement.withData === false
              ? undefined
              : views.get(tableKey(identity))?.query
            : qualified(statement, temporaries),
          identity,
          statement._tag === "QueryStatement"
            ? queryVerb(statement)
            : `${dataVerbs[statement._tag as keyof typeof dataVerbs]} ${identity.schema}.${identity.name}`,
        );
      }
    };
    /** Why a `WHERE CURRENT OF` of `statement` cannot run here (ADR 0075 Decision 7.4). */
    const currentOfProblem = (statement: Statement, position: number) => {
      for (const write of currentOfWrites(statement)) {
        // Under an unconditional `INSTEAD NOTHING` nothing runs, so no cursor is looked up.
        const rewrite =
          write === statement ? ruleRewrite(structure, qualified(write, temporaries)) : undefined;
        if (rewrite?._tag === "Rewritten" && rewrite.queries.length === 0) {
          continue;
        }
        const identity =
          temporaryOf(temporaries, write.schema, write.name) === undefined
            ? relationIdentity(write.schema, write.name)
            : { name: write.name, schema: temporarySchema };
        const open = cursors[position]?.currentOf?.get(write.cursor);
        const problem = currentOfRefusal(
          write.cursor,
          open,
          open && cursorScans.get(preparedKey(open.cursor)),
          writtenKeys(
            treeRelations(relations, temporaries),
            tableKey(identity),
            write.only === true,
          ),
        );
        if (problem !== undefined) {
          const verb = write._tag === "Update" ? "UPDATE" : "DELETE FROM";
          return {
            code: problem.code,
            identity,
            message: `${verb} ${identity.schema}.${identity.name}: ${problem.message}`,
          };
        }
      }
      return undefined;
    };
    /**
     * `DECLARE` (ADR 0075 Decision 7.1): its query is checked as a top-level one, then the
     * refusals of its options and of its name.
     */
    const declare = (statement: DeclareCursor, position: number) => {
      const reported = diagnostics.length;
      data(cursorQuery(statement), position);
      if (diagnostics.length > reported) {
        return;
      }
      const declared = [...functions.values(), ...externalFunctions];
      cursorScans.set(
        preparedKey(position),
        cursorScan(qualified(statement.query, temporaries), {
          aggregates: [...functions.values()].filter(isAggregate),
          declaresFunction: (name) => declared.some((fn) => fn.name === name),
          relations: treeRelations(relations, temporaries),
          returnsSet: (schema, name) =>
            declared.some(
              (fn) =>
                fn.name === name &&
                fn.identity.schema === (schema ?? defaultNamespace) &&
                returnsSet(fn),
            ),
          views,
        }),
      );
      const identity = statementIdentity(statement);
      const options = declarationRefusal(statement);
      if (options !== undefined) {
        report(identity, "IncompatibleChange", `DECLARE ${statement.name}: ${options}`);
        return;
      }
      const refused = cursors[position]?.refused;
      if (refused !== undefined) {
        report(identity, refused.code, refused.message);
      }
    };
    /** Reports a refusal of `COPY`, which names its table. */
    const refuseCopy = (
      statement: CopyFrom | CopyTo,
      refusal: { readonly code: string; readonly message: string },
    ) => {
      const identity = statementIdentity(statement);
      const temporary =
        statement.name !== undefined &&
        temporaryOf(temporaries, statement.schema, statement.name) !== undefined;
      const on = temporary ? { ...identity, schema: temporarySchema } : identity;
      const verb = statement.name === undefined ? "COPY" : `COPY ${on.schema}.${on.name}`;
      report(on, refusal.code, `${verb}: ${refusal.message}`);
    };
    /** The relation `COPY` names, with the columns it can copy when they are known. */
    const copyRelation = (schema: string | undefined, name: string) => {
      const identity = relationIdentity(schema, name);
      const key = tableKey(identity);
      const temporary = temporaryOf(temporaries, schema, name);
      const table = temporary?.table ?? relations.get(key) ?? externalTable(structure, key);
      const view = table === undefined ? views.get(key) : undefined;
      const columns: readonly CopiedColumn[] | undefined =
        table === undefined
          ? view &&
            columnsOf(structure)(identity.schema!, identity.name)?.map((column) => ({
              name: column,
            }))
          : table.columns.map((column) => ({
              generated: column.constraints.some((constraint) => constraint.kind === "Generated"),
              name: column.name,
            }));
      return { columns, identity, key, table, temporary, view };
    };
    /** Why PostgreSQL cannot open the name `COPY` gives, which is no table, view or sequence. */
    const unopened = (written: CopyFrom | CopyTo, identity: TableIdentity) => {
      const key = tableKey(identity);
      if (holderOfName(structure, identity) !== undefined || types.get(key)?.kind === "composite") {
        refuseCopy(written, {
          code: "WrongObjectKind",
          message: `cannot open relation "${identity.name}"`,
        });
        return;
      }
      const typed = [written.schema, written.name].filter((part) => part !== undefined);
      refused(identity, `COPY ${identity.schema}.${identity.name}`, {
        code: "UndeclaredTable",
        missing: key,
        reason: `relation "${typed.join(".")}" does not exist`,
      });
    };
    const isSequenceName = (identity: TableIdentity): boolean => {
      const holder = holderOfName(structure, identity);
      return holder === "a sequence" || holder === "an identity sequence";
    };
    /** What the maintenance statements open under a name, if anything has it. */
    const openRelation = (schema: string | undefined, name: string): OpenedRelation | undefined => {
      const temporary = temporaryOf(temporaries, schema, name);
      if (temporary !== undefined) {
        return temporary.view === true
          ? { kind: "other" }
          : { kind: "table", table: temporary.table, temporary: true };
      }
      if (temporarySequenceOf(temporarySequences, schema, name) !== undefined) {
        return { kind: "other" };
      }
      const identity = relationIdentity(schema, name);
      const key = tableKey(identity);
      const table = relations.get(key);
      if (table !== undefined) {
        return { kind: "table", table };
      }
      const external = externalTable(structure, key);
      if (external !== undefined) {
        return { external: true, kind: "table", table: external };
      }
      const view = views.get(key);
      if (view !== undefined && isMaterialized(view)) {
        return { kind: "materialized view", view };
      }
      return view !== undefined ||
        holderOfName(structure, identity) !== undefined ||
        types.get(key)?.kind === "composite"
        ? { kind: "other" }
        : undefined;
    };
    /** The relation that `VACUUM` or `ANALYZE` opens under a name, if one has it. */
    const maintainedRelation = ({ name, schema }: VacuumTable): MaintainedRelation | undefined => {
      const opened = openRelation(schema, name);
      if (opened === undefined) {
        return undefined;
      }
      if (opened.kind === "table") {
        return { columns: opened.table.columns.map((column) => column.name) };
      }
      const columns =
        opened.kind === "materialized view"
          ? columnsOf(structure)(relationIdentity(schema, name).schema!, name)
          : undefined;
      return columns === undefined ? {} : { columns };
    };
    const hasSchema = (name: string): boolean =>
      namespaces.has(name) ||
      [...predefinedNamespaces, "pg_catalog", "information_schema", temporarySchema].includes(
        name,
      ) ||
      structure.externalTables.some((table) => table.identity.schema === name);
    const indexMaintenance: IndexMaintenanceScope = {
      hasSchema,
      open: openRelation,
      // Declared below.
      get structure() {
        return structure;
      },
      temporaries,
    };
    /**
     * `VACUUM` and `ANALYZE` (ADR 0075 Decision 9): the options, then the names. Returns whether
     * PostgreSQL runs the statement; it changes nothing.
     */
    const maintain = (statement: Analyze | Vacuum, written: Analyze | Vacuum): boolean => {
      const verb = statement._tag === "Vacuum" ? "VACUUM" : "ANALYZE";
      const option = maintenanceOptionRefusal(statement);
      if (option !== undefined) {
        report(statementIdentity(statement), "IncompatibleChange", option);
        return false;
      }
      const tables = statement.tables ?? [];
      const problem = maintenanceNameRefusal(tables, maintainedRelation);
      if (problem === undefined) {
        for (const { columns, name, schema } of tables) {
          if (temporaryOf(temporaries, schema, name) === undefined) {
            uses.relation(relationIdentity(schema, name), columns);
          }
        }
        return true;
      }
      const { name, schema } = tables[problem.at]!;
      const identity = relationIdentity(schema, name);
      const label = `${verb} ${identity.schema}.${name}`;
      if (problem._tag === "Column") {
        report(identity, problem.code, `${label}: ${problem.reason}`, problem.column);
        return false;
      }
      const asWritten = written.tables![problem.at]!;
      const typed = [asWritten.schema, asWritten.name].filter((part) => part !== undefined);
      const unknownSchema = asWritten.schema !== undefined && !hasSchema(asWritten.schema);
      refused(identity, label, {
        ...(unknownSchema
          ? { code: "UndeclaredNamespace", reason: `schema "${asWritten.schema}" does not exist` }
          : { code: "UndeclaredTable", reason: `relation "${typed.join(".")}" does not exist` }),
        missing: tableKey(identity),
      });
      return false;
    };
    /**
     * `CLUSTER` and `REINDEX` (ADR 0075 Decision 9.3): the tablespace, the names, then the
     * property. Returns the relations `CLUSTER` rewrites, or `undefined` when refused.
     */
    const maintainIndexes = (
      statement: Cluster | Reindex,
      written: Cluster | Reindex,
      inBlock: boolean,
    ): readonly TableIdentity[] | undefined => {
      const identity = statementIdentity(statement);
      if (statement._tag === "Reindex") {
        // PostgreSQL looks the tablespace up first and refuses `pg_global` per rebuilt index.
        const found = resolveTablespaces(
          tablespaceReferences(written),
          clusterTablespaceScope(cluster, [...externalTablespaces, ...declaredTablespaces]),
        );
        // `pg_global` is refused only where an index is rebuilt, which `reindex` decides.
        if ("code" in found) {
          if (found.code === "UndeclaredTablespace") {
            report(identity, found.code, found.message);
            return undefined;
          }
        } else {
          found.externals.forEach((name) => uses.tablespace(name));
        }
      }
      const outcome =
        statement._tag === "Cluster"
          ? clusterRelation(indexMaintenance, statement, inBlock)
          : reindex(indexMaintenance, statement, inBlock);
      if ("refusal" in outcome) {
        const { code, identity: on = identity, missing, reason } = outcome.refusal;
        const kind = statement._tag === "Cluster" ? "CLUSTER" : `REINDEX ${statement.kind}`;
        const name = statement._tag === "Cluster" ? statement.table : statement.name;
        // A table or an index is named with its schema; a schema and `SYSTEM` as written.
        const relation =
          statement._tag === "Cluster" || statement.kind === "TABLE" || statement.kind === "INDEX";
        const object = relationIdentity(statement.schema, name ?? "");
        const label = relation
          ? `${kind} ${object.schema}.${object.name}`
          : name === undefined
            ? kind
            : `${kind} ${name}`;
        refused(on, label, { code, reason, ...(missing === undefined ? {} : { missing }) });
        return undefined;
      }
      if (outcome.used !== undefined) {
        uses.relation(outcome.used);
      }
      return outcome.rewritten;
    };
    /**
     * `COPY … FROM` (ADR 0075 Decisions 8.2 and 8.4): one insert, refused in PostgreSQL's order:
     * the relation, `WHERE`, the column list, the read-only transaction (`concluded`), the options,
     * the kind of the relation, then `FREEZE`.
     */
    const copyFrom = (
      statement: CopyFrom,
      written: CopyFrom,
      position: number,
      concluded: (() => void) | undefined,
    ) => {
      const { name, where } = statement;
      const { columns, identity, table, temporary, view } = copyRelation(statement.schema, name);
      /** The kind of the relation when no row can be copied to it. */
      let kind: "materialized view" | "sequence" | "view" | undefined;
      if (table === undefined && view === undefined) {
        if (!isSequenceName(identity)) {
          unopened(written, identity);
          return;
        }
        kind = "sequence";
      } else if (view !== undefined && isMaterialized(view)) {
        kind = "materialized view";
      } else if (
        temporary?.view === true ||
        (view !== undefined && !hasInsteadOfInsert(triggers, identity))
      ) {
        kind = "view";
      }
      const reported = diagnostics.length;
      const refusedSince = () => diagnostics.length > reported;
      if (kind === undefined) {
        const condition =
          where === undefined
            ? undefined
            : copyWhereRefusal(where, (called) =>
                [...functions.values()].some((fn) => fn.name === called),
              );
        if (condition !== undefined) {
          refuseCopy(statement, condition);
          return;
        }
        data(statement, position);
        // `WHERE` filters the row before its generated columns are computed.
        const { reads } = dataFacts.at(-1)!.facts;
        if (
          !refusedSince() &&
          reads !== "every table" &&
          reads.columns.some((read) =>
            columns?.some((column) => column.generated === true && column.name === read.column),
          )
        ) {
          refuseCopy(statement, {
            code: "IncompatibleChange",
            message: "generated columns are not supported in COPY FROM WHERE conditions",
          });
        }
      }
      const listed =
        refusedSince() || statement.columns === undefined || columns === undefined
          ? undefined
          : copyColumnRefusal(statement.columns, columns, name);
      if (listed !== undefined) {
        refuseCopy(statement, listed);
      }
      if (refusedSince()) {
        return;
      }
      concluded?.();
      if (refusedSince()) {
        return;
      }
      const option = copyOptionRefusal(statement, columns, name);
      if (option !== undefined) {
        refuseCopy(statement, option);
      } else if (kind !== undefined) {
        refuseCopy(statement, {
          code: "WrongObjectKind",
          message: `cannot copy to ${kind} "${name}"`,
        });
      } else if (statement.options?.freeze === true) {
        if (table !== undefined && (isForeignTable(table) || isPartitioned(table))) {
          const what = isForeignTable(table) ? "foreign" : "partitioned";
          refuseCopy(statement, {
            code: "IncompatibleChange",
            message: `cannot perform COPY FREEZE on a ${what} table`,
          });
        } else if (
          !hasNewStorage(
            temporary === undefined ? identity : { name, schema: temporarySchema },
            position,
          )
        ) {
          refuseCopy(statement, {
            code: "IncompatibleChange",
            message:
              "cannot perform COPY FREEZE because the table was not created or truncated in the current subtransaction",
          });
        }
      }
    };
    /**
     * `COPY … TO` before it runs (ADR 0075 Decisions 8.3 and 8.4): the statement it runs, or
     * `undefined` with PostgreSQL's refusal reported. `written` has the names as written.
     */
    const copySource = (statement: CopyTo, written: CopyTo): DataStatement | undefined => {
      const { name, query } = statement;
      const refuse = (code: string, message: string) => {
        refuseCopy(statement, { code, message });
        return undefined;
      };
      if (name === undefined) {
        const refused = copyOptionRefusal(statement, undefined);
        return refused === undefined ? query : refuse(refused.code, refused.message);
      }
      const { columns, identity, key, table, temporary, view } = copyRelation(
        statement.schema,
        name,
      );
      if (table === undefined && view === undefined) {
        if (isSequenceName(identity)) {
          return refuse("WrongObjectKind", `cannot copy from sequence "${name}"`);
        }
        unopened(written, identity);
        return undefined;
      }
      const listed =
        statement.columns === undefined || columns === undefined
          ? undefined
          : copyColumnRefusal(statement.columns, columns, name);
      if (listed !== undefined) {
        return refuse(listed.code, listed.message);
      }
      if (temporary?.view === true || (view !== undefined && !isMaterialized(view))) {
        return refuse("WrongObjectKind", `cannot copy from view "${name}"`);
      }
      if (view !== undefined && unpopulated.has(key)) {
        return refuse(
          "IncompatibleChange",
          `cannot copy from unpopulated materialized view "${name}"`,
        );
      }
      if (table !== undefined && (isForeignTable(table) || isPartitioned(table))) {
        const kind = isForeignTable(table) ? "foreign" : "partitioned";
        return refuse("WrongObjectKind", `cannot copy from ${kind} table "${name}"`);
      }
      const option = copyOptionRefusal(statement, columns, name);
      if (option !== undefined) {
        return refuse(option.code, option.message);
      }
      return copiedTable(
        statement,
        statement.columns ?? (columns === undefined ? undefined : copiedColumns(columns)),
      );
    };
    /**
     * `COPY … TO` runs `run`, checked as the statement it is; then what PostgreSQL refuses of the
     * query of `COPY (query)` itself.
     */
    const copyTo = (statement: CopyTo, run: DataStatement, position: number) => {
      const reported = diagnostics.length;
      data(run, position);
      const { query } = statement;
      if (query === undefined || diagnostics.length > reported) {
        return;
      }
      const message =
        query._tag === "QueryStatement" && selectIntoTable(query) !== undefined
          ? "COPY (SELECT INTO) is not supported"
          : (copyRuleRefusal(structure, temporaries, query) ??
            (query._tag !== "QueryStatement" && query.returning === undefined
              ? "COPY query must have a RETURNING clause"
              : undefined));
      if (message !== undefined) {
        refuseCopy(statement, { code: "IncompatibleChange", message });
        return;
      }
      // What `*` of a `RETURNING` adds from other relations than the target is not known.
      const starred =
        query._tag !== "QueryStatement" &&
        query.returning!.outputs.some((output) => output._tag === "AllColumns");
      const columns = starred ? undefined : resultColumns(query, []);
      const refusal = copyOptionRefusal(statement, columns);
      if (refusal !== undefined) {
        refuseCopy(statement, refusal);
      }
    };
    /** Reports the read of a materialized view replay knows unpopulated (ADR 0061 Decision 5.3). */
    const readUnpopulated = (node: unknown, identity: TableIdentity, verb: string): boolean => {
      const read = unpopulatedRead(structure, node);
      if (read !== undefined) {
        report(identity, "IncompatibleChange", `${verb}: ${notPopulated(read.name)}`);
      }
      return read !== undefined;
    };
    /**
     * `REFRESH MATERIALIZED VIEW` (ADR 0061 Decisions 5.3 to 5.5): the names and the reads of the
     * stored query as for a data statement, the `CONCURRENTLY` preconditions, then the population.
     */
    const refresh = (statement: RefreshMaterializedView, position: number) => {
      const reported = diagnostics.length;
      data(statement, position);
      if (diagnostics.length > reported) {
        return;
      }
      const identity = relationIdentity(statement.schema, statement.name);
      const key = tableKey(identity);
      if (statement.concurrently === true) {
        const refusal = concurrentlyRefusal(structure, key, identity);
        if (refusal !== undefined) {
          refused(
            identity,
            `REFRESH MATERIALIZED VIEW CONCURRENTLY ${identity.schema}.${identity.name}`,
            refusal,
          );
          return;
        }
      }
      if (statement.withData === false) {
        unpopulated.add(key);
      } else {
        unpopulated.delete(key);
      }
    };
    /**
     * `PREPARE` (ADR 0053 Decision 5): the names of the statement are checked as at its own run,
     * and nothing else happens, so it has no structural effect and no data flow. `$n` is typed by
     * the declared types and untyped past them.
     */
    const prepared = (statement: Prepare, position: number) => {
      const identity = statementIdentity(statement);
      const inner = statement.statement;
      relate(inner);
      const { refusals } = resolveDataStatement(structure, temporaries, inner, (relation) =>
        uses.relation(relation),
      );
      for (const { identity: where, refusal, verb } of refusals) {
        refused(where, verb, refusal);
      }
      const types = preparedParameterTypes(statement.types);
      if (inner._tag === "QueryStatement") {
        for (const found of analysed(inner.query, undefined, types).problems) {
          report(identity, found.code, `PREPARE ${statement.name}: ${found.message}`);
        }
      }
      preparedFacts.set(preparedKey(position), { columns: resultColumns(inner, types), types });
    };
    /** The result columns of a prepared statement over what the replay holds now. */
    const resultColumns = (inner: Preparable, types: PreparedFacts["types"]) => {
      const query = preparedColumns(inner);
      return query === undefined
        ? undefined
        : analysed(qualified(query, temporaries), undefined, types).columns;
    };
    /** A prepared statement of the document is found by the index of its `PREPARE`. */
    const preparedKey = (position: number, at?: number): string => {
      const location = statementLocation(statements, position);
      return `${location.document ?? 0}:${at ?? location.statement}`;
    };
    /** What the values of an `EXECUTE` or a `CALL` are checked against. */
    const argumentScope = (): ArgumentScope => {
      const schema = modelUserTypes<DatabaseSchema>(declaredSchema());
      return {
        aggregates: [...functions.values()].filter(isAggregate),
        analyse: (query) => analysed(query),
        casts: schema.casts,
        declaresFunction: (called) => [...functions.values()].some((fn) => fn.name === called),
        domains: schema.domains,
      };
    };
    /**
     * `DO` and `CALL` (ADR 0075 Decision 12): the names are checked, then the statement is refused,
     * with no effect.
     */
    const routineCall = (statement: Call | Do) => {
      const identity = statementIdentity(statement);
      let problem: { readonly code: string; readonly message: string } | undefined;
      let subject = "DO";
      let reason = "the body is code in another language, which replay does not read";
      if (statement._tag === "Do") {
        problem = doProblem(statement, languageScope());
      } else {
        subject = `CALL ${identity.schema}.${identity.name}`;
        reason = "a procedure may commit or roll back inside, which replay cannot see";
        const values = valuesProblem(statement.arguments, "CALL argument", argumentScope());
        problem =
          values === undefined
            ? callProblem(statement, {
                extensions: extensionScope,
                routines: [...callScope.earlier()],
                used: (fn) => uses.function(fn),
              })
            : { code: values.code, message: `${subject}: ${values.message}` };
      }
      if (problem !== undefined) {
        report(identity, problem.code, problem.message);
      }
      report(identity, OpaqueStatement, `${subject}: ${reason}; write the statements directly`);
    };
    /** Why the `EXECUTE` at `position` cannot run `statement`, its prepared statement. */
    const executeProblem = (statement: Statement, position: number) => {
      const { call, name } = preparedUse(statements, position)!;
      const facts = preparedFacts.get(preparedKey(position, call!.preparedAt));
      // `EXPLAIN CREATE TABLE … AS EXECUTE` keeps the `EXECUTE` of a statement that is no `SELECT`.
      const run: Preparable | undefined =
        statement._tag !== "CreateTableAs"
          ? (statement as Preparable)
          : statement.query._tag === "ExecutePrepared"
            ? undefined
            : { _tag: "QueryStatement", query: statement.query };
      const problem =
        argumentProblem(call!, name, facts?.types ?? [], argumentScope()) ??
        resultChanged(facts?.columns, facts && run && resultColumns(run, facts.types));
      return problem && { ...problem, message: `EXECUTE ${name}: ${problem.message}` };
    };
    /**
     * What PostgreSQL finds when it analyses the statement of an `EXPLAIN`, or when it plans it
     * (`mode`).
     */
    const explainedAnalysis = (
      inner: ExplainableStatement,
      position: number,
      mode: "analyzed" | "planned",
    ) => {
      const identity = statementIdentity(inner as Statement);
      switch (inner._tag) {
        case "DeclareCursor": {
          const reported = diagnostics.length;
          data(cursorQuery(inner), position, mode);
          const options = declarationRefusal(inner);
          if (diagnostics.length === reported && options !== undefined) {
            report(identity, "IncompatibleChange", `DECLARE ${inner.name}: ${options}`);
          }
          return;
        }
        case "CreateTableAs": {
          const query = inner.query as Query;
          const reported = diagnostics.length;
          data({ _tag: "QueryStatement", query }, position, mode);
          if (diagnostics.length === reported) {
            for (const found of analysed(qualified(query, temporaries)).problems) {
              report(identity, found.code, `EXPLAIN CREATE TABLE AS: ${found.message}`);
            }
          }
          return;
        }
        case "CreateView": {
          const label = `EXPLAIN CREATE MATERIALIZED VIEW ${identity.schema}.${identity.name}`;
          const reported = diagnostics.length;
          data({ _tag: "QueryStatement", query: inner.query }, position, mode);
          if (diagnostics.length > reported) {
            return;
          }
          const source = qualified(inner.query, temporaries);
          for (const found of analysed(source).problems) {
            report(identity, found.code, `${label}: ${found.message}`);
          }
          if (
            queryRelations(resolveQuery(source)).some(
              (relation) => relation.schema === temporarySchema,
            )
          ) {
            report(
              identity,
              "IncompatibleChange",
              `${label}: materialized views must not use temporary tables or views`,
            );
          } else if (taggedNodes(inner.query, "ParameterReference").length > 0) {
            report(
              identity,
              "IncompatibleChange",
              `${label}: materialized views may not be defined using bound parameters`,
            );
          }
          return;
        }
        case "Execute":
        case "RefreshMaterializedView":
          return;
        default:
          data(inner, position, mode);
      }
    };
    /** Why `EXPLAIN` finds the name of the relation its statement would create taken. */
    const explainedCreation = (inner: CreateTableAs | CreateView) => {
      const temporary =
        inner._tag === "CreateTableAs" &&
        (inner.persistence === "TEMP" || inner.persistence === "TEMPORARY");
      const identity = relationIdentity(
        inner.schema ?? (temporary ? temporarySchema : undefined),
        inner.name,
      );
      const inTemporary = temporary || identity.schema === temporarySchema;
      const kind = inner._tag === "CreateTableAs" ? "TABLE" : "MATERIALIZED VIEW";
      if (!inTemporary && !namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          missingSchema(
            inner.schema,
            identity.schema,
            `EXPLAIN CREATE ${kind} ${identity.schema}.${identity.name}`,
          ),
        );
      } else if (
        inner.ifNotExists !== true &&
        (inTemporary
          ? temporaries.has(identity.name) || temporarySequences.has(identity.name)
          : taken(tableKey(identity)))
      ) {
        report(
          identity,
          "RelationNameCollision",
          `EXPLAIN CREATE ${kind} ${identity.schema}.${identity.name}: relation "${identity.name}" already exists`,
        );
      }
    };
    /**
     * `EXPLAIN` that runs nothing (ADR 0075 Decision 10.1 to 10.3; `withRunStatements` replaces the
     * others): the statement is checked where it stands. PostgreSQL analyses it, then refuses the
     * option combinations, then plans it. It has no plan for `REFRESH` and looks at no name of it.
     */
    const explain = (statement: Explain, position: number) => {
      const use = preparedUse(statements, position);
      // `SELECT … INTO` is `CREATE TABLE … AS`.
      const written = statement.statement;
      const inner =
        written._tag === "QueryStatement" ? (selectIntoTable(written) ?? written) : written;
      const identity = statementIdentity(inner as Statement);
      const combination = explainOptionRefusal(statement.options);
      const refuseCombination = () => report(identity, "IncompatibleChange", combination as string);
      // `EXECUTE` is a utility: PostgreSQL reads its prepared statement after the options.
      const executes = use !== undefined || inner._tag === "Execute";
      const reported = diagnostics.length;
      if (!executes) {
        explainedAnalysis(inner, position, combination === undefined ? "planned" : "analyzed");
      }
      if (combination !== undefined) {
        if (diagnostics.length === reported) {
          refuseCombination();
        }
        return;
      }
      if (inner._tag === "CreateTableAs" || inner._tag === "CreateView") {
        const checked = diagnostics.length;
        explainedCreation(inner);
        if (diagnostics.length > checked) {
          return;
        }
      }
      if (use?.refusal !== undefined) {
        report(identity, use.refusal.code, use.refusal.message);
        return;
      }
      if (use?.call !== undefined) {
        const problem = executeProblem(inner as Statement, position);
        if (problem !== undefined) {
          report({ name: use.name }, problem.code, problem.message);
        } else if (inner._tag !== "CreateTableAs") {
          explainedAnalysis(inner, position, "planned");
        } else if (inner.query._tag !== "ExecutePrepared") {
          // PostgreSQL plans the query of a prepared `SELECT` again, under `CREATE TABLE … AS EXECUTE` too.
          data({ _tag: "QueryStatement", query: inner.query as Query }, position, "planned");
        }
      }
    };
    /** The identity position copy (ADR 0047 Decision 6 (j)): it reads, and changes no structure. */
    const copyPosition = (statement: SequencePositionCopy, position: number) => {
      const owners = new Map<string, TableIdentity>();
      let unresolved = false;
      for (const written of [statement.target, statement.source]) {
        const identity = relationIdentity(written.schema, written.name);
        const key = tableKey(identity);
        const sequence = sequences.get(key);
        const owned = identitySequenceOf(relations.values(), key);
        const owner = sequence === undefined ? owned?.table : sequence.owner?.table;
        if (owner !== undefined && relations.has(tableKey(owner))) {
          owners.set(tableKey(owner), owner);
        } else if (owner !== undefined) {
          unresolved = true;
        } else if (sequence === undefined) {
          unresolved = true;
          refused(identity, "SELECT setval", {
            code: "UndeclaredSequence",
            missing: key,
            reason: `sequence ${identity.schema}.${identity.name} is not declared by an earlier statement`,
          });
        }
      }
      dataFacts.push({
        facts: {
          kind: "query",
          overwrites: [],
          reads: unresolved ? "every table" : { columns: [], tables: [...owners.values()] },
          writes: { columns: [], tables: [] },
        },
        position,
        statement,
      });
    };
    /** The schema the replay holds, before the comments and the model form of the user types. */
    const declaredSchema = (): DatabaseSchema => ({
      ...(cluster.changes.length ? { environment: environmentOf(cluster) } : {}),
      namespaces: [...namespaces.values()],
      tables: [...relations].map(([key, table]) => {
        const items = tableIndexes.get(key);
        return items === undefined ? table : { ...table, indexes: items };
      }),
      ...(enums.size ? { enums: [...enums.values()] } : {}),
      ...(types.size ? { types: [...types.values()] } : {}),
      ...(domains.size ? { domains: [...domains.values()] } : {}),
      ...(collations.size ? { collations: [...collations.values()] } : {}),
      ...(conversions.size
        ? { conversions: [...orderConversions([...conversions.values()])] }
        : {}),
      ...(textSearch.size ? { textSearch: [...orderTextSearch([...textSearch.values()])] } : {}),
      ...(foreignData.size
        ? { foreignData: [...orderForeignData([...foreignData.values()])] }
        : {}),
      ...(operators.size ? { operators: [...orderOperators([...operators.values()])] } : {}),
      ...(operatorFamilies.size
        ? { operatorFamilies: [...orderOperatorFamilies([...operatorFamilies.values()])] }
        : {}),
      ...(casts.size ? { casts: [...orderCasts([...casts.values()])] } : {}),
      ...(sequences.size ? { sequences: [...sequences.values()] } : {}),
      ...(functions.size ? { functions: [...functions.values()] } : {}),
      ...(views.size
        ? {
            views: [...views].map(([key, view]) => {
              const items = tableIndexes.get(key);
              return items === undefined
                ? view
                : {
                    ...view,
                    options: {
                      ...view.options,
                      [viewIndexesOption]: items as unknown as SchemaValue,
                    },
                  };
            }),
          }
        : {}),
      ...(triggers.size ? { triggers: [...triggers.values()] } : {}),
      ...(rules.size ? { rules: [...rules.values()].sort(byRule) } : {}),
      ...(policies.size ? { policies: [...policies.values()].sort(byPolicy) } : {}),
      ...(statistics.size ? { statistics: [...statistics.values()].sort(byStatistics) } : {}),
      ...(eventTriggers.size
        ? { eventTriggers: [...eventTriggers.values()].sort(byEventTrigger) }
        : {}),
      ...(publications.size
        ? { publications: [...publications.values()].sort(byPublication) }
        : {}),
      ...(externalPublicationMembers.size
        ? { publicationMembers: externalMembersOf(externalPublicationMembers) }
        : {}),
      ...(subscriptions.size
        ? { subscriptions: [...subscriptions.values()].sort(bySubscription) }
        : {}),
      ...(accessMethods.size
        ? { accessMethods: [...accessMethods.values()].sort(byAccessMethod) }
        : {}),
      ...(languages.size ? { languages: [...languages.values()].sort(byLanguage) } : {}),
      ...(transforms.size ? { transforms: [...transforms.values()].sort(byTransform) } : {}),
      ...(extensions.length ? { extensions } : {}),
      ...(externalEnums.length ||
      externalTables.length ||
      externalFunctions.length ||
      externalExtensions.length ||
      externalForeignData.length ||
      externalPublications.length ||
      externalRoles.length ||
      externalDatabases.length ||
      externalTablespaces.length
        ? {
            externals: {
              ...(externalEnums.length ? { enums: externalEnums } : {}),
              ...(externalExtensions.length ? { extensions: externalExtensions } : {}),
              ...(externalForeignData.length
                ? {
                    foreignData: externalForeignData as Extract<
                      DatabaseForeignData,
                      { readonly kind: "foreignDataWrapper" | "server" }
                    >[],
                  }
                : {}),
              ...(externalFunctions.length ? { functions: externalFunctions } : {}),
              ...(externalPublications.length ? { publications: externalPublications } : {}),
              ...(externalRoles.length ? { roles: externalRoles } : {}),
              ...(externalDatabases.length ? { databases: externalDatabases } : {}),
              ...(externalTablespaces.length ? { tablespaces: externalTablespaces } : {}),
              ...(externalTables.length ? { tables: externalTables } : {}),
            },
          }
        : {}),
    });
    /**
     * `CREATE TABLE … AS` and its `SELECT … INTO` form (ADR 0054 Decision 6): the table has the
     * result columns of the query, nullable, and `WITH DATA` inserts the query's rows.
     */
    const createTableAs = (statement: CreateTableAs, position: number) => {
      const temporary = statement.persistence === "TEMP" || statement.persistence === "TEMPORARY";
      const identity = relationIdentity(
        statement.schema ?? (temporary ? temporarySchema : undefined),
        statement.name,
      );
      const label = `CREATE TABLE ${identity.schema}.${identity.name} AS`;
      // `EXECUTE` is replaced by the prepared query, or refused before this.
      const query = statement.query as Query;
      if (temporary && identity.schema !== temporarySchema) {
        report(
          identity,
          "InvalidTemporaryTable",
          `Temporary table ${identity.schema}.${identity.name} cannot be in schema ${identity.schema}; PostgreSQL creates it in ${temporarySchema}`,
        );
        return;
      }
      if (!temporary && statement.onCommit !== undefined) {
        report(
          identity,
          "InvalidTemporaryTable",
          `${label}: ON COMMIT can only be used on temporary tables`,
        );
        return;
      }
      tooLong(identity, label, [statement.schema, statement.name, ...(statement.columns ?? [])]);
      if (!temporary && !namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          missingSchema(
            statement.schema,
            identity.schema,
            `Table ${identity.schema}.${identity.name}`,
          ),
        );
      }
      // The query's names are checked as a top-level query's are.
      const reported = diagnostics.length;
      const reading: QueryStatement = { _tag: "QueryStatement", query };
      if (statement.noData === true) {
        data(reading, position, "unrun");
      } else {
        for (const { identity: at, refusal, verb } of resolveDataStatement(
          structure,
          temporaries,
          reading,
        ).refusals) {
          refused(at, verb, refusal);
        }
      }
      if (diagnostics.length > reported) {
        return;
      }
      // The query runs before the table exists: it is qualified before the table is registered.
      const source = qualified(query, temporaries);
      if (statement.noData !== true && readUnpopulated(source, identity, label)) {
        return;
      }
      const executed = preparedUse(statements, position)?.call;
      const analysis = analysed(
        source,
        undefined,
        executed && preparedFacts.get(preparedKey(position, executed.preparedAt))?.types,
      );
      for (const found of analysis.problems) {
        report(identity, found.code, `${label} ${found.message}`);
      }
      if (analysis.problems.length > 0) {
        return;
      }
      const result = analysis.columns;
      if (result === undefined) {
        report(
          identity,
          NotModelledYet,
          `${label} the columns of the query are not known to UncutSQL; this is not supported yet`,
        );
        return;
      }
      const listed = statement.columns ?? [];
      if (listed.length > result.length) {
        report(identity, "IncompatibleChange", `${label} too many column names were specified`);
        return;
      }
      const columns = result.map((item, at) => ({ ...item, written: listed[at] ?? item.name }));
      const duplicate = columns.find(
        (item, at) => columns.findIndex((other) => other.written === item.written) !== at,
      );
      if (duplicate !== undefined) {
        report(
          identity,
          "DuplicateColumn",
          `${label} column "${duplicate.written}" specified more than once`,
          duplicate.written,
        );
        return;
      }
      const untyped = columns.find((item) => item.type === "untyped");
      if (untyped !== undefined) {
        report(
          identity,
          NotModelledYet,
          `${label} column ${untyped.name} has a type UncutSQL cannot infer (add a cast, such as ${untyped.name}::text); this is not supported yet`,
          untyped.written,
        );
        return;
      }
      const asMethodProblem = tableMethodRefusal(statement.using);
      if (asMethodProblem !== undefined) {
        report(
          identity,
          asMethodProblem.code,
          `CREATE TABLE ${identity.schema}.${identity.name}: ${asMethodProblem.message}`,
        );
        return;
      }
      const properties = tableOptionsOf({
        parameters: statement.parameters,
        tablespace: statement.tablespace,
        unlogged: statement.persistence === "UNLOGGED",
        using: statement.using,
      });
      if ("refusal" in properties) {
        report(
          identity,
          "IncompatibleChange",
          `CREATE TABLE ${identity.schema}.${identity.name}: ${properties.refusal}`,
        );
        return;
      }
      const table: DatabaseTable = {
        columns: columns.map(({ type, written }) => ({
          constraints: [],
          dataType: type as DataType,
          key: written,
          name: written,
        })),
        constraints: [],
        identity,
        name: identity.name,
        options: properties.options,
      };
      if (temporary) {
        const existing = temporaries.get(identity.name);
        if (existing !== undefined) {
          if (statement.ifNotExists && sameDeclaration(existing.table, table)) {
            return;
          }
          report(
            identity,
            statement.ifNotExists ? "IgnoredIfNotExists" : "RelationNameCollision",
            statement.ifNotExists
              ? `CREATE TABLE IF NOT EXISTS ${identity.schema}.${identity.name} AS differs from the existing relation and would be skipped`
              : `Temporary table ${identity.schema}.${identity.name} is declared twice`,
          );
          return;
        }
        temporaries.set(identity.name, { ...onCommitOf(statement.onCommit), table });
      } else {
        const key = tableKey(identity);
        if (taken(key)) {
          const existing = relations.get(key);
          if (
            !statement.ifNotExists ||
            existing === undefined ||
            !sameDeclaration(disowned(existing), disowned(table))
          ) {
            report(
              identity,
              statement.ifNotExists ? "IgnoredIfNotExists" : "RelationNameCollision",
              statement.ifNotExists
                ? `CREATE TABLE IF NOT EXISTS ${identity.schema}.${identity.name} AS differs from the existing relation and would be skipped`
                : `Relation ${identity.schema}.${identity.name} is declared twice in its schema`,
            );
          }
          return;
        }
        relations.set(key, table);
      }
      if (statement.noData !== true) {
        data(
          createTableInsert({ name: identity.name, schema: identity.schema! }, source),
          position,
        );
      }
    };
    // The statement that declares each table and view, for the checks made on the whole document.
    const origin = new Map<string, number>(from?.origin);
    // Every external enum and table of the document, which resolve in any order.
    const documentEnums = [...(from?.documentEnums ?? externalTypes.values())];
    const documentTables = [
      ...(from?.documentTables ??
        standing.flatMap((statement) =>
          statement._tag === "DeclareExternalTable" ? [externalTableModel(statement).table] : [],
        )),
    ];
    const seed = seedExternals(
      options.externals,
      standing,
      { extensions, foreignData, namespaces, publications },
      {
        databases: externalDatabases,
        enums: [externalEnums, documentEnums],
        enumTypes: externalTypes,
        extensions: externalExtensions,
        foreignData: externalForeignData,
        functions: externalFunctions,
        publications: externalPublications,
        roles: externalRoles,
        tables: [externalTables, documentTables],
        tablespaces: externalTablespaces,
      },
    );
    const structure: TypeStructure = {
      accessMethods,
      casts,
      comments,
      conversions,
      declaredExternalFunctions: externalFunctions,
      declaredExternalTables: externalTables,
      defaultPrivileges,
      domains,
      enums,
      eventTriggers,
      get executeArguments() {
        return executeArguments;
      },
      externalEnums: documentEnums,
      externalPublicationMembers,
      externalTables: documentTables,
      foreignData,
      functions,
      indexes,
      get indexTablespace() {
        return indexTablespace;
      },
      operatorFamilies,
      operators,
      policies,
      publications,
      relations,
      get replicationRole() {
        return replicationRole;
      },
      rules,
      sequences,
      statistics,
      tableIndexes,
      temporarySequences,
      textSearch,
      transforms,
      triggers,
      types,
      unpopulated,
      get valueSettings() {
        return valueSettings;
      },
      views,
    };
    // Whether any object is a member of an extension, so that the statements are checked for losing one.
    let membersSeen =
      listMembers({
        ...structure,
        collations,
        extensions,
        externalExtensions,
        languages,
        namespaces,
      }).length > 0;
    const uses = externalUses(
      statements,
      {
        declaredTables: externalTables,
        extensions: externalExtensions,
        foreignData: externalForeignData,
        functions: externalFunctions,
        managed: (key) => relations.has(key) || views.has(key) || sequences.has(key),
        publications: externalPublications,
        tables: () => structure.externalTables,
      },
      options.onExternalUse,
    );
    /** Locates the diagnostics reported since `from` at the statement `position`. */
    const locate = (from: number, position: number) => {
      for (let at = from; at < diagnostics.length; at += 1) {
        diagnostics[at] = { ...diagnostics[at]!, ...statementLocation(statements, position) };
      }
    };
    // PostgreSQL's transaction-block rules, in every document (ADR 0075 Decision 4).
    const addedLabels = new Set<string>(from?.addedLabels);
    const hasSlot = (name: string): boolean => {
      const found = subscriptions.get(name);
      return found !== undefined && subscriptionState(name, found.definition)?.slotName !== null;
    };
    const reportBlocked = (identity: TableIdentity, { advice, what }: BlockedForm) =>
      report(
        identity,
        "InTransactionBlock",
        `${what} cannot run inside a transaction block${advice === undefined ? "" : `: ${advice}`}`,
      );
    const reportLate = (identity: TableIdentity, subject: string) =>
      report(
        identity,
        "StatementAfterCommit",
        `${subject} comes after COMMIT: the migration runner runs only steps after COMMIT, so write it between BEGIN and COMMIT`,
      );
    /** Drops what the statement reports after the refusal PostgreSQL gives first. */
    const suppressLater = () => {
      const kept = diagnostics.length;
      return () => {
        diagnostics.length = kept;
      };
    };
    /**
     * Refuses what the transaction state does not allow; the returned function runs after the
     * statement's effect.
     */
    const transactionRules = (statement: Statement, position: number): (() => void) | undefined => {
      const { open, readOnly, unmatched } = transactions[position]!;
      if (
        !open ||
        statement._tag === "Commit" ||
        (statement._tag === "Rollback" && statement.to === undefined)
      ) {
        addedLabels.clear();
      }
      const envelope = envelopes.get(documentOf(position));
      // After the envelope only the steps run; an unmatched statement is only that (T6).
      const late =
        envelope !== undefined &&
        position - envelope.offset > envelope.commit &&
        unmatched === undefined &&
        !isStep(statement);
      if (late && !(statement._tag in dataVerbs) && statement._tag !== "QueryStatement") {
        reportLate(statementIdentity(statement), commandTag(statement));
      }
      // A `DECLARE` or `COPY (query) TO` uses the labels of its query; after the envelope it is
      // reported above.
      const examined = statement._tag === "Explain" ? statement.statement : statement;
      const run = late
        ? statement
        : examined._tag === "DeclareCursor"
          ? cursorQuery(examined)
          : copiedStatement(examined as Statement);
      if (
        run._tag === "CopyFrom" ||
        run._tag === "Insert" ||
        run._tag === "Update" ||
        run._tag === "Delete" ||
        run._tag === "Truncate" ||
        run._tag === "LockTable" ||
        run._tag === "Merge" ||
        run._tag === "QueryStatement" ||
        run._tag === "RefreshMaterializedView" ||
        run._tag === "SequencePositionCopy"
      ) {
        const identity = statementIdentity(run);
        const verb = run._tag === "QueryStatement" ? queryVerb(run) : dataVerbs[run._tag];
        // A query names no object of its own.
        const subject =
          run._tag === "QueryStatement" ? verb : `${verb} ${identity.schema}.${identity.name}`;
        if (late) {
          reportLate(identity, subject);
        } else if (
          open &&
          addedLabels.size > 0 &&
          run._tag !== "Truncate" &&
          run._tag !== "LockTable" &&
          run._tag !== "RefreshMaterializedView" &&
          run._tag !== "SequencePositionCopy"
        ) {
          const used = new Set<string>();
          // A write through a view stores its values in the base table.
          const view = views.has(tableKey(identity))
            ? resolveDataStatement(structure, temporaries, run).view
            : undefined;
          const written = view?._tag === "Table" ? view.statement : run;
          const target = view?._tag === "Table" ? statementIdentity(view.statement) : identity;
          visitDataLabels(
            written,
            target,
            relations.get(tableKey(target)),
            [...relations.values()],
            (label, type) => {
              if (addedLabels.has(`${tableKey(type)}\u0000${label}`)) {
                used.add(`${type.schema}.${type.name}\u0000${label}`);
              }
              return label;
            },
          );
          for (const entry of used) {
            const [type, label] = entry.split("\u0000");
            report(
              identity,
              "NewEnumValueUsed",
              `${subject} uses the label '${label!.replaceAll("'", "''")}' added to ${type} earlier in the same transaction: PostgreSQL requires the new value to be committed first. Rebuild the type instead (ADR 0047, a transactional alternative), or split the change into two migrations: one that adds the value, then one that uses it`,
            );
          }
        }
      }
      if (open && statement._tag === "AlterTypeAddValue") {
        const type = relationIdentity(statement.schema, statement.name);
        addedLabels.add(`${tableKey(type)}\u0000${statement.label}`);
      }
      const identity = statementIdentity(statement);
      /** Reports a refusal before the statement's other ones, or only without any. */
      const refuse = (checkedFirst: true | undefined, refusal: () => void) => {
        if (checkedFirst !== true) {
          refusal();
          return suppressLater();
        }
        const found = diagnostics.length;
        return () => {
          if (diagnostics.length === found) {
            refusal();
          }
        };
      };
      // PostgreSQL analyses a `DECLARE` before it looks for the block; `LOCK` checks it first.
      if (
        (statement._tag === "LockTable" || statement._tag === "DeclareCursor") &&
        unmatched !== undefined
      ) {
        return refuse(statement._tag === "DeclareCursor" || undefined, () =>
          report(identity, UnmatchedTransaction, unmatched),
        );
      }
      // PostgreSQL gives the read-only refusal before the block one.
      const refused = readOnly
        ? readOnlyRefusal(
            statement,
            statementAt(statements, position),
            ({ name, schema }) => temporaryOf(temporaries, schema, name) !== undefined,
            isExplained(statements[position]),
          )
        : undefined;
      if (refused !== undefined) {
        return refuse(refused.checkedFirst, () =>
          report(identity, readOnlyTransaction, refused.message),
        );
      }
      const blocked = open
        ? blockedForm(statement, {
            hasSlot,
            isPartitionedTarget: (target) => namesPartitioned(indexMaintenance, target),
          })
        : undefined;
      return blocked === undefined
        ? undefined
        : refuse(blocked.checkedFirst, () => reportBlocked(identity, blocked));
    };
    const setConstraints = (statement: SetConstraints, path: SearchPath | undefined) => {
      const problem = constraintProblem(statement, {
        domains: domains.values(),
        externalTables,
        // An external table's schema need not be declared.
        hasSchema: (name) =>
          namespaces.has(name) || externalTables.some((table) => table.identity.schema === name),
        searchPath: path === undefined ? [temporarySchema, defaultNamespace] : searched(path),
        tables: relations.values(),
        temporaryTables: [...temporaries.values()].map((entry) => entry.table),
        triggers: triggers.values(),
      });
      if (problem !== undefined) {
        report(problem.identity, problem.code, problem.message);
      }
    };
    const replayState: ReplayState = {
      collations,
      extensions: { external: externalExtensions, managed: extensions },
      namespaces,
      ownedDrop,
      resolve: (item) =>
        resolveUserTypes(
          resolveExtensionTypes(item, extensionScope).statement,
          statementIdentity(item),
          enumTypes,
        ).statement,
      structure,
      temporaries,
    };
    /**
     * The containers that hold the state of the walk, which `copy` gives and a rollback restores:
     * new state joins this list, or `ReplayCopy` does not type.
     */
    const containers = (): Omit<
      ReplayCopy,
      "cursorScans" | "dataFacts" | "diagnostics" | "preparedFacts" | "removedExtensions"
    > => ({
      accessMethods,
      addedLabels,
      adopting,
      anyEncoding,
      casts,
      cluster,
      collations,
      comments,
      conversions,
      defaultPrivileges,
      documentEnums,
      documentTables,
      domains,
      enums,
      eventTriggers,
      extensions,
      externalDatabases,
      externalEnums,
      externalExtensions,
      externalForeignData,
      externalFunctions,
      externalPublicationMembers,
      externalPublications,
      externalRoles,
      externalTables,
      externalTablespaces,
      externalTypes,
      failed,
      foreignData,
      functions,
      indexes,
      languages,
      namespaces,
      newStorage,
      operatorFamilies,
      operators,
      origin,
      policies,
      publications,
      relations,
      removedTypes: enumTypes.removed,
      rules,
      sequences,
      statistics,
      subscriptions,
      tableIndexes,
      temporaries,
      temporarySequences,
      textSearch,
      transforms,
      triggers,
      types,
      unpopulated,
      unresolved,
      views,
    });
    /**
     * Saves the state of the walk; the returned function restores it. With `session: false` the
     * temporary objects and the populated views are left as they are.
     */
    const save = ({ session } = { session: true }): (() => void) => {
      const { cluster: saved, ...all } = containers();
      const kept = Object.fromEntries(
        Object.entries(all).filter(
          ([name]) =>
            session || !["temporaries", "temporarySequences", "unpopulated"].includes(name),
        ),
      );
      const restores = [
        savedContents({ ...kept, declaredExtensions }),
        savedRecord(saved, ["changes"]),
        seed.save(),
      ];
      const flags = { attached, listed, membersSeen };
      return () => {
        restores.forEach((restore) => restore());
        ({ attached, listed, membersSeen } = flags);
      };
    };
    const saves = new Map<number, () => void>();
    /** The state reached by each prepared transaction that a `COMMIT PREPARED` applies. */
    const holds = new Map<number, () => void>();
    const prepares = statements.some((item) => item._tag === "PrepareTransaction");
    // Whether the open transaction used temporary objects, which stops `PREPARE TRANSACTION`.
    let usedTemporaries = false;
    /**
     * Holds the state reached, when it is applied later, and restores the one at the start. The
     * views populated or emptied between then and the application stay so.
     */
    const prepare = (statement: Statement, position: number) => {
      const { committedBy, refused: problem, target } = transactions[position]!;
      // PostgreSQL looks at the held cursors first.
      const refusal =
        cursors[position]?.refused ??
        (usedTemporaries
          ? {
              code: "IncompatibleChange",
              message: "cannot PREPARE a transaction that has operated on temporary objects",
            }
          : problem);
      if (refusal !== undefined) {
        report(statementIdentity(statement), refusal.code, refusal.message);
      }
      const reached = committedBy === undefined ? undefined : save({ session: false });
      const populated = new Set(unpopulated);
      saves.get(target!)!();
      if (reached === undefined) {
        return;
      }
      const start = new Set(unpopulated);
      holds.set(position, () => {
        const added = [...unpopulated].filter((key) => !start.has(key));
        const removed = [...start].filter((key) => !unpopulated.has(key));
        reached();
        unpopulated.clear();
        populated.forEach((key) => unpopulated.add(key));
        added.forEach((key) => unpopulated.add(key));
        removed.forEach((key) => unpopulated.delete(key));
      });
    };
    /**
     * The transaction, savepoint and two-phase commit statements (ADR 0075 Decisions 3.2 to 3.4
     * and 3.7).
     */
    const transact = (statement: Statement, position: number) => {
      const { applies, open, refused: problem, saved, target, unmatched } = transactions[position]!;
      if (unmatched !== undefined) {
        report(statementIdentity(statement), UnmatchedTransaction, unmatched);
      } else if (statement._tag === "PrepareTransaction") {
        prepare(statement, position);
      } else if (statement._tag === "CommitPrepared" || statement._tag === "RollbackPrepared") {
        if (problem !== undefined) {
          report(statementIdentity(statement), problem.code, problem.message);
        } else if (applies !== undefined) {
          holds.get(applies)!();
        }
      } else if (statement._tag === "Commit") {
        endTransaction(temporaries);
        dropOwnedTemporarySequences();
      } else if (statement._tag === "Rollback") {
        saves.get(target!)!();
      }
      // A new transaction, an `AND CHAIN` one included, has used none.
      if (
        !open ||
        statement._tag === "Commit" ||
        (statement._tag === "Rollback" && statement.to === undefined)
      ) {
        usedTemporaries = false;
      }
      if (saved) {
        saves.set(position, save());
      }
    };
    for (const [position, unqualified] of statements.entries()) {
      if (position < (control.resume?.from ?? 0)) {
        continue;
      }
      seed.sync();
      const before = diagnostics.length;
      let written = unqualified;
      const path = paths?.[position];
      if (path !== undefined) {
        const found = inSearchPath(unqualified, path, {
          collations,
          extensions: [...extensions, ...externalExtensions],
          externalTypes,
          namespaces,
          structure,
          temporaries,
          temporarySequences,
        });
        if ("code" in found) {
          report(statementIdentity(unqualified), found.code, found.message);
          locate(before, position);
          continue;
        }
        written = found.statement;
        settleStatement(statements, position, written);
      }
      // What a declaration of an external names is not a use of it.
      uses.at(written._tag.startsWith("DeclareExternal") ? undefined : position);
      // Extension type names take the model form before the statement is read.
      const extended = resolveExtensionTypes(written, extensionScope);
      // The types of a transform: a name that resolves nowhere ends the statement (PostgreSQL refuses
      // it first), and `DROP TRANSFORM IF EXISTS` skips it without a word.
      const ofTransform =
        written._tag === "CreateCast" ||
        written._tag === "DropCast" ||
        written._tag === "CreateOperator" ||
        written._tag === "AlterOperatorOwner" ||
        written._tag === "AlterOperatorSet" ||
        written._tag === "AlterOperatorSetSchema" ||
        written._tag === "DropOperator" ||
        written._tag === "CreateOperatorClass" ||
        written._tag === "AlterOperatorFamilyAdd" ||
        written._tag === "AlterOperatorFamilyDrop" ||
        written._tag === "CreateTransform" ||
        written._tag === "DropTransform" ||
        (written._tag === "CreateFunction" &&
          written.options.some((option) => option._tag === "Transform"));
      const quiet =
        (written._tag === "DropTransform" && written.ifExists === true) ||
        (written._tag === "DropCast" && written.ifExists === true) ||
        (written._tag === "DropOperator" &&
          written.ifExists === true &&
          written.operators.length === 1);
      for (const problem of quiet ? [] : extended.problems) {
        report(
          statementIdentity(extended.statement),
          "UndeclaredType",
          problem.message,
          problem.column,
        );
      }
      const { problems, statement: resolved } = resolveUserTypes(
        extended.statement,
        statementIdentity(extended.statement),
        enumTypes,
        uses.enum,
      );
      if (!quiet) {
        problems.forEach(reportEnum);
      }
      if (ofTransform && (extended.problems.length > 0 || problems.length > 0)) {
        locate(before, position);
        continue;
      }
      // Outside a migration, the identity position copy is an ordinary query (ADR 0036 Decision 2.1).
      const read =
        resolved._tag === "SequencePositionCopy" && !inMigration(position)
          ? positionCopyQuery(resolved)
          : resolved;
      // What `default_tablespace` and `default_table_access_method` write into a creation that
      // leaves the clause out (ADR 0075 Decision 5.4). A tablespace that no longer exists is the
      // database's, as PostgreSQL reads it.
      const values = settings.at(position);
      const spaceSetting = values.get("default_tablespace") ?? undefined;
      const creationSpace =
        spaceSetting !== undefined &&
        tablespaceKind(
          spaceSetting,
          clusterTablespaceScope(cluster, [...externalTablespaces, ...declaredTablespaces]),
        ) !== undefined
          ? spaceSetting
          : undefined;
      const { pg_default: systemDefault, pg_global: systemGlobal } = cluster.systemTablespaces;
      indexTablespace =
        creationSpace === systemDefault || creationSpace === systemGlobal
          ? undefined
          : creationSpace;
      const tableOf = ({ name, schema }: { readonly name: string; readonly schema?: string }) =>
        temporaryOf(temporaries, schema, name)?.table ??
        relations.get(tableKey(relationIdentity(schema, name)));
      const withDefaults = (item: Statement): Statement =>
        withDefaultAccessMethod(
          withDefaultTablespace(item, creationSpace, tableOf),
          values.get("default_table_access_method") ?? undefined,
          tableOf,
        );
      // The flows are of the statement with its clauses too.
      const settledDefaults = withDefaults(written);
      if (settledDefaults !== written) {
        settleStatement(statements, position, settledDefaults);
      }
      // `SELECT … INTO` is the structural `CREATE TABLE … AS` (ADR 0054 Decision 6).
      const asWritten = withResolvedMethods(
        withDefaults(read._tag === "QueryStatement" ? (selectIntoTable(read) ?? read) : read),
        accessMethodScope(),
      );
      running = runningRole(statements, position);
      replicationRole = replicationRoleOf(values);
      const stored = settings.changedBy(position);
      valueSettings = stored.size === 0 ? undefined : { now: values, stored };
      // Tablespace names resolve as written; a renamed system tablespace applies as the system one.
      const statement = withSystemNames(asWritten, cluster.systemTablespaces);
      const concluded = transactionRules(statement, position);
      if (prepares && !usedTemporaries && transactions[position]!.open) {
        usedTemporaries = usesTemporaries(statement, temporaries, temporarySequences);
      }
      const { refusedModes } = transactions[position]!;
      if (refusedModes !== undefined) {
        report(statementIdentity(statement), "InTransactionBlock", refusedModes);
      }
      // A transaction statement changes no object itself: what follows the others does not apply.
      if (
        statement._tag === "Begin" ||
        statement._tag === "Commit" ||
        statement._tag === "CommitPrepared" ||
        statement._tag === "PrepareTransaction" ||
        statement._tag === "Rollback" ||
        statement._tag === "RollbackPrepared" ||
        statement._tag === "Release" ||
        statement._tag === "Savepoint" ||
        statement._tag === "SetSessionCharacteristics" ||
        statement._tag === "SetTransaction"
      ) {
        const after = onStatement?.(position, statement, replayState);
        transact(statement, position);
        after?.();
        locate(before, position);
        continue;
      }
      // A prepared statement name that cannot be used: the statement stays as written.
      const use = preparedUse(statements, position);
      executeArguments = use?.call?.arguments;
      // `EXPLAIN` refuses its options first.
      if (
        use?.refusal !== undefined &&
        statement._tag !== "Prepare" &&
        statement._tag !== "Explain"
      ) {
        report(statementIdentity(statement), use.refusal.code, use.refusal.message);
        locate(before, position);
        continue;
      }
      if (statement._tag === "Deallocate" || statement._tag === "DeallocateAll") {
        onStatement?.(position, statement, replayState)?.();
        locate(before, position);
        continue;
      }
      // `DECLARE` checks its query first; the others change only what `cursorsOf` reads.
      if (
        statement._tag === "Fetch" ||
        statement._tag === "CloseCursor" ||
        statement._tag === "CloseAllCursors"
      ) {
        const refused = cursors[position]?.refused;
        if (refused === undefined) {
          onStatement?.(position, statement, replayState)?.();
        } else {
          report(statementIdentity(statement), refused.code, refused.message);
        }
        locate(before, position);
        continue;
      }
      // They change no object; `DISCARD TEMP` and `ALL` drop the temporary ones.
      if (
        statement._tag === "Discard" ||
        statement._tag === "Listen" ||
        statement._tag === "Load" ||
        statement._tag === "Notify" ||
        statement._tag === "Unlisten"
      ) {
        if (
          statement._tag === "Notify" &&
          new TextEncoder().encode(statement.payload).length >= notifyPayloadLimit
        ) {
          report(statementIdentity(statement), "IncompatibleChange", "payload string too long");
        } else if (!(isDiscardAll(statement) && transactions[position]!.open)) {
          const applied = onStatement?.(position, statement, replayState);
          if (dropsTemporaries(statement)) {
            temporaries.clear();
            temporarySequences.clear();
          }
          applied?.();
        }
        locate(before, position);
        continue;
      }
      if (statement._tag === "Call" || statement._tag === "Do") {
        routineCall(statement);
        concluded?.();
        locate(before, position);
        continue;
      }
      // Maintenance changes no object (ADR 0075 Decision 9).
      if (
        statement._tag === "Analyze" ||
        statement._tag === "Checkpoint" ||
        statement._tag === "Vacuum"
      ) {
        if (
          statement._tag === "Checkpoint" ||
          maintain(statement, unqualified as Analyze | Vacuum)
        ) {
          onStatement?.(position, statement, replayState)?.();
        }
        // A refusal of the transaction block comes before those of the names.
        concluded?.();
        locate(before, position);
        continue;
      }
      if (statement._tag === "Cluster" || statement._tag === "Reindex") {
        // The flows read the state before the statement.
        const applied = onStatement?.(position, statement, replayState);
        const { open, since } = transactions[position]!;
        const rewritten = maintainIndexes(statement, asWritten as Cluster | Reindex, open);
        if (rewritten !== undefined) {
          if (since !== undefined) {
            for (const table of rewritten) {
              gaveStorage(storageId(table), position);
            }
          }
          applied?.();
        }
        concluded?.();
        locate(before, position);
        continue;
      }
      // `COPY … TO` runs as the statement it copies the rows of.
      let lowered: Statement = statement;
      if (statement._tag === "CopyTo") {
        const source = copySource(statement, unqualified as CopyTo);
        if (source === undefined) {
          concluded?.();
          locate(before, position);
          continue;
        }
        lowered = source;
      }
      // `$n` has a value only in a SQL-standard function body and in PREPARE.
      // `EXPLAIN (GENERIC_PLAN)` plans its statement without values.
      const stray =
        use?.call === undefined &&
        !(statement._tag === "Explain" && statement.options?.genericPlan === true)
          ? strayParameter(examinedStatement(statement))
          : undefined;
      if (stray !== undefined) {
        report(
          statementIdentity(statement),
          "IncompatibleChange",
          `there is no parameter $${stray}`,
        );
        locate(before, position);
        continue;
      }
      // Where PostgreSQL refuses an aggregate or a window call (ADR 0057 Decision 2).
      const misplaced = callPlacementProblem(
        examinedStatement(statement),
        [...functions.values()].filter(isAggregate),
      );
      if (misplaced !== undefined) {
        report(statementIdentity(statement), "IncompatibleChange", misplaced);
        locate(before, position);
        continue;
      }
      if (statement._tag === "Explain") {
        // The flows read the state before the statement.
        const applied = onStatement?.(position, statement, replayState);
        explain(statement, position);
        applied?.();
        concluded?.();
        locate(before, position);
        continue;
      }
      const unexecutable =
        use?.call === undefined ? undefined : executeProblem(statement, position);
      if (unexecutable !== undefined) {
        report({ name: use!.name }, unexecutable.code, unexecutable.message);
        locate(before, position);
        continue;
      }
      // A setting replay accepts changes no object (ADR 0075 Decision 5.6).
      if (
        statement._tag === "SetSetting" ||
        statement._tag === "ResetSetting" ||
        statement._tag === "ResetAllSettings" ||
        statement._tag === "ShowSetting" ||
        statement._tag === "ShowAllSettings"
      ) {
        const refused = sessionSettingRefusal(statement);
        if (refused !== undefined) {
          report(statementIdentity(statement), refused.code, refused.message);
        } else if (checkSettingNames(statement, paths?.[position])) {
          onStatement?.(position, statement, replayState)?.();
        }
        locate(before, position);
        continue;
      }
      // The `set_config` calls of a data statement (ADR 0075 Decision 5.7).
      const { refusals, roles } = settingEffects(written);
      if (refusals.length > 0) {
        report(statementIdentity(statement), refusals[0]!.code, refusals[0]!.message);
        locate(before, position);
        continue;
      }
      if (!checkSettingNames(written, paths?.[position])) {
        locate(before, position);
        continue;
      }
      const defaultVerb = defaultIndexTablespace(statement);
      if (
        defaultVerb !== undefined &&
        ((statement._tag === "CreateTable" && statement.partitionBy !== undefined) ||
          ((statement._tag === "CreateIndex" || statement._tag === "AlterTable") &&
            tableOf({
              name: statement.table,
              ...(statement.schema === undefined ? {} : { schema: statement.schema }),
            })?.options[partitionByOption] !== undefined))
      ) {
        report(
          statementIdentity(statement),
          "IncompatibleChange",
          `${defaultVerb}: cannot specify default tablespace for partitioned relations`,
        );
        locate(before, position);
        continue;
      }
      // `default_tablespace = pg_global` is read for every permanent relation, which none accepts.
      if (
        creationSpace === systemGlobal &&
        ((statement._tag === "CreateView" &&
          statement.materialized !== true &&
          statement.temporary !== true) ||
          (statement._tag === "CreateSequence" && statement.persistence !== "TEMPORARY") ||
          statement._tag === "CreateForeignTable" ||
          statement._tag === "CreateCompositeType")
      ) {
        report(
          statementIdentity(statement),
          "IncompatibleChange",
          "only shared relations can be placed in pg_global tablespace",
        );
        locate(before, position);
        continue;
      }
      // A role switch of `set_config`: the role must exist, as for `SET ROLE`.
      if (statement._tag !== "SetRole" && statement._tag !== "SetSessionAuthorization") {
        for (const role of roles) {
          if (role._tag === "SetRole" || role._tag === "SetSessionAuthorization") {
            switchRole(role);
          }
        }
      }
      const onTemporary = temporaryTarget(temporaries, statement);
      if (onTemporary !== undefined) {
        report(
          { name: onTemporary.name, schema: temporarySchema },
          "UnsupportedTemporaryTable",
          `${onTemporary.verb} on temporary table ${temporarySchema}.${onTemporary.name} is not supported yet`,
        );
        locate(before, position);
        continue;
      }
      // A user mapping statement reads its role before its server (`foreigncmds.c`).
      const userMapping =
        statement._tag === "CreateUserMapping" ||
        statement._tag === "AlterUserMapping" ||
        statement._tag === "DropUserMapping";
      if (userMapping && !checkRoles(statement)) {
        locate(before, position);
        continue;
      }
      const applied = onStatement?.(position, lowered, replayState);
      // Only `DROP EXTENSION` drops a member (ADR 0061 Decision 13.7): the members are read before
      // the statement and checked after it.
      const memberView = {
        ...structure,
        collations,
        defaultPrivileges,
        extensions,
        externalExtensions,
        languages,
        namespaces,
      };
      const held =
        membersSeen && statement._tag !== "AlterExtensionMember"
          ? listMembers(memberView)
          : undefined;
      const undo = held === undefined ? undefined : saved(memberView);
      const owners = listed ? listOwners(comments, commentState()) : undefined;
      const existing = beforeCreation(defaultPrivileges, statement, commentState);
      // What a statement creates while a named role is current belongs to that role (H3).
      const creator =
        running?.current !== undefined && createsForCurrentRole(statement)
          ? {
              extensions: new Set(extensions.map((item) => item.name)),
              objects: ownedKeys(roleHolders()),
              role: running.current,
            }
          : undefined;
      // What `COPY … FREEZE` needs of this statement, which counts only in a transaction block.
      const inBlock = transactions[position]!.since !== undefined;
      const rewrites =
        inBlock && (statement._tag === "AlterTable" || statement._tag === "AlterTableMoveAll")
          ? structureCosts(statement, structure, temporaries)
          : undefined;
      const creating = inBlock ? creationCheck(statement) : undefined;
      switch (statement._tag) {
        case "CreateTemporaryTable":
          createTemporaryTable(statement);
          break;
        case "CreateTableAs":
          createTableAs(statement, position);
          break;
        case "Insert":
        case "LockTable":
        case "Merge":
        case "QueryStatement":
        case "Update":
        case "Delete":
        case "Truncate": {
          const reported = diagnostics.length;
          data(statement, position);
          // `EXPLAIN ANALYZE DECLARE` runs the query, then refuses the cursor's options.
          if (use?.declaration !== undefined && diagnostics.length === reported) {
            report(statementIdentity(statement), "IncompatibleChange", use.declaration);
          }
          break;
        }
        case "DeclareCursor":
          declare(statement, position);
          break;
        case "CopyFrom":
          copyFrom(statement, unqualified as CopyFrom, position, concluded);
          break;
        case "CopyTo":
          copyTo(statement, lowered as DataStatement, position);
          break;
        case "RefreshMaterializedView":
          refresh(statement, position);
          break;
        case "Prepare":
          {
            const reported = diagnostics.length;
            prepared(statement, position);
            // PostgreSQL analyses the statement before it finds the name taken.
            const taken = use?.refusal;
            if (taken !== undefined && diagnostics.length === reported) {
              report(statementIdentity(statement), taken.code, taken.message);
            }
          }
          break;
        case "SetConstraints":
          setConstraints(statement, paths?.[position]);
          break;
        case "SequencePositionCopy":
          copyPosition(statement, position);
          break;
        case "CommentOn":
          // A signature type that does not resolve is reported above.
          if (!extended.problems.length && !problems.length) {
            commentOn(statement);
          }
          break;
        case "SecurityLabel":
          if (!extended.problems.length && !problems.length) {
            securityLabel(statement);
          }
          break;
        case "AlterFunction":
        case "AlterFunctionDependsOn":
        case "AlterFunctionOwner":
        case "AlterFunctionRename":
        case "AlterFunctionSetSchema":
          // A signature type that does not resolve is reported above.
          if (!extended.problems.length && !problems.length) {
            alterFunction(statement);
          }
          break;
        case "DropFunction":
          if (!extended.problems.length && !problems.length) {
            dropFunction(statement);
          }
          break;
        case "DropSequence":
          dropSequence(statement);
          break;
        case "DropSchema":
          dropSchema(statement, position);
          break;
        case "AlterSchemaOwner":
        case "AlterSchemaRename":
          alterSchema(statement);
          break;
        case "AlterExtensionMember":
        case "AlterExtensionSetSchema":
        case "AlterExtensionUpdate":
        case "DropExtension":
          changeExtension(statement, position);
          break;
        case "AlterTypeAddValue":
          alterType(statement);
          break;
        case "AlterTypeAttributes":
        case "AlterTypeOwner":
        case "AlterTypeRename":
        case "AlterTypeRenameAttribute":
        case "AlterTypeRenameValue":
        case "AlterTypeSet":
        case "AlterTypeSetSchema":
        case "DropType":
          changeType(statement, before);
          break;
        case "CreateEnumType":
          createEnumType(statement);
          break;
        case "CreateBaseType":
        case "CreateCompositeType":
        case "CreateRangeType":
        case "CreateShellType":
          createType(statement);
          break;
        case "DeclareExternalType":
          declareExternalType(statement, isDiscarded(transactions[position]!));
          break;
        case "AlterSequenceOwner":
        case "AlterSequenceOptions":
        case "AlterSequenceRename":
        case "AlterSequenceSetPersistence":
        case "AlterSequenceSetSchema":
          alterSequence(statement);
          break;
        case "AlterTable":
          alterTable(statement, before);
          break;
        case "AlterTableMoveAll":
          moveAllTables(statement);
          break;
        case "AlterIndex":
        case "AlterIndexAttach":
        case "AlterIndexDependsOn":
        case "AlterIndexRename":
          alterIndexStatement(statement);
          break;
        case "AlterIndexMoveAll":
          moveAllIndexes(structure, statement);
          break;
        case "AlterTriggerDependsOn":
        case "AlterTriggerRename":
          alterTrigger(statement);
          break;
        case "DropTable":
          dropAnyTable(statement);
          break;
        case "DropForeignTable":
          dropTable(statement);
          break;
        case "CreateForeignTable":
          createForeignTable(statement);
          break;
        case "ImportForeignSchema":
          importForeignSchema(statement);
          break;
        case "DropIndex":
        case "DropTrigger":
        case "DropView":
          dropObject(statement);
          break;
        case "AlterView":
          alterView(statement);
          break;
        case "AlterMaterializedView":
          alterMaterializedView(statement);
          break;
        case "AlterMaterializedViewDependsOn":
          dependMaterializedView(statement);
          break;
        case "AlterMaterializedViewMoveAll":
          moveAllMaterializedViews(statement);
          break;
        case "CreateSchema":
          createSchema(statement);
          break;
        case "CreateExtension":
          createExtension(statement);
          break;
        case "DeclareExternalExtension":
          externalExtensions.push(declaredExtension(statement));
          seed.shadowExtension(statement.name);
          break;
        case "CreateAggregate":
          createAggregate(statement, position);
          break;
        case "CreateFunction":
          createFunction(statement, position);
          break;
        case "CreateSequence":
          createSequence(statement);
          break;
        case "CreateTable":
          createTable(statement);
          break;
        case "CreateIndex":
          createIndex(statement);
          break;
        case "CreateTrigger":
          createTrigger(statement);
          break;
        case "CreatePolicy":
          createPolicy(statement);
          break;
        case "AlterPolicyChange":
        case "AlterPolicyRename":
          alterPolicy(statement);
          break;
        case "DropPolicy":
          dropPolicy(statement);
          break;
        case "CreatePublication":
          createPublication(statement);
          break;
        case "AlterPublicationObjects":
        case "AlterPublicationOwner":
        case "AlterPublicationParameters":
        case "AlterPublicationRename":
          alterPublication(statement);
          break;
        case "DropPublication":
          dropPublication(statement);
          break;
        case "CreateSubscription":
          createSubscription(statement);
          break;
        case "AlterSubscriptionConnection":
        case "AlterSubscriptionOwner":
        case "AlterSubscriptionParameters":
        case "AlterSubscriptionPublications":
        case "AlterSubscriptionRefresh":
        case "AlterSubscriptionRename":
        case "AlterSubscriptionSkip":
        case "AlterSubscriptionState":
          alterSubscription(statement);
          break;
        case "DropSubscription":
          dropSubscription(statement);
          break;
        case "CreateStatistics":
          createStatistics(statement);
          break;
        case "AlterStatisticsOwner":
        case "AlterStatisticsRename":
        case "AlterStatisticsSetSchema":
        case "AlterStatisticsSetTarget":
          alterStatistics(statement);
          break;
        case "DropStatistics":
          dropStatistics(statement);
          break;
        case "CreateRule":
          createRule(statement);
          break;
        case "AlterRuleRename":
          alterRule(statement);
          break;
        case "DropRule":
          dropRule(statement);
          break;
        case "CreateEventTrigger":
          createEventTrigger(statement);
          break;
        case "AlterEventTriggerOwner":
        case "AlterEventTriggerRename":
        case "AlterEventTriggerState":
          alterEventTrigger(statement);
          break;
        case "DropEventTrigger":
          dropEventTrigger(statement);
          break;
        case "CreateAccessMethod":
          createAccessMethod(statement);
          break;
        case "CreateConversion":
          createConversion(statement);
          break;
        case "AlterConversionOwner":
        case "AlterConversionRename":
        case "AlterConversionSetSchema":
          alterConversion(statement);
          break;
        case "DropConversion":
          dropConversion(statement);
          break;
        case "CreateTextSearchParser":
        case "CreateTextSearchTemplate":
          createTextSearchFunctions(statement);
          break;
        case "CreateTextSearchConfiguration":
          createConfiguration(statement);
          break;
        case "AlterTextSearchMapping":
          alterMapping(statement);
          break;
        case "CreateTextSearchDictionary":
          createDictionary(statement);
          break;
        case "AlterTextSearchDictionary":
        case "AlterTextSearchOwner":
        case "AlterTextSearchRename":
        case "AlterTextSearchSetSchema":
          alterTextSearch(statement);
          break;
        case "DropTextSearch":
          dropTextSearch(statement);
          break;
        case "CreateOperator":
          createOperator(statement);
          break;
        case "AlterOperatorOwner":
        case "AlterOperatorSet":
        case "AlterOperatorSetSchema":
          alterOperator(statement);
          break;
        case "DropOperator":
          dropOperator(statement);
          break;
        case "CreateOperatorFamily":
          createFamilyStatement(statement);
          break;
        case "CreateOperatorClass":
          createClassStatement(statement);
          break;
        case "AlterOperatorClassOwner":
        case "AlterOperatorClassRename":
        case "AlterOperatorClassSetSchema":
        case "AlterOperatorFamilyAdd":
        case "AlterOperatorFamilyDrop":
        case "AlterOperatorFamilyOwner":
        case "AlterOperatorFamilyRename":
        case "AlterOperatorFamilySetSchema":
          alterClassStatement(statement);
          break;
        case "DropOperatorClass":
        case "DropOperatorFamily":
          dropClassStatement(statement);
          break;
        case "CreateCast":
          createCastStatement(statement);
          break;
        case "DropCast":
          dropCastStatement(statement);
          break;
        case "CreateTransform":
          createTransform(statement);
          break;
        case "DropTransform":
          dropTransform(statement);
          break;
        case "DropAccessMethod":
          dropAccessMethod(statement);
          break;
        case "CreateLanguage":
          createLanguage(statement);
          break;
        case "AlterLanguageOwner":
        case "AlterLanguageRename":
          alterLanguage(statement);
          break;
        case "DropLanguage":
          dropLanguage(statement);
          break;
        case "CreateForeignDataWrapper":
          createWrapper(statement);
          break;
        case "AlterForeignDataWrapper":
        case "AlterForeignDataWrapperOwner":
        case "AlterForeignDataWrapperRename":
          alterWrapper(statement);
          break;
        case "DropForeignDataWrapper":
          dropWrappers(statement);
          break;
        case "CreateServer":
          createForeignServer(statement);
          break;
        case "AlterServer":
        case "AlterServerOwner":
        case "AlterServerRename":
          alterForeignServer(statement);
          break;
        case "DropServer":
          dropServers(statement);
          break;
        case "CreateUserMapping":
          createUserMapping(statement);
          break;
        case "AlterUserMapping":
          alterUserMapping(statement);
          break;
        case "DropUserMapping":
          dropUserMapping(statement);
          break;
        case "CreateRole":
          clusterStatement(statement, createRole);
          break;
        case "AlterRole":
          clusterStatement(statement, alterRole);
          break;
        case "AlterRoleRename":
          clusterStatement(statement, renameRole);
          break;
        case "DropRole":
          clusterStatement(statement, dropRole);
          break;
        case "AlterGroupMembers":
          clusterStatement(statement, alterGroupMembers);
          break;
        case "GrantRole":
        case "RevokeRole":
          clusterStatement(statement, changeRoleMembership);
          break;
        case "AlterRoleSetting":
          clusterStatement(statement, alterRoleSetting);
          break;
        case "CreateDatabase":
          clusterStatement(statement, createDatabase);
          break;
        case "AlterDatabase":
          clusterStatement(statement, alterDatabase);
          break;
        case "AlterDatabaseOwner":
          clusterStatement(statement, alterDatabaseOwner);
          break;
        case "AlterDatabaseRefreshCollationVersion":
          clusterStatement(statement, refreshDatabaseCollationVersion);
          break;
        case "AlterDatabaseRename":
          clusterStatement(statement, renameDatabase);
          break;
        case "AlterDatabaseSetting":
          clusterStatement(statement, alterDatabaseSetting);
          break;
        case "AlterDatabaseTablespace":
          // As written: a renamed `pg_default` is looked up under its new name.
          clusterStatement(asWritten as typeof statement, alterDatabaseTablespace);
          break;
        case "DropDatabase":
          clusterStatement(statement, dropDatabase);
          break;
        case "CreateTablespace":
          clusterStatement(statement, createTablespace);
          break;
        case "AlterTablespaceOptions":
          clusterStatement(statement, alterTablespaceOptions);
          break;
        case "AlterTablespaceOwner":
          clusterStatement(statement, alterTablespaceOwner);
          break;
        case "AlterTablespaceRename":
          clusterStatement(statement, renameTablespace);
          break;
        case "DropTablespace":
          clusterStatement(statement, dropTablespace);
          break;
        case "AlterSystem":
          clusterStatement(statement, alterSystem);
          break;
        case "GrantPrivileges":
        case "RevokePrivileges":
          if (isClusterPrivileges(statement)) {
            clusterStatement(statement, changePrivileges);
          } else if (statement.target.kind === "LARGE OBJECT") {
            largeObject(statement, privilegeVerb(statement));
          } else if (
            isObjectPrivileges(statement) &&
            // A signature type that does not resolve is reported above.
            !extended.problems.length &&
            !problems.length
          ) {
            objectPrivileges(statement);
          }
          break;
        case "AlterDefaultPrivileges": {
          const refusal = changeDefaultPrivileges(
            {
              entries: defaultPrivileges,
              state: commentState(),
              useRole: (name) => uses.role(name),
            },
            statement,
          );
          if (refusal !== undefined) {
            report(statementIdentity(statement), refusal.code, refusal.message);
          }
          break;
        }
        case "AlterLargeObject":
          largeObject(statement, `ALTER LARGE OBJECT ${statement.oid}`);
          break;
        case "ReassignOwned":
          clusterStatement(statement, (context, reassign) =>
            reassignOwned({ ...context, followTableOwner }, reassign),
          );
          break;
        case "DropOwned": {
          const keys = keysBefore();
          const refusal = dropOwned(
            {
              ...ownedDrop(),
              commentState,
              externals: [...externalRoles, ...declaredRoles],
              use: (name) => uses.role(name),
            },
            statement,
          );
          if (refusal !== undefined) {
            refused(
              statementIdentity(statement),
              `DROP OWNED BY ${statement.roles.join(", ")}`,
              refusal,
            );
          } else {
            forgetDropped(keys, position);
          }
          break;
        }
        case "SetRole":
        case "SetSessionAuthorization":
          switchRole(statement);
          break;
        // Restores the migration role, which `applyRoleSwitches` read from the statements.
        case "ResetRole":
        case "ResetSessionAuthorization":
          break;
        case "CreateView":
          createView(statement);
          break;
        case "DeclareExternalFunction":
          declareExternalFunction(statement);
          break;
        case "DeclareExternalPublication":
          declareExternalPublication(statement);
          break;
        case "DeclareExternalRole":
        case "DeclareExternalDatabase":
        case "DeclareExternalTablespace":
          declareExternalCluster(statement);
          break;
        case "DeclareExternalForeignDataWrapper":
        case "DeclareExternalServer":
          declareExternalForeignData(statement);
          break;
        case "DeclareExternalTable":
          declareExternalTable(statement, isDiscarded(transactions[position]!));
          break;
        case "AlterCollationOwner":
        case "AlterCollationRefreshVersion":
        case "AlterCollationRename":
        case "AlterCollationSetSchema":
          alterCollation(statement);
          break;
        case "CreateCollation":
        case "CreateCollationFrom":
          createCollation(statement);
          break;
        case "CreateDomain":
          createDomain(statement);
          break;
        case "AlterDomainAddConstraint":
        case "AlterDomainDropConstraint":
        case "AlterDomainDropDefault":
        case "AlterDomainDropNotNull":
        case "AlterDomainOwner":
        case "AlterDomainRename":
        case "AlterDomainRenameConstraint":
        case "AlterDomainSetDefault":
        case "AlterDomainSetNotNull":
        case "AlterDomainSetSchema":
        case "AlterDomainValidateConstraint":
          alterDomain(statement);
          break;
        case "DropDomain":
          dropDomain(statement);
          break;
        case "DropCollation":
          dropCollation(statement);
          break;
      }
      if (
        statement._tag === "CreateForeignTable" ||
        statement._tag === "CreateTable" ||
        statement._tag === "CreateTableAs" ||
        statement._tag === "CreateView"
      ) {
        const key = tableKey(statementIdentity(statement));
        if (!origin.has(key)) {
          origin.set(key, position);
        }
        // A relation with a row type completes a shell type of its name (PostgreSQL 18, checked
        // natively): the row type is that type, so the shell is no object of its own.
        if (types.get(key)?.kind === "shell" && (relations.has(key) || views.has(key))) {
          types.delete(key);
        }
      }
      creating?.(position);
      // The steps of a type change are not known here: every `ALTER COLUMN … TYPE` is a rewrite.
      for (const item of diagnostics.length === before ? (rewrites?.([]) ?? []) : []) {
        if (item._tag === "Rewrite") {
          gaveStorage(storageId(item.table), position);
        }
      }
      if (
        statement._tag === "CreateForeignTable" ||
        statement._tag === "CreateTable" ||
        statement._tag === "AlterTable" ||
        statement._tag === "AlterTableMoveAll" ||
        statement._tag === "DropForeignTable" ||
        statement._tag === "DropOwned" ||
        statement._tag === "DropTable" ||
        statement._tag === "DropTrigger"
      ) {
        // What partitions and referenced partitions get from foreign keys and triggers follows the
        // statement (ADR 0056 Decision 5.8).
        reconcileForeignKeys(structure, adopting);
        pruneTriggerClones(structure);
        adopting.clear();
      }
      const lost = held === undefined ? undefined : lostMembers(held, memberView, statement);
      if (lost?.refusal !== undefined) {
        undo?.();
        report(statementIdentity(statement), lost.refusal.code, lost.refusal.reason);
      } else if (lost !== undefined && lost.extensions.length > 0) {
        // A cascade that reached a member drops its extension with the other members (Decision 13.7).
        const keys = keysBefore();
        const refusal = dropExtensions(memberView, {
          cascade: true,
          ...schemaDropper(memberView, (identity) => collationUsers(identity, declaredSchema())),
          ifExists: false,
          names: lost.extensions,
        });
        if (refusal !== undefined) {
          undo?.();
          refused(
            statementIdentity(statement),
            `${statement._tag}: the cascade reaches a member of extension ${lost.extensions.join(", ")}`,
            refusal,
          );
        } else {
          lost.extensions.forEach((name) => forgetExtension(name, position));
          forgetDropped(keys, position);
        }
      }
      if (attached) {
        pruneGoneAttachments();
      }
      if (creator !== undefined) {
        ownCreated(roleHolders(), creator.objects, creator.role);
        for (const { name } of extensions) {
          if (!creator.extensions.has(name)) {
            cluster.extensionOwners.set(name, creator.role);
          }
        }
      }
      for (const name of cluster.extensionOwners.keys()) {
        if (!extensions.some((item) => item.name === name)) {
          cluster.extensionOwners.delete(name);
        }
      }
      if (owners !== undefined) {
        followOwners(comments, commentState(), owners);
      }
      if (
        existing !== undefined &&
        applyAtCreation(comments, defaultPrivileges, commentState(), existing)
      ) {
        attached = true;
        listed = true;
      }
      // PostgreSQL looks the object up first, so a statement already refused is not checked.
      if (diagnostics.length === before && !userMapping && checkTablespaces(asWritten)) {
        checkRoles(statement);
      }
      concluded?.();
      applied?.();
      locate(before, position);
    }
    const copy = (): ReplayCopy => ({
      ...containers(),
      cursorScans,
      dataFacts,
      diagnostics,
      preparedFacts,
      removedExtensions: [...scannedExtensions.keys()].filter(
        (name) => !declaredExtensions.has(name),
      ),
    });
    const finish = (): Effect.Effect<DatabaseSchema, SchemaDiffError> => {
      seed.sync();
      // Requirements resolve against every declared extension, managed or external.
      for (const problem of requirementProblems([...extensions, ...externalExtensions])) {
        // A seeded external causes no diagnostic by existing.
        if (!seed.isSeeded(problem.extension)) {
          report(extensionIdentity(problem.extension), problem.code, problem.message);
        }
      }
      /**
       * Foreign key targets and view relations resolve against the whole document, in any order
       * (ADR 0024 Decision 3). Of the column references inside view queries, only those PostgreSQL
       * refuses with a reason are checked: `FOR … OF` and the FROM scopes (ADR 0054 Decision 3.2).
       */
      const resolveReferences = () => {
        const targets = new Map(
          [...externalTables, ...relations.values()].map((table) => [
            tableKey(table.identity),
            table,
          ]),
        );
        for (const table of relations.values()) {
          const label = `Table ${table.identity.schema}.${table.name}`;
          for (const {
            column,
            onDelete,
            onUpdate,
            period,
            referenced,
            target,
          } of foreignKeyReferences(table)) {
            const name = `${target.schema}.${target.name}`;
            const found = targets.get(tableKey(target));
            if (
              found !== undefined &&
              table.options?.[unloggedOption] !== true &&
              relations.get(tableKey(target))?.options?.[unloggedOption] === true
            ) {
              report(
                table.identity,
                "IncompatibleChange",
                `${label} references unlogged table ${name}: constraints on permanent tables may reference only permanent tables`,
                column,
                { table: target },
              );
            }
            if (found === undefined) {
              report(
                table.identity,
                "UndeclaredTable",
                `${label} references ${name}, which no CREATE TABLE or DECLARE EXTERNAL TABLE declares`,
                column,
                { table: target },
              );
              continue;
            }
            let absent = false;
            for (const item of referenced) {
              if (!(found.columns ?? []).some((candidate) => candidate.name === item)) {
                absent = true;
                report(
                  table.identity,
                  "UndeclaredColumn",
                  `${label} references column ${item} of ${name}, which the table does not declare`,
                  column,
                  { column: item, table: target },
                );
              }
            }
            // The `PERIOD` rules of PostgreSQL 18: a key WITHOUT OVERLAPS is referenced with PERIOD only.
            const periodProblem = absent
              ? undefined
              : (periodReferenceProblem(
                  found,
                  target.name,
                  referenced,
                  period === true,
                  primaryKeyColumns(found) !== undefined,
                ) ?? (period === true ? periodActionProblem(onDelete, onUpdate) : undefined));
            if (periodProblem !== undefined) {
              report(
                table.identity,
                periodProblem.code,
                `${label}: ${periodProblem.message}`,
                column,
                { table: target },
              );
            }
          }
        }
        const documentColumns = columnsOf(structure);
        const isView = (schema: string, name: string) => {
          const found = views.get(tableKey({ name, schema }));
          return found !== undefined && !isMaterialized(found);
        };
        for (const view of views.values()) {
          for (const { code, column, reason } of unresolvedNames(
            view.query,
            () => true,
            documentColumns,
            { isView },
          )) {
            if (reason !== undefined) {
              report(
                view.identity,
                code,
                `View ${view.identity.schema}.${view.name}: ${reason}`,
                column,
              );
            }
          }
          for (const relation of queryRelations(view.query)) {
            const key = tableKey(relation);
            if (!targets.has(key) && !views.has(key) && !sequences.has(key)) {
              report(
                view.identity,
                "UndeclaredTable",
                `View ${view.identity.schema}.${view.name} reads ${relation.schema}.${relation.name}, which no CREATE TABLE, CREATE VIEW, CREATE SEQUENCE or DECLARE EXTERNAL TABLE declares`,
                undefined,
                { table: relation },
              );
            }
          }
        }
      };
      explainUnresolvedComments();
      resolveReferences();
      checkConstraintTriggers();
      const external = new Set(
        externalTables
          .filter((table) => !seed.isSeeded(table))
          .map((table) => tableKey(table.identity)),
      );
      /** What holds the name of a row type among the tables, views and external tables. */
      const rowTypeHolder = (key: string): string | undefined =>
        relations.has(key)
          ? "a table"
          : views.has(key)
            ? isMaterialized(views.get(key)!)
              ? "a materialized view"
              : "a view"
            : external.has(key)
              ? "an external table"
              : undefined;
      enumCollisions(
        [...enums.values(), ...externalEnums.filter((item) => !seed.isSeeded(item))],
        rowTypeHolder,
        [...extensions, ...externalExtensions],
      ).forEach(reportEnum);
      rangeCollisions([...types.values()], rowTypeHolder).forEach(reportEnum);
      domainCollisions([...domains.values()], (key) =>
        sequences.has(key) ? "a sequence" : indexes.has(key) ? "an index" : rowTypeHolder(key),
      ).forEach(reportEnum);
      typeCollisions([...types.values()], (key) =>
        sequences.has(key) ? "a sequence" : indexes.has(key) ? "an index" : rowTypeHolder(key),
      ).forEach(reportEnum);
      // Casts keep their type names while the statements are read; the model holds enum values.
      const declarations = declaredSchema();
      const database = modelUserTypes<DatabaseSchema>(
        foldDefaultPrivileges(
          foldPrivileges(
            foldSecurityLabels(applyComments(declarations, comments), comments),
            comments,
          ),
          defaultPrivileges,
        ),
      );
      for (const { column, identity, message } of unknownEnumValues(database)) {
        report(identity, "UnknownEnumValue", message, column);
      }
      // Undeclared namespaces are reported above, in statement order.
      diagnostics.push(
        ...validateDatabase(database, side).filter((item) => item.code !== "UndeclaredNamespace"),
      );
      const located = diagnostics.map((item) => {
        const at = item.statement === undefined ? origin.get(tableKey(item.table)) : undefined;
        return at === undefined ? item : { ...item, ...statementLocation(statements, at) };
      });
      const told = options.onDataStatement;
      const tell = Effect.forEach(
        told === undefined ? [] : dataFacts,
        ({ facts, position, statement }) =>
          Effect.gen(function* () {
            const print = yield* grammar.statement.encode(statement);
            const run = copiedStatement(statement);
            const where = "where" in run ? run.where : undefined;
            told?.({
              ...facts,
              ...statementLocation(statements, position),
              print,
              ...(where === undefined
                ? {}
                : { condition: yield* grammar.expression.encode(where) }),
            });
          }).pipe(
            Effect.mapError(
              ({ message }) =>
                new SchemaDiffError({
                  diagnostics: [
                    ...located,
                    {
                      code: "UnwritableStatement",
                      message,
                      side,
                      table: statementIdentity(statement),
                      ...statementLocation(statements, position),
                    },
                  ],
                }),
            ),
          ),
        { discard: true },
      );
      return Effect.andThen(
        tell,
        located.length
          ? Effect.fail(new SchemaDiffError({ diagnostics: located }))
          : Effect.sync(() => {
              uses.report();
              return database;
            }),
      );
    };
    return Effect.succeed({ copy, finish, reported: diagnostics.length });
  });

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const byTable = (left: DatabaseTable, right: DatabaseTable): number =>
  compareCodePoints(tableKey(left.identity), tableKey(right.identity));

const bySequence = (left: DatabaseSequence, right: DatabaseSequence): number =>
  compareCodePoints(tableKey(left.identity), tableKey(right.identity));

const byFunction = (left: DatabaseFunction, right: DatabaseFunction): number =>
  compareCodePoints(functionKey(left), functionKey(right));

const byEventTrigger = (left: DatabaseEventTrigger, right: DatabaseEventTrigger): number =>
  compareCodePoints(left.name, right.name);

const byAccessMethod = (left: DatabaseAccessMethod, right: DatabaseAccessMethod): number =>
  compareCodePoints(left.name, right.name);

const byTransform = (left: DatabaseTransform, right: DatabaseTransform): number =>
  compareCodePoints(transformText(left), transformText(right));

const byLanguage = (left: DatabaseLanguage, right: DatabaseLanguage): number =>
  compareCodePoints(left.name, right.name);

const byTrigger = (left: DatabaseTrigger, right: DatabaseTrigger): number =>
  compareCodePoints(triggerKey(left), triggerKey(right));

/**
 * Whether two models are equal, with namespaces compared as a set and tables in order. An empty
 * index list is the same as none.
 */
const sameModel = (model: DatabaseSchema, restored: DatabaseSchema): boolean => {
  // ADR 0020: an absent view options map and `{}` are the same value.
  const comparableView = ({ columnComments, options, ...view }: DatabaseView) =>
    ({
      ...view,
      ...(options === undefined || Object.keys(options).length === 0 ? {} : { options }),
      // ADR 0029: absent column comments and `{}` are the same value.
      ...(columnComments === undefined || Object.keys(columnComments).length === 0
        ? {}
        : { columnComments }),
    }) as unknown as SchemaValue;
  // ADR 0020: an absent index options map and `{}` are the same value.
  const comparable = (table: DatabaseTable) => {
    const { constraints, indexes, ...kept } = table;
    // The clones of a partition come after its own constraints in the order of the statements that
    // made them, which text cannot give back (ADR 0056 Decision 5.11).
    const rest = {
      ...kept,
      constraints:
        partitionLinkOf(table) === undefined
          ? constraints
          : constraints.toSorted((left, right) =>
              compareCodePoints(JSON.stringify(left), JSON.stringify(right)),
            ),
    };
    // In a partition tree the write-back builds the indexes of the partitions in its own order
    // (ADR 0056 Decision 6.6); the order of a table's indexes is not a property of PostgreSQL's.
    const ordered =
      indexes !== undefined && (isPartitioned(table) || partitionLinkOf(table) !== undefined)
        ? indexes.toSorted((left, right) => compareCodePoints(left.name, right.name))
        : indexes;
    return (ordered?.length
      ? {
          ...rest,
          indexes: ordered.map(({ options, ...index }) =>
            options === undefined || Object.keys(options).length === 0
              ? index
              : { ...index, options },
          ),
        }
      : rest) as unknown as SchemaValue;
  };
  const before = model.namespaces ?? [];
  const after = restored.namespaces ?? [];
  const externals = orderExternals(model.externals);
  const restoredExternals = orderExternals(restored.externals);
  // Extensions are written by requirement and name.
  const extensionsOf = (list: readonly DatabaseExtension[] | undefined) =>
    orderExtensions(list ?? []) as unknown as SchemaValue;
  // Enums and types are written by key.
  const enumsOf = (database: DatabaseSchema) =>
    orderEnums(database.enums ?? []) as unknown as SchemaValue;
  const typesOf = (database: DatabaseSchema) =>
    orderTypes(database.types ?? []) as unknown as SchemaValue;
  const collationsOf = (database: DatabaseSchema) =>
    orderCollations(database.collations ?? []) as unknown as SchemaValue;
  const domainsOf = (database: DatabaseSchema) =>
    orderDomains(database.domains ?? []) as unknown as SchemaValue;
  return (
    schemaValueEqual(domainsOf(model), domainsOf(restored)) &&
    schemaValueEqual(collationsOf(model), collationsOf(restored)) &&
    schemaValueEqual(enumsOf(model), enumsOf(restored)) &&
    schemaValueEqual(typesOf(model), typesOf(restored)) &&
    schemaValueEqual(
      externals.enums as unknown as SchemaValue,
      restoredExternals.enums as unknown as SchemaValue,
    ) &&
    schemaValueEqual(extensionsOf(model.extensions), extensionsOf(restored.extensions)) &&
    schemaValueEqual(
      extensionsOf(model.externals?.extensions),
      extensionsOf(restored.externals?.extensions),
    ) &&
    // Externals are written in key order, the primary key first (ADR 0024 Decision 2).
    schemaValueEqual(
      externals.functions as unknown as SchemaValue,
      restoredExternals.functions as unknown as SchemaValue,
    ) &&
    schemaValueEqual(externals.tables.map(comparable), restoredExternals.tables.map(comparable)) &&
    before.length === after.length &&
    before.every((namespace) =>
      after.some((other) =>
        schemaValueEqual(namespace as unknown as SchemaValue, other as unknown as SchemaValue),
      ),
    ) &&
    // A serial column's sequence is declared with its table, so the order can differ.
    schemaValueEqual(
      [...(model.sequences ?? [])].sort(bySequence) as unknown as SchemaValue,
      [...(restored.sequences ?? [])].sort(bySequence) as unknown as SchemaValue,
    ) &&
    // Functions are written after the functions their argument defaults call.
    schemaValueEqual(
      [...(model.functions ?? [])].sort(byFunction) as unknown as SchemaValue,
      // The type of a `RETURN` body is derived by the replay: a model that does not carry it (a
      // restored catalog definition) is equal to the one that does.
      [...(restored.functions ?? [])].sort(byFunction).map((fn, at) => {
        const { returnBodyType: _type, ...rest } = fn.definition;
        const given = [...(model.functions ?? [])].sort(byFunction)[at];
        return given === undefined ||
          given.definition["returnBody"] === undefined ||
          given.definition["returnBodyType"] !== undefined
          ? fn
          : { ...fn, definition: rest };
      }) as unknown as SchemaValue,
    ) &&
    // A child is written after its parents, so the order of tables can differ.
    schemaValueEqual(
      [...model.tables].sort(byTable).map(comparable),
      [...restored.tables].sort(byTable).map(comparable),
    ) &&
    // Event triggers are written by name.
    schemaValueEqual(
      [...(model.eventTriggers ?? [])].sort(byEventTrigger) as unknown as SchemaValue,
      [...(restored.eventTriggers ?? [])].sort(byEventTrigger) as unknown as SchemaValue,
    ) &&
    // Publications are written by name.
    schemaValueEqual(
      [...(model.publications ?? [])].sort(byPublication) as unknown as SchemaValue,
      [...(restored.publications ?? [])].sort(byPublication) as unknown as SchemaValue,
    ) &&
    // Subscriptions are written by name.
    schemaValueEqual(
      [...(model.subscriptions ?? [])].sort(bySubscription) as unknown as SchemaValue,
      [...(restored.subscriptions ?? [])].sort(bySubscription) as unknown as SchemaValue,
    ) &&
    // Access methods are written by name.
    schemaValueEqual(
      [...(model.accessMethods ?? [])].sort(byAccessMethod) as unknown as SchemaValue,
      [...(restored.accessMethods ?? [])].sort(byAccessMethod) as unknown as SchemaValue,
    ) &&
    // Conversions are written by schema and name.
    schemaValueEqual(
      orderConversions(model.conversions ?? []) as unknown as SchemaValue,
      orderConversions(restored.conversions ?? []) as unknown as SchemaValue,
    ) &&
    // Text search objects are written by kind, schema and name.
    schemaValueEqual(
      orderTextSearch(model.textSearch ?? []) as unknown as SchemaValue,
      orderTextSearch(restored.textSearch ?? []) as unknown as SchemaValue,
    ) &&
    // Access lists are written by target, the columns last.
    schemaValueEqual(
      orderPrivileges(model.privileges ?? []) as unknown as SchemaValue,
      orderPrivileges(restored.privileges ?? []) as unknown as SchemaValue,
    ) &&
    // Default privileges are written by role, schema and kind.
    schemaValueEqual(
      orderDefaultPrivileges(model.defaultPrivileges ?? []) as unknown as SchemaValue,
      orderDefaultPrivileges(restored.defaultPrivileges ?? []) as unknown as SchemaValue,
    ) &&
    // Wrappers and servers are written by kind and name.
    schemaValueEqual(
      orderForeignData(model.foreignData ?? []) as unknown as SchemaValue,
      orderForeignData(restored.foreignData ?? []) as unknown as SchemaValue,
    ) &&
    // Operators are written by schema, name and operand types; a shell no full operator names is refused.
    schemaValueEqual(
      orderOperators(model.operators ?? []) as unknown as SchemaValue,
      orderOperators(restored.operators ?? []) as unknown as SchemaValue,
    ) &&
    // Operator families are written by schema, name and method, their classes inside; the members
    // a class does not own are the family's whichever statement writes them.
    schemaValueEqual(
      canonicalMembers(
        orderOperatorFamilies(model.operatorFamilies ?? []),
        new Map((model.accessMethods ?? []).map((item) => [item.name, item])),
      ) as unknown as SchemaValue,
      canonicalMembers(
        orderOperatorFamilies(restored.operatorFamilies ?? []),
        new Map((restored.accessMethods ?? []).map((item) => [item.name, item])),
      ) as unknown as SchemaValue,
    ) &&
    // Casts are written by source and target.
    schemaValueEqual(
      orderCasts(model.casts ?? []) as unknown as SchemaValue,
      orderCasts(restored.casts ?? []) as unknown as SchemaValue,
    ) &&
    // Transforms are written by type and language.
    schemaValueEqual(
      [...(model.transforms ?? [])].sort(byTransform) as unknown as SchemaValue,
      [...(restored.transforms ?? [])].sort(byTransform) as unknown as SchemaValue,
    ) &&
    // Languages are written by name.
    schemaValueEqual(
      [...(model.languages ?? [])].sort(byLanguage) as unknown as SchemaValue,
      [...(restored.languages ?? [])].sort(byLanguage) as unknown as SchemaValue,
    ) &&
    // Triggers are written by target and name.
    schemaValueEqual(
      [...(model.triggers ?? [])].sort(byTrigger) as unknown as SchemaValue,
      [...(restored.triggers ?? [])].sort(byTrigger) as unknown as SchemaValue,
    ) &&
    // Policies are written by table and name.
    schemaValueEqual(
      [...(model.policies ?? [])].sort(byPolicy) as unknown as SchemaValue,
      [...(restored.policies ?? [])].sort(byPolicy) as unknown as SchemaValue,
    ) &&
    // Statistics are written by schema and name.
    schemaValueEqual(
      [...(model.statistics ?? [])].sort(byStatistics) as unknown as SchemaValue,
      [...(restored.statistics ?? [])].sort(byStatistics) as unknown as SchemaValue,
    ) &&
    // Rules are written by target and name.
    schemaValueEqual(
      [...(model.rules ?? [])].sort(byRule) as unknown as SchemaValue,
      [...(restored.rules ?? [])].sort(byRule) as unknown as SchemaValue,
    ) &&
    schemaValueEqual(
      (model.views ?? []).map(comparableView),
      (restored.views ?? []).map(comparableView),
    )
  );
};

const schemaDocument = document(schema, trivia);

/**
 * Writes a model back as PostgreSQL statements, including a JSON-restored one: `CREATE SCHEMA`
 * for every namespace that is not predefined, then the extensions, the enum types by key, the
 * external declarations (extensions, then types), the sequences and the functions, then every table
 * with a qualified name, each
 * followed by its indexes, then every view with a qualified name, then the triggers in pg_dump's
 * shape, by target and name. A `COMMENT ON` follows the declaration of its object; one on
 * `public` comes first. Values the subset cannot write
 * (catalogs, unknown options, constraint kinds, index terms and query nodes, undeclared
 * namespaces, unqualified FROM references) fail with `EncodeError`, as does any model
 * that does not read back as itself; an invalid model fails with the `SchemaDiffError` of
 * `validateDatabase`. The default comments of `public` and of extensions are not written.
 */
export const fromDatabaseSchema = (
  input: DatabaseSchema,
): Effect.Effect<readonly Statement[], EncodeError | SchemaDiffError> =>
  Effect.gen(function* () {
    const model = withoutDefaultComments(input);
    if (!Array.isArray(model.namespaces)) {
      return yield* refuse("A PostgreSQL database model declares its namespaces");
    }
    const virtualTables = virtualTableObjects(model);
    if (virtualTables.length) {
      return yield* refuse(virtualTablesUnsupported(virtualTables));
    }
    const privilegeWritten = privilegeStatements(model);
    if (privilegeWritten instanceof EncodeError) {
      return yield* Effect.fail(privilegeWritten);
    }
    const defaultPrivilegeWritten = defaultPrivilegeStatements(model);
    if (defaultPrivilegeWritten instanceof EncodeError) {
      return yield* Effect.fail(defaultPrivilegeWritten);
    }
    const ruleWritten = yield* ruleStatements(model);
    const policyWritten = yield* policyStatements(model);
    const statisticsWritten = yield* statisticsStatements(model);
    if (model.eventTriggers !== undefined && !Array.isArray(model.eventTriggers)) {
      return yield* refuse("Database model contains malformed event triggers");
    }
    const languageWritten = languageStatements(model.languages ?? []);
    if ("error" in languageWritten) {
      return yield* refuse(languageWritten.error);
    }
    const accessMethodWritten = accessMethodStatements(model.accessMethods ?? []);
    if ("error" in accessMethodWritten) {
      return yield* refuse(accessMethodWritten.error);
    }
    const conversionWritten = conversionStatements(model.conversions ?? []);
    if ("error" in conversionWritten) {
      return yield* refuse(conversionWritten.error);
    }
    const textSearchWritten = textSearchStatements(model.textSearch ?? []);
    if ("error" in textSearchWritten) {
      return yield* refuse(textSearchWritten.error);
    }
    const operatorWritten = operatorStatements(model.operators ?? []);
    if ("error" in operatorWritten) {
      return yield* refuse(operatorWritten.error);
    }
    const familyWritten = operatorFamilyStatements(
      model.operatorFamilies ?? [],
      new Map((model.accessMethods ?? []).map((item) => [item.name, item])),
    );
    if ("error" in familyWritten) {
      return yield* refuse(familyWritten.error);
    }
    const castWritten = castStatements(model.casts ?? []);
    if ("error" in castWritten) {
      return yield* refuse(castWritten.error);
    }
    const transformWritten = transformStatements(model.transforms ?? []);
    if ("error" in transformWritten) {
      return yield* refuse(transformWritten.error);
    }
    if (model.publications !== undefined && !Array.isArray(model.publications)) {
      return yield* refuse("Database model contains malformed publications");
    }
    const hasDescendants = (identity: TableIdentity) =>
      [...model.tables].some((table) =>
        parentsOf(table).some((parent) => parentKey(parent) === tableKey(identity)),
      );
    const publicationWritten = publicationStatements(model.publications ?? [], hasDescendants);
    if ("error" in publicationWritten) {
      return yield* refuse(publicationWritten.error);
    }
    const externalMemberWritten = publicationMemberStatements(
      [...(model.publicationMembers ?? [])].sort((left, right) =>
        compareCodePoints(publicationMemberKey(left), publicationMemberKey(right)),
      ),
      hasDescendants,
    );
    if (model.subscriptions !== undefined && !Array.isArray(model.subscriptions)) {
      return yield* refuse("Database model contains malformed subscriptions");
    }
    const subscriptionWritten = subscriptionStatements(model.subscriptions ?? []);
    if ("error" in subscriptionWritten) {
      return yield* refuse(subscriptionWritten.error);
    }
    const eventTriggerWritten = eventTriggerStatements(model.eventTriggers ?? []);
    if ("error" in eventTriggerWritten) {
      return yield* refuse(eventTriggerWritten.error);
    }
    if (model.sequences !== undefined && !Array.isArray(model.sequences)) {
      return yield* refuse("Database model contains malformed sequences");
    }
    if (model.functions !== undefined && !Array.isArray(model.functions)) {
      return yield* refuse("Database model contains malformed functions");
    }
    // A built-in call whose name `public` also declares is written `pg_catalog.f(…)`: bare, it
    // would be ambiguous (ADR 0023 Decision 5).
    const publicNames = new Set(
      (model.functions ?? [])
        .filter((item) => item.identity?.schema === defaultNamespace)
        .map((item) => item.name),
    );
    const tables = parentsFirst(
      publicNames.size ? qualifyBuiltinCalls(model.tables, publicNames) : model.tables,
    );
    const views = publicNames.size
      ? qualifyBuiltinCalls(model.views ?? [], publicNames)
      : (model.views ?? []);
    const orderedFunctions = orderFunctions(
      model.functions ?? [],
      languageFunctionNames(model.languages ?? []),
    );
    if (orderedFunctions === undefined) {
      return yield* refuse(
        "Database model contains functions whose argument defaults call each other in a cycle",
      );
    }
    if (model.views !== undefined && !Array.isArray(model.views)) {
      return yield* refuse("Database model contains malformed views");
    }
    const triggers = yield* triggerStatements(
      publicNames.size && Array.isArray(model.triggers)
        ? { ...model, triggers: qualifyBuiltinCalls(model.triggers, publicNames) }
        : model,
    );
    const declared = new Set(model.namespaces.map((namespace) => namespace.name));
    if (!declared.has(defaultNamespace)) {
      return yield* refuse(
        `A PostgreSQL database model declares the predefined ${defaultNamespace} namespace`,
      );
    }
    const serials = serialColumns(model);
    const namespaceStatements = yield* Effect.forEach(model.namespaces, (namespace) =>
      Effect.map(namespaceStatement(namespace), (created) => ({ created, namespace })),
    );
    const schemaComment = ({ comment, name }: DatabaseNamespace) =>
      commentStatements(comment, () => ({ kind: "SCHEMA", name }));
    const extensions = yield* extensionStatements(model);
    const memberWritten = yield* memberStatements(model);
    const collationList = yield* collationStatements(model, declared);
    const enums = yield* createEnumStatements(model, declared);
    const domainsWritten = yield* domainStatements(
      publicNames.size && Array.isArray(model.domains)
        ? { ...model, domains: qualifyBuiltinCalls(model.domains, publicNames) }
        : model,
      declared,
    );
    // A domain's CHECK and DEFAULT that call a function follow it (ADR 0057 Decision 7.6).
    const domainSplit = deferCalls(
      domainsWritten,
      orderedFunctions,
      new Set(orderedFunctions.map(functionKey)),
    );
    const domainList = domainSplit.kept;
    const typeStatements = yield* createTypeStatements(model, declared);
    // A base type is completed after the external functions it names (Decision 5.6).
    const firstLate = typeStatements.findIndex((statement) => statement._tag === "CreateBaseType");
    const earlyTypes = firstLate < 0 ? typeStatements : typeStatements.slice(0, firstLate);
    const lateTypes = firstLate < 0 ? [] : typeStatements.slice(firstLate);
    const typeWithComment = (statement: (typeof typeStatements)[number]) => {
      const type = model.types!.find(
        (item) => item.name === statement.name && item.identity.schema === statement.schema,
      )!;
      // The shell of a base type is completed later; its owner and comment follow the completion.
      const owner = ownerOf(type);
      return [
        statement,
        ...(statement._tag === "CreateShellType" && type.kind === "base"
          ? []
          : [
              ...(owner === undefined
                ? []
                : [
                    {
                      _tag: "AlterTypeOwner" as const,
                      name: statement.name,
                      role: owner,
                      schema: statement.schema!,
                    },
                  ]),
              ...commentStatements(type.comment, () => ({
                kind: "TYPE",
                name: statement.name,
                schema: statement.schema!,
              })),
            ]),
      ];
    };
    // Types and domains are created in dependency order. A domain that reads a base type, which is
    // completed after the external functions, follows it.
    const qualified = (item: { readonly name: string; readonly schema?: string }) =>
      `${item.schema ?? defaultNamespace}.${item.name}`;
    const domainGroups = new Map<string, (typeof domainList)[number][]>();
    for (const statement of domainList) {
      const key = qualified(statement);
      domainGroups.set(key, [...(domainGroups.get(key) ?? []), statement]);
    }
    const lateTypeKeys = new Set(lateTypes.map(qualified));
    const lateDomains = new Set<string>();
    for (let changed = true; changed;) {
      changed = false;
      for (const [key, group] of domainGroups) {
        if (
          !lateDomains.has(key) &&
          [...referencedTypes(group[0])].some(
            (ref) => lateTypeKeys.has(ref) || lateDomains.has(ref),
          )
        ) {
          lateDomains.add(key);
          changed = true;
        }
      }
    }
    const domainOrder = (late: boolean) =>
      [...domainGroups]
        .filter(([key]) => lateDomains.has(key) === late)
        .map(([key, items]) => ({ items, key, refs: referencedTypes(items[0]) }));
    const earlyOrdered = dependencyOrder<(typeof earlyTypes)[number] | (typeof domainList)[number]>(
      [
        ...earlyTypes.map((statement) => ({
          items: [statement],
          key: qualified(statement),
          refs: referencedTypes(statement),
        })),
        ...domainOrder(false),
      ],
    );
    const lateOrdered = [...lateTypes, ...dependencyOrder(domainOrder(true))];
    const typeOrDomain = (statement: (typeof earlyOrdered)[number]): readonly Statement[] =>
      statement._tag === "CreateDomain" || statement._tag.startsWith("AlterDomain")
        ? [statement]
        : typeWithComment(statement as (typeof typeStatements)[number]);
    const externals = yield* externalStatements(model);
    const standalone = (model.sequences ?? []).filter(
      (item) => !serials.sequences.has(tableKey(item.identity)),
    );
    const sequenceComment = ({ comment, identity, name }: DatabaseSequence) =>
      commentStatements(comment, () => ({ kind: "SEQUENCE", name, schema: identity.schema! }));
    const sequences = yield* Effect.forEach(standalone, (item) =>
      Effect.map(sequenceSyntax(item, declared, true), (created) => {
        const persistence = sequencePersistenceSyntax(item);
        const role = sequenceRoleSyntax(item);
        return [
          created,
          ...(persistence === undefined ? [] : [persistence]),
          ...(role === undefined ? [] : [role]),
          ...sequenceComment(item),
        ];
      }),
    );
    // A function whose body reads a relation follows the tables and views (`lateFunctionKeys`).
    const lateKeys = lateFunctionKeys(orderedFunctions);
    // A foreign data wrapper follows its handler and validator, a server its wrapper (Decision 8).
    const lateWrappers = new Set(
      (model.foreignData ?? []).flatMap((item) =>
        item.kind === "foreignDataWrapper" &&
        (["handler", "validator"] as const).some((role) => {
          const ref = wrapperReference(item, role);
          return (
            ref !== undefined &&
            orderedFunctions.some(
              (fn) =>
                fn.name === ref.name &&
                fn.identity.schema === ref.schema &&
                isWrapperFunction(fn, role) &&
                lateKeys.has(functionKey(fn)),
            )
          );
        })
          ? [item.name]
          : [],
      ),
    );
    const foreignWritten = foreignDataStatements(model.foreignData ?? [], lateWrappers);
    if ("error" in foreignWritten) {
      return yield* refuse(foreignWritten.error);
    }
    // Functions on a cycle through transforms are written without their clause, then replaced with it
    // (ADR 0073 Decision 6.9).
    const stagedFunctions = cycleFunctions(orderedFunctions, model.transforms ?? []);
    const sourceFunctions = publicNames.size
      ? qualifyBuiltinCalls(orderedFunctions, publicNames)
      : orderedFunctions;
    const writtenFunctions = yield* Effect.forEach(sourceFunctions, (item) =>
      Effect.map(
        routineSyntax(
          stagedFunctions.has(functionKey(item)) ? withoutClause(item) : item,
          declared,
        ),
        (created) => ({
          late: lateKeys.has(functionKey(item)),
          statements: [created, ...functionOwner(item), ...functionComments(item)],
        }),
      ),
    );
    const completions = yield* Effect.forEach(
      sourceFunctions.filter((item) => stagedFunctions.has(functionKey(item))),
      (item) =>
        Effect.map(
          routineSyntax(item, declared),
          (created) => [functionKey(item), { ...created, orReplace: true } as Statement] as const,
        ),
    );
    const completionOf = new Map(completions);
    // A language follows the functions it names and precedes the first routine written in it; one
    // that holds a transform is its own step, ahead of the transform.
    const transformLanguages = new Set((model.transforms ?? []).map((item) => item.language));
    const standaloneLanguages = new Map(
      [...languageFunctionNames(model.languages ?? [])].filter(([name]) =>
        transformLanguages.has(name),
      ),
    );
    const pendingLanguages = new Map(
      [...languageWritten.byName].filter(([name]) => !standaloneLanguages.has(name)),
    );
    const indexOf = new Map(orderedFunctions.map((item, at) => [item, at] as const));
    const lateTransforms = new Set(
      (model.transforms ?? [])
        .filter((item) =>
          functionsOf(item, orderedFunctions).some((fn) => lateKeys.has(functionKey(fn))),
        )
        .map((item) => transformId(item.type, item.language)),
    );
    const earlyGroups: (readonly Statement[])[] = [];
    const lateGroups: (readonly Statement[])[] = [];
    for (const step of orderWithTransforms({
      functions: orderedFunctions,
      languages: standaloneLanguages,
      staged: stagedFunctions,
      transforms: model.transforms ?? [],
    })) {
      if (step._ === "language") {
        earlyGroups.push(languageWritten.byName.get(step.name) ?? []);
      } else if (step._ === "transform") {
        const id = transformId(step.transform.type, step.transform.language);
        (lateTransforms.has(id) ? lateGroups : earlyGroups).push([transformWritten.byId.get(id)!]);
      } else if (step._ === "complete") {
        const late =
          lateKeys.has(functionKey(step.fn)) ||
          clauseTransforms(step.fn).some((id) => lateTransforms.has(id));
        (late ? lateGroups : earlyGroups).push([completionOf.get(functionKey(step.fn))!]);
      } else {
        const item = writtenFunctions[indexOf.get(step.fn)!]!;
        const name = step.fn.definition["language"];
        const own = typeof name === "string" ? pendingLanguages.get(name) : undefined;
        if (typeof name === "string") {
          pendingLanguages.delete(name);
        }
        (item.late ? lateGroups : earlyGroups).push([...(own ?? []), ...item.statements]);
      }
    }
    const functions = [...earlyGroups, [...pendingLanguages.values()].flat()];
    const lateFunctions = lateGroups;
    const tablesByKey = new Map(tables.map((table) => [tableKey(table.identity), table] as const));
    // How the indexes of partitioned tables are written (ADR 0056 Decision 6.6).
    const writings = yield* indexWritings(tables);
    const writingOf = (table: DatabaseTable, index: DatabaseIndex) =>
      writings.get(writingKey(table, index)) ?? { mode: "plain" as const };
    // The indexes of partitioned tables, and the attachments, go after every table has been created.
    const lateIndexes: Statement[] = [];
    const tableGroups = yield* Effect.forEach(tables, (table) =>
      Effect.gen(function* () {
        const [[created, ...indexes], properties, additions, indexProperties] = yield* Effect.all([
          tableStatements(table, declared, serials, tablesByKey),
          tablePropertyStatements(table),
          tableAdditions(table),
          indexPropertyStatements({
            ...table,
            indexes: (table.indexes ?? []).filter(
              (index) => writingOf(table, index).mode === "plain",
            ),
          }),
        ]);
        const written: Statement[] = [];
        for (const [at, statement] of indexes.entries()) {
          const index = table.indexes![at]!;
          const writing = writingOf(table, index);
          if (writing.mode === "derived") {
            continue;
          }
          const full = [
            writing.mode === "only" ? { ...statement, only: true as const } : statement,
            ...commentStatements(index.comment, () => ({
              kind: "INDEX",
              name: index.name,
              schema: table.identity.schema!,
            })),
          ];
          const attach: Statement[] =
            writing.attach === undefined
              ? []
              : [
                  {
                    _tag: "AlterIndexAttach",
                    name: writing.attach.name,
                    partition: { name: index.name, schema: table.identity.schema! },
                    schema: writing.attach.schema,
                  },
                ];
          if (writing.mode === "plain") {
            written.push(...full);
            lateIndexes.push(...attach);
          } else {
            lateIndexes.push(
              ...full,
              ...(yield* indexPropertyStatements({ ...table, constraints: [], indexes: [index] })),
              ...attach,
            );
          }
        }
        return [
          created!,
          // A constraint that is not valid follows the table, before the comments that may name it.
          ...additions!,
          ...tableComments(table),
          // The sequence of a serial column is declared by its table.
          ...(model.sequences ?? [])
            .filter(
              (item) =>
                serials.sequences.has(tableKey(item.identity)) &&
                tableKey(item.owner!.table) === tableKey(table.identity),
            )
            .flatMap(sequenceComment),
          ...written,
          // After the indexes and constraints they may name.
          ...properties,
          ...indexProperties,
        ];
      }),
    );
    const owners = (yield* Effect.forEach(standalone, alterSequenceSyntax))
      .filter((item) => item !== undefined)
      .map(({ statement }) => statement);
    const viewGroups = yield* Effect.forEach(views, (view) =>
      Effect.gen(function* () {
        const created = yield* viewSyntax(view, declared);
        // The indexes of a materialized view follow it (ADR 0061 Decision 5.2).
        return [
          created,
          ...(yield* viewIndexStatements(view)),
          ...(yield* materializedPropertyStatements(view)),
          ...viewDefaultStatements(view),
          ...viewComments(view),
        ];
      }),
    );
    // The triggers `triggerStatements` writes: a clone on a partition is given by its parent.
    const orderedTriggers = orderTriggers(model).filter((trigger) => !isTriggerClone(trigger));
    // The trigger states come last: they name the triggers and constraints written before.
    const triggerStates = yield* stateStatements(model);
    // ADR 0029 Decision 1, "Canonical output": each comment follows the declaration of its object.
    const statements: Statement[] = [
      // `public` has no CREATE SCHEMA.
      // `public` has no owner clause in a `CREATE SCHEMA`: its owner is an `ALTER SCHEMA`.
      ...namespaceStatements.flatMap(({ created, namespace }) => {
        const owner = namespace.options[ownerOption];
        return created.length
          ? []
          : [
              ...(typeof owner === "string"
                ? [{ _tag: "AlterSchemaOwner" as const, name: namespace.name, role: owner }]
                : []),
              ...schemaComment(namespace),
            ];
      }),
      ...namespaceStatements.flatMap(({ created, namespace }) =>
        created.length ? [...created, ...schemaComment(namespace)] : [],
      ),
      ...extensions.flatMap((statement) => [
        statement,
        ...(statement._tag === "CreateExtension"
          ? commentStatements(
              model.extensions!.find((item) => item.name === statement.name)!.comment,
              () => ({ kind: "EXTENSION", name: statement.name }),
            )
          : []),
      ]),
      // The default entry is not written, but a comment on it is.
      ...commentStatements(model.extensions?.find(isDefaultExtension)?.comment, () => ({
        kind: "EXTENSION",
        name: defaultExtension.name,
      })),
      ...collationList,
      ...enums.flatMap((statement) => {
        const item = model.enums!.find(
          (candidate) =>
            candidate.name === statement.name && candidate.identity.schema === statement.schema,
        )!;
        const owner = item.options?.[ownerKey];
        return [
          statement,
          ...(typeof owner === "string"
            ? [
                {
                  _tag: "AlterTypeOwner" as const,
                  name: statement.name,
                  role: owner,
                  schema: statement.schema!,
                },
              ]
            : []),
          ...commentStatements(item.comment, () => ({
            kind: "TYPE",
            name: statement.name,
            schema: statement.schema!,
          })),
        ];
      }),
      ...earlyOrdered.flatMap(typeOrDomain),
      ...externals,
      ...lateOrdered.flatMap(typeOrDomain),
      ...sequences.flat(),
      ...functions.flat(),
      // An access method follows its handler function and precedes the relations that use it.
      ...accessMethodWritten.statements,
      // A conversion follows its function and its schema.
      ...conversionWritten.statements,
      // A wrapper follows its handler and validator, a server its wrapper.
      ...foreignWritten.early,
      // A parser or template follows its functions, a dictionary its template.
      ...textSearchWritten.statements,
      // An operator follows the functions and types it names.
      ...operatorWritten.statements,
      ...familyWritten.statements,
      // A cast follows its function and its types.
      ...castWritten.statements,
      ...domainSplit.deferred
        .filter(({ calls }) => ![...calls].some((key) => lateKeys.has(key)))
        .map(({ statement }) => statement),
      ...tableGroups.flat(),
      ...lateIndexes,
      ...owners,
      ...viewGroups.flat(),
      ...lateFunctions.flat(),
      ...foreignWritten.late,
      ...domainSplit.deferred
        .filter(({ calls }) => [...calls].some((key) => lateKeys.has(key)))
        .map(({ statement }) => statement),
      ...triggers.flatMap((statement, at) => {
        const trigger = orderedTriggers[at]!;
        return [
          statement,
          ...commentStatements(trigger.comment, () => ({
            kind: "TRIGGER",
            name: trigger.name,
            schema: trigger.target.schema!,
            table: trigger.target.name,
          })),
        ];
      }),
      ...triggerDependencies(model),
      ...triggerStates,
      // Rules follow every relation, function and type they use (ADR 0061 Decision 11.1).
      ...ruleWritten,
      // Policies follow their table and every relation, function and type their expressions use.
      ...policyWritten,
      // Statistics follow their table and every function their expressions call.
      ...statisticsWritten,
      // Publications follow their tables and schemas (ADR 0073 Decision 11).
      ...publicationWritten.statements,
      // The managed members of external publications follow their tables (Decision 17.3).
      ...externalMemberWritten,
      // A subscription writes into tables, which exist; it is created without connecting (Decision 12.4).
      ...subscriptionWritten.statements,
      // Event triggers come last, after every function: they fire on the statements after them.
      ...eventTriggerWritten.statements,
      // The comments of the objects that carry theirs, once all of them are created.
      ...objectComments(model),
      // Members join their extension once the member and the extension exist (Decision 13.3).
      ...memberWritten,
      // Labels follow every object and comment they name (ADR 0073 Decision 13).
      ...securityLabelStatements(model),
      // Lists follow the objects, their owners and their members (planner decision F11).
      ...privilegeWritten,
      // Default privileges come last: they affect no object written before them (planner decision G8).
      ...defaultPrivilegeWritten,
    ];
    const diagnostics = validateDatabase(model, "after");
    if (diagnostics.length) {
      return yield* Effect.fail(new SchemaDiffError({ diagnostics }));
    }
    // Encoding and reparsing validate the asserted ASTs; the model of the result must be the
    // input, so no value is dropped or normalized silently.
    const text = yield* schemaDocument
      .encode(enumTypeSyntax(statements))
      .pipe(
        Effect.catchDefect(() =>
          refuse("Invalid PostgreSQL constraint, expression or name in database model"),
        ),
      );
    const decoded = yield* schemaDocument
      .decode(text)
      .pipe(Effect.mapError((error) => new EncodeError({ message: error.message })));
    const restored = yield* toDatabaseSchema(decoded).pipe(
      Effect.mapError((error) => new EncodeError({ message: error.message })),
    );
    if (!sameModel(model, restored)) {
      return yield* refuse(
        "Database model contains values that PostgreSQL does not represent as given",
      );
    }
    return decoded;
  });
