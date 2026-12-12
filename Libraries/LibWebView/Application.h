/*
 * Copyright (c) 2024, Andrew Kaster <akaster@serenityos.org>
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#pragma once

#include <AK/ByteBuffer.h>
#include <AK/ByteString.h>
#include <AK/Function.h>
#include <AK/HashTable.h>
#include <AK/JsonValue.h>
#include <AK/LexicalPath.h>
#include <AK/NonnullRawPtr.h>
#include <AK/Optional.h>
#include <AK/Variant.h>
#include <LibCompositing/Forward.h>
#include <LibCompositing/Types.h>
#include <LibCore/AnonymousBuffer.h>
#include <LibCore/EventLoop.h>
#include <LibCore/Forward.h>
#include <LibCore/GeolocationProvider.h>
#include <LibCore/Timer.h>
#include <LibDatabase/Forward.h>
#include <LibDevTools/DevToolsDelegate.h>
#include <LibDevTools/Forward.h>
#include <LibGfx/GpuDeviceIdentity.h>
#include <LibGfx/Point.h>
#include <LibGfx/Size.h>
#include <LibIPC/Forward.h>
#include <LibMCP/Forward.h>
#include <LibMCP/MCPDelegate.h>
#include <LibMain/Main.h>
#include <LibRequests/Forward.h>
#include <LibURL/URL.h>
#include <LibWebCommon/CSS/PreferredColorScheme.h>
#include <LibWebCommon/CSS/PreferredContrast.h>
#include <LibWebCommon/CSS/PreferredMotion.h>
#include <LibWebCommon/Clipboard/SystemClipboard.h>
#include <LibWebCommon/HTML/ActivateTab.h>
#include <LibWebCommon/HTML/CrossProcessId.h>
#include <LibWebCommon/HTML/PreparedNavigationDescriptor.h>
#include <LibWebCommon/HTML/ReplicatedNavigableState.h>
#include <LibWebCommon/HTML/SessionHistoryEntryDescriptor.h>
#include <LibWebCommon/HTML/VisibilityState.h>
#include <LibWebCommon/Loader/NavigatorCompatibilityMode.h>
#include <LibWebCommon/Loader/UserAgent.h>
#include <LibWebCommon/Page/InputEvent.h>
#include <LibWebCommon/Page/PageId.h>
#include <LibWebView/AppMode/AppManifest.h>
#include <LibWebView/AppMode/AppModeServer.h>
#include <LibWebView/BlobURLStore.h>
#include <LibWebView/BrowserProcess.h>
#include <LibWebView/BrowsingSession.h>
#include <LibWebView/DownloadStore.h>
#include <LibWebView/ExternalURLHandler.h>
#include <LibWebView/FileDownloader.h>
#include <LibWebView/Forward.h>
#include <LibWebView/HumanApprovalSession.h>
#include <LibWebView/LocalFileRoot.h>
#include <LibWebView/MCPUploadAuthorization.h>
#include <LibWebView/MediaSessionCoordinator.h>
#include <LibWebView/Options.h>
#include <LibWebView/PlatformFeatureDecisions.h>
#include <LibWebView/Process.h>
#include <LibWebView/ProcessManager.h>
#include <LibWebView/Profile.h>
#include <LibWebView/Settings.h>
#include <LibWebView/StorageJar.h>
#include <LibWebView/Utilities.h>
#include <LibWebView/Vault/VaultTypes.h>
#include <LibWebView/WebDriverSessionConfig.h>
#include <RequestServer/SiteBinding.h>

#if defined(AK_OS_MACOS)
#    include <LibIPC/TransportBootstrapMach.h>
#endif

namespace Compositing {

struct KeyEvent;
struct MouseEvent;
struct PinchEvent;

}

namespace WebView {

enum class MCPAccessMode : u8;
class FlowHistoryAuthority;
enum class AppServiceAutomationCapability : u8 {
    Eval,
    Flows,
    FlowEval,
    Read,
    WebMCP,
};

struct MCPAuditEntry {
    i64 timestamp_ms { 0 };
    String tool_name;
    Optional<u64> tab_id;
    String origin;
    String container_id;
    String outcome;
    String detail;
    u64 stripped_invisible_chars { 0 };
    u64 stripped_html_comments { 0 };
    Vector<String> risk_signals;
};

struct MCPAuditStats {
    u64 total_calls { 0 };
    u64 blocked_calls { 0 };
    u64 approvals_requested { 0 };
    u64 approvals_denied { 0 };
    u64 stripped_invisible_chars { 0 };
    u64 stripped_html_comments { 0 };
    u64 flagged_injections { 0 };
};

class MCPAuditObserver {
public:
    virtual ~MCPAuditObserver() = default;
    virtual void mcp_state_changed() = 0;
};

struct ApplicationSettingsObserver;
struct ApplicationPermissionManagerObserver;
struct MCPDownloadObserver;

class WEBVIEW_API Application
    : public DevTools::DevToolsDelegate
    , public MCP::MCPDelegate {
    AK_MAKE_NONCOPYABLE(Application);
    friend class FlowRunner;

public:
    AK_ALLOC_WITH_KMALLOC;

    virtual ~Application();

    ErrorOr<int> execute();

    static Application& the() { return *s_the; }
    static bool is_initialized() { return s_the != nullptr; }

    static Settings& settings() { return *the().m_settings; }
    static Settings* settings_if_initialized() { return s_the ? s_the->m_settings.ptr() : nullptr; }
    static Profile const& profile() { return *the().m_profile; }
    static LocalFileGrantPolicy const& local_file_grant_policy() { return the().m_local_file_grant_policy; }
    BrowserProcess& browser_process() { return *m_browser_process; }
    BrowserProcess* browser_process_if_initialized() { return m_browser_process.ptr(); }
    bool should_exit_after_profile_coordination() const { return m_should_exit_after_profile_coordination; }
    // Whether the process exits because a browser is running for the profile, but does not take what we were asked to
    // open.
    bool browser_is_unresponsive() const { return m_browser_is_unresponsive; }

    static BrowserOptions const& browser_options() { return the().m_browser_options; }
    static RequestServerOptions const& request_server_options() { return the().m_request_server_options; }
    static WebContentOptions& web_content_options() { return the().m_web_content_options; }

    SpellChecker* spell_checker() { return m_spell_checker.ptr(); }

    // Going through history, the application can have a reason to keep what was typed to reach a page.

    void set_spell_checker(OwnPtr<SpellChecker>);

    Translator* translator() { return m_translator.ptr(); }
    void set_translator(OwnPtr<Translator>);
    MicrophoneAuthorizer& microphone_authorizer();
    DefaultBrowser& default_browser();
    static FontService& font_service() { return *the().m_font_service; }
    static FontServiceHost& font_service_host() { return *the().m_font_service_host; }
    JsonValue const& site_compatibility_data() const { return m_site_compatibility_data; }
    bool blocks_pop_ups() const { return m_blocks_pop_ups; }
    ErrorOr<void> reload_site_compatibility_data();

    bool claim_cpu_profiler(ProcessType);
    void set_cpu_profiler_process(Core::Process, OwnPtr<Core::File> control_socket);

    virtual Optional<String> system_font_family() const { return {}; }
    virtual Optional<String> ui_font_family() const { return {}; }
    // The browser's own pages, such as about:settings, are part of its interface, so they follow the interface theme
    // rather than the website color scheme.
    virtual Web::CSS::PreferredColorScheme interface_color_scheme() const;

    static RequestServerManager& request_server_manager() { return *the().m_request_server_manager; }
    static ImageDecoderManager& image_decoder_manager() { return *the().m_image_decoder_manager; }
    // The UI process's own client of the session's RequestServer with no site.
    static ErrorOr<NonnullRefPtr<Requests::RequestClient>> request_server_client(IsPrivate = IsPrivate::No, StringView container_id = {});
    // The control connection of the default session's RequestServer with no site.
    static Requests::RequestControlClient& request_server_control_client();

    virtual bool supports_system_menu_bar() const { return false; }
    virtual bool supports_vertical_tabs() const { return false; }
    virtual bool supports_private_browsing_windows() const { return false; }
    virtual bool supports_client_side_window_decorations() const { return false; }
    virtual bool supports_picture_in_picture() const;

    // Returns true if the platform sends momentum scroll events after a touchpad flick.
    // If it does not, the compositor makes the fling.
    virtual bool platform_reports_scroll_momentum() const { return true; }
    // Returns true if a touchpad may pull a scroller past the edges of its scroll range, from where it springs back.
    // This needs the platform to say when the fingers lift from the touchpad, or the scroller would stay stretched.
    virtual bool platform_scrolls_elastically() const { return false; }
    // Returns true if a press on a scrollbar track beside the thumb jumps to that spot, rather than paging toward it.
    virtual bool platform_scrollbar_track_press_jumps() const { return false; }
    // Tells the compositor of a change to what platform_scrollbar_track_press_jumps() returns.
    void platform_scrollbar_track_press_behavior_changed();
    // Returns true if the platform's settings ask for less motion, which pages see while the motion preference is Auto.
    virtual bool platform_prefers_reduced_motion() const { return false; }
    // Tells every page of a change to what platform_prefers_reduced_motion() returns.
    void platform_motion_preference_changed();
    // Returns true if the platform's settings ask for more contrast, which pages see while the contrast preference is Auto.
    virtual bool platform_prefers_more_contrast() const { return false; }
    // Tells every page of a change to what platform_prefers_more_contrast() returns.
    void platform_contrast_preference_changed();
    // The languages the user prefers, as the platform lists them (BCP 47 tags, most preferred first).
    virtual Vector<String> platform_preferred_languages() const { return {}; }
    // The GPU the platform presents on, which the compositor paints on too, so that it can share its frames without a copy.
    virtual Optional<Gfx::GpuDeviceIdentity> platform_presentation_gpu_device() const { return {}; }
    // The DRM format modifiers the platform can present frames in that are shared from that GPU, or empty if it does
    // not say.
    virtual Vector<u64> platform_presentation_drm_format_modifiers() const { return {}; }

    virtual OwnPtr<PictureInPictureWindow> create_picture_in_picture_window(WebContentPage& requesting_page, CanonicalTraversable&, Gfx::IntSize video_size);

    // The platform's notification support; the NotificationManager asks once, the first time a page shows one.
    virtual NonnullOwnPtr<NotificationBackend> create_notification_backend();
    // A click on a notification brought its page's tab into focus (the page's click handler didn't cancel it).
    virtual void focus_page_from_notification(WebContentPage&) { }
    // A click on a notification whose page is gone: Open the URL in a new foreground tab of that window, if it's
    // still open, or of the active window, while preserving its browsing session/container.
    virtual void open_url_in_new_tab_from_notification(URL::URL const&, [[maybe_unused]] Web::PageId originating_page, CanonicalTraversable*, IsPrivate, String const&) { }

    void appearance_changed(Badge<ApplicationSettingsObserver>);
    void tab_settings_changed(Badge<ApplicationSettingsObserver>);
    void languages_changed(Badge<ApplicationSettingsObserver>);
    void user_agent_preset_changed(Badge<ApplicationSettingsObserver>);

    // The spoofing choices in effect: what every page and worker reports from its navigator.
    String user_agent_string() const;
    Web::NavigatorCompatibilityMode navigator_compatibility_mode() const;

    void background_networking_settings_changed(Badge<ApplicationSettingsObserver>);

    // True unless the user has turned location off, or there's no way to find it.
    bool sites_can_ask_for_location() const;
    Core::GeolocationAuthorization geolocation_authorization();

    void permission_settings_changed(Badge<ApplicationSettingsObserver>);
    void permissions_changed(Badge<ApplicationPermissionManagerObserver>, PermissionManager const&);

    bool content_blocking_enabled() const;
    bool has_content_blocking_rules() const;
    void apply_content_blocking_policy(WebContentPage&);
    void content_blocker_settings_changed(Badge<ApplicationSettingsObserver>);
    void refresh_content_blockers_for_extensions() { apply_content_blocker_settings(); }

    bool content_blocker_list_update_in_progress() const;
    void update_content_blocker_lists(Badge<SettingsUI>);
    void download_content_blocker_list_if_needed(Badge<Application, SettingsUI>, StringView identifier);
    ErrorOr<void> import_local_content_blocker_list(String name, String contents);
    void remove_content_blocker_list(Badge<SettingsUI>, StringView identifier);
    Optional<UnixDateTime> content_blocker_list_last_updated_at(StringView identifier) const;

    static BrowsingSession& default_session() { return *the().m_default_session; }

    static NonnullRefPtr<BrowsingSession> session_for_new_view(IsPrivate, StringView container_id = {});
    static ContainerStore& container_store() { return *the().m_container_store; }
    ErrorOr<void> delete_container(StringView container_id);
    ByteString const& instance_data_directory() const { return m_instance_data_directory; }

    // Whether the windows and tabs of this run are kept for the next one. A headless run, a browser that WebDriver drives,
    // and one that logs process statistics never join a browser already running on their profile, so they keep none.
    bool persists_sessions() const { return m_persists_sessions; }

    // A RequestServer client uses the cookies of the browsing session it was created for, whatever RequestServer says.
    void did_connect_request_server_client(int client_id, BrowsingSession&, RequestServer::SiteBinding);
    void did_disconnect_request_server_client(int client_id);
    // Installs what every RequestServer asks the UI process for: cookies, and where to put the HSTS policies and
    // cookies of responses.
    void configure_request_server_control_client(Requests::RequestControlClient&);
    RefPtr<BrowsingSession> session_for_request_server_client(int client_id) const;
    Vector<int> request_server_client_ids_for_testing(BrowsingSession const&) const;

    // NB: Null once that session has ended, so a closed private tab is not offered back afterwards.

    static ProcessManager& process_manager() { return *the().m_process_manager; }
#if defined(AK_OS_WINDOWS)
    static IPC::HandleBrokerServer& handle_broker_server() { return *the().m_handle_broker_server; }
#endif

#if defined(AK_OS_MACOS)
    static IPC::TransportBootstrapMachServer& transport_bootstrap_server() { return the().m_transport_bootstrap_server; }
    void set_browser_process_transport_handler(Function<void(NonnullOwnPtr<IPC::Transport>)> handler);
#endif

    ErrorOr<Core::GeolocationProvider::RequestId, Core::GeolocationError> request_geolocation_position(Core::GeolocationProvider::SuccessCallback on_success, Core::GeolocationProvider::ErrorCallback on_error);
    void cancel_geolocation_position_request(Core::GeolocationProvider::RequestId);
    ErrorOr<Core::GeolocationProvider::WatchId, Core::GeolocationError> start_watching_geolocation_position(Core::GeolocationProvider::SuccessCallback on_success, Core::GeolocationProvider::ErrorCallback on_error);
    void stop_watching_geolocation_position(Core::GeolocationProvider::WatchId);

    TabProcesses tab_processes() const;
    bool tabs_may_share_processes() const;
    ErrorOr<NonnullRefPtr<WebContentPage>> open_page_for_new_tab(BrowsingSession&);
    struct ChildFrameWebContentProcess {
        NonnullRefPtr<WebContentClient> client;
        Web::PageId page_id { 0 };
    };
    // For what may share a process with no page. It ends once nothing keeps it.
    ErrorOr<NonnullRefPtr<WebContentClient>> launch_web_content_process_without_page(BrowsingSession&);
    ErrorOr<ChildFrameWebContentProcess> launch_child_frame_web_content_process(BrowsingSession&, Vector<Web::HTML::RemoteNavigableDescriptor> remote_navigables, Web::HTML::CrossProcessId root_navigable_id, Web::HTML::SessionHistoryEntryDescriptor initial_history_entry, Web::HTML::VisibilityState system_visibility_state);

    MediaSessionCoordinator& media_session_coordinator() { return m_media_session_coordinator; }
    virtual OwnPtr<MediaSessionPlatformBackend> create_media_session_platform_backend();
    void set_media_session_platform_backend(OwnPtr<MediaSessionPlatformBackend>);

    Web::PageId allocate_page_id();
    Web::HTML::CrossProcessIdAllocator allocate_cross_process_id_allocator();
    Web::HTML::CrossProcessId allocate_ui_process_cross_process_id();

    void reset_private_browsing_session();

    virtual void notify_webdriver_window_created(String const& handle);
    void notify_webdriver_window_closed(String const& handle);
    void webdriver_browser_connection_died(Badge<WebDriverBrowserConnection>);
    void push_webdriver_session_config(ViewImplementation&);
    void push_webdriver_session_config(WebContentPage&);
    void update_webdriver_session_config(Badge<WebDriverBrowserConnection>, Function<void(WebDriverSessionConfig&)> update);
    Optional<u64> webdriver_page_load_timeout() const;
    void complete_webdriver_content_command(u64 command_id, Web::WebDriver::Response);

    Web::CompositorContextId allocate_compositor_context_id();
    ErrorOr<void> connect_web_content_to_compositor(WebContentClient&);
    // Hands the Compositor its end of a video presentation channel for the renderer. False if the renderer has no
    // Compositor connection to pair it with.
    bool connect_video_presentation_to_compositor(WebContentClient&, IPC::TransportHandle compositor_end);
    ErrorOr<IPC::TransportHandle> connect_new_compositor_canvas_client();
    // Counts the Compositor processes that were launched, so that a client can tell which one it is connected to.
    u64 compositor_generation() const { return m_compositor_generation; }
    void register_compositor_context(WebContentClient&, Web::CompositorContextId, Optional<Web::PageId> page_id);
    ErrorOr<void> try_register_compositor_context(WebContentClient&, Web::CompositorContextId, Optional<Web::PageId> page_id);
    void update_compositor_viewport(Web::CompositorContextId, Gfx::IntSize viewport_size, double device_pixel_ratio, Compositing::WindowResizingInProgress = Compositing::WindowResizingInProgress::No);
    void update_compositor_ui_overlays(Web::CompositorContextId, Compositing::UIOverlays const&);
    void update_compositor_high_dynamic_range_surfaces();
    void update_compositor_display_metadata(Web::CompositorContextId, Optional<u64> display_id, double refresh_rate);
    void update_compositor_context_visibility(Web::CompositorContextId, Web::HTML::VisibilityState);
    void update_compositor_context_presents_from_cpu_memory(Web::CompositorContextId, bool);
    void update_compositor_context_scales_frames_to_fit(Web::CompositorContextId, bool);

    struct RemoteLayer {
        u64 id { 0 };
        Compositing::RemoteLayerHostHandle host_handle;
    };
    // None where the Compositor offers no remote layers, or is gone.
    Optional<RemoteLayer> create_remote_layer();
    void destroy_remote_layer(u64 remote_layer_id);
    void show_context_in_remote_layer(u64 remote_layer_id, Optional<Web::CompositorContextId>);
    void set_remote_layer_fit(u64 remote_layer_id, Optional<Gfx::IntSize> fit_within);
    void begin_synchronized_resize(u64 remote_layer_id, u64 token);
    void await_synchronized_resize_frame(u64 remote_layer_id, u64 token, Gfx::IntSize);
    void commit_synchronized_resize(u64 remote_layer_id, u64 token);
    void take_frame_snapshot(Web::CompositorContextId, Function<void(Optional<Gfx::ShareableBitmap>)>);
    bool handle_and_dispatch_key_event_in_compositor(Web::CompositorContextId, Web::KeyEvent const&, bool allow_keyboard_scroll);
    bool handle_and_dispatch_pinch_event_in_compositor(Web::CompositorContextId, Web::PinchEvent const&);
    bool handle_and_dispatch_mouse_event_in_compositor(Web::CompositorContextId, Web::MouseEvent const&);
    void notify_compositor_presented_bitmap_ready_to_paint(Web::CompositorContextId, i32 bitmap_id);

    Function<void()> on_compositor_process_death;

    virtual Optional<ViewImplementation&> active_web_view() const;
    virtual Optional<ViewImplementation&> activate_tab_with_url(URL::URL const&, URL::ExcludeFragment) const { return {}; }

    virtual Optional<ViewImplementation&> open_blank_new_tab(Web::HTML::ActivateTab, ViewImplementation const* = nullptr) const { return {}; }
    virtual Optional<ViewImplementation&> open_automation_view(Web::HTML::ActivateTab, MCPAccessMode, String) const;
    virtual void open_url_in_new_tab(URL::URL const&, Web::HTML::ActivateTab, ViewImplementation const* source_view = nullptr) const;
    virtual void activate_or_open_tab_with_url(URL::URL const&) const;
    virtual void open_urls_in_new_tabs(ReadonlySpan<URL::URL>) const;
    virtual void open_url_in_new_window(URL::URL const&, IsPrivate) { }
    virtual void open_navigation_in_new_tab(Web::HTML::PreparedNavigationDescriptor, Web::HTML::ActivateTab, ViewImplementation const* source_view = nullptr) const;
    virtual void open_navigation_in_new_window(Web::HTML::PreparedNavigationDescriptor, IsPrivate) { }

    virtual void resolve_external_url_handler(URL::URL const&, ExternalURLHandlerCallback callback) const { callback(nullptr); }

    ChildIdentity add_child_process(Process&&);

    // FIXME: Should these methods be part of Application, instead of deferring to ProcessManager?
#if defined(AK_OS_MACH)
    void set_process_task_name_port(pid_t, Core::MachPort&&);
#endif
    Optional<Process&> find_process(pid_t);

    virtual bool should_capture_web_content_output() const { return false; }

    virtual ErrorOr<LexicalPath> default_path_for_downloaded_file(ByteString const& file) const;
    NonnullRefPtr<Core::Promise<LexicalPath>> path_for_downloaded_file(ByteString const& file) const;

    virtual void display_download_confirmation_dialog(StringView download_name, LexicalPath const& path) const;
    virtual void display_error_dialog(StringView error_message) const;
    // Tells the user that Ladybird has to be rebuilt against the OpenSSL that the system's curl uses.
    virtual void display_openssl_mismatch(PlatformFeatures::OpenSSLFacts const&) { }
#if defined(LADYBIRD_HAS_UPDATE_CHECK)
    virtual void display_update_check_result(UpdateCheckResult const&, UpdateCheckTrigger) { }

    UpdateChecker* update_checker() { return m_update_checker.ptr(); }
#endif

    // FIXME: We should implement UI-agnostic platform APIs to interact with the system clipboard.
    enum class ClipboardType : u8 {
        Text,
        Selection,
    };
    virtual bool supports_clipboard_type(ClipboardType) const;
    virtual Utf16String clipboard_text(ClipboardType = ClipboardType::Text) const;
    virtual void set_clipboard_text(String, ClipboardType = ClipboardType::Text);

    virtual Web::Clipboard::SystemClipboardItem clipboard_item() const { return m_clipboard; }
    // The clipboard can be in another process, so reading it does not have to finish right away.
    virtual void read_clipboard_text(ClipboardType, Function<void(Utf16String)>) const;
    virtual void read_clipboard_item(Function<void(Web::Clipboard::SystemClipboardItem)>) const;
    virtual void insert_clipboard_item(Web::Clipboard::SystemClipboardItem item) { m_clipboard = move(item); }
    void insert_clipboard_entry(Web::Clipboard::SystemClipboardRepresentation);

    struct BrowsingDataSizes {
        u64 cache_size_since_requested_time { 0 };
        u64 total_cache_size { 0 };

        u64 site_data_size_since_requested_time { 0 };
        u64 total_site_data_size { 0 };
    };
    NonnullRefPtr<Core::Promise<BrowsingDataSizes>> estimate_browsing_data_size_accessed_since(UnixDateTime since);

    struct ClearBrowsingDataOptions {
        enum class Delete {
            No,
            Yes,
        };

        UnixDateTime since { UnixDateTime::earliest() };
        Delete delete_cached_files { Delete::No };
        Delete delete_history { Delete::No };
        Delete delete_download_history { Delete::No };
        Delete delete_site_data { Delete::No };
    };
    NonnullRefPtr<Core::Promise<Empty>> clear_browsing_data(ClearBrowsingDataOptions const&);

    // Options every page runs with, which the user can change while browsing.
    void set_preferred_contrast(Web::CSS::PreferredContrast);
    void set_preferred_motion(Web::CSS::PreferredMotion);
    void set_user_agent_string(String);
    void set_navigator_compatibility_mode(Web::NavigatorCompatibilityMode);
    bool scripting_enabled() const { return m_scripting_enabled; }
    void set_scripting_enabled(bool);
    void set_blocks_pop_ups(bool);
    void set_shows_line_box_borders(bool);
    void set_shows_caret_hit_test_debug_overlay(bool);
    bool shows_compositor_layers() const { return m_shows_compositor_layers; }
    void set_shows_compositor_layers(bool);

    bool devtools_enabled() const { return m_devtools; }
    bool mcp_enabled() const { return m_mcp != nullptr; }
    Optional<u16> mcp_port() const;
    Optional<String> const& mcp_token() const { return m_mcp_token; }
    ErrorOr<void> toggle_mcp_enabled();
    bool mcp_paused() const { return m_mcp_paused; }
    void set_mcp_paused(bool paused);
    void add_mcp_audit_observer(MCPAuditObserver&);
    void remove_mcp_audit_observer(MCPAuditObserver&);
    Vector<MCPAuditEntry> const& mcp_audit_entries() const { return m_mcp_audit_entries; }
    MCPAuditStats const& mcp_audit_stats() const { return m_mcp_audit_stats; }
    bool mcp_egress_tainted() const { return m_mcp_egress_tainted; }
    HashTable<String> const& mcp_egress_allowed_origins() const { return m_mcp_egress_allowed_origins; }
    HashTable<String> const& mcp_egress_source_origins() const { return m_mcp_egress_source_origins; }
    void clear_mcp_egress_taint();
    void clear_mcp_audit_log();
    void record_mcp_sensitive_read(ViewImplementation const&);
    void record_mcp_shield_event(StringView tool_name, Optional<u64> tab_id, u64 stripped_invisible, u64 stripped_comments, Vector<String> const& risk_signals);
    void record_mcp_audit_event(String tool_name, Optional<u64> tab_id, String outcome, StringView detail, u64 stripped_invisible = 0, u64 stripped_comments = 0, Vector<String> risk_signals = {});
    void notify_mcp_audit_observers();
    bool mcp_egress_requires_approval(URL::URL const& destination_url, Optional<URL::URL> const& current_view_url = {}) const;
    void approve_mcp_egress_origin(URL::URL const& origin_url);
    void request_mcp_user_approval_any_view(String action_kind, String summary, String details, Function<void(bool approved)> callback);
    void did_restrict_mcp_network_access_for_view(u64 view_id);
    void did_revoke_mcp_access_for_view(u64 view_id);
    void did_change_mcp_tab_metadata(Badge<ViewImplementation>, u64 view_id);
    void did_change_mcp_document(u64 view_id, Web::HTML::CrossProcessId active_document_id);
    void will_close_mcp_view(Badge<ViewImplementation>, u64 view_id);
    void did_close_mcp_view(u64 view_id);
    void record_mcp_console_output(u64 view_id, ConsoleOutput const&);
    void record_mcp_network_request_started(u64 view_id, u64 request_id, u64 transport_epoch, URL::URL const&, ByteString const& method, Optional<String> const& initiator_type, Optional<URL::Origin> const& initiator_origin, Optional<Web::HTML::CrossProcessId> initiating_top_level_document_id, URL::URL const& source_url, bool is_navigation_request);
    void record_mcp_network_response_headers(u64 view_id, u64 request_id, u64 transport_epoch, u32 status_code, Optional<String> const& reason_phrase, Optional<String> const& content_type);
    void record_mcp_network_response_body(u64 view_id, u64 request_id, u64 transport_epoch, ReadonlyBytes data);
    void record_mcp_network_response_body_completed(u64 view_id, u64 request_id, u64 transport_epoch);
    void record_mcp_network_request_finished(u64 view_id, u64 request_id, u64 transport_epoch, u64 body_size, Optional<Requests::NetworkError> const&);
    bool has_app_mode_server() const { return m_app_mode_server != nullptr; }
    bool is_bundled_unkernel_desktop() const { return m_is_bundled_unkernel_desktop; }
    bool is_offline_app_mode_navigation_blocked(URL::URL const& active_doc_url, URL::Origin const& initiator_origin, URL::URL const& target_url) const;
    void record_app_service_network_started(u64 view_id, u64 request_id, URL::URL const&, ByteString const& method, Optional<String> const& initiator_type);
    void record_app_service_network_headers(u64 view_id, u64 request_id, u32 status_code);
    void record_app_service_network_finished(u64 view_id, u64 request_id, u64 body_size, Optional<Requests::NetworkError> const&);
    void record_app_service_navigation(ViewImplementation const&, URL::URL const& committed_url);

    FlowStore& flow_store();
    FlowRunner& flow_runner();
    ExtensionStore& extension_store();
    ExtensionManager& extension_manager();
    SkillStore& skill_store();
    VaultStore& vault_store();
    Optional<String> authorize_agent_tool(StringView, JsonObject const&) const override;
    void human_approval_request(StringView, JsonObject, Function<void(MCP::HumanApprovalReply)>) override;
    void human_approval_stream_closed(StringView) override;
    void human_approval_permissions_changed() override;
    void human_approval_ui_bound(JsonObject const&);
    void human_approval_ui_frame(StringView lease, JsonObject const&, JsonObject, ByteBuffer);
    void human_site_permission_finished(u64 view_id, u64 prompt_id, bool allowed);
    void present_native_human_surface(JsonObject, String lease_id, Function<void(MCP::HumanApprovalReply)>);
    bool bind_human_vault_view(u64 source_id, u64 owned_id, JsonObject const&);
    bool human_vault_binding_current(JsonObject const&) const;
    bool human_vault_view_current(JsonObject const&, u64 owned_id) const;

    Function<void()> enter_agent_tool_context(bool, StringView, JsonObject const&) override;
    Function<void()> enter_trusted_dispatch_context(JsonObject const&) override;
    bool agent_page_blocked(StringView, URL::URL const&) const;
    bool scoped_agent_permissions_enabled() const { return m_browser_options.mcp_permissions_file.has_value(); }
    MCPSecurityPolicy mcp_security_policy() const;
    Web::HTML::NavigationURLPolicy mcp_navigation_url_policy_for(ViewImplementation const&, URL::URL const& initial_url) const;
    Optional<MCPAccessMode> effective_container_mcp_policy(StringView container_id) const;
    MCPCapabilitySet effective_tab_capabilities(ViewImplementation const& view) const;
    String effective_tab_mcp_access_mode_name(ViewImplementation const& view) const;
    JsonObject mcp_tab_permission_metadata(ViewImplementation const&, Optional<URL::URL> const& pending_target = {}) const;
    Vector<MCP::SkillMatchHint> matching_skill_hints_for_url(URL::URL const&) const;
    JsonArray matching_skills_json_for_url(URL::URL const&) const;
    Vector<MCP::CredentialMatchHint> matching_credential_hints_for_view(URL::URL const&, StringView container_id) const;
    JsonArray matching_credentials_json_for_view(URL::URL const&, StringView container_id) const;
    bool is_view_mcp_secret_tainted(u64 view_id) const;
    void mark_view_mcp_secret_tainted(u64 view_id, StringView secret_to_scrub = {});
    void clear_view_mcp_secret_taint(u64 view_id);
    String scrub_mcp_secrets(StringView) const;
    MCP::ToolCallResult scrub_mcp_tool_result(MCP::ToolCallResult) const;
    void did_start_load_for_extensions(ViewImplementation&, URL::URL const&);
    void did_finish_load_for_extensions(ViewImplementation&, URL::URL const&);
    void inject_webmcp_shim_if_needed(ViewImplementation&, URL::URL const&);
    String const& ensure_webmcp_invocation_token(u64 view_id);
    String const& ensure_webmcp_invocation_api_name(u64 view_id);
    Optional<ViewImplementation&> find_automation_view(u64 tab_id, bool require_mcp_permission) const;
    Optional<String> check_mcp_read_allowed(u64 tab_id, StringView action_description, bool is_webmcp_operation = false) const;
    Optional<String> check_mcp_tab_lifecycle_allowed(u64 tab_id, StringView action_description) const;
    Optional<String> check_mcp_mutation_allowed(u64 tab_id, StringView action_description, Optional<URL::URL> const& target_url = {}, bool is_webmcp_operation = false) const;
    void authorize_mcp_navigation(u64 tab_id, String action_description, URL::URL target_url, Function<void(Optional<String>, bool)> on_complete);
    void traverse_mcp_history(u64 tab_id, int delta, String action_description, Function<void(Optional<String>)> on_complete);
    void request_mcp_user_approval(u64 tab_id, String action_kind, String summary, String details, Function<void(bool approved)> callback, Optional<Web::HTML::CrossProcessId> document_id = {});
    Optional<ViewImplementation&> open_automation_tab(Web::HTML::ActivateTab, bool require_mcp_permission = false) const;
    Optional<String> mcp_upload_authorization_error(u64 view_id, MCPUploadAuthorization const&) const;
    Optional<String> app_service_automation_authorization_error(StringView service_id, AppServiceAutomationCapability, u64 view_id, Optional<Web::HTML::CrossProcessId> expected_document_id, StringView expected_origin, StringView expected_container, Optional<URL::URL> const& target_url = {});
    void enqueue_automation_webdriver_command(u64 view_id, String name, JsonValue payload, Vector<String> arguments, bool require_mcp_permission, Function<void(Web::WebDriver::Response)> on_complete, Vector<NonnullRefPtr<MCPUploadFile>> approved_files = {}, Optional<String> app_service_id = {}, Optional<Web::HTML::CrossProcessId> expected_document_id = {}, Optional<String> expected_origin = {}, Optional<String> expected_container = {}, Optional<AppServiceAutomationCapability> app_service_capability = {}, Optional<MCPUploadAuthorization> upload_authorization = {});
    u64 start_automation_navigation_wait(u64 view_id, u32 timeout_ms, bool require_mcp_permission, Function<void(ErrorOr<void>)> on_complete);
    void cancel_automation_navigation_wait(u64 wait_id);
    u64 start_automation_download_wait(Optional<u64> download_id, Optional<String> filename_contains, Optional<String> container_id, Optional<i64> since_ms, u32 timeout_ms, bool enforce_mcp_policy, MCP::OnToolCallComplete on_complete);
    void cancel_automation_download_wait(u64 wait_id);
    void capture_automation_download_artifact(u64 download_id, Optional<String> label, Optional<String> container_scope, bool enforce_mcp_policy, MCP::OnToolCallComplete on_complete);
    bool is_mcp_artifact_preview_url(URL::URL const&) const;
    ByteString effective_upload_directory() const;
    bool upload_directory_overridden_by_cli() const;
    ErrorOr<void> open_upload_directory() const;
    static Optional<String> extract_webdriver_element_id(JsonValue const&);

    void dump_cookies() const;
    void crash_compositor_process();
    bool has_compositor_process() const { return m_compositor_client; }

    FileDownloader& file_downloader() { return m_file_downloader; }

    void apply_view_options(Badge<ViewImplementation>, ViewImplementation&, WebContentPage&);

    ErrorOr<void> toggle_devtools_enabled();
    ErrorOr<void> launch_devtools_client();
    void refresh_tab_list();

    Optional<Core::TimeZoneWatcher&> time_zone_watcher();

    // Called by the UI when it turns out it cannot present GPU textures shared by the Compositor
    // (e.g. importing a shared Direct3D texture failed), so the Compositor falls back to
    // CPU-shared backing stores.
    void notify_compositor_gpu_presentation_unavailable();

    // Runs the callback with the GPU that hardware decoders must output to for the Compositor to display their frames,
    // if there is one, as soon as the Compositor has reported it.
    using CompositorGpuDeviceIdentityCallback = Function<void(Optional<Gfx::GpuDeviceIdentity> const&)>;
    void when_compositor_gpu_device_identity_is_known(CompositorGpuDeviceIdentityCallback);

    // Calls back once the features are decided from this launch's probe rather than from cached facts.
    void when_platform_features_are_current(Function<void()>);
    PlatformFeatures::ProcessFeatures platform_features_for(FeatureProcess) const;
    // Whether GPU painting is in the features the Compositor was last launched with. Until the Compositor first launches,
    // it counts as enabled.
    bool compositor_gpu_painting_enabled() const { return m_compositor_gpu_painting_enabled; }
    // Every feature's decision and the facts they were made from, for people to read.
    JsonObject platform_features_report() const;
    // The same as header lines of a report that leaves the machine: the features of one process or of all of them, the
    // GPU, and every fact but the device's identity.
    ByteString describe_platform_features_for_report(Optional<FeatureProcess>) const;

protected:
    explicit Application(Optional<ByteString> ladybird_binary_path = {});

    ErrorOr<void> initialize(Main::Arguments const&);

    virtual void process_did_exit(Process&&, Optional<int> exit_status);

    virtual void create_platform_arguments(Core::ArgsParser&) { }
    virtual void create_platform_options(BrowserOptions&, RequestServerOptions&, WebContentOptions&) { }
    virtual void create_platform_actions() { }
    virtual Core::EventLoop& create_platform_event_loop();
    virtual NonnullOwnPtr<MicrophoneAuthorizer> create_microphone_authorizer();
    virtual NonnullOwnPtr<DefaultBrowser> create_default_browser();

    virtual bool should_coordinate_browser_process() const { return true; }
    // The process that shows this browser to the user, if that is not this process.
    virtual Optional<pid_t> ui_process_id() const { return {}; }
    virtual bool captures_browser_crashes() const { return false; }
    virtual bool should_use_os_geolocation() const { return true; }

    virtual NonnullRefPtr<Core::Promise<ByteString>> ask_user_for_download_path(ByteString const& file) const;

    virtual void update_tabs_display() const { }

    // The user cleared the history from this time on, so the application's records of it go too.
    virtual void did_clear_history_since(UnixDateTime) const { }

    // A run stopped by SIGINT or SIGTERM ends like a quit, rather than like a crash.
    virtual void quit_for_signal();

    virtual void on_devtools_enabled() const { }
    virtual void on_devtools_disabled() const { }
    virtual void on_mcp_enabled(u16 port, String const& token) const
    {
        (void)port;
        (void)token;
    }
    virtual void on_mcp_disabled() const { }
    virtual void on_mcp_paused_changed(bool paused) const { (void)paused; }
    virtual void on_compositor_gpu_painting_changed() const { }

    Main::Arguments& arguments() { return m_arguments; }

    bool has_spare_web_content_process() const { return m_spare_web_content_process; }

private:
    ErrorOr<void> create_profile(Optional<StringView> profile_name, Optional<StringView> profile_path, bool temporary_profile);
    void create_mach_port_server(ByteString const& profile_identity);
    void update_website_color_scheme();
    ErrorOr<NonnullRefPtr<WebContentClient>> create_web_content_client(BrowsingSession&, Web::PageId initial_page_id, Optional<Web::HTML::CrossProcessId> navigable_to_adopt = {}, Optional<Web::HTML::CrossProcessId> initial_document_state_id = {}, Vector<Web::HTML::RemoteNavigableDescriptor> remote_navigables = {}, Optional<Web::HTML::SessionHistoryEntryDescriptor> canonical_initial_history_entry = {}, Web::HTML::VisibilityState system_visibility_state = Web::HTML::VisibilityState::Hidden);

    ErrorOr<void> launch_services();
    void launch_spare_web_content_process();
    enum class CompositorLaunch {
        Now,
        WhenPlatformFeaturesAreCurrent,
    };
    CompositorLaunch prepare_platform_features();
    JsonArray platform_features_json(Optional<FeatureProcess>) const;
    void system_facts_arrived(SystemFacts const&);
    void reevaluate_platform_features();
    ErrorOr<void> launch_compositor_process();
    void bring_up_compositor_process();
#if defined(AK_OS_WINDOWS)
    bool is_window_of_compositor_process(u64 window_handle);
#endif
    void compositor_reported_gpu_device_identity(Optional<Gfx::GpuDeviceIdentity>);
    void handle_compositor_process_death();
    void recover_compositor_process();
    void relaunch_compositor_process(bool counts_as_crash);
    ErrorOr<void> launch_request_server();
    ErrorOr<void> launch_devtools_server();
    ErrorOr<void> launch_mcp_server();
    void ensure_notification_observer();
    Optional<ViewImplementation&> find_mapped_service_view(AppServiceConfig const&);
    Optional<ViewImplementation&> find_or_adopt_service_view(AppServiceConfig const&);
    struct AppServiceAuthorizationBinding {
        String service_id;
        u64 tab_id;
        Web::HTML::CrossProcessId document_id;
        String origin;
        String container;
        AppServiceAutomationCapability capability;
    };
    static Optional<AppServiceAuthorizationBinding> app_service_document_binding(ViewImplementation const&, StringView service_id, AppServiceAutomationCapability);
    void enqueue_app_service_document_command(AppServiceAuthorizationBinding const&, String name, JsonObject payload, Function<void(Web::WebDriver::Response)> on_complete);
    void app_service_read_markdown(StringView service_id, Optional<String> root_selector, bool main_content_only, bool include_links, bool include_images, size_t max_chars, Function<void(Optional<JsonValue>, Optional<String>)> on_complete);
    void app_service_list_tools(StringView service_id, bool include_declarative, Function<void(Optional<JsonValue>, Optional<String>)> on_complete);
    void app_service_call_tool(StringView service_id, String tool_name, JsonObject arguments, Function<void(Optional<JsonValue>, Optional<String>)> on_complete);
    void write_app_runtime_descriptor();
    void remove_app_runtime_descriptor();
    void fail_mcp_requests_for_view(u64 view_id, StringView message);
    void fail_all_mcp_requests(StringView message);
    bool did_complete_mcp_content_command(u64 command_id, Web::WebDriver::Response&);
    void enqueue_mcp_webdriver_command(u64 view_id, String name, JsonValue payload, Vector<String> arguments, Function<void(Web::WebDriver::Response)> on_complete, Vector<NonnullRefPtr<MCPUploadFile>> approved_files = {}, Optional<MCPUploadAuthorization> upload_authorization = {});
    void dispatch_next_mcp_content_command(u64 view_id);
    void wait_for_mcp_navigation(u64 view_id, MCP::OnToolCallComplete);
    void finish_mcp_navigation_wait(u64 wait_id, MCP::ToolCallResult);
    void finish_mcp_tree_wait(u64 wait_id, MCP::ToolCallResult);
    // Returns whether the combined rules changed.
    ErrorOr<bool> load_content_blocker_lists();
    void apply_content_blocker_settings();
    void rebuild_content_blocker_list_paths();
    ByteString content_blocker_list_path(StringView identifier) const;
    ErrorOr<void> save_content_blocker_list(ByteString const& path, ReadonlyBytes);
    enum class ContentBlockerListUpdateTrigger {
        Automatic,
        UserInitiated,
    };
    void start_content_blocker_list_update(ContentBlockerListUpdateTrigger, Optional<StringView> requested_identifier = {});
    void start_next_content_blocker_list_update();
    void did_receive_content_blocker_list_update_data(ReadonlyBytes);
    void stop_current_content_blocker_list_update_and_continue();
    void finish_current_content_blocker_list_update();
    ErrorOr<NonnullRawPtr<Core::GeolocationProvider>> ensure_geolocation_provider();
    void update_permission_defaults();
    void update_os_location_authorization();
    void schedule_permission_expiry();

    void initialize_page_options();
    void apply_user_agent_string(String);

    WebDriverBrowserConnection* webdriver_browser_connection();

    virtual Vector<DevTools::TabDescription> tab_list() const override;
    virtual Vector<DevTools::CSSProperty> css_property_list() const override;
    virtual void navigate_tab(DevTools::TabDescription const&, String const&) const override;
    virtual void reload_tab(DevTools::TabDescription const&, bool) const override;
    virtual void traverse_the_history_by_delta(DevTools::TabDescription const&, int) const override;
    virtual Vector<HTTP::Cookie::Cookie> cookies(DevTools::TabDescription const&) const override;
    virtual ErrorOr<void> set_cookie(DevTools::TabDescription const&, Optional<HTTP::Cookie::Cookie>, HTTP::Cookie::Cookie) const override;
    virtual void delete_cookies(DevTools::TabDescription const&, Vector<HTTP::Cookie::Cookie>) const override;
    virtual void listen_for_host_cookie_changes(DevTools::TabDescription const&, OnHostCookieChange) const override;
    virtual void stop_listening_for_host_cookie_changes(DevTools::TabDescription const&) const override;
    virtual void inspect_storage(DevTools::TabDescription const&, Web::StorageAPI::StorageEndpointType, OnStorageItemsReceived) const override;
    virtual ErrorOr<Optional<String>> set_storage_item(DevTools::TabDescription const&, Web::StorageAPI::StorageEndpointType, String const&, String const&, String const&) const override;
    virtual ErrorOr<Optional<String>> remove_storage_item(DevTools::TabDescription const&, Web::StorageAPI::StorageEndpointType, String const&, String const&) const override;
    virtual ErrorOr<void> clear_storage(DevTools::TabDescription const&, Web::StorageAPI::StorageEndpointType, String const&) const override;
    virtual u64 add_storage_change_listener(DevTools::TabDescription const&, OnStorageChange) const override;
    virtual void remove_storage_change_listener(DevTools::TabDescription const&, u64) const override;
    virtual void inspect_indexed_database_storage(DevTools::TabDescription const&, OnIndexedDBInspectionComplete) const override;
    virtual void inspect_indexed_database_objects(DevTools::TabDescription const&, String const&, Optional<JsonArray>, JsonObject, OnIndexedDBInspectionComplete) const override;
    virtual void delete_indexed_database(DevTools::TabDescription const&, String const&, String const&, OnIndexedDBInspectionComplete) const override;
    virtual void clear_indexed_database_object_store(DevTools::TabDescription const&, String const&, String const&, OnIndexedDBInspectionComplete) const override;
    virtual void delete_indexed_database_record(DevTools::TabDescription const&, String const&, String const&, OnIndexedDBInspectionComplete) const override;
    virtual u64 add_indexed_database_change_listener(DevTools::TabDescription const&, OnIndexedDatabaseChange) const override;
    virtual void remove_indexed_database_change_listener(DevTools::TabDescription const&, u64) const override;
    virtual void inspect_tab(DevTools::TabDescription const&, OnTabInspectionComplete) const override;
    virtual void inspect_accessibility_tree(DevTools::TabDescription const&, OnAccessibilityTreeInspectionComplete) const override;
    virtual void listen_for_dom_properties(DevTools::TabDescription const&, OnDOMNodePropertiesReceived) const override;
    virtual void stop_listening_for_dom_properties(DevTools::TabDescription const&) const override;
    virtual void inspect_dom_node(DevTools::TabDescription const&, DOMNodeProperties::Type, Web::UniqueNodeID, Optional<Web::CSS::PseudoElement>, JsonObject options = {}) const override;
    virtual void clear_inspected_dom_node(DevTools::TabDescription const&) const override;
    virtual void start_node_picker(DevTools::TabDescription const&, OnNodePickerEvent) const override;
    virtual void stop_node_picker(DevTools::TabDescription const&) const override;
    virtual void clear_node_picker(DevTools::TabDescription const&) const override;
    virtual void inspect_grid_layouts(DevTools::TabDescription const&, Web::UniqueNodeID, OnGridLayoutsReceived) const override;
    virtual void inspect_current_grid(DevTools::TabDescription const&, Web::UniqueNodeID, OnCurrentGridReceived) const override;
    virtual void inspect_current_flexbox(DevTools::TabDescription const&, Web::UniqueNodeID, bool, OnCurrentFlexboxReceived) const override;
    virtual void highlight_dom_node(DevTools::TabDescription const&, Web::UniqueNodeID, Optional<Web::CSS::PseudoElement>) const override;
    virtual void clear_highlighted_dom_node(DevTools::TabDescription const&) const override;
    virtual void highlight_flexbox(DevTools::TabDescription const&, Web::UniqueNodeID, JsonValue) const override;
    virtual void clear_flexbox_highlight(DevTools::TabDescription const&, Web::UniqueNodeID) const override;
    virtual void highlight_grid(DevTools::TabDescription const&, Web::UniqueNodeID, JsonValue) const override;
    virtual void clear_grid_highlight(DevTools::TabDescription const&, Web::UniqueNodeID) const override;
    virtual void listen_for_dom_mutations(DevTools::TabDescription const&, OnDOMMutationReceived) const override;
    virtual void stop_listening_for_dom_mutations(DevTools::TabDescription const&) const override;
    virtual void get_dom_node_inner_html(DevTools::TabDescription const&, Web::UniqueNodeID, OnDOMNodeHTMLReceived) const override;
    virtual void get_dom_node_outer_html(DevTools::TabDescription const&, Web::UniqueNodeID, OnDOMNodeHTMLReceived) const override;
    virtual void set_dom_node_outer_html(DevTools::TabDescription const&, Web::UniqueNodeID, String const&, OnDOMNodeEditComplete) const override;
    virtual void set_dom_node_text(DevTools::TabDescription const&, Web::UniqueNodeID, String const&, OnDOMNodeEditComplete) const override;
    virtual void set_dom_node_tag(DevTools::TabDescription const&, Web::UniqueNodeID, Utf16FlyString const&, OnDOMNodeEditComplete) const override;
    virtual void add_dom_node_attributes(DevTools::TabDescription const&, Web::UniqueNodeID, ReadonlySpan<Attribute>, OnDOMNodeEditComplete) const override;
    virtual void replace_dom_node_attribute(DevTools::TabDescription const&, Web::UniqueNodeID, Utf16FlyString const&, ReadonlySpan<Attribute>, OnDOMNodeEditComplete) const override;
    virtual void create_child_element(DevTools::TabDescription const&, Web::UniqueNodeID, OnDOMNodeEditComplete) const override;
    virtual void insert_dom_node_before(DevTools::TabDescription const&, Web::UniqueNodeID, Web::UniqueNodeID, Optional<Web::UniqueNodeID>, OnDOMNodeEditComplete) const override;
    virtual void clone_dom_node(DevTools::TabDescription const&, Web::UniqueNodeID, OnDOMNodeEditComplete) const override;
    virtual void remove_dom_node(DevTools::TabDescription const&, Web::UniqueNodeID, OnDOMNodeEditComplete) const override;
    virtual void retrieve_style_sheets(DevTools::TabDescription const&, OnStyleSheetsReceived) const override;
    virtual void retrieve_style_sheet_source(DevTools::TabDescription const&, Web::CSS::StyleSheetIdentifier const&) const override;
    virtual void listen_for_style_sheet_sources(DevTools::TabDescription const&, OnStyleSheetSourceReceived) const override;
    virtual void stop_listening_for_style_sheet_sources(DevTools::TabDescription const&) const override;
    virtual void retrieve_sources(DevTools::TabDescription const&, OnSourcesReceived) const override;
    virtual void retrieve_source(DevTools::TabDescription const&, Web::HTML::ScriptRegistryIdentifier, OnSourceReceived) const override;
    virtual void listen_for_sources(DevTools::TabDescription const&, OnSourceAvailable) const override;
    virtual void stop_listening_for_sources(DevTools::TabDescription const&) const override;
    virtual void attach_debugger(DevTools::TabDescription const&, OnDebuggerPaused, OnDebuggerResumed) const override;
    virtual void configure_debugger(DevTools::TabDescription const&, DebuggerConfiguration) const override;
    virtual void detach_debugger(DevTools::TabDescription const&) const override;
    virtual void interrupt_debugger(DevTools::TabDescription const&) const override;
    virtual void resume_debugger(DevTools::TabDescription const&, DebuggerResumeMode) const override;
    virtual void update_debugger_blackboxing(DevTools::TabDescription const&, Utf16String, Vector<DebuggerBlackboxRange>, DebuggerBlackboxingOperation) const override;
    virtual void set_debugger_breakpoint(DevTools::TabDescription const&, DebuggerBreakpointLocation, DebuggerBreakpointOptions, OnDebuggerBreakpointOperationComplete) const override;
    virtual void remove_debugger_breakpoint(DevTools::TabDescription const&, DebuggerBreakpointLocation, OnDebuggerBreakpointOperationComplete) const override;
    virtual void retrieve_debugger_environments(DevTools::TabDescription const&, u64 frame_id, OnDebuggerEnvironmentsReceived) const override;
    virtual void evaluate_javascript_in_debugger_frame(DevTools::TabDescription const&, u64 frame_id, String const&, OnDebuggerEvaluationComplete) const override;
    virtual void retrieve_debugger_object_properties(DevTools::TabDescription const&, u64 object_id, DebuggerObjectScope, OnDebuggerObjectPropertiesReceived) const override;
    virtual void retrieve_debugger_source_positions(DevTools::TabDescription const&, Web::HTML::ScriptRegistryIdentifier, OnDebuggerSourcePositionsReceived) const override;
    virtual void complete_console_input(DevTools::TabDescription const&, String const&, OnConsoleInputCompleted) const override;
    virtual void resolve_dom_node_url(DevTools::TabDescription const&, Optional<Web::UniqueNodeID>, String const&, OnResolvedURLReceived) const override;
    virtual void evaluate_javascript(DevTools::TabDescription const&, String const&, OnScriptEvaluationComplete) const override;
    virtual void listen_for_console_messages(DevTools::TabDescription const&, OnConsoleMessage) const override;
    virtual void stop_listening_for_console_messages(DevTools::TabDescription const&) const override;
    virtual void start_sending_console_output(DevTools::TabDescription const&, bool messages, bool errors) const override;
    virtual void listen_for_network_events(DevTools::TabDescription const&, OnNetworkRequestStarted, OnNetworkResponseHeadersReceived, OnNetworkResponseBodyReceived, OnNetworkRequestFinished) const override;
    virtual void stop_listening_for_network_events(DevTools::TabDescription const&) const override;
    virtual void listen_for_navigation_events(DevTools::TabDescription const&, OnNavigationStarted, OnNavigationFinished) const override;
    virtual void stop_listening_for_navigation_events(DevTools::TabDescription const&) const override;
    virtual void listen_for_inspect_element_requests(DevTools::TabDescription const&, OnInspectElementRequest) const override;
    virtual void stop_listening_for_inspect_element_requests(DevTools::TabDescription const&) const override;
    virtual void did_connect_devtools_client(DevTools::TabDescription const&) const override;
    virtual void did_disconnect_devtools_client(DevTools::TabDescription const&) const override;
    virtual void did_close_devtools_connection() override;

    // ^MCP::MCPDelegate
    virtual Vector<MCP::TabInfo> list_allowed_tabs() const override;
    virtual Optional<MCP::TabInfo> active_allowed_tab() const override;
    virtual Vector<MCP::ContainerInfo> list_containers() const override;
    virtual String active_profile_name() const override;
    virtual Optional<String> active_ephemeral_container_id() const override;
    virtual bool ephemeral_default_enabled() const override;
    virtual bool webmcp_only_mode() const override;
    virtual bool unkernel_desktop_control_enabled() const override { return m_unkernel_desktop_control_enabled; }
    virtual void control_unkernel_desktop(StringView, JsonObject const&, MCP::OnToolCallComplete) override;
    virtual void on_mcp_session_closed() override;
    virtual void create_container_tool(String name, Optional<String> color, Optional<String> id, MCP::OnToolCallComplete) override;
    virtual void open_tab(Optional<String> url, bool activate, bool wait_for_load, Optional<String> container_id, MCP::OnToolCallComplete) override;
    virtual void migrate_tab_container(u64 tab_id, String target_container_id, bool activate, bool wait_for_load, bool close_source_tab, bool create_if_missing, Optional<String> target_name, Optional<String> target_color, MCP::OnToolCallComplete) override;
    virtual void switch_tab(u64 tab_id, MCP::OnToolCallComplete) override;
    virtual void close_tab(u64 tab_id, MCP::OnToolCallComplete) override;
    virtual void navigate_tab(u64 tab_id, String url, bool wait_for_load, MCP::OnToolCallComplete) override;
    virtual void reload_tab(u64 tab_id, bool wait_for_load, MCP::OnToolCallComplete) override;
    virtual void go_back(u64 tab_id, MCP::OnToolCallComplete) override;
    virtual void go_forward(u64 tab_id, MCP::OnToolCallComplete) override;
    virtual void get_accessibility_tree(u64 tab_id, MCP::OnToolCallComplete) override;
    virtual void get_dom_tree(u64 tab_id, MCP::OnToolCallComplete) override;
    virtual void get_page_source(u64 tab_id, MCP::OnToolCallComplete) override;
    virtual void find_elements(u64 tab_id, String selector, String strategy, MCP::OnToolCallComplete) override;
    virtual void click_element(u64 tab_id, Optional<String> ref, Optional<String> selector, Optional<String> element_id, String strategy, Optional<i32> x, Optional<i32> y, String button, u32 click_count, Vector<String> modifiers, MCP::OnToolCallComplete) override;
    virtual void type_text(u64 tab_id, Optional<String> ref, Optional<String> selector, Optional<String> element_id, String text, bool clear_first, String strategy, bool use_keyboard, MCP::OnToolCallComplete) override;
    virtual void get_page_snapshot(u64 tab_id, size_t max_elements, bool include_text, Optional<String> root_selector, bool diff, MCP::OnToolCallComplete) override;
    virtual void get_page_markdown(u64 tab_id, Optional<String> root_selector, bool main_content_only, bool include_links, bool include_images, size_t max_chars, MCP::OnToolCallComplete) override;
    virtual void press_key(u64 tab_id, String key, Optional<String> ref, Optional<String> selector, Vector<String> modifiers, MCP::OnToolCallComplete) override;
    virtual void scroll_page(u64 tab_id, String direction, i32 amount, Optional<String> ref, Optional<String> selector, MCP::OnToolCallComplete) override;
    virtual void wheel(u64 tab_id, Optional<i32> x, Optional<i32> y, Optional<String> ref, Optional<String> selector, i32 delta_x, i32 delta_y, Vector<String> modifiers, u32 duration_ms, MCP::OnToolCallComplete) override;
    virtual void hover_element(u64 tab_id, Optional<String> ref, Optional<String> selector, Optional<i32> x, Optional<i32> y, MCP::OnToolCallComplete) override;
    virtual void drag(u64 tab_id, Optional<String> from_ref, Optional<String> from_selector, Optional<i32> from_x, Optional<i32> from_y, Optional<String> to_ref, Optional<String> to_selector, Optional<i32> to_x, Optional<i32> to_y, Optional<i32> delta_x, Optional<i32> delta_y, u32 steps, u32 duration_ms, Vector<String> modifiers, MCP::OnToolCallComplete) override;
    virtual void upload_file(u64 tab_id, Optional<String> ref, Optional<String> selector, Optional<String> element_id, Vector<String> file_paths, MCP::OnToolCallComplete) override;
    virtual void list_upload_files(MCP::OnToolCallComplete) override;
    virtual void select_option(u64 tab_id, Optional<String> ref, Optional<String> selector, Optional<String> value, Optional<String> label, Optional<size_t> index, MCP::OnToolCallComplete) override;
    virtual void wait_for(u64 tab_id, Optional<String> ref, Optional<String> selector, Optional<String> text, u32 timeout_ms, MCP::OnToolCallComplete) override;
    virtual void list_notifications(Optional<u64> tab_id, Optional<String> origin, size_t limit, bool clear, MCP::OnToolCallComplete) override;
    virtual void wait_for_notification(Optional<u64> tab_id, Optional<String> origin, Optional<String> title_contains, Optional<String> body_contains, Optional<String> event_type, u32 timeout_ms, MCP::OnToolCallComplete) override;
    virtual void get_console_logs(u64 tab_id, size_t limit, bool clear, MCP::OnToolCallComplete) override;
    virtual void get_network_requests(u64 tab_id, size_t limit, bool clear, bool only_errors, MCP::OnToolCallComplete) override;
    virtual void capture_network_response(u64 tab_id, Optional<u64> request_id, Optional<String> url_contains, Optional<String> method, Optional<String> label, bool only_2xx, MCP::OnToolCallComplete) override;
    virtual void add_network_rule(u64 tab_id, JsonObject rule_args, MCP::OnToolCallComplete) override;
    virtual void list_network_rules(u64 tab_id, MCP::OnToolCallComplete) override;
    virtual void clear_network_rules(u64 tab_id, Optional<String> rule_id, MCP::OnToolCallComplete) override;
    virtual void evaluate_javascript(u64 tab_id, String script, MCP::OnToolCallComplete) override;
    virtual void take_screenshot(u64 tab_id, bool redact_media, MCP::OnToolCallComplete) override;
    virtual void list_flows(MCP::OnToolCallComplete) override;
    virtual void get_flow(String flow_id, MCP::OnToolCallComplete) override;
    virtual void save_flow(JsonValue flow_json, MCP::OnToolCallComplete) override;
    virtual void delete_flow(String flow_id, MCP::OnToolCallComplete) override;
    virtual void run_flow(Optional<String> flow_id, Optional<JsonValue> inline_flow, Optional<u64> tab_id, JsonObject variables, bool open_new_tab, bool wait, bool close_tab_on_finish, MCP::OnToolCallComplete) override;
    void begin_flow_history_authority(FlowRunRecord&, ViewImplementation&, bool require_mcp_permission);
    void observe_flow_history_source(FlowRunRecord&, ViewImplementation const&, bool supported, bool screenshot = false);
    Optional<String> authorize_flow_record(FlowRunRecord const&) const;
    void invalidate_flow_history_for_view(u64);
    void seal_flow_history_for_view(u64);
    Vector<WeakPtr<FlowHistoryAuthority>> m_flow_history_authorities;
    String m_flow_history_generation;

    virtual void list_flow_runs(Optional<String> flow_id, size_t limit, MCP::OnToolCallComplete) override;
    virtual void get_flow_run(String run_id, MCP::OnToolCallComplete) override;
    virtual void cancel_flow_run(String run_id, MCP::OnToolCallComplete) override;
    virtual void list_extensions(MCP::OnToolCallComplete) override;
    virtual void install_unpacked_extension(String path, MCP::OnToolCallComplete) override;
    virtual void set_extension_enabled(String extension_id, bool enabled, MCP::OnToolCallComplete) override;
    virtual void reload_extension(String extension_id, MCP::OnToolCallComplete) override;
    virtual void remove_extension(String extension_id, MCP::OnToolCallComplete) override;
    virtual void inject_extension(String extension_id, Optional<u64> tab_id, MCP::OnToolCallComplete) override;
    virtual void list_page_tools(u64 tab_id, bool include_declarative, MCP::OnToolCallComplete) override;
    virtual void call_page_tool(u64 tab_id, String tool_name, JsonObject arguments, bool confirm_consequential, MCP::OnToolCallComplete) override;
    virtual void inspect_site_manifests(u64 tab_id, bool include_content, size_t max_bytes_per_manifest, MCP::OnToolCallComplete) override;
    virtual void skills_list(Optional<String> cursor, MCP::OnProtocolCallComplete) override;
    virtual void skills_get(String uri, MCP::OnProtocolCallComplete) override;
    virtual void resources_read(String uri, MCP::OnProtocolCallComplete) override;
    virtual void resources_directory_read(String uri, Optional<String> cursor, MCP::OnProtocolCallComplete) override;
    virtual void list_skills_tool(Optional<u64> tab_id, Optional<String> url, bool include_disabled, MCP::OnToolCallComplete) override;
    virtual void read_skill_tool(Optional<String> name, Optional<String> uri, Optional<String> file, MCP::OnToolCallComplete) override;
    virtual void save_skill_tool(JsonValue skill_json, MCP::OnToolCallComplete) override;
    virtual void delete_skill_tool(String name, MCP::OnToolCallComplete) override;
    virtual void list_credentials_tool(Optional<u64> tab_id, MCP::OnToolCallComplete) override;
    virtual void fill_credential_tool(u64 tab_id, String credential_id, String field, Optional<String> ref, Optional<String> selector, MCP::OnToolCallComplete) override;
    virtual void login_with_credential_tool(u64 tab_id, String credential_id, Optional<String> username_ref, Optional<String> username_selector, Optional<String> password_ref, Optional<String> password_selector, Optional<String> totp_ref, Optional<String> totp_selector, Optional<String> submit_ref, Optional<String> submit_selector, bool wait_for_navigation, MCP::OnToolCallComplete) override;
    virtual void capture_tab_artifact(u64 tab_id, String kind, Optional<String> label, Optional<String> root_selector, bool main_content_only, bool include_links, size_t max_chars, Optional<String> tool_name, JsonObject arguments, bool redact_media, MCP::OnToolCallComplete) override;
    virtual void list_tab_artifacts(Optional<String> source_container, MCP::OnToolCallComplete) override;
    virtual void clear_tab_artifacts(Optional<String> artifact_id, MCP::OnToolCallComplete) override;
    virtual void list_downloads(Optional<String> status, Optional<String> container_id, size_t limit, MCP::OnToolCallComplete) override;
    virtual void wait_for_download(Optional<u64> download_id, Optional<String> filename_contains, Optional<String> container_id, Optional<i64> since_ms, u32 timeout_ms, MCP::OnToolCallComplete) override;
    virtual void capture_download_artifact(u64 download_id, Optional<String> label, MCP::OnToolCallComplete) override;
    virtual void manage_download(u64 download_id, String action, MCP::OnToolCallComplete) override;
    virtual MCP::ArtifactReadResult read_tab_artifact(StringView artifact_id) override;
    virtual MCP::ArtifactPublishResult publish_tab_artifact(String kind, String label, String mime_type, ByteBuffer bytes, bool sensitive_source, String sandbox_runtime, Optional<JsonObject> sandbox_lineage) override;
    virtual void open_artifact_preview(String artifact_id, bool activate, bool wait_for_load, MCP::OnToolCallComplete) override;
    virtual void on_mcp_tool_audit(StringView tool_name, Optional<u64> tab_id, bool is_error, StringView summary) override;

    static Application* s_the;

    Optional<Profile> m_profile;
    LocalFileGrantPolicy m_local_file_grant_policy;
    OwnPtr<Settings> m_settings;
    OwnPtr<BrowserProcess> m_browser_process;
    bool m_should_exit_after_profile_coordination { false };
    bool m_browser_is_unresponsive { false };
    OwnPtr<ApplicationSettingsObserver> m_settings_observer;
    OwnPtr<ApplicationPermissionManagerObserver> m_permission_manager_observer;
    RefPtr<Core::Timer> m_permission_expiry_timer;

    MediaSessionCoordinator m_media_session_coordinator;

    Main::Arguments m_arguments;
    OwnPtr<Core::StatsLog> m_stats_log;
    BrowserOptions m_browser_options;
    Optional<Core::Process> m_cpu_profiler_process;
    OwnPtr<Core::File> m_cpu_profiler_control_socket;
    bool m_cpu_profiler_claimed { false };
    Vector<int> m_cpu_profiler_signal_handlers;
    Vector<int> m_session_signal_handlers;
    bool m_persists_sessions { false };
    RequestServerOptions m_request_server_options;
    WebContentOptions m_web_content_options;
    RefPtr<FontService> m_font_service;
    OwnPtr<FontServiceHost> m_font_service_host;
    JsonValue m_site_compatibility_data;
    Optional<Core::AnonymousBuffer> m_content_blocker_list_buffer;
    Optional<Core::AnonymousBuffer> m_private_content_blocker_list_buffer;
    RefPtr<Core::Timer> m_content_blocker_list_update_timer;
    ByteString m_instance_data_directory;
#if defined(LADYBIRD_HAS_UPDATE_CHECK)
    OwnPtr<UpdateChecker> m_update_checker;
#endif
    struct PendingContentBlockerListUpdate {
        String identifier;
        String name;
        URL::URL url;
        ByteString path;
        ContentBlockerListUpdateTrigger trigger;
        u8 redirect_count { 0 };
    };
    Vector<ByteString> m_explicit_content_blocker_list_paths;
    ByteString m_content_blocker_lists_directory;
    Vector<PendingContentBlockerListUpdate> m_pending_content_blocker_list_updates;
    Optional<PendingContentBlockerListUpdate> m_active_content_blocker_list_update;
    ByteBuffer m_content_blocker_list_update_payload;
    bool m_content_blocker_list_update_response_ok { false };
    RefPtr<Requests::Request> m_content_blocker_list_update_request;
    bool m_content_blocker_list_update_cancelled { false };
    bool m_content_blocker_list_update_had_success { false };

    RefPtr<WebDriverBrowserConnection> m_webdriver_browser_connection;
    bool m_webdriver_browser_connection_failed { false };
    WebDriverSessionConfig m_webdriver_session_config;

    OwnPtr<RequestServerManager> m_request_server_manager;
    OwnPtr<ImageDecoderManager> m_image_decoder_manager;
    RefPtr<CompositorClient> m_compositor_client;
    u64 m_compositor_generation { 0 };
    RefPtr<CompositorPresentationClient> m_compositor_presentation_client;
    u64 m_compositor_presentation_id { 0 };
    // IDs are never reused, so one from before a Compositor restart names no layer of the new process.
    u64 m_next_remote_layer_id { 1 };
    bool m_reported_compositor_gpu_presentation_unavailable { false };
    // The last identity a Compositor reported, which outlives that Compositor until its replacement reports.
    Optional<Optional<Gfx::GpuDeviceIdentity>> m_compositor_gpu_device_identity;
    Vector<CompositorGpuDeviceIdentityCallback> m_callbacks_awaiting_compositor_gpu_device_identity;
    size_t m_compositor_restart_count { 0 };
    // Set when the Browser ends a Compositor to relaunch it with other features, which does not count as a crash.
    bool m_compositor_relaunch_is_planned { false };
    ByteString m_compositor_launched_features;
    bool m_compositor_gpu_painting_enabled { true };

    FeatureOverrides m_feature_overrides;
    HashMap<PlatformFeatures::Feature, String> m_feature_runtime_failures;
    // The facts the decisions were made from, which are the cached ones until the probe reports.
    SystemFacts m_system_facts;
    Optional<PlatformFeatureDecisions> m_platform_feature_decisions;
    OwnPtr<SystemProbeClient> m_system_probe;
    Vector<Function<void()>> m_callbacks_awaiting_current_platform_features;

    enum class CompositorRecoveryState {
        Idle,
        Queued,
        Recovering,
    };
    CompositorRecoveryState m_compositor_recovery_state { CompositorRecoveryState::Idle };

    RefPtr<WebContentClient> m_spare_web_content_process;
    // Every WebContent client, from its launch until its process exits. A page keeps no hold on its client.
    HashTable<NonnullRefPtr<WebContentClient>> m_web_content_clients;
    bool m_has_queued_task_to_launch_spare_web_content_process { false };
    u64 m_next_page_or_compositor_context_id { 1 };
    u64 m_next_cross_process_id_namespace { 1 };
    Web::HTML::CrossProcessIdAllocator m_ui_process_cross_process_id_allocator;

    String ensure_mcp_ephemeral_container_id() const;
    bool destroy_ephemeral_container(StringView container_id);
    void destroy_all_ephemeral_containers();
    void cleanup_unused_ephemeral_containers(Optional<u64> ignore_view_id = {});

    OwnPtr<DownloadStore> m_download_store;
    OwnPtr<ContainerStore> m_container_store;
    RefPtr<BrowsingSession> m_default_session;
    WeakPtr<BrowsingSession> m_private_session;
    HashMap<String, NonnullRefPtr<BrowsingSession>> m_container_sessions;
    mutable Optional<String> m_mcp_ephemeral_container_id;
    HashMap<int, WeakPtr<BrowsingSession>> m_request_server_client_sessions;

    // The RequestServer clients of the UI process itself, which may use the cookies of any site.
    HashTable<int> m_unrestricted_request_server_clients;

    // Whether a RequestServer client may use cookies in the given context for a request for url.
    bool request_server_client_may_use_cookies_in(int client_id, URL::URL const&, Optional<HTTP::Cookie::PartitionContext> const&) const;

    OwnPtr<Core::GeolocationProvider> m_geolocation_provider;
    OwnPtr<SpellChecker> m_spell_checker;
    OwnPtr<Translator> m_translator;
    OwnPtr<MicrophoneAuthorizer> m_microphone_authorizer;
    OwnPtr<DefaultBrowser> m_default_browser;
    OwnPtr<Core::TimeZoneWatcher> m_time_zone_watcher;

    Core::EventLoop* m_event_loop { nullptr };
#if defined(AK_OS_WINDOWS)
    OwnPtr<IPC::HandleBrokerServer> m_handle_broker_server;
#endif
    OwnPtr<ProcessManager> m_process_manager;
    OwnPtr<TabDiscarder> m_tab_discarder;

    Web::CSS::PreferredColorScheme m_color_scheme { Web::CSS::PreferredColorScheme::Auto };
    Web::CSS::PreferredContrast m_contrast { Web::CSS::PreferredContrast::Auto };
    Web::CSS::PreferredMotion m_motion { Web::CSS::PreferredMotion::Auto };
    String m_user_agent_string;
    Web::NavigatorCompatibilityMode m_navigator_compatibility_mode { Web::default_navigator_compatibility_mode };
    bool m_scripting_enabled { true };
    bool m_blocks_pop_ups { true };
    bool m_shows_line_box_borders { false };
    bool m_shows_caret_hit_test_debug_overlay { false };
    bool m_shows_compositor_layers { false };

    Web::Clipboard::SystemClipboardItem m_clipboard;

    FileDownloader m_file_downloader;

#if defined(AK_OS_MACOS)
    OwnPtr<IPC::MachBootstrapListener> m_mach_port_server;
    IPC::TransportBootstrapMachServer m_transport_bootstrap_server;
    Function<void(NonnullOwnPtr<IPC::Transport>)> m_on_browser_process_transport;
#endif

    OwnPtr<DevTools::DevToolsServer> m_devtools;
    OwnPtr<DevTools::FirefoxClient> m_devtools_client;

    OwnPtr<MCP::MCPServer> m_mcp;
    Optional<String> m_mcp_token;
    bool m_mcp_paused { false };
    bool m_mcp_egress_tainted { false };
    HashTable<String> m_mcp_egress_source_origins;
    HashTable<String> m_mcp_egress_allowed_origins;
    Vector<MCPAuditEntry> m_mcp_audit_entries;
    MCPAuditStats m_mcp_audit_stats;
    Vector<MCPAuditObserver*> m_mcp_audit_observers;
    OwnPtr<FlowStore> m_flow_store;
    OwnPtr<FlowRunner> m_flow_runner;
    OwnPtr<FlowStore> m_app_flow_store;
    OwnPtr<FlowRunner> m_app_flow_runner;
    OwnPtr<ExtensionStore> m_extension_store;
    OwnPtr<ExtensionManager> m_extension_manager;
    OwnPtr<SkillStore> m_skill_store;
    OwnPtr<VaultStore> m_vault_store;
    HashTable<u64> m_mcp_secret_tainted_views;
    Vector<String> m_mcp_active_secrets;
    u64 m_next_mcp_command_id { 0x8000'0000'0000'0001ULL };
    u64 m_next_mcp_wait_id { 1 };

    Optional<JsonObject> m_agent_tool_context;
    struct PendingMCPContentCommand {
        String name;
        JsonValue payload;
        Vector<String> arguments;
        bool require_mcp_permission { true };
        Function<void(Web::WebDriver::Response)> on_complete;
        Vector<NonnullRefPtr<MCPUploadFile>> approved_files;
        Optional<String> app_service_id;
        Optional<Web::HTML::CrossProcessId> expected_document_id;
        Optional<String> expected_origin;
        Optional<String> expected_container;
        Optional<AppServiceAutomationCapability> app_service_capability;
        Optional<MCPUploadAuthorization> upload_authorization;
        Optional<JsonObject> agent_context;
    };
    struct MCPViewQueue {
        AK_ALLOC_WITH_KMALLOC;
        Vector<PendingMCPContentCommand> queued;
        Optional<u64> in_flight_command_id;
        bool in_flight_requires_mcp_permission { true };
        Function<void(Web::WebDriver::Response)> in_flight_callback;
        RefPtr<Core::Timer> in_flight_timer;
    };
    struct PendingMCPNavigationWait {
        AK_ALLOC_WITH_KMALLOC;
        u64 view_id { 0 };
        u64 listener_id { 0 };
        bool require_mcp_permission { true };
        RefPtr<Core::Timer> timer;
        MCP::OnToolCallComplete on_complete;
        Function<void(ErrorOr<void>)> on_automation_complete;
    };
    struct PendingMCPTreeWait {
        AK_ALLOC_WITH_KMALLOC;
        u64 view_id { 0 };
        bool is_accessibility { false };
        RefPtr<Core::Timer> timer;
        MCP::OnToolCallComplete on_complete;
    };
    struct PendingMCPConditionWait {
        AK_ALLOC_WITH_KMALLOC;
        u64 view_id { 0 };
        Optional<String> ref;
        Optional<String> selector;
        Optional<String> text;
        MonotonicTime deadline;
        RefPtr<Core::Timer> timer;
        MCP::OnToolCallComplete on_complete;
    };
    struct MCPConsoleEntry {
        i64 timestamp_ms { 0 };
        String kind;
        String level;
        String text;
        Optional<String> location;
    };
    struct MCPNetworkEntry {
        u64 request_id { 0 };
        u64 transport_epoch { 0 };
        String url;
        String method;
        Optional<String> initiator_type;
        Optional<URL::Origin> initiator_origin;
        Optional<URL::Origin> source_origin;
        Optional<Web::HTML::CrossProcessId> top_level_document_id;
        bool response_body_source_allowed { false };
        bool response_body_is_final_exposed { false };
        Optional<u32> status_code;
        Optional<String> reason_phrase;
        Optional<String> content_type;
        u64 body_size { 0 };
        ByteBuffer response_body;
        bool body_truncated { false };
        Optional<String> error;
        i64 started_at_ms { 0 };
        Optional<i64> finished_at_ms;
        bool finished { false };
    };
    struct MCPSnapshotBaseline {
        String url;
        String title;
        String root_selector;
        String text_excerpt;
        Vector<JsonObject> elements;
    };
    HashMap<u64, MCPSnapshotBaseline> m_mcp_snapshot_baselines;
    struct MCPNotificationEntry {
        i64 timestamp_ms { 0 };
        u64 notification_id { 0 };
        Optional<u64> tab_id;
        String event_type;
        String origin;
        String title;
        String body;
        String tag;
        bool by_user { false };
        bool os_delivered { true };
    };
    friend struct MCPDownloadObserver;
    friend class MCPPreviewHttpConnection;

    struct PendingMCPNotificationWait {
        AK_ALLOC_WITH_KMALLOC;
        Optional<u64> tab_id;
        Optional<String> origin;
        Optional<String> title_contains;
        Optional<String> body_contains;
        Optional<String> event_type;
        RefPtr<Core::Timer> timer;
        MCP::OnToolCallComplete on_complete;
    };
    struct PendingMCPDownloadWait {
        AK_ALLOC_WITH_KMALLOC;
        Optional<u64> download_id;
        Optional<String> filename_contains;
        Optional<String> container_id;
        Optional<i64> since_ms;
        bool enforce_mcp_policy { true };
        RefPtr<Core::Timer> timer;
        MCP::OnToolCallComplete on_complete;
    };

    void poll_mcp_condition_wait(u64 wait_id);
    void finish_mcp_condition_wait(u64 wait_id, MCP::ToolCallResult);
    void handle_browser_notification_event(MCPNotificationEntry);
    void finish_mcp_notification_wait(u64 wait_id, MCP::ToolCallResult);
    void ensure_mcp_download_observer();
    void finish_mcp_download_wait(u64 wait_id, MCP::ToolCallResult);
    void handle_mcp_download_event(FileDownloader::Download const&);
    void handle_mcp_download_removed(u64 download_id, IsPrivate);
    Optional<StringView> check_mcp_download_container_allowed(StringView container_id, bool require_mutation) const;
    Optional<String> check_mcp_download_allowed(FileDownloader::Download const&, bool require_mutation) const;
    bool is_container_mcp_secret_tainted(StringView container_id) const;
    static JsonObject mcp_notification_entry_to_json(MCPNotificationEntry const&);
    void cancel_mcp_approvals_for_view(u64 view_id, Optional<Web::HTML::CrossProcessId> active_document_id = {});
    void cancel_all_mcp_approvals();
    void request_mcp_approval_on_view(Optional<ViewImplementation&>, Optional<u64> tab_id, String action_kind, String summary, String details, Function<void(bool approved)> callback, Optional<Web::HTML::CrossProcessId> document_id = {}, bool browser_scope = false);

    struct PendingMCPApproval;
    Vector<WeakPtr<PendingMCPApproval>> m_pending_mcp_approvals;
    String m_mcp_approval_generation;
    OwnPtr<HumanApprovalSession> m_human_approval_session;

    HashMap<u64, OwnPtr<MCPViewQueue>> m_mcp_content_queues;
    HashMap<u64, String> m_webmcp_invocation_tokens;
    HashMap<u64, String> m_webmcp_invocation_api_names;
    HashMap<u64, u64> m_mcp_command_to_view;
    HashMap<u64, OwnPtr<PendingMCPNavigationWait>> m_mcp_nav_waits;
    HashMap<u64, OwnPtr<PendingMCPTreeWait>> m_mcp_tree_waits;
    HashMap<u64, OwnPtr<PendingMCPConditionWait>> m_mcp_condition_waits;
    HashMap<u64, Vector<MCPConsoleEntry>> m_mcp_console_logs;
    HashMap<u64, Vector<MCPNetworkEntry>> m_mcp_network_requests;
    Vector<MCPNotificationEntry> m_mcp_notifications;
    HashMap<u64, OwnPtr<PendingMCPNotificationWait>> m_mcp_notification_waits;
    HashTable<u64> m_mcp_suppressed_notification_ids;
    HashMap<u64, OwnPtr<PendingMCPDownloadWait>> m_mcp_download_waits;
    OwnPtr<MCPDownloadObserver> m_mcp_download_observer;
    struct MCPDownloadSSENotifyState {
        FileDownloader::DownloadStatus status { FileDownloader::DownloadStatus::InProgress };
        MonotonicTime last_sent;
    };
    HashMap<u64, MCPDownloadSSENotifyState> m_mcp_download_sse_last_notified;

    mutable HashMap<u64, u64> m_navigation_listener_ids;

    void sync_network_intercept_rules_to_request_servers();
    void clear_mcp_network_intercept_rules();
    void clear_mcp_network_intercept_rules_for_view(u64 view_id);
    Vector<JsonObject> m_mcp_network_intercept_rules;
    u64 m_next_mcp_network_rule_id { 1 };

    struct MCPTabArtifact {
        String id;
        String label;
        u64 source_tab_id { 0 };
        String source_url;
        String source_origin;
        String source_container;
        String kind;
        String mime_type;
        String text_payload;
        Optional<JsonValue> json_payload {};
        Optional<ByteBuffer> binary_payload {};
        size_t byte_length { 0 };
        String sha256;
        String preview;
        i64 created_at_ms { 0 };
        bool is_binary { false };
        bool granted_to_app_mode { false };
        String granted_app_origin;
        bool tainted { false };
        bool sensitive_source { false };
        bool enforce_source_container_policy { false };
        String sandbox_runtime {};
        Optional<JsonObject> sandbox_lineage {};
    };
    bool is_mcp_artifact_quarantined(MCPTabArtifact const&) const;
    Optional<StringView> check_mcp_artifact_source_container_allowed(MCPTabArtifact const&) const;
    void call_page_tool_impl(u64 tab_id, String tool_name, JsonObject arguments, MCP::OnToolCallComplete, RefPtr<FlowHistoryAuthority> = {});
    String const& webmcp_shim_token() const;
    String build_mcp_webmcp_shim_js() const;
    Vector<MCPTabArtifact> m_mcp_tab_artifacts;
    u64 m_next_mcp_artifact_id { 1 };
    mutable String m_webmcp_shim_token;

    struct ArtifactPreviewEntry {
        String artifact_id;
        i64 created_at_ms { 0 };
    };
    ErrorOr<u16> ensure_mcp_artifact_preview_server();
    void stop_mcp_artifact_preview_server();
    void handle_mcp_artifact_preview_client();
    RefPtr<Core::TCPServer> m_mcp_preview_server;
    Optional<u16> m_mcp_preview_port;
    HashMap<String, ArtifactPreviewEntry> m_mcp_preview_tokens;

    struct HeadlessSessionState;
    HeadlessWebView& register_headless_mcp_view(NonnullOwnPtr<HeadlessWebView>, MCPAccessMode, bool activate, bool exit_on_last_close);
    OwnPtr<HeadlessSessionState> m_headless_state;
    struct ServiceInFlightRequest {
        URL::URL url;
        String method;
        Optional<String> initiator_type {};
        Optional<u32> status_code {};
    };

    FlowStore& app_flow_store();
    FlowRunner& app_flow_runner();

    OwnPtr<AppModeServer> m_app_mode_server;
    bool m_is_bundled_unkernel_desktop { false };
    bool m_unkernel_desktop_control_enabled { false };
    HashMap<String, pid_t> m_app_account_processes;
    Optional<MonotonicTime> m_last_app_account_launch;
    HashMap<String, u64> m_app_service_tabs;
    HashMap<u64, HashMap<u64, ServiceInFlightRequest>> m_app_service_inflight_requests;
    Optional<ByteString> m_app_runtime_descriptor_path;
    i64 m_app_runtime_started_at_ms { 0 };
};

}

#define WEB_VIEW_APPLICATION(ApplicationType)                                                                                                \
public:                                                                                                                                      \
    template<typename... ApplicationArguments>                                                                                               \
    static ErrorOr<NonnullOwnPtr<ApplicationType>> create(Main::Arguments const& arguments, ApplicationArguments&&... application_arguments) \
    {                                                                                                                                        \
        auto app = adopt_own(*new ApplicationType { forward<ApplicationArguments>(application_arguments)... });                              \
        TRY(app->initialize(arguments));                                                                                                     \
        return app;                                                                                                                          \
    }                                                                                                                                        \
                                                                                                                                             \
    static ApplicationType& the()                                                                                                            \
    {                                                                                                                                        \
        return static_cast<ApplicationType&>(WebView::Application::the());                                                                   \
    }                                                                                                                                        \
                                                                                                                                             \
private:
