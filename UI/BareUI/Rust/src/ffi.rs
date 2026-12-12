// Copyright (c) 2026-present, BareUI & Ladybird Contributors.
// SPDX-License-Identifier: BSD-2-Clause

use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::sync::Arc;

use bareui::Options;

use crate::app::{ContainerInfo, HostBridge, LadybirdBareUIApp, SelectOptionItem, UiStateHandle};

/// Tab container metadata descriptor mirrored by `BareUIContainerInfo` in `bareui_ladybird_ui.h`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct BareUIContainerInfo {
    pub id: *const c_char,
    pub name: *const c_char,
    pub color: *const c_char,
}

/// Select dropdown option descriptor mirrored by `BareUISelectOption` in `bareui_ladybird_ui.h`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct BareUISelectOption {
    pub id: u32,
    pub label: *const c_char,
    pub selected: bool,
    pub disabled: bool,
    pub is_group_header: bool,
    pub is_separator: bool,
}

/// Callback table mirrored verbatim by `BareUICallbacks` in `bareui_ladybird_ui.h`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct BareUICallbacks {
    pub user_data: *mut c_void,
    pub on_create_tab: Option<unsafe extern "C" fn(*mut c_void, *const c_char)>,
    pub on_close_tab: Option<unsafe extern "C" fn(*mut c_void, u64)>,
    pub on_select_tab: Option<unsafe extern "C" fn(*mut c_void, u64)>,
    pub on_load_url: Option<unsafe extern "C" fn(*mut c_void, u64, *const c_char)>,
    pub on_navigate: Option<unsafe extern "C" fn(*mut c_void, u64, u8)>,
    pub on_resize: Option<unsafe extern "C" fn(*mut c_void, u64, u32, u32, f32)>,
    pub on_mouse_move: Option<unsafe extern "C" fn(*mut c_void, u64, f32, f32)>,
    pub on_mouse_down: Option<unsafe extern "C" fn(*mut c_void, u64, f32, f32, u8)>,
    pub on_mouse_up: Option<unsafe extern "C" fn(*mut c_void, u64, f32, f32, u8)>,
    pub on_wheel: Option<unsafe extern "C" fn(*mut c_void, u64, f32, f32, f32, f32)>,
    pub on_key_event: Option<unsafe extern "C" fn(*mut c_void, u64, u32, bool)>,
    pub on_commit_text: Option<unsafe extern "C" fn(*mut c_void, u64, *const c_char)>,
    pub on_mcp_toggle_pause: Option<unsafe extern "C" fn(*mut c_void, bool)>,
    pub on_mcp_approval_answer: Option<unsafe extern "C" fn(*mut c_void, u64, u64, bool)>,
    pub on_mcp_toggle_enabled: Option<unsafe extern "C" fn(*mut c_void)>,
    pub on_zoom: Option<unsafe extern "C" fn(*mut c_void, u64, i8)>,
    pub on_find_in_page: Option<unsafe extern "C" fn(*mut c_void, u64, *const c_char, i8)>,
    pub on_edit_action: Option<unsafe extern "C" fn(*mut c_void, u64, u8)>,
    pub on_set_tab_mcp_mode: Option<unsafe extern "C" fn(*mut c_void, u64, u8)>,
    pub on_permission_answer: Option<unsafe extern "C" fn(*mut c_void, u64, u64, u8)>,
    pub on_js_dialog_answer: Option<unsafe extern "C" fn(*mut c_void, u64, u8, bool, *const c_char)>,
    pub on_download_action: Option<unsafe extern "C" fn(*mut c_void, u64, u8)>,
    pub on_select_dropdown_answer: Option<unsafe extern "C" fn(*mut c_void, u64, bool, u32)>,
    pub on_context_menu_action: Option<unsafe extern "C" fn(*mut c_void, u64, u8)>,
    pub on_toggle_mute: Option<unsafe extern "C" fn(*mut c_void, u64)>,
    pub on_create_tab_in_container: Option<unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char)>,
    pub on_create_container: Option<unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char)>,
    pub on_delete_container: Option<unsafe extern "C" fn(*mut c_void, *const c_char)>,
    pub on_toggle_devtools: Option<unsafe extern "C" fn(*mut c_void)>,
    pub on_confirm_answer: Option<unsafe extern "C" fn(*mut c_void, u64, u64, bool)>,
    pub on_color_picker_answer: Option<unsafe extern "C" fn(*mut c_void, u64, bool, u32)>,
    pub on_date_picker_answer: Option<unsafe extern "C" fn(*mut c_void, u64, bool, *const c_char)>,
    pub on_notification_action: Option<unsafe extern "C" fn(*mut c_void, u64, u8)>,
    pub on_quit: Option<unsafe extern "C" fn(*mut c_void)>,
}

// SAFETY: The C++ host guarantees `user_data` and callback pointers remain valid and synchronized
// (or dispatch onto Hub's thread/event loop) for the lifetime of `BareUIAppHandle`.
unsafe impl Send for BareUICallbacks {}
// SAFETY: Same lifetime/thread-safety contract as `Send`.
unsafe impl Sync for BareUICallbacks {}

struct FfiBridge {
    cb: BareUICallbacks,
}

fn to_cstring_lossy(s: &str) -> CString {
    match CString::new(s) {
        Ok(c) => c,
        Err(_) => CString::new(s.replace('\0', " ")).unwrap_or_default(),
    }
}

impl HostBridge for FfiBridge {
    fn create_tab(&self, url: &str) {
        if let Some(f) = self.cb.on_create_tab {
            let c_url = to_cstring_lossy(url);
            // SAFETY: `user_data` and `f` are valid per `bareui_ladybird_create` contract; `c_url` outlives the call.
            unsafe { f(self.cb.user_data, c_url.as_ptr()) };
        }
    }

    fn close_tab(&self, view_id: u64) {
        if let Some(f) = self.cb.on_close_tab {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id) };
        }
    }

    fn select_tab(&self, view_id: u64) {
        if let Some(f) = self.cb.on_select_tab {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id) };
        }
    }

    fn load_url(&self, view_id: u64, url: &str) {
        if let Some(f) = self.cb.on_load_url {
            let c_url = to_cstring_lossy(url);
            // SAFETY: Valid host callback and `user_data`; `c_url` is null-terminated and valid for call duration.
            unsafe { f(self.cb.user_data, view_id, c_url.as_ptr()) };
        }
    }

    fn navigate(&self, view_id: u64, action: u8) {
        if let Some(f) = self.cb.on_navigate {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id, action) };
        }
    }

    fn resize(&self, view_id: u64, width: u32, height: u32, scale: f32) {
        if let Some(f) = self.cb.on_resize {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id, width, height, scale) };
        }
    }

    fn mouse_move(&self, view_id: u64, x: f32, y: f32) {
        if let Some(f) = self.cb.on_mouse_move {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id, x, y) };
        }
    }

    fn mouse_down(&self, view_id: u64, x: f32, y: f32, button: u8) {
        if let Some(f) = self.cb.on_mouse_down {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id, x, y, button) };
        }
    }

    fn mouse_up(&self, view_id: u64, x: f32, y: f32, button: u8) {
        if let Some(f) = self.cb.on_mouse_up {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id, x, y, button) };
        }
    }

    fn wheel(&self, view_id: u64, x: f32, y: f32, dx: f32, dy: f32) {
        if let Some(f) = self.cb.on_wheel {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id, x, y, dx, dy) };
        }
    }

    fn key_event(&self, view_id: u64, key_code: u32, is_down: bool) {
        if let Some(f) = self.cb.on_key_event {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id, key_code, is_down) };
        }
    }

    fn commit_text(&self, view_id: u64, text: &str) {
        if let Some(f) = self.cb.on_commit_text {
            let c_text = to_cstring_lossy(text);
            // SAFETY: Valid host callback and `user_data`; `c_text` is valid for call duration.
            unsafe { f(self.cb.user_data, view_id, c_text.as_ptr()) };
        }
    }

    fn mcp_toggle_pause(&self, paused: bool) {
        if let Some(f) = self.cb.on_mcp_toggle_pause {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, paused) };
        }
    }

    fn mcp_approval_answer(&self, view_id: u64, answer_id: u64, allow: bool) {
        if let Some(f) = self.cb.on_mcp_approval_answer {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id, answer_id, allow) };
        }
    }

    fn mcp_toggle_enabled(&self) {
        if let Some(f) = self.cb.on_mcp_toggle_enabled {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data) };
        }
    }

    fn zoom(&self, view_id: u64, delta: i8) {
        if let Some(f) = self.cb.on_zoom {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id, delta) };
        }
    }

    fn find_in_page(&self, view_id: u64, query: &str, direction: i8) {
        if let Some(f) = self.cb.on_find_in_page {
            let c_query = to_cstring_lossy(query);
            // SAFETY: Valid host callback and `user_data`; `c_query` is NUL-terminated for call duration.
            unsafe { f(self.cb.user_data, view_id, c_query.as_ptr(), direction) };
        }
    }

    fn edit_action(&self, view_id: u64, action: u8) {
        if let Some(f) = self.cb.on_edit_action {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id, action) };
        }
    }

    fn set_tab_mcp_mode(&self, view_id: u64, mode: u8) {
        if let Some(f) = self.cb.on_set_tab_mcp_mode {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id, mode) };
        }
    }

    fn permission_answer(&self, view_id: u64, answer_id: u64, outcome: u8) {
        if let Some(f) = self.cb.on_permission_answer {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id, answer_id, outcome) };
        }
    }

    fn js_dialog_answer(&self, view_id: u64, kind: u8, accepted: bool, response_text: &str) {
        if let Some(f) = self.cb.on_js_dialog_answer {
            let c_resp = to_cstring_lossy(response_text);
            // SAFETY: Valid host callback and `user_data`; `c_resp` is NUL-terminated for call duration.
            unsafe { f(self.cb.user_data, view_id, kind, accepted, c_resp.as_ptr()) };
        }
    }

    fn download_action(&self, download_id: u64, action: u8) {
        if let Some(f) = self.cb.on_download_action {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, download_id, action) };
        }
    }

    fn select_dropdown_answer(&self, view_id: u64, accepted: bool, selected_item_id: u32) {
        if let Some(f) = self.cb.on_select_dropdown_answer {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id, accepted, selected_item_id) };
        }
    }

    fn context_menu_action(&self, view_id: u64, action: u8) {
        if let Some(f) = self.cb.on_context_menu_action {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id, action) };
        }
    }

    fn toggle_mute(&self, view_id: u64) {
        if let Some(f) = self.cb.on_toggle_mute {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id) };
        }
    }

    fn create_tab_in_container(&self, url: &str, container_id: &str) {
        if let Some(f) = self.cb.on_create_tab_in_container {
            let c_url = to_cstring_lossy(url);
            let c_id = to_cstring_lossy(container_id);
            // SAFETY: Valid host callback and `user_data`; CStrings live for the call duration.
            unsafe { f(self.cb.user_data, c_url.as_ptr(), c_id.as_ptr()) };
        }
    }

    fn create_container(&self, name: &str, color: &str) {
        if let Some(f) = self.cb.on_create_container {
            let c_name = to_cstring_lossy(name);
            let c_color = to_cstring_lossy(color);
            // SAFETY: Valid host callback and `user_data`; CStrings live for the call duration.
            unsafe { f(self.cb.user_data, c_name.as_ptr(), c_color.as_ptr()) };
        }
    }

    fn delete_container(&self, id: &str) {
        if let Some(f) = self.cb.on_delete_container {
            let c_id = to_cstring_lossy(id);
            // SAFETY: Valid host callback and `user_data`; `c_id` lives for the call duration.
            unsafe { f(self.cb.user_data, c_id.as_ptr()) };
        }
    }

    fn toggle_devtools(&self) {
        if let Some(f) = self.cb.on_toggle_devtools {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data) };
        }
    }

    fn confirm_answer(&self, view_id: u64, answer_id: u64, allow: bool) {
        if let Some(f) = self.cb.on_confirm_answer {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id, answer_id, allow) };
        }
    }

    fn color_picker_answer(&self, view_id: u64, accepted: bool, rgb: u32) {
        if let Some(f) = self.cb.on_color_picker_answer {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, view_id, accepted, rgb) };
        }
    }

    fn date_picker_answer(&self, view_id: u64, accepted: bool, picked_value: &str) {
        if let Some(f) = self.cb.on_date_picker_answer {
            let c_val = to_cstring_lossy(picked_value);
            // SAFETY: Valid host callback and `user_data`; `c_val` is NUL-terminated for call duration.
            unsafe { f(self.cb.user_data, view_id, accepted, c_val.as_ptr()) };
        }
    }

    fn notification_action(&self, notification_id: u64, action: u8) {
        if let Some(f) = self.cb.on_notification_action {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data, notification_id, action) };
        }
    }

    fn quit(&self) {
        if let Some(f) = self.cb.on_quit {
            // SAFETY: Valid host callback and `user_data` per constructor contract.
            unsafe { f(self.cb.user_data) };
        }
    }
}

/// Opaque handle owning the `BareUI` shared state and host callback bridge.
pub struct BareUIAppHandle {
    ui: UiStateHandle,
    bridge: Arc<FfiBridge>,
}

fn cstr_to_string(ptr: *const c_char) -> String {
    if ptr.is_null() {
        return String::new();
    }
    // SAFETY: Caller passes a valid NUL-terminated C string or null pointer.
    unsafe { CStr::from_ptr(ptr) }.to_string_lossy().into_owned()
}

/// Allocates a new [`BareUIAppHandle`] configured with `callbacks`.
#[unsafe(no_mangle)]
pub extern "C" fn bareui_ladybird_create(callbacks: BareUICallbacks) -> *mut BareUIAppHandle {
    let handle = Box::new(BareUIAppHandle {
        ui: UiStateHandle::new(),
        bridge: Arc::new(FfiBridge { cb: callbacks }),
    });
    Box::into_raw(handle)
}

/// Runs the blocking `BareUI` desktop event loop for `handle`.
///
/// # Safety
///
/// `handle` must be a valid non-null pointer returned by [`bareui_ladybird_create`] that has not
/// yet been destroyed; `initial_title` must be null or a valid NUL-terminated UTF-8 C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_run(
    handle: *mut BareUIAppHandle,
    initial_title: *const c_char,
    width: u32,
    height: u32,
) -> c_int {
    if handle.is_null() {
        return -1;
    }
    // SAFETY: `handle` must be a valid pointer returned by `bareui_ladybird_create` and not freed yet.
    let h = unsafe { &*handle };
    let title = cstr_to_string(initial_title);
    let options = Options::new(if title.is_empty() { "Ladybird (BareUI)" } else { &title })
        .size(width.max(640), height.max(420))
        .min_size(640, 420);
    let app = LadybirdBareUIApp::new(
        Arc::clone(&h.ui.state),
        Arc::clone(&h.ui.waker),
        Arc::clone(&h.bridge) as Arc<dyn HostBridge>,
    );
    match bareui::run(options, app) {
        Ok(()) => 0,
        Err(_) => 1,
    }
}

/// Frees a [`BareUIAppHandle`] previously created by [`bareui_ladybird_create`].
///
/// # Safety
///
/// `handle` must be null or a valid pointer returned by [`bareui_ladybird_create`] that is never
/// used again after this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_destroy(handle: *mut BareUIAppHandle) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Caller transfers exclusive ownership back from `bareui_ladybird_create`.
    drop(unsafe { Box::from_raw(handle) });
}

/// Notifies `BareUI` that a new browser tab/view exists.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; `title` and `url` must be null or
/// valid NUL-terminated C strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_tab_created(
    handle: *const BareUIAppHandle,
    view_id: u64,
    title: *const c_char,
    url: *const c_char,
    active: bool,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_tab_created(view_id, cstr_to_string(title), cstr_to_string(url), active);
}

/// Notifies `BareUI` that `view_id` was closed.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_tab_closed(handle: *const BareUIAppHandle, view_id: u64) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_tab_closed(view_id);
}

/// Marks `view_id` as the active foreground tab.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_tab_active(handle: *const BareUIAppHandle, view_id: u64) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_tab_active(view_id);
}

/// Updates title, URL, loading flag, and history navigation availability for `view_id`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; `title` and `url` must be null or
/// valid NUL-terminated C strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_tab_meta(
    handle: *const BareUIAppHandle,
    view_id: u64,
    title: *const c_char,
    url: *const c_char,
    is_loading: bool,
    can_go_back: bool,
    can_go_forward: bool,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_tab_meta(
        view_id,
        cstr_to_string(title),
        cstr_to_string(url),
        is_loading,
        can_go_back,
        can_go_forward,
    );
}

/// Updates hovered link URL text for `view_id`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; `hovered_url` must be null or a
/// valid NUL-terminated C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_tab_hover(
    handle: *const BareUIAppHandle,
    view_id: u64,
    hovered_url: *const c_char,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_tab_hover(view_id, cstr_to_string(hovered_url));
}

/// Updates cursor shape (`BareUICursorKind`) for `view_id`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_tab_cursor(
    handle: *const BareUIAppHandle,
    view_id: u64,
    cursor_kind: u8,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_tab_cursor(view_id, cursor_kind);
}

/// Copies a row-strided `BGRA8888`/`BGRx8888` frame from `Hub` into `view_id` and wakes `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; when non-null, `bgra_pixels` must
/// point to at least `len` readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_tab_frame(
    handle: *const BareUIAppHandle,
    view_id: u64,
    width: u32,
    height: u32,
    stride_bytes: u32,
    bgra_pixels: *const u8,
    len: usize,
) {
    if handle.is_null() || bgra_pixels.is_null() || len == 0 {
        return;
    }
    // SAFETY: `handle` is valid and `bgra_pixels` points to `len` readable bytes per caller contract.
    let h = unsafe { &*handle };
    let mut pixels = vec![0_u8; len];
    // SAFETY: Caller guarantees `bgra_pixels` is readable for `len` bytes and does not overlap `pixels`.
    unsafe { std::ptr::copy_nonoverlapping(bgra_pixels, pixels.as_mut_ptr(), len) };
    h.ui.push_tab_frame(view_id, width, height, stride_bytes as usize, pixels);
}

/// Updates embedded `LibMCP` server status (`enabled`, TCP `port`, and `paused` kill switch).
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_mcp_status(
    handle: *const BareUIAppHandle,
    enabled: bool,
    port: u16,
    paused: bool,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_mcp_status(enabled, port, paused);
}

/// Enqueues a pending MCP HITL approval banner (`Approve` / `Deny`) inside `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; string pointers must be null or
/// valid NUL-terminated C strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_mcp_approval(
    handle: *const BareUIAppHandle,
    view_id: u64,
    answer_id: u64,
    action_kind: *const c_char,
    summary: *const c_char,
    details: *const c_char,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_mcp_approval(
        view_id,
        answer_id,
        cstr_to_string(action_kind),
        cstr_to_string(summary),
        cstr_to_string(details),
    );
}

/// Dismisses a previously requested MCP approval prompt (`view_id`, `answer_id`).
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_cancel_mcp_approval(
    handle: *const BareUIAppHandle,
    view_id: u64,
    answer_id: u64,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.cancel_mcp_approval(view_id, answer_id);
}

/// Appends a live `LibMCP` audit call entry to the `Agent / MCP` drawer feed and wakes `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; string pointers must be null or
/// valid NUL-terminated C strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_mcp_audit(
    handle: *const BareUIAppHandle,
    tool_name: *const c_char,
    outcome: *const c_char,
    origin: *const c_char,
    detail: *const c_char,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_mcp_audit(
        cstr_to_string(tool_name),
        cstr_to_string(outcome),
        cstr_to_string(origin),
        cstr_to_string(detail),
    );
}

/// Updates zoom percentage, per-tab MCP access policy, and container ID for `view_id`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; `container_id` must be null or a
/// valid NUL-terminated C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_tab_details(
    handle: *const BareUIAppHandle,
    view_id: u64,
    zoom_percent: u16,
    mcp_access_mode: u8,
    container_id: *const c_char,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_tab_details(view_id, zoom_percent, mcp_access_mode, cstr_to_string(container_id));
}

/// Enqueues an inline site permission prompt (`Allow once` / `Always` / `Block`) inside `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; string pointers must be null or
/// valid NUL-terminated C strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_permission_prompt(
    handle: *const BareUIAppHandle,
    view_id: u64,
    answer_id: u64,
    permission_name: *const c_char,
    origin: *const c_char,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_permission_prompt(
        view_id,
        answer_id,
        cstr_to_string(permission_name),
        cstr_to_string(origin),
    );
}

/// Enqueues a JavaScript `alert` / `confirm` / `prompt` inline banner inside `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; string pointers must be null or
/// valid NUL-terminated C strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_js_dialog(
    handle: *const BareUIAppHandle,
    view_id: u64,
    kind: u8,
    message: *const c_char,
    default_value: *const c_char,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_js_dialog(view_id, kind, cstr_to_string(message), cstr_to_string(default_value));
}

/// Inserts or updates a download entry in the Downloads manager drawer and wakes `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; string pointers must be null or
/// valid NUL-terminated C strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_download_updated(
    handle: *const BareUIAppHandle,
    download_id: u64,
    filename: *const c_char,
    status: u8,
    downloaded_bytes: u64,
    total_bytes: u64,
    error_msg: *const c_char,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_download_updated(
        download_id,
        cstr_to_string(filename),
        status,
        downloaded_bytes,
        total_bytes,
        cstr_to_string(error_msg),
    );
}

/// Removes `download_id` from the Downloads drawer list and wakes `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_download_removed(handle: *const BareUIAppHandle, download_id: u64) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_download_removed(download_id);
}

/// Pushes an inline dismissible error/crash notice banner into `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; `message` must be null or a valid
/// NUL-terminated C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_notice(handle: *const BareUIAppHandle, message: *const c_char) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_notice(cstr_to_string(message));
}

/// Updates find-in-page match index and total match count for `view_id` and wakes `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_find_result(
    handle: *const BareUIAppHandle,
    view_id: u64,
    has_total: bool,
    current_match_index: u32,
    total_match_count: u32,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_find_result(view_id, has_total.then_some((current_match_index, total_match_count)));
}

/// Presents an inline `<select>` dropdown option list for `view_id` and wakes `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; when `count > 0`, `options` must
/// point to `count` valid [`BareUISelectOption`] entries with null or valid NUL-terminated labels.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_select_dropdown(
    handle: *const BareUIAppHandle,
    view_id: u64,
    options: *const BareUISelectOption,
    count: usize,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    let items = if count > 0 && !options.is_null() {
        (0..count)
            .map(|i| {
                // SAFETY: Caller guarantees `options` points to `count` contiguous initialized `BareUISelectOption` entries.
                let opt = unsafe { &*options.add(i) };
                SelectOptionItem {
                    id: opt.id,
                    label: cstr_to_string(opt.label),
                    selected: opt.selected,
                    disabled: opt.disabled,
                    is_group_header: opt.is_group_header,
                    is_separator: opt.is_separator,
                }
            })
            .collect()
    } else {
        Vec::new()
    };
    h.ui.push_select_dropdown(view_id, items);
}

/// Displays an inline right-click context menu bar for `view_id` and wakes `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; string pointers must be null or
/// valid NUL-terminated C strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_context_menu(
    handle: *const BareUIAppHandle,
    view_id: u64,
    kind: u8,
    is_editable: bool,
    has_selection: bool,
    link_url: *const c_char,
    image_url: *const c_char,
    can_view_source: bool,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_context_menu(
        view_id,
        kind,
        is_editable,
        has_selection,
        cstr_to_string(link_url),
        cstr_to_string(image_url),
        can_view_source,
    );
}

/// Updates tab audio playback and mute indicator state for `view_id` and wakes `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_tab_audio(
    handle: *const BareUIAppHandle,
    view_id: u64,
    playing_audio: bool,
    is_muted: bool,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_tab_audio(view_id, playing_audio, is_muted);
}

/// Updates hover tooltip text for `view_id` and wakes `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; `tooltip` must be null or a valid
/// NUL-terminated C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_tab_tooltip(
    handle: *const BareUIAppHandle,
    view_id: u64,
    tooltip: *const c_char,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_tab_tooltip(view_id, cstr_to_string(tooltip));
}

/// Replaces the list of available tab containers in `BareUI` and wakes the event loop.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; when `count > 0`, `containers`
/// must point to `count` contiguous initialized [`BareUIContainerInfo`] entries.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_containers(
    handle: *const BareUIAppHandle,
    containers: *const BareUIContainerInfo,
    count: usize,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    let items = if count > 0 && !containers.is_null() {
        (0..count)
            .map(|i| {
                // SAFETY: Caller guarantees `containers` points to `count` contiguous `BareUIContainerInfo` items.
                let item = unsafe { &*containers.add(i) };
                ContainerInfo {
                    id: cstr_to_string(item.id),
                    name: cstr_to_string(item.name),
                    color: cstr_to_string(item.color),
                }
            })
            .collect()
    } else {
        Vec::new()
    };
    h.ui.push_containers(items);
}

/// Updates embedded DevTools server state (`enabled`, `port`) in `BareUI` and wakes it.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_devtools_status(
    handle: *const BareUIAppHandle,
    enabled: bool,
    port: u16,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_devtools_status(enabled, port);
}

/// Enqueues an inline confirmation prompt (BeforeUnload / External URL) in `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; string pointers must be null or
/// valid NUL-terminated C strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_confirm_prompt(
    handle: *const BareUIAppHandle,
    view_id: u64,
    answer_id: u64,
    message: *const c_char,
    confirm_label: *const c_char,
    cancel_label: *const c_char,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_confirm_prompt(
        view_id,
        answer_id,
        cstr_to_string(message),
        cstr_to_string(confirm_label),
        cstr_to_string(cancel_label),
    );
}

/// Updates content-blocking status and blocked resource count for `view_id` and wakes `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_tab_blocking(
    handle: *const BareUIAppHandle,
    view_id: u64,
    enabled: bool,
    blocked_count: u32,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_tab_blocking(view_id, enabled, blocked_count);
}

/// Presents an inline `<input type="color">` picker banner for `view_id` and wakes `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_color_picker(
    handle: *const BareUIAppHandle,
    view_id: u64,
    initial_rgb: u32,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_color_picker(view_id, initial_rgb);
}

/// Presents an inline `<input type="date">` / `time` picker banner for `view_id` and wakes `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; string pointers must be null or
/// valid NUL-terminated C strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_date_picker(
    handle: *const BareUIAppHandle,
    view_id: u64,
    input_type: *const c_char,
    value: *const c_char,
    minimum: *const c_char,
    maximum: *const c_char,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_date_picker(
        view_id,
        cstr_to_string(input_type),
        cstr_to_string(value),
        cstr_to_string(minimum),
        cstr_to_string(maximum),
    );
}

/// Displays (or replaces) a Web Notification banner in `BareUI` and wakes it.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; string pointers must be null or
/// valid NUL-terminated C strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_notification_show(
    handle: *const BareUIAppHandle,
    notification_id: u64,
    has_replaces: bool,
    replaces_id: u64,
    title: *const c_char,
    body: *const c_char,
    origin: *const c_char,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_notification_show(
        notification_id,
        has_replaces.then_some(replaces_id),
        cstr_to_string(title),
        cstr_to_string(body),
        cstr_to_string(origin),
    );
}

/// Dismisses a Web Notification banner by `notification_id` in `BareUI` and wakes it.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_notification_close(handle: *const BareUIAppHandle, notification_id: u64) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_notification_close(notification_id);
}

/// Updates the pending JS `prompt()` draft text for `view_id` (WebDriver/MCP automation) and wakes `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; `text` must be null or a valid
/// NUL-terminated C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_js_dialog_prompt_text(
    handle: *const BareUIAppHandle,
    view_id: u64,
    text: *const c_char,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_js_dialog_prompt_text(view_id, cstr_to_string(text));
}

/// Dismisses the pending JS dialog banner for `view_id` after programmatic accept/dismiss and wakes `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_js_dialog_closed(handle: *const BareUIAppHandle, view_id: u64) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_js_dialog_closed(view_id);
}

/// Updates the fallback page background color (`0xAARRGGBB`) for `view_id` and wakes `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_tab_background_color(
    handle: *const BareUIAppHandle,
    view_id: u64,
    argb: u32,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_tab_background_color(view_id, argb);
}

/// Updates crash recovery overlay state for `view_id` and wakes `BareUI`.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer; `reason` must be null or a valid
/// NUL-terminated C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_tab_crashed(
    handle: *const BareUIAppHandle,
    view_id: u64,
    crashed: bool,
    reason: *const c_char,
) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_tab_crashed(view_id, crashed, cstr_to_string(reason));
}

/// Requests `BareUI` to exit its desktop event loop cleanly when Hub terminates first.
///
/// # Safety
///
/// `handle` must be null or a live [`BareUIAppHandle`] pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bareui_ladybird_push_quit(handle: *const BareUIAppHandle) {
    if handle.is_null() {
        return;
    }
    // SAFETY: Valid `BareUIAppHandle` pointer guaranteed by caller.
    let h = unsafe { &*handle };
    h.ui.push_quit();
}
