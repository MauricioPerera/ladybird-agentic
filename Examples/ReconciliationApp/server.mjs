import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { validateLadybirdMcpUrl } from "../../Tools/ArtifactBus/client.mjs";
import {
    captureDownloads,
    connectSourceBrowser,
    openReportPreview,
    validDownloadPlan,
    validDownloadWatch,
    waitForDownloads,
} from "./download-flow.mjs";
import { reconcile } from "./unkernel.mjs";

const maxFileBytes = 64 * 1024;
const maxRequestBytes = 8 * maxFileBytes;
const downloadWatchKey = Symbol("downloadWatchKey");
const assets = new Map(
    await Promise.all(
        [
            ["", "index.html", "text/html"],
            ["app.js", "app.js", "text/javascript"],
            ["styles.css", "styles.css", "text/css"],
        ].map(async ([route, file, type]) => [route, { type, body: await readFile(new URL(file, import.meta.url)) }])
    )
);
const headers = {
    "Cache-Control": "no-store",
    "Content-Security-Policy":
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
};

function json(response, status, value, extra = {}) {
    response.writeHead(status, { ...headers, ...extra, "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(value));
}

function readInput(value) {
    return (
        typeof value?.name === "string" &&
        /^[^\\/\x00-\x1f\x7f]{1,120}\.csv$/i.test(value.name) &&
        typeof value.text === "string" &&
        value.text.length > 0 &&
        Buffer.byteLength(value.text) <= maxFileBytes &&
        Buffer.from(value.text).toString("utf8") === value.text
    );
}

export async function startServer({ artifactBus, signal } = {}) {
    if (artifactBus) {
        artifactBus = { ...artifactBus, url: validateLadybirdMcpUrl(artifactBus.url) };
        if (!artifactBus.token?.trim())
            throw new Error("Configura LADYBIRD_MCP_TOKEN para conectar al bus de artefactos.");
    }
    const prefix = "/" + randomBytes(24).toString("hex") + "/";
    const browser = artifactBus && connectSourceBrowser(artifactBus, { signal });
    const runs = new Map();
    let active = false;
    let origin;

    async function reconcileRun(run, orders, payments, plan, watch) {
        let downloads;
        if (plan) downloads = await captureDownloads(browser, plan);
        else if (watch) downloads = await waitForDownloads(browser, watch);
        run.phase = "reconciling";
        const report = await reconcile(...(downloads ?? [orders, payments]), artifactBus, { signal });
        if (downloads) {
            for (let index = 0; index < downloads.length; index++)
                report.inputs[index].download_id = downloads[index].download_id;
            run.phase = "opening_preview";
            try {
                report.preview = await openReportPreview(browser, report.report_artifact_id);
            } catch {
                report.preview = { status: "failed" };
            }
        }
        return report;
    }

    const server = createServer(async (request, response) => {
        if (`http://${request.headers.host}` !== origin || !request.url?.startsWith(prefix)) {
            json(response, 404, { error: "Ruta no disponible." });
            return;
        }
        const route = request.url.slice(prefix.length);
        if (route === "api/capabilities" && request.method === "GET") {
            json(response, 200, { artifact_bus: Boolean(artifactBus) });
            return;
        }
        const asset = assets.get(route);
        if (asset && request.method === "GET") {
            response.writeHead(200, { ...headers, "Content-Type": asset.type + "; charset=utf-8" });
            response.end(asset.body);
            return;
        }
        if (route === "api/runs" && request.method === "POST") {
            if (request.headers.origin !== origin || request.headers["content-type"] !== "application/json") {
                json(response, 403, { error: "Se requiere una solicitud de esta misma aplicación." });
                return;
            }
            let input;
            try {
                const chunks = [];
                let size = 0;
                for await (const chunk of request) {
                    size += chunk.length;
                    if (size > maxRequestBytes) {
                        json(response, 413, { error: "Los archivos superan el tamaño permitido." });
                        return;
                    }
                    chunks.push(chunk);
                }
                input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
            } catch {
                json(response, 400, { error: "Solicitud de conciliación inválida." });
                return;
            }
            const orders = input?.orders;
            const payments = input?.payments;
            const plan = input?.download_plan;
            const watch = input?.download_watch;
            const fromBus = orders?.artifact_id !== undefined || payments?.artifact_id !== undefined;
            if (plan !== undefined || watch !== undefined) {
                if (orders !== undefined || payments !== undefined || (plan !== undefined && watch !== undefined)) {
                    json(response, 400, { error: "Elige una sola forma de indicar los dos CSV." });
                    return;
                }
                if (plan !== undefined && !validDownloadPlan(plan)) {
                    json(response, 400, { error: "Indica la pestaña y los dos enlaces con sus nombres CSV." });
                    return;
                }
                if (watch !== undefined && !validDownloadWatch(watch)) {
                    json(response, 400, {
                        error: "Indica la pestaña y dos IDs de descarga distintos para pedidos y pagos.",
                    });
                    return;
                }
                if (!browser) {
                    json(response, 503, { error: "La mesa requiere una conexión al MCP del navegador de origen." });
                    return;
                }
            } else if (fromBus) {
                const isArtifactId = id => typeof id === "string" && /^art-[0-9]{1,20}$/.test(id);
                if (
                    !isArtifactId(orders?.artifact_id) ||
                    !isArtifactId(payments?.artifact_id) ||
                    orders.artifact_id === payments.artifact_id ||
                    orders.text !== undefined ||
                    payments.text !== undefined
                ) {
                    json(response, 400, {
                        error: "Indica dos IDs distintos de artefactos de descarga para pedidos y pagos.",
                    });
                    return;
                }
                if (!artifactBus) {
                    json(response, 503, { error: "La mesa requiere una conexión al bus de artefactos de Ladybird." });
                    return;
                }
            } else if (!readInput(orders) || !readInput(payments)) {
                json(response, 400, { error: "Selecciona dos CSV UTF-8 de hasta 64 KiB cada uno." });
                return;
            }
            const watchKey = watch && `${watch.tab_id}:${watch.orders_download_id}:${watch.payments_download_id}`;
            if (watchKey) {
                const existing = [...runs.values()].find(
                    job => job[downloadWatchKey] === watchKey && job.status !== "failed"
                );
                if (existing) {
                    const { id, status, phase } = existing;
                    json(response, status === "running" ? 202 : 200, { id, status, phase });
                    return;
                }
            }
            if (active) {
                json(response, 409, { error: "Ya hay una conciliación en curso." });
                return;
            }
            active = true;
            const phase = watch ? "waiting_for_downloads" : plan ? "downloading" : "reconciling";
            const run = { id: randomUUID(), status: "running", phase };
            if (watchKey) run[downloadWatchKey] = watchKey;
            if (runs.size >= 12) runs.delete(runs.keys().next().value);
            runs.set(run.id, run);
            reconcileRun(run, orders, payments, plan, watch)
                .then(
                    report => {
                        Object.assign(run, { status: "complete", report });
                    },
                    error => {
                        Object.assign(run, { status: "failed", error: error.message });
                    }
                )
                .finally(() => {
                    active = false;
                });
            json(response, 202, run);
            return;
        }
        const match = /^api\/runs\/([a-f0-9-]{36})(\/report)?$/.exec(route);
        const run = match && runs.get(match[1]);
        if (request.method === "GET" && run) {
            if (!match[2]) {
                json(response, 200, run);
                return;
            }
            if (run.status === "complete") {
                json(response, 200, run.report, { "Content-Disposition": 'attachment; filename="conciliacion.json"' });
                return;
            }
        }
        json(response, 404, { error: "Ruta o informe no disponible." });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = "http://127.0.0.1:" + server.address().port;
    return { server, url: origin + prefix };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const binary = process.argv[2];
    if (!binary) {
        console.error("Uso: node server.mjs <ruta al ejecutable de Ladybird>");
        process.exitCode = 1;
    } else {
        const artifactBus =
            process.env.LADYBIRD_MCP_URL || process.env.LADYBIRD_MCP_TOKEN
                ? {
                      url: process.env.LADYBIRD_MCP_URL,
                      token: process.env.LADYBIRD_MCP_TOKEN,
                      sessionId: process.env.LADYBIRD_MCP_SESSION_ID,
                  }
                : undefined;
        const { server, url } = await startServer({ artifactBus });
        try {
            const browser = spawn(resolve(binary), ["--app", url, "--temporary-profile", "--mcp-webmcp-only"], {
                stdio: "ignore",
                windowsHide: true,
            });
            process.once("SIGINT", () => browser.kill());
            const [code] = await once(browser, "close");
            process.exitCode = code ?? 1;
        } finally {
            server.close();
        }
    }
}
