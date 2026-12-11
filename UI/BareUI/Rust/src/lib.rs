// Copyright (c) 2026-present, BareUI & Ladybird Contributors.
// SPDX-License-Identifier: BSD-2-Clause

//! Native `BareUI` desktop shell FFI crate for `ladybird-agentic`.

pub mod app;
pub mod ffi;

pub use app::{
    BridgeKeyCode, CpuFrame, HostBridge, LadybirdBareUIApp, MOUSE_MIDDLE, MOUSE_PRIMARY, MOUSE_SECONDARY, McpApproval,
    NAV_BACK, NAV_FORWARD, NAV_RELOAD, SharedState, TabState, UiStateHandle, cursor_from_code,
};
pub use ffi::{
    BareUIAppHandle, BareUICallbacks, bareui_ladybird_cancel_mcp_approval, bareui_ladybird_create,
    bareui_ladybird_destroy, bareui_ladybird_push_mcp_approval, bareui_ladybird_push_mcp_status,
    bareui_ladybird_push_tab_active, bareui_ladybird_push_tab_closed, bareui_ladybird_push_tab_created,
    bareui_ladybird_push_tab_cursor, bareui_ladybird_push_tab_frame, bareui_ladybird_push_tab_hover,
    bareui_ladybird_push_tab_meta, bareui_ladybird_run,
};
