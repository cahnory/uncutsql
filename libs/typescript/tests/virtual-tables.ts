// One schema with virtual tables for the generators' tests: a full-text table, an R*Tree and a
// read-only `dbstat` table. The contract is written out, since neither this package nor a generator
// depends on a dialect; the tests of @uncutsql/query hold it to the replay of `virtualTablesSql`.
import type { SemanticValueDomain } from "@uncutsql/core";

import type {
  TypeScriptApplicationSchema,
  TypeScriptColumn,
  TypeScriptHiddenColumn,
  TypeScriptNonNullValueType,
  TypeScriptTable,
  TypeScriptValueType,
} from "../src/schema.ts";

export const virtualTablesSql = `
CREATE VIRTUAL TABLE docs USING fts5(title, body);
CREATE VIRTUAL TABLE boxes USING rtree(id, min_x, max_x, +label);
CREATE VIRTUAL TABLE stats USING dbstat;
`;

const nonFinite = ["Infinity", "-Infinity"] as const;
const nullAtom = { kind: "null" } as const;
const string = { kind: "primitive", name: "string" } as const;
const number = { kind: "primitive", name: "number" } as const;
const float = { kind: "primitive", name: "number", nonFinite } as const;
const any: TypeScriptValueType = {
  kind: "union",
  members: [{ kind: "binary", name: "Uint8Array" }, float, string, nullAtom],
};
const nullable = (value: typeof float | typeof number | typeof string): TypeScriptValueType => ({
  kind: "union",
  members: [value, nullAtom],
});

const integer: SemanticValueDomain = {
  kind: "integer",
  maximum: "9223372036854775807",
  minimum: "-9223372036854775808",
  precision: { digits: 64, radix: 2 },
};
const real = (digits: number): SemanticValueDomain => ({
  kind: "real",
  nonFinite,
  precision: { digits, radix: 2 },
});
const text: SemanticValueDomain = { kind: "text" };

const columnOf = (table: string, key: string, declared: SemanticValueDomain | null) => ({
  database: { declared: { status: "known", value: declared } as const },
  identity: { key, table: { catalog: "main", name: table } },
  propertyName: key,
});

const written = (
  table: string,
  key: string,
  declared: SemanticValueDomain | null,
  value: TypeScriptValueType,
  omission: "allowed" | "required" = "allowed",
  select = value,
): TypeScriptColumn => ({
  ...columnOf(table, key, declared),
  insert: { allowed: true, omission, value },
  select,
  update: { allowed: true, omission: "allowed", value },
});

const readOnly = (
  key: string,
  declared: SemanticValueDomain,
  value: typeof float | typeof number | typeof string,
): TypeScriptColumn => ({
  ...columnOf("stats", key, declared),
  insert: { allowed: false },
  select: nullable(value),
  update: { allowed: false },
});

const hidden = (
  table: string,
  key: string,
  declared: SemanticValueDomain,
  select?: TypeScriptValueType,
): TypeScriptHiddenColumn => ({
  ...columnOf(table, key, declared),
  ...(select === undefined ? {} : { select }),
});

const tableOf = (
  name: string,
  key: string,
  columns: readonly TypeScriptColumn[],
  hiddenColumns: readonly TypeScriptHiddenColumn[] = [],
): TypeScriptTable => ({
  columns,
  foreignKeys: [],
  ...(hiddenColumns.length ? { hiddenColumns } : {}),
  identity: { catalog: "main", name },
  keys: [{ columns: [key], kind: "primary" }],
  kind: "virtualTable",
  propertyName: name,
  status: "mapped",
});

const boxesId = '["column",null,"main",null,"boxes","id"]';
const id: TypeScriptNonNullValueType = { id: boxesId, kind: "named" };

export const virtualTablesSchema: TypeScriptApplicationSchema = {
  brand: { kind: "string", name: "~uncutsql/brand" },
  contract: { id: "@uncutsql/typescript", version: 5 },
  diagnostics: [],
  dialect: "sqlite",
  namedTypes: [
    { id: boxesId, name: "boxesId", value: { base: number, identity: boxesId, kind: "brand" } },
  ],
  relations: [
    tableOf(
      "docs",
      "rowid",
      [written("docs", "title", null, any), written("docs", "body", null, any)],
      [
        hidden("docs", "rowid", integer, number),
        hidden("docs", "docs", { kind: "opaque" }),
        hidden("docs", "rank", real(53), nullable(float)),
      ],
    ),
    tableOf("boxes", "id", [
      written(
        "boxes",
        "id",
        integer,
        { kind: "limited", limits: { integer: true }, value: id },
        "allowed",
        id,
      ),
      written("boxes", "min_x", real(24), float, "required"),
      written("boxes", "max_x", real(24), float, "required"),
      written("boxes", "label", null, any),
    ]),
    tableOf(
      "stats",
      "rowid",
      [
        readOnly("name", text, string),
        readOnly("path", text, string),
        readOnly("pageno", integer, number),
        readOnly("pagetype", text, string),
        readOnly("ncell", integer, number),
        readOnly("payload", integer, number),
        readOnly("unused", integer, number),
        readOnly("mx_payload", integer, number),
        readOnly("pgoffset", integer, number),
        readOnly("pgsize", integer, number),
      ],
      [
        hidden("stats", "rowid", integer, number),
        hidden("stats", "schema", text, nullable(string)),
        hidden("stats", "aggregate", { kind: "real", nonFinite }, nullable(float)),
      ],
    ),
  ],
};
