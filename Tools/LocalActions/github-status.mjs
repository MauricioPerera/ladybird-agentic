/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import { execFileSync } from "node:child_process";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const states = new Map([
    ["passed", "success"],
    ["failed", "failure"],
    ["error", "error"],
]);
const checks = ["manifest", "reconciliation"];
const repositoryPattern = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export const runIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function withGitHubPublicationLock(stateDir, publish) {
    const lock = new DatabaseSync(path.join(stateDir, "publication.db"), { timeout: 0 });
    try {
        try {
            lock.exec("BEGIN IMMEDIATE");
        } catch (error) {
            if (error.errcode === 5) {
                throw new Error("Another Local Actions publication is in progress. Retry when it finishes.", {
                    cause: error,
                });
            }
            throw error;
        }
        return publish();
    } finally {
        lock.close();
    }
}

function githubApi(endpoint, { body, paginate } = {}) {
    const args = ["api", "--hostname", "github.com", endpoint];
    if (body) args.push("--method", "POST", "--input", "-");
    if (paginate) args.push("--paginate", "--slurp");
    try {
        return JSON.parse(
            execFileSync("gh", args, {
                input: body && JSON.stringify(body),
                encoding: "utf8",
                stdio: ["pipe", "pipe", "pipe"],
                windowsHide: true,
                timeout: 20000,
                maxBuffer: 2 * 1024 * 1024,
                env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_DEBUG: "" },
            })
        );
    } catch (error) {
        if (error.code === "ENOENT")
            throw new Error("Install and authenticate GitHub CLI before publishing Local Actions results");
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

    const desired = checks.map(check => {
        const verdict = result.checks?.[check]?.state;
        const state = states.get(verdict);
        if (!state) throw new Error("Missing terminal Local Actions result for " + check);
        return {
            state,
            context: "ladybird/local-actions/" + check,
            description: `Local Actions ${verdict} (run ${run_id})`,
        };
    });
    const repoPath = "repos/" + repository;
    const pages = api(`${repoPath}/commits/${sha}/status?per_page=100`, { paginate: true });
    if (!Array.isArray(pages) || !pages.length || pages.some(page => page.sha !== sha || !Array.isArray(page.statuses)))
        throw new Error("GitHub did not confirm the exact commit SHA");
    const statuses = pages.flatMap(page => page.statuses);
    const current = new Map(
        desired.map(status => [status.context, statuses.find(entry => entry.context.toLowerCase() === status.context)])
    );
    const matches = (actual, expected) =>
        actual?.state === expected.state && actual.description === expected.description;
    const create = status => {
        const created = api(`${repoPath}/statuses/${sha}`, { body: status });
        if (
            created.context !== status.context ||
            created.state !== status.state ||
            created.description !== status.description ||
            !Number.isSafeInteger(created.id)
        )
            throw new Error("GitHub did not confirm " + status.context);
        current.set(status.context, created);
        return created;
    };

    const pending = desired.map(({ context }) => ({
        state: "pending",
        context,
        description: `Local Actions publishing (run ${run_id})`,
    }));
    for (const status of pending) {
        const terminal = desired.find(candidate => candidate.context === status.context);
        if (!matches(current.get(status.context), status) && !matches(current.get(status.context), terminal))
            create(status);
    }

    const created = new Set();
    const publicationOrder = [
        ...desired.filter(status => status.state !== "success"),
        ...desired.filter(status => status.state === "success"),
    ];
    for (const status of publicationOrder) {
        if (matches(current.get(status.context), status)) continue;
        create(status);
        created.add(status.context);
    }
    const published = desired.map(status => ({
        ...status,
        id: current.get(status.context).id,
        published: created.has(status.context),
    }));
    return { repository, sha, run_id, statuses: published };
}
