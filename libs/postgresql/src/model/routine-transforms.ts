import type { DatabaseFunction, DatabaseTransform, SchemaValue } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

/*
 * What a routine and a transform share (ADR 0073 Decisions 6.4 and 6.7). A routine's
 * `TRANSFORM FOR TYPE` is stored, only when the clause is present, under `postgresql:transforms` as
 * the resolved types in the written order: the type values of the model, an array type or a domain
 * over an array replaced by its element type.
 */

const routineTransformsKey = "postgresql:transforms";

/** The key of the transform for `type` and `language`, the one the core model compares by. */
export const transformId = (type: unknown, language: string): string =>
  JSON.stringify([type, language]);

/** The text of a type value, as `format_type` writes it for a type on the search path. */
export const typeText = (type: unknown): string => {
  if (!isRecord(type) || typeof type["name"] !== "string") {
    return "?";
  }
  const schema = typeof type["schema"] === "string" ? type["schema"] : undefined;
  return `${schema === undefined || schema === "public" ? "" : `${schema}.`}${type["name"]}${
    type["dimensions"] === undefined ? "" : "[]"
  }`;
};

/** `transform for type t language l`, as messages say it. */
export const transformText = (transform: Pick<DatabaseTransform, "language" | "type">): string =>
  `transform for ${typeText(transform.type)} language ${transform.language}`;

/** The resolved types of the routine's `TRANSFORM FOR TYPE`, in the written order. */
const routineTransformTypes = (fn: DatabaseFunction): readonly SchemaValue[] => {
  const written = fn.definition[routineTransformsKey];
  return Array.isArray(written) ? written : [];
};

/** The routines that depend on `transform`: in its language, with its type listed. */
export const transformUsers = (
  functions: Iterable<DatabaseFunction>,
  transform: Pick<DatabaseTransform, "language" | "type">,
): readonly DatabaseFunction[] =>
  [...functions].filter(
    (fn) =>
      fn.definition["language"] === transform.language &&
      routineTransformTypes(fn).some(
        (type) =>
          transformId(type, transform.language) === transformId(transform.type, transform.language),
      ),
  );
