import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseNamespace } from "@uncutsql/core";

import type { CreateDatabase, DatabaseOption } from "../codecs/create-database.ts";
import { mysqlCharsetRules } from "./charsets.ts";
import type { CharsetRules } from "./charsets.ts";
import { optionsPair } from "./tables.ts";

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The `CREATE DATABASE` of a namespace, with both `CHARACTER SET` and `COLLATE` when the model
 * has them. A catalog, an identity other than `{ name }` or unsupported options fail with
 * `EncodeError`. `charsets` checks the pair, MySQL's table by default.
 */
export const namespaceStatement = (
  namespace: DatabaseNamespace,
  charsets: CharsetRules = mysqlCharsetRules,
): Effect.Effect<CreateDatabase, EncodeError> =>
  Effect.gen(function* () {
    if (
      !isRecord(namespace) ||
      !isRecord(namespace.identity) ||
      namespace.identity.catalog !== undefined ||
      typeof namespace.name !== "string" ||
      namespace.identity.name !== namespace.name
    ) {
      return yield* refuse(
        "Database model contains a namespace identity unsupported by the subset: no catalog and a name equal to the namespace name",
      );
    }
    const pair = yield* optionsPair(`Database ${namespace.name}`, namespace.options, charsets);
    const options: DatabaseOption[] =
      pair === undefined
        ? []
        : [
            { _tag: "CharacterSet", charset: pair.charset },
            { _tag: "Collate", collation: pair.collation },
          ];
    return {
      _tag: "CreateDatabase" as const,
      ifNotExists: false,
      keyword: "DATABASE" as const,
      name: namespace.name,
      options,
    };
  });
