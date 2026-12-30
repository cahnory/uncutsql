// The native differential of ADR 0065 Decision 6: for each pair of types and each boundary value,
// the guard predicates against what the strict `MODIFY` of the pinned server does with the value.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type { Connection, RowDataPacket } from "mysql2/promise";

import type { TypeNameKey } from "../../src/codecs/type-name.ts";
import { familyGrammar } from "../../src/grammar.ts";
import {
  fallbackPath,
  guardPredicates,
  typeChange,
  typeConversion,
} from "../../src/migration/type-change.ts";
import { typeOf } from "../../src/model/data-flow-domains.ts";
import { migrationScript, modelOf, scriptStatements } from "./migrations.ts";
import type { NativeServer } from "./server.ts";

const integers = [
  "TINYINT",
  "TINYINT UNSIGNED",
  "SMALLINT",
  "MEDIUMINT",
  "MEDIUMINT UNSIGNED",
  "INT",
  "INT UNSIGNED",
  "BIGINT",
  "BIGINT UNSIGNED",
];
const decimals = [
  "DECIMAL(5, 2)",
  "DECIMAL(5, 0)",
  "DECIMAL(3, 3)",
  "DECIMAL(20, 0)",
  "DECIMAL(22, 1)",
  "DECIMAL(65, 30)",
  "DECIMAL(65, 0)",
];
const floats = ["FLOAT", "DOUBLE"];
const numbers = ["BOOLEAN", ...integers, ...decimals, ...floats];

const integerValues = [
  0n,
  1n,
  -1n,
  127n,
  128n,
  -128n,
  -129n,
  255n,
  256n,
  32_767n,
  32_768n,
  65_536n,
  99_999n,
  100_000n,
  8_388_607n,
  8_388_608n,
  16_777_215n,
  16_777_216n,
  16_777_217n,
  2_147_483_647n,
  2_147_483_648n,
  -2_147_483_648n,
  4_294_967_295n,
  4_294_967_296n,
  9_007_199_254_740_992n,
  9_007_199_254_740_993n,
  1_152_921_504_606_846_976n,
  9_223_372_036_854_775_807n,
  -9_223_372_036_854_775_808n,
  18_446_744_073_709_551_615n,
].map(String);
const decimalValues = [
  "0",
  "0.1",
  "0.5",
  "-0.4",
  "-0.5",
  "0.999",
  "9.995",
  "99.994",
  "99.995",
  "127.4",
  "127.5",
  "-128.4",
  "-128.5",
  "255.5",
  "999.99",
  "99999.4",
  "99999.5",
  "9007199254740993",
  "9223372036854775807.4",
  "9223372036854775807.5",
  "-9223372036854775808.4",
  "-9223372036854775808.5",
  "18446744073709551615",
  "18446744073709551615.4",
  "99999999999999999999999999999999999.999999999999999999999999999999",
  "340282346638528859811704183484516925440",
  "340282356779733661637539395458142568448",
  "0.000000000000000000000000000001",
  "16777217",
  "1234567.8901234567",
];
const floatValues = [
  "0e0",
  "-0e0",
  "1e0",
  "-1e0",
  "0.5e0",
  "1.5e0",
  "2.5e0",
  "-0.4e0",
  "-0.5e0",
  "-0.5000001e0",
  "0.1e0",
  "1.005e0",
  "99.995e0",
  "99.99499e0",
  "127.4e0",
  "127.5e0",
  "-128.5e0",
  "-128.6e0",
  "255.5e0",
  "32767.5e0",
  "99999.5e0",
  "8388607.5e0",
  "16777216e0",
  "16777217e0",
  "2147483647.5e0",
  "-2147483648.5e0",
  "4294967295.5e0",
  "9223371487098961920e0",
  "9223372036854773760e0",
  "9223372036854774784e0",
  "9223372036854775808e0",
  "-9223372036854774784e0",
  "-9223372036854775808e0",
  "1e19",
  "1e35",
  "1e38",
  "3.4028234663852886e38",
  "1e39",
  "1e300",
  "1e-40",
  "1e-46",
  "-1e-50",
];

/** The text that holds every digit of a stored value; a FLOAT is read through DOUBLE. */
const read = (type: string) =>
  floats.includes(type)
    ? "SELECT CAST(CAST(c AS DOUBLE) AS CHAR) AS v FROM t"
    : "SELECT CAST(c AS CHAR) AS v FROM t";

const columnOf = (type: string) => modelOf(`CREATE TABLE t (c ${type})`).tables[0]!.columns[0]!;

const encode = (name: string, expression: Parameters<typeof familyGrammar.expression.encode>[0]) =>
  Effect.runSync(
    familyGrammar.tableElement.encode({ _tag: "Check", constraint: name, expression }),
  );

const errnoOf = async (client: Connection, sql: string): Promise<number | undefined> => {
  try {
    await client.query(sql);
    return undefined;
  } catch (error) {
    return (error as { errno: number }).errno;
  }
};

const valueOf = async (client: Connection, sql: string): Promise<string> => {
  const [rows] = await client.query<RowDataPacket[]>(sql);
  return String(rows[0]!["v"]);
};

/** Whether the server stored another integer than the one a floating value stands for. */
const invented = (source: string, stored: string) => {
  const value = Number(source);
  return Math.abs(value) >= 2 ** 53 && BigInt(value) !== BigInt(stored);
};

interface Failure {
  readonly case: string;
  readonly found: unknown;
}

const encodedGuards = (conversion: Parameters<typeof guardPredicates>[0]) =>
  guardPredicates(conversion, { failure: true, loss: true }).map((expression) =>
    encode("__uncutsql_guard_1", expression),
  );

/** Which of the guards the rows of `t` pass. */
const passing = async (
  client: Connection,
  guards: readonly string[],
  label: string,
  failures: Failure[],
) => {
  const passed: boolean[] = [];
  for (const guard of guards) {
    const errno = await errnoOf(client, `ALTER TABLE t ADD ${guard}`);
    if (errno !== undefined && errno !== 3819) {
      failures.push({ case: `${label}: guard`, found: errno });
    }
    passed.push(errno === undefined);
    if (errno === undefined) {
      await client.query("ALTER TABLE t DROP CHECK __uncutsql_guard_1");
    }
  }
  return passed;
};

/** Whether the guards of a conversion pass exactly what the server converts and keeps. */
const agrees = (
  conversion: Parameters<typeof guardPredicates>[0],
  found: {
    readonly convertible: boolean;
    readonly kept: boolean;
    readonly passed: readonly boolean[];
  },
) => {
  const { convertible, kept, passed } = found;
  const expected = [
    ...(conversion.convertible ? [convertible] : []),
    ...(conversion.kept ? [!convertible || kept] : []),
  ];
  return (
    (conversion.convertible !== undefined || convertible) &&
    (conversion.kept !== undefined || !convertible || kept) &&
    JSON.stringify(passed) === JSON.stringify(expected)
  );
};

const checkPair = async (
  client: Connection,
  from: string,
  to: string,
  values: readonly string[],
  failures: Failure[],
) => {
  const conversion = typeConversion({
    after: { column: columnOf(to) },
    before: { column: columnOf(from) },
  });
  assert.ok(typeof conversion === "object", `${from} → ${to} has no conversion`);
  const guards = encodedGuards(conversion);
  for (const value of values) {
    await client.query("DROP TABLE IF EXISTS t");
    await client.query(`CREATE TABLE t (c ${from})`);
    // A value out of the source type's range is not a stored value.
    if ((await errnoOf(client, `INSERT INTO t VALUES (${value})`)) !== undefined) {
      continue;
    }
    const source = await valueOf(client, read(from));
    const passed = await passing(client, guards, `${from} ${value} → ${to}`, failures);
    const refused = (await errnoOf(client, `ALTER TABLE t MODIFY c ${to}`)) !== undefined;
    let convertible = !refused;
    let kept = false;
    if (!refused) {
      const stored = await valueOf(client, read(to));
      if (
        source !== "null" &&
        floats.includes(from) &&
        !floats.includes(to) &&
        !decimals.includes(to)
      ) {
        convertible = !invented(source, stored);
      }
      if (source === "null") {
        kept = true;
      } else if (integers.includes(from) || from === "BOOLEAN") {
        // An integer source is compared exactly: converting back is limited to the signed range.
        kept = floats.includes(to)
          ? BigInt(Number(stored)) === BigInt(source)
          : stored.replace(/\.0+$/, "") === source;
      } else {
        kept =
          (await errnoOf(client, `ALTER TABLE t MODIFY c ${from}`)) === undefined &&
          (await valueOf(client, read(from))) === source;
      }
    }
    if (!agrees(conversion, { convertible, kept, passed })) {
      failures.push({
        case: `${from} ${value} → ${to}`,
        found: { convertible, kept, passed, source },
      });
    }
  }
};

// ---------------------------------------------------------------------------
// Text types.

const repeated = (text: string, times: number) => `REPEAT('${text}', ${times})`;

const textValues = [
  "''",
  "' '",
  "'a'",
  "'abc'",
  "'abc '",
  "'abc   '",
  "'abcd'",
  "'ab d'",
  "'ab\t'",
  "'abc\t'",
  "'ab \t'",
  "'abc\n'",
  "'abc\r '",
  "CONCAT('abc', CHAR(11, 12 USING utf8mb4))",
  "'abc '",
  "'é'",
  "'ééé'",
  "'éééé '",
  "'€Š’'",
  "'ǅ'",
  "'日本語'",
  "'￿'",
  "'😀'",
  "'ab😀 '",
  "CHAR(0 USING utf8mb4)",
  repeated("a", 255),
  `CONCAT(${repeated("a", 255)}, '  ')`,
  repeated("a", 256),
  repeated("é", 127),
  repeated("é", 128),
  repeated("é", 255),
  repeated("€", 85),
  repeated("€", 86),
  repeated(" ", 300),
  repeated("a", 300),
  "NULL",
];

/** Values on both sides of the limit of `TEXT`, for the longer source types. */
const longValues = [
  repeated("a", 65_535),
  repeated("a", 65_536),
  `CONCAT(${repeated("a", 65_535)}, ' ')`,
  repeated("é", 32_768),
  repeated("€", 21_846),
];

const textShapes = [
  "CHAR(3)",
  "CHAR(255)",
  "VARCHAR(3)",
  "VARCHAR(255)",
  "VARCHAR(300)",
  "TINYTEXT",
  "TEXT",
  "MEDIUMTEXT",
  "LONGTEXT",
];

const isVarchar = (type: string) => type.startsWith("VARCHAR");
const isText = (type: string) => type.endsWith("TEXT");

/** A text column as the files declare it, on a table of the charset the server really has. */
interface TextColumn {
  readonly charset?: string;
  readonly physical?: string;
  readonly type: string;
}

const declared = ({ charset, type }: TextColumn) =>
  charset === undefined ? type : `${type} CHARACTER SET ${charset}`;

const described = (column: TextColumn) =>
  column.physical === undefined ? declared(column) : `${column.type} (${column.physical} table)`;

const textRead = "SELECT CAST(c AS CHAR) AS v FROM t";

const trimmed = (text: string) => text.replace(/ +$/, "");

/**
 * Whether the guard must pass a value the server converted to `stored`. It passes one that keeps
 * everything but trailing spaces, and under Precision m only one that keeps every character.
 */
const passes = (strict: boolean, source: string, stored: string) =>
  strict ? stored === source : trimmed(stored) === trimmed(source);

/**
 * Whether `stored` is `source` without some trailing whitespace: the strict `MODIFY` cuts excess
 * tabs and line breaks as it cuts spaces.
 */
const cutWhitespace = (source: string, stored: string) =>
  source.startsWith(stored) && /^\s*$/.test(source.slice(stored.length));

const checkTextPair = async (
  client: Connection,
  from: TextColumn,
  to: TextColumn,
  values: readonly string[],
  failures: Failure[],
) => {
  const conversion = typeConversion({
    after: { column: columnOf(declared(to)) },
    before: { column: columnOf(declared(from)) },
  });
  if (conversion === undefined) {
    return;
  }
  const pair = `${described(from)} → ${declared(to)}`;
  assert.ok(conversion !== "unsupported", `${pair} is unsupported`);
  const guards = encodedGuards(conversion);
  // Precision m: the guard may refuse excess trailing spaces that the server cuts.
  const strict =
    (isVarchar(from.type) && isVarchar(to.type)) || (isText(from.type) && isText(to.type));
  const options = from.physical === undefined ? "" : ` CHARACTER SET ${from.physical}`;
  for (const value of values) {
    await client.query("DROP TABLE IF EXISTS t");
    await client.query(`CREATE TABLE t (c ${declared(from)})${options}`);
    if ((await errnoOf(client, `INSERT INTO t VALUES (${value})`)) !== undefined) {
      continue;
    }
    const source = await valueOf(client, textRead);
    const label = `${pair}: ${value}`;
    const passed = await passing(client, guards, label, failures);
    const refused = (await errnoOf(client, `ALTER TABLE t MODIFY c ${declared(to)}`)) !== undefined;
    const stored = refused ? "" : await valueOf(client, textRead);
    const kept = !refused && stored === source;
    if (!refused && !kept && !cutWhitespace(source, stored)) {
      failures.push({ case: label, found: "the server changed more than trailing whitespace" });
    }
    const convertible = !refused && passes(strict, source, stored);
    if (!agrees(conversion, { convertible, kept, passed })) {
      failures.push({ case: label, found: { convertible, kept, passed, refused } });
    }
  }
};

/** Source columns of each declared charset, and of no declared one on tables of two charsets. */
const charsetSources = (type: string): readonly TextColumn[] => [
  { physical: "utf8mb4", type },
  { physical: "latin1", type },
  ...["utf8mb4", "utf8mb3", "latin1", "ascii"].map((charset) => ({ charset, type })),
];

const charsetShapes = [
  ["VARCHAR(10)", "VARCHAR(10)"],
  ["VARCHAR(10)", "VARCHAR(3)"],
  ["VARCHAR(10)", "CHAR(3)"],
  ["CHAR(10)", "CHAR(3)"],
  ["VARCHAR(300)", "TINYTEXT"],
  ["TINYTEXT", "TINYTEXT"],
  ["TINYTEXT", "VARCHAR(255)"],
  ["TEXT", "TEXT"],
  ["TINYTEXT", "LONGTEXT"],
] as const;

const registerTextProbes = (
  native: (name: string, body: (client: Connection) => Promise<void>) => void,
): void => {
  const assertNone = (failures: readonly Failure[]) =>
    assert.deepEqual(failures.slice(0, 40), [], `${failures.length} mismatches`);

  for (const from of ["CHAR(10)", "VARCHAR(10)", ...textShapes.slice(3)]) {
    native(`MYF-07: guard predicates match MODIFY from ${from} to text types`, async (client) => {
      const failures: Failure[] = [];
      const long = ["TEXT", "MEDIUMTEXT", "LONGTEXT"].includes(from);
      for (const to of textShapes) {
        if (from !== to) {
          await checkTextPair(
            client,
            { type: from },
            { type: to },
            long ? [...textValues, ...longValues] : textValues,
            failures,
          );
        }
      }
      assertNone(failures);
    });
  }

  native("MYF-07: a MEDIUMTEXT holds 16777215 bytes", async (client) => {
    const failures: Failure[] = [];
    await checkTextPair(
      client,
      { type: "LONGTEXT" },
      { type: "MEDIUMTEXT" },
      [repeated("a", 16_777_215), repeated("a", 16_777_216)],
      failures,
    );
    assertNone(failures);
  });

  for (const [from, to] of charsetShapes) {
    native(
      `MYF-07: guard predicates match MODIFY from ${from} to ${to} across charsets`,
      async (client) => {
        const failures: Failure[] = [];
        for (const source of charsetSources(from)) {
          const targets = [
            ...(source.charset === undefined ? [undefined] : []),
            "utf8mb4",
            "utf8mb3",
            "latin1",
            "ascii",
          ];
          for (const charset of targets) {
            const target = { ...(charset === undefined ? {} : { charset }), type: to };
            // Without a declared charset, MODIFY takes the one of the table.
            await checkTextPair(client, source, target, textValues, failures);
          }
        }
        assertNone(failures);
      },
    );
  }

  native(
    "MYF-07: each narrower charset holds exactly the characters its guard passes",
    async (client) => {
      const codes: number[] = [];
      for (let code = 0; code <= 0xff_ff; code++) {
        if (code < 0xd8_00 || code > 0xdf_ff) {
          codes.push(code);
        }
      }
      codes.push(0x1_00_00, 0x1_f6_00, 0x10_ff_ff);
      for (const charset of ["ascii", "latin1", "utf8mb3"]) {
        await client.query("DROP TABLE IF EXISTS t");
        await client.query("CREATE TABLE t (i INT PRIMARY KEY, c VARCHAR(1))");
        for (let at = 0; at < codes.length; at += 4000) {
          await client.query("INSERT INTO t VALUES ?", [
            codes.slice(at, at + 4000).map((code) => [code, String.fromCodePoint(code)]),
          ]);
        }
        const conversion = typeConversion({
          after: { column: columnOf(`VARCHAR(1) CHARACTER SET ${charset}`) },
          before: { column: columnOf("VARCHAR(1)") },
        });
        assert.ok(typeof conversion === "object" && conversion.convertible);
        const check = encode("__uncutsql_guard_1", conversion.convertible);
        const convertible = check.slice(check.indexOf("CHECK (") + "CHECK (".length, -1);
        // CONVERT writes ? for a character the charset does not hold.
        const [rows] = await client.query<RowDataPacket[]>(
          `SELECT i FROM t WHERE (${convertible}) <> (HEX(CONVERT(c USING ${charset})) <> '3F' OR i = 63)`,
        );
        assert.deepEqual(rows.slice(0, 20), [], `${charset}: ${rows.length} code points differ`);
        // The strict MODIFY agrees.
        await client.query(`DELETE FROM t WHERE NOT (${convertible})`);
        await client.query(`ALTER TABLE t MODIFY c VARCHAR(1) CHARACTER SET ${charset}`);
      }
    },
  );
};

// ---------------------------------------------------------------------------
// ENUM and SET.

const labels = ["a", "b", "2", "é", "ss", "x.(|'", "日本"];
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const list = (values: readonly string[]) => values.map(quote).join(", ");
const enumOf = (...values: readonly string[]) => `ENUM(${list(values)})`;
const setOf = (...values: readonly string[]) => `SET(${list(values)})`;

/** A value no strict session writes: the empty error value of an ENUM. */
const errorValue = "error value";

const memberValues = [
  ...[
    ...labels,
    "",
    "A",
    "a ",
    "e",
    "ß",
    "0",
    "1",
    "3",
    "02",
    " 2",
    "2 ",
    "abc",
    "a,b",
    "b,a",
    "a,a",
    "a ,b",
    "A,b",
    "a,",
    "a\n",
    "a,2,é,ss,x.(|',日本",
    "é,日本",
    "é".repeat(128),
  ].map(quote),
  "REPEAT('a,', 200000)",
  "CONCAT(REPEAT('a,', 200000), 'b')",
  "CONCAT(REPEAT('a,', 200000), 'z')",
  "NULL",
  errorValue,
];

const memberShapes = [
  enumOf(...labels),
  enumOf("日本", "new", ...labels.slice(0, -1)),
  enumOf("a", "x"),
  enumOf("A", "b", "e", "ß", "x"),
  enumOf("a", "b", ""),
  `${enumOf("a", "b", "é")} CHARACTER SET latin1`,
  `${enumOf("a", "A", "e")} COLLATE utf8mb4_bin`,
  enumOf("é".repeat(128), "a"),
  setOf(...labels),
  setOf("", "a", "b"),
  setOf(...labels, ...Array.from({ length: 57 }, (_, index) => `m${index}`)),
  setOf("日本", "new", ...labels.slice(0, -1)),
  setOf("a", "x"),
  setOf("A", "b", "e", "ß", "x"),
  setOf("b", "a"),
  `${setOf("a", "b", "é")} CHARACTER SET latin1`,
  setOf("é".repeat(128), "a"),
];

const memberTextShapes = [
  "CHAR(1)",
  "CHAR(20)",
  "VARCHAR(1)",
  "VARCHAR(20)",
  "VARCHAR(20) CHARACTER SET latin1",
  "VARCHAR(200) CHARACTER SET ascii",
  "TINYTEXT",
  "TEXT",
  "LONGTEXT",
];

const isSet = (type: string) => type.startsWith("SET");
const isEnum = (type: string) => type.startsWith("ENUM");
// An empty member says nothing, even where the empty text is a label.
const members = (value: string) =>
  JSON.stringify([...new Set(value.split(",").filter(Boolean))].toSorted());

/** Stores `value` in `t`, or reports that the column type does not take it. */
const store = async (client: Connection, value: string): Promise<boolean> =>
  (await errnoOf(
    client,
    value === errorValue
      ? "INSERT IGNORE INTO t VALUES ('zzz')"
      : `INSERT INTO t VALUES (${value})`,
  )) === undefined;

const checkMemberPair = async (
  client: Connection,
  from: string,
  to: string,
  failures: Failure[],
) => {
  const conversion = typeConversion({
    after: { column: columnOf(to) },
    before: { column: columnOf(from) },
  });
  if (conversion === undefined) {
    return;
  }
  assert.ok(conversion !== "unsupported", `${from} → ${to} is unsupported`);
  const guards = encodedGuards(conversion);
  for (const value of memberValues) {
    if (value === errorValue && !isEnum(from)) {
      continue;
    }
    await client.query("DROP TABLE IF EXISTS t");
    await client.query(`CREATE TABLE t (c ${from})`);
    if (!(await store(client, value))) {
      continue;
    }
    const source = await valueOf(client, textRead);
    const label = `${from} → ${to}: ${value.slice(0, 60)}`;
    const passed = await passing(client, guards, label, failures);
    const refused = (await errnoOf(client, `ALTER TABLE t MODIFY c ${to}`)) !== undefined;
    const stored = refused ? "" : await valueOf(client, textRead);
    // Between SET types, and from a text to a SET, the order and repetition of members are no
    // failure.
    let convertible =
      !refused &&
      (isSet(to) && !isEnum(from) ? members(stored) === members(source) : stored === source);
    const kept = !refused && (isSet(from) && isSet(to) ? convertible : stored === source);
    // Stricter than the server: the empty value of an ENUM or SET that is no label of the target
    // ENUM is the error value, which the server stores without an error.
    if (
      convertible &&
      conversion.convertible !== undefined &&
      source === "" &&
      (isEnum(from) || isSet(from)) &&
      isEnum(to) &&
      !(columnOf(to).dataType as unknown as { values: readonly string[] }).values.includes("")
    ) {
      convertible = false;
    }
    if (!agrees(conversion, { convertible, kept, passed })) {
      failures.push({ case: label, found: { convertible, kept, passed, refused, source } });
    }
  }
};

const registerMemberProbes = (
  native: (name: string, body: (client: Connection) => Promise<void>) => void,
): void => {
  const assertNone = (failures: readonly Failure[]) =>
    assert.deepEqual(failures.slice(0, 40), [], `${failures.length} mismatches`);

  for (const from of memberShapes) {
    native(`MYF-07: guard predicates match MODIFY from ${from.slice(0, 60)}`, async (client) => {
      const failures: Failure[] = [];
      for (const to of [...memberShapes, ...memberTextShapes]) {
        await checkMemberPair(client, from, to, failures);
      }
      assertNone(failures);
    });
  }

  for (const from of ["CHAR(20)", "VARCHAR(20)", "VARCHAR(20) CHARACTER SET latin1", "LONGTEXT"]) {
    native(`MYF-07: guard predicates match MODIFY from ${from} to ENUM and SET`, async (client) => {
      const failures: Failure[] = [];
      for (const to of memberShapes) {
        await checkMemberPair(client, from, to, failures);
      }
      assertNone(failures);
    });
  }

  native("MYF-07: the guard rejects what the server matches loosely", async (client) => {
    const target = ["a", "e", "ß", "x"];
    for (const [from, value, to, stored] of [
      // Letter case, accent and trailing spaces.
      ["VARCHAR(9)", "A", enumOf(...target), "a"],
      ["VARCHAR(9)", "é", enumOf(...target), "e"],
      ["VARCHAR(9)", "ss", enumOf(...target), "ß"],
      ["VARCHAR(9)", "a ", enumOf(...target), "a"],
      // A text read as an index, a removed numeric label included.
      ["VARCHAR(9)", "2", enumOf("a", "x"), "x"],
      ["VARCHAR(9)", "02", enumOf("a", "x"), "x"],
      [enumOf("a", "2"), "2", enumOf("a", "x"), "x"],
      ["VARCHAR(9)", "0", enumOf("a", "x"), ""],
      // Letter case, repetition, order and the bitmask of a SET.
      ["VARCHAR(9)", "A", setOf("a", "b"), "a"],
      ["VARCHAR(9)", "a ", setOf("a", "b"), "a"],
      ["VARCHAR(9)", "3", setOf("a", "b"), "a,b"],
      [setOf("a", "3"), "3", setOf("a", "b"), "a,b"],
    ] as const) {
      const label = `${from} '${value}' → ${to}`;
      await client.query("DROP TABLE IF EXISTS t");
      await client.query(`CREATE TABLE t (c ${from})`);
      await client.query("INSERT INTO t VALUES (?)", [value]);
      const conversion = typeConversion({
        after: { column: columnOf(to) },
        before: { column: columnOf(from) },
      });
      assert.ok(typeof conversion === "object" && conversion.convertible, label);
      const check = encode("__uncutsql_guard_1", conversion.convertible);
      assert.equal(await errnoOf(client, `ALTER TABLE t ADD ${check}`), 3819, label);
      await client.query(`ALTER TABLE t MODIFY c ${to}`);
      assert.equal(await valueOf(client, textRead), stored, label);
    }
  });

  native("MYF-07: a fallback replaces a removed label", async (client) => {
    for (const [from, to, literal, rows, expected] of [
      [enumOf("a", "2", "b"), enumOf("b", "a"), "a", ["a", "2", "b"], ["a", "a", "b"]],
      [
        setOf("a", "x", "b"),
        setOf("a", "b"),
        "a,b",
        ["x", "a,x", "b", ""],
        ["a,b", "a,b", "b", ""],
      ],
      [setOf("a", "x"), enumOf("a", "x"), "x", ["a", "a,x"], ["a", "x"]],
      ["VARCHAR(9)", enumOf("a", "b"), "b", ["a", "A", "2"], ["a", "b", "b"]],
      [enumOf("a", "abcd"), "VARCHAR(3)", "a", ["a", "abcd"], ["a", "a"]],
    ] as const) {
      const table = (type: string) => `CREATE TABLE t (i INT NOT NULL, c ${type}, PRIMARY KEY (i))`;
      await client.query("DROP TABLE IF EXISTS t");
      await client.query(table(from));
      for (const [index, value] of rows.entries()) {
        await client.query("INSERT INTO t VALUES (?, ?)", [index, value]);
      }
      const conversion = typeConversion({
        after: { column: columnOf(to) },
        before: { column: columnOf(from) },
      });
      assert.ok(typeof conversion === "object");
      const script = migrationScript(modelOf(table(from)), modelOf(table(to)), {
        "t.c:failure": { fallback: { literal } },
        ...(conversion.kept ? { "t.c:loss": { action: "accept_loss" } } : {}),
      });
      for (const statement of scriptStatements(script)) {
        await client.query(statement);
      }
      const [found] = await client.query<RowDataPacket[]>("SELECT c FROM t ORDER BY i");
      assert.deepEqual(
        found.map(({ c }) => c),
        expected,
        `${from} → ${to}`,
      );
    }
  });
};

// ---------------------------------------------------------------------------
// Texts and numbers.

const numberTextShapes = [
  "CHAR(100)",
  "VARCHAR(200)",
  "VARCHAR(200) CHARACTER SET latin1",
  "TINYTEXT",
  "TEXT",
  "MEDIUMTEXT",
  "LONGTEXT",
];

/** More than 30 fraction digits below the halfway value above the largest TINYINT. */
const belowHalf = `127.4${"9".repeat(40)}`;

/** Spellings every number target is tried with. */
const commonSpellings = [
  "",
  "12a",
  "0012",
  "-0",
  "1.50",
  " 12",
  "\t12\t",
  "1.5",
  "2.5",
  "-0.5",
  "25e-1",
  "1e-400",
  "1e400",
  "1e35",
  "1\n",
  "\n1",
  "100000",
  "16777217",
];

/** Spellings whose reading does not depend on the target's range. */
const spellings = [
  " ",
  "a",
  "a12",
  "0x1A",
  "1_000",
  "1,5",
  "inf",
  "NaN",
  "- 1",
  "+-1",
  ".",
  "e5",
  "1e",
  "1e+",
  "1.2.3",
  "１２",
  "١",
  "1 2",
  "+1",
  "-0.0",
  "-0.00",
  "1.",
  ".5",
  "-.5",
  "1.500",
  "0.500",
  "12 ",
  "-2.5",
  "0.5",
  "-0.4",
  "1.005",
  "99.995",
  "2.5e0",
  "1e2",
  "1E2",
  "+.5e+1",
  "1e000000000000000000002",
  "1e-30",
  "1e-31",
  "1e-46",
  "1e-81",
  "1e-308",
  "3e-324",
  "1e-324",
  "-1e-400",
  "0e400",
  "0e-400",
  "1e34",
  "1e38",
  "1e65",
  "1e308",
  "1e309",
  "-1e400",
  "1e999999999",
  "0e999999999",
  "1e-999999999",
  "1e2147483647",
  "0e2147483647",
  "1e99999999999999999999",
  "0e99999999999999999999",
  "1e-99999999999999999999",
  "0.1",
  "1000000",
  "0.1e0",
  "9".repeat(34),
  "9".repeat(36),
  "9".repeat(66),
  "1".repeat(100) + "e-90",
  "1".repeat(66) + "e-40",
  `0.${"0".repeat(60)}1e61`,
  `0.${"0".repeat(90)}1e90`,
  `0.${"0".repeat(40)}1`,
  `1.${"0".repeat(40)}`,
  `1.${"1".repeat(64)}`,
  `${"0".repeat(100)}1`,
  belowHalf,
  `1.5${"0".repeat(40)}`,
  "1\r",
  "\r1",
  "1\v",
  "1\f",
  "1\u00A0",
  "1\u2028",
  "1\u0085",
  "1\0",
];

/** The bounds of a number type, one unit on each side and at the halfway values. */
const boundsOf = (type: string): readonly string[] => {
  const decimal = /^DECIMAL\((\d+), (\d+)\)$/.exec(type);
  if (decimal) {
    const [precision, scale] = [Number(decimal[1]), Number(decimal[2])];
    const whole = "9".repeat(precision - scale) || "0";
    const largest = scale === 0 ? whole : `${whole}.${"9".repeat(scale)}`;
    const beyond = scale === 0 ? `${largest}.5` : `${largest}5`;
    const below = scale === 0 ? `${largest}.4` : `${largest}4`;
    return [largest, below, beyond].flatMap((value) => [value, `-${value}`]);
  }
  if (floats.includes(type)) {
    return ["3.4028234663852886e38", "-9.999999999999999e34", "-1.2345678901234567e-5"];
  }
  const range = integerRange(type);
  return range.flatMap((bound) => {
    const away = bound > 0n ? 1n : -1n;
    const sign = bound > 0n ? "" : "-";
    const magnitude = bound > 0n ? bound : -bound;
    return [String(bound), String(bound + away), `${sign}${magnitude}.4`, `${sign}${magnitude}.5`];
  });
};

const integerRange = (type: string): readonly [bigint, bigint] => {
  const name = type.split(" ")[0]!;
  const bits = { BIGINT: 64n, BOOLEAN: 8n, INT: 32n, MEDIUMINT: 24n, SMALLINT: 16n, TINYINT: 8n }[
    name
  ]!;
  return type.endsWith("UNSIGNED")
    ? [0n, 2n ** bits - 1n]
    : [-(2n ** (bits - 1n)), 2n ** (bits - 1n) - 1n];
};

const spelledValue = (value: string) =>
  `CONVERT(X'${Buffer.from(value).toString("hex")}' USING utf8mb4)`;

/** Long texts, which only MEDIUMTEXT and LONGTEXT hold. */
const longSpellings = [
  "CONCAT(REPEAT(' ', 65534), '1')",
  "CONCAT(REPEAT(' ', 65535), '1')",
  "CONCAT(REPEAT('0', 500000), '1')",
  "CONCAT('1', REPEAT(' ', 500000))",
];

/** The characters of the longest text of each number type. */
const widthOf = (type: string): number => {
  const decimal = /^DECIMAL\((\d+), (\d+)\)$/.exec(type);
  if (decimal) {
    const [precision, scale] = [Number(decimal[1]), Number(decimal[2])];
    return 1 + Math.max(precision - scale, 1) + (scale === 0 ? 0 : scale + 1);
  }
  if (floats.includes(type)) {
    return type === "FLOAT" ? 12 : 24;
  }
  const [low, high] = integerRange(type);
  return Math.max(String(low).length, String(high).length);
};

/** The extreme values of a number type, and some that FLOAT and DOUBLE round or spell long. */
const numberValuesOf = (type: string): readonly string[] => {
  if (floats.includes(type)) {
    return [
      "0e0",
      "-0e0",
      "0.1e0",
      "1.5e0",
      "16777217e0",
      "123456789e0",
      "1e15",
      "1e-40",
      "-0.000012345678901234567e0",
      "-3.4028234663852886e38",
      "-1.23456e-30",
      "NULL",
      ...(type === "DOUBLE"
        ? ["-2.2250738585072014e-308", "-1.7976931348623157e308", "-1.2345678901234567e-300"]
        : []),
    ];
  }
  const bounds = boundsOf(type).filter((value) => !value.includes(".4") && !value.includes(".5"));
  return [...(decimals.includes(type) ? boundsOf(type) : bounds), "0", "5", "-5", "NULL"];
};

/** The spelling of a number between blanks. */
const wholeNumber = /^[ \t]*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?[ \t]*$/;

/** Whether a text the server converts is one the guards count as failing (DEVELOPMENT.md). */
const beyondGuard = (source: string, to: string): boolean => {
  // DECIMAL takes a text with a tail that is no number, and an integer an empty exponent.
  if (source.length > 65_535 || !wholeNumber.test(source)) {
    return true;
  }
  const value = Number(source.trim());
  const mantissa = source.trim().split(/[eE]/)[0]!;
  return (
    Math.abs(value) >= 1e35 ||
    (value === 0 && /[1-9]/.test(mantissa)) ||
    mantissa.replace(/^[+-]?0*/, "").length > 66 ||
    /[eE][+-]?0*[1-9]\d{9}/.test(source) ||
    (source === belowHalf && (to === "TINYINT" || to === "BOOLEAN"))
  );
};

/** One pair between text and number: converting back tells whether a value is kept. */
const checkNumberText = async (
  client: Connection,
  from: string,
  to: string,
  values: readonly string[],
  failures: Failure[],
) => {
  const conversion = typeConversion({
    after: { column: columnOf(to) },
    before: { column: columnOf(from) },
  });
  assert.ok(typeof conversion === "object", `${from} → ${to} has no conversion`);
  const guards = encodedGuards(conversion);
  const textual = numbers.includes(to);
  for (const value of values) {
    await client.query("DROP TABLE IF EXISTS t");
    await client.query(`CREATE TABLE t (c ${from})`);
    if ((await errnoOf(client, `INSERT INTO t VALUES (${value})`)) !== undefined) {
      continue;
    }
    const source = await valueOf(client, read(from));
    const label = `${from} ${value.slice(0, 80)} → ${to}`;
    const passed = await passing(client, guards, label, failures);
    const refused = (await errnoOf(client, `ALTER TABLE t MODIFY c ${to}`)) !== undefined;
    const convertible = !refused && !(textual && value !== "NULL" && beyondGuard(source, to));
    const kept =
      !refused &&
      (await errnoOf(client, `ALTER TABLE t MODIFY c ${from}`)) === undefined &&
      (await valueOf(client, read(from))) === source;
    if (!agrees(conversion, { convertible, kept, passed })) {
      failures.push({ case: label, found: { convertible, kept, passed, refused } });
    }
  }
};

const registerNumberTextProbes = (
  native: (name: string, body: (client: Connection) => Promise<void>) => void,
): void => {
  const assertNone = (failures: readonly Failure[]) =>
    assert.deepEqual(failures.slice(0, 40), [], `${failures.length} mismatches`);

  const tries = async (
    client: Connection,
    from: string,
    valuesOf: (to: string) => readonly string[],
  ) => {
    const failures: Failure[] = [];
    for (const to of numbers) {
      const values = [...new Set(valuesOf(to))].map(spelledValue);
      await checkNumberText(client, from, to, [...values, "NULL"], failures);
    }
    assertNone(failures);
  };

  native("MYF-07: guard predicates match MODIFY from TEXT to each number type", async (client) => {
    await tries(client, "TEXT", (to) => [...commonSpellings, ...boundsOf(to)]);
  });

  native("MYF-07: guard predicates match MODIFY on each spelling", async (client) => {
    const failures: Failure[] = [];
    const values = [...spellings.map(spelledValue), "NULL"];
    for (const to of ["TINYINT", "BIGINT UNSIGNED", "DECIMAL(5, 2)", "FLOAT", "DOUBLE"]) {
      await checkNumberText(client, "TEXT", to, values, failures);
    }
    assertNone(failures);
  });

  for (const from of numberTextShapes.filter((type) => type !== "TEXT")) {
    native(`MYF-07: guard predicates match MODIFY from ${from} to number types`, async (client) => {
      const failures: Failure[] = [];
      const values = [
        ...["", "12", "12a", "1.5", "0012", "-0", "1e400"].map(spelledValue),
        "NULL",
        ...(from === "MEDIUMTEXT" || from === "LONGTEXT" ? longSpellings : []),
      ];
      for (const to of numbers) {
        await checkNumberText(client, from, to, values, failures);
      }
      assertNone(failures);
    });
  }

  for (const from of numbers) {
    native(`MYF-07: guard predicates match MODIFY from ${from} to text types`, async (client) => {
      const width = widthOf(from);
      const failures: Failure[] = [];
      for (const to of [
        `VARCHAR(${width - 1})`,
        `VARCHAR(${width})`,
        "CHAR(3)",
        "VARCHAR(5) CHARACTER SET latin1",
        "TINYTEXT",
        "LONGTEXT",
      ]) {
        await checkNumberText(client, from, to, numberValuesOf(from), failures);
      }
      assertNone(failures);
    });
  }

  native("MYF-07: the text of each FLOAT and DOUBLE is a fallback", async (client) => {
    const digits = ["1", "1.5", "1.2345", "1.234567", "9.999999", "1.2345678901234567"];
    for (const from of floats) {
      const values = digits.flatMap((mantissa) =>
        Array.from({ length: 84 }, (_, index) => `${mantissa}e${index - 45}`).flatMap((value) => [
          value,
          `-${value}`,
        ]),
      );
      await client.query("DROP TABLE IF EXISTS t");
      await client.query(`CREATE TABLE t (c ${from})`);
      for (const value of [...values, "0e0", "-0e0"]) {
        await errnoOf(client, `INSERT INTO t VALUES (${value})`);
      }
      const [rows] = await client.query<RowDataPacket[]>("SELECT CAST(c AS CHAR) AS v FROM t");
      const table = (type: string) => modelOf(`CREATE TABLE t (c ${type})`);
      const before = table(from).tables[0]!;
      const after = table("VARCHAR(30)").tables[0]!;
      const change = {
        after: { column: after.columns[0]!, schema: table("VARCHAR(30)"), table: after },
        before: { column: before.columns[0]!, schema: table(from), table: before },
      };
      assert.ok(rows.length > 500);
      assert.deepEqual(
        rows.map(({ v }) => String(v)).filter((v) => typeChange.validateFallback(change, v)),
        [],
        from,
      );
    }
  });

  native("MYF-07: a fallback between text and number is stored as the literal", async (client) => {
    for (const [from, to, literal, rows, expected] of [
      ["VARCHAR(40)", "INT", -7, ["'12'", "'12a'", "''", "NULL"], ["12", "-7", "-7", null]],
      ["CHAR(40)", "BOOLEAN", true, ["'0'", "'x'"], ["0", "1"]],
      ["TEXT", "DECIMAL(5, 2)", 1.5, ["'2'", "'1000'"], ["2.00", "1.50"]],
      ["VARCHAR(40)", "DECIMAL(5, 0)", 3, ["'2.5'", "'\\n1'"], ["3", "3"]],
      ["TINYTEXT", "DOUBLE", 0.000001, ["'2e0'", "'1e400'"], ["2", "0.000001"]],
      ["LONGTEXT", "FLOAT", 0.25, ["'1'", "'1e-400'"], ["1", "0.25"]],
      ["INT", "VARCHAR(5)", "7", ["12", "123456", "NULL"], ["12", "7", null]],
      ["BOOLEAN", "CHAR(3)", "1", ["0", "-128"], ["0", "1"]],
      ["DECIMAL(22, 1)", "VARCHAR(5)", "1.5", ["2", "12345"], ["2.0", "1.5"]],
      ["DOUBLE", "VARCHAR(5)", "0.5", ["2e0", "1.2345678e300"], ["2", "0.5"]],
      ["FLOAT", "VARCHAR(5)", "-1e20", ["2e0", "1.23456e30"], ["2", "-1e20"]],
    ] as const) {
      const table = (type: string) => `CREATE TABLE t (i INT NOT NULL, c ${type}, PRIMARY KEY (i))`;
      await client.query("DROP TABLE IF EXISTS t");
      await client.query(table(from));
      for (const [index, value] of rows.entries()) {
        await client.query(`INSERT INTO t VALUES (${index}, ${value})`);
      }
      const conversion = typeConversion({
        after: { column: columnOf(to) },
        before: { column: columnOf(from) },
      });
      assert.ok(typeof conversion === "object");
      const script = migrationScript(modelOf(table(from)), modelOf(table(to)), {
        "t.c:failure": { fallback: { literal } },
        ...(conversion.kept ? { "t.c:loss": { action: "accept_loss" } } : {}),
      });
      for (const statement of scriptStatements(script)) {
        await client.query(statement);
      }
      const [found] = await client.query<RowDataPacket[]>(
        "SELECT CAST(c AS CHAR) AS c FROM t ORDER BY i",
      );
      assert.deepEqual(
        found.map(({ c }) => c),
        expected,
        `${from} → ${to}`,
      );
    }
  });
};

// ---------------------------------------------------------------------------
// Dates, times, years, binary types and JSON.

const quotedValues = (...values: readonly string[]) => [...values.map(quote), "NULL"];

const dates = quotedValues("0001-01-01", "1000-01-01", "2020-01-01", "2020-02-29", "9999-12-31");
const times = quotedValues(
  "00:00:00",
  "12:34:56",
  "12:34:56.4",
  "12:34:56.5",
  "12:34:56.0005",
  "23:59:59.999999",
  "-00:00:00.5",
  "-12:00:00",
  "100:00:00",
  "838:59:59",
  "-838:59:59",
);
const datetimes = quotedValues(
  "1000-01-01 00:00:00",
  "2020-01-01 00:00:00",
  "2020-01-01 12:34:56.5",
  "2020-01-01 12:34:56.0005",
  "2020-12-31 23:59:59.4999",
  "2020-12-31 23:59:59.999999",
  "9999-12-31 00:00:00",
  "9999-12-31 23:59:59.4",
  "9999-12-31 23:59:59.499999",
  "9999-12-31 23:59:59.5",
  "9999-12-31 23:59:59.9995",
  "9999-12-31 23:59:59.999999",
);
const timestamps = quotedValues(
  "1971-01-01 00:00:00",
  "2020-01-01 12:34:56.5",
  "2020-12-31 23:59:59.999999",
  "2037-12-31 23:59:59.0005",
);
const years = ["0", "1901", "2020", "2155", "NULL"];

const temporalPairs: readonly (readonly [string, string, readonly string[]])[] = [
  ["DATE", "DATETIME", dates],
  ["DATE", "DATETIME(6)", dates],
  ["DATE", "TIME", dates],
  ["TIME", "TIME(3)", times],
  ["TIME(6)", "TIME", times],
  ["TIME(6)", "TIME(3)", times],
  ["DATETIME", "DATE", datetimes],
  ["DATETIME(6)", "DATE", datetimes],
  ["DATETIME", "DATETIME(6)", datetimes],
  ["DATETIME(6)", "DATETIME", datetimes],
  ["DATETIME(6)", "DATETIME(3)", datetimes],
  ["DATETIME", "TIME", datetimes],
  ["DATETIME(6)", "TIME", datetimes],
  ["DATETIME(6)", "TIME(6)", datetimes],
  ["TIMESTAMP NULL", "TIMESTAMP(6) NULL", timestamps],
  ["TIMESTAMP(6) NULL", "TIMESTAMP NULL", timestamps],
  ["TIMESTAMP(6) NULL", "TIMESTAMP(3) NULL", timestamps],
];

const writtenTargets = [
  "CHAR(4)",
  "CHAR(10)",
  "VARCHAR(8)",
  "VARCHAR(9)",
  "VARCHAR(19)",
  "VARCHAR(30) CHARACTER SET latin1",
  "TINYTEXT",
  "LONGTEXT",
];

const writtenSources: readonly (readonly [string, readonly string[]])[] = [
  ["DATE", dates],
  ["TIME", times],
  ["TIME(6)", times],
  ["DATETIME", datetimes],
  ["DATETIME(3)", datetimes],
  ["YEAR", years],
];

const yearSources: readonly (readonly [string, readonly string[]])[] = [
  ...["BOOLEAN", "TINYINT", "TINYINT UNSIGNED", "SMALLINT", "INT", "BIGINT UNSIGNED"].map(
    (type) =>
      [
        type,
        [
          "-1",
          "0",
          "1",
          "69",
          "70",
          "99",
          "100",
          "127",
          "255",
          "1900",
          "1901",
          "2155",
          "2156",
          "NULL",
        ],
      ] as const,
  ),
  ...["DECIMAL(10, 1)", "DECIMAL(3, 3)"].map(
    (type) =>
      [
        type,
        [
          "-0.5",
          "-0.4",
          "0",
          "0.4",
          "0.5",
          "0.999",
          "1.5",
          "99.4",
          "99.5",
          "1900.4",
          "1900.5",
          "1901",
          "1901.5",
          "2020",
          "2155.4",
          "2155.5",
          "NULL",
        ],
      ] as const,
  ),
  ...floats.map(
    (type) =>
      [
        type,
        [
          "-0.5e0",
          "-0.6e0",
          "0e0",
          "-0e0",
          "0.5e0",
          "1.5e0",
          "99.4e0",
          "99.5e0",
          "1900.5e0",
          "1900.6e0",
          "1901e0",
          "1901.5e0",
          "2155.4e0",
          "2155.5e0",
          "NULL",
        ],
      ] as const,
  ),
];

const yearTargets = ["BOOLEAN", "TINYINT", "SMALLINT", "DECIMAL(3, 0)", "DECIMAL(5, 2)", "FLOAT"];

/** Spellings tried for each date, time and year target. */
const temporalTexts = [
  "",
  "a",
  "0000-00-00",
  "0000-01-01",
  "0001-01-01",
  "1000-01-01",
  "2020-01-02",
  "2020-1-2",
  "2020-01-02 ",
  " 2020-01-02",
  "2020-01-02\n",
  "2020/01/02",
  "20200102",
  "2020-13-01",
  "2020-04-31",
  "2019-02-29",
  "1900-02-29",
  "2000-02-29",
  "2024-02-29",
  "9999-12-31",
  "2020-01-02 03:04:05",
  "2020-01-02T03:04:05",
  "2020-1-2 3:4:5",
  "2020-01-02 24:00:00",
  "2020-01-02 03:04",
  "2020-01-02 03:04:05.5",
  "2020-01-02 03:04:05.000",
  "2020-01-02 03:04:05.123456",
  "2020-01-02 03:04:05.1234567",
  "2020-12-31 23:59:59.999999",
  "9999-12-31 23:59:59.4",
  "9999-12-31 23:59:59.5",
  "9999-12-31 23:59:59.999999",
  "00:00:00",
  "-00:00:00",
  "03:04:05",
  "3:4:5",
  "-03:04:05",
  "03:04:05.5",
  "03:04:05.500000",
  " 03:04:05 ",
  "  2020-01-02 03:04:05  ",
  "838:59:59",
  "-838:59:59",
  "838:59:59.0",
  "838:59:59.5",
  "839:00:00",
  "100:00:00",
  "03:60:00",
  "1 03:04:05",
  "030405",
  "0",
  "00",
  "5",
  "05",
  "70",
  "000",
  "1900",
  "1901",
  "2020",
  "2155",
  "2156",
  "02020",
  "2020.0",
  " 2020",
];

/** A date followed by a time of day. */
const timed = temporalTexts.filter((value) => /^ *\d{4}-\d+-\d+[ T]\d/.test(value));
const clocks = ["03:04:05", "3:4:5", "03:04:05.5", "030405", " 03:04:05 "];
const loose = ["0000-01-01", "2020-01-02\n", "2020/01/02", "20200102"];

/** Spellings the server converts that the guards count as failing (DEVELOPMENT.md). */
const failingSpellings: Readonly<Record<string, readonly string[]>> = {
  DATE: [...loose, ...clocks, ...timed],
  DATETIME: [...loose, ...clocks, "2020-01-02 03:04", "2020-01-02 03:04:05.1234567"],
  TIME: [
    ...timed,
    "",
    "-00:00:00",
    "1 03:04:05",
    "030405",
    "0",
    "00",
    "5",
    "05",
    "70",
    "000",
    "1900",
    "1901",
    "2020",
    "2155",
    "2156",
    "02020",
    "2020.0",
    " 2020",
  ],
  YEAR: ["000", "02020", "2020.0", " 2020"],
};

const countedAsFailing = (from: string, to: string, value: string): boolean =>
  // Excess trailing spaces that the server cuts from a BINARY value.
  (from === "BINARY(3)" && to === "BINARY(1)" && value === "X'612020'") ||
  (failingSpellings[to.split("(")[0]!]?.some((spelling) => spelledValue(spelling) === value) ??
    false);

/** A read of `c` that shows every byte of a binary column. */
const shown = (type: string) => (/BINARY|BLOB/.test(type) ? "SELECT HEX(c) AS v FROM t" : textRead);

/** One pair: converting back tells whether a value is kept. */
const checkStored = async (
  client: Connection,
  from: string,
  to: string,
  values: readonly string[],
  failures: Failure[],
) => {
  const conversion = typeConversion({
    after: { column: columnOf(to) },
    before: { column: columnOf(from) },
  });
  assert.ok(typeof conversion === "object", `${from} → ${to} has no conversion`);
  const guards = encodedGuards(conversion);
  for (const value of values) {
    await client.query("DROP TABLE IF EXISTS t");
    await client.query(`CREATE TABLE t (c ${from})`);
    if ((await errnoOf(client, `INSERT INTO t VALUES (${value})`)) !== undefined) {
      continue;
    }
    const source = await valueOf(client, shown(from));
    const label = `${from} ${value.slice(0, 80)} → ${to}`;
    const passed = await passing(client, guards, label, failures);
    const refused = (await errnoOf(client, `ALTER TABLE t MODIFY c ${to}`)) !== undefined;
    const convertible = !refused && !countedAsFailing(from, to, value);
    let kept = false;
    if (!refused) {
      if (/BINARY|BLOB/.test(from) && !/BINARY|BLOB/.test(to)) {
        // latin1 text holds the bytes: a CHAR reads without its trailing spaces.
        kept =
          (await valueOf(client, "SELECT HEX(c) AS v FROM t")) === source &&
          (!to.startsWith("CHAR") || !source.endsWith("20"));
      } else {
        kept =
          (await errnoOf(client, `ALTER TABLE t MODIFY c ${from}`)) === undefined &&
          (await valueOf(client, shown(from))) === source;
      }
    }
    if (!agrees(conversion, { convertible, kept, passed })) {
      failures.push({ case: label, found: { convertible, kept, passed, refused } });
    }
  }
};

const binaryShapes = [
  "BINARY(1)",
  "BINARY(3)",
  "VARBINARY(1)",
  "VARBINARY(3)",
  "VARBINARY(300)",
  "TINYBLOB",
  "BLOB",
  "MEDIUMBLOB",
  "LONGBLOB",
];

const binaryValues = [
  "X''",
  "X'00'",
  "X'20'",
  "X'61'",
  "X'6100'",
  "X'6120'",
  "X'612020'",
  "X'616263'",
  "X'61626364'",
  "X'61202020'",
  "X'E9'",
  "X'80818D9FFF'",
  repeated("a", 255),
  repeated("a", 256),
  `CONCAT(${repeated("a", 255)}, ' ')`,
  repeated("a", 300),
  repeated("a", 65_535),
  repeated("a", 65_536),
  "NULL",
];

const latinTargets = [
  "CHAR(1)",
  "CHAR(3)",
  "VARCHAR(1)",
  "VARCHAR(3)",
  "VARCHAR(300)",
  "TINYTEXT",
  "TEXT",
  "MEDIUMTEXT",
  "LONGTEXT",
].map((type) => `${type} CHARACTER SET latin1`);

const binarySourceTexts = [
  "CHAR(10)",
  "VARCHAR(10)",
  "VARCHAR(300) CHARACTER SET latin1",
  "TINYTEXT",
  "TEXT",
  "LONGTEXT",
];

const documents = [
  "null",
  "true",
  "1",
  "1.5",
  "1.50",
  "1e2",
  "-0",
  '"a"',
  '"é€"',
  '"a "',
  "[]",
  "[1, 2]",
  "[1,2]",
  "{}",
  '{"b": 1, "aa": 2}',
  '{"aa": 2, "b": 1}',
  '{"a": 1, "a": 2}',
  '{"a":1}',
  " 1",
  "1 ",
  "",
  "a",
  "{",
  "1e400",
  "'a'",
  "NaN",
];

const jsonValues = quotedValues(
  ...documents.filter((document) => !["", "a", "{", "1e400", "'a'", "NaN"].includes(document)),
  `"${"a".repeat(300)}"`,
  `"${"é".repeat(200)}"`,
  '"日本"',
  '"\\\\n\\\\t"',
);

const registerValueProbes = (
  native: (name: string, body: (client: Connection) => Promise<void>) => void,
): void => {
  const check = async (
    client: Connection,
    pairs: readonly (readonly [string, string, readonly string[]])[],
  ) => {
    const failures: Failure[] = [];
    for (const [from, to, values] of pairs) {
      if (typeConversion({ after: { column: columnOf(to) }, before: { column: columnOf(from) } })) {
        await checkStored(client, from, to, values, failures);
      }
    }
    assert.deepEqual(failures.slice(0, 40), [], `${failures.length} mismatches`);
  };

  native("MYF-07: guard predicates match MODIFY between dates and times", (client) =>
    check(client, temporalPairs),
  );

  native("MYF-07: guard predicates match MODIFY from dates, times and years to text", (client) =>
    check(
      client,
      writtenSources.flatMap(([from, values]) =>
        writtenTargets.map((to) => [from, to, values] as const),
      ),
    ),
  );

  native("MYF-07: guard predicates match MODIFY from text to dates, times and years", (client) =>
    check(
      client,
      ["VARCHAR(40)", "LONGTEXT", "CHAR(40) CHARACTER SET latin1"].flatMap((from) =>
        ["DATE", "DATETIME", "DATETIME(3)", "DATETIME(6)", "TIME", "TIME(6)", "YEAR"].map(
          (to) => [from, to, [...temporalTexts.map(spelledValue), "NULL"]] as const,
        ),
      ),
    ),
  );

  native("MYF-07: guard predicates match MODIFY between YEAR and number types", (client) =>
    check(client, [
      ...yearSources.map(([from, values]) => [from, "YEAR", values] as const),
      ...yearTargets.map((to) => ["YEAR", to, years] as const),
    ]),
  );

  native("MYF-07: guard predicates match MODIFY between binary types", (client) =>
    check(
      client,
      binaryShapes.flatMap((from) => binaryShapes.map((to) => [from, to, binaryValues] as const)),
    ),
  );

  native("MYF-07: guard predicates match MODIFY from text to binary types", (client) =>
    check(
      client,
      binarySourceTexts.flatMap((from) =>
        binaryShapes.map(
          (to) =>
            [from, to, [...textValues, repeated("a", 65_535), repeated("é", 32_768)]] as const,
        ),
      ),
    ),
  );

  native("MYF-07: guard predicates match MODIFY from binary types to latin1 text", (client) =>
    check(
      client,
      binaryShapes.flatMap((from) => latinTargets.map((to) => [from, to, binaryValues] as const)),
    ),
  );

  native("MYF-07: latin1 holds every byte", async (client) => {
    const bytes = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));
    await client.query("CREATE TABLE t (c VARBINARY(256))");
    await client.query(`INSERT INTO t VALUES (X'${bytes.join("")}')`);
    await client.query("ALTER TABLE t MODIFY c VARCHAR(256) CHARACTER SET latin1");
    await client.query("ALTER TABLE t MODIFY c VARBINARY(256)");
    assert.equal(await valueOf(client, "SELECT LOWER(HEX(c)) AS v FROM t"), bytes.join(""));
  });

  native("MYF-07: guard predicates match MODIFY between text and JSON", (client) =>
    check(client, [
      ...["VARCHAR(400)", "CHAR(30)", "TEXT", "LONGTEXT CHARACTER SET latin1"].map(
        (from) => [from, "JSON", [...documents.map(spelledValue), "NULL"]] as const,
      ),
      ...[
        "CHAR(3)",
        "VARCHAR(5)",
        "VARCHAR(400)",
        "VARCHAR(400) CHARACTER SET ascii",
        "VARCHAR(400) CHARACTER SET latin1",
        "TINYTEXT",
        "TINYTEXT CHARACTER SET latin1",
        "TEXT CHARACTER SET utf8mb3",
        "LONGTEXT",
      ].map((to) => ["JSON", to, jsonValues] as const),
    ]),
  );

  native("MYF-07: a text nested too deep for JSON fails its guard", async (client) => {
    await client.query("CREATE TABLE t (c LONGTEXT)");
    await client.query("INSERT INTO t VALUES (CONCAT(REPEAT('[', 101), REPEAT(']', 101)))");
    const conversion = typeConversion({
      after: { column: columnOf("JSON") },
      before: { column: columnOf("LONGTEXT") },
    });
    assert.ok(typeof conversion === "object" && conversion.convertible);
    const guard = encode("__uncutsql_guard_1", conversion.convertible);
    assert.equal(await errnoOf(client, `ALTER TABLE t ADD ${guard}`), 3819);
  });

  native("MYF-07: a zero date fails the MODIFY that would not keep it", async (client) => {
    const session = await valueOf(client, "SELECT @@SESSION.sql_mode AS v");
    const zero = async (from: string, to: string, value: string) => {
      await client.query("DROP TABLE IF EXISTS t");
      await client.query(`CREATE TABLE t (c ${from})`);
      await client.query("SET SESSION sql_mode = ''");
      await client.query(`INSERT INTO t VALUES (${value})`);
      await client.query(`SET SESSION sql_mode = '${session}'`);
      return errnoOf(client, `ALTER TABLE t MODIFY c ${to}`);
    };
    for (const value of ["'0000-00-00 00:00:00'", "'2020-00-00 10:00:00'"]) {
      for (const [from, to] of [
        ["DATE", "DATETIME"],
        ["DATETIME(6)", "DATETIME"],
        ["DATETIME(6)", "DATE"],
      ] as const) {
        assert.equal(await zero(from, to, value), 1292, `${from} → ${to}: ${value}`);
      }
      // A TIME keeps no date: the loss question covers it.
      assert.equal(await zero("DATETIME", "TIME", value), undefined);
      assert.equal(await zero("DATE", "TIME", value), undefined);
    }
    assert.equal(await zero("TIMESTAMP(6) NULL", "TIMESTAMP NULL", "'0000-00-00 00:00:00'"), 1292);
  });

  native("MYF-07: TIMESTAMP conversions read time_zone", async (client) => {
    for (const [from, to, value] of [
      ["TIMESTAMP NULL", "DATETIME", "'2020-01-01 12:00:00'"],
      ["TIMESTAMP NULL", "VARCHAR(30)", "'2020-01-01 12:00:00'"],
      ["DATETIME", "TIMESTAMP NULL", "'2020-01-01 12:00:00'"],
      ["VARCHAR(30)", "TIMESTAMP NULL", "'2020-01-01 12:00:00'"],
    ] as const) {
      const results: string[] = [];
      for (const zone of ["+00:00", "+05:00"]) {
        await client.query("SET time_zone = '+00:00'");
        await client.query("DROP TABLE IF EXISTS t");
        await client.query(`CREATE TABLE t (c ${from})`);
        await client.query(`INSERT INTO t VALUES (${value})`);
        await client.query(`SET time_zone = '${zone}'`);
        await client.query(`ALTER TABLE t MODIFY c ${to}`);
        await client.query("SET time_zone = '+00:00'");
        results.push(await valueOf(client, textRead));
      }
      assert.notEqual(results[0], results[1], `${from} → ${to}`);
    }
  });

  native("MYF-07: a TIME takes the current date", async (client) => {
    for (const to of ["DATE", "DATETIME", "TIMESTAMP NULL"]) {
      await client.query("DROP TABLE IF EXISTS t");
      await client.query("CREATE TABLE t (c TIME)");
      await client.query("INSERT INTO t VALUES ('12:00:00')");
      // A fixed clock shows the date in the result.
      await client.query("SET timestamp = 981158400");
      await client.query(`ALTER TABLE t MODIFY c ${to}`);
      await client.query("SET timestamp = DEFAULT");
      assert.match(await valueOf(client, textRead), /^2001-02-03/, to);
    }
  });

  native("MYF-07: the generated fallbacks of value types are stored", async (client) => {
    // The first row of each case does not convert.
    for (const [from, to, literal, rows] of [
      ["DATETIME(6)", "DATE", "2020-01-02", ["'9999-12-31 23:59:59.9'"]],
      ["DATETIME(6)", "DATETIME(1)", "2020-01-02 00:00:00.5", ["'9999-12-31 23:59:59.99'"]],
      ["VARCHAR(40)", "DATE", "2020-01-02", ["'2020-02-30'", "'2021-03-04'"]],
      ["VARCHAR(40)", "TIME(3)", "-100:00:00.500", ["'x'"]],
      ["VARCHAR(40)", "YEAR", 0, ["'x'", "'2001'"]],
      ["INT", "YEAR", 1999, ["100", "2001"]],
      ["DATE", "VARCHAR(10) CHARACTER SET latin1", "2020-01-02", []],
      ["DATETIME", "VARCHAR(10)", "2020-01-02 00:00:00", []],
      ["YEAR", "TINYINT", 0, ["2001", "0"]],
      ["VARBINARY(9)", "VARBINARY(2)", "ab", ["'abc'", "'x'"]],
      ["BLOB", "BINARY(2)", "ab", ["'abc'", "'xy'"]],
      ["VARCHAR(9)", "VARBINARY(2)", "ab", ["'abc'", "'x'"]],
      ["VARBINARY(9)", "VARCHAR(2) CHARACTER SET latin1", "ab", ["'abc'", "'x'"]],
      ["VARCHAR(40)", "JSON", '{"b": 1, "aa": [1.5, "é"]}', ["'{'", "'[1]'"]],
      ["JSON", "VARCHAR(5)", '"ab"', [String.raw`'\"abcdef\"'`, "'1'"]],
    ] as const) {
      if (rows.length === 0) {
        continue;
      }
      const table = (type: string) => `CREATE TABLE t (i INT NOT NULL, c ${type}, PRIMARY KEY (i))`;
      const label = `${from} → ${to}`;
      await client.query("DROP TABLE IF EXISTS t");
      await client.query(table(from));
      for (const [index, value] of rows.entries()) {
        await client.query(`INSERT INTO t VALUES (${index}, ${value})`);
      }
      const conversion = typeConversion({
        after: { column: columnOf(to) },
        before: { column: columnOf(from) },
      });
      assert.ok(typeof conversion === "object" && conversion.convertible, label);
      const script = migrationScript(modelOf(table(from)), modelOf(table(to)), {
        "t.c:failure": { fallback: { literal } },
        ...(conversion.kept ? { "t.c:loss": { action: "accept_loss" } } : {}),
      });
      for (const statement of scriptStatements(script)) {
        await client.query(statement);
      }
      const [found] = await client.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS n FROM t WHERE i = 0 AND c = ${
          to === "JSON" ? "CAST(? AS JSON)" : to.startsWith("BINARY") ? "CAST(? AS BINARY(2))" : "?"
        }`,
        [literal],
      );
      assert.equal(Number(found[0]!["n"]), 1, label);
    }
  });
};

// ---------------------------------------------------------------------------
// Every classified pair, through the generated script.

/** A column type of each modelled name, two where its parameters change values. */
export const modelledTypes: Readonly<Record<TypeNameKey, readonly string[]>> = {
  bigint: ["BIGINT"],
  binary: ["BINARY(3)", "BINARY(9)"],
  blob: ["BLOB"],
  boolean: ["BOOLEAN"],
  char: ["CHAR(3)", "CHAR(9)"],
  date: ["DATE"],
  datetime: ["DATETIME", "DATETIME(6)"],
  decimal: ["DECIMAL(5, 2)", "DECIMAL(20, 0)"],
  double: ["DOUBLE"],
  enum: ["ENUM('a', 'b')", "ENUM('a')"],
  float: ["FLOAT"],
  int: ["INT", "INT UNSIGNED"],
  json: ["JSON"],
  longblob: ["LONGBLOB"],
  longtext: ["LONGTEXT"],
  mediumblob: ["MEDIUMBLOB"],
  mediumint: ["MEDIUMINT"],
  mediumtext: ["MEDIUMTEXT"],
  set: ["SET('a', 'b')", "SET('a')"],
  smallint: ["SMALLINT"],
  text: ["TEXT", "TEXT CHARACTER SET latin1"],
  time: ["TIME", "TIME(6)"],
  timestamp: ["TIMESTAMP", "TIMESTAMP(6)"],
  tinyblob: ["TINYBLOB"],
  tinyint: ["TINYINT"],
  tinytext: ["TINYTEXT"],
  varbinary: ["VARBINARY(9)"],
  varchar: ["VARCHAR(9)", "VARCHAR(300)"],
  year: ["YEAR"],
};

/** The values of a column of `type`, as SQL; the server refuses those the type cannot hold. */
const rowsOf = (type: string): readonly string[] => {
  const column = type.split(/[ (]/)[0]!;
  const long = column === "LONGTEXT" || column === "LONGBLOB";
  if (numbers.includes(type) || column === "DECIMAL") {
    // FLOAT writes 6 digits: the last two read as `100` and `1`.
    return [
      ...integerValues,
      ...decimalValues,
      ...floatValues,
      "100.00001e0",
      "1.0000001e0",
      "NULL",
    ];
  }
  if (/BINARY|BLOB/.test(column)) {
    return [
      ...binaryValues,
      `CONCAT(${repeated("a", 65_535)}, ' ')`,
      ...(long ? [repeated("a", 16_777_216)] : []),
    ];
  }
  switch (column) {
    case "DATE":
      return dates;
    case "DATETIME":
      return datetimes;
    case "TIMESTAMP":
      return timestamps;
    case "TIME":
      return times;
    case "YEAR":
      return years;
    case "JSON":
      return [
        ...jsonValues,
        `JSON_QUOTE(${repeated("a", 70_000)})`,
        `JSON_QUOTE(${repeated("a", 16_777_216)})`,
      ];
    default:
      return [
        ...textValues,
        repeated("é", 9),
        repeated("😀", 3),
        `CONCAT(${repeated("a", 300)}, ' ')`,
        ...[...commonSpellings, ...temporalTexts, ...documents].map(spelledValue),
        ...["b", "a,b", "b,a", "a,a"].map(quote),
        ...(column === "TEXT" || column === "MEDIUMTEXT" || long ? longValues : []),
        ...(long ? [repeated("a", 16_777_216)] : []),
      ];
  }
};

/** Literals tried as the fallback of a change; `validateFallback` says which one it accepts. */
const literals = [
  true,
  false,
  "1.5",
  "abc",
  "abcdefghi",
  0,
  1,
  2001,
  "1",
  "a",
  "ab",
  "2020-01-02",
  "2020-01-02 00:00:00",
  "2020-01-02 00:00:00.000000",
  "12:00:00",
  "12:00:00.000000",
  '{"a": 1}',
] as const;

const dated = ["DATE", "DATETIME", "DATETIME(6)"];
const short = ["CHAR(3)", "CHAR(9)", "VARCHAR(9)"];

/**
 * Pairs whose loss guard no value fails: the server writes every DOUBLE as a text that reads back,
 * and no value of the source both converts and loses (9 bytes into 3, or a date or time in 3
 * characters).
 */
const neverLossy = (from: string, to: string): boolean =>
  (from === "DOUBLE" && /CHAR|TEXT/.test(to)) ||
  (from === "BINARY(9)" && to === "BINARY(3)") ||
  (from === "CHAR(3)" && [...dated, "TIME", "TIME(6)"].includes(to));

/** Pairs no literal is a value of both types of: the texts of one are too long for the other. */
const noLiteral = new Set([
  ...[...dated, "TIME(6)"].flatMap((from) => short.map((to) => `${from} → ${to}`)),
  ...short.flatMap((from) => [...dated, "TIME(6)"].map((to) => `${from} → ${to}`)),
  ...["BINARY(9)", "TIME", "DECIMAL(5, 2)", "YEAR"].map((from) => `${from} → CHAR(3)`),
  ...["TIME", "YEAR", "DECIMAL(5, 2)", "BINARY(9)"].map((to) => `CHAR(3) → ${to}`),
  "BINARY(9) → BINARY(3)",
]);

const tableOf = (type: string) => `CREATE TABLE t (i INT NOT NULL, c ${type}, PRIMARY KEY (i))`;

/** A read of `c` that shows every byte or digit of a value of `type`. */
const exact = (type: string) => (floats.includes(type) ? read(type) : shown(type));

const contentOf = async (client: Connection, type: string): Promise<unknown> => {
  const [table] = await client.query<RowDataPacket[]>("SHOW CREATE TABLE t");
  const [rows] = await client.query<RowDataPacket[]>(
    `${exact(type).replace("SELECT ", "SELECT i, MD5(").replace(" AS v", ") AS v")} ORDER BY i`,
  );
  return { rows, table: table[0]!["Create Table"] };
};

/** The values of `from` that the server stores, one per row of table `s`. */
const seedSource = async (client: Connection, from: string): Promise<void> => {
  await client.query(tableOf(from).replace("TABLE t", "TABLE s"));
  let count = 0;
  for (const value of rowsOf(from)) {
    if ((await errnoOf(client, `INSERT INTO s VALUES (${count}, ${value})`)) === undefined) {
      count += 1;
    }
  }
};

/** `to` with a charset where `from` declares one: a column that loses it is refused. */
const declaredTarget = (from: string, to: string): string =>
  from.includes("CHARACTER SET") && /^(CHAR|VARCHAR|\w*TEXT|ENUM|SET)\b/.test(to)
    ? `${to.split(" CHARACTER SET")[0]} CHARACTER SET utf8mb4`
    : to;

const checkScripts = async (
  client: Connection,
  from: string,
  targets: readonly string[],
): Promise<void> => {
  const failures: Failure[] = [];
  const before = modelOf(tableOf(from));
  await seedSource(client, from);
  const seed = async () => {
    await client.query("DROP TABLE IF EXISTS t");
    await client.query("CREATE TABLE t LIKE s");
    await client.query("INSERT INTO t SELECT * FROM s");
  };
  await seed();
  const source = await contentOf(client, from);
  for (const to of targets) {
    const target = declaredTarget(from, to);
    const after = modelOf(tableOf(target));
    const change = {
      after: { column: after.tables[0]!.columns[1]!, schema: after, table: after.tables[0]! },
      before: { column: before.tables[0]!.columns[1]!, schema: before, table: before.tables[0]! },
    };
    const classification = typeChange.classify(change);
    if (classification === undefined || classification === "lossless") {
      continue;
    }
    const label = `${from} → ${to}`;
    const guards = scriptStatements(
      migrationScript(before, after, {
        "t.c:failure": { action: "accept_failure" },
        "t.c:loss": { action: "guard" },
      }),
    ).filter((statement) => statement.startsWith("ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_"));
    assert.equal(guards.length, classification === "both" ? 2 : 1, label);
    let aborted = true;
    for (const [index, guard] of guards.entries()) {
      const errno = await errnoOf(client, guard);
      // The loss guard is the last one.
      const vacuous =
        neverLossy(from, to) && index === guards.length - 1 && classification !== "may_fail";
      if (vacuous && errno === undefined) {
        aborted = false;
      } else if (errno !== 3819) {
        failures.push({ case: `${label}: ${guard.slice(0, 200)}`, found: errno ?? "passed" });
        aborted = false;
      }
    }
    // A failed statement has no effect, so the next pair reads the same table.
    if (aborted) {
      assert.deepEqual(await contentOf(client, from), source, label);
    } else {
      await seed();
    }
    if (classification === "may_lose") {
      continue;
    }
    const literal = literals.find(
      (item) =>
        typeChange.validateFallback(change, item) === undefined &&
        fallbackPath(typeOf(change.before.column), typeOf(change.after.column), item) === "update",
    );
    if (literal === undefined) {
      if (!noLiteral.has(label)) {
        failures.push({ case: label, found: "no literal is accepted" });
      }
      continue;
    }
    const statements = scriptStatements(
      migrationScript(before, after, {
        "t.c:failure": { fallback: { literal } },
        "t.c:loss": { action: "accept_loss" },
      }),
    );
    const update = statements.find((statement) => statement.startsWith("UPDATE t SET c = "));
    assert.ok(update, label);
    await seed();
    const [failing] = await client.query<RowDataPacket[]>(
      `SELECT i FROM t WHERE ${update.slice(update.indexOf(" WHERE ") + " WHERE ".length)}`,
    );
    assert.ok(failing.length > 0, `${label}: no failing row`);
    let failed: number | undefined;
    for (const statement of statements) {
      failed ??= await errnoOf(client, statement);
    }
    if (failed !== undefined) {
      failures.push({ case: `${label}: fallback ${literal}`, found: failed });
    } else {
      await client.query("DROP TABLE IF EXISTS r");
      await client.query(`CREATE TABLE r (c ${target})`);
      await client.query("INSERT INTO r VALUES (?)", [literal]);
      const written = await valueOf(client, exact(to).replace("FROM t", "FROM r"));
      const [found] = await client.query<RowDataPacket[]>(
        `${exact(to).replace("SELECT ", "SELECT i, ")} WHERE i IN (?)`,
        [failing.map(({ i }) => i)],
      );
      const others = found.filter(({ v }) => String(v) !== written);
      if (found.length !== failing.length || others.length > 0) {
        failures.push({ case: `${label}: fallback ${literal}`, found: others.slice(0, 3) });
      }
    }
    await seed();
  }
  assert.deepEqual(failures.slice(0, 40), [], `${failures.length} mismatches`);
};

/** Literals tried as fallbacks that the source type cannot hold. */
const fillLiterals = [
  ...literals,
  7,
  -1,
  0.5,
  100,
  1000,
  1999,
  99999,
  3000000000,
  1e19,
  "c",
  "a,c",
  "é",
  "007",
  "1.50",
  "n/a",
  "99999",
  '"ab"',
] as const;

/**
 * For each literal that the source type cannot hold, the generated fill into a column of the target
 * type stores for each convertible value what the strict `MODIFY` stores, the literal elsewhere,
 * and keeps `NULL`; then the whole script runs and leaves the same column.
 */
const checkFills = async (
  client: Connection,
  from: string,
  targets: readonly string[],
): Promise<void> => {
  const failures: Failure[] = [];
  const before = modelOf(tableOf(from));
  await seedSource(client, from);
  const copy = async (name: string) => {
    await client.query(`DROP TABLE IF EXISTS ${name}`);
    await client.query(`CREATE TABLE ${name} LIKE s`);
    await client.query(`INSERT INTO ${name} SELECT * FROM s`);
  };
  const stored = async (to: string, table: string) => {
    const [rows] = await client.query<RowDataPacket[]>(
      `${exact(to).replace("SELECT ", "SELECT i, MD5(").replace(" AS v", ") AS v").replace("FROM t", `FROM ${table}`)} ORDER BY i`,
    );
    return rows.map(({ i, v }) => [Number(i), v === null ? null : String(v)] as const);
  };
  for (const to of targets) {
    const target = declaredTarget(from, to);
    const after = modelOf(tableOf(target));
    const change = {
      after: { column: after.tables[0]!.columns[1]!, schema: after, table: after.tables[0]! },
      before: { column: before.tables[0]!.columns[1]!, schema: before, table: before.tables[0]! },
    };
    const conversion = typeConversion(change);
    if (
      typeChange.classify(change) === undefined ||
      typeof conversion !== "object" ||
      !conversion.convertible
    ) {
      continue;
    }
    const [fromType, toType] = [typeOf(change.before.column), typeOf(change.after.column)];
    const filled = fillLiterals.filter(
      (literal) =>
        typeChange.validateFallback(change, literal) === undefined &&
        fallbackPath(fromType, toType, literal) === "fill",
    );
    if (filled.length === 0) {
      continue;
    }
    const label = `${from} → ${to}`;
    const convertible = Effect.runSync(familyGrammar.expression.encode(conversion.convertible));
    const [refused] = await client.query<RowDataPacket[]>(
      `SELECT i FROM s WHERE NOT (${convertible}) ORDER BY i`,
    );
    const failing = new Set(refused.map(({ i }) => Number(i)));
    await copy("m");
    await client.query(`DELETE FROM m WHERE NOT (${convertible})`);
    const modified = await errnoOf(client, `ALTER TABLE m MODIFY c ${target}`);
    if (modified !== undefined) {
      failures.push({ case: `${label}: MODIFY`, found: modified });
      continue;
    }
    const expected = new Map(await stored(to, "m"));
    let script: readonly string[] | undefined;
    for (const literal of filled) {
      const statements = scriptStatements(
        migrationScript(before, after, {
          "t.c:failure": { fallback: { literal } },
          "t.c:loss": { action: "accept_loss" },
        }),
      );
      script ??= statements;
      await copy("t");
      let failed: number | undefined;
      for (const statement of statements) {
        failed ??= await errnoOf(client, statement);
      }
      if (failed !== undefined) {
        failures.push({ case: `${label}: fill ${literal}`, found: failed });
        continue;
      }
      await client.query("DROP TABLE IF EXISTS r");
      await client.query(`CREATE TABLE r (i INT, c ${target})`);
      await client.query("INSERT INTO r VALUES (0, ?)", [literal]);
      const [[, written]] = (await stored(to, "r")) as [readonly [number, string | null]];
      const wrong = (await stored(to, "t")).filter(
        ([i, value]) => value !== (failing.has(i) ? written : expected.get(i)),
      );
      if (wrong.length > 0) {
        failures.push({ case: `${label}: fill ${literal}`, found: wrong.slice(0, 3) });
      }
    }
  }
  assert.deepEqual(failures.slice(0, 80), [], `${failures.length} mismatches`);
};

const registerScriptProbes = (
  native: (name: string, body: (client: Connection) => Promise<void>) => void,
): void => {
  const types = Object.values(modelledTypes).flat();
  const fillTargets = [
    ...types,
    "ENUM('a', 'c')",
    "ENUM('é') CHARACTER SET latin1",
    "SET('a', 'c')",
    "VARCHAR(3) CHARACTER SET latin1",
  ];
  for (const from of types) {
    native(`MYF-07: the generated guards and fallbacks of changes from ${from}`, (client) =>
      checkScripts(client, from, types),
    );
    native(`MYF-09: the generated fills of changes from ${from}`, (client) =>
      checkFills(client, from, fillTargets),
    );
  }
  const latin = "VARCHAR(9) CHARACTER SET latin1";
  native(`MYF-09: the generated fills of changes from ${latin}`, (client) =>
    checkFills(client, latin, fillTargets),
  );
};

const registerFillLayoutProbes = (
  native: (name: string, body: (client: Connection) => Promise<void>) => void,
): void => {
  native(
    "MYF-09: a loss guard fails before the fill, which keeps the ON UPDATE columns",
    async (client) => {
      const table = (type: string) =>
        `CREATE TABLE t (i INT PRIMARY KEY, n ${type}, at DATETIME NULL ON UPDATE CURRENT_TIMESTAMP)`;
      const script = scriptStatements(
        migrationScript(modelOf(table("VARCHAR(5)")), modelOf(table("INT")), {
          "t.n:failure": { fallback: { literal: 999999 } },
          "t.n:loss": { action: "guard" },
        }),
      );
      const update = script.findIndex((statement) => statement.startsWith("UPDATE "));
      const guard = script.findIndex((statement) => statement.includes("__uncutsql_guard_1"));
      assert.ok(guard >= 0 && guard < update, script.join("\n"));
      await client.query(table("VARCHAR(5)"));
      await client.query("INSERT INTO t VALUES (1, '1.5', '2020-01-01'), (2, 'abc', '2020-01-01')");
      for (const statement of script.slice(0, guard)) {
        await client.query(statement);
      }
      assert.equal(await errnoOf(client, script[guard]!), 3819);
      await client.query("UPDATE t SET __uncutsql_old_n = '2', at = at WHERE i = 1");
      for (const statement of script.slice(guard)) {
        await client.query(statement);
      }
      const [rows] = await client.query<RowDataPacket[]>(
        "SELECT CAST(n AS CHAR) AS n, CAST(at AS CHAR) AS at FROM t ORDER BY i",
      );
      assert.deepEqual(
        rows.map(({ at, n }) => [n, at]),
        [
          ["2", "2020-01-01 00:00:00"],
          ["999999", "2020-01-01 00:00:00"],
        ],
      );
      const [checks] = await client.query<RowDataPacket[]>(
        "SELECT * FROM information_schema.check_constraints WHERE constraint_schema = DATABASE()",
      );
      assert.equal(checks.length, 0);
    },
  );
};

export const registerTypeChangeProbes = (server: NativeServer, driverSqlMode: string): void => {
  const native = (name: string, body: (client: Connection) => Promise<void>): void => {
    test(name, { skip: server.skip }, () =>
      server.withDatabase(async (client) => {
        await client.query(`SET SESSION sql_mode = '${driverSqlMode}'`);
        await body(client);
      }),
    );
  };

  registerTextProbes(native);
  registerMemberProbes(native);
  registerNumberTextProbes(native);
  registerValueProbes(native);
  registerScriptProbes(native);
  registerFillLayoutProbes(native);

  for (const from of numbers) {
    native(`MYF-07: guard predicates match MODIFY from ${from}`, async (client) => {
      const values = [
        ...(floats.includes(from)
          ? floatValues
          : decimals.includes(from)
            ? [...decimalValues, ...integerValues]
            : integerValues),
        "NULL",
      ];
      const failures: Failure[] = [];
      for (const to of numbers) {
        const same = from === to || (from === "BOOLEAN" && to === "TINYINT");
        if (!same && !(from === "TINYINT" && to === "BOOLEAN")) {
          await checkPair(client, from, to, values, failures);
        }
      }
      assert.deepEqual(failures.slice(0, 40), [], `${failures.length} mismatches`);
    });
  }

  native("MYF-07: a generated destination is recomputed, not converted", async (client) => {
    for (const storage of ["STORED", "VIRTUAL"]) {
      await client.query("DROP TABLE IF EXISTS t");
      await client.query(
        `CREATE TABLE t (a INT, c BIGINT GENERATED ALWAYS AS (a * 1000) ${storage})`,
      );
      await client.query("INSERT INTO t (a) VALUES (7)");
      await client.query(
        `ALTER TABLE t MODIFY c SMALLINT GENERATED ALWAYS AS (a * 100) ${storage}`,
      );
      assert.equal(await valueOf(client, "SELECT CAST(c AS CHAR) AS v FROM t"), "700");
    }
  });

  native("MYF-07: a fallback replaces exactly the values that do not convert", async (client) => {
    for (const [from, to] of [
      ["BIGINT", "INT"],
      ["INT UNSIGNED", "TINYINT"],
      ["INT", "BOOLEAN"],
      ["BIGINT", "DECIMAL(5, 0)"],
      ["DECIMAL(22, 1)", "DECIMAL(5, 2)"],
      ["DECIMAL(65, 30)", "BIGINT UNSIGNED"],
      ["DOUBLE", "INT"],
      ["DOUBLE", "FLOAT"],
      ["FLOAT", "SMALLINT"],
      ["VARCHAR(10)", "VARCHAR(3)"],
      ["TEXT", "TINYTEXT"],
      ["VARCHAR(10)", "CHAR(3)"],
      ["TEXT", "VARCHAR(3)"],
      ["VARCHAR(300)", "TINYTEXT"],
      ["VARCHAR(10) CHARACTER SET utf8mb4", "VARCHAR(10) CHARACTER SET latin1"],
      ["TINYTEXT CHARACTER SET latin1", "TINYTEXT CHARACTER SET utf8mb4"],
    ] as const) {
      const textual = /CHAR|TEXT/.test(to);
      const literal = textual ? "z" : to === "BOOLEAN" ? true : 1;
      const strict =
        (isVarchar(from) && isVarchar(to)) || (/^\w*TEXT/.test(from) && /^\w*TEXT/.test(to));
      const table = (type: string) =>
        `CREATE TABLE t (i INT NOT NULL, c ${type}, at TIMESTAMP NULL ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (i))`;
      const values = textual
        ? textValues
        : floats.includes(from)
          ? floatValues
          : decimals.includes(from)
            ? decimalValues
            : integerValues;
      const sql = textual ? `'${literal}'` : String(literal);
      await client.query("DROP TABLE IF EXISTS t");
      await client.query(`CREATE TABLE t (c ${to})`);
      await client.query(`INSERT INTO t VALUES (${sql})`);
      const written = await valueOf(client, read(to));
      // What each stored value becomes when the server converts it alone.
      const expected: { at: string; c: string | null; i: number }[] = [];
      const stored: string[] = [];
      let replaced = 0;
      for (const value of new Set([...values, "NULL"])) {
        await client.query("DROP TABLE IF EXISTS t");
        await client.query(`CREATE TABLE t (c ${from})`);
        if ((await errnoOf(client, `INSERT INTO t VALUES (${value})`)) !== undefined) {
          continue;
        }
        const source = await valueOf(client, read(from));
        const refused = (await errnoOf(client, `ALTER TABLE t MODIFY c ${to}`)) !== undefined;
        const converted = refused ? "" : await valueOf(client, read(to));
        const fails =
          refused ||
          (textual && !passes(strict, source, converted)) ||
          (source !== "null" &&
            floats.includes(from) &&
            !floats.includes(to) &&
            !decimals.includes(to) &&
            invented(source, converted));
        replaced += fails ? 1 : 0;
        stored.push(value);
        expected.push({
          at: "2001-02-03 04:05:06",
          c: fails ? written : converted === "null" ? null : converted,
          i: stored.length,
        });
      }
      assert.ok(replaced > 0, `${from} → ${to} has no failing value`);
      await client.query("DROP TABLE IF EXISTS t");
      await client.query(table(from));
      for (const [index, value] of stored.entries()) {
        await client.query(`INSERT INTO t VALUES (${index + 1}, ${value}, '2001-02-03 04:05:06')`);
      }
      const conversion = typeConversion({
        after: { column: columnOf(to) },
        before: { column: columnOf(from) },
      });
      assert.ok(typeof conversion === "object");
      const script = migrationScript(modelOf(table(from)), modelOf(table(to)), {
        "t.c:failure": { fallback: { literal } },
        ...(conversion.kept ? { "t.c:loss": { action: "accept_loss" } } : {}),
      });
      for (const statement of scriptStatements(script)) {
        await client.query(statement);
      }
      const [rows] = await client.query<RowDataPacket[]>(
        `SELECT i, CAST(${floats.includes(to) ? "CAST(c AS DOUBLE)" : "c"} AS CHAR) AS c, CAST(at AS CHAR) AS at FROM t ORDER BY i`,
      );
      assert.deepEqual(
        rows.map(({ at, c, i }) => ({ at, c, i })),
        expected,
        `${from} → ${to}`,
      );
    }
  });

  native(
    "MYF-07: a fallback must satisfy the CHECK of the table before the change",
    async (client) => {
      await client.query("DROP TABLE IF EXISTS t");
      await client.query("CREATE TABLE t (c BIGINT, CHECK (c > 0))");
      await client.query("INSERT INTO t VALUES (3000000000)");
      const update = (literal: number) =>
        `UPDATE t SET c = ${literal} WHERE NOT (c >= -2147483648 AND c <= 2147483647)`;
      assert.equal(await errnoOf(client, update(0)), 3819);
      assert.equal(await errnoOf(client, update(1)), undefined);
      const [rows] = await client.query<RowDataPacket[]>("SELECT c FROM t");
      assert.deepEqual(
        rows.map(({ c }) => Number(c)),
        [1],
      );
    },
  );

  native("MYF-07: the generated script guards and converts, renames included", async (client) => {
    const before = "CREATE TABLE a (n BIGINT, d DOUBLE, id INT NOT NULL, PRIMARY KEY (id))";
    const after =
      "CREATE TABLE b (m INT, d FLOAT, id TINYINT NOT NULL AUTO_INCREMENT, PRIMARY KEY (id))";
    const script = migrationScript(modelOf(before), modelOf(after), {
      a: { action: "rename", target: "b" },
      "a.d:failure": { action: "accept_failure" },
      "a.d:loss": { action: "guard" },
      "a.id:failure": { action: "accept_failure" },
      "a.n": { action: "rename", target: "m" },
      "a.n:failure": { action: "accept_failure" },
    });
    await client.query(before);
    await client.query("INSERT INTO a VALUES (5, 0.5, 1)");
    for (const statement of scriptStatements(script)) {
      await client.query(statement);
    }
    const [rows] = await client.query<RowDataPacket[]>("SELECT m, d, id FROM b");
    assert.deepEqual(rows, [{ d: 0.5, id: 1, m: 5 }]);
  });

  native("MYF-07: the generated script of text and charset changes runs", async (client) => {
    const before = "CREATE TABLE t (l VARCHAR(9), m TEXT, c VARCHAR(9))";
    const after =
      "CREATE TABLE t (l VARCHAR(5) CHARACTER SET latin1, m TINYTEXT CHARACTER SET utf8mb3, c CHAR(5))";
    const script = migrationScript(modelOf(before), modelOf(after), {
      "t.c:failure": { fallback: { literal: "x" } },
      "t.c:loss": { action: "guard" },
      "t.l:failure": { action: "accept_failure" },
      "t.m:failure": { action: "accept_failure" },
    });
    await client.query(before);
    await client.query("INSERT INTO t VALUES ('é€', 'é日', 'too long')");
    for (const statement of scriptStatements(script)) {
      await client.query(statement);
    }
    const [rows] = await client.query<RowDataPacket[]>("SELECT l, m, c FROM t");
    assert.deepEqual(rows, [{ c: "x", l: "é€", m: "é日" }]);
  });
};
