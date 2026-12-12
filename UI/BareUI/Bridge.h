/*
 * Copyright (c) 2026-present, BareUI & Ladybird Contributors.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#pragma once

#include <AK/ByteString.h>
#include <AK/Error.h>
#include <AK/HashMap.h>
#include <AK/NonnullOwnPtr.h>
#include <AK/OwnPtr.h>
#include <AK/String.h>
#include <Hub/Application.h>
#include <Hub/HubClientEndpoint.h>
#include <Hub/HubServerEndpoint.h>
#include <LibCore/EventLoop.h>
#include <LibIPC/ConnectionToServer.h>
#include <LibMain/Main.h>
#include <LibWebView/PageBackingStores.h>

#include <memory>
#include <mutex>

extern "C" {
#include <bareui_ladybird_ui.h>
}

namespace Ladybird {

class BareUIApplicationHost final : public Hub::ApplicationHost {
public:
    virtual void will_create_event_loop(Main::Arguments&) override { }
    virtual void did_create_event_loop(Core::EventLoop&) override { }
    virtual void create_platform_actions() override { }
    virtual Optional<String> ui_font_family() const override { return {}; }
    virtual Web::CSS::PreferredColorScheme interface_color_scheme() const override { return Web::CSS::PreferredColorScheme::Dark; }
    virtual Optional<String> system_font_family() const override { return {}; }
    virtual bool supports_picture_in_picture() const override { return false; }
    virtual bool supports_clipboard_type(WebView::Application::ClipboardType) const override { return false; }
    virtual bool supports_system_menu_bar() const override { return false; }
    virtual bool supports_vertical_tabs() const override { return false; }
    virtual bool supports_private_browsing_windows() const override { return true; }
    virtual bool supports_client_side_window_decorations() const override { return false; }
    virtual bool platform_reports_scroll_momentum() const override { return false; }
    virtual bool platform_scrolls_elastically() const override { return false; }
    virtual bool platform_scrollbar_track_press_jumps() const override { return false; }
    virtual bool platform_prefers_reduced_motion() const override { return false; }
    virtual bool platform_prefers_more_contrast() const override { return false; }
    virtual Vector<String> platform_preferred_languages() const override { return {}; }
    virtual Optional<Gfx::GpuDeviceIdentity> platform_presentation_gpu_device() const override { return {}; }
    virtual Vector<u64> platform_presentation_drm_format_modifiers() const override { return {}; }
};

class BareUIHubConnection final
    : public IPC::ConnectionToServer<HubClientEndpoint, HubServerEndpoint>
    , public HubClientEndpoint {
    C_OBJECT_ABSTRACT(BareUIHubConnection)

public:
    BareUIHubConnection(NonnullOwnPtr<IPC::Transport>, BareUIAppHandle*);
    virtual ~BareUIHubConnection() override;

    struct LiveHandle : public std::enable_shared_from_this<LiveHandle> {
        std::mutex mutex;
        BareUIHubConnection* conn { nullptr };
        Core::EventLoop* loop { nullptr };

        template<typename Fn>
        void dispatch(Fn&& fn)
        {
            std::lock_guard lock(mutex);
            if (!conn || !loop)
                return;
            loop->deferred_invoke([self = shared_from_this(), fn = forward<Fn>(fn)]() mutable {
                BareUIHubConnection* target = nullptr;
                {
                    std::lock_guard inner_lock(self->mutex);
                    target = self->conn;
                }
                if (target)
                    fn(*target);
            });
        }
    };

    std::shared_ptr<LiveHandle> live_handle() const { return m_live_handle; }

    void did_initialize();
    void attach_hub_event_loop(Core::EventLoop*);

    void ui_create_tab(ByteString url);
    void ui_close_tab(u64 view_id);
    void ui_select_tab(u64 view_id);
    void ui_load_url(u64 view_id, ByteString url);
    void ui_navigate(u64 view_id, u8 action);
    void ui_resize(u64 view_id, u32 width, u32 height, float scale);
    void ui_mouse_move(u64 view_id, float x, float y);
    void ui_mouse_button(u64 view_id, float x, float y, u8 button, bool down);
    void ui_wheel(u64 view_id, float x, float y, float dx, float dy);
    void ui_key_event(u64 view_id, u32 key_code, bool is_down);
    void ui_commit_text(u64 view_id, ByteString text);
    void ui_mcp_toggle_pause(bool paused);
    void ui_mcp_approval_answer(u64 view_id, u64 answer_id, bool allow);
    void ui_mcp_toggle_enabled();
    void ui_zoom(u64 view_id, i8 delta);
    void ui_find_in_page(u64 view_id, ByteString query, i8 direction);
    void ui_edit_action(u64 view_id, u8 action);
    void ui_set_tab_mcp_mode(u64 view_id, u8 mode);
    void ui_permission_answer(u64 view_id, u64 answer_id, u8 outcome);
    void ui_js_dialog_answer(u64 view_id, u8 kind, bool accepted, ByteString response_text);
    void ui_download_action(u64 download_id, u8 action);
    void ui_select_dropdown_answer(u64 view_id, bool accepted, u32 selected_item_id);
    void ui_context_menu_action(u64 view_id, u8 action);
    void ui_toggle_mute(u64 view_id);
    void ui_create_tab_in_container(ByteString url, ByteString container_id);
    void ui_create_container(ByteString name, ByteString color);
    void ui_delete_container(ByteString id);
    void ui_toggle_devtools();
    void ui_confirm_answer(u64 view_id, u64 answer_id, bool allow);
    void ui_color_picker_answer(u64 view_id, bool accepted, u32 rgb);
    void ui_date_picker_answer(u64 view_id, bool accepted, ByteString picked_value);
    void ui_notification_action(u64 notification_id, u8 action);
    void ui_request_quit();

private:
    struct ViewSlot {
        AK_ALLOC_WITH_KMALLOC;

        struct PendingJsDialog {
            u8 kind { 0 };
            ByteString prompt_text;
        };

        u64 page_id { 0 };
        WebView::PageBackingStores backing_stores;
        ByteString title { "New Tab" };
        ByteString url;
        bool is_loading { false };
        bool can_go_back { false };
        bool can_go_forward { false };
        bool primary_button_down { false };
        bool secondary_button_down { false };
        bool middle_button_down { false };
        bool crash_overlay_active { false };
        bool playing_audio { false };
        bool is_muted { false };
        bool can_view_source { false };
        double scale { 1.0 };
        u64 next_input_id { 1 };
        Optional<u32> last_bg_argb;
        Optional<PendingJsDialog> pending_js_dialog;
    };

    ViewSlot& ensure_view(u64 view_id);
    void push_meta(u64 view_id, ViewSlot const&);
    void push_background_color_if_changed(u64 view_id, ViewSlot&, Gfx::Color);
    void push_crash_state(u64 view_id, ViewSlot&, bool crashed, ByteString const& reason);
    void push_download_state(Hub::DownloadState const&);
    Hub::NewViewRequest default_view_request() const;
    void set_active_view_internal(u64 view_id);
    u64 open_tab_internal(URL::URL const&, Web::HTML::ActivateTab, Optional<u64> existing_view_id = {}, String container_id = {});
    void push_containers_list(Vector<Hub::TabContainerInfo> const&);
    void quit_event_loop();

    BareUIAppHandle* m_ui { nullptr };
    Core::EventLoop* m_hub_event_loop { nullptr };
    HashMap<u64, NonnullOwnPtr<ViewSlot>> m_views;
    Optional<u64> m_active_view_id;
    Core::AnonymousBuffer m_theme;
    bool m_did_initialize { false };
    bool m_mcp_enabled { false };
    u16 m_mcp_port { 0 };
    bool m_mcp_paused { false };
    u64 m_next_selected_text_request_id { 1 };

    struct PendingContextMenu {
        u64 view_id { 0 };
        Optional<String> selected_text;
        Optional<URL::URL> link_url;
        Optional<URL::URL> image_url;
        Optional<String> image_mime_type;
    };

    std::shared_ptr<LiveHandle> m_live_handle;
    Optional<PendingContextMenu> m_pending_context_menu;

    virtual void die() override;

    // ^HubClientEndpoint
    virtual void crash_reports_changed() override { }
    virtual void request_finished(u64, bool, Optional<u32>, Vector<HTTP::Header>, ByteString) override { }
    virtual void app_open_new_tab(Vector<URL::URL>) override;
    virtual void app_open_new_window(Vector<URL::URL>) override;
    virtual void view_selected_text(u64, u64, Optional<ByteString>) override;
    virtual void view_close_preflight_finished(u64, u64, bool) override { }
    virtual void view_page_dumps(u64, u64, Optional<String>) override { }
    virtual void platform_features_description(u64, ByteString) override { }
    virtual void pip_open(u64, u64, Gfx::IntSize) override { }
    virtual void pip_hide(u64) override { }
    virtual void pip_set_video_size(u64, Gfx::IntSize) override { }
    virtual void pip_close(u64) override { }
    virtual void notification_show(u64 id, u64 page_id, Optional<u64> replaces, Web::NotificationsAPI::NotificationData data, String attribution, Optional<Gfx::ShareableBitmap> icon) override;
    virtual void notification_close(u64 id) override;
    virtual void media_session_update(Optional<Web::MediaSession::MediaSessionState>) override { }
    virtual void geolocation_start() override { }
    virtual void geolocation_request_position(u64) override { }
    virtual void geolocation_cancel_position_request(u64) override { }
    virtual void geolocation_start_watching(u64) override { }
    virtual void geolocation_stop_watching(u64) override { }
    virtual void translator_detect_language(u64, Web::TranslationLanguageSample) override { }
    virtual void translator_target_languages(u64, String, Vector<String>) override { }
    virtual void translator_create_session(u64, String, String, bool) override { }
    virtual void translator_choose_session_model_again(u64, bool) override { }
    virtual void translator_close_session(u64) override { }
    virtual void translator_translate(u64, u64, Web::TranslationUnit) override { }
    virtual void translator_open_language_download_settings() override { }
    virtual void microphone_request_authorization() override { }
    virtual void default_browser_make_default() override { }
    virtual void gamepad_start(bool) override { }
    virtual void gamepad_set_polling(bool) override { }
    virtual void gamepad_rumble(u32, u16, u16, u32) override { }
    virtual void gamepad_rumble_triggers(u32, u16, u16, u32) override { }
    virtual void spell_checker_close_document(i64) override { }
    virtual void spell_checker_check(u64, i64, Utf16String) override { }
    virtual void spell_checker_guesses(u64, i64, Utf16String) override { }
    virtual void spell_checker_ignore(i64, Utf16String) override { }
    virtual void spell_checker_learn(i64, Utf16String) override { }
    virtual void spell_checker_suggest(u64, i64, Utf16String, u32) override { }
    virtual void app_focus_view_from_notification(u64) override;
    virtual void app_open_url_in_new_tab_from_notification(URL::URL, Optional<u64>, WebView::IsPrivate, String) override;
    virtual void external_url_resolve_handler(u64 request_id, URL::URL) override;
    virtual void external_url_launch(u64, u64 request_id, URL::URL) override;
    virtual void external_url_release_handler(u64) override { }
    virtual void download_added(Hub::DownloadState) override;
    virtual void download_updated(Hub::DownloadState) override;
    virtual void download_removed(u64, WebView::IsPrivate) override;
    virtual void app_open_url_in_new_tab(URL::URL, Web::HTML::ActivateTab, Optional<u64>, WebView::IsPrivate, String) override;
    virtual void app_open_url_in_new_window(URL::URL, WebView::IsPrivate) override;
    virtual void app_open_navigation_in_new_tab(Web::HTML::PreparedNavigationDescriptor, Web::HTML::ActivateTab, Optional<u64>, WebView::IsPrivate, String) override;
    virtual void app_open_navigation_in_new_window(Web::HTML::PreparedNavigationDescriptor, WebView::IsPrivate) override;
    virtual void app_set_clipboard_text(String, WebView::Application::ClipboardType) override;
    virtual void app_insert_clipboard_item(Web::Clipboard::SystemClipboardItem) override;
    virtual void app_update_tabs_display() override { }
    virtual void app_did_clear_history_since(UnixDateTime) override { }
    virtual void app_quit_for_signal() override;
    virtual void app_did_enable_devtools(u16 port) override;
    virtual void app_did_disable_devtools() override;
    virtual void app_did_enable_mcp(u16 port, String token) override;
    virtual void app_did_disable_mcp() override;
    virtual void app_mcp_paused_changed(bool paused) override;
    virtual void app_gpu_painting_changed(bool) override { }
    virtual void app_open_urls_in_new_tabs(Vector<URL::URL>) override;
    virtual void app_activate_or_open_tab_with_url(URL::URL) override;
    virtual void app_open_view_in_new_tab(u64 view_id, Optional<u64> source_view_id, WebView::IsPrivate, Web::HTML::ActivateTab) override;
    virtual void app_display_error_dialog(String) override;
    virtual void app_display_openssl_mismatch(String, String) override { }
    virtual void app_display_update_check_result(WebView::UpdateCheckResult::Kind, Optional<String>, WebView::InstallMethod, WebView::UpdateCheckTrigger) override { }
    virtual void app_display_download_confirmation_dialog(String, ByteString) override { }
    virtual void app_read_clipboard_text(u64 request_id, WebView::Application::ClipboardType) override;
    virtual void app_read_clipboard_item(u64 request_id) override;
    virtual void app_ask_user_for_download_path(u64 request_id, ByteString) override;
    virtual void settings_changed(ByteString, u64) override { }
    virtual void containers_changed(Vector<Hub::TabContainerInfo> containers) override;
    virtual void web_ui_opened(u64, String, WebView::IsPrivate) override { }
    virtual void web_ui_message(u64, String, JsonValue) override { }
    virtual void web_ui_closed(u64) override { }
    virtual void view_request_context_menu(u64 view_id, WebView::ContextMenuRequest request) override;
    virtual void view_session_history_changed(u64, WebView::SessionHistorySnapshot, URL::URL) override { }
    virtual void view_visited_page(u64, URL::URL, Optional<String>, WebView::HistoryVisitTransition) override { }
    virtual void view_visited_page_title_change(u64, URL::URL, String) override { }
    virtual void view_did_make_link_to_highlight(u64, Optional<URL::URL>) override { }
    virtual void view_favicon_change(u64, Optional<Gfx::ShareableBitmap>) override { }
    virtual void view_request_before_unload(u64 view_id, u64 answer_id, String) override;
    virtual void view_request_external_url_confirmation(u64 view_id, u64 answer_id, URL::URL, URL::Origin, String) override;
    virtual void view_request_mcp_action_approval(u64 view_id, u64 answer_id, String action_kind, String summary, String details) override;
    virtual void view_cancel_mcp_action_approval(u64 view_id, u64 answer_id) override;
    virtual void view_request_permission(u64 view_id, u64 answer_id, WebView::PermissionPromptRequest) override;
    virtual void view_request_date_picker(u64 view_id, Utf16String input_type, Utf16String value, Utf16String minimum, Utf16String maximum) override;
    virtual void view_request_dictionary_lookup(u64, WebView::DictionaryLookup, Gfx::IntPoint) override { }
    virtual void view_open_new_view(u64, u64 new_view_id, Hub::ViewState new_view_state, Web::HTML::ActivateTab, Web::HTML::WebViewHints) override;
    virtual void view_update_zoom(u64) override { }
    virtual void view_navigation_load_start(u64, URL::URL) override { }
    virtual void view_navigation_load_finish(u64, URL::URL) override { }
    virtual void view_install_backing_stores(u64 view_id, u64 page_id, Vector<i32> bitmap_ids, Vector<Gfx::SharedImage> backing_stores) override;
    virtual void view_add_backing_stores(u64 view_id, Vector<i32> bitmap_ids, Vector<Gfx::SharedImage> backing_stores) override;
    virtual void view_retire_backing_stores(u64 view_id, Vector<i32> bitmap_ids) override;
    virtual void view_present_backing_store(u64 view_id, u64 page_id, i32 bitmap_id, Gfx::IntSize size, double device_pixel_ratio) override;
    virtual void view_accept_presented_backing_store(u64, i32, Gfx::IntRect) override { }
    virtual void view_keep_front_backing_store_as_backup(u64 view_id) override;
    virtual void view_clear_backup_backing_store(u64 view_id) override;
    virtual void view_clear_backing_stores(u64 view_id) override;
    virtual void view_set_remote_layer(u64, Compositing::RemoteLayerHostHandle) override { }
    virtual void view_did_present_frame_in_remote_layer(u64, Gfx::IntSize, double) override { }
    virtual void view_did_take_frame_snapshot(u64, u64, Optional<Gfx::ShareableBitmap>) override { }
    virtual void view_did_hold_synchronized_resize_frame(u64, u64) override { }
    virtual void view_did_commit_synchronized_resize(u64, u64) override { }
    virtual void view_finish_handling_key_event(u64, u64, Web::KeyEvent) override { }
    virtual void view_finish_handling_mouse_event(u64, u64, Web::MouseEvent, Web::EventResult) override { }
    virtual void view_finish_handling_drag_event(u64, u64, Web::DragEvent) override { }
    virtual void view_release_input(u64, u64) override { }
    virtual void view_state_changed(u64 view_id, Hub::ViewState state) override;
    virtual void view_load_start(u64 view_id) override;
    virtual void view_load_finish(u64 view_id, URL::URL url) override;
    virtual void view_activate_tab(u64 view_id) override;
    virtual void view_close(u64 view_id) override;
    virtual void view_discard(u64) override { }
    virtual void view_link_hover(u64 view_id, URL::URL url) override;
    virtual void view_link_unhover(u64 view_id) override;
    virtual void view_title_change(u64 view_id, Utf16String title) override;
    virtual void view_url_change(u64 view_id, URL::URL url) override;
    virtual void view_loading_state_change(u64 view_id, bool is_loading) override;
    virtual void view_top_level_navigation_commit(u64) override { }
    virtual void view_browser_history_traversal_complete(u64) override { }
    virtual void view_cursor_change(u64 view_id, Gfx::Cursor cursor) override;
    virtual void view_input_method_state_change(u64) override { }
    virtual void view_enter_tooltip_area(u64 view_id, ByteString tooltip) override;
    virtual void view_leave_tooltip_area(u64 view_id) override;
    virtual void view_content_blocking_change(u64 view_id, WebView::ContentBlockingSnapshot snapshot) override;
    virtual void view_request_alert(u64, Utf16String) override;
    virtual void view_request_confirm(u64, Utf16String) override;
    virtual void view_request_prompt(u64, Utf16String, Utf16String) override;
    virtual void view_request_set_prompt_text(u64 view_id, Utf16String message) override;
    virtual void view_before_browser_initiated_navigation(u64) override { }
    virtual void view_request_accept_dialog(u64 view_id) override;
    virtual void view_request_dismiss_dialog(u64 view_id) override;
    virtual void view_request_website_issue_report(u64) override { }
    virtual void view_request_screenshot(u64) override { }
    virtual void view_accessibility_tree_received(u64, u64, Vector<WebView::AccessibilityNodeData>) override { }
    virtual void view_accessibility_tree_changed(u64, u64, u64, WebView::AccessibilityTreeDelta) override { }
    virtual void view_accessibility_focus_changed(u64, i64) override { }
    virtual void view_restore_window(u64) override { }
    virtual void view_reposition_window(u64, Gfx::IntPoint) override { }
    virtual void view_resize_window(u64, Gfx::IntSize) override { }
    virtual void view_maximize_window(u64) override { }
    virtual void view_minimize_window(u64) override { }
    virtual void view_fullscreen_window(u64) override { }
    virtual void view_exit_fullscreen_window(u64) override { }
    virtual void view_request_color_picker(u64 view_id, Color current_color) override;
    virtual void view_cancel_permission_prompt(u64, WebView::PermissionPromptRequest) override { }
    virtual void view_tab_indicator_change(u64 view_id, WebView::TabIndicator indicator, bool visible) override;
    virtual void view_request_file_picker(u64 view_id, Web::HTML::FileFilter accepted_file_types, Web::HTML::AllowMultipleFiles allow_multiple_files) override;
    virtual void view_request_select_dropdown(u64 view_id, Gfx::IntPoint content_position, i32 minimum_width, Vector<Web::HTML::SelectItem> items) override;
    virtual void view_picture_in_picture_control_activated(u64, Compositing::PictureInPictureControl) override { }
    virtual void view_find_in_page(u64 view_id, size_t current_match_index, Optional<size_t> total_match_count) override;
    virtual void view_page_background_color_change(u64 view_id, Gfx::Color color) override;
    virtual void view_screen_wake_lock_state_changed(u64, Web::ScreenWakeLockState) override { }
    virtual void view_webrtc_speaker_activity(u64, u64, bool, bool, float) override { }
    virtual void view_web_content_crashed(u64 view_id, WebView::ViewImplementation::WebContentCrashReason reason) override;
    virtual void view_crash_overlay_state_change(u64 view_id, bool active) override;
    virtual void view_crash_report_saved(u64) override { }
    virtual void view_performance_stats(u64, WebView::TabPerformanceStats) override { }
    virtual void view_compositor_layers_change(u64, Compositing::CompositorLayersDescription) override { }
};

ErrorOr<int> run_bareui_browser(Main::Arguments arguments);

}
