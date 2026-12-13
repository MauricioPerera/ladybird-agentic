/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <AK/Base64.h>
#include <AK/JsonArray.h>
#include <AK/LexicalPath.h>
#include <AK/QuickSort.h>
#include <AK/Random.h>
#include <AK/ScopeGuard.h>
#include <AK/Time.h>
#include <LibCore/Directory.h>
#include <LibCore/EventLoop.h>
#include <LibCore/File.h>
#include <LibURL/Parser.h>
#include <LibWebCommon/HTML/ActivateTab.h>
#include <LibWebView/Application.h>
#include <LibWebView/Automation/FlowRunner.h>
#include <LibWebView/CanonicalDocument.h>
#include <LibWebView/CanonicalTraversable.h>
#include <LibWebView/Utilities.h>
#include <LibWebView/Vault/VaultTypes.h>
#include <LibWebView/ViewImplementation.h>

namespace WebView {

static constexpr u32 step_poll_interval_ms = 150;
static constexpr auto flow_secret_redaction = "[REDACTED_FLOW_SECRET]"sv;
static constexpr size_t max_redaction_depth = 32;
static constexpr size_t max_redaction_nodes = 10000;
static constexpr size_t max_redaction_string_bytes = 1024 * 1024;

static bool contains_short_secret_variant(StringView input, String const& secret)
{
    if (input.contains(secret))
        return true;
    auto url_encoded = URL::percent_encode(secret, URL::PercentEncodeSet::Component);
    if (url_encoded != secret && input.contains(url_encoded))
        return true;
    auto form_encoded = URL::percent_encode(secret, URL::PercentEncodeSet::ApplicationXWWWFormUrlencoded);
    if (form_encoded != secret && form_encoded != url_encoded && input.contains(form_encoded))
        return true;
    auto form_plus_encoded = URL::percent_encode(secret, URL::PercentEncodeSet::ApplicationXWWWFormUrlencoded, URL::SpaceAsPlus::Yes);
    if (form_plus_encoded != secret && form_plus_encoded != url_encoded && form_plus_encoded != form_encoded && input.contains(form_plus_encoded))
        return true;
    if (auto base64 = encode_base64(secret.bytes()); !base64.is_error() && input.contains(base64.value()))
        return true;
    return false;
}

static String redact_flow_string(StringView input, ReadonlySpan<String> redacted_values)
{
    if (input.is_empty() || redacted_values.is_empty())
        return String::from_utf8_without_validation(input.bytes());
    for (auto const& value : redacted_values) {
        if (!value.is_empty() && input == value)
            return String::from_utf8_without_validation(flow_secret_redaction.bytes());
    }
    if (input.bytes().size() > max_redaction_string_bytes)
        return String::from_utf8_without_validation(flow_secret_redaction.bytes());

    Vector<String> long_values;
    String current = String::from_utf8_without_validation(input.bytes());
    for (auto const& value : redacted_values) {
        if (value.is_empty())
            continue;
        if (value.bytes().size() >= 4)
            long_values.append(value);
        else if (contains_short_secret_variant(current, value))
            return String::from_utf8_without_validation(flow_secret_redaction.bytes());
    }
    quick_sort(long_values, [](auto const& left, auto const& right) {
        return left.bytes().size() > right.bytes().size();
    });
    return scrub_secrets_from_string(current, long_values.span());
}

struct FlowRedactionState {
    size_t nodes { 0 };
};

static JsonValue redact_flow_json(JsonValue const& value, ReadonlySpan<String> redacted_values, FlowRedactionState& state, size_t depth = 0)
{
    if (depth >= max_redaction_depth || state.nodes++ >= max_redaction_nodes)
        return JsonValue { String::from_utf8_without_validation(flow_secret_redaction.bytes()) };
    if (value.is_string())
        return JsonValue { redact_flow_string(value.as_string(), redacted_values) };
    if (value.is_array()) {
        JsonArray result;
        for (auto const& entry : value.as_array().values())
            result.must_append(redact_flow_json(entry, redacted_values, state, depth + 1));
        return JsonValue { move(result) };
    }
    if (value.is_object()) {
        JsonObject result;
        value.as_object().for_each_member([&](String const& raw_key, JsonValue const& entry) {
            auto masked_key = redact_flow_string(raw_key, redacted_values);
            auto key = masked_key;
            while (result.has(key))
                key = MUST(String::formatted("{}{}", key, flow_secret_redaction));
            result.set(move(key), redact_flow_json(entry, redacted_values, state, depth + 1));
        });
        return JsonValue { move(result) };
    }
    return value;
}

FlowRunRecord redact_flow_run_record(FlowRunRecord record, ReadonlySpan<String> redacted_values)
{
    if (redacted_values.is_empty())
        return record;

    FlowRedactionState state;
    if (record.error.has_value())
        record.error = redact_flow_string(*record.error, redacted_values);
    auto redacted_outputs = redact_flow_json(JsonValue { record.outputs }, redacted_values, state);
    record.outputs = redacted_outputs.as_object();
    for (auto& step : record.steps) {
        if (step.error.has_value())
            step.error = redact_flow_string(*step.error, redacted_values);
        if (!step.output.is_null())
            step.output = redact_flow_json(step.output, redacted_values, state);
        if (step.screenshot_path.has_value())
            step.screenshot_path = redact_flow_string(*step.screenshot_path, redacted_values);
    }
    return record;
}

static ErrorOr<URL::URL> validate_automation_url(StringView raw_url)
{
    auto parsed = URL::Parser::basic_parse(raw_url);
    if (!parsed.has_value())
        return Error::from_string_literal("Invalid URL");
    if (parsed->scheme() == "http"sv || parsed->scheme() == "https"sv || *parsed == URL::about_blank())
        return parsed.release_value();
    return Error::from_string_literal("Only http:, https:, and about:blank URLs are allowed in automation flows");
}

static bool is_url_allowed_by_origins(URL::URL const& url, Vector<String> const& allowed_origins)
{
    if (!url.scheme().is_one_of("http"sv, "https"sv) || url.origin().is_opaque())
        return false;
    return allowed_origins.contains_slow(url.origin().serialize());
}

static String normalized_download_container(StringView container_id)
{
    return container_id.is_empty() ? "personal"_string : String::from_utf8_without_validation(container_id.bytes());
}

static bool uses_tainted_var(StringView tmpl, HashTable<String> const& tainted)
{
    if (tainted.is_empty() || tmpl.is_empty())
        return false;
    for (auto const& key : extract_flow_template_variables(tmpl)) {
        if (tainted.contains(key))
            return true;
    }
    return false;
}

static bool uses_cross_origin_tainted_var(StringView tmpl, HashTable<String> const& tainted, HashMap<String, String> const& tainted_origins, Optional<String> const& destination_origin)
{
    if (tainted.is_empty() || tmpl.is_empty())
        return false;
    for (auto const& key : extract_flow_template_variables(tmpl)) {
        if (!tainted.contains(key))
            continue;
        auto source_origin = tainted_origins.get(key);
        if (!source_origin.has_value() || !destination_origin.has_value() || *source_origin != *destination_origin)
            return true;
    }
    return false;
}

static bool has_cross_origin_tainted_var(HashTable<String> const& tainted, HashMap<String, String> const& tainted_origins, Optional<String> const& destination_origin)
{
    for (auto const& key : tainted) {
        auto source_origin = tainted_origins.get(key);
        if (!source_origin.has_value() || !destination_origin.has_value() || *source_origin != *destination_origin)
            return true;
    }
    return false;
}

static ErrorOr<void> validate_interpolated_locator_field(StringView value)
{
    if (value.contains('\0'))
        return Error::from_string_literal("Interpolated locator field contains invalid NUL byte");
    if (value.length() > 2048)
        return Error::from_string_literal("Interpolated locator field exceeds maximum length of 2048 bytes");
    return {};
}

static ErrorOr<FlowLocator> interpolate_locator(FlowLocator const& locator, HashMap<String, String> const& vars)
{
    FlowLocator out = locator;
    if (!out.value.is_empty()) {
        out.value = interpolate_flow_variables(out.value, vars);
        TRY(validate_interpolated_locator_field(out.value));
    }
    if (!out.role.is_empty()) {
        out.role = interpolate_flow_variables(out.role, vars);
        TRY(validate_interpolated_locator_field(out.role));
    }
    if (out.name.has_value()) {
        out.name = interpolate_flow_variables(*out.name, vars);
        TRY(validate_interpolated_locator_field(*out.name));
    }
    return out;
}

static JsonValue interpolate_json_value(JsonValue const& value, HashMap<String, String> const& vars)
{
    if (value.is_string())
        return JsonValue { interpolate_flow_variables(value.as_string(), vars) };
    if (value.is_array()) {
        JsonArray arr;
        arr.ensure_capacity(value.as_array().size());
        for (auto const& item : value.as_array().values())
            arr.must_append(interpolate_json_value(item, vars));
        return JsonValue { move(arr) };
    }
    if (value.is_object()) {
        JsonObject obj;
        value.as_object().for_each_member([&](String const& k, JsonValue const& v) {
            obj.set(k, interpolate_json_value(v, vars));
        });
        return JsonValue { move(obj) };
    }
    return value;
}

static JsonObject interpolate_json_object(JsonObject const& obj, HashMap<String, String> const& vars)
{
    JsonObject out;
    obj.for_each_member([&](String const& k, JsonValue const& v) {
        out.set(k, interpolate_json_value(v, vars));
    });
    return out;
}

static String generate_run_id()
{
    return MUST(String::formatted("run-{}-{}", UnixDateTime::now().milliseconds_since_epoch(), get_random<u32>()));
}

FlowRunner::FlowRunner(Application& application, FlowStore& store)
    : m_application(application)
    , m_store(store)
{
}

FlowRunner::~FlowRunner()
{
    cancel_all_runs("Automation runner destroyed"sv);
}

void FlowRunner::cleanup_run_timers(ActiveRun& run)
{
    if (run.step_timer) {
        run.step_timer->stop();
        run.step_timer.clear();
    }
    if (run.nav_wait_id.has_value()) {
        m_application.cancel_automation_navigation_wait(*run.nav_wait_id);
        run.nav_wait_id.clear();
    }
    if (run.download_wait_id.has_value()) {
        m_application.cancel_automation_download_wait(*run.download_wait_id);
        run.download_wait_id.clear();
    }
}

ErrorOr<String> FlowRunner::start_run(FlowRunRequest request, Function<void(FlowRunRecord const&)> on_complete)
{
    Optional<FlowDefinition> flow;
    if (request.inline_flow.has_value()) {
        flow = *request.inline_flow;
    } else if (request.flow_id.has_value()) {
        flow = m_store.get_flow(*request.flow_id);
        if (!flow.has_value())
            return Error::from_string_literal("Flow not found");
    } else {
        return Error::from_string_literal("Either 'flow_id' or inline 'flow' must be provided");
    }

    if (flow->steps.is_empty())
        return Error::from_string_literal("Flow has no steps");

    request.require_mcp_permission |= m_store.requires_mcp_permission(*flow);

    u64 resolved_tab_id = 0;
    bool opened_tab = false;
    Optional<String> initial_origin;
    Optional<String> download_container_scope;
    if (request.tab_id.has_value()) {
        auto view = m_application.find_automation_view(*request.tab_id, request.require_mcp_permission);
        if (!view.has_value())
            return Error::from_string_literal("Target tab not found or permission denied");
        if (view->url().scheme() == "about"sv && view->url() != URL::about_blank())
            return Error::from_string_literal("Cannot run automation flow inside an internal about: page; select a web tab or open a new tab");
        if (request.allowed_origins.has_value() && view->url() != URL::about_blank() && !is_url_allowed_by_origins(view->url(), *request.allowed_origins))
            return Error::from_string_literal("Target tab is outside allowed service origins");
        resolved_tab_id = view->view_id();
        initial_origin = serialize_flow_web_origin(view->url());
        if (request.bind_downloads_to_tab_container)
            download_container_scope = normalized_download_container(view->container_id());
    } else if (request.open_new_tab) {
        auto view = m_application.open_automation_tab(Web::HTML::ActivateTab::Yes, request.require_mcp_permission);
        if (!view.has_value())
            return Error::from_string_literal("UI unavailable, tab limit reached, or policy denied opening a new automation tab");
        resolved_tab_id = view->view_id();
        opened_tab = true;
        if (request.bind_downloads_to_tab_container)
            download_container_scope = normalized_download_container(view->container_id());
    } else {
        return Error::from_string_literal("No target tab specified and open_new_tab is false");
    }

    auto run_id = generate_run_id();
    auto active = make<ActiveRun>();
    active->run_id = run_id;
    active->flow = flow.release_value();
    active->tab_id = resolved_tab_id;
    active->expected_origin = move(initial_origin);
    active->allowed_origins = move(request.allowed_origins);
    active->download_container_scope = move(download_container_scope);
    active->app_service_id = move(request.app_service_id);
    active->allow_eval = request.allow_eval;
    active->require_mcp_permission = request.require_mcp_permission;
    active->opened_tab = opened_tab;
    active->close_tab_on_finish = request.close_tab_on_finish;
    active->on_complete = move(on_complete);

    for (auto const& [k, v] : active->flow.variables)
        active->runtime_vars.set(k, v);
    for (auto const& [k, v] : request.variables)
        active->runtime_vars.set(k, v);
    active->redacted_values = move(request.redacted_values);
    auto const& tainted_variables_origin = request.tainted_variables_origin.has_value() ? request.tainted_variables_origin : active->expected_origin;
    for (auto const& k : request.tainted_variables) {
        active->tainted_runtime_vars.set(k);
        if (tainted_variables_origin.has_value())
            active->tainted_runtime_var_origins.set(k, *tainted_variables_origin);
    }

    active->record.run_id = run_id;
    active->record.flow_id = active->flow.id;
    active->record.flow_name = active->flow.name;
    active->record.status = "running"_string;
    active->record.tab_id = resolved_tab_id;
    active->record.started_at_ms = UnixDateTime::now().milliseconds_since_epoch();
    active->run_started_epoch_ms = active->record.started_at_ms;
    active->record.total_steps = active->flow.steps.size();
    if (auto view = m_application.find_automation_view(resolved_tab_id, request.require_mcp_permission); view.has_value())
        m_application.begin_flow_history_authority(active->record, *view, request.require_mcp_permission);

    active->record.steps.ensure_capacity(active->flow.steps.size());
    for (size_t i = 0; i < active->flow.steps.size(); ++i) {
        auto const& step = active->flow.steps[i];
        FlowStepResult step_result;
        step_result.index = i;
        step_result.action = String::from_utf8_without_validation(flow_action_name(step.action).bytes());
        step_result.label = step.label;
        step_result.status = "pending"_string;
        active->record.steps.unchecked_append(move(step_result));
    }

    auto record_snapshot = redact_flow_run_record(active->record, active->redacted_values.span());
    m_active_runs.set(run_id, move(active));
    m_store.upsert_run(move(record_snapshot), false);

    Core::deferred_invoke([weak_self = make_weak_ptr<FlowRunner>(), run_id] {
        if (weak_self)
            weak_self->run_next_step(run_id);
    });

    return run_id;
}

bool FlowRunner::cancel_run(StringView run_id)
{
    auto entry = m_active_runs.get(run_id);
    if (!entry.has_value())
        return false;
    fail_run(entry.value()->run_id, "Cancelled by user"_string, "cancelled"sv);
    return true;
}

void FlowRunner::cancel_mcp_runs(StringView reason)
{
    Vector<String> ids;
    for (auto const& [id, run] : m_active_runs) {
        if (run->require_mcp_permission)
            ids.append(id);
    }
    for (auto const& id : ids)
        fail_run(id, String::from_utf8_without_validation(reason.bytes()), "cancelled"sv);
}

void FlowRunner::cancel_all_runs(StringView reason)
{
    Vector<String> ids;
    ids.ensure_capacity(m_active_runs.size());
    for (auto const& [id, _] : m_active_runs)
        ids.unchecked_append(id);
    for (auto const& id : ids)
        fail_run(id, String::from_utf8_without_validation(reason.bytes()), "cancelled"sv);
}

void FlowRunner::did_revoke_mcp_access_for_view(u64 view_id)
{
    Vector<String> ids;
    for (auto const& [id, run] : m_active_runs) {
        if (run->tab_id == view_id && run->require_mcp_permission)
            ids.append(id);
    }
    for (auto const& id : ids)
        fail_run(id, "MCP access to the target tab was revoked"_string, "cancelled"sv);
}

void FlowRunner::did_close_view(u64 view_id)
{
    Vector<String> ids;
    for (auto const& [id, run] : m_active_runs) {
        if (run->tab_id == view_id)
            ids.append(id);
    }
    for (auto const& id : ids)
        fail_run(id, "Target tab was closed"_string, "failed"sv);
}

void FlowRunner::run_next_step(String const& run_id)
{
    auto entry = m_active_runs.get(run_id);
    if (!entry.has_value())
        return;
    auto& run = *entry.value();
    if (run.finished)
        return;

    if (run.step_index >= run.flow.steps.size()) {
        if (run.app_service_id.has_value()) {
            auto view = m_application.find_automation_view(run.tab_id, run.require_mcp_permission);
            if (!view.has_value()) {
                fail_run(run_id, "Target tab disappeared or permission was revoked"_string);
                return;
            }
            if (run.download_container_scope.has_value()
                && normalized_download_container(view->container_id()) != *run.download_container_scope) {
                fail_run(run_id, "Service tab container changed during flow execution"_string);
                return;
            }
            auto action = run.flow.steps.last().action;
            auto capability = action == FlowStep::Action::Eval ? AppServiceAutomationCapability::FlowEval : AppServiceAutomationCapability::Flows;
            bool needs_document = action != FlowStep::Action::Sleep
                && (action != FlowStep::Action::Open || view->url() != URL::about_blank());
            Optional<Web::HTML::CrossProcessId> document_id;
            String origin;
            if (needs_document) {
                if (!view->has_traversable()) {
                    fail_run(run_id, "Service flow blocked: tab document is unavailable"_string);
                    return;
                }
                document_id = view->traversable().active_document().id();
                origin = view->url().origin().is_opaque() ? String {} : view->url().origin().serialize();
            }
            if (auto error = m_application.app_service_automation_authorization_error(*run.app_service_id, capability, run.tab_id, document_id, origin, view->container_id()); error.has_value()) {
                fail_run(run_id, *error);
                return;
            }
        }
        finish_run_success(run_id);
        return;
    }

    if (run.require_mcp_permission && m_application.mcp_paused()) {
        fail_run(run_id, "MCP automation is currently paused by the user"_string, "cancelled"sv);
        return;
    }

    auto view = m_application.find_automation_view(run.tab_id, run.require_mcp_permission);
    if (!view.has_value()) {
        fail_run(run_id, "Target tab disappeared or permission was revoked"_string);
        return;
    }
    if (run.download_container_scope.has_value()
        && normalized_download_container(view->container_id()) != *run.download_container_scope) {
        fail_run(run_id, "Service tab container changed during flow execution"_string);
        return;
    }

    auto const idx = run.step_index;
    auto const& step = run.flow.steps[idx];
    auto const needs_committed_document = step.action != FlowStep::Action::Open && step.action != FlowStep::Action::Sleep;
    if (needs_committed_document && run.pending_open.has_value()) {
        if (view->traversable().navigation_with_id(run.pending_open->navigation_id)) {
            if (MonotonicTime::now() >= run.pending_open->deadline) {
                fail_run(run_id, "Timed out waiting for the open step to commit"_string);
                return;
            }
            run.step_timer = Core::Timer::create_single_shot(AK::Duration::from_milliseconds(step_poll_interval_ms), [weak_self = make_weak_ptr<FlowRunner>(), run_id] {
                if (weak_self)
                    weak_self->run_next_step(run_id);
            });
            run.step_timer->start();
            return;
        }
        run.pending_open.clear();
    }
    if (needs_committed_document && !flow_url_matches_expected_origin(view->url(), run.expected_origin)) {
        fail_run(run_id, "Flow blocked: tab origin changed outside an explicit open step"_string);
        return;
    }
    if (run.allowed_origins.has_value() && needs_committed_document) {
        if (!is_url_allowed_by_origins(view->url(), *run.allowed_origins)) {
            fail_run(run_id, "Service flow blocked: tab navigated outside allowed service origins"_string);
            return;
        }
    }
    run.app_service_document_id.clear();
    run.app_service_origin.clear();
    run.app_service_container.clear();
    if (run.app_service_id.has_value() && !needs_committed_document) {
        if (auto error = m_application.app_service_automation_authorization_error(*run.app_service_id, AppServiceAutomationCapability::Flows, run.tab_id, {}, {}, view->container_id()); error.has_value()) {
            fail_run(run_id, *error);
            return;
        }
    }
    if (run.app_service_id.has_value() && needs_committed_document) {
        if (!view->has_traversable()) {
            fail_run(run_id, "Service flow blocked: tab document is unavailable"_string);
            return;
        }
        auto expected_document_id = view->traversable().active_document().id();
        auto expected_origin = view->url().origin().is_opaque() ? String {} : view->url().origin().serialize();
        auto expected_container = view->container_id();
        auto capability = step.action == FlowStep::Action::Eval ? AppServiceAutomationCapability::FlowEval : AppServiceAutomationCapability::Flows;
        if (auto error = m_application.app_service_automation_authorization_error(*run.app_service_id, capability, run.tab_id, expected_document_id, expected_origin, expected_container); error.has_value()) {
            fail_run(run_id, *error);
            return;
        }
        run.app_service_document_id = expected_document_id;
        run.app_service_origin = move(expected_origin);
        run.app_service_container = move(expected_container);
    }
    // Capture native provenance before dispatch, including failed steps and
    // page-derived errors. No page/flow JSON supplies any authority fields.
    // Eval, Screenshot and a page-only WebMCP call already have native
    // document-bound execution. Their enum alone is not missing provenance.
    bool const history_supported = step.action != FlowStep::Action::WaitForDownload
        && step.action != FlowStep::Action::CaptureDownloadArtifact
        && step.action != FlowStep::Action::CaptureTabArtifact
        && step.action != FlowStep::Action::OpenArtifactPreview
        && step.action != FlowStep::Action::LoginWithCredential;
    m_application.observe_flow_history_source(run.record, *view, history_supported, step.action == FlowStep::Action::Screenshot);
    run.history_step_document = view->has_traversable()
        ? Optional<Web::HTML::CrossProcessId> { view->traversable().active_document().id() }
        : OptionalNone {};
    Function<void()> leave_agent_context;
    ScopeGuard restore_agent_context = [&] { if (leave_agent_context) leave_agent_context(); };
    if (run.require_mcp_permission) {
        auto action = flow_action_name(step.action);
        StringView tool = action;
        if (step.action == FlowStep::Action::Open)
            tool = "navigate"sv;
        else if (step.action == FlowStep::Action::Reload)
            tool = "reload"sv;
        else if (step.action == FlowStep::Action::Back)
            tool = "go_back"sv;
        else if (step.action == FlowStep::Action::Forward)
            tool = "go_forward"sv;
        else if (step.action == FlowStep::Action::Eval || step.action == FlowStep::Action::Click)
            tool = "eval_js"sv;
        else if (step.action == FlowStep::Action::Press)
            tool = "press_key"sv;
        else if (step.action == FlowStep::Action::Screenshot)
            tool = "take_screenshot"sv;
        else if (step.action == FlowStep::Action::WaitFor || step.action == FlowStep::Action::AssertText
            || step.action == FlowStep::Action::AssertVisible || step.action == FlowStep::Action::AssertUrl
            || step.action == FlowStep::Action::Extract || step.action == FlowStep::Action::Sleep)
            tool = "get_page_snapshot"sv;
        // Fill deliberately remains a write; approval-mode preparation uses the
        // guarded type_text ref path instead of arbitrary locator scripts.
        JsonObject permission_args;
        permission_args.set("tab_id"sv, run.tab_id);
        if (step.url.has_value())
            permission_args.set("url"sv, interpolate_flow_variables(*step.url, run.runtime_vars));
        leave_agent_context = m_application.enter_agent_tool_context(false, tool, permission_args);
        if (auto denial = m_application.authorize_agent_tool(tool, permission_args); denial.has_value()) {
            fail_run(run_id, *denial);
            return;
        }
    }
    auto const timeout_ms = step.timeout_ms.value_or(run.flow.default_timeout_ms);
    run.step_started_at = MonotonicTime::now();
    run.record.current_step_index = idx;
    run.record.steps[idx].status = "running"_string;
    m_store.upsert_run(redact_flow_run_record(run.record, run.redacted_values.span()), false);

    switch (step.action) {
    case FlowStep::Action::Open: {
        auto raw_url = interpolate_flow_variables(*step.url, run.runtime_vars);
        auto raw_url_view = raw_url.bytes_as_string_view();
        if (raw_url_view.contains('\r') || raw_url_view.contains('\n') || raw_url_view.contains('\0')) {
            fail_run(run_id, "Refusing URL containing control characters"_string);
            return;
        }
        auto parsed = validate_automation_url(raw_url);
        if (parsed.is_error()) {
            fail_run(run_id, MUST(String::formatted("{}", parsed.error())));
            return;
        }
        auto url = parsed.release_value();
        auto target_origin = serialize_flow_web_origin(url);
        if (uses_cross_origin_tainted_var(*step.url, run.tainted_runtime_vars, run.tainted_runtime_var_origins, target_origin)) {
            fail_run(run_id, "Refusing cross-origin navigation derived from untrusted page-extracted variable"_string);
            return;
        }
        if (run.allowed_origins.has_value() && !is_url_allowed_by_origins(url, *run.allowed_origins)) {
            fail_run(run_id, "Service flow blocked: target URL origin is not allowed for this service"_string);
            return;
        }
        auto execute_open = [this, run_id, idx, tab_id = run.tab_id, require_mcp = run.require_mcp_permission, wait_for_load = step.wait_for_load, timeout_ms](ViewImplementation& target_view, ActiveRun& target_run, URL::URL const& target_url) {
            if (target_run.app_service_id.has_value()) {
                if (auto error = m_application.app_service_automation_authorization_error(*target_run.app_service_id, AppServiceAutomationCapability::Flows, target_run.tab_id, {}, {}, target_view.container_id(), target_url); error.has_value()) {
                    fail_run(run_id, *error);
                    return;
                }
            }
            if (require_mcp && m_application.scoped_agent_permissions_enabled())
                target_view.set_mcp_pinned_origin(target_url.origin());
            target_run.expected_origin = serialize_flow_web_origin(target_url);
            target_run.pending_open.clear();
            auto load_target = [&](bool track_commit) {
                auto navigation = target_view.traversable().prepare_navigation(target_url);
                if (require_mcp) {
                    auto navigation_policy = m_application.mcp_navigation_url_policy_for(target_view, target_url);
                    if (target_run.allowed_origins.has_value()) {
                        navigation_policy.require_redirect_origin_approval = true;
                        for (auto const& origin : *target_run.allowed_origins) {
                            if (!navigation_policy.approved_redirect_origins.contains_slow(origin))
                                navigation_policy.approved_redirect_origins.append(origin);
                        }
                    }
                    navigation.navigation_url_policy = move(navigation_policy);
                }
                if (track_commit) {
                    target_run.pending_open = PendingOpen {
                        navigation.navigation_id,
                        MonotonicTime::now() + AK::Duration::from_milliseconds(timeout_ms),
                    };
                }
                target_view.load(move(navigation), UserSelectedLocalFile {});
            };
            if (wait_for_load && target_url != URL::about_blank()) {
                auto expected_origin = target_run.expected_origin;
                target_run.nav_wait_id = m_application.start_automation_navigation_wait(tab_id, timeout_ms, require_mcp, [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx, tab_id, require_mcp, expected_origin = move(expected_origin)](ErrorOr<void> result) {
                    if (!weak_self)
                        return;
                    if (auto active = weak_self->m_active_runs.get(run_id); active.has_value())
                        active.value()->nav_wait_id.clear();
                    if (result.is_error()) {
                        weak_self->fail_run(run_id, MUST(String::formatted("Navigation failed: {}", result.error())));
                        return;
                    }
                    auto landed_view = weak_self->m_application.find_automation_view(tab_id, require_mcp);
                    if (!landed_view.has_value()) {
                        weak_self->fail_run(run_id, "Target tab disappeared or permission was revoked during navigation"_string);
                        return;
                    }
                    if (landed_view->url().scheme() == "about"sv && landed_view->url() != URL::about_blank()) {
                        weak_self->fail_run(run_id, MUST(String::formatted("Navigation landed on browser error page '{}' (check SSL certificate or network)", landed_view->url().to_string())));
                        return;
                    }
                    if (!flow_url_matches_expected_origin(landed_view->url(), expected_origin)) {
                        weak_self->fail_run(run_id, "Flow blocked: navigation redirected to a different origin"_string);
                        return;
                    }
                    if (auto active = weak_self->m_active_runs.get(run_id); active.has_value() && active.value()->allowed_origins.has_value()) {
                        if (!is_url_allowed_by_origins(landed_view->url(), *active.value()->allowed_origins)) {
                            weak_self->fail_run(run_id, "Service flow blocked: navigation redirected outside allowed service origins"_string);
                            return;
                        }
                    }
                    weak_self->complete_current_step(run_id, idx);
                });
                load_target(false);
                return;
            }
            load_target(true);
            complete_current_step(run_id, idx);
        };
        if (run.require_mcp_permission) {
            m_application.authorize_mcp_navigation(run.tab_id, "navigate tab"_string, url, [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx, tab_id = run.tab_id, url, execute_open = move(execute_open)](Optional<String> error, bool approve_target_origin) mutable {
                if (!weak_self)
                    return;
                auto active = weak_self->m_active_runs.get(run_id);
                if (!active.has_value())
                    return;
                auto& active_run = *active.value();
                if (active_run.finished || active_run.step_index != idx)
                    return;
                if (error.has_value()) {
                    auto terminal_status = weak_self->m_application.mcp_paused() ? "cancelled"sv : "failed"sv;
                    weak_self->fail_run(run_id, error.release_value(), terminal_status);
                    return;
                }
                auto current_view = weak_self->m_application.find_automation_view(tab_id, true);
                if (!current_view.has_value()) {
                    weak_self->fail_run(run_id, "Target tab disappeared or permission was revoked"_string);
                    return;
                }
                if (approve_target_origin)
                    weak_self->m_application.approve_mcp_egress_origin(url);
                execute_open(*current_view, active_run, url);
            });
            return;
        }
        execute_open(*view, run, url);
        return;
    }

    case FlowStep::Action::Reload: {
        if (run.require_mcp_permission) {
            if (auto err = m_application.check_mcp_mutation_allowed(run.tab_id, "reload tab"sv); err.has_value()) {
                fail_run(run_id, *err);
                return;
            }
        }
        if (step.wait_for_load) {
            run.nav_wait_id = m_application.start_automation_navigation_wait(run.tab_id, timeout_ms, run.require_mcp_permission, [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx, tab_id = run.tab_id, require_mcp = run.require_mcp_permission](ErrorOr<void> result) {
                if (!weak_self)
                    return;
                if (auto active = weak_self->m_active_runs.get(run_id); active.has_value())
                    active.value()->nav_wait_id.clear();
                if (result.is_error()) {
                    weak_self->fail_run(run_id, MUST(String::formatted("Reload failed: {}", result.error())));
                    return;
                }
                if (auto landed_view = weak_self->m_application.find_automation_view(tab_id, require_mcp); landed_view.has_value()) {
                    if (landed_view->url().scheme() == "about"sv && landed_view->url() != URL::about_blank()) {
                        weak_self->fail_run(run_id, MUST(String::formatted("Reload landed on browser error page '{}' (check SSL certificate or network)", landed_view->url().to_string())));
                        return;
                    }
                }
                weak_self->complete_current_step(run_id, idx);
            });
            view->reload();
            return;
        }
        view->reload();
        complete_current_step(run_id, idx);
        return;
    }

    case FlowStep::Action::Back:
    case FlowStep::Action::Forward: {
        auto complete_after_traversal = [this, run_id, idx](ActiveRun& active_run) {
            active_run.step_timer = Core::Timer::create_single_shot(AK::Duration::from_milliseconds(250), [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx] {
                if (weak_self)
                    weak_self->complete_current_step(run_id, idx);
            });
            active_run.step_timer->start();
        };
        auto delta = step.action == FlowStep::Action::Back ? -1 : 1;
        if (run.require_mcp_permission) {
            auto action_name = String::from_utf8_without_validation(flow_action_name(step.action).bytes());
            m_application.traverse_mcp_history(run.tab_id, delta, move(action_name), [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx, complete_after_traversal = move(complete_after_traversal)](Optional<String> error) mutable {
                if (!weak_self)
                    return;
                auto active = weak_self->m_active_runs.get(run_id);
                if (!active.has_value())
                    return;
                auto& active_run = *active.value();
                if (active_run.finished || active_run.step_index != idx)
                    return;
                if (error.has_value()) {
                    auto terminal_status = weak_self->m_application.mcp_paused() ? "cancelled"sv : "failed"sv;
                    weak_self->fail_run(run_id, error.release_value(), terminal_status);
                    return;
                }
                complete_after_traversal(active_run);
            });
            return;
        }
        view->traverse_the_history_by_delta(delta);
        complete_after_traversal(run);
        return;
    }

    case FlowStep::Action::Sleep: {
        auto delay = step.ms.value_or(250);
        run.step_timer = Core::Timer::create_single_shot(AK::Duration::from_milliseconds(delay), [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx] {
            if (weak_self)
                weak_self->complete_current_step(run_id, idx);
        });
        run.step_timer->start();
        return;
    }

    case FlowStep::Action::AssertUrl: {
        if (run.require_mcp_permission) {
            if (auto err = m_application.check_mcp_read_allowed(run.tab_id, "inspect tab URL"sv); err.has_value()) {
                fail_run(run_id, *err);
                return;
            }
            if (m_application.is_view_mcp_secret_tainted(run.tab_id)) {
                fail_run(run_id, "Blocked by credential vault quarantine: cannot inspect tainted tab URL until navigation commits to a new document"_string);
                return;
            }
            m_application.record_mcp_sensitive_read(*view);
        }
        Optional<String> contains;
        Optional<String> equals;
        if (step.contains.has_value())
            contains = interpolate_flow_variables(*step.contains, run.runtime_vars);
        if (step.equals.has_value())
            equals = interpolate_flow_variables(*step.equals, run.runtime_vars);
        poll_assert_url(run_id, idx, move(contains), move(equals), timeout_ms);
        return;
    }

    case FlowStep::Action::Click:
    case FlowStep::Action::WaitFor:
    case FlowStep::Action::AssertVisible:
    case FlowStep::Action::Fill:
    case FlowStep::Action::AssertText:
    case FlowStep::Action::Extract: {
        bool is_mutation = step.action == FlowStep::Action::Click || step.action == FlowStep::Action::Fill;
        if (run.require_mcp_permission) {
            if (is_mutation) {
                if (auto err = m_application.check_mcp_mutation_allowed(run.tab_id, flow_action_name(step.action)); err.has_value()) {
                    fail_run(run_id, *err);
                    return;
                }
            } else {
                if (auto err = m_application.check_mcp_read_allowed(run.tab_id, flow_action_name(step.action)); err.has_value()) {
                    fail_run(run_id, *err);
                    return;
                }
                if (m_application.is_view_mcp_secret_tainted(run.tab_id)) {
                    fail_run(run_id, "Blocked by credential vault quarantine: cannot inspect tainted tab until navigation commits to a new document"_string);
                    return;
                }
                m_application.record_mcp_sensitive_read(*view);
            }
        }
        auto locator_or_err = interpolate_locator(*step.locator, run.runtime_vars);
        if (locator_or_err.is_error()) {
            fail_run(run_id, MUST(String::formatted("{}", locator_or_err.error())));
            return;
        }
        auto locator = locator_or_err.release_value();
        auto current_origin = serialize_flow_web_origin(view->url());
        auto locator_uses_cross_origin_taint = uses_cross_origin_tainted_var(step.locator->value, run.tainted_runtime_vars, run.tainted_runtime_var_origins, current_origin)
            || uses_cross_origin_tainted_var(step.locator->role, run.tainted_runtime_vars, run.tainted_runtime_var_origins, current_origin)
            || (step.locator->name.has_value() && uses_cross_origin_tainted_var(*step.locator->name, run.tainted_runtime_vars, run.tainted_runtime_var_origins, current_origin));
        bool params_use_cross_origin_taint = false;
        if (step.action == FlowStep::Action::Fill)
            params_use_cross_origin_taint = uses_cross_origin_tainted_var(*step.text, run.tainted_runtime_vars, run.tainted_runtime_var_origins, current_origin);
        else if (step.action == FlowStep::Action::AssertText)
            params_use_cross_origin_taint = (step.contains.has_value() && uses_cross_origin_tainted_var(*step.contains, run.tainted_runtime_vars, run.tainted_runtime_var_origins, current_origin))
                || (step.equals.has_value() && uses_cross_origin_tainted_var(*step.equals, run.tainted_runtime_vars, run.tainted_runtime_var_origins, current_origin));
        if (locator_uses_cross_origin_taint || params_use_cross_origin_taint) {
            fail_run(run_id, "Refusing to expose page-extracted flow data to a different origin"_string);
            return;
        }
        JsonObject params;
        if (step.action == FlowStep::Action::Fill) {
            params.set("text"sv, interpolate_flow_variables(*step.text, run.runtime_vars));
            params.set("clear"sv, step.clear);
        } else if (step.action == FlowStep::Action::AssertText) {
            if (step.contains.has_value())
                params.set("contains"sv, interpolate_flow_variables(*step.contains, run.runtime_vars));
            if (step.equals.has_value())
                params.set("equals"sv, interpolate_flow_variables(*step.equals, run.runtime_vars));
        }
        auto script = build_locator_action_script(flow_action_name(step.action), locator, params, run.expected_origin);
        if (run.require_mcp_permission && is_mutation) {
            auto origin_label = view->url().origin().is_opaque() ? view->url().to_string() : view->url().origin().serialize();
            auto action_name = String::from_utf8_without_validation(flow_action_name(step.action).bytes());
            auto summary = MUST(String::formatted("Flow '{}' on {} (egress guard active)", action_name, origin_label));
            auto details = MUST(String::formatted("Tab ID: {}\nURL: {}\nNote: A sensitive non-'agent' tab was read in this MCP session.", run.tab_id, view->url().to_string()));
            run_mcp_egress_gated_action(run_id, idx, *view, move(action_name), move(summary), move(details), [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx, script = move(script), timeout_ms]() mutable {
                if (weak_self)
                    weak_self->execute_locator_step_attempt(run_id, idx, move(script), timeout_ms);
            });
            return;
        }
        execute_locator_step_attempt(run_id, idx, move(script), timeout_ms);
        return;
    }

    case FlowStep::Action::Press: {
        if (run.require_mcp_permission) {
            if (auto err = m_application.check_mcp_mutation_allowed(run.tab_id, "press key"sv); err.has_value()) {
                fail_run(run_id, *err);
                return;
            }
        }
        auto key = interpolate_flow_variables(*step.key, run.runtime_vars);
        auto key_view = key.bytes_as_string_view();
        if (key_view.is_empty() || key_view.length() > 32 || key_view.contains('\0') || key_view.contains('\r') || key_view.contains('\n')) {
            fail_run(run_id, "Invalid interpolated press key value"_string);
            return;
        }
        String script;
        auto current_origin = serialize_flow_web_origin(view->url());
        bool uses_cross_origin_taint = uses_cross_origin_tainted_var(*step.key, run.tainted_runtime_vars, run.tainted_runtime_var_origins, current_origin);
        if (step.locator.has_value()) {
            uses_cross_origin_taint |= uses_cross_origin_tainted_var(step.locator->value, run.tainted_runtime_vars, run.tainted_runtime_var_origins, current_origin)
                || uses_cross_origin_tainted_var(step.locator->role, run.tainted_runtime_vars, run.tainted_runtime_var_origins, current_origin)
                || (step.locator->name.has_value() && uses_cross_origin_tainted_var(*step.locator->name, run.tainted_runtime_vars, run.tainted_runtime_var_origins, current_origin));
        }
        if (uses_cross_origin_taint) {
            fail_run(run_id, "Refusing to expose page-extracted flow data to a different origin"_string);
            return;
        }
        if (step.locator.has_value()) {
            auto locator_or_err = interpolate_locator(*step.locator, run.runtime_vars);
            if (locator_or_err.is_error()) {
                fail_run(run_id, MUST(String::formatted("{}", locator_or_err.error())));
                return;
            }
            auto locator = locator_or_err.release_value();
            JsonObject params;
            params.set("key"sv, key);
            script = build_locator_action_script("press"sv, locator, params, run.expected_origin);
        } else {
            JsonObject cfg;
            cfg.set("key"sv, key);
            if (run.expected_origin.has_value())
                cfg.set("expected_origin"sv, *run.expected_origin);
            script = MUST(String::formatted(R"JS(return (function(cfg) {{
  if (cfg.expected_origin && window.location.origin !== cfg.expected_origin)
    return {{ ok: false, retryable: false, error: 'Flow origin changed before key press' }};
  var el = document.activeElement || document.body || document.documentElement;
  if (!el) return {{ ok: false, retryable: true, error: 'No active element' }};
  var init = {{ key: cfg.key, bubbles: true, cancelable: true }};
  var ok = el.dispatchEvent(new KeyboardEvent('keydown', init));
  if (cfg.key === 'Enter' || cfg.key.length === 1)
    el.dispatchEvent(new KeyboardEvent('keypress', init));
  el.dispatchEvent(new KeyboardEvent('keyup', init));
  if (cfg.key === 'Enter' && ok && el.form) {{
    if (typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
    else el.form.submit();
  }}
  return {{ ok: true }};
}})({});)JS",
                JsonValue { move(cfg) }.serialized()));
        }
        if (run.require_mcp_permission) {
            auto origin_label = view->url().origin().is_opaque() ? view->url().to_string() : view->url().origin().serialize();
            auto summary = MUST(String::formatted("Flow 'press' ({}) on {} (egress guard active)", key, origin_label));
            auto details = MUST(String::formatted("Tab ID: {}\nURL: {}\nKey: {}", run.tab_id, view->url().to_string(), key));
            run_mcp_egress_gated_action(run_id, idx, *view, "press"_string, move(summary), move(details), [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx, script = move(script), timeout_ms]() mutable {
                if (weak_self)
                    weak_self->execute_locator_step_attempt(run_id, idx, move(script), timeout_ms);
            });
            return;
        }
        execute_locator_step_attempt(run_id, idx, move(script), timeout_ms);
        return;
    }

    case FlowStep::Action::Eval: {
        if (!run.allow_eval) {
            fail_run(run_id, "Service flow blocked: 'eval' permission is disabled for this service"_string);
            return;
        }
        if (run.require_mcp_permission) {
            if (auto err = m_application.check_mcp_mutation_allowed(run.tab_id, "execute flow script"sv); err.has_value()) {
                fail_run(run_id, *err);
                return;
            }
            if (m_application.mcp_security_policy().disable_eval_js) {
                fail_run(run_id, "Flow eval step is disabled by --mcp-disable-eval-js policy"_string);
                return;
            }
            if (m_application.is_view_mcp_secret_tainted(run.tab_id)) {
                fail_run(run_id, "Blocked by credential vault quarantine: eval is disabled on this tab until navigation commits to a new document"_string);
                return;
            }
            m_application.record_mcp_sensitive_read(*view);
        }
        auto current_origin = serialize_flow_web_origin(view->url());
        if (has_cross_origin_tainted_var(run.tainted_runtime_vars, run.tainted_runtime_var_origins, current_origin)) {
            fail_run(run_id, "Refusing to expose page-extracted flow data to a different origin"_string);
            return;
        }
        JsonObject vars_json;
        for (auto const& [k, v] : run.runtime_vars)
            vars_json.set(k, v);

        JsonArray args;
        args.must_append(move(vars_json));

        if (!view->has_traversable()) {
            fail_run(run_id, "Target tab has no active document"_string);
            return;
        }
        auto document_id = view->traversable().active_document().id();
        JsonObject expected_document_id;
        expected_document_id.set("namespace_id"sv, document_id.namespace_id);
        expected_document_id.set("local_id"sv, document_id.local_id);

        JsonObject payload;
        payload.set("script"sv, *step.script);
        payload.set("args"sv, move(args));
        payload.set("expected_document_id"sv, move(expected_document_id));

        auto run_eval = [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx, tab_id = run.tab_id, require_mcp = run.require_mcp_permission, payload = move(payload), app_service_id = run.app_service_id, expected_document_id = run.app_service_document_id, expected_origin = run.app_service_origin, expected_container = run.app_service_container, app_service_capability = run.app_service_id.has_value() ? Optional<AppServiceAutomationCapability> { AppServiceAutomationCapability::FlowEval } : Optional<AppServiceAutomationCapability> {}]() mutable {
            if (!weak_self)
                return;
            weak_self->m_application.enqueue_automation_webdriver_command(tab_id, "execute_script"_string, move(payload), {}, require_mcp, [weak_self, run_id, idx](Web::WebDriver::Response response) {
                if (!weak_self)
                    return;
                if (response.is_error()) {
                    weak_self->fail_run(run_id, MUST(String::formatted("JS error ({}): {}", response.error().error, response.error().message)));
                    return;
                }
                weak_self->complete_current_step(run_id, idx, response.value()); }, {}, move(app_service_id), expected_document_id, move(expected_origin), move(expected_container), app_service_capability);
        };
        if (run.require_mcp_permission) {
            auto origin_label = view->url().origin().is_opaque() ? view->url().to_string() : view->url().origin().serialize();
            auto summary = MUST(String::formatted("Flow 'eval' on {} (egress guard active)", origin_label));
            auto details = MUST(String::formatted("Tab ID: {}\nURL: {}\nNote: A sensitive non-'agent' tab was read in this MCP session.", run.tab_id, view->url().to_string()));
            run_mcp_egress_gated_action(run_id, idx, *view, "eval"_string, move(summary), move(details), move(run_eval));
            return;
        }
        run_eval();
        return;
    }

    case FlowStep::Action::Screenshot: {
        if (run.require_mcp_permission) {
            if (m_application.mcp_security_policy().disable_screenshots) {
                fail_run(run_id, "Flow screenshot step is disabled by --mcp-disable-screenshots policy"_string);
                return;
            }
            if (auto err = m_application.check_mcp_read_allowed(run.tab_id, "take screenshot"sv); err.has_value()) {
                fail_run(run_id, *err);
                return;
            }
            if (m_application.is_view_mcp_secret_tainted(run.tab_id)) {
                fail_run(run_id, "Blocked by credential vault quarantine: screenshot is disabled on this tab until navigation commits to a new document"_string);
                return;
            }
            m_application.record_mcp_sensitive_read(*view);
        }
        if (!view->has_traversable()) {
            fail_run(run_id, "Target tab has no active document"_string);
            return;
        }
        auto document_id = view->traversable().active_document().id();
        JsonObject expected_document_id;
        expected_document_id.set("namespace_id"sv, document_id.namespace_id);
        expected_document_id.set("local_id"sv, document_id.local_id);
        JsonObject screenshot_payload;
        screenshot_payload.set("expected_document_id"sv, move(expected_document_id));
        // Bind the raw screenshot even when no operator A2F file is configured.
        // ViewImplementation and WebContent already validate this native field.
        m_application.enqueue_automation_webdriver_command(run.tab_id, "take_screenshot"_string, move(screenshot_payload), {}, run.require_mcp_permission, [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx](Web::WebDriver::Response response) {
            if (!weak_self)
                return;
            if (response.is_error()) {
                weak_self->fail_run(run_id, MUST(String::formatted("Screenshot error: {}", response.error().message)));
                return;
            }
            if (!response.value().is_string()) {
                weak_self->fail_run(run_id, "Screenshot response was not base64 string"_string);
                return;
            }
            auto decoded = decode_base64(response.value().as_string());
            if (decoded.is_error()) {
                weak_self->fail_run(run_id, MUST(String::formatted("Could not decode screenshot: {}", decoded.error())));
                return;
            }
            auto runs_dir = weak_self->m_store.runs_directory();
            if (auto dir_res = Core::Directory::create(runs_dir, Core::Directory::CreateDirectories::Yes); dir_res.is_error()) {
                weak_self->fail_run(run_id, MUST(String::formatted("Could not create runs dir: {}", dir_res.error())));
                return;
            }
            auto file_name = ByteString::formatted("{}_step_{}.png", run_id, idx);
            auto full_path = LexicalPath::join(runs_dir, file_name).string();
            auto file = Core::File::open(full_path, Core::File::OpenMode::Write);
            if (file.is_error()) {
                weak_self->fail_run(run_id, MUST(String::formatted("Could not open screenshot file: {}", file.error())));
                return;
            }
            if (auto write_res = file.value()->write_until_depleted(decoded.value()); write_res.is_error()) {
                weak_self->fail_run(run_id, MUST(String::formatted("Could not write screenshot file: {}", write_res.error())));
                return;
            }
            auto path_str = String::from_utf8_without_validation(full_path.bytes());
            weak_self->complete_current_step(run_id, idx, JsonValue { path_str }, path_str); }, {}, run.app_service_id, run.app_service_document_id, run.app_service_origin, run.app_service_container, run.app_service_id.has_value() ? Optional<AppServiceAutomationCapability> { AppServiceAutomationCapability::Flows } : Optional<AppServiceAutomationCapability> {});
        return;
    }

    case FlowStep::Action::UploadFile: {
        if (run.require_mcp_permission) {
            if (auto err = m_application.check_mcp_mutation_allowed(run.tab_id, "upload file"sv); err.has_value()) {
                fail_run(run_id, *err);
                return;
            }
        }
        if (!step.locator.has_value() || step.paths.is_empty()) {
            fail_run(run_id, "Step 'upload_file' requires both 'locator' and 'paths'"_string);
            return;
        }
        auto upload_root = m_application.effective_upload_directory();
        Vector<String> validated_paths;
        Vector<NonnullRefPtr<MCPUploadFile>> approved_files;
        validated_paths.ensure_capacity(step.paths.size());
        approved_files.ensure_capacity(step.paths.size());
        for (auto const& raw_path : step.paths) {
            if (uses_tainted_var(raw_path, run.tainted_runtime_vars)) {
                fail_run(run_id, "Refusing to interpolate untrusted page-extracted variable into upload_file path"_string);
                return;
            }
            auto interpolated = interpolate_flow_variables(raw_path, run.runtime_vars);
            auto approved_file = open_and_validate_mcp_upload_file(interpolated, upload_root);
            if (approved_file.is_error()) {
                fail_run(run_id, MUST(String::formatted("{}: {}", approved_file.error(), interpolated)));
                return;
            }
            validated_paths.unchecked_append(String::from_utf8_without_validation(approved_file.value()->canonical_path().bytes()));
            approved_files.unchecked_append(approved_file.release_value());
        }
        auto locator_or_err = interpolate_locator(*step.locator, run.runtime_vars);
        if (locator_or_err.is_error()) {
            fail_run(run_id, MUST(String::formatted("{}", locator_or_err.error())));
            return;
        }
        auto locator = locator_or_err.release_value();
        auto current_origin = serialize_flow_web_origin(view->url());
        if (uses_cross_origin_tainted_var(step.locator->value, run.tainted_runtime_vars, run.tainted_runtime_var_origins, current_origin)
            || uses_cross_origin_tainted_var(step.locator->role, run.tainted_runtime_vars, run.tainted_runtime_var_origins, current_origin)
            || (step.locator->name.has_value() && uses_cross_origin_tainted_var(*step.locator->name, run.tainted_runtime_vars, run.tainted_runtime_var_origins, current_origin))) {
            fail_run(run_id, "Refusing to expose page-extracted flow data to a different origin"_string);
            return;
        }
        auto script = build_locator_action_script("resolve_upload_input"sv, locator, {}, run.expected_origin);
        if (run.require_mcp_permission) {
            StringBuilder files_summary;
            for (auto const& p : validated_paths) {
                if (!files_summary.is_empty())
                    files_summary.append(", "sv);
                files_summary.append(LexicalPath::basename(p.to_byte_string()));
            }
            auto summary = MUST(String::formatted("Flow upload {} file(s) ({})", validated_paths.size(), files_summary.string_view()));
            auto details = MUST(String::formatted("Tab ID: {}\nURL: {}\nFiles:\n{}", run.tab_id, view->url().to_string(), MUST(String::join('\n', validated_paths))));
            auto expected_origin = view->url().origin().is_opaque() ? String {} : view->url().origin().serialize();
            auto tab_id = run.tab_id;
            m_application.request_mcp_user_approval(tab_id, "upload_file"_string, move(summary), move(details), [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx, tab_id, expected_origin = move(expected_origin), script = move(script), validated_paths = move(validated_paths), approved_files = move(approved_files), timeout_ms](bool approved) mutable {
                if (!weak_self)
                    return;
                auto active = weak_self->m_active_runs.get(run_id);
                if (!active.has_value())
                    return;
                auto& active_run = *active.value();
                if (active_run.finished || active_run.step_index != idx)
                    return;
                if (weak_self->m_application.mcp_paused()) {
                    weak_self->fail_run(run_id, "MCP automation is currently paused by the user"_string, "cancelled"sv);
                    return;
                }
                if (!approved) {
                    weak_self->fail_run(run_id, "Flow file upload rejected by user or timed out"_string);
                    return;
                }
                if (auto err = weak_self->m_application.check_mcp_mutation_allowed(tab_id, "upload file"sv); err.has_value()) {
                    weak_self->fail_run(run_id, *err);
                    return;
                }
                auto cur_view = weak_self->m_application.find_automation_view(tab_id, true);
                if (!cur_view.has_value()) {
                    weak_self->fail_run(run_id, "Target tab disappeared or permission was revoked"_string);
                    return;
                }
                auto cur_origin = cur_view->url().origin().is_opaque() ? String {} : cur_view->url().origin().serialize();
                if (cur_origin != expected_origin) {
                    weak_self->fail_run(run_id, "Tab origin changed during flow file upload approval prompt (aborting for safety)"_string);
                    return;
                }
                weak_self->execute_upload_step_attempt(run_id, idx, move(script), move(validated_paths), move(approved_files), timeout_ms);
            });
            return;
        }
        execute_upload_step_attempt(run_id, idx, move(script), move(validated_paths), move(approved_files), timeout_ms);
        return;
    }

    case FlowStep::Action::WaitForDownload: {
        if (run.require_mcp_permission) {
            if (auto err = m_application.check_mcp_read_allowed(run.tab_id, "wait for download"sv); err.has_value()) {
                fail_run(run_id, *err);
                return;
            }
        }
        Optional<u64> parsed_download_id;
        if (step.download_id.has_value()) {
            if (uses_tainted_var(*step.download_id, run.tainted_runtime_vars)) {
                fail_run(run_id, "Refusing to interpolate untrusted page-extracted variable into wait_for_download download_id"_string);
                return;
            }
            auto resolved_id = interpolate_flow_variables(*step.download_id, run.runtime_vars);
            parsed_download_id = resolved_id.bytes_as_string_view().trim_whitespace().to_number<u64>();
            if (!parsed_download_id.has_value() || *parsed_download_id == 0) {
                fail_run(run_id, MUST(String::formatted("Invalid download_id in wait_for_download step: '{}'", resolved_id)));
                return;
            }
        }
        Optional<String> filename_contains;
        if (step.filename_contains.has_value())
            filename_contains = interpolate_flow_variables(*step.filename_contains, run.runtime_vars);

        Optional<String> resolved_container;
        if (step.container_id.has_value()) {
            if (uses_tainted_var(*step.container_id, run.tainted_runtime_vars)) {
                fail_run(run_id, "Refusing to interpolate untrusted page-extracted variable into wait_for_download container_id"_string);
                return;
            }
            auto requested_container = interpolate_flow_variables(*step.container_id, run.runtime_vars);
            if (run.download_container_scope.has_value()
                && normalized_download_container(requested_container) != *run.download_container_scope) {
                fail_run(run_id, "Service flow download container must match the service tab container"_string);
                return;
            }
            if (run.download_container_scope.has_value())
                resolved_container = *run.download_container_scope;
            else
                resolved_container = move(requested_container);
        } else if (run.download_container_scope.has_value()) {
            resolved_container = *run.download_container_scope;
        } else {
            resolved_container = String::from_utf8_without_validation(view->container_id().bytes());
        }

        auto since_ms = parsed_download_id.has_value() ? Optional<i64> {} : Optional<i64> { run.run_started_epoch_ms };
        auto wait_timeout = min<u32>(timeout_ms, 60000u);
        auto wait_id = m_application.start_automation_download_wait(parsed_download_id, move(filename_contains), move(resolved_container), since_ms, wait_timeout, run.require_mcp_permission, [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx](MCP::ToolCallResult result) {
            if (!weak_self)
                return;
            auto active = weak_self->m_active_runs.get(run_id);
            if (!active.has_value())
                return;
            auto& active_run = *active.value();
            active_run.download_wait_id.clear();
            if (active_run.finished || active_run.step_index != idx)
                return;
            if (result.is_error || result.text.is_empty()) {
                weak_self->fail_run(run_id, result.text.is_empty() ? "Download wait failed"_string : result.text);
                return;
            }
            auto parsed = JsonValue::from_string(result.text);
            if (parsed.is_error() || !parsed.value().is_object()) {
                weak_self->fail_run(run_id, "Unexpected non-JSON response from download wait"_string);
                return;
            }
            auto dl_opt = parsed.value().as_object().get_object("download"sv);
            if (!dl_opt.has_value()) {
                weak_self->fail_run(run_id, "Download wait response missing 'download' object"_string);
                return;
            }
            auto dl_obj = *dl_opt;
            if (auto dl_id = dl_obj.get_integer<u64>("download_id"sv); dl_id.has_value())
                active_run.last_download_id = *dl_id;
            auto status = dl_obj.get_string("status"sv).value_or(String {});
            if (status != "completed"sv) {
                auto err = dl_obj.get_string("error"sv);
                if (err.has_value() && !err->is_empty())
                    weak_self->fail_run(run_id, MUST(String::formatted("Download finished with status '{}': {}", status, *err)));
                else
                    weak_self->fail_run(run_id, MUST(String::formatted("Download finished with non-completed status '{}'", status)));
                return;
            }
            weak_self->complete_current_step(run_id, idx, JsonValue { move(dl_obj) });
        });
        if (wait_id != 0) {
            if (auto active = m_active_runs.get(run_id); active.has_value() && !active.value()->finished && active.value()->step_index == idx)
                active.value()->download_wait_id = wait_id;
        }
        return;
    }

    case FlowStep::Action::CaptureDownloadArtifact: {
        if (run.require_mcp_permission) {
            if (auto err = m_application.check_mcp_read_allowed(run.tab_id, "capture download artifact"sv); err.has_value()) {
                fail_run(run_id, *err);
                return;
            }
        }
        Optional<u64> target_download_id;
        if (step.download_id.has_value()) {
            if (uses_tainted_var(*step.download_id, run.tainted_runtime_vars)) {
                fail_run(run_id, "Refusing to interpolate untrusted page-extracted variable into capture_download_artifact download_id"_string);
                return;
            }
            auto resolved_id = interpolate_flow_variables(*step.download_id, run.runtime_vars);
            target_download_id = resolved_id.bytes_as_string_view().trim_whitespace().to_number<u64>();
            if (!target_download_id.has_value() || *target_download_id == 0) {
                fail_run(run_id, MUST(String::formatted("Invalid download_id in capture_download_artifact step: '{}'", resolved_id)));
                return;
            }
        } else {
            target_download_id = run.last_download_id;
        }
        if (!target_download_id.has_value() || *target_download_id == 0) {
            fail_run(run_id, "Step 'capture_download_artifact' requires 'download_id' or a prior 'wait_for_download' step"_string);
            return;
        }
        Optional<String> label;
        if (step.label.has_value())
            label = interpolate_flow_variables(*step.label, run.runtime_vars);

        m_application.capture_automation_download_artifact(*target_download_id, move(label), run.download_container_scope, run.require_mcp_permission, [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx](MCP::ToolCallResult result) {
            if (!weak_self)
                return;
            auto active = weak_self->m_active_runs.get(run_id);
            if (!active.has_value())
                return;
            auto& active_run = *active.value();
            if (active_run.finished || active_run.step_index != idx)
                return;
            if (result.is_error || result.text.is_empty()) {
                weak_self->fail_run(run_id, result.text.is_empty() ? "Download artifact capture failed"_string : result.text);
                return;
            }
            auto parsed = JsonValue::from_string(result.text);
            if (parsed.is_error())
                weak_self->complete_current_step(run_id, idx, JsonValue { result.text });
            else {
                auto val = parsed.release_value();
                if (val.is_object()) {
                    if (auto art_id = val.as_object().get_string("artifact_id"sv); art_id.has_value() && !art_id->is_empty())
                        active_run.last_artifact_id = *art_id;
                }
                weak_self->complete_current_step(run_id, idx, move(val));
            }
        });
        return;
    }

    case FlowStep::Action::CallPageTool: {
        if (!step.tool_name.has_value() || step.tool_name->is_empty()) {
            fail_run(run_id, "Step 'call_page_tool' requires 'tool_name'"_string);
            return;
        }
        if (uses_tainted_var(*step.tool_name, run.tainted_runtime_vars)) {
            fail_run(run_id, "Refusing to interpolate untrusted page-extracted variable into call_page_tool tool_name"_string);
            return;
        }
        auto resolved_tool_name = interpolate_flow_variables(*step.tool_name, run.runtime_vars);
        auto resolved_args = step.arguments.has_value()
            ? interpolate_json_object(*step.arguments, run.runtime_vars)
            : JsonObject {};

        m_application.call_page_tool_impl(run.tab_id, move(resolved_tool_name), move(resolved_args), [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx](MCP::ToolCallResult result) {
            if (!weak_self)
                return;
            auto active = weak_self->m_active_runs.get(run_id);
            if (!active.has_value())
                return;
            auto& active_run = *active.value();
            if (active_run.finished || active_run.step_index != idx)
                return;
            if (result.is_error) {
                weak_self->fail_run(run_id, result.text.is_empty() ? "call_page_tool failed"_string : result.text);
                return;
            }
            auto parsed = JsonValue::from_string(result.text);
            if (parsed.is_error())
                weak_self->complete_current_step(run_id, idx, JsonValue { result.text });
            else
                weak_self->complete_current_step(run_id, idx, parsed.release_value()); }, run.record.mcp_history_authority);
        return;
    }

    case FlowStep::Action::CaptureTabArtifact: {
        auto kind = step.kind.value_or("markdown"_string);
        if (uses_tainted_var(kind, run.tainted_runtime_vars)) {
            fail_run(run_id, "Refusing to interpolate untrusted variable into capture_tab_artifact kind"_string);
            return;
        }
        if (step.tool_name.has_value() && uses_tainted_var(*step.tool_name, run.tainted_runtime_vars)) {
            fail_run(run_id, "Refusing to interpolate untrusted variable into capture_tab_artifact tool_name"_string);
            return;
        }
        auto resolved_kind = interpolate_flow_variables(kind, run.runtime_vars);
        Optional<String> resolved_label;
        if (step.label.has_value())
            resolved_label = interpolate_flow_variables(*step.label, run.runtime_vars);
        Optional<String> resolved_root;
        if (step.root_selector.has_value())
            resolved_root = interpolate_flow_variables(*step.root_selector, run.runtime_vars);
        Optional<String> resolved_tool;
        if (step.tool_name.has_value())
            resolved_tool = interpolate_flow_variables(*step.tool_name, run.runtime_vars);
        auto resolved_args = step.arguments.has_value()
            ? interpolate_json_object(*step.arguments, run.runtime_vars)
            : JsonObject {};
        auto max_chars = step.max_chars.value_or(resolved_kind == "text"sv ? 200000uz : 40000uz);

        m_application.capture_tab_artifact(run.tab_id, move(resolved_kind), move(resolved_label), move(resolved_root), step.main_content_only, step.include_links, max_chars, move(resolved_tool), move(resolved_args), step.redact_media, [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx](MCP::ToolCallResult result) {
            if (!weak_self)
                return;
            auto active = weak_self->m_active_runs.get(run_id);
            if (!active.has_value())
                return;
            auto& active_run = *active.value();
            if (active_run.finished || active_run.step_index != idx)
                return;
            if (result.is_error || result.text.is_empty()) {
                weak_self->fail_run(run_id, result.text.is_empty() ? "Tab artifact capture failed"_string : result.text);
                return;
            }
            auto parsed = JsonValue::from_string(result.text);
            if (parsed.is_error()) {
                weak_self->complete_current_step(run_id, idx, JsonValue { result.text });
            } else {
                auto val = parsed.release_value();
                if (val.is_object()) {
                    if (auto art_id = val.as_object().get_string("artifact_id"sv); art_id.has_value() && !art_id->is_empty())
                        active_run.last_artifact_id = *art_id;
                }
                weak_self->complete_current_step(run_id, idx, move(val));
            }
        });
        return;
    }

    case FlowStep::Action::OpenArtifactPreview: {
        Optional<String> resolved_artifact_id;
        if (step.artifact_id.has_value()) {
            if (uses_tainted_var(*step.artifact_id, run.tainted_runtime_vars)) {
                fail_run(run_id, "Refusing to interpolate untrusted page-extracted variable into open_artifact_preview artifact_id"_string);
                return;
            }
            resolved_artifact_id = interpolate_flow_variables(*step.artifact_id, run.runtime_vars);
        } else {
            resolved_artifact_id = run.last_artifact_id;
        }
        if (!resolved_artifact_id.has_value() || resolved_artifact_id->is_empty()) {
            fail_run(run_id, "Step 'open_artifact_preview' requires 'artifact_id' or a prior artifact capture step"_string);
            return;
        }
        m_application.open_artifact_preview(move(*resolved_artifact_id), step.activate, step.wait_for_load, [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx](MCP::ToolCallResult result) {
            if (!weak_self)
                return;
            auto active = weak_self->m_active_runs.get(run_id);
            if (!active.has_value())
                return;
            auto& active_run = *active.value();
            if (active_run.finished || active_run.step_index != idx)
                return;
            if (result.is_error) {
                weak_self->fail_run(run_id, result.text.is_empty() ? "open_artifact_preview failed"_string : result.text);
                return;
            }
            auto parsed = JsonValue::from_string(result.text);
            if (parsed.is_error())
                weak_self->complete_current_step(run_id, idx, JsonValue { result.text });
            else
                weak_self->complete_current_step(run_id, idx, parsed.release_value());
        });
        return;
    }

    case FlowStep::Action::LoginWithCredential: {
        if (!step.credential_id.has_value() || step.credential_id->is_empty()) {
            fail_run(run_id, "Step 'login_with_credential' requires 'credential_id'"_string);
            return;
        }
        if (uses_tainted_var(*step.credential_id, run.tainted_runtime_vars)
            || (step.username_selector.has_value() && uses_tainted_var(*step.username_selector, run.tainted_runtime_vars))
            || (step.password_selector.has_value() && uses_tainted_var(*step.password_selector, run.tainted_runtime_vars))
            || (step.totp_selector.has_value() && uses_tainted_var(*step.totp_selector, run.tainted_runtime_vars))
            || (step.submit_selector.has_value() && uses_tainted_var(*step.submit_selector, run.tainted_runtime_vars))) {
            fail_run(run_id, "Refusing to interpolate untrusted page-extracted variable into login_with_credential"_string);
            return;
        }
        auto resolved_cred_id = interpolate_flow_variables(*step.credential_id, run.runtime_vars);
        auto interp_opt = [&](Optional<String> const& s) -> Optional<String> {
            if (!s.has_value())
                return {};
            return interpolate_flow_variables(*s, run.runtime_vars);
        };
        m_application.login_with_credential_tool(
            run.tab_id,
            move(resolved_cred_id),
            {},
            interp_opt(step.username_selector),
            {},
            interp_opt(step.password_selector),
            {},
            interp_opt(step.totp_selector),
            {},
            interp_opt(step.submit_selector),
            step.wait_for_load,
            [weak_self = make_weak_ptr<FlowRunner>(), run_id, idx](MCP::ToolCallResult result) {
                if (!weak_self)
                    return;
                auto active = weak_self->m_active_runs.get(run_id);
                if (!active.has_value())
                    return;
                auto& active_run = *active.value();
                if (active_run.finished || active_run.step_index != idx)
                    return;
                if (result.is_error) {
                    weak_self->fail_run(run_id, result.text.is_empty() ? "login_with_credential failed"_string : result.text);
                    return;
                }
                auto parsed = JsonValue::from_string(result.text);
                if (parsed.is_error())
                    weak_self->complete_current_step(run_id, idx, JsonValue { result.text });
                else
                    weak_self->complete_current_step(run_id, idx, parsed.release_value());
            });
        return;
    }
    }
}

void FlowRunner::run_mcp_egress_gated_action(String const& run_id, size_t step_index, ViewImplementation const& view, String action_kind, String summary, String details, Function<void()> on_approved)
{
    if (!m_application.mcp_egress_requires_approval(view.url(), view.url())) {
        on_approved();
        return;
    }
    auto expected_origin = view.url().origin().is_opaque() ? String {} : view.url().origin().serialize();
    auto tab_id = view.view_id();
    m_application.request_mcp_user_approval(tab_id, action_kind, move(summary), move(details), [weak_self = make_weak_ptr<FlowRunner>(), run_id, step_index, tab_id, expected_origin = move(expected_origin), action_kind, on_approved = move(on_approved)](bool approved) mutable {
        if (!weak_self)
            return;
        auto active = weak_self->m_active_runs.get(run_id);
        if (!active.has_value())
            return;
        auto& run = *active.value();
        if (run.finished || run.step_index != step_index)
            return;
        if (weak_self->m_application.mcp_paused()) {
            weak_self->fail_run(run_id, "MCP automation is currently paused by the user"_string, "cancelled"sv);
            return;
        }
        if (!approved) {
            weak_self->fail_run(run_id, MUST(String::formatted("Flow step '{}' rejected by egress guard (sensitive non-'agent' tab was read in this session)", action_kind)));
            return;
        }
        if (auto err = weak_self->m_application.check_mcp_mutation_allowed(tab_id, action_kind); err.has_value()) {
            weak_self->fail_run(run_id, *err);
            return;
        }
        auto cur_view = weak_self->m_application.find_automation_view(tab_id, true);
        if (!cur_view.has_value()) {
            weak_self->fail_run(run_id, "Target tab disappeared or permission was revoked"_string);
            return;
        }
        auto cur_origin = cur_view->url().origin().is_opaque() ? String {} : cur_view->url().origin().serialize();
        if (cur_origin != expected_origin) {
            weak_self->fail_run(run_id, MUST(String::formatted("Tab origin changed during '{}' approval prompt (aborting for safety)", action_kind)));
            return;
        }
        weak_self->m_application.approve_mcp_egress_origin(cur_view->url());
        on_approved();
    });
}

void FlowRunner::execute_upload_step_attempt(String const& run_id, size_t step_index, String script, Vector<String> validated_paths, Vector<NonnullRefPtr<MCPUploadFile>> approved_files, u32 timeout_ms)
{
    auto entry = m_active_runs.get(run_id);
    if (!entry.has_value())
        return;
    auto& run = *entry.value();
    if (run.finished || run.step_index != step_index)
        return;

    JsonObject payload;
    payload.set("script"sv, script);
    payload.set("args"sv, JsonArray {});

    m_application.enqueue_automation_webdriver_command(run.tab_id, "execute_script"_string, move(payload), {}, run.require_mcp_permission, [weak_self = make_weak_ptr<FlowRunner>(), run_id, step_index, script = move(script), validated_paths = move(validated_paths), approved_files = move(approved_files), timeout_ms](Web::WebDriver::Response response) mutable {
        if (!weak_self)
            return;
        auto active = weak_self->m_active_runs.get(run_id);
        if (!active.has_value())
            return;
        auto& run = *active.value();
        if (run.finished || run.step_index != step_index)
            return;

        if (response.is_error()) {
            weak_self->fail_run(run_id, MUST(String::formatted("WebDriver error ({}): {}", response.error().error, response.error().message)));
            return;
        }

        auto const& val = response.value();
        if (!val.is_object()) {
            weak_self->fail_run(run_id, "Unexpected script result while resolving upload input"_string);
            return;
        }

        auto const& obj = val.as_object();
        if (obj.get_bool("ok"sv).value_or(false)) {
            Optional<String> element_id;
            if (auto el_val = obj.get("element"sv); el_val.has_value())
                element_id = Application::extract_webdriver_element_id(*el_val);
            if (!element_id.has_value())
                element_id = Application::extract_webdriver_element_id(val);
            if (!element_id.has_value()) {
                weak_self->fail_run(run_id, "Resolved upload element response missing element handle"_string);
                return;
            }

            StringBuilder joined;
            JsonArray paths_array;
            for (auto const& path : validated_paths) {
                if (!joined.is_empty())
                    joined.append('\n');
                joined.append(path);
                paths_array.must_append(path);
            }

            JsonObject send_payload;
            send_payload.set("text"sv, MUST(joined.to_string()));
            Vector<String> args;
            args.append(*element_id);

            auto file_count = validated_paths.size();
            weak_self->m_application.enqueue_automation_webdriver_command(run.tab_id, "element_send_keys"_string, move(send_payload), move(args), run.require_mcp_permission, [weak_self, run_id, step_index, file_count, paths_array = move(paths_array)](Web::WebDriver::Response send_resp) mutable {
                if (!weak_self)
                    return;
                if (send_resp.is_error()) {
                    weak_self->fail_run(run_id, MUST(String::formatted("Upload failed ({}): {}", send_resp.error().error, send_resp.error().message)));
                    return;
                }
                JsonObject output;
                output.set("uploaded"sv, true);
                output.set("file_count"sv, static_cast<u64>(file_count));
                output.set("paths"sv, move(paths_array));
                weak_self->complete_current_step(run_id, step_index, JsonValue { move(output) });
            }, move(approved_files), run.app_service_id, run.app_service_document_id, run.app_service_origin, run.app_service_container, run.app_service_id.has_value() ? Optional<AppServiceAutomationCapability> { AppServiceAutomationCapability::Flows } : Optional<AppServiceAutomationCapability> {});
            return;
        }

        bool retryable = obj.get_bool("retryable"sv).value_or(false);
        auto err_msg = obj.get_string("error"sv).value_or("Upload target check failed"_string);
        auto elapsed_ms = (MonotonicTime::now() - run.step_started_at).to_milliseconds();
        if (!retryable || elapsed_ms >= timeout_ms) {
            weak_self->fail_run(run_id, MUST(String::formatted("Step timed out or failed ({} ms): {}", elapsed_ms, err_msg)));
            return;
        }

        run.step_timer = Core::Timer::create_single_shot(AK::Duration::from_milliseconds(step_poll_interval_ms), [weak_self, run_id, step_index, script = move(script), validated_paths = move(validated_paths), approved_files = move(approved_files), timeout_ms]() mutable {
            if (weak_self)
                weak_self->execute_upload_step_attempt(run_id, step_index, move(script), move(validated_paths), move(approved_files), timeout_ms);
        });
        run.step_timer->start(); }, {}, run.app_service_id, run.app_service_document_id, run.app_service_origin, run.app_service_container, run.app_service_id.has_value() ? Optional<AppServiceAutomationCapability> { AppServiceAutomationCapability::Flows } : Optional<AppServiceAutomationCapability> {});
}

void FlowRunner::execute_locator_step_attempt(String const& run_id, size_t step_index, String script, u32 timeout_ms)
{
    auto entry = m_active_runs.get(run_id);
    if (!entry.has_value())
        return;
    auto& run = *entry.value();
    if (run.finished || run.step_index != step_index)
        return;

    Function<void()> leave_agent_context;
    ScopeGuard restore_agent_context = [&] { if (leave_agent_context) leave_agent_context(); };
    if (run.require_mcp_permission) {
        auto action = run.flow.steps[step_index].action;
        bool mutation = action == FlowStep::Action::Click || action == FlowStep::Action::Fill || action == FlowStep::Action::Eval;
        JsonObject args;
        args.set("tab_id"sv, run.tab_id);
        leave_agent_context = m_application.enter_agent_tool_context(false, mutation ? "eval_js"sv : "get_page_snapshot"sv, args);
        if (auto denial = m_application.authorize_agent_tool(mutation ? "eval_js"sv : "get_page_snapshot"sv, args); denial.has_value()) {
            fail_run(run_id, *denial);
            return;
        }
    }
    JsonObject payload;
    payload.set("script"sv, script);
    payload.set("args"sv, JsonArray {});

    m_application.enqueue_automation_webdriver_command(run.tab_id, "execute_script"_string, move(payload), {}, run.require_mcp_permission, [weak_self = make_weak_ptr<FlowRunner>(), run_id, step_index, script = move(script), timeout_ms](Web::WebDriver::Response response) mutable {
        if (!weak_self)
            return;
        auto active = weak_self->m_active_runs.get(run_id);
        if (!active.has_value())
            return;
        auto& run = *active.value();
        if (run.finished || run.step_index != step_index)
            return;

        if (response.is_error()) {
            weak_self->fail_run(run_id, MUST(String::formatted("WebDriver error ({}): {}", response.error().error, response.error().message)));
            return;
        }

        auto const& val = response.value();
        if (!val.is_object()) {
            weak_self->fail_run(run_id, "Unexpected script result while executing step"_string);
            return;
        }

        auto const& obj = val.as_object();
        if (obj.get_bool("ok"sv).value_or(false)) {
            if (auto text = obj.get_string("text"sv); text.has_value())
                weak_self->complete_current_step(run_id, step_index, JsonValue { *text });
            else
                weak_self->complete_current_step(run_id, step_index);
            return;
        }

        bool retryable = obj.get_bool("retryable"sv).value_or(false);
        auto err_msg = obj.get_string("error"sv).value_or("Locator check failed"_string);
        auto elapsed_ms = (MonotonicTime::now() - run.step_started_at).to_milliseconds();
        if (!retryable || elapsed_ms >= timeout_ms) {
            weak_self->fail_run(run_id, MUST(String::formatted("Step timed out or failed ({} ms): {}", elapsed_ms, err_msg)));
            return;
        }

        run.step_timer = Core::Timer::create_single_shot(AK::Duration::from_milliseconds(step_poll_interval_ms), [weak_self, run_id, step_index, script = move(script), timeout_ms]() mutable {
            if (weak_self)
                weak_self->execute_locator_step_attempt(run_id, step_index, move(script), timeout_ms);
        });
        run.step_timer->start(); }, {}, run.app_service_id, run.app_service_document_id, run.app_service_origin, run.app_service_container, run.app_service_id.has_value() ? Optional<AppServiceAutomationCapability> { AppServiceAutomationCapability::Flows } : Optional<AppServiceAutomationCapability> {});
}

void FlowRunner::poll_assert_url(String const& run_id, size_t step_index, Optional<String> contains, Optional<String> equals, u32 timeout_ms)
{
    auto entry = m_active_runs.get(run_id);
    if (!entry.has_value())
        return;
    auto& run = *entry.value();
    if (run.finished || run.step_index != step_index)
        return;

    if (run.require_mcp_permission) {
        if (m_application.mcp_paused()) {
            fail_run(run_id, "MCP automation is currently paused by the user"_string, "cancelled"sv);
            return;
        }
        if (m_application.is_view_mcp_secret_tainted(run.tab_id)) {
            fail_run(run_id, "Blocked by credential vault quarantine: cannot inspect tainted tab URL until navigation commits to a new document"_string);
            return;
        }
    }

    auto view = m_application.find_automation_view(run.tab_id, run.require_mcp_permission);
    if (!view.has_value()) {
        fail_run(run_id, "Target tab disappeared or permission was revoked"_string);
        return;
    }

    auto current_url = view->url().to_string();
    bool ok = true;
    if (equals.has_value() && current_url != *equals)
        ok = false;
    if (contains.has_value() && !current_url.contains(*contains))
        ok = false;

    if (ok) {
        complete_current_step(run_id, step_index, JsonValue { current_url });
        return;
    }

    auto elapsed_ms = (MonotonicTime::now() - run.step_started_at).to_milliseconds();
    if (elapsed_ms >= timeout_ms) {
        fail_run(run_id, MUST(String::formatted("URL assertion timed out (current URL: {})", current_url)));
        return;
    }

    run.step_timer = Core::Timer::create_single_shot(AK::Duration::from_milliseconds(step_poll_interval_ms), [weak_self = make_weak_ptr<FlowRunner>(), run_id, step_index, contains = move(contains), equals = move(equals), timeout_ms]() mutable {
        if (weak_self)
            weak_self->poll_assert_url(run_id, step_index, move(contains), move(equals), timeout_ms);
    });
    run.step_timer->start();
}

void FlowRunner::complete_current_step(String const& run_id, size_t step_index, JsonValue output, Optional<String> screenshot_path)
{
    auto entry = m_active_runs.get(run_id);
    if (!entry.has_value())
        return;
    auto& run = *entry.value();
    if (run.finished || run.step_index != step_index)
        return;

    auto const& step_def = run.flow.steps[step_index];
    if (step_def.action != FlowStep::Action::Open && run.expected_origin.has_value()) {
        auto view = m_application.find_automation_view(run.tab_id, run.require_mcp_permission);
        bool const waiting_for_open_during_sleep = view.has_value() && step_def.action == FlowStep::Action::Sleep
            && run.pending_open.has_value() && view->traversable().navigation_with_id(run.pending_open->navigation_id);
        if (!view.has_value() || (!waiting_for_open_during_sleep && !flow_url_matches_expected_origin(view->url(), run.expected_origin))) {
            fail_run(run_id, "Flow blocked: tab origin changed while a step was running"_string);
            return;
        }
    }

    if (auto view = m_application.find_automation_view(run.tab_id, run.require_mcp_permission); view.has_value()) {
        bool const navigation_step = step_def.action == FlowStep::Action::Open
            || step_def.action == FlowStep::Action::Reload
            || step_def.action == FlowStep::Action::Back
            || step_def.action == FlowStep::Action::Forward;
        bool const same_document = view->has_traversable() && run.history_step_document.has_value()
            && view->traversable().active_document().id() == *run.history_step_document;
        m_application.observe_flow_history_source(run.record, *view, navigation_step || same_document);
    }
    cleanup_run_timers(run);

    auto& step_res = run.record.steps[step_index];
    step_res.status = "passed"_string;
    step_res.duration_ms = (MonotonicTime::now() - run.step_started_at).to_milliseconds();
    if (output.is_string()) {
        step_res.output = JsonValue { m_application.scrub_mcp_secrets(output.as_string()) };
    } else if (!output.is_null()) {
        auto serialized = output.serialized();
        auto scrubbed = m_application.scrub_mcp_secrets(serialized);
        if (auto reparsed = JsonValue::from_string(scrubbed); !reparsed.is_error())
            step_res.output = reparsed.release_value();
        else
            step_res.output = JsonValue { move(scrubbed) };
    } else {
        step_res.output = move(output);
    }
    step_res.screenshot_path = move(screenshot_path);

    if (step_def.action == FlowStep::Action::Extract
        || ((step_def.action == FlowStep::Action::Eval
                || step_def.action == FlowStep::Action::Screenshot
                || step_def.action == FlowStep::Action::UploadFile
                || step_def.action == FlowStep::Action::WaitForDownload
                || step_def.action == FlowStep::Action::CaptureDownloadArtifact
                || step_def.action == FlowStep::Action::CallPageTool
                || step_def.action == FlowStep::Action::CaptureTabArtifact
                || step_def.action == FlowStep::Action::OpenArtifactPreview
                || step_def.action == FlowStep::Action::LoginWithCredential)
            && step_def.save_as.has_value())) {
        auto key = step_def.save_as.value_or("extracted"_string);
        run.record.outputs.set(key, step_res.output);
        if (step_res.output.is_string()) {
            run.runtime_vars.set(key, step_res.output.as_string());
        } else if (step_res.output.is_number() || step_res.output.is_bool()) {
            run.runtime_vars.set(key, step_res.output.serialized());
        } else if (step_res.output.is_object()) {
            if (step_def.action == FlowStep::Action::WaitForDownload) {
                if (auto dl_id = step_res.output.as_object().get_integer<u64>("download_id"sv); dl_id.has_value())
                    run.runtime_vars.set(key, String::number(*dl_id));
            } else if (step_def.action == FlowStep::Action::CaptureDownloadArtifact || step_def.action == FlowStep::Action::CaptureTabArtifact) {
                if (auto art_id = step_res.output.as_object().get_string("artifact_id"sv); art_id.has_value())
                    run.runtime_vars.set(key, *art_id);
            } else if (step_def.action == FlowStep::Action::OpenArtifactPreview) {
                if (auto preview_url = step_res.output.as_object().get_string("preview_url"sv); preview_url.has_value())
                    run.runtime_vars.set(key, *preview_url);
            }
        }
        if (step_def.action == FlowStep::Action::Extract || step_def.action == FlowStep::Action::Eval || step_def.action == FlowStep::Action::CallPageTool) {
            run.tainted_runtime_vars.set(key);
            // The script guard or native document-bound WebMCP call protects the
            // origin expected at execution time. The tab can navigate before the callback.
            if (run.expected_origin.has_value())
                run.tainted_runtime_var_origins.set(key, *run.expected_origin);
            else
                run.tainted_runtime_var_origins.remove(key);
        }
    }

    run.step_index += 1;
    m_store.upsert_run(redact_flow_run_record(run.record, run.redacted_values.span()), false);

    Core::deferred_invoke([weak_self = make_weak_ptr<FlowRunner>(), run_id] {
        if (weak_self)
            weak_self->run_next_step(run_id);
    });
}

void FlowRunner::fail_run(String const& run_id, String error, StringView terminal_status)
{
    auto taken = m_active_runs.take(run_id);
    if (!taken.has_value())
        return;
    auto& run = *taken.value();
    run.finished = true;
    cleanup_run_timers(run);

    // Failed page-derived responses/errors also belong to a native source.
    // If a callback lost its document binding, deny closed-history reuse rather
    // than assigning its error content to whichever document is alive now.
    if (auto view = m_application.find_automation_view(run.tab_id, run.require_mcp_permission); view.has_value()) {
        bool navigation_step = false;
        if (run.step_index < run.flow.steps.size()) {
            auto action = run.flow.steps[run.step_index].action;
            navigation_step = action == FlowStep::Action::Open || action == FlowStep::Action::Reload
                || action == FlowStep::Action::Back || action == FlowStep::Action::Forward;
        }
        bool const same_document = view->has_traversable() && run.history_step_document.has_value()
            && view->traversable().active_document().id() == *run.history_step_document;
        m_application.observe_flow_history_source(run.record, *view, navigation_step || same_document);
    } else if (run.require_mcp_permission) {
        m_application.invalidate_flow_history_for_view(run.tab_id);
    }
    error = m_application.scrub_mcp_secrets(error);

    if (run.step_index < run.record.steps.size() && run.record.steps[run.step_index].status == "running"sv) {
        run.record.steps[run.step_index].status = String::from_utf8_without_validation(terminal_status.bytes());
        run.record.steps[run.step_index].duration_ms = (MonotonicTime::now() - run.step_started_at).to_milliseconds();
        run.record.steps[run.step_index].error = error;
    }

    auto now_ms = UnixDateTime::now().milliseconds_since_epoch();
    run.record.status = String::from_utf8_without_validation(terminal_status.bytes());
    run.record.finished_at_ms = now_ms;
    run.record.duration_ms = now_ms - run.record.started_at_ms;
    run.record.error = move(error);

    auto final_record = redact_flow_run_record(run.record, run.redacted_values.span());
    m_store.upsert_run(final_record, true);
    if (run.on_complete)
        run.on_complete(final_record);
    maybe_close_run_tab(run);
}

void FlowRunner::finish_run_success(String const& run_id)
{
    auto taken = m_active_runs.take(run_id);
    if (!taken.has_value())
        return;
    auto& run = *taken.value();
    run.finished = true;
    cleanup_run_timers(run);

    auto now_ms = UnixDateTime::now().milliseconds_since_epoch();
    run.record.status = "passed"_string;
    run.record.finished_at_ms = now_ms;
    run.record.duration_ms = now_ms - run.record.started_at_ms;

    auto final_record = redact_flow_run_record(run.record, run.redacted_values.span());
    m_store.upsert_run(final_record, true);
    if (run.on_complete)
        run.on_complete(final_record);
    maybe_close_run_tab(run);
}

void FlowRunner::maybe_close_run_tab(ActiveRun const& run)
{
    if (!run.opened_tab || !run.close_tab_on_finish)
        return;
    Core::deferred_invoke([weak_self = make_weak_ptr<FlowRunner>(), tab_id = run.tab_id, require_mcp = run.require_mcp_permission] {
        if (!weak_self)
            return;
        if (auto view = weak_self->m_application.find_automation_view(tab_id, require_mcp); view.has_value())
            view->force_close();
    });
}

}
