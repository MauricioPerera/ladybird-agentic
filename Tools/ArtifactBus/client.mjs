import { createHash } from "node:crypto";

const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;
export const MAX_PUBLISH_BYTES = 3 * 1024 * 1024;
const MAX_LINEAGE_HEADER_BYTES = 12 * 1024;

export function artifactSha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}

export function isAllowedLoopbackHost(hostname) {
    const lower = String(hostname || "").toLowerCase();
    return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]" || lower === "::1";
}

export function validateLadybirdMcpUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") {
        throw new Error("LADYBIRD_MCP_URL is not configured");
    }
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:") {
        throw new Error("LADYBIRD_MCP_URL must use http:// on loopback");
    }
    if (parsed.username || parsed.password) {
        throw new Error("LADYBIRD_MCP_URL must not contain URL credentials");
    }
    if (!isAllowedLoopbackHost(parsed.hostname)) {
        throw new Error(`Refusing non-loopback Ladybird MCP host: ${parsed.hostname}`);
    }
    return parsed.origin;
}

export function openArtifactBus(url) {
    const endpoint = `${validateLadybirdMcpUrl(url || process.env.LADYBIRD_MCP_URL)}/mcp/artifacts`;
    const token = (process.env.LADYBIRD_MCP_TOKEN || "").trim();
    if (!token) {
        throw new Error("LADYBIRD_MCP_TOKEN is not configured");
    }
    const headers = { Authorization: `Bearer ${token}` };
    const sessionId = (process.env.LADYBIRD_MCP_SESSION_ID || "").trim();
    if (sessionId) {
        headers["Mcp-Session-Id"] = sessionId;
    }

    return {
        async fetchArtifact(id, { signal } = {}) {
            const response = await fetch(`${endpoint}/${encodeURIComponent(id)}`, {
                headers,
                signal,
                redirect: "error",
            });
            if (!response.ok) {
                const detail = await response.text().catch(() => "");
                throw new Error(`Ladybird MCP refused artifact '${id}' (${response.status}): ${detail}`);
            }

            if (response.headers.get("x-ladybird-artifact-id") !== id) {
                throw new Error(`Missing or mismatched artifact ID for '${id}'`);
            }
            const expectedSha = response.headers.get("x-ladybird-artifact-sha256")?.toLowerCase();
            if (!expectedSha || !/^[0-9a-f]{64}$/.test(expectedSha)) {
                throw new Error(`Missing or invalid SHA-256 for artifact '${id}'`);
            }
            const sensitive = response.headers.get("x-ladybird-artifact-sensitive");
            if (sensitive !== "true" && sensitive !== "false") {
                throw new Error(`Missing or invalid sensitivity for artifact '${id}'`);
            }

            const bytes = Buffer.from(await response.arrayBuffer());
            if (bytes.byteLength > MAX_ARTIFACT_BYTES) {
                throw new Error(`Artifact '${id}' exceeds 8 MiB sandbox mount limit`);
            }
            if (artifactSha256(bytes) !== expectedSha) {
                throw new Error(`SHA-256 mismatch for artifact '${id}'`);
            }

            const runtime = response.headers.get("x-ladybird-artifact-runtime");
            const metadata = {
                id,
                kind: response.headers.get("x-ladybird-artifact-kind") || "unknown",
                label: response.headers.get("x-ladybird-artifact-label") || "",
                source_container: response.headers.get("x-ladybird-artifact-container") || "",
                source_origin: response.headers.get("x-ladybird-artifact-origin") || "",
                sensitive_source: sensitive === "true",
                mime_type: response.headers.get("content-type") || "application/octet-stream",
                byte_length: bytes.byteLength,
                sha256: expectedSha,
            };
            if (runtime) {
                metadata.sandbox_runtime = runtime;
            }
            const lineage = response.headers.get("x-ladybird-artifact-lineage");
            if (lineage) {
                metadata.sandbox_lineage = JSON.parse(Buffer.from(lineage, "base64").toString("utf8"));
            }
            return { bytes, metadata };
        },

        async publishArtifact(bytes, { runtime, label, mimeType, sensitive, lineage }) {
            if (bytes.byteLength === 0 || bytes.byteLength > MAX_PUBLISH_BYTES) {
                throw new Error("Published artifact must contain between 1 byte and 3 MiB");
            }
            const publishHeaders = {
                ...headers,
                "Content-Type": mimeType.replace(/[\r\n]+/g, " ").trim(),
                "X-Ladybird-Artifact-Kind": "sandbox_output",
                "X-Ladybird-Artifact-Label": label
                    .replace(/[^\x20-\x7e]+/g, "_")
                    .trim()
                    .slice(0, 128),
                "X-Ladybird-Artifact-Runtime": runtime,
            };
            if (sensitive) {
                publishHeaders["X-Ladybird-Artifact-Sensitive"] = "true";
            }
            if (lineage) {
                const encoded = Buffer.from(JSON.stringify(lineage), "utf8").toString("base64");
                if (encoded.length > MAX_LINEAGE_HEADER_BYTES) {
                    throw new Error("Run provenance exceeds the 12 KiB encoded metadata limit");
                }
                publishHeaders["X-Ladybird-Artifact-Lineage"] = encoded;
            }
            const response = await fetch(endpoint, {
                method: "POST",
                headers: publishHeaders,
                body: bytes,
                redirect: "error",
            });
            if (!response.ok) {
                const detail = await response.text().catch(() => "");
                throw new Error(`Ladybird MCP refused artifact publish (${response.status}): ${detail}`);
            }
            return response.json();
        },
    };
}
