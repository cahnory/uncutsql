import { textSearchKey } from "@uncutsql/core";
import type { DatabaseFunction, DatabaseSchema, DatabaseTextSearchObject } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { isUserTypeName } from "../codecs/type-name.ts";
import { builtinFunctions } from "./builtin-catalog.ts";
import { argumentsOf } from "./functions.ts";
import { defaultNamespace } from "./identity.ts";
import { parseRegclass, regclassLiteral } from "./sequences.ts";
import { textSearchSource } from "./text-search.ts";
import type { TextSearchScope, TextSearchSource } from "./text-search.ts";

/*
 * `regconfig` and `regdictionary` constants in expressions (ADR 0073 Decision 7.5). PostgreSQL
 * reads the name of a string constant that is cast to the type, or passed where a function takes
 * it, and the stored expression then holds the object by OID: the object is a dependency, and a
 * rename or a move shows in `pg_get_expr`.
 */

type Record_ = Record<string, unknown>;

/** The kinds of object a `regconfig` or `regdictionary` names. */
export type TextSearchNamed = "configuration" | "dictionary";

/** A string constant that names a text search object, and where it stands in its node. */
export interface TextSearchConstant {
  readonly kind: TextSearchNamed;
  /** The node with the constant's text replaced. */
  readonly replace: (text: string) => Record_;
  /** Whether the constant surely is one (a cast, or every candidate of the call agrees). */
  readonly sure: boolean;
  readonly text: string;
}

const typeKinds: Readonly<Record<string, TextSearchNamed | undefined>> = {
  regconfig: "configuration",
  regdictionary: "dictionary",
};

/** The object kind a cast target names: the built-in `regconfig` or `regdictionary`. */
export const namedKind = (type: unknown): TextSearchNamed | undefined =>
  isRecord(type) &&
  typeof type["name"] === "string" &&
  !isUserTypeName(type as { readonly name: string })
    ? typeKinds[type["name"]]
    : undefined;

/** The kinds of the types, when the model gives one that is not `regconfig` or `regdictionary`. */
const kindOfParameter = (type: unknown): TextSearchNamed | undefined =>
  typeof type === "string"
    ? typeKinds[type]
    : isRecord(type) && type["schema"] === undefined && type["dimensions"] === undefined
      ? namedKind(type)
      : undefined;

/** The types a call of `name` with `count` arguments reaches at position `at`, over every candidate. */
const parameterKinds = (
  call: Record_,
  count: number,
  at: number,
  functions: readonly DatabaseFunction[],
): readonly (TextSearchNamed | undefined)[] => {
  const schema = typeof call["schema"] === "string" ? call["schema"] : undefined;
  const found: (TextSearchNamed | undefined)[] = [];
  if (schema === undefined || schema === "pg_catalog") {
    for (const fn of builtinFunctions()) {
      if (
        fn.name === call["name"] &&
        count <= fn.argumentTypes.length &&
        count >= fn.argumentTypes.length - fn.defaults
      ) {
        found.push(kindOfParameter(fn.argumentTypes[at]));
      }
    }
  }
  for (const fn of functions) {
    if (fn.name !== call["name"] || (schema !== undefined && fn.identity.schema !== schema)) {
      continue;
    }
    const written = argumentsOf(fn);
    const inputs = (
      written.length === 0 && fn.signature.length > 0
        ? fn.signature.map((type) => ({ type }) as Record_)
        : written
    ).filter((argument) => argument["mode"] !== "out" && argument["mode"] !== "table");
    const defaults = inputs.filter((argument) => argument["default"] !== undefined).length;
    if (count <= inputs.length && count >= inputs.length - defaults) {
      found.push(kindOfParameter(inputs[at]?.["type"]));
    }
  }
  return found;
};

/**
 * The string constants of `node` itself (not of its children) that name a text search object: the
 * operand of a cast to `regconfig` or `regdictionary`, the text of `regconfig 'x'`, and the
 * positional arguments of a call where a candidate takes one of the types. Without typing the
 * arguments (sound before exact) a constant is `sure` only when every candidate agrees.
 */
export const textSearchConstants = (
  node: Record_,
  functions: readonly DatabaseFunction[],
): readonly TextSearchConstant[] => {
  if (node["_tag"] === "TypedLiteral") {
    const kind = namedKind(node["type"]);
    return kind !== undefined && typeof node["value"] === "string"
      ? [{ kind, replace: (text) => ({ ...node, value: text }), sure: true, text: node["value"] }]
      : [];
  }
  if (node["_tag"] === "CastExpression") {
    const kind = namedKind(node["type"]);
    const operand = node["expression"];
    return kind !== undefined &&
      isRecord(operand) &&
      operand["_tag"] === "StringLiteral" &&
      typeof operand["value"] === "string"
      ? [
          {
            kind,
            replace: (text) => ({ ...node, expression: { ...operand, value: text } }),
            sure: true,
            text: operand["value"],
          },
        ]
      : [];
  }
  const args = node["arguments"];
  if (node["_tag"] !== "FunctionCall" || !Array.isArray(args)) {
    return [];
  }
  const found: TextSearchConstant[] = [];
  args.forEach((argument: unknown, at) => {
    const labelled = isRecord(argument) && argument["_tag"] === "CallArgument";
    const value: unknown = labelled ? (argument as Record_)["value"] : argument;
    if (
      (labelled && (argument as Record_)["name"] !== undefined) ||
      !isRecord(value) ||
      value["_tag"] !== "StringLiteral" ||
      typeof value["value"] !== "string"
    ) {
      return;
    }
    const kinds = parameterKinds(node, args.length, at, functions);
    const kind = kinds.find((item) => item !== undefined);
    if (kind === undefined) {
      return;
    }
    found.push({
      kind,
      replace: (text) => {
        const next = { ...value, value: text };
        const replaced = labelled ? { ...(argument as Record_), value: next } : next;
        return { ...node, arguments: args.map((item, index) => (index === at ? replaced : item)) };
      },
      sure: kinds.every((item) => item === kind),
      text: value["value"],
    });
  });
  return found;
};

/** The constants of every node under `node`. */
const constantsUnder = (
  node: unknown,
  functions: readonly DatabaseFunction[],
): readonly TextSearchConstant[] => {
  const found: TextSearchConstant[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (isRecord(value)) {
      found.push(...textSearchConstants(value, functions));
      Object.values(value).forEach(visit);
    }
  };
  visit(node);
  return found;
};

/** The name a constant spells, as `stringToQualifiedNameList` reads it; `undefined` when it is no name. */
export const writtenTextSearchName = parseRegclass;

/** What a constant of the model reaches. */
export const textSearchScopeOf = (model: DatabaseSchema): TextSearchScope => ({
  extensions: model.extensions ?? [],
  objects: new Map((model.textSearch ?? []).map((item) => [textSearchKey(item), item])),
});

/** The declared object a constant names, when it names one. */
export const namedDeclared = (
  constant: Pick<TextSearchConstant, "kind" | "text">,
  scope: TextSearchScope,
): DatabaseTextSearchObject | undefined => {
  const written = writtenTextSearchName(constant.text);
  const found: TextSearchSource | undefined =
    written === undefined ? undefined : textSearchSource(constant.kind, written, scope);
  return found?.kind === "declared" ? found.item : undefined;
};

/**
 * The keys (`textSearchKey`) of the declared configurations and dictionaries the constants under
 * `node` name.
 */
export const namedTextSearchKeys = (
  node: unknown,
  scope: TextSearchScope,
  functions: readonly DatabaseFunction[],
): ReadonlySet<string> =>
  new Set(
    constantsUnder(node, functions).flatMap((constant) => {
      const found = namedDeclared(constant, scope);
      return found === undefined ? [] : [textSearchKey(found)];
    }),
  );

/**
 * The text of a constant that names `identity`, as `regconfigout` writes it for the stored
 * expression: qualified unless the schema is on the search path.
 */
export const textSearchConstantText = (identity: {
  readonly name: string;
  readonly schema?: string;
}): string =>
  regclassLiteral(
    identity.schema === defaultNamespace || identity.schema === "pg_catalog"
      ? { name: identity.name }
      : identity,
  );
