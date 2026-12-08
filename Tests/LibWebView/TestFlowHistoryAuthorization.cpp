/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#ifndef AK_OS_WINDOWS

#    include "HeadlessTest.h"
#    include "ReportServer.h"
#    include <AK/Array.h>
#    include <AK/JsonArray.h>
#    include <AK/LexicalPath.h>
#    include <LibCore/File.h>
#    include <LibGfx/SystemTheme.h>
#    include <LibMCP/MCPDelegate.h>
#    include <LibTest/TestCase.h>
#    include <LibWebView/Automation/FlowRunner.h>
#    include <LibWebView/Automation/FlowStore.h>
#    include <LibWebView/ContainerStore.h>
#    include <LibWebView/HeadlessWebView.h>
#    include <LibWebView/Utilities.h>

namespace {

// Only supplies the native UI's view ownership/open/close hooks. All access
// checks, policy reads, provenance capture, persistence, callbacks and actual
// page execution remain Application/FlowRunner/HeadlessWebView implementations.
class FlowHistoryTestApplication final : public Test::HeadlessApplication {
    WEB_VIEW_APPLICATION(FlowHistoryTestApplication)

public:
    explicit FlowHistoryTestApplication(Optional<ByteString> binary)
        : Test::HeadlessApplication(move(binary))
    {
    }

    virtual Optional<WebView::ViewImplementation&> open_automation_view(Web::HTML::ActivateTab, WebView::MCPAccessMode mode, String container) const override
    {
        auto path = LexicalPath::join(WebView::s_ladybird_resource_root, "themes"sv, "Default.ini"sv);
        auto theme = MUST(Gfx::load_system_theme(path.string()));
        auto view = WebView::HeadlessWebView::create(theme, { 800, 600 }, WebView::IsPrivate::No, move(container));
        view->set_mcp_access_mode(mode);
        if (fixture_approval_ui) {
            // A declared local-UI consent fixture, not an MCP authorization
            // fake or a production auto-approve switch. Native PendingMCPApproval
            // still validates its document/profile/policy before this callback.
            view->on_request_mcp_action_approval = [this](JsonObject const& binding, String const&, String const&, String const&, Function<void(bool)> callback) -> Function<void()> {
                EXPECT_EQ(binding.get_string("container_id"sv), "qa"sv);
                EXPECT(binding.get_u64("document_local_id"sv).has_value());
                ++fixture_approval_requests;
                callback(fixture_approval_answer);
                return [] { };
            };
        }
        auto id = view->view_id();
        auto weak_view = view->make_weak_ptr();
        view->on_close = [this, id, weak_view] {
            // Match the original headless UI: never destroy a view (and its
            // active AK::Function) inside its own on_close callback.
            Core::deferred_invoke([this, id, weak_view] {
                // Fixture teardown or another close may already own deletion.
                // No strong reference extends the view or its application.
                if (!weak_view || retain_closed_views)
                    return;
                m_views.remove_first_matching([id](auto const& candidate) { return candidate->view_id() == id; });
            });
        };
        auto& reference = *view;
        m_views.append(move(view));
        return reference;
    }

    void close(u64 id)
    {
        if (auto view = WebView::ViewImplementation::find_view_by_id(id); view.has_value())
            view->force_close();
        Core::EventLoop::current().spin_until([id] { return !WebView::ViewImplementation::find_view_by_id(id).has_value(); });
    }

    void destroy_retained_view(u64 id)
    {
        VERIFY(!WebView::ViewImplementation::find_view_by_id(id).has_value());
        m_views.remove_first_matching([id](auto const& view) { return view->view_id() == id; });
    }

    bool retain_closed_views { false };
    bool fixture_approval_ui { false };
    bool fixture_approval_answer { true };
    mutable size_t fixture_approval_requests { 0 };

private:
    mutable Vector<NonnullOwnPtr<WebView::HeadlessWebView>> m_views;
};

void write_policy(ByteString const& path, u64 revision, StringView origin = {}, Optional<StringView> blocked_path = {}, StringView container = "qa"sv, bool full = false)
{
    JsonObject policy;
    policy.set("version"sv, 1);
    policy.set("revision"sv, revision);
    JsonArray rules;
    if (blocked_path.has_value() || full) {
        JsonObject rule;
        rule.set("container_id"sv, container);
        rule.set("origin"sv, origin);
        rule.set("path"sv, blocked_path.value_or("/"sv));
        rule.set("mode"sv, full ? "full"sv : "blocked"sv);
        rules.must_append(move(rule));
    }
    policy.set("rules"sv, move(rules));
    auto file = MUST(Core::File::open(path, Core::File::OpenMode::Write | Core::File::OpenMode::Truncate));
    auto serialized = policy.serialized();
    MUST(file->write_until_depleted(serialized.bytes()));
}

NonnullOwnPtr<FlowHistoryTestApplication> create_app(Test::HeadlessTestEnvironment& environment, ByteString const& path, ByteString const& argument, bool enable_mcp = false, bool enable_eval = false)
{
    write_policy(path, 1);
    // A loopback fixture only; this flag is confined to this disposable test
    // process and is never a recommendation/change to production SSRF policy.
    Vector<StringView> arguments { argument.view(), "--mcp-allow-private-network"sv, "--mcp-allowed-containers=qa,work"sv };
    // Tests exercising Eval opt in just like a real operator. Do not change
    // the production default or bypass its native security-policy check.
    if (enable_eval)
        arguments.append("--mcp-allow-eval-js"sv);
    if (enable_mcp)
        arguments.append("--mcp=0"sv); // Disposable loopback server; port chosen by OS.
    return MUST(environment.create_application<FlowHistoryTestApplication>(arguments.span()));
}

struct Fixture {
    explicit Fixture(bool enable_mcp = false, bool enable_eval = false)
        : environment("FlowHistoryNative"sv)
        , policy_path(LexicalPath::join(environment.directory(), "history-permissions.json"sv).string())
        , policy_argument(ByteString::formatted("--mcp-permissions-file={}", policy_path))
        , app(create_app(environment, policy_path, policy_argument, enable_mcp, enable_eval))
    {
        if (!WebView::Application::container_store().get_container("qa"sv).has_value())
            MUST(WebView::Application::container_store().create_container("QA fixture"_string, "#123456"_string, "qa"_string));
    }

    WebView::FlowDefinition definition(bool use_eval = false)
    {
        server.respond_with({ .status = 200, .body = "{\"marker\":\"SOURCE_A_MARKER\"}"sv, .extra_headers = {} });
        server.respond_with({ .status = 200, .body = "{\"marker\":\"SOURCE_B_MARKER\"}"sv, .extra_headers = {} });
        WebView::FlowDefinition flow;
        flow.id = "history-native"_string;
        flow.name = "Native history fixtures"_string;
        flow.source = "mcp"_string;
        for (auto page : Array { "A"sv, "B"sv }) {
            WebView::FlowStep open;
            open.action = WebView::FlowStep::Action::Open;
            open.url = MUST(String::formatted("{}/{}", server.endpoint(), page));
            flow.steps.append(move(open));
            WebView::FlowStep extract;
            extract.action = use_eval ? WebView::FlowStep::Action::Eval : WebView::FlowStep::Action::Extract;
            if (use_eval)
                extract.script = "return document.body.textContent;"_string;
            else {
                WebView::FlowLocator locator;
                locator.kind = WebView::FlowLocator::Kind::Css;
                locator.value = "body"_string;
                extract.locator = move(locator);
            }
            extract.save_as = MUST(String::formatted("output_{}", page));
            flow.steps.append(move(extract));
        }
        return flow;
    }

    WebView::FlowRunRecord run(bool close_on_finish = false, bool use_eval = false)
    {
        if (use_eval)
            write_policy(policy_path, 2, server.endpoint(), {}, "qa"sv, true);
        WebView::FlowRunRequest request;
        request.inline_flow = definition(use_eval);
        request.require_mcp_permission = true;
        request.open_new_tab = true;
        request.close_tab_on_finish = close_on_finish;
        Optional<WebView::FlowRunRecord> completed;
        MUST(app->flow_runner().start_run(move(request), [&](auto const& record) { completed = record; }));
        Core::EventLoop::current().spin_until([&] { return completed.has_value(); });
        EXPECT_EQ(completed->status, "passed"sv);
        EXPECT(completed->outputs.serialized().contains("SOURCE_A_MARKER"sv));
        EXPECT(completed->outputs.serialized().contains("SOURCE_B_MARKER"sv));
        if (close_on_finish)
            Core::EventLoop::current().spin_until([&] { return !WebView::ViewImplementation::find_view_by_id(*completed->tab_id).has_value(); });
        return completed.release_value();
    }

    MCP::ToolCallResult get(String id)
    {
        Optional<MCP::ToolCallResult> result;
        static_cast<MCP::MCPDelegate&>(*app).get_flow_run(move(id), [&](auto response) { result = move(response); });
        VERIFY(result.has_value()); // The original getter remains synchronous.
        return result.release_value();
    }

    MCP::ToolCallResult list(size_t limit = 50)
    {
        Optional<MCP::ToolCallResult> result;
        static_cast<MCP::MCPDelegate&>(*app).list_flow_runs({}, limit, [&](auto response) { result = move(response); });
        VERIFY(result.has_value());
        return result.release_value();
    }

    void deny_without_markers(String id)
    {
        auto result = get(move(id));
        EXPECT(result.is_error);
        EXPECT(!result.text.contains("SOURCE_A_MARKER"sv));
        EXPECT(!result.text.contains("SOURCE_B_MARKER"sv));
        auto listed = list();
        EXPECT(!listed.is_error);
        EXPECT(!listed.text.contains("SOURCE_A_MARKER"sv));
        EXPECT(!listed.text.contains("SOURCE_B_MARKER"sv));
    }

    Test::HeadlessTestEnvironment environment;
    ByteString policy_path;
    ByteString policy_argument; // Preserve argv view lifetimes through Application.
    NonnullOwnPtr<FlowHistoryTestApplication> app;
    ReportServerTest::ReportServer server;
};

}

TEST_CASE(flow_history_fixture_defers_view_destruction_and_tolerates_duplicate_close)
{
    Fixture fixture;
    auto record = fixture.run();
    auto id = *record.tab_id;
    auto view = WebView::ViewImplementation::find_view_by_id(id);
    VERIFY(view.has_value());
    // Exercise the fixture UI notification itself. It must return before the
    // owning vector destroys the callback. This is not a fake MCP authorization.
    view->on_close();
    EXPECT(WebView::ViewImplementation::find_view_by_id(id).has_value());
    view->on_close();
    EXPECT(WebView::ViewImplementation::find_view_by_id(id).has_value());
    Core::EventLoop::current().spin_until([id] { return !WebView::ViewImplementation::find_view_by_id(id).has_value(); });
    auto result = fixture.get(record.run_id);
    EXPECT(!result.is_error);
    EXPECT(result.text.contains("SOURCE_A_MARKER"sv));
    EXPECT(result.text.contains("SOURCE_B_MARKER"sv));
}

TEST_CASE(flow_history_native_close_seals_before_unregistering_a_retained_view)
{
    Fixture fixture;
    auto record = fixture.run();
    auto id = *record.tab_id;
    auto view = WebView::ViewImplementation::find_view_by_id(id);
    VERIFY(view.has_value());
    auto weak_view = view->make_weak_ptr();
    fixture.app->retain_closed_views = true;
    fixture.app->close(id);
    EXPECT(!WebView::ViewImplementation::find_view_by_id(id).has_value());
    EXPECT(weak_view); // Closed headless object still exists, without routing.
    auto closed = fixture.get(record.run_id);
    EXPECT(!closed.is_error);
    EXPECT(closed.text.contains("SOURCE_A_MARKER"sv));
    EXPECT(closed.text.contains("SOURCE_B_MARKER"sv));
    // The eventual destructor must not re-seal against the missing routing
    // entry and invalidate the original native close receipt.
    fixture.app->destroy_retained_view(id);
    EXPECT(!weak_view);
    auto destroyed = fixture.get(record.run_id);
    EXPECT(!destroyed.is_error);
    EXPECT(destroyed.text.contains("SOURCE_A_MARKER"sv));
    EXPECT(destroyed.text.contains("SOURCE_B_MARKER"sv));
    write_policy(fixture.policy_path, 2, fixture.server.endpoint(), "/A"sv);
    fixture.deny_without_markers(record.run_id);
}

TEST_CASE(flow_history_native_eval_remains_disabled_without_explicit_operator_opt_in)
{
    Fixture fixture;
    write_policy(fixture.policy_path, 2, fixture.server.endpoint(), {}, "qa"sv, true);
    WebView::FlowRunRequest request;
    request.inline_flow = fixture.definition(true);
    request.require_mcp_permission = true;
    request.open_new_tab = true;
    Optional<WebView::FlowRunRecord> completed;
    MUST(fixture.app->flow_runner().start_run(move(request), [&](auto const& record) { completed = record; }));
    Core::EventLoop::current().spin_until([&] { return completed.has_value(); });
    EXPECT_EQ(completed->status, "failed"sv);
    EXPECT(completed->error.has_value());
    EXPECT_EQ(completed->error, "Flow eval step is disabled by --mcp-disable-eval-js policy"sv);
    EXPECT(!completed->outputs.serialized().contains("SOURCE_A_MARKER"sv));
    EXPECT(!completed->outputs.serialized().contains("SOURCE_B_MARKER"sv));
    EXPECT_EQ(fixture.app->fixture_approval_requests, 0u);
}

TEST_CASE(flow_history_native_manual_and_automatic_close)
{
    Fixture fixture;
    auto manual = fixture.run();
    auto live = fixture.get(manual.run_id);
    EXPECT(!live.is_error);
    fixture.app->close(*manual.tab_id);
    auto closed = fixture.get(manual.run_id);
    EXPECT(!closed.is_error);
    EXPECT(closed.text.contains("SOURCE_A_MARKER"sv));
    EXPECT(closed.text.contains("SOURCE_B_MARKER"sv));
    auto automatic = fixture.run(true);
    auto result = fixture.get(automatic.run_id);
    EXPECT(!result.is_error);
    EXPECT(result.text.contains("SOURCE_A_MARKER"sv));
    EXPECT(fixture.list().text.contains(automatic.run_id));
}

TEST_CASE(flow_history_native_rechecks_every_source_while_live_and_closed)
{
    Fixture fixture;
    auto record = fixture.run();
    auto origin = fixture.server.endpoint();
    write_policy(fixture.policy_path, 2, origin, "/A"sv);
    // B remains alive and readable. It cannot lend its grant to A's output.
    EXPECT(!fixture.app->check_mcp_read_allowed(*record.tab_id, "inspect B"sv).has_value());
    fixture.deny_without_markers(record.run_id);
    fixture.app->close(*record.tab_id);
    fixture.deny_without_markers(record.run_id);
}

TEST_CASE(flow_history_native_profile_and_pause_are_current)
{
    Fixture fixture;
    auto record = fixture.run(true);
    write_policy(fixture.policy_path, 2, fixture.server.endpoint(), "/A"sv, "work"sv);
    EXPECT(!fixture.get(record.run_id).is_error); // Another profile's rule is not QA's rule.
    fixture.app->set_mcp_paused(true);
    auto paused = fixture.get(record.run_id);
    EXPECT(paused.is_error);
    EXPECT(!paused.text.contains("SOURCE_A_MARKER"sv));
    fixture.app->set_mcp_paused(false);
    EXPECT(!fixture.get(record.run_id).is_error);
    write_policy(fixture.policy_path, 3, fixture.server.endpoint(), "/"sv, "qa"sv);
    fixture.deny_without_markers(record.run_id);
}

TEST_CASE(flow_history_native_taint_and_tab_revocation_are_sticky)
{
    Fixture fixture;
    auto tainted = fixture.run();
    fixture.app->mark_view_mcp_secret_tainted(*tainted.tab_id);
    fixture.app->clear_view_mcp_secret_taint(*tainted.tab_id);
    fixture.deny_without_markers(tainted.run_id);
    fixture.app->close(*tainted.tab_id);
    fixture.deny_without_markers(tainted.run_id);

    auto revoked = fixture.run();
    auto view = WebView::ViewImplementation::find_view_by_id(*revoked.tab_id);
    VERIFY(view.has_value());
    view->set_mcp_access_mode(WebView::MCPAccessMode::Blocked);
    view->set_mcp_access_mode(WebView::MCPAccessMode::Full);
    fixture.deny_without_markers(revoked.run_id);
    fixture.app->close(*revoked.tab_id);
    fixture.deny_without_markers(revoked.run_id);
}

TEST_CASE(flow_history_native_corrupt_policy_and_disk_reload_fail_closed)
{
    Fixture fixture;
    auto record = fixture.run(true);
    auto public_json = WebView::serialize_flow_run(record);
    EXPECT(!public_json.has("mcp_history_authority"sv));
    {
        auto file = MUST(Core::File::open(fixture.policy_path, Core::File::OpenMode::Write | Core::File::OpenMode::Truncate));
        MUST(file->write_until_depleted("{broken"sv.bytes()));
    }
    fixture.deny_without_markers(record.run_id);
    write_policy(fixture.policy_path, 3);
    EXPECT(!fixture.get(record.run_id).is_error);

    // The same real FlowStore's disk reload deliberately drops native refs.
    JsonObject forged_authority;
    forged_authority.set("run_id"sv, record.run_id);
    forged_authority.set("tab_id"sv, *record.tab_id);
    forged_authority.set("authorized"sv, true);
    public_json.set("mcp_history_authority"sv, move(forged_authority));
    {
        auto path = LexicalPath::join(fixture.app->flow_store().runs_directory(), ByteString::formatted("{}.json", record.run_id)).string();
        auto file = MUST(Core::File::open(path, Core::File::OpenMode::Write | Core::File::OpenMode::Truncate));
        auto serialized = public_json.serialized();
        MUST(file->write_until_depleted(serialized.bytes()));
    }
    fixture.app->flow_store().reload();
    VERIFY(fixture.app->flow_store().get_run(record.run_id).has_value());
    fixture.deny_without_markers(record.run_id);
}

TEST_CASE(flow_history_native_live_view_cannot_lend_identity_to_a_record)
{
    Fixture fixture;
    auto first = fixture.run();
    auto second = fixture.run();
    auto forged = first;
    forged.tab_id = second.tab_id;
    fixture.app->flow_store().upsert_run(move(forged), false);
    auto result = fixture.get(first.run_id);
    EXPECT(result.is_error);
    EXPECT(!result.text.contains("SOURCE_A_MARKER"sv));
    EXPECT(!fixture.get(second.run_id).is_error);
    // This tests substitution with a real permitted view; literal numeric ID
    // reuse is impossible via the public native API and remains a review target.
}

TEST_CASE(flow_history_native_list_filters_before_limit)
{
    Fixture fixture;
    auto older = fixture.run(true);
    auto denied_newer = fixture.run();
    fixture.app->mark_view_mcp_secret_tainted(*denied_newer.tab_id);
    auto listed = fixture.list(1);
    EXPECT(!listed.is_error);
    EXPECT(listed.text.contains(older.run_id));
    EXPECT(!listed.text.contains(denied_newer.run_id));
}

TEST_CASE(flow_history_native_document_bound_eval_retains_closed_history)
{
    Fixture fixture(false, true);
    auto record = fixture.run(false, true);
    auto live = fixture.get(record.run_id);
    EXPECT(!live.is_error);
    EXPECT(live.text.contains("SOURCE_A_MARKER"sv));
    fixture.app->close(*record.tab_id);
    auto closed = fixture.get(record.run_id);
    EXPECT(!closed.is_error);
    EXPECT(closed.text.contains("SOURCE_A_MARKER"sv));
    EXPECT(closed.text.contains("SOURCE_B_MARKER"sv));
    EXPECT(fixture.list().text.contains(record.run_id));
    auto retained_for_local_ui = fixture.app->flow_store().get_run(record.run_id);
    VERIFY(retained_for_local_ui.has_value());
    EXPECT(retained_for_local_ui->outputs.serialized().contains("SOURCE_A_MARKER"sv));
}

TEST_CASE(flow_history_native_final_mcp_callback_rechecks_source_revocation)
{
    Fixture fixture;
    class RevokeAtFinalPersistence final : public WebView::FlowStoreObserver {
    public:
        explicit RevokeAtFinalPersistence(Fixture& fixture)
            : m_fixture(fixture)
        {
        }
        virtual void flows_changed() override { }
        virtual void flow_runs_changed() override
        {
            if (revoked)
                return;
            for (auto const& record : m_fixture.app->flow_store().list_runs({}, 50)) {
                if (!record.finished_at_ms.has_value())
                    continue;
                revoked = true;
                write_policy(m_fixture.policy_path, 3, m_fixture.server.endpoint(), "/A"sv);
                break;
            }
        }
        bool revoked { false };

    private:
        Fixture& m_fixture;
    } observer(fixture);
    auto& store = fixture.app->flow_store();
    store.add_observer(observer);
    Optional<MCP::ToolCallResult> result;
    auto flow = fixture.definition();
    static_cast<MCP::MCPDelegate&>(*fixture.app).run_flow({}, JsonValue { WebView::serialize_flow_definition(flow) }, {}, {}, true, true, true, [&](auto response) { result = move(response); });
    Core::EventLoop::current().spin_until([&] { return result.has_value(); });
    store.remove_observer(observer);
    EXPECT(observer.revoked);
    EXPECT(result->is_error);
    EXPECT(!result->text.contains("SOURCE_A_MARKER"sv));
    EXPECT(!result->text.contains("SOURCE_B_MARKER"sv));
}

TEST_CASE(flow_history_native_browsing_session_and_mcp_session_cannot_be_recycled)
{
    Fixture fixture;
    auto original = fixture.run(true);
    auto original_session = WebView::Application::session_for_new_view(WebView::IsPrivate::No, "qa"sv)->id();
    MUST(fixture.app->delete_container("qa"sv));
    MUST(WebView::Application::container_store().create_container("QA recreated"_string, "#654321"_string, "qa"_string));
    auto replacement = fixture.run(true);
    auto replacement_session = WebView::Application::session_for_new_view(WebView::IsPrivate::No, "qa"sv)->id();
    EXPECT(original_session != replacement_session);
    auto denied = fixture.get(original.run_id);
    EXPECT(denied.is_error);
    EXPECT(!denied.text.contains("SOURCE_A_MARKER"sv));
    EXPECT(!fixture.get(replacement.run_id).is_error);
    static_cast<MCP::MCPDelegate&>(*fixture.app).on_mcp_session_closed();
    fixture.deny_without_markers(replacement.run_id);
    auto fresh_session = fixture.run(true);
    EXPECT(!fixture.get(fresh_session.run_id).is_error);
    EXPECT(fixture.get(original.run_id).is_error);
}

namespace {

WebView::FlowRunRecord execute_history_fixture(Fixture& fixture, WebView::FlowDefinition flow, bool close_on_finish = true)
{
    WebView::FlowRunRequest request;
    request.inline_flow = move(flow);
    request.require_mcp_permission = true;
    request.open_new_tab = true;
    request.close_tab_on_finish = close_on_finish;
    Optional<WebView::FlowRunRecord> result;
    MUST(fixture.app->flow_runner().start_run(move(request), [&](auto const& record) { result = record; }));
    Core::EventLoop::current().spin_until([&] { return result.has_value(); });
    EXPECT_EQ(result->status, "passed"sv);
    if (close_on_finish)
        Core::EventLoop::current().spin_until([&] { return !WebView::ViewImplementation::find_view_by_id(*result->tab_id).has_value(); });
    return result.release_value();
}

WebView::FlowDefinition screenshot_history_fixture(Fixture& fixture)
{
    auto flow = fixture.definition();
    WebView::FlowStep screenshot;
    screenshot.action = WebView::FlowStep::Action::Screenshot;
    screenshot.save_as = "captured_png"_string;
    flow.steps.append(move(screenshot));
    return flow;
}

WebView::FlowDefinition webmcp_history_fixture(Fixture& fixture, Optional<String> artifact = {})
{
    Core::EventLoop::current().spin_until([&] { return fixture.app->mcp_enabled(); });
    fixture.server.respond_with({ .status = 200, .body = "{\"fixture\":\"WebMCP history\"}"sv, .extra_headers = {} });
    WebView::FlowDefinition flow;
    flow.id = "history-webmcp"_string;
    flow.name = "Native WebMCP history"_string;
    flow.source = "mcp"_string;
    WebView::FlowStep open;
    open.action = WebView::FlowStep::Action::Open;
    open.url = MUST(String::formatted("{}/tools", fixture.server.endpoint()));
    flow.steps.append(move(open));
    WebView::FlowStep registration;
    registration.action = WebView::FlowStep::Action::Eval;
    // Native readiness event, not timer-based discovery or polling.
    registration.script = R"JS(
return new Promise((resolve, reject) => {
  const register = () => {
    try {
      navigator.modelContext.registerTool({
        name: 'history_echo',
        description: 'Echo a synthetic fixture payload.',
        inputSchema: { type: 'object', properties: { payload: { type: 'string' } }, additionalProperties: false },
        execute: async (args) => ({ marker: args.payload || 'WEBMCP_HISTORY_MARKER' })
      });
      resolve('HISTORY_TOOL_REGISTERED');
    } catch (error) { reject(error); }
  };
  if (navigator.modelContext && typeof navigator.modelContext.registerTool === 'function') register();
  else window.addEventListener('ladybird:webmcp-ready', register, { once: true });
});
)JS"_string;
    flow.steps.append(move(registration));
    WebView::FlowStep call;
    call.action = WebView::FlowStep::Action::CallPageTool;
    call.tool_name = "history_echo"_string;
    JsonObject arguments;
    if (artifact.has_value())
        arguments.set("payload"sv, MUST(String::formatted("$artifact:{}", *artifact)));
    call.arguments = move(arguments);
    call.save_as = "tool_result"_string;
    flow.steps.append(move(call));
    return flow;
}

}

TEST_CASE(flow_history_native_eval_automatic_close_rechecks_read_not_write_authority)
{
    Fixture fixture(false, true);
    auto record = fixture.run(true, true);
    auto result = fixture.get(record.run_id);
    EXPECT(!result.is_error);
    EXPECT(result.text.contains("SOURCE_A_MARKER"sv));
    EXPECT(result.text.contains("SOURCE_B_MARKER"sv));
    // Reading an already-authorized result does not execute Eval again.
    write_policy(fixture.policy_path, 3);
    EXPECT(!fixture.get(record.run_id).is_error);
    write_policy(fixture.policy_path, 4, fixture.server.endpoint(), "/A"sv);
    fixture.deny_without_markers(record.run_id);
}

TEST_CASE(flow_history_native_eval_taint_stays_invalid_after_navigation_or_clear)
{
    Fixture fixture(false, true);
    auto record = fixture.run(false, true);
    fixture.app->mark_view_mcp_secret_tainted(*record.tab_id);
    fixture.app->clear_view_mcp_secret_taint(*record.tab_id);
    fixture.deny_without_markers(record.run_id);
    fixture.app->close(*record.tab_id);
    fixture.deny_without_markers(record.run_id);
}

TEST_CASE(flow_history_native_screenshot_keeps_native_png_and_scoped_closed_history)
{
    Fixture fixture;
    auto record = execute_history_fixture(fixture, screenshot_history_fixture(fixture));
    VERIFY(record.steps.last().screenshot_path.has_value());
    auto path = record.steps.last().screenshot_path->to_byte_string();
    auto file = MUST(Core::File::open(path, Core::File::OpenMode::Read));
    EXPECT(MUST(file->size()) > 8);
    auto result = fixture.get(record.run_id);
    EXPECT(!result.is_error);
    EXPECT(result.text.contains(*record.steps.last().screenshot_path));
    EXPECT(fixture.list().text.contains(record.run_id));
    write_policy(fixture.policy_path, 2, fixture.server.endpoint(), "/B"sv);
    fixture.deny_without_markers(record.run_id);
}

TEST_CASE(flow_history_native_screenshot_taint_does_not_disappear_on_close)
{
    Fixture fixture;
    auto record = execute_history_fixture(fixture, screenshot_history_fixture(fixture), false);
    fixture.app->mark_view_mcp_secret_tainted(*record.tab_id);
    fixture.app->clear_view_mcp_secret_taint(*record.tab_id);
    fixture.app->close(*record.tab_id);
    fixture.deny_without_markers(record.run_id);
}

TEST_CASE(flow_history_native_page_only_webmcp_survives_close_after_actual_native_approval)
{
    Fixture fixture(true, true);
    write_policy(fixture.policy_path, 2, fixture.server.endpoint(), {}, "qa"sv, true);
    fixture.app->fixture_approval_ui = true;
    auto record = execute_history_fixture(fixture, webmcp_history_fixture(fixture));
    EXPECT(fixture.app->fixture_approval_requests > 0);
    auto result = fixture.get(record.run_id);
    EXPECT(!result.is_error);
    EXPECT(result.text.contains("WEBMCP_HISTORY_MARKER"sv));
    EXPECT(fixture.list().text.contains(record.run_id));
    write_policy(fixture.policy_path, 3, fixture.server.endpoint(), "/tools"sv);
    auto denied = fixture.get(record.run_id);
    EXPECT(denied.is_error);
    EXPECT(!denied.text.contains("WEBMCP_HISTORY_MARKER"sv));
    EXPECT(!fixture.list().text.contains("WEBMCP_HISTORY_MARKER"sv));
}

TEST_CASE(flow_history_native_webmcp_rejection_still_uses_original_approval)
{
    Fixture fixture(true, true);
    write_policy(fixture.policy_path, 2, fixture.server.endpoint(), {}, "qa"sv, true);
    fixture.app->fixture_approval_ui = true;
    fixture.app->fixture_approval_answer = false;
    WebView::FlowRunRequest request;
    request.inline_flow = webmcp_history_fixture(fixture);
    request.require_mcp_permission = true;
    request.open_new_tab = true;
    request.close_tab_on_finish = true;
    Optional<WebView::FlowRunRecord> record;
    MUST(fixture.app->flow_runner().start_run(move(request), [&](auto const& value) { record = value; }));
    Core::EventLoop::current().spin_until([&] { return record.has_value(); });
    EXPECT_EQ(record->status, "failed"sv);
    EXPECT(fixture.app->fixture_approval_requests > 0);
    EXPECT(!record->outputs.serialized().contains("WEBMCP_HISTORY_MARKER"sv));
}

TEST_CASE(flow_history_native_webmcp_external_artifact_never_borrows_page_provenance)
{
    Fixture fixture(true, true);
    write_policy(fixture.policy_path, 2, fixture.server.endpoint(), {}, "qa"sv, true);
    auto source = fixture.run();
    Optional<MCP::ToolCallResult> captured;
    static_cast<MCP::MCPDelegate&>(*fixture.app).capture_tab_artifact(*source.tab_id, "text"_string, {}, {}, true, true, 20000, {}, {}, false, [&](auto result) { captured = move(result); });
    Core::EventLoop::current().spin_until([&] { return captured.has_value(); });
    EXPECT(!captured->is_error);
    auto parsed = MUST(JsonValue::from_string(captured->text));
    VERIFY(parsed.is_object());
    auto artifact_id = parsed.as_object().get_string("artifact_id"sv);
    VERIFY(artifact_id.has_value());
    fixture.app->fixture_approval_ui = true;
    auto record = execute_history_fixture(fixture, webmcp_history_fixture(fixture, *artifact_id));
    // The original authorized call still runs. Its resource source must not be
    // relabeled as /tools when the flow's tab closes.
    EXPECT(record.outputs.serialized().contains("SOURCE_B_MARKER"sv));
    auto denied = fixture.get(record.run_id);
    EXPECT(denied.is_error);
    EXPECT(!denied.text.contains("SOURCE_B_MARKER"sv));
    // Source UI/session is separate and remains alive, proving no false grant
    // or unrelated-tab closure was used to manufacture the denial.
    EXPECT(WebView::ViewImplementation::find_view_by_id(*source.tab_id).has_value());
}

#endif
