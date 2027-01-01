// Statement groups (ADR 0065 Decision 4) against the statement-recording fake server: the step
// split, the order of a group's statements, each failure point and resumption.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { dialect } from "@uncutsql/mysql";

import { MysqlExecutionError } from "../src/error.ts";
import { mysqlExecutor, mysqlProfile } from "../src/index.ts";
import { checkScript } from "../src/script.ts";
import { endsStep, splitSteps } from "../src/steps.ts";
import { fakeServer, historyRow, progressRow, withConnections } from "./fake-server.ts";
import type { FakeServer, Row } from "./fake-server.ts";

const desired: DatabaseSchema = Effect.runSync(
  Effect.flatMap(dialect.parse("CREATE DATABASE app;"), (ast) => dialect.toDatabaseSchema(ast)),
);

const TARGET = "mysql://app@localhost/shop?socket=%2Ftmp%2Ffake.sock";

const source = (up: string, down?: string): MigrationSource =>
  migrationSource({ down: down ?? { reason: "Fixture has no rollback SQL." }, id: 1, up });

const executor = mysqlExecutor(mysqlProfile);
const verify = () => Effect.void;

const apply = (server: FakeServer, file: MigrationSource) =>
  withConnections(server.open, () =>
    Effect.runPromise(executor.apply(TARGET, [file], desired, verify)),
  );

const rollback = (server: FakeServer, file: MigrationSource) =>
  withConnections(server.open, () =>
    Effect.runPromise(
      executor.rollback(TARGET, [file], desired, verify, { id: file.id, sha256: file.sha256 }),
    ),
  );

const failure = async (promise: Promise<unknown>): Promise<MysqlExecutionError> => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof MysqlExecutionError);
    return error;
  }
  assert.fail("expected the run to fail");
};

/** The migration's own statements succeed. */
const answer = (sql: string): readonly Row[] | undefined =>
  /^(CREATE TABLE app\.|DROP TABLE app\.|INSERT INTO app\.|UPDATE app\.|DELETE FROM app\.|TRUNCATE )/.test(
    sql,
  )
    ? []
    : undefined;

/** A server on which the first statement that `matches` fails once, with `cause`. */
const failingOnce = (
  matches: (sql: string) => boolean,
  cause = "boom",
  override?: (sql: string) => readonly Row[] | undefined,
) => {
  let failed = false;
  return fakeServer(answer, {
    override: (sql) => {
      if (!failed && matches(sql)) {
        failed = true;
        throw new Error(cause);
      }
      return override?.(sql);
    },
  });
};

/** The statements from the first step on, with the reads and writes abbreviated. */
const trace = (statements: readonly string[], from = 0): string[] =>
  statements.slice(from).flatMap((sql) => {
    if (sql.startsWith("SELECT ENGINE AS engine")) {
      return ["engine"];
    }
    const progress = /^UPDATE `__uncutsql_progress` SET statements_done = (\d+)/.exec(sql);
    if (progress) {
      return [`progress ${progress[1]}`];
    }
    if (sql.startsWith("UPDATE `__uncutsql_progress` SET last_error")) {
      return ["last_error"];
    }
    if (sql.startsWith("SELECT RELEASE_LOCK")) {
      return ["release"];
    }
    if (sql === "SELECT ROW_COUNT() AS affected" || answer(sql) !== undefined) {
      return [sql];
    }
    return ["START TRANSACTION", "COMMIT", "ROLLBACK", "SHOW WARNINGS"].includes(sql) ? [sql] : [];
  });

/** The index of the first engine check, where the first group begins. */
const groupStart = (statements: readonly string[]): number =>
  statements.findIndex((sql) => sql.startsWith("SELECT ENGINE AS engine"));

const CREATE = "CREATE TABLE app.t (x INT)";
const INSERT = "INSERT INTO app.t VALUES (1)";
const UPDATE = "UPDATE app.t SET x = x + 1";
const DELETE = "DELETE FROM app.t WHERE x = 0";
const DROP = "DROP TABLE app.u";
const mixed = source([CREATE, INSERT, UPDATE, DELETE, DROP].join(";\n"));

/** The group of `mixed`: statements 2 to 4. */
const groupTrace = [
  "engine",
  "START TRANSACTION",
  INSERT,
  UPDATE,
  DELETE,
  "progress 4",
  "SELECT ROW_COUNT() AS affected",
  "COMMIT",
];

test("steps: a run of INSERT, UPDATE and DELETE is one group; TRUNCATE and DDL are alone", () => {
  const steps = splitSteps(
    Effect.runSync(
      checkScript([CREATE, INSERT, UPDATE, "TRUNCATE t", DELETE, DROP, INSERT].join(";\n")),
    ),
  );
  assert.deepEqual(
    steps.map((step) => step.map(({ number }) => number)),
    [[1], [2, 3], [4], [5], [6], [7]],
  );
  assert.deepEqual(
    [0, 1, 2, 3, 4].map((done) => endsStep(steps, done)),
    [true, true, false, true, true],
  );
});

test("a group runs in one transaction with its progress, between DDL steps", async () => {
  const server = fakeServer(answer);
  await apply(server, mixed);
  const all = trace(server.statements);
  const at = all.indexOf(CREATE);
  assert.deepEqual(all.slice(at), [
    CREATE,
    "START TRANSACTION",
    "progress 1",
    "COMMIT",
    ...groupTrace,
    DROP,
    "START TRANSACTION",
    "progress 5",
    "COMMIT",
    // The history row and the progress row's removal.
    "START TRANSACTION",
    "COMMIT",
    "release",
  ]);
  // One engine check for the one target, and one inspection for the whole group.
  const group = server.statements.slice(
    groupStart(server.statements),
    server.statements.indexOf(DROP),
  );
  assert.equal(group.filter((sql) => sql.startsWith("SELECT ENGINE")).length, 1);
  assert.equal(group.filter((sql) => sql === "SELECT DATABASE() AS db").length, 1);
});

test("a rollback runs its data statements in a group", async () => {
  const file = source(CREATE, [UPDATE, DELETE, DROP].join(";\n"));
  const server = fakeServer(answer, {
    existingTables: ["__uncutsql_migrations", "__uncutsql_progress"],
    historyRows: [historyRow(file)],
  });
  await rollback(server, file);
  assert.deepEqual(trace(server.statements, groupStart(server.statements)).slice(0, 8), [
    "engine",
    "START TRANSACTION",
    UPDATE,
    DELETE,
    "progress 2",
    "SELECT ROW_COUNT() AS affected",
    "COMMIT",
    DROP,
  ]);
});

test("DDL-only files send no group statement", async () => {
  const server = fakeServer(answer);
  await apply(server, source([CREATE, DROP].join(";\n")));
  assert.ok(
    !server.statements.some((sql) =>
      /^SELECT ENGINE|^SELECT ROW_COUNT|^SHOW WARNINGS|^ROLLBACK/.test(sql),
    ),
  );
});

const remedy = "Fix the cause, then run apply again to resume at statement 2.";

/** Known failures: where, the message, and the trace from the group on. */
const known: readonly (readonly [string, (sql: string) => boolean, string, string[]])[] = [
  [
    "START TRANSACTION",
    (sql) => sql === "START TRANSACTION",
    `Migration 1 stopped before statement 2 of 5: boom. No statement of its group ran; statement 1 is committed. ${remedy}`,
    ["engine", "START TRANSACTION", "ROLLBACK", "SHOW WARNINGS", "last_error", "release"],
  ],
  [
    "the first statement",
    (sql) => sql === INSERT,
    `Migration 1 stopped at statement 2 of 5 (${INSERT}): boom. Statement 2 was rolled back with its group; statement 1 is committed. ${remedy}`,
    ["engine", "START TRANSACTION", INSERT, "ROLLBACK", "SHOW WARNINGS", "last_error", "release"],
  ],
  [
    "a later statement",
    (sql) => sql === UPDATE,
    `Migration 1 stopped at statement 3 of 5 (${UPDATE}): boom. Statements 2–3 were rolled back with their group; statement 1 is committed. ${remedy}`,
    [
      "engine",
      "START TRANSACTION",
      INSERT,
      UPDATE,
      "ROLLBACK",
      "SHOW WARNINGS",
      "last_error",
      "release",
    ],
  ],
  [
    "the progress update",
    (sql) => sql.startsWith("UPDATE `__uncutsql_progress` SET statements_done = 4"),
    `Migration 1 stopped after statement 4 of 5: Record migration progress: boom. Statements 2–4 were rolled back with their group; statement 1 is committed. ${remedy}`,
    [...groupTrace.slice(0, 6), "ROLLBACK", "SHOW WARNINGS", "last_error", "release"],
  ],
];

for (const [name, matches, message, expected] of known) {
  test(`a failure at ${name} rolls the group back, and the next run reruns it`, async () => {
    // Statement 1's START TRANSACTION (its progress update) is not the group's.
    let engineChecked = false;
    let failed = false;
    const server = fakeServer(answer, {
      override: (sql) => {
        engineChecked ||= sql.startsWith("SELECT ENGINE");
        if (engineChecked && !failed && matches(sql)) {
          failed = true;
          throw new Error("boom");
        }
        return undefined;
      },
    });
    const error = await failure(apply(server, mixed));
    assert.equal(error.message, message);
    assert.deepEqual(trace(server.statements, groupStart(server.statements)), expected);
    const from = server.statements.length;
    await apply(server, mixed);
    const rerun = trace(server.statements, from);
    assert.deepEqual(rerun.slice(rerun.indexOf("engine"), rerun.indexOf("engine") + 8), groupTrace);
    assert.ok(!rerun.includes(CREATE));
  });
}

test("a progress update that changes no row rolls the group back", async () => {
  const server = fakeServer(answer, {
    override: (sql) => (sql === "SELECT ROW_COUNT() AS affected" ? [{ affected: 0 }] : undefined),
  });
  const error = await failure(apply(server, mixed));
  assert.match(
    error.message,
    /after statement 4 of 5: Record migration progress: expected to change one row, not 0\. Statements 2–4 were rolled back/,
  );
  assert.ok(server.statements.includes("ROLLBACK"));
});

test("the rollback's message names down and no committed statement", async () => {
  const file = source(CREATE, [UPDATE, DROP].join(";\n"));
  const server = fakeServer(answer, {
    existingTables: ["__uncutsql_migrations", "__uncutsql_progress"],
    historyRows: [historyRow(file)],
    override: (sql) => {
      if (sql === UPDATE) {
        throw new Error("boom");
      }
      return undefined;
    },
  });
  assert.equal(
    (await failure(rollback(server, file))).message,
    `The rollback of migration 1 stopped at statement 1 of 2 (${UPDATE}): boom. Statement 1 was rolled back with its group; no statement is committed. Fix the cause, then run down again to resume at statement 1.`,
  );
});

test("a target that is not InnoDB, or is missing, is refused before START TRANSACTION", async () => {
  for (const [rows, reason] of [
    [[{ engine: "MyISAM" }], "app.t is not an InnoDB table"],
    [[{ engine: null }], "app.t is not an InnoDB table"],
    [[], "table app.t does not exist"],
  ] as const) {
    const server = fakeServer(answer, {
      override: (sql) => (sql.startsWith("SELECT ENGINE") ? rows : undefined),
    });
    const error = await failure(apply(server, mixed));
    assert.equal(
      error.message,
      `Migration 1 stopped before statement 2 of 5: ${reason}. No statement of its group ran; statement 1 is committed. ${remedy}`,
    );
    assert.deepEqual(trace(server.statements, groupStart(server.statements)), [
      "engine",
      "last_error",
      "release",
    ]);
  }
});

const unknown = (at: string, cause: string) =>
  `Migration 1 stopped ${at}: ${cause}. The outcome of statements 2–4 is unknown; statement 1 is committed. Run apply again to resume from the recorded progress.`;

test("a failed COMMIT is an unknown outcome: nothing more runs on the connection", async () => {
  let engineChecked = false;
  const server = fakeServer(answer, {
    override: (sql) => {
      engineChecked ||= sql.startsWith("SELECT ENGINE");
      if (engineChecked && sql === "COMMIT") {
        engineChecked = false;
        throw new Error("lost");
      }
      return undefined;
    },
  });
  assert.equal(
    (await failure(apply(server, mixed))).message,
    unknown("while committing statements 2–4 of 5", "lost"),
  );
  assert.equal(server.statements.at(-1), "COMMIT");
});

test("a failed ROLLBACK is an unknown outcome", async () => {
  const server = fakeServer(answer, {
    override: (sql) => {
      if (sql === UPDATE || sql === "ROLLBACK") {
        throw new Error("lost");
      }
      return undefined;
    },
  });
  assert.equal(
    (await failure(apply(server, mixed))).message,
    unknown(`at statement 3 of 5 (${UPDATE})`, "lost; ROLLBACK failed: lost"),
  );
  assert.equal(server.statements.at(-1), "ROLLBACK");
});

test("warning 1196 after ROLLBACK is an unknown outcome", async () => {
  const server = failingOnce(
    (sql) => sql === UPDATE,
    "boom",
    (sql) => (sql === "SHOW WARNINGS" ? [{ Code: 1196 }] : undefined),
  );
  assert.equal(
    (await failure(apply(server, mixed))).message,
    unknown(
      `at statement 3 of 5 (${UPDATE})`,
      "boom; ROLLBACK could not undo changes to a non-transactional table",
    ),
  );
  assert.equal(server.statements.at(-1), "SHOW WARNINGS");
});

test("resumption at each step boundary runs the rest; inside a group it is refused", async () => {
  const order = [CREATE, INSERT, UPDATE, DELETE, DROP];
  for (const done of [0, 1, 4]) {
    const server = fakeServer(answer, {
      existingTables: ["__uncutsql_migrations", "__uncutsql_progress"],
      progressRow: progressRow(mixed, "up", done, 5),
    });
    await apply(server, mixed);
    assert.deepEqual(
      server.statements.filter((sql) => order.includes(sql)),
      order.slice(done),
      `${done}`,
    );
  }
  for (const done of [2, 3]) {
    const server = fakeServer(answer, {
      existingTables: ["__uncutsql_migrations", "__uncutsql_progress"],
      progressRow: progressRow(mixed, "up", done, 5),
    });
    assert.equal(
      (await failure(apply(server, mixed))).message,
      "Unrecognized migration-progress row",
    );
    assert.ok(!server.statements.some((sql) => order.includes(sql)));
  }
});

test("TRUNCATE is a step of its own with a per-statement progress update", async () => {
  const server = fakeServer(answer);
  await apply(server, source("TRUNCATE TABLE app.t"));
  assert.ok(!server.statements.some((sql) => sql.startsWith("SELECT ENGINE")));
  assert.ok(server.statements.includes("TRUNCATE TABLE app.t"));
});
