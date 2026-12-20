"""Contrasta el protocolo nativo y sus pruebas fijadas sin ejecutar servicios."""

from functools import lru_cache
import re
import unittest

from knowledge.checks.test_catalog import body, dispatch_names, protocol_methods, visible
from knowledge.checks.test_sources import COMPOSE, NATIVE, PRIVATE, ROOT, SERVICES, VARIANTS, read_git


SERVER = "Libraries/LibMCP/MCPServer.cpp"
APP = "Libraries/LibWebView/Application.cpp"
HUMAN = "Libraries/LibWebView/HumanApprovalSession.cpp"
POLICY = "Libraries/LibWebView/MCPAgentPermissions.cpp"
AUTOMATION = "Tests/LibWebView/TestMCPAutomation.cpp"
PERMISSION_NOTIFICATION = "notifications/private/agent-permissions-changed"
TEMPLATES = "resources/templates/list"
SHARED_METHODS = set((
    "initialize server/discover ping skills/list skills/get resources/list resources/subscribe "
    "resources/unsubscribe resources/read resources/directory/read tools/list tools/call"
).split())


@lru_cache(maxsize=None)
def source(revision, path):
    return read_git(ROOT, "show", f"{revision}:{path}").decode("utf8")


def lines(revision, path, first, last):
    return "\n".join(source(revision, path).splitlines()[first - 1:last])


def function(revision, path, signature):
    return body(source(revision, path), signature)[0]


class Variants(unittest.TestCase):
    def assert_order(self, text, *fragments):
        for fragment in fragments:
            before, separator, after = text.partition(fragment)
            self.assertTrue(separator, f"Falta en la secuencia: {fragment!r}\n{before}")
            text = after

    def test_revision_sources_and_hostinger_package(self):
        for path in (SERVER, APP, HUMAN, POLICY, "Libraries/LibMCP/MCPDelegate.h",
                     "Libraries/LibMCP/MCPServer.h", "Libraries/LibWebView/ViewImplementation.cpp",
                     "UI/Qt/MCPApprovalSurface.cpp"):
            expected = source(PRIVATE, path)
            for revision in (VARIANTS, SERVICES, COMPOSE):
                self.assertEqual(source(revision, path), expected, (revision, path))
        self.assertNotEqual(source(NATIVE, SERVER), source(PRIVATE, SERVER))
        self.assertNotEqual(source(NATIVE, APP), source(PRIVATE, APP))
        self.assert_order(lines(COMPOSE, "docker-compose.yaml", 20, 40),
                          f"revision={SERVICES}", "git sparse-checkout set Tools/Hostinger Tools/PrivateMcpDot",
                          'git checkout -q --detach "$$revision"', "exec bash Tools/Hostinger/boot.sh")
        self.assert_order(lines(SERVICES, "Tools/Hostinger/boot.sh", 11, 24),
                          "hostinger-native-2e336a5-verified.1", "sha256sum -c",
                          'asset browser.tgz "$release/native.tar.gz" ', "prepare.py")
        self.assert_order(lines(SERVICES, "Tools/Hostinger/prepare.py", 52, 60),
                          "archive.extractall(target", "verify.native(target)", "target.rename(native)", "verify.native(native)")

    def test_method_inventory_and_negotiation(self):
        native = protocol_methods(source(NATIVE, SERVER))
        private = protocol_methods(source(PRIVATE, SERVER))
        self.assertEqual(len(native), 12)
        self.assertEqual(set(dict(native)), SHARED_METHODS)
        self.assertEqual(len(private), 14)
        self.assertEqual(set(dict(private)), SHARED_METHODS | {TEMPLATES, PERMISSION_NOTIFICATION})
        self.assertEqual(dict(private)[PERMISSION_NOTIFICATION], 2152)
        self.assertEqual(dict(private)[TEMPLATES], 2267)
        for revision in (NATIVE, PRIVATE):
            rpc = function(revision, SERVER, r"\bvoid\s+handle_json_rpc_request\([^)]*\)")
            self.assert_order(rpc, 'method == "initialize"sv', 'negotiated_version = "2025-03-26"sv',
                              'bytes_as_string_view() >= "2026-07-28"sv', 'negotiated_version = "2026-07-28"sv',
                              'result.set("protocolVersion"sv, negotiated_version)',
                              'Mcp-Session-Id: {}', 'method == "server/discover"sv',
                              'method == "ping"sv', 'send_json_rpc_result(id, JsonObject {})')
            capabilities = function(revision, SERVER, r"\bJsonObject\s+build_server_capabilities\([^)]*\)")
            self.assert_order(capabilities, 'tools_cap.set("listChanged"sv, false)', "if (webmcp_only)",
                              "return capabilities", 'resources_cap.set("subscribe"sv, true)',
                              'skills_ext.set("directoryRead"sv, true)')
            self.assertEqual('"io.ladybird/resource-streams"sv' in capabilities, revision == PRIVATE)
        self.assert_order(lines(PRIVATE, SERVER, 2267, 2281), "JsonArray templates", "if (!m_server",
                          '"ladybird://console/tab/{tab_id}"', '"application/json"sv',
                          'result.set("resourceTemplates"sv, move(templates))')

    def test_private_notification_and_json_rpc_errors(self):
        for revision in (NATIVE, PRIVATE):
            http = function(revision, SERVER, r"\bvoid\s+handle_http_request\([^)]*\)")
            self.assert_order(http, "equals_ignoring_ascii_case", "send_http_text_error(415",
                              "-32700", "Parse error: Invalid JSON", "400);",
                              "-32600", "Expected JSON-RPC object", "400);",
                              'rpc.get_string("jsonrpc"sv)', 'rpc.get_string("method"sv)', "-32600",
                              'if (!rpc.has("id"sv))', '202, "text/plain; charset=utf-8"sv, ""sv',
                              "if (id.is_null())", "-32600", "Request id cannot be null", "400);")
            self.assertEqual(PERMISSION_NOTIFICATION in http, revision == PRIVATE)
        self.assert_order(lines(PRIVATE, SERVER, 2023, 2038), 'if (!rpc.has("id"sv))',
                          f'*method == "{PERMISSION_NOTIFICATION}"sv',
                          'handle_json_rpc_request(JsonValue {}, *method, rpc.get_object("params"sv))',
                          '202, "text/plain; charset=utf-8"sv, ""sv', "if (id.is_null())")
        self.assert_order(lines(PRIVATE, SERVER, 2152, 2165),
                          "if (!m_service_request || !m_trusted_dispatch.is_empty())",
                          "send_json_rpc_error(id, -32601", "return;",
                          "human_approval_permissions_changed()", 'ack.set("invalidated"sv, true)',
                          'if (id.is_null())', '202, "application/json"sv, "{}"sv', "send_json_rpc_result(id, move(ack))")
        self.assertIn("u32 http_status = 200", lines(PRIVATE, SERVER, 3610, 3622))
        self.assertIn('send_json_rpc_error(id, -32601, "Method not found"sv)', lines(NATIVE, SERVER, 2160, 2165))

    def test_roles_and_dispatch_authorization(self):
        self.assert_order(lines(PRIVATE, SERVER, 1696, 1792), 'count_headers(request, "Host"sv) != 1',
                          "send_http_text_error(400", "is_allowed_host(*host)", "send_http_text_error(403",
                          'find_header(request, "Origin"sv)', "send_http_text_error(403",
                          'count_headers(request, "Authorization"sv) > 1', "send_http_text_error(400",
                          '"/mcp/service"sv', '"/mcp/human/approvals/"sv',
                          "m_server->human_approval_token()", "m_server->service_token()", "m_server->auth_token()",
                          "expected_token.is_empty()", "send_http_text_error(401",
                          "!m_service_request || m_human_request", "send_http_text_error(403",
                          "correlation.length() < 43 || correlation.length() > 128", "send_http_text_error(400",
                          "handle_human_approval_http(request)", '"Mcp-Session-Id"sv', "send_http_text_error(404")
        self.assert_order(lines(PRIVATE, SERVER, 1950, 1958), "m_service_request",
                          "m_service_request && request.method() != HTTP::HttpRequest::Method::POST",
                          "send_http_text_error(405")
        dispatch = function(PRIVATE, SERVER, r"\bvoid\s+dispatch_tool_call\([^)]*\)")
        self.assert_order(dispatch, "if (!service && !call_result.is_error",
                          '"close_tab"sv, "migrate_tab_container"sv', "authorize_agent_tool(tool_name, arguments)",
                          "Permissions changed while the operation was in flight", 'result.set("isError"sv',
                          "if (m_server->is_paused())", "bool service_authority = m_service_request && m_trusted_dispatch.is_empty()",
                          "enter_agent_tool_context(service_authority", "ScopeGuard context_guard",
                          "enter_trusted_dispatch_context(m_trusted_dispatch)", "ScopeGuard dispatch_guard",
                          "if (!service_authority)", "authorize_agent_tool(tool_name, arguments)",
                          "unkernel_desktop_control_enabled()", "webmcp_only_mode()")
        self.assert_order(lines(PRIVATE, APP, 7690, 7707), "authorize_agent_tool(tool, arguments)",
                          'context.get_u64("namespace_id"sv)', 'context.get_u64("local_id"sv)',
                          'context.get_string("container"sv)', 'context.get_string("origin"sv)', "Page changed before execution")
        self.assert_order(lines(PRIVATE, POLICY, 13, 81), 'rules->size() > 512',
                          '"read_only"sv, "approval"sv, "full"sv, "blocked"sv',
                          '*path_prefix != "/"sv', '"Full origin authority cannot coexist',
                          'rule.get_string("container_id"sv) != container', 'rule.get_string("origin"sv) != origin',
                          "prefix.bytes().size() < specificity", "result.documents", "result.events")

    def test_resource_subscriptions_and_delivery(self):
        self.assert_order(lines(PRIVATE, SERVER, 32, 37), "MAX_ACTIVE_CONNECTIONS = 64", "MAX_SSE_CLIENTS = 8",
                          "MAX_SUBSCRIBED_RESOURCES = 128", "MAX_RESOURCE_URI_LENGTH = 512")
        self.assert_order(lines(PRIVATE, SERVER, 121, 132), "uri.length() > MAX_RESOURCE_URI_LENGTH",
                          '"ladybird://tabs"sv', '"ladybird://console/tab/"sv',
                          "!is_ascii_digits(tab) || !tab.to_number<u64>().has_value()", "String::formatted")
        self.assert_order(lines(PRIVATE, SERVER, 1772, 1784), 'count_headers(request, "X-Ladybird-Resource-Consumer"sv) != 1',
                          "consumer->length() != 43", "send_http_text_error(400", "is_ascii_alphanumeric")
        self.assert_order(lines(PRIVATE, SERVER, 1959, 1972), '"text/event-stream"sv', "send_http_text_error(406",
                          "resource_stream(m_resource_consumer)", "send_http_text_error(409", "open_sse_stream()")
        self.assert_order(lines(PRIVATE, SERVER, 2313, 2383), "webmcp_only_mode()", "-32003",
                          "normalize_subscribable_resource_uri", "-32602", "resource_stream(m_resource_consumer)", "-32000",
                          "m_delegate.resources_read(*normalized", "owns_resource_stream", "is_paused()", "result.is_error", "-32003",
                          "stream->subscribe_resource(uri)", "-32000", "m_subscribed_resources.set(*normalized)",
                          'method == "resources/unsubscribe"sv', "stream->unsubscribe_resource", "m_subscribed_resources.remove")
        self.assert_order(lines(PRIVATE, SERVER, 3681, 3719), "MAX_SSE_CLIENTS", "send_http_text_error(503",
                          "HTTP/1.1 200 OK", "Content-Type: text/event-stream", "Mcp-Session-Id:", ": connected",
                          "AK::Duration::from_seconds(25)", ": keepalive")
        self.assert_order(lines(NATIVE, SERVER, 3484, 3514), "conn->is_sse_stream()", 'send_sse_event("message"sv',
                          "m_subscribed_resources.contains(uri)", '"notifications/resources/updated"sv')
        self.assertIn("conn->legacy_resource_stream()", lines(PRIVATE, SERVER, 3801, 3819))
        self.assert_order(lines(PRIVATE, SERVER, 3853, 3886), "m_is_shutting_down || m_is_paused",
                          "m_subscribed_resources.contains(uri)", "broadcast_notification", "!connection->is_human_stream()",
                          "connection->observes_resource(uri)", "m_delegate.resources_read(resource",
                          "weak_self->is_paused()", "result.is_error", 'params.set("uri"sv, resource)',
                          '"notifications/resources/updated"sv', "target->observes_resource(resource)", 'send_sse_event("message"sv')
        self.assert_order(lines(PRIVATE, APP, 9501, 9513), "check_mcp_read_allowed", "mcp_agent_permission",
                          ".events", "if (events_allowed)", "notify_resource_updated")

    def test_session_close_and_revocation(self):
        for revision, first, last in ((NATIVE, 1869, 1876), (PRIVATE, 1981, 1986)):
            self.assert_order(lines(revision, SERVER, first, last), "close_all_sse_streams()", "m_subscribed_resources.clear()",
                              "on_mcp_session_closed()", "m_session_id = generate_random_uuid()", "send_raw_http_response(200")
        scoped = lines(PRIVATE, SERVER, 1974, 1980)
        self.assert_order(scoped, "if (!m_resource_consumer.is_empty())", "resource_stream(m_resource_consumer)",
                          "stream->close_later()", "send_raw_http_response(200", "return;")
        self.assertNotIn("m_session_id", scoped)
        self.assert_order(lines(PRIVATE, APP, 8455, 8464), "m_flow_history_generation = {}",
                          "cancel_all_mcp_approvals()", 'cancel_mcp_runs("MCP session closed"sv)',
                          "clear_mcp_network_intercept_rules()", "destroy_all_ephemeral_containers()", "m_mcp_tab_artifacts.clear()")
        self.assertIn("m_human_approval_session->close_all()", lines(PRIVATE, APP, 6229, 6251))
        self.assert_order(lines(PRIVATE, APP, 6923, 6933), "human_approval_permissions_changed()",
                          "m_human_approval_session->revalidate()", "human_approval_stream_closed(StringView stream)",
                          "m_human_approval_session->stream_closed(stream)")
        self.assert_order(lines(PRIVATE, HUMAN, 460, 489), "lease->stream == stream", 'finish(id, "channel-closed"sv, true)',
                          "if (lease->bound)", "lease->current()", "resolve_scope(query)", "same_scope", 'finish(id, "revoked"sv, true)')

    def test_human_http_and_native_input(self):
        http = function(PRIVATE, SERVER, r"\bvoid\s+handle_human_approval_http\([^)]*\)")
        paths = re.findall(r'request.resource\(\) == "/mcp/human/approvals/(\w+)"sv', http)
        self.assertEqual(paths, ["events", "arm", "frame", "click", "present", "input", "close"])
        self.assert_order(http, "request.body().size() > 16384", "send_http_text_error(400",
                          "HTTP::HttpRequest::Method::GET", "send_http_text_error(405", '"Last-Event-ID"sv',
                          "send_http_text_error(409", 'channel.set("state"sv, "channel"sv)',
                          'action != "close"sv', "send_http_text_error(403", 'action == "frame"sv',
                          '"X-Ladybird-Human-Lease"sv', '"X-Ladybird-Human-Cap"sv', "send_http_text_error(400",
                          "HTTP::HttpRequest::Method::POST", "send_http_text_error(415", "has_human_approval_stream",
                          "send_http_text_error(409", "human_approval_request(action", "reply.status >= 300", "send_http_text_error(500",
                          "X-Ladybird-Frame-Serial", "X-Ladybird-Surface-Generation", "X-Ladybird-Frame-Cap", "X-Ladybird-Dialog-Rect", '"image/png"sv')
        self.assert_order(lines(PRIVATE, SERVER, 1542, 1546), 'event.set("seq"sv, ++m_human_sequence)', 'send_sse_event("approval"sv')
        self.assert_order(lines(PRIVATE, SERVER, 3821, 3831), "token.bytes().size() != 64",
                          "token == m_auth_token || token == m_service_token", "is_ascii_hex_digit")
        self.assert_order(lines(PRIVATE, HUMAN, 71, 305), "lease.expired", 'args.get_string("actor"sv)',
                          'args.get_string("lease_cap"sv)', 'args.get_string("stream_id"sv)',
                          'lease->frame_consumed', '"frame_cap"sv', '"surface_generation"sv', '"frame_serial"sv',
                          "failure(409", "lease->frame_consumed = true", 'command.set("binding"sv, lease->binding)',
                          "AK::Duration::from_seconds(5)", "failure(504",
                          '"input_not_dispatched"sv', "> consumed_serial",
                          'output.set("input_dispatched"sv, true)', 'output.set("operation_success_not_asserted"sv, true)')

    def test_tool_surface_and_changed_results(self):
        native = source(NATIVE, SERVER)
        private = source(PRIVATE, SERVER)
        self.assertEqual(visible(private), visible(native))
        self.assertEqual(dispatch_names(private), dispatch_names(native))
        general, _, _, modes = visible(private)
        self.assertEqual((len(general), len(modes[True, False]), len(modes[True, True])), (71, 4, 8))
        self.assert_order(lines(PRIVATE, APP, 7053, 7074), 'result.set("mcp_access_mode"sv',
                          'result.set("agent_permission_mode"sv', 'result.set("permissions_provisional"sv, pending_target.has_value())',
                          "!pending_target.has_value() && !view.is_loading() && !m_mcp_paused", 'result.set("eval_js_allowed"sv')
        self.assert_order(lines(PRIVATE, APP, 16387, 16439), "download_status_is_terminal(dl->status)",
                          "!mcp_download_matches_filters(*dl", "Download does not match the requested filters",
                          '"already_finished"sv, true', "else if (since_ms.has_value())",
                          "!mcp_download_matches_filters(dl", "latest_match", "Timed out waiting for download")
        self.assertNotIn("mcp_download_matches_filters", lines(NATIVE, APP, 15513, 15521))
        self.assert_order(lines(PRIVATE, APP, 14398, 14436), "if (array.size() >= limit)", "authorize_flow_record(run)", "array.must_append",
                          "get_flow_run", "authorize_flow_record(*run)", "serialize_flow_run(*run)")

    def test_original_regressions_and_documented_evidence(self):
        cases = (
            (NATIVE, AUTOMATION, 1443, 1496, "mcp_auth_and_origin_guards", ("401", "403")),
            (NATIVE, AUTOMATION, 1498, 1543, "mcp_initialize_and_tools_list_schemas",
             ("init_http.status_code, 200", "!init_http.session_id.is_empty()", '"subscribe"sv), true', "tools->size(), 71u")),
            (PRIVATE, AUTOMATION, 3233, 3325, "mcp_sse_notifications_and_resource_subscriptions",
             ("406", "listed_resources->size(), 3u", "templates->size(), 1u", 'EXPECT(r.has("error"sv))')),
            (PRIVATE, AUTOMATION, 4949, 5055, "mcp_owned_resource_streams_preserve_legacy_and_other_consumers",
             ("a_data.length(), a_before", "legacy_data.length(), legacy_before", "resource_read_allowed = paused",
              "mock_webmcp_only = true", "b->close()", "b_data.length(), b_before")),
            (PRIVATE, AUTOMATION, 4859, 4887, "mcp_private_human_role_rejects_both_agent_credentials_and_agent_metadata",
             ("status_code, 401", "status_code, 403", "private_human_calls, 0u")),
            (PRIVATE, AUTOMATION, 4888, 4912, "mcp_correlated_private_bridge_dispatch_keeps_agent_authority_and_public_schema",
             ("response.status_code, 200", "!delegate.last_native_context_service", '!name.contains("human_approval"sv)')),
            (PRIVATE, AUTOMATION, 4913, 4947, "mcp_private_policy_notification_has_explicit_ack_and_service_authority",
             ("ack.status_code, 200", '"invalidated"sv', "no_id_ack.status_code, 202", 'no_id_ack.body, "{}"sv',
              "null_id).status_code, 400", "-32601", "private_permission_invalidations, 2u")),
            (PRIVATE, "Tests/LibWebView/TestHumanApprovalSession.cpp", 317, 345,
             "human_broker_private_caps_and_frame_replay_gate_exactly_one_input",
             ("status, 404u", "status, 409u", "status, 200u", "fixture.clicks, 1u")),
            (PRIVATE, "Tests/LibWebView/TestHumanApprovalSession.cpp", 449, 467,
             "human_broker_channel_loss_revokes_and_native_resolution_does_not_cancel_approval",
             ("fixture.cancels, 0u", "fixture.cancels, 1u", "status, 404u")),
            (PRIVATE, "Tests/LibWebView/TestMCPApprovalBinding.cpp", 434, 474,
             "native_pending_rechecks_administration_policy_before_positive_callback", ("completions, 1u", "EXPECT(!approved)")),
            (PRIVATE, "Tests/UI/Qt/TestMCPApprovalSurface.cpp", 236, 261,
             "native_dialog_stale_binding_generation_frame_and_lease_have_zero_input",
             ("frame.serial + 1", "!prompt.surface.cached_frame().valid", "prompt.completions, 0u")),
            (PRIVATE, AUTOMATION, 4815, 4858, "mcp_tab_permission_metadata_is_transmitted_without_inventing_write_grants",
             ('"mcp_access_mode"sv), "full"sv', '"agent_permission_mode"sv), "read_only"sv', '"eval_js_allowed"sv), false')),
            (PRIVATE, "Tests/LibWebView/TestMCPNativeQAFixes.cpp", 229, 255, "mcp_download_terminal_id_obeys_filename_and_since_filters",
             ("!correct.is_error", '"already_finished"sv), true', "different-name", "created_ms + 1", "!historic.is_error")),
            (PRIVATE, "Tests/LibWebView/TestFlowHistoryAuthorization.cpp", 439, 478,
             "flow_history_native_final_mcp_callback_rechecks_source_revocation",
             ("observer.revoked", "result->is_error", '!result->text.contains("SOURCE_A_MARKER"sv)')),
        )
        doc = (ROOT / "knowledge/architecture/variantes.md").read_text(encoding="utf8")
        for revision, path, first, last, name, expectations in cases:
            with self.subTest(case=name):
                case = lines(revision, path, first, last)
                self.assertTrue(case.startswith(f"TEST_CASE({name})"))
                self.assertIn(name, doc)
                self.assertIn(f"/{revision}/{path}#L", doc)
                for expectation in expectations:
                    self.assertIn(expectation, case)
