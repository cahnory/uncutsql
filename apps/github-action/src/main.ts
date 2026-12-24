// The entry action.yml runs: `uncutsql ci` once, then GitHub's outputs (ADR 0076 Decision 5).
// A GitHub API failure (a fork's read-only token, a missing permission) is a warning: the checks
// decide the job's result, not the comment or the labels.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { CiReport } from "@uncutsql/cli";

import {
  annotations,
  ciArguments,
  labelPlan,
  marker,
  outputEntry,
  parseLabels,
  readInputs,
  shellQuote,
} from "./github.ts";

const inputs = readInputs(process.env);
const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
const cwd = resolve(workspace, inputs.workingDirectory);
const event = process.env.GITHUB_EVENT_PATH
  ? (JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")) as {
      pull_request?: { base?: { sha?: string }; number?: number };
    })
  : {};
const pullRequest = event.pull_request?.number;
const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
const repository = process.env.GITHUB_REPOSITORY ?? "";

const warn = (message: string) => process.stdout.write(`::warning title=uncutsql::${message}\n`);

const labels = parseLabels(inputs.labels);
if ("error" in labels) {
  process.stdout.write(`::error title=uncutsql::${labels.error}\n`);
  process.exit(2);
}

/** The base revision: the input, or the pull request's base, fetched when the checkout lacks it. */
const baseRevision = () => {
  const base = inputs.base || event.pull_request?.base?.sha || "";
  if (!base) {
    return undefined;
  }
  const known = spawnSync("git", ["cat-file", "-e", `${base}^{commit}`], { cwd });
  if (known.status !== 0) {
    const fetched = spawnSync("git", ["fetch", "--no-tags", "--depth=1", "origin", base], {
      cwd,
      encoding: "utf8",
    });
    if (fetched.status !== 0) {
      warn(`Could not fetch the base revision ${base}: ${fetched.stderr.trim()}`);
    }
  }
  return base;
};

type Outcome<A> = { ok: true; value: A } | { error: string; ok: false };

/** One GitHub REST call; a failure is a value, which the caller turns into a warning. */
const request = async <A = unknown>(
  method: string,
  path: string,
  body?: unknown,
): Promise<Outcome<A>> => {
  const response = await fetch(`${api}/repos/${repository}${path}`, {
    body: body === undefined ? null : JSON.stringify(body),
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${inputs.token}`,
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
    },
    method,
  }).catch((cause: unknown) => String(cause));
  if (typeof response === "string") {
    return { error: `${method} ${path}: ${response}`, ok: false };
  }
  if (!response.ok) {
    return { error: `${method} ${path}: ${response.status} ${await response.text()}`, ok: false };
  }
  return { ok: true, value: (response.status === 204 ? undefined : await response.json()) as A };
};

/** Runs the calls in order and stops at the first failure, which it returns. */
const sequence = async (calls: (() => Promise<Outcome<unknown>>)[]) => {
  for (const call of calls) {
    const outcome = await call();
    if (!outcome.ok) {
      return outcome.error;
    }
  }
  return undefined;
};

const updateComment = async (body: string): Promise<string | undefined> => {
  for (let page = 1; page <= 20; page++) {
    const comments = await request<{ body?: string; id: number }[]>(
      "GET",
      `/issues/${pullRequest}/comments?per_page=100&page=${page}`,
    );
    if (!comments.ok) {
      return comments.error;
    }
    const previous = comments.value.find((comment) => comment.body?.startsWith(marker));
    if (previous) {
      return sequence([() => request("PATCH", `/issues/comments/${previous.id}`, { body })]);
    }
    if (comments.value.length < 100) {
      break;
    }
  }
  return sequence([() => request("POST", `/issues/${pullRequest}/comments`, { body })]);
};

const updateLabels = async (report: CiReport): Promise<string | undefined> => {
  const current = await request<{ name: string }[]>(
    "GET",
    `/issues/${pullRequest}/labels?per_page=100`,
  );
  if (!current.ok) {
    return current.error;
  }
  const plan = labelPlan(
    labels,
    report.situations,
    current.value.map((label) => label.name),
  );
  return sequence([
    // GitHub creates a label the repository does not have yet.
    ...(plan.add.length
      ? [() => request("POST", `/issues/${pullRequest}/labels`, { labels: plan.add })]
      : []),
    ...plan.remove.map(
      (label) => () =>
        request("DELETE", `/issues/${pullRequest}/labels/${encodeURIComponent(label)}`),
    ),
  ]);
};

const directory = mkdtempSync(join(tmpdir(), "uncutsql-action-"));
const reportPath = join(directory, "report.json");
const args = ciArguments(inputs, baseRevision(), reportPath);
const run = spawnSync(`${inputs.command} ${args.map(shellQuote).join(" ")}`, {
  cwd,
  encoding: "utf8",
  maxBuffer: 1 << 28,
  shell: true,
});
process.stderr.write(run.stderr);
if (!existsSync(reportPath)) {
  process.stdout.write(run.stdout);
  process.stdout.write(
    `::error title=uncutsql::uncutsql ci produced no report (exit ${run.status}); see the log above.\n`,
  );
  rmSync(directory, { force: true, recursive: true });
  process.exit(run.status || 1);
}
const report = JSON.parse(readFileSync(reportPath, "utf8")) as CiReport;
rmSync(directory, { force: true, recursive: true });
const markdown = run.stdout;
process.stdout.write(markdown);

if (inputs.annotations) {
  for (const line of annotations(report, inputs.workingDirectory)) {
    process.stdout.write(`${line}\n`);
  }
}
if (inputs.summary && process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
}
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    outputEntry("report", JSON.stringify(report)) +
      outputEntry("situations", report.situations.join(",")) +
      outputEntry("status", report.status),
  );
}
if ((inputs.comment || labels.size) && pullRequest === undefined) {
  warn("comment and labels apply to pull_request events only; skipped.");
} else {
  const commented = inputs.comment ? await updateComment(markdown) : undefined;
  if (commented !== undefined) {
    warn(`Could not write the pull request comment: ${commented}`);
  }
  const labelled = labels.size ? await updateLabels(report) : undefined;
  if (labelled !== undefined) {
    warn(`Could not update the pull request labels: ${labelled}`);
  }
}
process.exit(run.status ?? 1);
