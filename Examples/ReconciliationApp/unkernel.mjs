import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { artifactSha256 } from "../../Tools/ArtifactBus/client.mjs";

const entry = fileURLToPath(new URL("../../Tools/UnkernelSandboxMCP/server.mjs", import.meta.url));
const inline = "/mnt/artifacts/inline/";
const output = "conciliacion.json";
const program = await readFile(new URL("reconcile.awk", import.meta.url), "utf8");
const command = 'awk -f /mnt/artifacts/inline/reconcile.awk "$1" "$2" > /mnt/out/conciliacion.json';

function knownLineage(lineage, runId, expectedInputs) {
    if (lineage?.run_id !== runId || !Array.isArray(lineage.inputs) || lineage.inputs.length !== expectedInputs.length)
        return false;
    return expectedInputs.every(
        expected =>
            lineage.inputs.filter(
                actual =>
                    actual.artifact_id === expected.artifact_id &&
                    actual.inline_path === expected.inline_path &&
                    actual.sha256 === expected.sha256
            ).length === 1
    );
}

export async function reconcile(orders, payments, artifactBus, { signal } = {}) {
    signal?.throwIfAborted();
    const fromBus = Boolean(orders.artifact_id);
    const env = { ...process.env, UNKERNEL_DISTRO: "base", UNKERNEL_ALLOW_DISTRO_DOWNLOAD: "0" };
    delete env.UNKERNEL_INPUT_DIR;
    delete env.UNKERNEL_DATA_DISK;
    delete env.UNKERNEL_MEM_MIB;
    if (fromBus) {
        env.LADYBIRD_MCP_URL = artifactBus.url;
        env.LADYBIRD_MCP_TOKEN = artifactBus.token;
        env.LADYBIRD_MCP_SESSION_ID = artifactBus.sessionId || "";
    }
    const child = spawn(process.execPath, ["--experimental-wasm-jspi", entry], {
        env,
        signal,
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
    });
    let spawnError;
    child.on("error", error => {
        spawnError = error;
    });
    child.stdin.on("error", () => {});
    const stopped = new Promise(resolve => child.once("close", resolve));
    const timer = setTimeout(() => child.kill(), 45000);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;

    async function request(method, params) {
        const requestId = ++id;
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
        const { value, done } = await lines.next();
        signal?.throwIfAborted();
        if (done)
            throw new Error(
                spawnError ? "No se pudo iniciar Unkernel MCP." : "Unkernel MCP terminó antes de responder."
            );
        const response = JSON.parse(value);
        if (response.id !== requestId || response.error)
            throw new Error("Unkernel MCP devolvió una respuesta inesperada.");
        return response.result;
    }

    async function call(name, args) {
        const result = await request("tools/call", { name, arguments: args });
        const data = JSON.parse(result.content[0].text);
        if (result.isError) throw new Error("Unkernel MCP rechazó la operación.");
        return data;
    }

    try {
        await request("initialize", { protocolVersion: "2024-11-05" });
        child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
        const files = { "reconcile.awk": program };
        const programInput = { inline_path: inline + "reconcile.awk", sha256: artifactSha256(Buffer.from(program)) };
        const roles = [
            ["orders", orders, "pedidos.csv"],
            ["payments", payments, "pagos.csv"],
        ];
        let inputs;
        let paths;
        if (fromBus) {
            const artifact_ids = roles.map(([, input]) => input.artifact_id);
            const { mounted } = await call("sandbox_mount_ladybird_artifacts", { artifact_ids });
            const byId = new Map(mounted.map(file => [file.id, file]));
            paths = [];
            inputs = roles.map(([role, input]) => {
                const file = byId.get(input.artifact_id);
                if (
                    file?.kind !== "download" ||
                    file.mime_type.split(";")[0] !== "text/csv" ||
                    file.byte_length < 1 ||
                    file.byte_length > 65536
                )
                    throw new Error("Selecciona dos artefactos de descarga CSV de hasta 64 KiB cada uno.");
                paths.push(file.guest_path);
                return { role, name: file.label, artifact_id: file.id, sha256: file.sha256 };
            });
        } else {
            paths = roles.map(([, , file]) => inline + file);
            inputs = roles.map(([role, input, file]) => {
                files[file] = input.text;
                return {
                    role,
                    name: input.name,
                    inline_path: inline + file,
                    sha256: artifactSha256(Buffer.from(input.text)),
                };
            });
        }
        const expected = [...inputs, programInput];
        const run = await call("sandbox_exec", {
            cmd: "/bin/sh",
            args: ["-c", command, "conciliacion", ...paths],
            files,
            timeout_ms: 15000,
            max_output_bytes: 4096,
        });
        if (run.exit_code !== 0 || run.signal || run.truncated) {
            const issue = run.stderr.trim().split("\n")[0];
            throw new Error(
                issue ? `El invitado rechazó la conciliación. ${issue}` : "La ejecución en Unkernel falló."
            );
        }

        const result = await call("sandbox_read_output", { path: output, max_bytes: 1048576, include_lineage: true });
        if (
            !run.sandbox_run_id ||
            result.truncated ||
            !knownLineage(result.sandbox_lineage, run.sandbox_run_id, expected)
        )
            throw new Error("El informe no coincide con la ejecución o sus archivos de entrada.");
        const { rows, counts } = JSON.parse(result.content);
        const result_sha256 = artifactSha256(Buffer.from(result.content, "utf8"));
        let published;
        if (fromBus) {
            published = await call("sandbox_publish_output", {
                path: output,
                label: output,
                mime_type: "application/json",
            });
            if (
                !published.artifact_id ||
                published.sandbox_runtime !== "unkernel" ||
                published.sha256 !== result_sha256 ||
                !knownLineage(published.sandbox_lineage, run.sandbox_run_id, expected)
            )
                throw new Error("Ladybird no confirmó el informe con su procedencia.");
        }
        return {
            runtime: "unkernel",
            run_id: run.sandbox_run_id,
            inputs,
            program_sha256: programInput.sha256,
            result_path: result.guest_path,
            result_sha256,
            ...(published ? { report_artifact_id: published.artifact_id } : {}),
            rows,
            counts,
        };
    } finally {
        child.stdin.end();
        await stopped;
        clearTimeout(timer);
    }
}
