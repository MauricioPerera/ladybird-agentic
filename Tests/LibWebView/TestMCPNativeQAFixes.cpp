/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include "HeadlessTest.h"
#include "ReportServer.h"
#include <AK/JsonArray.h>
#include <AK/JsonObject.h>
#include <AK/LexicalPath.h>
#include <AK/ScopeGuard.h>
#include <LibCore/File.h>
#include <LibCore/Timer.h>
#include <LibGfx/SystemTheme.h>
#include <LibTest/TestCase.h>
#include <LibURL/Parser.h>
#include <LibWebView/FileDownloader.h>
#include <LibWebView/HeadlessWebView.h>
#include <LibWebView/Utilities.h>

namespace {

class NativeQATestApplication : public Test::HeadlessApplication {
    WEB_VIEW_APPLICATION(NativeQATestApplication)

public:
    explicit NativeQATestApplication(Optional<ByteString> binary)
        : Test::HeadlessApplication(move(binary))
    {
    }

    virtual Optional<WebView::ViewImplementation&> open_automation_view(Web::HTML::ActivateTab, WebView::MCPAccessMode mode, String container) const override
    {
        auto theme = MUST(Gfx::load_system_theme(LexicalPath::join(WebView::s_ladybird_resource_root, "themes"sv, "Default.ini"sv).string()));
        auto view = WebView::HeadlessWebView::create(theme, { 800, 600 }, WebView::IsPrivate::No, move(container));
        view->set_mcp_access_mode(mode);
        auto id = view->view_id();
        view->on_close = [this, id] {
            Core::deferred_invoke([this, id] {
                m_views.remove_first_matching([id](auto const& candidate) { return candidate->view_id() == id; });
            });
        };
        m_views.append(move(view));
        return *m_views.last();
    }

    virtual Optional<WebView::ViewImplementation&> active_web_view() const override
    {
        if (m_views.is_empty())
            return {};
        return *m_views.last();
    }

private:
    mutable Vector<NonnullOwnPtr<WebView::HeadlessWebView>> m_views;
};

template<typename Predicate>
void await_native_event(Predicate&& done)
{
    auto deadline = Core::Timer::create_single_shot(AK::Duration::from_seconds(20), [] { });
    deadline->start();
    Core::EventLoop::current().spin_until([&] { return done() || !deadline->is_active(); });
    VERIFY(done());
}

template<typename Invoke>
MCP::ToolCallResult call_native(Invoke&& invoke)
{
    Optional<MCP::ToolCallResult> result;
    invoke([&](auto response) { result = move(response); });
    await_native_event([&] { return result.has_value(); });
    return result.release_value();
}

JsonObject payload(MCP::ToolCallResult const& result)
{
    auto value = MUST(JsonValue::from_string(result.text));
    VERIFY(value.is_object());
    return value.as_object();
}

class NativeQAFixture {
public:
    explicit NativeQAFixture(bool with_agent_policy = false, bool single_tab_limit = false)
        : environment("MCPNativeQAFixes"sv)
        , policy_path(LexicalPath::join(environment.directory(), "agent-permissions.json"sv).string())
    {
        // These arguments affect this isolated test process only. Production
        // SSRF, permissions, flags and approvals must never be changed for QA.
        Vector<StringView> arguments { "--mcp-allow-private-network"sv, "--mcp-allow-eval-js"sv };
        if (single_tab_limit)
            arguments.append("--mcp-max-tabs=1"sv);
        if (with_agent_policy) {
            policy.set("version"sv, 1);
            policy.set("revision"sv, 1);
            policy.set("rules"sv, JsonArray {});
            write_policy();
            arguments.append("--mcp-permissions-file"sv);
            arguments.append(policy_path);
        }
        application = MUST(environment.create_application<NativeQATestApplication>(arguments.span()));
    }

    MCP::MCPDelegate& delegate() { return *application; }

    void write_policy()
    {
        auto file = MUST(Core::File::open(policy_path, Core::File::OpenMode::Write));
        auto serialized = JsonValue { policy }.serialized();
        MUST(file->write_until_depleted(serialized.bytes()));
    }

    void grant(StringView container, URL::URL const& url, StringView mode)
    {
        JsonObject rule;
        rule.set("container_id"sv, container);
        rule.set("origin"sv, url.origin().serialize());
        rule.set("path"sv, "/"sv);
        rule.set("mode"sv, mode);
        JsonArray rules;
        rules.must_append(move(rule));
        policy.set("rules"sv, move(rules));
        policy.set("revision"sv, policy.get_u64("revision"sv).value_or(0) + 1);
        write_policy();
    }

    JsonObject open(Optional<String> url = {}, String container = "agent"_string, bool wait = true)
    {
        auto result = call_native([&](auto cb) { delegate().open_tab(move(url), false, wait, move(container), move(cb)); });
        VERIFY(!result.is_error);
        return payload(result);
    }

    Test::HeadlessTestEnvironment environment;
    ByteString policy_path;
    JsonObject policy;
    OwnPtr<NativeQATestApplication> application;
};

}

TEST_CASE(mcp_real_readonly_preview_closes_without_dom_mutation_authority)
{
    NativeQAFixture fixture;
    auto published = fixture.delegate().publish_tab_artifact("sandbox_output"_string, "fixture"_string, "text/html"_string,
        MUST(ByteBuffer::copy("<!doctype html><title>Native QA Preview</title><p>QA-PREVIEW-OK</p>"sv.bytes())), false, {}, {});
    VERIFY(published.metadata.has_value());
    auto preview = call_native([&](auto cb) { fixture.delegate().open_artifact_preview(*published.metadata->get_string("artifact_id"sv), false, true, move(cb)); });
    VERIFY(!preview.is_error);
    auto id = *payload(preview).get_u64("tab_id"sv);
    auto view = WebView::ViewImplementation::find_view_by_id(id);
    VERIFY(view.has_value());
    EXPECT_EQ(view->mcp_access_mode(), WebView::MCPAccessMode::ReadOnly);
    EXPECT(!fixture.application->effective_tab_capabilities(*view).has(WebView::MCPCapability::MutateDOM));
    EXPECT(!fixture.application->effective_tab_capabilities(*view).has(WebView::MCPCapability::EvalJS));
    auto read = call_native([&](auto cb) { fixture.delegate().get_page_snapshot(id, 20, true, {}, false, move(cb)); });
    EXPECT(!read.is_error);
    EXPECT(read.text.contains("QA-PREVIEW-OK"sv));
    auto eval = call_native([&](auto cb) { fixture.delegate().evaluate_javascript(id, "return 1"_string, move(cb)); });
    EXPECT(eval.is_error);
    auto closed = call_native([&](auto cb) { fixture.delegate().close_tab(id, move(cb)); });
    EXPECT(!closed.is_error);
    if (closed.is_error)
        return; // Baseline fails above; do not conceal it behind a wait deadline.
    await_native_event([&] { return !WebView::ViewImplementation::find_view_by_id(id).has_value(); });
}

TEST_CASE(mcp_readonly_lifecycle_preserves_paused_and_blocked_rejections)
{
    NativeQAFixture fixture;
    auto id = *fixture.open().get_u64("tab_id"sv);
    auto view = WebView::ViewImplementation::find_view_by_id(id);
    VERIFY(view.has_value());
    view->set_mcp_access_mode(WebView::MCPAccessMode::ReadOnly);
    fixture.application->set_mcp_paused(true);
    EXPECT(call_native([&](auto cb) { fixture.delegate().close_tab(id, move(cb)); }).is_error);
    fixture.application->set_mcp_paused(false);
    EXPECT(WebView::ViewImplementation::find_view_by_id(id).has_value());
    view->set_mcp_access_mode(WebView::MCPAccessMode::Blocked);
    EXPECT(call_native([&](auto cb) { fixture.delegate().close_tab(id, move(cb)); }).is_error);
    EXPECT(WebView::ViewImplementation::find_view_by_id(id).has_value());
    view->set_mcp_access_mode(WebView::MCPAccessMode::WebMCPOnly);
    EXPECT(call_native([&](auto cb) { fixture.delegate().close_tab(id, move(cb)); }).is_error);
    EXPECT(WebView::ViewImplementation::find_view_by_id(id).has_value());
}

TEST_CASE(mcp_reported_native_full_does_not_claim_a2f_write_or_javascript)
{
    NativeQAFixture fixture(true);
    ReportServerTest::ReportServer server;
    server.respond_with({ .status = 200, .body = "QA-PAGE"sv, .extra_headers = {} });
    auto url = URL::Parser::basic_parse(server.endpoint()).value();
    auto opened = fixture.open(MUST(String::from_byte_string(server.endpoint())));
    EXPECT_EQ(opened.get_string("mcp_access_mode"sv), "full"sv);
    EXPECT_EQ(opened.get_string("agent_permission_mode"sv), "read_only"sv);
    EXPECT_EQ(opened.get_bool("eval_js_allowed"sv), false);
    EXPECT_EQ(opened.get_bool("permissions_provisional"sv), false);
    auto id = *opened.get_u64("tab_id"sv);
    JsonObject args;
    args.set("tab_id"sv, id);
    EXPECT(fixture.application->authorize_agent_tool("eval_js"sv, args).has_value());
    EXPECT(!fixture.application->authorize_agent_tool("get_page_snapshot"sv, args).has_value());
    args.set("url"sv, "https://another-valid-public-website.example/path"sv);
    EXPECT(!fixture.application->authorize_agent_tool("navigate"sv, args).has_value());
    args.remove("url"sv);
    auto pending_url = MUST(String::formatted("{}#qa-pending", url));
    auto pending = call_native([&](auto cb) { fixture.delegate().navigate_tab(id, pending_url, false, move(cb)); });
    EXPECT(!pending.is_error);
    EXPECT_EQ(payload(pending).get_string("agent_permission_mode"sv), "read_only"sv);
    EXPECT_EQ(payload(pending).get_bool("permissions_provisional"sv), true);
    EXPECT_EQ(payload(pending).get_bool("eval_js_allowed"sv), false);
    auto restore = fixture.application->enter_agent_tool_context(false, "eval_js"sv, args);
    ScopeGuard context = [&] { if (restore) restore(); };
    EXPECT(call_native([&](auto cb) { fixture.delegate().evaluate_javascript(id, "return 1"_string, move(cb)); }).is_error);
    // Changing a reporting field must not be what changes authority. A real
    // operator policy update does, and remains scoped to the source profile.
    fixture.grant("agent"sv, url, "full"sv);
    EXPECT(!fixture.application->authorize_agent_tool("eval_js"sv, args).has_value());
    auto current = fixture.delegate().active_allowed_tab();
    VERIFY(current.has_value());
    EXPECT_EQ(current->agent_permission_mode, "full"sv);
    fixture.grant("agent"sv, url, "blocked"sv);
    EXPECT(call_native([&](auto cb) { fixture.delegate().close_tab(id, move(cb)); }).is_error);
    EXPECT(WebView::ViewImplementation::find_view_by_id(id).has_value());
}

TEST_CASE(mcp_download_terminal_id_obeys_filename_and_since_filters)
{
    NativeQAFixture fixture;
    auto source_id = *fixture.open().get_u64("tab_id"sv);
    auto source = WebView::ViewImplementation::find_view_by_id(source_id);
    VERIFY(source.has_value());
    auto& downloader = fixture.application->file_downloader();
    auto id = downloader.start_download(WebView::IsPrivate::No, URL::Parser::basic_parse("https://download.example/export.txt"sv).value(),
        LexicalPath::join(fixture.environment.directory(), "Export.TXT"sv), {}, WebView::FileDownloader::MayReplaceDestination::No, "agent"_string,
        WebView::FileDownloader::MCPAuthorizationProvenance { source_id, source->url().origin() });
    downloader.append_download_data(id, "QA-DOWNLOAD"sv.bytes());
    downloader.finish_download(id);
    auto download = downloader.download(id);
    VERIFY(download.has_value());
    VERIFY(download->status == WebView::FileDownloader::DownloadStatus::Completed);
    auto created_ms = download->created_time.milliseconds_since_epoch();
    auto correct = call_native([&](auto cb) { fixture.delegate().wait_for_download(id, "export.txt"_string, "agent"_string, created_ms, 100, move(cb)); });
    EXPECT(!correct.is_error);
    EXPECT_EQ(payload(correct).get_bool("already_finished"sv), true);
    EXPECT(call_native([&](auto cb) { fixture.delegate().wait_for_download(id, "different-name"_string, "agent"_string, {}, 100, move(cb)); }).is_error);
    EXPECT(call_native([&](auto cb) { fixture.delegate().wait_for_download(id, {}, "agent"_string, created_ms + 1, 100, move(cb)); }).is_error);
    auto historic = call_native([&](auto cb) { fixture.delegate().wait_for_download({}, "EXPORT"_string, "agent"_string, created_ms, 100, move(cb)); });
    EXPECT(!historic.is_error);
    EXPECT_EQ(payload(historic).get_object("download"sv)->get_u64("download_id"sv), id);
    EXPECT(call_native([&](auto cb) { fixture.delegate().wait_for_download({}, "export"_string, "agent"_string, {}, 100, move(cb)); }).is_error);
}

TEST_CASE(mcp_download_observer_matches_future_terminal_once)
{
    NativeQAFixture fixture;
    auto source_id = *fixture.open().get_u64("tab_id"sv);
    auto source = WebView::ViewImplementation::find_view_by_id(source_id);
    VERIFY(source.has_value());
    size_t callbacks = 0;
    Optional<MCP::ToolCallResult> result;
    fixture.delegate().wait_for_download({}, "future.txt"_string, "agent"_string, {}, 1000, [&](auto response) {
        ++callbacks;
        result = move(response);
    });
    EXPECT_EQ(callbacks, 0u);
    auto& downloader = fixture.application->file_downloader();
    auto id = downloader.start_download(WebView::IsPrivate::No, URL::Parser::basic_parse("https://download.example/future.txt"sv).value(),
        LexicalPath::join(fixture.environment.directory(), "Future.TXT"sv), {}, WebView::FileDownloader::MayReplaceDestination::No, "agent"_string,
        WebView::FileDownloader::MCPAuthorizationProvenance { source_id, source->url().origin() });
    downloader.append_download_data(id, "fixture"sv.bytes());
    EXPECT_EQ(callbacks, 0u);
    downloader.finish_download(id);
    await_native_event([&] { return result.has_value(); });
    EXPECT(!result->is_error);
    EXPECT_EQ(payload(*result).get_bool("already_finished"sv), false);
    EXPECT_EQ(payload(*result).get_object("download"sv)->get_u64("download_id"sv), id);
    EXPECT_EQ(callbacks, 1u);
}

TEST_CASE(mcp_popup_snapshot_preserves_native_modes_profile_and_origin_pin)
{
    NativeQAFixture fixture;
    auto id = *fixture.open().get_u64("tab_id"sv);
    auto view = WebView::ViewImplementation::find_view_by_id(id);
    VERIFY(view.has_value());
    auto origin = URL::Parser::basic_parse("https://popup-fixture.example/"sv)->origin();
    for (auto mode : { WebView::MCPAccessMode::Full, WebView::MCPAccessMode::ReadOnly, WebView::MCPAccessMode::WebMCPOnly, WebView::MCPAccessMode::SameOrigin }) {
        view->set_mcp_access_mode(mode);
        if (mode == WebView::MCPAccessMode::SameOrigin)
            view->set_mcp_pinned_origin(origin);
        auto state = view->mcp_popup_access_state();
        EXPECT_EQ(state.opener_tab_id, id);
        EXPECT_EQ(state.container_id, "agent"sv);
        EXPECT_EQ(state.access_mode, mode);
        VERIFY(state.capability_ceiling.has_value());
        EXPECT_EQ(state.capability_ceiling->has(WebView::MCPCapability::MutateDOM), mode == WebView::MCPAccessMode::Full || mode == WebView::MCPAccessMode::SameOrigin);
        EXPECT_EQ(state.capability_ceiling->has(WebView::MCPCapability::ReadDOM), mode != WebView::MCPAccessMode::WebMCPOnly);
        if (mode == WebView::MCPAccessMode::SameOrigin) {
            VERIFY(state.pinned_origin.has_value());
            EXPECT(state.pinned_origin->is_same_origin(origin));
        }
    }
}

TEST_CASE(mcp_popup_snapshot_cannot_expand_an_existing_capability_ceiling)
{
    NativeQAFixture fixture;
    auto id = *fixture.open().get_u64("tab_id"sv);
    auto view = WebView::ViewImplementation::find_view_by_id(id);
    VERIFY(view.has_value());
    auto ceiling = fixture.application->effective_tab_capabilities(*view);
    ceiling.allowed &= ~(WebView::MCPCapability::MutateDOM | WebView::MCPCapability::EvalJS);
    ceiling.pin_origin = true;
    auto origin = URL::Parser::basic_parse("https://popup-fixture.example/"sv)->origin();
    view->set_mcp_capability_ceiling(ceiling);
    view->set_mcp_pinned_origin(origin);
    auto state = view->mcp_popup_access_state();
    VERIFY(state.capability_ceiling.has_value());
    EXPECT(!state.capability_ceiling->has(WebView::MCPCapability::MutateDOM));
    EXPECT(!state.capability_ceiling->has(WebView::MCPCapability::EvalJS));
    EXPECT(state.capability_ceiling->pin_origin);
    VERIFY(state.pinned_origin.has_value());
    EXPECT(state.pinned_origin->is_same_origin(origin));
}

TEST_CASE(mcp_popup_snapshot_fails_closed_for_blocked_paused_and_secret_sources)
{
    NativeQAFixture fixture;
    auto id = *fixture.open().get_u64("tab_id"sv);
    auto view = WebView::ViewImplementation::find_view_by_id(id);
    VERIFY(view.has_value());
    fixture.application->set_mcp_paused(true);
    EXPECT_EQ(view->mcp_popup_access_state().access_mode, WebView::MCPAccessMode::Blocked);
    fixture.application->set_mcp_paused(false);
    fixture.application->mark_view_mcp_secret_tainted(id);
    EXPECT_EQ(view->mcp_popup_access_state().access_mode, WebView::MCPAccessMode::Blocked);
    fixture.application->clear_view_mcp_secret_taint(id);
    view->set_mcp_access_mode(WebView::MCPAccessMode::Blocked);
    auto blocked = view->mcp_popup_access_state();
    EXPECT_EQ(blocked.access_mode, WebView::MCPAccessMode::Blocked);
    EXPECT(!blocked.opener_tab_id.has_value());
}

TEST_CASE(mcp_popup_snapshot_respects_current_operator_page_permission)
{
    NativeQAFixture fixture(true);
    ReportServerTest::ReportServer server;
    server.respond_with({ .status = 200, .body = "QA-POPUP-PARENT"sv, .extra_headers = {} });
    auto url = URL::Parser::basic_parse(server.endpoint()).value();
    auto id = *fixture.open(MUST(String::from_byte_string(server.endpoint()))).get_u64("tab_id"sv);
    auto view = WebView::ViewImplementation::find_view_by_id(id);
    VERIFY(view.has_value());
    // A source may be readable without an operator write grant. The snapshot
    // preserves the native ceiling; the child still needs its own page grant.
    EXPECT_EQ(view->mcp_popup_access_state().opener_tab_id, id);
    fixture.grant("agent"sv, url, "blocked"sv);
    EXPECT_EQ(view->mcp_popup_access_state().access_mode, WebView::MCPAccessMode::Blocked);
    EXPECT_EQ(view->mcp_access_mode(), WebView::MCPAccessMode::Full);
}

TEST_CASE(mcp_popup_snapshot_does_not_bypass_native_tab_quota)
{
    NativeQAFixture fixture(false, true);
    auto id = *fixture.open().get_u64("tab_id"sv);
    auto view = WebView::ViewImplementation::find_view_by_id(id);
    VERIFY(view.has_value());
    auto state = view->mcp_popup_access_state();
    EXPECT_EQ(state.access_mode, WebView::MCPAccessMode::Blocked);
    EXPECT(!state.opener_tab_id.has_value());
    EXPECT_EQ(view->mcp_access_mode(), WebView::MCPAccessMode::Full);
}

TEST_CASE(mcp_private_popup_source_never_acquires_mcp_lineage)
{
    NativeQAFixture fixture;
    auto theme = MUST(Gfx::load_system_theme(LexicalPath::join(WebView::s_ladybird_resource_root, "themes"sv, "Default.ini"sv).string()));
    auto view = WebView::HeadlessWebView::create(theme, { 800, 600 }, WebView::IsPrivate::Yes, "agent"_string);
    view->set_mcp_access_mode(WebView::MCPAccessMode::Full);
    auto state = view->mcp_popup_access_state();
    EXPECT_EQ(state.access_mode, WebView::MCPAccessMode::Blocked);
    EXPECT(!state.opener_tab_id.has_value());
    EXPECT(!state.capability_ceiling.has_value());
}
