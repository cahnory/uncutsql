import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import type { SqliteColumnConstraintMembers } from "../src/codecs/column-constraint.ts";
import { expressionRule } from "../src/codecs/expression/expression-rule.ts";
import type { ExpressionRules } from "../src/codecs/expression/expression-rule.ts";
import { sqliteExpressionMembers } from "../src/codecs/expression/sqlite-members.ts";
import type { Expression } from "../src/codecs/expression/types.ts";
import { defaultSqliteLexical, sqliteLexical } from "../src/codecs/lexical.ts";
import type { SqliteLexical } from "../src/codecs/lexical.ts";
import type { SqliteTableConstraintMembers } from "../src/codecs/table-constraint.ts";
import { grammar, sqliteGrammar } from "../src/grammar.ts";
import type {
  ColumnConstraintsOverride,
  PrimaryExpressionsOverride,
  TableConstraintsOverride,
} from "../src/grammar.ts";
import { contextualNameKeywords, keywords } from "../src/lexer/keywords.ts";
import { sqliteLexicon } from "../src/lexer/lexicon.ts";
import { trivia } from "../src/operators/trivia.ts";

const accepts = (codec: Codec<string>, source: string): boolean =>
  Result.isSuccess(Effect.runSync(Effect.result(document(codec, trivia).decode(source))));

/** Each name class with the text that spells `name` in its position. */
const nameClasses = (lexical: SqliteLexical) => {
  const classes: [string, Codec<string>, (name: string) => string][] = [
    ["constraint label", lexical.constraintLabels.constraintLabel, (name) => `CONSTRAINT ${name}`],
  ];
  const records: object[] = [lexical.names, lexical.windowNames, lexical.aliases];
  for (const record of records) {
    for (const label in record) {
      const codec: unknown = record[label as keyof typeof record];
      if (typeof codec !== "function") {
        classes.push([label, codec as Codec<string>, (name) => name]);
      }
    }
  }
  return classes;
};

const withLexicon = (change: (reserved: Set<string>, contextual: Set<string>) => void) => {
  const reservedWords = new Set(sqliteLexicon.reservedWords);
  const contextualNames = new Set(sqliteLexicon.contextualNames);
  change(reservedWords, contextualNames);
  return { contextualNames, reservedWords };
};

test("SQLite's word lists and default lexicon are frozen", () => {
  assert.ok(Object.isFrozen(keywords));
  assert.ok(Object.isFrozen(contextualNameKeywords));
  assert.ok(Object.isFrozen(sqliteLexicon));
  assert.deepEqual([...sqliteLexicon.reservedWords], keywords);
  assert.deepEqual([...sqliteLexicon.contextualNames], contextualNameKeywords);
  assert.throws(() => (sqliteLexicon.reservedWords as Set<string>).add("ARRAY"), TypeError);
  assert.throws(() => (sqliteLexicon.contextualNames as Set<string>).delete("KEY"), TypeError);
  assert.throws(() => (sqliteLexicon.contextualNames as Set<string>).clear(), TypeError);
  assert.ok(!sqliteLexicon.reservedWords.has("ARRAY"));
});

test("the lexical record and its default are frozen", () => {
  for (const lexical of [defaultSqliteLexical, sqliteLexical(sqliteLexicon)]) {
    assert.ok(Object.isFrozen(lexical));
    for (const member of Object.values(lexical)) {
      assert.ok(Object.isFrozen(member));
    }
  }
});

test("a lexicon reserving a word rejects it bare in every name class and accepts it quoted", () => {
  const reserving = sqliteLexical(withLexicon((reserved) => reserved.add("array")));
  const classes = nameClasses(reserving);
  assert.equal(classes.length, 14);
  for (const [label, codec, spell] of classes) {
    assert.ok(!accepts(codec, spell("array")), `${label} rejects a bare array`);
    assert.ok(!accepts(codec, spell("ArRaY")), `${label} folds case`);
    assert.ok(accepts(codec, spell('"array"')), `${label} accepts a quoted array`);
    assert.ok(accepts(codec, spell("other")), `${label} accepts other names`);
  }
  for (const [label, codec, spell] of nameClasses(defaultSqliteLexical)) {
    assert.ok(accepts(codec, spell("array")), `SQLite's ${label} accepts a bare array`);
  }
});

test("a lexicon can release a reserved word", () => {
  const released = sqliteLexical(
    withLexicon((reserved, contextual) => {
      reserved.delete("SELECT");
      contextual.add("table");
    }),
  );
  for (const [label, codec, spell] of nameClasses(released)) {
    assert.ok(accepts(codec, spell("select")), `${label} accepts a released word`);
  }
  for (const [label, codec, spell] of nameClasses(defaultSqliteLexical)) {
    assert.ok(!accepts(codec, spell("select")), `SQLite's ${label} rejects SELECT`);
    assert.ok(!accepts(codec, spell("table")), `SQLite's ${label} rejects TABLE`);
  }
  assert.ok(accepts(released.names.nameIdentifier, "table"));
  assert.ok(accepts(released.aliases.sourceAlias, "AS table"));
  assert.ok(!accepts(released.names.identifier, "table"));
});

test("mutating the lexicon's Sets after the call changes nothing", () => {
  const lexicon = withLexicon((reserved) => reserved.add("ARRAY"));
  const lexical = sqliteLexical(lexicon);
  lexicon.reservedWords.delete("ARRAY");
  lexicon.reservedWords.add("OTHER");
  lexicon.contextualNames.add("ARRAY");
  lexicon.contextualNames.clear();
  for (const [label, codec, spell] of nameClasses(lexical)) {
    assert.ok(!accepts(codec, spell("array")), `${label} still rejects array`);
    assert.ok(accepts(codec, spell("other")), `${label} still accepts other`);
  }
  assert.ok(accepts(lexical.names.nameIdentifier, "key"));
});

const sqliteRules: ExpressionRules<Expression> = {
  members: sqliteExpressionMembers,
  query: grammar.query,
};

/**
 * An expression whose SQLite members read their names from `lexical`: the
 * context that `sqliteExpressionMembers` receives carries it. Subqueries, which
 * these cases do not contain, use SQLite's default query.
 */
const expressionOver = (lexical: SqliteLexical): Codec<Expression> =>
  expressionRule({ ...sqliteRules, lexical });

/** Whether `codec` reads the whole of `source`. */
const decodes = (codec: Codec<Expression>, source: string): boolean => {
  try {
    Effect.runSync(document(codec).decode(source));
    return true;
  } catch {
    return false;
  }
};

test("sqliteExpressionMembers reads names, COLLATE, CAST and OVER from its lexical record", () => {
  const reserving = expressionOver(sqliteLexical(withLexicon((reserved) => reserved.add("ARRAY"))));
  const sqlite = expressionOver(defaultSqliteLexical);
  const cases: readonly (readonly [string, string, string])[] = [
    ["a column reference", "array + 1", '"array" + 1'],
    ["a column qualifier", "array.a", '"array".a'],
    ["a qualified column", "t.array", 't."array"'],
    ["a function name", "array(1)", '"array"(1)'],
    ["a COLLATE name", "a COLLATE array", 'a COLLATE "array"'],
    ["a CAST type word", "CAST(a AS array)", 'CAST(a AS "array")'],
    ["an OVER window name", "count(*) OVER array", 'count(*) OVER "array"'],
    ["a base window name", "count(*) OVER (array)", 'count(*) OVER ("array")'],
    ["an IN table", "a IN array", 'a IN "array"'],
  ];
  for (const [label, bare, quoted] of cases) {
    assert.ok(!decodes(reserving, bare), `${label} rejects a bare array`);
    assert.ok(decodes(reserving, quoted), `${label} accepts a quoted array`);
    assert.ok(decodes(sqlite, bare), `SQLite's ${label} accepts a bare array`);
  }
});

test("primaryExpressions receives the grammar's lexical record", () => {
  const received: unknown[] = [];
  const primaryExpressions: PrimaryExpressionsOverride = (base, _self, context, lexical) => {
    received.push(context.lexical, lexical);
    return base;
  };
  const instance = sqliteGrammar({ primaryExpressions });
  // The first use builds the members.
  assert.ok(instance.isExpression({ _tag: "NullLiteral" }));
  assert.equal(received.length, 2);
  for (const lexical of received) {
    assert.equal(lexical, instance.lexical);
  }
});

test("columnConstraints and tableConstraints receive the grammar's lexical record", () => {
  const received: unknown[] = [];
  // Annotated hooks keep the default grammar type, which is cheaper to check.
  const columnConstraints: ColumnConstraintsOverride = (base, lexical) => {
    received.push(lexical);
    return base;
  };
  const tableConstraints: TableConstraintsOverride = (base, lexical) => {
    received.push(lexical);
    return base;
  };
  const instance = sqliteGrammar<SqliteColumnConstraintMembers, SqliteTableConstraintMembers>({
    columnConstraints,
    tableConstraints,
  });
  assert.deepEqual(received, [instance.lexical, instance.lexical]);
});

test("the expression family, constraints and CREATE TABLE import no name codecs", () => {
  const directory = `${import.meta.dirname}/../src/codecs/`;
  const files = [
    "over-clause.ts",
    "column-definition/column-definition-rule.ts",
    "create-table-statement/create-table-statement-rule.ts",
    "table-definition/table-definition-rule.ts",
  ];
  for (const family of ["expression", "column-constraint", "table-constraint"]) {
    for (const file of readdirSync(directory + family)) {
      files.push(`${family}/${file}`);
    }
  }
  // Transitional: expressionRule defaults to SQLite's whole record.
  const allowed =
    'expression/expression-rule.ts: import { defaultSqliteLexical } from "../lexical.ts";';
  for (const file of files) {
    for (const line of readFileSync(directory + file, "utf8").split("\n")) {
      if (
        / from "[^"]*(?:lexical|identifier|window-name|type-name|named-constraint)\.ts"/.test(line)
      ) {
        // A multi-line import of these modules fails too: its last line is not `import type`.
        assert.ok(
          line.startsWith("import type {") || `${file}: ${line}` === allowed,
          `${file}: ${line}`,
        );
      }
    }
  }
});

test("operators/ imports nothing from codecs/", () => {
  const directory = `${import.meta.dirname}/../src/operators/`;
  for (const file of readdirSync(directory)) {
    for (const line of readFileSync(directory + file, "utf8").split("\n")) {
      const specifier = /\bfrom "([^"]+)"/.exec(line)?.[1];
      if (specifier !== undefined) {
        assert.ok(
          specifier === "effect" ||
            specifier === "@uncutsql/codec" ||
            specifier.startsWith("../lexer/") ||
            /^\.\/[^/]+$/.test(specifier),
          `${file} imports ${specifier}`,
        );
      }
    }
  }
});
