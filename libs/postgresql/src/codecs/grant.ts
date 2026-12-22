import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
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
import { rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { encodeRoles, roleList } from "./role.ts";

/** A privilege of a table or sequence, with the columns of a column privilege. */
export interface GrantPrivilege {
  /** At least one column when present; only `SELECT`, `INSERT`, `UPDATE` and `REFERENCES`. */
  readonly columns?: readonly string[];
  /** Upper case: `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `REFERENCES`, `TRIGGER`, `MAINTAIN` or `USAGE`. */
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
          let privileges: Grant["privileges"];
          if (
            (yield* take(state, words.allPrivileges)) !== undefined ||
            (yield* take(state, words.all)) !== undefined
          ) {
            privileges = "ALL";
          } else {
            const list: GrantPrivilege[] = [];
            do {
              let name: string | undefined;
              for (const [word, codec] of privilegeWords) {
                if ((yield* take(state, codec)) !== undefined) {
                  name = word;
                  break;
                }
              }
              if (name === undefined) {
                return yield* Effect.fail(
                  parseError(state.cursor, "a table or sequence privilege"),
                );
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
            privileges = list;
          }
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
          const grantees: Grantee[] = [];
          do {
            if ((yield* take(state, words.group)) !== undefined) {
              grantees.push({
                _tag: "Role",
                group: true,
                role: yield* need(state, names.columnId),
              });
            } else {
              grantees.push(yield* publicOrRole(names, state));
            }
          } while ((yield* take(state, comma)) !== undefined);
          const grantOption = (yield* take(state, words.grantOption)) !== undefined;
          const grantedBy =
            (yield* take(state, words.grantedBy)) === undefined
              ? undefined
              : yield* roleSpec(names, state);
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
          const privileges: string[] = [];
          if (value.privileges === "ALL") {
            privileges.push("ALL");
          } else {
            for (const privilege of value.privileges) {
              const columns: string[] = [];
              for (const column of privilege.columns ?? []) {
                columns.push(yield* names.columnId.encode(column));
              }
              privileges.push(
                columns.length === 0 ? privilege.name : `${privilege.name} (${columns.join(", ")})`,
              );
            }
          }
          const objects: string[] = [];
          for (const object of value.objects) {
            objects.push(yield* encodeQualifiedName(names, object));
          }
          const grantees: string[] = [];
          for (const grantee of value.grantees) {
            grantees.push(yield* encodeGrantee(names, grantee));
          }
          return [
            `GRANT ${privileges.join(", ")} ON ${value.kind === undefined ? "" : `${value.kind} `}${objects.join(", ")} TO ${grantees.join(", ")}`,
            ...(value.grantOption === true ? ["WITH GRANT OPTION"] : []),
            ...(value.grantedBy === undefined
              ? []
              : [`GRANTED BY ${yield* encodeRole(names, value.grantedBy)}`]),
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
          const grantedBy =
            (yield* take(state, words.grantedBy)) === undefined
              ? undefined
              : yield* roleSpec(names, state);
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
          if (value.grantedBy !== undefined) {
            parts.push(`GRANTED BY ${yield* encodeRole(names, value.grantedBy)}`);
          }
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
          const grantedBy =
            (yield* take(state, words.grantedBy)) === undefined
              ? undefined
              : yield* roleSpec(names, state);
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
            ...(value.grantedBy === undefined
              ? []
              : [`GRANTED BY ${yield* encodeRole(names, value.grantedBy)}`]),
            ...(value.cascade === true ? ["CASCADE"] : []),
          ].join(" ");
        }),
    }),
  );
