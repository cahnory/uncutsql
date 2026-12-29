// The `extract` operation (ADR 0065 Decision 11): the managed databases, the definitions the
// canonical model leaves out, the omissions, the dialect's parts and the self-check.
import { isDeepStrictEqual } from "node:util";

import { Effect } from "effect";

import { sortExtractOmissions, tableKey } from "@uncutsql/core";
import type { DatabaseSchema, ExtractOptions, ExtractResult, TableIdentity } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";
import { dialect, restoreDefinitions, schemaParts, toDatabaseSchema } from "@uncutsql/mysql";
import type { CharsetDefaults, ExtractDefinitions, SchemaPart } from "@uncutsql/mysql";

import type { ExtractCatalogQueries, FingerprintQuery } from "./catalog.ts";
import type { MysqlSession } from "./connection.ts";
import { describeCause, MysqlExecutionError } from "./error.ts";
import { databaseList, inspectForExtract, query, text, unitKey } from "./inspect.ts";
import type { Refusal } from "./inspect.ts";
import { omitUnits } from "./omissions.ts";
import type { ViewReading } from "./omissions.ts";
import type { MysqlDriverProfile } from "./profile.ts";
import { externalReferences } from "./references.ts";

const fail = (message: string) => Effect.fail(new MysqlExecutionError({ message }));

/**
 * Fails for a managed database that cannot be listed or that the server lacks; returns the notes
 * on the other databases.
 */
const checkScope = (
  session: MysqlSession,
  scope: readonly string[],
  queries: ExtractCatalogQueries,
  systemDatabases: readonly string[],
): Effect.Effect<readonly string[], MysqlExecutionError> =>
  Effect.gen(function* () {
    const [current] = yield* query(session, "SELECT DATABASE() AS db", "Read DATABASE()");
    const database = text(current?.["db"]);
    if (scope.includes(database)) {
      return yield* fail(
        `Database ${database} is the connection database, which is always managed; remove it from managedSchemas`,
      );
    }
    const present = (yield* query(session, queries.databases(), "Read the databases")).map((row) =>
      text(row["name"]),
    );
    const missing = scope.find((name) => !present.includes(name));
    if (missing !== undefined) {
      return yield* fail(
        `Database ${missing} is in managedSchemas but the server has no such database; create it or remove it from managedSchemas`,
      );
    }
    const others = present
      .filter(
        (name) =>
          name !== database &&
          !scope.includes(name) &&
          !systemDatabases.includes(name.toLowerCase()),
      )
      .toSorted(compareCodePoints);
    return others.length ? [`Not extracted (not in managedSchemas): ${others.join(", ")}`] : [];
  });

/** The catalog texts of the definitions, from the fingerprint's statements. */
const readDefinitions = (
  session: MysqlSession,
  statements: Readonly<Partial<Record<FingerprintQuery, string>>>,
  database: string,
): Effect.Effect<ExtractDefinitions, MysqlExecutionError> =>
  Effect.gen(function* () {
    const read = (kind: FingerprintQuery) => {
      const statement = statements[kind];
      return statement === undefined
        ? Effect.succeed([])
        : query(session, statement, `Read the definitions (${kind})`);
    };
    const identity = (row: Readonly<Record<string, unknown>>): TableIdentity => {
      const db = text(row["db"]);
      const name = text(row["tbl"]);
      return db === database ? { name } : { name, schema: db };
    };
    const checks = (yield* read("check")).map((row) => ({
      name: text(row["name"]),
      table: identity(row),
      text: text(row["value"]),
    }));
    const columns = (yield* read("column")).flatMap((row) => {
      const generation = text(row["generation"]);
      return generation === "" && row["dflt"] === null
        ? []
        : [
            {
              column: text(row["name"]),
              table: identity(row),
              text: generation === "" ? text(row["dflt"]) : generation,
            },
          ];
    });
    // The entry name is `<index>#<position>`.
    const indexes = (yield* read("expression")).map((row) => {
      const entry = text(row["name"]);
      const split = entry.lastIndexOf("#");
      return {
        name: entry.slice(0, split),
        position: Number(entry.slice(split + 1)),
        table: identity(row),
        text: text(row["value"]),
      };
    });
    const views = (yield* read("view")).map((row) => ({
      text: text(row["value"]),
      view: identity(row),
    }));
    return { checks, columns, indexes, views };
  });

/**
 * The definitions with the statement of each view of `model` whose query holds a `\x27`, which only
 * that statement shows with its charset introducers.
 */
const withViewStatements = (
  session: MysqlSession,
  queries: ExtractCatalogQueries,
  database: string,
  model: DatabaseSchema,
  definitions: ExtractDefinitions,
): Effect.Effect<ExtractDefinitions, MysqlExecutionError> => {
  const inspected = new Set((model.views ?? []).map(({ identity }) => tableKey(identity)));
  return Effect.map(
    Effect.forEach(definitions.views ?? [], (definition) => {
      const { text: source, view } = definition;
      if (!inspected.has(tableKey(view)) || !source.includes("\x27")) {
        return Effect.succeed(definition);
      }
      const owner = view.schema ?? database;
      return Effect.map(
        query(
          session,
          queries.viewStatement(owner, view.name),
          `Read the definition of view ${owner}.${view.name}`,
        ),
        ([row]) => ({ ...definition, statement: text(row?.["Create View"]) }),
      );
    }),
    (views) => ({ ...definitions, views }),
  );
};

const viewReadings = (
  session: MysqlSession,
  statement: string,
): Effect.Effect<readonly ViewReading[], MysqlExecutionError> =>
  Effect.map(query(session, statement, "Read what the views read"), (rows) =>
    rows.map((row) => {
      const kind = row["kind"] === null ? undefined : (text(row["kind"]) as ViewReading["kind"]);
      return {
        database: text(row["db"]),
        ...(kind === undefined ? {} : { kind }),
        readsDatabase: text(row["refDb"]),
        readsName: text(row["refName"]),
        view: text(row["view"]),
      };
    }),
  );

/** The refusals of the definitions that `restored` could not put into `model`. */
const definitionRefusals = (
  database: string,
  restored: Effect.Success<ReturnType<typeof restoreDefinitions>>,
): readonly Refusal[] => {
  const kept = new Set(
    [...restored.model.tables, ...(restored.model.views ?? [])].map((item) =>
      tableKey(item.identity),
    ),
  );
  const namespaces = new Set((restored.model.namespaces ?? []).map(({ name }) => name));
  return restored.refusals.map(({ detail, identity, kind, member, name }): Refusal => {
    if (identity === undefined) {
      return {
        detail,
        kind,
        name,
        ...(namespaces.has(name) ? {} : { unit: unitKey("database", name) }),
      };
    }
    const owner = identity.schema ?? database;
    return {
      detail,
      kind,
      name: [owner, identity.name, ...(member === undefined ? [] : [member])].join("."),
      ...(kept.has(tableKey(identity)) ? {} : { unit: unitKey("relation", owner, identity.name) }),
    };
  });
};

/** The objects of a model, by kind and identity, with the words that name each in messages. */
const entriesOf = (
  model: DatabaseSchema,
  database: string,
): ReadonlyMap<string, { readonly label: string; readonly object: unknown }> => {
  const relations = (
    kind: "external table" | "table" | "view",
    items: readonly { readonly identity: TableIdentity }[] = [],
  ) =>
    items.map((object) => {
      const { name, schema = database } = object.identity;
      return [
        `${kind} ${tableKey(object.identity)}`,
        { label: `${kind} ${schema}.${name}`, object: object as unknown },
      ] as const;
    });
  return new Map<string, { readonly label: string; readonly object: unknown }>([
    ...relations("external table", model.externals?.tables),
    ...(model.namespaces ?? []).map(
      (object) =>
        [
          `database ${object.name}`,
          { label: `database ${object.name}`, object: object as unknown },
        ] as const,
    ),
    ...relations("table", model.tables),
    ...relations("view", model.views),
  ]);
};

/**
 * Checks that `parts`, joined in their order, read back as `expected`, the inspected model without
 * the omitted objects, under the live defaults.
 */
const checkReadBack = (
  parts: readonly SchemaPart[],
  expected: DatabaseSchema,
  database: string,
  defaults: CharsetDefaults,
  canonicalDatabaseSchema: MysqlDriverProfile["dialect"]["canonicalDatabaseSchema"],
): Effect.Effect<void, MysqlExecutionError> => {
  const differs = (entries: string) =>
    `Extracted schema does not read back as the database: ${entries}`;
  return dialect.parse(parts.map((part) => part.sql).join("\n")).pipe(
    Effect.flatMap((statements) => toDatabaseSchema(statements)),
    // The canonical form leaves the externals out.
    Effect.flatMap((replayed) =>
      Effect.map(canonicalDatabaseSchema(replayed, defaults), (model) => ({
        ...model,
        ...(replayed.externals === undefined ? {} : { externals: replayed.externals }),
      })),
    ),
    Effect.mapError((error) => new MysqlExecutionError({ message: differs(error.message) })),
    Effect.flatMap((model) => {
      const actual = entriesOf(model, database);
      const wanted = entriesOf(expected, database);
      const entries = [...new Set([...wanted.keys(), ...actual.keys()])]
        .filter((key) => !isDeepStrictEqual(actual.get(key)?.object, wanted.get(key)?.object))
        .map((key) => (wanted.get(key) ?? actual.get(key))!.label)
        .toSorted(compareCodePoints);
      return entries.length ? fail(differs(entries.join(", "))) : Effect.void;
    }),
  );
};

/** `model` without the omitted relations and databases. */
const keptModel = (
  database: string,
  model: DatabaseSchema,
  units: ReadonlySet<string>,
): DatabaseSchema => {
  const kept = ({ identity }: { readonly identity: TableIdentity }) =>
    !units.has(unitKey("relation", identity.schema ?? database, identity.name));
  const views = (model.views ?? []).filter(kept);
  return {
    namespaces: (model.namespaces ?? []).filter(
      ({ name }) => !units.has(unitKey("database", name)),
    ),
    tables: model.tables.filter(kept),
    ...(views.length ? { views } : {}),
  };
};

/** `model` without the indexes that `restored` left out of its tables. */
const withRestoredIndexes = (model: DatabaseSchema, restored: DatabaseSchema): DatabaseSchema => {
  const indexes = new Map(
    restored.tables.map((table) => [
      tableKey(table.identity),
      new Set((table.indexes ?? []).map((index) => index.key)),
    ]),
  );
  return {
    ...model,
    tables: model.tables.map((table) => {
      const { indexes: all = [], ...rest } = table;
      const kept = all.filter((index) => indexes.get(tableKey(table.identity))?.has(index.key));
      return kept.length ? { ...rest, indexes: kept } : rest;
    }),
  };
};

/**
 * The omissions of what the model does not hold of the tables of `model`, which are kept: the
 * comments and the table options.
 */
const attributeOmissions = (
  session: MysqlSession,
  statement: string,
  database: string,
  model: DatabaseSchema,
): Effect.Effect<ExtractResult["omitted"], MysqlExecutionError> =>
  Effect.map(query(session, statement, "Read the table attributes"), (rows) => {
    const tables = new Map(
      model.tables.map((table) => [
        JSON.stringify([table.identity.schema ?? database, table.name]),
        table,
      ]),
    );
    return rows.flatMap((row) => {
      const db = text(row["db"]);
      const name = text(row["tbl"]);
      const table = tables.get(JSON.stringify([db, name]));
      const kind = text(row["kind"]);
      const member = row["name"] === null ? undefined : text(row["name"]);
      // The comment of an omitted table or index goes with it.
      if (
        table === undefined ||
        (kind === "index comment" &&
          member !== "PRIMARY" &&
          !(table.indexes ?? []).some((index) => index.name === member))
      ) {
        return [];
      }
      return [
        {
          category: "unsupported" as const,
          kind,
          name: [db, name, ...(member === undefined ? [] : [member])].join("."),
          ...(kind === "table options" ? { detail: text(row["value"]) } : {}),
        },
      ];
    });
  });

/**
 * The schema of the managed databases: `managedSchemas` and the connection database of `session`.
 * Must run in one repeatable-read snapshot of a session set up by the driver. The data dictionary
 * is not versioned, so a concurrent DDL can fail the self-check.
 */
export const extractSchema = (
  session: MysqlSession,
  profile: MysqlDriverProfile,
  queries: ExtractCatalogQueries,
  options: ExtractOptions = {},
): Effect.Effect<ExtractResult, MysqlExecutionError> =>
  Effect.gen(function* () {
    const scope = options.managedSchemas ?? [];
    const notes = yield* checkScope(session, scope, queries, profile.systemDatabases);
    const inspection = yield* inspectForExtract(session, scope, profile.introspection);
    const { database, defaults, schema } = inspection;
    const names = databaseList([database, ...scope]);
    const definitions = yield* withViewStatements(
      session,
      queries,
      database,
      schema,
      yield* readDefinitions(session, profile.fingerprint(names), database),
    );
    const readings = yield* viewReadings(session, queries.viewReadings(names));
    const restore = (model: DatabaseSchema) =>
      restoreDefinitions(model, definitions, { connectionDatabase: database });
    const restored = yield* restore(schema);
    const refusals = [...inspection.refusals, ...definitionRefusals(database, restored)];
    const managed = new Set([database, ...(schema.namespaces ?? []).map(({ name }) => name)]);
    const references = (units: ReadonlySet<string>) =>
      externalReferences(
        session,
        profile,
        database,
        managed,
        keptModel(database, restored.model, units),
      );
    let omissions = omitUnits(database, schema, refusals, readings);
    let external = yield* references(omissions.units);
    if (external.refusals.length) {
      // The units that read a refused external object are omitted, and with them their reads.
      omissions = omitUnits(database, schema, [...refusals, ...external.refusals], readings);
      external = yield* references(omissions.units);
    }
    const { omitted, units } = omissions;
    const kept: DatabaseSchema = {
      ...keptModel(database, schema, units),
      ...(external.tables.length ? { externals: { tables: external.tables } } : {}),
    };
    // What depended on an omitted object is gone; only refused indexes are refused again.
    const { model } = yield* restore(kept);
    const expected = withRestoredIndexes(kept, model);
    const attributes = yield* attributeOmissions(
      session,
      queries.attributes(names),
      database,
      expected,
    );
    const parts = yield* schemaParts(model, { connectionDatabase: database }).pipe(
      Effect.mapError(
        (error) =>
          new MysqlExecutionError({
            message: `Cannot write the extracted schema: ${describeCause(error)}`,
          }),
      ),
    );
    yield* checkReadBack(
      parts,
      expected,
      database,
      defaults,
      profile.dialect.canonicalDatabaseSchema,
    );
    return { notes, omitted: sortExtractOmissions([...omitted, ...attributes]), parts };
  });
