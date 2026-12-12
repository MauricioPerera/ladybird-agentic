"use strict";

const byId = id => document.getElementById(id);
const labels = {
    matched: "Coincide",
    mismatch: "Importe distinto",
    missing_payment: "Sin pago",
    unmatched_payment: "Pago sin pedido",
    duplicate: "Folio duplicado",
};
const number = new Intl.NumberFormat("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const phases = {
    downloading: "Descargando los CSV en Ladybird…",
    waiting_for_downloads: "Esperando a que terminen los dos CSV en Ladybird…",
    reconciling: "Comparando en Unkernel…",
    opening_preview: "Abriendo el informe publicado…",
};
let report;

function term(list, label, value) {
    const title = document.createElement("dt");
    const description = document.createElement("dd");
    title.textContent = label;
    description.textContent = value;
    list.append(title, description);
}

function renderRows() {
    const rows = byId("differences").checked ? report.rows.filter(row => row.status !== "matched") : report.rows;
    const body = byId("rows");
    body.replaceChildren();
    const format = (cents, count) => (count > 1 ? `${count} filas` : cents === null ? "—" : number.format(cents / 100));
    for (const row of rows) {
        const tr = document.createElement("tr");
        tr.dataset.status = row.status;
        for (const value of [
            row.folio,
            format(row.order_cents, row.order_count),
            format(row.payment_cents, row.payment_count),
            labels[row.status],
        ]) {
            const cell = document.createElement("td");
            cell.textContent = value;
            tr.append(cell);
        }
        body.append(tr);
    }
    byId("empty").hidden = rows.length > 0;
}

function renderResult(job) {
    report = job.report;
    const metrics = byId("metrics");
    metrics.replaceChildren();
    for (const [label, count] of [
        ["Coinciden", report.counts.matched],
        ["Importes distintos", report.counts.mismatch],
        ["Sin contraparte", report.counts.missing_payment + report.counts.unmatched_payment],
        ["Folios duplicados", report.counts.duplicate],
    ]) {
        const metric = document.createElement("div");
        term(metric, label, count);
        metrics.append(metric);
    }
    const lineage = byId("lineage");
    lineage.replaceChildren();
    term(lineage, "Ejecución de Unkernel", report.run_id);
    for (const input of report.inputs)
        term(
            lineage,
            input.role === "orders" ? "Pedidos" : "Pagos",
            [input.name, input.artifact_id, input.sha256].filter(Boolean).join(" · ")
        );
    if (report.report_artifact_id) term(lineage, "Informe publicado en Ladybird", report.report_artifact_id);
    if (report.preview?.status === "opened") term(lineage, "Pestaña de vista previa", report.preview.tab_id);
    term(lineage, "SHA-256 del resultado del invitado", report.result_sha256);
    byId("download").href = `api/runs/${job.id}/report`;
    byId("result").hidden = false;
    renderRows();
}

async function api(path, options) {
    const response = await fetch(path, options);
    const body = await response.json();
    if (!response.ok) throw Object.assign(new Error(body.error), { status: response.status });
    return body;
}

async function csv(id) {
    const file = byId(id).files[0];
    if (!file || file.size === 0 || file.size > 65536) throw new Error("Selecciona dos CSV de hasta 64 KiB cada uno.");
    try {
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
        return { name: file.name, text };
    } catch {
        throw new Error("Los dos archivos deben estar codificados en UTF-8.");
    }
}

function showError(error) {
    byId("error").textContent = error.message || "La conciliación falló.";
    byId("error").hidden = false;
    byId("status").textContent = "Revisa los archivos y vuelve a intentarlo.";
}

async function watch(id) {
    try {
        for (;;) {
            const job = await api(`api/runs/${id}`);
            if (job.status === "complete") {
                renderResult(job);
                byId("status").textContent =
                    job.report.preview?.status === "opened"
                        ? "Informe publicado y abierto en Ladybird."
                        : job.report.preview?.status === "failed"
                          ? "Informe publicado. Ladybird no pudo abrir la vista previa."
                          : "Informe listo.";
                return;
            }
            if (job.status === "failed") throw new Error(job.error);
            byId("status").textContent = phases[job.phase] || "Conciliación en curso…";
            await new Promise(resolve => setTimeout(resolve, 300));
        }
    } catch (error) {
        showError(error);
    } finally {
        byId("start").disabled = false;
    }
}

async function startRun(source) {
    if (byId("start").disabled) throw Object.assign(new Error("Ya hay una conciliación en curso."), { status: 409 });
    byId("start").disabled = true;
    byId("error").hidden = true;
    byId("status").textContent = "Preparando los archivos…";
    try {
        if (!source) {
            const [orders, payments] = await Promise.all([csv("orders"), csv("payments")]);
            source = { orders, payments };
        }
        const job = await api("api/runs", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(source),
        });
        byId("result").hidden = true;
        byId("status").textContent = phases[job.phase];
        void watch(job.id);
        return job;
    } catch (error) {
        showError(error);
        byId("start").disabled = false;
        throw error;
    }
}

byId("inputs").addEventListener("submit", event => {
    event.preventDefault();
    startRun().catch(() => {});
});
byId("differences").addEventListener("change", renderRows);

let registering = false;
async function registerTools() {
    const context = document.modelContext || navigator.modelContext;
    if (!context?.registerTool || registering) return;
    registering = true;
    window.removeEventListener("ladybird:webmcp-ready", registerTools);
    const controller = new AbortController();
    window.addEventListener("pagehide", () => controller.abort(), { once: true });
    const { artifact_bus } = await api("api/capabilities").catch(() => ({}));
    context.registerTool(
        {
            name: "start_reconciliation",
            description: artifact_bus
                ? "Concilia CSV capturados de las descargas de Ladybird y publica el informe en su bus de artefactos. También admite los dos archivos seleccionados en la mesa."
                : "Inicia una conciliación cuando la persona ya seleccionó los archivos de pedidos y pagos en la mesa.",
            inputSchema: {
                type: "object",
                properties: artifact_bus
                    ? {
                          orders_artifact_id: {
                              type: "string",
                              description: "ID del artefacto de descarga con los pedidos.",
                          },
                          payments_artifact_id: {
                              type: "string",
                              description: "ID del artefacto de descarga con los pagos.",
                          },
                      }
                    : {},
                additionalProperties: false,
            },
            execute: async ({ orders_artifact_id, payments_artifact_id } = {}) => {
                const fromBus = orders_artifact_id !== undefined || payments_artifact_id !== undefined;
                if (fromBus && (!artifact_bus || !orders_artifact_id || !payments_artifact_id))
                    return {
                        error: "Indica los artefactos de pedidos y pagos del bus configurado.",
                        code: "MISSING_ARTIFACTS",
                        retryable: false,
                    };
                if (!fromBus && (!byId("orders").files.length || !byId("payments").files.length))
                    return {
                        error: "Selecciona primero los dos CSV en la mesa.",
                        code: "MISSING_INPUTS",
                        retryable: false,
                    };
                try {
                    return await startRun(
                        fromBus
                            ? {
                                  orders: { artifact_id: orders_artifact_id },
                                  payments: { artifact_id: payments_artifact_id },
                              }
                            : undefined
                    );
                } catch (error) {
                    return { error: error.message, code: "START_FAILED", retryable: error.status === 409 };
                }
            },
        },
        { signal: controller.signal }
    );
    if (artifact_bus) {
        async function startDownloadRun(source) {
            try {
                return await startRun(source);
            } catch (error) {
                return { error: error.message, code: "START_FAILED", retryable: error.status === 409 };
            }
        }

        context.registerTool(
            {
                name: "download_and_reconcile",
                description:
                    "Descarga dos CSV desde los enlaces de una pestaña abierta, concilia pedidos y pagos y abre el informe publicado en Ladybird. Úsala cuando ya identifiques ambos enlaces.",
                inputSchema: {
                    type: "object",
                    required: ["tab_id", "orders_href", "orders_filename", "payments_href", "payments_filename"],
                    properties: {
                        tab_id: { type: "integer", minimum: 1, description: "ID de la pestaña de origen." },
                        orders_href: { type: "string", description: "Valor exacto del href del enlace de pedidos." },
                        orders_filename: {
                            type: "string",
                            description: "Nombre CSV esperado de la descarga de pedidos.",
                        },
                        payments_href: { type: "string", description: "Valor exacto del href del enlace de pagos." },
                        payments_filename: {
                            type: "string",
                            description: "Nombre CSV esperado de la descarga de pagos.",
                        },
                    },
                    additionalProperties: false,
                },
                execute: plan => startDownloadRun({ download_plan: plan }),
            },
            { signal: controller.signal }
        );
        context.registerTool(
            {
                name: "watch_downloads_and_reconcile",
                description:
                    "Espera a que terminen dos descargas identificadas en la pestaña de origen. Luego concilia los CSV y abre el informe en Ladybird. Obtén los IDs con list_downloads.",
                inputSchema: {
                    type: "object",
                    required: ["tab_id", "orders_download_id", "payments_download_id"],
                    properties: {
                        tab_id: { type: "integer", minimum: 1, description: "ID de la pestaña de origen." },
                        orders_download_id: {
                            type: "integer",
                            minimum: 1,
                            description: "ID de la descarga CSV de pedidos.",
                        },
                        payments_download_id: {
                            type: "integer",
                            minimum: 1,
                            description: "ID de la descarga CSV de pagos.",
                        },
                    },
                    additionalProperties: false,
                },
                execute: watch => startDownloadRun({ download_watch: watch }),
            },
            { signal: controller.signal }
        );
    }
    context.registerTool(
        {
            name: "get_reconciliation_status",
            description: "Consulta el progreso o los totales de una conciliación iniciada desde la mesa.",
            annotations: { readOnlyHint: true },
            inputSchema: {
                type: "object",
                required: ["id"],
                additionalProperties: false,
                properties: {
                    id: { type: "string", description: "Identificador devuelto al iniciar la conciliación." },
                },
            },
            execute: async ({ id }) => {
                if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id))
                    return { error: "Usa el identificador de la conciliación.", code: "INVALID_ID", retryable: false };
                try {
                    const job = await api(`api/runs/${id}`);
                    if (job.status === "failed")
                        return {
                            id,
                            status: "failed",
                            error: "Revisa los archivos en la mesa.",
                            code: "RUN_FAILED",
                            retryable: false,
                        };
                    return job.status === "complete"
                        ? {
                              id,
                              status: job.status,
                              run_id: job.report.run_id,
                              counts: job.report.counts,
                              report_path: `api/runs/${id}/report`,
                              ...(job.report.report_artifact_id
                                  ? { report_artifact_id: job.report.report_artifact_id }
                                  : {}),
                              ...(job.report.preview ? { preview: job.report.preview } : {}),
                          }
                        : { id, status: job.status, phase: job.phase };
                } catch (error) {
                    return { error: error.message, code: "STATUS_UNAVAILABLE", retryable: error.status !== 404 };
                }
            },
        },
        { signal: controller.signal }
    );
}

window.addEventListener("ladybird:webmcp-ready", registerTools);
registerTools();
