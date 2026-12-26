import { Effect, Result } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError, TableIdentity } from "@uncutsql/core";
import { orderSchemaDocuments, tableKey } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import type { Statement } from "./codecs/schema.ts";
import { fromDatabaseSchema } from "./database.ts";
import { schema } from "./grammar.ts";
import { trivia } from "./lexer/trivia.ts";
import { relationIdentity, relationLabel } from "./model/identity.ts";
import { schemaDependencies } from "./schema-dependencies.ts";

/*
 * MYF-11 internal layout slice (L1): write a model as the parts of an output layout. Internal
 * relative-path module only: no package export, no capability claim, no MYF-11 closure, and no
 * physical CLI byte-order claim (partFilenames/schemaFiles agreement is a later gate).
 *
 * Path grammar (exact segments, never folded or relativized):
 * - named managed namespace: `0-databases/<db>/database`;
 * - qualified external table: `1-externals/<db>/<table>`;
 * - managed table: `2-tables/<db>/<table>`;
 * - managed view: `3-views/<db>/<view>`.
 * For managed tables and views `<db>` is the written qualifier, else the exact nonempty
 * `connectionDatabase` — for the PATH only: SQL, model identities and dependency keys keep the
 * written qualifier. No database part is ever invented for the connection database or an
 * external database, and external declarations never take the connection fallback.
 *
 * The writer is called directly, never through a canonical model, because canonicalization
 * erases the definitions being restored; its refusals propagate unchanged. Each part carries an
 * explicit tagged owner as well as its path: grouping by exact path JSON is allowed only within
 * one owner, and two distinct owners receiving one path are refused, never silently merged.
 * Parts are sorted by the private MySQL path order below, then ordered by
 * `orderSchemaDocuments` over the same documents a directory reader parses; a cycle is a
 * path-aware `EncodeError`, never a fallback to path order. `name` is display-only.
 */

/** One part of the output layout. */
export interface SchemaPart {
  /** Display only: never an identity, grouping or ordering key. */
  readonly name: string;
  /** The exact identity segments of the part. */
  readonly path: readonly string[];
  /** The part formatted as one document. */
  readonly sql: string;
}

/** The options of `schemaParts`. */
export interface SchemaPartsOptions {
  /** The exact resolved `DATABASE()`: nonempty, never folded, never a placeholder. */
  readonly connectionDatabase: string;
}

/** The explicit tagged owner of a part; grouping never merges two distinct owners. */
type Owner =
  | { readonly identity: TableIdentity; readonly tag: "external" | "table" | "view" }
  | { readonly name: string; readonly tag: "database" };

/** The exact grouping key of an owner. */
const ownerKey = (owner: Owner): string =>
  owner.tag === "database"
    ? JSON.stringify([owner.tag, owner.name])
    : JSON.stringify([owner.tag, tableKey(owner.identity)]);

/** The path, explicit owner and display name assigned to one written statement. */
interface Assignment {
  readonly name: string;
  readonly owner: Owner;
  readonly path: readonly string[];
}

/** One grouped part before ordering. */
interface GroupedPart {
  readonly name: string;
  readonly ownerKey: string;
  readonly path: readonly string[];
  readonly statements: Statement[];
}

const refuse = (message: string): Effect.Effect<never, EncodeError> =>
  Effect.fail(new EncodeError({ message }));

const schemaDocument = document(schema, trivia);

/**
 * The path, explicit owner and display name of one written statement. The connection database
 * substitutes into a managed object's path only; external declarations require an exact
 * qualified database and never take the connection fallback. Any statement tag the current
 * writer does not emit is refused, so a future tag fails closed instead of being misfiled.
 */
const assignment = (
  statement: Statement,
  connectionDatabase: string,
): Effect.Effect<Assignment, EncodeError> => {
  switch (statement._tag) {
    case "CreateDatabase":
      return Effect.succeed({
        name: statement.name,
        owner: { name: statement.name, tag: "database" },
        path: ["0-databases", statement.name, "database"],
      });
    case "DeclareExternalTable": {
      if (statement.database === undefined) {
        return refuse(
          `External table ${statement.name} has no database qualifier; an external declaration needs an exact qualified database, never the connection fallback`,
        );
      }
      const identity = relationIdentity(statement.database, statement.name);
      if (statement.database === connectionDatabase) {
        return refuse(
          `External table ${relationLabel(identity)} belongs to the connection database ${connectionDatabase}, which is managed, not external`,
        );
      }
      return Effect.succeed({
        name: relationLabel(identity),
        owner: { identity, tag: "external" },
        path: ["1-externals", statement.database, statement.name],
      });
    }
    case "CreateTable": {
      const identity = relationIdentity(statement.database, statement.name);
      return Effect.succeed({
        name: relationLabel(identity),
        owner: { identity, tag: "table" },
        path: ["2-tables", statement.database ?? connectionDatabase, statement.name],
      });
    }
    case "CreateView": {
      const identity = relationIdentity(statement.database, statement.name);
      return Effect.succeed({
        name: relationLabel(identity),
        owner: { identity, tag: "view" },
        path: ["3-views", statement.database ?? connectionDatabase, statement.name],
      });
    }
    default:
      return refuse(`The statement ${statement._tag} has no schema part assignment`);
  }
};

/**
 * The private MySQL path order: exact segments compared lexicographically by code point, then
 * the shorter path first when every shared segment is equal. Total and deterministic over exact
 * path arrays; MySQL-owned and unexported, with no core or PostgreSQL sharing in this slice.
 */
const byPath = (left: readonly string[], right: readonly string[]): number => {
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index++) {
    const order = compareCodePoints(left[index]!, right[index]!);
    if (order !== 0) {
      return order;
    }
  }
  return left.length - right.length;
};

/**
 * The parts of a model in load order, without empty ones: `fromDatabaseSchema`'s statements
 * grouped by exact path within one explicit tagged owner, each part formatted as one document.
 * Parts are sorted by path, then ordered by `orderSchemaDocuments` on what each part declares
 * and needs, so joined in the returned order they read as one document. Directory readers apply
 * the same dependency algorithm to a different initial order — their mapped filename order
 * rather than this private logical path order — so no physical order identity is implied.
 * Parts that need each other in a loop cannot be written: the failure names their paths.
 * Constraints and indexes stay inline, foreign keys included. An empty valid model yields no
 * parts; an empty named namespace keeps its declaration.
 */
export const schemaParts = (
  model: DatabaseSchema,
  options: SchemaPartsOptions,
): Effect.Effect<readonly SchemaPart[], EncodeError | SchemaDiffError> =>
  Effect.gen(function* () {
    const connectionDatabase = options.connectionDatabase;
    if (connectionDatabase === "") {
      return yield* refuse(
        "schemaParts needs the exact nonempty resolved connection database name",
      );
    }
    // Direct writer call, never canonicalized first: canonicalization erases the definitions
    // being restored. Writer refusals propagate unchanged.
    const statements = yield* fromDatabaseSchema(model);
    // Group by exact path JSON, only within one explicit tagged owner: two distinct owners
    // receiving one path are refused, never silently merged. Grouping runs before the
    // connection/namespace identity check below, so an actual object collision reports a
    // distinct-owner collision rather than the more general identity ambiguity.
    const parts = new Map<string, GroupedPart>();
    for (const statement of statements) {
      const assigned = yield* assignment(statement, connectionDatabase);
      const id = JSON.stringify(assigned.path);
      const key = ownerKey(assigned.owner);
      const existing = parts.get(id);
      if (existing === undefined) {
        parts.set(id, {
          name: assigned.name,
          ownerKey: key,
          path: assigned.path,
          statements: [statement],
        });
      } else if (existing.ownerKey !== key) {
        return yield* refuse(
          `The path ${assigned.path.join("/")} is assigned to two distinct owners; parts never merge them`,
        );
      } else {
        existing.statements.push(statement);
      }
    }
    // The connection database is managed and unnamed in the model: it is never a named
    // namespace, and unqualified connection objects never merge with qualified namespace ones.
    for (const namespace of Array.isArray(model.namespaces) ? model.namespaces : []) {
      if (namespace.name === connectionDatabase) {
        return yield* refuse(
          `The connection database ${connectionDatabase} is also a named namespace; unqualified connection objects and qualified namespace objects would share one path`,
        );
      }
    }
    const sorted = [...parts.values()].toSorted((left, right) => byPath(left.path, right.path));
    const encoded = yield* Effect.forEach(sorted, (part) =>
      Effect.map(schemaDocument.encode(part.statements), (sql) => ({ ...part, sql })),
    );
    // Decoding proves each part reads back and feeds the same dependency hook a directory
    // reader uses; both sides run that one algorithm on their own initial order, which says
    // nothing about physical CLI byte-order agreement (partFilenames/schemaFiles, a later gate).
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
      const pathOf = (index: number): string => encoded[index]!.path.join("/");
      return yield* Effect.fail(
        new EncodeError({
          message: [
            "The model cannot be written as parts: they need each other in a loop",
            ...order.failure.steps.map(
              (step) =>
                `  ${pathOf(step.document)} statement ${step.statement + 1} needs ${step.label}, declared in ${pathOf(step.declaredBy)}`,
            ),
          ].join("\n"),
        }),
      );
    }
    return order.success.map((index) => {
      const part = encoded[index]!;
      return { name: part.name, path: part.path, sql: part.sql };
    });
  });
