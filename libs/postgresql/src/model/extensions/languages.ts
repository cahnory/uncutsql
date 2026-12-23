// The procedural language extensions of PostgreSQL 18.7 (ADR 0073 Decisions 15.3 and 15.4). The
// control-file fields come from `pg_available_extension_versions`, which needs no library, and the
// members from the shipped `<name>--1.0.sql`, under the generation rules of DEVELOPMENT.md
// ("Extension catalog"): the `*_inline_handler(internal)` functions are listed (Decision 15.5), as
// `CREATE LANGUAGE … INLINE` resolves them. The native suite compares each entry with a server that
// lists it, and the whole entry where the library loads.
import { volatile } from "./entry.ts";
import type { ExtensionEntry } from "./entry.ts";

const language = (
  name: string,
  comment: string,
  trusted: boolean,
  handler: string,
  validator?: string,
  inline = true,
): ExtensionEntry => ({
  accessMethods: [],
  casts: [],
  comment,
  defaultVersion: "1.0",
  foreignDataWrappers: [],
  functions: [
    volatile(`${handler}_call_handler`, [], "language_handler"),
    ...(validator === undefined ? [] : [volatile(`${validator}_validator`, ["oid"], "void")]),
    ...(inline ? [volatile(`${handler}_inline_handler`, ["internal"], "void")] : []),
  ],
  initialAccess: [],
  languages: [{ name, trusted }],
  name,
  operatorClasses: [],
  operatorFamilies: [],
  operators: [],
  relations: [],
  relocatable: false,
  requires: [],
  schema: "pg_catalog",
  textSearch: [],
  trusted,
  types: [],
});

export const languageExtensions: readonly ExtensionEntry[] = [
  language("plperl", "PL/Perl procedural language", true, "plperl", "plperl"),
  language("plperlu", "PL/PerlU untrusted procedural language", false, "plperlu", "plperlu"),
  language(
    "plpython3u",
    "PL/Python3U untrusted procedural language",
    false,
    "plpython3",
    "plpython3",
  ),
  language("pltcl", "PL/Tcl procedural language", true, "pltcl", undefined, false),
  language("pltclu", "PL/TclU untrusted procedural language", false, "pltclu", undefined, false),
];
