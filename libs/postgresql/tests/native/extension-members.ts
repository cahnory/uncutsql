// `ALTER EXTENSION … ADD | DROP` of every modelled member kind (ADR 0061 Decisions 13.3, 13.6 and
// 13.7, PGO-11-3) against PostgreSQL 18.7: the `pg_depend` rows of deptype `e` after `ADD` and
// after `DROP` are the members the model records, the refusals carry PostgreSQL's SQLSTATE and
// message, and `DROP EXTENSION`, `DROP SCHEMA … CASCADE` and `SET SCHEMA` leave the catalog the
// replay gives, written back as SQL. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";

import type { DiffDiagnostic } from "@uncutsql/core";

import { memberOfKey } from "../../src/model/identity.ts";
import {
  catalogBase,
  catalogCases,
  memberBase,
  memberCases,
} from "../fixtures/extension-member-cases.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

type Client = { query: (sql: string) => Promise<{ rows: unknown[] }> };

/** The members of the two extensions that `memberBase` declares, as `pg_depend` records them. */
const dependRows = async (client: Client) =>
  (
    await client.query(
      `SELECT pg_describe_object(d.classid, d.objid, d.objsubid) AS object, e.extname AS extension
      FROM pg_depend d JOIN pg_extension e ON e.oid = d.refobjid
      WHERE d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e'
        AND e.extname IN ('citext', 'hstore') ORDER BY 1, 2`,
    )
  ).rows as { extension: string; object: string }[];

/** Refusals: the statements after `memberBase`, PostgreSQL's SQLSTATE and the model's code. */
const refusals: readonly (readonly [sql: string, state: string, code: string])[] = [
  ["ALTER EXTENSION citext ADD TABLE nope", "42P01", "UndeclaredTable"],
  ["ALTER EXTENSION nope ADD TABLE t", "42704", "UndeclaredExtension"],
  [
    "ALTER EXTENSION citext ADD TABLE t; ALTER EXTENSION hstore ADD TABLE t",
    "55000",
    "IncompatibleChange",
  ],
  [
    "ALTER EXTENSION citext ADD TABLE t; ALTER EXTENSION citext ADD TABLE t",
    "55000",
    "IncompatibleChange",
  ],
  ["ALTER EXTENSION citext DROP TABLE t", "55000", "IncompatibleChange"],
  [
    "ALTER EXTENSION citext ADD TABLE t; ALTER EXTENSION hstore DROP TABLE t",
    "55000",
    "IncompatibleChange",
  ],
  ["ALTER EXTENSION citext ADD VIEW t", "42809", "WrongObjectKind"],
  ["ALTER EXTENSION citext ADD TABLE v", "42809", "WrongObjectKind"],
  ["ALTER EXTENSION citext ADD MATERIALIZED VIEW v", "42809", "WrongObjectKind"],
  ["ALTER EXTENSION citext ADD SEQUENCE t", "42809", "WrongObjectKind"],
  ["ALTER EXTENSION citext ADD DOMAIN ty", "42809", "WrongObjectKind"],
  ["ALTER EXTENSION citext ADD PROCEDURE f(int)", "42809", "WrongObjectKind"],
  ["ALTER EXTENSION citext ADD FUNCTION nope()", "42883", "UndeclaredFunction"],
  ["ALTER EXTENSION citext ADD SCHEMA public", "55000", "IncompatibleChange"],
  ["ALTER EXTENSION citext ADD TYPE citext", "55000", "IncompatibleChange"],
  ["ALTER EXTENSION hstore ADD FUNCTION citext_cmp(citext, citext)", "55000", "IncompatibleChange"],
  ["ALTER EXTENSION citext ADD TABLE o.x; DROP TABLE o.x", "2BP01", "DependentObject"],
  ["ALTER EXTENSION citext ADD VIEW v; DROP VIEW v", "2BP01", "DependentObject"],
  [
    "ALTER EXTENSION citext ADD MATERIALIZED VIEW mv; DROP MATERIALIZED VIEW mv",
    "2BP01",
    "DependentObject",
  ],
  ["ALTER EXTENSION citext ADD SEQUENCE q; DROP SEQUENCE q", "2BP01", "DependentObject"],
  ["ALTER EXTENSION citext ADD FUNCTION f(int); DROP FUNCTION f(int)", "2BP01", "DependentObject"],
  [
    "ALTER EXTENSION citext ADD PROCEDURE pr(int); DROP PROCEDURE pr(int)",
    "2BP01",
    "DependentObject",
  ],
  [
    "ALTER EXTENSION citext ADD AGGREGATE ag(int); DROP AGGREGATE ag(int)",
    "2BP01",
    "DependentObject",
  ],
  ["ALTER EXTENSION citext ADD TYPE ty; DROP TYPE ty", "2BP01", "DependentObject"],
  ["ALTER EXTENSION citext ADD DOMAIN dm; DROP DOMAIN dm", "2BP01", "DependentObject"],
  ["ALTER EXTENSION citext ADD COLLATION co; DROP COLLATION co", "2BP01", "DependentObject"],
  [
    "ALTER EXTENSION citext ADD EVENT TRIGGER et; DROP EVENT TRIGGER et",
    "2BP01",
    "DependentObject",
  ],
  ["ALTER EXTENSION citext ADD SCHEMA o; DROP SCHEMA o CASCADE", "2BP01", "DependentObject"],
  ["ALTER EXTENSION citext ADD TABLE t; DROP EXTENSION citext", "2BP01", "DependentObject"],
  [
    "ALTER EXTENSION citext ADD TABLE o.x; ALTER EXTENSION citext SET SCHEMA s",
    "0A000",
    "IncompatibleChange",
  ],
  [
    "ALTER EXTENSION citext ADD SCHEMA s; ALTER EXTENSION citext SET SCHEMA s",
    "55000",
    "IncompatibleChange",
  ],
];

/** Scripts after `memberBase` and members whose catalog the replay, written back, must reproduce. */
const members = `ALTER EXTENSION citext ADD TABLE t; ALTER EXTENSION citext ADD VIEW v;
ALTER EXTENSION citext ADD MATERIALIZED VIEW mv; ALTER EXTENSION citext ADD SEQUENCE q;
ALTER EXTENSION citext ADD FUNCTION f(int); ALTER EXTENSION citext ADD TYPE ty;
ALTER EXTENSION citext ADD DOMAIN dm; ALTER EXTENSION citext ADD COLLATION co;
ALTER EXTENSION hstore ADD TYPE comp; ALTER EXTENSION hstore ADD AGGREGATE ag(int);
ALTER EXTENSION hstore ADD PROCEDURE pr(int);`;

const scripts: readonly string[] = [
  members,
  `${members} ALTER EXTENSION citext DROP VIEW v; ALTER EXTENSION hstore DROP TYPE comp`,
  `${members} ALTER EXTENSION citext SET SCHEMA s`,
  `${members} ALTER EXTENSION citext SET SCHEMA s; ALTER EXTENSION citext SET SCHEMA public`,
  `${members} ALTER TABLE t RENAME TO t2; ALTER FUNCTION f(int) SET SCHEMA s; ALTER TYPE ty RENAME TO ty2`,
  `${members} DROP EXTENSION hstore`,
  `ALTER EXTENSION citext ADD TABLE t; ALTER EXTENSION citext ADD VIEW v; ALTER EXTENSION citext ADD MATERIALIZED VIEW mv; DROP EXTENSION citext`,
  `ALTER EXTENSION citext ADD TABLE t; CREATE VIEW w AS SELECT a FROM t; DROP EXTENSION citext CASCADE`,
  `ALTER EXTENSION citext ADD VIEW v; DROP TABLE t CASCADE`,
  `ALTER EXTENSION citext ADD SCHEMA o; DROP TABLE o.x; DROP EXTENSION citext`,
  `ALTER EXTENSION citext ADD SCHEMA o; ALTER EXTENSION citext SET SCHEMA s`,
  `ALTER EXTENSION citext ADD EVENT TRIGGER et; DROP EXTENSION citext`,
  `CREATE SCHEMA e; CREATE EXTENSION pg_trgm SCHEMA e; CREATE TABLE e.m (a int); ALTER EXTENSION pg_trgm ADD TABLE e.m; ALTER EXTENSION pg_trgm ADD TABLE t; DROP SCHEMA e CASCADE`,
];

/** The rows that `ALTER EXTENSION … ADD` added to `pg_depend`, after `before`. */
const addedRows = async (client: Client, before: Awaited<ReturnType<typeof dependRows>>) =>
  (await dependRows(client))
    .filter(
      (row) => !before.some((one) => one.object === row.object && one.extension === row.extension),
    )
    .map((row) => `${row.extension} ${row.object}`);

/** The statements of `sql` but the last run, and PostgreSQL's refusal of the last. */
const refusedBy = async (client: Client, sql: string) => {
  const statements = sql.split(/;\s+/);
  for (const statement of statements.slice(0, -1)) {
    await client.query(statement);
  }
  const refused = await client.query(statements.at(-1)!).then(
    () => undefined,
    (error: { code: string; message: string }) => error,
  );
  return { last: statements.at(-1)!, refused };
};

/** The refusals PostgreSQL and the model give to `sql` after `base`: states, codes and the names in messages. */
const refusalTests = (
  native: Native,
  server: NativeServer,
  base: string,
  list: readonly (readonly [sql: string, state: string, code: string])[],
): void => {
  for (const [sql, state, code] of list) {
    native(`${sql}: PostgreSQL ${state}, the model ${code}`, () =>
      server.withDatabase(async (client) => {
        await client.query(base);
        const { last, refused } = await refusedBy(client, sql);
        assert.equal(refused?.code, state, sql);
        const result = await Effect.runPromise(Effect.result(replay(`${base}${sql}`)));
        assert.ok(Result.isFailure(result), sql);
        const found = (result.failure as { diagnostics: readonly DiffDiagnostic[] }).diagnostics;
        assert.deepEqual(
          found.map((item) => item.code),
          [code],
          sql,
        );
        // The messages that name the object say what PostgreSQL says.
        if (
          /requires it$|already a member|not a member|is not a (foreign )?table$/.test(
            refused!.message,
          )
        ) {
          if (!/^DROP EXTENSION|^ALTER EXTENSION \w+ SET SCHEMA/.test(last)) {
            assert.ok(
              found[0]!.message.endsWith(refused!.message),
              `${found[0]!.message} / ${refused!.message}`,
            );
          }
        }
      }),
    );
  }
};

/** Scripts after `base` whose catalog and members the replay, written back, must reproduce. */
const scriptTests = (
  native: Native,
  server: NativeServer,
  base: string,
  list: readonly string[],
): void => {
  for (const sql of list) {
    native(`${sql}: the catalog and the members are the model's, written back`, () =>
      server.withDatabase(async (client) => {
        await client.query(`${base}${sql}`);
        const direct = [await catalogSnapshot(client), await dependRows(client)];
        const written = await throughModel(`${base}${sql};`);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(
            [await catalogSnapshot(other), await dependRows(other)],
            direct,
            written,
          );
        });
      }),
    );
  }
};

export const extensionMemberTests = (native: Native, server: NativeServer): void => {
  for (const { descriptions, holder, member } of memberCases) {
    native(`ADD and DROP ${member}: pg_depend and the model agree`, () =>
      server.withDatabase(async (client) => {
        await client.query(memberBase);
        const before = await dependRows(client);
        const modelOf = (sql: string) => Effect.runPromise(replay(`${memberBase}${sql}`));
        await client.query(`ALTER EXTENSION citext ADD ${member}`);
        assert.deepEqual(
          (await addedRows(client, before)).toSorted(),
          descriptions.map((object) => `citext ${object}`).toSorted(),
        );
        const recorded = holder(await modelOf(`ALTER EXTENSION citext ADD ${member};`));
        assert.equal(recorded?.[memberOfKey], "citext");
        await client.query(`ALTER EXTENSION citext DROP ${member}`);
        assert.deepEqual(await dependRows(client), before);
        const cleared = holder(
          await modelOf(
            `ALTER EXTENSION citext ADD ${member}; ALTER EXTENSION citext DROP ${member};`,
          ),
        );
        assert.equal(cleared?.[memberOfKey], undefined);
      }),
    );
  }

  refusalTests(native, server, memberBase, refusals);
  scriptTests(native, server, memberBase, scripts);

  // The catalog kinds (ADR 0073 Decision 2.7): the same checks on `catalogBase`, with the labels
  // PostgreSQL's `getObjectDescription` gives.
  for (const { holder, label, member } of catalogCases) {
    native(`ADD and DROP ${member}: pg_depend and the model agree`, () =>
      server.withDatabase(async (client) => {
        await client.query(catalogBase);
        const before = await dependRows(client);
        await client.query(`ALTER EXTENSION citext ADD ${member}`);
        const added = await addedRows(client, before);
        assert.ok(added.includes(`citext ${label}`), `${added.join(", ")} lacks ${label}`);
        // A foreign table also owns its row type and array type, as a table does.
        assert.ok(
          added.every((row) => row === `citext ${label}` || row.startsWith("citext type ")),
          added.join(", "),
        );
        const recorded = holder(
          await Effect.runPromise(replay(`${catalogBase}ALTER EXTENSION citext ADD ${member};`)),
        );
        assert.equal(recorded?.[memberOfKey], "citext");
        await client.query(`ALTER EXTENSION citext DROP ${member}`);
        assert.deepEqual(await dependRows(client), before);
      }),
    );
  }
  refusalTests(native, server, catalogBase, [
    ...catalogCases.flatMap(({ drop, member }) => [
      [
        `ALTER EXTENSION citext ADD ${member}; ALTER EXTENSION hstore ADD ${member}`,
        "55000",
        "IncompatibleChange",
      ] as const,
      [`ALTER EXTENSION citext DROP ${member}`, "55000", "IncompatibleChange"] as const,
      [`ALTER EXTENSION citext ADD ${member}; ${drop}`, "2BP01", "DependentObject"] as const,
    ]),
    ...catalogRefusals,
  ]);
  scriptTests(native, server, catalogBase, catalogScripts);
};

/** Refusals of the relation kinds and of missing objects, after `catalogBase`. */
const catalogRefusals: readonly (readonly [sql: string, state: string, code: string])[] = [
  ["ALTER EXTENSION citext ADD TABLE obj_ft", "42809", "WrongObjectKind"],
  ["ALTER EXTENSION citext ADD FOREIGN TABLE nope", "42P01", "UndeclaredTable"],
  ["ALTER EXTENSION citext ADD ACCESS METHOD nope", "42704", "UndeclaredAccessMethod"],
  ["ALTER EXTENSION citext ADD LANGUAGE nope", "42704", "UndeclaredLanguage"],
  ["ALTER EXTENSION citext ADD SERVER nope", "42704", "UndeclaredServer"],
  ["ALTER EXTENSION citext ADD FOREIGN DATA WRAPPER nope", "42704", "UndeclaredForeignDataWrapper"],
  ["ALTER EXTENSION citext ADD CONVERSION nope", "42704", "UndeclaredConversion"],
  ["ALTER EXTENSION citext ADD TEXT SEARCH PARSER nope", "42704", "UndeclaredTextSearchParser"],
  ["ALTER EXTENSION citext ADD TEXT SEARCH TEMPLATE nope", "42704", "UndeclaredTextSearchTemplate"],
  [
    "ALTER EXTENSION citext ADD TEXT SEARCH DICTIONARY nope",
    "42704",
    "UndeclaredTextSearchDictionary",
  ],
  [
    "ALTER EXTENSION citext ADD TEXT SEARCH CONFIGURATION nope",
    "42704",
    "UndeclaredTextSearchConfiguration",
  ],
  ["ALTER EXTENSION citext ADD OPERATOR ==== (int, int)", "42883", "UndeclaredOperator"],
  [
    "ALTER EXTENSION citext ADD OPERATOR FAMILY nope USING btree",
    "42704",
    "UndeclaredOperatorFamily",
  ],
  [
    "ALTER EXTENSION citext ADD OPERATOR CLASS nope USING btree",
    "42704",
    "UndeclaredOperatorClass",
  ],
  ["ALTER EXTENSION citext ADD CAST (obj_enum AS text)", "42704", "UndeclaredCast"],
  [
    "ALTER EXTENSION citext ADD TRANSFORM FOR text LANGUAGE plpgsql",
    "42704",
    "UndeclaredTransform",
  ],
  ["ALTER EXTENSION citext ADD LANGUAGE plpgsql", "55000", "IncompatibleChange"],
];

/** Members the catalog must keep as the replay, written back, gives. */
const catalogScripts: readonly string[] = [
  `${catalogCases
    .filter(({ member }) => !member.startsWith("PROCEDURAL"))
    .map(({ member }, at) => `ALTER EXTENSION ${at % 2 === 0 ? "citext" : "hstore"} ADD ${member};`)
    .join(" ")}`,
  `${catalogCases
    .filter(({ member }) => !member.startsWith("PROCEDURAL"))
    .map(({ member }) => `ALTER EXTENSION citext ADD ${member};`)
    .join(" ")} ALTER EXTENSION citext SET SCHEMA s`,
  `${catalogCases
    .filter(({ member }) => !member.startsWith("PROCEDURAL"))
    .map(({ member }) => `ALTER EXTENSION citext ADD ${member};`)
    .join(" ")} DROP EXTENSION citext`,
  `ALTER EXTENSION citext ADD SERVER obj_srv; ALTER EXTENSION citext ADD FOREIGN DATA WRAPPER obj_fdw; DROP EXTENSION citext CASCADE`,
  `ALTER EXTENSION citext ADD OPERATOR CLASS obj_opc USING btree; ALTER EXTENSION citext ADD OPERATOR FAMILY obj_opf USING btree; DROP EXTENSION citext`,
];
