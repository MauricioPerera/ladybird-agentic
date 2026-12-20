"""Real OverlayFS/cold-state updater proof; only fresh synthetic files.

Run on Linux as root under `unshare --mount`; no browser or host service is used.
The normal unit suite covers the service backend with explicitly declared doubles.
"""

import argparse
import importlib.machinery
import importlib.util
import json
import os
import subprocess
import tempfile

from pathlib import Path
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "reference_update", Path(__file__).resolve().parents[2] / "reference_update.py"
)
assert SPEC is not None and isinstance(SPEC.loader, importlib.machinery.SourceFileLoader)
update = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(update)


class Services:
    def __init__(self):
        self.active = {"ladybird-private-browser.service", "codex-webhook.service"}

    def snapshot(self):
        return self.active.copy()

    def stop(self):
        self.active.clear()

    def start(self, active):
        self.active = active.copy()

    def check(self):
        pass


def write(root, name, value):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(value)
    return path


def exercise(fail):
    with tempfile.TemporaryDirectory(prefix="ladybird-update-overlay-") as directory:
        root = Path(directory)
        lower, release, merged, upper, work = (root / name for name in ("lower", "release", "merged", "upper", "work"))
        for path in (lower, release, merged, upper, work):
            path.mkdir()
        for path, value in ((lower, "old"), (release, "new")):
            write(path, update.RUNTIME / "server.ts", value)
            write(path, "etc/systemd/system/codex-webhook.service", "unit " + value)
            update.write_manifest(path, value)
        session = write(lower, "var/lib/ladybird-ui/profile/data/session.db", "fictitious linked session")
        session.chmod(0o600)
        os.chown(session, 1234, 1235)
        external = write(root, "external-private/state.db", "fictitious other profile")
        (lower / update.RUNTIME / "external-link").symlink_to(external.parent, target_is_directory=True)
        before = (session.read_bytes(), session.stat().st_mtime_ns, session.stat().st_uid)
        external_before = (external.read_bytes(), external.stat().st_mtime_ns)
        backend = Services()
        original_services = backend.snapshot()
        subprocess.run(
            [
                "mount",
                "-t",
                "overlay",
                "overlay",
                "-o",
                f"lowerdir={lower},upperdir={upper},workdir={work}",
                str(merged),
            ],
            check=True,
        )
        try:
            original = update.atomic_write
            changed = []
            failed = False

            def copy(path, data, expected, *args):
                nonlocal failed
                runtime_change = path.is_relative_to(merged / update.RUNTIME) and data != expected
                if fail and runtime_change and changed and not failed:
                    failed = True
                    raise OSError("Fictitious partial OverlayFS copy failure")
                result = original(path, data, expected, *args)
                if runtime_change:
                    changed.append(path)
                return result

            with patch.object(update, "atomic_write", side_effect=copy):
                try:
                    receipt = update.apply_release(merged, release, root / "backup", backend)
                except OSError:
                    assert fail and failed
                    receipt = json.loads((root / "backup/rollback.json").read_text())
                    assert receipt["code_restored"] and receipt["restart_allowed"]
                    assert (merged / update.RUNTIME / "server.ts").read_text() == "old"
                else:
                    assert not fail and receipt["runtime_copy_fallback"]
                    assert (merged / update.RUNTIME / "server.ts").read_text() == "new"
            current = merged / session.relative_to(lower)
            assert (current.read_bytes(), current.stat().st_mtime_ns, current.stat().st_uid) == before
            assert (external.read_bytes(), external.stat().st_mtime_ns) == external_before
            assert backend.snapshot() == original_services
            return {
                "real_overlayfs": True,
                "partial_failure": fail,
                "protected_state_preserved": True,
                "external_link_target_untouched": True,
                "real_systemd": False,
            }
        finally:
            subprocess.run(["umount", str(merged)], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    assert os.geteuid() == 0 and os.readlink("/proc/self/ns/mnt") != os.readlink("/proc/1/ns/mnt"), (
        "Run this fixture as root under unshare --mount"
    )
    subprocess.run(["mount", "--make-rprivate", "/"], check=True)
    result = {"cases": [exercise(False), exercise(True)], "user_data_accessed": False}
    args.output.write_text(json.dumps(result, indent=2))
    print(json.dumps(result))


if __name__ == "__main__":
    main()
