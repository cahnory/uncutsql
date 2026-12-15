import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { generator as effectGenerator } from "@uncutsql/generator-effect";
import { generator as kyselyGenerator } from "@uncutsql/generator-kysely";
import { generator as zodGenerator } from "@uncutsql/generator-zod";
import { dialect } from "@uncutsql/postgresql";
import { mapper } from "@uncutsql/typescript";

// ADR 0057 Decision 7.3 and 7.4: a domain column is typed as its base type; its CHECK is not
// translated (a later roadmap), so the generated code is the base column's.
const sql = `
CREATE DOMAIN positive AS integer CHECK (VALUE > 0);
CREATE DOMAIN small AS positive NOT NULL DEFAULT 1;
CREATE DOMAIN handle AS text;
CREATE TABLE readings (
  id integer PRIMARY KEY,
  plain integer,
  amount positive,
  size small,
  name text,
  label handle
);
`;

const generated = () =>
  Effect.runSync(
    Effect.gen(function* () {
      const structural = yield* dialect.parse(sql).pipe(Effect.flatMap(dialect.toDatabaseSchema));
      const { schema: semantic } = yield* dialect.resolveSemanticSchema!(structural);
      const { schema } = yield* mapper.map(semantic, {});
      const outputs = [
        yield* kyselyGenerator.generate(schema, {}),
        yield* effectGenerator.generate(schema, {}),
        yield* zodGenerator.generate(schema, {}),
      ];
      return outputs.map(({ artifacts }) => artifacts.map(({ content }) => content).join("\n"));
    }),
  );

/** The line of a column in a generated file, without its name. */
const typeOf = (content: string, column: string): string => {
  const line = content
    .split("\n")
    .find((item) => new RegExp(`^\\s*(\\["${column}"\\]|"${column}"):`).test(item));
  assert.ok(line, `${column} in\n${content}`);
  return line.replace(new RegExp(`^\\s*(\\["${column}"\\]|"${column}"):`), "").trim();
};

test("Kysely, Effect and Zod type a domain column as its base type", () => {
  for (const content of generated()) {
    assert.equal(typeOf(content, "amount"), typeOf(content, "plain"));
    assert.equal(typeOf(content, "label"), typeOf(content, "name"));
  }
});

test("a domain column is typed by the base type of its chain, not by the domain's name", () => {
  const [kysely] = generated();
  assert.match(typeOf(kysely!, "amount"), /number \| null/);
  assert.match(typeOf(kysely!, "size"), /number \| null/);
  assert.doesNotMatch(kysely!, /positive|handle/);
});
