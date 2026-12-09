import assert from "node:assert/strict";
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import {
  checkPublicationStage,
  publishMigrationPairs,
  syncDirectory,
  writeNew,
} from "../src/publication.ts";

const stageName = ".uncutsql-publication";
const lockName = "uncutsql.lock.json";
const first = { down: "DROP TABLE example;", id: 1, up: "CREATE TABLE example (id INTEGER);" };
const generation = { lock: "new lock", mode: "generate", pair: first } as const;
const failure = new Error("Injected publication failure");

async function fixture(t: TestContext, files: Record<string, string> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "uncutsql-publication-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  for (const [name, contents] of Object.entries({ [lockName]: "old lock", ...files })) {
    await writeFile(join(directory, name), contents);
  }
  return directory;
}

async function snapshot(directory: string) {
  const entries = await readdir(directory, { withFileTypes: true });
  return Object.fromEntries(
    await Promise.all(
      entries.map(async (entry) => [
        entry.name,
        entry.isDirectory() ? "<directory>" : await readFile(join(directory, entry.name), "utf8"),
      ]),
    ),
  );
}

test("generate syncs staged files before linking up and down and committing the lock", async (t) => {
  const directory = await fixture(t);
  const events: string[] = [];
  await publishMigrationPairs(directory, generation, {
    async link(source, target) {
      events.push(`link ${basename(target)}`);
      await link(source, target);
    },
    async mkdir(path) {
      assert.equal(path, join(directory, stageName));
      events.push("create stage");
      await mkdir(path);
    },
    async rename(source, target) {
      events.push(`rename ${basename(target)}`);
      await rename(source, target);
    },
    async rm(path) {
      assert.equal(path, join(directory, stageName));
      events.push("remove stage");
      await rm(path, { recursive: true });
    },
    async syncDirectory(path) {
      events.push(path === directory ? "sync destination" : "sync stage");
      await syncDirectory(path);
    },
    async writeNew(path, contents) {
      assert.equal(path, join(directory, stageName, basename(path)));
      events.push(`write ${basename(path)}`);
      await writeNew(path, contents);
    },
  });
  assert.deepEqual(events, [
    "create stage",
    "sync destination",
    "write 000001.up.sql",
    "write 000001.down.sql",
    `write ${lockName}`,
    "sync stage",
    "link 000001.up.sql",
    "link 000001.down.sql",
    "sync destination",
    `rename ${lockName}`,
    "sync destination",
    "remove stage",
    "sync destination",
  ]);
  assert.deepEqual(await snapshot(directory), {
    "000001.down.sql": first.down,
    "000001.up.sql": first.up,
    [lockName]: "new lock",
  });
  await checkPublicationStage(directory, { writerLockHeld: false });
});

test("a failure linking down preserves an existing down file and removes only the new up link", async (t) => {
  const files = { "000001.down.sql": "existing down", "notes.sql": "unrelated" };
  const directory = await fixture(t, files);
  await assert.rejects(publishMigrationPairs(directory, generation), { code: "EEXIST" });
  assert.deepEqual(await snapshot(directory), { [lockName]: "old lock", ...files });
});

test("a failure committing the lock rolls back both visible links", async (t) => {
  const directory = await fixture(t);
  await assert.rejects(
    publishMigrationPairs(directory, generation, {
      async rename() {
        assert.deepEqual(await snapshot(directory), {
          "000001.down.sql": first.down,
          "000001.up.sql": first.up,
          [lockName]: "old lock",
          [stageName]: "<directory>",
        });
        throw failure;
      },
    }),
    failure,
  );
  assert.deepEqual(await snapshot(directory), { [lockName]: "old lock" });
});

test("failed rollback keeps the stage and still removes links it can clean up", async (t) => {
  const directory = await fixture(t);
  await assert.rejects(
    publishMigrationPairs(directory, generation, {
      async rename() {
        throw failure;
      },
      async unlink(path) {
        if (basename(path) === "000001.up.sql") {
          throw new Error("Cannot remove up");
        }
        await unlink(path);
      },
    }),
    /Injected publication failure.*Publication cleanup failed.*Cannot remove up/,
  );
  assert.deepEqual(await snapshot(directory), {
    "000001.up.sql": first.up,
    [lockName]: "old lock",
    [stageName]: "<directory>",
  });
});

const compactedFiles = {
  "000002.down.sql": "old down",
  "000002.up.sql": "old up",
  "baseline-000001.down.sql": "older baseline down",
  "baseline-000001.up.sql": "older baseline up",
};
const baseline = {
  baseline: true,
  down: "-- uncutsql-down unavailable: Compacted baseline.\n",
  id: 2,
  up: first.up,
};
const compaction = {
  lock: "compacted lock",
  mode: "compact",
  pair: baseline,
  remove: [{ baseline: true, id: 1 }, { id: 2 }],
} as const;
const compacted = {
  "baseline-000002.down.sql": baseline.down,
  "baseline-000002.up.sql": baseline.up,
  [lockName]: "compacted lock",
};

test("compact commits the lock before removing both members of each superseded pair", async (t) => {
  const directory = await fixture(t, compactedFiles);
  const removed: string[] = [];
  await publishMigrationPairs(directory, compaction, {
    async unlink(path) {
      assert.equal(await readFile(join(directory, lockName), "utf8"), "compacted lock");
      await assert.rejects(
        checkPublicationStage(directory, { writerLockHeld: true }),
        /Interrupted migration publication/,
      );
      removed.push(basename(path));
      await unlink(path);
    },
  });
  assert.deepEqual(removed, [
    "baseline-000001.up.sql",
    "baseline-000001.down.sql",
    "000002.up.sql",
    "000002.down.sql",
  ]);
  assert.deepEqual(await snapshot(directory), compacted);
});

test("compact keeps the committed lock, new baseline and stage when prefix removal fails", async (t) => {
  const directory = await fixture(t, compactedFiles);
  await assert.rejects(
    publishMigrationPairs(directory, compaction, {
      async unlink(path) {
        if (basename(path) === "baseline-000001.down.sql") {
          throw failure;
        }
        await unlink(path);
      },
    }),
    failure,
  );
  assert.deepEqual(await snapshot(directory), {
    ...compacted,
    "000002.down.sql": "old down",
    "000002.up.sql": "old up",
    "baseline-000001.down.sql": "older baseline down",
    [stageName]: "<directory>",
  });
});

const rebaseFiles = {
  "000001.down.sql": "original down",
  "000001.up.sql": "original up",
  "000002.down.sql": "superseded down",
  "000002.up.sql": "superseded up",
  "000003.down.sql": "another superseded down",
  "000003.up.sql": "another superseded up",
};
const later = { down: Buffer.from("later down\r\n"), id: 4, up: "later up" };
const rebase = {
  lock: "rebased lock",
  mode: "rebase",
  pairs: [later, first],
  remove: [{ id: 3 }, { id: 2 }],
} as const;

test("rebase replaces and removes pairs in ID order with the lock renamed last", async (t) => {
  const directory = await fixture(t, rebaseFiles);
  const events: string[] = [];
  await publishMigrationPairs(directory, rebase, {
    async rename(source, target) {
      events.push(`rename ${basename(target)}`);
      await rename(source, target);
    },
    async unlink(path) {
      events.push(`unlink ${basename(path)}`);
      await unlink(path);
    },
  });
  assert.deepEqual(events, [
    "rename 000001.up.sql",
    "rename 000001.down.sql",
    "rename 000004.up.sql",
    "rename 000004.down.sql",
    "unlink 000002.up.sql",
    "unlink 000002.down.sql",
    "unlink 000003.up.sql",
    "unlink 000003.down.sql",
    `rename ${lockName}`,
  ]);
  assert.deepEqual(await snapshot(directory), {
    "000001.down.sql": first.down,
    "000001.up.sql": first.up,
    "000004.down.sql": later.down.toString("utf8"),
    "000004.up.sql": later.up,
    [lockName]: "rebased lock",
  });
});

test("rebase leaves the stage and old lock after a replacement fails", async (t) => {
  const directory = await fixture(t, rebaseFiles);
  await assert.rejects(
    publishMigrationPairs(directory, rebase, {
      async rename(source, target) {
        if (basename(target) === "000001.down.sql") {
          throw failure;
        }
        await rename(source, target);
      },
    }),
    failure,
  );
  assert.deepEqual(await snapshot(directory), {
    ...rebaseFiles,
    "000001.up.sql": first.up,
    [lockName]: "old lock",
    [stageName]: "<directory>",
  });
});

test("a publisher cannot reuse a stage and readers get recovery instructions", async (t) => {
  const directory = await fixture(t);
  const stage = join(directory, stageName);
  await mkdir(stage);
  await writeFile(join(stage, lockName), "interrupted lock");
  await assert.rejects(publishMigrationPairs(directory, generation), { code: "EEXIST" });
  assert.deepEqual(await snapshot(directory), {
    [lockName]: "old lock",
    [stageName]: "<directory>",
  });
  assert.deepEqual(await snapshot(stage), { [lockName]: "interrupted lock" });
  for (const [writerLockHeld, status] of [
    [true, "Interrupted migration publication"],
    [false, "A migration publication is in progress or was interrupted"],
  ] as const) {
    await assert.rejects(checkPublicationStage(directory, { writerLockHeld }), {
      message: `${status} (${stage}). Confirm the writer has stopped, restore or finish a consistent snapshot, then remove the staging directory and any stale writer lock.`,
    });
  }
});

const finalization = { lock: "new lock", mode: "finalize", pair: first } as const;
const draftFiles = {
  "draft.decisions.json": "{}",
  "draft.down.sql": "draft down",
  "draft.up.sql": "draft up",
};

test("finalize publishes the pair and the lock, then removes the draft files", async (t) => {
  const directory = await fixture(t, draftFiles);
  const events: string[] = [];
  await publishMigrationPairs(directory, finalization, {
    async rename(source, target) {
      events.push(`rename ${basename(target)}`);
      await rename(source, target);
    },
    async unlink(path) {
      events.push(`unlink ${basename(path)}`);
      await unlink(path);
    },
  });
  assert.deepEqual(events, [
    `rename ${lockName}`,
    "unlink draft.decisions.json",
    "unlink draft.down.sql",
    "unlink draft.up.sql",
  ]);
  assert.deepEqual(await snapshot(directory), {
    "000001.down.sql": first.down,
    "000001.up.sql": first.up,
    [lockName]: "new lock",
  });
});

test("finalize without a decisions file removes the other two draft files", async (t) => {
  const directory = await fixture(t, {
    "draft.down.sql": "draft down",
    "draft.up.sql": "draft up",
  });
  await publishMigrationPairs(directory, finalization);
  assert.deepEqual(Object.keys(await snapshot(directory)).sort(), [
    "000001.down.sql",
    "000001.up.sql",
    lockName,
  ]);
});

test("an interruption while removing the draft leaves the migration, no stage and a stale draft", async (t) => {
  const directory = await fixture(t, draftFiles);
  await assert.rejects(
    publishMigrationPairs(directory, finalization, {
      async unlink() {
        throw failure;
      },
    }),
    failure,
  );
  assert.deepEqual(await snapshot(directory), {
    ...draftFiles,
    "000001.down.sql": first.down,
    "000001.up.sql": first.up,
    [lockName]: "new lock",
  });
  await checkPublicationStage(directory, { writerLockHeld: false });
});

test("a failure committing the lock in finalize keeps the draft files", async (t) => {
  const directory = await fixture(t, draftFiles);
  await assert.rejects(
    publishMigrationPairs(directory, finalization, {
      async rename() {
        throw failure;
      },
    }),
    failure,
  );
  assert.deepEqual(await snapshot(directory), { ...draftFiles, [lockName]: "old lock" });
});
