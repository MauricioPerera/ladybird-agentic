/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { publishGitHubStatuses, withGitHubPublicationLock } from "./github-status.mjs";

const repository = "example/ladybird";
const sha = "d23c21041331f6fe78e8053b9c87919e4bfd880f";
const run_id = "134421b8-7cd0-4695-829d-d4335749de13";
const endpoint = "repos/" + repository;

test("serializes publications from shared Git metadata and releases the lock on failure", t => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-actions-publication-"));
    t.after(() => fs.rmSync(stateDir, { recursive: true }));

    assert.throws(
        () =>
            withGitHubPublicationLock(stateDir, () => {
                assert.throws(
                    () =>
                        withGitHubPublicationLock(stateDir, () => {
                            assert.fail("A busy publisher must not start another publication");
                        }),
                    /Another Local Actions publication is in progress/
                );
                throw new Error("Interrupted publication");
            }),
        /Interrupted publication/
    );
    assert.equal(
        withGitHubPublicationLock(stateDir, () => "retried"),
        "retried"
    );
});

test("invalidates an earlier run and resumes without combining successful contexts", () => {
    const earlierRun = "6e839b5a-cc05-41b8-920c-68bafe396d75";
    const existing = [
        {
            context: "ladybird/local-actions/manifest",
            state: "error",
            description: `Local Actions error (run ${earlierRun})`,
            id: 1,
        },
        {
            context: "ladybird/local-actions/reconciliation",
            state: "success",
            description: `Local Actions passed (run ${earlierRun})`,
            id: 2,
        },
    ];
    const result = { sha, run_id, checks: { manifest: { state: "passed" }, reconciliation: { state: "failed" } } };
    const writes = [];
    let failManifest = true;

    function api(path, options) {
        if (options.paginate) {
            assert.equal(path, `${endpoint}/commits/${sha}/status?per_page=100`);
            return [{ sha, statuses: existing }];
        }
        assert.equal(path, `${endpoint}/statuses/${sha}`);
        if (options.body.context.endsWith("/manifest") && options.body.state === "success" && failManifest)
            throw new Error("Temporary GitHub API failure");
        const created = { ...options.body, id: existing.length + 1 };
        writes.push({ context: created.context, state: created.state });
        existing.unshift(created);
        return created;
    }

    assert.throws(() => publishGitHubStatuses(repository, result, api), /Temporary GitHub API failure/);
    assert.deepEqual(writes, [
        { context: "ladybird/local-actions/manifest", state: "pending" },
        { context: "ladybird/local-actions/reconciliation", state: "pending" },
        { context: "ladybird/local-actions/reconciliation", state: "failure" },
    ]);
    assert.equal(existing.find(status => status.context.endsWith("/manifest")).state, "pending");
    assert.equal(existing.find(status => status.context.endsWith("/reconciliation")).state, "failure");

    failManifest = false;
    const retried = publishGitHubStatuses(repository, result, api);
    assert.equal(retried.sha, sha);
    assert.equal(retried.run_id, run_id);
    assert.deepEqual(
        retried.statuses.map(({ context, state, published }) => ({ context, state, published })),
        [
            { context: "ladybird/local-actions/manifest", state: "success", published: true },
            { context: "ladybird/local-actions/reconciliation", state: "failure", published: false },
        ]
    );
    assert.deepEqual(writes.at(-1), { context: "ladybird/local-actions/manifest", state: "success" });
    const count = existing.length;
    assert.ok(publishGitHubStatuses(repository, result, api).statuses.every(({ published }) => !published));
    assert.equal(existing.length, count);
});

test("publishes passing runs only after both contexts identify the current run", () => {
    const result = { sha, run_id, checks: { manifest: { state: "passed" }, reconciliation: { state: "passed" } } };
    const writes = [];
    const published = publishGitHubStatuses(repository, result, (_, options) => {
        if (options.paginate) return [{ sha, statuses: [] }];
        writes.push(options.body);
        return { ...options.body, id: writes.length };
    });
    assert.deepEqual(
        writes.map(({ state }) => state),
        ["pending", "pending", "success", "success"]
    );
    assert.ok(
        writes.slice(0, 2).every(({ description }) => description === `Local Actions publishing (run ${run_id})`)
    );
    assert.ok(writes.slice(2).every(({ description }) => description === `Local Actions passed (run ${run_id})`));
    assert.ok(published.statuses.every(({ state }) => state === "success"));
});

test("verifies both verdicts and the remote SHA before any status write", () => {
    const result = { sha, run_id, checks: { manifest: { state: "passed" }, reconciliation: { state: "error" } } };
    const readOnlyApi = (_, options) => {
        assert.equal(options.paginate, true);
        assert.equal(options.body, undefined);
        return [{ sha: "f".repeat(40), statuses: [] }];
    };
    assert.throws(() => publishGitHubStatuses(repository, result, readOnlyApi), /exact commit SHA/);
    assert.throws(
        () =>
            publishGitHubStatuses(repository, { ...result, checks: { manifest: { state: "passed" } } }, () => {
                assert.fail("An incomplete report must not call GitHub");
            }),
        /Missing terminal Local Actions result/
    );
    const published = publishGitHubStatuses(repository, result, (_, options) =>
        options.paginate ? [{ sha, statuses: [] }] : { ...options.body, id: 42 }
    );
    assert.equal(published.statuses[1].state, "error");
});
