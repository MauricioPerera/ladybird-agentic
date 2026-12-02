/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import { execFileSync } from "node:child_process";

const states = new Map([["passed", "success"], ["failed", "failure"], ["error", "error"]]);
const checks = ["manifest", "reconciliation"];
const repositoryPattern = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export const runIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function githubApi(endpoint, { body, paginate } = {}) {
  const args = ["api", "--hostname", "github.com", endpoint];
  if (body) args.push("--method", "POST", "--input", "-");
  if (paginate) args.push("--paginate", "--slurp");
  try {
    return JSON.parse(execFileSync("gh", args, {
      input: body && JSON.stringify(body), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true, timeout: 20000, maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_DEBUG: "" },
    }));
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("Install and authenticate GitHub CLI before publishing Local Actions results");
    if (error.code === "ETIMEDOUT") throw new Error("GitHub did not answer before the publishing deadline");
    throw new Error(error.stderr?.trim() || "GitHub API did not return a usable response", { cause: error });
  }
}

export function publishGitHubStatuses(repository, result, api = githubApi) {
  if (!repositoryPattern.test(repository) || [".", ".."].includes(repository.split("/")[1]))
    throw new Error("--github must be a GitHub.com OWNER/REPO");
  const { sha, run_id } = result;
  if (!shaPattern.test(sha) || !runIdPattern.test(run_id))
    throw new Error("The saved result must identify a full commit SHA and a Local Actions run");

  const desired = checks.map((check) => {
    const verdict = result.checks?.[check]?.state;
    const state = states.get(verdict);
    if (!state) throw new Error("Missing terminal Local Actions result for " + check);
    return { state, context: "ladybird/local-actions/" + check,
      description: `Local Actions ${verdict} (run ${run_id})` };
  });
  const repoPath = "repos/" + repository;
  const pages = api(`${repoPath}/commits/${sha}/status?per_page=100`, { paginate: true });
  if (!Array.isArray(pages) || !pages.length || pages.some(page => page.sha !== sha || !Array.isArray(page.statuses)))
    throw new Error("GitHub did not confirm the exact commit SHA");
  const statuses = pages.flatMap(page => page.statuses);

  const published = desired.map((status) => {
    const latest = statuses.find(entry => entry.context.toLowerCase() === status.context);
    if (latest?.state === status.state && latest.description === status.description)
      return { ...status, id: latest.id, published: false };

    const created = api(`${repoPath}/statuses/${sha}`, { body: status });
    if (created.context !== status.context || created.state !== status.state || created.description !== status.description ||
        !Number.isSafeInteger(created.id))
      throw new Error("GitHub did not confirm " + status.context);
    return { ...status, id: created.id, published: true };
  });
  return { repository, sha, run_id, statuses: published };
}
