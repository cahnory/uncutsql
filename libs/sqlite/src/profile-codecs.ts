import { Effect } from "effect";

import { document, followedBy } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import type { SqliteColumnConstraintMembers } from "./codecs/column-constraint/column-constraint-rule.ts";
import { columnDefinition } from "./codecs/column-definition.ts";
import type { ColumnDefinition } from "./codecs/column-definition/column-definition-rule.ts";
import { createIndex } from "./codecs/create-index.ts";
import type { CreateIndex } from "./codecs/create-index/create-index-rule.ts";
import { createTable } from "./codecs/create-table-statement.ts";
import type {
  CreateTable,
  StatementDocument,
} from "./codecs/create-table-statement/create-table-statement-rule.ts";
import { createTrigger } from "./codecs/create-trigger.ts";
import type { CreateTrigger } from "./codecs/create-trigger/create-trigger-rule.ts";
import { createView } from "./codecs/create-view.ts";
import type { CreateView } from "./codecs/create-view/create-view-rule.ts";
import type { CreateVirtualTable } from "./codecs/create-virtual-table.ts";
import type { DataStatement } from "./codecs/data-statements.ts";
import type { Expression } from "./codecs/expression/types.ts";
import type { SqliteTableConstraintMembers } from "./codecs/table-constraint/table-constraint-rule.ts";
import type { TableOption } from "./codecs/table-options.ts";
import { grammar as defaultGrammar } from "./grammar.ts";
import type { SqliteGrammar } from "./grammar.ts";
import { terminator } from "./operators/terminator.ts";
import { trivia } from "./operators/trivia.ts";

/**
 * The grammar of a model or lowering profile: SQLite's constraint forms over `Expression`, with
 * the option words `Option` (ADR 0017 Decision 4).
 */
export type SqliteProfileGrammar<Option extends string = TableOption> = SqliteGrammar<
  Expression,
  SqliteColumnConstraintMembers,
  SqliteTableConstraintMembers,
  Option
>;

/**
 * The codecs that a model and a lowering read and write with. Option words are opaque strings
 * past the profile boundary, so the records are typed with SQLite's defaults.
 */
export interface ProfileCodecs {
  readonly columnDefinition: Codec<ColumnDefinition>;
  readonly createIndex: StatementDocument<CreateIndex>;
  readonly createTable: StatementDocument<CreateTable>;
  readonly createTrigger: StatementDocument<CreateTrigger>;
  readonly createView: StatementDocument<CreateView>;
  readonly createVirtualTable: StatementDocument<CreateVirtualTable>;
  /** Writes a data statement, without terminator: the print of ADR 0046 Decision 3. */
  readonly dataStatement: (statement: DataStatement) => Effect.Effect<string, EncodeError>;
  readonly expression: Codec<Expression>;
  /** Writes names as the grammar quotes them. */
  readonly identifier: Codec<string>;
  /** Reads one data statement, without terminator. */
  readonly parseDataStatement: (source: string) => Effect.Effect<DataStatement, ParseError>;
}

/** Writes a data statement with the statement member of its kind. */
const dataStatementOf =
  (grammar: SqliteProfileGrammar) =>
  (statement: DataStatement): Effect.Effect<string, EncodeError> => {
    const key = { Delete: "DELETE", Insert: "INSERT", Select: "SELECT", Update: "UPDATE" }[
      statement._tag
    ];
    return (grammar.statements[key]!.codec as Codec<DataStatement>).encode(statement);
  };

/** Reads a data statement with the statement member of its first word. */
const parseDataStatementOf =
  (grammar: SqliteProfileGrammar) =>
  (source: string): Effect.Effect<DataStatement, ParseError> =>
    Effect.suspend(() => {
      const key = source.slice(0, source.indexOf(" "));
      return document(grammar.statements[key]!.codec as Codec<DataStatement>, trivia).decode(
        source,
      );
    });

/** A statement member's codec, read from CREATE, as a whole-source statement with terminator. */
const statement = <A>(codec: unknown): StatementDocument<A> =>
  document(followedBy(codec as Codec<A>, terminator), trivia);

/** The default grammar's codecs: the published ones. */
export const defaultCodecs: ProfileCodecs = {
  columnDefinition,
  createIndex,
  createTable,
  createTrigger,
  createView,
  createVirtualTable: statement(defaultGrammar.statements["VIRTUAL"]!.codec),
  dataStatement: dataStatementOf(defaultGrammar),
  expression: defaultGrammar.expression,
  identifier: defaultGrammar.lexical.names.identifier,
  parseDataStatement: parseDataStatementOf(defaultGrammar),
};

/** The codecs of a grammar. The default grammar gives `defaultCodecs`. */
export const codecsOf = <Option extends string>(
  grammar: SqliteProfileGrammar<Option>,
): ProfileCodecs =>
  (grammar as unknown) === defaultGrammar
    ? defaultCodecs
    : {
        columnDefinition: grammar.columnDefinition,
        createIndex: statement(grammar.statements["INDEX"]!.codec),
        // Option words pass through as strings (see `ProfileCodecs`).
        createTable: grammar.createTable as unknown as StatementDocument<CreateTable>,
        createTrigger: statement(grammar.statements["TRIGGER"]!.codec),
        createView: statement(grammar.statements["VIEW"]!.codec),
        createVirtualTable: statement(grammar.statements["VIRTUAL"]!.codec),
        dataStatement: dataStatementOf(grammar as unknown as SqliteProfileGrammar),
        expression: grammar.expression as unknown as Codec<Expression>,
        identifier: grammar.lexical.names.identifier,
        parseDataStatement: parseDataStatementOf(grammar as unknown as SqliteProfileGrammar),
      };
