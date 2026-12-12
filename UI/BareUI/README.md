# UI/BareUI — Native CPU Desktop Frontend for Ladybird

`LadybirdBareUI` is an optional, zero-Qt native desktop shell built with [BareUI](https://github.com/MauricioPerera/bareui) (`UI/BareUI/Rust`) and wired directly to Ladybird's multi-process engine (`Hub`, `LibWebView`, `LibWeb`, `LibJS`, `LibMCP`, `RequestServer`, `Compositor`, `ImageDecoder`).

## Architecture

- **Rust UI shell (`UI/BareUI/Rust`)**: `#![deny(unsafe_code)]` immediate-mode desktop UI in `src/app.rs` plus a C ABI FFI boundary in `src/ffi.rs` and `include/bareui_ladybird_ui.h`, compiled into `bareui_ladybird_ui`.
- **C++ Hub Bridge (`UI/BareUI/Bridge.h`, `UI/BareUI/Bridge.cpp`, `UI/BareUI/main.cpp`)**: implements `Hub::ApplicationHost` and `HubClientEndpoint`/`HubServerEndpoint`, forcing CPU backing stores (`async_view_set_presents_from_cpu_memory(view_id, true)`, `async_notify_compositor_gpu_presentation_unavailable()`) and blitting `BGRA8888`/`BGRx8888` frames directly into BareUI without GPU readback or Qt dependencies.
- **Parallel CMake target (`LADYBIRD_ENABLE_BAREUI`)**: produces `LadybirdBareUI` alongside Ladybird's existing helper executables (`WebContent`, `RequestServer`, `ImageDecoder`, `Compositor`, `Hub`).

## Features

- **Tabbed browsing & navigation**: tab creation/closing/switching (`Ctrl+T`, `Ctrl+W`, `Ctrl+1..9`, `Ctrl+Tab` / `Ctrl+Shift+Tab`), Back/Forward/Reload/Stop (`Alt+Left` / `Alt+Right`, `F5` / `Ctrl+R`), Home, search-engine fallback from the address bar (`Ctrl+L`), `about:settings` shortcut (`Ctrl+,`; note `about:history`, `about:bookmarks`, and `about:processes` are Qt-only/unavailable in `LibWebView::WebUI::pages()`), hover link & tooltip status, tab audio/mute toggle, content-blocking counter in the status bar, dynamic window title, dynamic page background color, dark/light theme toggle, zoom (`Ctrl+=`/`Ctrl+-`/`Ctrl+0`) with status-bar percentage indicator, and find-in-page (`Ctrl+F`) with match counts and `Escape` dismissal.
- **Webpage input, forms & clipboard**: mouse move/click/drag selection, wheel scroll, keyboard & IME text commit, `Ctrl+C/X/V/A/Z/Y`, native Windows `CF_UNICODETEXT` clipboard sync, right-click context menu bar, HTML `<select>` picker, native Windows `<input type="file">` picker, inline `<input type="color">` picker (hex `#rrggbb` input + preset swatches + `Apply`/`Cancel`), inline `<input type="date">` / `time` picker (`input_type`, prefilled value, `min`/`max` hints, `Set`/`Cancel`), and `Escape` dismissal for active overlays/pickers.
- **Agent / MCP Control & Live Audit Drawer**: start/stop or pause/resume the embedded `LibMCP` HTTP server (`MCP:<port>` / `Enable MCP`), toggle embedded DevTools (`Start DevTools` / `Stop DevTools`), copy endpoint URL, adjust per-tab MCP access policies (`Blocked`, `ReadOnly`, `SameOrigin`, `Full`, `WebMCP`), handle inline MCP HITL approval prompts (`Approve` / `Deny`), automated WebDriver/MCP JS dialog hooks (`accept` / `dismiss` / `set_prompt_text`), and inspect live tool-call audit entries.
- **Notifications, Downloads, Containers & inline prompts**: inline Web Notifications banner (`Focus` / `Dismiss` wired to `notification_show` / `notification_close`), isolated Tab Containers manager drawer (create/delete containers, open isolated tabs), collision-safe automatic saving into `Core::StandardPaths::downloads_directory()`, collapsible `Downloads` drawer with progress/Pause/Resume/Cancel/Clear finished controls, inline site permission prompts (`Allow once` / `Always` / `Block`), `BeforeUnload` / external URL confirmation banners, JavaScript dialogs (`alert` / `confirm` / `prompt`), actionable tab crash recovery banner with direct `Reload tab` button, and dismissible error notices.

## Building

Enable `-DLADYBIRD_ENABLE_BAREUI=ON` when configuring Ladybird:

```powershell
cmake --preset Release -DLADYBIRD_ENABLE_BAREUI=ON
ninja -C Build/release ladybird-bareui ladybird_build_resource_files WebContent RequestServer ImageDecoder Compositor Hub
```

## Running

```powershell
$env:LADYBIRD_SOURCE_DIR = (Get-Location).Path
.\Build\release\bin\LadybirdBareUI.exe --temporary-profile --mcp=9234 --mcp-token=dev-token https://ladybird.org
```

## Testing

The Rust UI shell includes an offscreen pixel + accessibility test suite covering frame blitting, dynamic page background colors, crash recovery banners, MCP HITL approval banners, audit drawer, find-in-page, per-tab MCP policies, permission/JS dialog banners (including automated WebDriver/MCP prompt/accept/dismiss hooks), color/date pickers, Web Notifications, keyboard shortcuts, `Escape` overlay dismissal, and download controls:

```powershell
cd UI/BareUI/Rust
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```
