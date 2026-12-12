/*
 * Copyright (c) 2026-present, BareUI & Ladybird Contributors.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <AK/LexicalPath.h>
#include <AK/Utf16String.h>
#include <Hub/ConnectionFromUI.h>
#include <LibCore/StandardPaths.h>
#include <LibFileSystem/FileSystem.h>
#include <LibGfx/Bitmap.h>
#include <LibGfx/SystemTheme.h>
#include <LibIPC/TransportHandle.h>
#include <LibWebCommon/Clipboard/SystemClipboard.h>
#include <LibWebCommon/HTML/ColorPickerUpdateState.h>
#include <LibWebCommon/HTML/MuteState.h>
#include <LibWebCommon/HTML/SelectItem.h>
#include <LibWebCommon/HTML/SelectedFile.h>
#include <LibWebCommon/HTML/VisibilityState.h>
#include <LibWebCommon/NotificationsAPI/NotificationData.h>
#include <LibWebCommon/Permissions/Permissions.h>
#include <LibWebView/ContainerStore.h>
#include <LibWebView/ContentBlocking.h>
#include <LibWebView/ContextMenuRequest.h>
#include <LibWebView/Settings.h>
#include <LibWebView/TabIndicators.h>
#include <LibWebView/URL.h>
#include <LibWebView/Utilities.h>
#include <UI/BareUI/Bridge.h>

#ifdef AK_OS_WINDOWS
#    include <AK/Windows.h>
#    include <commdlg.h>
#    include <cwchar>
#endif

#include <atomic>
#include <cmath>
#include <condition_variable>
#include <mutex>
#include <thread>
#include <vector>

namespace Ladybird {

static u8 cursor_to_code(Gfx::Cursor const& cursor)
{
    return cursor.visit(
        [](Gfx::StandardCursor standard) -> u8 {
            switch (standard) {
            case Gfx::StandardCursor::Hand:
                return BAREUI_CURSOR_POINTER;
            case Gfx::StandardCursor::IBeam:
                return BAREUI_CURSOR_TEXT;
            case Gfx::StandardCursor::Wait:
                return BAREUI_CURSOR_WAIT;
            case Gfx::StandardCursor::Crosshair:
                return BAREUI_CURSOR_CROSSHAIR;
            case Gfx::StandardCursor::Disallowed:
                return BAREUI_CURSOR_NOT_ALLOWED;
            default:
                return BAREUI_CURSOR_DEFAULT;
            }
        },
        [](Gfx::ImageCursor const&) -> u8 { return BAREUI_CURSOR_DEFAULT; });
}

static Web::UIEvents::KeyCode map_bridge_key_code(u32 key_code, Web::UIEvents::KeyModifier& out_modifiers)
{
    out_modifiers = Web::UIEvents::KeyModifier::Mod_None;
    switch (key_code) {
    case BAREUI_KEY_ENTER:
        return Web::UIEvents::KeyCode::Key_Return;
    case BAREUI_KEY_BACKSPACE:
        return Web::UIEvents::KeyCode::Key_Backspace;
    case BAREUI_KEY_DELETE:
        return Web::UIEvents::KeyCode::Key_Delete;
    case BAREUI_KEY_TAB:
        return Web::UIEvents::KeyCode::Key_Tab;
    case BAREUI_KEY_ESCAPE:
        return Web::UIEvents::KeyCode::Key_Escape;
    case BAREUI_KEY_HOME:
        return Web::UIEvents::KeyCode::Key_Home;
    case BAREUI_KEY_END:
        return Web::UIEvents::KeyCode::Key_End;
    case BAREUI_KEY_PAGE_UP:
        return Web::UIEvents::KeyCode::Key_PageUp;
    case BAREUI_KEY_PAGE_DOWN:
        return Web::UIEvents::KeyCode::Key_PageDown;
    case BAREUI_KEY_LEFT:
        return Web::UIEvents::KeyCode::Key_Left;
    case BAREUI_KEY_RIGHT:
        return Web::UIEvents::KeyCode::Key_Right;
    case BAREUI_KEY_UP:
        return Web::UIEvents::KeyCode::Key_Up;
    case BAREUI_KEY_DOWN:
        return Web::UIEvents::KeyCode::Key_Down;
    case BAREUI_KEY_SPACE:
        return Web::UIEvents::KeyCode::Key_Space;
    case BAREUI_KEY_WORD_LEFT:
        out_modifiers = Web::UIEvents::KeyModifier::Mod_Ctrl;
        return Web::UIEvents::KeyCode::Key_Left;
    case BAREUI_KEY_WORD_RIGHT:
        out_modifiers = Web::UIEvents::KeyModifier::Mod_Ctrl;
        return Web::UIEvents::KeyCode::Key_Right;
    default:
        return Web::UIEvents::KeyCode::Key_Invalid;
    }
}

static Web::UIEvents::MouseButton map_mouse_button(u8 button)
{
    switch (button) {
    case BAREUI_MOUSE_PRIMARY:
        return Web::UIEvents::MouseButton::Primary;
    case BAREUI_MOUSE_SECONDARY:
        return Web::UIEvents::MouseButton::Secondary;
    case BAREUI_MOUSE_MIDDLE:
        return Web::UIEvents::MouseButton::Middle;
    default:
        return Web::UIEvents::MouseButton::None;
    }
}

BareUIHubConnection::BareUIHubConnection(NonnullOwnPtr<IPC::Transport> transport, BareUIAppHandle* ui)
    : IPC::ConnectionToServer<HubClientEndpoint, HubServerEndpoint>(*this, move(transport))
    , m_ui(ui)
    , m_live_handle(std::make_shared<LiveHandle>())
{
    {
        std::lock_guard lock(m_live_handle->mutex);
        m_live_handle->conn = this;
    }
    auto theme_path = LexicalPath::join(WebView::s_ladybird_resource_root, "themes"sv, "Default.ini"sv);
    if (auto loaded = Gfx::load_system_theme(theme_path.string()); !loaded.is_error())
        m_theme = loaded.release_value();
}

BareUIHubConnection::~BareUIHubConnection()
{
    if (m_live_handle) {
        std::lock_guard lock(m_live_handle->mutex);
        m_live_handle->conn = nullptr;
        m_live_handle->loop = nullptr;
    }
}

void BareUIHubConnection::did_initialize()
{
    m_did_initialize = true;
}

void BareUIHubConnection::attach_hub_event_loop(Core::EventLoop* event_loop)
{
    m_hub_event_loop = event_loop;
    if (m_live_handle) {
        std::lock_guard lock(m_live_handle->mutex);
        m_live_handle->loop = event_loop;
        if (!event_loop)
            m_live_handle->conn = nullptr;
    }
}

void BareUIHubConnection::quit_event_loop()
{
    if (m_hub_event_loop)
        m_hub_event_loop->quit(0);
}

void BareUIHubConnection::die()
{
    bareui_ladybird_push_quit(m_ui);
    if (m_did_initialize)
        quit_event_loop();
}

BareUIHubConnection::ViewSlot& BareUIHubConnection::ensure_view(u64 view_id)
{
    if (auto it = m_views.find(view_id); it != m_views.end())
        return *it->value;
    auto slot = make<ViewSlot>();
    auto& ref = *slot;
    m_views.set(view_id, move(slot));
    return ref;
}

void BareUIHubConnection::push_meta(u64 view_id, ViewSlot const& slot)
{
    bareui_ladybird_push_tab_meta(
        m_ui,
        view_id,
        slot.title.characters(),
        slot.url.characters(),
        slot.is_loading,
        slot.can_go_back,
        slot.can_go_forward);
}

void BareUIHubConnection::push_background_color_if_changed(u64 view_id, ViewSlot& slot, Gfx::Color color)
{
    u32 argb = (static_cast<u32>(color.alpha()) << 24)
        | (static_cast<u32>(color.red()) << 16)
        | (static_cast<u32>(color.green()) << 8)
        | static_cast<u32>(color.blue());
    if (slot.last_bg_argb.has_value() && *slot.last_bg_argb == argb)
        return;
    slot.last_bg_argb = argb;
    bareui_ladybird_push_tab_background_color(m_ui, view_id, argb);
}

void BareUIHubConnection::push_crash_state(u64 view_id, ViewSlot& slot, bool crashed, ByteString const& reason)
{
    if (crashed) {
        slot.pending_js_dialog.clear();
        if (m_pending_context_menu.has_value() && m_pending_context_menu->view_id == view_id)
            m_pending_context_menu.clear();
    }
    slot.crash_overlay_active = crashed;
    bareui_ladybird_push_tab_crashed(m_ui, view_id, crashed, reason.characters());
}

Hub::NewViewRequest BareUIHubConnection::default_view_request() const
{
    return {
        .is_private = WebView::IsPrivate::No,
        .container_id = {},
        .device_pixel_ratio = 1.0,
        .maximum_frames_per_second = 60.0,
        .display_id = {},
        .screen_shows_high_dynamic_range = false,
        .system_theme = m_theme,
        .screen_rects = {},
        .owner_view_id = {},
        .websites_prefer_dark = true,
        .is_tab = true,
    };
}

void BareUIHubConnection::set_active_view_internal(u64 view_id)
{
    if (m_active_view_id.has_value() && *m_active_view_id != view_id && m_views.contains(*m_active_view_id)) {
        auto prev_id = *m_active_view_id;
        async_view_set_has_system_focus(prev_id, false);
        async_view_set_current_tab_of_window(prev_id, false);
        async_view_set_system_visibility_state(prev_id, Web::HTML::VisibilityState::Hidden);
    }
    m_active_view_id = view_id;
    async_view_set_hosts_remote_layer(view_id, false);
    async_view_set_presents_from_cpu_memory(view_id, true);
    async_view_set_system_visibility_state(view_id, Web::HTML::VisibilityState::Visible);
    async_view_set_current_tab_of_window(view_id, true);
    async_view_set_has_system_focus(view_id, true);
    async_active_view_changed(view_id);
}

template<typename ContainerList>
static void push_containers_vec(BareUIAppHandle* ui, ContainerList const& list)
{
    struct OwnedContainer {
        ByteString id;
        ByteString name;
        ByteString color;
    };
    Vector<OwnedContainer> owned;
    owned.ensure_capacity(list.size());
    for (auto const& c : list) {
        owned.unchecked_append({
            .id = c.id.to_byte_string(),
            .name = c.name.to_byte_string(),
            .color = c.color.to_byte_string(),
        });
    }
    Vector<BareUIContainerInfo> ffi;
    ffi.ensure_capacity(owned.size());
    for (auto const& c : owned) {
        ffi.unchecked_append({
            .id = c.id.characters(),
            .name = c.name.characters(),
            .color = c.color.characters(),
        });
    }
    bareui_ladybird_push_containers(ui, ffi.data(), ffi.size());
}

void BareUIHubConnection::push_containers_list(Vector<Hub::TabContainerInfo> const& containers)
{
    push_containers_vec(m_ui, containers);
}

u64 BareUIHubConnection::open_tab_internal(URL::URL const& url, Web::HTML::ActivateTab activate_tab, Optional<u64> existing_view_id, String container_id)
{
    u64 view_id = existing_view_id.value_or(0);
    ByteString initial_title { "New Tab" };
    if (!existing_view_id.has_value()) {
        auto req = default_view_request();
        req.container_id = move(container_id);
#ifdef LADYBIRD_HUB_IN_OWN_PROCESS
        auto response = create_view(move(req));
        view_id = response.view_id();
        auto const& st = response.state();
        initial_title = st.title.to_byte_string();
#else
        auto& view = Hub::Application::the().create_view({
            .is_private = req.is_private,
            .container_id = move(req.container_id),
            .device_pixel_ratio = req.device_pixel_ratio,
            .maximum_frames_per_second = req.maximum_frames_per_second,
            .display_id = req.display_id,
            .screen_shows_high_dynamic_range = req.screen_shows_high_dynamic_range,
            .system_theme = move(req.system_theme),
            .screen_rects = move(req.screen_rects),
            .owner_view_id = req.owner_view_id,
            .websites_prefer_dark = req.websites_prefer_dark,
            .is_tab = req.is_tab,
        });
        view_id = view.view_id();
        initial_title = view.current_state().title.to_byte_string();
#endif
    }

    auto& slot = ensure_view(view_id);
    slot.title = initial_title;
    slot.url = url.serialize().to_byte_string();
    bool activate = activate_tab == Web::HTML::ActivateTab::Yes || !m_active_view_id.has_value();

    async_view_set_hosts_remote_layer(view_id, false);
    async_view_set_presents_from_cpu_memory(view_id, true);
    async_view_set_viewport(view_id, { 1000, 680 }, slot.scale);
    if (activate) {
        set_active_view_internal(view_id);
    } else {
        async_view_set_system_visibility_state(view_id, Web::HTML::VisibilityState::Hidden);
        async_view_set_current_tab_of_window(view_id, false);
    }
    async_view_load(view_id, url, Web::Bindings::NavigationHistoryBehavior::Auto);

    bareui_ladybird_push_tab_created(m_ui, view_id, slot.title.characters(), slot.url.characters(), activate);
    return view_id;
}

void BareUIHubConnection::ui_create_tab(ByteString url)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([url = move(url)](BareUIHubConnection& self) {
        auto target = WebView::sanitize_url(url.is_empty() ? "about:newtab"sv : url.view());
        self.open_tab_internal(target.value_or(WebView::sanitize_url("about:newtab"sv).value()), Web::HTML::ActivateTab::Yes);
    });
}

void BareUIHubConnection::ui_close_tab(u64 view_id)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id](BareUIHubConnection& self) {
        self.m_views.remove(view_id);
        self.async_destroy_view(view_id);
        bareui_ladybird_push_tab_closed(self.m_ui, view_id);
        if (self.m_views.is_empty()) {
            self.m_active_view_id = {};
            self.open_tab_internal(WebView::sanitize_url("about:newtab"sv).value(), Web::HTML::ActivateTab::Yes);
        } else if (self.m_active_view_id == view_id) {
            auto next_id = self.m_views.begin()->key;
            self.m_active_view_id = {};
            self.set_active_view_internal(next_id);
            bareui_ladybird_push_tab_active(self.m_ui, next_id);
        }
    });
}

void BareUIHubConnection::ui_select_tab(u64 view_id)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id](BareUIHubConnection& self) {
        if (!self.m_views.contains(view_id))
            return;
        self.set_active_view_internal(view_id);
        bareui_ladybird_push_tab_active(self.m_ui, view_id);
    });
}

void BareUIHubConnection::ui_load_url(u64 view_id, ByteString url)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, url = move(url)](BareUIHubConnection& self) {
#ifndef LADYBIRD_HUB_IN_OWN_PROCESS
        auto target = WebView::sanitize_url(url.view(), WebView::Application::settings().search_engine_settings().engine);
#else
        auto target = WebView::sanitize_url(url.view());
#endif
        if (!target.has_value())
            return;
        if (auto it = self.m_views.find(view_id); it != self.m_views.end()) {
            it->value->url = target->serialize().to_byte_string();
            self.push_meta(view_id, *it->value);
        }
        self.async_view_load(view_id, *target, Web::Bindings::NavigationHistoryBehavior::Auto);
    });
}

void BareUIHubConnection::ui_navigate(u64 view_id, u8 action)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, action](BareUIHubConnection& self) {
        switch (action) {
        case BAREUI_NAV_BACK:
            self.async_view_traverse_the_history_by_delta(view_id, -1);
            break;
        case BAREUI_NAV_FORWARD:
            self.async_view_traverse_the_history_by_delta(view_id, 1);
            break;
        case BAREUI_NAV_STOP:
            self.async_view_stop_loading(view_id);
            break;
        default:
            self.async_view_reload(view_id, WebView::BypassCache::No);
            break;
        }
    });
}

void BareUIHubConnection::ui_resize(u64 view_id, u32 width, u32 height, float scale)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, width, height, scale](BareUIHubConnection& self) {
        double dpr = scale > 0.25f ? static_cast<double>(scale) : 1.0;
        if (auto it = self.m_views.find(view_id); it != self.m_views.end())
            it->value->scale = dpr;
        int phys_w = max(1, static_cast<int>(std::lround(static_cast<double>(width) * dpr)));
        int phys_h = max(1, static_cast<int>(std::lround(static_cast<double>(height) * dpr)));
        self.async_view_set_viewport(view_id, { phys_w, phys_h }, dpr);
    });
}

void BareUIHubConnection::ui_mouse_move(u64 view_id, float x, float y)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, x, y](BareUIHubConnection& self) {
        auto it = self.m_views.find(view_id);
        double dpr = it != self.m_views.end() ? it->value->scale : 1.0;
        u64 input_id = it != self.m_views.end() ? it->value->next_input_id++ : 1;
        auto buttons = Web::UIEvents::MouseButton::None;
        if (it != self.m_views.end()) {
            if (it->value->primary_button_down)
                buttons |= Web::UIEvents::MouseButton::Primary;
            if (it->value->secondary_button_down)
                buttons |= Web::UIEvents::MouseButton::Secondary;
            if (it->value->middle_button_down)
                buttons |= Web::UIEvents::MouseButton::Middle;
        }
        Web::DevicePixelPoint pt {
            static_cast<int>(static_cast<double>(x) * dpr),
            static_cast<int>(static_cast<double>(y) * dpr)
        };
        Web::MouseEvent ev {
            .type = Web::MouseEvent::Type::MouseMove,
            .position = pt,
            .screen_position = pt,
            .button = Web::UIEvents::MouseButton::None,
            .buttons = buttons,
            .modifiers = Web::UIEvents::KeyModifier::Mod_None,
            .click_count = 0,
            .id = input_id,
        };
        self.async_view_enqueue_mouse_event(view_id, input_id, ev);
    });
}

void BareUIHubConnection::ui_mouse_button(u64 view_id, float x, float y, u8 button, bool down)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, x, y, button, down](BareUIHubConnection& self) {
        auto it = self.m_views.find(view_id);
        double dpr = it != self.m_views.end() ? it->value->scale : 1.0;
        u64 input_id = it != self.m_views.end() ? it->value->next_input_id++ : 1;
        auto btn = map_mouse_button(button);
        auto buttons = Web::UIEvents::MouseButton::None;
        if (it != self.m_views.end()) {
            if (button == BAREUI_MOUSE_PRIMARY)
                it->value->primary_button_down = down;
            else if (button == BAREUI_MOUSE_SECONDARY)
                it->value->secondary_button_down = down;
            else if (button == BAREUI_MOUSE_MIDDLE)
                it->value->middle_button_down = down;
            if (it->value->primary_button_down)
                buttons |= Web::UIEvents::MouseButton::Primary;
            if (it->value->secondary_button_down)
                buttons |= Web::UIEvents::MouseButton::Secondary;
            if (it->value->middle_button_down)
                buttons |= Web::UIEvents::MouseButton::Middle;
        } else if (down) {
            buttons = btn;
        }
        Web::DevicePixelPoint pt {
            static_cast<int>(static_cast<double>(x) * dpr),
            static_cast<int>(static_cast<double>(y) * dpr)
        };
        Web::MouseEvent ev {
            .type = down ? Web::MouseEvent::Type::MouseDown : Web::MouseEvent::Type::MouseUp,
            .position = pt,
            .screen_position = pt,
            .button = btn,
            .buttons = buttons,
            .modifiers = Web::UIEvents::KeyModifier::Mod_None,
            .click_count = 1,
            .id = input_id,
        };
        self.async_view_enqueue_mouse_event(view_id, input_id, ev);
    });
}

void BareUIHubConnection::ui_wheel(u64 view_id, float x, float y, float dx, float dy)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, x, y, dx, dy](BareUIHubConnection& self) {
        auto it = self.m_views.find(view_id);
        double dpr = it != self.m_views.end() ? it->value->scale : 1.0;
        u64 input_id = it != self.m_views.end() ? it->value->next_input_id++ : 1;
        Web::DevicePixelPoint pt {
            static_cast<int>(static_cast<double>(x) * dpr),
            static_cast<int>(static_cast<double>(y) * dpr)
        };
        double delta_x = static_cast<double>(dx) * dpr;
        double delta_y = static_cast<double>(dy) * dpr;
        Web::MouseEvent ev {
            .type = Web::MouseEvent::Type::MouseWheel,
            .position = pt,
            .screen_position = pt,
            .button = Web::UIEvents::MouseButton::None,
            .buttons = Web::UIEvents::MouseButton::None,
            .modifiers = Web::UIEvents::KeyModifier::Mod_None,
            .wheel_delta_x = delta_x,
            .wheel_delta_y = delta_y,
            .wheel_tick_120ths_x = Web::wheel_tick_120ths_from_pixel_delta(delta_x, Web::WheelDeltaPrecision::Discrete),
            .wheel_tick_120ths_y = Web::wheel_tick_120ths_from_pixel_delta(delta_y, Web::WheelDeltaPrecision::Discrete),
            .wheel_delta_precision = Web::WheelDeltaPrecision::Discrete,
            .id = input_id,
        };
        self.async_view_enqueue_mouse_event(view_id, input_id, ev);
    });
}

void BareUIHubConnection::ui_key_event(u64 view_id, u32 key_code, bool is_down)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, key_code, is_down](BareUIHubConnection& self) {
        auto it = self.m_views.find(view_id);
        u64 input_id = it != self.m_views.end() ? it->value->next_input_id++ : 1;
        auto modifiers = Web::UIEvents::KeyModifier::Mod_None;
        auto mapped = map_bridge_key_code(key_code, modifiers);
        u32 cp = 0;
        if (mapped == Web::UIEvents::KeyCode::Key_Return)
            cp = '\n';
        else if (mapped == Web::UIEvents::KeyCode::Key_Space)
            cp = ' ';
        Web::KeyEvent ev {
            .type = is_down ? Web::KeyEvent::Type::KeyDown : Web::KeyEvent::Type::KeyUp,
            .key = mapped,
            .modifiers = modifiers,
            .code_point = cp,
            .repeat = false,
            .should_insert_text = is_down && cp != 0,
            .id = input_id,
        };
        self.async_view_enqueue_key_event(view_id, input_id, ev);
    });
}

void BareUIHubConnection::ui_commit_text(u64 view_id, ByteString text)
{
    if (!m_live_handle || text.is_empty())
        return;
    m_live_handle->dispatch([view_id, text = move(text)](BareUIHubConnection& self) {
        auto utf16 = Utf16String::from_utf8(text.view());
        self.async_view_commit_text_from_input_method(view_id, utf16, 0, 0);
    });
}

void BareUIHubConnection::ui_mcp_toggle_pause(bool paused)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([paused](BareUIHubConnection& self) {
        self.async_mcp_set_paused(paused);
    });
}

void BareUIHubConnection::ui_mcp_approval_answer(u64 view_id, u64 answer_id, bool allow)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, answer_id, allow](BareUIHubConnection& self) {
        self.async_view_answer(view_id, answer_id, allow);
    });
}

void BareUIHubConnection::ui_mcp_toggle_enabled()
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([](BareUIHubConnection& self) {
        self.async_toggle_mcp_enabled();
    });
}

void BareUIHubConnection::ui_zoom(u64 view_id, i8 delta)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, delta](BareUIHubConnection& self) {
        if (delta > 0)
            self.async_view_zoom_in(view_id);
        else if (delta < 0)
            self.async_view_zoom_out(view_id);
        else
            self.async_view_reset_zoom(view_id);
    });
}

void BareUIHubConnection::ui_find_in_page(u64 view_id, ByteString query, i8 direction)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, query = move(query), direction](BareUIHubConnection& self) {
        if (direction == 2) {
            self.async_view_find_in_page_end(view_id);
        } else if (direction > 0) {
            self.async_view_find_in_page_next_match(view_id);
        } else if (direction < 0) {
            self.async_view_find_in_page_previous_match(view_id);
        } else if (query.is_empty()) {
            self.async_view_find_in_page_end(view_id);
        } else {
            self.async_view_find_in_page(
                view_id,
                Utf16String::from_utf8_with_replacement_character(query.view()),
                AK::CaseSensitivity::CaseInsensitive,
                true);
        }
    });
}

void BareUIHubConnection::ui_edit_action(u64 view_id, u8 action)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, action](BareUIHubConnection& self) {
        switch (action) {
        case BAREUI_EDIT_COPY:
            self.async_view_request_selected_text(view_id, self.m_next_selected_text_request_id++);
            break;
        case BAREUI_EDIT_CUT:
            self.async_view_cut_selection(view_id);
            break;
        case BAREUI_EDIT_PASTE:
            self.async_view_paste(view_id, Web::Clipboard::PasteMode::AllMimeTypes);
            break;
        case BAREUI_EDIT_SELECT_ALL:
            self.async_view_select_all(view_id);
            break;
        case BAREUI_EDIT_UNDO:
            self.async_view_undo(view_id);
            break;
        case BAREUI_EDIT_REDO:
            self.async_view_redo(view_id);
            break;
        default:
            break;
        }
    });
}

void BareUIHubConnection::ui_set_tab_mcp_mode(u64 view_id, u8 mode)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, mode](BareUIHubConnection& self) {
        self.async_view_set_mcp_access_mode(view_id, mode);
    });
}

void BareUIHubConnection::ui_permission_answer(u64 view_id, u64 answer_id, u8 outcome)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, answer_id, outcome](BareUIHubConnection& self) {
        auto mapped = Web::Permissions::PromptOutcome::Dismissed;
        switch (outcome) {
        case BAREUI_PERM_BLOCK:
            mapped = Web::Permissions::PromptOutcome::Block;
            break;
        case BAREUI_PERM_ALLOW_ONCE:
            mapped = Web::Permissions::PromptOutcome::AllowOnce;
            break;
        case BAREUI_PERM_ALLOW_ALWAYS:
            mapped = Web::Permissions::PromptOutcome::AllowAlways;
            break;
        default:
            break;
        }
        self.async_view_answer_permission_request(view_id, answer_id, mapped);
    });
}

void BareUIHubConnection::ui_js_dialog_answer(u64 view_id, u8 kind, bool accepted, ByteString response_text)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, kind, accepted, response_text = move(response_text)](BareUIHubConnection& self) {
        if (auto it = self.m_views.find(view_id); it != self.m_views.end())
            it->value->pending_js_dialog.clear();
        switch (kind) {
        case BAREUI_JS_ALERT:
            self.async_view_alert_closed(view_id);
            break;
        case BAREUI_JS_CONFIRM:
            self.async_view_confirm_closed(view_id, accepted);
            break;
        case BAREUI_JS_PROMPT:
            if (accepted)
                self.async_view_prompt_closed(view_id, Utf16String::from_utf8_with_replacement_character(response_text.view()));
            else
                self.async_view_prompt_closed(view_id, {});
            break;
        default:
            break;
        }
    });
}

void BareUIHubConnection::ui_download_action(u64 download_id, u8 action)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([download_id, action](BareUIHubConnection& self) {
        switch (action) {
        case BAREUI_DL_ACTION_PAUSE:
            self.async_pause_download(download_id);
            break;
        case BAREUI_DL_ACTION_RESUME:
            self.async_resume_download(download_id);
            break;
        case BAREUI_DL_ACTION_CANCEL:
            self.async_cancel_download(download_id);
            break;
        case BAREUI_DL_ACTION_CLEAR_INACTIVE:
            self.async_prune_inactive_downloads(WebView::IsPrivate::No);
            break;
        default:
            break;
        }
    });
}

void BareUIHubConnection::ui_select_dropdown_answer(u64 view_id, bool accepted, u32 selected_item_id)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, accepted, selected_item_id](BareUIHubConnection& self) {
        self.async_view_select_dropdown_closed(view_id, accepted ? Optional<u32>(selected_item_id) : Optional<u32> {});
    });
}

void BareUIHubConnection::ui_context_menu_action(u64 view_id, u8 action)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, action](BareUIHubConnection& self) {
        auto matches_view = self.m_pending_context_menu.has_value() && self.m_pending_context_menu->view_id == view_id;
        switch (action) {
        case BAREUI_CTX_ACTION_COPY:
            if (matches_view && self.m_pending_context_menu->selected_text.has_value() && !self.m_pending_context_menu->selected_text->is_empty())
                self.app_set_clipboard_text(*self.m_pending_context_menu->selected_text, WebView::Application::ClipboardType::Text);
            else
                self.async_view_request_selected_text(view_id, self.m_next_selected_text_request_id++);
            break;
        case BAREUI_CTX_ACTION_CUT:
            self.async_view_cut_selection(view_id);
            break;
        case BAREUI_CTX_ACTION_PASTE:
            self.async_view_paste(view_id, Web::Clipboard::PasteMode::AllMimeTypes);
            break;
        case BAREUI_CTX_ACTION_SELECT_ALL:
            self.async_view_select_all(view_id);
            break;
        case BAREUI_CTX_ACTION_OPEN_LINK_NEW_TAB:
            if (matches_view && self.m_pending_context_menu->link_url.has_value())
                self.open_tab_internal(*self.m_pending_context_menu->link_url, Web::HTML::ActivateTab::Yes);
            break;
        case BAREUI_CTX_ACTION_COPY_LINK:
            if (matches_view && self.m_pending_context_menu->link_url.has_value())
                self.app_set_clipboard_text(self.m_pending_context_menu->link_url->serialize(), WebView::Application::ClipboardType::Text);
            break;
        case BAREUI_CTX_ACTION_OPEN_IMAGE_NEW_TAB:
            if (matches_view && self.m_pending_context_menu->image_url.has_value())
                self.open_tab_internal(*self.m_pending_context_menu->image_url, Web::HTML::ActivateTab::Yes);
            break;
        case BAREUI_CTX_ACTION_SAVE_IMAGE:
            if (matches_view && self.m_pending_context_menu->image_url.has_value())
                self.async_view_download_url(view_id, *self.m_pending_context_menu->image_url, false, self.m_pending_context_menu->image_mime_type);
            break;
        case BAREUI_CTX_ACTION_VIEW_SOURCE:
            self.async_view_get_source(view_id);
            break;
        case BAREUI_CTX_ACTION_SCREENSHOT:
            self.async_view_take_and_save_screenshot(view_id, WebView::ViewImplementation::ScreenshotType::Visible);
            break;
        default:
            break;
        }
    });
}

void BareUIHubConnection::ui_toggle_mute(u64 view_id)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id](BareUIHubConnection& self) {
        self.async_view_toggle_page_mute_state(view_id);
    });
}

void BareUIHubConnection::ui_create_tab_in_container(ByteString url, ByteString container_id)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([url = move(url), container_id = move(container_id)](BareUIHubConnection& self) {
        auto target = WebView::sanitize_url(url.is_empty() ? "about:newtab"sv : url.view());
        self.open_tab_internal(
            target.value_or(WebView::sanitize_url("about:newtab"sv).value()),
            Web::HTML::ActivateTab::Yes,
            {},
            String::from_utf8_with_replacement_character(container_id.view()));
    });
}

void BareUIHubConnection::ui_create_container(ByteString name, ByteString color)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([name = move(name), color = move(color)](BareUIHubConnection& self) {
        auto name_str = String::from_utf8_with_replacement_character(name.view());
        auto color_str = String::from_utf8_with_replacement_character(color.view());
#ifdef LADYBIRD_HUB_IN_OWN_PROCESS
        auto res = self.create_container(move(name_str), move(color_str));
        if (res.error().has_value()) {
            auto msg = ByteString::formatted("Container error: {}", *res.error());
            bareui_ladybird_push_notice(self.m_ui, msg.characters());
        }
#else
        auto res = WebView::Application::container_store().create_container(move(name_str), move(color_str));
        if (res.is_error()) {
            auto msg = ByteString::formatted("Container error: {}", res.error());
            bareui_ladybird_push_notice(self.m_ui, msg.characters());
        } else {
            push_containers_vec(self.m_ui, WebView::Application::container_store().list_containers());
        }
#endif
    });
}

void BareUIHubConnection::ui_delete_container(ByteString id)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([id = move(id)](BareUIHubConnection& self) {
        auto id_str = String::from_utf8_with_replacement_character(id.view());
#ifdef LADYBIRD_HUB_IN_OWN_PROCESS
        auto res = self.delete_container(move(id_str));
        if (res.error().has_value()) {
            auto msg = ByteString::formatted("Container delete error: {}", *res.error());
            bareui_ladybird_push_notice(self.m_ui, msg.characters());
        }
#else
        auto res = Hub::Application::the().delete_container(id_str);
        if (res.is_error()) {
            auto msg = ByteString::formatted("Container delete error: {}", res.error());
            bareui_ladybird_push_notice(self.m_ui, msg.characters());
        } else {
            push_containers_vec(self.m_ui, WebView::Application::container_store().list_containers());
        }
#endif
    });
}

void BareUIHubConnection::ui_toggle_devtools()
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([](BareUIHubConnection& self) {
        self.async_toggle_devtools_enabled();
    });
}

void BareUIHubConnection::ui_confirm_answer(u64 view_id, u64 answer_id, bool allow)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, answer_id, allow](BareUIHubConnection& self) {
        self.async_view_answer(view_id, answer_id, allow);
    });
}

void BareUIHubConnection::ui_color_picker_answer(u64 view_id, bool accepted, u32 rgb)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, accepted, rgb](BareUIHubConnection& self) {
        Optional<Color> picked;
        if (accepted) {
            picked = Color(
                static_cast<u8>((rgb >> 16) & 0xff),
                static_cast<u8>((rgb >> 8) & 0xff),
                static_cast<u8>(rgb & 0xff));
        }
        self.async_view_color_picker_update(view_id, picked, Web::HTML::ColorPickerUpdateState::Closed);
    });
}

void BareUIHubConnection::ui_date_picker_answer(u64 view_id, bool accepted, ByteString picked_value)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([view_id, accepted, picked_value = move(picked_value)](BareUIHubConnection& self) {
        self.async_view_date_picker_closed(
            view_id,
            accepted ? Optional<Utf16String>(Utf16String::from_utf8_with_replacement_character(picked_value.view())) : Optional<Utf16String> {});
    });
}

void BareUIHubConnection::ui_notification_action(u64 notification_id, u8 action)
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([notification_id, action](BareUIHubConnection& self) {
        if (action == BAREUI_NOTIF_FOCUS)
            self.async_notification_clicked(notification_id);
        self.async_notification_closed(notification_id, true);
    });
}

void BareUIHubConnection::ui_request_quit()
{
    if (!m_live_handle)
        return;
    m_live_handle->dispatch([](BareUIHubConnection& self) {
        self.quit_event_loop();
    });
}

void BareUIHubConnection::view_selected_text(u64, u64, Optional<ByteString> text)
{
    if (text.has_value() && !text->is_empty())
        app_set_clipboard_text(String::from_utf8_with_replacement_character(text->view()), WebView::Application::ClipboardType::Text);
}

void BareUIHubConnection::app_open_new_tab(Vector<URL::URL> urls)
{
    if (urls.is_empty()) {
        open_tab_internal(WebView::sanitize_url("about:newtab"sv).value(), Web::HTML::ActivateTab::Yes);
        return;
    }
    for (size_t i = 0; i < urls.size(); ++i)
        open_tab_internal(urls[i], i == 0 ? Web::HTML::ActivateTab::Yes : Web::HTML::ActivateTab::No);
}

void BareUIHubConnection::app_open_new_window(Vector<URL::URL> urls)
{
    app_open_new_tab(move(urls));
}

void BareUIHubConnection::app_focus_view_from_notification(u64 view_id)
{
    if (m_views.contains(view_id)) {
        set_active_view_internal(view_id);
        bareui_ladybird_push_tab_active(m_ui, view_id);
    }
}

void BareUIHubConnection::notification_show(u64 id, u64, Optional<u64> replaces, Web::NotificationsAPI::NotificationData data, String attribution, Optional<Gfx::ShareableBitmap>)
{
    auto title = data.title.to_byte_string();
    auto body = data.body.to_byte_string();
    auto origin = attribution.to_byte_string();
    bareui_ladybird_push_notification_show(
        m_ui,
        id,
        replaces.has_value(),
        replaces.value_or(0),
        title.characters(),
        body.characters(),
        origin.characters());
    async_notification_shown(id);
}

void BareUIHubConnection::notification_close(u64 id)
{
    bareui_ladybird_push_notification_close(m_ui, id);
    async_notification_closed(id, false);
}

void BareUIHubConnection::app_open_url_in_new_tab_from_notification(URL::URL url, Optional<u64>, WebView::IsPrivate, String container_id)
{
    open_tab_internal(url, Web::HTML::ActivateTab::Yes, {}, move(container_id));
}

void BareUIHubConnection::external_url_resolve_handler(u64 request_id, URL::URL)
{
    async_external_url_handler_resolved(request_id, {}, StringView {}, false);
}

void BareUIHubConnection::external_url_launch(u64, u64 request_id, URL::URL)
{
    async_external_url_launched(request_id, false);
}

void BareUIHubConnection::app_open_url_in_new_tab(URL::URL url, Web::HTML::ActivateTab activate_tab, Optional<u64>, WebView::IsPrivate, String container_id)
{
    open_tab_internal(url, activate_tab, {}, move(container_id));
}

void BareUIHubConnection::app_open_url_in_new_window(URL::URL url, WebView::IsPrivate)
{
    open_tab_internal(url, Web::HTML::ActivateTab::Yes);
}

void BareUIHubConnection::app_open_navigation_in_new_tab(Web::HTML::PreparedNavigationDescriptor nav, Web::HTML::ActivateTab activate_tab, Optional<u64>, WebView::IsPrivate, String container_id)
{
    open_tab_internal(nav.url, activate_tab, {}, move(container_id));
}

void BareUIHubConnection::app_open_navigation_in_new_window(Web::HTML::PreparedNavigationDescriptor nav, WebView::IsPrivate)
{
    open_tab_internal(nav.url, Web::HTML::ActivateTab::Yes);
}

void BareUIHubConnection::app_quit_for_signal()
{
    bareui_ladybird_push_quit(m_ui);
    quit_event_loop();
}

void BareUIHubConnection::app_did_enable_devtools(u16 port)
{
    bareui_ladybird_push_devtools_status(m_ui, true, port);
}

void BareUIHubConnection::app_did_disable_devtools()
{
    bareui_ladybird_push_devtools_status(m_ui, false, 0);
}

void BareUIHubConnection::containers_changed(Vector<Hub::TabContainerInfo> containers)
{
    push_containers_list(containers);
}

void BareUIHubConnection::app_did_enable_mcp(u16 port, String)
{
    m_mcp_enabled = true;
    m_mcp_port = port;
    bareui_ladybird_push_mcp_status(m_ui, true, m_mcp_port, m_mcp_paused);
}

void BareUIHubConnection::app_did_disable_mcp()
{
    m_mcp_enabled = false;
    m_mcp_port = 0;
    bareui_ladybird_push_mcp_status(m_ui, false, 0, m_mcp_paused);
}

void BareUIHubConnection::app_mcp_paused_changed(bool paused)
{
    m_mcp_paused = paused;
    bareui_ladybird_push_mcp_status(m_ui, m_mcp_enabled, m_mcp_port, m_mcp_paused);
}

void BareUIHubConnection::app_open_urls_in_new_tabs(Vector<URL::URL> urls)
{
    app_open_new_tab(move(urls));
}

void BareUIHubConnection::app_activate_or_open_tab_with_url(URL::URL url)
{
    open_tab_internal(url, Web::HTML::ActivateTab::Yes);
}

void BareUIHubConnection::app_open_view_in_new_tab(u64 view_id, Optional<u64>, WebView::IsPrivate, Web::HTML::ActivateTab activate_tab)
{
    auto& slot = ensure_view(view_id);
    bool activate = activate_tab == Web::HTML::ActivateTab::Yes || !m_active_view_id.has_value();
    async_view_set_hosts_remote_layer(view_id, false);
    async_view_set_presents_from_cpu_memory(view_id, true);
    async_view_set_viewport(view_id, { 1000, 680 }, slot.scale);
    if (activate) {
        set_active_view_internal(view_id);
    } else {
        async_view_set_system_visibility_state(view_id, Web::HTML::VisibilityState::Hidden);
        async_view_set_current_tab_of_window(view_id, false);
    }
    bareui_ladybird_push_tab_created(m_ui, view_id, slot.title.characters(), slot.url.characters(), activate);
}

void BareUIHubConnection::app_set_clipboard_text(String text, WebView::Application::ClipboardType)
{
#ifdef AK_OS_WINDOWS
    auto utf8 = text.bytes_as_string_view();
    int wide_len = 0;
    if (!utf8.is_empty()) {
        wide_len = MultiByteToWideChar(
            CP_UTF8,
            0,
            utf8.characters_without_null_termination(),
            static_cast<int>(utf8.length()),
            nullptr,
            0);
        if (wide_len <= 0)
            return;
    }

    HGLOBAL hmem = GlobalAlloc(GMEM_MOVEABLE, static_cast<SIZE_T>(wide_len + 1) * sizeof(wchar_t));
    if (!hmem)
        return;
    auto* dst = static_cast<wchar_t*>(GlobalLock(hmem));
    if (!dst) {
        GlobalFree(hmem);
        return;
    }
    if (wide_len > 0) {
        MultiByteToWideChar(
            CP_UTF8,
            0,
            utf8.characters_without_null_termination(),
            static_cast<int>(utf8.length()),
            dst,
            wide_len);
    }
    dst[wide_len] = L'\0';
    GlobalUnlock(hmem);

    if (OpenClipboard(nullptr)) {
        EmptyClipboard();
        if (!SetClipboardData(CF_UNICODETEXT, hmem))
            GlobalFree(hmem);
        CloseClipboard();
    } else {
        GlobalFree(hmem);
    }
#else
    (void)text;
#endif
}

void BareUIHubConnection::app_read_clipboard_text(u64 request_id, WebView::Application::ClipboardType)
{
#ifdef AK_OS_WINDOWS
    if (OpenClipboard(nullptr)) {
        HANDLE data = GetClipboardData(CF_UNICODETEXT);
        if (data) {
            auto const* wide = static_cast<wchar_t const*>(GlobalLock(data));
            if (wide) {
                size_t len = wcslen(wide);
                async_answer_clipboard_text(request_id, Utf16View { reinterpret_cast<char16_t const*>(wide), len });
                GlobalUnlock(data);
                CloseClipboard();
                return;
            }
        }
        CloseClipboard();
    }
#endif
    async_answer_clipboard_text(request_id, Utf16View {});
}

void BareUIHubConnection::app_insert_clipboard_item(Web::Clipboard::SystemClipboardItem item)
{
    for (auto const& repr : item.system_clipboard_representations) {
        if (repr.name == "text/plain"sv && repr.data.has<ByteString>()) {
            app_set_clipboard_text(
                String::from_utf8_with_replacement_character(repr.data.get<ByteString>().view()),
                WebView::Application::ClipboardType::Text);
            return;
        }
    }
}

void BareUIHubConnection::app_read_clipboard_item(u64 request_id)
{
    Web::Clipboard::SystemClipboardItem item;
#ifdef AK_OS_WINDOWS
    if (OpenClipboard(nullptr)) {
        HANDLE data = GetClipboardData(CF_UNICODETEXT);
        if (data) {
            auto const* wide = static_cast<wchar_t const*>(GlobalLock(data));
            if (wide) {
                size_t len = wcslen(wide);
                Utf16View utf16_view { reinterpret_cast<char16_t const*>(wide), len };
                if (auto utf8 = utf16_view.to_byte_string(); !utf8.is_error()) {
                    item.system_clipboard_representations.append({
                        .name = String::from_utf8_with_replacement_character("text/plain"sv),
                        .data = utf8.release_value(),
                    });
                }
                GlobalUnlock(data);
            }
        }
        CloseClipboard();
    }
#endif
    async_answer_clipboard_item(request_id, move(item));
}

void BareUIHubConnection::push_download_state(Hub::DownloadState const& dl)
{
    auto filename = LexicalPath::basename(dl.destination);
    if (filename.is_empty())
        filename = "download";
    auto err_msg = dl.error.has_value() ? dl.error->to_byte_string() : ByteString {};
    bareui_ladybird_push_download_updated(
        m_ui,
        dl.id,
        filename.characters(),
        static_cast<u8>(dl.status),
        dl.downloaded_size,
        dl.total_size.value_or(0),
        err_msg.characters());
}

void BareUIHubConnection::download_added(Hub::DownloadState dl)
{
    push_download_state(dl);
}

void BareUIHubConnection::download_updated(Hub::DownloadState dl)
{
    push_download_state(dl);
}

void BareUIHubConnection::download_removed(u64 download_id, WebView::IsPrivate)
{
    bareui_ladybird_push_download_removed(m_ui, download_id);
}

void BareUIHubConnection::app_display_error_dialog(String message)
{
    auto msg = message.to_byte_string();
    bareui_ladybird_push_notice(m_ui, msg.characters());
}

void BareUIHubConnection::app_ask_user_for_download_path(u64 request_id, ByteString file)
{
    auto downloads_dir = Core::StandardPaths::downloads_directory();
    auto base = LexicalPath::basename(file);
    if (base.is_empty() || base == "."sv || base == ".."sv)
        base = "download.bin";

    auto stem = LexicalPath::title(base);
    auto ext = LexicalPath::extension(base);
    auto candidate = LexicalPath::join(downloads_dir, base).string();
    for (int i = 1; i <= 999 && FileSystem::exists(candidate); ++i) {
        auto numbered = ext.is_empty()
            ? ByteString::formatted("{} ({})", stem, i)
            : ByteString::formatted("{} ({}).{}", stem, i, ext);
        candidate = LexicalPath::join(downloads_dir, numbered).string();
    }
    async_answer_download_path(request_id, move(candidate));
}

void BareUIHubConnection::view_request_before_unload(u64 view_id, u64 answer_id, String source)
{
    auto msg = source.is_empty()
        ? ByteString("Leave this page? Unsaved changes may be lost.")
        : ByteString::formatted("Leave {}? Unsaved changes may be lost.", source);
    bareui_ladybird_push_confirm_prompt(m_ui, view_id, answer_id, msg.characters(), "Leave", "Stay");
}

void BareUIHubConnection::view_request_external_url_confirmation(u64 view_id, u64 answer_id, URL::URL url, URL::Origin, String)
{
    auto msg = ByteString::formatted("Open external link '{}'?", url.serialize());
    bareui_ladybird_push_confirm_prompt(m_ui, view_id, answer_id, msg.characters(), "Open", "Cancel");
}

void BareUIHubConnection::view_request_mcp_action_approval(u64 view_id, u64 answer_id, String action_kind, String summary, String details)
{
    auto k = action_kind.to_byte_string();
    auto s = summary.to_byte_string();
    auto d = details.to_byte_string();
    bareui_ladybird_push_mcp_approval(m_ui, view_id, answer_id, k.characters(), s.characters(), d.characters());
}

void BareUIHubConnection::view_cancel_mcp_action_approval(u64 view_id, u64 answer_id)
{
    bareui_ladybird_cancel_mcp_approval(m_ui, view_id, answer_id);
}

void BareUIHubConnection::view_request_permission(u64 view_id, u64 answer_id, WebView::PermissionPromptRequest request)
{
    ByteString perm_name { Web::Permissions::to_string(request.name) };
    ByteString origin = request.is_file
        ? ByteString("file://")
        : request.top_level_origin.serialize().to_byte_string();
    bareui_ladybird_push_permission_prompt(m_ui, view_id, answer_id, perm_name.characters(), origin.characters());
}

void BareUIHubConnection::view_open_new_view(u64, u64 new_view_id, Hub::ViewState new_view_state, Web::HTML::ActivateTab activate_tab, Web::HTML::WebViewHints)
{
    auto& slot = ensure_view(new_view_id);
    slot.title = new_view_state.title.to_byte_string();
    slot.url = new_view_state.url.serialize().to_byte_string();
    slot.is_loading = new_view_state.is_loading;
    slot.can_go_back = new_view_state.can_navigate_back;
    slot.can_go_forward = new_view_state.can_navigate_forward;

    bool activate = activate_tab == Web::HTML::ActivateTab::Yes;
    async_view_set_hosts_remote_layer(new_view_id, false);
    async_view_set_presents_from_cpu_memory(new_view_id, true);
    async_view_set_viewport(new_view_id, { 1000, 680 }, slot.scale);
    if (activate) {
        set_active_view_internal(new_view_id);
    } else {
        async_view_set_system_visibility_state(new_view_id, Web::HTML::VisibilityState::Hidden);
        async_view_set_current_tab_of_window(new_view_id, false);
    }
    bareui_ladybird_push_tab_created(m_ui, new_view_id, slot.title.characters(), slot.url.characters(), activate);
    double zoom_val = new_view_state.zoom_level > 0.0 ? new_view_state.zoom_level * 100.0 : 100.0;
    u16 zoom_pct = static_cast<u16>(min(500.0, max(10.0, zoom_val + 0.5)));
    auto container_id = new_view_state.container_id.to_byte_string();
    bareui_ladybird_push_tab_details(m_ui, new_view_id, zoom_pct, new_view_state.mcp_access_mode, container_id.characters());
    push_background_color_if_changed(new_view_id, slot, new_view_state.page_background_color);
    if (new_view_state.crash_overlay_active)
        push_crash_state(new_view_id, slot, true, "WebContent process crashed");
}

void BareUIHubConnection::view_install_backing_stores(u64 view_id, u64 page_id, Vector<i32> bitmap_ids, Vector<Gfx::SharedImage> backing_stores)
{
    auto& slot = ensure_view(view_id);
    slot.page_id = page_id;
    Optional<i32> front_bitmap_id;
    if (!bitmap_ids.is_empty())
        front_bitmap_id = bitmap_ids.first();
    auto res = slot.backing_stores.install(move(bitmap_ids), move(backing_stores));
    if (res.is_error()) {
        dbgln("BareUI: failed installing backing stores for view {}: {}", view_id, res.error());
        if (front_bitmap_id.has_value())
            async_release_backing_store(page_id, *front_bitmap_id);
    }
}

void BareUIHubConnection::view_add_backing_stores(u64 view_id, Vector<i32> bitmap_ids, Vector<Gfx::SharedImage> backing_stores)
{
    auto& slot = ensure_view(view_id);
    auto res = slot.backing_stores.add(move(bitmap_ids), move(backing_stores));
    if (res.is_error())
        dbgln("BareUI: failed adding backing stores for view {}: {}", view_id, res.error());
}

void BareUIHubConnection::view_retire_backing_stores(u64 view_id, Vector<i32> bitmap_ids)
{
    if (auto it = m_views.find(view_id); it != m_views.end())
        it->value->backing_stores.retire(bitmap_ids);
}

void BareUIHubConnection::view_present_backing_store(u64 view_id, u64 page_id, i32 bitmap_id, Gfx::IntSize size, double device_pixel_ratio)
{
    auto it = m_views.find(view_id);
    if (it == m_views.end()) {
        async_release_backing_store(page_id, bitmap_id);
        return;
    }
    auto& slot = *it->value;
    auto present_res = slot.backing_stores.present(bitmap_id, size, device_pixel_ratio);
    if (present_res.bitmap_id_to_release >= 0)
        async_release_backing_store(page_id, present_res.bitmap_id_to_release);

    if (auto frame = slot.backing_stores.displayed_frame(); frame.has_value() && frame->shared_image_buffer) {
        if (auto bitmap = frame->shared_image_buffer->bitmap_if_present()) {
            if (bitmap->width() > 0 && bitmap->height() > 0 && bitmap->size_in_bytes() > 0) {
                bareui_ladybird_push_tab_frame(
                    m_ui,
                    view_id,
                    static_cast<u32>(bitmap->width()),
                    static_cast<u32>(bitmap->height()),
                    static_cast<u32>(bitmap->pitch()),
                    bitmap->scanline_u8(0),
                    bitmap->size_in_bytes());
            }
        } else {
            dbgln("BareUI: presented frame for view {} has no CPU bitmap", view_id);
        }
    }
}

void BareUIHubConnection::view_keep_front_backing_store_as_backup(u64 view_id)
{
    if (auto it = m_views.find(view_id); it != m_views.end())
        it->value->backing_stores.keep_front_as_backup();
}

void BareUIHubConnection::view_clear_backup_backing_store(u64 view_id)
{
    if (auto it = m_views.find(view_id); it != m_views.end())
        it->value->backing_stores.clear_backup();
}

void BareUIHubConnection::view_clear_backing_stores(u64 view_id)
{
    if (auto it = m_views.find(view_id); it != m_views.end())
        it->value->backing_stores.clear();
}

void BareUIHubConnection::view_state_changed(u64 view_id, Hub::ViewState state)
{
    auto& slot = ensure_view(view_id);
    slot.title = state.title.to_byte_string();
    slot.url = state.url.serialize().to_byte_string();
    slot.is_loading = state.is_loading;
    slot.can_go_back = state.can_navigate_back;
    slot.can_go_forward = state.can_navigate_forward;
    push_meta(view_id, slot);
    double zoom_val = state.zoom_level > 0.0 ? state.zoom_level * 100.0 : 100.0;
    u16 zoom_pct = static_cast<u16>(min(500.0, max(10.0, zoom_val + 0.5)));
    auto container_id = state.container_id.to_byte_string();
    bareui_ladybird_push_tab_details(m_ui, view_id, zoom_pct, state.mcp_access_mode, container_id.characters());

    slot.playing_audio = state.plays_audio_indicator_visible;
    slot.is_muted = state.page_mute_state == Web::HTML::MuteState::Muted;
    slot.can_view_source = state.can_view_source;
    bareui_ladybird_push_tab_audio(m_ui, view_id, slot.playing_audio, slot.is_muted);
    bareui_ladybird_push_tab_blocking(
        m_ui,
        view_id,
        state.content_blocking_snapshot.enabled(),
        static_cast<u32>(state.content_blocking_snapshot.blocked_resources.size()));

    push_background_color_if_changed(view_id, slot, state.page_background_color);
    if (state.crash_overlay_active != slot.crash_overlay_active) {
        push_crash_state(
            view_id,
            slot,
            state.crash_overlay_active,
            state.crash_overlay_active ? ByteString("WebContent process crashed") : ByteString {});
    }
}

void BareUIHubConnection::view_load_start(u64 view_id)
{
    auto& slot = ensure_view(view_id);
    slot.is_loading = true;
    push_meta(view_id, slot);
}

void BareUIHubConnection::view_load_finish(u64 view_id, URL::URL url)
{
    auto& slot = ensure_view(view_id);
    slot.is_loading = false;
    slot.url = url.serialize().to_byte_string();
    push_meta(view_id, slot);
}

void BareUIHubConnection::view_activate_tab(u64 view_id)
{
    if (m_views.contains(view_id)) {
        set_active_view_internal(view_id);
        bareui_ladybird_push_tab_active(m_ui, view_id);
    }
}

void BareUIHubConnection::view_close(u64 view_id)
{
    m_views.remove(view_id);
    if (m_pending_context_menu.has_value() && m_pending_context_menu->view_id == view_id)
        m_pending_context_menu.clear();
    bareui_ladybird_push_tab_closed(m_ui, view_id);
    if (m_active_view_id == view_id) {
        m_active_view_id = {};
        if (!m_views.is_empty()) {
            auto next_id = m_views.begin()->key;
            set_active_view_internal(next_id);
            bareui_ladybird_push_tab_active(m_ui, next_id);
        }
    }
}

void BareUIHubConnection::view_link_hover(u64 view_id, URL::URL url)
{
    auto href = url.serialize().to_byte_string();
    bareui_ladybird_push_tab_hover(m_ui, view_id, href.characters());
}

void BareUIHubConnection::view_link_unhover(u64 view_id)
{
    bareui_ladybird_push_tab_hover(m_ui, view_id, "");
}

void BareUIHubConnection::view_title_change(u64 view_id, Utf16String title)
{
    auto& slot = ensure_view(view_id);
    slot.title = title.to_byte_string();
    push_meta(view_id, slot);
}

void BareUIHubConnection::view_url_change(u64 view_id, URL::URL url)
{
    auto& slot = ensure_view(view_id);
    slot.url = url.serialize().to_byte_string();
    push_meta(view_id, slot);
}

void BareUIHubConnection::view_loading_state_change(u64 view_id, bool is_loading)
{
    auto& slot = ensure_view(view_id);
    slot.is_loading = is_loading;
    push_meta(view_id, slot);
}

void BareUIHubConnection::view_cursor_change(u64 view_id, Gfx::Cursor cursor)
{
    bareui_ladybird_push_tab_cursor(m_ui, view_id, cursor_to_code(cursor));
}

void BareUIHubConnection::view_request_alert(u64 view_id, Utf16String message)
{
    auto& slot = ensure_view(view_id);
    slot.pending_js_dialog = ViewSlot::PendingJsDialog { .kind = BAREUI_JS_ALERT, .prompt_text = {} };
    auto msg = message.to_byte_string();
    bareui_ladybird_push_js_dialog(m_ui, view_id, BAREUI_JS_ALERT, msg.characters(), "");
}

void BareUIHubConnection::view_request_confirm(u64 view_id, Utf16String message)
{
    auto& slot = ensure_view(view_id);
    slot.pending_js_dialog = ViewSlot::PendingJsDialog { .kind = BAREUI_JS_CONFIRM, .prompt_text = {} };
    auto msg = message.to_byte_string();
    bareui_ladybird_push_js_dialog(m_ui, view_id, BAREUI_JS_CONFIRM, msg.characters(), "");
}

void BareUIHubConnection::view_request_prompt(u64 view_id, Utf16String message, Utf16String default_value)
{
    auto& slot = ensure_view(view_id);
    auto msg = message.to_byte_string();
    auto def = default_value.to_byte_string();
    slot.pending_js_dialog = ViewSlot::PendingJsDialog { .kind = BAREUI_JS_PROMPT, .prompt_text = def };
    bareui_ladybird_push_js_dialog(m_ui, view_id, BAREUI_JS_PROMPT, msg.characters(), def.characters());
}

void BareUIHubConnection::view_request_set_prompt_text(u64 view_id, Utf16String message)
{
    auto text = message.to_byte_string();
    if (auto it = m_views.find(view_id); it != m_views.end() && it->value->pending_js_dialog.has_value())
        it->value->pending_js_dialog->prompt_text = text;
    bareui_ladybird_push_js_dialog_prompt_text(m_ui, view_id, text.characters());
}

void BareUIHubConnection::view_request_accept_dialog(u64 view_id)
{
    auto it = m_views.find(view_id);
    if (it == m_views.end() || !it->value->pending_js_dialog.has_value())
        return;
    auto dlg = it->value->pending_js_dialog.release_value();
    switch (dlg.kind) {
    case BAREUI_JS_ALERT:
        async_view_alert_closed(view_id);
        break;
    case BAREUI_JS_CONFIRM:
        async_view_confirm_closed(view_id, true);
        break;
    case BAREUI_JS_PROMPT:
        async_view_prompt_closed(view_id, Utf16String::from_utf8_with_replacement_character(dlg.prompt_text.view()));
        break;
    default:
        break;
    }
    bareui_ladybird_push_js_dialog_closed(m_ui, view_id);
}

void BareUIHubConnection::view_request_dismiss_dialog(u64 view_id)
{
    auto it = m_views.find(view_id);
    if (it == m_views.end() || !it->value->pending_js_dialog.has_value())
        return;
    auto dlg = it->value->pending_js_dialog.release_value();
    switch (dlg.kind) {
    case BAREUI_JS_ALERT:
        async_view_alert_closed(view_id);
        break;
    case BAREUI_JS_CONFIRM:
        async_view_confirm_closed(view_id, false);
        break;
    case BAREUI_JS_PROMPT:
        async_view_prompt_closed(view_id, {});
        break;
    default:
        break;
    }
    bareui_ladybird_push_js_dialog_closed(m_ui, view_id);
}

void BareUIHubConnection::view_request_color_picker(u64 view_id, Color current_color)
{
    u32 rgb = (static_cast<u32>(current_color.red()) << 16)
        | (static_cast<u32>(current_color.green()) << 8)
        | static_cast<u32>(current_color.blue());
    bareui_ladybird_push_color_picker(m_ui, view_id, rgb);
}

void BareUIHubConnection::view_request_date_picker(u64 view_id, Utf16String input_type, Utf16String value, Utf16String minimum, Utf16String maximum)
{
    auto type_str = input_type.to_byte_string();
    auto val_str = value.to_byte_string();
    auto min_str = minimum.to_byte_string();
    auto max_str = maximum.to_byte_string();
    bareui_ladybird_push_date_picker(
        m_ui,
        view_id,
        type_str.characters(),
        val_str.characters(),
        min_str.characters(),
        max_str.characters());
}

void BareUIHubConnection::view_page_background_color_change(u64 view_id, Gfx::Color color)
{
    auto& slot = ensure_view(view_id);
    push_background_color_if_changed(view_id, slot, color);
}

void BareUIHubConnection::view_web_content_crashed(u64 view_id, WebView::ViewImplementation::WebContentCrashReason reason)
{
    auto& slot = ensure_view(view_id);
    ByteString reason_str;
    switch (reason) {
    case WebView::ViewImplementation::WebContentCrashReason::ExceededMemoryLimit:
        reason_str = "Out of memory";
        break;
    case WebView::ViewImplementation::WebContentCrashReason::RejectedIPC:
        reason_str = "IPC protocol error";
        break;
    case WebView::ViewImplementation::WebContentCrashReason::ProcessCrash:
        reason_str = "WebContent process crashed";
        break;
    }
    push_crash_state(view_id, slot, true, reason_str);
}

void BareUIHubConnection::view_crash_overlay_state_change(u64 view_id, bool active)
{
    auto& slot = ensure_view(view_id);
    push_crash_state(view_id, slot, active, active ? ByteString("WebContent process crashed") : ByteString {});
}

void BareUIHubConnection::view_find_in_page(u64 view_id, size_t current_match_index, Optional<size_t> total_match_count)
{
    bareui_ladybird_push_find_result(
        m_ui,
        view_id,
        total_match_count.has_value(),
        static_cast<u32>(current_match_index),
        static_cast<u32>(total_match_count.value_or(0)));
}

void BareUIHubConnection::view_request_select_dropdown(u64 view_id, Gfx::IntPoint, i32, Vector<Web::HTML::SelectItem> items)
{
    struct EntryData {
        u32 id { 0 };
        ByteString label;
        bool selected { false };
        bool disabled { false };
        bool is_group_header { false };
        bool is_separator { false };
    };

    Vector<EntryData> entries;
    auto append_option = [&](Web::HTML::SelectItemOption const& opt) {
        entries.append({
            .id = opt.id,
            .label = opt.label.to_byte_string(),
            .selected = opt.selected,
            .disabled = opt.disabled,
            .is_group_header = false,
            .is_separator = false,
        });
    };

    for (auto const& item : items) {
        item.visit(
            [&](Web::HTML::SelectItemOption const& opt) {
                append_option(opt);
            },
            [&](Web::HTML::SelectItemOptionGroup const& group) {
                entries.append({
                    .id = 0,
                    .label = group.label.to_byte_string(),
                    .selected = false,
                    .disabled = false,
                    .is_group_header = true,
                    .is_separator = false,
                });
                for (auto const& opt : group.items)
                    append_option(opt);
            },
            [&](Web::HTML::SelectItemSeparator const&) {
                entries.append({
                    .id = 0,
                    .label = {},
                    .selected = false,
                    .disabled = false,
                    .is_group_header = false,
                    .is_separator = true,
                });
            });
    }

    Vector<BareUISelectOption> ffi_options;
    ffi_options.ensure_capacity(entries.size());
    for (auto const& entry : entries) {
        ffi_options.unchecked_append({
            .id = entry.id,
            .label = entry.label.characters(),
            .selected = entry.selected,
            .disabled = entry.disabled,
            .is_group_header = entry.is_group_header,
            .is_separator = entry.is_separator,
        });
    }

    bareui_ladybird_push_select_dropdown(m_ui, view_id, ffi_options.data(), ffi_options.size());
}

void BareUIHubConnection::view_request_context_menu(u64 view_id, WebView::ContextMenuRequest request)
{
    bool has_selection = request.selected_text.has_value() && !request.selected_text->is_empty();
    Optional<URL::URL> link_url = request.link_navigation.has_value()
        ? Optional<URL::URL>(request.link_navigation->url)
        : Optional<URL::URL> {};
    Optional<URL::URL> image_url = (request.kind == WebView::ContextMenuKind::Image && request.navigation.has_value())
        ? Optional<URL::URL>(request.navigation->url)
        : Optional<URL::URL> {};

    auto link_str = link_url.has_value() ? link_url->serialize().to_byte_string() : ByteString {};
    auto image_str = image_url.has_value() ? image_url->serialize().to_byte_string() : ByteString {};

    bool can_view_source = false;
    if (auto it = m_views.find(view_id); it != m_views.end())
        can_view_source = it->value->can_view_source;

    m_pending_context_menu = PendingContextMenu {
        .view_id = view_id,
        .selected_text = move(request.selected_text),
        .link_url = move(link_url),
        .image_url = move(image_url),
        .image_mime_type = move(request.image_mime_type),
    };

    bareui_ladybird_push_context_menu(
        m_ui,
        view_id,
        static_cast<u8>(request.kind),
        request.is_editable,
        has_selection,
        link_str.characters(),
        image_str.characters(),
        can_view_source);
}

void BareUIHubConnection::view_tab_indicator_change(u64 view_id, WebView::TabIndicator indicator, bool visible)
{
    if (indicator != WebView::TabIndicator::PlayingAudio)
        return;
    auto& slot = ensure_view(view_id);
    slot.playing_audio = visible;
    bareui_ladybird_push_tab_audio(m_ui, view_id, slot.playing_audio, slot.is_muted);
}

void BareUIHubConnection::view_enter_tooltip_area(u64 view_id, ByteString tooltip)
{
    bareui_ladybird_push_tab_tooltip(m_ui, view_id, tooltip.characters());
}

void BareUIHubConnection::view_leave_tooltip_area(u64 view_id)
{
    bareui_ladybird_push_tab_tooltip(m_ui, view_id, "");
}

void BareUIHubConnection::view_content_blocking_change(u64 view_id, WebView::ContentBlockingSnapshot snapshot)
{
    bareui_ladybird_push_tab_blocking(
        m_ui,
        view_id,
        snapshot.enabled(),
        static_cast<u32>(snapshot.blocked_resources.size()));
}

void BareUIHubConnection::view_request_file_picker(u64 view_id, Web::HTML::FileFilter, Web::HTML::AllowMultipleFiles allow_multiple_files)
{
#ifdef AK_OS_WINDOWS
    bool allow_multiple = allow_multiple_files == Web::HTML::AllowMultipleFiles::Yes;
    std::thread([live = m_live_handle, view_id, allow_multiple] {
        std::vector<wchar_t> buffer(32768, L'\0');
        OPENFILENAMEW ofn {};
        ofn.lStructSize = sizeof(ofn);
        ofn.lpstrFilter = L"All Files (*.*)\0*.*\0";
        ofn.lpstrFile = buffer.data();
        ofn.nMaxFile = static_cast<DWORD>(buffer.size());
        ofn.lpstrTitle = allow_multiple ? L"Select files" : L"Select file";
        ofn.Flags = OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR
            | (allow_multiple ? OFN_ALLOWMULTISELECT : 0);

        Vector<ByteString> paths;
        if (GetOpenFileNameW(&ofn)) {
            auto wide_to_utf8 = [](wchar_t const* wide) -> ByteString {
                int len = WideCharToMultiByte(CP_UTF8, 0, wide, -1, nullptr, 0, nullptr, nullptr);
                if (len <= 1)
                    return {};
                std::vector<char> utf8(static_cast<size_t>(len), '\0');
                WideCharToMultiByte(CP_UTF8, 0, wide, -1, utf8.data(), len, nullptr, nullptr);
                return ByteString(utf8.data(), static_cast<size_t>(len - 1));
            };

            wchar_t const* p = buffer.data();
            auto first = wide_to_utf8(p);
            p += wcslen(p) + 1;
            if (*p == L'\0') {
                if (!first.is_empty())
                    paths.append(move(first));
            } else {
                while (*p != L'\0') {
                    auto name = wide_to_utf8(p);
                    if (!name.is_empty())
                        paths.append(LexicalPath::join(first, name).string());
                    p += wcslen(p) + 1;
                }
            }
        }

        if (live) {
            live->dispatch([view_id, paths = move(paths)](BareUIHubConnection& conn) {
                Vector<Web::HTML::SelectedFile> selected_files;
                for (auto const& path : paths) {
                    if (auto file = WebView::create_selected_file(path); !file.is_error())
                        selected_files.append(file.release_value());
                }
                conn.async_view_file_picker_closed(view_id, move(selected_files));
            });
        }
    }).detach();
#else
    (void)allow_multiple_files;
    async_view_file_picker_closed(view_id, {});
#endif
}

namespace {

struct CallbackContext {
    std::mutex mutex;
    std::shared_ptr<BareUIHubConnection::LiveHandle> live;

    template<typename Fn>
    void dispatch(Fn&& fn)
    {
        std::shared_ptr<BareUIHubConnection::LiveHandle> handle;
        {
            std::lock_guard lock(mutex);
            handle = live;
        }
        if (handle)
            handle->dispatch(forward<Fn>(fn));
    }
};

void cb_create_tab(void* user_data, char const* url)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data)) {
        auto u = url ? ByteString(url) : ByteString("about:newtab");
        ctx->dispatch([u = move(u)](BareUIHubConnection& conn) mutable { conn.ui_create_tab(move(u)); });
    }
}

void cb_close_tab(void* user_data, uint64_t view_id)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id](BareUIHubConnection& conn) { conn.ui_close_tab(view_id); });
}

void cb_select_tab(void* user_data, uint64_t view_id)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id](BareUIHubConnection& conn) { conn.ui_select_tab(view_id); });
}

void cb_load_url(void* user_data, uint64_t view_id, char const* url)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data); ctx && url) {
        ByteString u(url);
        ctx->dispatch([view_id, u = move(u)](BareUIHubConnection& conn) mutable { conn.ui_load_url(view_id, move(u)); });
    }
}

void cb_navigate(void* user_data, uint64_t view_id, uint8_t action)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id, action](BareUIHubConnection& conn) { conn.ui_navigate(view_id, action); });
}

void cb_resize(void* user_data, uint64_t view_id, uint32_t width, uint32_t height, float scale)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id, width, height, scale](BareUIHubConnection& conn) { conn.ui_resize(view_id, width, height, scale); });
}

void cb_mouse_move(void* user_data, uint64_t view_id, float x, float y)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id, x, y](BareUIHubConnection& conn) { conn.ui_mouse_move(view_id, x, y); });
}

void cb_mouse_down(void* user_data, uint64_t view_id, float x, float y, uint8_t button)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id, x, y, button](BareUIHubConnection& conn) { conn.ui_mouse_button(view_id, x, y, button, true); });
}

void cb_mouse_up(void* user_data, uint64_t view_id, float x, float y, uint8_t button)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id, x, y, button](BareUIHubConnection& conn) { conn.ui_mouse_button(view_id, x, y, button, false); });
}

void cb_wheel(void* user_data, uint64_t view_id, float x, float y, float dx, float dy)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id, x, y, dx, dy](BareUIHubConnection& conn) { conn.ui_wheel(view_id, x, y, dx, dy); });
}

void cb_key_event(void* user_data, uint64_t view_id, uint32_t key_code, bool is_down)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id, key_code, is_down](BareUIHubConnection& conn) { conn.ui_key_event(view_id, key_code, is_down); });
}

void cb_commit_text(void* user_data, uint64_t view_id, char const* text)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data); ctx && text) {
        ByteString t(text);
        ctx->dispatch([view_id, t = move(t)](BareUIHubConnection& conn) mutable { conn.ui_commit_text(view_id, move(t)); });
    }
}

void cb_mcp_toggle_pause(void* user_data, bool paused)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([paused](BareUIHubConnection& conn) { conn.ui_mcp_toggle_pause(paused); });
}

void cb_mcp_approval_answer(void* user_data, uint64_t view_id, uint64_t answer_id, bool allow)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id, answer_id, allow](BareUIHubConnection& conn) { conn.ui_mcp_approval_answer(view_id, answer_id, allow); });
}

void cb_mcp_toggle_enabled(void* user_data)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([](BareUIHubConnection& conn) { conn.ui_mcp_toggle_enabled(); });
}

void cb_zoom(void* user_data, uint64_t view_id, int8_t delta)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id, delta](BareUIHubConnection& conn) { conn.ui_zoom(view_id, delta); });
}

void cb_find_in_page(void* user_data, uint64_t view_id, char const* query, int8_t direction)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data)) {
        auto q = query ? ByteString(query) : ByteString {};
        ctx->dispatch([view_id, q = move(q), direction](BareUIHubConnection& conn) mutable { conn.ui_find_in_page(view_id, move(q), direction); });
    }
}

void cb_edit_action(void* user_data, uint64_t view_id, uint8_t action)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id, action](BareUIHubConnection& conn) { conn.ui_edit_action(view_id, action); });
}

void cb_set_tab_mcp_mode(void* user_data, uint64_t view_id, uint8_t mode)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id, mode](BareUIHubConnection& conn) { conn.ui_set_tab_mcp_mode(view_id, mode); });
}

void cb_permission_answer(void* user_data, uint64_t view_id, uint64_t answer_id, uint8_t outcome)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id, answer_id, outcome](BareUIHubConnection& conn) { conn.ui_permission_answer(view_id, answer_id, outcome); });
}

void cb_js_dialog_answer(void* user_data, uint64_t view_id, uint8_t kind, bool accepted, char const* response_text)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data)) {
        auto r = response_text ? ByteString(response_text) : ByteString {};
        ctx->dispatch([view_id, kind, accepted, r = move(r)](BareUIHubConnection& conn) mutable {
            conn.ui_js_dialog_answer(view_id, kind, accepted, move(r));
        });
    }
}

void cb_download_action(void* user_data, uint64_t download_id, uint8_t action)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([download_id, action](BareUIHubConnection& conn) { conn.ui_download_action(download_id, action); });
}

void cb_select_dropdown_answer(void* user_data, uint64_t view_id, bool accepted, uint32_t selected_item_id)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id, accepted, selected_item_id](BareUIHubConnection& conn) {
            conn.ui_select_dropdown_answer(view_id, accepted, selected_item_id);
        });
}

void cb_context_menu_action(void* user_data, uint64_t view_id, uint8_t action)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id, action](BareUIHubConnection& conn) { conn.ui_context_menu_action(view_id, action); });
}

void cb_toggle_mute(void* user_data, uint64_t view_id)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id](BareUIHubConnection& conn) { conn.ui_toggle_mute(view_id); });
}

void cb_create_tab_in_container(void* user_data, char const* url, char const* container_id)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data)) {
        auto u = url ? ByteString(url) : ByteString("about:newtab");
        auto cid = container_id ? ByteString(container_id) : ByteString {};
        ctx->dispatch([u = move(u), cid = move(cid)](BareUIHubConnection& conn) mutable {
            conn.ui_create_tab_in_container(move(u), move(cid));
        });
    }
}

void cb_create_container(void* user_data, char const* name, char const* color)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data); ctx && name) {
        ByteString n(name);
        auto c = color ? ByteString(color) : ByteString("blue");
        ctx->dispatch([n = move(n), c = move(c)](BareUIHubConnection& conn) mutable {
            conn.ui_create_container(move(n), move(c));
        });
    }
}

void cb_delete_container(void* user_data, char const* id)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data); ctx && id) {
        ByteString cid(id);
        ctx->dispatch([cid = move(cid)](BareUIHubConnection& conn) mutable { conn.ui_delete_container(move(cid)); });
    }
}

void cb_toggle_devtools(void* user_data)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([](BareUIHubConnection& conn) { conn.ui_toggle_devtools(); });
}

void cb_confirm_answer(void* user_data, uint64_t view_id, uint64_t answer_id, bool allow)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id, answer_id, allow](BareUIHubConnection& conn) { conn.ui_confirm_answer(view_id, answer_id, allow); });
}

void cb_color_picker_answer(void* user_data, uint64_t view_id, bool accepted, uint32_t rgb)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([view_id, accepted, rgb](BareUIHubConnection& conn) { conn.ui_color_picker_answer(view_id, accepted, rgb); });
}

void cb_date_picker_answer(void* user_data, uint64_t view_id, bool accepted, char const* picked_value)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data)) {
        auto v = picked_value ? ByteString(picked_value) : ByteString {};
        ctx->dispatch([view_id, accepted, v = move(v)](BareUIHubConnection& conn) mutable {
            conn.ui_date_picker_answer(view_id, accepted, move(v));
        });
    }
}

void cb_notification_action(void* user_data, uint64_t notification_id, uint8_t action)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([notification_id, action](BareUIHubConnection& conn) { conn.ui_notification_action(notification_id, action); });
}

void cb_quit(void* user_data)
{
    if (auto* ctx = static_cast<CallbackContext*>(user_data))
        ctx->dispatch([](BareUIHubConnection& conn) { conn.ui_request_quit(); });
}

#ifndef LADYBIRD_HUB_IN_OWN_PROCESS
class BareUIMCPAuditObserver final : public WebView::MCPAuditObserver {
public:
    BareUIMCPAuditObserver(BareUIAppHandle* ui, Hub::Application& hub)
        : m_ui(ui)
        , m_hub(hub)
    {
    }

    virtual void mcp_state_changed() override
    {
        auto const& entries = m_hub.mcp_audit_entries();
        if (entries.size() < m_seen_count)
            m_seen_count = 0;
        for (size_t i = m_seen_count; i < entries.size(); ++i) {
            auto const& entry = entries[i];
            auto tool = entry.tool_name.to_byte_string();
            auto outcome = entry.outcome.to_byte_string();
            auto origin = entry.origin.to_byte_string();
            auto detail = entry.detail.to_byte_string();
            bareui_ladybird_push_mcp_audit(
                m_ui,
                tool.characters(),
                outcome.characters(),
                origin.characters(),
                detail.characters());
        }
        m_seen_count = entries.size();
    }

private:
    BareUIAppHandle* m_ui { nullptr };
    Hub::Application& m_hub;
    size_t m_seen_count { 0 };
};
#endif

}

ErrorOr<int> run_bareui_browser(Main::Arguments arguments)
{
    CallbackContext cb_ctx;
    BareUICallbacks callbacks {
        .user_data = &cb_ctx,
        .on_create_tab = cb_create_tab,
        .on_close_tab = cb_close_tab,
        .on_select_tab = cb_select_tab,
        .on_load_url = cb_load_url,
        .on_navigate = cb_navigate,
        .on_resize = cb_resize,
        .on_mouse_move = cb_mouse_move,
        .on_mouse_down = cb_mouse_down,
        .on_mouse_up = cb_mouse_up,
        .on_wheel = cb_wheel,
        .on_key_event = cb_key_event,
        .on_commit_text = cb_commit_text,
        .on_mcp_toggle_pause = cb_mcp_toggle_pause,
        .on_mcp_approval_answer = cb_mcp_approval_answer,
        .on_mcp_toggle_enabled = cb_mcp_toggle_enabled,
        .on_zoom = cb_zoom,
        .on_find_in_page = cb_find_in_page,
        .on_edit_action = cb_edit_action,
        .on_set_tab_mcp_mode = cb_set_tab_mcp_mode,
        .on_permission_answer = cb_permission_answer,
        .on_js_dialog_answer = cb_js_dialog_answer,
        .on_download_action = cb_download_action,
        .on_select_dropdown_answer = cb_select_dropdown_answer,
        .on_context_menu_action = cb_context_menu_action,
        .on_toggle_mute = cb_toggle_mute,
        .on_create_tab_in_container = cb_create_tab_in_container,
        .on_create_container = cb_create_container,
        .on_delete_container = cb_delete_container,
        .on_toggle_devtools = cb_toggle_devtools,
        .on_confirm_answer = cb_confirm_answer,
        .on_color_picker_answer = cb_color_picker_answer,
        .on_date_picker_answer = cb_date_picker_answer,
        .on_notification_action = cb_notification_action,
        .on_quit = cb_quit,
    };

    BareUIAppHandle* ui_handle = bareui_ladybird_create(callbacks);
    if (!ui_handle)
        return Error::from_string_literal("Failed to allocate BareUI app handle");

    std::mutex ready_mutex;
    std::condition_variable ready_cv;
    bool ready = false;
    bool should_run_ui = false;
    Optional<Error> startup_error;

    std::thread hub_thread([&] {
        BareUIApplicationHost host;
        auto hub_or_error = Hub::Application::create(arguments, &host);
        if (hub_or_error.is_error()) {
            std::lock_guard lock(ready_mutex);
            startup_error = hub_or_error.release_error();
            ready = true;
            ready_cv.notify_one();
            return;
        }
        OwnPtr<Hub::Application> hub = hub_or_error.release_value();
        if (hub->should_exit_after_profile_coordination()) {
            std::lock_guard lock(ready_mutex);
            should_run_ui = false;
            ready = true;
            ready_cv.notify_one();
            return;
        }

#ifndef LADYBIRD_HUB_IN_OWN_PROCESS
        BareUIMCPAuditObserver audit_observer(ui_handle, *hub);
        hub->add_mcp_audit_observer(audit_observer);
#endif

        auto transports_or_error = IPC::TransportHandle::create_pair();
        if (transports_or_error.is_error()) {
            std::lock_guard lock(ready_mutex);
            startup_error = transports_or_error.release_error();
            ready = true;
            ready_cv.notify_one();
            return;
        }
        auto transports = transports_or_error.release_value();

        auto server_transport = transports.first.create_transport();
        auto client_transport = transports.second.create_transport();
        if (server_transport.is_error() || client_transport.is_error()) {
            std::lock_guard lock(ready_mutex);
            startup_error = Error::from_string_literal("Failed to create Hub UI IPC transports");
            ready = true;
            ready_cv.notify_one();
            return;
        }

        RefPtr<Hub::ConnectionFromUI> server_conn = Hub::ConnectionFromUI::construct(server_transport.release_value());
        RefPtr<BareUIHubConnection> client_conn = adopt_ref(*new BareUIHubConnection(client_transport.release_value(), ui_handle));
        client_conn->attach_hub_event_loop(&Core::EventLoop::current());

#ifdef LADYBIRD_HUB_IN_OWN_PROCESS
        auto init_state = client_conn->try_initialize();
        if (init_state.is_error()) {
            std::lock_guard lock(ready_mutex);
            startup_error = Error::from_string_literal("Failed to initialize Hub IPC connection");
            ready = true;
            ready_cv.notify_one();
            return;
        }
        client_conn->did_initialize();
        client_conn->async_notify_compositor_gpu_presentation_unavailable();
        auto state = init_state.release_value();

        if (state.mcp_enabled)
            bareui_ladybird_push_mcp_status(ui_handle, true, state.mcp_port.value_or(0), state.mcp_paused);
        if (state.devtools_enabled)
            bareui_ladybird_push_devtools_status(ui_handle, true, state.devtools_port.value_or(0));
        push_containers_vec(ui_handle, state.containers);

        if (state.urls.is_empty()) {
            client_conn->ui_create_tab("about:newtab");
        } else {
            for (size_t i = 0; i < state.urls.size(); ++i)
                client_conn->ui_create_tab(state.urls[i].serialize().to_byte_string());
        }
#else
        client_conn->did_initialize();
        client_conn->async_notify_compositor_gpu_presentation_unavailable();

        if (hub->mcp_enabled())
            bareui_ladybird_push_mcp_status(ui_handle, true, hub->mcp_port().value_or(0), hub->mcp_paused());
        if (hub->devtools_enabled()) {
            bareui_ladybird_push_devtools_status(
                ui_handle,
                true,
                WebView::Application::browser_options().devtools_port.value_or(0));
        }
        push_containers_vec(ui_handle, WebView::Application::container_store().list_containers());

        auto const& startup_urls = WebView::Application::browser_options().urls;
        if (startup_urls.is_empty()) {
            client_conn->ui_create_tab("about:newtab");
        } else {
            for (size_t i = 0; i < startup_urls.size(); ++i)
                client_conn->ui_create_tab(startup_urls[i].serialize().to_byte_string());
        }
#endif
        client_conn->async_ui_did_start();

        {
            std::lock_guard ctx_lock(cb_ctx.mutex);
            cb_ctx.live = client_conn->live_handle();
        }
        {
            std::lock_guard lock(ready_mutex);
            should_run_ui = true;
            ready = true;
            ready_cv.notify_one();
        }

        (void)Core::EventLoop::current().exec();

        {
            std::lock_guard ctx_lock(cb_ctx.mutex);
            cb_ctx.live.reset();
        }
        client_conn->attach_hub_event_loop(nullptr);
#ifndef LADYBIRD_HUB_IN_OWN_PROCESS
        hub->destroy_all_views();
#endif
        client_conn->transport().close();
        client_conn = nullptr;
#ifndef LADYBIRD_HUB_IN_OWN_PROCESS
        hub->remove_mcp_audit_observer(audit_observer);
        server_conn->detach_from_application();
        server_conn->transport().close();
        server_conn = nullptr;
        hub->detach_from_host();
        hub = nullptr;
#endif
    });

    {
        std::unique_lock lock(ready_mutex);
        ready_cv.wait(lock, [&] { return ready; });
    }

    if (startup_error.has_value()) {
        hub_thread.join();
        bareui_ladybird_destroy(ui_handle);
        return startup_error.release_value();
    }

    int rc = 0;
    if (should_run_ui) {
        rc = bareui_ladybird_run(ui_handle, "Ladybird (BareUI)", 1280, 800);
        cb_ctx.dispatch([](BareUIHubConnection& conn) { conn.ui_request_quit(); });
    }

    hub_thread.join();
    bareui_ladybird_destroy(ui_handle);
    return rc;
}

}
