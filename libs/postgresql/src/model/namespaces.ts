import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseNamespace } from "@uncutsql/core";

import type { CreateSchema } from "../codecs/create-schema.ts";
import { predefinedNamespaces, predefinedOption } from "./identity.ts";

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The `CREATE SCHEMA` statement of a namespace, or none for a predefined one. A catalog, an
 * unknown option or a predefined mark on another namespace fails with `EncodeError`.
 */
export const namespaceStatement = (
  namespace: DatabaseNamespace,
): Effect.Effect<readonly CreateSchema[], EncodeError> => {
  const options = isRecord(namespace.options) ? Object.entries(namespace.options) : undefined;
  if (
    !isRecord(namespace.identity) ||
    namespace.identity.catalog !== undefined ||
    namespace.identity.name !== namespace.name ||
    typeof namespace.name !== "string" ||
    options === undefined ||
    options.some(([key, value]) => key !== predefinedOption || value !== true)
  ) {
    return refuse(
      "Database model contains a namespace with a catalog, option or identity unsupported by PostgreSQL",
    );
  }
  const predefined = options.length > 0;
  if (predefined !== predefinedNamespaces.includes(namespace.name)) {
    return refuse(
      predefined
        ? `Namespace ${namespace.name} is marked predefined, but only ${predefinedNamespaces.join(", ")} exists in every database`
        : `Namespace ${namespace.name} exists in every database and must be marked ${predefinedOption}`,
    );
  }
  return Effect.succeed(
    predefined ? [] : [{ _tag: "CreateSchema", ifNotExists: false, name: namespace.name }],
  );
};
