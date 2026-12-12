# BareUI Native CPU Frontend (`LadybirdBareUI`)

`LadybirdBareUI` is an optional, zero-Qt native desktop browser frontend for Ladybird built on [BareUI](https://github.com/MauricioPerera/bareui) (`UI/BareUI/Rust`) and wired directly into Ladybird's multi-process engine (`Services/Hub`, `LibWebView`, `LibWeb`, `LibJS`, `LibMCP`, `LibDevTools`, `RequestServer`, `Compositor`, `ImageDecoder`).

It is built alongside Ladybird's existing Qt frontend when `-DLADYBIRD_ENABLE_BAREUI=ON` is enabled, producing the `LadybirdBareUI` executable (`ladybird-bareui` CMake target).

---

## Architecture

The frontend splits strictly into two layers separated by a C ABI boundary:

1. **Rust UI Shell (`UI/BareUI/Rust`)**: Compiled into the `bareui_ladybird_ui` static library (`staticlib` + `rlib`, Rust `edition = "2024"`). All immediate-mode UI layout, widgets, keyboard shortcuts, pixel blitting, and offscreen accessibility/pixel tests live in [`src/app.rs`](../UI/BareUI/Rust/src/app.rs) under `#![deny(unsafe_code)]`. The `extern "C"` FFI boundary lives exclusively in [`src/ffi.rs`](../UI/BareUI/Rust/src/ffi.rs) and [`include/bareui_ladybird_ui.h`](../UI/BareUI/Rust/include/bareui_ladybird_ui.h).
2. **C++ Hub Bridge (`UI/BareUI`)**: [`main.cpp`](../UI/BareUI/main.cpp) invokes `Ladybird::run_bareui_browser` in [`Bridge.cpp`](../UI/BareUI/Bridge.cpp) / [`Bridge.h`](../UI/BareUI/Bridge.h), which implements `Hub::ApplicationHost` (`BareUIApplicationHost`) and `IPC::ConnectionToServer<HubClientEndpoint, HubServerEndpoint>` (`BareUIHubConnection`).

```mermaid
flowchart LR
  subgraph RustShell["Rust BareUI Shell (UI/BareUI/Rust)"]
    APP["LadybirdBareUIApp<br/>#![deny(unsafe_code)]<br/>(src/app.rs)"]
    FFI["C ABI FFI Layer<br/>BareUICallbacks / push_*<br/>(src/ffi.rs)"]
    APP <--> FFI
  end

  subgraph CppBridge["C++ Bridge (UI/BareUI/Bridge.{h,cpp})"]
    HOST["BareUIApplicationHost<br/>(Hub::ApplicationHost)"]
    CONN["BareUIHubConnection<br/>(HubClientEndpoint / HubServerEndpoint)"]
    AUDIT["BareUIMCPAuditObserver<br/>(in-process Hub)"]
    CONN --- HOST
    CONN --- AUDIT
  end

  subgraph Engine["Ladybird Multi-Process Engine"]
    HUB["Services/Hub<br/>(Hub::Application + LibWebView)"]
    MCP["LibMCP<br/>(127.0.0.1 /mcp HTTP + SSE)"]
    DT["LibDevTools"]
    WC["WebContent<br/>(DOM, LibJS, Layout)"]
    REQ["RequestServer"]
    COMP["Compositor<br/>(CPU Shared Backing Stores)"]
    IMG["ImageDecoder"]
  end

  FFI <-->|"bareui_ladybird_ui.h<br/>C ABI callbacks & pushes"| CONN
  CONN <-->|"HubServer.ipc / HubClient.ipc"| HUB
  HUB --- MCP
  HUB --- DT
  HUB --> WC
  HUB --> REQ
  WC --> COMP
  WC --> REQ
  WC --> IMG
```

### Threading & Hub Hosting Topology

- **UI Thread & Hub Thread**: `run_bareui_browser` allocates `BareUIAppHandle` via `bareui_ladybird_create`, spawns a dedicated `hub_thread` running `Core::EventLoop` for `Hub::Application` / `BareUIHubConnection`, and blocks the main thread inside `bareui_ladybird_run(ui_handle, "Ladybird (BareUI)", 1280, 800)`. UI callbacks dispatch asynchronously onto the Hub event loop through `BareUIHubConnection::LiveHandle::dispatch` (which guards `conn`/`loop` with `std::mutex` and invokes the target on the Hub thread via `deferred_invoke`), while Hub updates push into `UiStateHandle` (`Arc<Mutex<SharedState>>`) and wake BareUI through its `Waker` (including `bareui_ladybird_push_quit` if Hub exits first).
- **In-Process Hub (Windows & BSDs)**: On platforms where `LINUX` and `APPLE` are not set, `UI/BareUI/CMakeLists.txt` links `hubservice` directly into `LadybirdBareUI` over an `IPC::TransportHandle::create_pair()` channel, and attaches `BareUIMCPAuditObserver` (`WebView::MCPAuditObserver`) to stream live MCP audit entries to the drawer.
- **Out-of-Process Hub (Linux & macOS)**: When `LINUX OR APPLE` is true, `UI/BareUI/CMakeLists.txt` defines `LADYBIRD_HUB_IN_OWN_PROCESS`, and `BareUIHubConnection` communicates over IPC with the standalone `Hub` helper executable.

---

## Zero-Qt CPU Backing Store Pipeline

[`UI/BareUI/CMakeLists.txt`](../UI/BareUI/CMakeLists.txt) explicitly disables all Qt code generation (`CMAKE_AUTOMOC OFF`, `CMAKE_AUTORCC OFF`, `CMAKE_AUTOUIC OFF`) and links `bareui_ladybird_ui` directly into `LadybirdBareUI` without Qt dependencies.

Frame presentation avoids GPU surfaces and GPU-to-CPU readback end-to-end:

1. **Host & Compositor Capability Negotiation**:
   - `BareUIApplicationHost` returns empty values for `platform_presentation_gpu_device()` and `platform_presentation_drm_format_modifiers()`.
   - On initialization, `BareUIHubConnection` calls `async_notify_compositor_gpu_presentation_unavailable()`.
   - Whenever a view is created or activated (`open_tab_internal`, `view_open_new_view`, `app_open_view_in_new_tab`, `set_active_view_internal`), `BareUIHubConnection` sends:
     - `async_view_set_hosts_remote_layer(view_id, false)`
     - `async_view_set_presents_from_cpu_memory(view_id, true)`
2. **Shared-Memory `BGRA8888`/`BGRx8888` Rasterization**:
   - `Compositor` rasterizes directly into shareable CPU `Gfx::SharedImageBuffer` bitmaps (`BGRA8888` premultiplied) managed per tab by `WebView::PageBackingStores` (`view_install_backing_stores`, `view_add_backing_stores`, `view_retire_backing_stores`, `view_present_backing_store`, `view_keep_front_backing_store_as_backup`, `view_clear_backup_backing_store`, `view_clear_backing_stores`).
3. **Zero-Readback Strided Blit into BareUI**:
   - In `BareUIHubConnection::view_present_backing_store`, `slot.backing_stores.present(...)` swaps the front backing store and releases the prior bitmap ID via `async_release_backing_store`.
   - Reading `slot.backing_stores.displayed_frame()` returns `shared_image_buffer->bitmap_if_present()`.
   - `bareui_ladybird_push_tab_frame` copies the row-strided pixel buffer (`width`, `height`, `pitch`, `scanline_u8(0)`, `size_in_bytes()`) into a `CpuFrame` and wakes BareUI.
   - `LadybirdBareUIApp::paint` blits the frame directly onto the BareUI surface with `frame.pixels_strided(..., PixelFormat::Bgrx, rect)` (falling back to the tab's dynamic `view_page_background_color_change` color via `self.cached_bg_color` before the first frame arrives).

---

## Building

Enable `-DLADYBIRD_ENABLE_BAREUI=ON` when configuring Ladybird (see [UI/CMakeLists.txt](../UI/CMakeLists.txt)). `UI/BareUI/Rust/.cargo/config.toml` enables `[net] git-fetch-with-cli = true` so Cargo fetches the `bareui` git dependency reliably across environments.

### Windows (MSVC BuildTools + `clang-cl` + Ninja)

Prerequisites (see also [BuildInstructionsLadybird.md](BuildInstructionsLadybird.md#windows)):

- Visual Studio Build Tools (`vcvars64.bat` x64 environment) with Windows SDK
- LLVM / `clang-cl` (`CMakeWindowsPresets.json` configures `CMAKE_C_COMPILER=clang-cl` and `CMAKE_CXX_COMPILER=clang-cl`)
- CMake 3.30+, Ninja, `pkg-config` (`choco install pkgconfiglite -y`), and Git
- Rust toolchain (`rustup`, supporting Rust `edition = "2024"`)

From a Visual Studio x64 Build Tools shell (or after calling `vcvars64.bat`) at the repository root:

```powershell
cmake --preset Release -DLADYBIRD_ENABLE_BAREUI=ON
ninja -C Build/release ladybird-bareui ladybird_build_resource_files WebContent RequestServer ImageDecoder Compositor Hub
```

The executable is written to `Build\release\bin\LadybirdBareUI.exe` alongside `WebContent.exe`, `RequestServer.exe`, `ImageDecoder.exe`, and `Compositor.exe`.

> [!NOTE]
> On Windows, running `LadybirdBareUI.exe` locks shared libraries such as `lagom-webview.dll` and `lagom-mcp.dll` while active; terminate running instances before relinking.

### Linux and macOS

Install Ladybird's platform prerequisites from [BuildInstructionsLadybird.md](BuildInstructionsLadybird.md) plus a Rust toolchain via [rustup](https://rustup.rs/). On Linux, ensure `pkg-config` and `libfontconfig1-dev` (plus a system font package such as `fonts-liberation2`) are installed for `bareui`'s fontconfig integration.

Configure and build with `-DLADYBIRD_ENABLE_BAREUI=ON`:

```bash
cmake --preset Release -DLADYBIRD_ENABLE_BAREUI=ON
ninja -C Build/release ladybird-bareui ladybird_build_resource_files WebContent RequestServer ImageDecoder Compositor Hub
```

> [!NOTE]
> On Linux and macOS, `LadybirdBareUI` compiles with `LADYBIRD_HUB_IN_OWN_PROCESS` and links `libbareui_ladybird_ui.a`. Native OS clipboard sync (`CF_UNICODETEXT`) and the native `<input type="file">` picker (`GetOpenFileNameW`) in `Bridge.cpp` are currently implemented under `#ifdef AK_OS_WINDOWS`.

---

## Running & CLI Flags

Set `LADYBIRD_SOURCE_DIR` to the repository root so Ladybird can locate themes, fonts, and resource files, then launch `LadybirdBareUI`:

```powershell
$env:LADYBIRD_SOURCE_DIR = (Get-Location).Path
.\Build\release\bin\LadybirdBareUI.exe --temporary-profile --mcp=9234 --mcp-token=dev-token https://ladybird.org
```

### Core & Agentic CLI Flags

`LadybirdBareUI` passes arguments to `Hub::Application::create`, sharing Ladybird's `WebView::Application` argument parser ([`Libraries/LibWebView/Application.cpp`](../Libraries/LibWebView/Application.cpp)):

| Flag | Description |
| :--- | :--- |
| `--temporary-profile` | Use an isolated temporary profile directory that is removed on clean shutdown. |
| `--mcp[=<port>]` | Enable the embedded `LibMCP` HTTP/SSE server on `127.0.0.1` (defaults to port `7331` when `<port>` is omitted). |
| `--mcp-token=<token>` | Set the bearer authentication token required by the embedded MCP server. |
| `--devtools[=<port>]` | Enable the embedded Firefox DevTools server on `127.0.0.1`. |
| `--profile <name>` / `--profile-path <path>` | Select a named profile or an explicit self-contained profile directory. |
| `--mcp-allowed-containers <ids>` | Comma-separated allowlist of container IDs accessible to MCP tools. |
| `--mcp-container-policies <spec>` | Comma-separated per-container MCP ceiling policies (e.g. `work=read_only,banking=blocked`). |
| `--mcp-allowed-domains <domains>` / `--mcp-blocked-domains <domains>` | Comma-separated domain allowlist/denylist (`*.domain.com` supported) for MCP navigation. |
| `--mcp-allow-eval-js` / `--mcp-disable-eval-js` | Explicitly enable or keep disabled the `eval_js` MCP tool (disabled by default). |
| `--mcp-webmcp-only` | Restrict MCP to WebMCP-only privacy mode (`list_tabs`, `get_active_tab`, `list_page_tools`, `call_page_tool`). |
| `--mcp-disable-screenshots` | Disable `take_screenshot` and screenshot flow steps for visual prompt-injection hardening. |
| `--force-cpu-painting` | Force CPU painting across renderer/compositor paths. |
| `[url...]` | One or more initial URLs to open as tabs on startup (defaults to `about:newtab`). |

---

## Keyboard Shortcuts

Shortcuts are handled in `LadybirdBareUIApp::ui` (`Shortcut::command` maps to `Ctrl` on Windows/Linux and `Cmd` on macOS):

| Shortcut | Scope | Action |
| :--- | :--- | :--- |
| `Ctrl+T` / `Cmd+T` | Global | Open a new tab (`about:newtab`). |
| `Ctrl+W` / `Cmd+W` | Global | Close the active tab (opens `about:newtab` if it was the last tab). |
| `Ctrl+1` .. `Ctrl+9` | Global | Switch to tab 1..9 in the tab strip. |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Global | Cycle forward / backward through open tabs. |
| `Ctrl+L` / `Cmd+L` | Global | Focus the address bar (`Search or enter URL`). |
| `Ctrl+,` / `Cmd+,` | Global | Open `about:settings` in a new tab (note `about:history`, `about:bookmarks`, and `about:processes` are Qt-only/absent from `LibWebView::WebUI::pages()`). |
| `Ctrl+R` / `Cmd+R` / `F5` | Global | Reload the active tab. |
| `Alt+Left` / `Alt+Right` | Global | Navigate Back / Forward in the active tab. |
| `Ctrl+F` / `Cmd+F` | Global | Open and focus the Find-in-page bar. |
| `Escape` | Global (when overlay active) | Dismiss active Context Menu, Select dropdown, Color picker, Date picker, or Find bar (answering Cancel for modal pickers). |
| `Ctrl+=` / `Ctrl++` | Global | Zoom in (`+1` step). |
| `Ctrl+-` | Global | Zoom out (`-1` step). |
| `Ctrl+0` | Global | Reset page zoom to `100%`. |
| `Ctrl+C` / `Ctrl+X` / `Ctrl+V` | Focused viewport | Copy (`BAREUI_EDIT_COPY`), Cut (`BAREUI_EDIT_CUT`), Paste (`BAREUI_EDIT_PASTE`). |
| `Ctrl+A` / `Ctrl+Z` / `Ctrl+Y` | Focused viewport | Select All, Undo, Redo (`BAREUI_EDIT_SELECT_ALL`, `UNDO`, `REDO`). |
| Navigation & Edit Keys | Focused viewport | `Enter`, `Backspace`, `Delete`, `Tab`, `Escape`, `Home`, `End`, `PageUp`, `PageDown`, Arrow keys, `Ctrl+Left`/`Ctrl+Right` (word navigation), `Space`, and IME text commit. |

---

## Browser & Agent Workflows

### MCP Security Shield & Live Audit Drawer

- **Toolbar Status Pill**: Displays `Enable MCP` when the embedded MCP server is off, `MCP:<port>` when active, or `MCP PAUSED` (danger styling) when paused. Clicking it toggles the `Agent / MCP` side drawer (`300px`).
- **Server & DevTools Controls**: Inside the drawer, inspect or copy the endpoint (`http://127.0.0.1:<port>/mcp` via `Copy URL`), toggle MCP power (`Start MCP` / `Stop MCP`), toggle the immediate `Pause` / `Resume` kill switch (`async_mcp_set_paused`), and toggle embedded DevTools (`Start DevTools` / `Stop DevTools`, showing `DevTools: 127.0.0.1:<port>`).
- **Per-Tab MCP Policy**: Switch the active tab's `MCPAccessMode` between `Blocked` (`0`), `ReadOnly` (`1`), `SameOrigin` (`2`), `Full` (`3`), and `WebMCP` (`4`).
- **Inline HITL Approvals**: Sensitive MCP requests (such as credential fills, file uploads, WebMCP calls, or cross-origin egress) surface an inline banner (`MCP Approval [<action_kind>]: <summary> <details>`) with `Approve` and `Deny` buttons. Pending prompts can also be cancelled by the Hub via `bareui_ladybird_cancel_mcp_approval`.
- **Live Audit Feed**: In in-process Hub builds, `BareUIMCPAuditObserver` pushes recent MCP tool executions (`[outcome] tool_name`, `origin`, `detail`) into `Recent MCP Calls` (retaining up to 40 newest entries).

### Tab Containers

- Click the `Containers` icon button in the navigation toolbar to open the `Containers` drawer.
- Enter a name and click `Create` (or press Enter) to create an isolated container (`blue` default color).
- Click `New Tab` on any container card to open an isolated tab bound to that `container_id` (`create_tab_in_container`), or click `Delete` on custom non-`default` containers.
- When the active tab belongs to a container, the `Agent / MCP` drawer displays `Container: <container_id>`.

### Downloads

- Downloads automatically resolve collision-safe paths inside `Core::StandardPaths::downloads_directory()` (appending ` (1)`..` (999)` if needed) via `app_ask_user_for_download_path` without blocking on save-as prompts.
- Active transfers appear in the status bar (`DL: <filename> <pct>%` or `DL: <N> active`).
- Click the `Downloads` icon button to open the `Downloads` drawer, view progress/completion/error status, and trigger `Pause`, `Resume`, `Cancel`, or `Clear finished`.

### Context Menu & Inline Prompts

- **Right-Click Context Menu Bar**: Secondary-clicking inside the viewport triggers `view_request_context_menu` and displays an inline contextual action bar above the viewport (`Back`, `Forward`, `Reload`, `Copy`, `Cut`, `Paste`, `Select All`, `Open Link`, `Copy Link`, `Open Image`, `Save Image`, `View Source`, `Screenshot`, and `Close`).
- **Form Pickers (`<select>`, `<input type="color">`, `<input type="date">`, `<input type="file">`)**:
  - HTML `<select>` dropdown lists (`optgroup` headers and separators included) render as an inline scrollable picker.
  - `<input type="color">` (`view_request_color_picker`) opens an inline hex `#rrggbb` input with 8 preset swatches and `Apply` / `Cancel` buttons (`async_view_color_picker_update`).
  - `<input type="date">` / `time` (`view_request_date_picker`) opens an inline picker displaying `input_type`, prefilled value, `min` / `max` hints, and `Set` / `Cancel` buttons (`async_view_date_picker_closed`).
  - `<input type="file">` opens the native Windows file picker (`GetOpenFileNameW`).
  - Pressing `Escape` dismisses active Context Menu, Select, Color, Date, or Find overlays cleanly (answering Cancel for modal pickers).
- **Web Notifications, JS Dialogs & Automated Dialog Hooks**:
  - Web Notifications (`notification_show` / `notification_close`, including `replaces_id`) surface an inline banner with `Focus` and `Dismiss` controls (`async_notification_shown`, `async_notification_clicked`, `async_notification_closed`).
  - Site permissions (`Allow once`, `Always`, `Block`), JavaScript `alert` / `confirm` / `prompt` dialogs, and `BeforeUnload` / external URL confirmations (`confirm_prompt`) appear as inline banners.
  - Automated WebDriver/MCP dialog hooks (`view_request_set_prompt_text`, `view_request_accept_dialog`, `view_request_dismiss_dialog`) synchronize pending prompt text and close the matching Rust dialog banner immediately without hanging.
- **Dynamic Background Color, Crash Recovery & Notices**:
  - `view_page_background_color_change` updates the tab's fallback background color (`self.cached_bg_color`) while waiting for the next frame.
  - `view_web_content_crashed` and `view_crash_overlay_state_change` clear stale per-view modal pickers and show an inline crash recovery banner with a direct `Reload tab` action, alongside dismissible error notices (up to 5 queued).

---

## Testing

### Rust UI & Offscreen Pixel / Accessibility Suite

The Rust crate includes offscreen rendering and AccessKit accessibility tests covering `BGRx` frame blitting, dynamic page background colors, crash recovery banners, resize/tab callbacks, MCP approval banners, MCP audit drawer, find-in-page counters, per-tab MCP policies, permission/JS dialog banners (including automated WebDriver/MCP prompt/accept/dismiss hooks), `<select>` dropdowns, `<input type="color">` and `<input type="date">` pickers, Web Notifications, keyboard shortcuts, `Escape` overlay dismissal, downloads controls, context menus, tab audio/mute, containers, DevTools toggle, confirmation prompts, and content-blocking counters:

```powershell
cd UI/BareUI/Rust
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

### Live End-to-End MCP + Rendering Harness (Windows)

Once `LadybirdBareUI.exe` and its helper executables are built under `Build\release\bin\`, run the self-contained offline E2E harness at [`UI/BareUI/Tests/e2e_bareui_mcp.ps1`](../UI/BareUI/Tests/e2e_bareui_mcp.ps1):

```powershell
powershell -ExecutionPolicy Bypass -File UI/BareUI/Tests/e2e_bareui_mcp.ps1
```

This script serves a local HTML fixture over an ephemeral loopback HTTP listener, launches `LadybirdBareUI.exe --temporary-profile --mcp=9244 --mcp-token=e2e-bareui-token`, exercises the live `LibMCP` HTTP JSON-RPC endpoint (`initialize`, `tools/list`, containers, tabs, `get_page_snapshot`, `type_text`, `click`, `eval_js`), captures the Win32 window via `PrintWindow` to verify non-blank rendered pixel diversity, and cleans up the browser process on exit.

---

## Related Documentation

- [UI/BareUI Module README](../UI/BareUI/README.md)
- [Fork Architecture and Capabilities](ForkArchitectureAndCapabilities.md)
- [Ladybird Build Instructions](BuildInstructionsLadybird.md)
- [Process Architecture](ProcessArchitecture.md)
