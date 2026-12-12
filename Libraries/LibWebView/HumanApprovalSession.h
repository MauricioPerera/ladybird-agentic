/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#pragma once

#include <AK/Function.h>
#include <AK/HashMap.h>
#include <AK/JsonObject.h>
#include <AK/Noncopyable.h>
#include <AK/OwnPtr.h>
#include <AK/Time.h>
#include <AK/Weakable.h>
#include <AK/kmalloc.h>
#include <LibCore/Timer.h>
#include <LibMCP/MCPDelegate.h>
#include <LibWebView/Export.h>

namespace WebView {

// Private human-role state; not an MCP tool, resource, page interface or receiver.
// Native scope and UI callbacks are supplied by Application/Hub, never the model.
class WEBVIEW_API HumanApprovalSession : public Weakable<HumanApprovalSession> {
    AK_MAKE_NONCOPYABLE(HumanApprovalSession);

public:
    AK_ALLOC_WITH_KMALLOC;
    using Reply = MCP::HumanApprovalReply;
    using Complete = Function<void(Reply)>;
    struct Backend {
        Function<Optional<JsonObject>(JsonObject const&)> resolve_scope;
        Function<void(u64, JsonObject, Function<void(JsonObject)>)> ui_command;
        Function<void(JsonObject, String lease_id, Complete)> present;
        Function<void(StringView, JsonObject)> publish_event;
        // Trusted local clock seam for lifecycle tests; never a protocol argument.
        Function<i64()> unix_time_ms { [] { return UnixDateTime::now().milliseconds_since_epoch(); } };
    };
    explicit HumanApprovalSession(Backend);
    ~HumanApprovalSession();
    void request(StringView action, JsonObject const&, Complete);
    void register_pending(JsonObject& binding, Function<bool()> current, Function<void()> cancel);
    void ui_bound(JsonObject const& binding);
    void ui_frame(StringView lease_id, JsonObject const& binding, JsonObject metadata, ByteBuffer png);
    void pending_finished(StringView request_id, bool approved);
    void stream_closed(StringView stream_id);
    void close_all();
    void revalidate();
    bool binding_is_current(JsonObject const&) const;
    bool claim_vault_view(JsonObject const&, u64 owned_view_id);
    bool vault_view_is_current(JsonObject const&, u64 owned_view_id) const;

private:
    struct Lease {
        AK_ALLOC_WITH_KMALLOC;
        String id;
        String cap;
        String actor;
        String stream;
        i64 expires_at_ms { 0 };
        MonotonicTime deadline { MonotonicTime::now() + AK::Duration::from_seconds(60) };
        bool expired(i64 unix_time_ms) const { return MonotonicTime::now() >= deadline || unix_time_ms >= expires_at_ms; }
        JsonObject expected;
        JsonObject binding;
        JsonObject frame;
        ByteBuffer png;
        String frame_cap;
        RefPtr<Core::Timer> expiry;
        RefPtr<Core::Timer> command_deadline;
        Function<bool()> current;
        Function<void()> cancel;
        bool bound { false };
        bool ui_ready { false };
        bool frame_consumed { true };
        bool click_dispatched { false };
        bool input_in_flight { false };
        Optional<u64> vault_view_id;
        bool closed { false };
    };
    Lease* authenticated(JsonObject const&);
    void finish(StringView lease_id, StringView state, bool cancel_pending);
    void event(Lease const&, StringView state);
    Backend m_backend;
    HashMap<String, NonnullOwnPtr<Lease>> m_leases;
};

}
