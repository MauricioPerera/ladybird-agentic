import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { startServer } from "../server.mjs";
import { eventually, startBrowser } from "./browser.mjs";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
export const fixtureNames = ["pedidos.csv", "pagos.csv"];

export async function runArtifactBusE2E(binary, fixtureBytes, { signal, testDownloadEvents = false } = {}) {
    signal?.throwIfAborted();
    const wait = (check, label) => eventually(check, label, { signal });
    const request = url => fetch(url, { signal, redirect: "error" });
    const filenames = ["pedidos-semana.csv", "pedidos.csv"];
    const files = new Map(filenames.map((name, index) => [name, fixtureBytes[index]]));
    const requests = new Map();
    const downloadGates = new Map();
    const fixture = createServer(async (request, response) => {
        if (request.method !== "GET") {
            response.writeHead(405).end();
            return;
        }
        if (request.url === "/") {
            response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            response.end(
                "<!doctype html><meta charset=utf-8><title>Descargas de conciliación</title>" +
                    filenames
                        .map((name, index) => `<p><a id="csv-${index}" href="/${name}" download>${name}</a></p>`)
                        .join("")
            );
            return;
        }
        const name = request.url.slice(1);
        const file = files.get(name);
        if (!file) {
            response.writeHead(404).end();
            return;
        }
        requests.set(name, (requests.get(name) ?? 0) + 1);
        // The second download must still be pending when its wait sees the completed first download.
        if (name === filenames[1]) await delay(500);
        response.writeHead(200, {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="${name}"`,
            "Content-Length": file.length,
            "X-Content-Type-Options": "nosniff",
        });
        const gate = downloadGates.get(name);
        if (gate) {
            response.write(file.subarray(0, 1));
            await gate.promise;
            response.end(file.subarray(1));
        } else {
            response.end(file);
        }
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");

    let browser;
    let desk;
    let app;
    try {
        browser = await startBrowser(binary, `http://127.0.0.1:${fixture.address().port}/`, { signal });
        const inputs = [];
        for (const [index, name] of filenames.entries()) {
            await wait(() => browser.evaluate(`return Boolean(document.getElementById("csv-${index}"));`), name);
            await browser.tool("click", { tab_id: browser.tab_id, selector: "#csv-" + index });
            const downloaded = await wait(async () => {
                const { downloads } = await browser.tool("list_downloads", { status: "completed" });
                return downloads.find(file => file.filename === name);
            }, "descarga " + name);
            const download_id = downloaded.download_id ?? downloaded.id;
            const captured = await browser.tool("capture_download_artifact", { download_id });
            assert.equal(captured.filename, name);
            assert.equal(captured.kind, "download");
            assert.equal(captured.sha256, sha256(files.get(name)));
            const original = await browser.getArtifact(captured.artifact_id);
            assert.equal(original.status, 200);
            assert.deepEqual(Buffer.from(await original.arrayBuffer()), files.get(name));
            inputs.push({
                name,
                download_id,
                artifact_id: captured.artifact_id,
                sha256: captured.sha256,
                sensitive_source: original.headers.get("X-Ladybird-Artifact-Sensitive") === "true",
            });
        }
        assert.notEqual(inputs[0].artifact_id, inputs[1].artifact_id);
        for (const name of filenames) assert.ok(requests.get(name) > 0);

        desk = await startServer({ artifactBus: browser.artifactBus, signal });
        app = await startBrowser(binary, desk.url, { app: true, signal });
        await wait(async () => {
            const { tools } = await app.tool("list_page_tools", { tab_id: app.tab_id });
            return tools.some(
                tool => tool.name === "start_reconciliation" && tool.inputSchema?.properties?.orders_artifact_id
            );
        }, "herramienta WebMCP con el bus conectado");
        const incomplete = await app.page("start_reconciliation", { orders_artifact_id: inputs[0].artifact_id });
        assert.equal((incomplete.result ?? incomplete).code, "MISSING_ARTIFACTS");
        const repeated = await app.page("start_reconciliation", {
            orders_artifact_id: inputs[0].artifact_id,
            payments_artifact_id: inputs[0].artifact_id,
        });
        assert.equal((repeated.result ?? repeated).code, "START_FAILED");
        const startReply = await app.page("start_reconciliation", {
            orders_artifact_id: inputs[0].artifact_id,
            payments_artifact_id: inputs[1].artifact_id,
        });
        const started = startReply.result ?? startReply;
        assert.equal(started.status, "running", JSON.stringify(started));
        const status = await wait(async () => {
            const reply = await app.page("get_reconciliation_status", { id: started.id });
            const result = reply.result ?? reply;
            if (result.status === "failed") {
                const job = await (await request(new URL("api/runs/" + started.id, desk.url))).json();
                throw new Error(job.error);
            }
            return result.status === "complete" ? result : null;
        }, "publicación del informe");
        assert.match(status.report_artifact_id, /^art-[0-9]+$/);

        const localReport = await (await request(new URL(status.report_path, desk.url))).json();
        assert.equal(localReport.run_id, status.run_id);
        assert.deepEqual(
            localReport.inputs.map(({ artifact_id, sha256 }) => ({ artifact_id, sha256 })),
            inputs.map(({ artifact_id, sha256 }) => ({ artifact_id, sha256 }))
        );
        const published = await browser.getArtifact(status.report_artifact_id);
        assert.equal(published.status, 200);
        assert.equal(published.headers.get("X-Ladybird-Artifact-Runtime"), "unkernel");
        assert.equal(
            published.headers.get("X-Ladybird-Artifact-Sensitive"),
            String(inputs.some(input => input.sensitive_source))
        );
        const metadata = JSON.parse(Buffer.from(published.headers.get("X-Ladybird-Artifact-Lineage"), "base64"));
        assert.equal(metadata.run_id, status.run_id);
        assert.deepEqual(
            metadata.inputs.filter(source => source.artifact_id),
            inputs.map(({ artifact_id, sha256 }) => ({ artifact_id, sha256 }))
        );
        assert.deepEqual(
            metadata.inputs.filter(source => source.inline_path),
            [{ inline_path: "/mnt/artifacts/inline/reconcile.awk", sha256: localReport.program_sha256 }]
        );
        const payload = Buffer.from(await published.arrayBuffer());
        assert.equal(sha256(payload), published.headers.get("X-Ladybird-Artifact-Sha256"));
        assert.equal(sha256(payload), localReport.result_sha256);
        const report = JSON.parse(payload);
        assert.deepEqual(report, { rows: localReport.rows, counts: localReport.counts });
        assert.deepEqual(report.counts, {
            matched: 1,
            mismatch: 1,
            missing_payment: 1,
            unmatched_payment: 1,
            duplicate: 1,
        });
        const visible = await wait(
            () =>
                app.evaluate(`
            const result = document.getElementById("result");
            return !result.hidden && document.querySelectorAll("#rows tr").length === 5
                && document.getElementById("lineage").textContent.includes(${JSON.stringify(status.report_artifact_id)});
        `),
            "informe en App Mode"
        );
        assert.ok(visible);

        const plan = {
            tab_id: browser.tab_id,
            orders_href: "/" + filenames[0],
            orders_filename: filenames[0],
            payments_href: "/" + filenames[1],
            payments_filename: filenames[1],
        };
        const before = filenames.map(name => requests.get(name));
        const singleReply = await app.page("download_and_reconcile", plan);
        const single = singleReply.result ?? singleReply;
        assert.equal(single.status, "running", JSON.stringify(single));
        assert.equal(single.phase, "downloading");

        // Observe the job and the browser after the one action. No further tool starts downloads or opens the report.
        const auto = await wait(async () => {
            const job = await (await request(new URL("api/runs/" + single.id, desk.url))).json();
            if (job.status === "failed") throw new Error(job.error);
            return job.status === "complete" ? job.report : null;
        }, "acción completa de descarga, conciliación y vista previa");
        assert.deepEqual(
            filenames.map(name => requests.get(name)),
            before.map(count => count + 1)
        );
        assert.notEqual(auto.run_id, metadata.run_id);
        assert.notEqual(auto.report_artifact_id, status.report_artifact_id);
        assert.deepEqual(
            auto.inputs.map(input => input.sha256),
            inputs.map(input => input.sha256)
        );
        for (const input of auto.inputs) {
            assert.ok(Number.isSafeInteger(input.download_id));
            assert.ok(
                !inputs.some(
                    previous => previous.download_id === input.download_id || previous.artifact_id === input.artifact_id
                )
            );
        }
        assert.deepEqual(auto.counts, report.counts);
        assert.equal(auto.preview.status, "opened");

        const autoPublished = await browser.getArtifact(auto.report_artifact_id);
        assert.equal(autoPublished.status, 200);
        const autoLineage = JSON.parse(Buffer.from(autoPublished.headers.get("X-Ladybird-Artifact-Lineage"), "base64"));
        assert.equal(autoLineage.run_id, auto.run_id);
        assert.deepEqual(
            autoLineage.inputs.filter(source => source.artifact_id),
            auto.inputs.map(({ artifact_id, sha256 }) => ({ artifact_id, sha256 }))
        );
        const autoPayload = Buffer.from(await autoPublished.arrayBuffer());
        assert.equal(sha256(autoPayload), auto.result_sha256);
        assert.deepEqual(autoPayload, payload);

        const { tabs } = await browser.tool("list_tabs");
        const previewTab = tabs.find(tab => (tab.tab_id ?? tab.id) === auto.preview.tab_id);
        assert.ok(previewTab, "La acción abrió una pestaña de vista previa en Ladybird");
        const previewUrl = new URL(previewTab.url);
        assert.equal(previewUrl.hostname, "127.0.0.1");
        assert.ok(previewUrl.pathname.startsWith("/preview/"));
        const previewPage = await request(previewUrl);
        assert.equal(previewPage.status, 200);
        assert.match(previewPage.headers.get("Content-Security-Policy"), /connect-src 'none'/);
        const previewBody = await previewPage.text();
        assert.match(previewBody, /P-002/);

        let downloadEvents;
        if (testDownloadEvents) {
            const publishedReports = async () => {
                const { artifacts } = await browser.tool("list_tab_artifacts");
                return artifacts
                    .filter(artifact => artifact.sandbox_runtime === "unkernel")
                    .map(artifact => artifact.artifact_id);
            };
            const reportsBefore = await publishedReports();
            const requestsBefore = filenames.map(name => requests.get(name));
            for (const [index, name] of filenames.entries()) {
                downloadGates.set(name, Promise.withResolvers());
                await browser.tool("click", { tab_id: browser.tab_id, selector: "#csv-" + index });
            }
            const downloadIds = await wait(async () => {
                const { downloads } = await browser.tool("list_downloads", { status: "in_progress" });
                const ids = filenames.map(
                    name => downloads.find(download => new URL(download.url).pathname === "/" + name)?.download_id
                );
                return ids.every(Number.isSafeInteger) ? ids : null;
            }, "dos descargas CSV en curso");
            assert.notEqual(downloadIds[0], downloadIds[1]);
            assert.ok(downloadIds.every(id => ![...inputs, ...auto.inputs].some(input => input.download_id === id)));
            await wait(
                () => app.evaluate('return !document.getElementById("start").disabled;'),
                "mesa lista para observar descargas"
            );
            const rejected = await app.page("watch_downloads_and_reconcile", {
                tab_id: browser.tab_id,
                orders_download_id: downloadIds[0],
                payments_download_id: downloadIds[0],
            });
            assert.equal((rejected.result ?? rejected).code, "START_FAILED");
            const newReply = await app.page("watch_downloads_and_reconcile", {
                tab_id: browser.tab_id,
                orders_download_id: downloadIds[0],
                payments_download_id: downloadIds[1],
            });
            const watching = newReply.result ?? newReply;
            assert.equal(watching.phase, "waiting_for_downloads", JSON.stringify(watching));
            const jobUrl = new URL("api/runs/" + watching.id, desk.url);

            downloadGates.get(filenames[0]).resolve();
            await wait(async () => {
                const { downloads } = await browser.tool("list_downloads", { status: "completed" });
                return downloads.some(download => download.download_id === downloadIds[0]);
            }, "finalización del primer CSV");
            const waiting = await (await request(jobUrl)).json();
            assert.equal(waiting.phase, "waiting_for_downloads");
            assert.equal(waiting.status, "running");
            assert.equal((await request(jobUrl.href + "/report")).status, 404);
            assert.deepEqual(await publishedReports(), reportsBefore);

            downloadGates.get(filenames[1]).resolve();
            const observed = await wait(async () => {
                const job = await (await request(jobUrl)).json();
                if (job.status === "failed") throw new Error(job.error);
                return job.status === "complete" ? job.report : null;
            }, "informe tras los dos eventos de descarga");
            assert.equal(observed.preview.status, "opened");
            assert.deepEqual(
                observed.inputs.map(input => input.download_id),
                downloadIds
            );
            assert.deepEqual(
                observed.inputs.map(input => input.sha256),
                auto.inputs.map(input => input.sha256)
            );
            assert.deepEqual(
                filenames.map(name => requests.get(name)),
                requestsBefore.map(count => count + 1)
            );
            const eventsArtifact = await browser.getArtifact(observed.report_artifact_id);
            assert.equal(eventsArtifact.status, 200);
            assert.deepEqual(Buffer.from(await eventsArtifact.arrayBuffer()), autoPayload);
            const lineage = JSON.parse(
                Buffer.from(eventsArtifact.headers.get("X-Ladybird-Artifact-Lineage"), "base64")
            );
            assert.equal(lineage.run_id, observed.run_id);
            assert.deepEqual(
                lineage.inputs.filter(input => input.artifact_id),
                observed.inputs.map(({ artifact_id, sha256 }) => ({ artifact_id, sha256 }))
            );
            await wait(
                () => app.evaluate('return !document.getElementById("start").disabled;'),
                "mesa lista después del informe por eventos"
            );
            const replay = await app.page("watch_downloads_and_reconcile", {
                tab_id: browser.tab_id,
                orders_download_id: downloadIds[0],
                payments_download_id: downloadIds[1],
            });
            assert.equal((replay.result ?? replay).id, watching.id);
            assert.equal((replay.result ?? replay).status, "complete");
            assert.deepEqual(
                (await publishedReports()).filter(id => !reportsBefore.includes(id)),
                [observed.report_artifact_id]
            );
            downloadEvents = {
                waiting_after_first_csv: true,
                rejected_repeated_id: true,
                replay_reused_run: true,
                reports_published: 1,
                inputs: observed.inputs,
                run_id: observed.run_id,
                report_artifact_id: observed.report_artifact_id,
                preview: observed.preview,
                lineage,
            };
        }

        const results = {
            pass: true,
            app_mode: true,
            loopback: true,
            rejects_missing_or_repeated_ids: true,
            webmcp_actions: downloadEvents
                ? ["download_and_reconcile", "watch_downloads_and_reconcile"]
                : ["download_and_reconcile"],
            reused_previous_downloads: false,
            inputs: auto.inputs,
            run_id: auto.run_id,
            report_artifact_id: auto.report_artifact_id,
            report_sha256: sha256(autoPayload),
            counts: report.counts,
            published_lineage: autoLineage,
            preview: { ...auto.preview, loopback: true, checked_folio: "P-002" },
            captured_inputs_regression: visible,
            ...(downloadEvents ? { download_events: downloadEvents } : {}),
        };
        return { results, report: auto, payload: autoPayload };
    } finally {
        for (const gate of downloadGates.values()) gate.resolve();
        await Promise.allSettled([app?.close(), browser?.close()]);
        desk?.server.close();
        fixture.close();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const [, , binary, output] = process.argv;
    if (!binary) throw new Error("Uso: node tests/artifact-bus-e2e.mjs <Ladybird> [directorio de resultados]");
    const fixtureBytes = await Promise.all(
        fixtureNames.map(name => readFile(new URL("fixtures/" + name, import.meta.url)))
    );
    const { results, report, payload } = await runArtifactBusE2E(binary, fixtureBytes, { testDownloadEvents: true });
    if (output) {
        await mkdir(output, { recursive: true });
        await writeFile(join(output, "resultados.json"), JSON.stringify(results, null, 2) + "\n");
        await writeFile(join(output, "informe.json"), JSON.stringify(report, null, 2) + "\n");
        await writeFile(join(output, "artefacto-publicado.json"), payload);
    }
    console.log(JSON.stringify(results, null, 2));
}
