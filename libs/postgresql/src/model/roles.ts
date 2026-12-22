// Role references (ADR 0074 Decision 3.2): the one resolver every role a statement names goes
// through, and the list of the role references of each statement. What the model stores for an
// owner, a policy role or a user mapping does not change; a reference only has to resolve.
import { isOwnerWord } from "../codecs/alter-table.ts";
import type { Statement } from "../codecs/schema.ts";
import { builtinRoles } from "./builtin-catalog.ts";

/** One role a statement names, with the statement as its message words it. */
export interface RoleReference {
  /** `PUBLIC` is accepted: a policy `TO` list and a user mapping `FOR`. */
  readonly allowsPublic: boolean;
  /** The role as the model records it: a folded name, or one of the words for the running role. */
  readonly role: string;
  /** The statement up to the role, as `UndeclaredServer` messages write it. */
  readonly verb: string;
}

/** The roles that exist where a statement runs. */
export interface RoleScope {
  /** The roles of `environment.roles` at the statement (none until PGP-03). */
  readonly environment: readonly { readonly name: string }[];
  /** The external roles declared so far, and those the environment seeds. */
  readonly externals: readonly { readonly name: string }[];
}

export type RoleResolution =
  | {
      /** `current` is the migration role, `public` is PUBLIC, and `external` is recorded as a use. */
      readonly kind: "current" | "environment" | "external" | "predefined" | "public";
    }
  | {
      readonly code: "IncompatibleChange" | "UndeclaredRole";
      readonly message: string;
    };

/**
 * Resolves a role in the order of Decision 3.2: the words for the running role, `PUBLIC`
 * (where PostgreSQL accepts it), the reserved name `none`, a predefined role, an external role,
 * then a role of the environment. `UndeclaredRole` is `<verb>: role "x" does not exist`.
 */
export const resolveRole = (reference: RoleReference, scope: RoleScope): RoleResolution => {
  const { role } = reference;
  if (role === "USER" || isOwnerWord(role)) {
    return { kind: "current" };
  }
  // The word `PUBLIC` and a role named `public` are one to PostgreSQL; elsewhere `PUBLIC` is a name.
  if (role === "public" || (role === "PUBLIC" && reference.allowsPublic)) {
    return reference.allowsPublic
      ? { kind: "public" }
      : { code: "UndeclaredRole", message: `${reference.verb}: role "public" does not exist` };
  }
  if (role === "none") {
    return {
      code: "IncompatibleChange",
      message: `${reference.verb}: role name "none" is reserved`,
    };
  }
  if (builtinRoles().includes(role)) {
    return { kind: "predefined" };
  }
  if (scope.externals.some((item) => item.name === role)) {
    return { kind: "external" };
  }
  if (scope.environment.some((item) => item.name === role)) {
    return { kind: "environment" };
  }
  return { code: "UndeclaredRole", message: `${reference.verb}: role "${role}" does not exist` };
};

export const schemaQualified = (name: string, schema: string | undefined) =>
  schema === undefined ? name : `${schema}.${name}`;

const owner = (verb: string, role: string): RoleReference => ({
  allowsPublic: false,
  role,
  verb: `${verb} OWNER TO`,
});

const grantees = (
  verb: string,
  roles: readonly (
    | { readonly _tag: "Public" }
    | { readonly _tag: "Role"; readonly role: string }
  )[],
): readonly RoleReference[] =>
  roles.flatMap((grantee) =>
    grantee._tag === "Role" ? [{ allowsPublic: true, role: grantee.role, verb }] : [],
  );

/** The routine words, as written in the statement. */
const routineNoun = (word: string): string => word.toUpperCase();

/**
 * The roles a statement names, in the order PostgreSQL reads them: the owner of every `OWNER TO`,
 * `AUTHORIZATION`, the `OWNED BY` of `ALL IN TABLESPACE`, the roles of a policy and the role of a
 * user mapping. A statement that names none gives `[]`.
 */
export const roleReferences = (statement: Statement): readonly RoleReference[] => {
  switch (statement._tag) {
    case "AlterTable": {
      const verb = `ALTER ${statement.foreign === true ? "FOREIGN TABLE" : "TABLE"} ${schemaQualified(statement.table, statement.schema)}`;
      return statement.actions.flatMap((action) =>
        action._tag === "OwnerTo" ? [owner(verb, action.role)] : [],
      );
    }
    case "AlterView":
      return statement.action._tag === "OwnerTo"
        ? [
            owner(
              `ALTER VIEW ${schemaQualified(statement.name, statement.schema)}`,
              statement.action.role,
            ),
          ]
        : [];
    case "AlterMaterializedView": {
      const verb = `ALTER MATERIALIZED VIEW ${schemaQualified(statement.name, statement.schema)}`;
      return statement.actions.flatMap((action) =>
        action._tag === "OwnerTo" ? [owner(verb, action.role)] : [],
      );
    }
    case "AlterTableMoveAll":
    case "AlterIndexMoveAll":
    case "AlterMaterializedViewMoveAll": {
      const noun =
        statement._tag === "AlterTableMoveAll"
          ? "TABLE"
          : statement._tag === "AlterIndexMoveAll"
            ? "INDEX"
            : "MATERIALIZED VIEW";
      return (statement.owners ?? []).map((role) => ({
        allowsPublic: false,
        role,
        verb: `ALTER ${noun} ALL IN TABLESPACE ${statement.tablespace} OWNED BY`,
      }));
    }
    case "AlterSequenceOwner":
      return [
        owner(
          `ALTER SEQUENCE ${schemaQualified(statement.name, statement.schema)}`,
          statement.role,
        ),
      ];
    case "AlterSchemaOwner":
      return [owner(`ALTER SCHEMA ${statement.name}`, statement.role)];
    case "AlterFunctionOwner":
      return [
        owner(
          `ALTER ${routineNoun(statement.routine)} ${schemaQualified(statement.name, statement.schema)}`,
          statement.role,
        ),
      ];
    case "AlterTypeOwner":
      return [
        owner(`ALTER TYPE ${schemaQualified(statement.name, statement.schema)}`, statement.role),
      ];
    case "AlterDomainOwner":
      return [
        owner(`ALTER DOMAIN ${schemaQualified(statement.name, statement.schema)}`, statement.role),
      ];
    case "AlterCollationOwner":
      return [
        owner(
          `ALTER COLLATION ${schemaQualified(statement.name, statement.schema)}`,
          statement.role,
        ),
      ];
    case "AlterEventTriggerOwner":
      return [owner(`ALTER EVENT TRIGGER ${statement.name}`, statement.role)];
    case "AlterStatisticsOwner":
      return [
        owner(
          `ALTER STATISTICS ${schemaQualified(statement.name, statement.schema)}`,
          statement.role,
        ),
      ];
    case "AlterOperatorOwner":
      return [
        owner(
          `ALTER OPERATOR ${schemaQualified(statement.name, statement.schema)}`,
          statement.role,
        ),
      ];
    case "AlterOperatorClassOwner":
    case "AlterOperatorFamilyOwner":
      return [
        owner(
          `ALTER OPERATOR ${statement._tag === "AlterOperatorClassOwner" ? "CLASS" : "FAMILY"} ${schemaQualified(statement.name, statement.schema)} USING ${statement.method}`,
          statement.role,
        ),
      ];
    case "AlterConversionOwner":
      return [
        owner(
          `ALTER CONVERSION ${schemaQualified(statement.name, statement.schema)}`,
          statement.role,
        ),
      ];
    case "AlterLanguageOwner":
      return [owner(`ALTER LANGUAGE ${statement.name}`, statement.role)];
    case "AlterTextSearchOwner":
      return [
        owner(
          `ALTER TEXT SEARCH ${statement.kind.toUpperCase()} ${schemaQualified(statement.name, statement.schema)}`,
          statement.role,
        ),
      ];
    case "AlterForeignDataWrapperOwner":
      return [owner(`ALTER FOREIGN DATA WRAPPER ${statement.name}`, statement.role)];
    case "AlterServerOwner":
      return [owner(`ALTER SERVER ${statement.name}`, statement.role)];
    case "AlterPublicationOwner":
      return [owner(`ALTER PUBLICATION ${statement.name}`, statement.role)];
    case "AlterSubscriptionOwner":
      return [owner(`ALTER SUBSCRIPTION ${statement.name}`, statement.role)];
    case "CreateSchema":
      return statement.authorization === undefined
        ? []
        : [
            {
              allowsPublic: false,
              role: statement.authorization,
              verb: `CREATE SCHEMA${statement.name === undefined ? "" : ` ${statement.name}`} AUTHORIZATION`,
            },
          ];
    case "CreatePolicy":
      return grantees(
        `CREATE POLICY ${statement.name} ON ${schemaQualified(statement.table, statement.schema)}`,
        statement.roles ?? [],
      );
    case "AlterPolicyChange":
      return grantees(
        `ALTER POLICY ${statement.name} ON ${schemaQualified(statement.table, statement.schema)}`,
        statement.roles ?? [],
      );
    case "CreateUserMapping":
      return [
        {
          allowsPublic: true,
          role: statement.role,
          verb: `CREATE USER MAPPING FOR ${statement.role} SERVER ${statement.server}`,
        },
      ];
    case "AlterUserMapping":
      return [
        {
          allowsPublic: true,
          role: statement.role,
          verb: `ALTER USER MAPPING FOR ${statement.role} SERVER ${statement.server}`,
        },
      ];
    case "DropUserMapping":
      // `IF EXISTS` skips a role that does not exist (`RemoveUserMapping`).
      return statement.ifExists === true
        ? []
        : [
            {
              allowsPublic: true,
              role: statement.role,
              verb: `DROP USER MAPPING FOR ${statement.role} SERVER ${statement.server}`,
            },
          ];
    default:
      return [];
  }
};
