import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { fillPoint } from "@uncutsql/core";
import type { TableIdentity } from "@uncutsql/core";

import { alterFunctionRule } from "../codecs/alter-function.ts";
import { alterIndexRule } from "../codecs/alter-index.ts";
import type {
  AlterTableAttachPartition,
  AlterTableColumnFdwOptions,
  AlterTableDetachPartition,
  AlterTableInherit,
  AlterTableNoInherit,
  AlterTableNotOf,
  AlterTableOf,
  AlterTablePropertyAction,
  AlterTableSetOptions,
  AlterTableSetRule,
  AlterTableSetTriggerState,
} from "../codecs/alter-table.ts";
import { encodeRole } from "../codecs/alter-table.ts";
import { aggregateSignatureCodec } from "../codecs/create-aggregate.ts";
import { encodeExtensionVersion } from "../codecs/create-extension.ts";
import type { SequenceOption } from "../codecs/create-table/types.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { grammar } from "../grammar.ts";
import { defaultNamespace } from "../model/identity.ts";
import type {
  AlterSequenceAction,
  AlterTableAction,
  AlterTableColumnPropertyAction,
  AlterTableConstraintPropertyAction,
  MigrationOperation,
  MigrationPlan,
} from "./plan.ts";
import type { TypeChangeAction } from "./type-change.ts";

/*
 * The script of ADR 0004 Decision 3: `-- WARNING:` lines, then one transaction with one statement
 * per operation, then the steps of ADR 0030 Decision 3. Names, types and expressions are written
 * by the dialect's own encoders, so the script never writes CASCADE, IF NOT EXISTS, RESTART, SET
 * or DO statements, and writes CONCURRENTLY only after COMMIT. Function
 * bodies are dollar-quoted with the tag of `dollarTagFor` (ADR 0023 Decision 6). A `nextval`
 * default is written `nextval('…'::regclass)`.
 */

const { columnId } = grammar.names;
const alterIndexCodec = alterIndexRule(grammar.names);
const aggregateSignature = aggregateSignatureCodec(grammar.names, grammar.typeName);
const alterFunctionCodec = alterFunctionRule({ names: grammar.names, typeName: grammar.typeName });

const propertyTags: ReadonlySet<string> = new Set<
  | AlterTableColumnPropertyAction["_tag"]
  | AlterTableSetOptions["_tag"]
  | AlterTableColumnFdwOptions["_tag"]
  | AlterTablePropertyAction["_tag"]
  | AlterTableSetTriggerState["_tag"]
  | AlterTableSetRule["_tag"]
  | AlterTableConstraintPropertyAction["_tag"]
  | AlterTableInherit["_tag"]
  | AlterTableNoInherit["_tag"]
  | AlterTableNotOf["_tag"]
  | AlterTableOf["_tag"]
  | AlterTableAttachPartition["_tag"]
  | AlterTableDetachPartition["_tag"]
>([
  "AlterColumnOptions",
  "AttachPartition",
  "DetachPartition",
  "SetOptions",
  "Inherit",
  "NoInherit",
  "NotOf",
  "Of",
  "AlterConstraint",
  "SetConstraintInheritance",
  "ValidateConstraint",
  "ClusterOn",
  "OwnerTo",
  "ReplicaIdentity",
  "ResetParameters",
  "SetAccessMethod",
  "SetForceRowSecurity",
  "SetParameters",
  "SetPersistence",
  "SetRowSecurity",
  "SetTablespace",
  "SetWithoutCluster",
  "SetWithoutOids",
  "ResetColumnOptions",
  "SetColumnOptions",
  "SetCompression",
  "SetStatistics",
  "SetStorage",
  "SetRule",
  "SetTriggerState",
]);

const name = (value: string) => columnId.encode(value);

/** `schema.name`, with the bare-or-quoted identifier encoding. */
const qualified = (identity: TableIdentity) =>
  Effect.gen(function* () {
    return `${yield* name(identity.schema ?? defaultNamespace)}.${yield* name(identity.name)}`;
  });

/** An enum label as a string constant. */
const enumLabel = (value: string) => grammar.expression.encode({ _tag: "StringLiteral", value });

/** One `SET` sequence option of `ALTER COLUMN … SET …` (identity changes). */
const setOption = (option: SequenceOption): string => {
  switch (option._tag) {
    case "Start":
      return `SET START WITH ${option.value}`;
    case "Increment":
      return `SET INCREMENT BY ${option.value}`;
    case "MinValue":
      return `SET MINVALUE ${option.value}`;
    case "NoMinValue":
      return "SET NO MINVALUE";
    case "MaxValue":
      return `SET MAXVALUE ${option.value}`;
    case "NoMaxValue":
      return "SET NO MAXVALUE";
    case "Cache":
      return `SET CACHE ${option.value}`;
    case "Cycle":
      return option.cycle ? "SET CYCLE" : "SET NO CYCLE";
  }
};

/** One parameter of `ALTER SEQUENCE` (ADR 0022 Decision 5). */
const sequenceOption = (option: SequenceOption): string => {
  switch (option._tag) {
    case "Start":
      return `START WITH ${option.value}`;
    case "Increment":
      return `INCREMENT BY ${option.value}`;
    case "MinValue":
      return `MINVALUE ${option.value}`;
    case "NoMinValue":
      return "NO MINVALUE";
    case "MaxValue":
      return `MAXVALUE ${option.value}`;
    case "NoMaxValue":
      return "NO MAXVALUE";
    case "Cache":
      return `CACHE ${option.value}`;
    case "Cycle":
      return option.cycle ? "CYCLE" : "NO CYCLE";
  }
};

/** The text after `ALTER SEQUENCE s.x` of one action; never `RESTART`. */
const encodeSequenceAction = (
  action: AlterSequenceAction,
  sequence: string,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    switch (action._tag) {
      case "Rename":
        return `RENAME TO ${yield* name(action.target)}`;
      case "SetPersistence":
        return action.unlogged ? "SET UNLOGGED" : "SET LOGGED";
      case "OwnerTo":
        return `OWNER TO ${yield* encodeRole(grammar.names, action.role)}`;
      case "OwnedBy":
        return action.owner === undefined
          ? "OWNED BY NONE"
          : `OWNED BY ${yield* qualified(action.owner.table)}.${yield* name(action.owner.column)}`;
      case "SetOptions": {
        const parts = [
          ...(action.type === undefined
            ? []
            : [`AS ${yield* grammar.typeName.encode({ name: action.type } as TypeName)}`]),
          ...action.options.map(sequenceOption),
        ];
        if (!parts.length) {
          return yield* Effect.fail(
            new EncodeError({ message: `ALTER SEQUENCE ${sequence} changes nothing` }),
          );
        }
        return parts.join(" ");
      }
    }
  });

/** Whether an action is a table property, which the codec of `ALTER TABLE` writes. */
const isPropertyAction = (
  action: AlterTableAction,
): action is
  | AlterTableColumnPropertyAction
  | AlterTablePropertyAction
  | AlterTableSetOptions
  | AlterTableColumnFdwOptions
  | AlterTableConstraintPropertyAction
  | AlterTableInherit
  | AlterTableNoInherit
  | AlterTableNotOf
  | AlterTableOf
  | AlterTableAttachPartition
  | AlterTableDetachPartition
  | AlterTableSetRule
  | AlterTableSetTriggerState => propertyTags.has(action._tag);

/** The text after `ALTER TABLE s.t` of one action. */
const encodeAction = (
  action: Exclude<
    AlterTableAction,
    | AlterTableColumnPropertyAction
    | AlterTablePropertyAction
    | AlterTableSetOptions
    | AlterTableColumnFdwOptions
    | AlterTableConstraintPropertyAction
    | AlterTableInherit
    | AlterTableNoInherit
    | AlterTableNotOf
    | AlterTableOf
    | AlterTableNotOf
    | AlterTableOf
    | AlterTableAttachPartition
    | AlterTableDetachPartition
    | AlterTableSetRule
    | AlterTableSetTriggerState
  >,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (action._tag === "AddColumn") {
      return `ADD COLUMN ${yield* grammar.columnDefinition.encode(action.column)}`;
    }
    if (action._tag === "AddConstraint") {
      return `ADD ${yield* grammar.tableConstraint.encode(action.constraint)}`;
    }
    if (action._tag === "DropConstraint") {
      return `DROP CONSTRAINT ${yield* name(action.name)}`;
    }
    if (action._tag === "RenameConstraint") {
      return `RENAME CONSTRAINT ${yield* name(action.name)} TO ${yield* name(action.target)}`;
    }
    const column = yield* name(action.column);
    switch (action._tag) {
      case "DropColumn":
        return `DROP COLUMN ${column}`;
      case "RenameColumn":
        return `RENAME COLUMN ${column} TO ${yield* name(action.target)}`;
      case "DropDefault":
        return `ALTER COLUMN ${column} DROP DEFAULT`;
      case "SetNotNull":
        return `ALTER COLUMN ${column} SET NOT NULL`;
      case "DropNotNull":
        return `ALTER COLUMN ${column} DROP NOT NULL`;
      case "DropIdentity":
        return `ALTER COLUMN ${column} DROP IDENTITY`;
      case "DropExpression":
        return `ALTER COLUMN ${column} DROP EXPRESSION`;
      case "AlterColumnType": {
        const type = yield* grammar.typeName.encode(action.type);
        const collation =
          action.collation === undefined
            ? ""
            : ` COLLATE ${
                action.collationSchema === undefined
                  ? yield* name(action.collation)
                  : yield* qualified({ name: action.collation, schema: action.collationSchema })
              }`;
        const cast =
          action.using === undefined ? undefined : yield* grammar.expression.encode(action.using);
        const using = action.typeChange?.using?.(column, type, cast) ?? cast;
        return `ALTER COLUMN ${column} TYPE ${type}${collation}${using === undefined ? "" : ` USING ${using}`}`;
      }
      case "SetDefault":
        return `ALTER COLUMN ${column} SET DEFAULT ${yield* grammar.expression.encode(action.expression)}`;
      case "SetExpression":
        return `ALTER COLUMN ${column} SET EXPRESSION AS (${yield* grammar.expression.encode(action.expression)})`;
      case "AddIdentity": {
        const identity = yield* grammar.columnConstraint.encode({
          _tag: "Identity",
          generation: action.generation,
          ...(action.options.length ? { options: action.options } : {}),
        });
        return `ALTER COLUMN ${column} ADD ${identity}`;
      }
      case "SetIdentity": {
        const parts = [
          ...(action.generation === undefined ? [] : [`SET GENERATED ${action.generation}`]),
          ...action.options.map(setOption),
        ];
        if (!parts.length) {
          return yield* Effect.fail(
            new EncodeError({ message: `SetIdentity on column ${action.column} changes nothing` }),
          );
        }
        return `ALTER COLUMN ${column} ${parts.join(" ")}`;
      }
    }
  });

const encodeOperation = (operation: MigrationOperation): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    switch (operation._tag) {
      case "CreateSchema":
        return yield* grammar.createSchema.encode({
          _tag: "CreateSchema",
          ifNotExists: false,
          name: operation.name,
        });
      case "DropSchema":
        return `DROP SCHEMA ${yield* name(operation.name)}`;
      case "OwnSchema":
        return yield* grammar.alterSchema.encode({
          _tag: "AlterSchemaOwner",
          name: operation.name,
          role: operation.role,
        });
      case "RenameSchema":
        return yield* grammar.alterSchema.encode({
          _tag: "AlterSchemaRename",
          name: operation.name,
          target: operation.target,
        });
      case "CreateExtension":
        return yield* grammar.createExtension.encode({
          ...operation.definition,
          ifNotExists: false,
        });
      case "UpdateExtension": {
        const version = yield* encodeExtensionVersion(grammar.names, {
          kind: "string",
          value: operation.version,
        });
        return `ALTER EXTENSION ${yield* name(operation.name)} UPDATE TO ${version}`;
      }
      case "DropExtension":
        return `DROP EXTENSION ${yield* name(operation.name)}`;
      case "SetExtensionSchema":
        return `ALTER EXTENSION ${yield* name(operation.name)} SET SCHEMA ${yield* name(operation.schema)}`;
      case "AlterExtensionMember":
        return yield* grammar.alterExtension.encode(operation.statement);
      case "CreateCollation":
        return yield* grammar.createCollation.encode(operation.definition);
      case "DropCollation":
        return `DROP COLLATION ${yield* qualified(operation.collation)}`;
      case "AlterCollation":
        return yield* grammar.alterCollation.encode(operation.statement);
      case "CreateType":
        return yield* grammar.createType.encode(operation.definition);
      case "DropType":
        return `DROP TYPE ${yield* qualified(operation.type)}`;
      case "RenameType":
        return `ALTER TYPE ${yield* qualified(operation.type)} RENAME TO ${yield* name(operation.target)}`;
      case "RenameValue": {
        const label = yield* enumLabel(operation.label);
        const target = yield* enumLabel(operation.target);
        return `ALTER TYPE ${yield* qualified(operation.type)} RENAME VALUE ${label} TO ${target}`;
      }
      case "AddValue":
      case "OwnType":
        return yield* grammar.alterType.encode(operation.definition);
      case "AlterType":
        return yield* grammar.alterType.encode(operation.statement);
      case "CreateDomain":
        return yield* grammar.createDomain.encode(operation.definition);
      case "DropDomain":
        return `DROP DOMAIN ${yield* qualified(operation.domain)}`;
      case "AlterDomain":
        return yield* grammar.alterDomain.encode(operation.statement);
      case "CreateTable":
        return yield* grammar.createTable.encode({ ...operation.definition, ifNotExists: false });
      case "CreateForeignTable":
        return yield* grammar.createForeignTable.encode({
          ...operation.definition,
          ifNotExists: false,
        });
      case "DropTables": {
        const tables = yield* Effect.forEach(operation.tables, qualified);
        return `DROP ${operation.foreign === true ? "FOREIGN " : ""}TABLE ${tables.join(", ")}`;
      }
      case "RenameTable":
        return `ALTER TABLE ${yield* qualified(operation.table)} RENAME TO ${yield* name(operation.target)}`;
      case "SetTableSchema":
        return `ALTER TABLE ${yield* qualified(operation.table)} SET SCHEMA ${yield* name(operation.schema)}`;
      case "AlterTable":
        // A foreign table column may carry `OPTIONS`, which only the foreign codec writes.
        if (
          isPropertyAction(operation.action) ||
          (operation.foreign === true && operation.action._tag === "AddColumn")
        ) {
          return yield* (
            operation.foreign === true ? grammar.alterForeignTable : grammar.alterTable
          ).encode({
            _tag: "AlterTable",
            actions: [operation.action],
            ...(operation.foreign === true ? { foreign: true as const } : {}),
            schema: operation.table.schema ?? defaultNamespace,
            table: operation.table.name,
          });
        }
        return `ALTER ${operation.foreign === true ? "FOREIGN " : ""}TABLE ${yield* qualified(operation.table)} ${yield* encodeAction(operation.action)}`;
      case "CreateIndex":
        return yield* grammar.createIndex.encode({ ...operation.definition, ifNotExists: false });
      case "AlterIndex":
        return yield* alterIndexCodec.encode(operation.statement);
      case "DropIndex":
        return `DROP INDEX ${operation.concurrently === true ? "CONCURRENTLY " : ""}${yield* qualified(operation.index)}`;
      case "AlterTrigger":
        return yield* grammar.alterTrigger.encode(operation.statement);
      case "CreateTrigger":
        return yield* grammar.createTrigger.encode(operation.definition);
      case "DropTrigger":
        return `DROP TRIGGER ${yield* name(operation.name)} ON ${yield* qualified(operation.table)}`;
      case "CreateRule":
        return yield* grammar.createRule.encode(operation.definition);
      case "DropRule":
        return yield* grammar.dropRule.encode({
          _tag: "DropRule",
          name: operation.name,
          schema: operation.table.schema ?? defaultNamespace,
          table: operation.table.name,
        });
      case "CreatePolicy":
        return yield* grammar.createPolicy.encode(operation.definition);
      case "AlterPolicy":
        return yield* grammar.alterPolicy.encode(operation.statement);
      case "DropPolicy":
        return yield* grammar.dropPolicy.encode({
          _tag: "DropPolicy",
          name: operation.name,
          schema: operation.table.schema ?? defaultNamespace,
          table: operation.table.name,
        });
      case "CreateStatistics":
        return yield* grammar.createStatistics.encode(operation.definition);
      case "AlterStatistics":
        return yield* grammar.alterStatistics.encode(operation.statement);
      case "DropStatistics":
        return yield* grammar.dropStatistics.encode({
          _tag: "DropStatistics",
          names: [{ name: operation.name, schema: operation.schema }],
        });
      case "CreateEventTrigger":
        return yield* grammar.createEventTrigger.encode(operation.definition);
      case "AlterEventTrigger":
        return yield* grammar.alterEventTrigger.encode(operation.statement);
      case "DropEventTrigger":
        return yield* grammar.dropEventTrigger.encode({
          _tag: "DropEventTrigger",
          name: operation.name,
        });
      case "CreateAccessMethod":
        return yield* grammar.createAccessMethod.encode(operation.definition);
      case "DropAccessMethod":
        return yield* grammar.dropAccessMethod.encode({
          _tag: "DropAccessMethod",
          name: operation.name,
        });
      case "CreateConversion":
        return yield* grammar.createConversion.encode(operation.definition);
      case "AlterConversion":
        return yield* grammar.alterConversion.encode(operation.statement);
      case "DropConversion":
        return yield* grammar.dropConversion.encode({
          _tag: "DropConversion",
          name: operation.name,
          schema: operation.schema,
        });
      case "CreateForeignData": {
        const { definition } = operation;
        return definition._tag === "CreateForeignDataWrapper"
          ? yield* grammar.createForeignDataWrapper.encode(definition)
          : definition._tag === "CreateServer"
            ? yield* grammar.createServer.encode(definition)
            : yield* grammar.createUserMapping.encode(definition);
      }
      case "AlterForeignData": {
        const { statement } = operation;
        return statement._tag === "AlterForeignDataWrapper" ||
          statement._tag === "AlterForeignDataWrapperOwner"
          ? yield* grammar.alterForeignDataWrapper.encode(statement)
          : statement._tag === "AlterUserMapping"
            ? yield* grammar.alterUserMapping.encode(statement)
            : yield* grammar.alterServer.encode(statement);
      }
      case "DropForeignData":
        return operation.kind === "userMapping"
          ? yield* grammar.dropUserMapping.encode({
              _tag: "DropUserMapping",
              role: operation.role,
              server: operation.server,
            })
          : operation.kind === "server"
            ? yield* grammar.dropServer.encode({ _tag: "DropServer", names: [operation.name] })
            : yield* grammar.dropForeignDataWrapper.encode({
                _tag: "DropForeignDataWrapper",
                names: [operation.name],
              });
      case "CreatePublication":
        return yield* grammar.createPublication.encode(operation.definition);
      case "AlterPublication":
        return yield* grammar.alterPublication.encode(operation.statement);
      case "DropPublication":
        return yield* grammar.dropPublication.encode({
          _tag: "DropPublication",
          names: [operation.name],
        });
      case "CreateSubscription":
        return yield* grammar.createSubscription.encode(operation.definition);
      case "AlterSubscription":
        return yield* grammar.alterSubscription.encode(operation.statement);
      case "DropSubscription":
        return yield* grammar.dropSubscription.encode({
          _tag: "DropSubscription",
          name: operation.name,
        });
      case "CreateTextSearch":
        return yield* grammar.createTextSearch.encode(operation.definition);
      case "AlterTextSearch":
        return yield* grammar.alterTextSearch.encode(operation.statement);
      case "DropTextSearch":
        return yield* grammar.dropTextSearch.encode({
          _tag: "DropTextSearch",
          kind: operation.kind,
          names: [{ name: operation.name, schema: operation.schema }],
        });
      case "CreateCast":
        return yield* grammar.createCast.encode(operation.definition);
      case "DropCast":
        return yield* grammar.dropCast.encode({
          _tag: "DropCast",
          source: operation.source,
          target: operation.target,
        });
      case "CreateOperator":
        return yield* grammar.createOperator.encode(operation.definition);
      case "AlterOperator":
        return yield* grammar.alterOperator.encode(operation.statement);
      case "DropOperator":
        return yield* grammar.dropOperator.encode({
          _tag: "DropOperator",
          operators: [operation.operator],
        });
      case "CreateOperatorFamily":
      case "CreateOperatorClass":
        return yield* grammar.createOperator.encode(operation.definition);
      case "AlterOperatorClass":
        return yield* grammar.alterOperator.encode(operation.statement);
      case "DropOperatorClass":
        return yield* grammar.dropOperator.encode(operation.statement);
      case "CreateLanguage":
        return yield* grammar.createLanguage.encode(operation.definition);
      case "AlterLanguage":
        return yield* grammar.alterLanguage.encode(operation.statement);
      case "CreateTransform":
        return yield* grammar.createTransform.encode(operation.definition);
      case "DropTransform":
        return yield* grammar.dropTransform.encode(operation.statement);
      case "DropLanguage":
        return yield* grammar.dropLanguage.encode({ _tag: "DropLanguage", name: operation.name });
      case "CreateView":
        return yield* grammar.createView.encode(operation.definition);
      case "AlterView":
        return yield* grammar.alterView.encode(operation.statement);
      case "AlterMaterializedView":
        return yield* grammar.alterMaterializedView.encode(operation.statement);
      case "DropView":
        return `DROP ${operation.materialized === true ? "MATERIALIZED VIEW" : "VIEW"} ${yield* qualified(operation.view)}`;
      case "CreateSequence":
        return yield* grammar.createSequence.encode({
          ...operation.definition,
          ifNotExists: false,
        });
      case "DropSequences": {
        const sequences = yield* Effect.forEach(operation.sequences, qualified);
        return `DROP SEQUENCE ${sequences.join(", ")} RESTRICT`;
      }
      case "AlterSequence": {
        const sequence = yield* qualified(operation.sequence);
        return `ALTER SEQUENCE ${sequence} ${yield* encodeSequenceAction(operation.action, sequence)}`;
      }
      case "CopySequencePosition": {
        // Qualified outside `public`, as `nextval` defaults are written.
        const written = ({ name, schema }: TableIdentity) => ({
          name,
          ...(schema === undefined || schema === defaultNamespace ? {} : { schema }),
        });
        return yield* grammar.sequencePositionCopy.encode({
          _tag: "SequencePositionCopy",
          source: written(operation.source),
          target: written(operation.target),
        });
      }
      case "CreateFunction":
        return operation.definition._tag === "CreateAggregate"
          ? yield* grammar.createAggregate.encode(operation.definition)
          : yield* grammar.createFunction.encode(operation.definition);
      case "AlterFunction":
      case "AlterFunctionOwner": {
        const { aggregate, identity, procedure, types } = operation.signature;
        const target = {
          ...(aggregate === undefined
            ? { arguments: types.map((type) => ({ type })) }
            : { signature: aggregate }),
          name: identity.name,
          routine:
            aggregate !== undefined
              ? ("AGGREGATE" as const)
              : procedure === true
                ? ("PROCEDURE" as const)
                : ("FUNCTION" as const),
          ...(identity.schema === undefined ? {} : { schema: identity.schema }),
        };
        return yield* alterFunctionCodec.encode(
          operation._tag === "AlterFunction"
            ? { _tag: "AlterFunction", ...target, options: [...operation.options] }
            : { _tag: "AlterFunctionOwner", ...target, role: operation.role },
        );
      }
      case "DropFunctions": {
        const functions = yield* Effect.forEach(operation.functions, (fn) =>
          Effect.gen(function* () {
            const types =
              fn.aggregate === undefined
                ? (yield* Effect.forEach(fn.types, (type) => grammar.typeName.encode(type))).join(
                    ", ",
                  )
                : yield* aggregateSignature.encode(fn.aggregate);
            return `${yield* qualified(fn.identity)}(${types})`;
          }),
        );
        const procedures = operation.functions.filter((fn) => fn.procedure === true).length;
        const aggregates = operation.functions.filter((fn) => fn.aggregate !== undefined).length;
        // The lowering writes the aggregates in statements of their own.
        const word =
          aggregates === operation.functions.length
            ? "AGGREGATE"
            : procedures === 0
              ? "FUNCTION"
              : procedures === operation.functions.length
                ? "PROCEDURE"
                : "ROUTINE";
        return `DROP ${word} ${functions.join(", ")} RESTRICT`;
      }
      case "CommentOn": {
        const { target, text } = operation;
        return yield* grammar.commentOn.encode({
          _tag: "CommentOn",
          target,
          ...(text === undefined ? {} : { text }),
        });
      }
      case "AlterDefaultPrivileges":
        return yield* grammar.alterDefaultPrivileges.encode(operation);
      case "GrantPrivileges":
        return yield* grammar.grantPrivileges.encode(operation);
      case "RevokePrivileges":
        return yield* grammar.revokePrivileges.encode(operation);
      case "SecurityLabelOn": {
        const { label, provider, target } = operation;
        return yield* grammar.securityLabel.encode({
          _tag: "SecurityLabel",
          target,
          ...(provider === undefined ? {} : { provider }),
          ...(label === undefined ? {} : { label }),
        });
      }
      case "LockTable":
        return yield* lockTableSql(operation.table);
      case "CheckEmpty":
        return yield* dropGuardInsert(operation.table, operation.column);
    }
  });

/** The lock `generate` takes on a table before its guards: `LOCK TABLE … IN ACCESS EXCLUSIVE MODE`. */
export const lockTableSql = (table: TableIdentity) =>
  Effect.gen(function* () {
    return `LOCK TABLE ${yield* qualified(table)} IN ACCESS EXCLUSIVE MODE`;
  });

/** The drop guard of a table or column: it inserts its violation when data is there. */
export const dropGuardInsert = (table: TableIdentity, column?: string) =>
  Effect.gen(function* () {
    const source = `${table.schema ?? defaultNamespace}.${table.name}${column === undefined ? "" : `.${column}`}`;
    const reason = yield* grammar.expression.encode({
      _tag: "StringLiteral",
      value: `drop_if_empty: ${source} contains data`,
    });
    const where = column === undefined ? "" : ` WHERE ${yield* name(column)} IS NOT NULL`;
    return `INSERT INTO ${guardTable} (reason, violation) SELECT ${reason}, 1 FROM ${yield* qualified(table)}${where} LIMIT 1`;
  });

/** One counted guard of a type change; `label` names the column in the reason. */
export const typeChangeGuardInsert = (
  table: TableIdentity,
  column: string,
  label: string,
  { kind, predicate }: TypeChangeAction["guards"][number],
) =>
  Effect.gen(function* () {
    const reason = yield* enumLabel(`${kind}: ${label} count=`);
    return `INSERT INTO ${guardTable} (reason, violation) SELECT ${reason} || count(*), 1 FROM ${yield* qualified(table)} WHERE ${predicate(yield* name(column))} HAVING count(*) > 0`;
  });

/**
 * The drop-guard table of Decision 4, spelled exactly as the driver allows it: a failing check
 * reports its row, and so its reason, in the error's `DETAIL`.
 */
const guardTable = 'pg_temp."__uncutsql_drop_guard"';
const createGuard =
  'CREATE TEMPORARY TABLE "__uncutsql_drop_guard" (reason text NOT NULL, violation integer NOT NULL CHECK (violation = 0)) ON COMMIT DROP';
const dropGuard = `DROP TABLE ${guardTable}`;

/** Written before `BEGIN;` when steps follow `COMMIT;`. */
const stepsComment =
  "-- Statements after COMMIT run one at a time outside the transaction: a failed apply resumes at the failed one.";

/** Written before the empty transaction of a plan that only changes the opt-in of an index. */
const optInComment = "-- Only the CONCURRENTLY opt-in of an index changes: no statement to run.";

/**
 * Writes a plan as a script: its `-- WARNING:` lines, `BEGIN;`, one statement per operation,
 * `COMMIT;` and one statement per step. An empty plan is `BEGIN;` and `COMMIT;`. Every name is
 * schema-qualified. `rows` are written, as given and without their `;`, at `plan.rowsAt`.
 */
export const encodeMigration = (
  plan: MigrationPlan,
  rows: readonly string[] = [],
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const steps = plan.steps ?? [];
    const onlyOptIn = !plan.operations.length && !steps.length && plan.optInChanged === true;
    // Consecutive `CheckEmpty` operations share one guard table, created before the first and
    // dropped after the last.
    const statements: string[] = [];
    /** The position in `statements` of the first statement of contract. */
    let contract: number | undefined;
    for (const [index, operation] of plan.operations.entries()) {
      if (index === plan.phases?.contract) {
        contract = statements.length;
      }
      if (index === plan.rowsAt) {
        statements.push(...rows);
      }
      const guard = operation._tag === "CheckEmpty";
      if (guard && plan.operations[index - 1]?._tag !== "CheckEmpty") {
        statements.push(createGuard);
      }
      if (operation._tag === "AlterTable" && operation.action._tag === "AlterColumnType") {
        const change = operation.action.typeChange;
        if (change?.guards.length) {
          statements.push(yield* lockTableSql(operation.table), createGuard);
          for (const guard of change.guards) {
            statements.push(
              yield* typeChangeGuardInsert(
                operation.table,
                operation.action.column,
                change.label,
                guard,
              ),
            );
          }
          statements.push(dropGuard);
        }
      }
      statements.push(yield* encodeOperation(operation));
      if (guard && plan.operations[index + 1]?._tag !== "CheckEmpty") {
        statements.push(dropGuard);
      }
    }
    if (plan.rowsAt === plan.operations.length) {
      statements.push(...rows);
    }
    const warnings = plan.warnings.map(
      (warning) => `-- WARNING: ${warning.message.replace(/[\r\n]+/g, " ")}`,
    );
    const later = yield* Effect.forEach(steps, encodeOperation);
    const body = statements.map((statement) => `${statement};`);
    if (plan.phases !== undefined) {
      body.splice(
        contract ?? body.length,
        0,
        fillPoint,
        ...(plan.phases.recreated ?? []).map(
          (subject) => `-- ${subject.replace(/[\r\n]+/g, " ")} is re-created empty.`,
        ),
        ...plan.phases.subjects.map(
          (subject) => `-- ${subject.replace(/[\r\n]+/g, " ")} still holds the old values.`,
        ),
        "-- Contract",
      );
      body.unshift("-- Expand");
    }
    return [
      ...warnings,
      ...(steps.length ? [stepsComment] : onlyOptIn ? [optInComment] : []),
      "BEGIN;",
      ...body,
      "COMMIT;",
      ...later.map((statement) => `${statement};`),
    ].join("\n");
  });
