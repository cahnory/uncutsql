// What a document declares and needs, for ordering the documents of a schema directory (ADR 0065
// Decision 10.2, adapting ADR 0062 Decision 2). Keys are what replay resolves a name to: the
// declared spelling. Unqualified object and view FROM names use the connection database; an
// unqualified foreign-key target instead uses the child table's database. The document does not
// name the connection database. Tables and views share one name space per database, so both are
// `relation` keys; a database is a `database` key. A key that an earlier statement of the same
// document declares is not a need.
import { tableKey } from "@uncutsql/core";
import type { DocumentDependencies, SchemaKey, SchemaNeed, TableIdentity } from "@uncutsql/core";

import type { ForeignKeyElement } from "./codecs/create-table/types.ts";
import type { Statement } from "./codecs/schema.ts";
import { foreignKeyTargetDatabase } from "./model/constraints.ts";
import { relationIdentity, relationLabel } from "./model/identity.ts";
import { queryRelations } from "./model/views.ts";

type Kind = "relation" | "database";

const keyId = (kind: Kind, key: string): string => `${kind}\u0000${key}`;

/** The keys a document declares and the keys it needs from other documents. */
export const schemaDependencies = (document: readonly Statement[]): DocumentDependencies => {
  const declares: SchemaKey[] = [];
  const needs: SchemaNeed[] = [];
  const declared = new Set<string>();

  document.forEach((statement, index) => {
    const seen = new Set<string>();
    const need = (kind: Kind, key: string, description: string) => {
      const id = keyId(kind, key);
      if (!declared.has(id) && !seen.has(id)) {
        seen.add(id);
        needs.push({ key: { key, kind }, label: description, statement: index });
      }
    };
    const declare = (kind: Kind, key: string) => {
      const id = keyId(kind, key);
      if (!declared.has(id)) {
        declared.add(id);
        declares.push({ key, kind });
      }
    };
    /**
     * A qualified name's database (ADR 0065 Decision 10.2); an unqualified one needs none.
     * Foreign-key identities are already resolved with the child database before reaching this helper.
     */
    const needDatabase = (database: string | undefined) => {
      if (database !== undefined) {
        need("database", database, `database ${database}`);
      }
    };
    const needRelation = (identity: TableIdentity) => {
      needDatabase(identity.schema);
      need("relation", tableKey(identity), `table ${relationLabel(identity)}`);
    };
    const needTable = (database: string | undefined, name: string) => {
      needRelation(relationIdentity(database, name));
    };
    const needForeignKey = (element: ForeignKeyElement, childDatabase: string | undefined) => {
      needRelation(
        relationIdentity(foreignKeyTargetDatabase(element, childDatabase), element.referencedTable),
      );
    };
    /** A declaration also needs the database of a qualified name, as replay resolves it. */
    const declareRelation = (database: string | undefined, name: string) => {
      const identity = relationIdentity(database, name);
      needDatabase(database);
      declare("relation", tableKey(identity));
    };

    switch (statement._tag) {
      case "CreateDatabase":
        declare("database", statement.name);
        break;
      case "CreateTable":
        declareRelation(statement.database, statement.name);
        for (const element of statement.elements) {
          if (element._tag === "ForeignKey") {
            needForeignKey(element, statement.database);
          }
        }
        break;
      case "CreateView": {
        const identity = relationIdentity(statement.database, statement.name);
        needDatabase(identity.schema);
        // Query needs precede the declaration: replay refuses a view that reads itself.
        for (const target of queryRelations(statement.query)) {
          needRelation(target);
        }
        declare("relation", tableKey(identity));
        break;
      }
      case "DeclareExternalTable":
        // An external table declares its relation but neither declares nor needs its database.
        declare("relation", tableKey(relationIdentity(statement.database, statement.name)));
        break;
      case "CreateIndex":
        // The index lives in its table's database and shares no name space with relations:
        // it declares nothing and needs its target.
        needTable(statement.database, statement.table);
        break;
      case "AlterTable":
        needTable(statement.table.database, statement.table.name);
        for (const action of statement.actions) {
          if (action._tag === "AddForeignKey") {
            needForeignKey(action.element, statement.table.database);
          }
        }
        break;
      case "DropTable":
        for (const table of statement.tables) {
          needTable(table.database, table.name);
        }
        break;
      case "DropView":
        for (const view of statement.views) {
          needTable(view.database, view.name);
        }
        break;
      case "RenameTable":
        // Pairs apply left to right: each source must exist, and each destination declares its name.
        for (const rename of statement.renames) {
          needRelation(relationIdentity(rename.from.database, rename.from.name));
          declareRelation(rename.to.database, rename.to.name);
        }
        break;
      case "AlterDatabase":
      case "DropDatabase":
        needDatabase(statement.name);
        break;
      case "Delete":
      case "Insert":
      case "Truncate":
      case "Update":
        needTable(statement.table.database, statement.table.name);
        break;
    }
  });

  return { declares, needs };
};
