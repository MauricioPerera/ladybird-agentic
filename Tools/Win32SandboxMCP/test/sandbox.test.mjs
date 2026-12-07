import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
    Win32Sandbox,
    sanitizeAppId,
    sanitizeGuestCwd,
    sanitizeRelativePath,
    validateLadybirdMcpUrl,
} from "../sandbox.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

test("path, app id, guest cwd, and loopback URL guards reject unsafe inputs", () => {
    assert.throws(() => sanitizeRelativePath(""));
    assert.throws(() => sanitizeRelativePath("/etc/passwd"));
    assert.throws(() => sanitizeRelativePath("C:\\Windows\\System32\\cmd.exe"));
    assert.throws(() => sanitizeRelativePath("..\\..\\secret.txt"));
    assert.throws(() => sanitizeRelativePath("foo\0bar"));
    assert.equal(sanitizeRelativePath("./dir\\report.txt"), "dir/report.txt");

    assert.throws(() => sanitizeAppId("SOL"));
    assert.throws(() => sanitizeAppId("../sol"));
    assert.equal(sanitizeAppId("freecell"), "freecell");

    assert.throws(() => sanitizeGuestCwd("C:\\out\\..\\Windows"));
    assert.throws(() => sanitizeGuestCwd("/tmp"));
    assert.equal(sanitizeGuestCwd("C:\\out"), "C:\\out");

    assert.throws(() => validateLadybirdMcpUrl("https://127.0.0.1:7331"));
    assert.throws(() => validateLadybirdMcpUrl("http://example.com:7331"));
    assert.throws(() => validateLadybirdMcpUrl("http://user:pass@127.0.0.1:7331"));
    assert.equal(validateLadybirdMcpUrl("http://127.0.0.1:7331/mcp"), "http://127.0.0.1:7331");
});

function createFakeBerrryDir(baseDir) {
    fs.mkdirSync(path.join(baseDir, "build"), { recursive: true });
    fs.mkdirSync(path.join(baseDir, "test"), { recursive: true });
    fs.writeFileSync(
        path.join(baseDir, "build", "wine-assembly.wasm"),
        Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
    );
    fs.writeFileSync(
        path.join(baseDir, "test", "run.js"),
        `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const getArg = (k) => {
  const p = "--" + k + "=";
  const f = args.find((a) => a.startsWith(p));
  return f ? f.slice(p.length) : null;
};
if (process.env.LADYBIRD_MCP_TOKEN) {
  console.error("TOKEN_LEAKED");
  process.exit(99);
}
if (!args.includes("--no-build")) {
  console.error("MISSING_NO_BUILD");
  process.exit(98);
}
if (args.some((a) => a.startsWith("--control"))) {
  console.error("FORBIDDEN_CONTROL_FLAG");
  process.exit(97);
}
const vfsTree = getArg("vfs-tree");
const exe = getArg("exe");
const saveVfs = getArg("save-vfs");
const pngOut = getArg("png");
if (getArg("app") === "wait-for-reset") {
  const marker = path.join(__dirname, "started");
  fs.writeFileSync(marker + ".tmp", path.dirname(vfsTree));
  fs.renameSync(marker + ".tmp", marker);
  setTimeout(() => {}, 12000);
  return;
}
if (getArg("app") === "exit-before-capture") {
  process.exit(1);
}
const inputPath = path.join(vfsTree, "in", "by-label", "payload.txt");
const inputText = fs.existsSync(inputPath) ? fs.readFileSync(inputPath, "utf8") : "";
if (saveVfs) {
  fs.mkdirSync(saveVfs, { recursive: true });
  fs.writeFileSync(path.join(saveVfs, "summary.json"), JSON.stringify({
    exe_basename: exe ? path.basename(exe) : null,
    app: getArg("app"),
    cwd: getArg("cwd"),
    input_preview: inputText,
  }));
  const note = path.join(vfsTree, "in", "inline", "notes.ini");
  if (fs.existsSync(note)) fs.copyFileSync(note, path.join(saveVfs, "notes-copy.txt"));
}
if (pngOut) {
  fs.mkdirSync(path.dirname(pngOut), { recursive: true });
  fs.writeFileSync(pngOut, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
}
console.log("FAKE_WIN32_OK");
`
    );
}

test("a run that exits before capturing does not reuse a PNG from an earlier run", async t => {
    const tmpFake = fs.mkdtempSync(path.join(os.tmpdir(), "fake-berrry-"));
    const sandbox = new Win32Sandbox({ berrryWineDir: tmpFake });
    t.after(async () => {
        await sandbox.reset();
        fs.rmSync(tmpFake, { recursive: true, force: true });
    });
    createFakeBerrryDir(tmpFake);

    const renderPng = "frames/capture.png";
    const first = await sandbox.run({ app: "freecell", renderPng });
    assert.equal(first.exit_code, 0);
    assert.equal(first.png_output, renderPng);
    assert.ok(sandbox.readOutput(renderPng).byte_length > 0);

    const second = await sandbox.run({ app: "exit-before-capture", renderPng });
    assert.equal(second.exit_code, 1);
    assert.equal(second.png_output, null);
    assert.deepEqual(
        second.out_files.map(file => file.path),
        ["summary.json"]
    );
    assert.throws(() => sandbox.readOutput(renderPng), /does not exist/);
});

test("loopback Artifact Bus preserves each output's run and input hashes through publication", async () => {
    const tmpFake = fs.mkdtempSync(path.join(os.tmpdir(), "fake-berrry-"));
    createFakeBerrryDir(tmpFake);

    const published = [];
    const exePayload = Buffer.from("MZ-fake-pe");
    const exeSha = crypto.createHash("sha256").update(exePayload).digest("hex");
    const txtPayload = Buffer.from("sensitive portal row");
    const txtSha = crypto.createHash("sha256").update(txtPayload).digest("hex");
    let txtLabel = "payload.txt";

    const server = http.createServer((req, res) => {
        if (req.headers.authorization !== "Bearer test-token-win32") {
            res.writeHead(401);
            res.end("Unauthorized");
            return;
        }
        if (req.method === "GET" && req.url === "/mcp/artifacts/art-exe-1") {
            res.writeHead(200, {
                "Content-Type": "application/x-msdownload",
                "X-Ladybird-Artifact-Id": "art-exe-1",
                "X-Ladybird-Artifact-Kind": "download",
                "X-Ladybird-Artifact-Label": "legacy.exe",
                "X-Ladybird-Artifact-Container": "agent",
                "X-Ladybird-Artifact-Sha256": exeSha,
                "X-Ladybird-Artifact-Sensitive": "false",
            });
            res.end(exePayload);
            return;
        }
        if (req.method === "GET" && req.url === "/mcp/artifacts/art-sens-2") {
            res.writeHead(200, {
                "Content-Type": "text/plain; charset=utf-8",
                "X-Ladybird-Artifact-Id": "art-sens-2",
                "X-Ladybird-Artifact-Kind": "text",
                "X-Ladybird-Artifact-Label": txtLabel,
                "X-Ladybird-Artifact-Container": "banking",
                "X-Ladybird-Artifact-Origin": "https://bank.example",
                "X-Ladybird-Artifact-Sha256": txtSha,
                "X-Ladybird-Artifact-Sensitive": "true",
            });
            res.end(txtPayload);
            return;
        }
        if (req.method === "POST" && req.url === "/mcp/artifacts") {
            const chunks = [];
            req.on("data", c => chunks.push(c));
            req.on("end", () => {
                published.push({
                    headers: req.headers,
                    body: Buffer.concat(chunks).toString("utf8"),
                });
                res.writeHead(201, { "Content-Type": "application/json" });
                res.end(
                    JSON.stringify({
                        artifact_id: "art-out-99",
                        sensitive_source: req.headers["x-ladybird-artifact-sensitive"] === "true",
                    })
                );
            });
            return;
        }
        res.writeHead(404);
        res.end("Not found");
    });

    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const prevUrl = process.env.LADYBIRD_MCP_URL;
    const prevTok = process.env.LADYBIRD_MCP_TOKEN;
    process.env.LADYBIRD_MCP_URL = baseUrl;
    process.env.LADYBIRD_MCP_TOKEN = "test-token-win32";

    const sb = new Win32Sandbox({ berrryWineDir: tmpFake });
    try {
        // Refuse arbitrary host path executables
        await assert.rejects(() => sb.run({ exe: "C:\\Windows\\notepad.exe" }), /drive-prefixed|Absolute/);
        await assert.rejects(() => sb.run({ exe: "../evil.exe" }), /traversal/);
        await assert.rejects(() => sb.run({ exe: "by-label/legacy.exe", app: "sol" }), /exactly one/);

        const mountRes = await sb.mountLadybirdArtifacts(["art-exe-1", "art-sens-2"]);
        assert.equal(mountRes.mounted_count, 2);
        assert.equal(mountRes.sensitive_tainted, true);
        assert.equal(sb.status().sensitive_tainted, true);

        const runRes = await sb.run({
            exe: "by-label/legacy.exe",
            renderPng: "frame.png",
            files: { "notes.ini": "[win32]\nmode=safe\n" },
        });
        assert.equal(runRes.exit_code, 0);
        assert.equal(runRes.timed_out, false);
        assert.equal(runRes.sensitive_tainted, true);
        assert.equal(runRes.png_output, "frame.png");
        assert.ok(runRes.stdout.includes("FAKE_WIN32_OK"));

        const summary = sb.readOutput("summary.json");
        assert.equal(summary.sensitive_tainted, true);
        const parsedSummary = JSON.parse(summary.content);
        assert.equal(parsedSummary.exe_basename, "legacy.exe");
        assert.equal(parsedSummary.input_preview, "sensitive portal row");

        const next = await sb.run({
            exe: "by-label/legacy.exe",
            renderPng: "next.png",
            files: { "NOTES.INI": "changed" },
        });
        assert.notEqual(runRes.sandbox_run_id, next.sandbox_run_id);

        const pubRes = await sb.publishOutput("summary.json", { label: "win32_report.json" });
        assert.equal(pubRes.artifact_id, "art-out-99");
        assert.equal(pubRes.sensitive_source, true);
        assert.equal(published.length, 1);
        assert.equal(published[0].headers["x-ladybird-artifact-kind"], "sandbox_output");
        assert.equal(published[0].headers["x-ladybird-artifact-runtime"], "berrry-wine");
        assert.equal(published[0].headers["x-ladybird-artifact-sensitive"], "true");
        const first = JSON.parse(Buffer.from(published[0].headers["x-ladybird-artifact-lineage"], "base64").toString());
        assert.deepEqual(first, {
            run_id: runRes.sandbox_run_id,
            inputs: [
                { artifact_id: "art-exe-1", sha256: exeSha },
                { artifact_id: "art-sens-2", sha256: txtSha },
                {
                    inline_path: "C:\\in\\inline\\notes.ini",
                    sha256: crypto.createHash("sha256").update("[win32]\nmode=safe\n").digest("hex"),
                },
            ],
        });
        const outputName = process.platform === "win32" ? "SUMMARY.JSON" : "summary.json";
        assert.deepEqual(sb.readOutput(outputName, { includeLineage: true }).sandbox_lineage, first);
        assert.throws(() => sb.readOutput("summary.json", { includeLineage: true, maxBytes: 1 }), /complete file/);
        await sb.publishOutput("next.png");
        const second = JSON.parse(
            Buffer.from(published[1].headers["x-ladybird-artifact-lineage"], "base64").toString()
        );
        assert.deepEqual(second, {
            run_id: next.sandbox_run_id,
            inputs: [
                ...first.inputs.slice(0, 2),
                {
                    inline_path: first.inputs[2].inline_path,
                    sha256: crypto.createHash("sha256").update("changed").digest("hex"),
                },
            ],
        });
        const changed = sb.readOutput("notes-copy.txt", { includeLineage: true });
        assert.equal(changed.content, "changed");
        assert.deepEqual(changed.sandbox_lineage, second);

        const { inDir, outDir } = sb.ensureJail();
        fs.writeFileSync(path.join(outDir, "summary.json"), "modified after the run");
        await assert.rejects(() => sb.publishOutput("summary.json"), /no matching run provenance/);
        assert.equal(published.length, 2);

        txtLabel = "renamed.txt";
        await sb.mountLadybirdArtifacts(["art-sens-2"]);
        assert.equal(fs.existsSync(path.join(inDir, "by-label", "payload.txt")), false);
        assert.deepEqual(fs.readFileSync(path.join(inDir, "by-label", txtLabel)), txtPayload);

        const jailDir = sb.jailDir;
        const resetRes = await sb.reset();
        assert.equal(resetRes.reset, true);
        assert.equal(resetRes.sensitive_tainted, false);
        assert.equal(fs.existsSync(jailDir), false);
    } finally {
        await sb.reset();
        server.close();
        fs.rmSync(tmpFake, { recursive: true, force: true });
        if (prevUrl === undefined) delete process.env.LADYBIRD_MCP_URL;
        else process.env.LADYBIRD_MCP_URL = prevUrl;
        if (prevTok === undefined) delete process.env.LADYBIRD_MCP_TOKEN;
        else process.env.LADYBIRD_MCP_TOKEN = prevTok;
    }
});

test("stdio JSON-RPC server exposes 6 win32 tools and handles win32_status / win32_reset", async () => {
    const child = spawn(process.execPath, [path.join(ROOT, "server.mjs")], {
        cwd: ROOT,
        stdio: ["pipe", "pipe", "pipe"],
    });

    const lines = [];
    let buf = "";
    child.stdout.on("data", chunk => {
        buf += chunk.toString("utf8");
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || "";
        for (const p of parts) {
            if (p.trim()) lines.push(JSON.parse(p));
        }
    });

    const send = obj => child.stdin.write(`${JSON.stringify(obj)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "win32_status", arguments: {} } });
    send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "win32_reset", arguments: {} } });
    child.stdin.end();

    const exitCode = await new Promise(resolve => child.on("close", resolve));
    assert.equal(exitCode, 0);
    assert.equal(lines.length, 4);
    assert.equal(lines[0].result.serverInfo.name, "ladybird-win32-sandbox");
    const toolNames = lines[1].result.tools.map(t => t.name);
    assert.deepEqual(toolNames, [
        "win32_status",
        "win32_mount_ladybird_artifacts",
        "win32_run",
        "win32_read_output",
        "win32_publish_output",
        "win32_reset",
    ]);
    const statusPayload = JSON.parse(lines[2].result.content[0].text);
    assert.equal(statusPayload.network_enabled, false);
    assert.equal(statusPayload.host_fs_enabled, false);
    const resetPayload = JSON.parse(lines[3].result.content[0].text);
    assert.equal(resetPayload.reset, true);
});

test("stdio reset interrupts active and queued runs before cleaning the jail", async t => {
    const tmpFake = fs.mkdtempSync(path.join(os.tmpdir(), "fake-berrry-"));
    createFakeBerrryDir(tmpFake);
    const child = spawn(process.execPath, [path.join(ROOT, "server.mjs")], {
        cwd: ROOT,
        env: { ...process.env, BERRRY_WINE_DIR: tmpFake },
        stdio: ["pipe", "pipe", "pipe"],
    });
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    t.after(async () => {
        child.stdin.end();
        await closed;
        lines.close();
        fs.rmSync(tmpFake, { recursive: true, force: true });
    });

    const send = (id, name, args = {}) =>
        child.stdin.write(
            `${JSON.stringify({
                jsonrpc: "2.0",
                id,
                method: "tools/call",
                params: { name, arguments: args },
            })}\n`
        );
    const responses = lines[Symbol.asyncIterator]();

    send(1, "win32_run", { app: "wait-for-reset", files: { "discard.txt": "workspace state" } });
    const marker = path.join(tmpFake, "test", "started");
    const startup = AbortSignal.timeout(8000);
    while (!fs.existsSync(marker)) {
        await delay(20, undefined, { signal: startup });
    }
    const jailDir = fs.readFileSync(marker, "utf8");
    assert.ok(fs.existsSync(jailDir));

    send(2, "win32_run", { app: "wait-for-reset" });
    send(3, "win32_reset");
    send(4, "win32_status");
    send(5, "win32_run", { app: "freecell" });

    const deadline = delay(8000, null, { ref: false });
    const readResult = async id => {
        const response = await Promise.race([responses.next(), deadline]);
        assert.ok(response && !response.done, `Expected response ${id} before the fake runner exited normally`);
        const message = JSON.parse(response.value);
        assert.equal(message.id, id);
        return message.result;
    };
    for (const id of [1, 2]) {
        const run = await readResult(id);
        assert.equal(run.isError, true);
        assert.match(JSON.parse(run.content[0].text).error, /interrupted by reset/);
    }
    const reset = await readResult(3);
    const state = await readResult(4);
    assert.equal(JSON.parse(reset.content[0].text).reset, true);
    assert.deepEqual(JSON.parse(state.content[0].text).inline_files, []);
    assert.equal(fs.existsSync(jailDir), false);

    const nextRun = await readResult(5);
    assert.equal(nextRun.isError, false);
    assert.equal(JSON.parse(nextRun.content[0].text).exit_code, 0);
});
