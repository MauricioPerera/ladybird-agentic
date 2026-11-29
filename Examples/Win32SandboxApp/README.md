# Win32 Sandbox Inspector (`Examples/Win32SandboxApp`)

Air-gapped Ladybird App Mode companion workbench (`permissions.network: "offline"`, `crossOriginIsolated: true`, `storage: true`) designed to pair with [`Tools/Win32SandboxMCP/`](../../Tools/Win32SandboxMCP/README.md).

## Architecture

1. **Zero-Network Static Triage**: Runs completely offline inside Ladybird App Mode (`AppModeServer`), enforcing `connect-src 'self'`, `COOP/COEP`, and `SharedArrayBuffer` support.
2. **Zero-Copy Artifact Ingestion (`$artifact_handle:<id>`)**: Receives both untrusted Win32/Win16 PE/NE executables and rendered Win32 PNG frames produced by `Tools/Win32SandboxMCP` through `window.ladybirdApp.artifacts.readBytes(...)` without exposing arbitrary host filesystem paths.
3. **Client-Side PE/NE & Entropy Analysis**: `pe-parser.js` inspects DOS `MZ`, Win16 `NE`, and `PE32`/`PE32+` headers, calculates per-section Shannon entropy, flags RWX (`0xE0000000`) or high-entropy (`>= 7.2`) sections, verifies PNG `IHDR` dimensions, and computes SHA-256 digests via WebCrypto.
4. **Sticky Taint & Persistent History**: Highlights `SENSITIVE TAINTED` runs propagated from Ladybird's Artifact Bus / `Win32Sandbox` and persists metadata summaries in per-account `AppStore.db` (`window.ladybirdApp.kv`).

## WebMCP Tools

- `get_win32_inspector_status` (`readOnlyHint`): Returns offline isolation flags, KV triage run count, and granted artifact handles.
- `inspect_pe_artifact` (`readOnlyHint`): Parses and renders a PE/NE binary from `pe_handle` (`$artifact_handle:<id>`).
- `record_win32_run`: Ingests optional `pe_handle` and `screenshot_handle` (`$artifact_handle:<id>`), renders the Win32 frame + PE summary + execution logs, and saves metadata to `AppStore.db`.
- `list_triage_runs` (`readOnlyHint`): Lists saved triage runs.
- `clear_triage_runs`: Clears saved triage history from `AppStore.db` and resets the UI.

## Usage & Verification

```bash
python Meta/ladybird-app.py validate Examples/Win32SandboxApp
python Meta/ladybird-app.py run Examples/Win32SandboxApp --account analyst
node --test Examples/Win32SandboxApp/tests/win32_app.test.mjs
```
