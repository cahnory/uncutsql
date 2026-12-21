import { functionKey } from "@uncutsql/core";
import type { DatabaseFunction, DatabaseTransform } from "@uncutsql/core";

import { transformId } from "./routine-transforms.ts";
import { isTransformFunction, transformFunctions } from "./transforms.ts";

/*
 * The order of transforms among functions (ADR 0073 Decisions 2.5 and 6.9). A transform follows its
 * type, its language and its functions and precedes the routines whose `TRANSFORM FOR TYPE` names it.
 * A function on a dependency cycle through transforms is staged: written without its clause, then
 * replaced with it once the transforms its clause names exist.
 */

const clauseKey = "postgresql:transforms";

/** The transform ids a routine's `TRANSFORM FOR TYPE` names, in the written order. */
export const clauseTransforms = (fn: DatabaseFunction): readonly string[] => {
  const language = fn.definition["language"];
  const written = fn.definition[clauseKey];
  return typeof language === "string" && Array.isArray(written)
    ? written.map((type) => transformId(type, language))
    : [];
};

/** The function without its `TRANSFORM FOR TYPE` clause. */
export const withoutClause = (fn: DatabaseFunction): DatabaseFunction => {
  const { [clauseKey]: _clause, ...definition } = fn.definition;
  return { ...fn, definition };
};

/** The functions the model declares for the references of `transform`. */
export const functionsOf = (
  transform: DatabaseTransform,
  functions: readonly DatabaseFunction[],
): readonly DatabaseFunction[] => {
  const { fromSql, toSql } = transformFunctions(transform);
  return [fromSql, toSql].flatMap((reference) =>
    reference === undefined ? [] : functions.filter((fn) => isTransformFunction(fn, reference)),
  );
};

/**
 * The keys of the functions on a dependency cycle through transforms: a function depends on the
 * transforms its clause names, a transform on its functions.
 */
export const cycleFunctions = (
  functions: readonly DatabaseFunction[],
  transforms: readonly DatabaseTransform[],
): ReadonlySet<string> => {
  if (transforms.length === 0) {
    return new Set();
  }
  const byId = new Map(transforms.map((item) => [transformId(item.type, item.language), item]));
  const edges = new Map<string, readonly string[]>();
  for (const fn of functions) {
    edges.set(
      `f:${functionKey(fn)}`,
      clauseTransforms(fn)
        .filter((id) => byId.has(id))
        .map((id) => `t:${id}`),
    );
  }
  for (const [id, item] of byId) {
    edges.set(
      `t:${id}`,
      functionsOf(item, functions).map((fn) => `f:${functionKey(fn)}`),
    );
  }
  const reaches = (from: string, target: string): boolean => {
    const seen = new Set<string>();
    const pending = [...(edges.get(from) ?? [])];
    while (pending.length) {
      const node = pending.pop()!;
      if (node === target) {
        return true;
      }
      if (!seen.has(node)) {
        seen.add(node);
        pending.push(...(edges.get(node) ?? []));
      }
    }
    return false;
  };
  return new Set(
    functions.map((fn) => functionKey(fn)).filter((key) => reaches(`f:${key}`, `f:${key}`)),
  );
};

/** One step of a function phase that holds transforms. */
export type TransformStep =
  | { readonly _: "complete"; readonly fn: DatabaseFunction }
  | { readonly _: "function"; readonly fn: DatabaseFunction; readonly staged: boolean }
  | { readonly _: "language"; readonly name: string }
  | { readonly _: "transform"; readonly transform: DatabaseTransform };

/**
 * Orders `functions` (already in their own order) with the transforms to write: a transform follows
 * the functions of `functions` it names and the standalone language it is in; a routine follows the
 * transforms of `written` its clause names, unless it is `staged`, which is written without the
 * clause and completed once its transforms exist. `languages` maps each standalone language to the
 * names (`JSON.stringify([schema, name])`) of the functions it names, and its routines follow it.
 */
export const orderWithTransforms = ({
  existing = new Set(),
  functions,
  languages,
  staged,
  transforms,
}: {
  /** Ids of transforms in `transforms` that exist already (a replace): no routine waits for them. */
  readonly existing?: ReadonlySet<string>;
  readonly functions: readonly DatabaseFunction[];
  readonly languages: ReadonlyMap<string, readonly string[]>;
  readonly staged: ReadonlySet<string>;
  readonly transforms: readonly DatabaseTransform[];
}): readonly TransformStep[] => {
  const written = new Set(
    transforms
      .map((item) => transformId(item.type, item.language))
      .filter((id) => !existing.has(id)),
  );
  const nameOf = (fn: DatabaseFunction) => JSON.stringify([fn.identity.schema ?? null, fn.name]);
  const steps: TransformStep[] = [
    ...[...languages.keys()].map((name) => ({ _: "language", name }) as const),
    ...functions.map((fn) => ({ _: "function", fn, staged: staged.has(functionKey(fn)) }) as const),
    ...transforms.map((transform) => ({ _: "transform", transform }) as const),
  ];
  const completes = functions
    .filter((fn) => staged.has(functionKey(fn)) && clauseTransforms(fn).length > 0)
    .map((fn) => ({ _: "complete", fn }) as const);
  const done = new Set<TransformStep>();
  const emittedFunctions = new Set<string>();
  const emittedLanguages = new Set<string>();
  const emittedTransforms = new Set<string>();
  const ready = (step: TransformStep): boolean => {
    if (done.has(step)) {
      return false;
    }
    switch (step._) {
      case "language":
        return (languages.get(step.name) ?? []).every((name) =>
          functions.every((fn) => nameOf(fn) !== name || emittedFunctions.has(functionKey(fn))),
        );
      case "function": {
        const language = step.fn.definition["language"];
        if (
          typeof language === "string" &&
          languages.has(language) &&
          !emittedLanguages.has(language)
        ) {
          return false;
        }
        return (
          step.staged ||
          clauseTransforms(step.fn).every((id) => !written.has(id) || emittedTransforms.has(id))
        );
      }
      case "transform": {
        if (
          !functionsOf(step.transform, functions).every((fn) =>
            emittedFunctions.has(functionKey(fn)),
          )
        ) {
          return false;
        }
        return (
          !languages.has(step.transform.language) || emittedLanguages.has(step.transform.language)
        );
      }
      case "complete":
        return false;
    }
  };
  const ordered: TransformStep[] = [];
  const emit = (step: TransformStep) => {
    done.add(step);
    ordered.push(step);
    if (step._ === "function") {
      emittedFunctions.add(functionKey(step.fn));
    } else if (step._ === "language") {
      emittedLanguages.add(step.name);
    } else if (step._ === "transform") {
      emittedTransforms.add(transformId(step.transform.type, step.transform.language));
      for (const complete of completes) {
        if (
          !done.has(complete) &&
          emittedFunctions.has(functionKey(complete.fn)) &&
          clauseTransforms(complete.fn).every((id) => !written.has(id) || emittedTransforms.has(id))
        ) {
          done.add(complete);
          ordered.push(complete);
        }
      }
    }
  };
  for (let next = steps.find(ready); next !== undefined; next = steps.find(ready)) {
    emit(next);
  }
  // Anything left (a cycle the staging does not cover) keeps its own order.
  for (const step of steps) {
    if (!done.has(step)) {
      emit(step);
    }
  }
  for (const complete of completes) {
    if (!done.has(complete)) {
      done.add(complete);
      ordered.push(complete);
    }
  }
  return ordered;
};
