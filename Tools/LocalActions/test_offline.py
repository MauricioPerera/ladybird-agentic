#!/usr/bin/env python3
# Copyright (c) 2026-present, the Ladybird developers.
# SPDX-License-Identifier: BSD-2-Clause

"""Exercise Git hooks, the Ladybird Artifact Bus and a real Unkernel guest."""

import argparse
import hashlib
import json
import os
import socket
import subprocess
import tempfile
import time
import urllib.request

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def run(cwd, env, command, succeeds=True):
    result = subprocess.run(command, cwd=cwd, env=env, capture_output=True, text=True, encoding="utf-8", timeout=130)
    if (result.returncode == 0) != succeeds:
        raise RuntimeError(f"{command[0]} {command[1]} exited {result.returncode}\n{result.stdout}{result.stderr}")
    return result


def confirm_loopback_only():
    links = {name for _, name in socket.if_nameindex()}
    check(links == {"lo"}, f"Unexpected network interfaces: {links}")
    routes = Path("/proc/net/route").read_text().splitlines()
    check(len(routes) == 1, f"Unexpected IPv4 routes: {routes[1:]}")
    print("Network namespace has only loopback and no IPv4 routes", flush=True)


def browser_session(exe, root, env, log):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    token = os.urandom(24).hex()
    process = subprocess.Popen(
        [
            str(exe),
            "--headless=manual",
            "--profile-path",
            str(root / "profile"),
            f"--mcp={port}",
            f"--mcp-token={token}",
        ],
        cwd=root,
        env=env,
        stdout=log,
        stderr=subprocess.STDOUT,
    )
    return process, f"http://127.0.0.1:{port}", token


def wait_for_browser(process, origin, token):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    deadline = time.monotonic() + 25
    body = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2026-07-28",
            "capabilities": {},
            "clientInfo": {"name": "local-actions-test", "version": "1"},
        },
    }
    while time.monotonic() < deadline:
        check(process.poll() is None, "Ladybird stopped before starting MCP")
        request = urllib.request.Request(
            origin + "/mcp",
            data=json.dumps(body).encode(),
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        )
        try:
            with opener.open(request, timeout=2) as response:
                info = json.load(response)
                check("result" in info, f"Ladybird rejected MCP initialization: {info}")
                return opener, response.headers.get("Mcp-Session-Id")
        except OSError:
            time.sleep(0.2)
    raise RuntimeError("Ladybird MCP did not start")


def make_hook(path, source):
    path.write_text("#!/bin/sh\n" + source, encoding="utf-8", newline="\n")
    path.chmod(0o755)


def exercise(args, root, output):
    if args.require_offline:
        confirm_loopback_only()
    repo = root / "working repo"
    remote = root / "bare remote"
    repo.mkdir()
    env = dict(os.environ, GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=str(root / "empty-git-config"))
    for name in ("LADYBIRD_MCP_URL", "LADYBIRD_MCP_TOKEN", "LADYBIRD_MCP_SESSION_ID", "UNKERNEL_DATA_DISK"):
        env.pop(name, None)
    for name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_NO_REPLACE_OBJECTS"):
        env.pop(name, None)

    script = Path(__file__).resolve().with_name("local-actions.mjs")

    def git(*argv, succeeds=True):
        return run(repo, env, ["git", *argv], succeeds)

    def cli(*argv, succeeds=True):
        return run(repo, env, ["node", str(script), *argv], succeeds)

    def history():
        return json.loads(cli("history").stdout)["runs"]

    git("init", "-q", "-b", "main")
    git("init", "-q", "--bare", str(remote))
    git("config", "user.name", "Local Actions Test")
    git("config", "user.email", "local-actions@test.invalid")
    git("config", "core.hooksPath", "qa hooks")
    git("remote", "add", "origin", str(remote))
    hooks = repo / "qa hooks"
    hooks.mkdir()
    make_hook(hooks / "post-commit", "git rev-parse HEAD >> .git/existing-post-commit.log\n")
    make_hook(
        hooks / "pre-push",
        'cat >> .git/existing-pre-push.log\nif [ "$LOCAL_ACTIONS_TEST_VETO" = 1 ]; then exit 7; fi\n',
    )
    cli("install", "--timeout", "90")
    cli("install", "--timeout", "90")
    check(git("config", "--get", "core.hooksPath").stdout.strip() == "qa hooks", "Installation changed core.hooksPath")
    check((hooks / "pre-push.ladybird-local-actions-original").is_file(), "Existing hook was not preserved")

    workflows = repo / ".ladybird"
    workflows.mkdir()
    workflow = workflows / "workflows.json"
    workflow.write_text(
        json.dumps({"version": 1, "manifest": "app.json", "required": ["name", "version"]}) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    revision = hashlib.sha256(workflow.read_bytes()).hexdigest()
    manifest = repo / "app.json"

    def commit(data, message):
        manifest.write_text(json.dumps(data), encoding="utf-8")
        git("add", ".ladybird/workflows.json", "app.json")
        result = git("commit", "-qm", message)
        sha = git("rev-parse", "HEAD").stdout.strip()
        check(
            "Local Actions queued " + sha in result.stdout + result.stderr,
            f"post-commit did not enqueue HEAD: {result.stdout}{result.stderr}",
        )
        return sha

    good = commit({"name": "Fixture", "version": "1.0.0"}, "Valid manifest")
    bad = commit({"name": "Fixture"}, "Manifest without version")
    queued = {row["sha"]: row for row in history()}
    check(set(queued) == {good, bad}, "Queue contains a different commit SHA")
    for sha in (good, bad):
        row = queued[sha]
        check(
            row["state"] == "queued" and row["trigger"] == "post-commit" and row["workflow_revision"] == revision,
            f"Commit {sha} did not enqueue the expected workflow revision",
        )
    check(queued[good]["id"] != queued[bad]["id"], "Concurrent checks would share a run ID")
    check(
        (repo / ".git/existing-post-commit.log").read_text().splitlines() == [good, bad],
        "The previous post-commit hook did not run",
    )
    manifest.write_text('{"name":"Dirty working tree","version":"999"}', encoding="utf-8")
    check(git("rev-parse", "HEAD").stdout.strip() == bad, "The test must push an approved SHA other than HEAD")
    print(f"post-commit queued exact SHAs {good} and {bad} before starting Ladybird", flush=True)

    veto_env = dict(env, LOCAL_ACTIONS_TEST_VETO="1")
    veto = run(repo, veto_env, ["git", "push", "origin", good + ":refs/heads/main"], succeeds=False)
    check("Local Actions" not in veto.stdout + veto.stderr, "The prior pre-push veto was ignored")
    git("replace", bad, good)
    check(git("replace", "--list").stdout.splitlines() == [bad], "Replacement ref fixture was not installed")

    log_path = root / "browser.log"
    with log_path.open("wb") as browser_log:
        browser, origin, token = browser_session(args.ladybird, root, env, browser_log)
        try:
            opener, session_id = wait_for_browser(browser, origin, token)
            env.update(LADYBIRD_MCP_URL=origin, LADYBIRD_MCP_TOKEN=token, UNKERNEL_DATA_DISK=str(args.disk))
            if session_id:
                env["LADYBIRD_MCP_SESSION_ID"] = session_id
            with ThreadPoolExecutor(max_workers=2) as executor:
                pass_push = executor.submit(git, "push", "origin", good + ":refs/heads/main")
                fail_push = executor.submit(git, "push", "origin", bad + ":refs/heads/rejected", succeeds=False)
                approved, rejected = pass_push.result(), fail_push.result()
            git("replace", "-d", bad)
            check(
                "Local Actions passed " + good in approved.stdout + approved.stderr,
                "Approval for the pushed SHA is missing",
            )
            check(
                "Local Actions failed " + bad in rejected.stdout + rejected.stderr,
                "The invalid commit was not blocked despite its replacement ref",
            )
            remote_main = run(
                root, env, ["git", "--git-dir", str(remote), "rev-parse", "refs/heads/main"]
            ).stdout.strip()
            check(remote_main == good, "The bare remote did not receive the approved SHA")
            run(
                root,
                env,
                ["git", "--git-dir", str(remote), "show-ref", "--verify", "refs/heads/rejected"],
                succeeds=False,
            )
            check(
                {good, bad}
                <= {line.split()[1] for line in (repo / ".git/existing-pre-push.log").read_text().splitlines()},
                "The original pre-push hook did not receive the pushed SHAs",
            )

            completed = {row["sha"]: row for row in history()}
            for sha, state in ((good, "passed"), (bad, "failed")):
                row = completed[sha]
                check(
                    row["id"] == queued[sha]["id"] and row["state"] == state,
                    "The verdict was recorded against the wrong run",
                )
                local_report = json.loads(row["log"])
                check(
                    local_report["sha"] == sha and local_report["state"] == state and local_report["log"],
                    "The local run record lacks the guest verdict and logs",
                )
                headers = {"Authorization": f"Bearer {token}"}
                if session_id:
                    headers["Mcp-Session-Id"] = session_id
                request = urllib.request.Request(origin + "/mcp/artifacts/" + row["artifact_id"], headers=headers)
                with opener.open(request, timeout=10) as response:
                    guest_report = json.load(response)
                check(
                    guest_report["sha"] == sha
                    and guest_report["run_id"] == row["id"]
                    and guest_report["state"] == state,
                    "The actual Ladybird Artifact Bus did not retain the guest's result",
                )
                (output / (state + ".json")).write_text(json.dumps(guest_report, indent=2) + "\n", encoding="utf-8")
            (output / "history.json").write_text(cli("history").stdout, encoding="utf-8")
            print(f"pre-push accepted {good} even with another HEAD", flush=True)
            print(f"pre-push blocked {bad} despite the valid working-tree edit", flush=True)
            print("Two distinct Unkernel runs returned matching reports through Ladybird", flush=True)

            mixed = git(
                "push", "origin", good + ":refs/heads/mixed-good", bad + ":refs/heads/mixed-bad", succeeds=False
            )
            combined = mixed.stdout + mixed.stderr
            check(
                "Local Actions passed " + good in combined and "Local Actions failed " + bad in combined,
                "A push with multiple ref updates missed one of its commit checks",
            )
            for branch in ("mixed-good", "mixed-bad"):
                run(
                    root,
                    env,
                    ["git", "--git-dir", str(remote), "show-ref", "--verify", "refs/heads/" + branch],
                    succeeds=False,
                )
            print("One push checked both exact SHAs and updated neither ref when a check failed", flush=True)

            env.pop("LADYBIRD_MCP_TOKEN")
            unavailable = commit({"name": "Fixture", "version": "2.0.0"}, "Runner unavailable")
            unavailable_push = git("push", "origin", unavailable + ":refs/heads/unavailable", succeeds=False)
            check(
                "Local Actions error " + unavailable in unavailable_push.stdout + unavailable_push.stderr
                and "LADYBIRD_MCP_TOKEN" in unavailable_push.stderr,
                "An unavailable runner did not produce a separate error",
            )
            check(git("rev-parse", "HEAD").stdout.strip() == unavailable, "Unexpected fixture state")
            run(
                root,
                env,
                ["git", "--git-dir", str(remote), "show-ref", "--verify", "refs/heads/unavailable"],
                succeeds=False,
            )
            (output / "history.json").write_text(cli("history").stdout, encoding="utf-8")
            print("pre-push also blocked the unavailable runner", flush=True)
            print("LOCAL_ACTIONS_E2E_PASSED", flush=True)
        finally:
            if browser.poll() is None:
                browser.terminate()
                try:
                    browser.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    browser.kill()
                    browser.wait(timeout=5)
            browser_log.close()
            (output / "browser.log").write_bytes(log_path.read_bytes().replace(token.encode(), b"[redacted]"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("ladybird", "disk", "output"):
        parser.add_argument("--" + name, required=True, type=lambda value: Path(value).resolve())
    parser.add_argument("--require-offline", action="store_true")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="ladybird-local-actions-", ignore_cleanup_errors=True) as tmp:
        exercise(args, Path(tmp), args.output)
