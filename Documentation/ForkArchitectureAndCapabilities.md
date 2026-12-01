# Ladybird Fork Architecture and Capabilities (`feat/extensions-dnr-and-dom-tools` / `main`)

> **Scope and Baseline:** This manual documents the architecture, subsystems, security model, and verified behavior on branch `main` (`0e7e319061e`, extending `feat/extensions-dnr-and-dom-tools` with `RequestServer` network interception, `get_page_markdown`, `get_page_snapshot` delta/diff mode (`diff: true`), `capture_network_response`, Downloads MCP + `ladybird://downloads*` SSE, `22` declarative Flow actions, SSRF/DNS-rebinding private-network guard with `/preview/<token>` exemption, closed-loop HTTP Artifact Bus with `sensitive_source` taint provenance + `open_artifact_preview` CSP preview, `UnkernelSandboxMCP`, `async/await` `eval_js`, and Ladybird App Mode + `FlowStudioApp v1.0`).

## 1. Executive Summary

This fork extends upstream multi-process Ladybird with unified capability layers spanning automation, sandboxing, App Mode runtime, skills, credential security, extensions, session isolation, and media tooling inside one profile:

1. **Embedded Model Context Protocol (`MCP`, `71` Tools + `9` Protocol Methods + SSE Push + HTTP Artifact Bus), Agent Security Shield v1/v2/v3, Closed-Loop Air-Gapped Sandbox (`UnkernelSandboxMCP`), and WebMCP Phase 1**: An in-browser HTTP + JSON-RPC 2.0 + SSE (`GET /mcp`) `MCPServer` (`LibMCP`) exposing 71 tools across tab/container control (`open_tab` defaulting to an ephemeral `agent-ephemeral-*` container when `--mcp-allowed-containers` is unfiltered — cookies & web storage in memory, while HTTP disk caching follows non-private `RequestServer` policy and Qt session restore records `container_id` — cleaned up once no active views remain on close/migration or `DELETE /mcp` while containers with open tabs retain their session; if `--mcp-allowed-containers` is set, omitting `container_id` selects the first allowed container; plus `list_containers`, `create_container`, and live `migrate_tab_container`), Shadow DOM/iframe Document Object Model (`DOM`) inspection & extraction (with hardened visibility/opacity/clip/off-screen filtering, visible-only `TreeWalker` `text_excerpt`, modal-prioritized `get_page_snapshot` with `diff: true` delta/diff baseline mode, `root_selector`, and token-efficient `get_page_markdown`), ephemeral browser-held tab & network response artifacts (`capture_tab_artifact`, `capture_network_response` with bounded `2 MiB/req` / `16 MiB/tab` response body capture into `art-*`, `list_tab_artifacts`, `clear_tab_artifacts`), HTTP Artifact Bus (`GET/POST /mcp/artifacts`, `art-*` up to `3 MiB` publish / `8 MiB` download capture, propagating `X-Ladybird-Artifact-Origin` / `X-Ladybird-Artifact-Sensitive` `sensitive_source` taint provenance into `UnkernelSandboxMCP` and arming the Egress Guard) + `open_artifact_preview` (rendering interactive offline previews at loopback `/preview/<token>` under strict `connect-src 'none'` CSP, integrated with the air-gapped Linux `aarch64` Wasm `UnkernelSandboxMCP` server via 6 sandbox tools), `"$artifact:<id>"` & zero-copy `"$artifact_handle:<id>"` handoff in `call_page_tool`, Downloads MCP (`list_downloads`, `wait_for_download`, `capture_download_artifact`, `manage_download`) with `ladybird://downloads*` SSE subscriptions, runtime `RequestServer` interception (`add_network_rule`, `list_network_rules`, `clear_network_rules`) and SSRF/DNS-rebinding `on_authorize_network_access` guard (with exclusive exemption for `/preview/<token>`), `async/await`-capable `eval_js` (`10 s` timeout), `MCPContentShield` anti-injection sanitization (strips invisible Unicode Tags/BiDi/zero-width/soft-hyphen/Braille-blank/variation chars & `<!-- ... -->`/`--!>` HTML comments and attaches per-response `security_envelope.boundary_nonce` and `injection_risk_signals`), sandboxed remote site manifest inspection (`inspect_site_manifests` for `/llms.txt`, `/agents.txt`, `/skills.txt`, `/prompts.md` with `credentials: omit`, `redirect: manual`, and strict `untrusted_remote_site` boundary), input synthesis (`wheel`, coordinate `click`/`hover`, `drag`/`press_key` modifiers, `type_text` keyboard mode), Upload Directory listing (`list_upload_files`), browser notification & download buffer/wait/SSE resource subscriptions (`list_notifications`, `wait_for_notification`, `ladybird://notifications*`, `ladybird://downloads*`), diagnostics, reusable flows (`22` step actions including `call_page_tool`, `capture_tab_artifact`, `open_artifact_preview`, and `login_with_credential`), unpacked extensions, Agent Skills (`4`, including built-in `ladybird-agentic-guide` seeded on first profile init), Blind Credential Vault (`3`), per-tab 5-mode access (`Blocked`/`ReadOnly`/`SameOrigin`/`WebMCPOnly`/`Full` locking onto committed origin and auto-blocking privileged `about:`/`resource:` URLs) plus `--mcp-container-policies` per-container ceilings, `--mcp-webmcp-only` privacy mode, **Cross-Tab / Egress Taint Guard**, Pause/Resume Kill Switch, TOCTOU-guarded native Qt approvals, expanded `about:welcome` onboarding + `mcpAutoStart`, live **`about:agent`** Shield console, and `document.modelContext` / `navigator.modelContext` WebMCP page tools, plus a robot agent tab badge (`ChromeIcon::Agent`) and purple `"Ephemeral"` badge.
2. **Per-Page Agent Skills (`Skills` and `about:skills`, SEP-2640)**: Persistent disk-backed `SKILL.md` skills (`SkillStore`, `SkillTypes`, `SkillsUI`) with YAML frontmatter, URL match hints on `TabInfo`, SHA-256 digests, symlink/traversal guards, starter templates (`youtube`, `youtube-studio`, `google-maps`, `google-search`, `linkedin`), and SEP-2640 `skills/list`, `skills/get`, `resources/read`, and `resources/directory/read`.
3. **Blind Credential Vault and MCP Security Policies (`Vault` and `about:vault`)**: Encrypted credential storage (`VaultStore`, `VaultTypes`, `VaultUI` using AES-256-GCM + Windows DPAPI / PBKDF2 / `master.key`), RFC 6238 TOTP generation, origin & container pinning, `<input type="password">` + form-action guards, active-document-change taint quarantine, secret scrubbing, and CLI policy flags (`--mcp-allowed-domains`, `--mcp-blocked-domains`, `--mcp-allowed-containers`, `--mcp-allow-eval-js`, `--mcp-disable-eval-js`, `--mcp-disable-webmcp`, `--mcp-allow-skill-write`, `--mcp-max-tabs`, `--mcp-vault-passphrase`).
4. **Declarative Browser Automation (`Automation` and `about:flows`)**: A persistent JSON flow store (`FlowStore` under `<data_dir>/flows/`), state-machine executor (`FlowRunner`), browser-based `about:flows` builder (`FlowsUI`), and an external Node.js Engine Protocol v1 adapter ([`Tools/e2e-ladybird-engine/README.md`](../Tools/e2e-ladybird-engine/README.md)).
5. **Native Manifest V3 (`MV3`) Extensions and `declarativeNetRequest` (`DNR`)**: A native unpacked extension registry (`ExtensionStore`), content-script and adblock orchestrator (`ExtensionManager`) feeding `Web::ContentBlocker`, the `about:extensions` management page (`ExtensionsUI`), three bundled extensions, and Windows CryptoAPI / Authority Information Access (`AIA`) TLS chain fallback in `RequestServer`.
6. **Native Tab Containers (`ContainerStore`, `BrowsingSession`, `UI/Qt`)**: Persistent multi-account tab containers (`personal`, `work`, `banking`, `shopping`, `agent`, plus custom containers) with isolated cookies, DOM storage, SQLite databases, `FileDownloader` transfers, HTTP caches, `WorkerAgentManager` session routing, `SessionStore` v13 persistence, and Qt tab visual badges/menus (`open_tab` defaults to an ephemeral `agent-ephemeral-*` container when unfiltered, or the first listed container when `--mcp-allowed-containers` is set).
7. **Real-Time WebRTC Media, Segmented `MP4` Tab Recording & Web Compat**: Windows Media Foundation (`WMF`) camera capture, H.264 / VP8 Media Foundation Transform (`MFT`) encoding, Windows Audio Session API (`WASAPI`) capture and recovery, Rust `webrtc` media/ICE transport, sequential `MP4` tab recording with speaker diarization (`TabRecorder` and `SpeakerTimeline`), persisted `about:settings` UA presets (`Chrome Windows Desktop`), `Location.ancestorOrigins`, `StorageManager.persist/persisted`, `CredentialsContainer`/`PublicKeyCredential` availability, `Navigator` protocol handler validation, and speculative parser CSP nonce/integrity propagation.

*Architectural rationale:* These layers share a single host controller (`WebView::Application`) so extensions can bundle reusable automation flows and filter lists, MCP agents can invoke flows and WebMCP tools inside the user's authenticated session, and W3C WebDriver detection (`navigator.webdriver`) remains `false` outside external WebDriver sessions.

---

## 2. Terminology, Process Topology, and Platform Support

### 2.1 Glossary of Ladybird-Internal Terms

- **`Hub` (`Services/Hub` and `WebView::Application`)**: The privileged browser backend layer that owns browsing sessions, tab view state, helper process lifetimes, content blockers, and profiles.
- **`WebContent` (`WebContentClient` / `WebContentPage`)**: The per-session / per-site renderer process executing the DOM, `LibJS`, layout/painting, `Web::ContentBlocker` (Rust `adblock`), and `WebDriverConnection`. `WebContentClient` and `WebContentPage` are the Hub-side IPC client and view bindings.
- **`WebUI`**: Ladybird's internal bridge connecting privileged `about:*` HTML/JS pages (such as `about:flows` and `about:extensions`) to C++ handlers (`FlowsUI`, `ExtensionsUI`) via `ladybird.sendMessage`.
- **`BackingStores` and `AnonymousBuffer`**: Shared-memory pixel/data buffers (`AnonymousBuffer`) passed across IPC between processes to present rendered frames cleanly or push compiled content-blocker lists.
- **`WebDriverConnection`**: The in-renderer script and synthetic-input executor shared by external W3C WebDriver clients and internal `MCP` / `Automation` / `Extensions` commands.
- **`VERIFY(...)` and `MUST(...)`**: Core assertion macros (`AK`) that remain active in release builds and abort the process immediately on failure.
- **`Lagom`**: Build prefix used for Ladybird's cross-platform host libraries (`lagom-webview.dll`, `lagom-mcp.dll`, etc.).

### 2.2 Multi-Process Topology

Depending on the host OS, Ladybird runs `Services/Hub` either as a separate helper executable (`LADYBIRD_HUB_IN_OWN_PROCESS` enabled on Linux and macOS in `UI/CMakeLists.txt`) or linked directly into the Qt UI executable (`UI/Qt/Application.cpp` implementing `Hub::ApplicationHost` and instantiating `Hub::Application` / `WebView::Application` over an in-memory `IPC::TransportHandle::create_pair()` on Windows and BSDs). Both modes use the same `HubServer.ipc` / `HubClient.ipc` Inter-Process Communication (`IPC`) protocol.

```mermaid
flowchart TB
  subgraph BrowserHost["UI and Hub Layer (Unsandboxed on Windows)"]
    UI["Qt UI Process (UI/Qt/Application, BrowserWindow, Tab, MCPBanner, TabRecorder)"]
    HUB["Hub / WebView::Application (Services/Hub + LibWebView/Application)"]
    MCP["Embedded MCPServer (127.0.0.1:7331 /mcp JSON-RPC 2.0)"]
    FLOWS["Automation (FlowStore + FlowRunner)"]
    EXT["Extensions (ExtensionStore + ExtensionManager)"]
    UI <-->|"HubServer.ipc / HubClient.ipc"| HUB
    HUB --- MCP
    HUB --- FLOWS
    HUB --- EXT
  end

  subgraph CoreServices["Network, Graphics, and Audio Helpers"]
    REQ["RequestServer (libcurl + OpenSSL + Windows CryptoAPI/AIA fallback)"]
    COMP["Compositor (Skia + ANGLE on Windows + Rust compositor_core)"]
    IMG["ImageDecoder"]
    AUD["AudioServer (WASAPI capture & playback recovery on Windows)"]
  end

  subgraph ContentAndRTC["Renderer and Real-Time Media Processes"]
    WC["WebContent (DOM, LibJS, WebDriverConnection, ContentBlocker)"]
    WRTC["WebRTCClient (Rust webrtc crate + Tokio, sandboxed on Linux/macOS)"]
  end

  HUB -->|"Manages processes, content blockers, and tab state"| REQ
  HUB -->|"Spawns per browsing session / site"| WC
  HUB <-->|"execute_script / execute_async_script / perform_actions"| WC
  WC -->|"BackingStores / display lists"| COMP
  WC -->|"Resource loads"| REQ
  WC -->|"Image decode handles"| IMG
  WC <-->|"WebRTCClientServer.ipc / WebRTCClientClient.ipc"| WRTC
  WC <-->|"Audio streams"| AUD
  UI -->|"Tab snapshot + WASAPI loopback & mic -> WMF MP4 (Windows)"| UI
```

### 2.3 Key Hosting Facts and Module References

- **In-process Hub (Windows and BSDs)**: `UI/Qt/Application.cpp` hosts `Hub::Application` in-process and links `hubservice` when `!LINUX && !APPLE`. On Windows (`if(WIN32)`), the Qt target links `LibDevTools` and `LibMCP` directly; `Libraries/LibWebView/CMakeLists.txt` also links `LibDevTools` and `LibMCP` as `PRIVATE` dependencies of `LibWebView` (covering BSD builds transitively). On Windows, running `Ladybird.exe` locks `lagom-webview.dll` and `lagom-mcp.dll`, so browser processes must be terminated before relinking. In headless mode, the in-process Hub bypasses Qt UI bindings.
- **Out-of-process Hub (Linux and macOS)**: `UI/Qt/Application.cpp` spawns the `Hub` executable over a Mach port pair (macOS) or `AF_LOCAL` `socketpair` (Linux). `Services/Hub/main.cpp` spawns a `UIExitWatcher` thread (`kqueue` on macOS/BSD, `pidfd_open` on Linux) that currently has no Windows implementation (`FIXME`).

| Subsystem | Windows | Linux | macOS |
| :--- | :--- | :--- | :--- |
| Hub hosting | In-process (`UI/Qt`) | Out-of-process (`Hub`) | Out-of-process (`Hub`) |
| Process sandbox (`WebContent` / `WebRTCClient`) | Unsandboxed (`SandboxUnimplemented`) | Seccomp + Landlock | Seatbelt |
| TLS fallback (`RequestServer`) | OpenSSL + `CURLSSLOPT_NATIVE_CA` + CryptoAPI/AIA | OpenSSL + AIA | OpenSSL + AIA |
| Audio backend (`AudioServer`) | WASAPI (capture + device-loss reopen) | PulseAudio / PipeWire / platform | CoreAudio |
| WebRTC Video TX / RX | WMF H.264/VP8 TX + WMF/FFmpeg RX | No WMF TX; FFmpeg RX | No WMF TX; FFmpeg RX |
| `TabRecorder` (`MP4`) | Supported (`Q_OS_WIN` + WMF) | Unsupported (returns error popup) | Unsupported (returns error popup) |

Module documentation:

- [LibMCP Module README](../Libraries/LibMCP/README.md)
- [Automation Module README](../Libraries/LibWebView/Automation/README.md)
- [Extensions Module README](../Libraries/LibWebView/Extensions/README.md)
- [e2e Engine Protocol Adapter README](../Tools/e2e-ladybird-engine/README.md)

---

## 3. Embedded MCP Server and WebMCP Phase 1

The embedded `LibMCP` server (`Libraries/LibMCP/MCPServer.cpp`) binds exclusively to `127.0.0.1` (default port `7331` when launched with `--mcp`) and delegates actions through `MCP::MCPDelegate`, implemented by `WebView::Application` (`Libraries/LibWebView/Application.cpp`).

### 3.1 Tool Surface (`71` Tools + `9` Protocol Methods + SSE Push + HTTP Artifact Bus)

1. **Tabs, Containers, and Navigation (12)**: `list_tabs`, `get_active_tab`, `list_containers`, `create_container`, `open_tab`, `migrate_tab_container`, `switch_tab`, `close_tab`, `navigate`, `reload`, `go_back`, `go_forward`.
2. **DOM, Input, Notifications, Network, and Diagnostics (27)**: `get_accessibility_tree`, `get_dom_tree`, `get_page_source`, `find_elements`, `click` (supports `@ref`/`selector`/`element_id`, viewport `(x, y)` coordinates, `button`, `click_count`, and `modifiers`), `type_text` (supports `use_keyboard` trusted keyboard dispatch), `get_page_snapshot` (assigns compact `@e1` handles across open `shadowRoot` trees and same-origin frames until DOM replacement or navigation, prioritizes visible open modals/dialogs, supports optional `root_selector`, and provides `diff: true` delta mode against a per-tab baseline cache), `get_page_markdown` (`root_selector`, `main_content_only`, `include_links`, `include_images`, `max_chars`), `press_key` (supports `modifiers`), `scroll`, `wheel`, `hover` (supports viewport `(x, y)` coordinates), `drag` (coordinate/delta support, interpolated steps/duration, and `modifiers`), `upload_file`, `list_upload_files`, `select_option`, `wait_for`, `list_notifications`, `wait_for_notification`, `get_console_logs`, `get_network_requests`, `capture_network_response` (captures buffered response payloads up to `2 MiB/req` / `16 MiB/tab` into `art-*` artifacts with secret scrubbing and `sensitive_source` provenance), `add_network_rule`, `list_network_rules`, `clear_network_rules` (runtime `RequestServer` `NetworkInterceptStore` rules), `eval_js` (supports `await` / returned Promises up to `10 s`), `take_screenshot`.
3. **Automation Flows (8)**: `list_flows`, `get_flow`, `save_flow`, `delete_flow`, `run_flow`, `list_flow_runs`, `get_flow_run`, `cancel_flow_run`.
4. **Extensions (6)**: `list_extensions`, `install_unpacked_extension`, `set_extension_enabled`, `reload_extension`, `remove_extension`, `inject_extension`.
5. **WebMCP, Site Manifests, Artifacts & Preview (7)**: `list_page_tools`, `call_page_tool` (resolves `"$artifact:<id>"` text/JSON and `"$artifact_handle:<id>"` zero-copy local App Mode artifact handles directly in the browser), `inspect_site_manifests`, `capture_tab_artifact` (`markdown`, `text`, `webmcp_tool`, or binary PNG `screenshot`), `list_tab_artifacts`, `clear_tab_artifacts`, `open_artifact_preview` (renders an interactive loopback preview `/preview/<token>` under strict `connect-src 'none'` CSP; backed by the `GET/POST /mcp/artifacts` HTTP Artifact Bus, `3 MiB` publish cap, propagating `X-Ladybird-Artifact-Origin` and `X-Ladybird-Artifact-Sensitive` taint provenance).
6. **Downloads MCP (4)**: `list_downloads`, `wait_for_download`, `capture_download_artifact` (captures completed download payloads up to `8 MiB` into the artifact store without exposing host filesystem paths), `manage_download`.
7. **Agent Skills & Resources (4 + Protocol/SSE)**: `list_skills`, `read_skill`, `save_skill`, `delete_skill`, plus JSON-RPC methods `ping`, `server/discover`, `skills/list`, `skills/get`, `resources/list`, `resources/subscribe`, `resources/unsubscribe`, `resources/read` (skills + `ladybird://notifications*` + `ladybird://downloads*`), `resources/directory/read`, and `GET /mcp` SSE notifications `notifications/resources/updated` & `notifications/message` across `ladybird://notifications*` and `ladybird://downloads*` (`ladybird://downloads`, `ladybird://downloads/container/<id>`, `ladybird://downloads/<id>`) (`protocolVersion` `"2025-03-26"` or `"2026-07-28"`).
8. **Blind Credential Vault (3)**: `list_credentials`, `fill_credential`, `login_with_credential` (`TabInfo` exposes `container_id`, `mcp_access_mode`, `matching_skills`, and `matching_credentials`).

### 3.2 Per-Tab Access Modes, Container Policies, Kill Switch, Content Shield, and Native Approvals

- **Per-tab 5-mode monotonic capability lattice (`MCPCapabilitySet` & `WebView::MCPAccessMode`) & Per-Container Ceilings (`--mcp-container-policies`)**: User-opened tabs and new tabs from local-authority `about:flows` runs start in `Blocked` (`0`). `MCPBanner` (`QComboBox`), `about:agent`, and the tab context menu (`"MCP Access"`) switch between `Blocked` (`0`), `ReadOnly` (`1`), `SameOrigin` (`2`), `WebMCPOnly` (`4`), and `Full` (`3`). `Application::effective_tab_capabilities` intersects the tab's `MCPAccessMode` bitmask (`ReadDOM`, `ReadMetadata`, `MutateDOM`, `Navigate`, `ReadWebMCP`, `CallWebMCP`, `EvalJS`, plus monotonic `pin_origin`) with `--mcp-container-policies` and global flags (`--mcp-webmcp-only`, `--mcp-disable-eval-js`, `--mcp-disable-webmcp`), so e.g. `ReadOnly ∩ WebMCPOnly` yields read-only WebMCP (`webmcp_read_only`) with zero privilege escalation. `--mcp-container-policies "<container>=<mode>,..."` applies default/ceiling policies per container (falling back from `agent-ephemeral-*` to `agent`), rejecting `blocked` containers from `open_tab` / `migrate_tab_container` and clamping tab reads/mutations cleanly. Tabs opened via `open_tab` (defaulting to an ephemeral `agent-ephemeral-*` container when unfiltered — in-memory cookies & web storage; HTTP disk cache governed by non-private `RequestServer` policy — or the first allowed container when `--mcp-allowed-containers` is set) or MCP `run_flow` (`open_new_tab: true` with `require_mcp_permission = true`) inherit their container's policy (`Full` by default) and display the robot indicator badge (`ChromeIcon::Agent`) in `UI/Qt/TabBar`; the Hub applies the mode before publishing the new view to Qt.
- **Pause/Resume Kill Switch (`MCPBanner` -> `MCPServer::set_paused`)**: Immediately cancels active MCP `FlowRunner` runs, pending approvals, `MCPViewQueue` commands, and waits; blocks `tools/call` (`isError: true`), `skills/*`, `resources/read`, and `resources/directory/read` (`-32001`); and suppresses SSE broadcasts while keeping the loopback server, active SSE streams/subscriptions, `resources/list`/`subscribe`/`unsubscribe`, and egress taint state alive for inspection or resumption.
- **Anti-injection sanitization (`Libraries/LibWebView/MCPContentShield.{h,cpp}`)**: Readout tools (`get_page_snapshot`, `get_page_source`, `get_dom_tree`, `get_accessibility_tree`, `get_console_logs`, `list_page_tools`, `list_notifications`, `wait_for_notification`, and `ladybird://notifications*`) strip invisible Unicode Tags (`U+E0000..U+E007F`), BiDi overrides, and zero-width characters; `get_page_source` also strips `<!-- ... -->` comments and wraps HTML in `framed_source`, attaching `security_envelope` (`untrusted_content: true`, `boundary_nonce`, `stripped_invisible_chars`, `stripped_html_comments`, `injection_risk_signals`). `get_page_snapshot` additionally filters near-zero-opacity (`<= 0.01`), tiny-font (`<= 0.1px`), `color === backgroundColor`, and far off-screen CSS decoy elements.
- **Native Qt human-in-the-loop approvals (`UI/Qt/Tab` -> `Hub` -> `Application::request_mcp_user_approval`)**: `upload_file`, `fill_credential` (`password`/`totp`), `login_with_credential`, `install_unpacked_extension`, egress guard confirmations, and every `call_page_tool` execution prompt via `QMessageBox` (`60 s` fail-closed timeout; fails closed immediately when no interactive UI handler is attached, unless `--mcp-auto-approve` is explicitly enabled in `--headless` mode and logged to `about:agent`).
- **Private & privileged tab exclusion**: `ViewImplementation::set_mcp_access_mode`, `find_allowed_mcp_view`, `find_automation_view`, `list_allowed_tabs`, `active_allowed_tab`, `MCPBanner`, `Tab` context menus, `FlowsUI`, `SkillsUI`, and `VaultUI` reject private views (`IsPrivate::Yes`) and privileged internal pages (`about:*` other than `about:blank`, and `resource:*`); committing a navigation to a privileged `about:` URL revokes MCP access automatically.
- Each view uses a serial `MCPViewQueue` in `Application`: commands dispatch into `WebDriverConnection` under a `35 s` single-shot `in_flight_timer` (exceeding WebContent's `30 s` script timeout). On timeout, revocation, or view close, `Application` calls `ViewImplementation::cancel_webdriver_content_command` so `m_webdriver_input_command_running` resets cleanly and queued commands do not wedge `WebDriverConnection`.
- **`navigator.webdriver` preservation**: `Services/WebContent/WebDriverConnection.cpp` enables `page.set_is_webdriver_active(true)` and disables pop-up blocking only inside `set_session_config` (invoked by external W3C WebDriver clients). Internal MCP, Flow, and Extension scripts leave `navigator.webdriver === false`.

### 3.3 Main World vs. Isolated World and WebMCP Phase 1

Unlike browser isolated worlds (separate JS global and prototype environments where Chrome/Firefox extensions run), both injected extension scripts and the WebMCP Phase 1 shim execute via `WebDriverConnection` inside the page's **Main World** (the same `window`, `document`, and prototypes used by webpage scripts) and arrive asynchronously over IPC.

- **Injection condition**: `inject_webmcp_shim_if_needed` injects `mcp_webmcp_shim_js` on `http:` and `https:` MCP-allowed, non-private tabs. The JS shim itself exposes `document.modelContext` and `navigator.modelContext` (`registerTool`, `unregisterTool`, `provideContext`, `clearContext`) only in Secure Contexts (`window.isSecureContext`, `https:`, `localhost`, `127.0.0.1`, or `[::1]`).
- **Declarative forms & safety annotations**: Scans `document` and open `shadowRoot` trees for `form[toolname]` (synthesizing JSON Schemas from `form.elements` and dispatching `toolactivated`) and forces `untrustedContentHint: true` on all discovered page tools. Page-supplied `readOnlyHint`, `consequentialHint`, and `destructiveHint` values remain metadata: every execution requires native `CallWebMCP` authority and `request_mcp_user_approval`, while caller `confirm_consequential` self-approvals are ignored. Each inspection is bound to an active document and a single-use renderer ticket; the browser and WebContent recheck the document ID before execution, and the shim verifies the exact registration or form and its execution metadata.

```mermaid
sequenceDiagram
  participant Agent as External MCP Agent
  participant Server as MCPServer (127.0.0.1:7331)
  participant App as WebView::Application
  participant UI as Qt Approval Dialog (or Headless Gate)
  participant Page as WebContent Document (Main World)

  App->>Page: inject_webmcp_shim_if_needed (HTTP/HTTPS, MCP-allowed, non-private)
  Note over Page: Exposes document.modelContext and navigator.modelContext on Secure Contexts
  Agent->>Server: POST /mcp list_page_tools(tab_id, include_declarative)
  Server->>App: MCPDelegate::list_page_tools
  App->>Page: execute_script to window.__ladybirdWebMCP.listTools(...)
  Page-->>Agent: Imperative tools + declarative form[toolname] schemas (untrustedContentHint: true)
  Agent->>Server: POST /mcp call_page_tool(tab_id, name, arguments)
  Server->>App: MCPDelegate::call_page_tool
  App->>Page: Inspect tool in the current document and bind registration to a single-use ticket
  alt consequentialHint, destructiveHint, or Egress Guard active
    App->>UI: request_mcp_user_approval (60 s fail-closed; --mcp-auto-approve in --headless only)
    UI-->>App: Approved / Rejected
    App->>App: Re-check pause, permission, quarantine, document ID & URL
  end
  App->>Page: Dispatch with the document ID; verify the ticket and registration before invocation
  Page-->>Agent: Async Promise result or safety rejection wrapped with security_envelope
```

### 3.4 CLI Flags and Security Controls

| Flag | Default | Effect | Source |
| :--- | :--- | :--- | :--- |
| `--mcp [port]` | Disabled unless `--mcp` is passed or persisted `mcpAutoStart` is enabled in GUI mode (skipped for test/WebDriver runs); uses `7331` if port omitted | Starts embedded `MCPServer` on `127.0.0.1` | `Libraries/LibWebView/Application.cpp`, `Options.h` |
| `--mcp-token <token>` | 32 random bytes (64 hex chars, printed to stdout) | Overrides the generated Bearer token | `Libraries/LibWebView/Application.cpp` |
| `--mcp-upload-dir <directory>` | Browser Upload Directory (`<Videos>/Ladybird Uploads` by default) | Overrides the browser setting and confines `upload_file` to `<directory>` with symlink checks | `Libraries/LibWebView/Options.h`, `Application.cpp` |
| `--mcp-allow-extension-install` | `false` | Enables `install_unpacked_extension` over MCP (`about:extensions` remains enabled in UI) | `Libraries/LibWebView/Options.h`, `Application.cpp` |
| `--mcp-allow-skill-write` | `false` | Enables `save_skill` / `delete_skill` over MCP (`about:skills` remains enabled in UI) | `Libraries/LibWebView/Options.h`, `Application.cpp` |
| `--mcp-vault-passphrase <pass>` | Unset (falls back to `LADYBIRD_VAULT_PASSPHRASE` / OS key) | Derives AES-256-GCM vault key with PBKDF2-HMAC-SHA256 | `Libraries/LibWebView/Vault/VaultStore.cpp` |
| `--mcp-allowed-containers <csv>` | Unfiltered (`open_tab` defaults to ephemeral `agent-ephemeral-*`; when set, omitting `container_id` selects the first listed container) | Restricts MCP view lookup, `open_tab`, and MCP `open_automation_tab` to listed container IDs | `Libraries/LibWebView/Options.h`, `Application.cpp` |
| `--mcp-container-policies <spec>` | Unset | Sets per-container MCP mode defaults & ceilings (`<container>=blocked|read_only|same_origin|webmcp_only|full`); falls back from `agent-ephemeral-*` to `agent` | `Libraries/LibWebView/Vault/VaultTypes.cpp`, `Application.cpp` |
| `--mcp-allowed-domains <csv>` | Unfiltered | Domain allowlist (`*.domain.com`) enforced on `open_tab`, `navigate`, `FlowRunner`, and view lookups | `Libraries/LibWebView/Vault/VaultTypes.cpp`, `Application.cpp` |
| `--mcp-blocked-domains <csv>` | Unset | Domain denylist (`*.domain.com`, trailing-dot tolerant) taking precedence over allowlist | `Libraries/LibWebView/Vault/VaultTypes.cpp`, `Application.cpp` |
| `--mcp-allow-private-network` | `false` | Opt-in to allow navigation to localhost/private/internal SSRF addresses not explicitly listed in `--mcp-allowed-domains` | `Libraries/LibWebView/Vault/VaultTypes.cpp`, `Options.h` |
| `--mcp-allow-eval-js` | `false` (`eval_js` disabled by default) | Re-enable `eval_js` (`async/await` up to `10 s`) and MCP `run_flow` `eval` steps (does not gate WebMCP `call_page_tool`) | `Libraries/LibWebView/Options.h`, `Application.cpp`, `FlowRunner.cpp` |
| `--mcp-disable-eval-js` | `false` (effective policy starts disabled via `!mcp_allow_eval_js \|\| mcp_disable_eval_js`) | Explicitly forces `eval_js` and MCP `run_flow` `eval` steps disabled (overrides `--mcp-allow-eval-js`) | `Libraries/LibWebView/Options.h`, `Application.cpp`, `FlowRunner.cpp` |
| `--mcp-disable-webmcp` | `false` (WebMCP `call_page_tool` enabled by default with document-ID pinning & approval gates) | Disables WebMCP `call_page_tool` independently of `eval_js` | `Libraries/LibWebView/Options.h`, `Application.cpp` |
| `--mcp-webmcp-only` | `false` | Forces `webmcp-only` privacy mode (advertising only `list_tabs`, `get_active_tab`, `list_page_tools`, `call_page_tool`) | `Libraries/LibWebView/Options.h`, `Libraries/LibMCP/MCPServer.cpp` |
| `--app-manifest <path>` | Unset | Launches Ladybird in App Mode using the specified `ladybird-app.json` manifest (with `--account <slug>` isolation) | `Libraries/LibWebView/AppMode/`, `Application.cpp` |
| `--mcp-disable-screenshots` | `false` | Blocks `take_screenshot` and MCP `FlowRunner` `screenshot` steps (DOM-only visual defense) | `Libraries/LibWebView/Options.h`, `Application.cpp`, `FlowRunner.cpp` |
| `--mcp-redact-screenshot-media` | `false` | Enforces `redact_media: true` on `take_screenshot` (hides `<img>`, `<picture>`, `<video>`, `<canvas>`, `<svg>`, CSS background images) | `Libraries/LibWebView/Options.h`, `Application.cpp` |
| `--mcp-auto-approve` | `false` | `--headless` mode only (ignored with warning in GUI): auto-approves uploads, blind vault credentials, every `call_page_tool`, egress decisions, and extension installs (recorded in `about:agent` audit log) | `Libraries/LibWebView/Options.h`, `Application.cpp` |
| `--mcp-max-tabs <count>` | `16` (`>= 1`) | Caps concurrent MCP-accessible tabs for `open_tab` and MCP `open_automation_tab` | `Libraries/LibWebView/Options.h`, `Application.cpp` |
| `--user-agent-preset <name>` | Persisted `Settings.json` preset | Overrides User-Agent preset (including `Chrome Windows Desktop`, configurable in `about:settings`) | `Libraries/LibWebView/UserAgent.cpp`, `Settings.cpp` |

---

## 4. Declarative Automation (`Automation` and `Tools/e2e-ladybird-engine`)

- **Engine (`Libraries/LibWebView/Automation/`)**: `FlowTypes` defines 22 step actions (including `upload_file`, `wait_for_download`, `capture_download_artifact`, `call_page_tool`, `capture_tab_artifact`, `open_artifact_preview` with `last_artifact_id` chaining, and `login_with_credential`), 7 locator strategies (`css`, `xpath`, `role`, `label`, `placeholder`, `text`, `test_id` — 6 DOM/ARIA locators traverse open `shadowRoot` trees while `xpath` evaluates against `document`), flow provenance `source` (`"user"`, `"mcp"`, `"extension:<id>"`, `"unknown"`), `nth` bounded to `0..1000`, and single-pass `{{var}}` substitution. `FlowStore` persists flows under `<data_dir>/flows/` (or instance storage directory), returns an error from `delete_flow` when missing, caps run history at `max_in_memory_runs = 50`, and prunes evicted run JSONs and `_step_*.png` screenshots from disk. `FlowRunner` executes steps asynchronously against the browser-configured Upload Directory (default `<Videos>/Ladybird Uploads`, configurable in `about:flows` / `about:settings` or `--mcp-upload-dir`); `reload` checks for `about:` error pages, `extract`, `eval`, `call_page_tool`, `screenshot`, `capture_download_artifact`, `capture_tab_artifact`, and `upload_file` (`save_as`) populate `record.outputs` and `runtime_vars` (marking `extract`, `eval`, and `call_page_tool` keys as tainted in `tainted_runtime_vars` so `FlowRunner` blocks them in `upload_file` paths, cross-origin `open` navigations, and sensitive step fields), and when `require_mcp_permission` is set, `FlowRunner` enforces MCP domain policy, container policy, `max_tabs`, `--mcp-disable-eval-js`, and Vault secret taint quarantine, while MCP flow results are scrubbed via `scrub_mcp_tool_result`.
- **Built-in UI (`about:flows`)**: `FlowsUI` (`Libraries/LibWebView/WebUI/FlowsUI.cpp`) connects `Base/res/ladybird/about-pages/flows.html` directly to `FlowStore`, `FlowRunner`, and the Upload Directory (`Settings`), displaying provenance (`User`, `MCP`, `Extension`, or `Unknown`) and keeping it on edits. The UI confirms external flows and the runner enforces MCP policy for `"mcp"` and `"unknown"`, including edits of saved definitions. Local-authority runs open tabs in `Blocked` mode.
- **External harness adapter ([`Tools/e2e-ladybird-engine/README.md`](../Tools/e2e-ladybird-engine/README.md))**: Translates `e2e` Engine Protocol v1 (`Content-Length`-framed JSON-RPC over `stdio`) to HTTP `POST /mcp` calls using `LADYBIRD_MCP_URL` and `LADYBIRD_MCP_TOKEN` (requiring `--mcp-allow-eval-js` on Ladybird for `data-e2e-ref` stamping and DOM helpers), delegating `setInputFiles` to `upload_file`, and returning `STALE_REF`, `NOT_FOUND`, or `NOT_ACTIONABLE` diagnostics.

---

## 5. Native MV3 Extensions, DNR, and `RequestServer` TLS

- **Manifest & Storage (`Libraries/LibWebView/Extensions/`)**: `ExtensionStore` manages unpacked extensions (loaded directly from local folders) in `<data_dir>/extensions/registry.json` (`schema_version: 1`) and `<data_dir>/extensions/storage/<id>.json`. Parses MV3 `content_scripts`, `action`, `declarative_net_request.rule_resources`, and the custom `ladybird` manifest block (`id`, `flows`, `filter_lists`).
- **Path Safety**: `resolve_safe_extension_file_path` (`ExtensionTypes.cpp`) rejects disallowed relative paths (absolute paths, `\`, `:`, `.`, `..`, NUL bytes), checks every directory segment with `FileSystem::is_link`, canonicalizes with `FileSystem::real_path`, enforces containment under the extension root, and requires `FileSystem::is_regular_file`.
- **Execution & Content Blocking (`ExtensionManager`)**:
  - `CanonicalTraversable::did_activate_history_entry` (post-commit, `document_start` + WebMCP shim) and `WebContentPage::did_finish_loading` (`document_end` / `document_idle`) trigger `ExtensionManager::did_start_load` / `did_finish_load`, executing scripts in the page's Main World via `execute_script` with an IIFE receiving `(browser, ladybirdExt)` backed by a read-only `storage.local.get` snapshot.
  - Translates DNR `"block"` and `"allow"` (`@@` exception prefix) rules (`urlFilter`, `requestDomains`, `initiatorDomains`, `excludedInitiatorDomains`, mapped `resourceTypes`) plus raw `ladybird.filter_lists` adblock syntax (`$options`, `##` cosmetic hiding selectors) into `Application::load_content_blocker_lists()` -> `Web::ContentBlocker`.
  - Bundled extensions in `Tools/`: `example-extension` (`ladybird-page-inspector`), `extensions/table-enhancer` (`ladybird-table-enhancer`), and `extensions/youtube-clean-and-adblock` (`ladybird-youtube-clean-adblock`).
- **Windows TLS Chain Validation (`Services/RequestServer/`)**: `CURL.cpp` sets `CURLOPT_SSL_OPTIONS` to `CURLSSLOPT_NATIVE_CA` when no custom certificate path is configured. When OpenSSL encounters missing local issuer errors (`X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, `X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT`, or `X509_V_ERR_SELF_SIGNED_CERT_IN_CHAIN`), `AIA.cpp` falls back to `verify_chain_with_windows_cryptoapi` (`CertGetCertificateChain` with cached revocation + `CERT_CHAIN_POLICY_SSL`) alongside HTTP Authority Information Access (`AIA`) intermediate CA fetching.

---

## 5.5 Native Tab Containers (`ContainerStore`, Engine Isolation, Hub IPC, and Qt UI)

- **Registry (`Libraries/LibWebView/ContainerStore.{h,cpp}`)**: Persists `TabContainer { id, name, color }` entries in `<profile.paths().config>/Containers.json`, seeding five defaults (`personal`, `work`, `banking`, `shopping`, `agent`) on first load and exposing validation (`is_valid_container_id`, `is_valid_container_color`), creation, deletion, and `ContainerStoreObserver`.
- **Engine Isolation (`BrowsingSession`, `CookieJar`, `WorkerAgentManager`, `RequestServerManager`, `WebView::Application`)**:
  - Each active `container_id` resolves lazily to a distinct non-private `BrowsingSession` backed by `<profile.paths().data>/Containers/<id>/Ladybird.db` (cookies, localStorage/sessionStorage/IDB) and `<profile.paths().data>/Containers/<id>/Permissions.json`.
  - `CookieJar::TransientStorage` filters live cookie change broadcasts by `m_owner_jar` pointer identity so cookie updates never cross containers.
  - `WorkerAgentManager::post_broadcast_channel_message` and `WebWorkerClient` isolate `BroadcastChannel` and `SharedWorker` coordination by `session_id` rather than `IsPrivate`.
  - `RequestServerManager` isolates site HMAC keys by `container_id` and scopes RequestServer HTTP caches under `RequestServer/Containers/<id>`.
- **Hub IPC, Qt UI, Persistence & MCP**:
  - `Services/Hub` (`HubClient.ipc` / `HubServer.ipc`) synchronizes `TabContainerInfo`, `containers_changed`, `create_container`/`delete_container`, and per-view `container_id` across in-process and out-of-process Hub builds.
  - `UI/Qt` provides right-click on the `+` new-tab button, Ladybird menu -> *New Container Tab*, tab context menu -> *Reopen in Container*, duplicate-tab preservation, colored tab accent stripes/tooltips (`TabBar`), and `SessionStore` schema v13 (`SessionTabs.container_id`) persistence across restart/reopen.
  - `LibMCP` exposes `container_id` and `mcp_access_mode` on `TabInfo`, accepts optional `container_id` in `open_tab`, and resolves omitted `container_id` alongside persistence/cleanup rules as follows:

| Aspect | Behavior |
| :--- | :--- |
| **`open_tab` default (`container_id` omitted)** | `--mcp-allowed-containers` unset -> creates/reuses an ephemeral `agent-ephemeral-*` container; `--mcp-allowed-containers` set -> selects the first listed allowed container ID |
| **Web state vs. HTTP cache & session restore** | Ephemeral containers store cookies & web storage in memory, yet initialize with `IsPrivate::No`, so `RequestServer` HTTP disk cache may persist per network/cache configuration; Qt `SessionStore` v13 also writes `container_id` when restoring tabs |
| **`DELETE /mcp` cleanup postcondition** | Clears the session's ephemeral container ID and removes ephemeral containers that have zero remaining active views; any ephemeral container with open tabs keeps its session alive until closed or migrated |

---

## 5.6 Ladybird App Mode (`AppMode` & Reference Examples)

- **Runtime (`Libraries/LibWebView/AppMode/`)**: Turns `ladybird-app.json` manifests (`--app-manifest`, `--account`) into isolated desktop applications with deterministic loopback ports, per-account browser profiles and SQLite KV (`AppStore.db`), text & `Range`-capable binary jailed FS (`/__ladybird_fs/`), zero-copy cross-tab artifact delivery (`/__ladybird_artifacts/<id>` + `window.ladybirdApp.artifacts.*`), airgapped offline WASM support (`permissions.network: "offline"` + `crossOriginIsolated`), `--mcp-webmcp-only` / `mcp.access = "webmcp-only"`, isolated service tabs (`services` + `FlowRunner` origin pinning) with native UI consent (`permissions.dynamicServices`), real-time `EventSource` SSE push (`GET /__ladybird_events`), inbound webhooks (`POST /__ladybird_webhook/<triggerId>`), native 5-field Cron triggers (`cronExpr`), and `async/await` `tabs.eval`. See [App Mode Documentation](AppMode.md) and [Meta/ladybird-app.py](../Meta/ladybird-app.py).
- **Reference Apps (`Examples/`)**: `AgenticNotesApp`, `BashWorkbenchApp`, `AudioStudioApp`, `SalesCRMApp`, `OfflineWasmAnalyzerApp`, `Win32SandboxApp`, and [FlowStudioApp](../Examples/FlowStudioApp/README.md) (visual workflow studio v1.0 with Worker sandbox, secrets vault, recorder, auto-heal, FlowPacks, and 9 WebMCP tools).

---

## 5.7 Runtime `RequestServer` Interception & SSRF Policy

- **`Services/RequestServer/NetworkIntercept.{h,cpp}` (`NetworkInterceptStore`)**: Supports up to 128 runtime rules (`block`, `fulfill` up to 2 MiB body, `modify_headers`) synchronized from `WebView::Application` over `RequestServerControl.ipc` (`set_network_intercept_rules`) and exposed to MCP via `add_network_rule`, `list_network_rules`, and `clear_network_rules`.
- **MCP SSRF & DNS-Rebinding Guard (`Libraries/LibWebView/Vault/VaultTypes.cpp`, `RequestServer` `on_authorize_network_access`)**: `mcp_host_is_private_or_internal` and `RequestServer`'s resolved-IP authorization hook (`on_authorize_network_access`) block RFC1918, CGNAT (`100.64.0.0/10`), link-local/metadata (`169.254.0.0/16`), IPv4/IPv6 loopback, and `.localhost`/`.local`/`.internal`/`.home.arpa` targets unless `--mcp-allow-private-network` or an explicit `--mcp-allowed-domains` pattern permits them — with a strict, exclusive exemption for Ladybird's own loopback `/preview/<token>` artifact preview origin/path so offline `open_artifact_preview` dashboards render cleanly even when private networks are blocked.

---

## 5.8 Closed-Loop Downloads, Artifact Bus & Air-Gapped Sandboxes (`UnkernelSandboxMCP` & `Win32SandboxMCP`)

- **End-to-End Air-Gapped Data Analysis Pipeline (`DownloadStore` -> HTTP Artifact Bus -> `Tools/UnkernelSandboxMCP/server.mjs` -> `open_artifact_preview`)**:
  1. **Capture (`LibMCP` + `DownloadStore`)**: Agents wait on native downloads via `wait_for_download`, `ladybird://downloads*` SSE subscriptions, or FlowRunner `wait_for_download` / `capture_download_artifact`, capturing downloads (up to `8 MiB`), tab artifacts (`capture_tab_artifact`), or buffered HTTP response payloads (`capture_network_response`, bounded to `2 MiB/req` and `16 MiB/tab`, purged on Vault taint) into memory-held `art-*` entries without exposing arbitrary host filesystem paths.
  2. **HTTP Artifact Bus (`GET/POST /mcp/artifacts`)**: Exposes Bearer-authenticated artifact fetch (`GET /mcp/artifacts/<id>`) and publish (`POST /mcp/artifacts`, up to `3 MiB`) over the loopback MCP server, emitting `X-Ladybird-Artifact-Origin` and `X-Ladybird-Artifact-Sensitive` provenance headers and arming the Cross-Tab / Egress Guard in `read_tab_artifact` when reading sensitive artifacts.
  3. **Air-Gapped Linux Wasm Sandbox (`Tools/UnkernelSandboxMCP/server.mjs`, `6` Tools)**: Exposes `sandbox_status`, `sandbox_mount_ladybird_artifacts`, `sandbox_exec`, `sandbox_read_output`, `sandbox_publish_output`, and `sandbox_reset`. Runs inside an offline Linux `aarch64` Wasm kernel (`0` `eth0`, `0` host filesystem mounts) with read-only artifact mounts under `/mnt/artifacts/by-label/<name>` and an Alpine Copy-on-Write image packing `python3`, `sqlite3`, `jq`, `pdftotext`, `Pillow`, `openpyxl`, `pandas`, and `numpy`, while propagating sticky `sensitiveTainted` provenance (`sensitive_tainted` in `status()`/`readOutput()`, `X-Ladybird-Artifact-Sensitive: true` on `publishOutput()`, cleared in `reset()`).
  4. **Air-Gapped Win32/Win16 x86→Wasm Sandbox (`Tools/Win32SandboxMCP/server.mjs`, `6` Tools) + `Examples/Win32SandboxApp/`**: Exposes `win32_status`, `win32_mount_ladybird_artifacts`, `win32_run`, `win32_read_output`, `win32_publish_output`, and `win32_reset`. Executes untrusted PE/NE binaries inside MIT-licensed `vgrichina/berrry-wine` compiled to WebAssembly (`0` network access, `0` arbitrary host FS mounts, `LADYBIRD_MCP_TOKEN` stripped from the guest child environment) under a confined VFS (`C:\in` / `C:\out`) while preserving sticky `sensitive_tainted` provenance and rendering Win32 desktop PNG frames that can be inspected zero-copy inside offline App Mode (`Examples/Win32SandboxApp`, `$artifact_handle:<id>`).
  5. **Isolated Offline Preview (`open_artifact_preview`)**: Publishes sandbox-generated HTML/SVG/PNG/JSON reports back into the Artifact Bus and opens them at loopback `/preview/<token>` in a sandboxed view with strict `connect-src 'none'` CSP (`airgapped_csp: true`), exempt from SSRF blocking.

---

## 6. Real-Time Media, WebRTC, and Segmented `MP4` Tab Recording

- **MediaCapture & AudioServer WASAPI**:
  - `WindowsMediaFoundationCamera.cpp` shares hardware cameras (`CameraHub` / `SharedCameraSession`) via async `IMFSourceReader`, converting `RGB32`, `ARGB32`, `NV12`, and `YUY2` samples into `BGRx8888`.
  - `Services/AudioServer/AudioDevicesWasapi.cpp`, `RecordStreamWasapi.cpp`, and `PlaybackStreamWasapi.cpp` implement WASAPI endpoint enumeration, hot-plug notifications (`IMMNotificationClient`), float32 auto-conversion with mix-format fallback, capture-loss recovery, and default render device reopening.
- **WebRTC (`Libraries/LibWebRTC/Rust/`, `Services/WebRTCClient/`, `Libraries/LibWeb/WebRTC/`)**:
  - Rust `webrtc` service caps resources (256 PeerConnections, 1,024 transceivers / senders / data channels), restricts Interactive Connectivity Establishment (`ICE`) to IPv4 UDP (`Udp4`), filters privileged STUN/TURN ports (`< 1024` except `53`, `80`, `443`), resolves hostnames via renderer `ResolveHost` (bypassing initialization deferral for `InitTransport` and RTP Synchronization Source `SSRC` lookups), applies Multicast DNS (`mDNS`) host obfuscation unless Microphone permission is granted, strips non-mDNS/`ssltcp` candidates, and registers `video/rtx` Retransmission Payload Types (`RTX`/`FID`) after default interceptors.
  - `video_rx.rs` implements out-of-order RTP sequence reassembly (`SeqUnwrapper`, 128-packet buffer) and depacketization for VP8, VP9, H.264 (caching `STAP-A` `SPS`/`PPS` parameter NALUs), and AV1 (`OBU` assembly).
  - `RTCPeerConnection` handles 48 kHz Opus audio TX/RX with Root-Mean-Square Voice Activity Detection (`RMS VAD`), Windows-only WMF H.264/VP8 video TX encoding, and WMF (Windows H.264) / FFmpeg video RX decoding.
- **`TabRecorder` and `SpeakerTimeline` (`UI/Qt/TabRecorder.cpp`, `Libraries/LibMediaCodecs/SpeakerTimeline.cpp`)**:
  - Windows-only (`Q_OS_WIN`) recording via toolbar `RecordButton` or `Ctrl+Shift+R`. Enables CPU backing stores (`set_recording_active`), samples frames up to `1920x1080` on a `Qt::PreciseTimer`, composites cursor/click indicators, mixes WASAPI loopback + microphone signed 16-bit little-endian (`S16LE`) `48 kHz` stereo PCM, and writes sequential `MP4` batches (`part_NNN.mp4`, `part_NNN.speakers.json`, `session.json`, `concat.txt`) inside `<recordings_dir>/<session_id>/` (rotating every `300 s` by default via `batch_duration_seconds`, configurable across presets `0`–`900 s` where `0` disables duration-based rotation) using `WindowsMediaFoundationMp4Recorder` (Multi-Threaded Apartment `MTA` COM `IMFSinkWriter`, H.264 + AAC) so completed parts persist if the session aborts unexpectedly.
  - `SpeakerTimeline` coalesces WebRTC activity and fallback WASAPI VAD turns using hardcoded Spanish speaker labels (`"Yo"` for local microphone, `"Asistente N"` for remote speakers), dropping segments `< 150 ms` (unless all raw segments are `< 150 ms`) and merging gaps `<= 500 ms`.

---

## 7. Security Model, Verified Risks, and Test Coverage

### 7.1 Hardened P0 Fixes and Remaining Architectural Risks

The P0 and Sprint 2 P1 hardening fixes resolve the critical audit findings across commits `81bb5684`–HEAD:

- **Private-tab isolation (`LibMCP` / `LibWebView` / `UI/Qt` / `Extensions`)**: `ViewImplementation::is_mcp_access_allowed`, `set_mcp_access_allowed`, `find_allowed_mcp_view`, `find_automation_view`, `list_allowed_tabs`, `active_allowed_tab`, `FlowsUI::send_state`, `BrowserWindow` (`MCPBanner`), `Tab` (`MCP Access`), `RemoteView`, and `Hub::Application::open_automation_view` enforce `IsPrivate::No`. `ExtensionManager::collect_combined_filter_rules(IsPrivate)` and separate normal/private content-blocker buffers in `Application` enforce `allow_in_private` for DNR/adblock rules too.
- **MCP/HTTP, WebDriver & Upload hardening (`LibHTTP` / `LibMCP` / `LibWebView` / `WebContent`)**: `HttpRequest::from_raw_request` keeps `64 KiB` header limits while accepting up to `4 MiB` request bodies; `MCPServer` validates `Mcp-Session-Id` (`404` on mismatch) and caps concurrent active connections at `64` (`503`); `MCPViewQueue` uses a `35 s` command timeout with `ViewImplementation::cancel_webdriver_content_command` and safe `WebDriverConnection::run_command` superseding; `validate_mcp_upload_path` rejects `\r`/`\n`, UNC paths, and OS Ladybird profile dirs, `Application::upload_file` resolves `<input type="file">` (including via Shadow DOM upload triggers) within `effective_upload_directory()`, and `WebDriverConnection::element_send_keys_impl` enforces a `512 MiB` file size cap; `mcp_webmcp_shim_js` freezes `modelContext`/`api` (`Object.freeze`) and defines `document.modelContext`/`navigator.modelContext` `configurable: false`.
- **Extensions/DNR safety**: `ExtensionStore::set_last_error` supports `notify_observers = false` (eliminating `collect_combined_filter_rules` / `sync_bundled_flows` re-entrancy), `install_unpacked` rejects conflicting directory IDs, `sync_bundled_flows` rejects unowned `FlowStore` ID collisions, and `translate_dnr_ruleset_to_adblock_rules` validates domains and strips `\r`/`\n`/`$`/`##` injections.
- **WASAPI, WMF & `TabRecorder` (`AudioServer` / `LibMediaCodecs` / `UI/Qt`)**: `PlaybackStreamWasapi` and `RecordStreamWasapi` eliminate uninitialized `GetMixFormat`, fatal `VERIFY` format panics, `channel_volumes` races, detached render threads, and capture-thread self-deletion UAF. `WindowsMediaFoundationCamera` guards odd-dimension `NV12` bounds with `Checked<size_t>`, `WindowsMediaFoundationVideoEncoder` bounds `OutputTypeNeeded` renegotiation (`<= 4` attempts), `WindowsMediaFoundationVideoDecoder::ThreadData` releases `m_mutex` before completion callbacks (guarded by `m_callback_mutex`), and `TabRecorder` swaps `m_recorder` atomically during batch rotation, eliminates `< 1 ms` audio busy-spin, propagates worker errors via `handle_worker_failure`, and bounds `start()` init waits (`10 s`).
- **Windows AIA & WebRTC endpoint hardening (`RequestServer` / `LibWebRTC`)**: `AIA.cpp` filters non-public HTTP AIA URLs and enforces Subject Alternative Name presence after Windows CryptoAPI fallback; `service.rs` filters remote ICE candidates targeting ports `< 1024` (other than `53`, `80`, `443`) or link-local/unspecified/broadcast/multicast endpoints.

- **WebRTC (`RTCPeerConnection` / `LibWebRTC`)**: `RTCPeerConnection::finalize()` performs GC-safe native teardown (deactivating outgoing audio/video `FrameSink` objects, closing native connections, clearing decoders and pending request tables, and unregistering IDs without dereferencing swept GC siblings), and remote RTP video/audio packet reception allocates `FixedArray<u8>` fallibly on OOM.

Remaining hardening / P2 architectural risks:

| Severity | Subsystem | Verified Hazard and Location |
| :--- | :--- | :--- |
| **High (`P1`)** | `LibMCP` (`upload_file`) | On Windows, `FileSystem` inspects reparse points and `validate_mcp_upload_path` validates path components, though `FileSystem::real_path` itself returns an absolute path and path validation runs prior to `WebContent` file open (`WebDriverConnection`). `upload_file` confines uploads to `effective_upload_directory()` (default `<Videos>/Ladybird Uploads`, customizable in `about:flows`/`about:settings`, or locked via `--mcp-upload-dir`). |
| **High (`P1`)** | `Extensions` / WebMCP | Both systems inject asynchronously via `execute_script` into the Main World after commit (no isolated JS world; early `<head>` scripts may run first), and `permissions`/`host_permissions` remain unenforced metadata in JS. (Every `call_page_tool` execution gates behind native Qt `QMessageBox` approval tied to the document and tool registration regardless of page annotations; `FlowRunner` blocks tainted `extract`/`eval` variables in `upload_file` paths and cross-origin `open` navigations.) |
| **Medium (`P2`)** | `WebRTC` / Windows | Windows `WebRTCClient` and `WebContent` are unsandboxed (`SandboxUnimplemented.cpp`). |

### 7.2 Verification Suites (Provenance & Scope)

| Test Binary / Suite | Scope / Verified Count | Command / Scope Covered |
| :--- | :---: | :--- |
| `TestLibWebView` (`TestContainers`) | `2/2` (Windows) | `./Build/release/bin/TestLibWebView[.exe] --suite TestContainers` — `ContainerStore` defaults/persistence and per-container `BrowsingSession`/`CookieJar` isolation |
| `TestLibWebView` (`TestExtensions`) | `9/9` (Windows) | `./Build/release/bin/TestLibWebView[.exe] --suite TestExtensions` — paths/symlinks, URL patterns, manifests, store, injection, DNR translation |
| `TestLibWebView` (`TestMCPAutomation`) | `35/35` (Windows, uses `FakeMCPDelegate` + direct store/shield helpers) | `./Build/release/bin/TestLibWebView[.exe] --suite TestMCPAutomation` — Auth/Host/Origin guards, 71 schemas (incl. `capture_network_response`, `get_page_snapshot` `diff: true`, and `22` flow actions) + SSE & resource subscriptions (`ladybird://notifications*`, `ladybird://downloads*`), HTTP Artifact Bus (`X-Ladybird-Artifact-Origin` / `X-Ladybird-Artifact-Sensitive` provenance) & `open_artifact_preview` CSP, Downloads MCP, SEP-2640 protocol, flows/extensions, agentic/WebMCP roundtrips, upload path validation, Skills (`ladybird-agentic-guide` built-in seeding/preservation), Blind Vault/TOTP/quarantine, MCP policies (`--mcp-container-policies`), monotonic `MCPCapabilitySet` lattice, `agent-ephemeral-*` allowlists, `$artifact:<id>` / `$artifact_handle:<id>` resolution, SSRF private-network blocking (`mcp_ssrf_private_network_policy` + `/preview/<token>` exemption), `--mcp-webmcp-only` privacy gate, `MCPContentShield` anti-injection & nonce, pause kill switch, `on_mcp_tool_audit` hook, `take_screenshot` visual `security_envelope` & `redact_media`, `inspect_site_manifests` boundary, ephemeral/custom containers & live `migrate_tab_container`, UA/upload/`mcpAutoStart` settings |
| `TestLibWebView` (`TestAppMode`) | `16/16` (Windows) | `./Build/release/bin/TestLibWebView[.exe] --suite TestAppMode` — Manifest confinement, asset/auth/FS jail, `network: "offline"` airgap + `crossOriginIsolated` headers, SQLite KV & stable ports, account registry, WebMCP shim (`tabs.readMarkdown`/`listTools`/`callTool`) & `webmcp-only`, binary FS `Range`, `/__ladybird_artifacts/<id>` zero-copy binary artifact delivery & guards, service tabs/notifications/flows/triggers, dynamic services, inbound webhooks, SSE `/__ladybird_events`, native 5-field Cron, dynamic service consent hook |
| `TestLibWebView` (`TestAutomationFlows`) | `12/12` (Windows) | `./Build/release/bin/TestLibWebView[.exe] --suite TestAutomationFlows` — IDs, `source` preservation during edits, legacy fallback, roundtrip JSON, template var extraction, `{{var}}`, locator escaping, `upload_file` + `wait_for_download`/`capture_download_artifact` + `call_page_tool`/`capture_tab_artifact`/`open_artifact_preview`/`login_with_credential` validation and roundtrip + Shadow DOM script, `FlowStore` persistence |
| `TestLibWebView` (`TestDownloadStore` & `TestDownloadSegmentation`) | `12/12` + `14/14` (Windows) | `./Build/release/bin/TestLibWebView[.exe] --suite TestDownloadStore` & `--suite TestDownloadSegmentation` — Download lifecycle state tracking, container scoping, byte limits, and segmented range/download persistence |
| Closed-loop & `UnkernelSandboxMCP` E2E / Red-Team Suites | `4` Python suites (`29/29` adversarial checks) | `e2e_part_a_closed_loop_preview.py`, `e2e_part_b_downloads_flows_sse.py`, `e2e_mcp_downloads_to_unkernel.py`, `adversarial_suite_4_unkernel.py` — End-to-end verification of downloads SSE, HTTP Artifact Bus, air-gapped Linux Wasm execution, `/preview/<token>` CSP isolation, and SSRF bypass prevention |
| `TestRequestServer` & `TestLibRequests` | `81/81` + `2/2` (Windows) | `./Build/release/bin/TestRequestServer[.exe]` & `./Build/release/bin/TestLibRequests[.exe]` — AIA TLS fallback, Alt-Svc, cookies, disk cache waiters, export/import, network usage, proxy pinning, timing, site binding |
| `TestLibWebView` (`TestOmnibox`) | `79/79` (Windows baseline) | `./Build/release/bin/TestLibWebView[.exe] --suite TestOmnibox` — URL, history, and `about:` WebUI suggestions (`about:agent`, `about:skills`, `about:vault`, `about:flows`, `about:extensions`) |
| `TestUIQt` (all Windows Qt suites) | `270/270` (Windows baseline) | `./Build/release/bin/TestUIQt[.exe]` — Qt chrome, session store schema v13 + `container_id` persistence (`TestSessionStore` `114/114`), snapshot storage (`61/61`), site settings, `TabRecorder` |
| `TestLibMedia` (`TestWindowsMediaFoundationEncode.cpp`) | `11` test cases (compiled on `WIN32`) | `./Build/release/bin/TestLibMedia[.exe] --suite TestWindowsMediaFoundationEncode` — WMF H.264/VP8, camera sharing, `SpeakerTimeline`, `WindowsMediaFoundationMp4Recorder` |
| `Tests/LibWeb/Text/input/WebRTC/*.html` | `17` text tests | PeerConnection lifecycle, audio/video loopback, mDNS obfuscation, permissions, RTX/FID, transforms |
| `Tests/LibWebView/test-webmcp-approval.mjs` | `4` cases | `node --test Tests/LibWebView/test-webmcp-approval.mjs` — renderer approval tickets, document and registration replacement, and declarative action changes |
| `Examples/FlowStudioApp/tests/test_flowstudio.mjs` | `19/19` | `node Examples/FlowStudioApp/tests/test_flowstudio.mjs` — pipeline execution, branching, loops, retries, Worker sandbox, encrypted secrets, approvals, cron, recorder, FlowPacks, auto-heal, zero-`innerHTML` & `es`/`pt` i18n parity |
| `Meta/test_app_mode_e2e.py` | `7/7` (Windows live E2E) | `python Meta/test_app_mode_e2e.py` — Manifest validation + live E2E across `BashWorkbenchApp`, `webmcp-only` boundary, `AppRuntime` lifecycle, `AudioStudioApp`, `SalesCRMApp`, and `FlowStudioApp` |
| `Tools/e2e-ladybird-engine/test/engine-protocol.test.mjs` | `1` unit pass + `1` optional integration test (`E2E_REPO_PATH`) | `node --test Tools/e2e-ladybird-engine/test/engine-protocol.test.mjs` — Protocol framing + mocked MCP engine roundtrip (when `E2E_REPO_PATH` is set, the optional integration test runs the compiled `e2e` client/transport against `startMockMcpServer()` rather than a live Ladybird process) |
