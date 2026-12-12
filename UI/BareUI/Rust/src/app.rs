// Copyright (c) 2026-present, BareUI & Ladybird Contributors.
// SPDX-License-Identifier: BSD-2-Clause

#![deny(unsafe_code)]

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use bareui::{
    App, AppControl, Color, CursorIcon, Frame, IconName, Key, PixelFormat, Rect, Shortcut, Sizing, Theme, Ui, Waker,
};

const VIEWPORT_TAG: u32 = 1;

const VIEWPORT_KEYS: &[Key] = &[
    Key::Enter,
    Key::Backspace,
    Key::Delete,
    Key::Tab,
    Key::Escape,
    Key::Home,
    Key::End,
    Key::PageUp,
    Key::PageDown,
    Key::Left,
    Key::Right,
    Key::Up,
    Key::Down,
    Key::Space,
    Key::WordLeft,
    Key::WordRight,
    Key::Copy,
    Key::Cut,
    Key::SelectAll,
    Key::Undo,
    Key::Redo,
];

/// Discrete key codes aligned with `BareUIKeyCode` in `bareui_ladybird_ui.h`.
#[repr(u32)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BridgeKeyCode {
    Enter = 1,
    Backspace = 2,
    Delete = 3,
    Tab = 4,
    Escape = 5,
    Home = 6,
    End = 7,
    PageUp = 8,
    PageDown = 9,
    Left = 10,
    Right = 11,
    Up = 12,
    Down = 13,
    Space = 14,
    WordLeft = 15,
    WordRight = 16,
}

const KEY_CODE_MAP: &[(Key, BridgeKeyCode)] = &[
    (Key::Enter, BridgeKeyCode::Enter),
    (Key::Backspace, BridgeKeyCode::Backspace),
    (Key::Delete, BridgeKeyCode::Delete),
    (Key::Tab, BridgeKeyCode::Tab),
    (Key::Escape, BridgeKeyCode::Escape),
    (Key::Home, BridgeKeyCode::Home),
    (Key::End, BridgeKeyCode::End),
    (Key::PageUp, BridgeKeyCode::PageUp),
    (Key::PageDown, BridgeKeyCode::PageDown),
    (Key::Left, BridgeKeyCode::Left),
    (Key::Right, BridgeKeyCode::Right),
    (Key::Up, BridgeKeyCode::Up),
    (Key::Down, BridgeKeyCode::Down),
    (Key::Space, BridgeKeyCode::Space),
    (Key::WordLeft, BridgeKeyCode::WordLeft),
    (Key::WordRight, BridgeKeyCode::WordRight),
];

/// Edit / clipboard actions aligned with `BareUIEditAction`.
pub const EDIT_COPY: u8 = 0;
pub const EDIT_CUT: u8 = 1;
pub const EDIT_PASTE: u8 = 2;
pub const EDIT_SELECT_ALL: u8 = 3;
pub const EDIT_UNDO: u8 = 4;
pub const EDIT_REDO: u8 = 5;

const EDIT_KEY_MAP: &[(Key, u8)] = &[
    (Key::Copy, EDIT_COPY),
    (Key::Cut, EDIT_CUT),
    (Key::SelectAll, EDIT_SELECT_ALL),
    (Key::Undo, EDIT_UNDO),
    (Key::Redo, EDIT_REDO),
];

/// Permission prompt outcomes aligned with `BareUIPermissionOutcome`.
pub const PERM_BLOCK: u8 = 0;
pub const PERM_ALLOW_ONCE: u8 = 1;
pub const PERM_ALLOW_ALWAYS: u8 = 2;
pub const PERM_DISMISSED: u8 = 3;

/// JS dialog kinds aligned with `BareUIJsDialogKind`.
pub const JS_ALERT: u8 = 0;
pub const JS_CONFIRM: u8 = 1;
pub const JS_PROMPT: u8 = 2;

/// Download statuses aligned with `BareUIDownloadStatus`.
pub const DL_IN_PROGRESS: u8 = 0;
pub const DL_PAUSED: u8 = 1;
pub const DL_COMPLETED: u8 = 2;
pub const DL_CANCELED: u8 = 3;
pub const DL_FAILED: u8 = 4;

/// Download actions aligned with `BareUIDownloadAction`.
pub const DL_ACTION_PAUSE: u8 = 0;
pub const DL_ACTION_RESUME: u8 = 1;
pub const DL_ACTION_CANCEL: u8 = 2;
pub const DL_ACTION_CLEAR_INACTIVE: u8 = 3;

const MAX_NOTICES: usize = 5;

const MCP_MODE_OPTIONS: &[(u8, &str)] = &[
    (0, "Blocked"),
    (1, "ReadOnly"),
    (2, "SameOrigin"),
    (3, "Full"),
    (4, "WebMCP"),
];

/// Navigation actions aligned with `BareUINavAction`.
pub const NAV_BACK: u8 = 0;
pub const NAV_FORWARD: u8 = 1;
pub const NAV_RELOAD: u8 = 2;
pub const NAV_STOP: u8 = 3;

/// Find-in-page directions aligned with `on_find_in_page`.
pub const FIND_QUERY: i8 = 0;
pub const FIND_NEXT: i8 = 1;
pub const FIND_PREV: i8 = -1;
pub const FIND_END: i8 = 2;

const MAX_MCP_AUDIT_ITEMS: usize = 40;

/// Mouse buttons aligned with `BareUIMouseButton`.
pub const MOUSE_PRIMARY: u8 = 0;
pub const MOUSE_SECONDARY: u8 = 1;
pub const MOUSE_MIDDLE: u8 = 2;

/// Context menu actions aligned with `BareUIContextMenuAction`.
pub const CTX_ACTION_COPY: u8 = 0;
pub const CTX_ACTION_CUT: u8 = 1;
pub const CTX_ACTION_PASTE: u8 = 2;
pub const CTX_ACTION_SELECT_ALL: u8 = 3;
pub const CTX_ACTION_OPEN_LINK_NEW_TAB: u8 = 4;
pub const CTX_ACTION_COPY_LINK: u8 = 5;
pub const CTX_ACTION_OPEN_IMAGE_NEW_TAB: u8 = 6;
pub const CTX_ACTION_SAVE_IMAGE: u8 = 7;
pub const CTX_ACTION_VIEW_SOURCE: u8 = 8;
pub const CTX_ACTION_SCREENSHOT: u8 = 9;

/// Notification actions aligned with `BareUINotificationAction`.
pub const NOTIF_ACTION_DISMISS: u8 = 0;
pub const NOTIF_ACTION_FOCUS: u8 = 1;

const DEFAULT_BG_RGB: u32 = 0x0f172a;
const MAX_NOTIFICATIONS: usize = 5;

const COLOR_PRESETS: &[(&str, u32)] = &[
    ("#ef4444", 0xef4444),
    ("#f97316", 0xf97316),
    ("#eab308", 0xeab308),
    ("#22c55e", 0x22c55e),
    ("#3b82f6", 0x3b82f6),
    ("#a855f7", 0xa855f7),
    ("#ffffff", 0xffffff),
    ("#000000", 0x000000),
];

/// Converts a raw cursor code (`BareUICursorKind`) into a [`CursorIcon`].
#[must_use]
pub const fn cursor_from_code(kind: u8) -> CursorIcon {
    match kind {
        1 => CursorIcon::Pointer,
        2 => CursorIcon::Text,
        3 => CursorIcon::Wait,
        4 => CursorIcon::Crosshair,
        5 => CursorIcon::NotAllowed,
        _ => CursorIcon::Default,
    }
}

/// Bridge from `BareUI` UI events back to Ladybird `Hub` / `LibWebView`.
pub trait HostBridge: Send + Sync {
    fn create_tab(&self, url: &str);
    fn close_tab(&self, view_id: u64);
    fn select_tab(&self, view_id: u64);
    fn load_url(&self, view_id: u64, url: &str);
    fn navigate(&self, view_id: u64, action: u8);
    fn resize(&self, view_id: u64, width: u32, height: u32, scale: f32);
    fn mouse_move(&self, view_id: u64, x: f32, y: f32);
    fn mouse_down(&self, view_id: u64, x: f32, y: f32, button: u8);
    fn mouse_up(&self, view_id: u64, x: f32, y: f32, button: u8);
    fn wheel(&self, view_id: u64, x: f32, y: f32, dx: f32, dy: f32);
    fn key_event(&self, view_id: u64, key_code: u32, is_down: bool);
    fn commit_text(&self, view_id: u64, text: &str);
    fn mcp_toggle_pause(&self, paused: bool);
    fn mcp_approval_answer(&self, view_id: u64, answer_id: u64, allow: bool);
    fn mcp_toggle_enabled(&self);
    fn zoom(&self, view_id: u64, delta: i8);
    fn find_in_page(&self, view_id: u64, query: &str, direction: i8);
    fn edit_action(&self, view_id: u64, action: u8);
    fn set_tab_mcp_mode(&self, view_id: u64, mode: u8);
    fn permission_answer(&self, view_id: u64, answer_id: u64, outcome: u8);
    fn js_dialog_answer(&self, view_id: u64, kind: u8, accepted: bool, response_text: &str);
    fn download_action(&self, download_id: u64, action: u8);
    fn select_dropdown_answer(&self, view_id: u64, accepted: bool, selected_item_id: u32);
    fn context_menu_action(&self, view_id: u64, action: u8);
    fn toggle_mute(&self, view_id: u64);
    fn create_tab_in_container(&self, url: &str, container_id: &str);
    fn create_container(&self, name: &str, color: &str);
    fn delete_container(&self, id: &str);
    fn toggle_devtools(&self);
    fn confirm_answer(&self, view_id: u64, answer_id: u64, allow: bool);
    fn color_picker_answer(&self, view_id: u64, accepted: bool, rgb: u32);
    fn date_picker_answer(&self, view_id: u64, accepted: bool, picked_value: &str);
    fn notification_action(&self, notification_id: u64, action: u8);
    fn quit(&self);
}

#[derive(Clone)]
pub struct CpuFrame {
    pub width: u32,
    pub height: u32,
    pub stride_bytes: usize,
    pub pixels: Vec<u8>,
}

#[derive(Clone)]
pub struct TabState {
    pub view_id: u64,
    pub title: String,
    pub url: String,
    pub is_loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    pub hovered_url: String,
    pub cursor: CursorIcon,
    pub frame: Option<CpuFrame>,
    pub zoom_percent: u16,
    pub mcp_access_mode: u8,
    pub container_id: String,
    pub playing_audio: bool,
    pub is_muted: bool,
    pub tooltip: String,
    pub find_result: Option<(u32, u32)>,
    pub blocking_enabled: bool,
    pub blocked_count: u32,
    pub background_color: Color,
    pub crashed: bool,
    pub crash_reason: String,
    pub revision: u64,
}

#[derive(Clone)]
struct TabSnapshot {
    view_id: u64,
    title: String,
    url: String,
    is_loading: bool,
    can_go_back: bool,
    can_go_forward: bool,
    hovered_url: String,
    cursor: CursorIcon,
    zoom_percent: u16,
    mcp_access_mode: u8,
    container_id: String,
    playing_audio: bool,
    is_muted: bool,
    tooltip: String,
    find_result: Option<(u32, u32)>,
    blocking_enabled: bool,
    blocked_count: u32,
    background_color: Color,
    crashed: bool,
    crash_reason: String,
    revision: u64,
}

#[derive(Clone)]
pub struct McpApproval {
    pub view_id: u64,
    pub answer_id: u64,
    pub action_kind: String,
    pub summary: String,
    pub details: String,
}

#[derive(Clone)]
pub struct McpAuditItem {
    pub tool_name: String,
    pub outcome: String,
    pub origin: String,
    pub detail: String,
}

#[derive(Clone)]
pub struct PermissionPrompt {
    pub view_id: u64,
    pub answer_id: u64,
    pub permission_name: String,
    pub origin: String,
}

#[derive(Clone)]
pub struct JsDialog {
    pub view_id: u64,
    pub kind: u8,
    pub message: String,
    pub default_value: String,
}

#[derive(Clone)]
pub struct DownloadItem {
    pub id: u64,
    pub filename: String,
    pub status: u8,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub error_msg: String,
}

#[derive(Clone)]
pub struct SelectOptionItem {
    pub id: u32,
    pub label: String,
    pub selected: bool,
    pub disabled: bool,
    pub is_group_header: bool,
    pub is_separator: bool,
}

#[derive(Clone)]
pub struct PendingSelectDropdown {
    pub view_id: u64,
    pub options: Vec<SelectOptionItem>,
}

#[derive(Clone)]
pub struct PendingContextMenu {
    pub view_id: u64,
    pub kind: u8,
    pub is_editable: bool,
    pub has_selection: bool,
    pub link_url: String,
    pub image_url: String,
    pub can_view_source: bool,
}

#[derive(Clone)]
pub struct ContainerInfo {
    pub id: String,
    pub name: String,
    pub color: String,
}

#[derive(Clone)]
pub struct ConfirmPrompt {
    pub view_id: u64,
    pub answer_id: u64,
    pub message: String,
    pub confirm_label: String,
    pub cancel_label: String,
}

#[derive(Clone)]
pub struct PendingColorPicker {
    pub view_id: u64,
    pub initial_rgb: u32,
}

#[derive(Clone)]
pub struct PendingDatePicker {
    pub view_id: u64,
    pub input_type: String,
    pub value: String,
    pub minimum: String,
    pub maximum: String,
}

#[derive(Clone)]
pub struct NotificationItem {
    pub id: u64,
    pub title: String,
    pub body: String,
    pub origin: String,
}

#[derive(Default)]
pub struct SharedState {
    pub tabs: Vec<TabState>,
    pub active_view_id: Option<u64>,
    pub mcp_enabled: bool,
    pub mcp_port: u16,
    pub mcp_paused: bool,
    pub pending_approvals: Vec<McpApproval>,
    pub mcp_audit: Vec<McpAuditItem>,
    pub pending_permissions: Vec<PermissionPrompt>,
    pub pending_js_dialogs: Vec<JsDialog>,
    pub downloads: Vec<DownloadItem>,
    pub notices: Vec<String>,
    pub select_dropdown: Option<PendingSelectDropdown>,
    pub context_menu: Option<PendingContextMenu>,
    pub containers: Vec<ContainerInfo>,
    pub devtools_enabled: bool,
    pub devtools_port: u16,
    pub pending_confirms: Vec<ConfirmPrompt>,
    pub color_picker: Option<PendingColorPicker>,
    pub date_picker: Option<PendingDatePicker>,
    pub notifications: Vec<NotificationItem>,
    pub quit_requested: bool,
    pub revision: u64,
}

/// Thread-safe state handle updated by the Ladybird `Hub` C++ thread and read by `BareUI`.
pub struct UiStateHandle {
    pub state: Arc<Mutex<SharedState>>,
    pub waker: Arc<Mutex<Option<Waker>>>,
}

impl Default for UiStateHandle {
    fn default() -> Self {
        Self::new()
    }
}

impl UiStateHandle {
    #[must_use]
    pub fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(SharedState::default())),
            waker: Arc::new(Mutex::new(None)),
        }
    }

    fn wake(&self) {
        if let Ok(guard) = self.waker.lock()
            && let Some(waker) = guard.as_ref()
        {
            waker.wake();
        }
    }

    pub fn push_tab_created(&self, view_id: u64, title: String, url: String, active: bool) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(tab) = st.tabs.iter_mut().find(|t| t.view_id == view_id) {
                tab.title = title;
                tab.url = url;
            } else {
                st.tabs.push(TabState {
                    view_id,
                    title: if title.is_empty() {
                        String::from("New Tab")
                    } else {
                        title
                    },
                    url,
                    is_loading: false,
                    can_go_back: false,
                    can_go_forward: false,
                    hovered_url: String::new(),
                    cursor: CursorIcon::Default,
                    frame: None,
                    zoom_percent: 100,
                    mcp_access_mode: 0,
                    container_id: String::new(),
                    playing_audio: false,
                    is_muted: false,
                    tooltip: String::new(),
                    find_result: None,
                    blocking_enabled: false,
                    blocked_count: 0,
                    background_color: Color::hex(DEFAULT_BG_RGB),
                    crashed: false,
                    crash_reason: String::new(),
                    revision: 1,
                });
            }
            if active || st.active_view_id.is_none() {
                st.active_view_id = Some(view_id);
            }
            st.revision += 1;
        }
        self.wake();
    }

    pub fn push_tab_closed(&self, view_id: u64) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            st.tabs.retain(|t| t.view_id != view_id);
            st.pending_approvals.retain(|a| a.view_id != view_id);
            st.pending_permissions.retain(|p| p.view_id != view_id);
            st.pending_js_dialogs.retain(|d| d.view_id != view_id);
            st.pending_confirms.retain(|c| c.view_id != view_id);
            if st.select_dropdown.as_ref().is_some_and(|s| s.view_id == view_id) {
                st.select_dropdown = None;
            }
            if st.context_menu.as_ref().is_some_and(|c| c.view_id == view_id) {
                st.context_menu = None;
            }
            if st.color_picker.as_ref().is_some_and(|c| c.view_id == view_id) {
                st.color_picker = None;
            }
            if st.date_picker.as_ref().is_some_and(|d| d.view_id == view_id) {
                st.date_picker = None;
            }
            if st.active_view_id == Some(view_id) {
                st.active_view_id = st.tabs.first().map(|t| t.view_id);
            }
            st.revision += 1;
        }
        self.wake();
    }

    pub fn push_tab_active(&self, view_id: u64) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if st.tabs.iter().any(|t| t.view_id == view_id) {
                st.active_view_id = Some(view_id);
                st.revision += 1;
            }
        }
        self.wake();
    }

    pub fn push_tab_meta(
        &self,
        view_id: u64,
        title: String,
        url: String,
        is_loading: bool,
        can_go_back: bool,
        can_go_forward: bool,
    ) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(tab) = st.tabs.iter_mut().find(|t| t.view_id == view_id) {
                if !title.is_empty() {
                    tab.title = title;
                }
                tab.url = url;
                tab.is_loading = is_loading;
                tab.can_go_back = can_go_back;
                tab.can_go_forward = can_go_forward;
                tab.revision += 1;
                st.revision += 1;
            }
        }
        self.wake();
    }

    pub fn push_tab_hover(&self, view_id: u64, hovered_url: String) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(tab) = st.tabs.iter_mut().find(|t| t.view_id == view_id) {
                tab.hovered_url = hovered_url;
                st.revision += 1;
            }
        }
        self.wake();
    }

    pub fn push_tab_cursor(&self, view_id: u64, cursor_kind: u8) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(tab) = st.tabs.iter_mut().find(|t| t.view_id == view_id) {
                tab.cursor = cursor_from_code(cursor_kind);
            }
        }
        self.wake();
    }

    pub fn push_tab_frame(&self, view_id: u64, width: u32, height: u32, stride_bytes: usize, pixels: Vec<u8>) {
        if width == 0 || height == 0 || stride_bytes < width as usize * 4 {
            return;
        }
        if pixels.len() < stride_bytes.saturating_mul(height as usize) {
            return;
        }
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(tab) = st.tabs.iter_mut().find(|t| t.view_id == view_id) {
                tab.frame = Some(CpuFrame {
                    width,
                    height,
                    stride_bytes,
                    pixels,
                });
                tab.revision += 1;
                st.revision += 1;
            }
        }
        self.wake();
    }

    pub fn push_mcp_status(&self, enabled: bool, port: u16, paused: bool) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            st.mcp_enabled = enabled;
            st.mcp_port = port;
            st.mcp_paused = paused;
            st.revision += 1;
        }
        self.wake();
    }

    pub fn push_mcp_approval(
        &self,
        view_id: u64,
        answer_id: u64,
        action_kind: String,
        summary: String,
        details: String,
    ) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if !st
                .pending_approvals
                .iter()
                .any(|a| a.view_id == view_id && a.answer_id == answer_id)
            {
                st.pending_approvals.push(McpApproval {
                    view_id,
                    answer_id,
                    action_kind,
                    summary,
                    details,
                });
                st.revision += 1;
            }
        }
        self.wake();
    }

    pub fn cancel_mcp_approval(&self, view_id: u64, answer_id: u64) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            st.pending_approvals
                .retain(|a| !(a.view_id == view_id && a.answer_id == answer_id));
            st.revision += 1;
        }
        self.wake();
    }

    pub fn push_mcp_audit(&self, tool_name: String, outcome: String, origin: String, detail: String) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            st.mcp_audit.insert(
                0,
                McpAuditItem {
                    tool_name,
                    outcome,
                    origin,
                    detail,
                },
            );
            st.mcp_audit.truncate(MAX_MCP_AUDIT_ITEMS);
            st.revision += 1;
        }
        self.wake();
    }

    pub fn push_tab_details(&self, view_id: u64, zoom_percent: u16, mcp_access_mode: u8, container_id: String) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(tab) = st.tabs.iter_mut().find(|t| t.view_id == view_id) {
                tab.zoom_percent = if zoom_percent == 0 { 100 } else { zoom_percent };
                tab.mcp_access_mode = mcp_access_mode;
                tab.container_id = container_id;
                st.revision += 1;
            }
        }
        self.wake();
    }

    pub fn push_permission_prompt(&self, view_id: u64, answer_id: u64, permission_name: String, origin: String) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if !st
                .pending_permissions
                .iter()
                .any(|p| p.view_id == view_id && p.answer_id == answer_id)
            {
                st.pending_permissions.push(PermissionPrompt {
                    view_id,
                    answer_id,
                    permission_name,
                    origin,
                });
                st.revision += 1;
            }
        }
        self.wake();
    }

    pub fn push_js_dialog(&self, view_id: u64, kind: u8, message: String, default_value: String) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            st.pending_js_dialogs.push(JsDialog {
                view_id,
                kind,
                message,
                default_value,
            });
            st.revision += 1;
        }
        self.wake();
    }

    pub fn push_download_updated(
        &self,
        id: u64,
        filename: String,
        status: u8,
        downloaded_bytes: u64,
        total_bytes: u64,
        error_msg: String,
    ) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            let item = DownloadItem {
                id,
                filename,
                status,
                downloaded_bytes,
                total_bytes,
                error_msg,
            };
            if let Some(existing) = st.downloads.iter_mut().find(|d| d.id == id) {
                *existing = item;
            } else {
                st.downloads.insert(0, item);
            }
            st.revision += 1;
        }
        self.wake();
    }

    pub fn push_download_removed(&self, id: u64) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            st.downloads.retain(|d| d.id != id);
            st.revision += 1;
        }
        self.wake();
    }

    pub fn push_notice(&self, message: String) {
        if message.is_empty() {
            return;
        }
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            st.notices.push(message);
            if st.notices.len() > MAX_NOTICES {
                let overflow = st.notices.len() - MAX_NOTICES;
                st.notices.drain(0..overflow);
            }
            st.revision += 1;
        }
        self.wake();
    }

    pub fn push_find_result(&self, view_id: u64, result: Option<(u32, u32)>) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(tab) = st.tabs.iter_mut().find(|t| t.view_id == view_id) {
                tab.find_result = result;
                st.revision += 1;
            }
        }
        self.wake();
    }

    pub fn push_select_dropdown(&self, view_id: u64, options: Vec<SelectOptionItem>) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            st.select_dropdown = if options.is_empty() {
                None
            } else {
                Some(PendingSelectDropdown { view_id, options })
            };
            st.revision += 1;
        }
        self.wake();
    }

    #[expect(clippy::too_many_arguments, reason = "Direct mirror of FFI context menu fields")]
    pub fn push_context_menu(
        &self,
        view_id: u64,
        kind: u8,
        is_editable: bool,
        has_selection: bool,
        link_url: String,
        image_url: String,
        can_view_source: bool,
    ) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            st.context_menu = Some(PendingContextMenu {
                view_id,
                kind,
                is_editable,
                has_selection,
                link_url,
                image_url,
                can_view_source,
            });
            st.revision += 1;
        }
        self.wake();
    }

    pub fn push_tab_audio(&self, view_id: u64, playing_audio: bool, is_muted: bool) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(tab) = st.tabs.iter_mut().find(|t| t.view_id == view_id) {
                tab.playing_audio = playing_audio;
                tab.is_muted = is_muted;
                st.revision += 1;
            }
        }
        self.wake();
    }

    pub fn push_tab_tooltip(&self, view_id: u64, tooltip: String) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(tab) = st.tabs.iter_mut().find(|t| t.view_id == view_id) {
                tab.tooltip = tooltip;
                st.revision += 1;
            }
        }
        self.wake();
    }

    pub fn push_containers(&self, containers: Vec<ContainerInfo>) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            st.containers = containers;
            st.revision += 1;
        }
        self.wake();
    }

    pub fn push_devtools_status(&self, enabled: bool, port: u16) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            st.devtools_enabled = enabled;
            st.devtools_port = port;
            st.revision += 1;
        }
        self.wake();
    }

    pub fn push_confirm_prompt(
        &self,
        view_id: u64,
        answer_id: u64,
        message: String,
        confirm_label: String,
        cancel_label: String,
    ) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if !st
                .pending_confirms
                .iter()
                .any(|c| c.view_id == view_id && c.answer_id == answer_id)
            {
                st.pending_confirms.push(ConfirmPrompt {
                    view_id,
                    answer_id,
                    message,
                    confirm_label,
                    cancel_label,
                });
                st.revision += 1;
            }
        }
        self.wake();
    }

    pub fn push_tab_blocking(&self, view_id: u64, enabled: bool, blocked_count: u32) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(tab) = st.tabs.iter_mut().find(|t| t.view_id == view_id) {
                tab.blocking_enabled = enabled;
                tab.blocked_count = blocked_count;
                st.revision += 1;
            }
        }
        self.wake();
    }

    pub fn push_color_picker(&self, view_id: u64, initial_rgb: u32) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            st.color_picker = Some(PendingColorPicker {
                view_id,
                initial_rgb: initial_rgb & 0x00ff_ffff,
            });
            st.revision += 1;
        }
        self.wake();
    }

    pub fn push_date_picker(&self, view_id: u64, input_type: String, value: String, minimum: String, maximum: String) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            st.date_picker = Some(PendingDatePicker {
                view_id,
                input_type,
                value,
                minimum,
                maximum,
            });
            st.revision += 1;
        }
        self.wake();
    }

    pub fn push_notification_show(
        &self,
        id: u64,
        replaces_id: Option<u64>,
        title: String,
        body: String,
        origin: String,
    ) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            let item = NotificationItem {
                id,
                title,
                body,
                origin,
            };
            if let Some(old_id) = replaces_id
                && let Some(existing) = st.notifications.iter_mut().find(|n| n.id == old_id)
            {
                *existing = item;
                st.revision += 1;
                drop(st);
                self.wake();
                return;
            }
            if let Some(existing) = st.notifications.iter_mut().find(|n| n.id == id) {
                *existing = item;
            } else {
                st.notifications.push(item);
                if st.notifications.len() > MAX_NOTIFICATIONS {
                    let overflow = st.notifications.len() - MAX_NOTIFICATIONS;
                    st.notifications.drain(0..overflow);
                }
            }
            st.revision += 1;
        }
        self.wake();
    }

    pub fn push_notification_close(&self, id: u64) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            let before = st.notifications.len();
            st.notifications.retain(|n| n.id != id);
            if st.notifications.len() != before {
                st.revision += 1;
            }
        }
        self.wake();
    }

    pub fn push_js_dialog_prompt_text(&self, view_id: u64, text: String) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(dlg) = st
                .pending_js_dialogs
                .iter_mut()
                .find(|d| d.view_id == view_id && d.kind == JS_PROMPT)
            {
                dlg.default_value = text;
                st.revision += 1;
            }
        }
        self.wake();
    }

    pub fn push_js_dialog_closed(&self, view_id: u64) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(pos) = st.pending_js_dialogs.iter().position(|d| d.view_id == view_id) {
                st.pending_js_dialogs.remove(pos);
                st.revision += 1;
            }
        }
        self.wake();
    }

    pub fn push_tab_background_color(&self, view_id: u64, argb: u32) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(tab) = st.tabs.iter_mut().find(|t| t.view_id == view_id) {
                tab.background_color = argb_to_color(argb);
                tab.revision += 1;
                st.revision += 1;
            }
        }
        self.wake();
    }

    pub fn push_tab_crashed(&self, view_id: u64, crashed: bool, reason: String) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(tab) = st.tabs.iter_mut().find(|t| t.view_id == view_id) {
                tab.crashed = crashed;
                tab.crash_reason = if crashed { reason } else { String::new() };
                tab.revision += 1;
            }
            if crashed {
                st.pending_approvals.retain(|a| a.view_id != view_id);
                st.pending_permissions.retain(|p| p.view_id != view_id);
                st.pending_js_dialogs.retain(|d| d.view_id != view_id);
                st.pending_confirms.retain(|c| c.view_id != view_id);
                if st.select_dropdown.as_ref().is_some_and(|s| s.view_id == view_id) {
                    st.select_dropdown = None;
                }
                if st.context_menu.as_ref().is_some_and(|c| c.view_id == view_id) {
                    st.context_menu = None;
                }
                if st.color_picker.as_ref().is_some_and(|c| c.view_id == view_id) {
                    st.color_picker = None;
                }
                if st.date_picker.as_ref().is_some_and(|d| d.view_id == view_id) {
                    st.date_picker = None;
                }
            }
            st.revision += 1;
        }
        self.wake();
    }

    pub fn push_quit(&self) {
        {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            st.quit_requested = true;
            st.revision += 1;
        }
        self.wake();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SideDrawer {
    None,
    Mcp,
    Downloads,
    Containers,
}

/// `BareUI` desktop shell rendering frames produced by Ladybird's `LibWeb`/`Hub` pipeline.
pub struct LadybirdBareUIApp {
    state: Arc<Mutex<SharedState>>,
    waker: Arc<Mutex<Option<Waker>>>,
    bridge: Arc<dyn HostBridge>,
    waker_registered: bool,
    dark_mode: bool,
    url_draft: String,
    last_synced_view: Option<u64>,
    last_synced_url: String,
    last_window_title: String,
    focus_url_next: bool,
    find_open: bool,
    focus_find_next: bool,
    find_query: String,
    last_find_query: String,
    js_prompt_draft: String,
    last_js_dialog_sig: Option<(u64, u8, String)>,
    last_js_dialog_prompt: String,
    color_hex_draft: String,
    last_color_picker_sig: Option<(u64, u32)>,
    date_draft: String,
    last_date_picker_sig: Option<(u64, String, String)>,
    new_container_name: String,
    side_drawer: SideDrawer,
    viewport_rect: Rect,
    last_viewport_sizes: HashMap<u64, (u32, u32, f32)>,
    last_pointer_down: bool,
    last_pointer_pos: Option<(f32, f32)>,
    cached_frame: Option<CpuFrame>,
    cached_bg_color: Color,
}

impl LadybirdBareUIApp {
    #[must_use]
    pub fn new(state: Arc<Mutex<SharedState>>, waker: Arc<Mutex<Option<Waker>>>, bridge: Arc<dyn HostBridge>) -> Self {
        Self {
            state,
            waker,
            bridge,
            waker_registered: false,
            dark_mode: true,
            url_draft: String::new(),
            last_synced_view: None,
            last_synced_url: String::new(),
            last_window_title: String::new(),
            focus_url_next: false,
            find_open: false,
            focus_find_next: false,
            find_query: String::new(),
            last_find_query: String::new(),
            js_prompt_draft: String::new(),
            last_js_dialog_sig: None,
            last_js_dialog_prompt: String::new(),
            color_hex_draft: String::new(),
            last_color_picker_sig: None,
            date_draft: String::new(),
            last_date_picker_sig: None,
            new_container_name: String::new(),
            side_drawer: SideDrawer::None,
            viewport_rect: Rect::default(),
            last_viewport_sizes: HashMap::new(),
            last_pointer_down: false,
            last_pointer_pos: None,
            cached_frame: None,
            cached_bg_color: Color::hex(DEFAULT_BG_RGB),
        }
    }

    #[must_use]
    pub const fn viewport_rect(&self) -> Rect {
        self.viewport_rect
    }

    fn sync_window_theme(&self, ui: &mut Ui<'_>) {
        if self.dark_mode != ui.theme().is_dark() {
            ui.set_theme(if self.dark_mode { Theme::dark() } else { Theme::light() });
        }
    }

    fn sync_address_bar(&mut self, active_view: Option<u64>, committed_url: &str) {
        if self.last_synced_view != active_view || self.last_synced_url != committed_url {
            self.last_synced_view = active_view;
            self.last_synced_url = committed_url.to_owned();
            self.url_draft = committed_url.to_owned();
        }
    }
}

fn truncate_tab_title(title: &str) -> String {
    let mut chars = title.chars();
    let prefix: String = chars.by_ref().take(22).collect();
    if chars.next().is_some() {
        format!("{prefix}...")
    } else if prefix.is_empty() {
        String::from("New Tab")
    } else {
        prefix
    }
}

fn format_bytes(bytes: u64) -> String {
    const KIB: u64 = 1024;
    const MIB: u64 = 1024 * 1024;
    const GIB: u64 = 1024 * 1024 * 1024;
    if bytes >= GIB {
        format!("{}.{} GB", bytes / GIB, (bytes % GIB) * 10 / GIB)
    } else if bytes >= MIB {
        format!("{}.{} MB", bytes / MIB, (bytes % MIB) * 10 / MIB)
    } else if bytes >= KIB {
        format!("{} KB", bytes / KIB)
    } else {
        format!("{bytes} B")
    }
}

fn argb_to_color(argb: u32) -> Color {
    let alpha = (argb >> 24) & 0xff;
    let base = Color::hex(DEFAULT_BG_RGB);
    if alpha == 0 {
        base
    } else if alpha == 0xff {
        Color::hex(argb & 0x00ff_ffff)
    } else {
        base.mix(Color::hex(argb & 0x00ff_ffff), alpha as f32 / 255.0)
    }
}

fn parse_hex_rgb(input: &str) -> Option<u32> {
    let trimmed = input.trim();
    let hex = trimmed.strip_prefix('#').unwrap_or(trimmed);
    if hex.len() == 6 {
        u32::from_str_radix(hex, 16).ok()
    } else if hex.len() == 3 {
        let mut expanded = String::with_capacity(6);
        for ch in hex.chars() {
            if !ch.is_ascii_hexdigit() {
                return None;
            }
            expanded.push(ch);
            expanded.push(ch);
        }
        u32::from_str_radix(&expanded, 16).ok()
    } else {
        None
    }
}

impl App for LadybirdBareUIApp {
    fn update(&mut self, app: &mut AppControl<'_>) {
        if !self.waker_registered {
            if let Ok(mut slot) = self.waker.lock() {
                *slot = Some(app.waker());
            }
            self.waker_registered = true;
        }
        let quit_requested = self.state.lock().unwrap_or_else(PoisonError::into_inner).quit_requested;
        if quit_requested || app.windows().is_empty() {
            if app.windows().is_empty() {
                self.bridge.quit();
            }
            app.quit();
        }
    }

    fn ui(&mut self, ui: &mut Ui<'_>) {
        self.sync_window_theme(ui);

        if ui.shortcut_pressed(Shortcut::command('l')) {
            self.focus_url_next = true;
        }
        if ui.shortcut_pressed(Shortcut::command('f')) {
            self.find_open = true;
            self.focus_find_next = true;
        }

        struct FrameSnapshot {
            tabs: Vec<TabSnapshot>,
            active_id: Option<u64>,
            mcp_enabled: bool,
            mcp_port: u16,
            mcp_paused: bool,
            devtools_enabled: bool,
            devtools_port: u16,
            pending_approval: Option<McpApproval>,
            pending_permission: Option<PermissionPrompt>,
            pending_js_dialog: Option<JsDialog>,
            pending_confirm: Option<ConfirmPrompt>,
            pending_notice: Option<String>,
            pending_select: Option<PendingSelectDropdown>,
            pending_context_menu: Option<PendingContextMenu>,
            pending_color_picker: Option<PendingColorPicker>,
            pending_date_picker: Option<PendingDatePicker>,
            pending_notification: Option<NotificationItem>,
            mcp_audit: Vec<McpAuditItem>,
            downloads: Vec<DownloadItem>,
            containers: Vec<ContainerInfo>,
            active_frame: Option<CpuFrame>,
        }

        let snap = {
            let st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            let active_id = st.active_view_id.or_else(|| st.tabs.first().map(|t| t.view_id));
            let active_frame = active_id
                .and_then(|id| st.tabs.iter().find(|t| t.view_id == id))
                .and_then(|t| t.frame.clone());
            FrameSnapshot {
                tabs: st
                    .tabs
                    .iter()
                    .map(|t| TabSnapshot {
                        view_id: t.view_id,
                        title: t.title.clone(),
                        url: t.url.clone(),
                        is_loading: t.is_loading,
                        can_go_back: t.can_go_back,
                        can_go_forward: t.can_go_forward,
                        hovered_url: t.hovered_url.clone(),
                        cursor: t.cursor,
                        zoom_percent: t.zoom_percent,
                        mcp_access_mode: t.mcp_access_mode,
                        container_id: t.container_id.clone(),
                        playing_audio: t.playing_audio,
                        is_muted: t.is_muted,
                        tooltip: t.tooltip.clone(),
                        find_result: t.find_result,
                        blocking_enabled: t.blocking_enabled,
                        blocked_count: t.blocked_count,
                        background_color: t.background_color,
                        crashed: t.crashed,
                        crash_reason: t.crash_reason.clone(),
                        revision: t.revision,
                    })
                    .collect(),
                active_id,
                mcp_enabled: st.mcp_enabled,
                mcp_port: st.mcp_port,
                mcp_paused: st.mcp_paused,
                devtools_enabled: st.devtools_enabled,
                devtools_port: st.devtools_port,
                pending_approval: st.pending_approvals.first().cloned(),
                pending_permission: st.pending_permissions.first().cloned(),
                pending_js_dialog: st.pending_js_dialogs.first().cloned(),
                pending_confirm: st.pending_confirms.first().cloned(),
                pending_notice: st.notices.first().cloned(),
                pending_select: st.select_dropdown.clone(),
                pending_context_menu: st.context_menu.clone(),
                pending_color_picker: st.color_picker.clone(),
                pending_date_picker: st.date_picker.clone(),
                pending_notification: st.notifications.first().cloned(),
                mcp_audit: st.mcp_audit.clone(),
                downloads: st.downloads.clone(),
                containers: st.containers.clone(),
                active_frame,
            }
        };
        let FrameSnapshot {
            tabs,
            active_id,
            mcp_enabled,
            mcp_port,
            mcp_paused,
            devtools_enabled,
            devtools_port,
            pending_approval,
            pending_permission,
            pending_js_dialog,
            pending_confirm,
            pending_notice,
            pending_select,
            mut pending_context_menu,
            mut pending_color_picker,
            mut pending_date_picker,
            pending_notification,
            mcp_audit,
            downloads,
            containers,
            active_frame,
        } = snap;
        let mut pending_select = pending_select;
        self.cached_frame = active_frame;
        self.last_viewport_sizes
            .retain(|id, _| tabs.iter().any(|t| t.view_id == *id));

        if let Some(dlg) = &pending_js_dialog {
            let sig = (dlg.view_id, dlg.kind, dlg.message.clone());
            if self.last_js_dialog_sig.as_ref() != Some(&sig) || self.last_js_dialog_prompt != dlg.default_value {
                self.last_js_dialog_sig = Some(sig);
                self.last_js_dialog_prompt = dlg.default_value.clone();
                self.js_prompt_draft = dlg.default_value.clone();
            }
        } else {
            self.last_js_dialog_sig = None;
            self.last_js_dialog_prompt.clear();
        }

        if let Some(cp) = &pending_color_picker {
            let sig = (cp.view_id, cp.initial_rgb);
            if self.last_color_picker_sig != Some(sig) {
                self.last_color_picker_sig = Some(sig);
                self.color_hex_draft = format!("#{:06x}", cp.initial_rgb & 0x00ff_ffff);
            }
        } else {
            self.last_color_picker_sig = None;
        }

        if let Some(dp) = &pending_date_picker {
            let sig = (dp.view_id, dp.input_type.clone(), dp.value.clone());
            if self.last_date_picker_sig.as_ref() != Some(&sig) {
                self.last_date_picker_sig = Some(sig);
                self.date_draft = dp.value.clone();
            }
        } else {
            self.last_date_picker_sig = None;
        }

        // Escape dismisses active transient overlays cleanly, answering Cancel for modal pickers.
        let has_ctx = pending_context_menu
            .as_ref()
            .is_some_and(|c| Some(c.view_id) == active_id);
        let has_sel = pending_select.as_ref().is_some_and(|s| Some(s.view_id) == active_id);
        let has_color = pending_color_picker
            .as_ref()
            .is_some_and(|c| Some(c.view_id) == active_id);
        let has_date = pending_date_picker
            .as_ref()
            .is_some_and(|d| Some(d.view_id) == active_id);
        if (has_ctx || has_sel || has_color || has_date || self.find_open) && ui.take_key(Key::Escape) {
            if has_ctx {
                let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                st.context_menu = None;
                pending_context_menu = None;
            } else if let Some(sel) = pending_select.take().filter(|s| Some(s.view_id) == active_id) {
                {
                    let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                    st.select_dropdown = None;
                }
                self.bridge.select_dropdown_answer(sel.view_id, false, 0);
            } else if let Some(cp) = pending_color_picker.take().filter(|c| Some(c.view_id) == active_id) {
                {
                    let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                    st.color_picker = None;
                }
                self.bridge.color_picker_answer(cp.view_id, false, 0);
            } else if let Some(dp) = pending_date_picker.take().filter(|d| Some(d.view_id) == active_id) {
                {
                    let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                    st.date_picker = None;
                }
                self.bridge.date_picker_answer(dp.view_id, false, "");
            } else if self.find_open {
                self.find_open = false;
                self.last_find_query.clear();
                if let Some(id) = active_id {
                    {
                        let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                        if let Some(tab) = st.tabs.iter_mut().find(|t| t.view_id == id) {
                            tab.find_result = None;
                        }
                    }
                    self.bridge.find_in_page(id, "", FIND_END);
                }
            }
        }

        let active_tab = active_id.and_then(|id| tabs.iter().find(|t| t.view_id == id));
        let active_title = active_tab.map_or("", |t| t.title.as_str());
        let committed_url = active_tab.map_or("", |t| t.url.as_str());
        let can_go_back = active_tab.is_some_and(|t| t.can_go_back);
        let can_go_forward = active_tab.is_some_and(|t| t.can_go_forward);
        let is_loading = active_tab.is_some_and(|t| t.is_loading);
        let hovered_url = active_tab.map_or("", |t| t.hovered_url.as_str());
        let active_cursor = active_tab.map_or(CursorIcon::Default, |t| t.cursor);
        let active_rev = active_tab.map_or(0, |t| t.revision);
        let active_zoom = active_tab.map_or(100, |t| t.zoom_percent);
        let active_mcp_mode = active_tab.map_or(0, |t| t.mcp_access_mode);
        let active_container = active_tab.map_or("", |t| t.container_id.as_str());
        let active_tooltip = active_tab.map_or("", |t| t.tooltip.as_str());
        let active_find_result = active_tab.and_then(|t| t.find_result);
        let active_blocked_count = active_tab.filter(|t| t.blocking_enabled).map_or(0, |t| t.blocked_count);
        let active_crashed = active_tab.is_some_and(|t| t.crashed);
        let active_crash_reason = active_tab.map_or("", |t| t.crash_reason.as_str());
        self.cached_bg_color = active_tab.map_or_else(|| Color::hex(DEFAULT_BG_RGB), |t| t.background_color);

        let desired_title = if active_title.is_empty() {
            String::from("Ladybird (BareUI)")
        } else {
            format!("{active_title} — Ladybird (BareUI)")
        };
        if self.last_window_title != desired_title {
            ui.set_title(&desired_title);
            self.last_window_title = desired_title;
        }

        self.sync_address_bar(active_id, committed_url);

        if ui.shortcut_pressed(Shortcut::command('t')) {
            self.bridge.create_tab("about:newtab");
        }
        if ui.shortcut_pressed(Shortcut::command(',')) {
            // Only `about:settings` is registered in `LibWebView::WebUI::pages()`;
            // `about:history`, `about:bookmarks`, and `about:processes` are Qt-only/nonexistent.
            self.bridge.create_tab("about:settings");
        }
        let cycle_prev = ui.input().shortcuts.contains(&Shortcut::new(Key::Tab).ctrl().shift());
        let cycle_next = !cycle_prev && ui.input().shortcuts.contains(&Shortcut::new(Key::Tab).ctrl());
        if (cycle_prev || cycle_next) && !tabs.is_empty() {
            let _ = ui.take_key(Key::Tab);
            if tabs.len() > 1 {
                let current_idx = active_id
                    .and_then(|id| tabs.iter().position(|t| t.view_id == id))
                    .unwrap_or(0);
                let next_idx = if cycle_prev {
                    (current_idx + tabs.len() - 1) % tabs.len()
                } else {
                    (current_idx + 1) % tabs.len()
                };
                self.bridge.select_tab(tabs[next_idx].view_id);
            }
        }
        for (idx, digit) in ('1'..='9').enumerate() {
            if ui.shortcut_pressed(Shortcut::command(digit))
                && let Some(tab) = tabs.get(idx)
            {
                self.bridge.select_tab(tab.view_id);
            }
        }
        if let Some(id) = active_id {
            if ui.shortcut_pressed(Shortcut::command('w')) {
                self.bridge.close_tab(id);
            }
            if ui.shortcut_pressed(Shortcut::command('r')) || ui.shortcut_pressed(Shortcut::new(Key::F5)) {
                self.bridge.navigate(id, NAV_RELOAD);
            }
            if ui.back_pressed() || ui.input().shortcuts.contains(&Shortcut::new(Key::Left).alt()) {
                let _ = ui.take_key(Key::Left);
                if can_go_back {
                    self.bridge.navigate(id, NAV_BACK);
                }
            }
            if ui.forward_pressed() || ui.input().shortcuts.contains(&Shortcut::new(Key::Right).alt()) {
                let _ = ui.take_key(Key::Right);
                if can_go_forward {
                    self.bridge.navigate(id, NAV_FORWARD);
                }
            }
            if ui.shortcut_pressed(Shortcut::command('=')) || ui.shortcut_pressed(Shortcut::command('+')) {
                self.bridge.zoom(id, 1);
            }
            if ui.shortcut_pressed(Shortcut::command('-')) {
                self.bridge.zoom(id, -1);
            }
            if ui.shortcut_pressed(Shortcut::command('0')) {
                self.bridge.zoom(id, 0);
            }
        }

        ui.column().w_fill().h_fill().children(|ui| {
            // 1. Tab strip + MCP shield indicator + theme toggle.
            ui.row().w_fill().px(8).py(6).gap(4).bg_surface().children(|ui| {
                for tab in &tabs {
                    let is_active = Some(tab.view_id) == active_id;
                    let label = truncate_tab_title(&tab.title);
                    ui.row().gap(2).children(|ui| {
                        let tab_btn = if is_active {
                            ui.button(&label).outline()
                        } else {
                            ui.button(&label).ghost()
                        };
                        if tab_btn.clicked() {
                            self.bridge.select_tab(tab.view_id);
                        }
                        if tab.playing_audio || tab.is_muted {
                            let (icon, label) = if tab.is_muted {
                                (IconName::VolumeOff, "Unmute tab")
                            } else {
                                (IconName::Volume, "Mute tab")
                            };
                            if ui
                                .button(label)
                                .icon(icon)
                                .icon_only()
                                .ghost()
                                .aria_label(label)
                                .tooltip(label)
                                .clicked()
                            {
                                self.bridge.toggle_mute(tab.view_id);
                            }
                        }
                        if ui
                            .button("Close tab")
                            .icon(IconName::Close)
                            .icon_only()
                            .ghost()
                            .aria_label("Close tab")
                            .tooltip("Close tab (Ctrl+W)")
                            .clicked()
                        {
                            self.bridge.close_tab(tab.view_id);
                        }
                    });
                }

                if ui
                    .button("New tab")
                    .icon(IconName::Plus)
                    .icon_only()
                    .ghost()
                    .aria_label("New tab")
                    .tooltip("New tab (Ctrl+T)")
                    .clicked()
                {
                    self.bridge.create_tab("about:newtab");
                }

                ui.spacer();

                if mcp_enabled {
                    let pill_label = if mcp_paused {
                        String::from("MCP PAUSED")
                    } else {
                        format!("MCP:{mcp_port}")
                    };
                    let btn = if mcp_paused {
                        ui.button(pill_label).danger()
                    } else {
                        ui.button(pill_label).outline()
                    };
                    if btn.tooltip("Toggle Agent / MCP drawer").clicked() {
                        self.side_drawer = if self.side_drawer == SideDrawer::Mcp {
                            SideDrawer::None
                        } else {
                            SideDrawer::Mcp
                        };
                    }
                } else if ui
                    .button("Enable MCP")
                    .outline()
                    .tooltip("Start embedded MCP server and open panel")
                    .clicked()
                {
                    self.bridge.mcp_toggle_enabled();
                    self.side_drawer = SideDrawer::Mcp;
                }

                let theme_icon = if self.dark_mode { IconName::Sun } else { IconName::Moon };
                if ui
                    .button("Theme")
                    .icon(theme_icon)
                    .icon_only()
                    .ghost()
                    .aria_label("Toggle theme")
                    .tooltip("Toggle light/dark theme")
                    .clicked()
                {
                    self.dark_mode = !self.dark_mode;
                }
            });

            ui.separator();

            // 2. Navigation bar + address input.
            ui.row().w_fill().px(8).py(6).gap(6).bg_surface().children(|ui| {
                if ui
                    .button("Back")
                    .icon(IconName::ArrowLeft)
                    .icon_only()
                    .ghost()
                    .disabled(!can_go_back || active_id.is_none())
                    .aria_label("Back")
                    .tooltip("Back")
                    .clicked()
                    && let Some(id) = active_id
                {
                    self.bridge.navigate(id, NAV_BACK);
                }

                if ui
                    .button("Forward")
                    .icon(IconName::ArrowRight)
                    .icon_only()
                    .ghost()
                    .disabled(!can_go_forward || active_id.is_none())
                    .aria_label("Forward")
                    .tooltip("Forward")
                    .clicked()
                    && let Some(id) = active_id
                {
                    self.bridge.navigate(id, NAV_FORWARD);
                }

                if is_loading {
                    if ui
                        .button("Stop")
                        .icon(IconName::Close)
                        .icon_only()
                        .ghost()
                        .disabled(active_id.is_none())
                        .aria_label("Stop")
                        .tooltip("Stop loading")
                        .clicked()
                        && let Some(id) = active_id
                    {
                        self.bridge.navigate(id, NAV_STOP);
                    }
                } else if ui
                    .button("Reload")
                    .icon(IconName::Refresh)
                    .icon_only()
                    .ghost()
                    .disabled(active_id.is_none())
                    .aria_label("Reload")
                    .tooltip("Reload (Ctrl+R)")
                    .clicked()
                    && let Some(id) = active_id
                {
                    self.bridge.navigate(id, NAV_RELOAD);
                }

                if ui
                    .button("Home")
                    .icon(IconName::Home)
                    .icon_only()
                    .ghost()
                    .disabled(active_id.is_none())
                    .aria_label("Home")
                    .tooltip("Home")
                    .clicked()
                    && let Some(id) = active_id
                {
                    self.bridge.load_url(id, "about:newtab");
                }

                let url_resp = ui
                    .text_input(&mut self.url_draft)
                    .w_fill()
                    .placeholder("Search or enter URL")
                    .aria_label("Address")
                    .response();
                if self.focus_url_next {
                    ui.focus(&url_resp);
                    self.focus_url_next = false;
                }
                if url_resp.submitted()
                    && let Some(id) = active_id
                {
                    let submitted = self.url_draft.trim().to_owned();
                    if !submitted.is_empty() {
                        self.bridge.load_url(id, &submitted);
                    }
                }

                if ui
                    .button("Find")
                    .icon(IconName::Search)
                    .icon_only()
                    .ghost()
                    .disabled(active_id.is_none())
                    .aria_label("Find in page")
                    .tooltip("Find in page (Ctrl+F)")
                    .clicked()
                {
                    self.find_open = !self.find_open;
                    if self.find_open {
                        self.focus_find_next = true;
                    } else if let Some(id) = active_id {
                        self.last_find_query.clear();
                        self.bridge.find_in_page(id, "", FIND_END);
                    }
                }

                if ui
                    .button("Downloads")
                    .icon(IconName::Download)
                    .icon_only()
                    .ghost()
                    .aria_label("Downloads")
                    .tooltip("Downloads")
                    .clicked()
                {
                    self.side_drawer = if self.side_drawer == SideDrawer::Downloads {
                        SideDrawer::None
                    } else {
                        SideDrawer::Downloads
                    };
                }

                if ui
                    .button("Containers")
                    .icon(IconName::Layers)
                    .icon_only()
                    .ghost()
                    .aria_label("Containers")
                    .tooltip("Tab containers")
                    .clicked()
                {
                    self.side_drawer = if self.side_drawer == SideDrawer::Containers {
                        SideDrawer::None
                    } else {
                        SideDrawer::Containers
                    };
                }
            });

            if self.find_open {
                ui.separator();
                ui.row().w_fill().px(10).py(5).gap(6).bg_surface().children(|ui| {
                    let find_resp = ui
                        .text_input(&mut self.find_query)
                        .w(280)
                        .placeholder("Find in page")
                        .aria_label("Find query")
                        .response();
                    if self.focus_find_next {
                        ui.focus(&find_resp);
                        self.focus_find_next = false;
                    }
                    if let Some(id) = active_id {
                        if self.find_query != self.last_find_query {
                            self.last_find_query = self.find_query.clone();
                            if self.find_query.is_empty() {
                                let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                                if let Some(tab) = st.tabs.iter_mut().find(|t| t.view_id == id) {
                                    tab.find_result = None;
                                }
                            }
                            self.bridge.find_in_page(id, &self.find_query, FIND_QUERY);
                        }
                        if find_resp.submitted() && !self.find_query.is_empty() {
                            self.bridge.find_in_page(id, &self.find_query, FIND_NEXT);
                        }
                    }

                    if ui
                        .button("Previous match")
                        .icon(IconName::ChevronUp)
                        .icon_only()
                        .ghost()
                        .disabled(active_id.is_none() || self.find_query.is_empty())
                        .aria_label("Previous match")
                        .tooltip("Previous match")
                        .clicked()
                        && let Some(id) = active_id
                    {
                        self.bridge.find_in_page(id, &self.find_query, FIND_PREV);
                    }

                    if ui
                        .button("Next match")
                        .icon(IconName::ChevronDown)
                        .icon_only()
                        .ghost()
                        .disabled(active_id.is_none() || self.find_query.is_empty())
                        .aria_label("Next match")
                        .tooltip("Next match")
                        .clicked()
                        && let Some(id) = active_id
                    {
                        self.bridge.find_in_page(id, &self.find_query, FIND_NEXT);
                    }

                    if !self.find_query.is_empty()
                        && let Some((idx, total)) = active_find_result
                    {
                        let match_label = if total == 0 {
                            String::from("No matches")
                        } else {
                            format!("{} of {total}", idx.saturating_add(1))
                        };
                        ui.text(match_label).text_sm().muted();
                    }

                    ui.spacer();
                    if ui
                        .button("Close find")
                        .icon(IconName::Close)
                        .icon_only()
                        .ghost()
                        .aria_label("Close find")
                        .tooltip("Close find bar")
                        .clicked()
                    {
                        self.find_open = false;
                        self.last_find_query.clear();
                        if let Some(id) = active_id {
                            {
                                let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                                if let Some(tab) = st.tabs.iter_mut().find(|t| t.view_id == id) {
                                    tab.find_result = None;
                                }
                            }
                            self.bridge.find_in_page(id, "", FIND_END);
                        }
                    }
                });
            }

            if active_crashed && let Some(id) = active_id {
                ui.separator();
                ui.row().w_fill().px(10).py(8).gap(8).bg_muted().children(|ui| {
                    let msg = if active_crash_reason.is_empty() {
                        String::from("This tab crashed. Reload to recover.")
                    } else {
                        format!("Tab crashed ({active_crash_reason}). Reload to recover.")
                    };
                    ui.text(msg).text_sm().font_bold();
                    ui.spacer();
                    if ui.button("Reload tab").primary().clicked() {
                        self.bridge.navigate(id, NAV_RELOAD);
                    }
                });
            }

            if let Some(notice) = &pending_notice {
                ui.separator();
                ui.row().w_fill().px(10).py(6).gap(8).bg_muted().children(|ui| {
                    ui.text(notice).text_sm();
                    ui.spacer();
                    if ui.button("Dismiss").outline().clicked() {
                        let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                        if let Some(pos) = st.notices.iter().position(|n| n == notice) {
                            st.notices.remove(pos);
                        }
                    }
                });
            }

            if let Some(notif) = &pending_notification {
                ui.separator();
                ui.row().w_fill().px(10).py(6).gap(8).bg_muted().children(|ui| {
                    let heading = if notif.title.is_empty() {
                        String::from("Notification")
                    } else {
                        notif.title.clone()
                    };
                    ui.text(heading).text_sm().font_bold();
                    if !notif.body.is_empty() {
                        ui.text(&notif.body).text_sm();
                    }
                    if !notif.origin.is_empty() {
                        ui.text(&notif.origin).text_sm().muted();
                    }
                    ui.spacer();
                    if ui.button("Focus").primary().clicked() {
                        {
                            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                            st.notifications.retain(|n| n.id != notif.id);
                        }
                        self.bridge.notification_action(notif.id, NOTIF_ACTION_FOCUS);
                    }
                    if ui.button("Dismiss").outline().clicked() {
                        {
                            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                            st.notifications.retain(|n| n.id != notif.id);
                        }
                        self.bridge.notification_action(notif.id, NOTIF_ACTION_DISMISS);
                    }
                });
            }

            // 3. Inline MCP Security Shield, Permission, and JS Dialog banners.
            if let Some(req) = &pending_approval {
                ui.separator();
                ui.row().w_fill().px(10).py(6).gap(8).bg_muted().children(|ui| {
                    ui.text(format_args!(
                        "MCP Approval [{}]: {} {}",
                        req.action_kind, req.summary, req.details
                    ))
                    .text_sm();
                    ui.spacer();
                    if ui.button("Approve").primary().clicked() {
                        self.bridge.mcp_approval_answer(req.view_id, req.answer_id, true);
                    }
                    if ui.button("Deny").danger().clicked() {
                        self.bridge.mcp_approval_answer(req.view_id, req.answer_id, false);
                    }
                });
            }

            if let Some(perm) = &pending_permission {
                ui.separator();
                ui.row().w_fill().px(10).py(6).gap(6).bg_muted().children(|ui| {
                    ui.text(format_args!(
                        "Permission [{}] requested by {}",
                        perm.permission_name, perm.origin
                    ))
                    .text_sm();
                    ui.spacer();
                    for (label, outcome, primary, danger) in [
                        ("Allow once", PERM_ALLOW_ONCE, true, false),
                        ("Always", PERM_ALLOW_ALWAYS, false, false),
                        ("Block", PERM_BLOCK, false, true),
                    ] {
                        let btn = if primary {
                            ui.button(label).primary()
                        } else if danger {
                            ui.button(label).danger()
                        } else {
                            ui.button(label).outline()
                        };
                        if btn.clicked() {
                            {
                                let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                                st.pending_permissions
                                    .retain(|p| !(p.view_id == perm.view_id && p.answer_id == perm.answer_id));
                            }
                            self.bridge.permission_answer(perm.view_id, perm.answer_id, outcome);
                        }
                    }
                });
            }

            if let Some(dlg) = &pending_js_dialog {
                ui.separator();
                ui.row().w_fill().px(10).py(6).gap(8).bg_muted().children(|ui| {
                    ui.text(&dlg.message).text_sm();
                    if dlg.kind == JS_PROMPT {
                        ui.text_input(&mut self.js_prompt_draft)
                            .w(220)
                            .placeholder("Prompt input")
                            .aria_label("JavaScript prompt response");
                    }
                    ui.spacer();
                    if ui.button("OK").primary().clicked() {
                        let resp_text = if dlg.kind == JS_PROMPT {
                            self.js_prompt_draft.clone()
                        } else {
                            String::new()
                        };
                        {
                            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                            if let Some(pos) = st.pending_js_dialogs.iter().position(|d| {
                                d.view_id == dlg.view_id && d.kind == dlg.kind && d.message == dlg.message
                            }) {
                                st.pending_js_dialogs.remove(pos);
                            }
                        }
                        self.bridge.js_dialog_answer(dlg.view_id, dlg.kind, true, &resp_text);
                    }
                    if dlg.kind != JS_ALERT && ui.button("Cancel").outline().clicked() {
                        {
                            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                            if let Some(pos) = st.pending_js_dialogs.iter().position(|d| {
                                d.view_id == dlg.view_id && d.kind == dlg.kind && d.message == dlg.message
                            }) {
                                st.pending_js_dialogs.remove(pos);
                            }
                        }
                        self.bridge.js_dialog_answer(dlg.view_id, dlg.kind, false, "");
                    }
                });
            }

            if let Some(cfm) = &pending_confirm {
                ui.separator();
                ui.row().w_fill().px(10).py(6).gap(8).bg_muted().children(|ui| {
                    ui.text(&cfm.message).text_sm();
                    ui.spacer();
                    let ok_label = if cfm.confirm_label.is_empty() {
                        "Allow"
                    } else {
                        cfm.confirm_label.as_str()
                    };
                    let cancel_label = if cfm.cancel_label.is_empty() {
                        "Cancel"
                    } else {
                        cfm.cancel_label.as_str()
                    };
                    if ui.button(ok_label).primary().clicked() {
                        {
                            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                            st.pending_confirms
                                .retain(|c| !(c.view_id == cfm.view_id && c.answer_id == cfm.answer_id));
                        }
                        self.bridge.confirm_answer(cfm.view_id, cfm.answer_id, true);
                    }
                    if ui.button(cancel_label).outline().clicked() {
                        {
                            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                            st.pending_confirms
                                .retain(|c| !(c.view_id == cfm.view_id && c.answer_id == cfm.answer_id));
                        }
                        self.bridge.confirm_answer(cfm.view_id, cfm.answer_id, false);
                    }
                });
            }

            if let Some(ctx) = &pending_context_menu
                && Some(ctx.view_id) == active_id
            {
                ui.separator();
                ui.row().w_fill().px(10).py(6).gap(6).bg_muted().children(|ui| {
                    let mut dismissed = false;
                    if can_go_back && ui.button("Back").outline().clicked() {
                        dismissed = true;
                        self.bridge.navigate(ctx.view_id, NAV_BACK);
                    }
                    if can_go_forward && ui.button("Forward").outline().clicked() {
                        dismissed = true;
                        self.bridge.navigate(ctx.view_id, NAV_FORWARD);
                    }
                    if ui.button("Reload").outline().clicked() {
                        dismissed = true;
                        self.bridge.navigate(ctx.view_id, NAV_RELOAD);
                    }
                    if ctx.has_selection && ui.button("Copy").outline().clicked() {
                        dismissed = true;
                        self.bridge.context_menu_action(ctx.view_id, CTX_ACTION_COPY);
                    }
                    if ctx.is_editable {
                        for (label, act) in [
                            ("Cut", CTX_ACTION_CUT),
                            ("Paste", CTX_ACTION_PASTE),
                            ("Select All", CTX_ACTION_SELECT_ALL),
                        ] {
                            if ui.button(label).outline().clicked() {
                                dismissed = true;
                                self.bridge.context_menu_action(ctx.view_id, act);
                            }
                        }
                    }
                    if !ctx.link_url.is_empty() {
                        if ui.button("Open Link").primary().clicked() {
                            dismissed = true;
                            self.bridge
                                .context_menu_action(ctx.view_id, CTX_ACTION_OPEN_LINK_NEW_TAB);
                        }
                        if ui.button("Copy Link").outline().clicked() {
                            dismissed = true;
                            self.bridge.context_menu_action(ctx.view_id, CTX_ACTION_COPY_LINK);
                        }
                    }
                    if !ctx.image_url.is_empty() {
                        if ui.button("Open Image").outline().clicked() {
                            dismissed = true;
                            self.bridge
                                .context_menu_action(ctx.view_id, CTX_ACTION_OPEN_IMAGE_NEW_TAB);
                        }
                        if ui.button("Save Image").outline().clicked() {
                            dismissed = true;
                            self.bridge.context_menu_action(ctx.view_id, CTX_ACTION_SAVE_IMAGE);
                        }
                    }
                    if ctx.can_view_source && ui.button("View Source").outline().clicked() {
                        dismissed = true;
                        self.bridge.context_menu_action(ctx.view_id, CTX_ACTION_VIEW_SOURCE);
                    }
                    if ui.button("Screenshot").outline().clicked() {
                        dismissed = true;
                        self.bridge.context_menu_action(ctx.view_id, CTX_ACTION_SCREENSHOT);
                    }
                    ui.spacer();
                    if ui.button("Close").ghost().clicked() {
                        dismissed = true;
                    }
                    if dismissed {
                        let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                        st.context_menu = None;
                    }
                });
            }

            if let Some(cp) = &pending_color_picker
                && Some(cp.view_id) == active_id
            {
                ui.separator();
                ui.row().w_fill().px(10).py(6).gap(6).bg_muted().children(|ui| {
                    ui.text("Color").text_sm().font_bold();
                    let parsed_rgb = parse_hex_rgb(&self.color_hex_draft);
                    let preview_color = Color::hex(parsed_rgb.unwrap_or(cp.initial_rgb));
                    ui.canvas(20, 20).rounded(4).paint(move |p| {
                        p.rounded(Rect::new(0.0, 0.0, 20.0, 20.0), 4.0, preview_color);
                    });
                    let hex_resp = ui
                        .text_input(&mut self.color_hex_draft)
                        .w(105)
                        .placeholder("#rrggbb")
                        .aria_label("Color hex value")
                        .response();
                    for &(label, rgb) in COLOR_PRESETS {
                        if ui.button(label).outline().tooltip(label).clicked() {
                            self.color_hex_draft = format!("#{:06x}", rgb & 0x00ff_ffff);
                        }
                    }
                    ui.spacer();
                    let apply_clicked = ui.button("Apply").primary().clicked();
                    if (apply_clicked || hex_resp.submitted())
                        && let Some(rgb) = parse_hex_rgb(&self.color_hex_draft)
                    {
                        {
                            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                            st.color_picker = None;
                        }
                        self.bridge.color_picker_answer(cp.view_id, true, rgb);
                    }
                    if ui.button("Cancel").outline().clicked() {
                        {
                            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                            st.color_picker = None;
                        }
                        self.bridge.color_picker_answer(cp.view_id, false, 0);
                    }
                });
            }

            if let Some(dp) = &pending_date_picker
                && Some(dp.view_id) == active_id
            {
                ui.separator();
                ui.row().w_fill().px(10).py(6).gap(6).bg_muted().children(|ui| {
                    let kind_label = if dp.input_type.is_empty() {
                        String::from("Picker [date]")
                    } else {
                        format!("Picker [{}]", dp.input_type)
                    };
                    ui.text(kind_label).text_sm().font_bold();
                    let date_resp = ui
                        .text_input(&mut self.date_draft)
                        .w(180)
                        .placeholder(&dp.input_type)
                        .aria_label("Date or time value")
                        .response();
                    if !dp.minimum.is_empty() || !dp.maximum.is_empty() {
                        let range_hint = match (dp.minimum.is_empty(), dp.maximum.is_empty()) {
                            (false, false) => format!("min {} .. max {}", dp.minimum, dp.maximum),
                            (false, true) => format!("min {}", dp.minimum),
                            (true, false) => format!("max {}", dp.maximum),
                            (true, true) => String::new(),
                        };
                        ui.text(range_hint).text_sm().muted();
                    }
                    ui.spacer();
                    let set_clicked = ui.button("Set").primary().clicked();
                    if set_clicked || date_resp.submitted() {
                        let picked = self.date_draft.trim().to_owned();
                        {
                            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                            st.date_picker = None;
                        }
                        self.bridge.date_picker_answer(dp.view_id, true, &picked);
                    }
                    if ui.button("Cancel").outline().clicked() {
                        {
                            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                            st.date_picker = None;
                        }
                        self.bridge.date_picker_answer(dp.view_id, false, "");
                    }
                });
            }

            if let Some(sel) = &pending_select
                && Some(sel.view_id) == active_id
            {
                ui.separator();
                ui.column().w_fill().px(10).py(6).gap(4).bg_muted().children(|ui| {
                    ui.row().w_fill().gap(6).children(|ui| {
                        ui.text("Select option").text_sm().font_bold();
                        ui.spacer();
                        if ui.button("Cancel").ghost().clicked() {
                            {
                                let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                                st.select_dropdown = None;
                            }
                            self.bridge.select_dropdown_answer(sel.view_id, false, 0);
                        }
                    });
                    let scroll_h = (sel.options.len().min(6) as f32 * 32.0).max(40.0);
                    ui.scroll().w_fill().h(scroll_h).gap(3).children(|ui| {
                        for opt in &sel.options {
                            if opt.is_separator {
                                ui.separator();
                            } else if opt.is_group_header {
                                ui.text(&opt.label).text_sm().font_bold().muted();
                            } else {
                                let btn = if opt.selected {
                                    ui.button(&opt.label).primary()
                                } else {
                                    ui.button(&opt.label).outline()
                                };
                                if btn.disabled(opt.disabled).clicked() {
                                    {
                                        let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                                        st.select_dropdown = None;
                                    }
                                    self.bridge.select_dropdown_answer(sel.view_id, true, opt.id);
                                }
                            }
                        }
                    });
                });
            }

            ui.separator();

            // 4. WebContent CPU viewport + collapsible Agent / MCP drawer.
            ui.row().w_fill().h_fill().children(|ui| {
                let viewport = ui
                    .custom_area(VIEWPORT_TAG, Sizing::FILL, Sizing::FILL)
                    .opaque()
                    .ime()
                    .keys(VIEWPORT_KEYS)
                    .revision(active_rev)
                    .aria_label("Ladybird web viewport")
                    .response();

                let rect = viewport.rect();
                self.viewport_rect = rect;
                let logical_w = rect.w.round().max(0.0) as u32;
                let logical_h = rect.h.round().max(0.0) as u32;
                let scale = ui.scale_factor();

                if let Some(id) = active_id
                    && logical_w > 0
                    && logical_h > 0
                {
                    let needs_resize = self
                        .last_viewport_sizes
                        .get(&id)
                        .is_none_or(|&(w, h, s)| w != logical_w || h != logical_h || (s - scale).abs() > f32::EPSILON);
                    if needs_resize {
                        self.last_viewport_sizes.insert(id, (logical_w, logical_h, scale));
                        self.bridge.resize(id, logical_w, logical_h, scale);
                    }

                    let hovered = viewport.hovered();
                    if hovered {
                        ui.set_cursor(active_cursor);
                    }
                    if let Some((px, py)) = ui.pointer() {
                        let local_x = (px - rect.x).max(0.0);
                        let local_y = (py - rect.y).max(0.0);
                        let in_bounds = rect.contains(px, py);

                        if hovered || in_bounds {
                            let moved = self
                                .last_pointer_pos
                                .is_none_or(|(lx, ly)| (lx - local_x).abs() >= 0.5 || (ly - local_y).abs() >= 0.5);
                            if moved {
                                self.last_pointer_pos = Some((local_x, local_y));
                                self.bridge.mouse_move(id, local_x, local_y);
                            }
                        }
                        if in_bounds && (ui.input().pressed || ui.input().secondary) {
                            ui.focus(&viewport);
                        }
                        if in_bounds && ui.input().pressed {
                            if pending_context_menu.is_some() {
                                let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                                st.context_menu = None;
                            }
                            self.last_pointer_down = true;
                            self.bridge.mouse_down(id, local_x, local_y, MOUSE_PRIMARY);
                        }
                        if in_bounds && ui.input().secondary {
                            self.bridge.mouse_down(id, local_x, local_y, MOUSE_SECONDARY);
                            self.bridge.mouse_up(id, local_x, local_y, MOUSE_SECONDARY);
                        }
                        if ui.input().released && self.last_pointer_down {
                            self.last_pointer_down = false;
                            self.bridge.mouse_up(id, local_x, local_y, MOUSE_PRIMARY);
                        }

                        let (dx, dy) = (ui.input().scroll_x, ui.input().scroll);
                        if hovered && (dx.abs() > f32::EPSILON || dy.abs() > f32::EPSILON) {
                            self.bridge.wheel(id, local_x, local_y, dx, dy);
                        }
                    } else {
                        self.last_pointer_down = false;
                        self.last_pointer_pos = None;
                    }

                    for &(key, code) in KEY_CODE_MAP {
                        if ui.key_pressed_on(&viewport, key) {
                            self.bridge.key_event(id, code as u32, true);
                            self.bridge.key_event(id, code as u32, false);
                        }
                    }
                    for &(key, action) in EDIT_KEY_MAP {
                        if ui.key_pressed_on(&viewport, key) {
                            self.bridge.edit_action(id, action);
                        }
                    }
                    let paste_shortcut = viewport.focused() && ui.shortcut_pressed(Shortcut::command('v'));
                    if paste_shortcut {
                        self.bridge.edit_action(id, EDIT_PASTE);
                    }
                    if !paste_shortcut && let Some(ime) = ui.ime_on(&viewport) {
                        let committed = ime.text();
                        if !committed.is_empty() {
                            self.bridge.commit_text(id, committed);
                        }
                    }
                }

                if self.side_drawer == SideDrawer::Mcp {
                    ui.vertical_separator();
                    ui.column()
                        .w(300)
                        .h_fill()
                        .px(10)
                        .py(8)
                        .gap(6)
                        .bg_surface()
                        .children(|ui| {
                            ui.row().w_fill().gap(6).children(|ui| {
                                ui.text("Agent / MCP").font_bold();
                                ui.spacer();
                                if ui
                                    .button("Close MCP drawer")
                                    .icon(IconName::Close)
                                    .icon_only()
                                    .ghost()
                                    .aria_label("Close MCP drawer")
                                    .tooltip("Close MCP drawer")
                                    .clicked()
                                {
                                    self.side_drawer = SideDrawer::None;
                                }
                            });

                            let endpoint_label = if mcp_enabled {
                                format!("http://127.0.0.1:{mcp_port}/mcp")
                            } else {
                                String::from("Server disabled")
                            };
                            ui.row().w_fill().gap(6).children(|ui| {
                                ui.text(&endpoint_label).text_sm().muted();
                                ui.spacer();
                                if mcp_enabled && ui.button("Copy URL").ghost().clicked() {
                                    ui.copy_text(&endpoint_label);
                                }
                            });

                            ui.row().w_fill().gap(6).children(|ui| {
                                let power_label = if mcp_enabled { "Stop MCP" } else { "Start MCP" };
                                if ui.button(power_label).outline().clicked() {
                                    self.bridge.mcp_toggle_enabled();
                                }
                                if mcp_enabled {
                                    let pause_label = if mcp_paused { "Resume" } else { "Pause" };
                                    let pause_btn = if mcp_paused {
                                        ui.button(pause_label).primary()
                                    } else {
                                        ui.button(pause_label).danger()
                                    };
                                    if pause_btn.clicked() {
                                        self.bridge.mcp_toggle_pause(!mcp_paused);
                                    }
                                }
                            });

                            ui.separator();
                            ui.row().w_fill().gap(6).children(|ui| {
                                let devtools_label = if devtools_enabled {
                                    format!("DevTools: 127.0.0.1:{devtools_port}")
                                } else {
                                    String::from("DevTools: off")
                                };
                                ui.text(devtools_label).text_sm().muted();
                                ui.spacer();
                                let btn_label = if devtools_enabled {
                                    "Stop DevTools"
                                } else {
                                    "Start DevTools"
                                };
                                if ui.button(btn_label).outline().clicked() {
                                    self.bridge.toggle_devtools();
                                }
                            });

                            if let Some(id) = active_id {
                                ui.separator();
                                ui.text("Active Tab Policy").text_sm().font_bold();
                                if !active_container.is_empty() {
                                    ui.text(format_args!("Container: {active_container}")).text_sm().muted();
                                }
                                ui.column().w_fill().gap(4).children(|ui| {
                                    for chunk in MCP_MODE_OPTIONS.chunks(3) {
                                        ui.row().w_fill().gap(4).children(|ui| {
                                            for &(mode, label) in chunk {
                                                let btn = if active_mcp_mode == mode {
                                                    ui.button(label).primary()
                                                } else {
                                                    ui.button(label).outline()
                                                };
                                                if btn.clicked() {
                                                    self.bridge.set_tab_mcp_mode(id, mode);
                                                }
                                            }
                                        });
                                    }
                                });
                            }

                            ui.separator();
                            ui.text("Recent MCP Calls").text_sm().font_bold();

                            ui.scroll().w_fill().h_fill().children(|ui| {
                                if mcp_audit.is_empty() {
                                    ui.text("No MCP tool calls yet.").text_sm().muted();
                                } else {
                                    for item in &mcp_audit {
                                        ui.column().w_fill().px(8).py(6).gap(2).bg_muted().children(|ui| {
                                            ui.text(format_args!("[{}] {}", item.outcome, item.tool_name))
                                                .text_sm()
                                                .font_bold();
                                            if !item.origin.is_empty() {
                                                ui.text(&item.origin).text_sm().muted();
                                            }
                                            if !item.detail.is_empty() {
                                                ui.text(&item.detail).text_sm();
                                            }
                                        });
                                    }
                                }
                            });
                        });
                } else if self.side_drawer == SideDrawer::Downloads {
                    ui.vertical_separator();
                    ui.column()
                        .w(300)
                        .h_fill()
                        .px(10)
                        .py(8)
                        .gap(6)
                        .bg_surface()
                        .children(|ui| {
                            ui.row().w_fill().gap(6).children(|ui| {
                                ui.text("Downloads").font_bold();
                                ui.spacer();
                                if ui.button("Clear finished").ghost().clicked() {
                                    self.bridge.download_action(0, DL_ACTION_CLEAR_INACTIVE);
                                }
                                if ui
                                    .button("Close downloads")
                                    .icon(IconName::Close)
                                    .icon_only()
                                    .ghost()
                                    .aria_label("Close downloads")
                                    .tooltip("Close downloads")
                                    .clicked()
                                {
                                    self.side_drawer = SideDrawer::None;
                                }
                            });

                            ui.separator();
                            ui.scroll().w_fill().h_fill().children(|ui| {
                                if downloads.is_empty() {
                                    ui.text("No downloads yet.").text_sm().muted();
                                } else {
                                    for dl in &downloads {
                                        ui.column().w_fill().px(8).py(6).gap(4).bg_muted().children(|ui| {
                                            ui.text(&dl.filename).text_sm().font_bold();
                                            let status_line = match dl.status {
                                                DL_IN_PROGRESS => {
                                                    if let Some(pct) = dl
                                                        .downloaded_bytes
                                                        .saturating_mul(100)
                                                        .checked_div(dl.total_bytes)
                                                    {
                                                        format!(
                                                            "{pct}% ({} / {})",
                                                            format_bytes(dl.downloaded_bytes),
                                                            format_bytes(dl.total_bytes)
                                                        )
                                                    } else {
                                                        format!("Downloading ({})", format_bytes(dl.downloaded_bytes))
                                                    }
                                                }
                                                DL_PAUSED => format!("Paused ({})", format_bytes(dl.downloaded_bytes)),
                                                DL_COMPLETED => {
                                                    format!("Completed ({})", format_bytes(dl.downloaded_bytes))
                                                }
                                                DL_CANCELED => String::from("Canceled"),
                                                _ => {
                                                    if dl.error_msg.is_empty() {
                                                        String::from("Failed")
                                                    } else {
                                                        format!("Failed: {}", dl.error_msg)
                                                    }
                                                }
                                            };
                                            ui.text(status_line).text_sm().muted();
                                            if dl.status == DL_IN_PROGRESS || dl.status == DL_PAUSED {
                                                ui.row().gap(6).children(|ui| {
                                                    if dl.status == DL_IN_PROGRESS
                                                        && ui.button("Pause").outline().clicked()
                                                    {
                                                        self.bridge.download_action(dl.id, DL_ACTION_PAUSE);
                                                    } else if dl.status == DL_PAUSED
                                                        && ui.button("Resume").primary().clicked()
                                                    {
                                                        self.bridge.download_action(dl.id, DL_ACTION_RESUME);
                                                    }
                                                    if ui.button("Cancel").danger().clicked() {
                                                        self.bridge.download_action(dl.id, DL_ACTION_CANCEL);
                                                    }
                                                });
                                            }
                                        });
                                    }
                                }
                            });
                        });
                } else if self.side_drawer == SideDrawer::Containers {
                    ui.vertical_separator();
                    ui.column()
                        .w(300)
                        .h_fill()
                        .px(10)
                        .py(8)
                        .gap(6)
                        .bg_surface()
                        .children(|ui| {
                            ui.row().w_fill().gap(6).children(|ui| {
                                ui.text("Containers").font_bold();
                                ui.spacer();
                                if ui
                                    .button("Close containers")
                                    .icon(IconName::Close)
                                    .icon_only()
                                    .ghost()
                                    .aria_label("Close containers")
                                    .tooltip("Close containers")
                                    .clicked()
                                {
                                    self.side_drawer = SideDrawer::None;
                                }
                            });

                            ui.row().w_fill().gap(6).children(|ui| {
                                let name_resp = ui
                                    .text_input(&mut self.new_container_name)
                                    .w_fill()
                                    .placeholder("New container name")
                                    .aria_label("New container name")
                                    .response();
                                let create_clicked = ui.button("Create").primary().clicked();
                                if (create_clicked || name_resp.submitted())
                                    && !self.new_container_name.trim().is_empty()
                                {
                                    let name = self.new_container_name.trim().to_owned();
                                    self.new_container_name.clear();
                                    self.bridge.create_container(&name, "blue");
                                }
                            });

                            ui.separator();
                            ui.scroll().w_fill().h_fill().children(|ui| {
                                if containers.is_empty() {
                                    ui.text("No containers available.").text_sm().muted();
                                } else {
                                    for c in &containers {
                                        ui.column().w_fill().px(8).py(6).gap(4).bg_muted().children(|ui| {
                                            ui.text(&c.name).text_sm().font_bold();
                                            ui.text(&c.id).text_sm().muted();
                                            ui.row().gap(6).children(|ui| {
                                                if ui.button("New Tab").outline().clicked() {
                                                    self.bridge.create_tab_in_container("about:newtab", &c.id);
                                                }
                                                if c.id != "default"
                                                    && !c.id.is_empty()
                                                    && ui.button("Delete").danger().clicked()
                                                {
                                                    self.bridge.delete_container(&c.id);
                                                }
                                            });
                                        });
                                    }
                                }
                            });
                        });
                }
            });

            // 5. Status bar.
            ui.separator();
            let left_status = if !hovered_url.is_empty() {
                format!("Link: {hovered_url}")
            } else if !active_tooltip.is_empty() {
                active_tooltip.to_owned()
            } else if is_loading {
                String::from("Loading...")
            } else {
                String::from("Ladybird + BareUI")
            };
            let active_dls: Vec<&DownloadItem> = downloads.iter().filter(|d| d.status == DL_IN_PROGRESS).collect();
            let dl_info = if active_dls.is_empty() {
                String::new()
            } else if active_dls.len() == 1 {
                let dl = active_dls[0];
                if let Some(pct) = dl.downloaded_bytes.saturating_mul(100).checked_div(dl.total_bytes) {
                    format!("DL: {} {pct}% | ", dl.filename)
                } else {
                    format!("DL: {} | ", dl.filename)
                }
            } else {
                format!("DL: {} active | ", active_dls.len())
            };
            let frame_info = self.cached_frame.as_ref().map_or_else(
                || String::from("no frame"),
                |f| format!("{}x{} stride={}B", f.width, f.height, f.stride_bytes),
            );
            let mcp_info = if mcp_enabled {
                if mcp_paused {
                    format!("MCP:{mcp_port} PAUSED")
                } else {
                    format!("MCP:{mcp_port}")
                }
            } else {
                String::from("MCP:off")
            };
            let blocking_info = if active_blocked_count > 0 {
                format!("Blocked: {active_blocked_count} | ")
            } else {
                String::new()
            };
            let zoom_info = if active_zoom == 100 {
                String::new()
            } else {
                format!("{active_zoom}% | ")
            };
            ui.row().w_fill().px(10).py(4).gap(12).bg_muted().children(|ui| {
                ui.text(left_status).text_sm();
                ui.spacer();
                ui.text(format_args!(
                    "{blocking_info}{dl_info}{zoom_info}{frame_info} | {mcp_info} | tabs: {}",
                    tabs.len()
                ))
                .text_sm()
                .muted();
            });
        });
    }

    fn paint(&mut self, tag: u32, frame: &mut Frame<'_>, rect: Rect) {
        if tag != VIEWPORT_TAG {
            return;
        }
        frame.rect(rect, self.cached_bg_color);
        if let Some(cpu_frame) = &self.cached_frame {
            frame.pixels_strided(
                (rect.x, rect.y),
                (cpu_frame.width, cpu_frame.height),
                cpu_frame.stride_bytes,
                &cpu_frame.pixels,
                PixelFormat::Bgrx,
                rect,
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use bareui::accesskit::{Action, ActionRequest, Role, TreeId};
    use bareui::{Context, Offscreen, Theme};

    use super::{HostBridge, LadybirdBareUIApp, UiStateHandle};

    #[derive(Default)]
    struct RecordingBridge {
        events: Mutex<Vec<String>>,
    }

    impl RecordingBridge {
        fn record(&self, entry: impl Into<String>) {
            self.events.lock().unwrap().push(entry.into());
        }

        fn events(&self) -> Vec<String> {
            self.events.lock().unwrap().clone()
        }
    }

    impl HostBridge for RecordingBridge {
        fn create_tab(&self, url: &str) {
            self.record(format!("create_tab:{url}"));
        }
        fn close_tab(&self, view_id: u64) {
            self.record(format!("close_tab:{view_id}"));
        }
        fn select_tab(&self, view_id: u64) {
            self.record(format!("select_tab:{view_id}"));
        }
        fn load_url(&self, view_id: u64, url: &str) {
            self.record(format!("load_url:{view_id}:{url}"));
        }
        fn navigate(&self, view_id: u64, action: u8) {
            self.record(format!("navigate:{view_id}:{action}"));
        }
        fn resize(&self, view_id: u64, width: u32, height: u32, _scale: f32) {
            self.record(format!("resize:{view_id}:{width}x{height}"));
        }
        fn mouse_move(&self, _view_id: u64, _x: f32, _y: f32) {}
        fn mouse_down(&self, _view_id: u64, _x: f32, _y: f32, _button: u8) {}
        fn mouse_up(&self, _view_id: u64, _x: f32, _y: f32, _button: u8) {}
        fn wheel(&self, _view_id: u64, _x: f32, _y: f32, _dx: f32, _dy: f32) {}
        fn key_event(&self, _view_id: u64, _key_code: u32, _is_down: bool) {}
        fn commit_text(&self, _view_id: u64, _text: &str) {}
        fn mcp_toggle_pause(&self, paused: bool) {
            self.record(format!("mcp_pause:{paused}"));
        }
        fn mcp_approval_answer(&self, view_id: u64, answer_id: u64, allow: bool) {
            self.record(format!("mcp_approval:{view_id}:{answer_id}:{allow}"));
        }
        fn mcp_toggle_enabled(&self) {
            self.record("mcp_toggle_enabled");
        }
        fn zoom(&self, view_id: u64, delta: i8) {
            self.record(format!("zoom:{view_id}:{delta}"));
        }
        fn find_in_page(&self, view_id: u64, query: &str, direction: i8) {
            self.record(format!("find:{view_id}:{direction}:{query}"));
        }
        fn edit_action(&self, view_id: u64, action: u8) {
            self.record(format!("edit:{view_id}:{action}"));
        }
        fn set_tab_mcp_mode(&self, view_id: u64, mode: u8) {
            self.record(format!("mcp_mode:{view_id}:{mode}"));
        }
        fn permission_answer(&self, view_id: u64, answer_id: u64, outcome: u8) {
            self.record(format!("perm:{view_id}:{answer_id}:{outcome}"));
        }
        fn js_dialog_answer(&self, view_id: u64, kind: u8, accepted: bool, response_text: &str) {
            self.record(format!("js:{view_id}:{kind}:{accepted}:{response_text}"));
        }
        fn download_action(&self, download_id: u64, action: u8) {
            self.record(format!("dl:{download_id}:{action}"));
        }
        fn select_dropdown_answer(&self, view_id: u64, accepted: bool, selected_item_id: u32) {
            self.record(format!("select:{view_id}:{accepted}:{selected_item_id}"));
        }
        fn context_menu_action(&self, view_id: u64, action: u8) {
            self.record(format!("ctx:{view_id}:{action}"));
        }
        fn toggle_mute(&self, view_id: u64) {
            self.record(format!("mute:{view_id}"));
        }
        fn create_tab_in_container(&self, url: &str, container_id: &str) {
            self.record(format!("create_tab_in_container:{url}:{container_id}"));
        }
        fn create_container(&self, name: &str, color: &str) {
            self.record(format!("create_container:{name}:{color}"));
        }
        fn delete_container(&self, id: &str) {
            self.record(format!("delete_container:{id}"));
        }
        fn toggle_devtools(&self) {
            self.record("toggle_devtools");
        }
        fn confirm_answer(&self, view_id: u64, answer_id: u64, allow: bool) {
            self.record(format!("confirm:{view_id}:{answer_id}:{allow}"));
        }
        fn color_picker_answer(&self, view_id: u64, accepted: bool, rgb: u32) {
            self.record(format!("color_picker:{view_id}:{accepted}:#{rgb:06x}"));
        }
        fn date_picker_answer(&self, view_id: u64, accepted: bool, picked_value: &str) {
            self.record(format!("date_picker:{view_id}:{accepted}:{picked_value}"));
        }
        fn notification_action(&self, notification_id: u64, action: u8) {
            self.record(format!("notif_action:{notification_id}:{action}"));
        }
        fn quit(&self) {
            self.record("quit");
        }
    }

    fn click_button(ctx: &mut Context, target: &mut Offscreen, app: &mut LadybirdBareUIApp, label: &str) {
        let tree = ctx.accessibility();
        let node = tree
            .nodes
            .iter()
            .find(|(_, n)| n.role() == Role::Button && n.label() == Some(label))
            .map(|(id, _)| *id)
            .unwrap_or_else(|| panic!("missing button `{label}`"));
        ctx.accessibility_action(ActionRequest {
            action: Action::Click,
            target_tree: TreeId::ROOT,
            target_node: node,
            data: None,
        });
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(target, app);
    }

    #[test]
    fn offscreen_blits_pushed_bgrx_frame_and_emits_resize_and_tab_callbacks() {
        let handle = UiStateHandle::new();
        let bridge = Arc::new(RecordingBridge::default());
        handle.push_tab_created(1, String::from("Example"), String::from("https://example.com"), true);

        let w = 120_u32;
        let h = 80_u32;
        let stride = (w * 4 + 16) as usize;
        let mut pixels = vec![0_u8; stride * h as usize];
        // Solid teal-green pixel in BGRx (B=0x33, G=0xaa, R=0x11, X=0xff).
        for y in 0..h as usize {
            for x in 0..w as usize {
                let off = y * stride + x * 4;
                pixels[off] = 0x33;
                pixels[off + 1] = 0xaa;
                pixels[off + 2] = 0x11;
                pixels[off + 3] = 0xff;
            }
        }
        handle.push_tab_frame(1, w, h, stride, pixels);

        let mut target = Offscreen::new(800.0, 560.0, 1.0).expect("offscreen surface");
        let mut ctx = Context::new(Theme::dark());
        let mut app = LadybirdBareUIApp::new(
            Arc::clone(&handle.state),
            Arc::clone(&handle.waker),
            Arc::clone(&bridge) as Arc<dyn HostBridge>,
        );
        let mut clock = Instant::now();
        for _ in 0..2 {
            ctx.input.time = Some(clock);
            let _ = ctx.frame(&mut target, &mut app);
            clock += Duration::from_millis(16);
        }

        let vp = app.viewport_rect();
        assert!(vp.w > 200.0 && vp.h > 200.0, "expected laid out viewport: {vp:?}");

        let snap = target.snapshot();
        let sample_x = (vp.x + 20.0).round() as usize;
        let sample_y = (vp.y + 20.0).round() as usize;
        let sampled = snap.pixels[sample_y * snap.width as usize + sample_x];
        assert_eq!(sampled & 0x00ff_ffff, 0x0011_aa33);

        click_button(&mut ctx, &mut target, &mut app, "New tab");
        let events = bridge.events();
        assert!(events.iter().any(|e| e.starts_with("resize:1:")));
        assert!(events.iter().any(|e| e == "create_tab:about:newtab"));
    }

    #[test]
    fn mcp_approval_banner_dispatches_approve_and_deny_callbacks() {
        let handle = UiStateHandle::new();
        let bridge = Arc::new(RecordingBridge::default());
        handle.push_tab_created(7, String::from("Vault Test"), String::from("https://app.local"), true);
        handle.push_mcp_status(true, 7331, false);
        handle.push_mcp_approval(
            7,
            42,
            String::from("credential_fill"),
            String::from("Fill login password"),
            String::from("origin=app.local"),
        );

        let mut target = Offscreen::new(900.0, 600.0, 1.0).expect("offscreen surface");
        let mut ctx = Context::new(Theme::dark());
        let mut app = LadybirdBareUIApp::new(
            Arc::clone(&handle.state),
            Arc::clone(&handle.waker),
            Arc::clone(&bridge) as Arc<dyn HostBridge>,
        );
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);

        click_button(&mut ctx, &mut target, &mut app, "Approve");
        handle.cancel_mcp_approval(7, 42);
        handle.push_mcp_approval(
            7,
            43,
            String::from("egress"),
            String::from("Navigate cross-origin"),
            String::from("to=other.local"),
        );
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);

        click_button(&mut ctx, &mut target, &mut app, "Deny");
        let events = bridge.events();
        assert!(events.iter().any(|e| e == "mcp_approval:7:42:true"));
        assert!(events.iter().any(|e| e == "mcp_approval:7:43:false"));
    }

    #[test]
    fn mcp_drawer_and_find_bar_dispatch_callbacks_and_render_audit_entries() {
        let handle = UiStateHandle::new();
        let bridge = Arc::new(RecordingBridge::default());
        handle.push_tab_created(9, String::from("Audit Tab"), String::from("https://example.com"), true);
        handle.push_mcp_status(true, 9234, false);
        handle.push_mcp_audit(
            String::from("open_tab"),
            String::from("ok"),
            String::from("example.com"),
            String::from("tab_id=9"),
        );

        let mut target = Offscreen::new(1000.0, 640.0, 1.0).expect("offscreen surface");
        let mut ctx = Context::new(Theme::dark());
        let mut app = LadybirdBareUIApp::new(
            Arc::clone(&handle.state),
            Arc::clone(&handle.waker),
            Arc::clone(&bridge) as Arc<dyn HostBridge>,
        );
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);

        click_button(&mut ctx, &mut target, &mut app, "MCP:9234");
        assert!(
            ctx.accessibility()
                .nodes
                .iter()
                .any(|(_, n)| n.value() == Some("[ok] open_tab")),
            "expected MCP audit entry inside opened drawer"
        );
        click_button(&mut ctx, &mut target, &mut app, "Pause");

        click_button(&mut ctx, &mut target, &mut app, "Find in page");
        click_button(&mut ctx, &mut target, &mut app, "Close find");

        let events = bridge.events();
        assert!(events.iter().any(|e| e == "mcp_pause:true"));
        assert!(events.iter().any(|e| e == "find:9:2:"));
    }

    #[test]
    fn tab_mcp_policy_selector_and_copy_url_work_in_drawer() {
        let handle = UiStateHandle::new();
        let bridge = Arc::new(RecordingBridge::default());
        handle.push_tab_created(
            11,
            String::from("Policy Tab"),
            String::from("https://example.com"),
            true,
        );
        handle.push_tab_details(11, 125, 1, String::from("work"));
        handle.push_mcp_status(true, 9234, false);

        let mut target = Offscreen::new(1100.0, 680.0, 1.0).expect("offscreen surface");
        let mut ctx = Context::new(Theme::dark());
        let mut app = LadybirdBareUIApp::new(
            Arc::clone(&handle.state),
            Arc::clone(&handle.waker),
            Arc::clone(&bridge) as Arc<dyn HostBridge>,
        );
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);

        assert!(
            ctx.accessibility()
                .nodes
                .iter()
                .any(|(_, n)| n.value().is_some_and(|v| v.contains("125% |"))),
            "expected non-100% zoom indicator in status bar"
        );

        click_button(&mut ctx, &mut target, &mut app, "MCP:9234");
        click_button(&mut ctx, &mut target, &mut app, "Full");
        click_button(&mut ctx, &mut target, &mut app, "Copy URL");

        let events = bridge.events();
        assert!(events.iter().any(|e| e == "mcp_mode:11:3"));
    }

    #[test]
    fn permission_and_js_dialog_banners_dispatch_answers() {
        let handle = UiStateHandle::new();
        let bridge = Arc::new(RecordingBridge::default());
        handle.push_tab_created(12, String::from("Dialog Tab"), String::from("https://app.local"), true);
        handle.push_permission_prompt(12, 88, String::from("Geolocation"), String::from("https://app.local"));
        handle.push_js_dialog(12, 2, String::from("Enter token"), String::from("abc"));

        let mut target = Offscreen::new(1000.0, 640.0, 1.0).expect("offscreen surface");
        let mut ctx = Context::new(Theme::dark());
        let mut app = LadybirdBareUIApp::new(
            Arc::clone(&handle.state),
            Arc::clone(&handle.waker),
            Arc::clone(&bridge) as Arc<dyn HostBridge>,
        );
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);

        click_button(&mut ctx, &mut target, &mut app, "Allow once");
        click_button(&mut ctx, &mut target, &mut app, "OK");

        let events = bridge.events();
        assert!(events.iter().any(|e| e == "perm:12:88:1"));
        assert!(events.iter().any(|e| e == "js:12:2:true:abc"));
    }

    #[test]
    fn downloads_drawer_and_error_notice_dispatch_callbacks() {
        let handle = UiStateHandle::new();
        let bridge = Arc::new(RecordingBridge::default());
        handle.push_tab_created(
            15,
            String::from("Download Tab"),
            String::from("https://files.local"),
            true,
        );
        handle.push_notice(String::from("Tab crashed — click Reload to recover."));
        handle.push_download_updated(99, String::from("archive.tar.gz"), 0, 512, 1024, String::new());

        let mut target = Offscreen::new(1000.0, 640.0, 1.0).expect("offscreen surface");
        let mut ctx = Context::new(Theme::dark());
        let mut app = LadybirdBareUIApp::new(
            Arc::clone(&handle.state),
            Arc::clone(&handle.waker),
            Arc::clone(&bridge) as Arc<dyn HostBridge>,
        );
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);

        assert!(
            ctx.accessibility()
                .nodes
                .iter()
                .any(|(_, n)| n.value().is_some_and(|v| v.contains("DL: archive.tar.gz 50%"))),
            "expected active download percentage in status bar"
        );

        click_button(&mut ctx, &mut target, &mut app, "Dismiss");
        click_button(&mut ctx, &mut target, &mut app, "Downloads");
        click_button(&mut ctx, &mut target, &mut app, "Pause");
        click_button(&mut ctx, &mut target, &mut app, "Cancel");
        click_button(&mut ctx, &mut target, &mut app, "Clear finished");

        let events = bridge.events();
        assert!(events.iter().any(|e| e == "dl:99:0"));
        assert!(events.iter().any(|e| e == "dl:99:2"));
        assert!(events.iter().any(|e| e == "dl:0:3"));
    }

    #[test]
    fn select_dropdown_context_menu_find_count_and_audio_mute_work() {
        use super::SelectOptionItem;

        let handle = UiStateHandle::new();
        let bridge = Arc::new(RecordingBridge::default());
        handle.push_tab_created(21, String::from("Media Tab"), String::from("https://media.local"), true);
        handle.push_tab_audio(21, true, false);
        handle.push_tab_tooltip(21, String::from("Hover help tip"));
        handle.push_select_dropdown(
            21,
            vec![
                SelectOptionItem {
                    id: 0,
                    label: String::from("Choices"),
                    selected: false,
                    disabled: false,
                    is_group_header: true,
                    is_separator: false,
                },
                SelectOptionItem {
                    id: 42,
                    label: String::from("Option Alpha"),
                    selected: false,
                    disabled: false,
                    is_group_header: false,
                    is_separator: false,
                },
                SelectOptionItem {
                    id: 43,
                    label: String::from("Option Beta"),
                    selected: true,
                    disabled: false,
                    is_group_header: false,
                    is_separator: false,
                },
            ],
        );
        handle.push_context_menu(
            21,
            1,
            true,
            true,
            String::from("https://media.local/next"),
            String::new(),
            true,
        );

        let mut target = Offscreen::new(1100.0, 680.0, 1.0).expect("offscreen surface");
        let mut ctx = Context::new(Theme::dark());
        let mut app = LadybirdBareUIApp::new(
            Arc::clone(&handle.state),
            Arc::clone(&handle.waker),
            Arc::clone(&bridge) as Arc<dyn HostBridge>,
        );
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);

        assert!(
            ctx.accessibility()
                .nodes
                .iter()
                .any(|(_, n)| n.value() == Some("Hover help tip")),
            "expected tooltip text in status bar"
        );

        click_button(&mut ctx, &mut target, &mut app, "Mute tab");
        click_button(&mut ctx, &mut target, &mut app, "Copy Link");
        click_button(&mut ctx, &mut target, &mut app, "Option Alpha");

        app.find_open = true;
        app.find_query = String::from("needle");
        handle.push_find_result(21, Some((1, 5)));
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);
        assert!(
            ctx.accessibility()
                .nodes
                .iter()
                .any(|(_, n)| n.value() == Some("2 of 5")),
            "expected '2 of 5' match counter in find bar"
        );

        handle.push_find_result(21, Some((0, 0)));
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);
        assert!(
            ctx.accessibility()
                .nodes
                .iter()
                .any(|(_, n)| n.value() == Some("No matches")),
            "expected 'No matches' in find bar"
        );

        let events = bridge.events();
        assert!(events.iter().any(|e| e == "mute:21"));
        assert!(events.iter().any(|e| e == "ctx:21:5"));
        assert!(events.iter().any(|e| e == "select:21:true:42"));
    }

    #[test]
    fn containers_devtools_confirm_prompt_and_blocking_work() {
        use super::ContainerInfo;

        let handle = UiStateHandle::new();
        let bridge = Arc::new(RecordingBridge::default());
        handle.push_tab_created(31, String::from("Work Tab"), String::from("https://work.local"), true);
        handle.push_tab_blocking(31, true, 7);
        handle.push_mcp_status(true, 9234, false);
        handle.push_devtools_status(false, 0);
        handle.push_confirm_prompt(
            31,
            55,
            String::from("Leave page?"),
            String::from("Leave"),
            String::from("Stay"),
        );
        handle.push_containers(vec![ContainerInfo {
            id: String::from("work"),
            name: String::from("Work"),
            color: String::from("blue"),
        }]);

        let mut target = Offscreen::new(1100.0, 680.0, 1.0).expect("offscreen surface");
        let mut ctx = Context::new(Theme::dark());
        let mut app = LadybirdBareUIApp::new(
            Arc::clone(&handle.state),
            Arc::clone(&handle.waker),
            Arc::clone(&bridge) as Arc<dyn HostBridge>,
        );
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);

        assert!(
            ctx.accessibility()
                .nodes
                .iter()
                .any(|(_, n)| n.value().is_some_and(|v| v.contains("Blocked: 7 |"))),
            "expected blocked count in status bar"
        );

        click_button(&mut ctx, &mut target, &mut app, "Leave");
        click_button(&mut ctx, &mut target, &mut app, "MCP:9234");
        click_button(&mut ctx, &mut target, &mut app, "Start DevTools");
        click_button(&mut ctx, &mut target, &mut app, "Containers");
        click_button(&mut ctx, &mut target, &mut app, "New Tab");
        click_button(&mut ctx, &mut target, &mut app, "Delete");

        let events = bridge.events();
        assert!(events.iter().any(|e| e == "confirm:31:55:true"));
        assert!(events.iter().any(|e| e == "toggle_devtools"));
        assert!(events.iter().any(|e| e == "create_tab_in_container:about:newtab:work"));
        assert!(events.iter().any(|e| e == "delete_container:work"));
    }

    #[test]
    fn color_and_date_pickers_dispatch_apply_set_and_cancel() {
        let handle = UiStateHandle::new();
        let bridge = Arc::new(RecordingBridge::default());
        handle.push_tab_created(41, String::from("Forms"), String::from("https://forms.local"), true);
        handle.push_color_picker(41, 0x112233);
        handle.push_date_picker(
            41,
            String::from("date"),
            String::from("2026-05-10"),
            String::from("2026-01-01"),
            String::from("2026-12-31"),
        );

        let mut target = Offscreen::new(1100.0, 680.0, 1.0).expect("offscreen surface");
        let mut ctx = Context::new(Theme::dark());
        let mut app = LadybirdBareUIApp::new(
            Arc::clone(&handle.state),
            Arc::clone(&handle.waker),
            Arc::clone(&bridge) as Arc<dyn HostBridge>,
        );
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);

        assert!(
            ctx.accessibility()
                .nodes
                .iter()
                .any(|(_, n)| n.value() == Some("Picker [date]")),
            "expected date picker input type label"
        );
        assert!(
            ctx.accessibility().nodes.iter().any(|(_, n)| n
                .value()
                .is_some_and(|v| v.contains("min 2026-01-01 .. max 2026-12-31"))),
            "expected date min/max hint"
        );

        click_button(&mut ctx, &mut target, &mut app, "#22c55e");
        click_button(&mut ctx, &mut target, &mut app, "Apply");
        click_button(&mut ctx, &mut target, &mut app, "Set");

        handle.push_color_picker(41, 0xabcdef);
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);
        click_button(&mut ctx, &mut target, &mut app, "Cancel");

        let events = bridge.events();
        assert!(events.iter().any(|e| e == "color_picker:41:true:#22c55e"));
        assert!(events.iter().any(|e| e == "date_picker:41:true:2026-05-10"));
        assert!(events.iter().any(|e| e == "color_picker:41:false:#000000"));
    }

    #[test]
    fn notifications_and_automated_js_dialog_hooks_work() {
        let handle = UiStateHandle::new();
        let bridge = Arc::new(RecordingBridge::default());
        handle.push_tab_created(51, String::from("Notify"), String::from("https://notify.local"), true);
        handle.push_notification_show(
            10,
            None,
            String::from("Build Done"),
            String::from("All checks passed"),
            String::from("https://notify.local"),
        );
        handle.push_notification_show(
            11,
            Some(10),
            String::from("Build Updated"),
            String::from("Deployed"),
            String::from("https://notify.local"),
        );
        handle.push_js_dialog(51, 2, String::from("Name?"), String::from("init"));
        handle.push_js_dialog_prompt_text(51, String::from("automated-text"));

        let mut target = Offscreen::new(1100.0, 680.0, 1.0).expect("offscreen surface");
        let mut ctx = Context::new(Theme::dark());
        let mut app = LadybirdBareUIApp::new(
            Arc::clone(&handle.state),
            Arc::clone(&handle.waker),
            Arc::clone(&bridge) as Arc<dyn HostBridge>,
        );
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);

        assert!(
            ctx.accessibility()
                .nodes
                .iter()
                .any(|(_, n)| n.value() == Some("Build Updated")),
            "expected replaced notification title"
        );

        click_button(&mut ctx, &mut target, &mut app, "Focus");
        click_button(&mut ctx, &mut target, &mut app, "OK");

        handle.push_notification_show(
            12,
            None,
            String::from("Second"),
            String::from("Body"),
            String::from("https://notify.local"),
        );
        handle.push_js_dialog(51, 1, String::from("Confirm?"), String::new());
        handle.push_js_dialog_closed(51);
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);

        assert!(
            !ctx.accessibility()
                .nodes
                .iter()
                .any(|(_, n)| n.value() == Some("Confirm?")),
            "expected closed JS dialog to disappear"
        );
        click_button(&mut ctx, &mut target, &mut app, "Dismiss");

        let events = bridge.events();
        assert!(events.iter().any(|e| e == "notif_action:11:1"));
        assert!(events.iter().any(|e| e == "js:51:2:true:automated-text"));
        assert!(events.iter().any(|e| e == "notif_action:12:0"));
    }

    #[test]
    fn dynamic_background_color_and_crash_recovery_banner_work() {
        let handle = UiStateHandle::new();
        let bridge = Arc::new(RecordingBridge::default());
        handle.push_tab_created(61, String::from("BgTab"), String::from("https://bg.local"), true);
        handle.push_tab_background_color(61, 0xff44_88cc);
        handle.push_tab_crashed(61, true, String::from("Out of memory"));

        let mut target = Offscreen::new(1000.0, 640.0, 1.0).expect("offscreen surface");
        let mut ctx = Context::new(Theme::dark());
        let mut app = LadybirdBareUIApp::new(
            Arc::clone(&handle.state),
            Arc::clone(&handle.waker),
            Arc::clone(&bridge) as Arc<dyn HostBridge>,
        );
        let mut clock = Instant::now();
        for _ in 0..2 {
            ctx.input.time = Some(clock);
            let _ = ctx.frame(&mut target, &mut app);
            clock += Duration::from_millis(16);
        }

        let vp = app.viewport_rect();
        let snap = target.snapshot();
        let sample_x = (vp.x + 20.0).round() as usize;
        let sample_y = (vp.y + 20.0).round() as usize;
        let sampled = snap.pixels[sample_y * snap.width as usize + sample_x];
        assert_eq!(sampled & 0x00ff_ffff, 0x0044_88cc);

        assert!(
            ctx.accessibility()
                .nodes
                .iter()
                .any(|(_, n)| n.value().is_some_and(|v| v.contains("Out of memory"))),
            "expected crash reason in banner"
        );
        click_button(&mut ctx, &mut target, &mut app, "Reload tab");

        handle.push_tab_crashed(61, false, String::new());
        ctx.input.time = Some(clock);
        let _ = ctx.frame(&mut target, &mut app);
        assert!(
            !ctx.accessibility()
                .nodes
                .iter()
                .any(|(_, n)| n.role() == Role::Button && n.label() == Some("Reload tab")),
            "expected crash banner to clear after recovery"
        );

        let events = bridge.events();
        assert!(events.iter().any(|e| e == "navigate:61:2"));
    }

    #[test]
    fn keyboard_shortcuts_and_escape_overlay_dismissal_work() {
        use super::SelectOptionItem;
        use bareui::{Key, Shortcut};

        let handle = UiStateHandle::new();
        let bridge = Arc::new(RecordingBridge::default());
        handle.push_tab_created(71, String::from("One"), String::from("https://one.local"), true);
        handle.push_tab_meta(
            71,
            String::from("One"),
            String::from("https://one.local"),
            false,
            true,
            true,
        );
        handle.push_tab_created(72, String::from("Two"), String::from("https://two.local"), false);
        handle.push_context_menu(71, 0, false, false, String::new(), String::new(), false);
        handle.push_select_dropdown(
            71,
            vec![SelectOptionItem {
                id: 9,
                label: String::from("Choice"),
                selected: false,
                disabled: false,
                is_group_header: false,
                is_separator: false,
            }],
        );
        handle.push_color_picker(71, 0x123456);
        handle.push_date_picker(
            71,
            String::from("time"),
            String::from("12:30"),
            String::new(),
            String::new(),
        );

        let mut target = Offscreen::new(1000.0, 640.0, 1.0).expect("offscreen surface");
        let mut ctx = Context::new(Theme::dark());
        let mut app = LadybirdBareUIApp::new(
            Arc::clone(&handle.state),
            Arc::clone(&handle.waker),
            Arc::clone(&bridge) as Arc<dyn HostBridge>,
        );
        app.find_open = true;
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);

        // Escape dismisses Context Menu -> Select -> Color Picker -> Date Picker -> Find bar in order.
        for _ in 0..5 {
            ctx.input.keys.push(Key::Escape);
            ctx.input.time = Some(Instant::now());
            let _ = ctx.frame(&mut target, &mut app);
        }
        assert!(!app.find_open);
        assert!(handle.state.lock().unwrap().context_menu.is_none());

        // F5 reloads, Alt+Left/Right navigate Back/Forward, Ctrl+Tab / Ctrl+Shift+Tab cycle tabs, Ctrl+, opens about:settings.
        ctx.input.shortcuts.push(Shortcut::new(Key::F5));
        ctx.input.shortcuts.push(Shortcut::new(Key::Left).alt());
        ctx.input.shortcuts.push(Shortcut::new(Key::Right).alt());
        ctx.input.shortcuts.push(Shortcut::new(Key::Tab).ctrl());
        ctx.input.shortcuts.push(Shortcut::command(','));
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);

        handle.push_tab_active(72);
        ctx.input.shortcuts.push(Shortcut::new(Key::Tab).ctrl().shift());
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);

        let events = bridge.events();
        assert!(events.iter().any(|e| e == "select:71:false:0"));
        assert!(events.iter().any(|e| e == "color_picker:71:false:#000000"));
        assert!(events.iter().any(|e| e == "date_picker:71:false:"));
        assert!(events.iter().any(|e| e == "find:71:2:"));
        assert!(events.iter().any(|e| e == "navigate:71:2"));
        assert!(events.iter().any(|e| e == "navigate:71:0"));
        assert!(events.iter().any(|e| e == "navigate:71:1"));
        assert!(events.iter().any(|e| e == "select_tab:72"));
        assert!(events.iter().any(|e| e == "select_tab:71"));
        assert!(events.iter().any(|e| e == "create_tab:about:settings"));
    }

    #[test]
    fn side_drawer_preserves_viewport_width_and_shows_all_mcp_policies() {
        let handle = UiStateHandle::new();
        let bridge = Arc::new(RecordingBridge::default());
        handle.push_tab_created(81, String::from("Welcome"), String::from("about:welcome"), true);
        handle.push_mcp_status(true, 9254, false);

        let mut target = Offscreen::new(1100.0, 680.0, 1.0).expect("offscreen surface");
        let mut ctx = Context::new(Theme::dark());
        let mut app = LadybirdBareUIApp::new(
            Arc::clone(&handle.state),
            Arc::clone(&handle.waker),
            Arc::clone(&bridge) as Arc<dyn HostBridge>,
        );
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);

        click_button(&mut ctx, &mut target, &mut app, "MCP:9254");
        ctx.input.time = Some(Instant::now());
        let _ = ctx.frame(&mut target, &mut app);

        let vp = app.viewport_rect();
        assert!(
            vp.w >= 780.0,
            "expected full viewport width next to 300px drawer, got {vp:?}"
        );

        let tree = ctx.accessibility();
        for label in ["Blocked", "ReadOnly", "SameOrigin", "Full", "WebMCP"] {
            let bounds = tree
                .nodes
                .iter()
                .find(|(_, n)| n.role() == Role::Button && n.label() == Some(label))
                .and_then(|(_, n)| n.bounds())
                .unwrap_or_else(|| panic!("missing or unpositioned policy button `{label}`"));
            assert!(
                bounds.x1 <= 1100.0,
                "expected policy button `{label}` to fit inside 1100px window, got {bounds:?}"
            );
        }
    }
}
