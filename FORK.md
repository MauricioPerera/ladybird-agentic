# Ladybird Agentic & Privacy Fork (`feat/extensions-dnr-and-dom-tools` / `main`)

> Public fork of [Ladybird](https://ladybird.org) extending upstream (`60d8303b`) with embedded MCP/WebMCP automation, per-page Agent Skills (`SEP-2640`), a Blind Credential Vault, isolated Tab Containers, `RequestServer` network interception, native MV3 extensions + DNR content blocking, Ladybird App Mode (`FlowStudioApp` + 4 reference apps), Windows TLS/WebRTC/MP4 recording support, and modern web-compatibility fixes.
>
> Upstream `README.md` is kept close to upstream with minimal fork/platform notes to keep future `upstream/master` merges clean.

## Capability Layers

1. **Embedded MCP Server (`LibMCP`, `65` Tools + `9` Protocol Methods + SSE Push) & Agent Security Shield v1/v2**: Loopback HTTP/JSON-RPC 2.0 + SSE (`GET /mcp`) server (`127.0.0.1:7331/mcp`) with Bearer auth, `Mcp-Session-Id`, `Origin`/`Host` (`localhost`/`127.0.0.1`/`[::1]`) guards, Shadow DOM & same-process iframe deep traversal (`@e1` snapshot refs with visible-only TreeWalker excerpts, visibility/opacity/clip/off-screen filtering, automatic modal prioritization, and optional `root_selector`), token-efficient `get_page_markdown` extraction, ephemeral browser-held tab artifacts (`capture_tab_artifact` supporting `markdown`, `text`, `webmcp_tool`, and `screenshot` PNG binaries up to `8 MiB`, `list_tab_artifacts`, `clear_tab_artifacts`) + `"$artifact:<id>"` & `"$artifact_handle:<id>"` zero-copy tab-to-tab / local App Mode handoff in `call_page_tool`, runtime `RequestServer` network interception (`add_network_rule`, `list_network_rules`, `clear_network_rules`), native `async/await` `eval_js` (`10 s` timeout), `--mcp-webmcp-only` privacy mode, `MCPContentShield` anti-injection sanitization (strips invisible Unicode Tags/BiDi/zero-width/soft-hyphen/Braille-blank/variation chars & `<!-- ... -->`/`--!>` HTML comments, attaches randomized per-response `security_envelope.boundary_nonce` and `injection_risk_signals`), `inspect_site_manifests` for sandboxed `llms.txt`/`agents.txt`/`skills.txt`/`prompts.md` inspection (`credentials: omit`, `redirect: manual`, strict `untrusted_remote_site` boundary), per-tab monotonic capability lattice (`MCPCapabilitySet`) combining 5-mode MCP access (`Blocked`/`ReadOnly`/`SameOrigin`/`WebMCPOnly`/`Full` with automatic `Blocked` lock on privileged `about:`/`resource:` pages and `about:blank` origin pinning) with `--mcp-container-policies` per-container default/ceiling policies, **Cross-Tab / Egress Taint Guard** gating cross-origin `open_tab`, `navigate`, unapproved mutations, `call_page_tool`, and `FlowRunner` steps after reading non-`"agent"` tabs, live **Pause/Resume Agent** Kill Switch (canceling active MCP flows/approvals/queues/waits, blocking `tools/call`, `skills/*`, and `resources/read`, and suppressing SSE broadcasts while keeping existing SSE streams/subscriptions and egress taint state), native TOCTOU-guarded Qt approval prompts for uploads/credentials/consequential `call_page_tool`/`install_unpacked_extension`/egress actions, live **`about:agent`** audit & shield console (accessible from `MCPBanner` -> **Shield**), ephemeral `agent-ephemeral-*` container default (cookies & web storage in memory; HTTP disk cache may still persist on non-private sessions depending on network/cache settings, and Qt session restore records `container_id`) + `list_containers`/`create_container`/`migrate_tab_container`, expanded `about:welcome` setup (`mcpAutoStart`), built-in `ladybird-agentic-guide` MCP skill, and WebMCP Phase 1 (`document.modelContext` / `navigator.modelContext`). See [LibMCP README](Libraries/LibMCP/README.md).
2. **Per-Page Agent Skills (`about:skills`, `SkillStore`, SEP-2640)**: URL-matched Markdown instructions with YAML frontmatter, built-in `ladybird-agentic-guide` playbook seeded on first profile init, SHA-256 resource digests, symlink/traversal guards, starter templates (`youtube`, `youtube-studio`, `google-maps`, `google-search`, `linkedin`), and protocol discovery via `skills/list`, `skills/get`, `resources/read`, `resources/directory/read`.
3. **Blind Credential Vault & MCP Security Policies (`about:vault`, `VaultStore`)**: Encrypted credential storage (AES-256-GCM; Windows DPAPI `master.dpapi`, PBKDF2-HMAC-SHA256 via `--mcp-vault-passphrase` / `LADYBIRD_VAULT_PASSPHRASE`, or local `master.key`), RFC 6238 TOTP generation, origin & container pinning, `<input type="password">` + form-action guards, active-document-change taint quarantine, output secret scrubbing, and MCP SSRF private/internal network blocking (`--mcp-allow-private-network`).
   > [!WARNING]
   > **Non-Windows Vault Key Storage:** When neither `--mcp-vault-passphrase` nor `LADYBIRD_VAULT_PASSPHRASE` is set, Linux/macOS store the random 32-byte AES key in a `0600` plaintext `<data_dir>/vault/master.key` file (Windows wraps the key with user DPAPI `master.dpapi`). Pass a passphrase or set `LADYBIRD_VAULT_PASSPHRASE` for passphrase-derived protection on POSIX systems.
4. **Declarative Browser Automation (`about:flows`, `FlowStore`, `FlowRunner`)**: JSON flow persistence under `<data_dir>/flows/`, `16` actions (including `upload_file` + open Shadow DOM locator traversal), `7` locators, browser-managed Upload Directory (`about:flows` / `about:settings`, default `<Videos>/Ladybird Uploads`), and optional `e2e` Engine Protocol v1 adapter ([Tools/e2e-ladybird-engine](Tools/e2e-ladybird-engine/README.md)). See [Automation README](Libraries/LibWebView/Automation/README.md).
5. **Native MV3 Extensions, DNR & `RequestServer` Interception (`about:extensions`)**: Unpacked MV3 content scripts, DNR-to-adblock translation into `Web::ContentBlocker`, runtime `RequestServer` interception (`NetworkInterceptStore`: `block`, `fulfill`, `modify_headers` up to 128 rules / 2 MiB body), bundled extensions in `Tools/` (including `youtube-clean-and-adblock`), and Windows CryptoAPI / AIA TLS chain fallback (`Services/RequestServer`). See [Extensions README](Libraries/LibWebView/Extensions/README.md).
6. **Isolated Tab Containers (`ContainerStore`, `SessionStore` v13)**: Persistent containers (`personal`, `work`, `banking`, `shopping`, `agent`, custom) plus ephemeral `agent-ephemeral-*` containers for agent tasks (cookies and web storage in memory; because ephemeral sessions use `IsPrivate::No`, `RequestServer` HTTP disk caching may still persist depending on network/cache settings, and Qt `SessionStore` v13 persists the tab's `container_id` for session restore), isolating `BrowsingSession`, SQLite storage/cookies, `FileDownloader` requests, `RequestServer` site caches, `BroadcastChannel`/`SharedWorker` workers, live tab migration (`migrate_tab_container`), and Qt tab badges (`open_tab` defaults to an ephemeral `agent-ephemeral-*` container when `--mcp-allowed-containers` is unfiltered, or to the first allowed container when filtered).
7. **Windows Real-Time WebRTC, `TabRecorder` & Modern Web Compat**: WMF camera sharing + H.264/VP8 TX/RX, WASAPI capture/playback recovery, segmented `MP4` tab recording with `SpeakerTimeline`, persisted User-Agent presets in `about:settings` (including `Chrome Windows Desktop`), `Location.ancestorOrigins`, `StorageManager.persist/persisted`, `CredentialsContainer` / `PublicKeyCredential` availability, `Navigator` protocol handlers, and speculative parser CSP nonce/integrity propagation.
8. **Ladybird App Mode & Agentic Runtime (`AppMode`, `Meta/ladybird-app.py`)**: Chromeless web-app hosting via `--app-manifest <path>` (`ladybird-app.json`) injecting `window.ladybirdApp`, capability consent prompts, scoped local-first KV/filesystem storage, zero-copy cross-tab artifact delivery (`/__ladybird_artifacts/<id>` + `window.ladybirdApp.artifacts.*`), offline WASM airgap (`permissions.network: "offline"` + `crossOriginIsolated`), SQLite, SSE streams, cron jobs, OS notifications, service orchestration, and `Meta/ladybird-app.py package --zip` standalone portable bundles. Includes `6` reference apps (including [FlowStudioApp](Examples/FlowStudioApp/README.md) and `OfflineWasmAnalyzerApp`). See [AppMode Guide](Documentation/AppMode.md).

Full architecture manual: [Documentation/ForkArchitectureAndCapabilities.md](Documentation/ForkArchitectureAndCapabilities.md).

## Quickstart & CLI Flags

```powershell
# Windows (PowerShell)
.\Build\release\bin\Ladybird.exe --mcp --mcp-token "dev-token"
# Linux / macOS
./Build/release/bin/Ladybird --mcp --mcp-token "dev-token"
# Headless Linux VPS (multi-tab MCP without X11/Xvfb) + SSH tunnel from client
./Ladybird.AppImage --headless=manual --mcp --mcp-token "dev-token"
ssh -N -L 7331:127.0.0.1:7331 <vps-host>
```

Linux Ubuntu 24.04 x86_64 AppImage/DEB builds can be triggered in GitHub Actions via [fork-linux-build.yml](.github/workflows/fork-linux-build.yml) (`workflow_dispatch`). Releases are keyed by version, full commit SHA, and package format. The publisher verifies the package names and SHA-256 manifest before publishing and verifies existing releases on retry. Complete AppImage + DEB builds are available at [the latest release](https://github.com/MauricioPerera/ladybird-agentic/releases/latest). Partial builds are prereleases.

| Flag | Default | Purpose |
| :--- | :--- | :--- |
| `--mcp [port]` | Disabled unless `--mcp` is passed or persisted `mcpAutoStart` is enabled in GUI mode (skipped for test/WebDriver runs); uses `7331` if port omitted | Enable embedded loopback `MCPServer` |
| `--mcp-token <token>` | Random 64-hex-char token | Fixed Bearer authentication token |
| `--mcp-upload-dir <dir>` | Browser setting (defaults to `<Videos>/Ladybird Uploads`) | Override Upload Directory and confine `upload_file` to `<dir>` (with symlink checks) |
| `--mcp-allow-extension-install` | `false` | Allow `install_unpacked_extension` over MCP |
| `--mcp-allow-skill-write` | `false` | Allow `save_skill` / `delete_skill` over MCP |
| `--mcp-vault-passphrase <pass>` | Unset (falls back to env / OS key) | Decrypt/encrypt Blind Credential Vault via PBKDF2 |
| `--mcp-allowed-containers <csv>` | Unfiltered (`open_tab` defaults to ephemeral `agent-ephemeral-*`; when set, omitting `container_id` selects the first listed container) | Restrict MCP access & `open_tab` to listed container IDs |
| `--mcp-container-policies <spec>` | Unset | Default/ceiling MCP access mode per container (`<container>=blocked\|read_only\|same_origin\|webmcp_only\|full`) |
| `--mcp-allowed-domains <csv>` | Unfiltered | Domain allowlist (`*.domain.com` supported) |
| `--mcp-blocked-domains <csv>` | Unset | Domain denylist (`*.domain.com` supported) |
| `--mcp-allow-private-network` | `false` | Opt-in for localhost/private/internal SSRF targets not explicitly allowlisted |
| `--mcp-allow-eval-js` | `false` (`eval_js` disabled by default) | Re-enable `eval_js` (`async/await` up to `10 s`) and Flow `eval` steps (`--mcp-disable-eval-js` also forces off; WebMCP `call_page_tool` uses `--mcp-disable-webmcp` to opt out) |
| `--mcp-disable-screenshots` | `false` | Disable `take_screenshot` and MCP `FlowRunner` `screenshot` steps (DOM-only visual prompt-injection defense) |
| `--mcp-redact-screenshot-media` | `false` | Force `redact_media: true` on `take_screenshot` (hides `<img>`, `<picture>`, `<video>`, `<canvas>`, `<svg>`, CSS background images during capture) |
| `--mcp-auto-approve` | `false` | `--headless` only (ignored in GUI): auto-approves uploads, blind vault credentials, consequential `call_page_tool`, egress decisions, and extension installs (logged to `about:agent`) |
| `--mcp-webmcp-only` | `false` | Restrict MCP strictly to WebMCP tools (`list_tabs`, `get_active_tab`, `list_page_tools`, `call_page_tool`) |
| `--app-manifest <path>` | Unset | Launch Ladybird App Mode from `ladybird-app.json` (pair with `--account <slug>`) |
| `--mcp-max-tabs <count>` | `16` (`>= 1`) | Cap concurrent MCP-accessible tabs |
| `--user-agent-preset <name>` | Persisted in `Settings.json` | Override UA preset (`Chrome Windows Desktop`, etc.) |

## Build & Verification (Windows Example)

Ensure running `Ladybird`, `WebContent`, `RequestServer`, `ImageDecoder`, `AudioServer`, `WebRTCClient`, `Hub`, and `Compositor` processes are stopped before relinking on Windows:

```powershell
cmd /c "`"C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools\VC\Auxiliary\Build\vcvarsall.bat`" x64 && ninja -C .\Build\release -j 4 ladybird TestLibWebView TestUIQt TestLibWeb test-web"
.\Build\release\bin\TestLibWebView.exe
Push-Location Tests\UI\Qt; ..\..\Build\release\bin\TestUIQt.exe; Pop-Location
Push-Location Tests\LibWeb; ..\..\Build\release\bin\TestLibWeb.exe; Pop-Location
.\Build\release\bin\test-web.exe --results-dir .\Build\test-dumps --test-path .\Tests\LibWeb -f "web-compat-p0-apis"
node --test .\Tools\e2e-ladybird-engine\test\engine-protocol.test.mjs
```

See [Documentation/BuildInstructionsLadybird.md](Documentation/BuildInstructionsLadybird.md) for prerequisite toolchains.

## Private VPS and Dot integration

[Private MCP and Dot](Tools/PrivateMcpDot/README.md) documents the optional Linux deployment. It uses Ladybird containers for WhatsApp Web, provides a short-lived Work pairing view, and requires one-time approval for Personal PDF extraction. The connector delivers signed events to Dot when pairing or PDF approval completes.

## Upstream Sync Convention

Keep `upstream` pointed to `LadybirdBrowser/ladybird` (with pushes disabled) and `origin` pointed to your fork:

```bash
git fetch upstream
git checkout master && git merge --ff-only upstream/master
git checkout main && git merge upstream/master
```
