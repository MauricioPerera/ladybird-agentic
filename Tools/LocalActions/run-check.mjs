/*
 * Copyright (c) 2026-present, the Ladybird developers.
 * SPDX-License-Identifier: BSD-2-Clause
 */

import { createHash } from "node:crypto";
import fs from "node:fs";

const artifactPattern = /^art-[A-Za-z0-9_-]+$/;

function artifactOrigin() {
    const endpoint = new URL(process.env.LADYBIRD_MCP_URL || "http://127.0.0.1:7331");
    if (
        endpoint.protocol !== "http:" ||
        endpoint.hostname !== "127.0.0.1" ||
        endpoint.username ||
        endpoint.password ||
        endpoint.search ||
        endpoint.hash ||
        !["/", "/mcp"].includes(endpoint.pathname)
    )
        throw new Error("LADYBIRD_MCP_URL must be an HTTP endpoint on 127.0.0.1");
    return endpoint.origin;
}

async function publishArchive(origin, token, bytes, runId) {
    const headers = {
        Authorization: "Bearer " + token,
        "Content-Type": "application/octet-stream",
        "X-Ladybird-Artifact-Label": "local-actions-" + runId + ".tar",
    };
    if (process.env.LADYBIRD_MCP_SESSION_ID) headers["Mcp-Session-Id"] = process.env.LADYBIRD_MCP_SESSION_ID;
    const response = await fetch(origin + "/mcp/artifacts", {
        method: "POST",
        headers,
        body: bytes,
        redirect: "error",
        signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error("Ladybird Artifact Bus refused the archive (HTTP " + response.status + ")");
    const { artifact_id: id } = await response.json();
    if (!artifactPattern.test(id ?? "")) throw new Error("Ladybird returned an invalid artifact ID");
    return id;
}

async function verify() {
    const job = JSON.parse(process.argv[2]);
    const origin = artifactOrigin();
    const token = process.env.LADYBIRD_MCP_TOKEN?.trim();
    if (!token) throw new Error("Set LADYBIRD_MCP_TOKEN for the local Ladybird instance");
    if (!process.env.UNKERNEL_DATA_DISK) throw new Error("Set UNKERNEL_DATA_DISK to a provisioned Alpine Python disk");

    process.env.LADYBIRD_MCP_URL = origin;
    process.env.UNKERNEL_DISTRO = "alpine";
    process.env.UNKERNEL_ALLOW_DISTRO_DOWNLOAD = "0";
    delete process.env.UNKERNEL_INPUT_DIR;
    const { UnkernelSandbox } = await import("../UnkernelSandboxMCP/sandbox.mjs");
    const sandbox = new UnkernelSandbox();
    const archive = fs.readFileSync(0);
    const archiveId = await publishArchive(origin, token, archive, job.id);
    try {
        const mounts = await sandbox.mountLadybirdArtifacts([archiveId]);
        const [mount] = mounts.mounted;
        if (mount?.sha256 !== createHash("sha256").update(archive).digest("hex"))
            throw new Error("Mounted archive SHA-256 differs from the exported commit");
        const validator = fs.readFileSync(new URL("./validate-manifest.py", import.meta.url), "utf8");
        const output = await sandbox.exec({
            cmd: "python3",
            args: ["/mnt/artifacts/inline/validate-manifest.py", mount.guest_path],
            timeoutMs: 15000,
            maxOutputBytes: 16384,
            files: { "validate-manifest.py": validator, "job.json": JSON.stringify(job) },
        });
        if (output.signal || ![0, 1].includes(output.exit_code))
            throw new Error("Manifest checker did not finish: " + output.stderr.trim());
        const report = JSON.parse(sandbox.readOutput("run.json").content);
        if (
            report.sha !== job.sha ||
            report.run_id !== job.id ||
            report.state !== (output.exit_code === 0 ? "passed" : "failed")
        )
            throw new Error("The guest report does not match the requested run");
        const published = await sandbox.publishOutput("run.json", {
            label: "local-actions-" + job.id + ".json",
            mimeType: "application/json",
        });
        if (!artifactPattern.test(published.artifact_id ?? ""))
            throw new Error("Ladybird returned an invalid report artifact ID");
        return { ...report, artifact_id: published.artifact_id, log: output.stdout.trim() };
    } finally {
        await sandbox.reset();
    }
}

try {
    const result = await verify();
    process.stdout.write(JSON.stringify(result) + "\n");
} catch (error) {
    const token = process.env.LADYBIRD_MCP_TOKEN?.trim();
    const message = token ? error.message.replaceAll(token, "[redacted]") : error.message;
    console.error(message);
    process.exitCode = 2;
}
