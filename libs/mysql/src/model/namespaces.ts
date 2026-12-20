import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseNamespace, DatabaseSchema } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { CreateDatabase, DatabaseOption } from "../codecs/create-database.ts";
import { mysqlCharsetRules } from "./charsets.ts";
import type { CharsetRules } from "./charsets.ts";
import { optionsPair } from "./tables.ts";

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/**
 * The defensive shape guard of a model's managed namespaces (MYF-03 S3 review turn 10): the array
 * itself, and each entry's record, identity record and name strings — the shapes every managed
 * traversal reads (`commentObjects`, `validateDatabase`, the canonical build's name sort,
 * `namespaceStatement`). A JSON-restored model with a null, primitive or empty-record entry, a
 * null identity or a non-string name fails as an `EncodeError` instead of defecting a collector.
 *
 * Valid leniency is untouched: duplicate and case-colliding names, catalogs, extra own keys,
 * absent optional fields and any options pass — content rules stay with `namespaceStatement` and
 * the canonical build — and the model's own namespace array is never rewritten.
 */
export const checkNamespaceShape = (model: DatabaseSchema): Effect.Effect<void, EncodeError> =>
  Effect.gen(function* () {
    const namespaces: unknown = model.namespaces;
    if (namespaces === undefined) {
      return;
    }
    if (!Array.isArray(namespaces)) {
      return yield* refuse(
        'Database model contains malformed namespaces: "namespaces" is not an array',
      );
    }
    for (const entry of namespaces) {
      if (!isRecord(entry)) {
        return yield* refuse(
          "Database model contains malformed namespaces: a namespace entry is not a record",
        );
      }
      const identity: unknown = entry["identity"];
      if (!isRecord(identity)) {
        return yield* refuse(
          "Database model contains malformed namespaces: a namespace identity is not a record",
        );
      }
      if (typeof identity["name"] !== "string" || typeof entry["name"] !== "string") {
        return yield* refuse(
          "Database model contains malformed namespaces: a namespace name is not a string",
        );
      }
    }
  });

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
