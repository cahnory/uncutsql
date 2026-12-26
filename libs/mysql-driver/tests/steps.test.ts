// Pure internal step/classifier proofs. Hand-built metadata is test evidence only: production
// checkScript, both public profiles, the parser and every dialect capability remain closed.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import { checkScript, mysqlProfile, splitScript } from "../src/index.ts";
import type { MysqlDriverProfile, ScriptStatement } from "../src/index.ts";
import { interiorMessage, stepResumption } from "../src/progress.ts";
import type { ProgressState } from "../src/progress.ts";
import { scriptProtocol } from "../src/script.ts";
import type { ScriptClassifier } from "../src/script.ts";
import {
  capabilityOf,
  executableStepsRefusal,
  internalTestProfile,
  splitSteps,
  stepBoundary,
} from "../src/steps.ts";
import type {
  ExecutionStep,
  InternalStepCapability,
  StepMetadata,
  StepStatement,
} from "../src/steps.ts";

const protocol = scriptProtocol(mysqlProfile.trivia);
const proof = "hand-built-InnoDB-data-only-v1";
const transactional = (_sql: string): StepMetadata => ({ kind: "transactional", proof });

const fixtureClassifier: ScriptClassifier<StepMetadata> = (statement, intrinsic) => {
  if (intrinsic !== undefined) {
    return { kind: intrinsic };
  }
  switch (statement.sql) {
    case "INSERT INTO t VALUES (1)":
    case "INSERT INTO t VALUES (2)":
    case "UPDATE t SET a = 2":
    case "DELETE FROM t WHERE id = 1":
      return transactional(statement.sql);
    default:
      return undefined;
  }
};

const checked = (sql: string, classifier = fixtureClassifier) =>
  Effect.runSync(protocol.checkScriptInternal(sql, classifier));
const checkedFailure = (sql: string, classifier = fixtureClassifier) =>
  Effect.runSync(Effect.flip(protocol.checkScriptInternal(sql, classifier)));

const item = (
  number: number,
  sql: string,
  classification: StepMetadata | undefined,
): StepStatement => ({ classification, statement: { number, sql } });
const ddl = (number: number, sql = `CREATE TABLE t${number} (id INT)`) =>
  item(number, sql, undefined);
const data = (number: number, sql = `INSERT INTO t VALUES (${number})`) =>
  item(number, sql, transactional(sql));
const implicit = (number: number, sql = "TRUNCATE TABLE t") =>
  item(number, sql, { kind: "implicit-commit" });
const unknown = (number: number, sql = "UPDATE t SET a = 0") =>
  item(number, sql, { kind: "unknown" });
const kinds = (steps: readonly ExecutionStep[]) => steps.map((step) => step.kind);

const table = (name: string): DatabaseTable => ({
  columns: [{ constraints: [], dataType: "int", key: "id", name: "id" }],
  constraints: [],
  identity: { name },
  name,
  options: {},
});
const state = (tables: readonly DatabaseTable[] = []): ProgressState => ({
  fingerprint: {},
  snapshot: { tables: [...tables] } satisfies DatabaseSchema,
});
const targets = (statement: ScriptStatement) => protocol.statementTargets(statement.sql, "shop");

test("splitter: empty, DDL-only and exact step boundaries", () => {
  assert.deepEqual(splitSteps([]), []);
  assert.deepEqual(stepBoundary([], 0), { kind: "boundary", nextIndex: 0 });
  assert.deepEqual(stepBoundary([], 1), { kind: "invalid" });

  const steps = splitSteps([ddl(1), ddl(2), ddl(3)]);
  assert.deepEqual(kinds(steps), ["ddl", "ddl", "ddl"]);
  assert.equal(executableStepsRefusal(steps), undefined);
  assert.deepEqual(stepBoundary(steps, 1), { kind: "boundary", nextIndex: 1 });
  assert.deepEqual(stepBoundary(steps, 3), { kind: "boundary", nextIndex: 3 });
  assert.deepEqual(stepBoundary(steps, 4), { kind: "invalid" });
});

test("splitter: isolated and consecutive transactional metadata, including a group of one", () => {
  const isolated = splitSteps([ddl(1), data(2), ddl(3)]);
  assert.deepEqual(kinds(isolated), ["ddl", "group", "ddl"]);
  assert.deepEqual(
    isolated.map((step) => [step.first, step.last]),
    [
      [1, 1],
      [2, 2],
      [3, 3],
    ],
  );
  assert.match(executableStepsRefusal(isolated)!, /mixed DDL/);

  const consecutive = splitSteps([data(1), data(2), data(3)]);
  assert.deepEqual(kinds(consecutive), ["group"]);
  assert.deepEqual([consecutive[0]!.first, consecutive[0]!.last], [1, 3]);
  assert.equal(executableStepsRefusal(consecutive), undefined);

  const one = splitSteps([data(1)]);
  assert.deepEqual(kinds(one), ["group"]);
  assert.deepEqual([one[0]!.first, one[0]!.last], [1, 1]);
  assert.equal(executableStepsRefusal(one), undefined);
});

test("splitter: implicit-data and unknown forms are boundaries and refuse before execution", () => {
  const implicitSteps = splitSteps([data(1), implicit(2), data(3)]);
  assert.deepEqual(kinds(implicitSteps), ["group", "implicit-commit", "group"]);
  assert.match(executableStepsRefusal(implicitSteps)!, /statement 2 implicitly commits/);

  const unknownSteps = splitSteps([data(1), unknown(2), data(3)]);
  assert.deepEqual(kinds(unknownSteps), ["group", "unknown", "group"]);
  assert.match(executableStepsRefusal(unknownSteps)!, /statement 2 has no proven/);

  const future = item(1, "INSERT INTO t VALUES (1)", {
    kind: "future",
  } as unknown as StepMetadata);
  assert.deepEqual(kinds(splitSteps([future])), ["unknown"]);
  const emptyProof = item(1, "INSERT INTO t VALUES (1)", {
    kind: "transactional",
    proof: "  ",
  });
  assert.deepEqual(kinds(splitSteps([emptyProof])), ["unknown"]);
});

test("splitter: interior offsets refuse; only zero and actual step lasts are boundaries", () => {
  const steps = splitSteps([ddl(1), data(2), data(3), data(4), ddl(5)]);
  for (const done of [2, 3]) {
    assert.deepEqual(stepBoundary(steps, done), { kind: "interior", step: steps[1] });
    const resumed = stepResumption(state(), state(), steps, done, targets);
    assert.deepEqual(resumed, { first: 2, kind: "interior", last: 4 });
  }
  assert.deepEqual(stepBoundary(steps, 4), { kind: "boundary", nextIndex: 2 });
  assert.deepEqual(stepBoundary(steps, -1), { kind: "invalid" });
  assert.deepEqual(stepBoundary(steps, 1.5), { kind: "invalid" });
  assert.equal(
    interiorMessage(3, 3, 5, 2, 4),
    "Migration 3 cannot resume at statement 3 of 5: that offset is inside group statements 2–4; only recorded step boundaries are valid. Restore the progress marker, then run apply again.",
  );
  assert.match(interiorMessage(3, 1, 2, 1, 1, true), /inside group statement 1/);
  assert.match(interiorMessage(3, 1, 2, 1, 1, true), /run down again/);
});

test("resumption: ADR0010 case2 is only a following DDL singleton, never a group", () => {
  const ddlThenGroup = splitSteps([
    ddl(1, "CREATE TABLE t (id INT)"),
    data(2, "INSERT INTO t VALUES (1)"),
  ]);
  let targetCalls = 0;
  const countingTargets = (statement: ScriptStatement) => {
    targetCalls++;
    return targets(statement);
  };
  const case2 = stepResumption(state(), state([table("t")]), ddlThenGroup, 0, countingTargets);
  assert.deepEqual(case2, { decision: { kind: "statement" }, from: 1, kind: "resume" });
  assert.equal(targetCalls, 1, "only the following DDL singleton supplies targets");

  targetCalls = 0;
  const groupBoundary = stepResumption(
    state([table("t")]),
    state([table("t"), table("unrecorded")]),
    ddlThenGroup,
    1,
    countingTargets,
  );
  assert.equal(targetCalls, 0, "a following group never supplies statementTargets");
  assert.equal(groupBoundary.kind, "resume");
  assert.equal(groupBoundary.decision.kind, "differs");
  assert.equal(groupBoundary.from, 1);

  const equal = stepResumption(
    state([table("t")]),
    state([table("t")]),
    ddlThenGroup,
    1,
    countingTargets,
  );
  assert.deepEqual(equal, { decision: { kind: "equal" }, from: 1, kind: "resume" });
  assert.equal(targetCalls, 0);
});

test("resumption: done=total compares the recorded state and never advances structurally", () => {
  const steps = splitSteps([data(1), data(2)]);
  const equal = stepResumption(state(), state(), steps, 2, targets);
  assert.deepEqual(equal, { decision: { kind: "equal" }, from: 2, kind: "resume" });
  const drift = stepResumption(state(), state([table("drift")]), steps, 2, targets);
  assert.equal(drift.kind, "resume");
  assert.equal(drift.decision.kind, "differs");
  assert.equal(drift.from, 2);
});

test("internal classifier: exact hand-built data metadata works while production stays DDL-only", () => {
  const classified = checked(
    "INSERT INTO t VALUES (1); UPDATE t SET a = 2; DELETE FROM t WHERE id = 1",
  );
  assert.deepEqual(kinds(splitSteps(classified)), ["group"]);
  assert.deepEqual(
    classified.map(({ statement }) => statement.number),
    [1, 2, 3],
  );
  for (const sql of [
    "INSERT INTO t VALUES (1)",
    "UPDATE t SET a = 2",
    "DELETE FROM t WHERE id = 1",
    "TRUNCATE TABLE t",
  ]) {
    assert.match(
      Effect.runSync(Effect.flip(checkScript(sql))).message,
      /is not allowed in a migration/,
    );
  }
  assert.equal(capabilityOf(mysqlProfile).allowed, false);
});

test("internal classifier: keyword-only and near-miss DML are not admitted", () => {
  const nearMisses = [
    "UPDATE IGNORE t SET a = 2",
    "UPDATE t JOIN u ON t.id = u.id SET t.a = 2",
    "INSERT INTO t SELECT a FROM u",
    "INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = 2",
    "REPLACE INTO t VALUES (1)",
    "WITH x AS (SELECT 1) UPDATE t SET a = 2",
    "INSERT INTO t VALUES (999)",
    "UPDATE t SET a = 999",
    "DELETE FROM t WHERE id = 999",
  ];
  for (const sql of nearMisses) {
    const outcome = Effect.runSync(
      Effect.result(protocol.checkScriptInternal(sql, fixtureClassifier)),
    );
    const refused =
      Result.isFailure(outcome) ||
      executableStepsRefusal(splitSteps(outcome.success)) !== undefined;
    assert.ok(refused, sql);
  }
});

test("internal classifier: transaction control, SELECT, SET, temporary and TRUNCATE stay closed", () => {
  const classifyEverything: ScriptClassifier<StepMetadata> = (_statement, intrinsic) =>
    intrinsic === undefined ? transactional("false proof") : { kind: intrinsic };
  for (const sql of [
    "START TRANSACTION",
    "BEGIN",
    "COMMIT",
    "ROLLBACK",
    "SAVEPOINT s",
    "SELECT 1",
    "SET foreign_key_checks = 0",
    "CREATE TEMPORARY TABLE t (id INT)",
    "DROP TEMPORARY TABLE t",
    "CREATE TABLE t LIKE u",
    "CREATE TABLE t SELECT 1",
    "REPLACE INTO t VALUES (1)",
  ]) {
    const classified = checked(sql, classifyEverything);
    assert.match(executableStepsRefusal(splitSteps(classified))!, /./, sql);
  }
  const truncate = checked("TRUNCATE TABLE t", classifyEverything);
  assert.deepEqual(kinds(splitSteps(truncate)), ["implicit-commit"]);
});

test("reserved names and near misses are refused before any internal classification", () => {
  const claimData: ScriptClassifier<StepMetadata> = (_statement, intrinsic) =>
    intrinsic === undefined ? transactional("false proof") : { kind: intrinsic };
  for (const sql of [
    "INSERT INTO __uncutsql_progress VALUES (1)",
    "UPDATE __uncutsql_migrations SET id = 2",
    "INSERT INTO t (__uncutsql_x) VALUES (1)",
    "UPDATE t SET __uncutsql_ = 1",
    "INSERT INTO t (__uncutsql_guard_999999999999999999999) VALUES (1)",
    "INSERT INTO `__uncutsql_x` VALUES (1)",
    "INSERT INTO `__UNCUTSQL_X` VALUES (1)",
    "INSERT INTO t (__uncutsql_guard_1) VALUES (1)",
  ]) {
    assert.match(checkedFailure(sql, claimData).message, /reserved|uncutsql table/, sql);
  }

  let called = false;
  const guard = checked("ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE)", () => {
    called = true;
    return transactional("must not reclassify DDL");
  });
  assert.equal(called, false);
  assert.equal(guard[0]!.classification, undefined);
  assert.deepEqual(guard[0]!.statement.guard, {
    constraint: "__uncutsql_guard_1",
    table: "t",
  });
});

test("public checkScript/splitScript result shapes and signatures remain unchanged", () => {
  const checkedPublic = Effect.runSync(
    checkScript(
      "CREATE TABLE t (id INT); ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE)",
    ),
  );
  assert.deepEqual(Object.keys(checkedPublic[0]!).toSorted(), ["number", "sql"]);
  assert.deepEqual(Object.keys(checkedPublic[1]!).toSorted(), ["guard", "number", "sql"]);
  assert.equal("classification" in checkedPublic[0]!, false);
  assert.deepEqual(Effect.runSync(splitScript("CREATE TABLE t (id INT)")), [
    { number: 1, sql: "CREATE TABLE t (id INT)" },
  ]);
  const signature: (source: string) => Effect.Effect<readonly ScriptStatement[], unknown> =
    checkScript;
  assert.equal(typeof signature, "function");
});

test("capability union/factory is exact-identity, closed by default and has no base inheritance", () => {
  assert.deepEqual(capabilityOf(mysqlProfile), { allowed: false });
  const legacy: MysqlDriverProfile = { ...mysqlProfile };
  assert.deepEqual(capabilityOf(legacy), { allowed: false });
  const derived = internalTestProfile(mysqlProfile, {
    allowed: true,
    classify: () => transactional("hand-built"),
  });
  assert.equal(capabilityOf(derived).allowed, true);
  assert.deepEqual(capabilityOf(mysqlProfile), { allowed: false }, "base profile stays closed");
  assert.deepEqual(capabilityOf({ ...derived }), { allowed: false }, "spreading loses activation");
  assert.deepEqual(
    capabilityOf(Object.create(derived) as MysqlDriverProfile),
    { allowed: false },
    "prototype inheritance from another derived profile cannot inherit it",
  );
  assert.equal(internalTestProfile(legacy, { allowed: false }), legacy);

  // @ts-expect-error allowed:true requires classify in the internal discriminated union.
  const malformed: InternalStepCapability = { allowed: true };
  assert.equal(capabilityOf(internalTestProfile(mysqlProfile, malformed)).allowed, false);

  const otherDialectNamed = Object.freeze({
    ...mysqlProfile,
    dialect: Object.freeze({ ...mysqlProfile.dialect, name: "otherdb" }),
    targetScheme: "otherdb",
  });
  assert.deepEqual(
    capabilityOf(otherDialectNamed),
    { allowed: false },
    "dialect name and target scheme cannot inherit the exact-identity capability",
  );
});

test("explicit close and malformed close delete active derived registrations", () => {
  const active = internalTestProfile(mysqlProfile, {
    allowed: true,
    classify: () => transactional("hand-built"),
  });
  assert.equal(capabilityOf(active).allowed, true);
  const closed = internalTestProfile(active, { allowed: false });
  assert.equal(closed, active);
  assert.deepEqual(capabilityOf(closed), { allowed: false });

  const malformedActive = internalTestProfile(mysqlProfile, {
    allowed: true,
    classify: () => transactional("hand-built"),
  });
  assert.equal(capabilityOf(malformedActive).allowed, true);
  // @ts-expect-error deliberately malformed allowed capability must also close the exact profile.
  const malformed: InternalStepCapability = { allowed: true };
  const malformedClosed = internalTestProfile(malformedActive, malformed);
  assert.equal(malformedClosed, malformedActive);
  assert.deepEqual(capabilityOf(malformedClosed), { allowed: false });
});
