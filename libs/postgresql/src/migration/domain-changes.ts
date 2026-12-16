// The domain operations of a migration (ADR 0057 Decision 7.4): created after the types they use
// and before the tables, dropped after the tables, changed with their `ALTER DOMAIN` form. What
// PostgreSQL cannot alter (the base type, the collation of a domain in use) is
// `UnsupportedTypeChange`, naming the domain and the property.
import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type {
  DatabaseDomain,
  DatabaseFunction,
  DatabaseSchema,
  MigrationProcedure,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { AlterDomain, CreateDomain, DomainCheck } from "../codecs/create-domain.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { domainCollationKey, domainCollationSchemaKey } from "../model/collation-keys.ts";
import {
  baseOf,
  defaultKey,
  domainChecks,
  domainOwner,
  domainStatements,
  notNullOf,
  referencedTypes,
} from "../model/domains.ts";
import type { CreationGroup } from "../model/domains.ts";
import { calledFunctionKeys } from "../model/function-calls.ts";
import { defaultNamespace } from "../model/identity.ts";
import { label, resolvedIdentity } from "./names.ts";
import type { MigrationDiagnostic, MigrationOperation } from "./plan.ts";

/** A domain that is kept, as it was and as it will be, with the statements that change it. */
export interface KeptDomain {
  readonly after: DatabaseDomain;
  readonly before: DatabaseDomain;
  readonly statements: readonly AlterDomain[];
}

type Changed = Extract<MigrationProcedure, { readonly _tag: "AlterDomain" | "RenameDomain" }>;

/** The operations that create, change and drop the domains of a migration. */
export interface DomainOperations {
  /** The creations by domain, with the types each reads: placed among the types' creations. */
  readonly create: readonly CreationGroup<MigrationOperation>[];
  readonly diagnostics: readonly MigrationDiagnostic[];
  /** The drops by domain in creation order, with the types each reads. */
  readonly drop: readonly CreationGroup<MigrationOperation>[];
  /** The domains dropped: `placeDomains` releases what calls a dropped function. */
  readonly dropped: readonly DatabaseDomain[];
  /** The kept domains, with the `ALTER DOMAIN` statements that change each: not renames or moves. */
  readonly kept: readonly KeptDomain[];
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
  after: DatabaseSchema,
  declared: ReadonlySet<string>,
): Effect.Effect<DomainOperations, EncodeError> =>
  Effect.gen(function* () {
    const created: DatabaseDomain[] = [];
    const dropped: DatabaseDomain[] = [];
    const kept: KeptDomain[] = [];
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
        kept.push({ after, before, statements: alterations(before, after) });
      }
    }
    // A domain that no procedure changes can still call a function that the migration drops.
    const known = new Set(
      [...kept.map((item) => item.after), ...created, ...dropped].map((item) =>
        tableKey(item.identity),
      ),
    );
    for (const next of after.domains ?? []) {
      const was = (carried.domains ?? []).find(
        (item) => tableKey(item.identity) === tableKey(next.identity),
      );
      if (was !== undefined && !known.has(tableKey(next.identity))) {
        kept.push({ after: next, before: was, statements: [] });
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
      create: yield* creations(created, declared),
      diagnostics,
      drop: drops,
      dropped,
      kept,
      rename,
    };
  });

/**
 * Takes out of domain statements the `CHECK` and `DEFAULT` that call a function in `written`: they
 * become `ALTER DOMAIN` statements that follow the `CREATE FUNCTION` of the functions they call.
 */
export const deferCalls = (
  statements: readonly (AlterDomain | CreateDomain)[],
  functions: readonly DatabaseFunction[],
  written: ReadonlySet<string>,
): {
  readonly deferred: readonly {
    readonly calls: ReadonlySet<string>;
    readonly statement: AlterDomain;
  }[];
  readonly kept: readonly (AlterDomain | CreateDomain)[];
} => {
  const callsOf = (node: unknown) =>
    new Set([...calledFunctionKeys(node, functions)].filter((key) => written.has(key)));
  const deferred: { calls: ReadonlySet<string>; statement: AlterDomain }[] = [];
  const kept: (AlterDomain | CreateDomain)[] = [];
  // A check follows the ones before it that wait, so that the constraints keep their order.
  const waiting = new Map<string, ReadonlySet<string>>();
  const domainOf = (item: { readonly name: string; readonly schema?: string }) =>
    `${item.schema ?? ""}.${item.name}`;
  for (const item of statements) {
    if (item._tag === "CreateDomain") {
      const name = {
        name: item.name,
        ...(item.schema === undefined ? {} : { schema: item.schema }),
      };
      const qualifiers: CreateDomain["qualifiers"][number][] = [];
      for (const qualifier of item.qualifiers) {
        let calls =
          qualifier._tag === "DomainCheck" || qualifier._tag === "DomainDefault"
            ? callsOf(qualifier.expression)
            : new Set<string>();
        const ahead = qualifier._tag === "DomainCheck" ? waiting.get(domainOf(item)) : undefined;
        if (ahead !== undefined) {
          calls = new Set([...calls, ...ahead]);
        }
        if (calls.size === 0) {
          qualifiers.push(qualifier);
        } else if (qualifier._tag === "DomainCheck") {
          waiting.set(domainOf(item), calls);
          deferred.push({
            calls,
            statement: { _tag: "AlterDomainAddConstraint", constraint: qualifier, ...name },
          });
        } else if (qualifier._tag === "DomainDefault") {
          deferred.push({
            calls,
            statement: { _tag: "AlterDomainSetDefault", expression: qualifier.expression, ...name },
          });
        }
      }
      kept.push({ ...item, qualifiers });
      continue;
    }
    const isCheck =
      item._tag === "AlterDomainAddConstraint" && item.constraint._tag === "DomainCheck";
    let calls = isCheck
      ? callsOf(item.constraint.expression)
      : item._tag === "AlterDomainSetDefault"
        ? callsOf(item.expression)
        : new Set<string>();
    const ahead = isCheck ? waiting.get(domainOf(item)) : undefined;
    if (ahead !== undefined) {
      calls = new Set([...calls, ...ahead]);
    }
    if (calls.size > 0) {
      if (isCheck) {
        waiting.set(domainOf(item), calls);
      }
      deferred.push({ calls, statement: item });
    } else {
      kept.push(item);
    }
  }
  return { deferred, kept };
};

/** What the functions of a migration decide about the domains' `CHECK` and `DEFAULT`. */
export interface FunctionScope {
  readonly after: readonly DatabaseFunction[];
  readonly before: readonly DatabaseFunction[];
  /** The functions phases 7c and 9b drop (recreated or removed). */
  readonly gone: ReadonlySet<string>;
  /** `gone`, and the functions replaced in place whose results may change. */
  readonly rebuilding: ReadonlySet<string>;
  /** The functions phase 8c writes after phase 2d: added, recreated, or replaced in place with changing results. */
  readonly written: ReadonlySet<string>;
}

/** Operations that wait for the functions `calls` to be written. */
export interface Deferred {
  readonly calls: ReadonlySet<string>;
  readonly operations: readonly MigrationOperation[];
}

/** The domain operations placed against the functions of the migration (ADR 0057 Decision 7.6). */
export interface PlacedDomains {
  /** Phase 2d, once the types and domains exist. */
  readonly alter: readonly MigrationOperation[];
  /** The creations, without the parts that call a function written later. */
  readonly create: readonly CreationGroup<MigrationOperation>[];
  /** Right after the `CREATE FUNCTION` of the last function each calls. */
  readonly deferred: readonly Deferred[];
  /** The rebuilt parts, by the function keys they call, for `FunctionDependentsRebuilt`. */
  readonly rebuilt: readonly { readonly keys: readonly string[]; readonly text: string }[];
  /** Phase 6a: the parts that call a function phase 7c or 9b drops, or one replaced in place. */
  readonly released: readonly MigrationOperation[];
}

const alterOperation = (statement: AlterDomain): MigrationOperation => ({
  _tag: "AlterDomain",
  statement,
});

/**
 * Splits the domain operations by the functions they call: a part that calls a function written
 * after phase 2d waits for it, and a part of the before model that calls a function the migration
 * drops or changes is released first and added again.
 */
export const placeDomains = (domains: DomainOperations, scope: FunctionScope): PlacedDomains => {
  const deferred: Deferred[] = [];
  const alter: MigrationOperation[] = [];
  const released: MigrationOperation[] = [];
  const rebuilt: { keys: readonly string[]; text: string }[] = [];
  const writtenCalls = (node: unknown) =>
    new Set([...calledFunctionKeys(node, scope.after)].filter((key) => scope.written.has(key)));
  const callsOf = (node: unknown, keys: ReadonlySet<string>) =>
    [...calledFunctionKeys(node, scope.before)].filter((key) => keys.has(key));
  const defer = (statement: AlterDomain, calls: ReadonlySet<string>) =>
    calls.size > 0
      ? deferred.push({ calls, operations: [alterOperation(statement)] })
      : alter.push(alterOperation(statement));

  const create = domains.create.map(({ items, key, refs }): CreationGroup<MigrationOperation> => {
    const split = deferCalls(
      items.map((item) =>
        item._tag === "CreateDomain"
          ? item.definition
          : (item as { statement: AlterDomain }).statement,
      ) as (CreateDomain | AlterDomain)[],
      scope.after,
      scope.written,
    );
    for (const part of split.deferred) {
      deferred.push({ calls: part.calls, operations: [alterOperation(part.statement)] });
    }
    return {
      items: split.kept.map((statement): MigrationOperation =>
        statement._tag === "CreateDomain"
          ? { _tag: "CreateDomain", definition: statement }
          : alterOperation(statement),
      ),
      key,
      refs,
    };
  });

  for (const { after, before, statements } of domains.kept) {
    const name = target(after.identity);
    const [dropsCheck, dropsDefault] = [
      new Set(
        statements.flatMap((statement) =>
          statement._tag === "AlterDomainDropConstraint" ? [statement.constraint] : [],
        ),
      ),
      statements.some(
        (statement) =>
          statement._tag === "AlterDomainDropDefault" || statement._tag === "AlterDomainSetDefault",
      ),
    ];
    const split = deferCalls(statements, scope.after, scope.written);
    for (const statement of split.kept) {
      alter.push(alterOperation(statement as AlterDomain));
    }
    for (const part of split.deferred) {
      defer(part.statement, part.calls);
    }
    // A part that stays as it is but calls a function that goes or changes is released and added again.
    const afterChecks = domainChecks(after);
    for (const check of domainChecks(before)) {
      const calls = callsOf(check.expression, scope.rebuilding);
      const next = afterChecks.find((item) => item.name === check.name);
      if (calls.length === 0 || dropsCheck.has(check.name) || next === undefined) {
        continue;
      }
      released.push(
        alterOperation({ _tag: "AlterDomainDropConstraint", constraint: check.name, ...name }),
      );
      defer(
        {
          _tag: "AlterDomainAddConstraint",
          constraint: checkOf(next),
          ...(next.notValid === true ? { notValid: true as const } : {}),
          ...name,
        },
        writtenCalls(next.expression),
      );
      rebuilt.push({
        keys: calls,
        text: `check constraint ${check.name} of domain ${label(after.identity)}`,
      });
    }
    const was = before.definition[defaultKey];
    const calls = was === undefined ? [] : callsOf(was, scope.rebuilding);
    if (calls.length > 0 && !dropsDefault) {
      released.push(alterOperation({ _tag: "AlterDomainDropDefault", ...name }));
      defer(
        {
          _tag: "AlterDomainSetDefault",
          expression: was as unknown as Expression,
          ...name,
        },
        writtenCalls(was),
      );
      rebuilt.push({ keys: calls, text: `the default of domain ${label(after.identity)}` });
    }
  }

  // A dropped domain is dropped in phase 9c, after the functions: what calls one goes first.
  for (const domain of domains.dropped) {
    const name = target(domain.identity);
    for (const check of domainChecks(domain)) {
      if (callsOf(check.expression, scope.gone).length > 0) {
        released.push(
          alterOperation({ _tag: "AlterDomainDropConstraint", constraint: check.name, ...name }),
        );
      }
    }
    const was = domain.definition[defaultKey];
    if (was !== undefined && callsOf(was, scope.gone).length > 0) {
      released.push(alterOperation({ _tag: "AlterDomainDropDefault", ...name }));
    }
  }
  return { alter, create, deferred, rebuilt, released };
};
