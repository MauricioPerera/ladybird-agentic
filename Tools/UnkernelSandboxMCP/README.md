# Ladybird Unkernel Sandbox MCP (Air-Gapped Linux Sidecar)

`Tools/UnkernelSandboxMCP` is an optional **Node 24+ stdio MCP sidecar** that boots [`pithings/unkernel`](https://github.com/pithings/unkernel) (a real Linux 7.x kernel compiled to WebAssembly with an `aarch64` userland emulator) and connects it directly to Ladybird's **Tab Artifact Bus**.

Because Ladybird does not yet implement WebAssembly JSPI (`WebAssembly.Suspending` / `WebAssembly.promising`) in `LibWasm` + `LibWeb`, `unkernel` cannot run inside a Ladybird tab today. Running it as an external Node 24 sidecar preserves **strict BSD-2-Clause vs. GPL-2.0 license isolation** while unlocking real Linux tools (`busybox`, or Alpine/Debian when cached/configured) for analyzing browser tab artifacts completely offline.

## Security Boundaries (Hardcoded, Non-Overridable)

- **Strict Network Airgap:** `createKernel()` is always called without a `net` backend. Guest Linux processes have no external network access (`eth0` is absent).
- **Zero Host Filesystem Exposure:** `nodeFs()` is never imported or called. Only two in-memory `MemoryFs` filesystems exist:
  - `/mnt/artifacts` — mounted `{ readOnly: true }`; populated only by host-side `sandbox_mount_ladybird_artifacts` / `sandbox_exec(ladybird_artifacts=...)` or sanitized inline `files`.
  - `/mnt/out` — writable `MemoryFs` scratch/output directory for guest programs.
- **Loopback-Only Artifact Fetch:** Fetches `GET /mcp/artifacts/<id>` strictly from `127.0.0.1` / `localhost` / `[::1]` using `Authorization: Bearer <LADYBIRD_MCP_TOKEN>` with **no `Origin` header**, inheriting Ladybird's pause kill-switch, `webmcp_only` restrictions, and Blind Vault secret-taint quarantine. Verifies `SHA-256` against `X-Ladybird-Artifact-Sha256`.
- **Bounded Execution:** `timeout_ms` capped at `60000` (aborted VMs are reset cleanly) and output per stream capped at `1 MiB`.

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
- `UNKERNEL_MEM_MIB` — Guest memory in MiB (default: `256` for `"base"`, `512` for `"alpine"`/`"debian"`)

Launch as an MCP stdio server (`--experimental-wasm-jspi` is required on Node 24 for `WebAssembly.Suspending` / `WebAssembly.promising`):

```sh
LADYBIRD_MCP_URL="http://127.0.0.1:45773/mcp" LADYBIRD_MCP_TOKEN="..." node --experimental-wasm-jspi server.mjs
# or via npm start
```

### Exposed MCP Tools

| Tool | Purpose |
| --- | --- |
| `sandbox_status` | Inspect VM status, distro, airgap flags, mounted artifacts, and `/mnt/out` inventory |
| `sandbox_mount_ladybird_artifacts` | Fetch captured Ladybird tab artifacts directly from `/mcp/artifacts/<id>` into `/mnt/artifacts` (`manifest.json` + `<id>.<ext>`) |
| `sandbox_exec` | Run commands in the offline Linux guest (`/mnt/artifacts` RO, `/mnt/out` RW) with hard timeout and output bounds |
| `sandbox_read_output` | Read generated files safely from `/mnt/out` (`utf8` or `base64`) |
| `sandbox_reset` | Power down/stop the VM and clear in-memory mounts |
