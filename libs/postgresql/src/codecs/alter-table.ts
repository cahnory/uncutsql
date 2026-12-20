import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError } from "@uncutsql/codec";

import { scanWord } from "../lexer/identifier.ts";
import { trivia } from "../lexer/trivia.ts";
import {
  closeParen,
  comma,
  decodeAttributes,
  decodeCollationRef,
  decodeColumnSetting,
  decodeDeferrability,
  decodeIdentityOption,
  decodeQualifiedName,
  decodeRelationExpr,
  encodeCollationRef,
  encodeColumnSetting,
  encodeDeferrability,
  encodeEnforcement,
  encodeIdentityOption,
  encodeQualifiedName,
  finish,
  identityOptionGroup,
  need,
  nonEmpty,
  openParen,
  peek,
  phrase,
  reader,
  signedInteger,
  statisticsTarget,
  take,
  takeDropBehavior,
  unsupported,
  wrapNodes,
} from "./create-table/clauses.ts";
import type { CollationRef, QualifiedName, Reader } from "./create-table/clauses.ts";
import { storageClauseCodecs } from "./create-table/storage-clauses.ts";
import type {
  ColumnDefinition,
  Deferrability,
  Enforcement,
  IdentityColumnConstraint,
  IdentityOption,
  PartitionBound,
  StorageParameter,
  TableConstraint,
} from "./create-table/types.ts";
import { rejectAt, tokenStart } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { encodeAlterOptions, takeAlterOptions } from "./options.ts";
import type { AlterOption } from "./options.ts";
import type { TypeName } from "./type-name.ts";

/** The one action of an `ALTER TABLE` statement. */
export interface AlterTableAddConstraint {
  readonly _tag: "AddConstraint";
  readonly constraint: TableConstraint;
}

/**
 * `ADD [CONSTRAINT name] { UNIQUE | PRIMARY KEY } USING INDEX index [deferrability]`: the existing
 * index becomes the constraint's (ADR 0056 Decision 10.3).
 */
export interface AlterTableAddConstraintUsingIndex extends Deferrability {
  readonly _tag: "AddConstraintUsingIndex";
  readonly index: string;
  readonly key: "PrimaryKey" | "Unique";
  readonly name?: string;
}

/** `ALTER [COLUMN] column`; `columnKeyword` is present when `COLUMN` was written. */
interface AlterColumn {
  readonly column: string;
  readonly columnKeyword?: true;
}

/** `ALTER [COLUMN] column SET DEFAULT expression`. */
export interface AlterTableSetDefault extends AlterColumn {
  readonly _tag: "SetDefault";
  readonly expression: Expression;
}

/** `ALTER [COLUMN] column` with `DROP DEFAULT | IDENTITY | EXPRESSION | NOT NULL` or `SET NOT NULL`. */
export interface AlterTableColumnSwitch extends AlterColumn {
  readonly _tag: "DropDefault" | "DropExpression" | "DropIdentity" | "DropNotNull" | "SetNotNull";
  /** `IF EXISTS` of `DROP EXPRESSION` and `DROP IDENTITY`, present when written. */
  readonly ifExists?: true;
}

/** `ALTER [COLUMN] column SET EXPRESSION AS (expression)`. */
export interface AlterTableSetExpression extends AlterColumn {
  readonly _tag: "SetExpression";
  readonly expression: Expression;
}

/**
 * `ALTER [COLUMN] column [SET DATA] TYPE type [COLLATE collation] [USING expression]`; `SET DATA`
 * is not kept and encodes as `TYPE`.
 */
export interface AlterTableColumnType extends AlterColumn {
  readonly _tag: "AlterColumnType";
  readonly collation?: string;
  readonly collationSchema?: string;
  readonly type: TypeName;
  readonly using?: Expression;
}

/** `ALTER [COLUMN] column ADD GENERATED { ALWAYS | BY DEFAULT } AS IDENTITY [(option …)]`. */
export interface AlterTableAddIdentity extends AlterColumn {
  readonly _tag: "AddIdentity";
  readonly generation: IdentityColumnConstraint["generation"];
  readonly options?: readonly IdentityOption[];
}

/**
 * One change of an identity column: `SET GENERATED …`, `SET <identity option>` or
 * `RESTART [[WITH] value]`, with the optional `WITH` kept as written.
 */
export type AlterIdentityChange =
  | { readonly _tag: "Generation"; readonly generation: IdentityColumnConstraint["generation"] }
  | { readonly _tag: "Restart"; readonly value?: string; readonly withKeyword?: true }
  | IdentityOption;

/** `ALTER [COLUMN] column SET … [SET …]`, the changes of an identity column in written order. */
export interface AlterTableSetIdentity extends AlterColumn {
  readonly _tag: "SetIdentity";
  readonly changes: readonly AlterIdentityChange[];
}

/**
 * `ALTER [COLUMN] column SET STORAGE mode`: the folded name, or `default` for the `DEFAULT`
 * keyword; PostgreSQL checks it when it runs the statement.
 */
export interface AlterTableSetStorage extends AlterColumn {
  readonly _tag: "SetStorage";
  readonly storage: string;
}

/** `ALTER [COLUMN] column SET COMPRESSION method`: the folded name, or `default`. */
export interface AlterTableSetCompression extends AlterColumn {
  readonly _tag: "SetCompression";
  readonly compression: string;
}

/**
 * `ALTER [COLUMN] column SET STATISTICS target | DEFAULT`. `target` is the canonical text of a
 * signed integer of 32 bits; it is absent for `DEFAULT`.
 */
export interface AlterTableSetStatistics extends AlterColumn {
  readonly _tag: "SetStatistics";
  readonly target?: string;
}

/**
 * `ALTER [COLUMN] column SET (name [= value], …)` and `RESET (name, …)`, the attribute options.
 * A value of `RESET` is parsed; replay refuses it, as PostgreSQL does.
 */
export interface AlterTableColumnOptions extends AlterColumn {
  readonly _tag: "ResetColumnOptions" | "SetColumnOptions";
  readonly parameters: readonly StorageParameter[];
}

/** The `ALTER [COLUMN]` actions. */
export type AlterTableColumnAction =
  | AlterTableAddIdentity
  | AlterTableColumnOptions
  | AlterTableColumnSwitch
  | AlterTableColumnType
  | AlterTableSetCompression
  | AlterTableSetDefault
  | AlterTableSetExpression
  | AlterTableSetIdentity
  | AlterTableSetStatistics
  | AlterTableSetStorage;

/** `ADD [COLUMN] [IF NOT EXISTS] column_definition`. */
export interface AlterTableAddColumn {
  readonly _tag: "AddColumn";
  readonly column: ColumnDefinition;
  readonly columnKeyword?: true;
  readonly ifNotExists?: true;
}

/** `DROP [COLUMN] [IF EXISTS] column [CASCADE | RESTRICT]`; `RESTRICT` is the default, not kept. */
export interface AlterTableDropColumn {
  readonly _tag: "DropColumn";
  /** `CASCADE`, written: the dependents go with the column. */
  readonly cascade?: true;
  readonly column: string;
  readonly columnKeyword?: true;
  readonly ifExists?: true;
}

/** `RENAME [COLUMN] column TO target`. */
export interface AlterTableRenameColumn {
  readonly _tag: "RenameColumn";
  readonly column: string;
  readonly columnKeyword?: true;
  readonly target: string;
}

/** `DROP CONSTRAINT [IF EXISTS] name [CASCADE | RESTRICT]`; `RESTRICT` is not kept. */
export interface AlterTableDropConstraint {
  readonly _tag: "DropConstraint";
  /** `CASCADE`, written: the foreign keys that need the constraint go with it. */
  readonly cascade?: true;
  readonly ifExists?: true;
  readonly name: string;
}

/** `VALIDATE CONSTRAINT name`. */
export interface AlterTableValidateConstraint {
  readonly _tag: "ValidateConstraint";
  readonly name: string;
}

/**
 * `ALTER CONSTRAINT name [[NOT] DEFERRABLE] [INITIALLY DEFERRED | IMMEDIATE] [ENFORCED | NOT
 * ENFORCED]`, at least one attribute. `NOT VALID` is refused, as PostgreSQL refuses it.
 */
export interface AlterTableAlterConstraint extends Deferrability, Enforcement {
  readonly _tag: "AlterConstraint";
  readonly name: string;
}

/** `ALTER CONSTRAINT name INHERIT` (`inherit`) or `NO INHERIT`. */
export interface AlterTableConstraintInheritance {
  readonly _tag: "SetConstraintInheritance";
  readonly inherit: boolean;
  readonly name: string;
}

/** `INHERIT parent` (ADR 0056 Decision 4.1): the table becomes a child of `parent`. */
export interface AlterTableInherit {
  readonly _tag: "Inherit";
  readonly parent: QualifiedName;
}

/** `NO INHERIT parent`: the table stops being a child of `parent`. */
export interface AlterTableNoInherit {
  readonly _tag: "NoInherit";
  readonly parent: QualifiedName;
}

/**
 * `ATTACH PARTITION partition bound` (ADR 0056 Decision 5.2): the table `partition` becomes a
 * partition of the table, with `bound`. PostgreSQL takes it alone in its statement.
 */
export interface AlterTableAttachPartition {
  readonly _tag: "AttachPartition";
  readonly bound: PartitionBound;
  readonly partition: QualifiedName;
}

/**
 * `DETACH PARTITION partition [CONCURRENTLY | FINALIZE]` (ADR 0056 Decisions 5.2 and 5.6), alone in
 * its statement. `mode` is present exactly when written.
 */
export interface AlterTableDetachPartition {
  readonly _tag: "DetachPartition";
  readonly mode?: "CONCURRENTLY" | "FINALIZE";
  readonly partition: QualifiedName;
}

/**
 * `OF type_name` (ADR 0056 Decision 11.1): the table becomes a typed table. Replay refuses it:
 * composite types are not modelled yet.
 */
export interface AlterTableOf {
  readonly _tag: "Of";
  readonly type: QualifiedName;
}

/** `NOT OF`: the table stops being a typed table. Replay refuses it as it does `OF`. */
export interface AlterTableNotOf {
  readonly _tag: "NotOf";
}

/**
 * `ALTER [COLUMN] column OPTIONS ([ADD | SET | DROP] option ['value'], …)` (ADR 0073 Decision 9.2),
 * the column options of a foreign table; PostgreSQL refuses it on any other table.
 */
export interface AlterTableColumnFdwOptions extends AlterColumn {
  readonly _tag: "AlterColumnOptions";
  readonly options: readonly AlterOption[];
}

/** Table `OPTIONS ([ADD | SET | DROP] option ['value'], …)`, the options of a foreign table. */
export interface AlterTableSetOptions {
  readonly _tag: "SetOptions";
  readonly options: readonly AlterOption[];
}

/** `RENAME CONSTRAINT name TO target`. */
export interface AlterTableRenameConstraint {
  readonly _tag: "RenameConstraint";
  readonly name: string;
  readonly target: string;
}

/** `RENAME TO target`. */
export interface AlterTableRenameTable {
  readonly _tag: "RenameTable";
  readonly target: string;
}

/** `SET SCHEMA schema`: the only action of its statement, like the renames. */
export interface AlterTableSetSchema {
  readonly _tag: "SetSchema";
  readonly schema: string;
}

/** The role words of `OWNER TO` and `OWNED BY` that denote the running role. */
const ownerWords = ["CURRENT_ROLE", "CURRENT_USER", "SESSION_USER"] as const;

/** Whether a role of `OWNER TO` or `OWNED BY` is one of the words that denote the running role. */
export const isOwnerWord = (role: string): boolean =>
  (ownerWords as readonly string[]).includes(role);

/**
 * `ALTER TABLE ALL IN TABLESPACE tablespace [OWNED BY role [, …]] SET TABLESPACE target [NOWAIT]`.
 * A role is a folded name or one of `ownerWords`.
 */
export interface AlterTableMoveAll {
  readonly _tag: "AlterTableMoveAll";
  readonly nowait?: true;
  readonly owners?: readonly string[];
  readonly tablespace: string;
  readonly target: string;
}

/**
 * The table-level `SET LOGGED | UNLOGGED`, `SET ACCESS METHOD`, `SET TABLESPACE`, `SET (…)`,
 * `RESET (…)`, `SET WITHOUT OIDS`, `OWNER TO`, `CLUSTER ON`, `SET WITHOUT CLUSTER` and `REPLICA
 * IDENTITY`.
 */
export type AlterTablePropertyAction =
  /** `role` is a folded name, or one of `ownerWords`. */
  | { readonly _tag: "OwnerTo"; readonly role: string }
  | { readonly _tag: "ClusterOn"; readonly index: string }
  | { readonly _tag: "SetWithoutCluster" }
  | {
      readonly _tag: "ReplicaIdentity";
      readonly identity: "DEFAULT" | "FULL" | "NOTHING" | { readonly index: string };
    }
  | { readonly _tag: "SetPersistence"; readonly persistence: "LOGGED" | "UNLOGGED" }
  /** `method` is absent for `DEFAULT`. */
  | { readonly _tag: "SetAccessMethod"; readonly method?: string }
  | { readonly _tag: "SetTablespace"; readonly tablespace: string }
  | { readonly _tag: "SetParameters"; readonly parameters: readonly StorageParameter[] }
  /** A value is parsed; replay refuses it, as PostgreSQL does. */
  | { readonly _tag: "ResetParameters"; readonly parameters: readonly StorageParameter[] }
  | { readonly _tag: "SetWithoutOids" }
  /** `ENABLE ROW LEVEL SECURITY` (`enabled`) or `DISABLE ROW LEVEL SECURITY`. */
  | { readonly _tag: "SetRowSecurity"; readonly enabled: boolean }
  /** `FORCE ROW LEVEL SECURITY` (`forced`) or `NO FORCE ROW LEVEL SECURITY`. */
  | { readonly _tag: "SetForceRowSecurity"; readonly forced: boolean };

/**
 * `ENABLE [REPLICA | ALWAYS] RULE name` or `DISABLE RULE name`. Replay refuses it: rules are not
 * modelled yet (ADR 0056 Decision 11.2).
 */
export interface AlterTableSetRule {
  readonly _tag: "SetRule";
  readonly mode: "ALWAYS" | "DISABLE" | "ENABLE" | "REPLICA";
  readonly name: string;
}

/**
 * `ENABLE [REPLICA | ALWAYS] TRIGGER name`, `DISABLE TRIGGER name` and the bulk forms `ENABLE |
 * DISABLE TRIGGER ALL | USER` (ADR 0056 Decision 8.4). `ORIGIN` is a plain `ENABLE`. PostgreSQL's
 * grammar takes `ALL` and `USER` only with `ENABLE` and `DISABLE`, and a quoted `"ALL"` or a name
 * such as `system` is a trigger name.
 */
export interface AlterTableSetTriggerState {
  readonly _tag: "SetTriggerState";
  readonly mode: "ALWAYS" | "DISABLED" | "ORIGIN" | "REPLICA";
  readonly trigger: "ALL" | "USER" | { readonly name: string };
}

/** The `ALTER TABLE` actions the dialect accepts. */
export type AlterTableStatementAction =
  | AlterTableAddColumn
  | AlterTableAddConstraint
  | AlterTableAddConstraintUsingIndex
  | AlterTableAlterConstraint
  | AlterTableAttachPartition
  | AlterTableColumnAction
  | AlterTableColumnFdwOptions
  | AlterTableConstraintInheritance
  | AlterTableDetachPartition
  | AlterTableDropColumn
  | AlterTableDropConstraint
  | AlterTableInherit
  | AlterTableNoInherit
  | AlterTableNotOf
  | AlterTableOf
  | AlterTablePropertyAction
  | AlterTableRenameColumn
  | AlterTableRenameConstraint
  | AlterTableRenameTable
  | AlterTableSetOptions
  | AlterTableSetRule
  | AlterTableSetSchema
  | AlterTableSetTriggerState
  | AlterTableValidateConstraint;

/**
 * `ALTER TABLE [IF EXISTS] [ONLY] [schema.]table action [, action …]` (ADR 0019 Decision 3, ADR
 * 0036, ADR 0056 Decision 7). `ifExists` and `only` are present exactly when written, so
 * formatting keeps them; `*` and the parentheses of `ONLY (name)` are not kept. `actions` holds at
 * least one action, in written order; each is wrapped in an `AlterTableAction` source node. A
 * rename, `ATTACH PARTITION` and `DETACH PARTITION` are the only action of their statement.
 */
export interface AlterTable {
  readonly _tag: "AlterTable";
  readonly actions: readonly AlterTableStatementAction[];
  /** `ALTER FOREIGN TABLE`, present exactly when written (ADR 0073 Decision 9.2). */
  readonly foreign?: true;
  readonly ifExists?: true;
  readonly only?: true;
  readonly schema?: string;
  readonly table: string;
}

/** The codecs ALTER TABLE is built from. */
export interface AlterTableRules {
  /** A column definition, as in `CREATE TABLE`. */
  readonly columnDefinition: Codec<ColumnDefinition>;
  /** Reads `ALTER FOREIGN TABLE`, which has no `ATTACH PARTITION`, `DETACH PARTITION` or `RENAME CONSTRAINT`. */
  readonly foreign?: true;
  /** The expression of `SET EXPRESSION AS`, without subqueries. */
  readonly generatedExpression: Codec<Expression>;
  /** `GENERATED { ALWAYS | BY DEFAULT } AS IDENTITY [(option …)]`. */
  readonly identity: Codec<IdentityColumnConstraint>;
  readonly names: PostgresNames;
  /** The bound of `ATTACH PARTITION`, as in `CREATE TABLE … PARTITION OF`. */
  readonly partitionBound: Codec<PartitionBound>;
  /** The full expression (`a_expr`) of `SET DEFAULT`, without subqueries. */
  readonly setDefaultExpression: Codec<Expression>;
  /** A table constraint with its optional `CONSTRAINT name`. */
  readonly tableConstraint: Codec<TableConstraint>;
  readonly typeName: Codec<TypeName>;
  /** The expression of `TYPE … USING`, without subqueries. */
  readonly usingExpression: Codec<Expression>;
}

const words = {
  accessMethod: phrase("ACCESS METHOD"),
  add: keyword("ADD"),
  all: keyword("ALL"),
  allInTablespace: phrase("ALL IN TABLESPACE"),
  alter: keyword("ALTER"),
  always: keyword("ALWAYS"),
  as: keyword("AS"),
  attachPartition: phrase("ATTACH PARTITION"),
  byDefault: phrase("BY DEFAULT"),
  clusterOn: phrase("CLUSTER ON"),
  collate: keyword("COLLATE"),
  column: keyword("COLUMN"),
  compression: keyword("COMPRESSION"),
  concurrently: keyword("CONCURRENTLY"),
  constraint: keyword("CONSTRAINT"),
  data: keyword("DATA"),
  default: keyword("DEFAULT"),
  detachPartition: phrase("DETACH PARTITION"),
  disable: keyword("DISABLE"),
  drop: keyword("DROP"),
  enable: keyword("ENABLE"),
  expression: keyword("EXPRESSION"),
  finalize: keyword("FINALIZE"),
  force: keyword("FORCE"),
  foreign: keyword("FOREIGN"),
  full: keyword("FULL"),
  generated: keyword("GENERATED"),
  identity: keyword("IDENTITY"),
  ifExists: phrase("IF EXISTS"),
  ifNotExists: phrase("IF NOT EXISTS"),
  inherit: keyword("INHERIT"),
  logged: keyword("LOGGED"),
  no: keyword("NO"),
  noInherit: phrase("NO INHERIT"),
  not: keyword("NOT"),
  nothing: keyword("NOTHING"),
  notOf: phrase("NOT OF"),
  nowait: keyword("NOWAIT"),
  null: keyword("NULL"),
  of: keyword("OF"),
  options: keyword("OPTIONS"),
  ownedBy: phrase("OWNED BY"),
  ownerTo: phrase("OWNER TO"),
  primaryKey: phrase("PRIMARY KEY"),
  rename: keyword("RENAME"),
  replica: keyword("REPLICA"),
  replicaIdentity: phrase("REPLICA IDENTITY"),
  reset: keyword("RESET"),
  restart: keyword("RESTART"),
  rowLevelSecurity: phrase("ROW LEVEL SECURITY"),
  rule: keyword("RULE"),
  set: keyword("SET"),
  setSchema: phrase("SET SCHEMA"),
  setTablespace: phrase("SET TABLESPACE"),
  statistics: keyword("STATISTICS"),
  storage: keyword("STORAGE"),
  table: keyword("TABLE"),
  tablespace: keyword("TABLESPACE"),
  to: keyword("TO"),
  trigger: keyword("TRIGGER"),
  type: keyword("TYPE"),
  unique: keyword("UNIQUE"),
  unlogged: keyword("UNLOGGED"),
  user: keyword("USER"),
  using: keyword("USING"),
  usingIndex: phrase("USING INDEX"),
  validate: keyword("VALIDATE"),
  with: keyword("WITH"),
  withoutCluster: phrase("WITHOUT CLUSTER"),
  withoutOids: phrase("WITHOUT OIDS"),
};

const ownerKeywords = ownerWords.map((word) => [word, keyword(word)] as const);

/** `role_spec`: `CURRENT_ROLE`, `CURRENT_USER`, `SESSION_USER` or a role name. */
export const roleSpec = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    for (const [word, codec] of ownerKeywords) {
      if ((yield* take(state, codec)) !== undefined) {
        return word as string;
      }
    }
    return yield* need(state, names.columnId);
  });

export const encodeRole = (names: PostgresNames, role: string) =>
  isOwnerWord(role) ? Effect.succeed(role) : names.columnId.encode(role);

/** Words that start a table constraint after `ADD`; the corpus classifier reads the same list. */
const constraintStarts = ["CHECK", "CONSTRAINT", "EXCLUDE", "FOREIGN", "NOT", "PRIMARY", "UNIQUE"];

/** Up to `count` tokens from `cursor`: a bare word upper-cased, anything else one character. */
export const tokensAt = (
  cursor: Cursor,
  count: number,
): Effect.Effect<readonly string[], ParseError> =>
  Effect.gen(function* () {
    const found: string[] = [];
    let at = cursor;
    while (found.length < count) {
      at = (yield* trivia.decode(at)).next;
      if (at.offset >= at.source.length) {
        break;
      }
      const end = scanWord(at.source, at.offset);
      const next = end ?? at.offset + 1;
      found.push(at.source.slice(at.offset, next).toUpperCase());
      at = { ...at, offset: next };
    }
    return found;
  });

export const isKeyword = (token: string): boolean => /^[A-Z_][A-Z0-9_$]*$/.test(token);

/** The `ALTER COLUMN` action as the corpus classifier names it, without operands. */
const alterColumnAction = (rest: readonly string[]): string => {
  const [first, second] = rest;
  if (first === "TYPE") {
    return "TYPE";
  }
  // The corpus classifier names `SET DATA TYPE` apart from `TYPE`.
  if (first === "SET" && second === "DATA") {
    return "SET DATA TYPE";
  }
  if ((first === "SET" || first === "DROP") && second === "NOT") {
    return `${first} NOT NULL`;
  }
  return rest.slice(0, 2).filter(isKeyword).join(" ");
};

/** The words after `SET` that start a change of an identity column. */
const identityStarts = [
  "CACHE",
  "CYCLE",
  "GENERATED",
  "INCREMENT",
  "LOGGED",
  "MAXVALUE",
  "MINVALUE",
  "NO",
  "SEQUENCE",
  "START",
  "UNLOGGED",
];

/** The accepted `ALTER COLUMN` action that the words after the column start, if any. */
const columnActionTag = ([first, second]: readonly string[]):
  | AlterTableColumnAction["_tag"]
  | "AlterColumnOptions"
  | undefined => {
  if (first === "TYPE") {
    return "AlterColumnType";
  }
  if (first === "SET" && second === "DATA") {
    return "AlterColumnType";
  }
  if (first === "ADD") {
    return second === "GENERATED" ? "AddIdentity" : undefined;
  }
  if (first === "DROP") {
    return second === "DEFAULT"
      ? "DropDefault"
      : second === "NOT"
        ? "DropNotNull"
        : second === "IDENTITY"
          ? "DropIdentity"
          : second === "EXPRESSION"
            ? "DropExpression"
            : undefined;
  }
  if (first === "RESET") {
    return second === "(" ? "ResetColumnOptions" : undefined;
  }
  if (first === "OPTIONS") {
    return "AlterColumnOptions";
  }
  if (first === "RESTART") {
    return "SetIdentity";
  }
  if (first !== "SET" || second === undefined) {
    return undefined;
  }
  switch (second) {
    case "DEFAULT":
      return "SetDefault";
    case "NOT":
      return "SetNotNull";
    case "EXPRESSION":
      return "SetExpression";
    case "STORAGE":
      return "SetStorage";
    case "COMPRESSION":
      return "SetCompression";
    case "STATISTICS":
      return "SetStatistics";
    case "(":
      return "SetColumnOptions";
    default:
      return identityStarts.includes(second) ? "SetIdentity" : undefined;
  }
};

/** The table-level `SET …` or `RESET (…)` action that the words at the action start, if any. */
const propertyActionTag = ([first, second, third]: readonly (string | undefined)[]):
  | AlterTablePropertyAction["_tag"]
  | "SetRule"
  | "SetSchema"
  | "SetTriggerState"
  | "AttachPartition"
  | "DetachPartition"
  | "Inherit"
  | "NoInherit"
  | "NotOf"
  | "Of"
  | "SetOptions"
  | undefined => {
  if (first === "OPTIONS") {
    return "SetOptions";
  }
  if (first === "ATTACH" || first === "DETACH") {
    return second === "PARTITION"
      ? first === "ATTACH"
        ? "AttachPartition"
        : "DetachPartition"
      : undefined;
  }
  if (first === "OF") {
    return "Of";
  }
  if (first === "NOT" && second === "OF") {
    return "NotOf";
  }
  if (first === "INHERIT") {
    return "Inherit";
  }
  if (first === "NO" && second === "INHERIT") {
    return "NoInherit";
  }
  if (first === "ENABLE" || first === "DISABLE") {
    if (second === "ROW") {
      return "SetRowSecurity";
    }
    const firing = first === "ENABLE" && (second === "REPLICA" || second === "ALWAYS");
    const word = firing ? third : second;
    return word === "RULE" ? "SetRule" : word === "TRIGGER" ? "SetTriggerState" : undefined;
  }
  if (first === "FORCE") {
    return second === "ROW" ? "SetForceRowSecurity" : undefined;
  }
  if (first === "NO") {
    return second === "FORCE" ? "SetForceRowSecurity" : undefined;
  }
  if (first === "RESET") {
    return second === "(" ? "ResetParameters" : undefined;
  }
  if (first === "OWNER") {
    return second === "TO" ? "OwnerTo" : undefined;
  }
  if (first === "CLUSTER") {
    return second === "ON" ? "ClusterOn" : undefined;
  }
  if (first === "REPLICA") {
    return second === "IDENTITY" ? "ReplicaIdentity" : undefined;
  }
  if (first !== "SET") {
    return undefined;
  }
  switch (second) {
    case "LOGGED":
    case "UNLOGGED":
      return "SetPersistence";
    case "ACCESS":
      return "SetAccessMethod";
    case "TABLESPACE":
      return "SetTablespace";
    case "SCHEMA":
      return "SetSchema";
    case "(":
      return "SetParameters";
    case "WITHOUT":
      return third === "OIDS"
        ? "SetWithoutOids"
        : third === "CLUSTER"
          ? "SetWithoutCluster"
          : undefined;
    default:
      return undefined;
  }
};

/**
 * Rejects the action at the reader, which is not `ADD CONSTRAINT`-like, naming it as the corpus
 * classifier does (`ALTER TABLE … ADD COLUMN`), so report keys stay stable.
 */
const rejectAction = (names: PostgresNames, state: Reader): Effect.Effect<never, ParseError> =>
  Effect.gen(function* () {
    const [action, second] = yield* tokensAt(state.cursor, 2);
    if (action === "ADD") {
      const probe = reader(state.cursor);
      yield* take(probe, words.add);
      const next = (yield* tokensAt(probe.cursor, 1))[0];
      const form = next !== undefined && constraintStarts.includes(next) ? next : "COLUMN";
      return yield* rejectAt(state.cursor, unsupported(`ALTER TABLE … ADD ${form}`));
    }
    if (action === "ALTER") {
      const probe = reader(state.cursor);
      yield* take(probe, words.alter);
      if ((yield* tokensAt(probe.cursor, 1))[0] === "COLUMN") {
        yield* take(probe, keyword("COLUMN"));
      }
      // Without a readable column name, the action is named from the words that follow.
      yield* take(probe, names.columnId);
      const rest = yield* tokensAt(probe.cursor, 2);
      const form = `ALTER TABLE … ALTER COLUMN … ${alterColumnAction(rest)}`.trimEnd();
      return yield* rejectAt(state.cursor, unsupported(form));
    }
    const form = `ALTER TABLE … ${[action, second].filter((token) => token !== undefined && isKeyword(token)).join(" ")}`;
    return yield* rejectAt(state.cursor, unsupported(form.trimEnd()));
  });

const actionTags: ReadonlySet<string> = new Set<AlterTableStatementAction["_tag"]>([
  "AttachPartition",
  "DetachPartition",
  "AddColumn",
  "AddConstraint",
  "AddConstraintUsingIndex",
  "AddIdentity",
  "AlterColumnOptions",
  "AlterColumnType",
  "AlterConstraint",
  "SetConstraintInheritance",
  "ValidateConstraint",
  "Inherit",
  "NoInherit",
  "NotOf",
  "Of",
  "DropColumn",
  "DropConstraint",
  "DropDefault",
  "DropExpression",
  "DropIdentity",
  "DropNotNull",
  "ClusterOn",
  "OwnerTo",
  "RenameColumn",
  "RenameConstraint",
  "RenameTable",
  "ReplicaIdentity",
  "ResetColumnOptions",
  "ResetParameters",
  "SetSchema",
  "SetAccessMethod",
  "SetColumnOptions",
  "SetCompression",
  "SetDefault",
  "SetExpression",
  "SetIdentity",
  "SetNotNull",
  "SetOptions",
  "SetForceRowSecurity",
  "SetParameters",
  "SetPersistence",
  "SetRowSecurity",
  "SetRule",
  "SetStatistics",
  "SetStorage",
  "SetTablespace",
  "SetTriggerState",
  "SetWithoutCluster",
  "SetWithoutOids",
]);

const changeGroup = (change: AlterIdentityChange): string =>
  change._tag === "Generation"
    ? "generation"
    : change._tag === "Restart"
      ? "restart"
      : identityOptionGroup(change);

/**
 * Builds `ALTER TABLE [IF EXISTS] [ONLY] [schema.]table action [, action …]`; the actions are `ADD
 * [CONSTRAINT name] table_constraint`, `ADD [COLUMN]`, `DROP [COLUMN]`, `RENAME [COLUMN] … TO`, `DROP CONSTRAINT`,
 * `RENAME CONSTRAINT … TO`, `RENAME TO` and the `ALTER [COLUMN]` actions of
 * `AlterTableColumnAction`. Every other form is a committed error that names it.
 */
export const alterTableRule = ({
  columnDefinition,
  foreign,
  generatedExpression,
  identity,
  names,
  partitionBound,
  setDefaultExpression,
  tableConstraint,
  typeName,
  usingExpression,
}: AlterTableRules): Codec<AlterTable> => {
  /** One or more `SET GENERATED …`, `SET <option>` or `RESTART`, each kind at most once. */
  const identityChanges = (state: Reader) =>
    Effect.gen(function* () {
      const changes: AlterIdentityChange[] = [];
      const groups = new Set<string>();
      while (true) {
        const written = state.cursor;
        let at = written;
        let change: AlterIdentityChange | undefined;
        if ((yield* take(state, words.restart)) !== undefined) {
          const withKeyword = (yield* take(state, words.with)) !== undefined;
          const read = withKeyword
            ? { value: yield* need(state, signedInteger) }
            : yield* take(state, signedInteger);
          change = {
            _tag: "Restart",
            ...(read === undefined ? {} : { value: read.value }),
            ...(withKeyword ? { withKeyword: true as const } : {}),
          };
        } else if ((yield* take(state, words.set)) === undefined) {
          break;
        } else if (((at = state.cursor), (yield* take(state, words.generated)) !== undefined)) {
          const generation =
            (yield* take(state, words.always)) !== undefined
              ? ("ALWAYS" as const)
              : (yield* need(state, words.byDefault), "BY DEFAULT" as const);
          change = { _tag: "Generation", generation };
        } else {
          change = yield* decodeIdentityOption(names, state);
        }
        if (change === undefined) {
          return yield* rejectAt(at, "GENERATED or a sequence option");
        }
        if (groups.has(changeGroup(change))) {
          return yield* rejectAt(
            written,
            "identity changes without conflicting or redundant options",
          );
        }
        groups.add(changeGroup(change));
        changes.push(change);
      }
      return changes;
    });
  /** The `ALTER [COLUMN]` action at the reader, whose tag `columnActionTag` gave. */
  const decodeColumnAction = (
    state: Reader,
    tag: AlterTableColumnAction["_tag"] | "AlterColumnOptions",
  ) =>
    Effect.gen(function* () {
      yield* take(state, words.alter);
      const columnKeyword = (yield* take(state, words.column)) !== undefined;
      const base = {
        column: yield* need(state, names.columnId),
        ...(columnKeyword ? { columnKeyword: true as const } : {}),
      };
      const ifExistsFlag = Effect.gen(function* () {
        return (yield* take(state, words.ifExists)) === undefined
          ? {}
          : { ifExists: true as const };
      });
      switch (tag) {
        case "AlterColumnOptions": {
          const options = yield* takeAlterOptions(names, state);
          return options === undefined
            ? yield* rejectAt(state.cursor, "OPTIONS")
            : { _tag: tag, ...base, options };
        }
        case "SetDefault": {
          yield* need(state, words.set);
          yield* need(state, words.default);
          const expression = yield* need(state, setDefaultExpression);
          return { _tag: tag, ...base, expression };
        }
        case "DropDefault":
          yield* need(state, words.drop);
          yield* need(state, words.default);
          return { _tag: tag, ...base };
        case "DropNotNull":
        case "SetNotNull":
          yield* need(state, tag === "SetNotNull" ? words.set : words.drop);
          yield* need(state, words.not);
          yield* need(state, words.null);
          return { _tag: tag, ...base };
        case "DropIdentity":
          yield* need(state, words.drop);
          yield* need(state, words.identity);
          return { _tag: tag, ...base, ...(yield* ifExistsFlag) };
        case "DropExpression":
          yield* need(state, words.drop);
          yield* need(state, words.expression);
          return { _tag: tag, ...base, ...(yield* ifExistsFlag) };
        case "SetExpression": {
          yield* need(state, words.set);
          yield* need(state, words.expression);
          yield* need(state, words.as);
          yield* need(state, openParen);
          const expression = yield* need(state, generatedExpression);
          yield* need(state, closeParen);
          return { _tag: tag, ...base, expression };
        }
        case "AlterColumnType": {
          if ((yield* take(state, words.set)) !== undefined) {
            yield* need(state, words.data);
          }
          yield* need(state, words.type);
          const type = yield* need(state, typeName);
          const collation =
            (yield* take(state, words.collate)) === undefined
              ? undefined
              : yield* decodeCollationRef(names, state);
          const using =
            (yield* take(state, words.using)) === undefined
              ? undefined
              : yield* need(state, usingExpression);
          return {
            _tag: tag,
            ...base,
            type,
            ...collation,
            ...(using === undefined ? {} : { using }),
          };
        }
        case "AddIdentity": {
          yield* need(state, words.add);
          const { generation, options } = yield* need(state, identity);
          return {
            _tag: tag,
            ...base,
            generation,
            ...(options === undefined ? {} : { options }),
          };
        }
        case "SetIdentity":
          return { _tag: tag, ...base, changes: yield* identityChanges(state) };
        case "SetStorage":
          yield* need(state, words.set);
          yield* need(state, words.storage);
          return { _tag: tag, ...base, storage: yield* decodeColumnSetting(names, state) };
        case "SetCompression":
          yield* need(state, words.set);
          yield* need(state, words.compression);
          return { _tag: tag, ...base, compression: yield* decodeColumnSetting(names, state) };
        case "SetStatistics": {
          yield* need(state, words.set);
          yield* need(state, words.statistics);
          const target =
            (yield* take(state, words.default)) === undefined
              ? yield* need(state, statisticsTarget)
              : undefined;
          return { _tag: tag, ...base, ...(target === undefined ? {} : { target }) };
        }
        case "SetColumnOptions":
        case "ResetColumnOptions":
          yield* need(state, tag === "SetColumnOptions" ? words.set : words.reset);
          return { _tag: tag, ...base, parameters: yield* storage.readParameters(state) };
      }
    });
  const storage = storageClauseCodecs(names);
  /** The bulk selector of `ENABLE | DISABLE TRIGGER`, if the reader is at one. */
  const takeBulk = (state: Reader) =>
    Effect.gen(function* () {
      return (yield* take(state, words.all)) !== undefined
        ? ("ALL" as const)
        : (yield* take(state, words.user)) !== undefined
          ? ("USER" as const)
          : undefined;
    });
  /** The table-level action at the reader, whose tag `propertyActionTag` gave. */
  const decodePropertyAction = (
    state: Reader,
    tag:
      | AlterTablePropertyAction["_tag"]
      | "AttachPartition"
      | "DetachPartition"
      | "Inherit"
      | "NoInherit"
      | "NotOf"
      | "Of"
      | "SetOptions"
      | "SetRule"
      | "SetSchema"
      | "SetTriggerState",
  ) =>
    Effect.gen(function* () {
      if (tag === "SetOptions") {
        const options = yield* takeAlterOptions(names, state);
        return options === undefined
          ? yield* rejectAt(state.cursor, "OPTIONS")
          : { _tag: tag, options };
      }
      if (tag === "AttachPartition") {
        yield* need(state, words.attachPartition);
        const partition = yield* decodeQualifiedName(names, state);
        return { _tag: tag, bound: yield* need(state, partitionBound), partition };
      }
      if (tag === "DetachPartition") {
        yield* need(state, words.detachPartition);
        const partition = yield* decodeQualifiedName(names, state);
        const mode =
          (yield* take(state, words.concurrently)) !== undefined
            ? ("CONCURRENTLY" as const)
            : (yield* take(state, words.finalize)) !== undefined
              ? ("FINALIZE" as const)
              : undefined;
        return { _tag: tag, ...(mode === undefined ? {} : { mode }), partition };
      }
      if (tag === "Of") {
        yield* need(state, words.of);
        return { _tag: tag, type: yield* decodeQualifiedName(names, state) };
      }
      if (tag === "NotOf") {
        yield* need(state, words.notOf);
        return { _tag: tag };
      }
      if (tag === "Inherit" || tag === "NoInherit") {
        yield* need(state, tag === "Inherit" ? words.inherit : words.noInherit);
        const parent = yield* decodeQualifiedName(names, state);
        return tag === "Inherit"
          ? { _tag: "Inherit" as const, parent }
          : { _tag: "NoInherit" as const, parent };
      }
      if (tag === "SetTriggerState") {
        const enabled = (yield* take(state, words.enable)) !== undefined;
        if (!enabled) {
          yield* need(state, words.disable);
        }
        const firing = !enabled
          ? ("DISABLED" as const)
          : (yield* take(state, words.replica)) !== undefined
            ? ("REPLICA" as const)
            : (yield* take(state, words.always)) !== undefined
              ? ("ALWAYS" as const)
              : ("ORIGIN" as const);
        yield* need(state, words.trigger);
        // PostgreSQL reads `ALL` and `USER` only after a plain `ENABLE` or `DISABLE`.
        const bulk =
          firing === "REPLICA" || firing === "ALWAYS" ? undefined : yield* takeBulk(state);
        return {
          _tag: tag,
          mode: firing,
          trigger: bulk ?? { name: yield* need(state, names.columnId) },
        };
      }
      if (tag === "SetRowSecurity") {
        const enabled = (yield* take(state, words.enable)) !== undefined;
        if (!enabled) {
          yield* need(state, words.disable);
        }
        yield* need(state, words.rowLevelSecurity);
        return { _tag: tag, enabled };
      }
      if (tag === "SetForceRowSecurity") {
        const forced = (yield* take(state, words.no)) === undefined;
        yield* need(state, words.force);
        yield* need(state, words.rowLevelSecurity);
        return { _tag: tag, forced };
      }
      if (tag === "SetRule") {
        const enabled = (yield* take(state, words.enable)) !== undefined;
        if (!enabled) {
          yield* need(state, words.disable);
        }
        const mode = !enabled
          ? ("DISABLE" as const)
          : (yield* take(state, words.replica)) !== undefined
            ? ("REPLICA" as const)
            : (yield* take(state, words.always)) !== undefined
              ? ("ALWAYS" as const)
              : ("ENABLE" as const);
        yield* need(state, words.rule);
        return { _tag: tag, mode, name: yield* need(state, names.columnId) };
      }
      if (tag === "ResetParameters") {
        yield* need(state, words.reset);
        return { _tag: tag, parameters: yield* storage.readParameters(state) };
      }
      if (tag === "OwnerTo") {
        yield* need(state, words.ownerTo);
        return { _tag: tag, role: yield* roleSpec(names, state) };
      }
      if (tag === "ClusterOn") {
        yield* need(state, words.clusterOn);
        return { _tag: tag, index: yield* need(state, names.columnId) };
      }
      if (tag === "ReplicaIdentity") {
        yield* need(state, words.replicaIdentity);
        if ((yield* take(state, words.default)) !== undefined) {
          return { _tag: tag, identity: "DEFAULT" as const };
        }
        if ((yield* take(state, words.full)) !== undefined) {
          return { _tag: tag, identity: "FULL" as const };
        }
        if ((yield* take(state, words.nothing)) !== undefined) {
          return { _tag: tag, identity: "NOTHING" as const };
        }
        yield* need(state, words.usingIndex);
        return { _tag: tag, identity: { index: yield* need(state, names.columnId) } };
      }
      if (tag === "SetSchema") {
        yield* need(state, words.setSchema);
        return { _tag: tag, schema: yield* need(state, names.columnId) };
      }
      yield* need(state, words.set);
      switch (tag) {
        case "SetWithoutCluster":
          yield* need(state, words.withoutCluster);
          return { _tag: tag };
        case "SetPersistence":
          return {
            _tag: tag,
            persistence:
              (yield* take(state, words.logged)) !== undefined
                ? ("LOGGED" as const)
                : (yield* need(state, words.unlogged), "UNLOGGED" as const),
          };
        case "SetAccessMethod": {
          yield* need(state, words.accessMethod);
          if ((yield* take(state, words.default)) !== undefined) {
            return { _tag: tag };
          }
          return { _tag: tag, method: yield* need(state, names.columnId) };
        }
        case "SetTablespace":
          yield* need(state, words.tablespace);
          return { _tag: tag, tablespace: yield* need(state, names.columnId) };
        case "SetParameters":
          return { _tag: tag, parameters: yield* storage.readParameters(state) };
        default:
          yield* need(state, words.withoutOids);
          return { _tag: "SetWithoutOids" as const };
      }
    });
  const encodePropertyAction = (action: AlterTablePropertyAction) =>
    Effect.gen(function* () {
      switch (action._tag) {
        case "OwnerTo":
          return `OWNER TO ${yield* encodeRole(names, action.role)}`;
        case "ClusterOn":
          return `CLUSTER ON ${yield* names.columnId.encode(action.index)}`;
        case "SetWithoutCluster":
          return "SET WITHOUT CLUSTER";
        case "ReplicaIdentity": {
          const { identity: kind } = action;
          if (typeof kind === "object" && kind !== null) {
            return `REPLICA IDENTITY USING INDEX ${yield* names.columnId.encode(kind.index)}`;
          }
          return kind === "DEFAULT" || kind === "FULL" || kind === "NOTHING"
            ? `REPLICA IDENTITY ${kind}`
            : yield* encodeError(`Unknown replica identity ${String(kind)}`);
        }
        case "SetPersistence":
          return action.persistence === "LOGGED" || action.persistence === "UNLOGGED"
            ? `SET ${action.persistence}`
            : yield* encodeError(`Unknown persistence ${String(action.persistence)}`);
        case "SetAccessMethod":
          return `SET ACCESS METHOD ${action.method === undefined ? "DEFAULT" : yield* names.columnId.encode(action.method)}`;
        case "SetTablespace":
          return `SET TABLESPACE ${yield* names.columnId.encode(action.tablespace)}`;
        case "SetParameters":
          return `SET ${yield* storage.encodeParameters(action.parameters)}`;
        case "ResetParameters":
          return `RESET ${yield* storage.encodeParameters(action.parameters)}`;
        case "SetWithoutOids":
          return "SET WITHOUT OIDS";
        case "SetRowSecurity":
          return `${action.enabled ? "ENABLE" : "DISABLE"} ROW LEVEL SECURITY`;
        case "SetForceRowSecurity":
          return `${action.forced ? "" : "NO "}FORCE ROW LEVEL SECURITY`;
      }
    });
  const encodeColumnAction = (action: AlterTableColumnAction) =>
    Effect.gen(function* () {
      const column = yield* names.columnId.encode(action.column);
      const head = `ALTER ${action.columnKeyword === true ? "COLUMN " : ""}${column}`;
      switch (action._tag) {
        case "SetDefault":
          return `${head} SET DEFAULT ${yield* setDefaultExpression.encode(action.expression)}`;
        case "DropDefault":
          return `${head} DROP DEFAULT`;
        case "SetNotNull":
          return `${head} SET NOT NULL`;
        case "DropNotNull":
          return `${head} DROP NOT NULL`;
        case "DropIdentity":
          return `${head} DROP IDENTITY${action.ifExists === true ? " IF EXISTS" : ""}`;
        case "DropExpression":
          return `${head} DROP EXPRESSION${action.ifExists === true ? " IF EXISTS" : ""}`;
        case "SetExpression":
          return `${head} SET EXPRESSION AS (${yield* generatedExpression.encode(action.expression)})`;
        case "AlterColumnType": {
          const parts = [`${head} TYPE ${yield* typeName.encode(action.type)}`];
          if (action.collation !== undefined) {
            parts.push(`COLLATE ${yield* encodeCollationRef(names, action as CollationRef)}`);
          }
          if (action.using !== undefined) {
            parts.push(`USING ${yield* usingExpression.encode(action.using)}`);
          }
          return parts.join(" ");
        }
        case "AddIdentity": {
          const text = yield* identity.encode({
            _tag: "Identity",
            generation: action.generation,
            ...(action.options === undefined ? {} : { options: action.options }),
          });
          return `${head} ADD ${text}`;
        }
        case "SetStorage":
          return `${head} SET STORAGE ${yield* encodeColumnSetting(names, action.storage, false)}`;
        case "SetCompression":
          return `${head} SET COMPRESSION ${yield* encodeColumnSetting(names, action.compression, true)}`;
        case "SetStatistics":
          return `${head} SET STATISTICS ${action.target === undefined ? "DEFAULT" : yield* statisticsTarget.encode(action.target)}`;
        case "SetColumnOptions":
          return `${head} SET ${yield* storage.encodeParameters(action.parameters)}`;
        case "ResetColumnOptions":
          return `${head} RESET ${yield* storage.encodeParameters(action.parameters)}`;
        case "SetIdentity": {
          if (
            !Array.isArray(action.changes) ||
            !action.changes.length ||
            new Set(action.changes.map(changeGroup)).size !== action.changes.length
          ) {
            return yield* encodeError(
              "SET of an identity column needs changes without conflicting or redundant options",
            );
          }
          const parts = [head];
          for (const change of action.changes as readonly AlterIdentityChange[]) {
            if (change._tag === "Restart") {
              const value =
                change.value === undefined ? "" : ` ${yield* signedInteger.encode(change.value)}`;
              parts.push(
                change.value === undefined
                  ? "RESTART"
                  : `RESTART${change.withKeyword === true ? " WITH" : ""}${value}`,
              );
              continue;
            }
            if (change._tag !== "Generation") {
              parts.push(`SET ${yield* encodeIdentityOption(names, change)}`);
              continue;
            }
            if (change.generation !== "ALWAYS" && change.generation !== "BY DEFAULT") {
              return yield* encodeError(`Unknown identity generation ${String(change.generation)}`);
            }
            parts.push(`SET GENERATED ${change.generation}`);
          }
          return parts.join(" ");
        }
      }
    });
  /** One action as written after the table: the statement's `ALTER TABLE` head is not included. */
  const encodeAction = (action: AlterTableStatementAction) =>
    Effect.gen(function* () {
      const written = (keywordWritten: true | undefined) =>
        keywordWritten === true ? "COLUMN " : "";
      const name = (item: string) => names.columnId.encode(item);
      switch (action._tag) {
        case "AddConstraint":
          return `ADD ${yield* tableConstraint.encode(action.constraint)}`;
        case "AddConstraintUsingIndex": {
          const constraint =
            action.name === undefined ? "" : `CONSTRAINT ${yield* name(action.name)} `;
          const key = action.key === "Unique" ? "UNIQUE" : "PRIMARY KEY";
          return `ADD ${constraint}${key} USING INDEX ${yield* name(action.index)}${encodeDeferrability(action)}`;
        }
        case "AddColumn": {
          const column = yield* columnDefinition.encode(action.column);
          return `ADD ${written(action.columnKeyword)}${action.ifNotExists === true ? "IF NOT EXISTS " : ""}${column}`;
        }
        case "DropColumn":
          return `DROP ${written(action.columnKeyword)}${action.ifExists === true ? "IF EXISTS " : ""}${yield* name(action.column)}${action.cascade === true ? " CASCADE" : ""}`;
        case "DropConstraint":
          return `DROP CONSTRAINT ${action.ifExists === true ? "IF EXISTS " : ""}${yield* name(action.name)}${action.cascade === true ? " CASCADE" : ""}`;
        case "ValidateConstraint":
          return `VALIDATE CONSTRAINT ${yield* name(action.name)}`;
        case "AlterConstraint":
          return `ALTER CONSTRAINT ${yield* name(action.name)}${encodeDeferrability(action)}${encodeEnforcement(action)}`;
        case "SetConstraintInheritance":
          return `ALTER CONSTRAINT ${yield* name(action.name)} ${action.inherit ? "" : "NO "}INHERIT`;
        case "Inherit":
        case "NoInherit":
          return `${action._tag === "Inherit" ? "" : "NO "}INHERIT ${yield* encodeQualifiedName(names, action.parent)}`;
        case "AttachPartition":
          return `ATTACH PARTITION ${yield* encodeQualifiedName(names, action.partition)} ${yield* partitionBound.encode(action.bound)}`;
        case "DetachPartition": {
          if (
            action.mode !== undefined &&
            action.mode !== "CONCURRENTLY" &&
            action.mode !== "FINALIZE"
          ) {
            return yield* encodeError(`Unknown detach mode ${String(action.mode)}`);
          }
          return `DETACH PARTITION ${yield* encodeQualifiedName(names, action.partition)}${action.mode === undefined ? "" : ` ${action.mode}`}`;
        }
        case "Of":
          return `OF ${yield* encodeQualifiedName(names, action.type)}`;
        case "NotOf":
          return "NOT OF";
        case "RenameColumn":
          return `RENAME ${written(action.columnKeyword)}${yield* name(action.column)} TO ${yield* name(action.target)}`;
        case "RenameConstraint":
          return `RENAME CONSTRAINT ${yield* name(action.name)} TO ${yield* name(action.target)}`;
        case "RenameTable":
          return `RENAME TO ${yield* name(action.target)}`;
        case "SetOptions":
          return yield* encodeAlterOptions(names, action.options);
        case "AlterColumnOptions":
          return `ALTER ${written(action.columnKeyword)}${yield* name(action.column)} ${yield* encodeAlterOptions(names, action.options)}`;
        case "SetSchema":
          return `SET SCHEMA ${yield* name(action.schema)}`;
        case "OwnerTo":
        case "ClusterOn":
        case "ReplicaIdentity":
        case "SetPersistence":
        case "SetAccessMethod":
        case "SetTablespace":
        case "SetParameters":
        case "ResetParameters":
        case "SetWithoutCluster":
        case "SetWithoutOids":
        case "SetRowSecurity":
        case "SetForceRowSecurity":
          return yield* encodePropertyAction(action);
        case "SetTriggerState": {
          const { mode, trigger } = action;
          const head = {
            ALWAYS: "ENABLE ALWAYS",
            DISABLED: "DISABLE",
            ORIGIN: "ENABLE",
            REPLICA: "ENABLE REPLICA",
          }[mode];
          if (head === undefined) {
            return yield* encodeError(`Unknown trigger mode ${String(mode)}`);
          }
          if (typeof trigger === "string") {
            return trigger === "ALL" || trigger === "USER"
              ? mode === "ALWAYS" || mode === "REPLICA"
                ? yield* encodeError(`${head} TRIGGER takes a trigger name, not ${trigger}`)
                : `${head} TRIGGER ${trigger}`
              : yield* encodeError(`Unknown trigger selector ${String(trigger)}`);
          }
          return `${head} TRIGGER ${yield* name(trigger.name)}`;
        }
        case "SetRule": {
          const word = {
            ALWAYS: "ENABLE ALWAYS",
            DISABLE: "DISABLE",
            ENABLE: "ENABLE",
            REPLICA: "ENABLE REPLICA",
          }[action.mode];
          return word === undefined
            ? yield* encodeError(`Unknown rule mode ${String(action.mode)}`)
            : `${word} RULE ${yield* name(action.name)}`;
        }
        default:
          return yield* encodeColumnAction(action);
      }
    });
  return located(
    "AlterTable",
    make<AlterTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (foreign === true && (yield* take(state, words.foreign)) === undefined) ||
            (yield* take(state, words.table)) === undefined
          ) {
            return yield* Effect.fail(
              parseError(cursor, foreign === true ? "ALTER FOREIGN TABLE" : "ALTER TABLE"),
            );
          }
          const hasIfExists = (yield* take(state, words.ifExists)) !== undefined;
          const { only, value: target } = yield* decodeRelationExpr(
            state,
            decodeQualifiedName(names, state),
          );
          /** One action; a rename is a statement of its own, so it is neither listed nor followed by one. */
          const readAction = (listed: boolean) =>
            Effect.gen(function* () {
              // The action's source nodes are those read from here, wrapped once it is complete.
              const actionFrom = state.nodes.length;
              const actionStart = (yield* tokenStart(state.cursor)).offset;
              const [action, next, third] = yield* tokensAt(state.cursor, 3);
              const propertyAction = propertyActionTag([action, next, third]);
              if (
                foreign === true &&
                (propertyAction === "AttachPartition" || propertyAction === "DetachPartition")
              ) {
                return yield* rejectAt(state.cursor, "an ALTER FOREIGN TABLE action");
              }
              if (
                listed &&
                (action === undefined ||
                  !isKeyword(action) ||
                  action === "RENAME" ||
                  propertyAction === "AttachPartition" ||
                  propertyAction === "DetachPartition" ||
                  propertyAction === "SetSchema")
              ) {
                return yield* rejectAt(state.cursor, "an ALTER TABLE action");
              }
              let columnAction: AlterTableColumnAction["_tag"] | "AlterColumnOptions" | undefined;
              if (action === "ALTER") {
                const probe = reader(state.cursor);
                yield* take(probe, words.alter);
                yield* take(probe, words.column);
                if ((yield* take(probe, names.columnId)) !== undefined) {
                  columnAction = columnActionTag(yield* tokensAt(probe.cursor, 2));
                }
              }
              if (
                columnAction === undefined &&
                propertyAction === undefined &&
                action !== "DROP" &&
                action !== "RENAME" &&
                action !== "VALIDATE" &&
                !(action === "ALTER" && next === "CONSTRAINT") &&
                (action !== "ADD" || next === undefined)
              ) {
                return yield* rejectAction(names, state);
              }
              /** `parsed`, wrapped in its source node. */
              const complete = (parsed: AlterTableStatementAction) =>
                Effect.sync(() => {
                  wrapNodes(state, actionFrom, "AlterTableAction", actionStart);
                  return parsed;
                });
              /** Takes `CASCADE`, or `RESTRICT` (the default, not kept), after a `DROP` action. */
              const behavior = takeDropBehavior(state);
              const ifExistsOf = Effect.gen(function* () {
                return (yield* take(state, words.ifExists)) === undefined
                  ? {}
                  : { ifExists: true as const };
              });
              const columnKeyword = Effect.gen(function* () {
                return (yield* take(state, words.column)) === undefined
                  ? {}
                  : { columnKeyword: true as const };
              });
              if (columnAction !== undefined) {
                return yield* complete(yield* decodeColumnAction(state, columnAction));
              }
              if (propertyAction !== undefined) {
                return yield* complete(yield* decodePropertyAction(state, propertyAction));
              }
              if (action === "VALIDATE") {
                yield* take(state, words.validate);
                yield* need(state, words.constraint);
                const name = yield* need(state, names.columnId);
                return yield* complete({ _tag: "ValidateConstraint", name });
              }
              if (action === "ALTER") {
                yield* take(state, words.alter);
                yield* take(state, words.constraint);
                const name = yield* need(state, names.columnId);
                const inherit =
                  (yield* take(state, words.inherit)) !== undefined
                    ? true
                    : (yield* take(state, words.noInherit)) !== undefined
                      ? false
                      : undefined;
                if (inherit !== undefined) {
                  return yield* complete({ _tag: "SetConstraintInheritance", inherit, name });
                }
                const attributes = yield* decodeAttributes(state, "ALTER CONSTRAINT", {
                  deferrable: true,
                  enforced: true,
                });
                if (Object.keys(attributes).length === 0) {
                  return yield* rejectAt(state.cursor, "a constraint attribute");
                }
                return yield* complete({ _tag: "AlterConstraint", name, ...attributes });
              }
              if (action === "DROP") {
                yield* take(state, words.drop);
                if (next === "CONSTRAINT") {
                  yield* take(state, words.constraint);
                  const guard = yield* ifExistsOf;
                  const name = yield* need(state, names.columnId);
                  const dropBehavior = yield* behavior;
                  return yield* complete({
                    _tag: "DropConstraint",
                    ...dropBehavior,
                    ...guard,
                    name,
                  });
                }
                const keywordWritten = yield* columnKeyword;
                const guard = yield* ifExistsOf;
                const column = yield* need(state, names.columnId);
                const dropBehavior = yield* behavior;
                return yield* complete({
                  _tag: "DropColumn",
                  ...dropBehavior,
                  column,
                  ...keywordWritten,
                  ...guard,
                });
              }
              if (action === "RENAME") {
                yield* take(state, words.rename);
                if (foreign === true && (yield* peek(state, words.constraint))) {
                  return yield* rejectAt(state.cursor, "a column or TO");
                }
                if ((yield* take(state, words.to)) !== undefined) {
                  const renamed = yield* need(state, names.columnId);
                  return yield* complete({ _tag: "RenameTable", target: renamed });
                }
                if ((yield* take(state, words.constraint)) !== undefined) {
                  const name = yield* need(state, names.columnId);
                  yield* need(state, words.to);
                  const renamed = yield* need(state, names.columnId);
                  return yield* complete({ _tag: "RenameConstraint", name, target: renamed });
                }
                const keywordWritten = yield* columnKeyword;
                const column = yield* need(state, names.columnId);
                yield* need(state, words.to);
                const renamed = yield* need(state, names.columnId);
                return yield* complete({
                  _tag: "RenameColumn",
                  column,
                  ...keywordWritten,
                  target: renamed,
                });
              }
              yield* take(state, words.add);
              // `EXCLUDE` is unreserved: it starts a constraint only before `(` or `USING`.
              const [, afterNext] = yield* tokensAt(state.cursor, 2);
              const startsConstraint =
                constraintStarts.includes(next!) &&
                (next !== "EXCLUDE" || afterNext === "(" || afterNext === "USING");
              if (!startsConstraint) {
                const keywordWritten = yield* columnKeyword;
                const guard =
                  (yield* take(state, words.ifNotExists)) === undefined
                    ? {}
                    : { ifNotExists: true as const };
                const column = yield* need(state, columnDefinition);
                return yield* complete({ _tag: "AddColumn", column, ...keywordWritten, ...guard });
              }
              // `UNIQUE USING INDEX idx` and `PRIMARY KEY USING INDEX idx` adopt an existing index.
              const probe = reader(state.cursor);
              const named =
                (yield* take(probe, words.constraint)) === undefined
                  ? undefined
                  : yield* take(probe, names.columnId);
              const adopted =
                (yield* take(probe, words.unique)) !== undefined
                  ? ("Unique" as const)
                  : (yield* take(probe, words.primaryKey)) !== undefined
                    ? ("PrimaryKey" as const)
                    : undefined;
              if (adopted !== undefined && (yield* peek(probe, words.usingIndex))) {
                yield* take(state, words.constraint);
                if (named !== undefined) {
                  yield* need(state, names.columnId);
                }
                yield* take(state, adopted === "Unique" ? words.unique : words.primaryKey);
                yield* need(state, words.usingIndex);
                const index = yield* need(state, names.columnId);
                const deferrability = yield* decodeDeferrability(
                  state,
                  adopted === "Unique" ? "UNIQUE" : "PRIMARY KEY",
                );
                return yield* complete({
                  _tag: "AddConstraintUsingIndex",
                  ...deferrability,
                  index,
                  key: adopted,
                  ...(named === undefined ? {} : { name: named.value }),
                });
              }
              const constraint = yield* need(state, tableConstraint);
              return yield* complete({ _tag: "AddConstraint", constraint });
            });
          const actions: AlterTableStatementAction[] = [yield* readAction(false)];
          for (;;) {
            const last = actions[actions.length - 1]!;
            const rename =
              last._tag.startsWith("Rename") ||
              last._tag === "SetSchema" ||
              last._tag === "AttachPartition" ||
              last._tag === "DetachPartition";
            if (!(yield* peek(state, comma))) {
              break;
            }
            if (rename) {
              return yield* rejectAt(state.cursor, "the end of the statement");
            }
            yield* take(state, comma);
            actions.push(yield* readAction(true));
          }
          return finish(state, {
            _tag: "AlterTable" as const,
            actions,
            ...(foreign === true ? { foreign: true as const } : {}),
            ...(hasIfExists ? { ifExists: true as const } : {}),
            ...(only ? { only: true as const } : {}),
            ...(target.schema === undefined ? {} : { schema: target.schema }),
            table: target.name,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const actions = yield* nonEmpty(value.actions, "ALTER TABLE action");
          for (const action of actions) {
            if (typeof action !== "object" || action === null || !actionTags.has(action._tag)) {
              return yield* encodeError("An ALTER TABLE needs a supported action");
            }
          }
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.table }
              : { name: value.table, schema: value.schema },
          );
          if (
            value.foreign === true &&
            actions.some(
              (action) =>
                action._tag === "AttachPartition" ||
                action._tag === "DetachPartition" ||
                action._tag === "RenameConstraint",
            )
          ) {
            return yield* encodeError(
              "ALTER FOREIGN TABLE has no ATTACH PARTITION, DETACH PARTITION or RENAME CONSTRAINT",
            );
          }
          const head = `ALTER ${value.foreign === true ? "FOREIGN " : ""}TABLE ${value.ifExists === true ? "IF EXISTS " : ""}${value.only === true ? "ONLY " : ""}${target}`;
          const parts: string[] = [];
          for (const action of actions) {
            parts.push(yield* encodeAction(action));
          }
          return `${head} ${parts.join(", ")}`;
        }),
    }),
  );
};

/** Whether the statement at `cursor` is `ALTER TABLE ALL IN TABLESPACE`, which no table is named after. */
export const startsMoveAll = (cursor: Cursor): Effect.Effect<boolean, ParseError> =>
  Effect.map(tokensAt(cursor, 5), (found) => found.join(" ") === "ALTER TABLE ALL IN TABLESPACE");

/** The clauses of `ALL IN TABLESPACE` that follow those words: for tables, indexes. */
export interface MoveAllClauses {
  readonly nowait?: true;
  readonly owners?: readonly string[];
  readonly tablespace: string;
  readonly target: string;
}

/** Reads `name [OWNED BY role [, …]] SET TABLESPACE name [NOWAIT]`. */
export const decodeMoveAll = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    const tablespace = yield* need(state, names.columnId);
    const owners: string[] = [];
    if ((yield* take(state, words.ownedBy)) !== undefined) {
      owners.push(yield* roleSpec(names, state));
      while ((yield* take(state, comma)) !== undefined) {
        owners.push(yield* roleSpec(names, state));
      }
    }
    yield* need(state, words.setTablespace);
    const target = yield* need(state, names.columnId);
    const nowait = (yield* take(state, words.nowait)) !== undefined;
    return {
      ...(nowait ? { nowait: true as const } : {}),
      ...(owners.length === 0 ? {} : { owners }),
      tablespace,
      target,
    };
  });

/** Writes `head name [OWNED BY role [, …]] SET TABLESPACE name [NOWAIT]`. */
export const encodeMoveAll = (names: PostgresNames, head: string, value: MoveAllClauses) =>
  Effect.gen(function* () {
    const parts = [`${head} ${yield* names.columnId.encode(value.tablespace)}`];
    if (value.owners !== undefined) {
      const owners = yield* nonEmpty(value.owners, "owner role");
      const written: string[] = [];
      for (const role of owners) {
        written.push(yield* encodeRole(names, role));
      }
      parts.push(`OWNED BY ${written.join(", ")}`);
    }
    parts.push(`SET TABLESPACE ${yield* names.columnId.encode(value.target)}`);
    if (value.nowait === true) {
      parts.push("NOWAIT");
    }
    return parts.join(" ");
  });

/**
 * Builds `ALTER TABLE ALL IN TABLESPACE name [OWNED BY role [, …]] SET TABLESPACE name [NOWAIT]`
 * (ADR 0056 Decision 3).
 */
export const alterTableMoveAllRule = (names: PostgresNames): Codec<AlterTableMoveAll> =>
  located(
    "AlterTableMoveAll",
    make<AlterTableMoveAll>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.table)) === undefined ||
            (yield* take(state, words.allInTablespace)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER TABLE ALL IN TABLESPACE"));
          }
          return finish(state, {
            _tag: "AlterTableMoveAll" as const,
            ...(yield* decodeMoveAll(names, state)),
          });
        }),
      encode: (value) => encodeMoveAll(names, "ALTER TABLE ALL IN TABLESPACE", value),
    }),
  );
