import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import { decodeDatabaseSchema } from "@uncutsql/core";
import type { SemanticColumnType } from "@uncutsql/core";

import { toDatabaseSchema } from "../src/database.ts";
import { schema } from "../src/schema.ts";
import { resolveColumnType } from "../src/semantic-column-type.ts";

const known = <T>(value: T) => ({ status: "known", value }) as const;
const unknown = { status: "unknown" } as const;
const integer = {
  kind: "integer",
  maximum: "9223372036854775807",
  minimum: "-9223372036854775808",
  precision: { digits: 64, radix: 2 },
} as const;
const nonFinite = ["Infinity", "-Infinity"] as const;
const real = { kind: "real", nonFinite, precision: { digits: 53, radix: 2 } } as const;
const text = { kind: "text" } as const;
const binary = { kind: "binary" } as const;
const all = [integer, real, text, binary];
const nonNumeric = { class: "sqlite:non-numeric", kind: "text" } as const;
const numeric = [integer, real, nonNumeric, binary];

const types = {
  absent: {
    declared: known(null),
    enforcement: known("unconstrained"),
    possibleValues: known(all),
  },
  blob: {
    declared: known(binary),
    enforcement: known("unconstrained"),
    possibleValues: known(all),
  },
  integer: {
    declared: known(integer),
    enforcement: known("advisory"),
    possibleValues: known(numeric),
  },
  numeric: {
    declared: known({ kind: "real", nonFinite }),
    enforcement: known("advisory"),
    possibleValues: known(numeric),
  },
  real: {
    declared: known(real),
    enforcement: known("advisory"),
    possibleValues: known([real, nonNumeric, binary]),
  },
  strictBlob: {
    declared: known(binary),
    enforcement: known("enforced"),
    possibleValues: known([binary]),
  },
  strictInteger: {
    declared: known(integer),
    enforcement: known("enforced"),
    possibleValues: known([integer]),
  },
  strictReal: {
    declared: known(real),
    enforcement: known("enforced"),
    possibleValues: known([real]),
  },
  strictText: {
    declared: known(text),
    enforcement: known("enforced"),
    possibleValues: known([text]),
  },
  text: {
    declared: known(text),
    enforcement: known("advisory"),
    possibleValues: known([text, binary]),
  },
  varchar2: {
    declared: known({ ...text, maxLength: 2 }),
    enforcement: known("advisory"),
    possibleValues: known([text, binary]),
  },
} satisfies Record<string, SemanticColumnType>;

const inputs = ["'000123'", "42", "1.5", "'word'", "x'01'"] as const;
const outcomes = {
  noCoercion: ["text", "integer", "real", "text", "blob"],
  numeric: ["integer", "integer", "real", "text", "blob"],
  real: ["real", "real", "real", "text", "blob"],
  strictBlob: ["rejected", "rejected", "rejected", "rejected", "blob"],
  strictInteger: ["integer", "integer", "rejected", "rejected", "rejected"],
  strictReal: ["real", "real", "real", "rejected", "rejected"],
  strictText: ["text", "text", "text", "text", "rejected"],
  text: ["text", "text", "text", "text", "blob"],
} as const;

const resolveSchemas = (sql: string) => {
  const statements = Effect.runSync(schema.decode(sql));
  const parsed = Effect.runSync(toDatabaseSchema(statements));
  const restored = Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(parsed))));
  return [parsed, restored].map(({ tables: [table] }) =>
    resolveColumnType(table!.columns[1]!, table!.options),
  );
};

for (const [declaration, options, type, outcome] of [
  ["", "", "absent", "noCoercion"],
  ["GENERATED ALWAYS", "", "absent", "noCoercion"],
  ['""', "", "numeric", "numeric"],
  ["TiNyInT(2)", "", "integer", "numeric"],
  ["CHARINT", "", "integer", "numeric"],
  ["BLOBINT", "", "integer", "numeric"],
  ["FLOATING POINT", "", "integer", "numeric"],
  ["BLOBTEXT", "", "text", "text"],
  ["REALCLOB", "", "text", "text"],
  ["VARCHAR(2)", "", "varchar2", "text"],
  ["DOUBLEBLOB", "", "blob", "noCoercion"],
  ["BLOB REAL", "", "blob", "noCoercion"],
  ["BLOB", "", "blob", "noCoercion"],
  ["DOUBLE PRECISION", "", "real", "real"],
  ["FLOAT(2)", "", "real", "real"],
  ["DECIMAL(10, 2)", "", "numeric", "numeric"],
  ["BOOLEAN", "", "numeric", "numeric"],
  ["CUSTOM", "", "numeric", "numeric"],
  ["ınt", "", "numeric", "numeric"],
  ["ANY", "", "numeric", "numeric"],
  ["CUSTOM /* INT */ TYPE", "", "integer", "numeric"],
  ["CUSTOM(1 /* INT */)", "", "integer", "numeric"],
  ["TEXT /* INT */", "", "text", "text"],
  ['"CUSTOM" TEXT', "", "numeric", "numeric"],
  ['"TEXT" /* INT */ (2)', "", "varchar2", "text"],
  ["[TEXT] INT", "", "text", "text"],
  ['"CUSTOM""TEXT" BLOB', "", "text", "text"],
  ["iNt", " STRICT", "strictInteger", "strictInteger"],
  ["'INTEGER'", " STRICT", "strictInteger", "strictInteger"],
  ['"rEaL"', " STRICT", "strictReal", "strictReal"],
  ["[TEXT]", " WITHOUT ROWID, STRICT", "strictText", "strictText"],
  ["`BLOB`", " STRICT", "strictBlob", "strictBlob"],
  ["TEXT GENERATED ALWAYS", " STRICT", "strictText", "strictText"],
  ["aNy", " STRICT", "absent", "noCoercion"],
  ["[ANY]", " STRICT", "absent", "noCoercion"],
] as const) {
  const sql = `CREATE TABLE t (id INT PRIMARY KEY, value ${declaration})${options}`;
  test(sql, () => {
    const expected = types[type];
    assert.deepEqual(resolveSchemas(sql), [expected, expected]);

    using database = new DatabaseSync(":memory:");
    database.exec(sql);
    const seen = new Set<string>();
    for (const [index, input] of inputs.entries()) {
      const expectedStorage = outcomes[outcome][index];
      const insert = `INSERT INTO t VALUES (1, ${input})`;
      if (expectedStorage === "rejected") {
        assert.throws(() => database.exec(insert), { errcode: 3091 });
      } else {
        database.exec(insert);
        const { storage } = database.prepare("SELECT typeof(value) AS storage FROM t").get()!;
        assert.equal(storage, expectedStorage, input);
        seen.add(storage === "blob" ? "binary" : String(storage));
        database.exec("DELETE FROM t");
      }
    }
    assert.deepEqual(seen, new Set(expected.possibleValues.value.map(({ kind }) => kind)));
    database.exec("INSERT INTO t VALUES (1, NULL)");
    assert.equal(database.prepare("SELECT typeof(value) AS storage FROM t").get()!.storage, "null");
  });
}

for (const declaration of ["", "CUSTOM", "VARCHAR(2)", '"INT"(2)', '"INT" TEXT', "ınt"]) {
  const sql = `CREATE TABLE t (id INT PRIMARY KEY, value ${declaration}) STRICT`;
  test(`unresolved storage for rejected DDL ${sql}`, () => {
    const expected = {
      declared: declaration === "" ? known(null) : unknown,
      enforcement: unknown,
      possibleValues: unknown,
    };
    assert.deepEqual(resolveSchemas(sql), [expected, expected]);

    using database = new DatabaseSync(":memory:");
    assert.throws(() => database.exec(sql), /(?:missing|unknown) datatype/);
  });
}

for (const [declaration, maxLength] of [
  ["VARCHAR(10)", 10],
  ["CHARACTER(20)", 20],
  ["NVARCHAR(255)", 255],
  ["VARCHAR ( +7 , 2 )", 7],
  ["TEXT", undefined],
  ["VARCHAR", undefined],
  ["VARCHAR(0)", undefined],
  ["VARCHAR(-1)", undefined],
  ["VARCHAR(0x10)", undefined],
  ["VARCHAR(1.5)", undefined],
  ["VARCHAR(9007199254740993)", undefined],
] as const) {
  test(`declared text length of ${declaration}`, () => {
    const [parsed, restored] = resolveSchemas(
      `CREATE TABLE t (id INT PRIMARY KEY, value ${declaration})`,
    );
    const declared = maxLength === undefined ? text : { ...text, maxLength };
    assert.deepEqual(parsed, { ...types.text, declared: known(declared) });
    assert.deepEqual(restored, parsed);
  });
}

test("NUMERIC dimensions grant a declared real no precision", () => {
  const [parsed] = resolveSchemas("CREATE TABLE t (id INT PRIMARY KEY, value NUMERIC(10, 2))");
  assert.deepEqual(parsed, types.numeric);
});

test("SQLite accepts both signed 64-bit endpoints and REAL infinities", () => {
  const sql = "CREATE TABLE t (id INT PRIMARY KEY, value INTEGER, approximate REAL) STRICT";
  assert.deepEqual(resolveSchemas(sql), [types.strictInteger, types.strictInteger]);
  using database = new DatabaseSync(":memory:");
  database.exec(sql);
  database.exec(
    `INSERT INTO t VALUES (1, ${integer.minimum}, -1e999), (2, ${integer.maximum}, 1e999)`,
  );
  const select = database.prepare(
    "SELECT CAST(value AS TEXT) AS exact, approximate FROM t ORDER BY id",
  );
  assert.deepEqual(
    select.all().map(({ approximate, exact }) => [exact, approximate]),
    [
      [integer.minimum, -Infinity],
      [integer.maximum, Infinity],
    ],
  );
  assert.throws(() => database.exec("INSERT INTO t VALUES (3, 9223372036854775808, 0)"), {
    errcode: 3091,
  });
});
