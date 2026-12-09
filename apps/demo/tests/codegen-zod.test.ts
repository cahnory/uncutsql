import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import { generator as effectGenerator } from "@uncutsql/generator-effect";
import { generator as kyselyGenerator } from "@uncutsql/generator-kysely";
import { generator as zodGenerator } from "@uncutsql/generator-zod";
import { dialect } from "@uncutsql/sqlite";
import { mapper } from "@uncutsql/typescript";

const sql = `
CREATE TABLE accounts (id INTEGER PRIMARY KEY, email TEXT NOT NULL);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES accounts (id)
);
CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
`;

const check = `
import { Schema } from "effect";

import { Orders as EffectOrders } from "./models.ts";
import type { AccountsId as EffectAccountsId } from "./models.ts";
import type { AccountsId as KyselyAccountsId, NotesId } from "./database.ts";
import { Accounts, Orders } from "./schemas.ts";

const account = Accounts.select.parse({ email: "a@b.c", id: 1 });
const order = Orders.select.parse({ customer_id: 1, id: 2 });

export const kysely: KyselyAccountsId = account.id;
export const kyselyCustomer: KyselyAccountsId = order.customer_id;
export const effect: EffectAccountsId = account.id;
export const effectCustomer: EffectAccountsId = order.customer_id;
// A written key is checked and keeps its brand.
export const written: KyselyAccountsId = Orders.insert.parse({ customer_id: 1 }).customer_id;
export const effectWritten: KyselyAccountsId = Schema.decodeUnknownSync(EffectOrders.insert)({
  customer_id: 1,
}).customer_id;

// @ts-expect-error A key of another identity is rejected.
export const otherId: NotesId = account.id;
// @ts-expect-error A foreign key keeps the identity of its target.
export const otherCustomer: NotesId = order.customer_id;
// @ts-expect-error A plain number is not a key.
export const plain: typeof account.id = 1;
export const insert: typeof Accounts.insert._zod.input = { email: "a@b.c", id: 1 };
`;

test("a Zod-parsed key is assignable to the Kysely and Effect IDs of the same profile", (t) => {
  const generated = Effect.runSync(
    Effect.gen(function* () {
      const structural = yield* dialect.parse(sql).pipe(Effect.flatMap(dialect.toDatabaseSchema));
      const { schema: semantic } = yield* dialect.resolveSemanticSchema!(structural);
      const { schema } = yield* mapper.map(semantic, {});
      return [
        yield* kyselyGenerator.generate(schema, {}),
        yield* effectGenerator.generate(schema, {}),
        yield* zodGenerator.generate(schema, {}),
      ];
    }),
  );
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-zod-demo-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "dir",
  );
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  for (const { content, path } of generated.flatMap(({ artifacts }) => artifacts)) {
    writeFileSync(join(cwd, path), content);
  }
  assert.match(generated[1]!.artifacts[0]!.content, /AccountsId\.check\(Schema\.isInt\(\)\)/);
  assert.match(
    generated[2]!.artifacts[0]!.content,
    /\["customer_id"\]: AccountsId\.check\(z\.int\(\)\)/,
  );
  writeFileSync(join(cwd, "check.ts"), check);
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
      "--noEmit",
      "--allowImportingTsExtensions",
      "--strict",
      "--exactOptionalPropertyTypes",
      "--skipLibCheck",
      "--module",
      "NodeNext",
      "--target",
      "ES2023",
      "check.ts",
    ],
    { cwd, encoding: "utf8" },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
