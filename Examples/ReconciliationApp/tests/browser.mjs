import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function eventually(check, label, { signal } = {}) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
        signal?.throwIfAborted();
        const result = await check();
        if (result) return result;
        await delay(150, undefined, { signal });
    }
    throw new Error("Se agotó la espera de " + label);
}

export async function startBrowser(binary, url, { app = false, signal } = {}) {
    signal?.throwIfAborted();
    const listener = createServer();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const port = listener.address().port;
    const portClosed = once(listener, "close");
    listener.close();
    await portClosed;
    const profile = await mkdtemp(join(resolve(tmpdir()), "ladybird-reconcile-"));
    const downloads = join(profile, "Downloads");
    await mkdir(downloads);
    const token = randomBytes(24).toString("hex");
    const endpoint = `http://127.0.0.1:${port}`;
    const browser = spawn(
        resolve(binary),
        [
            ...(app ? ["--app", url] : [url]),
            "--headless=manual",
            "--profile-path",
            profile,
            `--mcp=${port}`,
            `--mcp-token=${token}`,
            "--mcp-allowed-domains=127.0.0.1",
            "--mcp-auto-approve",
            "--mcp-allow-eval-js",
        ],
        {
            env: { ...process.env, USERPROFILE: profile, HOME: profile, XDG_DOWNLOAD_DIR: downloads },
            stdio: "ignore",
            windowsHide: true,
        }
    );
    let spawnError;
    browser.on("error", error => {
        spawnError = error;
    });
    const browserClosed = new Promise(done => browser.once("close", done));
    let sessionId;
    let sequence = 0;

    function auth() {
        return { Authorization: "Bearer " + token, ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}) };
    }

    async function rpc(method, params, notification = false) {
        const timeout = AbortSignal.timeout(12000);
        const response = await fetch(endpoint + "/mcp", {
            method: "POST",
            redirect: "error",
            headers: { ...auth(), "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", ...(notification ? {} : { id: ++sequence }), method, params }),
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (!response.ok) throw new Error("HTTP del MCP del navegador " + response.status);
        sessionId = response.headers.get("Mcp-Session-Id") || sessionId;
        const text = await response.text();
        if (notification && !text.trim()) return;
        const line = text.split("\n").find(line => line.startsWith("data:"));
        const message = JSON.parse(line ? line.slice(5) : text);
        if (message.error !== undefined) throw new Error("El MCP de Ladybird rechazó " + method);
        return message.result;
    }

    async function tool(name, args = {}) {
        const result = await rpc("tools/call", { name, arguments: args });
        assert.equal(Boolean(result.isError), false, name + ": " + result.content?.[0]?.text);
        return result.structuredContent ?? JSON.parse(result.content[0].text);
    }

    async function close() {
        if (browser.exitCode === null && browser.pid) {
            if (process.platform === "win32")
                spawnSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], {
                    stdio: "ignore",
                    windowsHide: true,
                });
            else browser.kill();
        }
        await browserClosed;
        if (dirname(profile) === resolve(tmpdir()) && basename(profile).startsWith("ladybird-reconcile-"))
            await rm(profile, { recursive: true, force: true, maxRetries: 3 });
    }

    try {
        await eventually(
            async () => {
                if (spawnError) throw spawnError;
                if (browser.exitCode !== null) throw new Error("Ladybird terminó antes de iniciar la prueba.");
                try {
                    return await rpc("initialize", {
                        protocolVersion: "2024-11-05",
                        capabilities: {},
                        clientInfo: { name: "reconciliation-loopback", version: "1" },
                    });
                } catch (error) {
                    if (error instanceof TypeError) return null;
                    throw error;
                }
            },
            "MCP de Ladybird",
            { signal }
        );
        await rpc("notifications/initialized", {}, true);
        const tab = await eventually(
            async () => {
                const { tabs } = await tool("list_tabs");
                return tabs.find(tab => tab.url === url);
            },
            "pestaña de prueba",
            { signal }
        );
        const tab_id = tab.tab_id ?? tab.id;
        return {
            tool,
            tab_id,
            close,
            evaluate: async script => (await tool("eval_js", { tab_id, script })).value,
            page: (name, args = {}) => tool("call_page_tool", { tab_id, name, arguments: args }),
            artifactBus: { url: endpoint, token, sessionId },
            getArtifact: id =>
                fetch(endpoint + "/mcp/artifacts/" + encodeURIComponent(id), {
                    headers: auth(),
                    signal,
                    redirect: "error",
                }),
        };
    } catch (error) {
        await close();
        throw new Error("No se pudo iniciar el navegador de prueba: " + error.message, { cause: error });
    }
}
