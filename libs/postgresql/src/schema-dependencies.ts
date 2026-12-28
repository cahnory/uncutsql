// What a document declares and needs, for ordering the documents of a schema directory (ADR 0062
// Decision 2). Keys are what replay resolves a name to: folded names, an unqualified name in
// `public`, or in the schemas of the `search_path` at its statement. A key that an earlier statement
// of the same document declares is not a need.
import { tableKey } from "@uncutsql/core";
import type { DocumentDependencies, SchemaKey, SchemaNeed, TableIdentity } from "@uncutsql/core";

import type { CreateRangeType } from "./codecs/create-type.ts";
import type { ClassItem } from "./codecs/operator-class.ts";
import type { OperandType } from "./codecs/operator.ts";
import type { Statement } from "./codecs/schema.ts";
import { isUserTypeName } from "./codecs/type-name.ts";
import type { TypeName } from "./codecs/type-name.ts";
import {
  builtinTextSearchConfigurations,
  builtinTextSearchDictionaries,
} from "./model/builtin-catalog.ts";
import { applyRoleSwitches } from "./model/current-role.ts";
import { mapUserTypes } from "./model/enums.ts";
import { userMappingId } from "./model/foreign-data.ts";
import { typeValue } from "./model/functions.ts";
import { defaultNamespace, relationIdentity } from "./model/identity.ts";
import { withRunStatements } from "./model/prepared-statements.ts";
import { multirangeIdentity, multirangeKey } from "./model/range-types.ts";
import { schemaName, schemaPlan } from "./model/schema-elements.ts";
import { searchPathsOf, systemSchemas } from "./model/search-path.ts";
import { qualifyNames } from "./model/statement-names.ts";
import { textSearchConstants, writtenTextSearchName } from "./model/text-search-uses.ts";
import { transactionsOf } from "./model/transactions.ts";

type Kind =
  | "cast"
  | "foreignDataWrapper"
  | "operator"
  | "operatorClass"
  | "operatorFamily"
  | "relation"
  | "schema"
  | "server"
  | "textSearchConfiguration"
  | "textSearchDictionary"
  | "textSearchParser"
  | "textSearchTemplate"
  | "transform"
  | "type"
  | "userMapping";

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

/**
 * The key of the transform for `type` and `language`: the type as replay keys it, an array type by
 * its element type when `element` (a routine's `TRANSFORM FOR TYPE`, ADR 0073 Decision 6.7).
 */
const transformKey = (type: TypeName, language: string, element: boolean): string => {
  const value = typeValue(type as never, []);
  const arrayed = !element && value["dimensions"] !== undefined;
  const written = isUserTypeName(type)
    ? tableKey(relationIdentity(type.schema, type.name))
    : `${value["schema"] === undefined ? "" : `${String(value["schema"])}.`}${String(value["name"])}`;
  return JSON.stringify([written, arrayed, language]);
};

/** The type of an operator operand as replay keys it; `null` for the missing left operand. */
const operandKey = (operand: OperandType | undefined): string | null => {
  if (operand === undefined) {
    return null;
  }
  const { type } = operand;
  const value = typeValue(type as never, []);
  return isUserTypeName(type)
    ? tableKey(relationIdentity(type.schema, type.name))
    : `${value["schema"] === undefined ? "" : `${String(value["schema"])}.`}${String(value["name"])}${value["dimensions"] === undefined ? "" : "[]"}`;
};

/** The key of the operator `written` with its operand types. */
const operatorSchemaKey = (
  written: Written,
  left: OperandType | undefined,
  right: OperandType | undefined,
): string =>
  JSON.stringify([
    tableKey(relationIdentity(written.schema, written.name)),
    operandKey(left),
    operandKey(right),
  ]);

/** The key of a class or family: its identity and access method. */
const familySchemaKey = (written: Written & { readonly method: string }): string =>
  JSON.stringify([tableKey(relationIdentity(written.schema, written.name)), written.method]);

const textSearchKinds = {
  configuration: "textSearchConfiguration",
  dictionary: "textSearchDictionary",
  parser: "textSearchParser",
  template: "textSearchTemplate",
} as const;

/** The key of a text search object: its identity. */
const textSearchSchemaKey = (written: Written): string =>
  tableKey(relationIdentity(written.schema, written.name));

/** The configurations and dictionaries `regconfig` and `regdictionary` constants name under `node`. */
const textSearchNames = (
  node: unknown,
): readonly { readonly kind: "configuration" | "dictionary"; readonly written: Written }[] => {
  const found: { kind: "configuration" | "dictionary"; written: Written }[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (typeof value === "object" && value !== null) {
      for (const constant of textSearchConstants(value as Record<string, unknown>, [])) {
        const written = writtenTextSearchName(constant.text);
        const builtin = (
          constant.kind === "configuration"
            ? builtinTextSearchConfigurations()
            : builtinTextSearchDictionaries()
        ).some((item) => item.name === written?.name);
        if (
          written !== undefined &&
          !(builtin && (written.schema === undefined || written.schema === "pg_catalog"))
        ) {
          found.push({ kind: constant.kind, written });
        }
      }
      Object.values(value).forEach(visit);
    }
  };
  visit(node);
  return found;
};

/** The key of the cast between two types, as replay keys the types. */
const castSchemaKey = (source: TypeName, target: TypeName): string =>
  JSON.stringify([operandKey({ type: source }), operandKey({ type: target })]);

/** The keys a document declares and the keys it needs from other documents. */
export const schemaDependencies = (document: readonly Statement[]): DocumentDependencies => {
  const declares: SchemaKey[] = [];
  const needs: SchemaNeed[] = [];
  const declared = new Set<string>();

  // A role switch can name the schema of an unnamed `CREATE SCHEMA AUTHORIZATION`.
  const statements = applyRoleSwitches(withRunStatements(document));
  const paths = searchPathsOf(statements, transactionsOf(statements));
  statements.forEach((statement, index) => {
    const seen = new Set<string>();
    /** Off while a statement is read again for another schema of its path: it declares nothing new. */
    let declaring = true;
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
    const needTextSearch = (kind: Kind, noun: string, written: Written) =>
      need(kind, textSearchSchemaKey(written), `text search ${noun} ${written.name}`);
    // The operators and sort families the members of a class or family name (ADR 0073 Decision 2.6).
    const needMembers = (items: readonly ClassItem[], classType: OperandType | undefined) => {
      for (const item of items) {
        if (item.kind !== "operator") {
          continue;
        }
        needSchema(item.operator.schema);
        const left = item.types?.[0] ?? classType;
        if (left !== undefined) {
          need(
            "operator",
            operatorSchemaKey(item.operator, left, item.types?.[1] ?? left),
            `operator ${item.operator.name}`,
          );
        }
        if (item.orderBy !== undefined) {
          needSchema(item.orderBy.schema);
          need(
            "operatorFamily",
            familySchemaKey({ ...item.orderBy, method: "btree" }),
            `operator family ${item.orderBy.name}`,
          );
        }
      }
    };
    const declare = (kind: Kind, key: string) => {
      const id = keyId(kind, key);
      if (declaring && !declared.has(id)) {
        declared.add(id);
        declares.push({ key, kind });
      }
    };
    const declareIn = (kind: "relation" | "type", schema: string | undefined, name: string) => {
      const identity = relationIdentity(schema, name);
      needSchema(identity.schema);
      declare(kind, tableKey(identity));
    };

    // A statement and, for a `CREATE SCHEMA` with elements, its elements in PostgreSQL's order.
    // The elements share this statement's index and `seen` set.
    const visit = (current: Statement): void => {
      // The needs of the type names, from the walk `resolveUserTypes` makes.
      mapUserTypes(current, (type) => {
        needIn("type", "type", type);
        return type;
      });

      // The configurations and dictionaries its expressions name in `regconfig` constants (Decision
      // 7.5; a built-in one needs no key). A call to a declared function is not read for them.
      for (const { kind, written } of textSearchNames(current)) {
        needSchema(written.schema);
        needTextSearch(textSearchKinds[kind], kind, written);
      }

      switch (current._tag) {
        case "CreateForeignTable":
        case "CreateTable":
          declareIn("relation", current.schema, current.name);
          // A foreign table needs its server (ADR 0073 Decision 9.1).
          if (current._tag === "CreateForeignTable") {
            need("server", current.server, `server ${current.server}`);
          }
          for (const parent of current.inherits ?? []) {
            needIn("relation", "table", parent);
          }
          if (current.partitionOf !== undefined) {
            needIn("relation", "table", current.partitionOf.parent);
          }
          for (const element of current.elements) {
            if (element._tag === "Like") {
              needIn("relation", "relation", element.source);
            }
          }
          if (current._tag === "CreateTable" && current.ofType !== undefined) {
            needIn("type", "type", current.ofType);
          }
          break;
        case "ImportForeignSchema":
          need("server", current.server, `server ${current.server}`);
          needSchema(current.into);
          break;
        case "CreateTableAs":
          if (current.persistence === undefined || current.persistence === "UNLOGGED") {
            declareIn("relation", current.schema, current.name);
          }
          break;
        case "CreateView":
        case "DeclareExternalTable":
          declareIn("relation", current.schema, current.name);
          break;
        case "CreateIndex":
          if (current.name !== undefined) {
            declareIn("relation", current.schema, current.name);
          }
          break;
        case "CreateEnumType":
        case "CreateCompositeType":
        case "CreateBaseType":
        case "CreateShellType":
        case "CreateDomain":
        case "DeclareExternalType":
          declareIn("type", current.schema, current.name);
          break;
        case "CreateRangeType": {
          declareIn("type", current.schema, current.name);
          const multirange = multirangeOf(current);
          needSchema(multirange.schema);
          declare("type", tableKey(multirange));
          break;
        }
        case "CreateSchema": {
          const name = schemaName(current);
          if (name !== undefined) {
            declare("schema", name);
            const plan = schemaPlan(current);
            if (plan?.kind === "expand") {
              for (const element of plan.statements.slice(1)) {
                visit(element);
              }
            }
          }
          break;
        }
        // A wrapper and a server are declared by name, and a server needs its wrapper, which a
        // document may declare (an extension's needs no key). Their functions are placed by the order
        // of the statements.
        case "CreateForeignDataWrapper":
          declare("foreignDataWrapper", current.name);
          break;
        case "AlterForeignDataWrapper":
        case "AlterForeignDataWrapperOwner":
          need("foreignDataWrapper", current.name, `foreign-data wrapper ${current.name}`);
          break;
        case "AlterForeignDataWrapperRename":
          need("foreignDataWrapper", current.name, `foreign-data wrapper ${current.name}`);
          declare("foreignDataWrapper", current.to);
          break;
        case "CreateServer":
          need("foreignDataWrapper", current.wrapper, `foreign-data wrapper ${current.wrapper}`);
          declare("server", current.name);
          break;
        case "AlterServer":
        case "AlterServerOwner":
          need("server", current.name, `server ${current.name}`);
          break;
        case "AlterServerRename":
          need("server", current.name, `server ${current.name}`);
          declare("server", current.to);
          break;
        // A user mapping needs its server and is declared by its role and server.
        case "CreateUserMapping":
          need("server", current.server, `server ${current.server}`);
          declare("userMapping", userMappingId(current.role, current.server));
          break;
        case "AlterUserMapping":
          need("server", current.server, `server ${current.server}`);
          need(
            "userMapping",
            userMappingId(current.role, current.server),
            `user mapping for ${current.role} server ${current.server}`,
          );
          break;
        // A conversion needs its schema, and the target of `SET SCHEMA`. Its function is not a key
        // of a document (as for a transform): the order of the statements places it.
        case "CreateConversion":
        case "AlterConversionOwner":
        case "AlterConversionRename":
        case "DropConversion":
          needSchema(current.schema);
          break;
        case "AlterConversionSetSchema":
          needSchema(current.schema);
          needSchema(current.target);
          break;
        // An operator needs its schema; a `COMMUTATOR` or `NEGATOR` that no operator has yet is a
        // shell the statement declares. Its function and types are placed by the order of the statements.
        case "CreateOperator": {
          needSchema(current.schema);
          declare("operator", operatorSchemaKey(current, current.left, current.right));
          for (const [link, swapped] of [
            [current.commutator, true],
            [current.negator, false],
          ] as const) {
            if (link !== undefined) {
              declare(
                "operator",
                swapped
                  ? operatorSchemaKey(link, current.right, current.left)
                  : operatorSchemaKey(link, current.left, current.right),
              );
            }
          }
          break;
        }
        case "AlterOperatorOwner":
        case "AlterOperatorSet":
          needSchema(current.schema);
          need(
            "operator",
            operatorSchemaKey(current, current.left, current.right),
            `operator ${current.name}`,
          );
          break;
        case "AlterOperatorSetSchema":
          needSchema(current.schema);
          needSchema(current.target);
          need(
            "operator",
            operatorSchemaKey(current, current.left, current.right),
            `operator ${current.name}`,
          );
          break;
        case "DropOperator":
          for (const item of current.operators) {
            needSchema(item.schema);
            need(
              "operator",
              operatorSchemaKey(item, item.left, item.right),
              `operator ${item.name}`,
            );
          }
          break;
        // A family and a class are declared by their name and method; a class without `FAMILY`
        // declares the family of its name. Members are placed by the order of the statements.
        case "CreateOperatorFamily":
          needSchema(current.schema);
          declare("operatorFamily", familySchemaKey(current));
          break;
        case "CreateOperatorClass":
          needSchema(current.schema);
          declare("operatorClass", familySchemaKey(current));
          if (current.family === undefined) {
            declare("operatorFamily", familySchemaKey(current));
          } else {
            needSchema(current.family.schema);
            need(
              "operatorFamily",
              familySchemaKey({ ...current.family, method: current.method }),
              `operator family ${current.family.name}`,
            );
          }
          needMembers(current.items, current.type);
          break;
        case "AlterOperatorFamilyAdd":
          needSchema(current.schema);
          needMembers(current.items, undefined);
          need("operatorFamily", familySchemaKey(current), `operator family ${current.name}`);
          break;
        case "AlterOperatorFamilyDrop":
        case "AlterOperatorFamilyOwner":
        case "AlterOperatorFamilyRename":
        case "AlterOperatorFamilySetSchema":
          needSchema(current.schema);
          if ("target" in current) {
            needSchema(current.target);
          }
          need("operatorFamily", familySchemaKey(current), `operator family ${current.name}`);
          break;
        case "AlterOperatorClassOwner":
        case "AlterOperatorClassRename":
        case "AlterOperatorClassSetSchema":
          needSchema(current.schema);
          if ("target" in current) {
            needSchema(current.target);
          }
          need("operatorClass", familySchemaKey(current), `operator class ${current.name}`);
          break;
        case "DropOperatorFamily":
        case "DropOperatorClass":
          needSchema(current.schema);
          if (current.ifExists !== true) {
            need(
              current._tag === "DropOperatorFamily" ? "operatorFamily" : "operatorClass",
              familySchemaKey(current),
              `operator ${current._tag === "DropOperatorFamily" ? "family" : "class"} ${current.name}`,
            );
          }
          break;
        // A text search object is declared by its identity; its functions and its template are placed
        // by the order of the statements, since the built-in ones are no key of a document.
        case "CreateTextSearchConfiguration":
        case "CreateTextSearchParser":
        case "CreateTextSearchTemplate":
        case "CreateTextSearchDictionary":
          needSchema(current.schema);
          if (current._tag === "CreateTextSearchConfiguration") {
            // The parser and the source of a configuration, which a document may declare.
            for (const [kind, noun, written] of [
              ["textSearchParser", "parser", current.parser],
              ["textSearchConfiguration", "configuration", current.copy],
            ] as const) {
              if (written !== undefined) {
                needSchema(written.schema);
                needTextSearch(kind, noun, written);
              }
            }
          }
          declare(
            textSearchKinds[
              current._tag
                .slice("CreateTextSearch".length)
                .toLowerCase() as keyof typeof textSearchKinds
            ],
            textSearchSchemaKey(current),
          );
          break;
        // An `ALTER` or `DROP` needs no key: the object may be built in or an extension's.
        case "AlterTextSearchDictionary":
        case "AlterTextSearchOwner":
          needSchema(current.schema);
          break;
        // A mapping needs its configuration and the dictionaries it names, which a document may declare.
        case "AlterTextSearchMapping":
          needSchema(current.schema);
          needTextSearch("textSearchConfiguration", "configuration", current);
          for (const dictionary of current.action === "replace"
            ? [current.old, current.new]
            : current.action === "drop"
              ? []
              : current.dictionaries) {
            needSchema(dictionary.schema);
            needTextSearch("textSearchDictionary", "dictionary", dictionary);
          }
          break;
        case "AlterTextSearchRename":
          needSchema(current.schema);
          declare(
            textSearchKinds[current.kind],
            textSearchSchemaKey({ name: current.target, schema: current.schema }),
          );
          break;
        case "AlterTextSearchSetSchema":
          needSchema(current.schema);
          needSchema(current.target);
          declare(
            textSearchKinds[current.kind],
            textSearchSchemaKey({ name: current.name, schema: current.target }),
          );
          break;
        case "DropTextSearch":
          current.names.forEach((item) => needSchema(item.schema));
          break;
        // A cast is declared by its types; its function and types are placed by the order of the statements.
        case "CreateCast":
          declare("cast", castSchemaKey(current.source, current.target));
          break;
        case "DropCast":
          need(
            "cast",
            castSchemaKey(current.source, current.target),
            `cast (${current.source.name} AS ${current.target.name})`,
          );
          break;
        case "CreateTransform":
          declare("transform", transformKey(current.type, current.language, false));
          break;
        case "DropTransform":
          need(
            "transform",
            transformKey(current.type, current.language, false),
            `transform for ${current.type.name} language ${current.language}`,
          );
          break;
        case "CreateFunction": {
          // A routine's `TRANSFORM FOR TYPE` needs the transform of the type, or of its element.
          const language = current.options.find((option) => option._tag === "Language")?.name;
          for (const option of current.options) {
            for (const type of option._tag === "Transform" ? option.types : []) {
              need(
                "transform",
                transformKey(type, language ?? "sql", true),
                `transform for ${type.name} language ${language ?? "sql"}`,
              );
            }
          }
          break;
        }
        // Default privileges need the schemas they name (planner decision G9).
        case "AlterDefaultPrivileges":
          for (const clause of current.clauses) {
            if (clause._tag === "InSchemas") {
              clause.schemas.forEach(needSchema);
            }
          }
          break;
        // A privilege statement needs the relation, type or schema it names; `ALL … IN SCHEMA` needs
        // the schema only (ADR 0062 invariant 12).
        case "GrantPrivileges":
        case "RevokePrivileges": {
          const { target } = current;
          switch (target.kind) {
            case "TABLE":
            case "SEQUENCE":
              target.objects.forEach((object) => needIn("relation", "relation", object));
              break;
            case "DOMAIN":
            case "TYPE":
              target.objects.forEach((object) => needIn("type", "type", object));
              break;
            case "SCHEMA":
              target.names.forEach(needSchema);
              break;
            default:
              if ("schemas" in target) {
                target.schemas.forEach(needSchema);
              }
              break;
          }
          break;
        }
        case "AlterSchemaRename":
          needSchema(current.name);
          declare("schema", current.target);
          break;
        // A publication needs the tables and schemas it names (ADR 0073 Decision 11.2).
        case "CreatePublication":
        case "AlterPublicationObjects":
          for (const object of current._tag === "CreatePublication"
            ? (current.objects ?? [])
            : current.objects) {
            if (object._tag === "PublicationTable") {
              needIn("relation", "table", { name: object.table, schema: object.schema });
            } else if (object.schema !== undefined) {
              needSchema(object.schema);
            }
          }
          break;
        case "AlterTable":
          needIn("relation", "table", { name: current.table, schema: current.schema });
          for (const action of current.actions) {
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
                declareIn("relation", current.schema, action.target);
                break;
              case "SetSchema":
                declareIn("relation", action.schema, current.table);
                break;
              default:
                break;
            }
          }
          break;
        case "AlterIndexRename":
          declareIn("relation", current.schema, current.target);
          break;
        case "AlterIndexAttach":
          needIn("relation", "index", current);
          needIn("relation", "index", current.partition);
          break;
        case "AlterTypeRename":
        case "AlterDomainRename":
          declareIn("type", current.schema, current.target);
          break;
        case "AlterTypeSetSchema":
        case "AlterDomainSetSchema":
          declareIn("type", current.target, current.name);
          break;
        default:
          break;
      }
    };

    const path = paths?.[index];
    if (
      path === undefined ||
      statement._tag === "CreateSchema" ||
      statement._tag.startsWith("DeclareExternal")
    ) {
      visit(statement);
      return;
    }
    // Which schemas exist depends on the other documents: an object is created in the first one
    // listed, and a name may be of any of them. A need no document declares orders nothing.
    const listed = path.filter((schema) => !systemSchemas.has(schema));
    (listed.length === 0 ? [undefined] : listed).forEach((schema, variant) => {
      declaring = variant === 0;
      visit(
        qualifyNames(statement, {
          created: () => listed[0],
          named: (kind, name) => {
            const space = kind === "relation" || kind === "type" ? kind : undefined;
            const own =
              space === undefined
                ? undefined
                : listed.find((item) =>
                    declared.has(keyId(space, tableKey(relationIdentity(item, name)))),
                  );
            return own ?? schema;
          },
        }),
      );
    });
  });

  return { declares, needs };
};
