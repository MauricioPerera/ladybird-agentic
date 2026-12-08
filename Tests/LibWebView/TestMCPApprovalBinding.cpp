/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include "HeadlessTest.h"
#include <AK/JsonArray.h>
#include <AK/LexicalPath.h>
#include <AK/ScopeGuard.h>
#include <LibCore/File.h>
#include <LibCore/System.h>
#include <LibGfx/SystemTheme.h>
#include <LibTest/TestCase.h>
#include <LibURL/URL.h>
#include <LibWebView/CanonicalTraversable.h>
#include <LibWebView/HeadlessWebView.h>
#include <LibWebView/Utilities.h>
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
