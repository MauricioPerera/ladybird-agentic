/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#pragma once

#include <AK/Error.h>
#include <AK/Function.h>
#include <AK/HashMap.h>
#include <AK/HashTable.h>
#include <AK/Optional.h>
#include <AK/RefPtr.h>
#include <AK/Span.h>
#include <AK/String.h>
#include <AK/StringView.h>
#include <AK/Time.h>
#include <AK/Utf16String.h>
#include <AK/Weakable.h>
#include <AK/kmalloc.h>
#include <LibCore/Timer.h>
#include <LibWebCommon/HTML/CrossProcessId.h>
#include <LibWebView/Automation/FlowStore.h>
#include <LibWebView/Automation/FlowTypes.h>
#include <LibWebView/Forward.h>
#include <LibWebView/Utilities.h>

namespace WebView {

struct WEBVIEW_API FlowRunRequest {
    Optional<String> flow_id;
    Optional<FlowDefinition> inline_flow;
    Optional<u64> tab_id;
    HashMap<String, String> variables;
    HashTable<String> tainted_variables;
    Vector<String> redacted_values;
    Optional<String> tainted_variables_origin {};
    Optional<Vector<String>> allowed_origins;
    Optional<String> app_service_id;
    bool allow_eval { true };
    bool require_mcp_permission { false };
    bool bind_downloads_to_tab_container { false };
    bool open_new_tab { true };
    bool close_tab_on_finish { false };
};

class WEBVIEW_API FlowRunner final : public Weakable<FlowRunner> {
    AK_MAKE_NONCOPYABLE(FlowRunner);

public:
    AK_ALLOC_WITH_KMALLOC;

    FlowRunner(Application&, FlowStore&);
    ~FlowRunner();

    ErrorOr<String> start_run(FlowRunRequest request, Function<void(FlowRunRecord const&)> on_complete = nullptr);
    bool cancel_run(StringView run_id);
    void cancel_mcp_runs(StringView reason = "Paused"sv);
    void cancel_all_runs(StringView reason = "Cancelled"sv);
    void did_revoke_mcp_access_for_view(u64 view_id);
    void did_close_view(u64 view_id);

private:
    struct PendingOpen {
        Utf16String navigation_id;
        MonotonicTime deadline;
    };

    struct ActiveRun {
        AK_ALLOC_WITH_KMALLOC;

        String run_id;
        FlowDefinition flow;
        HashMap<String, String> runtime_vars;
        HashTable<String> tainted_runtime_vars;
        HashMap<String, String> tainted_runtime_var_origins;
        Vector<String> redacted_values;
        FlowRunRecord record;
        u64 tab_id { 0 };
        Optional<String> expected_origin;
        Optional<PendingOpen> pending_open;
        Optional<Web::HTML::CrossProcessId> history_step_document;
        Optional<Vector<String>> allowed_origins;
        Optional<String> download_container_scope;
        Optional<String> app_service_id;
        Optional<Web::HTML::CrossProcessId> app_service_document_id;
        Optional<String> app_service_origin;
        Optional<String> app_service_container;
        bool allow_eval { true };
        bool require_mcp_permission { false };
        bool opened_tab { false };
        bool close_tab_on_finish { false };
        size_t step_index { 0 };
        MonotonicTime step_started_at;
        i64 run_started_epoch_ms { 0 };
        RefPtr<Core::Timer> step_timer;
        Optional<u64> nav_wait_id;
        Optional<u64> download_wait_id;
        Optional<u64> last_download_id;
        Optional<String> last_artifact_id;
        Function<void(FlowRunRecord const&)> on_complete;
        bool finished { false };
    };

    void run_next_step(String const& run_id);
    void run_mcp_egress_gated_action(String const& run_id, size_t step_index, ViewImplementation const& view, String action_kind, String summary, String details, Function<void()> on_approved);
    void execute_locator_step_attempt(String const& run_id, size_t step_index, String script, u32 timeout_ms);
    void execute_upload_step_attempt(String const& run_id, size_t step_index, String script, Vector<String> validated_paths, Vector<NonnullRefPtr<MCPUploadFile>> approved_files, u32 timeout_ms);
    void poll_assert_url(String const& run_id, size_t step_index, Optional<String> contains, Optional<String> equals, u32 timeout_ms);
    void complete_current_step(String const& run_id, size_t step_index, JsonValue output = {}, Optional<String> screenshot_path = {});
    void fail_run(String const& run_id, String error, StringView terminal_status = "failed"sv);
    void finish_run_success(String const& run_id);
    void maybe_close_run_tab(ActiveRun const&);
    void cleanup_run_timers(ActiveRun&);

    Application& m_application;
    FlowStore& m_store;
    HashMap<String, NonnullOwnPtr<ActiveRun>> m_active_runs;
};

WEBVIEW_API FlowRunRecord redact_flow_run_record(FlowRunRecord, ReadonlySpan<String> redacted_values);

}
