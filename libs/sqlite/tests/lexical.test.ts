import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import type { SqliteColumnConstraintMembers } from "../src/codecs/column-constraint/column-constraint-rule.ts";
import { createIndexBodyGrammar } from "../src/codecs/create-index.ts";
import { createTriggerBodyGrammar } from "../src/codecs/create-trigger.ts";
import { createViewBodyGrammar } from "../src/codecs/create-view.ts";
import { expressionRule } from "../src/codecs/expression/expression-rule.ts";
import type { ExpressionRules } from "../src/codecs/expression/expression-rule.ts";
import { sqliteExpressionMembers } from "../src/codecs/expression/sqlite-members.ts";
import type { Expression } from "../src/codecs/expression/types.ts";
import { sqliteLexical } from "../src/codecs/lexical.ts";
import type { SqliteLexical } from "../src/codecs/lexical.ts";
import { queryFamily } from "../src/codecs/query/query.ts";
import type { SqliteTableConstraintMembers } from "../src/codecs/table-constraint/table-constraint-rule.ts";
import { grammar, sqliteGrammar } from "../src/grammar.ts";
import type {
  ColumnConstraintsOverride,
  PrimaryExpressionsOverride,
  TableConstraintsOverride,
} from "../src/grammar.ts";
import { contextualNameKeywords, keywords } from "../src/lexer/keywords.ts";
import { sqliteLexicon } from "../src/lexer/lexicon.ts";
import { trivia } from "../src/operators/trivia.ts";
import { sqliteSchemaStatements } from "../src/schema-rule.ts";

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
  for (const lexical of [grammar.lexical, sqliteLexical(sqliteLexicon)]) {
    assert.ok(Object.isFrozen(lexical));
    for (const member of Object.values(lexical)) {
      assert.ok(Object.isFrozen(member));
    }
  }
});

test("a lexicon reserving a word rejects it bare in every name class and accepts it quoted", () => {
  const reserving = sqliteLexical(withLexicon((reserved) => reserved.add("array")));
  const classes = nameClasses(reserving);
  assert.equal(classes.length, 17);
  for (const [label, codec, spell] of classes) {
    assert.ok(!accepts(codec, spell("array")), `${label} rejects a bare array`);
    assert.ok(!accepts(codec, spell("ArRaY")), `${label} folds case`);
    assert.ok(accepts(codec, spell('"array"')), `${label} accepts a quoted array`);
    assert.ok(accepts(codec, spell("other")), `${label} accepts other names`);
  }
  for (const [label, codec, spell] of nameClasses(grammar.lexical)) {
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
  for (const [label, codec, spell] of nameClasses(grammar.lexical)) {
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
  lexical: grammar.lexical,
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

/** A codec as a reader: any codec's `decode` is one. */
interface Reader {
  readonly decode: Codec<unknown>["decode"];
}

/** Whether `codec` reads the whole of `source`. */
const decodes = (codec: Reader, source: string): boolean => {
  try {
    return Effect.runSync(codec.decode({ offset: 0, source })).next.offset === source.length;
  } catch {
    return false;
  }
};

test("sqliteExpressionMembers reads names, COLLATE, CAST and OVER from its lexical record", () => {
  const reserving = expressionOver(sqliteLexical(withLexicon((reserved) => reserved.add("ARRAY"))));
  const sqlite = expressionOver(grammar.lexical);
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

const sourceDirectory = `${import.meta.dirname}/../src/`;

/** The source files under `directory`, relative to `src/`. */
const sourceFiles = (directory = ""): string[] => {
  const files: string[] = [];
  for (const entry of readdirSync(sourceDirectory + directory)) {
    if (entry.endsWith(".ts")) {
      files.push(directory + entry);
    } else if (!entry.includes(".")) {
      files.push(...sourceFiles(`${directory}${entry}/`));
    }
  }
  return files;
};
const readSource = (file: string): string => readFileSync(sourceDirectory + file, "utf8");

test("no grammar module imports name codecs except through the lexical record", () => {
  // The modules whose values are name codecs or the factories of the record.
  // An import spans lines up to its closing brace.
  const nameModule =
    /^import \{[^}]*\} from "[^"]*\/(?:lexical|identifier|window-name|type-name|named-constraint|alias|window-keyword|table-reference|create-table-header|foreign-key-clause|foreign-key\/action|indexed-column|index-hint)\.ts";$/m;
  // The record and the name factories it calls.
  const builders = ["codecs/lexical.ts", "codecs/query/alias.ts", "codecs/window-name.ts"];
  const importers = sourceFiles().filter(
    (file) => !builders.includes(file) && nameModule.test(readSource(file)),
  );
  // The assembly, which imports `sqliteLexical` only.
  assert.deepEqual(importers, ["grammar.ts"]);
  assert.equal(
    nameModule.exec(readSource("grammar.ts"))?.[0],
    'import { sqliteLexical } from "./codecs/lexical.ts";',
  );
});

test("only grammar.ts calls sqliteLexical", () => {
  const callers = sourceFiles().filter((file) => /\bsqliteLexical\(/.test(readSource(file)));
  assert.deepEqual(callers, ["grammar.ts"]);
  assert.match(readSource("grammar.ts"), /\brules\.sqliteLexical\(lexicon\)/);
});

/**
 * Checks that `reserving` rejects each source with a bare `array` in place of
 * `$`, and accepts it with a quoted one, and that `sqlite` accepts the bare
 * spelling.
 */
const assertReservesArray = (sources: string[], reserving: Reader, sqlite: Reader) => {
  for (const source of sources) {
    const [before, after] = source.split("$");
    const bare = `${before}array${after}`;
    assert.ok(!decodes(reserving, bare), `rejects ${bare}`);
    assert.ok(decodes(reserving, `${before}"array"${after}`), `accepts a quoted ${bare}`);
    assert.ok(decodes(sqlite, bare), `SQLite accepts ${bare}`);
  }
};

const arrayLexical = sqliteLexical(withLexicon((reserved) => reserved.add("ARRAY")));
// The expression keeps SQLite's names: only the query positions follow the record.
const arrayFamily = queryFamily(grammar.expression, arrayLexical);
const arrayQueries = arrayFamily.queries;

test("queryFamily reads aliases, CTE names, qualifiers, index hints and windows from its record", () => {
  const sources = [
    "SELECT 1 FROM $",
    "SELECT 1 FROM t $",
    "SELECT 1 FROM t AS $",
    "SELECT 1 $",
    "SELECT 1 AS $",
    "SELECT $.* FROM t",
    "WITH $ AS (SELECT 1) SELECT 1",
    "WITH c($) AS (SELECT 1) SELECT 1",
    "SELECT 1 FROM a JOIN b USING ($)",
    "SELECT 1 FROM t INDEXED BY $",
    "SELECT 1 FROM t WINDOW $ AS ()",
    "SELECT 1 FROM t WINDOW w AS ($)",
    // A derived table reads its query from the same family.
    "SELECT 1 FROM (SELECT 1 AS $)",
  ];
  assertReservesArray(sources, arrayQueries.result, grammar.queries.result);
  assertReservesArray(sources, arrayQueries.schema, grammar.queries.schema);
  assertReservesArray(sources, arrayQueries.cte, grammar.queries.cte);
  assertReservesArray(sources, arrayQueries["from-subquery"], grammar.queries["from-subquery"]);
});

test("sqliteSchemaStatements reads INDEX, VIEW and TRIGGER names from its record", () => {
  const reserving = sqliteSchemaStatements({
    columnDefinition: grammar.columnDefinition,
    expression: grammar.expression,
    from: arrayFamily.from,
    isExpression: grammar.isExpression,
    lexical: arrayLexical,
    queries: arrayQueries,
  });
  assertReservesArray(
    ["DROP TABLE $", "DROP INDEX $.i", "DROP VIEW IF EXISTS main.$", "DROP TRIGGER $"],
    reserving.dropStatement,
    grammar.statements["DROP"]!.codec as typeof reserving.dropStatement,
  );
  // SQLite's side: the statements of the default grammar's codec modules.
  assertReservesArray(
    ["CREATE INDEX $ ON t (a)", "CREATE INDEX $.i ON t (a)", "CREATE INDEX i ON $ (a)"],
    reserving.createIndexBody,
    createIndexBodyGrammar,
  );
  assertReservesArray(
    [
      "CREATE VIEW $ AS SELECT 1",
      "CREATE TEMP VIEW $.v AS SELECT 1",
      "CREATE VIEW v ($) AS SELECT 1",
      "CREATE VIEW v AS SELECT 1 $",
    ],
    reserving.createViewBody,
    createViewBodyGrammar,
  );
  assertReservesArray(
    [
      "CREATE TRIGGER $ INSERT ON t BEGIN SELECT 1; END",
      "CREATE TRIGGER tr INSERT ON $ BEGIN SELECT 1; END",
      "CREATE TRIGGER tr UPDATE OF $ ON t BEGIN SELECT 1; END",
      "CREATE TRIGGER tr INSERT ON t BEGIN INSERT INTO $ VALUES (1); END",
      "CREATE TRIGGER tr INSERT ON t BEGIN INSERT INTO t ($) VALUES (1); END",
      "CREATE TRIGGER tr INSERT ON t BEGIN UPDATE $ SET a = 1; END",
      "CREATE TRIGGER tr INSERT ON t BEGIN UPDATE t SET $ = 1; END",
      "CREATE TRIGGER tr INSERT ON t BEGIN DELETE FROM $; END",
      "CREATE TRIGGER tr INSERT ON t BEGIN SELECT 1 $; END",
    ],
    reserving.createTriggerBody,
    createTriggerBodyGrammar,
  );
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
            specifier === "@uncutsql/core/utils" ||
            specifier.startsWith("../lexer/") ||
            /^\.\/[^/]+$/.test(specifier),
          `${file} imports ${specifier}`,
        );
      }
    }
  }
});
