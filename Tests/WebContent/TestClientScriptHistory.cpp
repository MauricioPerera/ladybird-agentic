/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <AK/Array.h>
#include <AK/OwnPtr.h>
#include <LibCore/EventLoop.h>
#include <LibGC/Function.h>
#include <LibGC/Root.h>
#include <LibGC/RootVector.h>
#include <LibIPC/Message.h>
#include <LibIPC/RawMessage.h>
#include <LibIPC/Transport.h>
#include <LibJS/Runtime/Realm.h>
#include <LibTest/TestCase.h>
#include <LibThreading/Thread.h>
#include <LibURL/Parser.h>
#include <LibWeb/Bindings/MainThreadVM.h>
#include <LibWeb/DOM/Document.h>
#include <LibWeb/DOM/Element.h>
#include <LibWeb/DOM/ElementFactory.h>
#include <LibWeb/Fetch/Fetching/FetchEngine.h>
#include <LibWeb/Fetch/Infrastructure/HTTP/ResponseView.h>
#include <LibWeb/HTML/BrowsingContext.h>
#include <LibWeb/HTML/DocumentState.h>
#include <LibWeb/HTML/EventLoop/EventLoop.h>
#include <LibWeb/HTML/EventLoop/TaskQueue.h>
#include <LibWeb/HTML/History.h>
#include <LibWeb/HTML/LocalNavigable.h>
#include <LibWeb/HTML/Navigation.h>
#include <LibWeb/HTML/NavigationHistoryEntry.h>
#include <LibWeb/HTML/NavigationParams.h>
#include <LibWeb/HTML/PolicyContainers.h>
#include <LibWeb/HTML/Scripting/Agent.h>
#include <LibWeb/HTML/Scripting/Environments.h>
#include <LibWeb/HTML/Scripting/TemporaryExecutionContext.h>
#include <LibWeb/HTML/SessionHistoryEntry.h>
#include <LibWeb/HTML/Window.h>
#include <LibWeb/Namespace.h>
#include <LibWeb/Page/Page.h>
#include <LibWeb/Platform/EventLoopPlugin.h>
#include <LibWeb/Platform/FontPlugin.h>
#include <WebContent/ConnectionFromClient.h>
#include <WebContent/PageClient.h>
#include <WebContent/PageHost.h>
#include <WebContent/WebContentClientEndpoint.h>

TEST_SETUP
{
    Web::Platform::EventLoopPlugin::install(*new Web::Platform::EventLoopPlugin);
    static Web::Platform::FontPlugin font_plugin { false };
    Web::Platform::FontPlugin::install(font_plugin);
    WebContent::PageClient::set_is_headless(true);
    Web::HTML::Window::set_enable_test_mode(true);
}

namespace {

// Real renderer connection/PageHost/PageClient. The paired peer is kept alive for
// the suite's process lifetime: ConnectionFromClient::die() terminates a renderer
// immediately, so closing a dummy peer is not a valid fixture cleanup mechanism.
// No browser, socket listener, network fetch or production test-control API is used.
// Minimal browser peer for the renderer fixture. It supplies compositor IDs
// through the real generated IPC, not by disabling the compositor or changing
// PageClient. Unexpected synchronous browser services fail immediately rather
// than hanging and being mistaken for a script/history regression.
static RefPtr<Threading::Thread> start_browser_peer(IPC::TransportHandle peer, u64 identity_namespace)
{
    auto thread = Threading::Thread::construct("HistoryTestPeer"sv, [peer = move(peer), next_context = identity_namespace * 1000]() mutable -> intptr_t {
        Core::EventLoop event_loop;
        auto transport = MUST(peer.create_transport());
        for (;;) {
            transport->wait_until_readable();
            auto shutdown = transport->read_as_many_messages_as_possible_without_blocking([&](IPC::Transport::Message&& message) {
                auto header = IPC::RawMessage::read_header(message.bytes.bytes());
                VERIFY(header.has_value());
                VERIFY(header->endpoint_magic == WebContentClientEndpoint::static_magic());
                if (header->message_id == Messages::WebContentClient::AllocateCompositorContextId::static_message_id()) {
                    auto request = MUST(WebContentClientEndpoint::decode_message(message.bytes.bytes(), message.attachments));
                    VERIFY(static_cast<Messages::WebContentClient::AllocateCompositorContextId const&>(*request).page_id() == Web::PageId { 1 });
                    auto reply = MUST(Messages::WebContentClient::AllocateCompositorContextIdResponse::static_encode(Web::CompositorContextId { ++next_context }));
                    MUST(reply.transfer_message(*transport));
                    return;
                }
                // This allow-list is protocol shape only. None of these
                // services is needed by the four actual history contracts.
                Array<i32, 25> unexpected_sync_requests {
                    Messages::WebContentClient::DidAddBlobUrlEntry::static_message_id(),
                    Messages::WebContentClient::DidRemoveBlobUrlEntries::static_message_id(),
                    Messages::WebContentClient::DidRequestBlobUrlEntry::static_message_id(),
                    Messages::WebContentClient::DidStartDownloadWithoutRequest::static_message_id(),
                    Messages::WebContentClient::DidStartDownload::static_message_id(),
                    Messages::WebContentClient::DidRequestAllCookiesWebdriver::static_message_id(),
                    Messages::WebContentClient::DidRequestAllCookiesCookiestore::static_message_id(),
                    Messages::WebContentClient::DidRequestNamedCookie::static_message_id(),
                    Messages::WebContentClient::DidRequestCookie::static_message_id(),
                    Messages::WebContentClient::DidSetCookie::static_message_id(),
                    Messages::WebContentClient::DidIsKnownHstsHost::static_message_id(),
                    Messages::WebContentClient::DidLoseRequestServerConnection::static_message_id(),
                    Messages::WebContentClient::RequestMediaServerConnection::static_message_id(),
                    Messages::WebContentClient::RequestAudioServerConnection::static_message_id(),
                    Messages::WebContentClient::RequestWebrtcClientConnection::static_message_id(),
                    Messages::WebContentClient::RequestImageDecoderConnection::static_message_id(),
                    Messages::WebContentClient::DidRequestStorageUsage::static_message_id(),
                    Messages::WebContentClient::ConnectToStorageArea::static_message_id(),
                    Messages::WebContentClient::ConnectToIndexedDb::static_message_id(),
                    Messages::WebContentClient::IndexedDbInspect::static_message_id(),
                    Messages::WebContentClient::DidRequestNewWebView::static_message_id(),
                    Messages::WebContentClient::DidRequestPermissionSnapshot::static_message_id(),
                    Messages::WebContentClient::DidRequestNotificationsStateForTesting::static_message_id(),
                    Messages::WebContentClient::DidRequestSetSystemFocus::static_message_id(),
                    Messages::WebContentClient::StartWorkerAgent::static_message_id(),
                };
                for (auto id : unexpected_sync_requests) {
                    if (header->message_id == id) {
                        dbgln("History test peer received unexpected synchronous browser request {}", id);
                        VERIFY_NOT_REACHED();
                    }
                }
                // Async browser notifications (title, layout, history reports)
                // are drained. Assertions inspect the real Document and HTML
                // task queue; the original multiprocess UI tests remain intact.
            });
            if (shutdown == IPC::Transport::ShouldShutdown::Yes)
                return 0;
        }
    });
    thread->start();
    return thread;
}

struct Fixture {
    RefPtr<WebContent::ConnectionFromClient> connection;
    RefPtr<Threading::Thread> browser_peer;
    GC::Root<WebContent::PageClient> client;
    GC::Root<Web::HTML::LocalNavigable> traversable;
};

struct NewDocument {
    GC::Root<Web::DOM::Document> document;
    NonnullRefPtr<Web::HTML::SessionHistoryEntry> entry;
};

static Fixture& create_fixture()
{
    // Every case creates its Core::EventLoop before initializing the agent,
    // matching WebContent/main.cpp and TestWorkerPageHost's initialization order.
    static bool initialized = false;
    if (!initialized) {
        Web::Bindings::initialize_agent(Web::HTML::AgentType::SimilarOriginWindow);
        auto& agent = Web::HTML::surrounding_agent();
        agent.fetch_executor = Web::Fetch::Fetching::create_inline_fetch_executor(agent.network_activity_observers);
        initialized = true;
    }
    // Intentionally retained until this test-suite subprocess exits. See above.
    auto& fixture = *new Fixture;
    // LocalNavigable::local_navigable_with_id searches a thread-global registry,
    // not a per-connection one. Retained fixtures must not reuse its namespace.
    static u64 next_fixture_namespace = 57;
    auto const fixture_namespace = next_fixture_namespace++;
    VERIFY(fixture_namespace > 0);
    auto pair = MUST(IPC::Transport::create_paired());
    fixture.browser_peer = start_browser_peer(move(pair.remote_handle), fixture_namespace);
    fixture.connection = WebContent::ConnectionFromClient::construct(move(pair.local), true);
    auto initial_entry = Web::HTML::create_initial_session_history_entry_descriptor({ fixture_namespace, 3 }, {}, {});
    fixture.connection->page_host().initialize(Web::PageId { 1 }, {}, { fixture_namespace, 1 }, { fixture_namespace, 100 },
        move(initial_entry), { fixture_namespace, 2 }, Web::HTML::VisibilityState::Visible);
    auto page_client = fixture.connection->page_host().page(Web::PageId { 1 });
    VERIFY(page_client.has_value());
    fixture.client = &page_client.value();
    fixture.traversable = fixture.client->page().local_traversable();
    VERIFY(Web::HTML::local_navigable_with_id(fixture.traversable->id()).ptr() == fixture.traversable.ptr());
    return fixture;
}

static NewDocument create_and_activate_document(Fixture& fixture)
{
    auto& traversable = *fixture.traversable;
    auto previous_document = traversable.active_document();
    auto& heap = Web::Bindings::main_thread_vm().heap();
    auto base_url = URL::Parser::basic_parse("https://navigation-fixture.invalid/page"sv).release_value();
    auto url = URL::about_srcdoc();
    auto response = Web::Fetch::Infrastructure::Response::create();
    response->set_url_list({ url });
    auto response_view = Web::Fetch::Infrastructure::ResponseView::create(
        previous_document->relevant_settings_object().realm(), response);
    auto params = heap.allocate<Web::HTML::NavigationParams>(
        Optional<Utf16String> {}, GC::Ptr<Web::HTML::LocalNavigable> { &traversable }, nullptr,
        response_view, nullptr, nullptr, Web::HTML::OpenerPolicyEnforcementResult { .url = url, .origin = base_url.origin(), .opener_policy = {} }, nullptr,
        base_url.origin(), Web::HTML::PolicyContainer::create(), Web::HTML::SandboxingFlagSet {},
        Web::ReferrerPolicy::ReferrerPolicy::EmptyString, Web::HTML::OpenerPolicy {},
        Web::Bindings::NavigationTimingType::Navigate, Optional<URL::URL> { base_url },
        Web::HTML::UserNavigationInvolvement::None);
    params->browsing_context = previous_document->browsing_context();

    // The production navigation constructor creates a fresh non-initial Document
    // and Window/Navigation objects. Never clear latest_entry on an initialized
    // document, and never pre-populate/fake its Navigation API entry list.
    auto document_or_exception = Web::DOM::Document::create_and_initialize(
        Web::DOM::Document::Type::HTML, "text/html"_utf16_fly_string, *params);
    VERIFY(!document_or_exception.is_exception());
    auto document = document_or_exception.release_value();
    VERIFY(!document->is_initial_about_blank());
    VERIFY(!document->latest_entry());
    VERIFY(document->window()->navigation()->entry_list().is_empty());

    // A real minimal DOM allows the public document.title setter to provide an
    // observable marker. Without a head element that setter is specified to do
    // nothing, which would invalidate the test's observations.
    auto html = MUST(Web::DOM::create_element(*document, "html"_utf16_fly_string, Web::Namespace::HTML));
    auto head = MUST(Web::DOM::create_element(*document, "head"_utf16_fly_string, Web::Namespace::HTML));
    auto body = MUST(Web::DOM::create_element(*document, "body"_utf16_fly_string, Web::Namespace::HTML));
    MUST(document->append_child(html));
    MUST(html->append_child(head));
    MUST(html->append_child(body));

    auto state = Web::HTML::DocumentState::create(fixture.client->allocate_cross_process_id());
    state->set_origin(document->origin());
    state->set_about_base_url(base_url);
    auto entry = Web::HTML::SessionHistoryEntry::create();
    entry->set_url(url);
    entry->set_document_state(state);
    entry->set_step(0);
    traversable.activate_history_entry(entry, document);
    VERIFY(document->is_fully_active());
    VERIFY(document->window()->associated_document().id() == document->id());
    VERIFY(!document->latest_entry());
    return { document, move(entry) };
}

static void queue_initial_history_application(NewDocument const& target)
{
    Web::HTML::queue_global_task(Web::HTML::Task::Source::NavigationAndTraversal,
        Web::HTML::relevant_global_object(*target.document),
        GC::create_function(Web::Bindings::main_thread_vm().heap(),
            GC::captures(GC::Ref { *target.document }, target.entry), [](auto& document, auto& entry) {
                // This is the production document history algorithm, not a fake
                // setter of latest_entry, history length or navigation entries.
                document->update_for_history_step_application(entry, false, 1, 0,
                    Web::Bindings::NavigationType::Replace,
                    Vector<NonnullRefPtr<Web::HTML::SessionHistoryEntry>> { entry });
            }));
}

// Deterministic dispatch of actual queued HTML tasks. No sleep, elapsed-time
// success condition, retrying navigation or probabilistic stress loop. The bound
// only catches unexpected task production; absence of runnable work fails now.
template<typename Predicate>
static void drain_html_until(Predicate predicate)
{
    auto& event_loop = Web::HTML::main_thread_event_loop();
    VERIFY(!event_loop.execution_paused());
    for (size_t dispatched = 0; dispatched < 128 && !predicate(); ++dispatched) {
        auto task = GC::Root { event_loop.task_queue().take_first_runnable() };
        VERIFY(task);
        task->execute();
        event_loop.perform_a_microtask_checkpoint();
    }
    VERIFY(predicate());
}

static void drain_runnable_html_tasks()
{
    auto& queue = Web::HTML::main_thread_event_loop().task_queue();
    drain_html_until([&] { return !queue.has_runnable_tasks(); });
}

}

TEST_CASE(client_script_waits_for_real_history_initialization)
{
    Core::EventLoop core_loop;
    auto& fixture = create_fixture();
    auto target = create_and_activate_document(fixture);
    // A loaded document pushes a fragment entry. Location::navigate instead
    // replaces the entry while still loading and without transient activation;
    // the separate case below covers that contract, not a relaxed assertion.
    target.document->completely_finish_loading();
    VERIFY(target.document->is_completely_loaded());
    {
        // pause() needs a current Window, but microtask checkpoints below
        // require the execution-context stack to be empty, as in real tasks.
        Web::HTML::TemporaryExecutionContext context { target.document->relevant_settings_object() };
        auto pause = Web::HTML::main_thread_event_loop().pause(Web::HTML::EventLoop::UpdateTheRendering::No);
        queue_initial_history_application(target);
        fixture.client->run_javascript("location.hash = 'fragment'; document.title = 'AFTER';"sv);
        // This is the forced CI interval: active non-initial document, queued
        // initial history application, and a real console command received now.
        EXPECT(!target.document->latest_entry());
        EXPECT(target.document->title().is_empty());
        EXPECT(!target.document->url().fragment().has_value());
    }
    drain_html_until([&] { return target.document->title() == "AFTER"sv; });
    EXPECT(target.document->url().fragment() == "fragment"sv);
    EXPECT(target.document->latest_entry() == fixture.traversable->active_session_history_entry());
    EXPECT_EQ(target.document->history()->m_length, 2u);
    EXPECT_EQ(target.document->history()->m_index, 1u);
    auto navigation = target.document->window()->navigation();
    EXPECT_EQ(navigation->entries().size(), 2u);
    VERIFY(navigation->current_entry());
    EXPECT(&navigation->current_entry()->session_history_entry() == target.document->latest_entry().ptr());
    EXPECT(navigation->current_entry()->session_history_entry().url().fragment() == "fragment"sv);
    fixture.client->page().client().page_did_close();
}

TEST_CASE(client_fragment_command_preserves_replace_semantics_while_loading)
{
    Core::EventLoop core_loop;
    auto& fixture = create_fixture();
    auto target = create_and_activate_document(fixture);
    VERIFY(!target.document->is_completely_loaded());
    {
        Web::HTML::TemporaryExecutionContext context { target.document->relevant_settings_object() };
        auto pause = Web::HTML::main_thread_event_loop().pause(Web::HTML::EventLoop::UpdateTheRendering::No);
        queue_initial_history_application(target);
        fixture.client->run_javascript("location.hash = 'loading'; document.title = 'LOADING';"sv);
        EXPECT(!target.document->latest_entry());
        EXPECT(target.document->title().is_empty());
    }
    drain_html_until([&] { return target.document->title() == "LOADING"sv; });
    EXPECT_EQ(target.document->url().fragment(), "loading"sv);
    EXPECT_EQ(target.document->history()->m_length, 1u);
    EXPECT_EQ(target.document->history()->m_index, 0u);
    auto navigation = target.document->window()->navigation();
    EXPECT_EQ(navigation->entries().size(), 1u);
    VERIFY(navigation->current_entry());
    EXPECT(&navigation->current_entry()->session_history_entry() == target.document->latest_entry().ptr());
    fixture.client->page().client().page_did_close();
}

TEST_CASE(client_commands_keep_fifo_across_the_history_initialization_boundary)
{
    Core::EventLoop core_loop;
    auto& fixture = create_fixture();
    auto target = create_and_activate_document(fixture);
    {
        Web::HTML::TemporaryExecutionContext context { target.document->relevant_settings_object() };
        auto pause = Web::HTML::main_thread_event_loop().pause(Web::HTML::EventLoop::UpdateTheRendering::No);
        queue_initial_history_application(target);
        fixture.client->run_javascript("document.title += 'A';"sv);
        EXPECT(target.document->title().is_empty());
    }
    // Stop immediately after initialization, before command A. A conditional
    // defer lets B execute immediately here and would produce BA, violating FIFO.
    drain_html_until([&] { return !!target.document->latest_entry(); });
    EXPECT(target.document->title().is_empty());
    fixture.client->run_javascript("document.title += 'B';"sv);
    drain_runnable_html_tasks();
    EXPECT_EQ(target.document->title(), "AB"sv);
    fixture.client->page().client().page_did_close();
}

TEST_CASE(closing_a_page_cancels_its_queued_client_script)
{
    Core::EventLoop core_loop;
    auto& fixture = create_fixture();
    auto target = create_and_activate_document(fixture);
    {
        Web::HTML::TemporaryExecutionContext context { target.document->relevant_settings_object() };
        auto pause = Web::HTML::main_thread_event_loop().pause(Web::HTML::EventLoop::UpdateTheRendering::No);
        queue_initial_history_application(target);
        fixture.client->run_javascript("document.title = 'MUST NOT RUN';"sv);
        fixture.client->page().client().page_did_close();
        EXPECT(target.document->title().is_empty());
    }
    drain_runnable_html_tasks();
    EXPECT(target.document->title().is_empty());
}

TEST_CASE(replacing_a_document_does_not_retarget_its_queued_client_script)
{
    Core::EventLoop core_loop;
    auto& fixture = create_fixture();
    auto original = create_and_activate_document(fixture);
    GC::Root<Web::DOM::Document> replacement_document;
    {
        Web::HTML::TemporaryExecutionContext context { original.document->relevant_settings_object() };
        auto pause = Web::HTML::main_thread_event_loop().pause(Web::HTML::EventLoop::UpdateTheRendering::No);
        queue_initial_history_application(original);
        fixture.client->run_javascript("location.hash = 'STALE'; document.title = 'STALE';"sv);
        auto replacement = create_and_activate_document(fixture);
        replacement_document = replacement.document;
        queue_initial_history_application(replacement);
        fixture.client->run_javascript("document.title = 'REPLACEMENT';"sv);
        // Actual outgoing-document destruction removes its queued tasks.
        original.document->destroy();
    }
    drain_runnable_html_tasks();
    EXPECT(original.document->title().is_empty());
    EXPECT_EQ(replacement_document->title(), "REPLACEMENT"sv);
    EXPECT(!replacement_document->url().fragment().has_value());
    EXPECT_EQ(replacement_document->window()->navigation()->entries().size(), 1u);
    fixture.client->page().client().page_did_close();
}
