// The dialect side of `extract` (ADR 0031 Decisions 5 and 6): deparsed definitions are parsed back
// into the canonical model, and the model is written as the parts of the output layout.
import { Effect, Result } from "effect";

import { document, EncodeError, repeat } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";
import { functionKey, orderSchemaDocuments, tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseCollation,
  DatabaseColumn,
  DatabaseDomain,
  DatabaseFunction,
  DatabaseIndex,
  DatabasePublication,
  DatabaseSchema,
  DatabaseStatistics,
  DatabaseTable,
  DatabaseTrigger,
  DatabaseView,
  SchemaDiffError,
  SchemaValue,
} from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import { withoutSubqueries } from "./codecs/expression/postgresql-members.ts";
import type { Expression } from "./codecs/expression/types.ts";
import { punctuation } from "./codecs/lexical.ts";
import type { ClassItem } from "./codecs/operator-class.ts";
import type { Statement } from "./codecs/schema.ts";
import { isUserTypeName } from "./codecs/type-name.ts";
import type { TypeName } from "./codecs/type-name.ts";
import { fromDatabaseSchema } from "./database.ts";
import { grammar, schema } from "./grammar.ts";
import { trivia } from "./lexer/trivia.ts";
import { derivedKeyName, identitySequences, namedConstraints } from "./migration/names.ts";
import { hasOwnIndex } from "./model/constraints.ts";
import type { DataType } from "./model/data-type.ts";
import { modelUserTypes } from "./model/enums.ts";
import { resolveExtensionTypes } from "./model/extensions/types.ts";
import type { ExtensionScope } from "./model/extensions/types.ts";
import { lateFunctionKeys, typeValue } from "./model/functions.ts";
import { defaultNamespace, relationIdentity } from "./model/identity.ts";
import { indexModel } from "./model/indexes.ts";
import { indexWritings, writingKey } from "./model/partition-index-writing.ts";
import type { IndexWriting } from "./model/partition-index-writing.ts";
import { keyParents } from "./model/partition-indexes.ts";
import { partitionKeyModel } from "./model/partitioning.ts";
import { partitionLinkOf } from "./model/partitions.ts";
import { transformId } from "./model/routine-transforms.ts";
import { nextvalDefault, sequenceFunctionCalls } from "./model/sequences.ts";
import { serialColumns } from "./model/serial.ts";
import { withoutQualifiers } from "./model/statistics.ts";
import { parametersOption, partitionByOption, tablespaceOption } from "./model/table-options.ts";
import { viewIndexes } from "./model/view-indexes.ts";
import {
  columnDefaultsKey,
  isMaterialized,
  resolveQuery,
  viewDefaults,
  viewIndexesOption,
} from "./model/views.ts";
import { schemaDependencies } from "./schema-dependencies.ts";

// ---------------------------------------------------------------------------
// Definitions.

/** One deparsed text, read under `search_path = pg_catalog`. */
export interface DeparsedDefinition {
  readonly text: string;
  /** The caller's address of the object; a refusal of this text carries it. */
  readonly unit?: string;
}

interface RelationName {
  readonly name: string;
  readonly schema: string;
}

interface MemberName extends RelationName {
  readonly table: string;
}

/**
 * The deparsed texts of the definitions that the canonical model reduces to presence or `null`.
 * Names are exact catalog names. A text whose object the model does not hold is ignored.
 */
export interface ExtractDefinitions {
  /** `pg_get_constraintdef` of each `CHECK` constraint; `name` is the constraint. */
  readonly checks?: readonly (DeparsedDefinition & MemberName)[];
  /** The properties of each collation (ADR 0057 Decision 5.10), as `pg_collation` states them. */
  readonly collations?: readonly (CollationProperties & RelationName)[];
  /** `pg_get_expr(adbin, adrelid)` of each column default or generated expression. */
  readonly columns?: readonly (DeparsedDefinition &
    Omit<MemberName, "name"> & { readonly column: string })[];
  /** `pg_get_constraintdef` of each domain `CHECK` constraint; `name` is the domain. */
  readonly domainChecks?: readonly (DeparsedDefinition &
    RelationName & { readonly constraint: string })[];
  /** `pg_get_expr(typdefaultbin, 0)` of each domain with a default; `name` is the domain. */
  readonly domainDefaults?: readonly (DeparsedDefinition & RelationName)[];
  /**
   * `pg_get_function_sqlbody` of each routine with a SQL-standard body (`RETURN expression` or
   * `BEGIN ATOMIC … END`), by the `functionKey` of the routine in the model.
   */
  readonly functionBodies?: readonly (DeparsedDefinition & { readonly key: string })[];
  /**
   * `pg_get_expr(proargdefaults, 0)` of each function with argument defaults, by the `functionKey`
   * of the function in the model.
   */
  readonly functions?: readonly (DeparsedDefinition & { readonly key: string })[];
  /** `pg_get_indexdef` of each index, a whole statement; `name` is the index. */
  readonly indexes?: readonly (DeparsedDefinition & RelationName)[];
  /** `pg_get_partkeydef` of each partitioned table, such as `RANGE (a, (b + 1))`; `name` is the table. */
  readonly partitionKeys?: readonly (DeparsedDefinition & RelationName)[];
  /**
   * `pg_get_expr(prqual, prrelid)` of each published table with a row filter; `name` is the
   * publication.
   */
  readonly publications?: readonly (DeparsedDefinition & MemberName)[];
  /** `pg_get_statisticsobjdef` of each statistics object, a whole statement; `name` is the object. */
  readonly statistics?: readonly (DeparsedDefinition & RelationName)[];
  /** `pg_get_triggerdef` of each trigger, a whole statement; `name` is the trigger. */
  readonly triggers?: readonly (DeparsedDefinition & MemberName)[];
  /** `pg_get_viewdef` of each view and materialized view. */
  readonly views?: readonly (DeparsedDefinition & RelationName)[];
}

/**
 * What `pg_collation` holds of a collation: the provider as a word, the locale of `icu` and
 * `builtin`, `LC_COLLATE` and `LC_CTYPE` of `libc`, determinism and ICU rules.
 */
export interface CollationProperties {
  readonly collate: string | null;
  readonly ctype: string | null;
  readonly deterministic: boolean;
  readonly locale: string | null;
  readonly provider: "builtin" | "icu" | "libc";
  readonly rules: string | null;
}

/** A definition that the subset rejects; an `ExtractOmission` of core with the caller's `unit`. */
export interface DefinitionRefusal {
  readonly category: "unsupported";
  readonly detail: string;
  /** For example "view definition", "column default". */
  readonly kind: string;
  /** Qualified catalog name: schema.object, then the sub-object. */
  readonly name: string;
  readonly unit?: string;
}

export interface RestoredDefinitions {
  /** The model with its definitions, without the objects whose definition was refused. */
  readonly model: DatabaseSchema;
  readonly refusals: readonly DefinitionRefusal[];
}

type Properties = { [key: string]: SchemaValue };

const value = (item: unknown): SchemaValue => item as SchemaValue;

const unsupportedSyntax = /^Expected supported syntax \((.*)\) at \d+:\d+, found /s;

/** Why a text is refused, as a `Result` failure. */
type Parsed<A> = Result.Result<A, string>;

const parse = <A>(codec: Codec<A>, text: string): Effect.Effect<Parsed<A>> =>
  document(codec, trivia)
    .decode(text)
    .pipe(
      Effect.map((parsed): Parsed<A> => Result.succeed(parsed)),
      Effect.catch((error: ParseError) =>
        Effect.succeed<Parsed<A>>(
          Result.fail(unsupportedSyntax.exec(error.message)?.[1] ?? error.message),
        ),
      ),
    );

const defaultExpression = withoutSubqueries(grammar.defaultExpression, "DEFAULT expressions");

const argumentDefaults: Codec<readonly Expression[]> = repeat(defaultExpression, {
  min: 1,
  separator: punctuation(","),
});

/** The sequence functions of `node`, which only a whole column default can call (ADR 0022). */
const sequenceProblem = (node: unknown): string | undefined => {
  const [name] = sequenceFunctionCalls(node);
  return name === undefined
    ? undefined
    : `${name} is not supported: ${name === "nextval" ? "only a whole column default can call nextval" : `${name} reads or changes session state`}`;
};

const checked = <A>(parsed: Parsed<A>): Parsed<A> =>
  Result.flatMap(parsed, (node) => {
    const problem = sequenceProblem(node);
    return problem === undefined ? Result.succeed(node) : Result.fail(problem);
  });

const byName = <A>(items: readonly A[] | undefined, key: (item: A) => string) =>
  new Map((items ?? []).map((item) => [key(item), item]));

const memberKey = (schemaName: string, table: string, name: string) =>
  JSON.stringify([schemaName, table, name]);

const relationKey = (schemaName: string, name: string) => JSON.stringify([schemaName, name]);

const missing = "no definition was read";

/**
 * Puts the definitions into a canonical model: defaults, generated expressions, `CHECK`
 * expressions, index terms and predicates, view queries, function argument defaults and trigger
 * `WHEN` conditions. Each text is parsed with the codec the subset reads at that position, and
 * its values take the form `toDatabaseSchema` gives them. A text the subset rejects, or a missing
 * one, yields a refusal and drops its object: the table for a default, a generated expression or
 * a `CHECK` constraint. What depends on a dropped object stays in the model.
 */
export const restoreDefinitions = (
  model: DatabaseSchema,
  definitions: ExtractDefinitions,
): Effect.Effect<RestoredDefinitions> =>
  Effect.gen(function* () {
    const refusals: DefinitionRefusal[] = [];
    const refuse = (
      kind: string,
      names: readonly string[],
      detail: string,
      definition: DeparsedDefinition | undefined,
    ): undefined => {
      refusals.push({
        category: "unsupported",
        detail,
        kind,
        name: names.join("."),
        ...(definition?.unit === undefined ? {} : { unit: definition.unit }),
      });
      return undefined;
    };
    const extensions = [...(model.extensions ?? []), ...(model.externals?.extensions ?? [])];
    const extensionScope: ExtensionScope = {
      declared: (name) => extensions.some((item) => item.name === name),
      earlier: (name) => extensions.find((item) => item.name === name),
    };
    // Under `pg_catalog` every user name is qualified, so only type names need their model form.
    const modelForm = <A>(node: A): A =>
      modelUserTypes(resolveExtensionTypes(node, extensionScope).statement);

    /** The value of `definition`, or `undefined` after refusing it. */
    const read = <A>(
      kind: string,
      names: readonly string[],
      definition: DeparsedDefinition | undefined,
      codec: Codec<A>,
    ): Effect.Effect<A | undefined> =>
      definition === undefined
        ? Effect.sync(() => refuse(kind, names, missing, definition))
        : Effect.map(parse(codec, definition.text), (parsed) => {
            const result = checked(parsed);
            return Result.isFailure(result)
              ? refuse(kind, names, result.failure, definition)
              : modelForm(result.success);
          });

    const columnTexts = byName(definitions.columns, (item) =>
      memberKey(item.schema, item.table, item.column),
    );
    const checkTexts = byName(definitions.checks, (item) =>
      memberKey(item.schema, item.table, item.name),
    );
    const indexTexts = byName(definitions.indexes, (item) => relationKey(item.schema, item.name));
    const partitionKeyTexts = byName(definitions.partitionKeys, (item) =>
      relationKey(item.schema, item.name),
    );
    const viewTexts = byName(definitions.views, (item) => relationKey(item.schema, item.name));
    const functionTexts = byName(definitions.functions, (item) => item.key);
    const functionBodyTexts = byName(definitions.functionBodies, (item) => item.key);
    const statisticsTexts = byName(definitions.statistics, (item) =>
      relationKey(item.schema, item.name),
    );
    const publicationTexts = byName(definitions.publications, (item) =>
      memberKey(item.schema, item.table, item.name),
    );
    const triggerTexts = byName(definitions.triggers, (item) =>
      memberKey(item.schema, item.table, item.name),
    );

    /** A column default or generated expression as a constraint, or `undefined` once refused. */
    const columnExpression = (
      [schemaName, tableName, columnName]: readonly [string, string, string],
      constraint: Constraint,
    ): Effect.Effect<Constraint | undefined> =>
      Effect.gen(function* () {
        const generated = constraint.kind === "Generated";
        const kind = generated ? "generated column expression" : "column default";
        const names = [schemaName, tableName, columnName];
        const definition = columnTexts.get(memberKey(schemaName, tableName, columnName));
        if (definition === undefined) {
          return refuse(kind, names, missing, definition);
        }
        const storage = String(constraint.properties["storage"] ?? "STORED");
        const parsed = yield* parse(
          grammar.columnConstraint,
          generated
            ? `GENERATED ALWAYS AS (${definition.text}) ${storage}`
            : `DEFAULT ${definition.text}`,
        );
        if (Result.isFailure(parsed)) {
          return refuse(kind, names, parsed.failure, definition);
        }
        const item = parsed.success;
        if (item._tag !== (generated ? "Generated" : "Default")) {
          return refuse(kind, names, "it is not an expression", definition);
        }
        const expression = (item as { readonly expression: Expression }).expression;
        if (!generated) {
          const found = nextvalDefault(expression);
          if (found.kind === "unbound") {
            return refuse(kind, names, `it calls nextval, but ${found.reason}`, definition);
          }
          if (found.kind === "sequence") {
            return {
              ...constraint,
              properties: {
                ...constraint.properties,
                expression: value({ _tag: "NextValue", sequence: found.sequence }),
              },
            };
          }
        }
        const problem = sequenceProblem(expression);
        return problem === undefined
          ? {
              ...constraint,
              properties: { ...constraint.properties, expression: value(modelForm(expression)) },
            }
          : refuse(kind, names, problem, definition);
      });

    const checkConstraint = (
      table: DatabaseTable,
      constraint: Constraint,
    ): Effect.Effect<Constraint | undefined> =>
      Effect.gen(function* () {
        const schemaName = table.identity.schema!;
        const name = String(constraint.properties["name"]);
        const names = [schemaName, table.name, name];
        const definition = checkTexts.get(memberKey(schemaName, table.name, name));
        const item = yield* read("check constraint", names, definition, grammar.tableConstraint);
        if (item === undefined) {
          return undefined;
        }
        return item._tag === "Check"
          ? {
              ...constraint,
              properties: { ...constraint.properties, expression: value(item.expression) },
            }
          : refuse("check constraint", names, "it is not a CHECK constraint", definition);
      });

    const restoreIndex = (
      schemaName: string,
      typeOf: (name: string) => DataType | undefined,
      index: DatabaseIndex,
    ): Effect.Effect<DatabaseIndex | undefined> =>
      Effect.gen(function* () {
        const names = [schemaName, index.name];
        const definition = indexTexts.get(relationKey(schemaName, index.name));
        const statement = yield* read("index definition", names, definition, grammar.createIndex);
        if (statement === undefined) {
          return undefined;
        }
        const parsed = indexModel({ ...statement, name: index.name }, typeOf);
        // The definition also holds the storage parameters and the tablespace (ADR 0056 Decision 2).
        const stored = Object.fromEntries(
          Object.entries(parsed.options ?? {}).filter(
            ([key]) => key === parametersOption || key === tablespaceOption,
          ),
        );
        return {
          ...index,
          ...(Object.keys(stored).length === 0 ? {} : { options: { ...index.options, ...stored } }),
          terms: parsed.terms,
          where: parsed.where,
        };
      });

    /** The `postgresql:partitionBy` of a partitioned table, with its expressions (ADR 0056 Decision 5.11). */
    const restorePartitionKey = (table: DatabaseTable): Effect.Effect<DatabaseTable | undefined> =>
      Effect.gen(function* () {
        if (table.options?.[partitionByOption] === undefined) {
          return table;
        }
        const schemaName = table.identity.schema!;
        const names = [schemaName, table.name];
        const definition = partitionKeyTexts.get(relationKey(schemaName, table.name));
        const kind = "partition key";
        // `pg_get_partkeydef` is the clause of `PARTITION BY`, read as such in a `CREATE TABLE`.
        const statement = yield* read(
          kind,
          names,
          definition && {
            ...definition,
            text: `CREATE TABLE t (x integer) PARTITION BY ${definition.text}`,
          },
          grammar.createTable,
        );
        if (statement === undefined) {
          return undefined;
        }
        if (statement.partitionBy === undefined) {
          return refuse(kind, names, "it is not a partition key", definition);
        }
        const key = partitionKeyModel(statement.partitionBy, table, (expression) => expression);
        return "problem" in key
          ? refuse(kind, names, key.problem.reason, definition)
          : { ...table, options: { ...table.options, [partitionByOption]: key.value } };
      });

    const restoreTable = (original: DatabaseTable): Effect.Effect<DatabaseTable | undefined> =>
      Effect.gen(function* () {
        const keyed = yield* restorePartitionKey(original);
        if (keyed === undefined) {
          return undefined;
        }
        const table = keyed;
        let refused = false;
        const keep = (original: Constraint, restored: Constraint | undefined): Constraint => {
          refused ||= restored === undefined;
          return restored ?? original;
        };
        const columns = yield* Effect.forEach(table.columns, (column) =>
          Effect.map(
            Effect.forEach(column.constraints, (constraint) =>
              constraint.kind === "Default" || constraint.kind === "Generated"
                ? Effect.map(
                    columnExpression([table.identity.schema!, table.name, column.name], constraint),
                    (restored) => keep(constraint, restored),
                  )
                : Effect.succeed(constraint),
            ),
            (constraints): DatabaseColumn => ({ ...column, constraints }),
          ),
        );
        const constraints = yield* Effect.forEach(table.constraints, (constraint) =>
          constraint.kind === "Check"
            ? Effect.map(checkConstraint(table, constraint), (restored) =>
                keep(constraint, restored),
              )
            : Effect.succeed(withReplayedName(table, constraint)),
        );
        if (refused) {
          return undefined;
        }
        if (table.indexes === undefined) {
          return { ...table, columns, constraints };
        }
        const indexes = present(
          yield* Effect.forEach(table.indexes, (index) =>
            restoreIndex(
              table.identity.schema!,
              (name) =>
                table.columns.find((column) => column.name === name)?.dataType as unknown as
                  | DataType
                  | undefined,
              index,
            ),
          ),
        );
        const { indexes: _indexes, ...rest } = table;
        return { ...rest, columns, constraints, ...(indexes.length ? { indexes } : {}) };
      });

    const restoreView = (view: DatabaseView): Effect.Effect<DatabaseView | undefined> => {
      const schemaName = view.identity.schema!;
      const definition = viewTexts.get(relationKey(schemaName, view.name));
      return Effect.flatMap(
        read(
          `${isMaterialized(view) ? "materialized view" : "view"} definition`,
          [schemaName, view.name],
          // `pg_get_viewdef` ends the query with a semicolon.
          definition && { ...definition, text: definition.text.trimEnd().replace(/;$/, "") },
          grammar.query,
        ),
        (query) =>
          Effect.gen(function* () {
            if (query === undefined) {
              return undefined;
            }
            // The defaults of a view column (ADR 0061 Decision 3.5), restored as a table's are.
            const defaults = viewDefaults(view);
            const restored: Record<string, SchemaValue> = {};
            for (const [column, constraint] of Object.entries(defaults)) {
              const found = yield* columnExpression([schemaName, view.name, column], constraint);
              if (found === undefined) {
                return undefined;
              }
              restored[column] = found as unknown as SchemaValue;
            }
            // The indexes of a materialized view (ADR 0061 Decision 5.2), restored as a table's are; the
            // types of its columns are not known here, so a class is kept as the catalog wrote it.
            const indexes = present(
              yield* Effect.forEach(viewIndexes(view), (index) =>
                restoreIndex(schemaName, () => undefined, index),
              ),
            );
            const { [viewIndexesOption]: _indexes, ...kept } = view.options ?? {};
            const options =
              Object.keys(restored).length === 0 && indexes.length === 0
                ? view.options
                : {
                    ...kept,
                    ...(Object.keys(restored).length === 0
                      ? {}
                      : { [columnDefaultsKey]: restored }),
                    ...(indexes.length === 0
                      ? {}
                      : { [viewIndexesOption]: indexes as unknown as SchemaValue }),
                  };
            return {
              ...view,
              ...(options === undefined ? {} : { options }),
              query: value(resolveQuery(query)),
            };
          }),
      );
    };

    /**
     * `node` with each user type read as an enum given the kind the model declares for it
     * (composite or domain): a text names a type, not its kind.
     */
    const declaredKinds = (node: unknown): unknown => {
      if (Array.isArray(node)) {
        return node.map(declaredKinds);
      }
      if (!isRecord(node)) {
        return node;
      }
      if (node["kind"] === "enum" && typeof node["name"] === "string") {
        const same = (item: {
          readonly identity: { readonly schema?: string };
          readonly name: string;
        }) => item.name === node["name"] && item.identity.schema === node["schema"];
        const kind = (model.domains ?? []).some(same)
          ? "domain"
          : (model.types ?? []).some((item) => same(item) && item.kind === "composite")
            ? "composite"
            : "enum";
        return { ...node, kind };
      }
      return Object.fromEntries(
        Object.entries(node).map(([key, item]) => [key, declaredKinds(item)]),
      );
    };

    /** The routine with the SQL-standard body the catalog holds, or `undefined` once refused. */
    const restoreSqlBody = (fn: DatabaseFunction): Effect.Effect<DatabaseFunction | undefined> =>
      Effect.gen(function* () {
        const key = fn.definition["returnBody"] === null ? "returnBody" : "atomicBody";
        if (fn.definition[key] !== null) {
          return fn;
        }
        const names = [fn.identity.schema!, fn.name];
        const definition = functionBodyTexts.get(functionKey(fn));
        const procedure = fn.definition["kind"] === "procedure";
        const statement = yield* read(
          "function body",
          names,
          definition && {
            ...definition,
            text: `CREATE ${procedure ? "PROCEDURE f()" : "FUNCTION f() RETURNS void"} LANGUAGE sql ${definition.text}`,
          },
          grammar.createFunction,
        );
        if (statement === undefined) {
          return undefined;
        }
        let node: unknown;
        for (const option of statement.options) {
          if (option._tag === "Return") {
            node = option.expression;
          } else if (option._tag === "AtomicBody") {
            node = option.statements;
          }
        }
        if (node === undefined) {
          return refuse("function body", names, "it is not a SQL-standard body", definition);
        }
        return { ...fn, definition: { ...fn.definition, [key]: value(declaredKinds(node)) } };
      });

    const restoreFunction = (fn: DatabaseFunction): Effect.Effect<DatabaseFunction | undefined> =>
      Effect.gen(function* () {
        const withBody = yield* restoreSqlBody(fn);
        if (withBody === undefined) {
          return undefined;
        }
        fn = withBody;
        const args = fn.definition["arguments"];
        const defaulted = (argument: unknown): argument is Properties =>
          isRecord(argument) && argument["default"] !== undefined;
        if (!Array.isArray(args) || !args.some(defaulted)) {
          return fn;
        }
        const names = [fn.identity.schema!, fn.name];
        const definition = functionTexts.get(functionKey(fn));
        const kind = "function argument default";
        const expressions = yield* read(kind, names, definition, argumentDefaults);
        if (expressions === undefined) {
          return undefined;
        }
        const count = args.filter(defaulted).length;
        if (expressions.length !== count) {
          return refuse(
            kind,
            names,
            `${expressions.length} defaults were read for ${count} arguments`,
            definition,
          );
        }
        let next = 0;
        return {
          ...fn,
          definition: {
            ...fn.definition,
            arguments: args.map((argument: SchemaValue) =>
              defaulted(argument) ? { ...argument, default: value(expressions[next++]) } : argument,
            ),
          },
        };
      });

    const restoreTrigger = (trigger: DatabaseTrigger): Effect.Effect<DatabaseTrigger | undefined> =>
      Effect.gen(function* () {
        const properties = trigger.definition as Properties;
        // Only the condition is presence only; the catalog states the rest.
        if (properties["when"] === undefined) {
          return trigger;
        }
        const names = [trigger.target.schema!, trigger.target.name, trigger.name];
        const definition = triggerTexts.get(
          memberKey(trigger.target.schema!, trigger.target.name, trigger.name),
        );
        const kind = "trigger definition";
        const statement = yield* read(kind, names, definition, grammar.createTrigger);
        if (statement === undefined) {
          return undefined;
        }
        return statement.when === undefined
          ? refuse(kind, names, "it has no WHEN condition", definition)
          : { ...trigger, definition: { ...properties, when: value(statement.when) } };
      });

    /** The publication with its row filters, which the model holds as presence only, or `undefined` once refused. */
    const restorePublication = (
      item: DatabasePublication,
    ): Effect.Effect<DatabasePublication | undefined> =>
      Effect.gen(function* () {
        const tables = (item.definition as Properties)["postgresql:tables"];
        if (!Array.isArray(tables)) {
          return item;
        }
        const restored: SchemaValue[] = [];
        for (const member of tables as readonly Properties[]) {
          if (member["where"] === undefined) {
            restored.push(member as SchemaValue);
            continue;
          }
          const schemaName = String(member["schema"]);
          const table = String(member["name"]);
          const expression = yield* read(
            "publication row filter",
            [item.name, schemaName, table],
            publicationTexts.get(memberKey(schemaName, table, item.name)),
            defaultExpression,
          );
          if (expression === undefined) {
            return undefined;
          }
          restored.push({ ...member, where: value(expression) } as SchemaValue);
        }
        return { ...item, definition: { ...item.definition, "postgresql:tables": restored } };
      });

    /** The statistics with the expressions the model holds as presence only, or `undefined` once refused. */
    const restoreStatistics = (
      item: DatabaseStatistics,
    ): Effect.Effect<DatabaseStatistics | undefined> =>
      Effect.gen(function* () {
        const definition = item.definition as Properties;
        if (!Array.isArray(definition["expressions"])) {
          return item;
        }
        const names = [item.identity.schema!, item.name];
        const text = statisticsTexts.get(relationKey(item.identity.schema!, item.name));
        const kind = "statistics definition";
        const statement = yield* read(kind, names, text, grammar.createStatistics);
        if (statement === undefined) {
          return undefined;
        }
        const expressions = statement.terms.flatMap((term) =>
          term._tag === "StatisticsExpression"
            ? [withoutQualifiers(term.expression, item.target)]
            : [],
        );
        if (
          expressions.length !== definition["expressions"].length ||
          expressions.some((found) => found.foreign !== undefined)
        ) {
          return refuse(kind, names, "its expressions are not those of the catalog", text);
        }
        return {
          ...item,
          definition: { ...definition, expressions: expressions.map((found) => value(found.node)) },
        };
      });

    const domainDefaultTexts = byName(definitions.domainDefaults, (item) =>
      relationKey(item.schema, item.name),
    );
    const domainCheckTexts = byName(definitions.domainChecks, (item) =>
      memberKey(item.schema, item.name, item.constraint),
    );
    const collationProperties = byName(definitions.collations, (item) =>
      relationKey(item.schema, item.name),
    );

    /** The domain with its default and `CHECK` expressions, or `undefined` once refused. */
    const restoreDomain = (domain: DatabaseDomain): Effect.Effect<DatabaseDomain | undefined> =>
      Effect.gen(function* () {
        const schemaName = domain.identity.schema!;
        const names = [schemaName, domain.name];
        const properties = { ...domain.definition } as Properties;
        let refused = false;
        if (properties["postgresql:default"] !== undefined) {
          const expression = yield* read(
            "domain default",
            names,
            domainDefaultTexts.get(relationKey(schemaName, domain.name)),
            defaultExpression,
          );
          refused ||= expression === undefined;
          properties["postgresql:default"] = value(expression ?? true);
        }
        const checks = properties["postgresql:checks"];
        if (Array.isArray(checks)) {
          const restored: SchemaValue[] = [];
          for (const check of checks as readonly Properties[]) {
            const name = String(check["name"]);
            const item = yield* read(
              "domain check constraint",
              [...names, name],
              domainCheckTexts.get(memberKey(schemaName, domain.name, name)),
              grammar.tableConstraint,
            );
            if (item?._tag !== "Check") {
              if (item !== undefined) {
                refuse(
                  "domain check constraint",
                  [...names, name],
                  "it is not a CHECK constraint",
                  undefined,
                );
              }
              refused = true;
              restored.push(value(check));
            } else {
              restored.push(value({ ...check, expression: item.expression }));
            }
          }
          properties["postgresql:checks"] = restored;
        }
        return refused ? undefined : { ...domain, definition: properties };
      });

    /** The collation with the properties the catalog states, or `undefined` once refused. */
    const restoreCollation = (collation: DatabaseCollation): DatabaseCollation | undefined => {
      const names = [collation.identity.schema!, collation.name];
      const found = collationProperties.get(relationKey(names[0]!, collation.name));
      if (found === undefined) {
        return refuse("collation properties", names, missing, undefined);
      }
      return {
        ...collation,
        definition: {
          ...(found.provider === "libc"
            ? { lcCollate: found.collate ?? "", lcCtype: found.ctype ?? "" }
            : { locale: found.locale ?? "", provider: found.provider }),
          ...(found.deterministic ? {} : { deterministic: false }),
          ...(found.rules === null ? {} : { rules: found.rules }),
        },
      };
    };

    const tables = present(yield* Effect.forEach(model.tables, restoreTable));
    const domains = present(yield* Effect.forEach(model.domains ?? [], restoreDomain));
    const collations = present((model.collations ?? []).map(restoreCollation));
    const views = present(yield* Effect.forEach(model.views ?? [], restoreView));
    const functions = present(yield* Effect.forEach(model.functions ?? [], restoreFunction));
    const triggers = present(yield* Effect.forEach(model.triggers ?? [], restoreTrigger));
    const statistics = present(yield* Effect.forEach(model.statistics ?? [], restoreStatistics));
    const publications = present(
      yield* Effect.forEach(model.publications ?? [], restorePublication),
    );
    const {
      collations: _collations,
      domains: _domains,
      functions: _functions,
      publications: _publications,
      statistics: _statistics,
      triggers: _triggers,
      views: _views,
      ...rest
    }: DatabaseSchema = model;
    return {
      model: {
        ...rest,
        ...(collations.length ? { collations } : {}),
        ...(domains.length ? { domains } : {}),
        ...(functions.length ? { functions } : {}),
        ...(publications.length ? { publications } : {}),
        ...(statistics.length ? { statistics } : {}),
        tables,
        ...(views.length ? { views } : {}),
        ...(triggers.length ? { triggers } : {}),
      },
      refusals,
    };
  });

/**
 * A key constraint that a partition got from its parent, without its name when it is the one
 * replay derives (`cloneKeys`): the model of the text, which never writes a clone, holds no name
 * there (ADR 0056 Decision 5.8).
 */
const withReplayedName = (table: DatabaseTable, constraint: Constraint): Constraint => {
  if (
    partitionLinkOf(table) === undefined ||
    keyParents(constraint) === 0 ||
    !hasOwnIndex(constraint.kind) ||
    constraint.properties["name"] !== derivedKeyName(table.name, constraint, () => false)
  ) {
    return constraint;
  }
  const { name: _name, ...properties } = constraint.properties;
  return { ...constraint, properties };
};

const present = <A>(items: readonly (A | undefined)[]): A[] =>
  items.filter((item): item is A => item !== undefined);

// ---------------------------------------------------------------------------
// Parts.

/** One file of the output layout (ADR 0031 Decision 5). */
export interface SchemaPart {
  /** The path without its load-order prefix: `schemas`, `public.users`. */
  readonly name: string;
  /** Directory segments, then the file stem, with exact catalog names. */
  readonly path: readonly string[];
  readonly sql: string;
}

/**
 * The category files; their prefixes give the load order, with `6-tables` between `5-functions` and
 * `7-partition-indexes` and `8-views`: the layout table of ADR 0031 Decision 5 as ADR 0062 amends it.
 * `9-late-functions` holds the functions whose `RETURN` body reads a relation (`lateFunctionKeys`),
 * after the tables and views they read. `9-subscriptions` holds the subscriptions, last of all
 * (ADR 0073 Decision 12.4), and `99-default-privileges` the default privileges, which affect only
 * what is loaded after them (ADR 0074, planner decision G8).
 */
type Category =
  | "0-schemas"
  | "1-collations"
  | "1-extensions"
  | "2-types"
  | "3-externals"
  | "4-sequences"
  | "5-functions"
  | "7-partition-indexes"
  | "8-views"
  | "9-late-functions"
  | "9-subscriptions"
  | "99-default-privileges";

const byPath = (left: readonly string[], right: readonly string[]): number => {
  const index = left.findIndex((segment, position) => segment !== right[position]);
  return index < 0
    ? left.length - right.length
    : right[index] === undefined
      ? 1
      : compareCodePoints(left[index]!, right[index]!);
};

const schemaDocument = document(schema, trivia);

/** The part of each statement that `fromDatabaseSchema` writes for `model`. */
const assignment = (
  model: DatabaseSchema,
  statements: readonly Statement[],
  writings: ReadonlyMap<string, IndexWriting>,
): ((statement: Statement) => readonly string[]) => {
  const key = (name: string, schemaName: string | undefined) =>
    tableKey(relationIdentity(schemaName, name));
  const own = (name: string, schemaName: string | undefined): readonly string[] => [
    "6-tables",
    schemaName ?? defaultNamespace,
    name,
  ];
  const declared = new Map(model.tables.map((item) => [tableKey(item.identity), item]));
  /** The table of a part: its own, whatever it inherits or is a partition of (ADR 0062 Decision 5.1). */
  const table = own;
  /** The root of the partition tree of a table, which names its `7-partition-indexes` part. */
  const root = (name: string, schemaName: string | undefined): readonly string[] => {
    const seen = new Set<string>();
    let at = { name, schema: schemaName };
    for (;;) {
      const id = key(at.name, at.schema);
      const parent = partitionLinkOf(declared.get(id))?.parent;
      // A cycle is refused by replay; the guard keeps a malformed model from looping.
      if (parent === undefined || seen.has(id)) {
        return ["7-partition-indexes", at.schema ?? defaultNamespace, at.name];
      }
      seen.add(id);
      at = { name: parent.name, schema: parent.schema };
    }
  };
  /**
   * The indexes that `indexWritings` writes after the partitions: `late` and `only` ones, and the
   * ones it attaches. Their statements are in the part of the root of their tree (Decision 5.2).
   */
  const treeIndexes = new Set<string>();
  const attached = new Map<string, readonly string[]>();
  for (const item of model.tables) {
    for (const index of item.indexes ?? []) {
      const writing = writings.get(writingKey(item, index));
      const id = key(index.name, item.identity.schema);
      if (writing?.mode === "late" || writing?.mode === "only") {
        treeIndexes.add(id);
      }
      if (writing?.attach !== undefined) {
        attached.set(id, root(item.name, item.identity.schema));
      }
    }
  }
  const views = new Set(
    statements.flatMap((item) => (item._tag === "CreateView" ? [key(item.name, item.schema)] : [])),
  );
  /** The part of a relation that is a table or a view. */
  const relation = (name: string, schemaName: string | undefined): readonly string[] =>
    views.has(key(name, schemaName)) ? ["8-views"] : table(name, schemaName);
  const indexes = new Map(
    statements.flatMap((item) =>
      item._tag === "CreateIndex" && item.name !== undefined
        ? [
            [
              key(item.name, item.schema),
              treeIndexes.has(key(item.name, item.schema))
                ? root(item.table, item.schema)
                : relation(item.table, item.schema),
            ] as const,
          ]
        : [],
    ),
  );
  /** The indexes of key constraints, which a `CREATE TABLE` writes. */
  const keyIndexes = new Map(
    model.tables.flatMap((item) =>
      namedConstraints(item).flatMap((constraint) =>
        hasOwnIndex(constraint.kind)
          ? [
              [
                key(constraint.name, item.identity.schema),
                table(item.name, item.identity.schema),
              ] as const,
            ]
          : [],
      ),
    ),
  );
  const lateKeys = lateFunctionKeys(model.functions ?? []);
  const lateFunctions = new Set(
    (model.functions ?? [])
      .filter((item) => lateKeys.has(functionKey(item)))
      .map((item) => key(item.name, item.identity.schema)),
  );
  const serials = serialColumns(model).sequences;
  const serialOwners = new Map(
    (model.sequences ?? [])
      .filter((item) => serials.has(tableKey(item.identity)))
      .map((item) => [
        tableKey(item.identity),
        table(item.owner!.table.name, item.owner!.table.schema),
      ]),
  );
  const category = (name: Category): readonly string[] => [name];
  const sequences = new Set((model.sequences ?? []).map((item) => tableKey(item.identity)));
  const identitySequenceTables = new Map(
    identitySequences(model.tables).map((item) => [
      key(item.name, item.table.schema),
      table(item.table.name, item.table.schema),
    ]),
  );
  const functionCategory = (name: string, schemaName: string | undefined): readonly string[] =>
    lateFunctions.has(key(name, schemaName))
      ? category("9-late-functions")
      : category("5-functions");
  // A cast without a function is written with its source type when a type statement declares it and
  // its target is no relation, after the types; otherwise after the functions.
  const declaredTypes = new Set(
    statements.flatMap((item) =>
      item._tag === "CreateBaseType" ||
      item._tag === "CreateCompositeType" ||
      item._tag === "CreateEnumType" ||
      item._tag === "CreateRangeType" ||
      item._tag === "CreateShellType" ||
      item._tag === "CreateDomain"
        ? [key(item.name, item.schema)]
        : [],
    ),
  );
  const declaredType = (type: TypeName) =>
    !isUserTypeName(type) || declaredTypes.has(key(type.name, type.schema));
  const casts = new Map(
    statements.flatMap((item) =>
      item._tag === "CreateCast" && item.function !== undefined
        ? [
            [
              JSON.stringify([item.source, item.target]),
              functionCategory(item.function.name, item.function.schema),
            ] as const,
          ]
        : [],
    ),
  );
  const castCategory = (source: TypeName, target: TypeName): readonly string[] =>
    isUserTypeName(source) && declaredType(source) && declaredType(target)
      ? category("2-types")
      : category("5-functions");
  // An event trigger is written with the function it runs, after it (ADR 0061 Decision 10.3).
  const eventTriggers = new Map(
    statements.flatMap((item) =>
      item._tag === "CreateEventTrigger"
        ? [[item.name, functionCategory(item.function.name, item.function.schema)] as const]
        : [],
    ),
  );
  // A language is written with its handler, after it; without a handler it is an extension (Decision 6.1 of ADR 0073).
  const languages = new Map(
    statements.flatMap((item) =>
      item._tag === "CreateLanguage"
        ? [
            [
              item.name,
              item.handler === undefined
                ? category("1-extensions")
                : functionCategory(item.handler.name, item.handler.schema),
            ] as const,
          ]
        : [],
    ),
  );
  // A foreign data wrapper is written after its handler and validator, and a server with its
  // wrapper (Decisions 8.1 and 8.2 of ADR 0073).
  const wrappers = new Map(
    statements.flatMap((item) =>
      item._tag === "CreateForeignDataWrapper"
        ? [
            [
              item.name,
              [item.handler, item.validator].some(
                (fn) => fn !== undefined && lateFunctions.has(key(fn.name, fn.schema)),
              )
                ? category("9-late-functions")
                : category("5-functions"),
            ] as const,
          ]
        : [],
    ),
  );
  const servers = new Map(
    statements.flatMap((item) =>
      item._tag === "CreateServer"
        ? [[item.name, wrappers.get(item.wrapper) ?? category("5-functions")] as const]
        : [],
    ),
  );
  // An access method is written with its handler, after it (Decision 6.3 of ADR 0073).
  const accessMethods = new Map(
    statements.flatMap((item) =>
      item._tag === "CreateAccessMethod"
        ? [[item.name, functionCategory(item.handler.name, item.handler.schema)] as const]
        : [],
    ),
  );
  // A conversion is written with its function, after it (Decision 5.4 of ADR 0073). An `ALTER` or `DROP`
  // finds it by the name it is written with, so a conversion that moved or was renamed falls back.
  const conversions = new Map(
    statements.flatMap((item) =>
      item._tag === "CreateConversion"
        ? [
            [
              key(item.name, item.schema),
              functionCategory(item.function.name, item.function.schema),
            ] as const,
          ]
        : [],
    ),
  );
  // A text search parser or template is written after the functions it names, a dictionary after its
  // template (Decisions 7.1 and 7.3 of ADR 0073). An `ALTER` or `DROP` finds the object by the name it
  // is written with, so one that moved or was renamed falls back.
  const textSearchWith = (fns: readonly ({ name: string; schema?: string } | undefined)[]) =>
    fns.some((fn) => fn !== undefined && lateFunctions.has(key(fn.name, fn.schema)))
      ? category("9-late-functions")
      : category("5-functions");
  const textSearch = new Map<string, readonly string[]>();
  for (const item of statements) {
    if (item._tag === "CreateTextSearchParser") {
      textSearch.set(
        `parser ${key(item.name, item.schema)}`,
        textSearchWith([item.start, item.gettoken, item.end, item.lextypes, item.headline]),
      );
    } else if (item._tag === "CreateTextSearchTemplate") {
      textSearch.set(
        `template ${key(item.name, item.schema)}`,
        textSearchWith([item.init, item.lexize]),
      );
    }
  }
  for (const item of statements) {
    if (item._tag === "CreateTextSearchDictionary") {
      textSearch.set(
        `dictionary ${key(item.name, item.schema)}`,
        (item.template === undefined
          ? undefined
          : textSearch.get(`template ${key(item.template.name, item.template.schema)}`)) ??
          category("5-functions"),
      );
    }
  }
  // A configuration is written after its parser, and a mapping after the configuration and the
  // dictionaries it names: late when any of them is.
  const isLate = (found: readonly string[] | undefined) => found?.[0] === "9-late-functions";
  for (const item of statements) {
    if (item._tag === "CreateTextSearchConfiguration") {
      textSearch.set(
        `configuration ${key(item.name, item.schema)}`,
        isLate(
          item.parser === undefined
            ? undefined
            : textSearch.get(`parser ${key(item.parser.name, item.parser.schema)}`),
        )
          ? category("9-late-functions")
          : category("5-functions"),
      );
    }
  }
  const mappingCategory = (
    item: Extract<Statement, { readonly _tag: "AlterTextSearchMapping" }>,
  ) => {
    const used =
      item.action === "replace"
        ? [item.old, item.new]
        : item.action === "drop"
          ? []
          : item.dictionaries;
    return [
      textSearch.get(`configuration ${key(item.name, item.schema)}`),
      ...used.map((dictionary) =>
        textSearch.get(`dictionary ${key(dictionary.name, dictionary.schema)}`),
      ),
    ].some(isLate)
      ? category("9-late-functions")
      : category("5-functions");
  };
  // An operator is written with the function it runs, after it (Decision 3 of ADR 0073); an `ALTER` or
  // `DROP` finds it by the signature it is written with.
  const operatorId = (
    name: string,
    schemaName: string | undefined,
    left: { readonly type: unknown } | undefined,
    right: { readonly type: unknown } | undefined,
  ) => JSON.stringify([key(name, schemaName), left?.type ?? null, right?.type ?? null]);
  const operators = new Map(
    statements.flatMap((item) =>
      item._tag === "CreateOperator" && item.function !== undefined
        ? [
            [
              operatorId(item.name, item.schema, item.left, item.right),
              functionCategory(item.function.name, item.function.schema),
            ] as const,
          ]
        : [],
    ),
  );
  // A class or family goes with the operators; one whose members name a late function is late
  // too (ADR 0073 Decision 4). An `ALTER` or `DROP` finds a class by the name it is written with.
  const membersCategory = (items: readonly ClassItem[]): readonly string[] =>
    items.some(
      (member) =>
        member.kind === "function" &&
        lateFunctions.has(key(member.function.name, member.function.schema)),
    )
      ? category("9-late-functions")
      : category("5-functions");
  const operatorClassId = (name: string, schemaName: string | undefined, method: string) =>
    JSON.stringify([key(name, schemaName), method]);
  const operatorClasses = new Map(
    statements.flatMap((item) =>
      item._tag === "CreateOperatorClass"
        ? [
            [
              operatorClassId(item.name, item.schema, item.method),
              membersCategory(item.items),
            ] as const,
          ]
        : [],
    ),
  );
  // A transform is written with the function it runs; the position keeps the last one a clause names.
  const transforms = new Map(
    statements.flatMap((item, at) => {
      if (item._tag !== "CreateTransform") {
        return [];
      }
      const run = item.fromSql ?? item.toSql;
      return [
        [
          transformId(typeValue(item.type as never, []), item.language),
          {
            at,
            category:
              run === undefined ? category("5-functions") : functionCategory(run.name, run.schema),
          },
        ] as const,
      ];
    }),
  );
  // Statistics are written with their table (a comment names the statistics only).
  const statisticsTables = new Map(
    statements.flatMap((item) =>
      item._tag === "CreateStatistics" && item.name !== undefined
        ? [[key(item.name, item.schema), relation(item.table, item.tableSchema)] as const]
        : [],
    ),
  );
  return (statement) => {
    switch (statement._tag) {
      case "AlterSchemaOwner":
      case "AlterSchemaRename":
      case "CreateSchema":
      case "DropSchema":
      // Never in an extracted schema.
      case "AlterTableMoveAll":
      case "AlterLargeObject":
      case "ImportForeignSchema":
      case "AlterIndexMoveAll":
      case "AlterMaterializedViewMoveAll":
      // Written by no model yet: `fromDatabaseSchema` states the end state (PGO-06-7 adds its own).
      case "AlterFunction":
      case "AlterFunctionDependsOn":
      case "AlterFunctionOwner":
      case "AlterFunctionRename":
      case "AlterFunctionSetSchema":
      // Role statements: cluster objects, written by no model yet (PGP-03 models them).
      case "AlterGroupMembers":
      case "AlterRole":
      case "AlterRoleRename":
      case "AlterRoleSetting":
      case "CreateRole":
      case "DropRole":
      case "GrantRole":
      case "RevokeRole":
      // The statements on databases, tablespaces and the server (PGP-04), likewise.
      case "AlterDatabase":
      case "AlterDatabaseOwner":
      case "AlterDatabaseRefreshCollationVersion":
      case "AlterDatabaseRename":
      case "AlterDatabaseSetting":
      case "AlterDatabaseTablespace":
      case "AlterSystem":
      case "AlterTablespaceOptions":
      case "AlterTablespaceOwner":
      case "AlterTablespaceRename":
      case "CreateDatabase":
      case "CreateTablespace":
      case "DropDatabase":
      case "DropTablespace":
      // Session statements and temporary tables are never in an extracted schema.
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
      case "ReassignOwned":
      case "DropOwned":
      case "SetRole":
      case "SetSessionAuthorization":
      case "ResetRole":
      case "ResetSessionAuthorization":
      case "SetSetting":
      case "ResetSetting":
      case "ResetAllSettings":
      case "ShowSetting":
      case "ShowAllSettings":
      case "CreateTableAs":
      case "CreateTemporaryTable":
      case "Insert":
      case "LockTable":
      case "Merge":
      case "Prepare":
      case "Execute":
      case "Deallocate":
      case "DeallocateAll":
      case "DeclareCursor":
      case "Analyze":
      case "Checkpoint":
      case "Cluster":
      case "Call":
      case "Discard":
      case "Do":
      case "Explain":
      case "Listen":
      case "Load":
      case "Notify":
      case "Reindex":
      case "Unlisten":
      case "Vacuum":
      case "Fetch":
      case "CloseCursor":
      case "CloseAllCursors":
      case "CopyFrom":
      case "CopyTo":
      case "QueryStatement":
      case "SequencePositionCopy":
      case "Update":
      case "Delete":
      case "RefreshMaterializedView":
      case "Truncate":
        return category("0-schemas");
      case "AlterDefaultPrivileges":
        return category("99-default-privileges");
      case "CreateCollation":
      case "CreateCollationFrom":
      case "AlterCollationOwner":
      case "AlterCollationRefreshVersion":
      case "AlterCollationRename":
      case "AlterCollationSetSchema":
      case "DropCollation":
        return category("1-collations");
      case "CreateExtension":
      case "AlterExtensionMember":
      case "AlterExtensionSetSchema":
      case "AlterExtensionUpdate":
      case "DropExtension":
        return category("1-extensions");
      case "CreateBaseType":
      case "CreateCompositeType":
      case "CreateEnumType":
      case "CreateRangeType":
      case "CreateShellType":
      case "AlterTypeAddValue":
      case "AlterTypeAttributes":
      case "AlterTypeOwner":
      case "AlterTypeRename":
      case "AlterTypeRenameAttribute":
      case "AlterTypeRenameValue":
      case "AlterTypeSet":
      case "AlterTypeSetSchema":
      case "DropType":
      case "CreateDomain":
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
      case "DropDomain":
        return category("2-types");
      case "DeclareExternalExtension":
      case "DeclareExternalForeignDataWrapper":
      case "DeclareExternalFunction":
      case "DeclareExternalDatabase":
      case "DeclareExternalPublication":
      case "DeclareExternalRole":
      case "DeclareExternalTablespace":
      case "DeclareExternalServer":
      case "DeclareExternalTable":
      case "DeclareExternalType":
        return category("3-externals");
      case "CreateSequence":
        return category("4-sequences");
      case "CreateAggregate":
        return functionCategory(statement.name, statement.schema);
      case "CreateFunction": {
        // A function replaced with its clause goes into the part of the last transform it names, right
        // after that `CREATE TRANSFORM` (ADR 0073 Decision 6.9).
        const clause = statement.options.find((option) => option._tag === "Transform");
        const language = statement.options.find((option) => option._tag === "Language");
        if (statement.orReplace && clause !== undefined && language !== undefined) {
          const last = clause.types
            .map((type) => transforms.get(transformId(typeValue(type as never, []), language.name)))
            .filter((item) => item !== undefined)
            .toSorted((left, right) => right.at - left.at)[0];
          if (last !== undefined) {
            return last.category;
          }
        }
        return functionCategory(statement.name, statement.schema);
      }
      case "AlterEventTriggerOwner":
      case "AlterEventTriggerRename":
      case "AlterEventTriggerState":
      case "CreateEventTrigger":
      case "DropEventTrigger":
        return eventTriggers.get(statement.name) ?? category("5-functions");
      // A publication follows its tables, which the late functions follow too.
      case "AlterPublicationObjects":
      case "AlterPublicationOwner":
      case "AlterPublicationParameters":
      case "AlterPublicationRename":
      case "CreatePublication":
      case "DropPublication":
        return category("9-late-functions");
      // Subscriptions come last, after the publications they name on another server.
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
        return category("9-subscriptions");
      case "CreateAccessMethod":
      case "DropAccessMethod":
        return accessMethods.get(statement.name) ?? category("5-functions");
      case "AlterConversionOwner":
      case "AlterConversionRename":
      case "AlterConversionSetSchema":
      case "CreateConversion":
      case "DropConversion":
        return conversions.get(key(statement.name, statement.schema)) ?? category("5-functions");
      case "CreateTextSearchConfiguration":
      case "CreateTextSearchDictionary":
      case "CreateTextSearchParser":
      case "CreateTextSearchTemplate":
        return (
          textSearch.get(
            `${statement._tag.slice("CreateTextSearch".length).toLowerCase()} ${key(statement.name, statement.schema)}`,
          ) ?? category("5-functions")
        );
      case "AlterTextSearchMapping":
        return mappingCategory(statement);
      case "AlterTextSearchDictionary":
        return (
          textSearch.get(`dictionary ${key(statement.name, statement.schema)}`) ??
          category("5-functions")
        );
      case "AlterTextSearchOwner":
        return (
          textSearch.get(`${statement.kind} ${key(statement.name, statement.schema)}`) ??
          category("5-functions")
        );
      case "AlterTextSearchRename":
      case "AlterTextSearchSetSchema":
        return (
          textSearch.get(`${statement.kind} ${key(statement.name, statement.schema)}`) ??
          category("5-functions")
        );
      case "DropTextSearch": {
        const [first] = statement.names;
        return (
          (first === undefined
            ? undefined
            : textSearch.get(`${statement.kind} ${key(first.name, first.schema)}`)) ??
          category("5-functions")
        );
      }
      // A transform is written with the function it runs, after it (Decision 6.4 of ADR 0073).
      case "CreateTransform":
        return (
          transforms.get(transformId(typeValue(statement.type as never, []), statement.language))
            ?.category ?? category("5-functions")
        );
      case "DropTransform":
        return category("5-functions");
      // An operator follows the functions and types it names (Decision 3 of ADR 0073).
      case "AlterOperatorOwner":
      case "AlterOperatorSet":
      case "AlterOperatorSetSchema":
      case "CreateOperator":
        return (
          operators.get(
            operatorId(statement.name, statement.schema, statement.left, statement.right),
          ) ?? category("5-functions")
        );
      case "DropOperator": {
        const [first] = statement.operators;
        return (
          (first === undefined
            ? undefined
            : operators.get(operatorId(first.name, first.schema, first.left, first.right))) ??
          category("5-functions")
        );
      }
      case "CreateOperatorFamily":
      case "AlterOperatorFamilyDrop":
      case "AlterOperatorFamilyOwner":
      case "AlterOperatorFamilyRename":
      case "AlterOperatorFamilySetSchema":
      case "DropOperatorFamily":
        return category("5-functions");
      case "AlterOperatorFamilyAdd":
        return membersCategory(statement.items);
      case "CreateOperatorClass":
      case "AlterOperatorClassOwner":
      case "AlterOperatorClassRename":
      case "AlterOperatorClassSetSchema":
      case "DropOperatorClass":
        return (
          operatorClasses.get(
            operatorClassId(statement.name, statement.schema, statement.method),
          ) ?? category("5-functions")
        );
      // A cast goes with its function, or with its source type when it has none (ADR 0073 Decision
      // 2.5): after the types, with a target that a table or an extension gives it written later.
      case "CreateCast":
        return statement.function === undefined
          ? castCategory(statement.source, statement.target)
          : functionCategory(statement.function.name, statement.function.schema);
      case "DropCast":
        return (
          casts.get(JSON.stringify([statement.source, statement.target])) ??
          castCategory(statement.source, statement.target)
        );
      case "AlterLanguageOwner":
      case "AlterLanguageRename":
      case "CreateLanguage":
      case "DropLanguage":
        return languages.get(statement.name) ?? category("5-functions");
      case "AlterForeignDataWrapper":
      case "AlterForeignDataWrapperOwner":
      case "AlterForeignDataWrapperRename":
      case "CreateForeignDataWrapper":
        return wrappers.get(statement.name) ?? category("5-functions");
      case "DropForeignDataWrapper":
        return wrappers.get(statement.names[0]!) ?? category("5-functions");
      case "AlterServer":
      case "AlterServerOwner":
      case "AlterServerRename":
      case "CreateServer":
        return servers.get(statement.name) ?? category("5-functions");
      case "DropServer":
        return servers.get(statement.names[0]!) ?? category("5-functions");
      case "AlterUserMapping":
      case "CreateUserMapping":
      case "DropUserMapping":
        return servers.get(statement.server) ?? category("5-functions");
      case "CreateForeignTable":
      case "CreateTable":
        return table(statement.name, statement.schema);
      case "DropForeignTable":
        return table(statement.tables[0]!.name, statement.tables[0]!.schema);
      case "CreateIndex":
        return (
          (statement.name === undefined
            ? undefined
            : indexes.get(key(statement.name, statement.schema))) ??
          relation(statement.table, statement.schema)
        );
      case "AlterTable":
        return table(statement.table, statement.schema);
      case "DropTable":
        return table(statement.tables[0]!.name, statement.tables[0]!.schema);
      case "AlterSequenceOptions": {
        const owned = statement.options.find((option) => option._tag === "OwnedBy");
        return owned === undefined || owned.owner === "NONE"
          ? category("4-sequences")
          : table(owned.owner.table, owned.owner.schema);
      }
      case "AlterSequenceOwner":
      case "AlterSequenceRename":
      case "AlterSequenceSetPersistence":
      case "AlterSequenceSetSchema":
      case "DropSequence":
        return category("4-sequences");
      case "DropFunction":
        return category("5-functions");
      case "AlterMaterializedView":
      case "AlterMaterializedViewDependsOn":
      case "AlterView":
      case "CreateView":
      case "DropView":
        return category("8-views");
      case "AlterIndex":
      case "AlterIndexDependsOn":
      case "AlterIndexRename": {
        // Written after the index they name, in the part of its table.
        const named = key(statement.name, statement.schema);
        return indexes.get(named) ?? keyIndexes.get(named) ?? category("0-schemas");
      }
      case "AlterIndexAttach": {
        // After the creation of the attached index, in the tree of its table.
        const partition = key(statement.partition.name, statement.partition.schema);
        return attached.get(partition) ?? category("0-schemas");
      }
      case "DropIndex":
        // With IF EXISTS, no listed index may be declared: the statement goes with the schemas.
        return (
          statement.indexes
            .map((item) => indexes.get(key(item.name, item.schema)))
            .find((item) => item !== undefined) ?? category("0-schemas")
        );
      case "AlterPolicyChange":
      case "AlterPolicyRename":
      case "AlterRuleRename":
      case "AlterTriggerDependsOn":
      case "AlterTriggerRename":
      case "CreatePolicy":
      case "CreateRule":
      case "CreateTrigger":
      case "DropPolicy":
      case "DropRule":
      case "DropTrigger":
        return relation(statement.table, statement.schema);
      case "CreateStatistics":
        return relation(statement.table, statement.tableSchema);
      // The table of a statistics object is not named: it goes with the table that creates it.
      case "AlterStatisticsOwner":
      case "AlterStatisticsRename":
      case "AlterStatisticsSetSchema":
      case "AlterStatisticsSetTarget":
        return statisticsTables.get(key(statement.name, statement.schema)) ?? category("0-schemas");
      case "DropStatistics":
        return category("0-schemas");
      case "GrantPrivileges":
      case "RevokePrivileges": {
        const { target } = statement;
        switch (target.kind) {
          case "SCHEMA":
            return category("0-schemas");
          case "TABLE": {
            const [object] = target.objects;
            const named = key(object!.name, object!.schema);
            return (
              serialOwners.get(named) ??
              identitySequenceTables.get(named) ??
              (sequences.has(named)
                ? category("4-sequences")
                : relation(object!.name, object!.schema))
            );
          }
          case "SEQUENCE": {
            const [object] = target.objects;
            const named = key(object!.name, object!.schema);
            return (
              serialOwners.get(named) ??
              identitySequenceTables.get(named) ??
              category("4-sequences")
            );
          }
          case "DOMAIN":
          case "TYPE": {
            const [object] = target.objects;
            const named = key(object!.name, object!.schema);
            // The row type of a relation goes with it.
            return declared.has(named) || views.has(named)
              ? relation(object!.name, object!.schema)
              : category("2-types");
          }
          case "FUNCTION":
          case "PROCEDURE":
          case "ROUTINE": {
            const [routine] = target.routines;
            return functionCategory(routine!.name, routine!.schema);
          }
          // Built-in and extension ones are in no part: they go with the functions.
          case "LANGUAGE":
            return languages.get(target.names[0]!) ?? category("5-functions");
          case "FOREIGN DATA WRAPPER":
            return wrappers.get(target.names[0]!) ?? category("5-functions");
          case "FOREIGN SERVER":
            return servers.get(target.names[0]!) ?? category("5-functions");
          default:
            return category("0-schemas");
        }
      }
      case "CommentOn":
      case "SecurityLabel": {
        const target = statement.target;
        switch (target.kind) {
          case "SCHEMA":
            return category("0-schemas");
          case "EXTENSION":
            return category("1-extensions");
          case "TYPE":
            return category("2-types");
          case "SEQUENCE":
            return serialOwners.get(key(target.name, target.schema)) ?? category("4-sequences");
          case "AGGREGATE":
          case "FUNCTION":
          case "PROCEDURE":
          case "ROUTINE":
            return functionCategory(target.name, target.schema);
          case "COLLATION":
            return category("1-collations");
          case "DOMAIN":
            return category("2-types");
          case "DOMAIN CONSTRAINT":
            return category("2-types");
          case "EVENT TRIGGER":
            return eventTriggers.get(target.name) ?? category("5-functions");
          // A publication follows its tables, as its statements do.
          case "PUBLICATION":
            return category("9-late-functions");
          case "SUBSCRIPTION":
            return category("9-subscriptions");
          case "STATISTICS":
            return statisticsTables.get(key(target.name, target.schema)) ?? category("0-schemas");
          case "TABLE":
            return table(target.name, target.schema);
          case "INDEX":
            return indexes.get(key(target.name, target.schema))!;
          case "VIEW":
          case "MATERIALIZED VIEW":
            return category("8-views");
          case "COLUMN":
          case "CONSTRAINT":
          case "POLICY":
          case "RULE":
          case "TRIGGER":
            return relation(target.table, target.schema);
          default:
            // The objects of the later roadmaps are in no extracted schema.
            return category("0-schemas");
        }
      }
    }
  };
};

/**
 * The parts of a model in load order, without empty ones: `fromDatabaseSchema`'s statements by
 * the table of ADR 0031 Decision 5 as ADR 0062 amends it, each part formatted by the dialect. The
 * parts are sorted by path, then ordered by `orderSchemaDocuments` on what each part declares and
 * needs, the order every directory reader computes (ADR 0062 Decision 5.3): joined in this order
 * they read as one document. Parts that need each other in a loop cannot be written: the failure
 * names them. Constraints stay inline, foreign keys included (Decision 7).
 */
export const schemaParts = (
  model: DatabaseSchema,
): Effect.Effect<readonly SchemaPart[], EncodeError | SchemaDiffError> =>
  Effect.gen(function* () {
    const statements = yield* fromDatabaseSchema(model);
    const writings = yield* indexWritings(model.tables);
    const partOf = assignment(model, statements, writings);
    const parts = new Map<string, { path: readonly string[]; statements: Statement[] }>();
    for (const statement of statements) {
      const path = partOf(statement);
      const id = JSON.stringify(path);
      const part = parts.get(id) ?? { path, statements: [] };
      part.statements.push(statement);
      parts.set(id, part);
    }
    const encoded = yield* Effect.forEach(
      [...parts.values()].toSorted((left, right) => byPath(left.path, right.path)),
      ({ path, statements: items }) =>
        Effect.map(schemaDocument.encode(items), (sql) => ({
          name:
            path.length === 1 ? path[0]!.slice(path[0]!.indexOf("-") + 1) : path.slice(1).join("."),
          path,
          sql,
        })),
    );
    // The same documents a directory reader parses, so that both compute the same order.
    const documents = yield* Effect.forEach(encoded, (part) =>
      Effect.mapError(
        schemaDocument.decode(part.sql),
        (error) =>
          new EncodeError({
            message: `The part ${part.path.join("/")} does not read back: ${error.message}`,
          }),
      ),
    );
    const order = orderSchemaDocuments({ schemaDependencies }, documents);
    if (Result.isFailure(order)) {
      const name = (index: number) => encoded[index]!.path.join("/");
      return yield* Effect.fail(
        new EncodeError({
          message: [
            "The model cannot be written as parts: they need each other in a loop",
            ...order.failure.steps.map(
              (step) =>
                `  ${name(step.document)} statement ${step.statement + 1} needs ${step.label}, declared in ${name(step.declaredBy)}`,
            ),
          ].join("\n"),
        }),
      );
    }
    return order.success.map((index) => encoded[index]!);
  });
