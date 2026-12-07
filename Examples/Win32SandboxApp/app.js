import { parsePeOrNe, parsePngHeader, sha256Hex } from "./pe-parser.js";

const RUNS_INDEX_KEY = "win32_runs_index";
const RUN_KEY_PREFIX = "win32_run:";
const MAX_SAVED_RUNS = 30;
const MAX_LOG_CHARS = 32_768;

const memoryKv = new Map();
let currentPreview = null;
let selectedRunId = null;

function escapeHtml(text) {
    return String(text ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function clipText(value, maxChars = MAX_LOG_CHARS) {
    if (value === undefined || value === null) return "";
    const str = String(value);
    return str.length <= maxChars ? str : `${str.slice(0, maxChars)}\n... [truncated]`;
}

function getKvBackend() {
    if (window.ladybirdApp && window.ladybirdApp.kv) {
        return {
            persistent: true,
            async get(key) {
                const res = await window.ladybirdApp.kv.get(key);
                return res && res.found ? res.value : null;
            },
            async set(key, value) {
                return window.ladybirdApp.kv.set(key, value);
            },
            async del(key) {
                return window.ladybirdApp.kv.delete(key);
            },
        };
    }
    return {
        persistent: false,
        async get(key) {
            return memoryKv.has(key) ? memoryKv.get(key) : null;
        },
        async set(key, value) {
            memoryKv.set(key, value);
        },
        async del(key) {
            memoryKv.delete(key);
        },
    };
}

function updateIsolationBadges() {
    const netPolicy = window.ladybirdApp?.info?.permissions?.network || "unknown";
    const netBadge = document.getElementById("badge-network");
    netBadge.textContent = `network: ${netPolicy}`;
    netBadge.classList.toggle("ok", netPolicy === "offline");

    const coiBadge = document.getElementById("badge-coi");
    const coi = Boolean(window.crossOriginIsolated);
    coiBadge.textContent = `crossOriginIsolated: ${coi}`;
    coiBadge.classList.toggle("ok", coi);

    const sabBadge = document.getElementById("badge-sab");
    const sab = typeof SharedArrayBuffer === "function";
    sabBadge.textContent = `SharedArrayBuffer: ${sab}`;
    sabBadge.classList.toggle("ok", sab);
}

function updateTaintBadge(tainted) {
    const badge = document.getElementById("badge-taint");
    if (tainted) {
        badge.textContent = "SENSITIVE TAINTED";
        badge.className = "badge tainted";
    } else {
        badge.textContent = "PROVENANCE: CLEAN";
        badge.className = "badge clean";
    }
}

async function readArtifactHandleBytes(handleObj, label) {
    if (!handleObj || typeof handleObj !== "object" || !handleObj.artifact_id) {
        throw new Error(`Parameter '${label}' must be a valid $artifact_handle:<id> object`);
    }
    if (!window.ladybirdApp?.artifacts?.readBytes) {
        throw new Error("window.ladybirdApp.artifacts bridge is unavailable");
    }
    const buf = await window.ladybirdApp.artifacts.readBytes(String(handleObj.artifact_id));
    return {
        artifactId: String(handleObj.artifact_id),
        bytes: new Uint8Array(buf),
    };
}

function displayPngBytes(runId, bytes, caption) {
    const img = document.getElementById("preview-img");
    const empty = document.getElementById("preview-empty");
    const meta = document.getElementById("preview-meta");

    const blob = new Blob([bytes], { type: "image/png" });
    const preview = { runId, url: URL.createObjectURL(blob) };
    currentPreview = preview;

    meta.textContent = caption;
    empty.style.display = "none";

    return new Promise(resolve => {
        let settled = false;
        const finish = async loaded => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (currentPreview !== preview) {
                resolve(false);
                return;
            }
            if (!loaded) {
                clearPreview("Could not display the PNG screenshot.");
                resolve(false);
                return;
            }
            img.classList.add("visible");
            if (typeof img.decode === "function") {
                try {
                    await img.decode();
                } catch {
                    // Ignore decode fallback errors once loaded.
                }
            }
            resolve(currentPreview === preview);
        };

        img.onload = () => {
            void finish(true);
        };
        img.onerror = () => {
            void finish(false);
        };
        const timer = setTimeout(() => {
            void finish(true);
        }, 1500);
        img.src = preview.url;
    });
}

function clearPreview(message = "No PNG artifact attached.") {
    const img = document.getElementById("preview-img");
    const empty = document.getElementById("preview-empty");
    const meta = document.getElementById("preview-meta");
    if (currentPreview) {
        URL.revokeObjectURL(currentPreview.url);
        currentPreview = null;
    }
    img.onload = null;
    img.onerror = null;
    img.removeAttribute("src");
    img.classList.remove("visible");
    empty.style.display = "block";
    meta.textContent = message;
}

function renderPeSummary(pe, sha256 = null, artifactId = null) {
    const box = document.getElementById("pe-summary");
    const tbody = document.getElementById("sections-body");

    if (!pe) {
        box.className = "empty-state";
        box.innerHTML =
            "Call <code>inspect_pe_artifact</code> or <code>record_win32_run</code> with <code>$artifact_handle:&lt;id&gt;</code>.";
        tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No sections parsed yet.</td></tr>';
        return;
    }

    const cells = [
        ["Format", pe.format],
        ["Architecture", pe.architecture || "N/A"],
        ["Subsystem", pe.subsystem || "N/A"],
        ["Entry RVA", pe.entryPointRva || "N/A"],
        ["Byte Length", String(pe.byte_length)],
        ["Sections", String(pe.numberOfSections ?? pe.sections?.length ?? 0)],
        ["Timestamp", pe.timeDateStamp || "N/A"],
        ["SHA-256", sha256 ? `${sha256.slice(0, 16)}...` : "N/A"],
    ];
    if (artifactId) {
        cells.push(["Artifact ID", artifactId]);
    }

    box.className = "";
    box.innerHTML = `<div class="kv-grid">${cells
        .map(
            ([k, v]) =>
                `<div class="kv-cell"><div class="kv-label">${escapeHtml(k)}</div><div class="kv-val">${escapeHtml(v)}</div></div>`
        )
        .join("")}</div>`;

    if (Array.isArray(pe.warnings) && pe.warnings.length > 0) {
        const warningsHtml = pe.warnings.map(w => `<div class="warning-pill">${escapeHtml(w)}</div>`).join("");
        box.insertAdjacentHTML("beforeend", `<div class="warnings-box">${warningsHtml}</div>`);
    }

    if (!Array.isArray(pe.sections) || pe.sections.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No PE sections present.</td></tr>';
        return;
    }

    tbody.innerHTML = pe.sections
        .map(sec => {
            const pct = Math.max(0, Math.min(100, Math.round((sec.entropy / 8) * 100)));
            const highClass = sec.entropy >= 7.2 ? " high" : "";
            const rowClass = sec.rwx ? ' class="rwx-row"' : "";
            const rwxTag = sec.rwx ? " [RWX]" : "";
            return `<tr${rowClass}>
        <td>${escapeHtml(sec.name)}${rwxTag}</td>
        <td>${escapeHtml(sec.virtual_address)}</td>
        <td>${escapeHtml(String(sec.virtual_size))}</td>
        <td>${escapeHtml(String(sec.raw_size))}</td>
        <td>${escapeHtml(sec.characteristics)}</td>
        <td><span class="entropy-bar"><span class="entropy-fill${highClass}" style="width:${pct}%"></span></span>${escapeHtml(String(sec.entropy))}</td>
      </tr>`;
        })
        .join("");
}

function renderRunOutput(run) {
    const meta = document.getElementById("run-meta");
    const consoleEl = document.getElementById("run-stdout");
    if (!run) {
        meta.textContent = "No sandbox execution log loaded.";
        consoleEl.textContent = "(waiting for run output)";
        return;
    }
    const outList =
        Array.isArray(run.out_files) && run.out_files.length > 0
            ? run.out_files.map(f => f.path || f).join(", ")
            : "none";
    meta.textContent = `Run: ${run.run_title} | exit_code=${run.exit_code ?? "?"} | elapsed=${run.elapsed_ms ?? "?"} ms | tainted=${Boolean(run.sensitive_tainted)} | out_files=[${outList}]`;

    const combined = [];
    if (run.stdout_log) combined.push(run.stdout_log);
    if (run.stderr_log) combined.push(`[stderr]\n${run.stderr_log}`);
    consoleEl.textContent = combined.length > 0 ? combined.join("\n\n") : "(no stdout/stderr output)";
}

function selectRun(run) {
    if (currentPreview?.runId !== run.run_id) {
        const shot = run.screenshot;
        if (shot) {
            const summary = `${shot.width}x${shot.height} PNG (${shot.byte_length} bytes) | sha256=${shot.sha256?.slice(0, 16) || "?"}...`;
            clearPreview(`${summary} (re-run record_win32_run to stream frame bytes)`);
        } else {
            clearPreview("No PNG screenshot attached to this triage record.");
        }
    }
    selectedRunId = run.run_id;
    updateTaintBadge(Boolean(run.sensitive_tainted));
    renderPeSummary(run.pe_summary || null, run.pe_sha256 || null, run.pe_artifact_id || null);
    renderRunOutput(run);
}

async function loadAllRuns() {
    const kv = getKvBackend();
    const rawIdx = await kv.get(RUNS_INDEX_KEY);
    const ids = Array.isArray(rawIdx) ? rawIdx : [];
    const runs = [];
    for (const id of ids) {
        const rec = await kv.get(`${RUN_KEY_PREFIX}${id}`);
        if (rec && typeof rec === "object") {
            runs.push(rec);
        }
    }
    return runs;
}

function renderRunsList(runs) {
    const list = document.getElementById("runs-list");
    if (!Array.isArray(runs) || runs.length === 0) {
        list.innerHTML = '<div class="empty-state">No triage runs recorded yet.</div>';
        return;
    }

    list.innerHTML = "";
    for (const run of runs) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `run-item${run.run_id === selectedRunId ? " active" : ""}`;
        const formatLabel = run.pe_summary?.format || "No PE";
        const taintLabel = run.sensitive_tainted ? "TAINTED" : "CLEAN";
        btn.innerHTML = `
      <div class="run-item-title">
        <span>${escapeHtml(run.run_title)}</span>
        <span>${escapeHtml(taintLabel)}</span>
      </div>
      <div class="run-item-sub">${escapeHtml(formatLabel)} | exit=${escapeHtml(String(run.exit_code ?? "?"))} | ${escapeHtml(run.recorded_at)}</div>
    `;
        btn.addEventListener("click", () => {
            selectRun(run);
            renderRunsList(runs);
        });
        list.appendChild(btn);
    }
}

async function clearAllRuns() {
    const kv = getKvBackend();
    const rawIdx = await kv.get(RUNS_INDEX_KEY);
    const ids = Array.isArray(rawIdx) ? rawIdx : [];
    for (const id of ids) {
        await kv.del(`${RUN_KEY_PREFIX}${id}`);
    }
    await kv.del(RUNS_INDEX_KEY);
    selectedRunId = null;
    updateTaintBadge(false);
    clearPreview();
    renderPeSummary(null);
    renderRunOutput(null);
    renderRunsList([]);
    return ids.length;
}

function registerWebMcpTools() {
    const ctx = navigator.modelContext || document.modelContext;
    if (!ctx || typeof ctx.registerTool !== "function") {
        return;
    }
    window.removeEventListener("ladybird:webmcp-ready", registerWebMcpTools);

    ctx.registerTool({
        name: "get_win32_inspector_status",
        description: "Return offline App Mode isolation flags, KV triage run count, and granted artifact handles.",
        annotations: { readOnlyHint: true },
        inputSchema: { type: "object", properties: {} },
        execute: async () => {
            let granted = [];
            let listError = null;
            if (window.ladybirdApp?.artifacts?.list) {
                try {
                    const listed = await window.ladybirdApp.artifacts.list();
                    granted = Array.isArray(listed?.artifacts) ? listed.artifacts : [];
                } catch (err) {
                    listError = String(err?.message || err);
                }
            }
            const runs = await loadAllRuns();
            return {
                ok: true,
                crossOriginIsolated: Boolean(window.crossOriginIsolated),
                sharedArrayBuffer: typeof SharedArrayBuffer === "function",
                networkPolicy: window.ladybirdApp?.info?.permissions?.network || "unknown",
                savedRunCount: runs.length,
                grantedArtifacts: granted,
                artifactListError: listError,
            };
        },
    });

    ctx.registerTool({
        name: "inspect_pe_artifact",
        description:
            "Inspect a Win32/Win16 PE or NE binary via zero-copy $artifact_handle:<id> inside offline App Mode.",
        annotations: { readOnlyHint: true },
        inputSchema: {
            type: "object",
            required: ["pe_handle"],
            properties: {
                pe_handle: {
                    type: "object",
                    description: "Expanded artifact handle resolved via $artifact_handle:<id>.",
                },
            },
        },
        execute: async args => {
            const { artifactId, bytes } = await readArtifactHandleBytes(args?.pe_handle, "pe_handle");
            const [pe, sha256] = [parsePeOrNe(bytes), await sha256Hex(bytes)];
            renderPeSummary(pe, sha256, artifactId);
            return {
                ok: true,
                artifact_id: artifactId,
                sha256,
                pe,
            };
        },
    });

    ctx.registerTool({
        name: "record_win32_run",
        description:
            "Ingest optional PE binary ($artifact_handle:<id>), rendered Win32 PNG screenshot ($artifact_handle:<id>), execution logs, and taint status; render in UI and save triage summary to AppStore.db.",
        inputSchema: {
            type: "object",
            required: ["run_title"],
            properties: {
                run_title: { type: "string", description: "Short human label for the Win32 run." },
                pe_handle: {
                    type: "object",
                    description: "Optional PE/NE binary handle resolved via $artifact_handle:<id>.",
                },
                screenshot_handle: {
                    type: "object",
                    description: "Optional rendered Win32 PNG screenshot handle resolved via $artifact_handle:<id>.",
                },
                stdout_log: { type: "string", description: "Optional Win32Sandbox stdout log." },
                stderr_log: { type: "string", description: "Optional Win32Sandbox stderr log." },
                exit_code: { type: "integer", description: "Sandbox exit code." },
                elapsed_ms: { type: "integer", description: "Execution duration in milliseconds." },
                sensitive_tainted: {
                    type: "boolean",
                    description: "Sticky taint provenance flag propagated from sandbox.",
                },
                out_files: {
                    type: "array",
                    description: "Optional list of guest C:\\out file paths or metadata objects.",
                    items: {},
                },
            },
        },
        execute: async args => {
            const runTitle = String(args?.run_title || "").trim();
            if (!runTitle) {
                throw new Error("Parameter 'run_title' must be a non-empty string");
            }

            let peSummary = null;
            let peSha256 = null;
            let peArtifactId = null;
            if (args?.pe_handle !== undefined && args?.pe_handle !== null) {
                const peData = await readArtifactHandleBytes(args.pe_handle, "pe_handle");
                peArtifactId = peData.artifactId;
                peSummary = parsePeOrNe(peData.bytes);
                peSha256 = await sha256Hex(peData.bytes);
            }

            let screenshotInfo = null;
            let screenshotBytes = null;
            if (args?.screenshot_handle !== undefined && args?.screenshot_handle !== null) {
                const pngData = await readArtifactHandleBytes(args.screenshot_handle, "screenshot_handle");
                const pngMeta = parsePngHeader(pngData.bytes);
                if (!pngMeta.valid) {
                    throw new Error(`Artifact '${pngData.artifactId}' is not a valid PNG image`);
                }
                const pngSha256 = await sha256Hex(pngData.bytes);
                screenshotInfo = {
                    artifact_id: pngData.artifactId,
                    ...pngMeta,
                    sha256: pngSha256,
                };
                screenshotBytes = pngData.bytes;
            }

            const sensitiveTainted = Boolean(args?.sensitive_tainted);
            const runId = `run_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
            const record = {
                run_id: runId,
                run_title: runTitle,
                recorded_at: new Date().toISOString(),
                exit_code: Number.isInteger(args?.exit_code) ? args.exit_code : null,
                elapsed_ms: Number.isInteger(args?.elapsed_ms) ? args.elapsed_ms : null,
                sensitive_tainted: sensitiveTainted,
                pe_artifact_id: peArtifactId,
                pe_sha256: peSha256,
                pe_summary: peSummary,
                screenshot: screenshotInfo,
                out_files: Array.isArray(args?.out_files) ? args.out_files.slice(0, 32) : [],
                stdout_log: clipText(args?.stdout_log),
                stderr_log: clipText(args?.stderr_log),
            };

            const kv = getKvBackend();
            const existingRaw = await kv.get(RUNS_INDEX_KEY);
            const existingIds = Array.isArray(existingRaw) ? existingRaw : [];
            const nextIds = [runId, ...existingIds].slice(0, MAX_SAVED_RUNS);
            const evictedIds = existingIds.slice(MAX_SAVED_RUNS - 1);
            for (const oldId of evictedIds) {
                await kv.del(`${RUN_KEY_PREFIX}${oldId}`);
            }
            await kv.set(`${RUN_KEY_PREFIX}${runId}`, record);
            await kv.set(RUNS_INDEX_KEY, nextIds);

            const allRuns = await loadAllRuns();
            selectRun(record);
            renderRunsList(allRuns);
            if (screenshotInfo) {
                const { width, height, byte_length, artifact_id, sha256 } = screenshotInfo;
                await displayPngBytes(
                    runId,
                    screenshotBytes,
                    `PNG ${width}x${height} (${byte_length} bytes) | artifact=${artifact_id} | sha256=${sha256.slice(0, 16)}...`
                );
            }

            return {
                ok: true,
                run_id: runId,
                run_title: runTitle,
                sensitive_tainted: sensitiveTainted,
                pe_summary: peSummary ? { ...peSummary, sha256: peSha256 } : null,
                screenshot: screenshotInfo,
                saved_to_kv: kv.persistent,
            };
        },
    });

    ctx.registerTool({
        name: "list_triage_runs",
        description: "List saved Win32 triage runs stored in AppStore.db.",
        annotations: { readOnlyHint: true },
        inputSchema: { type: "object", properties: {} },
        execute: async () => {
            const runs = await loadAllRuns();
            return {
                ok: true,
                count: runs.length,
                runs: runs.map(r => ({
                    run_id: r.run_id,
                    run_title: r.run_title,
                    recorded_at: r.recorded_at,
                    exit_code: r.exit_code,
                    elapsed_ms: r.elapsed_ms,
                    sensitive_tainted: r.sensitive_tainted,
                    pe_format: r.pe_summary?.format || null,
                    pe_sha256: r.pe_sha256 || null,
                    screenshot: r.screenshot || null,
                })),
            };
        },
    });

    ctx.registerTool({
        name: "clear_triage_runs",
        description: "Clear all saved Win32 triage runs from AppStore.db and reset the inspector UI.",
        inputSchema: { type: "object", properties: {} },
        execute: async () => {
            const cleared = await clearAllRuns();
            return { ok: true, cleared };
        },
    });
}

document.getElementById("btn-zoom").addEventListener("click", () => {
    document.getElementById("preview-stage").classList.toggle("native-zoom");
});

document.getElementById("btn-clear").addEventListener("click", () => {
    void clearAllRuns();
});

updateIsolationBadges();
window.addEventListener("ladybird:webmcp-ready", registerWebMcpTools);
registerWebMcpTools();

void (async () => {
    const runs = await loadAllRuns();
    if (runs.length > 0) {
        selectRun(runs[0]);
    }
    renderRunsList(runs);
})();
