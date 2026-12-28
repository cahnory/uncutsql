// Which schema of `search_path` a name of an object other than a relation or a type is taken from
// (planner decision S7 of PGS-03). Routines and operators are chosen by signature among the
// candidates of the whole path (`FuncnameGetCandidates`); the other kinds by their name.
import type { DatabaseCollation, DatabaseExtension } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { AggregateSignature } from "../codecs/create-aggregate.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type { Structure } from "./alterations.ts";
import {
  builtinConversions,
  builtinFunctions,
  builtinOperatorFamilies,
  builtinOperators,
  builtinTextSearchConfigurations,
  builtinTextSearchDictionaries,
  builtinTextSearchParsers,
  builtinTextSearchTemplates,
} from "./builtin-catalog.ts";
import { extensionByName } from "./extensions/catalog.ts";
import { extensionSchema } from "./extensions/declarations.ts";
import type { ExtensionEntry } from "./extensions/entry.ts";
import { acceptsExtensionCall } from "./extensions/functions.ts";
import { accepts, argumentCount } from "./function-calls.ts";
import { aggregateInputs, isProcedure, typeValue } from "./functions.ts";
import { operatorClassNames } from "./operator-classes.ts";
import { operatorOperands } from "./operators.ts";
import { takesArguments } from "./routine-calls.ts";
import type { NameKind } from "./statement-names.ts";
import { resolutionLabel, resolutionType } from "./type-resolution.ts";

const catalogSchema = "pg_catalog";

/** The objects of the walk that the candidates of a name come from. */
export interface LookupScope {
  readonly collations: ReadonlyMap<string, DatabaseCollation>;
  /** Managed and external, declared so far. */
  readonly extensions: readonly DatabaseExtension[];
  readonly structure: Structure;
}

/** What a use of a routine or an operator says about the one it needs. */
type Use =
  /**
   * A call, or an operator in an expression, by its number of arguments; `called` holds those of
   * a `CALL`, which the `OUT` parameters of a procedure take too.
   */
  | { readonly called?: readonly Expression[]; readonly count: number }
  /** A reference by the input types, as a signature writes them. */
  | { readonly types: readonly string[] }
  /** Only the name is written. */
  | undefined;

interface Candidate {
  readonly accepts: boolean;
  readonly signature: string;
}

/** A type as two signatures compare it, whatever the schema it is written with. */
const typeKey = (catalog: string): string => {
  const label = resolutionLabel(catalog);
  return label.slice(label.lastIndexOf(".") + 1);
};

const modelKey = (type: unknown): string => typeKey(resolutionType(type as never));

const writtenKey = (type: unknown): string => modelKey(typeValue(type as never, []));

const signatureOf = (types: readonly string[]): string => JSON.stringify(types);

const useOf = (kind: NameKind, node: Readonly<Record<string, unknown>> | undefined): Use => {
  if (node === undefined) {
    return undefined;
  }
  const tag = node["_tag"];
  if (kind === "operator") {
    if (tag !== undefined) {
      return tag === "CreateOperator" ? undefined : { count: tag === "UnaryExpression" ? 1 : 2 };
    }
    const sides = [node["left"], node["right"]];
    return isRecord(sides[1])
      ? {
          types: sides.flatMap((side) => (isRecord(side) ? [writtenKey(side["type"])] : [])),
        }
      : undefined;
  }
  if (tag === "FunctionCall") {
    return { count: argumentCount(node) ?? 0 };
  }
  if (tag === "Call") {
    const called = node["arguments"] as readonly Expression[];
    return { called, count: called.length };
  }
  if (isRecord(node["signature"])) {
    const found = aggregateInputs(node["signature"] as unknown as AggregateSignature);
    return "inputs" in found
      ? { types: found.inputs.map((argument) => writtenKey(argument.type)) }
      : undefined;
  }
  const list = node["arguments"];
  return Array.isArray(list)
    ? {
        types: (list as readonly { readonly mode?: string; readonly type: unknown }[])
          .filter((argument) => argument.mode !== "OUT")
          .map((argument) => writtenKey(argument.type)),
      }
    : undefined;
};

const candidate = (types: readonly string[], use: Use, byCount: boolean): Candidate => {
  const signature = signatureOf(types);
  return {
    accepts:
      use === undefined ||
      ("count" in use ? byCount : signature === signatureOf(use.types as readonly string[])),
    signature,
  };
};

/** The catalog entries of the extensions declared in `schema`. */
const extensionsIn = (scope: LookupScope, schema: string): readonly ExtensionEntry[] =>
  scope.extensions.flatMap((item) => {
    const entry = extensionSchema(item) === schema ? extensionByName(item.name) : undefined;
    return entry === undefined ? [] : [entry];
  });

const countOf = (use: Use): number => (use !== undefined && "count" in use ? use.count : 0);

const functionsIn = (
  scope: LookupScope,
  schema: string,
  name: string,
  use: Use,
  extended: boolean,
): readonly Candidate[] => {
  const count = countOf(use);
  const { structure } = scope;
  return [
    ...[...structure.functions.values(), ...structure.declaredExternalFunctions]
      .filter((fn) => fn.identity.schema === schema && fn.name === name)
      .map((fn) =>
        candidate(
          fn.signature.map(modelKey),
          use,
          use !== undefined && "count" in use && use.called !== undefined && isProcedure(fn)
            ? takesArguments(fn, use.called)
            : accepts(fn, count),
        ),
      ),
    ...(extended ? extensionsIn(scope, schema) : []).flatMap((entry) =>
      entry.functions
        .filter((fn) => fn.name === name)
        .map((fn) => candidate(fn.arguments.map(typeKey), use, acceptsExtensionCall(fn, count))),
    ),
    ...(schema === catalogSchema ? builtinFunctions() : [])
      .filter((fn) => fn.name === name)
      .map((fn) => {
        const total = fn.argumentTypes.length;
        return candidate(
          fn.argumentTypes.map(typeKey),
          use,
          total - fn.defaults <= count && (fn.variadic !== undefined || count <= total),
        );
      }),
  ];
};

const operatorsIn = (
  scope: LookupScope,
  schema: string,
  name: string,
  use: Use,
  extended: boolean,
): readonly Candidate[] => {
  const operator = (left: string | null | undefined, right: string) => {
    const types = [...(left === null || left === undefined ? [] : [left]), right].map(typeKey);
    return candidate(types, use, types.length === countOf(use));
  };
  return [
    ...[...(scope.structure.operators?.values() ?? [])]
      .filter(({ identity }) => identity.schema === schema && identity.name === name)
      .map((item) => {
        const { left, right } = operatorOperands(item);
        return operator(left, right);
      }),
    ...(extended ? extensionsIn(scope, schema) : []).flatMap((entry) =>
      entry.operators
        .filter((item) => item.name === name)
        .map((item) => operator(item.left, item.right)),
    ),
    ...(schema === catalogSchema ? builtinOperators() : [])
      .filter((item) => item.name === name)
      .map((item) => operator(item.left, item.right!)),
  ];
};

/** The collations `initdb` always creates; the others it imports from the host. */
const catalogCollations: ReadonlySet<string> = new Set([
  "C",
  "POSIX",
  "default",
  "pg_c_utf8",
  "ucs_basic",
  "unicode",
]);

interface Named {
  readonly identity: { readonly name: string; readonly schema?: string };
}

/** Whether `schema` has an object of a kind that only its name identifies. */
const has = (scope: LookupScope, schema: string, kind: NameKind, name: string): boolean => {
  const { structure } = scope;
  const catalog = schema === catalogSchema;
  const declared = (items: Iterable<Named> | undefined) =>
    [...(items ?? [])].some(({ identity }) => identity.schema === schema && identity.name === name);
  const builtin = (items: () => readonly { readonly name: string }[]) =>
    catalog && items().some((item) => item.name === name);
  const textSearch = (
    of: "configuration" | "dictionary" | "parser" | "template",
    items: () => readonly { readonly name: string }[],
  ) =>
    builtin(items) ||
    declared([...(structure.textSearch?.values() ?? [])].filter((item) => item.kind === of)) ||
    extensionsIn(scope, schema).some((entry) =>
      entry.textSearch.some((item) => item.kind === of && item.name === name),
    );
  switch (kind) {
    case "collation":
      // A name nothing declares is a collation `initdb` imported from the host.
      return (
        declared(scope.collations.values()) ||
        (catalog &&
          (catalogCollations.has(name) ||
            ![...scope.collations.values()].some((item) => item.identity.name === name)))
      );
    case "conversion":
      return builtin(builtinConversions) || declared(structure.conversions?.values());
    case "operator class":
      return (
        (catalog && operatorClassNames.has(name)) ||
        declared(
          [...(structure.operatorFamilies?.values() ?? [])].flatMap(({ classes }) => classes ?? []),
        ) ||
        extensionsIn(scope, schema).some((entry) =>
          entry.operatorClasses.some((item) => item.name === name),
        )
      );
    case "operator family":
      return (
        builtin(builtinOperatorFamilies) ||
        declared(structure.operatorFamilies?.values()) ||
        extensionsIn(scope, schema).some((entry) =>
          entry.operatorFamilies.some((item) => item.name === name),
        )
      );
    case "statistics object":
      return declared(structure.statistics?.values());
    case "text search configuration":
      return textSearch("configuration", builtinTextSearchConfigurations);
    case "text search dictionary":
      return textSearch("dictionary", builtinTextSearchDictionaries);
    case "text search parser":
      return textSearch("parser", builtinTextSearchParsers);
    case "text search template":
      return textSearch("template", builtinTextSearchTemplates);
    default:
      return false;
  }
};

export type Lookup =
  /** The schema the name is taken from; absent when no schema of `order` has it. */
  | { readonly schema?: string }
  /** Routines or operators of several schemas that replay cannot choose between. */
  | { readonly ambiguous: readonly string[] };

/**
 * Looks `name` up in the schemas of `order`. An earlier schema hides the same signature of a later
 * one; when the signatures the use accepts stand in several schemas, only the argument types would
 * choose, which replay does not read: the use is ambiguous.
 */
export const lookup = (
  scope: LookupScope,
  order: readonly string[],
  kind: NameKind,
  name: string,
  node?: Readonly<Record<string, unknown>>,
): Lookup => {
  if (kind !== "function" && kind !== "operator") {
    const schema = order.find((item) => has(scope, item, kind, name));
    return schema === undefined ? {} : { schema };
  }
  const use = useOf(kind, node) ?? (kind === "operator" ? { count: 2 } : undefined);
  // The overloads extensions add to a built-in name are not told apart, as under the start value.
  const builtin = (kind === "function" ? builtinFunctions() : builtinOperators()).some(
    (item) => item.name === name,
  );
  const seen = new Set<string>();
  const accepted: string[] = [];
  let first: string | undefined;
  for (const schema of order) {
    const found = (kind === "function" ? functionsIn : operatorsIn)(
      scope,
      schema,
      name,
      use,
      !builtin || schema === catalogSchema,
    );
    first ??= found.length > 0 ? schema : undefined;
    if (found.some((item) => item.accepts && !seen.has(item.signature))) {
      accepted.push(schema);
    }
    found.forEach((item) => seen.add(item.signature));
  }
  if (accepted.length > 1) {
    return { ambiguous: accepted };
  }
  const schema = accepted[0] ?? first;
  return schema === undefined ? {} : { schema };
};
