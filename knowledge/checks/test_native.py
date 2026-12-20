"""Verify the native architecture against the pinned Ladybird revision offline."""
from functools import cache
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[2]
REV = "833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc"
BLOB = f"https://github.com/MauricioPerera/ladybird-agentic/blob/{REV}/"
APP = "Libraries/LibWebView/Application.cpp"
MCP = "Libraries/LibMCP/MCPServer.cpp"
WEBMCP_TEST = "Tests/LibWebView/test-webmcp-approval.mjs"
FLOW_STORE = "Libraries/LibWebView/Automation/FlowStore.cpp"
APP_MODE = "Libraries/LibWebView/AppMode/"
LOCAL_ACTIONS = "Tools/LocalActions/"


@cache
def pinned(path):
    return subprocess.check_output(
        ["git", "-c", "protocol.allow=never", "show", f"{REV}:{path}"],
        cwd=ROOT,
        env={**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_NO_REPLACE_OBJECTS": "1"},
        timeout=10,
    ).decode("utf-8")


class NativeArchitecture(unittest.TestCase):
    def section(self, name, title):
        document = (ROOT / "knowledge" / "architecture" / f"{name}.md").read_text(encoding="utf-8")
        sections = re.split(r"(?m)^## (.+)\n", document)
        headings = sections[1::2]
        self.assertEqual(headings.count(title), 1, f"{name}.md: {title}")
        return sections[2 * headings.index(title) + 2]

    def claim(self, section, sentence):
        matches = [paragraph for paragraph in section.split("\n\n") if sentence in paragraph]
        self.assertEqual(len(matches), 1, sentence)
        return matches[0]

    def evidence(self, paragraph, path, first, last, *ordered_fragments):
        lines = pinned(path).splitlines()
        self.assertTrue(1 <= first <= last <= len(lines), (path, first, last))
        anchor = f"#L{first}" if first == last else f"#L{first}-L{last}"
        url = f"{BLOB}{path}{anchor}"
        self.assertIn(f"]({url})", paragraph)
        cited = "\n".join(lines[first - 1:last])
        cursor = 0
        for fragment in ordered_fragments:
            position = cited.find(fragment, cursor)
            self.assertNotEqual(position, -1, f"{url}: {fragment}")
            cursor = position + len(fragment)

    def test_login_reports_submission_navigation_and_quarantine(self):
        section = self.section("navegador", "Resultado al usar una credencial")
        paragraph = self.claim(section, "La espera de navegación está activa por defecto.")
        self.claim(section, "Si vence el plazo de cuatro segundos, la llamada puede terminar con éxito MCP y `navigated: false`.")
        self.claim(section, "Confirmá el inicio de sesión con una señal propia del sitio")
        self.evidence(paragraph, APP, 17181, 17221,
                      "sRes.el.click();", "return { submitted: true",
                      'out.set("navigated"sv, navigated);',
                      'out.set("quarantined"sv, is_view_mcp_secret_tainted(tab_id));',
                      "return mcp_ok_json")
        self.evidence(paragraph, MCP, 3077, 3082,
                      'get_bool("wait_for_navigation"sv).value_or(true)')
        self.evidence(paragraph, APP, 17230, 17256,
                      "on_complete(build_login_result(true));",
                      "on_complete(build_login_result(false));", "listener.on_load_finish",
                      "AK::Duration::from_seconds(4)", 'mcp_error_result("Navigation timeout"sv)')
        catalog = self.section("catalogo", "Credenciales")
        self.claim(catalog, "Intenta enviar el acceso con la credencial vinculada y devuelve `submitted`, `navigated` y `quarantined`. La autenticación se confirma con una señal del sitio.")

    def test_sse_requires_accept_and_enforces_transport_connection_limits(self):
        section = self.section("navegador", "Desde el arranque hasta la página")
        accept = self.claim(section, "`GET /mcp` requiere que `Accept` incluya `text/event-stream` para abrir un flujo SSE nativo. Si falta el encabezado o el tipo requerido, responde HTTP 406.")
        self.evidence(accept, MCP, 1858, 1866,
                      "Method::GET", 'find_header(request, "Accept"sv)',
                      'accept->contains("text/event-stream"sv, CaseSensitivity::CaseInsensitive)',
                      "if (!accepts_sse)", "send_http_text_error(406", "return;", "open_sse_stream();")
        capacity = self.claim(section, "El servidor admite hasta 64 conexiones activas en total, incluidos hasta 8 flujos SSE activos.")
        self.claim(section, "Al alcanzar 64 conexiones activas, una conexión adicional recibe HTTP 503 y se cierra.")
        self.claim(section, "Al alcanzar 8 flujos SSE activos, una petición para abrir otro flujo recibe HTTP 503.")
        self.evidence(capacity, MCP, 32, 35, "MAX_ACTIVE_CONNECTIONS = 64", "MAX_SSE_CLIENTS = 8")
        self.evidence(capacity, MCP, 3461, 3471,
                      "m_connections.size() >= MAX_ACTIVE_CONNECTIONS", "HTTP/1.1 503 Service Unavailable",
                      "Too many MCP connections", "client->close()", "m_connections.set(move(connection))")
        self.evidence(capacity, MCP, 3371, 3384,
                      "sse_client_count() >= MAX_SSE_CLIENTS", 'send_http_text_error(503, "Too many active MCP SSE streams"sv)',
                      "return;", "m_is_sse_stream = true")
        self.evidence(capacity, MCP, 3527, 3535,
                      "for (auto const& conn : m_connections)", "if (conn->is_sse_stream())", "++count")

    def test_initialize_negotiates_version_and_reuses_the_server_session_id(self):
        section = self.section("navegador", "Inicio de sesión MCP")
        session = self.claim(section, "El servidor escucha en `127.0.0.1` y crea un UUID de sesión al arrancar.")
        self.claim(section, "Si incluyen `Mcp-Session-Id`, el servidor recorta los espacios y devuelve HTTP 404 si el valor resulta vacío o difiere del UUID activo.")
        self.claim(section, "`initialize` y la conexión SSE devuelven ese mismo UUID en el encabezado `Mcp-Session-Id`.")
        self.evidence(session, MCP, 3422, 3435, "IPv4Address { 127, 0, 0, 1 }", "server->listen",
                      "move(auth_token), generate_random_uuid()", "m_session_id(move(session_id))")
        self.evidence(session, APP, 6032, 6043, "m_browser_options.mcp_token.has_value()",
                      "!m_browser_options.mcp_token->is_empty()", "token = *m_browser_options.mcp_token",
                      "Array<u8, 32> random_bytes", "encode_hex(random_bytes)",
                      "MCP::MCPServer::create(*this, requested_port, token)")
        self.evidence(session, MCP, 1671, 1695, 'find_header(request, "Authorization"sv)',
                      'send_http_text_error(401, "Unauthorized: Missing Bearer token"',
                      'bearer_prefix = "Bearer "sv', "m_server->auth_token().bytes()",
                      'find_header(request, "Mcp-Session-Id"sv); session_header.has_value()',
                      "session_header->trim_whitespace()", "m_server->session_id().bytes()",
                      'send_http_text_error(404, "Invalid or expired Mcp-Session-Id"')
        for first, last in ((1957, 1959), (3381, 3390)):
            self.evidence(session, MCP, first, last, r'"Mcp-Session-Id: {}\r\n", m_server->session_id()')
        version = self.claim(section, "`initialize` usa `2025-03-26` por defecto.")
        self.claim(section, "Si `params.protocolVersion` es una cadena cuyos bytes son lexicográficamente mayores o iguales que los de `2026-07-28`, selecciona `2026-07-28`.")
        self.claim(section, "Devuelve la versión elegida en `result.protocolVersion` y las capacidades en `result.capabilities`.")
        self.claim(section, "En modo solo WebMCP anuncia únicamente `tools` con `listChanged: false`.")
        self.evidence(version, MCP, 1933, 1948, 'method == "initialize"sv',
                      'StringView negotiated_version = "2025-03-26"sv',
                      'params->get_string("protocolVersion"sv); requested_version.has_value()',
                      'requested_version->bytes_as_string_view() >= "2026-07-28"sv',
                      'negotiated_version = "2026-07-28"sv',
                      'result.set("protocolVersion"sv, negotiated_version)',
                      'result.set("capabilities"sv, build_server_capabilities(webmcp_only))')
        self.evidence(version, MCP, 1410, 1433, 'tools_cap.set("listChanged"sv, false)',
                      'capabilities.set("tools"sv', "if (webmcp_only)", "return capabilities;",
                      'resources_cap.set("subscribe"sv, true)', 'capabilities.set("logging"sv',
                      'skills_ext.set("directoryRead"sv, true)')

    def test_http_request_buffer_parser_and_rpc_statuses(self):
        section = self.section("navegador", "Desde el arranque hasta la página")
        raw = self.claim(section, "La conexión acumula hasta 4 MiB de bytes HTTP, con línea de petición, encabezados y cuerpo incluidos.")
        self.claim(section, "Si la próxima lectura excede ese total, devuelve HTTP 413 antes de analizar la petición.")
        self.claim(section, "El analizador aplica además 65.536 bytes por elemento de la línea de petición o por nombre o valor individual de encabezado, y 4 MiB para el cuerpo o su `Content-Length` declarado.")
        self.claim(section, "La lectura de una petición sin terminar tiene un plazo de 30 segundos y, al vencer, devuelve HTTP 408.")
        self.evidence(raw, MCP, 30, 35, "MAX_REQUEST_BYTES = 4 * 1024 * 1024")
        self.evidence(raw, MCP, 1587, 1626,
                      "m_remaining_request.length() + data.size() > MAX_REQUEST_BYTES",
                      'send_http_text_error(413, "Request exceeded maximum allowed size"',
                      "m_remaining_request.try_append", "HttpRequest::from_raw_request",
                      "ParseError::RequestTooLarge", 'send_http_text_error(413, "Request body or header too large')
        parser = "Libraries/LibHTTP/HttpRequest.cpp"
        self.evidence(raw, parser, 90, 104,
                      "MAX_HEADER_ELEMENT_BYTES = 65536", "MAX_BODY_BYTES = 4 * 1024 * 1024",
                      "state != State::InBody && buffer.size() > MAX_HEADER_ELEMENT_BYTES",
                      "return ParseError::RequestTooLarge;")
        self.evidence(raw, parser, 145, 165, 'equals_ignoring_ascii_case("Content-Length"sv)',
                      "*content_length > MAX_BODY_BYTES", "remaining.size() > MAX_BODY_BYTES",
                      "remaining.size() < *content_length", "ParseError::RequestIncomplete")
        self.evidence(raw, MCP, 1544, 1553, "Core::Timer::create_single_shot(AK::Duration::from_seconds(30)",
                      "weak_self->m_request_handled", 'send_http_text_error(408, "Request Timeout"')
        auth = self.claim(section, "El servidor exige un único `Host` (HTTP 400 si falta o se repite).")
        self.evidence(auth, MCP, 157, 184, "host.trim_whitespace()", "*port < 1 || *port > 65535",
                      'inner == "::1"sv', "*port < 1 || *port > 65535", 'equals_ignoring_ascii_case("localhost"sv)', '"127.0.0.1"sv')
        self.evidence(auth, MCP, 1655, 1697, 'count_headers(request, "Host"sv) != 1', "send_http_text_error(400",
                      "!is_allowed_host", "send_http_text_error(403", 'find_header(request, "Origin"sv)', "send_http_text_error(403",
                      'count_headers(request, "Authorization"sv) > 1', "send_http_text_error(400", "send_http_text_error(401",
                      "send_http_text_error(401", "send_http_text_error(404")
        self.claim(section, 'Si el JSON no es un objeto, `jsonrpc` falta o difiere de `"2.0"`, o `method` falta o no es una cadena, devuelve HTTP 400 con `-32600`. Esta comprobación precede a la de `id`.')
        rpc = self.claim(section, "`POST /mcp` exige el tipo `application/json` y devuelve HTTP 415 para un tipo ausente o diferente.")
        self.claim(section, "Si el JSON es inválido, devuelve HTTP 400 con error JSON-RPC `-32700`.")
        self.claim(section, "Si el JSON-RPC es válido y se omite `id`, devuelve HTTP 202 sin despachar una llamada.")
        self.claim(section, "Un `id` explícitamente nulo se rechaza con HTTP 400 y JSON-RPC `-32600`.")
        self.evidence(rpc, MCP, 1883, 1924,
                      'find_header(request, "Content-Type"sv)',
                      'trim_whitespace().equals_ignoring_ascii_case("application/json"sv)',
                      "send_http_text_error(415", 'send_json_rpc_error(JsonValue {}, -32700, "Parse error: Invalid JSON"sv, 400)',
                      "if (!maybe_json.value().is_object())",
                      'send_json_rpc_error(JsonValue {}, -32600, "Invalid Request: Expected JSON-RPC object"sv, 400)',
                      'rpc.get_string("jsonrpc"sv)', 'rpc.get_string("method"sv)',
                      '!jsonrpc.has_value() || *jsonrpc != "2.0"sv || !method.has_value()',
                      'send_json_rpc_error(id, -32600, "Invalid Request: Expected jsonrpc', 'and method"sv, 400)',
                      'if (!rpc.has("id"sv))', "send_raw_http_response(202", "if (id.is_null())",
                      'send_json_rpc_error(id, -32600, "Invalid Request: Request id cannot be null"sv, 400)',
                      "handle_json_rpc_request")

    def test_catalog_reconciles_readme_inventory_with_native_schemas_and_methods(self):
        catalog = (ROOT / "knowledge" / "architecture" / "catalogo.md").read_text(encoding="utf-8")
        readme_path = "Libraries/LibMCP/README.md"
        paragraph = self.claim(catalog, "El README de LibMCP de esta misma revisión conserva un inventario de 65 herramientas y enumera nueve métodos de protocolo y descubrimiento.")
        self.claim(catalog, "Los 12 métodos JSON-RPC del servidor corresponden a los nueve enumerados más `initialize`, `tools/list` y `tools/call`.")
        self.evidence(paragraph, readme_path, 41, 55,
                      "(`65` Tools + `9` Protocol Methods + SSE)", "Protocol & Discovery JSON-RPC Methods (9)")
        self.evidence(paragraph, MCP, 876, 919, '"capture_network_response"sv')
        self.evidence(paragraph, MCP, 1197, 1264, '"open_artifact_preview"sv', '"list_downloads"sv',
                      '"wait_for_download"sv', '"capture_download_artifact"sv', '"manage_download"sv')
        self.evidence(paragraph, MCP, 1933, 2165, 'method == "initialize"sv',
                      'method == "tools/list"sv', 'method == "tools/call"sv')
        readme = pinned(readme_path).splitlines()
        source = pinned(MCP).splitlines()
        general = set(re.findall(r'make_tool_schema\(\s*"(\w+)"sv', "\n".join(source[459:1393])))
        legacy = general.intersection(re.findall(r"`(\w+)`", "\n".join(readme[46:55])))
        missing = {
            "capture_network_response", "open_artifact_preview", "list_downloads",
            "wait_for_download", "capture_download_artifact", "manage_download",
        }
        self.assertEqual(len(general), 71)
        self.assertEqual(len(legacy), 65)
        self.assertEqual(general - legacy, missing)
        self.assertLessEqual(missing, set(re.findall(r"`(\w+)`", paragraph)))
        methods = set(re.findall(r'\bmethod == "([^"]+)"sv', "\n".join(source[1932:2165])))
        readme_methods = methods.intersection(re.findall(r"`([^`]+)`", readme[43]))
        self.assertEqual(len(readme_methods), 9)
        self.assertEqual(len(methods), 12)
        self.assertEqual(methods - readme_methods, {"initialize", "tools/list", "tools/call"})

    def test_artifact_http_publication_caps_body_and_lineage_independently(self):
        section = self.section("artefactos", "Recorrido de un archivo")
        guards = self.claim(section, "`/mcp/artifacts` solo acepta POST y `/mcp/artifacts/ID` solo GET.")
        self.claim(section, "En ambas rutas otro método produce HTTP 405. Si MCP está en pausa o en modo `webmcp-only`, el servidor devuelve HTTP 403. Después rechaza con HTTP 400 una URL con componente de consulta.")
        self.claim(section, "En GET también rechaza con HTTP 400 un ID de formato inválido.")
        for first, last, method in [(1697, 1713, "POST"), (1799, 1821, "GET")]:
            tail = [] if method == "POST" else ["!is_valid_artifact_id", "send_http_text_error(400", "read_tab_artifact"]
            self.evidence(guards, MCP, first, last, "request.method() != HTTP::HttpRequest::Method::" + method,
                          "send_http_text_error(405", "m_server->is_paused()", "send_http_text_error(403",
                          "m_delegate.webmcp_only_mode()", "send_http_text_error(403", "request.url().query().has_value()",
                          "send_http_text_error(400", *tail)
        types = self.claim(section, "Los demás tipos reciben HTTP 415.")
        allowed = re.search(r"Admite (.+?)\. Los demás tipos", types)[1]
        declared = re.findall(r"`([^`]+)`", allowed)
        self.assertEqual(declared, re.findall(r'"([^"]+)"sv', "\n".join(pinned(MCP).splitlines()[1726:1737])))
        self.evidence(types, MCP, 1724, 1773, 'value_or("application/octet-stream"sv)', 'send_http_text_error(415',
                      'trimmed_kind != "sandbox_output"sv', 'send_http_text_error(400',
                      'equals_ignoring_ascii_case("true"sv)', '== "1"sv', 'send_http_text_error(400')
        statuses = self.claim(section, "La publicación guarda el binario en el contenedor `sandbox` y devuelve HTTP 201 con los metadatos y `artifact_count`.")
        self.evidence(statuses, APP, 15821, 15889, '.source_container = "sandbox"', 'meta.set("artifact_count"sv', ".http_status = 201")
        self.evidence(statuses, APP, 15081, 15130, "is_mcp_artifact_quarantined", ".http_status = 403",
                      "check_mcp_artifact_source_container_allowed", ".http_status = 403", "m_mcp_egress_tainted = true",
                      ".http_status = 500", ".http_status = 200", ".http_status = 404")
        self.evidence(statuses, MCP, 1774, 1796, "send_http_text_error(500", "publish_tab_artifact(", "send_raw_http_response(res.http_status")
        self.evidence(statuses, MCP, 1821, 1849, "read_tab_artifact", "send_raw_http_bytes_response(200")
        transport = self.claim(section, "`POST /mcp/artifacts` aplica al cuerpo un máximo propio de 3 MiB. Devuelve HTTP 400 si el cuerpo está vacío y HTTP 413 si supera el máximo.")
        self.claim(section, "el límite de 12 KiB se aplica al valor Base64 después de recortar espacios y antes de decodificarlo.")
        self.claim(section, "Un linaje presente vacío, excesivo o inválido, o sin un entorno de ejecución, devuelve HTTP 400.")
        self.evidence(transport, MCP, 1697, 1721, 'request.resource() == "/mcp/artifacts"sv',
                      "MAX_PUBLISH_ARTIFACT_BYTES = 3 * 1024 * 1024", "request.body().is_empty()",
                      "send_http_text_error(400", "request.body().size() > MAX_PUBLISH_ARTIFACT_BYTES",
                      "send_http_text_error(413")
        self.evidence(transport, MCP, 30, 35, "MAX_ARTIFACT_LINEAGE_HEADER_BYTES = 12 * 1024")
        self.evidence(transport, MCP, 60, 92,
                      "encoded.is_empty() || encoded.length() > MAX_ARTIFACT_LINEAGE_HEADER_BYTES",
                      "decode_base64(encoded, AK::LastChunkHandling::Strict)",
                      "parsed.is_error() || !parsed.value().is_object()")
        self.evidence(transport, MCP, 1757, 1773,
                      'find_header(request, "X-Ladybird-Artifact-Runtime"sv)',
                      '!runtime.is_one_of("unkernel"sv, "berrry-wine"sv)', "send_http_text_error(400",
                      'find_header(request, "X-Ladybird-Artifact-Lineage"sv)',
                      "decode_artifact_lineage(lineage_header->trim_whitespace())",
                      "sandbox_runtime.is_empty() || !sandbox_lineage.has_value()",
                      'send_http_text_error(400, "Bad Request: Invalid X-Ladybird-Artifact-Lineage"')
        schema = self.claim(section, "El linaje decodificado debe ser un objeto con solo `run_id` e `inputs`.")
        self.claim(section, "Cada entrada de `inputs` debe tener `sha256` como 64 dígitos hexadecimales en minúscula y exactamente uno de `artifact_id` e `inline_path`.")
        self.evidence(schema, MCP, 48, 58, "id.is_empty() || id.length() > 64",
                      "(ch >= 'a' && ch <= 'z')", "(ch >= 'A' && ch <= 'Z')",
                      "(ch >= '0' && ch <= '9')", "ch == '-' || ch == '_'")
        self.evidence(schema, MCP, 60, 92, 'lineage.get_string("run_id"sv)',
                      'lineage.get_array("inputs"sv)', "lineage.size() != 2", "!is_valid_artifact_id(*run_id)",
                      "file.size() != 2", "digest->bytes().size() != 64",
                      "artifact_id.has_value() == inline_path.has_value()",
                      "(ch >= 'a' && ch <= 'f')", "inline_path->is_empty()")



    def test_session_delete_cleans_shared_state_and_unsubscribe_removes_one_uri(self):
        section = self.section("navegador", "Cierre de sesión y suscripciones nativas")
        paragraph = self.claim(section, "`DELETE /mcp` termina la sesión compartida del servidor. Cierra todos los flujos SSE, borra las suscripciones y rota `Mcp-Session-Id`.")
        self.claim(section, "Si el cliente presenta el ID anterior, recibe HTTP 404.")
        self.claim(section, "La aplicación cancela las aprobaciones y las ejecuciones MCP de flujos, limpia las reglas de red y la colección de artefactos, cierra las pestañas efímeras y elimina sus contenedores.")
        self.evidence(paragraph, MCP, 1869, 1875,
                      "Method::DELETE", "close_all_sse_streams()", "m_subscribed_resources.clear()",
                      "on_mcp_session_closed()", "m_session_id = generate_random_uuid()",
                      r'send_raw_http_response(200, "application/json; charset=utf-8"sv, "{\"ok\":true}"sv);')
        self.claim(section, 'El cierre responde HTTP 200 con `{"ok":true}` y sin el nuevo encabezado `Mcp-Session-Id`.')
        self.claim(section, "Para obtener el nuevo ID, repetí `initialize` con un Bearer válido y un `id` de solicitud no nulo, omitiendo el encabezado de sesión anterior.")
        self.evidence(paragraph, MCP, 3348, 3369, "StringView extra_headers = {}",
                      "if (!extra_headers.is_empty())", "builder.append(extra_headers)", "builder.append(body)")
        self.assertNotIn("mcp-session-id", "\n".join(pinned(MCP).splitlines()[3347:3369]).lower())
        self.evidence(paragraph, MCP, 1957, 1959, "Mcp-Session-Id", "m_server->session_id()",
                      "send_json_rpc_result(id, move(result), extra_headers)")
        self.evidence(paragraph, APP, 7849, 7857,
                      "cancel_all_mcp_approvals()", "m_flow_runner->cancel_mcp_runs",
                      "clear_mcp_network_intercept_rules()", "destroy_all_ephemeral_containers()",
                      "m_mcp_tab_artifacts.clear()")
        tokens = self.claim(section, "La función `on_mcp_session_closed` vacía los artefactos sin vaciar explícitamente el mapa de tokens de previsualización.")
        self.claim(section, "devuelve HTTP 404 con `Artifact no longer exists`.")
        self.evidence(tokens, APP, 7849, 7857, "on_mcp_session_closed()", "m_mcp_tab_artifacts.clear()")
        ending = pinned(APP).split("void Application::on_mcp_session_closed()", 1)[1].split("\n}", 1)[0]
        self.assertNotIn("m_mcp_preview_tokens", ending)
        self.assertNotIn("stop_mcp_artifact_preview_server", ending)
        self.evidence(tokens, APP, 16039, 16055, "m_mcp_preview_tokens.get(token)",
                      'send_text(404, "Preview token expired or unknown"sv)',
                      "m_mcp_tab_artifacts", 'send_text(404, "Artifact no longer exists"sv)')
        self.evidence(tokens, APP, 16114, 16120, "stop_mcp_artifact_preview_server", "m_mcp_preview_tokens.clear()")
        self.evidence(tokens, APP, 15066, 15074, "m_mcp_tab_artifacts.clear()", "m_mcp_preview_tokens.clear()")
        self.evidence(paragraph, MCP, 1689, 1695,
                      'find_header(request, "Mcp-Session-Id"sv)', "m_server->session_id()",
                      'send_http_text_error(404, "Invalid or expired Mcp-Session-Id"')
        other = self.claim(section, "`resources/unsubscribe` retira la URI indicada del conjunto compartido y mantiene las demás suscripciones.")
        self.claim(section, "Cerrar una conexión SSE quita esa conexión.")
        self.evidence(other, MCP, 1531, 1540, "close();", "weak_server->remove_connection(*weak_self);")
        self.evidence(other, MCP, 2076, 2091,
                      'method == "resources/unsubscribe"sv', "m_subscribed_resources.remove(*normalized)")

    def test_resource_subscription_size_capacity_and_duplicate_at_limit(self):
        section = self.section("navegador", "Cierre de sesión y suscripciones nativas")
        paragraph = self.claim(section, "La sesión compartida admite hasta 128 URI de recursos distintas después de normalizarlas. Cada URI de entrada admite hasta 512 bytes.")
        self.claim(section, "Si la URI es inválida o supera ese tamaño, `resources/subscribe` devuelve el error JSON-RPC `-32602`.")
        self.claim(section, "Si el conjunto está lleno, una URI normalizada nueva recibe `-32000`")
        self.claim(section, "Suscribir de nuevo una URI normalizada que ya existe funciona incluso con el conjunto lleno.")
        self.evidence(paragraph, MCP, 32, 35, "MAX_SUBSCRIBED_RESOURCES = 128", "MAX_RESOURCE_URI_LENGTH = 512")
        self.evidence(paragraph, MCP, 119, 138,
                      "if (uri.length() > MAX_RESOURCE_URI_LENGTH)", "return {};",
                      'uri.starts_with("ladybird://notifications/origin/"sv)', "parsed->origin().serialize()")
        self.evidence(paragraph, MCP, 2052, 2073,
                      "normalize_subscribable_resource_uri(*uri)", "if (!normalized.has_value())",
                      'send_json_rpc_error(id, -32602, "Invalid params: Unsupported subscribable resource URI',
                      "!m_server->m_subscribed_resources.contains(*normalized) && m_server->m_subscribed_resources.size() >= MAX_SUBSCRIBED_RESOURCES",
                      'send_json_rpc_error(id, -32000, "Subscription limit exceeded"sv)',
                      "m_subscribed_resources.set(*normalized)", "send_json_rpc_result")
        methods = self.section("catalogo", "Métodos que compara el servidor")
        catalog = self.claim(methods, "con un máximo de 128 URI normalizadas distintas y 512 bytes por URI de entrada.")
        self.claim(methods, "`resources/subscribe` devuelve `-32602` para una URI inválida o demasiado larga y `-32000` al intentar añadir una URI nueva al conjunto lleno.")
        self.evidence(catalog, MCP, 32, 35, "MAX_SUBSCRIBED_RESOURCES = 128", "MAX_RESOURCE_URI_LENGTH = 512")
        self.evidence(catalog, MCP, 119, 122, "if (uri.length() > MAX_RESOURCE_URI_LENGTH)", "return {};")
        self.evidence(catalog, MCP, 2052, 2073, "send_json_rpc_error(id, -32602", "send_json_rpc_error(id, -32000")

    def test_artifact_clear_scope_capacity_and_transport_limits(self):
        section = self.section("artefactos", "Recorrido de un archivo")
        paragraph = self.claim(section, "`clear_tab_artifacts` borra toda la colección compartida del navegador y todos sus tokens de previsualización si se omite `artifact_id` o se envía `null` o una cadena vacía.")
        self.claim(section, "Con un ID no vacío borra las coincidencias y sus tokens, y devuelve los contadores `cleared` y `remaining`.")
        self.evidence(paragraph, MCP, 3170, 3178,
                      'arguments.has("artifact_id"sv) && !arguments.get("artifact_id"sv)->is_null()',
                      'arguments.get_string("artifact_id"sv)', "delegate.clear_tab_artifacts")
        self.evidence(paragraph, APP, 15053, 15078,
                      "artifact_id.has_value() && !artifact_id->is_empty()",
                      ".id == *artifact_id", "entry.artifact_id == *artifact_id",
                      "} else {", "m_mcp_tab_artifacts.clear()", "m_mcp_preview_tokens.clear()",
                      'out.set("cleared"sv', 'out.set("remaining"sv')
        limits = self.claim(section, "el navegador retira los más antiguos para mantener la colección dentro de 64 entradas y 32 MiB en total.")
        self.claim(section, "se recorta el texto a 2 MiB sin cortar un carácter UTF-8 y se rechaza un binario de más de 8 MiB.")
        self.claim(section, "La publicación HTTP al bus está limitada a 3 MiB por artefacto.")
        self.evidence(limits, APP, 12652, 12655,
                      "MAX_MCP_TAB_ARTIFACTS = 64", "MAX_MCP_TAB_ARTIFACT_BYTES = 2 * 1024 * 1024",
                      "MAX_MCP_TAB_BINARY_ARTIFACT_BYTES = 8 * 1024 * 1024",
                      "MAX_MCP_TAB_ARTIFACTS_TOTAL_BYTES = 32 * 1024 * 1024")
        self.evidence(limits, APP, 14792, 14834,
                      "Utf8View utf8_view", "end_offset > MAX_MCP_TAB_ARTIFACT_BYTES",
                      "truncated = true", "byte_length > max_allowed_bytes",
                      "m_mcp_tab_artifacts.take_first()")
        self.evidence(limits, APP, 15821, 15859,
                      "MAX_PUBLISH_BYTES = 3 * 1024 * 1024", "bytes.size() > MAX_PUBLISH_BYTES",
                      ".http_status = 413")
        catalog = self.section("catalogo", "Artefactos y descargas")
        self.claim(catalog, "Un ID omitido, nulo o vacío borra toda la colección y sus tokens.")

    def test_migration_reopens_url_intersects_permissions_and_closes_source_by_default(self):
        section = self.section("navegador", "Abrir o migrar una pestaña")
        initial = self.claim(section, "`open_tab` sin `container_id` usa un contenedor efímero si no hay una lista de contenedores admitidos.")
        self.claim(section, "usa el primer contenedor de la lista cuya política no esté bloqueada y devuelve un error si todos lo están.")
        self.evidence(initial, APP, 7977, 7987,
                      "use_ephemeral_default && policy.allowed_containers.is_empty()",
                      "ensure_mcp_ephemeral_container_id()", "mcp_resolve_container_against_policy")
        self.evidence(initial, "Libraries/LibWebView/Vault/VaultTypes.cpp", 442, 465,
                      "for (auto const& candidate : policy.allowed_containers)",
                      'mcp_container_policy_mode(candidate, policy) != "blocked"sv',
                      "return candidate;", "No non-blocked allowed container available")
        migration = self.claim(section, "`migrate_tab_container` abre otra vista en el destino y carga allí la URL original.")
        self.claim(section, "cuando hay una política de destino, aplica su intersección. Si la intersección queda bloqueada, la operación se rechaza.")
        self.claim(section, "El valor predeterminado de `close_source_tab` es `true`. Consultá `source_tab_closed`, seguí con `new_tab_id`")
        self.evidence(migration, MCP, 2305, 2320,
                      'get_bool("close_source_tab"sv).value_or(true)', "delegate.migrate_tab_container")
        self.evidence(migration, APP, 8217, 8254,
                      "source_caps = effective_tab_capabilities(*cur_source)", "source_caps.intersect(",
                      "target_caps.is_blocked()", "auto new_view = open_automation_view",
                      "new_view->set_mcp_capability_ceiling(target_caps)")
        self.evidence(migration, APP, 8256, 8289,
                      "if (close_source_tab)", "cur_source->force_close()",
                      'obj.set("new_tab_id"sv, new_tab_id)', 'obj.set("source_tab_closed"sv, close_source_tab)')
        self.evidence(migration, APP, 8291, 8315,
                      "new_view->load_from_browser_ui(source_url", "wait_for_mcp_navigation(new_tab_id",
                      "if (nav_res.is_error)")

    def test_guest_prerequisites_and_mcp_error_layers(self):
        section = self.section("catalogo", "Escritorio del huésped")
        guest = self.claim(section, "Los cuatro controles se habilitan con un perfil temporal y la aplicación local `ladybird-unkernel` incluida con el navegador.")
        self.claim(section, "la red debe estar en modo `Offline` y el manifiesto debe activar MCP en modo `WebMCPOnly`.")
        self.claim(section, "El control queda deshabilitado si se bloquearon las capturas o se configuró el ocultamiento de medios en ellas.")
        self.evidence(guest, APP, 914, 938,
                      "temporary_profile && !app_manifest->is_remote()",
                      'app_manifest->id == "ladybird-unkernel"sv',
                      "app_manifest->permissions.network == AppNetworkPolicy::Offline",
                      "app_manifest->mcp.enabled", "app_manifest->mcp.access == AppMCPAccess::WebMCPOnly",
                      "bundled_path.value() == app_manifest->root_directory",
                      "m_is_bundled_unkernel_desktop && !mcp_disable_screenshots && !mcp_redact_screenshot_media")
        self.evidence(guest, MCP, 2198, 2211,
                      "if (m_server->is_paused())", "unkernel_desktop_control_enabled()",
                      "control_unkernel_desktop")
        methods = self.section("catalogo", "Métodos que compara el servidor")
        resources = self.claim(methods, "En WebMCP restringido, `resources/list` devuelve una lista vacía y los métodos de suscripción y lectura de recursos devuelven un error de política.")
        self.evidence(resources, MCP, 2029, 2055,
                      "JsonArray resources;", "if (!m_server->m_delegate.webmcp_only_mode())",
                      'result.set("resources"sv, move(resources));', 'method == "resources/subscribe"sv',
                      "if (m_server->m_delegate.webmcp_only_mode())", "send_json_rpc_error(id, -32003")
        self.evidence(resources, MCP, 2094, 2120,
                      'method == "resources/read"sv', "send_json_rpc_error(id, -32003",
                      'method == "resources/directory/read"sv', "send_json_rpc_error(id, -32003")
        skills = self.claim(methods, "En ese mismo modo, `skills/list` y `skills/get` devuelven el error JSON-RPC de política `-32003`.")
        self.evidence(skills, MCP, 1989, 1993,
                      'method == "skills/list"sv', "if (m_server->m_delegate.webmcp_only_mode())",
                      'send_json_rpc_error(id, -32003, "Blocked by WebMCP-only privacy policy')
        self.evidence(skills, MCP, 2011, 2015,
                      'method == "skills/get"sv', "if (m_server->m_delegate.webmcp_only_mode())",
                      'send_json_rpc_error(id, -32003, "Blocked by WebMCP-only privacy policy')
        errors = self.claim(methods, "En `tools/call`, parámetros iniciales inválidos producen un error JSON-RPC.")
        self.claim(methods, "una pausa del agente o un bloqueo de la herramienta por el modo puede producir un resultado JSON-RPC con `isError: true`.")
        self.claim(methods, "Comprobá además el resultado propio de la operación")
        self.evidence(errors, MCP, 2146, 2165, "send_json_rpc_error(id, -32602", "dispatch_tool_call")
        self.evidence(errors, MCP, 2175, 2211,
                      'result.set("isError"sv, call_result.is_error);', "send_json_rpc_result",
                      "if (m_server->is_paused())", ".is_error = true",
                      "&& !is_webmcp_only_allowed_tool(tool_name)", ".is_error = true")

    def test_webmcp_revalidates_document_and_approval_test_scope(self):
        section = self.section("automatizacion", "Aprobación de herramientas WebMCP")
        paragraph = self.claim(section, "El navegador trata `call_page_tool` como mutación aunque el sitio declare la herramienta de solo lectura.")
        self.claim(section, "Si cambió el origen, la URL o el identificador del documento activo, aborta la llamada.")
        self.evidence(paragraph, APP, 14019, 14033,
                      "check_mcp_mutation_allowed", "disable_webmcp", "is_view_mcp_secret_tainted")
        self.evidence(paragraph, APP, 14313, 14350,
                      "request_mcp_user_approval", "if (m_mcp_paused)", "if (!approved)",
                      "check_mcp_mutation_allowed", "is_view_mcp_secret_tainted",
                      "find_allowed_mcp_view", "cur_origin != expected_origin",
                      "active_document().id() != expected_document_id", "to_string() != expected_href",
                      "execute_tool(move(tool_name), move(arguments), true")
        test = self.claim(section, "El diálogo nativo queda fuera de esa prueba.")
        self.evidence(test, WEBMCP_TEST, 5, 29,
                      "const application = readFileSync", "const shim = application.match",
                      "const document = { querySelectorAll", "runInContext(bootstrap, createContext")
        self.evidence(test, WEBMCP_TEST, 71, 83,
                      "assert.match(pageToolPolicy, /check_mcp_mutation_allowed/)",
                      "assert.match(pageToolPolicy, /request_mcp_user_approval/)")

    def test_pinned_webmcp_approval_javascript(self):
        node = shutil.which("node")
        if node is None:
            self.fail("Node 24 required to run the pinned WebMCP approval cases.")
        node_env = os.environ.copy()
        node_env.pop("NODE_OPTIONS", None)
        node_env.pop("NODE_PATH", None)
        version = subprocess.check_output(
            [node, "--version"], cwd=ROOT, env=node_env, timeout=10
        ).decode().strip()
        if not version.startswith("v24."):
            self.fail("Node 24 required to run the pinned WebMCP approval cases.")
        native = pinned(WEBMCP_TEST)
        source_read = "const application = readFileSync("
        self.assertEqual(native.count(source_read), 1)
        start = native.index(source_read)
        end = native.index("\n", start)
        # Supply the pinned C++ as data through stdin without writing files.
        script = native[:start] + f"const application = {json.dumps(pinned(APP))};" + native[end:]
        result = subprocess.run(
            [node, "--input-type=module", "-"], cwd=ROOT, env=node_env,
            input=script.encode("utf-8"), capture_output=True, timeout=10,
        )
        self.assertEqual(result.returncode, 0, (result.stdout + result.stderr).decode("utf-8", "replace"))

    def test_flow_start_terminal_result_and_retention(self):
        section = self.section("automatizacion", "Estado y retención de flujos")
        paragraph = self.claim(section, "`run_flow` espera el resultado final por defecto (`wait: true`) y marca `isError` si el estado final difiere de `passed`.")
        self.claim(section, "Con `wait: false` devuelve `started: true`, `run_id` y `status: running` al iniciar.")
        self.claim(section, "Una consulta válida puede devolver el registro de un flujo fallido.")
        self.evidence(paragraph, MCP, 2805, 2817, 'get_bool("wait"sv).value_or(true)', "delegate.run_flow")
        self.evidence(paragraph, APP, 13477, 13522,
                      "if (!wait)", "start_run(move(request), nullptr)", 'result.set("started"sv, true)',
                      'result.set("run_id"sv, started.value())', 'result.set("status"sv, "running"sv)',
                      'result.is_error = record.status != "passed"sv',
                      "start_run(move(request), move(completion))")
        self.evidence(paragraph, APP, 13546, 13580,
                      '"Flow run not found"sv', "check_mcp_read_allowed", "is_view_mcp_secret_tainted",
                      "mcp_ok_json", "!flow_runner().cancel_run(run_id)", '"Active flow run not found"sv')
        retention = self.claim(section, "El historial conserva hasta 50 ejecuciones en memoria. Al desalojar un registro también se intentan borrar su JSON y sus capturas persistidos.")
        self.evidence(retention, FLOW_STORE, 17, 17, "max_in_memory_runs = 50")
        self.evidence(retention, FLOW_STORE, 251, 285,
                      "run_file_path(run_id)", "FileSystem::remove(json_path",
                      "remove_run_screenshots_from_disk(run_id)", "m_runs.size() > max_in_memory_runs",
                      "remove_run_artifacts_from_disk(m_runs[i].run_id)", "m_runs.shrink(max_in_memory_runs)")

    def test_extensions_install_disabled_require_enable_approval_and_manage_owned_flows(self):
        section = self.section("automatizacion", "Activación y flujos de extensiones")
        install = self.claim(section, "Instalar por MCP requiere `--mcp-allow-extension-install` y aprobación. La extensión queda desactivada y el resultado incluye `requires_enable_approval: true`.")
        self.claim(section, "Habilitarla desde MCP requiere el mismo permiso y una aprobación adicional sobre la versión revisada.")
        self.evidence(install, APP, 13594, 13628,
                      "!m_browser_options.mcp_allow_extension_install",
                      'request_mcp_user_approval_any_view("install_extension"_string',
                      "if (!approved)", "ExtensionInstallState::Disabled",
                      'result.set("requires_enable_approval"sv, true)')
        self.evidence(install, APP, 13631, 13686,
                      "if (!enabled || existing->enabled)", "!m_browser_options.mcp_allow_extension_install",
                      'request_mcp_user_approval_any_view("enable_extension"_string', "if (!approved)",
                      "current->updated_at_ms != expected_updated_at_ms", "!= expected_review",
                      "update_enabled_state(extension_id, true")
        flows = self.claim(section, "Si un ID ya pertenece a otro flujo, omite el flujo de la extensión y registra el error. Al desactivar o quitar la extensión retira sus flujos registrados.")
        self.evidence(flows, "Libraries/LibWebView/Extensions/ExtensionManager.cpp", 75, 133,
                      "!current.has_value() || !current->enabled", "m_flow_store.delete_flow(flow_id)",
                      "!ext.enabled || ext.manifest.ladybird_flow_files.is_empty()",
                      "!owned_by_ext && m_flow_store.get_flow(parsed_flow.id).has_value()",
                      "collides with existing flow id", "continue;", "m_flow_store.save_flow")

    def test_network_rules_expire_on_main_load_and_enforce_limits(self):
        section = self.section("automatizacion", "Vigencia de las reglas de red")
        paragraph = self.claim(section, "Para instalar una regla, se exige acceso MCP completo en la pestaña y su contenedor.")
        self.claim(section, "Tras la aprobación, se comprueban de nuevo el permiso, el identificador del documento y la URL")
        self.claim(section, "El límite es de 128 reglas activas en la aplicación. Sustituir el mismo ID dentro de la misma pestaña no consume otro lugar. El cuerpo admite hasta 2 MiB.")
        self.evidence(paragraph, APP, 12962, 12994,
                      "has_full_mcp_network_rule_access(*this, *view)",
                      'get_string("body"sv); body.has_value() && body->bytes().size() > 2 * 1024 * 1024')
        self.evidence(paragraph, APP, 12995, 13045,
                      "request_mcp_approval_on_view", "check_mcp_mutation_allowed", "has_full_mcp_network_rule_access",
                      "id() != expected_document_id || current_view->url().to_string() != expected_url",
                      "if (scopes.is_empty())", 'existing.get_u64("tab_id"sv) == tab_id && existing.get_string("id"sv) == rule_id',
                      "m_mcp_network_intercept_rules.size() >= 128 && !replaces_existing_rule")
        load = self.claim(section, "Al confirmar una navegación que cambia el documento activo, el gestor de carga retira las reglas de red y limpia la marca de cuarentena de secretos de la vista si esta carece de `owner_view_id`.")
        self.claim(section, "Las vistas con `owner_view_id` salen de este gestor antes de esas limpiezas.")
        self.claim(section, "ambas limpiezas se ejecutan antes de filtrar por esquema. El paso posterior de inyección de WebMCP solo se alcanza con URLs HTTP o HTTPS.")
        self.evidence(load, "Libraries/LibWebView/CanonicalTraversable.cpp", 1757, 1764,
                      "if (did_change_document)", "did_start_load_for_extensions(*view, target_entry.url)")
        self.evidence(load, APP, 7533, 7541,
                      "did_start_load_for_extensions", "if (view.owner_view_id().has_value())",
                      "return;", "clear_mcp_network_intercept_rules_for_view(view.view_id())",
                      "clear_view_mcp_secret_taint(view.view_id())",
                      'url.scheme() != "http"sv && url.scheme() != "https"sv', "return;",
                      "inject_webmcp_shim_if_needed(view, url)")
        self.evidence(load, APP, 13080, 13102,
                      "has_full_mcp_network_rule_access(*this, *view)", 'rule.get_u64("tab_id"sv) == tab_id')

    def test_app_mode_storage_defaults_and_distinct_errors(self):
        section = self.section("automatizacion", "App Mode")
        modes = self.claim(section, 'Por defecto, el manifiesto activa MCP y WebMCP con `mcp.access: "full"`, y permite el almacenamiento con `permissions.storage: true`.')
        self.claim(section, 'El modo `"webmcp-only"` exige que `mcp.allowWebMCP` esté activo.')
        self.evidence(modes, APP_MODE + "AppManifest.h", 55, 71,
                      "bool enabled { true }", "bool allow_webmcp { true }",
                      "AppMCPAccess access { AppMCPAccess::Full }", "bool storage { true }")
        self.evidence(modes, APP_MODE + "AppManifest.cpp", 211, 238,
                      'get_bool("allowWebMCP"sv)', 'else if (*access == "webmcp-only"sv)',
                      "mcp.access == AppMCPAccess::WebMCPOnly && !mcp.allow_webmcp")
        self.claim(section, "App Mode usa SQLite para almacenar pares clave-valor de forma persistente. Serializa cada valor como JSON. El almacén se crea si el manifiesto permite el almacenamiento y SQLite está habilitado.")
        storage = self.claim(section, "Las llamadas `kv.*` devuelven 403 si el manifiesto deniega el permiso y 503 si lo permite pero el almacén SQLite no está disponible.")
        self.claim(section, "Las claves deben tener entre 1 y 256 bytes y excluir el byte NUL. Cada valor JSON serializado admite hasta 4 MiB y el listado devuelve hasta 10.000 claves.")
        self.evidence(storage, APP_MODE + "AppModeServer.cpp", 3119, 3122,
                      "config.manifest.permissions.storage && !config.disable_sql_database", "AppKVStore::create")
        self.evidence(storage, APP_MODE + "AppModeServer.cpp", 1544, 1552,
                      'starts_with("kv."sv)', "if (!manifest.permissions.storage)", "send_ipc_error(403",
                      "if (!kv)", "send_ipc_error(503")
        self.evidence(storage, APP_MODE + "AppKVStore.h", 40, 42, "MAX_KEY_LENGTH = 256",
                      "MAX_VALUE_BYTES = 4 * 1024 * 1024", "MAX_LIST_KEYS = 10000")
        self.evidence(storage, APP_MODE + "AppKVStore.cpp", 16, 21,
                      "key.is_empty() || key.length() > MAX_KEY_LENGTH", r"return !key.contains('\0');")
        self.evidence(storage, APP_MODE + "AppKVStore.cpp", 93, 102,
                      "auto serialized = value.serialized()", "serialized.bytes().size() > MAX_VALUE_BYTES")
        self.evidence(storage, APP_MODE + "AppKVStore.cpp", 127, 140,
                      "if (result.size() >= MAX_LIST_KEYS)", "return {};", "result.append(")

    def test_local_actions_uses_guest_for_manifest_and_host_for_github_statuses(self):
        section = self.section("artefactos", "Antes de integrar")
        guest = self.claim(section, "El host exporta el manifiesto del commit indicado.")
        self.claim(section, "El huésped Unkernel compara el SHA del commit consignado en el archivo exportado con el solicitado, valida el manifiesto y escribe `run.json`.")
        self.claim(section, "lo publica en el bus de artefactos de Ladybird y recibe un `artifact_id` para previsualizarlo.")
        self.evidence(guest, LOCAL_ACTIONS + "local-actions.mjs", 245, 266,
                      '"archive", "--format=tar", input.sha, "--", manifest', "input: archive")
        self.evidence(guest, LOCAL_ACTIONS + "validate-manifest.py", 23, 44,
                      'archive.pax_headers.get("comment") != job["sha"]', "not member.isfile()",
                      "archive.extractfile(member)", 'open("/mnt/out/run.json"')
        self.evidence(guest, LOCAL_ACTIONS + "run-check.mjs", 47, 77,
                      "sandbox.exec", 'sandbox.readOutput("run.json")', "report.sha !== job.sha",
                      'sandbox.publishOutput("run.json"', "artifact_id: published.artifact_id")
        config = self.claim(section, "`.ladybird/workflows.json` exige `version: 1`, un campo `manifest` con una ruta relativa a un archivo `.json` y una lista `required` de 1 a 32 nombres de campo.")
        self.claim(section, "La ruta excluye los segmentos `.` y `..`. Cada nombre admite entre 1 y 80 caracteres ASCII entre letras, dígitos, guion, guion bajo y punto.")
        self.claim(section, "El campo opcional `reconciliation` debe ser booleano y activa la conciliación solo cuando vale `true`.")
        self.evidence(config, LOCAL_ACTIONS + "local-actions.mjs", 197, 210,
                      "workflow?.version !== 1", '!/^[A-Za-z0-9_.-]+',
                      'part === "." || part === ".."', "required.length === 0 || required.length > 32",
                      "[A-Za-z0-9_.-]{1,80}", 'typeof workflow.reconciliation !== "boolean"',
                      "reconciliation: workflow.reconciliation === true")
        self.evidence(config, ".ladybird/workflows.json", 1, 6)
        self.assertEqual(json.loads(pinned(".ladybird/workflows.json")), {
            "version": 1,
            "manifest": "Examples/Win32SandboxApp/ladybird-app.json",
            "required": ["name", "version"],
            "reconciliation": True,
        })
        manifest = self.claim(section, "El manifiesto referenciado debe ser un archivo regular de hasta 256 KiB.")
        self.claim(section, "exige un objeto JSON con los campos de `required` presentes como cadenas con al menos un carácter que no sea espacio en blanco.")
        self.evidence(manifest, LOCAL_ACTIONS + "local-actions.mjs", 247, 259,
                      '["100644", "100755"].includes(mode)', "size === null || size > 256 * 1024",
                      'return { state: "failed"', '"archive", "--format=tar"')
        self.evidence(manifest, LOCAL_ACTIONS + "validate-manifest.py", 23, 39,
                      "not member.isfile() or member.size > 256 * 1024",
                      "data = json.load(manifest", "not isinstance(data, dict)",
                      'not isinstance(data.get(key), str) or not data[key].strip()',
                      'report.update(state="failed"')
        publish = self.claim(section, "la publicación se ejecuta en el host desde el mismo checkout de confianza de Local Actions")
        self.claim(section, "El comando `publish` coteja el resultado guardado con el historial local para el SHA exacto y la revisión actual del verificador.")
        self.claim(section, "Publica por separado los estados `ladybird/local-actions/manifest` y `ladybird/local-actions/reconciliation`.")
        self.evidence(publish, LOCAL_ACTIONS + "local-actions.mjs", 325, 347,
                      "context(repo, sha)", "findLatestRun(db, input)", "result.sha !== sha",
                      "result.checker_revision !== row.checker_revision", "publishGitHubStatuses(github, result)")
        self.evidence(publish, LOCAL_ACTIONS + "github-status.mjs", 50, 79,
                      "const desired = checks.map", '"ladybird/local-actions/" + check',
                      "page.sha !== sha", "created.context !== status.context")
        self.assertIn('const checks = ["manifest", "reconciliation"];', pinned(LOCAL_ACTIONS + "github-status.mjs"))


if __name__ == "__main__":
    unittest.main()
