import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseNamespace } from "@uncutsql/core";

import type { CreateSchema } from "../codecs/create-schema.ts";
import { defaultNamespace, predefinedOption } from "./identity.ts";
import { foldKey } from "./names.ts";

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The `CREATE SCHEMA` statement of a namespace, or none for `main`. A catalog, an identity that
 * is not the folded name, an unknown option, or a predefined mark on another namespace (or none
 * on `main`) fails with `EncodeError`.
 */
export const namespaceStatement = (
  namespace: DatabaseNamespace,
): Effect.Effect<readonly CreateSchema[], EncodeError> => {
  const options = isRecord(namespace?.options) ? Object.entries(namespace.options) : undefined;
  if (
    !isRecord(namespace?.identity) ||
    namespace.identity.catalog !== undefined ||
    typeof namespace.name !== "string" ||
    namespace.identity.name !== foldKey(namespace.name) ||
    options === undefined ||
    options.some(([key, value]) => key !== predefinedOption || value !== true)
  ) {
    return refuse(
      "Database model contains a namespace with a catalog, option or identity unsupported by DuckDB: no catalog, no option but duckdb:predefined, and the folded name as identity",
    );
  }
  const predefined = options.length > 0;
  if (predefined !== (namespace.identity.name === defaultNamespace)) {
    return refuse(
      predefined
        ? `Namespace ${namespace.name} is marked ${predefinedOption}, but only ${defaultNamespace} is predefined`
        : `Namespace ${namespace.name} exists in every database and must be marked ${predefinedOption}`,
    );
  }
  return Effect.succeed(
    predefined ? [] : [{ _tag: "CreateSchema", ifNotExists: false, name: namespace.name }],
  );
};
