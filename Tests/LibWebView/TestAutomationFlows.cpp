/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <AK/LexicalPath.h>
#include <AK/Random.h>
#include <AK/ScopeGuard.h>
#include <LibCore/Directory.h>
#include <LibCore/File.h>
#include <LibCore/StandardPaths.h>
#include <LibFileSystem/FileSystem.h>
#include <LibTest/TestCase.h>
#include <LibURL/Parser.h>
#include <LibWebView/Automation/FlowStore.h>
#include <LibWebView/Automation/FlowTypes.h>

#ifndef AK_OS_WINDOWS
#    include "ReportServer.h"
#    include <LibGfx/SystemTheme.h>
#    include <LibWebView/Automation/FlowRunner.h>
#    include <LibWebView/HeadlessWebView.h>
#    include <LibWebView/Utilities.h>
#endif

namespace {

class CountingObserver final : public WebView::FlowStoreObserver {
public:
    virtual void flows_changed() override { ++flows_notifications; }
    virtual void flow_runs_changed() override { ++runs_notifications; }

    size_t flows_notifications { 0 };
    size_t runs_notifications { 0 };
};

ByteString make_temp_flows_dir()
{
    auto dir = LexicalPath::join(Core::StandardPaths::tempfile_directory(), ByteString::formatted("ladybird-flow-test-{}", get_random<u64>())).string();
    MUST(Core::Directory::create(dir, Core::Directory::CreateDirectories::Yes));
    return dir;
}

}

TEST_CASE(flow_id_validation)
{
    EXPECT(WebView::is_valid_flow_id("smoke"sv));
    EXPECT(WebView::is_valid_flow_id("login-check_2"sv));
    EXPECT(WebView::is_valid_flow_id("0-flow"sv));

    EXPECT(!WebView::is_valid_flow_id(""sv));
    EXPECT(!WebView::is_valid_flow_id("Uppercase"sv));
    EXPECT(!WebView::is_valid_flow_id("../escape"sv));
    EXPECT(!WebView::is_valid_flow_id("a/b"sv));
    EXPECT(!WebView::is_valid_flow_id("has space"sv));
    EXPECT(!WebView::is_valid_flow_id("-starts-with-dash"sv));
}

TEST_CASE(parse_and_serialize_flow_roundtrip)
{
    auto example = WebView::make_example_flow();
    auto serialized = WebView::serialize_flow_definition(example);
    auto reparsed = MUST(WebView::parse_flow_definition(JsonValue { move(serialized) }));

    EXPECT_EQ(reparsed.id, example.id);
    EXPECT_EQ(reparsed.name, example.name);
    EXPECT_EQ(reparsed.steps.size(), example.steps.size());
    EXPECT_EQ(reparsed.variables.get("target_url"sv).value_or(String {}), "http://example.com"sv);
    EXPECT(reparsed.steps[1].locator.has_value());
    EXPECT_EQ(reparsed.steps[1].locator->kind, WebView::FlowLocator::Kind::Role);
    EXPECT_EQ(reparsed.steps[1].locator->role, "heading"sv);

    JsonObject invalid_missing_steps;
    invalid_missing_steps.set("id"sv, "valid-id"sv);
    invalid_missing_steps.set("name"sv, "No Steps"sv);
    EXPECT(WebView::parse_flow_definition(JsonValue { move(invalid_missing_steps) }).is_error());

    JsonObject invalid_id;
    invalid_id.set("id"sv, "../bad"sv);
    invalid_id.set("name"sv, "Bad ID"sv);
    EXPECT(WebView::parse_flow_definition(JsonValue { move(invalid_id) }).is_error());

    auto make_locator_flow = [](i64 nth) {
        JsonObject loc;
        loc.set("kind"sv, "css"sv);
        loc.set("value"sv, "button"sv);
        loc.set("nth"sv, nth);
        JsonObject step;
        step.set("action"sv, "click"sv);
        step.set("locator"sv, move(loc));
        JsonArray steps;
        steps.must_append(move(step));
        JsonObject flow;
        flow.set("id"sv, "nth-bound-check"sv);
        flow.set("name"sv, "Nth Bound Check"sv);
        flow.set("steps"sv, move(steps));
        return flow;
    };
    EXPECT(!WebView::parse_flow_definition(JsonValue { make_locator_flow(1000) }).is_error());
    EXPECT(WebView::parse_flow_definition(JsonValue { make_locator_flow(1001) }).is_error());
    EXPECT(WebView::parse_flow_definition(JsonValue { make_locator_flow(-1) }).is_error());
}

TEST_CASE(variable_interpolation_single_pass)
{
    HashMap<String, String> vars;
    vars.set("host"_string, "https://example.com"_string);
    vars.set("user"_string, "{{secret}}"_string);
    vars.set("secret"_string, "SHOULD_NOT_EXPAND"_string);

    EXPECT_EQ(WebView::interpolate_flow_variables("{{host}}/login?u={{ user }}&keep={{unknown}}"sv, vars),
        "https://example.com/login?u={{secret}}&keep={{unknown}}"sv);
}

TEST_CASE(locator_action_script_escapes_special_characters)
{
    WebView::FlowLocator locator;
    locator.kind = WebView::FlowLocator::Kind::Css;
    locator.value = R"(button[data-label="a'\"</script>\n"])"_string;
    JsonObject params;
    params.set("text"sv, "line1\nline2 'quotes' \"double\""_string);

    auto script = WebView::build_locator_action_script("fill"sv, locator, params);
    EXPECT(script.bytes_as_string_view().starts_with("return (function(cfg)"sv));
    EXPECT(script.contains(R"("value":"button[data-label=\"a'\\\"</script>\\n\"]")"sv));
    EXPECT(script.contains(R"("text":"line1\nline2 'quotes' \"double\"")"sv));
    EXPECT(script.contains("\"operation\":\"fill\""sv));
}

TEST_CASE(flow_navigation_checks_expected_origin_after_redirect)
{
    auto requested_url = URL::Parser::basic_parse("https://example.com/start"sv).release_value();
    auto expected_origin = WebView::serialize_flow_web_origin(requested_url);
    EXPECT(expected_origin.has_value());

    auto same_origin = URL::Parser::basic_parse("https://example.com:443/next"sv).release_value();
    auto other_host = URL::Parser::basic_parse("https://example.net/next"sv).release_value();
    auto other_scheme = URL::Parser::basic_parse("http://example.com/next"sv).release_value();
    auto other_port = URL::Parser::basic_parse("https://example.com:444/next"sv).release_value();

    EXPECT(WebView::flow_url_matches_expected_origin(same_origin, expected_origin));
    EXPECT(!WebView::flow_url_matches_expected_origin(other_host, expected_origin));
    EXPECT(!WebView::flow_url_matches_expected_origin(other_scheme, expected_origin));
    EXPECT(!WebView::flow_url_matches_expected_origin(other_port, expected_origin));
    EXPECT(!WebView::flow_url_matches_expected_origin(URL::about_blank(), expected_origin));
    EXPECT(WebView::flow_url_matches_expected_origin(URL::about_blank(), {}));
}

TEST_CASE(locator_action_script_enforces_expected_origin)
{
    WebView::FlowLocator locator;
    locator.kind = WebView::FlowLocator::Kind::Css;
    locator.value = "input[type=password]"_string;
    JsonObject params;
    params.set("text"sv, "secret"sv);

    auto script = WebView::build_locator_action_script("fill"sv, locator, params, Optional<String> { "https://login.example"_string });
    EXPECT(script.contains("window.location.origin !== cfg.expected_origin"sv));
    EXPECT(script.contains("\"expected_origin\":\"https://login.example\""sv));
    auto source = script.bytes_as_string_view();
    auto guard = source.find("Flow origin changed before locator operation"sv);
    auto mutation = source.find("setNativeValue(el, nextVal)"sv);
    EXPECT(guard.has_value() && mutation.has_value() && *guard < *mutation);
}

#ifndef AK_OS_WINDOWS
TEST_CASE(flow_waits_for_async_open_to_commit_and_preserves_strict_eval)
{
    Test::HeadlessTestEnvironment environment { "FlowAsyncOpen"sv };
    auto app = TRY_OR_FAIL(environment.create_application());
    auto theme_path = LexicalPath::join(WebView::s_ladybird_resource_root, "themes"sv, "Default.ini"sv);
    auto theme = TRY_OR_FAIL(Gfx::load_system_theme(theme_path.string()));
    auto view = WebView::HeadlessWebView::create(theme, { 800, 600 });
    bool initial_load_finished = false;
    view->on_load_finish = [&](auto const&) { initial_load_finished = true; };
    Core::EventLoop::current().spin_until([&] { return initial_load_finished; });

    ReportServerTest::ReportServer server;
    server.respond_with({ .status = 200, .body = "{}"sv, .extra_headers = {} });
    auto service_origin = MUST(String::formatted("{}", server.endpoint()));
    auto url = MUST(String::formatted("{}/page", service_origin));

    WebView::FlowDefinition flow;
    flow.id = "async-open"_string;
    flow.name = "Async open"_string;
    flow.source = "user"_string;

    WebView::FlowStep open;
    open.action = WebView::FlowStep::Action::Open;
    open.url = move(url);
    open.wait_for_load = false;
    flow.steps.append(move(open));

    WebView::FlowStep wait;
    wait.action = WebView::FlowStep::Action::WaitFor;
    WebView::FlowLocator locator;
    locator.kind = WebView::FlowLocator::Kind::Css;
    locator.value = "body"_string;
    wait.locator = move(locator);
    flow.steps.append(move(wait));

    WebView::FlowStep eval;
    eval.action = WebView::FlowStep::Action::Eval;
    eval.script = R"JS("use strict"; return (function () { return this === undefined; })() && arguments[0].webhook_body === "fixture";)JS"_string;
    eval.save_as = "strict_result"_string;
    flow.steps.append(move(eval));

    WebView::FlowRunRequest request;
    request.inline_flow = move(flow);
    request.tab_id = view->view_id();
    request.variables.set("webhook_body"_string, "fixture"_string);
    request.tainted_variables.set("webhook_body"_string);
    request.tainted_variables_origin = service_origin;
    request.allowed_origins = Vector<String> { service_origin };
    Optional<WebView::FlowRunRecord> result;
    TRY_OR_FAIL(app->flow_runner().start_run(move(request), [&](auto const& record) { result = record; }));
    Core::EventLoop::current().spin_until([&] { return result.has_value(); });

    EXPECT_EQ(result->status, "passed"sv);
    EXPECT_EQ(result->outputs.get_bool("strict_result"sv), Optional<bool> { true });
}
#endif

TEST_CASE(flow_store_persistence_and_observers)
{
    auto temp_dir = make_temp_flows_dir();
    ScopeGuard cleanup = [&] {
        (void)FileSystem::remove(temp_dir, FileSystem::RecursionMode::Allowed);
    };

    WebView::FlowStore store(temp_dir);
    CountingObserver observer;
    store.add_observer(observer);
    ScopeGuard remove_observer = [&] {
        store.remove_observer(observer);
    };

    auto example = WebView::make_example_flow();
    auto saved = MUST(store.save_flow(example));
    EXPECT_EQ(observer.flows_notifications, 1u);
    EXPECT_EQ(store.list_flows().size(), 1u);
    EXPECT(saved.created_at_ms > 0);

    // Reload from disk in a second FlowStore instance.
    WebView::FlowStore reloaded(temp_dir);
    auto loaded = reloaded.get_flow("example-smoke"sv);
    EXPECT(loaded.has_value());
    EXPECT_EQ(loaded->steps.size(), example.steps.size());

    WebView::FlowRunRecord run;
    run.run_id = "run-test-1"_string;
    run.flow_id = "example-smoke"_string;
    run.flow_name = example.name;
    run.status = "passed"_string;
    run.started_at_ms = 123456;
    run.finished_at_ms = 123556;
    run.duration_ms = 100;
    run.total_steps = 1;
    store.upsert_run(run, true);
    EXPECT_EQ(observer.runs_notifications, 1u);

    WebView::FlowStore reloaded_with_runs(temp_dir);
    auto persisted_run = reloaded_with_runs.get_run("run-test-1"sv);
    EXPECT(persisted_run.has_value());
    EXPECT_EQ(persisted_run->status, "passed"sv);

    MUST(store.delete_flow("example-smoke"sv));
    EXPECT_EQ(observer.flows_notifications, 2u);
    EXPECT(!store.get_flow("example-smoke"sv).has_value());
    EXPECT(store.delete_flow("example-smoke"sv).is_error());
}

#ifndef AK_OS_WINDOWS
TEST_CASE(flow_run_secret_redaction_is_structured_and_bounded)
{
    WebView::FlowRunRecord run;
    run.run_id = "run-redaction"_string;
    run.flow_id = "flow-redaction"_string;
    run.flow_name = "Redaction"_string;
    run.status = "failed"_string;
    run.error = "request token=x failed"_string;
    run.outputs.set("x"sv, "Bearer x"sv);
    run.outputs.set("[REDACTED_FLOW_SECRET]"sv, "ordinary"sv);
    run.outputs.set("ordinary"sv, "safe"sv);
    run.outputs.set("encoded"sv, "value=eA=="sv);
    WebView::FlowStepResult step;
    step.index = 0;
    step.action = "assert_url"_string;
    step.status = "failed"_string;
    step.error = "URL included long-secret"_string;
    JsonObject output;
    output.set("credential"sv, "prefix long-secret suffix"sv);
    step.output = move(output);
    run.steps.append(move(step));

    Vector<String> redacted_values { "x"_string, "long-secret"_string };
    auto redacted = WebView::redact_flow_run_record(move(run), redacted_values.span());
    auto serialized = JsonValue { WebView::serialize_flow_run(redacted) }.serialized();
    EXPECT(!serialized.contains("long-secret"sv));
    EXPECT(!serialized.contains("token=x"sv));
    EXPECT(!serialized.contains("eA=="sv));
    EXPECT(redacted.outputs.has("[REDACTED_FLOW_SECRET]"sv));
    EXPECT(redacted.outputs.has("[REDACTED_FLOW_SECRET][REDACTED_FLOW_SECRET]"sv));
    EXPECT_EQ(redacted.outputs.get_string("ordinary"sv).value_or(String {}), "safe"sv);
}
#endif

TEST_CASE(flow_store_redacts_only_selected_legacy_run_ids)
{
    auto temp_dir = make_temp_flows_dir();
    ScopeGuard cleanup = [&] { (void)FileSystem::remove(temp_dir, FileSystem::RecursionMode::Allowed); };
    WebView::FlowStore store(temp_dir);

    auto make_run = [](String id, String flow_id) {
        WebView::FlowRunRecord run;
        run.run_id = move(id);
        run.flow_id = move(flow_id);
        run.flow_name = "History"_string;
        run.status = "failed"_string;
        run.error = "legacy credential"_string;
        run.outputs.set("token"sv, "legacy credential"sv);
        WebView::FlowStepResult step;
        step.index = 0;
        step.action = "open"_string;
        step.status = "failed"_string;
        step.error = "legacy credential"_string;
        step.output = "legacy credential"_string;
        run.steps.append(move(step));
        return run;
    };
    store.upsert_run(make_run("run-sensitive"_string, "flow-sensitive"_string), true);
    store.upsert_run(make_run("run-unrelated"_string, "flow-unrelated"_string), true);

    auto unrelated_json_path = LexicalPath::join(store.runs_directory(), "run-unrelated.json"sv).string();
    auto selected_screenshot_path = LexicalPath::join(store.runs_directory(), "run-sensitive_step_0.png"sv).string();
    auto unrelated_screenshot_path = LexicalPath::join(store.runs_directory(), "run-unrelated_step_0.png"sv).string();
    {
        auto selected_screenshot = MUST(Core::File::open(selected_screenshot_path, Core::File::OpenMode::Write));
        MUST(selected_screenshot->write_until_depleted("selected legacy file bytes"sv.bytes()));
        auto screenshot = MUST(Core::File::open(unrelated_screenshot_path, Core::File::OpenMode::Write));
        MUST(screenshot->write_until_depleted("unrelated native file bytes"sv.bytes()));
    }
    auto unrelated_json_before = MUST(MUST(Core::File::open(unrelated_json_path, Core::File::OpenMode::Read))->read_until_eof());
    auto unrelated_screenshot_before = MUST(MUST(Core::File::open(unrelated_screenshot_path, Core::File::OpenMode::Read))->read_until_eof());

    Vector<String> selected { "run-sensitive"_string };
    EXPECT_EQ(MUST(store.redact_run_results(selected.span())), 1u);
    auto sensitive = store.get_run("run-sensitive"sv);
    auto unrelated = store.get_run("run-unrelated"sv);
    EXPECT(sensitive.has_value());
    EXPECT(!sensitive->error.has_value());
    EXPECT(sensitive->outputs.is_empty());
    EXPECT(sensitive->steps[0].output.is_null());
    EXPECT(!FileSystem::exists(selected_screenshot_path));
    EXPECT(unrelated.has_value());
    EXPECT(unrelated->error.has_value());
    auto unrelated_json_after = MUST(MUST(Core::File::open(unrelated_json_path, Core::File::OpenMode::Read))->read_until_eof());
    auto unrelated_screenshot_after = MUST(MUST(Core::File::open(unrelated_screenshot_path, Core::File::OpenMode::Read))->read_until_eof());
    EXPECT_EQ(unrelated_json_after, unrelated_json_before);
    EXPECT_EQ(unrelated_screenshot_after, unrelated_screenshot_before);

    WebView::FlowStore reloaded(temp_dir);
    auto persisted = reloaded.get_run("run-sensitive"sv);
    EXPECT(persisted.has_value());
    EXPECT(!persisted->error.has_value());
    EXPECT(persisted->outputs.is_empty());
}

TEST_CASE(flow_store_prunes_evicted_runs_from_disk)
{
    auto temp_dir = make_temp_flows_dir();
    ScopeGuard cleanup = [&] {
        (void)FileSystem::remove(temp_dir, FileSystem::RecursionMode::Allowed);
    };

    WebView::FlowStore store(temp_dir);
    for (size_t i = 0; i < 53; ++i) {
        WebView::FlowRunRecord run;
        run.run_id = MUST(String::formatted("run-{:03}", i));
        run.flow_id = "example-smoke"_string;
        run.flow_name = "Example"_string;
        run.status = "passed"_string;
        run.started_at_ms = static_cast<i64>(1000 + i);
        run.finished_at_ms = static_cast<i64>(1010 + i);
        run.duration_ms = 10;
        run.total_steps = 1;
        store.upsert_run(run, true);

        if (i < 3) {
            auto png_path = LexicalPath::join(store.runs_directory(), ByteString::formatted("{}_step_0.png", run.run_id)).string();
            auto file = MUST(Core::File::open(png_path, Core::File::OpenMode::Write));
            MUST(file->write_until_depleted("png"sv));
        }
    }

    EXPECT_EQ(store.list_runs({}, 100).size(), 50u);
    EXPECT(!store.get_run("run-000"sv).has_value());
    EXPECT(!store.get_run("run-002"sv).has_value());
    EXPECT(store.get_run("run-003"sv).has_value());
    EXPECT(store.get_run("run-052"sv).has_value());

    EXPECT(!FileSystem::exists(LexicalPath::join(store.runs_directory(), "run-000.json"sv).string()));
    EXPECT(!FileSystem::exists(LexicalPath::join(store.runs_directory(), "run-000_step_0.png"sv).string()));
    EXPECT(!FileSystem::exists(LexicalPath::join(store.runs_directory(), "run-002.json"sv).string()));
    EXPECT(!FileSystem::exists(LexicalPath::join(store.runs_directory(), "run-002_step_0.png"sv).string()));
    EXPECT(FileSystem::exists(LexicalPath::join(store.runs_directory(), "run-052.json"sv).string()));

    WebView::FlowStore reloaded(temp_dir);
    EXPECT_EQ(reloaded.list_runs({}, 100).size(), 50u);
    EXPECT(!reloaded.get_run("run-000"sv).has_value());
    EXPECT(reloaded.get_run("run-052"sv).has_value());
}

TEST_CASE(upload_file_step_parse_serialize_and_shadow_dom_script)
{
    auto flow_json = MUST(JsonValue::from_string(R"JSON({
        "schema_version": 1,
        "id": "yt-upload-video",
        "name": "Upload Video",
        "steps": [
            {
                "action": "upload_file",
                "label": "Attach video",
                "locator": { "kind": "css", "value": "ytcp-uploads-file-picker #select-files-button" },
                "path": "demo.mp4",
                "save_as": "upload_info"
            }
        ]
    })JSON"sv));

    auto parsed = MUST(WebView::parse_flow_definition(flow_json));
    EXPECT_EQ(parsed.steps.size(), 1u);
    EXPECT_EQ(parsed.steps[0].action, WebView::FlowStep::Action::UploadFile);
    EXPECT_EQ(parsed.steps[0].paths.size(), 1u);
    EXPECT_EQ(parsed.steps[0].paths[0], "demo.mp4"sv);
    EXPECT_EQ(parsed.steps[0].save_as.value_or(String {}), "upload_info"sv);

    auto serialized = WebView::serialize_flow_definition(parsed);
    auto reparsed = MUST(WebView::parse_flow_definition(JsonValue { move(serialized) }));
    EXPECT_EQ(reparsed.steps[0].action, WebView::FlowStep::Action::UploadFile);
    EXPECT_EQ(reparsed.steps[0].paths.size(), 1u);
    EXPECT_EQ(reparsed.steps[0].paths[0], "demo.mp4"sv);

    auto missing_paths = MUST(JsonValue::from_string(R"JSON({
        "id": "bad-upload",
        "name": "Bad Upload",
        "steps": [{ "action": "upload_file", "locator": { "kind": "css", "value": "input[type=file]" } }]
    })JSON"sv));
    EXPECT(WebView::parse_flow_definition(missing_paths).is_error());

    auto missing_locator = MUST(JsonValue::from_string(R"JSON({
        "id": "bad-upload-2",
        "name": "Bad Upload 2",
        "steps": [{ "action": "upload_file", "paths": ["demo.mp4"] }]
    })JSON"sv));
    EXPECT(WebView::parse_flow_definition(missing_locator).is_error());

    auto script = WebView::build_locator_action_script("resolve_upload_input"sv, *parsed.steps[0].locator, {});
    EXPECT(script.contains("queryAllDeep"sv));
    EXPECT(script.contains("resolve_upload_input"sv));
    EXPECT(script.contains("shadowRoot"sv));
}

TEST_CASE(flow_source_provenance_validation_and_roundtrip)
{
    EXPECT(WebView::is_valid_flow_source("user"sv));
    EXPECT(WebView::is_valid_flow_source("mcp"sv));
    EXPECT(WebView::is_valid_flow_source("unknown"sv));
    EXPECT(WebView::is_valid_flow_source("extension:my-ext"sv));

    EXPECT(!WebView::is_valid_flow_source(""sv));
    EXPECT(!WebView::is_valid_flow_source("admin"sv));
    EXPECT(!WebView::is_valid_flow_source("extension:../bad"sv));

    auto default_json = MUST(JsonValue::from_string(R"JSON({
        "id": "default-source-flow",
        "name": "Default Source",
        "steps": [{ "action": "sleep", "ms": 10 }]
    })JSON"sv));
    auto parsed_default = MUST(WebView::parse_flow_definition(default_json));
    EXPECT_EQ(parsed_default.source, "unknown"sv);

    auto invalid_src_json = MUST(JsonValue::from_string(R"JSON({
        "id": "invalid-source-flow",
        "name": "Invalid Source",
        "source": "admin",
        "steps": [{ "action": "sleep", "ms": 10 }]
    })JSON"sv));
    auto parsed_invalid = MUST(WebView::parse_flow_definition(invalid_src_json));
    EXPECT_EQ(parsed_invalid.source, "unknown"sv);

    auto mcp_json = MUST(JsonValue::from_string(R"JSON({
        "id": "mcp-source-flow",
        "name": "MCP Source",
        "source": "mcp",
        "steps": [{ "action": "sleep", "ms": 10 }]
    })JSON"sv));
    auto parsed_mcp = MUST(WebView::parse_flow_definition(mcp_json));
    EXPECT_EQ(parsed_mcp.source, "mcp"sv);

    auto full_serialized = WebView::serialize_flow_definition(parsed_mcp);
    EXPECT_EQ(full_serialized.get_string("source"sv).value_or(String {}), "mcp"sv);

    auto summary = WebView::serialize_flow_summary(parsed_mcp);
    EXPECT_EQ(summary.get_string("source"sv).value_or(String {}), "mcp"sv);
}

TEST_CASE(flow_edits_and_legacy_flows_keep_their_execution_policy)
{
    auto directory = make_temp_flows_dir();
    ScopeGuard cleanup = [&] { (void)FileSystem::remove(directory, FileSystem::RecursionMode::Allowed); };
    WebView::FlowStore store(directory);

    auto flow = WebView::make_example_flow();
    flow.source = "mcp"_string;
    auto saved = MUST(store.save_flow(flow));
    flow.source = "user"_string;
    EXPECT(store.requires_mcp_permission(flow));
    EXPECT_EQ(MUST(store.save_flow_from_ui(flow)).source, "mcp"sv);

    flow.id = "older-flow"_string;
    auto legacy = WebView::serialize_flow_definition(flow);
    legacy.remove("source"sv);
    auto migrated = MUST(WebView::parse_flow_definition(JsonValue { move(legacy) }));
    EXPECT(store.requires_mcp_permission(migrated));
    EXPECT_EQ(MUST(store.save_flow(migrated)).source, "unknown"sv);
    EXPECT_EQ(MUST(store.save_flow_from_ui(flow)).source, "unknown"sv);

    flow.id = "local-flow"_string;
    auto user_flow = MUST(store.save_flow_from_ui(flow));
    EXPECT_EQ(user_flow.source, "user"sv);
    EXPECT(!store.requires_mcp_permission(user_flow));

    flow.id = "fresh-import"_string;
    flow.source = "extension:unknown-owner"_string;
    auto import = MUST(store.save_flow_from_ui(flow));
    EXPECT_EQ(import.source, "unknown"sv);
    EXPECT(store.requires_mcp_permission(import));

    store.reload();
    EXPECT_EQ(store.get_flow(saved.id)->source, "mcp"sv);
    EXPECT_EQ(store.get_flow(migrated.id)->source, "unknown"sv);
}

TEST_CASE(extract_flow_template_variables_detects_placeholders)
{
    auto vars = WebView::extract_flow_template_variables("{{ host }}/path?q={{ token }}&dup={{host}}&bad={{unclosed"sv);
    EXPECT_EQ(vars.size(), 2u);
    EXPECT_EQ(vars[0], "host"sv);
    EXPECT_EQ(vars[1], "token"sv);
}

TEST_CASE(download_flow_steps_roundtrip)
{
    auto flow_json = MUST(JsonValue::from_string(R"JSON({
        "id": "download-and-capture",
        "name": "Download and Capture",
        "steps": [
            {
                "action": "wait_for_download",
                "filename_contains": "export.csv",
                "container_id": "agent",
                "download_id": 42,
                "save_as": "dl"
            },
            {
                "action": "capture_download_artifact",
                "download_id": "{{dl}}",
                "label": "report.csv",
                "save_as": "art"
            }
        ]
    })JSON"sv));
    auto parsed = MUST(WebView::parse_flow_definition(flow_json));
    EXPECT_EQ(parsed.steps.size(), 2u);
    EXPECT_EQ(parsed.steps[0].action, WebView::FlowStep::Action::WaitForDownload);
    EXPECT_EQ(parsed.steps[0].filename_contains.value_or(String {}), "export.csv"sv);
    EXPECT_EQ(parsed.steps[0].container_id.value_or(String {}), "agent"sv);
    EXPECT_EQ(parsed.steps[0].download_id.value_or(String {}), "42"sv);
    EXPECT_EQ(parsed.steps[0].save_as.value_or(String {}), "dl"sv);

    EXPECT_EQ(parsed.steps[1].action, WebView::FlowStep::Action::CaptureDownloadArtifact);
    EXPECT_EQ(parsed.steps[1].download_id.value_or(String {}), "{{dl}}"sv);
    EXPECT_EQ(parsed.steps[1].label.value_or(String {}), "report.csv"sv);
    EXPECT_EQ(parsed.steps[1].save_as.value_or(String {}), "art"sv);

    auto serialized = WebView::serialize_flow_definition(parsed);
    auto reparsed = MUST(WebView::parse_flow_definition(JsonValue { move(serialized) }));
    EXPECT_EQ(reparsed.steps[0].action, WebView::FlowStep::Action::WaitForDownload);
    EXPECT_EQ(reparsed.steps[0].download_id.value_or(String {}), "42"sv);
    EXPECT_EQ(reparsed.steps[1].action, WebView::FlowStep::Action::CaptureDownloadArtifact);
    EXPECT_EQ(reparsed.steps[1].download_id.value_or(String {}), "{{dl}}"sv);
}

TEST_CASE(flow_definition_wave1_actions_and_validation)
{
    auto json = MUST(JsonValue::from_string(R"JSON({
        "id": "wave1-actions-flow",
        "name": "Wave 1 Actions Flow",
        "steps": [
            { "action": "login_with_credential", "credential_id": "cred-{{env}}", "wait_for_load": true },
            { "action": "call_page_tool", "tool_name": "fetchReport", "arguments": { "month": "{{m}}" }, "confirm_consequential": true, "save_as": "report" },
            { "action": "capture_tab_artifact", "kind": "markdown", "root_selector": "main.article", "label": "rows.md", "save_as": "art" },
            { "action": "open_artifact_preview", "artifact_id": "{{art}}", "activate": false, "wait_for_load": true }
        ]
    })JSON"sv));

    auto parsed = MUST(WebView::parse_flow_definition(json));
    EXPECT_EQ(parsed.steps.size(), 4u);
    EXPECT_EQ(parsed.steps[0].action, WebView::FlowStep::Action::LoginWithCredential);
    EXPECT_EQ(parsed.steps[0].credential_id.value_or(String {}), "cred-{{env}}"sv);
    EXPECT_EQ(parsed.steps[0].wait_for_load, true);

    EXPECT_EQ(parsed.steps[1].action, WebView::FlowStep::Action::CallPageTool);
    EXPECT_EQ(parsed.steps[1].tool_name.value_or(String {}), "fetchReport"sv);
    EXPECT(parsed.steps[1].arguments.has_value());
    EXPECT_EQ(parsed.steps[1].confirm_consequential, true);
    EXPECT_EQ(parsed.steps[1].save_as.value_or(String {}), "report"sv);

    EXPECT_EQ(parsed.steps[2].action, WebView::FlowStep::Action::CaptureTabArtifact);
    EXPECT_EQ(parsed.steps[2].kind.value_or(String {}), "markdown"sv);
    EXPECT_EQ(parsed.steps[2].root_selector.value_or(String {}), "main.article"sv);
    EXPECT_EQ(parsed.steps[2].label.value_or(String {}), "rows.md"sv);
    EXPECT_EQ(parsed.steps[2].save_as.value_or(String {}), "art"sv);

    EXPECT_EQ(parsed.steps[3].action, WebView::FlowStep::Action::OpenArtifactPreview);
    EXPECT_EQ(parsed.steps[3].artifact_id.value_or(String {}), "{{art}}"sv);
    EXPECT_EQ(parsed.steps[3].activate, false);
    EXPECT_EQ(parsed.steps[3].wait_for_load, true);

    auto serialized = WebView::serialize_flow_definition(parsed);
    auto reparsed = MUST(WebView::parse_flow_definition(JsonValue { move(serialized) }));
    EXPECT_EQ(reparsed.steps.size(), 4u);
    EXPECT_EQ(reparsed.steps[0].action, WebView::FlowStep::Action::LoginWithCredential);
    EXPECT_EQ(reparsed.steps[1].action, WebView::FlowStep::Action::CallPageTool);
    EXPECT(reparsed.steps[1].arguments.has_value());
    EXPECT_EQ(reparsed.steps[2].action, WebView::FlowStep::Action::CaptureTabArtifact);
    EXPECT_EQ(reparsed.steps[2].kind.value_or(String {}), "markdown"sv);
    EXPECT_EQ(reparsed.steps[3].action, WebView::FlowStep::Action::OpenArtifactPreview);
    EXPECT_EQ(reparsed.steps[3].activate, false);

    // Missing or invalid required fields must fail validation; open_artifact_preview may omit artifact_id to chain from last_artifact_id
    EXPECT(WebView::parse_flow_definition(MUST(JsonValue::from_string(R"JSON({
        "id": "bad-login",
        "name": "Bad Login",
        "steps": [{ "action": "login_with_credential" }]
    })JSON"sv)))
            .is_error());
    EXPECT(WebView::parse_flow_definition(MUST(JsonValue::from_string(R"JSON({
        "id": "bad-pagetool",
        "name": "Bad PageTool",
        "steps": [{ "action": "call_page_tool" }]
    })JSON"sv)))
            .is_error());
    EXPECT(WebView::parse_flow_definition(MUST(JsonValue::from_string(R"JSON({
        "id": "bad-capture",
        "name": "Bad Capture",
        "steps": [{ "action": "capture_tab_artifact", "kind": "invalid_kind" }]
    })JSON"sv)))
            .is_error());
    EXPECT(WebView::parse_flow_definition(MUST(JsonValue::from_string(R"JSON({
        "id": "bad-capture-webmcp",
        "name": "Bad Capture WebMCP",
        "steps": [{ "action": "capture_tab_artifact", "kind": "webmcp_tool" }]
    })JSON"sv)))
            .is_error());
    auto chained_preview = MUST(WebView::parse_flow_definition(MUST(JsonValue::from_string(R"JSON({
        "id": "chained-preview",
        "name": "Chained Preview",
        "steps": [{ "action": "open_artifact_preview" }]
    })JSON"sv))));
    EXPECT_EQ(chained_preview.steps[0].action, WebView::FlowStep::Action::OpenArtifactPreview);
    EXPECT(!chained_preview.steps[0].artifact_id.has_value());
}
