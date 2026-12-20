#!/usr/bin/env python3
# Copyright (c) 2026-present, the Ladybird developers.
# SPDX-License-Identifier: BSD-2-Clause

"""Verify the committed CSVs, the push gate, and the saved reconciliation evidence."""

import argparse
import hashlib
import json
import os
import subprocess
import tempfile

from pathlib import Path

from test_offline import browser_session
from test_offline import check
from test_offline import run
from test_offline import wait_for_browser


def exercise(args, root):
    source = Path(__file__).resolve().parents[2]
    repo, remote = root / "local repo", root / "bare remote"
    repo.mkdir()
    env = dict(os.environ, GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=str(root / "empty-git-config"))
    for name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "LADYBIRD_MCP_SESSION_ID"):
        env.pop(name, None)

    def git(*argv, succeeds=True):
        return run(repo, env, ["git", *argv], succeeds)

    def cli(*argv):
        return run(repo, env, ["node", str(source / "Tools/LocalActions/local-actions.mjs"), *argv])

    def commit(message):
        git("add", ".")
        git("commit", "-qm", message)
        return git("rev-parse", "HEAD").stdout.strip()

    def evidence(sha, state):
        row = next(item for item in json.loads(cli("history").stdout)["runs"] if item["sha"] == sha)
        file = repo / ".git/ladybird-local-actions/results" / sha / (row["id"] + ".json")
        result = json.loads(file.read_bytes())
        check(
            result["sha"] == sha and result["run_id"] == row["id"] and row["state"] == result["state"] == state,
            "The saved result must identify the exact checked commit and the same database run",
        )
        check(
            result["workflow_revision"] == row["workflow_revision"]
            and result["checker_revision"] == row["checker_revision"],
            "The workflow and checker fingerprints differ from the recorded run",
        )
        check(result["checks"]["manifest"]["state"] == "passed", "The manifest check did not pass independently")
        (args.output / file.name).write_bytes(file.read_bytes())
        return result

    git("init", "-q", "-b", "main")
    git("init", "-q", "--bare", str(remote))
    git("remote", "add", "origin", str(remote))
    git("config", "user.name", "Local Actions Test")
    git("config", "user.email", "local-actions@test.invalid")
    git("config", "core.autocrlf", "false")
    cli("install", "--timeout", "120")

    workflow = repo / ".ladybird/workflows.json"
    workflow.parent.mkdir()
    configuration = {"version": 1, "manifest": "app.json", "required": ["name", "version"]}
    workflow.write_text(json.dumps(configuration), encoding="utf-8")
    (repo / "app.json").write_text('{"name":"Synthetic App","version":"1"}', encoding="utf-8")
    legacy = commit("Manifest only")

    configuration["reconciliation"] = True
    workflow.write_text(json.dumps(configuration), encoding="utf-8")
    fixtures = Path("Examples/ReconciliationApp/tests/fixtures")
    (repo / fixtures).mkdir(parents=True)
    inputs = {
        str((fixtures / name).as_posix()): (source / fixtures / name).read_bytes()
        for name in ("pedidos.csv", "pagos.csv")
    }
    for file, data in inputs.items():
        (repo / file).write_bytes(data)
    good = commit("Two valid synthetic CSVs")
    payments = (fixtures / "pagos.csv").as_posix()
    invalid = b"folio,importe\nP-001,1.00\n"
    (repo / payments).write_bytes(invalid)
    bad = commit("Synthetic CSV with different expected totals")

    with (root / "browser.log").open("wb") as log:
        browser, origin, token = browser_session(args.ladybird, root, env, log)
        try:
            _, session = wait_for_browser(browser, origin, token)
            env.update(
                LADYBIRD_MCP_URL=origin,
                LADYBIRD_MCP_TOKEN=token,
                UNKERNEL_DATA_DISK=str(args.disk),
                LADYBIRD_LOCAL_ACTIONS_BINARY=str(args.ladybird),
            )
            if session:
                env["LADYBIRD_MCP_SESSION_ID"] = session
            git("push", "origin", legacy + ":refs/heads/legacy")

            unavailable = root / "unavailable-browser"
            unavailable.write_text("Synthetic file without a browser executable", encoding="utf-8")
            env["LADYBIRD_LOCAL_ACTIONS_BINARY"] = str(unavailable)
            blocked = git("push", "origin", good + ":refs/heads/main", succeeds=False)
            check("Local Actions error " + good in blocked.stderr, "A browser startup failure must be retryable")
            startup_error = evidence(good, "error")
            check(
                startup_error["checks"]["reconciliation"]["state"] == "error",
                "The runner error was recorded as a failed check",
            )
            git("--git-dir", str(remote), "show-ref", "--verify", "refs/heads/main", succeeds=False)

            env["LADYBIRD_LOCAL_ACTIONS_BINARY"] = str(args.ladybird)
            git("push", "origin", good + ":refs/heads/main")
            passed = evidence(good, "passed")
            check(
                passed["run_id"] != startup_error["run_id"], "Restoring Ladybird must start a new run for the same SHA"
            )
            reconciliation = passed["checks"]["reconciliation"]
            expected = [{"path": file, "sha256": hashlib.sha256(data).hexdigest()} for file, data in inputs.items()]
            check(reconciliation["fixtures"] == expected, "The passing run must use the CSVs from the pushed SHA")
            proof = reconciliation["evidence"]
            check(
                proof["loopback"] and proof["preview"]["status"] == "opened",
                "The browser preview did not open in loopback",
            )
            check(
                hashlib.sha256(reconciliation["report_json"].encode()).hexdigest() == proof["report_sha256"],
                "The saved report bytes disagree with the Artifact Bus digest",
            )

            (repo / payments).write_bytes(inputs[payments])
            rejected = git("push", "origin", bad + ":refs/heads/rejected", succeeds=False)
            check("Local Actions failed " + bad in rejected.stderr, "The second check must veto a failed push")
            failed = evidence(bad, "failed")
            check(
                failed["checks"]["reconciliation"]["fixtures"][1]["sha256"] == hashlib.sha256(invalid).hexdigest(),
                "The failed result used the uncommitted CSV instead of the pushed blob",
            )
            check(
                git("--git-dir", str(remote), "rev-parse", "refs/heads/main").stdout.strip() == good,
                "The approved ref does not contain the checked SHA",
            )
            git("--git-dir", str(remote), "show-ref", "--verify", "refs/heads/rejected", succeeds=False)
            print(
                json.dumps(
                    {
                        "legacy": legacy,
                        "passed": good,
                        "failed": bad,
                        "recovered": good,
                        "startup_error_run_id": startup_error["run_id"],
                        "retry_run_id": passed["run_id"],
                        "report_sha256": proof["report_sha256"],
                    }
                )
            )
        finally:
            if browser.poll() is None:
                browser.terminate()
                try:
                    browser.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    browser.kill()
                    browser.wait(timeout=5)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("ladybird", "disk", "output"):
        parser.add_argument("--" + option, required=True, type=lambda value: Path(value).resolve())
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(
        prefix="ladybird-local-actions-reconciliation-", ignore_cleanup_errors=True
    ) as tmp:
        exercise(args, Path(tmp))
