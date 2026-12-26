// The reference resolution of authored external tables (MYF-03 S2b, ADR 0065 Decision 10.4 Option
// A): a declaration the walk has reached is visible to foreign keys and view FROM clauses, in
// source order, and a foreign key's parent match uses the declaration's Option A
// `properties.columns` keys exactly — ordered column keys and arity, no permutation, leading
// subset, prefix, functional part, nonunique key or implicit primary-key resolution. Managed
// statements still never mutate an external table, and externals stay out of the semantic
// relations. The canonical writer lives in external-writer.test.ts (S3); seeds, onExternalUse
// and the driver check are later slices.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema, ExternalUse, SchemaDiffError } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  dialect,
  fromDatabaseSchema,
  MigrationPlanError,
  mysqlModel,
  resolveSemanticSchema,
} from "../src/index.ts";
import { caseKey, isAsciiName, referencePartKey } from "../src/model/names.ts";
import { scriptDiagnostics } from "../src/script-diagnostics.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const parse = (text: string) => run(dialect.parse(text));

/** The charset defaults of the canonical form, as in canonical.test.ts. */
const canonicalDefaults = {
  connection: { charset: "latin1", collation: "latin1_swedish_ci" },
  server: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
};

const modelOf = (text: string): DatabaseSchema => run(dialect.toDatabaseSchema(parse(text)));

/** The diagnostics of one document, or of combined documents, that the model rejects. */
const diagnosticsOf = (...documents: readonly string[]) => {
  const parts = documents.map(parse);
  const ast = parts.length === 1 ? parts[0]! : dialect.combineSchemas!(parts);
  const result = run(Effect.result(dialect.toDatabaseSchema(ast)));
  assert.ok(Result.isFailure(result), `${documents.join(" | ")} is accepted`);
  return (result.failure as SchemaDiffError).diagnostics;
};

const codes = (text: string) => diagnosticsOf(text).map((item) => item.code);

/** The single foreign key of the named table of a model. */
const foreignKeyOf = (model: DatabaseSchema, name: string) => {
  const table = model.tables.find((item) => item.name === name);
  assert.ok(table, name);
  const foreignKeys = table.constraints.filter((item) => item.kind === "ForeignKey");
  assert.equal(foreignKeys.length, 1);
  return foreignKeys[0]!;
};

test("a CREATE TABLE foreign key resolves against a visible external parent's exact key", () => {
  // Cross-database: the child is in the connection database, the parent in an undeclared one.
  const model = modelOf(`
    DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
  `);
  assert.deepEqual(
    model.tables.map((table) => table.identity),
    [{ name: "c" }],
  );
  assert.deepEqual(
    model.externals?.tables?.map((table) => table.identity),
    [{ name: "p", schema: "ext" }],
  );
  assert.deepEqual(foreignKeyOf(model, "c").properties, {
    columns: ["x"],
    database: "ext",
    referencedColumns: ["id"],
    table: "p",
  });
  // An exact composite primary key, and an exact composite UNIQUE key.
  for (const declaration of [
    "DECLARE EXTERNAL TABLE ext.p (a INT, b INT, PRIMARY KEY (a, b))",
    "DECLARE EXTERNAL TABLE ext.p (a INT, b INT, UNIQUE (a, b))",
  ]) {
    const composite = modelOf(`${declaration};
      CREATE TABLE c (x INT, y INT, FOREIGN KEY (x, y) REFERENCES ext.p (a, b));`);
    assert.deepEqual(foreignKeyOf(composite, "c").properties["referencedColumns"], ["a", "b"]);
  }
});

test("the Option A key match refuses wrong order, leading subset, arity, nonunique and missing columns", () => {
  const parent = "DECLARE EXTERNAL TABLE ext.p (a INT, b INT, PRIMARY KEY (a, b))";
  // Wrong order: a permutation of the key is not the key.
  assert.deepEqual(
    diagnosticsOf(`${parent};
      CREATE TABLE c (x INT, y INT, FOREIGN KEY (x, y) REFERENCES ext.p (b, a))`).map(
      ({ code, message, statement, table }) => ({ code, message, statement, table }),
    ),
    [
      {
        code: "MissingReferencedKey",
        message: "A foreign key of c: table ext.p has no primary key or unique index on (b, a)",
        statement: 1,
        table: { name: "c" },
      },
    ],
  );
  // Leading subset: fewer columns than the key, in order, is not the key either.
  assert.deepEqual(
    codes(`${parent}; CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (a))`),
    ["MissingReferencedKey"],
  );
  // Arity: the child and reference column counts differ.
  assert.deepEqual(
    diagnosticsOf(`${parent};
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (a, b))`).map(
      ({ code, message, statement }) => ({ code, message, statement }),
    ),
    [
      {
        code: "IncompatibleChange",
        message: "A foreign key of c: the foreign key and its reference differ in column count",
        statement: 1,
      },
    ],
  );
  // Nonunique: the referenced columns carry no primary or unique key.
  assert.deepEqual(
    codes(
      "DECLARE EXTERNAL TABLE ext.p (a INT, b INT); CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (a))",
    ),
    ["MissingReferencedKey"],
  );
  // Missing column: the parent does not declare a referenced column.
  assert.deepEqual(
    diagnosticsOf(
      "DECLARE EXTERNAL TABLE ext.p (a INT PRIMARY KEY); CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (z))",
    ).map(({ code, column, message, missing, statement }) => ({
      code,
      column,
      message,
      missing,
      statement,
    })),
    [
      {
        code: "UndeclaredColumn",
        column: "z",
        message: "A foreign key of c: z is not a column of ext.p",
        missing: { column: "z", table: { name: "p", schema: "ext" } },
        statement: 1,
      },
    ],
  );
});

test("a forward reference to a later external fails at the referencing statement", () => {
  // CREATE TABLE: unlike the managed missing-parent leniency, a later external declaration is
  // named by the diagnostic, located at the referencing statement.
  assert.deepEqual(
    diagnosticsOf(
      "CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id)); DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY)",
    ).map(({ code, message, statement, table }) => ({ code, message, statement, table })),
    [
      {
        code: "UndeclaredTable",
        message:
          "A foreign key of c refers to table ext.p, which no earlier CREATE TABLE or DECLARE EXTERNAL TABLE declares",
        statement: 0,
        table: { name: "c" },
      },
    ],
  );
  // ALTER TABLE: the existing missing-parent diagnostic covers a later external.
  assert.deepEqual(
    diagnosticsOf(
      "CREATE TABLE c (x INT); ALTER TABLE c ADD FOREIGN KEY (x) REFERENCES ext.p (id); DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY)",
    ).map(({ code, message, missing, statement }) => ({ code, message, missing, statement })),
    [
      {
        code: "UndeclaredTable",
        message:
          "ALTER TABLE c ADD FOREIGN KEY: table ext.p is not declared by an earlier statement",
        missing: { table: { name: "p", schema: "ext" } },
        statement: 1,
      },
    ],
  );
  // A view FROM clause fails too, through the existing qualifier diagnostic.
  assert.deepEqual(
    codes(
      "CREATE VIEW v AS SELECT id FROM ext.p; DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY)",
    ),
    ["UndeclaredNamespace"],
  );
  // Across combined documents, located in the referencing document.
  assert.deepEqual(
    diagnosticsOf(
      "CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id))",
      "DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY)",
    ).map(({ code, document, statement }) => ({ code, document, statement })),
    [{ code: "UndeclaredTable", document: 0, statement: 0 }],
  );
  // The reverse document order resolves.
  const parts = [
    parse("DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY)"),
    parse("CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id))"),
  ];
  const result = run(Effect.result(dialect.toDatabaseSchema(dialect.combineSchemas!(parts))));
  assert.ok(Result.isSuccess(result), "the external document first is accepted");
});

test("a forward case-variant reference to a later external is a located CaseMismatch", () => {
  // CREATE TABLE, table-name spelling: a later external declaration case-matching the target is
  // reported at the referencing statement, not silently lenient.
  const created = diagnosticsOf(`
    CREATE DATABASE ext;
    CREATE TABLE ext.c (x INT, FOREIGN KEY (x) REFERENCES ext.P (id));
    DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
  `);
  assert.deepEqual(
    created.map(({ code, statement }) => [code, statement]),
    [
      ["CaseMismatch", 1],
      ["ExternalInManagedNamespace", 2],
    ],
  );
  assert.equal(
    created[0]!.message,
    "A foreign key of ext.c refers to table ext.P, declared as p: the spellings differ only by case",
  );
  // CREATE TABLE, database spelling.
  const database = diagnosticsOf(`
    CREATE DATABASE ext;
    CREATE TABLE ext.c (x INT, FOREIGN KEY (x) REFERENCES EXT.p (id));
    DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
  `);
  assert.equal(database[0]!.code, "CaseMismatch");
  assert.equal(
    database[0]!.message,
    "A foreign key of ext.c refers to database EXT, declared as ext: the spellings differ only by case",
  );
  assert.equal(database[0]!.statement, 1);
  // A view FROM clause.
  const view = diagnosticsOf(`
    CREATE VIEW v AS SELECT id FROM ext.P;
    DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
  `);
  assert.deepEqual(
    view.map(({ code, message, statement }) => ({ code, message, statement })),
    [
      {
        code: "CaseMismatch",
        message: "View v reads ext.P, declared as p: the spellings differ only by case",
        statement: 0,
      },
    ],
  );
  // An ALTER TABLE foreign key.
  const altered = diagnosticsOf(`
    CREATE TABLE c (x INT);
    ALTER TABLE c ADD FOREIGN KEY (x) REFERENCES ext.P (id);
    DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
  `);
  assert.deepEqual(
    altered.map(({ code, message, statement }) => ({ code, message, statement })),
    [
      {
        code: "CaseMismatch",
        message:
          "ALTER TABLE c ADD FOREIGN KEY: table ext.P is declared as ext.p: the spellings differ only by case",
        statement: 1,
      },
    ],
  );
  // Across combined documents, the diagnostic keeps its document and statement origin.
  assert.deepEqual(
    diagnosticsOf(
      "CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.P (id))",
      "DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY)",
    ).map(({ code, document, statement }) => [code, document, statement]),
    [["CaseMismatch", 0, 0]],
  );
  // A forward exact-key reference keeps its existing diagnostics: UndeclaredTable in CREATE TABLE.
  assert.deepEqual(
    codes(`
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
      DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
    `),
    ["UndeclaredTable"],
  );
});

test("a self-reference follows the same external resolution path as other references", () => {
  // Forward exact-self: a later external declaration of the child's own key is a forward reference
  // and fails at the CREATE TABLE, not only at the later declaration.
  const forward = diagnosticsOf(`
    CREATE DATABASE ext;
    CREATE TABLE ext.c (x INT, FOREIGN KEY (x) REFERENCES ext.c (id));
    DECLARE EXTERNAL TABLE ext.c (id INT PRIMARY KEY);
  `);
  assert.deepEqual(
    forward.map(({ code, statement }) => [code, statement]),
    [
      ["UndeclaredTable", 1],
      ["ExternalInManagedNamespace", 2],
    ],
  );
  assert.equal(
    forward[0]!.message,
    "A foreign key of ext.c refers to table ext.c, which no earlier CREATE TABLE or DECLARE EXTERNAL TABLE declares",
  );
  // Reached exact-self: the reached external of the child's key runs key validation.
  const reached = diagnosticsOf(`
    CREATE DATABASE ext;
    DECLARE EXTERNAL TABLE ext.c (a INT PRIMARY KEY);
    CREATE TABLE ext.c (x INT, FOREIGN KEY (x) REFERENCES ext.c (z));
  `);
  assert.deepEqual(
    reached.map(({ code, statement }) => [code, statement]),
    [
      ["ExternalInManagedNamespace", 1],
      ["UndeclaredColumn", 2],
    ],
  );
  assert.deepEqual(reached[1]!.missing, { column: "z", table: { name: "c", schema: "ext" } });
  assert.equal(reached[1]!.message, "A foreign key of ext.c: z is not a column of ext.c");
  // A reached exact-self whose column exists but carries no key fails the key match.
  const noKey = diagnosticsOf(`
    CREATE DATABASE ext;
    DECLARE EXTERNAL TABLE ext.c (a INT PRIMARY KEY, b INT);
    CREATE TABLE ext.c (x INT, FOREIGN KEY (x) REFERENCES ext.c (b));
  `);
  assert.equal(noKey[1]!.code, "MissingReferencedKey");
  assert.equal(noKey[1]!.statement, 2);
  // A reached exact-self whose key matches validates cleanly.
  assert.deepEqual(
    codes(`
      CREATE DATABASE ext;
      DECLARE EXTERNAL TABLE ext.c (x INT PRIMARY KEY);
      CREATE TABLE ext.c (x INT, FOREIGN KEY (x) REFERENCES ext.c (x));
    `),
    ["ExternalInManagedNamespace"],
  );
  // Combined documents keep their origins in both directions.
  assert.deepEqual(
    diagnosticsOf(
      "CREATE DATABASE ext; CREATE TABLE ext.c (x INT, FOREIGN KEY (x) REFERENCES ext.c (id))",
      "DECLARE EXTERNAL TABLE ext.c (id INT PRIMARY KEY)",
    ).map(({ code, document, statement }) => [code, document, statement]),
    [
      ["UndeclaredTable", 0, 1],
      ["ExternalInManagedNamespace", 1, 0],
    ],
  );
  assert.deepEqual(
    diagnosticsOf(
      "CREATE DATABASE ext; DECLARE EXTERNAL TABLE ext.c (a INT PRIMARY KEY)",
      "CREATE TABLE ext.c (x INT, FOREIGN KEY (x) REFERENCES ext.c (z))",
    ).map(({ code, document, statement }) => [code, document, statement]),
    [
      ["ExternalInManagedNamespace", 0, 1],
      ["UndeclaredColumn", 1, 0],
    ],
  );
  // Genuine managed self-references, with no external declaration case-matching, are preserved:
  // unqualified and qualified stay silent through the base path's own self-check.
  modelOf("CREATE TABLE c (x INT PRIMARY KEY, y INT, FOREIGN KEY (y) REFERENCES c (x))");
  modelOf(`
    CREATE DATABASE ext;
    CREATE TABLE ext.c (x INT PRIMARY KEY, y INT, FOREIGN KEY (y) REFERENCES ext.c (x));
  `);
  // A case-variant self-reference keeps the base path's own CaseMismatch.
  assert.deepEqual(
    diagnosticsOf(`
      CREATE DATABASE ext;
      CREATE TABLE ext.c (x INT PRIMARY KEY, y INT, FOREIGN KEY (y) REFERENCES ext.C (x));
    `).map(({ code, message, statement }) => ({ code, message, statement })),
    [
      {
        code: "CaseMismatch",
        message:
          "A foreign key of ext.c refers to table ext.C, declared as c: the spellings differ only by case",
        statement: 1,
      },
    ],
  );
});

test("a case-variant reference to a reached external is a located CaseMismatch, not a missing object", () => {
  const declaration = "DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY)";
  // The table-name spelling, in a CREATE TABLE foreign key.
  assert.deepEqual(
    diagnosticsOf(`${declaration};
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.P (id))`).map(
      ({ code, message, statement, table }) => ({ code, message, statement, table }),
    ),
    [
      {
        code: "CaseMismatch",
        message:
          "A foreign key of c refers to table ext.P, declared as p: the spellings differ only by case",
        statement: 1,
        table: { name: "c" },
      },
    ],
  );
  // The database spelling, in a CREATE TABLE foreign key.
  assert.deepEqual(
    diagnosticsOf(`${declaration};
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES EXT.p (id))`).map(
      ({ code, message, statement }) => ({ code, message, statement }),
    ),
    [
      {
        code: "CaseMismatch",
        message:
          "A foreign key of c refers to database EXT, declared as ext: the spellings differ only by case",
        statement: 1,
      },
    ],
  );
  // Both spellings in a view FROM clause.
  assert.deepEqual(
    diagnosticsOf(`${declaration}; CREATE VIEW v AS SELECT id FROM ext.P`).map(
      ({ code, message, statement }) => ({ code, message, statement }),
    ),
    [
      {
        code: "CaseMismatch",
        message: "View v reads ext.P, declared as p: the spellings differ only by case",
        statement: 1,
      },
    ],
  );
  assert.deepEqual(
    diagnosticsOf(`${declaration}; CREATE VIEW v AS SELECT id FROM EXT.p`).map(
      ({ code, message, statement }) => ({ code, message, statement }),
    ),
    [
      {
        code: "CaseMismatch",
        message:
          "A FROM table of view v refers to database EXT, declared as ext: the spellings differ only by case",
        statement: 1,
      },
    ],
  );
  // Both spellings in an ALTER TABLE foreign key.
  for (const [reference, message] of [
    [
      "ext.P",
      "ALTER TABLE c ADD FOREIGN KEY: table ext.P is declared as ext.p: the spellings differ only by case",
    ],
    [
      "EXT.p",
      "ALTER TABLE c ADD FOREIGN KEY: table EXT.p is declared as ext.p: the spellings differ only by case",
    ],
  ] as const) {
    assert.deepEqual(
      diagnosticsOf(`${declaration};
        CREATE TABLE c (x INT);
        ALTER TABLE c ADD FOREIGN KEY (x) REFERENCES ${reference} (id)`).map(
        ({ code, message: text, statement }) => ({ code, message: text, statement }),
      ),
      [{ code: "CaseMismatch", message, statement: 2 }],
      reference,
    );
  }
  // A refused declaration in a managed database is still reached: the reference that previously
  // fell through silently is a CaseMismatch at the referencing statement.
  assert.deepEqual(
    diagnosticsOf(`
      CREATE DATABASE ext;
      DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
      CREATE TABLE ext.c (x INT, FOREIGN KEY (x) REFERENCES ext.P (id));
    `).map(({ code, statement }) => [code, statement]),
    [
      ["ExternalInManagedNamespace", 1],
      ["CaseMismatch", 2],
    ],
  );
  // Across combined documents, the diagnostic keeps its document and statement origin.
  assert.deepEqual(
    diagnosticsOf(declaration, "CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.P (id))").map(
      ({ code, document, statement }) => [code, document, statement],
    ),
    [["CaseMismatch", 1, 0]],
  );
  // Exact-key resolution and folded column keys are unaffected: an uppercase column reference
  // still resolves against the folded key.
  const model = modelOf(`
    DECLARE EXTERNAL TABLE ext.p (ID INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (ID));
  `);
  assert.deepEqual(foreignKeyOf(model, "c").properties["referencedColumns"], ["id"]);
});

test("the managed CREATE TABLE leniency is preserved for targets no external declaration names", () => {
  // A missing managed parent stays silent, and so does a parent declared later.
  const missing = modelOf("CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (id))");
  assert.deepEqual(foreignKeyOf(missing, "c").properties, {
    columns: ["x"],
    referencedColumns: ["id"],
    table: "p",
  });
  const forward = modelOf(`
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (id));
    CREATE TABLE p (id INT PRIMARY KEY);
  `);
  assert.deepEqual(
    forward.tables.map((table) => table.name),
    ["c", "p"],
  );
  // A qualified target in an undeclared database keeps its existing qualifier diagnostic, with no
  // external declaration anywhere.
  assert.deepEqual(codes("CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id))"), [
    "UndeclaredNamespace",
  ]);
});

test("a later managed declaration of the same key keeps the base behavior over a later external", () => {
  // The mixed later-managed/later-external case: the forward-reference diagnostic yields to the
  // managed declaration, so the base behavior is preserved.
  // Same-database child: the base is silent, and the later external adds only its own scope
  // diagnostic.
  assert.deepEqual(
    diagnosticsOf(`
      CREATE DATABASE ext;
      CREATE TABLE ext.c (x INT, FOREIGN KEY (x) REFERENCES p (id));
      CREATE TABLE ext.p (id INT PRIMARY KEY);
      DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
    `).map(({ code, statement }) => [code, statement]),
    [["ExternalInManagedNamespace", 3]],
  );
  // Cross-database child: the base qualifier diagnostic is preserved, not replaced by the
  // forward-reference diagnostic.
  assert.deepEqual(
    diagnosticsOf(`
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
      CREATE TABLE ext.p (id INT PRIMARY KEY);
      DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
    `).map(({ code, statement }) => [code, statement]),
    [["UndeclaredNamespace", 0]],
  );
  // Without the managed declaration, the later external is still a forward reference.
  assert.deepEqual(
    codes(`
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
      DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
    `),
    ["UndeclaredTable"],
  );
});

test("only a later managed declaration keeps the leniency over a forward external", () => {
  // An earlier managed declaration that a DROP removed does not suppress the forward external:
  // the reference fails at its own statement.
  const dropped = diagnosticsOf(`
    CREATE DATABASE ext;
    CREATE TABLE ext.p (id INT PRIMARY KEY);
    DROP TABLE ext.p;
    CREATE TABLE ext.c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
    DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
  `);
  assert.deepEqual(
    dropped.map(({ code, statement }) => [code, statement]),
    [
      ["UndeclaredTable", 3],
      ["ExternalInManagedNamespace", 4],
    ],
  );
  assert.equal(
    dropped[0]!.message,
    "A foreign key of ext.c refers to table ext.p, which no earlier CREATE TABLE or DECLARE EXTERNAL TABLE declares",
  );
  // A RENAME away is analogous.
  assert.deepEqual(
    diagnosticsOf(`
      CREATE DATABASE ext;
      CREATE TABLE ext.p (id INT PRIMARY KEY);
      RENAME TABLE ext.p TO ext.q;
      CREATE TABLE ext.c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
      DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
    `).map(({ code, statement }) => [code, statement]),
    [
      ["UndeclaredTable", 3],
      ["ExternalInManagedNamespace", 4],
    ],
  );
  // A later managed declaration case-matching the target keeps the base leniency, even when the
  // later external matches the target's exact key.
  assert.deepEqual(
    diagnosticsOf(`
      CREATE DATABASE ext;
      CREATE TABLE ext.c (x INT, FOREIGN KEY (x) REFERENCES ext.P (id));
      CREATE TABLE ext.p (id INT PRIMARY KEY);
      DECLARE EXTERNAL TABLE ext.P (id INT PRIMARY KEY);
    `).map(({ code, statement }) => [code, statement]),
    [
      ["ExternalInManagedNamespace", 3],
      ["CaseCollision", 3],
    ],
  );
});

test("an ALTER TABLE foreign key on a managed child resolves an external parent by the same rules", () => {
  // Exact composite primary and unique keys resolve.
  for (const declaration of [
    "DECLARE EXTERNAL TABLE ext.p (a INT, b INT, PRIMARY KEY (a, b))",
    "DECLARE EXTERNAL TABLE ext.p (a INT, b INT, UNIQUE (a, b))",
  ]) {
    const model = modelOf(`${declaration};
      CREATE TABLE c (x INT, y INT);
      ALTER TABLE c ADD FOREIGN KEY (x, y) REFERENCES ext.p (a, b);`);
    assert.deepEqual(foreignKeyOf(model, "c").properties["referencedColumns"], ["a", "b"]);
  }
  const start =
    "DECLARE EXTERNAL TABLE ext.p (a INT, b INT, PRIMARY KEY (a, b)); CREATE TABLE c (x INT, y INT)";
  for (const [actions, code, message] of [
    [
      "ADD FOREIGN KEY (x, y) REFERENCES ext.p (b, a)",
      "MissingReferencedKey",
      "ALTER TABLE c ADD FOREIGN KEY: table ext.p has no primary key or unique index on (b, a)",
    ],
    [
      "ADD FOREIGN KEY (x) REFERENCES ext.p (a, b)",
      "IncompatibleChange",
      "ALTER TABLE c ADD FOREIGN KEY: the foreign key and its reference differ in column count",
    ],
    [
      "ADD FOREIGN KEY (x, y) REFERENCES ext.p (a, z)",
      "UndeclaredColumn",
      "ALTER TABLE c ADD FOREIGN KEY: z is not a column of ext.p",
    ],
    [
      "ADD FOREIGN KEY (x, y) REFERENCES ext.q (a, b)",
      "UndeclaredTable",
      "ALTER TABLE c ADD FOREIGN KEY: table ext.q is not declared by an earlier statement",
    ],
  ] as const) {
    assert.deepEqual(
      diagnosticsOf(`${start}; ALTER TABLE c ${actions}`).map(
        ({ code: found, message: text, statement }) => ({ code: found, message: text, statement }),
      ),
      [{ code, message, statement: 2 }],
      actions,
    );
  }
});

test("a reached managed view takes precedence over an external declaration of the same key", () => {
  // ALTER TABLE: the base diagnostic for a view target is preserved when an external declaration
  // of the view's key is inserted before the child, instead of the external resolving.
  assert.deepEqual(
    diagnosticsOf(`
      CREATE DATABASE ext;
      CREATE VIEW ext.p AS SELECT 1 AS id;
      CREATE TABLE c (x INT);
      ALTER TABLE c ADD FOREIGN KEY (x) REFERENCES ext.p (id);
    `).map(({ code, message, missing, statement }) => ({ code, message, missing, statement })),
    [
      {
        code: "UndeclaredTable",
        message:
          "ALTER TABLE c ADD FOREIGN KEY: table ext.p is not declared by an earlier statement",
        missing: { table: { name: "p", schema: "ext" } },
        statement: 3,
      },
    ],
  );
  assert.deepEqual(
    diagnosticsOf(`
      CREATE DATABASE ext;
      CREATE VIEW ext.p AS SELECT 1 AS id;
      DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
      CREATE TABLE c (x INT);
      ALTER TABLE c ADD FOREIGN KEY (x) REFERENCES ext.p (id);
    `).map(({ code, statement }) => [code, statement]),
    [
      ["ExternalInManagedNamespace", 2],
      ["UndeclaredTable", 4],
    ],
  );
  // CREATE TABLE: likewise, the base diagnostic for a view target is preserved.
  assert.deepEqual(
    diagnosticsOf(`
      CREATE DATABASE ext;
      CREATE VIEW ext.p AS SELECT 1 AS id;
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
    `).map(({ code, message, statement }) => ({ code, message, statement })),
    [
      {
        code: "CaseMismatch",
        message:
          "A foreign key of c refers to table ext.p, declared as p: the spellings differ only by case",
        statement: 2,
      },
    ],
  );
  assert.deepEqual(
    diagnosticsOf(`
      CREATE DATABASE ext;
      CREATE VIEW ext.p AS SELECT 1 AS id;
      DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
    `).map(({ code, statement }) => [code, statement]),
    [
      ["ExternalInManagedNamespace", 2],
      ["CaseMismatch", 3],
    ],
  );
});

test("a reached managed relation or view case-matching the target keeps the base diagnostic", () => {
  // CREATE TABLE: the base CaseMismatch for a managed case-variant parent is preserved when an
  // external declaration exact-matching the reference is inserted before the child.
  const base = diagnosticsOf(`
    CREATE DATABASE ext;
    CREATE TABLE ext.P (id INT PRIMARY KEY);
    CREATE TABLE ext.c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
  `);
  assert.deepEqual(
    base.map(({ code, message, statement }) => ({ code, message, statement })),
    [
      {
        code: "CaseMismatch",
        message:
          "A foreign key of ext.c refers to table ext.p, declared as P: the spellings differ only by case",
        statement: 2,
      },
    ],
  );
  const withExternal = diagnosticsOf(`
    CREATE DATABASE ext;
    CREATE TABLE ext.P (id INT PRIMARY KEY);
    DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
    CREATE TABLE ext.c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
  `);
  assert.deepEqual(
    withExternal.map(({ code, statement }) => [code, statement]),
    [
      ["ExternalInManagedNamespace", 2],
      ["CaseCollision", 2],
      ["CaseMismatch", 3],
    ],
  );
  assert.equal(withExternal[2]!.message, base[0]!.message);
  // ALTER TABLE: the base UndeclaredTable is preserved.
  const alterBase = diagnosticsOf(`
    CREATE DATABASE ext;
    CREATE TABLE ext.P (id INT PRIMARY KEY);
    CREATE TABLE c (x INT);
    ALTER TABLE c ADD FOREIGN KEY (x) REFERENCES ext.p (id);
  `);
  assert.deepEqual(
    alterBase.map(({ code, message, statement }) => ({ code, message, statement })),
    [
      {
        code: "UndeclaredTable",
        message:
          "ALTER TABLE c ADD FOREIGN KEY: table ext.p is not declared by an earlier statement",
        statement: 3,
      },
    ],
  );
  const alterExternal = diagnosticsOf(`
    CREATE DATABASE ext;
    CREATE TABLE ext.P (id INT PRIMARY KEY);
    DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
    CREATE TABLE c (x INT);
    ALTER TABLE c ADD FOREIGN KEY (x) REFERENCES ext.p (id);
  `);
  assert.deepEqual(
    alterExternal.map(({ code, statement }) => [code, statement]),
    [
      ["ExternalInManagedNamespace", 2],
      ["CaseCollision", 2],
      ["UndeclaredTable", 4],
    ],
  );
  assert.equal(alterExternal[2]!.message, alterBase[0]!.message);
  // A view FROM clause: the base CaseMismatch is preserved.
  const viewExternal = diagnosticsOf(`
    CREATE DATABASE ext;
    CREATE TABLE ext.P (id INT PRIMARY KEY);
    DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
    CREATE VIEW v AS SELECT id FROM ext.p;
  `);
  assert.deepEqual(
    viewExternal.map(({ code, statement }) => [code, statement]),
    [
      ["ExternalInManagedNamespace", 2],
      ["CaseCollision", 2],
      ["CaseMismatch", 3],
    ],
  );
  assert.equal(
    viewExternal[2]!.message,
    "View v reads ext.p, declared as P: the spellings differ only by case",
  );
  // The database spelling is case-aware too: a live managed relation case-matching the target's
  // database keeps the base qualifier diagnostic.
  const databaseSpelling = diagnosticsOf(`
    CREATE DATABASE ext;
    CREATE TABLE ext.p (id INT PRIMARY KEY);
    DECLARE EXTERNAL TABLE EXT.p (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES EXT.p (id));
  `);
  assert.deepEqual(
    databaseSpelling.map(({ code, statement }) => [code, statement]),
    [
      ["CaseMismatch", 2],
      ["CaseMismatch", 3],
    ],
  );
  assert.equal(
    databaseSpelling[1]!.message,
    "A foreign key of c refers to database EXT, declared as ext: the spellings differ only by case",
  );
});

test("unqualified foreign-key targets inherit the child table's database, never an external", () => {
  // A qualified child's unqualified target resolves in the child's managed database, where the
  // managed parent wins; the external elsewhere is not read.
  const inherited = modelOf(`
    DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
    CREATE DATABASE app;
    CREATE TABLE app.p (id INT PRIMARY KEY);
    CREATE TABLE app.c (x INT, FOREIGN KEY (x) REFERENCES p (id));
  `);
  assert.deepEqual(foreignKeyOf(inherited, "c").properties, {
    columns: ["x"],
    database: "app",
    referencedColumns: ["id"],
    table: "p",
  });
  // A connection-database child's unqualified target has no database and reads no external table.
  const connection = modelOf(`
    DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (id));
  `);
  assert.deepEqual(foreignKeyOf(connection, "c").properties, {
    columns: ["x"],
    referencedColumns: ["id"],
    table: "p",
  });
  // ALTER TABLE likewise: the unqualified target is the connection database's, not ext.p's.
  assert.deepEqual(
    codes(`
      DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
      CREATE TABLE c (x INT);
      ALTER TABLE c ADD FOREIGN KEY (x) REFERENCES p (id);
    `),
    ["UndeclaredTable"],
  );
});

test("a view FROM clause reads a visible external table, and nothing else changes", () => {
  const model = modelOf(`
    DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
    CREATE VIEW v AS SELECT id FROM ext.p;
  `);
  assert.deepEqual(
    model.views?.map((view) => view.identity),
    [{ name: "v" }],
  );
  assert.deepEqual(
    model.externals?.tables?.map((table) => table.identity),
    [{ name: "p", schema: "ext" }],
  );
  // The view's column list is kept as written, unchecked against the external table.
  const listed = modelOf(`
    DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
    CREATE VIEW v (a) AS SELECT id FROM ext.p;
  `);
  assert.deepEqual(
    listed.views?.map((view) => view.columns),
    [["a"]],
  );
  // Across combined documents, the external document first.
  const parts = [
    parse("DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY)"),
    parse("CREATE VIEW v AS SELECT id FROM ext.p"),
  ];
  const combined = run(Effect.result(dialect.toDatabaseSchema(dialect.combineSchemas!(parts))));
  assert.ok(Result.isSuccess(combined), "the view reads the external across documents");
  // An unqualified FROM name stays in the connection database: the refused unqualified
  // declaration is not visible, and the view reports its existing unknown-table diagnostic.
  assert.deepEqual(
    diagnosticsOf(
      "DECLARE EXTERNAL TABLE p (id INT PRIMARY KEY); CREATE VIEW v AS SELECT id FROM p",
    ).map(({ code, statement }) => [code, statement]),
    [
      ["ExternalInManagedNamespace", 0],
      ["UnknownTable", 1],
    ],
  );
});

test("source-order visibility: a reference sees the declarations reached before it", () => {
  // A reference between two declarations of one key sees the first: it resolves against the
  // first shape, and the second declaration is only reported as its duplicate.
  assert.deepEqual(
    diagnosticsOf(`
      DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
      DECLARE EXTERNAL TABLE ext.p (a INT, b INT, PRIMARY KEY (a, b));
    `).map(({ code, statement }) => [code, statement]),
    [["DuplicateExternal", 2]],
  );
  // A reference after both declarations still sees the first: the second shape's columns are
  // unknown to it, and the duplicate is reported at its own statement.
  assert.deepEqual(
    diagnosticsOf(`
      DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
      DECLARE EXTERNAL TABLE ext.p (a INT, b INT, PRIMARY KEY (a, b));
      CREATE TABLE c (x INT, y INT, FOREIGN KEY (x, y) REFERENCES ext.p (a, b));
    `).map(({ code, statement }) => [code, statement]),
    [
      ["UndeclaredColumn", 2],
      ["DuplicateExternal", 1],
    ],
  );
  // A managed relation of the same key wins over a visible external.
  assert.deepEqual(
    codes(`
      CREATE DATABASE ext;
      CREATE TABLE ext.p (id INT PRIMARY KEY);
      DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
    `),
    ["ExternalInManagedNamespace"],
  );
});

test("external references are reads: managed statements never mutate the external table", () => {
  // The child foreign key and the view resolve, and ALTER, DROP, RENAME and CREATE INDEX on the
  // external itself remain refused with their existing diagnostics.
  const start = `
    DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
    CREATE VIEW v AS SELECT id FROM ext.p;
  `;
  assert.deepEqual(codes(`${start} ALTER TABLE ext.p ADD COLUMN y INT`), ["UndeclaredNamespace"]);
  assert.deepEqual(codes(`${start} DROP TABLE ext.p`), ["UndeclaredNamespace"]);
  assert.deepEqual(codes(`${start} RENAME TABLE ext.p TO ext.q`), ["UndeclaredNamespace"]);
  assert.deepEqual(codes(`${start} CREATE INDEX i ON ext.p (id)`), ["UndeclaredNamespace"]);
  // The external model is untouched by the managed statements around it.
  const model = modelOf(`${start} ALTER TABLE c ADD COLUMN y INT`);
  assert.deepEqual(model.externals?.tables, [
    {
      columns: [
        {
          // An inline key adds no implicit NOT NULL, as the S2a model states.
          constraints: [],
          dataType: { name: "int" },
          key: "id",
          name: "id",
        },
      ],
      constraints: [{ kind: "PrimaryKey", properties: { columns: ["id"] } }],
      identity: { name: "p", schema: "ext" },
      name: "p",
      options: {},
    },
  ]);
});

test("the semantic resolution treats an external table as a parent only, never a relation", () => {
  const model = modelOf(`
    DECLARE EXTERNAL TABLE ext.p (a INT, b INT, PRIMARY KEY (a, b));
    CREATE TABLE c (x INT, y INT, FOREIGN KEY (x, y) REFERENCES ext.p (a, b));
  `);
  const resolution = run(resolveSemanticSchema(model));
  // The external table gets no relation entry; the foreign key resolves against its identity.
  assert.deepEqual(
    resolution.schema.relations.map((relation) => relation.identity),
    [{ name: "c" }],
  );
  const child = resolution.schema.relations[0]!;
  assert.ok("foreignKeys" in child);
  assert.deepEqual(child.foreignKeys, [
    {
      columns: ["x", "y"],
      target: {
        columns: ["a", "b"],
        status: "resolved",
        table: { name: "p", schema: "ext" },
      },
    },
  ]);
  assert.deepEqual(resolution.diagnostics, []);
});

test("the semantic parent match against an external keeps the exact key rules", () => {
  const base = modelOf(`
    DECLARE EXTERNAL TABLE ext.p (a INT, b INT, PRIMARY KEY (a, b));
    CREATE TABLE c (x INT, y INT, FOREIGN KEY (x, y) REFERENCES ext.p (a, b));
  `);
  const withForeignKey = (
    change: (properties: Record<string, unknown>) => Record<string, unknown>,
  ): DatabaseSchema => ({
    ...base,
    tables: base.tables.map((table) => ({
      ...table,
      constraints: table.constraints.map((item) =>
        item.kind === "ForeignKey"
          ? ({ ...item, properties: change({ ...item.properties }) } as never)
          : item,
      ),
    })),
  });
  for (const [change, code] of [
    [
      (properties: Record<string, unknown>) => ({ ...properties, referencedColumns: ["b", "a"] }),
      "ineligible-target",
    ],
    [
      (properties: Record<string, unknown>) => ({ ...properties, referencedColumns: ["a"] }),
      "arity-mismatch",
    ],
    [
      (properties: Record<string, unknown>) => ({ ...properties, referencedColumns: ["a", "z"] }),
      "missing-target",
    ],
    [(properties: Record<string, unknown>) => ({ ...properties, table: "nope" }), "missing-target"],
  ] as const) {
    const resolution = run(resolveSemanticSchema(withForeignKey(change)));
    assert.deepEqual(
      resolution.diagnostics.map((diagnostic) => diagnostic.code),
      [`mysql.foreign-key.${code}`],
    );
    const child = resolution.schema.relations[0]!;
    assert.ok("foreignKeys" in child);
    assert.equal(child.foreignKeys[0]!.target.status, "unresolved");
  }
  // The wrong-order diagnostic keeps its existing wording, against the external identity.
  const resolution = run(
    resolveSemanticSchema(
      withForeignKey((properties) => ({ ...properties, referencedColumns: ["b", "a"] })),
    ),
  );
  assert.deepEqual(resolution.diagnostics[0], {
    code: "mysql.foreign-key.ineligible-target",
    message:
      'Foreign key on ["x","y"] referencing `ext`.`p` ["b","a"]. Reference, in order, all columns of the parent primary key or of a unique index without prefix or functional parts.',
    severity: "error",
    subjects: [
      { identity: { name: "c" }, kind: "relation" },
      { identity: { name: "p", schema: "ext" }, kind: "relation" },
    ],
  });
});

test("a profile without external support keeps references on the managed path", () => {
  const closed = mysqlModel({ supportsExternalTables: false });
  const result = run(
    Effect.result(
      closed.toDatabaseSchema(
        parse(`
          CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
          DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
        `),
      ),
    ),
  );
  assert.ok(Result.isFailure(result), "the declaration is accepted");
  // No visibility and no forward-reference pre-scan: the existing qualifier diagnostic and the
  // unsupported declaration, nothing from the reference resolution.
  assert.deepEqual(
    (result.failure as SchemaDiffError).diagnostics.map(({ code, statement }) => [code, statement]),
    [
      ["UndeclaredNamespace", 0],
      ["UnsupportedExternal", 1],
    ],
  );
});

// MYF-03 G1 (static control, user decision): the walk resolves an external foreign key without
// comparing types; generate refuses the incompatible ones statically, by the managed rules and
// the walk's target precedence. These tests lower through the dialect interface.

const lowerOf = (model: DatabaseSchema) =>
  run(Effect.result(dialect.lowerMigration({ procedures: [] }, model, model)));

test("the walk resolves an external foreign key untyped; generate refuses it statically (MYF-03 G1 static control)", () => {
  // The reverse signedness direction: the external parent is UNSIGNED, the child signed.
  const model = modelOf(`
    DECLARE EXTERNAL TABLE auth.users (id INT UNSIGNED PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));
  `);
  // The walk resolves the reference against the external parent without comparing types.
  assert.deepEqual(foreignKeyOf(model, "c").properties["referencedColumns"], ["id"]);
  // Generate refuses the incompatible types statically, as a plan diagnostic.
  const result = lowerOf(model);
  assert.ok(Result.isFailure(result), "the incompatible foreign key lowers");
  assert.ok(result.failure instanceof MigrationPlanError, result.failure.constructor.name);
  assert.deepEqual(
    result.failure.diagnostics.map(({ code, column, table }) => ({ code, column, table })),
    [{ code: "IncompatibleForeignKey", column: "x", table: { name: "c" } }],
  );
  // Exact parity with the equivalent managed target, through the same interface.
  const managed = modelOf(`
    CREATE DATABASE auth;
    CREATE TABLE auth.users (id INT UNSIGNED PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));
  `);
  const managedResult = lowerOf(managed);
  assert.ok(Result.isFailure(managedResult) && managedResult.failure instanceof MigrationPlanError);
  assert.deepEqual(result.failure.diagnostics, managedResult.failure.diagnostics);
});

test("the static control names the incompatible column of a composite external key (MYF-03 G1 static control)", () => {
  const model = modelOf(`
    DECLARE EXTERNAL TABLE auth.pair (a INT, b INT, PRIMARY KEY (a, b));
    CREATE TABLE c (x INT, y BIGINT, FOREIGN KEY (x, y) REFERENCES auth.pair (a, b));
  `);
  const result = lowerOf(model);
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
  // x INT against a INT is compatible; only the y BIGINT against b INT pair is diagnosed.
  assert.deepEqual(
    result.failure.diagnostics.map(({ code, column }) => ({ code, column })),
    [{ code: "IncompatibleForeignKey", column: "y" }],
  );
  assert.match(result.failure.diagnostics[0]!.message, /joins column y to auth\.pair\.b/);
});

test("an unqualified foreign-key target never type-checks against an external table (MYF-03 G1 static control)", () => {
  // The reference stays on the managed path: an unqualified target inherits the child's
  // database and never resolves externally, so no external type diagnostic can fire.
  const model = modelOf(`
    DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
    CREATE TABLE c (x BIGINT, FOREIGN KEY (x) REFERENCES auth.users (id));
  `);
  const unqualified: DatabaseSchema = {
    ...model,
    tables: model.tables.map((table) =>
      table.name === "c"
        ? {
            ...table,
            constraints: table.constraints.map((item) =>
              item.kind === "ForeignKey"
                ? {
                    ...item,
                    properties: Object.fromEntries(
                      Object.entries(item.properties).filter(([key]) => key !== "database"),
                    ),
                  }
                : item,
            ),
          }
        : table,
    ),
  };
  const result = lowerOf(unqualified);
  const plan =
    Result.isFailure(result) && result.failure instanceof MigrationPlanError
      ? result.failure.diagnostics
      : [];
  assert.deepEqual(
    plan.filter((item) => item.code === "IncompatibleForeignKey"),
    [],
  );
});

test("a compatible external foreign key lowers through the dialect (MYF-03 G1 static control)", () => {
  const model = modelOf(`
    DECLARE EXTERNAL TABLE auth.users (id VARCHAR(20) PRIMARY KEY);
    CREATE TABLE c (x VARCHAR(10), FOREIGN KEY (x) REFERENCES auth.users (id));
  `);
  const result = lowerOf(model);
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : "");
});

test("the static control follows the proven DECIMAL and family alignment through the dialect (MYF-03 native alignment)", () => {
  // DECIMAL precision and scale differences are compatible, as the pinned server accepts them.
  for (const sql of [
    `DECLARE EXTERNAL TABLE auth.users (id DECIMAL(10,2) PRIMARY KEY);
     CREATE TABLE c (x DECIMAL(12,2), FOREIGN KEY (x) REFERENCES auth.users (id));`,
    `DECLARE EXTERNAL TABLE auth.users (id DECIMAL(10,3) PRIMARY KEY);
     CREATE TABLE c (x DECIMAL(10,2), FOREIGN KEY (x) REFERENCES auth.users (id));`,
  ]) {
    const result = lowerOf(modelOf(sql));
    assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : sql);
  }
  // A numeric-family difference is still refused, with exact managed-target parity.
  const external = modelOf(`
    DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
    CREATE TABLE c (x DECIMAL(10,2), FOREIGN KEY (x) REFERENCES auth.users (id));
  `);
  const managed = modelOf(`
    CREATE DATABASE auth;
    CREATE TABLE auth.users (id INT PRIMARY KEY);
    CREATE TABLE c (x DECIMAL(10,2), FOREIGN KEY (x) REFERENCES auth.users (id));
  `);
  const externalResult = lowerOf(external);
  const managedResult = lowerOf(managed);
  assert.ok(
    Result.isFailure(externalResult) && externalResult.failure instanceof MigrationPlanError,
  );
  assert.ok(Result.isFailure(managedResult) && managedResult.failure instanceof MigrationPlanError);
  assert.deepEqual(
    externalResult.failure.diagnostics.map(({ code }) => code),
    ["IncompatibleForeignKey"],
  );
  assert.deepEqual(externalResult.failure.diagnostics, managedResult.failure.diagnostics);
});

test("the numeric-vs-string boundary refuses managed and external targets with parity (MYF-03 review)", () => {
  // A numeric column and a string column never join, in either direction, whether the target is
  // managed or external: the boundary diagnostic is the managed one, byte-identical.
  for (const [parent, child] of [
    ["INT", "VARCHAR(10)"],
    ["VARCHAR(10)", "INT"],
  ] as const) {
    const external = modelOf(`
      DECLARE EXTERNAL TABLE auth.users (id ${parent} PRIMARY KEY);
      CREATE TABLE c (x ${child}, FOREIGN KEY (x) REFERENCES auth.users (id));
    `);
    const managed = modelOf(`
      CREATE DATABASE auth;
      CREATE TABLE auth.users (id ${parent} PRIMARY KEY);
      CREATE TABLE c (x ${child}, FOREIGN KEY (x) REFERENCES auth.users (id));
    `);
    const externalResult = lowerOf(external);
    const managedResult = lowerOf(managed);
    assert.ok(
      Result.isFailure(externalResult) && externalResult.failure instanceof MigrationPlanError,
      `${parent} / ${child}: external accepted`,
    );
    assert.ok(
      Result.isFailure(managedResult) && managedResult.failure instanceof MigrationPlanError,
      `${parent} / ${child}: managed accepted`,
    );
    assert.deepEqual(
      externalResult.failure.diagnostics.map(({ code }) => code),
      ["IncompatibleForeignKey"],
      `${parent} / ${child}`,
    );
    assert.deepEqual(
      externalResult.failure.diagnostics,
      managedResult.failure.diagnostics,
      `${parent} / ${child}: parity`,
    );
  }
});

// MYF-03 fail-closed non-ASCII (decision 2026-12-25 item 11): exact non-ASCII spellings resolve
// and are preserved; proven ASCII folding is unchanged; unproven non-ASCII aliases are refused
// with the dedicated UnprovenCaseAlias diagnostic instead of an ordinary absence that the
// script-diagnostics adapter could suppress as a missing external. No Unicode mapping is
// invented, and managed name folding is untouched. The native evidence: under
// lower_case_table_names 1 MySQL stored ΟΣ as οσ where the JavaScript fold produces ος (final
// sigma), and stored İ as i where the JavaScript fold produces i+U+0307.

const OS_CAPS = "ΟΣ"; // ΟΣ
const osRegular = "οσ"; // οσ — what MySQL stored
const osFinal = "ος"; // ος — what the JavaScript fold produces (final sigma)
const I_DOT = "İ"; // İ
const iDot = "i̇"; // i+U+0307 — what the JavaScript fold produces
const UMLAUT_CAPS = "Ä";
const umlaut = "ä";

test("the reference part key folds ASCII provenly and keeps non-ASCII parts exact", () => {
  // ASCII parts fold with the proven ASCII fold, exactly as the managed fold does for ASCII.
  assert.equal(referencePartKey("App"), "app");
  assert.equal(referencePartKey("IDM_App"), "idm_app");
  assert.equal(isAsciiName("App"), true);
  // A part carrying any non-ASCII character keeps its exact spelling, whole — no partial fold.
  assert.equal(referencePartKey(OS_CAPS), OS_CAPS);
  assert.equal(referencePartKey(osRegular), osRegular);
  assert.equal(referencePartKey(I_DOT), I_DOT);
  assert.equal(referencePartKey(UMLAUT_CAPS), UMLAUT_CAPS);
  assert.equal(referencePartKey("AppÖ"), "AppÖ");
  assert.equal(isAsciiName(OS_CAPS), false);
  assert.equal(isAsciiName("AppÖ"), false);
  // The managed fold is untouched: caseKey still folds full Unicode (final sigma included).
  assert.equal(caseKey(OS_CAPS), osFinal);
  assert.notEqual(caseKey(OS_CAPS), osRegular);
  assert.equal(caseKey(I_DOT), iDot);
  assert.equal(caseKey("App"), "app");
});

test("exact non-ASCII spellings resolve and are preserved (fail-closed non-ASCII)", () => {
  const model = modelOf(`
    DECLARE EXTERNAL TABLE ext.${osRegular} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${osRegular} (id));
    CREATE VIEW v AS SELECT id FROM ext.${osRegular};
  `);
  assert.deepEqual(
    model.externals?.tables?.map((table) => table.identity),
    [{ name: osRegular, schema: "ext" }],
  );
  assert.deepEqual(foreignKeyOf(model, "c").properties, {
    columns: ["x"],
    database: "ext",
    referencedColumns: ["id"],
    table: osRegular,
  });
});

test("unproven non-ASCII aliases are refused with the dedicated diagnostic, not an ordinary absence", () => {
  // The native evidence pair: the declaration ΟΣ, the reference οσ — the spellings MySQL itself
  // equates under setting 1, which no proven fold can compare.
  const fk = diagnosticsOf(`
    DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${osRegular} (id));
  `);
  assert.deepEqual(
    fk.map(({ code, statement }) => [code, statement]),
    [["UnprovenCaseAlias", 1]],
  );
  assert.equal(
    fk[0]!.message,
    `A foreign key of c refers to table ext.${osRegular} whose spelling carries non-ASCII characters and matches no declaration exactly: no Unicode fold is proven, so a possible case alias is refused; write the exact stored spelling`,
  );
  // The reverse direction: the declaration İ, the ASCII reference i — MySQL stored İ as i. The
  // message names the declaration side that carries the non-ASCII spelling.
  const reverse = diagnosticsOf(`
    DECLARE EXTERNAL TABLE ext.${I_DOT} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.i (id));
  `);
  assert.deepEqual(
    reverse.map(({ code, statement }) => [code, statement]),
    [["UnprovenCaseAlias", 1]],
  );
  assert.equal(
    reverse[0]!.message,
    `A foreign key of c refers to table ext.i which matches no declaration exactly; database ext declares the non-ASCII spelling ext.${I_DOT}, which no proven fold can compare, so a possible case alias is refused; write the exact stored spelling`,
  );
  // A pair the invented JavaScript fold used to match (Ä/ä) is refused the same way, without
  // claiming a proven case relationship.
  const umlautPair = diagnosticsOf(`
    DECLARE EXTERNAL TABLE ext.${UMLAUT_CAPS} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${umlaut} (id));
  `);
  assert.deepEqual(
    umlautPair.map(({ code }) => code),
    ["UnprovenCaseAlias"],
  );
  // The view FROM path and the ALTER TABLE path refuse the same alias with the dedicated code.
  const view = diagnosticsOf(`
    DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);
    CREATE VIEW v AS SELECT id FROM ext.${osRegular};
  `);
  assert.deepEqual(
    view.map(({ code, statement }) => [code, statement]),
    [["UnprovenCaseAlias", 1]],
  );
  assert.equal(
    view[0]!.message,
    `View v reads ext.${osRegular} whose spelling carries non-ASCII characters and matches no declaration exactly: no Unicode fold is proven, so a possible case alias is refused; write the exact stored spelling`,
  );
  const altered = diagnosticsOf(`
    DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT);
    ALTER TABLE c ADD FOREIGN KEY (x) REFERENCES ext.${osRegular} (id);
  `);
  assert.deepEqual(
    altered.map(({ code, statement }) => [code, statement]),
    [["UnprovenCaseAlias", 2]],
  );
  // The dedicated diagnostic carries no structured missing object: it is not an absence.
  assert.equal(fk[0]!.missing, undefined);
  assert.equal(altered[0]!.missing, undefined);
});

test("ASCII case variants keep their proven CaseMismatch (ASCII behavior preserved)", () => {
  const reached = diagnosticsOf(`
    DECLARE EXTERNAL TABLE ext.P (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
  `);
  assert.deepEqual(
    reached.map(({ code, statement }) => [code, statement]),
    [["CaseMismatch", 1]],
  );
  assert.equal(
    reached[0]!.message,
    "A foreign key of c refers to table ext.p, declared as P: the spellings differ only by case",
  );
  const forward = diagnosticsOf(`
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.P (id));
    DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
  `);
  assert.deepEqual(
    forward.map(({ code }) => code),
    ["CaseMismatch"],
  );
  // An ASCII reference that is genuinely missing keeps its ordinary absence, even in a document
  // whose external declarations are all ASCII.
  const missing = diagnosticsOf(`
    DECLARE EXTERNAL TABLE ext.P (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.nosuch (id));
  `);
  assert.deepEqual(
    missing.map(({ code }) => code),
    ["UndeclaredNamespace"],
  );
});

test("managed name behavior is unchanged by the fail-closed external relation", () => {
  // A managed non-ASCII case variant keeps the managed path and its CaseMismatch.
  const managed = diagnosticsOf(`
    CREATE DATABASE ext;
    CREATE TABLE ext.${UMLAUT_CAPS} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${umlaut} (id));
  `);
  assert.deepEqual(
    managed.map(({ code }) => code),
    ["CaseMismatch"],
  );
  assert.equal(
    managed[0]!.message,
    `A foreign key of c refers to table ext.${umlaut}, declared as ${UMLAUT_CAPS}: the spellings differ only by case`,
  );
  // A purely managed document never reports the dedicated code, even for non-ASCII names: the
  // view's missing non-ASCII target keeps its ordinary managed absence.
  const pure = diagnosticsOf(`
    CREATE DATABASE ext;
    CREATE TABLE ext.${UMLAUT_CAPS} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${umlaut} (id));
    CREATE VIEW v AS SELECT id FROM ext.ö;
  `);
  assert.deepEqual(
    pure.map(({ code }) => code),
    ["CaseMismatch", "UnknownTable"],
  );
});

test("the script-diagnostics adapter shows the dedicated refusal instead of suppressing an absence", () => {
  // Before the dedicated diagnostic, the alias document's only walk diagnostic was an
  // UndeclaredNamespace absence, which this adapter suppresses as a missing external — the
  // document passed silently with the alias reference in its model. The dedicated code is not an
  // absence, so it is shown and fails the statement.
  const alias = scriptDiagnostics(
    parse(`
      DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${osRegular} (id));
    `),
  );
  assert.deepEqual([...alias.failed], [1]);
  assert.deepEqual(
    alias.shown.get(1)?.map(({ code }) => code),
    ["UnprovenCaseAlias"],
  );
  // The exact non-ASCII document stays clean, and the ASCII variant still shows CaseMismatch.
  const exact = scriptDiagnostics(
    parse(`
      DECLARE EXTERNAL TABLE ext.${osRegular} (id INT PRIMARY KEY);
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${osRegular} (id));
    `),
  );
  assert.deepEqual([...exact.failed], []);
  const ascii = scriptDiagnostics(
    parse(`
      DECLARE EXTERNAL TABLE ext.P (id INT PRIMARY KEY);
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
    `),
  );
  assert.deepEqual([...ascii.failed], [1]);
  assert.deepEqual(
    ascii.shown.get(1)?.map(({ code }) => code),
    ["CaseMismatch"],
  );
});

// Review turn 20: the declaration, namespace, seed, lowering and canonical paths read the same
// fail-closed relation as the reference paths. A pair no Unicode fold can compare is refused with
// the dedicated UnprovenCaseAlias diagnostic — never asserted as a proven case collision or
// mismatch, never silently hidden, and never resolved through an invented mapping. Proven ASCII
// case pairs keep their established CaseCollision/CaseMismatch, and purely managed documents keep
// the managed fold untouched.

test("external declarations that may alias are refused with the dedicated diagnostic, not a case collision (review turn 20, blocker 1)", () => {
  // Both declaration orders of the unproven pair: the old JavaScript fold equated Ä with ä and
  // reported a CaseCollision, asserting an unproven case relationship.
  for (const [first, second] of [
    [UMLAUT_CAPS, umlaut],
    [umlaut, UMLAUT_CAPS],
  ] as const) {
    const diagnostics = diagnosticsOf(`
      DECLARE EXTERNAL TABLE ext.${first} (id INT PRIMARY KEY);
      DECLARE EXTERNAL TABLE ext.${second} (id INT PRIMARY KEY);
    `);
    assert.deepEqual(
      diagnostics.map(({ code, statement }) => [code, statement]),
      [["UnprovenCaseAlias", 1]],
      `${first} then ${second}`,
    );
    assert.match(diagnostics[0]!.message, /may differ only by case: no Unicode fold is proven/);
  }
  // The proven ASCII pair keeps its established CaseCollision, byte-identical.
  const ascii = diagnosticsOf(`
    DECLARE EXTERNAL TABLE ext.P (id INT PRIMARY KEY);
    DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
  `);
  assert.deepEqual(
    ascii.map(({ code }) => code),
    ["CaseCollision"],
  );
  assert.equal(
    ascii[0]!.message,
    "Relations P and p of one database differ only by case: their meaning depends on lower_case_table_names",
  );
  // The cross direction, in either declaration order: a managed table and an external declaration
  // that may alias are refused with the dedicated diagnostic, not a case collision. The managed
  // table's own UndeclaredNamespace (its database is undeclared here) is its own pre-existing
  // diagnostic, not the pair's.
  for (const [managed, external] of [
    [UMLAUT_CAPS, umlaut],
    [umlaut, UMLAUT_CAPS],
  ] as const) {
    const cross = diagnosticsOf(`
      CREATE TABLE ext.${managed} (id INT PRIMARY KEY);
      DECLARE EXTERNAL TABLE ext.${external} (id INT PRIMARY KEY);
    `);
    assert.deepEqual(
      cross.map(({ code }) => code),
      ["UndeclaredNamespace", "UnprovenCaseAlias"],
      `managed ${managed}, external ${external}`,
    );
    const reversed = diagnosticsOf(`
      DECLARE EXTERNAL TABLE ext.${external} (id INT PRIMARY KEY);
      CREATE TABLE ext.${managed} (id INT PRIMARY KEY);
    `);
    assert.deepEqual(
      reversed.map(({ code }) => code),
      ["UndeclaredNamespace", "UnprovenCaseAlias"],
      `external ${external}, managed ${managed}`,
    );
  }
  // The proven ASCII cross pair keeps its CaseCollision in either order.
  for (const document of [
    `CREATE TABLE ext.P (id INT PRIMARY KEY); DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);`,
    `DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY); CREATE TABLE ext.P (id INT PRIMARY KEY);`,
  ]) {
    assert.deepEqual(
      diagnosticsOf(document).map(({ code }) => code),
      ["UndeclaredNamespace", "CaseCollision"],
      document,
    );
  }
});

test("an external declaration whose database may alias a managed one is refused with the dedicated diagnostic (review turn 20, blocker 1)", () => {
  // Both spelling directions: the old namespaceCase fold equated Ä with ä and reported a
  // CaseMismatch, asserting an unproven case relationship.
  for (const [declared, written] of [
    [UMLAUT_CAPS, umlaut],
    [umlaut, UMLAUT_CAPS],
  ] as const) {
    const diagnostics = diagnosticsOf(`
      CREATE DATABASE ${declared};
      DECLARE EXTERNAL TABLE ${written}.t (id INT PRIMARY KEY);
    `);
    assert.deepEqual(
      diagnostics.map(({ code, statement }) => [code, statement]),
      [["UnprovenCaseAlias", 1]],
      `declared ${declared}, written ${written}`,
    );
    assert.equal(
      diagnostics[0]!.message,
      `External table ${written}.t refers to database ${written}, declared as ${declared}: no Unicode fold is proven for their non-ASCII spellings, so the possible case alias is refused; write the exact stored spelling`,
    );
  }
  // The proven ASCII variant keeps its established CaseMismatch, byte-identical.
  const ascii = diagnosticsOf(`
    CREATE DATABASE EXT;
    DECLARE EXTERNAL TABLE ext.t (id INT PRIMARY KEY);
  `);
  assert.deepEqual(
    ascii.map(({ code }) => code),
    ["CaseMismatch"],
  );
  assert.equal(
    ascii[0]!.message,
    "External table ext.t refers to database ext, declared as EXT: the spellings differ only by case",
  );
  // An exact managed database keeps its established scope refusal.
  const exact = diagnosticsOf(`
    CREATE DATABASE ext;
    DECLARE EXTERNAL TABLE ext.t (id INT PRIMARY KEY);
  `);
  assert.deepEqual(
    exact.map(({ code }) => code),
    ["ExternalInManagedNamespace"],
  );
});

test("the alias candidacy matrix is explicit: exact, proven variant, unproven pair, true missing (review turn 20, blocker 2)", () => {
  // The static relation is the fail-closed per-part relation — the driver's settings-1/2
  // relation — and resolution is exact-only at every setting, so nothing fails open at setting 0:
  // a proven ASCII case variant is refused as a CaseMismatch, as the managed paths have always
  // refused it, and an unproven pair is refused with the dedicated diagnostic.
  // 1. Exact non-ASCII spelling: resolves.
  const exact = modelOf(`
    DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${OS_CAPS} (id));
  `);
  assert.equal(foreignKeyOf(exact, "c").properties["table"], OS_CAPS);
  // 2. Proven ASCII case variant: CaseMismatch, never a resolution.
  assert.deepEqual(
    diagnosticsOf(`
      DECLARE EXTERNAL TABLE ext.P (id INT PRIMARY KEY);
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
    `).map(({ code }) => code),
    ["CaseMismatch"],
  );
  // 3. Unproven non-ASCII pair, target side: the dedicated diagnostic.
  assert.deepEqual(
    diagnosticsOf(`
      DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${osRegular} (id));
    `).map(({ code }) => code),
    ["UnprovenCaseAlias"],
  );
  // 4. Unproven pair, declaration side (the native-proven İ/i direction): the dedicated
  //    diagnostic, naming the declaration that carries the non-ASCII spelling.
  assert.deepEqual(
    diagnosticsOf(`
      DECLARE EXTERNAL TABLE ext.${I_DOT} (id INT PRIMARY KEY);
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.i (id));
    `).map(({ code }) => code),
    ["UnprovenCaseAlias"],
  );
  // 5. True missing, all-ASCII document: the ordinary absence, byte-identical to before the
  //    fail-closed relation existed.
  assert.deepEqual(
    diagnosticsOf(`
      DECLARE EXTERNAL TABLE ext.P (id INT PRIMARY KEY);
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.nosuch (id));
    `).map(({ code }) => code),
    ["UndeclaredNamespace"],
  );
  // 6. Documented fail-closed over-refusal (review turn 21 blocker 3 — accepted as the price of
  //    claiming no universal fold property): an all-ASCII true-missing reference near a
  //    non-ASCII declaration is refused with the dedicated diagnostic even when the names have
  //    different code-point lengths — no length premise is claimed, so the pair is unproven, not
  //    proven distinct. The message names the declaration side, so it stays truthful about which
  //    spelling carries the non-ASCII characters.
  const overRefused = diagnosticsOf(`
    DECLARE EXTERNAL TABLE ext.${UMLAUT_CAPS} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.nosuch (id));
  `);
  assert.deepEqual(
    overRefused.map(({ code }) => code),
    ["UnprovenCaseAlias"],
  );
  assert.equal(
    overRefused[0]!.message,
    `A foreign key of c refers to table ext.nosuch which matches no declaration exactly; database ext declares the non-ASCII spelling ext.${UMLAUT_CAPS}, which no proven fold can compare, so a possible case alias is refused; write the exact stored spelling`,
  );
  // 7. The same over-refusal for a same-length name (the turn-20 residual, explicitly accepted).
  const sameLength = diagnosticsOf(`
    DECLARE EXTERNAL TABLE ext.${UMLAUT_CAPS} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.x (id));
  `);
  assert.deepEqual(
    sameLength.map(({ code }) => code),
    ["UnprovenCaseAlias"],
  );
  // 8. A reference whose DATABASE is proven distinct from every declaration's — an all-ASCII
  //    schema whose proven fold differs — keeps its ordinary absence: the candidacy compares
  //    both identity parts.
  assert.deepEqual(
    diagnosticsOf(`
      DECLARE EXTERNAL TABLE other.${UMLAUT_CAPS} (id INT PRIMARY KEY);
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.x (id));
    `).map(({ code }) => code),
    ["UndeclaredNamespace"],
  );
});

test("the managed-precedence guard uses the fail-closed part key, so a managed decoy cannot suppress the dedicated refusal (review turn 20, blocker 4)", () => {
  // The reviewer's document: a managed table whose old-fold key matched the alias target kept
  // the reference on the managed path, where the only diagnostics were suppressible absences —
  // the script-diagnostics adapter showed nothing and the document passed silently.
  const text = `
    CREATE TABLE EXT.${UMLAUT_CAPS} (id INT PRIMARY KEY);
    DECLARE EXTERNAL TABLE ext.${UMLAUT_CAPS} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${umlaut} (id));
  `;
  const diagnostics = diagnosticsOf(text);
  assert.deepEqual(
    diagnostics.map(({ code, statement }) => [code, statement]),
    [
      ["UndeclaredNamespace", 0],
      ["UnprovenCaseAlias", 2],
    ],
  );
  // The flow now fails at the reference statement with the dedicated diagnostic shown.
  const flow = scriptDiagnostics(parse(text));
  assert.deepEqual([...flow.failed], [2]);
  assert.deepEqual(
    flow.shown.get(2)?.map(({ code }) => code),
    ["UnprovenCaseAlias"],
  );
  assert.equal(flow.hasLocalFailure, true);
  // The view and ALTER paths refuse the same alias through the same guard.
  const view = diagnosticsOf(`
    CREATE TABLE EXT.${UMLAUT_CAPS} (id INT PRIMARY KEY);
    DECLARE EXTERNAL TABLE ext.${UMLAUT_CAPS} (id INT PRIMARY KEY);
    CREATE VIEW v AS SELECT id FROM ext.${umlaut};
  `);
  assert.deepEqual(
    view.map(({ code }) => code),
    ["UndeclaredNamespace", "UnprovenCaseAlias"],
  );
  const altered = diagnosticsOf(`
    CREATE TABLE EXT.${UMLAUT_CAPS} (id INT PRIMARY KEY);
    DECLARE EXTERNAL TABLE ext.${UMLAUT_CAPS} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT);
    ALTER TABLE c ADD FOREIGN KEY (x) REFERENCES ext.${umlaut} (id);
  `);
  assert.deepEqual(
    altered.map(({ code }) => code),
    ["UndeclaredNamespace", "UnprovenCaseAlias"],
  );
  // A proven ASCII managed decoy still takes precedence, as before: the reference stays on the
  // managed path and keeps the managed CaseMismatch, and the dedicated code never fires for a
  // proven pair.
  const ascii = diagnosticsOf(`
    CREATE DATABASE EXT;
    CREATE TABLE EXT.P (id INT PRIMARY KEY);
    DECLARE EXTERNAL TABLE ext.P (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));
  `);
  assert.deepEqual(
    ascii.map(({ code }) => code),
    ["CaseMismatch", "CaseMismatch"],
  );
  assert.ok(ascii.every((item) => item.code !== "UnprovenCaseAlias"));
  // A purely managed document never reports the dedicated code: the managed fold is untouched.
  const pure = diagnosticsOf(`
    CREATE DATABASE ext;
    CREATE TABLE ext.${UMLAUT_CAPS} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${umlaut} (id));
  `);
  assert.deepEqual(
    pure.map(({ code }) => code),
    ["CaseMismatch"],
  );
});

test("an exact forward declaration keeps its established path in every reference path (review turn 20, blocker 5)", () => {
  // A later exact declaration is a source-order absence, not an alias: the dedicated check runs
  // only when no later declaration case-matches at all.
  // CREATE TABLE foreign key: UndeclaredTable, as before.
  assert.deepEqual(
    diagnosticsOf(`
      CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${OS_CAPS} (id));
      DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);
    `).map(({ code, statement }) => [code, statement]),
    [["UndeclaredTable", 0]],
  );
  // View FROM: the established base path — UndeclaredNamespace while the database is undeclared.
  assert.deepEqual(
    diagnosticsOf(`
      CREATE VIEW v AS SELECT id FROM ext.${OS_CAPS};
      DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);
    `).map(({ code, statement }) => [code, statement]),
    [["UndeclaredNamespace", 0]],
  );
  // ALTER TABLE: UndeclaredTable, as before.
  assert.deepEqual(
    diagnosticsOf(`
      CREATE TABLE c (x INT);
      ALTER TABLE c ADD FOREIGN KEY (x) REFERENCES ext.${OS_CAPS} (id);
      DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);
    `).map(({ code, statement }) => [code, statement]),
    [["UndeclaredTable", 1]],
  );
  // A forward proven ASCII variant keeps its CaseMismatch in every path.
  assert.deepEqual(
    diagnosticsOf(`
      CREATE VIEW v AS SELECT id FROM ext.P;
      DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);
    `).map(({ code }) => code),
    ["CaseMismatch"],
  );
  // Documented over-refusal (blocker 2): an ASCII forward reference whose later declarations
  // include an unrelated non-ASCII name in the same database is refused with the dedicated
  // diagnostic — structurally indistinguishable from the native-proven İ/i direction.
  assert.deepEqual(
    diagnosticsOf(`
      CREATE VIEW v AS SELECT id FROM ext.p;
      DECLARE EXTERNAL TABLE ext.${UMLAUT_CAPS} (id INT PRIMARY KEY);
    `).map(({ code }) => code),
    ["UnprovenCaseAlias"],
  );
  // Combined documents: the same decisions hold across a combined schema, where the declaration
  // lives in another document.
  const combined = diagnosticsOf(
    `CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${osRegular} (id));`,
    `DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);`,
  );
  assert.deepEqual(
    combined.map(({ code }) => code),
    ["UnprovenCaseAlias"],
  );
  const combinedExact = modelOf(`
    DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);
  `);
  assert.equal(combinedExact.externals?.tables?.length, 1);
});

// Review turn 21, blocker 1: declaration alias detection compares BOTH identity parts with
// compareNameParts — never an exact schema spelling only. A full-identity possible alias —
// neither part proven distinct, at least one part unproven — is refused with the dedicated
// diagnostic in either declaration order, for external/external and managed/external pairs, and
// the writer, the canonical form and the use callback all refuse it too. Exact duplicates and
// pure-ASCII behavior are preserved.

test("declarations whose databases may alias are refused in either order, external and managed (review turn 21, blocker 1)", () => {
  // The reviewer's reproduction: the schemas İ and i are an unproven pair while the table names
  // are exact — the old scan required an exact schema spelling and stayed silent.
  for (const [first, second] of [
    [I_DOT, "i"],
    ["i", I_DOT],
  ] as const) {
    const diagnostics = diagnosticsOf(`
      DECLARE EXTERNAL TABLE ${first}.t (id INT PRIMARY KEY);
      DECLARE EXTERNAL TABLE ${second}.t (id INT PRIMARY KEY);
    `);
    assert.deepEqual(
      diagnostics.map(({ code, statement }) => [code, statement]),
      [["UnprovenCaseAlias", 1]],
      `${first}.t then ${second}.t`,
    );
  }
  // The managed/external direction, in either declaration order. The managed table's own
  // UndeclaredNamespace (its database is undeclared here) is its own pre-existing diagnostic.
  for (const [managed, external] of [
    [I_DOT, "i"],
    ["i", I_DOT],
  ] as const) {
    const forward = diagnosticsOf(`
      CREATE TABLE ${managed}.t (id INT PRIMARY KEY);
      DECLARE EXTERNAL TABLE ${external}.t (id INT PRIMARY KEY);
    `);
    assert.deepEqual(
      forward.map(({ code, statement }) => [code, statement]),
      [
        ["UndeclaredNamespace", 0],
        ["UnprovenCaseAlias", 1],
      ],
      `managed ${managed}.t then external ${external}.t`,
    );
    const reversed = diagnosticsOf(`
      DECLARE EXTERNAL TABLE ${external}.t (id INT PRIMARY KEY);
      CREATE TABLE ${managed}.t (id INT PRIMARY KEY);
    `);
    assert.deepEqual(
      reversed.map(({ code, statement }) => [code, statement]),
      [
        ["UndeclaredNamespace", 1],
        ["UnprovenCaseAlias", 1],
      ],
      `external ${external}.t then managed ${managed}.t`,
    );
  }
  // Pure-ASCII behavior is preserved: a proven case variant keeps its CaseCollision, an exact
  // duplicate keeps its DuplicateExternal, and a schema case variant alone is not a collision —
  // accepted, as the declaration registries have always kept the database spelling exact.
  assert.deepEqual(
    diagnosticsOf(
      `DECLARE EXTERNAL TABLE ext.P (id INT PRIMARY KEY); DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY);`,
    ).map(({ code }) => code),
    ["CaseCollision"],
  );
  assert.deepEqual(
    diagnosticsOf(
      `DECLARE EXTERNAL TABLE ext.P (id INT PRIMARY KEY); DECLARE EXTERNAL TABLE ext.P (id INT PRIMARY KEY);`,
    ).map(({ code }) => code),
    ["DuplicateExternal"],
  );
  const schemaVariant = modelOf(
    `DECLARE EXTERNAL TABLE Ext.t (id INT PRIMARY KEY); DECLARE EXTERNAL TABLE ext.t (id INT PRIMARY KEY);`,
  );
  assert.equal(schemaVariant.externals?.tables?.length, 2);
});

test("the writer, the canonical form and the use callback all refuse a full-identity declaration alias (review turn 21, blocker 1)", () => {
  // Hand-restored: the walk refuses the pair, so the model is built from an accepted
  // single-declaration model with the alias declaration added by spread.
  const base = modelOf(`DECLARE EXTERNAL TABLE ${I_DOT}.t (id INT PRIMARY KEY);`);
  const first = (base.externals?.tables ?? [])[0]!;
  const aliased: DatabaseSchema = {
    ...base,
    externals: {
      tables: [first, { ...first, identity: { name: "t", schema: "i" }, name: "t" }],
    },
  };
  // The writer refuses the model instead of writing both declarations.
  const written = run(Effect.result(fromDatabaseSchema(aliased)));
  assert.ok(Result.isFailure(written), "the writer accepted the alias pair");
  assert.match(written.failure.message, /no Unicode fold is proven/);
  // Canonical refuses before omitting the externals.
  const canonical = run(Effect.result(canonicalDatabaseSchema(aliased, canonicalDefaults)));
  assert.ok(Result.isFailure(canonical), "canonical accepted the alias pair");
  assert.match(canonical.failure.message, /no Unicode fold is proven/);
  // The failing replay never reports a use: an FK to the exact first declaration records nothing.
  const uses: ExternalUse[] = [];
  const replayed = run(
    Effect.result(
      dialect.toDatabaseSchema(
        parse(`
          DECLARE EXTERNAL TABLE ${I_DOT}.t (id INT PRIMARY KEY);
          DECLARE EXTERNAL TABLE i.t (id INT PRIMARY KEY);
          CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ${I_DOT}.t (id));
        `),
        "after",
        { onExternalUse: (use) => uses.push(use) },
      ),
    ),
  );
  assert.ok(Result.isFailure(replayed), "the alias document replayed");
  assert.deepEqual(uses, []);
});

// Review turn 21, blocker 3: no code-point length premise is claimed. İ is one code point and
// i+U+0307 is two — the pair is unproven, not proven distinct, so the combining-mark alias is
// refused with the dedicated diagnostic through replay and the script-diagnostics adapter
// instead of falling to a suppressible ordinary absence.

test("a combining-mark alias of a non-ASCII declaration is unproven, not proven distinct (review turn 21, blocker 3)", () => {
  const combining = "i\u0307";
  const document = `
    DECLARE EXTERNAL TABLE ext.${I_DOT} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${combining} (id));
  `;
  const diagnostics = diagnosticsOf(document);
  assert.deepEqual(
    diagnostics.map(({ code, statement }) => [code, statement]),
    [["UnprovenCaseAlias", 1]],
  );
  assert.match(diagnostics[0]!.message, /no Unicode fold is proven/);
  // The script-diagnostics adapter shows the refusal and fails the statement — where the length
  // shortcut once produced a suppressible absence and a silently clean flow.
  const flow = scriptDiagnostics(parse(document));
  assert.deepEqual([...flow.failed], [1]);
  assert.deepEqual(
    flow.shown.get(1)?.map(({ code }) => code),
    ["UnprovenCaseAlias"],
  );
  assert.equal(flow.hasLocalFailure, true);
  // The exact non-ASCII control still resolves.
  const exact = modelOf(`
    DECLARE EXTERNAL TABLE ext.${I_DOT} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${I_DOT} (id));
  `);
  assert.equal(foreignKeyOf(exact, "c").properties["table"], I_DOT);
});

// Review turn 22, item 1: createView read the external case registry by the managed fold key and
// never ran the shared full-identity scan, so a view declared AFTER a may-alias external table
// produced only a suppressible UndeclaredNamespace — the script-diagnostics adapter showed
// nothing. It now mirrors createTable: the managed registry keeps relationCaseKey, the external
// registry is read by externalDeclarationKey, and the shared scan refuses the pair before the
// view is registered.

test("a view declaration that may alias an external table is refused in either order (review turn 22, item 1)", () => {
  // The reviewer's reproduction: view after declaration.
  const forward = `
    CREATE TABLE base (id INT);
    DECLARE EXTERNAL TABLE ext.${UMLAUT_CAPS} (id INT PRIMARY KEY);
    CREATE VIEW ext.${umlaut} AS SELECT id FROM base;
  `;
  assert.deepEqual(
    diagnosticsOf(forward).map(({ code, statement }) => [code, statement]),
    [
      ["UndeclaredNamespace", 2],
      ["UnprovenCaseAlias", 2],
    ],
  );
  // The flow now fails at the view statement with the dedicated diagnostic shown, where it was
  // silently clean before.
  const flow = scriptDiagnostics(parse(forward));
  assert.deepEqual([...flow.failed], [2]);
  assert.deepEqual(
    flow.shown.get(2)?.map(({ code }) => code),
    ["UnprovenCaseAlias"],
  );
  assert.equal(flow.hasLocalFailure, true);
  // Reverse order: the declaration's own scan sees the managed view, as before.
  const reversed = `
    CREATE TABLE base (id INT);
    CREATE VIEW ext.${umlaut} AS SELECT id FROM base;
    DECLARE EXTERNAL TABLE ext.${UMLAUT_CAPS} (id INT PRIMARY KEY);
  `;
  assert.deepEqual(
    diagnosticsOf(reversed).map(({ code, statement }) => [code, statement]),
    [
      ["UndeclaredNamespace", 1],
      ["UnprovenCaseAlias", 2],
    ],
  );
  // Cross-schema: the view's database may alias the external table's database while the names
  // are exact — the full-identity rule compares both parts.
  const cross = `
    CREATE TABLE base (id INT);
    DECLARE EXTERNAL TABLE i.t (id INT PRIMARY KEY);
    CREATE VIEW ${I_DOT}.t AS SELECT id FROM base;
  `;
  assert.deepEqual(
    diagnosticsOf(cross).map(({ code, statement }) => [code, statement]),
    [
      ["UndeclaredNamespace", 2],
      ["UnprovenCaseAlias", 2],
    ],
  );
  // ASCII control: a proven variant keeps its CaseCollision through the declaration key.
  const ascii = `
    CREATE TABLE base (id INT);
    DECLARE EXTERNAL TABLE ext.P (id INT PRIMARY KEY);
    CREATE VIEW ext.p AS SELECT id FROM base;
  `;
  assert.deepEqual(
    diagnosticsOf(ascii).map(({ code, statement }) => [code, statement]),
    [
      ["UndeclaredNamespace", 2],
      ["CaseCollision", 2],
    ],
  );
});
