// Lexical forms (ADR 0057 Decision 2.1, PGE-04-1): every form is accepted by PostgreSQL, decodes to
// the value the engine reads, and its canonical spelling reads back to that value; the refusals
// are the engine's. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { expression, query } from "../../src/index.ts";
import type { Expression } from "../../src/index.ts";
import { asLabelOnlyKeywords } from "../../src/lexer/keywords.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const decode = (sql: string) => Effect.runSync(Effect.result(document(expression).decode(sql)));
const encode = (value: Expression) => Effect.runSync(document(expression).encode(value));

/** Forms that PostgreSQL accepts, in the order of the lexical structure chapter. */
const accepted: readonly string[] = [
  "'a'\n'b'",
  "'a' -- note\n  -- more\n'b'",
  "E'a\\n'\n'b'",
  "'it''s'",
  "$$it's$$",
  "$tag$ $$ $tag$",
  "$é$x$é$",
  "U&'d\\0061t\\+000061'",
  "U&'d!0061t' UESCAPE '!'",
  "U&'d!!x' UESCAPE '!'",
  "U&'\\D83D\\DE00'",
  "U&'x' UESCAPE E'!'",
  "U&'x' UESCAPE $$!$$",
  "u&'a'\n'\\0062'",
  "B'101'",
  "x'1F'",
  "X'aF0'",
  "B''",
  "B'01'\n'10'",
  "X'1'\n-- c\n'F'",
  "0x1F",
  "0X80000000",
  "0xFFFFFFFFFFFFFFFF",
  "0o_1_755",
  "0b1_0",
  "1_000e1_0",
  "1_0.0_1e+1_0",
  "1.5_0",
  ".5_5",
];

/** Forms that PostgreSQL refuses, with its message. */
const refused: readonly (readonly [string, string])[] = [
  ["U&'\\D83D'", "invalid Unicode surrogate pair"],
  ["U&'\\0000'", "invalid Unicode escape value"],
  ["U&'\\00'", "invalid Unicode escape"],
  ["U&'x' UESCAPE 'ab'", "invalid Unicode escape character"],
  ["U&'x' UESCAPE '+'", "invalid Unicode escape character"],
  ["U&'x' UESCAPE 5", "UESCAPE must be followed by a simple string literal"],
  ["B'2'", '"2" is not a valid binary digit'],
  ["X'g'", '"g" is not a valid hexadecimal digit'],
  ["$$a", "unterminated dollar-quoted string"],
  ["'a' /* c */\n'b'", "syntax error"],
  ["'a' 'b'", "syntax error"],
  ["1_", "trailing junk after numeric literal"],
  ["0xg", "trailing junk after numeric literal"],
  ["0x", "invalid hexadecimal integer"],
  ["0b", "invalid binary integer"],
];

/** Bare label spellings: the engine accepts them, and so do we. */
const labels: readonly string[] = [
  "SELECT 1 abort",
  "SELECT 1 between",
  "SELECT 1 and, 2 in, 3 is, 4 like, 5 collate, 6 not, 7 or",
  "SELECT 1 select, 2 default",
  "SELECT 1 at, 2 analyze",
  'SELECT 1 u&"x"',
];

/** Key words the engine refuses as a bare label. */
const asLabelOnly: readonly string[] = ["array", "day", "from", "order", "over", "window"];

export const lexicalFormsTests = (native: Native, server: NativeServer): void => {
  native("lexical forms decode to the value the engine reads", () =>
    server.withDatabase(async (client) => {
      for (const sql of accepted) {
        const found = decode(sql);
        assert.ok(Result.isSuccess(found), sql);
        const value = found.success;
        const spelled = encode(value);
        const read = async (text: string) => {
          const { rows } = await client.query<{ t: string; ty: string }>(
            `SELECT (${text})::text AS t, pg_typeof(${text})::text AS ty`,
          );
          return rows[0]!;
        };
        const engine = await read(sql);
        const canonical = await read(spelled);
        assert.deepEqual(canonical, engine, `${sql} is written ${spelled}`);
        if (value._tag === "StringLiteral") {
          assert.equal(value.value, engine.t, sql);
        } else if (value._tag === "BitStringLiteral") {
          assert.equal(value.value, engine.t, sql);
          assert.equal(engine.ty, "bit", sql);
        } else {
          assert.equal(value._tag, "NumericLiteral", sql);
          assert.equal(Number(value.value), Number(engine.t), sql);
        }
      }
    }),
  );

  native("lexical forms that PostgreSQL refuses are refused with its message", () =>
    server.withDatabase(async (client) => {
      for (const [sql, message] of refused) {
        await assert.rejects(client.query(`SELECT ${sql}`), new RegExp(message), sql);
        const found = decode(sql);
        assert.ok(Result.isFailure(found), sql);
      }
    }),
  );

  native("bare column labels are the BARE_LABEL key words of kwlist.h", () =>
    server.withDatabase(async (client) => {
      for (const sql of labels) {
        await client.query(sql);
        const found = Effect.runSync(Effect.result(document(query).decode(sql)));
        assert.ok(Result.isSuccess(found), sql);
      }
      for (const word of asLabelOnly) {
        await assert.rejects(client.query(`SELECT 1 ${word}`), /syntax error/, word);
        const found = Effect.runSync(Effect.result(document(query).decode(`SELECT 1 ${word}`)));
        assert.ok(Result.isFailure(found), word);
      }
      // The set is the engine's.
      const { rows } = await client.query<{ words: string }>(
        "SELECT string_agg(word, ' ' ORDER BY word) AS words FROM pg_get_keywords() WHERE NOT barelabel",
      );
      assert.equal(asLabelOnlyKeywords.join(" "), rows[0]!.words);
    }),
  );
};
