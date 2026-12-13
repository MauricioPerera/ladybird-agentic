/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

// Real broker state with explicit native/UI backend doubles, not Qt/relay E2E.
#include <AK/JsonArray.h>
#include <LibCore/EventLoop.h>
#include <LibTest/TestCase.h>
#include <LibWebView/HumanApprovalSession.h>
#include <LibWebView/Vault/VaultTypes.h>

namespace {

static JsonObject native_scope()
{
    JsonObject value;
    value.set("tab_id"sv, 7);
    value.set("container_id"sv, "qa"sv);
    value.set("origin"sv, "https://fixture.example"sv);
    value.set("page_url"sv, "https://fixture.example/page"sv);
    value.set("document_namespace_id"sv, 1);
    value.set("document_local_id"sv, 17);
    value.set("kind"sv, "upload_file"sv);
    value.set("operation_scope"sv, "page"sv);
    value.set("dispatch_actor"sv, "actor-a"sv);
    value.set("dispatch_correlation"sv, "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"sv);
    return value;
}

struct Fixture {
    Core::EventLoop loop;
    JsonObject expected { native_scope() };
    Vector<JsonObject> events;
    size_t attaches { 0 };
    size_t clicks { 0 };
    size_t cancels { 0 };
    size_t detaches { 0 };
    bool native_current { true };
    bool navigate { false };
    bool stale_input_frame { false };
    Optional<i64> unix_time;
    WebView::HumanApprovalSession session;

    Fixture()
        : session(WebView::HumanApprovalSession::Backend {
              .resolve_scope = [this](auto const&) -> Optional<JsonObject> { return expected; },
              .ui_command = [this](u64 tab, JsonObject command, Function<void(JsonObject)> reply) {
                  EXPECT_EQ(tab, 7u);
                  JsonObject result;
                  if (command.get_string("action"sv) == "attach"sv) { ++attaches; result.set("attached"sv, true); }
                  if (command.get_string("action"sv) == "detach"sv) { ++detaches; result.set("detached"sv, true); }
                  if (command.get_string("action"sv) == "click"sv) { ++clicks; result.set("input_dispatched"sv, true); if (navigate) result.set("navigation_dispatched"sv, true); }
                  if (command.get_string("action"sv) == "input"sv) {
                      ++clicks;
                      result.set("input_dispatched"sv, !stale_input_frame);
                      result.set(stale_input_frame ? "input_not_dispatched"sv : "interactive_input_dispatched"sv, true);
                  }
                  reply(move(result)); },
              .present = {}, // These tests bind an explicit synthetic Pending.
              .publish_event = [this](StringView, JsonObject event) { events.append(move(event)); },
              .unix_time_ms = [this] { return unix_time.value_or(UnixDateTime::now().milliseconds_since_epoch()); },
          })
    {
    }

    MCP::HumanApprovalReply request(StringView action, JsonObject args)
    {
        Optional<MCP::HumanApprovalReply> result;
        session.request(action, args, [&](auto output) { result = move(output); });
        VERIFY(result.has_value());
        return result.release_value();
    }

    JsonObject arm()
    {
        JsonObject input;
        input.set("actor"sv, "actor-a"sv);
        input.set("stream_id"sv, "stream-a"sv);
        auto result = request("arm"sv, move(input));
        VERIFY(result.status == 201);
        EXPECT(result.body.get_integer<i64>("expires_at_ms"sv).has_value());
        EXPECT(*result.body.get_integer<i64>("expires_at_ms"sv) > UnixDateTime::now().milliseconds_since_epoch());
        auto auth = result.body;
        auth.set("actor"sv, "actor-a"sv);
        auth.set("stream_id"sv, "stream-a"sv);
        return auth;
    }

    JsonObject pending()
    {
        auto value = expected;
        value.set("request_id"sv, "pending-a"sv);
        value.set("browser_generation"sv, "browser-a"sv);
        return value;
    }

    void register_pending(JsonObject& value)
    {
        session.register_pending(value, [this] { return native_current; }, [this] { ++cancels; });
    }

    JsonObject bind_and_frame(JsonObject const& auth)
    {
        auto binding = pending();
        register_pending(binding);
        binding.set("answer_id"sv, 19);
        session.ui_bound(binding);
        JsonObject frame;
        frame.set("serial"sv, 1);
        frame.set("surface_generation"sv, "surface-a"sv);
        frame.set("valid"sv, true);
        frame.set("terminal"sv, false);
        JsonArray rect;
        rect.must_append(0);
        rect.must_append(0);
        rect.must_append(800);
        rect.must_append(600);
        frame.set("dialog_rect"sv, move(rect));
        session.ui_frame(*auth.get_string("lease_id"sv), binding, move(frame), MUST(ByteBuffer::copy("synthetic native PNG fixture"sv.bytes())));
        return binding;
    }
};

}

TEST_CASE(human_close_before_ui_attach_detaches_its_exact_bound_presentation)
{
    Fixture fixture;
    auto auth = fixture.arm();
    auto binding = fixture.pending();
    fixture.register_pending(binding);
    EXPECT_EQ(fixture.request("close"sv, auth).status, 200u);
    EXPECT_EQ(fixture.detaches, 1u);
    EXPECT_EQ(fixture.cancels, 1u);
    binding.set("answer_id"sv, 19);
    fixture.session.ui_bound(binding); // Late UI response cannot resurrect it.
    EXPECT_EQ(fixture.attaches, 0u);
    EXPECT(!fixture.session.binding_is_current(binding));
}

TEST_CASE(human_vault_scope_excludes_global_multi_origin_and_other_profile_credentials)
{
    WebView::VaultCredential credential;
    credential.id = "synthetic"_string;
    credential.container_id = "qa"_string;
    credential.allowed_origins.append("https://fixture.example"_string);
    EXPECT(WebView::vault_credential_matches_human_scope(credential, "qa"sv, "https://fixture.example"sv));
    credential.enabled = false;
    EXPECT(WebView::vault_credential_matches_human_scope(credential, "qa"sv, "https://fixture.example"sv));
    EXPECT(!WebView::vault_credential_matches_human_scope(credential, "other"sv, "https://fixture.example"sv));
    EXPECT(!WebView::vault_credential_matches_human_scope(credential, "qa"sv, "https://other.example"sv));
    credential.allowed_origins.append("https://other.example"_string);
    EXPECT(!WebView::vault_credential_matches_human_scope(credential, "qa"sv, "https://fixture.example"sv));
    credential.allowed_origins.take_last();
    credential.container_id = {};
    EXPECT(!WebView::vault_credential_matches_human_scope(credential, "qa"sv, "https://fixture.example"sv));
    credential.allowed_origins.clear();
    EXPECT(!WebView::vault_credential_matches_human_scope(credential, ""sv, ""sv));
}

TEST_CASE(human_vault_lease_cannot_retarget_or_bind_a_second_owned_view)
{
    Fixture fixture;
    fixture.expected.set("kind"sv, "vault_entry"sv);
    auto auth = fixture.arm();
    auto binding = fixture.bind_and_frame(auth);
    EXPECT(fixture.session.claim_vault_view(binding, 41));
    EXPECT(fixture.session.vault_view_is_current(binding, 41));
    EXPECT(!fixture.session.claim_vault_view(binding, 42));
    EXPECT(!fixture.session.vault_view_is_current(binding, 42));
    auto other = binding;
    other.set("container_id"sv, "other"sv);
    EXPECT(!fixture.session.vault_view_is_current(other, 41));
    EXPECT_EQ(fixture.request("close"sv, auth).status, 200u);
    EXPECT(!fixture.session.vault_view_is_current(binding, 41));
    EXPECT(!fixture.session.claim_vault_view(binding, 41));
}

TEST_CASE(human_broker_pending_binding_cannot_extend_the_earlier_arm_deadline)
{
    Fixture fixture;
    auto auth = fixture.arm();
    auto armed_expiry = *auth.get_integer<i64>("expires_at_ms"sv);
    auto binding = fixture.pending();
    binding.set("expires_at_ms"sv, armed_expiry + 3000);
    auto before = UnixDateTime::now().milliseconds_since_epoch();
    fixture.register_pending(binding);
    auto narrowed = *binding.get_integer<i64>("expires_at_ms"sv);
    EXPECT(narrowed <= armed_expiry);
    EXPECT(narrowed <= UnixDateTime::now().milliseconds_since_epoch() + 60000);
    EXPECT(narrowed >= before + 59000);
    auto matched = fixture.events.last();
    EXPECT_EQ(matched.get_string("state"sv), "matched"sv);
    EXPECT_EQ(matched.get_object("binding"sv)->get_integer<i64>("expires_at_ms"sv), narrowed);
    binding.set("answer_id"sv, 19);
    fixture.session.ui_bound(binding);
    EXPECT_EQ(fixture.attaches, 1u);
    EXPECT_EQ(fixture.events.last().get_object("binding"sv)->get_integer<i64>("expires_at_ms"sv), narrowed);
}

TEST_CASE(human_preparation_wait_does_not_consume_the_native_decision_window)
{
    Fixture fixture;
    auto auth = fixture.arm();
    auto armed_expiry = *auth.get_integer<i64>("expires_at_ms"sv);
    auto now = UnixDateTime::now().milliseconds_since_epoch();
    EXPECT(armed_expiry >= now + 299000);
    EXPECT(armed_expiry <= now + 300000);
    // Preparation alone grants neither a frame nor input authority.
    EXPECT_EQ(fixture.request("frame"sv, auth).status, 409u);
    EXPECT_EQ(fixture.request("click"sv, auth).status, 409u);
    EXPECT_EQ(fixture.attaches, 0u);
    EXPECT_EQ(fixture.clicks, 0u);
    auto binding = fixture.pending();
    auto decision_expiry = UnixDateTime::now().milliseconds_since_epoch() + 60000;
    binding.set("expires_at_ms"sv, decision_expiry);
    fixture.register_pending(binding);
    EXPECT_EQ(binding.get_integer<i64>("expires_at_ms"sv), decision_expiry);
    EXPECT_EQ(fixture.events.last().get_integer<i64>("expires_at_ms"sv), decision_expiry);
}

TEST_CASE(human_broker_retains_a_pending_deadline_shorter_than_the_arm)
{
    Fixture fixture;
    auto auth = fixture.arm();
    auto shorter = UnixDateTime::now().milliseconds_since_epoch() + 3000;
    auto binding = fixture.pending();
    binding.set("expires_at_ms"sv, shorter);
    fixture.register_pending(binding);
    EXPECT_EQ(binding.get_integer<i64>("expires_at_ms"sv), shorter);
    EXPECT_EQ(fixture.events.last().get_integer<i64>("expires_at_ms"sv), shorter);
    EXPECT_EQ(fixture.events.last().get_object("binding"sv)->get_integer<i64>("expires_at_ms"sv), shorter);
}

TEST_CASE(human_expired_pending_callback_is_not_reported_as_a_user_denial)
{
    Fixture fixture;
    auto auth = fixture.arm();
    auto binding = fixture.pending();
    auto expiry = UnixDateTime::now().milliseconds_since_epoch() + 3000;
    binding.set("expires_at_ms"sv, expiry);
    fixture.register_pending(binding);
    fixture.unix_time = expiry;
    // The normal native Pending callback can run before the lease's queued
    // expiry timer. Its already elapsed deadline still determines the result.
    fixture.session.pending_finished("pending-a"sv, false);
    EXPECT_EQ(fixture.events.last().get_string("state"sv).value_or(String {}), "expired"sv);
    EXPECT_EQ(fixture.cancels, 0u); // Pending already finished; never cancel it again.
    EXPECT_EQ(fixture.request("frame"sv, auth).status, 404u);
}

TEST_CASE(human_already_expired_pending_is_cancelled_once_without_a_negative_timer)
{
    Fixture fixture;
    auto auth = fixture.arm();
    auto binding = fixture.pending();
    binding.set("expires_at_ms"sv, UnixDateTime::now().milliseconds_since_epoch() - 1);
    fixture.register_pending(binding);
    EXPECT_EQ(fixture.events.last().get_string("state"sv).value_or(String {}), "expired"sv);
    EXPECT_EQ(fixture.cancels, 1u);
    fixture.session.pending_finished("pending-a"sv, false);
    EXPECT_EQ(fixture.cancels, 1u);
    EXPECT_EQ(fixture.request("frame"sv, auth).status, 404u);
}

TEST_CASE(human_broker_never_pairs_missing_or_other_client_correlation)
{
    Fixture fixture;
    auto auth = fixture.arm();
    auto wrong = fixture.pending();
    wrong.remove("dispatch_correlation"sv);
    fixture.register_pending(wrong);
    wrong = fixture.pending();
    wrong.set("dispatch_correlation"sv, "other-correlation"sv);
    fixture.register_pending(wrong);
    wrong = fixture.pending();
    wrong.set("dispatch_actor"sv, "actor-b"sv);
    fixture.register_pending(wrong);
    wrong.set("answer_id"sv, 19);
    fixture.session.ui_bound(wrong);
    EXPECT_EQ(fixture.attaches, 0u);
    EXPECT_EQ(fixture.request("frame"sv, auth).status, 409u);
    auto correct = fixture.bind_and_frame(auth);
    EXPECT_EQ(fixture.attaches, 1u);
    EXPECT_EQ(fixture.request("frame"sv, auth).status, 200u);
}

TEST_CASE(human_broker_profile_document_origin_and_nonce_are_not_substitutable)
{
    Fixture fixture;
    auto auth = fixture.arm();
    for (auto key : { "container_id"sv, "origin"sv, "page_url"sv, "kind"sv, "operation_scope"sv }) {
        auto wrong = fixture.pending();
        wrong.set(key, "different"sv);
        fixture.register_pending(wrong);
    }
    for (auto key : { "tab_id"sv, "document_namespace_id"sv, "document_local_id"sv }) {
        auto wrong = fixture.pending();
        wrong.set(key, 99);
        fixture.register_pending(wrong);
    }
    EXPECT_EQ(fixture.attaches, 0u);
    auto correct = fixture.pending();
    fixture.register_pending(correct);
    auto wrong = correct;
    wrong.set("request_id"sv, "pending-b"sv);
    wrong.set("answer_id"sv, 19);
    fixture.session.ui_bound(wrong);
    EXPECT_EQ(fixture.attaches, 0u);
    correct.set("answer_id"sv, 19);
    fixture.session.ui_bound(correct);
    EXPECT_EQ(fixture.attaches, 1u);
}

TEST_CASE(human_broker_private_caps_and_frame_replay_gate_exactly_one_input)
{
    Fixture fixture;
    auto auth = fixture.arm();
    fixture.bind_and_frame(auth);
    for (auto key : { "actor"sv, "stream_id"sv, "lease_cap"sv, "lease_id"sv }) {
        auto wrong = auth;
        wrong.set(key, "wrong"sv);
        EXPECT_EQ(fixture.request("frame"sv, wrong).status, 404u);
    }
    auto frame = fixture.request("frame"sv, auth);
    auto click = auth;
    click.set("frame_cap"sv, *frame.body.get_string("frame_cap"sv));
    click.set("frame_serial"sv, *frame.body.get_u64("serial"sv));
    click.set("surface_generation"sv, *frame.body.get_string("surface_generation"sv));
    click.set("x"sv, 300);
    click.set("y"sv, 400);
    click.set("width"sv, 800);
    click.set("height"sv, 600);
    click.set("count"sv, 1);
    auto stale = click;
    stale.set("frame_serial"sv, 2);
    EXPECT_EQ(fixture.request("click"sv, stale).status, 409u);
    EXPECT_EQ(fixture.clicks, 0u);
    EXPECT_EQ(fixture.request("click"sv, click).status, 200u);
    EXPECT_EQ(fixture.request("click"sv, click).status, 409u);
    EXPECT_EQ(fixture.clicks, 1u);
}

TEST_CASE(human_native_detail_navigation_requires_another_frame_before_deciding)
{
    Fixture fixture;
    auto auth = fixture.arm();
    auto binding = fixture.bind_and_frame(auth);
    auto make_click = [&](JsonObject const& frame) {
        auto input = auth;
        input.set("frame_cap"sv, *frame.get_string("frame_cap"sv));
        input.set("frame_serial"sv, *frame.get_u64("serial"sv));
        input.set("surface_generation"sv, *frame.get_string("surface_generation"sv));
        input.set("x"sv, 300);
        input.set("y"sv, 400);
        input.set("width"sv, 800);
        input.set("height"sv, 600);
        input.set("count"sv, 1);
        return input;
    };
    auto first = fixture.request("frame"sv, auth).body;
    auto click = make_click(first);
    fixture.navigate = true;
    EXPECT(fixture.request("click"sv, click).body.get_bool("navigation_dispatched"sv).value_or(false));
    EXPECT_EQ(fixture.request("click"sv, click).status, 409u);
    auto newer = first;
    newer.set("serial"sv, 2);
    fixture.session.ui_frame(*auth.get_string("lease_id"sv), binding, move(newer), MUST(ByteBuffer::copy("next synthetic PNG"sv.bytes())));
    auto next = make_click(fixture.request("frame"sv, auth).body);
    fixture.navigate = false;
    EXPECT_EQ(fixture.request("click"sv, next).status, 200u);
    auto after_decision = first;
    after_decision.set("serial"sv, 3);
    fixture.session.ui_frame(*auth.get_string("lease_id"sv), binding, move(after_decision), MUST(ByteBuffer::copy("paint after decision"sv.bytes())));
    EXPECT_EQ(fixture.request("click"sv, make_click(fixture.request("frame"sv, auth).body)).status, 409u);
    EXPECT_EQ(fixture.clicks, 2u);
    EXPECT_EQ(fixture.cancels, 0u);
}

TEST_CASE(human_vault_predispatch_frame_rejection_preserves_lease_but_never_reuses_frame)
{
    Fixture fixture;
    fixture.expected.set("kind"sv, "vault_entry"sv);
    auto auth = fixture.arm();
    auto binding = fixture.bind_and_frame(auth);
    auto first = fixture.request("frame"sv, auth).body;
    auto make_input = [&](JsonObject const& frame) {
        auto input = auth;
        input.set("frame_cap"sv, *frame.get_string("frame_cap"sv));
        input.set("frame_serial"sv, *frame.get_u64("serial"sv));
        input.set("surface_generation"sv, *frame.get_string("surface_generation"sv));
        input.set("x"sv, 100);
        input.set("y"sv, 100);
        input.set("width"sv, 800);
        input.set("height"sv, 600);
        input.set("count"sv, 1);
        input.set("input_type"sv, "key"sv);
        input.set("keysym"sv, 97);
        return input;
    };
    fixture.stale_input_frame = true;
    auto result = fixture.request("input"sv, make_input(first));
    EXPECT_EQ(result.status, 409u);
    EXPECT_EQ(result.body.get_string("error"sv).value_or(String {}), "Stale or invalid human frame/input"sv);
    EXPECT(fixture.session.binding_is_current(binding));
    EXPECT_EQ(fixture.cancels, 0u);
    EXPECT_EQ(fixture.clicks, 1u);
    EXPECT_EQ(fixture.request("input"sv, make_input(first)).status, 409u);
    EXPECT_EQ(fixture.clicks, 1u); // The consumed capability never contacts Qt twice.
    auto next = first;
    next.set("serial"sv, 2);
    fixture.session.ui_frame(*auth.get_string("lease_id"sv), binding, move(next), MUST(ByteBuffer::copy("new native image"sv.bytes())));
    fixture.stale_input_frame = false;
    auto fresh = fixture.request("frame"sv, auth);
    EXPECT_EQ(fresh.status, 200u);
    if (fresh.status != 200)
        return;
    EXPECT_EQ(fixture.request("input"sv, make_input(fresh.body)).status, 200u);
    EXPECT_EQ(fixture.clicks, 2u);
    EXPECT_EQ(fixture.cancels, 0u);
}

TEST_CASE(human_vault_predispatch_key_proof_cannot_rearm_a_text_commit)
{
    Fixture fixture;
    fixture.expected.set("kind"sv, "vault_entry"sv);
    auto auth = fixture.arm();
    fixture.bind_and_frame(auth);
    auto frame = fixture.request("frame"sv, auth).body;
    auto input = auth;
    input.set("frame_cap"sv, *frame.get_string("frame_cap"sv));
    input.set("frame_serial"sv, *frame.get_u64("serial"sv));
    input.set("surface_generation"sv, *frame.get_string("surface_generation"sv));
    input.set("x"sv, 100);
    input.set("y"sv, 100);
    input.set("width"sv, 800);
    input.set("height"sv, 600);
    input.set("count"sv, 1);
    input.set("input_type"sv, "text"sv);
    input.set("text"sv, "synthetic-only"sv);
    fixture.stale_input_frame = true;
    EXPECT_EQ(fixture.request("input"sv, input).status, 409u);
    EXPECT_EQ(fixture.cancels, 1u);
    EXPECT_EQ(fixture.request("frame"sv, auth).status, 404u);
}

TEST_CASE(human_broker_channel_loss_revokes_and_native_resolution_does_not_cancel_approval)
{
    Fixture fixture;
    auto auth = fixture.arm();
    auto binding = fixture.bind_and_frame(auth);
    fixture.session.pending_finished("pending-a"sv, true);
    EXPECT_EQ(fixture.cancels, 0u);
    JsonObject terminal;
    terminal.set("serial"sv, 2);
    terminal.set("terminal"sv, true);
    fixture.session.ui_frame(*auth.get_string("lease_id"sv), binding, move(terminal), {});
    EXPECT_EQ(fixture.cancels, 0u);
    EXPECT_EQ(fixture.request("frame"sv, auth).status, 404u);
    auto second = fixture.arm();
    fixture.bind_and_frame(second);
    fixture.session.stream_closed("stream-a"sv);
    EXPECT_EQ(fixture.cancels, 1u);
    EXPECT_EQ(fixture.request("frame"sv, second).status, 404u);
}
