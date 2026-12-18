// CREATE TRIGGER of ADR 0027 Decision 1: accepted forms, written-form formatting, rejections
// PostgreSQL shares and named scope limits. The model is tested in triggers.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { createTrigger, schema } from "../src/index.ts";
import type { CreateTrigger } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const statements = document(createTrigger, trivia);
const documents = document(schema, trivia);

/** Decodes, checks the written text, and that it is a fixed point with an equal AST. */
const roundTrip = (source: string, expected: string = source): CreateTrigger => {
  const value = run(statements.decode(source));
  const rendered = run(statements.encode(value));
  assert.equal(rendered, expected, source);
  const again = run(statements.decode(rendered));
  assert.deepEqual(again, value, source);
  assert.equal(run(statements.encode(again)), rendered, source);
  assert.equal(
    run(statements.encode(JSON.parse(JSON.stringify(value)) as CreateTrigger)),
    rendered,
  );
  return value;
};

/** `source` is rejected through the schema document, with `message` at the start of `at`. */
const rejected = (source: string, message: string, at: string) => {
  const result = run(Effect.result(documents.decode(source)));
  assert.ok(Result.isFailure(result), `${source} should be rejected`);
  assert.ok(String(result.failure).includes(message), `${source}: ${String(result.failure)}`);
  const offset = source.lastIndexOf(at);
  assert.ok(offset >= 0, at);
  assert.equal(result.failure.offset, offset, `${source}: ${String(result.failure)}`);
};

const body = "ON t FOR EACH ROW EXECUTE FUNCTION f()";

test("CREATE TRIGGER keeps every written clause", () => {
  assert.deepEqual(
    roundTrip(
      'create or replace trigger "T" instead of delete or update of b, a or insert or truncate on s."V" referencing new table as n old table o for row when (OLD.a is distinct from New.a) execute procedure s.f(\'it\'\'s\', 42, 1.50, .5, Ident, NULL, "Q", select)',
      'CREATE OR REPLACE TRIGGER "T" INSTEAD OF DELETE OR UPDATE OF b, a OR INSERT OR TRUNCATE ON s."V" REFERENCING NEW TABLE AS n OLD TABLE o FOR ROW WHEN (old.a IS DISTINCT FROM new.a) EXECUTE PROCEDURE s.f(\'it\'\'s\', 42, 1.50, .5, ident, null, "Q", select)',
    ),
    {
      _tag: "CreateTrigger",
      arguments: [
        { kind: "string", value: "it's" },
        { kind: "number", value: "42" },
        { kind: "number", value: "1.50" },
        { kind: "number", value: ".5" },
        { kind: "identifier", value: "ident" },
        { kind: "identifier", value: "null" },
        { kind: "identifier", quoted: true, value: "Q" },
        { kind: "identifier", value: "select" },
      ],
      constraint: false,
      events: [
        { kind: "DELETE" },
        { columns: ["b", "a"], kind: "UPDATE" },
        { kind: "INSERT" },
        { kind: "TRUNCATE" },
      ],
      execute: "PROCEDURE",
      forEach: { each: false, level: "ROW" },
      function: { name: "f", schema: "s" },
      name: "T",
      orReplace: true,
      referencing: [
        { as: true, kind: "NEW", name: "n" },
        { kind: "OLD", name: "o" },
      ],
      schema: "s",
      table: "V",
      timing: "INSTEAD OF",
      when: {
        _tag: "DistinctExpression",
        left: { _tag: "ColumnReference", column: "a", table: "old" },
        negated: false,
        right: { _tag: "ColumnReference", column: "a", table: "new" },
      } as unknown as NonNullable<CreateTrigger["when"]>,
    },
  );
});

test("corpus forms format as fixed points", () => {
  roundTrip("CREATE TRIGGER t BEFORE UPDATE ON t EXECUTE FUNCTION f()");
  roundTrip(
    'CREATE TRIGGER t AFTER UPDATE ON public."Task" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE PROCEDURE f()',
  );
  roundTrip(
    "create trigger _100_timestamps before insert or update on app.users for each row execute procedure app.tg__timestamps('a', 'b')",
    "CREATE TRIGGER _100_timestamps BEFORE INSERT OR UPDATE ON app.users FOR EACH ROW EXECUTE PROCEDURE app.tg__timestamps('a', 'b')",
  );
  roundTrip(
    "CREATE TRIGGER t AFTER INSERT ON t FOR STATEMENT WHEN (random() > 0.5) EXECUTE FUNCTION f()",
  );
  roundTrip(
    'CREATE TRIGGER t BEFORE UPDATE ON t WHEN ("new".a > 0) EXECUTE FUNCTION f()',
    "CREATE TRIGGER t BEFORE UPDATE ON t WHEN (new.a > 0) EXECUTE FUNCTION f()",
  );
  // Strings that mention OLD.* and columns named old or new are no whole-row references.
  roundTrip(
    `CREATE TRIGGER t BEFORE UPDATE ${body.replace("EXECUTE", "WHEN (new.old <> 'old.*') EXECUTE")}`,
  );
});

test("constraint triggers keep their deferral spelling", () => {
  for (const deferral of [
    "",
    " NOT DEFERRABLE",
    " DEFERRABLE",
    " INITIALLY IMMEDIATE",
    " INITIALLY DEFERRED",
    " DEFERRABLE INITIALLY IMMEDIATE",
    " DEFERRABLE INITIALLY DEFERRED",
    " NOT DEFERRABLE INITIALLY IMMEDIATE",
  ]) {
    const value = roundTrip(
      `CREATE CONSTRAINT TRIGGER c AFTER INSERT OR UPDATE ON s.t${deferral} FOR EACH ROW WHEN (new.a > 0) EXECUTE FUNCTION f()`,
    );
    assert.equal(value.constraint, true);
    assert.equal(value.deferral === undefined, deferral === "");
  }
  roundTrip("CREATE CONSTRAINT TRIGGER c AFTER DELETE ON t FOR EACH ROW EXECUTE FUNCTION f()");
});

test("forms PostgreSQL rejects are parse errors with its reason", () => {
  const plain = (events: string) => `CREATE TRIGGER x BEFORE ${events} ${body}`;
  rejected(plain("INSERT OR INSERT"), "duplicate trigger events specified", "INSERT");
  rejected(plain("UPDATE OF a OR UPDATE OF b"), "duplicate trigger events specified", "UPDATE OF");
  rejected(plain("UPDATE OF a, A"), 'column "a" specified more than once', "A ON");
  const referencing = (items: string) =>
    `CREATE TRIGGER x AFTER UPDATE ON t REFERENCING ${items} EXECUTE FUNCTION f()`;
  rejected(referencing("OLD ROW AS o"), "ROW variable naming", "OLD");
  rejected(referencing("NEW ROW n"), "ROW variable naming", "NEW");
  rejected(
    referencing("NEW TABLE a NEW TABLE b"),
    "NEW TABLE cannot be specified multiple times",
    "NEW",
  );
  const constraint = (head: string, tail: string = body) =>
    `CREATE CONSTRAINT TRIGGER x ${head} ${tail}`;
  rejected(constraint("BEFORE INSERT"), "must be AFTER", "BEFORE");
  rejected(constraint("INSTEAD OF INSERT"), "must be AFTER", "INSTEAD");
  rejected(
    constraint("AFTER INSERT", "ON t FOR EACH STATEMENT EXECUTE FUNCTION f()"),
    "must be FOR EACH ROW",
    "FOR",
  );
  rejected(
    constraint("AFTER INSERT", "ON t FOR ROW EXECUTE FUNCTION f()"),
    "must be FOR EACH ROW",
    "FOR",
  );
  rejected(
    constraint("AFTER INSERT", "ON t EXECUTE FUNCTION f()"),
    "must be FOR EACH ROW",
    "EXECUTE",
  );
  for (const tail of [
    "ON t REFERENCING NEW TABLE n FOR EACH ROW EXECUTE FUNCTION f()",
    "ON t DEFERRABLE REFERENCING NEW TABLE n FOR EACH ROW EXECUTE FUNCTION f()",
  ]) {
    rejected(constraint("AFTER INSERT", tail), "cannot have a REFERENCING clause", "REFERENCING");
  }
  rejected(
    `CREATE OR REPLACE CONSTRAINT TRIGGER x AFTER INSERT ${body}`,
    "does not support CREATE OR REPLACE CONSTRAINT TRIGGER",
    "OR REPLACE",
  );
  rejected(
    constraint("AFTER INSERT", "ON t INITIALLY DEFERRED NOT DEFERRABLE FOR EACH ROW"),
    "INITIALLY DEFERRED requires it",
    "FOR EACH ROW",
  );
  for (const [tail, at] of [
    ["ON t DEFERRABLE FOR EACH ROW EXECUTE FUNCTION f()", "DEFERRABLE"],
    ["ON t NOT DEFERRABLE EXECUTE FUNCTION f()", "NOT"],
    ["ON t FOR EACH ROW INITIALLY DEFERRED EXECUTE FUNCTION f()", "INITIALLY"],
  ] as const) {
    rejected(`CREATE TRIGGER x AFTER INSERT ${tail}`, "only a constraint trigger", at);
  }
  rejected(
    "CREATE TRIGGER x AFTER INSERT ON t EXECUTE FUNCTION f(1, -2)",
    "a trigger argument cannot be negative",
    "-2",
  );
});

test("CONSTRAINT TRIGGER … FROM and every deferral spelling", () => {
  const head = "CREATE CONSTRAINT TRIGGER x AFTER INSERT ON t";
  const tail = "FOR EACH ROW EXECUTE FUNCTION f()";
  assert.deepEqual(roundTrip(`${head} FROM s.u DEFERRABLE ${tail}`).from, {
    name: "u",
    schema: "s",
  });
  assert.deepEqual(roundTrip(`${head} from "U" ${tail}`, `${head} FROM "U" ${tail}`).from, {
    name: "U",
  });
  // Written in the canonical order, whatever the order of the words.
  for (const [written, canonical, deferral] of [
    [
      "INITIALLY DEFERRED DEFERRABLE",
      "DEFERRABLE INITIALLY DEFERRED",
      { deferrable: true, initially: "DEFERRED" },
    ],
    [
      "INITIALLY IMMEDIATE NOT DEFERRABLE",
      "NOT DEFERRABLE INITIALLY IMMEDIATE",
      { deferrable: false, initially: "IMMEDIATE" },
    ],
    [
      "INITIALLY IMMEDIATE DEFERRABLE",
      "DEFERRABLE INITIALLY IMMEDIATE",
      { deferrable: true, initially: "IMMEDIATE" },
    ],
    ["DEFERRABLE DEFERRABLE", "DEFERRABLE", { deferrable: true }],
    ["INITIALLY DEFERRED", "INITIALLY DEFERRED", { initially: "DEFERRED" }],
    ["NOT DEFERRABLE", "NOT DEFERRABLE", { deferrable: false }],
  ] as const) {
    assert.deepEqual(
      roundTrip(`${head} ${written} ${tail}`, `${head} ${canonical} ${tail}`).deferral,
      deferral,
      written,
    );
  }
  // PostgreSQL's own refusals.
  for (const written of [
    "INITIALLY DEFERRED NOT DEFERRABLE",
    "DEFERRABLE NOT DEFERRABLE",
    "INITIALLY DEFERRED INITIALLY IMMEDIATE",
  ]) {
    assert.ok(
      Result.isFailure(run(Effect.result(documents.decode(`${head} ${written} ${tail};`)))) ||
        Result.isFailure(run(Effect.result(statements.decode(`${head} ${written} ${tail}`)))),
      written,
    );
  }
  rejected("CREATE TRIGGER x AFTER INSERT ON t FROM u EXECUTE FUNCTION f()", "EXECUTE", "FROM");
});

test("whole-row OLD and NEW in WHEN", () => {
  const when = (condition: string) =>
    `CREATE TRIGGER x BEFORE UPDATE ON t FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION f()`;
  roundTrip(when("NEW.* IS DISTINCT FROM OLD.*"), when("new.* IS DISTINCT FROM old.*"));
  roundTrip(when("OLD IS NULL"), when("old IS NULL"));
  roundTrip(when("f(NEW.*) AND (OLD).a = 1"), when("f(new.*) AND (old).a = 1"));
  const value = roundTrip(when("NEW.* = OLD.*"), when("new.* = old.*"));
  assert.deepEqual(value.when, {
    _tag: "BinaryExpression",
    left: { _tag: "WholeRowReference", table: "new" },
    operator: "=",
    right: { _tag: "WholeRowReference", table: "old" },
  });
  // A quoted capital is a column, and a table's row is not a trigger row.
  rejected(when('"OLD".* IS NULL'), "", '"OLD"');
  rejected(when("EXISTS (SELECT 1)"), "trigger WHEN conditions", "SELECT");
});

test("a trigger argument with an exponent is kept as written", () => {
  const value = roundTrip(
    "CREATE TRIGGER x AFTER INSERT ON t EXECUTE FUNCTION f(1e3, 1.5E2, 2e-1)",
    "CREATE TRIGGER x AFTER INSERT ON t EXECUTE FUNCTION f(1e3, 1.5E2, 2e-1)",
  );
  assert.deepEqual(
    value.arguments.map((item) => item.value),
    ["1e3", "1.5E2", "2e-1"],
  );
});

test("an AST the decoder would reject fails to encode", () => {
  const value = run(statements.decode(`CREATE TRIGGER x AFTER INSERT ${body}`));
  for (const bad of [
    { events: [] },
    { events: [{ kind: "INSERT" }, { kind: "INSERT" }] },
    { deferral: { deferrable: true } },
    { constraint: true, timing: "BEFORE" },
    { constraint: true, orReplace: true },
    { arguments: [{ kind: "number", value: "-1" }] },
    { arguments: [{ kind: "identifier", value: "a b" }] },
    { from: { name: "u" } },
  ]) {
    assert.ok(
      Result.isFailure(
        run(Effect.result(statements.encode({ ...value, ...bad } as unknown as CreateTrigger))),
      ),
      JSON.stringify(bad),
    );
  }
});
