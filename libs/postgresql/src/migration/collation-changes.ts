// The collation operations of a migration (ADR 0057 Decision 8.5): created first, dropped last,
// renamed, moved and re-owned with `ALTER COLLATION`. PostgreSQL cannot alter the other properties,
// so a changed one drops and creates the collation when no object uses it.
import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import { schemaValueEqual } from "@uncutsql/core";
import type {
  DatabaseCollation,
  DatabaseSchema,
  MigrationProcedure,
  TableIdentity,
} from "@uncutsql/core";

import { collationStatements, collationUsers, orderCollations } from "../model/collations.ts";
import { defaultNamespace } from "../model/identity.ts";
import type { MigrationDiagnostic, MigrationOperation } from "./plan.ts";

const qualified = ({ name, schema }: TableIdentity): { name: string; schema: string } => ({
  name,
  schema: schema ?? defaultNamespace,
});

/** How the model keys name the properties that PostgreSQL cannot alter. */
const propertyNames: Readonly<Record<string, string>> = {
  deterministic: "determinism",
  from: "source collation",
  fromSchema: "source collation",
  lcCollate: "LC_COLLATE",
  lcCtype: "LC_CTYPE",
  locale: "locale",
  provider: "provider",
  rules: "rules",
  version: "version",
};

/** The properties of `after` that differ from `before`, besides the owner, in a stable order. */
const changedProperties = (before: DatabaseCollation, after: DatabaseCollation): string[] => {
  const keys = new Set([...Object.keys(before.definition), ...Object.keys(after.definition)]);
  keys.delete("owner");
  const changed = [...keys]
    .filter(
      (key) => !schemaValueEqual(before.definition[key] ?? null, after.definition[key] ?? null),
    )
    .toSorted()
    .map((key) => propertyNames[key] ?? key);
  return before.comment === after.comment ? changed : [...changed, "comment"];
};

/**
 * `create` (phase 2a: before the extensions, types, domains and tables), `drop` (before the
 * namespaces are dropped, after every object that used a collation) and the `diagnostics` of the
 * changes that PostgreSQL cannot make in place to a collation that `original` uses.
 */
export const collationOperations = (
  procedures: readonly MigrationProcedure[],
  original: DatabaseSchema,
  declared: ReadonlySet<string>,
): Effect.Effect<
  {
    readonly create: readonly MigrationOperation[];
    readonly diagnostics: readonly MigrationDiagnostic[];
    readonly drop: readonly MigrationOperation[];
  },
  EncodeError
> =>
  Effect.gen(function* () {
    const created: DatabaseCollation[] = [];
    const dropped: DatabaseCollation[] = [];
    const recreated: DatabaseCollation[] = [];
    const diagnostics: MigrationDiagnostic[] = [];
    const alters: MigrationOperation[] = [];
    const recreations: MigrationOperation[] = [];
    for (const procedure of procedures) {
      if (procedure._tag === "CreateCollation") {
        created.push(procedure.collation);
      } else if (procedure._tag === "DropCollation") {
        dropped.push(procedure.collation);
      } else if (procedure._tag === "AlterCollation" || procedure._tag === "RenameCollation") {
        const { after, before } = procedure;
        const properties = changedProperties(before, after);
        if (properties.length) {
          const users = collationUsers(before.identity, original);
          const name = `${qualified(before.identity).schema}.${before.name}`;
          if (users.length) {
            diagnostics.push({
              code: "UnsupportedCollationChange",
              message: `Collation ${name} changes its ${properties.join(", ")}, which PostgreSQL cannot alter, and ${users.join(", ")} use${users.length === 1 ? "s" : ""} it; stop using the collation in an earlier migration, or create a collation under another name`,
              table: qualified(before.identity),
            });
          } else {
            recreations.push({ _tag: "DropCollation", collation: qualified(before.identity) });
            recreated.push(after);
          }
          continue;
        }
        const from = qualified(before.identity);
        const to = qualified(after.identity);
        if (from.name !== to.name) {
          alters.push({
            _tag: "AlterCollation",
            statement: { _tag: "AlterCollationRename", ...from, target: to.name },
          });
        }
        if (from.schema !== to.schema) {
          alters.push({
            _tag: "AlterCollation",
            statement: {
              _tag: "AlterCollationSetSchema",
              name: to.name,
              schema: from.schema,
              target: to.schema,
            },
          });
        }
        const owner = after.definition["owner"];
        if (before.definition["owner"] !== owner) {
          alters.push({
            _tag: "AlterCollation",
            statement: {
              _tag: "AlterCollationOwner",
              ...to,
              role: typeof owner === "string" ? owner : "CURRENT_USER",
            },
          });
        }
      }
    }
    const statements = yield* collationStatements(
      { collations: [...created, ...recreated], tables: [] },
      declared,
    );
    const create = statements.map((statement): MigrationOperation => {
      return statement._tag === "AlterCollationOwner"
        ? { _tag: "AlterCollation", statement }
        : { _tag: "CreateCollation", definition: statement };
    });
    return {
      create: [...recreations, ...create, ...alters],
      diagnostics,
      drop: orderCollations(dropped)
        .toReversed()
        .map((item): MigrationOperation => ({
          _tag: "DropCollation",
          collation: qualified(item.identity),
        })),
    };
  });
