# Ladybird Win32 Sandbox MCP Sidecar (`vgrichina/berrry-wine`)

Optional stdio **Model Context Protocol (MCP)** sidecar exposing an **air-gapped Win32/Win16 x86 WebAssembly sandbox** powered by MIT-licensed [Berrry Wine](https://github.com/vgrichina/berrry-wine), paired directly with Ladybird's loopback Artifact Bus (`GET/POST /mcp/artifacts`) and `sensitive_source` taint provenance.

It serves as the Windows legacy counterpart to `Tools/UnkernelSandboxMCP/` (Alpine Linux `aarch64` Wasm):

1. Agent captures a `.exe`, `.zip`, `.csv`, `.txt`, or API response in Ladybird (`capture_download_artifact`, `capture_tab_artifact`, `capture_network_response`) -> `art-*`.
2. `Win32SandboxMCP` fetches those `art-*` entries via `GET /mcp/artifacts/<id>`, verifies `X-Ladybird-Artifact-Sha256`, and mounts them into a confined ephemeral guest directory mapped to `C:\in\` (by artifact ID under `C:\in\<id><ext>` and by sanitized label under `C:\in\by-label\<label>`).
3. If any mounted artifact carries `X-Ladybird-Artifact-Sensitive: true` (from non-`agent` tabs), the sandbox latches sticky `sensitive_tainted = true`.
4. `win32_run` executes the target Win32/Win16 `.exe` (confined strictly to `C:\in\` or bundled registry app IDs) inside Berrry Wine's WAT x86 + Win32 Wasm interpreter (`--no-build`, no host network flags, no `--control`, and `LADYBIRD_MCP_TOKEN` stripped from the child environment), capturing outputs written to `C:\out\` and optional GDI/DirectDraw PNG screenshots.
5. `win32_publish_output` publishes generated reports, extracted files, or PNGs back to Ladybird via `POST /mcp/artifacts` (forwarding `X-Ladybird-Artifact-Sensitive: true` whenever tainted) for `open_artifact_preview` (`connect-src 'none'`).

---

## Setup

Requires **Node.js >= 20** and `git`:

```bash
cd Tools/Win32SandboxMCP
npm run setup
npm test
```

`setup-berrry-wine.mjs` clones `vgrichina/berrry-wine` into gitignored `vendor/berrry-wine/`, installs its production dependencies (`pngjs`, `wabt`), links `binaries -> test/binaries`, and compiles `build/wine-assembly.wasm`.

You can also point to an existing checkout via `BERRRY_WINE_DIR=/path/to/berrry-wine`.

---

## MCP Client Configuration

```json
{
  "mcpServers": {
    "ladybird": {
      "url": "http://127.0.0.1:7331/mcp",
      "headers": {
        "Authorization": "Bearer <ladybird-mcp-token>"
      }
    },
    "ladybird-win32-sandbox": {
      "command": "node",
      "args": ["Tools/Win32SandboxMCP/server.mjs"],
      "env": {
        "LADYBIRD_MCP_URL": "http://127.0.0.1:7331",
        "LADYBIRD_MCP_TOKEN": "<ladybird-mcp-token>"
      }
    }
  }
}
```

---

## Tools (`6`)

| Tool | Description |
| :--- | :--- |
| `win32_status` | Reports runtime readiness, `wasm_ready`, `sensitive_tainted`, mounted `C:\in\` artifacts, inline files, and `C:\out\` outputs. |
| `win32_mount_ladybird_artifacts` | Fetches `art-*` items over loopback `GET /mcp/artifacts/<id>`, validates SHA-256, tracks `sensitive_source`, and stages them under `C:\in\`. |
| `win32_run` | Executes a Win32/Win16 PE (`exe` confined inside `C:\in\` or a bundled `app` ID) with bounded batches/timeout, `--no-build`, overlay `C:\out\` export, and optional `--png` frame capture. |
| `win32_read_output` | Reads a generated file strictly inside `C:\out\` (`utf8` or `base64`), exposing `sensitive_tainted`. |
| `win32_publish_output` | Publishes a `C:\out\` file (<= 3 MiB) to Ladybird via `POST /mcp/artifacts` with `X-Ladybird-Artifact-Sensitive` provenance, returning an `artifact_id` for `open_artifact_preview`. |
| `win32_reset` | Stops any active run, deletes the ephemeral jail directory, clears mounted/output metadata, and resets `sensitive_tainted`. |
