"""Check the OKF graph and all pinned Ladybird source citations offline."""
from pathlib import Path
import re
import subprocess
import unittest


class Evidence(unittest.TestCase):
    def test_index_and_contracts(self):
        root = Path("knowledge")
        nodes = list(root.rglob("*.md"))
        index = (root / "index.md").read_text(encoding="utf8")
        self.assertGreaterEqual(len(nodes), 12)
        for node in nodes:
            if node != root / "index.md":
                self.assertIn("](./" + node.relative_to(root).as_posix() + ")", index)
        self.assertIn("knowledge/index.md", Path("AGENTS.md").read_text(encoding="utf8"))

    def test_citations(self):
        pattern = r'https://github.com/MauricioPerera/ladybird-agentic/blob/([0-9a-f]{40})/([^#) ]+)(?:#L(\d+)(?:-L(\d+))?)?\)'
        links = set()
        for node in Path("knowledge").rglob("*.md"):
            links.update(re.findall(pattern, node.read_text(encoding="utf8")))
        self.assertGreater(len(links), 180)
        trees = {}
        lengths = {}
        for rev, path, first, last in sorted(links):
            if rev not in trees:
                trees[rev] = set(subprocess.check_output(
                    ["git", "ls-tree", "-r", "--name-only", rev], text=True, encoding="utf8").splitlines())
            self.assertIn(path, trees[rev], f"Missing source {rev[:8]} {path}")
            if first:
                key = rev + ":" + path
                if key not in lengths:
                    lengths[key] = len(subprocess.check_output(["git", "show", key]).splitlines())
                self.assertTrue(1 <= int(first) <= int(last or first) <= lengths[key], key)
        self.assertEqual(len(trees), 4)
