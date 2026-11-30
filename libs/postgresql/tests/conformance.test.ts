// Conformance checks of ADR 0003 Decision 7 for the PostgreSQL grammar: every rule has accepted
// and rejected fixtures, round-trip symmetry, formatting stability, JSON restoration of the AST,
// the model chain, and independence of grammar instances.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import { decodeDatabaseSchema, diffDatabases, planDatabaseMigration } from "@uncutsql/core";

import { conditionalFunctions, sqlValueFunctions } from "../src/codecs/expression/types.ts";
import { typeNames } from "../src/codecs/type-name.ts";
import {
  binaryPrecedence,
  fromDatabaseSchema,
  grammar,
  logicalPrecedence,
  postgresqlGrammar,
  precedence,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import {
  columnNameKeywords,
  reservedKeywords,
  typeFunctionNameKeywords,
  unreservedKeywords,
} from "../src/lexer/keywords.ts";
import { postgresLexicon, trivia } from "../src/tokens.ts";

// ---------------------------------------------------------------------------
// Fixtures and the snapshot taken before any other grammar exists in this process.

const fixtures = new URL("./fixtures/schema/", import.meta.url);
const directories = ["valid", "rejected/invalid", "rejected/out-of-scope"] as const;

/** The `.sql` files of a fixture directory, as paths relative to `fixtures/schema/`. */
const filesOf = (directory: string): readonly string[] =>
  globSync("*.sql", { cwd: new URL(`${directory}/`, fixtures) })
    .map((file) => `${directory}/${file}`)
    .toSorted();

const source = (file: string): string => readFileSync(new URL(file, fixtures), "utf8");

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

/** A rule read from a whole source string. */
interface TextRule {
  readonly decode: (source: string) => Effect.Effect<unknown, unknown>;
  readonly encode: (value: unknown) => Effect.Effect<string, unknown>;
}

const textRule = <A>(codec: Codec<A>): TextRule => document(codec, trivia) as unknown as TextRule;

/** Decodes and re-encodes `text`, or describes the rejection. */
const format = (rule: TextRule, text: string): string => {
  const result = run(Effect.result(rule.decode(text)));
  return Result.isSuccess(result)
    ? run(rule.encode(result.success))
    : `rejected: ${String(result.failure)}`;
};

/** The output of the default schema codec for every fixture file. */
const formatCorpus = (rule: TextRule = textRule(schema)): ReadonlyMap<string, string> =>
  new Map(
    directories.flatMap((directory) =>
      filesOf(directory).map((file) => [file, format(rule, source(file))] as const),
    ),
  );

/** The exported module-level word lists and tables that grammars read. */
const sharedState = () => ({
  binaryPrecedence: Object.entries(binaryPrecedence),
  columnNameKeywords: [...columnNameKeywords],
  conditionalFunctions: [...conditionalFunctions],
  lexicon: Object.entries(postgresLexicon).map(([category, words]) => [category, [...words]]),
  logicalPrecedence: Object.entries(logicalPrecedence),
  precedence: Object.entries(precedence),
  reservedKeywords: [...reservedKeywords],
  sqlValueFunctions: [...sqlValueFunctions],
  typeFunctionNameKeywords: [...typeFunctionNameKeywords],
  typeNames: [...typeNames],
  unreservedKeywords: [...unreservedKeywords],
});

const corpusBefore = formatCorpus();
const stateBefore = sharedState();

// ---------------------------------------------------------------------------
// The harness.

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;
/** A codec read at a cursor. Every grammar codec fails with errors only and requires nothing. */
const isCodec = (value: unknown): value is Codec<unknown> =>
  isRecord(value) && typeof value.decode === "function" && typeof value.encode === "function";

/**
 * The rules of an assembly, by name: every codec field, every codec of a record field
 * (`names.columnId`, `columnConstraints.Check`, …) and the codec of every statement member
 * (`statements.TABLE.codec`). The lexicon is data. Any other field fails the enumeration, and
 * every record must be frozen.
 */
const rulesOf = (assembly: object): ReadonlyMap<string, TextRule> => {
  const rules = new Map<string, TextRule>();
  for (const [name, value] of Object.entries(assembly)) {
    if (name === "lexicon") {
      assert.ok(isRecord(value) && Object.isFrozen(value), "lexicon is frozen data");
    } else if (isCodec(value)) {
      rules.set(name, textRule(value));
    } else if (name === "statements") {
      assert.ok(isRecord(value) && Object.isFrozen(value), "statements is a frozen record");
      for (const [key, member] of Object.entries(value)) {
        assert.ok(isRecord(member) && isCodec(member["codec"]), `${name}.${key} has a codec`);
        rules.set(`${name}.${key}.codec`, textRule(member["codec"]));
      }
    } else if (isRecord(value)) {
      assert.ok(Object.isFrozen(value), `${name} is a frozen record`);
      for (const [member, codec] of Object.entries(value)) {
        assert.ok(isCodec(codec), `${name}.${member} is not a codec`);
        rules.set(`${name}.${member}`, textRule(codec));
      }
    } else {
      assert.fail(`${name} is neither a rule nor a record of rules`);
    }
  }
  return rules;
};

/** Accepted and rejected inputs for one rule. */
interface RuleFixture {
  readonly accepted: readonly string[];
  readonly rejected: readonly string[];
}
type Corpus = Readonly<Record<string, RuleFixture>>;

/** The rules without a fixture, and the fixtures without a rule. */
const coverage = (assembly: object, corpus: Corpus) => {
  const rules = [...rulesOf(assembly).keys()];
  return {
    missing: rules.filter((rule) => !Object.hasOwn(corpus, rule)).toSorted(),
    unknown: Object.keys(corpus)
      .filter((rule) => !rules.includes(rule))
      .toSorted(),
  };
};

/** Checks decode → encode → decode equality, formatting stability and JSON restoration. */
const roundTrip = (rule: TextRule, text: string, label: string): string => {
  const decoded = run(rule.decode(text));
  const formatted = run(rule.encode(decoded));
  const reparsed = run(rule.decode(formatted));
  assert.deepEqual(reparsed, decoded, `${label}: decode → encode → decode of ${text}`);
  assert.equal(run(rule.encode(reparsed)), formatted, `${label}: formatting of ${text}`);
  const restored: unknown = JSON.parse(JSON.stringify(decoded));
  assert.equal(run(rule.encode(restored)), formatted, `${label}: JSON restoration of ${text}`);
  return formatted;
};

const accepts = (rule: TextRule, text: string): boolean =>
  Result.isSuccess(run(Effect.result(rule.decode(text))));

const conformance = (name: string, assembly: object, corpus: Corpus): void => {
  const rules = rulesOf(assembly);
  test(`${name}: every rule has a fixture with accepted and rejected inputs`, () => {
    assert.ok(rules.size > 0);
    assert.deepEqual(coverage(assembly, corpus), { missing: [], unknown: [] });
    for (const [rule, fixture] of Object.entries(corpus)) {
      assert.ok(fixture.accepted.length > 0, `${rule} has no accepted input`);
      assert.ok(fixture.rejected.length > 0, `${rule} has no rejected input`);
    }
  });
  for (const [rule, codec] of rules) {
    test(`${name}: ${rule} round-trips, survives JSON and rejects invalid input`, () => {
      const fixture = corpus[rule];
      assert.ok(fixture, `${rule} has no fixture`);
      for (const text of fixture.accepted) {
        roundTrip(codec, text, rule);
      }
      for (const text of fixture.rejected) {
        assert.ok(!accepts(codec, text), `${rule} accepts ${text}`);
      }
    });
  }
};

// ---------------------------------------------------------------------------
// The corpus: inputs for every rule of the grammar.

const valid = filesOf("valid");
const rejected = [...filesOf("rejected/invalid"), ...filesOf("rejected/out-of-scope")];

const table = `CREATE TABLE IF NOT EXISTS app.t (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, a text NOT NULL DEFAULT 'x', CONSTRAINT ck CHECK (a <> ''))`;

const postgresqlCorpus: Corpus = {
  columnConstraint: {
    accepted: [
      "NOT NULL",
      "CONSTRAINT nn NOT NULL",
      "CONSTRAINT d DEFAULT 1",
      `CONSTRAINT "Fk" REFERENCES s.p (id) ON DELETE CASCADE DEFERRABLE`,
    ],
    rejected: ["CONSTRAINT nn", "NOT VALID", "NO INHERIT", "CONSTRAINT c EXCLUDE"],
  },
  "columnConstraints.Check": {
    accepted: ["CHECK (a > 0 AND b IN (1, 2))", "check (a is not null)"],
    rejected: ["CHECK a > 0", "CHECK ()", "CONSTRAINT c CHECK (a)"],
  },
  "columnConstraints.Default": {
    accepted: [
      "DEFAULT 1",
      "DEFAULT -1",
      "DEFAULT 'a' || 'b'",
      "DEFAULT (a IS NULL)",
      "DEFAULT now()",
    ],
    rejected: ["DEFAULT", "DEFAULT 1 NOT NULL", "DEFAULT true AND false"],
  },
  "columnConstraints.Generated": {
    accepted: [
      "GENERATED ALWAYS AS (a + 1) STORED",
      "GENERATED ALWAYS AS (a * 2) VIRTUAL",
      "generated always as (a)",
    ],
    rejected: ["GENERATED ALWAYS AS a", "GENERATED ALWAYS AS ()", "GENERATED BY DEFAULT AS (a)"],
  },
  "columnConstraints.Identity": {
    accepted: [
      "GENERATED ALWAYS AS IDENTITY",
      "GENERATED BY DEFAULT AS IDENTITY (START WITH 1 INCREMENT BY -1 MINVALUE -10 MAXVALUE 10)",
      "GENERATED ALWAYS AS IDENTITY (START 1 INCREMENT 2 NO MINVALUE NO MAXVALUE CACHE 5 NO CYCLE)",
      "GENERATED ALWAYS AS IDENTITY (CYCLE)",
    ],
    rejected: [
      "GENERATED AS IDENTITY",
      "GENERATED ALWAYS AS IDENTITY ()",
      "GENERATED ALWAYS AS IDENTITY (START 1.5)",
      "GENERATED ALWAYS AS IDENTITY (MINVALUE 1 NO MINVALUE)",
      "GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME s)",
    ],
  },
  "columnConstraints.NotNull": {
    accepted: ["NOT NULL", "not null"],
    rejected: ["NOT", "NULL NOT", "NOT DEFERRABLE"],
  },
  "columnConstraints.Null": {
    accepted: ["NULL", "null"],
    rejected: ["NOT NULL", "NULLS"],
  },
  "columnConstraints.PrimaryKey": {
    accepted: [
      "PRIMARY KEY",
      "PRIMARY KEY DEFERRABLE INITIALLY DEFERRED",
      "PRIMARY KEY NOT DEFERRABLE",
    ],
    rejected: ["PRIMARY", "PRIMARY KEY WITH (fillfactor = 70)", "PRIMARY KEY INITIALLY"],
  },
  "columnConstraints.References": {
    accepted: [
      "REFERENCES p",
      "REFERENCES s.p (id) MATCH FULL ON UPDATE CASCADE ON DELETE SET NULL",
      "REFERENCES p MATCH SIMPLE ON DELETE SET DEFAULT INITIALLY DEFERRED",
      "REFERENCES p (id) ON DELETE NO ACTION ON UPDATE RESTRICT NOT DEFERRABLE",
    ],
    rejected: [
      "REFERENCES",
      "REFERENCES p (a, b)",
      "REFERENCES p MATCH PARTIAL",
      "REFERENCES p ON DELETE SET NULL (a)",
      "REFERENCES a.b.c",
    ],
  },
  "columnConstraints.Unique": {
    accepted: ["UNIQUE", "UNIQUE NULLS NOT DISTINCT", "UNIQUE NULLS DISTINCT DEFERRABLE"],
    rejected: ["UNIQUE (a)", "UNIQUE NULLS", "UNIQUE INCLUDE (a)"],
  },
  columnDefinition: {
    accepted: [
      "a integer",
      `"A" int4 COLLATE "C" NOT NULL DEFAULT 0 CHECK ("A" >= 0)`,
      "b text ARRAY[2] UNIQUE REFERENCES p (b)",
      "exclude integer",
    ],
    rejected: ["a", "a integer NOT", "a text STORAGE PLAIN", "select integer", "a serial"],
  },
  createIndex: {
    accepted: [
      "CREATE INDEX i ON t (a)",
      `create unique index if not exists "I" on s.t (a COLLATE "C" DESC NULLS LAST, lower(b), (a + 1)) where a > 0`,
      "CREATE INDEX i ON t (coalesce(a, b) ASC NULLS FIRST, (a))",
    ],
    rejected: [
      "CREATE INDEX ON t (a)",
      "CREATE INDEX s.i ON t (a)",
      "CREATE INDEX CONCURRENTLY i ON t (a)",
      "CREATE INDEX i ON t USING btree (a)",
      "CREATE INDEX i ON t (a + 1)",
      "CREATE INDEX i ON t (a text_pattern_ops)",
      "CREATE INDEX i ON t (a) INCLUDE (b)",
      "CREATE TABLE t ()",
    ],
  },
  createSchema: {
    accepted: ["CREATE SCHEMA s", 'create schema if not exists "S"'],
    rejected: [
      "CREATE SCHEMA",
      "CREATE SCHEMA s AUTHORIZATION r",
      "CREATE SCHEMA AUTHORIZATION r",
      "CREATE SCHEMA s CREATE TABLE t ()",
      "CREATE SCHEMA a.b",
    ],
  },
  createTable: {
    accepted: [table, "CREATE TABLE t ()", "create table t (a int, b text, unique (a, b))"],
    rejected: [
      "CREATE TABLE t",
      "CREATE TABLE t (a int,)",
      "CREATE TEMP TABLE t ()",
      "CREATE TABLE a.b.c ()",
      "CREATE TABLE t () INHERITS (p)",
      "CREATE TABLE t (LIKE p)",
    ],
  },
  createView: {
    accepted: [
      "CREATE VIEW v AS SELECT 1",
      `create view s."V" (a, b) as select x, y from s.t as u join t on u.id = t.id order by 1 limit 5`,
      "CREATE VIEW v (a) AS SELECT * FROM t UNION SELECT 1 EXCEPT ALL SELECT 2",
    ],
    rejected: [
      "CREATE VIEW v",
      "CREATE VIEW v () AS SELECT 1",
      "CREATE VIEW v (a, b) AS SELECT 1",
      "CREATE OR REPLACE VIEW v AS SELECT 1",
      "CREATE TEMP VIEW v AS SELECT 1",
      "CREATE RECURSIVE VIEW v (n) AS SELECT 1",
      "CREATE MATERIALIZED VIEW v AS SELECT 1",
      "CREATE VIEW v WITH (security_barrier) AS SELECT 1",
      "CREATE VIEW v AS SELECT a FROM t WITH LOCAL CHECK OPTION",
      "CREATE TABLE t ()",
    ],
  },
  defaultExpression: {
    accepted: ["1 + 2 * 3", "(a AND b)", "'x'::text"],
    rejected: ["a AND b", "a IS NULL", "1 +"],
  },
  expression: {
    accepted: ["a AND b OR NOT c", "a BETWEEN 1 AND 2", "CASE WHEN a THEN 1 END"],
    rejected: ["a AND", "(SELECT 1)", "1 +"],
  },
  "names.columnId": {
    accepted: ["a", `"Mixed Case"`, "period", "exclude"],
    rejected: ["select", "1a", `""`],
  },
  "names.columnLabel": {
    accepted: ["a", "select", `"Quoted"`],
    rejected: ["1a", `""`, "+"],
  },
  "names.typeFunctionName": {
    accepted: ["a", "left", `"Quoted"`],
    rejected: ["select", "1a", "between"],
  },
  query: {
    accepted: [
      "SELECT 1",
      "select distinct t.*, a b, c + 1 as select from s.t as x left outer join u using (id)",
      "SELECT a, count(*) FROM t CROSS JOIN u WHERE a > 0 GROUP BY a HAVING count(*) > 1",
      "SELECT a UNION ALL SELECT b INTERSECT SELECT c EXCEPT SELECT d ORDER BY 1 DESC NULLS LAST LIMIT 10 OFFSET 2",
      "SELECT * FROM a FULL JOIN b ON a.x = b.x RIGHT JOIN c ON TRUE OFFSET 1 LIMIT 2",
    ],
    rejected: [
      "SELECT",
      "WITH x AS (SELECT 1) SELECT 1",
      "VALUES (1)",
      "SELECT * FROM (SELECT 1) x",
      "SELECT * FROM a, b",
      "SELECT DISTINCT ON (a) a",
      "SELECT a FROM t FOR UPDATE",
      "SELECT 1 UNION (SELECT 2)",
      "SELECT (SELECT 1)",
    ],
  },
  schema: {
    accepted: [
      "",
      ";;",
      `${table};\nCREATE SCHEMA s`,
      "CREATE TABLE t (a int); CREATE VIEW v AS SELECT a FROM t",
      ...valid.map(source),
    ],
    rejected: [
      "CREATE TABLE a () CREATE TABLE b ()",
      "CREATE VIEW v AS SELECT 1 CREATE VIEW w AS SELECT 2",
      ...rejected.map(source),
    ],
  },
  statement: {
    accepted: [
      table,
      "CREATE SCHEMA IF NOT EXISTS s",
      "CREATE INDEX i ON t (a)",
      "CREATE UNIQUE INDEX i ON t (a)",
      "CREATE VIEW s.v (a) AS SELECT b FROM s.t",
    ],
    rejected: [
      "CREATE OR REPLACE VIEW v AS SELECT 1",
      "CREATE MATERIALIZED VIEW v AS SELECT 1",
      "CREATE OR REPLACE FUNCTION f () RETURNS integer AS 'SELECT 1' LANGUAGE sql",
      "CREATE",
      "DROP TABLE t",
      "CREATE UNLOGGED TABLE t ()",
      "CREATE UNIQUE TABLE t ()",
    ],
  },
  "statements.INDEX.codec": {
    accepted: ["CREATE INDEX i ON t (a)", "CREATE UNIQUE INDEX i ON t (lower(a)) WHERE a <> ''"],
    rejected: ["CREATE TABLE t ()", "CREATE INDEX i ON t (a) TABLESPACE x"],
  },
  "statements.SCHEMA.codec": {
    accepted: ["CREATE SCHEMA s"],
    rejected: ["CREATE TABLE t ()", "CREATE SCHEMA"],
  },
  "statements.TABLE.codec": {
    accepted: [table],
    rejected: ["CREATE SCHEMA s", "CREATE TABLE t (a integer) TABLESPACE x"],
  },
  "statements.VIEW.codec": {
    accepted: ["CREATE VIEW v AS SELECT 1", "CREATE VIEW s.v (a) AS SELECT a FROM t ORDER BY a"],
    rejected: ["CREATE TABLE t ()", "CREATE VIEW v AS SELECT a FROM t WITH CHECK OPTION"],
  },
  tableConstraint: {
    accepted: [
      "CHECK (a > 0)",
      "CONSTRAINT pk PRIMARY KEY (a, b)",
      "CONSTRAINT fk FOREIGN KEY (a) REFERENCES p (b) DEFERRABLE",
    ],
    rejected: [
      "CONSTRAINT c",
      "EXCLUDE USING gist (a WITH &&)",
      "NOT NULL a",
      "CHECK (a) NOT VALID",
    ],
  },
  "tableConstraints.Check": {
    accepted: ["CHECK (a > 0 OR b IS NULL)"],
    rejected: ["CHECK a", "CHECK (a) NO INHERIT", "CHECK (a) DEFERRABLE"],
  },
  "tableConstraints.ForeignKey": {
    accepted: [
      "FOREIGN KEY (a) REFERENCES p",
      "FOREIGN KEY (a, b) REFERENCES s.p (x, y) MATCH FULL ON DELETE CASCADE ON UPDATE SET DEFAULT INITIALLY DEFERRED",
    ],
    rejected: [
      "FOREIGN KEY REFERENCES p",
      "FOREIGN KEY (a)",
      "FOREIGN KEY (a, PERIOD b) REFERENCES p (x, PERIOD y)",
      "FOREIGN KEY (a) REFERENCES p NOT ENFORCED",
    ],
  },
  "tableConstraints.PrimaryKey": {
    accepted: ["PRIMARY KEY (a)", "PRIMARY KEY (a, b) NOT DEFERRABLE INITIALLY IMMEDIATE"],
    rejected: ["PRIMARY KEY", "PRIMARY KEY ()", "PRIMARY KEY (a, b WITHOUT OVERLAPS)"],
  },
  "tableConstraints.Unique": {
    accepted: ["UNIQUE (a)", "UNIQUE NULLS NOT DISTINCT (a, b) DEFERRABLE"],
    rejected: ["UNIQUE", "UNIQUE (a) INCLUDE (b)", "UNIQUE (a) USING INDEX TABLESPACE x"],
  },
  typeName: {
    accepted: ["integer", "varchar(10)", "timestamp with time zone[]"],
    rejected: ["serial", "public.integer", "money"],
  },
};

// ---------------------------------------------------------------------------
// (1), (2) and (3): every rule has fixtures; round trip, formatting and JSON restoration.

conformance("PostgreSQL", grammar, postgresqlCorpus);

test("the harness reports rules without a fixture and fixtures without a rule", () => {
  const { expression: _expression, ...partial } = postgresqlCorpus;
  assert.deepEqual(coverage(grammar, partial), { missing: ["expression"], unknown: [] });
  const extra = {
    ...postgresqlCorpus,
    "columnConstraints.Collate": { accepted: [], rejected: [] },
  };
  assert.deepEqual(coverage(grammar, extra), {
    missing: [],
    unknown: ["columnConstraints.Collate"],
  });
  // A member added to a record is a rule that needs its own fixture.
  const widened = Object.freeze({
    ...grammar,
    columnConstraints: Object.freeze({
      ...grammar.columnConstraints,
      Comment: grammar.columnConstraints.Check,
    }),
  });
  assert.deepEqual(coverage(widened, postgresqlCorpus), {
    missing: ["columnConstraints.Comment"],
    unknown: [],
  });
  // A field that is neither a rule nor a record of rules fails the enumeration.
  assert.throws(() => rulesOf({ ...grammar, version: 18 }), /neither a rule/);
  assert.throws(
    () => rulesOf({ ...grammar, columnConstraints: { ...grammar.columnConstraints } }),
    /frozen/,
  );
});

test("every valid fixture round-trips through the schema document", () => {
  assert.ok(valid.length >= 5, `${valid.length} valid fixtures`);
  const rule = textRule(schema);
  for (const file of valid) {
    const formatted = roundTrip(rule, source(file), file);
    assert.ok(formatted.length > 0, file);
  }
});

test("every rejected fixture is rejected; out-of-scope ones name the unsupported form", () => {
  const rule = textRule(schema);
  for (const directory of ["rejected/invalid", "rejected/out-of-scope"]) {
    assert.ok(filesOf(directory).length >= 5, directory);
  }
  for (const file of rejected) {
    const result = run(Effect.result(rule.decode(source(file))));
    assert.ok(Result.isFailure(result), `${file} is accepted`);
    if (file.startsWith("rejected/out-of-scope/")) {
      assert.match(String(result.failure), /is not supported|are not supported/, file);
    }
  }
});

// ---------------------------------------------------------------------------
// (4) Model chain.

test("every valid fixture survives the model chain with an empty diff and no procedures", () => {
  const rule = textRule(schema);
  for (const file of valid) {
    const model = run(toDatabaseSchema(run(rule.decode(source(file))) as readonly Statement[]));
    const decoded = run(decodeDatabaseSchema(JSON.parse(JSON.stringify(model))));
    const restored = run(
      Effect.flatMap(fromDatabaseSchema(decoded), (ast) => toDatabaseSchema(ast)),
    );
    assert.deepEqual(restored, model, file);
    const diff = run(diffDatabases(model, restored));
    assert.deepEqual(diff.changes, [], file);
    assert.deepEqual(planDatabaseMigration(diff).procedures, [], file);
  }
});

test("the model chain covers views in public and in a declared namespace", () => {
  const model = run(
    toDatabaseSchema(
      run(textRule(schema).decode(source("valid/views.sql"))) as readonly Statement[],
    ),
  );
  const schemas = new Set(model.views?.map((view) => view.identity.schema));
  assert.deepEqual([...schemas].toSorted(), ["public", "shop"]);
  const restored = run(Effect.flatMap(fromDatabaseSchema(model), (ast) => toDatabaseSchema(ast)));
  assert.deepEqual(restored.views, model.views);
});

// ---------------------------------------------------------------------------
// (5) Independence.

test("two grammar instances are independent, frozen and leave shared state untouched", () => {
  const first = postgresqlGrammar();
  const second = postgresqlGrammar();
  const instances = { default: grammar, first, second };
  for (const [name, instance] of Object.entries(instances)) {
    assert.ok(Object.isFrozen(instance), name);
    for (const field of [
      "columnConstraints",
      "tableConstraints",
      "statements",
      "names",
      "lexicon",
    ]) {
      assert.ok(Object.isFrozen(instance[field as keyof typeof instance]), `${name}.${field}`);
    }
    assert.throws(() => Object.assign(instance, { schema: undefined }), TypeError);
    for (const [other, peer] of Object.entries(instances)) {
      if (other !== name) {
        assert.notEqual(instance.schema, peer.schema, `${name} and ${other}`);
        assert.notEqual(instance.createTable, peer.createTable, `${name} and ${other}`);
        assert.notEqual(instance.columnConstraints, peer.columnConstraints, `${name} and ${other}`);
        assert.notEqual(instance.columnConstraint, peer.columnConstraint, `${name} and ${other}`);
      }
    }
  }
  const left = textRule(first.schema);
  const right = textRule(second.schema);
  // Interleave parses and formats across instances, in both orders.
  for (const [reader, writer] of [
    [left, right],
    [right, left],
  ] as const) {
    for (const file of valid) {
      const value = run(reader.decode(source(file)));
      const formatted = run(writer.encode(value));
      assert.equal(formatted, corpusBefore.get(file), file);
      assert.deepEqual(run(writer.decode(formatted)), run(reader.decode(formatted)), file);
    }
  }
  // Each instance formats the whole corpus byte-identically to the snapshot.
  for (const rule of [left, right]) {
    const outputs = formatCorpus(rule);
    assert.deepEqual([...outputs.keys()], [...corpusBefore.keys()]);
    for (const [file, output] of corpusBefore) {
      assert.equal(outputs.get(file), output, file);
    }
  }
  const corpusAfter = formatCorpus();
  for (const [file, output] of corpusBefore) {
    assert.equal(corpusAfter.get(file), output, file);
  }
  assert.ok(corpusBefore.size >= 30, `corpus size ${corpusBefore.size}`);
  assert.deepEqual(sharedState(), stateBefore);
});
