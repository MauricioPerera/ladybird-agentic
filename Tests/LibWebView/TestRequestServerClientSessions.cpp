/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include "HeadlessTest.h"
#include <AK/LexicalPath.h>
#include <LibCore/EventLoop.h>
#include <LibCore/System.h>
#include <LibGfx/SystemTheme.h>
#include <LibRequests/RequestClient.h>
#include <LibRequests/RequestControlClient.h>
#include <LibTest/TestCase.h>
#include <LibURL/Parser.h>
#include <LibWebView/Application.h>
#include <LibWebView/BrowsingSession.h>
#include <LibWebView/HeadlessWebView.h>
#include <LibWebView/HelperProcess.h>
#include <LibWebView/ProcessManager.h>
#include <LibWebView/ProcessSnapshot.h>
#include <LibWebView/RequestServerManager.h>
#include <LibWebView/RequestServerSiteBindings.h>
#include <LibWebView/Utilities.h>
#include <LibWebView/WorkerAgentManager.h>

namespace {

class TestApplication : public Test::HeadlessApplication {
    WEB_VIEW_APPLICATION(TestApplication)

public:
    explicit TestApplication(Optional<ByteString> ladybird_binary_path)
        : Test::HeadlessApplication(move(ladybird_binary_path))
    {
    }

    virtual void create_platform_options(WebView::BrowserOptions& browser_options, WebView::RequestServerOptions&, WebView::WebContentOptions&) override
    {
        browser_options.headless_mode = WebView::HeadlessMode::Test;
        browser_options.disable_sql_database = WebView::DisableSQLDatabase::Yes;
        browser_options.allow_popups = WebView::AllowPopups::Yes;
    }
};

// Connects a new RequestServer client the way the UI process does for its helpers, and asks RequestServer which ID
// it gave the client. The clients stay connected until the test ends, as RequestServer reuses the IDs of closed ones.
Vector<NonnullRefPtr<Requests::RequestClient>> s_clients;

int client_id_of(Requests::RequestClient& client)
{
    return client.send_sync<Messages::RequestServer::GetClientId>()->client_id();
}

int connect_request_server_client(WebView::BrowsingSession& session)
{
    auto connection = MUST(WebView::connect_new_request_server_client(session, RequestServer::SiteBinding::Bound));
    auto client = make_ref_counted<Requests::RequestClient>(MUST(connection.handle.create_transport()));
    auto client_id = client->send_sync<Messages::RequestServer::GetClientId>()->client_id();
    s_clients.append(move(client));
    return client_id;
}

}

TEST_CASE(request_server_snapshots_report_session_privacy)
{
    Test::HeadlessTestEnvironment environment { "TestRequestServerSnapshots"sv };
    auto app = TRY_OR_FAIL(environment.create_application<TestApplication>());

    auto& manager = WebView::Application::request_server_manager();
    auto& regular_session = WebView::Application::default_session();
    auto private_session = WebView::Application::session_for_new_view(WebView::IsPrivate::Yes);
    auto site = "https://example.com"_utf16;
    (void)TRY_OR_FAIL(manager.instance_for_site(regular_session, site));
    (void)TRY_OR_FAIL(manager.instance_for_site(*private_session, site));
    (void)TRY_OR_FAIL(manager.browser_instance(*private_session));

    auto snapshots = WebView::process_snapshots(WebView::Application::process_manager());
    auto site_url = URL::Parser::basic_parse(site);
    auto has_request_server = [&](Optional<URL::URL> const& url, WebView::IsPrivate is_private) {
        auto match = snapshots.first_matching([&](auto const& snapshot) {
            return snapshot.type == WebView::ProcessType::RequestServer && snapshot.site_url == url && snapshot.is_private == is_private;
        });
        return match.has_value();
    };
    for (auto is_private : { WebView::IsPrivate::No, WebView::IsPrivate::Yes }) {
        EXPECT(has_request_server(site_url, is_private));
        EXPECT(has_request_server({}, is_private));
    }
}

TEST_CASE(request_server_network_authorization_uses_client_page_ownership)
{
    Test::HeadlessTestEnvironment environment { "TestRequestServerNetworkAuthorization"sv };
    auto app = TRY_OR_FAIL(environment.create_application<TestApplication>());

    auto theme = TRY_OR_FAIL(Gfx::load_system_theme(LexicalPath::join(WebView::s_ladybird_resource_root, "themes"sv, "Default.ini"sv).string()));
    auto public_url = URL::Parser::basic_parse("https://public.example/"sv).release_value();
    Vector<ByteString> public_addresses { "93.184.216.34"sv };
    Vector<ByteString> private_addresses { "127.0.0.1"sv };
    auto authorize = [&](int client_id, Web::PageId page_id, ReadonlySpan<ByteString> resolved_addresses) {
        return WebView::Application::request_server_control_client().on_authorize_network_access(client_id, page_id.value(), public_url, resolved_addresses, false);
    };
    auto client_id_for = [](WebView::HeadlessWebView& view) {
        auto client_id = view.page().client().request_server_site_bindings().client_id();
        VERIFY(client_id.has_value());
        return *client_id;
    };

    auto forged_page_id = Web::PageId { 0xdeadbeef };
    auto unknown_client_decision = authorize(-1, forged_page_id, private_addresses);
    EXPECT(unknown_client_decision.is_restricted);
    EXPECT(!unknown_client_decision.is_allowed);

    auto ui_client = TRY_OR_FAIL(WebView::Application::request_server_client());
    auto ui_decision = authorize(ui_client->request_server_client_id(), forged_page_id, private_addresses);
    EXPECT(!ui_decision.is_restricted);
    EXPECT(ui_decision.is_allowed);

    auto legitimate_view = WebView::HeadlessWebView::create(theme, { 800, 600 });
    auto ordinary_decision = authorize(client_id_for(*legitimate_view), legitimate_view->page().id(), private_addresses);
    EXPECT(!ordinary_decision.is_restricted);
    EXPECT(ordinary_decision.is_allowed);

    auto check_shared_renderer = [&](bool parent_is_restricted, bool popup_is_restricted) {
        auto parent = WebView::HeadlessWebView::create(theme, { 800, 600 });
        OwnPtr<WebView::HeadlessWebView> popup;
        bool popup_loaded = false;
        parent->on_new_web_view = [&](auto, auto, WebView::CanonicalTraversable& traversable) {
            popup = WebView::HeadlessWebView::create_child(*parent, traversable);
            popup->on_load_finish = [&](auto const&) { popup_loaded = true; };
            return popup->handle();
        };
        parent->run_javascript("window.open('about:blank')"_string);
        Core::EventLoop::current().spin_until([&] { return popup_loaded; });

        VERIFY(&parent->page().client() == &popup->page().client());
        parent->set_mcp_access_allowed(parent_is_restricted);
        popup->set_mcp_access_allowed(popup_is_restricted);

        auto ordinary_page_id = parent_is_restricted ? popup->page().id() : parent->page().id();
        auto private_decision = authorize(client_id_for(*parent), ordinary_page_id, private_addresses);
        EXPECT(private_decision.is_restricted == (parent_is_restricted || popup_is_restricted));
        EXPECT(private_decision.is_allowed == !(parent_is_restricted || popup_is_restricted));
    };
    check_shared_renderer(false, false);
    check_shared_renderer(true, false);
    check_shared_renderer(false, true);

    auto unknown_page_view = WebView::HeadlessWebView::create(theme, { 800, 600 });
    auto& unknown_page_client = unknown_page_view->page().client();
    VERIFY(!unknown_page_client.may_act_for_page(forged_page_id));
    auto unknown_page_decision = authorize(client_id_for(*unknown_page_view), forged_page_id, private_addresses);
    EXPECT(unknown_page_decision.is_restricted);
    EXPECT(!unknown_page_decision.is_allowed);
    EXPECT(!unknown_page_client.is_open());

    auto claiming_view = WebView::HeadlessWebView::create(theme, { 800, 600 });
    auto victim_view = WebView::HeadlessWebView::create(theme, { 800, 600 });
    auto& claiming_client = claiming_view->page().client();
    VERIFY(&claiming_client != &victim_view->page().client());
    VERIFY(!claiming_client.may_act_for_page(victim_view->page().id()));
    auto mismatched_page_decision = authorize(client_id_for(*claiming_view), victim_view->page().id(), private_addresses);
    EXPECT(mismatched_page_decision.is_restricted);
    EXPECT(!mismatched_page_decision.is_allowed);
    EXPECT(!claiming_client.is_open());

    auto worker_owner_view = WebView::HeadlessWebView::create(theme, { 800, 600 });
    worker_owner_view->load_from_browser_ui(URL::Parser::basic_parse("data:text/html,<title>worker owner</title>"sv).release_value());
    Core::EventLoop::current().spin_until([&] { return worker_owner_view->title() == "worker owner"sv; });
    worker_owner_view->run_javascript(R"js(
        window.worker = new Worker("data:text/javascript,postMessage('ready')");
        worker.onmessage = event => document.title = `worker ${event.data}`;
    )js"_string);
    Core::EventLoop::current().spin_until([&] { return worker_owner_view->title() == "worker ready"sv; });
    worker_owner_view->set_mcp_access_allowed(true);

    WebView::RequestServerSiteBindings* worker_bindings = nullptr;
    WebView::WorkerAgentManager::the().for_each_request_server_site_bindings([&](WebView::RequestServerSiteBindings& bindings) {
        if (!bindings.client_id().has_value())
            return IterationDecision::Continue;
        bool belongs_to_owner = false;
        WebView::WorkerAgentManager::the().for_each_page_owner_of_request_server_client(*bindings.client_id(), [&](WebView::WebContentClient& owner, Web::PageId owner_page_id) {
            belongs_to_owner |= &owner == &worker_owner_view->page().client() && owner_page_id == worker_owner_view->page().id();
            return IterationDecision::Continue;
        });
        if (!belongs_to_owner)
            return IterationDecision::Continue;
        worker_bindings = &bindings;
        return IterationDecision::Break;
    });
    VERIFY(worker_bindings);

    auto original_worker_client_id = *worker_bindings->client_id();
    auto worker_private_decision = authorize(original_worker_client_id, Web::PageId { 0 }, private_addresses);
    EXPECT(worker_private_decision.is_restricted);
    EXPECT(!worker_private_decision.is_allowed);
    auto worker_public_decision = authorize(original_worker_client_id, Web::PageId { 0 }, public_addresses);
    EXPECT(worker_public_decision.is_restricted);
    EXPECT(worker_public_decision.is_allowed);

    auto replacement = TRY_OR_FAIL(worker_bindings->replace_client(Optional<Utf16String> {}));
    VERIFY(worker_bindings->has_connected_client(original_worker_client_id));
    VERIFY(worker_bindings->has_connected_client(replacement.client_id));
    auto original_transition_decision = authorize(original_worker_client_id, Web::PageId { 0 }, private_addresses);
    EXPECT(original_transition_decision.is_restricted);
    EXPECT(!original_transition_decision.is_allowed);
    auto replacement_transition_decision = authorize(replacement.client_id, Web::PageId { 0 }, private_addresses);
    EXPECT(replacement_transition_decision.is_restricted);
    EXPECT(!replacement_transition_decision.is_allowed);

    TRY_OR_FAIL(WebView::WorkerAgentManager::the().simulate_request_server_connection_loss_for_testing(worker_owner_view->page().client(), worker_owner_view->page().id()));
    auto reconnected_worker_client_id = *worker_bindings->client_id();
    EXPECT_NE(reconnected_worker_client_id, original_worker_client_id);
    auto reconnected_worker_decision = authorize(reconnected_worker_client_id, Web::PageId { 0 }, public_addresses);
    EXPECT(reconnected_worker_decision.is_restricted);
    EXPECT(reconnected_worker_decision.is_allowed);
}

// RequestServer asks the UI process for the cookies of a request by the ID of the client that made it. The UI process
// uses the browsing session that it created the client for, so a client of a private session that has since been
// restarted never gets the new session's cookies.

TEST_CASE(request_server_client_sessions)
{
    Test::HeadlessTestEnvironment environment { "TestRequestServerClientSessions"sv };

    auto app = TRY_OR_FAIL(environment.create_application<TestApplication>());

    auto normal_client = connect_request_server_client(WebView::Application::default_session());
    VERIFY(app->session_for_request_server_client(normal_client).ptr() == &WebView::Application::default_session());

    // The views of the first private session keep it alive after the user restarts private browsing.
    auto first_private_session = WebView::Application::session_for_new_view(WebView::IsPrivate::Yes);
    auto first_private_client = connect_request_server_client(*first_private_session);
    auto first_ui_private_client = client_id_of(*TRY_OR_FAIL(WebView::Application::request_server_client(WebView::IsPrivate::Yes)));
    VERIFY(app->session_for_request_server_client(first_ui_private_client) == first_private_session);

    app->reset_private_browsing_session();
    auto second_private_session = WebView::Application::session_for_new_view(WebView::IsPrivate::Yes);
    auto second_private_client = connect_request_server_client(*second_private_session);

    // The UI process's own private client is replaced along with the session, so its requests use the new cookies.
    auto second_ui_private_client = client_id_of(*TRY_OR_FAIL(WebView::Application::request_server_client(WebView::IsPrivate::Yes)));
    VERIFY(app->session_for_request_server_client(second_ui_private_client) == second_private_session);

    VERIFY(first_private_session.ptr() != second_private_session.ptr());
    VERIFY(app->session_for_request_server_client(first_private_client) == first_private_session);
    VERIFY(app->session_for_request_server_client(second_private_client) == second_private_session);

    // A client ID that was never handed out belongs to no session.
    VERIFY(!app->session_for_request_server_client(-1));

    // When RequestServer restarts, every WebContent process gets a replacement client. The one for a view of the old
    // private session must keep using that session's cookies.
    auto theme = TRY_OR_FAIL(Gfx::load_system_theme(LexicalPath::join(WebView::s_ladybird_resource_root, "themes"sv, "Default.ini"sv).string()));
    app->reset_private_browsing_session();
    auto old_private_view = WebView::HeadlessWebView::create(theme, { 800, 600 }, WebView::IsPrivate::Yes);
    auto& old_private_session = old_private_view->page().client().session();
    app->reset_private_browsing_session();
    auto new_private_view = WebView::HeadlessWebView::create(theme, { 800, 600 }, WebView::IsPrivate::Yes);
    auto& new_private_session = new_private_view->page().client().session();
    VERIFY(&old_private_session != &new_private_session);

    // Pages that a private view opens are private too, whether they share its process or get their own.
    Vector<bool> popups_are_private;
    auto open_popup = move(new_private_view->on_new_web_view);
    new_private_view->on_new_web_view = [&](auto activate_tab, auto hints, WebView::CanonicalTraversable& traversable) {
        auto handle = open_popup(activate_tab, hints, traversable);
        popups_are_private.append(WebView::ViewImplementation::find_view_by_handle(handle)->is_private() == WebView::IsPrivate::Yes);
        return handle;
    };
    new_private_view->run_javascript("window.open('about:blank'); window.open('about:blank', '_blank', 'noopener');"_string);
    Core::EventLoop::current().spin_until([&] { return popups_are_private.size() == 2; });
    VERIFY(popups_are_private[0] && popups_are_private[1]);

    // Holding on to the old control client keeps its address from being reused by the replacement.
    NonnullRefPtr<Requests::RequestControlClient> old_control_client = WebView::Application::request_server_control_client();
    WebView::Application::process_manager().for_each_process([](WebView::Process& process) {
        if (process.type() == WebView::ProcessType::RequestServer)
            MUST(Core::System::kill(process.pid(), SIGKILL));
    });
    Core::EventLoop::current().spin_until([&] {
        return &WebView::Application::request_server_control_client() != old_control_client.ptr();
    });

    VERIFY(!app->request_server_client_ids_for_testing(old_private_session).is_empty());
    VERIFY(!app->request_server_client_ids_for_testing(new_private_session).is_empty());

    // RequestServer hands out a client ID only once, so the UI process forgets a client when it disconnects.
    auto disconnecting_client = connect_request_server_client(WebView::Application::default_session());
    VERIFY(app->session_for_request_server_client(disconnecting_client));
    s_clients.clear();
    Core::EventLoop::current().spin_until([&] { return !app->session_for_request_server_client(disconnecting_client); });

    // A worker uses the cookies of the browsing session of the process it runs in, also one that a page's worker
    // starts after the page's private session was restarted, whether or not the next private session has begun.
    auto worker_owner_view = WebView::HeadlessWebView::create(theme, { 800, 600 }, WebView::IsPrivate::Yes);
    worker_owner_view->load_from_browser_ui(URL::Parser::basic_parse("data:text/html,<title>workers</title>"sv).release_value());
    Core::EventLoop::current().spin_until([&] { return worker_owner_view->title() == "workers"sv; });
    auto& worker_owner_session = worker_owner_view->page().client().session();
    worker_owner_view->run_javascript(R"js(
        const script = `
            const nestedWorkers = [];
            onmessage = () => {
                const nestedWorker = new Worker("data:text/javascript,postMessage(0)");
                nestedWorker.onmessage = () => postMessage(nestedWorkers.length);
                nestedWorkers.push(nestedWorker);
            };
            postMessage(0);
        `;
        window.worker = new Worker(`data:text/javascript,${encodeURIComponent(script)}`);
        worker.onmessage = event => document.title = `nested workers: ${event.data}`;
    )js"_string);
    auto wait_for_nested_workers = [&](size_t count) {
        auto title = ByteString::formatted("nested workers: {}", count);
        Core::EventLoop::current().spin_until([&] { return worker_owner_view->title() == title.view(); });
    };
    wait_for_nested_workers(0);

    app->reset_private_browsing_session();
    worker_owner_view->run_javascript("worker.postMessage(null);"_string);
    wait_for_nested_workers(1);
    auto next_private_view = WebView::HeadlessWebView::create(theme, { 800, 600 }, WebView::IsPrivate::Yes);
    VERIFY(&next_private_view->page().client().session() != &worker_owner_session);
    worker_owner_view->run_javascript("worker.postMessage(null);"_string);
    wait_for_nested_workers(2);

    size_t worker_count = 0;
    WebView::WorkerAgentManager::the().for_each_request_server_site_bindings([&](WebView::RequestServerSiteBindings& bindings) {
        VERIFY(app->session_for_request_server_client(*bindings.client_id()).ptr() == &worker_owner_session);
        ++worker_count;
        return IterationDecision::Continue;
    });
    VERIFY(worker_count == 3);
    outln("PASS: RequestServer clients use the cookies of the browsing session they were created for");
}
