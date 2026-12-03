// Baseline rendering, data reads and the restore comparison of `compact` (ADR 0033 Decisions 1 to
// 3). The reads run on the caller's session.
import { isDeepStrictEqual } from "node:util";

import { Effect } from "effect";

import { diffDatabases, formatExtractOmissions, planDatabaseMigration } from "@uncutsql/core";
import type {
  DatabaseDiff,
  DatabaseSchema,
  ExtractedPart,
  ExtractOmission,
  MigrationSource,
} from "@uncutsql/core";
import { dialect, encodeMigration, lowerMigration } from "@uncutsql/postgresql";

import type { CatalogFingerprint } from "./catalog.ts";
import type { PostgresSession } from "./connection.ts";
import { describeDifferences } from "./differences.ts";
import { describeCause, PostgresExecutionError } from "./error.ts";
import { extractSchema } from "./extract.ts";
import {
  catalogQuery,
  identityOwned,
  managedNamespace,
  notExtensionRelation,
  notHistory,
} from "./inspect.ts";
import { pinnedExtensions, splitScript } from "./script.ts";
import type { Script } from "./script.ts";

const downMarker = "-- uncutsql-down unavailable: Compacted baseline.";

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

const qualified = (schema: string, name: string) => `${quoteIdent(schema)}.${quoteIdent(name)}`;

const writeFailure = (cause: { readonly message: string }) =>
  new PostgresExecutionError({ message: `Cannot write the baseline: ${describeCause(cause)}` });

/** The model `generate` reads from extracted parts. */
export const partsModel = (parts: readonly ExtractedPart[]) =>
  dialect.parse(parts.map(({ sql }) => sql).join("\n")).pipe(
    Effect.flatMap((statements) => dialect.toDatabaseSchema(statements)),
    Effect.mapError(writeFailure),
  );

/** The script of the first migration of `desired`, as `generate` writes it. */
export const firstMigration = (desired: DatabaseSchema) => {
  const empty = dialect.emptyDatabaseSchema!;
  return diffDatabases(empty, desired).pipe(
    Effect.flatMap((diff) => lowerMigration(planDatabaseMigration(diff), empty, desired)),
    Effect.flatMap(encodeMigration),
    Effect.mapError(writeFailure),
  );
};

interface Sequence {
  /** The column of an identity sequence. */
  readonly column: string | null;
  readonly name: string;
  readonly schema: string;
  readonly start: string;
  /** The table of an identity column, in the sequence's schema. */
  readonly table: string | null;
}

interface Position extends Sequence {
  readonly isCalled: boolean;
  readonly lastValue: string;
}

/** The current value of every managed sequence: standalone, serial-owned and identity. */
const readPositions = (session: PostgresSession, scope: readonly string[]) =>
  Effect.gen(function* () {
    const sequences = (yield* catalogQuery(
      session,
      "sequence positions",
      `SELECT n.nspname AS schema, c.relname AS name, s.seqstart::text AS start,
        o."table", o."column"
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_sequence s ON s.seqrelid = c.oid
      LEFT JOIN LATERAL (
        SELECT t.relname AS "table", a.attname AS "column"
        FROM pg_depend dep
        JOIN pg_class t ON t.oid = dep.refobjid
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = dep.refobjsubid
        WHERE ${identityOwned("c")} AND dep.classid = 'pg_class'::regclass AND dep.objid = c.oid
          AND dep.refclassid = 'pg_class'::regclass AND dep.deptype = 'i'
        LIMIT 1
      ) o ON true
      WHERE c.relkind = 'S' AND ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
        AND ${notExtensionRelation("c")}
      ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"`,
    )) as unknown as readonly Sequence[];
    return yield* Effect.forEach(sequences, (sequence) =>
      Effect.map(
        catalogQuery(
          session,
          "sequence position",
          `SELECT last_value::text AS "lastValue", is_called AS "isCalled"
          FROM ${qualified(sequence.schema, sequence.name)}`,
        ),
        ([row]): Position => ({
          ...sequence,
          isCalled: row!["isCalled"] === true,
          lastValue: String(row!["lastValue"]),
        }),
      ),
    );
  });

/** `RESTART` for each sequence that is not at the start the baseline creates it with. */
const restartStatements = (positions: readonly Position[]): readonly string[] =>
  positions
    .filter(({ lastValue, start }) => lastValue !== start)
    .map(({ column, lastValue, name, schema, table }) =>
      table === null || column === null
        ? `ALTER SEQUENCE ${qualified(schema, name)} RESTART WITH ${lastValue}`
        : `ALTER TABLE ${qualified(schema, table)} ALTER COLUMN ${quoteIdent(column)} RESTART WITH ${lastValue}`,
    );

/** Removes the version of every managed extension that is not in `pinned`. */
const unpin = (model: DatabaseSchema, pinned: ReadonlySet<string>): DatabaseSchema =>
  model.extensions === undefined
    ? model
    : {
        ...model,
        extensions: model.extensions.map((extension) => {
          if (pinned.has(extension.name)) {
            return extension;
          }
          const { version: _, ...unversioned } = extension;
          return unversioned;
        }),
      };

/** `script` with `statements` as the last statements before its final `COMMIT`. */
const beforeCommit = (script: string, statements: readonly string[]) =>
  Effect.map(splitScript(script), (parts) => {
    // The encoder writes no step here, since extract writes no `CONCURRENTLY`.
    const offset = script.lastIndexOf(parts.at(-1)!.sql);
    const added = statements.map((statement) => `${statement};\n`).join("");
    return script.slice(0, offset) + added + script.slice(offset);
  });

/** A migration of the replayed prefix with its checked script. */
export interface PrefixScript {
  readonly migration: Pick<MigrationSource, "id">;
  readonly script: Script;
}

/**
 * ADR 0033 Decisions 1 and 2: the baseline of the schema that `scripts` left in `scope`, read on
 * `session`. Must run in a transaction with the settings of migration transactions; it leaves
 * `search_path` changed. It fails, before writing any text, for objects extract omits and for
 * sequences that `nextval` advanced.
 */
export const renderBaseline = (
  session: PostgresSession,
  scope: readonly string[],
  scripts: readonly PrefixScript[],
): Effect.Effect<string, PostgresExecutionError> =>
  Effect.gen(function* () {
    const { omitted, parts } = yield* extractSchema(session, { managedSchemas: scope });
    const positions = yield* readPositions(session, scope);
    const unwritable: readonly ExtractOmission[] = [
      ...omitted,
      ...positions
        .filter(({ isCalled }) => isCalled)
        .map(({ name, schema }) => ({
          category: "unsupported" as const,
          detail: "nextval was called by the migrations",
          kind: "sequence position",
          name: `${schema}.${name}`,
        })),
    ];
    if (unwritable.length) {
      return yield* Effect.fail(
        new PostgresExecutionError({
          message: [
            `Cannot compact migrations 1 to ${scripts.at(-1)!.migration.id}: the replayed schema holds objects a baseline cannot write:`,
            ...formatExtractOmissions(unwritable),
          ].join("\n"),
        }),
      );
    }
    const pinned = yield* pinnedExtensions(scripts.map(({ script }) => script));
    const encoded = yield* firstMigration(unpin(yield* partsModel(parts), pinned));
    // An empty schema plans nothing.
    const script = yield* beforeCommit(encoded || "BEGIN;\nCOMMIT;", restartStatements(positions));
    return `${downMarker}\n${script}\n`;
  });

export interface TableData {
  /** The digest of the rows' text forms in `C` order; null for an empty table. */
  readonly digest: string | null;
  readonly name: string;
  readonly rows: string;
}

export interface SequenceData {
  readonly isCalled: boolean;
  readonly lastValue: string;
  /** `schema.table.column` for an identity sequence, whose own name follows the table's history. */
  readonly name: string;
}

export interface MaterializedViewData {
  readonly name: string;
  readonly populated: boolean;
}

/** What a restore compares beyond the schema (ADR 0033 Decision 2), each list ordered by name. */
export interface BaselineData {
  readonly materializedViews: readonly MaterializedViewData[];
  readonly sequences: readonly SequenceData[];
  readonly tables: readonly TableData[];
}

const byName = <A extends { readonly name: string }>(items: readonly A[]): readonly A[] =>
  items.toSorted((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

/** The rows, sequence positions and populated flags of the managed scope. */
export const readData = (
  session: PostgresSession,
  scope: readonly string[],
): Effect.Effect<BaselineData, PostgresExecutionError> =>
  Effect.gen(function* () {
    const relations = yield* catalogQuery(
      session,
      "relations with data",
      `SELECT n.nspname AS schema, c.relname AS name, c.relkind::text AS kind,
        c.relispopulated AS populated
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'm') AND ${managedNamespace("n", scope)}
        AND ${notHistory("n", "c")} AND ${notExtensionRelation("c")}`,
    );
    const tables = yield* Effect.forEach(
      relations.filter((row) => row["kind"] !== "m"),
      (row) => {
        const [schema, name] = [String(row["schema"]), String(row["name"])];
        // A reserved alias, so that no column can hide the whole row.
        return Effect.map(
          catalogQuery(
            session,
            `rows of ${schema}.${name}`,
            `SELECT count(*)::text AS rows,
              md5(string_agg(__uncutsql_row::text, E'\\n'
                ORDER BY __uncutsql_row::text COLLATE "C")) AS digest
            FROM ${qualified(schema, name)} AS __uncutsql_row`,
          ),
          ([data]): TableData => ({
            digest: data!["digest"] === null ? null : String(data!["digest"]),
            name: `${schema}.${name}`,
            rows: String(data!["rows"]),
          }),
        );
      },
    );
    const sequences = (yield* readPositions(session, scope)).map(
      ({ column, isCalled, lastValue, name, schema, table }): SequenceData => ({
        isCalled,
        lastValue,
        name: table === null ? `${schema}.${name}` : `${schema}.${table}.${column}`,
      }),
    );
    const materializedViews = relations
      .filter((row) => row["kind"] === "m")
      .map((row): MaterializedViewData => ({
        name: `${String(row["schema"])}.${String(row["name"])}`,
        populated: row["populated"] === true,
      }));
    return {
      materializedViews: byName(materializedViews),
      sequences: byName(sequences),
      tables: byName(tables),
    };
  });

/** What the restore check compares of one replayed tip (ADR 0033 Decision 3). */
export interface ReplayedState {
  readonly data: BaselineData;
  readonly fingerprint: CatalogFingerprint;
  readonly model: DatabaseSchema;
}

const changeIdentity = (change: DatabaseDiff["changes"][number]) =>
  "table" in change
    ? change.table
    : "target" in change
      ? change.target
      : "view" in change
        ? change.view.identity
        : "trigger" in change
          ? change.trigger.identity
          : "namespace" in change
            ? change.namespace.identity
            : "sequence" in change
              ? change.sequence.identity
              : "function" in change
                ? change.function.identity
                : "enum" in change
                  ? change.enum.identity
                  : "extension" in change
                    ? { name: change.extension.name }
                    : "identity" in change.after
                      ? change.after.identity
                      : { name: change.after.name };

/**
 * The fingerprint's object lines, or else core's model diff; a difference neither can name is still
 * listed.
 */
const schemaDifferences = (expected: ReplayedState, actual: ReplayedState) =>
  Effect.gen(function* () {
    const described = describeDifferences(expected.fingerprint, actual.fingerprint);
    if (described.length) {
      return described;
    }
    const { changes } = yield* diffDatabases(expected.model, actual.model).pipe(
      Effect.mapError(
        (error) =>
          new PostgresExecutionError({
            message: `Cannot compare the restored baseline: ${error.message}`,
          }),
      ),
    );
    if (changes.length) {
      return changes.map((change) => `${change._tag} ${JSON.stringify(changeIdentity(change))}`);
    }
    const entries = (Object.keys(actual.fingerprint) as (keyof CatalogFingerprint)[])
      .filter((key) => !isDeepStrictEqual(actual.fingerprint[key], expected.fingerprint[key]))
      .map((key) => `changed catalog entry ${key}`);
    return isDeepStrictEqual(actual.model, expected.model)
      ? entries
      : [...entries, "changed canonical model"];
  });

/** A line for each item of both lists that differs. An item on one side only differs in schema. */
const changed = <A extends { readonly name: string }>(
  expected: readonly A[],
  actual: readonly A[],
  line: (before: A, after: A) => string | undefined,
): readonly string[] => {
  const restored = new Map(actual.map((item) => [item.name, item]));
  return expected.flatMap((before) => {
    const after = restored.get(before.name);
    return (after && line(before, after)) ?? [];
  });
};

const rowCount = (rows: string) => `${rows} ${rows === "1" ? "row" : "rows"}`;

const position = ({ isCalled, lastValue }: SequenceData, other: SequenceData) =>
  isCalled && !other.isCalled ? `${lastValue} (called)` : lastValue;

const population = (populated: boolean) => (populated ? "populated" : "not populated");

const dataDifferences = (expected: BaselineData, actual: BaselineData): readonly string[] => [
  ...changed(expected.tables, actual.tables, (before, after) => {
    if (before.rows !== after.rows) {
      return `changed rows of table ${before.name}: ${rowCount(after.rows)} instead of ${before.rows}`;
    }
    return before.digest === after.digest
      ? undefined
      : `changed rows of table ${before.name}: contents`;
  }),
  ...changed(expected.sequences, actual.sequences, (before, after) =>
    before.lastValue === after.lastValue && before.isCalled === after.isCalled
      ? undefined
      : `changed position of sequence ${before.name}: ${position(after, before)} instead of ${position(before, after)}`,
  ),
  ...changed(expected.materializedViews, actual.materializedViews, (before, after) =>
    before.populated === after.populated
      ? undefined
      : `changed population of materialized view ${before.name}: ${population(after.populated)} instead of ${population(before.populated)}`,
  ),
];

/**
 * ADR 0033 Decision 3: one line per difference of the restored baseline (`actual`) from the replayed
 * prefix (`expected`); none when model, fingerprint and data are identical.
 */
export const restoreDifferences = (
  expected: ReplayedState,
  actual: ReplayedState,
): Effect.Effect<readonly string[], PostgresExecutionError> =>
  Effect.map(schemaDifferences(expected, actual), (lines) => [
    ...lines,
    ...dataDifferences(expected.data, actual.data),
  ]);
