import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { SemanticColumn, SemanticValueDomain } from "@uncutsql/core";
import { generator as effectGenerator } from "@uncutsql/generator-effect";
import { generator as kyselyGenerator } from "@uncutsql/generator-kysely";
import { mapper } from "@uncutsql/typescript";

const known = <T>(value: T) => ({ status: "known", value }) as const;
const nested = (domain: SemanticValueDomain, nullable = true) => ({ domain, nullable });
const text = { kind: "text" } as const;
const table = { name: "documents" };

const column = (key: string, domain: SemanticValueDomain): SemanticColumn => ({
  computed: known(null),
  default: known("none"),
  identity: { key, table },
  identityGeneration: known("none"),
  insert: { allowed: known(true), explicitNull: known("accepted"), omission: known("allowed") },
  name: key,
  readNullable: known(true),
  type: {
    declared: known(domain),
    enforcement: known("enforced"),
    possibleValues: known([domain]),
  },
  update: { allowed: known(true), explicitNull: known("accepted") },
});

const columns = [
  column("tags", { element: nested(text, false), kind: "list" }),
  column("profile", {
    fields: [
      { ...nested(text, false), name: "name" },
      {
        ...nested({ element: nested({ kind: "real" }), kind: "list", length: 2 }),
        name: "home point",
      },
    ],
    kind: "struct",
  }),
  column("scores", {
    key: text,
    kind: "map",
    value: nested({ element: nested({ kind: "real" }, false), kind: "list" }),
  }),
];

test("the mapper and both generators render list, struct and map columns", () => {
  const { effect, kysely } = Effect.runSync(
    Effect.gen(function* () {
      const { schema } = yield* mapper.map(
        {
          dialect: "sqlite",
          relations: [
            {
              columns,
              foreignKeys: [],
              identity: table,
              keys: [],
              kind: "table",
              name: "documents",
              status: "resolved",
            },
          ],
        },
        {},
      );
      return {
        effect: yield* effectGenerator.generate(schema, {}),
        kysely: yield* kyselyGenerator.generate(schema, {}),
      };
    }),
  );
  const kyselyContent = kysely.artifacts.map(({ content }) => content).join("\n");
  for (const expected of [
    '"profile": Generated<{ readonly "name": string; readonly "home point": readonly (number | null)[] | null; } | null>;',
    '"scores": Generated<readonly { readonly "key": string; readonly "value": readonly number[] | null; }[] | null>;',
    '"tags": Generated<readonly string[] | null>;',
  ]) {
    assert.ok(kyselyContent.includes(expected), `${expected}\n${kyselyContent}`);
  }
  const effectContent = effect.artifacts.map(({ content }) => content).join("\n");
  for (const expected of [
    '["tags"]: sqlField(Schema.Union([Schema.Array(Schema.String), Schema.Null])',
    '["home point"]: Schema.Union([Schema.Array(Schema.Union([Schema.Finite, Schema.Null])), Schema.Null])',
    '["scores"]: sqlField(Schema.Union([Schema.Array(Schema.Struct({',
    '["value"]: Schema.Union([Schema.Array(Schema.Finite), Schema.Null])',
  ]) {
    assert.ok(effectContent.includes(expected), `${expected}\n${effectContent}`);
  }
});
