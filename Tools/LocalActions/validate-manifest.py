#!/usr/bin/env python3
# Copyright (c) 2026-present, the Ladybird developers.
# SPDX-License-Identifier: BSD-2-Clause

import json
import sys
import tarfile

with open("/mnt/artifacts/inline/job.json", encoding="utf-8") as fixture:
    job = json.load(fixture)
report = {
    "run_id": job["id"],
    "sha": job["sha"],
    "workflow_revision": job["revision"],
    "manifest": job["manifest"],
}


def reject_constant(value):
    raise ValueError("Invalid JSON constant " + value)


try:
    with tarfile.open(sys.argv[1], "r:") as archive:
        member = archive.getmember(job["manifest"])
        if archive.pax_headers.get("comment") != job["sha"]:
            raise ValueError("The archive commit ID does not match the requested SHA")
        if not member.isfile() or member.size > 256 * 1024:
            raise ValueError("The manifest must be a regular file of at most 256 KiB")
        manifest = archive.extractfile(member)
        if manifest is None:
            raise ValueError("Manifest contents are missing from the archive")
        with manifest:
            data = json.load(manifest, parse_constant=reject_constant)
    if not isinstance(data, dict):
        raise ValueError("Manifest must be a JSON object")
    missing = [key for key in job["required"] if not isinstance(data.get(key), str) or not data[key].strip()]
    if missing:
        raise ValueError("Missing nonempty string fields: " + ", ".join(missing))
    report.update(state="passed", message="Manifest validated")
except (KeyError, UnicodeError, ValueError, tarfile.TarError) as error:
    report.update(state="failed", message=str(error))

print(report["message"])
with open("/mnt/out/run.json", "w", encoding="utf-8") as output:
    json.dump(report, output)
sys.exit(0 if report["state"] == "passed" else 1)
