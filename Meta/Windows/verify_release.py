"""Package checks and the loopback fixture for verify-release.ps1."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sqlite3
import struct
import sys

from contextlib import closing
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler
from http.server import ThreadingHTTPServer
from pathlib import Path
from pathlib import PurePosixPath
from urllib.parse import parse_qs
from urllib.parse import urlsplit
from zipfile import BadZipFile
from zipfile import ZipFile

BUILD_BINARIES = ("bin/Ladybird.exe", "bin/lagom-webview.dll")


def file_hash(path):
    with path.open("rb") as file:
        hasher = hashlib.sha256()
        for chunk in iter(lambda: file.read(1024 * 1024), b""):
            hasher.update(chunk)
        return hasher.hexdigest()


def check_digest(path, checksums, result):
    matches = []
    for line in checksums.read_text(encoding="utf-8-sig").splitlines():
        match = re.fullmatch(r"([a-fA-F0-9]{64}) [ *](.+)", line)
        if match and match[2] == path.name:
            matches.append(match[1].lower())
    if len(matches) != 1:
        raise ValueError(f"{checksums.name} must list {path.name} exactly once")
    digest = file_hash(path)
    result.update(name=path.name, expected_sha256=matches[0], sha256=digest, bytes=path.stat().st_size)
    if digest != matches[0]:
        raise ValueError(f"SHA-256 mismatch for {path.name}")


def check_build_binary(name, data, commit):
    if data[:2] != b"MZ" or len(data) < 64:
        raise ValueError(f"{name} is not a Windows binary")
    header = struct.unpack_from("<I", data, 0x3C)[0]
    if data[header : header + 6] != b"PE\x00\x00\x64\x86":
        raise ValueError(f"{name} is not an x64 Windows binary")
    if commit.encode("ascii") not in data:
        raise ValueError(f"{name} does not embed commit {commit}")


def verify_zip(path, commit):
    payload = {}
    names = set()
    root = None
    with ZipFile(path) as archive:
        for member in archive.infolist():
            if member.is_dir():
                continue
            name = member.filename
            parts = name.split("/")
            if len(parts) < 2 or "\\" in name or ":" in name or any(part in ("", ".", "..") for part in parts):
                raise ValueError(f"Invalid portable ZIP entry: {name}")
            if root is None:
                root = parts[0]
            if parts[0] != root:
                raise ValueError("The portable ZIP has multiple top-level directories")
            relative = PurePosixPath(*parts[1:]).as_posix()
            if relative.casefold() in names:
                raise ValueError(f"Duplicate portable ZIP entry: {relative}")
            names.add(relative.casefold())
            with archive.open(member) as stream:
                if relative in BUILD_BINARIES:
                    binary = stream.read()
                    check_build_binary(relative, binary, commit)
                    payload[relative] = hashlib.sha256(binary).hexdigest()
                else:
                    hasher = hashlib.sha256()
                    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                        hasher.update(chunk)
                    payload[relative] = hasher.hexdigest()
    if not all(name in payload for name in BUILD_BINARIES):
        raise ValueError("The portable ZIP is missing Ladybird.exe or lagom-webview.dll")
    return payload


def check_packages(args):
    report = {"status": "failed", "artifacts": {}}
    try:
        for key in ("zip", "installer", "previous_installer"):
            artifact = report["artifacts"][key] = {}
            check_digest(getattr(args, key), getattr(args, key + "_checksum"), artifact)
        payload = verify_zip(args.zip, args.commit)
        args.inventory.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        report.update(status="passed", zip_embedded_commit=args.commit, zip_payload_files=len(payload))
    except (BadZipFile, OSError, RuntimeError, ValueError) as error:
        report["error"] = str(error)
    print(json.dumps(report))
    return report["status"] != "passed"


def check_runtime(args):
    for name in BUILD_BINARIES:
        check_build_binary(name, (args.directory / name).read_bytes(), args.commit)
    if args.inventory:
        payload = json.loads(args.inventory.read_text(encoding="utf-8"))
        for name, expected in payload.items():
            if file_hash(args.directory / name) != expected:
                raise ValueError(f"Installed file differs from the portable ZIP: {name}")
        print(len(payload))


def read_history(args):
    with closing(sqlite3.connect(args.database.resolve().as_uri() + "?mode=ro", uri=True)) as connection:
        if connection.execute("PRAGMA integrity_check").fetchone() != ("ok",):
            raise ValueError("The history database failed its integrity check")
        entry = connection.execute(
            "SELECT url, title, visit_count, last_visited_time FROM History WHERE url = ?", (args.url,)
        ).fetchone()
    if entry is None or entry[2] < 1:
        raise ValueError("The synthetic history entry is missing")
    print(json.dumps(dict(zip(("url", "title", "visits", "last_visited"), entry))))


COOKIE = "ladybird-release-fixture"
VALUE = "synthetic-profile-data"
STAGES = {"seed", "baseline", "updated"}


def serve_fixture(args):
    class Fixture(BaseHTTPRequestHandler):
        def do_GET(self):
            request = urlsplit(self.path)
            stage = request.path.removeprefix("/")
            if stage in STAGES:
                self.page(stage)
            elif stage == "ready":
                self.send_response(204)
                self.end_headers()
            elif stage == "report":
                self.report(parse_qs(request.query))
            else:
                self.send_error(404)

        def page(self, stage):
            cookies = SimpleCookie(self.headers.get("Cookie", ""))
            sent_cookie = COOKIE in cookies and cookies[COOKIE].value == VALUE
            seed = f"localStorage.setItem('{COOKIE}', '{VALUE}');" if stage == "seed" else ""
            body = f"""<!doctype html><meta charset="utf-8"><title>Upgrade check {stage} loading</title>
<h1>Ladybird Windows upgrade fixture</h1>
<script>
    {seed}
    const storage = localStorage.getItem('{COOKIE}') === '{VALUE}';
    const cookie = document.cookie.split('; ').includes('{COOKIE}={VALUE}');
    const image = new Image();
    image.src = '/report?stage={stage}&cookie=' + Number(cookie) + '&storage=' + Number(storage)
        + '&sentCookie=' + Number({json.dumps(sent_cookie)});
    document.title = 'Upgrade check {stage} ' + (cookie && storage ? 'PASS' : 'FAIL');
</script>""".encode("ascii")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            if stage == "seed":
                self.send_header("Set-Cookie", f"{COOKIE}={VALUE}; Path=/; Max-Age=86400; SameSite=Lax")
            self.end_headers()
            self.wfile.write(body)

        def report(self, query):
            stage = query.get("stage", [""])[0]
            if stage not in STAGES:
                self.send_error(400)
                return
            proof = {key: query.get(key) == ["1"] for key in ("cookie", "storage", "sentCookie")}
            (args.directory / f"{stage}-browser.json").write_text(json.dumps(proof), encoding="ascii")
            self.send_response(204)
            self.send_header("Cache-Control", "no-store")
            self.end_headers()

    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        (args.directory / "port.txt").write_text(str(server.server_port), encoding="ascii")
        server.serve_forever()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    packages = subparsers.add_parser("packages")
    packages.add_argument("commit")
    for name in ("zip", "installer", "previous_installer"):
        packages.add_argument(name, type=Path)
        packages.add_argument(name + "_checksum", type=Path)
    packages.add_argument("inventory", type=Path)
    packages.set_defaults(action=check_packages)
    runtime = subparsers.add_parser("runtime")
    runtime.add_argument("directory", type=Path)
    runtime.add_argument("commit")
    runtime.add_argument("--inventory", type=Path)
    runtime.set_defaults(action=check_runtime)
    history = subparsers.add_parser("history")
    history.add_argument("database", type=Path)
    history.add_argument("url")
    history.set_defaults(action=read_history)
    fixture = subparsers.add_parser("fixture")
    fixture.add_argument("directory", type=Path)
    fixture.set_defaults(action=serve_fixture)
    args = parser.parse_args()
    try:
        return args.action(args)
    except (OSError, ValueError, sqlite3.Error) as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
