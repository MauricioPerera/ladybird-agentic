#!/usr/bin/env node
/**
 * Ladybird Win32 Sandbox MCP Server (stdio JSON-RPC 2.0)
 *
 * Exposes an optional, air-gapped Win32/Win16 Wasm sandbox (vgrichina/berrry-wine)
 * consuming artifacts directly from Ladybird's native MCP HTTP endpoint
 * (`GET /mcp/artifacts/<id>`) without passing large payloads through LLM context.
 */

import readline from "node:readline";
import { Win32Sandbox } from "./sandbox.mjs";

const SERVER_INFO = {
    name: "ladybird-win32-sandbox",
    version: "0.1.0",
};

const TOOLS = [
    {
        name: "win32_status",
        description:
            "Return the status of the air-gapped Win32 Wasm sandbox (Berrry Wine readiness, Wasm availability, network/host-FS isolation policy, taint state, mounted C:\\in artifacts, and C:\\out files).",
        inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
        },
    },
    {
        name: "win32_mount_ladybird_artifacts",
        description:
            "Fetch browser artifacts from Ladybird's loopback MCP server (`GET /mcp/artifacts/<id>`) into the Win32 guest `C:\\in\\` directory without routing artifact bytes through the LLM.",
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
        name: "win32_run",
        description:
            "Run a Win32/Win16 executable (`exe` relative to `C:\\in\\`) or Berrry Wine registry `app` inside the headless Wasm x86+Win32 emulator. Captures `C:\\out\\` files and optional rendered PNG frame.",
        inputSchema: {
            type: "object",
            properties: {
                exe: {
                    type: "string",
                    description:
                        "Relative path inside `C:\\in\\` to a mounted Win32/Win16 executable (e.g. 'by-label/tool.exe' or 'art-1.exe'). Mutually exclusive with `app`.",
                },
                app: {
                    type: "string",
                    description:
                        "Bundled Berrry Wine app ID (e.g. 'sol', 'freecell', 'ski32'). Mutually exclusive with `exe`.",
                },
                args: {
                    type: "string",
                    description: "Optional command-line arguments string passed to the Windows executable.",
                },
                cwd: {
                    type: "string",
                    description: "Guest Windows working directory (default: 'C:\\out').",
                },
                input: {
                    type: "string",
                    description: "Optional `--input=...` synthetic Win32 event script for GUI interaction.",
                },
                render_png: {
                    type: "string",
                    description:
                        "Optional relative `.png` filename in `C:\\out\\` (e.g. 'screen.png') to render the guest window frame.",
                },
                max_batches: {
                    type: "integer",
                    minimum: 1,
                    maximum: 5000,
                    description: "Maximum emulation batch steps (default: 200, max: 5000).",
                },
                timeout_ms: {
                    type: "integer",
                    minimum: 500,
                    maximum: 120000,
                    description: "Execution timeout in milliseconds (default: 30000, max: 120000).",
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
                    description: "Optional Ladybird artifact IDs to fetch and mount under `C:\\in\\` before execution.",
                },
                files: {
                    type: "object",
                    additionalProperties: { type: "string" },
                    description: "Optional inline UTF-8 helper files mounted under `C:\\in\\inline\\<path>`.",
                },
                ladybird_mcp_url: {
                    type: "string",
                    description: "Optional loopback Ladybird MCP URL override (defaults to LADYBIRD_MCP_URL env var).",
                },
            },
            additionalProperties: false,
        },
    },
    {
        name: "win32_read_output",
        description:
            "Read a generated output file strictly inside `C:\\out\\`, optionally with its run and input provenance.",
        inputSchema: {
            type: "object",
            properties: {
                path: {
                    type: "string",
                    description: "Relative path inside `C:\\out\\` (e.g. 'result.txt' or 'screen.png').",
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
                    description: "Include the producing run ID and input hashes. The returned file must be complete.",
                },
            },
            required: ["path"],
            additionalProperties: false,
        },
    },
    {
        name: "win32_publish_output",
        description:
            "Publish a file generated inside `C:\\out\\` (up to 3 MiB) to Ladybird with its producing run, input hashes, and sensitivity. Returns an `artifact_id` for `open_artifact_preview`.",
        inputSchema: {
            type: "object",
            properties: {
                path: {
                    type: "string",
                    description: "Relative path inside `C:\\out\\` (e.g. 'screen.png' or 'report.html').",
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
        name: "win32_reset",
        description: "Terminate any active Win32 run, remove the temporary guest VFS jail, and clear taint state.",
        inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
        },
    },
];

const sandbox = new Win32Sandbox();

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

async function handleToolCall(name, args, signal) {
    const params = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    switch (name) {
        case "win32_status":
            return toolOk(sandbox.status());
        case "win32_mount_ladybird_artifacts":
            return toolOk(
                await sandbox.mountLadybirdArtifacts(params.artifact_ids, {
                    ladybirdMcpUrl: params.ladybird_mcp_url,
                })
            );
        case "win32_run":
            return toolOk(
                await sandbox.run(
                    {
                        exe: params.exe,
                        app: params.app,
                        args: params.args,
                        cwd: params.cwd,
                        input: params.input,
                        renderPng: params.render_png,
                        maxBatches: params.max_batches,
                        timeoutMs: params.timeout_ms,
                        maxOutputBytes: params.max_output_bytes,
                        ladybirdArtifacts: params.ladybird_artifacts,
                        files: params.files,
                        ladybirdMcpUrl: params.ladybird_mcp_url,
                    },
                    { signal }
                )
            );
        case "win32_read_output":
            return toolOk(
                sandbox.readOutput(params.path, {
                    encoding: params.encoding,
                    maxBytes: params.max_bytes,
                    includeLineage: params.include_lineage === true,
                })
            );
        case "win32_publish_output":
            return toolOk(
                await sandbox.publishOutput(params.path, {
                    label: params.label,
                    mimeType: params.mime_type,
                    ladybirdMcpUrl: params.ladybird_mcp_url,
                })
            );
        case "win32_reset":
            return toolOk(await sandbox.reset());
        default:
            throw new Error(`Unknown tool: ${name}`);
    }
}

let queue = Promise.resolve();
const pendingRuns = new Set();

function handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
        req = JSON.parse(trimmed);
    } catch {
        sendError(null, -32700, "Parse error: invalid JSON");
        return;
    }

    if (!req || typeof req !== "object" || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
        sendError(req?.id ?? null, -32600, "Invalid Request");
        return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(req, "id") && req.id !== undefined;
    const toolName = hasId && req.method === "tools/call" ? req.params?.name : undefined;
    const runController = toolName === "win32_run" ? new AbortController() : null;
    if (runController) pendingRuns.add(runController);
    if (toolName === "win32_reset") {
        // Interrupt runs already in the queue, then let reset clean up in queue order.
        for (const run of pendingRuns) run.abort(new Error("Win32 run interrupted by reset"));
    }

    queue = queue.then(async () => {
        try {
            if (req.method === "initialize") {
                if (!hasId) return;
                sendResult(req.id, {
                    protocolVersion: req.params?.protocolVersion || "2024-11-05",
                    capabilities: { tools: {} },
                    serverInfo: SERVER_INFO,
                    instructions:
                        "Air-gapped vgrichina/berrry-wine Win32/Win16 Wasm sandbox MCP sidecar. Mount Ladybird artifacts into `C:\\in\\` via `win32_mount_ladybird_artifacts` or `win32_run(ladybird_artifacts=...)`, execute confined executables under `C:\\in\\` or registry apps, read results from `C:\\out\\`, and publish outputs back to Ladybird via `win32_publish_output`.",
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
                if (typeof toolName !== "string" || !toolName) {
                    sendError(req.id, -32602, "Invalid params: missing tool name");
                    return;
                }
                try {
                    const result = await handleToolCall(toolName, req.params?.arguments, runController?.signal);
                    sendResult(req.id, result);
                } catch (err) {
                    sendResult(req.id, toolError(runController?.signal.reason ?? err));
                }
                return;
            }

            sendError(req.id, -32601, `Method not found: ${req.method}`);
        } catch (err) {
            if (hasId) {
                sendError(req.id, -32603, err instanceof Error ? err.message : String(err));
            }
        } finally {
            if (runController) pendingRuns.delete(runController);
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
