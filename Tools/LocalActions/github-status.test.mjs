/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import assert from "node:assert/strict";
import test from "node:test";
import { publishGitHubStatuses } from "./github-status.mjs";

const repository = "example/ladybird";
const sha = "d23c21041331f6fe78e8053b9c87919e4bfd880f";
const run_id = "134421b8-7cd0-4695-829d-d4335749de13";
const endpoint = "repos/" + repository;

test("publishes independently mapped terminal results and resumes a partial publication", () => {
  const existing = [];
  const result = { sha, run_id, checks: { manifest: { state: "passed" }, reconciliation: { state: "failed" } } };
  let failReconciliation = true;

  function api(path, options) {
    if (options.paginate) {
      assert.equal(path, `${endpoint}/commits/${sha}/status?per_page=100`);
      return [{ sha, statuses: [] }, { sha, statuses: existing }];
    }
    assert.equal(path, `${endpoint}/statuses/${sha}`);
    if (options.body.context.endsWith("/reconciliation") && failReconciliation)
      throw new Error("Temporary GitHub API failure");
    const created = { ...options.body, id: existing.length + 1 };
    existing.unshift(created);
    return created;
  }

  assert.throws(() => publishGitHubStatuses(repository, result, api), /Temporary GitHub API failure/);
  assert.equal(existing.length, 1);
  failReconciliation = false;
  const retried = publishGitHubStatuses(repository, result, api);
  assert.equal(retried.sha, sha);
  assert.equal(retried.run_id, run_id);
  assert.deepEqual(retried.statuses.map(({ context, state, published }) => ({ context, state, published })), [
    { context: "ladybird/local-actions/manifest", state: "success", published: false },
    { context: "ladybird/local-actions/reconciliation", state: "failure", published: true },
  ]);
  assert.equal(existing.length, 2);
  assert.ok(publishGitHubStatuses(repository, result, api).statuses.every(({ published }) => !published));
  assert.equal(existing.length, 2);
});

test("verifies both verdicts and the remote SHA before any status write", () => {
  const result = { sha, run_id, checks: { manifest: { state: "passed" }, reconciliation: { state: "error" } } };
  const readOnlyApi = (_, options) => {
    assert.equal(options.paginate, true);
    assert.equal(options.body, undefined);
    return [{ sha: "f".repeat(40), statuses: [] }];
  };
  assert.throws(() => publishGitHubStatuses(repository, result, readOnlyApi), /exact commit SHA/);
  assert.throws(() => publishGitHubStatuses(repository, { ...result, checks: { manifest: { state: "passed" } } }, () => {
    assert.fail("An incomplete report must not call GitHub");
  }), /Missing terminal Local Actions result/);
  const published = publishGitHubStatuses(repository, result, (_, options) => options.paginate
    ? [{ sha, statuses: [] }]
    : { ...options.body, id: 42 });
  assert.equal(published.statuses[1].state, "error");
});
