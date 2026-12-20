"""Check the published catalogue against the native MCP declarations."""
from pathlib import Path
import re
import unittest


class Catalog(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = Path("Libraries/LibMCP/MCPServer.cpp").read_text(encoding="utf8")
        cls.node = Path("knowledge/architecture/catalogo.md").read_text(encoding="utf8")

    def test_schema_names_and_anchors(self):
        items = list(re.finditer(r'make_tool_schema\(\s*"(\w+)"sv', self.source))
        self.assertEqual(len(items), 75)
        expected = [(m[1], str(self.source.count("\n", 0, m.start()) + 1)) for m in items]
        actual = re.findall(r'(?m)^- \[\x60(\w+)\x60\]\([^)]*MCPServer.cpp#L(\d+)\)', self.node)
        self.assertEqual(actual, expected)
        self.assertEqual(len({name for name, _ in actual}), len(items))

    def test_visibility(self):
        allowed = re.search(r'return tool_name.is_one_of\(([^)]+)\)', self.source)[1]
        self.assertEqual(re.findall(r'"(\w+)"sv', allowed),
                         ["list_tabs", "get_active_tab", "list_page_tools", "call_page_tool"])
        self.assertIn("if (!webmcp_only)\n        return tools;", self.source)
        self.assertIn("if (unkernel_desktop_controls)\n        append_unkernel_control_tools(filtered)", self.source)

    def test_protocol(self):
        methods = set(re.findall(r'\bmethod == "([^"]+)"sv', self.source))
        self.assertTrue(methods)
        for name in methods:
            self.assertIn(chr(96) + name + chr(96), self.node)
        self.assertIn("dispatch_tool_call(move(id)", self.source)
