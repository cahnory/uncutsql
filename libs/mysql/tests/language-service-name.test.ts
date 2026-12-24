// Focused pure tests for the bounded MYF-02 MySQL `name(input, previousNameKey?)` slice
// (ADR 0018 Decision 4, ADR 0009 Decision 3): valid preserve/foldAscii rename context, missing
// context failing closed for fold-invariant and case-varying inputs, unknown and non-canonical
// context rejection, keys never issued that `name` cannot consume, conditional backticks only
// when required, the 64-code-point limit, retained non-BMP rejection, no package export, and
// unchanged `analyze` behavior.

import assert from "node:assert/strict";
import { test } from "node:test";

import * as packageRoot from "../src/index.ts";
import { foldAsciiNameKey, name, preserveNameKey } from "../src/language-service-name.ts";
import { languageService } from "../src/language-service.ts";

const preserveContext = preserveNameKey("users");
const foldContext = foldAsciiNameKey("userid");

test("name mints the preserve family key from the forwarded context", () => {
  assert.deepEqual(name("Orders", preserveContext), {
    nameKey: '["preserve","Orders"]',
    text: "Orders",
  });
  // The key keeps the exact spelling: a case-only table rename changes the key, because table
  // identity is case-sensitive (ADR 0009).
  assert.deepEqual(name("Users", preserveContext), {
    nameKey: '["preserve","Users"]',
    text: "Users",
  });
  assert.notEqual(name("Users", preserveContext)?.nameKey, preserveContext);
  // A backticked input reads as its semantic name; the key is built from that name.
  assert.deepEqual(name("`Orders`", preserveContext), {
    nameKey: '["preserve","Orders"]',
    text: "Orders",
  });
  // A reserved word is not one complete bare token: the input is verbatim and backticked.
  assert.deepEqual(name("order", preserveContext), {
    nameKey: '["preserve","order"]',
    text: "`order`",
  });
  // The builders are self-describing and stable.
  assert.equal(preserveNameKey("Users"), '["preserve","Users"]');
  assert.equal(foldAsciiNameKey("UserID"), '["foldAscii","userid"]');
});

test("name mints the foldAscii family key from the forwarded context", () => {
  // The key folds ASCII letters; the text keeps the user's spelling for the edit.
  assert.deepEqual(name("UserID", foldContext), {
    nameKey: '["foldAscii","userid"]',
    text: "UserID",
  });
  // A case-only column rename keeps the same folded key, because column identity folds (ADR 0009).
  assert.deepEqual(name("USERID", foldContext), { nameKey: foldContext, text: "USERID" });
  assert.deepEqual(name("`OrderID`", foldContext), {
    nameKey: '["foldAscii","orderid"]',
    text: "OrderID",
  });
  // Folding is ASCII only: non-ASCII letters keep their spelling in the key.
  assert.deepEqual(name("Ä", foldContext), { nameKey: '["foldAscii","Ä"]', text: "`Ä`" });
});

test("name fails closed on missing context for fold-invariant and case-varying inputs", () => {
  // Fold-invariant inputs — both families would denote the same name — still fail closed:
  // emitting either family's key would guess the target's family. Both families' keys for
  // unresolved tokens belong to the later occurrence/unresolved-use wiring, as separate
  // single-family entries, never a composite SchemaName.nameKey.
  for (const input of [
    "users",
    "  users  ",
    "`users`",
    "order",
    "first name",
    "é",
    "a".repeat(64),
  ]) {
    assert.equal(name(input), undefined, JSON.stringify(input));
  }
  // Case-varying inputs — the families would denote different names.
  for (const input of ["Users", "UserID", "`Users`", "ORDER"]) {
    assert.equal(name(input), undefined, JSON.stringify(input));
  }
});

test("name never issues a key it cannot consume", () => {
  // Every emitted nameKey is a canonical single-family key: feeding it back as previousNameKey
  // is accepted, in the same family.
  for (const input of [
    "users",
    "Users",
    "order",
    "first name",
    "`a``b`",
    "é",
    "a.b",
    "a".repeat(64),
  ]) {
    for (const context of [preserveContext, foldContext]) {
      const result = name(input, context);
      assert.ok(result, `${JSON.stringify(input)} with ${context}`);
      const again = name("next", result.nameKey);
      assert.ok(again, `emitted key not consumable: ${result.nameKey}`);
      assert.equal(JSON.parse(again.nameKey)[0], JSON.parse(result.nameKey)[0]);
    }
  }
});

test("name fails closed on unknown context", () => {
  const unknown = [
    "",
    "users",
    '"users"',
    "not json",
    '["preserve"]',
    '["preserve","users","extra"]',
    '["preserve",123]',
    '["unknown","users"]',
    '["Preserve","users"]',
    '["foldAscii","Users"]',
    '[["preserve","users"],["foldAscii","users"]]',
  ];
  for (const context of unknown) {
    assert.equal(name("users", context), undefined, context);
    assert.equal(name("Orders", context), undefined, context);
  }
  // One-argument PostgreSQL/SQLite implementations ignore such context; MySQL needs it and
  // refuses rather than guessing a family.
  assert.equal(name("users", "v2:Users"), undefined);
});

test("name rejects non-canonical and invalid previous context keys", () => {
  const raw = (family: string, semantic: string) => JSON.stringify([family, semantic]);
  // Both families: the parsed semantic name must pass the same rules as new input — nonempty,
  // no NUL, no non-BMP, at most 64 code points — even when the key shape is otherwise right.
  for (const family of ["preserve", "foldAscii"]) {
    assert.equal(name("users", raw(family, "")), undefined, `${family} empty`);
    assert.equal(name("users", raw(family, "a\u0000b")), undefined, `${family} NUL`);
    assert.equal(name("users", raw(family, "😀")), undefined, `${family} non-BMP`);
    assert.equal(name("users", raw(family, "\ud800")), undefined, `${family} lone surrogate`);
    assert.equal(name("users", raw(family, "a".repeat(65))), undefined, `${family} 65 code points`);
  }
  // A foldAscii key must carry the canonical folded semantic value, not a malformed spelling.
  assert.equal(name("users", '["foldAscii","Users"]'), undefined);
  assert.equal(name("users", '["foldAscii","USERID"]'), undefined);
  assert.equal(name("users", raw("foldAscii", "UserID")), undefined);
  // Only the exact builder-produced serialization is canonical context.
  assert.equal(name("users", '[ "preserve", "users" ]'), undefined);
  assert.equal(name("users", '["preserve", "users"]'), undefined);
  assert.equal(name("users", '["preserve","\\u0075sers"]'), undefined);
  // Canonical builder-produced keys remain accepted.
  assert.ok(name("users", preserveContext));
  assert.ok(name("users", foldContext));
});

test("name writes conditional backticks only when required", () => {
  // Bare when plain ASCII and no keyword of any category (ADR 0009).
  assert.equal(name("users", preserveContext)?.text, "users");
  assert.equal(name("Users", preserveContext)?.text, "Users");
  assert.equal(name("user_1$", preserveContext)?.text, "user_1$");
  // Backticks are dropped when not required, even when the input wrote them.
  assert.equal(name("`users`", preserveContext)?.text, "users");
  // Required: reserved words, any keyword, spaces, digit-leading, punctuation, inner backticks.
  assert.equal(name("order", preserveContext)?.text, "`order`");
  assert.equal(name("select", preserveContext)?.text, "`select`");
  assert.equal(name("action", preserveContext)?.text, "`action`");
  assert.equal(name("first name", preserveContext)?.text, "`first name`");
  assert.equal(name("1a", preserveContext)?.text, "`1a`");
  assert.equal(name("a.b", preserveContext)?.text, "`a.b`");
  assert.equal(name("users;", preserveContext)?.text, "`users;`");
  // Inner backticks are doubled, and a backticked input round-trips through its semantic name.
  assert.equal(name("a`b", preserveContext)?.text, "`a``b`");
  assert.deepEqual(name("`a``b`", preserveContext), {
    nameKey: '["preserve","a`b"]',
    text: "`a``b`",
  });
  // The text is family-independent: only the key folds.
  assert.equal(name("UserID", foldContext)?.text, "UserID");
});

test("name enforces 64 code points per identifier part", () => {
  const at64 = "a".repeat(64);
  assert.deepEqual(name(at64, preserveContext), {
    nameKey: `["preserve","${at64}"]`,
    text: at64,
  });
  assert.equal(name("a".repeat(65), preserveContext), undefined);
  // The limit counts the semantic name, so surrounding backticks do not count.
  assert.deepEqual(name(`\`${at64}\``, preserveContext), {
    nameKey: `["preserve","${at64}"]`,
    text: at64,
  });
  assert.equal(name(`\`${"a".repeat(65)}\``, preserveContext), undefined);
  // Code points, not bytes: multi-byte BMP characters count once each.
  const umlauts = "é".repeat(64);
  assert.equal(name(umlauts, preserveContext)?.text, `\`${umlauts}\``);
  assert.equal(name("é".repeat(65), preserveContext), undefined);
  // The limit applies with any context and without one.
  assert.equal(name("a".repeat(65), foldContext), undefined);
  assert.equal(name("a".repeat(65)), undefined);
});

test("name retains the lexer's non-BMP rejection", () => {
  assert.equal(name("😀", preserveContext), undefined);
  assert.equal(name("`😀`", preserveContext), undefined);
  assert.equal(name("a😀b", preserveContext), undefined);
  assert.equal(name("\ud800", preserveContext), undefined);
  // Rejected before family resolution, with or without context.
  assert.equal(name("😀"), undefined);
  assert.equal(name("😀", foldContext), undefined);
  // BMP non-ASCII is accepted and backticked, since it is not bare-writable.
  assert.deepEqual(name("é", preserveContext), {
    nameKey: '["preserve","é"]',
    text: "`é`",
  });
});

test("name is total and refuses empty, blank and NUL input", () => {
  for (const input of ["", "   ", "\t\n", "a\u0000b", "\u0000"]) {
    assert.equal(name(input, preserveContext), undefined, JSON.stringify(input));
    assert.equal(name(input), undefined, JSON.stringify(input));
  }
  // Total over adversarial input: never throws, and only ever returns the SchemaName shape.
  for (const input of ["`;", "``", "`", "\\", "${", "a".repeat(1000), "😀".repeat(100)]) {
    const result = name(input, preserveContext);
    if (result !== undefined) {
      assert.equal(typeof result.nameKey, "string", JSON.stringify(input));
      assert.equal(typeof result.text, "string", JSON.stringify(input));
    }
  }
});

test("the slice adds no package export", () => {
  assert.equal("name" in packageRoot, false);
  assert.equal("preserveNameKey" in packageRoot, false);
  assert.equal("foldAsciiNameKey" in packageRoot, false);
});

test("the slice leaves analyze behavior unchanged", () => {
  // `name` lives in its own module; the analyzer's output is untouched by it.
  const analysis = languageService.analyze("CREATE TABLE t (a INT);");
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    analysis.declarations.map((declaration) => declaration.key),
    ['[null,null,"t"]', '[null,null,"t","a"]'],
  );
  assert.deepEqual(
    analysis.symbols.map((symbol) => [symbol.kind, symbol.name]),
    [["table", "t"]],
  );
  assert.deepEqual(analysis.references, []);
});
