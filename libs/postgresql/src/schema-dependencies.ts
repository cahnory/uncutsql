// What a document declares and needs, for ordering the documents of a schema directory (ADR 0062
// Decision 2). Keys are what replay resolves a name to: folded names, an unqualified name in
// `public`. A key that an earlier statement of the same document declares is not a need.
import { tableKey } from "@uncutsql/core";
import type { DocumentDependencies, SchemaKey, SchemaNeed, TableIdentity } from "@uncutsql/core";

import type { CreateRangeType } from "./codecs/create-type.ts";
import type { Statement } from "./codecs/schema.ts";
import { mapUserTypes } from "./model/enums.ts";
import { defaultNamespace, relationIdentity } from "./model/identity.ts";
import { multirangeIdentity, multirangeKey } from "./model/range-types.ts";
import { schemaName } from "./model/schema-elements.ts";

type Kind = "relation" | "schema" | "type";

interface Written {
  readonly name: string;
  readonly schema?: string | undefined;
}

const label = ({ name, schema }: TableIdentity): string => `${schema}.${name}`;

const keyId = (kind: string, key: string): string => `${kind}\u0000${key}`;

/**
 * The multirange type a range type creates, found as replay finds a range by it
 * (`rangeOfMultirange`): the written name, else the derived one.
 */
const multirangeOf = (statement: CreateRangeType): TableIdentity => {
  const identity = relationIdentity(statement.schema, statement.name);
  const written = statement.multirangeTypeName;
  return multirangeIdentity({
    definition:
      written === undefined
        ? {}
        : {
            [multirangeKey]: {
              name: written.name,
              schema: written.schema ?? identity.schema!,
            },
          },
    identity,
    kind: "range",
    name: identity.name,
  });
};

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
    const needIn = (kind: Kind, noun: string, written: Written) => {
      const identity = relationIdentity(written.schema, written.name);
      need(kind, tableKey(identity), `${noun} ${label(identity)}`);
    };
    const needSchema = (name: string | undefined) => {
      if (name !== undefined && name !== defaultNamespace) {
        need("schema", name, `schema ${name}`);
      }
    };
    const declare = (kind: Kind, key: string) => {
      const id = keyId(kind, key);
      if (!declared.has(id)) {
        declared.add(id);
        declares.push({ key, kind });
      }
    };
    const declareIn = (kind: "relation" | "type", schema: string | undefined, name: string) => {
      const identity = relationIdentity(schema, name);
      needSchema(identity.schema);
      declare(kind, tableKey(identity));
    };

    // The needs of the type names, from the walk `resolveUserTypes` makes.
    mapUserTypes(statement, (type) => {
      needIn("type", "type", type);
      return type;
    });

    switch (statement._tag) {
      case "CreateTable":
        declareIn("relation", statement.schema, statement.name);
        for (const parent of statement.inherits ?? []) {
          needIn("relation", "table", parent);
        }
        if (statement.partitionOf !== undefined) {
          needIn("relation", "table", statement.partitionOf.parent);
        }
        for (const element of statement.elements) {
          if (element._tag === "Like") {
            needIn("relation", "relation", element.source);
          }
        }
        if (statement.ofType !== undefined) {
          needIn("type", "type", statement.ofType);
        }
        break;
      case "CreateTableAs":
        if (statement.persistence === undefined || statement.persistence === "UNLOGGED") {
          declareIn("relation", statement.schema, statement.name);
        }
        break;
      case "CreateView":
      case "DeclareExternalTable":
        declareIn("relation", statement.schema, statement.name);
        break;
      case "CreateIndex":
        if (statement.name !== undefined) {
          declareIn("relation", statement.schema, statement.name);
        }
        break;
      case "CreateEnumType":
      case "CreateCompositeType":
      case "CreateBaseType":
      case "CreateShellType":
      case "CreateDomain":
      case "DeclareExternalType":
        declareIn("type", statement.schema, statement.name);
        break;
      case "CreateRangeType": {
        declareIn("type", statement.schema, statement.name);
        const multirange = multirangeOf(statement);
        needSchema(multirange.schema);
        declare("type", tableKey(multirange));
        break;
      }
      case "CreateSchema": {
        const name = schemaName(statement);
        if (name !== undefined) {
          declare("schema", name);
        }
        break;
      }
      case "AlterTable":
        needIn("relation", "table", { name: statement.table, schema: statement.schema });
        for (const action of statement.actions) {
          switch (action._tag) {
            case "Inherit":
              needIn("relation", "table", action.parent);
              break;
            case "AttachPartition":
              needIn("relation", "table", action.partition);
              break;
            case "Of":
              needIn("type", "type", action.type);
              break;
            case "RenameTable":
              declareIn("relation", statement.schema, action.target);
              break;
            case "SetSchema":
              declareIn("relation", action.schema, statement.table);
              break;
            default:
              break;
          }
        }
        break;
      case "AlterIndexRename":
        declareIn("relation", statement.schema, statement.target);
        break;
      case "AlterIndexAttach":
        needIn("relation", "index", statement);
        needIn("relation", "index", statement.partition);
        break;
      case "AlterTypeRename":
      case "AlterDomainRename":
        declareIn("type", statement.schema, statement.target);
        break;
      case "AlterTypeSetSchema":
      case "AlterDomainSetSchema":
        declareIn("type", statement.target, statement.name);
        break;
      default:
        break;
    }
  });

  return { declares, needs };
};
