/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <AK/CharacterTypes.h>
#include <AK/JsonArray.h>
#include <AK/Random.h>
#include <AK/RefCounted.h>
#include <AK/WeakPtr.h>
#include <LibWebView/HumanApprovalSession.h>

namespace WebView {

static constexpr i64 preparation_window_ms = 300000;
static constexpr i64 decision_window_ms = 60000;

static MCP::HumanApprovalReply failure(u32 status, StringView error)
{
    JsonObject body;
    body.set("error"sv, error);
    return { .status = status, .body = move(body) };
}

static bool private_cap_matches(Optional<String const&> const& presented, String const& expected)
{
    if (!presented.has_value() || presented->bytes().size() != expected.bytes().size())
        return false;
    u8 different = 0;
    for (size_t i = 0; i < expected.bytes().size(); ++i)
        different |= presented->bytes()[i] ^ expected.bytes()[i];
    return different == 0;
}

static bool same_scope(JsonObject const& expected, JsonObject const& binding)
{
    for (auto key : { "tab_id"sv, "container_id"sv, "origin"sv, "page_url"sv, "document_namespace_id"sv,
             "document_local_id"sv, "kind"sv, "operation_scope"sv, "dispatch_actor"sv, "dispatch_correlation"sv }) {
        auto a = expected.get(key);
        auto b = binding.get(key);
        if (!a.has_value() || !b.has_value() || !a->equals(*b))
            return false;
    }
    return true;
}

HumanApprovalSession::HumanApprovalSession(Backend backend)
    : m_backend(move(backend))
{
}

HumanApprovalSession::~HumanApprovalSession()
{
    close_all();
}

void HumanApprovalSession::event(Lease const& lease, StringView state)
{
    JsonObject output;
    output.set("lease_id"sv, lease.id);
    output.set("state"sv, state);
    output.set("expires_at_ms"sv, lease.expires_at_ms);
    if (lease.bound)
        output.set("binding"sv, lease.binding);
    if (!lease.frame.is_empty())
        output.set("frame"sv, lease.frame);
    m_backend.publish_event(lease.stream, move(output));
}

HumanApprovalSession::Lease* HumanApprovalSession::authenticated(JsonObject const& args)
{
    auto found = m_leases.get(args.get_string("lease_id"sv).value_or(String {}));
    if (!found.has_value())
        return nullptr;
    auto& lease = *found.value();
    if (!lease.closed && lease.expired(m_backend.unix_time_ms())) {
        finish(lease.id, "expired"sv, true);
        return nullptr;
    }
    // These values only arrive through the separately authenticated human role.
    // actor is the existing relay's authenticated account, never MCP arguments.
    if (lease.closed || args.get_string("actor"sv) != lease.actor || !private_cap_matches(args.get_string("lease_cap"sv), lease.cap)
        || args.get_string("stream_id"sv) != lease.stream)
        return nullptr;
    return &lease;
}

void HumanApprovalSession::finish(StringView id, StringView state, bool cancel_pending)
{
    auto item = m_leases.get(id);
    if (!item.has_value() || item.value()->closed)
        return;
    auto& lease = *item.value();
    lease.closed = true;
    lease.png.clear();
    lease.frame = {};
    lease.frame_cap = {};
    lease.frame_consumed = true;
    if (lease.expiry)
        lease.expiry->stop();
    event(lease, state); // Closed/neutral is pushed even while automation is paused.
    if (lease.bound) {
        JsonObject command;
        command.set("action"sv, "detach"sv);
        command.set("lease_id"sv, lease.id);
        command.set("binding"sv, lease.binding);
        m_backend.ui_command(*lease.binding.get_u64("tab_id"sv), move(command), [](auto) { });
    }
    auto cancel = move(lease.cancel);
    lease.current = {};
    if (cancel_pending && cancel)
        cancel();
}

void HumanApprovalSession::request(StringView action, JsonObject const& args, Complete complete)
{
    if (action == "arm"sv) {
        if (m_leases.size() >= 32) {
            // Only closed leases are removable; live capabilities are never evicted.
            m_leases.remove_all_matching([](auto const&, auto const& value) { return value->closed && (!value->command_deadline || !value->command_deadline->is_active()); });
            if (m_leases.size() >= 32) {
                complete(failure(429, "Too many human leases"sv));
                return;
            }
        }
        auto actor = args.get_string("actor"sv);
        auto stream = args.get_string("stream_id"sv);
        auto scope = m_backend.resolve_scope(args);
        if (!actor.has_value() || actor->is_empty() || actor->bytes().size() > 128 || !stream.has_value() || !scope.has_value()) {
            complete(failure(403, "Human scope unavailable"sv));
            return;
        }
        for (auto const& [_, existing] : m_leases) {
            if (!existing->closed && existing->expected.get_u64("tab_id"sv) == scope->get_u64("tab_id"sv)) {
                complete(failure(409, "A human lease already owns this tab"sv));
                return;
            }
        }
        auto lease = make<Lease>();
        lease->id = generate_random_uuid();
        lease->cap = MUST(String::formatted("{}{}", generate_random_uuid(), generate_random_uuid()));
        lease->actor = *actor;
        lease->stream = *stream;
        lease->expected = *scope;
        // Preparing the exact next operation can involve an event round-trip
        // through the client. This wait has no pixels or input authority and
        // must not consume the later Pending's original decision window.
        lease->expires_at_ms = UnixDateTime::now().milliseconds_since_epoch() + preparation_window_ms;
        lease->deadline = MonotonicTime::now() + AK::Duration::from_milliseconds(preparation_window_ms);
        auto id = lease->id;
        lease->expiry = Core::Timer::create_single_shot(AK::Duration::from_milliseconds(preparation_window_ms), [weak = make_weak_ptr(), id] { if (weak) weak->finish(id, "expired"sv, true); });
        lease->expiry->start();
        JsonObject result;
        result.set("lease_id"sv, id);
        result.set("lease_cap"sv, lease->cap);
        result.set("expected_scope"sv, lease->expected);
        result.set("state"sv, "armed"sv);
        result.set("expires_at_ms"sv, lease->expires_at_ms);
        m_leases.set(id, move(lease));
        complete({ .status = 201, .body = move(result) });
        return;
    }
    auto* lease = authenticated(args);
    if (!lease) {
        complete(failure(404, "Human lease unavailable"sv));
        return;
    }
    if (action == "close"sv) {
        auto id = lease->id;
        finish(id, "closed"sv, true);
        JsonObject result;
        result.set("closed"sv, true);
        complete({ .status = 200, .body = move(result) });
        return;
    }
    if (action == "present"sv) {
        auto kind = lease->expected.get_string("kind"sv);
        if (lease->bound || !m_backend.present || !kind.has_value() || !kind->is_one_of("site_permission_notifications"sv, "vault_entry"sv)) {
            complete(failure(409, "Native surface unavailable"sv));
            return;
        }
        m_backend.present(lease->expected, lease->id, move(complete));
        return;
    }
    if (!lease->bound || !lease->current || !lease->current()) {
        auto id = lease->id;
        if (lease->bound)
            finish(id, "revoked"sv, true);
        complete(failure(409, "No current native approval/frame"sv));
        return;
    }
    if (action == "frame"sv) {
        if (!lease->ui_ready || lease->png.is_empty() || !lease->frame.get_bool("valid"sv).value_or(false)) {
            complete(failure(409, "Frame invalidated; await native event"sv));
            return;
        }
        auto metadata = lease->frame;
        metadata.set("frame_cap"sv, lease->frame_cap);
        complete({ .status = 200, .body = move(metadata), .png = MUST(ByteBuffer::copy(lease->png.bytes())) });
        return;
    }
    auto interactive_input = action == "input"sv && lease->binding.get_string("kind"sv) == "vault_entry"sv;
    if ((!interactive_input && action != "click"sv) || !lease->ui_ready || lease->input_in_flight || lease->frame_consumed || lease->png.is_empty()
        || !private_cap_matches(args.get_string("frame_cap"sv), lease->frame_cap)
        || args.get_string("surface_generation"sv) != lease->frame.get_string("surface_generation"sv)
        || args.get_u64("frame_serial"sv) != lease->frame.get_u64("serial"sv)
        || args.get_u32("width"sv) != 800u || args.get_u32("height"sv) != 600u || args.get_u32("count"sv) != 1u
        || !args.get_i32("x"sv).has_value() || !args.get_i32("y"sv).has_value()) {
        complete(failure(409, "Stale or invalid human frame/input"sv));
        return;
    }
    auto id = lease->id;
    lease->frame_consumed = true; // Consumed before any asynchronous IPC.
    lease->click_dispatched = true;
    lease->input_in_flight = true;
    auto consumed_serial = *lease->frame.get_u64("serial"sv);
    bool recoverable_key = interactive_input && args.get_string("input_type"sv) == "key"sv;
    JsonObject command;
    command.set("action"sv, interactive_input ? "input"sv : "click"sv);
    command.set("lease_id"sv, id);
    command.set("binding"sv, lease->binding); // Never trust a binding from POST body.
    command.set("surface_generation"sv, *lease->frame.get_string("surface_generation"sv));
    command.set("frame_serial"sv, *lease->frame.get_u64("serial"sv));
    command.set("x"sv, *args.get_i32("x"sv));
    command.set("y"sv, *args.get_i32("y"sv));
    if (interactive_input) {
        for (auto key : { "input_type"sv, "keysym"sv, "shift"sv, "text"sv, "delta"sv })
            if (auto value = args.get(key); value.has_value())
                command.set(key, *value);
    }
    // A timeout or uncertain IPC response closes the lease, never retries input.
    struct PendingReply final : RefCounted<PendingReply> {
        explicit PendingReply(Complete cb)
            : callback(move(cb))
        {
        }
        Complete callback;
    };
    auto done = adopt_ref(*new PendingReply(move(complete)));
    lease->command_deadline = Core::Timer::create_single_shot(AK::Duration::from_seconds(5), [weak = make_weak_ptr(), id, done] {
        if (auto cb = move(done->callback)) {
            if (weak)
                weak->finish(id, "input-unconfirmed"sv, true);
            cb(failure(504, "Human input unconfirmed; do not retry"sv));
        }
    });
    lease->command_deadline->start();
    m_backend.ui_command(*lease->binding.get_u64("tab_id"sv), move(command), [weak = make_weak_ptr(), id, done, consumed_serial, recoverable_key](JsonObject result) mutable {
        if (!weak) {
            if (auto cb = move(done->callback))
                cb(failure(503, "Human broker unavailable"sv));
            return;
        }
        auto item = weak->m_leases.get(id);
        if (item.has_value() && item.value()->command_deadline)
            item.value()->command_deadline->stop();
        if (auto cb = move(done->callback)) {
            if (!result.get_bool("input_dispatched"sv).value_or(false)) {
                if (recoverable_key && result.get_bool("input_not_dispatched"sv).value_or(false) && item.has_value()
                    && !item.value()->closed && !item.value()->expired(weak->m_backend.unix_time_ms()) && item.value()->current && item.value()->current()
                    && item.value()->binding.get_string("kind"sv) == "vault_entry"sv) {
                    // Qt rejected the stale key before any event dispatch. The
                    // consumed frame remains unusable; only a strictly newer
                    // native image can authorize this queued intention.
                    auto& lease = *item.value();
                    lease.input_in_flight = false;
                    lease.click_dispatched = false;
                    lease.frame_consumed = true;
                    if (lease.frame.get_u64("serial"sv).value_or(0) > consumed_serial
                        && lease.frame.get_bool("valid"sv).value_or(false) && !lease.png.is_empty()) {
                        lease.frame_consumed = false;
                        weak->event(lease, "frame"sv);
                    }
                    cb(failure(409, "Stale or invalid human frame/input"sv));
                    return;
                }
                weak->finish(id, "input-rejected"sv, true);
                cb(failure(409, "Native scoped input rejected"sv));
            } else {
                JsonObject output;
                output.set("input_dispatched"sv, true);
                output.set("operation_success_not_asserted"sv, true);
                // Only the native surface may classify an input as navigation.
                // A button in the original decision set still consumes the
                // entire decision capability, even if another Paint arrives.
                auto navigation = result.get_bool("navigation_dispatched"sv).value_or(false);
                auto interactive = result.get_bool("interactive_input_dispatched"sv).value_or(false)
                    && item.has_value() && item.value()->binding.get_string("kind"sv) == "vault_entry"sv;
                if ((navigation || interactive) && item.has_value() && !item.value()->closed) {
                    auto& lease = *item.value();
                    lease.input_in_flight = false;
                    lease.click_dispatched = false;
                    lease.frame_consumed = true;
                    output.set(navigation ? "navigation_dispatched"sv : "interactive_input_dispatched"sv, true);
                    // Paint can cross this ACK in flight. Reuse only a strictly
                    // newer native frame, never the frame that authorized input.
                    if (lease.frame.get_u64("serial"sv).value_or(0) > consumed_serial
                        && lease.frame.get_bool("valid"sv).value_or(false) && !lease.png.is_empty()) {
                        lease.frame_consumed = false;
                        weak->event(lease, "frame"sv);
                    }
                }
                cb({ .status = 200, .body = move(output) });
            }
        }
    });
}

void HumanApprovalSession::register_pending(JsonObject& binding, Function<bool()> current, Function<void()> cancel)
{
    for (auto& [_, lease] : m_leases) {
        if (!lease->closed && lease->expired(m_backend.unix_time_ms())) {
            finish(lease->id, "expired"sv, true);
            continue;
        }
        if (lease->closed || lease->bound || !same_scope(lease->expected, binding))
            continue;
        auto now = UnixDateTime::now().milliseconds_since_epoch();
        auto window = binding.get_string("kind"sv) == "vault_entry"sv ? preparation_window_ms : decision_window_ms;
        lease->expires_at_ms = min(lease->expires_at_ms, now + window);
        if (auto native_expiry = binding.get_integer<i64>("expires_at_ms"sv); native_expiry.has_value())
            lease->expires_at_ms = min(lease->expires_at_ms, *native_expiry);
        auto remaining = AK::Duration::from_milliseconds(max<i64>(0, lease->expires_at_ms - now));
        lease->deadline = min(lease->deadline, MonotonicTime::now() + remaining);
        // Only narrow: no renewal of the arm, native Pending, actor or stream.
        // Matched, paired, the widget and input use the same bounded deadline.
        binding.set("expires_at_ms"sv, lease->expires_at_ms);
        lease->binding = binding;
        lease->current = move(current);
        lease->cancel = move(cancel);
        lease->bound = true; // Exactly the next matching native Pending, once.
        if (lease->expired(m_backend.unix_time_ms())) {
            finish(lease->id, "expired"sv, true);
            return;
        }
        lease->expiry->restart(max(AK::Duration::from_milliseconds(0), lease->deadline - MonotonicTime::now()));
        event(*lease, "matched"sv);
        return;
    }
}

void HumanApprovalSession::ui_bound(JsonObject const& binding)
{
    for (auto& [_, lease] : m_leases) {
        if (!lease->closed && lease->expired(m_backend.unix_time_ms())) {
            finish(lease->id, "expired"sv, true);
            continue;
        }
        if (lease->closed || !lease->bound || lease->ui_ready
            || binding.get_string("request_id"sv) != lease->binding.get_string("request_id"sv)
            || binding.get_string("browser_generation"sv) != lease->binding.get_string("browser_generation"sv)
            || !same_scope(lease->expected, binding) || !binding.get_u64("answer_id"sv).has_value())
            continue;
        lease->binding = binding;
        auto id = lease->id;
        JsonObject command;
        command.set("action"sv, "attach"sv);
        command.set("lease_id"sv, id);
        command.set("binding"sv, binding);
        // Mark before sending; Qt emits the initial invalid/valid frame during attach.
        lease->ui_ready = true;
        event(*lease, "paired"sv);
        if (lease->closed || !lease->current || !lease->current())
            return;
        m_backend.ui_command(*binding.get_u64("tab_id"sv), move(command), [weak = make_weak_ptr(), id](JsonObject result) {
            if (weak && !result.get_bool("attached"sv).value_or(false))
                weak->finish(id, "ui-unavailable"sv, true);
        });
        return;
    }
}

void HumanApprovalSession::ui_frame(StringView id, JsonObject const& binding, JsonObject frame, ByteBuffer png)
{
    auto item = m_leases.get(id);
    if (!item.has_value())
        return;
    auto& lease = *item.value();
    if (!lease.closed && lease.expired(m_backend.unix_time_ms())) {
        finish(id, "expired"sv, true);
        return;
    }
    if (lease.closed || !lease.bound || !lease.ui_ready || !JsonValue { binding }.equals(JsonValue { lease.binding }))
        return;
    if (!lease.current || !lease.current()) {
        finish(id, "revoked"sv, true);
        return;
    }
    if (frame.get_bool("terminal"sv).value_or(false)) {
        finish(id, "surface-ended"sv, true);
        return;
    }
    auto serial = frame.get_u64("serial"sv);
    if (!serial.has_value() || *serial <= lease.frame.get_u64("serial"sv).value_or(0))
        return;
    lease.png.clear();
    lease.frame_cap = {};
    lease.frame = move(frame);
    if (!lease.frame.get_bool("valid"sv).value_or(false)) {
        event(lease, "invalidated"sv);
        return;
    }
    if (png.is_empty() || png.size() > 3 * 1024 * 1024 || !lease.frame.get_string("surface_generation"sv).has_value()) {
        finish(id, "invalid-frame"sv, true);
        return;
    }
    auto generation = *lease.frame.get_string("surface_generation"sv);
    if (generation.is_empty() || generation.bytes().size() > 128) {
        finish(id, "invalid-frame"sv, true);
        return;
    }
    for (auto ch : generation.bytes())
        if (!is_ascii_alphanumeric(ch) && ch != '-' && ch != '_') {
            finish(id, "invalid-frame"sv, true);
            return;
        }
    auto rect = lease.frame.get_array("dialog_rect"sv);
    if (!rect.has_value() || rect->size() != 4) {
        finish(id, "invalid-frame"sv, true);
        return;
    }
    for (auto const& value : rect->values())
        if (!value.get_integer<i32>().has_value()) {
            finish(id, "invalid-frame"sv, true);
            return;
        }
    auto x = rect->at(0).as_integer<i32>();
    auto y = rect->at(1).as_integer<i32>();
    auto width = rect->at(2).as_integer<i32>();
    auto height = rect->at(3).as_integer<i32>();
    if (x < 0 || y < 0 || width <= 0 || height <= 0 || x > 800 - width || y > 600 - height) {
        finish(id, "invalid-frame"sv, true);
        return;
    }
    lease.png = move(png);
    lease.frame_consumed = lease.click_dispatched || lease.input_in_flight;
    lease.frame_cap = MUST(String::formatted("{}{}", generate_random_uuid(), generate_random_uuid()));
    // Once any click is dispatched no new painted frame can authorize a retry.
    event(lease, "frame"sv);
}

void HumanApprovalSession::pending_finished(StringView request_id, bool approved)
{
    Vector<String> ids;
    for (auto const& [id, lease] : m_leases)
        if (!lease->closed && lease->binding.get_string("request_id"sv) == request_id)
            ids.append(id);
    for (auto const& id : ids) {
        auto item = m_leases.get(id);
        if (!item.has_value() || item.value()->closed)
            continue;
        auto state = approved ? "decision-approved"sv : "decision-denied"sv;
        if (!approved && item.value()->expired(m_backend.unix_time_ms()))
            state = "expired"sv;
        finish(id, state, false);
    }
}

void HumanApprovalSession::stream_closed(StringView stream)
{
    Vector<String> ids;
    for (auto const& [id, lease] : m_leases)
        if (!lease->closed && lease->stream == stream)
            ids.append(id);
    for (auto const& id : ids)
        finish(id, "channel-closed"sv, true);
}

void HumanApprovalSession::revalidate()
{
    Vector<String> invalid;
    for (auto const& [id, lease] : m_leases) {
        if (lease->closed)
            continue;
        if (lease->bound) {
            if (!lease->current || !lease->current())
                invalid.append(id);
        } else {
            auto query = lease->expected;
            query.set("actor"sv, lease->actor);
            auto current = m_backend.resolve_scope(query);
            if (!current.has_value() || !same_scope(lease->expected, *current))
                invalid.append(id);
        }
    }
    for (auto const& id : invalid)
        finish(id, "revoked"sv, true);
}

bool HumanApprovalSession::binding_is_current(JsonObject const& binding) const
{
    for (auto const& [_, lease] : m_leases)
        if (!lease->closed && lease->bound && !lease->expired(m_backend.unix_time_ms()) && lease->current && lease->current()
            && JsonValue { lease->binding }.equals(JsonValue { binding }))
            return true;
    return false;
}

bool HumanApprovalSession::claim_vault_view(JsonObject const& binding, u64 id)
{
    if (binding.get_string("kind"sv) != "vault_entry"sv || !binding_is_current(binding))
        return false;
    for (auto& [_, lease] : m_leases) {
        if (JsonValue { lease->binding }.equals(JsonValue { binding })) {
            if (lease->vault_view_id.has_value())
                return false;
            lease->vault_view_id = id;
            return true;
        }
    }
    return false;
}

bool HumanApprovalSession::vault_view_is_current(JsonObject const& binding, u64 id) const
{
    if (!binding_is_current(binding))
        return false;
    for (auto const& [_, lease] : m_leases)
        if (lease->vault_view_id == id && JsonValue { lease->binding }.equals(JsonValue { binding }))
            return true;
    return false;
}

void HumanApprovalSession::close_all()
{
    Vector<String> ids;
    for (auto const& [id, lease] : m_leases)
        if (!lease->closed)
            ids.append(id);
    for (auto const& id : ids)
        finish(id, "closed"sv, true);
}

}
