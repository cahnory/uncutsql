// `CREATE DOMAIN`, `ALTER DOMAIN` and `DROP DOMAIN` (ADR 0057 Decision 7). The qualifiers of a
// definition keep their written order, repeats included: the replay, not the parser, judges what
// PostgreSQL refuses at execution (two defaults, `NULL` with `NOT NULL`).
import { Effect } from "effect";

import { encodeError, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import {
  closeParen,
  comma,
  decodeCollationRef,
  decodeQualifiedName,
  encodeCollationRef,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  tagged,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import type { CollationRef, Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { TypeName } from "./type-name.ts";

/** `[schema.]name`, as written. */
export interface DomainName {
  readonly name: string;
  readonly schema?: string;
}

/** `[CONSTRAINT name] CHECK (expression)`; `VALUE` stands for the value. */
export interface DomainCheck {
  readonly _tag: "DomainCheck";
  readonly expression: Expression;
  readonly name?: string;
}

/** `[CONSTRAINT name] NOT NULL`. */
export interface DomainNotNull {
  readonly _tag: "DomainNotNull";
  readonly name?: string;
}

/** `[CONSTRAINT name] NULL`: accepted, and means nothing more. */
export interface DomainNull {
  readonly _tag: "DomainNull";
  readonly name?: string;
}

/** `COLLATE [schema.]collation`. */
export interface DomainCollate extends CollationRef {
  readonly _tag: "DomainCollate";
}

/** `DEFAULT expression`. */
export interface DomainDefault {
  readonly _tag: "DomainDefault";
  readonly expression: Expression;
}

/** One qualifier of `CREATE DOMAIN`, in the order PostgreSQL's grammar lets them be written. */
export type DomainQualifier =
  | DomainCheck
  | DomainCollate
  | DomainDefault
  | DomainNotNull
  | DomainNull;

/** `CREATE DOMAIN [schema.]name [AS] type [qualifier …]`. */
export interface CreateDomain extends DomainName {
  readonly _tag: "CreateDomain";
  readonly qualifiers: readonly DomainQualifier[];
  readonly type: TypeName;
}

/** `ALTER DOMAIN name SET DEFAULT expression`. */
export interface AlterDomainSetDefault extends DomainName {
  readonly _tag: "AlterDomainSetDefault";
  readonly expression: Expression;
}

/** `ALTER DOMAIN name DROP DEFAULT`. */
export interface AlterDomainDropDefault extends DomainName {
  readonly _tag: "AlterDomainDropDefault";
}

/** `ALTER DOMAIN name SET NOT NULL`. */
export interface AlterDomainSetNotNull extends DomainName {
  readonly _tag: "AlterDomainSetNotNull";
}

/** `ALTER DOMAIN name DROP NOT NULL`. */
export interface AlterDomainDropNotNull extends DomainName {
  readonly _tag: "AlterDomainDropNotNull";
}

/** `ALTER DOMAIN name ADD [CONSTRAINT n] CHECK (…) [NOT VALID]` or `ADD [CONSTRAINT n] NOT NULL`. */
export interface AlterDomainAddConstraint extends DomainName {
  readonly _tag: "AlterDomainAddConstraint";
  readonly constraint: DomainCheck | DomainNotNull;
  /** `NOT VALID`, written: only a `CHECK` takes it. */
  readonly notValid?: true;
}

/** `ALTER DOMAIN name DROP CONSTRAINT [IF EXISTS] constraint [CASCADE | RESTRICT]`. */
export interface AlterDomainDropConstraint extends DomainName {
  readonly _tag: "AlterDomainDropConstraint";
  /** `CASCADE`, written. `RESTRICT` is the default, not kept. */
  readonly cascade?: true;
  readonly constraint: string;
  readonly ifExists?: true;
}

/** `ALTER DOMAIN name RENAME CONSTRAINT constraint TO target`. */
export interface AlterDomainRenameConstraint extends DomainName {
  readonly _tag: "AlterDomainRenameConstraint";
  readonly constraint: string;
  readonly target: string;
}

/** `ALTER DOMAIN name VALIDATE CONSTRAINT constraint`. */
export interface AlterDomainValidateConstraint extends DomainName {
  readonly _tag: "AlterDomainValidateConstraint";
  readonly constraint: string;
}

/** `ALTER DOMAIN name OWNER TO role`: a folded name or `CURRENT_ROLE` and the like. */
export interface AlterDomainOwner extends DomainName {
  readonly _tag: "AlterDomainOwner";
  readonly role: string;
}

/** `ALTER DOMAIN name RENAME TO target`. */
export interface AlterDomainRename extends DomainName {
  readonly _tag: "AlterDomainRename";
  readonly target: string;
}

/** `ALTER DOMAIN name SET SCHEMA target`. */
export interface AlterDomainSetSchema extends DomainName {
  readonly _tag: "AlterDomainSetSchema";
  readonly target: string;
}

/** The `ALTER DOMAIN` statements. */
export type AlterDomain =
  | AlterDomainAddConstraint
  | AlterDomainDropConstraint
  | AlterDomainDropDefault
  | AlterDomainDropNotNull
  | AlterDomainOwner
  | AlterDomainRename
  | AlterDomainRenameConstraint
  | AlterDomainSetDefault
  | AlterDomainSetNotNull
  | AlterDomainSetSchema
  | AlterDomainValidateConstraint;

/** `DROP DOMAIN [IF EXISTS] [schema.]name [, …] [CASCADE | RESTRICT]`. */
export interface DropDomain {
  readonly _tag: "DropDomain";
  /** `CASCADE`, written. `RESTRICT` is the default, not kept. */
  readonly cascade?: true;
  /** At least one domain, in written order. */
  readonly domains: readonly DomainName[];
  /** `IF EXISTS`, written: a missing domain is skipped. */
  readonly ifExists?: true;
}

const words = {
  add: keyword("ADD"),
  alter: keyword("ALTER"),
  as: keyword("AS"),
  check: keyword("CHECK"),
  collate: keyword("COLLATE"),
  constraint: keyword("CONSTRAINT"),
  create: keyword("CREATE"),
  default: keyword("DEFAULT"),
  domain: keyword("DOMAIN"),
  drop: keyword("DROP"),
  dropConstraint: phrase("DROP CONSTRAINT"),
  dropDefault: phrase("DROP DEFAULT"),
  dropNotNull: phrase("DROP NOT NULL"),
  ifExists: phrase("IF EXISTS"),
  notNull: phrase("NOT NULL"),
  notValid: phrase("NOT VALID"),
  null: keyword("NULL"),
  ownerTo: phrase("OWNER TO"),
  renameConstraint: phrase("RENAME CONSTRAINT"),
  renameTo: phrase("RENAME TO"),
  setDefault: phrase("SET DEFAULT"),
  setNotNull: phrase("SET NOT NULL"),
  setSchema: phrase("SET SCHEMA"),
  to: keyword("TO"),
  validateConstraint: phrase("VALIDATE CONSTRAINT"),
};

const target = ({ name, schema }: DomainName): DomainName =>
  schema === undefined ? { name } : { name, schema };

/** The expressions of a domain: parenthesized for `CHECK`, bare for `DEFAULT`. */
export interface DomainRules {
  readonly checkExpression: Codec<Expression>;
  readonly defaultExpression: Codec<Expression>;
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}

const named = (name: string | undefined): { readonly name?: string } =>
  name === undefined ? {} : { name };

/** `(expression)` of a `CHECK`. */
const readCheckBody = (rules: DomainRules, state: Reader): Effect.Effect<Expression, ParseError> =>
  Effect.gen(function* () {
    yield* need(state, openParen);
    const value = yield* need(state, rules.checkExpression);
    yield* need(state, closeParen);
    return value;
  });

/** What follows `CONSTRAINT name`, or alone: `CHECK (…)`, `NOT NULL` and, when `nullable`, `NULL`. */
const readConstraint = (
  rules: DomainRules,
  state: Reader,
  name: string | undefined,
  nullable: boolean,
): Effect.Effect<DomainCheck | DomainNotNull | DomainNull | undefined, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, words.check)) !== undefined) {
      const expression = yield* readCheckBody(rules, state);
      return { _tag: "DomainCheck" as const, expression, ...named(name) };
    }
    if ((yield* take(state, words.notNull)) !== undefined) {
      return { _tag: "DomainNotNull" as const, ...named(name) };
    }
    if (nullable && (yield* take(state, words.null)) !== undefined) {
      return { _tag: "DomainNull" as const, ...named(name) };
    }
    return undefined;
  });

const readQualifier = (
  rules: DomainRules,
  state: Reader,
): Effect.Effect<DomainQualifier | undefined, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, words.collate)) !== undefined) {
      return {
        _tag: "DomainCollate" as const,
        ...(yield* decodeCollationRef(rules.names, state)),
      };
    }
    if ((yield* take(state, words.default)) !== undefined) {
      return {
        _tag: "DomainDefault" as const,
        expression: yield* need(state, rules.defaultExpression),
      };
    }
    if ((yield* take(state, words.constraint)) !== undefined) {
      const name = yield* need(state, rules.names.columnId);
      const found = yield* readConstraint(rules, state, name, true);
      return found ?? (yield* rejectAt(state.cursor, "CHECK, NOT NULL or NULL"));
    }
    return yield* readConstraint(rules, state, undefined, true);
  });

const encodeConstraint = (
  rules: DomainRules,
  value: DomainCheck | DomainNotNull | DomainNull,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const head =
      value.name === undefined
        ? ""
        : `CONSTRAINT ${yield* rules.names.columnId.encode(value.name)} `;
    switch (value._tag) {
      case "DomainCheck":
        return `${head}CHECK (${yield* rules.checkExpression.encode(value.expression)})`;
      case "DomainNotNull":
        return `${head}NOT NULL`;
      case "DomainNull":
        return `${head}NULL`;
    }
  });

const encodeQualifier = (
  rules: DomainRules,
  value: DomainQualifier,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    switch (value._tag) {
      case "DomainCollate":
        return `COLLATE ${yield* encodeCollationRef(rules.names, value)}`;
      case "DomainDefault":
        return `DEFAULT ${yield* rules.defaultExpression.encode(value.expression)}`;
      default:
        return yield* encodeConstraint(rules, value);
    }
  });

/** Builds `CREATE DOMAIN`. */
export const createDomainRule = (rules: DomainRules): Codec<CreateDomain> =>
  tagged(
    make<CreateDomain>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.create)) === undefined ||
            (yield* take(state, words.domain)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "CREATE DOMAIN"));
          }
          const name = target(yield* decodeQualifiedName(rules.names, state));
          yield* take(state, words.as);
          const type = yield* need(state, rules.typeName);
          const qualifiers: DomainQualifier[] = [];
          for (;;) {
            const found = yield* readQualifier(rules, state);
            if (found === undefined) {
              break;
            }
            qualifiers.push(found);
          }
          return finish(state, { _tag: "CreateDomain" as const, qualifiers, type, ...name });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.qualifiers)) {
            return yield* encodeError("A CREATE DOMAIN lists its qualifiers");
          }
          const written = [
            `CREATE DOMAIN ${yield* encodeQualifiedName(rules.names, value)} AS ${yield* rules.typeName.encode(value.type)}`,
          ];
          for (const qualifier of value.qualifiers) {
            written.push(yield* encodeQualifier(rules, qualifier));
          }
          return written.join(" ");
        }),
    }),
  );

/** Builds `ALTER DOMAIN`. */
export const alterDomainRule = (rules: DomainRules): Codec<AlterDomain> => {
  const { names } = rules;
  return tagged(
    make<AlterDomain>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.domain)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER DOMAIN"));
          }
          const name = target(yield* decodeQualifiedName(names, state));
          if ((yield* take(state, words.setDefault)) !== undefined) {
            const expression = yield* need(state, rules.defaultExpression);
            return finish(state, { _tag: "AlterDomainSetDefault" as const, expression, ...name });
          }
          if ((yield* take(state, words.dropDefault)) !== undefined) {
            return finish(state, { _tag: "AlterDomainDropDefault" as const, ...name });
          }
          if ((yield* take(state, words.setNotNull)) !== undefined) {
            return finish(state, { _tag: "AlterDomainSetNotNull" as const, ...name });
          }
          if ((yield* take(state, words.dropNotNull)) !== undefined) {
            return finish(state, { _tag: "AlterDomainDropNotNull" as const, ...name });
          }
          if ((yield* take(state, words.add)) !== undefined) {
            const label =
              (yield* take(state, words.constraint)) === undefined
                ? undefined
                : yield* need(state, names.columnId);
            const constraint = yield* readConstraint(rules, state, label, false);
            if (constraint === undefined || constraint._tag === "DomainNull") {
              return yield* rejectAt(state.cursor, "CHECK or NOT NULL");
            }
            if (constraint._tag === "DomainNotNull" && (yield* peek(state, words.notValid))) {
              return yield* rejectAt(
                state.cursor,
                "end of statement (NOT NULL constraints cannot be marked NOT VALID)",
              );
            }
            const notValid = (yield* take(state, words.notValid)) !== undefined;
            return finish(state, {
              _tag: "AlterDomainAddConstraint" as const,
              constraint,
              ...(notValid ? { notValid: true as const } : {}),
              ...name,
            });
          }
          if ((yield* take(state, words.dropConstraint)) !== undefined) {
            const ifExists = (yield* take(state, words.ifExists)) !== undefined;
            const constraint = yield* need(state, names.columnId);
            const behavior = yield* takeDropBehavior(state);
            return finish(state, {
              _tag: "AlterDomainDropConstraint" as const,
              ...behavior,
              constraint,
              ...(ifExists ? { ifExists: true as const } : {}),
              ...name,
            });
          }
          if ((yield* take(state, words.renameConstraint)) !== undefined) {
            const constraint = yield* need(state, names.columnId);
            yield* need(state, words.to);
            const to = yield* need(state, names.columnId);
            return finish(state, {
              _tag: "AlterDomainRenameConstraint" as const,
              constraint,
              target: to,
              ...name,
            });
          }
          if ((yield* take(state, words.validateConstraint)) !== undefined) {
            const constraint = yield* need(state, names.columnId);
            return finish(state, {
              _tag: "AlterDomainValidateConstraint" as const,
              constraint,
              ...name,
            });
          }
          if ((yield* take(state, words.ownerTo)) !== undefined) {
            const role = yield* roleSpec(names, state);
            return finish(state, { _tag: "AlterDomainOwner" as const, role, ...name });
          }
          if ((yield* take(state, words.renameTo)) !== undefined) {
            const to = yield* need(state, names.columnId);
            return finish(state, { _tag: "AlterDomainRename" as const, target: to, ...name });
          }
          if ((yield* take(state, words.setSchema)) !== undefined) {
            const to = yield* need(state, names.columnId);
            return finish(state, { _tag: "AlterDomainSetSchema" as const, target: to, ...name });
          }
          return yield* rejectAt(
            state.cursor,
            "SET, DROP, ADD, RENAME, VALIDATE or OWNER TO (an ALTER DOMAIN action)",
          );
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const head = `ALTER DOMAIN ${yield* encodeQualifiedName(names, value)}`;
          const id = (text: string) => names.columnId.encode(text);
          switch (value._tag) {
            case "AlterDomainSetDefault":
              return `${head} SET DEFAULT ${yield* rules.defaultExpression.encode(value.expression)}`;
            case "AlterDomainDropDefault":
              return `${head} DROP DEFAULT`;
            case "AlterDomainSetNotNull":
              return `${head} SET NOT NULL`;
            case "AlterDomainDropNotNull":
              return `${head} DROP NOT NULL`;
            case "AlterDomainAddConstraint":
              return `${head} ADD ${yield* encodeConstraint(rules, value.constraint)}${value.notValid === true ? " NOT VALID" : ""}`;
            case "AlterDomainDropConstraint":
              return `${head} DROP CONSTRAINT ${value.ifExists === true ? "IF EXISTS " : ""}${yield* id(value.constraint)}${value.cascade === true ? " CASCADE" : ""}`;
            case "AlterDomainRenameConstraint":
              return `${head} RENAME CONSTRAINT ${yield* id(value.constraint)} TO ${yield* id(value.target)}`;
            case "AlterDomainValidateConstraint":
              return `${head} VALIDATE CONSTRAINT ${yield* id(value.constraint)}`;
            case "AlterDomainOwner":
              return `${head} OWNER TO ${yield* encodeRole(names, value.role)}`;
            case "AlterDomainRename":
              return `${head} RENAME TO ${yield* id(value.target)}`;
            case "AlterDomainSetSchema":
              return `${head} SET SCHEMA ${yield* id(value.target)}`;
          }
        }),
    }),
  );
};

/** Builds `DROP DOMAIN`. */
export const dropDomainRule = (names: PostgresNames): Codec<DropDomain> =>
  tagged(
    make<DropDomain>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.domain)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP DOMAIN"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const domains: DomainName[] = [];
          do {
            domains.push(target(yield* decodeQualifiedName(names, state)));
          } while ((yield* take(state, comma)) !== undefined);
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropDomain" as const,
            ...behavior,
            domains,
            ...(ifExists ? { ifExists: true as const } : {}),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.domains) || value.domains.length === 0) {
            return yield* encodeError("A DROP DOMAIN names at least one domain");
          }
          const written = yield* Effect.forEach(value.domains, (item) =>
            encodeQualifiedName(names, item),
          );
          return `DROP DOMAIN ${value.ifExists === true ? "IF EXISTS " : ""}${written.join(", ")}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
