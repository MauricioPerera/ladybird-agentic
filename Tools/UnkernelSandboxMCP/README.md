# Ladybird Unkernel Sandbox MCP (Air-Gapped Linux Sidecar)

See the [shared Artifact Bus contract](../ArtifactBus/README.md) for mount validation and runtime provenance.

`Tools/UnkernelSandboxMCP` is an optional **Node 24+ stdio MCP sidecar** that boots [`pithings/unkernel`](https://github.com/pithings/unkernel) (a real Linux 7.x kernel compiled to WebAssembly with an `aarch64` userland emulator) and connects it directly to Ladybird's **Tab Artifact Bus**.

Running it as an external Node 24 sidecar preserves **strict BSD-2-Clause vs. GPL-2.0 license isolation** while unlocking real Linux tools (`busybox`, or Alpine/Debian when cached/configured) for analyzing browser tab artifacts completely offline.

The Windows x86-64 experimental JSPI build has also booted the pinned Unkernel package from a Ladybird tab over loopback. The [JSPI prototype documentation](../../Documentation/ExperimentalWasmJspi.es.md) records the activation option, verified scope, and reproduction steps.

## Security Boundaries (Hardcoded, Non-Overridable)

- **Strict Network Airgap:** `createKernel()` is always called without a `net` backend. Guest Linux processes have no external network access (`eth0` is absent).
- **Zero Host Filesystem Exposure (Opt-In Read-Only `/mnt/input` Only):** `nodeFs()` is never exposed to MCP arguments. Only two `MemoryFs` mounts exist by default:
  - `/mnt/artifacts` — mounted `{ readOnly: true }`; populated only by host-side `sandbox_mount_ladybird_artifacts` / `sandbox_exec(ladybird_artifacts=...)` or sanitized inline `files`.
  - `/mnt/out` — writable `MemoryFs` scratch/output directory for guest programs.
  - Optional `UNKERNEL_INPUT_DIR` environment variable mounts a validated local drop-in directory strictly **read-only** at `/mnt/input` (`nodeFs(dir)` with `{ readOnly: true }`), refusing roots, the user home or its ancestors, system paths, and direct access to hidden or sensitive descendants such as `.ssh`/`.gnupg`/`.aws`/`AppData`/`Ladybird/Profiles`.
- **Snapshot-Isolated Prebuilt Data Disk (`UNKERNEL_DATA_DISK`):** Optional pre-provisioned `.img` (e.g., Alpine + `python3`) attached via `openDisk(..., { snapshot: true })` so guest writes never mutate the host `.img` across resets.
- **Loopback-Only Artifact Fetch:** Fetches `GET /mcp/artifacts/<id>` strictly from `127.0.0.1` / `localhost` / `[::1]` using `Authorization: Bearer <LADYBIRD_MCP_TOKEN>` with **no `Origin` header**, inheriting Ladybird's pause kill-switch, `webmcp_only` restrictions, and Blind Vault secret-taint quarantine. Verifies `SHA-256` against `X-Ladybird-Artifact-Sha256`.
- **Bounded Execution:** `timeout_ms` capped at `60000` (aborted VMs are reset cleanly) and output per stream capped at `1 MiB`.
- **Bounded Output Filesystem**. `/mnt/out` applies a `64 MiB` quota to the combined file sizes and a `512`-entry limit. A file's largest recorded size still counts while its backing buffer is retained after truncation or unlinking. Inventories contain up to `256` files and `64 KiB` of JSON.

## Setup & Usage

Requires **Node.js >= 24**:

```sh
cd D:\ladybird\Tools\UnkernelSandboxMCP
npm install
```

Environment variables:

- `LADYBIRD_MCP_URL` — Ladybird MCP endpoint printed at startup (e.g. `http://127.0.0.1:45773/mcp`)
- `LADYBIRD_MCP_TOKEN` — Bearer token printed alongside `LADYBIRD_MCP_URL`
- `LADYBIRD_MCP_SESSION_ID` — Optional `Mcp-Session-Id` header
- `UNKERNEL_DISTRO` — `"base"` (default, bundled busybox, zero download), `"alpine"`, or `"debian"`
- `UNKERNEL_ALLOW_DISTRO_DOWNLOAD` — set to `"1"` to permit downloading `alpine` / `debian` EROFS images once into `~/.cache/unkernel`
- `UNKERNEL_DATA_DISK` — Optional path to a pre-provisioned ext4 disk (attached in `{ snapshot: true }` CoW mode so writes inside the guest never mutate the `.img` on disk)
- `UNKERNEL_INPUT_DIR` — Optional local drop-in directory mounted **read-only** at `/mnt/input` (`sandbox.mjs` validates that it is not a root, the user home or its ancestor, or a system directory, and denies hidden credential/profile descendants)
- `UNKERNEL_MEM_MIB` — Guest memory in MiB (default: `256` for `"base"`, `512` for `"alpine"`/`"debian"`)

### One-Time Offline Python 3 & Data/Docs Provisioning (`alpine`)

To run Python 3 inside the air-gapped Alpine guest (for example [scripts/analyze_youtube_studio.py](scripts/analyze_youtube_studio.py) over exported YouTube Studio CSV/ZIPs), provision a cached disk once online:

```sh
npm run setup:alpine-python   # minimal: python3
npm run setup:alpine-data     # full offline Data & Docs toolkit: python3, sqlite, jq, poppler-utils (pdftotext), py3-pillow, py3-openpyxl, qpdf
```

Then run `server.mjs` completely **offline** (`UNKERNEL_ALLOW_DISTRO_DOWNLOAD=0`) pointing `UNKERNEL_DISTRO=alpine` and `UNKERNEL_DATA_DISK` at the generated `.img`.

Launch as an MCP stdio server (`--experimental-wasm-jspi` is required on Node 24 for `WebAssembly.Suspending` / `WebAssembly.promising`):

```sh
LADYBIRD_MCP_URL="http://127.0.0.1:45773/mcp" LADYBIRD_MCP_TOKEN="..." node --experimental-wasm-jspi server.mjs
# or via npm start
```

### Exposed MCP Tools

| Tool | Purpose |
| --- | --- |
| `sandbox_status` | Inspect VM status, distro, airgap flags, mounted artifacts, and `/mnt/out` inventory |
| `sandbox_mount_ladybird_artifacts` | Fetch captured Ladybird tab or download artifacts directly from `/mcp/artifacts/<id>` into `/mnt/artifacts` (`manifest.json`, `<id>.<ext>`, and `/mnt/artifacts/by-label/<sanitized_label>`) |
| `sandbox_exec` | Run commands in the offline Linux guest (`/mnt/artifacts` RO, `/mnt/out` RW) with hard timeout and output bounds |
| `sandbox_read_output` | Read generated files safely from `/mnt/out` (`utf8` or `base64`) |
| `sandbox_publish_output` | Push a generated `/mnt/out` artifact (HTML dashboard, SVG/PNG, Markdown, CSV, JSON, PDF) directly back to Ladybird via `POST /mcp/artifacts` for `open_artifact_preview` |
| `sandbox_reset` | Power down/stop the VM and clear in-memory mounts |
