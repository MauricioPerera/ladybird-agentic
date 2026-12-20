"""Offline Markdown and Git evidence checks for the restricted knowledge format."""
from collections import defaultdict
import argparse
import io
import os
from pathlib import Path
import re
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[2]
MAP = ROOT / "knowledge"
NATIVE = "833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc"
PRIVATE = "d990ad9f717a6dfef9aaa1c5a1e5bbda450c82fb"
VARIANTS = "3699b5bd7b74c94ec5b5c1fd9c7a2d2f885e1a34"
SERVICES = "e40cf58bdb1b48a66489eab264e4bd42834ebc66"
COMPOSE = "352147177a652172ce835a78b4c9c0ab4ce7ab1e"
PIONEROS = "04e39cddc91a8561c06c5094e38ae14946e94824"
KDD = "efd4a04f24264d510b2cca09373e52e4abed0cb5"
REPOS = {
    "ladybird-agentic": (ROOT, {NATIVE, PRIVATE, VARIANTS, SERVICES, COMPOSE}),
    "pioneros-ia": (Path(os.environ.get("KDD_PIONEROS", ROOT.parent / "pioneros-ia")), {PIONEROS}),
    "KDD": (Path(os.environ.get("KDD_REFERENCE") or os.environ.get("KDD_TOOLING_ROOT") or ROOT.parent / "KDD-validator"), {KDD}),
}
# Enumerate every link *before* applying a scheme, owner, SHA or file filter.
LINK = re.compile(r"\[([^\n\[\]]+)\]\(([^()\s]+)\)")
PIN = re.compile(
    r"https://github\.com/MauricioPerera/([^/]+)/(commit|blob|tree)/([a-f0-9]{40})"
    r"(?:/([\w./+-]+))?(?:#L([1-9][0-9]*)(?:-L([1-9][0-9]*))?)?"
)


def read_git(folder, *args, data=None):
    return subprocess.check_output(
        ["git", "-c", "protocol.allow=never", *args], cwd=folder, input=data, timeout=45,
        env={**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_NO_REPLACE_OBJECTS": "1"})


def destinations(text):
    """Only explicit inline links, without nested brackets, titles or hidden targets."""
    fenced = False
    for number, row in enumerate(text.splitlines(), 1):
        if row.startswith("```"):
            fenced = not fenced
            continue
        if fenced:
            continue
        matches = list(LINK.finditer(row))
        rest = LINK.sub("", row)
        plain = re.sub(r"`[^`]*`", "", rest)
        if ("](" in rest or re.search(r"\]\s+\(|^\s*\[[^]]+\]:|://|<(?:a|img)\b", plain, re.I)
                or re.search(r"\]\[[^]]*\]", plain) and "sources.json[servicio][destino]" not in plain):
            raise ValueError(f"Noncanonical link on line {number}")
        for match in matches:
            yield number, match[2]
    if fenced:
        raise ValueError("Unclosed code block")


def local_link(node, url, nodes):
    link, sep, anchor = url.partition("#")
    if not re.fullmatch(r"(?:\.\.?/)+[\w/-]+\.md", link):
        raise ValueError(url)
    target = (node.parent / link).resolve()
    if target not in nodes or not target.is_relative_to(MAP):
        raise ValueError(url)
    if sep:
        headings = re.findall(r"(?m)^#{1,6} (.+)$", nodes[target])
        slugs = [re.sub(r"[^\w -]", "", h.lower()).replace(" ", "-") for h in headings]
        if not anchor or slugs.count(anchor) != 1:
            raise ValueError(url)
    return target


def pinned_link(url):
    m = PIN.fullmatch(url)
    if not m or m[1] not in REPOS or m[3] not in REPOS[m[1]][1]:
        raise ValueError(url)
    repo, kind, sha, path, first, last = m.groups()
    if (kind == "commit") != (path is None) or first and kind != "blob":
        raise ValueError(url)
    if path and any(part in ("", ".", "..") for part in path.split("/")):
        raise ValueError(url)
    return repo, kind, sha + (":" + path if path else ""), int(first or 0), int(last or first or 0)


def batch(repo, specs, contents=False):
    """Read the raw Git objects. Do not use working files to resolve pinned links."""
    if not specs:
        return
    raw = read_git(REPOS[repo][0], "cat-file", "--batch" if contents else "--batch-check",
                   data=("\n".join(specs) + "\n").encode("utf8"))
    stream = io.BytesIO(raw)
    for spec in specs:
        meta = stream.readline().decode("utf8").split()
        if len(meta) != 3:
            raise ValueError(f"{repo} missing Git object {spec}")
        _, kind, size = meta
        blob = stream.read(int(size)) if contents else None
        if contents and stream.read(1) != b"\n":
            raise ValueError(spec)
        yield spec, kind, blob


class Evidence(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.nodes = {p: p.read_text(encoding="utf8") for p in MAP.rglob("*.md")}

    def test_index_and_local_targets(self):
        index = MAP / "index.md"
        indexed = set()
        for node, text in self.nodes.items():
            with self.subTest(node=node.name):
                for n, url in destinations(text):
                    if "://" in url:
                        continue
                    with self.subTest(line=n, url=url):
                        target = local_link(node, url, self.nodes)
                        if node == index:
                            indexed.add(target)
        self.assertEqual(indexed, self.nodes.keys() - {index})
        entry = (ROOT / "AGENTS.md").read_text(encoding="utf8")
        for page in ("index", "validacion", "architecture/whatsapp"):
            self.assertIn(f"](knowledge/{page}.md)", entry)
        self.assertIn("git show origin/main:knowledge/index.md", entry)

    def test_pinned_objects_and_ranges(self):
        kinds, ranges = defaultdict(dict), defaultdict(lambda: defaultdict(list))
        seen = defaultdict(set)
        for node, text in self.nodes.items():
            for n, url in destinations(text):
                if "://" not in url:
                    continue
                with self.subTest(node=node.name, line=n, url=url):
                    repo, kind, spec, first, last = pinned_link(url)
                    seen[repo].add(spec.split(":")[0])
                    self.assertEqual(kinds[repo].setdefault(spec, kind), kind)
                    if first:
                        ranges[repo][spec].append((first, last, node.name, n))
        self.assertEqual(dict(seen), {k: v[1] for k, v in REPOS.items()})
        for repo, objects in kinds.items():
            for spec, kind, _ in batch(repo, objects):
                self.assertEqual(kind, objects[spec], spec)
            for spec, _, blob in batch(repo, ranges[repo], contents=True):
                length = blob.count(b"\n") + int(bool(blob) and not blob.endswith(b"\n"))
                for first, last, name, n in ranges[repo][spec]:
                    self.assertTrue(1 <= first <= last <= length, (name, n, spec, length))

    def test_reviewed_native_candidate(self):
        """Check the candidate automatically, not just the historical reference."""
        # Only the native implementation is expected at HEAD on this branch.
        # The connector, Hostinger and Pioneros have independent Git trees.
        paths = set()
        for text in self.nodes.values():
            for _, url in destinations(text):
                if "://" not in url:
                    continue
                repo, kind, spec, _, _ = pinned_link(url)
                if repo == "ladybird-agentic" and kind == "blob" and spec.startswith(NATIVE + ":"):
                    path = spec.split(":", 1)[1]
                    if not path.endswith((".md", ".rst")):
                        paths.add(path)
        self.assertTrue({"Libraries/LibMCP/MCPServer.cpp", "Libraries/LibWebView/Application.cpp",
                         "Libraries/LibWebView/Automation/FlowStore.cpp"} <= paths)
        # Tree comparison also sees removals, mode changes and symlinks. No
        # ancestry assumption, so this works in the shallow Actions checkout.
        changed = read_git(ROOT, "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
                           "--name-only", "-z", NATIVE, "HEAD", "--")
        names = {os.fsdecode(p) for p in changed.split(b"\0") if p}
        self.assertEqual(sorted(names & paths), [], "Review the changed native sources before advancing the baseline")
        # An export or sparse checkout may omit sources. Compare every
        # materialized source as well, including uncommitted editor changes.
        available = []
        for path in sorted(paths):
            local = ROOT / path
            self.assertFalse(local.is_symlink(), path)
            if local.exists():
                self.assertTrue(local.is_file() and local.resolve().is_relative_to(ROOT), path)
                available.append(f"{NATIVE}:{path}")
        for spec, kind, contents in batch("ladybird-agentic", available, contents=True):
            self.assertEqual(kind, "blob")
            path = spec.split(":", 1)[1]
            self.assertEqual((ROOT / path).read_bytes().replace(b"\r\n", b"\n"),
                             contents.replace(b"\r\n", b"\n"), path)

    def test_noncanonical_links_are_reported(self):
        prefix = f"https://github.com/MauricioPerera/ladybird-agentic/blob/{NATIVE}/"
        for url in (prefix + "a?plain=1", prefix.replace(NATIVE, "main") + "file",
                    prefix + "file#L0", prefix + "../file", prefix + "file#not-a-line",
                    prefix.replace("ladybird-agentic", "other") + "file"):
            with self.assertRaises(ValueError, msg=url):
                pinned_link(url)
        for bad in ("[x](bad url)", "[x]()", "[x][ref]", "[x]: /target", "<https://invalid.invalid>"):
            with self.assertRaises(ValueError, msg=bad):
                list(destinations(bad))


PRIVATE_PATH = "Tools/PrivateMcpDot"
COMPARE = {
    "native": (NATIVE, ("Libraries", "Tools", "Examples", "Tests", ".ladybird")),
    "private": (PRIVATE, (PRIVATE_PATH,)),
    "variants": (VARIANTS, (PRIVATE_PATH,)),
    "services": (SERVICES, (PRIVATE_PATH, "Tools/Hostinger")),
    "compose": (COMPOSE, (PRIVATE_PATH, "Tools/Hostinger", "docker-compose.yaml")),
}


def compare(slot, candidate):
    if not re.fullmatch("[a-f0-9]{40}", candidate) or read_git(ROOT, "cat-file", "-t", candidate) != b"commit\n":
        raise ValueError("Use the full SHA of a local commit")
    baseline, paths = COMPARE[slot]
    changes = read_git(ROOT, "diff", "--no-ext-diff", "--no-textconv", "--name-status",
                       baseline, candidate, "--", *paths)
    print(f"{slot} {baseline} -> {candidate}")
    if changes:
        print(changes.decode("utf8"))
        raise SystemExit(1)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Compare a candidate commit with a documented Git surface.")
    parser.add_argument("--compare", choices=COMPARE, required=True)
    parser.add_argument("candidate")
    args = parser.parse_args()
    compare(args.compare, args.candidate)
