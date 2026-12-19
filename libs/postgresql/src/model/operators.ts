import { operatorKey } from "@uncutsql/core";
import type {
  DatabaseFunction,
  DatabaseOperator,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { Statement } from "../codecs/schema.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { builtinFunctions, builtinOperators } from "./builtin-catalog.ts";
import type { DataType } from "./data-type.ts";
import { extensionCatalog } from "./extensions/catalog.ts";
import { extensionSchema } from "./extensions/declarations.ts";
import type { ExtensionOperator } from "./extensions/entry.ts";
import { extensionOverloads, useExtensions } from "./extensions/functions.ts";
import type { ExtensionScope } from "./extensions/types.ts";
import type { CallScope } from "./function-calls.ts";
import { callableFunctions, typeSyntax } from "./functions.ts";
import { defaultNamespace, ownerOption, relationIdentity } from "./identity.ts";
import { resolutionLabel, resolutionType } from "./type-resolution.ts";

/*
 * Operators (ADR 0073 Decisions 3.1 and 3.2). The identity is the schema, the name and the operand
 * types (`left` absent for a prefix operator). The definition holds, defaults absent (Decision 2.2),
 * `postgresql:function`, `postgresql:commutator`, `postgresql:negator`, `postgresql:restrict` and
 * `postgresql:join` as `{ name, schema }`, `postgresql:hashes` and `postgresql:merges` only when true,
 * and `postgresql:owner`. A shell operator (PostgreSQL's `oprcode = 0`) has no `postgresql:function`.
 * A commutator has the operand types swapped and a negator the same ones. The built-in operators
 * (`builtinOperators()`) and those of declared catalog extensions are not in the model.
 */

export const operatorFunctionKey = "postgresql:function";
export const commutatorKey = "postgresql:commutator";
export const negatorKey = "postgresql:negator";
export const restrictKey = "postgresql:restrict";
export const joinKey = "postgresql:join";
export const hashesKey = "postgresql:hashes";
export const mergesKey = "postgresql:merges";

/** An operator, function or estimator a definition names. */
export type OperatorReference = { readonly name: string; readonly schema: string };

/** The operators of a replay, by `operatorKey`. */
export type OperatorScope = ReadonlyMap<string, DatabaseOperator>;

const isText = (value: unknown): value is string => typeof value === "string";

/** The reference a definition key holds. */
export const operatorReference = (
  operator: DatabaseOperator,
  key: string,
): OperatorReference | undefined => {
  const value = operator.definition[key];
  return isRecord(value) && isText(value["name"]) && isText(value["schema"])
    ? { name: value["name"], schema: value["schema"] }
    : undefined;
};

/** The resolution types of the operands, `left` absent for a prefix operator. */
export const operatorOperands = (
  operator: Pick<DatabaseOperator, "left" | "right">,
): { readonly left?: string; readonly right: string } => ({
  ...(operator.left === undefined ? {} : { left: resolutionType(operator.left as DataType) }),
  right: resolutionType(operator.right as DataType),
});

/** The signature of the estimators PostgreSQL requires (`ValidateRestrictionEstimator` and `ValidateJoinEstimator`). */
export const restrictTypes: readonly string[] = ["internal", "oid", "internal", "int4"];
export const joinTypes: readonly string[] = ["internal", "oid", "internal", "int2", "internal"];

/** The argument types of the function a definition key names: the operands, or an estimator's. */
export const operatorFunctionTypes = (
  operator: Pick<DatabaseOperator, "left" | "right">,
  key: string,
): readonly string[] => {
  if (key === restrictKey) {
    return restrictTypes;
  }
  if (key === joinKey) {
    return joinTypes;
  }
  const { left, right } = operatorOperands(operator);
  return left === undefined ? [right] : [left, right];
};

/** The functions an operator runs, with the argument types each takes. */
export const operatorFunctions = (
  operator: DatabaseOperator,
): readonly { readonly ref: OperatorReference; readonly types: readonly string[] }[] =>
  [operatorFunctionKey, restrictKey, joinKey].flatMap((key) => {
    const ref = operatorReference(operator, key);
    return ref === undefined ? [] : [{ ref, types: operatorFunctionTypes(operator, key) }];
  });

/** Whether the declared function `fn` is the function `ref` takes `types`. */
export const isOperatorFunction = (
  fn: DatabaseFunction,
  ref: OperatorReference,
  types: readonly string[],
): boolean =>
  fn.name === ref.name &&
  fn.identity.schema === ref.schema &&
  fn.signature.length === types.length &&
  fn.signature.every(
    (type, at) => isRecord(type) && resolutionType(type as DataType) === types[at],
  );

/** A name for messages: the operator, and its schema when written. */
export const operatorText = (written: {
  readonly name: string;
  readonly schema?: string;
}): string => `${written.schema === undefined ? "" : `${written.schema}.`}${written.name}`;

/** PostgreSQL's `op_signature_string`: `left op right`, or `op right` for a prefix operator. */
export const operatorSignature = (
  name: string,
  operands: { readonly left?: string; readonly right: string },
): string =>
  `${operands.left === undefined ? "" : `${resolutionLabel(operands.left)} `}${name} ${resolutionLabel(operands.right)}`;

const resultAlias: Readonly<Record<string, string>> = {
  boolean: "bool",
  "double precision": "float8",
  integer: "int4",
  smallint: "int2",
};

const normalResult = (name: string): string => resultAlias[name] ?? name;

/** The function an operator or estimator names, or why it names none. */
export interface ResolvedOperatorFunction {
  readonly function?: OperatorReference;
  readonly problem?: { readonly code: string; readonly message: string };
  /** The catalog name of the result type (`bool`, `float8`); `undefined` when the model cannot tell. */
  readonly result?: string | undefined;
}

/** Whether the types a catalog writes (`format_type`) are the resolution types `wanted`. */
export const sameTypes = (found: readonly string[], wanted: readonly string[]): boolean =>
  found.length === wanted.length &&
  found.every((type, at) => type === wanted[at] || type === resolutionLabel(wanted[at]!));

/**
 * Resolves `name(types)` as PostgreSQL's `LookupFuncName` does: the exact types, in the written
 * schema, or in `pg_catalog` and then `public`; among the built-in functions, those of declared catalog
 * extensions and the declared ones.
 */
export const resolveOperatorFunction = (
  written: { readonly name: string; readonly schema?: string },
  types: readonly string[],
  scope: CallScope,
): ResolvedOperatorFunction => {
  const { name } = written;
  const schemas =
    written.schema === undefined ? ["pg_catalog", defaultNamespace] : [written.schema];
  for (const schema of schemas) {
    if (schema === "pg_catalog") {
      const builtin = builtinFunctions().find(
        (fn) => fn.name === name && fn.kind === "function" && sameTypes(fn.argumentTypes, types),
      );
      if (builtin !== undefined) {
        return { function: { name, schema }, result: normalResult(builtin.result) };
      }
    }
    const provided = extensionOverloads(schema, name, scope.extensions).filter((fn) =>
      sameTypes(fn.arguments, types),
    );
    if (provided.length > 0) {
      useExtensions(schema, name, provided, scope.extensions);
      return { function: { name, schema }, result: normalResult(provided[0]!.result) };
    }
    const declared = callableFunctions(scope.earlier()).find(
      (fn) =>
        fn.identity.schema === schema &&
        fn.name === name &&
        isOperatorFunction(fn, { name, schema }, types),
    );
    if (declared !== undefined) {
      scope.used?.(declared);
      const returns = declared.definition["returns"];
      const type = isRecord(returns) ? returns["type"] : undefined;
      return {
        function: { name, schema },
        result: isRecord(type) ? normalResult(resolutionType(type as DataType)) : undefined,
      };
    }
  }
  return {
    problem: {
      code: "UndeclaredFunction",
      message: `function ${operatorText(written)}(${types.map(resolutionLabel).join(", ")}) does not exist`,
    },
  };
};

/** Whether the result a function reports is the catalog type `name`. */
export const returnsCatalogType = (result: string | undefined, name: string): boolean =>
  result !== undefined && normalResult(result) === name;

/** Where an operator comes from. */
export type OperatorSource =
  | { readonly kind: "builtin"; readonly result: string; readonly schema: string }
  | {
      readonly extension: string;
      readonly kind: "extension";
      readonly result: string;
      readonly schema: string;
    }
  | { readonly kind: "declared"; readonly operator: DatabaseOperator; readonly schema: string };

const sameType = (ty: string | undefined, text: string | null | undefined): boolean =>
  ty === undefined
    ? text === null || text === undefined
    : ty === text || resolutionLabel(ty) === text;

const extensionOperatorsIn = (
  schema: string,
  scope: ExtensionScope,
): readonly { readonly extension: string; readonly operator: ExtensionOperator }[] =>
  extensionCatalog.flatMap((entry) => {
    const declared = scope.earlier(entry.name);
    return declared !== undefined && extensionSchema(declared) === schema
      ? entry.operators.map((operator) => ({ extension: entry.name, operator }))
      : [];
  });

/**
 * Resolves the operator `name(left, right)` as PostgreSQL's `LookupOperatorWithArgs` does: a qualified
 * name in its schema, an unqualified one in `pg_catalog` first, then in the default schema.
 */
export const operatorSource = (
  written: { readonly name: string; readonly schema?: string },
  operands: { readonly left?: string; readonly right: string },
  operators: OperatorScope,
  extensions: ExtensionScope,
): OperatorSource | undefined => {
  const schemas =
    written.schema === undefined ? ["pg_catalog", defaultNamespace] : [written.schema];
  for (const schema of schemas) {
    const builtin =
      schema === "pg_catalog"
        ? builtinOperators().find(
            (item) =>
              item.name === written.name &&
              sameType(operands.left, item.left ?? null) &&
              sameType(operands.right, item.right),
          )
        : undefined;
    if (builtin !== undefined) {
      return { kind: "builtin", result: builtin.result, schema };
    }
    const provided = extensionOperatorsIn(schema, extensions).find(
      ({ operator }) =>
        operator.name === written.name &&
        sameType(operands.left, operator.left) &&
        sameType(operands.right, operator.right),
    );
    if (provided !== undefined) {
      return {
        extension: provided.extension,
        kind: "extension",
        result: provided.operator.result,
        schema,
      };
    }
    const declared = [...operators.values()].find((item) => {
      const have = operatorOperands(item);
      return (
        item.identity.name === written.name &&
        item.identity.schema === schema &&
        have.left === operands.left &&
        have.right === operands.right
      );
    });
    if (declared !== undefined) {
      return { kind: "declared", operator: declared, schema };
    }
  }
  return undefined;
};

/**
 * The declared operators a call of `written.name` with `arity` operands can resolve to, without
 * typing the operands (sound before exact): those of the written schema, or of the default one.
 * `pg_catalog` and the extensions' operators are not declared.
 */
export const visibleOperators = (
  operators: Iterable<DatabaseOperator> | undefined,
  written: { readonly name: string; readonly schema?: string },
  arity: 1 | 2,
): readonly DatabaseOperator[] =>
  [...(operators ?? [])].filter(
    (operator) =>
      operator.identity.name === written.name &&
      operator.identity.schema === (written.schema ?? defaultNamespace) &&
      (operator.left === undefined) === (arity === 1),
  );

/** Whether the catalog has an operator of `name` with `arity` operands. */
export const builtinOperatorNamed = (name: string, arity: 1 | 2): boolean =>
  builtinOperators().some(
    (operator) => operator.name === name && (operator.left === undefined) === (arity === 1),
  );

/** The key of the operator `ref` names with the operand types `operands` (a link target). */
const linkedKey = (
  ref: { readonly name: string; readonly schema: string },
  operands: { readonly left?: DatabaseOperator["left"]; readonly right: DatabaseOperator["right"] },
): string =>
  operatorKey({
    identity: relationIdentity(ref.schema, ref.name),
    ...(operands.left === undefined ? {} : { left: operands.left }),
    right: operands.right,
  });

/** The key of the commutator `ref` of `operator`, which has the operand types swapped. */
const commutatorTarget = (
  operator: Pick<DatabaseOperator, "left" | "right">,
  ref: OperatorReference,
): string => linkedKey(ref, { left: operator.right, right: operator.left! });

/** The key of the negator `ref` of `operator`, which has the same operand types. */
const negatorTarget = (
  operator: Pick<DatabaseOperator, "left" | "right">,
  ref: OperatorReference,
): string => linkedKey(ref, operator);

/** The model of an operator with `definition`. */
export const operatorModel = (
  identity: TableIdentity,
  left: SchemaValue | undefined,
  right: SchemaValue,
  definition: Readonly<Record<string, SchemaValue>>,
): DatabaseOperator => ({
  definition,
  identity,
  ...(left === undefined ? {} : { left }),
  right,
});

/** `definition` of `operator` with `key` set to `value`, or removed when `value` is `undefined`. */
export const withOperatorKey = (
  operator: DatabaseOperator,
  key: string,
  value: SchemaValue | undefined,
): DatabaseOperator => {
  const { [key]: _old, ...rest } = operator.definition as Record<string, SchemaValue>;
  return { ...operator, definition: value === undefined ? rest : { ...rest, [key]: value } };
};

/** `operator` owned by `role`; the words that denote the running role clear it. */
export const withOperatorOwner = (
  operator: DatabaseOperator,
  role: string | undefined,
): DatabaseOperator => withOperatorKey(operator, ownerOption, role);

/** The operator moved to `schema`; its comment goes with it. */
export const movedOperator = (operator: DatabaseOperator, schema: string): DatabaseOperator => ({
  ...operator,
  identity: { ...operator.identity, schema },
});

/** The operators in model order. */
export const orderOperators = (
  operators: readonly DatabaseOperator[],
): readonly DatabaseOperator[] =>
  operators.toSorted((left, right) => compareCodePoints(operatorKey(left), operatorKey(right)));

/** Whether the operator is a shell: it has no function (PostgreSQL's `oprcode = 0`). */
export const isShellOperator = (operator: DatabaseOperator): boolean =>
  operatorReference(operator, operatorFunctionKey) === undefined;

const operatorName = (ref: OperatorReference, written: { readonly name: string }) => ({
  name: written.name,
  schema: ref.schema,
});

/**
 * The statements that write `items`, in model order (ADR 0073 Decision 2.5): `CREATE OPERATOR` with
 * each key present, then its owner when it has one. A shell has no statement: the `COMMUTATOR` or
 * `NEGATOR` clause of a full operator that names it creates it. A definition that is not the model of
 * this dialect is `{ error }`.
 */
export const operatorStatements = (
  items: readonly DatabaseOperator[],
):
  | { readonly error: string }
  | {
      readonly byKey: ReadonlyMap<string, readonly Statement[]>;
      readonly statements: readonly Statement[];
    } => {
  const byKey = new Map<string, Statement[]>();
  for (const item of orderOperators(items)) {
    const { definition, identity } = item;
    const fn = operatorReference(item, operatorFunctionKey);
    if (fn === undefined) {
      continue;
    }
    const owner = definition[ownerOption];
    const refs = [commutatorKey, negatorKey, restrictKey, joinKey].map((key) => [
      key,
      operatorReference(item, key),
    ]);
    const left = item.left === undefined ? undefined : typeSyntax(item.left);
    const right = typeSyntax(item.right);
    if (
      identity.schema === undefined ||
      right === undefined ||
      (item.left !== undefined && left === undefined) ||
      refs.some(([key, ref]) => definition[key as string] !== undefined && ref === undefined) ||
      (definition[hashesKey] !== undefined && definition[hashesKey] !== true) ||
      (definition[mergesKey] !== undefined && definition[mergesKey] !== true) ||
      (owner !== undefined && typeof owner !== "string")
    ) {
      return {
        error: `Operator ${identity.name} has a definition PostgreSQL does not represent`,
      };
    }
    const target = { name: identity.name, schema: identity.schema };
    const [commutator, negator, restrict, join] = refs.map(([, ref]) => ref) as readonly (
      | OperatorReference
      | undefined
    )[];
    byKey.set(operatorKey(item), [
      {
        _tag: "CreateOperator",
        ...(commutator === undefined ? {} : { commutator: operatorName(commutator, commutator) }),
        function: { name: fn.name, schema: fn.schema },
        ...(definition[hashesKey] === true ? { hashes: true as const } : {}),
        ...(join === undefined ? {} : { join: { name: join.name, schema: join.schema } }),
        ...(left === undefined ? {} : { left: { type: left as TypeName } }),
        ...(definition[mergesKey] === true ? { merges: true as const } : {}),
        ...target,
        ...(negator === undefined ? {} : { negator: operatorName(negator, negator) }),
        ...(restrict === undefined
          ? {}
          : { restrict: { name: restrict.name, schema: restrict.schema } }),
        right: { type: right as TypeName },
      },
      ...(typeof owner === "string"
        ? [
            {
              _tag: "AlterOperatorOwner" as const,
              ...target,
              ...(left === undefined ? {} : { left: { type: left as TypeName } }),
              right: { type: right as TypeName },
              role: owner,
            },
          ]
        : []),
    ]);
  }
  return { byKey, statements: [...byKey.values()].flat() };
};

/** The link keys and the operator each one names, for `operator`. */
export const operatorLinks = (
  operator: DatabaseOperator,
): readonly { readonly key: string; readonly target: string }[] =>
  operator.left === undefined
    ? []
    : [
        [commutatorKey, commutatorTarget],
        [negatorKey, negatorTarget],
      ].flatMap(([key, target]) => {
        const ref = operatorReference(operator, key as string);
        return ref === undefined
          ? []
          : [{ key: key as string, target: (target as typeof commutatorTarget)(operator, ref) }];
      });

/**
 * Removes the operator `key`, and the links of the others that point to it (PostgreSQL's
 * `RemoveOperatorById` and `OperatorUpd`). A shell it leaves is not dropped.
 */
/** Rewrites the links of the others that point to the operator `key`. */
const relink = (
  operators: Map<string, DatabaseOperator>,
  key: string,
  update: (operator: DatabaseOperator, link: string) => DatabaseOperator,
): void => {
  for (const [other, item] of operators) {
    const stale = operatorLinks(item).filter((link) => link.target === key);
    if (stale.length > 0) {
      operators.set(
        other,
        stale.reduce((next, link) => update(next, link.key), item),
      );
    }
  }
};

/**
 * Removes the operator `key`, and the links of the others that point to it (PostgreSQL's
 * `RemoveOperatorById` and `OperatorUpd`). A shell it leaves is not dropped.
 */
export const removeOperator = (operators: Map<string, DatabaseOperator>, key: string): void => {
  if (operators.delete(key)) {
    relink(operators, key, (operator, link) => withOperatorKey(operator, link, undefined));
  }
};

/** Moves the operator `key` to `schema`; the links of the others that point to it follow. */
export const moveOperator = (
  operators: Map<string, DatabaseOperator>,
  key: string,
  schema: string,
): void => {
  if (!operators.has(key)) {
    return;
  }
  relink(operators, key, (operator, link) =>
    withOperatorKey(operator, link, { name: operatorReference(operator, link)!.name, schema }),
  );
  const moved = movedOperator(operators.get(key)!, schema);
  operators.delete(key);
  operators.set(operatorKey(moved), moved);
};

/** PostgreSQL's `format_operator`: `name(left,right)`, `NONE` for the missing left type. */
export const operatorDescription = (
  name: string,
  operands: { readonly left?: string; readonly right: string },
): string =>
  `${name}(${operands.left === undefined ? "NONE" : resolutionLabel(operands.left)},${resolutionLabel(operands.right)})`;

/** A refusal the engine's `OperatorCreate`, `AlterOperator` or `OperatorUpd` raises. */
export interface OperatorProblem {
  readonly code: string;
  readonly message: string;
}

/**
 * PostgreSQL's `OperatorValidateParams`: what a prefix operator and a non-boolean one cannot have.
 * `result` is the catalog name of the function's result type.
 */
export const operatorParamsProblem = (
  operator: DatabaseOperator,
  result: string | undefined,
  written: { readonly commutator: boolean; readonly negator: boolean },
): OperatorProblem | undefined => {
  const has = {
    commutator: written.commutator || operatorReference(operator, commutatorKey) !== undefined,
    hashes: operator.definition[hashesKey] === true,
    join: operatorReference(operator, joinKey) !== undefined,
    merges: operator.definition[mergesKey] === true,
    negator: written.negator || operatorReference(operator, negatorKey) !== undefined,
    restrict: operatorReference(operator, restrictKey) !== undefined,
  };
  const problem = (message: string): OperatorProblem => ({ code: "IncompatibleChange", message });
  if (operator.left === undefined) {
    if (has.commutator) {
      return problem("only binary operators can have commutators");
    }
    if (has.join) {
      return problem("only binary operators can have join selectivity");
    }
    if (has.merges) {
      return problem("only binary operators can merge join");
    }
    if (has.hashes) {
      return problem("only binary operators can hash");
    }
  }
  if (!returnsCatalogType(result, "bool")) {
    if (has.negator) {
      return problem("only boolean operators can have negators");
    }
    if (has.restrict) {
      return problem("only boolean operators can have restriction selectivity");
    }
    if (has.join) {
      return problem("only boolean operators can have join selectivity");
    }
    if (has.merges) {
      return problem("only boolean operators can merge join");
    }
    if (has.hashes) {
      return problem("only boolean operators can hash");
    }
  }
  return undefined;
};

/** What the links of an operator need of the replay. */
export interface LinkContext {
  readonly extensions: ExtensionScope;
  readonly hasNamespace: (schema: string) => boolean;
}

/**
 * Links `operators[key]` to the operator `link` names, as `get_other_operator` and `OperatorUpd` do: a
 * commutator has the operand types swapped, a negator the same ones. With `shells`, one that does not
 * exist yet is made as a shell (`CREATE`); without, it must exist and be a full operator (`ALTER`). One
 * that exists points back at this operator unless it points elsewhere. The operator's own entry is
 * updated in the returned map.
 */
export const linkOperator = (
  operators: ReadonlyMap<string, DatabaseOperator>,
  key: string,
  which: "commutator" | "negator",
  link: { readonly name: string; readonly schema?: string },
  context: LinkContext,
  shells = true,
):
  | { readonly operators: Map<string, DatabaseOperator> }
  | { readonly problem: OperatorProblem } => {
  const next = new Map(operators);
  const own = next.get(key)!;
  const linkKey = which === "commutator" ? commutatorKey : negatorKey;
  if (link.schema !== undefined && !context.hasNamespace(link.schema)) {
    return {
      problem: {
        code: "UndeclaredNamespace",
        message: `schema ${JSON.stringify(link.schema)} does not exist`,
      },
    };
  }
  // The other operator is looked up in the creation namespace, not in the schema of this one.
  const ref = { name: link.name, schema: link.schema ?? defaultNamespace };
  const otherLeft = which === "commutator" ? own.right : own.left;
  const otherRight = which === "commutator" ? own.left! : own.right;
  const otherKey = linkedKey(ref, { left: otherLeft, right: otherRight });
  const self = { name: own.identity.name, schema: own.identity.schema! };
  const signature = () =>
    operatorSignature(
      operatorText(link),
      operatorOperands({
        ...(otherLeft === undefined ? {} : { left: otherLeft }),
        right: otherRight,
      }),
    );
  if (otherKey === key) {
    if (which === "negator") {
      return {
        problem: { code: "IncompatibleChange", message: "operator cannot be its own negator" },
      };
    }
    next.set(key, withOperatorKey(own, linkKey, ref));
    return { operators: next };
  }
  next.set(key, withOperatorKey(own, linkKey, ref));
  const other = next.get(otherKey);
  if (other === undefined && !shells) {
    return {
      problem: { code: "UndeclaredOperator", message: `operator does not exist: ${signature()}` },
    };
  }
  if (other !== undefined && !shells && isShellOperator(other)) {
    return {
      problem: { code: "UndeclaredOperator", message: `operator is only a shell: ${signature()}` },
    };
  }
  if (other === undefined) {
    const operands = {
      ...(otherLeft === undefined ? {} : { left: resolutionType(otherLeft as DataType) }),
      right: resolutionType(otherRight as DataType),
    };
    if (operatorSource(ref, operands, new Map(), context.extensions) !== undefined) {
      return {
        problem: {
          code: "IncompatibleChange",
          message: `operator ${ref.schema}.${ref.name} is built in or provided by an extension, which a schema file cannot link to`,
        },
      };
    }
    next.set(
      otherKey,
      operatorModel(relationIdentity(ref.schema, ref.name), otherLeft, otherRight, {
        [linkKey]: self,
      }),
    );
    return { operators: next };
  }
  const back = operatorReference(other, linkKey);
  if (back !== undefined && (back.name !== self.name || back.schema !== self.schema)) {
    return {
      problem: {
        code: "IncompatibleChange",
        message: `${which} operator ${other.identity.name} is already the ${which} of operator ${back.name}`,
      },
    };
  }
  next.set(otherKey, withOperatorKey(other, linkKey, self));
  return { operators: next };
};
