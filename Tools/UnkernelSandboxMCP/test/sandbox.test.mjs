import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import path from "node:path";
import test from "node:test";

import { isSensitiveInputPath, pathContainsPath, UnkernelSandbox, wrapReadOnlyInputFs } from "../sandbox.mjs";

test("artifact bus retains the originating run and validates input metadata", async t => {
    const input = Buffer.from("example input");
    const sha = createHash("sha256").update(input).digest("hex");
    const requests = [];
    const server = http.createServer(async (request, response) => {
        if (request.method === "GET") {
            const id = request.url.split("/").at(-1);
            const headers = {
                "Content-Type": "text/plain",
                "X-Ladybird-Artifact-Id": id,
                "X-Ladybird-Artifact-Sensitive": "true",
                "X-Ladybird-Artifact-Runtime": "berrry-wine",
            };
            if (id !== "art-missing-hash") {
                headers["X-Ladybird-Artifact-Sha256"] = sha;
            }
            response.writeHead(200, headers).end(input);
            return;
        }

        const chunks = [];
        for await (const chunk of request) {
            chunks.push(chunk);
        }
        requests.push({ headers: request.headers, body: Buffer.concat(chunks).toString() });
        response.writeHead(201, { "Content-Type": "application/json" }).end('{"artifact_id":"art-out"}');
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const oldToken = process.env.LADYBIRD_MCP_TOKEN;
    process.env.LADYBIRD_MCP_TOKEN = "fixture-token";
    t.after(() => {
        if (oldToken === undefined) delete process.env.LADYBIRD_MCP_TOKEN;
        else process.env.LADYBIRD_MCP_TOKEN = oldToken;
    });

    const sandbox = new UnkernelSandbox();
    const ladybirdMcpUrl = `http://127.0.0.1:${server.address().port}`;
    const mount = await sandbox.mountLadybirdArtifacts(["art-in"], { ladybirdMcpUrl });
    assert.equal(mount.mounted[0].sandbox_runtime, "berrry-wine");
    assert.equal(mount.mounted[0].sha256, sha);
    await assert.rejects(
        sandbox.mountLadybirdArtifacts(["art-missing-hash"], { ladybirdMcpUrl }),
        /Missing or invalid SHA-256/
    );

    t.mock.method(sandbox, "ensureBooted", async () => ({
        async exec(_cmd, [name]) {
            sandbox.outFs.writeFile(`/${name}`, Buffer.from("example output"));
            return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
        },
    }));
    const first = await sandbox.exec({ cmd: "fixture", args: ["report.txt"], files: { "settings.txt": "first" } });
    const second = await sandbox.exec({ cmd: "fixture", args: ["next.txt"], files: { "settings.txt": "second" } });
    assert.notEqual(first.sandbox_run_id, second.sandbox_run_id);
    assert.deepEqual(await sandbox.publishOutput("report.txt", { ladybirdMcpUrl }), { artifact_id: "art-out" });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].headers.authorization, "Bearer fixture-token");
    assert.equal(requests[0].headers["x-ladybird-artifact-runtime"], "unkernel");
    assert.equal(requests[0].headers["x-ladybird-artifact-sensitive"], "true");
    assert.equal(requests[0].body, "example output");
    const lineage = JSON.parse(Buffer.from(requests[0].headers["x-ladybird-artifact-lineage"], "base64").toString());
    assert.deepEqual(lineage, {
        run_id: first.sandbox_run_id,
        inputs: [
            { artifact_id: "art-in", sha256: sha },
            {
                inline_path: "/mnt/artifacts/inline/settings.txt",
                sha256: createHash("sha256").update("first").digest("hex"),
            },
        ],
    });
    sandbox.outFs.writeFile("/report.txt", Buffer.from("changed outside the run"));
    await assert.rejects(sandbox.publishOutput("report.txt", { ladybirdMcpUrl }), /no matching run provenance/);
});

test("input path policy recognizes parent mounts and sensitive descendants", () => {
    const root = path.parse(process.cwd()).root;
    const home = path.join(root, "home", "alice");

    assert.equal(pathContainsPath(path.dirname(home), home), true);
    assert.equal(pathContainsPath(home, home), true);
    assert.equal(pathContainsPath(path.join(root, "home", "bob"), home), false);

    assert.equal(isSensitiveInputPath("/alice/.ssh/id_rsa"), true);
    assert.equal(isSensitiveInputPath("/alice/.AWS/credentials"), true);
    assert.equal(isSensitiveInputPath("/alice/AppData/Roaming/token"), true);
    assert.equal(isSensitiveInputPath("/alice/Ladybird/Profiles/Default/cookies"), true);
    assert.equal(isSensitiveInputPath("/datasets/../alice/.ssh/id_rsa"), true);
    assert.equal(isSensitiveInputPath("/datasets/public/report.csv"), false);
    assert.equal(isSensitiveInputPath("/datasets/myappdata/report.csv"), false);
});

test("read-only input wrapper blocks direct sensitive access and preserves ordinary reads", async () => {
    const calls = [];
    const innerFs = {
        async getattr(p) {
            calls.push(["getattr", p]);
            return { type: "file", mode: 0o666, size: 12 };
        },
        async readdir(p) {
            calls.push(["readdir", p]);
            return [
                { name: "report.csv", type: "file" },
                { name: ".env", type: "file" },
                { name: ".ssh", type: "dir" },
                { name: "AppData", type: "dir" },
                { name: "linked", type: "symlink" },
            ];
        },
        async open(p, flags) {
            calls.push(["open", p, flags]);
            return { path: p };
        },
        statfs() {
            return {};
        },
    };
    const inputFs = wrapReadOnlyInputFs(innerFs);

    await assert.rejects(() => inputFs.getattr("/alice/.ssh/id_rsa"), /Sensitive and hidden paths/);
    await assert.rejects(() => inputFs.open("/alice/.ssh/id_rsa", { read: true }), /Sensitive and hidden paths/);
    await assert.rejects(() => inputFs.readdir("/alice/AppData"), /Sensitive and hidden paths/);
    await assert.rejects(
        () => inputFs.open("/alice/Ladybird/Profiles/Default/cookies", { read: true }),
        /Sensitive and hidden paths/
    );
    assert.deepEqual(calls, []);

    const attr = await inputFs.getattr("/datasets/report.csv");
    assert.equal(attr.mode, 0o444);
    assert.deepEqual(await inputFs.readdir("/datasets"), [{ name: "report.csv", type: "file" }]);
    assert.deepEqual(await inputFs.open("/datasets/report.csv", { read: true }), { path: "/datasets/report.csv" });
    assert.deepEqual(calls.at(-1), ["open", "/datasets/report.csv", { read: true, write: false, truncate: false }]);
});

test("the output filesystem rejects writes beyond its byte quota", () => {
    const sandbox = new UnkernelSandbox({
        outMaxBytes: 8,
        outMaxEntries: 4,
        outMaxFiles: 4,
        outInventoryBytes: 256,
    });

    sandbox.outFs.writeFile("/allowed.bin", new Uint8Array(8));
    assert.throws(() => sandbox.outFs.writeFile("/rejected.bin", new Uint8Array(1)), /ENOSPC.*byte limit/);
    assert.deepEqual(sandbox.listOutFiles(), [{ path: "allowed.bin", size: 8 }]);
    assert.equal(sandbox.readOutput("allowed.bin").byte_length, 8);
});

test("the output filesystem rejects entries beyond its inode quota", () => {
    const sandbox = new UnkernelSandbox({
        outMaxBytes: 64,
        outMaxEntries: 2,
        outMaxFiles: 2,
        outInventoryBytes: 256,
    });

    sandbox.outFs.writeFile("/one", new Uint8Array(1));
    sandbox.outFs.writeFile("/two", new Uint8Array(1));
    assert.throws(() => sandbox.outFs.writeFile("/three", new Uint8Array(1)), /ENOSPC.*entry limit/);
    assert.deepEqual(sandbox.listOutFiles(), [
        { path: "one", size: 1 },
        { path: "two", size: 1 },
    ]);
});

test("symlink creation respects the output entry quota before modifying the filesystem", () => {
    const sandbox = new UnkernelSandbox({ outMaxBytes: 64, outMaxEntries: 2, outMaxFiles: 2 });
    sandbox.outFs.writeFile("/report.txt", "ok");
    sandbox.outFs.symlink("/report-link", "/report.txt");
    assert.equal(sandbox.outFs.readlink("/report-link"), "/report.txt");

    const entries = sandbox.outFs.list("/");
    assert.throws(() => sandbox.outFs.symlink("/extra-link", "/report.txt"), {
        code: "ENOSPC",
        message: /entry limit/,
    });
    assert.deepEqual(sandbox.outFs.list("/"), entries);

    sandbox.outFs.remove("/report-link", false);
    sandbox.outFs.symlink("/replacement-link", "/report.txt");
    assert.equal(sandbox.outFs.readlink("/replacement-link"), "/report.txt");
});

test("output file descriptors share the byte quota", () => {
    const sandbox = new UnkernelSandbox({ outMaxBytes: 8 });
    const file = sandbox.outFs.create("/report.bin", 0o644);
    try {
        assert.equal(file.write(0, new Uint8Array(4)), 4);
        sandbox.outFs.rename("/report.bin", "/final.bin");
        file.setattr({ size: 8 });
        assert.throws(() => file.write(8, new Uint8Array(1)), { code: "ENOSPC" });
        assert.throws(() => file.setattr({ size: 9 }), { code: "ENOSPC" });
        assert.deepEqual(sandbox.listOutFiles(), [{ path: "final.bin", size: 8 }]);
        assert.equal(file.write(7, new Uint8Array([1])), 1);
        assert.deepEqual(file.read(7, 1), new Uint8Array([1]));
    } finally {
        file.close();
    }
});

test("retained output storage counts until the file has been removed and closed", () => {
    const sandbox = new UnkernelSandbox({ outMaxBytes: 8, outMaxEntries: 2, outMaxFiles: 2 });
    sandbox.outFs.writeFile("/first.bin", new Uint8Array(8));
    const file = sandbox.outFs.open("/first.bin", { read: true, write: true, truncate: true, append: false });
    try {
        assert.equal(file.getattr().size, 0);
        assert.throws(() => sandbox.outFs.writeFile("/second.bin", new Uint8Array(1)), { code: "ENOSPC" });
        sandbox.outFs.remove("/first.bin", false);
        assert.throws(() => sandbox.outFs.writeFile("/second.bin", new Uint8Array(1)), { code: "ENOSPC" });
    } finally {
        file.close();
    }
    sandbox.outFs.writeFile("/second.bin", new Uint8Array(8));
    assert.deepEqual(sandbox.listOutFiles(), [{ path: "second.bin", size: 8 }]);
});

test("output inventories fail closed instead of returning oversized JSON", () => {
    const sandbox = new UnkernelSandbox({
        outMaxBytes: 64,
        outMaxEntries: 4,
        outMaxFiles: 4,
        outInventoryBytes: 32,
    });

    sandbox.outFs.writeFile("/a-long-output-name", new Uint8Array(1));
    assert.throws(() => sandbox.listOutFiles(), /inventory exceeds 32 serialized bytes/);
    assert.equal(sandbox.readOutput("a-long-output-name").content, "\0");
});
