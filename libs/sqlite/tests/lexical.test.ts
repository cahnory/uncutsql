import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { defaultSqliteLexical, sqliteLexical } from "../src/codecs/lexical.ts";
import type { SqliteLexical } from "../src/codecs/lexical.ts";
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
