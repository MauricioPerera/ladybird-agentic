#!/usr/bin/env node
/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import { AssertionError } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { publishGitHubStatuses, runIdPattern, withGitHubPublicationLock } from "./github-status.mjs";

const workflowPath = ".ladybird/workflows.json";
const maxArchiveBytes = 3 * 1024 * 1024;
const maxCsvBytes = 64 * 1024;
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const zeroOid = /^0+$/;
const checkerRevision = digest(fs.readFileSync(new URL("./validate-manifest.py", import.meta.url)));
const self = fileURLToPath(import.meta.url);
const worker = fileURLToPath(new URL("./run-check.mjs", import.meta.url));
const reconciliationRoot = new URL("../../Examples/ReconciliationApp/", import.meta.url);
const reconciliationTest = new URL("tests/artifact-bus-e2e.mjs", reconciliationRoot);
let reconciliationRevision;

function digest(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}

function git(repo, args, options = {}) {
    return execFileSync("git", ["-C", repo, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        maxBuffer: 256 * 1024,
        timeout: 5000,
        ...options,
        env: { ...(options.env ?? process.env), GIT_NO_REPLACE_OBJECTS: "1" },
    });
}

function repository(directory) {
    const root = fs.realpathSync(git(directory, ["rev-parse", "--show-toplevel"]).trim());
    const gitDir = fs.realpathSync(git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim());
    return { root, gitDir, stateDir: path.join(gitDir, "ladybird-local-actions") };
}

function isWithin(root, target) {
    const relative = path.relative(root, target);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function resolvedThroughExistingParent(target) {
    if (fs.existsSync(target)) return fs.realpathSync(target);
    const parent = path.dirname(target);
    if (parent === target) throw new Error("Hooks directory is not on an available filesystem");
    return path.join(resolvedThroughExistingParent(parent), path.basename(target));
}

function quoteShell(value) {
    return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

function hookSource(hook) {
    const command = [process.execPath, self].map(file => quoteShell(file.split(path.sep).join("/"))).join(" ");
    const header = '#!/bin/sh\n# Managed by Ladybird Local Actions\nprevious="$0.ladybird-local-actions-original"\n';
    if (hook === "post-commit")
        return (
            header +
            command +
            " post-commit\nstatus=$?\n" +
            'if [ -x "$previous" ]; then "$previous" "$@" || exit $?; fi\nexit "$status"\n'
        );

    return (
        header +
        'if [ ! -x "$previous" ]; then exec ' +
        command +
        " pre-push; fi\n" +
        "input=$(mktemp) || exit 1\n" +
        "trap 'rm -f -- \"$input\"' EXIT\n" +
        "trap 'exit 1' HUP INT TERM\n" +
        'cat > "$input" || exit 1\n"$previous" "$@" < "$input" || exit $?\n' +
        command +
        ' pre-push < "$input"\n'
    );
}

function existingFile(target) {
    try {
        return fs.lstatSync(target);
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
        return null;
    }
}

function install(repo, branches, timeoutSeconds) {
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 5 || timeoutSeconds > 180)
        throw new Error("--timeout must be an integer from 5 to 180 seconds");
    for (const branch of branches) {
        if (!branch.startsWith("refs/heads/")) throw new Error("--branch must be a full refs/heads/ name");
        git(repo.root, ["check-ref-format", branch]);
    }
    const configured = git(repo.root, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"]).trim();
    const hooks = resolvedThroughExistingParent(path.resolve(repo.root, configured));
    if (!isWithin(repo.root, hooks) && !isWithin(repo.gitDir, hooks))
        throw new Error(
            "The effective hooks directory is shared or outside this repository. Set a repository-local core.hooksPath first."
        );
    const plans = ["post-commit", "pre-push"].map(hook => {
        const file = path.join(hooks, hook);
        const backup = file + ".ladybird-local-actions-original";
        const source = hookSource(hook);
        const previous = existingFile(file);
        if (previous && !previous.isFile() && !previous.isSymbolicLink())
            throw new Error("The existing Git hook is not a file: " + file);
        const managed = previous?.isFile() && fs.readFileSync(file, "utf8") === source;
        if (!managed && existingFile(backup))
            throw new Error("A previous Local Actions hook backup already exists: " + backup);
        return { file, backup, source, previous, managed };
    });
    fs.mkdirSync(hooks, { recursive: true });
    fs.mkdirSync(repo.stateDir, { recursive: true, mode: 0o700 });
    const policyFile = path.join(repo.stateDir, "policy.json");
    const stagedPolicy = policyFile + "." + randomUUID();
    const pending = plans
        .filter(plan => !plan.managed)
        .map(plan => ({
            ...plan,
            staged: plan.file + "." + randomUUID(),
        }));
    const installed = [];
    try {
        fs.writeFileSync(stagedPolicy, JSON.stringify({ branches, timeoutSeconds }) + "\n", {
            mode: 0o600,
            flag: "wx",
        });
        for (const plan of pending) fs.writeFileSync(plan.staged, plan.source, { mode: 0o755, flag: "wx" });
        for (const plan of pending) {
            if (plan.previous) fs.renameSync(plan.file, plan.backup);
            installed.push(plan);
            fs.renameSync(plan.staged, plan.file);
        }
        fs.renameSync(stagedPolicy, policyFile);
    } catch (error) {
        for (const plan of installed.reverse()) {
            if (existingFile(plan.file)) fs.rmSync(plan.file);
            if (plan.previous) fs.renameSync(plan.backup, plan.file);
        }
        throw error;
    } finally {
        for (const plan of pending) fs.rmSync(plan.staged, { force: true });
        fs.rmSync(stagedPolicy, { force: true });
    }
    console.log("Installed Local Actions hooks in " + hooks);
}

function openHistory(repo) {
    if (!fs.existsSync(path.join(repo.stateDir, "policy.json")))
        throw new Error("Run install in this repository first");
    const db = new DatabaseSync(path.join(repo.stateDir, "runs.db"), { timeout: 3000 });
    db.exec(`
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      sha TEXT NOT NULL,
      workflow_revision TEXT NOT NULL,
      checker_revision TEXT NOT NULL,
      trigger TEXT NOT NULL,
      state TEXT NOT NULL,
      created_ms INTEGER NOT NULL,
      started_ms INTEGER,
      lease_until_ms INTEGER,
      finished_ms INTEGER,
      log TEXT,
      artifact_id TEXT
    );
    CREATE INDEX IF NOT EXISTS find_runs ON runs (sha, workflow_revision, checker_revision, created_ms);
  `);
    return db;
}

function context(repo, sha) {
    if (!oidPattern.test(sha) || zeroOid.test(sha)) throw new Error("Invalid commit object ID");
    let bytes;
    try {
        bytes = git(repo.root, ["cat-file", "blob", sha + ":" + workflowPath], { encoding: null });
    } catch {
        return {
            sha,
            revision: "unavailable",
            workflowError: "The commit does not contain a readable " + workflowPath,
            checkerRevision,
        };
    }
    const revision = digest(bytes);
    let workflow;
    try {
        workflow = workflowFromCommit(bytes);
    } catch (error) {
        return { sha, revision, workflowError: error.message, checkerRevision };
    }
    if (workflow.reconciliation && !reconciliationRevision) {
        const check = createHash("sha256");
        const sources = [
            new URL(import.meta.url),
            new URL("./run-check.mjs", import.meta.url),
            ...[
                "app.js",
                "index.html",
                "styles.css",
                "server.mjs",
                "download-flow.mjs",
                "unkernel.mjs",
                "reconcile.awk",
                "tests/browser.mjs",
                "tests/artifact-bus-e2e.mjs",
            ].map(file => new URL(file, reconciliationRoot)),
            ...[
                "../ArtifactBus/client.mjs",
                "../ArtifactBus/lineage.mjs",
                "../UnkernelSandboxMCP/package-lock.json",
                "../UnkernelSandboxMCP/sandbox.mjs",
                "../UnkernelSandboxMCP/server.mjs",
            ].map(file => new URL(file, import.meta.url)),
        ];
        check.update(checkerRevision);
        for (const source of sources) check.update(digest(fs.readFileSync(source)));
        reconciliationRevision = check.digest("hex");
    }
    return {
        sha,
        revision,
        workflow,
        checkerRevision: workflow.reconciliation ? reconciliationRevision : checkerRevision,
    };
}

function workflowFromCommit(bytes) {
    const workflow = JSON.parse(bytes);
    const manifest = workflow?.manifest;
    const required = workflow?.required;
    if (
        workflow?.version !== 1 ||
        typeof manifest !== "string" ||
        !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.json$/.test(manifest) ||
        manifest.split("/").some(part => part === "." || part === "..") ||
        !Array.isArray(required) ||
        required.length === 0 ||
        required.length > 32 ||
        required.some(key => typeof key !== "string" || !/^[A-Za-z0-9_.-]{1,80}$/.test(key))
    )
        throw new Error("Expected workflow version 1, a relative JSON manifest path and 1–32 required field names");
    if (workflow.reconciliation !== undefined && typeof workflow.reconciliation !== "boolean")
        throw new Error("The optional reconciliation check must be true or false");
    return { manifest, required, reconciliation: workflow.reconciliation === true };
}

function enqueue(db, input, trigger) {
    const id = randomUUID();
    db.prepare(
        `
    INSERT INTO runs (id, sha, workflow_revision, checker_revision, trigger, state, created_ms)
    VALUES (?, ?, ?, ?, ?, 'queued', ?)
  `
    ).run(id, input.sha, input.revision, input.checkerRevision, trigger, Date.now());
    return id;
}

function findLatestRun(db, input) {
    return db
        .prepare(
            `
    SELECT * FROM runs WHERE sha = ? AND workflow_revision = ? AND checker_revision = ?
    ORDER BY created_ms DESC, rowid DESC LIMIT 1
  `
        )
        .get(input.sha, input.revision, input.checkerRevision);
}

function latestRun(db, input) {
    db.exec("BEGIN IMMEDIATE");
    try {
        const row = findLatestRun(db, input);
        const id = !row || row.state === "error" ? enqueue(db, input, "pre-push") : row.id;
        db.exec("COMMIT");
        return id;
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}

function finishRun(db, id, state, log, artifactId = null) {
    db.prepare(
        `
    UPDATE runs SET state = ?, finished_ms = ?, log = ?, artifact_id = ? WHERE id = ? AND state = 'running'
  `
    ).run(state, Date.now(), log, artifactId, id);
}

function committedFileSize(repo, sha, file) {
    const mode = git(repo.root, ["--literal-pathspecs", "ls-tree", "--format=%(objectmode)", sha, "--", file]).trim();
    return ["100644", "100755"].includes(mode) ? Number(git(repo.root, ["cat-file", "-s", sha + ":" + file])) : null;
}

function runManifest(repo, id, input, deadline) {
    const { manifest, required } = input.workflow;
    const size = committedFileSize(repo, input.sha, manifest);
    if (size === null || size > 256 * 1024)
        return { state: "failed", message: "The committed manifest must be a regular file of at most 256 KiB" };

    const archive = git(repo.root, ["--literal-pathspecs", "archive", "--format=tar", input.sha, "--", manifest], {
        encoding: null,
        maxBuffer: maxArchiveBytes,
        timeout: Math.max(1, Math.min(5000, deadline - Date.now())),
    });
    const job = JSON.stringify({ id, sha: input.sha, revision: input.revision, manifest, required });
    const result = spawnSync(process.execPath, ["--experimental-wasm-jspi", worker, job], {
        input: archive,
        encoding: "utf8",
        timeout: Math.max(1, deadline - Date.now()),
        maxBuffer: 128 * 1024,
        windowsHide: true,
    });
    if (result.error)
        throw new Error(
            result.error.code === "ETIMEDOUT" ? "Check deadline expired" : "Could not start the Unkernel worker"
        );
    if (result.status !== 0)
        throw new Error(result.stderr.trim() || "Unkernel worker stopped with status " + result.status);
    const verdict = JSON.parse(result.stdout);
    if (
        verdict.sha !== input.sha ||
        verdict.run_id !== id ||
        verdict.workflow_revision !== input.revision ||
        !["passed", "failed"].includes(verdict.state)
    )
        throw new Error("Unkernel returned an invalid result");
    return verdict;
}

async function runReconciliation(repo, sha, deadline) {
    const binary = process.env.LADYBIRD_LOCAL_ACTIONS_BINARY;
    if (!binary || !path.isAbsolute(binary) || !fs.statSync(binary, { throwIfNoEntry: false })?.isFile())
        return {
            state: "error",
            message: "Set LADYBIRD_LOCAL_ACTIONS_BINARY to the absolute path of a local Ladybird executable",
        };
    if (Date.now() >= deadline) return { state: "error", message: "Check deadline expired" };
    const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    const { fixtureNames, runArtifactBusE2E } = await import(reconciliationTest);
    const paths = fixtureNames.map(name => "Examples/ReconciliationApp/tests/fixtures/" + name);
    const inputs = [];
    const fixtures = [];
    for (const file of paths) {
        const size = committedFileSize(repo, sha, file);
        if (!size || size > maxCsvBytes)
            return { state: "failed", message: `The committed fixture ${file} must be a regular CSV of 1–65536 bytes` };
        const bytes = git(repo.root, ["cat-file", "blob", sha + ":" + file], {
            encoding: null,
            maxBuffer: maxCsvBytes,
        });
        inputs.push({ path: file, sha256: digest(bytes) });
        fixtures.push(bytes);
    }
    try {
        const { results, payload } = await runArtifactBusE2E(binary, fixtures, { signal });
        signal.throwIfAborted();
        if (
            !results.pass ||
            results.inputs.length !== inputs.length ||
            !inputs.every(({ sha256 }, index) => sha256 === results.inputs[index].sha256) ||
            digest(payload) !== results.report_sha256
        )
            return {
                state: "failed",
                fixtures: inputs,
                message: "The loopback evidence does not match the committed CSVs and report bytes",
            };
        return { state: "passed", fixtures: inputs, evidence: results, report_json: payload.toString("utf8") };
    } catch (error) {
        const state = !signal.aborted && error instanceof AssertionError ? "failed" : "error";
        return { state, fixtures: inputs, message: signal.aborted ? "Check deadline expired" : error.message };
    }
}

function resultPath(repo, sha, id) {
    return path.join(repo.stateDir, "results", sha, id + ".json");
}

function saveResult(repo, result) {
    const file = resultPath(repo, result.sha, result.run_id);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const staged = file + "." + randomUUID();
    try {
        fs.writeFileSync(staged, JSON.stringify(result, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        fs.renameSync(staged, file);
    } finally {
        fs.rmSync(staged, { force: true });
    }
    return file;
}

function publishResult(repo, db, sha, github) {
    const input = context(repo, sha);
    if (!input.workflow?.reconciliation)
        throw new Error("The commit must enable both Local Actions checks to publish their results");
    const row = findLatestRun(db, input);
    if (!row || !["passed", "failed", "error"].includes(row.state))
        throw new Error("Run both Local Actions checks for this SHA and checker revision before publishing");
    if (!runIdPattern.test(row.id)) throw new Error("Invalid Local Actions run ID");
    let result;
    let stored;
    try {
        result = JSON.parse(fs.readFileSync(resultPath(repo, sha, row.id), "utf8"));
        stored = JSON.parse(row.log);
        if (!stored || typeof stored !== "object") throw new Error("The run log is missing the result");
    } catch (error) {
        throw new Error("The completed run has no readable result in Git metadata", { cause: error });
    }
    delete stored.evidence_path;
    if (
        !isDeepStrictEqual(result, stored) ||
        result.run_id !== row.id ||
        result.sha !== sha ||
        result.workflow_revision !== row.workflow_revision ||
        result.checker_revision !== row.checker_revision ||
        result.state !== row.state
    )
        throw new Error("The saved result does not match the recorded run and exact commit SHA");
    return publishGitHubStatuses(github, result);
}

async function runOne(repo, db, row, input, deadline) {
    const now = Date.now();
    if (now >= deadline) return;
    const claim = db
        .prepare(
            `
    UPDATE runs SET state = 'running', started_ms = ?, lease_until_ms = ?, checker_revision = ? WHERE id = ? AND state = 'queued'
  `
        )
        .run(now, deadline, input.checkerRevision, row.id);
    if (!claim.changes) return;
    try {
        if (input.workflowError) {
            finishRun(db, row.id, "failed", "Workflow validation failed: " + input.workflowError);
            return;
        }
        if (!input.workflow.reconciliation) {
            const manifest = runManifest(repo, row.id, input, deadline);
            finishRun(
                db,
                row.id,
                manifest.state,
                manifest.run_id ? JSON.stringify(manifest) : manifest.message,
                manifest.artifact_id
            );
            return;
        }
        let manifest;
        try {
            manifest = runManifest(repo, row.id, input, deadline);
        } catch (error) {
            manifest = { state: "error", message: error.message };
        }
        let reconciliation;
        try {
            reconciliation = await runReconciliation(repo, input.sha, deadline);
        } catch (error) {
            reconciliation = { state: "error", message: error.message };
        }
        const checks = { manifest, reconciliation };
        const states = Object.values(checks).map(({ state }) => state);
        const state = states.includes("failed") ? "failed" : states.includes("error") ? "error" : "passed";
        const report = {
            run_id: row.id,
            sha: input.sha,
            workflow_revision: input.revision,
            checker_revision: input.checkerRevision,
            state,
            checks,
        };
        const evidence_path = saveResult(repo, report);
        finishRun(db, row.id, state, JSON.stringify({ ...report, evidence_path }), manifest.artifact_id);
    } catch (error) {
        finishRun(db, row.id, "error", error.message);
    }
}

async function check(repo, db, id, input, deadline) {
    while (Date.now() < deadline) {
        let row = db.prepare("SELECT * FROM runs WHERE id = ?").get(id);
        if (row.state === "queued") {
            await runOne(repo, db, row, input, deadline);
            row = db.prepare("SELECT * FROM runs WHERE id = ?").get(id);
        }
        if (row.state === "running" && row.lease_until_ms <= Date.now()) {
            db.prepare(
                `
        UPDATE runs SET state = 'error', finished_ms = ?, log = 'The runner stopped or its deadline expired'
        WHERE id = ? AND state = 'running' AND lease_until_ms <= ?
      `
            ).run(Date.now(), id, Date.now());
            row = db.prepare("SELECT * FROM runs WHERE id = ?").get(id);
        }
        if (!["queued", "running"].includes(row.state)) return row;
        await delay(100);
    }
    const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(id);
    if (["failed", "passed", "error"].includes(row.state)) return row;
    return { ...row, state: "error", log: "Timed out waiting for the exact commit check" };
}

function readPushRefs(policy, input) {
    const shas = new Set();
    for (const line of input.split(/\r?\n/).filter(Boolean)) {
        const fields = line.trim().split(/\s+/);
        if (fields.length !== 4 || !oidPattern.test(fields[1]) || !oidPattern.test(fields[3]))
            throw new Error("Invalid pre-push ref update on standard input");
        const [, sha, remoteRef] = fields;
        if (!remoteRef.startsWith("refs/heads/") || zeroOid.test(sha)) continue;
        if (!policy.branches.length || policy.branches.includes(remoteRef)) shas.add(sha);
    }
    return shas;
}

async function main() {
    const { positionals, values } = parseArgs({
        allowPositionals: true,
        options: {
            repo: { type: "string", default: "." },
            branch: { type: "string", multiple: true, default: [] },
            timeout: { type: "string", default: "60" },
            github: { type: "string" },
        },
    });
    const [command, argument, ...extra] = positionals;
    if (
        !["install", "post-commit", "pre-push", "run", "history", "publish"].includes(command) ||
        extra.length ||
        (argument && !["run", "publish"].includes(command)) ||
        (command === "publish" ? !argument || !values.github : values.github !== undefined)
    )
        throw new Error(
            "Usage: local-actions.mjs [--repo PATH] install|post-commit|pre-push|run [RUN_ID]|history|publish SHA --github OWNER/REPO"
        );
    const repo = repository(values.repo);
    if (command === "install") return install(repo, values.branch, Number(values.timeout));
    const db = openHistory(repo);
    try {
        if (command === "publish") {
            const result = withGitHubPublicationLock(repo.stateDir, () =>
                publishResult(repo, db, argument, values.github)
            );
            console.log(JSON.stringify(result, null, 2));
            return;
        }
        const policy = JSON.parse(fs.readFileSync(path.join(repo.stateDir, "policy.json"), "utf8"));
        if (command === "post-commit") {
            const sha = git(repo.root, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
            const id = enqueue(db, context(repo, sha), command);
            console.log("Local Actions queued " + sha + " (" + id + ")");
            return;
        }
        if (command === "history") {
            console.log(
                JSON.stringify(
                    {
                        repository: repo.root,
                        runs: db.prepare("SELECT * FROM runs ORDER BY created_ms DESC, rowid DESC").all(),
                    },
                    null,
                    2
                )
            );
            return;
        }
        const deadline = Date.now() + policy.timeoutSeconds * 1000;
        const targets = [];
        if (command === "pre-push") {
            for (const sha of readPushRefs(policy, fs.readFileSync(0, "utf8"))) {
                const input = context(repo, sha);
                targets.push([latestRun(db, input), input]);
            }
        } else {
            const rows = argument
                ? [db.prepare("SELECT id, sha FROM runs WHERE id = ?").get(argument)]
                : db.prepare("SELECT id, sha FROM runs WHERE state = 'queued' ORDER BY created_ms, rowid").all();
            if (rows.includes(undefined)) throw new Error("Unknown Local Actions run " + argument);
            for (const row of rows) targets.push([row.id, context(repo, row.sha)]);
        }
        let exitCode = 0;
        for (const [id, input] of targets) {
            const result = await check(repo, db, id, input, deadline);
            const line = "Local Actions " + result.state + " " + input.sha + " (" + id + ")";
            if (result.state === "passed") console.log(line);
            else {
                console.error(line + "\n" + (result.log || "Check unavailable"));
                exitCode = Math.max(exitCode, result.state === "failed" ? 1 : 2);
            }
        }
        process.exitCode = exitCode;
    } finally {
        db.close();
    }
}

main().catch(error => {
    console.error("Local Actions error: " + error.message);
    process.exitCode = 2;
});
