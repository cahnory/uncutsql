import { Effect, Result } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import {
  commentObjects,
  enumObjects,
  extensionObjects,
  externalObjects,
  functionLabel,
  SchemaDiffError,
  schemaValueEqual,
  tableKey,
  validateDatabase,
} from "@uncutsql/core";
import type {
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
  DatabaseView,
  DiffDiagnostic,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";

import type { CreateDatabase } from "./codecs/create-database.ts";
import type { CreateIndex } from "./codecs/create-index.ts";
import type { CreateTable } from "./codecs/create-table/types.ts";
import type { CreateView } from "./codecs/create-view.ts";
import type { Statement } from "./codecs/schema.ts";
import { familyGrammar } from "./grammar.ts";
import { trivia } from "./lexer/trivia.ts";
import type { CharsetPair } from "./model/charsets.ts";
import { namespaceModel, relationIdentity, relationLabel } from "./model/identity.ts";
import { checkFormDependence, checkIndexTypes, withIndex } from "./model/indexes.ts";
import type { LiveKey } from "./model/indexes.ts";
import { caseKey, foldKey, isSystemDatabase, systemDatabases } from "./model/names.ts";
import { namespaceStatement } from "./model/namespaces.ts";
import { modelRules, mysqlModelProfile } from "./model/profile.ts";
import type { ModelProfile, ModelRules } from "./model/profile.ts";
import { tableModel, tableSyntax } from "./model/tables.ts";
import { queryRelations, viewModel, viewsInDependencyOrder, viewSyntax } from "./model/views.ts";

type Side = DiffDiagnostic["side"];

/** The comparison key of a relation under the case rules: its database and folded name. */
const relationCaseKey = (identity: TableIdentity): string =>
  JSON.stringify([identity.schema ?? null, caseKey(identity.name)]);

/** The two directions of a model profile (ADR 0012 Decision 4). */
export interface MysqlModel {
  /** Writes a model back as statements, under the same profile. */
  readonly fromDatabaseSchema: (
    model: DatabaseSchema,
  ) => Effect.Effect<readonly Statement[], EncodeError | SchemaDiffError>;
  /**
   * Maps a schema document to the shared model (ADR 0009 Decisions 3, 5 and 6), under the
   * profile's charset table, constraint-name scope and key-part rule.
   */
  readonly toDatabaseSchema: (
    statements: readonly Statement[],
    side?: Side,
  ) => Effect.Effect<DatabaseSchema, SchemaDiffError>;
}

/**
 * The model of a profile: each field given replaces MySQL's (`mysqlModelProfile`). The exported
 * `toDatabaseSchema` and `fromDatabaseSchema` are `mysqlModel()`'s. Instances share no state.
 */
export const mysqlModel = (profile: Partial<ModelProfile> = {}): MysqlModel => {
  const rules = modelRules({ ...mysqlModelProfile, ...profile });
  return {
    fromDatabaseSchema: (model) => fromSchema(rules, model),
    toDatabaseSchema: (statements, side) => toSchema(rules, statements, side),
  };
};

/**
 * Maps a MySQL schema document to the shared model (ADR 0009 Decisions 3, 5 and 6). A database
 * is a namespace and the `schema` of its objects; an unqualified object has no `schema`, and
 * `namespaces` holds one entry per `CREATE DATABASE`, possibly none. Charset pairs are resolved
 * once, column ← table ← declared database; the server's and the connection database's defaults
 * are not.
 *
 * Statements are read in order, as MySQL executes them: a qualifier must name a database that an
 * earlier `CREATE DATABASE` declares, and `IF NOT EXISTS` on an existing object adds nothing.
 * Names that differ only by case, and references whose spelling differs from the declaration
 * only by case, are reported, since their meaning depends on `lower_case_table_names`. It fails
 * with a `SchemaDiffError` listing every diagnostic.
 */
const toSchema = (
  rules: ModelRules,
  statements: readonly Statement[],
  side: Side = "after",
): Effect.Effect<DatabaseSchema, SchemaDiffError> =>
  Effect.suspend(() => {
    const diagnostics: DiffDiagnostic[] = [];
    const report = (table: TableIdentity, code: string, message: string, column?: string) => {
      diagnostics.push({ code, message, side, table, ...(column === undefined ? {} : { column }) });
    };
    const namespaces = new Map<
      string,
      { readonly model: DatabaseNamespace; readonly pair: CharsetPair | undefined }
    >();
    const namespaceCase = new Map<string, string>();
    const relations = new Map<string, DatabaseTable>();
    // Views share the table name space, and its case rules.
    const views = new Map<string, DatabaseView>();
    const relationCase = new Map<string, string>();
    const constraintNames = new Set<string>();
    // The foreign keys' generated keys the server holds, per table (ADR 0010 fact 5).
    const generated = new Map<string, readonly LiveKey[]>();

    /** Checks a qualifier against the declared databases; `false` when it names none. */
    const database = (owner: TableIdentity, name: string, what: string): boolean => {
      if (namespaces.has(name)) {
        return true;
      }
      const declared = namespaceCase.get(caseKey(name));
      if (declared !== undefined) {
        report(
          owner,
          "CaseMismatch",
          `${what} refers to database ${name}, declared as ${declared}: the spellings differ only by case`,
        );
      } else {
        report(
          owner,
          "UndeclaredNamespace",
          `${what} is in database ${name}, which no earlier CREATE DATABASE declares`,
        );
      }
      return false;
    };

    const createDatabase = (statement: CreateDatabase) => {
      const identity = { name: statement.name };
      if (isSystemDatabase(statement.name)) {
        report(
          identity,
          "SystemDatabase",
          `Database ${statement.name} is a system database (${systemDatabases.join(", ")}) and cannot be declared`,
        );
      }
      const resolved = rules.charsets.optionsCharsetPair(statement.options);
      if (Result.isFailure(resolved)) {
        report(
          identity,
          "InvalidCharset",
          `Database ${statement.name}: ${resolved.failure.message}`,
        );
      }
      const pair = Result.isSuccess(resolved) ? resolved.success : undefined;
      const model = namespaceModel(statement.name, pair);
      const existing = namespaces.get(statement.name);
      if (existing !== undefined) {
        if (
          !statement.ifNotExists ||
          !schemaValueEqual(
            existing.model as unknown as SchemaValue,
            model as unknown as SchemaValue,
          )
        ) {
          report(
            identity,
            statement.ifNotExists ? "IgnoredIfNotExists" : "DuplicateNamespace",
            statement.ifNotExists
              ? `CREATE DATABASE IF NOT EXISTS ${statement.name} differs from the existing database and would be skipped`
              : `Database ${statement.name} is created twice`,
          );
        }
        return;
      }
      const other = namespaceCase.get(caseKey(statement.name));
      if (other !== undefined) {
        report(
          identity,
          "CaseCollision",
          `Databases ${other} and ${statement.name} differ only by case: their meaning depends on lower_case_table_names`,
        );
      } else {
        namespaceCase.set(caseKey(statement.name), statement.name);
      }
      namespaces.set(statement.name, { model, pair });
    };

    const createTable = (statement: CreateTable) => {
      const identity = relationIdentity(statement.database, statement.name);
      const label = relationLabel(identity);
      const local = (code: string, message: string, column?: string) =>
        report(identity, code, message, column);
      if (statement.database !== undefined) {
        database(identity, statement.database, `Table ${label}`);
      }
      const inherited =
        statement.database === undefined ? undefined : namespaces.get(statement.database)?.pair;
      const { live, table } = tableModel(statement, identity, inherited, local, rules);
      // Foreign-key targets: declared databases, and the declared spelling of known tables.
      for (const item of table.constraints) {
        if (item.kind !== "ForeignKey") {
          continue;
        }
        const target = relationIdentity(
          item.properties["database"] as string | undefined,
          item.properties["table"] as string,
        );
        // The table's own database is checked above.
        if (
          target.schema !== undefined &&
          target.schema !== identity.schema &&
          !database(identity, target.schema, `A foreign key of ${label}`)
        ) {
          continue;
        }
        const key = tableKey(target);
        if (relations.has(key) || key === tableKey(identity)) {
          continue;
        }
        const declared =
          relationCaseKey(target) === relationCaseKey(identity)
            ? identity.name
            : relationCase.get(relationCaseKey(target));
        if (declared !== undefined) {
          local(
            "CaseMismatch",
            `A foreign key of ${label} refers to table ${relationLabel(target)}, declared as ${declared}: the spellings differ only by case`,
          );
        }
      }
      // Constraint names are unique within the profile's scope (MySQL: CHECK and FOREIGN KEY
      // names per database).
      const nameScope = rules.constraintNameScope;
      const scope = nameScope.scope(identity);
      const names = nameScope.names(table).map((name) => ({
        key: JSON.stringify([scope, foldKey(name)]),
        name,
      }));
      const ownNames = new Set<string>();
      for (const { key, name } of names) {
        if (constraintNames.has(key) || ownNames.has(key)) {
          local(
            "DuplicateConstraintName",
            `Constraint name ${name} of ${label} is already used in ${nameScope.within} by a CHECK or FOREIGN KEY`,
          );
        }
        ownNames.add(key);
      }
      const key = tableKey(identity);
      const existing = relations.get(key);
      if (views.has(key)) {
        local("RelationNameCollision", `Table ${label} has the name of a view of its database`);
      } else if (existing === undefined) {
        const other = relationCase.get(relationCaseKey(identity));
        if (other !== undefined) {
          local(
            "CaseCollision",
            `Tables ${other} and ${statement.name} of one database differ only by case: their meaning depends on lower_case_table_names`,
          );
        } else {
          relationCase.set(relationCaseKey(identity), statement.name);
        }
        relations.set(key, table);
        generated.set(key, live);
        for (const item of ownNames) {
          constraintNames.add(item);
        }
      } else if (
        !statement.ifNotExists ||
        !schemaValueEqual(existing as unknown as SchemaValue, table as unknown as SchemaValue)
      ) {
        // IF NOT EXISTS has no model meaning: a different definition would be silently skipped.
        local(
          statement.ifNotExists ? "IgnoredIfNotExists" : "RelationNameCollision",
          statement.ifNotExists
            ? `CREATE TABLE IF NOT EXISTS ${label} differs from the existing table and would be skipped`
            : `Table ${label} is declared twice in its database`,
        );
      }
    };

    // The index lives in its table's database and joins the table's model.
    const createIndex = (statement: CreateIndex) => {
      const identity = relationIdentity(statement.database, statement.table);
      const label = relationLabel(identity);
      const local = (code: string, message: string) => report(identity, code, message);
      const what = `Index ${statement.name} on ${label}`;
      if (statement.database !== undefined && !database(identity, statement.database, what)) {
        return;
      }
      const key = tableKey(identity);
      const table = relations.get(key);
      if (table !== undefined) {
        const next = withIndex(
          table,
          generated.get(key) ?? [],
          statement,
          local,
          rules.usableKeyPart,
        );
        relations.set(key, next.table);
        generated.set(key, next.live);
        return;
      }
      if (views.has(key)) {
        local("UnknownTable", `${what}: ${label} is a view, which has no index`);
        return;
      }
      const declared = relationCase.get(relationCaseKey(identity));
      local(
        declared === undefined ? "UnknownTable" : "CaseMismatch",
        declared === undefined
          ? `${what}: no earlier CREATE TABLE declares the table`
          : `${what} refers to table ${label}, declared as ${declared}: the spellings differ only by case`,
      );
    };

    // A view reads tables and views that earlier statements declare, in declared databases.
    const createView = (statement: CreateView) => {
      const identity = relationIdentity(statement.database, statement.name);
      const label = relationLabel(identity);
      const local = (code: string, message: string) => report(identity, code, message);
      if (statement.database !== undefined) {
        database(identity, statement.database, `View ${label}`);
      }
      for (const target of queryRelations(statement.query)) {
        if (
          target.schema !== undefined &&
          !database(identity, target.schema, `A FROM table of view ${label}`)
        ) {
          continue;
        }
        const key = tableKey(target);
        if (relations.has(key) || views.has(key)) {
          continue;
        }
        const declared = relationCase.get(relationCaseKey(target));
        local(
          declared === undefined ? "UnknownTable" : "CaseMismatch",
          declared === undefined
            ? `View ${label} reads ${relationLabel(target)}, which no earlier CREATE TABLE or CREATE VIEW declares`
            : `View ${label} reads ${relationLabel(target)}, declared as ${declared}: the spellings differ only by case`,
        );
      }
      const key = tableKey(identity);
      if (relations.has(key) || views.has(key)) {
        local(
          "RelationNameCollision",
          `View ${label} has the name of a table or view of its database`,
        );
        return;
      }
      const other = relationCase.get(relationCaseKey(identity));
      if (other !== undefined) {
        local(
          "CaseCollision",
          `Relations ${other} and ${statement.name} of one database differ only by case: their meaning depends on lower_case_table_names`,
        );
      } else {
        relationCase.set(relationCaseKey(identity), statement.name);
      }
      views.set(key, viewModel(statement, identity));
    };

    for (const statement of statements) {
      switch (statement._tag) {
        case "CreateDatabase":
          createDatabase(statement);
          break;
        case "CreateIndex":
          createIndex(statement);
          break;
        case "CreateTable":
          createTable(statement);
          break;
        case "CreateView":
          createView(statement);
          break;
      }
    }
    for (const [key, table] of relations) {
      checkFormDependence(
        table,
        generated.get(key) ?? [],
        (code, message) => report(table.identity, code, message),
        rules.usableKeyPart,
      );
      checkIndexTypes(table, (code, message) => report(table.identity, code, message), rules);
    }
    const result: DatabaseSchema = {
      namespaces: [...namespaces.values()].map((item) => item.model),
      tables: [...relations.values()],
      ...(views.size ? { views: [...views.values()] } : {}),
    };
    // Undeclared namespaces are reported above, in statement order.
    diagnostics.push(
      ...validateDatabase(result, side).filter((item) => item.code !== "UndeclaredNamespace"),
    );
    return diagnostics.length
      ? Effect.fail(new SchemaDiffError({ diagnostics }))
      : Effect.succeed(result);
  });

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/**
 * Whether two models are equal, tables and namespaces in order and views by identity, since they
 * are written in dependency order. An empty index list is none.
 */
const sameModel = (model: DatabaseSchema, restored: DatabaseSchema): boolean => {
  // ADR 0020: an absent index options map and `{}` are the same value.
  const comparable = (table: DatabaseTable) => {
    const { indexes, ...rest } = table;
    return (indexes?.length
      ? {
          ...rest,
          indexes: indexes.map(({ options, ...index }) =>
            options === undefined || Object.keys(options).length === 0
              ? index
              : { ...index, options },
          ),
        }
      : rest) as unknown as SchemaValue;
  };
  const viewsOf = (schema: DatabaseSchema) =>
    (schema.views ?? [])
      // ADR 0020: an absent view options map and `{}` are the same value.
      .map(({ options, ...view }) => [tableKey(view.identity), view] as const)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) as unknown as SchemaValue;
  return (
    schemaValueEqual(
      (model.namespaces ?? []) as unknown as SchemaValue,
      (restored.namespaces ?? []) as unknown as SchemaValue,
    ) &&
    schemaValueEqual(model.tables.map(comparable), restored.tables.map(comparable)) &&
    schemaValueEqual(viewsOf(model), viewsOf(restored))
  );
};

const schemaDocument = document(familyGrammar.schema, trivia);

/**
 * Writes a model back as MySQL statements, including a JSON-restored one: `CREATE DATABASE` for
 * every namespace, then every table, each with both `CHARACTER SET` and `COLLATE` wherever the
 * model has them, then every view in dependency order. Values the subset cannot write (catalogs,
 * unknown options, non-canonical or unsupported charsets, constraint kinds, key parts, undeclared
 * databases, view cycles, triggers) fail
 * with `EncodeError`, as does any model that does not read back as itself; an invalid model
 * fails with the `SchemaDiffError` of `validateDatabase`.
 */
const fromSchema = (
  rules: ModelRules,
  model: DatabaseSchema,
): Effect.Effect<readonly Statement[], EncodeError | SchemaDiffError> =>
  Effect.gen(function* () {
    if (!Array.isArray(model.namespaces)) {
      return yield* refuse("A database model of the subset declares its namespaces");
    }
    if (!Array.isArray(model.tables)) {
      return yield* refuse("Database model contains malformed tables");
    }
    // ADR 0022: sequences are refused by name, never written without them.
    if (model.sequences?.length) {
      return yield* refuse(
        model.sequences
          .map(
            (item) =>
              `Sequence ${[item.identity.catalog, item.identity.schema, item.identity.name]
                .filter((part) => part !== undefined)
                .join(".")} cannot be written: the subset has no sequences`,
          )
          .join("; "),
      );
    }
    // ADR 0023: functions are refused by name, never written without them.
    if (model.functions?.length) {
      return yield* refuse(
        model.functions
          .map(
            (item) =>
              `Function ${functionLabel(item)} cannot be written: the MySQL subset has no functions yet`,
          )
          .join("; "),
      );
    }
    // ADR 0028: enum types are refused by name; inline `enum` columns are data types.
    const enums = enumObjects(model);
    if (enums.length) {
      return yield* refuse(
        enums
          .map(
            (item) =>
              `UnsupportedEnum: ${item.label} cannot be written: the ${rules.subsetName} subset has no enum types yet`,
          )
          .join("; "),
      );
    }
    // ADR 0029: comments are refused by name, never written without them.
    const comments = commentObjects([model]);
    if (comments.length) {
      return yield* refuse(
        comments
          .map(
            (item) =>
              `UnsupportedComment: ${item.label}: comments are not supported in ${rules.subsetName} yet`,
          )
          .join("; "),
      );
    }
    // ADR 0026: extensions are refused by name, never written without them.
    const extensions = extensionObjects(model);
    if (extensions.length) {
      return yield* refuse(
        extensions
          .map(
            (item) =>
              `Extension ${item.name} cannot be written: the ${rules.subsetName} subset has no extensions yet`,
          )
          .join("; "),
      );
    }
    // ADR 0024: externals are refused by name, never written without them.
    const externals = externalObjects(model);
    if (externals.length) {
      return yield* refuse(
        externals
          .map(
            (item) =>
              `${item.label} cannot be written: the MySQL subset has no external objects yet`,
          )
          .join("; "),
      );
    }
    if (model.triggers?.length) {
      return yield* refuse("Database model contains triggers, which the subset does not support");
    }
    if (model.views !== undefined && !Array.isArray(model.views)) {
      return yield* refuse("Database model contains malformed views");
    }
    const databases = yield* Effect.forEach(model.namespaces, (namespace) =>
      namespaceStatement(namespace, rules.charsets),
    );
    const declared = new Set(databases.map((item) => item.name));
    const tables = yield* Effect.forEach(model.tables, (table) =>
      tableSyntax(table, declared, rules.charsets, rules.indexTypes),
    );
    const views = yield* viewsInDependencyOrder(
      yield* Effect.forEach(model.views ?? [], (view) => viewSyntax(view, declared)),
    );
    const diagnostics = validateDatabase(model, "after");
    if (diagnostics.length) {
      return yield* Effect.fail(new SchemaDiffError({ diagnostics }));
    }
    const statements: readonly Statement[] = [...databases, ...tables, ...views];
    // Encoding and reparsing validate the asserted ASTs; the model of the result must be the
    // input, so no value is dropped or normalized silently.
    const text = yield* schemaDocument
      .encode(statements)
      .pipe(
        Effect.catchDefect(() =>
          refuse("Invalid constraint, expression or name in database model"),
        ),
      );
    const decoded = yield* schemaDocument
      .decode(text)
      .pipe(Effect.mapError((error) => new EncodeError({ message: error.message })));
    const restored = yield* toSchema(rules, decoded).pipe(
      Effect.mapError((error) => new EncodeError({ message: error.message })),
    );
    if (!sameModel(model, restored)) {
      return yield* refuse(
        "Database model contains values that the server does not represent as given",
      );
    }
    return decoded;
  });

/** MySQL's model: `mysqlModel()` (ADR 0009 Decisions 3, 5 and 6). */
const mysql = mysqlModel();

/** See `toSchema`: MySQL's profile. */
export const toDatabaseSchema: MysqlModel["toDatabaseSchema"] = mysql.toDatabaseSchema;

/** See `fromSchema`: MySQL's profile. */
export const fromDatabaseSchema: MysqlModel["fromDatabaseSchema"] = mysql.fromDatabaseSchema;
