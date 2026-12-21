// Languages in a migration (ADR 0073 Decisions 2.5 and 6.1). A language is written after the
// functions it names and before the routines written in it; it is dropped after those routines
// and before the functions it names. PostgreSQL 18 changes a language in place: `CREATE OR REPLACE`
// updates its handler, inline handler, validator and trusted flag (`CreateProceduralLanguage`), and
// `ALTER LANGUAGE … OWNER TO` its owner.

import { schemaValueEqual } from "@uncutsql/core";
import type { DatabaseLanguage, MigrationProcedure } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { CreateLanguage } from "../codecs/language.ts";
import type { Statement } from "../codecs/schema.ts";
import { ownerOption } from "../model/identity.ts";
import type { MigrationOperation } from "./plan.ts";

/** The definition without the owner, which `ALTER LANGUAGE` changes: what `CREATE OR REPLACE` writes. */
const rebuilt = (language: DatabaseLanguage) => {
  const { [ownerOption]: _owner, ...rest } = isRecord(language.definition)
    ? language.definition
    : {};
  return rest;
};

const ownerOf = (language: DatabaseLanguage): string | undefined => {
  const owner = isRecord(language.definition) ? language.definition[ownerOption] : undefined;
  return typeof owner === "string" ? owner : undefined;
};

/**
 * The operations of the languages: `writes` by name, in the order they are written (create or
 * replace, then owner), and `drops` by name.
 */
export const languageOperations = ({
  procedures,
  statements,
}: {
  readonly procedures: readonly MigrationProcedure[];
  /** The statements of the after model, with the languages' in order. */
  readonly statements: readonly Statement[];
}): {
  readonly drops: ReadonlyMap<string, MigrationOperation>;
  readonly writes: ReadonlyMap<string, readonly MigrationOperation[]>;
} => {
  const drops = new Map<string, MigrationOperation>();
  const writes = new Map<string, MigrationOperation[]>();
  const creation = (name: string, replace: boolean): MigrationOperation[] => {
    const created = statements.find(
      (statement): statement is CreateLanguage =>
        statement._tag === "CreateLanguage" && statement.name === name,
    );
    return created === undefined
      ? []
      : [
          {
            _tag: "CreateLanguage",
            definition: replace ? { ...created, orReplace: true } : created,
          },
        ];
  };
  const owner = (name: string): MigrationOperation[] =>
    statements.flatMap((statement): MigrationOperation[] =>
      statement._tag === "AlterLanguageOwner" && statement.name === name
        ? [{ _tag: "AlterLanguage", statement }]
        : [],
    );
  for (const procedure of procedures) {
    if (procedure._tag === "CreateLanguage") {
      const { name } = procedure.language;
      writes.set(name, [...creation(name, false), ...owner(name)]);
    } else if (procedure._tag === "DropLanguage") {
      drops.set(procedure.language.name, {
        _tag: "DropLanguage",
        name: procedure.language.name,
      });
    } else if (procedure._tag === "AlterLanguage") {
      const { after, before } = procedure;
      const operations: MigrationOperation[] = [];
      if (!schemaValueEqual(rebuilt(before) as never, rebuilt(after) as never)) {
        operations.push(...creation(after.name, true));
      }
      if (ownerOf(before) !== ownerOf(after)) {
        operations.push({
          _tag: "AlterLanguage",
          statement: {
            _tag: "AlterLanguageOwner",
            name: after.name,
            role: ownerOf(after) ?? "CURRENT_USER",
          },
        });
      }
      if (operations.length) {
        writes.set(after.name, operations);
      }
    }
  }
  return { drops, writes };
};
