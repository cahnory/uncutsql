// Tablespace references (ADR 0074 Decision 8.3): the one resolver every tablespace a statement
// names goes through, and the list of the tablespace references of each statement. What the model
// stores does not change (`pg_default` stays absent); a reference only has to resolve.
import type { AlterTableStatementAction } from "../codecs/alter-table.ts";
import type { ColumnConstraint, CreateTable, TableElement } from "../codecs/create-table/types.ts";
import type { Statement } from "../codecs/schema.ts";
import { schemaQualified } from "./roles.ts";
import { defaultTablespace } from "./table-options.ts";

/** The tablespace of the shared catalogs, which no relation of a database can be placed in. */
const globalTablespace = "pg_global";

/** One tablespace a statement names, with the statement as its message words it. */
export interface TablespaceReference {
  /** `ALL IN TABLESPACE` names two: a move into or out of `pg_global` is one refusal for both. */
  readonly move: boolean;
  /** The folded name. */
  readonly name: string;
  /** The statement up to the tablespace, as `UndeclaredServer` messages write it. */
  readonly verb: string;
}

/** The tablespaces that exist where a statement runs, besides `pg_default` and `pg_global`. */
export interface TablespaceScope {
  /** The tablespaces of `environment.tablespaces` at the statement (none until PGP-04). */
  readonly environment: readonly { readonly name: string }[];
  /** The external tablespaces declared so far, and those the environment seeds. */
  readonly externals: readonly { readonly name: string }[];
}

export type TablespaceResolution =
  | {
      /** The names of the external tablespaces the references resolved to, recorded as uses. */
      readonly externals: readonly string[];
    }
  | {
      readonly code: "IncompatibleChange" | "UndeclaredTablespace";
      readonly message: string;
    };

/**
 * Resolves the references of one statement in the order PostgreSQL reads them: each name against
 * `pg_default`, `pg_global`, the external tablespaces and the environment (the first missing one is
 * `UndeclaredTablespace`, `<verb>: tablespace "x" does not exist`), then `pg_global`, which no
 * relation, index or `ALL IN TABLESPACE` move accepts (`DefineRelation`, `DefineIndex`,
 * `ATExecSetTableSpace`, `AlterTableMoveAll`; 22023).
 */
export const resolveTablespaces = (
  references: readonly TablespaceReference[],
  scope: TablespaceScope,
): TablespaceResolution => {
  const externals: string[] = [];
  for (const reference of references) {
    const { name } = reference;
    if (name === defaultTablespace || name === globalTablespace) {
      continue;
    }
    if (scope.externals.some((item) => item.name === name)) {
      externals.push(name);
    } else if (!scope.environment.some((item) => item.name === name)) {
      return {
        code: "UndeclaredTablespace",
        message: `${reference.verb}: tablespace "${name}" does not exist`,
      };
    }
  }
  for (const reference of references) {
    if (reference.name === globalTablespace) {
      return {
        code: "IncompatibleChange",
        message: reference.move
          ? "cannot move relations in to or out of pg_global tablespace"
          : "only shared relations can be placed in pg_global tablespace",
      };
    }
  }
  return { externals };
};

const place = (verb: string, name: string | undefined): readonly TablespaceReference[] =>
  name === undefined ? [] : [{ move: false, name, verb }];

/** The `USING INDEX TABLESPACE` of the constraints of a column. */
const columnConstraints = (
  verb: string,
  constraints: readonly ColumnConstraint[],
): readonly TablespaceReference[] =>
  constraints.flatMap((constraint) =>
    constraint._tag === "PrimaryKey" || constraint._tag === "Unique"
      ? place(verb, constraint.tablespace)
      : [],
  );

const elementReferences = (
  verb: string,
  elements: readonly TableElement[],
): readonly TablespaceReference[] =>
  elements.flatMap((element) => {
    switch (element._tag) {
      case "ColumnDefinition":
      case "ColumnOptions":
        return columnConstraints(verb, element.constraints);
      case "Exclude":
      case "PrimaryKey":
      case "Unique":
        return place(verb, element.tablespace);
      default:
        return [];
    }
  });

const tableReferences = (verb: string, statement: CreateTable): readonly TablespaceReference[] => [
  ...place(verb, statement.tablespace),
  ...elementReferences(verb, statement.elements),
];

const alterAction = (
  verb: string,
  action: AlterTableStatementAction,
): readonly TablespaceReference[] => {
  switch (action._tag) {
    case "AddColumn":
      return columnConstraints(verb, action.column.constraints);
    case "AddConstraint":
      return elementReferences(verb, [action.constraint]);
    case "SetTablespace":
      return place(verb, action.tablespace);
    default:
      return [];
  }
};

const moveAll = (verb: string, from: string, to: string): readonly TablespaceReference[] => [
  { move: true, name: from, verb },
  { move: true, name: to, verb: `${verb} ${from} SET TABLESPACE` },
];

/**
 * The tablespaces a statement names, in the order PostgreSQL reads them: the one of the relation,
 * then those of its constraint indexes; `ALL IN TABLESPACE` names the source and the target. A
 * statement that names none gives `[]`.
 */
export const tablespaceReferences = (statement: Statement): readonly TablespaceReference[] => {
  switch (statement._tag) {
    case "CreateTable":
      return tableReferences(
        `CREATE TABLE ${schemaQualified(statement.name, statement.schema)}`,
        statement,
      );
    case "CreateTemporaryTable":
      return tableReferences(
        `CREATE TEMPORARY TABLE ${schemaQualified(statement.table.name, statement.table.schema)}`,
        statement.table,
      );
    case "CreateTableAs":
      return place(
        `CREATE TABLE ${schemaQualified(statement.name, statement.schema)}`,
        statement.tablespace,
      );
    case "CreateView":
      return statement.materialized === true
        ? place(
            `CREATE MATERIALIZED VIEW ${schemaQualified(statement.name, statement.schema)}`,
            statement.tablespace,
          )
        : [];
    case "CreateIndex":
      return place(
        `CREATE INDEX${statement.name === undefined ? "" : ` ${statement.name}`} ON ${schemaQualified(statement.table, statement.schema)}`,
        statement.tablespace,
      );
    case "AlterTable": {
      const verb = `ALTER ${statement.foreign === true ? "FOREIGN TABLE" : "TABLE"} ${schemaQualified(statement.table, statement.schema)}`;
      return statement.actions.flatMap((action) => alterAction(verb, action));
    }
    case "AlterIndex": {
      const verb = `ALTER INDEX ${schemaQualified(statement.name, statement.schema)}`;
      return statement.actions.flatMap((action) =>
        action._tag === "SetTablespace" ? place(verb, action.tablespace) : [],
      );
    }
    case "AlterMaterializedView": {
      const verb = `ALTER MATERIALIZED VIEW ${schemaQualified(statement.name, statement.schema)}`;
      return statement.actions.flatMap((action) =>
        action._tag === "SetTablespace" ? place(verb, action.tablespace) : [],
      );
    }
    case "AlterTableMoveAll":
      return moveAll("ALTER TABLE ALL IN TABLESPACE", statement.tablespace, statement.target);
    case "AlterIndexMoveAll":
      return moveAll("ALTER INDEX ALL IN TABLESPACE", statement.tablespace, statement.target);
    case "AlterMaterializedViewMoveAll":
      return moveAll(
        "ALTER MATERIALIZED VIEW ALL IN TABLESPACE",
        statement.tablespace,
        statement.target,
      );
    default:
      return [];
  }
};
