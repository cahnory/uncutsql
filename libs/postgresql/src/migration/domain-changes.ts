// The domain operations of a migration (ADR 0057 Decision 7.4): created after the types they use
// and before the tables, dropped after the tables, changed with their `ALTER DOMAIN` form. What
// PostgreSQL cannot alter (the base type, the collation of a domain in use) is
// `UnsupportedTypeChange`, naming the domain and the property.
import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type {
  DatabaseDomain,
  DatabaseSchema,
  MigrationProcedure,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { AlterDomain, DomainCheck } from "../codecs/create-domain.ts";
import type { Expression } from "../codecs/expression/types.ts";
import {
  baseOf,
  defaultKey,
  domainChecks,
  domainCollationKey,
  domainCollationSchemaKey,
  domainOwner,
  domainStatements,
  notNullOf,
  referencedTypes,
} from "../model/domains.ts";
import type { CreationGroup } from "../model/domains.ts";
import { defaultNamespace } from "../model/identity.ts";
import { label, resolvedIdentity } from "./names.ts";
import type { MigrationDiagnostic, MigrationOperation } from "./plan.ts";

type Changed = Extract<MigrationProcedure, { readonly _tag: "AlterDomain" | "RenameDomain" }>;

/** The operations that create, change and drop the domains of a migration. */
export interface DomainOperations {
  /** After the types and domains are created: every change that is not a rename or a move. */
  readonly alter: readonly MigrationOperation[];
  /** The creations by domain, with the types each reads: placed among the types' creations. */
  readonly create: readonly CreationGroup<MigrationOperation>[];
  readonly diagnostics: readonly MigrationDiagnostic[];
  /** The drops by domain in creation order, with the types each reads. */
  readonly drop: readonly CreationGroup<MigrationOperation>[];
  /** Before anything is created: the drop of a recreated domain, renames and moves. */
  readonly rename: readonly MigrationOperation[];
}

const target = (identity: TableIdentity) => resolvedIdentity(identity);

/** The creation of domains, as groups: one per domain, the `ALTER DOMAIN` that completes it included. */
const creations = (
  domains: readonly DatabaseDomain[],
  declared: ReadonlySet<string>,
): Effect.Effect<readonly CreationGroup<MigrationOperation>[], EncodeError> =>
  Effect.gen(function* () {
    const groups = new Map<string, CreationGroup<MigrationOperation>>();
    for (const statement of yield* domainStatements({ domains, tables: [] }, declared)) {
      const key = `${statement.schema}.${statement.name}`;
      const found = groups.get(key);
      const item: MigrationOperation =
        statement._tag === "CreateDomain"
          ? { _tag: "CreateDomain", definition: statement }
          : { _tag: "AlterDomain", statement };
      groups.set(key, {
        items: [...(found?.items ?? []), item],
        key,
        // The statement that creates the domain reads its types; the others read none by name.
        refs: found?.refs ?? referencedTypes(statement),
      });
    }
    return [...groups.values()];
  });

/** Whether a node of a model names the domain, as a type. */
const names = (node: unknown, key: string): boolean => {
  if (Array.isArray(node)) {
    return node.some((item) => names(item, key));
  }
  if (!isRecord(node)) {
    return false;
  }
  if (
    typeof node["name"] === "string" &&
    (node["kind"] === "domain" || node["userDefined"] === true) &&
    tableKey({
      name: node["name"],
      schema: typeof node["schema"] === "string" ? node["schema"] : defaultNamespace,
    }) === key
  ) {
    return true;
  }
  return Object.values(node).some((item) => names(item, key));
};

/** The objects of the model that use the domain: columns, other domains, types, functions, views. */
const domainUsers = (domain: DatabaseDomain, model: DatabaseSchema): readonly string[] => {
  const key = tableKey(domain.identity);
  const found: string[] = [];
  const add = (kind: string, identity: TableIdentity, node: unknown) => {
    if (tableKey(identity) !== key && names(node, key)) {
      found.push(`${kind} ${label(identity)}`);
    }
  };
  model.tables.forEach((table) => add("table", table.identity, table));
  (model.domains ?? []).forEach((item) => add("domain", item.identity, item.definition));
  (model.types ?? []).forEach((item) => add("type", item.identity, item.definition));
  (model.views ?? []).forEach((item) => add("view", item.identity, item));
  (model.functions ?? []).forEach((item) =>
    add("function", { name: item.name, schema: item.identity?.schema ?? defaultNamespace }, item),
  );
  return found;
};

const checkOf = (check: ReturnType<typeof domainChecks>[number]): DomainCheck => ({
  _tag: "DomainCheck",
  expression: check.expression as unknown as Expression,
  name: check.name,
});

/** The `ALTER DOMAIN` statements that take `before` to `after` in place, once renamed and moved. */
const alterations = (before: DatabaseDomain, after: DatabaseDomain): readonly AlterDomain[] => {
  const name = target(after.identity);
  const statements: AlterDomain[] = [];
  const notNull = [notNullOf(before), notNullOf(after)] as const;
  const [oldChecks, newChecks] = [domainChecks(before), domainChecks(after)];
  const same = (left: unknown, right: unknown) =>
    schemaValueEqual((left ?? null) as SchemaValue, (right ?? null) as SchemaValue);
  // A check that changes its expression, or that goes back to `NOT VALID`, is dropped and added.
  const replaced = new Set(
    newChecks
      .filter((check) => {
        const old = oldChecks.find((item) => item.name === check.name);
        return (
          old !== undefined &&
          (!same(old.expression, check.expression) ||
            (check.notValid === true && old.notValid !== true))
        );
      })
      .map((check) => check.name),
  );
  const afterNames = new Set(newChecks.map((check) => check.name));
  for (const old of oldChecks) {
    if (!afterNames.has(old.name) || replaced.has(old.name)) {
      statements.push({ _tag: "AlterDomainDropConstraint", constraint: old.name, ...name });
    }
  }
  if (notNull[0] !== undefined && notNull[1] === undefined) {
    statements.push({ _tag: "AlterDomainDropNotNull", ...name });
  }
  const [was, will] = [before.definition[defaultKey], after.definition[defaultKey]];
  if (!same(was, will)) {
    statements.push(
      will === undefined
        ? { _tag: "AlterDomainDropDefault", ...name }
        : { _tag: "AlterDomainSetDefault", expression: will as unknown as Expression, ...name },
    );
  }
  if (notNull[0] === undefined && notNull[1] !== undefined) {
    statements.push({
      _tag: "AlterDomainAddConstraint",
      constraint: { _tag: "DomainNotNull", name: notNull[1].name },
      ...name,
    });
  } else if (
    notNull[0] !== undefined &&
    notNull[1] !== undefined &&
    notNull[0].name !== notNull[1].name
  ) {
    statements.push({
      _tag: "AlterDomainRenameConstraint",
      constraint: notNull[0].name,
      target: notNull[1].name,
      ...name,
    });
  }
  const oldNames = new Set(oldChecks.map((check) => check.name));
  for (const check of newChecks) {
    const old = oldChecks.find((item) => item.name === check.name);
    if (old === undefined || replaced.has(check.name)) {
      statements.push({
        _tag: "AlterDomainAddConstraint",
        constraint: checkOf(check),
        ...(check.notValid === true ? { notValid: true as const } : {}),
        ...name,
      });
    } else if (oldNames.has(check.name) && old.notValid === true && check.notValid !== true) {
      statements.push({ _tag: "AlterDomainValidateConstraint", constraint: check.name, ...name });
    }
  }
  const [owner, next] = [domainOwner(before), domainOwner(after)];
  if (owner !== next) {
    statements.push({ _tag: "AlterDomainOwner", role: next ?? "CURRENT_USER", ...name });
  }
  return statements;
};

/**
 * The operations of the domain procedures. `original` is the model the migration starts from and
 * `carried` the same with the renames of types carried into every reference, which a domain
 * is compared with.
 */
export const domainOperations = (
  procedures: readonly MigrationProcedure[],
  original: DatabaseSchema,
  carried: DatabaseSchema,
  declared: ReadonlySet<string>,
): Effect.Effect<DomainOperations, EncodeError> =>
  Effect.gen(function* () {
    const created: DatabaseDomain[] = [];
    const dropped: DatabaseDomain[] = [];
    const alter: MigrationOperation[] = [];
    const rename: MigrationOperation[] = [];
    const diagnostics: MigrationDiagnostic[] = [];
    for (const procedure of procedures) {
      if (procedure._tag === "CreateDomain") {
        created.push(procedure.domain);
      } else if (procedure._tag === "DropDomain") {
        dropped.push(procedure.domain);
      } else if (procedure._tag === "AlterDomain" || procedure._tag === "RenameDomain") {
        const { after, before: written } = procedure as Changed;
        const before =
          (carried.domains ?? []).find(
            (item) => tableKey(item.identity) === tableKey(after.identity),
          ) ?? written;
        const refuse = (property: string, reason = "") =>
          diagnostics.push({
            code: "UnsupportedTypeChange",
            message: `Domain ${label(written.identity)} changes its ${property}${reason}, which PostgreSQL cannot change in place; drop and create the domain, or write the ALTER DOMAIN by hand`,
            table: target(written.identity),
          });
        if (!schemaValueEqual(baseOf(before) as never, baseOf(after) as never)) {
          refuse("base type");
          continue;
        }
        if (before.comment !== after.comment) {
          // `COMMENT ON DOMAIN` is not replayed, so a comment is never written: refused, not dropped.
          refuse("comment");
          continue;
        }
        const collated = [domainCollationKey, domainCollationSchemaKey].some(
          (key) =>
            !schemaValueEqual(
              (before.definition[key] ?? null) as SchemaValue,
              (after.definition[key] ?? null) as SchemaValue,
            ),
        );
        if (collated) {
          const users = domainUsers(written, original);
          if (users.length > 0) {
            refuse("collation", `, and ${users.join(", ")} use${users.length === 1 ? "s" : ""} it`);
          } else {
            // Nothing uses the domain: it is dropped under its name and created again.
            rename.push({ _tag: "DropDomain", domain: target(written.identity) });
            created.push(after);
          }
          continue;
        }
        const [from, to] = [target(written.identity), target(after.identity)];
        if (from.name !== to.name) {
          rename.push({
            _tag: "AlterDomain",
            statement: { _tag: "AlterDomainRename", ...from, target: to.name },
          });
        }
        if (from.schema !== to.schema) {
          rename.push({
            _tag: "AlterDomain",
            statement: {
              _tag: "AlterDomainSetSchema",
              name: to.name,
              schema: from.schema,
              target: to.schema,
            },
          });
        }
        alter.push(
          ...alterations(before, after).map((statement): MigrationOperation => ({
            _tag: "AlterDomain",
            statement,
          })),
        );
      }
    }
    const drops = (yield* creations(dropped, declared)).map(
      ({ items, key, refs }): CreationGroup<MigrationOperation> => {
        const created = items[0] as Extract<MigrationOperation, { readonly _tag: "CreateDomain" }>;
        return {
          items: [
            {
              _tag: "DropDomain",
              domain: { name: created.definition.name, schema: created.definition.schema! },
            },
          ],
          key,
          refs,
        };
      },
    );
    return {
      alter,
      create: yield* creations(created, declared),
      diagnostics,
      drop: drops,
      rename,
    };
  });
