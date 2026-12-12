#!/usr/bin/env python3
"""Stage the pinned Unkernel browser assets and build the AArch64 Mosaic guest."""

import argparse
import hashlib
import shutil
import subprocess
import tarfile

from pathlib import Path
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
APP = HERE / "mosaic"
ARCHIVE_SHA512 = (
    "1a81da12785d2642bd24d536abcbb2d5562385d9d9ae8950c4f3e94083ebe30410"
    "ccad0f8c80883a4bf0481a3f3ee123f09d2be3280c1d328512f24ab13462f0"
)
ASSETS = {
    "dist/web.mjs": "web.mjs",
    "dist/_chunks/core.mjs": "_chunks/core.mjs",
    "dist/unkernel.wasm": "unkernel.wasm",
    "LICENSE": "LICENSE",
    "LICENSE-MIT": "LICENSE-MIT",
    "THIRD-PARTY.md": "THIRD-PARTY.md",
}


def stage(archive, clang, output):
    with archive.open("rb") as stream:
        hasher = hashlib.sha512()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(chunk)
        if hasher.hexdigest() != ARCHIVE_SHA512:
            raise ValueError("Unkernel archive does not match the pinned SHA-512")

    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as temporary:
        root = Path(temporary)
        with tarfile.open(archive, "r:gz") as package:
            for source, destination in ASSETS.items():
                member = package.getmember(f"package/{source}")
                if not member.isfile():
                    raise ValueError(f"Expected a regular file for {source}")
                target = root / "runtime" / destination
                target.parent.mkdir(parents=True, exist_ok=True)
                contents = package.extractfile(member)
                if contents is None:
                    raise ValueError(f"Missing package contents for {source}")
                with contents, target.open("wb") as destination_stream:
                    shutil.copyfileobj(contents, destination_stream)
        subprocess.run(
            [
                clang,
                "--target=aarch64-linux-gnu",
                "-fuse-ld=lld",
                "-ffreestanding",
                "-fno-stack-protector",
                "-nostdlib",
                "-static",
                "-O2",
                "-Wall",
                "-Wextra",
                "-Werror",
                "-Wl,--build-id=none,-e,_start",
                str(HERE / "mosaic.c"),
                "-o",
                str(root / "mosaic"),
            ],
            check=True,
        )
        shutil.copytree(APP, root, dirs_exist_ok=True, ignore=shutil.ignore_patterns("ladybird-app.json"))
        shutil.copytree(root, output, dirs_exist_ok=True)
        shutil.copyfile(APP / "ladybird-app.json", output / "ladybird-app.json")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--clang", default="clang")
    args = parser.parse_args()
    stage(args.archive, args.clang, args.output)
