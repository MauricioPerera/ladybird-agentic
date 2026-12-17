"""Verify source bytes and an optional extracted native tree without running them."""
import argparse
import hashlib
import json
import os
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
KEYS = {"INBOX_ALIAS", "VPS_LABEL", "FOLIO_ORIGIN", "NEWSLETTER_PATH",
        "NEWSLETTER_NAME", "AUTHOR"}
TOKEN = re.compile(rb"@@([A-Z_]+)@@")


def sha(data):
    return hashlib.sha256(data).hexdigest()


def expected(service, values=None):
    index = json.loads((HERE / "sources.json").read_text(encoding="utf8"))
    for name, (source, digest) in index[service].items():
        file = (ROOT / source).resolve(strict=True)
        if not file.is_relative_to(ROOT) or ".." in Path(name).parts or Path(name).is_absolute():
            raise ValueError("Invalid manifest path")
        data = file.read_bytes()
        if sha(data) != digest:
            raise ValueError(f"Source mismatch in {service}/{name}")
        if source.endswith(".in"):
            keys = {m.decode("ascii") for m in TOKEN.findall(data)}
            if not keys or not keys <= KEYS:
                raise ValueError(f"Unknown parameter in {name}")
            if values is not None:
                data = TOKEN.sub(lambda m: values[m[1].decode("ascii")], data)
        yield name, data


def native(root):
    manifest = json.loads((HERE / "native.json").read_text(encoding="utf8"))
    actual = {}
    for p in root.rglob("*"):
        name = p.relative_to(root).as_posix()
        if p.is_symlink():
            actual[name] = "link " + os.readlink(p)
        elif p.is_file():
            with p.open("rb") as stream:
                actual[name] = hashlib.file_digest(stream, "sha256").hexdigest()
        elif not p.is_dir():
            raise ValueError("Unexpected file type")
    if actual != manifest:
        raise ValueError("Native tree mismatch")
    print(f"Native files and links verified: {len(actual)}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--native", type=Path)
    parser.add_argument("--service", nargs=2, metavar=("NAME", "DIRECTORY"))
    args = parser.parse_args()
    services = json.loads((HERE / "sources.json").read_text(encoding="utf8"))
    for service in services:
        print(service, sum(1 for _ in expected(service)))
    if args.native:
        native(args.native)
    if args.service:
        service, folder = args.service
        values = {k: os.environ["LB_COMPARE_" + k].encode() for k in KEYS
                  if "LB_COMPARE_" + k in os.environ}
        for name, data in expected(service, values):
            path = Path(folder) / name
            if path.is_symlink() or not path.is_file() or sha(path.read_bytes()) != sha(data):
                raise ValueError(f"Deployed code mismatch in {service}/{name}")
        print("All listed files match this service.")
