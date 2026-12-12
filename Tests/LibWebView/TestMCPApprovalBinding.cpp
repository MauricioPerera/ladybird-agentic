/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include "HeadlessTest.h"
#include "ReportServer.h"
#include <AK/JsonArray.h>
#include <AK/LexicalPath.h>
#include <AK/ScopeGuard.h>
#include <LibCore/File.h>
#include <LibCore/System.h>
#include <LibGfx/SystemTheme.h>
#include <LibTest/TestCase.h>
#include <LibURL/InternalURLs.h>
#include <LibURL/Parser.h>
#include <LibURL/URL.h>
#include <LibWebView/CanonicalTraversable.h>
#include <LibWebView/HeadlessWebView.h>
#include <LibWebView/Utilities.h>
#include <LibWebView/Vault/VaultStore.h>
#include <unistd.h>

namespace {

static NonnullOwnPtr<WebView::HeadlessWebView> create_view()
{
    auto theme = MUST(Gfx::load_system_theme(LexicalPath::join(WebView::s_ladybird_resource_root, "themes"sv, "Default.ini"sv).string()));
    auto view = WebView::HeadlessWebView::create(theme, { 800, 600 }, WebView::IsPrivate::No, "agent"_string);
    view->set_mcp_access_mode(WebView::MCPAccessMode::Full);
    bool initially_loaded = false;
    view->on_load_finish = [&](auto const&) { initially_loaded = true; };
    Core::EventLoop::current().spin_until([&] { return initially_loaded; });
    view->on_load_finish = {};
    return view;
}

static void load_blank(WebView::HeadlessWebView& view)
{
    bool finished = false;
    view.on_load_finish = [&](auto const&) { finished = true; };
    view.load_from_browser_ui(URL::about_blank());
    Core::EventLoop::current().spin_until([&] { return finished; });
    view.on_load_finish = {};
}

struct UIIntercept {
    Function<void(bool)> reply;
    JsonObject native_binding;
    size_t dismissed { 0 };

    void attach(WebView::HeadlessWebView& view)
    {
        view.on_request_mcp_action_approval = [this](JsonObject const& binding, String const&, String const&, String const&, Function<void(bool)> callback) -> Function<void()> {
            native_binding = binding;
            reply = move(callback);
            return [this] { ++dismissed; };
        };
    }
};

}

TEST_CASE(human_vault_read_only_never_grants_agent_write_and_operator_block_revokes_lease)
{
    Test::HeadlessTestEnvironment environment("HumanVaultA2FScope"sv);
    ReportServerTest::ReportServer server;
    server.respond_with({ .status = 200, .body = "Scoped fixture"sv, .extra_headers = {} });
    auto url = URL::Parser::basic_parse(server.endpoint()).value();
    auto path = LexicalPath::join(environment.directory(), "permissions.json"sv).string();
    JsonObject policy;
    policy.set("version"sv, 1);
    policy.set("revision"sv, 1);
    policy.set("administration"sv, false);
    auto write_policy = [&](StringView mode) {
        JsonObject rule;
        rule.set("container_id"sv, "agent"sv);
        rule.set("origin"sv, url.origin().serialize());
        rule.set("path"sv, "/"sv);
        rule.set("mode"sv, mode);
        rule.set("documents"sv, false);
        rule.set("events"sv, false);
        JsonArray rules;
        rules.must_append(move(rule));
        policy.set("rules"sv, move(rules));
        auto file = MUST(Core::File::open(path, Core::File::OpenMode::Write | Core::File::OpenMode::Truncate));
        auto serialized = policy.serialized();
        MUST(file->write_until_depleted(serialized.bytes()));
    };
    write_policy("blocked"sv); // Simulated operator commits only in this fixture.
    auto option = MUST(String::formatted("--mcp-permissions-file={}", path));
    Array options { "--mcp-allow-private-network"sv, option.bytes_as_string_view() };
    auto application = MUST(environment.create_application(options));
    auto view = create_view();
    bool loaded = false;
    view->on_load_finish = [&](auto const&) { loaded = true; };
    view->load_from_browser_ui(url);
    Core::EventLoop::current().spin_until([&] { return loaded; });
    view->on_load_finish = {};
    JsonObject args;
    args.set("tab_id"sv, view->view_id());
    args.set("container_id"sv, "agent"sv);
    args.set("actor"sv, "synthetic-human"sv);
    args.set("stream_id"sv, "synthetic-stream"sv);
    args.set("dispatch_correlation"sv, "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"sv);
    args.set("kind"sv, "vault_entry"sv);
    args.set("operation_scope"sv, "page"sv);
    auto request = [&](StringView action, JsonObject input) {
        Optional<MCP::HumanApprovalReply> output;
        application->human_approval_request(action, move(input), [&](auto reply) { output = move(reply); });
        VERIFY(output.has_value());
        return output.release_value();
    };
    EXPECT_EQ(request("arm"sv, args).status, 403u);
    write_policy("read_only"sv);
    auto before = policy.serialized();
    JsonObject binding;
    size_t detaches = 0;
    view->on_human_mcp_approval_command = [&](JsonObject command, Function<void(JsonObject)> reply) {
        JsonObject result;
        if (command.get_string("action"sv) == "present_vault"sv) {
            binding = *command.get_object("binding"sv);
            result.set("presented"sv, true);
        } else if (command.get_string("action"sv) == "attach"sv) {
            result.set("attached"sv, true);
        } else if (command.get_string("action"sv) == "detach"sv) {
            ++detaches;
        }
        reply(move(result));
    };
    auto arm = request("arm"sv, args);
    VERIFY(arm.status == 201);
    auto auth = arm.body;
    auth.set("actor"sv, "synthetic-human"sv);
    auth.set("stream_id"sv, "synthetic-stream"sv);
    EXPECT_EQ(request("present"sv, auth).status, 200u);
    EXPECT(application->human_vault_binding_current(binding));
    auto current_file = MUST(Core::File::open(path, Core::File::OpenMode::Read));
    auto bytes = MUST(current_file->read_until_eof());
    EXPECT_EQ(StringView(bytes), before.bytes_as_string_view());
    JsonObject login;
    login.set("tab_id"sv, view->view_id());
    EXPECT(application->authorize_agent_tool("login_with_credential"sv, login).has_value());
    write_policy("blocked"sv);
    application->human_approval_permissions_changed();
    EXPECT_EQ(detaches, 1u);
    EXPECT(!application->human_vault_binding_current(binding));
    EXPECT_EQ(request("frame"sv, auth).status, 404u);
    EXPECT_EQ(request("arm"sv, args).status, 403u);
}

TEST_CASE(human_notification_prompt_identity_does_not_cancel_a_later_same_origin_request)
{
    Test::HeadlessTestEnvironment environment("HumanNotificationIdentity"sv);
    auto application = MUST(environment.create_application());
    auto view = create_view();
    using Web::Permissions::PermissionName;
    using Web::Permissions::PromptOutcome;
    WebView::PermissionPromptRequest request { PermissionName::Notifications, URL::Parser::basic_parse("https://fixture.example"sv)->origin() };
    Optional<PromptOutcome> first;
    view->set_next_permission_prompt_outcome_for_testing(PermissionName::Notifications, PromptOutcome::AllowAlways, true);
    view->request_permission_prompt(request, [&](auto result) { first = result; });
    auto original = view->pending_notification_prompt();
    VERIFY(original.has_value());
    EXPECT(original->prompt_id != 0u);
    view->cancel_permission_prompt(original->prompt_id);
    EXPECT(first == PromptOutcome::Ignored);
    Optional<PromptOutcome> later;
    view->set_next_permission_prompt_outcome_for_testing(PermissionName::Notifications, PromptOutcome::AllowAlways, true);
    view->request_permission_prompt(request, [&](auto result) { later = result; });
    auto current = view->pending_notification_prompt();
    VERIFY(current.has_value());
    EXPECT(current->prompt_id != original->prompt_id);
    EXPECT(!current->is_same_request_as(*original));
    view->cancel_permission_prompt(original->prompt_id);
    EXPECT(!later.has_value());
    EXPECT(view->pending_notification_prompt().has_value());
    view->cancel_permission_prompt(current->prompt_id);
    EXPECT(later == PromptOutcome::Ignored);
}

TEST_CASE(human_vault_webui_real_renderer_keeps_scope_and_disabled_foreign_records)
{
    // Real renderer, trusted WebUI IPC and VaultStore in a fresh test profile.
    // The human HTTP principal and Qt presentation are explicit in-process
    // doubles here; Qt and authenticated transport have separate tests.
    Test::HeadlessTestEnvironment environment("HumanVaultWebUI"sv);
    Array options { "--mcp-allow-private-network"sv };
    auto application = MUST(environment.create_application(options));
    auto source = create_view();
    ReportServerTest::ReportServer server;
    server.respond_with({ .status = 200, .body = "<title>Disposable Vault source</title>"sv, .extra_headers = "Content-Type: text/html\r\n"sv });
    auto url = URL::Parser::basic_parse(server.endpoint()).value();
    bool loaded = false;
    source->on_load_finish = [&](auto const&) { loaded = true; };
    source->load_from_browser_ui(url);
    Core::EventLoop::current().spin_until([&] { return loaded; });
    source->on_load_finish = {};

    OwnPtr<WebView::HeadlessWebView> owned;
    source->on_human_mcp_approval_command = [&](JsonObject command, Function<void(JsonObject)> reply) {
        JsonObject result;
        auto action = command.get_string("action"sv);
        if (action == "present_vault"sv) {
            owned = WebView::HeadlessWebView::create_owned(*source);
            result.set("presented"sv, application->bind_human_vault_view(source->view_id(), owned->view_id(), *command.get_object("binding"sv)));
        } else if (action == "attach"sv) {
            result.set("attached"sv, true);
        } else if (action == "detach"sv) {
            result.set("detached"sv, true);
        }
        reply(move(result));
    };
    auto request = [&](StringView action, JsonObject input) {
        Optional<MCP::HumanApprovalReply> output;
        application->human_approval_request(action, move(input), [&](auto reply) { output = move(reply); });
        VERIFY(output.has_value());
        return output.release_value();
    };
    JsonObject args;
    args.set("tab_id"sv, source->view_id());
    args.set("container_id"sv, "agent"sv);
    args.set("actor"sv, "synthetic-human"sv);
    args.set("stream_id"sv, "synthetic-stream"sv);
    args.set("dispatch_correlation"sv, "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"sv);
    args.set("kind"sv, "vault_entry"sv);
    args.set("operation_scope"sv, "page"sv);
    auto arm = request("arm"sv, args);
    VERIFY(arm.status == 201);
    auto auth = arm.body;
    auth.set("actor"sv, "synthetic-human"sv);
    auth.set("stream_id"sv, "synthetic-stream"sv);
    VERIFY(request("present"sv, auth).status == 200);
    VERIFY(owned);
    EXPECT(!owned->is_mcp_access_allowed());
    loaded = false;
    owned->on_load_finish = [&](auto const&) { loaded = true; };
    owned->load_from_browser_ui(URL::about_vault());
    Core::EventLoop::current().spin_until([&] { return loaded; });
    owned->on_load_finish = {};

    WebView::VaultCredential foreign;
    foreign.id = "foreign-disabled"_string;
    foreign.label = "Foreign canary"_string;
    foreign.container_id = "other"_string;
    foreign.allowed_origins.append(url.origin().serialize());
    foreign.password = "synthetic-foreign-canary"_string;
    foreign.enabled = false;
    auto original = MUST(application->vault_store().save_credential(foreign));
    auto payload = [&](StringView id, StringView profile) {
        JsonObject value;
        value.set("id"sv, id);
        value.set("label"sv, "Synthetic credential"sv);
        value.set("containerId"sv, profile);
        JsonArray origins;
        origins.must_append(url.origin().serialize());
        value.set("allowedOrigins"sv, move(origins));
        value.set("username"sv, "fixture-user"sv);
        value.set("password"sv, "synthetic-local-only"sv);
        value.set("enabled"sv, true);
        return value;
    };
    unsigned action_index = 0;
    auto action_from_webui = [&](StringView action, JsonValue data, bool expected) {
        auto prefix = MUST(String::formatted("VAULT-RESULT-{}-", ++action_index));
        bool finished = false;
        owned->on_title_change = [&](auto const& title) { finished = title.to_well_formed_utf8().starts_with_bytes(prefix.bytes_as_string_view()); };
        owned->run_javascript(MUST(String::formatted(R"JS((() => {{
            const listener = event => {{
                if (event.detail.name !== 'actionResult') return;
                document.removeEventListener('WebUIMessage', listener);
                document.title = {} + (event.detail.data.ok ? 'ok' : 'denied');
            }};
            document.addEventListener('WebUIMessage', listener);
            const send = () => ladybird.sendMessage({}, {});
            if (window.ladybird) send(); else document.addEventListener('WebUILoaded', send, {{ once: true }});
        }})())JS",
            JsonValue { prefix }.serialized(), JsonValue { action }.serialized(), data.serialized())));
        Core::EventLoop::current().spin_until([&] { return finished; });
        owned->on_title_change = {};
        EXPECT_EQ(owned->title().to_well_formed_utf8(), MUST(String::formatted("{}{}", prefix, expected ? "ok"sv : "denied"sv)));
    };
    auto save_from_webui = [&](JsonObject data, bool expected) { action_from_webui("saveCredential"sv, move(data), expected); };
    save_from_webui(payload("foreign-disabled"sv, "agent"sv), false);
    auto unchanged = application->vault_store().get_credential("foreign-disabled"sv, true);
    VERIFY(unchanged.has_value());
    EXPECT_EQ(unchanged->container_id, original.container_id);
    EXPECT_EQ(unchanged->password, original.password);
    EXPECT_EQ(unchanged->updated_at_ms, original.updated_at_ms);
    EXPECT(!unchanged->enabled);
    JsonObject enable_foreign;
    enable_foreign.set("id"sv, "foreign-disabled"sv);
    enable_foreign.set("enabled"sv, true);
    action_from_webui("setCredentialEnabled"sv, move(enable_foreign), false);
    action_from_webui("deleteCredential"sv, "foreign-disabled"sv, false);
    JsonObject totp_foreign;
    totp_foreign.set("id"sv, "foreign-disabled"sv);
    action_from_webui("testTotp"sv, move(totp_foreign), false);
    VERIFY(application->vault_store().get_credential("foreign-disabled"sv, true).has_value());
    save_from_webui(payload("local"sv, "agent"sv), true);
    auto saved = application->vault_store().get_credential("local"sv, true);
    VERIFY(saved.has_value());
    EXPECT_EQ(saved->password, "synthetic-local-only"sv);
    auto disabled = payload("local-disabled"sv, "agent"sv);
    disabled.set("enabled"sv, false);
    save_from_webui(move(disabled), true);
    JsonObject enable_local;
    enable_local.set("id"sv, "local-disabled"sv);
    enable_local.set("enabled"sv, true);
    action_from_webui("setCredentialEnabled"sv, move(enable_local), true);
    EXPECT(application->vault_store().get_credential("local-disabled"sv, true)->enabled);
    save_from_webui(payload("wrong-profile"sv, "other"sv), false);
    EXPECT(!application->vault_store().get_credential("wrong-profile"sv, true).has_value());
    auto multi = payload("multi-origin"sv, "agent"sv);
    auto origins = multi.get_array("allowedOrigins"sv).value();
    origins.must_append("https://other.example"sv);
    multi.set("allowedOrigins"sv, move(origins));
    save_from_webui(move(multi), false);
    EXPECT(!application->vault_store().get_credential("multi-origin"sv, true).has_value());
    bool state_received = false;
    owned->on_title_change = [&](auto const& title) { state_received = title.to_well_formed_utf8().starts_with_bytes("VAULT-STATE-"sv); };
    owned->run_javascript(MUST(String::formatted(R"JS((() => {{
        const listener = event => {{
            if (event.detail.name !== 'stateUpdated') return;
            document.removeEventListener('WebUIMessage', listener);
            const state = event.detail.data;
            const ok = state.humanScope?.containerId === 'agent'
                && state.credentials.length === 2
                && state.credentials.every(c => c.containerId === 'agent' && c.allowedOrigins.length === 1
                    && c.allowedOrigins[0] === {} && !('password' in c) && !('totpSecret' in c))
                && state.tabs.length === 1 && state.tabs[0].id === {}
                && state.containers.every(c => c.id === 'agent')
                && Object.keys(state.policy).length === 0 && state.storageDirectory === '';
            document.title = 'VAULT-STATE-' + (ok ? 'ok' : 'denied');
        }};
        document.addEventListener('WebUIMessage', listener);
        ladybird.sendMessage('loadState');
    }})())JS",
        JsonValue { url.origin().serialize() }.serialized(), source->view_id())));
    Core::EventLoop::current().spin_until([&] { return state_received; });
    owned->on_title_change = {};
    EXPECT_EQ(owned->title().to_well_formed_utf8(), "VAULT-STATE-ok"sv);
    EXPECT_EQ(request("close"sv, auth).status, 200u);
    save_from_webui(payload("after-close"sv, "agent"sv), false);
    EXPECT(!application->vault_store().get_credential("after-close"sv, true).has_value());
}

TEST_CASE(native_human_credential_cannot_be_read_or_written_by_group_or_others)
{
    for (mode_t mode : { 0644, 0640, 0604, 0620, 0440 }) {
        Test::HeadlessTestEnvironment environment("MCPHumanCredentialMode"sv);
        auto path = LexicalPath::join(environment.directory(), "human-token"sv).string();
        auto file = MUST(Core::File::open(path, Core::File::OpenMode::Write | Core::File::OpenMode::Truncate));
        MUST(file->write_until_depleted("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n"sv.bytes()));
        file->close();
        MUST(Core::System::chmod(path, mode));
        auto argument = ByteString::formatted("--mcp-human-approval-token-file={}", path);
        Vector<StringView> arguments { "--mcp=0"sv, argument.view() };
        // Root ownership must not permit a shared human-role secret. For a
        // non-root caller, plain UID-owned storage must also fail closed.
        auto application = MUST(environment.create_application(arguments.span()));
        // Browser initialization defers MCP startup. Exercise its real explicit
        // start boundary, not the unrelated successful browser constructor.
        EXPECT(!application->mcp_enabled());
        auto result = application->toggle_mcp_enabled();
        EXPECT(result.is_error());
        EXPECT(!application->mcp_enabled());
    }
}

TEST_CASE(native_human_credential_accepts_private_root_storage_only)
{
    Test::HeadlessTestEnvironment environment("MCPHumanPrivateCredential"sv);
    auto path = LexicalPath::join(environment.directory(), "human-token"sv).string();
    auto file = MUST(Core::File::open(path, Core::File::OpenMode::Write | Core::File::OpenMode::Truncate));
    MUST(file->write_until_depleted("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n"sv.bytes()));
    file->close();
    MUST(Core::System::chmod(path, 0600));
    auto argument = ByteString::formatted("--mcp-human-approval-token-file={}", path);
    Vector<StringView> arguments { "--mcp=0"sv, argument.view() };
    auto application = MUST(environment.create_application(arguments.span()));
    EXPECT(!application->mcp_enabled());
    auto result = application->toggle_mcp_enabled();
    // An ordinary UID-owned writable-mount file is not a systemd credential.
    EXPECT_EQ(result.is_error(), ::geteuid() != 0);
    EXPECT_EQ(application->mcp_enabled(), ::geteuid() == 0);
}

TEST_CASE(native_pending_cancel_consumes_exact_callback_once)
{
    Test::HeadlessTestEnvironment environment("MCPApprovalCancel"sv);
    auto application = MUST(environment.create_application());
    auto view = create_view();
    load_blank(*view);
    UIIntercept ui;
    ui.attach(*view);
    size_t completions = 0;
    bool approved = true;
    application->request_mcp_user_approval(view->view_id(), "upload_file"_string, "Fixture"_string, {}, [&](bool result) { ++completions; approved = result; });
    VERIFY(ui.reply);
    EXPECT(ui.native_binding.get_string("request_id"sv).has_value());
    EXPECT(ui.native_binding.get_string("browser_generation"sv).has_value());
    EXPECT_EQ(ui.native_binding.get_u64("tab_id"sv), view->view_id());
    EXPECT_EQ(ui.native_binding.get_string("container_id"sv), "agent"sv);
    view->set_mcp_access_mode(WebView::MCPAccessMode::Blocked);
    EXPECT_EQ(completions, 1u);
    EXPECT(!approved);
    ui.reply(true); // A delayed transport response cannot revive this Pending.
    EXPECT_EQ(completions, 1u);
    EXPECT(!approved);
}

TEST_CASE(native_pending_derived_document_binding_rejects_same_url_replacement)
{
    Test::HeadlessTestEnvironment environment("MCPApprovalDocument"sv);
    auto application = MUST(environment.create_application());
    auto view = create_view();
    load_blank(*view);
    UIIntercept ui;
    ui.attach(*view);
    size_t completions = 0;
    bool approved = true;
    // Omit optional document_id deliberately: native creation must bind it.
    application->request_mcp_user_approval(view->view_id(), "upload_file"_string, "Fixture"_string, {}, [&](bool result) { ++completions; approved = result; });
    auto original = view->traversable().active_document().id();
    load_blank(*view); // Real new document, same origin/URL/profile.
    EXPECT(view->traversable().active_document().id() != original);
    ui.reply(true);
    EXPECT_EQ(completions, 1u);
    EXPECT(!approved);
}

TEST_CASE(native_pending_rechecks_administration_policy_before_positive_callback)
{
    Test::HeadlessTestEnvironment environment("MCPApprovalPolicy"sv);
    auto policy_path = LexicalPath::join(environment.directory(), "permissions.json"sv).string();
    JsonObject policy;
    policy.set("version"sv, 1);
    policy.set("revision"sv, 1);
    policy.set("administration"sv, true);
    policy.set("rules"sv, JsonArray {});
    auto write_policy = [&] {
        auto file = MUST(Core::File::open(policy_path, Core::File::OpenMode::Write));
        auto serialized = JsonValue { policy }.serialized();
        MUST(file->write_until_depleted(serialized.bytes()));
    };
    write_policy();
    Vector<StringView> arguments { "--mcp-permissions-file"sv, policy_path };
    auto application = MUST(environment.create_application(arguments.span()));
    auto view = create_view();
    load_blank(*view);
    UIIntercept ui;
    ui.attach(*view);
    JsonObject args;
    args.set("path"sv, "/synthetic-fixture"sv);
    EXPECT(!application->authorize_agent_tool("install_unpacked_extension"sv, args).has_value());
    auto restore = application->enter_agent_tool_context(false, "install_unpacked_extension"sv, args);
    size_t completions = 0;
    bool approved = true;
    application->request_mcp_user_approval_any_view("install_extension"_string, "Fixture"_string, {}, [&](bool result) { ++completions; approved = result; });
    if (restore)
        restore();
    VERIFY(ui.reply);
    EXPECT_EQ(ui.native_binding.get_string("operation_scope"sv), "browser"sv);
    policy.set("revision"sv, 2);
    policy.set("administration"sv, false);
    write_policy();
    ui.reply(true);
    EXPECT_EQ(completions, 1u);
    EXPECT(!approved);
    // No extension installation, credential access or policy mutation outside
    // the temporary fixture occurs; callback(false) is the contract here.
}
