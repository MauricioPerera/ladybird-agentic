# Ladybird Win32 Sandbox MCP Sidecar (`vgrichina/berrry-wine`)

See the [shared Artifact Bus contract](../ArtifactBus/README.md) for mount validation and runtime provenance.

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
| `win32_run` | Executes a Win32/Win16 PE (`exe` confined inside `C:\in\` or a bundled `app` ID) with bounded batches and timeout, exports `C:\out\`, and returns `sandbox_run_id`. PNG capture is optional. |
| `win32_read_output` | Reads a generated file strictly inside `C:\out\` (`utf8` or `base64`). Set `include_lineage` to return `sandbox_lineage` with the complete file. |
| `win32_publish_output` | Publishes a `C:\out\` file (up to 3 MiB) to Ladybird with `sandbox_runtime: "berrry-wine"`, `sandbox_lineage`, and sensitivity. Returns an `artifact_id` for `open_artifact_preview`. |
| `win32_reset` | Stops any active run, deletes the ephemeral jail directory, clears mounted/output metadata, and resets `sensitive_tainted`. |

For each new or changed output, `sandbox_lineage` records the producing `run_id`, every mounted artifact ID and its SHA-256, and each staged inline path and its SHA-256. The inventory covers the files explicitly staged for the run. A retained output whose bytes are unchanged keeps its original lineage after later runs. Ladybird keeps the lineage on the published artifact after a sidecar reset.

## End-to-end Win32 inspector smoke test

The smoke test runs a real PE32 fixture through the Artifact Bus and the pinned Berrry Wine sidecar. The fixture writes `LADYBIRD_WIN32_E2E=42` to guest storage and shows `Win32 result: 42` in a dialog. The smoke test captures the open dialog, then verifies the PE hash, the captured PNG, and the saved run in the App Mode inspector.

On Windows, use an x86 developer command prompt with Clang and LLD to build the fixture. Run the commands from the repository root after provisioning Berrry Wine using the setup above.

```cmd
mkdir win32-e2e-output
clang-cl --target=i686-pc-windows-msvc /c /O2 /GS- /Zl Tools\Win32SandboxMCP\test\win32-smoke.c /Fowin32-e2e-output\fixture.obj
lld-link /machine:x86 /subsystem:windows /entry:WinMainCRTStartup@0 /nodefaultlib /out:win32-e2e-output\fixture.exe win32-e2e-output\fixture.obj kernel32.lib user32.lib
python Tools\Win32SandboxMCP\test\smoke_win32_inspector.py --ladybird path\to\Ladybird.exe --wine Tools\Win32SandboxMCP\vendor\berrry-wine --fixture win32-e2e-output\fixture.exe --output win32-e2e-output\results
```

Use the resulting log, PNG, and JSON files as evidence. `runtime.json` records the Berrry Wine revision and the SHA-256 of its Wasm file, JavaScript runner, Ladybird binary, and fixture.
