#!/usr/bin/env python3
# Copyright (c) 2026-present, the Ladybird developers.
# SPDX-License-Identifier: BSD-2-Clause

import argparse
import os
import subprocess
import tempfile

from pathlib import Path
from zipfile import ZIP_DEFLATED
from zipfile import ZipFile


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--build-tools", type=Path, required=True)
    parser.add_argument("--platform-jar", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--fixture", choices=("counter", "arithmetic"), default="counter")
    args = parser.parse_args()
    tools = args.build_tools.resolve()
    platform = args.platform_jar.resolve()
    output = args.output.resolve()
    fixtures = Path(__file__).resolve().parent
    activity = {"counter": "CounterActivity", "arithmetic": "ArithmeticActivity"}[args.fixture]
    aapt2 = tools / ("aapt2.exe" if os.name == "nt" else "aapt2")
    output.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="ladybird-counter-") as build:
        build = Path(build)
        classes = build / "classes"
        dex = build / "dex"
        classes.mkdir()
        dex.mkdir()
        manifest = build / "AndroidManifest.xml"
        xml = (fixtures / "AndroidManifest.xml").read_text(encoding="utf-8")
        xml = xml.replace(".CounterActivity", "." + activity)
        if args.fixture == "arithmetic":
            xml = xml.replace(
                "<application ",
                '<application android:name=".ArithmeticActivity$Startup" android:theme="@style/FixtureTheme" ',
                1,
            )
            xml = xml.replace("<activity ", '<activity android:configChanges="orientation|screenSize" ', 1)
        manifest.write_text(xml, encoding="utf-8")
        apk = build / "fixture.apk"
        sources = build / "java"
        resource_options = []
        generated_sources = []
        if args.fixture == "arithmetic":
            compiled = build / "resources.zip"
            sources = build / "java"
            subprocess.run(
                [str(aapt2), "compile", "--dir", str(fixtures / "arithmetic-res"), "-o", str(compiled)], check=True
            )
            resource_options = ["--java", str(sources), str(compiled)]
        subprocess.run(
            [
                str(aapt2),
                "link",
                "--manifest",
                str(manifest),
                "--min-sdk-version",
                "21",
                "--target-sdk-version",
                "34",
                "-I",
                str(platform),
                "-o",
                str(apk),
                *resource_options,
            ],
            check=True,
        )
        if args.fixture == "arithmetic":
            generated_sources = sorted(sources.rglob("*.java"))
        subprocess.run(
            [
                "javac",
                "--release",
                "8",
                "-cp",
                str(platform),
                "-d",
                str(classes),
                str(fixtures / (activity + ".java")),
                *map(str, generated_sources),
            ],
            check=True,
        )
        class_files = sorted(classes.rglob("*.class"))
        subprocess.run(
            [
                "java",
                "-cp",
                str(tools / "lib" / "d8.jar"),
                "com.android.tools.r8.D8",
                "--lib",
                str(platform),
                "--min-api",
                "23",
                "--output",
                str(dex),
                *map(str, class_files),
            ],
            check=True,
        )
        with ZipFile(apk, "a", compression=ZIP_DEFLATED) as archive:
            archive.write(dex / "classes.dex", "classes.dex")
        output.write_bytes(apk.read_bytes())


if __name__ == "__main__":
    main()
