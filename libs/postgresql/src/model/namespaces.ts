import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseNamespace } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { CreateSchema } from "../codecs/create-schema.ts";
import { memberOfKey, ownerOption, predefinedNamespaces, predefinedOption } from "./identity.ts";

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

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
    options.some(
      ([key, value]) =>
        !(key === predefinedOption && value === true) &&
        !(key === ownerOption && typeof value === "string") &&
        !(key === memberOfKey && typeof value === "string"),
    )
  ) {
    return refuse(
      "Database model contains a namespace with a catalog, option or identity unsupported by PostgreSQL",
    );
  }
  const predefined = options.some(([key]) => key === predefinedOption);
  const owner = options.find(([key]) => key === ownerOption)?.[1] as string | undefined;
  if (predefined !== predefinedNamespaces.includes(namespace.name)) {
    return refuse(
      predefined
        ? `Namespace ${namespace.name} is marked predefined, but only ${predefinedNamespaces.join(", ")} exists in every database`
        : `Namespace ${namespace.name} exists in every database and must be marked ${predefinedOption}`,
    );
  }
  return Effect.succeed(
    predefined
      ? []
      : [
          {
            _tag: "CreateSchema",
            ...(owner === undefined ? {} : { authorization: owner }),
            ifNotExists: false,
            name: namespace.name,
          },
        ],
  );
};
