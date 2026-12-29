import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
  DatabaseView,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { tableKey } from "@uncutsql/core";
import { isRecord, stringList } from "@uncutsql/core/utils";

import { grammar } from "./grammar.ts";
import { writtenIntroducer } from "./lexer/strings.ts";
import { trivia } from "./lexer/trivia.ts";
import { mysqlCharsetRules } from "./model/charsets.ts";
import { constraintNames } from "./model/constraint-names.ts";
import { columnAttributeModel } from "./model/constraints.ts";
import {
  charsetOption,
  collationOption,
  relationIdentity,
  relationLabel,
} from "./model/identity.ts";
import { supportIndexes } from "./model/indexes.ts";
import { foldKey } from "./model/names.ts";
import { withoutDatabase } from "./model/views.ts";

/*
 * Turns the canonical model of a live database into a model that can be written (ADR 0065
 * Decision 11): restores the expressions the canonical model reduces to presence or `null`
 * (checks, generated columns, column defaults, functional index parts and view queries) and puts
 * the primary key and referential actions in their declared form. The texts are as the catalog
 * returns them (`CHECK_CLAUSE`, `GENERATION_EXPRESSION`, `COLUMN_DEFAULT`,
 * `STATISTICS.EXPRESSION`, `VIEW_DEFINITION` with `SHOW CREATE VIEW`), and the model says what each one is. A form that
 * cannot be restored exactly is refused.
 */

/** One catalog text. */
export interface DeparsedDefinition {
  readonly text: string;
  /** The caller's address of the object; a refusal of this text carries it. */
  readonly unit?: string;
}

/**
 * The catalog texts, by exact name and table identity, without folding. A text whose object the
 * model does not hold is ignored.
 */
export interface ExtractDefinitions {
  /** The clause of each `CHECK` constraint; `name` is the constraint. */
  readonly checks?: readonly (DeparsedDefinition & {
    readonly name: string;
    readonly table: TableIdentity;
  })[];
  /** The default or the generated expression of each column. */
  readonly columns?: readonly (DeparsedDefinition & {
    readonly column: string;
    readonly table: TableIdentity;
  })[];
  /** The expression of each functional index part; `position` counts the index's parts from 1. */
  readonly indexes?: readonly (DeparsedDefinition & {
    readonly name: string;
    readonly position: number;
    readonly table: TableIdentity;
  })[];
  /** The query of each view, with its `SHOW CREATE VIEW` text as `statement`. */
  readonly views?: readonly (DeparsedDefinition & {
    readonly statement?: string;
    readonly view: TableIdentity;
  })[];
}

/** The options of `restoreDefinitions`. */
export interface RestoreOptions {
  /** The exact `DATABASE()`, whose qualifier view queries lose. */
  readonly connectionDatabase?: string;
}

/** An object, or a part of one, that could not be restored. */
export interface DefinitionRefusal {
  readonly category: "unsupported";
  readonly detail: string;
  /** The table or view that `name` belongs to; absent for a database. */
  readonly identity?: TableIdentity;
  /**
   * `"character set"`, `"column type"`, `"check constraint"`, `"generated column expression"`,
   * `"column default"`, `"index expression"` or `"view definition"`.
   */
  readonly kind: string;
  /** The constraint, column or index of `identity`; absent for the table or view itself. */
  readonly member?: string;
  /**
   * The database, table or view (`relationLabel`), or the table's label + `"."` + the
   * constraint's, column's or index's name.
   */
  readonly name: string;
  /** The definition's unit, when one was read. */
  readonly unit?: string;
}

/** The model with its definitions, without the objects that were refused. */
export interface RestoredDefinitions {
  readonly model: DatabaseSchema;
  readonly refusals: readonly DefinitionRefusal[];
}

/** A restored value, or why its text is refused. */
type Restored<A> = Result.Result<A, string>;

/** One complete expression, with trivia. */
const expressionDocument = document(grammar.expression, trivia);

/** One complete column attribute, with trivia. */
const columnAttributeDocument = document(grammar.columnAttribute, trivia);

/** One complete query, with trivia. */
const queryDocument = document(grammar.query, trivia);

const missing = "no definition was read";

/** A grammar rule that reads one complete text. */
interface TextDocument<A> {
  readonly decode: (source: string) => Effect.Effect<A, { readonly message: string }>;
}

/** The catalog writes `?` for a character outside the Basic Multilingual Plane. */
const lost = "may stand for a character outside the Basic Multilingual Plane";

/** A database by name, or a table or view with the member refused in it. */
type Refused = string | { readonly identity: TableIdentity; readonly member?: string };

const refusal = (
  kind: string,
  target: Refused,
  detail: string,
  definition?: DeparsedDefinition,
): DefinitionRefusal => ({
  category: "unsupported",
  detail,
  kind,
  ...(typeof target === "string"
    ? { name: target }
    : target.member === undefined
      ? { identity: target.identity, name: relationLabel(target.identity) }
      : {
          identity: target.identity,
          member: target.member,
          name: `${relationLabel(target.identity)}.${target.member}`,
        }),
  ...(definition?.unit === undefined ? {} : { unit: definition.unit }),
});

/** Whether an AST holds a string literal whose value passes `matches`. */
const holdsString = (node: unknown, matches: (value: string) => boolean): boolean => {
  if (Array.isArray(node)) {
    return node.some((item) => holdsString(item, matches));
  }
  if (!isRecord(node)) {
    return false;
  }
  return node["_tag"] === "StringLiteral" && matches(String(node["value"]))
    ? true
    : Object.values(node).some((item) => holdsString(item, matches));
};

/** The AST of one complete `reader` text without a lost character; `what` names the form. */
const readText = <A>(
  reader: TextDocument<A>,
  what: string,
  definition: DeparsedDefinition | undefined,
): Effect.Effect<Restored<A>> =>
  definition === undefined
    ? Effect.succeed(Result.fail(missing))
    : Effect.map(Effect.result(reader.decode(definition.text)), (parsed): Restored<A> => {
        if (Result.isFailure(parsed)) {
          return Result.fail(
            `definition text is not one complete ${what}: ${parsed.failure.message}`,
          );
        }
        return holdsString(parsed.success, (value) => value.includes("?"))
          ? Result.fail(`a string literal holds "?", which ${lost}`)
          : Result.succeed(parsed.success);
      });

const withProperty = (constraint: Constraint, key: string, value: unknown): Constraint => ({
  ...constraint,
  properties: { ...constraint.properties, [key]: value as SchemaValue },
});

const restoreExpression = (
  constraint: Constraint,
  definition: DeparsedDefinition,
): Effect.Effect<Restored<Constraint>> =>
  Effect.map(
    readText(expressionDocument, "expression", definition),
    (parsed): Restored<Constraint> => {
      if (Result.isFailure(parsed)) {
        return Result.fail(parsed.failure);
      }
      if (constraint.kind === "Default" && parsed.success._tag === "NullLiteral") {
        return Result.fail("null default expression restoration is not supported");
      }
      return Result.succeed(withProperty(constraint, "expression", parsed.success));
    },
  );

/** The column attribute `DEFAULT text`. */
const readDefault = (text: string) =>
  Effect.result(columnAttributeDocument.decode(`DEFAULT ${text}`));

/** A `NOW` default text is the operand of `DEFAULT`, with the precision the model holds. */
const restoreNow = (constraint: Constraint, text: string): Effect.Effect<Restored<Constraint>> =>
  Effect.map(readDefault(text), (parsed): Restored<Constraint> => {
    if (Result.isFailure(parsed)) {
      return Result.fail(
        `definition text is not one complete DEFAULT operand: ${parsed.failure.message}`,
      );
    }
    const attribute = parsed.success;
    if (attribute._tag !== "Default" || !("now" in attribute)) {
      return Result.fail("default text is not a NOW default");
    }
    const precision = columnAttributeModel(attribute)!.properties["now"];
    return precision === constraint.properties["now"]
      ? Result.succeed(constraint)
      : Result.fail(
          `default precision ${String(precision)} does not match modeled precision ${String(constraint.properties["now"])}`,
        );
  });

/** The column types whose literal default the catalog writes as a number. */
const numberDefaultTypes = new Set([
  "bigint",
  "boolean",
  "decimal",
  "double",
  "float",
  "int",
  "mediumint",
  "smallint",
  "tinyint",
  "year",
]);

/** The column types whose literal default the catalog writes as the bare text of a string. */
const stringDefaultTypes = new Set([
  "char",
  "date",
  "datetime",
  "enum",
  "longtext",
  "mediumtext",
  "set",
  "text",
  "time",
  "tinytext",
  "varchar",
]);

const binaryDefault =
  "the catalog writes a binary default in hexadecimal, which the grammar does not read yet";

/** Why a literal default of a column type is not restored. */
const refusedDefaultTypes: Readonly<Record<string, string>> = {
  binary: binaryDefault,
  timestamp: "a literal TIMESTAMP default is read in the session's time_zone",
  varbinary: binaryDefault,
};

/** A literal default from the bare value the catalog writes, read by the column's type. */
const restoreLiteral = (
  constraint: Constraint,
  text: string,
  type: string,
): Effect.Effect<Restored<Constraint>> => {
  const literal = (value: unknown): Restored<Constraint> =>
    Result.succeed(withProperty(constraint, "literal", value));
  if (stringDefaultTypes.has(type)) {
    return Effect.succeed(
      text.includes("?")
        ? Result.fail(`the default holds "?", which ${lost}`)
        : literal({ _tag: "StringLiteral", value: text }),
    );
  }
  if (!numberDefaultTypes.has(type)) {
    return Effect.succeed(
      Result.fail(
        refusedDefaultTypes[type] ?? `a literal default of a ${type} column is not supported`,
      ),
    );
  }
  return Effect.map(readDefault(text), (parsed): Restored<Constraint> => {
    const attribute = Result.getOrUndefined(parsed);
    return attribute?._tag === "Default" &&
      "literal" in attribute &&
      attribute.literal._tag === "NumericLiteral"
      ? literal(attribute.literal)
      : Result.fail("default text is not a signed number");
  });
};

/** The name of a column's data type. */
const typeName = (column: DatabaseColumn): string =>
  isRecord(column.dataType) ? String(column.dataType["name"]) : "";

const restoreColumnConstraint = (
  column: DatabaseColumn,
  constraint: Constraint,
  definition: DeparsedDefinition,
): Effect.Effect<Restored<Constraint>> => {
  if (constraint.kind === "Default") {
    if (Object.hasOwn(constraint.properties, "literal")) {
      return restoreLiteral(constraint, definition.text, typeName(column));
    }
    if (Object.hasOwn(constraint.properties, "now")) {
      return restoreNow(constraint, definition.text);
    }
  }
  return restoreExpression(constraint, definition);
};

/** Why the charset pair of a model value is not in MySQL's table, when it has one. */
const charsetProblem = (charset: unknown, collation: unknown): string | undefined =>
  (charset === undefined && collation === undefined) ||
  mysqlCharsetRules.isCanonicalPair(charset, collation)
    ? undefined
    : `character set ${String(charset)} with collation ${String(collation)} is not supported`;

const optionsProblem = (options: DatabaseTable["options"]): string | undefined =>
  charsetProblem(options?.[charsetOption], options?.[collationOption]);

/** The charset pairs and `enum` or `set` members of a table that cannot be written. */
const tableRefusals = (table: DatabaseTable): DefinitionRefusal[] => {
  const refusals: DefinitionRefusal[] = [];
  const pair = optionsProblem(table.options);
  if (pair !== undefined) {
    refusals.push(refusal("character set", { identity: table.identity }, pair));
  }
  for (const column of table.columns) {
    if (!isRecord(column.dataType)) {
      continue;
    }
    const target = { identity: table.identity, member: column.name };
    const { charset, collation, values } = column.dataType;
    const problem = charsetProblem(charset, collation);
    if (problem !== undefined) {
      refusals.push(refusal("character set", target, problem));
    }
    if (stringList(values).some((value) => value.includes("?"))) {
      refusals.push(
        refusal(
          "column type",
          target,
          `a member of the ${typeName(column)} holds "?", which ${lost}`,
        ),
      );
    }
  }
  return refusals;
};

/** The exact identity of a check or a column. */
const memberKey = (table: TableIdentity, name: string): string =>
  JSON.stringify([tableKey(table), name]);

const partKey = (table: TableIdentity, name: string, position: number): string =>
  JSON.stringify([tableKey(table), name, position]);

/** The full columns of an index, folded; an expression or prefix part is no column. */
const fullColumns = (index: DatabaseIndex): readonly (string | undefined)[] =>
  index.terms.map((term) =>
    isRecord(term) && typeof term["column"] === "string" && term["length"] === undefined
      ? foldKey(term["column"])
      : undefined,
  );

/**
 * Whether a foreign key needs one of the refused indexes of `table`, so that the table cannot be
 * written without them: one of its own foreign keys is left without an index, or a foreign key of
 * `tables` references exactly the columns of a refused unique index.
 */
export const foreignKeyNeedsIndex = (
  table: DatabaseTable,
  refused: readonly DatabaseIndex[],
  tables: readonly DatabaseTable[],
): boolean => {
  const gone = new Set(refused.map((index) => index.key));
  const indexes = (table.indexes ?? []).filter((index) => !gone.has(index.key));
  if (supportIndexes({ ...table, indexes }).length > 0) {
    return true;
  }
  const unique = new Set(
    refused.filter((index) => index.unique).map((index) => JSON.stringify(fullColumns(index))),
  );
  const target = tableKey(table.identity);
  return tables.some((other) =>
    other.constraints.some(({ kind, properties }) => {
      if (kind !== "ForeignKey") {
        return false;
      }
      const database = properties["database"] as string | undefined;
      return (
        tableKey(relationIdentity(database, String(properties["table"]))) === target &&
        unique.has(JSON.stringify(stringList(properties["referencedColumns"]).map(foldKey)))
      );
    }),
  );
};

/** The catalog texts by the object each one restores; the last text of an object wins. */
interface Texts {
  readonly checks: ReadonlyMap<string, DeparsedDefinition>;
  readonly columns: ReadonlyMap<string, DeparsedDefinition>;
  readonly indexes: ReadonlyMap<string, DeparsedDefinition>;
  readonly views: ReadonlyMap<string, NonNullable<ExtractDefinitions["views"]>[number]>;
}

const byKey = <T extends DeparsedDefinition>(
  items: readonly T[] | undefined,
  key: (item: T) => string,
): ReadonlyMap<string, T> => new Map((items ?? []).map((item) => [key(item), item]));

/** An index with its functional parts restored, or the refusal of the first one that is not. */
const restoreIndex = (
  table: DatabaseTable,
  index: DatabaseIndex,
  texts: Texts,
): Effect.Effect<Result.Result<DatabaseIndex, DefinitionRefusal>> =>
  Effect.gen(function* () {
    const terms: SchemaValue[] = [];
    for (const [offset, term] of index.terms.entries()) {
      if (!isRecord(term) || term["expression"] === undefined) {
        terms.push(term);
        continue;
      }
      const definition = texts.indexes.get(partKey(table.identity, index.name, offset + 1));
      const parsed = yield* readText(expressionDocument, "expression", definition);
      if (Result.isFailure(parsed)) {
        return Result.fail(
          refusal(
            "index expression",
            { identity: table.identity, member: index.name },
            parsed.failure,
            definition,
          ),
        );
      }
      terms.push({ ...term, expression: parsed.success as unknown as SchemaValue });
    }
    return Result.succeed({ ...index, terms });
  });

/** The primary key first and without its name, and no `NO ACTION`: neither is stored. */
const declaredConstraints = (constraints: readonly Constraint[]): readonly Constraint[] =>
  constraints
    .map((constraint): Constraint => {
      if (constraint.kind === "PrimaryKey") {
        const { name: _name, ...properties } = constraint.properties;
        return { ...constraint, properties };
      }
      if (constraint.kind !== "ForeignKey") {
        return constraint;
      }
      return {
        ...constraint,
        properties: Object.fromEntries(
          Object.entries(constraint.properties).filter(
            ([key, value]) =>
              !((key === "onDelete" || key === "onUpdate") && value === "NO ACTION"),
          ),
        ),
      };
    })
    .toSorted(
      (left, right) => Number(right.kind === "PrimaryKey") - Number(left.kind === "PrimaryKey"),
    );

/**
 * Restores one table: its checks, its columns in order, then its indexes. `table` is absent when
 * something refuses it.
 */
const restoreTable = (
  table: DatabaseTable,
  tables: readonly DatabaseTable[],
  texts: Texts,
): Effect.Effect<{ refusals: DefinitionRefusal[]; table?: DatabaseTable }> =>
  Effect.gen(function* () {
    const refusals = tableRefusals(table);
    const replacements = new Map<Constraint, Constraint>();

    const read = (
      kind: string,
      name: string,
      constraint: Constraint,
      definition: DeparsedDefinition | undefined,
      restore: (definition: DeparsedDefinition) => Effect.Effect<Restored<Constraint>>,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const restored: Restored<Constraint> =
          definition === undefined ? Result.fail(missing) : yield* restore(definition);
        if (Result.isSuccess(restored)) {
          replacements.set(constraint, restored.success);
          return;
        }
        refusals.push(
          refusal(kind, { identity: table.identity, member: name }, restored.failure, definition),
        );
      });

    for (const named of constraintNames(table)) {
      if (named.kind === "Check") {
        yield* read(
          "check constraint",
          named.name,
          named.constraint,
          texts.checks.get(memberKey(table.identity, named.name)),
          (definition) => restoreExpression(named.constraint, definition),
        );
      }
    }
    for (const column of table.columns) {
      for (const constraint of column.constraints) {
        if (constraint.kind === "Generated" || constraint.kind === "Default") {
          yield* read(
            constraint.kind === "Generated" ? "generated column expression" : "column default",
            column.name,
            constraint,
            texts.columns.get(memberKey(table.identity, column.name)),
            (definition) => restoreColumnConstraint(column, constraint, definition),
          );
        }
      }
    }
    let dropped = refusals.length > 0;

    const indexes: DatabaseIndex[] = [];
    const refused: { index: DatabaseIndex; refusal: DefinitionRefusal }[] = [];
    for (const index of table.indexes ?? []) {
      const restored = yield* restoreIndex(table, index, texts);
      if (Result.isSuccess(restored)) {
        indexes.push(restored.success);
      } else {
        refused.push({ index, refusal: restored.failure });
      }
    }
    const needed =
      refused.length > 0 &&
      foreignKeyNeedsIndex(
        table,
        refused.map((item) => item.index),
        tables,
      );
    dropped ||= needed;
    for (const item of refused) {
      refusals.push(
        needed
          ? {
              ...item.refusal,
              detail: `${item.refusal.detail}; a foreign key needs the index, so its table is left out`,
            }
          : item.refusal,
      );
    }
    if (dropped) {
      return { refusals };
    }

    const restore = (item: Constraint): Constraint => replacements.get(item) ?? item;
    const { indexes: _indexes, ...rest } = table;
    return {
      refusals,
      table: {
        ...rest,
        columns: table.columns.map((column) => ({
          ...column,
          constraints: column.constraints.map(restore),
        })),
        constraints: declaredConstraints(table.constraints.map(restore)),
        ...(indexes.length ? { indexes } : {}),
      },
    };
  });

/**
 * Why the string literals of a view query cannot be written. The query text of the catalog drops
 * charset introducers, so the view's `statement` says whether a literal had one.
 */
const introducerProblem = (query: unknown, statement: string | undefined): string | undefined => {
  if (!holdsString(query, () => true)) {
    return undefined;
  }
  if (statement === undefined) {
    return "the charset introducers of its string literals cannot be checked without its SHOW CREATE VIEW statement";
  }
  const introducer = writtenIntroducer(statement);
  return introducer === undefined
    ? undefined
    : `SHOW CREATE VIEW writes the charset introducer ${introducer}, which the grammar does not read yet`;
};

/** A view with its query restored, without the connection database's qualifier. */
const restoreView = (
  view: DatabaseView,
  texts: Texts,
  connectionDatabase: string | undefined,
): Effect.Effect<Result.Result<DatabaseView, DefinitionRefusal>> => {
  const definition = texts.views.get(tableKey(view.identity));
  const refuse = (detail: string) =>
    Result.fail(refusal("view definition", { identity: view.identity }, detail, definition));
  return Effect.map(readText(queryDocument, "query", definition), (parsed) => {
    if (Result.isFailure(parsed)) {
      return refuse(parsed.failure);
    }
    const problem = introducerProblem(parsed.success, definition?.statement);
    return problem === undefined
      ? Result.succeed({
          ...view,
          query: (connectionDatabase === undefined
            ? parsed.success
            : withoutDatabase(parsed.success, connectionDatabase)) as unknown as SchemaValue,
        })
      : refuse(problem);
  });
};

/**
 * Puts the definitions into a canonical model, in its declared form. A text the subset rejects, a
 * missing one or a form that cannot be restored exactly yields a refusal and drops its object:
 * the database for its charset pair, the view for its query, the index alone for a functional
 * part unless a foreign key needs it, and otherwise the whole table. What depends on a dropped
 * object stays in the model. The inputs are not mutated.
 */
export const restoreDefinitions = (
  model: DatabaseSchema,
  definitions: ExtractDefinitions,
  options: RestoreOptions = {},
): Effect.Effect<RestoredDefinitions> =>
  Effect.gen(function* () {
    const texts: Texts = {
      checks: byKey(definitions.checks, (item) => memberKey(item.table, item.name)),
      columns: byKey(definitions.columns, (item) => memberKey(item.table, item.column)),
      indexes: byKey(definitions.indexes, (item) => partKey(item.table, item.name, item.position)),
      views: byKey(definitions.views, (item) => tableKey(item.view)),
    };
    const refusals: DefinitionRefusal[] = [];
    const namespaces: DatabaseNamespace[] = [];
    for (const namespace of model.namespaces ?? []) {
      const problem = optionsProblem(namespace.options);
      if (problem === undefined) {
        namespaces.push(namespace);
      } else {
        refusals.push(refusal("character set", namespace.name, problem));
      }
    }
    const tables: DatabaseTable[] = [];
    for (const table of model.tables) {
      const restored = yield* restoreTable(table, model.tables, texts);
      refusals.push(...restored.refusals);
      if (restored.table !== undefined) {
        tables.push(restored.table);
      }
    }
    const views: DatabaseView[] = [];
    for (const view of model.views ?? []) {
      const restored = yield* restoreView(view, texts, options.connectionDatabase);
      if (Result.isSuccess(restored)) {
        views.push(restored.success);
      } else {
        refusals.push(restored.failure);
      }
    }
    const { namespaces: _namespaces, views: _views, ...rest } = model;
    return {
      model: {
        ...rest,
        ...(model.namespaces === undefined ? {} : { namespaces }),
        tables,
        ...(views.length ? { views } : {}),
      },
      refusals,
    };
  });
