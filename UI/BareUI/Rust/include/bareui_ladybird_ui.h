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
    BAREUI_KEY_WORD_LEFT = 15,
    BAREUI_KEY_WORD_RIGHT = 16,
};

/* Edit / clipboard actions passed to on_edit_action. */
enum BareUIEditAction {
    BAREUI_EDIT_COPY = 0,
    BAREUI_EDIT_CUT = 1,
    BAREUI_EDIT_PASTE = 2,
    BAREUI_EDIT_SELECT_ALL = 3,
    BAREUI_EDIT_UNDO = 4,
    BAREUI_EDIT_REDO = 5,
};

/* Site permission prompt outcomes passed to on_permission_answer. */
enum BareUIPermissionOutcome {
    BAREUI_PERM_BLOCK = 0,
    BAREUI_PERM_ALLOW_ONCE = 1,
    BAREUI_PERM_ALLOW_ALWAYS = 2,
    BAREUI_PERM_DISMISSED = 3,
};

/* JS dialog kinds passed to bareui_ladybird_push_js_dialog and on_js_dialog_answer. */
enum BareUIJsDialogKind {
    BAREUI_JS_ALERT = 0,
    BAREUI_JS_CONFIRM = 1,
    BAREUI_JS_PROMPT = 2,
};

/* Download lifecycle states aligned with WebView::FileDownloader::DownloadStatus. */
enum BareUIDownloadStatus {
    BAREUI_DL_IN_PROGRESS = 0,
    BAREUI_DL_PAUSED = 1,
    BAREUI_DL_COMPLETED = 2,
    BAREUI_DL_CANCELED = 3,
    BAREUI_DL_FAILED = 4,
};

/* Download manager actions passed to on_download_action. */
enum BareUIDownloadAction {
    BAREUI_DL_ACTION_PAUSE = 0,
    BAREUI_DL_ACTION_RESUME = 1,
    BAREUI_DL_ACTION_CANCEL = 2,
    BAREUI_DL_ACTION_CLEAR_INACTIVE = 3,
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

/* Context menu kinds aligned with WebView::ContextMenuKind. */
enum BareUIContextMenuKind {
    BAREUI_CTX_KIND_PAGE = 0,
    BAREUI_CTX_KIND_LINK = 1,
    BAREUI_CTX_KIND_IMAGE = 2,
    BAREUI_CTX_KIND_MEDIA = 3,
};

/* Context menu actions passed to on_context_menu_action. */
enum BareUIContextMenuAction {
    BAREUI_CTX_ACTION_COPY = 0,
    BAREUI_CTX_ACTION_CUT = 1,
    BAREUI_CTX_ACTION_PASTE = 2,
    BAREUI_CTX_ACTION_SELECT_ALL = 3,
    BAREUI_CTX_ACTION_OPEN_LINK_NEW_TAB = 4,
    BAREUI_CTX_ACTION_COPY_LINK = 5,
    BAREUI_CTX_ACTION_OPEN_IMAGE_NEW_TAB = 6,
    BAREUI_CTX_ACTION_SAVE_IMAGE = 7,
    BAREUI_CTX_ACTION_VIEW_SOURCE = 8,
    BAREUI_CTX_ACTION_SCREENSHOT = 9,
};

/* Notification banner actions passed to on_notification_action. */
enum BareUINotificationAction {
    BAREUI_NOTIF_DISMISS = 0,
    BAREUI_NOTIF_FOCUS = 1,
};

typedef struct BareUISelectOption {
    uint32_t id;
    const char* label;
    bool selected;
    bool disabled;
    bool is_group_header;
    bool is_separator;
} BareUISelectOption;

typedef struct BareUIContainerInfo {
    const char* id;
    const char* name;
    const char* color;
} BareUIContainerInfo;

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
    void (*on_edit_action)(void* user_data, uint64_t view_id, uint8_t action);
    void (*on_set_tab_mcp_mode)(void* user_data, uint64_t view_id, uint8_t mode);
    void (*on_permission_answer)(void* user_data, uint64_t view_id, uint64_t answer_id, uint8_t outcome);
    void (*on_js_dialog_answer)(void* user_data, uint64_t view_id, uint8_t kind, bool accepted, const char* response_text);
    void (*on_download_action)(void* user_data, uint64_t download_id, uint8_t action);
    void (*on_select_dropdown_answer)(void* user_data, uint64_t view_id, bool accepted, uint32_t selected_item_id);
    void (*on_context_menu_action)(void* user_data, uint64_t view_id, uint8_t action);
    void (*on_toggle_mute)(void* user_data, uint64_t view_id);
    void (*on_create_tab_in_container)(void* user_data, const char* url, const char* container_id);
    void (*on_create_container)(void* user_data, const char* name, const char* color);
    void (*on_delete_container)(void* user_data, const char* id);
    void (*on_toggle_devtools)(void* user_data);
    void (*on_confirm_answer)(void* user_data, uint64_t view_id, uint64_t answer_id, bool allow);
    void (*on_color_picker_answer)(void* user_data, uint64_t view_id, bool accepted, uint32_t rgb);
    void (*on_date_picker_answer)(void* user_data, uint64_t view_id, bool accepted, const char* picked_value);
    void (*on_notification_action)(void* user_data, uint64_t notification_id, uint8_t action);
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
void bareui_ladybird_push_tab_details(BareUIAppHandle* handle, uint64_t view_id, uint16_t zoom_percent, uint8_t mcp_access_mode, const char* container_id);
void bareui_ladybird_push_permission_prompt(BareUIAppHandle* handle, uint64_t view_id, uint64_t answer_id, const char* permission_name, const char* origin);
void bareui_ladybird_push_js_dialog(BareUIAppHandle* handle, uint64_t view_id, uint8_t kind, const char* message, const char* default_value);
void bareui_ladybird_push_download_updated(BareUIAppHandle* handle, uint64_t download_id, const char* filename, uint8_t status, uint64_t downloaded_bytes, uint64_t total_bytes, const char* error_msg);
void bareui_ladybird_push_download_removed(BareUIAppHandle* handle, uint64_t download_id);
void bareui_ladybird_push_notice(BareUIAppHandle* handle, const char* message);
void bareui_ladybird_push_find_result(BareUIAppHandle* handle, uint64_t view_id, bool has_total, uint32_t current_match_index, uint32_t total_match_count);
void bareui_ladybird_push_select_dropdown(BareUIAppHandle* handle, uint64_t view_id, const BareUISelectOption* options, size_t count);
void bareui_ladybird_push_context_menu(BareUIAppHandle* handle, uint64_t view_id, uint8_t kind, bool is_editable, bool has_selection, const char* link_url, const char* image_url, bool can_view_source);
void bareui_ladybird_push_tab_audio(BareUIAppHandle* handle, uint64_t view_id, bool playing_audio, bool is_muted);
void bareui_ladybird_push_tab_tooltip(BareUIAppHandle* handle, uint64_t view_id, const char* tooltip);
void bareui_ladybird_push_containers(BareUIAppHandle* handle, const BareUIContainerInfo* containers, size_t count);
void bareui_ladybird_push_devtools_status(BareUIAppHandle* handle, bool enabled, uint16_t port);
void bareui_ladybird_push_confirm_prompt(BareUIAppHandle* handle, uint64_t view_id, uint64_t answer_id, const char* message, const char* confirm_label, const char* cancel_label);
void bareui_ladybird_push_tab_blocking(BareUIAppHandle* handle, uint64_t view_id, bool enabled, uint32_t blocked_count);
void bareui_ladybird_push_color_picker(BareUIAppHandle* handle, uint64_t view_id, uint32_t initial_rgb);
void bareui_ladybird_push_date_picker(BareUIAppHandle* handle, uint64_t view_id, const char* input_type, const char* value, const char* minimum, const char* maximum);
void bareui_ladybird_push_notification_show(BareUIAppHandle* handle, uint64_t notification_id, bool has_replaces, uint64_t replaces_id, const char* title, const char* body, const char* origin);
void bareui_ladybird_push_notification_close(BareUIAppHandle* handle, uint64_t notification_id);
void bareui_ladybird_push_js_dialog_prompt_text(BareUIAppHandle* handle, uint64_t view_id, const char* text);
void bareui_ladybird_push_js_dialog_closed(BareUIAppHandle* handle, uint64_t view_id);
void bareui_ladybird_push_tab_background_color(BareUIAppHandle* handle, uint64_t view_id, uint32_t argb);
void bareui_ladybird_push_tab_crashed(BareUIAppHandle* handle, uint64_t view_id, bool crashed, const char* reason);
void bareui_ladybird_push_quit(BareUIAppHandle* handle);

#ifdef __cplusplus
}
#endif

#endif /* BAREUI_LADYBIRD_UI_H */
