// Operator families and classes in a migration (ADR 0073 Decisions 2.5 and 6.8). A family or class is
// created after the operators, functions, types and access methods it names, and before the indexes,
// exclusion constraints, partitioned tables and range types that use it; it is dropped in the reverse
// order, after its dependents. PostgreSQL changes in place the loose members of a family
// (`ALTER OPERATOR FAMILY … ADD | DROP`) and the owner of a family or class. Any other change of a
// class (its members, type, default, storage or family) is a drop and a create, which also holds for
// every family and class of a recreated access method. The members a dropped class leaves in its
// family (the cross-type ones, which belong to the family) are dropped with `ALTER OPERATOR FAMILY`
// before the class is created again.

import { operatorFamilyKey, schemaValueEqual } from "@uncutsql/core";
import type {
  DatabaseAccessMethod,
  DatabaseOperatorClass,
  DatabaseOperatorFamily,
} from "@uncutsql/core";

import type { DroppedMember } from "../codecs/operator-class.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { typeSyntax } from "../model/functions.ts";
import { ownerOption } from "../model/identity.ts";
import type { ClassRef } from "../model/operator-class-uses.ts";
import { withoutClass } from "../model/operator-family-members.ts";
import {
  functionsKey,
  list,
  operatorFamilyStatements,
  operatorsKey,
  orderOperatorFamilies,
  withMembers,
} from "../model/operator-family-writing.ts";
import type {
  FamilyValue,
  ModelFunctionMember,
  ModelOperatorMember,
} from "../model/operator-family-writing.ts";
import type { MigrationOperation } from "./plan.ts";

const ownerOf = (definition: FamilyValue): string | undefined => {
  const owner = definition[ownerOption];
  return typeof owner === "string" ? owner : undefined;
};

const withoutOwner = (definition: FamilyValue): FamilyValue => {
  const { [ownerOption]: _owner, ...rest } = definition;
  return rest;
};

const sameMember = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const sameName = (left: DatabaseOperatorClass, right: DatabaseOperatorClass): boolean =>
  left.identity.name === right.identity.name && left.identity.schema === right.identity.schema;

/** The members a model object names, for the checks of the operators and functions they use. */
export interface MemberRefs {
  readonly functions: readonly ModelFunctionMember[];
  readonly label: string;
  readonly operators: readonly ModelOperatorMember[];
}

/** What a migration does to the operator families and classes. */
export interface OperatorFamilyOperations {
  /** Families and classes of a recreated access method: created after `CREATE ACCESS METHOD`. */
  readonly afterMethods: readonly MigrationOperation[];
  /** What the migration creates, with the members it names. */
  readonly created: readonly MemberRefs[];
  /** The classes created again, and the new ones: what a range type may not name. */
  readonly createdClasses: readonly ClassRef[];
  /** Created in order, once the operators, functions and types exist. */
  readonly creates: readonly MigrationOperation[];
  /** Dropped before the operators and functions, once their dependents are released. */
  readonly drops: readonly MigrationOperation[];
  /** The classes dropped: removed, changed, in a removed family or of a recreated method. */
  readonly gone: readonly ClassRef[];
  /** The kept families and classes, with the members they name. */
  readonly kept: readonly MemberRefs[];
  /** Loose members that no `ALTER OPERATOR FAMILY … DROP` can name (no operand type). */
  readonly undroppable: readonly string[];
}

const typesOf = (member: {
  readonly left?: unknown;
  readonly right?: unknown;
}): readonly { readonly type: TypeName }[] | undefined => {
  const left = member.left === undefined ? undefined : (typeSyntax(member.left) as TypeName);
  const right = member.right === undefined ? undefined : (typeSyntax(member.right) as TypeName);
  return left === undefined
    ? undefined
    : right === undefined
      ? [{ type: left }]
      : [{ type: left }, { type: right }];
};

/** The operations of the families and classes of `before` and `after`. */
export const operatorFamilyOperations = ({
  accessMethods,
  after,
  afterAccessMethods,
  before,
  recreatedMethods,
}: {
  /** The access methods of the before model, for what the members of a class belong to. */
  readonly accessMethods: readonly DatabaseAccessMethod[];
  readonly after: readonly DatabaseOperatorFamily[];
  /** The access methods of the after model, for the classes written. */
  readonly afterAccessMethods: readonly DatabaseAccessMethod[];
  readonly before: readonly DatabaseOperatorFamily[];
  readonly recreatedMethods: ReadonlySet<string>;
}): OperatorFamilyOperations => {
  const methods = new Map(accessMethods.map((item) => [item.name, item]));
  const afterByKey = new Map(after.map((family) => [operatorFamilyKey(family), family]));
  const beforeByKey = new Map(before.map((family) => [operatorFamilyKey(family), family]));
  const gone: ClassRef[] = [];
  const classDrops: MigrationOperation[] = [];
  const familyDrops: MigrationOperation[] = [];
  /** The before family once its dropped classes left their loose members. */
  const effective = new Map<string, DatabaseOperatorFamily>();
  const sameClass = (left: DatabaseOperatorClass, right: DatabaseOperatorClass) =>
    schemaValueEqual(withoutOwner(left.definition), withoutOwner(right.definition));
  for (const family of orderOperatorFamilies(before)) {
    const key = operatorFamilyKey(family);
    const next = afterByKey.get(key);
    const familyGone = next === undefined || recreatedMethods.has(family.method);
    let rest = family;
    for (const item of family.classes ?? []) {
      const found = familyGone ? undefined : next.classes?.find((other) => sameName(other, item));
      if (found !== undefined && sameClass(found, item)) {
        continue;
      }
      const name = { name: item.identity.name, schema: item.identity.schema! };
      gone.push({ method: family.method, ...name });
      classDrops.push({
        _tag: "DropOperatorClass",
        statement: { _tag: "DropOperatorClass", method: family.method, ...name },
      });
      if (!familyGone) {
        rest = withoutClass(rest, item, methods);
      }
    }
    if (familyGone) {
      familyDrops.push({
        _tag: "DropOperatorClass",
        statement: {
          _tag: "DropOperatorFamily",
          method: family.method,
          name: family.identity.name,
          schema: family.identity.schema!,
        },
      });
    } else {
      effective.set(key, rest);
    }
  }

  const undroppable: string[] = [];
  const looseDrops: MigrationOperation[] = [];
  const looseDiff = (family: DatabaseOperatorFamily, next: DatabaseOperatorFamily) => {
    const rest = effective.get(operatorFamilyKey(family))!;
    const [operators, functions] = [
      [
        list<ModelOperatorMember>(rest.definition, operatorsKey),
        list<ModelOperatorMember>(next.definition, operatorsKey),
      ],
      [
        list<ModelFunctionMember>(rest.definition, functionsKey),
        list<ModelFunctionMember>(next.definition, functionsKey),
      ],
    ] as const;
    const missing = <T>(from: readonly T[], other: readonly T[]) =>
      from.filter((item) => !other.some((same) => sameMember(same, item)));
    const dropped: DroppedMember[] = [];
    for (const member of missing(operators[0], operators[1])) {
      dropped.push({ kind: "operator", number: member.strategy, types: typesOf(member) ?? [] });
    }
    for (const member of missing(functions[0], functions[1])) {
      const types = typesOf(member);
      if (types === undefined) {
        undroppable.push(
          `Operator family ${family.identity.schema}.${family.identity.name} USING ${family.method} has support function ${member.support} without operand types, which no ALTER OPERATOR FAMILY … DROP names`,
        );
      } else {
        dropped.push({ kind: "function", number: member.support, types });
      }
    }
    if (dropped.length) {
      looseDrops.push({
        _tag: "AlterOperatorClass",
        statement: {
          _tag: "AlterOperatorFamilyDrop",
          items: dropped,
          method: family.method,
          name: family.identity.name,
          schema: family.identity.schema!,
        },
      });
    }
    return {
      functions: missing(functions[1], functions[0]),
      operators: missing(operators[1], operators[0]),
    };
  };

  const written: DatabaseOperatorFamily[] = [];
  const newFamilies = new Set<string>();
  const created: MemberRefs[] = [];
  const createdClasses: ClassRef[] = [];
  const kept: MemberRefs[] = [];
  const manual: MigrationOperation[] = [];
  const refsOf = (label: string, definition: FamilyValue): MemberRefs => ({
    functions: list<ModelFunctionMember>(definition, functionsKey),
    label,
    operators: list<ModelOperatorMember>(definition, operatorsKey),
  });
  const familyLabel = (family: DatabaseOperatorFamily) =>
    `family ${family.identity.schema}.${family.identity.name} USING ${family.method}`;
  for (const family of orderOperatorFamilies(after)) {
    const key = operatorFamilyKey(family);
    const old = beforeByKey.get(key);
    const { identity } = family;
    const where = { name: identity.name, schema: identity.schema! };
    if (old === undefined || recreatedMethods.has(family.method)) {
      newFamilies.add(key);
      written.push(family);
      created.push(refsOf(`Operator ${familyLabel(family)}`, family.definition));
      for (const item of family.classes ?? []) {
        created.push(
          refsOf(
            `Operator class ${item.identity.schema}.${item.identity.name} USING ${family.method}`,
            item.definition,
          ),
        );
        createdClasses.push({
          method: family.method,
          name: item.identity.name,
          schema: item.identity.schema!,
        });
      }
      continue;
    }
    const added = looseDiff(old, family);
    const rest = effective.get(key)!;
    const ownerChanged = ownerOf(rest.definition) !== ownerOf(family.definition);
    const makes = (family.classes ?? []).filter((item) => {
      const found = old.classes?.find((other) => sameName(other, item));
      return found === undefined || !sameClass(found, item);
    });
    for (const item of family.classes ?? []) {
      const found = old.classes?.find((other) => sameName(other, item));
      const label = `Operator class ${item.identity.schema}.${item.identity.name} USING ${family.method}`;
      if (found !== undefined && sameClass(found, item)) {
        kept.push(refsOf(label, item.definition));
        if (ownerOf(found.definition) !== ownerOf(item.definition)) {
          manual.push({
            _tag: "AlterOperatorClass",
            statement: {
              _tag: "AlterOperatorClassOwner",
              method: family.method,
              name: item.identity.name,
              role: ownerOf(item.definition) ?? "CURRENT_USER",
              schema: item.identity.schema!,
            },
          });
        }
      } else {
        created.push(refsOf(label, item.definition));
        createdClasses.push({
          method: family.method,
          name: item.identity.name,
          schema: item.identity.schema!,
        });
      }
    }
    kept.push({
      functions: list<ModelFunctionMember>(rest.definition, functionsKey).filter((member) =>
        list<ModelFunctionMember>(family.definition, functionsKey).some((same) =>
          sameMember(same, member),
        ),
      ),
      label: `Operator ${familyLabel(family)}`,
      operators: list<ModelOperatorMember>(rest.definition, operatorsKey).filter((member) =>
        list<ModelOperatorMember>(family.definition, operatorsKey).some((same) =>
          sameMember(same, member),
        ),
      ),
    });
    if (added.operators.length || added.functions.length) {
      created.push({
        functions: added.functions,
        label: `Operator ${familyLabel(family)}`,
        operators: added.operators,
      });
    }
    if (ownerChanged && ownerOf(family.definition) === undefined) {
      manual.push({
        _tag: "AlterOperatorClass",
        statement: {
          _tag: "AlterOperatorFamilyOwner",
          method: family.method,
          ...where,
          role: "CURRENT_USER",
        },
      });
    }
    if (makes.length || added.operators.length || added.functions.length || ownerChanged) {
      written.push({
        ...family,
        classes: makes,
        definition: {
          ...withMembers(withoutOwner(family.definition), added.operators, added.functions),
          ...(ownerChanged && ownerOf(family.definition) !== undefined
            ? { [ownerOption]: ownerOf(family.definition)! }
            : {}),
        },
      });
    }
  }

  const statements = operatorFamilyStatements(
    written,
    new Map(afterAccessMethods.map((item) => [item.name, item])),
  );
  const operations = ("error" in statements ? [] : statements.statements).flatMap(
    (statement): { method: string; operation: MigrationOperation }[] => {
      switch (statement._tag) {
        case "CreateOperatorFamily":
          return newFamilies.has(
            operatorFamilyKey({
              identity: { name: statement.name, schema: statement.schema! },
              method: statement.method,
            }),
          )
            ? [
                {
                  method: statement.method,
                  operation: { _tag: "CreateOperatorFamily", definition: statement },
                },
              ]
            : [];
        case "CreateOperatorClass":
          return [
            {
              method: statement.method,
              operation: { _tag: "CreateOperatorClass", definition: statement },
            },
          ];
        case "AlterOperatorFamilyAdd":
        case "AlterOperatorFamilyOwner":
        case "AlterOperatorClassOwner":
          return [
            { method: statement.method, operation: { _tag: "AlterOperatorClass", statement } },
          ];
        default:
          return [];
      }
    },
  );
  const late = (item: { method: string }) => recreatedMethods.has(item.method);
  const manualMethod = (operation: MigrationOperation) =>
    operation._tag === "AlterOperatorClass" && "method" in operation.statement
      ? operation.statement.method
      : "";
  return {
    afterMethods: operations.filter(late).map((item) => item.operation),
    created,
    createdClasses,
    creates: [
      ...operations.filter((item) => !late(item)).map((item) => item.operation),
      ...manual.filter((operation) => !recreatedMethods.has(manualMethod(operation))),
    ],
    drops: [...classDrops.toReversed(), ...looseDrops, ...familyDrops.toReversed()],
    gone,
    kept,
    undroppable,
  };
};
