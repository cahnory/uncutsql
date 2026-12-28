// `dbstat`, the storage statistics of one database.
import type { ModuleArgument } from "../codecs/create-virtual-table.ts";
import { foldIdentifier } from "../schema-identity.ts";
import { argumentsOf, argumentText, dequoted, passed, refuse, writtenName } from "./shared.ts";
import type { KnownModule, ModuleRefusal } from "./shared.ts";

export interface DbstatDefinition {
  /** The arguments after the schema, which SQLite accepts and ignores. */
  readonly arguments?: readonly ModuleArgument[];
  /** Absent for `main`. */
  readonly schema?: string;
}

const columns = [
  ["name", "TEXT"],
  ["path", "TEXT"],
  ["pageno", "INTEGER"],
  ["pagetype", "TEXT"],
  ["ncell", "INTEGER"],
  ["payload", "INTEGER"],
  ["unused", "INTEGER"],
  ["mx_payload", "INTEGER"],
  ["pgoffset", "INTEGER"],
  ["pgsize", "INTEGER"],
] as const;

export const dbstat: KnownModule<DbstatDefinition> = {
  columns: () => [
    ...columns.map(([name, type]) => ({ name, type })),
    { hidden: true, name: "schema", type: "TEXT" },
    { hidden: true, name: "aggregate", type: "BOOLEAN" },
  ],
  read: (args, { attached }): DbstatDefinition | ModuleRefusal => {
    const [first, ...rest] = passed(args);
    if (first === undefined) {
      return {};
    }
    const text = argumentText(first);
    const schema = foldIdentifier(dequoted(text));
    if (!attached(schema)) {
      return refuse(`no such database: ${text}`);
    }
    return {
      ...(rest.length ? { arguments: rest } : {}),
      ...(schema === "main" ? {} : { schema }),
    };
  },
  readOnly: true,
  readsAnyTable: () => true,
  rowid: true,
  write: ({ arguments: rest, schema }) => [
    // The extra arguments keep their position only after a schema.
    ...(schema === undefined && !rest ? [] : argumentsOf([writtenName(schema ?? "main")])),
    ...(rest ?? []),
  ],
};
