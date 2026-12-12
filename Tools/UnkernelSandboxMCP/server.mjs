#!/usr/bin/env node
/**
 * Ladybird Unkernel Sandbox MCP Server (stdio JSON-RPC 2.0)
 *
 * Exposes an optional, air-gapped Node 24 Linux sandbox (pithings/unkernel)
 * consuming artifacts directly from Ladybird's native MCP HTTP endpoint
 * (`GET /mcp/artifacts/<id>`) without passing large artifact payloads through
 * the model context window.
 */

import readline from "node:readline";
import { UnkernelSandbox } from "./sandbox.mjs";

const SERVER_INFO = {
    name: "ladybird-unkernel-sandbox",
    version: "0.1.0",
};

const TOOLS = [
    {
        name: "sandbox_status",
        description:
            "Return the status of the air-gapped unkernel Linux sandbox (kernel mode, distro, network isolation policy, mounted /mnt/artifacts & /mnt/out counts, and active VM stats).",
        inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
        },
    },
    {
        name: "sandbox_mount_ladybird_artifacts",
        description:
            "Fetch browser tab artifacts directly from Ladybird's loopback MCP server (`GET /mcp/artifacts/<id>`) into the sandbox's read-only `/mnt/artifacts` MemoryFs without routing artifact bytes through the LLM.",
        inputSchema: {
            type: "object",
            properties: {
                artifact_ids: {
                    type: "array",
                    items: { type: "string" },
                    minItems: 1,
                    maxItems: 32,
                    description: "List of Ladybird artifact IDs (e.g. ['art-1', 'art-2']).",
                },
                ladybird_mcp_url: {
                    type: "string",
                    description: "Optional loopback Ladybird MCP URL override (defaults to LADYBIRD_MCP_URL env var).",
                },
            },
            required: ["artifact_ids"],
            additionalProperties: false,
        },
    },
    {
        name: "sandbox_exec",
        description:
            "Execute a command inside the air-gapped Linux kernel (`unkernel` Wasm VM with no network and no host filesystem mounts). Reads artifacts from `/mnt/artifacts` (read-only) and writes results to `/mnt/out`.",
        inputSchema: {
            type: "object",
            properties: {
                cmd: {
                    type: "string",
                    description:
                        "Executable path or command name inside the Linux guest (e.g. '/bin/sh', 'sh', 'awk', 'python3').",
                },
                args: {
                    type: "array",
                    items: { type: "string" },
                    description: "Argument vector passed to cmd (default: []).",
                },
                stdin: {
                    type: "string",
                    description: "Optional UTF-8 stdin payload passed to the command.",
                },
                cwd: {
                    type: "string",
                    description: "Guest working directory (default: '/mnt/out').",
                },
                timeout_ms: {
                    type: "integer",
                    minimum: 100,
                    maximum: 60000,
                    description: "Execution timeout in milliseconds (default: 15000, max: 60000).",
                },
                max_output_bytes: {
                    type: "integer",
                    minimum: 1024,
                    maximum: 1048576,
                    description: "Maximum stdout/stderr bytes captured per stream (default: 262144, max: 1048576).",
                },
                ladybird_artifacts: {
                    type: "array",
                    items: { type: "string" },
                    maxItems: 32,
                    description:
                        "Optional Ladybird artifact IDs to fetch & mount under `/mnt/artifacts` before executing.",
                },
                files: {
                    type: "object",
                    additionalProperties: { type: "string" },
                    description:
                        "Optional inline UTF-8 helper files (scripts/configs) mounted read-only under `/mnt/artifacts/inline/<path>`.",
                },
            },
            required: ["cmd"],
            additionalProperties: false,
        },
    },
    {
        name: "sandbox_read_output",
        description: "Read a file written by guest commands inside `/mnt/out` (strictly confined to `/mnt/out`).",
        inputSchema: {
            type: "object",
            properties: {
                path: {
                    type: "string",
                    description: "Relative path inside `/mnt/out` (e.g. 'report.json' or 'subdir/out.csv').",
                },
                encoding: {
                    type: "string",
                    enum: ["utf8", "base64"],
                    description: "Output encoding (default: 'utf8').",
                },
                max_bytes: {
                    type: "integer",
                    minimum: 1,
                    maximum: 2097152,
                    description: "Maximum bytes to return (default: 524288, max: 2097152).",
                },
                include_lineage: {
                    type: "boolean",
                    description: "Return the originating run and input digests for the complete, verified output.",
                },
            },
            required: ["path"],
            additionalProperties: false,
        },
    },
    {
        name: "sandbox_publish_output",
        description:
            "Publish a file generated inside `/mnt/out` (HTML dashboard, SVG/PNG chart, Markdown, CSV, JSON, or PDF, up to 3 MiB) directly to Ladybird via `POST /mcp/artifacts` without flooding model context tokens, returning an `artifact_id` ready for Ladybird's `open_artifact_preview`.",
        inputSchema: {
            type: "object",
            properties: {
                path: {
                    type: "string",
                    description: "Relative path inside `/mnt/out` (e.g. 'youtube_dashboard.html').",
                },
                label: {
                    type: "string",
                    description: "Optional human-readable label (defaults to file basename).",
                },
                mime_type: {
                    type: "string",
                    description: "Optional MIME type override (auto-inferred from extension if omitted).",
                },
                ladybird_mcp_url: {
                    type: "string",
                    description: "Optional loopback Ladybird MCP URL override (defaults to LADYBIRD_MCP_URL env var).",
                },
            },
            required: ["path"],
            additionalProperties: false,
        },
    },
    {
        name: "sandbox_reset",
        description:
            "Shut down the current unkernel VM instance and clear `/mnt/artifacts` and `/mnt/out` in-memory mounts.",
        inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
        },
    },
];

const sandbox = new UnkernelSandbox();

function send(msg) {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
    send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
    const err = { code, message };
    if (data !== undefined) err.data = data;
    send({ jsonrpc: "2.0", id, error: err });
}

function toolOk(obj) {
    return {
        content: [{ type: "text", text: JSON.stringify(obj) }],
        isError: false,
    };
}

function toolError(err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
        content: [{ type: "text", text: JSON.stringify({ error: message }) }],
        isError: true,
    };
}

async function handleToolCall(name, args) {
    const params = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    switch (name) {
        case "sandbox_status":
            return toolOk(sandbox.status());
        case "sandbox_mount_ladybird_artifacts":
            return toolOk(
                await sandbox.mountLadybirdArtifacts(params.artifact_ids, {
                    ladybirdMcpUrl: params.ladybird_mcp_url,
                })
            );
        case "sandbox_exec":
            return toolOk(
                await sandbox.exec({
                    cmd: params.cmd,
                    args: params.args,
                    stdin: params.stdin,
                    cwd: params.cwd,
                    timeoutMs: params.timeout_ms,
                    maxOutputBytes: params.max_output_bytes,
                    ladybirdArtifacts: params.ladybird_artifacts,
                    files: params.files,
                })
            );
        case "sandbox_read_output":
            return toolOk(
                sandbox.readOutput(params.path, {
                    encoding: params.encoding,
                    maxBytes: params.max_bytes,
                    includeLineage: params.include_lineage === true,
                })
            );
        case "sandbox_publish_output":
            return toolOk(
                await sandbox.publishOutput(params.path, {
                    label: params.label,
                    mimeType: params.mime_type,
                    ladybirdMcpUrl: params.ladybird_mcp_url,
                })
            );
        case "sandbox_reset":
            return toolOk(await sandbox.reset());
        default:
            throw new Error(`Unknown tool: ${name}`);
    }
}

let queue = Promise.resolve();

function handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
        req = JSON.parse(trimmed);
    } catch (err) {
        sendError(null, -32700, "Parse error: invalid JSON");
        return;
    }

    if (!req || typeof req !== "object" || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
        sendError(req?.id ?? null, -32600, "Invalid Request");
        return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(req, "id") && req.id !== undefined;

    queue = queue.then(async () => {
        try {
            if (req.method === "initialize") {
                if (!hasId) return;
                sendResult(req.id, {
                    protocolVersion: req.params?.protocolVersion || "2024-11-05",
                    capabilities: { tools: {} },
                    serverInfo: SERVER_INFO,
                    instructions:
                        "Air-gapped pithings/unkernel Linux sandbox MCP sidecar. Network is permanently disabled (`net` omitted) and host disk mounts (`nodeFs`) are disabled. Mount Ladybird tab artifacts read-only under `/mnt/artifacts` via `sandbox_mount_ladybird_artifacts` or `sandbox_exec(ladybird_artifacts=...)`, write outputs under `/mnt/out`, and retrieve results with `sandbox_read_output`.",
                });
                return;
            }

            if (req.method === "notifications/initialized" || req.method === "notifications/cancelled") {
                return;
            }

            if (!hasId) return;

            if (req.method === "ping") {
                sendResult(req.id, {});
                return;
            }

            if (req.method === "tools/list") {
                sendResult(req.id, { tools: TOOLS });
                return;
            }

            if (req.method === "tools/call") {
                const toolName = req.params?.name;
                if (typeof toolName !== "string" || !toolName) {
                    sendError(req.id, -32602, "Invalid params: missing tool name");
                    return;
                }
                try {
                    const result = await handleToolCall(toolName, req.params?.arguments);
                    sendResult(req.id, result);
                } catch (err) {
                    sendResult(req.id, toolError(err));
                }
                return;
            }

            sendError(req.id, -32601, `Method not found: ${req.method}`);
        } catch (err) {
            if (hasId) {
                sendError(req.id, -32603, err instanceof Error ? err.message : String(err));
            }
        }
    });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", handleLine);
rl.on("close", async () => {
    await queue;
    await sandbox.reset().catch(() => {});
    process.exit(0);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, async () => {
        await sandbox.reset().catch(() => {});
        process.exit(0);
    });
}
