import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { routineReferenceCodec } from "./alter-function.ts";
import type { RoutineReference } from "./alter-function.ts";
import { encodeRole, roleSpec } from "./alter-table.ts";
import { encodeOid } from "./comment.ts";
import { decodeSigned } from "./create-aggregate.ts";
import { commonOptionCodecs } from "./create-function.ts";
import {
  columnList,
  comma,
  decodeQualifiedName,
  dot,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  take,
  takeDropBehavior,
  unsupported,
} from "./create-table/clauses.ts";
import type { QualifiedName, Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { encodeRoles, roleList } from "./role.ts";
import type { TypeName } from "./type-name.ts";

/** A privilege, with the columns of a column privilege. */
export interface GrantPrivilege {
  /**
   * At least one column when present, never on `ALTER SYSTEM`. PostgreSQL reads a list on every
   * other word and target; which ones it runs is a replay rule.
   */
  readonly columns?: readonly string[];
  /**
   * Upper case: `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `REFERENCES`, `TRIGGER`,
   * `MAINTAIN`, `USAGE`, `CREATE`, `CONNECT`, `TEMPORARY`, `EXECUTE`, `SET` or `ALTER SYSTEM`.
   */
  readonly name: string;
}

/** `PUBLIC`, or a role: a folded name or one of `CURRENT_ROLE`, `CURRENT_USER`, `SESSION_USER`. */
export type Grantee =
  | { readonly _tag: "Public" }
  | { readonly _tag: "Role"; readonly group?: true; readonly role: string };

/** `ALL [PRIVILEGES] (column, …)`: every column privilege, on the columns listed. */
export interface AllColumnPrivileges {
  /** At least one. */
  readonly columns: readonly string[];
}

/** `"ALL"` for `ALL [PRIVILEGES]` without columns. */
export type PrivilegeList = "ALL" | AllColumnPrivileges | readonly GrantPrivilege[];

const words = {
  all: keyword("ALL"),
  allPrivileges: phrase("ALL PRIVILEGES"),
  from: keyword("FROM"),
  grant: keyword("GRANT"),
  grantedBy: phrase("GRANTED BY"),
  grantOption: phrase("WITH GRANT OPTION"),
  grantOptionFor: phrase("GRANT OPTION FOR"),
  group: keyword("GROUP"),
  on: keyword("ON"),
  public: keyword("PUBLIC"),
  to: keyword("TO"),
};

const privilegeEntry = (word: string, written: string = word) => [word, phrase(written)] as const;

/** Every privilege word of PostgreSQL: which ones a target takes is a replay rule. */
const privilegeWords = [
  privilegeEntry("INSERT"),
  privilegeEntry("REFERENCES"),
  privilegeEntry("SELECT"),
  privilegeEntry("UPDATE"),
  privilegeEntry("DELETE"),
  privilegeEntry("MAINTAIN"),
  privilegeEntry("TRIGGER"),
  privilegeEntry("TRUNCATE"),
  privilegeEntry("USAGE"),
  privilegeEntry("CREATE"),
  privilegeEntry("CONNECT"),
  privilegeEntry("TEMPORARY"),
  privilegeEntry("TEMPORARY", "TEMP"),
  privilegeEntry("EXECUTE"),
  privilegeEntry("SET"),
  privilegeEntry("ALTER SYSTEM"),
];

/** `ALL [PRIVILEGES] [(column, …)]`, or `privilege [(column, …)] [, …]`. */
export const readPrivileges = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<PrivilegeList, ParseError> =>
  Effect.gen(function* () {
    const columnsOf = columnList(names);
    const columns = () =>
      Effect.gen(function* () {
        return (yield* peek(state, openParen)) ? yield* need(state, columnsOf) : undefined;
      });
    if (
      (yield* take(state, words.allPrivileges)) !== undefined ||
      (yield* take(state, words.all)) !== undefined
    ) {
      const listed = yield* columns();
      return listed === undefined ? "ALL" : { columns: listed };
    }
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
        return yield* Effect.fail(parseError(state.cursor, "a privilege"));
      }
      // `ALTER SYSTEM` takes no column list in PostgreSQL's grammar.
      const listed = name === "ALTER SYSTEM" ? undefined : yield* columns();
      list.push({ name, ...(listed === undefined ? {} : { columns: listed }) });
    } while ((yield* take(state, comma)) !== undefined);
    return list;
  });

export const encodePrivileges = (
  names: PostgresNames,
  privileges: PrivilegeList,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const columnsOf = columnList(names);
    if (privileges === "ALL") {
      return "ALL";
    }
    if ("columns" in privileges) {
      return `ALL ${yield* columnsOf.encode(privileges.columns)}`;
    }
    if (privileges.length === 0) {
      return yield* encodeError("GRANT and REVOKE need privileges");
    }
    const written: string[] = [];
    for (const { columns, name } of privileges) {
      if (
        !privilegeWords.some(([word]) => word === name) ||
        (name === "ALTER SYSTEM" && columns !== undefined)
      ) {
        return yield* encodeError(`Unknown privilege ${name}`);
      }
      written.push(columns === undefined ? name : `${name} ${yield* columnsOf.encode(columns)}`);
    }
    return written.join(", ");
  });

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

export const encodeGrantees = (names: PostgresNames, grantees: readonly Grantee[]) =>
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

/** An object of a cluster: a database, a tablespace or a server parameter. */
export interface ClusterPrivilegeTarget {
  readonly kind: "DATABASE" | "PARAMETER" | "TABLESPACE";
  /** Database or tablespace names, or the dotted names of parameters. */
  readonly names: readonly string[];
}

/** A routine of a privilege target, with the argument list when one is written. */
export type PrivilegeRoutine = Omit<RoutineReference, "signature">;

/** What follows `ON` (PostgreSQL's `privilege_target`). */
export type PrivilegeTarget =
  | ClusterPrivilegeTarget
  | {
      readonly kind: "FOREIGN DATA WRAPPER" | "FOREIGN SERVER" | "LANGUAGE" | "SCHEMA";
      readonly names: readonly string[];
    }
  /** `ALL … IN SCHEMA`. */
  | {
      readonly kind:
        | "ALL FUNCTIONS"
        | "ALL PROCEDURES"
        | "ALL ROUTINES"
        | "ALL SEQUENCES"
        | "ALL TABLES";
      readonly schemas: readonly string[];
    }
  | { readonly kind: "DOMAIN" | "SEQUENCE" | "TYPE"; readonly objects: readonly QualifiedName[] }
  /** `[TABLE] name, …`: any relation. */
  | {
      readonly kind: "TABLE";
      readonly objects: readonly QualifiedName[];
      /** `TABLE` was written. */
      readonly tableKeyword?: true;
    }
  | {
      readonly kind: "FUNCTION" | "PROCEDURE" | "ROUTINE";
      readonly routines: readonly PrivilegeRoutine[];
    }
  /** OIDs as text. */
  | { readonly kind: "LARGE OBJECT"; readonly oids: readonly string[] };

/**
 * `GRANT { privilege [(column, …)] [, …] | ALL [PRIVILEGES] [(column, …)] } ON target TO grantee
 * [, …] [WITH GRANT OPTION] [GRANTED BY role_spec]`. Also the `GRANT` element of `CREATE SCHEMA`.
 */
export interface GrantPrivileges {
  readonly _tag: "GrantPrivileges";
  readonly grantedBy?: string;
  readonly grantees: readonly Grantee[];
  /** `WITH GRANT OPTION`. */
  readonly grantOption?: true;
  readonly privileges: PrivilegeList;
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
  readonly privileges: PrivilegeList;
  readonly target: PrivilegeTarget;
}

/** The codecs a privilege statement is built from. */
export interface PrivilegeRules {
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}

/** The words that start a target, but for a bare relation name. */
const targetWords = (
  [
    "ALL FUNCTIONS",
    "ALL PROCEDURES",
    "ALL ROUTINES",
    "ALL SEQUENCES",
    "ALL TABLES",
    "DATABASE",
    "DOMAIN",
    "FOREIGN DATA WRAPPER",
    "FOREIGN SERVER",
    "FUNCTION",
    "LANGUAGE",
    "LARGE OBJECT",
    "PARAMETER",
    "PROCEDURE",
    "ROUTINE",
    "SCHEMA",
    "SEQUENCE",
    "TABLE",
    "TABLESPACE",
    "TYPE",
  ] as const satisfies readonly PrivilegeTarget["kind"][]
).map((kind) => {
  const written = kind.startsWith("ALL ") ? `${kind} IN SCHEMA` : kind;
  return { codec: phrase(written), kind, written };
});

/**
 * The kind whose words start here. An unreserved word that `TO`, `FROM`, a comma or a dot follows
 * is the name of a relation, as PostgreSQL reads it.
 */
const readTargetKind = (state: Reader) =>
  Effect.gen(function* () {
    for (const { codec, kind } of targetWords) {
      const probe = reader(state.cursor);
      if (
        (yield* take(probe, codec)) === undefined ||
        (yield* peek(probe, words.to)) ||
        (yield* peek(probe, words.from)) ||
        (yield* peek(probe, comma)) ||
        (yield* peek(probe, dot))
      ) {
        continue;
      }
      yield* take(state, codec);
      return kind;
    }
    return undefined;
  });

const readList = <A>(state: Reader, read: Effect.Effect<A, ParseError>) =>
  Effect.gen(function* () {
    const items: A[] = [];
    do {
      items.push(yield* read);
    } while ((yield* take(state, comma)) !== undefined);
    return items;
  });

const readTarget = (
  { names, typeName }: PrivilegeRules,
  state: Reader,
): Effect.Effect<PrivilegeTarget, ParseError> =>
  Effect.gen(function* () {
    const written = yield* readTargetKind(state);
    const kind = written ?? "TABLE";
    const name = Effect.suspend(() => need(state, names.columnId));
    const qualified = Effect.suspend(() => decodeQualifiedName(names, state));
    switch (kind) {
      case "ALL FUNCTIONS":
      case "ALL PROCEDURES":
      case "ALL ROUTINES":
      case "ALL SEQUENCES":
      case "ALL TABLES":
        return { kind, schemas: yield* readList(state, name) };
      case "DATABASE":
      case "FOREIGN DATA WRAPPER":
      case "FOREIGN SERVER":
      case "LANGUAGE":
      case "SCHEMA":
      case "TABLESPACE":
        return { kind, names: yield* readList(state, name) };
      case "PARAMETER": {
        const { decodeSettingName } = commonOptionCodecs(names);
        return {
          kind,
          names: yield* readList(
            state,
            Effect.suspend(() => decodeSettingName(state)),
          ),
        };
      }
      case "DOMAIN":
      case "SEQUENCE":
      case "TYPE":
        return { kind, objects: yield* readList(state, qualified) };
      case "TABLE":
        return {
          kind,
          objects: yield* readList(state, qualified),
          ...(written === undefined ? {} : { tableKeyword: true as const }),
        };
      case "FUNCTION":
      case "PROCEDURE":
      case "ROUTINE": {
        const reference = routineReferenceCodec(names, typeName);
        return {
          kind,
          routines: yield* readList(
            state,
            Effect.suspend(() => reference.decode(state)),
          ),
        };
      }
      case "LARGE OBJECT":
        return {
          kind,
          oids: yield* readList(
            state,
            Effect.suspend(() => decodeSigned(state)),
          ),
        };
    }
  });

const encodeList = <A>(
  items: readonly A[],
  encode: (item: A) => Effect.Effect<string, EncodeError>,
) =>
  Effect.gen(function* () {
    if (items.length === 0) {
      return yield* encodeError("GRANT and REVOKE need at least one object");
    }
    const written: string[] = [];
    for (const item of items) {
      written.push(yield* encode(item));
    }
    return written.join(", ");
  });

const encodeTarget = (
  { names, typeName }: PrivilegeRules,
  target: PrivilegeTarget,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const word = targetWords.find(({ kind }) => kind === target.kind);
    if (word === undefined) {
      return yield* encodeError("Unknown GRANT or REVOKE target");
    }
    const prefix =
      target.kind === "TABLE" && target.tableKeyword !== true ? "" : `${word.written} `;
    const name = (item: string) => names.columnId.encode(item);
    if ("schemas" in target) {
      return prefix + (yield* encodeList(target.schemas, name));
    }
    if ("objects" in target) {
      return (
        prefix + (yield* encodeList(target.objects, (item) => encodeQualifiedName(names, item)))
      );
    }
    if ("routines" in target) {
      const reference = routineReferenceCodec(names, typeName);
      return prefix + (yield* encodeList(target.routines, (item) => reference.encode(item)));
    }
    if ("oids" in target) {
      return prefix + (yield* encodeList(target.oids, encodeOid));
    }
    const { encodeSettingName } = commonOptionCodecs(names);
    return (
      prefix +
      (yield* encodeList(target.names, target.kind === "PARAMETER" ? encodeSettingName : name))
    );
  });

/**
 * The privileges and target of a statement, after its verb. It fails uncommitted when no `ON`
 * follows the list: the statement is then a role membership.
 */
const readPrivilegesOn = (rules: PrivilegeRules, state: Reader) =>
  Effect.gen(function* () {
    const privileges = yield* readPrivileges(rules.names, state);
    if ((yield* take(state, words.on)) === undefined) {
      return yield* Effect.fail(parseError(state.cursor, "ON"));
    }
    return { privileges, target: yield* readTarget(rules, state) };
  });

/** `{privileges} ON target`. */
const encodePrivilegesOn = (
  rules: PrivilegeRules,
  value: Pick<GrantPrivileges, "grantees" | "privileges" | "target">,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (value.grantees.length === 0) {
      return yield* encodeError("GRANT and REVOKE need grantees");
    }
    return `${yield* encodePrivileges(rules.names, value.privileges)} ON ${yield* encodeTarget(rules, value.target)}`;
  });

/** A grantee of a statement: `GROUP` takes any `role_spec`, as PostgreSQL does. */
export const statementGrantees = (names: PostgresNames, state: Reader) =>
  readGrantees(names, state, (at) => publicOrRole(names, at));

/** Builds `GRANT … ON … TO …`. */
export const grantPrivilegesRule = (rules: PrivilegeRules): Codec<GrantPrivileges> => {
  const { names } = rules;
  return located(
    "GrantPrivileges",
    make<GrantPrivileges>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.grant)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "GRANT"));
          }
          const { privileges, target } = yield* readPrivilegesOn(rules, state);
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
            `GRANT ${yield* encodePrivilegesOn(rules, value)} TO ${yield* encodeGrantees(names, value.grantees)}`,
            ...(value.grantOption === true ? ["WITH GRANT OPTION"] : []),
            ...(yield* encodeGrantedBy(names, value.grantedBy)),
          ].join(" ");
        }),
    }),
  );
};

/** Builds `REVOKE … ON … FROM …`. */
export const revokePrivilegesRule = (rules: PrivilegeRules): Codec<RevokePrivileges> => {
  const { names } = rules;
  return located(
    "RevokePrivileges",
    make<RevokePrivileges>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, membershipWords.revoke)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "REVOKE"));
          }
          const grantOptionFor = (yield* take(state, words.grantOptionFor)) !== undefined;
          const { privileges, target } = yield* readPrivilegesOn(rules, state);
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
            `${yield* encodePrivilegesOn(rules, value)} FROM ${yield* encodeGrantees(names, value.grantees)}`,
            ...(yield* encodeGrantedBy(names, value.grantedBy)),
            ...(value.cascade === true ? ["CASCADE"] : []),
          ].join(" ");
        }),
    }),
  );
};
