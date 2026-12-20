const downloadRoles = ["orders", "payments"];
const isPositiveId = id => Number.isSafeInteger(id) && id > 0;

export function validDownloadPlan(plan) {
    if (!isPositiveId(plan?.tab_id)) return false;
    return (
        downloadRoles.every(role => {
            const href = plan[role + "_href"];
            const filename = plan[role + "_filename"];
            return (
                typeof href === "string" &&
                href === href.trim() &&
                /^[^\x00-\x1f\x7f]{1,2048}$/.test(href) &&
                typeof filename === "string" &&
                filename === filename.trim() &&
                /^[^\\/\x00-\x1f\x7f]{1,120}\.csv$/i.test(filename)
            );
        }) && plan.orders_filename.toLowerCase() !== plan.payments_filename.toLowerCase()
    );
}

export function validDownloadWatch(watch) {
    return (
        isPositiveId(watch?.tab_id) &&
        isPositiveId(watch.orders_download_id) &&
        isPositiveId(watch.payments_download_id) &&
        watch.orders_download_id !== watch.payments_download_id
    );
}

export function connectSourceBrowser(connection, { signal } = {}) {
    const { url, token } = connection;
    let sequence = 0;
    let initialized;

    async function rpc(method, params, notification = false, requestSignal) {
        const id = ++sequence;
        const tool = method === "tools/call" && params.name;
        const timeoutMs = tool === "wait_for_download" ? 65000 : tool === "run_flow" ? 60000 : 20000;
        const response = await fetch(url + "/mcp", {
            method: "POST",
            redirect: "error",
            headers: {
                Authorization: "Bearer " + token,
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
                ...(connection.sessionId ? { "Mcp-Session-Id": connection.sessionId } : {}),
            },
            body: JSON.stringify({ jsonrpc: "2.0", method, params, ...(notification ? {} : { id }) }),
            signal: AbortSignal.any([signal, requestSignal, AbortSignal.timeout(timeoutMs)].filter(Boolean)),
        });
        if (!response.ok) throw new Error("El MCP de origen no aceptó la conexión. Revisa el token y la sesión.");
        connection.sessionId = response.headers.get("Mcp-Session-Id") || connection.sessionId;
        const body = await response.text();
        if (notification && !body.trim()) return;
        const event = body.split("\n").find(line => line.startsWith("data:"));
        const message = JSON.parse(event ? event.slice(5) : body);
        if (message.error || (!notification && message.id !== id))
            throw new Error("Ladybird devolvió un error al procesar la acción.");
        return message.result;
    }

    async function initialize() {
        await rpc("initialize", {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "reconciliation-app", version: "1.0" },
        });
        await rpc("notifications/initialized", {}, true);
    }

    return async (name, args = {}, requestSignal) => {
        if (!initialized) {
            initialized = connection.sessionId
                ? Promise.resolve()
                : initialize().catch(error => {
                      initialized = undefined;
                      throw error;
                  });
        }
        await initialized;
        const result = await rpc("tools/call", { name, arguments: args }, false, requestSignal);
        if (result.isError)
            throw new Error("Ladybird rechazó la acción " + name + ". Revisa la pestaña y sus permisos.");
        return result.structuredContent ?? JSON.parse(result.content[0].text);
    };
}

function matchesFilename(actual, expected) {
    if (typeof actual !== "string") return false;
    actual = actual.toLowerCase();
    expected = expected.toLowerCase();
    const stem = expected.slice(0, -4);
    return actual === expected || (actual.startsWith(stem) && /^ \([1-9]\d*\)\.csv$/.test(actual.slice(stem.length)));
}

async function sourceTab(call, tabId) {
    const { tabs } = await call("list_tabs");
    const tab = tabs.find(entry => (entry.tab_id ?? entry.id) === tabId);
    if (!tab) throw new Error("La pestaña de origen dejó de estar disponible para MCP.");
    return tab;
}

async function captureInputs(call, tabId, downloads) {
    const inputs = [];
    for (const { download_id, url } of downloads) {
        const captured = await call("capture_download_artifact", { download_id });
        if (
            captured.kind !== "download" ||
            captured.source_tab_id !== tabId ||
            captured.source_url !== url ||
            captured.download_id !== download_id ||
            !/^art-[0-9]{1,20}$/.test(captured.artifact_id)
        )
            throw new Error("El artefacto capturado no coincide con la descarga de la pestaña de origen.");
        inputs.push({ artifact_id: captured.artifact_id, download_id });
    }
    return inputs;
}

export async function waitForDownloads(call, watch) {
    const tab = await sourceTab(call, watch.tab_id);
    const page = new URL(tab.url);
    if (!["http:", "https:"].includes(page.protocol))
        throw new Error("La pestaña de origen debe tener una página HTTP o HTTPS.");

    const pending = new AbortController();
    try {
        const downloads = await Promise.all(
            downloadRoles.map(async role => {
                const download_id = watch[role + "_download_id"];
                const { download } = await call(
                    "wait_for_download",
                    {
                        download_id,
                        timeout_ms: 60000,
                        ...(tab.container_id ? { container_id: tab.container_id } : {}),
                    },
                    pending.signal
                );
                if (download?.status !== "completed" || download.download_id !== download_id)
                    throw new Error("Una de las descargas autorizadas no se completó.");
                const url = new URL(download.url);
                if (url.origin !== page.origin || url.username || url.password || !/\.csv$/i.test(download.filename))
                    throw new Error("Las descargas deben ser CSV del mismo origen de la pestaña.");
                return download;
            })
        );
        return captureInputs(call, watch.tab_id, downloads);
    } finally {
        pending.abort();
    }
}

export async function captureDownloads(call, plan) {
    const tab = await sourceTab(call, plan.tab_id);
    const page = new URL(tab.url);
    const downloads = downloadRoles.map(role => {
        const href = plan[role + "_href"];
        const target = new URL(href, page);
        if (
            !["http:", "https:"].includes(target.protocol) ||
            target.origin !== page.origin ||
            target.username ||
            target.password ||
            target.hash
        )
            throw new Error("Ambos enlaces deben apuntar a archivos del mismo origen de la pestaña.");
        const filename = plan[role + "_filename"];
        const escaped = href.replace(/[\\"]/g, value => "\\" + value);
        return { role, url: target.href, filename, selector: `a[href="${escaped}"]` };
    });
    if (downloads[0].url === downloads[1].url)
        throw new Error("Los dos enlaces deben identificar descargas distintas.");

    const completed = [];
    for (const { role, selector, url, filename } of downloads) {
        // Each wait uses its flow's start time to exclude earlier downloads with overlapping names.
        const flow = await call("run_flow", {
            tab_id: plan.tab_id,
            open_new_tab: false,
            wait: true,
            flow: {
                schema_version: 1,
                id: "reconciliation-download-" + role,
                name: "Descargar CSV de conciliación",
                default_timeout_ms: 10000,
                steps: [
                    { action: "assert_url", equals: tab.url },
                    { action: "click", locator: { kind: "css", value: selector } },
                    {
                        action: "wait_for_download",
                        filename_contains: filename.slice(0, -4),
                        save_as: role,
                        timeout_ms: 18000,
                    },
                ],
            },
        });
        if (flow.status !== "passed" || flow.tab_id !== plan.tab_id || !Number.isSafeInteger(flow.started_at_ms))
            throw new Error("El flujo de descargas de Ladybird no terminó correctamente.");
        const result = flow.outputs?.[role];
        if (
            result?.status !== "completed" ||
            result.url !== url ||
            !matchesFilename(result.filename, filename) ||
            !Number.isSafeInteger(result.download_id) ||
            result.download_id < 1 ||
            !Number.isSafeInteger(result.created_at_ms) ||
            result.created_at_ms < flow.started_at_ms
        )
            throw new Error("La descarga observada no corresponde al enlace y archivo solicitados.");
        completed.push(result);
    }
    if (completed[0].download_id === completed[1].download_id)
        throw new Error("Ladybird devolvió la misma descarga para los dos archivos.");

    return captureInputs(call, plan.tab_id, completed);
}

export async function openReportPreview(call, reportArtifactId) {
    const preview = await call("open_artifact_preview", {
        artifact_id: reportArtifactId,
        activate: true,
        wait_for_load: true,
    });
    if (
        preview.artifact_id !== reportArtifactId ||
        preview.airgapped_csp !== true ||
        !Number.isSafeInteger(preview.tab_id)
    )
        throw new Error("Ladybird no confirmó la vista previa del informe publicado.");
    return { status: "opened", tab_id: preview.tab_id };
}
