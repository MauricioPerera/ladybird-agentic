import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startServer } from "../server.mjs";
import { eventually, startBrowser } from "./browser.mjs";

const binary = process.argv[2];
if (!binary) throw new Error("Uso: node tests/e2e.mjs <Ladybird> [directorio de resultados]");
const sha = data => createHash("sha256").update(data).digest("hex");
const fixtures = await Promise.all(
    ["pedidos.csv", "pagos.csv"].map(async name => ({
        name,
        text: await readFile(new URL("fixtures/" + name, import.meta.url), "utf8"),
    }))
);
const counts = { matched: 1, mismatch: 1, missing_payment: 1, unmatched_payment: 1, duplicate: 1 };

const { server, url } = await startServer();
let browser;

try {
    assert.equal(server.address().address, "127.0.0.1");
    assert.equal((await fetch(new URL("/", url))).status, 404);
    const foreign = await fetch(new URL("api/runs", url), {
        method: "POST",
        headers: { Origin: "https://example.invalid", "Content-Type": "application/json" },
        body: "{}",
    });
    assert.equal(foreign.status, 403);
    browser = await startBrowser(binary, url, { app: true });
    const { tab_id, tool, page, evaluate: evaluation } = browser;
    await eventually(async () => {
        const result = await tool("list_page_tools", { tab_id });
        const names = result.tools.map(tool => tool.name);
        return names.includes("start_reconciliation") && names.includes("get_reconciliation_status");
    }, "herramientas de la mesa");

    const missing = await page("start_reconciliation");
    assert.equal(missing.result?.code ?? missing.code, "MISSING_INPUTS");
    await evaluation(`for (const [id, item] of Object.entries(${JSON.stringify({
        orders: fixtures[0],
        payments: fixtures[1],
    })})) {
        const transfer = new DataTransfer();
        transfer.items.add(new File([item.text], item.name, { type: "text/csv" }));
        document.getElementById(id).files = transfer.files;
    }
    document.getElementById("start").click();
    return true;`);

    const inspect = () =>
        evaluation(`
        const section = document.getElementById("result");
        const error = document.getElementById("error");
        if (!error.hidden) return {error: error.textContent};
        if (section.hidden) return null;
        return {url: document.getElementById("download").getAttribute("href"),
            lineage: document.getElementById("lineage").textContent,
            rows: document.querySelectorAll("#rows tr").length};`);
    const firstView = await eventually(inspect, "informe generado mediante el formulario");
    assert.equal(firstView.error, undefined);
    assert.equal(firstView.rows, 5);
    const firstUrl = new URL(firstView.url, url);
    assert.equal(firstUrl.origin, new URL(url).origin);
    const downloaded = await fetch(firstUrl);
    assert.match(downloaded.headers.get("content-disposition"), /attachment/);
    const first = await downloaded.json();
    assert.equal(first.runtime, "unkernel");
    assert.deepEqual(first.counts, counts);
    assert.deepEqual(
        first.inputs.map(({ name, sha256 }) => [name, sha256]),
        fixtures.map(({ name, text }) => [name, sha(text)])
    );
    assert.ok(firstView.lineage.includes(first.run_id));
    for (const input of first.inputs)
        assert.ok(firstView.lineage.includes(input.name) && firstView.lineage.includes(input.sha256));
    assert.deepEqual(
        await evaluation(`
        return Array.from(document.querySelectorAll('#rows tr[data-status="mismatch"] td'), cell => cell.textContent);
    `),
        ["P-002", "80.20", "78.00", "Importe distinto"]
    );
    assert.equal(
        await evaluation(`
        document.getElementById("differences").click();
        return document.querySelectorAll("#rows tr").length;`),
        4
    );
    assert.deepEqual(
        first.rows.find(row => row.folio === "P-002"),
        { folio: "P-002", order_cents: 8020, payment_cents: 7800, order_count: 1, payment_count: 1, status: "mismatch" }
    );

    const reply = await page("start_reconciliation");
    const started = reply.result ?? reply;
    assert.equal(started.status, "running");
    const second = await eventually(async () => {
        const reply = await page("get_reconciliation_status", { id: started.id });
        const status = reply.result ?? reply;
        assert.notEqual(status.status, "failed");
        return status.status === "complete" ? status : null;
    }, "segunda ejecución iniciada desde WebMCP");
    assert.equal(second.report_path, `api/runs/${started.id}/report`);
    const secondReport = await (await fetch(new URL(second.report_path, url))).json();
    assert.equal(secondReport.run_id, second.run_id);
    assert.notEqual(second.run_id, first.run_id);
    assert.deepEqual(secondReport.rows, first.rows);
    assert.deepEqual(secondReport.inputs, first.inputs);
    assert.equal(secondReport.result_sha256, first.result_sha256);
    const results = {
        pass: true,
        app_mode: true,
        loopback: true,
        refused_foreign_origin: true,
        form_submission: true,
        webmcp_start_and_status: true,
        missing_input_handled: true,
        repeatable_report: true,
        displayed_rows: 5,
        displayed_differences: 4,
        run_ids: [first.run_id, second.run_id],
        inputs: first.inputs,
        counts,
        guest_result_sha256: first.result_sha256,
    };
    if (process.argv[3]) {
        await mkdir(process.argv[3], { recursive: true });
        for (const [name, data] of [
            ["resultados.json", results],
            ["informe.json", first],
        ]) {
            await writeFile(join(process.argv[3], name), JSON.stringify(data, null, 2) + "\n");
        }
    }
    console.log(JSON.stringify(results, null, 2));
} finally {
    try {
        await browser?.close();
    } finally {
        server.close();
    }
}
