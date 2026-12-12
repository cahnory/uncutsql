// NOT VALID, [NOT] ENFORCED, NO INHERIT, table-level NOT NULL, VALIDATE CONSTRAINT and ALTER
// CONSTRAINT (ADR 0056 Decisions 2.4 and 8, PGT-05): the replay gives the `pg_constraint` flags and
// the internal triggers that PostgreSQL's catalog shows after each form, the written-back model
// gives the same catalog, and the refusals carry PostgreSQL's messages. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { namedConstraints } from "../../src/migration/names.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const base = "CREATE TABLE p (id integer PRIMARY KEY, u integer UNIQUE);\n";

/** Each form: the statements after `base`, and whether the model writes back. */
const forms: readonly (readonly [name: string, sql: string, writable?: false])[] = [
  [
    "CHECK NOT VALID in CREATE TABLE is valid",
    "CREATE TABLE t (a integer, CONSTRAINT c CHECK (a > 0) NOT VALID)",
  ],
  ["column NOT NULL NO INHERIT", "CREATE TABLE t (a integer NOT NULL NO INHERIT)"],
  [
    "named column NOT NULL NO INHERIT",
    "CREATE TABLE t (a integer CONSTRAINT n NOT NULL NO INHERIT)",
  ],
  ["column CHECK NO INHERIT", "CREATE TABLE t (a integer CHECK (a > 0) NO INHERIT)"],
  ["column CHECK NOT ENFORCED", "CREATE TABLE t (a integer CHECK (a > 0) NOT ENFORCED)"],
  [
    "column CHECK NO INHERIT NOT ENFORCED",
    "CREATE TABLE t (a integer CHECK (a > 0) NO INHERIT NOT ENFORCED)",
  ],
  ["column CHECK ENFORCED", "CREATE TABLE t (a integer CHECK (a > 0) ENFORCED)"],
  ["column REFERENCES NOT ENFORCED", "CREATE TABLE t (a integer REFERENCES p (id) NOT ENFORCED)"],
  [
    "column REFERENCES DEFERRABLE INITIALLY DEFERRED ENFORCED",
    "CREATE TABLE t (a integer REFERENCES p (id) DEFERRABLE INITIALLY DEFERRED ENFORCED)",
  ],
  ["table CHECK NO INHERIT", "CREATE TABLE t (a integer, CHECK (a > 0) NO INHERIT)"],
  ["table CHECK NOT ENFORCED", "CREATE TABLE t (a integer, CHECK (a > 0) NOT ENFORCED)"],
  [
    "table CHECK NOT VALID NOT ENFORCED",
    "CREATE TABLE t (a integer, CONSTRAINT c CHECK (a > 0) NO INHERIT NOT VALID NOT ENFORCED)",
  ],
  [
    "table FOREIGN KEY NOT VALID in CREATE TABLE is valid",
    "CREATE TABLE t (a integer, FOREIGN KEY (a) REFERENCES p (id) NOT VALID)",
  ],
  [
    "table FOREIGN KEY NOT ENFORCED",
    "CREATE TABLE t (a integer, FOREIGN KEY (a) REFERENCES p (id) NOT DEFERRABLE NOT ENFORCED)",
  ],
  ["table NOT NULL", "CREATE TABLE t (a integer, NOT NULL a)"],
  [
    "named table NOT NULL NO INHERIT",
    "CREATE TABLE t (a integer, CONSTRAINT n NOT NULL a NO INHERIT)",
  ],
  [
    "table NOT NULL NOT VALID in CREATE TABLE is valid",
    "CREATE TABLE t (a integer, NOT NULL a NOT VALID)",
  ],
  [
    "table NOT NULL merged with the column's",
    "CREATE TABLE t (a integer NOT NULL, CONSTRAINT n NOT NULL a)",
  ],
  [
    "table NOT NULL, then the column's own name",
    "CREATE TABLE t (a integer CONSTRAINT m NOT NULL, NOT NULL a)",
  ],
  ["table NOT NULL twice", "CREATE TABLE t (a integer, NOT NULL a, CONSTRAINT n NOT NULL a)"],
  ["table NOT NULL before its column", "CREATE TABLE t (NOT NULL a, a integer)"],
  [
    "ADD CHECK NOT VALID",
    "CREATE TABLE t (a integer); ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0) NOT VALID",
  ],
  [
    "ADD FOREIGN KEY NOT VALID",
    "CREATE TABLE t (a integer); ALTER TABLE t ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES p (id) NOT VALID",
  ],
  [
    "ADD NOT NULL NOT VALID",
    "CREATE TABLE t (a integer); ALTER TABLE t ADD CONSTRAINT n NOT NULL a NOT VALID",
  ],
  [
    "ADD CHECK NOT ENFORCED",
    "CREATE TABLE t (a integer); ALTER TABLE t ADD CHECK (a > 0) NOT ENFORCED",
  ],
  [
    "ADD FOREIGN KEY NOT ENFORCED",
    "CREATE TABLE t (a integer); ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES p (id) NOT ENFORCED",
  ],
  [
    "ADD NOT NULL NO INHERIT",
    "CREATE TABLE t (a integer); ALTER TABLE t ADD NOT NULL a NO INHERIT",
  ],
  [
    "ADD NOT NULL again, compatible",
    "CREATE TABLE t (a integer NOT NULL); ALTER TABLE t ADD NOT NULL a",
  ],
  [
    "ADD NOT NULL NOT VALID over a valid one",
    "CREATE TABLE t (a integer NOT NULL); ALTER TABLE t ADD NOT NULL a NOT VALID",
  ],
  [
    "NOT VALID constraints then a valid one, written in order",
    "CREATE TABLE t (a integer, b integer); ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0) NOT VALID; ALTER TABLE t ADD CONSTRAINT d CHECK (b > 0); ALTER TABLE t ADD UNIQUE (b)",
  ],
  [
    "VALIDATE CONSTRAINT of CHECK, FOREIGN KEY and NOT NULL",
    "CREATE TABLE t (a integer, b integer); ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0) NOT VALID, ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES p (id) NOT VALID, ADD CONSTRAINT n NOT NULL b NOT VALID; ALTER TABLE t VALIDATE CONSTRAINT c; ALTER TABLE t VALIDATE CONSTRAINT f; ALTER TABLE t VALIDATE CONSTRAINT n",
  ],
  [
    "VALIDATE CONSTRAINT of a valid one",
    "CREATE TABLE t (a integer CHECK (a > 0)); ALTER TABLE t VALIDATE CONSTRAINT t_a_check",
  ],
  [
    "VALIDATE before ADD in one statement",
    "CREATE TABLE t (a integer); ALTER TABLE t VALIDATE CONSTRAINT c, ADD CONSTRAINT c CHECK (a > 0) NOT VALID",
  ],
  [
    "SET NOT NULL validates a NOT VALID constraint",
    "CREATE TABLE t (a integer); ALTER TABLE t ADD CONSTRAINT n NOT NULL a NOT VALID; ALTER TABLE t ALTER COLUMN a SET NOT NULL",
  ],
  [
    "ALTER CONSTRAINT DEFERRABLE INITIALLY DEFERRED",
    "CREATE TABLE t (a integer REFERENCES p (id)); ALTER TABLE t ALTER CONSTRAINT t_a_fkey DEFERRABLE INITIALLY DEFERRED",
  ],
  [
    "ALTER CONSTRAINT INITIALLY DEFERRED alone",
    "CREATE TABLE t (a integer REFERENCES p (id)); ALTER TABLE t ALTER CONSTRAINT t_a_fkey INITIALLY DEFERRED",
  ],
  [
    "ALTER CONSTRAINT INITIALLY IMMEDIATE alone is not deferrable",
    "CREATE TABLE t (a integer REFERENCES p (id) DEFERRABLE); ALTER TABLE t ALTER CONSTRAINT t_a_fkey INITIALLY IMMEDIATE",
  ],
  [
    "ALTER CONSTRAINT NOT DEFERRABLE",
    "CREATE TABLE t (a integer REFERENCES p (id) DEFERRABLE INITIALLY DEFERRED); ALTER TABLE t ALTER CONSTRAINT t_a_fkey NOT DEFERRABLE",
  ],
  [
    "ALTER CONSTRAINT ENFORCED keeps the other deferral",
    "CREATE TABLE t (a integer REFERENCES p (id) DEFERRABLE); ALTER TABLE t ALTER CONSTRAINT t_a_fkey ENFORCED",
  ],
  [
    "ALTER CONSTRAINT NOT ENFORCED",
    "CREATE TABLE t (a integer REFERENCES p (id)); ALTER TABLE t ALTER CONSTRAINT t_a_fkey NOT ENFORCED",
  ],
  [
    "ALTER CONSTRAINT NOT ENFORCED then ENFORCED validates",
    "CREATE TABLE t (a integer REFERENCES p (id)); ALTER TABLE t ALTER CONSTRAINT t_a_fkey NOT ENFORCED; ALTER TABLE t ALTER CONSTRAINT t_a_fkey ENFORCED",
  ],
  [
    "ALTER CONSTRAINT ENFORCED of a NOT VALID NOT ENFORCED key validates",
    "CREATE TABLE t (a integer, CONSTRAINT f FOREIGN KEY (a) REFERENCES p (id) NOT VALID NOT ENFORCED); ALTER TABLE t ALTER CONSTRAINT f ENFORCED",
  ],
  [
    "ALTER CONSTRAINT ENFORCED of an enforced NOT VALID key changes nothing",
    "CREATE TABLE t (a integer); ALTER TABLE t ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES p (id) NOT VALID; ALTER TABLE t ALTER CONSTRAINT f ENFORCED",
  ],
  [
    "ALTER CONSTRAINT NOT ENFORCED of a NOT VALID key",
    "CREATE TABLE t (a integer); ALTER TABLE t ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES p (id) NOT VALID; ALTER TABLE t ALTER CONSTRAINT f NOT ENFORCED",
  ],
  [
    "ALTER CONSTRAINT after ADD in one statement",
    "CREATE TABLE t (a integer); ALTER TABLE t ALTER CONSTRAINT f DEFERRABLE, ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES p (id)",
  ],
  [
    "ALTER CONSTRAINT NO INHERIT and INHERIT of NOT NULL",
    "CREATE TABLE t (a integer NOT NULL, b integer CONSTRAINT m NOT NULL NO INHERIT); ALTER TABLE t ALTER CONSTRAINT t_a_not_null NO INHERIT; ALTER TABLE t ALTER CONSTRAINT m INHERIT",
  ],
  [
    "ALTER CONSTRAINT NO INHERIT of a primary key's NOT NULL",
    "CREATE TABLE t (a integer PRIMARY KEY); ALTER TABLE t ALTER CONSTRAINT t_a_not_null NO INHERIT",
    false,
  ],
  [
    "NOT ENFORCED foreign key and DISABLE TRIGGER ALL",
    "CREATE TABLE t (a integer, b integer, FOREIGN KEY (a) REFERENCES p (id) NOT ENFORCED, FOREIGN KEY (b) REFERENCES p (id)); ALTER TABLE t DISABLE TRIGGER ALL; ALTER TABLE p DISABLE TRIGGER ALL",
  ],
  [
    "ENFORCED after DISABLE TRIGGER ALL creates enabled triggers",
    "CREATE TABLE t (a integer REFERENCES p (id) NOT ENFORCED); ALTER TABLE t DISABLE TRIGGER ALL; ALTER TABLE t ALTER CONSTRAINT t_a_fkey ENFORCED",
    false,
  ],
];

/** Rows the engine refuses: the statements after `base`, PostgreSQL's message, the replay code. */
const refusals: readonly (readonly [sql: string, message: string, code?: string])[] = [
  [
    "CREATE TABLE t (a integer); ALTER TABLE t ALTER CONSTRAINT nope DEFERRABLE",
    'constraint "nope" of relation "t" does not exist',
    "UndeclaredConstraint",
  ],
  [
    "CREATE TABLE t (a integer); ALTER TABLE t VALIDATE CONSTRAINT nope",
    'constraint "nope" of relation "t" does not exist',
    "UndeclaredConstraint",
  ],
  [
    "CREATE TABLE t (a integer CONSTRAINT c CHECK (a > 0)); ALTER TABLE t ALTER CONSTRAINT c DEFERRABLE",
    'constraint "c" of relation "t" is not a foreign key constraint',
  ],
  [
    "CREATE TABLE t (a integer NOT NULL); ALTER TABLE t ALTER CONSTRAINT t_a_not_null DEFERRABLE",
    'constraint "t_a_not_null" of relation "t" is not a foreign key constraint',
  ],
  [
    "CREATE TABLE t (a integer CONSTRAINT c CHECK (a > 0)); ALTER TABLE t ALTER CONSTRAINT c NOT ENFORCED",
    'cannot alter enforceability of constraint "c" of relation "t"',
  ],
  [
    "CREATE TABLE t (a integer CONSTRAINT c CHECK (a > 0) NOT ENFORCED); ALTER TABLE t ALTER CONSTRAINT c ENFORCED",
    'cannot alter enforceability of constraint "c" of relation "t"',
  ],
  [
    "CREATE TABLE t (a integer NOT NULL); ALTER TABLE t ALTER CONSTRAINT t_a_not_null ENFORCED",
    'cannot alter enforceability of constraint "t_a_not_null" of relation "t"',
  ],
  [
    "CREATE TABLE t (a integer REFERENCES p (id)); ALTER TABLE t ALTER CONSTRAINT t_a_fkey INHERIT",
    'constraint "t_a_fkey" of relation "t" is not a not-null constraint',
  ],
  [
    "CREATE TABLE t (a integer CONSTRAINT c CHECK (a > 0)); ALTER TABLE t ALTER CONSTRAINT c NO INHERIT",
    'constraint "c" of relation "t" is not a not-null constraint',
  ],
  [
    "CREATE TABLE t (a integer CONSTRAINT c CHECK (a > 0) NOT ENFORCED); ALTER TABLE t VALIDATE CONSTRAINT c",
    "cannot validate NOT ENFORCED constraint",
  ],
  [
    "CREATE TABLE t (a integer REFERENCES p (id) NOT ENFORCED); ALTER TABLE t VALIDATE CONSTRAINT t_a_fkey",
    "cannot validate NOT ENFORCED constraint",
  ],
  [
    "ALTER TABLE p VALIDATE CONSTRAINT p_pkey",
    'cannot validate constraint "p_pkey" of relation "p"',
  ],
  [
    "CREATE TABLE t (a integer NOT NULL); ALTER TABLE t ADD CONSTRAINT x NOT NULL a",
    'cannot create not-null constraint "x" on column "a" of table "t"',
  ],
  [
    "CREATE TABLE t (a integer NOT NULL); ALTER TABLE t ADD NOT NULL a NO INHERIT",
    'cannot change NO INHERIT status of NOT NULL constraint "t_a_not_null" on relation "t"',
  ],
  [
    "CREATE TABLE t (a integer NOT NULL NO INHERIT); ALTER TABLE t ADD NOT NULL a",
    'cannot change NO INHERIT status of NOT NULL constraint "t_a_not_null" on relation "t"',
  ],
  [
    "CREATE TABLE t (a integer NOT NULL NO INHERIT); ALTER TABLE t ALTER COLUMN a SET NOT NULL",
    'cannot change NO INHERIT status of NOT NULL constraint "t_a_not_null" on relation "t"',
  ],
  [
    "CREATE TABLE t (a integer); ALTER TABLE t ADD CONSTRAINT x NOT NULL a NOT VALID; ALTER TABLE t ADD NOT NULL a",
    'incompatible NOT VALID constraint "x" on relation "t"',
  ],
  [
    "CREATE TABLE t (a integer CONSTRAINT y NOT NULL, CONSTRAINT x NOT NULL a)",
    'conflicting not-null constraint names "y" and "x"',
  ],
  [
    "CREATE TABLE t (a integer NOT NULL, NOT NULL a NO INHERIT)",
    'conflicting NO INHERIT declaration for not-null constraint on column "a"',
  ],
  [
    "CREATE TABLE t (a integer NOT NULL NO INHERIT PRIMARY KEY)",
    'conflicting NO INHERIT declarations for not-null constraints on column "a"',
  ],
  [
    "CREATE TABLE t (a integer, NOT NULL a NO INHERIT, PRIMARY KEY (a))",
    'conflicting NO INHERIT declaration for not-null constraint on column "a"',
  ],
  [
    "CREATE TABLE t (a integer, NOT NULL nope)",
    'column "nope" of relation "t" does not exist',
    "UndeclaredColumn",
  ],
  [
    "CREATE TABLE t (a integer); ALTER TABLE t ADD CONSTRAINT x NOT NULL a, ALTER COLUMN a SET NOT NULL",
    'cannot create not-null constraint "x" on column "a" of table "t"',
  ],
];

/** Statements PostgreSQL's grammar or CAS checks refuse, which the parser refuses too. */
const unparsed: readonly string[] = [
  "CREATE TABLE t (a integer NOT NULL NOT VALID)",
  "CREATE TABLE t (a integer CHECK (a > 0) NOT VALID)",
  "CREATE TABLE t (a integer REFERENCES p (id) NOT VALID)",
  "CREATE TABLE t (a integer UNIQUE NOT VALID)",
  "CREATE TABLE t (a integer PRIMARY KEY NO INHERIT)",
  "CREATE TABLE t (a integer CHECK (a > 0) NOT ENFORCED NO INHERIT)",
  "CREATE TABLE t (a integer NOT NULL NOT ENFORCED)",
  "CREATE TABLE t (a integer UNIQUE ENFORCED)",
  "CREATE TABLE t (a integer, UNIQUE (a) NOT VALID)",
  "CREATE TABLE t (a integer, PRIMARY KEY (a) NOT ENFORCED)",
  "CREATE TABLE t (a integer, UNIQUE (a) NO INHERIT)",
  "CREATE TABLE t (a integer, FOREIGN KEY (a) REFERENCES p (id) NO INHERIT)",
  "CREATE TABLE t (a integer, CHECK (a > 0) DEFERRABLE)",
  "CREATE TABLE t (a integer, NOT NULL a NOT ENFORCED)",
  "CREATE TABLE t (a integer, NOT NULL a DEFERRABLE)",
  "CREATE TABLE t (a integer, CHECK (a > 0) ENFORCED NOT ENFORCED)",
  "CREATE TABLE t (a integer); ALTER TABLE t ALTER CONSTRAINT c NOT VALID",
  "CREATE TABLE t (a integer); ALTER TABLE t ALTER CONSTRAINT c NOT DEFERRABLE INITIALLY DEFERRED",
  "CREATE TABLE t (a integer); ALTER TABLE t ALTER CONSTRAINT c ENFORCED NOT ENFORCED",
  "CREATE TABLE t (a integer); ALTER TABLE t ADD CONSTRAINT x NOT NULL a ENFORCED",
  "CREATE TABLE t (a integer); ALTER TABLE t ADD UNIQUE (a) NOT VALID",
];

type Row = Readonly<Record<string, unknown>>;

/** The flags the catalog shows of the table constraints, sorted. */
const catalogFlags = async (client: Parameters<typeof catalogSnapshot>[0]) => {
  const snapshot = await catalogSnapshot(client);
  const flags = (snapshot.constraints as readonly Row[])
    .filter((row) => ["c", "f", "n"].includes(row["type"] as string) && row["table"] !== "p")
    .map(
      (row) =>
        `${row["table"]} ${row["name"]} ${row["type"]} valid=${row["valid"]} enforced=${row["enforced"]} noInherit=${row["type"] === "f" ? "-" : row["noInherit"]}`,
    )
    .toSorted();
  const triggers = (snapshot.internalTriggers as readonly Row[])
    .filter((row) => row["side"] !== "recheck" && row["relation"] !== undefined)
    .filter((row) => !["p_pkey", "p_u_key"].includes(row["constraint"] as string))
    .map((row) => `${row["relation"]} ${row["constraint"]} ${row["side"]} ${row["enabled"]}`)
    .toSorted();
  return { flags, triggers };
};

/** The same, read from a model. */
const modelFlags = (model: DatabaseSchema) => {
  const flags: string[] = [];
  const triggers: string[] = [];
  const letters: Readonly<Record<string, string>> = { always: "A", disabled: "D", replica: "R" };
  for (const table of model.tables.filter((item) => item.name !== "p")) {
    for (const { column, constraint, kind, name } of namedConstraints(table)) {
      if (kind !== "Check" && kind !== "ForeignKey" && kind !== "NotNull") {
        continue;
      }
      const entry =
        kind === "NotNull"
          ? table.columns
              .find((item) => item.name === column)
              ?.constraints.find((item) => item.kind === "NotNull")
          : constraint;
      const properties = entry?.properties ?? {};
      const type = { Check: "c", ForeignKey: "f", NotNull: "n" }[kind];
      flags.push(
        `${table.name} ${name} ${type} valid=${properties["notValid"] !== true} enforced=${properties["notEnforced"] !== true} noInherit=${kind === "ForeignKey" ? "-" : properties["noInherit"] === true}`,
      );
      if (kind === "ForeignKey" && properties["notEnforced"] !== true) {
        triggers.push(
          `${table.name} ${name} check ${letters[properties["checkTriggers"] as string] ?? "O"}`,
          `${properties["table"]} ${name} action ${letters[properties["actionTriggers"] as string] ?? "O"}`,
        );
      }
    }
  }
  return { flags: flags.toSorted(), triggers: triggers.toSorted() };
};

/** The diagnostics of a script that does not replay. */
const failures = async (sql: string) =>
  (
    (await Effect.runPromise(Effect.flip(replay(sql)))) as unknown as {
      diagnostics: readonly { code: string; message: string }[];
    }
  ).diagnostics;

export const constraintValidityTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql, writable] of forms) {
    const script = `${base}${sql};`;
    native(`constraint validity: ${name}, replayed, matches pg_constraint`, () =>
      server.withDatabase(async (client) => {
        await client.query(script);
        const direct = await catalogFlags(client);
        const model = await Effect.runPromise(replay(script));
        assert.deepEqual(modelFlags(model), direct, script);
        if (writable === false) {
          return;
        }
        const written = await throughModel(script);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(await catalogFlags(other), direct, written);
          assert.deepEqual(await catalogSnapshot(other), await catalogSnapshot(client), written);
        });
      }),
    );
  }

  native("constraint validity: refusals carry PostgreSQL's messages", () =>
    server.withDatabase(async (client) => {
      for (const [sql, message, code] of refusals) {
        const script = `${base}${sql}`;
        await server.withDatabase(async (other) => {
          await assert.rejects(other.query(script), { message }, script);
        });
        const found = await failures(script);
        assert.ok(
          found.some(
            (item) => item.message.includes(message) && (code === undefined || item.code === code),
          ),
          `${script}: ${JSON.stringify(found)}`,
        );
      }
      await client.query("SELECT 1");
    }),
  );

  native("constraint validity: the parser refuses what PostgreSQL refuses", () =>
    server.withDatabase(async () => {
      for (const sql of unparsed) {
        const script = `${base}${sql}`;
        await server.withDatabase(async (other) => {
          await assert.rejects(other.query(script));
        });
        assert.ok(
          (await Effect.runPromise(Effect.result(dialect.parse(script))))._tag === "Failure",
          script,
        );
      }
    }),
  );

  native("constraint validity: the actions apply in the passes PostgreSQL gives them", () =>
    server.withDatabase(async (client) => {
      // `ADD NOT NULL` follows `SET NOT NULL` and precedes the key's implied one.
      await client.query("CREATE TABLE t (a integer, b integer)");
      await client.query(
        "ALTER TABLE t ADD CONSTRAINT pk PRIMARY KEY (a), ADD CONSTRAINT na NOT NULL a",
      );
      const names = (
        await client.query(
          "SELECT conname FROM pg_constraint WHERE conrelid = 't'::regclass AND contype = 'n'",
        )
      ).rows.map((row: { conname: string }) => row.conname);
      assert.deepEqual(names, ["na"]);
    }),
  );
};
