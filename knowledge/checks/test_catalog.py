"""Verify catalogue claims against pinned C++, HEAD and the working tree offline."""
import os
import hashlib
from pathlib import Path
import re
import subprocess
import unittest


SOURCE = "Libraries/LibMCP/MCPServer.cpp"
ROOT = Path(__file__).resolve().parents[2]
REV = "833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc"
URL = "https://github.com/MauricioPerera/ladybird-agentic/blob/" + REV + "/" + SOURCE
WEB = {"list_tabs", "get_active_tab", "list_page_tools", "call_page_tool"}
GUEST = {"get_guest_screen", "click_guest_screen", "type_guest_text", "press_guest_key"}
TICK = chr(96)
# Deliberately independent of the headings found at test time.
SECTIONS = {
    "Escritorio del huésped": (
        "get_guest_screen click_guest_screen type_guest_text press_guest_key"
    ).split(),
    "Pestañas, perfiles y navegación": (
        "list_tabs get_active_tab list_containers create_container open_tab migrate_tab_container "
        "switch_tab close_tab navigate reload go_back go_forward"
    ).split(),
    "Lectura e interacción": (
        "get_accessibility_tree get_dom_tree get_page_source find_elements click type_text "
        "get_page_snapshot get_page_markdown press_key scroll wheel hover drag upload_file "
        "list_upload_files select_option wait_for"
    ).split(),
    "Señales, red y ejecución": (
        "list_notifications wait_for_notification get_console_logs get_network_requests "
        "capture_network_response add_network_rule list_network_rules clear_network_rules eval_js "
        "take_screenshot"
    ).split(),
    "Automatizaciones guardadas": (
        "list_flows get_flow save_flow delete_flow run_flow list_flow_runs get_flow_run "
        "cancel_flow_run"
    ).split(),
    "Extensiones": (
        "list_extensions install_unpacked_extension set_extension_enabled reload_extension "
        "remove_extension inject_extension"
    ).split(),
    "WebMCP": (
        "list_page_tools call_page_tool"
    ).split(),
    "Artefactos y descargas": (
        "capture_tab_artifact list_tab_artifacts clear_tab_artifacts open_artifact_preview "
        "list_downloads wait_for_download capture_download_artifact manage_download"
    ).split(),
    "Manifiestos y habilidades": (
        "inspect_site_manifests list_skills read_skill save_skill delete_skill"
    ).split(),
    "Credenciales": (
        "list_credentials fill_credential login_with_credential"
    ).split(),
}


def git_source(ref):
    env = dict(os.environ, GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0")
    return subprocess.check_output(
        ["git", "-C", str(ROOT), "show", ref + ":" + SOURCE], env=env, encoding="utf8"
    ).replace("\r\n", "\n")


def masked(source):
    # Keep offsets and line numbers while ignoring braces in comments and strings.
    pattern = r'//[^\n]*|/\*[\s\S]*?\*/|"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\''
    return re.sub(pattern, lambda m: re.sub(r"[^\n]", " ", m[0]), source)


def body(source, signature):
    clean = masked(source)
    matches = list(re.finditer(signature, clean))
    if len(matches) != 1:
        raise AssertionError(f"Expected one definition of {signature}: {len(matches)}")
    start = clean.index("{", matches[0].end())
    depth = 0
    for pos in range(start, len(clean)):
        depth += (clean[pos] == "{") - (clean[pos] == "}")
        if depth == 0:
            return source[start + 1:pos], source.count("\n", 0, start + 1)
    raise AssertionError("Unclosed function")


def schema_entries(source, signature):
    fragment, offset = body(source, signature)
    entries = []
    for m in re.finditer(r'\bmake_tool_schema\(\s*"(\w+)"sv', fragment):
        entries.append((m[1], offset + fragment.count("\n", 0, m.start()) + 1))
    if len(dict(entries)) != len(entries):
        raise AssertionError("Duplicate schema name")
    return dict(entries)


def dispatch_names(source):
    fragment, _ = body(source, r"\bvoid\s+dispatch_tool_call\([^)]*\)")
    names = re.findall(r'\btool_name\s*==\s*"(\w+)"sv', fragment)
    if len(names) != len(set(names)):
        raise AssertionError("Duplicate tool dispatch")
    return set(names)


def protocol_methods(source):
    handler, offset = body(source, r"\bvoid\s+handle_json_rpc_request\([^)]*\)")
    return [(m[1], offset + handler.count("\n", 0, m.start()) + 1)
            for m in re.finditer(r'\bif\s*\(method == "([^"]+)"sv\)', handler)]


def allowed(source, function):
    fragment, _ = body(source, r"\bbool\s+" + function + r"\([^)]*\)")
    match = re.fullmatch(r'\s*return tool_name\.is_one_of\(([^)]*)\);\s*', fragment)
    if not match:
        raise AssertionError("Unrecognized allow-list predicate")
    names = re.findall(r'"(\w+)"sv', match[1])
    if len(set(names)) != len(names) or not names:
        raise AssertionError("Invalid allow-list")
    return set(names)


def visible(source):
    general = set(schema_entries(source, r"\bJsonArray\s+build_tool_definitions\([^)]*\)"))
    web = allowed(source, "is_webmcp_only_allowed_tool")
    fragment, _ = body(source, r"\bJsonArray\s+build_tool_definitions\([^)]*\)")
    # Model the actual early return, object loop, predicate and optional append.
    required = [
        r'if\s*\(!webmcp_only\)\s*return tools;',
        r'for\s*\(auto const& item : tools\.values\(\)\)\s*\{',
        r'if\s*\(!item\.is_object\(\)\)\s*continue;',
        r'auto name = item\.as_object\(\)\.get_string\("name"sv\);',
        r'if\s*\(name\.has_value\(\)\s*&&\s*(!?)is_webmcp_only_allowed_tool\(\*name\)\)\s*filtered\.must_append\(JsonValue\s*\{\s*item\s*\}\);',
        r'if\s*\(unkernel_desktop_controls\)\s*append_unkernel_control_tools\(filtered\);',
        r'return filtered;',
    ]
    end = 0
    for pattern in required:
        match = re.search(pattern, fragment[end:])
        if not match:
            raise AssertionError(f"Unrecognized visibility path: {pattern}")
        if "is_webmcp_only_allowed_tool" in pattern:
            inverted = bool(match[1])
        end += match.end()
    guest = set(schema_entries(source, r"\bvoid\s+append_unkernel_control_tools\([^)]*\)"))
    # Evaluate the parsed predicate over the actual general catalogue.
    restricted = {name for name in general if (name in web) != inverted}
    return general, web, guest, {
        (False, False): general,
        (False, True): general,
        (True, False): restricted,
        (True, True): restricted | guest,
    }


class Catalog(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pinned = git_source(REV)
        cls.head = git_source('HEAD')
        cls.tree = (ROOT / SOURCE).read_text(encoding="utf8")
        cls.doc = (ROOT / "knowledge/architecture/catalogo.md").read_text(encoding="utf8")

    def test_visibility_and_dispatch(self):
        general, web, guest, modes = visible(self.pinned)
        self.assertEqual(len(general), 71)
        self.assertEqual(web, WEB)
        self.assertEqual(guest, GUEST)
        self.assertFalse(general & guest)
        self.assertEqual(modes[True, False], WEB)
        self.assertEqual(modes[True, True], WEB | GUEST)
        self.assertEqual(modes[False, True], general)
        self.assertEqual(len(modes[True, True]), 8)

        dispatch, _ = body(self.pinned, r"\bvoid\s+dispatch_tool_call\([^)]*\)")
        self.assertRegex(dispatch, r'if\s*\(m_server->m_delegate\.unkernel_desktop_control_enabled\(\)\s*&&\s*is_unkernel_control_tool\(tool_name\)\)\s*\{\s*m_server->m_delegate\.control_unkernel_desktop\(tool_name, arguments, move\(complete\)\);\s*return;')
        self.assertRegex(dispatch, r'if\s*\(m_server->m_delegate\.webmcp_only_mode\(\)\s*&&\s*!is_webmcp_only_allowed_tool\(tool_name\)\)')
        self.assertEqual(allowed(self.pinned, "is_unkernel_control_tool"), guest)
        self.assertEqual(dispatch_names(self.pinned), general)
        self.assertTrue(web <= dispatch_names(self.pinned))

    def test_candidate_and_working_tree(self):
        # Both checks are intentional, e.g. if the checkout has an uncommitted fix.
        for label, candidate in (("HEAD", self.head), ("worktree", self.tree)):
            with self.subTest(source=label):
                self.assertEqual(visible(candidate), visible(self.pinned))
                self.assertEqual(dispatch_names(candidate), dispatch_names(self.pinned))
                self.assertEqual(protocol_methods(candidate), protocol_methods(self.pinned))
                for signature in (
                    r"\bJsonArray\s+build_tool_definitions\([^)]*\)",
                    r"\bvoid\s+append_unkernel_control_tools\([^)]*\)",
                    r"\bvoid\s+dispatch_tool_call\([^)]*\)",
                    r"\bvoid\s+handle_json_rpc_request\([^)]*\)",
                    r"\bbool\s+is_unkernel_control_tool\([^)]*\)",
                    r"\bbool\s+is_webmcp_only_allowed_tool\([^)]*\)",
                ):
                    # Check content and offsets: moving a symbol can invalidate a citation.
                    self.assertEqual(body(candidate, signature), body(self.pinned, signature), signature)

    def test_documented_count_and_sections(self):
        intro = self.doc.split("\n## ", 1)[0]
        general, _, guest, _ = visible(self.pinned)
        counts = re.findall(r"En el modo general devuelve (\d+) esquemas", intro)
        self.assertEqual(counts, [str(len(general))])
        headings = re.split(r"(?m)^## (.+)\n", self.doc)
        sections = list(zip(headings[1::2], headings[2::2]))
        self.assertEqual(len({name for name, _ in sections}), len(sections))
        entries = []
        groups = {}
        for title, section in sections:
            links = re.findall(r"(?m)^- \[" + TICK + r"(\w+)" + TICK + r"\]\(([^)]+)\)", section)
            if links:
                groups[title] = [name for name, _ in links]
            entries.extend(links)
        self.assertEqual(groups, SECTIONS)
        self.assertEqual(set(groups["Escritorio del huésped"]), guest)
        expected = schema_entries(self.pinned, r"\bJsonArray\s+build_tool_definitions\([^)]*\)")
        expected.update(schema_entries(self.pinned, r"\bvoid\s+append_unkernel_control_tools\([^)]*\)"))
        self.assertEqual(len(entries), len(expected))
        self.assertEqual(dict(entries), {name: URL + "#L" + str(line) for name, line in expected.items()})

    def test_protocol_symbols_and_links(self):
        handler, _ = body(self.pinned, r"\bvoid\s+handle_json_rpc_request\([^)]*\)")
        methods = protocol_methods(self.pinned)
        self.assertTrue(methods)
        self.assertEqual(len(dict(methods)), len(methods))
        section = re.search(r"(?ms)^## Métodos que compara el servidor\n(.*?)(?=^## |\Z)", self.doc)
        self.assertIsNotNone(section)
        links = re.findall(r"\[" + TICK + r"(.+?)" + TICK + r"\]\(([^)]+)\)", section[1])
        self.assertEqual(links, [(name, URL + "#L" + str(line)) for name, line in methods])
        self.assertRegex(handler, r'build_tool_definitions\(m_server->m_delegate\.webmcp_only_mode\(\), m_server->m_delegate\.unkernel_desktop_control_enabled\(\)\)')
        self.assertRegex(handler, r'dispatch_tool_call\(move\(id\), \*tool_name, arguments\)')

    def test_reviewed_descriptions(self):
        names = {name for group in SECTIONS.values() for name in group}
        rows = [m[0] for m in re.finditer(r"(?m)^- \[`(\w+)`\]\([^\n)]+\) [^\n]+$", self.doc)
                if m[1] in names]
        self.assertEqual(len(rows), len(names))
        self.assertIn("Enumera las pestañas accesibles.", next(l for l in rows if "[`list_tabs`]" in l))
        branch = self.pinned.split('if (tool_name == "list_tabs"sv) {', 1)[1].split("\n        }", 1)[0]
        self.assertIn("delegate.list_allowed_tabs()", branch)
        self.assertIn('payload.set("tabs"sv', branch)
        self.assertNotIn("delegate.close_tab(", branch)
        self.assertEqual(hashlib.sha256("\n".join(rows).encode("utf8")).hexdigest(),
                         "39feac2e747416cbec1cb5bb85861f731a5d92cc3da11aa6c07d9f212793347b", "Check the reviewed operation descriptions against the delegates")
