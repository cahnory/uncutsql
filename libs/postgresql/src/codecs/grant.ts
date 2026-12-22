import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import { commonOptionCodecs } from "./create-function.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  rejectForms,
  take,
  takeDropBehavior,
  unsupported,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { encodeRoles, roleList } from "./role.ts";

/** A privilege, with the columns of a column privilege. */
export interface GrantPrivilege {
  /** At least one column when present; only `SELECT`, `INSERT`, `UPDATE` and `REFERENCES`. */
  readonly columns?: readonly string[];
  /**
   * Upper case: `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `REFERENCES`, `TRIGGER`,
   * `MAINTAIN` or `USAGE`; also `CREATE`, `CONNECT`, `TEMPORARY`, `EXECUTE`, `SET` or
   * `ALTER SYSTEM` in `GrantPrivileges` and `RevokePrivileges`.
   */
  readonly name: string;
}

/** `PUBLIC`, or a role: a folded name or one of `CURRENT_ROLE`, `CURRENT_USER`, `SESSION_USER`. */
export type Grantee =
  | { readonly _tag: "Public" }
  | { readonly _tag: "Role"; readonly group?: true; readonly role: string };

/**
 * `GRANT { privilege [(column, …)] [, …] | ALL [PRIVILEGES] } ON [TABLE | SEQUENCE] name [, …] TO
 * grantee [, …] [WITH GRANT OPTION] [GRANTED BY role_spec]`: the table and sequence form. Only a
 * schema element of `CREATE SCHEMA` reads it.
 */
export interface Grant {
  readonly _tag: "Grant";
  readonly grantedBy?: string;
  readonly grantees: readonly Grantee[];
  /** `WITH GRANT OPTION`. */
  readonly grantOption?: true;
  /** `TABLE` or `SEQUENCE`, when written. */
  readonly kind?: "SEQUENCE" | "TABLE";
  readonly objects: readonly { readonly name: string; readonly schema?: string }[];
  /** `"ALL"` for `ALL [PRIVILEGES]`. */
  readonly privileges: "ALL" | readonly GrantPrivilege[];
}

const words = {
  all: keyword("ALL"),
  allPrivileges: phrase("ALL PRIVILEGES"),
  grant: keyword("GRANT"),
  grantedBy: phrase("GRANTED BY"),
  grantOption: phrase("WITH GRANT OPTION"),
  grantOptionFor: phrase("GRANT OPTION FOR"),
  group: keyword("GROUP"),
  on: keyword("ON"),
  public: keyword("PUBLIC"),
  sequence: keyword("SEQUENCE"),
  table: keyword("TABLE"),
  to: keyword("TO"),
};

const columnPrivileges = ["INSERT", "REFERENCES", "SELECT", "UPDATE"];
const wholePrivileges = ["DELETE", "MAINTAIN", "TRIGGER", "TRUNCATE", "USAGE"];
const privilegeWords = [...columnPrivileges, ...wholePrivileges].map(
  (word) => [word, keyword(word)] as const,
);

const privilegeEntry = (word: string, written: string = word) => [word, phrase(written)] as const;

/** Every privilege word of PostgreSQL: which ones a target takes is a replay rule. */
const objectPrivilegeWords = [
  ...privilegeWords,
  privilegeEntry("CREATE"),
  privilegeEntry("CONNECT"),
  privilegeEntry("TEMPORARY"),
  privilegeEntry("TEMPORARY", "TEMP"),
  privilegeEntry("EXECUTE"),
  privilegeEntry("SET"),
  privilegeEntry("ALTER SYSTEM"),
];

/** `ALL [PRIVILEGES]`, or `privilege [(column, …)] [, …]` of `known`. */
const readPrivileges = (
  names: PostgresNames,
  state: Reader,
  known: readonly (readonly [string, Codec<void>])[],
  expected: string,
): Effect.Effect<Grant["privileges"], ParseError> =>
  Effect.gen(function* () {
    if (
      (yield* take(state, words.allPrivileges)) !== undefined ||
      (yield* take(state, words.all)) !== undefined
    ) {
      return "ALL";
    }
    const list: GrantPrivilege[] = [];
    do {
      let name: string | undefined;
      for (const [word, codec] of known) {
        if ((yield* take(state, codec)) !== undefined) {
          name = word;
          break;
        }
      }
      if (name === undefined) {
        return yield* Effect.fail(parseError(state.cursor, expected));
      }
      let columns: string[] | undefined;
      if (columnPrivileges.includes(name) && (yield* peek(state, openParen))) {
        yield* need(state, openParen);
        columns = [];
        do {
          columns.push(yield* need(state, names.columnId));
        } while ((yield* take(state, comma)) !== undefined);
        yield* need(state, closeParen);
      }
      list.push({ name, ...(columns === undefined ? {} : { columns }) });
    } while ((yield* take(state, comma)) !== undefined);
    return list;
  });

const encodePrivileges = (names: PostgresNames, privileges: Grant["privileges"]) =>
  Effect.gen(function* () {
    if (privileges === "ALL") {
      return "ALL";
    }
    const written: string[] = [];
    for (const privilege of privileges) {
      const columns: string[] = [];
      for (const column of privilege.columns ?? []) {
        columns.push(yield* names.columnId.encode(column));
      }
      written.push(
        columns.length === 0 ? privilege.name : `${privilege.name} (${columns.join(", ")})`,
      );
    }
    return written.join(", ");
  });

/** The object kinds of `GRANT … ON` that are not tables and sequences. */
const otherObjects: readonly (readonly [Codec<void>, string])[] = [
  [phrase("ALL SEQUENCES"), "GRANT ON ALL SEQUENCES IN SCHEMA"],
  [phrase("ALL TABLES"), "GRANT ON ALL TABLES IN SCHEMA"],
  [phrase("ALL FUNCTIONS"), "GRANT ON ALL FUNCTIONS IN SCHEMA"],
  [phrase("ALL PROCEDURES"), "GRANT ON ALL PROCEDURES IN SCHEMA"],
  [phrase("ALL ROUTINES"), "GRANT ON ALL ROUTINES IN SCHEMA"],
  [keyword("DATABASE"), "GRANT ON DATABASE"],
  [keyword("DOMAIN"), "GRANT ON DOMAIN"],
  [phrase("FOREIGN DATA WRAPPER"), "GRANT ON FOREIGN DATA WRAPPER"],
  [phrase("FOREIGN SERVER"), "GRANT ON FOREIGN SERVER"],
  [keyword("FUNCTION"), "GRANT ON FUNCTION"],
  [keyword("LANGUAGE"), "GRANT ON LANGUAGE"],
  [phrase("LARGE OBJECT"), "GRANT ON LARGE OBJECT"],
  [keyword("PARAMETER"), "GRANT ON PARAMETER"],
  [keyword("PROCEDURE"), "GRANT ON PROCEDURE"],
  [keyword("ROUTINE"), "GRANT ON ROUTINE"],
  [keyword("SCHEMA"), "GRANT ON SCHEMA"],
  [keyword("TABLESPACE"), "GRANT ON TABLESPACE"],
  [keyword("TYPE"), "GRANT ON TYPE"],
];

/** `PUBLIC` or a `role_spec`: the grantee of `GRANT`, and a role of a policy. */
export const publicOrRole = (names: PostgresNames, state: ReturnType<typeof reader>) =>
  Effect.gen(function* () {
    if ((yield* take(state, words.public)) !== undefined) {
      return { _tag: "Public" } satisfies Grantee;
    }
    return { _tag: "Role", role: yield* roleSpec(names, state) } satisfies Grantee;
  });

/** A grantee as written: `PUBLIC`, `GROUP role` or a role. */
export const encodeGrantee = (names: PostgresNames, grantee: Grantee) =>
  grantee._tag === "Public"
    ? Effect.succeed("PUBLIC")
    : Effect.map(
        encodeRole(names, grantee.role),
        (role) => `${grantee.group === true ? "GROUP " : ""}${role}`,
      );

/**
 * `grantee [, …]`, each `PUBLIC`, a role or `GROUP role`; `groupRole` reads the role after
 * `GROUP`.
 */
const readGrantees = (
  names: PostgresNames,
  state: Reader,
  groupRole: (state: Reader) => Effect.Effect<Grantee, ParseError>,
) =>
  Effect.gen(function* () {
    const grantees: Grantee[] = [];
    do {
      if ((yield* take(state, words.group)) !== undefined) {
        const grantee = yield* groupRole(state);
        grantees.push(grantee._tag === "Public" ? grantee : { ...grantee, group: true });
      } else {
        grantees.push(yield* publicOrRole(names, state));
      }
    } while ((yield* take(state, comma)) !== undefined);
    return grantees;
  });

const encodeGrantees = (names: PostgresNames, grantees: readonly Grantee[]) =>
  Effect.gen(function* () {
    const written: string[] = [];
    for (const grantee of grantees) {
      written.push(yield* encodeGrantee(names, grantee));
    }
    return written.join(", ");
  });

/** `GRANTED BY role_spec`, when written. */
const readGrantedBy = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    return (yield* take(state, words.grantedBy)) === undefined
      ? undefined
      : yield* roleSpec(names, state);
  });

const encodeGrantedBy = (names: PostgresNames, role: string | undefined) =>
  role === undefined
    ? Effect.succeed([])
    : Effect.map(encodeRole(names, role), (written) => [`GRANTED BY ${written}`]);

/** Builds the `GRANT` of a schema element. It is not a statement of its own. */
export const grantRule = (names: PostgresNames): Codec<Grant> =>
  located(
    "Grant",
    make<Grant>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.grant)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "GRANT"));
          }
          const privileges = yield* readPrivileges(
            names,
            state,
            privilegeWords,
            "a table or sequence privilege",
          );
          yield* need(state, words.on);
          yield* rejectForms(state, otherObjects);
          const kind =
            (yield* take(state, words.table)) !== undefined
              ? ("TABLE" as const)
              : (yield* take(state, words.sequence)) !== undefined
                ? ("SEQUENCE" as const)
                : undefined;
          const objects: { name: string; schema?: string }[] = [];
          do {
            objects.push(yield* decodeQualifiedName(names, state));
          } while ((yield* take(state, comma)) !== undefined);
          yield* need(state, words.to);
          const grantees = yield* readGrantees(names, state, (at) =>
            Effect.map(need(at, names.columnId), (role) => ({ _tag: "Role" as const, role })),
          );
          const grantOption = (yield* take(state, words.grantOption)) !== undefined;
          const grantedBy = yield* readGrantedBy(names, state);
          return finish(state, {
            _tag: "Grant" as const,
            ...(grantedBy === undefined ? {} : { grantedBy }),
            grantees,
            ...(grantOption ? { grantOption: true as const } : {}),
            ...(kind === undefined ? {} : { kind }),
            objects,
            privileges,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (
            !Array.isArray(value.objects) ||
            value.objects.length === 0 ||
            !Array.isArray(value.grantees) ||
            value.grantees.length === 0 ||
            (value.privileges !== "ALL" &&
              (!Array.isArray(value.privileges) || value.privileges.length === 0))
          ) {
            return yield* encodeError("GRANT needs privileges, objects and grantees");
          }
          const objects: string[] = [];
          for (const object of value.objects) {
            objects.push(yield* encodeQualifiedName(names, object));
          }
          return [
            `GRANT ${yield* encodePrivileges(names, value.privileges)} ON ${value.kind === undefined ? "" : `${value.kind} `}${objects.join(", ")} TO ${yield* encodeGrantees(names, value.grantees)}`,
            ...(value.grantOption === true ? ["WITH GRANT OPTION"] : []),
            ...(yield* encodeGrantedBy(names, value.grantedBy)),
          ].join(" ");
        }),
    }),
  );

/** A role option of a membership grant: `ADMIN`, `INHERIT` or `SET`. */
export type MembershipOptionName = "ADMIN" | "INHERIT" | "SET";

/** `WITH ADMIN OPTION`, `WITH SET FALSE`, …: one entry, as written. */
export interface MembershipOption {
  readonly name: MembershipOptionName;
  readonly value: "FALSE" | "OPTION" | "TRUE";
}

/**
 * `GRANT role [, …] TO role_spec [, …] [WITH {ADMIN | INHERIT | SET} {OPTION | TRUE | FALSE} [, …]]
 * [GRANTED BY role_spec]`: role membership. `PUBLIC` is the role name `public`.
 */
export interface GrantRole {
  readonly _tag: "GrantRole";
  readonly grantedBy?: string;
  readonly grantees: readonly string[];
  /** The `WITH` options in written order; none when `WITH` is not written. */
  readonly options?: readonly MembershipOption[];
  readonly roles: readonly string[];
}

/**
 * `REVOKE [{ADMIN | INHERIT | SET} OPTION FOR] role [, …] FROM role_spec [, …] [GRANTED BY
 * role_spec] [CASCADE | RESTRICT]`: `RESTRICT`, the default, is not kept.
 */
export interface RevokeRole {
  readonly _tag: "RevokeRole";
  readonly cascade?: true;
  readonly grantedBy?: string;
  readonly grantees: readonly string[];
  readonly optionFor?: MembershipOptionName;
  readonly roles: readonly string[];
}

const membershipWords = {
  admin: keyword("ADMIN"),
  create: keyword("CREATE"),
  false: keyword("FALSE"),
  from: keyword("FROM"),
  inherit: keyword("INHERIT"),
  option: keyword("OPTION"),
  optionFor: phrase("OPTION FOR"),
  references: keyword("REFERENCES"),
  revoke: keyword("REVOKE"),
  select: keyword("SELECT"),
  set: keyword("SET"),
  true: keyword("TRUE"),
  with: keyword("WITH"),
};

const optionWords = [
  ["ADMIN", membershipWords.admin],
  ["INHERIT", membershipWords.inherit],
  ["SET", membershipWords.set],
] as const;

/**
 * A role of a membership list: PostgreSQL reads it as a privilege name, so `SELECT`, `REFERENCES`
 * and `CREATE` name roles too, folded to lower case.
 */
const membershipRole = (names: PostgresNames, state: ReturnType<typeof reader>) =>
  Effect.gen(function* () {
    for (const [word, codec] of [
      ["create", membershipWords.create],
      ["references", membershipWords.references],
      ["select", membershipWords.select],
    ] as const) {
      if ((yield* take(state, codec)) !== undefined) {
        return word as string;
      }
    }
    return yield* need(state, names.columnId);
  });

const membershipRoles = (names: PostgresNames, state: ReturnType<typeof reader>) =>
  Effect.gen(function* () {
    const roles: string[] = [];
    do {
      roles.push(yield* membershipRole(names, state));
    } while ((yield* take(state, comma)) !== undefined);
    return roles;
  });

/** A privilege statement of an object is not a membership: a committed, named rejection. */
const rejectObjectForm = (state: ReturnType<typeof reader>, verb: "GRANT" | "REVOKE") =>
  Effect.gen(function* () {
    if ((yield* peek(state, words.all)) || (yield* peek(state, words.on))) {
      return yield* rejectAt(state.cursor, unsupported(`${verb} … ON`));
    }
  });

/** Builds `GRANT role, … TO …`, the statement `GRANT`. */
export const grantRoleRule = (names: PostgresNames): Codec<GrantRole> =>
  located(
    "GrantRole",
    make<GrantRole>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.grant)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "GRANT"));
          }
          yield* rejectObjectForm(state, "GRANT");
          const roles = yield* membershipRoles(names, state);
          yield* rejectObjectForm(state, "GRANT");
          yield* need(state, words.to);
          const grantees = yield* roleList(names, state);
          let options: MembershipOption[] | undefined;
          if ((yield* take(state, membershipWords.with)) !== undefined) {
            options = [];
            do {
              let name: MembershipOptionName | undefined;
              for (const [word, codec] of optionWords) {
                if (name === undefined && (yield* take(state, codec)) !== undefined) {
                  name = word;
                }
              }
              if (name === undefined) {
                return yield* rejectAt(state.cursor, "ADMIN, INHERIT or SET");
              }
              const value =
                (yield* take(state, membershipWords.option)) !== undefined
                  ? ("OPTION" as const)
                  : (yield* take(state, membershipWords.true)) !== undefined
                    ? ("TRUE" as const)
                    : (yield* take(state, membershipWords.false)) !== undefined
                      ? ("FALSE" as const)
                      : undefined;
              if (value === undefined) {
                return yield* rejectAt(state.cursor, "OPTION, TRUE or FALSE");
              }
              options.push({ name, value });
            } while ((yield* take(state, comma)) !== undefined);
          }
          const grantedBy = yield* readGrantedBy(names, state);
          return finish(state, {
            _tag: "GrantRole" as const,
            ...(grantedBy === undefined ? {} : { grantedBy }),
            grantees,
            ...(options === undefined ? {} : { options }),
            roles,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const parts = [
            `GRANT ${yield* encodeRoles(names, value.roles, (role) => names.columnId.encode(role))} TO ${yield* encodeRoles(names, value.grantees)}`,
          ];
          if (value.options !== undefined) {
            if (!Array.isArray(value.options) || value.options.length === 0) {
              return yield* encodeError("WITH needs at least one option");
            }
            const written: string[] = [];
            for (const option of value.options) {
              if (
                !optionWords.some(([word]) => word === option.name) ||
                !["FALSE", "OPTION", "TRUE"].includes(option.value)
              ) {
                return yield* encodeError("Unknown membership option");
              }
              written.push(`${option.name} ${option.value}`);
            }
            parts.push(`WITH ${written.join(", ")}`);
          }
          parts.push(...(yield* encodeGrantedBy(names, value.grantedBy)));
          return parts.join(" ");
        }),
    }),
  );

/** Builds `REVOKE … role, … FROM …`, the statement `REVOKE`. */
export const revokeRoleRule = (names: PostgresNames): Codec<RevokeRole> =>
  located(
    "RevokeRole",
    make<RevokeRole>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, membershipWords.revoke)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "REVOKE"));
          }
          let optionFor: MembershipOptionName | undefined;
          for (const [word, codec] of optionWords) {
            if (optionFor === undefined && (yield* peek(state, codec))) {
              const probe = reader(state.cursor);
              yield* take(probe, codec);
              if (yield* peek(probe, membershipWords.optionFor)) {
                yield* take(state, codec);
                yield* need(state, membershipWords.optionFor);
                optionFor = word;
              }
            }
          }
          if (optionFor === undefined && (yield* peek(state, words.grant))) {
            return yield* rejectAt(state.cursor, unsupported("REVOKE GRANT OPTION FOR"));
          }
          yield* rejectObjectForm(state, "REVOKE");
          const roles = yield* membershipRoles(names, state);
          yield* rejectObjectForm(state, "REVOKE");
          yield* need(state, membershipWords.from);
          const grantees = yield* roleList(names, state);
          const grantedBy = yield* readGrantedBy(names, state);
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "RevokeRole" as const,
            ...behavior,
            ...(grantedBy === undefined ? {} : { grantedBy }),
            grantees,
            ...(optionFor === undefined ? {} : { optionFor }),
            roles,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (
            value.optionFor !== undefined &&
            !optionWords.some(([word]) => word === value.optionFor)
          ) {
            return yield* encodeError("Unknown membership option");
          }
          return [
            "REVOKE",
            ...(value.optionFor === undefined ? [] : [`${value.optionFor} OPTION FOR`]),
            `${yield* encodeRoles(names, value.roles, (role) => names.columnId.encode(role))} FROM ${yield* encodeRoles(names, value.grantees)}`,
            ...(yield* encodeGrantedBy(names, value.grantedBy)),
            ...(value.cascade === true ? ["CASCADE"] : []),
          ].join(" ");
        }),
    }),
  );

/** The targets of an object privilege statement; PGP-05 adds the objects of the database. */
export interface PrivilegeTarget {
  readonly kind: "DATABASE" | "PARAMETER" | "TABLESPACE";
  /** Database or tablespace names, or the dotted names of parameters. */
  readonly names: readonly string[];
}

/**
 * `GRANT { privilege [, …] | ALL [PRIVILEGES] } ON target TO grantee [, …] [WITH GRANT OPTION]
 * [GRANTED BY role_spec]`.
 */
export interface GrantPrivileges {
  readonly _tag: "GrantPrivileges";
  readonly grantedBy?: string;
  readonly grantees: readonly Grantee[];
  /** `WITH GRANT OPTION`. */
  readonly grantOption?: true;
  readonly privileges: Grant["privileges"];
  readonly target: PrivilegeTarget;
}

/**
 * `REVOKE [GRANT OPTION FOR] { … } ON target FROM grantee [, …] [GRANTED BY role_spec]
 * [CASCADE | RESTRICT]`: `RESTRICT`, the default, is not kept.
 */
export interface RevokePrivileges {
  readonly _tag: "RevokePrivileges";
  readonly cascade?: true;
  readonly grantedBy?: string;
  readonly grantees: readonly Grantee[];
  /** `GRANT OPTION FOR`. */
  readonly grantOptionFor?: true;
  readonly privileges: Grant["privileges"];
  readonly target: PrivilegeTarget;
}

const targetWords = [
  ["DATABASE", keyword("DATABASE")],
  ["PARAMETER", keyword("PARAMETER")],
  ["TABLESPACE", keyword("TABLESPACE")],
] as const;

/** The targets an object privilege statement does not read yet. */
const unreadTargets = (verb: "GRANT" | "REVOKE") => [
  ...otherObjects
    .filter(([, what]) => !targetWords.some(([kind]) => what === `GRANT ON ${kind}`))
    .map(([codec, what]) => [codec, what.replace("GRANT", verb)] as const),
  [words.table, `${verb} ON TABLE`] as const,
  [words.sequence, `${verb} ON SEQUENCE`] as const,
];

/**
 * The privileges and target of a statement, after its verb. It fails uncommitted when no `ON`
 * follows the list: the statement is then a role membership.
 */
const readPrivilegesOn = (names: PostgresNames, state: Reader, verb: "GRANT" | "REVOKE") =>
  Effect.gen(function* () {
    const privileges = yield* readPrivileges(names, state, objectPrivilegeWords, "a privilege");
    if ((yield* take(state, words.on)) === undefined) {
      return yield* Effect.fail(parseError(state.cursor, "ON"));
    }
    yield* rejectForms(state, unreadTargets(verb));
    let kind: PrivilegeTarget["kind"] | undefined;
    for (const [word, codec] of targetWords) {
      if (kind === undefined && (yield* take(state, codec)) !== undefined) {
        kind = word;
      }
    }
    if (kind === undefined) {
      return yield* rejectAt(state.cursor, unsupported(`${verb} ON a table`));
    }
    if (privileges !== "ALL" && privileges.some((privilege) => privilege.columns !== undefined)) {
      return yield* rejectAt(state.cursor, unsupported(`column privileges ON ${kind}`));
    }
    const { decodeSettingName } = commonOptionCodecs(names);
    const objects: string[] = [];
    do {
      objects.push(
        kind === "PARAMETER" ? yield* decodeSettingName(state) : yield* need(state, names.columnId),
      );
    } while ((yield* take(state, comma)) !== undefined);
    return { privileges, target: { kind, names: objects } };
  });

/** `{privileges} ON target`. */
const encodePrivilegesOn = (
  names: PostgresNames,
  value: Pick<GrantPrivileges, "grantees" | "privileges" | "target">,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const { privileges, target } = value;
    if (
      (privileges !== "ALL" &&
        (privileges.length === 0 ||
          privileges.some(
            (privilege) =>
              privilege.columns !== undefined ||
              !objectPrivilegeWords.some(([word]) => word === privilege.name),
          ))) ||
      !targetWords.some(([kind]) => kind === target.kind) ||
      target.names.length === 0 ||
      value.grantees.length === 0
    ) {
      return yield* encodeError("GRANT and REVOKE need privileges, objects and grantees");
    }
    const { encodeSettingName } = commonOptionCodecs(names);
    const objects: string[] = [];
    for (const name of target.names) {
      objects.push(
        yield* target.kind === "PARAMETER" ? encodeSettingName(name) : names.columnId.encode(name),
      );
    }
    return `${yield* encodePrivileges(names, privileges)} ON ${target.kind} ${objects.join(", ")}`;
  });

/** A grantee of a statement: `GROUP` takes any `role_spec`, as PostgreSQL does. */
const statementGrantees = (names: PostgresNames, state: Reader) =>
  readGrantees(names, state, (at) => publicOrRole(names, at));

/** Builds `GRANT … ON … TO …`. */
export const grantPrivilegesRule = (names: PostgresNames): Codec<GrantPrivileges> =>
  located(
    "GrantPrivileges",
    make<GrantPrivileges>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.grant)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "GRANT"));
          }
          const { privileges, target } = yield* readPrivilegesOn(names, state, "GRANT");
          yield* need(state, words.to);
          const grantees = yield* statementGrantees(names, state);
          const grantOption = (yield* take(state, words.grantOption)) !== undefined;
          const grantedBy = yield* readGrantedBy(names, state);
          return finish(state, {
            _tag: "GrantPrivileges" as const,
            ...(grantedBy === undefined ? {} : { grantedBy }),
            grantees,
            ...(grantOption ? { grantOption: true as const } : {}),
            privileges,
            target,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          return [
            `GRANT ${yield* encodePrivilegesOn(names, value)} TO ${yield* encodeGrantees(names, value.grantees)}`,
            ...(value.grantOption === true ? ["WITH GRANT OPTION"] : []),
            ...(yield* encodeGrantedBy(names, value.grantedBy)),
          ].join(" ");
        }),
    }),
  );

/** Builds `REVOKE … ON … FROM …`. */
export const revokePrivilegesRule = (names: PostgresNames): Codec<RevokePrivileges> =>
  located(
    "RevokePrivileges",
    make<RevokePrivileges>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, membershipWords.revoke)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "REVOKE"));
          }
          const grantOptionFor = (yield* take(state, words.grantOptionFor)) !== undefined;
          const { privileges, target } = yield* readPrivilegesOn(names, state, "REVOKE");
          yield* need(state, membershipWords.from);
          const grantees = yield* statementGrantees(names, state);
          const grantedBy = yield* readGrantedBy(names, state);
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "RevokePrivileges" as const,
            ...behavior,
            ...(grantedBy === undefined ? {} : { grantedBy }),
            grantees,
            ...(grantOptionFor ? { grantOptionFor: true as const } : {}),
            privileges,
            target,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          return [
            "REVOKE",
            ...(value.grantOptionFor === true ? ["GRANT OPTION FOR"] : []),
            `${yield* encodePrivilegesOn(names, value)} FROM ${yield* encodeGrantees(names, value.grantees)}`,
            ...(yield* encodeGrantedBy(names, value.grantedBy)),
            ...(value.cascade === true ? ["CASCADE"] : []),
          ].join(" ");
        }),
    }),
  );
