/*
 * Copyright (c) 2026-present, BareUI & Ladybird Contributors.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#ifndef BAREUI_LADYBIRD_UI_H
#define BAREUI_LADYBIRD_UI_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct BareUIAppHandle BareUIAppHandle;

/* Discrete key codes passed to on_key_event. */
enum BareUIKeyCode {
    BAREUI_KEY_ENTER = 1,
    BAREUI_KEY_BACKSPACE = 2,
    BAREUI_KEY_DELETE = 3,
    BAREUI_KEY_TAB = 4,
    BAREUI_KEY_ESCAPE = 5,
    BAREUI_KEY_HOME = 6,
    BAREUI_KEY_END = 7,
    BAREUI_KEY_PAGE_UP = 8,
    BAREUI_KEY_PAGE_DOWN = 9,
    BAREUI_KEY_LEFT = 10,
    BAREUI_KEY_RIGHT = 11,
    BAREUI_KEY_UP = 12,
    BAREUI_KEY_DOWN = 13,
    BAREUI_KEY_SPACE = 14,
};

/* Cursor kinds passed to bareui_ladybird_push_tab_cursor. */
enum BareUICursorKind {
    BAREUI_CURSOR_DEFAULT = 0,
    BAREUI_CURSOR_POINTER = 1,
    BAREUI_CURSOR_TEXT = 2,
    BAREUI_CURSOR_WAIT = 3,
    BAREUI_CURSOR_CROSSHAIR = 4,
    BAREUI_CURSOR_NOT_ALLOWED = 5,
};

/* Navigation actions passed to on_navigate. */
enum BareUINavAction {
    BAREUI_NAV_BACK = 0,
    BAREUI_NAV_FORWARD = 1,
    BAREUI_NAV_RELOAD = 2,
    BAREUI_NAV_STOP = 3,
};

/* Mouse buttons passed to on_mouse_down / on_mouse_up. */
enum BareUIMouseButton {
    BAREUI_MOUSE_PRIMARY = 0,
    BAREUI_MOUSE_SECONDARY = 1,
    BAREUI_MOUSE_MIDDLE = 2,
};

typedef struct BareUICallbacks {
    void* user_data;
    void (*on_create_tab)(void* user_data, const char* url);
    void (*on_close_tab)(void* user_data, uint64_t view_id);
    void (*on_select_tab)(void* user_data, uint64_t view_id);
    void (*on_load_url)(void* user_data, uint64_t view_id, const char* url);
    void (*on_navigate)(void* user_data, uint64_t view_id, uint8_t action);
    void (*on_resize)(void* user_data, uint64_t view_id, uint32_t width, uint32_t height, float scale);
    void (*on_mouse_move)(void* user_data, uint64_t view_id, float x, float y);
    void (*on_mouse_down)(void* user_data, uint64_t view_id, float x, float y, uint8_t button);
    void (*on_mouse_up)(void* user_data, uint64_t view_id, float x, float y, uint8_t button);
    void (*on_wheel)(void* user_data, uint64_t view_id, float x, float y, float dx, float dy);
    void (*on_key_event)(void* user_data, uint64_t view_id, uint32_t key_code, bool is_down);
    void (*on_commit_text)(void* user_data, uint64_t view_id, const char* text);
    void (*on_mcp_toggle_pause)(void* user_data, bool paused);
    void (*on_mcp_approval_answer)(void* user_data, uint64_t view_id, uint64_t answer_id, bool allow);
    void (*on_mcp_toggle_enabled)(void* user_data);
    void (*on_zoom)(void* user_data, uint64_t view_id, int8_t delta);
    void (*on_find_in_page)(void* user_data, uint64_t view_id, const char* query, int8_t direction);
    void (*on_quit)(void* user_data);
} BareUICallbacks;

BareUIAppHandle* bareui_ladybird_create(BareUICallbacks callbacks);
int bareui_ladybird_run(BareUIAppHandle* handle, const char* initial_title, uint32_t width, uint32_t height);
void bareui_ladybird_destroy(BareUIAppHandle* handle);

void bareui_ladybird_push_tab_created(BareUIAppHandle* handle, uint64_t view_id, const char* title, const char* url, bool active);
void bareui_ladybird_push_tab_closed(BareUIAppHandle* handle, uint64_t view_id);
void bareui_ladybird_push_tab_active(BareUIAppHandle* handle, uint64_t view_id);
void bareui_ladybird_push_tab_meta(BareUIAppHandle* handle, uint64_t view_id, const char* title, const char* url, bool is_loading, bool can_go_back, bool can_go_forward);
void bareui_ladybird_push_tab_hover(BareUIAppHandle* handle, uint64_t view_id, const char* hovered_url);
void bareui_ladybird_push_tab_cursor(BareUIAppHandle* handle, uint64_t view_id, uint8_t cursor_kind);
void bareui_ladybird_push_tab_frame(BareUIAppHandle* handle, uint64_t view_id, uint32_t width, uint32_t height, uint32_t stride_bytes, const uint8_t* bgra_pixels, size_t len);
void bareui_ladybird_push_mcp_status(BareUIAppHandle* handle, bool enabled, uint16_t port, bool paused);
void bareui_ladybird_push_mcp_approval(BareUIAppHandle* handle, uint64_t view_id, uint64_t answer_id, const char* action_kind, const char* summary, const char* details);
void bareui_ladybird_cancel_mcp_approval(BareUIAppHandle* handle, uint64_t view_id, uint64_t answer_id);
void bareui_ladybird_push_mcp_audit(BareUIAppHandle* handle, const char* tool_name, const char* outcome, const char* origin, const char* detail);

#ifdef __cplusplus
}
#endif

#endif /* BAREUI_LADYBIRD_UI_H */
